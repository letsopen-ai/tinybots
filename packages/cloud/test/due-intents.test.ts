import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { WORK_STATES, type ApiWorkV2 } from "@tinybots/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotDO } from "../src/bot-do";
import { HubDO } from "../src/hub-do";
import {
  DUE_INTENT_BATCH,
  DUE_INTENT_LEASE_MS,
  type DueIntentClaim,
  type DueIntentInput,
  type DueIntentKind,
  type DueIntentStore,
} from "../src/hub/due-intents";
import { initializeSchema } from "../src/hub/schema";
import { refreshWorkWatch } from "../src/work/watch";
import { hubStub } from "./helpers";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const KINDS: DueIntentKind[] = ["work.question", "work.no_run"];

type Hub = {
  alarm(): Promise<void>;
  setTestNow(now: number | null): void;
  dueIntents: DueIntentStore;
  runDueIntent(claim: DueIntentClaim): Promise<void>;
  syncDueIntents(input: {
    botId: string;
    kinds: DueIntentKind[];
    intents: DueIntentInput[];
  }): Promise<void>;
  createBot(input: { id: string; name: string }): Promise<unknown>;
  deleteBot(id: string): Promise<boolean>;
};
type Row = Record<string, string | number | null>;

const inHub = <T>(name: string, fn: (hub: Hub, state: DurableObjectState) => Promise<T>) =>
  runInDurableObject(hubStub(name) as never, (hub: HubDO, state) =>
    fn(hub as unknown as Hub, state),
  );
const rowsOf = (state: DurableObjectState) =>
  state.storage.sql.exec<Row>("SELECT * FROM due_intents ORDER BY bot_id, subject_id").toArray();
const intent = (subjectId: string, dueAt: number, extra: Partial<DueIntentInput> = {}) => ({
  kind: "work.question" as const,
  subjectId,
  revision: "r1",
  dueAt,
  ...extra,
});

describe("due intents in the Hub", () => {
  it("H1 sets no alarm when nothing is pending", async () => {
    await inHub("due-h1", async (hub, state) => {
      await hub.createBot({ id: "b", name: "Bot" });
      expect(await state.storage.getAlarm()).toBeNull();
      await hub.syncDueIntents({ botId: "b", kinds: KINDS, intents: [] });
      await hub.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
      const at = Date.now() + DAY;
      await hub.syncDueIntents({ botId: "b", kinds: KINDS, intents: [intent("w", at)] });
      expect(await state.storage.getAlarm()).toBe(at);
      await hub.syncDueIntents({ botId: "b", kinds: KINDS, intents: [] });
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("H2 replaces only the bot's rows of the named kinds, and keeps tries for the same revision", async () => {
    await inHub("due-h2", async (hub, state) => {
      const store = hub.dueIntents;
      store.replace("a", KINDS, [intent("w1", 100), intent("w2", 100, { kind: "work.no_run" })], 1);
      store.replace("b", KINDS, [intent("w1", 100)], 1);
      store.replace("a", ["work.question"], [], 1);
      expect(rowsOf(state).map((row) => [row.bot_id, row.kind])).toEqual([
        ["a", "work.no_run"],
        ["b", "work.question"],
      ]);

      for (const claim of store.claimDue(100)) store.fail(claim, 100);
      const same = rowsOf(state)[1]!;
      expect(same).toMatchObject({ attempts: 1, due_at: 100 + MIN });
      store.replace("b", KINDS, [intent("w1", 100)], 200);
      expect(rowsOf(state)[1]).toEqual(same);
      store.replace("b", KINDS, [intent("w1", 500, { revision: "r2" })], 200);
      expect(rowsOf(state)[1]).toMatchObject({ attempts: 0, due_at: 500, revision: "r2" });

      const before = rowsOf(state);
      expect(() => store.replace("a", ["party.turn" as never], [], 1)).toThrow();
      for (const dueAt of [Number.NaN, 1.5]) {
        expect(() => store.replace("a", ["work.question"], [intent("x", dueAt)], 1)).toThrow();
      }
      expect(() => store.replace("a", ["work.no_run"], [intent("x", 1)], 1)).toThrow();
      expect(rowsOf(state)).toEqual(before);
    });
  });

  it("H3 ignores a kind this version does not know", async () => {
    await inHub("due-h3", async (hub, state) => {
      state.storage.sql.exec(
        `INSERT INTO due_intents (kind, bot_id, subject_id, revision, due_at, created_at)
         VALUES ('later.kind', 'b', 's', 'r', 1, 1)`,
      );
      expect(hub.dueIntents.nextDueAt()).toBeNull();
      expect(hub.dueIntents.claimDue(Date.now())).toEqual([]);
      await hub.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("H4 tries again after 1, 5 and 30 minutes, then parks without an alarm", async () => {
    await inHub("due-h4", async (hub, state) => {
      let now = Date.now();
      hub.setTestNow(now);
      await hub.createBot({ id: "b", name: "Bot" });
      let tries = 0;
      hub.runDueIntent = async () => {
        tries += 1;
        throw new Error("private detail");
      };
      await hub.syncDueIntents({ botId: "b", kinds: KINDS, intents: [intent("w", now)] });
      const waits: Array<number | null> = [];
      for (let i = 0; i < 4; i += 1) {
        await hub.alarm();
        const at = await state.storage.getAlarm();
        waits.push(at === null ? null : at - now);
        now = at ?? now + DAY;
        hub.setTestNow(now);
      }
      expect(waits).toEqual([MIN, 5 * MIN, 30 * MIN, null]);
      await hub.alarm();
      expect(tries).toBe(4);
      expect(rowsOf(state)[0]!.parked_at).not.toBeNull();
      // Sending the same revision does not wake it. A new one does.
      await hub.syncDueIntents({ botId: "b", kinds: KINDS, intents: [intent("w", now)] });
      expect(await state.storage.getAlarm()).toBeNull();
      const again = [intent("w", now + MIN, { revision: "r2" })];
      await hub.syncDueIntents({ botId: "b", kinds: KINDS, intents: again });
      expect(await state.storage.getAlarm()).toBe(now + MIN);
    });
  });

  it("H5 gives a try that never reported back to a later alarm, and parks after the fourth", async () => {
    await inHub("due-h5", async (hub, state) => {
      const store = hub.dueIntents;
      store.replace("b", KINDS, [intent("w", 1_000)], 1);
      let now = 1_000;
      for (let attempts = 1; attempts <= 4; attempts += 1) {
        expect(store.claimDue(now)).toMatchObject([{ attempts }]);
        expect(store.claimDue(now + DUE_INTENT_LEASE_MS - 1)).toEqual([]);
        expect(store.nextDueAt()).toBe(now + DUE_INTENT_LEASE_MS);
        now += DUE_INTENT_LEASE_MS;
      }
      expect(store.claimDue(now)).toEqual([]);
      expect(store.nextDueAt()).toBeNull();
      expect(rowsOf(state)[0]).toMatchObject({ parked_at: now, lease_token: null });
    });
  });

  it("H6 leaves a row that changed or was taken over during the try", async () => {
    await inHub("due-h6", async (hub, state) => {
      const store = hub.dueIntents;
      store.replace("b", KINDS, [intent("w", 1)], 1);
      const [old] = store.claimDue(1);
      store.replace("b", KINDS, [intent("w", 900, { revision: "r2" })], 1);
      const replaced = rowsOf(state);
      store.finish(old!);
      store.fail(old!, 5);
      expect(rowsOf(state)).toEqual(replaced);
      const [first] = store.claimDue(900);
      const [second] = store.claimDue(900 + DUE_INTENT_LEASE_MS);
      store.finish(first!);
      expect(rowsOf(state)).toHaveLength(1);
      store.finish(second!);
      expect(rowsOf(state)).toHaveLength(0);
    });
  });

  it("H7 works in batches, and one bot that fails or hangs does not stop the others", async () => {
    await inHub("due-h7", async (hub, state) => {
      const now = Date.now();
      hub.setTestNow(now);
      const ran: string[] = [];
      const realTimeout = globalThis.setTimeout;
      const bots = (hub as unknown as { env: { BOT: unknown } }).env;
      const realEnv = bots.BOT;
      for (const id of ["a", "b", "c"]) await hub.createBot({ id, name: id });
      hub.dueIntents.replace("a", KINDS, [intent("fails", 1)], 1);
      hub.dueIntents.replace("b", KINDS, [intent("hangs", 1)], 1);
      const many = Array.from({ length: DUE_INTENT_BATCH }, (_, i) => intent(`w${i}`, 2));
      hub.dueIntents.replace("c", KINDS, many, 1);
      (hub as unknown as { env: unknown }).env = {
        ...bots,
        BOT: {
          idFromName: (id: string) => id,
          get: () => ({
            runDueIntent: async (input: { subjectId: string }) => {
              if (input.subjectId === "fails") throw new Error("private detail");
              if (input.subjectId === "hangs") return new Promise<void>(() => undefined);
              ran.push(input.subjectId);
            },
          }),
        },
      };
      // Only the 20 second limit is shortened.
      globalThis.setTimeout = ((fn: () => void, ms?: number) =>
        realTimeout(fn, ms === 20_000 ? 5 : ms)) as typeof setTimeout;
      try {
        await hub.alarm();
        expect(ran).toHaveLength(DUE_INTENT_BATCH - 2);
        // Two rows are still due now, so the alarm comes back at once.
        expect(await state.storage.getAlarm()).toBeLessThan(now + MIN);
        await hub.alarm();
      } finally {
        globalThis.setTimeout = realTimeout;
        (hub as unknown as { env: unknown }).env = { ...bots, BOT: realEnv };
      }
      expect(ran).toHaveLength(DUE_INTENT_BATCH);
      expect(rowsOf(state).map((row) => [row.subject_id, row.attempts, row.due_at])).toEqual([
        ["fails", 1, now + MIN],
        ["hangs", 1, now + MIN],
      ]);
      expect(await state.storage.getAlarm()).toBe(now + MIN);
    });
  });

  it("H8 deletes a bot's rows with the bot, and ignores its last list", async () => {
    await inHub("due-h8", async (hub, state) => {
      const now = Date.now();
      for (const id of ["a", "b"]) {
        await hub.createBot({ id, name: id });
        await hub.syncDueIntents({ botId: id, kinds: KINDS, intents: [intent("w", now + DAY)] });
      }
      await hub.deleteBot("a");
      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: [intent("w", now + MIN)] });
      expect(rowsOf(state).map((row) => row.bot_id)).toEqual(["b"]);
      expect(await state.storage.getAlarm()).toBe(now + DAY);
    });
  });

  it("H9 upgrades a Hub without the table once", async () => {
    await inHub("due-h9", async (_hub, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE due_intents");
      sql.exec("DELETE FROM schema_migrations WHERE version = 34");
      const tx = <T>(work: () => T) => state.storage.transactionSync(work);
      expect(initializeSchema(sql, { transactionSync: tx }).appliedVersions).toEqual([34]);
      expect(initializeSchema(sql, { transactionSync: tx }).appliedVersions).toEqual([]);
      expect(rowsOf(state)).toEqual([]);
    });
  });
});

describe("given-up due intents in the Inbox", () => {
  type Inbox = Hub & {
    listInbox(input: { botId: string; limit?: number; cursor?: { at: number; id: string } }): Promise<{
      items: Array<Record<string, unknown>>;
      nextCursor: string | null;
      pending: number;
    }>;
    resolveParkedTask(
      botId: string,
      id: string,
      decision: "retry" | "dismiss",
    ): Promise<{ ok: boolean; value?: { pending: number }; code?: string }>;
    updateBot(id: string, patch: object): Promise<unknown>;
    broadcastAppEvent(event: object): void;
  };
  /** Gives up on everything planned for now. Returns the last time. */
  async function giveUp(hub: Hub, start: number): Promise<number> {
    let now = start;
    hub.runDueIntent = async () => {
      throw new Error("private detail");
    };
    for (const wait of [0, MIN, 5 * MIN, 30 * MIN]) {
      now += wait;
      hub.setTestNow(now);
      await hub.alarm();
    }
    return now;
  }
  const withInbox = (
    name: string,
    fn: (hub: Inbox, state: DurableObjectState, seen: { events: Row[]; logs: unknown[] }) => Promise<void>,
  ) =>
    inHub(name, async (raw, state) => {
      const hub = raw as Inbox;
      const events: Row[] = [];
      hub.broadcastAppEvent = (event) => void events.push(event as Row);
      const logs: unknown[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((line) => void logs.push(line));
      try {
        await fn(hub, state, { events, logs });
      } finally {
        log.mockRestore();
        hub.setTestNow(null);
      }
    });

  it("P1 logs one short line and shows the task once it is parked", async () => {
    await withInbox("parked-1", async (hub, state, { events, logs }) => {
      await hub.createBot({ id: "a", name: "A" });
      await hub.createBot({ id: "b", name: "B" });
      const start = Date.now();
      hub.setTestNow(start);
      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: [intent("work_1", start)] });
      hub.runDueIntent = async () => {
        throw new Error("private detail");
      };
      await hub.alarm();
      expect((await hub.listInbox({ botId: "a" })).items).toEqual([]);
      expect(logs).toEqual([]);
      events.length = 0;

      const now = await giveUp(hub, start + MIN);
      expect(await hub.listInbox({ botId: "a" })).toEqual({
        items: [
          {
            type: "task",
            id: "task:work.question:work_1",
            botId: "a",
            task: "work",
            workId: "work_1",
            attempts: 4,
            createdAt: rowsOf(state)[0]!.parked_at,
          },
        ],
        nextCursor: null,
        pending: 1,
      });
      expect(now).toBeGreaterThan(start);
      expect(logs).toEqual([
        { event: "due_intent_parked", kind: "work.question", botId: "a", attempts: 4 },
      ]);
      expect(events.filter((event) => event.type === "inbox.changed")).toMatchObject([
        { botId: "a", pending: 1 },
      ]);
      expect((await hub.listInbox({ botId: "b" })).pending).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("P2 also shows a task whose last try never reported back, and no unknown kind", async () => {
    await withInbox("parked-2", async (hub, state, { logs }) => {
      await hub.createBot({ id: "a", name: "A" });
      const now = Date.now();
      hub.setTestNow(now);
      state.storage.sql.exec(
        `INSERT INTO due_intents (kind, bot_id, subject_id, revision, due_at, attempts, lease_token, lease_until, created_at)
         VALUES ('memory.dream', 'a', 'a', 'r', 1, 4, 'gone', 2, 1), ('later.kind', 'a', 's', 'r', 1, 4, 'gone', 2, 1)`,
      );
      await hub.alarm();
      const page = await hub.listInbox({ botId: "a" });
      expect(page.items).toMatchObject([{ id: "task:memory.dream:a", task: "memory", createdAt: now }]);
      expect(page.items[0]).not.toHaveProperty("workId");
      expect(page.pending).toBe(1);
      expect(logs).toEqual([{ event: "due_intent_parked", kind: "memory.dream", botId: "a", attempts: 4 }]);
      await hub.alarm();
      expect(logs).toHaveLength(1);
    });
  });

  it("P3 tries four more times after Try again, and then shows it again", async () => {
    await withInbox("parked-3", async (hub, state) => {
      await hub.createBot({ id: "a", name: "A" });
      const start = Date.now();
      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: [intent("w", start)] });
      const now = await giveUp(hub, start);
      const id = "task:work.question:w";
      expect(await hub.resolveParkedTask("other", id, "retry")).toMatchObject({ code: "task_not_found" });
      expect(await hub.resolveParkedTask("a", id, "retry")).toEqual({ ok: true, value: { pending: 0 } });
      expect(await state.storage.getAlarm()).toBe(now);
      expect(await hub.resolveParkedTask("a", id, "retry")).toMatchObject({ ok: false });
      let tries = 0;
      hub.runDueIntent = async () => void (tries += 1);
      await hub.alarm();
      expect(tries).toBe(1);
      expect(rowsOf(state)).toEqual([]);

      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: [intent("w", now)] });
      const later = await giveUp(hub, now);
      await hub.resolveParkedTask("a", id, "retry");
      await giveUp(hub, later);
      expect(rowsOf(state)[0]).toMatchObject({ attempts: 4 });
      expect((await hub.listInbox({ botId: "a" })).pending).toBe(1);
    });
  });

  it("P4 keeps a dismissed task away until its reason is new", async () => {
    await withInbox("parked-4", async (hub, state) => {
      await hub.createBot({ id: "a", name: "A" });
      const start = Date.now();
      const list = [intent("w", start)];
      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: list });
      const now = await giveUp(hub, start);
      const id = "task:work.question:w";
      expect(await hub.resolveParkedTask("a", id, "dismiss")).toEqual({ ok: true, value: { pending: 0 } });
      expect(await hub.resolveParkedTask("a", id, "dismiss")).toMatchObject({ ok: false });
      expect(await hub.resolveParkedTask("a", id, "retry")).toMatchObject({ ok: false });
      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: list });
      await hub.alarm();
      expect(await hub.listInbox({ botId: "a" })).toMatchObject({ items: [], pending: 0 });
      expect(await state.storage.getAlarm()).toBeNull();

      const fresh = [intent("w", now, { revision: "r2" })];
      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: fresh });
      await giveUp(hub, now);
      expect((await hub.listInbox({ botId: "a" })).pending).toBe(1);
    });
  });

  it("P5 takes the task away when the bot moved on or its memory was turned off", async () => {
    await withInbox("parked-5", async (hub, _state, { events }) => {
      await hub.createBot({ id: "a", name: "A" });
      const start = Date.now();
      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: [intent("w", start)] });
      hub.dueIntents.replace(
        "a",
        ["memory.dream"],
        [{ kind: "memory.dream", subjectId: "a", revision: "r", dueAt: start }],
        start,
      );
      await giveUp(hub, start);
      expect((await hub.listInbox({ botId: "a" })).pending).toBe(2);
      events.length = 0;
      await hub.syncDueIntents({ botId: "a", kinds: KINDS, intents: [] });
      await hub.updateBot("a", { autoMemory: false });
      expect(events.filter((event) => event.type === "inbox.changed")).toMatchObject([
        { pending: 1 },
        { pending: 0 },
      ]);
    });
  });

  it("P6 pages tasks that were parked at the same moment", async () => {
    await withInbox("parked-6", async (hub) => {
      await hub.createBot({ id: "a", name: "A" });
      const start = Date.now();
      await hub.syncDueIntents({
        botId: "a",
        kinds: KINDS,
        intents: ["w1", "w2", "w3"].map((id) => intent(id, start)),
      });
      await giveUp(hub, start);
      const ids: unknown[] = [];
      let cursor: { at: number; id: string } | undefined;
      for (let page = 0; page < 3; page += 1) {
        const read = await hub.listInbox({ botId: "a", limit: 1, ...(cursor ? { cursor } : {}) });
        ids.push(...read.items.map((item) => item.workId));
        const [at, ...id] = (read.nextCursor ?? "0~").split("~");
        cursor = { at: Number(at), id: id.join("~") };
      }
      expect(ids).toEqual(["w3", "w2", "w1"]);
    });
  });

  it("P7 answers over the API and refuses other answers", async () => {
    const { handleDeckApi } = await import("../src/deck/api");
    const hub = hubStub("hub");
    await hub.createBot({ id: "parked_api", name: "A" });
    await inHub("hub", async (_hub, state) => {
      state.storage.sql.exec(
        `INSERT INTO due_intents (kind, bot_id, subject_id, revision, due_at, attempts, parked_at, created_at)
         VALUES ('work.question', 'parked_api', 'w/1', 'r', 1, 4, 5, 1)`,
      );
    });
    const id = encodeURIComponent("task:work.question:w/1");
    const post = async (itemId: string, decision: string) =>
      (await handleDeckApi(
        new Request("https://hub.example.test/", { method: "POST", body: JSON.stringify({ decision }) }),
        env as never,
        hub as never,
        ["api", "bots", "parked_api", "inbox", itemId],
      ))!;
    expect((await post(id, "happened")).status).toBe(400);
    expect((await post(id, "dismiss")).status).toBe(200);
    expect((await post(id, "dismiss")).status).toBe(404);
    // Another kind of item still takes only its own answers.
    expect((await post("some_result", "dismiss")).status).toBe(400);
    await hub.deleteBot("parked_api");
  });
});

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  releaseHeldTool(runId: string): Promise<void>;
  sendMessage(input: Record<string, string>): Promise<unknown>;
  listWorks(botId: string): Promise<ApiWorkV2[]>;
  sendToWork(botId: string, workId: string, text: string, mode: string, author: string): Promise<{ ok: boolean }>;
  deleteWork(botId: string, workId: string): Promise<boolean>;
  runDueIntent(input: Record<string, string>): Promise<void>;
  getDebugState(botId: string): Promise<{ parkedTools: unknown[] }>;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 8_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe("stuck Work", () => {
  const originalSync = HubDO.prototype.syncDueIntents;
  let syncs = 0;
  let failing = false;

  beforeEach(async () => {
    syncs = 0;
    failing = false;
    HubDO.prototype.syncDueIntents = async function (input) {
      // These tests are about Work. Dream has its own.
      if (input.kinds.includes("memory.dream")) return;
      syncs += 1;
      if (failing) throw new Error("Hub is away");
      return originalSync.call(this, input);
    };
    await inHub("hub", async (_hub, state) => {
      state.storage.sql.exec("DELETE FROM due_intents");
    });
  });
  afterEach(async () => {
    HubDO.prototype.syncDueIntents = originalSync;
    await inHub("hub", async (hub) => hub.setTestNow(null));
  });

  async function setup(name: string) {
    const hub = hubStub("hub");
    const botId = `bot_due_${name}`;
    const sessionId = `sess_due_${name}`;
    await hub.upsertModelConnection({
      id: "ai_gateway",
      kind: "ai_gateway",
      label: "Gateway",
      configJson: JSON.stringify({ gatewayId: "test", modelId: "fake-model" }),
      status: "ready",
    });
    await hub.createBot({
      id: botId,
      name: `Bot ${name}`,
      modelConnectionId: "ai_gateway",
      modelId: "fake-model",
      workEnabled: true,
    });
    await hub.createSession({ id: sessionId, botId, title: "Chat" });
    const raw = env.BOT.get(env.BOT.idFromName(botId));
    const bot = raw as unknown as BotRpc;
    await bot.configureTestModel({});
    await bot.ensureSession(botId, sessionId, "Chat");
    const sql = <T>(fn: (sql: SqlStorage) => T) =>
      runInDurableObject(raw as never, (_bot: BotDO, state) => fn(state.storage.sql));
    return {
      botId,
      raw,
      bot,
      sql,
      work: async () => (await bot.listWorks(botId))[0]!,
      start: (turns: unknown[]) =>
        bot
          .scriptTurns([
            {
              kind: "toolCall",
              id: `call_${name}`,
              name: "start_work",
              args: { title: "Trip", brief: "Plan the trip", when_done: "card" },
            },
            { kind: "text", text: "Started." },
            ...turns,
          ])
          .then(() =>
            bot.sendMessage({ botId, sessionId, sessionTitle: "Chat", text: "Plan the trip" }),
          ),
      watch: () => sql((s) => s.exec<Row>("SELECT * FROM bot_work_watch").toArray()),
      restart: async () => {
        await evictDurableObject(raw as never);
        await bot.listWorks(botId);
      },
    };
  }
  const ask = (id: string) => [
    { kind: "toolCall", id, name: "ask_owner", args: { question: "Which secret city?" } },
    { kind: "text", text: "Waiting." },
  ];
  const hubRows = () => inHub("hub", async (_hub, state) => rowsOf(state));
  const fireAt = (now: number) =>
    inHub("hub", async (hub) => {
      hub.setTestNow(now);
      await hub.alarm();
    });

  it("W1 marks a question that nobody answered for an hour", async () => {
    const s = await setup("question");
    await s.start(ask("q1"));
    await until(async () => (await hubRows()).length === 1);
    const [row] = await hubRows();
    const [watch] = await s.watch();
    expect(row).toMatchObject({
      kind: "work.question",
      bot_id: s.botId,
      subject_id: (await s.work()).id,
      due_at: (watch!.since as number) + 60 * 60_000,
    });
    expect(JSON.stringify(row)).not.toMatch(/secret city|trip/i);
    await inHub("hub", async (_hub, state) => {
      expect(await state.storage.getAlarm()).toBeLessThanOrEqual(row!.due_at as number);
    });
    await fireAt((row!.due_at as number) - 1);
    expect((await s.work()).stalled).toBeUndefined();
    await fireAt(row!.due_at as number);
    const work = await s.work();
    expect(work.state).toBe("needs_you");
    expect(work.stalled).toEqual({ reason: "question", since: watch!.since });
    expect(await hubRows()).toEqual([]);
    const event = await s.sql(
      (sql) =>
        sql
          .exec<{ data_json: string }>(
            "SELECT data_json FROM bot_events WHERE event_type = 'work.changed' AND call_id = ?",
            work.id,
          )
          .one().data_json,
    );
    expect(JSON.parse(event).work.stalled).toEqual(work.stalled);

    // Once per episode, also after a restart.
    await s.restart();
    await until(async () => syncs >= 2);
    expect(await hubRows()).toEqual([]);
    expect((await s.work()).stalled).toEqual(work.stalled);
  });

  it("W2 stops watching when the owner answers, and starts again for a new question", async () => {
    const s = await setup("answer");
    await s.start(ask("q1"));
    await until(async () => (await hubRows()).length === 1);
    const [first] = await hubRows();
    const { id } = await s.work();
    await s.bot.scriptTurns(ask("q2"));
    await s.bot.sendToWork(s.botId, id, "Rome", "next_step", "owner");
    await until(async () => {
      const [row] = await hubRows();
      return row !== undefined && row.revision !== first!.revision;
    });
    // A late call for the first question does nothing.
    const late = { botId: s.botId, kind: "work.question", subjectId: id };
    await s.bot.runDueIntent({ ...late, revision: first!.revision as string });
    expect((await s.work()).stalled).toBeUndefined();
    await s.bot.scriptTurns([{ kind: "text", text: "Planned." }]);
    await s.bot.sendToWork(s.botId, id, "May", "next_step", "owner");
    await until(async () => (await s.work()).state === "done");
    await until(async () => (await hubRows()).length === 0);
    expect(await s.watch()).toEqual([]);
  });

  it("W3 marks a running Work whose run is gone, and clears it when it moves again", async () => {
    const s = await setup("norun");
    await s.start([{ kind: "text", text: "Planned." }]);
    await until(async () => (await s.work())?.state === "done");
    await s.sql((sql) => sql.exec("UPDATE bot_work SET state = 'running', finished_at = NULL"));
    const before = Date.now();
    await s.restart();
    await until(async () => (await hubRows()).length === 1);
    const [row] = await hubRows();
    expect(row!.kind).toBe("work.no_run");
    // It counts from when it was first seen, not from before the update.
    expect(row!.due_at).toBeGreaterThanOrEqual(before + 10 * MIN);
    await fireAt(row!.due_at as number);
    const work = await s.work();
    expect(work.stalled?.reason).toBe("no_run");
    await s.bot.scriptTurns([{ kind: "text", text: "Planned again." }]);
    await s.bot.sendToWork(s.botId, work.id, "Go on", "next_step", "owner");
    await until(async () => (await s.work()).state === "done");
    expect((await s.work()).stalled).toBeUndefined();
  });

  it("W4 asks the Hub for nothing while a Work runs and ends normally", async () => {
    const s = await setup("normal");
    await s.bot.setHoldTool(null, true);
    await s.start([
      { kind: "toolCall", id: "t1", name: "current_time", args: { timezone: "UTC" } },
      { kind: "text", text: "Planned." },
    ]);
    await until(async () => (await s.bot.getDebugState(s.botId)).parkedTools.length === 1);
    expect(await s.watch()).toEqual([]);
    const { currentRunId } = await s.work();
    await s.bot.setHoldTool(null, false);
    await s.bot.releaseHeldTool(currentRunId!);
    await until(async () => (await s.work()).state === "done");
    expect(syncs).toBe(0);
  });

  it("W5 tells the Hub again after it was away, also after a restart", async () => {
    const s = await setup("away");
    failing = true;
    await s.start(ask("q1"));
    await until(async () => syncs >= 1);
    expect(await hubRows()).toEqual([]);
    failing = false;
    await until(async () => (await hubRows()).length === 1);

    await inHub("hub", async (_hub, state) => {
      state.storage.sql.exec("DELETE FROM due_intents");
    });
    await s.sql((sql) => sql.exec("DELETE FROM bot_kv WHERE k = 'work_intents_synced'"));
    await s.restart();
    await until(async () => (await hubRows()).length === 1);
  });

  it("W6 marks an overdue Work at the next start even if the Hub gave up", async () => {
    const s = await setup("overdue");
    await s.start(ask("q1"));
    await until(async () => (await hubRows()).length === 1);
    await inHub("hub", async (_hub, state) => {
      state.storage.sql.exec("UPDATE due_intents SET parked_at = 1");
    });
    const since = Date.now() - DAY - MIN;
    await s.sql((sql) => sql.exec("UPDATE bot_work_watch SET since = ?", since));
    await s.restart();
    await until(async () => (await s.work()).stalled !== undefined);
    expect((await s.work()).stalled).toEqual({ reason: "question", since });
    await until(async () => (await hubRows()).length === 0);
  });

  it("W7 forgets a deleted Work", async () => {
    const s = await setup("delete");
    await s.start(ask("q1"));
    await until(async () => (await hubRows()).length === 1);
    expect(await s.bot.deleteWork(s.botId, (await s.work()).id)).toBe(true);
    expect(await s.watch()).toEqual([]);
    await until(async () => (await hubRows()).length === 0);
  });

  it("W8 refuses a call for another bot or an unknown kind", async () => {
    const s = await setup("refuse");
    await runInDurableObject(s.raw as never, async (bot: BotDO) => {
      const call = { botId: s.botId, kind: "work.question", subjectId: "x", revision: "r" };
      await expect(bot.runDueIntent({ ...call, botId: "other" })).rejects.toThrow("not for this bot");
      await expect(bot.runDueIntent({ ...call, kind: "later.kind" })).rejects.toThrow();
      await expect(bot.runDueIntent(call)).resolves.toBeUndefined();
    });
  });

  it("W9 watches a Work that waits for the owner, or a running Work without a live run", async () => {
    const s = await setup("table");
    await s.sql((sql) => {
      const add = (state: string, needs: string | null, run: string | null) => {
        const id = [state, needs, run].join("/");
        const runId = run ? `run_${id}` : null;
        sql.exec(
          `INSERT INTO bot_work (id, title, brief, source, thread_session_id, state, needs, current_run_id, created_at)
           VALUES (?, 't', 'b', 'chat', ?, ?, ?, ?, 1)`,
          id,
          `s_${id}`,
          state,
          needs,
          runId,
        );
        if (!run) return;
        sql.exec(
          `INSERT INTO bot_runs
             (id, bot_id, session_id, session_title, operation_id, status, started_at, updated_at,
              connection_id, connection_kind, model_id, origin, work_id)
           VALUES (?, ?, ?, 't', ?, ?, 1, 1, 'c', 'ai_gateway', 'm', 'chat', ?)`,
          runId,
          s.botId,
          `s_${id}`,
          `op_${id}`,
          run,
          id,
        );
      };
      for (const state of WORK_STATES) if (state !== "needs_you") add(state, null, null);
      for (const needs of ["approval", "secret", "question"]) add("needs_you", needs, null);
      for (const run of ["running", "paused", "stopping", "done", "failed"]) add("running", null, run);
      refreshWorkWatch(sql, 5, null);
      const seen = () =>
        sql.exec<Row>("SELECT work_id, reason, since FROM bot_work_watch ORDER BY work_id").toArray();
      const expected = [
        { work_id: "needs_you/approval/", reason: "approval", since: 5 },
        { work_id: "needs_you/question/", reason: "question", since: 5 },
        { work_id: "needs_you/secret/", reason: "secret", since: 5 },
        { work_id: "running//", reason: "no_run", since: 5 },
        { work_id: "running//done", reason: "no_run", since: 5 },
        { work_id: "running//failed", reason: "no_run", since: 5 },
      ];
      expect(seen()).toEqual(expected);
      // Staying in the state keeps the first time.
      refreshWorkWatch(sql, 9, null);
      expect(seen()).toEqual(expected);
      // From one reason straight to the other starts again.
      sql.exec("UPDATE bot_work SET state = 'running', needs = NULL WHERE id = 'needs_you/question/'");
      refreshWorkWatch(sql, 9, "needs_you/question/");
      expect(seen()[1]).toEqual({ work_id: "needs_you/question/", reason: "no_run", since: 9 });
      sql.exec("DELETE FROM bot_work");
      sql.exec("DELETE FROM bot_runs");
      refreshWorkWatch(sql, 9, null);
      expect(seen()).toEqual([]);
    });
  });
});
