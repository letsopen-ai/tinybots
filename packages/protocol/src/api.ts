/**
 * Shared HTTP and WebSocket API types for the tinybots cloud Worker.
 *
 * This module is deliberately Worker-free: the web app and Worker both import
 * it, so it contains only serializable types and small constants.
 */

import type { ApiLearnedSoul, ApiWorkItem, ApiWorkWaiting } from "./deck";
import type { ReplyBlock } from "./reply";
import type { FormValues } from "./ui/form";
import type { ApiApproval } from "./connectors";
import type { ApiSecretRequest, ApiSecretResolution } from "./secrets";
import type { ApiMemoryBatchReceipt, ApiMemoryReceipt, ApiMemoryUse } from "./memory";
import type { ApiModelConnectionsCapabilities } from "./model-catalog";
import type { ApiRoutine, ApiRoutineAction } from "./routines";
import type { ApiMachine, ApiScreenLeaseHolder } from "./machines";
import type { ApiWorkV2, SessionKind } from "./work";
import type { CallEventPayload } from "./frames";

export const API_THEME_COLORS = ["mint-deep", "apricot", "citron", "honey", "blossom"] as const;
export type ApiThemeColor = (typeof API_THEME_COLORS)[number];

/**
 * Optional avatar override. "auto" follows the theme colour; "obsidian"
 * selects the Obsidian Black plush while the accent uses the bot's theme
 * colour. The theme colour enum stays unchanged so existing bots and
 * databases remain valid.
 */
export const API_BOT_AVATARS = ["auto", "obsidian"] as const;
export type ApiBotAvatar = (typeof API_BOT_AVATARS)[number];

/**
 * Whether a bot may use paired computers. "auto" preserves the existing
 * behaviour (the bot chooses, or follows pinnedMachineId); "none" is an
 * explicit saved "No computer" choice, distinct from an unset pinnedMachineId.
 */
export const API_COMPUTER_MODES = ["auto", "none"] as const;
export type ApiComputerMode = (typeof API_COMPUTER_MODES)[number];

export const API_CONNECTION_KINDS = [
  "ai_gateway",
  "chatgpt_legacy",
  "custom_openai",
  "opencode_go",
  "openrouter",
] as const;
export type ApiConnectionKind = (typeof API_CONNECTION_KINDS)[number];

export const API_CONNECTION_STATUSES = [
  "not_configured",
  "ready",
  "connected",
  "expired",
  "disconnected",
  "key_missing",
  "key_stored",
  "unreachable",
  "key_rejected",
] as const;
export type ApiConnectionStatus = (typeof API_CONNECTION_STATUSES)[number];

/**
 * Why a turn did not start. The draft is always kept by the client.
 * `bot_busy` means this chat has an active run; `too_many_runs` means a Work
 * could not be admitted because the bot already has the maximum active Works.
 */
export type ApiBlockedReason =
  | "no_connection"
  | "gateway_missing"
  | "gateway_unreachable"
  | "gateway_rejected"
  | "chatgpt_missing"
  | "chatgpt_expired"
  | "custom_missing_settings"
  | "custom_missing_key"
  | "opencode_go_missing_key"
  | "openrouter_missing_key"
  | "endpoint_unreachable"
  | "key_rejected"
  | "bot_busy"
  | "too_many_runs"
  | "daily_limit"
  | "invalid_request";

/**
 * Structured blocked result. `nothingRan` is always true: no run, memory write
 * or tool dispatch happens for a blocked turn.
 */
export interface ApiBlocked {
  reason: ApiBlockedReason;
  message: string;
  recovery: string;
  nothingRan: true;
  /** Present for `bot_busy`: the run currently occupying this chat. */
  activeRun?: ApiRun;
}

export const OUTLAW_MODE_TEXT = "Outlaw";
export const OUTLAW_MODE_LABEL = "Outlaw mode on — this bot can act without asking";

export interface ApiBot {
  id: string;
  name: string;
  themeColor: ApiThemeColor;
  avatar?: ApiBotAvatar;
  /** A short personality label shown with the bot. */
  personality: string;
  /** Free-form instructions (a SOUL.md): who this bot is, how it works, what it never does. */
  soul: string;
  /** Goes up with every change of `soul`. Absent from an older Worker. */
  soulVersion?: number;
  /** Titles of soul sections the bot may not change ("" is the text before the first heading). */
  soulLocks?: string[];
  modelConnectionId: string | null;
  modelId: string | null;
  autoMemory: boolean;
  /** "none" disables paired-computer tools; "auto" keeps the existing choice. */
  computerMode: ApiComputerMode;
  pinnedMachineId: string | null;
  /** Per-run token ceiling; absent/null means no ceiling. */
  runTokenLimit?: number | null;
  /** Per-run cost ceiling in USD; absent/null means no ceiling. */
  runMoneyLimitUsd?: number | null;
  /** @deprecated Has no effect. Still accepted and returned for older apps. */
  routineCaps?: boolean;
  /** Owner-only Outlaw mode: auto-allows sensitive step and connector approvals without asking. Default false. */
  outlawMode?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Only on a single-bot response: every active run, one per running chat. */
  activeRuns?: ApiRun[];
  /** Legacy single-run summary of `activeRuns` (the newest active run). */
  activeRun?: ApiRun | null;
}

export interface ApiSession {
  id: string;
  botId: string;
  title: string;
  /** Session kind: normal sidebar chat or hidden Work thread. Absent on older Workers. */
  kind?: SessionKind;
  /** When archived, ms since epoch; null when active. Always returned by current Workers; optional for older Workers/clients. */
  archivedAt?: number | null;
  lastOpenedAt: number;
  createdAt: number;
  updatedAt: number;
}

/** A presentational json-render document, validated by the Bot DO. */
export interface ApiInteractive {
  id: string;
  spec: unknown;
}

/** Tool-call usage for one run. Shown live in ActivityPanel and under replies. */
export interface ApiToolUse {
  used: number;
  /** Main-chat tool-call budget when capped; omitted/null when uncapped. */
  limit?: number | null;
}

/**
 * Per-reply accounting for the run that wrote an assistant message. Tokens are
 * what the model provider reported to tinybots' model gateway for the run's own
 * model calls; local agent CLIs run under the owner's CLI login and are not
 * included. The server measures time itself. Additive: older Workers and old
 * runs omit `usage`, and either figure may be absent on its own.
 */
export interface ApiMessageUsage {
  /** Input tokens reported for the run, excluding cached reads. */
  inputTokens?: number;
  /** Output tokens reported for the run. */
  outputTokens?: number;
  /** Input tokens served from the provider's prompt cache. */
  cachedTokens?: number;
  /** inputTokens + outputTokens + cachedTokens. */
  totalTokens?: number;
  /**
   * Wall-clock time from when the run started to when it finished, in ms.
   * Includes time paused or spent waiting on the owner (for example an
   * approval) or on a busy computer; this is what the owner waited.
   */
  durationMs?: number;
  /**
   * Time the run was actively working, in ms: wall clock minus paused time and
   * wait on the owner or a busy computer. Absent when the run did not record it.
   */
  activeMs?: number;
}

function tokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/**
 * Total tokens reported for one reply: the sum of input, output and cached
 * tokens, or the explicit total when it is larger. 0 when nothing was reported.
 */
export function messageUsageTotalTokens(usage: ApiMessageUsage | undefined): number {
  if (!usage) return 0;
  const sum = tokenCount(usage.inputTokens) + tokenCount(usage.outputTokens) + tokenCount(usage.cachedTokens);
  return Math.max(tokenCount(usage.totalTokens), sum);
}

/** A short, trusted record of how a run ended. */
export interface ApiMessageOutcome {
  /**
   * `interrupted`: the owner stopped or replaced the run. No retry is offered.
   * `stopped`: the run stopped without an answer on its own or by system
   * cleanup; it may still be retried. Older servers never send `interrupted`.
   */
  status: "failed" | "stopped" | "interrupted" | "notice";
  text: string;
  /** Set when known: `"user"` when the owner interrupted the run. */
  by?: "user";
  action?: { label: "继续"; message: "继续" };
}

/** A stored image the bot chose to show in its reply. No image bytes here. */
export interface ApiImage {
  id: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  width: number;
  height: number;
  /** Optional short caption written by the bot. */
  caption?: string;
  source: "computer" | "connector";
  /** Computer name or connector name, used for alt text. */
  sourceLabel: string;
  createdAt: number;
  /** Deleted to make room for newer images. Its bytes can not be read any more. */
  removed?: true;
}

/** Owner uploads: raster images and videos are validated by bytes; other files by type/name. */
export const OWNER_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type OwnerImageMimeType = (typeof OWNER_IMAGE_MIME_TYPES)[number];
export const OWNER_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-m4v",
  "video/3gpp",
] as const;
export type OwnerVideoMimeType = (typeof OWNER_VIDEO_MIME_TYPES)[number];
export type ApiAttachmentKind = "image" | "file" | "video";

/**
 * Metadata of an owner attachment. Bytes are stored by the bot's Durable
 * Object and fetched from its authenticated download route; never embed them
 * in protocol messages or history.
 */
export interface ApiAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: ApiAttachmentKind;
  width?: number;
  height?: number;
  createdAt: number;
}

/**
 * Upload limits for owner attachments. Each attachment is stored as one Durable
 * Object SQLite row, whose maximum size is 8 MB, so keep the 6 MiB byte cap
 * comfortably below that including base64/JSON and row overhead.
 */
export const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 6;
export const MAX_ATTACHMENTS_TOTAL_BYTES = 24 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_BOT_BYTES = 500 * 1024 * 1024;
export const MAX_ATTACHMENT_NAME_CHARS = 200;

/** Body for POST /api/bots/:botId/attachments. `data` is base64 or a data URL. */
export interface ApiAttachmentUploadRequest {
  sessionId?: string;
  name: string;
  mimeType: string;
  kind: ApiAttachmentKind;
  data: string;
}

export interface ApiAttachmentUploadResponse {
  attachment: ApiAttachment;
}

export type AttachmentIdsResult =
  | { ok: true; ids: string[] }
  | { ok: false; error: string };

/** Validate the optional attachmentIds field of a send request. */
export function attachmentIdsFromInput(value: unknown): AttachmentIdsResult {
  if (value === undefined || value === null) return { ok: true, ids: [] };
  if (!Array.isArray(value)) return { ok: false, error: "attachmentIds must be an array." };
  if (value.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      error: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message.`,
    };
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0 || entry.length > 128) {
      return { ok: false, error: "Each attachment id must be a non-empty string." };
    }
    if (seen.has(entry)) return { ok: false, error: "Duplicate attachment id." };
    seen.add(entry);
    ids.push(entry);
  }
  return { ok: true, ids };
}

export type ReuseAttachmentMessageIdResult =
  | { ok: true; id?: string }
  | { ok: false; error: string };

/** Validate the optional reuseAttachmentMessageId field of a send request. */
export function reuseAttachmentMessageIdFromInput(
  value: unknown,
): ReuseAttachmentMessageIdResult {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 128) {
    return { ok: false, error: "reuseAttachmentMessageId must be a non-empty string." };
  }
  return { ok: true, id: value };
}

export interface ApiReplyFallback {
  /** Raw inner text of the model's ```spec block so the user can inspect it. */
  raw: string;
  /** Fixed validation reason, safe to show or log. */
  reason?: string;
}

export interface ApiFormRef {
  messageId: string;
  blockId: string;
  elementId: string;
  submissionId: string;
  values: FormValues;
}

export interface ApiMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  text: string;
  /**
   * Ordered prose and cards of a reply that has cards. `text` then holds their
   * plain-text projection.
   */
  blocks?: ReplyBlock[];
  /** Set on a user message sent from a bot reply: a tapped button or a form. */
  via?: "button" | "form";
  /** Set with `via: "form"`: which form this answers, and with what. */
  formRef?: ApiFormRef;
  /** Older messages only: the single validated card. Never an authority control. */
  rich?: unknown;
  /** Older messages only: a ```spec block that could not be rendered. */
  richFallback?: ApiReplyFallback;
  /** Images this reply showed with show_image. Metadata only, never bytes. */
  images?: ApiImage[];
  /** Files, images or videos the owner attached to this user message. Metadata only, never bytes. */
  attachments?: ApiAttachment[];
  /** Set on the user message when its run failed or was stopped. */
  outcome?: ApiMessageOutcome;
  /** Trusted tool-call count for an assistant reply. */
  toolUse?: ApiToolUse;
  /**
   * Tokens and elapsed time of the run that wrote this assistant reply.
   * Absent on older Workers, on user messages and on runs with nothing reported.
   */
  usage?: ApiMessageUsage;
  runId?: string;
  createdAt: number;
}

export type ApiRunStatus = "running" | "paused" | "stopping";

export interface ApiRun {
  id: string;
  botId: string;
  /** How this run started. Present on runs created after routines shipped. */
  origin?: "chat" | "routine";
  sessionId: string;
  sessionTitle: string;
  /** The session that started the task. */
  sourceSessionId: string;
  sourceSessionTitle: string;
  status: ApiRunStatus;
  startedAt: number;
  updatedAt: number;
  /** Text streamed so far for an active run, included with history. */
  streamText?: string;
  /** Raw ```spec block streamed so far for an active run, included with history. */
  streamSpec?: { text: string; done: boolean };
  /** True while the model request is backing off between retries. */
  retrying?: boolean;
  /** Paired computer id last actively used by this run, if any. */
  activeMachineId?: string;
  /** Display name of the paired computer last actively used by this run. */
  activeMachineName?: string;
  /** Active time already banked, in ms; see `ApiWorkItem`. Absent on an older Worker. */
  activeMs?: number;
  /** Server time the clock last started, or null while it is stopped. */
  clockStartedAt?: number | null;
  /** Short, fixed wording for the current step. Never tool arguments. */
  action?: string | null;
  /** What this run is currently waiting on, when known. Absent on an older Worker. */
  waitingOn?: ApiWorkWaiting | null;
  /** Running tool-call count for this turn (and budget limit when capped). */
  toolUse?: ApiToolUse;
}

export interface ApiQueuedMessage {
  id: string;
  sessionId: string;
  text: string;
  attachments?: ApiAttachment[];
  createdAt: number;
}

export type ApiSendMode = "queue" | "interrupt";

/** One soul change made in a chat. The texts themselves are in the soul's history. */
export interface ApiSoulReceipt {
  /** The `ApiLearnedSoul` id, for Undo. */
  changeId: string;
  /** The owner's message that led to it. */
  messageId?: string;
  /** Short description of the change. */
  text: string;
  /** The soul version this change made; Undo is possible while it is the current one. */
  soulVersion: number;
  undone: boolean;
  /** See `ApiLearnedSoul.policy`. */
  policy?: true;
  at: number;
}

export interface ApiHistory {
  session: ApiSession;
  messages: ApiMessage[];
  activeRun: ApiRun | null;
  /** Highest event sequence stored for this bot; reconnect with `?after=`. */
  lastSeq: number;
  /**
   * Same persistent high watermark as `lastSeq`: every event with seq <=
   * snapshotSeq is already reflected in `messages`/`activeRun`. Optional for
   * older servers.
   */
  snapshotSeq?: number;
  /** Trusted memory change receipts for this session, surviving reloads. */
  memoryReceipts: ApiMemoryReceipt[];
  /** Changes the bot made to its own soul in this chat, oldest first. */
  soulReceipts?: ApiSoulReceipt[];
  /** Batches of memory changes that came from this chat, oldest first. */
  memoryBatches?: ApiMemoryBatchReceipt[];
  /** Runs in this chat that could not see all memories, oldest first. */
  memoryUses?: ApiMemoryUse[];
  /** Trusted connector approvals for this session, surviving reloads. */
  approvals?: ApiApproval[];
  /** Trusted secret requests for this session, surviving reloads. */
  secretRequests?: ApiSecretRequest[];
  /** True when the Hub could not read one of the pending lists; approvals/secretRequests may be incomplete. */
  pendingPartial?: boolean;
  /** Messages queued behind an active run in this session, in FIFO order. */
  queuedMessages?: ApiQueuedMessage[];
  /**
   * Windowed reads only (P1-3): true when messages older than `messages[0]`
   * still exist on the server. Absent on the legacy full-history response,
   * which remains the shape for requests without `limit`/`before`/`after`.
   */
  hasOlder?: boolean;
  /**
   * Windowed reads only: true when messages newer than `messages[last]` exist
   * on the server. A forward `after` read returns `hasNewer: true` while more
   * new messages remain to be paged.
   */
  hasNewer?: boolean;
  /** Windowed reads only: opaque keyset cursor of `messages[0]`, or null when empty. Pass as `before=` for the previous page. */
  oldestCursor?: string | null;
  /** Windowed reads only: opaque keyset cursor of `messages[last]`, or null when empty. */
  newestCursor?: string | null;
  /**
   * Windowed reads only (P1-3): `"latest"` when this window reaches the newest
   * messages at `snapshotSeq` (so events with seq <= snapshotSeq are reflected);
   * `"older"` for a historical `before` page (or non-terminal `after` slice)
   * that only covers `[oldestCursor, newestCursor]` and must NOT advance
   * session applied-through / cache `coveredSeq`. Absent on legacy responses
   * and older servers.
   */
  coverage?: "latest" | "older";
}

/** Default page size for a windowed history read (`GET .../messages?limit=`). */
export const HISTORY_PAGE_DEFAULT = 50;
/** Largest page a windowed history read returns; larger limits are clamped to it. */
export const HISTORY_PAGE_MAX = 100;

/**
 * Keyset cursor of a stored chat message. Messages are ordered by
 * `(createdAt, id)` ascending: `createdAt` is server time and ids break ties
 * inside one millisecond. Clients treat the string as opaque.
 */
export function encodeHistoryCursor(createdAt: number, id: string): string {
  return `${Math.floor(createdAt)}:${encodeURIComponent(id)}`;
}

/** Parse a cursor produced by `encodeHistoryCursor`; null when malformed. */
export function decodeHistoryCursor(
  cursor: string,
): { createdAt: number; id: string } | null {
  if (typeof cursor !== "string" || cursor.length > 512) return null;
  const separator = cursor.indexOf(":");
  if (separator <= 0 || separator > 16) return null;
  const rawTime = cursor.slice(0, separator);
  if (!/^\d+$/.test(rawTime)) return null;
  const createdAt = Number(rawTime);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) return null;
  let id: string;
  try {
    id = decodeURIComponent(cursor.slice(separator + 1));
  } catch {
    return null;
  }
  if (!id || id.length > 256) return null;
  return { createdAt, id };
}

/** Order two message keys the way history windows are ordered. */
export function compareHistoryKeys(
  a: { createdAt: number; id: string },
  b: { createdAt: number; id: string },
): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export interface ApiSendAccepted {
  accepted: true;
  queued?: false;
  message: ApiMessage;
  run: ApiRun;
}

export interface ApiSendQueued {
  accepted: true;
  queued: true;
  queuedMessage: ApiQueuedMessage;
}

export interface ApiSendRefused {
  accepted: false;
  blocked: ApiBlocked;
  /** Echoed so the client can keep the composer text. */
  draft: string;
}

export type ApiSendResult = ApiSendAccepted | ApiSendRefused;
export type ApiSendMessageResult = ApiSendAccepted | ApiSendQueued | ApiSendRefused;

/** Accepted when every queued message is dispatched together as one new run. */
export interface ApiInterruptQueueAccepted {
  accepted: true;
  queued?: false;
  /** The queued messages, in FIFO order, now stored as owner messages under `run`. */
  messages: ApiMessage[];
  run: ApiRun;
}

export type ApiInterruptQueueResult = ApiInterruptQueueAccepted | ApiSendRefused;

export interface ApiConnection {
  id: string;
  kind: ApiConnectionKind;
  label: string;
  status: ApiConnectionStatus;
  /** Never contains a token or API key. */
  config: {
    gatewayId?: string;
    modelId?: string;
    baseUrl?: string;
    accountId?: string;
    expiresAt?: number;
    /** Set by the owner; used instead of what tinybots knows about the model. */
    contextWindow?: number;
    /** Longest reply in tokens, set by the owner. */
    maxTokens?: number;
    /** The custom endpoint's key is stored in the Hub, not in CUSTOM_API_KEY. */
    keySource?: "hub";
  };
  hasSecret: boolean;
  updatedAt: number;
}

/** Bounds for a connection's own context and reply size, in tokens. */
export const MODEL_WINDOW_LIMITS = {
  contextWindow: { min: 8_000, max: 10_000_000 },
  maxTokens: { min: 256, max: 1_000_000 },
} as const;

/** `PUT /api/model/connections/:id/window`. Null goes back to the known size. */
export interface ApiModelWindowRequest {
  contextWindow: number | null;
  maxTokens: number | null;
}

/** Null when the sizes can be saved, else what to change. */
export function modelWindowProblem(input: ApiModelWindowRequest): string | null {
  for (const [key, label] of [
    ["contextWindow", "Context"],
    ["maxTokens", "Longest reply"],
  ] as const) {
    const value = input[key];
    const { min, max } = MODEL_WINDOW_LIMITS[key];
    if (value !== null && (!Number.isInteger(value) || value < min || value > max)) {
      return `${label} must be a whole number from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")} tokens.`;
    }
  }
  if (
    input.contextWindow !== null &&
    input.maxTokens !== null &&
    input.maxTokens >= input.contextWindow
  ) {
    return "The longest reply must be smaller than the context.";
  }
  return null;
}

/**
 * `GET /api/model/connections` response. Capabilities tell the web app which
 * connection kinds the Worker can actually use; no credential is included.
 */
export interface ApiModelConnectionsResponse {
  connections: ApiConnection[];
  capabilities: ApiModelConnectionsCapabilities;
}

export interface ApiBotModel {
  botId: string;
  connectionId: string | null;
  modelId: string | null;
  connection: ApiConnection | null;
}

export type ApiChatGptDeviceLoginStatus =
  | "pending"
  | "connected"
  | "expired"
  | "failed"
  | "not_started";

/**
 * Device-code sign-in state for the ChatGPT connection. Never includes the
 * provider's device code, tokens, or other secrets.
 */
export interface ApiChatGptDeviceLogin {
  status: ApiChatGptDeviceLoginStatus;
  userCode?: string;
  verificationUri?: string;
  expiresAt?: number;
  intervalSeconds?: number;
  message?: string;
  connection?: ApiConnection;
}

/** One visible Codex model offered for the ChatGPT connection. */
export interface ApiCodexModel {
  id: string;
  displayName: string;
  description: string;
  priority: number;
  defaultReasoningLevel?: string;
}

/**
 * Model picker catalog for the ChatGPT connection. It always comes from the
 * live provider; nothing here contains a token or account credential.
 */
export interface ApiCodexModelCatalog {
  models: ApiCodexModel[];
  defaultModelId: string;
  source: "live";
  status: "ok";
  refreshed?: boolean;
}

/**
 * App-level events on the single `/api/events` stream. They carry no bot id
 * or per-bot sequence: the Hub is authoritative for these and sends the
 * current state once on every connect.
 */
export const API_APP_EVENT_TYPES = [
  "app.state",
  "machine.status",
  "machines.changed",
  "screen.lease",
  "bot.created",
  "bot.updated",
  "bot.deleted",
  "passkeys.changed",
  "inbox.changed",
] as const;
export type ApiAppEventType = (typeof API_APP_EVENT_TYPES)[number];

export type ApiAppEvent =
  | {
      type: "app.state";
      at: number;
      /** Authoritative bot list for this connection. */
      bots: ApiBot[];
      /** Authoritative computer list, including live presence. */
      machines: ApiMachine[];
      /** Pending inbox items per bot id. Absent on an older Worker. */
      inboxCounts?: Record<string, number>;
    }
  | {
      /** A bot's inbox changed. Carries the new count; the list is fetched. */
      type: "inbox.changed";
      at: number;
      botId: string;
      pending: number;
    }
  | {
      type: "machine.status";
      at: number;
      machineId: string;
      online: boolean;
      lastSeen: number | null;
    }
  | { type: "machines.changed"; at: number }
  | {
      type: "screen.lease";
      at: number;
      machineId: string;
      holder: ApiScreenLeaseHolder | null;
    }
  | { type: "bot.created"; at: number; bot: ApiBot }
  | { type: "bot.updated"; at: number; bot: ApiBot }
  | { type: "bot.deleted"; at: number; botId: string }
  /** A passkey changed somewhere. Read the notices for this device again. */
  | { type: "passkeys.changed"; at: number };

/**
 * Static heartbeat frames for the event stream. The literal request matches
 * the Hub's WebSocket Hibernation auto-response so an idle ping never wakes
 * the Durable Object.
 */
export const API_EVENT_STREAM_PING = '{"t":"ping"}';
export const API_EVENT_STREAM_PONG = '{"t":"pong"}';

/** Client to server handshake on `/api/events`. */
export interface ApiAppStreamSync {
  type: "sync";
  /**
   * Explicit protocol capability. Omitted or any value other than 2 keeps
   * the legacy v1 semantics (missing cursors mean replay from 0).
   * v2: `cursors` declares which event sequence was already applied per bot;
   * a bot without a numeric cursor starts live from the current high
   * watermark without replaying old rows.
   */
  v?: 2;
  /**
   * Last applied sequence per bot. In v1 omitted bots resume from 0; in v2
   * omitted bots start from the bot's current persistent high watermark.
   */
  cursors: Record<string, number>;
}

export const API_APP_STREAM_SYNC_V2 = 2 as const;

/** Server marker that every bot's catch-up for this connection was attempted. */
export interface ApiAppStreamReady {
  type: "ready";
  at: number;
}

/**
 * Ordered per-bot control frame sent on a v2 stream once that bot's initial
 * replay/reset decision is complete. `latestSeq` is the bot's persistent
 * event high watermark (never the max surviving row). It is null only when a
 * reset was required but no authoritative value could be read
 * (`catch_up_unavailable` or unrecoverable `pending_overflow`); the Hub then
 * leaves its cursor unpinned and, for `catch_up_unavailable`, retains an
 * unavailable-but-retryable state until a bounded recovery probe or client
 * re-sync reads an authoritative `latestSeq` and emits a follow-up
 * `caught_up` reset (`catch_up_recovered`).
 */
export interface ApiAppStreamCaughtUp {
  type: "caught_up";
  botId: string;
  latestSeq: number | null;
  resetRequired: boolean;
  reason?: string;
}

/** Minimal read-only run state for one active chat; never carries message text. */
export interface ApiActiveRunState {
  sessionId: string;
  runId: string;
}

/** Lightweight per-bot watchdog snapshot: active run ids and a Works fingerprint. */
export interface ApiBotRunStates {
  botId: string;
  activeRuns: ApiActiveRunState[];
  /** Opaque fingerprint of the bot's Work records; changes when the Works list would. */
  worksVersion: string;
}

export interface ApiRunStatesSnapshot {
  at: number;
  bots: ApiBotRunStates[];
}

/** Structured BotDO catch-up result shared with the Hub. */
export interface ApiWatchEventsResult {
  events: ApiEvent[];
  latestSeq: number;
  resetRequired: boolean;
  reason?: string;
}

export const API_EVENT_TYPES = [
  "session.message",
  "session.queue",
  "run.started",
  "run.delta",
  "run.spec",
  "run.tool",
  "run.image",
  "run.memory",
  "run.paused",
  "run.resumed",
  "run.retrying",
  "run.finished",
  "run.blocked",
  "connection.status",
  "memory.changed",
  "routine.changed",
  "routine.fired",
  "approval.requested",
  "approval.resolved",
  "secret.requested",
  "secret.resolved",
  "work.changed",
  "work.removed",
  "soul.changed",
  "memory.tidied",
  "agent.activity",
] as const;
export type ApiEventType = (typeof API_EVENT_TYPES)[number];

interface ApiEventBase {
  /** Monotonic per bot. Reconnect with `?after=<last seq>`. */
  seq: number;
  botId: string;
  at: number;
}

export type ApiEvent =
  | (ApiEventBase & {
      type: "session.message";
      sessionId: string;
      message: ApiMessage;
    })
  | (ApiEventBase & {
      /** Authoritative ordered queue for a session after any queue change. */
      type: "session.queue";
      sessionId: string;
      queuedMessages: ApiQueuedMessage[];
    })
  | (ApiEventBase & {
      type: "run.started";
      sessionId: string;
      run: ApiRun;
    })
  | (ApiEventBase & {
      type: "run.delta";
      sessionId: string;
      runId: string;
      text: string;
      /** Replaces the streamed text so far (for example after a model retry). */
      replace?: boolean;
    })
  | (ApiEventBase & {
      /**
       * Raw ```spec block text for a live preview. Kept apart from run.delta so
       * clients that do not know this event never show raw JSON as prose.
       */
      type: "run.spec";
      sessionId: string;
      runId: string;
      text: string;
      /**
       * Replaces the preview so far. A replacement with empty text and no
       * `done` removes the preview (for example after a model retry).
       */
      replace?: boolean;
      /** True when every spec block opened so far has closed. */
      done?: boolean;
    })
  | (ApiEventBase & {
      type: "run.tool";
      sessionId: string;
      runId: string;
      toolName: string;
      status: "started" | "finished" | "refused" | "error" | "skipped_machine_offline";
      /**
       * Present when the tool ran on a paired computer, never for remote
       * connectors. Allows clients to distinguish computers from connectors.
       */
      machineId?: string;
      /**
       * Present when the tool ran on a paired computer, or the connector/server
       * name for a remote connector tool.
       */
      machineName?: string;
      /** Running tool-call count for this turn (and budget limit when capped). */
      toolUse?: ApiToolUse;
    })
  | (ApiEventBase & {
      type: "run.image";
      sessionId: string;
      runId: string;
      image: ApiImage;
    })
  | (ApiEventBase &
      ApiMemoryUse & {
        /** This run could see only some of the memories. */
        type: "run.memory";
        sessionId: string;
      })
  | (ApiEventBase & {
      type: "run.paused";
      sessionId: string;
      runId: string;
    })
  | (ApiEventBase & {
      type: "run.resumed";
      sessionId: string;
      runId: string;
    })
  | (ApiEventBase & {
      type: "run.retrying";
      sessionId: string;
      runId: string;
      retrying: boolean;
    })
  | (ApiEventBase & {
      type: "run.finished";
      /**
       * How the run ended. A user-stop carries `{ status: "interrupted", by: "user" }`;
       * an unexpected stop keeps the older `stopped` outcome.
       */
      outcome?: ApiMessageOutcome;
      /** Final tool-call count for this turn (and budget limit when capped). */
      toolUse?: ApiToolUse;
      sessionId: string;
      runId: string;
      status: "done" | "stopped" | "failed";
      text?: string;
      message?: ApiMessage;
    })
  | (ApiEventBase & {
      type: "run.blocked";
      sessionId: string;
      blocked: ApiBlocked;
    })
  | (ApiEventBase & {
      type: "connection.status";
      connection: ApiConnection;
    })
  | (ApiEventBase &
      ApiMemoryReceipt & {
        type: "memory.changed";
      })
  | (ApiEventBase & {
      type: "routine.changed";
      action: ApiRoutineAction;
      routineId: string;
      routine: ApiRoutine | null;
    })
  | (ApiEventBase & {
      type: "routine.fired";
      routineId: string;
      sessionId: string | null;
      scheduledFor: number;
      status: "started" | "finished" | "failed" | "skipped" | "skipped_machine_offline";
      runId?: string;
      reason?: string;
    })
  | (ApiEventBase & {
      type: "approval.requested";
      sessionId: string;
      runId: string;
      approval: ApiApproval;
    })
  | (ApiEventBase & {
      type: "approval.resolved";
      sessionId: string;
      runId: string;
      approval: ApiApproval;
    })
  | (ApiEventBase & {
      type: "secret.requested";
      sessionId: string;
      runId: string;
      request: ApiSecretRequest;
    })
  | (ApiEventBase & {
      type: "secret.resolved";
      sessionId: string;
      runId: string;
      resolution: ApiSecretResolution;
    })
  | (ApiEventBase & {
      /** The whole Work item. Deduplicated by workId for first-class Works or runId for legacy runs. */
      type: "work.changed";
      sessionId: string;
      runId: string;
      item: ApiWorkItem;
      /** Present when emitted for a first-class `bot_work` entity. */
      workId?: string;
      /** Present when emitted for a first-class `bot_work` entity. */
      work?: ApiWorkV2;
    })
  | (ApiEventBase & {
      /** A chat was deleted, and its work with it. */
      type: "work.removed";
      sessionId: string;
    })
  | (ApiEventBase & {
      /** The bot changed its own soul, or the owner undid that. */
      type: "soul.changed";
      action: "learned" | "undone";
      sessionId: string;
      runId: string;
      /** The owner's message that led to a "learned" change. */
      messageId?: string;
      change: ApiLearnedSoul;
      /** The bot's soul after this event. */
      soul: string;
      /** `ApiBot.soulVersion` after this event; an older one must not replace a newer soul. */
      soulVersion: number;
    })
  | (ApiEventBase & {
      /** The bot tidied its own memory while the owner was away, or the owner undid that. */
      type: "memory.tidied";
      action: "applied" | "undone";
      batchId: string;
      /** The chats it came from. Each shows one line. */
      sessionIds: string[];
      /** From `memoryBatchText`. */
      text: string;
    })
  | (ApiEventBase & {
      /** Normalized live activity from an ACP-backed local agent call. */
      type: "agent.activity";
      sessionId: string;
      runId?: string;
      callId: string;
      machineId: string;
      /** Per-call monotonic ACP activity sequence (idempotent by callId+activitySeq). */
      activitySeq: number;
      ts: number;
      event: CallEventPayload;
    });

/** Longest message the owner can send to a chat or a Work. */
export const MAX_MESSAGE_CHARS = 100_000;

/** Body for `POST /api/bots/:botId/sessions/:sessionId/messages`. */
export interface ApiSendRequest {
  text: string;
  /** Uploaded attachment ids (from POST /attachments) to bind to this message. */
  attachmentIds?: string[];
  /**
   * Id of an earlier user message in this chat whose already-bound
   * attachments should be cloned for this new message (for retrying a failed
   * or stopped message with its attachments). Do not combine with
   * `attachmentIds`.
   */
  reuseAttachmentMessageId?: string;
  /** Optional client idempotency key; becomes the stored user message id. */
  clientId?: string;
  /** Browser IANA time zone, used for the prompt date and current_time. */
  timeZone?: string;
  /**
   * How to handle an active run in this session:
   * - omitted: refuse with `bot_busy`
   * - "queue": enqueue in FIFO order to run automatically after normal completion
   * - "interrupt": stop the active run immediately and start this message
   *   (kept for older clients; the current composer only queues)
   */
  mode?: ApiSendMode;
}

/** Body for clicking a validated REPLY_ACTION in a stored reply. */
export interface ApiReplyClickRequest {
  elementId: string;
  /** Which block of the message; omitted for older single-card messages. */
  blockId?: string;
  /** Index of the tapped option, for a `Choices` element. */
  option?: number;
  /** Client idempotency key: the same id never sends twice. */
  clientId?: string;
}

/** Body for `POST .../messages/:messageId/submit`, the answer to a reply form. */
export interface ApiFormSubmitRequest {
  blockId: string;
  elementId: string;
  values: FormValues;
  /** Client idempotency key: the same id never sends twice. */
  submissionId: string;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}

/** Narrow cloud→node control actions accepted for an active ACP agent call. */
export type AgentControlActionRequest =
  | { type: "cancel" }
  | { type: "steer"; text: string }
  | { type: "permission_decision"; approval_id: string; decision: "allow" | "deny" };

/** One persisted normalized agent activity event (`agent.activity`). */
export interface AgentActivityEvent {
  seq: number;
  ts: number;
  event: CallEventPayload;
}

/** Materialized replay snapshot returned by `GET /api/bots/:botId/agent-activity`. */
export interface AgentActivitySnapshot {
  callId: string;
  sessionId: string;
  runId?: string | null;
  machineId: string;
  updatedAt?: number;
  events: AgentActivityEvent[];
  /**
   * True when the replay keeps only the newest events that fit the per-call
   * event/byte limits; older events were omitted. Full replay entries never
   * set it.
   */
  truncated?: boolean;
}
