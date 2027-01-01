import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { ApiMachineAgentUsage, ApiWorkJob, ApiWorkV2, MachineCallResult } from "@tinybots/protocol";
import {
  buildLocalAgentCandidatesFromMachines,
  extractAgentMetaFromMcpResult,
  formatCoarseAgentStatusLine,
  resolveWorkExecutor,
  selectLimitFallback,
  type RoutingMachineCapabilities,
} from "../src/work/executor";
import { hubStub } from "./helpers";

function makeMachine(
  id: string,
  name: string,
  caps: Partial<RoutingMachineCapabilities["capabilities"]>,
  agentUsage: ApiMachineAgentUsage[] = [],
): RoutingMachineCapabilities {
  return {
    id,
    name,
    online: true,
    paused: false,
    capabilities: {
      agentCodex: false,
      agentClaude: false,
      agentAntigravity: false,
      agentOpencode: false,
      agentPi: false,
      agentGrok: false,
      ...caps,
    },
    agentUsage,
  };
}

describe("work local-agent usage routing, coarse context notes, and limit fallback", () => {
  it("feeds machine_agent_usage into routing candidates and expires past reset_at", () => {
    const now = 1_800_000_000_000;
    const mac = makeMachine(
      "m_mac",
      "macbook",
      { agentCodex: true, agentClaude: true, agentOpencode: true, agentPi: true },
      [
        {
          agentId: "codex",
          ready: "yes",
          status: "exhausted",
          remainingPct: 0,
          usedTokens: 120_000,
          resetAt: now + 3_600_000,
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now - 60_000,
        },
        {
          agentId: "claude",
          ready: "yes",
          status: "low",
          remainingPct: 10,
          usedTokens: 80_000,
          resetAt: null,
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now - 60_000,
        },
        {
          agentId: "opencode",
          ready: "signed_out",
          status: "unknown",
          remainingPct: null,
          usedTokens: null,
          resetAt: null,
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now - 60_000,
        },
        {
          agentId: "pi",
          ready: "yes",
          status: "exhausted",
          remainingPct: null,
          usedTokens: null,
          // Already past reset_at -> must read as `unknown` (usable again!)
          resetAt: now - 10_000,
          source: "run_error",
          confidence: "low",
          watching: false,
          measuredAt: now - 1_900_000,
        },
      ],
    );

    const candidates = buildLocalAgentCandidatesFromMachines([mac], { now });
    // `pi` (expired exhausted -> unknown) ranks ahead of `claude` (low); `codex` (exhausted) & `opencode` (signed_out) dropped.
    const resolved = resolveWorkExecutor({
      requestedExecutor: "auto",
      candidates,
      machineNamesById: new Map([["m_mac", "macbook"]]),
    });
    expect(resolved.executor).toBe("pi");
    expect(resolved.machineId).toBe("m_mac");
    expect(resolved.why).toContain("codex is out");
  });

  it("omits coarse agent status line when all enabled agents are ok or unknown (zero bloat)", () => {
    const now = 1_800_000_000_000;
    const quiet = makeMachine(
      "m_1",
      "macbook",
      { agentCodex: true, agentClaude: true },
      [
        {
          agentId: "codex",
          ready: "yes",
          status: "ok",
          remainingPct: null,
          usedTokens: 10_000,
          resetAt: null,
          source: "manual",
          confidence: "high",
          watching: false,
          measuredAt: now,
        },
        {
          agentId: "claude",
          ready: "yes",
          status: "unknown",
          remainingPct: null,
          usedTokens: 5_000,
          resetAt: null,
          source: "unknown",
          confidence: "high",
          watching: false,
          measuredAt: now,
        },
      ],
    );
    expect(formatCoarseAgentStatusLine(quiet, now)).toBeNull();

    const noisy = makeMachine(
      "m_1",
      "macbook",
      { agentCodex: true, agentClaude: true, agentPi: true },
      [
        {
          agentId: "codex",
          ready: "yes",
          status: "exhausted",
          remainingPct: null,
          usedTokens: 90_000,
          resetAt: Date.UTC(2027, 0, 20, 14, 0, 0),
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now,
        },
        {
          agentId: "claude",
          ready: "yes",
          status: "low",
          remainingPct: 10,
          usedTokens: null,
          resetAt: null,
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now,
        },
        {
          agentId: "pi",
          ready: "signed_out",
          status: "unknown",
          remainingPct: null,
          usedTokens: null,
          resetAt: null,
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now,
        },
      ],
    );
    const line = formatCoarseAgentStatusLine(noisy, now);
    expect(line).toBe("codex out until 14:00 UTC · claude low ~10% · pi signed out");
  });

  it("selectLimitFallback prefers same computer, respects max 2 switches, and never swaps locked", () => {
    const mac = makeMachine("m_mac", "macbook", {
      agentCodex: true,
      agentClaude: true,
      agentOpencode: true,
      agentPi: true,
      agentGrok: false,
    });
    const studio = makeMachine("m_studio", "studio", {
      agentCodex: true,
      agentClaude: true,
    });
    const candidates = buildLocalAgentCandidatesFromMachines([mac, studio]);

    // Auto switch stays on same computer (`m_mac`) instead of jumping to `m_studio`.
    const firstSwitch = selectLimitFallback({
      failedAgent: "codex",
      machineId: "m_mac",
      executorLocked: false,
      candidates,
      triedAgents: new Set(["codex"]),
      priorSwitches: 0,
    });
    expect(firstSwitch.executor).toBe("claude");
    expect(firstSwitch.machineId).toBe("m_mac");
    expect(firstSwitch.switchedFrom).toBe("codex");

    // After 2 switches already performed, falls back to `cloud_pi`.
    const capped = selectLimitFallback({
      failedAgent: "opencode",
      machineId: "m_mac",
      executorLocked: false,
      candidates,
      triedAgents: new Set(["codex", "claude", "opencode"]),
      priorSwitches: 2,
    });
    expect(capped.executor).toBe("cloud_pi");
    expect(capped.switchedFrom).toBe("opencode");

    // Locked executor NEVER swaps silently.
    const locked = selectLimitFallback({
      failedAgent: "codex",
      machineId: "m_mac",
      executorLocked: true,
      candidates,
      triedAgents: new Set(["codex"]),
      priorSwitches: 0,
    });
    expect(locked.executor).toBe("needs_you");
  });

  it("parses strict agentMeta from MCP result and rejects malformed shapes", () => {
    expect(
      extractAgentMetaFromMcpResult({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: "succeeded: false" }],
          isError: false,
          agentMeta: {
            agentId: "codex",
            ready: "yes",
            status: "exhausted",
            limitHit: true,
            source: "run_error",
            confidence: "high",
            usedTokens: 12345,
            resetAt: 1_800_003_600_000,
          },
        },
      }),
    ).toEqual({
      agentId: "codex",
      ready: "yes",
      status: "exhausted",
      limitHit: true,
      source: "run_error",
      confidence: "high",
      remainingPct: null,
      usedTokens: 12345,
      resetAt: 1_800_003_600_000,
    });

    expect(
      extractAgentMetaFromMcpResult({
        result: { agentMeta: { agentId: "invalid", ready: "yes", status: "ok", limitHit: false } },
      }),
    ).toBeNull();
  });
});

describe("BotDO Work limit_hit recording and automatic same-computer fallback", () => {
  const botId = "bot_limit_fallback";

  async function resetAll() {
    const hub = hubStub("hub");
    await runInDurableObject(hub, (_instance, state) => {
      for (const table of [
        "machine_agent_usage",
        "machine_reports",
        "machine_usage_marks",
        "machine_notes",
        "machine_calls",
        "machines",
        "tool_sets",
        "sessions",
        "bots",
      ]) {
        state.storage.sql.exec(`DELETE FROM ${table}`);
      }
    });
    const bot = env.BOT.get(env.BOT.idFromName(botId));
    await runInDurableObject(bot, (_instance, state) => {
      for (const table of [
        "bot_work_jobs",
        "bot_work_messages",
        "bot_work_notes",
        "bot_work",
        "bot_runs",
        "bot_events",
      ]) {
        try {
          state.storage.sql.exec(`DELETE FROM ${table}`);
        } catch {
          // Table may not exist yet before first ready.
        }
      }
    });
  }

  beforeEach(async () => {
    await resetAll();
  });

  afterEach(async () => {
    await resetAll();
  });

  it("records limit_hit in bot_work_jobs, updates Hub machine_agent_usage without setting alarms, and auto-switches unless locked", async () => {
    const hub = hubStub("hub");
    const now = Date.now();
    // Seed bot + active machine with codex + claude tools.
    await runInDurableObject(hub, async (instance, state) => {
      const store = (instance as unknown as {
        store: {
          createBot(input: {
            id: string;
            name: string;
            themeColor: string;
            workEnabled: boolean;
          }): unknown;
          reportMachineTools(
            machineId: string,
            toolsHash: string,
            tools: Array<{ def: { name: string; inputSchema: Record<string, unknown> }; kind: "agent"; readonly: boolean }>,
          ): unknown;
        };
      }).store;
      store.createBot({ id: botId, name: "Sunny", themeColor: "apricot", workEnabled: true });
      state.storage.sql.exec(
        `INSERT INTO machines
           (id, name, state, pubkey, platform, bots, tools_hash, last_seen, created_at, updated_at, paused, node_version)
         VALUES ('m_mac', 'macbook', 'active', 'test_pubkey', 'macos', NULL, NULL, ?, ?, ?, 0, '0.2.1')`,
        now,
        now,
        now,
      );
      store.reportMachineTools("m_mac", "sha256:agents", [
        { def: { name: "agent_codex", inputSchema: { type: "object" } }, kind: "agent", readonly: false },
        { def: { name: "agent_claude", inputSchema: { type: "object" } }, kind: "agent", readonly: false },
      ]);
    });

    const bot = env.BOT.get(env.BOT.idFromName(botId));
    await bot.listWorks(botId);

    const resetAt = now + 3_600_000;
    const limitResult: MachineCallResult = {
      ok: true,
      machineId: "m_mac",
      callId: "run_1:tc_1",
      status: "ok",
      ms: 4200,
      mcp: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: "succeeded: false\nexit_code: 1\n\nUsage limit reached" }],
          isError: false,
          agentMeta: {
            agentId: "codex",
            ready: "yes",
            status: "exhausted",
            limitHit: true,
            source: "run_error",
            confidence: "high",
            usedTokens: 42000,
            resetAt,
          },
        } as unknown as never,
      },
    };

    // Seed both an unlocked Work (`work_auto`) and a locked Work (`work_locked`).
    await runInDurableObject(bot, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO bot_work
           (id, title, brief, source, origin_session_id, thread_session_id, state, when_done,
            executor, executor_locked, target_machine_id, tool_rounds, chain_depth, created_at)
         VALUES ('work_auto', 'Refactor API', 'Refactor', 'chat', 'sess_chat', 'sess_work_auto',
                 'running', 'card', 'codex', 0, 'm_mac', 1, 0, ?)`,
        now,
      );
      sql.exec(
        `INSERT INTO bot_runs
           (id, bot_id, session_id, session_title, operation_id, status, started_at, updated_at,
            connection_id, connection_kind, model_id, origin, work_id)
         VALUES ('run_1', ?, 'sess_work_auto', 'Refactor API', 'op_1', 'running', ?, ?,
                 'ai_gateway', 'ai_gateway', 'test-model', 'chat', 'work_auto')`,
        botId,
        now,
        now,
      );
      sql.exec(
        `INSERT INTO bot_work
           (id, title, brief, source, origin_session_id, thread_session_id, state, when_done,
            executor, executor_locked, target_machine_id, tool_rounds, chain_depth, created_at)
         VALUES ('work_locked', 'Locked Codex', 'Use Codex only', 'chat', 'sess_chat', 'sess_work_locked',
                 'running', 'card', 'codex', 1, 'm_mac', 1, 0, ?)`,
        now,
      );
      sql.exec(
        `INSERT INTO bot_runs
           (id, bot_id, session_id, session_title, operation_id, status, started_at, updated_at,
            connection_id, connection_kind, model_id, origin, work_id)
         VALUES ('run_2', ?, 'sess_work_locked', 'Locked Codex', 'op_2', 'running', ?, ?,
                 'ai_gateway', 'ai_gateway', 'test-model', 'chat', 'work_locked')`,
        botId,
        now,
        now,
      );
    });

    // Exercise real BotDO start + limit_hit completion for unlocked Work.
    await bot.recordWorkAgentJobStartForTests({
      runId: "run_1",
      callId: "run_1:tc_1",
      agentId: "codex",
      machineId: "m_mac",
      cwd: "/repo",
    });
    const autoOutcome = await bot.completeWorkAgentJobForTests({
      runId: "run_1",
      callId: "run_1:tc_1",
      agentId: "codex",
      machineId: "m_mac",
      machineName: "macbook",
      result: limitResult,
      formattedText: "succeeded: false\nexit_code: 1\n\nUsage limit reached",
      isError: false,
    });
    expect(autoOutcome?.fallbackNote).toContain("codex hit its usage limit");
    expect(autoOutcome?.fallbackNote).toContain("Inspect the working folder first");

    // Hub `machine_agent_usage` was updated to `exhausted` WITHOUT arming any alarm!
    const hubInfo = await hub.getMachineInfo("m_mac");
    expect(hubInfo?.agentUsage?.find((e) => e.agentId === "codex")).toMatchObject({
      agentId: "codex",
      status: "exhausted",
      usedTokens: 42000,
      resetAt,
    });
    const alarm = await runInDurableObject(hub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();

    // `bot_work_jobs` recorded `limit_hit` and `used_tokens`; `bot_work` switched executor (to `cloud_pi` since offline in unit harness) and surfaces `switchedFrom = 'codex'`.
    const autoWork: ApiWorkV2 | null = await bot.getWork(botId, "work_auto");
    expect(autoWork?.executor).toBe("cloud_pi");
    expect(autoWork?.switchedFrom).toBe("codex");
    const jobs: ApiWorkJob[] = await bot.listWorkJobs(botId, "work_auto");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      agentId: "codex",
      state: "limit_hit",
      usedTokens: 42000,
    });

    // Exercise locked Work (`executor_locked = 1`): must NEVER swap silently, must direct `ask_owner`!
    await bot.recordWorkAgentJobStartForTests({
      runId: "run_2",
      callId: "run_2:tc_1",
      agentId: "codex",
      machineId: "m_mac",
      cwd: "/repo",
    });
    const lockedOutcome = await bot.completeWorkAgentJobForTests({
      runId: "run_2",
      callId: "run_2:tc_1",
      agentId: "codex",
      machineId: "m_mac",
      machineName: "macbook",
      result: { ...limitResult, callId: "run_2:tc_1" },
      formattedText: "succeeded: false\nexit_code: 1\n\nUsage limit reached",
      isError: false,
    });
    expect(lockedOutcome?.fallbackNote).toContain("locked");
    expect(lockedOutcome?.fallbackNote).toContain("ask_owner");
    const lockedWork: ApiWorkV2 | null = await bot.getWork(botId, "work_locked");
    expect(lockedWork?.executor).toBe("codex");
    expect(lockedWork?.executorLocked).toBe(true);
  });
});
