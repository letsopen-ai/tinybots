import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type {
  ApiEvent,
  ApiHistory,
  ApiInterruptQueueResult,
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
  interruptQueuedMessages(
    botId: string,
    sessionId: string,
    sessionTitle: string,
  ): Promise<ApiInterruptQueueResult>;
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
  getHistory(botId: string, session: unknown): Promise<ApiHistory>;
  getDebugState(botId: string): Promise<{
    parkedTools: Array<{ runId: string; callId?: string; toolName?: string }>;
    activeRun: unknown;
    activeRuns: ApiRun[];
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

  it("interrupt-all during a budget-limited run starts the batch with a fresh budget", async () => {
    const s = await setup("interrupt-budget", true);
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setWorkLimitsForTests({ mainChatMaxActiveMs: 20 });
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "held_interrupt" },
      { kind: "text", text: "Batch answer." },
    ]);
    const first = await send(s, "First task");
    if (!first.accepted || first.queued) throw new Error("expected a run");
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);
    const one = await send(s, "Queued one", { mode: "queue", clientId: "q_one" });
    const two = await send(s, "Queued two", { mode: "queue", clientId: "q_two" });
    expect(one.accepted && one.queued).toBe(true);
    expect(two.accepted && two.queued).toBe(true);

    const flushed = await s.stub.interruptQueuedMessages(s.botId, s.sessionId, "Chat");
    if (!flushed.accepted) throw new Error("expected interrupt-all to be accepted");
    expect(flushed.messages.map((message) => message.text)).toEqual(["Queued one", "Queued two"]);

    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" && event.runId === flushed.run.id && event.status === "done",
      ),
    );
    const chat = await history(s);
    expect(chat.queuedMessages).toEqual([]);
    expect(chat.messages.map((message) => message.text)).toEqual([
      "First task",
      "Queued one",
      "Queued two",
      "Batch answer.",
    ]);
    expect(chat.messages[0]?.outcome).toEqual({
      status: "interrupted",
      text: "Interrupted by you.",
      by: "user",
    });
    expect(chat.messages[1]?.outcome).toBeUndefined();
    expect(chat.messages[2]?.outcome).toBeUndefined();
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
    expect(finalHistory.messages[0]?.outcome).toEqual({
      status: "interrupted",
      text: "Interrupted by you.",
      by: "user",
    });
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

  it("interrupt-all dispatches every queued message together in FIFO order, once, and a second click is a no-op", async () => {
    const s = await setup("interrupt-all");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_ia_1" },
      { kind: "toolCall", name: "current_time", args: {}, id: "call_ia_2" },
      { kind: "text", text: "Handled all three." },
    ]);

    const first = await send(s, "Start long task");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some((tool) => tool.runId === first.run.id),
    );

    const q1 = await send(s, "First follow-up", { mode: "queue", clientId: "q_all_1" });
    const q2 = await send(s, "Second follow-up", { mode: "queue", clientId: "q_all_2" });
    const q3 = await send(s, "Third follow-up", { mode: "queue", clientId: "q_all_3" });
    expect(q1.accepted && q1.queued).toBe(true);
    expect(q2.accepted && q2.queued).toBe(true);
    expect(q3.accepted && q3.queued).toBe(true);
    expect((await history(s)).queuedMessages?.map((item) => item.text)).toEqual([
      "First follow-up",
      "Second follow-up",
      "Third follow-up",
    ]);

    // The hold stays on, so the replacement run parks on its own tool call.
    const batch = await s.stub.interruptQueuedMessages(s.botId, s.sessionId, "Chat");
    expect(batch.accepted).toBe(true);
    if (!batch.accepted) return;
    expect(batch.messages.map((message) => message.id)).toEqual(["q_all_1", "q_all_2", "q_all_3"]);
    expect(batch.messages.map((message) => message.text)).toEqual([
      "First follow-up",
      "Second follow-up",
      "Third follow-up",
    ]);
    expect(batch.messages.every((message) => message.runId === batch.run.id)).toBe(true);
    expect(batch.run.id).not.toBe(first.run.id);

    const afterDispatch = await history(s);
    expect(afterDispatch.queuedMessages).toEqual([]);
    expect(
      afterDispatch.messages.filter((message) => message.role === "user").map((message) => message.text),
    ).toEqual(["Start long task", "First follow-up", "Second follow-up", "Third follow-up"]);

    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some((tool) => tool.runId === batch.run.id),
    );
    // A second click while the new run is active must not stop it or send anything.
    const again = await s.stub.interruptQueuedMessages(s.botId, s.sessionId, "Chat");
    expect(again.accepted).toBe(false);
    if (!again.accepted) expect(again.blocked.reason).toBe("invalid_request");
    const during = await s.stub.getDebugState(s.botId);
    expect(during.activeRuns.map((run: ApiRun) => run.id)).toEqual([batch.run.id]);
    expect((await events(s)).filter((event) => event.type === "run.started")).toHaveLength(2);

    await s.stub.releaseHeldTool(batch.run.id);
    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === batch.run.id &&
          event.status === "done",
      ),
    );

    const finalHistory = await history(s);
    expect(finalHistory.queuedMessages).toEqual([]);
    expect(finalHistory.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "Start long task"],
      ["user", "First follow-up"],
      ["user", "Second follow-up"],
      ["user", "Third follow-up"],
      ["assistant", "Handled all three."],
    ]);
    expect(finalHistory.messages[0]?.outcome).toEqual({
      status: "interrupted",
      text: "Interrupted by you.",
      by: "user",
    });
    const allEvents = await events(s);
    expect(
      allEvents.some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === first.run.id &&
          event.status === "stopped",
      ),
    ).toBe(true);
    expect(allEvents.filter((event) => event.type === "run.started")).toHaveLength(2);

    // The model actually received all three messages, once each, in FIFO order.
    const transcript = await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      const piId = (bot as unknown as { ctx: DurableObjectState }).ctx.storage.sql
        .exec<{ pi_id: string }>("SELECT pi_id FROM bot_sessions WHERE hub_id = ?", s.sessionId)
        .toArray()[0]!.pi_id;
      const entries = await bot.pi.session(piId).messages();
      const userTexts: string[] = [];
      for (const entry of entries) {
        for (const message of entry.model ?? []) {
          if (message.role !== "user") continue;
          const content = message.content;
          userTexts.push(
            typeof content === "string"
              ? content
              : content
                  .filter((block): block is { type: "text"; text: string } => block.type === "text")
                  .map((block) => block.text)
                  .join(""),
          );
        }
      }
      return userTexts;
    });
    const batchPrompts = transcript.filter((value) => value.includes("First follow-up"));
    expect(batchPrompts).toHaveLength(1);
    const prompt = batchPrompts[0]!;
    expect(prompt).toContain("First follow-up\n\nSecond follow-up\n\nThird follow-up");
    expect(prompt.indexOf("First follow-up")).toBeLessThan(prompt.indexOf("Second follow-up"));
    expect(prompt.indexOf("Second follow-up")).toBeLessThan(prompt.indexOf("Third follow-up"));
    const joined = transcript.join("\n");
    for (const value of ["First follow-up", "Second follow-up", "Third follow-up"]) {
      expect(joined.split(value).length - 1).toBe(1);
    }
  });

  it("interrupt-all sends a paused queue in FIFO order when no run is active", async () => {
    const s = await setup("interrupt-paused");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_p_1" },
      { kind: "text", text: "Paused queue sent." },
    ]);

    const first = await send(s, "Run then stop");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some((tool) => tool.runId === first.run.id),
    );
    await send(s, "Paused one", { mode: "queue", clientId: "q_paused_1" });
    await send(s, "Paused two", { mode: "queue", clientId: "q_paused_2" });
    await s.stub.stop(s.botId, s.sessionId);
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).activeRuns.every((run: ApiRun) => run.id !== first.run.id),
    );
    expect((await history(s)).queuedMessages?.map((item) => item.text)).toEqual([
      "Paused one",
      "Paused two",
    ]);

    const batch = await s.stub.interruptQueuedMessages(s.botId, s.sessionId, "Chat");
    expect(batch.accepted).toBe(true);
    if (!batch.accepted) return;
    expect(batch.messages.map((message) => message.text)).toEqual(["Paused one", "Paused two"]);
    expect(batch.run.id).not.toBe(first.run.id);

    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === batch.run.id &&
          event.status === "done",
      ),
    );
    const finalHistory = await history(s);
    expect(finalHistory.queuedMessages).toEqual([]);
    expect(finalHistory.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "Run then stop"],
      ["user", "Paused one"],
      ["user", "Paused two"],
      ["assistant", "Paused queue sent."],
    ]);
  });

  it("keeps dispatched messages intact when Clear or Remove lands after the flush took the queue", async () => {
    const s = await setup("interrupt-race");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_race_1" },
      { kind: "text", text: "Race done." },
    ]);
    const first = await send(s, "Race start");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some((tool) => tool.runId === first.run.id),
    );
    const q1 = await send(s, "Race one", { mode: "queue", clientId: "q_race_1" });
    const q2 = await send(s, "Race two", { mode: "queue", clientId: "q_race_2" });
    expect(q1.accepted && q1.queued).toBe(true);
    expect(q2.accepted && q2.queued).toBe(true);

    const flushPromise = s.stub.interruptQueuedMessages(s.botId, s.sessionId, "Chat");
    await waitUntil(async () => (await history(s)).queuedMessages?.length === 0);
    const [cleared, removed, flush] = await Promise.all([
      s.stub.clearQueuedMessages(s.botId, s.sessionId),
      s.stub.removeQueuedMessage(s.botId, s.sessionId, "q_race_2"),
      flushPromise,
    ]);
    expect(flush.accepted).toBe(true);
    if (!flush.accepted) return;
    expect(flush.messages.map((message) => message.text)).toEqual(["Race one", "Race two"]);
    expect(cleared).toEqual({ cleared: 0, queuedMessages: [] });
    expect(removed).toEqual({ removed: false, queuedMessages: [] });

    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === flush.run.id &&
          event.status === "done",
      ),
    );
    const finalHistory = await history(s);
    expect(finalHistory.queuedMessages).toEqual([]);
    expect(finalHistory.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "Race start"],
      ["user", "Race one"],
      ["user", "Race two"],
      ["assistant", "Race done."],
    ]);
  });

  it("exposes POST /queue/interrupt for the whole queue and refuses when it is empty", async () => {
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
        body: JSON.stringify({ title: "Interrupt all API" }),
      }),
    );
    const sessionId = createdSession.session.id;
    const stub = env.BOT.get(env.BOT.idFromName(botId)) as unknown as BotRpc;
    await runInDurableObject(stub as never, async (bot: BotDO) => {
      await bot.configureTestModel({
        turns: [
          { kind: "toolCall", name: "current_time", args: {}, id: "call_http_all_1" },
          { kind: "text", text: "All queued items answered." },
        ],
        holdTool: true,
      });
    });

    const first = await api(`/api/bots/${botId}/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "Initial task" }),
    });
    expect(first.status).toBe(202);
    await waitUntil(async () => (await stub.getDebugState(botId)).parkedTools.length === 1);
    for (const text of ["Queued A", "Queued B"]) {
      const queued = await api(`/api/bots/${botId}/sessions/${sessionId}/messages`, {
        method: "POST",
        body: JSON.stringify({ text, mode: "queue" }),
      });
      expect(queued.status).toBe(202);
    }

    await stub.setHoldTool(null, false);
    const flushRes = await api(`/api/bots/${botId}/sessions/${sessionId}/queue/interrupt`, {
      method: "POST",
    });
    expect(flushRes.status).toBe(202);
    const flushBody = await json<ApiInterruptQueueResult>(flushRes);
    expect(flushBody.accepted).toBe(true);
    if (!flushBody.accepted) return;
    expect(flushBody.messages.map((message) => message.text)).toEqual(["Queued A", "Queued B"]);

    // Nothing left: a second call is refused and starts no run.
    const emptyRes = await api(`/api/bots/${botId}/sessions/${sessionId}/queue/interrupt`, {
      method: "POST",
    });
    expect(emptyRes.status).toBe(400);
    const emptyBody = await json<ApiSendResult>(emptyRes);
    expect(emptyBody.accepted).toBe(false);

    await waitUntil(async () =>
      (await stub.listEvents(botId, 0)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === flushBody.run.id &&
          event.status === "done",
      ),
    );
    const historyBody = await json<ApiHistory>(
      await api(`/api/bots/${botId}/sessions/${sessionId}/messages`),
    );
    expect(historyBody.queuedMessages).toEqual([]);
    expect(historyBody.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "Initial task"],
      ["user", "Queued A"],
      ["user", "Queued B"],
      ["assistant", "All queued items answered."],
    ]);
  });

  it("refused interrupt-all leaves the active run and queue intact", async () => {
    const s = await setup("interrupt-refused");
    try {
      await runInDurableObject(s.stub as never, async (bot: BotDO) => {
        await bot.setHoldTool(null, true);
      });
      await s.stub.scriptTurns([
        { kind: "toolCall", name: "current_time", args: {}, id: "call_refused_1" },
        { kind: "text", text: "A done." },
      ]);

      const first = await send(s, "Run A");
      expect(first.accepted && !first.queued).toBe(true);
      if (!first.accepted || first.queued) return;
      await waitUntil(async () =>
        (await s.stub.getDebugState(s.botId)).parkedTools.some(
          (tool) => tool.runId === first.run.id,
        ),
      );

      const q1 = await send(s, "Queued one", { mode: "queue", clientId: "q_ref_1" });
      const q2 = await send(s, "Queued two", { mode: "queue", clientId: "q_ref_2" });
      expect(q1.accepted && q1.queued).toBe(true);
      expect(q2.accepted && q2.queued).toBe(true);

      const dayUtc = new Date().toISOString().slice(0, 10);
      await s.hub.recordUsage({
        dayUtc,
        botId: s.botId,
        connectionKind: "ai_gateway",
        modelId: "fake-model",
        inputTokens: 100_000,
      });
      await s.hub.saveUsageSettings({
        dailyLimit: { kind: "tokens", amount: 1000 },
        hardStop: true,
      });

      const refused = await s.stub.interruptQueuedMessages(s.botId, s.sessionId, "Chat");
      expect(refused.accepted).toBe(false);
      if (!refused.accepted) expect(refused.blocked.reason).toBe("daily_limit");

      const debug = await s.stub.getDebugState(s.botId);
      expect(debug.activeRuns.some((run: ApiRun) => run.id === first.run.id)).toBe(true);
      expect(debug.parkedTools.some((tool) => tool.runId === first.run.id)).toBe(true);

      const during = await history(s);
      expect(during.queuedMessages?.map((item) => item.text)).toEqual([
        "Queued one",
        "Queued two",
      ]);
      expect(during.messages[0]?.outcome?.status).not.toBe("interrupted");

      const duringEvents = await events(s);
      expect(
        duringEvents.some(
          (event) => event.type === "run.finished" && event.runId === first.run.id,
        ),
      ).toBe(false);
      expect(
        duringEvents.some(
          (event) =>
            event.type === "run.finished" &&
            event.runId === first.run.id &&
            event.status === "stopped",
        ),
      ).toBe(false);

      await s.hub.saveUsageSettings({ dailyLimit: null, hardStop: false });
      await s.stub.releaseHeldTool(first.run.id);
      await waitUntil(async () =>
        (await events(s)).some(
          (event) =>
            event.type === "run.finished" &&
            event.runId === first.run.id &&
            event.status === "done",
        ),
      );
      const done = await history(s);
      expect(
        done.messages.some((message) => message.role === "assistant" && message.text === "A done."),
      ).toBe(true);
    } finally {
      await s.hub.saveUsageSettings({ dailyLimit: null, hardStop: false });
      await s.stub.setHoldTool(null, false);
    }
  });

  it("failed flush keeps queued rows and stored history intact and can be retried", async () => {
    const s = await setup("flush-fail");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_flush_fail_1" },
    ]);

    const first = await send(s, "Start A");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some(
        (tool) => tool.runId === first.run.id,
      ),
    );

    const q1 = await send(s, "Flush one", { mode: "queue", clientId: "q_fail_1" });
    const q2 = await send(s, "Flush two", { mode: "queue", clientId: "q_fail_2" });
    expect(q1.accepted && q1.queued).toBe(true);
    expect(q2.accepted && q2.queued).toBe(true);

    await s.stub.stop(s.botId, s.sessionId);
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).activeRuns.every(
        (run: ApiRun) => run.id !== first.run.id,
      ),
    );

    const beforeHistory = await history(s);
    expect(beforeHistory.queuedMessages?.map((item) => item.text)).toEqual([
      "Flush one",
      "Flush two",
    ]);
    expect(
      beforeHistory.messages
        .filter((message) => message.role === "user")
        .map((message) => message.text),
    ).toEqual(["Start A"]);
    const beforeEvents = await events(s);
    const beforeStarted = beforeEvents.filter((event) => event.type === "run.started").length;
    const beforeMessages = beforeEvents.filter((event) => event.type === "session.message").length;

    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      const harness = bot.pi as unknown as { pi: () => Promise<unknown> };
      const originalPi = harness.pi;
      harness.pi = async () => {
        throw new Error("pi unavailable");
      };
      try {
        await expect(
          bot.interruptQueuedMessages(bot.botId, s.sessionId, "Chat"),
        ).rejects.toThrow("pi unavailable");
      } finally {
        harness.pi = originalPi;
      }
    });

    const afterFailure = await history(s);
    expect(afterFailure.queuedMessages?.map((item) => item.text)).toEqual([
      "Flush one",
      "Flush two",
    ]);
    expect(
      afterFailure.messages
        .filter((message) => message.role === "user")
        .map((message) => message.text),
    ).toEqual(["Start A"]);
    const afterFailureEvents = await events(s);
    expect(afterFailureEvents.filter((event) => event.type === "run.started")).toHaveLength(
      beforeStarted,
    );
    expect(afterFailureEvents.filter((event) => event.type === "session.message")).toHaveLength(
      beforeMessages,
    );

    await s.stub.scriptTurns([{ kind: "text", text: "Retry done." }]);
    const retried = await s.stub.interruptQueuedMessages(s.botId, s.sessionId, "Chat");
    expect(retried.accepted).toBe(true);
    if (!retried.accepted) return;
    expect(retried.messages.map((message) => message.text)).toEqual(["Flush one", "Flush two"]);
    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === retried.run.id &&
          event.status === "done",
      ),
    );

    const finalHistory = await history(s);
    expect(finalHistory.queuedMessages).toEqual([]);
    expect(
      finalHistory.messages
        .filter((message) => message.role === "user")
        .map((message) => message.text),
    ).toEqual(["Start A", "Flush one", "Flush two"]);
    expect(finalHistory.messages.filter((message) => message.text === "Flush one")).toHaveLength(1);
    expect(finalHistory.messages.filter((message) => message.text === "Flush two")).toHaveLength(1);
    expect(finalHistory.messages.at(-1)?.role).toBe("assistant");
    expect(finalHistory.messages.at(-1)?.text).toBe("Retry done.");
  });

  it("interrupt-all racing with auto-drain still batches every queued message once", async () => {
    const s = await setup("drain-race");
    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_b2_1" },
      { kind: "text", text: "Initial done." },
      { kind: "text", text: "Batch done." },
    ]);

    const first = await send(s, "Start A");
    expect(first.accepted && !first.queued).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some(
        (tool) => tool.runId === first.run.id,
      ),
    );

    const q1 = await send(s, "First queued", { mode: "queue", clientId: "q_b2_1" });
    const q2 = await send(s, "Second queued", { mode: "queue", clientId: "q_b2_2" });
    expect(q1.accepted && q1.queued).toBe(true);
    expect(q2.accepted && q2.queued).toBe(true);

    await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      bot.pauseQueueDrainForTests();
    });
    await s.stub.releaseHeldTool(first.run.id);
    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === first.run.id &&
          event.status === "done",
      ),
    );

    const batch = await runInDurableObject(s.stub as never, async (bot: BotDO) => {
      const deadline = Date.now() + 8000;
      while (!bot.queueDrainPausedForTests()) {
        if (Date.now() > deadline) throw new Error("queue drain did not pause");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const pending = bot.interruptQueuedMessages(bot.botId, s.sessionId, "Chat");
      bot.resumeQueueDrainForTests();
      return await pending;
    });
    expect(batch.accepted).toBe(true);
    if (!batch.accepted) return;
    expect(batch.messages.map((message) => message.text)).toEqual([
      "First queued",
      "Second queued",
    ]);
    expect(batch.run.id).not.toBe(first.run.id);

    await waitUntil(async () =>
      (await events(s)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === batch.run.id &&
          event.status === "done",
      ),
    );

    const finalHistory = await history(s);
    expect(finalHistory.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "Start A"],
      ["assistant", "Initial done."],
      ["user", "First queued"],
      ["user", "Second queued"],
      ["assistant", "Batch done."],
    ]);
    const queuedMessages = finalHistory.messages.filter(
      (message) => message.text === "First queued" || message.text === "Second queued",
    );
    expect(queuedMessages).toHaveLength(2);
    expect(queuedMessages.map((message) => message.text)).toEqual(["First queued", "Second queued"]);
    expect(queuedMessages.every((message) => message.outcome === undefined)).toBe(true);
    expect(finalHistory.messages[0]?.outcome).toBeUndefined();

    const allEvents = await events(s);
    expect(
      allEvents.some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === first.run.id &&
          event.status === "stopped",
      ),
    ).toBe(false);
    expect(
      allEvents.some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === first.run.id &&
          event.status === "done",
      ),
    ).toBe(true);
    expect(allEvents.filter((event) => event.type === "run.started")).toHaveLength(2);
  });
});
