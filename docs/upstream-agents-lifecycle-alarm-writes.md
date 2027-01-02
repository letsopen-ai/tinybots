# Upstream Issue Draft: `agents` Lifecycle / `PiHarness` Redundant Alarm Writes and Wake Cadence

- **Status:** Ready-to-file upstream evaluation / issue draft for `cloudflare/agents` (`packages/agents`)
- **Observed SDK version:** `agents@0.37.1`
- **Local repo policy:** This repository has **not** patched or upgraded `agents`, and does **not** write `scheduledAlarmAt` in application code.

---

## Suggested Issue Title

`Lifecycle / PiHarness: unconditional fallback setAlarm writes and 30s wake cadence during long-running runs`

## Summary

While auditing Durable Object alarm writes and wake frequency on `agents@0.37.1` (`Lifecycle` + `PiHarness`), we observed two compounding behaviors in the alarm event loop:

1. **Unconditional `setAlarm()` calls in `armFallback`** during `runAlarm()` / `_driveDueJobs()` / `armStartupFallback()`, which cause multiple physical alarm writes per alarm invocation even on healthy, already-started objects.
2. **A fixed 30s heartbeat wake (`HEARTBEAT_MS = 30_000`) in `PiHarness._wakeStep()`**, which re-enters the full alarm-write cycle every 30s throughout a long-running wait (up to `WAIT_BUDGET_MS = 10 min`).

## Observed Behavior (from `agents@0.37.1`)

### 1. `Lifecycle` / `JobDriver` alarm writes (`src/lifecycle/durable-object-lifecycle.ts`, `src/lifecycle/job-driver.ts`)

- Constants in `job-driver.ts`:
  - `DEADMAN_ALARM_DELAY_MS = 30_000`
  - `DRIVE_FALLBACK_DELAY_MS = 5_000`
- `Lifecycle` passes `armFallback` to `JobDriver` as an unconditional `setAlarm`:
  ```ts
  armFallback: async (time) => {
    if (this.#facetAddress()) return;
    await this.#ctx.storage.setAlarm(time);
  }
  ```
  Unlike `_rearm()`, which reads `ctx.storage.getAlarm()` first and skips writing when `current === alarm` (and skips `deleteAlarm()` when `current === null`), `armFallback` writes unconditionally without comparing against the existing alarm.
- During a normal `JobDriver.runAlarm(initialize, runHostAlarm)` invocation with due jobs:
  1. `armStartupFallback()` runs first (even when the isolate is already started and `initialize()` is a no-op) and calls `armFallback(Math.max(next, nowMs + DEADMAN_ALARM_DELAY_MS))` whenever the queue is non-empty.
  2. `_driveDueJobs()` calls `await armFallback(nowMs + DRIVE_FALLBACK_DELAY_MS)` whenever alarms are enabled and `due.length > 0`.
  3. After dispatching due jobs and the host `onAlarm()`, `runAlarm()` calls `rearm(this.currentDeferral())` (`_rearm()`), which computes the real next wake from the queue and calls `setAlarm()` again (or `deleteAlarm()` if the queue drained).
- Result: a normal alarm with due work performs multiple `setAlarm()` writes per invocation (startup fallback `max(next, now + 30s)` -> drive deadman `now + 5s` -> final real wake), instead of a single write.

### 2. `PiHarness` 30s wake cadence (`src/harness/pi/harness.ts`)

- Constants in `harness.ts`:
  - `HEARTBEAT_MS = 30_000`
  - `WAIT_BUDGET_MS = 10 * 60_000` (10 min)
  - `MAX_WAKE_BACKOFF_MS = 10 * 60_000` (10 min)
- While `pi` has running work (`wake.active` or `#waiting` is already in flight), `_wakeStep()` returns `{ rescheduleAt: Date.now() + heartbeatMs }`.
- Even while `_waitWhileActive()` is already awaiting completion in memory (with `onWake` wired), Lifecycle wakes the Durable Object every 30s for `pi-wake`; each wake is a due-job alarm that immediately returns `{ rescheduleAt: now + 30s }` after going through the `armStartupFallback` + `armFallback(now + 5s)` + `_rearm(now + 30s)` write sequence.

## Why It Matters

- **Extra Durable Object storage writes:** Each alarm with due work multiplies `setAlarm` writes (2-3 writes per alarm instead of 1).
- **Extra alarm invocations & wall-time overhead on long-running `PiHarness` work:** A multi-minute agent turn (e.g. tool execution or long model stream) wakes the DO every 30s only to hit `if (this.#waiting) return heartbeat`, adding recurring alarm invocations, storage writes, and wake bookkeeping while the wait is already active.

## Questions / Suggestions for Upstream

1. **Skip or guard `armStartupFallback()` when already initialized:** If the Lifecycle is already `"started"`, `initialize()` is a resolved no-op; avoiding the startup fallback write in that path removes one unconditional `setAlarm()` on every warm alarm.
2. **Coalesce / avoid redundant deadman writes in `armFallback`:** Can `armFallback` check `getAlarm()` (or avoid overwriting an existing alarm that already provides crash-recovery coverage), or defer the deadman pre-arm so short due jobs do not always pay a `now + 5s` write immediately followed by `_rearm()`?
3. **Configurable or lower-frequency `PiHarness` heartbeat:** When `onWake` is wired and `_waitWhileActive()` is actively running inside `WAIT_BUDGET_MS`, could `HEARTBEAT_MS` be configurable (or backed off / longer than 30s) while still preserving eviction recovery if the isolate resets?
