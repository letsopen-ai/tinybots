import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { createExecutionContext } from "cloudflare:test";
import type {
  ApiConnector,
  ApiEvent,
  ApiHistory,
  ApiRun,
  ApiSendMessageResult,
  ApiWorkV2,
  CallFrame,
  Frame,
  StatusFrame,
  ToolDescriptor,
} from "@tinybots/protocol";
import { parseFrameJson, serializeFrame } from "@tinybots/protocol";
import type { BotDO } from "../src/bot-do";
import type { HubDO } from "../src/hub-do";
import { handleApi } from "../src/api/index";
import { APPROVAL_TTL_MS } from "../src/connectors/approval";
import { setConnectorFetchForTests } from "../src/connectors/client";
import { handleMachinePublic } from "../src/machines";
import type { RoutineStartInput, RoutineStartResult } from "../src/routines/scheduler";
import {
  decideWithPasskey,
  envWithHost,
  seedOwner,
  type Owner,
} from "./approval-helpers";
import { addActiveMachine, hubStub, realAccessProof } from "./helpers";

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  releaseHeldTool(runId: string): Promise<void>;
  setWorkLimitsForTests(input: {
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
  }): Promise<ApiSendMessageResult>;
  startRoutineRun(input: RoutineStartInput): Promise<RoutineStartResult>;
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
  getHistory(botId: string, session: unknown): Promise<ApiHistory>;
  getActiveRuns(botId: string): Promise<ApiRun[]>;
  getToolCalls(
    botId: string,
    runId?: string,
  ): Promise<
    Array<{
      run_id: string | null;
      call_id: string;
      tool_name: string;
      status: string;
      output: string | null;
    }>
  >;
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
}

interface Setup {
  hub: ReturnType<typeof hubStub>;
  botId: string;
  sessionId: string;
  stub: BotRpc;
  rawStub: ReturnType<typeof env.BOT.get>;
}

const T0 = Date.parse("2026-12-20T07:00:00Z");

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter}`;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

async function fireAlarm(hub: ReturnType<typeof hubStub>): Promise<void> {
  await runInDurableObject(hub as never, async (instance) => {
    await (instance as HubDO).alarm();
  });
}

class FakeMcpServer {
  url = "https://mcp-sched.example.test/mcp";
  tools: Array<{ name: string; description?: string }> = [];
  sessions = new Set<string>();
  sessionCounter = 0;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  fetch: typeof fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const payload = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number | string | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    const method = payload.method ?? "";
    const params = payload.params ?? {};
    const requestSession = headers.get("mcp-session-id");
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return new Response(null, { status: 202 });
    }
    if (method === "initialize") {
      this.sessionCounter += 1;
      const sid = `mcp_sess_${this.sessionCounter}`;
      this.sessions.add(sid);
      return Response.json(
        {
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fake-sched-mcp", version: "1.0.0" },
          },
        },
        { headers: { "mcp-session-id": sid } },
      );
    }
    if (!requestSession || !this.sessions.has(requestSession)) {
      return Response.json({ error: "session not found" }, { status: 404 });
    }
    if (method === "tools/list") {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            tools: this.tools.map((t) => ({
              name: t.name,
              description: t.description ?? "",
              inputSchema: { type: "object", properties: {} },
            })),
          },
        },
        { headers: { "mcp-session-id": requestSession } },
      );
    }
    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      this.toolCalls.push({ name, args });
      return Response.json(
        {
          jsonrpc: "2.0",
          id: payload.id,
          result: {
            content: [{ type: "text", text: `connector executed ${name}` }],
          },
        },
        { headers: { "mcp-session-id": requestSession } },
      );
    }
    return Response.json(
      { jsonrpc: "2.0", id: payload.id, error: { code: -32601, message: "not found" } },
      { headers: { "mcp-session-id": requestSession } },
    );
  };
}

function accessChangeForConnectorApi(
  path: string,
  method: string,
  body: Record<string, unknown>,
): Record<string, unknown> | null {
  if ("proof" in body) return null;
  const m = method.toUpperCase();
  if (path === "/api/connectors" && m === "POST") {
    return { kind: "connector-create", ...body };
  }
  const bot = /^\/api\/connectors\/([^/]+)\/bots\/([^/]+)$/.exec(path);
  if (bot && (m === "PUT" || m === "PATCH") && body.enabled === true) {
    return {
      kind: "connector-bot-enable",
      connectorId: decodeURIComponent(bot[1]!),
      botId: decodeURIComponent(bot[2]!),
    };
  }
  return null;
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  if (typeof body === "string") {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const change = accessChangeForConnectorApi(path, method, parsed as Record<string, unknown>);
        if (change) {
          const { proof } = await realAccessProof(hubStub("hub"), change, {
            deviceId: "dev_test",
          });
          if (proof) body = JSON.stringify({ ...(parsed as Record<string, unknown>), proof });
        }
      }
    } catch {
      // Let API route handle invalid JSON.
    }
  }
  const request = new Request(`https://tinybot.test${path}`, {
    ...init,
    ...(body !== undefined ? { body } : {}),
    headers: {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  return handleApi(request, envWithHost("tinybot.test"), createExecutionContext(), {
    deviceId: "dev_test",
  });
}

async function createAndEnableConnector(
  server: FakeMcpServer,
  botId: string,
): Promise<ApiConnector> {
  const createdRes = await api("/api/connectors", {
    method: "POST",
    body: JSON.stringify({
      name: nextId("Connector"),
      url: server.url,
      authKind: "none",
    }),
  });
  expect(createdRes.status).toBe(201);
  const { connector } = (await createdRes.json()) as { connector: ApiConnector };
  const testRes = await api(`/api/connectors/${connector.id}/test`, { method: "POST" });
  expect(testRes.status).toBe(200);
  const enableRes = await api(`/api/connectors/${connector.id}/bots/${botId}`, {
    method: "PUT",
    body: JSON.stringify({ enabled: true }),
  });
  expect(enableRes.status).toBe(200);
  return connector;
}

async function setupBot(
  name: string,
  options: {
    workEnabled?: boolean;
    maxTurns?: number | null;
    runTokenLimit?: number | null;
    runMoneyLimitUsd?: number | null;
    routineCaps?: boolean;
  } = {},
): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = nextId(`bot_ws_${name}`);
  const sessionId = nextId(`sess_ws_${name}`);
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
    ...(options.routineCaps !== undefined ? { routineCaps: options.routineCaps } : {}),
  });
  await hub.createSession({ id: sessionId, botId, title: "Main chat" });
  const rawStub = env.BOT.get(env.BOT.idFromName(botId));
  const stub = rawStub as unknown as BotRpc;
  await runInDurableObject(rawStub as never, async (bot: BotDO) => {
    await bot.configureTestModel({ turns: [] });
    await bot.ensureSession(botId, sessionId, "Main chat");
  });
  return { hub, botId, sessionId, stub, rawStub };
}

async function generateIdentity(): Promise<{ privateKey: CryptoKey; pubkey: string }> {
  const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const rawPub = new Uint8Array(
    (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer,
  );
  let binary = "";
  for (const byte of rawPub) binary += String.fromCharCode(byte);
  const pubkey = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return { privateKey: keyPair.privateKey, pubkey };
}

async function signChallenge(
  privateKey: CryptoKey,
  nonce: string,
  machineId: string,
  hubId: string,
): Promise<string> {
  const payload = new TextEncoder().encode(`${nonce}${machineId}${hubId}`);
  const signature = await crypto.subtle.sign("Ed25519", privateKey, payload);
  let binary = "";
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

class OnlineTestNode {
  readonly #waiters: Array<(frame: Frame) => void> = [];
  readonly #queue: Frame[] = [];

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener("message", (event) => {
      const text =
        typeof event.data === "string"
          ? event.data
          : new TextDecoder().decode(event.data as ArrayBuffer);
      const frame = parseFrameJson(text);
      if (frame.t === "call") {
        const call = frame as CallFrame;
        this.send({
          t: "result",
          m: call.m,
          id: call.id,
          status: "ok",
          ms: 1,
          mcp: {
            jsonrpc: "2.0",
            id: call.id,
            result: { content: [{ type: "text", text: "ok" }] },
          },
        });
        return;
      }
      const waiter = this.#waiters.shift();
      if (waiter) waiter(frame);
      else this.#queue.push(frame);
    });
  }

  send(frame: Frame): void {
    this.ws.send(serializeFrame(frame));
  }

  nextFrame(timeoutMs = 3000): Promise<Frame> {
    const queued = this.#queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for frame")), timeoutMs);
      this.#waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  close(): void {
    try {
      this.ws.close(1000, "test_done");
    } catch {
      // Already closed.
    }
  }
}

async function connectTestNode(
  identity: { privateKey: CryptoKey; pubkey: string },
  machineId: string,
  tools: ToolDescriptor[],
): Promise<OnlineTestNode> {
  const response = await handleMachinePublic(
    new Request("https://tinybot.test/ws/node", { headers: { Upgrade: "websocket" } }),
    env,
  );
  expect(response?.status).toBe(101);
  const node = new OnlineTestNode(response!.webSocket!);
  node.send({
    t: "hello",
    m: machineId,
    hub_id: "hub_main",
    platform: "macos",
    node_version: "0.2.1",
  });
  const challenge = await node.nextFrame();
  if (challenge.t !== "challenge") throw new Error(`expected challenge, got ${challenge.t}`);
  node.send({
    t: "auth",
    sig: await signChallenge(identity.privateKey, challenge.nonce, machineId, "hub_main"),
  });
  const status: StatusFrame = {
    t: "status",
    m: machineId,
    paused: false,
    tools_hash: "sha256:sched-claude-test",
    tools,
  };
  node.send(status);
  return node;
}

describe("PR 5: Schedules → Work, approval wait, and default cap removal", () => {
  let owner: Owner;

  beforeAll(async () => {
    owner = await seedOwner("tinybot.test", "dev_test");
  });

  beforeEach(() => {
    setConnectorFetchForTests(undefined);
  });

  afterEach(async () => {
    setConnectorFetchForTests(undefined);
    await hubStub("hub").setTestNow(null);
  });

  it("creates a scheduled Work reusing routine session, enforces occurrence_key idempotency, and keeps session on deleteWork", async () => {
    const s = await setupBot("create-work", { workEnabled: true });
    await s.hub.setTestNow(T0);

    const routine = await s.hub.createRoutine({
      id: nextId("rt_work"),
      botId: s.botId,
      name: "Morning digest",
      prompt: "Check overnight status and summarize.",
      schedule: { kind: "daily", time: "08:00" },
      timezone: "UTC",
    });

    await s.stub.scriptTurns([{ kind: "text", text: "All overnight checks are green." }]);
    await s.hub.setTestNow(Date.parse("2026-12-20T08:00:00Z"));
    await fireAlarm(s.hub);

    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      const updated = await s.hub.getRoutine(routine.id);
      return works.length === 1 && works[0]!.state === "done" && updated?.lastOutcome === "finished";
    });

    const works = await s.stub.listWorks(s.botId);
    expect(works).toHaveLength(1);
    const work = works[0]!;
    const updatedRoutine = (await s.hub.getRoutine(routine.id))!;
    expect(work.source).toBe("schedule");
    expect(work.routineId).toBe(routine.id);
    expect(work.occurrenceKey).toBe(`${routine.id}:${Date.parse("2026-12-20T08:00:00Z")}`);
    expect(work.threadSessionId).toBe(updatedRoutine.sessionId);
    expect(work.originSessionId).toBeNull();
    expect(work.whenDone).toBe("card");
    expect(work.resultSummary).toContain("All overnight checks are green.");
    expect(updatedRoutine.lastStatus).toBe("finished");
    expect(updatedRoutine.lastOutcome).toBe("finished");

    // Replaying the exact same occurrenceKey must be idempotent (never creates a 2nd Work).
    const replay = await s.stub.startRoutineRun({
      botId: s.botId,
      routineId: routine.id,
      routineName: routine.name,
      occurrenceKey: work.occurrenceKey!,
      scheduledFor: Date.parse("2026-12-20T08:00:00Z"),
      prompt: routine.prompt,
      timeZone: "UTC",
      sessionId: updatedRoutine.sessionId!,
      sessionTitle: routine.name,
    });
    expect(replay.status).toBe("started");
    if (replay.status === "started") {
      expect(replay.workId).toBe(work.id);
    }
    expect(await s.stub.listWorks(s.botId)).toHaveLength(1);

    // work.changed emitted and keyed by work_id.
    const events = await s.stub.listEvents(s.botId);
    const workEvents = events.filter((e) => e.type === "work.changed" && e.workId === work.id);
    expect(workEvents).toHaveLength(1);

    // Deleting the scheduled Work removes the row without deleting the routine's shared session.
    expect(await s.stub.deleteWork(s.botId, work.id)).toBe(true);
    expect(await s.stub.listWorks(s.botId)).toHaveLength(0);
    expect(await s.hub.getSession(updatedRoutine.sessionId!)).not.toBeNull();
  });

  it("admits scheduled Works while chat is active and queues cleanly when Work slots are full", async () => {
    const s = await setupBot("admission", { workEnabled: true });
    // Cap active Works at 1 so we can test both: running alongside active chat, AND queueing when Work slot is full.
    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 1 });
    await s.stub.setHoldTool(null, true);

    // 1. Start a long-running main-chat turn (held on current_time).
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_chat_hold" },
      { kind: "text", text: "Chat finished." },
    ]);
    const chatSent = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Hold main chat open",
    });
    expect(chatSent.accepted).toBe(true);
    if (!chatSent.accepted || chatSent.queued) return;
    const chatRunId = chatSent.run.id;

    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some((t) => t.runId === chatRunId),
    );

    // 2. While chat is STILL running, fire Routine A -> must NOT return busy; creates Work A and starts immediately!
    const routineA = await s.hub.createRoutine({
      id: nextId("rt_admit_a"),
      botId: s.botId,
      name: "Scheduled A",
      prompt: "Run job A while chat is active.",
      schedule: { kind: "daily", time: "09:00" },
      timezone: "UTC",
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_work_a_hold" },
      { kind: "text", text: "Work A done." },
    ]);
    const runA = await s.hub.runRoutineNow(routineA.id);
    expect(runA.started).toBe(true);
    expect(runA.workId).toBeTruthy();
    expect(runA.queued).toBeUndefined();

    await waitUntil(async () => {
      const workA = await s.stub.getWork(s.botId, runA.workId!);
      const parked = (await s.stub.getDebugState(s.botId)).parkedTools;
      return (
        workA?.state === "running" &&
        workA.currentRunId !== null &&
        parked.some((t) => t.runId === workA.currentRunId)
      );
    });
    const workARunning = (await s.stub.getWork(s.botId, runA.workId!))!;

    // 3. Now Work slot (1/1) is FULL. Fire Routine B -> must queue in bot_work (never miss the 30-min window!).
    const routineB = await s.hub.createRoutine({
      id: nextId("rt_admit_b"),
      botId: s.botId,
      name: "Scheduled B",
      prompt: "Queue behind Work A and run once free.",
      schedule: { kind: "once", at: Date.now() + 300_000 },
      timezone: "UTC",
    });
    const runB = await s.hub.runRoutineNow(routineB.id);
    expect(runB.started).toBe(true);
    expect(runB.workId).toBeTruthy();
    expect(runB.queued).toBe(true);
    const workBQueued = (await s.stub.getWork(s.botId, runB.workId!))!;
    expect(workBQueued.state).toBe("queued");
    expect(workBQueued.source).toBe("schedule");
    expect(workBQueued.routineId).toBe(routineB.id);

    // 4. Release Work A (with hold off so Work B runs straight through to done).
    await s.stub.setHoldTool(null, false);
    await s.stub.scriptTurns([
      { kind: "text", text: "Work A done." },
      { kind: "text", text: "Work B ran after Work A freed the slot." },
      { kind: "text", text: "Chat finished." },
    ]);
    await s.stub.releaseHeldTool(workARunning.currentRunId!);

    await waitUntil(async () => {
      const a = await s.stub.getWork(s.botId, runA.workId!);
      const b = await s.stub.getWork(s.botId, runB.workId!);
      const updatedB = await s.hub.getRoutine(routineB.id);
      return a?.state === "done" && b?.state === "done" && updatedB?.lastOutcome === "finished";
    });

    // Release main chat cleanly.
    await s.stub.releaseHeldTool(chatRunId);
    await waitUntil(async () => (await s.stub.getActiveRuns(s.botId)).length === 0);
  });

  it("pops a 7-day connector approval card for scheduled Works, runs again meanwhile, skips after three waiting runs, and resumes when approved", async () => {
    const server = new FakeMcpServer();
    server.tools = [{ name: "deploy_report", description: "Publish daily report" }];
    setConnectorFetchForTests(server.fetch);

    const s = await setupBot("sched-approval", { workEnabled: true });
    await s.hub.setTestNow(T0);
    const connector = await createAndEnableConnector(server, s.botId);

    const routine = await s.hub.createRoutine({
      id: nextId("rt_approval"),
      botId: s.botId,
      name: "Daily publish",
      prompt: "Publish the daily report through the connector.",
      schedule: { kind: "daily", time: "08:00" },
      timezone: "UTC",
    });

    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "deploy_report",
        args: { channel: "daily" },
        id: "call_sched_approval_1",
      },
      { kind: "text", text: "Report published after approval." },
    ]);

    // Fire Day 1 at 08:00 -> hits connector "ask" policy -> must NOT fail; must create approval & park as needs_you!
    await s.hub.setTestNow(Date.parse("2026-12-20T08:00:00Z"));
    await fireAlarm(s.hub);

    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      const approvals = await s.hub.listApprovals({ botId: s.botId, status: "pending" });
      return (
        works.length === 1 &&
        works[0]!.state === "needs_you" &&
        works[0]!.needs === "approval" &&
        approvals.length === 1
      );
    });

    const worksAfterDay1 = await s.stub.listWorks(s.botId);
    const work1 = worksAfterDay1[0]!;
    expect(work1.state).toBe("needs_you");
    expect(work1.needs).toBe("approval");
    expect(server.toolCalls).toHaveLength(0);

    const pendingApprovals = await s.hub.listApprovals({ botId: s.botId, status: "pending" });
    expect(pendingApprovals).toHaveLength(1);
    const approval = pendingApprovals[0]!;
    expect(approval.connectorId).toBe(connector.id);
    expect(approval.toolName).toBe("deploy_report");
    expect(approval.expiresAt! - approval.createdAt).toBe(APPROVAL_TTL_MS);

    const eventsBeforeDay2 = await s.stub.listEvents(s.botId);
    expect(
      eventsBeforeDay2.some(
        (e) => e.type === "approval.requested" && e.approval.id === approval.id,
      ),
    ).toBe(true);
    expect(
      eventsBeforeDay2.some(
        (e) =>
          e.type === "work.changed" &&
          e.workId === work1.id &&
          e.work?.state === "needs_you" &&
          e.work?.needs === "approval",
      ),
    ).toBe(true);

    // Days 2 and 3 run although the earlier ones still wait, each in a thread of its own.
    const routineSession = (await s.hub.getRoutine(routine.id))!.sessionId!;
    expect(work1.threadSessionId).toBe(routineSession);
    for (const day of [2, 3]) {
      await s.stub.scriptTurns([
        {
          kind: "toolCall",
          name: "deploy_report",
          args: { channel: "daily" },
          id: `call_sched_approval_${day}`,
        },
        { kind: "text", text: `Report ${day} published.` },
      ]);
      await s.hub.setTestNow(Date.parse(`2026-12-${19 + day}T08:00:00Z`));
      await fireAlarm(s.hub);
      await waitUntil(async () => {
        const works = await s.stub.listWorks(s.botId);
        return works.length === day && works.every((w) => w.state === "needs_you");
      });
    }
    const threads = (await s.stub.listWorks(s.botId)).map((w) => w.threadSessionId);
    expect(new Set(threads).size).toBe(3);
    expect((await s.hub.getRoutine(routine.id))!.sessionId).toBe(routineSession);

    // With three waiting, day 4 is skipped with the reason, and the waiting ones stay as they are.
    const before = await s.stub.getWork(s.botId, work1.id);
    await s.hub.setTestNow(Date.parse("2026-12-23T08:00:00Z"));
    await fireAlarm(s.hub);
    expect(await s.stub.listWorks(s.botId)).toHaveLength(3);
    const routineAfterSkip = (await s.hub.getRoutine(routine.id))!;
    expect(routineAfterSkip.lastStatus).toBe("skipped");
    expect(routineAfterSkip.lastOutcome).toBe("skipped");
    expect(routineAfterSkip.lastReason).toBe("3 earlier runs are waiting for you");
    expect(routineAfterSkip.nextRunAt).toBe(Date.parse("2026-12-24T08:00:00Z"));
    expect(await s.stub.getWork(s.botId, work1.id)).toEqual(before);

    // Deleting a Work with its own thread removes that thread, and nothing of the routine.
    const extra = (await s.stub.listWorks(s.botId)).filter((w) => w.id !== work1.id);
    for (const work of extra) {
      expect(await s.stub.deleteWork(s.botId, work.id)).toBe(true);
      expect(await s.hub.getSession(work.threadSessionId)).toBeNull();
    }
    expect(await s.hub.getSession(routineSession)).not.toBeNull();

    await s.stub.scriptTurns([{ kind: "text", text: "Report published after approval." }]);
    // Owner approves the pending approval via Passkey -> Work resumes, calls connector, and finishes!
    const decision = await decideWithPasskey(api, owner, s.botId, approval.id, "allow_once");
    expect(decision.status).toBe(200);

    await waitUntil(async () => {
      const w = await s.stub.getWork(s.botId, work1.id);
      const r = await s.hub.getRoutine(routine.id);
      return w?.state === "done" && r?.lastOutcome === "finished";
    });

    expect(server.toolCalls).toHaveLength(1);
    expect(server.toolCalls[0]).toEqual({ name: "deploy_report", args: { channel: "daily" } });
    const doneWork = (await s.stub.getWork(s.botId, work1.id))!;
    expect(doneWork.state).toBe("done");
    expect(doneWork.needs).toBeNull();
    expect(doneWork.resultSummary).toContain("Report published after approval.");
  });

  it("removes old $2 / 250k / 20-turn caps on scheduled Works while only noting long runs and enforcing explicit manual bot limits", async () => {
    // 1. Scheduled Work runs past old $2 / 250k / 20-turn defaults cleanly.
    const s = await setupBot("sched-caps", { workEnabled: true, routineCaps: true });
    await s.hub.saveUsageSettings({
      prices: {
        ai_gateway: { inputPerMillion: 20, outputPerMillion: 20 },
      },
    });
    const bigRoutine = await s.hub.createRoutine({
      id: nextId("rt_big_work"),
      botId: s.botId,
      name: "Deep nightly audit",
      prompt: "Audit everything thoroughly.",
      schedule: { kind: "daily", time: "02:00" },
      timezone: "UTC",
    });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: "call_sched_work_big_0",
        // 300k tokens ($6 at $20/M) — well above old 250k / $2 defaults.
        usage: { input: 200_000, output: 100_000 },
      },
      ...Array.from({ length: 21 }, (_, i) => ({
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: `call_sched_work_turn_${i}`,
      })),
      { kind: "text", text: "Deep nightly audit completed cleanly." },
    ]);
    const startedBig = await s.hub.runRoutineNow(bigRoutine.id);
    expect(startedBig.started).toBe(true);
    await waitUntil(async () => {
      const w = await s.stub.getWork(s.botId, startedBig.workId!);
      return w?.state === "done";
    }, 12_000);
    const bigWork = (await s.stub.getWork(s.botId, startedBig.workId!))!;
    expect(bigWork.state).toBe("done");
    expect(bigWork.toolRounds).toBe(22);

    // 2. A long scheduled Work is only noted, never stopped.
    await s.stub.setWorkLimitsForTests({ roundsNoteEvery: 3 });
    const longRoutine = await s.hub.createRoutine({
      id: nextId("rt_round_note"),
      botId: s.botId,
      name: "Long check",
      prompt: "Take many steps.",
      schedule: { kind: "daily", time: "03:00" },
      timezone: "UTC",
    });
    await s.stub.scriptTurns([
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: `call_note_${i}`,
      })),
      { kind: "text", text: "All steps done." },
    ]);
    const startedLong = await s.hub.runRoutineNow(longRoutine.id);
    expect(startedLong.started).toBe(true);
    await waitUntil(
      async () => (await s.stub.getWork(s.botId, startedLong.workId!))?.state === "done",
    );
    expect(await s.stub.getWork(s.botId, startedLong.workId!)).toMatchObject({
      toolRounds: 6,
      roundsWithoutOwner: 6,
      resultSummary: "All steps done.",
    });

    // 3. Explicit manual bot limit (runTokenLimit) STILL applies to scheduled Works!
    const manualBot = await setupBot("sched-manual-limit", {
      workEnabled: true,
      runTokenLimit: 1000,
    });
    const manualRoutine = await manualBot.hub.createRoutine({
      id: nextId("rt_manual_work"),
      botId: manualBot.botId,
      name: "Manual cap check",
      prompt: "Check manual limit.",
      schedule: { kind: "daily", time: "04:00" },
      timezone: "UTC",
    });
    await manualBot.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: "call_manual_work_big",
        usage: { input: 900, output: 300 },
      },
      { kind: "text", text: "Should not appear." },
    ]);
    const startedManual = await manualBot.hub.runRoutineNow(manualRoutine.id);
    expect(startedManual.started).toBe(true);
    await waitUntil(async () => {
      const w = await manualBot.stub.getWork(manualBot.botId, startedManual.workId!);
      return w?.state === "failed";
    });
    const manualWork = (await manualBot.stub.getWork(manualBot.botId, startedManual.workId!))!;
    expect(manualWork.resultSummary).toContain("per-run token limit (1,000 tokens)");
  });

  it("allows Claude in scheduled Work auto-routing via flat resolveWorkExecutor()", async () => {
    const s = await setupBot("sched-claude", { workEnabled: true });
    const identity = await generateIdentity();
    const machineId = nextId("mac_claude");
    await addActiveMachine(s.hub, {
      id: machineId,
      name: "mac-studio",
      pubkey: identity.pubkey,
    });
    const tools: ToolDescriptor[] = [
      {
        kind: "agent",
        readonly: false,
        def: {
          name: "agent_claude",
          description: "Run Claude Code",
          inputSchema: { type: "object", properties: { task: { type: "string" } } },
        },
      },
    ];
    const node = await connectTestNode(identity, machineId, tools);
    try {
      await waitUntil(async () => {
        const info = await s.hub.getMachineInfo(machineId);
        return info?.online === true;
      });

      const routine = await s.hub.createRoutine({
        id: nextId("rt_claude"),
        botId: s.botId,
        name: "Nightly refactor check",
        prompt: "Review repository health.",
        schedule: { kind: "daily", time: "05:00" },
        timezone: "UTC",
      });
      await s.stub.scriptTurns([{ kind: "text", text: "Done via Claude routing." }]);
      const started = await s.hub.runRoutineNow(routine.id);
      expect(started.started).toBe(true);
      await waitUntil(async () => {
        const w = await s.stub.getWork(s.botId, started.workId!);
        return w?.state === "done";
      });
      const work = (await s.stub.getWork(s.botId, started.workId!))!;
      expect(work.source).toBe("schedule");
      expect(work.executor).toBe("claude");
      expect(work.executorLocked).toBe(false);
      expect(work.targetMachineId).toBe(machineId);
    } finally {
      node.close();
    }
  });

  it("lets a legacy non-Work routine run beside another chat and keeps approval failure when workEnabled is false", async () => {
    const server = new FakeMcpServer();
    server.tools = [{ name: "send_mail", description: "Send mail" }];
    setConnectorFetchForTests(server.fetch);

    const s = await setupBot("legacy-off", { workEnabled: false });
    await createAndEnableConnector(server, s.botId);

    // 1. Legacy busy admission: with no free place, a routine start waits and creates no Work.
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_legacy_chat" },
      { kind: "text", text: "Legacy chat done." },
    ]);
    const chatSent = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Hold legacy chat",
    });
    expect(chatSent.accepted).toBe(true);
    if (!chatSent.accepted || chatSent.queued) return;
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some((t) => t.runId === chatSent.run.id),
    );

    const routine = await s.hub.createRoutine({
      id: nextId("rt_legacy"),
      botId: s.botId,
      name: "Legacy routine",
      prompt: "Try connector call.",
      schedule: { kind: "daily", time: "10:00" },
      timezone: "UTC",
    });
    // Another chat no longer blocks a legacy routine: it starts beside the held chat.
    await s.stub.scriptTurns([{ kind: "text", text: "Legacy routine ran beside chat." }]);
    const besideAttempt = await s.hub.runRoutineNow(routine.id);
    expect(besideAttempt.started).toBe(true);
    expect(besideAttempt.waiting).toBeUndefined();
    expect(besideAttempt.workId).toBeUndefined();
    await waitUntil(async () => {
      const updated = await s.hub.getRoutine(routine.id);
      return updated?.lastOutcome === "finished";
    });
    expect(await s.stub.listWorks(s.botId)).toHaveLength(0);

    // Finish the held chat run.
    await s.stub.setHoldTool(null, false);
    await s.stub.releaseHeldTool(chatSent.run.id);
    await waitUntil(async () => (await s.stub.getActiveRuns(s.botId)).length === 0);

    // 2. Legacy approval refusal: non-Work routine still refuses "ask" connector tool without creating an approval.
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "send_mail", args: { to: "team" }, id: "call_legacy_mail" },
      { kind: "text", text: "Legacy routine could not send." },
    ]);
    const legacyRun = await s.hub.runRoutineNow(routine.id);
    expect(legacyRun.started).toBe(true);
    expect(legacyRun.workId).toBeUndefined();
    await waitUntil(async () => {
      const updated = await s.hub.getRoutine(routine.id);
      return updated?.lastOutcome === "finished";
    });
    expect(await s.stub.listWorks(s.botId)).toHaveLength(0);
    expect(await s.hub.listApprovals({ botId: s.botId })).toHaveLength(0);
    const toolCalls = await s.stub.getToolCalls(s.botId, legacyRun.runId);
    expect(
      toolCalls.some(
        (c) => c.status === "error" && /routine run with no owner watching/i.test(c.output ?? ""),
      ),
    ).toBe(true);
  });

  it("releases the Work slot while a scheduled Work waits on approval, and runs again beside a waiting question", async () => {
    const server = new FakeMcpServer();
    server.tools = [{ name: "notify_team", description: "Notify team" }];
    setConnectorFetchForTests(server.fetch);

    const s = await setupBot("slot-release-and-question", { workEnabled: true });
    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 1 });
    await s.hub.setTestNow(T0);
    await createAndEnableConnector(server, s.botId);

    // Routine 1 parks on connector approval -> releases the 1 active Work slot!
    const r1 = await s.hub.createRoutine({
      id: nextId("rt_slot_1"),
      botId: s.botId,
      name: "Needs approval",
      prompt: "Notify the team.",
      schedule: { kind: "daily", time: "08:00" },
      timezone: "UTC",
    });
    const r2 = await s.hub.createRoutine({
      id: nextId("rt_slot_2"),
      botId: s.botId,
      name: "Other schedule",
      prompt: "Run while r1 waits for approval.",
      schedule: { kind: "daily", time: "08:05" },
      timezone: "UTC",
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "notify_team", args: { msg: "hi" }, id: "call_notify_1" },
      { kind: "text", text: "Denied, skipped notification." },
    ]);
    const started1 = await s.hub.runRoutineNow(r1.id);
    expect(started1.started).toBe(true);
    await waitUntil(async () => {
      const w = await s.stub.getWork(s.botId, started1.workId!);
      return w?.state === "needs_you" && w.needs === "approval";
    });

    // Routine 2 must run immediately even though maxActiveWorks = 1, because needs_you released the slot!
    await s.stub.scriptTurns([{ kind: "text", text: "Other schedule finished while r1 waited." }]);
    const started2 = await s.hub.runRoutineNow(r2.id);
    expect(started2.started).toBe(true);
    expect(started2.queued).toBeUndefined();
    await waitUntil(async () => {
      const w = await s.stub.getWork(s.botId, started2.workId!);
      return w?.state === "done";
    });

    // Deny Routine 1's approval -> resumes without calling connector and finishes cleanly.
    await s.stub.scriptTurns([{ kind: "text", text: "Denied, skipped notification." }]);
    const [pendingApproval] = await s.hub.listApprovals({ botId: s.botId, status: "pending" });
    expect(pendingApproval).toBeTruthy();
    const denied = await decideWithPasskey(api, owner, s.botId, pendingApproval!.id, "deny");
    expect(denied.status).toBe(200);
    await waitUntil(async () => {
      const w = await s.stub.getWork(s.botId, started1.workId!);
      return w?.state === "done";
    });
    expect(server.toolCalls).toHaveLength(0);

    // Overlapping skip when a scheduled Work is waiting in needs_you (question) preserves the question text.
    await s.hub.updateRoutine(r1.id, { enabled: false });
    await s.hub.updateRoutine(r2.id, { enabled: false });
    const r3 = await s.hub.createRoutine({
      id: nextId("rt_question"),
      botId: s.botId,
      name: "Question schedule",
      prompt: "Ask which target to deploy.",
      schedule: { kind: "daily", time: "09:00" },
      timezone: "UTC",
    });
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "ask_owner",
        args: { question: "Deploy to staging or production?" },
        id: "call_q_1",
      },
      { kind: "text", text: "Deploy to staging or production?" },
    ]);
    await s.hub.setTestNow(Date.parse("2026-12-20T09:00:00Z"));
    await fireAlarm(s.hub);
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      const qWork = works.find((w) => w.routineId === r3.id);
      return qWork?.state === "needs_you" && qWork.needs === "question";
    });

    const qWorkBefore = (await s.stub.listWorks(s.botId)).find((w) => w.routineId === r3.id)!;
    expect(qWorkBefore.resultSummary).toBe("Deploy to staging or production?");

    // Next day's firing runs in its own thread, and the question stays open.
    await s.stub.scriptTurns([{ kind: "text", text: "Nothing to deploy today." }]);
    await s.hub.setTestNow(Date.parse("2026-12-21T09:00:00Z"));
    await fireAlarm(s.hub);
    await waitUntil(async () => (await s.hub.getRoutine(r3.id))!.lastOutcome === "finished");
    const works = (await s.stub.listWorks(s.botId)).filter((w) => w.routineId === r3.id);
    expect(works).toHaveLength(2);
    expect(works.find((w) => w.id === qWorkBefore.id)).toMatchObject({
      state: "needs_you",
      needs: "question",
      resultSummary: "Deploy to staging or production?",
    });
    expect(works.find((w) => w.id !== qWorkBefore.id)).toMatchObject({
      state: "done",
      resultSummary: "Nothing to deploy today.",
    });
  });

  it("says in the Work when a routine's prompt was cut or started late", async () => {
    const s = await setupBot("sched-cut", { workEnabled: true });
    await s.hub.setTestNow(T0);
    const routine = await s.hub.createRoutine({
      id: nextId("rt_cut"),
      botId: s.botId,
      name: "Long prompt",
      prompt: `Start ${"x".repeat(20_000)}`,
      schedule: { kind: "daily", time: "08:00" },
      timezone: "UTC",
    });
    await s.stub.scriptTurns([{ kind: "text", text: "Done." }]);
    await s.hub.setTestNow(Date.parse("2026-12-20T10:00:00Z"));
    await fireAlarm(s.hub);
    await waitUntil(async () => (await s.hub.getRoutine(routine.id))!.lastOutcome === "finished");
    const { brief } = (await s.stub.listWorks(s.botId))[0]!;
    expect(brief.length).toBeLessThanOrEqual(16_000);
    expect(brief).toContain("the routine's prompt was cut here. A run can use at most 16,000 characters.");
    expect(brief).toMatch(/starts 2 hours later than planned\.\]$/);
    expect((await s.hub.getRoutine(routine.id))!.lastReason).toBe("started 2 hours late");
  });
});
