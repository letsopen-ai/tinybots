import type { Env } from "../env";
import {
  BUSY_RETRY_LATER_MS,
  BUSY_RETRY_MS,
  HubError,
  START_RETRY_LIMIT,
  START_RETRY_MS,
  type HubStore,
  type RoutineRecord,
  type SessionRecord,
} from "../hub/store";
import {
  describeDelay,
  latestDueRoutineRun,
  nextRoutineRun,
  nextRoutineRunAfterOccurrence,
} from "./schedule";

export interface RoutineStartInput {
  botId: string;
  routineId: string;
  routineName: string;
  occurrenceKey: string;
  scheduledFor: number;
  prompt: string;
  /** Who wrote the prompt; null when that was never recorded. */
  promptAuthor?: "bot" | "owner" | null;
  timeZone: string;
  sessionId: string;
  sessionTitle: string;
  /** How long after its planned time this starts, when that is worth a word. */
  lateMs?: number;
}

export type RoutineStartResult =
  | { status: "started"; runId: string; sessionId: string; workId?: string; queued?: boolean }
  | { status: "skipped"; reason: string }
  | { status: "busy" }
  | { status: "temporary"; reason: string }
  | { status: "failed"; reason: string };

export interface RoutineEventRpc {
  recordRoutineEvent(input: Record<string, unknown>): Promise<void>;
}

interface BotRoutineRpc extends RoutineEventRpc {
  startRoutineRun(input: RoutineStartInput): Promise<RoutineStartResult>;
}

export interface RoutineSchedulerDeps {
  store: HubStore;
  env: Env;
  now(): number;
  /** Best-effort push when a routine fails before or after starting, or is skipped. */
  notifyOutcome?: (input: {
    botId: string;
    sessionId: string;
    runId: string;
    origin: "routine";
    outcome: "failed" | "skipped";
    reason?: string | null;
    routineId: string;
  }) => void;
}

export interface RunRoutineNowResult {
  started: boolean;
  routine: RoutineRecord;
  runId?: string;
  sessionId?: string;
  workId?: string;
  queued?: boolean;
  /** The bot has no free place now. It starts by itself when there is one. */
  waiting?: boolean;
  reason?: string;
}

/** A "Run now" that waits for a free place. The Hub keeps these in one setting. */
interface WaitingRunNow {
  routineId: string;
  occurrenceKey: string;
  requestedAt: number;
  attempts: number;
  retryAt: number;
}
const WAITING_RUN_NOW_KEY = "routine_run_now_waiting";
/** The owner asked for it, so it looks often for the first hour. */
const RUN_NOW_QUICK_TRIES = 120;

export function routineOccurrenceKey(routineId: string, scheduledFor: number): string {
  return `${routineId}:${scheduledFor}`;
}

/** A start this much after the planned time says so. */
const LATE_MS = 5 * 60_000;

function shortReason(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return (text || fallback).slice(0, 200);
}

export class RoutineScheduler {
  readonly #store: HubStore;
  readonly #env: Env;
  readonly #now: () => number;
  readonly #notifyOutcome: RoutineSchedulerDeps["notifyOutcome"];
  /** One tick at a time, so overlapping alarms never process one occurrence twice. */
  #ticks: Promise<void> = Promise.resolve();

  constructor(deps: RoutineSchedulerDeps) {
    this.#store = deps.store;
    this.#env = deps.env;
    this.#now = deps.now;
    this.#notifyOutcome = deps.notifyOutcome;
  }

  #botStub(botId: string): BotRoutineRpc {
    return this.#env.BOT.get(this.#env.BOT.idFromName(botId)) as unknown as BotRoutineRpc;
  }

  async #emit(botId: string, data: Record<string, unknown>): Promise<void> {
    if (!this.#store.getBot(botId)) return;
    try {
      await this.#botStub(botId).recordRoutineEvent(data);
    } catch {
      // A missing or busy bot DO must not stop the schedule itself.
    }
  }

  #ensureSession(routine: RoutineRecord): RoutineRecord {
    if (routine.sessionId) {
      const existing = this.#store.getSession(routine.sessionId);
      if (existing && existing.botId === routine.botId && existing.archivedAt == null) return routine;
    }
    const session = this.#store.createSession({
      botId: routine.botId,
      title: routine.name,
    });
    return this.#store.updateRoutine(routine.id, { sessionId: session.id });
  }

  #resolveSession(
    routine: RoutineRecord,
  ):
    | { ok: true; routine: RoutineRecord; session: SessionRecord }
    | { ok: false; status: "skipped" | "failed"; reason: string } {
    if (routine.runIn === "origin-chat") {
      if (!routine.sessionId) {
        return { ok: false, status: "skipped", reason: "its chat no longer exists" };
      }
      const existing = this.#store.getSession(routine.sessionId);
      if (!existing || existing.botId !== routine.botId) {
        return { ok: false, status: "skipped", reason: "its chat no longer exists" };
      }
      if (existing.kind !== "chat") {
        return { ok: false, status: "skipped", reason: "its bound session is not a chat" };
      }
      if (existing.archivedAt !== null) {
        return { ok: false, status: "skipped", reason: "its chat is archived" };
      }
      return { ok: true, routine, session: existing };
    }
    const updated = this.#ensureSession(routine);
    const session = updated.sessionId ? this.#store.getSession(updated.sessionId) : null;
    if (!session) {
      return { ok: false, status: "failed", reason: "routine session could not be created" };
    }
    return { ok: true, routine: updated, session };
  }

  #nextRunAt(routine: RoutineRecord, scheduledFor: number, now: number): number | null {
    if (!routine.schedule) return null;
    return nextRoutineRunAfterOccurrence(
      routine.schedule,
      routine.timezone,
      scheduledFor,
      now,
    );
  }

  /**
   * The next time after `used` was used up. The owner may have picked another
   * time, or paused it, while the start was in flight; that stays.
   */
  #advance(id: string, used: number | null, next: number | null): number | null {
    const current = this.#store.getRoutine(id)?.nextRunAt ?? null;
    return current === used ? next : current;
  }

  async #settle(
    routine: RoutineRecord,
    occurrenceKey: string,
    scheduledFor: number,
    status: "failed" | "skipped",
    reason: string,
    now: number,
    nextRunAt: number | null = this.#nextRunAt(routine, scheduledFor, now),
  ): Promise<RoutineRecord | null> {
    let updated: RoutineRecord | null = null;
    try {
      if (!this.#store.getRoutine(routine.id)) return null;
      const existing = this.#store.getRoutineOccurrence(occurrenceKey);
      if (!existing) {
        this.#store.createRoutineOccurrence({
          occurrenceKey,
          routineId: routine.id,
          botId: routine.botId,
          scheduledFor,
          status,
          firstAttemptAt: now,
        });
      }
      updated = this.#store.markRoutineRun(routine.id, {
        lastRunAt: scheduledFor,
        lastStatus: status,
        nextRunAt: this.#advance(
          routine.id,
          scheduledFor,
          nextRunAt,
        ),
        lastOutcome: status,
        lastReason: reason,
        // A one-time task that never started stays listed, with this reason,
        // unless the owner has just given it another time.
        ...(routine.schedule?.kind === "once" &&
        this.#store.getRoutine(routine.id)?.nextRunAt === scheduledFor
          ? { missedAt: now }
          : {}),
      });
      this.#store.finishRoutineOccurrence({
        occurrenceKey,
        routineId: routine.id,
        status,
        reason,
      });
    } catch {
      return null;
    }
    await this.#emit(routine.botId, {
      type: "routine.fired",
      routineId: routine.id,
      sessionId: routine.sessionId,
      scheduledFor,
      status,
      reason,
    });
    this.#notify(routine, occurrenceKey, status, reason);
    return updated;
  }

  #notify(
    routine: RoutineRecord,
    occurrenceKey: string,
    outcome: "failed" | "skipped",
    reason: string,
  ): void {
    try {
      this.#notifyOutcome?.({
        botId: routine.botId,
        sessionId: routine.sessionId ?? "",
        runId: `${outcome === "skipped" ? "skip" : "routine"}-${occurrenceKey}`,
        origin: "routine",
        outcome,
        reason,
        routineId: routine.id,
      });
    } catch {
      // Notifications are best effort.
    }
  }

  async #processRoutine(initial: RoutineRecord, now: number): Promise<void> {
    if (!initial.enabled || initial.nextRunAt === null) return;
    const scheduledFor = initial.nextRunAt;
    if (scheduledFor > now) return;
    let routine = initial;
    const occurrenceKey = routineOccurrenceKey(routine.id, scheduledFor);
    let occurrence = this.#store.getRoutineOccurrence(occurrenceKey);

    // Reconcile a crash between accepting/recording an occurrence and advancing
    // the routine row.
    if (
      occurrence &&
      (occurrence.status === "finished" ||
        occurrence.status === "failed" ||
        occurrence.status === "skipped" ||
        occurrence.status === "skipped_machine_offline")
    ) {
      const nextRunAt = this.#nextRunAt(routine, scheduledFor, now);
      try {
        this.#store.markRoutineRun(routine.id, {
          lastRunAt: scheduledFor,
          lastStatus: occurrence.status,
          nextRunAt,
          lastOutcome: occurrence.status,
          lastReason: occurrence.reason,
        });
      } catch {
        // Routine may have been deleted concurrently.
      }
      return;
    }
    if (occurrence && occurrence.status === "started") {
      const nextRunAt = this.#nextRunAt(routine, scheduledFor, now);
      try {
        this.#store.markRoutineRun(routine.id, {
          lastRunAt: scheduledFor,
          lastStatus: "started",
          nextRunAt,
        });
      } catch {
        // Routine may have been deleted concurrently.
      }
      return;
    }
    // However late it is, a run still happens, unless a newer one is due already.
    // Then only the newest runs, so there is never a backlog.
    const newest = routine.schedule
      ? latestDueRoutineRun(routine.schedule, routine.timezone, scheduledFor, now)
      : scheduledFor;
    if (newest > scheduledFor) {
      await this.#settle(
        routine,
        occurrenceKey,
        scheduledFor,
        "skipped",
        occurrence?.status === "waiting_busy"
          ? "the bot was busy until the next run"
          : "it was missed, and a newer run is due",
        now,
        newest,
      );
      const current = this.#store.getRoutine(routine.id);
      if (current && current.nextRunAt === newest) await this.#processRoutine(current, now);
      return;
    }

    if (
      occurrence &&
      (occurrence.status === "waiting_busy" || occurrence.status === "retrying") &&
      occurrence.retryAt !== null &&
      occurrence.retryAt > now
    ) {
      return;
    }

    if (!this.#store.getBot(routine.botId)) {
      this.#store.deleteRoutine(routine.id);
      return;
    }

    if (!occurrence) {
      occurrence = this.#store.createRoutineOccurrence({
        occurrenceKey,
        routineId: routine.id,
        botId: routine.botId,
        scheduledFor,
        status: "pending",
        firstAttemptAt: now,
      });
    }

    // Marks the start as in flight, so a cancel can not race it.
    if (occurrence.status !== "pending") {
      occurrence = this.#store.updateRoutineOccurrence(occurrenceKey, { status: "pending" });
    }

    const lateMs = now - scheduledFor >= LATE_MS ? now - scheduledFor : 0;
    const resolved = this.#resolveSession(routine);
    if (!resolved.ok) {
      await this.#settle(
        routine,
        occurrenceKey,
        scheduledFor,
        resolved.status,
        resolved.reason,
        now,
      );
      return;
    }
    routine = resolved.routine;
    const session = resolved.session;
    let result: RoutineStartResult;
    try {
      result = await this.#botStub(routine.botId).startRoutineRun({
        botId: routine.botId,
        routineId: routine.id,
        routineName: routine.name,
        occurrenceKey,
        scheduledFor,
        prompt: routine.prompt,
        promptAuthor: routine.promptAuthor,
        timeZone: routine.timezone,
        sessionId: session.id,
        sessionTitle: session.title,
        ...(lateMs > 0 ? { lateMs } : {}),
      });
    } catch (error) {
      const reason = shortReason(
        error instanceof Error ? error.message : undefined,
        "could not start the run",
      );
      const attempts = occurrence.attempts + 1;
      if (attempts < START_RETRY_LIMIT) {
        this.#store.updateRoutineOccurrence(occurrenceKey, {
          status: "retrying",
          attempts,
          retryAt: now + START_RETRY_MS,
          reason,
        });
        return;
      }
      await this.#settle(routine, occurrenceKey, scheduledFor, "failed", reason, now);
      return;
    }

    if (result.status === "started") {
      // Two alarms can wake for the same occurrence at once (a retried alarm, or
      // the owner pressing Run now), and the bot answers "started" to both for
      // its one run. Only the call that records the start announces it.
      const recorded = this.#store.getRoutineOccurrence(occurrenceKey);
      if (recorded?.status === "started" && recorded.runId === result.runId) return;
      const nextRunAt = this.#advance(
        routine.id,
        scheduledFor,
        this.#nextRunAt(routine, scheduledFor, now),
      );
      const updatedOccurrence = this.#store.updateRoutineOccurrence(occurrenceKey, {
        status: "started",
        attempts: occurrence.attempts + 1,
        runId: result.runId,
        retryAt: null,
        reason: lateMs > 0 ? `started ${describeDelay(lateMs)} late` : null,
      });
      try {
        this.#store.markRoutineRun(routine.id, {
          lastRunAt: scheduledFor,
          lastStatus: "started",
          nextRunAt,
        });
      } catch {
        // Routine deleted while the run started; the bot run still finishes.
      }
      void updatedOccurrence;
      await this.#emit(routine.botId, {
        type: "routine.fired",
        routineId: routine.id,
        sessionId: result.sessionId,
        scheduledFor,
        status: "started",
        runId: result.runId,
        ...(result.workId ? { workId: result.workId } : {}),
      });
      return;
    }

    if (result.status === "skipped") {
      await this.#settle(
        routine,
        occurrenceKey,
        scheduledFor,
        "skipped",
        shortReason(result.reason, "skipped"),
        now,
      );
      return;
    }

    if (result.status === "busy") {
      // It keeps trying until its next planned run. A one-time task never gives up.
      const next = routine.schedule
        ? nextRoutineRun(routine.schedule, routine.timezone, scheduledFor)
        : null;
      const retryAt = now + (occurrence.attempts === 0 ? BUSY_RETRY_MS : BUSY_RETRY_LATER_MS);
      this.#store.updateRoutineOccurrence(occurrenceKey, {
        status: "waiting_busy",
        attempts: occurrence.attempts + 1,
        retryAt: next !== null && next > now ? Math.min(retryAt, next) : retryAt,
      });
      return;
    }

    if (result.status === "temporary") {
      const attempts = occurrence.attempts + 1;
      const reason = shortReason(result.reason, "could not start the run");
      if (attempts < START_RETRY_LIMIT) {
        this.#store.updateRoutineOccurrence(occurrenceKey, {
          status: "retrying",
          attempts,
          retryAt: now + START_RETRY_MS,
          reason,
        });
        return;
      }
      await this.#settle(routine, occurrenceKey, scheduledFor, "failed", reason, now);
      return;
    }

    await this.#settle(
      routine,
      occurrenceKey,
      scheduledFor,
      "failed",
      shortReason(result.reason, "could not start the run"),
      now,
    );
  }

  tick(now = this.#now()): Promise<void> {
    const run = this.#ticks.catch(() => undefined).then(() => this.#tickOnce(now));
    this.#ticks = run;
    return run;
  }

  async #tickOnce(now: number): Promise<void> {
    const candidates = this.#store.listRoutines().filter((routine) => routine.enabled);
    for (const candidate of candidates) {
      // Re-read just before processing: a routine may have been paused, edited
      // or deleted while an earlier bot call was awaited.
      const routine = this.#store.getRoutine(candidate.id);
      if (!routine || !routine.enabled || routine.nextRunAt === null) continue;
      try {
        await this.#processRoutine(routine, now);
      } catch {
        // One broken routine must never stop the others.
      }
    }
    for (const waiting of this.#waitingRunNow()) {
      if (waiting.retryAt > now) continue;
      try {
        await this.#retryRunNow(waiting);
      } catch {
        this.#setWaitingRunNow(waiting.routineId, null);
      }
    }
  }

  #waitingRunNow(): WaitingRunNow[] {
    const stored = this.#store.getSetting(WAITING_RUN_NOW_KEY);
    return Array.isArray(stored) ? (stored as WaitingRunNow[]) : [];
  }

  #setWaitingRunNow(routineId: string, waiting: WaitingRunNow | null): void {
    const before = this.#waitingRunNow();
    if (!waiting && !before.some((item) => item.routineId === routineId)) return;
    this.#store.setSetting(WAITING_RUN_NOW_KEY, [
      ...before.filter((item) => item.routineId !== routineId),
      ...(waiting ? [waiting] : []),
    ]);
  }

  async #retryRunNow(waiting: WaitingRunNow): Promise<void> {
    const routine = this.#store.getRoutine(waiting.routineId);
    const status = this.#store.getRoutineOccurrence(waiting.occurrenceKey)?.status;
    // A one-time task may have run at its planned time meanwhile.
    const done = status !== undefined && !["pending", "waiting_busy", "retrying"].includes(status);
    if (!routine || routine.cancelledAt !== null || done) {
      this.#setWaitingRunNow(waiting.routineId, null);
      return;
    }
    await this.runNow(waiting.routineId);
  }

  /** Earliest routine alarm deadline, or null when no routine is scheduled. */
  nextAlarmAt(): number | null {
    let earliest: number | null = null;
    for (const routine of this.#store.listRoutines()) {
      if (!routine.enabled || routine.nextRunAt === null) continue;
      let at = routine.nextRunAt;
      const occurrence = this.#store.getRoutineOccurrence(
        routineOccurrenceKey(routine.id, routine.nextRunAt),
      );
      if (
        occurrence &&
        (occurrence.status === "waiting_busy" || occurrence.status === "retrying") &&
        occurrence.retryAt !== null
      ) {
        at = Math.max(at, occurrence.retryAt);
      } else if (
        occurrence &&
        (occurrence.status === "finished" ||
          occurrence.status === "failed" ||
          occurrence.status === "skipped" ||
          occurrence.status === "skipped_machine_offline" ||
          occurrence.status === "started")
      ) {
        // A settled/started occurrence whose routine row was not advanced waits
        // for the next alarm to reconcile immediately.
        at = this.#now();
      }
      if (earliest === null || at < earliest) earliest = at;
    }
    for (const { retryAt } of this.#waitingRunNow()) {
      if (earliest === null || retryAt < earliest) earliest = retryAt;
    }
    return earliest;
  }

  async runNow(routineId: string): Promise<RunRoutineNowResult> {
    const now = this.#now();
    let routine = this.#store.getRoutine(routineId);
    if (!routine) {
      throw new HubError("routine_not_found", `routine ${routineId} does not exist`);
    }
    if (routine.cancelledAt !== null) {
      throw new HubError("routine_invalid", "this task is cancelled; bring it back first");
    }
    if (!this.#store.getBot(routine.botId)) {
      this.#store.deleteRoutine(routine.id);
      throw new HubError("routine_not_found", `routine ${routineId} does not exist`);
    }
    if (routine.runIn === "origin-chat") {
      const check = this.#resolveSession(routine);
      if (!check.ok) {
        this.#setWaitingRunNow(routineId, null);
        return { started: false, routine, reason: check.reason };
      }
    }
    // Running a waiting one-time task early uses up its one occurrence: the bot
    // accepts an occurrence key once, so the scheduled time can not run it again.
    const early = routine.schedule?.kind === "once" && routine.nextRunAt !== null;
    const usedAt = routine.nextRunAt;
    // Asking again while one waits is the same request.
    const waiting = this.#waitingRunNow().find((item) => item.routineId === routineId) ?? null;
    const requestedAt = waiting?.requestedAt ?? now;
    const occurrenceKey = routineOccurrenceKey(routine.id, early ? usedAt! : requestedAt);
    let previous = this.#store.getRoutineOccurrence(occurrenceKey);
    if (previous && previous.status === "started" && previous.runId) {
      this.#setWaitingRunNow(routineId, null);
      return {
        started: true,
        routine,
        runId: previous.runId,
        sessionId: routine.sessionId ?? undefined,
      };
    }
    const before = previous;
    if (!previous) {
      previous = this.#store.createRoutineOccurrence({
        occurrenceKey,
        routineId: routine.id,
        botId: routine.botId,
        scheduledFor: now,
        status: "pending",
        firstAttemptAt: now,
      });
    } else if (previous.status === "waiting_busy" || previous.status === "retrying") {
      // Marks the start as in flight, so a cancel can not race it.
      this.#store.updateRoutineOccurrence(occurrenceKey, { status: "pending" });
    }
    // Not started: the task keeps its time, and its place in the queue.
    const wait = (): RunRoutineNowResult => {
      putBack();
      const attempts = (waiting?.attempts ?? 0) + 1;
      this.#setWaitingRunNow(routineId, {
        routineId,
        occurrenceKey,
        requestedAt,
        attempts,
        retryAt: now + (attempts <= RUN_NOW_QUICK_TRIES ? BUSY_RETRY_MS : BUSY_RETRY_LATER_MS),
      });
      return { started: false, waiting: true, routine: routine!, reason: "bot_busy" };
    };
    const putBack = () => {
      if (!before) this.#store.deleteRoutineOccurrence(occurrenceKey);
      else if (this.#store.getRoutineOccurrence(occurrenceKey)?.status === "pending") {
        this.#store.updateRoutineOccurrence(occurrenceKey, { status: before.status });
      }
    };
    try {
      const resolved = this.#resolveSession(routine);
      if (!resolved.ok) throw new Error(resolved.reason);
      routine = resolved.routine;
      const session = resolved.session;
      const result = await this.#botStub(routine.botId).startRoutineRun({
        botId: routine.botId,
        routineId: routine.id,
        routineName: routine.name,
        occurrenceKey,
        scheduledFor: now,
        prompt: routine.prompt,
        promptAuthor: routine.promptAuthor,
        timeZone: routine.timezone,
        sessionId: session.id,
        sessionTitle: session.title,
      });
      // The alarm and the owner may ask at the same moment. It is one run, so
      // only the first of them records it.
      const settled = this.#store.getRoutineOccurrence(occurrenceKey);
      if (settled?.status === "started" && settled.runId) {
        this.#setWaitingRunNow(routineId, null);
        return {
          started: true,
          routine: this.#store.getRoutine(routine.id) ?? routine,
          runId: settled.runId,
          sessionId: routine.sessionId ?? undefined,
        };
      }
      if (result.status === "busy") return wait();
      this.#setWaitingRunNow(routineId, null);
      if (result.status === "started") {
        this.#store.updateRoutineOccurrence(occurrenceKey, {
          status: "started",
          attempts: previous.attempts + 1,
          runId: result.runId,
        });
        this.#store.markRoutineRun(routine.id, {
          lastRunAt: now,
          lastStatus: "started",
          nextRunAt: this.#advance(routine.id, usedAt, early ? null : usedAt),
          missedAt: null,
        });
        await this.#emit(routine.botId, {
          type: "routine.fired",
          routineId: routine.id,
          sessionId: result.sessionId,
          scheduledFor: now,
          status: "started",
          runId: result.runId,
          ...(result.workId ? { workId: result.workId } : {}),
        });
        return {
          started: true,
          routine: this.#store.getRoutine(routine.id) ?? routine,
          runId: result.runId,
          sessionId: result.sessionId,
          ...(result.workId ? { workId: result.workId } : {}),
          ...(result.queued ? { queued: true } : {}),
        };
      }
      if (early) {
        putBack();
        return {
          started: false,
          routine,
          reason: shortReason(result.reason, "could not start the run"),
        };
      }
      if (result.status === "skipped") {
        const reason = shortReason(result.reason, "skipped");
        try {
          this.#store.markRoutineRun(routine.id, {
            lastRunAt: now,
            lastStatus: "skipped",
            lastOutcome: "skipped",
            lastReason: reason,
          });
        } catch {
          // Routine may have been deleted concurrently.
        }
        this.#store.finishRoutineOccurrence({
          occurrenceKey,
          routineId: routine.id,
          status: "skipped",
          reason,
        });
        const updated = this.#store.getRoutine(routine.id) ?? routine;
        await this.#emit(routine.botId, {
          type: "routine.fired",
          routineId: routine.id,
          sessionId: routine.sessionId,
          scheduledFor: now,
          status: "skipped",
          reason,
        });
        if (waiting) this.#notify(routine, occurrenceKey, "skipped", reason);
        return { started: false, routine: updated, reason };
      }
      const reason = shortReason(result.reason, "could not start the run");
      try {
        this.#store.markRoutineRun(routine.id, {
          lastRunAt: now,
          lastStatus: "failed",
          lastOutcome: "failed",
          lastReason: reason,
        });
      } catch {
        // Routine may have been deleted concurrently.
      }
      this.#store.finishRoutineOccurrence({
        occurrenceKey,
        routineId: routine.id,
        status: "failed",
        reason,
      });
      const updated = this.#store.getRoutine(routine.id) ?? routine;
      await this.#emit(routine.botId, {
        type: "routine.fired",
        routineId: routine.id,
        sessionId: routine.sessionId,
        scheduledFor: now,
        status: "failed",
        reason,
      });
      this.#notify(routine, occurrenceKey, "failed", reason);
      return { started: false, routine: updated, reason };
    } catch (error) {
      const reason = shortReason(
        error instanceof Error ? error.message : undefined,
        "could not start the run",
      );
      this.#setWaitingRunNow(routineId, null);
      if (!this.#store.getRoutine(routine.id)) throw error;
      if (early) {
        putBack();
        return { started: false, routine, reason };
      }
      try {
        this.#store.markRoutineRun(routine.id, {
          lastRunAt: now,
          lastStatus: "failed",
          lastOutcome: "failed",
          lastReason: reason,
        });
      } catch {
        // Routine may have been deleted concurrently.
      }
      this.#store.finishRoutineOccurrence({
        occurrenceKey,
        routineId: routine.id,
        status: "failed",
        reason,
      });
      const updated = this.#store.getRoutine(routine.id) ?? routine;
      this.#notify(routine, occurrenceKey, "failed", reason);
      return { started: false, routine: updated, reason };
    }
  }
}
