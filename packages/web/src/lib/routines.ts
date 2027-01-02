import { routineRunIn, type ApiRoutine, type ApiRoutineRunIn } from "@tinybots/protocol";

export function effectiveRoutineRunIn(
  routine: Pick<ApiRoutine, "runIn"> | { runIn?: ApiRoutineRunIn | null } | null | undefined,
): ApiRoutineRunIn {
  return routineRunIn(routine);
}

/**
 * Active bound origin-chat tasks match the server's archive guard definition:
 * `run_in = 'origin-chat'`, `session_id = this chat`, `cancelled_at IS NULL`,
 * `enabled = 1`, and `next_run_at IS NOT NULL`.
 */
export function isActiveBoundOriginRoutine(routine: ApiRoutine, sessionId?: string): boolean {
  if (effectiveRoutineRunIn(routine) !== "origin-chat") return false;
  if (sessionId !== undefined ? routine.sessionId !== sessionId : !routine.sessionId) return false;
  if (routine.cancelledAt != null) return false;
  return routine.enabled && routine.nextRunAt !== null;
}

export type ScheduledStatusLabel =
  | "Scheduled"
  | "Paused"
  | "Done"
  | "Missed"
  | "Cancelled"
  | "Inactive";

/**
 * Status label for an origin-chat task in detail views.
 * Only active bound tasks receive the "Scheduled" label.
 */
export function scheduledStatusLabel(routine: ApiRoutine): ScheduledStatusLabel {
  if (routine.cancelledAt != null) return "Cancelled";
  if (isActiveBoundOriginRoutine(routine)) return "Scheduled";
  if (routine.schedule?.kind === "once" && routine.missedAt != null && routine.nextRunAt === null) {
    return "Missed";
  }
  if (!routine.enabled) return "Paused";
  if (routine.schedule?.kind === "once" && routine.nextRunAt === null) {
    return "Done";
  }
  return "Inactive";
}

export function activeBoundRoutinesForSession(
  routines: readonly ApiRoutine[] | undefined,
  sessionId: string,
): ApiRoutine[] {
  if (!routines || routines.length === 0) return [];
  return routines.filter((routine) => isActiveBoundOriginRoutine(routine, sessionId));
}

export function ownChatRoutineSessionIds(
  routines: readonly ApiRoutine[] | undefined,
): Set<string> {
  return new Set(
    (routines ?? [])
      .filter((routine) => effectiveRoutineRunIn(routine) === "own-chat" && Boolean(routine.sessionId))
      .map((routine) => routine.sessionId!),
  );
}

export function scheduledOriginChatCounts(
  routines: readonly ApiRoutine[] | undefined,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const routine of routines ?? []) {
    if (!isActiveBoundOriginRoutine(routine) || !routine.sessionId) continue;
    counts.set(routine.sessionId, (counts.get(routine.sessionId) ?? 0) + 1);
  }
  return counts;
}
