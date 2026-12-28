import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ApiWorkControlResult, ApiWorkV2 } from "@tinybots/protocol";
import { describe, expect, it } from "vitest";
import type { BotDO } from "../src/bot-do";
import { ensureWorkSchema } from "../src/work/schema";
import { api } from "./deck-helpers";
import { hubStub } from "./helpers";

type Row = Record<string, string | number | null>;
interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  releaseHeldTool(runId: string): Promise<void>;
  sendMessage(input: Record<string, string>): Promise<unknown>;
  listWorks(botId: string): Promise<ApiWorkV2[]>;
  sendToWork(botId: string, workId: string, text: string, mode: string, author: string): Promise<{ ok: boolean }>;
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

const NOTE = "already started once and stopped before it finished";
const ask = (id: string) => [
  { kind: "toolCall", id, name: "ask_owner", args: { question: "Which city?" } },
  { kind: "text", text: "Waiting." },
];

async function setup(name: string) {
  const hub = hubStub("hub");
  const botId = `bot_stalled_${name}`;
  const sessionId = `sess_stalled_${name}`;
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
  const work = async () => (await bot.listWorks(botId))[0]!;
  const post = async (what: string, body: unknown) =>
    api(`/api/bots/${botId}/works/${(await work()).id}/${what}`, body, "POST");
  const s = {
    botId,
    bot,
    sql,
    work,
    post,
    start: async (turns: unknown[]) => {
      const args = { title: "Trip", brief: "Plan the trip", when_done: "card" };
      await bot.scriptTurns([
        { kind: "toolCall", id: `call_${name}`, name: "start_work", args },
        { kind: "text", text: "Started." },
        ...turns,
      ]);
      await bot.sendMessage({ botId, sessionId, sessionTitle: "Chat", text: "Plan the trip" });
    },
    watch: () => sql((q) => q.exec<Row>("SELECT * FROM bot_work_watch").toArray()[0]),
    restart: async () => {
      await evictDurableObject(raw as never);
      await bot.listWorks(botId);
    },
    /** As if the Hub's time had come. */
    mark: async () => {
      await until(async () => (await s.watch()) !== undefined);
      const row = (await s.watch())!;
      await bot.runDueIntent({
        botId,
        kind: `work.${row.reason}`,
        subjectId: row.work_id as string,
        revision: row.revision as string,
      });
      return (await work()).stalled!;
    },
    /** A Work that says it is running although its run is gone. */
    loseRun: async () => {
      await s.start([{ kind: "text", text: "Planned." }]);
      await until(async () => (await work())?.state === "done");
      await sql((q) =>
        q.exec("UPDATE bot_work SET state = 'running', finished_at = NULL, current_run_id = 'run_lost'"),
      );
      await s.restart();
      await until(async () => (await s.watch()) !== undefined);
    },
    prompts: async () => {
      const { threadSessionId } = await work();
      return sql((q) =>
        q
          .exec<{ text: string }>(
            "SELECT text FROM bot_messages WHERE session_id = ? AND role = 'user' ORDER BY created_at, rowid",
            threadSessionId,
          )
          .toArray()
          .map((row) => row.text),
      );
    },
    events: () =>
      sql(
        (q) =>
          q
            .exec<{ n: number }>("SELECT MAX(seq) AS n FROM bot_events WHERE event_type = 'work.changed'")
            .one().n,
      ),
  };
  return s;
}

describe("a stalled Work", () => {
  it("S1 starts again when the owner resumes it, and says that it already started", async () => {
    const s = await setup("resume");
    await s.loseRun();
    // Not long enough yet: a run may still be starting.
    expect((await s.post("control", { action: "resume" })).status).toBe(409);
    expect((await s.mark()).reason).toBe("no_run");
    const first = await s.prompts();
    expect(first).toHaveLength(1);
    expect(first[0]).not.toContain(NOTE);

    await s.bot.scriptTurns([{ kind: "text", text: "Planned again." }]);
    const res = await s.post("control", { action: "resume" });
    expect(res.status).toBe(200);
    const { work } = (await res.json()) as ApiWorkControlResult;
    expect(work).toMatchObject({ state: "queued", currentRunId: null });
    expect(work!.stalled).toBeUndefined();
    await until(async () => (await s.work()).state === "done");
    expect((await s.work()).stalled).toBeUndefined();
    const prompts = await s.prompts();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Plan the trip");
    expect(prompts[1]).toContain(NOTE);
  });

  it("S2 gives the new run a message that the lost run never read", async () => {
    const s = await setup("message");
    await s.loseRun();
    await s.mark();
    const { id } = await s.work();
    await s.sql((q) =>
      q.exec(
        `INSERT INTO bot_work_messages (id, work_id, author, text, mode, status, submitted_run_id, created_at)
         VALUES ('m1', ?, 'owner', 'Avoid Mondays', 'next_step', 'waiting', 'run_lost', 1)`,
        id,
      ),
    );
    await s.bot.scriptTurns([{ kind: "text", text: "Planned again." }]);
    expect((await s.post("control", { action: "resume" })).status).toBe(200);
    await until(async () => (await s.work()).state === "done");
    expect((await s.prompts())[1]).toContain("Avoid Mondays");
    const status = await s.sql(
      (q) => q.exec<Row>("SELECT status FROM bot_work_messages WHERE id = 'm1'").one().status,
    );
    expect(status).toBe("delivered");
  });

  it("S3 refuses to resume a Work that is really running, or that waits for an answer", async () => {
    const s = await setup("live");
    await s.bot.setHoldTool(null, true);
    await s.start([
      { kind: "toolCall", id: "t1", name: "current_time", args: { timezone: "UTC" } },
      ...ask("q1"),
    ]);
    await until(async () => (await s.bot.getDebugState(s.botId)).parkedTools.length === 1);
    const { currentRunId } = await s.work();
    expect((await s.post("control", { action: "resume" })).status).toBe(409);
    expect((await s.work()).currentRunId).toBe(currentRunId);
    await s.bot.setHoldTool(null, false);
    await s.bot.releaseHeldTool(currentRunId!);
    await until(async () => (await s.work()).state === "needs_you");
    expect((await s.mark()).reason).toBe("question");
    expect((await s.post("control", { action: "resume" })).status).toBe(409);
    expect((await s.work()).state).toBe("needs_you");
  });

  it("S4 hides the notice for good, and shows a new one", async () => {
    const s = await setup("dismiss");
    await s.start(ask("q1"));
    const { since } = await s.mark();
    const before = await s.work();
    const events = await s.events();

    // A notice the owner did not see stays.
    const other = (await (await s.post("dismiss", { since: since - 1 })).json()) as ApiWorkControlResult;
    expect(other.work!.stalled).toEqual({ reason: "question", since });
    expect(await s.events()).toBe(events);

    const res = await s.post("dismiss", { since });
    expect(res.status).toBe(200);
    const { stalled: _gone, ...rest } = before;
    expect(await res.json()).toEqual({ ok: true, work: rest });
    const after = await s.events();
    const hidden = await s.watch();
    expect(after).toBeGreaterThan(events);
    // Again does nothing.
    expect((await s.post("dismiss", { since })).status).toBe(200);
    expect(await s.events()).toBe(after);
    expect(await s.watch()).toEqual(hidden);
    await s.restart();
    expect((await s.work()).stalled).toBeUndefined();

    await s.bot.scriptTurns(ask("q2"));
    const old = (await s.watch())!.revision;
    await s.bot.sendToWork(s.botId, before.id, "Rome", "next_step", "owner");
    await until(async () => {
      const row = await s.watch();
      return row !== undefined && row.revision !== old;
    });
    expect((await s.mark()).reason).toBe("question");
  });

  it("S5 cannot hide a notice before it is there", async () => {
    const s = await setup("early");
    await s.start(ask("q1"));
    await until(async () => (await s.watch()) !== undefined);
    const since = (await s.watch())!.since;
    expect((await s.post("dismiss", { since })).status).toBe(200);
    expect(await s.mark()).toEqual({ reason: "question", since });
  });

  it("S6 can still be resumed after Dismiss", async () => {
    const s = await setup("both");
    await s.loseRun();
    const { since } = await s.mark();
    await s.post("dismiss", { since });
    expect((await s.work()).stalled).toBeUndefined();
    await s.bot.scriptTurns([{ kind: "text", text: "Planned again." }]);
    expect((await s.post("control", { action: "resume" })).status).toBe(200);
    await until(async () => (await s.work()).state === "done");
  });

  it("S7 checks the request, and is not a control a bot can use", async () => {
    const s = await setup("http");
    await s.start(ask("q1"));
    const { since } = await s.mark();
    for (const body of [{}, { since: "1" }, { since: 1.5 }, { since: null }]) {
      expect((await s.post("dismiss", body)).status).toBe(400);
    }
    expect((await s.post("control", { action: "dismiss" })).status).toBe(400);
    const path = `/api/bots/${s.botId}/works/${(await s.work()).id}/dismiss`;
    expect((await api(path, { since }, "PUT")).status).toBe(405);
    expect((await api(`/api/bots/${s.botId}/works/nope/dismiss`, { since }, "POST")).status).toBe(404);
    expect((await s.work()).stalled).toEqual({ reason: "question", since });
  });

  it("S8 adds the column to an older table and keeps its rows", async () => {
    const s = await setup("upgrade");
    await s.start(ask("q1"));
    const stalled = await s.mark();
    await s.sql((q) => {
      q.exec("ALTER TABLE bot_work_watch DROP COLUMN dismissed_at");
      ensureWorkSchema(q);
      ensureWorkSchema(q);
    });
    expect((await s.watch())!.dismissed_at).toBeNull();
    expect((await s.work()).stalled).toEqual(stalled);
  });
});
