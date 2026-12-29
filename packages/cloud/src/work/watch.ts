import type { WorkStallReason } from "@tinybots/protocol";
import type { DueIntentInput, DueIntentKind } from "../hub/due-intents";

/** How long a Work may wait in each state before the owner should hear of it. */
export const WORK_STALL_MS: Record<WorkStallReason, number> = {
  question: 60 * 60_000,
  approval: 60 * 60_000,
  secret: 60 * 60_000,
  no_run: 10 * 60_000,
};
const KIND = {
  question: "work.question",
  approval: "work.approval",
  secret: "work.secret",
  no_run: "work.no_run",
} as const satisfies Record<WorkStallReason, DueIntentKind>;
export const WORK_INTENT_KINDS: readonly DueIntentKind[] = Object.values(KIND);

interface WatchRow extends Record<string, SqlStorageValue> {
  work_id: string;
  reason: WorkStallReason;
  since: number;
  revision: string;
  signaled_at: number | null;
  dismissed_at: number | null;
}

/** Why Work `w` may be stuck right now, or NULL. */
const REASON = `CASE
  WHEN w.state = 'needs_you' AND w.needs IN ('question', 'approval', 'secret') THEN w.needs
  WHEN w.state = 'running' AND NOT EXISTS (
    SELECT 1 FROM bot_runs r
     WHERE r.work_id = w.id AND r.status IN ('running', 'paused', 'stopping')
  ) THEN 'no_run'
END`;

/**
 * Starts a watch when a Work gets into such a state, and ends it when the Work
 * leaves it. A Work that stays there keeps its first time. For one Work, or all.
 */
export function refreshWorkWatch(sql: SqlStorage, now: number, workId: string | null): void {
  sql.exec(
    `DELETE FROM bot_work_watch
      WHERE (?1 IS NULL OR work_id = ?1)
        AND reason IS NOT (SELECT ${REASON} FROM bot_work w WHERE w.id = bot_work_watch.work_id)`,
    workId,
  );
  sql.exec(
    `INSERT INTO bot_work_watch (work_id, reason, since, revision)
     SELECT id, reason, ?2, lower(hex(randomblob(16)))
       FROM (SELECT w.id AS id, ${REASON} AS reason FROM bot_work w
              WHERE (?1 IS NULL OR w.id = ?1) AND w.state IN ('needs_you', 'running'))
      WHERE reason IS NOT NULL AND id NOT IN (SELECT work_id FROM bot_work_watch)`,
    workId,
    now,
  );
}

/** What the Hub should wake this bot for. */
export function pendingWorkIntents(sql: SqlStorage): DueIntentInput[] {
  return sql
    .exec<WatchRow>("SELECT * FROM bot_work_watch WHERE signaled_at IS NULL ORDER BY work_id")
    .toArray()
    .map((row) => ({
      kind: KIND[row.reason],
      subjectId: row.work_id,
      revision: row.revision,
      dueAt: row.since + WORK_STALL_MS[row.reason],
    }));
}

/** Marks one watch as stalled. False when it ended, restarted or was marked before. */
export function markWorkStalled(
  sql: SqlStorage,
  now: number,
  workId: string,
  revision: string,
): boolean {
  refreshWorkWatch(sql, now, workId);
  return (
    sql
      .exec(
        `UPDATE bot_work_watch SET signaled_at = ?
          WHERE work_id = ? AND revision = ? AND signaled_at IS NULL RETURNING work_id`,
        now,
        workId,
        revision,
      )
      .toArray().length > 0
  );
}

function stalledRow(sql: SqlStorage, workId: string): WatchRow | undefined {
  return sql
    .exec<WatchRow>(
      "SELECT * FROM bot_work_watch WHERE work_id = ? AND signaled_at IS NOT NULL",
      workId,
    )
    .toArray()[0];
}

/** What to tell the owner. Null once they dismissed it. */
export function workStall(
  sql: SqlStorage,
  workId: string,
): { reason: WorkStallReason; since: number } | null {
  const row = stalledRow(sql, workId);
  return row && row.dismissed_at === null ? { reason: row.reason, since: row.since } : null;
}

/** Hides one stalled notice. False when it ended, is a different one, or was hidden before. */
export function dismissWorkStall(
  sql: SqlStorage,
  now: number,
  workId: string,
  since: number,
): boolean {
  return (
    sql
      .exec(
        `UPDATE bot_work_watch SET dismissed_at = ?
          WHERE work_id = ? AND since = ? AND signaled_at IS NOT NULL AND dismissed_at IS NULL
          RETURNING work_id`,
        now,
        workId,
        since,
      )
      .toArray().length > 0
  );
}

/** True when a Work says it is running but its run has been gone for a while. Also after Dismiss. */
export function workRunIsGone(sql: SqlStorage, now: number, workId: string): boolean {
  refreshWorkWatch(sql, now, workId);
  return stalledRow(sql, workId)?.reason === "no_run";
}
