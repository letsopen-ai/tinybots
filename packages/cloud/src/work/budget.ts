import type { ToolExecutionResult } from "@earendil-works/pi-durable";

export const DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS = 20_000;
export const MAIN_CHAT_MAX_ACTIVE_MS = 60_000;
export const FINISH_GRACE_MS = 15_000;

export const MAIN_CHAT_EXTERNAL_HINT =
  "This chat turn has reached its time budget. Finish now or use start_work for the remaining steps. Do not request new computer, connector or owner actions.";

export type BudgetPhase = "model" | "tools" | "between" | "answer" | "closed";
export type BudgetReason = "external20s" | "active60s";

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
  /** Durable IDs: a checkpoint resume keeps the decision of the original response. */
  admitted: string[];
  refused: string[];
  running: string[];
  external: string[];
  waiting: string[];
  exhaustedAt: number | null;
  reason: BudgetReason | null;
  handoffAt: number | null;
  /** Absolute across eviction, and adjusted across excluded waits via remainingGrace. */
  deadline: number | null;
  remainingGrace: number | null;
  /** Only this request may follow the admitted round that used up the budget. */
  wrapRequested: boolean;
  hinted: boolean;
  workIds: string[];
  outcome: "handoff" | "wrapped" | null;
}

export function createMainChatBudgetState(now = 0): MainChatBudgetState {
  return {
    activeMs: 0,
    externalMs: 0,
    tickingSince: now,
    externalSince: null,
    phase: "model",
    round: 0,
    externalRounds: 0,
    lastExternalRound: null,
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

export function nextBudgetWake(
  state: MainChatBudgetState,
  externalLimit: number,
  activeLimit: number,
): number | null {
  if (state.outcome || state.phase === "answer" || state.tickingSince === null) return null;
  if (state.exhaustedAt !== null) {
    // Grace can already have been granted when a response returns tools.
    // Keep the deadline for afterTools but never fire the watchdog during dispatch.
    return state.phase === "tools" ? null : state.deadline;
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

/** The only timeout that may interrupt Pi is an expired model request. */
export function expireGeneration(state: MainChatBudgetState, now: number): boolean {
  if (state.phase !== "model" && state.phase !== "between") return false;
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
  if (state.phase !== "tools") state.deadline = state.exhaustedAt + grace;
}

export function syncBudgetClock(state: MainChatBudgetState, now: number, paused: boolean): void {
  const moving =
    !paused &&
    (state.waiting.length === 0 || state.running.some((id) => !state.waiting.includes(id)));
  state.tickingSince = moving ? now : null;
  state.externalSince =
    moving && state.external.some((id) => !state.waiting.includes(id)) ? now : null;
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
  if (state.phase === "between" && state.exhaustedAt !== null) {
    if (state.wrapRequested) {
      closeBudget(state);
      return;
    }
    state.wrapRequested = true;
  }
  state.phase = "model";
}

/**
 * An answer already being generated may finish normally in grace. A dedicated
 * wrap request is the last chance to hand off; it cannot claim normal success.
 */
export function finishBudgetAnswer(state: MainChatBudgetState): void {
  if (state.wrapRequested) closeBudget(state);
  else state.phase = "answer";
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
): void {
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
  for (const call of calls) {
    if (state.admitted.includes(call.id) || state.refused.includes(call.id)) continue;
    if (state.exhaustedAt !== null && gated(call.name)) state.refused.push(call.id);
    else state.admitted.push(call.id);
  }
}

/** A tool round never gets cut short. Only exhaustion during tools buys one request. */
export function endBudgetRound(
  state: MainChatBudgetState,
  now: number,
  grace = FINISH_GRACE_MS,
): void {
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
    return;
  }
  state.deadline = now + grace;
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
