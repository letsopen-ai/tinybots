import { createExecutionContext, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleApi } from "../src/api/index";
import { BotDO } from "../src/bot-do";
import { HubDO } from "../src/hub-do";
import { hasMemoriesFts, initializeSchema } from "../src/hub/schema";
import { HubStore } from "../src/hub/store";
import { hubStub } from "./helpers";

type Row = Record<string, string | number | null>;

/** A Hub as an older version left it: `gone` was deleted, but its memories were not. */
const before = (name: string, fn: (sql: SqlStorage, upgrade: () => number[], store: HubStore) => void) =>
  runInDurableObject(hubStub(name) as never, (_hub: unknown, state: DurableObjectState) => {
    const { sql } = state.storage;
    const transactionSync = <T>(run: () => T) => state.storage.transactionSync(run);
    const store = new HubStore(sql, { transactionSync });
    for (const id of ["here", "gone", "gone_too"]) store.createBot({ id, name: id });
    const save = (botId: string, scope: "bot" | "global", text: string) =>
      store.applyMemorySave({
        callId: `${scope}_${text}`, runId: `run_${botId}`, botId, sessionId: `s_${botId}`, scope, kind: "fact", text,
      }).memory;
    save("here", "bot", "Kept apple");
    store.deleteMemory(save("here", "bot", "Kept forgotten berry").id);
    save("here", "global", "Kept shared cherry");
    store.createMemory({ scope: "bot", botId: "here", kind: "fact", text: "Kept owner date", author: "owner" });
    save("gone", "bot", "Orphan elder");
    store.deleteMemory(save("gone", "bot", "Orphan forgotten fig").id);
    save("gone", "global", "Kept shared grape");
    store.createMemory({ scope: "bot", botId: "gone_too", kind: "fact", text: "Orphan owner hazel", author: "owner" });
    sql.exec("DELETE FROM bots WHERE id IN ('gone', 'gone_too')");
    sql.exec("DROP TABLE deleted_bots");
    sql.exec("DELETE FROM schema_migrations WHERE version = 37");
    fn(sql, () => initializeSchema(sql, { transactionSync }).appliedVersions, store);
  });

const again = (sql: SqlStorage) => {
  sql.exec("DROP TABLE deleted_bots");
  sql.exec("DELETE FROM schema_migrations WHERE version = 37");
};
const all = (sql: SqlStorage, query: string) => sql.exec<Row>(query).toArray();
const KEPT = ["Kept apple", "Kept forgotten berry", "Kept owner date", "Kept shared cherry", "Kept shared grape"];

/** Every table and column that holds a bot id when v37 runs. */
const NAMES_A_BOT = [
  "actions.bot_id",
  "approvals.bot_id",
  "bot_connector_tools.bot_id",
  "bot_connectors.bot_id",
  "credential_events.bot_id",
  "credential_requests.bot_id",
  "due_intents.bot_id",
  "machine_calls.bot_id",
  "machine_notes.author_bot_id",
  "machine_usage_marks.bot_id",
  "memories.author_bot_id",
  "memories.bot_id",
  "memory_batches.bot_id",
  "memory_tool_calls.bot_id",
  "routine_occurrences.bot_id",
  "routine_tool_calls.bot_id",
  "routines.bot_id",
  "screen_lease_queue.bot_id",
  "screen_lease_wakeups.bot_id",
  "screen_leases.bot_id",
  "sessions.bot_id",
  "soul_changes.bot_id",
  "soul_versions.bot_id",
  "unknown_results.bot_id",
  "usage_records.bot_id",
];

describe("the upgrade, for bots deleted earlier", () => {
  it("M1 deletes every private memory of a deleted bot, and changes no other row", async () => {
    await before("orphans-m1", (sql, upgrade) => {
      const others = () => [
        all(sql, "SELECT * FROM memories WHERE scope = 'global' OR bot_id = 'here' ORDER BY id"),
        all(sql, "SELECT * FROM memory_tool_calls WHERE bot_id = 'here' ORDER BY call_id"),
        all(sql, "SELECT * FROM memory_suppressions ORDER BY digest"),
        all(sql, "SELECT * FROM bots ORDER BY id"),
        all(sql, "SELECT * FROM hub_settings ORDER BY key"),
      ];
      const kept = others();
      expect(all(sql, "SELECT id FROM memories")).toHaveLength(8);
      expect(upgrade()).toEqual([37]);
      expect(all(sql, "SELECT text FROM memories ORDER BY text").map((row) => row.text)).toEqual(KEPT);
      expect(others()).toEqual(kept);
      expect(kept[1]).toHaveLength(3);
    });
  });

  it("M2 leaves no copy of the text in saved tool calls or in search", async () => {
    await before("orphans-m2", (sql, upgrade, store) => {
      expect(JSON.stringify(all(sql, "SELECT * FROM memory_tool_calls"))).toContain("Orphan elder");
      upgrade();
      expect(JSON.stringify(all(sql, "SELECT * FROM memory_tool_calls"))).not.toContain("gone");
      expect(hasMemoriesFts(sql)).toBe(true);
      expect(all(sql, "SELECT text FROM memories_fts ORDER BY text").map((row) => row.text)).toEqual(KEPT);
      // A shared memory stays for the other bots, also when a deleted bot wrote it.
      expect(store.listMemories({ scope: "global" }).map((memory) => memory.text)).toContain("Kept shared grape");
    });
  });

  it("M3 runs once, and does nothing when no bot was deleted", async () => {
    await before("orphans-m3", (sql, upgrade) => {
      upgrade();
      expect(upgrade()).toEqual([]);
      const left = all(sql, "SELECT * FROM memories ORDER BY id");
      again(sql);
      expect(upgrade()).toEqual([37]);
      expect(all(sql, "SELECT * FROM memories ORDER BY id")).toEqual(left);
    });
  });

  it("M4 saves the ids and deletes, or does nothing", async () => {
    await before("orphans-m4", (sql, upgrade) => {
      sql.exec("CREATE TRIGGER keep_calls BEFORE DELETE ON memory_tool_calls BEGIN SELECT RAISE(ABORT, 'disk'); END");
      expect(upgrade).toThrow();
      expect(all(sql, "SELECT id FROM memories")).toHaveLength(8);
      expect(all(sql, "SELECT name FROM sqlite_master WHERE name = 'deleted_bots'")).toEqual([]);
      sql.exec("DROP TRIGGER keep_calls");
      expect(upgrade()).toEqual([37]);
      expect(all(sql, "SELECT id FROM memories")).toHaveLength(5);
    });
  });

  it("M5 saves the id of every deleted bot, wherever it is still named", async () => {
    await before("orphans-m5", (sql, upgrade) => {
      // Loose copies: only the column that names a bot matters here.
      const places = NAMES_A_BOT.map((place) => place.split(".") as [string, string]);
      for (const table of new Set(places.map(([name]) => name))) {
        const columns = all(sql, `SELECT name FROM pragma_table_info('${table}')`).map((row) => row.name);
        sql.exec(`DROP TABLE ${table}`);
        sql.exec(`CREATE TABLE ${table} (${columns.join(", ")})`);
      }
      for (const [table, column] of places) {
        for (const id of [`gone_${table}_${column}`, "gone_twice", "here", "", null]) {
          sql.exec(`INSERT INTO ${table} (${column}) VALUES (?)`, id);
        }
      }
      // A row that v37 itself deletes. Its id must be saved first.
      sql.exec("UPDATE memories SET scope = 'bot' WHERE bot_id IS NOT NULL");
      upgrade();
      expect(all(sql, "SELECT bot_id FROM deleted_bots").map((row) => row.bot_id).sort()).toEqual(
        [...places.map(([table, column]) => `gone_${table}_${column}`), "gone_twice"].sort(),
      );
      expect(all(sql, "SELECT 1 FROM deleted_bots WHERE erased_at IS NOT NULL OR deleted_at < 1")).toEqual([]);
    });
  });
});

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  sendMessage(input: Record<string, string>): Promise<unknown>;
  getActiveRuns(botId: string): Promise<Array<{ id: string }>>;
  getDebugState(botId: string): Promise<{ parkedTools: unknown[] }>;
  eraseStorage(): Promise<void>;
}

const until = (check: () => Promise<boolean>) =>
  vi.waitFor(async () => expect(await check()).toBe(true), { timeout: 8_000, interval: 15 });

const refusal = (call: Promise<unknown>) => call.then(() => "none", (error: unknown) => String(error));

describe("the own storage of a deleted bot", () => {
  const { isBotDeleted } = HubDO.prototype;
  const { eraseStorage } = BotDO.prototype;
  const hub = hubStub("hub");
  afterEach(() => {
    HubDO.prototype.isBotDeleted = isBotDeleted;
    BotDO.prototype.eraseStorage = eraseStorage;
  });

  const inHub = <T>(fn: (state: DurableObjectState) => T | Promise<T>) =>
    runInDurableObject(hub as never, (_hub: unknown, state: DurableObjectState) => fn(state));
  const saved = (botId: string) =>
    inHub(({ storage }) => all(storage.sql, `SELECT * FROM deleted_bots WHERE bot_id = '${botId}'`)[0]);
  const usage = (botId: string) =>
    inHub(({ storage }) => all(storage.sql, `SELECT id FROM usage_records WHERE bot_id = '${botId}'`).length);
  const hubAlarm = () => inHub(({ storage }) => storage.getAlarm());

  async function chat(name: string) {
    const botId = `bot_${name}`;
    const sessionId = `sess_${name}`;
    await hub.upsertModelConnection({
      id: "ai_gateway",
      kind: "ai_gateway",
      label: "Gateway",
      configJson: JSON.stringify({ gatewayId: "test", modelId: "fake-model" }),
      status: "ready",
    });
    await hub.createBot({ id: botId, name, modelConnectionId: "ai_gateway", modelId: "fake-model", autoMemory: false });
    await hub.createSession({ id: sessionId, botId, title: "Chat" });
    // A new stub for each call: one that saw the object reset stays broken.
    const raw = () => env.BOT.get(env.BOT.idFromName(botId)) as never;
    const bot = new Proxy({} as BotRpc, {
      get: (_target, method) => (...args: unknown[]) =>
        (raw() as Record<PropertyKey, (...args: unknown[]) => Promise<unknown>>)[method]!(...args),
    });
    await bot.configureTestModel({});
    await bot.ensureSession(botId, sessionId, "Chat");
    const say = (text: string) => bot.sendMessage({ botId, sessionId, sessionTitle: "Chat", text });
    await bot.scriptTurns([{ kind: "text", text: "Noted, quince." }]);
    await say("My secret fruit is quince");
    await until(async () => (await bot.getActiveRuns(botId)).length === 0);
    /** Everything the object holds, seen without the check that would erase it first. */
    const holds = async () => {
      HubDO.prototype.isBotDeleted = async () => false;
      await evictDurableObject(raw()).catch(() => undefined);
      try {
        return await runInDurableObject(raw(), (_bot: BotDO, { storage }) =>
          all(storage.sql, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
            .map((row) => JSON.stringify(all(storage.sql, `SELECT * FROM "${row.name}"`)))
            .join("\n"),
        );
      } finally {
        await evictDurableObject(raw()).catch(() => undefined);
        HubDO.prototype.isBotDeleted = isBotDeleted;
      }
    };
    const instance = () => runInDurableObject(raw(), (object: BotDO) => object.instanceId);
    /** Deletes the bot and waits until its object has started again, empty. */
    const remove = async () => {
      const old = await instance();
      expect(await hub.deleteBot(botId)).toBe(true);
      await until(async () => (await instance().catch(() => old)) !== old);
    };
    return { botId, sessionId, raw, bot, say, holds, instance, remove };
  }
  const botAlarm = (raw: () => never) =>
    runInDurableObject(raw(), (_bot: BotDO, { storage }) => storage.getAlarm());

  it("E1 goes with the bot, and only with that bot", async () => {
    const gone = await chat("e1");
    const other = await chat("e1_other");
    expect(await gone.holds()).toContain("quince");
    await runInDurableObject(gone.raw(), (_bot: BotDO, { storage }) => storage.setAlarm(Date.now() + 9e8));
    const stream = await env.BOT.get(env.BOT.idFromName(gone.botId)).fetch("https://bot/events?after=999", {
      headers: { upgrade: "websocket" },
    });
    const closed = new Promise<string>((resolve) => {
      stream.webSocket!.addEventListener("close", (event) => resolve(event.reason));
    });
    stream.webSocket!.accept();
    await gone.remove();
    expect(await closed).toBe("bot_deleted");
    expect(await saved(gone.botId)).toMatchObject({ erased_at: expect.any(Number) });
    const left = await gone.holds();
    expect(left).not.toMatch(/quince|e1/);
    expect(await botAlarm(gone.raw)).toBeNull();
    expect(await other.holds()).toContain("quince");
    expect(await hub.deleteBot(gone.botId)).toBe(false);
  });

  it("A1 is deleted through the API without a passkey, once", async () => {
    const s = await chat("a1");
    const other = await chat("a1_other");
    const call = (method: string, botId = s.botId) =>
      handleApi(
        new Request(`https://tinybot.test/api/bots/${botId}`, { method }),
        env,
        createExecutionContext(),
        { deviceId: "dev_test" },
      );
    expect((await call("POST")).status).toBe(405);
    const old = await s.instance();
    const response = await call("DELETE");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });
    await until(async () => (await s.instance().catch(() => old)) !== old);
    expect(await s.holds()).not.toContain("quince");
    expect(await other.holds()).toContain("quince");
    for (const method of ["GET", "DELETE"]) {
      const again = await call(method);
      expect(again.status).toBe(404);
      expect(await again.json()).toMatchObject({ error: { code: "bot_not_found" } });
    }
    expect((await call("DELETE", "bot_missing")).status).toBe(404);
  });

  it("E2 stops what the bot is doing first, and still counts its cost", async () => {
    const s = await chat("e2");
    await s.bot.setHoldTool(null, true);
    await s.bot.scriptTurns([
      { kind: "toolCall", id: "held", name: "current_time", args: {} },
      { kind: "text", text: "Done, quince." },
    ]);
    await s.say("What time is it?");
    await until(async () => (await s.bot.getDebugState(s.botId)).parkedTools.length === 1);
    const spent = await usage(s.botId);
    await s.remove();
    expect(await usage(s.botId)).toBe(spent + 1);
    expect(await saved(s.botId)).toMatchObject({ erased_at: expect.any(Number) });
    expect(await s.holds()).not.toContain("quince");
    expect(await hubAlarm()).toBeNull();
  });

  it("E3 tries again at the next Hub start when the bot does not answer, without an alarm", async () => {
    const s = await chat("e3");
    BotDO.prototype.eraseStorage = async () => {
      throw new Error("away");
    };
    expect(await hub.deleteBot(s.botId)).toBe(true);
    expect(await saved(s.botId)).toMatchObject({ erased_at: null });
    expect(await s.holds()).toContain("quince");
    expect(await hubAlarm()).toBeNull();
    let calls = 0;
    BotDO.prototype.eraseStorage = function (this: BotDO) {
      calls += 1;
      return eraseStorage.call(this);
    };
    await evictDurableObject(hub as never);
    await until(async () => (await saved(s.botId))!.erased_at !== null);
    expect(await s.holds()).not.toContain("quince");
    // Once erased, later starts leave it alone.
    await evictDurableObject(hub as never);
    await hub.listBots();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).toBe(1);
    expect(await hubAlarm()).toBeNull();
  });

  it("E4 stays empty when something still calls the bot", async () => {
    const s = await chat("e4");
    await s.remove();
    for (let call = 0; call < 2; call += 1) {
      expect(await refusal(s.bot.ensureSession(s.botId, s.sessionId, "quince"))).toContain("deleted");
      await evictDurableObject(s.raw()).catch(() => undefined);
    }
    const tables = await runInDurableObject(s.raw(), (_bot: BotDO, { storage }) =>
      all(storage.sql, "SELECT name FROM sqlite_master WHERE name LIKE 'bot%' OR name LIKE 'pi%'"),
    );
    expect(tables).toEqual([]);
    expect(await botAlarm(s.raw)).toBeNull();
  });

  it("E5 is never erased for a bot that exists", async () => {
    const s = await chat("e5");
    expect(await refusal(s.bot.eraseStorage())).toContain("not deleted");
    await inHub(({ storage }) => {
      storage.sql.exec("INSERT INTO deleted_bots (bot_id, deleted_at) VALUES (?, 1)", s.botId);
    });
    await evictDurableObject(hub as never);
    expect(await refusal(s.bot.eraseStorage())).toContain("not deleted");
    expect(await saved(s.botId)).toMatchObject({ erased_at: null });
    await evictDurableObject(s.raw());
    expect(await s.holds()).toContain("quince");
    await inHub(({ storage }) => void storage.sql.exec("DELETE FROM deleted_bots WHERE bot_id = ?", s.botId));
  });

  it("E6 goes for a bot that an older version deleted, and its unfinished run does not go on", async () => {
    const s = await chat("e6");
    await s.bot.setHoldTool(null, true);
    await s.bot.scriptTurns([
      { kind: "toolCall", id: "held", name: "current_time", args: {} },
      { kind: "text", text: "Done, quince." },
    ]);
    await s.say("What time is it?");
    await until(async () => (await s.bot.getDebugState(s.botId)).parkedTools.length === 1);
    await evictDurableObject(s.raw());
    const memory = await hub.createMemory({ scope: "bot", botId: s.botId, kind: "fact", text: "Likes quince", author: "owner" });
    await inHub(({ storage }) => {
      storage.sql.exec("DELETE FROM bots WHERE id = ?", s.botId);
      again(storage.sql);
    });
    const spent = await usage(s.botId);
    await evictDurableObject(hub as never);
    await until(async () => typeof (await saved(s.botId))?.erased_at === "number");
    expect(await inHub(({ storage }) => all(storage.sql, `SELECT id FROM memories WHERE id = '${memory.id}'`))).toEqual([]);
    expect(await s.holds()).not.toContain("quince");
    expect(await usage(s.botId)).toBe(spent);
    expect(await hubAlarm()).toBeNull();
  });

  it("E7 leaves no screen request behind that would keep waking the Hub", async () => {
    const s = await chat("e7");
    let asked = 0;
    // The run asks for a screen after the Hub deleted the bot, before it is stopped.
    HubDO.prototype.isBotDeleted = async function (this: HubDO, botId: string) {
      const { sql } = (this as unknown as { ctx: DurableObjectState }).ctx.storage;
      sql.exec(
        `INSERT OR REPLACE INTO screen_lease_wakeups
           (id, kind, machine_id, bot_id, session_id, run_id, created_at, next_attempt_at)
         VALUES ('late', 'timeout', 'mac', ?, ?, 'run', 1, 9e15)`,
        s.botId,
        s.sessionId,
      );
      asked += sql.exec("SELECT 1 FROM screen_lease_wakeups").toArray().length;
      return isBotDeleted.call(this, botId);
    };
    await hub.deleteBot(s.botId);
    HubDO.prototype.isBotDeleted = isBotDeleted;
    expect(asked).toBeGreaterThan(0);
    expect(await inHub(({ storage }) => all(storage.sql, "SELECT id FROM screen_lease_wakeups"))).toEqual([]);
    expect(await hubAlarm()).toBeNull();
  });
});
