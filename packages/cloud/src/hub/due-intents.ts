import type { SqlDatabase } from "./schema";

/**
 * Things the Hub will ask a bot to do later. A row says who, what and when, and
 * never holds text. The kind is generic; only the kinds listed here run, so a
 * row this version does not know can not set the alarm.
 */
export const DUE_INTENT_KINDS = [
  "work.question",
  "work.approval",
  "work.secret",
  "work.no_run",
  "memory.dream",
] as const;
export type DueIntentKind = (typeof DUE_INTENT_KINDS)[number];

/** Waits after the first, second and third failed try. After the fourth, park. */
export const DUE_INTENT_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
/** How long one try may take before another alarm may take it over. */
export const DUE_INTENT_LEASE_MS = 2 * 60_000;
export const DUE_INTENT_BATCH = 10;
const MAX_ATTEMPTS = DUE_INTENT_RETRY_MS.length + 1;

const KNOWN = `kind IN (${DUE_INTENT_KINDS.map((kind) => `'${kind}'`).join(", ")})`;
const READY_AT = "MAX(due_at, COALESCE(lease_until, 0))";

export interface DueIntentInput {
  kind: DueIntentKind;
  /** What it is about, for example a Work id. */
  subjectId: string;
  /** Changes when the reason starts again. The same value keeps tries and parking. */
  revision: string;
  dueAt: number;
}

export interface DueIntentClaim {
  kind: DueIntentKind;
  botId: string;
  subjectId: string;
  revision: string;
  leaseToken: string;
  attempts: number;
}

export class DueIntentStore {
  constructor(
    private readonly sql: SqlDatabase,
    private readonly tx: <T>(work: () => T) => T,
  ) {}

  /** Makes a bot's rows of these kinds match the list. Its other kinds stay. */
  replace(
    botId: string,
    kinds: readonly DueIntentKind[],
    intents: readonly DueIntentInput[],
    now: number,
  ): void {
    for (const kind of [...kinds, ...intents.map((intent) => intent.kind)]) {
      if (!DUE_INTENT_KINDS.includes(kind)) throw new Error("unknown due intent kind");
    }
    for (const intent of intents) {
      if (!kinds.includes(intent.kind)) throw new Error("due intent kind is not being replaced");
      if (!intent.subjectId || !intent.revision || !Number.isSafeInteger(intent.dueAt)) {
        throw new Error("due intent is not valid");
      }
    }
    const wanted = new Set(intents.map((intent) => `${intent.kind}\n${intent.subjectId}`));
    this.tx(() => {
      for (const kind of kinds) {
        const rows = this.sql
          .exec<{ subject_id: string }>(
            "SELECT subject_id FROM due_intents WHERE kind = ? AND bot_id = ?",
            kind,
            botId,
          )
          .toArray();
        for (const row of rows) {
          if (wanted.has(`${kind}\n${row.subject_id}`)) continue;
          this.sql.exec(
            "DELETE FROM due_intents WHERE kind = ? AND bot_id = ? AND subject_id = ?",
            kind,
            botId,
            row.subject_id,
          );
        }
      }
      for (const intent of intents) {
        this.sql.exec(
          `INSERT INTO due_intents (kind, bot_id, subject_id, revision, due_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (kind, bot_id, subject_id) DO UPDATE
             SET revision = excluded.revision, due_at = excluded.due_at,
                 created_at = excluded.created_at, attempts = 0,
                 lease_token = NULL, lease_until = NULL, parked_at = NULL
           WHERE revision <> excluded.revision`,
          intent.kind,
          botId,
          intent.subjectId,
          intent.revision,
          intent.dueAt,
          now,
        );
      }
    });
  }

  /** The earliest time a row needs the alarm, or null when none does. */
  nextDueAt(): number | null {
    return (
      this.sql
        .exec<{ at: number | null }>(
          `SELECT MIN(${READY_AT}) AS at FROM due_intents WHERE parked_at IS NULL AND ${KNOWN}`,
        )
        .toArray()[0]?.at ?? null
    );
  }

  /** Takes due rows for one try each. The try is counted before it starts. */
  claimDue(now: number): DueIntentClaim[] {
    return this.tx(() => {
      // The last try never reported back, so the Hub stopped during it.
      this.sql.exec(
        `UPDATE due_intents SET parked_at = ?, lease_token = NULL, lease_until = NULL
          WHERE parked_at IS NULL AND attempts >= ? AND ${READY_AT} <= ?`,
        now,
        MAX_ATTEMPTS,
        now,
      );
      return this.sql
        .exec<{ kind: string; bot_id: string; subject_id: string; revision: string; attempts: number }>(
          `SELECT kind, bot_id, subject_id, revision, attempts FROM due_intents
            WHERE parked_at IS NULL AND ${KNOWN} AND ${READY_AT} <= ?
            ORDER BY due_at, bot_id, subject_id LIMIT ?`,
          now,
          DUE_INTENT_BATCH,
        )
        .toArray()
        .map((row) => {
          const claim: DueIntentClaim = {
            kind: row.kind as DueIntentKind,
            botId: row.bot_id,
            subjectId: row.subject_id,
            revision: row.revision,
            leaseToken: crypto.randomUUID(),
            attempts: row.attempts + 1,
          };
          this.sql.exec(
            `UPDATE due_intents SET attempts = ?, lease_token = ?, lease_until = ?
              WHERE kind = ? AND bot_id = ? AND subject_id = ?`,
            claim.attempts,
            claim.leaseToken,
            now + DUE_INTENT_LEASE_MS,
            claim.kind,
            claim.botId,
            claim.subjectId,
          );
          return claim;
        });
    });
  }

  /** Removes a finished row, unless it was replaced or taken over meanwhile. */
  finish(claim: DueIntentClaim): void {
    this.sql.exec("DELETE FROM due_intents WHERE lease_token = ?", claim.leaseToken);
  }

  /** Plans the next try, or parks the row. A parked row never sets the alarm. */
  fail(claim: DueIntentClaim, now: number): void {
    const wait = DUE_INTENT_RETRY_MS[claim.attempts - 1];
    this.sql.exec(
      `UPDATE due_intents SET due_at = ?, parked_at = ?, lease_token = NULL, lease_until = NULL
        WHERE lease_token = ?`,
      now + (wait ?? 0),
      wait === undefined ? now : null,
      claim.leaseToken,
    );
  }
}
