import {
  AGENT_READY_STATES,
  AGENT_USAGE_CONFIDENCES,
  AGENT_USAGE_IDS,
  AGENT_USAGE_SOURCES,
  AGENT_USAGE_STATUSES,
  type AgentUsageConfidence,
  type AgentUsageId,
  type AgentUsageReady,
  type AgentUsageSource,
  type AgentUsageStatus,
  type ApiMachineAgentUsage,
  type ApiWorkSwitchOptions,
  type WorkExecutor,
  type WorkLocalAgent,
  type WorkSource,
} from "@tinybots/protocol";

export type AgentAllowanceStatus = "ok" | "unknown" | "low" | "exhausted";
export type AgentReadyState = "yes" | "not_installed" | "signed_out" | "unknown";

export const MAX_LIMIT_SWITCHES = 2;

export interface ParsedAgentMeta {
  agentId: AgentUsageId;
  ready: AgentUsageReady;
  status: AgentUsageStatus;
  limitHit: boolean;
  source: AgentUsageSource;
  confidence: AgentUsageConfidence;
  remainingPct: number | null;
  usedTokens: number | null;
  resetAt: number | null;
}

export function localAgentFromWireTool(wireName: string): WorkLocalAgent | null {
  const base = wireName.includes("__")
    ? wireName.slice(wireName.lastIndexOf("__") + 2)
    : wireName;
  switch (base) {
    case "agent_codex":
      return "codex";
    case "agent_claude":
      return "claude";
    case "agent_antigravity":
      return "antigravity";
    case "agent_opencode":
      return "opencode";
    case "agent_pi":
      return "pi";
    case "agent_grok":
      return "grok";
    default:
      return null;
  }
}

export function extractAgentMetaFromMcpResult(mcp: unknown): ParsedAgentMeta | null {
  if (!mcp || typeof mcp !== "object") return null;
  const result = (mcp as { result?: unknown }).result;
  if (!result || typeof result !== "object") return null;
  const raw = (result as { agentMeta?: unknown }).agentMeta;
  if (!raw || typeof raw !== "object") return null;
  const meta = raw as Record<string, unknown>;
  if (
    typeof meta.agentId !== "string" ||
    !AGENT_USAGE_IDS.includes(meta.agentId as AgentUsageId) ||
    typeof meta.ready !== "string" ||
    !AGENT_READY_STATES.includes(meta.ready as AgentUsageReady) ||
    typeof meta.status !== "string" ||
    !AGENT_USAGE_STATUSES.includes(meta.status as AgentUsageStatus) ||
    typeof meta.limitHit !== "boolean"
  ) {
    return null;
  }
  const source =
    typeof meta.source === "string" && AGENT_USAGE_SOURCES.includes(meta.source as AgentUsageSource)
      ? (meta.source as AgentUsageSource)
      : "unknown";
  const confidence =
    typeof meta.confidence === "string" &&
    AGENT_USAGE_CONFIDENCES.includes(meta.confidence as AgentUsageConfidence)
      ? (meta.confidence as AgentUsageConfidence)
      : "high";
  const remainingPct =
    typeof meta.remainingPct === "number" &&
    Number.isFinite(meta.remainingPct) &&
    meta.remainingPct >= 0 &&
    meta.remainingPct <= 100
      ? Math.trunc(meta.remainingPct)
      : null;
  const usedTokens =
    typeof meta.usedTokens === "number" &&
    Number.isFinite(meta.usedTokens) &&
    meta.usedTokens >= 0
      ? Math.trunc(meta.usedTokens)
      : null;
  const resetAt =
    typeof meta.resetAt === "number" && Number.isFinite(meta.resetAt) && meta.resetAt >= 0
      ? Math.trunc(meta.resetAt)
      : null;
  return {
    agentId: meta.agentId as AgentUsageId,
    ready: meta.ready as AgentUsageReady,
    status: meta.status as AgentUsageStatus,
    limitHit: meta.limitHit,
    source,
    confidence,
    remainingPct,
    usedTokens,
    resetAt,
  };
}

export interface LocalAgentCandidate {
  agentId: WorkLocalAgent;
  machineId: string;
  ready: AgentReadyState;
  status: AgentAllowanceStatus;
  resetAt?: number | null;
  /** Timestamp this agent was last used in the target folder, if known. */
  lastUsedAtInFolder?: number | null;
}

export interface RoutingMachineCapabilities {
  id: string;
  name: string;
  online: boolean;
  paused: boolean;
  capabilities: {
    agentCodex: boolean;
    agentClaude: boolean;
    agentAntigravity: boolean;
    agentOpencode: boolean;
    agentPi: boolean;
    agentGrok: boolean;
  };
  agentUsage?: readonly ApiMachineAgentUsage[];
}

export interface RequestedMachineCandidate {
  id: string;
  name: string;
  online?: boolean;
  paused?: boolean;
}

export type RequestedMachineResolution =
  | { ok: true; machine: { id: string; name: string } }
  | { ok: false; error: string };

/**
 * Resolves the optional `machine` selector passed to `start_work`.
 * Accepts a computer name or id from list_computers. Never falls back to
 * another computer: an unknown, disallowed, offline or paused machine is an
 * error that names it.
 */
export function resolveRequestedMachine(input: {
  selector: string;
  /** Computers this bot may use (online or not). */
  allowed: readonly RequestedMachineCandidate[];
  /** Every known computer, to tell unknown from not-allowed. */
  known?: readonly { id: string; name: string }[];
  computerMode?: string | null;
}): RequestedMachineResolution {
  const selector = input.selector.trim();
  if (selector.length === 0) {
    return { ok: false, error: "machine must be a computer name or id from list_computers." };
  }
  const exact = input.allowed.filter(
    (machine) => machine.id === selector || machine.name === selector,
  );
  let matches = exact;
  if (matches.length === 0) {
    const lower = selector.toLowerCase();
    matches = input.allowed.filter(
      (machine) =>
        machine.id.toLowerCase() === lower || machine.name.toLowerCase() === lower,
    );
  }
  const distinct = [
    ...new Map(matches.map((machine) => [machine.id, machine] as const)).values(),
  ];
  if (distinct.length > 1) {
    return {
      ok: false,
      error: `Computer selector '${selector}' matches more than one computer (${distinct
        .map((machine) => `${machine.name} (${machine.id})`)
        .join(", ")}). Use the computer id. The Work was not started.`,
    };
  }
  if (distinct.length === 1) {
    const machine = distinct[0]!;
    if (machine.paused) {
      return {
        ok: false,
        error: `Computer '${machine.name}' is paused and cannot take this Work. The Work was not started; nothing was routed to another computer.`,
      };
    }
    if (!machine.online) {
      return {
        ok: false,
        error: `Computer '${machine.name}' is offline and cannot take this Work. The Work was not started; nothing was routed to another computer.`,
      };
    }
    return { ok: true, machine: { id: machine.id, name: machine.name } };
  }

  const known = input.known ?? [];
  const lower = selector.toLowerCase();
  const blocked =
    known.find((machine) => machine.id === selector || machine.name === selector) ??
    known.find(
      (machine) =>
        machine.id.toLowerCase() === lower || machine.name.toLowerCase() === lower,
    );
  if (blocked) {
    const reason =
      input.computerMode === "none"
        ? `This bot has no computer access, so it is not allowed to use computer '${blocked.name}'.`
        : `This bot is not allowed to use computer '${blocked.name}' now.`;
    return {
      ok: false,
      error: `${reason} The Work was not started; nothing was routed to another computer.`,
    };
  }
  const available = input.allowed
    .map((machine) => machine.name)
    .sort()
    .join(", ");
  return {
    ok: false,
    error: `Unknown computer '${selector}'. Available computers: ${available || "none"}. The Work was not started; nothing was routed to another computer.`,
  };
}

export interface ResolvedWorkExecutor {
  executor: WorkLocalAgent | "cloud_pi" | "needs_you";
  machineId: string | null;
  machineName: string | null;
  locked: boolean;
  why: string;
}

const CAPABILITY_AGENT_ENTRIES: readonly {
  key: keyof RoutingMachineCapabilities["capabilities"];
  agentId: WorkLocalAgent;
}[] = [
  { key: "agentCodex", agentId: "codex" },
  { key: "agentClaude", agentId: "claude" },
  { key: "agentAntigravity", agentId: "antigravity" },
  { key: "agentOpencode", agentId: "opencode" },
  { key: "agentPi", agentId: "pi" },
  { key: "agentGrok", agentId: "grok" },
];

function effectiveAgentUsage(
  usage: ApiMachineAgentUsage | undefined,
  now: number,
): { ready: AgentReadyState; status: AgentAllowanceStatus; resetAt: number | null; remainingPct: number | null } {
  if (!usage) {
    return { ready: "yes", status: "unknown", resetAt: null, remainingPct: null };
  }
  const expiredExhausted =
    usage.status === "exhausted" && usage.resetAt !== null && usage.resetAt <= now;
  return {
    ready: usage.ready,
    status: expiredExhausted ? "unknown" : usage.status,
    resetAt: expiredExhausted ? null : usage.resetAt,
    remainingPct: expiredExhausted ? null : usage.remainingPct,
  };
}

/** Every agent that is turned on for this computer, and why one can not start now. */
export function localAgentStates(
  machine: Pick<RoutingMachineCapabilities, "capabilities" | "agentUsage">,
  now: number,
): ApiWorkSwitchOptions["agents"] {
  return CAPABILITY_AGENT_ENTRIES.filter(({ key }) => machine.capabilities[key]).map(
    ({ agentId }) => {
      const usage = machine.agentUsage?.find((entry) => entry.agentId === agentId);
      const { ready, status, resetAt } = effectiveAgentUsage(usage, now);
      if (ready === "signed_out" || ready === "not_installed") {
        return { agent: agentId, blocked: ready, resetAt: null };
      }
      return status === "exhausted"
        ? { agent: agentId, blocked: "limit", resetAt }
        : { agent: agentId, blocked: null, resetAt: null };
    },
  );
}

function formatUtcClock(epochMs: number): string {
  const date = new Date(epochMs);
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm} UTC`;
}

/**
 * Formats a compact coarse agent availability line for a computer's runtime
 * context note ONLY when at least one enabled agent is `low`, `exhausted`,
 * `signed_out`, or `not_installed`. Returns `null` when all enabled agents are
 * `ok` or `unknown` (zero prompt bloat).
 */
export function formatCoarseAgentStatusLine(
  machine: Pick<RoutingMachineCapabilities, "capabilities" | "agentUsage">,
  now = Date.now(),
): string | null {
  const usageByAgent = new Map(
    (machine.agentUsage ?? []).map((entry) => [entry.agentId, entry] as const),
  );
  const enabledAgents = CAPABILITY_AGENT_ENTRIES.filter(
    (entry) => machine.capabilities[entry.key],
  );
  if (enabledAgents.length === 0) return null;

  let hasNotable = false;
  const parts: string[] = [];
  for (const entry of enabledAgents) {
    const eff = effectiveAgentUsage(usageByAgent.get(entry.agentId), now);
    if (eff.ready === "signed_out") {
      hasNotable = true;
      parts.push(`${entry.agentId} signed out`);
    } else if (eff.ready === "not_installed") {
      hasNotable = true;
      parts.push(`${entry.agentId} not installed`);
    } else if (eff.status === "exhausted") {
      hasNotable = true;
      const until = eff.resetAt !== null ? ` until ${formatUtcClock(eff.resetAt)}` : "";
      parts.push(`${entry.agentId} out${until}`);
    } else if (eff.status === "low") {
      hasNotable = true;
      const pct = eff.remainingPct !== null ? ` ~${eff.remainingPct}%` : "";
      const until = eff.resetAt !== null ? `, resets ${formatUtcClock(eff.resetAt)}` : "";
      parts.push(`${entry.agentId} low${pct}${until}`);
    } else if (eff.status === "ok") {
      parts.push(`${entry.agentId} ok`);
    }
  }
  if (!hasNotable || parts.length === 0) return null;
  return parts.join(" · ");
}

/**
 * Builds flat local-agent routing candidates from currently known online,
 * unpaused machines allowed for a bot, incorporating latest `machine_agent_usage`
 * signals (treating expired `resetAt` as `"unknown"`).
 */
export function buildLocalAgentCandidatesFromMachines(
  machines: readonly RoutingMachineCapabilities[],
  options: {
    pinnedMachineId?: string | null;
    /** Keyed by `${machineId}:${agentId}` -> latest job start timestamp. */
    lastUsedByMachineAgent?: ReadonlyMap<string, number>;
    now?: number;
  } = {},
): LocalAgentCandidate[] {
  const now = options.now ?? Date.now();
  const eligible = machines.filter((machine) => machine.online && !machine.paused);
  const ordered = [...eligible].sort((a, b) => {
    const aPinned = options.pinnedMachineId && a.id === options.pinnedMachineId ? 0 : 1;
    const bPinned = options.pinnedMachineId && b.id === options.pinnedMachineId ? 0 : 1;
    if (aPinned !== bPinned) return aPinned - bPinned;
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });

  const candidates: LocalAgentCandidate[] = [];
  for (const machine of ordered) {
    const usageByAgent = new Map(
      (machine.agentUsage ?? []).map((entry) => [entry.agentId, entry] as const),
    );
    for (const entry of CAPABILITY_AGENT_ENTRIES) {
      if (!machine.capabilities[entry.key]) continue;
      const eff = effectiveAgentUsage(usageByAgent.get(entry.agentId), now);
      const lastUsed = options.lastUsedByMachineAgent?.get(`${machine.id}:${entry.agentId}`) ?? null;
      candidates.push({
        agentId: entry.agentId,
        machineId: machine.id,
        ready: eff.ready,
        status: eff.status,
        resetAt: eff.resetAt,
        lastUsedAtInFolder: lastUsed,
      });
    }
  }
  return candidates;
}

export interface SelectLocalAgentInput {
  requestedExecutor: WorkExecutor;
  executorLocked: boolean;
  candidates: readonly LocalAgentCandidate[];
  /** Optional owner-configured preference order. Empty = completely flat priority. */
  preferredOrder?: readonly WorkLocalAgent[];
  /** Agents already attempted (e.g. from `bot_work_jobs`) so fallback never retries them. */
  excludeAgents?: ReadonlySet<WorkLocalAgent>;
  /** When set (e.g. fallback after limit), prefer staying on this same computer. */
  sameMachineId?: string | null;
}

export interface LocalAgentSelection {
  executor: WorkLocalAgent | "cloud_pi" | "needs_you";
  machineId: string | null;
  switchedFrom?: WorkLocalAgent;
  note?: string;
}

const STATUS_RANK: Record<Exclude<AgentAllowanceStatus, "exhausted">, number> = {
  ok: 0,
  unknown: 1,
  low: 2,
};

function isUsableCandidate(
  candidate: LocalAgentCandidate,
  excludeAgents?: ReadonlySet<WorkLocalAgent>,
): boolean {
  if (excludeAgents?.has(candidate.agentId)) return false;
  if (candidate.ready === "not_installed" || candidate.ready === "signed_out") return false;
  if (candidate.status === "exhausted") return false;
  return true;
}

/**
 * Flat local-agent ranking per owner decision:
 * - No hardcoded agent priority preference (and Claude is allowed in scheduled auto mode).
 * - Ranks allowance status: `ok` > `unknown` > `low` (drops `exhausted`, `not_installed`, `signed_out`).
 * - Respects owner's explicit `preferredOrder` when configured; otherwise flat.
 * - Tie-breaks by `lastUsedAtInFolder` descending, preserving input order if still tied.
 */
export function rankLocalAgentCandidates(
  candidates: readonly LocalAgentCandidate[],
  options: {
    preferredOrder?: readonly WorkLocalAgent[];
    excludeAgents?: ReadonlySet<WorkLocalAgent>;
  } = {},
): LocalAgentCandidate[] {
  const prefIndex = new Map<WorkLocalAgent, number>();
  (options.preferredOrder ?? []).forEach((agentId, index) => {
    if (!prefIndex.has(agentId)) prefIndex.set(agentId, index);
  });

  const usable = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => isUsableCandidate(candidate, options.excludeAgents));

  usable.sort((a, b) => {
    const statusDiff =
      STATUS_RANK[a.candidate.status as Exclude<AgentAllowanceStatus, "exhausted">] -
      STATUS_RANK[b.candidate.status as Exclude<AgentAllowanceStatus, "exhausted">];
    if (statusDiff !== 0) return statusDiff;

    const aPref = prefIndex.get(a.candidate.agentId) ?? Number.MAX_SAFE_INTEGER;
    const bPref = prefIndex.get(b.candidate.agentId) ?? Number.MAX_SAFE_INTEGER;
    if (aPref !== bPref) return aPref - bPref;

    const aUsed = a.candidate.lastUsedAtInFolder ?? -1;
    const bUsed = b.candidate.lastUsedAtInFolder ?? -1;
    if (aUsed !== bUsed) return bUsed - aUsed;

    return a.index - b.index;
  });

  return usable.map(({ candidate }) => candidate);
}

/**
 * Select an initial executor or fallback after a limit error.
 * - Never silently swaps when `executorLocked` is true (returns `needs_you`).
 * - On fallback (`sameMachineId` set), prefers another usable local agent on the
 *   same computer before falling back to `cloud_pi`.
 */
export function selectWorkExecutor(input: SelectLocalAgentInput): LocalAgentSelection {
  if (input.requestedExecutor === "cloud_pi") {
    return { executor: "cloud_pi", machineId: null };
  }

  if (input.executorLocked && input.requestedExecutor !== "auto") {
    const locked = input.requestedExecutor;
    const matching = input.candidates.filter(
      (c) =>
        c.agentId === locked &&
        (!input.sameMachineId || c.machineId === input.sameMachineId) &&
        isUsableCandidate(c, input.excludeAgents),
    );
    const chosen = rankLocalAgentCandidates(matching, {
      preferredOrder: input.preferredOrder,
    })[0];
    if (chosen) {
      return { executor: chosen.agentId, machineId: chosen.machineId };
    }
    return {
      executor: "needs_you",
      machineId: null,
      note: `Requested agent '${locked}' is unavailable and executor is locked.`,
    };
  }

  const sameMachinePool = input.sameMachineId
    ? input.candidates.filter((c) => c.machineId === input.sameMachineId)
    : input.candidates;

  const ranked = rankLocalAgentCandidates(sameMachinePool, {
    preferredOrder: input.preferredOrder,
    excludeAgents: input.excludeAgents,
  });

  if (ranked.length > 0) {
    const picked = ranked[0]!;
    return { executor: picked.agentId, machineId: picked.machineId };
  }

  return { executor: "cloud_pi", machineId: null };
}

/**
 * Compute fallback executor after `failedAgent` hit its limit on `machineId`.
 * Respects `executorLocked` (never swaps silently) and prefers another agent on
 * the same computer before `cloud_pi`.
 */
export function selectLimitFallback(input: {
  failedAgent: WorkLocalAgent;
  machineId: string;
  executorLocked: boolean;
  candidates: readonly LocalAgentCandidate[];
  triedAgents: ReadonlySet<WorkLocalAgent>;
  preferredOrder?: readonly WorkLocalAgent[];
  /** Number of switches already performed in this Work (capped at `maxSwitches`, default 2). */
  priorSwitches?: number;
  maxSwitches?: number;
}): LocalAgentSelection {
  if (input.executorLocked) {
    return {
      executor: "needs_you",
      machineId: input.machineId,
      note: `${input.failedAgent} hit its limit and executor is locked.`,
    };
  }
  const maxSwitches = input.maxSwitches ?? MAX_LIMIT_SWITCHES;
  if ((input.priorSwitches ?? 0) >= maxSwitches) {
    return {
      executor: "cloud_pi",
      machineId: null,
      switchedFrom: input.failedAgent,
      note: `${input.failedAgent} hit its limit after ${maxSwitches} local agent switches; falling back to cloud Pi.`,
    };
  }
  const excluded = new Set<WorkLocalAgent>(input.triedAgents);
  excluded.add(input.failedAgent);
  const next = selectWorkExecutor({
    requestedExecutor: "auto",
    executorLocked: false,
    candidates: input.candidates,
    preferredOrder: input.preferredOrder,
    excludeAgents: excluded,
    sameMachineId: input.machineId,
  });
  return {
    ...next,
    switchedFrom: input.failedAgent,
    note:
      next.executor === "cloud_pi"
        ? `${input.failedAgent} hit its limit; falling back to cloud Pi.`
        : `${input.failedAgent} hit its limit; switching to ${next.executor}.`,
  };
}

/**
 * Resolves the initial executor for `start_work` (chat or scheduled) using
 * `selectWorkExecutor()` and produces an honest `why` explanation for main chat.
 *
 * - Flat priority (`ok > unknown > low`, owner `preferredOrder` if configured,
 *   then `lastUsedAtInFolder`).
 * - Claude IS allowed in both chat and scheduled (`source: "schedule"`) auto mode.
 * - Locked explicit executors (`executorLocked = true`) are NEVER silently swapped.
 */
export function resolveWorkExecutor(input: {
  requestedExecutor: WorkExecutor;
  candidates: readonly LocalAgentCandidate[];
  preferredOrder?: readonly WorkLocalAgent[];
  excludeAgents?: ReadonlySet<WorkLocalAgent>;
  sameMachineId?: string | null;
  source?: WorkSource;
  machineNamesById?: ReadonlyMap<string, string>;
  /** Explicit computer requested by start_work; must be used or the Work refused. */
  targetMachine?: { id: string; name: string } | null;
}): ResolvedWorkExecutor {
  const locked = input.requestedExecutor !== "auto";
  const target = input.targetMachine ?? null;
  const selection = selectWorkExecutor({
    requestedExecutor: input.requestedExecutor,
    executorLocked: locked,
    candidates: input.candidates,
    preferredOrder: input.preferredOrder,
    excludeAgents: input.excludeAgents,
    sameMachineId: input.sameMachineId,
  });

  const machineName = selection.machineId
    ? (input.machineNamesById?.get(selection.machineId) ?? null)
    : null;
  const targetLabel = machineName ? ` on ${machineName}` : "";

  if (selection.executor === "needs_you") {
    return {
      executor: "needs_you",
      machineId: target ? target.id : selection.machineId,
      machineName: target ? target.name : machineName,
      locked: true,
      why: target
        ? `Requested agent '${input.requestedExecutor}' is unavailable on computer '${target.name}'. The Work was not started and nothing was routed to another computer.`
        : (selection.note ??
          `Requested agent '${input.requestedExecutor}' is unavailable and executor is locked.`),
    };
  }

  if (selection.executor === "cloud_pi") {
    if (target) {
      return {
        executor: "cloud_pi",
        machineId: target.id,
        machineName: target.name,
        locked,
        why: locked
          ? `cloud_pi was explicitly requested on ${target.name}.`
          : `No usable local agent is available on ${target.name}; using cloud_pi on ${target.name}.`,
      };
    }
    return {
      executor: "cloud_pi",
      machineId: null,
      machineName: null,
      locked,
      why: locked
        ? "cloud_pi was explicitly requested."
        : "No online local agent is available; using cloud_pi.",
    };
  }

  if (locked) {
    return {
      executor: selection.executor,
      machineId: selection.machineId,
      machineName,
      locked: true,
      why: `Requested ${selection.executor}${targetLabel} (locked).`,
    };
  }

  const chosen = input.candidates.find(
    (c) => c.agentId === selection.executor && c.machineId === selection.machineId,
  );
  const skippedExhausted = input.candidates
    .filter(
      (c) =>
        c.machineId === selection.machineId &&
        c.agentId !== selection.executor &&
        c.status === "exhausted",
    )
    .map((c) =>
      c.resetAt !== null && c.resetAt !== undefined
        ? `${c.agentId} is out until ${formatUtcClock(c.resetAt)}`
        : `${c.agentId} is out`,
    );
  const statusNote = chosen ? `allowance ${chosen.status}` : "allowance unknown";
  const skippedNote = skippedExhausted.length > 0 ? `; ${skippedExhausted.join(", ")}` : "";
  const recentNote =
    chosen?.lastUsedAtInFolder !== null && chosen?.lastUsedAtInFolder !== undefined
      ? "; last used in folder"
      : "";
  return {
    executor: selection.executor,
    machineId: selection.machineId,
    machineName,
    locked: false,
    why: `Selected ${selection.executor}${targetLabel} (${statusNote}${skippedNote}${recentNote}).`,
  };
}
