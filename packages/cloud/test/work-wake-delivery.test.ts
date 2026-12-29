import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { ApiSendMessageResult, ApiSendMode } from "@tinybots/protocol";
import type { BotDO } from "../src/bot-do";
import { hubStub } from "./helpers";

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  releaseHeldTool(runId: string): Promise<void>;
  setWorkLimitsForTests(input: {
    maxConcurrentRuns?: number | null;
    maxActiveWorks?: number | null;
    roundsNoteEvery?: number | null;
  }): Promise<void>;
  sendMessage(input: {
    botId: string;
    sessionId: string;
    sessionTitle: string;
    text: string;
    clientId?: string;
    timeZone?: string;
    mode?: ApiSendMode;
  }): Promise<ApiSendMessageResult>;
  getDebugState(botId: string): Promise<{
    parkedTools: Array<{ taskId: number; runId: string; callId: string; toolName: string }>;
  }>;
  listWorks(botId: string): Promise<Array<{ id: string; state: string }>>;
}

interface Setup {
  hub: ReturnType<typeof hubStub>;
  botId: string;
  sessionId: string;
  stub: BotRpc;
}

interface WorkRowSql extends Record<string, SqlStorageValue> {
  id: string;
  title: string;
  origin_session_id: string | null;
  state: string;
  current_run_id: string | null;
  when_done: string;
}

interface WorkNoteSql extends Record<string, SqlStorageValue> {
  work_id: string;
  origin_session_id: string;
  title: string;
  state: string;
  summary: string;
  chain_depth: number;
  needs_wake: number;
  created_at: number;
  delivered_at: number | null;
}

interface ParkedToolSql extends Record<string, SqlStorageValue> {
  run_id: string;
  call_id: string;
  tool_name: string;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(15);
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rawBotStub(botId: string) {
  return env.BOT.get(env.BOT.idFromName(botId));
}

async function withBot<T>(
  botId: string,
  fn: (bot: BotDO, state: DurableObjectState) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(rawBotStub(botId) as never, async (instance, state) =>
    fn(instance as unknown as BotDO, state),
  ) as Promise<T>;
}

async function setupBot(name: string): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = `bot_ww_${name}`;
  const sessionId = `sess_ww_${name}`;
  await hub.upsertModelConnection({
    id: "ai_gateway",
    kind: "ai_gateway",
    label: "Cloudflare AI Gateway",
    configJson: JSON.stringify({ gatewayId: "test-gateway", modelId: "fake-model" }),
    status: "ready",
  });
  await hub.createBot({
    id: botId,
    name: `Bot ${name}`,
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    workEnabled: true,
  });
  await hub.createSession({ id: sessionId, botId, title: `Chat ${name}` });
  const stub = env.BOT.get(env.BOT.idFromName(botId)) as unknown as BotRpc;
  await stub.configureTestModel({});
  await stub.ensureSession(botId, sessionId, `Chat ${name}`);
  return { hub, botId, sessionId, stub };
}

async function sendChat(
  s: Setup,
  text: string,
  sessionId = s.sessionId,
  mode?: ApiSendMode,
): Promise<ApiSendMessageResult> {
  return s.stub.sendMessage({
    botId: s.botId,
    sessionId,
    sessionTitle: `Chat ${sessionId}`,
    text,
    ...(mode ? { mode } : {}),
  });
}

async function assistantTexts(botId: string, sessionId: string): Promise<string[]> {
  return withBot(botId, (_bot, state) =>
    state.storage.sql
      .exec<{ text: string }>(
        "SELECT text FROM bot_messages WHERE session_id = ? AND role = 'assistant' ORDER BY created_at ASC, id ASC",
        sessionId,
      )
      .toArray()
      .map((row) => row.text),
  );
}

async function workRows(botId: string): Promise<WorkRowSql[]> {
  return withBot(botId, (_bot, state) =>
    state.storage.sql
      .exec<WorkRowSql>(
        `SELECT id, title, origin_session_id, state, current_run_id, when_done
           FROM bot_work ORDER BY created_at ASC, id ASC`,
      )
      .toArray(),
  );
}

async function workNotes(botId: string): Promise<WorkNoteSql[]> {
  return withBot(botId, (_bot, state) =>
    state.storage.sql
      .exec<WorkNoteSql>("SELECT * FROM bot_work_notes ORDER BY created_at ASC, work_id ASC")
      .toArray(),
  );
}

async function parkedTools(botId: string): Promise<ParkedToolSql[]> {
  return withBot(botId, (_bot, state) =>
    state.storage.sql
      .exec<ParkedToolSql>("SELECT run_id, call_id, tool_name FROM bot_parked_tools ORDER BY task_id ASC")
      .toArray(),
  );
}

async function runStatus(botId: string, runId: string): Promise<string | null> {
  return withBot(botId, (_bot, state) => {
    const row = state.storage.sql
      .exec<{ status: string }>("SELECT status FROM bot_runs WHERE id = ?", runId)
      .toArray()[0];
    return row?.status ?? null;
  });
}

async function readKv(botId: string, key: string): Promise<string | null> {
  return withBot(botId, (_bot, state) => {
    const row = state.storage.sql
      .exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = ?", key)
      .toArray()[0];
    return row?.v ?? null;
  });
}

async function piMessagesJson(botId: string, sessionId: string): Promise<string> {
  return withBot(botId, async (bot, state) => {
    const row = state.storage.sql
      .exec<{ pi_id: string }>("SELECT pi_id FROM bot_sessions WHERE hub_id = ? LIMIT 1", sessionId)
      .toArray()[0];
    if (!row) return "";
    return JSON.stringify(await bot.pi.session(row.pi_id).messages());
  });
}

async function restartBot(s: Setup): Promise<void> {
  try {
    await runInDurableObject(rawBotStub(s.botId) as never, (_instance, state) => {
      state.abort("test_bot_restart");
    });
  } catch (error) {
    expect(String(error)).toContain("test_bot_restart");
  }
  await sleep(30);
  s.stub = env.BOT.get(env.BOT.idFromName(s.botId)) as unknown as BotRpc;
}

describe("Work wake delivery", () => {
  it("T1 retries one failed wake lookup and delivers exactly one wake turn", async () => {
    const s = await setupBot("wake-retry");
    await withBot(s.botId, (bot) => {
      bot.setHubRetryDelayForTests(10);
      bot.failWorkWakeLookupForTests(1);
    });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Retry task", brief: "Run retry task", when_done: "continue" },
        id: "t1_start",
      },
      { kind: "echoLastToolResult", suffix: " started" },
      { kind: "text", text: "Retry task result." },
      { kind: "text", text: "Wake after retry." },
    ]);

    const sent = await sendChat(s, "Start retry task");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;

    await waitUntil(async () => (await assistantTexts(s.botId, s.sessionId)).includes("Wake after retry."));
    await sleep(60);

    const texts = await assistantTexts(s.botId, s.sessionId);
    expect(texts.filter((text) => text === "Wake after retry.")).toHaveLength(1);
    const notes = await workNotes(s.botId);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.delivered_at).not.toBeNull();
    expect(notes[0]!.needs_wake).toBe(0);
  });

  it("T2 stops retrying after repeated lookup failures and wakes when another chat runs after the fault clears", async () => {
    const s = await setupBot("wake-give-up");
    const other = await s.hub.createSession({
      id: "sess_ww_wake_give_up_other",
      botId: s.botId,
      title: "Other chat",
    });
    await s.stub.ensureSession(s.botId, other.id, other.title);
    await withBot(s.botId, (bot) => {
      bot.setHubRetryDelayForTests(1);
      bot.failWorkWakeLookupForTests(100);
    });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Faulty wake task", brief: "Run through failures", when_done: "continue" },
        id: "t2_start",
      },
      { kind: "echoLastToolResult", suffix: " started" },
      { kind: "text", text: "Faulty wake result." },
      { kind: "text", text: "Other chat reply." },
      { kind: "text", text: "Origin wake after clear." },
    ]);

    const sent = await sendChat(s, "Start faulty wake task");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;

    await waitUntil(async () => (await workNotes(s.botId)).length === 1);
    // At most two settled runs plus six retries may look up the Hub.
    const lookups = async () =>
      100 - Number((await readKv(s.botId, "test_work_wake_lookup_fail")) ?? "0");
    await waitUntil(async () => (await lookups()) >= 7);
    await sleep(500);
    expect(await lookups()).toBeLessThanOrEqual(8);

    const pending = await workNotes(s.botId);
    expect(pending[0]!.needs_wake).toBe(1);
    expect(pending[0]!.delivered_at).toBeNull();
    expect((await assistantTexts(s.botId, s.sessionId)).some((text) => text.includes("Origin wake"))).toBe(false);
    // The owner sees the result once meanwhile.
    const late = (await assistantTexts(s.botId, s.sessionId)).filter((text) =>
      text.includes("Faulty wake result."),
    );
    expect(late).toHaveLength(1);
    expect(late[0]).toContain("I could not follow up on this yet.");

    await withBot(s.botId, (bot) => {
      bot.failWorkWakeLookupForTests(0);
    });
    const otherSend = await sendChat(s, "Ping the other chat", other.id);
    expect(otherSend.accepted).toBe(true);
    if (!otherSend.accepted || otherSend.queued) return;

    await waitUntil(async () =>
      (await assistantTexts(s.botId, s.sessionId)).includes("Origin wake after clear."),
    );
    const texts = await assistantTexts(s.botId, s.sessionId);
    expect(texts.filter((text) => text === "Origin wake after clear.")).toHaveLength(1);
    expect((await assistantTexts(s.botId, other.id)).includes("Other chat reply.")).toBe(true);
    const delivered = await workNotes(s.botId);
    expect(delivered[0]!.delivered_at).not.toBeNull();
  });

  it("T3 wakes the finished Work's chat after a full slot frees even when another chat held it", async () => {
    const s = await setupBot("wake-slot");
    const chatB = await s.hub.createSession({
      id: "sess_ww_wake_slot_b",
      botId: s.botId,
      title: "Chat B",
    });
    await s.stub.ensureSession(s.botId, chatB.id, chatB.title);
    await s.stub.setWorkLimitsForTests({ maxConcurrentRuns: 2, maxActiveWorks: 1 });
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Slot task one", brief: "First slot task", when_done: "continue" },
        id: "t3_start_w1",
      },
      { kind: "echoLastToolResult", suffix: " started" },
      { kind: "toolCall", name: "current_time", args: {}, id: "t3_w1_hold" },
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Slot task two", brief: "Second slot task", when_done: "continue" },
        id: "t3_start_w2",
      },
      { kind: "toolCall", name: "current_time", args: {}, id: "t3_b_hold" },
      { kind: "text", text: "Work one finished." },
      { kind: "toolCall", name: "current_time", args: {}, id: "t3_w2_hold" },
      { kind: "text", text: "Work two finished." },
      { kind: "text", text: "Final reply." },
      { kind: "text", text: "Final reply." },
    ]);

    const aSend = await sendChat(s, "Start slot task one");
    expect(aSend.accepted).toBe(true);
    if (!aSend.accepted || aSend.queued) return;
    await waitUntil(async () => {
      const works = await workRows(s.botId);
      const parked = await parkedTools(s.botId);
      return (
        (await runStatus(s.botId, aSend.run.id)) === "done" &&
        works.some((work) => work.origin_session_id === s.sessionId && work.state === "running") &&
        parked.some((tool) => tool.call_id === "t3_w1_hold")
      );
    });

    const bSend = await sendChat(s, "Start slot task two", chatB.id);
    expect(bSend.accepted).toBe(true);
    if (!bSend.accepted || bSend.queued) return;
    await waitUntil(async () => {
      const works = await workRows(s.botId);
      const parked = await parkedTools(s.botId);
      return (
        parked.some((tool) => tool.call_id === "t3_b_hold") &&
        works.some((work) => work.origin_session_id === chatB.id && work.state === "queued")
      );
    });

    const w1Tool = (await parkedTools(s.botId)).find((tool) => tool.call_id === "t3_w1_hold")!;
    await s.stub.releaseHeldTool(w1Tool.run_id);
    await waitUntil(
      async () => !(await parkedTools(s.botId)).some((tool) => tool.call_id === "t3_w1_hold"),
    );
    // Keep the next Work (W2) on its first tool so both slots stay full.
    await s.stub.setHoldTool(null, true);
    await waitUntil(async () => {
      const works = await workRows(s.botId);
      const parked = await parkedTools(s.botId);
      const w1 = works.find((work) => work.origin_session_id === s.sessionId);
      const w2 = works.find((work) => work.origin_session_id === chatB.id);
      return (
        w1?.state === "done" &&
        w2?.state === "running" &&
        parked.some((tool) => tool.call_id === "t3_w2_hold") &&
        (await workNotes(s.botId)).length === 1
      );
    });
    await sleep(150);
    const blockedNotes = await workNotes(s.botId);
    expect(blockedNotes[0]!.origin_session_id).toBe(s.sessionId);
    expect(blockedNotes[0]!.needs_wake).toBe(1);
    expect(blockedNotes[0]!.delivered_at).toBeNull();

    const parked = await parkedTools(s.botId);
    const w2Tool = parked.find((tool) => tool.call_id === "t3_w2_hold")!;
    const bTool = parked.find((tool) => tool.call_id === "t3_b_hold")!;
    await s.stub.releaseHeldTool(w2Tool.run_id);
    await s.stub.releaseHeldTool(bTool.run_id);

    await waitUntil(async () =>
      (await assistantTexts(s.botId, s.sessionId)).includes("Final reply."),
    );
    await sleep(100);
    const texts = await assistantTexts(s.botId, s.sessionId);
    expect(texts.filter((text) => text === "Final reply.")).toHaveLength(1);
    const delivered = await workNotes(s.botId);
    expect(delivered[0]!.delivered_at).not.toBeNull();
    expect(delivered[0]!.needs_wake).toBe(0);
  });

  it("T4 clears needs_wake with no retry when the origin session is really gone", async () => {
    const s = await setupBot("wake-gone-session");
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Deleted chat task", brief: "Origin chat disappears", when_done: "continue" },
        id: "t4_start",
      },
      { kind: "echoLastToolResult", suffix: " started" },
      { kind: "toolCall", name: "current_time", args: {}, id: "t4_work_hold" },
      { kind: "text", text: "Work finished after chat deletion." },
      { kind: "text", text: "Should never wake." },
    ]);

    const sent = await sendChat(s, "Start task in deleted chat");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;
    await waitUntil(async () => {
      const parked = await parkedTools(s.botId);
      return (
        (await runStatus(s.botId, sent.run.id)) === "done" &&
        parked.some((tool) => tool.call_id === "t4_work_hold")
      );
    });
    const tool = (await parkedTools(s.botId)).find((item) => item.call_id === "t4_work_hold")!;
    await s.hub.deleteSession(s.sessionId);
    await s.stub.releaseHeldTool(tool.run_id);

    await waitUntil(async () => {
      const notes = await workNotes(s.botId);
      return notes.length === 1 && notes[0]!.needs_wake === 0 && notes[0]!.delivered_at === null;
    });
    await sleep(150);
    const notes = await workNotes(s.botId);
    expect(notes[0]!.needs_wake).toBe(0);
    expect(notes[0]!.delivered_at).toBeNull();
    const texts = await assistantTexts(s.botId, s.sessionId);
    expect(texts.filter((text) => text === "Should never wake.")).toHaveLength(0);
  });

  it("T5 clears needs_wake with no wake when Work was turned off before delivery", async () => {
    const s = await setupBot("wake-disabled");
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Disabled task", brief: "Work is disabled before finish", when_done: "continue" },
        id: "t5_start",
      },
      { kind: "echoLastToolResult", suffix: " started" },
      { kind: "toolCall", name: "current_time", args: {}, id: "t5_work_hold" },
      { kind: "text", text: "Work finished after disable." },
      { kind: "text", text: "Should never wake." },
    ]);

    const sent = await sendChat(s, "Start task before disabling work");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;
    await waitUntil(async () => {
      const parked = await parkedTools(s.botId);
      return (
        (await runStatus(s.botId, sent.run.id)) === "done" &&
        parked.some((tool) => tool.call_id === "t5_work_hold")
      );
    });
    const tool = (await parkedTools(s.botId)).find((item) => item.call_id === "t5_work_hold")!;
    await s.hub.updateBot(s.botId, { workEnabled: false });
    await s.stub.releaseHeldTool(tool.run_id);

    await waitUntil(async () => {
      const notes = await workNotes(s.botId);
      return notes.length === 1 && notes[0]!.needs_wake === 0;
    });
    await sleep(150);
    const notes = await workNotes(s.botId);
    expect(notes[0]!.needs_wake).toBe(0);
    expect(notes[0]!.delivered_at).toBeNull();
    const texts = await assistantTexts(s.botId, s.sessionId);
    expect(texts.filter((text) => text === "Should never wake.")).toHaveLength(0);
  });

  it("T6 delivers a pending note after a bot object restart", async () => {
    const s = await setupBot("wake-restart");
    await withBot(s.botId, (bot) => {
      bot.setHubRetryDelayForTests(60_000);
      bot.failWorkWakeLookupForTests(1);
    });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Restart task", brief: "Deliver after restart", when_done: "continue" },
        id: "t6_start",
      },
      { kind: "echoLastToolResult", suffix: " started" },
      { kind: "text", text: "Result before restart." },
      { kind: "text", text: "Wake after restart." },
    ]);

    const sent = await sendChat(s, "Start restart task");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;
    await waitUntil(async () => {
      const notes = await workNotes(s.botId);
      const remaining = Number((await readKv(s.botId, "test_work_wake_lookup_fail")) ?? "0");
      return (
        notes.length === 1 &&
        notes[0]!.needs_wake === 1 &&
        notes[0]!.delivered_at === null &&
        remaining === 0
      );
    });

    await restartBot(s);
    await waitUntil(async () =>
      (await assistantTexts(s.botId, s.sessionId)).includes("Wake after restart."),
    );
    await sleep(80);
    const texts = await assistantTexts(s.botId, s.sessionId);
    expect(texts.filter((text) => text === "Wake after restart.")).toHaveLength(1);
    const notes = await workNotes(s.botId);
    expect(notes[0]!.delivered_at).not.toBeNull();
  });

  it("T7 does not wake for a 25 hour old note but attaches it to the owner's next message", async () => {
    const s = await setupBot("wake-stale");
    await withBot(s.botId, (bot) => {
      bot.setHubRetryDelayForTests(60_000);
      bot.failWorkWakeLookupForTests(1);
    });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Stale task", brief: "Finish long before next message", when_done: "continue" },
        id: "t7_start",
      },
      { kind: "echoLastToolResult", suffix: " started" },
      { kind: "text", text: "Ancient work result detail." },
      { kind: "text", text: "Owner reply after old note." },
    ]);

    const sent = await sendChat(s, "Start stale task");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;
    await waitUntil(async () => {
      const notes = await workNotes(s.botId);
      const remaining = Number((await readKv(s.botId, "test_work_wake_lookup_fail")) ?? "0");
      return (
        notes.length === 1 &&
        notes[0]!.needs_wake === 1 &&
        notes[0]!.delivered_at === null &&
        remaining === 0
      );
    });
    const oldAt = Date.now() - 25 * 60 * 60 * 1000;
    await withBot(s.botId, (_bot, state) => {
      state.storage.sql.exec("UPDATE bot_work_notes SET created_at = ?", oldAt);
    });

    await restartBot(s);
    await s.stub.getDebugState(s.botId);
    await sleep(200);
    expect((await assistantTexts(s.botId, s.sessionId)).filter((text) => text.includes("Owner reply"))).toHaveLength(0);
    const pending = await workNotes(s.botId);
    expect(pending[0]!.needs_wake).toBe(0);
    expect(pending[0]!.delivered_at).toBeNull();
    // The chat shows the result instead of dropping it silently, and only once.
    const shown = (await assistantTexts(s.botId, s.sessionId)).filter((text) =>
      text.startsWith("Background Work finished: Stale task"),
    );
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("Ancient work result detail.");
    expect(shown[0]).toContain("I could not follow up on this by myself in time.");

    const owner = await sendChat(s, "Owner follow up");
    expect(owner.accepted).toBe(true);
    if (!owner.accepted || owner.queued) return;
    await waitUntil(async () =>
      (await assistantTexts(s.botId, s.sessionId)).includes("Owner reply after old note."),
    );
    await sleep(100);
    const texts = await assistantTexts(s.botId, s.sessionId);
    expect(texts.filter((text) => text === "Owner reply after old note.")).toHaveLength(1);
    const delivered = await workNotes(s.botId);
    expect(delivered[0]!.delivered_at).not.toBeNull();
    expect(delivered[0]!.needs_wake).toBe(0);
    const entries = await piMessagesJson(s.botId, s.sessionId);
    expect(entries).toContain("Ancient work result detail.");
  });

  it("T8 does not let one failing origin block another and wakes it after the retry", async () => {
    const s = await setupBot("wake-two-origins");
    const originA = await s.hub.createSession({
      id: "sess_ww_wake_two_origins_a",
      botId: s.botId,
      title: "Origin A",
    });
    const originB = await s.hub.createSession({
      id: "sess_ww_wake_two_origins_b",
      botId: s.botId,
      title: "Origin B",
    });
    await s.stub.ensureSession(s.botId, originA.id, originA.title);
    await s.stub.ensureSession(s.botId, originB.id, originB.title);
    const now = Date.now();
    await withBot(s.botId, (bot, state) => {
      state.storage.sql.exec(
        `INSERT INTO bot_work_notes
           (work_id, origin_session_id, title, state, summary, chain_depth, needs_wake, created_at, delivered_at)
         VALUES (?, ?, ?, 'done', ?, 0, 1, ?, NULL)`,
        "work_seed_older",
        originA.id,
        "Older work",
        "Older work summary.",
        now - 2000,
      );
      state.storage.sql.exec(
        `INSERT INTO bot_work_notes
           (work_id, origin_session_id, title, state, summary, chain_depth, needs_wake, created_at, delivered_at)
         VALUES (?, ?, ?, 'done', ?, 0, 1, ?, NULL)`,
        "work_seed_newer",
        originB.id,
        "Newer work",
        "Newer work summary.",
        now - 1000,
      );
      bot.setHubRetryDelayForTests(800);
      bot.failWorkWakeLookupForTests(1);
    });
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      { kind: "text", text: "Trigger reply." },
      { kind: "toolCall", name: "current_time", args: {}, id: "t8_b_hold" },
      { kind: "text", text: "First origin woken." },
      { kind: "text", text: "Second origin finished." },
    ]);

    const trigger = await sendChat(s, "Trigger the sweep");
    expect(trigger.accepted).toBe(true);
    if (!trigger.accepted || trigger.queued) return;
    await waitUntil(async () => {
      const parked = await parkedTools(s.botId);
      return parked.some((tool) => tool.call_id === "t8_b_hold");
    });
    const beforeRetryNotes = await workNotes(s.botId);
    expect(beforeRetryNotes.find((note) => note.work_id === "work_seed_newer")!.delivered_at).not.toBeNull();
    const olderBefore = beforeRetryNotes.find((note) => note.work_id === "work_seed_older")!;
    expect(olderBefore.needs_wake).toBe(1);
    expect(olderBefore.delivered_at).toBeNull();
    expect(
      (await assistantTexts(s.botId, originA.id)).includes("First origin woken."),
    ).toBe(false);

    await waitUntil(async () =>
      (await assistantTexts(s.botId, originA.id)).includes("First origin woken."),
    );
    const afterRetryNotes = await workNotes(s.botId);
    expect(afterRetryNotes.find((note) => note.work_id === "work_seed_older")!.delivered_at).not.toBeNull();

    const bTool = (await parkedTools(s.botId)).find((tool) => tool.call_id === "t8_b_hold")!;
    await s.stub.releaseHeldTool(bTool.run_id);
    await waitUntil(async () =>
      (await assistantTexts(s.botId, originB.id)).includes("Second origin finished."),
    );
  });

  it("T9 lets a queued owner message run first with the note and does not add a wake", async () => {
    const s = await setupBot("wake-owner-first");
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Queued owner task", brief: "Finish while owner message waits", when_done: "continue" },
        id: "t9_start",
      },
      { kind: "toolCall", name: "current_time", args: {}, id: "t9_a_hold" },
      { kind: "toolCall", name: "current_time", args: {}, id: "t9_w_hold" },
      { kind: "text", text: "Queued work result detail." },
      { kind: "text", text: "A initial done." },
      { kind: "text", text: "Owner queued reply." },
      { kind: "text", text: "Should not wake." },
    ]);

    const sent = await sendChat(s, "Start task before owner queue");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;
    await waitUntil(async () => {
      const parked = await parkedTools(s.botId);
      return (
        parked.some((tool) => tool.call_id === "t9_a_hold") &&
        parked.some((tool) => tool.call_id === "t9_w_hold")
      );
    });

    const queued = await sendChat(s, "Queued owner message", s.sessionId, "queue");
    expect(queued.accepted).toBe(true);
    if (!queued.accepted) return;
    expect(queued.queued).toBe(true);
    if (!queued.accepted || !queued.queued) return;

    const wTool = (await parkedTools(s.botId)).find((tool) => tool.call_id === "t9_w_hold")!;
    await s.stub.releaseHeldTool(wTool.run_id);
    await waitUntil(async () => {
      const works = await workRows(s.botId);
      const notes = await workNotes(s.botId);
      return (
        works.some((work) => work.origin_session_id === s.sessionId && work.state === "done") &&
        notes.length === 1 &&
        notes[0]!.needs_wake === 1 &&
        notes[0]!.delivered_at === null
      );
    });

    const aTool = (await parkedTools(s.botId)).find((tool) => tool.call_id === "t9_a_hold")!;
    await s.stub.releaseHeldTool(aTool.run_id);
    await waitUntil(async () =>
      (await assistantTexts(s.botId, s.sessionId)).includes("Owner queued reply."),
    );
    await sleep(100);

    const texts = await assistantTexts(s.botId, s.sessionId);
    expect(texts.filter((text) => text === "Owner queued reply.")).toHaveLength(1);
    expect(texts).not.toContain("Should not wake.");
    const notes = await workNotes(s.botId);
    expect(notes[0]!.delivered_at).not.toBeNull();
    expect(notes[0]!.needs_wake).toBe(0);
    const entries = await piMessagesJson(s.botId, s.sessionId);
    expect(entries.match(/Queued work result detail\./g)).toHaveLength(1);
  });
});
