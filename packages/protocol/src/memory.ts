/**
 * Shared memory API types. Worker-free so both the cloud Worker and web app
 * can import them from `@tinybots/protocol`.
 */

/** Longest memory, in characters. */
export const MAX_MEMORY_CHARS = 1_000;
/** Memories one bot can have, and memories all bots can share. */
export const MAX_MEMORIES_PER_SCOPE = 1_000;
/** What the owner reads when their own text only looks random. They can save it anyway. */
export const MEMORY_RANDOM_TEXT_MESSAGE =
  "Part of this looks like a random code, such as a key. Memories go into prompts, so save it only if it is not a secret.";

export const API_MEMORY_SCOPES = ["bot", "global"] as const;
export type ApiMemoryScope = (typeof API_MEMORY_SCOPES)[number];

export const API_MEMORY_KINDS = ["preference", "fact", "convention"] as const;
export type ApiMemoryKind = (typeof API_MEMORY_KINDS)[number];

export const API_MEMORY_ACTIONS = [
  "saved",
  "replaced",
  "forgotten",
  "restored",
] as const;
export type ApiMemoryAction = (typeof API_MEMORY_ACTIONS)[number];

export interface ApiMemory {
  id: string;
  botId: string | null;
  scope: ApiMemoryScope;
  kind: ApiMemoryKind;
  text: string;
  /** The chat it was learned in, when known. */
  sourceSessionId: string | null;
  /** The run that saved it, when known. */
  sourceRunId?: string | null;
  /** Who wrote it. Null for older notes where that was never recorded. */
  author?: "bot" | "owner" | null;
  /** The bot that saved it, when `author` is "bot". */
  authorBotId?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A trusted memory change receipt, stored in the bot event stream and history. */
export interface ApiMemoryReceipt {
  sessionId: string;
  runId: string;
  messageId?: string;
  action: ApiMemoryAction;
  memory: ApiMemory;
  replaced?: ApiMemory;
  at?: number;
}

/** Where the owner said something: a range in one of their messages. */
export interface ApiMemoryEvidence {
  sessionId: string;
  messageId: string;
  start: number;
  end: number;
  /** Their words, when one batch is read. Null once the message is gone. */
  quote?: string | null;
}

export interface ApiMemoryBatchChange {
  action: "added" | "updated" | "removed";
  /** The memory now. Null when it was removed, or its text is gone. */
  memory: ApiMemory | null;
  /** The memory before. Null when it was added, or its text is gone. */
  previous: ApiMemory | null;
  evidence: ApiMemoryEvidence[];
  /** False once the memory changed again, or after Undo. Undo leaves it alone then. */
  current: boolean;
}

/** Changes a bot made to its own memory while the owner was away. */
export interface ApiMemoryBatch {
  id: string;
  botId: string;
  /** The model that suggested the changes. */
  modelId: string;
  /** How many owner messages it read. */
  messageCount: number;
  createdAt: number;
  undoneAt: number | null;
  changes: ApiMemoryBatchChange[];
}

/** What a batch did, in a few words. Holds no memory text. */
export function memoryBatchText(changes: readonly Pick<ApiMemoryBatchChange, "action">[]): string {
  return (["added", "updated", "removed"] as const)
    .map((action) => [changes.filter((change) => change.action === action).length, action] as const)
    .filter(([count]) => count > 0)
    .map(([count, action]) => `${count} ${action}`)
    .join(", ");
}

/** How long the old text is kept, and so how long Undo works. */
export const MEMORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** One batch that read a chat, for the line in that chat. */
export interface ApiMemoryBatchReceipt {
  batchId: string;
  /** From `memoryBatchText`. */
  text: string;
  undone: boolean;
  at: number;
}

/** How many of the memories one run could see. Sent only when some were left out. */
export interface ApiMemoryUse {
  runId: string;
  used: number;
  total: number;
}

/** Why a background memory change was left out, in the order they are shown. */
export const API_DREAM_REFUSALS = [
  "quote",
  "date",
  "secret",
  "too_long",
  "protected",
  "policy",
  "forgotten",
  "duplicate",
  "full",
  "too_many",
  "format",
] as const;
export type ApiDreamRefusal = (typeof API_DREAM_REFUSALS)[number];
export type ApiDreamRefusals = Partial<Record<ApiDreamRefusal, number>>;

export type ApiDreamFailure =
  | "daily_limit"
  | "model_not_ready"
  | "model_failed"
  | "memory_changed"
  | "other";

/** How the last background memory update went. Holds counts and times, never text. */
export interface ApiDreamStatus {
  /** Set when the last one failed. The next good one clears it. */
  failure: {
    at: number;
    reason: ApiDreamFailure;
    /** When it tries again. Null when it waits for a new message. */
    nextAt: number | null;
  } | null;
  /** Changes the last good one left out. Null when it left out none. */
  refused: { at: number; reasons: ApiDreamRefusals } | null;
}

export interface ApiMemoryBatchUndo {
  batch: ApiMemoryBatch;
  /** Changes left alone because the memory was changed again later. */
  kept: number;
}

export interface ApiCreateMemoryRequest {
  text: string;
  kind: ApiMemoryKind;
  scope: ApiMemoryScope;
  /** The owner read that the text looks random and saves it anyway. */
  saveAnyway?: boolean;
}

export interface ApiUpdateMemoryRequest {
  text: string;
  /** See `ApiCreateMemoryRequest`. */
  saveAnyway?: boolean;
}
