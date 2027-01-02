import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { HubDO } from "../src/hub-do";
import { hubStub } from "./helpers";

const STEPS = [
  "restorePendingCalls",
  "expireUnauthenticatedNodeSockets",
  "expireStaleNodeSockets",
  "expireMachineUpdates",
  "processScreenLeaseExpiries",
  "pruneMachineCalls",
] as const;

type Internals = Record<(typeof STEPS)[number], () => void> & {
  alarm(): Promise<void>;
  setTestNow(now: number | null): void;
  refreshAlarm(overdueAt?: number | null): Promise<void>;
  routines: { tick(): Promise<void>; nextAlarmAt(): number | null };
  chatGptDevice: { alarm(): Promise<void> };
  screenLeases: { nextAlarmAt(): number | null; listDueWakeups(limit: number): unknown[] };
};
const MIN = 60_000;
const boom = async () => {
  throw new Error("private detail");
};
const at = (name: string, fn: (hub: Internals, state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(hubStub(name) as never, (hub: HubDO, state) =>
    fn(hub as unknown as Internals, state),
  );

describe("one owner for the Hub alarm", () => {
  it("T1 writes the alarm once, after every step", async () => {
    await at("alarm-t1", async (hub, state) => {
      const now = Date.now();
      hub.setTestNow(now);
      hub.routines.nextAlarmAt = () => now + 60 * MIN;
      const order: string[] = [];
      const set = state.storage.setAlarm.bind(state.storage);
      state.storage.setAlarm = async (when) => {
        order.push("setAlarm");
        await set(when);
      };
      hub.chatGptDevice.alarm = async () => void order.push("chatgpt");
      hub.pruneMachineCalls = () => void order.push("prune");
      await hub.alarm();
      expect(order).toEqual(["chatgpt", "prune", "setAlarm"]);
      expect(await state.storage.getAlarm()).toBe(now + 60 * MIN);
    });
  });

  it("T2 keeps an earlier deadline and runs later steps when one step throws", async () => {
    await at("alarm-t2", async (hub, state) => {
      const now = Date.now();
      hub.setTestNow(now);
      hub.routines.nextAlarmAt = () => now + 60 * MIN;
      hub.screenLeases.nextAlarmAt = () => now + 5 * MIN;
      hub.chatGptDevice.alarm = boom;
      let pruned = 0;
      hub.pruneMachineCalls = () => void (pruned += 1);
      await hub.alarm();
      expect(pruned).toBe(1);
      expect(await state.storage.getAlarm()).toBe(now + 5 * MIN);
    });
  });

  it("T3 isolates every step from every other step", async () => {
    await at("alarm-t3", async (hub) => {
      const names = [...STEPS, "routines", "chatgpt", "screenWakeups"];
      const ran: string[] = [];
      let broken = "";
      const step = (name: string) => () => {
        ran.push(name);
        if (name === broken) throw new Error("private detail");
      };
      for (const name of STEPS) hub[name] = step(name);
      hub.routines.tick = async () => step("routines")();
      hub.chatGptDevice.alarm = async () => step("chatgpt")();
      hub.screenLeases.listDueWakeups = () => {
        step("screenWakeups")();
        return [];
      };
      for (broken of names) {
        ran.length = 0;
        await hub.alarm();
        for (const name of names) expect(ran, `${broken} blocked ${name}`).toContain(name);
      }
    });
  });

  it("T4 backs off overdue work, caps at an hour, and resets after success", async () => {
    await at("alarm-t4", async (hub, state) => {
      const now = Date.now();
      hub.setTestNow(now);
      hub.routines.nextAlarmAt = () => now - MIN;
      hub.routines.tick = boom;
      const delays: number[] = [];
      for (let i = 0; i < 9; i += 1) {
        await hub.alarm();
        delays.push(((await state.storage.getAlarm()) ?? 0) - now);
      }
      expect(delays).toEqual([0.5, 1, 2, 4, 8, 16, 32, 60, 60].map((m) => m * MIN));
      hub.routines.nextAlarmAt = () => now + 10_000;
      await hub.alarm();
      expect(await state.storage.getAlarm()).toBe(now + 10_000);
      hub.routines.tick = async () => undefined;
      await hub.alarm();
      hub.routines.tick = boom;
      hub.routines.nextAlarmAt = () => now - MIN;
      await hub.alarm();
      expect(await state.storage.getAlarm()).toBe(now + 30_000);
    });
  });

  it("T5 keeps the count across an eviction", async () => {
    const now = Date.now();
    const fail = async (hub: Internals, state: DurableObjectState) => {
      hub.setTestNow(now);
      hub.routines.nextAlarmAt = () => now - MIN;
      hub.routines.tick = boom;
      await hub.alarm();
      hub.routines.nextAlarmAt = () => null;
      seen.push(((await state.storage.getAlarm()) ?? 0) - now);
    };
    const seen: number[] = [];
    await at("alarm-t5", fail);
    await evictDurableObject(hubStub("alarm-t5") as never);
    await at("alarm-t5", fail);
    expect(seen).toEqual([30_000, 60_000]);
  });

  it("T6 stays alarm-free when a step fails and nothing is due", async () => {
    await at("alarm-t6", async (hub, state) => {
      hub.chatGptDevice.alarm = boom;
      await hub.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("T7 rejects when the final recompute fails", async () => {
    await at("alarm-t7", async (hub) => {
      const original = hub.routines.nextAlarmAt;
      hub.routines.nextAlarmAt = () => {
        throw new Error("unreadable");
      };
      await expect(hub.alarm()).rejects.toThrow("unreadable");
      hub.routines.nextAlarmAt = original;
    });
  });

  it("T8 skips setAlarm and deleteAlarm when the computed alarm matches current", async () => {
    await at("alarm-t8", async (hub, state) => {
      const now = Date.now();
      hub.setTestNow(now);
      const next = now + 60 * MIN;
      hub.routines.nextAlarmAt = () => next;
      await hub.refreshAlarm();
      expect(await state.storage.getAlarm()).toBe(next);

      let setCalls = 0;
      let deleteCalls = 0;
      const origSet = state.storage.setAlarm.bind(state.storage);
      const origDelete = state.storage.deleteAlarm.bind(state.storage);
      state.storage.setAlarm = async (when) => {
        setCalls += 1;
        await origSet(when);
      };
      state.storage.deleteAlarm = async () => {
        deleteCalls += 1;
        await origDelete();
      };

      await hub.refreshAlarm();
      await hub.alarm();
      expect(setCalls).toBe(0);
      expect(deleteCalls).toBe(0);
      expect(await state.storage.getAlarm()).toBe(next);
    });
  });

  it("T9 skips deleteAlarm when no alarm exists and nothing is due", async () => {
    await at("alarm-t9", async (hub, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
      let setCalls = 0;
      let deleteCalls = 0;
      const origSet = state.storage.setAlarm.bind(state.storage);
      const origDelete = state.storage.deleteAlarm.bind(state.storage);
      state.storage.setAlarm = async (when) => {
        setCalls += 1;
        await origSet(when);
      };
      state.storage.deleteAlarm = async () => {
        deleteCalls += 1;
        await origDelete();
      };

      await hub.refreshAlarm();
      expect(setCalls).toBe(0);
      expect(deleteCalls).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("T10 deletes an existing alarm once when candidates become empty", async () => {
    await at("alarm-t10", async (hub, state) => {
      const now = Date.now();
      hub.setTestNow(now);
      hub.routines.nextAlarmAt = () => now + 60 * MIN;
      await hub.refreshAlarm();
      expect(await state.storage.getAlarm()).toBe(now + 60 * MIN);

      hub.routines.nextAlarmAt = () => null;
      let setCalls = 0;
      let deleteCalls = 0;
      const origSet = state.storage.setAlarm.bind(state.storage);
      const origDelete = state.storage.deleteAlarm.bind(state.storage);
      state.storage.setAlarm = async (when) => {
        setCalls += 1;
        await origSet(when);
      };
      state.storage.deleteAlarm = async () => {
        deleteCalls += 1;
        await origDelete();
      };

      await hub.refreshAlarm();
      expect(deleteCalls).toBe(1);
      expect(setCalls).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();

      // Calling again while already alarm-free does not issue another delete.
      await hub.refreshAlarm();
      expect(deleteCalls).toBe(1);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("T11 overwrites an expired alarm with a later failure-backoff deadline", async () => {
    await at("alarm-t11", async (hub, state) => {
      // Pin hub.now() ahead of wall clock so workerd stores the exact `now - MIN`
      // timestamp without clamping it to real Date.now() while hub still sees it as overdue.
      const now = Date.now() + 10 * MIN;
      hub.setTestNow(now);
      hub.routines.nextAlarmAt = () => now - MIN;

      // Write an already-expired candidate first (no overdueAt).
      await hub.refreshAlarm();
      expect(await state.storage.getAlarm()).toBe(now - MIN);

      const writes: number[] = [];
      const origSet = state.storage.setAlarm.bind(state.storage);
      state.storage.setAlarm = async (when) => {
        writes.push(when instanceof Date ? when.getTime() : when);
        await origSet(when);
      };

      // A later failure-backoff overdueAt must overwrite the older expired alarm.
      await hub.refreshAlarm(now + 30_000);
      expect(writes).toEqual([now + 30_000]);
      expect(await state.storage.getAlarm()).toBe(now + 30_000);

      // Reset to expired alarm and drive real failing alarm() backoff repeatedly
      // so later backoff deadlines keep replacing earlier ones without looping tightly.
      writes.length = 0;
      await hub.refreshAlarm();
      expect(await state.storage.getAlarm()).toBe(now - MIN);
      writes.length = 0;
      hub.routines.tick = boom;
      const seen: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        await hub.alarm();
        const scheduled = await state.storage.getAlarm();
        expect(scheduled).not.toBeNull();
        seen.push((scheduled ?? 0) - now);
      }
      expect(seen).toEqual([30_000, 60_000, 120_000, 240_000]);
      expect(writes).toEqual([now + 30_000, now + 60_000, now + 120_000, now + 240_000]);
    });
  });
});
