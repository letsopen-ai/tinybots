import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { ApiWorkV2 } from "@tinybots/protocol";
import { resolveRequestedMachine } from "../src/work/executor";
import { hubStub } from "./helpers";

interface ToolCallRow {
  call_id: string;
  tool_name: string;
  status: string;
  output: string | null;
  machine_name: string | null;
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
  }): Promise<unknown>;
  getToolCalls(botId: string, runId?: string): Promise<ToolCallRow[]>;
  listWorks(botId: string): Promise<ApiWorkV2[]>;
  getActiveRuns(botId: string): Promise<Array<{ id: string }>>;
}

interface HubStore {
  reportMachineTools(machineId: string, hash: string, tools: unknown[]): unknown;
}

interface Setup {
  hub: ReturnType<typeof hubStub>;
  botId: string;
  sessionId: string;
  bot: BotRpc;
  addMachine(id: string, name: string, tools?: string[]): Promise<void>;
  setOnline(id: string, online: boolean): Promise<void>;
  setPaused(id: string, paused: boolean): Promise<void>;
  setComputerModeNone(): Promise<void>;
  sql<T>(fn: (sql: SqlStorage) => T): Promise<T>;
}

const ALL_AGENTS = ["agent_codex", "agent_claude", "agent_opencode"];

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

beforeEach(async () => {
  await resetHub();
});

async function until(check: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function setup(name: string): Promise<Setup> {
  const hub = hubStub("hub");
  const botId = `bot_target_${name}`;
  const sessionId = `sess_target_${name}`;
  await hub.upsertModelConnection({
    id: "ai_gateway",
    kind: "ai_gateway",
    label: "Gateway",
    configJson: JSON.stringify({ gatewayId: "test", modelId: "fake-model" }),
    status: "ready",
  });
  await hub.createBot({
    id: botId,
    name: `Bot ${name}`,
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    workEnabled: true,
  });
  await hub.createSession({ id: sessionId, botId, title: "Chat" });
  const raw = env.BOT.get(env.BOT.idFromName(botId));
  const bot = raw as unknown as BotRpc;
  await bot.configureTestModel({});
  await bot.ensureSession(botId, sessionId, "Chat");

  const presence: Record<string, boolean> = {};
  await runInDurableObject(hub as never, (instance: object) => {
    Object.assign(instance, {
      getMachinePresence: (machine: { id: string }) => ({
        online: presence[machine.id] ?? true,
        lastSeen: 1,
        droppedTools: 0,
      }),
    });
  });

  const sql = <T>(fn: (sql: SqlStorage) => T) =>
    runInDurableObject(raw as never, (_bot, state) => fn(state.storage.sql));
  const hubSql = <T>(fn: (sql: SqlStorage) => T) =>
    runInDurableObject(hub as never, (_hub, state) => fn(state.storage.sql));

  return {
    hub,
    botId,
    sessionId,
    bot,
    sql,
    addMachine: async (id, label, tools = ALL_AGENTS) => {
      await runInDurableObject(hub as never, (instance: object, state) => {
        state.storage.sql.exec(
          `INSERT INTO machines
             (id, name, state, pubkey, platform, bots, tools_hash, last_seen, created_at, updated_at, paused, node_version)
           VALUES (?, ?, 'active', ?, 'macos', ?, NULL, 1, 1, 1, 0, '0.2.1')`,
          id,
          label,
          `key_${id}`,
          JSON.stringify([botId]),
        );
        (instance as { store: HubStore }).store.reportMachineTools(
          id,
          `sha256:${id}`,
          tools.map((tool) => ({
            def: { name: tool, inputSchema: { type: "object" } },
            kind: "agent",
            readonly: false,
          })),
        );
      });
      presence[id] = true;
    },
    setOnline: async (id, online) => {
      presence[id] = online;
    },
    setPaused: async (id, paused) => {
      await hubSql((q) => q.exec("UPDATE machines SET paused = ? WHERE id = ?", paused ? 1 : 0, id));
    },
    setComputerModeNone: async () => {
      await hub.updateBot(botId, { computerMode: "none" });
    },
  };
}

interface StartWorkInput {
  title: string;
  brief: string;
  when_done?: "card" | "continue";
  executor?: string;
  machine?: string;
}

async function startWork(
  s: Setup,
  callId: string,
  args: StartWorkInput,
  options: { workFinishes?: boolean } = {},
): Promise<ToolCallRow> {
  await s.bot.scriptTurns([
    { kind: "toolCall", id: callId, name: "start_work", args },
    { kind: "text", text: "Main chat finished." },
    ...(options.workFinishes ? [{ kind: "text", text: "Work finished." }] : []),
  ]);
  await s.bot.sendMessage({
    botId: s.botId,
    sessionId: s.sessionId,
    sessionTitle: "Chat",
    text: "Please start this work.",
  });
  await until(async () => {
    const calls = await s.bot.getToolCalls(s.botId);
    return calls.some(
      (call) =>
        call.call_id === callId && (call.status === "finished" || call.status === "error"),
    );
  });
  if (options.workFinishes) {
    await until(async () => {
      const works = await s.bot.listWorks(s.botId);
      return works.length === 1 && works[0]!.state === "done";
    });
  }
  await until(async () => (await s.bot.getActiveRuns(s.botId)).length === 0);
  const calls = await s.bot.getToolCalls(s.botId);
  const done = calls.filter(
    (call) => call.call_id === callId && call.status !== "started",
  );
  return done[done.length - 1]!;
}

describe("resolveRequestedMachine", () => {
  const allowed = [
    { id: "m_a", name: "mac-alpha", online: true, paused: false },
    { id: "m_b", name: "mac-beta", online: false, paused: false },
    { id: "m_c", name: "mac-gamma", online: true, paused: true },
  ];
  const known = [
    { id: "m_a", name: "mac-alpha" },
    { id: "m_b", name: "mac-beta" },
    { id: "m_c", name: "mac-gamma" },
    { id: "m_d", name: "mac-blocked" },
  ];

  it("accepts a computer name or id, case-insensitively", () => {
    expect(resolveRequestedMachine({ selector: "mac-alpha", allowed, known })).toEqual({
      ok: true,
      machine: { id: "m_a", name: "mac-alpha" },
    });
    expect(resolveRequestedMachine({ selector: "m_a", allowed, known })).toEqual({
      ok: true,
      machine: { id: "m_a", name: "mac-alpha" },
    });
    expect(resolveRequestedMachine({ selector: "MAC-ALPHA", allowed, known })).toEqual({
      ok: true,
      machine: { id: "m_a", name: "mac-alpha" },
    });
  });

  it("names unknown, disallowed, offline, and paused computers and never falls back", () => {
    const unknown = resolveRequestedMachine({ selector: "mac-ghost", allowed, known });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error).toContain("mac-ghost");
      expect(unknown.error).toContain("Unknown computer");
    }
    const disallowed = resolveRequestedMachine({
      selector: "mac-blocked",
      allowed,
      known,
      computerMode: "none",
    });
    expect(disallowed.ok).toBe(false);
    if (!disallowed.ok) {
      expect(disallowed.error).toContain("mac-blocked");
      expect(disallowed.error).toContain("not allowed");
    }
    const offline = resolveRequestedMachine({ selector: "mac-beta", allowed, known });
    expect(offline.ok).toBe(false);
    if (!offline.ok) {
      expect(offline.error).toContain("mac-beta");
      expect(offline.error).toContain("offline");
    }
    const paused = resolveRequestedMachine({ selector: "mac-gamma", allowed, known });
    expect(paused.ok).toBe(false);
    if (!paused.ok) {
      expect(paused.error).toContain("mac-gamma");
      expect(paused.error).toContain("paused");
    }
  });
});

describe("start_work target computer", () => {
  it("keeps automatic machine selection when machine is omitted", async () => {
    const s = await setup("auto");
    await s.addMachine("m_auto_a", "mac-alpha");
    await s.addMachine("m_auto_b", "mac-beta");

    const call = await startWork(
      s,
      "call_auto",
      { title: "Auto task", brief: "Let the app choose.", when_done: "card" },
      { workFinishes: true },
    );
    expect(call.status).toBe("finished");
    const out = JSON.parse(call.output!) as {
      executor: string;
      machine_id: string;
      machine_name: string;
      why: string;
      machine_pinned?: boolean;
    };
    expect(out.executor).toBe("codex");
    expect(out.machine_id).toBe("m_auto_a");
    expect(out.machine_name).toBe("mac-alpha");
    expect(out.why).toContain("mac-alpha");
    expect(out.machine_pinned).toBeUndefined();

    const works = await s.bot.listWorks(s.botId);
    expect(works).toHaveLength(1);
    expect(works[0]).toMatchObject({
      title: "Auto task",
      executor: "codex",
      targetMachineId: "m_auto_a",
    });
    const row = await s.sql((q) =>
      q.exec<{ target_machine_pinned: number }>("SELECT target_machine_pinned FROM bot_work").one(),
    );
    expect(row.target_machine_pinned).toBe(0);
  });

  it("pins the Work to an explicitly named computer and records targetMachineId", async () => {
    const s = await setup("named");
    await s.addMachine("m_named_a", "mac-alpha");
    await s.addMachine("m_named_b", "mac-beta");

    const call = await startWork(
      s,
      "call_named",
      { title: "Beta task", brief: "Run on beta.", when_done: "card", machine: "mac-beta" },
      { workFinishes: true },
    );
    expect(call.status).toBe("finished");
    const out = JSON.parse(call.output!) as {
      work_id: string;
      executor: string;
      machine_id: string;
      machine_name: string;
      why: string;
      machine_pinned?: boolean;
    };
    expect(out.executor).toBe("codex");
    expect(out.machine_id).toBe("m_named_b");
    expect(out.machine_name).toBe("mac-beta");
    expect(out.why).toContain("mac-beta");
    expect(out.machine_pinned).toBe(true);
    const row = await s.sql((q) =>
      q.exec<{ target_machine_pinned: number }>("SELECT target_machine_pinned FROM bot_work").one(),
    );
    expect(row.target_machine_pinned).toBe(1);

    const works = await s.bot.listWorks(s.botId);
    expect(works).toHaveLength(1);
    expect(works[0]).toMatchObject({
      id: out.work_id,
      title: "Beta task",
      state: "done",
      executor: "codex",
      targetMachineId: "m_named_b",
    });

    // read_work status shows the Work's computer (id and name).
    await s.bot.scriptTurns([
      { kind: "toolCall", id: "call_read_status", name: "read_work", args: { work_id: out.work_id } },
      { kind: "text", text: "Work status read." },
    ]);
    await s.bot.sendMessage({
      botId: s.botId,
      sessionId: s.sessionId,
      sessionTitle: "Chat",
      text: "Where did that Work run?",
    });
    await until(async () => {
      const calls = await s.bot.getToolCalls(s.botId);
      return calls.some(
        (row) => row.call_id === "call_read_status" && row.status === "finished",
      );
    });
    const readCalls = (await s.bot.getToolCalls(s.botId)).filter(
      (row) => row.call_id === "call_read_status" && row.status !== "started",
    );
    const readCall = readCalls[readCalls.length - 1]!;
    const status = JSON.parse(readCall.output!) as {
      machine_id: string;
      machine_name: string;
      machine_pinned?: boolean;
    };
    expect(status.machine_id).toBe("m_named_b");
    expect(status.machine_name).toBe("mac-beta");
    expect(status.machine_pinned).toBe(true);
  });

  it("pins the Work when given the computer id", async () => {
    const s = await setup("byid");
    await s.addMachine("m_byid_a", "mac-alpha");
    await s.addMachine("m_byid_b", "mac-beta");

    const call = await startWork(
      s,
      "call_byid",
      { title: "Beta by id", brief: "Run on beta.", when_done: "card", machine: "m_byid_b" },
      { workFinishes: true },
    );
    expect(call.status).toBe("finished");
    const out = JSON.parse(call.output!) as {
      executor: string;
      machine_id: string;
      machine_name: string;
    };
    expect(out.executor).toBe("codex");
    expect(out.machine_id).toBe("m_byid_b");
    expect(out.machine_name).toBe("mac-beta");
    const works = await s.bot.listWorks(s.botId);
    expect(works).toHaveLength(1);
    expect(works[0]!.targetMachineId).toBe("m_byid_b");
  });

  it("rejects an unknown computer, names it, and creates no Work", async () => {
    const s = await setup("unknown");
    await s.addMachine("m_unknown_a", "mac-alpha");

    const call = await startWork(s, "call_unknown", {
      title: "Ghost task",
      brief: "Run on ghost.",
      machine: "mac-ghost",
    });
    expect(call.status).toBe("error");
    expect(call.output).toContain("mac-ghost");
    expect(call.output).toContain("Unknown computer");
    expect(call.output).toContain("nothing was routed to another computer");
    expect(await s.bot.listWorks(s.botId)).toHaveLength(0);
  });

  it("rejects an offline computer, names it, and does not fall back to an online one", async () => {
    const s = await setup("offline");
    await s.addMachine("m_offline_a", "mac-alpha");
    await s.addMachine("m_offline_b", "mac-beta");
    await s.setOnline("m_offline_b", false);

    const call = await startWork(s, "call_offline", {
      title: "Offline task",
      brief: "Run on beta.",
      machine: "mac-beta",
    });
    expect(call.status).toBe("error");
    expect(call.output).toContain("mac-beta");
    expect(call.output).toContain("offline");
    expect(call.output).toContain("nothing was routed to another computer");
    expect(await s.bot.listWorks(s.botId)).toHaveLength(0);
  });

  it("rejects a paused computer, names it, and does not route elsewhere", async () => {
    const s = await setup("paused");
    await s.addMachine("m_paused_a", "mac-alpha");
    await s.addMachine("m_paused_b", "mac-beta");
    await s.setPaused("m_paused_b", true);

    const call = await startWork(s, "call_paused", {
      title: "Paused task",
      brief: "Run on beta.",
      machine: "mac-beta",
    });
    expect(call.status).toBe("error");
    expect(call.output).toContain("mac-beta");
    expect(call.output).toContain("paused");
    expect(call.output).toContain("nothing was routed to another computer");
    expect(await s.bot.listWorks(s.botId)).toHaveLength(0);
  });

  it("rejects a computer this bot is not allowed to use, names it, and creates no Work", async () => {
    const s = await setup("disallowed");
    await s.addMachine("m_disallowed_a", "mac-alpha");
    await s.setComputerModeNone();

    const call = await startWork(s, "call_disallowed", {
      title: "Disallowed task",
      brief: "Run on alpha.",
      machine: "mac-alpha",
    });
    expect(call.status).toBe("error");
    expect(call.output).toContain("mac-alpha");
    expect(call.output).toContain("not allowed");
    expect(await s.bot.listWorks(s.botId)).toHaveLength(0);
  });

  it("blocks a requested executor that is unavailable on the chosen computer without routing elsewhere", async () => {
    const s = await setup("executor");
    await s.addMachine("m_exec_a", "mac-alpha", ["agent_claude", "agent_opencode"]);
    await s.addMachine("m_exec_b", "mac-beta", ["agent_claude", "agent_opencode"]);

    const call = await startWork(s, "call_executor", {
      title: "Codex on beta",
      brief: "Run codex on beta.",
      executor: "codex",
      machine: "mac-beta",
    });
    expect(call.status).toBe("error");
    const blocked = JSON.parse(call.output!) as {
      executor: string;
      requested_executor: string;
      why: string;
    };
    expect(blocked.executor).toBe("needs_you");
    expect(blocked.requested_executor).toBe("codex");
    expect(blocked.why).toContain("mac-beta");
    expect(blocked.why).toContain("unavailable");
    expect(await s.bot.listWorks(s.botId)).toHaveLength(0);
  });

  it("uses cloud_pi on the chosen computer when it has no usable local agent", async () => {
    const s = await setup("cloudpi");
    await s.addMachine("m_cloudpi_a", "mac-alpha", ALL_AGENTS);
    await s.addMachine("m_cloudpi_b", "mac-beta", []);

    const call = await startWork(
      s,
      "call_cloudpi",
      { title: "Cloud task", brief: "Run on beta.", when_done: "card", machine: "mac-beta" },
      { workFinishes: true },
    );
    expect(call.status).toBe("finished");
    const out = JSON.parse(call.output!) as {
      executor: string;
      machine_id: string;
      machine_name: string;
      why: string;
    };
    expect(out.executor).toBe("cloud_pi");
    expect(out.machine_id).toBe("m_cloudpi_b");
    expect(out.machine_name).toBe("mac-beta");
    expect(out.why).toContain("mac-beta");
    const works = await s.bot.listWorks(s.botId);
    expect(works).toHaveLength(1);
    expect(works[0]).toMatchObject({
      executor: "cloud_pi",
      targetMachineId: "m_cloudpi_b",
    });
  });
});
