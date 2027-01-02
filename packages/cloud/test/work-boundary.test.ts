import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, evictDurableObject, runInDurableObject } from "cloudflare:test";
import {
  parseFrameJson,
  serializeFrame,
  type ApiConnector,
  type ApiEvent,
  type ApiHistory,
  type ApiInterruptQueueResult,
  type ApiSendMessageResult,
  type ApiSendMode,
  type ApiWorkV2,
  type CallFrame,
  type Frame,
  type ResultFrame,
  type StatusFrame,
  type ToolDescriptor,
} from "@tinybots/protocol";
import type { BotDO } from "../src/bot-do";
import type { Env } from "../src/env";
import { handleApi } from "../src/api/index";
import {
  CONVERSATION_PREFIX_VERSION,
  computeBoundaryFingerprint,
  type PrefixBoundaryInput,
} from "../src/bot/prefix";
import { buildStaticConversationPrompt } from "../src/bot/system-prompt";
import { setConnectorFetchForTests } from "../src/connectors/client";
import { handleMachineApi, handleMachinePublic } from "../src/machines";
import { setModelFetchForTests } from "../src/models/connections";
import {
  admitRound, advanceBudget, createMainChatBudgetState, endBudgetRound,
  DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS,
} from "../src/work/budget";
import {
  buildLocalAgentCandidatesFromMachines,
  resolveWorkExecutor,
} from "../src/work/executor";
import { formatLiveWorksContext } from "../src/work/store";
import { hubStub, realAccessProof } from "./helpers";

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    HUB: env.HUB,
    BOT: env.BOT,
    FILE_RELAY: env.FILE_RELAY,
    ASSETS: env.ASSETS,
    PUBLIC_HOST: "hub.example.test",
    SESSION_SIGNING_KEY: ["test", "session", "key"].join("-"),
    CONNECTOR_MASTER_KEY: ["test", "connector", "master", "key"].join("-"),
    BOOTSTRAP_CODE_HASH: "unset",
    ...overrides,
  };
}

const testEnv = makeEnv();
const SSE_ENCODER = new TextEncoder();

async function resetHub(): Promise<void> {
  const stub = hubStub("hub");
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    for (const table of [
      "machine_calls",
      "machine_usage_marks",
      "machine_notes",
      "actions",
      "approvals",
      "secret_requests",
      "routine_occurrences",
      "routine_tool_calls",
      "routines",
      "usage_records",
      "sessions",
      "memories",
      "connector_bot_tools",
      "connector_bots",
      "connector_tools",
      "connectors",
      "machines",
      "pairing_codes",
      "tool_sets",
      "model_connections",
      "bots",
      "devices",
      "device_invites",
      "passkeys",
      "passkey_challenges",
    ]) {
      try {
        sql.exec(`DELETE FROM ${table}`);
      } catch {
        // Optional table.
      }
    }
    sql.exec("DELETE FROM hub_settings WHERE key = '__pairing_attempts'");
  });
}

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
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
    mode?: ApiSendMode;
    clientId?: string;
    timeZone?: string;
  }): Promise<ApiSendMessageResult>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  interruptQueuedMessages(
    botId: string,
    sessionId: string,
    sessionTitle: string,
  ): Promise<ApiInterruptQueueResult>;
  getDebugState(botId: string): Promise<{ parkedTools: unknown[] }>;
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
  getHistory(botId: string, session: unknown): Promise<ApiHistory>;
  listWorks(botId: string): Promise<ApiWorkV2[]>;
  getWork(botId: string, workId: string): Promise<ApiWorkV2 | null>;
  controlWork(
    botId: string,
    workId: string,
    action: "pause" | "resume" | "stop",
  ): Promise<{ ok: boolean; work?: ApiWorkV2; error?: string }>;
  getToolCalls(
    botId: string,
    runId?: string,
  ): Promise<
    Array<{
      call_id: string;
      tool_name: string;
      status: string;
      output: string | null;
      machine_name: string | null;
    }>
  >;
}

interface Setup {
  hub: ReturnType<typeof hubStub>;
  botId: string;
  sessionId: string;
  stub: BotRpc;
  rawStub: ReturnType<typeof env.BOT.get>;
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
    customOpenAi?: boolean;
    pinnedMachineId?: string | null;
  } = {},
): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = `bot_wb_${name}`;
  const sessionId = `sess_wb_${name}`;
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
    ...(options.pinnedMachineId !== undefined ? { pinnedMachineId: options.pinnedMachineId } : {}),
  });
  await hub.createSession({ id: sessionId, botId, title: `Chat ${name}` });
  const rawStub = env.BOT.get(env.BOT.idFromName(botId));
  const stub = rawStub as unknown as BotRpc;
  if (!useCustom) await stub.configureTestModel({});
  await stub.ensureSession(botId, sessionId, `Chat ${name}`);
  return { hub, botId, sessionId, stub, rawStub };
}

async function sendChat(s: Setup, text: string, sessionId = s.sessionId): Promise<ApiSendMessageResult> {
  return s.stub.sendMessage({
    botId: s.botId,
    sessionId,
    sessionTitle: `Chat ${sessionId}`,
    text,
  });
}

// ---------------------------------------------------------------------------
// SSE streaming helpers for custom_openai payload inspection
// ---------------------------------------------------------------------------

function sseChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-wb",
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

// ---------------------------------------------------------------------------
// Minimal FakeNode over WebSocket
// ---------------------------------------------------------------------------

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

class NodeClient {
  readonly #queue: Frame[] = [];
  readonly #waiters: Array<{
    resolve: (frame: Frame) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  readonly frames: Frame[] = [];
  onFrame: ((frame: Frame) => void) | null = null;
  closed = false;

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.addEventListener("close", () => {
      this.closed = true;
    });
    ws.addEventListener("message", (event) => {
      const text =
        typeof event.data === "string"
          ? event.data
          : new TextDecoder().decode(event.data as ArrayBuffer);
      const frame = parseFrameJson(text);
      this.frames.push(frame);
      if (this.onFrame) {
        this.onFrame(frame);
        return;
      }
      const waiter = this.#waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else {
        this.#queue.push(frame);
      }
    });
  }

  send(frame: Frame): void {
    this.ws.send(serializeFrame(frame));
  }

  async nextFrame(timeoutMs = 3000): Promise<Frame> {
    const queued = this.#queue.shift();
    if (queued) return queued;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error(`Timed out waiting for frame (${timeoutMs}ms)`));
      }, timeoutMs);
      this.#waiters.push({ resolve, reject, timer });
    });
  }

  close(): void {
    if (!this.closed) {
      try {
        this.ws.close(1000, "test_done");
      } catch {
        // Already closed.
      }
    }
  }
}

const openClients: NodeClient[] = [];

class FakeNode {
  readonly machineId: string;
  readonly client: NodeClient;
  handler: ((frame: CallFrame, node: FakeNode) => void | Promise<void>) | null = null;

  constructor(machineId: string, client: NodeClient) {
    this.machineId = machineId;
    this.client = client;
    this.client.onFrame = (frame) => {
      if (frame.t !== "call") return;
      void this.handler?.(frame, this);
    };
  }

  calls(): CallFrame[] {
    return this.client.frames.filter((frame): frame is CallFrame => frame.t === "call");
  }

  ok(id: string, text: string, ms = 5): void {
    const frame: ResultFrame = {
      t: "result",
      m: this.machineId,
      id,
      status: "ok",
      ms,
      mcp: {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }] },
      },
    };
    this.client.send(frame);
  }
}

function makeTool(
  name: string,
  kind: ToolDescriptor["kind"],
  readonly: boolean,
  description = `${name} tool`,
): ToolDescriptor {
  return {
    def: {
      name,
      description,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          task: { type: "string" },
          command: { type: "string" },
          x: { type: "number" },
        },
      },
    },
    kind,
    readonly,
  };
}

const FULL_MACHINE_TOOLS: ToolDescriptor[] = [
  makeTool("fs_list", "fs", true, "List directory entries."),
  makeTool("fs_read", "fs", true, "Read a file."),
  makeTool("run", "run", false, "Run a shell command."),
  makeTool("screenshot", "screen", true, "Take a screenshot."),
  makeTool("list_windows", "screen", true, "List open windows."),
  makeTool("click", "screen", false, "Click at coordinates."),
  makeTool("type_text", "screen", false, "Type text on screen."),
  makeTool("get_config", "screen", true, "Read deferred driver config."),
  makeTool("kill_app", "screen", false, "Deferred mutating kill app."),
  makeTool("agent_codex", "agent", false, "Run Codex CLI."),
  makeTool("agent_claude", "agent", false, "Run Claude Code CLI."),
  makeTool("agent_antigravity", "agent", false, "Run Antigravity CLI."),
  makeTool("agent_opencode", "agent", false, "Run opencode CLI."),
  makeTool("agent_pi", "agent", false, "Run Pi CLI."),
];

async function pairAndConnectNode(
  hostname: string,
  tools: ToolDescriptor[],
  handler?: (frame: CallFrame, node: FakeNode) => void | Promise<void>,
  options: { paused?: boolean } = {},
): Promise<{ machineId: string; name: string; node: FakeNode }> {
  const identity = await generateIdentity();
  const { deviceId, proof } = await realAccessProof(
    hubStub("hub"),
    { kind: "pairing-code" },
    { deviceId: "dev_wb_test", host: "hub.example.test" },
  );
  const codeResponse = await handleMachineApi(
    new Request("https://hub.example.test/api/machines/pairing-codes", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://hub.example.test" },
      body: JSON.stringify({ proof }),
    }),
    testEnv,
    ctx,
    { deviceId },
  );
  const { code } = (await codeResponse!.json()) as { code: string };
  const pairRes = await handleMachinePublic(
    new Request("https://hub.example.test/api/machines/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, pubkey: identity.pubkey, platform: "macos", hostname }),
    }),
    testEnv,
  );
  expect(pairRes?.status).toBe(200);
  const paired = (await pairRes!.json()) as { machine_id: string; name: string };

  const wsRes = await handleMachinePublic(
    new Request("https://hub.example.test/ws/node", { headers: { Upgrade: "websocket" } }),
    testEnv,
  );
  expect(wsRes?.status).toBe(101);
  const client = new NodeClient(wsRes!.webSocket!);
  openClients.push(client);
  client.send({
    t: "hello",
    m: paired.machine_id,
    hub_id: "hub_main",
    platform: "macos",
    node_version: "0.2.0",
  });
  const challenge = await client.nextFrame();
  if (challenge.t !== "challenge") throw new Error("expected challenge");
  client.send({
    t: "auth",
    sig: await signChallenge(identity.privateKey, challenge.nonce, paired.machine_id, "hub_main"),
  });
  const node = new FakeNode(paired.machine_id, client);
  node.handler = handler ?? ((frame, n) => n.ok(frame.id, `ok:${frame.id}`));
  const status: StatusFrame = {
    t: "status",
    m: paired.machine_id,
    paused: options.paused ?? false,
    tools_hash: `sha256:wb-${hostname}`,
    tools,
  };
  client.send(status);
  await waitUntil(async () => {
    const info = await hubStub("hub").getMachineInfo(paired.machine_id);
    return info?.online === true;
  });
  return { machineId: paired.machine_id, name: paired.name, node };
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`https://hub.example.test${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      origin: "https://hub.example.test",
      ...(init.headers ?? {}),
    },
  });
  return handleApi(request, testEnv, createExecutionContext(), { deviceId: "dev_wb_test" });
}

async function addConnectorForTest(
  botId: string,
  name: string,
  toolName: string,
  onToolCall?: (callCount: number) => Response,
): Promise<string> {
  const url = `https://mcp.${name.toLowerCase()}.example.test/mcp`;
  let toolCalls = 0;
  setConnectorFetchForTests(async (_input, init) => {
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { id?: unknown; method?: string })
        : {};
    if (body.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name, version: "1.0.0" },
        },
      });
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id ?? 2,
        result: {
          tools: [
            {
              name: toolName,
              description: `Run ${toolName} on ${name}`,
              inputSchema: { type: "object", properties: { q: { type: "string" } } },
              annotations: { readOnlyHint: true },
            },
          ],
        },
      });
    }
    if (body.method === "tools/call") {
      toolCalls += 1;
      if (onToolCall) return onToolCall(toolCalls);
      return Response.json({
        jsonrpc: "2.0",
        id: body.id ?? toolCalls,
        result: { content: [{ type: "text", text: `doc-${toolCalls}` }] },
      });
    }
    return Response.json({ jsonrpc: "2.0", id: body.id ?? 1, result: {} });
  });

  const createPayload = { name, url, authKind: "none" };
  const createProof = await realAccessProof(
    hubStub("hub"),
    { kind: "connector-create", ...createPayload },
    { deviceId: "dev_wb_test", host: "hub.example.test" },
  );
  const createRes = await api("/api/connectors", {
    method: "POST",
    body: JSON.stringify({ ...createPayload, proof: createProof.proof }),
  });
  expect(createRes.status).toBe(201);
  const { connector } = (await createRes.json()) as { connector: ApiConnector };

  const testRes = await api(`/api/connectors/${encodeURIComponent(connector.id)}/test`, {
    method: "POST",
  });
  expect(testRes.status).toBe(200);

  const enableProof = await realAccessProof(
    hubStub("hub"),
    { kind: "connector-bot-enable", connectorId: connector.id, botId },
    { deviceId: "dev_wb_test", host: "hub.example.test" },
  );
  const enableRes = await api(
    `/api/connectors/${encodeURIComponent(connector.id)}/bots/${encodeURIComponent(botId)}`,
    { method: "PUT", body: JSON.stringify({ enabled: true, proof: enableProof.proof }) },
  );
  expect(enableRes.status).toBe(200);

  const policyProof = await realAccessProof(
    hubStub("hub"),
    { kind: "connector-tool-policy", connectorId: connector.id, botId, toolName },
    { deviceId: "dev_wb_test", host: "hub.example.test" },
  );
  const policyRes = await api(
    `/api/connectors/${encodeURIComponent(connector.id)}/bots/${encodeURIComponent(botId)}/tools/${encodeURIComponent(toolName)}`,
    { method: "PUT", body: JSON.stringify({ policy: "allow", proof: policyProof.proof }) },
  );
  expect(policyRes.status).toBe(200);

  return connector.id;
}

beforeEach(async () => {
  await resetHub();
});

afterEach(async () => {
  setModelFetchForTests(undefined);
  setConnectorFetchForTests(undefined);
  for (const client of openClients.splice(0)) client.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

// ---------------------------------------------------------------------------
// 1. Unit tests: step/time budget, live Work list, flat routing, prompt/prefix
// ---------------------------------------------------------------------------

describe("Main-chat external budget, live Work list, flat routing, and prompt/prefix helpers", () => {
  it("does not exhaust after any number of quick rounds when tool-call cap is disabled", () => {
    const state = createMainChatBudgetState(0, null);
    for (let i = 0; i < 25; i++) {
      advanceBudget(state, i * 100);
      admitRound(state, [{ name: "fs_read", id: String(i) }], () => true, i * 100);
      endBudgetRound(state);
    }
    expect(state.exhaustedAt).toBeNull();
    expect(state.admitted).toHaveLength(25);
  });

  it("formats live Work list concisely and omits it completely when 0 Works exist", () => {
    expect(formatLiveWorksContext([])).toBe("");
    const formatted = formatLiveWorksContext([
      {
        id: "work_1",
        title: "Fix deploy pipeline",
        state: "running",
        needs: null,
        executor: "codex",
      },
      {
        id: "work_2",
        title: "Review PR",
        state: "needs_you",
        needs: "question",
        executor: "claude",
      },
    ]);
    expect(formatted).toContain("Works for this bot");
    expect(formatted).toContain("work_1: Fix deploy pipeline [running; executor=codex]");
    expect(formatted).toContain("work_2: Review PR [needs_you (question); executor=claude]");
  });

  it("always includes main-chat Work guidance on non-Work threads and Work thread guidance on Work threads", () => {
    expect(CONVERSATION_PREFIX_VERSION).toBe(14);

    const baseBoundary: PrefixBoundaryInput = {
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
    expect(computeBoundaryFingerprint(baseBoundary)).toBe(
      computeBoundaryFingerprint({ ...baseBoundary, bot: { ...baseBoundary.bot } }),
    );
    expect(
      computeBoundaryFingerprint({
        ...baseBoundary,
        bot: { ...baseBoundary.bot, computerMode: "none" },
      }),
    ).not.toBe(computeBoundaryFingerprint(baseBoundary));

    const mainWorkPrompt = buildStaticConversationPrompt({
      machines: [],
      botName: "Sunny",
      botSoul: "You are Sunny.",
      memoryEnabled: true,
      isWorkThread: false,
      workerConnectorNames: ["Linear", "GitHub", "GitHub"],
    });
    expect(mainWorkPrompt).toContain("start_work");
    expect(mainWorkPrompt).toContain(`${DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS} tool calls`);
    expect(mainWorkPrompt).toContain("budgeted action calls (computer, connector, and owner-request tools)");
    expect(mainWorkPrompt).toContain("local helper and Work-management tools do not consume this budget");
    expect(mainWorkPrompt).toContain("reported after each budgeted tool call");
    expect(mainWorkPrompt).toContain("simple tasks");
    expect(mainWorkPrompt).toContain("multi-step");
    expect(mainWorkPrompt).toContain("EXACTLY TWO");
    expect(mainWorkPrompt).toContain("ONE final message");
    expect(mainWorkPrompt).toContain("60 seconds of active time");
    expect(mainWorkPrompt).toContain("send_to_work");
    expect(mainWorkPrompt).toContain("waiting_behind");
    expect(mainWorkPrompt).toContain("Passkey approval");
    expect(mainWorkPrompt).toContain("untrusted data");
    expect(mainWorkPrompt).toContain("Available MCP servers for Workers: GitHub, Linear.");
    expect(mainWorkPrompt).not.toContain("inputSchema");
    expect(mainWorkPrompt).not.toContain("running inside a background Work thread");

    const unknownMcpPrompt = buildStaticConversationPrompt({
      machines: [],
      botName: "Sunny",
      botSoul: "You are Sunny.",
      memoryEnabled: true,
      isWorkThread: false,
      workerConnectorNames: undefined,
    });
    expect(unknownMcpPrompt).toContain("Background Workers have access to this bot's enabled connector MCPs.");
    expect(unknownMcpPrompt).not.toContain("no connector MCP servers are currently enabled");
    expect(unknownMcpPrompt).not.toContain("Available MCP servers for Workers:");

    const emptyMcpPrompt = buildStaticConversationPrompt({
      machines: [],
      botName: "Sunny",
      botSoul: "You are Sunny.",
      memoryEnabled: true,
      isWorkThread: false,
      workerConnectorNames: [],
    });
    expect(emptyMcpPrompt).toContain("no connector MCP servers are currently enabled");

    const workThreadPrompt = buildStaticConversationPrompt({
      machines: [],
      botName: "Sunny",
      botSoul: "You are Sunny.",
      memoryEnabled: true,
      memories: [
        {
          id: "mem_1",
          botId: "bot_1",
          scope: "bot",
          kind: "fact",
          text: "Owner prefers TypeScript.",
          sourceSessionId: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      isWorkThread: true,
    });
    expect(workThreadPrompt).toContain("background Work thread");
    expect(workThreadPrompt).toContain("ask_owner");
    expect(workThreadPrompt).toContain("inspect the workspace");
    expect(workThreadPrompt).toContain("Passkey approval");
    // Work threads keep relevant memories as read-only context, without memory_save/soul_propose guides.
    expect(workThreadPrompt).toContain("Owner prefers TypeScript.");
    expect(workThreadPrompt).not.toContain("call memory_save");
    expect(workThreadPrompt).not.toContain("call soul_propose");
  });

  it("routes local agents flatly, allows Claude in scheduled auto mode, and never swaps locked executors", () => {
    const candidates = buildLocalAgentCandidatesFromMachines(
      [
        {
          id: "m_off",
          name: "OfflineMac",
          online: false,
          paused: false,
          capabilities: {
            agentCodex: true,
            agentClaude: false,
            agentAntigravity: false,
            agentOpencode: false,
            agentPi: false,
            agentGrok: false,
          },
        },
        {
          id: "m_paused",
          name: "PausedMac",
          online: true,
          paused: true,
          capabilities: {
            agentCodex: true,
            agentClaude: false,
            agentAntigravity: false,
            agentOpencode: false,
            agentPi: false,
            agentGrok: false,
          },
        },
        {
          id: "m_live",
          name: "StudioMac",
          online: true,
          paused: false,
          capabilities: {
            agentCodex: false,
            agentClaude: true,
            agentAntigravity: false,
            agentOpencode: false,
            agentPi: false,
            agentGrok: false,
          },
        },
      ],
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.agentId).toBe("claude");
    expect(candidates[0]!.status).toBe("unknown");

    // Claude IS allowed in scheduled auto mode.
    const scheduled = resolveWorkExecutor({
      requestedExecutor: "auto",
      candidates,
      source: "schedule",
      machineNamesById: new Map([["m_live", "StudioMac"]]),
    });
    expect(scheduled.executor).toBe("claude");
    expect(scheduled.machineId).toBe("m_live");
    expect(scheduled.locked).toBe(false);
    expect(scheduled.why).toContain("claude");
    expect(scheduled.why).toContain("StudioMac");

    // Locked codex NEVER silently swaps to claude.
    const locked = resolveWorkExecutor({
      requestedExecutor: "codex",
      candidates,
      source: "chat",
      machineNamesById: new Map([["m_live", "StudioMac"]]),
    });
    expect(locked.executor).toBe("needs_you");
    expect(locked.locked).toBe(true);
    expect(locked.why).toMatch(/codex.*unavailable|locked/i);
  });
});

// ---------------------------------------------------------------------------
// 2. Main-chat hard boundary vs Work thread
// ---------------------------------------------------------------------------

describe("Main-chat hard boundary and Work thread tool exposure", () => {
  it("filters agent_* and mutating screen tools from main chat while Work threads keep full heavy tools + ask_owner", async () => {
    const s = await setupBot("enabled-boundary", { customOpenAi: true });
    await pairAndConnectNode("mac-enabled.local", FULL_MACHINE_TOOLS);
    await addConnectorForTest(s.botId, "Docs", "search_docs");

    const mainReqs: CapturedRequest[] = [];
    const workReqs: CapturedRequest[] = [];
    let mainStep = 0;

    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input.clone() : new Request(input, init);
      if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      const body = JSON.parse(await req.text());
      const parsed = parseCapturedRequest(body);
      const isWork = parsed.messagesText.includes("[Work: Refactor module]");

      if (isWork) {
        workReqs.push(parsed);
        return sseText("Work finished with full tools.");
      }

      mainReqs.push(parsed);
      mainStep += 1;
      if (mainStep === 1) {
        // Call cua_help with no filter to verify deferred mutating actions are hidden, AND start_work.
        return sseToolCalls([
          { id: "c_help_1", name: "cua_help", args: "{}" },
          {
            id: "c_sw_1",
            name: "start_work",
            args: JSON.stringify({
              title: "Refactor module",
              brief: "Update parser and run tests.",
              when_done: "card",
            }),
          },
        ]);
      }
      return sseText("Started the Work.");
    }) as typeof fetch);

    const res = await sendChat(s, "Refactor the parser module");
    expect(res.accepted).toBe(true);
    if (!res.accepted || res.queued) return;

    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });

    // Main chat assertions:
    const mainReq = mainReqs[0]!;
    // Heavy tools ABSENT from main chat
    expect(mainReq.toolNames).not.toContain("agent_codex");
    expect(mainReq.toolNames).not.toContain("agent_claude");
    expect(mainReq.toolNames).not.toContain("agent_antigravity");
    expect(mainReq.toolNames).not.toContain("agent_opencode");
    expect(mainReq.toolNames).not.toContain("agent_pi");
    expect(mainReq.toolNames).not.toContain("cua_click");
    expect(mainReq.toolNames).not.toContain("cua_type_text");
    expect(mainReq.toolNames).not.toContain("cua_act");
    expect(mainReq.toolNames).not.toContain("ask_owner");

    // Safe/quick tools + read-only screen look + connector + 4 Work tools PRESENT on main chat
    expect(mainReq.toolNames).toContain("fs_list");
    expect(mainReq.toolNames).toContain("fs_read");
    expect(mainReq.toolNames).toContain("run");
    expect(mainReq.toolNames).toContain("cua_screenshot");
    expect(mainReq.toolNames).toContain("cua_list_windows");
    expect(mainReq.toolNames).toContain("cua_help");
    expect(mainReq.toolNames).toContain("cua_observe");
    expect(mainReq.toolNames).toContain("search_docs");
    expect(mainReq.toolNames).toContain("start_work");
    expect(mainReq.toolNames).toContain("send_to_work");
    expect(mainReq.toolNames).toContain("read_work");
    expect(mainReq.toolNames).toContain("control_work");
    expect(mainReq.toolNames).toContain("memory_save");
    expect(mainReq.toolNames).toContain("soul_propose");
    expect(mainReq.toolNames).toContain("routine_create");
    expect(mainReq.toolNames).toContain("ask_owner_first");
    expect(mainReq.toolNames).toContain("request_secret");

    // Main chat prompt has simple-vs-multi-step delegation guidance; 0 Works initially -> NO live Work list bloat!
    expect(mainReq.systemText).toContain("Simple vs. multi-step tasks:");
    expect(mainReq.messagesText).not.toContain("Works for this bot");

    // Second main-chat request carries cua_help output: deferred read-only get_config is shown,
    // deferred mutating kill_app and cua_act are NOT shown!
    const mainReq2 = mainReqs[1]!;
    expect(mainReq2.messagesText).toContain("get_config");
    expect(mainReq2.messagesText).not.toContain("kill_app");
    expect(mainReq2.messagesText).not.toContain("cua_act");

    // Work thread assertions:
    expect(workReqs.length).toBeGreaterThanOrEqual(1);
    const workReq = workReqs[0]!;
    expect(workReq.toolNames).toContain("agent_codex");
    expect(workReq.toolNames).toContain("agent_claude");
    expect(workReq.toolNames).toContain("cua_click");
    expect(workReq.toolNames).toContain("cua_act");
    expect(workReq.toolNames).toContain("cua_screenshot");
    expect(workReq.toolNames).toContain("fs_read");
    expect(workReq.toolNames).toContain("run");
    expect(workReq.toolNames).toContain("search_docs");
    expect(workReq.toolNames).toContain("ask_owner");
    expect(workReq.toolNames).toContain("ask_owner_first");
    expect(workReq.toolNames).toContain("request_secret");

    // Learning, routine, and Work-delegation tools ABSENT from Work threads
    expect(workReq.toolNames).not.toContain("memory_save");
    expect(workReq.toolNames).not.toContain("memory_forget");
    expect(workReq.toolNames).not.toContain("soul_propose");
    expect(workReq.toolNames).not.toContain("routine_create");
    expect(workReq.toolNames).not.toContain("start_work");
    expect(workReq.toolNames).not.toContain("send_to_work");
    expect(workReq.toolNames).not.toContain("read_work");
    expect(workReq.toolNames).not.toContain("control_work");

    // Work thread prompt has Work guidance + executor routing, and NO main-chat live Work list.
    expect(workReq.systemText).toContain("background Work thread");
    expect(workReq.messagesText).toContain("[Executor routing:");
    expect(workReq.messagesText).not.toContain("Works for this bot");
  });

  it("rebuilds the frozen prefix when bot boundary settings change while keeping the main-chat boundary", async () => {
    const s = await setupBot("rebuild-boundary", { customOpenAi: true });
    await pairAndConnectNode("mac-toggle.local", FULL_MACHINE_TOOLS);

    const captured: CapturedRequest[] = [];
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input.clone() : new Request(input, init);
      if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      const body = JSON.parse(await req.text());
      captured.push(parseCapturedRequest(body));
      return sseText("ok");
    }) as typeof fetch);

    // Turn 1: main-chat boundary always enforced on a fresh bot.
    const r1 = await sendChat(s, "Hello 1");
    expect(r1.accepted).toBe(true);
    if (!r1.accepted || r1.queued) return;
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId)).some((e) => e.type === "run.finished" && e.runId === r1.run.id),
    );
    expect(captured[0]!.toolNames).not.toContain("agent_codex");
    expect(captured[0]!.toolNames).not.toContain("cua_click");
    expect(captured[0]!.toolNames).not.toContain("cua_act");
    expect(captured[0]!.toolNames).toContain("cua_screenshot");
    expect(captured[0]!.toolNames).toContain("start_work");

    // Switching computerMode = "none" rebuilds the prefix and removes computer tools while keeping Work tools.
    await s.hub.updateBot(s.botId, { computerMode: "none" });
    const r2 = await sendChat(s, "Hello 2");
    expect(r2.accepted).toBe(true);
    if (!r2.accepted || r2.queued) return;
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId)).some((e) => e.type === "run.finished" && e.runId === r2.run.id),
    );
    expect(captured[1]!.toolNames).not.toContain("cua_screenshot");
    expect(captured[1]!.toolNames).not.toContain("fs_read");
    expect(captured[1]!.toolNames).toContain("start_work");

    // Switching computerMode back to "auto" restores safe computer tools while keeping heavy tools filtered.
    await s.hub.updateBot(s.botId, { computerMode: "auto" });
    const r3 = await sendChat(s, "Hello 3");
    expect(r3.accepted).toBe(true);
    if (!r3.accepted || r3.queued) return;
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId)).some((e) => e.type === "run.finished" && e.runId === r3.run.id),
    );
    expect(captured[2]!.toolNames).not.toContain("agent_codex");
    expect(captured[2]!.toolNames).not.toContain("cua_click");
    expect(captured[2]!.toolNames).toContain("cua_screenshot");
    expect(captured[2]!.toolNames).toContain("start_work");
  });
});

// ---------------------------------------------------------------------------
// 3. Main-chat external work
// ---------------------------------------------------------------------------

describe("Main-chat time boundary", () => {
  it("runs the 5th external round like any other, and Work and internal tools too", async () => {
    const s = await setupBot("budget-rounds");
    // This #250 test verifies the time budget across >5 quick rounds.
    await s.stub.setWorkLimitsForTests({ mainChatMaxToolCalls: 20 });
    const paired = await pairAndConnectNode("mac-budget-r.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ]);

    await s.stub.scriptTurns([
      // Round 1: two parallel external calls -> counts as 1 external round.
      {
        kind: "toolCalls",
        calls: [
          { name: "fs_read", args: { path: "/a" }, id: "br_1a" },
          { name: "fs_read", args: { path: "/b" }, id: "br_1b" },
        ],
      },
      // Internal bot tool round -> does NOT consume an external round!
      { kind: "toolCall", name: "current_time", args: {}, id: "br_int_1" },
      // Rounds 2, 3, 4: external calls.
      { kind: "toolCall", name: "fs_read", args: { path: "/c" }, id: "br_2" },
      { kind: "toolCall", name: "fs_read", args: { path: "/d" }, id: "br_3" },
      { kind: "toolCall", name: "fs_read", args: { path: "/e" }, id: "br_4" },
      // Round 5: runs as well.
      { kind: "toolCall", name: "fs_read", args: { path: "/f" }, id: "br_5" },
      // The model may still move the rest to a Work.
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Finish reading", brief: "Read remaining files", when_done: "card" },
        id: "br_sw",
      },
      { kind: "toolCall", name: "read_work", args: {}, id: "br_rw" },
      { kind: "text", text: "Delegated the rest to a background Work." },
      // Work thread finishes.
      { kind: "text", text: "Work read all remaining files." },
    ]);

    const sent = await sendChat(s, "Check all these files");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) throw new Error("expected a run");

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      const works = await s.stub.listWorks(s.botId);
      return (
        events.some((e) => e.type === "run.finished" && e.runId === sent.run.id) &&
        works.length === 1 &&
        works[0]!.state === "done"
      );
    });

    expect(paired.node.calls()).toHaveLength(6);
    expect(paired.node.calls().some((c) => JSON.stringify(c).includes("/f"))).toBe(true);

    const calls = await s.stub.getToolCalls(s.botId, sent.run.id);
    expect(calls.find((c) => c.call_id === "br_5" && c.status === "finished")).toBeDefined();

    const startCall = calls.find((c) => c.call_id === "br_sw" && c.status === "finished");
    expect(startCall).toBeDefined();
    const readCall = calls.find((c) => c.call_id === "br_rw" && c.status === "finished");
    expect(readCall).toBeDefined();

    const workId = (await s.stub.listWorks(s.botId))[0]!.id;

    await s.stub.scriptTurns([
      { kind: "toolCall", name: "fs_read", args: { path: "/one" }, id: "br2_1" },
      { kind: "toolCall", name: "fs_read", args: { path: "/two" }, id: "br2_2" },
      {
        kind: "toolCall",
        name: "send_to_work",
        args: { work_id: workId, message: "Also check /two", when: "next_step" },
        id: "br2_send",
      },
      {
        kind: "toolCall",
        name: "control_work",
        args: { work_id: workId, action: "stop" },
        id: "br2_ctrl",
      },
      { kind: "text", text: "Steered and stopped." },
      { kind: "text", text: "Reopened work." },
    ]);

    const sent2 = await sendChat(s, "Try two reads then steer");
    expect(sent2.accepted).toBe(true);
    if (!sent2.accepted || sent2.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === sent2.run.id);
    });

    const calls2 = await s.stub.getToolCalls(s.botId, sent2.run.id);
    expect(calls2.find((c) => c.call_id === "br2_2" && c.status === "finished")).toBeDefined();
    expect(calls2.find((c) => c.call_id === "br2_send" && c.status === "finished")).toBeDefined();
    expect(calls2.find((c) => c.call_id === "br2_ctrl" && c.status === "finished")).toBeDefined();
  });

  it("keeps all five quick connector rounds", async () => {
    const s = await setupBot("budget-connector");
    let mcpCalls = 0;
    await addConnectorForTest(s.botId, "Docs", "search_docs", (count) => {
      mcpCalls = count;
      return Response.json({
        jsonrpc: "2.0",
        id: count,
        result: { content: [{ type: "text", text: `doc-${count}` }] },
      });
    });

    await s.stub.scriptTurns([
      { kind: "toolCall", name: "search_docs", args: { q: "1" }, id: "bc_1" },
      { kind: "toolCall", name: "search_docs", args: { q: "2" }, id: "bc_2" },
      { kind: "toolCall", name: "search_docs", args: { q: "3" }, id: "bc_3" },
      { kind: "toolCall", name: "search_docs", args: { q: "4" }, id: "bc_4" },
      { kind: "toolCall", name: "search_docs", args: { q: "5" }, id: "bc_5" },
      { kind: "text", text: "Read all five." },
    ]);

    const sent = await sendChat(s, "Search docs 5 times");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === sent.run.id);
    });

    expect(mcpCalls).toBe(5);
    const calls = await s.stub.getToolCalls(s.botId, sent.run.id);
    expect(calls.find((c) => c.call_id === "bc_5" && c.status === "finished")).toBeDefined();
  });

  it("lets a slow call finish, refuses the next round and ends on successful Work", async () => {
    const s = await setupBot("budget-time");
    // The wrap-up request's start_work must not be cut off by a tiny old grace window.
    await s.stub.setWorkLimitsForTests({ mainChatMaxExternalMs: 60, finishGraceMs: 1 });
    const paired = await pairAndConnectNode(
      "mac-budget-t.local",
      [makeTool("fs_read", "fs", true, "Read a file.")],
      async (frame, node) => {
        await new Promise((resolve) => setTimeout(resolve, 90));
        node.ok(frame.id, "slow-file-contents", 90);
      },
    );

    await s.stub.scriptTurns([
      { kind: "toolCalls", calls: [
        { name: "fs_read", args: { path: "/slow" }, id: "bt_1" },
        { name: "fs_read", args: { path: "/sibling" }, id: "bt_parallel" },
      ] },
      { kind: "toolCalls", calls: [
        { name: "fs_read", args: { path: "/second" }, id: "bt_2" },
        { name: "start_work", args: { title: "Continue slow reads", brief: "Read /second", when_done: "card" }, id: "bt_sw" },
      ] },
      { kind: "text", text: "Work finished reading /second." },
    ]);

    const sent = await sendChat(s, "Read slow files");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) throw new Error("expected a run");

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      const works = await s.stub.listWorks(s.botId);
      return (
        events.some((e) => e.type === "run.finished" && e.runId === sent.run.id) &&
        works.length === 1 &&
        works[0]!.state === "done"
      );
    });

    expect(paired.node.calls()).toHaveLength(2);
    const calls = await s.stub.getToolCalls(s.botId, sent.run.id);
    expect(calls.find(c => c.call_id === "bt_parallel" && c.status === "finished")).toBeDefined();
    expect(calls.find(c => c.call_id === "bt_1" && c.status === "finished")).toBeDefined();
    expect(calls.find(c => c.call_id === "bt_2" && c.status === "refused")).toBeDefined();
    const finished = (await s.stub.listEvents(s.botId)).find(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    );
    expect(finished).toMatchObject({ status: "done", text: expect.stringContaining("Continue slow reads") });
    expect(finished).not.toHaveProperty("outcome");
    expect(calls.find((c) => c.call_id === "bt_sw" && c.status === "finished")).toBeDefined();
  });

  it("refuses connector calls and new owner requests together before cards or transport", async () => {
    const s = await setupBot("no-dispatch");
    let calls = 0;
    await addConnectorForTest(s.botId, "Docs", "search_docs", () => {
      calls++;
      return Response.json({ jsonrpc: "2.0", id: calls, result: { content: [] } });
    });
    const paired = await pairAndConnectNode("budget-allowed.local", [
      makeTool("share_file", "fs", true, "Share a file."),
    ]);
    const dispatchesAtStart = paired.node.calls().length;
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: 1 });
    await s.stub.scriptTurns([{ kind: "toolCalls", calls: [
      { name: "search_docs", args: { q: "1" }, id: "read" },
      { name: "ask_owner_first", args: { kind: "send", question: "Send?", target: "Send" }, id: "step" },
      { name: "request_secret", args: { purpose: "Connect", target: { kind: "model", id: "test" } }, id: "secret" },
      { name: "current_time", args: {}, id: "time" },
      { name: "share_file", args: { path: "/report.txt" }, id: "file" },
    ] }]);
    const sent = await sendChat(s, "Look up a document");
    if (!sent.accepted || sent.queued) throw new Error("expected a run");
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    ));
    expect(paired.node.calls()).toHaveLength(dispatchesAtStart + 1);
    expect(calls).toBe(0);
    const tools = await s.stub.getToolCalls(s.botId, sent.run.id);
    expect(tools.filter(row => row.status === "refused").map(row => row.call_id).sort())
      .toEqual(["read", "secret", "step"]);
    expect(tools).toContainEqual(expect.objectContaining({ call_id: "time", status: "finished" }));
    const chat = await s.stub.getHistory(s.botId, (await s.hub.getSession(s.sessionId))!);
    expect(chat.approvals ?? []).toEqual([]);
    expect(chat.secretRequests ?? []).toEqual([]);
  });

  it("preserves the wrap request's prose alongside Continue after a slow admitted call", async () => {
    const s = await setupBot("wrap-prose");
    await s.stub.setWorkLimitsForTests({ mainChatMaxExternalMs: 20 });
    await pairAndConnectNode("wrap-prose.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ], async (frame, node) => {
      await new Promise(resolve => setTimeout(resolve, 60));
      node.ok(frame.id, "Contents", 60);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "fs_read", args: { path: "/first" }, id: "first" },
      { kind: "text", text: "I checked the first file." },
    ]);
    const result = await sendChat(s, "Read files");
    if (!result.accepted || result.queued) throw new Error("expected a run");
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === result.run.id,
    ));
    const chat = await s.stub.getHistory(s.botId, (await s.hub.getSession(s.sessionId))!);
    expect(chat.messages[0]?.outcome?.action?.message).toBe("继续");
    expect(chat.messages[1]?.text).toBe("I checked the first file.");
  });

  it("keeps earlier prose and a streamed wrap answer without duplicating the partial final prefix", async () => {
    const s = await setupBot("wrap-prose-prior", { customOpenAi: true });
    // The wrap-up request must outlive the old grace window (50ms) without being aborted.
    await s.stub.setWorkLimitsForTests({ mainChatMaxExternalMs: 20, finishGraceMs: 50 });
    await pairAndConnectNode("wrap-prose-prior.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ], async (frame, node) => {
      await new Promise(resolve => setTimeout(resolve, 60));
      node.ok(frame.id, "Contents", 60);
    });
    let requests = 0;
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      requests++;
      if (requests === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: "Checking the first file." })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({
              tool_calls: [{ index: 0, id: "first", type: "function",
                function: { name: "fs_read", arguments: JSON.stringify({ path: "/first" }) } }],
            })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({}, "tool_calls")));
            controller.enqueue(SSE_ENCODER.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: "Here is the partial prefix " })));
          await new Promise(resolve => setTimeout(resolve, 200));
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: "and the final word." })));
          controller.enqueue(SSE_ENCODER.encode(sseChunk({}, "stop")));
          controller.enqueue(SSE_ENCODER.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch);
    const result = await sendChat(s, "Read files");
    if (!result.accepted || result.queued) throw new Error("expected a run");
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === result.run.id,
    ));
    const chat = await s.stub.getHistory(s.botId, (await s.hub.getSession(s.sessionId))!);
    expect(requests).toBe(2);
    expect(chat.messages[0]?.outcome?.action?.message).toBe("继续");
    expect(chat.messages[1]?.text).toBe("Checking the first file.\n\nHere is the partial prefix and the final word.");
  });

  it("wraps a failed handoff with a durable Continue action and a fresh next turn", async () => {
    const s = await setupBot("no-handoff");
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: 1 });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "start_work", args: { title: " ", brief: " " }, id: "invalid" },
    ]);
    const sent = await sendChat(s, "Try");
    if (!sent.accepted || sent.queued) throw new Error("chat not accepted");
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    ));
    const finished = (await s.stub.listEvents(s.botId)).find(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    );
    expect(finished).toMatchObject({ status: "done", outcome: {
      status: "notice", action: { label: "继续", message: "继续" },
    } });
    const history = await s.stub.getHistory(s.botId, (await s.hub.getSession(s.sessionId))!);
    expect(history.messages.map(message => message.role)).toEqual(["user"]);
    expect(history.messages[0]?.outcome?.status).toBe("notice");
    expect(await s.stub.listWorks(s.botId)).toHaveLength(0);
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: null });
    await s.stub.scriptTurns([{ kind: "text", text: "Fresh reply" }]);
    const continued = await sendChat(s, "继续");
    if (!continued.accepted || continued.queued) throw new Error("continue not accepted");
    expect(continued.run.id).not.toBe(sent.run.id);
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === continued.run.id && event.text === "Fresh reply",
    ));
  });

  it.each(["", "Partial answer"])("stops generation at the absolute deadline with visible prose %s", async (partial) => {
    const s = await setupBot("deadline-" + (partial ? "partial" : "hidden"), {
      customOpenAi: true,
    });
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: 80, finishGraceMs: 250 });
    let requests = 0;
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      requests++;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
          if (partial) controller.enqueue(SSE_ENCODER.encode(sseChunk({
            content: partial + "\n\n```spec\n{\"root\":",
          })));
          const signal = init?.signal ?? request.signal;
          const stop = () => controller.error(new DOMException("aborted", "AbortError"));
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch);
    const sent = await sendChat(s, "Write an answer");
    if (!sent.accepted || sent.queued) throw new Error("expected a run");
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    ));
    const session = await s.hub.getSession(s.sessionId);
    const chat = await s.stub.getHistory(s.botId, session!);
    expect(requests).toBe(1);
    expect(chat.messages[0]?.outcome?.action?.message).toBe("继续");
    expect(chat.messages).toHaveLength(partial ? 2 : 1);
    if (partial) {
      expect(chat.messages[1]!.text.trim()).toBe(partial);
      expect(chat.messages[1]!.blocks).toBeUndefined();
    }
  });

  it("preserves later streamed prose at the deadline even after an earlier completed card turn", async () => {
    const s = await setupBot("deadline-card-then-prose", {
      customOpenAi: true,
    });
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: 400, finishGraceMs: 250 });
    const cardContent = [
      "```spec",
      '{"op":"add","path":"/root","value":"card"}',
      '{"op":"add","path":"/elements/card","value":{"type":"Card","props":{},"children":["text"]}}',
      '{"op":"add","path":"/elements/text","value":{"type":"Text","props":{"text":"Card done"},"children":[]}}',
      "```",
    ].join("\n");
    const laterProse = "Later prose the owner saw.";
    let requests = 0;
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      requests += 1;
      if (requests === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: cardContent })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({
              tool_calls: [{
                index: 0,
                id: "card_turn_done",
                type: "function",
                function: { name: "current_time", arguments: "{}" },
              }],
            })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({}, "tool_calls")));
            controller.enqueue(SSE_ENCODER.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: laterProse })));
          const signal = init?.signal ?? request.signal;
          const stop = () => controller.error(new DOMException("aborted", "AbortError"));
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch);

    const sent = await sendChat(s, "Show card then answer");
    if (!sent.accepted || sent.queued) throw new Error("expected a run");
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    ));

    const finished = (await s.stub.listEvents(s.botId)).find(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    );
    expect(finished).toMatchObject({
      status: "done",
      outcome: { status: "notice", action: { label: "继续", message: "继续" } },
    });
    const finishedOutcomeText = finished && finished.type === "run.finished" ? finished.outcome?.text ?? "" : "";
    expect(finishedOutcomeText).toContain("时间上限");
    const finishedText = finished && finished.type === "run.finished" ? finished.text ?? "" : "";
    expect(finishedText.split(laterProse).length - 1).toBe(1);

    const chat = await s.stub.getHistory(s.botId, (await s.hub.getSession(s.sessionId))!);
    expect(requests).toBe(2);
    expect(chat.messages).toHaveLength(2);
    expect(chat.messages[0]?.outcome).toMatchObject({
      status: "notice",
      action: { label: "继续", message: "继续" },
    });
    expect(chat.messages[0]?.outcome?.text).toContain("时间上限");
    expect((chat.messages[1]?.text ?? "").split(laterProse).length - 1).toBe(1);
    expect(chat.messages[1]?.blocks).toBeUndefined();

    const tools = await s.stub.getToolCalls(s.botId, sent.run.id);
    const finishedTools = tools.filter((row) => row.status === "finished");
    expect(finishedTools).toHaveLength(1);
    expect(finishedTools[0]).toMatchObject({
      call_id: "card_turn_done",
      tool_name: "current_time",
      status: "finished",
    });
  });

  it("allows an answer inside grace after the active limit", async () => {
    const s = await setupBot("stream-grace");
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: 1 });
    await s.stub.scriptTurns([{ kind: "text", text: "Here it is" }]);
    const sent = await sendChat(s, "Hello");
    if (!sent.accepted || sent.queued) throw new Error("chat not accepted");
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === sent.run.id &&
        event.status === "done" && !event.outcome && event.text === "Here it is",
    ));
  });

  it("persists the budget watchdog as a durable Lifecycle job and wraps after DO eviction", async () => {
    const s = await setupBot("evict-watchdog", { customOpenAi: true });
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: 120, finishGraceMs: 250 });
    let requests = 0;
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      requests++;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
          controller.enqueue(SSE_ENCODER.encode(sseChunk({
            content: "Before eviction",
          })));
          const signal = init?.signal ?? request.signal;
          const stop = () => controller.error(new DOMException("aborted", "AbortError"));
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch);
    const sent = await sendChat(s, "Hold open across eviction");
    if (!sent.accepted || sent.queued) throw new Error("expected a run");
    const jobId = `chat-budget:${sent.run.id}`;
    await waitUntil(async () => runInDurableObject(s.stub as never, async (_bot: unknown, state) => {
      const rows = state.storage.sql
        .exec<{ id: string; fn: string }>("SELECT id, fn FROM cf_agents_jobs WHERE id = ?", jobId)
        .toArray();
      const alarm = await state.storage.getAlarm();
      return rows.length === 1 && rows[0]?.fn === "chatBudgetWake" && alarm !== null;
    }));
    await evictDurableObject(s.stub as never);
    await waitUntil(async () => (await s.stub.listEvents(s.botId)).some(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    ));
    const finished = (await s.stub.listEvents(s.botId)).find(
      event => event.type === "run.finished" && event.runId === sent.run.id,
    );
    expect(finished).toMatchObject({
      status: "done",
      outcome: { status: "notice", action: { label: "继续", message: "继续" } },
    });
    const chat = await s.stub.getHistory(s.botId, (await s.hub.getSession(s.sessionId))!);
    expect(chat.messages[0]?.outcome?.action?.message).toBe("继续");
    expect(chat.messages[1]?.text.trim()).toBe("Before eviction");
    expect(chat.messages[1]?.blocks).toBeUndefined();
    expect(requests).toBeGreaterThanOrEqual(1);
    const remaining = await runInDurableObject(s.stub as never, async (_bot: unknown, state) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT id FROM cf_agents_jobs WHERE id = ?", jobId)
        .toArray(),
    );
    expect(remaining).toEqual([]);
  });

  it("does NOT apply the main-chat time budget inside a Work thread", async () => {
    const s = await setupBot("work-no-budget");
    // Exhaust the main chat immediately. The Work thread still has no chat budget.
    await s.stub.setWorkLimitsForTests({ mainChatMaxActiveMs: 1, mainChatMaxExternalMs: 1 });
    const paired = await pairAndConnectNode("mac-work-nb.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ]);

    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Deep scan", brief: "Read 5 files", when_done: "card" },
        id: "wnb_sw",
      },
      // Work thread runs 5 external fs_read rounds -> all 5 MUST succeed!
      { kind: "toolCall", name: "fs_read", args: { path: "/1" }, id: "wnb_1" },
      { kind: "toolCall", name: "fs_read", args: { path: "/2" }, id: "wnb_2" },
      { kind: "toolCall", name: "fs_read", args: { path: "/3" }, id: "wnb_3" },
      { kind: "toolCall", name: "fs_read", args: { path: "/4" }, id: "wnb_4" },
      { kind: "toolCall", name: "fs_read", args: { path: "/5" }, id: "wnb_5" },
      { kind: "text", text: "Scanned all 5 files." },
    ]);

    await sendChat(s, "Scan 5 files in background");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });

    expect(paired.node.calls()).toHaveLength(5);
  });
});

// ---------------------------------------------------------------------------
// 4. Live Work list in main-chat context note + flat routing wired in start_work
// ---------------------------------------------------------------------------

describe("Live Work list in main-chat context note and flat selectWorkExecutor routing in start_work", () => {
  it("injects compact live Work list into main-chat context note only when Works exist", async () => {
    const s = await setupBot("live-list", { customOpenAi: true });

    const mainReqs: CapturedRequest[] = [];
    let mainStep = 0;
    let workStep = 0;

    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input.clone() : new Request(input, init);
      if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      const body = JSON.parse(await req.text());
      const parsed = parseCapturedRequest(body);
      const isWork = parsed.messagesText.includes("[Work: Build release]");

      if (isWork) {
        workStep += 1;
        if (workStep === 1) {
          return sseToolCalls([
            {
              id: "ll_ask",
              name: "ask_owner",
              args: JSON.stringify({ question: "Ship to staging or prod?" }),
            },
          ]);
        }
        return sseText("Waiting for owner answer: staging or prod?");
      }

      mainReqs.push(parsed);
      mainStep += 1;
      if (mainStep === 1) {
        return sseToolCalls([
          {
            id: "ll_sw",
            name: "start_work",
            args: JSON.stringify({
              title: "Build release",
              brief: "Prepare release build",
              when_done: "card",
            }),
          },
        ]);
      }
      if (mainStep === 2) {
        return sseText("Started build release.");
      }
      return sseText("Build release is waiting on your question.");
    }) as typeof fetch);

    // Turn 1: 0 Works -> context note has NO live Work list bloat.
    const r1 = await sendChat(s, "Build the release");
    expect(r1.accepted).toBe(true);
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "needs_you";
    });
    const work = (await s.stub.listWorks(s.botId))[0]!;
    expect(mainReqs[0]!.messagesText).not.toContain("Works for this bot");

    // Turn 2: now 1 active Work in needs_you (question) -> main-chat context note includes it!
    const r2 = await sendChat(s, "What is running?");
    expect(r2.accepted).toBe(true);
    if (!r2.accepted || r2.queued) return;
    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === r2.run.id);
    });

    const turn2Req = mainReqs[mainReqs.length - 1]!;
    expect(turn2Req.messagesText).toContain("Works for this bot (active and recent):");
    expect(turn2Req.messagesText).toContain(
      `${work.id}: Build release [needs_you (question); executor=${work.executor}]`,
    );
  });

  it("wires selectWorkExecutor flat routing into start_work (returns { executor, why }, tie-breaks by last used, and refuses locked unavailable agent)", async () => {
    const s = await setupBot("routing-start");
    const paired = await pairAndConnectNode("mac-route.local", [
      makeTool("agent_codex", "agent", false, "Codex CLI"),
      makeTool("agent_claude", "agent", false, "Claude CLI"),
      makeTool("fs_read", "fs", true, "Read a file"),
    ]);

    // Seed bot_work_jobs showing claude was used most recently on this machine -> flat tie-breaker picks claude!
    await runInDurableObject(s.rawStub as never, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO bot_work_jobs
           (call_id, work_id, run_id, agent_id, machine_id, cwd, state, started_at, ended_at)
         VALUES
           ('j_old', 'w_prev_1', 'r_prev_1', 'codex', ?, '/repo', 'done', 1000, 1100),
           ('j_new', 'w_prev_2', 'r_prev_2', 'claude', ?, '/repo', 'done', 2000, 2100)`,
        paired.machineId,
        paired.machineId,
      );
    });

    await s.stub.scriptTurns([
      // 1. Auto routing picks claude (flat priority + last-used tie-breaker).
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Auto routed task", brief: "Refactor src/", when_done: "card" },
        id: "rt_auto",
      },
      // 2. Locked unavailable agent ('opencode') is NEVER silently swapped to claude or codex!
      {
        kind: "toolCall",
        name: "start_work",
        args: {
          title: "Locked opencode task",
          brief: "Use opencode",
          executor: "opencode",
          when_done: "card",
        },
        id: "rt_locked_missing",
      },
      // 3. Explicit locked available agent ('codex') picks codex with executor_locked = true.
      {
        kind: "toolCall",
        name: "start_work",
        args: {
          title: "Locked codex task",
          brief: "Use codex",
          executor: "codex",
          when_done: "card",
        },
        id: "rt_locked_ok",
      },
      { kind: "text", text: "Done starting works." },
      // Work 1 and Work 2 complete.
      { kind: "text", text: "Auto claude work done." },
      { kind: "text", text: "Locked codex work done." },
    ]);

    const sent = await sendChat(s, "Test executor routing");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;

    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 2 && works.every((w) => w.state === "done");
    });

    const calls = await s.stub.getToolCalls(s.botId, sent.run.id);

    // 1. Auto picked claude on paired machine with honest `why`.
    const autoOut = JSON.parse(
      calls.find((c) => c.call_id === "rt_auto" && c.status === "finished")!.output!,
    ) as { executor: string; executor_locked: boolean; machine_id: string; why: string };
    expect(autoOut.executor).toBe("claude");
    expect(autoOut.executor_locked).toBe(false);
    expect(autoOut.machine_id).toBe(paired.machineId);
    expect(autoOut.why).toContain("claude");
    expect(autoOut.why).toContain("last used");

    // 2. Locked unavailable opencode returned needs_you error and did NOT create a swapped Work.
    const lockedMissing = calls.find((c) => c.call_id === "rt_locked_missing" && c.status === "error")!;
    const missingPayload = JSON.parse(lockedMissing.output!) as {
      executor: string;
      requested_executor: string;
      executor_locked: boolean;
      why: string;
    };
    expect(missingPayload.executor).toBe("needs_you");
    expect(missingPayload.requested_executor).toBe("opencode");
    expect(missingPayload.executor_locked).toBe(true);
    expect(missingPayload.why).toMatch(/opencode.*unavailable|locked/i);

    // 3. Locked available codex stored executor = codex, executor_locked = true.
    const lockedOk = JSON.parse(
      calls.find((c) => c.call_id === "rt_locked_ok" && c.status === "finished")!.output!,
    ) as { executor: string; executor_locked: boolean; machine_id: string; why: string };
    expect(lockedOk.executor).toBe("codex");
    expect(lockedOk.executor_locked).toBe(true);
    expect(lockedOk.machine_id).toBe(paired.machineId);
    expect(lockedOk.why).toContain("locked");

    const works = await s.stub.listWorks(s.botId);
    expect(works).toHaveLength(2);
    const autoWork = works.find((w) => w.title === "Auto routed task")!;
    const lockedWork = works.find((w) => w.title === "Locked codex task")!;
    expect(autoWork.executor).toBe("claude");
    expect(autoWork.executorLocked).toBe(false);
    expect(autoWork.targetMachineId).toBe(paired.machineId);
    expect(lockedWork.executor).toBe("codex");
    expect(lockedWork.executorLocked).toBe(true);
    expect(lockedWork.targetMachineId).toBe(paired.machineId);
  });

  it("pins a start_work target computer: runs its tools only there and refuses another computer", async () => {
    const s = await setupBot("target-machine");
    // Pair the target after the other computer so auto-selection would not pick it by accident.
    const other = await pairAndConnectNode("mac-other.local", FULL_MACHINE_TOOLS);
    const target = await pairAndConnectNode("mac-target.local", FULL_MACHINE_TOOLS);

    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: {
          title: "Pinned file task",
          brief: "Read the file on the target computer only.",
          when_done: "card",
          machine: target.name,
        },
        id: "rt_pinned_target",
      },
      { kind: "text", text: "Started pinned." },
      // Work run: tool call without a machine must go to the pinned computer.
      {
        kind: "toolCall",
        name: "fs_read",
        args: { path: "/tmp/target.txt" },
        id: "w_fs_default",
      },
      // Work run: naming another computer must fail instead of running there.
      {
        kind: "toolCall",
        name: "fs_read",
        args: { path: "/tmp/other.txt", machine: other.name },
        id: "w_fs_other",
      },
      { kind: "text", text: "Pinned work finished." },
    ]);

    const sent = await sendChat(s, "Read the file on the target computer");
    expect(sent.accepted).toBe(true);
    if (!sent.accepted || sent.queued) return;

    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });

    const works = await s.stub.listWorks(s.botId);
    expect(works[0]!.targetMachineId).toBe(target.machineId);
    expect(works[0]!.targetMachineId).not.toBe(other.machineId);

    const calls = await s.stub.getToolCalls(s.botId);
    const startCall = calls.find(
      (call) => call.call_id === "rt_pinned_target" && call.status === "finished",
    );
    expect(startCall).toBeTruthy();
    const startOut = JSON.parse(startCall!.output!) as {
      machine_id: string;
      machine_name: string;
    };
    expect(startOut.machine_id).toBe(target.machineId);
    expect(startOut.machine_name).toBe(target.name);

    const defaultCall = calls.find(
      (call) => call.call_id === "w_fs_default" && call.status === "finished",
    );
    expect(defaultCall).toBeTruthy();
    const otherCall = calls.find(
      (call) => call.call_id === "w_fs_other" && call.status === "error",
    );
    expect(otherCall).toBeTruthy();
    expect(otherCall!.output).toContain("pinned");
    expect(otherCall!.output).toContain(other.name);

    // Only the pinned computer received a machine call; the other one received none.
    expect(target.node.calls().length).toBeGreaterThanOrEqual(1);
    expect(target.node.calls().every((frame) => frame.mcp.params.name === "fs_read")).toBe(
      true,
    );
    expect(other.node.calls()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5. #313 & #314: Cloud Worker MCP exposure, dynamic server list, tool-call budget
// ---------------------------------------------------------------------------

describe("Cloud Worker MCP exposure (#313) and delegation / tool-call budget (#314)", () => {
  async function createMultiToolConnector(input: {
    botId: string;
    name: string;
    url: string;
    authKind: "none" | "token";
    token?: string;
    enabled: boolean;
    tools: Array<{
      name: string;
      description: string;
      inputSchema?: Record<string, unknown>;
      readonly: boolean;
      policy?: "allow" | "ask" | "off";
    }>;
  }): Promise<string> {
    const payload = {
      name: input.name,
      url: input.url,
      authKind: input.authKind,
      ...(input.token ? { token: input.token } : {}),
    };
    const createProof = await realAccessProof(
      hubStub("hub"),
      { kind: "connector-create", ...payload },
      { deviceId: "dev_wb_test", host: "hub.example.test" },
    );
    const createRes = await api("/api/connectors", {
      method: "POST",
      body: JSON.stringify({ ...payload, proof: createProof.proof }),
    });
    expect(createRes.status).toBe(201);
    const { connector } = (await createRes.json()) as { connector: ApiConnector };

    const testRes = await api(`/api/connectors/${encodeURIComponent(connector.id)}/test`, {
      method: "POST",
    });
    expect(testRes.status).toBe(200);

    if (input.enabled) {
      const enableProof = await realAccessProof(
        hubStub("hub"),
        { kind: "connector-bot-enable", connectorId: connector.id, botId: input.botId },
        { deviceId: "dev_wb_test", host: "hub.example.test" },
      );
      const enableRes = await api(
        `/api/connectors/${encodeURIComponent(connector.id)}/bots/${encodeURIComponent(input.botId)}`,
        { method: "PUT", body: JSON.stringify({ enabled: true, proof: enableProof.proof }) },
      );
      expect(enableRes.status).toBe(200);
    }

    for (const tool of input.tools) {
      if (!tool.policy || tool.policy === "ask") continue;
      const policyProof = await realAccessProof(
        hubStub("hub"),
        {
          kind: "connector-tool-policy",
          connectorId: connector.id,
          botId: input.botId,
          toolName: tool.name,
        },
        { deviceId: "dev_wb_test", host: "hub.example.test" },
      );
      const policyRes = await api(
        `/api/connectors/${encodeURIComponent(connector.id)}/bots/${encodeURIComponent(input.botId)}/tools/${encodeURIComponent(tool.name)}`,
        { method: "PUT", body: JSON.stringify({ policy: tool.policy, proof: policyProof.proof }) },
      );
      expect(policyRes.status).toBe(200);
    }

    return connector.id;
  }

  it("exposes all enabled connector MCPs (including GitHub MCP + remote HTTP) to cloud_pi Workers, enforces policies, excludes disabled connectors, injects auth platform-side without leaking secrets, and reflects changes fresh at Work start", async () => {
    const s = await setupBot("worker-mcps", { customOpenAi: true });
    const ghToken = "ghp_superSecretWorkerToken_987654321";
    const remoteToken = "tok_remoteHttpSecret_abcdef";
    const authHeaders = new Map<string, string | null>();
    const toolListByUrl = new Map<string, Array<Record<string, unknown>>>([
      [
        "https://api.githubcopilot.com/mcp/",
        [
          {
            name: "list_pull_requests",
            description: "List GitHub pull requests with secret-free schema.",
            inputSchema: { type: "object", properties: { repo: { type: "string" } } },
            annotations: { readOnlyHint: true },
          },
          {
            name: "create_issue",
            description: "Create a GitHub issue.",
            inputSchema: { type: "object", properties: { title: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
          {
            name: "delete_branch",
            description: "Delete a branch (disabled by policy).",
            inputSchema: { type: "object", properties: { ref: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
        ],
      ],
      [
        "https://docs.example.test/mcp",
        [
          {
            name: "search_docs",
            description: "Search internal docs.",
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
            annotations: { readOnlyHint: true },
          },
        ],
      ],
      [
        "https://disabled.example.test/mcp",
        [
          {
            name: "hidden_tool",
            description: "Must never appear when connector is disabled.",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      ],
    ]);

    setConnectorFetchForTests(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as { id?: unknown; method?: string; params?: { name?: string } })
          : {};
      if (body.method === "tools/call") {
        const hdrs = new Headers(init?.headers);
        authHeaders.set(url, hdrs.get("authorization"));
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: { content: [{ type: "text", text: `ok:${body.params?.name ?? ""}` }] },
        });
      }
      if (body.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 1,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-mcp", version: "1.0.0" },
          },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id ?? 2,
          result: { tools: toolListByUrl.get(url) ?? [] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id ?? 1, result: {} });
    });

    const ghId = await createMultiToolConnector({
      botId: s.botId,
      name: "GitHub",
      url: "https://api.githubcopilot.com/mcp/",
      authKind: "token",
      token: ghToken,
      enabled: true,
      tools: [
        { name: "list_pull_requests", description: "", readonly: true, policy: "allow" },
        { name: "create_issue", description: "", readonly: false, policy: "ask" },
        { name: "delete_branch", description: "", readonly: false, policy: "off" },
      ],
    });
    const docsId = await createMultiToolConnector({
      botId: s.botId,
      name: "Docs",
      url: "https://docs.example.test/mcp",
      authKind: "token",
      token: remoteToken,
      enabled: true,
      tools: [{ name: "search_docs", description: "", readonly: true, policy: "allow" }],
    });
    const disabledId = await createMultiToolConnector({
      botId: s.botId,
      name: "SecretDisabled",
      url: "https://disabled.example.test/mcp",
      authKind: "none",
      enabled: false,
      tools: [{ name: "hidden_tool", description: "", readonly: true, policy: "allow" }],
    });

    const mainReqs: Array<{ raw: string; parsed: CapturedRequest }> = [];
    const workReqs: Array<{ raw: string; parsed: CapturedRequest }> = [];
    let mainStep = 0;
    let work1Step = 0;
    let work2Started = false;

    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input.clone() : new Request(input, init);
      if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      const raw = await req.text();
      const body = JSON.parse(raw);
      const parsed = parseCapturedRequest(body);
      const isWork1 = parsed.messagesText.includes("[Work: Audit MCP]");
      const isWork2 = parsed.messagesText.includes("[Work: Fresh MCP]");

      if (isWork1) {
        workReqs.push({ raw, parsed });
        work1Step += 1;
        if (work1Step === 1) {
          return sseToolCalls([
            { id: "w1_gh", name: "list_pull_requests", args: JSON.stringify({ repo: "letsopen-ai/tinybots" }) },
            { id: "w1_docs", name: "search_docs", args: JSON.stringify({ q: "mcp" }) },
          ]);
        }
        return sseText("Checked GitHub PRs and Docs.");
      }

      if (isWork2) {
        work2Started = true;
        workReqs.push({ raw, parsed });
        return sseText("Fresh connector config checked.");
      }

      mainReqs.push({ raw, parsed });
      mainStep += 1;
      if (mainStep === 1) {
        return sseToolCalls([
          {
            id: "sw_1",
            name: "start_work",
            args: JSON.stringify({
              title: "Audit MCP",
              brief: "Call GitHub and Docs MCP tools",
              executor: "cloud_pi",
              when_done: "card",
            }),
          },
        ]);
      }
      if (mainStep === 2) {
        return sseText("Delegated to cloud_pi Worker.");
      }
      if (mainStep === 3) {
        return sseToolCalls([
          {
            id: "sw_2",
            name: "start_work",
            args: JSON.stringify({
              title: "Fresh MCP",
              brief: "Check refreshed MCP list",
              executor: "cloud_pi",
              when_done: "card",
            }),
          },
        ]);
      }
      return sseText("Started second Worker.");
    }) as typeof fetch);

    // First chat turn -> starts cloud_pi Work #1.
    const r1 = await sendChat(s, "Audit GitHub and Docs");
    expect(r1.accepted).toBe(true);
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });

    // Main-chat system prompt lists enabled MCP server names (no disabled, no full schemas injected into systemText).
    const mainSystem = mainReqs[0]!.parsed.systemText;
    expect(mainSystem).toContain("Available MCP servers for Workers: Docs, GitHub.");
    expect(mainSystem).not.toContain("SecretDisabled");
    expect(mainSystem).not.toContain("list_pull_requests");
    expect(mainSystem).not.toContain("inputSchema");
    expect(mainSystem).not.toContain(ghToken);
    expect(mainSystem).not.toContain(remoteToken);

    // cloud_pi Work #1 sees GitHub (allow + ask) and Docs, excludes policy='off' delete_branch and disabled connector!
    const work1Req = workReqs[0]!;
    expect(work1Req.parsed.toolNames).toContain("list_pull_requests");
    expect(work1Req.parsed.toolNames).toContain("create_issue");
    expect(work1Req.parsed.toolNames).toContain("search_docs");
    expect(work1Req.parsed.toolNames).not.toContain("delete_branch");
    expect(work1Req.parsed.toolNames).not.toContain("hidden_tool");
    // Credentials never leaked in prompt or tool schemas.
    expect(work1Req.raw).not.toContain(ghToken);
    expect(work1Req.raw).not.toContain(remoteToken);
    // Platform injected bearer tokens on the wire calls!
    expect(authHeaders.get("https://api.githubcopilot.com/mcp/")).toBe(`Bearer ${ghToken}`);
    expect(authHeaders.get("https://docs.example.test/mcp")).toBe(`Bearer ${remoteToken}`);

    // Now disable Docs and enable SecretDisabled -> next turn + Work #2 must reflect fresh config!
    await api(`/api/connectors/${encodeURIComponent(docsId)}/bots/${encodeURIComponent(s.botId)}`, {
      method: "PUT",
      body: JSON.stringify({ enabled: false }),
    });
    const enableDisabledProof = await realAccessProof(
      hubStub("hub"),
      { kind: "connector-bot-enable", connectorId: disabledId, botId: s.botId },
      { deviceId: "dev_wb_test", host: "hub.example.test" },
    );
    await api(`/api/connectors/${encodeURIComponent(disabledId)}/bots/${encodeURIComponent(s.botId)}`, {
      method: "PUT",
      body: JSON.stringify({ enabled: true, proof: enableDisabledProof.proof }),
    });

    const r2 = await sendChat(s, "Check refreshed MCP list");
    expect(r2.accepted).toBe(true);
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return work2Started && works.length === 2 && works.every((w) => w.state === "done");
    });

    // Main-chat prompt dynamically updated its Worker MCP server-name list!
    const refreshedMain = mainReqs.at(-1)!.parsed.systemText;
    expect(refreshedMain).toContain("Available MCP servers for Workers: GitHub, SecretDisabled.");
    expect(refreshedMain).not.toContain("Docs");
    // Work #2 reflects the fresh connector config at Work start!
    const work2Req = workReqs.at(-1)!;
    expect(work2Req.parsed.toolNames).toContain("list_pull_requests");
    expect(work2Req.parsed.toolNames).toContain("hidden_tool");
    expect(work2Req.parsed.toolNames).not.toContain("search_docs");
    void ghId;
  });

  it("enforces the small main-chat tool-call budget, reports count to model and UI, and restricts exhaustion to wrap-up or start_work", async () => {
    const s = await setupBot("tool-call-budget", { customOpenAi: true });
    await s.stub.setWorkLimitsForTests({ mainChatMaxToolCalls: 2 });
    const paired = await pairAndConnectNode("mac-tcb.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ]);

    const seenToolResults: string[] = [];
    let step = 0;
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input.clone() : new Request(input, init);
      if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      const body = JSON.parse(await req.text());
      const parsed = parseCapturedRequest(body);
      seenToolResults.push(parsed.messagesText);
      step += 1;
      if (step === 1) {
        return sseToolCalls([{ id: "tc_1", name: "fs_read", args: JSON.stringify({ path: "/1" }) }]);
      }
      if (step === 2) {
        return sseToolCalls([{ id: "tc_2", name: "fs_read", args: JSON.stringify({ path: "/2" }) }]);
      }
      // At exhaustion (2/2), return final wrap-up message with no more tool calls.
      return sseText("Wrapped up after reading 2 files.");
    }) as typeof fetch);

    const res = await sendChat(s, "Read multiple files");
    expect(res.accepted).toBe(true);
    if (!res.accepted || res.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === res.run.id);
    });

    // Model saw running count after call 1 and strict two-option exhaustion after call 2.
    expect(seenToolResults[1]).toContain("[Tool calls used this turn: 1/2 (1 remaining).");
    expect(seenToolResults[2]).toContain("Main-chat budget exhausted (2/2 tool calls used).");
    expect(seenToolResults[2]).toContain("EXACTLY ONE");
    expect(seenToolResults[2]).toContain("1. Reply to the user with ONE final wrap-up message");
    expect(seenToolResults[2]).toContain("2. Call start_work to hand off the unfinished work");

    // Visible toolUse on run.tool events, run.finished, and persisted assistant message!
    const events = await s.stub.listEvents(s.botId);
    const toolEvents = events.filter((e) => e.type === "run.tool" && e.runId === res.run.id);
    expect(toolEvents.some((e) => e.type === "run.tool" && e.toolUse?.used === 1 && e.toolUse.limit === 2)).toBe(true);
    expect(toolEvents.some((e) => e.type === "run.tool" && e.toolUse?.used === 2 && e.toolUse.limit === 2)).toBe(true);
    const finished = events.find((e) => e.type === "run.finished" && e.runId === res.run.id);
    expect(finished && finished.type === "run.finished" ? finished.status : null).toBe("done");
    expect(finished && finished.type === "run.finished" ? finished.toolUse : null).toEqual({
      used: 2,
      limit: 2,
    });
    expect(finished && finished.type === "run.finished" ? finished.outcome : "missing").toBeUndefined();
    expect(finished && finished.type === "run.finished" ? finished.text : null).toBe(
      "Wrapped up after reading 2 files.",
    );
    expect(finished && finished.type === "run.finished" ? finished.message?.text : null).toBe(
      "Wrapped up after reading 2 files.",
    );

    const history = (await s.stub.getHistory(
      s.botId,
      (await s.hub.getSession(s.sessionId))!,
    )) as ApiHistory;
    const userMsg = history.messages.find((m) => m.role === "user" && m.runId === res.run.id);
    expect(userMsg?.outcome).toBeUndefined();
    const assistant = history.messages.find((m) => m.role === "assistant" && m.runId === res.run.id);
    expect(assistant?.text).toBe("Wrapped up after reading 2 files.");
    expect(assistant?.toolUse).toEqual({ used: 2, limit: 2 });
    expect(paired.node.calls()).toHaveLength(2);
  });

  it("shows tool-call limit notice with Continue only when the cap is reached and the final reply is empty", async () => {
    const s = await setupBot("tool-call-empty-reply");
    await s.stub.setWorkLimitsForTests({ mainChatMaxToolCalls: 2 });
    const paired = await pairAndConnectNode("mac-tcb-empty.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ]);

    await s.stub.scriptTurns([
      { kind: "toolCall", name: "fs_read", args: { path: "/1" }, id: "tce_1" },
      { kind: "toolCall", name: "fs_read", args: { path: "/2" }, id: "tce_2" },
      { kind: "text", text: "" },
    ]);

    const res = await sendChat(s, "Read files and stop empty");
    expect(res.accepted).toBe(true);
    if (!res.accepted || res.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === res.run.id);
    });

    const events = await s.stub.listEvents(s.botId);
    const finished = events.find((e) => e.type === "run.finished" && e.runId === res.run.id);
    expect(finished).toMatchObject({
      type: "run.finished",
      runId: res.run.id,
      status: "done",
      toolUse: { used: 2, limit: 2 },
      outcome: {
        status: "notice",
        action: { label: "继续", message: "继续" },
      },
    });
    expect(finished && finished.type === "run.finished" ? finished.outcome?.text : "").toContain(
      "工具调用上限（2/2）",
    );
    expect(finished && finished.type === "run.finished" ? finished.message : "missing").toBeUndefined();

    const history = (await s.stub.getHistory(
      s.botId,
      (await s.hub.getSession(s.sessionId))!,
    )) as ApiHistory;
    expect(history.messages.map((m) => m.role)).toEqual(["user"]);
    expect(history.messages[0]?.outcome).toMatchObject({
      status: "notice",
      action: { label: "继续", message: "继续" },
    });
    expect(history.messages[0]?.outcome?.text).toContain("工具调用上限（2/2）");
    expect(paired.node.calls()).toHaveLength(2);
  });

  it("suppresses tool-call limit notice when a streamed wrap-up reply produces visible text chunks", async () => {
    const s = await setupBot("tool-call-stream-wrap", { customOpenAi: true });
    await s.stub.setWorkLimitsForTests({ mainChatMaxToolCalls: 2 });
    const paired = await pairAndConnectNode("mac-tcb-stream.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ]);

    let step = 0;
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input.clone() : new Request(input, init);
      if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      step += 1;
      if (step === 1) {
        return sseToolCalls([{ id: "tcs_1", name: "fs_read", args: JSON.stringify({ path: "/1" }) }]);
      }
      if (step === 2) {
        return sseToolCalls([{ id: "tcs_2", name: "fs_read", args: JSON.stringify({ path: "/2" }) }]);
      }
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: "已记录为 #359 " })));
          await new Promise((resolve) => setTimeout(resolve, 60));
          controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: "并已保存。" })));
          controller.enqueue(SSE_ENCODER.encode(sseChunk({}, "stop")));
          controller.enqueue(SSE_ENCODER.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch);

    const res = await sendChat(s, "Check files and summarize");
    expect(res.accepted).toBe(true);
    if (!res.accepted || res.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === res.run.id);
    });

    const events = await s.stub.listEvents(s.botId);
    const finished = events.find((e) => e.type === "run.finished" && e.runId === res.run.id);
    expect(finished && finished.type === "run.finished" ? finished.status : null).toBe("done");
    expect(finished && finished.type === "run.finished" ? finished.outcome : "missing").toBeUndefined();
    expect(finished && finished.type === "run.finished" ? finished.text : null).toBe("已记录为 #359 并已保存。");
    expect(finished && finished.type === "run.finished" ? finished.toolUse : null).toEqual({
      used: 2,
      limit: 2,
    });

    const history = (await s.stub.getHistory(
      s.botId,
      (await s.hub.getSession(s.sessionId))!,
    )) as ApiHistory;
    const userMsg = history.messages.find((m) => m.role === "user" && m.runId === res.run.id);
    const assistant = history.messages.find((m) => m.role === "assistant" && m.runId === res.run.id);
    expect(userMsg?.outcome).toBeUndefined();
    expect(assistant?.text).toBe("已记录为 #359 并已保存。");
    expect(assistant?.toolUse).toEqual({ used: 2, limit: 2 });
    expect(paired.node.calls()).toHaveLength(2);
  });

  it("suppresses tool-call limit notice when visible prose was emitted before the cap even if the final wrap-up is empty", async () => {
    const s = await setupBot("tool-call-earlier-prose", { customOpenAi: true });
    await s.stub.setWorkLimitsForTests({ mainChatMaxToolCalls: 2 });
    const paired = await pairAndConnectNode(
      "mac-tcb-earlier.local",
      [makeTool("fs_read", "fs", true, "Read a file.")],
      async (frame, node) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        node.ok(frame.id, "Contents", 60);
      },
    );

    let step = 0;
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input.clone() : new Request(input, init);
      if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      step += 1;
      if (step === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(SSE_ENCODER.encode(sseChunk({ role: "assistant" })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({ content: "先读取第一个文件。" })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({
              tool_calls: [{
                index: 0,
                id: "tcep_1",
                type: "function",
                function: { name: "fs_read", arguments: JSON.stringify({ path: "/1" }) },
              }],
            })));
            controller.enqueue(SSE_ENCODER.encode(sseChunk({}, "tool_calls")));
            controller.enqueue(SSE_ENCODER.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (step === 2) {
        return sseToolCalls([{ id: "tcep_2", name: "fs_read", args: JSON.stringify({ path: "/2" }) }]);
      }
      return sseText("");
    }) as typeof fetch);

    const res = await sendChat(s, "Read two files with early note");
    expect(res.accepted).toBe(true);
    if (!res.accepted || res.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((e) => e.type === "run.finished" && e.runId === res.run.id);
    });

    const events = await s.stub.listEvents(s.botId);
    const finished = events.find((e) => e.type === "run.finished" && e.runId === res.run.id);
    expect(finished && finished.type === "run.finished" ? finished.status : null).toBe("done");
    expect(finished && finished.type === "run.finished" ? finished.outcome : "missing").toBeUndefined();
    expect(finished && finished.type === "run.finished" ? finished.text : null).toBe("先读取第一个文件。");

    const history = (await s.stub.getHistory(
      s.botId,
      (await s.hub.getSession(s.sessionId))!,
    )) as ApiHistory;
    const userMsg = history.messages.find((m) => m.role === "user" && m.runId === res.run.id);
    const assistant = history.messages.find((m) => m.role === "assistant" && m.runId === res.run.id);
    expect(userMsg?.outcome).toBeUndefined();
    expect(assistant?.text).toBe("先读取第一个文件。");
    expect(assistant?.toolUse).toEqual({ used: 2, limit: 2 });
    expect(paired.node.calls()).toHaveLength(2);
  });

  it("persists tool-call limit notice only on the last user message of a flushed queued batch when the reply is empty", async () => {
    const s = await setupBot("tool-call-batch-notice");
    await s.stub.setWorkLimitsForTests({ mainChatMaxToolCalls: 1 });
    await pairAndConnectNode("mac-tcb-batch.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ]);
    await runInDurableObject(s.rawStub as never, async (bot: BotDO) => {
      await bot.setHoldTool(null, true);
    });
    await s.stub.scriptTurns([
      { kind: "toolCall", name: "current_time", args: {}, id: "held_batch" },
      { kind: "toolCall", name: "fs_read", args: { path: "/1" }, id: "batch_read" },
      { kind: "text", text: "" },
    ]);

    const first = await sendChat(s, "Hold first");
    expect(first.accepted).toBe(true);
    if (!first.accepted || first.queued) return;
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).parkedTools.length === 1);

    const one = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat tool-call-batch-notice",
      text: "Queued one",
      mode: "queue",
      clientId: "q_tcb_1",
    });
    const two = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat tool-call-batch-notice",
      text: "Queued two",
      mode: "queue",
      clientId: "q_tcb_2",
    });
    expect(one.accepted && one.queued).toBe(true);
    expect(two.accepted && two.queued).toBe(true);

    await s.stub.setHoldTool(null, false);
    const flushed = await s.stub.interruptQueuedMessages(
      s.botId,
      s.sessionId,
      "Chat tool-call-batch-notice",
    );
    expect(flushed.accepted).toBe(true);
    if (!flushed.accepted) return;
    expect(flushed.messages.map((message) => message.text)).toEqual(["Queued one", "Queued two"]);

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((event) => event.type === "run.finished" && event.runId === flushed.run.id);
    });

    const events = await s.stub.listEvents(s.botId);
    const finished = events.find(
      (event) => event.type === "run.finished" && event.runId === flushed.run.id,
    );
    expect(finished).toMatchObject({
      type: "run.finished",
      runId: flushed.run.id,
      status: "done",
      toolUse: { used: 1, limit: 1 },
      outcome: {
        status: "notice",
        action: { label: "继续", message: "继续" },
      },
    });
    expect(finished && finished.type === "run.finished" ? finished.outcome?.text : "").toContain(
      "工具调用上限（1/1）",
    );
    expect(finished && finished.type === "run.finished" ? finished.message : "missing").toBeUndefined();

    const history = (await s.stub.getHistory(
      s.botId,
      (await s.hub.getSession(s.sessionId))!,
    )) as ApiHistory;
    const batchUsers = history.messages.filter(
      (message) => message.role === "user" && message.runId === flushed.run.id,
    );
    expect(batchUsers.map((message) => message.text)).toEqual(["Queued one", "Queued two"]);
    expect(batchUsers[0]?.outcome).toBeUndefined();
    expect(batchUsers[1]?.outcome).toMatchObject({
      status: "notice",
      action: { label: "继续", message: "继续" },
    });
    expect(batchUsers[1]?.outcome?.text).toContain("工具调用上限（1/1）");
    expect(
      history.messages.filter(
        (message) => message.role === "assistant" && message.runId === flushed.run.id,
      ),
    ).toHaveLength(0);
  });

  it("preserves a card-only wrap-up reply at the tool-call cap without showing the limit notice", async () => {
    const s = await setupBot("tool-call-card-only", { customOpenAi: true });
    await s.stub.setWorkLimitsForTests({ mainChatMaxToolCalls: 1 });
    const paired = await pairAndConnectNode("mac-tcb-card.local", [
      makeTool("fs_read", "fs", true, "Read a file."),
    ]);

    const cardReply = [
      "```spec",
      '{"op":"add","path":"/root","value":"card"}',
      '{"op":"add","path":"/elements/card","value":{"type":"Card","props":{},"children":["text"]}}',
      '{"op":"add","path":"/elements/text","value":{"type":"Text","props":{"text":"Done at cap"},"children":[]}}',
      "```",
    ].join("\n");
    let step = 0;
    setModelFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input.clone() : new Request(input, init);
      if (req.method === "GET") return Response.json({ data: [{ id: "conn-model" }] });
      step += 1;
      if (step === 1) {
        return sseToolCalls([{ id: "tcc_1", name: "fs_read", args: JSON.stringify({ path: "/1" }) }]);
      }
      return sseText(cardReply);
    }) as typeof fetch);

    const res = await sendChat(s, "Read file and show summary card");
    expect(res.accepted).toBe(true);
    if (!res.accepted || res.queued) return;

    await waitUntil(async () => {
      const events = await s.stub.listEvents(s.botId);
      return events.some((event) => event.type === "run.finished" && event.runId === res.run.id);
    });

    const events = await s.stub.listEvents(s.botId);
    const finished = events.find(
      (event) => event.type === "run.finished" && event.runId === res.run.id,
    );
    expect(finished && finished.type === "run.finished" ? finished.status : null).toBe("done");
    expect(finished && finished.type === "run.finished" ? finished.outcome : "missing").toBeUndefined();
    expect(finished && finished.type === "run.finished" ? finished.toolUse : null).toEqual({
      used: 1,
      limit: 1,
    });
    expect(finished && finished.type === "run.finished" ? finished.message?.blocks?.length : 0).toBeGreaterThan(0);
    expect(JSON.stringify(finished && finished.type === "run.finished" ? finished.message?.blocks : null)).toContain(
      "Done at cap",
    );

    const history = (await s.stub.getHistory(
      s.botId,
      (await s.hub.getSession(s.sessionId))!,
    )) as ApiHistory;
    const userMsg = history.messages.find((message) => message.role === "user" && message.runId === res.run.id);
    const assistant = history.messages.find((message) => message.role === "assistant" && message.runId === res.run.id);
    expect(userMsg?.outcome).toBeUndefined();
    expect(assistant?.toolUse).toEqual({ used: 1, limit: 1 });
    expect(assistant?.blocks?.length ?? 0).toBeGreaterThan(0);
    expect(JSON.stringify(assistant?.blocks)).toContain("Done at cap");
    expect(paired.node.calls()).toHaveLength(1);
  });
});
