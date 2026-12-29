import type { ToolExecutionResult } from "@earendil-works/pi-durable";

/**
 * Notices when one main-chat turn of a bot with `workEnabled = true` does a lot
 * of external (computer or connector) work.
 *
 * Nothing is ever refused. After 4 external tool rounds or 20 seconds of
 * external work, one tool result of the run gets a hint that `start_work`
 * would keep the chat free.
 */

export const DEFAULT_MAIN_CHAT_MAX_EXTERNAL_ROUNDS = 4;
export const DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS = 20_000;

export const MAIN_CHAT_EXTERNAL_HINT =
  "Hint: this chat turn has already done a lot of computer or connector work. If much is left, consider start_work so this chat stays free. If you are almost done, just finish here.";

export interface MainChatBudgetLimits {
  maxRounds: number;
  maxExternalMs: number;
}

export interface MainChatBudgetState {
  /** Distinct assistant turn keys that have dispatched an external call. */
  externalRounds: Set<string>;
  /** Accumulated wall-clock ms of external work (merged across parallel calls). */
  completedExternalMs: number;
  /** Currently executing external calls (callId -> startedAt). */
  inFlight: Map<string, number>;
  /** Start of the current contiguous active external-work span, or null when idle. */
  activeSpanStartedAt: number | null;
  /** The run gets the hint only once. */
  hinted: boolean;
}

export function createMainChatBudgetState(
  initialRounds: Iterable<string> = [],
): MainChatBudgetState {
  return {
    externalRounds: new Set(initialRounds),
    completedExternalMs: 0,
    inFlight: new Map(),
    activeSpanStartedAt: null,
    hinted: false,
  };
}

/**
 * Total elapsed external work time in ms for this run as of `nowMs`,
 * combining finished spans and any currently active in-flight span without
 * double-counting overlapping parallel tool calls.
 */
export function currentExternalWorkMs(state: MainChatBudgetState, nowMs: number): number {
  const activeMs =
    state.activeSpanStartedAt !== null ? Math.max(0, nowMs - state.activeSpanStartedAt) : 0;
  return state.completedExternalMs + activeMs;
}

/** Counts the round of one external (`computer` / `connector`) call and starts its clock. */
export function startMainChatExternalCall(
  state: MainChatBudgetState,
  input: { callId: string; roundKey: string; nowMs: number },
): void {
  state.externalRounds.add(input.roundKey);
  if (state.inFlight.has(input.callId)) return;
  state.inFlight.set(input.callId, input.nowMs);
  if (state.activeSpanStartedAt === null) state.activeSpanStartedAt = input.nowMs;
}

/** True once per run, when its external work passes a limit. */
export function shouldHintStartWork(
  state: MainChatBudgetState,
  nowMs: number,
  limits: MainChatBudgetLimits = {
    maxRounds: DEFAULT_MAIN_CHAT_MAX_EXTERNAL_ROUNDS,
    maxExternalMs: DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS,
  },
): boolean {
  if (state.hinted) return false;
  state.hinted =
    state.externalRounds.size >= limits.maxRounds ||
    currentExternalWorkMs(state, nowMs) >= limits.maxExternalMs;
  return state.hinted;
}

/**
 * Marks an external call finished (or parked on an owner wait) so
 * wall-clock external work stops accruing when no external calls remain in flight.
 *
 * `fallbackDurationMs` is used when a persisted async job finishes after a DO
 * eviction (so `inFlight` no longer holds the pre-eviction start timestamp).
 */
export function finishMainChatExternalCall(
  state: MainChatBudgetState,
  input: {
    callId: string;
    nowMs: number;
    fallbackDurationMs?: number;
  },
): void {
  const hadInFlight = state.inFlight.delete(input.callId);
  if (hadInFlight) {
    if (state.inFlight.size === 0 && state.activeSpanStartedAt !== null) {
      state.completedExternalMs += Math.max(0, input.nowMs - state.activeSpanStartedAt);
      state.activeSpanStartedAt = null;
    }
    return;
  }
  if (
    typeof input.fallbackDurationMs === "number" &&
    Number.isFinite(input.fallbackDurationMs) &&
    input.fallbackDurationMs > 0
  ) {
    state.completedExternalMs += input.fallbackDurationMs;
  }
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
