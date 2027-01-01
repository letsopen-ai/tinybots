import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NODE_CAPS_HEADER,
  NODE_CAP_MACHINE_REPORT,
  parseFrameJson,
  serializeFrame,
  type ApiEvent,
  type ApiSendResult,
  type Frame,
  type HubFeaturesFrame,
  type MachineSystemStats,
  type StatusFrame,
  type ToolDescriptor,
} from "@tinybots/protocol";
import type { BotDO } from "../src/bot-do";
import type { Env } from "../src/env";
import { HubStore } from "../src/hub/store";
import { handleMachineApi, handleMachinePublic } from "../src/machines";
import { hubStub, realAccessProof } from "./helpers";

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
} as unknown as ExecutionContext;

function makeEnv(): Env {
  return {
    HUB: env.HUB,
    BOT: env.BOT,
    FILE_RELAY: env.FILE_RELAY,
    ASSETS: env.ASSETS,
    PUBLIC_HOST: "hub.example.test",
    SESSION_SIGNING_KEY: ["test", "session", "key"].join("-"),
    CONNECTOR_MASTER_KEY: ["test", "connector", "master", "key"].join("-"),
    BOOTSTRAP_CODE_HASH: "unset",
  };
}

const testEnv = makeEnv();

const SAMPLE_STATS: MachineSystemStats = {
  source: "tiny-stats",
  measured_at: 1_798_372_800_000,
  cpu: { usage_pct: 16, cores: 16 },
  memory: { used_bytes: 42_949_672_960, total_bytes: 68_719_476_736, pressure: "Normal" },
  gpu: [{ name: "Apple M4 Max", usage_pct: 61, cores: 40 }],
  network: { interface: "en0", down: "1.2 MiB/s", up: "17 KiB/s" },
  volumes: 1,
  physical_disks: 3,
  smart: [
    { name: "APPLE SSD AP1024Z disk0", status: "No critical warnings", temperature_c: 37.9 },
    { name: "Built In SDXC Reader", status: "SMART not exposed by this connection" },
  ],
  processes: 20,
  sensors: { count: 128, batteries: 1, peripherals: 0 },
  sampler_ms: 12.36,
};

const FS_READ: ToolDescriptor = {
  def: {
    name: "fs_read",
    description: "Read a file.",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
  kind: "fs",
  readonly: true,
};

async function resetHub(): Promise<void> {
  const stub = hubStub("hub");
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    for (const table of [
      "machine_calls",
      "machine_usage_marks",
      "machine_agent_usage",
      "machine_reports",
      "machine_notes",
      "actions",
      "approvals",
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
        const idx = this.#waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.#waiters.splice(idx, 1);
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

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

async function pairMachine(
  identity: { pubkey: string },
  hostname: string,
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
      body: JSON.stringify({ code, pubkey: identity.pubkey, platform: "macos", hostname }),
    }),
    testEnv,
  );
  expect(response?.status).toBe(200);
  return (await response!.json()) as { machine_id: string; name: string };
}

async function connectNode(
  identity: { privateKey: CryptoKey; pubkey: string },
  machineId: string,
  options: { caps?: string[]; tools?: ToolDescriptor[] } = {},
): Promise<{ client: NodeClient; hubFeatures: HubFeaturesFrame }> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (options.caps && options.caps.length > 0) {
    headers[NODE_CAPS_HEADER] = options.caps.join(",");
  }
  const response = await handleMachinePublic(
    new Request("https://hub.example.test/ws/node", { headers }),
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
    node_version: "0.7.0",
  });
  const challenge = await client.nextFrame();
  if (challenge.t !== "challenge") throw new Error("expected challenge");
  client.send({
    t: "auth",
    sig: await signChallenge(identity.privateKey, challenge.nonce, machineId, "hub_main"),
  });
  const hubFeatures = await client.nextFrame();
  if (hubFeatures.t !== "hub_features") {
    throw new Error(`expected hub_features, got ${hubFeatures.t}`);
  }
  const status: StatusFrame = {
    t: "status",
    m: machineId,
    paused: false,
    tools_hash: "sha256:from-node",
    tools: options.tools ?? [FS_READ],
  };
  client.send(status);
  await waitUntil(async () => {
    const info = await hubStub("hub").getMachineInfo(machineId);
    return info?.online === true;
  });
  return { client, hubFeatures };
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
  ): Promise<Array<{ call_id: string; tool_name: string; status: string; output: string | null }>>;
}

async function setupBot(botId: string, name: string) {
  const hub = hubStub("hub");
  const sessionId = `sess_${botId}`;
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
    workEnabled: false,
  });
  await hub.createSession({ id: sessionId, botId, title: "Chat" });
  const rawStub = env.BOT.get(env.BOT.idFromName(botId));
  const stub = rawStub as unknown as BotRpc;
  await runInDurableObject(rawStub as never, async (bot: BotDO) => {
    await bot.configureTestModel({ turns: [] });
    await bot.ensureSession(botId, sessionId, "Chat");
  });
  return { hub, botId, sessionId, stub, rawStub };
}

async function runListComputers(
  s: Awaited<ReturnType<typeof setupBot>>,
  callId: string,
): Promise<{ computers: Array<Record<string, unknown>> }> {
  await s.stub.scriptTurns([
    { kind: "toolCall", name: "list_computers", args: {}, id: callId },
    { kind: "text", text: "Done." },
  ]);
  const res = await s.stub.sendMessage({
    botId: s.botId,
    sessionId: s.sessionId,
    sessionTitle: "Chat",
    text: `Check computers ${callId}`,
  });
  expect(res.accepted).toBe(true);
  if (!res.accepted) throw new Error("send refused");
  await waitUntil(
    async () =>
      (await s.stub.listEvents(s.botId, 0)).some(
        (event) => event.type === "run.finished" && event.runId === res.run.id,
      ),
    8000,
  );
  const calls = await s.stub.getToolCalls(s.botId, res.run.id);
  const listCall = calls.find(
    (call) => call.tool_name === "list_computers" && call.status === "finished",
  );
  expect(listCall?.output).toBeTruthy();
  return JSON.parse(listCall!.output!) as { computers: Array<Record<string, unknown>> };
}

describe("list_computers details: machine_report, TinyStats, and running Works (#286)", () => {
  beforeEach(async () => {
    await resetHub();
  });

  afterEach(() => {
    while (openClients.length > 0) {
      openClients.pop()?.close();
    }
  });

  it("stores, replaces, clears, and cascades machine_reports in HubStore", async () => {
    const hub = hubStub("hub-machine-reports-store");
    await runInDurableObject(hub, (_instance, state) => {
      const sql = state.storage.sql;
      const store = new HubStore(sql, {
        transactionSync: (fn) => state.storage.transactionSync(fn),
      });
      sql.exec(
        `INSERT INTO machines (id, name, state, platform, created_at, updated_at)
         VALUES ('m_store_1', 'studio', 'active', 'macos', 1, 1)`,
      );

      expect(store.getMachineReport("m_store_1")).toBeNull();

      // First upsert stores agents + stats and returns changed = true.
      expect(
        store.upsertMachineReport("m_store_1", ["codex", "codex", "claude"], SAMPLE_STATS, 100),
      ).toBe(true);
      const first = store.getMachineReport("m_store_1");
      expect(first).toEqual({
        machineId: "m_store_1",
        agents: ["codex", "claude"],
        stats: SAMPLE_STATS,
        updatedAt: 100,
      });

      // Identical report returns changed = false.
      expect(
        store.upsertMachineReport("m_store_1", ["codex", "claude"], SAMPLE_STATS, 200),
      ).toBe(false);

      // Sending null stats clears stored stats while keeping agents.
      expect(store.upsertMachineReport("m_store_1", ["codex", "claude"], null, 300)).toBe(true);
      const cleared = store.getMachineReport("m_store_1");
      expect(cleared).toEqual({
        machineId: "m_store_1",
        agents: ["codex", "claude"],
        updatedAt: 300,
      });
      expect(cleared && "stats" in cleared).toBe(false);

      // Revoking machine removes machine_reports row.
      store.revokeMachine("m_store_1");
      expect(store.getMachineReport("m_store_1")).toBeNull();

      // Deleting machine cascades machine_reports row.
      sql.exec(
        `INSERT INTO machines (id, name, state, platform, created_at, updated_at)
         VALUES ('m_store_2', 'mini', 'active', 'macos', 1, 1)`,
      );
      store.upsertMachineReport("m_store_2", ["pi"], null, 400);
      expect(store.getMachineReport("m_store_2")?.agents).toEqual(["pi"]);
      sql.exec("DELETE FROM machines WHERE id = 'm_store_2'");
      expect(store.getMachineReport("m_store_2")).toBeNull();
    });
  });

  it("gates hub_features.machine_report on NODE_CAPS and reflects agents + TinyStats (and omission) in list_computers", async () => {
    const s = await setupBot("bot_mr_details", "Reporter Bot");

    // 1. Modern node advertising `machine-report`
    const modernId = await generateIdentity();
    const modernPair = await pairMachine(modernId, "modern-mac.local");
    const modern = await connectNode(modernId, modernPair.machine_id, {
      caps: [NODE_CAP_MACHINE_REPORT],
    });
    expect(modern.hubFeatures.machine_report).toBe(true);

    // 2. Older node without `machine-report` cap
    const legacyId = await generateIdentity();
    const legacyPair = await pairMachine(legacyId, "legacy-mac.local");
    const legacy = await connectNode(legacyId, legacyPair.machine_id, { caps: [] });
    expect("machine_report" in legacy.hubFeatures).toBe(false);

    // Send machine_report from modern node with agents + TinyStats.
    modern.client.send({
      t: "machine_report",
      m: modernPair.machine_id,
      agents: ["codex", "claude", "pi"],
      stats: SAMPLE_STATS,
    });
    // Legacy node without cap sending machine_report must be ignored by Hub.
    legacy.client.send({
      t: "machine_report",
      m: legacyPair.machine_id,
      agents: ["grok"],
      stats: SAMPLE_STATS,
    });

    await waitUntil(async () => {
      const info = await s.hub.getMachineInfo(modernPair.machine_id);
      return info?.agents?.length === 3 && info.systemStats?.cpu?.usage_pct === 16;
    });

    const firstList = await runListComputers(s, "call_list_mr_1");
    const modernEntry = firstList.computers.find((c) => c.name === modernPair.name)!;
    const legacyEntry = firstList.computers.find((c) => c.name === legacyPair.name)!;

    expect(modernEntry).toBeDefined();
    expect(modernEntry.agents).toEqual(["codex", "claude", "pi"]);
    expect(modernEntry.stats).toEqual(SAMPLE_STATS);
    expect(modernEntry.runningWorks).toEqual([]);
    expect(modernEntry.online).toBe(true);
    expect(modernEntry.platform).toBe("macos");
    expect(modernEntry.usedBy).toEqual([]);

    expect(legacyEntry).toBeDefined();
    expect("agents" in legacyEntry).toBe(false);
    expect("stats" in legacyEntry).toBe(false);
    expect(legacyEntry.runningWorks).toEqual([]);
    expect(legacyEntry.online).toBe(true);

    // Subsequent machine_report without stats (TinyStats absent) clears `stats` while preserving `agents`.
    await runInDurableObject(s.hub, async (_hub, state) => {
      await state.storage.deleteAlarm();
    });
    modern.client.send({
      t: "machine_report",
      m: modernPair.machine_id,
      agents: ["codex"],
    });
    await waitUntil(async () => {
      const info = await s.hub.getMachineInfo(modernPair.machine_id);
      return info?.agents?.length === 1 && info.systemStats === undefined;
    });
    const alarmAfterReport = await runInDurableObject(s.hub, (_hub, state) =>
      state.storage.getAlarm(),
    );
    expect(alarmAfterReport).toBeNull();

    const secondList = await runListComputers(s, "call_list_mr_2");
    const updatedModern = secondList.computers.find((c) => c.name === modernPair.name)!;
    expect(updatedModern.agents).toEqual(["codex"]);
    expect("stats" in updatedModern).toBe(false);
  });

  it("includes running Works from caller bot and other bots while excluding unrelated works", async () => {
    const alpha = await setupBot("bot_works_alpha", "Alpha Bot");
    const beta = await setupBot("bot_works_beta", "Beta Bot");

    const idA = await generateIdentity();
    const pairA = await pairMachine(idA, "mac-alpha.local");
    await connectNode(idA, pairA.machine_id, { caps: [NODE_CAP_MACHINE_REPORT] });

    const idB = await generateIdentity();
    const pairB = await pairMachine(idB, "mac-beta.local");
    await connectNode(idB, pairB.machine_id, { caps: [NODE_CAP_MACHINE_REPORT] });

    // Seed bot_alpha Works: one running on mac-alpha (with active job), one running on mac-beta,
    // one paused on mac-alpha, one done on mac-alpha, and one cloud-only running Work.
    await runInDurableObject(alpha.rawStub as never, (_bot, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM bot_work_jobs");
      sql.exec("DELETE FROM bot_work");
      sql.exec(
        `INSERT INTO bot_work
           (id, title, brief, source, thread_session_id, state, when_done, executor,
            target_machine_id, current_run_id, created_at, started_at)
         VALUES
           ('wrk_own_a', 'Refactor parser', 'brief', 'chat', 'sess_w1', 'running', 'continue', 'codex', ?, 'run_own_a', 900, 950),
           ('wrk_own_b', 'Build docs', 'brief', 'chat', 'sess_w2', 'running', 'continue', 'claude', ?, 'run_own_b', 910, 960),
           ('wrk_own_paused', 'Paused task', 'brief', 'chat', 'sess_w3', 'paused', 'continue', 'codex', ?, 'run_own_p', 920, 970),
           ('wrk_own_done', 'Finished task', 'brief', 'chat', 'sess_w4', 'done', 'continue', 'codex', ?, NULL, 930, 980),
           ('wrk_own_cloud', 'Cloud research', 'brief', 'chat', 'sess_w5', 'running', 'continue', 'cloud_pi', NULL, 'run_own_c', 940, 990)`,
        pairA.machine_id,
        pairB.machine_id,
        pairA.machine_id,
        pairA.machine_id,
      );
      sql.exec(
        `INSERT INTO bot_work_jobs
           (call_id, work_id, run_id, agent_id, machine_id, cwd, state, started_at, ended_at)
         VALUES
           ('call_own_a_1', 'wrk_own_a', 'run_own_a', 'codex', ?, '/Users/dev/tinybot', 'running', 1000, NULL)`,
        pairA.machine_id,
      );
    });

    // Seed bot_beta Works: one running with active job on mac-alpha, one running via target_machine_id only.
    await runInDurableObject(beta.rawStub as never, (_bot, state) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM bot_work_jobs");
      sql.exec("DELETE FROM bot_work");
      sql.exec(
        `INSERT INTO bot_work
           (id, title, brief, source, thread_session_id, state, when_done, executor,
            target_machine_id, current_run_id, created_at, started_at)
         VALUES
           ('wrk_beta_job', 'Fix CI flake', 'brief', 'chat', 'sess_b1', 'running', 'continue', 'claude', ?, 'run_beta_1', 1500, 1600),
           ('wrk_beta_target', 'Audit deps', 'brief', 'chat', 'sess_b2', 'running', 'continue', 'auto', ?, 'run_beta_2', 1700, 1800)`,
        pairA.machine_id,
        pairA.machine_id,
      );
      sql.exec(
        `INSERT INTO bot_work_jobs
           (call_id, work_id, run_id, agent_id, machine_id, cwd, state, started_at, ended_at)
         VALUES
           ('call_beta_1', 'wrk_beta_job', 'run_beta_1', 'claude', ?, '/Users/dev/ci', 'running', 2000, NULL)`,
        pairA.machine_id,
      );
    });

    // Usage marks: both alpha and beta mark mac-alpha; usedBy must still show ONLY beta.
    await alpha.hub.setUsageMark({
      machineId: pairA.machine_id,
      botId: alpha.botId,
      sessionId: alpha.sessionId,
      runId: "run_own_a",
      state: "working",
      summary: "own work",
    });
    await alpha.hub.setUsageMark({
      machineId: pairA.machine_id,
      botId: beta.botId,
      sessionId: beta.sessionId,
      runId: "run_beta_1",
      state: "working",
      summary: "agent_claude",
    });

    const result = await runListComputers(alpha, "call_list_works_1");
    const compA = result.computers.find((c) => c.name === pairA.name)!;
    const compB = result.computers.find((c) => c.name === pairB.name)!;

    expect(compA).toBeDefined();
    expect(compA.usedBy).toEqual([
      expect.objectContaining({
        botId: beta.botId,
        botName: "Beta Bot",
        state: "working",
        summary: "agent_claude",
      }),
    ]);

    const worksA = compA.runningWorks as Array<Record<string, unknown>>;
    expect(worksA).toHaveLength(3);
    expect(worksA).toEqual(
      expect.arrayContaining([
        {
          id: "wrk_own_a",
          title: "Refactor parser",
          botId: alpha.botId,
          botName: "Alpha Bot",
          state: "running",
          executor: "codex",
          runId: "run_own_a",
          agentId: "codex",
          jobState: "running",
          cwd: "/Users/dev/tinybot",
          startedAt: 1000,
        },
        {
          id: "wrk_beta_job",
          title: "Fix CI flake",
          botId: beta.botId,
          botName: "Beta Bot",
          state: "running",
          executor: "claude",
          runId: "run_beta_1",
          agentId: "claude",
          jobState: "running",
          cwd: "/Users/dev/ci",
          startedAt: 2000,
        },
        {
          id: "wrk_beta_target",
          title: "Audit deps",
          botId: beta.botId,
          botName: "Beta Bot",
          state: "running",
          executor: "auto",
          runId: "run_beta_2",
          startedAt: 1800,
        },
      ]),
    );

    // Excluded: wrk_own_paused, wrk_own_done, wrk_own_cloud, wrk_own_b
    expect(worksA.map((w) => w.id)).not.toContain("wrk_own_paused");
    expect(worksA.map((w) => w.id)).not.toContain("wrk_own_done");
    expect(worksA.map((w) => w.id)).not.toContain("wrk_own_cloud");
    expect(worksA.map((w) => w.id)).not.toContain("wrk_own_b");

    // mac-beta has only wrk_own_b.
    const worksB = compB.runningWorks as Array<Record<string, unknown>>;
    expect(worksB).toEqual([
      {
        id: "wrk_own_b",
        title: "Build docs",
        botId: alpha.botId,
        botName: "Alpha Bot",
        state: "running",
        executor: "claude",
        runId: "run_own_b",
        startedAt: 960,
      },
    ]);
  });
});
