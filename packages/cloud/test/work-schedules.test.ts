import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env, evictDurableObject, runInDurableObject, createExecutionContext } from "cloudflare:test";
import type {
  ApiBot,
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
import { routineContextLine } from "../src/bot/system-prompt";
import { APPROVAL_TTL_MS } from "../src/connectors/approval";
import { setConnectorFetchForTests } from "../src/connectors/client";
import { handleMachinePublic } from "../src/machines";
import { setModelFetchForTests } from "../src/models/connections";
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
  failNextRoutineStarts(count: number): Promise<void>;
  setWorkLimitsForTests(input: {
    maxActiveWorks?: number | null;
    roundsNoteEvery?: number | null;
    mainChatMaxActiveMs?: number | null;
    finishGraceMs?: number | null;
    mainChatMaxExternalMs?: number | null;
    mainChatMaxToolCalls?: number | null;
  }): Promise<void>;
  sendMessage(input: {
    botId: string;
    sessionId: string;
    sessionTitle: string;
    text: string;
    clientId?: string;
    timeZone?: string;
  }): Promise<ApiSendMessageResult>;
  stop(botId: string, sessionId: string): Promise<{ stopped: boolean; runId?: string }>;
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
const SSE_ENCODER = new TextEncoder();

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

function sseChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-sched",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "conn-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function sseText(text: string): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
        controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: text })));
        controller.enqueue(SSE_ENCODER.encode(sseChunk({}, "stop")));
        controller.enqueue(SSE_ENCODER.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function sseToolCalls(calls: Array<{ id: string; name: string; args: string }>): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
        for (let index = 0; index < calls.length; index += 1) {
          const call = calls[index]!;
          controller.enqueue(
            SSE_ENCODER.encode(
              sseChunk({
                tool_calls: [
                  {
                    index,
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: call.args },
                  },
                ],
              }),
            ),
          );
        }
        controller.enqueue(SSE_ENCODER.encode(sseChunk({}, "tool_calls")));
        controller.enqueue(SSE_ENCODER.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

interface CapturedRequest {
  systemText: string;
  toolNames: string[];
  messagesText: string;
}

function parseCapturedRequest(body: {
  messages?: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
}): CapturedRequest {
  const messages = body.messages ?? [];
  const systemText = messages
    .filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
  const toolNames = (body.tools ?? [])
    .map((t) => t.function?.name)
    .filter((name): name is string => typeof name === "string")
    .sort();
  return {
    systemText,
    toolNames,
    messagesText: JSON.stringify(messages),
  };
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
    customOpenAi?: boolean;
    runTokenLimit?: number | null;
    runMoneyLimitUsd?: number | null;
    routineCaps?: boolean;
  } = {},
): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = nextId(`bot_ws_${name}`);
  const sessionId = nextId(`sess_ws_${name}`);
  const useCustom = options.customOpenAi === true;
  if (useCustom) {
    await hub.upsertModelConnection({
      id: "custom_openai",
      kind: "custom_openai",
      label: "Custom OpenAI",
      configJson: JSON.stringify({
        baseUrl: "https://llm.example.test/v1",
        modelId: "conn-model",
      }),
      status: "key_stored",
    });
  } else {
    await hub.upsertModelConnection({
      id: "ai_gateway",
      kind: "ai_gateway",
      label: "Cloudflare AI Gateway",
      configJson: JSON.stringify({ gatewayId: "test-gateway", modelId: "fake-model" }),
      status: "ready",
    });
  }
  await hub.createBot({
    id: botId,
    name: `Bot ${name}`,
    modelConnectionId: useCustom ? "custom_openai" : "ai_gateway",
    modelId: useCustom ? "conn-model" : "fake-model",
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
    if (!useCustom) await bot.configureTestModel({ turns: [] });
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
  readonly calls: CallFrame[] = [];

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
        this.calls.push(call);
        this.send({
          t: "result",
          m: call.m,
          id: call.id,
          status: "ok",
          ms: 1,
          mcp: {
            jsonrpc: "2.0",
            id: call.id,
            result: { content: [{ type: "text", text: `node ok ${call.mcp.params.name}` }] },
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
    tools_hash: `sha256:sched-${machineId}`,
    tools,
  };
  node.send(status);
  return node;
}

describe("Issue #335: Routine main-chat dispatch turns and always-on Work runtime", () => {
  let owner: Owner;

  beforeAll(async () => {
    owner = await seedOwner("tinybot.test", "dev_test");
  });

  beforeEach(async () => {
    setConnectorFetchForTests(undefined);
    setModelFetchForTests(undefined);
    const hub = hubStub("hub");
    await runInDurableObject(hub as never, (_instance, state) => {
      for (const table of [
        "routine_occurrences",
        "routine_tool_calls",
        "routines",
        "approvals",
        "machine_calls",
        "machines",
      ]) {
        try {
          state.storage.sql.exec(`DELETE FROM ${table}`);
        } catch {
          // Optional table.
        }
      }
    });
  });

  afterEach(async () => {
    setConnectorFetchForTests(undefined);
    setModelFetchForTests(undefined);
    await hubStub("hub").setTestNow(null);
  });

  it("runs a scheduled routine as a normal main-chat turn (no source='schedule' Work) and updates routine wording", async () => {
    const line = routineContextLine("routine", "Morning digest", "rt_1");
    expect(line).toContain("Nobody is watching");
    expect(line).toContain("do not ask questions");
    expect(line).toContain("start_work");
    expect(line).toContain('routine_update (id "rt_1", enabled false)');
    expect(line).toContain("routine_delete");
    expect(line).not.toContain("finish the task on your own");

    const s = await setupBot("routine-main-chat");
    await s.hub.setTestNow(T0);

    const routine = await s.hub.createRoutine({
      id: nextId("rt_main"),
      botId: s.botId,
      name: "Morning digest",
      prompt: "Check overnight status and summarize.",
      schedule: { kind: "daily", time: "08:00" },
      runIn: "own-chat",
      timezone: "UTC",
    });

    await s.stub.scriptTurns([{ kind: "text", text: "All overnight checks are green." }]);
    await s.hub.setTestNow(Date.parse("2026-12-20T08:00:00Z"));
    await fireAlarm(s.hub);

    await waitUntil(async () => {
      const updated = await s.hub.getRoutine(routine.id);
      return updated?.lastOutcome === "finished";
    });

    // No scheduled bot_work rows created.
    expect(await s.stub.listWorks(s.botId)).toEqual([]);

    const updatedRoutine = (await s.hub.getRoutine(routine.id))!;
    expect(updatedRoutine.sessionId).toBeTruthy();
    expect(updatedRoutine.lastRunAt).toBe(Date.parse("2026-12-20T08:00:00Z"));
    expect(updatedRoutine.lastStatus).toBe("finished");
    expect(updatedRoutine.lastOutcome).toBe("finished");

    // Session is a normal chat session, and bot_runs row is a main-chat routine run with work_id = null.
    const routineSession = await s.hub.getSession(updatedRoutine.sessionId!);
    expect(routineSession?.kind).toBe("chat");

    const runRows = await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) =>
      state.storage.sql
        .exec<{
          id: string;
          session_id: string;
          origin: string;
          source_kind: string | null;
          work_id: string | null;
          routine_id: string | null;
          routine_occurrence_key: string | null;
        }>("SELECT id, session_id, origin, source_kind, work_id, routine_id, routine_occurrence_key FROM bot_runs")
        .toArray(),
    );
    expect(runRows).toHaveLength(1);
    expect(runRows[0]).toMatchObject({
      session_id: updatedRoutine.sessionId,
      origin: "routine",
      source_kind: "routine",
      work_id: null,
      routine_id: routine.id,
      routine_occurrence_key: `${routine.id}:${Date.parse("2026-12-20T08:00:00Z")}`,
    });
  });

  it("gives routine turns MAIN_CHAT_WORK_GUIDE, routine guidance on fresh & cached prefix, live Works context, and main-chat tool boundary", async () => {
    const s = await setupBot("routine-prompt-tools", { customOpenAi: true });
    await s.hub.setTestNow(T0);

    const identity = await generateIdentity();
    const machineId = nextId("mac_boundary");
    await addActiveMachine(s.hub, {
      id: machineId,
      name: "mac-boundary",
      pubkey: identity.pubkey,
    });
    const tools: ToolDescriptor[] = [
      {
        kind: "agent",
        readonly: false,
        def: { name: "agent_codex", description: "Codex CLI", inputSchema: { type: "object" } },
      },
      {
        kind: "agent",
        readonly: false,
        def: { name: "agent_claude", description: "Claude CLI", inputSchema: { type: "object" } },
      },
      {
        kind: "screen",
        readonly: true,
        def: { name: "screenshot", description: "Take screenshot", inputSchema: { type: "object" } },
      },
      {
        kind: "screen",
        readonly: false,
        def: { name: "click", description: "Click screen", inputSchema: { type: "object" } },
      },
      {
        kind: "fs",
        readonly: true,
        def: {
          name: "fs_read",
          description: "Read file",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ];
    const node = await connectTestNode(identity, machineId, tools);
    try {
      await waitUntil(async () => (await s.hub.getMachineInfo(machineId))?.online === true);

      // Seed a live Work row so the routine turn sees live Works context.
      const existingWorkThread = await s.hub.createSession({
        botId: s.botId,
        title: "Work: Nightly Index",
        kind: "work",
      });
      await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) => {
        state.storage.sql.exec(
          `INSERT INTO bot_work (
             id, title, brief, source, origin_session_id, thread_session_id,
             state, needs, when_done, executor, executor_locked, tool_rounds,
             chain_depth, created_at, started_at
           ) VALUES ('work_live_1', 'Nightly Index', 'Rebuild index', 'chat', ?, ?, 'done', NULL, 'card', 'cloud_pi', 0, 1, 0, ?, ?)`,
          s.sessionId,
          existingWorkThread.id,
          T0 - 10_000,
          T0 - 9_000,
        );
      });

      const routine = await s.hub.createRoutine({
        id: nextId("rt_prompt"),
        botId: s.botId,
        name: "Health Check",
        prompt: "Inspect status.",
        schedule: { kind: "daily", time: "08:00" },
        runIn: "own-chat",
        timezone: "UTC",
      });

      const captured: CapturedRequest[] = [];
      setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input.clone() : new Request(input, init);
        if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
        captured.push(parseCapturedRequest(JSON.parse(await req.text())));
        return sseText("Status looks good.");
      }) as typeof fetch);

      // Fire day 1 (fresh prefix).
      await s.hub.setTestNow(Date.parse("2026-12-20T08:00:00Z"));
      await fireAlarm(s.hub);
      await waitUntil(async () => captured.length >= 1 && (await s.hub.getRoutine(routine.id))?.lastOutcome === "finished");

      const req1 = captured[0]!;
      expect(req1.systemText).toContain("Simple vs. multi-step tasks:");
      expect(req1.systemText).toContain("start_work");
      expect(req1.messagesText).toContain("Nobody is watching");
      expect(req1.messagesText).toContain("do not ask questions");
      expect(req1.messagesText).toContain(`routine_update (id \\"${routine.id}\\", enabled false)`);
      expect(req1.messagesText).toContain("Works for this bot");
      expect(req1.messagesText).toContain("Nightly Index");
      // Work tools included; heavy agent_* / mutating screen / ask_owner excluded.
      expect(req1.toolNames).toContain("start_work");
      expect(req1.toolNames).toContain("read_work");
      expect(req1.toolNames).toContain("send_to_work");
      expect(req1.toolNames).toContain("control_work");
      expect(req1.toolNames).toContain("fs_read");
      expect(req1.toolNames).toContain("cua_screenshot");
      expect(req1.toolNames).not.toContain("agent_codex");
      expect(req1.toolNames).not.toContain("agent_claude");
      expect(req1.toolNames).not.toContain("cua_click");
      expect(req1.toolNames).not.toContain("cua_act");
      expect(req1.toolNames).not.toContain("ask_owner");

      // Fire day 2 (reuses cached prefix in `if (prefix)` branch) — routineId stop guidance must still be present!
      await s.hub.setTestNow(Date.parse("2026-12-21T08:00:00Z"));
      await fireAlarm(s.hub);
      await waitUntil(async () => captured.length >= 2 && (await s.stub.getActiveRuns(s.botId)).length === 0);

      const req2 = captured[1]!;
      expect(req2.messagesText).toContain(`routine_update (id \\"${routine.id}\\", enabled false)`);
    } finally {
      node.close();
    }
  });

  it("enforces main-chat budget on routine turns, persists budget state, refuses extra external calls, and finishes via start_work handoff", async () => {
    const s = await setupBot("routine-budget", { customOpenAi: true });
    await s.stub.setWorkLimitsForTests({ mainChatMaxToolCalls: 2 });
    await s.hub.setTestNow(T0);

    const identity = await generateIdentity();
    const machineId = nextId("mac_budget");
    await addActiveMachine(s.hub, {
      id: machineId,
      name: "mac-budget",
      pubkey: identity.pubkey,
    });
    const node = await connectTestNode(identity, machineId, [
      {
        kind: "fs",
        readonly: true,
        def: {
          name: "fs_read",
          description: "Read file",
          inputSchema: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ]);
    try {
      await waitUntil(async () => (await s.hub.getMachineInfo(machineId))?.online === true);

      const routine = await s.hub.createRoutine({
        id: nextId("rt_budget"),
        botId: s.botId,
        name: "Deep scan",
        prompt: "Read files and hand off if needed.",
        schedule: { kind: "daily", time: "08:00" },
        runIn: "own-chat",
        timezone: "UTC",
      });

      // Part 1: after 2/2 tool calls, a 3rd external fs_read is refused with budget hint
      // offering wrap-up or start_work, and budget KV is persisted while the routine run is active.
      const refuseReqs: CapturedRequest[] = [];
      let refuseStep = 0;
      await s.stub.setHoldTool(null, true);
      setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input.clone() : new Request(input, init);
        if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
        const parsed = parseCapturedRequest(JSON.parse(await req.text()));
        refuseReqs.push(parsed);
        refuseStep += 1;
        if (refuseStep === 1) {
          return sseToolCalls([
            { id: "rb_hold", name: "current_time", args: "{}" },
          ]);
        }
        if (refuseStep === 2) {
          return sseToolCalls([
            { id: "rb_1", name: "fs_read", args: JSON.stringify({ path: "/a" }) },
          ]);
        }
        if (refuseStep === 3) {
          return sseToolCalls([
            { id: "rb_2", name: "fs_read", args: JSON.stringify({ path: "/b" }) },
          ]);
        }
        // 3rd external call exceeds the 2-call budget -> refused with budget hint!
        return sseToolCalls([
          { id: "rb_3", name: "fs_read", args: JSON.stringify({ path: "/c" }) },
        ]);
      }) as typeof fetch);

      await s.hub.setTestNow(Date.parse("2026-12-20T08:00:00Z"));
      await fireAlarm(s.hub);

      await waitUntil(async () =>
        (await s.stub.getDebugState(s.botId)).parkedTools.some((t) => t.callId === "rb_hold"),
      );
      const held = (await s.stub.getDebugState(s.botId)).parkedTools.find(
        (t) => t.callId === "rb_hold",
      )!;
      const budgetKv = await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) =>
        state.storage.sql
          .exec<{ k: string; v: string }>(
            "SELECT k, v FROM bot_kv WHERE k = ?",
            `chat_budget:${held.runId}`,
          )
          .toArray(),
      );
      expect(budgetKv).toHaveLength(1);
      expect(JSON.parse(budgetKv[0]!.v)).toMatchObject({ maxToolCalls: 2 });

      await s.stub.setHoldTool(null, false);
      await s.stub.releaseHeldTool(held.runId);

      await waitUntil(async () => {
        const updated = await s.hub.getRoutine(routine.id);
        return updated?.lastOutcome === "finished" && (await s.stub.getActiveRuns(s.botId)).length === 0;
      });

      expect(node.calls).toHaveLength(2);
      expect(refuseReqs[3]!.messagesText).toContain("Main-chat budget exhausted (2/2 tool calls used).");
      expect(refuseReqs[3]!.messagesText).toContain("start_work");
      const refused = (await s.stub.getToolCalls(s.botId)).find((c) => c.call_id === "rb_3");
      expect(refused?.status).toBe("refused");
      expect(refused?.output).toContain("start_work");

      // Part 2: at exhaustion (2/2), start_work handoff succeeds, ends the routine turn as done
      // with handoff notice, and records routine lastStatus/lastOutcome = 'finished'.
      let handoffStep = 0;
      setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input.clone() : new Request(input, init);
        if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
        const parsed = parseCapturedRequest(JSON.parse(await req.text()));
        if (parsed.messagesText.includes("[Work: Deep scan worker]")) {
          return sseText("Worker finished the deep scan.");
        }
        handoffStep += 1;
        if (handoffStep === 1) {
          return sseToolCalls([
            { id: "rb_h1", name: "fs_read", args: JSON.stringify({ path: "/d" }) },
          ]);
        }
        if (handoffStep === 2) {
          return sseToolCalls([
            { id: "rb_h2", name: "fs_read", args: JSON.stringify({ path: "/e" }) },
          ]);
        }
        return sseToolCalls([
          {
            id: "rb_handoff",
            name: "start_work",
            args: JSON.stringify({
              title: "Deep scan worker",
              brief: "Finish reading remaining files.",
              when_done: "card",
            }),
          },
        ]);
      }) as typeof fetch);

      await s.hub.setTestNow(Date.parse("2026-12-21T08:00:00Z"));
      await fireAlarm(s.hub);

      await waitUntil(async () => {
        const updated = await s.hub.getRoutine(routine.id);
        const works = await s.stub.listWorks(s.botId);
        return (
          updated?.lastRunAt === Date.parse("2026-12-21T08:00:00Z") &&
          updated?.lastOutcome === "finished" &&
          works.length === 1 &&
          works[0]!.state === "done"
        );
      });

      const updatedRoutine = (await s.hub.getRoutine(routine.id))!;
      expect(updatedRoutine.lastStatus).toBe("finished");
      expect(updatedRoutine.lastOutcome).toBe("finished");

      const history = await s.stub.getHistory(
        s.botId,
        await s.hub.getSession(updatedRoutine.sessionId!),
      );
      const assistantTexts = history.messages
        .filter((m) => m.role === "assistant")
        .map((m) => m.text);
      expect(assistantTexts.some((t) => t.includes("已转到后台 Work") && t.includes("Deep scan worker"))).toBe(true);
    } finally {
      node.close();
    }
  });

  it("dispatches a chat-source Worker with routine provenance, WORK_THREAD_GUIDE, Claude routing, wakes routine session, and supports read_work & send_to_work", async () => {
    const s = await setupBot("routine-dispatch", { customOpenAi: true });
    await s.hub.setTestNow(T0);

    const identity = await generateIdentity();
    const machineId = nextId("mac_claude_dispatch");
    await addActiveMachine(s.hub, {
      id: machineId,
      name: "mac-studio",
      pubkey: identity.pubkey,
    });
    const node = await connectTestNode(identity, machineId, [
      {
        kind: "agent",
        readonly: false,
        def: {
          name: "agent_claude",
          description: "Run Claude Code",
          inputSchema: { type: "object", properties: { task: { type: "string" } } },
        },
      },
    ]);
    try {
      await waitUntil(async () => (await s.hub.getMachineInfo(machineId))?.online === true);

      const routine = await s.hub.createRoutine({
        id: nextId("rt_dispatch"),
        botId: s.botId,
        name: "Nightly refactor",
        prompt: "Delegate refactoring to a background Worker.",
        schedule: { kind: "daily", time: "08:00" },
        runIn: "own-chat",
        timezone: "America/Los_Angeles",
      });

      const workerReqs: CapturedRequest[] = [];
      let routineStep = 0;
      let workerStep = 0;
      let dispatchedWorkId = "";
      let followUpStep = 0;

      setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input.clone() : new Request(input, init);
        if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
        const parsed = parseCapturedRequest(JSON.parse(await req.text()));

        if (parsed.systemText.includes("background Work thread")) {
          workerReqs.push(parsed);
          workerStep += 1;
          return sseText(workerStep === 1 ? "Worker completed initial refactor." : "Worker applied steer.");
        }
        if (parsed.messagesText.includes("Check and steer work")) {
          followUpStep += 1;
          if (followUpStep === 1) {
            return sseToolCalls([{ id: "call_rw_1", name: "read_work", args: "{}" }]);
          }
          if (followUpStep === 2) {
            return sseToolCalls([
              {
                id: "call_stw_1",
                name: "send_to_work",
                args: JSON.stringify({
                  work_id: dispatchedWorkId,
                  message: "Also check edge cases.",
                  when: "next_step",
                }),
              },
            ]);
          }
          return sseText("Checked and steered the Worker.");
        }
        if (parsed.messagesText.includes("Worker completed initial refactor.")) {
          return sseText("Routine session woke up with the Worker result!");
        }
        routineStep += 1;
        if (routineStep === 1) {
          return sseToolCalls([
            {
              id: "call_sw_routine_1",
              name: "start_work",
              args: JSON.stringify({
                title: "Refactor auth",
                brief: "Refactor auth helpers and run tests.",
                when_done: "continue",
              }),
            },
          ]);
        }
        return sseText("Dispatched Refactor auth to background Worker.");
      }) as typeof fetch);

      await s.hub.setTestNow(Date.parse("2026-12-20T16:00:00Z"));
      await fireAlarm(s.hub);

      // Wait until Worker finishes AND wakes the routine session with a follow-up message.
      await waitUntil(async () => {
        const works = await s.stub.listWorks(s.botId);
        const updated = await s.hub.getRoutine(routine.id);
        if (!updated?.sessionId || works.length !== 1 || works[0]!.state !== "done") return false;
        const history = await s.stub.getHistory(s.botId, await s.hub.getSession(updated.sessionId));
        return history.messages.some(
          (m) => m.role === "assistant" && m.text.includes("Routine session woke up"),
        );
      });

      const updatedRoutine = (await s.hub.getRoutine(routine.id))!;
      const works = await s.stub.listWorks(s.botId);
      expect(works).toHaveLength(1);
      const work = works[0]!;
      dispatchedWorkId = work.id;

      // Verify derived Work provenance + source='chat' + Claude auto-routing.
      expect(work.source).toBe("chat");
      expect(work.originSessionId).toBe(updatedRoutine.sessionId);
      expect(work.originRunId).toBeTruthy();
      expect(work.originCallId).toBe("call_sw_routine_1");
      expect(work.routineId).toBe(routine.id);
      expect(work.occurrenceKey).toBe(
        `${routine.id}:${Date.parse("2026-12-20T16:00:00Z")}:call_sw_routine_1`,
      );
      expect(work.executor).toBe("claude");
      expect(work.targetMachineId).toBe(machineId);

      // Verify routine_scheduled_for and routine_timezone stamped in bot_work SQL row.
      const workSqlRow = await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) =>
        state.storage.sql
          .exec<{ routine_scheduled_for: number | null; routine_timezone: string | null }>(
            "SELECT routine_scheduled_for, routine_timezone FROM bot_work WHERE id = ?",
            work.id,
          )
          .toArray()[0],
      );
      expect(workSqlRow).toEqual({
        routine_scheduled_for: Date.parse("2026-12-20T16:00:00Z"),
        routine_timezone: "America/Los_Angeles",
      });

      // Worker received WORK_THREAD_GUIDE and heavy tools like agent_claude.
      expect(workerReqs.length).toBeGreaterThanOrEqual(1);
      expect(workerReqs[0]!.systemText).toContain("background Work thread");
      expect(
        workerReqs[0]!.toolNames.some(
          (name) => name === "agent_claude" || name.startsWith("agent_claude__"),
        ),
      ).toBe(true);
      expect(workerReqs[0]!.toolNames).toContain("ask_owner");

      // Subsequent routine turn can call read_work (sees it) and send_to_work (reopens & runs it).
      await s.hub.updateRoutine(routine.id, { prompt: "Check and steer work" });
      await s.hub.setTestNow(Date.parse("2026-12-21T16:00:00Z"));
      await fireAlarm(s.hub);

      await waitUntil(async () => workerStep >= 2 && (await s.stub.getWork(s.botId, work.id))?.state === "done");
      const toolCalls = await s.stub.getToolCalls(s.botId);
      const readCall = toolCalls.find((c) => c.call_id === "call_rw_1" && c.status === "finished");
      expect(readCall).toBeTruthy();
      expect(readCall?.output).toContain(work.id);
      const steerCall = toolCalls.find((c) => c.call_id === "call_stw_1" && c.status === "finished");
      expect(steerCall).toBeTruthy();
      expect(steerCall?.output).toContain("reopened");
    } finally {
      node.close();
    }
  });

  it("enforces occurrence idempotency across restart, multi-Work dispatch per occurrence, replay idempotency, Work slot queueing, and owner-offline execution", async () => {
    const s = await setupBot("routine-idem");
    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 1 });
    await s.hub.setTestNow(T0);

    const routine = await s.hub.createRoutine({
      id: nextId("rt_idem"),
      botId: s.botId,
      name: "Batch dispatch",
      prompt: "Dispatch two Workers with no owner present.",
      schedule: { kind: "daily", time: "08:00" },
      runIn: "own-chat",
      timezone: "UTC",
    });

    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: [
          {
            id: "call_multi_1",
            name: "start_work",
            args: { title: "Worker One", brief: "Task 1", when_done: "card" },
          },
          {
            id: "call_multi_2",
            name: "start_work",
            args: { title: "Worker Two", brief: "Task 2", when_done: "card" },
          },
        ],
      },
      { kind: "text", text: "Started both Workers." },
      // Worker One holds on current_time while Worker Two stays queued due to maxActiveWorks=1.
      { kind: "toolCall", id: "w1_hold", name: "current_time", args: {} },
      { kind: "text", text: "Worker One done." },
      { kind: "text", text: "Worker Two done." },
    ]);

    const scheduledFor = Date.parse("2026-12-20T08:00:00Z");
    const occurrenceKey = `${routine.id}:${scheduledFor}`;
    await s.hub.setTestNow(scheduledFor);
    await fireAlarm(s.hub);

    // Wait until Worker One is running (held) and Worker Two is queued.
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      const parked = (await s.stub.getDebugState(s.botId)).parkedTools;
      return (
        works.length === 2 &&
        works.some((w) => w.state === "running") &&
        works.some((w) => w.state === "queued") &&
        parked.some((t) => t.callId === "w1_hold")
      );
    });

    const works = await s.stub.listWorks(s.botId);
    expect(works).toHaveLength(2);
    expect(works.every((w) => w.routineId === routine.id && w.source === "chat")).toBe(true);
    expect(new Set(works.map((w) => w.occurrenceKey))).toEqual(
      new Set([`${occurrenceKey}:call_multi_1`, `${occurrenceKey}:call_multi_2`]),
    );

    // Release Worker One so Worker Two drains from the queue and finishes.
    const heldTool = (await s.stub.getDebugState(s.botId)).parkedTools.find(
      (t) => t.callId === "w1_hold",
    )!;
    await s.stub.setHoldTool(null, false);
    await s.stub.releaseHeldTool(heldTool.runId);
    await waitUntil(async () => {
      const list = await s.stub.listWorks(s.botId);
      return list.length === 2 && list.every((w) => w.state === "done");
    });

    const updatedRoutine = (await s.hub.getRoutine(routine.id))!;
    expect(updatedRoutine.lastOutcome).toBe("finished");

    // Replaying the same occurrenceKey BEFORE and AFTER BotDO eviction creates no new run.
    const beforeRuns = await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT id FROM bot_runs WHERE origin = 'routine'")
        .toArray(),
    );
    expect(beforeRuns).toHaveLength(1);
    const originalRunId = beforeRuns[0]!.id;

    const replay1 = await s.stub.startRoutineRun({
      botId: s.botId,
      routineId: routine.id,
      routineName: routine.name,
      occurrenceKey,
      scheduledFor,
      prompt: routine.prompt,
      timeZone: "UTC",
      sessionId: updatedRoutine.sessionId!,
      sessionTitle: routine.name,
    });
    expect(replay1).toMatchObject({ status: "started", runId: originalRunId });

    await evictDurableObject(s.rawStub as never);

    const replay2 = await s.stub.startRoutineRun({
      botId: s.botId,
      routineId: routine.id,
      routineName: routine.name,
      occurrenceKey,
      scheduledFor,
      prompt: routine.prompt,
      timeZone: "UTC",
      sessionId: updatedRoutine.sessionId!,
      sessionTitle: routine.name,
    });
    expect(replay2).toMatchObject({ status: "started", runId: originalRunId });

    const afterRuns = await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT id FROM bot_runs WHERE origin = 'routine'")
        .toArray(),
    );
    expect(afterRuns).toHaveLength(1);

    // Replaying start_work with the same (origin_run_id, origin_call_id) is idempotent.
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        id: "call_replay_same",
        name: "start_work",
        args: { title: "Replay check", brief: "First call", when_done: "card" },
      },
      {
        kind: "toolCall",
        id: "call_replay_same",
        name: "start_work",
        args: { title: "Replay check", brief: "Duplicate call id", when_done: "card" },
      },
      { kind: "text", text: "Done replay." },
      { kind: "text", text: "Replay worker done." },
    ]);
    await s.hub.setTestNow(Date.parse("2026-12-21T08:00:00Z"));
    await fireAlarm(s.hub);
    await waitUntil(async () => {
      const list = await s.stub.listWorks(s.botId);
      return list.length === 3 && list.every((w) => w.state === "done");
    });
    const replayCalls = (await s.stub.getToolCalls(s.botId)).filter(
      (c) => c.call_id === "call_replay_same" && c.status === "finished",
    );
    expect(replayCalls).toHaveLength(2);
    const id1 = (JSON.parse(replayCalls[0]!.output ?? "{}") as { work_id?: string }).work_id;
    const id2 = (JSON.parse(replayCalls[1]!.output ?? "{}") as { work_id?: string }).work_id;
    expect(id1).toBeTruthy();
    expect(id2).toBe(id1);
  });

  it("records failed outcome on stopped/failed routine runs and retries temporary start failures", async () => {
    const s = await setupBot("routine-outcomes");
    await s.hub.setTestNow(T0);

    const routine = await s.hub.createRoutine({
      id: nextId("rt_outcomes"),
      botId: s.botId,
      name: "Retry and fail check",
      prompt: "Run check.",
      schedule: { kind: "daily", time: "08:00" },
      runIn: "own-chat",
      timezone: "UTC",
    });

    // 1. Temporary start failure retries and succeeds on next alarm.
    await s.stub.failNextRoutineStarts(1);
    await s.stub.scriptTurns([{ kind: "text", text: "Recovered after temporary failure." }]);
    await s.hub.setTestNow(Date.parse("2026-12-20T08:00:00Z"));
    await fireAlarm(s.hub);
    const afterTemp = (await s.hub.getRoutine(routine.id))!;
    expect(afterTemp.lastOutcome).not.toBe("finished");

    await s.hub.setTestNow(Date.parse("2026-12-20T08:02:00Z"));
    await fireAlarm(s.hub);
    await waitUntil(async () => (await s.hub.getRoutine(routine.id))?.lastOutcome === "finished");
    expect((await s.hub.getRoutine(routine.id))!.lastStatus).toBe("finished");

    // 2. Stopping an active routine run records lastStatus/lastOutcome = 'failed'.
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      { kind: "toolCall", id: "call_stop_me", name: "current_time", args: {} },
      { kind: "text", text: "Should never finish." },
    ]);
    const started = await s.hub.runRoutineNow(routine.id);
    expect(started.started).toBe(true);
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some((t) => t.callId === "call_stop_me"),
    );
    const sessionId = (await s.hub.getRoutine(routine.id))!.sessionId!;
    const stopped = await s.stub.stop(s.botId, sessionId);
    expect(stopped.stopped).toBe(true);
    await waitUntil(async () => (await s.hub.getRoutine(routine.id))?.lastOutcome === "failed");
    expect((await s.hub.getRoutine(routine.id))!.lastStatus).toBe("failed");
  });

  it("dedupes against pre-existing legacy source='schedule' bot_work rows and ignores legacy workEnabled=false PATCH", async () => {
    const s = await setupBot("legacy-compat");
    await s.hub.setTestNow(T0);

    // Legacy PATCH { workEnabled: false } is ignored and does not return workEnabled.
    const patchRes = await api(`/api/bots/${s.botId}`, {
      method: "PATCH",
      body: JSON.stringify({ workEnabled: false }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { bot: ApiBot };
    expect("workEnabled" in patched.bot).toBe(false);

    const routine = await s.hub.createRoutine({
      id: nextId("rt_legacy_row"),
      botId: s.botId,
      name: "Legacy scheduled work",
      prompt: "Already ran before upgrade.",
      schedule: { kind: "daily", time: "08:00" },
      runIn: "own-chat",
      timezone: "UTC",
    });
    const session = await s.hub.createSession({
      botId: s.botId,
      title: routine.name,
      kind: "chat",
    });
    const scheduledFor = Date.parse("2026-12-20T08:00:00Z");
    const occurrenceKey = `${routine.id}:${scheduledFor}`;

    // Seed a pre-existing legacy scheduled Work row with this occurrence_key.
    await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) => {
      state.storage.sql.exec(
        `INSERT INTO bot_work (
           id, title, brief, source, routine_id, occurrence_key, thread_session_id,
           state, when_done, executor, executor_locked, tool_rounds, chain_depth, created_at
         ) VALUES ('work_legacy_sched_1', 'Legacy scheduled work', 'Old brief', 'schedule', ?, ?, ?, 'done', 'card', 'cloud_pi', 0, 1, 0, ?)`,
        routine.id,
        occurrenceKey,
        session.id,
        scheduledFor,
      );
      // UNIQUE index on bot_work.occurrence_key rejects duplicate inserts.
      expect(() =>
        state.storage.sql.exec(
          `INSERT INTO bot_work (
             id, title, brief, source, routine_id, occurrence_key, thread_session_id,
             state, when_done, executor, executor_locked, tool_rounds, chain_depth, created_at
           ) VALUES ('work_legacy_sched_dup', 'Dup', 'Dup', 'schedule', ?, ?, ?, 'done', 'card', 'cloud_pi', 0, 0, 0, ?)`,
          routine.id,
          occurrenceKey,
          session.id,
          scheduledFor,
        ),
      ).toThrow();
    });

    // Calling startRoutineRun with that exact occurrenceKey dedupes and does not create a duplicate run or Work.
    const result = await s.stub.startRoutineRun({
      botId: s.botId,
      routineId: routine.id,
      routineName: routine.name,
      occurrenceKey,
      scheduledFor,
      prompt: routine.prompt,
      timeZone: "UTC",
      sessionId: session.id,
      sessionTitle: routine.name,
    });
    expect(result).toMatchObject({
      status: "started",
      workId: "work_legacy_sched_1",
    });
    expect(await s.stub.listWorks(s.botId)).toHaveLength(1);
    const runCount = await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) =>
      state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM bot_runs").toArray()[0]!.count,
    );
    expect(runCount).toBe(0);
  });

  it("lets a routine main-chat turn run beside another chat and refuses connector ask tools without creating an approval", async () => {
    const server = new FakeMcpServer();
    server.tools = [{ name: "send_mail", description: "Send mail" }];
    setConnectorFetchForTests(server.fetch);

    const s = await setupBot("routine-beside-chat");
    await createAndEnableConnector(server, s.botId);

    // Hold main chat open; routine in its own session still runs concurrently.
    await s.stub.setHoldTool(null, true);
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "call_hold_chat" },
      { kind: "text", text: "Chat done." },
    ]);
    const chatSent = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Hold chat",
    });
    expect(chatSent.accepted).toBe(true);
    if (!chatSent.accepted || chatSent.queued) return;
    await waitUntil(async () =>
      (await s.stub.getDebugState(s.botId)).parkedTools.some((t) => t.runId === chatSent.run.id),
    );

    const routine = await s.hub.createRoutine({
      id: nextId("rt_beside"),
      botId: s.botId,
      name: "Concurrent routine",
      prompt: "Run beside chat.",
      schedule: { kind: "daily", time: "10:00" },
      runIn: "own-chat",
      timezone: "UTC",
    });
    await s.stub.scriptTurns([{ kind: "text", text: "Routine ran beside chat." }]);
    const besideAttempt = await s.hub.runRoutineNow(routine.id);
    expect(besideAttempt.started).toBe(true);
    expect(besideAttempt.workId).toBeUndefined();
    await waitUntil(async () => (await s.hub.getRoutine(routine.id))?.lastOutcome === "finished");
    expect(await s.stub.listWorks(s.botId)).toHaveLength(0);

    await s.stub.setHoldTool(null, false);
    await s.stub.releaseHeldTool(chatSent.run.id);
    await waitUntil(async () => (await s.stub.getActiveRuns(s.botId)).length === 0);

    // Routine main-chat turn fails closed on connector ask tool (no owner watching).
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "send_mail", args: { to: "team" }, id: "call_rt_mail" },
      { kind: "text", text: "Routine could not send." },
    ]);
    const run2 = await s.hub.runRoutineNow(routine.id);
    expect(run2.started).toBe(true);
    await waitUntil(async () => (await s.stub.getActiveRuns(s.botId)).length === 0);
    expect(await s.hub.listApprovals({ botId: s.botId })).toHaveLength(0);
    const toolCalls = await s.stub.getToolCalls(s.botId, run2.runId);
    expect(
      toolCalls.some(
        (c) => c.status === "error" && /routine run with no owner watching/i.test(c.output ?? ""),
      ),
    ).toBe(true);
  });

  it("releases Work slot while a Worker waits on 7-day connector approval, resumes on Passkey approval, and enforces only explicit manual limits on Workers", async () => {
    const server = new FakeMcpServer();
    server.tools = [{ name: "deploy_report", description: "Publish report" }];
    setConnectorFetchForTests(server.fetch);

    const s = await setupBot("worker-approval-and-caps", { routineCaps: true });
    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 1, roundsNoteEvery: 3 });
    await s.hub.saveUsageSettings({
      prices: { ai_gateway: { inputPerMillion: 20, outputPerMillion: 20 } },
    });
    const connector = await createAndEnableConnector(server, s.botId);

    // Start Worker 1 via chat start_work -> hits connector approval -> parks as needs_you and releases slot!
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        id: "call_sw_app_1",
        name: "start_work",
        args: { title: "Publish report", brief: "Publish via connector.", when_done: "card" },
      },
      { kind: "text", text: "Started Publish report." },
      {
        kind: "toolCall",
        id: "call_deploy_1",
        name: "deploy_report",
        args: { channel: "daily" },
      },
      { kind: "text", text: "Report published after approval." },
    ]);
    await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Publish report in background",
    });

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

    const work1 = (await s.stub.listWorks(s.botId))[0]!;
    const approval = (await s.hub.listApprovals({ botId: s.botId, status: "pending" }))[0]!;
    expect(approval.connectorId).toBe(connector.id);
    expect(approval.expiresAt! - approval.createdAt).toBe(APPROVAL_TTL_MS);

    // Start Worker 2 while Worker 1 waits on approval -> runs immediately (slot released!) and runs past old 250k/$2/20-turn caps.
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        id: "call_sw_big_2",
        name: "start_work",
        args: { title: "Deep audit", brief: "Audit everything.", when_done: "card" },
      },
      { kind: "text", text: "Started Deep audit." },
      {
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: "call_big_0",
        usage: { input: 200_000, output: 100_000 },
      },
      ...Array.from({ length: 5 }, (_, i) => ({
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: `call_big_${i + 1}`,
      })),
      { kind: "text", text: "Deep audit finished." },
    ]);
    await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Run deep audit",
    });

    await waitUntil(async () => {
      const w2 = (await s.stub.listWorks(s.botId)).find((w) => w.title === "Deep audit");
      return w2?.state === "done";
    }, 12_000);
    const work2 = (await s.stub.listWorks(s.botId)).find((w) => w.title === "Deep audit")!;
    expect(work2).toMatchObject({
      state: "done",
      toolRounds: 6,
      roundsWithoutOwner: 6,
      resultSummary: "Deep audit finished.",
    });

    // Approve Worker 1 -> resumes, executes connector, and finishes!
    await s.stub.scriptTurns([{ kind: "text", text: "Report published after approval." }]);
    const decision = await decideWithPasskey(api, owner, s.botId, approval.id, "allow_once");
    expect(decision.status).toBe(200);
    await waitUntil(async () => (await s.stub.getWork(s.botId, work1.id))?.state === "done");
    expect(server.toolCalls).toEqual([{ name: "deploy_report", args: { channel: "daily" } }]);

    // Explicit manual bot token limit STILL applies to Workers!
    const manualBot = await setupBot("worker-manual-limit", { runTokenLimit: 1000 });
    await manualBot.stub.scriptTurns([
      {
        kind: "toolCall",
        id: "call_sw_manual",
        name: "start_work",
        args: { title: "Manual cap", brief: "Exceed 1000 tokens.", when_done: "card" },
      },
      { kind: "text", text: "Started." },
      {
        kind: "toolCall",
        name: "current_time",
        args: {},
        id: "call_manual_big",
        usage: { input: 900, output: 300 },
      },
      { kind: "text", text: "Should not appear." },
    ]);
    await manualBot.stub.sendMessage({
      botId: manualBot.botId,
      sessionId: manualBot.sessionId,
      sessionTitle: "Main chat",
      text: "Start manual cap worker",
    });
    await waitUntil(async () => (await manualBot.stub.listWorks(manualBot.botId))[0]?.state === "failed");
    const failedWork = (await manualBot.stub.listWorks(manualBot.botId))[0]!;
    expect(failedWork.resultSummary).toContain("per-run token limit (1,000 tokens)");
  });
});
