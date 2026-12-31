import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type {
  ApiEvent,
  ApiHistory,
  ApiQueuedMessage,
  ApiRun,
  ApiSendMessageResult,
  ApiSendMode,
  ApiSendResult,
} from "@tinybots/protocol";
import { handleApi } from "../src/api/index";
import type { BotDO } from "../src/bot-do";
import { addActiveMachine, hubStub } from "./helpers";

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  releaseHeldTool(runId: string): Promise<void>;
  sendMessage(input: {
    botId: string;
    sessionId: string;
    sessionTitle: string;
    text: string;
    clientId?: string;
    timeZone?: string;
    mode?: ApiSendMode;
  }): Promise<ApiSendMessageResult>;
  removeQueuedMessage(
    botId: string,
    sessionId: string,
    id: string,
  ): Promise<{ removed: boolean; queuedMessages: ApiQueuedMessage[] }>;
  clearQueuedMessages(
    botId: string,
    sessionId: string,
  ): Promise<{ cleared: number; queuedMessages: ApiQueuedMessage[] }>;
  dispatchQueuedMessage(
    botId: string,
    sessionId: string,
    sessionTitle: string,
    id: string,
  ): Promise<ApiSendResult>;
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
  getHistory(botId: string, session: unknown): Promise<ApiHistory>;
  getDebugState(botId: string): Promise<{
    parkedTools: unknown[];
    activeRun: unknown;
    activeRuns: unknown[];
  }>;
  getActiveRuns(botId: string): Promise<ApiRun[]>;
  stop(botId: string, sessionId: string): Promise<{ stopped: boolean; runId?: string }>;
  pause(botId: string, sessionId: string): Promise<{ paused: boolean; runId?: string }>;
  resume(botId: string, sessionId: string): Promise<{ resumed: boolean; runId?: string }>;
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

async function setup(name: string, workEnabled = false): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = `bot_qi_${name}`;
  const sessionId = `sess_qi_${name}`;
  await hub.upsertModelConnection({
    id: "ai_gateway",
    kind: "ai_gateway",
    label: "Cloudflare AI Gateway",
    configJson: JSON.stringify({ gatewayId: "test-gateway", modelId: "fake-model" }),
    status: "ready",
  });
  await hub.createBot({
    id: botId,
    name: "Sunny",
    workEnabled,
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
  });
  await hub.createSession({ id: sessionId, botId, title: "Chat" });
  const stub = env.BOT.get(env.BOT.idFromName(botId)) as unknown as BotRpc;
  await runInDurableObject(stub as never, async (bot: BotDO) => {
    await bot.configureTestModel({ turns: [] });
    await bot.ensureSession(botId, sessionId, "Chat");
  });
  return { hub, botId, sessionId, stub };
}

async function events(s: Setup): Promise<ApiEvent[]> {
  return s.stub.listEvents(s.botId, 0);
}

async function history(s: Setup, sessionId = s.sessionId): Promise<ApiHistory> {
  return s.stub.getHistory(s.botId, (await s.hub.getSession(sessionId))!);
}

async function send(
  s: Setup,
  text: string,
  options: { sessionId?: string; mode?: ApiSendMode; clientId?: string } = {},
): Promise<ApiSendMessageResult> {
  return s.stub.sendMessage({
    botId: s.botId,
    sessionId: options.sessionId ?? s.sessionId,
    sessionTitle: "Chat",
    text,
    ...(options.mode ? { mode: options.mode } : {}),
    ...(options.clientId ? { clientId: options.clientId } : {}),
  });
}

describe("BotDO interrupt & queue modes", () => {
  it("recovers an exhausted admitted call and drains a new owner turn after wrap-up", async () => {
    const s = await setup("budget-restart", true);
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setWorkLimitsForTests({ mainChatMaxActiveMs: 20 });
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "held" },
      { kind: "toolCall", name: "current_time", args: {}, id: "final_check" },
      { kind: "text", text: "Second answer." },
    ]);
    const first = await send(s, "First task");
    if (!first.accepted || first.queued) throw new Error("expected a run");
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);
    const second = await send(s, "Second task", { mode: "queue", clientId: "second" });
    expect(second.accepted && second.queued).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    await evictDurableObject(s.stub as never);
    expect((await history(s)).activeRun?.id).toBe(first.run.id);
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setWorkLimitsForTests({ mainChatMaxActiveMs: null });
    });
    await s.stub.releaseHeldTool(first.run.id);
    await waitUntil(async () => (await events(s)).filter(
      event => event.type === "run.finished" && event.status === "done",
    ).length === 2);
    const chat = await history(s);
    expect(chat.queuedMessages).toEqual([]);
    expect(chat.messages.map(message => message.text)).toEqual(["First task", "Second task", "Second answer."]);
    expect(chat.messages[0]?.outcome?.status).toBe("notice");
    expect(chat.messages[1]?.outcome).toBeUndefined();
  });

  it("does not spend main-chat active budget during a manual pause", async () => {
    const s = await setup("budget-pause", true);
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setWorkLimitsForTests({ mainChatMaxActiveMs: 400 });
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "held_pause" },
      { kind: "text", text: "Done after pause." },
    ]);
    const first = await send(s, "Pause task");
    if (!first.accepted || first.queued) throw new Error("expected a run");
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);
    expect((await s.stub.pause(s.botId, s.sessionId)).paused).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await events(s)).some((event) => event.type === "run.finished")).toBe(false);
    expect((await s.stub.resume(s.botId, s.sessionId)).resumed).toBe(true);
    await s.stub.releaseHeldTool(first.run.id);
    await waitUntil(async () => (await events(s)).some(
      (event) => event.type === "run.finished" && event.runId === first.run.id,
    ));
    const chat = await history(s);
    expect(chat.messages[0]?.outcome).toBeUndefined();
    expect(chat.messages.at(-1)?.text).toBe("Done after pause.");
  });

  it("queues messages in FIFO order, persists across DO restart, and auto-drains on normal completion", async () => {
    const s = await setup("fifo-restart");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_q_1" },
      { kind: "text", text: "Answer 1." },
      { kind: "text", text: "Answer 2." },
      { kind: "text", text: "Answer 3." },
    ]);

    const first = await send(s, "First task");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;

    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    // Omitted mode still preserves bot_busy.
    const legacy = await send(s, "Legacy busy");
    expect(legacy.accepted).toBe(false);
    if (!legacy.accepted) expect(legacy.blocked.reason).toBe("bot_busy");

    // Queue two follow-up messages while busy.
    const q1 = await send(s, "Second task", { mode: "queue", clientId: "q_client_1" });
    const q2 = await send(s, "Third task", { mode: "queue", clientId: "q_client_2" });
    expect(q1.accepted && q1.queued).toBe(true);
    expect(q2.accepted && q2.queued).toBe(true);

    // Idempotent retry of queued clientId returns the same queued message without duplicating.
    const q1Retry = await send(s, "Second task", { mode: "queue", clientId: "q_client_1" });
    expect(q1Retry.accepted && q1Retry.queued).toBe(true);

    const beforeRestart = await history(s);
    expect(beforeRestart.queuedMessages?.map((item) => item.text)).toEqual([
      "Second task",
      "Third task",
    ]);

    // Evict DO and verify queued messages persist across restart.
    await evictDurableObject(s.stub as never);
    const afterRestart = await history(s);
    expect(afterRestart.queuedMessages?.map((item) => item.text)).toEqual([
      "Second task",
      "Third task",
    ]);

    // Release the held tool so run 1 finishes normally -> Q1 then Q2 auto-drain in FIFO order!
    await s.stub.releaseHeldTool(first.run.id);

    await waitUntil(
      async () =>
        (await events(s)).filter(
          (event) => event.type === "run.finished" && event.status === "done",
        ).length === 3,
      10_000,
    );

    const finalHistory = await history(s);
    expect(finalHistory.queuedMessages).toEqual([]);
    expect(finalHistory.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "First task"],
      ["assistant", "Answer 1."],
      ["user", "Second task"],
      ["assistant", "Answer 2."],
      ["user", "Third task"],
      ["assistant", "Answer 3."],
    ]);
    // Idempotent retry after dispatch returns the dispatched user message + run.
    const q1After = await send(s, "Second task", { mode: "queue", clientId: "q_client_1" });
    expect(q1After.accepted && !q1After.queued && q1After.message.id === "q_client_1").toBe(true);
  });

  it("interrupts an active run cleanly and immediately starts the new message", async () => {
    const s = await setup("interrupt");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_int_1" },
      { kind: "text", text: "Immediate reply after interrupt." },
    ]);

    const first = await send(s, "Long task");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    // Clear hold_tool before interrupting so the new run finishes immediately.
    await s.stub.setHoldTool(null, false);
    const interrupted = await send(s, "Stop that and do this", { mode: "interrupt" });
    expect(interrupted.accepted && !interrupted.queued).toBe(true);
    if (!interrupted.accepted || interrupted.queued) return;
    expect(interrupted.run.id).not.toBe(first.run.id);

    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === interrupted.run.id &&
          event.status === "done",
      ),
    );

    const allEvents = await events(s);
    expect(
      allEvents.some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === first.run.id &&
          event.status === "stopped",
      ),
    ).toBe(true);

    const finalHistory = await history(s);
    expect(finalHistory.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Long task"],
      ["user", "Stop that and do this"],
      ["assistant", "Immediate reply after interrupt."],
    ]);
    expect(finalHistory.messages[0]?.outcome?.status).toBe("stopped");
  });

  it("handles two rapid interrupts without dropping messages or failing with bot_busy", async () => {
    const s = await setup("rapid-interrupts");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_ri_1" },
      { kind: "text", text: "Second reply if not interrupted." },
      { kind: "text", text: "Third wins cleanly." },
    ]);

    const r1 = await send(s, "Run 1");
    expect(r1.accepted && !r1.queued).toBe(true);
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    // Release hold_tool so neither interrupt hangs on a held tool, then fire two interrupts concurrently.
    await s.stub.setHoldTool(null, false);
    const [r2, r3] = await Promise.all([
      send(s, "Interrupt 1", { mode: "interrupt" }),
      send(s, "Interrupt 2", { mode: "interrupt" }),
    ]);
    expect(r2.accepted && !r2.queued).toBe(true);
    expect(r3.accepted && !r3.queued).toBe(true);
    if (!r3.accepted || r3.queued) return;

    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" && event.runId === r3.run.id && event.status === "done",
      ),
    );
    const finalHistory = await history(s);
    expect(finalHistory.messages.some((m) => m.role === "user" && m.text === "Interrupt 1")).toBe(true);
    expect(finalHistory.messages.some((m) => m.role === "user" && m.text === "Interrupt 2")).toBe(true);
    expect(finalHistory.messages.at(-1)?.role).toBe("assistant");
  });

  it("handles race where active run finishes right as interrupt arrives without dropping the new message", async () => {
    const s = await setup("race-finish-interrupt");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_race_1" },
      { kind: "text", text: "First done." },
      { kind: "text", text: "Interrupt reply." },
    ]);

    const r1 = await send(s, "Run 1");
    expect(r1.accepted && !r1.queued).toBe(true);
    if (!r1.accepted || r1.queued) return;
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    // Release run 1 and fire interrupt concurrently!
    const [, r2] = await Promise.all([
      s.stub.releaseHeldTool(r1.run.id),
      send(s, "Interrupt mid-finish", { mode: "interrupt" }),
    ]);
    expect(r2.accepted && !r2.queued).toBe(true);
    if (!r2.accepted || r2.queued) return;

    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" && event.runId === r2.run.id && event.status === "done",
      ),
    );
    const finalHistory = await history(s);
    expect(finalHistory.messages.some((m) => m.text === "Interrupt mid-finish")).toBe(true);
    expect(finalHistory.messages.at(-1)?.role).toBe("assistant");
  });

  it("cancels a pending approval cleanly when the user hits Interrupt", async () => {
    const s = await setup("approval-interrupt");
    const mac = await addActiveMachine(s.hub, {
      id: "mac_qi_approval",
      name: "work-mac",
    });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "ask_owner_first",
        args: {
          kind: "pay",
          question: "Pay $42?",
          machine: mac.name,
          target: "Pay $42",
        },
        id: "call_apr_int_1",
      },
      { kind: "text", text: "Cancelled payment, doing new task." },
    ]);

    const first = await send(s, "Pay invoice");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;

    await waitUntil(async () => {
      const approvals = await s.hub.listApprovals({ sessionId: s.sessionId, status: "pending" });
      return approvals.length === 1;
    });

    const interrupted = await send(s, "Never mind, check weather instead", { mode: "interrupt" });
    expect(interrupted.accepted && !interrupted.queued).toBe(true);
    if (!interrupted.accepted || interrupted.queued) return;

    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === interrupted.run.id &&
          event.status === "done",
      ),
    );

    const approvalsAfter = await s.hub.listApprovals({ sessionId: s.sessionId });
    expect(approvalsAfter[0]?.status).toBe("cancelled");
    expect((await history(s)).messages.at(-1)?.text).toBe("Cancelled payment, doing new task.");
  });

  it("does NOT auto-fire queued messages after explicit Stop, and lets user Send now or Remove", async () => {
    const s = await setup("stop-keeps-queue");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_stop_q_1" },
      { kind: "text", text: "Ran on Send now." },
    ]);

    const first = await send(s, "First");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    const q1 = await send(s, "Keep paused 1", { mode: "queue" });
    const q2 = await send(s, "Keep paused 2", { mode: "queue" });
    expect(q1.accepted && q1.queued).toBe(true);
    expect(q2.accepted && q2.queued).toBe(true);
    if (!q1.accepted || !q1.queued || !q2.accepted || !q2.queued) return;

    // Explicit Stop!
    await s.stub.setHoldTool(null, false);
    const stopped = await s.stub.stop(s.botId, s.sessionId);
    expect(stopped.stopped).toBe(true);
    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === first.run.id &&
          event.status === "stopped",
      ),
    );

    // Wait briefly to confirm nothing auto-fires.
    await new Promise((r) => setTimeout(r, 120));
    const afterStop = await history(s);
    expect(afterStop.activeRun).toBeNull();
    expect(afterStop.queuedMessages?.map((item) => item.text)).toEqual([
      "Keep paused 1",
      "Keep paused 2",
    ]);

    // Remove the first queued item and confirm session.queue broadcast.
    const removed = await s.stub.removeQueuedMessage(s.botId, s.sessionId, q1.queuedMessage.id);
    expect(removed.removed).toBe(true);
    expect(removed.queuedMessages.map((item) => item.text)).toEqual(["Keep paused 2"]);
    expect(
      (await events(s)).some(
        (event) =>
          event.type === "session.queue" &&
          event.sessionId === s.sessionId &&
          event.queuedMessages.length === 1 &&
          event.queuedMessages[0]?.text === "Keep paused 2",
      ),
    ).toBe(true);

    // Send now on the remaining queued item.
    const dispatched = await s.stub.dispatchQueuedMessage(
      s.botId,
      s.sessionId,
      "Chat",
      q2.queuedMessage.id,
    );
    expect(dispatched.accepted).toBe(true);
    if (!dispatched.accepted) return;
    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === dispatched.run.id &&
          event.status === "done",
      ),
    );
    const done = await history(s);
    expect(done.queuedMessages).toEqual([]);
    expect(done.messages.at(-1)?.text).toBe("Ran on Send now.");
  });

  it("keeps unrelated sessions of the same bot independent when queueing or interrupting", async () => {
    const s = await setup("parallel-sessions");
    const other = await s.hub.createSession({
      id: "sess_qi_parallel_other",
      botId: s.botId,
      title: "Other chat",
    });
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.ensureSession(s.botId, other.id, other.title);
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_ps_a" },
      { kind: "toolCall", name: "current_time", args: {}, id: "call_ps_b" },
      { kind: "text", text: "A interrupted reply." },
      { kind: "text", text: "B finished reply." },
    ]);

    const runA = await send(s, "Task A");
    const runB = await send(s, "Task B", { sessionId: other.id });
    expect(runA.accepted && !runA.queued).toBe(true);
    expect(runB.accepted && !runB.queued).toBe(true);
    if (!runA.accepted || runA.queued || !runB.accepted || runB.queued) return;

    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 2);

    // Queue in A does not appear in B.
    const qA = await send(s, "Queued in A", { mode: "queue" });
    expect(qA.accepted && qA.queued).toBe(true);
    expect((await history(s, other.id)).queuedMessages).toEqual([]);

    // Interrupting A leaves B running!
    await s.stub.setHoldTool(null, false);
    const runA2 = await send(s, "Interrupt A", { mode: "interrupt" });
    expect(runA2.accepted && !runA2.queued).toBe(true);
    if (!runA2.accepted || runA2.queued) return;

    const activeAfterInterrupt = await s.stub.getActiveRuns(s.botId);
    expect(activeAfterInterrupt.some((r) => r.id === runB.run.id)).toBe(true);

    // Release B so both complete cleanly.
    await s.stub.releaseHeldTool(runB.run.id);
    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" && event.runId === runB.run.id && event.status === "done",
      ),
    );
    await s.stub.clearQueuedMessages(s.botId, s.sessionId);
  });

  it("holds 100 queued messages, and stops earlier only when they are very long together", async () => {
    const s = await setup("queue-room");
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_room" },
      { kind: "text", text: "Done." },
    ]);
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    expect((await send(s, "Start")).accepted).toBe(true);
    const queue = (text: string) => send(s, text, { mode: "queue" });
    const long = "x".repeat(100_000);
    for (let index = 0; index < 9; index += 1) {
      expect((await queue(long)).accepted).toBe(true);
    }
    expect((await queue(`${long}x`)).accepted).toBe(false);
    for (let index = 9; index < 100; index += 1) {
      expect((await queue(`Short ${index}`)).accepted).toBe(true);
    }
    const refused = await queue("One more");
    expect(refused).toMatchObject({
      accepted: false,
      blocked: { message: expect.stringContaining("limit 100") },
    });
    await s.stub.stop(s.botId, s.sessionId);
  });

  it("exposes HTTP endpoints for queue, remove, clear, and interrupt-dispatch", async () => {
    await api("/api/model/connections/ai_gateway", {
      method: "PUT",
      body: JSON.stringify({ gatewayId: "test-gw", modelId: "fake-model" }),
    });
    const createdBot = await json<{ bot: { id: string } }>(
      await api("/api/bots", {
        method: "POST",
        body: JSON.stringify({ name: "Pip", modelConnectionId: "ai_gateway" }),
      }),
    );
    const botId = createdBot.bot.id;
    const createdSession = await json<{ session: { id: string } }>(
      await api(`/api/bots/${botId}/sessions`, {
        method: "POST",
        body: JSON.stringify({ title: "Queue API" }),
      }),
    );
    const sessionId = createdSession.session.id;

    const stub = env.BOT.get(env.BOT.idFromName(botId)) as unknown as BotRpc;
    await runInDurableObject(stub as never, async (bot: BotDO) => {
      await bot.configureTestModel({
        turns: [
          { kind: "toolCall", name: "current_time", args: {}, id: "call_http_1" },
          { kind: "text", text: "Dispatched queued item!" },
        ],
        holdTool: true,
      });
    });

    // Invalid mode returns 400.
    const badMode = await api(`/api/bots/${botId}/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "Hi", mode: "bogus" }),
    });
    expect(badMode.status).toBe(400);

    // Start first run.
    const first = await api(`/api/bots/${botId}/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "Initial task" }),
    });
    expect(first.status).toBe(202);
    await waitUntil(async () => (await stub.getDebugState(botId)).parkedTools.length === 1);

    // Queue 2 items via HTTP.
    const q1Res = await api(`/api/bots/${botId}/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "Queued 1", mode: "queue" }),
    });
    expect(q1Res.status).toBe(202);
    const q1Body = await json<ApiSendMessageResult>(q1Res);
    expect(q1Body.accepted && q1Body.queued).toBe(true);
    if (!q1Body.accepted || !q1Body.queued) return;

    const q2Res = await api(`/api/bots/${botId}/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "Queued 2", mode: "queue" }),
    });
    expect(q2Res.status).toBe(202);
    const q2Body = await json<ApiSendMessageResult>(q2Res);
    expect(q2Body.accepted && q2Body.queued).toBe(true);
    if (!q2Body.accepted || !q2Body.queued) return;

    // DELETE single queued item.
    const delRes = await api(
      `/api/bots/${botId}/sessions/${sessionId}/queue/${encodeURIComponent(q1Body.queuedMessage.id)}`,
      { method: "DELETE" },
    );
    expect(delRes.status).toBe(200);
    const delBody = await json<{ removed: boolean; queuedMessages: ApiQueuedMessage[] }>(delRes);
    expect(delBody.removed).toBe(true);
    expect(delBody.queuedMessages.map((q) => q.text)).toEqual(["Queued 2"]);

    // POST .../queue/:id/interrupt sends Q2 immediately by interrupting the active run.
    await stub.setHoldTool(null, false);
    const dispRes = await api(
      `/api/bots/${botId}/sessions/${sessionId}/queue/${encodeURIComponent(q2Body.queuedMessage.id)}/interrupt`,
      { method: "POST" },
    );
    expect(dispRes.status).toBe(202);
    const dispBody = await json<ApiSendResult>(dispRes);
    expect(dispBody.accepted).toBe(true);
    if (!dispBody.accepted) return;

    await waitUntil(async () =>
      (await stub.listEvents(botId, 0)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === dispBody.run.id &&
          event.status === "done",
      ),
    );
    const histRes = await json<ApiHistory>(
      await api(`/api/bots/${botId}/sessions/${sessionId}/messages`),
    );
    expect(histRes.queuedMessages).toEqual([]);
    expect(histRes.messages.at(-1)?.text).toBe("Dispatched queued item!");
  });

  it("prioritizes queued owner messages over request_secret auto-continue", async () => {
    const s = await setup("secret-priority");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_sec_1" },
      { kind: "text", text: "First done." },
      { kind: "text", text: "Owner queued message ran first." },
    ]);

    const first = await send(s, "Start work");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    // Enqueue an owner message while busy, AND record a saved secret note waiting to auto-continue.
    const queued = await send(s, "Owner follow-up", { mode: "queue" });
    expect(queued.accepted && queued.queued).toBe(true);

    const createdReq = await s.hub.createSecretRequest({
      botId: s.botId,
      sessionId: s.sessionId,
      runId: first.run.id,
      callId: "call_sec_req_1",
      purpose: "Connect GitHub",
      target: { kind: "template", id: "github" },
      routine: false,
    });
    expect(createdReq.ok).toBe(true);
    if (!createdReq.ok) return;

    // Insert a saved secret note directly in BotDO SQLite as applySecretResolution would.
    await runInDurableObject(s.stub as never, (_bot: BotDO, state) => {
      state.storage.sql.exec(
        `INSERT OR IGNORE INTO bot_secret_notes
           (request_id, session_id, run_id, status, note, requested_at)
         VALUES (?, ?, ?, 'saved', ?, ?)`,
        createdReq.request.id,
        s.sessionId,
        first.run.id,
        "[Secret saved for GitHub]",
        Date.now(),
      );
    });

    // Release first run -> owner's queued message runs FIRST (not a secret continuation turn!).
    await s.stub.releaseHeldTool(first.run.id);
    await waitUntil(
      async () =>
        (await events(s)).filter(
          (event) => event.type === "run.finished" && event.status === "done",
        ).length === 2,
    );

    const finalHistory = await history(s);
    expect(finalHistory.queuedMessages).toEqual([]);
    expect(finalHistory.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Start work"],
      ["assistant", "First done."],
      ["user", "Owner follow-up"],
      ["assistant", "Owner queued message ran first."],
    ]);
  });
});
