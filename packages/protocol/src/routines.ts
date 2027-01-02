/**
 * Shared routine API types. Worker-free so both the cloud Worker and web app
 * can import them from `@tinybots/protocol`.
 */

/** Local wall-clock schedule kinds. All times use 24-hour "HH:MM". */
export type ApiRoutineSchedule =
  | { kind: "once"; at: number }
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; days: number[]; time: string }
  | { kind: "monthly"; day: number; time: string }
  | { kind: "every"; minutes: number };

export const API_ROUTINE_OUTCOMES = [
  "finished",
  "failed",
  "skipped",
  "skipped_machine_offline",
] as const;
export type ApiRoutineOutcome = (typeof API_ROUTINE_OUTCOMES)[number];

export const API_ROUTINE_ACTIONS = [
  "created",
  "updated",
  "paused",
  "resumed",
  "deleted",
] as const;
export type ApiRoutineAction = (typeof API_ROUTINE_ACTIONS)[number];

export const API_ROUTINE_RUN_INS = ["own-chat", "origin-chat"] as const;
export type ApiRoutineRunIn = (typeof API_ROUTINE_RUN_INS)[number];

/** Default run mode for newly created routines when `runIn` is omitted. */
export const DEFAULT_ROUTINE_RUN_IN: ApiRoutineRunIn = "origin-chat";

/**
 * Normalizes `runIn` on stored or returned routines.
 *
 * Newly created routines default to {@link DEFAULT_ROUTINE_RUN_IN} (`"origin-chat"`),
 * while a missing `runIn` on an existing or legacy routine (for example from older
 * servers or caches) means `"own-chat"`.
 */
export function routineRunIn(
  routine: { runIn?: ApiRoutineRunIn | null } | null | undefined,
): ApiRoutineRunIn {
  return routine?.runIn === "origin-chat" ? "origin-chat" : "own-chat";
}

export interface ApiRoutine {
  id: string;
  botId: string;
  name: string;
  schedule: ApiRoutineSchedule | null;
  /** The schedule in plain words, e.g. "every weekday at 08:00". */
  scheduleText: string;
  /** The owner's IANA time zone stored with the routine. */
  timeZone: string;
  prompt: string;
  /** Where the task runs: in its own dedicated chat or in its bound existing chat. */
  runIn: ApiRoutineRunIn;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastOutcome: ApiRoutineOutcome | null;
  lastReason: string | null;
  sessionId: string | null;
  createdAt: number;
  /** Set while a one-time task is cancelled and can still be brought back. */
  cancelledAt?: number | null;
  /** Set when a one-time task never started; `lastReason` says why. */
  missedAt?: number | null;
}

export interface ApiCreateRoutineRequest {
  name: string;
  schedule: ApiRoutineSchedule;
  prompt: string;
  /** Owner IANA time zone; defaults to UTC. */
  timeZone?: string;
  /** Where the new routine runs; defaults to {@link DEFAULT_ROUTINE_RUN_IN} (`"origin-chat"`), which requires a valid `sessionId`. */
  runIn?: ApiRoutineRunIn;
  /** Target existing active regular chat ID when `runIn` is `"origin-chat"` (or omitted). Ignored when `runIn` is `"own-chat"`. */
  sessionId?: string | null;
}

export interface ApiUpdateRoutineRequest {
  name?: string;
  schedule?: ApiRoutineSchedule;
  prompt?: string;
  timeZone?: string;
  enabled?: boolean;
  /** Omit to preserve the routine's stored run mode. */
  runIn?: ApiRoutineRunIn;
  sessionId?: string | null;
}

export interface ApiRunRoutineResult {
  started: boolean;
  routine: ApiRoutine;
  runId?: string;
  sessionId?: string;
  /** The bot is busy. The routine starts by itself when there is a free place. */
  waiting?: boolean;
  reason?: string;
}
