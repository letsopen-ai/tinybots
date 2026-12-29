import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  ApiWorkControlResult,
  ApiWorkSwitchOptions,
  ApiWorkV2,
} from "@tinybots/protocol";
import { describe, expect, it } from "vitest";
import type { BotDO } from "../src/bot-do";
import { localAgentStates } from "../src/work/executor";
import { handoffForCall } from "../src/work/handoff";
import { ensureWorkSchema } from "../src/work/schema";
import { workSwitchNote } from "../src/work/switch";
import { api } from "./deck-helpers";
import { hubStub } from "./helpers";

type Row = Record<string, string | number | null>;
interface BotRpc {
  configureTestModel(input?: unknown): Promise<void>;
  ensureSession(botId: string, sessionId: string, title: string): Promise<void>;
  scriptTurns(turns: readonly unknown[]): Promise<void>;
  setHoldTool(runId: string | null, hold: boolean): Promise<void>;
  sendMessage(input: Record<string, string>): Promise<unknown>;
  listWorks(botId: string): Promise<ApiWorkV2[]>;
  switchWorkAgent(botId: string, workId: string, agent: string): Promise<ApiWorkControlResult>;
  getDebugState(botId: string): Promise<{ parkedTools: unknown[] }>;
}
interface HubStore {
  reportMachineTools(machineId: string, hash: string, tools: unknown[]): unknown;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 8_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const NOTE = "The owner switched this Work from codex to claude on";
const ALL = ["agent_codex", "agent_claude", "agent_opencode"];
const PROBLEM = "This Work can't change its agent now.";

async function setup(name: string) {
  const hub = hubStub("hub");
  const botId = `bot_switch_${name}`;
  const sessionId = `sess_switch_${name}`;
  const machineId = `m_switch_${name}`;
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
  const hubSql = <T>(fn: (sql: SqlStorage) => T) =>
    runInDurableObject(hub as never, (_hub, state: DurableObjectState) => fn(state.storage.sql));
  const sql = <T>(fn: (sql: SqlStorage) => T) =>
    runInDurableObject(raw as never, (_bot: BotDO, state) => fn(state.storage.sql));
  const work = async () => (await bot.listWorks(botId))[0]!;
  const path = async (what: string) => `/api/bots/${botId}/works/${(await work()).id}/${what}`;

  const addMachine = (id: string, label: string, tools = ALL) =>
    runInDurableObject(hub as never, (instance: object, state) => {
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
  /** No test here needs a real connection, only what the Hub says about it. */
  const online = (value: boolean) =>
    runInDurableObject(hub as never, (instance: object) => {
      Object.assign(instance, { getMachinePresence: () => ({ online: value, lastSeen: 1 }) });
    });
  await addMachine(machineId, `mac-${name}`);
  await online(true);

  return {
    hub,
    botId,
    machineId,
    bot,
    sql,
    hubSql,
    work,
    addMachine,
    online,
    control: async (action: string) => api(await path("control"), { action }, "POST"),
    send: async (text: string) =>
      api(await path("messages"), { text, mode: "next_step" }, "POST"),
    options: async () => {
      const res = await api(await path("switch"));
      expect(res.status).toBe(200);
      return ((await res.json()) as { options: ApiWorkSwitchOptions }).options;
    },
    change: async (agent: unknown) => api(await path("switch"), { agent }, "POST"),
    start: async (turns: unknown[]) => {
      const args = { title: "Trip", brief: "Plan the trip", when_done: "card" };
      await bot.scriptTurns([
        { kind: "toolCall", id: `call_${name}`, name: "start_work", args },
        { kind: "text", text: "Started." },
        ...turns,
      ]);
      await bot.sendMessage({ botId, sessionId, sessionTitle: "Chat", text: "Plan the trip" });
      await until(async () => (await work()) !== undefined);
    },
    /** A Work in this state that Codex worked on. Its thread has one finished run. */
    made: async (state: string) => {
      await sql((q) => q.exec("DELETE FROM bot_work_jobs"));
      const { id } = await work();
      await sql((q) => {
        q.exec("UPDATE bot_work SET state = ?, executor = 'codex', target_machine_id = NULL", state);
        q.exec(
          `INSERT INTO bot_work_jobs
             (work_id, call_id, run_id, cwd, state, machine_id, agent_id, started_at, ended_at)
           VALUES (?, 'c_1', 'run_1', '/srv/project', 'done', ?, 'codex', 10, 20)`,
          id,
          machineId,
        );
      });
      return id;
    },
    row: () => sql((q) => q.exec<Row>("SELECT * FROM bot_work").one()),
    prompts: async () => {
      const { threadSessionId } = await work();
      return sql((q) =>
        q
          .exec<{ text: string }>(
            "SELECT text FROM bot_messages WHERE session_id = ? AND role = 'user' ORDER BY created_at, rowid",
            threadSessionId,
          )
          .toArray()
          .map((row) => row.text),
      );
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function stopped(name: string): Promise<Setup & { id: string }> {
  const s = await setup(name);
  await s.start([{ kind: "text", text: "Planned." }]);
  await until(async () => (await s.work())?.state === "done");
  return { ...s, id: await s.made("stopped") };
}

describe("switching the agent of a Work", () => {
  it("A1 starts a stopped Work again with the new agent, and tells every later run", async () => {
    const s = await stopped("stopped");
    expect(await s.options()).toEqual({
      computer: "mac-stopped",
      problem: null,
      agents: [
        { agent: "claude", blocked: null, resetAt: null },
        { agent: "opencode", blocked: null, resetAt: null },
      ],
    });
    await s.sql((q) =>
      q.exec("UPDATE bot_work SET finished_at = 5, reported_at = 5, executor_locked = 0"),
    );
    await s.bot.scriptTurns([{ kind: "text", text: "Planned by the other one." }]);
    const res = await s.change("claude");
    expect(res.status).toBe(200);
    const { work } = (await res.json()) as ApiWorkControlResult;
    expect(work).toMatchObject({
      state: "queued",
      executor: "claude",
      executorLocked: true,
      switchedFrom: "codex",
      targetMachineId: s.machineId,
      finishedAt: null,
      reportedAt: null,
    });
    await until(async () => (await s.work()).state === "done");
    const prompts = await s.prompts();
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("switched this Work");
    expect(prompts[1]).toContain("Plan the trip");
    expect(prompts[1]).toContain(`${NOTE} mac-stopped.`);

    await s.bot.scriptTurns([{ kind: "text", text: "Added Rome." }]);
    expect((await s.send("Add Rome")).ok).toBe(true);
    await until(async () => (await s.prompts()).length === 3);
    expect((await s.prompts())[2]).toContain("Add Rome");
    expect((await s.prompts())[2]).toContain(NOTE);
  });

  it("A2 ends a paused run first, and gives its unread message to the new run once", async () => {
    const s = await setup("paused");
    await s.bot.setHoldTool(null, true);
    await s.start([{ kind: "toolCall", id: "t1", name: "current_time", args: { timezone: "UTC" } }]);
    await until(async () => (await s.bot.getDebugState(s.botId)).parkedTools.length === 1);
    const old = (await s.work()).currentRunId!;
    expect((await s.send("Avoid Mondays")).ok).toBe(true);
    expect((await s.control("pause")).status).toBe(200);
    await s.made("paused");
    await s.sql((q) => q.exec("UPDATE bot_work_messages SET submitted_run_id = ?", old));

    await s.bot.setHoldTool(null, false);
    await s.bot.scriptTurns([{ kind: "text", text: "Planned." }]);
    expect((await s.change("claude")).status).toBe(200);
    await until(async () => (await s.work()).state === "done");
    const runs = await s.sql((q) =>
      q.exec<Row>("SELECT id, status FROM bot_runs WHERE work_id IS NOT NULL ORDER BY started_at, rowid").toArray(),
    );
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ id: old, status: "stopped" });
    expect(runs[1]).toMatchObject({ status: "done" });
    const prompts = await s.prompts();
    expect(prompts.filter((text) => text.includes("Avoid Mondays"))).toHaveLength(1);
    expect(prompts.at(-1)).toContain("Avoid Mondays");
    expect(prompts.at(-1)).toContain(NOTE);
  });

  it("A2b stops a running agent first, then the new one goes on", async () => {
    const s = await setup("running");
    await s.bot.setHoldTool(null, true);
    await s.start([{ kind: "toolCall", id: "t1", name: "current_time", args: { timezone: "UTC" } }]);
    await until(async () => (await s.bot.getDebugState(s.botId)).parkedTools.length === 1);
    const old = (await s.work()).currentRunId!;
    await s.made("running");

    await s.bot.setHoldTool(null, false);
    await s.bot.scriptTurns([{ kind: "text", text: "Planned by the other one." }]);
    expect((await s.change("claude")).status).toBe(200);
    await until(async () => (await s.work()).state === "done");
    const runs = await s.sql((q) =>
      q.exec<Row>("SELECT id, status FROM bot_runs WHERE work_id IS NOT NULL ORDER BY started_at, rowid").toArray(),
    );
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ id: old, status: "stopped" });
    expect(await s.work()).toMatchObject({ executor: "claude", switchedFrom: "codex" });
    expect((await s.prompts()).at(-1)).toContain(NOTE);
  });

  it("A3 changes nothing on a Work that waits for the owner or has finished", async () => {
    const s = await stopped("state");
    for (const state of ["needs_you", "done", "failed"]) {
      await s.sql((q) => q.exec("UPDATE bot_work SET state = ?, current_run_id = 'run_x'", state));
      const before = await s.row();
      const res = await s.change("claude");
      expect([state, res.status]).toEqual([state, 409]);
      expect(await res.text()).toContain(PROBLEM);
      expect(await s.row()).toEqual(before);
    }
  });

  it("A4 looks at the Work again after asking about the computer", async () => {
    const s = await stopped("race");
    // The Hub answers nobody for a moment, so the switch has to wait for it.
    const quiet = runInDurableObject(s.hub as never, (_hub, state: DurableObjectState) =>
      state.blockConcurrencyWhile(() => new Promise<void>((resolve) => setTimeout(resolve, 600))),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const change = s.bot.switchWorkAgent(s.botId, s.id, "claude");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await s.sql((q) => q.exec("UPDATE bot_work SET state = 'done'"));
    await quiet;
    expect(await change).toEqual({ ok: false, error: PROBLEM });
    expect(await s.row()).toMatchObject({ state: "done", executor: "codex" });
  });

  it("A5 refuses bad requests and other bots' Work", async () => {
    const s = await stopped("bad");
    const before = await s.row();
    for (const agent of ["cloud_pi", "auto", "nobody", 1, null, undefined]) {
      expect((await s.change(agent)).status).toBe(400);
    }
    const other = await setup("other");
    const path = (botId: string, id: string) => `/api/bots/${botId}/works/${id}/switch`;
    for (const [botId, id] of [[other.botId, s.id], [s.botId, "work_none"]] as const) {
      expect((await api(path(botId, id))).status).toBe(404);
      expect((await api(path(botId, id), { agent: "claude" }, "POST")).status).toBe(404);
    }
    expect((await api(path(s.botId, s.id), { agent: "claude" }, "PUT")).status).toBe(405);
    // The bot's own tool uses these actions, so a switch is not one of them.
    expect((await s.control("switch")).status).toBe(400);
    expect((await s.change("codex")).status).toBe(409);
    expect(await s.row()).toEqual(before);
  });

  it("A6 needs a computer that this bot may use now", async () => {
    const s = await stopped("access");
    const before = await s.row();
    const machine = (set: string) => () =>
      s.hubSql((q) => q.exec(`UPDATE machines SET ${set} WHERE id = ?`, s.machineId));
    const bot = (set: string) => () =>
      s.hubSql((q) => q.exec(`UPDATE bots SET ${set} WHERE id = ?`, s.botId));
    const mine = `bots = '["${s.botId}"]'`;
    const noAccess = "This bot can't use that computer now.";
    const cases: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      [noAccess, machine(`bots = '["bot_else"]'`), machine(mine)],
      [noAccess, machine("state = 'revoked'"), machine("state = 'active'")],
      [noAccess, bot("computer_mode = 'none'"), bot("computer_mode = 'auto'")],
      [noAccess, bot("work_enabled = 0"), bot("work_enabled = 1")],
      ["mac-access is paused.", machine("paused = 1"), machine("paused = 0")],
      ["mac-access is offline.", () => s.online(false), () => s.online(true)],
    ];
    for (const [problem, breakIt, mend] of cases) {
      await breakIt();
      const options = await s.options();
      expect(options).toMatchObject({ problem, agents: [] });
      // A computer that the bot may not use is not named.
      expect(options.computer).toBe(problem === noAccess ? null : "mac-access");
      const res = await s.change("claude");
      expect([problem, res.status]).toEqual([problem, 409]);
      expect(await res.text()).toContain(problem);
      expect(await s.row()).toEqual(before);
      await mend();
      expect((await s.options()).problem).toBeNull();
    }
    await s.sql((q) => q.exec("DELETE FROM bot_work_jobs"));
    expect((await s.options()).problem).toBe("This Work has not used a computer.");
    expect((await s.change("claude")).status).toBe(409);
  });

  it("A7 stays on the computer of the last agent call", async () => {
    const s = await stopped("same");
    await s.addMachine("m_switch_same_2", "mac-two", ["agent_codex", "agent_pi"]);
    await s.sql((q) => q.exec("UPDATE bot_work SET target_machine_id = 'm_switch_same_2'"));
    expect(await s.options()).toMatchObject({ computer: "mac-same" });
    expect((await s.change("pi")).status).toBe(409);
    await s.sql((q) =>
      q.exec(
        `INSERT INTO bot_work_jobs
           (work_id, call_id, run_id, cwd, state, machine_id, agent_id, started_at)
         VALUES (?, 'c_2', 'run_1', '/srv/project', 'done', 'm_switch_same_2', 'codex', 30)`,
        s.id,
      ),
    );
    expect(await s.options()).toMatchObject({
      computer: "mac-two",
      agents: [{ agent: "pi", blocked: null }],
    });
    await s.sql((q) => q.exec("UPDATE bot_work SET executor = 'pi'"));
    await s.hubSql((q) =>
      q.exec("UPDATE machines SET tools_hash = NULL WHERE id = 'm_switch_same_2'"),
    );
    expect((await s.options()).problem).toBe("mac-two has no other agent.");
  });

  it("A8 names agents that can not start now, and refuses them", async () => {
    const s = await stopped("blocked");
    const later = Date.now() + 3_600_000;
    const usage = (agent: string, ready: string, status: string, resetAt: number | null) =>
      s.hubSql((q) =>
        q.exec(
          `INSERT OR REPLACE INTO machine_agent_usage
             (machine_id, agent_id, ready, status, reset_at, source, confidence, measured_at)
           VALUES (?, ?, ?, ?, ?, 'run_error', 'high', 1)`,
          s.machineId,
          agent,
          ready,
          status,
          resetAt,
        ),
      );
    await usage("claude", "yes", "exhausted", later);
    await usage("opencode", "signed_out", "unknown", null);
    expect((await s.options()).agents).toEqual([
      { agent: "claude", blocked: "limit", resetAt: later },
      { agent: "opencode", blocked: "signed_out", resetAt: null },
    ]);
    expect((await s.change("claude")).status).toBe(409);
    expect((await s.change("opencode")).status).toBe(409);
    expect((await s.row()).executor).toBe("codex");
    await usage("claude", "yes", "exhausted", 1_000);
    await usage("opencode", "not_installed", "unknown", null);
    expect((await s.options()).agents).toEqual([
      { agent: "claude", blocked: null, resetAt: null },
      { agent: "opencode", blocked: "not_installed", resetAt: null },
    ]);
    // A stored limit ends by itself at its reset time.
    const machine = {
      capabilities: { agentClaude: true },
      agentUsage: [{ agentId: "claude", ready: "yes", status: "exhausted", resetAt: 100 }],
    } as unknown as Parameters<typeof localAgentStates>[0];
    expect(localAgentStates(machine, 99)[0]!.blocked).toBe("limit");
    expect(localAgentStates(machine, 101)[0]!.blocked).toBeNull();
  });

  it("A9 lets the owner move a locked Work, more than once, and gives the earlier work as background", async () => {
    const s = await stopped("locked");
    await s.sql((q) => q.exec("UPDATE bot_work SET executor_locked = 1"));
    await s.bot.scriptTurns([{ kind: "text", text: "Done." }]);
    expect((await s.change("claude")).status).toBe(200);
    await until(async () => (await s.work()).state === "done");
    const background = await s.sql((q) => {
      q.exec("UPDATE bot_work_jobs SET task = 'Move the parser', final_answer = 'Moved half'");
      return handoffForCall(q, {
        botId: s.botId,
        workId: s.id,
        callId: "c_new",
        agentId: "claude",
        target: { machineId: s.machineId, cwd: "/srv/project" },
        now: 40,
      });
    });
    expect(background).toContain("Moved half");

    await s.sql((q) => q.exec("UPDATE bot_work SET state = 'stopped'"));
    expect((await s.options()).agents.map(({ agent }) => agent)).toEqual(["codex", "opencode"]);
    await s.bot.scriptTurns([{ kind: "text", text: "Done." }]);
    expect((await s.change("opencode")).status).toBe(200);
    expect(await s.work()).toMatchObject({ executor: "opencode", switchedFrom: "claude" });
    await until(async () => (await s.work()).state === "done");
    expect((await s.prompts()).at(-1)).toContain("from claude to opencode");
  });

  it("A10 adds the column to an older bot, twice, and keeps its Work", async () => {
    const s = await stopped("older");
    const row = await s.sql((q) => {
      q.exec("ALTER TABLE bot_work DROP COLUMN switched_from");
      ensureWorkSchema(q);
      ensureWorkSchema(q);
      return q.exec<Row>("SELECT id, switched_from FROM bot_work").one();
    });
    expect(row).toEqual({ id: s.id, switched_from: null });
    expect((await s.work()).switchedFrom).toBeUndefined();
  });

  it("A11 tells the bot which agent, where, and what to check", () => {
    const text = workSwitchNote({ from: "codex", to: "claude", computer: "studio" });
    for (const part of [
      "from codex to claude on studio.",
      "replaces every earlier executor routing",
      "Use agent_claude on studio in the same folder",
      "no other local agent",
      "call ask_owner",
      "partial edits",
    ]) {
      expect(text).toContain(part);
    }
    expect(workSwitchNote({ from: "pi", to: "codex", computer: null })).toContain("Use agent_codex in the same folder");
  });
});
