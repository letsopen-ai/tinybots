import type { ToolExecutionResult } from "@earendil-works/pi-durable";

export const DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS = 20_000;
export const MAIN_CHAT_MAX_ACTIVE_MS = 60_000;
export const DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS = 5;
/** Grace for an ordinary answer already streaming when the budget runs out.
 * The dedicated wrap-up request has no deadline. */
export const FINISH_GRACE_MS = 15_000;

export type BudgetPhase = "model" | "tools" | "between" | "answer" | "closed";
export type BudgetReason = "external20s" | "active60s" | "toolCalls";

export function formatBudgetExhaustedHint(
  reason?: BudgetReason | null,
  usage?: { used: number; limit: number },
): string {
  const detail =
    reason === "toolCalls" && usage && Number.isFinite(usage.limit)
      ? `${usage.used}/${usage.limit} tool calls used`
      : reason === "external20s"
        ? "20 seconds of computer and connector time used"
        : reason === "active60s"
          ? "60 seconds of active time used"
          : "limit reached";
  return [
    `Main-chat budget exhausted (${detail}).`,
    "You MUST choose EXACTLY ONE of these two exits — no other option is allowed:",
    "1. Reply to the user with ONE final wrap-up message (no more tool calls).",
    "2. Call start_work to hand off the unfinished work to a background Worker.",
    "Do NOT call any other computer, connector, or owner-approval tools, and do NOT end silently without a reply.",
  ].join("\n");
}

export const MAIN_CHAT_EXTERNAL_HINT = formatBudgetExhaustedHint(null);

/** JSON persisted with the run. Each clock measures the union of its moving calls. */
export interface MainChatBudgetState {
  activeMs: number;
  externalMs: number;
  tickingSince: number | null;
  /** Start of the union of unpaused external executions, including resource waits. */
  externalSince: number | null;
  phase: BudgetPhase;
  round: number;
  externalRounds: number;
  lastExternalRound: number | null;
  /** Number of budgeted tool calls admitted in this turn. */
  toolCallsUsed: number;
  /** Tool-call budget for this turn (`null` when uncapped). */
  maxToolCalls: number | null;
  /** Call IDs already counted in toolCallsUsed (idempotent across replays). */
  countedToolCalls: string[];
  /** Call IDs that already received a running-count note. */
  notedToolCalls: string[];
  /** Durable IDs: a checkpoint resume keeps the decision of the original response. */
  admitted: string[];
  refused: string[];
  running: string[];
  external: string[];
  waiting: string[];
  exhaustedAt: number | null;
  reason: BudgetReason | null;
  handoffAt: number | null;
  /** Finish grace for a normal answer already streaming at exhaustion; never set for the wrap-up request. */
  deadline: number | null;
  remainingGrace: number | null;
  /** Only this request may follow the admitted round that used up the budget. */
  wrapRequested: boolean;
  hinted: boolean;
  workIds: string[];
  outcome: "handoff" | "wrapped" | null;
}

export function createMainChatBudgetState(
  now = 0,
  maxToolCalls: number | null = DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS,
): MainChatBudgetState {
  const normalizedLimit =
    maxToolCalls === null || !Number.isFinite(maxToolCalls) || maxToolCalls <= 0
      ? null
      : Math.floor(maxToolCalls);
  return {
    activeMs: 0,
    externalMs: 0,
    tickingSince: now,
    externalSince: null,
    phase: "model",
    round: 0,
    externalRounds: 0,
    lastExternalRound: null,
    toolCallsUsed: 0,
    maxToolCalls: normalizedLimit,
    countedToolCalls: [],
    notedToolCalls: [],
    admitted: [],
    refused: [],
    running: [],
    external: [],
    waiting: [],
    exhaustedAt: null,
    reason: null,
    handoffAt: null,
    deadline: null,
    remainingGrace: null,
    wrapRequested: false,
    hinted: false,
    workIds: [],
    outcome: null,
  };
}

/** Backfills tool-call budget fields on states persisted before #314. */
export function normalizeBudgetState(
  state: MainChatBudgetState,
  defaultMaxToolCalls: number | null = DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS,
): MainChatBudgetState {
  if (typeof state.toolCallsUsed !== "number" || !Number.isFinite(state.toolCallsUsed)) {
    state.toolCallsUsed = 0;
  }
  if (state.maxToolCalls === undefined || (typeof state.maxToolCalls === "number" && Number.isNaN(state.maxToolCalls))) {
    state.maxToolCalls = defaultMaxToolCalls;
  } else if (typeof state.maxToolCalls === "number" && (!Number.isFinite(state.maxToolCalls) || state.maxToolCalls <= 0)) {
    state.maxToolCalls = null;
  }
  if (!Array.isArray(state.countedToolCalls)) state.countedToolCalls = [];
  if (!Array.isArray(state.notedToolCalls)) state.notedToolCalls = [];
  // Older states could persist a wrap-up deadline. The wrap-up request is unlimited.
  if (
    state.exhaustedAt !== null &&
    (state.wrapRequested || state.phase === "between" || state.phase === "answer" || state.outcome)
  ) {
    state.deadline = null;
    state.remainingGrace = null;
  }
  return state;
}

export function formatToolCallBudgetNote(
  state: Pick<MainChatBudgetState, "toolCallsUsed" | "maxToolCalls" | "exhaustedAt" | "reason">,
): string | null {
  const limit = state.maxToolCalls;
  if (limit === null || !Number.isFinite(limit) || limit <= 0) return null;
  if (state.exhaustedAt !== null) {
    return formatBudgetExhaustedHint(state.reason, { used: state.toolCallsUsed, limit });
  }
  const remaining = Math.max(0, limit - state.toolCallsUsed);
  const urgency =
    remaining <= 1
      ? " Only 1 tool call remains — wrap up or call start_work if more steps are needed."
      : "";
  return `[Tool calls used this turn: ${state.toolCallsUsed}/${limit} (${remaining} remaining).${urgency}]`;
}

export function nextBudgetWake(
  state: MainChatBudgetState,
  externalLimit: number,
  activeLimit: number,
): number | null {
  if (state.outcome || state.phase === "answer" || state.tickingSince === null) return null;
  if (state.exhaustedAt !== null) {
    // Only a normal answer already streaming at exhaustion keeps a finish deadline.
    // The one wrap-up request may finish naturally, and tools are never interrupted.
    return state.phase === "model" && !state.wrapRequested ? state.deadline : null;
  }
  const active = state.tickingSince + Math.max(0, activeLimit - state.activeMs);
  const external =
    state.externalSince !== null
      ? state.externalSince + Math.max(0, externalLimit - state.externalMs)
      : state.externalMs >= externalLimit
        ? state.tickingSince
        : null;
  return external === null ? active : Math.min(active, external);
}

/** Only an ordinary answer already streaming at exhaustion has a finish deadline. */
export function expireGeneration(state: MainChatBudgetState, now: number): boolean {
  if (state.phase !== "model" && state.phase !== "between") return false;
  if (state.wrapRequested) return false;
  if (state.deadline === null || now < state.deadline || state.outcome) return false;
  closeBudget(state);
  return true;
}

function closeBudget(state: MainChatBudgetState): void {
  state.phase = "closed";
  state.outcome = state.workIds.length ? "handoff" : "wrapped";
}

/** Account for elapsed time under the old conditions before changing phase or parking. */
export function advanceBudget(
  state: MainChatBudgetState,
  now: number,
  externalLimit = DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS,
  activeLimit = MAIN_CHAT_MAX_ACTIVE_MS,
  grace = FINISH_GRACE_MS,
): void {
  const wasExhausted = state.exhaustedAt !== null;
  let activeBoundary = Number.POSITIVE_INFINITY;
  let externalBoundary = Number.POSITIVE_INFINITY;
  if (state.tickingSince !== null) {
    // A restored legacy run can already be over a limit; treat its boundary as
    // the restored clock edge instead of inventing a time before this wake.
    activeBoundary = Math.max(
      state.tickingSince,
      state.tickingSince + activeLimit - state.activeMs,
    );
    if (state.externalSince !== null) {
      externalBoundary = Math.max(
        state.externalSince,
        state.externalSince + externalLimit - state.externalMs,
      );
    } else if (state.externalMs >= externalLimit) {
      externalBoundary = state.tickingSince;
    }
  } else {
    // A paused/owner-waiting legacy run may already have spent its budget.
    if (state.activeMs >= activeLimit) activeBoundary = now;
    if (state.externalMs >= externalLimit) externalBoundary = now;
  }

  if (state.tickingSince !== null) {
    state.activeMs += Math.max(0, now - state.tickingSince);
    state.tickingSince = now;
  }
  if (state.externalSince !== null) {
    state.externalMs += Math.max(0, now - state.externalSince);
    state.externalSince = now;
  }

  if (wasExhausted || (activeBoundary > now && externalBoundary > now)) return;
  state.reason = externalBoundary <= activeBoundary ? "external20s" : "active60s";
  state.exhaustedAt = Math.min(activeBoundary, externalBoundary);
  // A normal answer already streaming may finish within grace. Exhaustion while
  // tools run waits for the dedicated wrap-up request, which has no deadline.
  if (state.phase === "model") state.deadline = state.exhaustedAt + grace;
}

export function syncBudgetClock(state: MainChatBudgetState, now: number, paused: boolean): void {
  const moving =
    !paused &&
    (state.waiting.length === 0 || state.running.some((id) => !state.waiting.includes(id)));
  state.tickingSince = moving ? now : null;
  state.externalSince =
    moving && state.external.some((id) => !state.waiting.includes(id)) ? now : null;
  if (state.wrapRequested) return;
  if (!moving && state.deadline !== null) {
    state.remainingGrace = Math.max(0, state.deadline - now);
    state.deadline = null;
  } else if (moving && state.remainingGrace !== null) {
    state.deadline = now + state.remainingGrace;
    state.remainingGrace = null;
  }
}

export function beginBudgetRequest(state: MainChatBudgetState): void {
  if (state.outcome) return;
  if (state.wrapRequested) {
    state.deadline = null;
    state.remainingGrace = null;
  }
  if (state.phase === "between" && state.exhaustedAt !== null) {
    if (state.wrapRequested) {
      closeBudget(state);
      return;
    }
    state.wrapRequested = true;
    // The wrap-up request is the model's last chance to answer or hand off.
    // Let it finish naturally, without a finish deadline.
    state.deadline = null;
    state.remainingGrace = null;
  }
  state.phase = "model";
}

/**
 * An ordinary answer already streaming at exhaustion may finish normally within
 * its grace. A dedicated wrap request is the last chance to hand off; it has no
 * deadline and cannot claim normal success.
 */
export function finishBudgetAnswer(state: MainChatBudgetState): void {
  if (state.wrapRequested) {
    closeBudget(state);
    return;
  }
  state.phase = "answer";
  state.deadline = null;
  state.remainingGrace = null;
}

export function rememberHandoff(
  state: MainChatBudgetState,
  workIds: string[],
  now: number,
): void {
  state.workIds = workIds;
  if (state.exhaustedAt !== null && workIds.length) state.handoffAt ??= now;
}

/** Freeze admission before the scheduler starts any sibling, even in sequential tool mode. */
export function admitRound(
  state: MainChatBudgetState,
  calls: readonly { id: string; name: string }[],
  gated: (name: string) => boolean,
  now = 0,
): void {
  normalizeBudgetState(state);
  const ids = calls.map((call) => call.id);
  if (
    state.phase === "tools" &&
    ids.every((id) => state.admitted.includes(id) || state.refused.includes(id))
  ) {
    return;
  }
  state.phase = "tools";
  state.round++;
  // Replay is safe inside the round. Provider call IDs can recur in a later response.
  state.running = ids;
  const current = new Set(ids);
  state.admitted = state.admitted.filter((id) => !current.has(id));
  state.refused = state.refused.filter((id) => !current.has(id));
  state.countedToolCalls = state.countedToolCalls.filter((id) => !current.has(id));
  state.notedToolCalls = state.notedToolCalls.filter((id) => !current.has(id));
  for (const call of calls) {
    if (state.admitted.includes(call.id) || state.refused.includes(call.id)) continue;
    const isGated = gated(call.name);
    if (state.exhaustedAt !== null && isGated) {
      state.refused.push(call.id);
    } else {
      state.admitted.push(call.id);
      if (isGated && !state.countedToolCalls.includes(call.id)) {
        state.countedToolCalls.push(call.id);
        state.toolCallsUsed++;
      }
    }
  }
  if (
    state.exhaustedAt === null &&
    state.maxToolCalls !== null &&
    state.toolCallsUsed >= state.maxToolCalls
  ) {
    state.reason = "toolCalls";
    state.exhaustedAt = now;
  }
}

/**
 * A tool round never gets cut short. Exhaustion during tools leaves the turn
 * waiting for the one wrap-up request, which has no deadline. A response that
 * was already streaming at exhaustion had its answer grace, so a tool round it
 * returns ends the turn as wrapped or handoff.
 */
export function endBudgetRound(state: MainChatBudgetState): void {
  state.running = [];
  state.waiting = [];
  state.external = [];
  state.phase = "between";
  if (state.exhaustedAt === null) return;
  if (
    state.handoffAt !== null ||
    state.wrapRequested ||
    state.deadline !== null ||
    state.remainingGrace !== null
  ) {
    closeBudget(state);
  }
}

/** Replay completed as well as open calls. Parallel intervals count only once. */
export function restoreExternalHistory(
  state: MainChatBudgetState,
  rows: readonly { call_id: string; status: string; created_at: number }[],
  now: number,
): void {
  let since = 0;
  for (const row of rows) {
    if (row.status === "refused") {
      state.refused.push(row.call_id);
      continue;
    }
    if (!state.admitted.includes(row.call_id)) state.admitted.push(row.call_id);
    if (row.status === "started") {
      if (!state.external.length) since = row.created_at;
      if (!state.external.includes(row.call_id)) state.external.push(row.call_id);
    } else if (state.external.includes(row.call_id)) {
      state.external = state.external.filter((id) => id !== row.call_id);
      if (!state.external.length) state.externalMs += Math.max(0, row.created_at - since);
    }
  }
  state.externalSince = state.external.length ? since : null;
  if (state.external.length) {
    state.phase = "tools";
    state.running = [...state.external];
  }
  state.tickingSince = now;
}

/** Adds the run's one hint after a tool result. `undefined` leaves the result as it is. */
export function withExternalToolHint(
  deps: { externalToolHint?(runId: string, callId: string): string | null },
  runId: string,
  callId: string,
  result: ToolExecutionResult,
): ToolExecutionResult | undefined {
  const hint = deps.externalToolHint?.(runId, callId);
  return hint
    ? { ...result, output: [...(result.output ?? []), { type: "text", text: hint }] }
    : undefined;
}
