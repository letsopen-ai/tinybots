/**
 * Additive, idempotent SQLite schema for the BotDO Work runtime.
 */

export function ensureWorkSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS bot_work (
      id                TEXT PRIMARY KEY,
      title             TEXT NOT NULL,
      brief             TEXT NOT NULL,
      source            TEXT NOT NULL,
      origin_session_id TEXT,
      origin_run_id     TEXT,
      origin_call_id    TEXT,
      origin_message_id TEXT,
      routine_id        TEXT,
      occurrence_key    TEXT UNIQUE,
      thread_session_id TEXT NOT NULL,
      state             TEXT NOT NULL,
      needs             TEXT,
      when_done         TEXT NOT NULL DEFAULT 'continue',
      executor          TEXT NOT NULL DEFAULT 'auto',
      executor_locked   INTEGER NOT NULL DEFAULT 0,
      target_machine_id TEXT,
      target_machine_pinned INTEGER NOT NULL DEFAULT 0,
      target_cwd        TEXT,
      current_run_id    TEXT,
      result_summary    TEXT,
      result_message_id TEXT,
      tool_rounds       INTEGER NOT NULL DEFAULT 0,
      chain_depth       INTEGER NOT NULL DEFAULT 0,
      reported_at       INTEGER,
      created_at        INTEGER NOT NULL,
      started_at        INTEGER,
      finished_at       INTEGER,
      routine_scheduled_for INTEGER,
      routine_timezone      TEXT,
      routine_prompt_author TEXT,
      switched_from         TEXT,
      UNIQUE (origin_run_id, origin_call_id)
    );
    CREATE INDEX IF NOT EXISTS idx_bot_work_state_created
      ON bot_work (state, created_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_bot_work_thread
      ON bot_work (thread_session_id);
    CREATE INDEX IF NOT EXISTS idx_bot_work_origin
      ON bot_work (origin_session_id);
    CREATE INDEX IF NOT EXISTS idx_bot_work_routine_state
      ON bot_work (routine_id, state, created_at DESC);

    CREATE TABLE IF NOT EXISTS bot_work_messages (
      id               TEXT PRIMARY KEY,
      work_id          TEXT NOT NULL,
      author           TEXT NOT NULL,
      text             TEXT NOT NULL,
      owner_message_id TEXT,
      mode             TEXT NOT NULL,
      status           TEXT NOT NULL,
      submitted_run_id TEXT,
      created_at       INTEGER NOT NULL,
      delivered_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_bot_work_messages_work
      ON bot_work_messages (work_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS bot_work_jobs (
      call_id     TEXT PRIMARY KEY,
      work_id     TEXT NOT NULL,
      run_id      TEXT NOT NULL,
      agent_id    TEXT NOT NULL,
      machine_id  TEXT NOT NULL,
      cwd         TEXT NOT NULL,
      state       TEXT NOT NULL,
      used_tokens INTEGER,
      started_at  INTEGER NOT NULL,
      ended_at    INTEGER,
      task        TEXT,
      final_answer TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bot_work_jobs_work
      ON bot_work_jobs (work_id, started_at ASC);

    CREATE TABLE IF NOT EXISTS bot_work_handoffs (
      call_id    TEXT PRIMARY KEY,
      work_id    TEXT NOT NULL,
      background TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bot_work_handoffs_work
      ON bot_work_handoffs (work_id);

    CREATE TABLE IF NOT EXISTS bot_work_watch (
      work_id     TEXT PRIMARY KEY,
      reason      TEXT NOT NULL,
      since       INTEGER NOT NULL,
      revision    TEXT NOT NULL,
      signaled_at INTEGER,
      dismissed_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS bot_work_notes (
      work_id           TEXT PRIMARY KEY,
      origin_session_id TEXT NOT NULL,
      title             TEXT NOT NULL,
      state             TEXT NOT NULL,
      summary           TEXT NOT NULL,
      chain_depth       INTEGER NOT NULL DEFAULT 0,
      needs_wake        INTEGER NOT NULL DEFAULT 0,
      created_at        INTEGER NOT NULL,
      delivered_at      INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_bot_work_notes_origin
      ON bot_work_notes (origin_session_id, delivered_at, created_at ASC);
  `);

  for (const statement of [
    "ALTER TABLE bot_runs ADD COLUMN work_id TEXT",
    "ALTER TABLE bot_runs ADD COLUMN chain_depth INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE bot_runs ADD COLUMN pending_question TEXT",
    "ALTER TABLE bot_work ADD COLUMN tool_rounds INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE bot_work ADD COLUMN routine_scheduled_for INTEGER",
    "ALTER TABLE bot_work ADD COLUMN routine_timezone TEXT",
    "ALTER TABLE bot_work ADD COLUMN routine_prompt_author TEXT",
    "ALTER TABLE bot_work ADD COLUMN switched_from TEXT",
    "ALTER TABLE bot_work ADD COLUMN target_machine_pinned INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE bot_work_messages ADD COLUMN submitted_run_id TEXT",
    "ALTER TABLE bot_work_jobs ADD COLUMN task TEXT",
    "ALTER TABLE bot_work_jobs ADD COLUMN final_answer TEXT",
    "ALTER TABLE bot_work_watch ADD COLUMN dismissed_at INTEGER",
  ]) {
    try {
      sql.exec(statement);
    } catch {
      // Column already exists.
    }
  }
  // After the ALTERs above: an older bot_runs table gets work_id only there.
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_bot_runs_work ON bot_runs (work_id) WHERE work_id IS NOT NULL",
  );
}
