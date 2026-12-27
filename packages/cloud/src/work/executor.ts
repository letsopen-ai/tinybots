import type { WorkExecutor, WorkLocalAgent, WorkSource } from "@tinybots/protocol";

export type AgentAllowanceStatus = "ok" | "unknown" | "low" | "exhausted";
export type AgentReadyState = "yes" | "not_installed" | "signed_out" | "unknown";

export interface LocalAgentCandidate {
  agentId: WorkLocalAgent;
  machineId: string;
  ready: AgentReadyState;
  status: AgentAllowanceStatus;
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
];

/**
 * Builds flat local-agent routing candidates from currently known online,
 * unpaused machines allowed for a bot. Uses `status: "unknown"` until PR 7
 * adds real `machine_agent_usage` tracking; no Codex allowance probing.
 */
export function buildLocalAgentCandidatesFromMachines(
  machines: readonly RoutingMachineCapabilities[],
  options: {
    pinnedMachineId?: string | null;
    /** Keyed by `${machineId}:${agentId}` -> latest job start timestamp. */
    lastUsedByMachineAgent?: ReadonlyMap<string, number>;
  } = {},
): LocalAgentCandidate[] {
  const eligible = machines.filter((machine) => machine.online && !machine.paused);
  const ordered = [...eligible].sort((a, b) => {
    const aPinned = options.pinnedMachineId && a.id === options.pinnedMachineId ? 0 : 1;
    const bPinned = options.pinnedMachineId && b.id === options.pinnedMachineId ? 0 : 1;
    if (aPinned !== bPinned) return aPinned - bPinned;
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });

  const candidates: LocalAgentCandidate[] = [];
  for (const machine of ordered) {
    for (const entry of CAPABILITY_AGENT_ENTRIES) {
      if (!machine.capabilities[entry.key]) continue;
      const lastUsed = options.lastUsedByMachineAgent?.get(`${machine.id}:${entry.agentId}`) ?? null;
      candidates.push({
        agentId: entry.agentId,
        machineId: machine.id,
        ready: "yes",
        status: "unknown",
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
}): LocalAgentSelection {
  if (input.executorLocked) {
    return {
      executor: "needs_you",
      machineId: input.machineId,
      note: `${input.failedAgent} hit its limit and executor is locked.`,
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
}): ResolvedWorkExecutor {
  const locked = input.requestedExecutor !== "auto";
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
      machineId: selection.machineId,
      machineName,
      locked: true,
      why:
        selection.note ??
        `Requested agent '${input.requestedExecutor}' is unavailable and executor is locked.`,
    };
  }

  if (selection.executor === "cloud_pi") {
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
  const statusNote = chosen ? `allowance ${chosen.status}` : "allowance unknown";
  const recentNote =
    chosen?.lastUsedAtInFolder !== null && chosen?.lastUsedAtInFolder !== undefined
      ? "; last used in folder"
      : "";
  return {
    executor: selection.executor,
    machineId: selection.machineId,
    machineName,
    locked: false,
    why: `Selected ${selection.executor}${targetLabel} (${statusNote}${recentNote}).`,
  };
}
