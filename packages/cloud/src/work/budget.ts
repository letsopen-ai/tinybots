/**
 * Main-chat external tool step/time budget for bots with `workEnabled = true`.
 *
 * After 4 external tool rounds OR 20 seconds of external (computer/connector)
 * work in a single main-chat turn, the next external tool call is refused
 * pre-dispatch so the model delegates via `start_work` and chat stays responsive.
 *
 * Internal bot tools (`start_work`, `send_to_work`, `read_work`, `control_work`,
 * `request_secret`, `ask_owner_first`, memory, soul, routines, etc.) are never
 * routed through this tracker and are never blocked.
 */

export const DEFAULT_MAIN_CHAT_MAX_EXTERNAL_ROUNDS = 4;
export const DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS = 20_000;

export const MAIN_CHAT_EXTERNAL_BUDGET_ERROR =
  "This chat turn has used 4 tool rounds (or 20s) of external work. Use start_work to run the rest in a background Work thread so this chat stays responsive.";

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
}

export function createMainChatBudgetState(
  initialRounds: Iterable<string> = [],
): MainChatBudgetState {
  return {
    externalRounds: new Set(initialRounds),
    completedExternalMs: 0,
    inFlight: new Map(),
    activeSpanStartedAt: null,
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

/**
 * Pre-dispatch gate for one external (`computer` / `connector`) call on main chat.
 *
 * Returns `null` and admits the call (recording its round & starting its clock),
 * or returns `MAIN_CHAT_EXTERNAL_BUDGET_ERROR` without modifying admitted rounds
 * so nothing is dispatched.
 */
export function admitMainChatExternalCall(
  state: MainChatBudgetState,
  input: {
    callId: string;
    roundKey: string;
    nowMs: number;
    resuming?: boolean;
  },
  limits: MainChatBudgetLimits = {
    maxRounds: DEFAULT_MAIN_CHAT_MAX_EXTERNAL_ROUNDS,
    maxExternalMs: DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS,
  },
): string | null {
  const isSameRound = state.externalRounds.has(input.roundKey);
  if (!input.resuming) {
    const elapsedMs = currentExternalWorkMs(state, input.nowMs);
    if (elapsedMs >= limits.maxExternalMs) {
      return MAIN_CHAT_EXTERNAL_BUDGET_ERROR;
    }
    if (!isSameRound && state.externalRounds.size >= limits.maxRounds) {
      return MAIN_CHAT_EXTERNAL_BUDGET_ERROR;
    }
  }

  state.externalRounds.add(input.roundKey);
  if (!state.inFlight.has(input.callId)) {
    state.inFlight.set(input.callId, input.nowMs);
    if (state.activeSpanStartedAt === null) {
      state.activeSpanStartedAt = input.nowMs;
    }
  }
  return null;
}

/**
 * Marks an admitted external call finished (or parked on an owner wait) so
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
