import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseFrameJson,
  serializeFrame,
  type ApiEvent,
  type ApiSendResult,
  type ApiWorkV2,
  type CallFrame,
  type Frame,
  type ResultFrame,
  type StatusFrame,
  type ToolDescriptor,
} from "@tinybots/protocol";
import type { Env } from "../src/env";
import type { BotDO } from "../src/bot-do";
import {
  MAX_ACTIVE_RPC_CALLS,
  RESERVED_CHAT_RPC_PERMITS,
  RpcPermitPool,
  folderKeyForTool,
  foldersOverlap,
  normalizeFolderPath,
  parentFolderPath,
} from "../src/broker/index";
import { handleMachineApi, handleMachinePublic } from "../src/machines";
import { hubStub, realAccessProof } from "./helpers";

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

const testEnv: Env = {
  HUB: env.HUB,
  BOT: env.BOT,
  FILE_RELAY: env.FILE_RELAY,
  ASSETS: env.ASSETS,
  PUBLIC_HOST: "hub.example.test",
  SESSION_SIGNING_KEY: ["test", "session", "key"].join("-"),
  CONNECTOR_MASTER_KEY: ["test", "connector", "master", "key"].join("-"),
  BOOTSTRAP_CODE_HASH: "unset",
};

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
      "routine_occurrences",
      "routine_tool_calls",
      "routines",
      "usage_records",
      "sessions",
      "memories",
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
      sql.exec(`DELETE FROM ${table}`);
    }
    sql.exec("DELETE FROM hub_settings WHERE key = '__pairing_attempts'");
  });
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

  nextFrame(timeoutMs = 2000): Promise<Frame> {
    const queued = this.#queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#waiters.findIndex((item) => item.timer === timer);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new Error("timed out waiting for node frame"));
      }, timeoutMs);
      this.#waiters.push({ resolve, reject, timer });
    });
  }

  close(): void {
    if (!this.closed) this.ws.close(1000, "test done");
  }
}

class FakeNode {
  readonly #calls: CallFrame[] = [];
  handler: ((frame: CallFrame, node: FakeNode) => void | Promise<void>) | null = null;

  constructor(
    readonly machineId: string,
    readonly client: NodeClient,
  ) {
    client.onFrame = (frame) => {
      if (frame.t === "call") {
        this.#calls.push(frame);
        if (this.handler) {
          void this.handler(frame, this);
        }
      }
    };
  }

  calls(): CallFrame[] {
    return [...this.#calls];
  }

  ok(callId: string, text: string): void {
    const result: ResultFrame = {
      t: "result",
      m: this.machineId,
      id: callId,
      status: "ok",
      ms: 5,
      mcp: {
        jsonrpc: "2.0",
        id: callId,
        result: { content: [{ type: "text", text }] },
      },
    };
    this.client.send(result);
  }
}

const openClients: NodeClient[] = [];

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

function makeTool(
  name: string,
  kind: ToolDescriptor["kind"],
  readonly: boolean,
): ToolDescriptor {
  return {
    def: {
      name,
      description: `${name} tool`,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          cmd: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          cwd: { type: "string" },
          task: { type: "string" },
        },
      },
    },
    kind,
    readonly,
  };
}

const FS_READ = makeTool("fs_read", "fs", true);
const FS_WRITE = makeTool("fs_write", "fs", false);
const RUN_EXEC = makeTool("run_exec", "run", false);
const AGENT_CODEX = makeTool("agent_codex", "agent", false);

async function pairMachine(
  identity: { pubkey: string },
  hostname: string,
  platform: "macos" | "windows" | "linux" = "macos",
): Promise<{ machine_id: string; name: string }> {
  const { deviceId, proof } = await realAccessProof(
    hubStub("hub"),
    { kind: "pairing-code" },
    { deviceId: "dev_test", host: "hub.example.test" },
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
  const response = await handleMachinePublic(
    new Request("https://hub.example.test/api/machines/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, pubkey: identity.pubkey, platform, hostname }),
    }),
    testEnv,
  );
  expect(response?.status).toBe(200);
  return (await response!.json()) as { machine_id: string; name: string };
}

async function connectNode(
  identity: { privateKey: CryptoKey; pubkey: string },
  machineId: string,
  tools: ToolDescriptor[],
  handler?: (frame: CallFrame, node: FakeNode) => void | Promise<void>,
): Promise<FakeNode> {
  const response = await handleMachinePublic(
    new Request("https://hub.example.test/ws/node", {
      headers: { Upgrade: "websocket" },
    }),
    testEnv,
  );
  expect(response?.status).toBe(101);
  const client = new NodeClient(response!.webSocket!);
  openClients.push(client);
  client.send({
    t: "hello",
    m: machineId,
    hub_id: "hub_main",
    platform: "macos",
    node_version: "0.2.1",
  });
  const challenge = await client.nextFrame();
  if (challenge.t !== "challenge") throw new Error("expected challenge");
  client.send({
    t: "auth",
    sig: await signChallenge(identity.privateKey, challenge.nonce, machineId, "hub_main"),
  });
  const node = new FakeNode(machineId, client);
  node.handler = handler ?? null;
  const status: StatusFrame = {
    t: "status",
    m: machineId,
    paused: false,
    tools_hash: "sha256:concurrency-test",
    tools,
  };
  client.send(status);
  await waitUntil(async () => (await hubStub("hub").getMachineInfo(machineId))?.online === true);
  return node;
}

interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  sendMessage(input: {
    botId: string;
    sessionId: string;
    sessionTitle: string;
    text: string;
  }): Promise<ApiSendResult>;
  listEvents(botId: string, after?: number): Promise<ApiEvent[]>;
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
  getDebugState(botId: string): Promise<{ parkedTools: unknown[]; asyncJobs?: unknown[] }>;
  listWorks(botId: string): Promise<ApiWorkV2[]>;
  setWorkLimitsForTests(input: {
    maxActiveWorks?: number | null;
    roundsNoteEvery?: number | null;
  }): Promise<void>;
}

async function setupBot(name: string) {
  const hub = hubStub("hub");
  const botId = `bot_conc_${name}`;
  const sessionId = `sess_conc_${name}`;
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

async function restartBotDo(
  rawStub: ReturnType<typeof env.BOT.get>,
  botId: string,
): Promise<ReturnType<typeof env.BOT.get>> {
  await runInDurableObject(rawStub as never, async (_bot: BotDO, state) => {
    await state.abort("test restart");
  }).catch(() => undefined);
  return env.BOT.get(env.BOT.idFromName(botId));
}

describe("broker folder normalization and RPC permit pool", () => {
  it("normalizes POSIX, home, Windows, and alias paths and detects folder overlap cleanly", () => {
    expect(normalizeFolderPath("/repo-a/")).toBe("/repo-a");
    expect(normalizeFolderPath("/repo-a//sub/..")).toBe("/repo-a");
    expect(normalizeFolderPath("~/repo-a/")).toBe("~/repo-a");
    expect(normalizeFolderPath("   ")).toBe("~");
    expect(normalizeFolderPath("C:\\Users\\Dev\\Repo-A\\", "windows")).toBe("c:/users/dev/repo-a");
    expect(parentFolderPath("/repo-a/src/app.ts")).toBe("/repo-a/src");
    expect(parentFolderPath("/file.txt")).toBe("/");
    expect(parentFolderPath("~/file.txt")).toBe("~");

    expect(foldersOverlap("/repo-a", "/repo-a")).toBe(true);
    expect(foldersOverlap("/repo-a", "/repo-a/src")).toBe(true);
    expect(foldersOverlap("/repo-a/src", "/repo-a")).toBe(true);
    expect(foldersOverlap("/repo-a", "/repo-b")).toBe(false);
    expect(foldersOverlap("/repo-a", "/repo-ab")).toBe(false);
    // Broad roots only conflict with themselves, not specific subfolders.
    expect(foldersOverlap("~", "~/repo-a")).toBe(false);
    expect(foldersOverlap("~", "~")).toBe(true);
    expect(foldersOverlap("/", "/repo-a")).toBe(false);

    expect(
      folderKeyForTool(
        { kind: "agent", wireName: "agent_codex", readonly: false },
        { cwd: "/repo-a/" },
      ),
    ).toEqual({ folderKey: "/repo-a", displayFolder: "/repo-a/" });
    expect(
      folderKeyForTool(
        { kind: "fs", wireName: "fs_write", readonly: false },
        { path: "/repo-a/src/index.ts", content: "hi" },
      ),
    ).toEqual({ folderKey: "/repo-a/src", displayFolder: "/repo-a/src" });
    expect(
      folderKeyForTool(
        { kind: "screen", wireName: "click", readonly: false },
        { x: 10 },
      ),
    ).toBeNull();
  });

  it("reserves 4 of 64 RPC permits for chat and wakes chat waiters before background waiters", async () => {
    expect(MAX_ACTIVE_RPC_CALLS).toBe(64);
    expect(RESERVED_CHAT_RPC_PERMITS).toBe(4);
    const pool = new RpcPermitPool(MAX_ACTIVE_RPC_CALLS, RESERVED_CHAT_RPC_PERMITS);
    const bgReleases: Array<() => void> = [];

    // 60 background permits succeed immediately (64 total minus 4 reserved for chat).
    for (let i = 0; i < 60; i += 1) {
      bgReleases.push(await pool.acquire("background"));
    }

    // 61st background caller must wait because 4 slots are reserved for chat.
    let bg61Acquired = false;
    let bg61Release: (() => void) | undefined;
    const bg61Promise = pool.acquire("background").then((release) => {
      bg61Acquired = true;
      bg61Release = release;
    });
    await Promise.resolve();
    expect(bg61Acquired).toBe(false);

    // 4 chat callers succeed immediately using the 4 reserved slots.
    const chatReleases = [
      await pool.acquire("chat"),
      await pool.acquire("chat"),
      await pool.acquire("chat"),
      await pool.acquire("chat"),
    ];
    expect(bg61Acquired).toBe(false);

    // 5th chat caller waits, and when a background slot frees up it beats bg61!
    const wakeOrder: string[] = [];
    const chat5Promise = pool.acquire("chat").then((release) => {
      wakeOrder.push("chat5");
      return release;
    });
    const bg61Track = bg61Promise.then(() => {
      wakeOrder.push("bg61");
    });

    bgReleases.shift()!();
    const chat5Release = await chat5Promise;
    expect(wakeOrder).toEqual(["chat5"]);
    expect(bg61Acquired).toBe(false);

    // Releasing another background slot now wakes bg61.
    bgReleases.shift()!();
    await bg61Track;
    expect(wakeOrder).toEqual(["chat5", "bg61"]);

    // Clean up all permits.
    for (const release of chatReleases) release();
    chat5Release();
    bg61Release?.();
    for (const release of bgReleases) release();
  });
});

describe("MachineBroker high concurrency & per-folder write isolation", () => {
  beforeEach(async () => {
    await resetHub();
  });

  afterEach(() => {
    while (openClients.length > 0) {
      openClients.pop()?.close();
    }
  });

  it("runs main-chat fs_read and run_exec in /repo-b concurrently with a parked agent_codex in /repo-a", async () => {
    const s = await setupBot("diff-folders");
    const identity = await generateIdentity();
    const pair = await pairMachine(identity, "mbp-conc");
    let codexFrame: CallFrame | null = null;
    let readFrame: CallFrame | null = null;
    let runBFrame: CallFrame | null = null;
    let writeBFrame: CallFrame | null = null;

    const node = await connectNode(
      identity,
      pair.machine_id,
      [FS_READ, FS_WRITE, RUN_EXEC, AGENT_CODEX],
      (frame) => {
        const wire = frame.mcp.params.name;
        if (wire === "agent_codex") {
          codexFrame = frame;
        } else if (wire === "fs_read") {
          readFrame = frame;
          node.ok(frame.id, "file-contents");
        } else if (wire === "run_exec") {
          runBFrame = frame;
          node.ok(frame.id, "ran-in-repo-b");
        } else if (wire === "fs_write") {
          writeBFrame = frame;
          node.ok(frame.id, "wrote-in-repo-b");
        }
      },
    );

    // Start a Work thread that parks agent_codex in /repo-a.
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Refactor repo-a", brief: "Run codex in /repo-a", when_done: "card" },
        id: "call_sw_codex_a",
      },
      { kind: "text", text: "Started Work." },
      {
        kind: "toolCall",
        name: "agent_codex",
        args: { task: "long refactor", cwd: "/repo-a" },
        id: "call_codex_a",
      },
      { kind: "text", text: "Codex finished." },
    ]);
    const res1 = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Refactor repo-a",
    });
    expect(res1.accepted).toBe(true);
    if (!res1.accepted) return;
    await waitUntil(() => codexFrame !== null);
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).asyncJobs?.length === 1);

    // Session 2 runs fs_read + run_exec in /repo-b + fs_write in /repo-c/out.txt
    // while agent_codex is still parked in /repo-a!
    const chat2 = await s.hub.createSession({
      id: `${s.sessionId}_2`,
      botId: s.botId,
      title: "Chat 2",
    });
    await s.stub.ensureSession(s.botId, chat2.id, chat2.title);
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: [
          { name: "fs_read", args: { path: "/repo-a/README.md" }, id: "call_read_a" },
          { name: "run_exec", args: { cmd: "git", args: ["status"], cwd: "/repo-b" }, id: "call_run_b" },
          { name: "fs_write", args: { path: "/repo-c/out.txt", content: "ok" }, id: "call_write_c" },
        ],
      },
      { kind: "text", text: "All concurrent calls finished." },
    ]);
    const res2 = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: chat2.id,
      sessionTitle: chat2.title,
      text: "Inspect and run in repo-b",
    });
    expect(res2.accepted).toBe(true);
    if (!res2.accepted) return;

    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === res2.run.id &&
          event.status === "done",
      ),
    );
    expect(readFrame).not.toBeNull();
    expect(runBFrame).not.toBeNull();
    expect(writeBFrame).not.toBeNull();
    // Codex in /repo-a is STILL running & parked.
    expect((await s.stub.getDebugState(s.botId)).asyncJobs).toHaveLength(1);

    await s.stub.scriptTurns([{ kind: "text", text: "Codex finished." }]);
    node.ok(codexFrame!.id, "refactor complete");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
  });

  it("serializes same-folder synchronous writes and returns immediate busy error to chat when a parked job holds the folder", async () => {
    const s = await setupBot("same-folder");
    const identity = await generateIdentity();
    const pair = await pairMachine(identity, "mbp-same");
    const orderLog: string[] = [];
    let codexFrame: CallFrame | null = null;

    const node = await connectNode(
      identity,
      pair.machine_id,
      [FS_WRITE, RUN_EXEC, AGENT_CODEX],
      async (frame) => {
        const wire = frame.mcp.params.name;
        if (wire === "fs_write") {
          const path = String((frame.mcp.params.arguments as { path?: string } | undefined)?.path ?? "");
          orderLog.push(`start:${path}`);
          if (path.endsWith("first.txt")) {
            await new Promise((resolve) => setTimeout(resolve, 120));
          }
          node.ok(frame.id, "wrote");
          orderLog.push(`end:${path}`);
        } else if (wire === "agent_codex") {
          codexFrame = frame;
        } else {
          orderLog.push(`unexpected:${wire}`);
          node.ok(frame.id, "ok");
        }
      },
    );

    // Part A: Two synchronous fs_write calls in the same folder serialize in order.
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: [
          { name: "fs_write", args: { path: "/repo-a/first.txt", content: "1" }, id: "call_w1" },
          { name: "fs_write", args: { path: "/repo-a/second.txt", content: "2" }, id: "call_w2" },
        ],
      },
      { kind: "text", text: "Serialized." },
    ]);
    const ser = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Write two files",
    });
    expect(ser.accepted).toBe(true);
    if (!ser.accepted) return;
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) => event.type === "run.finished" && event.runId === ser.run.id,
      ),
    );
    expect(orderLog).toEqual([
      "start:/repo-a/first.txt",
      "end:/repo-a/first.txt",
      "start:/repo-a/second.txt",
      "end:/repo-a/second.txt",
    ]);

    // Part B: A Work parks agent_codex in /repo-a; main chat writes in /repo-a (and /repo-a/src/f.ts)
    // immediately get a clear busy error naming the Work and folder without waiting in memory.
    await s.stub.scriptTurns([
      // Main chat turn 1: starts Work 1
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Refactor core", brief: "Run codex in /repo-a" },
        id: "call_start_w1",
      },
      // Main chat turn 2 (after start_work returns): finishes main chat turn 1
      { kind: "text", text: "Started Work." },
      // Work 1 turn 1: parks agent_codex in /repo-a
      {
        kind: "toolCall",
        name: "agent_codex",
        args: { task: "refactor", cwd: "/repo-a" },
        id: "call_work_codex",
      },
    ]);
    const startRes = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Kick off work",
    });
    expect(startRes.accepted).toBe(true);
    await waitUntil(() => codexFrame !== null);
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).asyncJobs?.length === 1);
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) => event.type === "run.finished" && startRes.accepted && event.runId === startRes.run.id,
      ),
    );

    // Main chat tries run_exec in /repo-a and fs_write in /repo-a/src/app.ts:
    // both must fail IMMEDIATELY with clear busy messages naming the Work and folder.
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: [
          { name: "run_exec", args: { cmd: "make", args: [], cwd: "/repo-a/" }, id: "call_chat_run_a" },
          { name: "fs_write", args: { path: "/repo-a/src/app.ts", content: "x" }, id: "call_chat_write_sub" },
        ],
      },
      { kind: "text", text: "Reported busy." },
    ]);
    const busyRes = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Touch repo-a",
    });
    expect(busyRes.accepted).toBe(true);
    if (!busyRes.accepted) return;
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) => event.type === "run.finished" && event.runId === busyRes.run.id,
      ),
    );
    const busyCalls = await s.stub.getToolCalls(s.botId, busyRes.run.id);
    const runErr = busyCalls.find((c) => c.call_id === "call_chat_run_a" && c.status === "error");
    const writeErr = busyCalls.find((c) => c.call_id === "call_chat_write_sub" && c.status === "error");
    expect(runErr?.output).toContain("/repo-a");
    expect(runErr?.output).toContain("agent_codex");
    expect(runErr?.output).toContain("Refactor core");
    expect(writeErr?.output).toContain("/repo-a/src");
    expect(writeErr?.output).toContain("agent_codex");
    expect(writeErr?.output).toContain("Refactor core");
    // Neither conflicting call reached the node.
    expect(orderLog.filter((item) => item.startsWith("unexpected:"))).toHaveLength(0);

    // Finish Work 1 cleanly.
    await s.stub.scriptTurns([{ kind: "text", text: "Work 1 done." }]);
    node.ok(codexFrame!.id, "codex done");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
  });

  it("does not starve main-chat fs_read or run_exec when 5 agent_codex jobs are parked across machines", async () => {
    const s = await setupBot("no-starvation");
    const nodes: Array<{ name: string; node: FakeNode; codexFrames: CallFrame[] }> = [];
    for (let i = 1; i <= 5; i += 1) {
      const id = await generateIdentity();
      const pair = await pairMachine(id, `mac-${i}`);
      const codexFrames: CallFrame[] = [];
      const node = await connectNode(id, pair.machine_id, [FS_READ, RUN_EXEC, AGENT_CODEX], (frame) => {
        if (frame.mcp.params.name === "agent_codex") {
          codexFrames.push(frame);
        } else {
          node.ok(frame.id, `ok-on-mac-${i}`);
        }
      });
      nodes.push({ name: pair.name, node, codexFrames });
    }

    // Park 5 simultaneous agent_codex jobs across 5 machines inside a Work thread (exceeding old MAX_IN_FLIGHT = 4).
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "5 Codex jobs", brief: "Run 5 codex jobs across machines", when_done: "card" },
        id: "call_sw_park5",
      },
      { kind: "text", text: "Started 5 jobs." },
      {
        kind: "toolCalls",
        calls: nodes.map((entry, idx) => ({
          name: "agent_codex",
          args: { machine: entry.name, task: `job ${idx + 1}`, cwd: "/repo-a" },
          id: `call_park_${idx + 1}`,
        })),
      },
      { kind: "text", text: "All 5 parked jobs done." },
    ]);
    const parkedRun = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Start 5 codex jobs",
    });
    expect(parkedRun.accepted).toBe(true);
    if (!parkedRun.accepted) return;

    await waitUntil(() => nodes.every((entry) => entry.codexFrames.length === 1));
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).asyncJobs?.length === 5);

    // While ALL 5 agent_codex jobs are parked, another chat runs readonly fs_read AND run_exec in /repo-b!
    const chat2 = await s.hub.createSession({
      id: `${s.sessionId}_2`,
      botId: s.botId,
      title: "Interactive chat",
    });
    await s.stub.ensureSession(s.botId, chat2.id, chat2.title);
    await s.stub.scriptTurns([
      {
        kind: "toolCalls",
        calls: [
          { name: "fs_read", args: { machine: nodes[0]!.name, path: "/repo-a/file.ts" }, id: "call_main_read" },
          {
            name: "run_exec",
            args: { machine: nodes[0]!.name, cmd: "pwd", args: [], cwd: "/repo-b" },
            id: "call_main_run",
          },
        ],
      },
      { kind: "text", text: "Main chat unblocked." },
    ]);
    const mainRun = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: chat2.id,
      sessionTitle: chat2.title,
      text: "Quick read and run",
    });
    expect(mainRun.accepted).toBe(true);
    if (!mainRun.accepted) return;

    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === mainRun.run.id &&
          event.status === "done",
      ),
    );
    expect(
      nodes[0]!.node.calls().some((call) => call.mcp.params.name === "fs_read"),
    ).toBe(true);
    expect(
      nodes[0]!.node.calls().some((call) => call.mcp.params.name === "run_exec"),
    ).toBe(true);

    // Release all 5 parked jobs cleanly (re-script completion turn since mainRun replaced the script queue).
    await s.stub.scriptTurns([{ kind: "text", text: "All 5 parked jobs done." }]);
    for (const entry of nodes) {
      entry.node.ok(entry.codexFrames[0]!.id, "done");
    }
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
  });

  it("durably parks a second Work waiting on the same folder across a DO restart and wakes it when the first job finishes", async () => {
    const s = await setupBot("work-folder-wait");
    await s.stub.setWorkLimitsForTests({ maxActiveWorks: 4 });
    const identity = await generateIdentity();
    const pair = await pairMachine(identity, "mbp-work");
    let codexFrame: CallFrame | null = null;
    let work2RunFrame: CallFrame | null = null;

    const node = await connectNode(
      identity,
      pair.machine_id,
      [RUN_EXEC, AGENT_CODEX],
      (frame) => {
        if (frame.mcp.params.name === "agent_codex") {
          codexFrame = frame;
        } else if (frame.mcp.params.name === "run_exec") {
          work2RunFrame = frame;
          node.ok(frame.id, "work 2 ran after work 1");
        }
      },
    );

    // Start Work 1 and park agent_codex in /repo-a.
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Work One", brief: "Codex in /repo-a" },
        id: "call_sw_1",
      },
      { kind: "text", text: "Started Work 1." },
      {
        kind: "toolCall",
        name: "agent_codex",
        args: { task: "edit repo-a", cwd: "/repo-a" },
        id: "call_w1_codex",
      },
    ]);
    const r1 = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Start work 1",
    });
    expect(r1.accepted).toBe(true);
    await waitUntil(() => codexFrame !== null);
    await waitUntil(async () => (await s.stub.getDebugState(s.botId)).asyncJobs?.length === 1);
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) => event.type === "run.finished" && r1.accepted && event.runId === r1.run.id,
      ),
    );

    // Start Work 2 which also targets /repo-a: it must durably park in bot_folder_waits
    // instead of dispatching to the node or waiting in memory.
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Work Two", brief: "Run tests in /repo-a" },
        id: "call_sw_2",
      },
      { kind: "text", text: "Started Work 2." },
      {
        kind: "toolCall",
        name: "run_exec",
        args: { cmd: "pytest", args: [], cwd: "/repo-a" },
        id: "call_w2_run",
      },
    ]);
    const r2 = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Start work 2",
    });
    expect(r2.accepted).toBe(true);
    await waitUntil(async () => {
      const waitCount = await runInDurableObject(s.rawStub as never, (_bot: BotDO, state) =>
        state.storage.sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM bot_folder_waits")
          .toArray()[0]?.count ?? 0,
      );
      return waitCount === 1;
    });
    expect(work2RunFrame).toBeNull();

    // Restart the Bot DO while Work 1 is parked in bot_async_jobs and Work 2 is parked in bot_folder_waits!
    const freshRaw = await restartBotDo(s.rawStub, s.botId);
    const fresh = freshRaw as unknown as BotRpc;
    await runDurableObjectAlarm(freshRaw as never).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(work2RunFrame).toBeNull();

    // Queue completion turns for Work 1 and Work 2, then finish Work 1's agent_codex job.
    await fresh.scriptTurns([
      { kind: "text", text: "Work 1 finished." },
      { kind: "text", text: "Work 2 finished." },
    ]);
    node.ok(codexFrame!.id, "work 1 codex done");

    // Work 2 wakes automatically and dispatches run_exec in /repo-a!
    await waitUntil(() => work2RunFrame !== null, 8000);
    await waitUntil(async () => {
      const works = await fresh.listWorks(s.botId);
      return works.length === 2 && works.every((work) => work.state === "done");
    }, 10_000);
  });

  it("reserves 4 active RPC permits for main chat when 60+ synchronous Work RPCs are in flight", async () => {
    const s = await setupBot("chat-permit-reserve");
    const identity = await generateIdentity();
    const pair = await pairMachine(identity, "mbp-permits");
    const workReadFrames: CallFrame[] = [];
    let chatReadFrame: CallFrame | null = null;

    const node = await connectNode(identity, pair.machine_id, [FS_READ], (frame) => {
      const path = String((frame.mcp.params.arguments as { path?: string } | undefined)?.path ?? "");
      if (path.startsWith("/chat/")) {
        chatReadFrame = frame;
        node.ok(frame.id, "chat read ok");
      } else {
        workReadFrames.push(frame);
      }
    });

    // Work 1 fires 61 simultaneous synchronous fs_read calls: background quota caps it at 60 in flight,
    // leaving 4 permits reserved exclusively for interactive chat.
    const workCalls = Array.from({ length: 61 }, (_, i) => ({
      name: "fs_read",
      args: { path: `/work/file-${i + 1}.txt` },
      id: `call_bg_read_${i + 1}`,
    }));
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "start_work",
        args: { title: "Heavy reader", brief: "Read 15 files" },
        id: "call_start_reader",
      },
      { kind: "text", text: "Started reader Work." },
      { kind: "toolCalls", calls: workCalls },
    ]);
    const startRes = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Start heavy reader",
    });
    expect(startRes.accepted).toBe(true);
    await waitUntil(() => workReadFrames.length >= 60);
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) => event.type === "run.finished" && startRes.accepted && event.runId === startRes.run.id,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    // 61st Work call must wait behind the 60-slot background ceiling!
    expect(workReadFrames).toHaveLength(60);

    // Main chat issues fs_read while all 60 background permits are held:
    // must immediately use one of the 4 reserved chat permits and finish!
    await s.stub.scriptTurns([
      {
        kind: "toolCall",
        name: "fs_read",
        args: { path: "/chat/priority.txt" },
        id: "call_chat_priority",
      },
      { kind: "text", text: "Chat read succeeded immediately." },
    ]);
    const chatRes = await s.stub.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Main chat",
      text: "Read priority file",
    });
    expect(chatRes.accepted).toBe(true);
    if (!chatRes.accepted) return;
    await waitUntil(async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) =>
          event.type === "run.finished" &&
          event.runId === chatRes.run.id &&
          event.status === "done",
      ),
    );
    expect(chatReadFrame).not.toBeNull();
    // 61st Work call is still waiting until one of the 60 background calls finishes.
    expect(workReadFrames).toHaveLength(60);

    // Release Work calls and verify Work finishes cleanly.
    await s.stub.scriptTurns([{ kind: "text", text: "Reader Work done." }]);
    for (const frame of [...workReadFrames]) {
      node.ok(frame.id, "ok");
    }
    await waitUntil(() => workReadFrames.length === 61);
    node.ok(workReadFrames[60]!.id, "ok");
    await waitUntil(async () => {
      const works = await s.stub.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
  });
});
