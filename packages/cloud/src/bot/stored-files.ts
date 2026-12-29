import {
  SHARED_FILE_KINDS,
  type SharedFileKind,
  type SharedFileMetadata,
} from "@tinybots/protocol";

const VALID_KINDS = new Set<string>(SHARED_FILE_KINDS);

export interface StoredSharedFile {
  fileId: string;
  chatId: string;
  runId: string;
  messageId: string | null;
  machineId: string;
  name: string;
  mime: string;
  size: number;
  mtimeMs: number;
  kind: SharedFileKind;
  durationMs: number | null;
  createdAt: number;
}

export interface SaveSharedFileInput {
  chatId: string;
  runId: string;
  messageId?: string | null;
  machineId: string;
  metadata: SharedFileMetadata;
  createdAt?: number;
}

export function ensureFileSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS bot_files (
      file_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      message_id TEXT,
      machine_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      kind TEXT NOT NULL,
      duration_ms INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bot_files_chat
      ON bot_files (chat_id, created_at ASC);
  `);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Parses and strictly validates the cloud-safe metadata JSON returned by a
 * node's `share_file` tool. Drops any unexpected fields (never stores paths).
 */
export function parseSharedFileMetadata(rawText: string): SharedFileMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const fileId = obj.file_id;
  const name = obj.name;
  const mime = obj.mime;
  const size = obj.size;
  const mtimeMs = obj.mtime_ms;
  const kind = obj.kind;
  const durationMs = obj.duration_ms;

  if (typeof fileId !== "string" || fileId.length === 0 || fileId.length > 128) {
    return null;
  }
  if (typeof name !== "string" || name.length === 0 || name.length > 512) {
    return null;
  }
  if (typeof mime !== "string" || mime.length === 0 || mime.length > 256) {
    return null;
  }
  if (!isNonNegativeSafeInt(size) || !isNonNegativeSafeInt(mtimeMs)) {
    return null;
  }
  if (typeof kind !== "string" || !VALID_KINDS.has(kind)) {
    return null;
  }
  if (durationMs !== undefined && !isNonNegativeSafeInt(durationMs)) {
    return null;
  }

  return {
    file_id: fileId,
    name,
    mime,
    size,
    mtime_ms: mtimeMs,
    kind: kind as SharedFileKind,
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
  };
}

/**
 * Stores shared file metadata only (zero bytes, zero local paths).
 * Refuses to overwrite an existing `file_id` owned by a different machine.
 */
export function saveSharedFile(
  sql: SqlStorage,
  input: SaveSharedFileInput,
): StoredSharedFile | null {
  const existing = sql
    .exec<{ machine_id: string }>(
      "SELECT machine_id FROM bot_files WHERE file_id = ? LIMIT 1",
      input.metadata.file_id,
    )
    .toArray()[0];
  if (existing && existing.machine_id !== input.machineId) {
    return null;
  }
  const createdAt = input.createdAt ?? Date.now();
  const messageId = input.messageId ?? null;
  const durationMs = input.metadata.duration_ms ?? null;
  sql.exec(
    `INSERT OR REPLACE INTO bot_files
       (file_id, chat_id, run_id, message_id, machine_id, name, mime, size, mtime_ms, kind, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.metadata.file_id,
    input.chatId,
    input.runId,
    messageId,
    input.machineId,
    input.metadata.name,
    input.metadata.mime,
    input.metadata.size,
    input.metadata.mtime_ms,
    input.metadata.kind,
    durationMs,
    createdAt,
  );
  return {
    fileId: input.metadata.file_id,
    chatId: input.chatId,
    runId: input.runId,
    messageId,
    machineId: input.machineId,
    name: input.metadata.name,
    mime: input.metadata.mime,
    size: input.metadata.size,
    mtimeMs: input.metadata.mtime_ms,
    kind: input.metadata.kind,
    durationMs,
    createdAt,
  };
}

export function readSharedFile(sql: SqlStorage, fileId: string): StoredSharedFile | null {
  const row = sql
    .exec<{
      file_id: string;
      chat_id: string;
      run_id: string;
      message_id: string | null;
      machine_id: string;
      name: string;
      mime: string;
      size: number;
      mtime_ms: number;
      kind: string;
      duration_ms: number | null;
      created_at: number;
    }>("SELECT * FROM bot_files WHERE file_id = ? LIMIT 1", fileId)
    .toArray()[0];
  if (!row) return null;
  return {
    fileId: row.file_id,
    chatId: row.chat_id,
    runId: row.run_id,
    messageId: row.message_id,
    machineId: row.machine_id,
    name: row.name,
    mime: row.mime,
    size: row.size,
    mtimeMs: row.mtime_ms,
    kind: row.kind as SharedFileKind,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
  };
}

export function deleteSharedFilesForChat(sql: SqlStorage, chatId: string): void {
  sql.exec("DELETE FROM bot_files WHERE chat_id = ?", chatId);
}
