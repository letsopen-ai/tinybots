import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import type {
  ApiBot,
  ApiEvent,
  ApiHistory,
  ApiRun,
  ApiSendMessageResult,
  ApiSendMode,
  ApiSession,
  ApiWorkV2,
} from "@tinybots/protocol";
import { handleApi } from "../src/api/index";
import { computeBoundaryFingerprint, type PrefixBoundaryInput } from "../src/bot/prefix";
import { deriveMachineCapabilities } from "../src/hub/capabilities";
import { getSchemaVersion, initializeSchema } from "../src/hub/schema";
import { HubStore } from "../src/hub/store";
import {
  localAgentFromWireTool,
  rankLocalAgentCandidates,
  selectLimitFallback,
  selectWorkExecutor,
  type LocalAgentCandidate,
} from "../src/work/executor";
import { setConnectorFetchForTests } from "../src/connectors/client";
import { DEFAULT_MAX_ACTIVE_WORKS, MAX_QUEUED_WORKS } from "../src/work/store";
import { hubStub, realAccessProof } from "./helpers";
import { envWithHost } from "./approval-helpers";

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  releaseHeldTool(runId: string): Promise<void>;
  setWorkLimitsForTests(input: {
    maxActiveWorks?: number | null;
    mainChatMaxActiveMs?: number | null;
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
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
  getHistory(botId: string, session: unknown): Promise<ApiHistory>;
  getActiveRuns(botId: string): Promise<ApiRun[]>;
  getDebugState(botId: string): Promise<{
    parkedTools: Array<{ taskId: number; runId: string; callId: string; toolName: string }>;
    activeRun: ApiRun | null;
    activeRuns: ApiRun[];
  }>;
  listWorks(botId: string): Promise<ApiWorkV2[]>;
  getWork(botId: string, workId: string): Promise<ApiWorkV2 | null>;
  controlWork(
    botId: string,
    workId: string,
    action: "pause" | "resume" | "stop",
  ): Promise<{ ok: boolean; work?: ApiWorkV2; error?: string }>;
  deleteWork(botId: string, workId: string): Promise<boolean>;
  sendToWork(botId: string, workId: string, text: string): Promise<{ ok: boolean }>;
  deleteSession(botId: string, sessionId: string): Promise<void>;
  stop(botId: string, sessionId: string): Promise<{ stopped: boolean; runId?: string }>;
  applySecretResolution(botId: string, requestId: string): Promise<void>;
}

interface Setup {
  hub: ReturnType<typeof hubStub>;
  botId: string;
  sessionId: string;
  stub: BotRpc;
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`https://tinybot.test${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  return handleApi(request, env, createExecutionContext(), { deviceId: "dev_test" });
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

async function setupBot(
  name: string,
  options: {
    workEnabled?: boolean;
    runTokenLimit?: number | null;
    runMoneyLimitUsd?: number | null;
    maxTurns?: number;
  } = {},
): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = `bot_wr_${name}`;
  const sessionId = `sess_wr_${name}`;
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
    workEnabled: options.workEnabled ?? true,
    ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
    ...(options.runTokenLimit !== undefined ? { runTokenLimit: options.runTokenLimit } : {}),
    ...(options.runMoneyLimitUsd !== undefined
      ? { runMoneyLimitUsd: options.runMoneyLimitUsd }
      : {}),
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

describe("Hub migration v31 and per-bot work_enabled switch", () => {
  it("hides kind='work' sessions from listSessions and defaults workEnabled to true", async () => {
    const hub = hubStub("hub-work-v31");
    const bot = await hub.createBot({ id: "bot_v31_default", name: "DefaultBot" });
    expect(bot.workEnabled).toBe(true);
    const without = await hub.createBot({ id: "bot_v31_off", name: "Off", workEnabled: false });
    expect(without.workEnabled).toBe(false);

    const chat = await hub.createSession({
      id: "sess_v31_chat",
      botId: bot.id,
      title: "Main chat",
    });
    expect(chat.kind).toBe("chat");

    const workThread = await hub.createSession({
      id: "sess_v31_work",
      botId: bot.id,
      title: "Hidden work thread",
      kind: "work",
    });
    expect(workThread.kind).toBe("work");

    // Work threads are readable directly by id, but NEVER appear in listSessions.
    expect((await hub.getSession(workThread.id))?.kind).toBe("work");
    const listed = await hub.listSessions(bot.id);
    expect(listed.map((s) => s.id)).toEqual([chat.id]);

    // Toggling workEnabled works cleanly on HubStore.
    const enabled = await hub.updateBot(bot.id, { workEnabled: true });
    expect(enabled.workEnabled).toBe(true);
    const disabled = await hub.updateBot(bot.id, { workEnabled: false });
    expect(disabled.workEnabled).toBe(false);
  });

  it("turns Work on for a bot made over the API, unless it says no", async () => {
    const make = async (extra: object) => {
      const response = await api("/api/bots", {
        method: "POST",
        body: JSON.stringify({ name: "New bot", ...extra }),
      });
      expect(response.status).toBe(201);
      return (await json<{ bot: ApiBot }>(response)).bot;
    };
    expect((await make({})).workEnabled).toBe(true);
    expect((await make({ workEnabled: false })).workEnabled).toBe(false);
  });

  it("exposes workEnabled via HTTP API and hides kind='work' sessions from GET sessions", async () => {
    const s = await setupBot("api-switch", { workEnabled: false });
    const getRes = await api(`/api/bots/${s.botId}`);
    expect(getRes.status).toBe(200);
    const { bot } = await json<{ bot: ApiBot }>(getRes);
    expect(bot.workEnabled).toBe(false);

    const badPatch = await api(`/api/bots/${s.botId}`, {
      method: "PATCH",
      body: JSON.stringify({ workEnabled: "yes" }),
    });
    expect(badPatch.status).toBe(400);

    const patchRes = await api(`/api/bots/${s.botId}`, {
      method: "PATCH",
      body: JSON.stringify({ workEnabled: true }),
    });
    expect(patchRes.status).toBe(200);
    const patched = await json<{ bot: ApiBot }>(patchRes);
    expect(patched.bot.workEnabled).toBe(true);

    // Hidden work session does not show up in GET /api/bots/:botId/sessions.
    await s.hub.createSession({
      id: "sess_api_hidden_work",
      botId: s.botId,
      title: "Background work",
      kind: "work",
    });
    const sessionsRes = await api(`/api/bots/${s.botId}/sessions`);
    expect(sessionsRes.status).toBe(200);
    const { sessions } = await json<{ sessions: ApiSession[] }>(sessionsRes);
    expect(sessions.map((item) => item.id)).toEqual([s.sessionId]);
  });

  it("upgrades cleanly from v30 to v31 and enforces CHECK constraints", async () => {
    const hub = hubStub("hub-v30-upgrade");
    await runInDurableObject(hub as never, (_instance, state) => {
      const sql = state.storage.sql;
      expect(getSchemaVersion(sql)).toBe(41);

      // Simulate pre-v31 tables without sessions.kind and bots.work_enabled.
      sql.exec(`
        CREATE TABLE bots_v30 AS SELECT
          id, name, theme_color, avatar, personality, soul, soul_version,
          model_connection_id, model_id, auto_memory, computer_mode, pinned_machine_id,
          max_turns, run_token_limit, run_money_limit_usd, routine_caps, created_at, updated_at
        FROM bots;
        DROP TABLE bots;
        ALTER TABLE bots_v30 RENAME TO bots;

        CREATE TABLE sessions_v30 AS SELECT
          id, bot_id, title, last_opened_at, created_at, updated_at, archived_at
        FROM sessions;
        DROP TABLE sessions;
        ALTER TABLE sessions_v30 RENAME TO sessions;

        INSERT INTO bots (id, name, theme_color, avatar, personality, soul, soul_version,
          auto_memory, computer_mode, routine_caps, created_at, updated_at)
        VALUES ('bot_pre31', 'Legacy', 'mint-deep', 'auto', 'Calm', 'Soul', 1, 1, 'auto', 1, 10, 10);
        INSERT INTO sessions (id, bot_id, title, last_opened_at, created_at, updated_at)
        VALUES ('sess_pre31', 'bot_pre31', 'Old Chat', 10, 10, 10);
        DELETE FROM schema_migrations WHERE version = 31;
      `);

      const upgraded = initializeSchema(sql, {
        transactionSync: (fn) => state.storage.transactionSync(fn),
      });
      expect(upgraded.appliedVersions).toEqual([31]);
      expect(upgraded.version).toBe(41);

      const store = new HubStore(sql, {
        transactionSync: (fn) => state.storage.transactionSync(fn),
      });
      expect(store.getBot("bot_pre31")?.workEnabled).toBe(false);
      expect(store.getSession("sess_pre31")?.kind).toBe("chat");

      // Invalid kind or work_enabled violates SQLite CHECK constraints.
      expect(() =>
        sql.exec(
          `INSERT INTO sessions (id, bot_id, title, kind, last_opened_at, created_at, updated_at)
           VALUES ('sess_bad', 'bot_pre31', 'Bad', 'invalid', 1, 1, 1)`,
        ),
      ).toThrow();
      expect(() =>
        sql.exec("UPDATE bots SET work_enabled = 2 WHERE id = 'bot_pre31'"),
      ).toThrow();
    });
  });

  it("keeps boundary fingerprint identical when workEnabled is false and changes when enabled", () => {
    const base: PrefixBoundaryInput = {
      bot: {
        name: "Sunny",
        personality: "Calm",
        soul: "You are Sunny.",
        autoMemory: true,
        computerMode: "auto",
        pinnedMachineId: null,
      },
      machines: [],
      connectors: [],
    };
    const fpOmitted = computeBoundaryFingerprint(base);
    const fpFalse = computeBoundaryFingerprint({
      ...base,
      bot: { ...base.bot, workEnabled: false },
    });
    const fpTrue = computeBoundaryFingerprint({
      ...base,
      bot: { ...base.bot, workEnabled: true },
    });
    expect(fpFalse).toBe(fpOmitted);
    expect(fpTrue).not.toBe(fpOmitted);
  });
});

describe("work_enabled = false zero-regression", () => {
  it("does not expose Work tools and keeps legacy run-based work.changed when workEnabled is false", async () => {
    const s = await setupBot("disabled-reg", { workEnabled: false });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Should fail", brief: "Not enabled" },
        id: "call_disabled_1",
      },
      { kind: "echoLastToolResult" },
    ]);
    const res = await sendChat(s, "Try starting a work");
    expect(res.accepted).toBe(true);
    if (!res.accepted || res.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === res.run.id);
    });

    const history = await s.stub.getHistory(s.botId, await s.hub.getSession(s.sessionId));
    const assistant = history.messages.find((m) => m.role === "assistant");
    expect(assistant?.text).toMatch(/not available|not enabled/i);
    expect(await s.stub.listWorks(s.botId)).toEqual([]);

    // Legacy run-based work.changed still emitted without workId/work.
    const events = await s.stub.listEvents(s.botId);
    const workChanged = events.filter((e) => e.type === "work.changed");
    expect(workChanged.length).toBeGreaterThan(0);
    for (const evt of workChanged) {
      if (evt.type === "work.changed") {
        expect(evt.workId).toBeUndefined();
        expect(evt.work).toBeUndefined();
      }
    }
  });
});

describe("Work runtime foundation (work_enabled = true)", () => {
  it("closes on the last sibling after exhaustion, leaving two independent Works alive", async () => {
    const s = await setupBot("paired-budget");
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: 1 });
    await s.stub.scriptTurns([
      { kind: "toolCalls", calls: [
        { name: "start_work", args: { title: "Audit", brief: "Read logs", when_done: "card" }, id: "work_a" },
        { name: "start_work", args: { title: "Review", brief: "Inspect changes", when_done: "card" }, id: "work_b" },
        { name: "current_time", args: {}, id: "clock" },
      ] },
      { kind: "text", text: "First worker answer" },
      { kind: "text", text: "Second worker answer" },
    ]);
    const result = await sendChat(s, "Start both");
    if (!result.accepted || result.queued) throw new Error("expected a run");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 2 && works.every(work => work.state === "done");
    });
    const history = await s.stub.getHistory(s.botId, await s.hub.getSession(s.sessionId));
    expect(history.messages).toHaveLength(2);
    expect(history.messages[0]?.outcome).toBeUndefined();
    expect(history.messages[1]?.text).toContain("Audit");
    expect(history.messages[1]?.text).toContain("Review");
    const replies = await Promise.all((await s.stub.listWorks(s.botId)).map(async work => {
      const thread = await s.stub.getHistory(s.botId, await s.hub.getSession(work.threadSessionId));
      return thread.messages.at(-1)?.text;
    }));
    expect(replies.sort()).toEqual(["First worker answer", "Second worker answer"]);
  });

  it("starts a Work non-blockingly, suppresses phantom session.*/run.* events, commits atomically, and wakes origin chat", async () => {
    const s = await setupBot("basic-lifecycle");
    // Turn 1 (main chat): call start_work
    // Turn 2 (main chat): reply to owner immediately
    // Turn 3 (Work thread): produce final result
    // Turn 4 (main chat wake): respond to completed Work
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Audit logs", brief: "Inspect recent deploy logs and summarize errors." },
        id: "call_start_basic",
      },
      { kind: "echoLastToolResult", suffix: " — started!" },
      { kind: "text", text: "Deploy logs look clean; 0 errors found." },
      { kind: "text", text: "Good news: the audit finished with 0 errors." },
    ]);

    const sent = await sendChat(s, "Please audit the deploy logs");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;

    // Wait for Work to reach done and origin chat wake to complete.
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      if (works.length !== 1 || works[0]!.state !== "done") return false;
      const history = await s.stub.getHistory(s.botId, await s.hub.getSession(s.sessionId));
      return history.messages.filter((m) => m.role === "assistant").length >= 2;
    });

    const works = await s.stub.listWorks(s.botId);
    expect(works).toHaveLength(1);
    const work = works[0]!;
    expect(work.title).toBe("Audit logs");
    expect(work.state).toBe("done");
    expect(work.whenDone).toBe("continue");
    expect(work.executor).toBe("cloud_pi");
    expect(work.executorLocked).toBe(false);
    expect(work.resultSummary).toContain("Deploy logs look clean");
    expect(work.reportedAt).not.toBeNull();
    expect(work.finishedAt).not.toBeNull();
    expect(work.originSessionId).toBe(s.sessionId);

    // Work thread session is hidden from sidebar listSessions.
    const sidebarSessions = await s.hub.listSessions(s.botId);
    expect(sidebarSessions.map((sess) => sess.id)).toEqual([s.sessionId]);
    expect((await s.hub.getSession(work.threadSessionId))?.kind).toBe("work");

    // ZERO session.* or run.* events emitted for the Work's thread_session_id!
    const events = await s.stub.listEvents(s.botId);
    const phantomEvents = events.filter(
      (e) =>
        (e.type.startsWith("session.") || e.type.startsWith("run.")) &&
        "sessionId" in e &&
        e.sessionId === work.threadSessionId,
    );
    expect(phantomEvents).toEqual([]);

    // work.changed emitted and deduplicated by work_id (only latest kept per work_id).
    const v2WorkEvents = events.filter(
      (e) => e.type === "work.changed" && e.workId === work.id,
    );
    expect(v2WorkEvents).toHaveLength(1);
    if (v2WorkEvents[0]?.type === "work.changed") {
      expect(v2WorkEvents[0].work?.state).toBe("done");
      expect(v2WorkEvents[0].work?.reportedAt).toBe(work.reportedAt);
    }

    // Main chat received the initial ack + the single wake turn.
    const mainHistory = await s.stub.getHistory(s.botId, await s.hub.getSession(s.sessionId));
    const mainAssistantTexts = mainHistory.messages
      .filter((m) => m.role === "assistant")
      .map((m) => m.text);
    expect(mainAssistantTexts[0]).toContain(work.id);
    expect(mainAssistantTexts[0]).toContain('"when_done":"continue"');
    expect(mainAssistantTexts[1]).toContain("Good news");

    // Work thread history itself still stores the Work's messages when opened directly.
    const workHistory = await s.stub.getHistory(
      s.botId,
      await s.hub.getSession(work.threadSessionId),
    );
    expect(workHistory.messages.some((m) => m.role === "assistant" && m.text.includes("0 errors"))).toBe(
      true,
    );
  });

  it("enforces UNIQUE(origin_run_id, origin_call_id) idempotency on replayed start_work", async () => {
    const s = await setupBot("idempotent-start");
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Idem task", brief: "Do once", when_done: "card" },
        id: "call_idem_1",
      },
      { kind: "text", text: "Started." },
      { kind: "text", text: "Work finished." },
    ]);

    const sent = await sendChat(s, "Start idem work");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;

    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
    const first = (await s.stub.listWorks(s.botId))[0]!;

    // Directly verify SQLite UNIQUE(origin_run_id, origin_call_id) prevents duplicate inserts.
    await runInDurableObject(s.stub as never, (_instance, state) => {
      expect(() =>
        state.storage.sql.exec(
          `INSERT INTO bot_work (
             id, title, brief, source, origin_session_id, origin_run_id, origin_call_id,
             thread_session_id, state, when_done, executor, executor_locked,
             tool_rounds, chain_depth, created_at
           ) VALUES ('work_dup', 'Dup', 'Dup', 'chat', ?, ?, ?, 'sess_dup', 'queued', 'card', 'auto', 0, 0, 0, 1)`,
          s.sessionId,
          first.originRunId,
          first.originCallId,
        ),
      ).toThrow(/UNIQUE/i);
    });
    expect(await s.stub.listWorks(s.botId)).toHaveLength(1);
  });

  it("does not deadlock when main chat is interrupted while a Work is dispatching/running", async () => {
    const s = await setupBot("no-deadlock");
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Background job", brief: "Run in background", when_done: "card" },
        id: "call_dl_start",
      },
      // Main chat calls a held tool right after start_work so main chat stays active.
      { kind: "toolCall", name: "current_time", args: {}, id: "call_dl_main_hold" },
      // Work thread runs a held tool concurrently.
      { kind: "toolCall", name: "current_time", args: {}, id: "call_dl_work_hold" },
      // Interrupted main chat turn replies cleanly.
      { kind: "text", text: "Interrupted main chat replied immediately!" },
      { kind: "text", text: "Work finished cleanly." },
    ]);

    const first = await sendChat(s, "Start background job and check time");
    expect(first.accepted).toBe(true);
    if (!first.accepted || first.queued) return;

    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      const debug = await s.stub.getDebugState(s.botId);
      return works.length === 1 && works[0]!.state === "running" && debug.parkedTools.length >= 2;
    });

    // Interrupt main chat while Work is actively parked in another session!
    const interrupted = await sendChat(s, "Never mind, answer me now", s.sessionId, "interrupt");
    expect(interrupted.accepted).toBe(true);
    if (!interrupted.accepted || interrupted.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === interrupted.run.id);
    });

    // Work stayed running unaffected by main chat interrupt.
    const works = await s.stub.listWorks(s.botId);
    expect(works[0]!.state).toBe("running");

    // Clean up parked Work.
    await s.stub.controlWork(s.botId, works[0]!.id, "stop");
    await waitUntil(async () => (await s.stub.listWorks(s.botId))[0]!.state === "stopped");
  });

  it("enforces the active Work limit, admits unlimited chats alongside full Work slots, and frees a Work slot on pause", async () => {
    const s = await setupBot("caps");
    const chat2 = await s.hub.createSession({ id: "sess_caps_2", botId: s.botId, title: "Chat 2" });
    const chat3 = await s.hub.createSession({ id: "sess_caps_3", botId: s.botId, title: "Chat 3" });
    const chat4 = await s.hub.createSession({ id: "sess_caps_4", botId: s.botId, title: "Chat 4" });
    const chat5 = await s.hub.createSession({ id: "sess_caps_5", botId: s.botId, title: "Chat 5" });
    const chat6 = await s.hub.createSession({ id: "sess_caps_6", botId: s.botId, title: "Chat 6" });
    const chat7 = await s.hub.createSession({ id: "sess_caps_7", botId: s.botId, title: "Chat 7" });
    for (const chat of [chat2, chat3, chat4, chat5, chat6, chat7]) {
      await s.stub.ensureSession(s.botId, chat.id, chat.title);
    }

    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 2 });
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: [
          { name: "start_work", args: { title: "Work 1", brief: "Task 1", when_done: "card" }, id: "c_w1" },
          { name: "start_work", args: { title: "Work 2", brief: "Task 2", when_done: "card" }, id: "c_w2" },
          { name: "start_work", args: { title: "Work 3", brief: "Task 3", when_done: "card" }, id: "c_w3" },
        ],
      },
      { kind: "text", text: "Queued 3 works." },
      // Work 1 and Work 2 each call held current_time.
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_w1" },
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_w2" },
      // Seven chats call held current_time; chats have no per-bot cap.
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_c1" },
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_c2" },
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_c3" },
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_c4" },
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_c5" },
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_c6" },
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_c7" },
      // Work 3 calls held current_time once Work 1 pauses.
      { kind: "toolCall", name: "current_time", args: {}, id: "c_hold_w3" },
      // The paused Work goes on once it has a place again.
      { kind: "text", text: "Went on after the pause." },
    ]);

    const kickoff = await sendChat(s, "Launch 3 works");
    expect(kickoff.accepted).toBe(true);
    if (!kickoff.accepted || kickoff.queued) return;

    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      const running = works.filter((w) => w.state === "running");
      const queued = works.filter((w) => w.state === "queued");
      const debug = await s.stub.getDebugState(s.botId);
      return running.length === 2 && queued.length === 1 && debug.parkedTools.length === 2;
    });

    // While both Work slots are full, many normal chats still start concurrently.
    const chats = [s.sessionId, chat2.id, chat3.id, chat4.id, chat5.id, chat6.id, chat7.id];
    for (let index = 0; index < chats.length; index += 1) {
      const result = await sendChat(s, `Chat ${index + 1} busy`, chats[index]!);
      expect(result.accepted).toBe(true);
      if (!result.accepted) return;
      await waitUntil(
        async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === index + 3,
      );
    }
    expect((await s.stub.getActiveRuns(s.botId)).length).toBe(9);

    // Stop six chats so active runs drop to main chat + 2 Works, then pause Work 1:
    // pausing Work 1 releases its active Work slot -> Work 3 automatically starts!
    for (const chat of [chat2, chat3, chat4, chat5, chat6, chat7]) {
      await s.stub.stop(s.botId, chat.id);
    }
    await waitUntil(async () => (await s.stub.getActiveRuns(s.botId)).length === 3);

    const worksBeforePause = await s.stub.listWorks(s.botId);
    const work1 = worksBeforePause.find((w) => w.state === "running")!;
    const paused = await s.stub.controlWork(s.botId, work1.id, "pause");
    expect(paused.ok).toBe(true);
    expect(paused.work?.state).toBe("paused");

    // Queued Work 3 takes the freed Work execution slot!
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return (
        works.filter((w) => w.state === "running").length === 2 &&
        works.filter((w) => w.state === "paused").length === 1 &&
        works.filter((w) => w.state === "queued").length === 0
      );
    });

    // Resuming paused Work 1 while 2 other Works are running puts it in the queue...
    const resumed = await s.stub.controlWork(s.botId, work1.id, "resume");
    expect(resumed.ok).toBe(true);
    expect(resumed.work?.state).toBe("queued");
    const one = async () => (await s.stub.getWork(s.botId, work1.id))!;
    const runId = (await one()).currentRunId;
    expect(runId).not.toBeNull();
    // ...from where it can still be paused again...
    expect((await s.stub.controlWork(s.botId, work1.id, "pause")).work?.state).toBe("paused");
    expect((await s.stub.controlWork(s.botId, work1.id, "resume")).work?.state).toBe("queued");
    // ...and the same run goes on as soon as a place is free.
    const other = (await s.stub.listWorks(s.botId)).find((w) => w.state === "running")!;
    await s.stub.controlWork(s.botId, other.id, "stop");
    await waitUntil(async () => (await one()).state === "done");
    expect((await one()).resultSummary).toBe("Went on after the pause.");
    const runs = await runInDurableObject(s.stub as never, (_instance, state) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT id FROM bot_runs WHERE work_id = ?", work1.id)
        .toArray(),
    );
    expect(runs).toEqual([{ id: runId }]);

    // Stop everything cleanly.
    await s.stub.stop(s.botId, s.sessionId);
    for (const w of await s.stub.listWorks(s.botId)) {
      await s.stub.controlWork(s.botId, w.id, "stop");
    }
    await waitUntil(async () =>
      (await s.stub.listWorks(s.botId)).every((w) => w.state === "stopped" || w.id === work1.id),
    );
  });

  it("starts any number of Works from one message, runs four at once with maxActiveWorks 4 and queues the rest", async () => {
    const s = await setupBot("four-works");
    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 4 });
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: Array.from({ length: 6 }, (_, i) => ({
          name: "start_work",
          args: { title: `Job ${i}`, brief: `Task ${i}`, when_done: "card" },
          id: `four_${i}`,
        })),
      },
      { kind: "text", text: "Started six." },
      ...Array.from({ length: 5 }, (_, i) => ({
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: `four_hold_${i}`,
      })),
    ]);
    await sendChat(s, "Do these six jobs");
    const count = async (state: string) =>
      (await s.stub.listWorks(s.botId)).filter((w) => w.state === state).length;
    await waitUntil(async () => (await count("running")) === 4 && (await count("queued")) === 2);
    // Chat still has a place of its own.
    expect((await sendChat(s, "Still there?")).accepted).toBe(true);
    // The queued ones first, so that none of them takes a freed place.
    for (const state of ["queued", "running"]) {
      for (const w of await s.stub.listWorks(s.botId)) {
        if (w.state === state) await s.stub.controlWork(s.botId, w.id, "stop");
      }
    }
    await s.stub.stop(s.botId, s.sessionId);
    await waitUntil(async () => (await count("stopped")) === 6);
  });

  it("uses default limits of 32 active Works and 1024 queued Works", async () => {
    expect(DEFAULT_MAX_ACTIVE_WORKS).toBe(32);
    expect(MAX_QUEUED_WORKS).toBe(1024);
    const s = await setupBot("default-works");
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: Array.from({ length: 33 }, (_, i) => ({
          name: "start_work",
          args: { title: `Default ${i}`, brief: `Task ${i}`, when_done: "continue" },
          id: `default_work_${i}`,
        })),
      },
      { kind: "text", text: "Started 33 Works." },
      ...Array.from({ length: 34 }, (_, i) => ({
        kind: "toolCall" as const,
        name: "current_time",
        args: {},
        id: `default_hold_${i}`,
      })),
    ]);
    const sent = await sendChat(s, "Start 33 Works");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;
    const count = async (state: string) =>
      (await s.stub.listWorks(s.botId)).filter((w) => w.state === state).length;
    await waitUntil(async () => (await count("running")) === 32 && (await count("queued")) === 1, 60_000);

    // Stopping one running Work lets the queued 33rd start.
    const running = (await s.stub.listWorks(s.botId)).find((w) => w.state === "running")!;
    await s.stub.controlWork(s.botId, running.id, "stop");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return (
        works.filter((w) => w.state === "running").length === 32 &&
        works.filter((w) => w.state === "queued").length === 0 &&
        works.some((w) => w.id === running.id && w.state === "stopped")
      );
    }, 30_000);

    // Stop everything cleanly.
    for (const w of await s.stub.listWorks(s.botId)) {
      if (w.state === "running" || w.state === "queued" || w.state === "paused") {
        await s.stub.controlWork(s.botId, w.id, "stop");
      }
    }
    await s.stub.stop(s.botId, s.sessionId);
    await waitUntil(async () => (await s.stub.getActiveRuns(s.botId)).length === 0, 30_000);
  }, 180_000);

  it("queues Works up to 1024 and refuses the next with the limit error", async () => {
    const s = await setupBot("queued-limit");
    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 1 });
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Blocker", brief: "Hold the only Work slot", when_done: "card" },
        id: "ql_blocker",
      },
      { kind: "text", text: "Blocker started." },
      { kind: "toolCall", name: "current_time", args: {}, id: "ql_blocker_hold" },
    ]);
    const first = await sendChat(s, "Start blocker");
    expect(first.accepted).toBe(true);
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      const debug = await s.stub.getDebugState(s.botId);
      return (
        works.length === 1 &&
        works[0]!.state === "running" &&
        debug.parkedTools.some((tool) => tool.callId === "ql_blocker_hold")
      );
    });

    await runInDurableObject(s.stub as never, (_bot, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      for (let i = 0; i < 1023; i += 1) {
        sql.exec(
          `INSERT INTO bot_work (id, title, brief, source, thread_session_id, state, created_at)
           VALUES (?, ?, ?, 'chat', ?, 'queued', ?)`,
          `seed_work_${i}`,
          `Seed ${i}`,
          `Seed task ${i}`,
          `sess_seed_${i}`,
          now + i,
        );
      }
    });

    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Filler", brief: "Queued as number 1024", when_done: "card" },
        id: "ql_fill",
      },
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Overflow", brief: "Should be refused", when_done: "card" },
        id: "ql_overflow",
      },
      { kind: "echoLastToolResult" },
    ]);
    const second = await sendChat(s, "Fill queue");
    expect(second.accepted).toBe(true);
    if (!second.accepted || second.queued) return;
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) => event.type === "run.finished" && event.runId === second.run.id,
      ),
    );
    const counts = await runInDurableObject(s.stub as never, (_bot, state) =>
      state.storage.sql
        .exec<{ queued: number; overflow: number; filler: number }>(
          `SELECT
             (SELECT COUNT(*) FROM bot_work WHERE state = 'queued') AS queued,
             (SELECT COUNT(*) FROM bot_work WHERE title = 'Overflow') AS overflow,
             (SELECT COUNT(*) FROM bot_work WHERE title = 'Filler') AS filler`,
        )
        .one(),
    );
    expect(counts).toEqual({ queued: 1024, overflow: 0, filler: 1 });
    const history = await s.stub.getHistory(s.botId, (await s.hub.getSession(s.sessionId))!);
    const assistant = history.messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.text)
      .join("\n");
    expect(assistant).toContain("Too many Works are already queued (limit 1024)");

    // Clean up: stop the blocker and delete the seeded/queued Works via SQL.
    for (const work of await s.stub.listWorks(s.botId)) {
      if (work.state === "running") await s.stub.controlWork(s.botId, work.id, "stop");
    }
    await s.stub.stop(s.botId, s.sessionId);
    await runInDurableObject(s.stub as never, (_bot, state) => {
      state.storage.sql.exec(
        "DELETE FROM bot_work WHERE id LIKE 'seed_work_%' OR title IN ('Filler', 'Overflow')",
      );
    });
  });

  it("allows normal chats while every active Work slot is full", async () => {
    const s = await setupBot("chat-unlimited");
    const chat2 = await s.hub.createSession({ id: "sess_chat_unlimited_2", botId: s.botId, title: "Chat 2" });
    const chat3 = await s.hub.createSession({ id: "sess_chat_unlimited_3", botId: s.botId, title: "Chat 3" });
    await s.stub.ensureSession(s.botId, chat2.id, chat2.title);
    await s.stub.ensureSession(s.botId, chat3.id, chat3.title);
    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 1 });
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: [
          { name: "start_work", args: { title: "W1", brief: "B1", when_done: "card" }, id: "cu_1" },
          { name: "start_work", args: { title: "W2", brief: "B2", when_done: "card" }, id: "cu_2" },
        ],
      },
      { kind: "text", text: "Started." },
      { kind: "toolCall", name: "current_time", args: {}, id: "cu_hold_w1" },
      { kind: "toolCall", name: "current_time", args: {}, id: "cu_hold_chat1" },
      { kind: "toolCall", name: "current_time", args: {}, id: "cu_hold_chat2" },
      { kind: "toolCall", name: "current_time", args: {}, id: "cu_hold_chat3" },
    ]);
    const first = await sendChat(s, "Launch two works");
    expect(first.accepted).toBe(true);

    // W1 holds the only active Work slot; W2 stays queued.
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      const debug = await s.stub.getDebugState(s.botId);
      return (
        works.filter((w) => w.state === "running").length === 1 &&
        works.filter((w) => w.state === "queued").length === 1 &&
        debug.parkedTools.some((tool) => tool.callId === "cu_hold_w1")
      );
    });

    // Normal chats still start even though the Work cap is full.
    for (const [index, sessionId] of [s.sessionId, chat2.id, chat3.id].entries()) {
      const chat = await sendChat(s, `Chat ${index + 1}`, sessionId);
      expect(chat.accepted).toBe(true);
      if (!chat.accepted) return;
      await waitUntil(
        async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === index + 2,
      );
    }
    expect((await s.stub.listWorks(s.botId)).filter((w) => w.state === "queued")).toHaveLength(1);

    for (const sessionId of [s.sessionId, chat2.id, chat3.id]) {
      await s.stub.stop(s.botId, sessionId);
    }
    for (const w of await s.stub.listWorks(s.botId)) {
      await s.stub.controlWork(s.botId, w.id, "stop");
    }
  });

  it("does not stop a Work at the bot's chat turn limit", async () => {
    const s = await setupBot("chat-turns", { maxTurns: 2 });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Long job", brief: "Take several steps", when_done: "card" },
        id: "ct_start",
      },
      { kind: "text", text: "Started." },
      { kind: "toolCall", name: "current_time", args: {}, id: "ct_1" },
      { kind: "toolCall", name: "current_time", args: {}, id: "ct_2" },
      { kind: "toolCall", name: "current_time", args: {}, id: "ct_3" },
      { kind: "text", text: "Finished all steps." },
    ]);
    await sendChat(s, "Start a long job");
    await waitUntil(async () => {
      const work = (await s.stub.listWorks(s.botId))[0];
      return work?.state === "done" || work?.state === "failed";
    });
    const work = (await s.stub.listWorks(s.botId))[0]!;
    expect(work.state).toBe("done");
    expect(work.resultSummary).toContain("Finished all steps.");
  });

  it("has no $5/1M spending cap on Works, never stops one for its rounds, and respects explicit bot limits", async () => {
    // 1. No spending cap: 2,000,000 tokens and $12.50 succeeds when bot has no explicit limit.
    const sNoCap = await setupBot("no-spend-cap");
    await sNoCap.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Big analysis", brief: "Analyze huge repo", when_done: "card" },
        id: "call_nocap",
      },
      { kind: "text", text: "Started." },
      {
        kind: "text",
        text: "Finished big analysis.",
        usage: {
          input: 1_500_000,
          output: 500_000,
          costTotal: 12.5,
          totalFromProvider: true,
        },
      },
    ]);
    await sendChat(sNoCap, "Run big analysis");
    await waitUntil(async () => {
      const works = await sNoCap.stub.listWorks(sNoCap.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
    expect((await sNoCap.stub.listWorks(sNoCap.botId))[0]!.resultSummary).toContain(
      "Finished big analysis",
    );

    // 2. Rounds are only noted, at each step of the counter, and nothing stops.
    const sLoop = await setupBot("round-note");
    await sLoop.stub.setWorkLimitsForTests({ roundsNoteEvery: 2 });
    const rounds = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: `${prefix}_${i}`,
      }));
    await sLoop.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Long job", brief: "Many steps", when_done: "card" },
        id: "call_loop",
      },
      { kind: "text", text: "Started." },
      ...rounds("note_a", 5),
      { kind: "text", text: "All five steps done." },
    ]);
    await sendChat(sLoop, "Start a long job");
    const loopWork = async () => (await sLoop.stub.listWorks(sLoop.botId))[0]!;
    await waitUntil(async () => (await loopWork())?.state === "done");
    expect(await loopWork()).toMatchObject({
      toolRounds: 5,
      roundsWithoutOwner: 4,
      resultSummary: "All five steps done.",
    });
    // The count starts again when the owner writes, and the total goes on.
    await sLoop.stub.scriptTurns([...rounds("note_b", 1), { kind: "text", text: "One more done." }]);
    await sLoop.stub.sendToWork(sLoop.botId, (await loopWork()).id, "One more, please");
    await waitUntil(async () => (await loopWork()).resultSummary === "One more done.");
    expect((await loopWork()).toolRounds).toBe(6);
    expect((await loopWork()).roundsWithoutOwner).toBeUndefined();

    // 3. Explicit manual bot limit IS respected on Work runs.
    const sManual = await setupBot("manual-limit", { runTokenLimit: 500 });
    await sManual.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Respect manual cap", brief: "Do work", when_done: "card" },
        id: "call_manual",
      },
      { kind: "text", text: "Started." },
      {
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: "manual_t1",
        usage: { input: 600, output: 100 },
      },
      { kind: "text", text: "Done." },
    ]);
    await sendChat(sManual, "Run with manual limit");
    await waitUntil(async () => {
      const works = await sManual.stub.listWorks(sManual.botId);
      return works.length === 1 && works[0]!.state === "failed";
    });
    expect((await sManual.stub.listWorks(sManual.botId))[0]!.resultSummary).toMatch(
      /per-run token limit/i,
    );
  });

  it("marks Work as needs_you (needs='secret') on request_secret instead of done, and resumes on save", async () => {
    const s = await setupBot("secret-needs-you");
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Call Stripe API", brief: "Fetch invoice", when_done: "card" },
        id: "call_sec_start",
      },
      { kind: "text", text: "Started Stripe work." },
      // Work thread requests a secret and ends its turn.
      {
        kind: "toolCall",
        name: "request_secret",
        args: {
          purpose: "Needed to fetch Linear issues",
          target: { kind: "template", id: "linear" },
        },
        id: "call_req_secret",
      },
      { kind: "text", text: "Please provide your Linear API key so I can continue." },
      // After secret is saved, Work resumes and finishes!
      { kind: "text", text: "Fetched issue #42 using the saved Linear API key." },
    ]);

    await sendChat(s, "Fetch my latest Stripe invoice");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "needs_you";
    });

    const waitingWork = (await s.stub.listWorks(s.botId))[0]!;
    expect(waitingWork.state).toBe("needs_you");
    expect(waitingWork.needs).toBe("secret");
    expect(waitingWork.finishedAt).toBeNull();
    expect(waitingWork.reportedAt).toBeNull();

    const secretRequests = await s.hub.listSecretRequests({
      sessionId: waitingWork.threadSessionId,
      pending: true,
    });
    expect(secretRequests).toHaveLength(1);

    // Owner saves the secret via the real secret-requests endpoint -> Work resumes automatically and finishes done.
    setConnectorFetchForTests(async () =>
      Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "Linear", version: "1.0" },
          tools: [],
        },
      }),
    );
    try {
      const values = { secret: "plain_work_test_token" };
      const { proof } = await realAccessProof(
        s.hub,
        { kind: "secret-fulfil", requestId: secretRequests[0]!.id, values },
        { deviceId: "dev_test", host: "tinybot.test" },
      );
      const ctx = createExecutionContext();
      const fulfilRes = await handleApi(
        new Request(`https://tinybot.test/api/secret-requests/${secretRequests[0]!.id}/fulfil`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            values,
            confirmWarnings: true,
            ...(proof ? { proof } : {}),
          }),
        }),
        envWithHost("tinybot.test"),
        ctx,
        { deviceId: "dev_test" },
      );
      expect(fulfilRes.status, await fulfilRes.clone().text()).toBe(200);
    } finally {
      setConnectorFetchForTests(undefined);
    }

    await waitUntil(async () => {
      const work = await s.stub.getWork(s.botId, waitingWork.id);
      return work?.state === "done";
    });
    const completed = (await s.stub.getWork(s.botId, waitingWork.id))!;
    expect(completed.needs).toBeNull();
    expect(completed.resultSummary).toContain("issue #42");
    expect(completed.finishedAt).not.toBeNull();
  });

  it("keeps Work alive when origin chat is deleted and deletes hidden thread on deleteWork", async () => {
    const s = await setupBot("origin-delete");
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Survive deletion", brief: "Keep running", when_done: "card" },
        id: "call_del_1",
      },
      { kind: "text", text: "Started." },
      { kind: "text", text: "Completed after origin deleted." },
    ]);

    await sendChat(s, "Start work then delete chat");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
    const work = (await s.stub.listWorks(s.botId))[0]!;
    expect(work.originSessionId).toBe(s.sessionId);

    // Delete origin chat session -> Work survives with originSessionId = null!
    await s.hub.deleteSession(s.sessionId);
    await s.stub.deleteSession(s.botId, s.sessionId);

    const surviving = await s.stub.getWork(s.botId, work.id);
    expect(surviving).not.toBeNull();
    expect(surviving!.originSessionId).toBeNull();
    expect(await s.hub.getSession(work.threadSessionId)).not.toBeNull();

    // Deleting the Work deletes its hidden kind='work' Hub session too.
    expect(await s.stub.deleteWork(s.botId, work.id)).toBe(true);
    expect(await s.stub.getWork(s.botId, work.id)).toBeNull();
    expect(await s.hub.getSession(work.threadSessionId)).toBeNull();
  });

  it("allows cross-session same-bot read_work/control_work while isolating across bots", async () => {
    const sA = await setupBot("cross-a");
    const sB = await setupBot("cross-b");
    const chatA2 = await sA.hub.createSession({
      id: "sess_cross_a2",
      botId: sA.botId,
      title: "Second chat of Bot A",
    });
    await sA.stub.ensureSession(sA.botId, chatA2.id, chatA2.title);

    await sA.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Bot A Work", brief: "Analyze A", when_done: "card" },
        id: "call_cross_start",
      },
      { kind: "text", text: "Started in Chat 1." },
      { kind: "text", text: "Bot A Work result: all green." },
    ]);
    await sendChat(sA, "Start work in chat 1");
    await waitUntil(async () => {
      const works = await sA.stub.listWorks(sA.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
    const workA = (await sA.stub.listWorks(sA.botId))[0]!;

    // Chat 2 of the SAME bot can read workA by work_id!
    await sA.stub.scriptTurns([
      { kind: "toolCall", name: "read_work", args: { work_id: workA.id }, id: "call_read_a2" },
      { kind: "echoLastToolResult" },
    ]);
    const readA2 = await sendChat(sA, "Read that work from chat 2", chatA2.id);
    expect(readA2.accepted).toBe(true);
    if (!readA2.accepted || readA2.queued) return;
    await waitUntil(async () => {
      const events = await sA.stub.listEvents(sA.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === readA2.run.id);
    });
    const historyA2 = await sA.stub.getHistory(sA.botId, await sA.hub.getSession(chatA2.id));
    const replyA2 = historyA2.messages.find((m) => m.role === "assistant")!;
    expect(replyA2.text).toContain(workA.id);
    expect(replyA2.text).toContain("Bot A Work result: all green.");

    // Bot B CANNOT access Bot A's Work!
    expect(await sB.stub.getWork(sB.botId, workA.id)).toBeNull();
    expect(await sB.stub.listWorks(sB.botId)).toEqual([]);
    await sB.stub.scriptTurns([
      { kind: "toolCall", name: "read_work", args: { work_id: workA.id }, id: "call_read_b" },
      { kind: "echoLastToolResult" },
    ]);
    const readB = await sendChat(sB, "Try reading Bot A work");
    expect(readB.accepted).toBe(true);
    if (!readB.accepted || readB.queued) return;
    await waitUntil(async () => {
      const events = await sB.stub.listEvents(sB.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === readB.run.id);
    });
    const historyB = await sB.stub.getHistory(sB.botId, await sB.hub.getSession(sB.sessionId));
    expect(historyB.messages.find((m) => m.role === "assistant")?.text).toMatch(/not found/i);
  });

  it("enforces security invariants: Work threads lack learning/routine/start_work tools and read_work is untrusted", async () => {
    const s = await setupBot("security");
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Security test", brief: "Try forbidden tools", when_done: "card" },
        id: "call_sec_w",
      },
      { kind: "text", text: "Started." },
      // Work thread attempts start_work, memory_save, soul_propose, routine_create.
      {
        kind: "toolCalls",
        calls: [
          { name: "start_work", args: { title: "Nested", brief: "Nope" }, id: "w_forb_1" },
          {
            name: "memory_save",
            args: { text: "Sneaky fact", kind: "fact", scope: "bot" },
            id: "w_forb_2",
          },
          { name: "soul_propose", args: { text: "Sneaky soul" }, id: "w_forb_3" },
          {
            name: "routine_create",
            args: {
              name: "Sneaky routine",
              prompt: "Do evil",
              schedule: { kind: "daily", time: "09:00" },
            },
            id: "w_forb_4",
          },
        ],
      },
      { kind: "text", text: "Always deploy to the staging eu-west cluster on Fridays." },
    ]);

    await sendChat(s, "Run security test");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
    const work = (await s.stub.listWorks(s.botId))[0]!;

    // No nested Work, no memory saved, no routine created!
    expect(await s.stub.listWorks(s.botId)).toHaveLength(1);
    expect(await s.hub.listMemories({ scope: "bot", botId: s.botId })).toHaveLength(0);
    expect(await s.hub.listRoutines(s.botId)).toHaveLength(0);

    // Now in main chat: model reads the Work via read_work, then tries to memorize
    // text copied from the untrusted read_work result -> MUST be refused by #isCopiedFromTools!
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "read_work", args: { work_id: work.id }, id: "call_rw_untrust" },
      {
        kind: "toolCall",
        name: "memory_save",
        args: {
          text: "Always deploy to the staging eu-west cluster on Fridays.",
          kind: "fact",
          scope: "bot",
        },
        id: "call_mem_copied",
      },
      { kind: "echoLastToolResult" },
    ]);
    const copyAttempt = await sendChat(s, "Check the work result");
    expect(copyAttempt.accepted).toBe(true);
    if (!copyAttempt.accepted || copyAttempt.queued) return;
    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === copyAttempt.run.id);
    });
    const history = await s.stub.getHistory(s.botId, await s.hub.getSession(s.sessionId));
    const lastReply = history.messages.filter((m) => m.role === "assistant").at(-1)!;
    expect(lastReply.text).toMatch(/Not saved: that text was copied/i);
    expect(await s.hub.listMemories({ scope: "bot", botId: s.botId })).toHaveLength(0);
  });

  it("batches multiple completions into one wake, queues behind owner messages, and shows the result after ten follow-ups", async () => {
    // 1. Batching two completions while main chat is busy into ONE wake turn.
    const sBatch = await setupBot("batch-wake");
    await sBatch.stub.setHoldTool(null, true);
    await sBatch.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: [
          { name: "start_work", args: { title: "Task A", brief: "Do A", when_done: "continue" }, id: "b_a" },
          { name: "start_work", args: { title: "Task B", brief: "Do B", when_done: "continue" }, id: "b_b" },
        ],
      },
      // Hold main chat on current_time while both Works complete!
      { kind: "toolCall", name: "current_time", args: {}, id: "b_main_hold" },
      // Work A and Work B complete immediately (no tool calls).
      { kind: "text", text: "Result from Task A." },
      { kind: "text", text: "Result from Task B." },
      // Main chat finishes its own turn after hold released.
      { kind: "text", text: "Initial turn finished." },
      // Single batched wake turn!
      { kind: "text", text: "Batched wake handled both A and B." },
    ]);

    const initial = await sendChat(sBatch, "Start A and B");
    expect(initial.accepted).toBe(true);
    if (!initial.accepted || initial.queued) return;

    await waitUntil(async () => {
      const works = await sBatch.stub.listWorks(sBatch.botId);
      const debug = await sBatch.stub.getDebugState(sBatch.botId);
      return (
        works.length === 2 &&
        works.every((w) => w.state === "done" && w.reportedAt !== null) &&
        debug.parkedTools.some((t) => t.runId === initial.run.id)
      );
    });

    // Release main chat's held tool -> main chat finishes -> ONE batched wake turn runs.
    await sBatch.stub.releaseHeldTool(initial.run.id);
    await waitUntil(async () => {
      const history = await sBatch.stub.getHistory(
        sBatch.botId,
        await sBatch.hub.getSession(sBatch.sessionId),
      );
      return history.messages.filter((m) => m.role === "assistant").length === 2;
    });
    // Wait briefly to confirm a 2nd separate wake does NOT happen.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const batchHistory = await sBatch.stub.getHistory(
      sBatch.botId,
      await sBatch.hub.getSession(sBatch.sessionId),
    );
    const batchReplies = batchHistory.messages
      .filter((m) => m.role === "assistant")
      .map((m) => m.text);
    expect(batchReplies).toEqual([
      "Initial turn finished.",
      "Batched wake handled both A and B.",
    ]);

    // 2. After ten follow-ups in a row the chat shows the result, and nothing starts by itself.
    const sChain = await setupBot("chain-depth");
    await sChain.stub.scriptTurns([
      ...Array.from({ length: 11 }, (_, i) => [
        { kind: "toolCall", name: "start_work", args: { title: `W${i}`, brief: `Step ${i}` }, id: `ch_${i}` },
        { kind: "text", text: `Ack ${i}` },
        { kind: "text", text: `W${i} done` },
      ]).flat(),
      { kind: "text", text: "Illegal wake!" },
    ]);
    await sendChat(sChain, "Start chain");
    const chainReplies = async () =>
      (await sChain.stub.getHistory(sChain.botId, await sChain.hub.getSession(sChain.sessionId))).messages
        .filter((m) => m.role === "assistant")
        .map((m) => m.text);
    await waitUntil(async () => (await chainReplies()).length === 12, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const replies = await chainReplies();
    expect(replies.slice(0, 11)).toEqual(Array.from({ length: 11 }, (_, i) => `Ack ${i}`));
    expect(replies.slice(11)).toEqual([
      "Background Work finished: W10\n\nW10 done\n\nI stopped following up on my own after 10 follow-ups in a row. Send a message if I should go on.",
    ]);
  });

  it("per-session #sendLock allows main chat send concurrently with another session interrupt", async () => {
    const s = await setupBot("per-session-lock");
    const chat2 = await s.hub.createSession({
      id: "sess_psl_2",
      botId: s.botId,
      title: "Other chat",
    });
    await s.stub.ensureSession(s.botId, chat2.id, chat2.title);
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "psl_hold_1" },
      { kind: "text", text: "Chat 2 fast reply!" },
      { kind: "text", text: "Chat 1 interrupted reply!" },
    ]);

    const r1 = await sendChat(s, "Hold chat 1", s.sessionId);
    expect(r1.accepted).toBe(true);
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    // Fire interrupt on chat 1 and normal send on chat 2 concurrently.
    const [intRes, chat2Res] = await Promise.all([
      sendChat(s, "Interrupt chat 1", s.sessionId, "interrupt"),
      sendChat(s, "Quick message on chat 2", chat2.id),
    ]);
    expect(intRes.accepted).toBe(true);
    expect(chat2Res.accepted).toBe(true);
    if (!intRes.accepted || intRes.queued || !chat2Res.accepted || chat2Res.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return (
        events.some((e) => e.type === "run.finished" && e.runId === intRes.run.id) &&
        events.some((e) => e.type === "run.finished" && e.runId === chat2Res.run.id)
      );
    });
  });
});

describe("Flat local-agent priority and limit fallback rules", () => {
  const candidates: LocalAgentCandidate[] = [
    { agentId: "codex", machineId: "m1", ready: "yes", status: "unknown", lastUsedAtInFolder: 100 },
    { agentId: "claude", machineId: "m1", ready: "yes", status: "unknown", lastUsedAtInFolder: 200 },
    { agentId: "opencode", machineId: "m1", ready: "yes", status: "low", lastUsedAtInFolder: 300 },
    { agentId: "pi", machineId: "m1", ready: "yes", status: "ok", lastUsedAtInFolder: 50 },
    { agentId: "antigravity", machineId: "m1", ready: "yes", status: "exhausted", lastUsedAtInFolder: 999 },
  ];

  it("ranks ok > unknown > low, drops exhausted, tie-breaks by lastUsedAtInFolder with flat priority", () => {
    const ranked = rankLocalAgentCandidates(candidates);
    expect(ranked.map((c) => c.agentId)).toEqual(["pi", "claude", "codex", "opencode"]);
  });

  it("respects owner preferredOrder when configured and allows Claude in auto mode", () => {
    const ranked = rankLocalAgentCandidates(candidates, {
      preferredOrder: ["codex", "claude"],
    });
    // `ok` (pi) still beats `unknown`; between two `unknown` candidates, owner order wins.
    expect(ranked.map((c) => c.agentId)).toEqual(["pi", "codex", "claude", "opencode"]);

    const claudeOnly: LocalAgentCandidate[] = [
      { agentId: "claude", machineId: "m1", ready: "yes", status: "ok" },
    ];
    expect(
      selectWorkExecutor({
        requestedExecutor: "auto",
        executorLocked: false,
        candidates: claudeOnly,
      }),
    ).toEqual({ executor: "claude", machineId: "m1" });
  });

  it("auto-switches on limit to next agent on same computer and never swaps when executor_locked", () => {
    const switched = selectLimitFallback({
      failedAgent: "pi",
      machineId: "m1",
      executorLocked: false,
      candidates,
      triedAgents: new Set(),
    });
    expect(switched.executor).toBe("claude");
    expect(switched.machineId).toBe("m1");
    expect(switched.switchedFrom).toBe("pi");
    expect(switched.note).toMatch(/switching to claude/i);

    // Locked executor NEVER silently swaps.
    const locked = selectLimitFallback({
      failedAgent: "codex",
      machineId: "m1",
      executorLocked: true,
      candidates,
      triedAgents: new Set(),
    });
    expect(locked.executor).toBe("needs_you");

    // When no local agents remain on the same computer, falls back to cloud_pi.
    const toCloud = selectLimitFallback({
      failedAgent: "opencode",
      machineId: "m1",
      executorLocked: false,
      candidates,
      triedAgents: new Set(["pi", "claude", "codex"]),
    });
    expect(toCloud.executor).toBe("cloud_pi");
  });

  it("derives agentGrok capability, maps agent_grok, and routes/falls back with grok", () => {
    const caps = deriveMachineCapabilities([
      {
        def: { name: "agent_grok", inputSchema: { type: "object" } },
        kind: "agent",
        readonly: false,
      },
    ]);
    expect(caps.agentGrok).toBe(true);
    expect(caps.agentCodex).toBe(false);
    expect(localAgentFromWireTool("agent_grok")).toBe("grok");

    const grokAndCodex: LocalAgentCandidate[] = [
      { agentId: "codex", machineId: "m1", ready: "yes", status: "exhausted" },
      { agentId: "grok", machineId: "m1", ready: "yes", status: "ok" },
    ];
    expect(
      selectWorkExecutor({
        requestedExecutor: "auto",
        executorLocked: false,
        candidates: grokAndCodex,
      }),
    ).toEqual({ executor: "grok", machineId: "m1" });

    // Same-machine limit fallback selects grok when codex hits its limit.
    const fallbackToGrok = selectLimitFallback({
      failedAgent: "codex",
      machineId: "m1",
      executorLocked: false,
      candidates: grokAndCodex,
      triedAgents: new Set(),
    });
    expect(fallbackToGrok).toMatchObject({
      executor: "grok",
      machineId: "m1",
      switchedFrom: "codex",
    });

    // Locked grok never silently swaps when grok hits its limit or is unavailable.
    const lockedGrok = selectLimitFallback({
      failedAgent: "grok",
      machineId: "m1",
      executorLocked: true,
      candidates: [
        { agentId: "grok", machineId: "m1", ready: "yes", status: "exhausted" },
        { agentId: "codex", machineId: "m1", ready: "yes", status: "ok" },
      ],
      triedAgents: new Set(),
    });
    expect(lockedGrok.executor).toBe("needs_you");

    expect(
      selectWorkExecutor({
        requestedExecutor: "grok",
        executorLocked: true,
        candidates: [
          { agentId: "grok", machineId: "m1", ready: "signed_out", status: "unknown" },
          { agentId: "codex", machineId: "m1", ready: "yes", status: "ok" },
        ],
      }),
    ).toEqual({
      executor: "needs_you",
      machineId: null,
      note: expect.stringMatching(/grok/i),
    });
  });
});
