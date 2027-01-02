import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ApiAppEvent,
  ApiBot,
  ApiEvent,
  ApiHistory,
  ApiRun,
  ApiSendResult,
  ApiSession,
} from "@tinybots/protocol";
import type { Env } from "../src/env";
import type { BotDO } from "../src/bot-do";
import worker from "../src/index";
import { sha256Hex } from "../src/auth/crypto";

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  releaseHeldTool(runId: string): Promise<void>;
  setAppWatchDelayForTests(ms: number | null): void;
  setAppWatch(enabled: boolean): Promise<void>;
  failAppWatchForTests(fail: boolean): void;
  failAppWatchTimesForTests(count: number): void;
  failHubPublishForTests(count: number): void;
  hangHubPublishForTests(count: number): void;
  setHubPublishTimeoutForTests(ms: number | null): void;
  setHubRetryDelayForTests(ms: number | null): void;
  sendMessage(input: {
    botId: string;
    sessionId: string;
    sessionTitle: string;
    text: string;
  }): Promise<ApiSendResult>;
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
  getHistory(botId: string, session: unknown): Promise<ApiHistory>;
  getDebugState(botId: string): Promise<{ parkedTools: unknown[] }>;
  getActiveRuns(botId: string): Promise<ApiRun[]>;
  setSessionPresence(
    botId: string,
    sessionId: string,
    deviceId: string,
    viewing: boolean,
  ): Promise<void>;
  stop(botId: string, sessionId: string): Promise<unknown>;
}

const PUBLIC_HOST = "hub.example.test";
const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

function makeEnv(bootstrapCodeHash = "unset"): Env {
  return {
    HUB: env.HUB,
    BOT: env.BOT,
    FILE_RELAY: env.FILE_RELAY,
    ASSETS: env.ASSETS,
    AI: env.AI,
    PUBLIC_HOST,
    SESSION_SIGNING_KEY: ["test", "session", "signing", "key"].join("-"),
    CONNECTOR_MASTER_KEY: ["test", "connector", "master", "key"].join("-"),
    CUSTOM_API_KEY: ["test", "custom", "api", "key"].join("-"),
    BOOTSTRAP_CODE_HASH: bootstrapCodeHash,
  };
}

const testEnv = makeEnv();

function hubStub() {
  return env.HUB.get(env.HUB.idFromName("hub"));
}

function botRpc(botId: string): BotRpc {
  return env.BOT.get(env.BOT.idFromName(botId)) as unknown as BotRpc;
}

function rawBotStub(botId: string) {
  return env.BOT.get(env.BOT.idFromName(botId));
}

async function resetHub(): Promise<void> {
  const stub = hubStub();
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    for (const table of [
      "machine_calls",
      "machine_usage_marks",
      "machine_notes",
      "machines",
      "pairing_codes",
      "tool_sets",
      "actions",
      "bots",
      "devices",
      "device_invites",
    ]) {
      sql.exec(`DELETE FROM ${table}`);
    }
    sql.exec("DELETE FROM hub_settings WHERE key = '__pairing_attempts'");
  });
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

async function call(req: Request, testEnvironment = testEnv): Promise<Response> {
  return await worker.fetch!(
    req as unknown as Parameters<NonNullable<typeof worker.fetch>>[0],
    testEnvironment,
    ctx,
  );
}

function request(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    upgrade?: boolean;
    origin?: string;
  } = {},
): Request {
  const headers = new Headers();
  if (options.cookie) headers.set("cookie", options.cookie);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  if (options.origin !== undefined) headers.set("origin", options.origin);
  else if (options.method && options.method !== "GET" && options.method !== "HEAD") {
    headers.set("origin", `https://${PUBLIC_HOST}`);
  }
  if (options.upgrade) headers.set("upgrade", "websocket");
  return new Request(`https://${PUBLIC_HOST}${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

class AppStream {
  readonly socket: WebSocket;
  readonly messages: unknown[] = [];
  closed = false;
  closeEvent: { code: number; reason: string } | null = null;
  ignore = false;
  private readonly closeWaiters: Array<() => void> = [];
  private readonly messageWaiters: Array<() => void> = [];

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.accept();
    socket.addEventListener("message", (event) => {
      if (this.ignore) return;
      try {
        this.messages.push(JSON.parse(String(event.data)));
      } catch {
        this.messages.push(String(event.data));
      }
      for (const waiter of this.messageWaiters.splice(0)) waiter();
    });
    socket.addEventListener("close", (event) => {
      this.closed = true;
      this.closeEvent = { code: event.code, reason: event.reason };
      for (const waiter of this.closeWaiters.splice(0)) waiter();
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  async waitFor<T>(
    predicate: (messages: unknown[]) => T | null | undefined | false,
    timeoutMs = 5000,
  ): Promise<T> {
    const start = Date.now();
    for (;;) {
      const value = predicate(this.messages);
      if (value) return value as T;
      if (Date.now() - start >= timeoutMs) {
        throw new Error(
          `Timed out waiting for app stream frame. Got: ${JSON.stringify(this.messages.slice(-8))}`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 20);
        this.messageWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  waitClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    if (this.closeEvent) return Promise.resolve(this.closeEvent);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for app stream close"));
      }, timeoutMs);
      this.closeWaiters.push(() => {
        clearTimeout(timer);
        resolve(this.closeEvent!);
      });
    });
  }

  waitReady(timeoutMs = 5000): Promise<void> {
    return this.waitFor((messages) =>
      messages.some(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          (message as { type?: string }).type === "ready",
      ),
      timeoutMs,
    ).then(() => undefined);
  }

  botEvents(): ApiEvent[] {
    return this.messages.filter(
      (message): message is ApiEvent =>
        typeof message === "object" &&
        message !== null &&
        typeof (message as { seq?: unknown }).seq === "number" &&
        typeof (message as { botId?: unknown }).botId === "string",
    );
  }

  appEvents(): ApiAppEvent[] {
    return this.messages.filter(
      (message): message is ApiAppEvent =>
        typeof message === "object" &&
        message !== null &&
        typeof (message as { type?: unknown }).type === "string" &&
        !("seq" in (message as Record<string, unknown>)),
    );
  }

  machineStatuses() {
    return this.appEvents().filter(
      (event): event is Extract<ApiAppEvent, { type: "machine.status" }> =>
        event.type === "machine.status",
    );
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
  }
}

const openStreams: AppStream[] = [];

async function openAppStream(
  cursors: Record<string, number> = {},
  options: { v?: 2 } = {},
): Promise<AppStream> {
  const raw = hubStub() as unknown as { fetch(request: Request): Promise<Response> };
  const response = await raw.fetch(
    new Request("https://hub.test/api/events", {
      headers: { upgrade: "websocket", "x-tinybot-device-id": "dev_test" },
    }),
  );
  expect(response.status).toBe(101);
  const stream = new AppStream(response.webSocket!);
  openStreams.push(stream);
  stream.send(options.v === 2 ? { type: "sync", v: 2, cursors } : { type: "sync", cursors });
  return stream;
}

type CaughtUpFrame = {
  type: "caught_up";
  botId: string;
  latestSeq: number | null;
  resetRequired: boolean;
  reason?: string;
};

async function waitForCaughtUp(
  stream: AppStream,
  botId: string,
  predicate: (frame: CaughtUpFrame) => boolean = () => true,
  timeoutMs = 6000,
): Promise<CaughtUpFrame> {
  return stream.waitFor((messages) => {
    for (const message of messages) {
      if (typeof message !== "object" || message === null) continue;
      const frame = message as Partial<CaughtUpFrame>;
      if (frame.type !== "caught_up" || frame.botId !== botId) continue;
      if (predicate(frame as CaughtUpFrame)) return frame as CaughtUpFrame;
    }
    return null;
  }, timeoutMs);
}

async function openAppStreamViaWorker(cookie: string, cursors: Record<string, number> = {}) {
  const response = await call(request("/api/events", { cookie, upgrade: true }));
  expect(response.status).toBe(101);
  const stream = new AppStream(response.webSocket!);
  openStreams.push(stream);
  stream.send({ type: "sync", cursors });
  return stream;
}

interface Setup {
  botId: string;
  sessionId: string;
  sessionTitle: string;
  stub: BotRpc;
}

let botCounter = 0;

async function setupBot(name: string, text = "Hello from the fake model."): Promise<Setup> {
  const botId = `bot_${name}_${++botCounter}_${crypto.randomUUID().slice(0, 8)}`;
  const sessionId = `sess_${name}_${botCounter}`;
  const hub = hubStub();
  await hub.upsertModelConnection({
    id: "ai_gateway",
    kind: "ai_gateway",
    label: "Cloudflare AI Gateway",
    configJson: JSON.stringify({ gatewayId: "test-gateway", modelId: "fake-model" }),
    status: "ready",
  });
  await hub.createBot({
    id: botId,
    name,
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
  });
  await hub.createSession({ id: sessionId, botId, title: `${name} chat` });
  const stub = botRpc(botId);
  await runInDurableObject(rawBotStub(botId) as never, async (bot: BotDO) => {
    await bot.configureTestModel({ turns: [{ kind: "text", text }] });
    await bot.ensureSession(botId, sessionId, `${name} chat`);
  });
  return { botId, sessionId, sessionTitle: `${name} chat`, stub };
}

async function scriptBot(setup: Setup, turns: readonly unknown[]): Promise<void> {
  await runInDurableObject(rawBotStub(setup.botId) as never, async (bot: BotDO) => {
    await bot.scriptTurns(turns as never);
  });
}

async function send(setup: Setup, text: string, sessionId = setup.sessionId) {
  return setup.stub.sendMessage({
    botId: setup.botId,
    sessionId,
    sessionTitle: setup.sessionTitle,
    text,
  });
}

async function waitForFinished(setup: Setup, runId?: string): Promise<ApiEvent> {
  await waitUntil(async () =>
    (await setup.stub.listEvents(setup.botId, 0)).some(
      (event) =>
        event.type === "run.finished" &&
        event.status === "done" &&
        (runId === undefined || event.runId === runId),
    ),
  );
  const events = await setup.stub.listEvents(setup.botId, 0);
  return events.find(
    (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
      event.type === "run.finished" && event.status === "done",
  )!;
}

function cursorsFrom(events: readonly ApiEvent[]): Record<string, number> {
  const cursors: Record<string, number> = {};
  for (const event of events) {
    cursors[event.botId] = Math.max(cursors[event.botId] ?? 0, event.seq);
  }
  return cursors;
}

function assertOrderedPerBot(events: readonly ApiEvent[]): void {
  const lastByBot = new Map<string, number>();
  for (const event of events) {
    const last = lastByBot.get(event.botId) ?? 0;
    expect(event.seq).toBeGreaterThan(last);
    lastByBot.set(event.botId, event.seq);
  }
}

function deltaText(events: readonly ApiEvent[], botId: string, runId: string): string {
  return events
    .filter(
      (event): event is Extract<ApiEvent, { type: "run.delta" }> =>
        event.botId === botId && event.type === "run.delta" && event.runId === runId,
    )
    .map((event) => event.text)
    .join("");
}

beforeEach(async () => {
  await resetHub();
});

afterEach(async () => {
  for (const stream of openStreams.splice(0)) stream.close();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await runInDurableObject(hubStub(), (instance) => {
    const hub = instance as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
      setAppRecoveryDelayForTests(ms: number | null): void;
      setAppWatchRpcDelayForTests(ms: number | null): void;
    };
    hub.setAppRetryDelayForTests(null);
    hub.setAppRecoveryDelayForTests(null);
    hub.setAppWatchRpcDelayForTests(null);
  });
});

describe("single app event stream", () => {
  it("connects with zero bots, sends app state once, and answers the static heartbeat", async () => {
    const stream = await openAppStream();
    await stream.waitReady();
    const states = stream.appEvents().filter((event) => event.type === "app.state");
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ type: "app.state", bots: [], machines: [] });
    expect(stream.botEvents()).toEqual([]);

    // The Hub's auto-response answers the static ping without app handling.
    stream.socket.send('{"t":"ping"}');
    await stream.waitFor((messages) =>
      messages.find(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          (message as { t?: string }).t === "pong",
      ),
    );
  });

  it("streams several chats of many bots over one connection in per-bot order", async () => {
    const bots = await Promise.all([
      setupBot("alpha", "Alpha reply text."),
      setupBot("beta", "Beta reply text."),
      setupBot("gamma", "Gamma reply text."),
    ]);
    const stream = await openAppStream({
      [bots[0]!.botId]: 0,
      [bots[1]!.botId]: 0,
      [bots[2]!.botId]: 0,
    });
    await stream.waitReady();
    const appState = stream.appEvents().find(
      (event): event is Extract<ApiAppEvent, { type: "app.state" }> => event.type === "app.state",
    )!;
    expect(appState.bots.map((bot) => bot.id).sort()).toEqual(
      bots.map((bot) => bot.botId).sort(),
    );

    const sends = await Promise.all(bots.map((bot, index) => send(bot, `Ask ${index}`)));
    for (const result of sends) expect(result.accepted).toBe(true);
    for (const bot of bots) await waitForFinished(bot);

    await waitUntil(async () => {
      const finished = stream
        .botEvents()
        .filter(
          (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
            event.type === "run.finished" && event.status === "done",
        );
      return finished.length === bots.length;
    });

    const events = stream.botEvents();
    assertOrderedPerBot(events);
    for (let index = 0; index < bots.length; index += 1) {
      const bot = bots[index]!;
      const sendResult = sends[index]!;
      expect(sendResult.accepted).toBe(true);
      if (!sendResult.accepted) continue;
      expect((await sendResult).run.id).toBeTruthy();
      expect(deltaText(events, bot.botId, sendResult.run.id)).toBe(
        `${["Alpha", "Beta", "Gamma"][index]} reply text.`,
      );
    }
  });

  it("resumes a disconnect mid-stream from each bot's cursor with exact text", async () => {
    await resetHub();
    const first = await setupBot("exact", "First reply entirely.");
    const second = await setupBot("exact-two", "Second bot reply.");
    const stream = await openAppStream({ [first.botId]: 0, [second.botId]: 0 });
    await stream.waitReady();

    const longReply = Array.from({ length: 60 }, (_, index) => `chunk${index}`).join(" ");
    await scriptBot(first, [{ kind: "text", text: longReply }]);
    const sendFirst = await send(first, "Stream this");
    expect(sendFirst.accepted).toBe(true);
    if (!sendFirst.accepted) return;

    // Disconnect as soon as the first delta frame arrives: the client has only
    // a partial streaming reply.
    await stream.waitFor((messages) =>
      messages.some(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          (message as { type?: string }).type === "run.delta",
      ),
    );
    const seenBefore = stream.botEvents().slice();
    stream.ignore = true;
    stream.close();
    const cursorAfterCut = cursorsFrom(seenBefore);
    expect(seenBefore.some((event) => event.type === "run.delta")).toBe(true);

    // The reply finishes while the client is away, and another bot also emits.
    const sendSecond = await send(second, "Second while away");
    expect(sendSecond.accepted).toBe(true);
    await waitForFinished(first, sendFirst.run.id);
    await waitForFinished(second);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const resumed = await openAppStream(cursorAfterCut);
    await resumed.waitReady();
    const resumedEvents = resumed.botEvents();
    await waitUntil(async () =>
      resumedEvents.some(
        (event) =>
          event.type === "run.finished" &&
          event.status === "done" &&
          event.botId === first.botId &&
          event.runId === sendFirst.run.id,
      ),
    );
    const all = [...seenBefore, ...resumedEvents];
    const uniqueSeqs = new Set(all.map((event) => `${event.botId}:${event.seq}`));
    expect(uniqueSeqs.size).toBe(all.length);
    expect(all.map((event) => event.seq).every((seq) => seq > 0)).toBe(true);
    const finished = resumedEvents.find(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" &&
        event.botId === first.botId &&
        event.runId === sendFirst.run.id,
    )!;
    expect(finished.status).toBe("done");
    expect(finished.text).toBe(longReply);
    expect(finished.message?.text).toBe(longReply);
    const assistantMessages = all.filter(
      (event): event is Extract<ApiEvent, { type: "session.message" }> =>
        event.type === "session.message" &&
        event.botId === first.botId &&
        event.message.role === "assistant",
    );
    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]!.message.text).toBe(longReply);
    const secondFinished = all.find(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" &&
        event.botId === second.botId &&
        event.status === "done",
    );
    expect(secondFinished?.text).toBe("Second bot reply.");
    const history = await first.stub.getHistory(
      first.botId,
      (await hubStub().getSession(first.sessionId))!,
    );
    expect(history.messages.at(-1)?.text).toBe(longReply);
    expect(history.messages.map((message) => message.text)).toEqual(["Stream this", longReply]);
    expect(deltaText(seenBefore, first.botId, sendFirst.run.id).length).toBeGreaterThan(0);
    expect(longReply.startsWith(deltaText(seenBefore, first.botId, sendFirst.run.id))).toBe(true);
  });

  it("has no gap between catch-up replay and live events during a replay/live race", async () => {
    const bot = await setupBot("race", "First turn text.");
    const firstSend = await send(bot, "First");
    expect(firstSend.accepted).toBe(true);
    if (!firstSend.accepted) return;
    await waitForFinished(bot, firstSend.run.id);
    const beforeCount = (await bot.stub.listEvents(bot.botId, 0)).length;
    expect(beforeCount).toBeGreaterThan(0);

    await scriptBot(bot, [{ kind: "text", text: "Second turn during replay." }]);
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      (instance as unknown as BotDO).setAppWatchDelayForTests(220);
    });

    // Sync starts catch-up (snapshot through beforeCount), then a live event
    // happens while the catch-up response is still in flight.
    const stream = await openAppStream({ [bot.botId]: 0 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const secondSend = await send(bot, "Second");
    expect(secondSend.accepted).toBe(true);
    if (!secondSend.accepted) return;
    await waitForFinished(bot, secondSend.run.id);
    await stream.waitReady();

    const total = (await bot.stub.listEvents(bot.botId, 0)).length;
    await waitUntil(async () => stream.botEvents().length >= total);
    const finalEvents = stream.botEvents();
    const seqs = finalEvents.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const stored = await bot.stub.listEvents(bot.botId, 0);
    const finalSeqSet = new Set(seqs);
    for (const event of stored) expect(finalSeqSet.has(event.seq)).toBe(true);
    // Older work rows of a run are replaced in storage, so live has more of them.
    const others = (events: ApiEvent[]) => events.filter((event) => event.type !== "work.changed");
    expect(others(finalEvents)).toHaveLength(others(stored).length + 1); // the live run.delta is deleted at finish
    const finishedEvent = finalEvents.find(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" &&
        event.status === "done" &&
        event.runId === secondSend.run.id,
    );
    expect(finishedEvent?.text).toBe("Second turn during replay.");
    expect(deltaText(finalEvents, bot.botId, secondSend.run.id)).toBe(
      "Second turn during replay.",
    );
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      (instance as unknown as BotDO).setAppWatchDelayForTests(null);
    });
  });

  it("keeps streaming after a Bot DO restart and resumes across a Hub restart", async () => {
    await resetHub();
    const bot = await setupBot("restart", "Before restart.");
    const stream = await openAppStream({ [bot.botId]: 0 });
    await stream.waitReady();

    const firstSend = await send(bot, "First before restart");
    expect(firstSend.accepted).toBe(true);
    if (!firstSend.accepted) return;
    await waitForFinished(bot, firstSend.run.id);
    await waitUntil(async () =>
      stream.botEvents().some((event) => event.type === "run.finished"),
    );
    await waitUntil(async () => (await bot.stub.getActiveRuns(bot.botId)).length === 0);
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Restart the Bot DO; the existing Hub stream should keep receiving its events.
    try {
      await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        state.abort("test_bot_restart");
      });
    } catch (error) {
      expect(String(error)).toContain("test_bot_restart");
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    // A restarted DO must be addressed through a fresh stub.
    bot.stub = botRpc(bot.botId);
    await scriptBot(bot, [{ kind: "text", text: "After bot restart." }]);
    const secondSend = await send(bot, "Second after bot restart");
    expect(secondSend.accepted).toBe(true);
    if (!secondSend.accepted) return;
    await waitForFinished(bot, secondSend.run.id);
    await waitUntil(async () =>
      stream.botEvents().some(
        (event) =>
          event.type === "run.finished" &&
          event.status === "done" &&
          event.runId === secondSend.run.id,
      ),
    );

    const preHubEvents = stream.botEvents().slice();
    const cursorBeforeHub = cursorsFrom(preHubEvents);

    // Restart the Hub: its app socket drops. Events emitted while away must be
    // replayed from each bot's cursor after reconnect.
    try {
      await runInDurableObject(hubStub() as never, (_instance, state) => {
        state.abort("test_hub_restart");
      });
    } catch (error) {
      expect(String(error)).toContain("test_hub_restart");
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    await scriptBot(bot, [{ kind: "text", text: "While hub was restarting." }]);
    const thirdSend = await send(bot, "Third across hub restart");
    expect(thirdSend.accepted).toBe(true);
    if (!thirdSend.accepted) return;
    await waitForFinished(bot, thirdSend.run.id);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const resumed = await openAppStream(cursorBeforeHub);
    await resumed.waitReady();
    await waitUntil(async () =>
      resumed
        .botEvents()
        .some(
          (event) =>
            event.type === "run.finished" &&
            event.status === "done" &&
            event.runId === thirdSend.run.id,
        ),
    );
    const resumedEvents = resumed.botEvents();
    const merged = [
      ...preHubEvents,
      ...resumedEvents.filter(
        (event) => !preHubEvents.some((old) => old.seq === event.seq && old.botId === event.botId),
      ),
    ].sort((a, b) => a.seq - b.seq);
    const seqs = merged.filter((event) => event.botId === bot.botId).map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const thirdFinished = merged.find(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" &&
        event.runId === thirdSend.run.id &&
        event.status === "done",
    );
    expect(thirdFinished?.text).toBe("While hub was restarting.");
    const thirdMessage = merged.find(
      (event): event is Extract<ApiEvent, { type: "session.message" }> =>
        event.type === "session.message" &&
        event.message.runId === thirdSend.run.id &&
        event.message.role === "assistant",
    );
    expect(thirdMessage?.message.text).toBe("While hub was restarting.");
    const storedSeqs = new Set((await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq));
    for (const seq of seqs) {
      if (seq >= 1) {
        // Every stored row for the third run reached the resumed stream.
        if (storedSeqs.has(seq)) expect(seqs).toContain(seq);
      }
    }
    for (const stored of await bot.stub.listEvents(bot.botId, 0)) {
      if (stored.seq > (cursorBeforeHub[bot.botId] ?? 0)) {
        expect(seqs).toContain(stored.seq);
      }
    }
  });

  it("adds and removes bots on the existing connection without reconnecting", async () => {
    const stream = await openAppStream();
    await stream.waitReady();
    expect(
      stream.appEvents().find((event) => event.type === "app.state"),
    ).toMatchObject({ bots: [] });

    const hub = hubStub();
    const botId = `bot_added_${crypto.randomUUID().slice(0, 8)}`;
    const sessionId = `sess_added_${crypto.randomUUID().slice(0, 8)}`;
    await hub.upsertModelConnection({
      id: "ai_gateway",
      kind: "ai_gateway",
      label: "Cloudflare AI Gateway",
      configJson: JSON.stringify({ gatewayId: "test-gateway", modelId: "fake-model" }),
      status: "ready",
    });
    await hub.createBot({
      id: botId,
      name: "Added",
      modelConnectionId: "ai_gateway",
      modelId: "fake-model",
    });
    const created = await stream.waitFor(
      (messages) =>
        messages.find(
          (message): message is Extract<ApiAppEvent, { type: "bot.created" }> =>
            typeof message === "object" &&
            message !== null &&
            (message as { type?: string }).type === "bot.created" &&
            (message as { bot?: { id?: string } }).bot?.id === botId,
        ) ?? null,
    );
    expect(created.bot.id).toBe(botId);
    await hub.createSession({ id: sessionId, botId, title: "New chat" });
    const stub = botRpc(botId);
    await runInDurableObject(rawBotStub(botId) as never, async (bot: BotDO) => {
      await bot.configureTestModel({ turns: [{ kind: "text", text: "Added bot reply." }] });
      await bot.ensureSession(botId, sessionId, "New chat");
    });
    const sent = await stub.sendMessage({
      botId,
      sessionId,
      sessionTitle: "New chat",
      text: "Hi new bot",
    });
    expect(sent.accepted).toBe(true);
    await waitUntil(async () =>
      stream
        .botEvents()
        .some(
          (event) =>
            event.botId === botId &&
            event.type === "run.finished" &&
            event.status === "done",
        ),
    );

    await hub.deleteBot(botId);
    await stream.waitFor((messages) =>
      messages.find(
        (message): message is Extract<ApiAppEvent, { type: "bot.deleted" }> =>
          typeof message === "object" &&
          message !== null &&
          (message as { type?: string }).type === "bot.deleted" &&
          (message as { botId?: string }).botId === botId,
      ) ?? null,
    );
    const counts = stream
      .appEvents()
      .filter((event) => event.type === "bot.created" || event.type === "bot.deleted");
    expect(counts).toHaveLength(2);
  });

  it("isolates a failing or slow bot from other bots and app events", async () => {
    const failing = await setupBot("failing");
    const slow = await setupBot("slow");
    const normal = await setupBot("normal", "Normal reply.");
    await runInDurableObject(rawBotStub(failing.botId) as never, async (bot) => {
      (bot as unknown as BotDO).failAppWatchTimesForTests(1);
    });
    await runInDurableObject(rawBotStub(slow.botId) as never, async (bot) => {
      (bot as unknown as BotDO).setAppWatchDelayForTests(900);
    });

    const startedAt = Date.now();
    const stream = await openAppStream({
      [failing.botId]: 0,
      [slow.botId]: 0,
      [normal.botId]: 0,
    });
    // The normal bot's live event is not blocked behind the failing/slow bots.
    const sent = await send(normal, "Normal question");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted) return;
    await stream.waitFor((messages) =>
      messages.find(
        (message): message is ApiEvent =>
          typeof message === "object" &&
          message !== null &&
          (message as { type?: string }).type === "run.delta" &&
          (message as { botId?: string }).botId === normal.botId,
      ) ?? null,
    );
    expect(Date.now() - startedAt).toBeLessThan(600);

    await stream.waitReady();
    // The failing bot's catch-up rejection did not prevent the stream from
    // becoming ready or crash the connection.
    expect(
      stream.appEvents().some((event) => event.type === "app.state"),
    ).toBe(true);
    await waitForFinished(normal, sent.run.id);
    await waitUntil(async () =>
      stream
        .botEvents()
        .some(
          (event) =>
            event.type === "run.finished" &&
            event.status === "done" &&
            event.botId === normal.botId,
        ),
    );
    expect(
      stream.botEvents().some((event) => event.botId === failing.botId),
    ).toBe(false);
  });

  it("closes the app stream at once when its device is revoked", async () => {
    const code = `app-events-revoke-${crypto.randomUUID()}`;
    const envWithCode = makeEnv(await sha256Hex(code));
    const bootstrap = await call(
      request("/api/auth/bootstrap", { body: { code, label: "Phone" } }),
      envWithCode,
    );
    expect(bootstrap.status).toBe(200);
    const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
    const deviceId = (await json<{ device: { id: string } }>(bootstrap)).device.id;

    const stream = await openAppStreamViaWorker(cookie);
    await stream.waitReady();

    const revoke = await call(
      request(`/api/auth/devices/${deviceId}`, { method: "DELETE", cookie }),
      envWithCode,
    );
    expect(revoke.status).toBe(200);
    const outcome = await Promise.race([
      stream.waitClose(1500),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("app stream stayed open after revocation")), 1500),
      ),
    ]);
    expect(outcome).toMatchObject({ code: 1008, reason: "device_revoked" });

    const reconnect = await call(
      request("/api/events", { cookie, upgrade: true }),
      envWithCode,
    );
    expect(reconnect.status).toBe(401);
  });

  it("keeps authentication and origin checks on /api/events", async () => {
    const unauthorized = await call(request("/api/events", { upgrade: true }));
    expect(unauthorized.status).toBe(401);
    const badOrigin = await call(
      request("/api/events", { upgrade: true, origin: "https://evil.example" }),
    );
    expect(badOrigin.status).toBe(403);
    expect(await badOrigin.text()).toContain("invalid_origin");
  });

  it("retries a failed initial catch-up while ready is sent and the bot stays silent", async () => {
    const bot = await setupBot("retry-once", "Missed reply text.");
    const sent = await send(bot, "Before stream");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted) return;
    await waitForFinished(bot, sent.run.id);

    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      (instance as unknown as BotDO).failAppWatchTimesForTests(1);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
    };
    await hub.setAppRetryDelayForTests(25);

    const stream = await openAppStream({ [bot.botId]: 0 });
    await stream.waitReady();
    // No further bot event arrives; the scheduled retry must deliver the
    // events missed by the failed initial catch-up.
    await waitUntil(async () =>
      stream
        .botEvents()
        .some(
          (event) =>
            event.type === "run.finished" &&
            event.status === "done" &&
            event.runId === sent.run.id,
        ),
    );
    const events = stream.botEvents().filter((event) => event.botId === bot.botId);
    expect(events.map((event) => event.seq)).toEqual(
      [...events.map((event) => event.seq)].sort((a, b) => a - b),
    );
    expect(new Set(events.map((event) => event.seq)).size).toBe(events.length);
    const finished = events.find(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" && event.runId === sent.run.id,
    )!;
    expect(finished.text).toBe("Missed reply text.");
    const assistant = events.find(
      (event): event is Extract<ApiEvent, { type: "session.message" }> =>
        event.type === "session.message" && event.message.role === "assistant",
    );
    expect(assistant?.message.text).toBe("Missed reply text.");
  });

  it("recovers a gap that arrives inside the old throttle window with no further event", async () => {
    const bot = await setupBot("gap-throttle", "First reply.");
    const first = await send(bot, "First");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);

    const stream = await openAppStream({ [bot.botId]: 0 });
    await stream.waitReady();
    await waitUntil(async () =>
      stream.botEvents().some((event) => event.type === "run.finished"),
    );

    // Persist a second reply without pushing it, then deliver only its last
    // event so the Hub sees a gap within 1 s of the initial catch-up. No
    // further event is emitted after this push.
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      await (instance as unknown as BotDO).setAppWatch(false);
    });
    await scriptBot(bot, [{ kind: "text", text: "Gap reply text." }]);
    const second = await send(bot, "Second");
    expect(second.accepted).toBe(true);
    if (!second.accepted) return;
    await waitForFinished(bot, second.run.id);
    const stored = await bot.stub.listEvents(bot.botId, 0);
    const last = stored.at(-1)!;
    expect(last.type).toBe("work.changed");

    const hub = hubStub() as unknown as {
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await hub.publishBotEvents({ botId: bot.botId, events: [last] });

    await waitUntil(async () =>
      stream.botEvents().some(
        (event) =>
          event.type === "run.finished" &&
          event.status === "done" &&
          event.runId === second.run.id,
      ),
    );
    const events = stream.botEvents().filter((event) => event.botId === bot.botId);
    const seqs = events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const finishes = events.filter(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" && event.runId === second.run.id,
    );
    expect(finishes).toHaveLength(1);
    expect(finishes[0]!.text).toBe("Gap reply text.");
    const assistant = events.find(
      (event): event is Extract<ApiEvent, { type: "session.message" }> =>
        event.type === "session.message" &&
        event.message.role === "assistant" &&
        event.message.text === "Gap reply text.",
    );
    expect(assistant).toBeTruthy();
  });

  async function restartBot(bot: Setup): Promise<void> {
    try {
      await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        state.abort("test_bot_restart");
      });
    } catch (error) {
      expect(String(error)).toContain("test_bot_restart");
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    bot.stub = botRpc(bot.botId);
  }

  async function assertRestartOutboxCase(adopted: boolean): Promise<void> {
    const bot = await setupBot(adopted ? "outbox-adopted" : "outbox-normal", "First unforwarded.");
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      const instanceBot = instance as unknown as BotDO;
      instanceBot.setHubRetryDelayForTests(20);
      instanceBot.failHubPublishForTests(1000);
    });
    const stream = await openAppStream({ [bot.botId]: 0 });
    await stream.waitReady();
    if (adopted) {
      await runInDurableObject(hubStub() as never, (instance) => {
        (instance as unknown as { appStates: Map<string, unknown> }).appStates.clear();
      });
    }

    const first = await send(bot, "First before restart");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);

    await restartBot(bot);
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      const instanceBot = instance as unknown as BotDO;
      instanceBot.failHubPublishForTests(0);
      instanceBot.setHubRetryDelayForTests(20);
    });
    await scriptBot(bot, [{ kind: "text", text: "Second after restart." }]);
    const second = await send(bot, "Second after restart");
    expect(second.accepted).toBe(true);
    if (!second.accepted) return;
    await waitForFinished(bot, second.run.id);

    await waitUntil(async () =>
      stream.botEvents().some(
        (event) =>
          event.type === "run.finished" &&
          event.status === "done" &&
          event.runId === second.run.id,
      ),
    );
    const events = stream.botEvents().filter((event) => event.botId === bot.botId);
    const seqs = events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const assistantTexts = events
      .filter(
        (event): event is Extract<ApiEvent, { type: "session.message" }> =>
          event.type === "session.message" && event.message.role === "assistant",
      )
      .map((event) => event.message.text);
    expect(assistantTexts).toEqual(["First unforwarded.", "Second after restart."]);
    const finishes = events.filter(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" && event.status === "done",
    );
    expect(finishes.map((event) => event.text)).toEqual([
      "First unforwarded.",
      "Second after restart.",
    ]);
  }

  it("recovers unforwarded rows across a Bot restart before a new event (normal socket)", async () => {
    await assertRestartOutboxCase(false);
  });

  it("recovers unforwarded rows across a Bot restart on a post-hibernation adopted socket", async () => {
    await assertRestartOutboxCase(true);
  });

  it("retries an outbox that gave up without needing a new event", async () => {
    const bot = await setupBot("outbox-giveup", "Recovered after give-up.");
    const stream = await openAppStream({ [bot.botId]: 0 });
    await stream.waitReady();
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      const instanceBot = instance as unknown as BotDO;
      instanceBot.setHubRetryDelayForTests(1);
      // Six failures exhaust one flush's in-loop retries; the scheduled
      // outbox retry must succeed with no further bot event.
      instanceBot.failHubPublishForTests(6);
    });

    const sent = await send(bot, "Trigger give-up");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted) return;
    await waitUntil(
      async () =>
        stream.botEvents().some(
          (event) =>
            event.type === "run.finished" &&
            event.status === "done" &&
            event.runId === sent.run.id,
        ),
      3000,
    );
    const events = stream.botEvents().filter((event) => event.botId === bot.botId);
    const seqs = events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const finished = events.find(
      (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
        event.type === "run.finished" && event.runId === sent.run.id,
    )!;
    expect(finished.text).toBe("Recovered after give-up.");
    const assistant = events.filter(
      (event): event is Extract<ApiEvent, { type: "session.message" }> =>
        event.type === "session.message" && event.message.role === "assistant",
    );
    expect(assistant.map((event) => event.message.text)).toEqual(["Recovered after give-up."]);
  });

  it("recovers the outbox when a publish RPC never settles", async () => {
    const bot = await setupBot("outbox-hang", "Recovered after a hung publish.");
    const stream = await openAppStream({ [bot.botId]: 0 });
    await stream.waitReady();
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      const instanceBot = instance as unknown as BotDO;
      instanceBot.setHubRetryDelayForTests(10);
      instanceBot.setHubPublishTimeoutForTests(25);
      // The first publish RPC never resolves; only the timeout can free the flush.
      instanceBot.hangHubPublishForTests(1);
    });

    const sent = await send(bot, "Trigger hung publish");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted) return;
    await waitUntil(
      async () =>
        stream
          .botEvents()
          .some(
            (event) =>
              event.type === "run.finished" &&
              event.status === "done" &&
              event.runId === sent.run.id,
          ),
      5000,
    );
    const finished = stream
      .botEvents()
      .find(
        (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
          event.type === "run.finished" && event.runId === sent.run.id,
      );
    expect(finished?.text).toBe("Recovered after a hung publish.");
    // The durable outbox cursor advances past every persisted event.
    await waitUntil(async () =>
      runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        const cursor = Number(
          (state.storage.sql
            .exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = 'hub_forward_seq'")
            .toArray()[0]?.v ?? "0"),
        );
        const maxSeq = state.storage.sql
          .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM bot_events")
          .toArray()[0]?.seq;
        return typeof maxSeq === "number" && cursor >= maxSeq;
      }),
    );
  });

  it("resumes an unforwarded outbox after a Bot DO restart without a new event", async () => {
    const bot = await setupBot("outbox-restart", "Recovered across restart.");
    const stream = await openAppStream({ [bot.botId]: 0 });
    await stream.waitReady();
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      const instanceBot = instance as unknown as BotDO;
      instanceBot.setHubRetryDelayForTests(30);
      instanceBot.failHubPublishForTests(1_000_000);
    });

    const sent = await send(bot, "Trigger unforwarded finish");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted) return;
    await waitForFinished(bot, sent.run.id);
    expect(
      stream
        .botEvents()
        .some((event) => event.type === "run.finished" && event.runId === sent.run.id),
    ).toBe(false);

    // An eviction/restart drops the in-memory retry timer while the events
    // remain persisted with the forwarding cursor still behind them.
    await restartBot(bot);
    await runInDurableObject(rawBotStub(bot.botId) as never, async (instance) => {
      const instanceBot = instance as unknown as BotDO;
      instanceBot.failHubPublishForTests(0);
      instanceBot.setHubRetryDelayForTests(10);
    });
    // A presence heartbeat is the only traffic until the finish arrives.
    await bot.stub.setSessionPresence(bot.botId, bot.sessionId, "dev_restart", true);

    await waitUntil(
      async () =>
        stream
          .botEvents()
          .some((event) => event.type === "run.finished" && event.runId === sent.run.id),
      3000,
    );
    const assistant = stream
      .botEvents()
      .find(
        (event): event is Extract<ApiEvent, { type: "session.message" }> =>
          event.type === "session.message" &&
          event.message.role === "assistant" &&
          event.message.runId === sent.run.id,
      );
    expect(assistant?.message.text).toBe("Recovered across restart.");
  });

  it("re-enables forwarding when a sync races a no-listener disable", async () => {
    const bot = await setupBot("watch-race", "Race reply.");
    const before = await openAppStream({ [bot.botId]: 0 });
    await before.waitReady();
    before.socket.close();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const hub = hubStub() as unknown as {
      setAppWatchRpcDelayForTests(ms: number | null): void;
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await hub.setAppWatchRpcDelayForTests(30);
    // No listeners now: this starts the delayed disable reconcile.
    await hub.publishBotEvents({
      botId: bot.botId,
      events: [
        {
          seq: 0,
          botId: bot.botId,
          at: Date.now(),
          type: "run.delta",
          sessionId: bot.sessionId,
          runId: "ignored",
          text: "",
        } as ApiEvent,
      ],
    });
    // Sync a new socket while that disable RPC is in flight.
    const stream = await openAppStream({ [bot.botId]: 0 });
    await stream.waitReady();
    await new Promise((resolve) => setTimeout(resolve, 160));

    const sent = await send(bot, "After race");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted) return;
    await waitUntil(async () =>
      stream.botEvents().some(
        (event) =>
          event.type === "run.finished" &&
          event.status === "done" &&
          event.runId === sent.run.id,
      ),
    );
    const finished = stream
      .botEvents()
      .find(
        (event): event is Extract<ApiEvent, { type: "run.finished" }> =>
          event.type === "run.finished" && event.runId === sent.run.id,
      );
    expect(finished?.text).toBe("Race reply.");
  });

  it("closes an unsynced app socket when the Hub wakes from hibernation", async () => {
    const raw = hubStub() as unknown as { fetch(request: Request): Promise<Response> };
    const response = await raw.fetch(
      new Request("https://hub.test/api/events", {
        headers: { upgrade: "websocket", "x-tinybot-device-id": "dev_wake" },
      }),
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve({ code: event.code, reason: event.reason });
      });
    });
    await evictDurableObject(hubStub() as never);
    // Waking the Hub (any request) must close the socket whose sync state was
    // lost; the client then reconnects and syncs again.
    await hubStub().listBots();
    const outcome = await Promise.race([
      closed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("unsynced app socket stayed open")), 1500),
      ),
    ]);
    expect(outcome).toMatchObject({ code: 1012, reason: "sync_lost" });
  });

  it("keeps the deprecated per-bot endpoint working alongside the app stream", async () => {
    const code = `app-events-legacy-${crypto.randomUUID()}`;
    const envWithCode = makeEnv(await sha256Hex(code));
    const bootstrap = await call(
      request("/api/auth/bootstrap", { body: { code, label: "Old tab" } }),
      envWithCode,
    );
    const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
    const created = await call(
      request("/api/bots", {
        method: "POST",
        cookie,
        body: {
          name: "Legacy Bot",
          modelConnectionId: "ai_gateway",
          modelId: "fake-model",
        },
      }),
      envWithCode,
    );
    expect(created.status).toBe(201);
    const bot = (await json<{ bot: ApiBot }>(created)).bot;
    const gateway = await call(
      request("/api/model/connections/ai_gateway", {
        method: "PUT",
        cookie,
        body: { gatewayId: "test-gateway", modelId: "fake-model" },
      }),
      envWithCode,
    );
    expect(gateway.status).toBe(200);
    const sessionRes = await call(
      request(`/api/bots/${bot.id}/sessions`, {
        method: "POST",
        cookie,
        body: { title: "Old chat" },
      }),
      envWithCode,
    );
    const session = (await json<{ session: ApiSession }>(sessionRes)).session;
    await runInDurableObject(rawBotStub(bot.id) as never, async (instance) => {
      await (instance as BotDO).configureTestModel({
        turns: [{ kind: "text", text: "Legacy reply." }],
      });
    });

    const legacyResponse = await call(
      request(`/api/bots/${bot.id}/events?after=0`, { cookie, upgrade: true }),
      envWithCode,
    );
    expect(legacyResponse.status).toBe(101);
    const legacy = new AppStream(legacyResponse.webSocket!);
    openStreams.push(legacy);
    const appStream = await openAppStreamViaWorker(cookie, { [bot.id]: 0 });
    await appStream.waitReady();

    const sent = await call(
      request(`/api/bots/${bot.id}/sessions/${session.id}/messages`, {
        method: "POST",
        cookie,
        body: { text: "Hello legacy", clientId: "legacy-1" },
      }),
      envWithCode,
    );
    expect(sent.status).toBe(202);
    await waitUntil(async () =>
      legacy
        .botEvents()
        .some((event) => event.type === "run.finished" && event.status === "done"),
    );
    await waitUntil(async () =>
      appStream
        .botEvents()
        .some((event) => event.type === "run.finished" && event.status === "done"),
    );
    expect(deltaText(legacy.botEvents(), bot.id, legacy.botEvents().find((event) => event.type === "run.started")!.run.id)).toBe(
      "Legacy reply.",
    );
  });
});

describe("P0-1 catch-up, high watermark and v2 sync", () => {
  it("keeps the getHistory snapshot boundary when an event commits during the Hub RPC", async () => {
    const bot = await setupBot("history-boundary", "First reply.");
    const first = await send(bot, "First message");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const hub = hubStub() as unknown as {
      setSessionPendingDelayForTests(ms: number | null): void;
    };
    await hub.setSessionPendingDelayForTests(500);
    try {
      const session = (await hubStub().getSession(bot.sessionId))!;
      const historyPromise = bot.stub.getHistory(bot.botId, session);
      // Let getHistory reach the delayed Hub RPC after its synchronous snapshot.
      await new Promise((resolve) => setTimeout(resolve, 120));
      await scriptBot(bot, [{ kind: "text", text: "Reply during history." }]);
      const during = await send(bot, "During history RPC");
      expect(during.accepted).toBe(true);
      if (!during.accepted) return;
      const history = await historyPromise;
      expect(history.messages.map((message) => message.text)).not.toContain("During history RPC");
      expect(history.snapshotSeq).toBe(history.lastSeq);
      const all = await bot.stub.listEvents(bot.botId, 0);
      const newUser = all.find(
        (event) =>
          event.type === "session.message" &&
          event.message.role === "user" &&
          event.message.text === "During history RPC",
      );
      expect(newUser).toBeTruthy();
      // The boundary never includes the event committed after the snapshot.
      expect(history.lastSeq).toBeLessThan(newUser!.seq);
      await waitForFinished(bot, during.run.id);

      // A v2 cursor replay from that boundary delivers every later event
      // (including the new user message) exactly once, then goes live.
      const stream = await openAppStream({ [bot.botId]: history.lastSeq }, { v: 2 });
      const caught = await waitForCaughtUp(stream, bot.botId);
      expect(caught.resetRequired).toBe(false);
      await waitUntil(async () =>
        stream
          .botEvents()
          .some((event) => event.type === "run.finished" && event.runId === during.run.id),
      );
      const events = stream.botEvents().filter((event) => event.botId === bot.botId);
      expect(events.every((event) => event.seq > history.lastSeq)).toBe(true);
      expect(new Set(events.map((event) => event.seq)).size).toBe(events.length);
      const userMessages = events.filter(
        (event) =>
          event.type === "session.message" &&
          event.message.role === "user" &&
          event.message.text === "During history RPC",
      );
      expect(userMessages).toHaveLength(1);
    } finally {
      await hub.setSessionPendingDelayForTests(null);
    }
  });

  it("keeps the persistent high watermark after the highest event row is deleted", async () => {
    const bot = await setupBot("high-water", "Reply one.");
    const sent = await send(bot, "Hello");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted) return;
    await waitForFinished(bot, sent.run.id);
    const before = await bot.stub.listEvents(bot.botId, 0);
    const highest = Math.max(...before.map((event) => event.seq));
    await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM bot_events WHERE seq = ?", highest);
    });
    const afterDelete = await bot.stub.listEvents(bot.botId, 0);
    expect(Math.max(...afterDelete.map((event) => event.seq))).toBeLessThan(highest);

    const history = await bot.stub.getHistory(
      bot.botId,
      (await hubStub().getSession(bot.sessionId))!,
    );
    expect(history.lastSeq).toBe(highest);
    expect(history.snapshotSeq).toBe(highest);

    // Catch-up from the high watermark is not a reset and reports the same
    // high watermark even though MAX(seq) is lower now.
    const caught = await runInDurableObject(rawBotStub(bot.botId) as never, (instance) =>
      (instance as unknown as {
        watchEventsAfter(after: number | null): Promise<{
          events: ApiEvent[];
          latestSeq: number;
          resetRequired: boolean;
          reason?: string;
        }>;
      }).watchEventsAfter(highest),
    );
    expect(caught).toEqual({ events: [], latestSeq: highest, resetRequired: false });

    // The next appended event still gets a higher seq and reaches a v2 tail.
    const stream = await openAppStream({ [bot.botId]: highest }, { v: 2 });
    const up = await waitForCaughtUp(stream, bot.botId);
    expect(up.resetRequired).toBe(false);
    expect(up.latestSeq).toBe(highest);
    await scriptBot(bot, [{ kind: "text", text: "Reply two." }]);
    const second = await send(bot, "After delete");
    expect(second.accepted).toBe(true);
    if (!second.accepted) return;
    await waitUntil(async () =>
      stream
        .botEvents()
        .some(
          (event) =>
            event.type === "run.finished" && event.runId === second.run.id && event.status === "done",
        ),
    );
    expect(stream.botEvents().every((event) => event.seq > highest)).toBe(true);
  });

  it("bounds catch-up replay at 500 events and 1 MiB, returning reset instead of a partial increment", async () => {
    const bot = await setupBot("replay-caps", "unused");
    const insert = async (count: number) => {
      await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        for (let index = 0; index < count; index += 1) {
          const data = JSON.stringify({ type: "test.tick", at: Date.now() });
          state.storage.sql.exec(
            "INSERT INTO bot_events (event_type, data_json, created_at) VALUES (?, ?, ?)",
            "test.tick",
            data,
            Date.now(),
          );
        }
      });
    };
    const watch = (after: number | null, botId = bot.botId) =>
      runInDurableObject(rawBotStub(botId) as never, (instance) =>
        (instance as unknown as {
          watchEventsAfter(after: number | null): Promise<{
            events: ApiEvent[];
            latestSeq: number;
            resetRequired: boolean;
            reason?: string;
          }>;
        }).watchEventsAfter(after),
      );
    await insert(500);
    const atCap = await watch(0);
    expect(atCap.resetRequired).toBe(false);
    expect(atCap.events).toHaveLength(500);
    expect(atCap.latestSeq).toBe(500);

    await insert(1);
    const overCount = await watch(0);
    expect(overCount.resetRequired).toBe(true);
    expect(overCount.reason).toBe("replay_limit_events");
    expect(overCount.events).toEqual([]);
    expect(overCount.latestSeq).toBe(501);

    // A fresh bot with few rows but more than 1 MiB of encoded events resets too.
    const big = await setupBot("replay-bytes", "unused");
    await runInDurableObject(rawBotStub(big.botId) as never, (_instance, state) => {
      for (let index = 0; index < 6; index += 1) {
        const data = JSON.stringify({ type: "test.blob", at: Date.now(), text: "x".repeat(200_000) });
        state.storage.sql.exec(
          "INSERT INTO bot_events (event_type, data_json, created_at) VALUES (?, ?, ?)",
          "test.blob",
          data,
          Date.now(),
        );
      }
    });
    const overBytes = await watch(0, big.botId);
    expect(overBytes.resetRequired).toBe(true);
    expect(overBytes.reason).toBe("replay_limit_bytes");
    expect(overBytes.events).toEqual([]);
    expect(overBytes.latestSeq).toBe(6);
  });

  it("v2: a bot without a cursor tails from the high watermark and still receives new live events", async () => {
    const bot = await setupBot("v2-tail", "Old reply");
    const first = await send(bot, "Old message");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const high = Math.max(...(await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq));

    const stream = await openAppStream({}, { v: 2 });
    const caught = await waitForCaughtUp(stream, bot.botId);
    expect(caught).toEqual({ type: "caught_up", botId: bot.botId, latestSeq: high, resetRequired: false });
    // No old rows were replayed for this bot.
    expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);

    await scriptBot(bot, [{ kind: "text", text: "New live reply" }]);
    const second = await send(bot, "New live message");
    expect(second.accepted).toBe(true);
    if (!second.accepted) return;
    await waitUntil(async () =>
      stream
        .botEvents()
        .some(
          (event) =>
            event.type === "run.finished" && event.runId === second.run.id && event.status === "done",
        ),
    );
    const live = stream.botEvents().filter((event) => event.botId === bot.botId);
    expect(live.length).toBeGreaterThan(0);
    expect(live.every((event) => event.seq > high)).toBe(true);
    expect(live.some((event) => event.type === "session.message" && event.message.text === "New live reply")).toBe(true);
  });

  it("v2: explicit cursor replays only seq > cursor with caught_up and tolerates deleted gaps", async () => {
    const bot = await setupBot("v2-cursor", "Reply A");
    const first = await send(bot, "Message A");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const all = await bot.stub.listEvents(bot.botId, 0);
    const middle = all[Math.floor(all.length / 2)]!;
    await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM bot_events WHERE seq = ?", middle.seq);
    });
    const high = Math.max(...all.map((event) => event.seq));
    const cursor = all[0]!.seq;
    const stream = await openAppStream({ [bot.botId]: cursor }, { v: 2 });
    const caught = await waitForCaughtUp(stream, bot.botId);
    expect(caught.resetRequired).toBe(false);
    expect(caught.latestSeq).toBe(high);
    const replayed = stream.botEvents().filter((event) => event.botId === bot.botId);
    expect(replayed.map((event) => event.seq)).toEqual(
      all.filter((event) => event.seq > cursor && event.seq !== middle.seq).map((event) => event.seq),
    );
    expect(replayed.some((event) => event.seq === middle.seq)).toBe(false);

    // Delete the next row the bot would allocate, then append a live event:
    // the jump above the cursor is a normal gap in v2 and must be delivered
    // without any reset frame.
    await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM bot_events WHERE seq = ?", high + 1);
      state.storage.sql.exec(
        "INSERT INTO bot_events (event_type, data_json, created_at) VALUES (?, ?, ?)",
        "test.live",
        JSON.stringify({ type: "test.live", at: Date.now(), text: "gap-live" }),
        Date.now(),
      );
    });
    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) =>
      (instance as unknown as { setAppWatch(enabled: boolean): Promise<void> }).setAppWatch(true),
    );
    await scriptBot(bot, [{ kind: "text", text: "Reply B" }]);
    const second = await send(bot, "Message B");
    expect(second.accepted).toBe(true);
    if (!second.accepted) return;
    await waitUntil(async () =>
      stream.botEvents().some((event) => event.type === "run.finished" && event.runId === second.run.id),
    );
    const after = stream.botEvents().filter((event) => event.botId === bot.botId);
    expect(after.some((event) => event.seq === high + 2)).toBe(true);
    const frames = await stream.waitFor((messages) =>
      messages.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          (message as { type?: string; botId?: string }).type === "caught_up" &&
          (message as { botId?: string }).botId === bot.botId,
      ),
    );
    expect(frames.filter((frame) => (frame as CaughtUpFrame).resetRequired)).toEqual([]);
  });

  it("v1 legacy still replays from zero with no v2 control frames", async () => {
    const bot = await setupBot("v1-legacy", "Legacy reply");
    const first = await send(bot, "Legacy message");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const all = await bot.stub.listEvents(bot.botId, 0);
    const legacy = await openAppStream({}, {});
    await legacy.waitReady();
    const legacyEvents = legacy.botEvents().filter((event) => event.botId === bot.botId);
    expect(legacyEvents.map((event) => event.seq)).toEqual(all.map((event) => event.seq));
    expect(
      legacy
        .appEvents()
        .some((frame) => (frame as unknown as { type: string }).type === "caught_up"),
    ).toBe(false);
  });

  it("v2 reset: cursor ahead of the high watermark emits caught_up reset and then accepts new low-seq events", async () => {
    const bot = await setupBot("v2-reset-ahead", "After reset reply");
    const first = await send(bot, "Before reset");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const high = Math.max(...(await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq));
    const stream = await openAppStream({ [bot.botId]: high + 50 }, { v: 2 });
    const caught = await waitForCaughtUp(stream, bot.botId);
    expect(caught).toEqual({
      type: "caught_up",
      botId: bot.botId,
      latestSeq: high,
      resetRequired: true,
      reason: "cursor_ahead",
    });
    expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);
    await scriptBot(bot, [{ kind: "text", text: "After reset reply" }]);
    const second = await send(bot, "After reset");
    expect(second.accepted).toBe(true);
    if (!second.accepted) return;
    await waitUntil(async () =>
      stream
        .botEvents()
        .some(
          (event) =>
            event.type === "run.finished" && event.runId === second.run.id && event.status === "done",
        ),
    );
    expect(stream.botEvents().every((event) => event.seq > high)).toBe(true);
  });

  it("v2 reset: replay above 500 rows emits one caught_up reset with the authoritative high watermark", async () => {
    const bot = await setupBot("v2-reset-limit", "unused");
    await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
      for (let index = 0; index < 510; index += 1) {
        state.storage.sql.exec(
          "INSERT INTO bot_events (event_type, data_json, created_at) VALUES (?, ?, ?)",
          "test.tick",
          JSON.stringify({ type: "test.tick", at: Date.now() }),
          Date.now(),
        );
      }
    });
    const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
    const caught = await waitForCaughtUp(stream, bot.botId);
    expect(caught).toEqual({
      type: "caught_up",
      botId: bot.botId,
      latestSeq: 510,
      resetRequired: true,
      reason: "replay_limit_events",
    });
    expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const resets = stream
      .appEvents()
      .filter((frame) => (frame as unknown as { type: string }).type === "caught_up" && (frame as unknown as { botId: string }).botId === bot.botId);
    expect(resets).toHaveLength(1);
  });

  it("v2: per-bot catch-up retries stop after 3 retries and report catch_up_unavailable", async () => {
    const bot = await setupBot("v2-exhaust", "unused");
    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(99);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
    };
    await hub.setAppRetryDelayForTests(15);
    const remaining = async () =>
      runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        const row = state.storage.sql
          .exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = ?", "test_app_watch_fail")
          .toArray()[0];
        return Number(row?.v ?? "0");
      });
    try {
      const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
      await stream.waitReady();
      const caught = await waitForCaughtUp(stream, bot.botId);
      expect(caught.resetRequired).toBe(true);
      expect(caught.reason).toBe("catch_up_unavailable");
      expect(caught.latestSeq).toBeNull();
      // Initial attempt + at most 3 retries = 4 calls, then the socket stops.
      expect(await remaining()).toBe(95);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(await remaining()).toBe(95);
    } finally {
      await hub.setAppRetryDelayForTests(null);
    }
  });

  it("F358-1: v2 pending buffer overflow during slow catch-up triggers authoritative reset instead of silently losing dropped events", async () => {
    const bot = await setupBot("v2-overflow-reset", "Initial reply.");
    const first = await send(bot, "Initial");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const initialHigh = Math.max(
      ...(await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq),
    );

    const hub = hubStub() as unknown as {
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as BotDO).setAppWatchDelayForTests(220);
    });
    try {
      const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
      // Wait until pass 1 has taken its SQLite snapshot at initialHigh and is delayed.
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Persist 1,050 new events in BotDO and publish them live while the bot
      // is still in pendingBots, overflowing APP_PENDING_PER_BOT_LIMIT (1,000)
      // so the oldest 50 live events (initialHigh+1..initialHigh+50) are evicted.
      const overflowCount = 1_050;
      const burstEvents: ApiEvent[] = [];
      await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        const now = Date.now();
        for (let i = 0; i < overflowCount; i += 1) {
          const payload = {
            type: "run.delta",
            sessionId: bot.sessionId,
            runId: "run_burst",
            text: `b${i}`,
            at: now,
          };
          state.storage.sql.exec(
            "INSERT INTO bot_events (event_type, data_json, created_at) VALUES (?, ?, ?)",
            "run.delta",
            JSON.stringify(payload),
            now,
          );
        }
      });
      for (let i = 1; i <= overflowCount; i += 1) {
        burstEvents.push({
          seq: initialHigh + i,
          botId: bot.botId,
          at: Date.now(),
          type: "run.delta",
          sessionId: bot.sessionId,
          runId: "run_burst",
          text: `b${i - 1}`,
        } as ApiEvent);
      }
      await hub.publishBotEvents({ botId: bot.botId, events: burstEvents });

      const caught = await waitForCaughtUp(stream, bot.botId);
      const expectedLatest = initialHigh + overflowCount;
      expect(caught).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: expectedLatest,
        resetRequired: true,
        reason: "replay_limit_events",
      });
      // None of the gapped burst events (<= expectedLatest) should have been
      // silently flushed as if contiguous.
      expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);

      // Subsequent post-reset events (> expectedLatest) still deliver in order.
      await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
        (instance as unknown as BotDO).setAppWatchDelayForTests(null);
      });
      await scriptBot(bot, [{ kind: "text", text: "Post-overflow reply." }]);
      const after = await send(bot, "After overflow");
      expect(after.accepted).toBe(true);
      if (!after.accepted) return;
      await waitUntil(async () =>
        stream
          .botEvents()
          .some(
            (event) =>
              event.type === "run.finished" &&
              event.runId === after.run.id &&
              event.status === "done",
          ),
      );
      const delivered = stream.botEvents().filter((event) => event.botId === bot.botId);
      expect(delivered.every((event) => event.seq > expectedLatest)).toBe(true);
      assertOrderedPerBot(delivered);
    } finally {
      await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
        (instance as unknown as BotDO).setAppWatchDelayForTests(null);
      });
    }
  });

  it("F358-1: v2 pending buffer overflow re-catches up and delivers evicted durable events in order when surviving rows fit within the cap", async () => {
    const bot = await setupBot("v2-overflow-recatchup", "First reply.");
    const first = await send(bot, "First");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const initialHigh = Math.max(
      ...(await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq),
    );

    const hub = hubStub() as unknown as {
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as BotDO).setAppWatchDelayForTests(220);
    });
    try {
      const stream = await openAppStream({ [bot.botId]: initialHigh }, { v: 2 });
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Persist 5 durable session.message events right after initialHigh (which
      // WILL be evicted from the 1,000-entry pending buffer), followed by 1,045
      // ephemeral delta rows that are deleted (pruned) in SQLite, leaving only
      // the 5 durable rows surviving while high watermark reaches initialHigh+1050.
      const durableCount = 5;
      const ephemeralCount = 1_045;
      const totalBurst = durableCount + ephemeralCount;
      const burstEvents: ApiEvent[] = [];
      const now = Date.now();
      await runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        for (let i = 1; i <= durableCount; i += 1) {
          const payload = {
            type: "session.message",
            sessionId: bot.sessionId,
            at: now,
            message: {
              id: `msg_durable_${i}`,
              sessionId: bot.sessionId,
              role: "assistant",
              text: `Durable ${i}`,
              createdAt: now + i,
            },
          };
          state.storage.sql.exec(
            "INSERT INTO bot_events (event_type, data_json, created_at) VALUES (?, ?, ?)",
            "session.message",
            JSON.stringify(payload),
            now,
          );
        }
        for (let i = 1; i <= ephemeralCount; i += 1) {
          const payload = {
            type: "run.delta",
            sessionId: bot.sessionId,
            runId: "run_ephemeral",
            text: `d${i}`,
            at: now,
          };
          state.storage.sql.exec(
            "INSERT INTO bot_events (event_type, data_json, created_at) VALUES (?, ?, ?)",
            "run.delta",
            JSON.stringify(payload),
            now,
          );
        }
        state.storage.sql.exec(
          "DELETE FROM bot_events WHERE seq > ?",
          initialHigh + durableCount,
        );
      });
      for (let i = 1; i <= durableCount; i += 1) {
        burstEvents.push({
          seq: initialHigh + i,
          botId: bot.botId,
          at: now,
          type: "session.message",
          sessionId: bot.sessionId,
          message: {
            id: `msg_durable_${i}`,
            sessionId: bot.sessionId,
            role: "assistant",
            text: `Durable ${i}`,
            createdAt: now + i,
          },
        } as ApiEvent);
      }
      for (let i = durableCount + 1; i <= totalBurst; i += 1) {
        burstEvents.push({
          seq: initialHigh + i,
          botId: bot.botId,
          at: now,
          type: "run.delta",
          sessionId: bot.sessionId,
          runId: "run_ephemeral",
          text: `d${i}`,
        } as ApiEvent);
      }
      await hub.publishBotEvents({ botId: bot.botId, events: burstEvents });

      const caught = await waitForCaughtUp(stream, bot.botId);
      const expectedLatest = initialHigh + totalBurst;
      expect(caught).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: expectedLatest,
        resetRequired: false,
      });

      // Every evicted durable event (initialHigh+1..initialHigh+5) was recovered
      // by the second catch-up pass in exact order with no duplicates.
      const delivered = stream.botEvents().filter((event) => event.botId === bot.botId);
      assertOrderedPerBot(delivered);
      const durableIds = delivered
        .filter(
          (event): event is Extract<ApiEvent, { type: "session.message" }> =>
            event.type === "session.message",
        )
        .map((event) => event.message.id);
      expect(durableIds).toEqual([
        "msg_durable_1",
        "msg_durable_2",
        "msg_durable_3",
        "msg_durable_4",
        "msg_durable_5",
      ]);

      // Subsequent live events > expectedLatest still arrive cleanly.
      const postEvent = {
        seq: expectedLatest + 1,
        botId: bot.botId,
        at: Date.now(),
        type: "session.message",
        sessionId: bot.sessionId,
        message: {
          id: "msg_after_burst",
          sessionId: bot.sessionId,
          role: "assistant",
          text: "After burst",
          createdAt: Date.now(),
        },
      } as ApiEvent;
      await hub.publishBotEvents({ botId: bot.botId, events: [postEvent] });
      await waitUntil(async () =>
        stream
          .botEvents()
          .some(
            (event) =>
              event.type === "session.message" && event.message.id === "msg_after_burst",
          ),
      );
      assertOrderedPerBot(stream.botEvents().filter((event) => event.botId === bot.botId));
    } finally {
      await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
        (instance as unknown as BotDO).setAppWatchDelayForTests(null);
      });
    }
  });

  it("F358-1: v2 overflow during failing retries drops the gapped buffer on exhaustion and falls back to pending_overflow when bounded passes cannot catch up", async () => {
    // Part A: retries exhaust after buffer overflow -> catch_up_unavailable, gapped buffer dropped,
    // bot stays in retryable unavailable state (no blind delivery), and recovers once BotDO is back.
    const bot = await setupBot("v2-overflow-exhaust", "unused");
    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(99);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
      setAppRecoveryDelayForTests(ms: number | null): void;
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await hub.setAppRetryDelayForTests(20);
    await hub.setAppRecoveryDelayForTests(40);
    try {
      const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
      const overflowBatch: ApiEvent[] = Array.from({ length: 1_050 }, (_, idx) => ({
        seq: idx + 1,
        botId: bot.botId,
        at: Date.now(),
        type: "run.delta",
        sessionId: bot.sessionId,
        runId: "run_fail_burst",
        text: `f${idx}`,
      })) as ApiEvent[];
      await hub.publishBotEvents({ botId: bot.botId, events: overflowBatch });

      const caught = await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_unavailable",
      );
      expect(caught).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: null,
        resetRequired: true,
        reason: "catch_up_unavailable",
      });
      // Incomplete gapped buffer was dropped rather than flushed across the gap.
      expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);

      // While BotDO is still unavailable, a subsequent live event is buffered
      // (not blindly delivered or used to advance the Hub cursor).
      const nextLive = {
        seq: 1_051,
        botId: bot.botId,
        at: Date.now(),
        type: "run.delta",
        sessionId: bot.sessionId,
        runId: "run_post_exhaust",
        text: "alive",
      } as ApiEvent;
      await hub.publishBotEvents({ botId: bot.botId, events: [nextLive] });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);

      // Once BotDO becomes healthy again, the scheduled recovery probe emits an
      // authoritative reset frame and then flushes buffered events > latestSeq.
      await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
        (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(0);
      });
      const recovered = await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_recovered",
      );
      expect(recovered).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: 0,
        resetRequired: true,
        reason: "catch_up_recovered",
      });
      await waitUntil(async () =>
        stream.botEvents().some((event) => event.botId === bot.botId && event.seq === 1_051),
      );
    } finally {
      await hub.setAppRetryDelayForTests(null);
      await hub.setAppRecoveryDelayForTests(null);
    }

    // Part B: droppedSeq stays above latestSeq across all bounded overflow passes -> pending_overflow reset.
    const bot2 = await setupBot("v2-overflow-bounded", "unused");
    await runInDurableObject(rawBotStub(bot2.botId) as never, (instance) => {
      (instance as unknown as BotDO).setAppWatchDelayForTests(60);
    });
    try {
      const stream2 = await openAppStream({ [bot2.botId]: 0 }, { v: 2 });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const syntheticBurst: ApiEvent[] = Array.from({ length: 1_050 }, (_, idx) => ({
        seq: idx + 1,
        botId: bot2.botId,
        at: Date.now(),
        type: "run.delta",
        sessionId: bot2.sessionId,
        runId: "run_synth",
        text: `s${idx}`,
      })) as ApiEvent[];
      await hub.publishBotEvents({ botId: bot2.botId, events: syntheticBurst });

      const caught2 = await waitForCaughtUp(stream2, bot2.botId);
      expect(caught2).toEqual({
        type: "caught_up",
        botId: bot2.botId,
        latestSeq: null,
        resetRequired: true,
        reason: "pending_overflow",
      });
      expect(stream2.botEvents().filter((event) => event.botId === bot2.botId)).toEqual([]);
      const liveAfter = {
        seq: 1_051,
        botId: bot2.botId,
        at: Date.now(),
        type: "run.delta",
        sessionId: bot2.sessionId,
        runId: "run_synth_after",
        text: "after",
      } as ApiEvent;
      await hub.publishBotEvents({ botId: bot2.botId, events: [liveAfter] });
      await waitUntil(async () =>
        stream2.botEvents().some((event) => event.botId === bot2.botId && event.seq === 1_051),
      );
    } finally {
      await runInDurableObject(rawBotStub(bot2.botId) as never, (instance) => {
        (instance as unknown as BotDO).setAppWatchDelayForTests(null);
      });
    }
  });

  it("F358-2: v2 exhausted catch-up stays retryable without blindly advancing cursor, then recovers authoritatively via backoff probe when BotDO returns", async () => {
    const bot = await setupBot("v2-retryable-recover", "Initial reply");
    const first = await send(bot, "Initial message");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const persistedHigh = Math.max(
      ...(await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq),
    );

    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(99);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
      setAppRecoveryDelayForTests(ms: number | null): void;
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await hub.setAppRetryDelayForTests(15);
    await hub.setAppRecoveryDelayForTests(40);
    try {
      const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
      await stream.waitReady();

      const unavailable = await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_unavailable",
      );
      expect(unavailable).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: null,
        resetRequired: true,
        reason: "catch_up_unavailable",
      });

      // While BotDO is still failing, publishing a live event must NOT be
      // delivered unguarded or blindly advance the Hub cursor.
      const staleLive = {
        seq: persistedHigh,
        botId: bot.botId,
        at: Date.now(),
        type: "run.delta",
        sessionId: bot.sessionId,
        runId: "run_stale_live",
        text: "should-be-dropped-at-reset",
      } as ApiEvent;
      const newerLive = {
        seq: persistedHigh + 1,
        botId: bot.botId,
        at: Date.now(),
        type: "run.delta",
        sessionId: bot.sessionId,
        runId: "run_newer_live",
        text: "should-flush-after-reset",
      } as ApiEvent;
      await hub.publishBotEvents({ botId: bot.botId, events: [staleLive, newerLive] });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);

      // BotDO becomes available again: the bounded recovery probe succeeds and
      // emits an authoritative reset with `latestSeq: persistedHigh`.
      await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
        (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(0);
      });
      const recovered = await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_recovered",
      );
      expect(recovered).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: persistedHigh,
        resetRequired: true,
        reason: "catch_up_recovered",
      });

      // Buffered event <= persistedHigh was pruned; buffered event > persistedHigh
      // was flushed right after the authoritative caught_up reset frame.
      await waitUntil(async () =>
        stream
          .botEvents()
          .some((event) => event.botId === bot.botId && event.seq === persistedHigh + 1),
      );
      const deliveredBeforeNewTurn = stream
        .botEvents()
        .filter((event) => event.botId === bot.botId);
      expect(deliveredBeforeNewTurn.map((event) => event.seq)).toEqual([persistedHigh + 1]);

      // Subsequent real live turns from BotDO also stream normally (app_watch
      // was re-enabled atomically by the recovery watchEventsAfter(null) call).
      await scriptBot(bot, [{ kind: "text", text: "Recovered live reply" }]);
      const second = await send(bot, "After recovery");
      expect(second.accepted).toBe(true);
      if (!second.accepted) return;
      await waitUntil(async () =>
        stream
          .botEvents()
          .some(
            (event) =>
              event.type === "session.message" &&
              event.message.text === "Recovered live reply",
          ),
      );
      assertOrderedPerBot(stream.botEvents().filter((event) => event.botId === bot.botId));

      // No duplicate catch_up_unavailable frames were spammed during recovery failures.
      const unavailableFrames = stream.messages.filter(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          (message as Partial<CaughtUpFrame>).type === "caught_up" &&
          (message as Partial<CaughtUpFrame>).botId === bot.botId &&
          (message as Partial<CaughtUpFrame>).reason === "catch_up_unavailable",
      );
      expect(unavailableFrames).toHaveLength(1);
    } finally {
      await hub.setAppRetryDelayForTests(null);
      await hub.setAppRecoveryDelayForTests(null);
    }
  });

  it("F358-2: client v2 re-sync on the same socket immediately retries an unavailable bot and recovers authoritatively", async () => {
    const bot = await setupBot("v2-resync-recover", "Initial reply");
    const first = await send(bot, "First message");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const persistedHigh = Math.max(
      ...(await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq),
    );

    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(99);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
      setAppRecoveryDelayForTests(ms: number | null): void;
    };
    await hub.setAppRetryDelayForTests(15);
    // Keep background recovery delay long so recovery is proven to come from explicit re-sync.
    await hub.setAppRecoveryDelayForTests(60_000);
    try {
      const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
      await stream.waitReady();
      const unavailable = await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_unavailable",
      );
      expect(unavailable.latestSeq).toBeNull();

      // BotDO comes back; client sends a v2 sync on the same socket.
      await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
        (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(0);
      });
      stream.send({ type: "sync", v: 2, cursors: {} });

      const recovered = await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_recovered",
      );
      expect(recovered).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: persistedHigh,
        resetRequired: true,
        reason: "catch_up_recovered",
      });
    } finally {
      await hub.setAppRetryDelayForTests(null);
      await hub.setAppRecoveryDelayForTests(null);
    }
  });

  it("F358-2 / N371-7: bounded recovery probes stop to allow hibernation, and Hub DO wake keeps socket open, preserves healthy bots, and probes unavailable bot", async () => {
    const badBot = await setupBot("v2-hibernate-unavailable", "Initial bad reply");
    const goodBot = await setupBot("v2-hibernate-healthy", "Initial good reply");
    const firstBad = await send(badBot, "Seed bad bot");
    expect(firstBad.accepted).toBe(true);
    if (!firstBad.accepted) return;
    await waitForFinished(badBot, firstBad.run.id);
    const badHigh = Math.max(
      ...(await badBot.stub.listEvents(badBot.botId, 0)).map((event) => event.seq),
    );

    await runInDurableObject(rawBotStub(badBot.botId) as never, (instance) => {
      (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(99);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
      setAppRecoveryDelayForTests(ms: number | null): void;
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await hub.setAppRetryDelayForTests(5);
    await hub.setAppRecoveryDelayForTests(2);
    const remaining = async () =>
      runInDurableObject(rawBotStub(badBot.botId) as never, (_instance, state) => {
        const row = state.storage.sql
          .exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = ?", "test_app_watch_fail")
          .toArray()[0];
        return Number(row?.v ?? "0");
      });
    try {
      const stream = await openAppStream({ [badBot.botId]: 0, [goodBot.botId]: 0 }, { v: 2 });
      let closedEvent: { code: number; reason: string } | null = null;
      stream.socket.addEventListener("close", (event) => {
        closedEvent = { code: event.code, reason: event.reason };
      });
      await stream.waitReady();
      await waitForCaughtUp(
        stream,
        badBot.botId,
        (frame) => frame.reason === "catch_up_unavailable",
      );

      // Wait for all 5 bounded recovery probes to run and stop (1 initial + 3 fast + 5 recovery = 9 calls).
      await waitUntil(async () => (await remaining()) === 90);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(await remaining()).toBe(90);

      // Evict the Hub DO cleanly; first wake while badBot is still failing.
      // Socket must STAY OPEN (no 1012 disconnect disturbing healthy bots).
      await evictDurableObject(hubStub() as never);
      await hubStub().listBots();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(closedEvent).toBeNull();

      // Healthy bot continues receiving live events on the same socket without reconnect.
      await scriptBot(goodBot, [{ kind: "text", text: "Healthy bot live after wake" }]);
      const goodTurn = await send(goodBot, "Ping healthy bot");
      expect(goodTurn.accepted).toBe(true);
      if (!goodTurn.accepted) return;
      await waitUntil(async () =>
        stream
          .botEvents()
          .some(
            (event) =>
              event.botId === goodBot.botId &&
              event.type === "session.message" &&
              event.message.text === "Healthy bot live after wake",
          ),
      );
      expect(closedEvent).toBeNull();

      // Now let badBot recover, evict again, and wake Hub DO: wake directly
      // probes the persisted unavailableBotIds and emits catch_up_recovered
      // on the same socket without closing it.
      await runInDurableObject(rawBotStub(badBot.botId) as never, (instance) => {
        (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(0);
      });
      await evictDurableObject(hubStub() as never);
      await hubStub().listBots();

      const recovered = await waitForCaughtUp(
        stream,
        badBot.botId,
        (frame) => frame.reason === "catch_up_recovered",
      );
      expect(recovered).toEqual({
        type: "caught_up",
        botId: badBot.botId,
        latestSeq: badHigh,
        resetRequired: true,
        reason: "catch_up_recovered",
      });
      expect(closedEvent).toBeNull();
    } finally {
      await hub.setAppRetryDelayForTests(null);
      await hub.setAppRecoveryDelayForTests(null);
    }
  });

  it("N371-1: live event from a recovered unavailable bot triggers immediate recovery probe well before long backoff", async () => {
    const bot = await setupBot("v2-live-prompt-recover", "Initial reply");
    const first = await send(bot, "Seed message");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const persistedHigh = Math.max(
      ...(await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq),
    );

    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(99);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
      setAppRecoveryDelayForTests(ms: number | null): void;
      setAppLiveRecoveryDebounceForTests(ms: number | null): void;
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await hub.setAppRetryDelayForTests(10);
    // Long backoff (3s) so recovery can only happen promptly via live-event trigger.
    await hub.setAppRecoveryDelayForTests(3_000);
    try {
      const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
      await stream.waitReady();
      await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_unavailable",
      );

      // BotDO recovers and pushes a live event while the 3s backoff timer is waiting.
      await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
        (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(0);
      });
      const startedAt = Date.now();
      const liveEvent = {
        seq: persistedHigh + 1,
        botId: bot.botId,
        at: Date.now(),
        type: "run.delta",
        sessionId: bot.sessionId,
        runId: "run_prompt_recover",
        text: "delivered-promptly",
      } as ApiEvent;
      await hub.publishBotEvents({ botId: bot.botId, events: [liveEvent] });

      const recovered = await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_recovered",
        1_500,
      );
      await waitUntil(
        async () =>
          stream
            .botEvents()
            .some((event) => event.botId === bot.botId && event.seq === persistedHigh + 1),
        1_500,
      );
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(1_500);
      expect(recovered).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: persistedHigh,
        resetRequired: true,
        reason: "catch_up_recovered",
      });
    } finally {
      await hub.setAppRetryDelayForTests(null);
      await hub.setAppRecoveryDelayForTests(null);
      await hub.setAppLiveRecoveryDebounceForTests(null);
    }
  });

  it("N371-1: burst of live events while BotDO still fails is debounced to at most one recovery probe per interval", async () => {
    const bot = await setupBot("v2-live-debounce", "unused");
    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(99);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
      setAppRecoveryDelayForTests(ms: number | null): void;
      setAppLiveRecoveryDebounceForTests(ms: number | null): void;
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await hub.setAppRetryDelayForTests(10);
    await hub.setAppRecoveryDelayForTests(5_000);
    await hub.setAppLiveRecoveryDebounceForTests(1_500);
    const remaining = async () =>
      runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        const row = state.storage.sql
          .exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = ?", "test_app_watch_fail")
          .toArray()[0];
        return Number(row?.v ?? "0");
      });
    try {
      const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
      await stream.waitReady();
      await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_unavailable",
      );
      // 1 initial + 3 fast retries = 4 failures so far (95 remaining).
      const beforeBurst = await remaining();
      expect(beforeBurst).toBe(95);

      // Push 6 separate live events sequentially while BotDO still fails.
      for (let i = 1; i <= 6; i += 1) {
        await hub.publishBotEvents({
          botId: bot.botId,
          events: [
            {
              seq: 100 + i,
              botId: bot.botId,
              at: Date.now(),
              type: "run.delta",
              sessionId: bot.sessionId,
              runId: "run_burst",
              text: `chunk-${i}`,
            } as ApiEvent,
          ],
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Only ONE debounced recovery probe should have executed across all 6 events.
      expect(await remaining()).toBe(beforeBurst - 1);
      expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);
    } finally {
      await hub.setAppRetryDelayForTests(null);
      await hub.setAppRecoveryDelayForTests(null);
      await hub.setAppLiveRecoveryDebounceForTests(null);
    }
  });

  it("N371-9: scheduled backoff probe still recovers after 5 failed live-event-triggered probes once live events stop", async () => {
    const bot = await setupBot("v2-live-probes-keep-backoff", "Initial reply");
    const first = await send(bot, "Seed message");
    expect(first.accepted).toBe(true);
    if (!first.accepted) return;
    await waitForFinished(bot, first.run.id);
    const persistedHigh = Math.max(
      ...(await bot.stub.listEvents(bot.botId, 0)).map((event) => event.seq),
    );

    await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
      (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(99);
    });
    const hub = hubStub() as unknown as {
      setAppRetryDelayForTests(ms: number | null): void;
      setAppRecoveryDelayForTests(ms: number | null): void;
      setAppLiveRecoveryDebounceForTests(ms: number | null): void;
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    await hub.setAppRetryDelayForTests(10);
    await hub.setAppRecoveryDelayForTests(400);
    await hub.setAppLiveRecoveryDebounceForTests(0);
    const remaining = async () =>
      runInDurableObject(rawBotStub(bot.botId) as never, (_instance, state) => {
        const row = state.storage.sql
          .exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = ?", "test_app_watch_fail")
          .toArray()[0];
        return Number(row?.v ?? "0");
      });
    try {
      const stream = await openAppStream({ [bot.botId]: 0 }, { v: 2 });
      await stream.waitReady();
      await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_unavailable",
      );
      // 1 initial + 3 fast retries = 4 failures so far (95 remaining).
      const afterExhaust = await remaining();
      expect(afterExhaust).toBe(95);

      // Trigger 5 live-event probes while BotDO is still failing. Each probe
      // must start a fresh bounded recovery cycle instead of exhausting the
      // 5-attempt scheduled backoff budget.
      for (let i = 1; i <= 5; i += 1) {
        const before = await remaining();
        await hub.publishBotEvents({
          botId: bot.botId,
          events: [
            {
              seq: persistedHigh + i,
              botId: bot.botId,
              at: Date.now(),
              type: "run.delta",
              sessionId: bot.sessionId,
              runId: "run_live_fail",
              text: `live-${i}`,
            } as ApiEvent,
          ],
        });
        await waitUntil(async () => (await remaining()) === before - 1);
        // Allow catchUpBot's finally block to clear catchUps and schedule the
        // next 400ms backoff timer before the next live event arrives.
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await remaining()).toBe(afterExhaust - 5);
      expect(stream.botEvents().filter((event) => event.botId === bot.botId)).toEqual([]);

      // Stop sending live events and let BotDO recover. A scheduled backoff
      // probe must still run and recover authoritatively without further events.
      await runInDurableObject(rawBotStub(bot.botId) as never, (instance) => {
        (instance as unknown as { failAppWatchTimesForTests(count: number): void }).failAppWatchTimesForTests(0);
      });
      const recovered = await waitForCaughtUp(
        stream,
        bot.botId,
        (frame) => frame.reason === "catch_up_recovered",
        2_000,
      );
      expect(recovered).toEqual({
        type: "caught_up",
        botId: bot.botId,
        latestSeq: persistedHigh,
        resetRequired: true,
        reason: "catch_up_recovered",
      });
      await waitUntil(
        async () =>
          stream
            .botEvents()
            .filter((event) => event.botId === bot.botId)
            .map((event) => event.seq).length === 5,
        1_500,
      );
      expect(
        stream
          .botEvents()
          .filter((event) => event.botId === bot.botId)
          .map((event) => event.seq),
      ).toEqual([
        persistedHigh + 1,
        persistedHigh + 2,
        persistedHigh + 3,
        persistedHigh + 4,
        persistedHigh + 5,
      ]);
    } finally {
      await hub.setAppRetryDelayForTests(null);
      await hub.setAppRecoveryDelayForTests(null);
      await hub.setAppLiveRecoveryDebounceForTests(null);
    }
  });
});
