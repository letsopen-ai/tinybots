import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { ApiEvent, ApiHistory, ApiSendResult } from "@tinybots/protocol";
import type { BotDO } from "../src/bot-do";
import { hubStub } from "./helpers";

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  sendMessage(input: {
    botId: string;
    sessionId: string;
    sessionTitle: string;
    text: string;
  }): Promise<ApiSendResult>;
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
  getHistory(botId: string, session: unknown): Promise<ApiHistory>;
  getDebugState(botId: string): Promise<{ parkedTools: unknown[] }>;
  stop(botId: string, sessionId: string): Promise<{ stopped: boolean; runId?: string }>;
  stopAndWait(botId: string, sessionId: string, cause?: "user" | "unexpected"): Promise<boolean>;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

async function setupHeld(name: string) {
  const hub = hubStub("hub");
  const botId = `bot_${name}`;
  const sessionId = `sess_${name}`;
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
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
  });
  await hub.createSession({ id: sessionId, botId, title: "Chat" });
  const stub = env.BOT.get(env.BOT.idFromName(botId)) as unknown as BotRpc;
  await runInDurableObject(stub as never, async (bot: BotDO) => {
    await bot.configureTestModel({ turns: [] });
    await bot.ensureSession(botId, sessionId, "Chat");
    await bot.setHoldTool(null, true);
  });
  await stub.scriptTurns([
    { kind: "toolCall", name: "current_time", args: {}, id: `call_${name}` },
    { kind: "text", text: "This answer must not appear." },
  ]);
  const sent = await stub.sendMessage({
    botId,
    sessionId,
    sessionTitle: "Chat",
    text: "Long task",
  });
  expect(sent.accepted).toBe(true);
  if (!sent.accepted) throw new Error("expected an accepted send");
  await waitUntil(async () => (await stub.getDebugState(botId)).parkedTools.length > 0);
  const history = async () =>
    stub.getHistory(botId, await hub.getSession(sessionId)) as Promise<ApiHistory>;
  const finished = async () =>
    (await stub.listEvents(botId, 0)).filter(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" && event.runId === sent.run.id,
    );
  const stopCause = () =>
    runInDurableObject(stub as never, async (_bot: BotDO, state) => {
      const rows = state.storage.sql
        .exec<{ stop_cause: string | null }>("SELECT stop_cause FROM bot_runs WHERE id = ?", sent.run.id)
        .toArray();
      return rows[0]?.stop_cause ?? null;
    });
  return { hub, botId, sessionId, stub, runId: sent.run.id, history, finished, stopCause };
}

describe("run stop outcomes", () => {
  it("records an owner Stop as a user interrupt, live and after reload", async () => {
    const s = await setupHeld("stop_user");
    const outcome = { status: "interrupted", text: "Interrupted by you.", by: "user" } as const;

    expect(await s.stub.stop(s.botId, s.sessionId)).toMatchObject({ stopped: true, runId: s.runId });
    await waitUntil(async () => (await s.finished()).length === 1);
    const [finish] = await s.finished();
    expect(finish).toMatchObject({
      status: "stopped",
      text: "Interrupted by you.",
      outcome,
    });

    const stored = await s.history();
    expect(stored.messages.map((message) => message.role)).toEqual(["user"]);
    expect(stored.messages[0]?.outcome).toEqual(outcome);
    expect(await s.stopCause()).toBe("user");

    // The persisted outcome survives an object restart (page reload / new DO).
    await evictDurableObject(s.stub as never);
    const reloaded = await s.history();
    expect(reloaded.messages[0]?.outcome).toEqual(outcome);
  });

  it("keeps a distinct stopped outcome and text for a non-user (unexpected) stop", async () => {
    const s = await setupHeld("stop_unexpected");
    const outcome = { status: "stopped", text: "Stopped before an answer." } as const;

    // With no owner cause, stopAndWait is the system/maintenance abort path
    // (retention sweep, cleanup), not the owner's Stop button.
    expect(await s.stub.stopAndWait(s.botId, s.sessionId)).toBe(true);
    await waitUntil(async () => (await s.finished()).length === 1);
    const [finish] = await s.finished();
    expect(finish).toMatchObject({
      status: "stopped",
      text: "Stopped before an answer.",
      outcome,
    });
    expect(finish && "outcome" in finish ? finish.outcome : null).not.toHaveProperty("by");

    const stored = await s.history();
    expect(stored.messages[0]?.outcome).toEqual(outcome);
    expect(stored.messages[0]?.outcome).not.toHaveProperty("by");
    expect(await s.stopCause()).toBe("unexpected");

    await evictDurableObject(s.stub as never);
    const reloaded = await s.history();
    expect(reloaded.messages[0]?.outcome).toEqual(outcome);
  });

  it("treats an owner archive/delete stopAndWait as a user interrupt", async () => {
    const s = await setupHeld("stop_archive");
    expect(await s.stub.stopAndWait(s.botId, s.sessionId, "user")).toBe(true);
    await waitUntil(async () => (await s.finished()).length === 1);
    const [finish] = await s.finished();
    expect(finish).toMatchObject({
      status: "stopped",
      text: "Interrupted by you.",
      outcome: { status: "interrupted", text: "Interrupted by you.", by: "user" },
    });
    expect((await s.history()).messages[0]?.outcome).toEqual({
      status: "interrupted",
      text: "Interrupted by you.",
      by: "user",
    });
    expect(await s.stopCause()).toBe("user");
  });
});
