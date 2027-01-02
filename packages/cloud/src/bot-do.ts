import { DurableObject } from "cloudflare:workers";
import { Lifecycle, type LifecycleJobContext } from "agents/lifecycle";
import { PiHarness, type PiSession } from "agents/harness/pi";
import {
  ConversationIdle,
  createRegistry,
  Harness,
  ProviderDoc,
  UsageDoc,
  type EntryRecord,
  type Extension,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type MutableModels,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  ApiBlocked,
  ApiConnectionKind,
  CallControlAction,
  CallEventFrame,
  ApiDreamFailure,
  ApiDreamRefusals,
  ApiDreamStatus,
  ApiEvent,
  ApiWatchEventsResult,
  ApiBotRunStates,
  ApiFormRef,
  ApiMemory,
  ApiMemoryAction,
  ApiMemoryBatchReceipt,
  ApiMemoryEvidence,
  ApiMemoryUse,
  ApiMemoryReceipt,
  ApiSoulReceipt,
  ApiImage,
  ApiAttachment,
  ApiAttachmentKind,
  ApiMessage,
  ApiMessageOutcome,
  ApiMessageUsage,
  ApiApproval,
  ApiApprovalDecision,
  ApiInboxCallDetails,
  ApiInterruptQueueResult,
  ApiOutputArtifact,
  ApiOutputImage,
  ApiOutputItem,
  ApiQueuedMessage,
  ApiRun,
  ApiRunningWork,
  ApiSecretRequest,
  ApiToolUse,
  ApiSendMode,
  ApiSendToWorkResult,
  ApiUsageDailyLimit,
  ApiUsagePrices,
  ApiWorkItem,
  ApiWorkJob,
  ApiWorkMessage,
  ApiWorkPage,
  ApiWorkControlResult,
  ApiWorkState,
  ApiWorkSwitchOptions,
  ApiWorkV2,
  ApiWorkWaiting,
  ArtifactKind,
  MachineCallResult,
  Origin,
  ReplyBlock,
  WorkExecutor,
  WorkJobState,
  WorkLocalAgent,
  WorkMessageAuthor,
  WorkMessageMode,
  WorkSendStatus,
  WorkState,
  WorkWhenDone,
  StepApprovalArguments,
  StepKind,
} from "@tinybots/protocol";
import {
  API_DREAM_REFUSALS,
  MAX_ATTACHMENTS_PER_BOT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_MEMORY_CHARS,
  MAX_MESSAGE_CHARS,
  WORK_LOCAL_AGENTS,
  attachmentIdsFromInput,
  reuseAttachmentMessageIdFromInput,
} from "@tinybots/protocol";
import {
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  decodeHistoryCursor,
  encodeHistoryCursor,
  extractStreamingSpec,
  memoryBatchText,
  stripSpecFences,
  type StreamingSpec,
} from "@tinybots/protocol";
import type { Env } from "./env";
import { getHub } from "./auth/session";
import type { SessionPending } from "./hub-do";
import {
  MEMORY_SUPPRESSED_MESSAGE,
  normalizeCanonicalMemory,
  type ApprovalRecord,
  type BotRecord,
  type MemoryKind,
  type MemoryBatchRecord,
  type MemoryRecord,
  type MemoryScope,
  type ModelConnectionRecord,
  type RoutineRecord,
  type SessionRecord,
} from "./hub/store";
import {
  buildStaticConversationPrompt,
  currentDateLine,
  routineContextLine,
} from "./bot/system-prompt";
import {
  CONVERSATION_PREFIX_VERSION,
  composeRuntimeContextNote,
  computeBoundaryFingerprint,
  formatMemoryUpdateContext,
  frozenPrefixMissesMachines,
  isValidFrozenPrefix,
  memoryIdFromSnapshotKey,
  memorySnapshotKey,
  staleInjectedMemoryKeys,
  UNCHECKED_MEMORY_NOTE,
  type FrozenConversationPrefix,
} from "./bot/prefix";
import { RunArtifactCache } from "./bot/artifacts";
import type { RegisterRunArtifactInput } from "./bot/artifacts";
import { historyHighWaterTokens, type HistoryHygieneOptions } from "./bot/history";
import {
  ATTACHMENT_TTL_MS,
  buildAttachmentPrompt,
  toApiAttachment,
  validateAttachmentUpload,
  type PromptAttachmentInput,
} from "./bot/attachments";
import {
  decodeImageBase64,
  MAX_IMAGES_PER_BOT_BYTES,
  MAX_IMAGES_PER_REPLY,
  RunImageCache,
  toApiImage,
  type ImageMimeType,
  type RegisterRunImageInput,
  type RegisterRunImageResult,
} from "./bot/images";
import {
  formatButtonNote,
  formatFormNote,
  validateFormSubmission,
  validateReply,
  validateReplyClick,
} from "./bot/reply";
import { secretResolution } from "./secrets/service";
import { secretNote, type SecretToolInput } from "./secrets/tool";
import {
  ensureArtifactSchema,
  readArtifact,
  saveArtifacts,
  type StoredArtifact,
} from "./bot/stored-artifacts";
import {
  deleteSharedFilesForChat,
  ensureFileSchema,
  readSharedFile,
  saveSharedFile,
  type SaveSharedFileInput,
  type StoredSharedFile,
} from "./bot/stored-files";
import {
  AsyncJobSignal,
  FolderWaitSignal,
  createToolRegistry,
  LEARNING_TOOL_NAMES,
  PauseSignal,
  OWN_ROUTINE_TOOL_NAMES,
  ROUTINE_TOOL_NAMES,
  ScreenLeaseSignal,
  WORK_THREAD_TOOL_NAMES,
  WORK_TOOL_NAMES,
  type BotToolRegistry,
  type MemoryToolOutcome,
  type ScreenWaitRecord,
  type ToolRun,
  type UnknownResultReport,
} from "./bot/tools";
import { handoffForCall, storedJobAnswer, storedJobTask } from "./work/handoff";
import {
  isSwitchableWork,
  workComputerId,
  workSwitchNote,
  workSwitchOptions,
} from "./work/switch";
import { ensureWorkSchema } from "./work/schema";
import {
  dismissWorkStall,
  WORK_INTENT_KINDS,
  markWorkStalled,
  pendingWorkIntents,
  refreshWorkWatch,
  workRunIsGone,
  workStall,
} from "./work/watch";
import { ASK_OWNER_FIRST_TOOL } from "./ask-first/tool";
import {
  createMainChatBudgetState, DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS, DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS,
  MAIN_CHAT_MAX_ACTIVE_MS, FINISH_GRACE_MS,
  advanceBudget, nextBudgetWake, syncBudgetClock, admitRound, beginBudgetRequest,
  finishBudgetAnswer, endBudgetRound, expireGeneration, rememberHandoff, restoreExternalHistory,
  formatBudgetExhaustedHint, formatToolCallBudgetNote, normalizeBudgetState,
  type MainChatBudgetState,
} from "./work/budget";
import {
  buildLocalAgentCandidatesFromMachines,
  extractAgentMetaFromMcpResult,
  resolveRequestedMachine,
  resolveWorkExecutor,
  selectLimitFallback,
  type RoutingMachineCapabilities,
} from "./work/executor";
import {
  DEFAULT_MAX_ACTIVE_WORKS,
  formatBatchedWorkWakeMessage,
  routineLateNote,
  workResultForChat,
  WORK_ROUNDS_NOTE_EVERY,
  formatLiveWorksContext,
  formatWorkFollowUpPrompt,
  formatWorkGuidance,
  formatWorkInitialPrompt,
  formatWorkResultNote,
  formatWorkWaitingBehind,
  MAX_QUEUED_WORKS,
  MAX_WORK_BRIEF_CHARS,
  MAX_WORK_CHAIN_DEPTH,
  MAX_WORK_QUESTION_CHARS,
  MAX_WORK_TITLE_CHARS,
  rowToApiWorkJob,
  rowToApiWorkMessage,
  rowToApiWorkV2,
  workToLegacyWorkItem,
  type WorkJobRow,
  type WorkMessageRow,
  type WorkNoteRow,
  type WorkRow,
} from "./work/store";
import type { WorkControlAction } from "./work/tools";
import type { ScreenWakeupRecord } from "./hub/screen-lease";
import {
  THINKING_ACTION,
  plainLabel,
  toolAction,
  unknownSummary,
  type ToolTarget,
} from "./deck/action";
import { clampPageSize, pageOf, type DeckCursor } from "./deck/cursor";
import { addedLines, isCopiedText } from "./deck/provenance";
import { canWriteLearning, isUntrustedText, ownerWords, type SourceKind } from "./bot/provenance";
import { resultLine, type TranscriptCall, unknownNote } from "./deck/result";
import { soulHash } from "./deck/soul";
import type { SoulChange, UnknownResultInput } from "./deck/store";
import type { DueIntentInput } from "./hub/due-intents";
import { asksToSave, memoryReceiptFromEvent, toApiMemory } from "./memory";
import {
  DREAM_INDEX_SQL,
  DREAM_INTENT_KIND,
  DREAM_MAX_OUTPUT_TOKENS,
  DREAM_MODEL_TIMEOUT_MS,
  DREAM_MORE_REST_MS,
  DREAM_REST_MS,
  DREAM_SYSTEM_PROMPT,
  dreamPrompt,
  dreamText,
  firstDreamState,
  gatherDream,
  lastEligible,
  memoriesForDream,
  pendingDream,
  readDreamDraft,
  readDreamSoul,
  DreamFailure,
  type DreamCursor,
  type DreamMessage,
  type DreamSoul,
  type DreamReport,
  type DreamState,
} from "./memory/dream";
import { MAX_BOT_SOUL_CHARS } from "./bot/soul";
import { utf8ByteLength } from "./hub/capabilities";
import {
  MachineBroker,
  isLocalMachineTool,
  brokerExtensionName,
  isBrokerExtensionName,
  type BrokerHub,
} from "./broker";
import {
  CONNECTOR_CALL_TOOL,
  CONNECTOR_READ_TOOL,
  CUA_ACT_TOOL,
  CUA_OBSERVE_TOOL,
} from "./tools/catalog";
import { toApiRoutine, routineToolText } from "./routines/api";
import type { RoutineStartInput, RoutineStartResult } from "./routines/scheduler";
import {
  APPROVAL_TTL_MS,
  ApprovalSignal,
  ConnectorRuntime,
  isConnectorDiscovery,
  connectorExtensionName,
  isConnectorExtensionName,
  toApiApproval,
  type ConnectorHub,
  type ConnectorToolsForBot,
} from "./connectors";
import {
  blockedResult,
  checkConnection,
  createModelRuntime,
  persistCheckedChatGptRefresh,
  type CheckedConnection,
  type ModelEnv,
  type ModelRef,
} from "./models/connections";
import {
  providerFailureText,
  safeRunFailureReason,
  safeProviderCfMitigated,
  safeProviderContentType,
  safeProviderErrorCode,
  safeProviderErrorParam,
  safeProviderErrorReason,
  safeProviderIdentifier,
  safeProviderRequestId,
  type ProviderErrorDetails,
  type ProviderErrorEvent,
  type ProviderErrorReason,
} from "./models/provider-errors";

/** Tools that carry another tool's arguments under `args`. */
const DISPATCHERS: ReadonlySet<string> = new Set([
  CONNECTOR_CALL_TOOL,
  CONNECTOR_READ_TOOL,
  CUA_ACT_TOOL,
  CUA_OBSERVE_TOOL,
]);
const ACTIVE_STATUSES = "('running', 'paused', 'stopping')";

function isActiveRunStatus(status: string): boolean {
  return status === "running" || status === "paused" || status === "stopping";
}

export const MAX_QUEUED_MESSAGES_PER_SESSION = 100;
/** One event lists all queued text of a chat, and one stored row holds at most 2 MB. */
export const MAX_QUEUED_BYTES_PER_SESSION = 1_000_000;
/** Longest wait for a run to stop before its chat is deleted. */
const DELETE_STOP_WAIT_MS = 15_000;
/**
 * Upper bound for one Bot -> Hub publish RPC. A hung RPC must not keep the
 * in-memory #hubFlush promise set forever: while it is set every later
 * #scheduleHubFlush is a no-op and live events stop reaching the app stream
 * even though rows keep landing in bot_events.
 */
const HUB_PUBLISH_TIMEOUT_MS = 15_000;
export const LONG_CHAT_NOTIFY_MS = 30_000;
const VIEWER_TTL_MS = 60_000;
const WORK_WAKE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const WORK_WAKE_MAX_RETRY_ATTEMPTS = 6;
const MODEL_RETRY = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 750,
  maxAgentDelayMs: 8_000,
};

interface RunCaps {
  tokenLimit: number | null;
  moneyLimitUsd: number | null;
  connectionKind: ApiConnectionKind;
  prices: ApiUsagePrices;
  hardStop: boolean;
  dailyLimit: ApiUsageDailyLimit | null;
  timeZone: string;
}

interface AsyncJobRow extends Record<string, SqlStorageValue> {
  call_id: string;
  run_id: string;
  task_id: number;
  machine_id: string;
  tool_name: string;
  folder_key: string | null;
  created_at: number;
}

interface FolderWaitRow extends Record<string, SqlStorageValue> {
  call_key: string;
  run_id: string;
  task_id: number;
  blocking_call_id: string;
  machine_id: string;
  folder_key: string;
  created_at: number;
}

type ScriptedArgs = Record<string, string | number | boolean | null | string[]>;

interface ScriptedUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costTotal?: number;
  totalFromProvider?: boolean;
}

type ScriptedTurn =
  | { readonly kind: "text"; readonly text: string; readonly usage?: ScriptedUsage }
  | { readonly kind: "echoLastToolResult"; readonly suffix?: string }
  | { readonly kind: "echoLastUser"; readonly suffix?: string }
  | { readonly kind: "error"; readonly message: string; readonly text?: string }
  | {
      readonly kind: "toolCall";
      readonly name: string;
      readonly args: ScriptedArgs;
      readonly id: string;
      readonly usage?: ScriptedUsage;
    }
  | {
      readonly kind: "toolCalls";
      readonly calls: readonly {
        readonly name: string;
        readonly args: ScriptedArgs;
        readonly id: string;
      }[];
      readonly usage?: ScriptedUsage;
    };

/** Who caused a run to enter `stopping`: the owner, or anything else. */
type RunStopCause = "user" | "unexpected";

interface RunRow extends Record<string, SqlStorageValue> {
  id: string;
  bot_id: string;
  session_id: string;
  session_title: string;
  operation_id: string;
  status: string;
  /** Set when the run is stopped: `user` for an owner interrupt, else unexpected. */
  stop_cause: string | null;
  paused: number;
  started_at: number;
  updated_at: number;
  usage_before_json: string;
  connection_id: string;
  connection_kind: ApiConnectionKind;
  model_id: string;
  timezone: string;
  origin: string;
  source_kind: string | null;
  routine_id: string | null;
  routine_occurrence_key: string | null;
  routine_scheduled_for: number | null;
  usage_recorded: number;
  usage_record_json: string | null;
  usage_per_conversation: number;
  retrying: number;
  limit_reason: string | null;
  active_machine_id: string | null;
  active_machine_name: string | null;
  /** Active time banked so far. Null on runs finished before it was recorded. */
  active_ms: number | null;
  /** When the clock last started; null while paused and once finished. */
  clock_started_at: number | null;
  finished_at: number | null;
  /** One line for the Deck about how the run ended. */
  result_text: string | null;
  /** The soul version this run works from; a change drafted on another is refused. */
  soul_hash: string | null;
  soul_version: number | null;
  /** Set when this run executes inside a first-class Work thread. */
  work_id: string | null;
  /** Continuation wake chain depth (0 for owner messages; capped at MAX_WORK_CHAIN_DEPTH). */
  chain_depth: number;
  /** Durable question text set when a Work thread calls `ask_owner`. */
  pending_question: string | null;
}

interface MessageRow extends Record<string, SqlStorageValue> {
  id: string;
  session_id: string;
  role: string;
  text: string;
  rich_json: string | null;
  rich_fallback_json: string | null;
  outcome_json: string | null;
  tool_use_json: string | null;
  blocks_json: string | null;
  via: string | null;
  interaction_json: string | null;
  run_id: string | null;
  created_at: number;
}

/** Batched media metadata of one chat's messages, keyed by message id. */
interface MessageMedia {
  images: Map<string, ApiImage[]>;
  attachments: Map<string, ApiAttachment[]>;
}

interface QueuedMessageRow extends Record<string, SqlStorageValue> {
  seq: number;
  id: string;
  session_id: string;
  text: string;
  timezone: string;
  attachment_ids_json: string | null;
  created_at: number;
}
interface AttachmentMetaRow extends Record<string, SqlStorageValue> {
  id: string;
  session_id: string | null;
  message_id: string | null;
  queued_id: string | null;
  name: string;
  mime_type: string;
  kind: string;
  size: number;
  width: number | null;
  height: number | null;
  created_at: number;
  expires_at: number | null;
}

interface AttachmentRow extends AttachmentMetaRow {
  data: ArrayBuffer | null;
}

interface StoredAttachmentBytes {
  id: string;
  name: string;
  mimeType: string;
  kind: ApiAttachmentKind;
  size: number;
  width?: number;
  height?: number;
  bytes: ArrayBuffer;
}


interface SessionRow extends Record<string, SqlStorageValue> {
  hub_id: string;
  pi_id: string;
  title: string;
  created_at: number;
  last_used_at: number;
}

interface EventRow extends Record<string, SqlStorageValue> {
  seq: number;
  data_json: string;
}

interface ScreenWaitRow extends Record<string, SqlStorageValue> {
  run_id: string;
  machine_id: string;
  machine_name: string;
  call_id: string;
  task_id: number;
  holder_bot_id: string;
  holder_bot_name: string;
  holder_session_id: string;
  holder_session_title: string;
  expires_at: number;
  created_at: number;
}

interface ToolCallRow extends Record<string, SqlStorageValue> {
  run_id: string;
  call_id: string;
  tool_name: string;
  status: string;
  output: string | null;
  machine_name: string | null;
  target: string | null;
  created_at: number;
}

interface ImageRow extends Record<string, SqlStorageValue> {
  id: string;
  session_id: string;
  run_id: string;
  message_id: string | null;
  call_id: string;
  mime_type: string;
  width: number;
  height: number;
  byte_length: number;
  caption: string | null;
  source_kind: string;
  source_label: string;
  data: ArrayBuffer | null;
  created_at: number;
}

interface StoredShownImage {
  id: string;
  mimeType: ImageMimeType;
  width: number;
  height: number;
  caption?: string;
  source: "computer" | "connector";
  sourceLabel: string;
  createdAt: number;
  bytes: ArrayBuffer;
}

interface ImagePolicy {
  maxPerReply: number;
  maxTotalBytes: number;
}

interface SecretNoteRow extends Record<string, SqlStorageValue> {
  request_id: string;
  run_id: string;
  status: string;
  note: string;
  requested_at: number;
}

interface UnknownNoteRow extends Record<string, SqlStorageValue> {
  blocked_at: number | null;
  unknown_id: string;
  session_id: string;
  run_id: string;
  decision: string;
  note: string;
}

interface ParkedToolRow extends Record<string, SqlStorageValue> {
  task_id: number;
  run_id: string;
  call_id: string;
  tool_name: string;
}

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  costTotal: number;
  providerCostTotal: number;
}

function parseUsageTotals(raw: string): UsageTotals {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const num = (key: string): number =>
      typeof parsed[key] === "number" && Number.isFinite(parsed[key] as number)
        ? Math.max(0, parsed[key] as number)
        : 0;
    return {
      input: num("input"),
      output: num("output"),
      cacheRead: num("cacheRead"),
      costTotal: num("costTotal"),
      providerCostTotal: num("providerCostTotal"),
    };
  } catch {
    return { input: 0, output: 0, cacheRead: 0, costTotal: 0, providerCostTotal: 0 };
  }
}

interface UsageRecordSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reportedCostUsd: number | null;
  finishedAt: number;
}

function parseUsageSnapshot(raw: string | null): UsageRecordSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const token = (key: string): number | null => {
      const value = parsed[key];
      return typeof value === "number" && Number.isInteger(value) && value >= 0
        ? value
        : null;
    };
    const inputTokens = token("inputTokens");
    const outputTokens = token("outputTokens");
    const cachedTokens = token("cachedTokens");
    const finishedAt = token("finishedAt");
    if (
      inputTokens === null ||
      outputTokens === null ||
      cachedTokens === null ||
      finishedAt === null
    ) {
      return null;
    }
    const cost = parsed.reportedCostUsd;
    const reportedCostUsd =
      typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
    return { inputTokens, outputTokens, cachedTokens, reportedCostUsd, finishedAt };
  } catch {
    return null;
  }
}

/**
 * Active time banked on a run row plus any clock still running at `finishedAt`.
 * Null when the run predates active-time recording entirely.
 */
function storedRunActiveMs(row: {
  active_ms: number | null;
  clock_started_at: number | null;
  finished_at: number | null;
}): number | null {
  if (row.active_ms === null && row.clock_started_at === null) return null;
  const banked = row.active_ms ?? 0;
  const open =
    row.clock_started_at !== null && row.finished_at !== null
      ? Math.max(0, row.finished_at - row.clock_started_at)
      : 0;
  return banked + open;
}

/**
 * Per-reply usage exposed on `ApiMessage`. Token figures only come from the
 * model gateway snapshot; elapsed time is measured here. Returns undefined when
 * neither tokens nor a finished time are known, so old rows stay quiet.
 */
function messageUsageFromRun(input: {
  snapshot: UsageRecordSnapshot | null;
  startedAt: number;
  finishedAt: number | null;
  activeMs: number | null;
}): ApiMessageUsage | undefined {
  const usage: ApiMessageUsage = {};
  const snapshot = input.snapshot;
  if (snapshot) {
    usage.inputTokens = snapshot.inputTokens;
    usage.outputTokens = snapshot.outputTokens;
    usage.cachedTokens = snapshot.cachedTokens;
    usage.totalTokens = snapshot.inputTokens + snapshot.outputTokens + snapshot.cachedTokens;
  }
  const durationMs =
    Number.isFinite(input.startedAt) &&
    input.finishedAt !== null &&
    Number.isFinite(input.finishedAt) &&
    input.finishedAt >= input.startedAt
      ? input.finishedAt - input.startedAt
      : null;
  if (durationMs !== null) {
    usage.durationMs = durationMs;
    // Active time is a subset of wall time; never let clock skew exceed it.
    if (input.activeMs !== null && Number.isFinite(input.activeMs) && input.activeMs >= 0) {
      usage.activeMs = Math.min(durationMs, Math.round(input.activeMs));
    }
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** Banks the running clock and closes a run. Takes the finish time twice. */
const CLOSE_CLOCK = `active_ms = CASE WHEN clock_started_at IS NULL THEN active_ms
  ELSE active_ms + MAX(0, ? - clock_started_at) END, clock_started_at = NULL, finished_at = ?`;

const COPIED_TEXT_REFUSAL =
  "Not saved: that text was copied from a tool result (a web page, file or message), and I only learn from what the owner tells me. If the owner wants this, they can write it in chat.";
const COPIED_MEMORY_REFUSAL =
  "Not saved: that text was copied from a tool result (a web page, file or message). If the message that started this turn asks me to save it, call memory_save again with owner_request set to the owner's exact words that ask. If not, they can ask for it in chat.";
const AUTOMATIC_MEMORY_REFUSAL =
  "Memory was not changed: the owner did not start this turn. They can ask for it in chat.";
const GLOBAL_MEMORY_REFUSAL =
  "Memory was not changed: a scheduled run cannot change memories shared by all bots. The owner can ask for it in chat.";
const OWNER_REQUEST_REFUSAL =
  "Not saved: owner_request must be the owner's exact words from the chat message that started this turn. If they did not ask for this there, leave it forgotten.";
const AUTOMATIC_SOUL_REFUSAL =
  "My soul was not changed: the owner did not start this turn. They can ask for it in chat.";

function archivedChatResult(draft: string) {
  return {
    accepted: false,
    blocked: {
      ...blockedResult("invalid_request"),
      message: "This chat is archived. Restore it first.",
      recovery: "",
    },
    draft,
  };
}

function routineOfflineReason(names: readonly string[]): string {
  if (names.length === 1) return `${names[0]} was offline`;
  if (names.length === 2) return `${names[0]} and ${names[1]} were offline`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} were offline`;
}

function own(object: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(object, key)
    ? (object as Record<string, unknown>)[key]
    : undefined;
}

function liveAssistantText(live: unknown): string {
  if (!live || typeof live !== "object") return "";
  const generation = own(live, "generation");
  if (!generation || typeof generation !== "object") return "";
  const message = own(generation, "message");
  if (!message || typeof message !== "object") return "";
  const content = own(message, "content");
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (own(block, "type") === "text" && typeof own(block, "text") === "string") {
      text += own(block, "text") as string;
    }
  }
  return text;
}

function assistantTurnTexts(entries: readonly EntryRecord[], since: number): string[] {
  const parts: string[] = [];
  for (const entry of entries) {
    if (!entry.model) continue;
    for (const message of entry.model) {
      if (message.role !== "assistant" || message.timestamp < since) continue;
      if (
        message.stopReason === "error" ||
        message.stopReason === "aborted" ||
        message.stopReason === "pending" ||
        message.stopReason === "deferred"
      ) {
        continue;
      }
      const text = message.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("");
      const trimmed = text.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  return parts;
}

function assistantToolTurnCount(entries: readonly EntryRecord[], since: number): number {
  let count = 0;
  for (const entry of entries) {
    if (!entry.model) continue;
    for (const message of entry.model) {
      if (message.role !== "assistant" || message.timestamp < since) continue;
      if (message.content.some((block) => block.type === "toolCall")) {
        count += 1;
      }
    }
  }
  return count;
}

function joinAssistantText(completed: string, live: string): string {
  if (!completed) return live;
  if (!live) return completed;
  if (completed.endsWith(live)) return completed;
  return `${completed}\n\n${live}`;
}

/** Length of the longest prefix of `prose` that is a suffix of `shown` at a turn boundary. */
function wrapProseOverlap(shown: string, prose: string): number {
  if (!shown || !prose) return 0;
  const lps = new Int32Array(prose.length);
  for (let i = 1, j = 0; i < prose.length; i += 1) {
    while (j > 0 && prose[i] !== prose[j]) j = lps[j - 1]!;
    if (prose[i] === prose[j]) j += 1;
    lps[i] = j;
  }
  let matched = 0;
  for (let i = 0; i < shown.length; i += 1) {
    while (matched > 0 && shown[i] !== prose[matched]) matched = lps[matched - 1]!;
    if (shown[i] === prose[matched]) matched += 1;
    if (matched === prose.length && i < shown.length - 1) matched = lps[matched - 1]!;
  }
  while (matched > 0) {
    const start = shown.length - matched;
    if (start === 0 || shown.slice(start - 2, start) === "\n\n") return matched;
    matched = lps[matched - 1]!;
  }
  return 0;
}

/** Hide real card and artifact fences, and a partial one, from streamed prose. */
function visibleStreamText(text: string): string {
  return stripSpecFences(text, { holdPartialFence: true, artifactNotes: true });
}

type StreamType = "run.delta" | "run.spec";

interface DeltaBuffer {
  type: StreamType;
  runId: string;
  sessionId: string;
  text: string;
  done?: boolean;
}

interface RunTiming {
  firstOutputAt?: number;
  lastOutputAt?: number;
  outputChars: number;
  specOpenedAt?: number;
  specClosedAt?: number;
}

/** Size of the in-flight assistant message, counting every block the model writes. */
function liveOutputChars(live: unknown): number {
  const generation = live && typeof live === "object" ? own(live, "generation") : null;
  const message = generation && typeof generation === "object" ? own(generation, "message") : null;
  const content = message && typeof message === "object" ? own(message, "content") : null;
  if (!Array.isArray(content) || content.length === 0) return 0;
  return JSON.stringify(content).length;
}

function failureText(
  raw: string | undefined,
  providerError?: ProviderErrorDetails | null,
): string {
  return providerFailureText(raw, providerError);
}

function normalizedTimeZone(value: string | undefined): string {
  if (!value) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
    return value;
  } catch {
    return "UTC";
  }
}

const BOT_DELETED_ERROR = "This bot was deleted.";
/** How long deleting a bot waits for its runs to stop. */
const ERASE_STOP_WAIT_MS = 5_000;

class AttachmentClaimError extends Error {}

/** v2 catch-up replay caps: 500 events or 1 MiB of encoded JSON, first hit wins. */
const APP_CATCHUP_MAX_EVENTS = 500;
const APP_CATCHUP_MAX_BYTES = 1024 * 1024;
const APP_EVENT_ENCODER = new TextEncoder();

/**
 * Bounded agent-activity replay (P1-3). The default read returns only active
 * calls (or calls updated at or after `updatedSince`), and each call is capped by
 * event count and encoded bytes; `full: true` keeps the legacy unbounded
 * replay for explicit callers.
 */
const AGENT_ACTIVITY_FULL_CALL_LIMIT = 20;
const AGENT_ACTIVITY_DEFAULT_MAX_CALLS = 20;
const AGENT_ACTIVITY_HARD_MAX_CALLS = 50;
const AGENT_ACTIVITY_DEFAULT_MAX_EVENTS = 200;
const AGENT_ACTIVITY_HARD_MAX_EVENTS = 500;
const AGENT_ACTIVITY_DEFAULT_MAX_BYTES = 48 * 1024;
const AGENT_ACTIVITY_HARD_MAX_BYTES = 128 * 1024;

/** Clamp an optional integer option into [min, max], falling back to `fallback`. */
function boundedInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Encoded JSON byte length of one activity event as the API returns it
 * (`{seq,ts,event}`; event_json is already compact JSON from JSON.stringify).
 */
function encodedActivitySize(seq: number, ts: number, eventJson: string): number {
  return APP_EVENT_ENCODER.encode(`{"seq":${seq},"ts":${ts},"event":${eventJson}}`).length;
}

export class BotDO extends DurableObject<Env> {
  readonly botId: string;
  readonly instanceId = crypto.randomUUID();

  readonly #faux = fauxProvider({
    provider: "tinybot-fake",
    models: [
      {
        id: "tinybot-fake",
        name: "Fake model",
        reasoning: false,
        input: ["text", "image"],
        contextWindow: 100_000,
        maxTokens: 8_000,
      },
    ],
  });
  readonly #models: MutableModels = createModels();
  readonly #registry = createRegistry();
  readonly #tools: BotToolRegistry;
  readonly #broker: MachineBroker;
  readonly #connectors: ConnectorRuntime;
  readonly #runImages = new RunImageCache();
  readonly #runArtifacts = new RunArtifactCache();
  readonly #runTokens = new Map<string, string>();
  readonly #loops = new Map<string, Promise<void>>();
  readonly #sessionLoops = new Map<string, Promise<void>>();
  /** Count of in-flight interrupt-all calls per session, to suppress auto-drain races. */
  readonly #pendingQueueInterrupts = new Map<string, number>();
  #queueDrainPausedForTests = false;
  readonly #queueDrainWaitersForTests: Array<() => void> = [];
  readonly #runFailures = new Map<string, string>();
  readonly #providerErrors = new Map<string, ProviderErrorDetails>();
  readonly #providerSessionByRun = new Map<string, string>();
  readonly #runByProviderSession = new Map<string, string>();
  readonly #runCaps = new Map<string, RunCaps>();
  readonly #runToolRounds = new Map<string, number>();
  /** Results the chat already shows because the Hub did not answer. */
  readonly #lateWorkNotes = new Set<string>();
  readonly #ceilingReasons = new Map<string, string>();
  readonly #mainChatBudgets = new Map<string, MainChatBudgetState>();
  readonly #cancellingApprovals = new Set<string>();
  readonly #budgetJobTimes = new Map<string, number | null>();
  readonly #ceilingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #ceilingChecks = new Map<string, Promise<void>>();
  readonly #ceilingRerun = new Set<string>();
  /** Unflushed run.delta / run.spec text, keyed by `${type}:${runId}`. */
  readonly #deltaBuffers = new Map<string, DeltaBuffer>();
  /** Timing of each tracked run's model output, for the run_timing log. */
  readonly #runTimings = new Map<string, RunTiming>();
  readonly #deltaTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #recoveryBlockedReasons = new Map<string, string>();
  /** Per-session send serialization so interrupting one session never stalls another. */
  readonly #sessionLocks = new Map<string, Promise<void>>();
  /** Synchronous admission reservations bridging concurrent per-session starts before DB insert. */
  readonly #pendingAdmissions = new Map<string, { isWork: boolean; workId?: string }>();
  /** Cached set of Hub session ids that belong to a Work thread (`kind = 'work'`). */
  readonly #workSessionIds = new Set<string>();
  #workDispatching = false;
  #workDispatchAgain = false;
  #workIntentSyncing = false;
  #dreamSyncing = false;
  #dreaming = false;
  /** Last Work v2 event JSON emitted per work_id, so identical snapshots are skipped. */
  readonly #lastWorkV2 = new Map<string, string>();
  /** Works currently being aborted for an immediate `when: "now"` restart. */
  readonly #restartingWorks = new Set<string>();
  readonly #sessionPromises = new Map<string, Promise<PiSession>>();
  #approvalReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  #hubFlush: Promise<void> | null = null;
  #hubOutboxResumed = false;
  /** Calls a computer answered "busy" to, as `runId:callId`. Not kept over a restart. */
  readonly #busyCalls = new Set<string>();
  /** Last Deck row sent per active run, so nothing is sent twice. */
  readonly #lastWork = new Map<string, string>();
  #unknownRetry: ReturnType<typeof setTimeout> | null = null;
  #unknownRetryAttempts = 0;
  #workWakeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #workWakeRetryAttempts = 0;
  /** Settles when the constructor's gate opens. No turn may start before that. */
  readonly #gate: Promise<void>;
  #hubPendingEvents: ApiEvent[] = [];
  #hubRetryTimer: ReturnType<typeof setTimeout> | null = null;
  #hubRetryAttempts = 0;

  readonly pi: PiHarness;
  readonly lifecycle: Lifecycle<Env>;

  #started = false;
  #recovered = false;
  /** The bot was deleted: nothing may run here or be saved again. */
  #erased = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.botId = ctx.id.name ?? "";
    this.#ensureSchema();

    if (this.#getKv("test_mode") === "1") {
      this.#models.setProvider(this.#faux.provider);
    }
    this.#bindScriptQueue();

    const toolDeps = {
      now: () => new Date(),
      currentRun: (conversationId?: string | number) => this.#currentToolRun(conversationId),
      currentRunById: (runId: string) => this.#toolRunById(runId),
      isPaused: (runId: string) => this.#isRunPaused(runId),
      shouldHoldTool: (runId: string) => this.#shouldHoldTool(runId),
      verifyRunToken: (runId: string, toolName?: string) =>
        this.#verifyRunToken(runId, toolName ?? "current_time"),
      parkTool: (input: {
        runId: string;
        taskId: number;
        callId: string;
        toolName: string;
      }) => this.#parkTool(input.runId, input.taskId, input.callId, input.toolName),
      clearParkedTool: (runId: string, callId: string) => this.#clearParkedTool(runId, callId),
      recordAsyncJob: (input: {
        runId: string;
        taskId: number;
        callId: string;
        machineId: string;
        toolName: string;
        folderKey?: string | null;
      }) => this.#recordAsyncJob(input),
      clearAsyncJob: (callId: string) => this.#clearAsyncJob(callId),
      listAsyncJobs: (runId: string) => this.#listAsyncJobs(runId),
      listAllAsyncJobs: () => this.#listAllAsyncJobs(),
      listRunningWorksOnMachines: () => this.#listRunningWorksOnMachinesSync(),
      recordFolderWait: (input: {
        callKey: string;
        runId: string;
        taskId: number;
        blockingCallId: string;
        machineId: string;
        folderKey: string;
      }) => this.#recordFolderWait(input),
      clearFolderWait: (callKey: string) => this.#clearFolderWait(callKey),
      clearFolderWaitsForRun: (runId: string) => this.#clearFolderWaitsForRun(runId),
      wakeFolderWaiters: (blockingCallId: string) => this.#wakeFolderWaiters(blockingCallId),
      getWorkTitle: (workId: string) => this.#workRow(workId)?.title ?? null,
      getWorkHandoff: (input: {
        runId: string;
        callId: string;
        agentId: WorkLocalAgent;
        machineId: string;
        cwd: string;
      }) => {
        const workId = this.#runRow(input.runId)?.work_id;
        if (!workId) return null;
        return handoffForCall(this.ctx.storage.sql, {
          callId: input.callId,
          botId: this.botId,
          workId,
          agentId: input.agentId,
          target: { machineId: input.machineId, cwd: input.cwd },
          now: this.#now(),
        });
      },
      onWorkAgentJobStart: (input: {
        runId: string;
        callId: string;
        agentId: WorkLocalAgent;
        machineId: string;
        cwd: string;
        task: string;
      }) => this.#onWorkAgentJobStart(input),
      onWorkAgentJobComplete: (input: {
        runId: string;
        callId: string;
        agentId: WorkLocalAgent;
        machineId: string;
        machineName: string;
        result: MachineCallResult;
        formattedText: string;
        isError: boolean;
      }) => this.#onWorkAgentJobComplete(input),
      onWorkAgentJobCancel: (input: { runId: string; callId: string }) =>
        this.#onWorkAgentJobCancel(input),
      afterAsyncDispatch: async () => {
        const raw = this.#getKv("test_after_async_dispatch_delay_ms");
        const ms = raw ? Number(raw) : NaN;
        if (Number.isFinite(ms) && ms > 0) {
          await new Promise((resolve) => setTimeout(resolve, ms));
        }
      },
      longJobDeadlineMs: () => {
        const raw = this.#getKv("test_long_job_deadline_ms");
        const value = raw ? Number(raw) : NaN;
        return Number.isFinite(value) && value > 0 ? value : null;
      },
      asyncJobGraceMs: () => {
        const raw = this.#getKv("test_async_job_grace_ms");
        const value = raw ? Number(raw) : NaN;
        return Number.isFinite(value) && value >= 0 ? value : 15_000;
      },
      checkCeiling: (runId: string) => this.#checkRunCeiling(runId),
      budgetRequest: (conversation: string) => this.#budgetRequest(conversation),
      budgetResponse: (conversation: string, calls: readonly { id: string; name: string }[], text: string) =>
        this.#budgetResponse(conversation, calls, text),
      budgetBeforeTool: (conversation: string, id: string, name: string) =>
        this.#budgetBeforeTool(conversation, id, name),
      budgetAfterTool: (conversation: string, id: string) => this.#budgetAfterTool(conversation, id),
      budgetToolNote: (conversation: string, id: string) => this.#budgetToolNote(conversation, id),
      budgetAfterRound: (conversation: string) => this.#budgetAfterRound(conversation),
      startExternalTool: async (input: { runId: string; callId: string }) =>
        this.#startExternalTool(input),
      finishExternalTool: (input: { runId: string; callId: string }) =>
        this.#finishExternalTool(input),
      externalToolHint: (runId: string, callId: string) => this.#budgetHint(runId, callId),
      recordToolCall: (input: {
        runId: string | null;
        callId: string;
        toolName: string;
        status: "started" | "finished" | "refused" | "error" | "skipped_machine_offline";
        output?: string;
        machineId?: string;
        machineName?: string;
      }) => this.#recordToolCall(input),
      recordUnknownResult: (input: UnknownResultReport) => this.#recordUnknownResult(input),
      setComputerBusy: (callKey: string, busy: boolean) => this.#setComputerBusy(callKey, busy),
      recordScreenWait: (input: ScreenWaitRecord) => this.#recordScreenWait(input),
      clearScreenWait: (runId: string, callId?: string, machineId?: string) =>
        this.#clearScreenWait(runId, callId, machineId),
      onRunParked: (runId: string) => {
        const run = this.#runRow(runId);
        if (run) {
          // Finding 5: release held leases only; keep queued waits on other machines.
          this.#syncRunClock(runId);
          if (this.#hasParkedApproval(runId)) {
            if (run.work_id) this.#markWorkNeedsApproval(run.work_id);
            // A chat that waits for the owner gives its slot back too.
            else this.#scheduleWorkDispatch();
          }
          this.#emitWork(runId);
          this.ctx.waitUntil(
            this.#broker.releaseHeldScreenForRun(run.id, run.session_id).catch(() => undefined),
          );
        }
      },
      saveMemory: (input: {
        callId: string;
        text: string;
        kind: MemoryKind;
        scope: MemoryScope;
        replaces?: string;
        ownerRequest?: string;
        runId: string;
        sessionId: string;
      }) => this.#saveMemoryFromTool(input),
      forgetMemory: (input: { callId: string; id: string; runId: string; sessionId: string }) =>
        this.#forgetMemoryFromTool(input),
      proposeSoul: (input: {
        callId: string;
        text: string;
        runId: string;
        sessionId: string;
      }) => this.#proposeSoulFromTool(input),
      requestSecret: (input: SecretToolInput) => this.#requestSecretFromTool(input),
      stepApprovals: {
        resolveStepMachine: async (
          _run: ToolRun,
          machineHint?: string,
        ): Promise<{ ok: true; id: string; name: string } | { ok: false; error: string }> => {
          const machines = await this.#hub().listMachinesForBot(this.botId);
          const active = machines.filter((m) => m.state === "active");
          if (active.length === 0) {
            return { ok: false, error: "No computer is available for this bot." };
          }
          if (machineHint && machineHint.trim()) {
            const needle = machineHint.trim().toLowerCase();
            const found = active.find(
              (m) => m.id.toLowerCase() === needle || m.name.toLowerCase() === needle,
            );
            if (!found) {
              return {
                ok: false,
                error: `Computer "${machineHint}" is not available. Choose one of: ${active.map((m) => m.name).join(", ")}.`,
              };
            }
            return { ok: true, id: found.id, name: found.name };
          }
          const bot = await this.#hub().getBot(this.botId).catch(() => null);
          if (bot?.pinnedMachineId) {
            const pinned = active.find((m) => m.id === bot.pinnedMachineId);
            if (pinned) return { ok: true, id: pinned.id, name: pinned.name };
          }
          if (active.length === 1) {
            return { ok: true, id: active[0]!.id, name: active[0]!.name };
          }
          return {
            ok: false,
            error: `Specify which computer this step is on. Available: ${active.map((m) => m.name).join(", ")}.`,
          };
        },
        createStepApproval: (input: {
          runId: string;
          sessionId: string;
          callId: string;
          machineId: string;
          machineName: string;
          stepKind: "pay" | "send" | "delete" | "account";
          question: string;
          target: string;
          argsSummary: string;
          argumentsJson: string;
          createdAt: number;
          expiresAt: number;
        }) =>
          this.#hub().createApproval({
            runId: input.runId,
            botId: this.botId,
            machineId: input.machineId,
            toolName: "ask_owner_first",
            argsSummary: input.argsSummary,
            createdAt: input.createdAt,
            expiresAt: input.expiresAt,
            kind: "step",
            stepKind: input.stepKind,
            connectorName: input.machineName,
            sessionId: input.sessionId,
            callId: input.callId,
            argumentsJson: input.argumentsJson,
          }),
        grantFromOwnerWords: (input: {
          run: ToolRun;
          callId: string;
          quote: string;
          argsSummary: string;
          step: StepApprovalArguments;
        }) => this.#grantFromOwnerWords(input),
        grantFromOutlawMode: (input: {
          run: ToolRun;
          callId: string;
          argsSummary: string;
          step: StepApprovalArguments;
        }) =>
          this.#hub().grantStepFromOutlawMode({
            runId: input.run.id,
            botId: this.botId,
            sessionId: input.run.sessionId,
            callId: input.callId,
            machineId: input.step.machineId,
            machineName: input.step.machineName,
            argsSummary: input.argsSummary,
            step: input.step,
          }),
        stepApp: (run: ToolRun, machineId: string, kind: StepKind, target: string) =>
          this.#hub().appOfStep({ botId: this.botId, runId: run.id, machineId, kind, target }),
        getApproval: (approvalId: string) => this.#hub().getApproval(approvalId),
        expireApproval: (approvalId: string, resolvedAt: number) =>
          this.#hub()
            .resolveApproval(approvalId, { status: "expired", resolvedAt })
            .catch(() => null),
        cancelApproval: (approvalId: string, resolvedAt: number) =>
          this.#hub()
            .cancelStepApproval(approvalId, resolvedAt)
            .catch(() => null),
        activateStepGrant: (approvalId: string) => this.#hub().activateStepGrant(approvalId),
        rememberStepApproval: (input: {
          approvalId: string;
          taskId: number;
          runId: string;
          callId: string;
        }) => {
          this.ctx.storage.sql.exec(
            `INSERT OR REPLACE INTO bot_step_approvals
               (approval_id, task_id, run_id, call_id, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            input.approvalId,
            input.taskId as unknown as number,
            input.runId,
            input.callId,
            this.#now(),
          );
          this.#syncRunClock(input.runId);
          this.#emitWork(input.runId);
        },
        forgetStepApproval: (approvalId: string) => {
          const row = this.ctx.storage.sql
            .exec<{ run_id: string }>(
              "SELECT run_id FROM bot_step_approvals WHERE approval_id = ?",
              approvalId,
            )
            .toArray()[0];
          this.ctx.storage.sql.exec(
            "DELETE FROM bot_step_approvals WHERE approval_id = ?",
            approvalId,
          );
          if (row) {
            this.#syncRunClock(row.run_id);
            this.#emitWork(row.run_id);
          }
        },
        appendApprovalEvent: (kind: "requested" | "resolved", approval: ApiApproval) =>
          this.#emitApprovalEvent(kind, approval),
        approvalTtlMs: () => this.#approvalTtlMs(),
      },
      registerRunImage: (input: RegisterRunImageInput) => this.#runImages.add(input),
      getRunImage: (runId: string, id: string) => this.#runImages.get(runId, id),
      registerRunArtifact: (input: RegisterRunArtifactInput) =>
        this.#runArtifacts.add(input),
      getRunArtifact: (runId: string, id: string, sessionId: string) =>
        this.#runArtifacts.get(runId, id, sessionId),
      historyHygieneOptions: (runId: string) => this.#historyHygieneOptions(runId),
      clearedToolResultIds: (sessionId: string) =>
        this.#readPrefix(sessionId)?.clearedToolResultIds ?? [],
      markToolResultsCleared: (sessionId: string, toolCallIds: readonly string[]) => {
        const prefix = this.#readPrefix(sessionId);
        if (!prefix) return;
        const known = new Set(prefix.clearedToolResultIds);
        let changed = false;
        for (const id of toolCallIds) {
          if (!known.has(id)) {
            known.add(id);
            prefix.clearedToolResultIds.push(id);
            changed = true;
          }
        }
        if (changed) this.#writePrefix(sessionId, prefix);
      },
      showImage: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        imageId: string;
        caption?: string;
      }) => this.#showImageFromTool(input),
      saveSharedFile: (input: SaveSharedFileInput) =>
        saveSharedFile(this.ctx.storage.sql, { ...input, createdAt: this.#now() }),
      showAudio: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        fileId: string;
        title?: string;
      }) => this.#showAudioFromTool(input),
      createRoutineFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        name: string;
        prompt: string;
        schedule: unknown;
        timeZone?: string;
        runIn?: import("@tinybots/protocol").ApiRoutineRunIn;
        ownerTimeZone: string;
      }) => this.#createRoutineFromTool(input),
      listRoutinesFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        ownerTimeZone: string;
      }) => this.#listRoutinesFromTool(input),
      updateRoutineFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        id: string;
        name?: string;
        prompt?: string;
        schedule?: unknown;
        timeZone?: string;
        enabled?: boolean;
        ownerTimeZone: string;
      }) => this.#updateRoutineFromTool(input),
      deleteRoutineFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        id: string;
      }) => this.#deleteRoutineFromTool(input),
      startWorkFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        timeZone: string;
        title: string;
        brief: string;
        executor?: WorkExecutor;
        whenDone?: WorkWhenDone;
      }) => this.#startWorkFromTool(input),
      readWorkFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        workId?: string;
      }) => this.#readWorkFromTool(input),
      controlWorkFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        workId: string;
        action: WorkControlAction;
      }) => this.#controlWorkFromTool(input),
      sendToWorkFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        workId: string;
        message: string;
        when: WorkMessageMode;
      }) => this.#sendToWorkFromTool(input),
      askOwnerFromTool: (input: {
        callId: string;
        runId: string;
        sessionId: string;
        workId: string;
        question: string;
      }) => this.#askOwnerFromTool(input),
    };
    this.#tools = createToolRegistry(toolDeps);
    this.#broker = new MachineBroker(
      this.botId,
      toolDeps,
      this.#liveHub<BrokerHub>(),
    );
    this.#connectors = new ConnectorRuntime(
      this.botId,
      {
        ...toolDeps,
        onBudgetWake: (runId: string) => this.#syncBudgetWaits(runId),
        recordToolCall: (input) => this.#recordToolCall({ ...input, connector: true }),
        appendApprovalEvent: (kind: "requested" | "resolved", approval: ApiApproval) =>
          this.#emitApprovalEvent(kind, approval),
        signalApprovalTask: async (
          taskId: number,
          approvalId: string,
          decision: ApiApprovalDecision,
        ): Promise<boolean> => {
          const remaining = Number(this.#getKv("test_approval_wake_fail") ?? "0");
          if (Number.isFinite(remaining) && remaining > 0) {
            this.#setKv("test_approval_wake_fail", String(remaining - 1));
            throw new Error("forced approval wake failure");
          }
          const result = await this.pi.signal(
            taskId as never,
            ApprovalSignal,
            approvalId,
            { decision },
          );
          return result === "delivered" || result === "duplicate";
        },
        approvalTtlMs: () => this.#approvalTtlMs(),
        connectorDeadlineMs: () => this.#connectorDeadlineMs(),
        sql: this.ctx.storage.sql,
      },
      this.#liveHub<ConnectorHub>(),
    );
    this.#registry.install(this.#tools.extension);

    this.pi = new PiHarness({
      defaults: {
        model: { provider: "tinybot-fake", id: "tinybot-fake" },
        thinkingLevel: "off",
      },
      harness: ({ storage, context, instrument }) =>
        Harness.open(
          storage,
          instrument({
            models: this.#models,
            registry: this.#registry,
            settings: {
              toolExecution: "parallel",
              retry: MODEL_RETRY,
            },
          }),
          context,
        ),
    });
    this.lifecycle = Lifecycle.install(this).use(this.pi);

    this.#gate = ctx.blockConcurrencyWhile(async () => {
      if (await this.#isDeleted()) {
        await this.#eraseAll();
        return;
      }
      await this.#prepareActiveRunModels();
      const activeRuns = this.#activeRunRows();
      this.#pruneStaleRunRows(activeRuns.map((run) => run.id));
      for (const activeRun of activeRuns) this.#restoreBudget(activeRun);
      for (const activeRun of activeRuns) await this.#prepareBrokerForRun(activeRun);
      await this.lifecycle.start();
      this.#started = true;
      await this.#recoverActiveRun();
      await this.#resumeAsyncJobs().catch(() => undefined);
      const reconcileRetry = await this.#connectors
        .reconcileParkedApprovals()
        .catch(() => true);
      const stepReconcileRetry = await this.#reconcileParkedStepApprovals().catch(() => true);
      if (reconcileRetry || stepReconcileRetry) this.#scheduleApprovalReconcile();
      await this.#sweepUnrecordedUsage();
      const keepReservations = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM bot_runs
           WHERE status IN ${ACTIVE_STATUSES}
              OR (usage_recorded = 0 AND usage_record_json IS NOT NULL)`,
        )
        .toArray()
        .map((row) => row.id);
      await this.#hub()
        .pruneUsageReservations({ botId: this.botId, activeRunIds: keepReservations })
        .catch(() => undefined);
      await this.#broker
        .clearStaleUsage(activeRuns.map((run) => run.id))
        .catch(() => undefined);
      await this.#broker
        .clearStaleScreenLeases(activeRuns.map((run) => run.id))
        .catch(() => undefined);
      this.#pruneStaleScreenWaits(activeRuns.map((run) => run.id));
    });
    // Deliver what a restart interrupted, once the gate is open: a turn started
    // while it is held would wait for the gate, and the gate for the turn.
    ctx.waitUntil(
      this.#gate
        .then(() => this.#resumeHubOutbox())
        .then(() => this.#flushUnknownResults())
        .then(() => this.#continueAfterUnknown())
        .then(() => this.#wakeAllPendingWorkOrigins())
        .catch(() => undefined),
    );
    ctx.waitUntil(this.#gate.then(() => this.#checkWorkWatch()).catch(() => undefined));
    ctx.waitUntil(this.#gate.then(() => this.#syncDream()).catch(() => undefined));
  }

  // -------------------------------------------------------------------------
  // Durable storage
  // -------------------------------------------------------------------------

  #ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS bot_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_sessions (
        hub_id TEXT PRIMARY KEY,
        pi_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        rich_json TEXT,
        rich_fallback_json TEXT,
        outcome_json TEXT,
        blocks_json TEXT,
        via TEXT,
        interaction_json TEXT,
        own_words_json TEXT,
        source_kind TEXT,
        run_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_messages_session
        ON bot_messages (session_id, created_at ASC, id ASC);
      CREATE TABLE IF NOT EXISTS bot_queued_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        text TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_queued_messages_session
        ON bot_queued_messages (session_id, seq ASC);
      CREATE TABLE IF NOT EXISTS bot_runs (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        session_title TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        status TEXT NOT NULL,
        stop_cause TEXT,
        paused INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        usage_before_json TEXT NOT NULL DEFAULT '{}',
        usage_per_conversation INTEGER NOT NULL DEFAULT 0,
        connection_id TEXT NOT NULL,
        connection_kind TEXT NOT NULL,
        model_id TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        origin TEXT NOT NULL DEFAULT 'chat',
        routine_id TEXT,
        routine_occurrence_key TEXT,
        routine_scheduled_for INTEGER,
        usage_recorded INTEGER NOT NULL DEFAULT 0,
        usage_record_json TEXT,
        retrying INTEGER NOT NULL DEFAULT 0,
        limit_reason TEXT,
        active_machine_id TEXT,
        active_machine_name TEXT,
        active_ms INTEGER,
        clock_started_at INTEGER,
        finished_at INTEGER,
        result_text TEXT,
        soul_hash TEXT,
        soul_version INTEGER
      );
      CREATE TABLE IF NOT EXISTS bot_routine_occurrences (
        occurrence_key TEXT PRIMARY KEY,
        routine_id TEXT NOT NULL,
        scheduled_for INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        run_id TEXT,
        data_json TEXT NOT NULL,
        call_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_events_run
        ON bot_events (run_id, event_type, seq);
      CREATE TABLE IF NOT EXISTS bot_agent_activity (
        call_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        run_id TEXT,
        session_id TEXT,
        machine_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (call_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_agent_activity_recent
        ON bot_agent_activity (created_at);
      CREATE INDEX IF NOT EXISTS idx_bot_agent_activity_run
        ON bot_agent_activity (run_id);
      CREATE TABLE IF NOT EXISTS bot_replies (
        message_id TEXT PRIMARY KEY,
        spec_json TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT,
        call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        output TEXT,
        machine_name TEXT,
        target TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_tool_calls_run
        ON bot_tool_calls (run_id, call_id, id);
      CREATE TABLE IF NOT EXISTS bot_images (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        message_id TEXT,
        call_id TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        byte_length INTEGER NOT NULL,
        caption TEXT,
        source_kind TEXT NOT NULL,
        source_label TEXT NOT NULL,
        data BLOB,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_images_session
        ON bot_images (session_id);
      CREATE INDEX IF NOT EXISTS idx_bot_images_run
        ON bot_images (run_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_bot_images_message
        ON bot_images (message_id, created_at ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_images_call
        ON bot_images (run_id, call_id);
      CREATE TABLE IF NOT EXISTS bot_attachments (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        message_id TEXT,
        queued_id TEXT,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        size INTEGER NOT NULL,
        width INTEGER,
        height INTEGER,
        data BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bot_attachments_session
        ON bot_attachments (session_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_bot_attachments_message
        ON bot_attachments (message_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_bot_attachments_queued
        ON bot_attachments (queued_id);
      CREATE TABLE IF NOT EXISTS bot_session_prefix (
        session_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        prefix_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_secret_notes (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        note TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS bot_unknown_outbox (
        call_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_unknown_notes (
        unknown_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        note TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS bot_parked_tools (
        run_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        task_id INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        PRIMARY KEY (run_id, call_id)
      );
      CREATE TABLE IF NOT EXISTS bot_step_approvals (
        approval_id TEXT PRIMARY KEY,
        task_id INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_step_approvals_run
        ON bot_step_approvals (run_id);
      CREATE TABLE IF NOT EXISTS bot_screen_waits (
        run_id               TEXT NOT NULL,
        machine_id           TEXT NOT NULL,
        machine_name         TEXT NOT NULL,
        call_id              TEXT NOT NULL,
        task_id              INTEGER NOT NULL,
        holder_bot_id        TEXT NOT NULL,
        holder_bot_name      TEXT NOT NULL,
        holder_session_id    TEXT NOT NULL,
        holder_session_title TEXT NOT NULL,
        expires_at           INTEGER NOT NULL,
        created_at           INTEGER NOT NULL,
        PRIMARY KEY (run_id, call_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bot_screen_waits_run_machine
        ON bot_screen_waits (run_id, machine_id);
      CREATE TABLE IF NOT EXISTS bot_async_jobs (
        call_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id INTEGER NOT NULL,
        machine_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        folder_key TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_async_jobs_run
        ON bot_async_jobs (run_id);
      CREATE TABLE IF NOT EXISTS bot_folder_waits (
        call_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id INTEGER NOT NULL,
        blocking_call_id TEXT NOT NULL,
        machine_id TEXT NOT NULL,
        folder_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bot_folder_waits_blocking
        ON bot_folder_waits (blocking_call_id);
      CREATE TABLE IF NOT EXISTS bot_viewers (
        device_id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_script_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_model_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        request_json TEXT NOT NULL
      );
    `);
    ensureArtifactSchema(this.ctx.storage.sql);
    ensureFileSchema(this.ctx.storage.sql);
    ensureWorkSchema(this.ctx.storage.sql);
    // Additive migration for objects created by the first Bot DO version.
    for (const statement of [
      "ALTER TABLE bot_messages ADD COLUMN outcome_json TEXT",
      "ALTER TABLE bot_messages ADD COLUMN rich_fallback_json TEXT",
      "ALTER TABLE bot_messages ADD COLUMN blocks_json TEXT",
      "ALTER TABLE bot_messages ADD COLUMN via TEXT",
      "ALTER TABLE bot_messages ADD COLUMN interaction_json TEXT",
      "ALTER TABLE bot_messages ADD COLUMN own_words_json TEXT",
      "ALTER TABLE bot_messages ADD COLUMN source_kind TEXT",
      "ALTER TABLE bot_queued_messages ADD COLUMN attachment_ids_json TEXT",
      "ALTER TABLE bot_runs ADD COLUMN source_kind TEXT",
      "ALTER TABLE bot_unknown_notes ADD COLUMN blocked_at INTEGER",
      "ALTER TABLE bot_runs ADD COLUMN connection_id TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE bot_runs ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'",
      "ALTER TABLE bot_events ADD COLUMN call_id TEXT",
      "ALTER TABLE bot_tool_calls ADD COLUMN machine_name TEXT",
      "ALTER TABLE bot_runs ADD COLUMN origin TEXT NOT NULL DEFAULT 'chat'",
      "ALTER TABLE bot_runs ADD COLUMN routine_id TEXT",
      "ALTER TABLE bot_runs ADD COLUMN routine_occurrence_key TEXT",
      "ALTER TABLE bot_runs ADD COLUMN routine_scheduled_for INTEGER",
      "ALTER TABLE bot_runs ADD COLUMN usage_recorded INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE bot_runs ADD COLUMN usage_record_json TEXT",
      "ALTER TABLE bot_runs ADD COLUMN retrying INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE bot_runs ADD COLUMN limit_reason TEXT",
      "ALTER TABLE bot_runs ADD COLUMN usage_per_conversation INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE bot_runs ADD COLUMN active_machine_id TEXT",
      "ALTER TABLE bot_runs ADD COLUMN active_machine_name TEXT",
      "ALTER TABLE bot_tool_calls ADD COLUMN target TEXT",
      "ALTER TABLE bot_runs ADD COLUMN active_ms INTEGER",
      "ALTER TABLE bot_runs ADD COLUMN clock_started_at INTEGER",
      "ALTER TABLE bot_runs ADD COLUMN finished_at INTEGER",
      "ALTER TABLE bot_runs ADD COLUMN result_text TEXT",
      "ALTER TABLE bot_runs ADD COLUMN soul_hash TEXT",
      "ALTER TABLE bot_runs ADD COLUMN soul_version INTEGER",
      "ALTER TABLE bot_runs ADD COLUMN stop_cause TEXT",
      "ALTER TABLE bot_async_jobs ADD COLUMN folder_key TEXT",
      "ALTER TABLE bot_messages ADD COLUMN tool_use_json TEXT",
    ]) {
      try {
        this.ctx.storage.sql.exec(statement);
      } catch {
        // Column already exists.
      }
    }
    this.#migrateParkedTools();
    this.#migrateRunClocks();
    this.ctx.storage.sql.exec(DREAM_INDEX_SQL);
    if (!this.#getKv("dream_state")) {
      this.#setKv("dream_state", JSON.stringify(firstDreamState(this.ctx.storage.sql)));
    }
  }

  /**
   * Runs from before active time was recorded. A running one has been active
   * since it started and a paused one until it was last touched; a finished one
   * keeps an unknown active time, because earlier pauses were never stored.
   */
  #migrateRunClocks(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      `UPDATE bot_runs SET
         active_ms = CASE WHEN paused = 1 THEN MAX(0, updated_at - started_at) ELSE 0 END,
         clock_started_at = CASE WHEN paused = 1 THEN NULL ELSE started_at END
       WHERE active_ms IS NULL AND status IN ${ACTIVE_STATUSES}`,
    );
    sql.exec(
      `UPDATE bot_runs SET finished_at = updated_at
       WHERE finished_at IS NULL AND status NOT IN ${ACTIVE_STATUSES}`,
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_bot_runs_finished ON bot_runs (finished_at DESC, id DESC)",
    );
  }

  /**
   * Older Bot DOs parked tools with task_id as the only primary key, so two
   * concurrent chats with the same model tool-call id could overwrite or
   * clear each other. Rebuild once, preserving existing single-run rows.
   */
  #migrateParkedTools(): void {
    const columns = this.ctx.storage.sql
      .exec<{ name: string; pk: number }>("PRAGMA table_info(bot_parked_tools)")
      .toArray();
    const primaryKey = columns
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    if (primaryKey.join(",") === "run_id,call_id") return;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has("call_id") || !names.has("task_id") || !names.has("tool_name")) return;
    const runExpr = names.has("run_id") ? "run_id" : "''";
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS bot_parked_tools_v2 (
          run_id TEXT NOT NULL,
          call_id TEXT NOT NULL,
          task_id INTEGER NOT NULL,
          tool_name TEXT NOT NULL,
          PRIMARY KEY (run_id, call_id)
        );
        INSERT OR REPLACE INTO bot_parked_tools_v2 (run_id, call_id, task_id, tool_name)
          SELECT ${runExpr}, call_id, task_id, tool_name FROM bot_parked_tools;
        DROP TABLE bot_parked_tools;
        ALTER TABLE bot_parked_tools_v2 RENAME TO bot_parked_tools;
      `);
    });
  }

  /** Remove per-run rows that cannot belong to a currently active run. */
  #pruneStaleRunRows(activeRunIds: readonly string[]): void {
    if (activeRunIds.length === 0) {
      this.ctx.storage.sql.exec("DELETE FROM bot_parked_tools");
      return;
    }
    const placeholders = activeRunIds.map(() => "?").join(",");
    this.ctx.storage.sql.exec(
      `DELETE FROM bot_parked_tools WHERE run_id NOT IN (${placeholders})`,
      ...activeRunIds,
    );
  }

  #getKv(key: string): string | undefined {
    return this.ctx.storage.sql
      .exec<{ v: string }>("SELECT v FROM bot_kv WHERE k = ?", key)
      .toArray()[0]?.v;
  }

  #setKv(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO bot_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      key,
      value,
    );
  }

  #deleteKv(key: string): void {
    this.ctx.storage.sql.exec("DELETE FROM bot_kv WHERE k = ?", key);
  }

  #readPrefix(sessionId: string): FrozenConversationPrefix | null {
    const row = this.ctx.storage.sql
      .exec<{ prefix_json: string }>(
        "SELECT prefix_json FROM bot_session_prefix WHERE session_id = ?",
        sessionId,
      )
      .toArray()[0];
    if (!row) return null;
    try {
      const parsed: unknown = JSON.parse(row.prefix_json);
      if (isValidFrozenPrefix(parsed)) {
        if (!Array.isArray(parsed.clearedToolResultIds)) parsed.clearedToolResultIds = [];
        return parsed;
      }
    } catch {
      // Corrupt snapshot: rebuild it on this run.
    }
    this.ctx.storage.sql.exec("DELETE FROM bot_session_prefix WHERE session_id = ?", sessionId);
    return null;
  }

  #writePrefix(sessionId: string, prefix: FrozenConversationPrefix): void {
    const now = this.#now();
    this.ctx.storage.sql.exec(
      `INSERT INTO bot_session_prefix (session_id, version, prefix_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         version = excluded.version,
         prefix_json = excluded.prefix_json,
         updated_at = excluded.updated_at`,
      sessionId,
      prefix.version,
      JSON.stringify(prefix),
      now,
      now,
    );
  }

  /** Explicit cache epoch: rebuild the conversation prefix on the next run. */
  async refreshSessionPrefix(botId: string, sessionId: string): Promise<void> {
    void botId;
    await this.#ensureReady();
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_session_prefix WHERE session_id = ?",
      sessionId,
    );
  }

  #historyHygieneOptions(runId: string): Partial<HistoryHygieneOptions> {
    const modelId = this.#runRow(runId)?.model_id;
    const model = this.#models.getModels().find((entry) => entry.id === modelId);
    const options: Partial<HistoryHygieneOptions> = {
      highWaterTokens: historyHighWaterTokens(model?.contextWindow),
    };
    const readNumber = (key: string): number | undefined => {
      const raw = this.#getKv(key);
      if (raw === undefined) return undefined;
      const value = Number(raw);
      return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
    };
    const highWaterTokens = readNumber("test_history_high_water_tokens");
    if (highWaterTokens !== undefined) options.highWaterTokens = highWaterTokens;
    const minClearTokens = readNumber("test_history_min_clear_tokens");
    if (minClearTokens !== undefined) options.minClearTokens = minClearTokens;
    const keepRecentToolPairs = readNumber("test_history_keep_recent_tool_pairs");
    if (keepRecentToolPairs !== undefined) options.keepRecentToolPairs = keepRecentToolPairs;
    const bulkyResultMinBytes = readNumber("test_history_bulky_min_bytes");
    if (bulkyResultMinBytes !== undefined) options.bulkyResultMinBytes = bulkyResultMinBytes;
    return options;
  }

  async setHistoryHygieneForTests(
    input: {
      highWaterTokens?: number;
      minClearTokens?: number;
      keepRecentToolPairs?: number;
      bulkyResultMinBytes?: number;
    } | null,
  ): Promise<void> {
    if (input === null) {
      this.#deleteKv("test_history_high_water_tokens");
      this.#deleteKv("test_history_min_clear_tokens");
      this.#deleteKv("test_history_keep_recent_tool_pairs");
      this.#deleteKv("test_history_bulky_min_bytes");
      return;
    }
    if (input.highWaterTokens !== undefined) {
      this.#setKv("test_history_high_water_tokens", String(input.highWaterTokens));
    }
    if (input.minClearTokens !== undefined) {
      this.#setKv("test_history_min_clear_tokens", String(input.minClearTokens));
    }
    if (input.keepRecentToolPairs !== undefined) {
      this.#setKv("test_history_keep_recent_tool_pairs", String(input.keepRecentToolPairs));
    }
    if (input.bulkyResultMinBytes !== undefined) {
      this.#setKv("test_history_bulky_min_bytes", String(input.bulkyResultMinBytes));
    }
  }

  #hub(): ReturnType<typeof getHub> {
    return getHub(this.env);
  }

  /** Routes each call through a fresh Hub stub so a Hub restart is retried. */
  #liveHub<T extends object>(): T {
    return new Proxy({} as T, {
      get: (_target, property) => {
        const hub = this.#hub() as unknown as Record<PropertyKey, unknown>;
        const value = hub[property];
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const fresh = this.#hub() as unknown as Record<PropertyKey, unknown>;
          const method = fresh[property] as (...methodArgs: unknown[]) => unknown;
          return method(...args);
        };
      },
    });
  }

  #now(): number {
    return Date.now();
  }

  #approvalTtlMs(): number {
    const raw = this.#getKv("approval_ttl_ms");
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value > 0 ? value : APPROVAL_TTL_MS;
  }

  #connectorDeadlineMs(): number {
    const raw = this.#getKv("connector_deadline_ms");
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value > 0 ? value : 60_000;
  }

  #emitApprovalEvent(kind: "requested" | "resolved", approval: ApiApproval): void {
    const type = kind === "requested" ? "approval.requested" : "approval.resolved";
    const existing = this.ctx.storage.sql
      .exec<{ seq: number; data_json: string }>(
        "SELECT seq, data_json FROM bot_events WHERE event_type = ? AND call_id = ? ORDER BY seq DESC LIMIT 1",
        type,
        approval.id,
      )
      .toArray();
    if (existing.length > 0) {
      // Allow a second approval.resolved for step approvals once grantExpiresAt is populated (item 6).
      const canUpdateGrant =
        type === "approval.resolved" &&
        approval.kind === "step" &&
        approval.step?.grantExpiresAt != null &&
        (!existing[0]!.data_json.includes(`"grantExpiresAt":${approval.step.grantExpiresAt}`) ||
          // A receipt for the owner's own words also says how it ended.
          (approval.step.ownerWords !== undefined &&
            !existing[0]!.data_json.includes(`"result":${JSON.stringify(approval.step.result)}`)));
      if (!canUpdateGrant) return;
    }
    this.#appendEvent(
      type,
      {
        sessionId: approval.sessionId,
        runId: approval.runId,
        approval,
      },
      approval.id,
    );
    this.#emitWork(approval.runId);
  }

  // -------------------------------------------------------------------------
  // Lifecycle / recovery
  // -------------------------------------------------------------------------

  /** Asks the Hub. When it can not answer, the bot starts as usual. */
  async #isDeleted(): Promise<boolean> {
    if (!this.botId) return false;
    return await this.#hub().isBotDeleted(this.botId).catch(() => false);
  }

  /** Chats, images, artifacts, Work, saved prompts and the alarm: all of it. */
  async #eraseAll(): Promise<void> {
    this.#erased = true;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.sync();
  }

  /**
   * Called by the Hub after it deleted this bot. Only the Hub's own record counts,
   * so a wrong call can not erase a bot that exists.
   */
  async eraseStorage(): Promise<void> {
    if (this.#erased) return this.#eraseAll();
    if (!(await this.#isDeleted())) throw new Error("This bot was not deleted.");
    // Stop work on computers and save its cost first, but do not wait for long.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(this.#activeRunRows().map((run) => this.#stopAndWaitForSession(run.session_id))),
      new Promise((resolve) => {
        timer = setTimeout(resolve, ERASE_STOP_WAIT_MS);
      }),
    ]).catch(() => undefined);
    clearTimeout(timer);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.close(1000, "bot_deleted");
      } catch {
        // Socket may already be closing.
      }
    }
    await this.#eraseAll();
    // Drops timers and unfinished work with the memory of this object.
    setTimeout(() => this.ctx.abort("bot_deleted"), 0);
  }

  async #ensureReady(): Promise<void> {
    if (this.#erased) throw new Error(BOT_DELETED_ERROR);
    if (!this.#started) {
      await this.lifecycle.start();
      this.#started = true;
    }
    this.#resumeHubOutbox();
  }

  /**
   * A restart loses the in-memory flush promise and retry timer while
   * unforwarded events stay in bot_events behind hub_forward_seq. Resume the
   * outbox on the first wake so a missed run.finished is never stranded.
   */
  #resumeHubOutbox(): void {
    if (this.#hubOutboxResumed) return;
    this.#hubOutboxResumed = true;
    this.#scheduleHubFlush();
  }

  async #prepareActiveRunModels(): Promise<void> {
    const runs = this.#activeRunRows();
    if (runs.length === 0) return;
    if (this.#getKv("test_mode") === "1") {
      this.#models.clearProviders();
      this.#models.setProvider(this.#faux.provider);
      return;
    }
    for (const run of runs) {
      const recoverySession = this.#piSession(run.session_id);
      if (recoverySession) await this.#bindProviderSessionForRun(run.id, recoverySession);
      if (!run.connection_id) {
        this.#recoveryBlockedReasons.set(run.id, "The model connection is missing.");
        continue;
      }
      try {
        const hub = this.#hub();
        const record = await hub.getModelConnection(run.connection_id);
        const secret = await hub.getModelConnectionSecret(run.connection_id);
        const checked = await checkConnection(record, this.#modelEnv(), secret, {
          modelId: run.model_id,
          skipProbe: true,
          store: hub,
        });
        if (!checked.ok) {
          this.#recoveryBlockedReasons.set(run.id, checked.blocked.message);
          continue;
        }
        await persistCheckedChatGptRefresh(hub, this.#modelEnv(), checked.connection);
        const runtime = createModelRuntime(checked.connection, this.#modelEnv(), {
          modelId: run.model_id,
          store: hub,
          onProviderError: (event) => this.#recordProviderError(run.bot_id, event),
        });
        const provider = runtime.models.getProviders()[0];
        if (!provider) {
          this.#recoveryBlockedReasons.set(
            run.id,
            "The model connection could not be rebuilt.",
          );
          continue;
        }
        this.#models.setProvider(provider);
      } catch {
        this.#recoveryBlockedReasons.set(
          run.id,
          "The model connection could not be rebuilt.",
        );
      }
    }
  }

  #scheduleApprovalReconcile(attempt = 0): void {
    if (this.#approvalReconcileTimer !== null) return;
    const delays = [100, 500, 2_000, 5_000, 15_000, 30_000];
    if (attempt >= delays.length) {
      console.warn(
        `Bot ${this.botId}: parked approval reconcile still failing; leaving rows for next startup`,
      );
      return;
    }
    this.#approvalReconcileTimer = setTimeout(() => {
      this.#approvalReconcileTimer = null;
      void (async () => {
        const retry = await this.#connectors
          .reconcileParkedApprovals()
          .catch(() => true);
        const stepRetry = await this.#reconcileParkedStepApprovals().catch(() => true);
        if (retry || stepRetry) this.#scheduleApprovalReconcile(attempt + 1);
      })();
    }, delays[attempt]!);
  }

  /**
   * Pre-existing active runs from before per-chat runs may lack an
   * operation_id, carry a bot-wide usage_before snapshot, or have an unset
   * conversation extension selection. Normalize those rows in place.
   */
  async #migrateActiveRunRow(run: RunRow): Promise<void> {
    if (!run.operation_id) {
      const session = this.ctx.storage.sql
        .exec<SessionRow>("SELECT * FROM bot_sessions WHERE hub_id = ?", run.session_id)
        .toArray()[0];
      if (session) {
        this.ctx.storage.sql.exec(
          "UPDATE bot_runs SET operation_id = ? WHERE id = ?",
          session.pi_id,
          run.id,
        );
        run.operation_id = session.pi_id;
      }
    }
    if (run.usage_per_conversation === 1) return;
    try {
      // Old single-run rows stored a bot-wide usage snapshot. At most one run
      // was active then, so other conversations' usage is global minus this
      // conversation; subtract it to get this conversation's starting point.
      const global = await this.#sumUsage();
      const conversation = run.operation_id
        ? await this.#sumUsage(run.operation_id)
        : { input: 0, output: 0, cacheRead: 0, costTotal: 0, providerCostTotal: 0 };
      const old = parseUsageTotals(run.usage_before_json);
      const other = {
        input: Math.max(0, global.input - conversation.input),
        output: Math.max(0, global.output - conversation.output),
        cacheRead: Math.max(0, global.cacheRead - conversation.cacheRead),
        costTotal: Math.max(0, global.costTotal - conversation.costTotal),
        providerCostTotal: Math.max(0, global.providerCostTotal - conversation.providerCostTotal),
      };
      // A legacy bot-wide snapshot always includes the other conversations'
      // usage. A snapshot below that (possible for runs started by the
      // intermediate per-chat branch before this flag existed) is already
      // per-conversation, so keep it intact.
      const metrics: Array<keyof UsageTotals> = [
        "input",
        "output",
        "cacheRead",
        "costTotal",
        "providerCostTotal",
      ];
      const looksBotWide = metrics.every((key) => old[key] + 1e-9 >= other[key]);
      const migrated: UsageTotals = looksBotWide
        ? {
            input: Math.max(0, old.input - other.input),
            output: Math.max(0, old.output - other.output),
            cacheRead: Math.max(0, old.cacheRead - other.cacheRead),
            costTotal: Math.max(0, old.costTotal - other.costTotal),
            providerCostTotal: Math.max(0, old.providerCostTotal - other.providerCostTotal),
          }
        : old;
      const json = JSON.stringify(migrated);
      this.ctx.storage.sql.exec(
        "UPDATE bot_runs SET usage_before_json = ?, usage_per_conversation = 1 WHERE id = ?",
        json,
        run.id,
      );
      run.usage_before_json = json;
      run.usage_per_conversation = 1;
    } catch {
      // Keep the legacy row for the next recovery attempt.
    }
  }

  async #migrateRecoveredConversation(run: RunRow, piSession: PiSession): Promise<void> {
    try {
      const selected = [
        this.#tools.extension,
        this.#registry.snapshot().extension(brokerExtensionName(run.id)),
        this.#registry.snapshot().extension(connectorExtensionName(run.id)),
      ].filter((extension): extension is Extension => extension !== undefined);
      if (selected.length === 0) return;
      const conversation = await this.pi.conversation(piSession.id);
      if (!conversation) return;
      await conversation.configure({ extensions: selected }, BACKGROUND_CONTEXT);
    } catch {
      // The default extension selection still covers legacy conversations;
      // the next run's configure retries this migration.
    }
  }

  async #recoverActiveRun(): Promise<void> {
    if (this.#recovered) return;
    this.#recovered = true;
    for (const run of this.#activeRunRows()) {
      if (this.#loops.has(run.id)) continue;
      await this.#migrateActiveRunRow(run);
      const blockedReason = this.#recoveryBlockedReasons.get(run.id);
      if (blockedReason) {
        await this.#finalizeRun(run.id, { status: "unanswered", reason: blockedReason });
        await this.#broker.endRun(run.id, run.session_id).catch(() => undefined);
        await this.#cancelRemainingAsyncJobs(run.id).catch(() => undefined);
        this.#connectors.endRun(run.id);
        this.#uninstallRunExtensions(run.id);
        this.#forgetRunCaches(run.id);
        continue;
      }
      const piSession = this.#piSession(run.session_id);
      if (!piSession) {
        await this.#finalizeRun(run.id, {
          status: "unanswered",
          reason: "The run was interrupted and could not be resumed.",
        });
        await this.#broker.endRun(run.id, run.session_id).catch(() => undefined);
        await this.#cancelRemainingAsyncJobs(run.id).catch(() => undefined);
        this.#connectors.endRun(run.id);
        this.#uninstallRunExtensions(run.id);
        this.#forgetRunCaches(run.id);
        continue;
      }
      await this.#prepareBrokerForRun(run);
      await this.#migrateRecoveredConversation(run, piSession);
      this.#trackRun(run, piSession);
      // A timeout decision can commit before Pi sees the abort.
      const budget = this.#mainChatBudgets.get(run.id);
      if (budget?.outcome && budget.deadline !== null && budget.deadline <= this.#now()) {
        this.#abortBudgetGeneration(run);
      }
      this.#syncBudgetWaits(run.id);
    }
    this.#scheduleWorkDispatch();
  }

  async #prepareBrokerForRun(run: RunRow): Promise<void> {
    try {
      const bot = await this.#hub().getBot(run.bot_id).catch(() => null);
      const baseReserved = this.#registry
        .snapshot()
        .tools()
        .filter(
          (entry) =>
            !isBrokerExtensionName(entry.extension.name) &&
            !isConnectorExtensionName(entry.extension.name),
        )
        .map((entry) => entry.tool.name);
      let prefix = this.#readPrefix(run.session_id);
      const workRow = run.work_id ? this.#workRow(run.work_id) : null;
      const lockedMachineId =
        workRow && workRow.target_machine_pinned === 1 ? workRow.target_machine_id : null;
      if (prefix && (prefix.broker.lockedMachineId ?? null) !== lockedMachineId) {
        prefix = null;
      }
      const supportsImages = this.#modelSupportsImagesForId(run.model_id);
      let brokerToolNames = this.#broker.toolNamesForRun(run.id);
      if (brokerToolNames.length === 0) {
        const setup = await this.#broker.prepareRunInput({
          runId: run.id,
          sessionId: run.session_id,
          pinnedMachineId: prefix ? prefix.broker.pinnedMachineId : (bot?.pinnedMachineId ?? null),
          lockedMachineId,
          noComputer: bot?.computerMode === "none",
          reservedToolNames: baseReserved,
          supportsImages,
          now: new Date(),
          frozen: prefix?.broker ?? null,
        });
        this.#registry.install(setup.extension);
        brokerToolNames = setup.modelToolNames;
      }
      if (!this.#connectors.isPrepared(run.id)) {
        const connectorSetup = await this.#connectors.prepareRunInput({
          runId: run.id,
          sessionId: run.session_id,
          reservedToolNames: [...baseReserved, ...brokerToolNames],
          supportsImages,
          now: new Date(),
          frozen: prefix?.connectors ?? null,
        });
        this.#registry.install(connectorSetup.extension);
      }
      this.#broker.restoreAsyncReservations();
    } catch {
      // Recovery continues; computer and connector tools fail closed if unavailable.
    }
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  async #ensureSession(hubSessionId: string, title: string): Promise<PiSession> {
    const existing = this.ctx.storage.sql
      .exec<SessionRow>("SELECT * FROM bot_sessions WHERE hub_id = ?", hubSessionId)
      .toArray()[0];
    if (existing) {
      this.ctx.storage.sql.exec(
        "UPDATE bot_sessions SET last_used_at = ? WHERE hub_id = ?",
        this.#now(),
        hubSessionId,
      );
      return this.pi.session(existing.pi_id);
    }
    const pending = this.#sessionPromises.get(hubSessionId);
    if (pending) return pending;
    const promise = (async () => {
      const session = await this.pi.sessions.create({
        agent: { model: { provider: "tinybot-fake", modelId: "tinybot-fake" } },
      });
      const now = this.#now();
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO bot_sessions (hub_id, pi_id, title, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)",
        hubSessionId,
        session.id,
        title,
        now,
        now,
      );
      const stored = this.ctx.storage.sql
        .exec<SessionRow>("SELECT * FROM bot_sessions WHERE hub_id = ?", hubSessionId)
        .toArray()[0]!;
      return this.pi.session(stored.pi_id);
    })();
    this.#sessionPromises.set(hubSessionId, promise);
    try {
      return await promise;
    } finally {
      this.#sessionPromises.delete(hubSessionId);
    }
  }

  #piSession(hubSessionId: string): PiSession | null {
    const row = this.ctx.storage.sql
      .exec<SessionRow>("SELECT * FROM bot_sessions WHERE hub_id = ?", hubSessionId)
      .toArray()[0];
    return row ? this.pi.session(row.pi_id) : null;
  }

  /** Public RPC used by the API when a Hub session is created. */
  async ensureSession(botId: string, sessionId: string, title: string): Promise<void> {
    void botId;
    await this.#ensureReady();
    await this.#ensureSession(sessionId, title);
  }

  async renameSession(botId: string, sessionId: string, title: string): Promise<void> {
    void botId;
    await this.#ensureReady();
    this.ctx.storage.sql.exec(
      "UPDATE bot_sessions SET title = ? WHERE hub_id = ?",
      title,
      sessionId,
    );
    const run = this.#activeRunRowForSession(sessionId);
    if (run) this.#emitWork(run.id);
  }

  /** Stops the chat's run and waits for it. False when it is still stopping. */
  async stopAndWait(
    botId: string,
    sessionId: string,
    cause: RunStopCause = "unexpected",
  ): Promise<boolean> {
    void botId;
    await this.#ensureReady();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.#stopAndWaitForSession(sessionId, cause).then(
          () => this.#activeRunRowForSession(sessionId) === null,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), DELETE_STOP_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async deleteSession(botId: string, sessionId: string): Promise<void> {
    void botId;
    await this.#ensureReady();
    this.ctx.storage.sql.exec("DELETE FROM bot_images WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec(
      `DELETE FROM bot_attachments
       WHERE session_id = ?
          OR message_id IN (SELECT id FROM bot_messages WHERE session_id = ?)
          OR queued_id IN (SELECT id FROM bot_queued_messages WHERE session_id = ?)`,
      sessionId,
      sessionId,
      sessionId,
    );
    this.ctx.storage.sql.exec("DELETE FROM bot_artifacts WHERE session_id = ?", sessionId);
    deleteSharedFilesForChat(this.ctx.storage.sql, sessionId);
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_replies WHERE message_id IN (SELECT id FROM bot_messages WHERE session_id = ?)",
      sessionId,
    );
    this.ctx.storage.sql.exec("DELETE FROM bot_messages WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec("DELETE FROM bot_queued_messages WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec("DELETE FROM bot_sessions WHERE hub_id = ?", sessionId);
    this.ctx.storage.sql.exec("DELETE FROM bot_session_prefix WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec("DELETE FROM bot_viewers WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec("DELETE FROM bot_secret_notes WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec("DELETE FROM bot_agent_activity WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_events WHERE event_type = 'agent.activity' AND json_extract(data_json, '$.sessionId') = ?",
      sessionId,
    );
    this.ctx.storage.sql.exec("DELETE FROM bot_unknown_notes WHERE session_id = ?", sessionId);
    this.ctx.storage.sql.exec("DELETE FROM bot_work_notes WHERE origin_session_id = ?", sessionId);
    // Deleting an origin chat clears origin_session_id on BotDO; Works survive.
    const orphanedWorks = this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM bot_work WHERE origin_session_id = ?", sessionId)
      .toArray();
    if (orphanedWorks.length > 0) {
      this.ctx.storage.sql.exec(
        "UPDATE bot_work SET origin_session_id = NULL WHERE origin_session_id = ?",
        sessionId,
      );
      for (const work of orphanedWorks) {
        this.#emitWorkV2(work.id);
      }
    }
    const sessionRuns = this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM bot_runs WHERE session_id = ?", sessionId)
      .toArray();
    for (const run of sessionRuns) {
      this.ctx.storage.sql.exec("DELETE FROM bot_parked_tools WHERE run_id = ?", run.id);
      this.ctx.storage.sql.exec("DELETE FROM connector_parked_approvals WHERE run_id = ?", run.id);
      this.ctx.storage.sql.exec("DELETE FROM bot_async_jobs WHERE run_id = ?", run.id);
      this.ctx.storage.sql.exec("DELETE FROM bot_folder_waits WHERE run_id = ?", run.id);
      this.ctx.storage.sql.exec(
        "DELETE FROM bot_events WHERE event_type = 'work.changed' AND run_id = ?",
        run.id,
      );
    }
    this.#appendEvent("work.removed", { sessionId });
    this.#runArtifacts.clearSession(sessionId);
  }

  async getActiveRun(botId: string): Promise<any> {
    void botId;
    await this.#ensureReady();
    return this.#activeRun();
  }

  /** Active runs for every chat of this bot, newest first. */
  async getActiveRuns(botId: string): Promise<ApiRun[]> {
    void botId;
    await this.#ensureReady();
    return this.#activeRuns();
  }

  // -------------------------------------------------------------------------
  // Messages, runs & events
  // -------------------------------------------------------------------------

  #insertMessage(input: {
    id?: string;
    sessionId: string;
    role: "user" | "assistant";
    text: string;
    /** Explicit creation time, for messages stored together in a known order. */
    createdAt?: number;
    blocks?: ReplyBlock[];
    via?: "button" | "form";
    formRef?: ApiFormRef;
    /** The owner's own words in `text`, when that is not simply all of it. */
    ownWords?: readonly string[];
    /** Where the message came from; omitted for assistant messages. */
    source?: SourceKind;
    toolUse?: ApiToolUse;
    runId?: string;
  }): ApiMessage {
    const id = input.id ?? `msg_${crypto.randomUUID()}`;
    // Messages in one chat are ordered by created_at. Keep it strictly
    // increasing even when several messages (a flushed queue, a very fast
    // reply) are stored within the same millisecond.
    const latestRow = this.ctx.storage.sql
      .exec<{ latest: number | null }>(
        "SELECT MAX(created_at) AS latest FROM bot_messages WHERE session_id = ?",
        input.sessionId,
      )
      .toArray()[0];
    const latest = latestRow ? latestRow.latest : null;
    const requested = input.createdAt ?? this.#now();
    const createdAt = latest !== null && requested <= latest ? latest + 1 : requested;
    this.ctx.storage.sql.exec(
      "INSERT INTO bot_messages (id, session_id, role, text, blocks_json, via, interaction_json, own_words_json, source_kind, outcome_json, tool_use_json, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
      id,
      input.sessionId,
      input.role,
      input.text,
      input.blocks === undefined ? null : JSON.stringify(input.blocks),
      input.via ?? null,
      input.formRef ? JSON.stringify(input.formRef) : null,
      input.ownWords ? JSON.stringify(input.ownWords) : null,
      input.source ?? null,
      input.toolUse ? JSON.stringify(input.toolUse) : null,
      input.runId ?? null,
      createdAt,
    );
    if (input.source === "owner_chat" || input.source === "owner_form_value") this.#syncDream();
    return {
      id,
      sessionId: input.sessionId,
      role: input.role,
      text: input.text,
      ...(input.blocks === undefined ? {} : { blocks: input.blocks }),
      ...(input.via ? { via: input.via } : {}),
      ...(input.formRef ? { formRef: input.formRef } : {}),
      ...(input.toolUse ? { toolUse: input.toolUse } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      createdAt,
    };
  }

  /**
   * Images and attachments of every message in one chat, grouped by message
   * id. Two SELECTs per table per read (constant), replacing the two
   * per-message lookups that made history reads 1 + 2N statements. Only
   * metadata is read; image bytes never leave SQLite. Media of other chats is
   * excluded through the session's message ids.
   */
  #messageMediaForSession(sessionId: string): MessageMedia {
    const images = new Map<string, ApiImage[]>();
    const attachments = new Map<string, ApiAttachment[]>();
    const imageRows = this.ctx.storage.sql
      .exec<ImageRow & { removed: number; message_id: string }>(
        `SELECT id, message_id, mime_type, width, height, caption, source_kind, source_label, created_at,
                data IS NULL AS removed
         FROM bot_images
         WHERE message_id IN (SELECT id FROM bot_messages WHERE session_id = ?)
         ORDER BY created_at ASC, rowid ASC`,
        sessionId,
      )
      .toArray();
    for (const row of imageRows) {
      const image: ApiImage = {
        ...this.#imageRowToApi(row),
        ...(row.removed === 1 ? { removed: true as const } : {}),
      };
      const list = images.get(row.message_id);
      if (list) list.push(image);
      else images.set(row.message_id, [image]);
    }
    const attachmentRows = this.ctx.storage.sql
      .exec<AttachmentMetaRow & { message_id: string }>(
        `SELECT id, session_id, message_id, queued_id, name, mime_type, kind, size,
                width, height, created_at, expires_at
         FROM bot_attachments
         WHERE message_id IN (SELECT id FROM bot_messages WHERE session_id = ?)
         ORDER BY created_at ASC, rowid ASC`,
        sessionId,
      )
      .toArray();
    for (const row of attachmentRows) {
      const attachment = this.#attachmentMeta(row);
      const list = attachments.get(row.message_id);
      if (list) list.push(attachment);
      else attachments.set(row.message_id, [attachment]);
    }
    return { images, attachments };
  }

  #messageRow(row: MessageRow, media?: MessageMedia): ApiMessage {
    const images = media ? media.images.get(row.id) ?? [] : this.#imagesForMessage(row.id);
    const attachments = media ? media.attachments.get(row.id) ?? [] : this.#attachmentsForMessage(row.id);
    return {
      id: row.id,
      sessionId: row.session_id,
      role: row.role as "user" | "assistant",
      text: row.text,
      ...(images.length > 0 ? { images } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(row.blocks_json ? { blocks: JSON.parse(row.blocks_json) as ReplyBlock[] } : {}),
      ...(row.via === "button" || row.via === "form" ? { via: row.via } : {}),
      ...(row.interaction_json
        ? { formRef: JSON.parse(row.interaction_json) as ApiFormRef }
        : {}),
      ...(row.rich_json ? { rich: JSON.parse(row.rich_json) as unknown } : {}),
      ...(row.rich_fallback_json
        ? { richFallback: JSON.parse(row.rich_fallback_json) as { raw: string; reason?: string } }
        : {}),
      ...(row.outcome_json ? { outcome: JSON.parse(row.outcome_json) as ApiMessageOutcome } : {}),
      ...(row.tool_use_json ? { toolUse: JSON.parse(row.tool_use_json) as ApiToolUse } : {}),
      ...(row.run_id ? { runId: row.run_id } : {}),
      createdAt: row.created_at,
    };
  }

  /**
   * Usage records for every finished run of a chat, keyed by run id. One query
   * per read keeps history and paging free of per-message lookups.
   */
  #messageUsageByRun(sessionId: string): Map<string, ApiMessageUsage> {
    const usages = new Map<string, ApiMessageUsage>();
    try {
      const rows = this.ctx.storage.sql
        .exec<{
          id: string;
          started_at: number;
          finished_at: number | null;
          active_ms: number | null;
          clock_started_at: number | null;
          usage_record_json: string | null;
        }>(
          `SELECT id, started_at, finished_at, active_ms, clock_started_at, usage_record_json
             FROM bot_runs
            WHERE session_id = ? AND finished_at IS NOT NULL`,
          sessionId,
        )
        .toArray();
      for (const row of rows) {
        const usage = messageUsageFromRun({
          snapshot: parseUsageSnapshot(row.usage_record_json),
          startedAt: row.started_at,
          finishedAt: row.finished_at,
          activeMs: storedRunActiveMs(row),
        });
        if (usage) usages.set(row.id, usage);
      }
    } catch {
      // Usage is optional decoration on a message; never fail history over it.
    }
    return usages;
  }

  /** One stored message plus the usage of the run that wrote it, if any. */
  #messageWithUsage(
    row: MessageRow,
    usages: Map<string, ApiMessageUsage>,
    media?: MessageMedia,
  ): ApiMessage {
    const message = this.#messageRow(row, media);
    const usage = row.role === "assistant" && row.run_id ? usages.get(row.run_id) : undefined;
    if (usage) message.usage = usage;
    return message;
  }

  #insertEventRow(
    type: ApiEvent["type"],
    data: Record<string, unknown>,
    callId?: string,
  ): ApiEvent {
    const at = this.#now();
    const runId =
      typeof data.runId === "string"
        ? data.runId
        : typeof data.run === "object" && data.run !== null && typeof (data.run as { id?: unknown }).id === "string"
          ? ((data.run as { id: string }).id)
          : null;
    this.ctx.storage.sql.exec(
      "INSERT INTO bot_events (event_type, run_id, data_json, call_id, created_at) VALUES (?, ?, ?, ?, ?)",
      type,
      runId,
      JSON.stringify({ type, ...data }),
      callId ?? null,
      at,
    );
    const seq = this.ctx.storage.sql
      .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
      .toArray()[0]!.id;
    return { seq, botId: this.botId, at, type, ...data } as unknown as ApiEvent;
  }

  #publishEvent(event: ApiEvent): void {
    this.#broadcast(event);
    if (this.#getKv("app_watch") === "1") {
      this.#hubPendingEvents.push(event);
      this.#scheduleHubFlush();
    }
  }

  #isWorkSession(sessionId: string): boolean {
    if (this.#workSessionIds.has(sessionId)) return true;
    const found = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM bot_work WHERE thread_session_id = ? AND source != 'schedule' LIMIT 1",
        sessionId,
      )
      .toArray()[0];
    if (found) {
      this.#workSessionIds.add(sessionId);
      return true;
    }
    return false;
  }

  #shouldSuppressWorkSessionEvent(
    type: ApiEvent["type"],
    data: Record<string, unknown>,
  ): boolean {
    if (!type.startsWith("session.") && !type.startsWith("run.")) return false;
    if (typeof data.sessionId === "string" && this.#isWorkSession(data.sessionId)) return true;
    if (typeof data.runId === "string" && Boolean(this.#runRow(data.runId)?.work_id)) return true;
    return false;
  }

  #appendEvent(
    type: ApiEvent["type"],
    data: Record<string, unknown>,
    callId?: string,
  ): ApiEvent {
    if (this.#shouldSuppressWorkSessionEvent(type, data)) {
      return {
        seq: this.#lastSeq(),
        botId: this.botId,
        at: this.#now(),
        type,
        ...data,
      } as unknown as ApiEvent;
    }
    const event = this.#insertEventRow(type, data, callId);
    this.#publishEvent(event);
    return event;
  }

  #listEventRows(after: number, limit?: number): ApiEvent[] {
    const rows =
      limit === undefined
        ? this.ctx.storage.sql
            .exec<EventRow & { created_at: number }>(
              "SELECT seq, data_json, created_at FROM bot_events WHERE seq > ? ORDER BY seq ASC",
              after,
            )
            .toArray()
        : this.ctx.storage.sql
            .exec<EventRow & { created_at: number }>(
              "SELECT seq, data_json, created_at FROM bot_events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
              after,
              limit,
            )
            .toArray();
    return rows.map((row) => {
      const data = JSON.parse(row.data_json) as Record<string, unknown>;
      return { seq: row.seq, botId: this.botId, at: row.created_at, ...data } as unknown as ApiEvent;
    });
  }

  /**
   * Persist one normalized ACP activity event for a local-agent call and publish
   * it on the bot event stream. Idempotent by (callId, seq) so node replay after
   * reconnect never duplicates rows or live events.
   */
  async recordAgentEvent(machineId: string, frame: CallEventFrame): Promise<{ ok: boolean }> {
    await this.#ensureReady();
    const callId = frame.id;
    const toolCall = this.ctx.storage.sql
      .exec<{ run_id: string | null }>(
        "SELECT run_id FROM bot_tool_calls WHERE call_id = ? AND run_id IS NOT NULL ORDER BY id DESC LIMIT 1",
        callId,
      )
      .toArray()[0];
    let runId = toolCall?.run_id ?? null;
    if (!runId) {
      const job = this.ctx.storage.sql
        .exec<{ run_id: string }>("SELECT run_id FROM bot_async_jobs WHERE call_id = ?", callId)
        .toArray()[0];
      runId = job?.run_id ?? null;
    }
    if (!runId) return { ok: false };
    // Runs outlive a deleted chat, so also require the chat itself: a late event
    // from the computer must not bring back activity that deleteSession removed.
    const run = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        `SELECT r.session_id FROM bot_runs r
         JOIN bot_sessions s ON s.hub_id = r.session_id
         WHERE r.id = ?`,
        runId,
      )
      .toArray()[0];
    if (!run) return { ok: false };
    const inserted = this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO bot_agent_activity
         (call_id, seq, ts, event_json, run_id, session_id, machine_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      callId,
      frame.seq,
      frame.ts,
      JSON.stringify(frame.event),
      runId,
      run.session_id,
      machineId,
      this.#now(),
    );
    if (inserted.rowsWritten === 0) return { ok: true };
    this.#appendEvent(
      "agent.activity",
      {
        sessionId: run.session_id,
        runId,
        callId,
        machineId,
        activitySeq: frame.seq,
        ts: frame.ts,
        event: frame.event,
      },
      callId,
    );
    return { ok: true };
  }

  /**
   * Materialized replay of live local-agent calls for reload/reconnect.
   *
   * Default mode is bounded (P1-3): only calls that are still active (their run
   * has not finished) or, with `updatedSince`, calls that received an event
   * at or after that millisecond timestamp (inclusive `>=` so events finishing
   * in the same millisecond as the last seen event are never missed; clients
   * merge idempotently by `(callId, seq)`) are considered, at most `maxCalls`
   * of them. Each call keeps the newest events that fit `maxEventsPerCall` and
   * `maxBytesPerCall` (encoded JSON), plus the call's first `started` event so
   * the replay keeps its runtime/agent identity; such a snapshot is marked
   * `truncated: true`. Live updates keep arriving as `agent.activity` WS
   * events without any replay.
   *
   * `full: true` is the explicit legacy entry (export/debug/old callers): the
   * 20 most recently updated calls with every event, unbounded.
   */
  async listAgentActivity(
    botId: string,
    options: {
      full?: boolean;
      updatedSince?: number;
      maxCalls?: number;
      maxEventsPerCall?: number;
      maxBytesPerCall?: number;
    } = {},
  ): Promise<
    Array<{
      callId: string;
      sessionId: string;
      runId: string | null;
      machineId: string;
      updatedAt: number;
      events: Array<{ seq: number; ts: number; event: unknown }>;
      truncated?: true;
    }>
  > {
    if (botId !== this.botId) return [];
    await this.#ensureReady();
    if (options.full === true) return this.#listAgentActivityFull();
    const maxCalls = boundedInt(
      options.maxCalls,
      1,
      AGENT_ACTIVITY_HARD_MAX_CALLS,
      AGENT_ACTIVITY_DEFAULT_MAX_CALLS,
    );
    const maxEvents = boundedInt(
      options.maxEventsPerCall,
      1,
      AGENT_ACTIVITY_HARD_MAX_EVENTS,
      AGENT_ACTIVITY_DEFAULT_MAX_EVENTS,
    );
    const maxBytes = boundedInt(
      options.maxBytesPerCall,
      512,
      AGENT_ACTIVITY_HARD_MAX_BYTES,
      AGENT_ACTIVITY_DEFAULT_MAX_BYTES,
    );
    const updatedSince =
      typeof options.updatedSince === "number" && Number.isFinite(options.updatedSince)
        ? Math.max(0, Math.floor(options.updatedSince))
        : null;

    // Candidates come from two bounded, indexed reads instead of grouping the
    // whole activity table: calls of unfinished runs, and (for incremental
    // refreshes) calls with a row at or after `updatedSince` (`>=` so terminal
    // events sharing a millisecond with the previous snapshot are not missed).
    // Ordering by updated_at DESC ensures strictly newer calls always outrank
    // same-ms calls, so repeated same-ms rows cannot starve `maxCalls` or stall
    // cursor progress.
    const candidates = new Map<string, { updatedAt: number; maxSeq: number }>();
    for (const row of this.ctx.storage.sql
      .exec<{ call_id: string; updated_at: number; max_seq: number }>(
        `SELECT call_id, MAX(created_at) AS updated_at, MAX(seq) AS max_seq
           FROM bot_agent_activity
          WHERE run_id IN (SELECT id FROM bot_runs WHERE finished_at IS NULL)
            AND session_id IN (SELECT hub_id FROM bot_sessions)
          GROUP BY call_id
          ORDER BY updated_at DESC, max_seq DESC, call_id ASC
          LIMIT ?`,
        maxCalls,
      )
      .toArray()) {
      candidates.set(row.call_id, { updatedAt: row.updated_at, maxSeq: row.max_seq });
    }
    if (updatedSince !== null) {
      for (const row of this.ctx.storage.sql
        .exec<{ call_id: string; updated_at: number; max_seq: number }>(
          `SELECT call_id, MAX(created_at) AS updated_at, MAX(seq) AS max_seq
             FROM bot_agent_activity
            WHERE created_at >= ?
              AND session_id IN (SELECT hub_id FROM bot_sessions)
            GROUP BY call_id
            ORDER BY updated_at DESC, max_seq DESC, call_id ASC
            LIMIT ?`,
          updatedSince,
          maxCalls,
        )
        .toArray()) {
        if (!candidates.has(row.call_id)) {
          candidates.set(row.call_id, { updatedAt: row.updated_at, maxSeq: row.max_seq });
        }
      }
    }
    const selected = [...candidates.entries()]
      .sort(
        (a, b) =>
          b[1].updatedAt - a[1].updatedAt ||
          b[1].maxSeq - a[1].maxSeq ||
          (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
      )
      .slice(0, maxCalls);
    const out: Array<{
      callId: string;
      sessionId: string;
      runId: string | null;
      machineId: string;
      updatedAt: number;
      events: Array<{ seq: number; ts: number; event: unknown }>;
      truncated?: true;
    }> = [];
    for (const [callId] of selected) {
      const snapshot = this.#readAgentActivityTail(callId, maxEvents, maxBytes);
      if (snapshot) out.push(snapshot);
    }
    return out;
  }

  /** Legacy unbounded replay: latest 20 calls with every stored event. */
  #listAgentActivityFull(): Array<{
    callId: string;
    sessionId: string;
    runId: string | null;
    machineId: string;
    updatedAt: number;
    events: Array<{ seq: number; ts: number; event: unknown }>;
  }> {
    const calls = this.ctx.storage.sql
      .exec<{ call_id: string }>(
        "SELECT a.call_id FROM bot_agent_activity a JOIN bot_sessions s ON s.hub_id = a.session_id GROUP BY a.call_id ORDER BY MAX(a.created_at) DESC LIMIT ?",
        AGENT_ACTIVITY_FULL_CALL_LIMIT,
      )
      .toArray();
    const out: Array<{
      callId: string;
      sessionId: string;
      runId: string | null;
      machineId: string;
      updatedAt: number;
      events: Array<{ seq: number; ts: number; event: unknown }>;
    }> = [];
    for (const { call_id } of calls) {
      const rows = this.ctx.storage.sql
        .exec<{
          seq: number;
          ts: number;
          event_json: string;
          run_id: string | null;
          session_id: string | null;
          machine_id: string;
          created_at: number;
        }>(
          "SELECT seq, ts, event_json, run_id, session_id, machine_id, created_at FROM bot_agent_activity WHERE call_id = ? ORDER BY seq ASC",
          call_id,
        )
        .toArray();
      const first = rows[0];
      if (!first?.session_id) continue;
      out.push({
        callId: call_id,
        sessionId: first.session_id,
        runId: first.run_id,
        machineId: first.machine_id,
        updatedAt: rows[rows.length - 1]!.created_at,
        events: rows.map((row) => ({
          seq: row.seq,
          ts: row.ts,
          event: JSON.parse(row.event_json) as unknown,
        })),
      });
    }
    return out;
  }

  /**
   * Newest events of one call within the event and byte caps. The query reads
   * at most `maxEvents + 1` rows, so a call with a huge backlog is never read
   * in full. When older events are omitted the first `started` event is kept
   * as a head so the client still learns runtime/agent/capabilities.
   */
  #readAgentActivityTail(
    callId: string,
    maxEvents: number,
    maxBytes: number,
  ): {
    callId: string;
    sessionId: string;
    runId: string | null;
    machineId: string;
    updatedAt: number;
    events: Array<{ seq: number; ts: number; event: unknown }>;
    truncated?: true;
  } | null {
    type ActivityRow = {
      seq: number;
      ts: number;
      event_json: string;
      run_id: string | null;
      session_id: string | null;
      machine_id: string;
      created_at: number;
    };
    const rowsDesc = this.ctx.storage.sql
      .exec<ActivityRow>(
        `SELECT seq, ts, event_json, run_id, session_id, machine_id, created_at
           FROM bot_agent_activity
          WHERE call_id = ?
          ORDER BY seq DESC
          LIMIT ?`,
        callId,
        maxEvents + 1,
      )
      .toArray();
    const newest = rowsDesc[0];
    if (!newest) return null;
    const byCount = rowsDesc.length > maxEvents;
    const tailDesc = byCount ? rowsDesc.slice(0, maxEvents) : rowsDesc;
    const keptDesc: ActivityRow[] = [];
    let bytes = 0;
    for (const row of tailDesc) {
      const size = encodedActivitySize(row.seq, row.ts, row.event_json);
      // Always keep the newest event, even if a single protocol-maximum
      // event is larger than the byte budget.
      if (keptDesc.length > 0 && bytes + size > maxBytes) break;
      keptDesc.push(row);
      bytes += size;
    }
    let truncated = byCount || keptDesc.length < rowsDesc.length || keptDesc.length < tailDesc.length;
    let head: { row: ActivityRow; size: number } | null = null;
    if (truncated && maxEvents > 1) {
      const earliestKept = keptDesc[keptDesc.length - 1]!;
      const firstRow = this.ctx.storage.sql
        .exec<ActivityRow>(
          `SELECT seq, ts, event_json, run_id, session_id, machine_id, created_at
             FROM bot_agent_activity
            WHERE call_id = ?
            ORDER BY seq ASC
            LIMIT 1`,
          callId,
        )
        .toArray()[0];
      if (firstRow && firstRow.seq < earliestKept.seq) {
        try {
          const parsed = JSON.parse(firstRow.event_json) as { kind?: unknown } | null;
          if (parsed?.kind === "started") {
            head = { row: firstRow, size: encodedActivitySize(firstRow.seq, firstRow.ts, firstRow.event_json) };
          }
        } catch {
          // A corrupt first row is not worth a special case.
        }
      }
      if (head) {
        // Make room for the head inside both caps (the newest event always stays).
        while (
          keptDesc.length > 1 &&
          (keptDesc.length + 1 > maxEvents || bytes + head.size > maxBytes)
        ) {
          const dropped = keptDesc.pop()!;
          bytes -= encodedActivitySize(dropped.seq, dropped.ts, dropped.event_json);
        }
        // Never let the helpful head push a one-event tail past the byte cap;
        // the newest event alone always stays.
        if (keptDesc.length + 1 > maxEvents || bytes + head.size > maxBytes) head = null;
      }
    }
    const ordered = [...keptDesc].reverse();
    const events = ordered.map((row) => ({
      seq: row.seq,
      ts: row.ts,
      event: JSON.parse(row.event_json) as unknown,
    }));
    if (head) {
      events.unshift({
        seq: head.row.seq,
        ts: head.row.ts,
        event: JSON.parse(head.row.event_json) as unknown,
      });
    }
    // A head plus full tail can only happen when older rows existed.
    if (head) truncated = true;
    return {
      callId,
      sessionId: newest.session_id ?? "",
      runId: newest.run_id,
      machineId: newest.machine_id,
      updatedAt: newest.created_at,
      events,
      ...(truncated ? { truncated: true as const } : {}),
    };
  }

  /** Sends a narrow ACP control action to the computer running this call. */
  async agentControl(
    botId: string,
    callId: string,
    action:
      | { type: "cancel" }
      | { type: "steer"; text: string }
      | { type: "permission_decision"; approval_id: string; decision: "allow" | "deny" },
  ): Promise<{ ok: boolean; error?: string; steerId?: string }> {
    if (botId !== this.botId) return { ok: false, error: "bot_mismatch" };
    await this.#ensureReady();
    if (!action || typeof action !== "object") return { ok: false, error: "invalid_action" };
    const latest = this.ctx.storage.sql
      .exec<{ machine_id: string }>("SELECT machine_id FROM bot_agent_activity WHERE call_id = ? ORDER BY created_at DESC, seq DESC LIMIT 1", callId)
      .toArray()[0];
    if (!latest) return { ok: false, error: "call_not_found" };
    let control: CallControlAction;
    let steerId: string | undefined;
    if (action.type === "cancel") {
      control = { type: "cancel", reason: "owner stopped agent" };
    } else if (action.type === "steer") {
      const text = typeof action.text === "string" ? action.text.trim() : "";
      if (!text) return { ok: false, error: "empty_steer" };
      steerId = crypto.randomUUID();
      control = { type: "steer", steer_id: steerId, text: text.slice(0, 8192) };
    } else if (action.type === "permission_decision") {
      if (
        typeof action.approval_id !== "string" ||
        !action.approval_id ||
        (action.decision !== "allow" && action.decision !== "deny")
      ) {
        return { ok: false, error: "invalid_action" };
      }
      control = {
        type: "permission_decision",
        approval_id: action.approval_id.slice(0, 128),
        decision: action.decision,
      };
    } else {
      return { ok: false, error: "invalid_action" };
    }
    const hub = this.env.HUB.get(this.env.HUB.idFromName("hub")) as unknown as {
      sendAgentControl(
        machineId: string,
        callId: string,
        action: CallControlAction,
      ): Promise<{ ok: boolean; error?: string }>;
    };
    const result = await hub.sendAgentControl(latest.machine_id, callId, control);
    return steerId ? { ...result, steerId } : result;
  }

  async listEvents(botId: string, after = 0): Promise<any[]> {
    void botId;
    await this.#ensureReady();
    return this.#listEventRows(Math.max(0, Math.floor(after)));
  }

  #broadcast(event: ApiEvent): void {
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as {
        lastSeq?: number;
        deviceId?: string | null;
      } | null;
      const lastSeq = attachment?.lastSeq ?? 0;
      if (event.seq <= lastSeq) continue;
      try {
        socket.send(JSON.stringify(event));
        socket.serializeAttachment({ ...attachment, lastSeq: event.seq });
      } catch {
        // A closed socket is dropped by the runtime.
      }
    }
  }

  /**
   * Enable or disable live forwarding to the Hub for app-wide streams.
   * Durable so a Bot DO restart keeps forwarding while a Hub stream exists.
   */
  async setAppWatch(enabled: boolean): Promise<void> {
    await this.#ensureReady();
    this.#setKv("app_watch", enabled ? "1" : "0");
    if (enabled) {
      this.#scheduleHubFlush();
      return;
    }
    if (this.#hubRetryTimer !== null) {
      clearTimeout(this.#hubRetryTimer);
      this.#hubRetryTimer = null;
    }
    this.#hubRetryAttempts = 0;
  }

  /**
   * Hub catch-up for one app connection. Enabling the watch and taking the
   * snapshot happen synchronously, so an event appended after this snapshot
   * is forwarded to the Hub live without a replay/live gap.
   *
   * `after = null` is the v2 tail-only form: no old rows are replayed, and the
   * caller starts from the returned persistent high watermark. The structured
   * result never carries a truncated increment: when the backlog exceeds 500
   * rows or 1 MiB of encoded events the whole replay is replaced by
   * `resetRequired` so the client re-syncs from an authoritative snapshot.
   *
   * `legacyUnbounded` preserves the exact v1 behaviour for old clients.
   */
  async watchEventsAfter(
    after: number | null,
    options?: { legacyUnbounded?: boolean },
  ): Promise<ApiWatchEventsResult> {
    await this.#ensureReady();
    const remainingFailures = Number(this.#getKv("test_app_watch_fail") ?? "0");
    if (Number.isFinite(remainingFailures) && remainingFailures > 0) {
      this.#setKv("test_app_watch_fail", String(Math.floor(remainingFailures) - 1));
      throw new Error("forced app watch failure");
    }
    const wasWatching = this.#getKv("app_watch") === "1";
    this.#setKv("app_watch", "1");
    const latestSeq = this.#lastSeq();
    if (!wasWatching) {
      this.#hubPendingEvents = [];
      // Baseline the durable outbox at the persistent high watermark: rows
      // deleted before the watch started are not re-forwarded, and the next
      // appended event (latestSeq + 1 or higher) is forwarded normally.
      this.#setKv("hub_forward_seq", String(latestSeq));
    }
    let result: ApiWatchEventsResult;
    if (options?.legacyUnbounded) {
      const cursor = Math.max(0, Math.floor(typeof after === "number" ? after : 0));
      result = {
        events: this.#listEventRows(cursor),
        latestSeq,
        resetRequired: false,
      };
    } else if (after === null) {
      result = { events: [], latestSeq, resetRequired: false };
    } else {
      const cursor = Math.max(0, Math.floor(after));
      if (cursor > latestSeq) {
        result = { events: [], latestSeq, resetRequired: true, reason: "cursor_ahead" };
      } else {
        // LIMIT cap+1: one extra row is enough to know the cap is exceeded.
        const rows = this.#listEventRows(cursor, APP_CATCHUP_MAX_EVENTS + 1);
        if (rows.length > APP_CATCHUP_MAX_EVENTS) {
          result = { events: [], latestSeq, resetRequired: true, reason: "replay_limit_events" };
        } else {
          let bytes = 0;
          for (const event of rows) {
            bytes += APP_EVENT_ENCODER.encode(JSON.stringify(event)).byteLength;
            if (bytes > APP_CATCHUP_MAX_BYTES) break;
          }
          result =
            bytes > APP_CATCHUP_MAX_BYTES
              ? { events: [], latestSeq, resetRequired: true, reason: "replay_limit_bytes" }
              : { events: rows, latestSeq, resetRequired: false };
        }
      }
    }
    const delay = Number(this.#getKv("test_app_watch_delay_ms") ?? "0");
    if (Number.isFinite(delay) && delay > 0) {
      // Test hook: lets a live event race the catch-up response.
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    this.#scheduleHubFlush();
    return result;
  }

  setAppWatchDelayForTests(ms: number | null): void {
    if (ms === null) this.#deleteKv("test_app_watch_delay_ms");
    else this.#setKv("test_app_watch_delay_ms", String(Math.max(0, Math.floor(ms))));
  }

  failAppWatchForTests(fail: boolean): void {
    if (fail) this.#setKv("test_app_watch_fail", "999999");
    else this.#deleteKv("test_app_watch_fail");
  }

  failAppWatchTimesForTests(count: number): void {
    if (count <= 0) this.#deleteKv("test_app_watch_fail");
    else this.#setKv("test_app_watch_fail", String(Math.floor(count)));
  }

  failHubPublishForTests(count: number): void {
    if (count <= 0) this.#deleteKv("test_hub_publish_fail");
    else this.#setKv("test_hub_publish_fail", String(Math.floor(count)));
  }

  /** Makes the next N publish RPCs hang forever, to exercise the timeout. */
  hangHubPublishForTests(count: number): void {
    if (count <= 0) this.#deleteKv("test_hub_publish_hang");
    else this.#setKv("test_hub_publish_hang", String(Math.floor(count)));
  }

  setHubPublishTimeoutForTests(ms: number | null): void {
    if (ms === null) this.#deleteKv("test_hub_publish_timeout_ms");
    else this.#setKv("test_hub_publish_timeout_ms", String(Math.max(1, Math.floor(ms))));
  }

  #hubPublishTimeoutMs(): number {
    const raw = this.#getKv("test_hub_publish_timeout_ms");
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : HUB_PUBLISH_TIMEOUT_MS;
  }

  /** One outbox batch to the Hub, bounded so a stuck RPC cannot wedge the flush. */
  #publishToHub(
    hub: { publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void> },
    events: ApiEvent[],
  ): Promise<void> {
    const hangRemaining = Number(this.#getKv("test_hub_publish_hang") ?? "0");
    let publish: Promise<void>;
    if (Number.isFinite(hangRemaining) && hangRemaining > 0) {
      this.#setKv("test_hub_publish_hang", String(Math.floor(hangRemaining) - 1));
      publish = new Promise<void>(() => {});
    } else {
      publish = hub.publishBotEvents({ botId: this.botId, events });
    }
    const timeoutMs = this.#hubPublishTimeoutMs();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("hub publish timed out")), timeoutMs);
      publish.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  failWorkWakeLookupForTests(count: number): void {
    if (count <= 0) this.#deleteKv("test_work_wake_lookup_fail");
    else this.#setKv("test_work_wake_lookup_fail", String(Math.floor(count)));
  }

  setHubRetryDelayForTests(ms: number | null): void {
    if (ms === null) this.#deleteKv("test_hub_retry_delay_ms");
    else this.#setKv("test_hub_retry_delay_ms", String(Math.max(1, Math.floor(ms))));
  }

  #hubRetryDelayMs(): number {
    const raw = this.#getKv("test_hub_retry_delay_ms");
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 200;
  }

  #scheduleHubRetry(): void {
    if (this.#hubRetryTimer !== null || this.#getKv("app_watch") !== "1") return;
    const attempt = this.#hubRetryAttempts;
    this.#hubRetryAttempts += 1;
    const base = this.#hubRetryDelayMs();
    const delay = Math.min(5_000, base * 2 ** Math.min(attempt, 5));
    this.#hubRetryTimer = setTimeout(() => {
      this.#hubRetryTimer = null;
      if (this.#getKv("app_watch") !== "1") return;
      this.#scheduleHubFlush();
    }, delay);
  }

  #scheduleHubFlush(): void {
    if (this.#hubFlush) return;
    if (this.#getKv("app_watch") !== "1") return;
    if (this.#hubRetryTimer !== null) {
      clearTimeout(this.#hubRetryTimer);
      this.#hubRetryTimer = null;
    }
    const run = this.#flushHubEvents()
      .catch(() => false)
      .then((drained) => {
        this.#hubFlush = null;
        if (!drained) {
          this.#scheduleHubRetry();
          return;
        }
        this.#hubRetryAttempts = 0;
        if (this.#getKv("app_watch") !== "1") return;
        const lastSeq = Number(this.#getKv("hub_forward_seq") ?? "0") || 0;
        const row = this.ctx.storage.sql
          .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM bot_events")
          .toArray()[0];
        if (
          this.#hubPendingEvents.length > 0 ||
          (typeof row?.seq === "number" && row.seq > lastSeq)
        ) {
          this.#scheduleHubFlush();
        }
      });
    this.#hubFlush = run;
    this.ctx.waitUntil(run);
  }

  /**
   * Push persisted events to the Hub in order. No outgoing socket is held;
   * each flush is one RPC batch and only the durable sequence cursor advances
   * after the Hub accepted the batch, so a failed push is retried from the
   * same sequence and a Bot DO restart resumes from storage.
   */
  async #flushHubEvents(): Promise<boolean> {
    const hub = this.env.HUB.get(this.env.HUB.idFromName("hub")) as unknown as {
      publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void>;
    };
    const baseDelay = this.#hubRetryDelayMs();
    let attempts = 0;
    for (;;) {
      if (this.#getKv("app_watch") !== "1") return false;
      const lastSeq = Number(this.#getKv("hub_forward_seq") ?? "0") || 0;
      // Merge persisted rows after the durable cursor with in-memory live
      // events. A restart recovers unforwarded stored rows before any newly
      // appended event; a live delta that was deleted at run finish still
      // travels through the pending list.
      const bySeq = new Map<number, ApiEvent>();
      const rows = this.ctx.storage.sql
        .exec<EventRow & { created_at: number }>(
          "SELECT seq, data_json, created_at FROM bot_events WHERE seq > ? ORDER BY seq ASC LIMIT 200",
          lastSeq,
        )
        .toArray();
      for (const row of rows) {
        const data = JSON.parse(row.data_json) as Record<string, unknown>;
        bySeq.set(row.seq, {
          seq: row.seq,
          botId: this.botId,
          at: row.created_at,
          ...data,
        } as unknown as ApiEvent);
      }
      for (const event of this.#hubPendingEvents) {
        if (event.seq > lastSeq) bySeq.set(event.seq, event);
      }
      if (bySeq.size === 0) return true;
      const batch = [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(0, 200);
      try {
        const failRemaining = Number(this.#getKv("test_hub_publish_fail") ?? "0");
        if (Number.isFinite(failRemaining) && failRemaining > 0) {
          this.#setKv("test_hub_publish_fail", String(Math.floor(failRemaining) - 1));
          throw new Error("forced hub publish failure");
        }
        await this.#publishToHub(hub, batch);
        attempts = 0;
        const lastSent = batch[batch.length - 1]!.seq;
        this.#hubPendingEvents = this.#hubPendingEvents.filter((event) => event.seq > lastSent);
        this.#setKv("hub_forward_seq", String(lastSent));
      } catch {
        attempts += 1;
        if (attempts > 5) return false;
        // The run may be active, so a short backoff is cheaper than losing the
        // final event; the next append or catch-up also retries the outbox.
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(4_000, baseDelay * 2 ** attempts)),
        );
      }
    }
  }

  /** Every active run, newest first. Chats of one bot run in parallel. */
  #activeRunRows(): RunRow[] {
    return this.ctx.storage.sql
      .exec<RunRow>(
        `SELECT * FROM bot_runs WHERE status IN ${ACTIVE_STATUSES} ORDER BY started_at DESC, id DESC`,
      )
      .toArray();
  }

  /** The one active run a chat can have, or null when that chat is idle. */
  #activeRunRowForSession(sessionId: string): RunRow | null {
    return (
      this.ctx.storage.sql
        .exec<RunRow>(
          `SELECT * FROM bot_runs
           WHERE session_id = ? AND status IN ${ACTIVE_STATUSES}
           ORDER BY started_at DESC, id DESC LIMIT 1`,
          sessionId,
        )
        .toArray()[0] ?? null
    );
  }

  /** The active run for one Pi conversation, so concurrent tools see their own run. */
  #activeRunRowForConversation(conversationId: string): RunRow | null {
    return (
      this.ctx.storage.sql
        .exec<RunRow>(
          `SELECT * FROM bot_runs
           WHERE operation_id = ? AND status IN ${ACTIVE_STATUSES}
           ORDER BY started_at DESC, id DESC LIMIT 1`,
          conversationId,
        )
        .toArray()[0] ?? null
    );
  }

  #maxActiveWorks(): number {
    const raw = this.#getKv("test_max_active_works");
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_MAX_ACTIVE_WORKS;
  }

  #workRoundsNoteEvery(): number {
    const raw = this.#getKv("test_work_rounds_note_every");
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value >= 1 ? Math.floor(value) : WORK_ROUNDS_NOTE_EVERY;
  }

  /** Tool rounds of one Work since the owner last wrote to it. */
  #workRounds(workId: string): { owner: number; before: number; noted: number } {
    const owner =
      this.ctx.storage.sql
        .exec<{ at: number | null }>(
          "SELECT MAX(created_at) AS at FROM bot_work_messages WHERE work_id = ? AND author = 'owner'",
          workId,
        )
        .one().at ?? 0;
    const raw = this.#getKv(`work_rounds:${workId}`);
    const stored = raw ? (JSON.parse(raw) as { owner: number; before: number; noted: number }) : null;
    return stored?.owner === owner ? stored : { owner, before: 0, noted: 0 };
  }

  /**
   * Records how long a Work goes on without the owner. It never stops, pauses
   * or limits anything. Returns true when a new mark was reached.
   */
  #noteWorkRounds(run: RunRow, entries: readonly EntryRecord[], finished: boolean): boolean {
    const workId = run.work_id;
    if (!workId) return false;
    const inRun = assistantToolTurnCount(entries, run.started_at);
    // Watch updates come many times a second, and most add no round.
    if (!finished && this.#runToolRounds.get(run.id) === inRun) return false;
    this.#runToolRounds.set(run.id, inRun);
    const rounds = this.#workRounds(workId);
    const total =
      rounds.before +
      (rounds.owner > run.started_at ? assistantToolTurnCount(entries, rounds.owner) : inRun);
    const every = this.#workRoundsNoteEvery();
    const mark = Math.floor(total / every) * every;
    const reached = mark > rounds.noted;
    if (reached) {
      console.log({ event: "work_rounds_without_owner", workId, runId: run.id, rounds: mark });
    }
    if (reached || finished) {
      this.#setKv(
        `work_rounds:${workId}`,
        JSON.stringify({
          owner: rounds.owner,
          before: finished ? total : rounds.before,
          noted: reached ? mark : rounds.noted,
        }),
      );
    }
    return reached;
  }

  #mainChatMaxExternalMs(): number {
    const raw = this.#getKv("test_main_chat_max_external_ms");
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value >= 1
      ? Math.floor(value)
      : DEFAULT_MAIN_CHAT_MAX_EXTERNAL_MS;
  }

  #mainChatMaxToolCalls(): number | null {
    const raw = this.#getKv("test_main_chat_max_tool_calls");
    if (raw === "none") return null;
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value >= 1
      ? Math.floor(value)
      : DEFAULT_MAIN_CHAT_MAX_TOOL_CALLS;
  }

  #runToolUse(runId: string): ApiToolUse | undefined {
    const budget = this.#mainChatBudgets.get(runId);
    if (budget) {
      return {
        used: budget.toolCallsUsed,
        ...(budget.maxToolCalls !== null ? { limit: budget.maxToolCalls } : {}),
      };
    }
    const count =
      this.ctx.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(DISTINCT call_id) AS count FROM bot_tool_calls WHERE run_id = ? AND status IN ('started', 'finished', 'error', 'refused')",
          runId,
        )
        .toArray()[0]?.count ?? 0;
    return count > 0 ? { used: count } : undefined;
  }

  setWorkLimitsForTests(input: {
    maxActiveWorks?: number | null;
    roundsNoteEvery?: number | null;
    mainChatMaxActiveMs?: number | null;
    finishGraceMs?: number | null;
    mainChatMaxExternalMs?: number | null;
    mainChatMaxToolCalls?: number | null;
  }): void {
    if (input.maxActiveWorks !== undefined) {
      if (input.maxActiveWorks === null) this.#deleteKv("test_max_active_works");
      else this.#setKv("test_max_active_works", String(Math.max(1, Math.floor(input.maxActiveWorks))));
    }
    if (input.roundsNoteEvery !== undefined) {
      if (input.roundsNoteEvery === null) this.#deleteKv("test_work_rounds_note_every");
      else {
        this.#setKv(
          "test_work_rounds_note_every",
          String(Math.max(1, Math.floor(input.roundsNoteEvery))),
        );
      }
    }

    if (input.mainChatMaxActiveMs !== undefined) {
      this.#setKv("test_chat_active", String(input.mainChatMaxActiveMs ?? MAIN_CHAT_MAX_ACTIVE_MS));
    }
    if (input.finishGraceMs !== undefined) {
      this.#setKv("test_chat_grace", String(input.finishGraceMs ?? FINISH_GRACE_MS));
    }
    if (input.mainChatMaxExternalMs !== undefined) {
      if (input.mainChatMaxExternalMs === null) {
        this.#deleteKv("test_main_chat_max_external_ms");
      } else {
        this.#setKv(
          "test_main_chat_max_external_ms",
          String(Math.max(1, Math.floor(input.mainChatMaxExternalMs))),
        );
      }
    }
    if (input.mainChatMaxToolCalls !== undefined) {
      if (input.mainChatMaxToolCalls === null) {
        this.#setKv("test_main_chat_max_tool_calls", "none");
      } else {
        this.#setKv(
          "test_main_chat_max_tool_calls",
          String(Math.max(1, Math.floor(input.mainChatMaxToolCalls))),
        );
      }
    }
  }

  #activeRunRow(): RunRow | null {
    return this.#activeRunRows()[0] ?? null;
  }

  #runRow(runId: string): RunRow | null {
    return (
      this.ctx.storage.sql
        .exec<RunRow>("SELECT * FROM bot_runs WHERE id = ?", runId)
        .toArray()[0] ?? null
    );
  }

  #activeRun(): ApiRun | null {
    const row = this.#activeRunRow();
    return row ? this.#runRecord(row) : null;
  }

  #activeRuns(): ApiRun[] {
    return this.#activeRunRows().map((row) => this.#runRecord(row));
  }

  #toolRunFromRow(row: RunRow): ToolRun {
    return {
      id: row.id,
      sessionId: row.session_id,
      paused: row.paused === 1 || row.status === "paused",
      timeZone: row.timezone,
      origin: row.origin === "routine" ? "routine" : "chat",
      workId: row.work_id ?? null,
      routineId: row.routine_id ?? null,
    };
  }

  #runRecord(row: RunRow): ApiRun {
    const work = this.#workItem(row);
    const toolUse =
      row.status !== "done" && row.status !== "stopped" && row.status !== "failed"
        ? this.#runToolUse(row.id)
        : undefined;
    return {
      id: row.id,
      botId: row.bot_id,
      origin: row.origin === "routine" ? "routine" : "chat",
      sessionId: row.session_id,
      sessionTitle: row.session_title,
      sourceSessionId: row.session_id,
      sourceSessionTitle: row.session_title,
      status: row.status as ApiRun["status"],
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      ...(row.retrying === 1 ? { retrying: true } : {}),
      ...(row.active_machine_id &&
      row.status !== "done" &&
      row.status !== "stopped" &&
      row.status !== "failed"
        ? {
            activeMachineId: row.active_machine_id,
            ...(row.active_machine_name ? { activeMachineName: row.active_machine_name } : {}),
          }
        : {}),
      ...(toolUse ? { toolUse } : {}),
      ...(work && work.finishedAt === null && work.activeMs !== null
        ? {
            activeMs: work.activeMs,
            clockStartedAt: work.clockStartedAt,
            action: work.action,
            waitingOn: work.waitingOn,
          }
        : {}),
    };
  }

  #bindProviderSessionId(runId: string, providerSessionId: string): void {
    if (!providerSessionId) return;
    const previous = this.#providerSessionByRun.get(runId);
    if (previous && previous !== providerSessionId) {
      this.#runByProviderSession.delete(previous);
    }
    this.#providerSessionByRun.set(runId, providerSessionId);
    this.#runByProviderSession.set(providerSessionId, runId);
  }

  async #bindProviderSessionForRun(runId: string, piSession: PiSession): Promise<void> {
    try {
      const conversation = await this.pi.conversation(piSession.id);
      if (!conversation) return;
      const providerSessionId = await conversation.commit(
        async (tx) => (await tx.doc(ProviderDoc, conversation.id)).sessionId,
        BACKGROUND_CONTEXT,
      );
      if (typeof providerSessionId === "string") {
        this.#bindProviderSessionId(runId, providerSessionId);
      }
    } catch {
      // Provider errors without a session binding stay unattributed rather
      // than being charged to another concurrent chat.
    }
  }

  #recordProviderError(botId: string, event: ProviderErrorEvent): void {
    const providerSessionId = event.providerSessionId
      ? safeProviderIdentifier(event.providerSessionId, "")
      : "";
    const mappedRunId = providerSessionId
      ? this.#runByProviderSession.get(providerSessionId)
      : undefined;
    const activeRuns = this.#activeRunRows();
    const run = mappedRunId
      ? this.#runRow(mappedRunId)
      : activeRuns.length === 1
        ? activeRuns[0]!
        : null;
    const status =
      typeof event.status === "number" && Number.isInteger(event.status) && event.status >= 100 && event.status <= 599
        ? event.status
        : null;
    const details: ProviderErrorDetails = {
      provider: safeProviderIdentifier(event.provider),
      model: safeProviderIdentifier(event.model),
      status,
      code: safeProviderErrorCode(event.code),
      param: safeProviderErrorParam(event.param),
      reason: safeProviderErrorReason(event.reason),
      requestId: safeProviderRequestId(event.requestId),
      contentType: safeProviderContentType(event.contentType),
      cfMitigated: safeProviderCfMitigated(event.cfMitigated),
    };
    if (run) this.#providerErrors.set(run.id, details);
    console.error({
      event: "provider_error",
      timestamp: this.#now(),
      botId: safeProviderIdentifier(run?.bot_id ?? botId),
      runId: run?.id ? safeProviderIdentifier(run.id) : null,
      sessionId: run?.session_id ? safeProviderIdentifier(run.session_id) : null,
      provider: details.provider,
      model: details.model,
      status: details.status,
      code: details.code,
      param: details.param,
      reason: details.reason,
      requestId: details.requestId,
      contentType: details.contentType ?? null,
      cfMitigated: details.cfMitigated ?? null,
      connectionKind: event.connectionKind
        ? safeProviderIdentifier(event.connectionKind)
        : null,
      connectionId: event.connectionId
        ? safeProviderIdentifier(event.connectionId)
        : null,
    });
  }

  #currentToolRun(conversationId?: string | number): ToolRun | null {
    if (conversationId !== undefined) {
      const row = this.#activeRunRowForConversation(String(conversationId));
      return row ? this.#toolRunFromRow(row) : null;
    }
    // Legacy fallback: only unambiguous while a single run is active.
    const rows = this.#activeRunRows();
    return rows.length === 1 ? this.#toolRunFromRow(rows[0]!) : null;
  }

  #toolRunById(runId: string): ToolRun | null {
    const row = this.#runRow(runId);
    return row && isActiveRunStatus(row.status) ? this.#toolRunFromRow(row) : null;
  }

  #isRunPaused(runId: string): boolean {
    const row = this.#runRow(runId);
    return row?.paused === 1 || row?.status === "paused";
  }

  #shouldHoldTool(runId: string): boolean {
    const hold = this.#getKv("hold_tool") === "1";
    const heldRun = this.#getKv("hold_tool_run");
    if (hold && (!heldRun || heldRun === runId)) return true;
    return this.#getKv("pause_next_tool") === "1";
  }

  #parkTool(runId: string, taskId: number, callId: string, toolName: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO bot_parked_tools (run_id, call_id, task_id, tool_name)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, call_id) DO UPDATE SET
         task_id = excluded.task_id,
         tool_name = excluded.tool_name`,
      runId,
      callId,
      taskId,
      toolName,
    );
    this.#emitWork(runId);
  }

  #clearParkedTool(runId: string, callId: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_parked_tools WHERE run_id = ? AND call_id = ?",
      runId,
      callId,
    );
    this.#syncRunClock(runId);
    this.#clearWorkNeedsApprovalIfReady(runId);
    this.#emitWork(runId);
  }

  #recordAsyncJob(input: {
    runId: string;
    taskId: number;
    callId: string;
    machineId: string;
    toolName: string;
    folderKey?: string | null;
  }): void {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO bot_async_jobs
         (call_id, run_id, task_id, machine_id, tool_name, folder_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.callId,
      input.runId,
      input.taskId,
      input.machineId,
      input.toolName,
      input.folderKey ?? null,
      this.#now(),
    );
  }

  #clearAsyncJob(callId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM bot_async_jobs WHERE call_id = ?", callId);
    this.#broker.releaseAsyncJobReservation(callId);
    void this.#wakeFolderWaiters(callId);
  }

  #recordFolderWait(input: {
    callKey: string;
    runId: string;
    taskId: number;
    blockingCallId: string;
    machineId: string;
    folderKey: string;
  }): void {
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO bot_folder_waits
         (call_key, run_id, task_id, blocking_call_id, machine_id, folder_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.callKey,
      input.runId,
      input.taskId,
      input.blockingCallId,
      input.machineId,
      input.folderKey,
      this.#now(),
    );
  }

  #clearFolderWait(callKey: string): void {
    this.ctx.storage.sql.exec("DELETE FROM bot_folder_waits WHERE call_key = ?", callKey);
  }

  #clearFolderWaitsForRun(runId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM bot_folder_waits WHERE run_id = ?", runId);
  }

  async #wakeFolderWaiters(blockingCallId: string): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<FolderWaitRow>(
        "SELECT * FROM bot_folder_waits WHERE blocking_call_id = ? ORDER BY created_at ASC",
        blockingCallId,
      )
      .toArray();
    for (const row of rows) {
      this.#clearFolderWait(row.call_key);
      try {
        await this.pi.signal(
          row.task_id as never,
          FolderWaitSignal,
          row.call_key,
          { releasedCallId: blockingCallId },
        );
      } catch {
        // Ignore closed or already-resumed tasks.
      }
    }
  }

  #listAsyncJobs(runId: string): Array<{
    callId: string;
    machineId: string;
    toolName: string;
    folderKey: string | null;
  }> {
    return this.ctx.storage.sql
      .exec<AsyncJobRow>(
        "SELECT * FROM bot_async_jobs WHERE run_id = ? ORDER BY created_at ASC",
        runId,
      )
      .toArray()
      .map((row) => ({
        callId: row.call_id,
        machineId: row.machine_id,
        toolName: row.tool_name,
        folderKey: row.folder_key ?? null,
      }));
  }

  #listAllAsyncJobs(): Array<{
    runId: string;
    callId: string;
    machineId: string;
    toolName: string;
    folderKey: string | null;
    workId: string | null;
  }> {
    return this.ctx.storage.sql
      .exec<AsyncJobRow>("SELECT * FROM bot_async_jobs ORDER BY created_at ASC")
      .toArray()
      .map((row) => ({
        runId: row.run_id,
        callId: row.call_id,
        machineId: row.machine_id,
        toolName: row.tool_name,
        folderKey: row.folder_key ?? null,
        workId: this.#runRow(row.run_id)?.work_id ?? null,
      }));
  }

  async #settleRunAsyncJobs(runId: string): Promise<void> {
    for (const job of this.#listAsyncJobs(runId)) {
      try {
        await this.#hub().ackMachineCallResult(job.callId);
      } catch {
        continue;
      }
      this.#clearAsyncJob(job.callId);
    }
  }

  async #cancelRemainingAsyncJobs(runId: string): Promise<void> {
    const jobs = this.#listAsyncJobs(runId);
    for (const job of jobs) {
      await this.#hub()
        .cancelMachineCall(job.machineId, job.callId)
        .catch(() => undefined);
      await this.#hub()
        .ackMachineCallResult(job.callId)
        .catch(() => undefined);
      this.#clearAsyncJob(job.callId);
    }
  }

  /** After a Bot DO restart, pull any parked job results the Hub already stored. */
  async #resumeAsyncJobs(): Promise<void> {
    const jobs = this.ctx.storage.sql
      .exec<AsyncJobRow>("SELECT * FROM bot_async_jobs ORDER BY created_at ASC")
      .toArray();
    for (const job of jobs) {
      let result: unknown = null;
      try {
        result = await this.#hub().getMachineCallResult(job.call_id);
      } catch {
        result = null;
      }
      const run = this.#runRow(job.run_id);
      if (!run || !ACTIVE_STATUSES.includes(`'${run.status}'`)) {
        if (result) {
          await this.#hub().ackMachineCallResult(job.call_id).catch(() => undefined);
        }
        this.#clearAsyncJob(job.call_id);
        continue;
      }
      if (!result) continue;
      let outcome: string = "not_found";
      try {
        outcome = await this.pi.signal(
          job.task_id as never,
          AsyncJobSignal,
          job.call_id,
          { callId: job.call_id },
        );
      } catch {
        outcome = "closed";
      }
      // A duplicate means the wake signal is already queued for the task; keep
      // the row so a later missing-row delivery cannot ack the unconsumed result.
      if (outcome === "closed" || outcome === "not_found") {
        await this.#hub().ackMachineCallResult(job.call_id).catch(() => undefined);
        this.#clearAsyncJob(job.call_id);
      }
    }
    const activeBlockingIds = new Set(
      this.ctx.storage.sql
        .exec<{ call_id: string }>("SELECT call_id FROM bot_async_jobs")
        .toArray()
        .map((row) => row.call_id),
    );
    const folderWaits = this.ctx.storage.sql
      .exec<FolderWaitRow>("SELECT * FROM bot_folder_waits ORDER BY created_at ASC")
      .toArray();
    for (const wait of folderWaits) {
      const run = this.#runRow(wait.run_id);
      if (!run || !ACTIVE_STATUSES.includes(`'${run.status}'`)) {
        this.#clearFolderWait(wait.call_key);
        continue;
      }
      if (!activeBlockingIds.has(wait.blocking_call_id)) {
        await this.#wakeFolderWaiters(wait.blocking_call_id);
      }
    }
  }

  /** Hub RPC: wake the parked tool task once a durable result is stored. */
  async deliverAsyncJob(callId: string): Promise<string> {
    await this.#ensureReady();
    const row = this.ctx.storage.sql
      .exec<AsyncJobRow>("SELECT * FROM bot_async_jobs WHERE call_id = ?", callId)
      .toArray()[0];
    if (!row) {
      this.#broker.releaseAsyncJobReservation(callId);
      await this.#hub().ackMachineCallResult(callId).catch(() => undefined);
      return "not_found";
    }
    let outcome: string;
    try {
      outcome = await this.pi.signal(
        row.task_id as never,
        AsyncJobSignal,
        callId,
        { callId },
      );
    } catch {
      outcome = "closed";
    }
    // Keep the row on duplicate: the wake signal is already queued and the
    // task still has to consume the stored result.
    if (outcome === "closed" || outcome === "not_found") {
      await this.#hub().ackMachineCallResult(callId).catch(() => undefined);
      this.#clearAsyncJob(callId);
    }
    return outcome;
  }

  async setSessionPresence(
    botId: string,
    sessionId: string,
    deviceId: string,
    viewing: boolean,
  ): Promise<void> {
    void botId;
    await this.#ensureReady();
    const now = this.#now();
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_viewers WHERE updated_at < ?",
      now - VIEWER_TTL_MS,
    );
    if (viewing) {
      this.ctx.storage.sql.exec(
        `INSERT INTO bot_viewers (device_id, bot_id, session_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           session_id = excluded.session_id,
           updated_at = excluded.updated_at`,
        deviceId,
        this.botId,
        sessionId,
        now,
      );
    } else {
      this.ctx.storage.sql.exec(
        "DELETE FROM bot_viewers WHERE device_id = ? AND session_id = ?",
        deviceId,
        sessionId,
      );
    }
  }

  #isSessionBeingViewed(sessionId: string): boolean {
    const cutoff = this.#now() - VIEWER_TTL_MS;
    this.ctx.storage.sql.exec("DELETE FROM bot_viewers WHERE updated_at < ?", cutoff);
    const row = this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM bot_viewers WHERE session_id = ? AND updated_at >= ?",
        sessionId,
        cutoff,
      )
      .toArray()[0];
    return (row?.count ?? 0) > 0;
  }

  #longChatNotifyMs(): number {
    const raw = this.#getKv("long_chat_notify_ms");
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value >= 0 ? value : LONG_CHAT_NOTIFY_MS;
  }

  setLongChatNotifyMsForTests(ms: number): void {
    this.#setKv("long_chat_notify_ms", String(Math.max(0, Math.floor(ms))));
  }

  setAsyncJobTimingForTests(deadlineMs: number | null, graceMs: number | null = null): void {
    if (deadlineMs === null) this.#deleteKv("test_long_job_deadline_ms");
    else this.#setKv("test_long_job_deadline_ms", String(Math.max(1, Math.floor(deadlineMs))));
    if (graceMs === null) this.#deleteKv("test_async_job_grace_ms");
    else this.#setKv("test_async_job_grace_ms", String(Math.max(0, Math.floor(graceMs))));
  }

  setAfterAsyncDispatchDelayForTests(ms: number | null): void {
    if (ms === null) this.#deleteKv("test_after_async_dispatch_delay_ms");
    else this.#setKv("test_after_async_dispatch_delay_ms", String(Math.max(0, Math.floor(ms))));
  }

  #buildRunCaps(
    bot: BotRecord,
    settings: {
      prices: ApiUsagePrices;
      hardStop: boolean;
      dailyLimit: ApiUsageDailyLimit | null;
      timeZone: string;
    },
    connectionKind: ApiConnectionKind,
  ): RunCaps {
    return {
      tokenLimit: bot.runTokenLimit ?? null,
      moneyLimitUsd: bot.runMoneyLimitUsd ?? null,
      connectionKind,
      prices: settings.prices ?? {},
      hardStop: settings.hardStop === true,
      dailyLimit: settings.dailyLimit ?? null,
      timeZone: settings.timeZone,
    };
  }

  async #ensureRunCaps(run: RunRow): Promise<RunCaps | null> {
    const existing = this.#runCaps.get(run.id);
    if (existing) return existing;
    try {
      const [bot, settings] = await Promise.all([
        this.#hub().getBot(run.bot_id),
        this.#hub().getUsageSettings(),
      ]);
      if (!bot || !settings) return null;
      const caps = this.#buildRunCaps(bot, settings, run.connection_kind);
      this.#runCaps.set(run.id, caps);
      return caps;
    } catch {
      return null;
    }
  }

  #formatLimitMoney(value: number): string {
    return value >= 0.01 ? `$${value.toFixed(2)}` : `$${value.toFixed(4)}`;
  }

  /**
   * Checks the per-run token/cost caps and, when on, the daily hard stop.
   * Called at step boundaries and before dispatch, not only after the run.
   */
  async #checkRunCeiling(
    runId: string,
    options: { abort?: boolean } = {},
  ): Promise<string | null> {
    const run = this.#runRow(runId);
    if (!run) return null;
    const existing = this.#ceilingReasons.get(runId) ?? run.limit_reason;
    if (existing) {
      this.#ceilingReasons.set(runId, existing);
      return existing;
    }
    if (["done", "failed", "stopped", "unanswered"].includes(run.status)) return null;
    if (run.status === "stopping") return null;
    const caps = await this.#ensureRunCaps(run);
    if (!caps) return null;
    const before = parseUsageTotals(run.usage_before_json);
    const after = await this.#sumUsage(run.operation_id).catch(() => before);
    const input = Math.max(0, after.input - before.input);
    const output = Math.max(0, after.output - before.output);
    const cached = Math.max(0, after.cacheRead - before.cacheRead);
    const tokens = input + output + cached;
    const costDelta = Math.max(0, after.costTotal - before.costTotal);
    const providerDelta = Math.max(0, after.providerCostTotal - before.providerCostTotal);
    const reported =
      run.connection_kind === "custom_openai" || run.connection_kind === "chatgpt_legacy"
        ? costDelta
        : providerDelta;
    const price = caps.prices[caps.connectionKind];
    const priced = price
      ? ((input + cached) / 1_000_000) * price.inputPerMillion +
        (output / 1_000_000) * price.outputPerMillion
      : null;
    const costUsd = reported > 0 ? reported : priced;

    let reason: string | null = null;
    if (caps.tokenLimit !== null && tokens >= caps.tokenLimit) {
      const limit = new Intl.NumberFormat("en-US").format(caps.tokenLimit);
      reason = `This run stopped at the per-run token limit (${limit} tokens). You can change limits in Settings → Limits.`;
    } else if (
      !reason &&
      caps.moneyLimitUsd !== null &&
      costUsd !== null &&
      costUsd >= caps.moneyLimitUsd
    ) {
      reason = `This run stopped at the per-run cost limit (${this.#formatLimitMoney(caps.moneyLimitUsd)}). You can change limits in Settings → Limits.`;
    }

    if (caps.hardStop && caps.dailyLimit) {
      const reservation = await this.#hub()
        .reserveDailyUsage({
          runId,
          botId: run.bot_id,
          tokens,
          costUsd,
          now: this.#now(),
        })
        .catch(() => null);
      if (!reason && reservation && !reservation.allowed && reservation.limitAmount !== null) {
        if (reservation.kind === "tokens") {
          reason = `This run stopped because today's daily token limit was reached and the hard stop is on (${new Intl.NumberFormat("en-US").format(reservation.limitAmount)} tokens). You can change the hard stop in Usage.`;
        } else if (reservation.kind === "money") {
          reason = `This run stopped because today's daily cost limit was reached and the hard stop is on (${this.#formatLimitMoney(reservation.limitAmount)}). You can change the hard stop in Usage.`;
        }
      }
    }

    if (!reason) return null;
    this.#ceilingReasons.set(runId, reason);
    this.ctx.storage.sql.exec(
      "UPDATE bot_runs SET limit_reason = ?, updated_at = ? WHERE id = ?",
      reason,
      this.#now(),
      runId,
    );
    if (options.abort !== false) {
      await this.#broker.cancelRun(runId).catch(() => undefined);
      await this.#connectors.cancelRun(runId).catch(() => undefined);
      await this.#cancelRemainingAsyncJobs(runId).catch(() => undefined);
      const piSession = this.#piSession(run.session_id);
      if (piSession) {
        // Do not await: this may run inside the tool task it is aborting.
        void this.pi
          .abort(
            run.work_id
              ? { session: piSession.id }
              : { session: piSession.id, operationId: runId },
          )
          .catch(() => undefined);
      }
    }
    return reason;
  }

  #isBudgetedMainChatTurn(input: {
    origin: string | null | undefined;
    source: string | null | undefined;
    workId: string | null | undefined;
    sessionId: string;
  }): boolean {
    if (input.workId || this.#isWorkSession(input.sessionId)) return false;
    if (input.origin === "chat" && input.source?.startsWith("owner_")) return true;
    if (input.origin === "routine" && input.source === "routine") return true;
    return false;
  }

  // Pi can re-enter a task as soon as the harness starts. Restore admission before
  // that point, then arm timers after the session is ready for signals/abort.
  #restoreBudget(run: RunRow): void {
    const saved = this.#getKv("chat_budget:" + run.id);
    if (saved) {
      const state = normalizeBudgetState(
        JSON.parse(saved) as MainChatBudgetState,
        this.#mainChatMaxToolCalls(),
      );
      const workIds = this.#budgetWorks(run.id).map(work => work.id);
      if (workIds.some(id => !state.workIds.includes(id))) {
        rememberHandoff(state, workIds, this.#now());
      }
      this.#mainChatBudgets.set(run.id, state);
      return;
    }
    const source =
      run.source_kind ??
      (run.origin === "chat" ? "owner_chat" : run.origin === "routine" ? "routine" : null);
    if (
      !this.#isBudgetedMainChatTurn({
        origin: run.origin,
        source,
        workId: run.work_id,
        sessionId: run.session_id,
      }) ||
      !this.#readPrefix(run.session_id)?.broker.mainChatBoundary
    ) {
      return;
    }
    const now = this.#now();
    const state = createMainChatBudgetState(now, this.#mainChatMaxToolCalls());
    state.activeMs = (run.active_ms ?? 0) +
      (run.clock_started_at === null ? 0 : Math.max(0, now - run.clock_started_at));
    const rows = this.ctx.storage.sql.exec<ToolCallRow>(
      "SELECT * FROM bot_tool_calls WHERE run_id = ? ORDER BY id", run.id,
    ).toArray();
    // A completion may lack a target (for example, after a restart), so
    // select IDs by target first, then replay every status for those IDs.
    const externalIds = new Set(
      rows
        .filter(row => row.target === "computer" || row.target === "connector")
        .filter(row => !isLocalMachineTool(row.tool_name) && !isConnectorDiscovery(row.tool_name))
        .map(row => row.call_id),
    );
    restoreExternalHistory(state, rows.filter(row => externalIds.has(row.call_id)), now);
    const open = this.#openToolCalls(run.id);
    const queued = this.ctx.storage.sql.exec<{ call_id: string }>(
      `SELECT call_id FROM bot_async_jobs WHERE run_id = ?
       UNION SELECT call_id FROM bot_screen_waits WHERE run_id = ?
       UNION SELECT blocking_call_id AS call_id FROM bot_folder_waits WHERE run_id = ?
       UNION SELECT call_id FROM bot_parked_tools WHERE run_id = ?`,
      run.id, run.id, run.id, run.id,
    ).toArray();
    for (const call of [...open, ...queued]) {
      if (!state.admitted.includes(call.call_id)) state.admitted.push(call.call_id);
      if (!state.running.includes(call.call_id)) state.running.push(call.call_id);
      state.phase = "tools";
    }
    state.workIds = this.#budgetWorks(run.id).map(work => work.id);
    // Do not charge a pre-upgrade pause from the last known clock edge
    // through startup. The persisted wait sets are refreshed after Pi resumes.
    const waits = this.#budgetApprovals(run.id);
    state.waiting = waits.map(row => row.call_id);
    const elapsedOpen = state.externalSince === null ? 0 : Math.max(0, now - state.externalSince);
    state.externalMs += elapsedOpen;
    syncBudgetClock(state, now, run.paused === 1);
    this.#mainChatBudgets.set(run.id, state);
  }

  #budgetWorks(runId: string) {
    return this.ctx.storage.sql.exec<{ id: string; title: string }>(
      "SELECT id, title FROM bot_work WHERE origin_run_id = ? ORDER BY created_at, id", runId,
    ).toArray();
  }

  static #budgetJobId(runId: string): string {
    return `chat-budget:${runId}`;
  }

  #clearBudgetTimer(runId: string, hadBudget = false): void {
    const prev = this.#budgetJobTimes.get(runId);
    this.#budgetJobTimes.delete(runId);
    if (this.#erased || prev === null || (prev === undefined && !hadBudget)) return;
    const cancel = this.lifecycle.jobs.cancel(BotDO.#budgetJobId(runId));
    this.ctx.waitUntil(cancel.catch(() => undefined));
  }

  #scheduleBudgetJob(runId: string, wake: number | null): void {
    if (this.#erased) return;
    const target = wake === null ? null : Math.floor(Math.max(0, wake));
    const prev = this.#budgetJobTimes.get(runId);
    if (this.#budgetJobTimes.has(runId) && prev === target) return;
    this.#budgetJobTimes.set(runId, target);
    const jobId = BotDO.#budgetJobId(runId);
    const op = target === null
      ? this.lifecycle.jobs.cancel(jobId)
      : this.lifecycle.jobs.push({
          id: jobId,
          fn: "chatBudgetWake",
          time: target,
          payload: { runId },
        });
    this.ctx.waitUntil(op.catch(() => undefined));
  }

  /** Lifecycle host job handler for durable main-chat budget watchdogs. */
  async onJob(context: LifecycleJobContext): Promise<void> {
    if (context.job.fn !== "chatBudgetWake") return;
    await this.#gate;
    if (this.#erased) return;
    const payload = context.job.payload as { runId?: unknown } | null;
    const runId = typeof payload?.runId === "string" ? payload.runId : null;
    if (!runId) return;
    // Clear the cached schedule so #saveBudget re-pushes if a later deadline is needed.
    this.#budgetJobTimes.delete(runId);
    const run = this.#runRow(runId);
    if (!run || (run.status !== "running" && run.status !== "paused")) {
      this.#clearBudgetTimer(runId, true);
      return;
    }
    if (!this.#mainChatBudgets.has(runId)) {
      this.#restoreBudget(run);
    }
    this.#updateBudget(runId);
  }

  /** Grace only for an ordinary answer already streaming when the budget runs out. */
  #finishGrace(): number {
    const raw = this.#getKv("test_chat_grace");
    const value = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : FINISH_GRACE_MS;
  }

  #activeBudgetLimit(): number {
    const raw = this.#getKv("test_chat_active");
    const value = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : MAIN_CHAT_MAX_ACTIVE_MS;
  }

  #saveBudget(runId: string): void {
    const state = this.#mainChatBudgets.get(runId);
    if (!state) return;
    this.#setKv("chat_budget:" + runId, JSON.stringify(state));
    const wake = nextBudgetWake(state, this.#mainChatMaxExternalMs(), this.#activeBudgetLimit());
    this.#scheduleBudgetJob(runId, wake === null || state.phase === "closed" ? null : wake);
  }

  #updateBudget(runId: string, change?: (state: MainChatBudgetState, now: number) => void): void {
    const state = this.#mainChatBudgets.get(runId);
    if (!state) return;
    const run = this.#runRow(runId);
    if (!run || (run.status !== "running" && run.status !== "paused")) return;
    const now = this.#now();
    const wasFresh = state.exhaustedAt === null;
    advanceBudget(state, now, this.#mainChatMaxExternalMs(), this.#activeBudgetLimit(), this.#finishGrace());
    if (wasFresh && state.reason) {
      console.log({ event: "chat_external_work_hint", runId, reason: state.reason,
        rounds: state.externalRounds, externalMs: state.externalMs, activeMs: state.activeMs });
    }
    // Only interrupt generation. A Pi abort during a tool would also cancel its siblings.
    const expired = expireGeneration(state, now);
    if (expired) this.#flushDelta(runId);
    if (!state.outcome) change?.(state, now);
    syncBudgetClock(state, now, run.paused === 1);
    this.#saveBudget(runId);
    if (expired) this.#abortBudgetGeneration(run);
  }

  #abortBudgetGeneration(run: RunRow) {
    const session = this.#piSession(run.session_id);
    if (!session) return;
    const abort = () => this.pi.abort({ session: session.id, operationId: run.id });
    this.ctx.waitUntil(abort().catch(async () => {
      const current = this.#runRow(run.id);
      if (current?.status === "running" && this.#mainChatBudgets.get(run.id)?.outcome) {
        await abort();
      }
    }));
  }

  #budgetRun(conversation: string): string | undefined {
    if (!this.#mainChatBudgets.size) return;
    const run = this.#activeRunRowForConversation(conversation);
    return run && this.#mainChatBudgets.has(run.id) ? run.id : undefined;
  }

  #budgetRequest(conversation: string) {
    const runId = this.#budgetRun(conversation);
    if (!runId) return;
    this.#updateBudget(runId, beginBudgetRequest);
    if (this.#mainChatBudgets.get(runId)?.outcome) throw new Error("Chat turn ended");
  }

  #isBudgetExternal(runId: string, name: string) {
    return this.#broker.isExternalTool(runId, name) || this.#connectors.isExternalTool(runId, name);
  }

  #budgetGated(runId: string, name: string) {
    // The two owner tools create cards. Polling saved metadata and consuming
    // a previously-approved checkpoint never create a new request.
    return name === ASK_OWNER_FIRST_TOOL || name === "request_secret" || this.#isBudgetExternal(runId, name);
  }

  #budgetExhaustedHint(state: MainChatBudgetState): string {
    return state.maxToolCalls !== null
      ? formatBudgetExhaustedHint(state.reason, {
          used: state.toolCallsUsed,
          limit: state.maxToolCalls,
        })
      : formatBudgetExhaustedHint(state.reason);
  }

  #budgetResponse(conversation: string, calls: readonly { id: string; name: string }[], text: string) {
    const runId = this.#budgetRun(conversation);
    if (!runId) return;
    this.#updateBudget(runId, (state, now) => {
      if (state.outcome) return;
      if (!calls.length) {
        finishBudgetAnswer(state);
        return;
      }
      admitRound(state, calls, name => this.#budgetGated(runId, name), now);
    });
    const current = this.#mainChatBudgets.get(runId);
    if (current && current.exhaustedAt !== null && current.phase !== "answer" && text) {
      this.#captureWrapProse(runId, text);
    }
  }

  // The watcher batches updates. A short last answer may finish before the
  // last delta is published. Keep only prose and do not parse a partial spec.
  #captureWrapProse(runId: string, text: string) {
    this.#flushDelta(runId);
    const shown = this.#storedStream("run.delta", runId)?.text ?? "";
    const prose = visibleStreamText(text);
    if (!prose || shown.endsWith(prose)) return;
    const run = this.#runRow(runId);
    if (!run) return;
    if (prose.startsWith(shown)) {
      this.#replaceRunDelta(runId, run.session_id, prose);
      return;
    }
    // The stored stream can already hold earlier assistant turns plus a partial
    // prefix of this response. Replace only that live prefix so the final answer
    // is neither truncated nor duplicated.
    const overlap = wrapProseOverlap(shown, prose);
    const combined = overlap > 0
      ? shown.slice(0, shown.length - overlap) + prose
      : shown.length > 0 ? shown + "\n\n" + prose : prose;
    this.#replaceRunDelta(runId, run.session_id, combined);
  }

  #budgetBeforeTool(conversation: string, id: string, name: string) {
    const runId = this.#budgetRun(conversation);
    if (!runId) return null;
    const state = this.#mainChatBudgets.get(runId)!;
    // An old checkpoint may resume directly in a tool without replaying afterResponse.
    if (!state.admitted.includes(id) && !state.refused.includes(id)) {
      this.#updateBudget(runId, (budget, now) => {
        const isGated = this.#budgetGated(runId, name);
        if (budget.exhaustedAt !== null && isGated) {
          budget.refused.push(id);
        } else {
          budget.admitted.push(id);
          if (isGated && !budget.countedToolCalls.includes(id)) {
            budget.countedToolCalls.push(id);
            budget.toolCallsUsed++;
            if (
              budget.exhaustedAt === null &&
              budget.maxToolCalls !== null &&
              budget.toolCallsUsed >= budget.maxToolCalls
            ) {
              budget.reason = "toolCalls";
              budget.exhaustedAt = now;
            }
          }
        }
        if (!budget.running.includes(id)) budget.running.push(id);
        budget.phase = "tools";
      });
    }
    if (state.refused.includes(id) || state.outcome) {
      const hint = this.#budgetExhaustedHint(state);
      this.#recordToolCall({
        runId, callId: id, toolName: name, status: "refused", output: hint,
      });
      console.log({ event: "main_chat_external_refused", runId, reason: state.reason, round: state.round });
      return hint;
    }
    if (this.#isBudgetExternal(runId, name)) {
      this.#startExternalTool({ runId, callId: id });
    }
    return null;
  }

  #startExternalTool({ runId, callId }: { runId: string; callId: string }) {
    const state = this.#mainChatBudgets.get(runId);
    if (!state || !state.admitted.includes(callId) || state.external.includes(callId)) return;
    this.#updateBudget(runId, budget => {
      if (budget.lastExternalRound !== budget.round) {
        budget.externalRounds++;
        budget.lastExternalRound = budget.round;
      }
      budget.external.push(callId);
    });
  }

  #finishExternalTool({ runId, callId }: { runId: string; callId: string }) {
    if (!this.#mainChatBudgets.get(runId)?.external.includes(callId)) return;
    // Returning a Pi checkpoint for a machine resource is not completion.
    // An owner wait is accounted separately by syncBudgetClock.
    const waiting = this.ctx.storage.sql.exec(
      `SELECT 1 FROM bot_screen_waits WHERE run_id = ? AND call_id = ?
       UNION ALL SELECT 1 FROM bot_async_jobs WHERE run_id = ? AND call_id = ?
       UNION ALL SELECT 1 FROM bot_folder_waits WHERE run_id = ? AND blocking_call_id = ? LIMIT 1`,
      runId, callId, runId, callId, runId, callId,
    ).toArray();
    if (waiting.length) return;
    this.#updateBudget(runId, state => {
      state.external = state.external.filter(id => id !== callId);
    });
  }

  #budgetAfterTool(conversation: string, id: string): string | undefined {
    const runId = this.#budgetRun(conversation);
    if (!runId) return;
    this.#updateBudget(runId, state => {
      state.running = state.running.filter(call => call !== id);
      state.external = state.external.filter(call => call !== id);
    });
    const state = this.#mainChatBudgets.get(runId);
    return state?.refused.includes(id) ? this.#budgetExhaustedHint(state) : undefined;
  }

  #budgetToolNote(conversation: string, id: string): string | undefined {
    const runId = this.#budgetRun(conversation);
    if (!runId) return undefined;
    return this.#budgetHint(runId, id) ?? undefined;
  }

  #budgetHint(runId: string, id: string) {
    const state = this.#mainChatBudgets.get(runId);
    if (!state || state.refused.includes(id) || state.waiting.includes(id)) return null;
    if (state.notedToolCalls.includes(id)) return null;
    if (state.exhaustedAt !== null) {
      if (state.hinted) return null;
      state.hinted = true;
      state.notedToolCalls.push(id);
      this.#saveBudget(runId);
      return this.#budgetExhaustedHint(state);
    }
    if (!state.countedToolCalls.includes(id)) return null;
    const note = formatToolCallBudgetNote(state);
    if (!note) return null;
    state.notedToolCalls.push(id);
    this.#saveBudget(runId);
    return note;
  }

  #budgetAfterRound(conversation: string) {
    const runId = this.#budgetRun(conversation);
    if (!runId) return false;
    this.#updateBudget(runId, state => {
      if (state.phase !== "tools") return;
      // A restart may replay a committed start_work without executing its body again.
      const works = this.#budgetWorks(runId);
      state.workIds = works.map(work => work.id);
      endBudgetRound(state);
    });
    return Boolean(this.#mainChatBudgets.get(runId)?.outcome);
  }

  #budgetApprovals(runId: string) {
    return this.ctx.storage.sql.exec<{ approval_id: string; call_id: string }>(
      `SELECT approval_id, call_id FROM bot_step_approvals WHERE run_id = ?
       UNION ALL SELECT approval_id, call_id FROM connector_parked_approvals WHERE run_id = ?`, runId, runId,
    ).toArray();
  }

  #syncBudgetWaits(runId: string) {
    if (!this.#mainChatBudgets.has(runId)) return;
    const waits = this.#budgetApprovals(runId);
    this.#updateBudget(runId, state => {
      state.waiting = waits.map(row => row.call_id);
      if (state.handoffAt !== null || state.outcome === "handoff") {
        for (const { approval_id: id } of waits) {
          if (this.#cancellingApprovals.has(id)) continue;
          this.#cancellingApprovals.add(id);
          this.ctx.waitUntil(this.#cancelBudgetApproval(id).catch(() => {
            this.#scheduleApprovalReconcile();
          }).finally(() => this.#cancellingApprovals.delete(id)));
        }
      }
    });
  }

  async #cancelBudgetApproval(id: string) {
    const approval = await this.#hub().getApproval(id);
    if (approval?.status === "pending") {
      const cancelled = approval.kind === "step"
        ? await this.#hub().cancelStepApproval(id, this.#now())
        : await this.#hub().resolveApproval(id, { status: "cancelled" });
      if (cancelled) this.#emitApprovalEvent("resolved", toApiApproval(cancelled));
    }
    await this.#wakeStepApproval(id, "deny");
    await this.#connectors.wakeApproval(id, "deny");
  }

  #formatLiveWorksNote(): string {
    const active = this.ctx.storage.sql
      .exec<WorkRow>(
        `SELECT * FROM bot_work
          WHERE state IN ('running', 'needs_you', 'paused', 'queued')
          ORDER BY COALESCE(started_at, created_at) DESC, id DESC
          LIMIT 10`,
      )
      .toArray();
    const recentLimit = active.length === 0 ? 5 : 3;
    const recent = this.ctx.storage.sql
      .exec<WorkRow>(
        `SELECT * FROM bot_work
          WHERE state NOT IN ('running', 'needs_you', 'paused', 'queued')
          ORDER BY COALESCE(finished_at, started_at, created_at) DESC, id DESC
          LIMIT ?`,
        recentLimit,
      )
      .toArray();
    return formatLiveWorksContext([...active, ...recent]);
  }

  #buildRuntimeBaseBody(
    now: Date,
    timeZone: string,
    volatilePrompt: string,
    origin: Origin,
    routineName: string | undefined,
    includeLiveWorks: boolean,
    routineId?: string,
  ): string {
    const routineLine = routineContextLine(origin, routineName, routineId);
    const liveWorks = includeLiveWorks ? this.#formatLiveWorksNote() : "";
    const baseLines = [
      currentDateLine(now, timeZone),
      ...volatilePrompt.split("\n"),
      ...(routineLine ? [routineLine] : []),
      ...(liveWorks ? [liveWorks] : []),
    ];
    return baseLines.join("\n");
  }

  #scheduleCeilingCheck(runId: string): void {
    if (this.#ceilingTimers.has(runId)) return;
    if (this.#ceilingChecks.has(runId)) {
      this.#ceilingRerun.add(runId);
      return;
    }
    const timer = setTimeout(() => {
      this.#ceilingTimers.delete(runId);
      const check = this.#checkRunCeiling(runId)
        .then(() => undefined)
        .catch(() => undefined);
      this.#ceilingChecks.set(runId, check);
      void check.finally(() => {
        this.#ceilingChecks.delete(runId);
        if (this.#ceilingRerun.delete(runId)) this.#scheduleCeilingCheck(runId);
      });
    }, 100);
    this.#ceilingTimers.set(runId, timer);
  }

  async #notifyOutcomeForRun(
    run: RunRow,
    outcome: "finished" | "failed" | "ceiling",
    reason: string | null,
  ): Promise<void> {
    try {
      const routine = run.origin === "routine";
      if (!routine) {
        const elapsed = this.#now() - run.started_at;
        if (elapsed < this.#longChatNotifyMs()) return;
        if (this.#isSessionBeingViewed(run.session_id)) return;
      }
      await this.#hub().notifyRunOutcome({
        botId: run.bot_id,
        sessionId: run.session_id,
        runId: run.id,
        origin: routine ? "routine" : "chat",
        outcome,
        reason,
      });
    } catch {
      // Notifications are best effort and never change the run result.
    }
  }

  #recordToolCall(input: {
    runId: string | null;
    callId: string;
    toolName: string;
    status: "started" | "finished" | "refused" | "error" | "skipped_machine_offline";
    output?: string;
    machineId?: string;
    machineName?: string;
    connector?: boolean;
  }): void {
    if (input.runId && input.toolName === "start_work" && input.status === "finished") {
      const runId = input.runId;
      let handedOff = false;
      this.#updateBudget(runId, (state, now) => {
        const before = state.handoffAt;
        rememberHandoff(state, this.#budgetWorks(runId).map(work => work.id), now);
        handedOff = before === null && state.handoffAt !== null;
      });
      if (handedOff) this.#syncBudgetWaits(runId);
    }
    if (input.status === "skipped_machine_offline" && input.runId) {
      const duplicate = this.ctx.storage.sql
        .exec<{ id: number }>(
          "SELECT id FROM bot_tool_calls WHERE run_id = ? AND call_id = ? AND status = 'skipped_machine_offline' LIMIT 1",
          input.runId,
          input.callId,
        )
        .toArray()[0];
      if (duplicate) return;
    }
    const createdAt = this.#now();
    this.ctx.storage.sql.exec(
      "INSERT INTO bot_tool_calls (run_id, call_id, tool_name, status, output, machine_name, target, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      input.runId,
      input.callId,
      input.toolName,
      input.status,
      input.output ?? null,
      input.machineName ?? null,
      input.connector ? "connector" : input.machineId ? "computer" : "bot",
      createdAt,
    );
    if (input.status !== "started") this.#busyCalls.delete(`${input.runId}:${input.callId}`);
    if (input.runId && input.machineId && input.status === "started") {
      this.ctx.storage.sql.exec(
        `UPDATE bot_runs SET active_machine_id = ?, active_machine_name = ?, updated_at = ?
         WHERE id = ? AND status IN ${ACTIVE_STATUSES}`,
        input.machineId,
        input.machineName ?? null,
        createdAt,
        input.runId,
      );
    }
    const run = input.runId ? this.#runRow(input.runId) : null;
    if (run) {
      const toolUse = this.#runToolUse(run.id);
      this.#appendEvent("run.tool", {
        sessionId: run.session_id,
        runId: run.id,
        toolName: input.toolName,
        status: input.status === "started" ? "started" : input.status,
        ...(input.machineId ? { machineId: input.machineId } : {}),
        ...(input.machineName ? { machineName: input.machineName } : {}),
        ...(toolUse ? { toolUse } : {}),
      });
      this.#syncRunClock(run.id);
      this.#emitWork(run.id);
    }
  }

  // -------------------------------------------------------------------------
  // Work (the Deck's view of bot_runs)
  // -------------------------------------------------------------------------

  /** Tool calls of one run that started and have no outcome yet, newest first. */
  #openToolCalls(runId: string): ToolCallRow[] {
    return this.ctx.storage.sql
      .exec<ToolCallRow>(
        `SELECT * FROM bot_tool_calls t WHERE t.run_id = ? AND t.status = 'started'
           AND NOT EXISTS (SELECT 1 FROM bot_tool_calls d
             WHERE d.run_id = t.run_id AND d.call_id = t.call_id AND d.id > t.id)
         ORDER BY t.id DESC`,
        runId,
      )
      .toArray();
  }

  #hasParkedApproval(runId: string): boolean {
    const connector = this.ctx.storage.sql
      .exec("SELECT 1 FROM connector_parked_approvals WHERE run_id = ? LIMIT 1", runId)
      .toArray();
    if (connector.length > 0) return true;
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM bot_step_approvals WHERE run_id = ? LIMIT 1", runId)
        .toArray().length > 0
    );
  }

  async #wakeStepApproval(approvalId: string, decision: ApiApprovalDecision): Promise<"signaled" | "missing" | "failed"> {
    const row = this.ctx.storage.sql
      .exec<{ task_id: number; run_id: string; call_id: string }>(
        "SELECT task_id, run_id, call_id FROM bot_step_approvals WHERE approval_id = ?",
        approvalId,
      )
      .toArray()[0];
    if (!row) return "missing";
    const run = this.#runRow(row.run_id);
    if (!run || (run.status !== "running" && run.status !== "paused" && run.status !== "stopping")) {
      this.ctx.storage.sql.exec("DELETE FROM bot_step_approvals WHERE approval_id = ?", approvalId);
      this.#clearParkedTool(row.run_id, row.call_id);
      return "missing";
    }
    try {
      const result = await this.pi.signal(
        row.task_id as never,
        ApprovalSignal,
        approvalId,
        { decision },
      );
      return result === "delivered" || result === "duplicate" ? "signaled" : "missing";
    } catch {
      return "failed";
    }
  }

  async #reconcileParkedStepApprovals(): Promise<boolean> {
    const rows = this.ctx.storage.sql
      .exec<{ approval_id: string; task_id: number; run_id: string; call_id: string }>(
        "SELECT approval_id, task_id, run_id, call_id FROM bot_step_approvals",
      )
      .toArray();
    if (rows.length === 0) return false;
    const hub = this.#hub();
    let retry = false;
    const now = this.#now();
    for (const row of rows) {
      const run = this.#runRow(row.run_id);
      if (!run || (run.status !== "running" && run.status !== "paused" && run.status !== "stopping")) {
        this.ctx.storage.sql.exec("DELETE FROM bot_step_approvals WHERE approval_id = ?", row.approval_id);
        this.#clearParkedTool(row.run_id, row.call_id);
        continue;
      }
      const approval = await hub.getApproval(row.approval_id).catch(() => undefined);
      if (approval === undefined) {
        retry = true;
        continue;
      }
      if (!approval) {
        this.ctx.storage.sql.exec("DELETE FROM bot_step_approvals WHERE approval_id = ?", row.approval_id);
        this.#clearParkedTool(row.run_id, row.call_id);
        continue;
      }
      if (approval.status === "pending") {
        if (approval.expiresAt !== null && approval.expiresAt <= now) {
          const expired = await hub
            .resolveApproval(row.approval_id, { status: "expired", resolvedAt: now })
            .catch(() => undefined);
          if (!expired) {
            retry = true;
            continue;
          }
          const outcome = await this.#wakeStepApproval(row.approval_id, "deny");
          if (outcome === "failed") retry = true;
        }
        continue;
      }
      const decision: ApiApprovalDecision =
        approval.decision === "allow_once" ? "allow_once" : "deny";
      const outcome = await this.#wakeStepApproval(row.approval_id, decision);
      if (outcome === "failed") retry = true;
    }
    return retry;
  }

  #setComputerBusy(callKey: string, busy: boolean): void {
    if (this.#busyCalls.has(callKey) === busy) return;
    if (busy) this.#busyCalls.add(callKey);
    else this.#busyCalls.delete(callKey);
    const runId = callKey.slice(0, callKey.indexOf(":"));
    // N3: keep run clock aligned when a computer flips busy/unbusy.
    this.#syncRunClock(runId);
    this.#emitWork(runId);
  }

  #screenWaitForRun(runId: string): ScreenWaitRow | null {
    return (
      this.ctx.storage.sql
        .exec<ScreenWaitRow>(
          "SELECT * FROM bot_screen_waits WHERE run_id = ? ORDER BY created_at ASC LIMIT 1",
          runId,
        )
        .toArray()[0] ?? null
    );
  }

  #screenWaitsForRunMachine(runId: string, machineId: string): ScreenWaitRow[] {
    return this.ctx.storage.sql
      .exec<ScreenWaitRow>(
        "SELECT * FROM bot_screen_waits WHERE run_id = ? AND machine_id = ?",
        runId,
        machineId,
      )
      .toArray();
  }

  #pruneStaleScreenWaits(activeRunIds: readonly string[]): void {
    if (activeRunIds.length === 0) {
      this.ctx.storage.sql.exec("DELETE FROM bot_screen_waits");
      return;
    }
    const placeholders = activeRunIds.map(() => "?").join(", ");
    this.ctx.storage.sql.exec(
      `DELETE FROM bot_screen_waits WHERE run_id NOT IN (${placeholders})`,
      ...activeRunIds,
    );
  }

  /**
   * Finding 9 & C: keeps `bot_runs` clock aligned with `#workItem`'s `waitingOn`
   * rule — only pauses while running when nothing else in the run is moving.
   */
  #parkedApprovalCallIds(runId: string): Set<string> {
    const ids = new Set<string>();
    for (const row of this.ctx.storage.sql
      .exec<{ call_id: string }>(
        "SELECT call_id FROM bot_step_approvals WHERE run_id = ?",
        runId,
      )
      .toArray()) {
      ids.add(row.call_id);
    }
    return ids;
  }

  #syncRunClock(runId: string): void {
    this.#syncBudgetWaits(runId);
    const row = this.#runRow(runId);
    if (!row || row.status !== "running" || row.paused === 1) return;
    const open = this.#openToolCalls(runId);
    const parkedApprovalCalls = this.#parkedApprovalCallIds(runId);
    const movingOpen = open.filter(
      (call) => !this.#busyCalls.has(`${runId}:${call.call_id}`) && !parkedApprovalCalls.has(call.call_id),
    );
    const busyCount = open.filter((call) => this.#busyCalls.has(`${runId}:${call.call_id}`)).length;
    const waiting =
      movingOpen.length === 0 &&
      (this.#hasParkedApproval(runId) ||
        this.#screenWaitForRun(runId) !== null ||
        busyCount > 0);
    const now = this.#now();
    if (waiting && row.clock_started_at !== null) {
      this.ctx.storage.sql.exec(
        `UPDATE bot_runs
            SET active_ms = active_ms + MAX(0, ? - clock_started_at),
                clock_started_at = NULL,
                updated_at = ?
          WHERE id = ? AND status = 'running'`,
        now,
        now,
        runId,
      );
    } else if (!waiting && row.clock_started_at === null) {
      this.ctx.storage.sql.exec(
        `UPDATE bot_runs
            SET clock_started_at = ?,
                updated_at = ?
          WHERE id = ? AND status = 'running' AND paused = 0`,
        now,
        now,
        runId,
      );
    }
  }

  #recordScreenWait(input: ScreenWaitRecord): void {
    const now = this.#now();
    this.ctx.storage.sql.exec(
      `INSERT INTO bot_screen_waits
         (run_id, machine_id, machine_name, call_id, task_id,
          holder_bot_id, holder_bot_name, holder_session_id, holder_session_title,
          expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, call_id) DO UPDATE SET
         machine_id = excluded.machine_id,
         machine_name = excluded.machine_name,
         task_id = excluded.task_id,
         holder_bot_id = excluded.holder_bot_id,
         holder_bot_name = excluded.holder_bot_name,
         holder_session_id = excluded.holder_session_id,
         holder_session_title = excluded.holder_session_title,
         expires_at = excluded.expires_at`,
      input.runId,
      input.machineId,
      input.machineName,
      input.callId,
      input.taskId as number,
      input.holderBotId,
      input.holderBotName,
      input.holderSessionId,
      input.holderSessionTitle,
      input.expiresAt,
      now,
    );
    // Rule 6 & Finding C: pause active clock only when nothing else in the run is moving.
    this.#syncRunClock(input.runId);
    this.#emitWork(input.runId);
  }

  #clearScreenWait(runId: string, callId?: string, machineId?: string): void {
    // Adjustment B: do nothing unless a wait row actually existed and was deleted.
    const exists =
      callId !== undefined
        ? this.ctx.storage.sql
            .exec<{ present: number }>(
              "SELECT 1 AS present FROM bot_screen_waits WHERE run_id = ? AND call_id = ? LIMIT 1",
              runId,
              callId,
            )
            .toArray().length > 0
        : machineId !== undefined
          ? this.ctx.storage.sql
              .exec<{ present: number }>(
                "SELECT 1 AS present FROM bot_screen_waits WHERE run_id = ? AND machine_id = ? LIMIT 1",
                runId,
                machineId,
              )
              .toArray().length > 0
          : this.ctx.storage.sql
              .exec<{ present: number }>(
                "SELECT 1 AS present FROM bot_screen_waits WHERE run_id = ? LIMIT 1",
                runId,
              )
              .toArray().length > 0;
    if (!exists) return;

    if (callId !== undefined) {
      this.ctx.storage.sql.exec(
        "DELETE FROM bot_screen_waits WHERE run_id = ? AND call_id = ?",
        runId,
        callId,
      );
    } else if (machineId !== undefined) {
      this.ctx.storage.sql.exec(
        "DELETE FROM bot_screen_waits WHERE run_id = ? AND machine_id = ?",
        runId,
        machineId,
      );
    } else {
      this.ctx.storage.sql.exec("DELETE FROM bot_screen_waits WHERE run_id = ?", runId);
    }
    this.#syncRunClock(runId);
    this.#emitWork(runId);
  }

  async #signalScreenWaitersForRun(
    runId: string,
    payload: { kind: "granted" | "timeout" | "offline" | "reacquire"; fence?: number; needsLook?: boolean; reason?: string; holderName?: string },
    machineId?: string,
  ): Promise<boolean> {
    const waits = machineId
      ? this.#screenWaitsForRunMachine(runId, machineId)
      : this.ctx.storage.sql
          .exec<ScreenWaitRow>("SELECT * FROM bot_screen_waits WHERE run_id = ?", runId)
          .toArray();
    let accepted = false;
    for (const row of waits) {
      const result = await this.pi.signal(
        row.task_id as never,
        ScreenLeaseSignal,
        `${runId}:${row.machine_id}`,
        payload,
      );
      if (result === "delivered" || result === "duplicate") accepted = true;
    }
    return accepted;
  }

  /** Called by the Hub outbox when a screen lease wakeup is ready for this bot. */
  async onScreenLeaseWake(wakeup: ScreenWakeupRecord): Promise<{ delivered: boolean; gone?: boolean }> {
    await this.#ensureReady();
    const run = this.#runRow(wakeup.runId);
    const active = run !== null && ["running", "paused", "stopping"].includes(run.status);
    if (!run || run.status !== "running") {
      // Finding 13: never swallow a release failure — return delivered: false so Hub retries.
      if (wakeup.kind === "granted") {
        try {
          if (wakeup.fence !== null) {
            await this.#hub().releaseScreenIfMatch({
              machineId: wakeup.machineId,
              botId: this.botId,
              sessionId: wakeup.sessionId,
              runId: wakeup.runId,
              fence: wakeup.fence,
            });
          } else {
            await this.#hub().releaseScreenForRun({
              botId: this.botId,
              sessionId: wakeup.sessionId,
              runId: wakeup.runId,
              ended: !active,
            });
          }
        } catch {
          return { delivered: false };
        }
      }
      return { delivered: true, gone: !active };
    }
    const waits = this.#screenWaitsForRunMachine(wakeup.runId, wakeup.machineId);
    if (waits.length === 0) {
      // Finding 6 & A: a grant wakeup that nobody is waiting for releases
      // exactly that fence so it is never stranded for 60s.
      if (wakeup.kind === "granted" && wakeup.fence !== null) {
        try {
          await this.#hub().releaseScreenIfMatch({
            machineId: wakeup.machineId,
            botId: this.botId,
            sessionId: wakeup.sessionId,
            runId: wakeup.runId,
            fence: wakeup.fence,
          });
        } catch {
          return { delivered: false };
        }
      }
      return { delivered: true };
    }
    // Round-1 #5: if a run is parked waiting for an approval and another
    // computer promotes its waiting call, never hold the lease or act while
    // approval is pending. Release that exact fence and wake the waiter cleanly.
    if (wakeup.kind === "granted" && this.#hasParkedApproval(wakeup.runId)) {
      if (wakeup.fence !== null) {
        try {
          await this.#hub().releaseScreenIfMatch({
            machineId: wakeup.machineId,
            botId: this.botId,
            sessionId: wakeup.sessionId,
            runId: wakeup.runId,
            fence: wakeup.fence,
          });
        } catch {
          return { delivered: false };
        }
      }
      try {
        await this.#signalScreenWaitersForRun(
          wakeup.runId,
          { kind: "reacquire", reason: "approval_parked" },
          wakeup.machineId,
        );
      } catch {
        return { delivered: false };
      }
      this.#clearScreenWait(wakeup.runId, undefined, wakeup.machineId);
      return { delivered: true };
    }
    if (wakeup.kind === "holder_changed") {
      if (wakeup.holder) {
        this.ctx.storage.sql.exec(
          `UPDATE bot_screen_waits
              SET holder_bot_id = ?, holder_bot_name = ?,
                  holder_session_id = ?, holder_session_title = ?
            WHERE run_id = ? AND machine_id = ?`,
          wakeup.holder.botId,
          wakeup.holder.botName,
          wakeup.holder.sessionId,
          wakeup.holder.sessionTitle,
          wakeup.runId,
          wakeup.machineId,
        );
        this.#emitWork(wakeup.runId);
      }
      return { delivered: true };
    }
    const holderName =
      wakeup.holder && wakeup.holder.botId === this.botId
        ? wakeup.holder.sessionTitle
        : wakeup.holder?.botName;
    const payload = {
      kind: wakeup.kind,
      ...(wakeup.fence !== null ? { fence: wakeup.fence } : {}),
      ...(wakeup.kind === "granted" ? { needsLook: wakeup.needsLook } : {}),
      ...(wakeup.reason ? { reason: wakeup.reason } : {}),
      ...(holderName ? { holderName } : {}),
    };
    let accepted = false;
    try {
      accepted = await this.#signalScreenWaitersForRun(wakeup.runId, payload, wakeup.machineId);
    } catch {
      return { delivered: false };
    }
    if (!accepted && wakeup.kind === "granted" && wakeup.fence !== null) {
      try {
        await this.#hub().releaseScreenIfMatch({
          machineId: wakeup.machineId,
          botId: this.botId,
          sessionId: wakeup.sessionId,
          runId: wakeup.runId,
          fence: wakeup.fence,
        });
      } catch {
        return { delivered: false };
      }
    }
    return { delivered: true };
  }

  /** One Deck row, or null when the run's chat was deleted. */
  #workItem(row: RunRow): ApiWorkItem | null {
    const session = this.ctx.storage.sql
      .exec<{ title: string }>("SELECT title FROM bot_sessions WHERE hub_id = ?", row.session_id)
      .toArray()[0];
    if (!session) return null;
    const active = ["running", "paused", "stopping"].includes(row.status);
    const open = active ? this.#openToolCalls(row.id) : [];
    const busy = open.filter((call) => this.#busyCalls.has(`${row.id}:${call.call_id}`));
    const screenWait = row.status === "running" ? this.#screenWaitForRun(row.id) : null;
    const parkedApprovalCalls = this.#parkedApprovalCallIds(row.id);
    const hasMovingOpen = open.some(
      (call) => !this.#busyCalls.has(`${row.id}:${call.call_id}`) && !parkedApprovalCalls.has(call.call_id),
    );
    // Waiting only when nothing else in this run is moving.
    const waitingOn: ApiWorkWaiting | null =
      row.status !== "running" || hasMovingOpen
        ? null
        : this.#hasParkedApproval(row.id)
          ? { kind: "approval" }
          : screenWait
            ? {
                kind: "screen",
                machineId: screenWait.machine_id,
                machineName: plainLabel(screenWait.machine_name),
                holderBotId: screenWait.holder_bot_id,
                holderBotName: plainLabel(screenWait.holder_bot_name),
                holderSessionId: screenWait.holder_session_id,
                holderSessionTitle: plainLabel(screenWait.holder_session_title),
                sameBot: screenWait.holder_bot_id === row.bot_id,
              }
            : busy.length > 0
              ? { kind: "computer", name: plainLabel(busy[0]!.machine_name ?? "") }
              : null;
    const call = open[0];
    const target = call?.target as ToolTarget | undefined;
    return {
      runId: row.id,
      botId: row.bot_id,
      sessionId: row.session_id,
      sessionTitle: session.title,
      origin: row.origin === "routine" ? "routine" : "chat",
      state: waitingOn ? "waiting" : (row.status as ApiWorkState),
      waitingOn,
      startedAt: row.started_at,
      activeMs: row.active_ms,
      clockStartedAt: row.clock_started_at,
      action: !active
        ? null
        : call
          ? toolAction(call.tool_name, target ?? "bot", call.machine_name)
          : waitingOn
            ? null
            : THINKING_ACTION,
      computer:
        screenWait
          ? { id: screenWait.machine_id, name: plainLabel(screenWait.machine_name) }
          : target === "computer" && row.active_machine_id
            ? { id: row.active_machine_id, name: plainLabel(row.active_machine_name ?? "") }
            : null,
      finishedAt: active ? null : row.finished_at,
      result: active ? null : (row.result_text ?? this.#legacyResult(row.id)),
      offlineComputers:
        !active && row.origin === "routine" ? this.#routineSkippedMachines(row.id) : [],
    };
  }

  /** Runs that finished before results were stored still have their messages. */
  #legacyResult(runId: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<MessageRow>("SELECT * FROM bot_messages WHERE run_id = ?", runId)
      .toArray();
    const reply = rows.find((row) => row.role === "assistant");
    if (reply) return resultLine(reply.text);
    const outcome = rows.find((row) => row.outcome_json)?.outcome_json;
    if (!outcome) return null;
    try {
      return resultLine((JSON.parse(outcome) as { text?: string }).text);
    } catch {
      return null;
    }
  }

  /** Sends the run's Deck row when it changed. Only the latest one is stored. */
  #insertWorkEvent(runId: string): ApiEvent | null {
    const row = this.#runRow(runId);
    if (!row) return null;
    if (row.work_id) {
      return this.#insertWorkV2Event(row.work_id);
    }
    const item = this.#workItem(row);
    if (!item) return null;
    const json = JSON.stringify(item);
    if (this.#lastWork.get(runId) === json) return null;
    if (item.finishedAt === null) this.#lastWork.set(runId, json);
    else this.#lastWork.delete(runId);
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_events WHERE event_type = 'work.changed' AND run_id = ?",
      runId,
    );
    return this.#insertEventRow("work.changed", { sessionId: item.sessionId, runId, item });
  }

  /** Emits `work.changed` keyed and deduplicated by `work_id`. */
  #insertWorkV2Event(workId: string): ApiEvent | null {
    refreshWorkWatch(this.ctx.storage.sql, this.#now(), workId);
    this.#syncWorkIntents();
    const row = this.#workRow(workId);
    if (!row) return null;
    const work = this.#enrichWorkV2(row);
    const json = JSON.stringify(work);
    if (this.#lastWorkV2.get(workId) === json) return null;
    if (work.finishedAt === null) this.#lastWorkV2.set(workId, json);
    else this.#lastWorkV2.delete(workId);
    const item = workToLegacyWorkItem(work);
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_events WHERE event_type = 'work.changed' AND call_id = ?",
      workId,
    );
    return this.#insertEventRow(
      "work.changed",
      {
        sessionId: work.threadSessionId,
        runId: work.id,
        workId: work.id,
        work,
        item,
      },
      workId,
    );
  }

  #emitWorkV2(workId: string): void {
    const event = this.#insertWorkV2Event(workId);
    if (event) this.#publishEvent(event);
  }

  #emitWork(runId: string): void {
    const event = this.#insertWorkEvent(runId);
    if (event) this.#publishEvent(event);
  }

  /** Stores the result line of a run that just ended, then sends its last row. */
  #finishWork(runId: string, text: string | null): void {
    this.ctx.storage.sql.exec(
      "UPDATE bot_runs SET result_text = ? WHERE id = ?",
      resultLine(text),
      runId,
    );
    this.#emitWork(runId);
  }

  /** Active runs of every chat, plus one page of finished ones, newest first. */
  async listWork(
    botId: string,
    input: { cursor?: DeckCursor | null; limit?: number } = {},
  ): Promise<ApiWorkPage> {
    void botId;
    await this.#ensureReady();
    const limit = clampPageSize(input.limit);
    const at = input.cursor?.at ?? Number.MAX_SAFE_INTEGER;
    const rows = this.ctx.storage.sql
      .exec<RunRow>(
        `SELECT r.* FROM bot_runs r JOIN bot_sessions s ON s.hub_id = r.session_id
         WHERE r.status NOT IN ${ACTIVE_STATUSES} AND r.finished_at IS NOT NULL
           AND (r.finished_at < ? OR (r.finished_at = ? AND r.id < ?))
         ORDER BY r.finished_at DESC, r.id DESC LIMIT ?`,
        at,
        at,
        input.cursor?.id ?? "",
        limit + 1,
      )
      .toArray();
    const page = pageOf(rows, limit, (row) => ({ at: row.finished_at!, id: row.id }));
    const items = (list: RunRow[]) =>
      list.map((row) => this.#workItem(row)).filter((item): item is ApiWorkItem => item !== null);
    return {
      seq: this.#lastSeq(),
      at: this.#now(),
      active: input.cursor ? [] : items(this.#activeRunRows()),
      finished: items(page.rows),
      nextCursor: page.nextCursor,
    };
  }

  // -------------------------------------------------------------------------
  // Actions with an unknown result
  // -------------------------------------------------------------------------

  /**
   * Keeps a call that may have run. Stored here first, so a lost Hub call or a
   * restart can not drop it, then sent to the Hub, which stores it once.
   */
  #recordUnknownResult(input: UnknownResultReport): void {
    const run = this.#runRow(input.runId);
    // The owner's own stop is not a question for the owner.
    if (!run || run.status === "stopping") return;
    const started = this.ctx.storage.sql
      .exec(
        "SELECT 1 FROM bot_tool_calls WHERE run_id = ? AND call_id = ? AND status = 'started' LIMIT 1",
        input.runId,
        input.callId,
      )
      .toArray();
    // Never sent, so nothing can have happened.
    if (started.length === 0) return;
    const payload: UnknownResultInput = {
      ...input,
      toolName: plainLabel(input.toolName),
      target: { ...input.target, name: plainLabel(input.target.name) },
      botId: this.botId,
      sessionId: run.session_id,
      summary: unknownSummary(input.toolName, input.target.kind, input.target.name),
      createdAt: this.#now(),
    };
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO bot_unknown_outbox (call_key, payload_json) VALUES (?, ?)",
      `${input.runId}:${input.callId}`,
      JSON.stringify(payload),
    );
    this.ctx.waitUntil(this.#flushUnknownResults());
  }

  async #flushUnknownResults(): Promise<void> {
    const rows = this.ctx.storage.sql
      .exec<{ call_key: string; payload_json: string }>("SELECT * FROM bot_unknown_outbox")
      .toArray();
    for (const row of rows) {
      try {
        await this.#hub().recordUnknownResult(JSON.parse(row.payload_json) as UnknownResultInput);
      } catch {
        if (this.#unknownRetry !== null) return;
        const delay = Math.min(60_000, this.#hubRetryDelayMs() * 2 ** this.#unknownRetryAttempts);
        this.#unknownRetryAttempts = Math.min(10, this.#unknownRetryAttempts + 1);
        this.#unknownRetry = setTimeout(() => {
          this.#unknownRetry = null;
          this.ctx.waitUntil(this.#flushUnknownResults());
        }, delay);
        return;
      }
      this.#unknownRetryAttempts = 0;
      this.ctx.storage.sql.exec("DELETE FROM bot_unknown_outbox WHERE call_key = ?", row.call_key);
    }
  }

  /**
   * The one call an unknown result is about, from this chat's own transcript.
   * Null when it is gone, or when the run has different calls under the same id.
   */
  async #findCall(sessionId: string, runId: string, callId: string): Promise<TranscriptCall | null> {
    const run = this.#runRow(runId);
    if (!run) return null;
    const entries = (await this.#piSession(sessionId)?.messages()) ?? [];
    const found = new Map<string, TranscriptCall>();
    for (const message of entries.flatMap((entry) => entry.model ?? [])) {
      if (message.role !== "assistant" || message.timestamp < run.started_at) continue;
      if (run.finished_at !== null && message.timestamp > run.finished_at) continue;
      for (const block of message.content) {
        if (block.type !== "toolCall" || block.id !== callId) continue;
        const call = {
          id: block.id,
          name: block.name,
          arguments: (block.arguments ?? {}) as Record<string, unknown>,
          at: message.timestamp,
        };
        found.set(`${call.name}${JSON.stringify(call.arguments)}`, call);
      }
    }
    return found.size === 1 ? [...found.values()][0]! : null;
  }

  /** For the signed-in owner who opens an item: the arguments, as approval cards show them. */
  async getUnknownCallDetails(botId: string, id: string): Promise<ApiInboxCallDetails> {
    void botId;
    await this.#ensureReady();
    const known = await this.#hub().getUnknownCall(id);
    if (!known || known.item.botId !== this.botId) return { arguments: null };
    const call = await this.#findCall(known.item.sessionId, known.item.runId, known.callId);
    // A tool reached through a dispatcher holds its own arguments one level down.
    const inner = call && DISPATCHERS.has(call.name) ? call.arguments.args : null;
    const nested = typeof inner === "object" && inner !== null && !Array.isArray(inner);
    return {
      arguments: nested ? (inner as Record<string, unknown>) : (call?.arguments ?? null),
    };
  }

  /**
   * Called after an unknown result was settled, by the owner or by a late result.
   * Safe to repeat. "Try again" needs the exact call; without it nothing starts
   * and the owner is asked to say it again in the chat.
   */
  async applyUnknownResolution(botId: string, id: string): Promise<{ repeatInChat: boolean }> {
    void botId;
    await this.#ensureReady();
    const known = await this.#hub().getUnknownCall(id);
    const item = known?.item;
    if (!known || !item || item.botId !== this.botId || item.status === "pending") {
      return { repeatInChat: false };
    }
    const call = await this.#findCall(item.sessionId, item.runId, known.callId);
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO bot_unknown_notes
         (unknown_id, session_id, run_id, decision, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      item.id,
      item.sessionId,
      item.runId,
      item.status === "retry" && !call
        ? "repeat_in_chat"
        : item.status === "already_ran"
          ? "ran"
          : item.status,
      unknownNote(item, call),
      this.#now(),
    );
    // The note is safe now; starting its turn must not hold up the owner.
    this.ctx.waitUntil(this.#continueAfterUnknown().catch(() => undefined));
    const saved = this.ctx.storage.sql
      .exec<{ decision: string }>(
        "SELECT decision FROM bot_unknown_notes WHERE unknown_id = ?",
        item.id,
      )
      .toArray()[0];
    return { repeatInChat: saved?.decision === "repeat_in_chat" };
  }

  /**
   * Called when a computer reports late that a step ran which the owner asked to
   * try again. Under the send lock the note is either delivered or it is not; an
   * undelivered one is replaced, so the step is not repeated.
   */
  async cancelUndeliveredRetry(botId: string, id: string): Promise<void> {
    void botId;
    await this.#ensureReady();
    const existing = this.ctx.storage.sql
      .exec<{ session_id: string }>(
        "SELECT session_id FROM bot_unknown_notes WHERE unknown_id = ? LIMIT 1",
        id,
      )
      .toArray()[0];
    const lockKey = existing?.session_id ?? `unknown:${id}`;
    await this.#withSessionLock(lockKey, async () => {
      const saved = this.ctx.storage.sql
        .exec<UnknownNoteRow>(
          "SELECT * FROM bot_unknown_notes WHERE unknown_id = ? AND (delivered_at IS NOT NULL OR decision = 'ran')",
          id,
        )
        .toArray()[0];
      if (!saved) await this.#replaceRetryThatRan(id);
    });
  }

  /** Needs the send lock. The owner's answer may not have reached this bot yet. */
  async #replaceRetryThatRan(id: string): Promise<void> {
    const known = await this.#hub().retryAlreadyRan(this.botId, id);
    if (!known) return;
    const { item, callId } = known;
    const note = unknownNote(item, await this.#findCall(item.sessionId, item.runId, callId));
    this.ctx.storage.sql.exec(
      `INSERT INTO bot_unknown_notes (unknown_id, session_id, run_id, decision, note, created_at)
       VALUES (?, ?, ?, 'ran', ?, ?)
       ON CONFLICT (unknown_id) DO UPDATE SET decision = 'ran', note = excluded.note
         WHERE delivered_at IS NULL`,
      item.id,
      item.sessionId,
      item.runId,
      note,
      this.#now(),
    );
  }

  /** Needs the send lock. Asked right before delivery, as a restart may come before the Hub's call. */
  async #dropRetriesThatRan(sessionId: string): Promise<void> {
    for (const note of this.#pendingUnknownNotes(sessionId)) {
      if (note.decision === "retry" || note.decision === "repeat_in_chat") {
        await this.#replaceRetryThatRan(note.unknown_id);
      }
    }
  }

  #pendingRetries(sessionId?: string): UnknownNoteRow[] {
    return this.#pendingUnknownNotes(sessionId).filter((note) => note.decision === "retry");
  }

  #pendingUnknownNotes(sessionId?: string): UnknownNoteRow[] {
    return this.ctx.storage.sql
      .exec<UnknownNoteRow>(
        `SELECT * FROM bot_unknown_notes
         WHERE delivered_at IS NULL AND (? IS NULL OR session_id = ?) ORDER BY created_at ASC`,
        sessionId ?? null,
        sessionId ?? null,
      )
      .toArray();
  }

  #markUnknownNotes(notes: readonly UnknownNoteRow[], at: number | null): void {
    for (const note of notes) {
      this.ctx.storage.sql.exec(
        "UPDATE bot_unknown_notes SET delivered_at = ? WHERE unknown_id = ?",
        at,
        note.unknown_id,
      );
    }
  }

  /**
   * "Try again" starts one turn in the chat it came from as soon as that chat is
   * idle. "It happened" needs no turn of its own, so that
   * note waits for the next message. Either way a note is delivered once.
   */
  async #continueAfterUnknown(): Promise<void> {
    await this.#gate;
    const sessions = new Set(this.#pendingRetries().map((note) => note.session_id));
    for (const sessionId of sessions) {
      await this.#withSessionLock(sessionId, async () => {
        await this.#dropRetriesThatRan(sessionId);
        const retry = this.#pendingRetries(sessionId)[0];
        const run = retry ? this.#runRow(retry.run_id) : null;
        if (
          !retry ||
          !run ||
          this.#activeRunRowForSession(sessionId) ||
          this.#queuedCountForSession(sessionId) > 0
        ) {
          return;
        }
        await this.#sendMessage(
          {
            botId: this.botId,
            sessionId,
            sessionTitle: run.session_title,
            text: retry.note,
            timeZone: run.timezone,
          },
          { origin: "chat", source: "maintenance", continuation: true, tryAgain: true },
        );
        // One chat that can not start must not hold up the others.
      }).catch(() => undefined);
    }
  }

  async getDebugState(botId: string): Promise<any> {
    void botId;
    await this.#ensureReady();
    return {
      activeRun: this.#activeRun(),
      activeRuns: this.#activeRuns(),
      parkedTools: this.ctx.storage.sql
        .exec<ParkedToolRow>("SELECT * FROM bot_parked_tools ORDER BY task_id ASC")
        .toArray()
        .map((row) => ({
          taskId: row.task_id,
          runId: row.run_id,
          callId: row.call_id,
          toolName: row.tool_name,
        })),
      asyncJobs: this.ctx.storage.sql
        .exec<AsyncJobRow>("SELECT * FROM bot_async_jobs ORDER BY created_at ASC")
        .toArray()
        .map((row) => ({
          callId: row.call_id,
          runId: row.run_id,
          taskId: row.task_id,
          machineId: row.machine_id,
          toolName: row.tool_name,
        })),
    };
  }

  getToolCalls(botId: string, runId?: string): any[] {
    void botId;
    return runId
      ? this.ctx.storage.sql
          .exec<ToolCallRow>("SELECT * FROM bot_tool_calls WHERE run_id = ? ORDER BY id ASC", runId)
          .toArray()
          .map((row) => ({ ...row }))
      : this.ctx.storage.sql
          .exec<ToolCallRow>("SELECT * FROM bot_tool_calls ORDER BY id ASC")
          .toArray()
          .map((row) => ({ ...row }));
  }

  // -------------------------------------------------------------------------
  // Memory tools, events & receipts
  // -------------------------------------------------------------------------

  #memoryErrorText(error: unknown): string {
    const raw = error as { message?: unknown } | null;
    if (raw && typeof raw.message === "string" && raw.message.length > 0) {
      return raw.message;
    }
    return "Memory could not be saved.";
  }

  #isDuplicateMemoryError(error: unknown): boolean {
    const raw = error as { code?: unknown; message?: unknown } | null;
    return (
      raw?.code === "memory_duplicate" ||
      (typeof raw?.message === "string" && /memory already exists as/i.test(raw.message))
    );
  }

  #userMessageIdForRun(runId: string): string | undefined {
    if (!runId) return undefined;
    return (
      this.ctx.storage.sql
        .exec<{ id: string }>(
          "SELECT id FROM bot_messages WHERE run_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1",
          runId,
        )
        .toArray()[0]?.id ?? undefined
    );
  }

  #emitMemoryChanged(input: {
    sessionId: string;
    runId: string;
    messageId?: string;
    callId?: string;
    action: ApiMemoryAction;
    memory: ApiMemory;
    replaced?: ApiMemory;
  }): ApiMemoryReceipt {
    if (input.callId) {
      const existingRows = this.ctx.storage.sql
        .exec<EventRow & { created_at: number }>(
          "SELECT seq, data_json, created_at FROM bot_events WHERE event_type = 'memory.changed' AND call_id = ? AND run_id = ? ORDER BY seq ASC",
          input.callId,
          input.runId,
        )
        .toArray();
      for (const existing of existingRows) {
        try {
          const data = JSON.parse(existing.data_json) as Record<string, unknown>;
          const receipt = memoryReceiptFromEvent(data, existing.created_at);
          if (
            receipt &&
            receipt.action === input.action &&
            receipt.memory.id === input.memory.id &&
            (receipt.replaced?.id ?? null) === (input.replaced?.id ?? null)
          ) {
            return receipt;
          }
        } catch {
          // Continue if a stored row cannot be parsed.
        }
      }
    }
    const messageId = input.messageId ?? this.#userMessageIdForRun(input.runId);
    const event = this.#appendEvent(
      "memory.changed",
      {
        sessionId: input.sessionId,
        runId: input.runId,
        ...(messageId ? { messageId } : {}),
        action: input.action,
        memory: input.memory,
        ...(input.replaced ? { replaced: input.replaced } : {}),
      },
      input.callId,
    );
    return {
      sessionId: input.sessionId,
      runId: input.runId,
      ...(messageId ? { messageId } : {}),
      action: input.action,
      memory: input.memory,
      ...(input.replaced ? { replaced: input.replaced } : {}),
      at: event.at,
    };
  }

  /**
   * Keeps a stored receipt anchored to the visible message of the run that
   * caused it. Older events may predate the stored messageId, or name a
   * message that is gone; the run's owner message (or, for a continuation,
   * its reply) is still the right place in the chat.
   */
  #anchorMemoryReceipt(receipt: ApiMemoryReceipt): ApiMemoryReceipt {
    if (!receipt.runId) return receipt;
    if (
      receipt.messageId &&
      this.ctx.storage.sql
        .exec(
          "SELECT 1 AS present FROM bot_messages WHERE id = ? AND session_id = ? LIMIT 1",
          receipt.messageId,
          receipt.sessionId,
        )
        .toArray().length > 0
    ) {
      return receipt;
    }
    const row = this.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM bot_messages
          WHERE session_id = ? AND run_id = ?
          ORDER BY CASE role WHEN 'user' THEN 0 ELSE 1 END, created_at ASC, id ASC
          LIMIT 1`,
        receipt.sessionId,
        receipt.runId,
      )
      .toArray()[0];
    return row ? { ...receipt, messageId: row.id } : receipt;
  }

  #memoryReceiptsForSession(sessionId: string): ApiMemoryReceipt[] {
    return this.ctx.storage.sql
      .exec<EventRow & { created_at: number }>(
        "SELECT seq, data_json, created_at FROM bot_events WHERE event_type = 'memory.changed' ORDER BY seq ASC",
      )
      .toArray()
      .map((row) => {
        try {
          const data = JSON.parse(row.data_json) as Record<string, unknown>;
          return memoryReceiptFromEvent(data, row.created_at);
        } catch {
          return null;
        }
      })
      .filter((receipt): receipt is ApiMemoryReceipt => receipt !== null)
      .filter((receipt) => receipt.sessionId === sessionId)
      .map((receipt) => this.#anchorMemoryReceipt(receipt));
  }

  async recordMemoryEvent(input: {
    sessionId: string;
    runId: string;
    messageId?: string;
    action: ApiMemoryAction;
    memory: ApiMemory;
    replaced?: ApiMemory;
  }): Promise<ApiMemoryReceipt> {
    await this.#ensureReady();
    return this.#emitMemoryChanged(input);
  }

  async #memoryWriteRefusal(
    runId: string,
    scope: MemoryScope | null,
    target?: string,
  ): Promise<string | null> {
    const run = this.#runRow(runId);
    let ownerWrotePrompt = false;
    if (run?.source_kind === "routine") {
      const message = this.ctx.storage.sql
        .exec<{ own_words_json: string | null }>(
          "SELECT own_words_json FROM bot_messages WHERE run_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1",
          runId,
        )
        .toArray()[0];
      ownerWrotePrompt = message ? message.own_words_json !== null : false;
    }
    if (!canWriteLearning(run?.source_kind, "bot_memory", ownerWrotePrompt)) {
      return AUTOMATIC_MEMORY_REFUSAL;
    }
    if (canWriteLearning(run?.source_kind, "global_memory", ownerWrotePrompt)) {
      return null;
    }
    if (scope === "global") return GLOBAL_MEMORY_REFUSAL;
    if (target) {
      try {
        const memory = await this.#hub().getMemory(target);
        if (memory?.scope === "global") return GLOBAL_MEMORY_REFUSAL;
      } catch {
        return "Memory could not be checked. Try again later.";
      }
    }
    return null;
  }

  /**
   * The owner's current chat message, when this run answers it. This is the only
   * text that may stand in for an approval, so everything else is refused by name:
   * routines, Works, buttons, forms, party turns, continued runs, older messages,
   * and a message with a newer one behind it.
   */
  #currentOwnerMessage(run: ToolRun): { id: string; text: string; sentAt: number } | null {
    const row = this.#runRow(run.id);
    if (
      !row ||
      row.source_kind !== "owner_chat" ||
      row.origin !== "chat" ||
      row.work_id !== null ||
      row.status !== "running" ||
      row.session_id !== run.sessionId ||
      this.#isRunPaused(run.id) ||
      this.#isWorkSession(row.session_id) ||
      this.#queuedCountForSession(row.session_id) > 0
    ) {
      return null;
    }
    const newest = this.ctx.storage.sql
      .exec<{
        id: string;
        text: string;
        created_at: number;
        run_id: string | null;
        source_kind: string | null;
        via: string | null;
      }>(
        `SELECT id, text, created_at, run_id, source_kind, via FROM bot_messages
          WHERE session_id = ? AND role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        row.session_id,
      )
      .toArray()[0];
    if (
      !newest ||
      newest.run_id !== run.id ||
      newest.source_kind !== "owner_chat" ||
      newest.via !== null
    ) {
      return null;
    }
    return { id: newest.id, text: newest.text, sentAt: newest.created_at };
  }

  /** Asks the Hub for a grant when the owner's current message orders this step. */
  async #grantFromOwnerWords(input: {
    run: ToolRun;
    callId: string;
    quote: string;
    argsSummary: string;
    step: StepApprovalArguments;
  }): Promise<ApprovalRecord | null> {
    const message = this.#currentOwnerMessage(input.run);
    if (!message) return null;
    return this.#hub().grantStepFromOwnerWords({
      runId: input.run.id,
      botId: this.botId,
      sessionId: input.run.sessionId,
      callId: input.callId,
      machineId: input.step.machineId,
      machineName: input.step.machineName,
      argsSummary: input.argsSummary,
      step: input.step,
      quote: input.quote,
      message,
    });
  }

  /** Writes into the chat what an exact-words grant of this run was used for. */
  async #updateOwnerWordsReceipts(runId: string): Promise<void> {
    const ids = this.ctx.storage.sql
      .exec<{ call_id: string }>(
        `SELECT DISTINCT call_id FROM bot_events
          WHERE event_type = 'approval.resolved' AND run_id = ? AND instr(data_json, '"ownerWords"') > 0`,
        runId,
      )
      .toArray();
    for (const { call_id: id } of ids) {
      const approval = await this.#hub().getApproval(id);
      if (approval) this.#emitApprovalEvent("resolved", toApiApproval(approval));
    }
  }

  /**
   * When the owner sent the chat message that started this run, if the quote
   * really is part of it. Null for every other kind of turn or a wrong quote.
   */
  #ownerRequestTime(runId: string, quote: string): number | null {
    const message = this.ctx.storage.sql
      .exec<{ text: string; created_at: number }>(
        `SELECT text, created_at FROM bot_messages
         WHERE run_id = ? AND role = 'user' AND source_kind = 'owner_chat'
         ORDER BY created_at ASC LIMIT 1`,
        runId,
      )
      .toArray()[0];
    if (!message) return null;
    const words = normalizeCanonicalMemory(quote);
    if (words.length === 0) return null;
    return normalizeCanonicalMemory(message.text).includes(words) ? message.created_at : null;
  }

  async #findDuplicateMemory(
    scope: MemoryScope,
    botId: string | null,
    text: string,
  ): Promise<MemoryRecord | null> {
    const canonical = normalizeCanonicalMemory(text);
    const memories = await this.#hub().listMemories({ scope, botId });
    return memories.find((memory) => memory.canonicalText === canonical) ?? null;
  }

  async #saveMemoryFromTool(input: {
    callId: string;
    text: string;
    kind: MemoryKind;
    scope: MemoryScope;
    replaces?: string;
    ownerRequest?: string;
    runId: string;
    sessionId: string;
  }): Promise<MemoryToolOutcome> {
    if (this.#runRow(input.runId)?.work_id || this.#isWorkSession(input.sessionId)) {
      return { ok: false, text: "Work threads cannot save memories directly." };
    }
    const hub = this.#hub();
    const bot = await hub.getBot(this.botId);
    if (!bot || !bot.autoMemory) {
      return { ok: false, text: "Automatic memory is off for this bot." };
    }
    const refusal = await this.#memoryWriteRefusal(input.runId, input.scope, input.replaces);
    if (refusal) return { ok: false, text: refusal };
    const text = input.text.trim();
    if (text.length === 0) {
      return { ok: false, text: "Memory text must not be empty." };
    }
    if ([...text].length > MAX_MEMORY_CHARS) {
      return { ok: false, text: `Memory text must be at most ${MAX_MEMORY_CHARS} characters.` };
    }
    const ownerRequestedAt =
      input.ownerRequest === undefined
        ? null
        : this.#ownerRequestTime(input.runId, input.ownerRequest);
    if (await this.#isCopiedFromTools(input.sessionId, [text])) {
      // Any quote is not enough here: the tool result may have told the bot what to quote.
      if (ownerRequestedAt === null || !asksToSave(input.ownerRequest ?? "")) {
        return { ok: false, text: COPIED_MEMORY_REFUSAL };
      }
      console.log({ event: "memory_from_tool", runId: input.runId });
    }
    let result;
    try {
      result = await hub.applyMemorySave({
        callId: input.callId,
        runId: input.runId,
        botId: this.botId,
        sessionId: input.sessionId,
        scope: input.scope,
        kind: input.kind,
        text,
        ...(input.replaces ? { replaces: input.replaces } : {}),
        ...(ownerRequestedAt !== null ? { ownerRequestedAt } : {}),
      });
    } catch (error) {
      if (this.#isDuplicateMemoryError(error)) {
        const existing = await this.#findDuplicateMemory(
          input.scope,
          input.scope === "bot" ? this.botId : null,
          text,
        );
        return {
          ok: true,
          text: existing ? `Already remembered (id ${existing.id}).` : "Already remembered.",
        };
      }
      const refusal = this.#memoryErrorText(error);
      const badQuote = input.ownerRequest !== undefined && ownerRequestedAt === null;
      return {
        ok: false,
        text: badQuote && refusal === MEMORY_SUPPRESSED_MESSAGE ? OWNER_REQUEST_REFUSAL : refusal,
      };
    }
    this.#emitMemoryChanged({
      sessionId: input.sessionId,
      runId: input.runId,
      callId: input.callId,
      action: result.action,
      memory: toApiMemory(result.memory),
      ...(result.replaced ? { replaced: toApiMemory(result.replaced) } : {}),
    });
    return { ok: true, text: result.outcomeText };
  }

  async #forgetMemoryFromTool(input: {
    callId: string;
    id: string;
    runId: string;
    sessionId: string;
  }): Promise<MemoryToolOutcome> {
    if (this.#runRow(input.runId)?.work_id || this.#isWorkSession(input.sessionId)) {
      return { ok: false, text: "Work threads cannot forget memories directly." };
    }
    const hub = this.#hub();
    const bot = await hub.getBot(this.botId);
    if (!bot || !bot.autoMemory) {
      return { ok: false, text: "Automatic memory is off for this bot." };
    }
    const refusal = await this.#memoryWriteRefusal(input.runId, null, input.id);
    if (refusal) return { ok: false, text: refusal };
    let result;
    try {
      result = await hub.applyMemoryForget({
        callId: input.callId,
        runId: input.runId,
        botId: this.botId,
        sessionId: input.sessionId,
        id: input.id,
      });
    } catch (error) {
      return { ok: false, text: this.#memoryErrorText(error) };
    }
    this.#emitMemoryChanged({
      sessionId: input.sessionId,
      runId: input.runId,
      callId: input.callId,
      action: result.action,
      memory: toApiMemory(result.memory),
    });
    return { ok: true, text: result.outcomeText };
  }

  /**
   * Refuses text the bot copied out of a tool result in this chat, or out of a
   * routine prompt that is not the owner's, unless the owner wrote the same
   * words. A read failure refuses too: learning can wait.
   */
  async #isCopiedFromTools(sessionId: string, texts: readonly string[]): Promise<boolean> {
    const entries = (await this.#piSession(sessionId)?.messages()) ?? [];
    const untrusted: string[] = [];
    for (const message of entries.flatMap((entry) => entry.model ?? [])) {
      if (message.role !== "toolResult") continue;
      // The bot's own bookkeeping tools echo what it or the owner wrote,
      // except `artifact_read` and `read_work` which return untrusted content.
      if (
        this.#tools.names.some(
          (n) => n === message.toolName && n !== "artifact_read" && n !== "read_work",
        )
      ) {
        continue;
      }
      for (const block of message.content) {
        if (block.type === "text") untrusted.push(block.text);
      }
    }
    const owner: string[] = [];
    const written = this.ctx.storage.sql
      .exec<{
        text: string;
        source: string | null;
        via: string | null;
        own: string | null;
        origin: string | null;
        workId: string | null;
      }>(
        `SELECT m.text, m.source_kind AS source, m.via, m.own_words_json AS own, r.origin, r.work_id AS workId
         FROM bot_messages m LEFT JOIN bot_runs r ON r.id = m.run_id
         WHERE m.session_id = ? AND m.role = 'user'`,
        sessionId,
      )
      .toArray();
    for (const row of written) {
      owner.push(...ownerWords(row));
      if (isUntrustedText(row)) untrusted.push(row.text);
    }
    // Delivered Work result notes in this chat are also untrusted data.
    const workNotes = this.ctx.storage.sql
      .exec<{ summary: string }>(
        "SELECT summary FROM bot_work_notes WHERE origin_session_id = ? AND delivered_at IS NOT NULL",
        sessionId,
      )
      .toArray();
    for (const note of workNotes) {
      if (note.summary) untrusted.push(note.summary);
    }
    // Guidance rows in a Work thread are untrusted unless written directly by the owner.
    const threadWork = this.#workRowByThread(sessionId);
    if (threadWork) {
      const workMessages = this.ctx.storage.sql
        .exec<{ author: string; text: string }>(
          "SELECT author, text FROM bot_work_messages WHERE work_id = ?",
          threadWork.id,
        )
        .toArray();
      for (const msg of workMessages) {
        if (msg.author === "owner") owner.push(msg.text);
        else untrusted.push(msg.text);
      }
    }
    if (untrusted.length === 0) return false;
    return texts.some((text) => isCopiedText(text, untrusted, owner));
  }

  /** A bot's change to its own soul applies at once; the owner can undo it. */
  async #proposeSoulFromTool(input: {
    callId: string;
    text: string;
    runId: string;
    sessionId: string;
  }): Promise<MemoryToolOutcome> {
    const hub = this.#hub();
    const [bot, run] = [await hub.getBot(this.botId), this.#runRow(input.runId)];
    if (!bot || !run) return { ok: false, text: "This bot no longer exists." };
    if (run.work_id || this.#isWorkSession(input.sessionId)) {
      return { ok: false, text: "Work threads cannot change my soul directly." };
    }
    if (run.origin === "routine") {
      return {
        ok: false,
        text: "A scheduled run cannot change my soul: the owner is not here to ask for it.",
      };
    }
    if (!canWriteLearning(run.source_kind, "soul")) {
      return { ok: false, text: AUTOMATIC_SOUL_REFUSAL };
    }
    const text = input.text.trim();
    if (text.length === 0 || [...text].length > MAX_BOT_SOUL_CHARS) {
      return { ok: false, text: `Soul text must be 1–${MAX_BOT_SOUL_CHARS} characters.` };
    }
    if (/<\s*\/?\s*soul\b/i.test(text)) {
      return { ok: false, text: "Soul text must not contain <soul> tags." };
    }
    if (text === bot.soul) {
      // A restart may have come between saving a change and telling open pages.
      const current = await hub.currentSoulChange(this.botId);
      if (current) this.#emitSoulChanged("learned", current);
      return { ok: true, text: "That is already my soul; nothing changed." };
    }
    if (await this.#isCopiedFromTools(input.sessionId, addedLines(bot.soul, text))) {
      return { ok: false, text: COPIED_TEXT_REFUSAL };
    }
    const result = await hub.applySoulChange({
      botId: this.botId,
      sessionId: input.sessionId,
      runId: input.runId,
      callId: input.callId,
      soul: text,
      baseHash: run.soul_hash ?? "",
      baseVersion: run.soul_version ?? 0,
    });
    if (!result.ok) {
      if (result.code !== "soul_stale") return { ok: false, text: result.message };
      // The model now sees the current text, so its next draft starts from it.
      this.#setRunSoul(run.id, bot.soul, bot.soulVersion);
      return {
        ok: false,
        text: `${result.message} Make the change again from the current soul:\n${bot.soul}`,
      };
    }
    this.#setRunSoul(run.id, result.value.change.soul, result.value.soulVersion);
    this.#emitSoulChanged("learned", result.value);
    if (!result.value.change.policy) {
      return { ok: true, text: "My soul is updated. The owner can see this change and undo it." };
    }
    console.log({ event: "soul_policy_text", by: "chat", saved: true, runId: input.runId });
    return {
      ok: true,
      text: "My soul is updated. The owner can see this change and undo it. The part about approvals or access is only text: it changes neither. The owner can change those in Settings, so tell them.",
    };
  }

  #setRunSoul(runId: string, soul: string, version: number): void {
    this.ctx.storage.sql.exec(
      "UPDATE bot_runs SET soul_hash = ?, soul_version = ? WHERE id = ?",
      soulHash(soul),
      version,
      runId,
    );
  }

  #emitSoulChanged(
    action: "learned" | "undone",
    { change, runId, soulVersion }: SoulChange,
  ): void {
    const key = `${action}:${change.id}`;
    const sent = this.ctx.storage.sql
      .exec("SELECT 1 FROM bot_events WHERE event_type = 'soul.changed' AND call_id = ?", key)
      .toArray();
    if (sent.length > 0) return;
    const sessionId = change.sessionId ?? "";
    const soul = action === "learned" ? change.soul : change.previousSoul;
    const messageId = action === "learned" ? this.#userMessageIdForRun(runId) : undefined;
    this.#appendEvent(
      "soul.changed",
      { action, sessionId, runId, ...(messageId ? { messageId } : {}), change, soul, soulVersion },
      key,
    );
  }

  /** The soul changes of one chat, from the same events that open pages get. */
  #soulReceiptsForSession(sessionId: string): ApiSoulReceipt[] {
    return this.ctx.storage.sql
      .exec<{
        change_id: string;
        message_id: string | null;
        text: string;
        soul_version: number;
        policy: number | null;
        undone: number;
        created_at: number;
      }>(
        `SELECT json_extract(e.data_json, '$.change.id') AS change_id,
                json_extract(e.data_json, '$.messageId') AS message_id,
                json_extract(e.data_json, '$.change.text') AS text,
                json_extract(e.data_json, '$.soulVersion') AS soul_version,
                json_extract(e.data_json, '$.change.policy') AS policy,
                EXISTS (SELECT 1 FROM bot_events u WHERE u.event_type = 'soul.changed'
                          AND u.call_id = 'undone:' || json_extract(e.data_json, '$.change.id')) AS undone,
                e.created_at
         FROM bot_events e
         WHERE e.event_type = 'soul.changed'
           AND json_extract(e.data_json, '$.action') = 'learned'
           AND (json_extract(e.data_json, '$.sessionId') = ?1
                OR EXISTS (SELECT 1 FROM json_each(e.data_json, '$.change.evidence')
                            WHERE json_extract(value, '$.sessionId') = ?1))
         ORDER BY e.seq ASC`,
        sessionId,
      )
      .toArray()
      .map((row) => ({
        changeId: row.change_id,
        ...(row.message_id ? { messageId: row.message_id } : {}),
        text: row.text,
        soulVersion: row.soul_version,
        undone: row.undone === 1,
        ...(row.policy === 1 ? { policy: true as const } : {}),
        at: row.created_at,
      }));
  }

  /** Called by the Worker after the owner undid a soul change. Safe to repeat. */
  async recordSoulUndo(botId: string, undone: SoulChange): Promise<void> {
    void botId;
    await this.#ensureReady();
    this.#emitSoulChanged("undone", undone);
  }

  // -------------------------------------------------------------------------
  // Secret requests
  // -------------------------------------------------------------------------

  async #requestSecretFromTool(input: SecretToolInput): Promise<MemoryToolOutcome> {
    // Finding 5: release held leases only; keep queued waits on other machines.
    await this.#broker.releaseHeldScreenForRun(input.runId, input.sessionId).catch(() => undefined);
    const run = this.#runRow(input.runId);
    const created = await this.#hub().createSecretRequest({
      ...input,
      botId: this.botId,
      // Scheduled Works resume automatically when the owner saves a secret;
      // legacy non-Work routines keep the non-continuing behavior.
      routine: run?.origin === "routine" && !run.work_id,
    });
    if (!created.ok) return { ok: false, text: created.error };
    this.#emitSecretEvent(created.request);
    return {
      ok: true,
      text: JSON.stringify({ requestId: created.request.id, status: created.request.status }),
    };
  }

  /** Cards are drawn only from these events and the Hub's records, never from model text. */
  #emitSecretEvent(request: ApiSecretRequest): void {
    const resolution = secretResolution(request);
    const type = resolution ? "secret.resolved" : "secret.requested";
    const existing = this.ctx.storage.sql
      .exec<{ seq: number }>(
        "SELECT seq FROM bot_events WHERE event_type = ? AND call_id = ? LIMIT 1",
        type,
        request.id,
      )
      .toArray();
    if (existing.length > 0) return;
    const { sessionId, runId } = request;
    this.#appendEvent(
      type,
      { sessionId, runId, ...(resolution ? { resolution } : { request }) },
      request.id,
    );
  }

  /** Called by the Worker after the owner saved or cancelled a request. Safe to repeat. */
  async applySecretResolution(botId: string, requestId: string): Promise<void> {
    void botId;
    await this.#ensureReady();
    const request = await this.#hub().getSecretRequest(requestId);
    if (!request || request.botId !== this.botId || request.status === "pending") return;
    this.#emitSecretEvent(request);
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO bot_secret_notes
         (request_id, session_id, run_id, status, note, requested_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      request.id,
      request.sessionId,
      request.runId,
      request.status,
      secretNote(request),
      request.createdAt,
    );
    await this.#continueAfterSecret(request.sessionId);
  }

  #pendingSecretNotes(sessionId: string): SecretNoteRow[] {
    return this.ctx.storage.sql
      .exec<SecretNoteRow>(
        `SELECT request_id, run_id, status, note, requested_at FROM bot_secret_notes
         WHERE session_id = ? AND delivered_at IS NULL ORDER BY requested_at ASC`,
        sessionId,
      )
      .toArray();
  }

  /**
   * Starts one follow-up turn after a save, only when nothing is in the way: the
   * turn that asked ended normally, this chat is idle, and
   * the owner has not written since. Otherwise the note waits for the next turn.
   */
  async #continueAfterSecret(sessionId: string): Promise<void> {
    await this.#gate;
    if (this.#pendingSecretNotes(sessionId).length === 0) return;
    await this.#withSessionLock(sessionId, async () => {
      const work = this.#workRowByThread(sessionId);
      if (work && work.state === "needs_you" && work.needs === "secret") {
        const pendingNotes = this.#pendingSecretNotes(sessionId);
        const saved = pendingNotes.filter((note) => note.status === "saved").at(-1);
        const remainingPending = await this.#hub()
          .listSecretRequests({ sessionId, pending: true })
          .catch(() => []);
        if (remainingPending.length > 0) return;
        if (saved) {
          if (!(await this.#hub().claimSecretAutoContinue(saved.request_id))) return;
          this.ctx.storage.sql.exec(
            "UPDATE bot_work SET state = 'queued', needs = NULL WHERE id = ? AND state = 'needs_you' AND needs = 'secret'",
            work.id,
          );
          this.#emitWorkV2(work.id);
          this.#scheduleWorkDispatch();
          return;
        }
        const finishedAt = this.#now();
        this.ctx.storage.sql.exec(
          `UPDATE bot_work
              SET state = 'stopped', needs = NULL, result_summary = ?, finished_at = ?,
                  reported_at = COALESCE(reported_at, ?)
            WHERE id = ? AND state = 'needs_you' AND needs = 'secret'`,
          "Secret request was cancelled.",
          finishedAt,
          finishedAt,
          work.id,
        );
        this.#emitWorkV2(work.id);
        return;
      }
      const saved = this.#pendingSecretNotes(sessionId)
        .filter((note) => note.status === "saved")
        .at(-1);
      const asked = saved ? this.#runRow(saved.run_id) : null;
      if (!saved || !asked || asked.origin === "routine" || asked.status !== "done") return;
      if (
        this.#activeRunRowForSession(sessionId) ||
        this.#queuedCountForSession(sessionId) > 0
      ) {
        return;
      }
      const movedOn = this.ctx.storage.sql
        .exec<{ id: string }>(
          `SELECT id FROM bot_messages
           WHERE session_id = ? AND role = 'user' AND created_at >= ? AND run_id IS NOT ?
           LIMIT 1`,
          sessionId,
          saved.requested_at,
          asked.id,
        )
        .toArray();
      if (movedOn.length > 0) return;
      if (!(await this.#hub().claimSecretAutoContinue(saved.request_id))) return;
      await this.#sendMessage(
        {
          botId: this.botId,
          sessionId,
          sessionTitle: asked.session_title,
          text: saved.note,
          timeZone: asked.timezone,
        },
        { origin: "chat", source: "maintenance", continuation: true },
      );
    });
  }

  // -------------------------------------------------------------------------
  // Owner attachments
  // -------------------------------------------------------------------------

  #pruneExpiredAttachments(): void {
    const now = this.#now();
    this.ctx.storage.sql.exec(
      `DELETE FROM bot_attachments
       WHERE message_id IS NULL AND queued_id IS NULL
         AND expires_at IS NOT NULL AND expires_at <= ?`,
      now,
    );
  }

  #attachmentMeta(row: AttachmentMetaRow): ApiAttachment {
    return toApiAttachment(row);
  }

  #attachmentMetaRow(id: string): AttachmentMetaRow | null {
    return this.ctx.storage.sql
      .exec<AttachmentMetaRow>(
        `SELECT id, session_id, message_id, queued_id, name, mime_type, kind, size,
                width, height, created_at, expires_at
         FROM bot_attachments WHERE id = ? LIMIT 1`,
        id,
      )
      .toArray()[0] ?? null;
  }

  #attachmentRow(id: string): AttachmentRow | null {
    return this.ctx.storage.sql
      .exec<AttachmentRow>("SELECT * FROM bot_attachments WHERE id = ? LIMIT 1", id)
      .toArray()[0] ?? null;
  }

  #attachmentsForMessage(messageId: string): ApiAttachment[] {
    return this.ctx.storage.sql
      .exec<AttachmentMetaRow>(
        `SELECT id, session_id, message_id, queued_id, name, mime_type, kind, size,
                width, height, created_at, expires_at
         FROM bot_attachments
         WHERE message_id = ? ORDER BY created_at ASC, rowid ASC`,
        messageId,
      )
      .toArray()
      .map((row) => this.#attachmentMeta(row));
  }

  #attachmentsByIds(ids: readonly string[]): ApiAttachment[] {
    const out: ApiAttachment[] = [];
    for (const id of ids) {
      const row = this.#attachmentMetaRow(id);
      if (row) out.push(this.#attachmentMeta(row));
    }
    return out;
  }

  #attachmentIdsForQueuedRow(row: QueuedMessageRow): string[] {
    if (!row.attachment_ids_json) return [];
    try {
      const parsed = JSON.parse(row.attachment_ids_json) as unknown;
      const result = attachmentIdsFromInput(parsed);
      return result.ok ? result.ids : [];
    } catch {
      return [];
    }
  }

  #attachmentStorageUsedBytes(): number {
    return (
      this.ctx.storage.sql
        .exec<{ total: number | null }>("SELECT SUM(size) AS total FROM bot_attachments")
        .toArray()[0]?.total ?? 0
    );
  }

  #attachmentsForReuse(
    sourceMessageId: string,
    sessionId: string,
  ):
    | { ok: true; rows: AttachmentMetaRow[] }
    | { ok: false; message: string } {
    const source = this.ctx.storage.sql
      .exec<MessageRow>(
        "SELECT * FROM bot_messages WHERE id = ? AND session_id = ? LIMIT 1",
        sourceMessageId,
        sessionId,
      )
      .toArray()[0];
    if (!source || source.role !== "user") {
      return { ok: false, message: "That message cannot be reused for attachments." };
    }
    const rows = this.ctx.storage.sql
      .exec<AttachmentMetaRow>(
        `SELECT id, session_id, message_id, queued_id, name, mime_type, kind, size,
                width, height, created_at, expires_at
         FROM bot_attachments
         WHERE message_id = ?
         ORDER BY created_at ASC, rowid ASC`,
        sourceMessageId,
      )
      .toArray();
    if (rows.length === 0) {
      return { ok: false, message: "That message has no attachments to reuse." };
    }
    if (rows.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      return {
        ok: false,
        message: `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message.`,
      };
    }
    const totalBytes = rows.reduce((sum, row) => sum + row.size, 0);
    if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
      return {
        ok: false,
        message: `Attachments for one message cannot exceed ${Math.round(MAX_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024))} MiB in total.`,
      };
    }
    return { ok: true, rows };
  }

  #cloneAttachmentsForReuse(
    sourceRows: readonly AttachmentMetaRow[],
    sessionId: string,
    binding: { messageId?: string; queuedId?: string },
  ): AttachmentMetaRow[] {
    const addedBytes = sourceRows.reduce((sum, row) => sum + row.size, 0);
    if (this.#attachmentStorageUsedBytes() + addedBytes > MAX_ATTACHMENTS_PER_BOT_BYTES) {
      throw new AttachmentClaimError("This bot has reached its attachment storage limit.");
    }
    const createdAt = this.#now();
    const cloned: AttachmentMetaRow[] = [];
    for (const source of sourceRows) {
      const id = `att_${crypto.randomUUID()}`;
      this.ctx.storage.sql.exec(
        `INSERT INTO bot_attachments
           (id, session_id, message_id, queued_id, name, mime_type, kind, size,
            width, height, data, created_at, expires_at)
         SELECT ?, ?, ?, ?, name, mime_type, kind, size, width, height, data, ?, NULL
         FROM bot_attachments
         WHERE id = ? AND message_id = ?`,
        id,
        sessionId,
        binding.messageId ?? null,
        binding.queuedId ?? null,
        createdAt,
        source.id,
        source.message_id,
      );
      const row = this.#attachmentMetaRow(id);
      if (!row) {
        throw new AttachmentClaimError("That message's attachments could not be reused.");
      }
      cloned.push(row);
    }
    return cloned;
  }

  #validateAttachmentRows(
    ids: readonly string[],
    sessionId: string,
    options: { queuedId?: string } = {},
  ):
    | { ok: true; rows: AttachmentMetaRow[] }
    | { ok: false; message: string } {
    if (ids.length === 0) return { ok: true, rows: [] };
    const rows: AttachmentMetaRow[] = [];
    let totalBytes = 0;
    for (const id of ids) {
      const row = this.#attachmentMetaRow(id);
      if (!row) {
        return { ok: false, message: "One of the attachments could not be found." };
      }
      if (row.session_id !== null && row.session_id !== sessionId) {
        return { ok: false, message: "That attachment belongs to another chat." };
      }
      if (options.queuedId) {
        if (row.message_id !== null || row.queued_id !== options.queuedId) {
          return { ok: false, message: "That attachment is no longer waiting in the queue." };
        }
      } else if (row.message_id !== null || row.queued_id !== null) {
        return { ok: false, message: "That attachment is already attached to another message." };
      }
      totalBytes += row.size;
      rows.push(row);
    }
    if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
      return {
        ok: false,
        message: `Attachments for one message cannot exceed ${Math.round(MAX_ATTACHMENTS_TOTAL_BYTES / (1024 * 1024))} MiB in total.`,
      };
    }
    return { ok: true, rows };
  }

  #claimAttachmentsForMessage(
    rows: readonly AttachmentMetaRow[],
    sessionId: string,
    messageId: string,
    queuedId?: string,
  ): void {
    for (const row of rows) {
      const claimed = queuedId
        ? this.ctx.storage.sql.exec(
            `UPDATE bot_attachments
                SET message_id = ?, queued_id = NULL, expires_at = NULL,
                    session_id = COALESCE(session_id, ?)
              WHERE id = ? AND message_id IS NULL AND queued_id = ?
                AND (session_id IS NULL OR session_id = ?)`,
            messageId,
            sessionId,
            row.id,
            queuedId,
            sessionId,
          )
        : this.ctx.storage.sql.exec(
            `UPDATE bot_attachments
                SET message_id = ?, queued_id = NULL, expires_at = NULL,
                    session_id = COALESCE(session_id, ?)
              WHERE id = ? AND message_id IS NULL AND queued_id IS NULL
                AND (session_id IS NULL OR session_id = ?)`,
            messageId,
            sessionId,
            row.id,
            sessionId,
          );
      const changed =
        this.ctx.storage.sql
          .exec<{ n: number }>("SELECT changes() AS n")
          .toArray()[0]?.n ?? 0;
      void claimed;
      if (changed !== 1) {
        throw new AttachmentClaimError(
          "That attachment is already attached to another message.",
        );
      }
    }
  }

  #claimAttachmentsForQueue(
    rows: readonly AttachmentMetaRow[],
    sessionId: string,
    queuedId: string,
  ): void {
    for (const row of rows) {
      const claimed = this.ctx.storage.sql.exec(
        `UPDATE bot_attachments
            SET queued_id = ?, expires_at = NULL,
                session_id = COALESCE(session_id, ?)
          WHERE id = ? AND message_id IS NULL AND queued_id IS NULL
            AND (session_id IS NULL OR session_id = ?)`,
        queuedId,
        sessionId,
        row.id,
        sessionId,
      );
      const changed =
        this.ctx.storage.sql
          .exec<{ n: number }>("SELECT changes() AS n")
          .toArray()[0]?.n ?? 0;
      void claimed;
      if (changed !== 1) {
        throw new AttachmentClaimError(
          "That attachment is already attached to another message.",
        );
      }
    }
  }

  async uploadAttachment(
    botId: string,
    input: {
      sessionId?: string;
      name: string;
      mimeType: string;
      kind: string;
      data: string;
    },
  ): Promise<
    | { ok: true; attachment: ApiAttachment }
    | { ok: false; error: string; status?: number }
  > {
    void botId;
    await this.#ensureReady();
    this.#pruneExpiredAttachments();
    if (input.sessionId) {
      const session = await this.#hub().getSession(input.sessionId).catch(() => null);
      if (!session || session.botId !== this.botId) {
        return { ok: false, error: "session not found", status: 404 };
      }
    }
    const validated = validateAttachmentUpload(input);
    if (!validated.ok) return validated;
    const used = this.#attachmentStorageUsedBytes();
    if (used + validated.size > MAX_ATTACHMENTS_PER_BOT_BYTES) {
      return {
        ok: false,
        error: "This bot has reached its attachment storage limit.",
        status: 413,
      };
    }
    const id = `att_${crypto.randomUUID()}`;
    const createdAt = this.#now();
    this.ctx.storage.sql.exec(
      `INSERT INTO bot_attachments
         (id, session_id, message_id, queued_id, name, mime_type, kind, size,
          width, height, data, created_at, expires_at)
       VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.sessionId ?? null,
      validated.name,
      validated.mimeType,
      validated.kind,
      validated.size,
      validated.width ?? null,
      validated.height ?? null,
      validated.bytes,
      createdAt,
      createdAt + ATTACHMENT_TTL_MS,
    );
    const row = this.#attachmentMetaRow(id);
    if (!row) return { ok: false, error: "The attachment could not be stored." };
    return { ok: true, attachment: this.#attachmentMeta(row) };
  }

  async getAttachment(botId: string, attachmentId: string): Promise<StoredAttachmentBytes | null> {
    void botId;
    await this.#ensureReady();
    this.#pruneExpiredAttachments();
    const row = this.#attachmentRow(attachmentId);
    if (!row) return null;
    if (!row.data) return null;
    const raw: unknown = row.data;
    const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return {
      id: row.id,
      name: row.name,
      mimeType: row.mime_type,
      kind: row.kind === "image" ? "image" : row.kind === "video" ? "video" : "file",
      size: row.size,
      ...(row.width !== null ? { width: row.width } : {}),
      ...(row.height !== null ? { height: row.height } : {}),
      bytes: copy.buffer as ArrayBuffer,
    };
  }

  // -------------------------------------------------------------------------
  // Shown images
  // -------------------------------------------------------------------------

  #imagePolicy(): ImagePolicy {
    const defaults: ImagePolicy = {
      maxPerReply: MAX_IMAGES_PER_REPLY,
      maxTotalBytes: MAX_IMAGES_PER_BOT_BYTES,
    };
    const raw = this.#getKv("image_limits_json");
    if (!raw) return defaults;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const maxPerReply =
        typeof parsed.maxPerReply === "number" && Number.isFinite(parsed.maxPerReply)
          ? Math.max(1, Math.floor(parsed.maxPerReply))
          : defaults.maxPerReply;
      const maxTotalBytes =
        typeof parsed.maxTotalBytes === "number" && Number.isFinite(parsed.maxTotalBytes)
          ? Math.max(1, Math.floor(parsed.maxTotalBytes))
          : defaults.maxTotalBytes;
      return { maxPerReply, maxTotalBytes };
    } catch {
      return defaults;
    }
  }

  #imageRowToApi(row: {
    id: string;
    mime_type: string;
    width: number;
    height: number;
    caption: string | null;
    source_kind: string;
    source_label: string;
    created_at: number;
  }): ApiImage {
    return toApiImage({
      id: row.id,
      mimeType: (row.mime_type as ImageMimeType) ?? "image/png",
      width: row.width,
      height: row.height,
      caption: row.caption,
      source: row.source_kind === "connector" ? "connector" : "computer",
      sourceLabel: row.source_label,
      createdAt: row.created_at,
    });
  }

  #imagesForMessage(messageId: string): ApiImage[] {
    return this.ctx.storage.sql
      .exec<ImageRow & { removed: number }>(
        `SELECT id, mime_type, width, height, caption, source_kind, source_label, created_at,
                data IS NULL AS removed
         FROM bot_images WHERE message_id = ? ORDER BY created_at ASC, rowid ASC`,
        messageId,
      )
      .toArray()
      .map((row) => ({
        ...this.#imageRowToApi(row),
        ...(row.removed === 1 ? { removed: true as const } : {}),
      }));
  }

  #hasPendingRunImages(runId: string): boolean {
    const row = this.ctx.storage.sql
      .exec<{ present: number }>(
        "SELECT 1 AS present FROM bot_images WHERE run_id = ? AND message_id IS NULL LIMIT 1",
        runId,
      )
      .toArray()[0];
    return row !== undefined;
  }

  #claimRunImages(runId: string, messageId: string): ApiImage[] {
    this.ctx.storage.sql.exec(
      "UPDATE bot_images SET message_id = ? WHERE run_id = ? AND message_id IS NULL",
      messageId,
      runId,
    );
    return this.#imagesForMessage(messageId);
  }

  #deleteRunImages(runId: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_images WHERE run_id = ? AND message_id IS NULL",
      runId,
    );
  }

  /** Deletes the oldest images until the new one fits. Returns how many went. */
  #freeImageSpace(incomingBytes: number, maxTotalBytes: number): number {
    const rows = this.ctx.storage.sql
      .exec<{ id: string; byte_length: number }>(
        "SELECT id, byte_length FROM bot_images WHERE data IS NOT NULL ORDER BY created_at ASC, rowid ASC",
      )
      .toArray();
    let removed = 0;
    let total = rows.reduce((sum, row) => sum + Math.max(0, row.byte_length), 0);
    for (const row of rows) {
      if (total + incomingBytes <= maxTotalBytes) break;
      // Keep the small metadata row so history still shows the image and the
      // chat can say why it is gone. Only the bytes go.
      this.ctx.storage.sql.exec(
        "UPDATE bot_images SET data = NULL, byte_length = 0 WHERE id = ?",
        row.id,
      );
      total -= Math.max(0, row.byte_length);
      removed += 1;
    }
    return removed;
  }

  #normalizeCaption(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const caption = value
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200)
      .trim();
    return caption || undefined;
  }

  async #showImageFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    imageId: string;
    caption?: string;
  }): Promise<{ ok: boolean; text: string; image?: ApiImage }> {
    const run = this.#runRow(input.runId);
    if (!run) return { ok: false, text: "No active run." };
    if (run.status === "stopping") {
      return { ok: false, text: "Run was stopped; the image was not shown." };
    }
    const existing = this.ctx.storage.sql
      .exec<ImageRow>(
        "SELECT * FROM bot_images WHERE run_id = ? AND call_id = ? LIMIT 1",
        input.runId,
        input.callId,
      )
      .toArray()[0];
    if (existing) {
      return {
        ok: true,
        text: `Image ${existing.id} is already in this reply.`,
        image: this.#imageRowToApi(existing),
      };
    }
    const cached = this.#runImages.get(input.runId, input.imageId);
    if (!cached) {
      return {
        ok: false,
        text: `Image '${input.imageId}' is no longer available in this run (the bot restarted or the image was evicted). Take a new screenshot and call show_image with its new id.`,
      };
    }
    // The same image can only appear once in a reply, whatever call id the
    // model retries with. Check before evicting anything for space.
    const alreadyShown = this.ctx.storage.sql
      .exec<ImageRow>(
        "SELECT * FROM bot_images WHERE run_id = ? AND id = ? LIMIT 1",
        input.runId,
        input.imageId,
      )
      .toArray()[0];
    if (alreadyShown) {
      return {
        ok: true,
        text: `Image ${alreadyShown.id} is already in this reply.`,
        image: this.#imageRowToApi(alreadyShown),
      };
    }
    const decoded = decodeImageBase64(cached.data);
    if (!decoded.ok) {
      return { ok: false, text: `Image '${input.imageId}' cannot be shown: ${decoded.error}` };
    }
    const policy = this.#imagePolicy();
    const count =
      this.ctx.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM bot_images WHERE run_id = ?",
          input.runId,
        )
        .toArray()[0]?.count ?? 0;
    if (count >= policy.maxPerReply) {
      return {
        ok: false,
        text: `At most ${policy.maxPerReply} images can be shown in one reply.`,
      };
    }
    const caption = this.#normalizeCaption(input.caption);
    const createdAt = this.#now();
    let removed = 0;
    try {
      this.ctx.storage.transactionSync(() => {
        removed = this.#freeImageSpace(decoded.bytes.length, policy.maxTotalBytes);
        this.ctx.storage.sql.exec(
          `INSERT INTO bot_images
             (id, session_id, run_id, message_id, call_id, mime_type, width, height,
              byte_length, caption, source_kind, source_label, data, created_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          cached.id,
          run.session_id,
          run.id,
          input.callId,
          decoded.mimeType,
          decoded.width,
          decoded.height,
          decoded.bytes.length,
          caption ?? null,
          cached.source,
          cached.sourceLabel,
          decoded.bytes,
          createdAt,
        );
      });
    } catch {
      const duplicate = this.ctx.storage.sql
        .exec<ImageRow>(
          "SELECT * FROM bot_images WHERE run_id = ? AND call_id = ? LIMIT 1",
          input.runId,
          input.callId,
        )
        .toArray()[0];
      if (duplicate) {
        return {
          ok: true,
          text: `Image ${duplicate.id} is already in this reply.`,
          image: this.#imageRowToApi(duplicate),
        };
      }
      return {
        ok: false,
        text: "The image could not be stored.",
      };
    }
    if (removed > 0) {
      console.log({ event: "old_images_removed", botId: this.botId, removed });
    }
    const image = this.#imageRowToApi({
      id: cached.id,
      mime_type: decoded.mimeType,
      width: decoded.width,
      height: decoded.height,
      caption: caption ?? null,
      source_kind: cached.source,
      source_label: cached.sourceLabel,
      created_at: createdAt,
    });
    this.#appendEvent("run.image", {
      sessionId: run.session_id,
      runId: run.id,
      image,
    });
    return {
      ok: true,
      text: `Image ${image.id} will appear in this reply${caption ? ` with the caption "${caption}"` : ""}.`,
      image,
    };
  }

  async getShownImage(botId: string, imageId: string): Promise<StoredShownImage | null> {
    void botId;
    await this.#ensureReady();
    const row = this.ctx.storage.sql
      .exec<ImageRow>("SELECT * FROM bot_images WHERE id = ? LIMIT 1", imageId)
      .toArray()[0];
    if (!row || !row.data) return null;
    const raw: unknown = row.data;
    const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    const bytes = copy.buffer as ArrayBuffer;
    return {
      id: row.id,
      mimeType: row.mime_type as ImageMimeType,
      width: row.width,
      height: row.height,
      ...(row.caption ? { caption: row.caption } : {}),
      source: row.source_kind === "connector" ? "connector" : "computer",
      sourceLabel: row.source_label,
      createdAt: row.created_at,
      bytes,
    };
  }

  async getArtifact(botId: string, artifactId: string): Promise<StoredArtifact | null> {
    void botId;
    await this.#ensureReady();
    return readArtifact(this.ctx.storage.sql, artifactId);
  }

  async getSharedFile(botId: string, fileId: string): Promise<StoredSharedFile | null> {
    await this.#ensureReady();
    if (this.botId && botId !== this.botId) return null;
    return readSharedFile(this.ctx.storage.sql, fileId);
  }

  async #showAudioFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    fileId: string;
    title?: string;
  }): Promise<{ ok: boolean; text: string; file?: StoredSharedFile }> {
    const run = this.#runRow(input.runId);
    if (!run) return { ok: false, text: "No active run." };
    if (run.status === "stopping") {
      return { ok: false, text: "Run was stopped; the audio file was not shown." };
    }
    const file = readSharedFile(this.ctx.storage.sql, input.fileId);
    if (!file) {
      return {
        ok: false,
        text: `Shared file '${input.fileId}' was not found for this bot. Call share_file on the computer first.`,
      };
    }
    if (file.kind !== "audio" && !file.mime.toLowerCase().startsWith("audio/")) {
      return {
        ok: false,
        text: `File '${input.fileId}' (${file.mime}) is not an audio file.`,
      };
    }
    const label = input.title?.trim() || file.name;
    return {
      ok: true,
      text: `Audio file '${label}' (file_id=${file.fileId}, mime=${file.mime}, size=${file.size}) is ready to play or download.`,
      file,
    };
  }

  async setImageLimitsForTests(
    input: { maxPerReply?: number; maxTotalBytes?: number } | null,
  ): Promise<void> {
    if (input === null) this.#deleteKv("image_limits_json");
    else this.#setKv("image_limits_json", JSON.stringify(input));
  }

  async setModelImageSupportForTests(value: boolean | null): Promise<void> {
    if (value === null) this.#deleteKv("test_supports_images");
    else this.#setKv("test_supports_images", value ? "1" : "0");
  }

  async registerRunImageForTests(input: RegisterRunImageInput): Promise<RegisterRunImageResult> {
    return this.#runImages.add(input);
  }

  async showImageForTests(input: {
    callId: string;
    runId: string;
    sessionId: string;
    imageId: string;
    caption?: string;
  }): Promise<{ ok: boolean; text: string; image?: ApiImage }> {
    return this.#showImageFromTool(input);
  }

  // -------------------------------------------------------------------------
  // Routine tools, events & outcome reporting
  // -------------------------------------------------------------------------

  #routineErrorText(error: unknown): string {
    const raw = error as { message?: unknown } | null;
    if (raw && typeof raw.message === "string" && raw.message.length > 0) {
      return raw.message;
    }
    return "The routine could not be changed.";
  }

  #emitRoutineChangedEvent(
    action: "created" | "updated" | "paused" | "resumed" | "deleted",
    routine: RoutineRecord | null,
    routineId?: string,
  ): void {
    const id = routineId ?? routine?.id;
    if (!id) return;
    this.#appendEvent("routine.changed", {
      action,
      routineId: id,
      routine: routine ? toApiRoutine(routine) : null,
    });
  }

  async recordRoutineEvent(input: Record<string, unknown>): Promise<void> {
    await this.#ensureReady();
    if (input.type === "routine.fired") {
      this.#appendEvent("routine.fired", {
        routineId: String(input.routineId ?? ""),
        sessionId: typeof input.sessionId === "string" ? input.sessionId : null,
        scheduledFor: Number(input.scheduledFor ?? 0),
        status:
          input.status === "started" ||
          input.status === "finished" ||
          input.status === "failed" ||
          input.status === "skipped" ||
          input.status === "skipped_machine_offline"
            ? input.status
            : "started",
        ...(typeof input.runId === "string" ? { runId: input.runId } : {}),
        ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
      });
      return;
    }
    if (input.type === "routine.changed") {
      const action = input.action;
      if (
        action !== "created" &&
        action !== "updated" &&
        action !== "paused" &&
        action !== "resumed" &&
        action !== "deleted"
      ) {
        return;
      }
      this.#appendEvent("routine.changed", {
        action,
        routineId: String(input.routineId ?? ""),
        routine: input.routine ?? null,
      });
    }
  }

  async #createRoutineFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    name: string;
    prompt: string;
    schedule: unknown;
    timeZone?: string;
    runIn?: import("@tinybots/protocol").ApiRoutineRunIn;
    ownerTimeZone: string;
  }): Promise<MemoryToolOutcome> {
    const timeZone = input.timeZone ?? input.ownerTimeZone;
    try {
      const applied = await this.#hub().tryApplyRoutineCreate({
        callId: input.callId,
        runId: input.runId,
        botId: this.botId,
        sessionId: input.sessionId,
        name: input.name,
        prompt: input.prompt,
        schedule: input.schedule,
        timeZone,
        ...(input.runIn ? { runIn: input.runIn } : {}),
      });
      if (!applied.ok) return { ok: false, text: applied.error };
      const result = applied.result;
      if (!result.replayed) {
        this.#emitRoutineChangedEvent("created", result.routine, result.routineId);
      }
      return { ok: true, text: result.outcomeText };
    } catch (error) {
      return { ok: false, text: this.#routineErrorText(error) };
    }
  }

  async #listRoutinesFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    ownerTimeZone: string;
  }): Promise<MemoryToolOutcome> {
    void input;
    try {
      const routines = await this.#hub().listRoutines(this.botId);
      if (routines.length === 0) {
        return { ok: true, text: "No routines for this bot." };
      }
      return {
        ok: true,
        text: routines.map((routine) => routineToolText(routine)).join("\n"),
      };
    } catch (error) {
      return { ok: false, text: this.#routineErrorText(error) };
    }
  }

  async #updateRoutineFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    id: string;
    name?: string;
    prompt?: string;
    schedule?: unknown;
    timeZone?: string;
    enabled?: boolean;
    ownerTimeZone: string;
  }): Promise<MemoryToolOutcome> {
    try {
      const applied = await this.#hub().tryApplyRoutineUpdate({
        callId: input.callId,
        runId: input.runId,
        botId: this.botId,
        sessionId: input.sessionId,
        id: input.id,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
        ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      });
      if (!applied.ok) return { ok: false, text: applied.error };
      const result = applied.result;
      if (!result.replayed) {
        const action =
          input.enabled === false ? "paused" : input.enabled === true ? "resumed" : "updated";
        this.#emitRoutineChangedEvent(action, result.routine, result.routineId);
      }
      return { ok: true, text: result.outcomeText };
    } catch (error) {
      return { ok: false, text: this.#routineErrorText(error) };
    }
  }

  async #deleteRoutineFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    id: string;
  }): Promise<MemoryToolOutcome> {
    try {
      const applied = await this.#hub().tryApplyRoutineDelete({
        callId: input.callId,
        runId: input.runId,
        botId: this.botId,
        sessionId: input.sessionId,
        id: input.id,
      });
      if (!applied.ok) return { ok: false, text: applied.error };
      const result = applied.result;
      if (!result.replayed) {
        this.#emitRoutineChangedEvent("deleted", null, result.routineId);
      }
      return { ok: true, text: result.outcomeText };
    } catch (error) {
      return { ok: false, text: this.#routineErrorText(error) };
    }
  }

  #routineSkippedMachines(runId: string): string[] {
    const rows = this.ctx.storage.sql
      .exec<{ machine_name: string | null }>(
        "SELECT machine_name FROM bot_tool_calls WHERE run_id = ? AND status = 'skipped_machine_offline' ORDER BY id ASC",
        runId,
      )
      .toArray();
    const names: string[] = [];
    for (const row of rows) {
      const name = (row.machine_name ?? "").trim();
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  }

  async #reportRoutineOutcome(
    run: RunRow,
    status: "finished" | "failed" | "skipped" | "skipped_machine_offline",
    reason: string | null,
  ): Promise<void> {
    if (!run.routine_id || !run.routine_occurrence_key) return;
    try {
      const routine = await this.#hub().recordRoutineOutcome({
        occurrenceKey: run.routine_occurrence_key,
        routineId: run.routine_id,
        runId: run.id,
        status,
        reason,
      });
      if (routine) this.#emitRoutineChangedEvent("updated", routine);
    } catch {
      // The run finished even if the Hub could not record the routine outcome.
    }
  }

  // -------------------------------------------------------------------------
  // Model connection & pre-turn check
  // -------------------------------------------------------------------------

  #modelEnv(): ModelEnv {
    return {
      AI: this.env.AI,
      CUSTOM_API_KEY: this.env.CUSTOM_API_KEY,
      CONNECTOR_MASTER_KEY: this.env.CONNECTOR_MASTER_KEY,
      AI_GATEWAY_ID: this.env.AI_GATEWAY_ID,
    };
  }

  async #checkAndConfigure(
    bot: BotRecord,
    options: { modelId?: string | null; skipProbe?: boolean } = {},
  ): Promise<
    | {
        ok: true;
        checked: CheckedConnection;
        modelRef: ModelRef;
        connectionId: string;
        connectionKind: ApiConnectionKind;
        modelId: string;
      }
    | { ok: false; blocked: ApiBlocked }
  > {
    const hub = this.#hub();
    const connectionId = bot.modelConnectionId;
    const record: ModelConnectionRecord | null = connectionId
      ? await hub.getModelConnection(connectionId)
      : null;
    const secret = connectionId ? await hub.getModelConnectionSecret(connectionId) : null;
    const testMode = this.#getKv("test_mode") === "1";
    const checked = await checkConnection(record, this.#modelEnv(), secret, {
      modelId: options.modelId ?? bot.modelId,
      skipProbe: options.skipProbe,
      testMode,
      testModels: this.#models,
      testModel: { provider: "tinybot-fake", id: "tinybot-fake" },
      store: hub,
    });
    if (!checked.ok) {
      return checked;
    }
    await persistCheckedChatGptRefresh(hub, this.#modelEnv(), checked.connection);
    const runtime = createModelRuntime(checked.connection, this.#modelEnv(), {
      modelId: options.modelId ?? bot.modelId,
      testMode,
      testModels: this.#models,
      testModel: { provider: "tinybot-fake", id: "tinybot-fake" },
      store: hub,
      onProviderError: (event) => this.#recordProviderError(bot.id, event),
    });
    // Set the provider by id without clearing others: a concurrent chat run
    // may still be resolving its own provider from the shared catalog.
    const provider = testMode ? this.#faux.provider : runtime.models.getProviders()[0];
    if (provider) this.#models.setProvider(provider);
    return {
      ok: true,
      checked: checked.connection,
      modelRef: runtime.model,
      connectionId: connectionId ?? "",
      connectionKind: runtime.kind,
      modelId: runtime.modelId,
    };
  }

  #modelSupportsImages(provider: string, id: string): boolean {
    const override = this.#getKv("test_supports_images");
    if (override === "0") return false;
    if (override === "1") return true;
    const model = this.#models.getModel(provider, id);
    return model ? model.input.includes("image") : false;
  }

  #modelSupportsImagesForId(id: string): boolean {
    const override = this.#getKv("test_supports_images");
    if (override === "0") return false;
    if (override === "1") return true;
    const model = this.#models.getModels().find((entry) => entry.id === id);
    return model ? model.input.includes("image") : false;
  }

  /**
   * Fingerprint of the current configuration boundary, plus the live machine
   * ids when they could be read. The two reads fail independently: a connector
   * read error must not hide a newly allowed machine, or the stale frozen
   * prefix would keep answering "Access denied" for it.
   */
  async #computeLiveBoundaryFingerprint(bot: BotRecord): Promise<{
    fingerprint: string | null;
    machineIds: string[] | null;
    connectorTools: ConnectorToolsForBot[] | null;
  }> {
    const hub = this.#hub();
    const [machinesResult, connectorsResult] = await Promise.allSettled([
      hub.listMachinesForBot(bot.id),
      hub.listConnectorToolsForBot(bot.id) as Promise<ConnectorToolsForBot[]>,
    ]);
    const machines = machinesResult.status === "fulfilled" ? machinesResult.value : null;
    const connectorTools =
      connectorsResult.status === "fulfilled" ? connectorsResult.value : null;
    const machineIds = machines ? machines.map((machine) => machine.id).sort() : null;
    if (!machines || !connectorTools) return { fingerprint: null, machineIds, connectorTools };
    try {
      return {
        fingerprint: computeBoundaryFingerprint({
          bot: {
            name: bot.name,
            personality: bot.personality,
            soul: bot.soul,
            autoMemory: bot.autoMemory,
            computerMode: bot.computerMode,
            pinnedMachineId: bot.pinnedMachineId,
            outlawMode: bot.outlawMode,
          },
          machines: machines.map((machine) => ({
            id: machine.id,
            name: machine.name,
            platform: machine.platform,
            toolsHash: machine.toolsHash,
            capabilities: machine.capabilities,
          })),
          connectors: connectorTools.map((connector) => ({
            connectorId: connector.connectorId,
            connectorName: connector.connectorName,
            tools: connector.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              readonly: tool.readonly,
              policy: tool.policy,
            })),
          })),
        }),
        machineIds,
        connectorTools,
      };
    } catch {
      return { fingerprint: null, machineIds, connectorTools };
    }
  }

  async #listActiveMemoriesForBot(botId: string): Promise<ApiMemory[]> {
    const hub = this.#hub();
    const [global, botMemories] = await Promise.all([
      hub.listMemories({ scope: "global" }),
      hub.listMemories({ scope: "bot", botId }),
    ]);
    return [...global, ...botMemories].map(toApiMemory);
  }

  async #configureSession(
    piSession: PiSession,
    bot: BotRecord,
    modelRef: ModelRef,
    timeZone: string,
    userText: string,
    runId: string,
    sessionId: string,
    origin: Origin = "chat",
    routineName?: string,
    workId?: string | null,
    routineId?: string,
  ): Promise<{ modelToolNames: string[]; contextNote: string | null }> {
    const isWorkThread = Boolean(workId) || this.#isWorkSession(sessionId);
    const mainChatBoundary = !isWorkThread;
    const workThreadRow = isWorkThread
      ? ((workId ? this.#workRow(workId) : null) ?? this.#workRowByThread(sessionId))
      : null;
    const lockedMachineId =
      workThreadRow && workThreadRow.target_machine_pinned === 1
        ? workThreadRow.target_machine_id
        : null;
    const hub = this.#hub();
    const now = new Date();
    const supportsImages = this.#modelSupportsImages(modelRef.provider, modelRef.id);
    const reservedToolNames = this.#registry
      .snapshot()
      .tools()
      .filter(
        (entry) =>
          !isBrokerExtensionName(entry.extension.name) &&
          !isConnectorExtensionName(entry.extension.name),
      )
      .map((entry) => entry.tool.name)
      .sort();
    let prefix = this.#readPrefix(sessionId);
    const carriedClearedIds = prefix ? [...prefix.clearedToolResultIds] : [];
    const earlierMemoryKeys = prefix
      ? [...new Set([...prefix.injectedMemoryKeys, ...(prefix.uncheckedMemoryKeys ?? [])])]
      : [];
    const hadMemoryNotes = (prefix?.injectedMemoryKeys.length ?? 0) > 0;
    const checkedEpoch = prefix?.memoryEpoch ?? null;
    let contextNote: string | null = null;
    let memoryUpdateNote = "";

    // Deliberate config/capability boundaries rebuild this conversation's
    // prefix. Normal turns (date, online/lastSeen, notes, memory recalls) stay
    // completely frozen.
    const liveBoundary = await this.#computeLiveBoundaryFingerprint(bot);
    const boundaryFingerprint = liveBoundary.fingerprint;
    if (prefix && prefix.memoryEnabled !== bot.autoMemory) {
      prefix = null;
    }
    if (prefix && prefix.broker.noComputer !== (bot.computerMode === "none")) {
      prefix = null;
    }
    if (prefix && Boolean(prefix.broker.mainChatBoundary) !== mainChatBoundary) {
      prefix = null;
    }
    if (prefix && (prefix.broker.lockedMachineId ?? null) !== lockedMachineId) {
      prefix = null;
    }
    const isRoutineWork = isWorkThread && origin === "routine";
    if (
      prefix &&
      isRoutineWork &&
      !OWN_ROUTINE_TOOL_NAMES.every((name) => prefix!.toolOrder.includes(name))
    ) {
      prefix = null;
    }

    // Stale-memory detection runs before boundary invalidation: a same-turn
    // boundary refresh must still report forgotten/updated notes instead of
    // silently dropping them with the old prefix.
    let staleMemoryKeys: string[] = [];
    let staleActiveMemories: ApiMemory[] = [];
    // The epoch is read before any memory, so a change that lands in between is
    // seen as new on the next turn. Null means memories cannot be trusted now.
    let memoryEpoch: number | null = null;
    let uncheckedMemoryKeys: string[] = [];
    if (bot.autoMemory) {
      try {
        const epoch = await hub.getMemoryEpoch(bot.id);
        if (earlierMemoryKeys.length > 0 && checkedEpoch !== epoch) {
          const activeMemories = await this.#listActiveMemoriesForBot(bot.id);
          const staleKeys = staleInjectedMemoryKeys(earlierMemoryKeys, activeMemories);
          if (staleKeys.length > 0) {
            staleMemoryKeys = staleKeys;
            staleActiveMemories = activeMemories;
            memoryUpdateNote = formatMemoryUpdateContext(staleKeys, activeMemories);
          }
        }
        memoryEpoch = epoch;
      } catch {
        // The owner may have had something forgotten: go on without memories.
        uncheckedMemoryKeys = earlierMemoryKeys;
        if (hadMemoryNotes) {
          memoryUpdateNote = UNCHECKED_MEMORY_NOTE;
          prefix = null;
        }
      }
    }
    if (
      prefix &&
      ((prefix.memoryEpoch ?? null) !== memoryEpoch ||
        (prefix.uncheckedMemoryKeys ?? []).length !== uncheckedMemoryKeys.length)
    ) {
      prefix.memoryEpoch = memoryEpoch;
      prefix.uncheckedMemoryKeys = uncheckedMemoryKeys;
      this.#writePrefix(sessionId, prefix);
    }

    if (
      prefix &&
      boundaryFingerprint !== null &&
      prefix.boundaryFingerprint !== boundaryFingerprint
    ) {
      prefix = null;
    }
    // Fingerprinting can fail transiently (a connector/hub read error). When
    // the machine list is still readable and a newly allowed machine is absent
    // from the frozen prefix, refresh now rather than answering "Access
    // denied" for its tool calls.
    if (
      prefix &&
      boundaryFingerprint === null &&
      frozenPrefixMissesMachines(
        prefix.broker.machines.map((machine) => machine.id),
        liveBoundary.machineIds,
      )
    ) {
      prefix = null;
    }
    if (staleMemoryKeys.length > 0) {
      prefix = null;
    }

    if (prefix) {
      const setup = await this.#broker.prepareRunInput({
        runId,
        sessionId,
        pinnedMachineId: prefix.broker.pinnedMachineId,
        lockedMachineId,
        noComputer: bot.computerMode === "none",
        mainChatBoundary,
        reservedToolNames,
        supportsImages,
        now,
        frozen: prefix.broker,
      });
      if (setup.staleMachineIds.length > 0) {
        // The broker saw a newly allowed machine that the frozen snapshot
        // cannot target (fingerprinting failed above): rebuild instead of
        // denying access to that machine for the rest of the conversation.
        prefix = null;
      } else {
        this.#registry.install(setup.extension);
        const connectorSetup = await this.#connectors.prepareRunInput({
          runId,
          sessionId,
          reservedToolNames: [...reservedToolNames, ...setup.modelToolNames],
          supportsImages,
          now,
          frozen: prefix.connectors,
        });
        this.#registry.install(connectorSetup.extension);

        const newMemories: ApiMemory[] = [];
        if (bot.autoMemory && prefix.memoryEnabled && memoryEpoch !== null) {
          const selected = await hub.selectPromptMemories({
            botId: bot.id,
            query: userText,
          });
          const injected = new Set(prefix.injectedMemoryKeys);
          for (const record of selected) {
            const memory = toApiMemory(record);
            const key = memorySnapshotKey(memory);
            if (injected.has(key)) continue;
            injected.add(key);
            prefix.injectedMemoryKeys.push(key);
            newMemories.push(memory);
          }
        }
        const baseBody = this.#buildRuntimeBaseBody(
          now,
          timeZone,
          setup.volatilePrompt,
          origin,
          routineName,
          mainChatBoundary,
          routineId,
        );
        const baseChanged = baseBody !== prefix.lastBaseNote;
        if (baseChanged || newMemories.length > 0) {
          contextNote = composeRuntimeContextNote(
            baseChanged ? baseBody : null,
            newMemories,
          );
          if (baseChanged) prefix.lastBaseNote = baseBody;
          if (contextNote) prefix.lastContextNote = contextNote;
          this.#writePrefix(sessionId, prefix);
        }
      }
    }

    if (!prefix) {
      const setup = await this.#broker.prepareRunInput({
        runId,
        sessionId,
        pinnedMachineId: bot.pinnedMachineId,
        lockedMachineId,
        noComputer: bot.computerMode === "none",
        mainChatBoundary,
        reservedToolNames,
        supportsImages,
        now,
      });
      this.#registry.install(setup.extension);
      const connectorSetup = await this.#connectors.prepareRunInput({
        runId,
        sessionId,
        reservedToolNames: [...reservedToolNames, ...setup.modelToolNames],
        supportsImages,
        now,
        connectors: liveBoundary.connectorTools,
      });
      this.#registry.install(connectorSetup.extension);

      let memories: ApiMemory[] = [];
      if (bot.autoMemory && memoryEpoch !== null) {
        const selected = await hub.selectPromptMemories({ botId: bot.id, query: userText });
        memories = selected.map(toApiMemory);
        // A same-turn rebuild must not drop an updated note just because the
        // memory query did not select it again: its current text goes into the
        // new snapshot (the update note then points above for the fresh text).
        for (const key of staleMemoryKeys) {
          const id = memoryIdFromSnapshotKey(key);
          const updated = staleActiveMemories.find((memory) => memory.id === id);
          if (updated && !memories.some((memory) => memory.id === id)) {
            memories.push(updated);
          }
        }
      }
      const initialMemoryKeys = memories.map(memorySnapshotKey);
      const instructions = buildStaticConversationPrompt({
        machines: setup.frozen.machines,
        pinnedMachineId: setup.frozen.pinnedMachineId,
        noComputer: setup.frozen.noComputer,
        botName: bot.name,
        botPersonality: bot.personality,
        botSoul: bot.soul,
        memoryEnabled: bot.autoMemory,
        memories,
        computerPrompt: [setup.promptText, connectorSetup.promptText]
          .filter(Boolean)
          .join("\n"),
        outlawMode: bot.outlawMode,
        isWorkThread,
        // On a transient load failure, omit the server list rather than claiming none are enabled.
        workerConnectorNames: connectorSetup.loadFailed
          ? undefined
          : connectorSetup.frozen.connectorNames,
      });
      const allowedBotNames = new Set<string>(
        this.#allowedBotToolNames(bot, isWorkThread, isRoutineWork),
      );
      const machineAndConnectorNames = new Set([
        ...setup.modelToolNames,
        ...connectorSetup.modelToolNames,
      ]);
      const toolOrder = Array.from(
        new Set(
          this.#registry
            .snapshot()
            .tools()
            .map((entry) => entry.tool.name)
            .filter(
              (name) => allowedBotNames.has(name) || machineAndConnectorNames.has(name),
            ),
        ),
      ).sort();
      const baseBody = this.#buildRuntimeBaseBody(
        now,
        timeZone,
        setup.volatilePrompt,
        origin,
        routineName,
        mainChatBoundary,
        routineId,
      );
      const baseNote = composeRuntimeContextNote(baseBody, []);
      contextNote = [baseNote, memoryUpdateNote].filter(Boolean).join("\n\n") || null;
      prefix = {
        version: CONVERSATION_PREFIX_VERSION,
        instructions,
        broker: setup.frozen,
        connectors: connectorSetup.frozen,
        toolOrder,
        soulHash: soulHash(bot.soul),
        memoryEnabled: bot.autoMemory,
        // Never lock in a transient connector load failure as an empty snapshot:
        // an empty sentinel forces the next turn to rebuild from live Hub state.
        boundaryFingerprint: connectorSetup.loadFailed
          ? ""
          : (boundaryFingerprint ??
            computeBoundaryFingerprint({
              bot: {
                name: bot.name,
                personality: bot.personality,
                soul: bot.soul,
                autoMemory: bot.autoMemory,
                computerMode: bot.computerMode,
                pinnedMachineId: bot.pinnedMachineId,
                outlawMode: bot.outlawMode,
              },
              machines: [],
              connectors: [],
            })),
        initialMemoryKeys,
        injectedMemoryKeys: [...initialMemoryKeys],
        memoryEpoch,
        uncheckedMemoryKeys,
        lastBaseNote: baseBody,
        lastContextNote: contextNote,
        clearedToolResultIds: carriedClearedIds,
      };
      this.#writePrefix(sessionId, prefix);
    } else {
      const setup = await this.#broker.prepareRunInput({
        runId,
        sessionId,
        pinnedMachineId: prefix.broker.pinnedMachineId,
        lockedMachineId,
        noComputer: bot.computerMode === "none",
        mainChatBoundary,
        reservedToolNames,
        supportsImages,
        now,
        frozen: prefix.broker,
      });
      this.#registry.install(setup.extension);
      const connectorSetup = await this.#connectors.prepareRunInput({
        runId,
        sessionId,
        reservedToolNames: [...reservedToolNames, ...setup.modelToolNames],
        supportsImages,
        now,
        frozen: prefix.connectors,
      });
      this.#registry.install(connectorSetup.extension);

      const newMemories: ApiMemory[] = [];
      if (bot.autoMemory && prefix.memoryEnabled && memoryEpoch !== null) {
        const selected = await hub.selectPromptMemories({ botId: bot.id, query: userText });
        const injected = new Set(prefix.injectedMemoryKeys);
        for (const record of selected) {
          const memory = toApiMemory(record);
          const key = memorySnapshotKey(memory);
          if (injected.has(key)) continue;
          injected.add(key);
          prefix.injectedMemoryKeys.push(key);
          newMemories.push(memory);
        }
      }
      const baseBody = this.#buildRuntimeBaseBody(
        now,
        timeZone,
        setup.volatilePrompt,
        origin,
        routineName,
        mainChatBoundary,
        routineId,
      );
      const baseChanged = baseBody !== prefix.lastBaseNote;
      if (baseChanged || newMemories.length > 0) {
        contextNote = composeRuntimeContextNote(
          baseChanged ? baseBody : null,
          newMemories,
        );
        if (baseChanged) prefix.lastBaseNote = baseBody;
        if (contextNote) prefix.lastContextNote = contextNote;
        this.#writePrefix(sessionId, prefix);
      }
    }

    if (bot.autoMemory && memoryEpoch !== null) {
      // Only for the owner to see, so it never stops a run.
      await this.#noteMemoryUse(runId, sessionId, prefix.injectedMemoryKeys).catch(() => undefined);
    }

    await piSession.setModel(modelRef);
    const conversation = await this.pi.conversation(piSession.id);
    if (!conversation) {
      return { modelToolNames: [...prefix.toolOrder], contextNote };
    }
    const byName = new Map(
      this.#registry
        .snapshot()
        .tools()
        .map((entry) => [entry.tool.name, entry.tool] as const),
    );
    const modelTools = prefix.toolOrder
      .map((name) => byName.get(name))
      .filter((tool) => tool !== undefined);
    const selectedExtensions = [
      this.#tools.extension,
      this.#registry.snapshot().extension(brokerExtensionName(runId)),
      this.#registry.snapshot().extension(connectorExtensionName(runId)),
    ].filter((extension): extension is Extension => extension !== undefined);
    await conversation.configure(
      {
        model: { provider: modelRef.provider, modelId: modelRef.id },
        instructions: prefix.instructions,
        modelTools,
        // Select this run's own broker/connector extensions plus the shared
        // tools, so concurrent chats in other conversations never swap tools.
        extensions: selectedExtensions,
      },
      BACKGROUND_CONTEXT,
    );
    await this.#bindProviderSessionForRun(runId, piSession);
    return { modelToolNames: [...prefix.toolOrder], contextNote };
  }

  #addTestUsage(usage: ScriptedUsage): void {
    if (!usage) return;
    let current = { input: 0, output: 0, cacheRead: 0, costTotal: 0, providerCostTotal: 0 };
    const raw = this.#getKv("test_usage_totals");
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const num = (key: string): number =>
          typeof parsed[key] === "number" && Number.isFinite(parsed[key] as number)
            ? Math.max(0, parsed[key] as number)
            : 0;
        current = {
          input: num("input"),
          output: num("output"),
          cacheRead: num("cacheRead"),
          costTotal: num("costTotal"),
          providerCostTotal: num("providerCostTotal"),
        };
      } catch {
        // Start from zero on a corrupt test value.
      }
    }
    const cost = usage.costTotal ?? 0;
    current.input += usage.input ?? 0;
    current.output += usage.output ?? 0;
    current.cacheRead += usage.cacheRead ?? 0;
    current.costTotal += cost;
    if (usage.totalFromProvider) current.providerCostTotal += cost;
    this.#setKv("test_usage_totals", JSON.stringify(current));
  }

  async #sumUsage(conversationId?: string): Promise<UsageTotals> {
    const harness = await this.pi.pi();
    const totals: UsageTotals = {
      input: 0,
      output: 0,
      cacheRead: 0,
      costTotal: 0,
      providerCostTotal: 0,
    };
    const add = (raw: Record<string, unknown>): void => {
      if (typeof raw.input === "number") totals.input += raw.input;
      if (typeof raw.output === "number") totals.output += raw.output;
      if (typeof raw.cacheRead === "number") totals.cacheRead += raw.cacheRead;
      const cost = raw.cost as Record<string, unknown> | undefined;
      if (cost && typeof cost.total === "number" && Number.isFinite(cost.total)) {
        totals.costTotal += cost.total;
        if (cost.totalFromProvider === true) totals.providerCostTotal += cost.total;
      }
    };
    let states: Array<{ models: Record<string, unknown>; tools: Record<string, unknown> }> = [];
    if (conversationId !== undefined) {
      const numericId = Number(conversationId);
      if (Number.isSafeInteger(numericId) && numericId > 0) {
        const state = await harness.snapshot(
          UsageDoc,
          numericId as never,
          BACKGROUND_CONTEXT,
        );
        if (state) {
          states = [state as unknown as { models: Record<string, unknown>; tools: Record<string, unknown> }];
        }
      }
    } else {
      states = [
        (await harness.usage(BACKGROUND_CONTEXT)) as unknown as {
          models: Record<string, unknown>;
          tools: Record<string, unknown>;
        },
      ];
    }
    for (const state of states) {
      for (const usage of Object.values(state.models)) add(usage as Record<string, unknown>);
      for (const usage of Object.values(state.tools)) add(usage as Record<string, unknown>);
    }
    // Test-only scripted usage is stored in a staging key because the fake
    // provider's responses are not backed by a real conversation commit.
    const testRaw = this.#getKv("test_usage_totals");
    if (testRaw) {
      try {
        const parsed = JSON.parse(testRaw) as Record<string, unknown>;
        if (typeof parsed.input === "number") totals.input += parsed.input;
        if (typeof parsed.output === "number") totals.output += parsed.output;
        if (typeof parsed.cacheRead === "number") totals.cacheRead += parsed.cacheRead;
        if (typeof parsed.costTotal === "number") totals.costTotal += parsed.costTotal;
        if (typeof parsed.providerCostTotal === "number") {
          totals.providerCostTotal += parsed.providerCostTotal;
        }
      } catch {
        // Ignore a corrupt test value.
      }
    }
    return totals;
  }

  async #ensureRunToken(runId: string): Promise<string | null> {
    const existing = this.#runTokens.get(runId);
    if (existing) return existing;
    const run = this.#runRow(runId);
    if (!run) return null;
    try {
      const machines = await this.#hub().listMachinesForBot(run.bot_id);
      const bot = await this.#hub().getBot(run.bot_id);
      const prefix = this.#readPrefix(run.session_id);
      const allowedTools = prefix
        ? [...prefix.toolOrder]
        : [
            ...this.#allowedBotToolNames(
              bot,
              Boolean(run.work_id) || this.#isWorkSession(run.session_id),
              run.origin === "routine",
            ),
            ...this.#broker.toolNamesForRun(run.id),
            ...this.#connectors.toolNamesForRun(run.id),
          ];
      const token = await this.#hub().issueRunToken({
        runId: run.id,
        botId: run.bot_id,
        sessionId: run.session_id,
        allowedMachineIds: machines.map((machine) => machine.id),
        allowedTools: [...new Set(allowedTools)],
      });
      this.#runTokens.set(runId, token);
      return token;
    } catch {
      return null;
    }
  }

  async #verifyRunToken(runId: string, toolName = "current_time"): Promise<boolean> {
    const hub = this.#hub();
    const check = async (token: string): Promise<boolean> => {
      try {
        await hub.verifyRunToken(token, {
          requiredBotId: this.botId,
          toolName,
        });
        return true;
      } catch {
        return false;
      }
    };
    const token = await this.#ensureRunToken(runId);
    if (!token) return false;
    if (await check(token)) return true;

    const run = this.#runRow(runId);
    if (!run || !isActiveRunStatus(run.status) || run.status === "stopping") {
      if (this.#runTokens.get(runId) === token) this.#runTokens.delete(runId);
      return false;
    }
    if (this.#runTokens.get(runId) === token) this.#runTokens.delete(runId);
    const fresh = await this.#ensureRunToken(runId);
    if (!fresh) return false;
    if (await check(fresh)) return true;
    if (this.#runTokens.get(runId) === fresh) this.#runTokens.delete(runId);
    return false;
  }

  async #readUsageSnapshot(
    run: RunRow,
    before: UsageTotals,
    finishedAt: number,
  ): Promise<UsageRecordSnapshot> {
    let after: UsageTotals;
    try {
      after = await this.#sumUsage(run.operation_id);
    } catch {
      after = before;
    }
    const inputTokens = Math.max(0, after.input - before.input);
    const outputTokens = Math.max(0, after.output - before.output);
    const cachedTokens = Math.max(0, after.cacheRead - before.cacheRead);
    const costDelta = Math.max(0, after.costTotal - before.costTotal);
    const providerDelta = Math.max(0, after.providerCostTotal - before.providerCostTotal);
    let reportedCostUsd: number | null = null;
    if (run.connection_kind === "custom_openai" || run.connection_kind === "chatgpt_legacy") {
      // These providers are configured with zero catalog cost, so a nonzero
      // usage cost can only come from the service's own reported charge.
      if (costDelta > 0) reportedCostUsd = costDelta;
    } else if (providerDelta > 0) {
      reportedCostUsd = providerDelta;
    }
    return {
      inputTokens,
      outputTokens,
      cachedTokens,
      reportedCostUsd,
      finishedAt,
    };
  }

  async #captureUsage(
    run: RunRow,
    before: UsageTotals,
    finishedAt: number,
  ): Promise<void> {
    const snapshot = await this.#readUsageSnapshot(run, before, finishedAt);
    try {
      this.ctx.storage.sql.exec(
        "UPDATE bot_runs SET usage_record_json = ? WHERE id = ?",
        JSON.stringify(snapshot),
        run.id,
      );
    } catch {
      // Never fail the reply because usage snapshotting failed.
    }
    await this.#sendUsageRecord(run.id);
  }

  async #sendUsageRecord(runId: string): Promise<void> {
    try {
      const run = this.#runRow(runId);
      if (!run || run.usage_recorded === 1) return;
      const snapshot = parseUsageSnapshot(run.usage_record_json);
      if (!snapshot) return;
      const failRemaining = Number(this.#getKv("test_fail_usage_save") ?? "0");
      if (Number.isFinite(failRemaining) && failRemaining > 0) {
        this.#setKv("test_fail_usage_save", String(failRemaining - 1));
        return;
      }
      const day = new Date(snapshot.finishedAt).toISOString().slice(0, 10);
      await this.#hub().recordUsage({
        dayUtc: day,
        botId: run.bot_id,
        runId: run.id,
        connectionKind: run.connection_kind,
        modelId: run.model_id,
        inputTokens: snapshot.inputTokens,
        outputTokens: snapshot.outputTokens,
        cachedTokens: snapshot.cachedTokens,
        reportedCostUsd: snapshot.reportedCostUsd,
        estimatedCostUsd: snapshot.reportedCostUsd ?? 0,
        origin: run.origin === "routine" ? "routine" : "chat",
        createdAt: snapshot.finishedAt,
      });
      this.ctx.storage.sql.exec(
        "UPDATE bot_runs SET usage_recorded = 1 WHERE id = ?",
        run.id,
      );
    } catch {
      // Usage accounting must never fail a completed reply; the startup sweep
      // retries terminal runs with their saved usage snapshot after a restart.
    }
  }

  async #sweepUnrecordedUsage(): Promise<void> {
    try {
      const pending = this.ctx.storage.sql
        .exec<RunRow>(
          `SELECT * FROM bot_runs
           WHERE status IN ('done', 'failed', 'stopped', 'unanswered')
             AND usage_recorded = 0
             AND usage_record_json IS NOT NULL
           ORDER BY updated_at ASC
           LIMIT 20`,
        )
        .toArray();
      for (const run of pending) {
        await this.#sendUsageRecord(run.id);
      }
    } catch {
      // Never block startup on usage bookkeeping.
    }
  }

  // -------------------------------------------------------------------------
  // Send / stop / pause / resume
  // -------------------------------------------------------------------------

  /**
   * Serialize sends/interrupts/queue-drains per session so interrupting one
   * session (such as a Work) never stalls main-chat sends across Hub RPCs.
   * Concurrent Work admissions are counted synchronously via `#pendingAdmissions`.
   */
  async #withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.#sessionLocks.set(sessionId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.#sessionLocks.get(sessionId) === tail) {
        this.#sessionLocks.delete(sessionId);
      }
    }
  }

  #allowedBotToolNames(
    bot: BotRecord | null,
    isWorkThread: boolean,
    isRoutineRun = false,
  ): string[] {
    return this.#tools.names.filter((name) => {
      if (isWorkThread) {
        if (LEARNING_TOOL_NAMES.includes(name)) return false;
        if ((ROUTINE_TOOL_NAMES as readonly string[]).includes(name)) {
          return isRoutineRun && (OWN_ROUTINE_TOOL_NAMES as readonly string[]).includes(name);
        }
        if ((WORK_TOOL_NAMES as readonly string[]).includes(name)) return false;
        return true;
      }
      if ((WORK_THREAD_TOOL_NAMES as readonly string[]).includes(name)) {
        return false;
      }
      if (bot?.autoMemory === false && LEARNING_TOOL_NAMES.includes(name)) {
        return false;
      }
      return true;
    });
  }

  /**
   * Counts active Work execution slots synchronously (DB + in-flight admissions).
   * Paused Works, and Works that wait for the owner's approval, do not consume an
   * active Work slot: an approval may wait for 7 days. Chats have no per-bot cap.
   */
  #activeSlotCounts(ignoreRunId?: string): number {
    const activeRuns = this.#activeRunRows();
    const seenIds = new Set<string>();
    let activeWorkRuns = 0;

    for (const run of activeRuns) {
      seenIds.add(run.id);
      if (ignoreRunId !== undefined && run.id === ignoreRunId) continue;
      if (run.work_id) {
        const work = this.#workRow(run.work_id);
        const parkedOrPaused =
          run.status === "paused" ||
          work?.state === "paused" ||
          work?.state === "needs_you";
        if (!parkedOrPaused) {
          activeWorkRuns += 1;
        }
      }
    }

    for (const [runId, entry] of this.#pendingAdmissions) {
      if (seenIds.has(runId)) continue;
      if (entry.isWork) activeWorkRuns += 1;
    }

    return activeWorkRuns;
  }

  #canAdmitWorkRun(ignoreRunId?: string): boolean {
    return this.#activeSlotCounts(ignoreRunId) < this.#maxActiveWorks();
  }

  #tryReserveRunSlot(
    runId: string,
    input: { isWork: boolean; workId?: string },
    ignoreRunId?: string,
  ): boolean {
    if (!input.isWork) return true;
    if (!this.#canAdmitWorkRun(ignoreRunId)) return false;
    this.#pendingAdmissions.set(runId, { isWork: true, workId: input.workId });
    return true;
  }

  #queuedMessageRow(row: QueuedMessageRow): ApiQueuedMessage {
    const attachmentIds = this.#attachmentIdsForQueuedRow(row);
    const attachments = this.#attachmentsByIds(attachmentIds);
    return {
      id: row.id,
      sessionId: row.session_id,
      text: row.text,
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt: row.created_at,
    };
  }

  #listQueuedMessages(sessionId: string): ApiQueuedMessage[] {
    return this.ctx.storage.sql
      .exec<QueuedMessageRow>(
        "SELECT * FROM bot_queued_messages WHERE session_id = ? ORDER BY seq ASC",
        sessionId,
      )
      .toArray()
      .map((row) => this.#queuedMessageRow(row));
  }

  #queuedCountForSession(sessionId: string): number {
    return (
      this.ctx.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM bot_queued_messages WHERE session_id = ?",
          sessionId,
        )
        .toArray()[0]?.count ?? 0
    );
  }

  #emitQueue(sessionId: string): void {
    this.#appendEvent("session.queue", {
      sessionId,
      queuedMessages: this.#listQueuedMessages(sessionId),
    });
  }

  async #abortRun(run: RunRow, cause: RunStopCause = "unexpected"): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE bot_runs SET status = 'stopping', paused = 0, stop_cause = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'paused')",
      cause,
      this.#now(),
      run.id,
    );
    this.#emitWork(run.id);
    await this.#broker.cancelRun(run.id).catch(() => undefined);
    await this.#connectors.cancelRun(run.id).catch(() => undefined);
    await this.#hub().endStepGrantsForRun(run.id, "stopped").catch(() => undefined);
    this.ctx.storage.sql.exec("DELETE FROM bot_step_approvals WHERE run_id = ?", run.id);
    await this.#broker.releaseScreenForRun(run.id, run.session_id, true).catch(() => undefined);
    await this.#broker.clearUsage(run.id).catch(() => undefined);
    const piSession = this.#piSession(run.session_id);
    if (piSession) {
      await this.pi.abort(
        run.work_id
          ? { session: piSession.id }
          : { session: piSession.id, operationId: run.id },
      );
    }
    await this.#cancelRemainingAsyncJobs(run.id).catch(() => undefined);
  }

  /**
   * Abort any active run in `sessionId` and wait until its loop finishes
   * finalizing, releasing broker/connectors/extensions, and freeing piSession.
   * Must only be called for `sessionId`'s own run; never acquires #sendLock.
   */
  async #stopAndWaitForSession(
    sessionId: string,
    cause: RunStopCause = "unexpected",
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const active = this.#activeRunRowForSession(sessionId);
      const sessionLoop = this.#sessionLoops.get(sessionId);
      if (!active && !sessionLoop) return;
      if (active) {
        await this.#abortRun(active, cause);
        const loop = this.#loops.get(active.id) ?? this.#sessionLoops.get(sessionId);
        if (loop) {
          await loop.catch(() => undefined);
        } else {
          // Orphaned active row without a live loop: finalize it cleanly.
          await this.#finalizeRun(active.id, {
            status: "unanswered",
            reason: "Stopped before an answer.",
          }).catch(() => undefined);
          await this.#broker.endRun(active.id, active.session_id).catch(() => undefined);
          await this.#settleRunAsyncJobs(active.id).catch(() => undefined);
          this.#runImages.clearRun(active.id);
          this.#runArtifacts.clearRun(active.id);
          this.#connectors.endRun(active.id);
          this.ctx.storage.sql.exec("DELETE FROM bot_parked_tools WHERE run_id = ?", active.id);
          this.#uninstallRunExtensions(active.id);
          this.#forgetRunCaches(active.id);
        }
      } else if (sessionLoop) {
        await sessionLoop.catch(() => undefined);
      }
    }
  }

  /**
   * Auto-drain the oldest queued owner message for `sessionId` ONLY when the
   * just-finished run completed normally (`status === "done"`). Explicit Stop
   * (`stopped`) and failures (`failed`) keep queued items paused for the owner.
   */
  async #drainNextQueued(finishedRunId: string, sessionId: string): Promise<void> {
    await this.#gate;
    const finished = this.#runRow(finishedRunId);
    if (!finished || finished.status !== "done") return;
    if (this.#queuedCountForSession(sessionId) === 0) return;
    await this.#withSessionLock(sessionId, async () => {
      if ((this.#pendingQueueInterrupts.get(sessionId) ?? 0) > 0) return;
      if (this.#activeRunRowForSession(sessionId)) return;
      const next = this.ctx.storage.sql
        .exec<QueuedMessageRow>(
          "SELECT * FROM bot_queued_messages WHERE session_id = ? ORDER BY seq ASC LIMIT 1",
          sessionId,
        )
        .toArray()[0];
      if (!next) return;
      const session = await this.#hub().getSession(sessionId).catch(() => null);
      if (this.#queueDrainPausedForTests) {
        await new Promise<void>((resolve) => {
          this.#queueDrainWaitersForTests.push(resolve);
        });
      }
      if ((this.#pendingQueueInterrupts.get(sessionId) ?? 0) > 0) return;
      const sessionTitle = session?.title ?? finished.session_title;
      await this.#sendMessage(
        {
          botId: this.botId,
          sessionId,
          sessionTitle,
          text: next.text,
          attachmentIds: this.#attachmentIdsForQueuedRow(next),
          clientId: next.id,
          timeZone: next.timezone,
        },
        { origin: "chat", source: "owner_chat", queuedId: next.id },
      );
    });
  }

  async sendMessage(input: {
    botId: string;
    sessionId: string;
    sessionTitle: string;
    text: string;
    attachmentIds?: string[];
    reuseAttachmentMessageId?: string;
    clientId?: string;
    timeZone?: string;
    mode?: ApiSendMode;
  }): Promise<any> {
    return this.#withSessionLock(input.sessionId, () =>
      this.#sendMessage(input, { origin: "chat", source: "owner_chat" }),
    );
  }

  async removeQueuedMessage(
    botId: string,
    sessionId: string,
    id: string,
  ): Promise<{ removed: boolean; queuedMessages: ApiQueuedMessage[] }> {
    void botId;
    return this.#withSessionLock(sessionId, async () => {
      await this.#ensureReady();
      let removed = false;
      this.ctx.storage.transactionSync(() => {
        const deleted = this.ctx.storage.sql.exec(
          "DELETE FROM bot_queued_messages WHERE id = ? AND session_id = ?",
          id,
          sessionId,
        );
        removed = deleted.rowsWritten > 0;
        if (removed) {
          this.ctx.storage.sql.exec(
            "DELETE FROM bot_attachments WHERE queued_id = ? AND message_id IS NULL",
            id,
          );
        }
      });
      if (removed) this.#emitQueue(sessionId);
      return { removed, queuedMessages: this.#listQueuedMessages(sessionId) };
    });
  }

  async clearQueuedMessages(
    botId: string,
    sessionId: string,
  ): Promise<{ cleared: number; queuedMessages: ApiQueuedMessage[] }> {
    void botId;
    return this.#withSessionLock(sessionId, async () => {
      await this.#ensureReady();
      let cleared = 0;
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `DELETE FROM bot_attachments
           WHERE message_id IS NULL
             AND queued_id IN (SELECT id FROM bot_queued_messages WHERE session_id = ?)`,
          sessionId,
        );
        const deleted = this.ctx.storage.sql.exec(
          "DELETE FROM bot_queued_messages WHERE session_id = ?",
          sessionId,
        );
        cleared = deleted.rowsWritten;
      });
      if (cleared > 0) this.#emitQueue(sessionId);
      return { cleared, queuedMessages: [] };
    });
  }

  async dispatchQueuedMessage(
    botId: string,
    sessionId: string,
    sessionTitle: string,
    id: string,
  ): Promise<any> {
    return this.#withSessionLock(sessionId, async () => {
      await this.#ensureReady();
      const row = this.ctx.storage.sql
        .exec<QueuedMessageRow>(
          "SELECT * FROM bot_queued_messages WHERE id = ? AND session_id = ?",
          id,
          sessionId,
        )
        .toArray()[0];
      if (!row) {
        const existing = this.ctx.storage.sql
          .exec<MessageRow>(
            "SELECT * FROM bot_messages WHERE id = ? AND session_id = ?",
            id,
            sessionId,
          )
          .toArray()[0];
        if (existing && existing.role === "user" && existing.run_id) {
          const originalRun = this.#runRow(existing.run_id);
          if (originalRun) {
            return {
              accepted: true,
              message: this.#messageRow(existing),
              run: this.#runRecord(originalRun),
            };
          }
        }
        return {
          accepted: false,
          blocked: {
            ...blockedResult("invalid_request"),
            message: "That queued message is no longer waiting.",
            recovery: "",
          },
          draft: "",
        };
      }
      return this.#sendMessage(
        {
          botId,
          sessionId,
          sessionTitle,
          text: row.text,
          attachmentIds: this.#attachmentIdsForQueuedRow(row),
          clientId: row.id,
          timeZone: row.timezone,
          mode: "interrupt",
        },
        { origin: "chat", source: "owner_chat", queuedId: row.id },
      );
    });
  }

  /**
   * Interrupt the active run (if any) and send EVERY queued message for this
   * chat together as one new run, in FIFO order. With no active run (a paused
   * queue) it simply sends them all. Serialized with sends and queue edits.
   */
  async interruptQueuedMessages(
    botId: string,
    sessionId: string,
    sessionTitle: string,
  ): Promise<ApiInterruptQueueResult> {
    const pending = (this.#pendingQueueInterrupts.get(sessionId) ?? 0) + 1;
    this.#pendingQueueInterrupts.set(sessionId, pending);
    try {
      return await this.#withSessionLock(sessionId, async () => {
        await this.#ensureReady();
        const rows = this.ctx.storage.sql
          .exec<QueuedMessageRow>(
            "SELECT * FROM bot_queued_messages WHERE session_id = ? ORDER BY seq ASC",
            sessionId,
          )
          .toArray();
        if (rows.length === 0) {
          return {
            accepted: false,
            blocked: {
              ...blockedResult("invalid_request"),
              message: "There are no queued messages to send.",
              recovery: "",
            },
            draft: "",
          };
        }
        const first = rows[0]!;
        const result = await this.#sendMessage(
          {
            botId,
            sessionId,
            sessionTitle,
            text: rows.map((row) => row.text).join("\n\n"),
            timeZone: first.timezone,
            mode: "interrupt",
          },
          {
            origin: "chat",
            source: "owner_chat",
            queuedBatch: rows.map((row) => ({
              id: row.id,
              text: row.text,
              timezone: row.timezone,
              attachmentIds: this.#attachmentIdsForQueuedRow(row),
            })),
          },
        );
        return result as ApiInterruptQueueResult;
      });
    } finally {
      const remaining = (this.#pendingQueueInterrupts.get(sessionId) ?? 1) - 1;
      if (remaining > 0) this.#pendingQueueInterrupts.set(sessionId, remaining);
      else this.#pendingQueueInterrupts.delete(sessionId);
    }
  }

  /** Hub-facing entry point for a scheduled routine occurrence. */
  async startRoutineRun(input: RoutineStartInput): Promise<RoutineStartResult> {
    return this.#withSessionLock(input.sessionId, () => this.#startRoutineRunLocked(input));
  }

  /** Test-only hook to simulate a temporary start failure a few times. */
  async failNextRoutineStarts(count: number): Promise<void> {
    this.#setKv("test_routine_start_fail", String(Math.max(0, Math.floor(count))));
  }

  /** Test-only hooks to pause auto-drain between reading the session and sending. */
  pauseQueueDrainForTests(): void {
    this.#queueDrainPausedForTests = true;
  }

  queueDrainPausedForTests(): boolean {
    return this.#queueDrainWaitersForTests.length > 0;
  }

  resumeQueueDrainForTests(): void {
    this.#queueDrainPausedForTests = false;
    for (const wake of this.#queueDrainWaitersForTests.splice(0)) wake();
  }

  async failNextUsageSaves(count: number): Promise<void> {
    this.#setKv("test_fail_usage_save", String(Math.max(0, Math.floor(count))));
  }

  async failNextMessagesPages(count: number): Promise<void> {
    this.#setKv("test_fail_messages_page", String(Math.max(0, Math.floor(count))));
  }

  async #startRoutineRunLocked(
    input: RoutineStartInput,
  ): Promise<RoutineStartResult> {
    await this.#ensureReady();
    const failRemaining = Number(this.#getKv("test_routine_start_fail") ?? "0");
    if (Number.isFinite(failRemaining) && failRemaining > 0) {
      this.#setKv("test_routine_start_fail", String(failRemaining - 1));
      return { status: "temporary", reason: "temporary start failure" };
    }
    const bot = await this.#hub().getBot(input.botId);
    if (!bot) {
      return { status: "failed", reason: "Bot not found." };
    }
    // Legacy compatibility: if an in-flight/queued pre-upgrade scheduled Work
    // already holds this exact occurrence_key, dedupe against it instead of
    // starting a duplicate main-chat run.
    const existingLegacyWork = this.ctx.storage.sql
      .exec<WorkRow>(
        "SELECT * FROM bot_work WHERE source = 'schedule' AND occurrence_key = ? LIMIT 1",
        input.occurrenceKey,
      )
      .toArray()[0];
    if (existingLegacyWork) {
      if (existingLegacyWork.state === "queued") {
        this.#scheduleWorkDispatch();
      }
      return {
        status: "started",
        runId: existingLegacyWork.current_run_id ?? existingLegacyWork.id,
        sessionId: input.sessionId,
        workId: existingLegacyWork.id,
        ...(existingLegacyWork.state === "queued" ? { queued: true } : {}),
      };
    }
    const existing = this.ctx.storage.sql
      .exec<{ run_id: string }>(
        "SELECT run_id FROM bot_routine_occurrences WHERE occurrence_key = ?",
        input.occurrenceKey,
      )
      .toArray()[0];
    if (existing) {
      const existingRun = this.#runRow(existing.run_id);
      if (existingRun) {
        return {
          status: "started",
          runId: existingRun.id,
          sessionId: existingRun.session_id,
        };
      }
      this.ctx.storage.sql.exec(
        "DELETE FROM bot_routine_occurrences WHERE occurrence_key = ?",
        input.occurrenceKey,
      );
    }
    // Another chat of this bot does not hold a routine up. Its target chat
    // (its own chat, or its bound chat for origin-chat runs) does.
    if (this.#activeRunRowForSession(input.sessionId)) {
      return { status: "busy" };
    }
    const result = await this.#sendMessage(
      {
        botId: input.botId,
        sessionId: input.sessionId,
        sessionTitle: input.sessionTitle,
        text: input.prompt,
        timeZone: input.timeZone,
      },
      {
        origin: "routine",
        source: "routine",
        routine: {
          id: input.routineId,
          name: input.routineName,
          occurrenceKey: input.occurrenceKey,
          scheduledFor: input.scheduledFor,
          promptAuthor: input.promptAuthor,
        },
        ...(input.lateMs ? { lateMs: input.lateMs } : {}),
      },
    );
    if (result.accepted) {
      return {
        status: "started",
        runId: result.run.id as string,
        sessionId: result.run.sessionId as string,
      };
    }
    if (result.blocked?.reason === "bot_busy") {
      return { status: "busy" };
    }
    if (result.temporary) {
      return {
        status: "temporary",
        reason:
          typeof result.blocked?.message === "string"
            ? result.blocked.message
            : "The run could not start.",
      };
    }
    return {
      status: "failed",
      reason:
        typeof result.blocked?.message === "string"
          ? result.blocked.message
          : "The run could not start.",
    };
  }

  async #sendMessage(
    input: {
      botId: string;
      sessionId: string;
      sessionTitle: string;
      text: string;
      attachmentIds?: string[];
      reuseAttachmentMessageId?: string;
      clientId?: string;
      timeZone?: string;
      mode?: ApiSendMode;
    },
    meta: {
      origin: Origin;
      source: SourceKind;
      routine?: {
        id: string;
        name: string;
        occurrenceKey: string;
        scheduledFor: number;
        promptAuthor?: "bot" | "owner" | null | undefined;
      };
      /** How long after its planned time a routine starts. */
      lateMs?: number;
      /** Set when the text comes from tapping a button the bot wrote. */
      button?: { label: string };
      /** Set when the text summarises a submitted reply form. */
      form?: { title?: string | undefined; ref: ApiFormRef; ownWords: string[] };
      /** A turn the app starts after a secret was saved. The owner wrote nothing, so no message is stored. */
      continuation?: true;
      /** That turn delivers "try again" notes. */
      tryAgain?: true;
      /** Set when dispatching a stored row from bot_queued_messages. */
      queuedId?: string;
      /** Every queued row dispatched together as one batch run (interrupt-all). */
      queuedBatch?: readonly { id: string; text: string; timezone: string; attachmentIds?: readonly string[] }[];
      /** Set when starting a run inside a first-class Work thread. */
      workId?: string;
      /** Exact owner message words attached to a Work brief (only these count as owner words). */
      workOwnerWords?: readonly string[];
      /** Continuation wake chain depth (0 for real owner messages; <= 3 for wakes). */
      chainDepth?: number;
      /** Work note ids delivered by this turn (marked delivered after submit). */
      workNoteIds?: readonly string[];
      /** Waiting bot_work_messages ids included in this Work run prompt (marked delivered after submit). */
      workMessageIds?: readonly string[];
    },
  ): Promise<any> {
    await this.#ensureReady();
    const text = input.text.trim();
    if (text.length > MAX_MESSAGE_CHARS) {
      return {
        accepted: false,
        blocked: {
          ...blockedResult("invalid_request"),
          message: `A message can have up to ${MAX_MESSAGE_CHARS.toLocaleString("en-US")} characters.`,
          recovery: "",
        },
        draft: input.text,
      };
    }
    const parsedAttachmentIds = attachmentIdsFromInput(input.attachmentIds);
    if (!parsedAttachmentIds.ok) {
      return {
        accepted: false,
        blocked: {
          ...blockedResult("invalid_request"),
          message: parsedAttachmentIds.error,
          recovery: "",
        },
        draft: input.text,
      };
    }
    const attachmentIds = parsedAttachmentIds.ids;
    const parsedReuse = reuseAttachmentMessageIdFromInput(input.reuseAttachmentMessageId);
    if (!parsedReuse.ok) {
      return {
        accepted: false,
        blocked: {
          ...blockedResult("invalid_request"),
          message: parsedReuse.error,
          recovery: "",
        },
        draft: input.text,
      };
    }
    const reuseMessageId = parsedReuse.id;
    if (reuseMessageId && attachmentIds.length > 0) {
      return {
        accepted: false,
        blocked: {
          ...blockedResult("invalid_request"),
          message: "reuseAttachmentMessageId cannot be combined with attachmentIds.",
          recovery: "",
        },
        draft: input.text,
      };
    }

    // Idempotent retry: the same client id returns the original accepted or queued result.
    if (input.clientId && !meta.queuedId && !meta.queuedBatch) {
      const existing = this.ctx.storage.sql
        .exec<MessageRow>("SELECT * FROM bot_messages WHERE id = ?", input.clientId)
        .toArray()[0];
      if (existing) {
        if (existing.role !== "user" || !existing.run_id) {
          return { accepted: false, blocked: blockedResult("invalid_request"), draft: input.text };
        }
        const originalRun = this.#runRow(existing.run_id);
        if (originalRun) {
          return {
            accepted: true,
            message: this.#messageRow(existing),
            run: this.#runRecord(originalRun),
          };
        }
      }
      const existingQueued = this.ctx.storage.sql
        .exec<QueuedMessageRow>("SELECT * FROM bot_queued_messages WHERE id = ?", input.clientId)
        .toArray()[0];
      if (existingQueued) {
        if (existingQueued.session_id !== input.sessionId) {
          return { accepted: false, blocked: blockedResult("invalid_request"), draft: input.text };
        }
        return {
          accepted: true,
          queued: true,
          queuedMessage: this.#queuedMessageRow(existingQueued),
        };
      }
    }

    if (
      !text &&
      attachmentIds.length === 0 &&
      !reuseMessageId &&
      !(meta.queuedBatch && meta.queuedBatch.length > 0)
    ) {
      return { accepted: false, blocked: blockedResult("invalid_request"), draft: input.text };
    }
    this.#pruneExpiredAttachments();
    let attachmentRows: AttachmentMetaRow[] = [];
    let reuseSourceRows: AttachmentMetaRow[] = [];
    const batchAttachmentRows = new Map<string, AttachmentMetaRow[]>();
    const invalidAttachment = (message: string) => ({
      accepted: false,
      blocked: {
        ...blockedResult("invalid_request"),
        message,
        recovery: "",
      },
      draft: input.text,
    });
    if (meta.queuedBatch && meta.queuedBatch.length > 0) {
      for (const item of meta.queuedBatch) {
        const attachmentCheck = this.#validateAttachmentRows(
          item.attachmentIds ?? [],
          input.sessionId,
          { queuedId: item.id },
        );
        if (!attachmentCheck.ok) return invalidAttachment(attachmentCheck.message);
        batchAttachmentRows.set(item.id, attachmentCheck.rows);
        attachmentRows.push(...attachmentCheck.rows);
      }
    } else if (reuseMessageId) {
      const reused = this.#attachmentsForReuse(reuseMessageId, input.sessionId);
      if (!reused.ok) return invalidAttachment(reused.message);
      reuseSourceRows = reused.rows;
      attachmentRows = reused.rows;
    } else {
      const attachmentCheck = this.#validateAttachmentRows(attachmentIds, input.sessionId, {
        ...(meta.queuedId ? { queuedId: meta.queuedId } : {}),
      });
      if (!attachmentCheck.ok) return invalidAttachment(attachmentCheck.message);
      attachmentRows = attachmentCheck.rows;
    }

    const hub = this.#hub();
    const activeRow = this.#activeRunRowForSession(input.sessionId);
    const shouldQueue =
      !meta.queuedId &&
      !meta.queuedBatch &&
      input.mode === "queue" &&
      (activeRow !== null || this.#queuedCountForSession(input.sessionId) > 0);
    if (shouldQueue) {
      const bot = await hub.getBot(input.botId);
      if (!bot) {
        return { accepted: false, blocked: blockedResult("invalid_request"), draft: input.text };
      }
      const session = await hub.getSession(input.sessionId);
      if (!session || session.botId !== input.botId) {
        return { accepted: false, blocked: blockedResult("invalid_request"), draft: input.text };
      }
      if (session.archivedAt != null) return archivedChatResult(input.text);
      const queued = this.#listQueuedMessages(input.sessionId);
      const queuedBytes = queued.reduce(
        (sum, message) => sum + utf8ByteLength(message.text),
        utf8ByteLength(text),
      );
      if (
        queued.length >= MAX_QUEUED_MESSAGES_PER_SESSION ||
        queuedBytes > MAX_QUEUED_BYTES_PER_SESSION
      ) {
        return {
          accepted: false,
          blocked: {
            ...blockedResult("invalid_request"),
            message:
              queued.length >= MAX_QUEUED_MESSAGES_PER_SESSION
                ? `Too many queued messages in this chat (limit ${MAX_QUEUED_MESSAGES_PER_SESSION}). Wait or remove one first.`
                : "The queued messages in this chat are too long together. Wait or remove one first.",
            recovery: "",
          },
          draft: input.text,
        };
      }
      const id = input.clientId ?? `qmsg_${crypto.randomUUID()}`;
      const createdAt = this.#now();
      const timeZone = normalizedTimeZone(input.timeZone);
      let queuedAttachmentRows: AttachmentMetaRow[] = attachmentRows;
      try {
        this.ctx.storage.transactionSync(() => {
          let storedAttachmentIds = attachmentIds;
          if (reuseSourceRows.length > 0) {
            queuedAttachmentRows = this.#cloneAttachmentsForReuse(
              reuseSourceRows,
              input.sessionId,
              { queuedId: id },
            );
            storedAttachmentIds = queuedAttachmentRows.map((row) => row.id);
          }
          this.ctx.storage.sql.exec(
            `INSERT INTO bot_queued_messages (id, session_id, text, timezone, attachment_ids_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            id,
            input.sessionId,
            text,
            timeZone,
            storedAttachmentIds.length > 0 ? JSON.stringify(storedAttachmentIds) : null,
            createdAt,
          );
          if (reuseSourceRows.length === 0) {
            this.#claimAttachmentsForQueue(attachmentRows, input.sessionId, id);
          }
        });
      } catch (error) {
        if (error instanceof AttachmentClaimError) {
          return {
            accepted: false,
            blocked: {
              ...blockedResult("invalid_request"),
              message: error.message,
              recovery: "",
            },
            draft: input.text,
          };
        }
        throw error;
      }
      this.#emitQueue(input.sessionId);
      return {
        accepted: true,
        queued: true,
        queuedMessage: {
          id,
          sessionId: input.sessionId,
          text,
          ...(queuedAttachmentRows.length > 0
            ? { attachments: queuedAttachmentRows.map((row) => this.#attachmentMeta(row)) }
            : {}),
          createdAt,
        },
      };
    }

    if (activeRow && input.mode !== "interrupt") {
      return {
        accepted: false,
        blocked: blockedResult("bot_busy", this.#runRecord(activeRow)),
        draft: input.text,
      };
    }

    const bot = await hub.getBot(input.botId);
    if (!bot) {
      return { accepted: false, blocked: blockedResult("invalid_request"), draft: input.text };
    }
    const session = await hub.getSession(input.sessionId);
    if (!session || session.botId !== input.botId) {
      return { accepted: false, blocked: blockedResult("invalid_request"), draft: input.text };
    }
    if (session.archivedAt != null) return archivedChatResult(input.text);

    const interrupting = activeRow !== null && input.mode === "interrupt";
    if (!interrupting && this.#sessionLoops.has(input.sessionId)) {
      // Wait for a just-finished run's cleanup (watch/extensions/piSession) before starting.
      await this.#sessionLoops.get(input.sessionId)!.catch(() => undefined);
    }

    const runId = `run_${crypto.randomUUID()}`;
    if (
      !this.#tryReserveRunSlot(
        runId,
        {
          isWork: Boolean(meta.workId),
          workId: meta.workId,
        },
        interrupting ? activeRow.id : undefined,
      )
    ) {
      return {
        accepted: false,
        blocked: blockedResult("too_many_runs"),
        draft: input.text,
      };
    }

    let handedOff = false;
    try {
      if (!meta.tryAgain) await this.#dropRetriesThatRan(input.sessionId);

      const reportBlocked = (blocked: ReturnType<typeof blockedResult>) => {
        if (meta.tryAgain) {
          // The same note is tried again on every start; the owner hears of it once.
          const unreported = this.#pendingRetries(input.sessionId).filter((n) => n.blocked_at === null);
          if (unreported.length === 0) return;
          for (const note of unreported) {
            this.ctx.storage.sql.exec(
              "UPDATE bot_unknown_notes SET blocked_at = ? WHERE unknown_id = ?",
              this.#now(),
              note.unknown_id,
            );
          }
        }
        this.#appendEvent("run.blocked", { sessionId: input.sessionId, blocked });
      };

      const admission = await hub
        .admitDailyUsage({ runId, botId: input.botId, now: this.#now() })
        .catch(() => null);
      if (admission?.hardStop && !admission.allowed) {
        const blocked = blockedResult("daily_limit");
        reportBlocked(blocked);
        return { accepted: false, blocked, draft: input.text };
      }

      const checked = await this.#checkAndConfigure(bot);
      if (!checked.ok) {
        reportBlocked(checked.blocked);
        return { accepted: false, blocked: checked.blocked, draft: input.text };
      }

      if (interrupting) {
        await this.#stopAndWaitForSession(input.sessionId, "user");
      }

      const stillActive = this.#activeRunRowForSession(input.sessionId);
      if (stillActive) {
        return {
          accepted: false,
          blocked: blockedResult("bot_busy", this.#runRecord(stillActive)),
          draft: input.text,
        };
      }

      let sessionTitle = session.title;
      if (sessionTitle === "New chat" && !meta.continuation && !meta.workId) {
        const batchFirst = meta.queuedBatch?.[0];
        const batchFirstAttachments = batchFirst
          ? (batchAttachmentRows.get(batchFirst.id) ?? [])
          : [];
        const titleSource = batchFirst
          ? batchFirst.text || batchFirstAttachments[0]?.name || ""
          : text || attachmentRows[0]?.name || "";
        const title = titleSource.replace(/\s+/g, " ").trim().slice(0, 60);
        if (title) {
          await hub.updateSessionTitle(input.sessionId, title);
          this.ctx.storage.sql.exec(
            "UPDATE bot_sessions SET title = ? WHERE hub_id = ?",
            title,
            input.sessionId,
          );
          sessionTitle = title;
        }
      }

      const timeZone = normalizedTimeZone(input.timeZone);
      const piSession = await this.#ensureSession(input.sessionId, sessionTitle);
      const machines = await hub.listMachinesForBot(input.botId);
      const memoryQueryText =
        text || attachmentRows.map((row) => row.name).join(" ").trim();
      const configured = await this.#configureSession(
        piSession,
        bot,
        checked.modelRef,
        timeZone,
        memoryQueryText,
        runId,
        input.sessionId,
        meta.origin,
        meta.routine?.name,
        meta.workId,
        meta.routine?.id,
      );
      if (meta.routine) {
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO bot_routine_occurrences
             (occurrence_key, routine_id, scheduled_for, run_id, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          meta.routine.occurrenceKey,
          meta.routine.id,
          meta.routine.scheduledFor,
          runId,
          this.#now(),
        );
      }
      let userMessage: ApiMessage | null = null;
      let queuedMessages: ApiMessage[] | null = null;
      let queueChanged = false;

      const usageBefore = await this.#sumUsage(piSession.id);
      const startedAt = this.#now();
      const chainDepth = meta.chainDepth ?? 0;
      const promptSoulHash = this.#readPrefix(input.sessionId)?.soulHash ?? null;
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `INSERT INTO bot_runs
             (id, bot_id, session_id, session_title, operation_id, status, paused,
              started_at, updated_at, usage_before_json, usage_per_conversation,
              connection_id, connection_kind, model_id, timezone, origin, source_kind, routine_id,
              routine_occurrence_key, routine_scheduled_for, active_ms, clock_started_at,
              soul_hash, soul_version, work_id, chain_depth)
           VALUES (?, ?, ?, ?, ?, 'running', 0, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
          runId,
          input.botId,
          input.sessionId,
          sessionTitle,
          piSession.id,
          startedAt,
          startedAt,
          JSON.stringify(usageBefore),
          checked.connectionId,
          checked.connectionKind,
          checked.modelId,
          timeZone,
          meta.origin,
          meta.source,
          meta.routine?.id ?? null,
          meta.routine?.occurrenceKey ?? null,
          meta.routine?.scheduledFor ?? null,
          startedAt,
          promptSoulHash,
          // Only when the prompt shows this very text; otherwise a draft is stale.
          promptSoulHash === soulHash(bot.soul) ? bot.soulVersion : null,
          meta.workId ?? null,
          chainDepth,
        );
        if (
          this.#isBudgetedMainChatTurn({
            origin: meta.origin,
            source: meta.source,
            workId: meta.workId,
            sessionId: input.sessionId,
          })
        ) {
          const state = createMainChatBudgetState(startedAt, this.#mainChatMaxToolCalls());
          this.#mainChatBudgets.set(runId, state);
          this.#setKv("chat_budget:" + runId, JSON.stringify(state));
        }
        if (meta.workId) {
          this.ctx.storage.sql.exec(
            `UPDATE bot_work
                SET state = 'running', needs = NULL, current_run_id = ?,
                    started_at = COALESCE(started_at, ?)
              WHERE id = ?`,
            runId,
            startedAt,
            meta.workId,
          );
        }
        if (meta.continuation) {
          // A continuation turn stores no owner message.
        } else if (meta.queuedBatch && meta.queuedBatch.length > 0) {
          // One run answers every flushed queued message. Store each as its own
          // owner message in FIFO order with strictly increasing timestamps, so
          // history ordering never depends on random ids sharing a millisecond.
          const base = this.#now();
          queuedMessages = meta.queuedBatch.map((item, index) => {
            const inserted = this.#insertMessage({
              id: item.id,
              sessionId: input.sessionId,
              role: "user",
              text: item.text,
              source: meta.source,
              runId,
              createdAt: base + index,
            });
            const rows = batchAttachmentRows.get(item.id) ?? [];
            if (rows.length === 0) return inserted;
            this.#claimAttachmentsForMessage(rows, input.sessionId, inserted.id, item.id);
            return {
              ...inserted,
              attachments: rows.map((row) => this.#attachmentMeta(row)),
            };
          });
          userMessage = queuedMessages[0] ?? null;
          for (const item of meta.queuedBatch) {
            this.ctx.storage.sql.exec(
              "DELETE FROM bot_queued_messages WHERE id = ? AND session_id = ?",
              item.id,
              input.sessionId,
            );
          }
          queueChanged = true;
        } else {
          const inserted = this.#insertMessage({
            id: input.clientId,
            sessionId: input.sessionId,
            role: "user",
            text,
            ...(meta.button ? { via: "button" as const } : {}),
            ...(meta.form
              ? { via: "form" as const, formRef: meta.form.ref, ownWords: meta.form.ownWords }
              : {}),
            // Any other routine prompt may hold words the bot copied from somewhere.
            ...(meta.routine?.promptAuthor === "owner" ? { ownWords: [text] } : {}),
            // A Work brief is untrusted; only an attached exact owner message counts as owner words.
            ...(meta.workId ? { ownWords: meta.workOwnerWords ?? [] } : {}),
            source: meta.source,
            runId,
          });
          if (reuseSourceRows.length > 0) {
            const clonedRows = this.#cloneAttachmentsForReuse(
              reuseSourceRows,
              input.sessionId,
              { messageId: inserted.id },
            );
            userMessage = {
              ...inserted,
              attachments: clonedRows.map((row) => this.#attachmentMeta(row)),
            };
          } else if (attachmentRows.length > 0) {
            this.#claimAttachmentsForMessage(
              attachmentRows,
              input.sessionId,
              inserted.id,
              meta.queuedId,
            );
            userMessage = {
              ...inserted,
              attachments: attachmentRows.map((row) => this.#attachmentMeta(row)),
            };
          } else {
            userMessage = inserted;
          }
        }
        if (meta.queuedId) {
          this.ctx.storage.sql.exec(
            "DELETE FROM bot_queued_messages WHERE id = ? AND session_id = ?",
            meta.queuedId,
            input.sessionId,
          );
          queueChanged = true;
        }
      });
      if (queueChanged) this.#emitQueue(input.sessionId);
      const storedQueuedMessages = queuedMessages as ApiMessage[] | null;
      const storedUserMessage = userMessage as ApiMessage | null;
      if (storedQueuedMessages) {
        for (const message of storedQueuedMessages) {
          if (!meta.workId) {
            this.#appendEvent("session.message", { sessionId: input.sessionId, message });
          }
        }
      } else if (storedUserMessage && !meta.workId) {
        this.#appendEvent("session.message", { sessionId: input.sessionId, message: storedUserMessage });
      }
      this.#pendingAdmissions.delete(runId);
      const run = this.#runRow(runId)!;
      const modelToolNames = configured.modelToolNames;
      try {
        const token = await hub.issueRunToken({
          runId,
          botId: input.botId,
          sessionId: input.sessionId,
          allowedMachineIds: machines.map((machine) => machine.id),
          allowedTools: [...new Set(modelToolNames)],
        });
        this.#runTokens.set(runId, token);
      } catch {
        // A run may still chat; tools will fail closed without a token.
      }

      const usageSettings = await hub.getUsageSettings().catch(() => null);
      if (usageSettings) {
        this.#runCaps.set(
          run.id,
          this.#buildRunCaps(bot, usageSettings, checked.connectionKind),
        );
      }
      const runRecord = this.#runRecord(run);
      if (!meta.workId) {
        this.#appendEvent("run.started", { sessionId: input.sessionId, run: runRecord });
      }
      this.#emitWork(runId);

      // Marked before the turn starts: a crash in between may lose a "try again",
      // which the owner can ask for in chat, but can never do the step twice.
      const unknownNotes = this.#pendingUnknownNotes(input.sessionId);
      this.#markUnknownNotes(unknownNotes, this.#now());
      const workNotes = meta.workId
        ? []
        : meta.workNoteIds
          ? this.#workNotesByIds(meta.workNoteIds)
          : this.#pendingWorkNotes(input.sessionId);
      try {
        const notes = this.#pendingSecretNotes(input.sessionId);
        const promptAttachments: PromptAttachmentInput[] = attachmentRows.map((row) => {
          const full = this.#attachmentRow(row.id);
          const raw: unknown = full?.data;
          const bytes =
            raw instanceof Uint8Array
              ? raw
              : raw
                ? new Uint8Array(raw as ArrayBuffer)
                : new Uint8Array();
          return { ...this.#attachmentMeta(row), bytes };
        });
        const attachmentPrompt = buildAttachmentPrompt(promptAttachments, {
          supportsImages: this.#modelSupportsImages(checked.modelRef.provider, checked.modelRef.id),
        });
        const submitText = [
          meta.continuation && !meta.workNoteIds ? null : text || null,
          attachmentPrompt.text || null,
          meta.lateMs ? routineLateNote(meta.lateMs) : null,
          meta.button ? formatButtonNote(meta.button.label) : null,
          meta.form ? formatFormNote(meta.form.title) : null,
          ...notes.map((note) => note.note),
          ...unknownNotes.map((note) => note.note),
          ...(meta.workNoteIds ? [] : workNotes.map((note) => formatWorkResultNote(note))),
          configured.contextNote,
        ]
          .filter(Boolean)
          .join("\n\n");
        const userInput: UserInput =
          attachmentPrompt.images.length > 0
            ? [
                { type: "text", text: submitText },
                ...attachmentPrompt.images.map((image) => ({
                  type: "image" as const,
                  data: image.data,
                  mimeType: image.mimeType,
                })),
              ]
            : submitText;
        await piSession.submit(userInput, { operationId: runId, whenBusy: "reject" });
        this.#updateBudget(runId);
        const deliveredAt = this.#now();
        for (const note of notes) {
          this.ctx.storage.sql.exec(
            "UPDATE bot_secret_notes SET delivered_at = ? WHERE request_id = ?",
            deliveredAt,
            note.request_id,
          );
        }
        for (const note of workNotes) {
          this.ctx.storage.sql.exec(
            "UPDATE bot_work_notes SET delivered_at = ?, needs_wake = 0 WHERE work_id = ? AND delivered_at IS NULL",
            deliveredAt,
            note.work_id,
          );
        }
        for (const messageId of meta.workMessageIds ?? []) {
          this.ctx.storage.sql.exec(
            `UPDATE bot_work_messages
                SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?),
                    submitted_run_id = COALESCE(submitted_run_id, ?)
              WHERE id = ? AND status = 'waiting'`,
            deliveredAt,
            runId,
            messageId,
          );
        }
      } catch {
        this.#markUnknownNotes(unknownNotes, null);
        const reason = "The run could not start.";
        const finishedAt = this.#now();
        let workWake = false;
        this.ctx.storage.transactionSync(() => {
          this.#markRunFailed(runId, finishedAt);
          this.#setRunOutcome(runId, { status: "failed", text: reason });
          if (meta.workId) {
            const work = this.#workRow(meta.workId);
            this.ctx.storage.sql.exec(
              `UPDATE bot_work
                  SET state = 'failed', needs = NULL, current_run_id = NULL,
                      result_summary = ?, finished_at = ?, reported_at = COALESCE(reported_at, ?)
                WHERE id = ?`,
              reason,
              finishedAt,
              finishedAt,
              meta.workId,
            );
            if (work) {
              workWake = this.#noteFinishedWorkForOrigin(work, "failed", reason, finishedAt);
            }
          }
        });
        this.#runTokens.delete(runId);
        this.#runCaps.delete(runId);
        if (this.#mainChatBudgets.delete(runId)) {
          this.#clearBudgetTimer(runId, true);
          this.#deleteKv("chat_budget:" + runId);
        }
        await this.#broker.endRun(runId, input.sessionId).catch(() => undefined);
        this.#connectors.endRun(runId);
        this.#uninstallRunExtensions(runId);
        this.#runImages.clearRun(runId);
        this.#runArtifacts.clearRun(runId);
        this.#appendEvent("run.finished", {
          sessionId: input.sessionId,
          runId,
          status: "failed",
          text: reason,
        });
        this.#finishWork(runId, reason);
        const failedRun = this.#runRow(runId);
        if (failedRun) {
          await this.#captureUsage(
            failedRun,
            parseUsageTotals(failedRun.usage_before_json),
            finishedAt,
          );
        }
        if (meta.routine) {
          this.ctx.storage.sql.exec(
            "DELETE FROM bot_routine_occurrences WHERE occurrence_key = ? AND run_id = ?",
            meta.routine.occurrenceKey,
            runId,
          );
        }
        if (workWake) {
          this.ctx.waitUntil(this.#wakeAllPendingWorkOrigins().catch(() => undefined));
        }
        return {
          accepted: false,
          blocked: blockedResult("invalid_request"),
          draft: input.text,
          ...(meta.routine ? { temporary: true } : {}),
        };
      }

      this.#trackRun(run, piSession);
      handedOff = true;
      return storedQueuedMessages
        ? { accepted: true, messages: storedQueuedMessages, run: runRecord }
        : { accepted: true, message: storedUserMessage, run: runRecord };
    } catch (error) {
      // A failure while configuring the run must not leak this run's Pi
      // extensions or prepared broker/connector state.
      this.#uninstallRunExtensions(runId);
      await this.#broker.endRun(runId, input.sessionId).catch(() => undefined);
      this.#connectors.endRun(runId);
      if (meta.routine) {
        this.ctx.storage.sql.exec(
          "DELETE FROM bot_routine_occurrences WHERE occurrence_key = ? AND run_id = ?",
          meta.routine.occurrenceKey,
          runId,
        );
      }
      if (error instanceof AttachmentClaimError) {
        // The message transaction rolled back, including the run row, but the
        // in-memory budget and its KV mirror were set outside SQL.
        if (this.#mainChatBudgets.delete(runId)) {
          this.#clearBudgetTimer(runId, true);
          this.#deleteKv("chat_budget:" + runId);
        }
        return invalidAttachment(error.message);
      }
      throw error;
    } finally {
      this.#pendingAdmissions.delete(runId);
      if (!handedOff) {
        // If no run row was created the reservation was only an admission
        // hold; release it here. A created run row owns settlement through
        // recordUsage (or keeps the hold while its usage save is retried).
        const row = this.#runRow(runId);
        if (!row) await hub.releaseUsageReservation(runId).catch(() => undefined);
      }
    }
  }

  #forgetRunCaches(runId: string): void {
    const ceilingTimer = this.#ceilingTimers.get(runId);
    if (ceilingTimer !== undefined) {
      clearTimeout(ceilingTimer);
      this.#ceilingTimers.delete(runId);
    }
    this.#dropBuffered(runId);
    this.#runTimings.delete(runId);
    this.#runTokens.delete(runId);
    this.#runFailures.delete(runId);
    this.#providerErrors.delete(runId);
    const providerSessionId = this.#providerSessionByRun.get(runId);
    if (providerSessionId) this.#runByProviderSession.delete(providerSessionId);
    this.#providerSessionByRun.delete(runId);
    this.#runCaps.delete(runId);
    this.#runToolRounds.delete(runId);
    this.#ceilingReasons.delete(runId);
    this.#ceilingRerun.delete(runId);
    const hadBudget = this.#mainChatBudgets.delete(runId);
    this.#clearBudgetTimer(runId, hadBudget);
    if (hadBudget) this.#deleteKv("chat_budget:" + runId);
    this.#loops.delete(runId);
  }

  #uninstallRunExtensions(runId: string): void {
    for (const name of [brokerExtensionName(runId), connectorExtensionName(runId)]) {
      this.#registry.uninstall({ name } as Extension);
    }
  }

  #markRunFailed(runId: string, at: number): void {
    this.ctx.storage.sql.exec(
      `UPDATE bot_runs SET status = 'failed', updated_at = ?, active_machine_id = NULL,
         active_machine_name = NULL, ${CLOSE_CLOCK} WHERE id = ?`,
      at,
      at,
      at,
      runId,
    );
  }

  #trackRun(run: RunRow, piSession: PiSession): void {
    if (this.#loops.has(run.id)) return;
    let loop!: Promise<void>;
    loop = (async () => {
      let watch: Awaited<ReturnType<PiSession["watch"]>> | undefined;
      // After recovery, continue from the deltas already stored so a restart
      // does not repeat text that was streamed before eviction.
      let emitted = this.#storedStream("run.delta", run.id)?.text ?? "";
      let emittedSpec = this.#storedStream("run.spec", run.id);
      const timing: RunTiming = { outputChars: 0 };
      this.#runTimings.set(run.id, timing);
      const syncSpec = (next: StreamingSpec | null) => {
        this.#emitSpec(run.id, run.session_id, emittedSpec, next);
        emittedSpec = next;
      };
      try {
        watch = await piSession.watch({ min: 20, max: 50 }, BACKGROUND_CONTEXT);
        watch.start(async (call) => {
          if (call.kind !== "value") return;
          const current = this.#runRow(run.id);
          if (!current || current.status === "stopping" || this.#mainChatBudgets.get(run.id)?.outcome) return;
          const live = call.value.docs["pi.live"];
          const failure = own(own(live ?? {}, "runFailure") ?? {}, "detail");
          if (typeof failure === "string" && failure.length > 0) {
            this.#runFailures.set(run.id, failure);
          }
          const generation = own(live ?? {}, "generation");
          const retryingNow =
            generation !== null &&
            typeof generation === "object" &&
            own(generation, "retry") !== undefined;
          if ((current.retrying === 1) !== retryingNow) {
            this.ctx.storage.sql.exec(
              "UPDATE bot_runs SET retrying = ?, updated_at = ? WHERE id = ?",
              retryingNow ? 1 : 0,
              this.#now(),
              run.id,
            );
            this.#appendEvent("run.retrying", {
              sessionId: run.session_id,
              runId: run.id,
              retrying: retryingNow,
            });
            if (retryingNow) {
              // The failed attempt's partial text is discarded; the next
              // attempt replaces the streamed answer from the start.
              emitted = "";
              this.#replaceRunDelta(run.id, run.session_id, "");
              syncSpec(null);
            }
          }
          this.#scheduleCeilingCheck(run.id);
          if (this.#noteWorkRounds(run, call.value.entries, false)) this.#emitWorkV2(run.work_id!);
          const completed = assistantTurnTexts(call.value.entries, run.started_at).join("\n\n");
          const combined = joinAssistantText(
            completed,
            retryingNow ? "" : liveAssistantText(live),
          );
          const spec = extractStreamingSpec(combined);
          const outputChars = liveOutputChars(live);
          if (outputChars !== timing.outputChars || (completed && !timing.firstOutputAt)) {
            const at = this.#now();
            timing.outputChars = outputChars;
            timing.firstOutputAt ??= at;
            timing.lastOutputAt = at;
          }
          if (spec) timing.specOpenedAt ??= this.#now();
          if (spec?.done) timing.specClosedAt ??= this.#now();
          const visible = visibleStreamText(combined);
          if (visible !== emitted) {
            if (visible.startsWith(emitted)) {
              const delta = visible.slice(emitted.length);
              emitted = visible;
              if (delta.length > 0) this.#queueDelta(run.id, run.session_id, delta);
            } else {
              emitted = visible;
              this.#replaceRunDelta(run.id, run.session_id, visible);
            }
          }
          syncSpec(spec);
        });
        let finalResult = await piSession.wait(run.id);
        let ceilingReason = await this.#checkRunCeiling(run.id, {
          abort: Boolean(run.work_id),
        }).catch(() => null);
        if (run.work_id) {
          // §3.3 Pi 1.10 drain fix for Work runs:
          // Keep tools/extensions attached, sum usage across drained runs, and
          // drain follow-on Pi runs started by mid-final-answer steers.
          // Skip draining on failure/ceiling/stop/ask_owner so Pi's
          // `afterFailedRun: "keep"` never hangs.
          const currentAfterFirst = this.#runRow(run.id);
          const firstStopping = currentAfterFirst?.status === "stopping";
          const firstAskedOwner = Boolean(currentAfterFirst?.pending_question);
          if (finalResult.status === "done" && !ceilingReason && !firstStopping && !firstAskedOwner) {
            for (;;) {
              const pending = await this.pi
                .pending({ session: piSession.id })
                .catch(() => []);
              this.#markSettledWorkMessagesDelivered(
                run.work_id,
                run.id,
                new Set(pending.map((op) => op.operationId)),
              );
              if (pending.length === 0) break;
              const nextOp = pending[0]!;
              finalResult = await piSession.wait(nextOp.operationId);
              if (finalResult.status === "done") {
                this.#markWorkMessageDelivered(nextOp.operationId);
              }
              ceilingReason = await this.#checkRunCeiling(run.id, { abort: true }).catch(
                () => null,
              );
              const latestRow = this.#runRow(run.id);
              if (
                finalResult.status !== "done" ||
                ceilingReason ||
                latestRow?.status === "stopping" ||
                Boolean(latestRow?.pending_question)
              ) {
                break;
              }
            }
          }
          const postLoopRow = this.#runRow(run.id);
          const failedOrCeiling =
            (finalResult.status !== "done" || Boolean(ceilingReason)) &&
            postLoopRow?.status !== "stopping";
          if (failedOrCeiling) {
            await this.#releaseQueuedSteersOnFailure(run.work_id, run.id, piSession);
          } else if (finalResult.status === "done") {
            const remaining = await this.pi
              .pending({ session: piSession.id })
              .catch(() => []);
            this.#markSettledWorkMessagesDelivered(
              run.work_id,
              run.id,
              new Set(remaining.map((op) => op.operationId)),
            );
          }
        }
        this.#flushDelta(run.id);
        await this.#checkRunCeiling(run.id, { abort: false }).catch(() => undefined);
        await this.#finalizeRun(run.id, finalResult);
      } catch (error) {
        const message = error instanceof Error ? error.message : "run failed";
        this.#flushDelta(run.id);
        try {
          await this.#finalizeRun(run.id, { status: "unanswered", reason: message });
        } catch {
          const current = this.#runRow(run.id);
          if (current && !["done", "stopped", "failed"].includes(current.status)) {
            const failureRaw = this.#runFailures.get(run.id) ?? message;
            const providerError = this.#providerErrors.get(run.id);
            const reason = failureText(failureRaw, providerError);
            const finishedAt = this.#now();
            this.#markRunFailed(run.id, finishedAt);
            this.#deleteRunDeltas(run.id);
            this.#setRunOutcome(run.id, { status: "failed", text: reason });
            this.#appendEvent("run.finished", {
              sessionId: run.session_id,
              runId: run.id,
              status: "failed",
              text: reason,
            });
            this.#finishWork(run.id, reason);
            const failedRun = this.#runRow(run.id);
            if (failedRun) {
              await this.#captureUsage(
                failedRun,
                parseUsageTotals(failedRun.usage_before_json),
                finishedAt,
              );
            }
            this.#logRunTiming(
              run.id,
              "failed",
              finishedAt,
              safeRunFailureReason(failureRaw, providerError),
            );
            await this.#reportRoutineOutcome(run, "failed", reason);
            await this.#notifyOutcomeForRun(run, "failed", reason);
          }
        }
      } finally {
        if (watch) {
          await watch.stop().catch(() => undefined);
        }
        await this.#broker.endRun(run.id, run.session_id).catch(() => undefined);
        await this.#settleRunAsyncJobs(run.id).catch(() => undefined);
        // The reservation is settled by recordUsage (or kept held if usage
        // saving failed, so the sweep can retry without freeing budget).
        this.#runImages.clearRun(run.id);
        this.#runArtifacts.clearRun(run.id);
        this.#connectors.endRun(run.id);
        this.ctx.storage.sql.exec("DELETE FROM bot_parked_tools WHERE run_id = ?", run.id);
        this.#uninstallRunExtensions(run.id);
        this.#forgetRunCaches(run.id);
        if (this.#sessionLoops.get(run.session_id) === loop) {
          this.#sessionLoops.delete(run.session_id);
        }
      }
    })();
    this.#loops.set(run.id, loop);
    this.#sessionLoops.set(run.session_id, loop);
    // Run post-run continuations AFTER `loop` settles (outside #loops/#sessionLoops)
    // so awaiting this run's settlement inside #withSendLock (e.g. interrupt) can
    // never deadlock against #drainNextQueued / #continueAfterSecret / #continueAfterUnknown.
    // The Pi lifecycle alarm keeps the object alive while work is active. If
    // it is evicted, the constructor reattaches this loop on the next wake.
    void loop
      .then(async () => {
        await this.#drainNextQueued(run.id, run.session_id).catch(() => undefined);
        // The owner may have saved the secret while the bot was still replying.
        await this.#continueAfterSecret(run.session_id).catch(() => undefined);
        await this.#continueAfterUnknown().catch(() => undefined);
        await this.#dispatchQueuedWorks().catch(() => undefined);
        await this.#wakeAllPendingWorkOrigins().catch(() => undefined);
      })
      .catch(() => undefined);
  }

  #queueDelta(runId: string, sessionId: string, text: string): void {
    this.#queueStream("run.delta", runId, sessionId, text);
  }

  /** Batch stream text: flush at 80 characters or after 80 ms. */
  #queueStream(
    type: StreamType,
    runId: string,
    sessionId: string,
    text: string,
    done?: boolean,
  ): void {
    const key = `${type}:${runId}`;
    const buffer = this.#deltaBuffers.get(key) ?? { type, runId, sessionId, text: "" };
    buffer.text += text;
    if (done !== undefined) buffer.done = done;
    this.#deltaBuffers.set(key, buffer);
    if (buffer.text.length >= 80) {
      this.#flushDelta(runId);
      return;
    }
    if (!this.#deltaTimers.has(runId)) {
      this.#deltaTimers.set(
        runId,
        setTimeout(() => {
          this.#deltaTimers.delete(runId);
          this.#flushDelta(runId);
        }, 80),
      );
    }
  }

  #replaceRunDelta(runId: string, sessionId: string, text: string): void {
    this.#replaceStream("run.delta", runId, sessionId, text);
  }

  #replaceStream(
    type: StreamType,
    runId: string,
    sessionId: string,
    text: string,
    done?: boolean,
  ): void {
    this.#deltaBuffers.delete(`${type}:${runId}`);
    this.#deleteRunStream(type, runId);
    this.#appendEvent(type, {
      sessionId,
      runId,
      text,
      replace: true,
      ...(done ? { done } : {}),
    });
  }

  /** Publish the change from the last emitted spec preview to the next one. */
  #emitSpec(
    runId: string,
    sessionId: string,
    previous: StreamingSpec | null,
    next: StreamingSpec | null,
  ): void {
    if (!next) {
      if (previous) this.#replaceStream("run.spec", runId, sessionId, "");
      return;
    }
    const open = (text: string) => {
      this.#appendEvent("run.spec", { sessionId, runId, text, ...(next.done ? { done: true } : {}) });
    };
    if (!previous) {
      // Announce the block at once, even before it has any content. Buffered
      // prose goes first: the card's position is measured against it.
      this.#flushDelta(runId);
      open(next.text);
    } else if (!next.text.startsWith(previous.text)) {
      this.#replaceStream("run.spec", runId, sessionId, next.text, next.done);
      // An empty replacement means "removed", so reopen the preview.
      if (!next.text && !next.done) open("");
    } else if (next.done !== previous.done) {
      this.#flushDelta(runId);
      open(next.text.slice(previous.text.length));
    } else if (next.text.length > previous.text.length) {
      this.#queueStream("run.spec", runId, sessionId, next.text.slice(previous.text.length), next.done);
    }
  }

  #dropBuffered(runId: string): void {
    const timer = this.#deltaTimers.get(runId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#deltaTimers.delete(runId);
    }
    this.#deltaBuffers.delete(`run.delta:${runId}`);
    this.#deltaBuffers.delete(`run.spec:${runId}`);
  }

  /** Flush the run's buffered prose first, then its spec text. */
  #flushDelta(runId: string): void {
    const buffers = [
      this.#deltaBuffers.get(`run.delta:${runId}`),
      this.#deltaBuffers.get(`run.spec:${runId}`),
    ];
    this.#dropBuffered(runId);
    for (const buffer of buffers) {
      if (!buffer || buffer.text.length === 0) continue;
      this.#appendEvent(buffer.type, {
        sessionId: buffer.sessionId,
        runId,
        text: buffer.text,
        ...(buffer.done ? { done: true } : {}),
      });
    }
  }

  #flushAllDeltas(): void {
    for (const { runId } of [...this.#deltaBuffers.values()]) {
      this.#flushDelta(runId);
    }
  }

  #deleteRunStream(type: StreamType, runId: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM bot_events WHERE event_type = ? AND run_id = ?",
      type,
      runId,
    );
  }

  /** Remove every stored live-stream row (prose and spec preview) of a run. */
  #deleteRunDeltas(runId: string): void {
    this.#deleteRunStream("run.delta", runId);
    this.#deleteRunStream("run.spec", runId);
  }

  /** Rebuild what clients have been sent for one stream, or null if nothing. */
  #storedStream(type: StreamType, runId: string): StreamingSpec | null {
    let exists = false;
    let text = "";
    let done = false;
    for (const row of this.ctx.storage.sql
      .exec<{ data_json: string }>(
        "SELECT data_json FROM bot_events WHERE event_type = ? AND run_id = ? ORDER BY seq ASC",
        type,
        runId,
      )
      .toArray()) {
      try {
        const data = JSON.parse(row.data_json) as {
          text?: unknown;
          replace?: unknown;
          done?: unknown;
        };
        if (typeof data.text !== "string") continue;
        done = data.done === true;
        exists = !(data.replace === true && !data.text && !done);
        text = exists ? (data.replace === true ? data.text : text + data.text) : "";
      } catch {
        // Ignore a corrupt historical stream row.
      }
    }
    return exists ? { text, done } : null;
  }

  /** One structured line per finished run, to diagnose slow replies. */
  #logRunTiming(
    runId: string,
    status: string,
    finishedAt: number,
    failureReason?: ProviderErrorReason | null,
  ): void {
    const run = this.#runRow(runId);
    if (!run) return;
    const timing = this.#runTimings.get(runId);
    const usage = parseUsageSnapshot(run.usage_record_json);
    const since = (from?: number, to?: number) =>
      from !== undefined && to !== undefined ? Math.max(0, to - from) : null;
    console.log({
      event: "run_timing",
      botId: safeProviderIdentifier(run.bot_id),
      runId: safeProviderIdentifier(run.id),
      sessionId: safeProviderIdentifier(run.session_id),
      status,
      outcome: this.#mainChatBudgets.get(runId)?.outcome ?? status,
      ...(failureReason ? { reason: failureReason } : {}),
      provider: safeProviderIdentifier(run.connection_kind),
      model: safeProviderIdentifier(run.model_id),
      // Null after an eviction: timings are only held in memory.
      ttftMs: since(run.started_at, timing?.firstOutputAt),
      generationMs: since(timing?.firstOutputAt, timing?.lastOutputAt),
      specMs: since(timing?.specOpenedAt, timing?.specClosedAt),
      totalMs: since(run.started_at, finishedAt),
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      cachedTokens: usage?.cachedTokens ?? null,
    });
  }

  /**
   * Persistent event high watermark. `bot_events.seq` is AUTOINCREMENT, so
   * sqlite_sequence keeps the greatest allocated seq even after the highest
   * rows are deleted (stream rows and agent activity are deleted routinely).
   * It lives in the same SQLite database as the events, so it rolls back and
   * is persisted with object storage exactly like the rows. MAX(seq) must not
   * be used here: it moves backwards when the top row is removed and would
   * make reset detection report false gaps.
   */
  #lastSeq(): number {
    const row = this.ctx.storage.sql
      .exec<{ seq: number | null }>("SELECT seq FROM sqlite_sequence WHERE name = 'bot_events'")
      .toArray()[0];
    return typeof row?.seq === "number" && Number.isFinite(row.seq) ? row.seq : 0;
  }

  #setRunOutcome(runId: string, outcome: ApiMessageOutcome, lastUserMessageOnly = false): void {
    if (lastUserMessageOnly) {
      this.ctx.storage.sql.exec(
        `UPDATE bot_messages SET outcome_json = ?
         WHERE id = (
           SELECT id FROM bot_messages
           WHERE run_id = ? AND role = 'user'
           ORDER BY created_at DESC, id DESC
           LIMIT 1
         )`,
        JSON.stringify(outcome),
        runId,
      );
      return;
    }
    this.ctx.storage.sql.exec(
      "UPDATE bot_messages SET outcome_json = ? WHERE run_id = ? AND role = 'user'",
      JSON.stringify(outcome),
      runId,
    );
  }

  async #finalizeRun(
    runId: string,
    result: { status: "done" | "unanswered"; text?: string; reason?: string },
  ): Promise<void> {
    const run = this.#runRow(runId);
    if (!run) return;
    const current = run.status as ApiRun["status"] | "done" | "stopped" | "failed";
    if (current === "done" || current === "stopped" || current === "failed") return;
    this.ctx.storage.sql.exec("DELETE FROM bot_parked_tools WHERE run_id = ?", runId);
    this.ctx.storage.sql.exec("DELETE FROM bot_step_approvals WHERE run_id = ?", runId);
    const stoppedEarly = current === "stopping";
    const budget = this.#mainChatBudgets.get(runId);
    this.#clearBudgetTimer(runId, Boolean(budget));
    if (!stoppedEarly && budget?.reason && result.status !== "done" && !budget.outcome && !budget.running.length) {
      budget.outcome = budget.workIds.length ? "handoff" : "wrapped";
    }
    const boundary = !stoppedEarly && budget?.outcome;
    const finalToolUse = this.#runToolUse(runId);
    if (boundary) {
      console.log({ event: "main_chat_budget_wrapup", runId, outcome: boundary, reason: budget?.reason,
        externalMs: budget?.externalMs, activeMs: budget?.activeMs, rounds: budget?.externalRounds });
    }
    await this.#hub()
      .endStepGrantsForRun(runId, stoppedEarly ? "stopped" : "finished")
      .catch(() => undefined);
    await this.#updateOwnerWordsReceipts(runId).catch(() => undefined);

    await this.#broker.clearUsage(runId).catch(() => undefined);
    this.#flushDelta(runId);
    const stopped = current === "stopping";
    const checkedCeiling = stopped || boundary
      ? null
      : await this.#checkRunCeiling(runId, { abort: false }).catch(() => null);
    const ceilingReason = stopped || boundary
      ? null
      : (checkedCeiling ?? this.#ceilingReasons.get(runId) ?? run.limit_reason ?? null);
    const provisionalStatus: "done" | "stopped" | "failed" = stopped
      ? "stopped"
      : ceilingReason
        ? "failed"
        : boundary || result.status === "done"
          ? "done"
          : "failed";
    // A stop the owner asked for is an interrupt, never a retryable failure.
    // Stops without a recorded owner cause keep the older unexpected wording.
    const interruptedByUser = provisionalStatus === "stopped" && run.stop_cause === "user";
    const stoppedOutcome: ApiMessageOutcome | undefined =
      provisionalStatus !== "stopped"
        ? undefined
        : interruptedByUser
          ? { status: "interrupted", text: "Interrupted by you.", by: "user" }
          : { status: "stopped", text: "Stopped before an answer." };
    // Work notes and routine outcomes are read by the model, where "you" is
    // the bot; never put the owner-facing "Interrupted by you." there.
    const stoppedSummary = interruptedByUser
      ? "Interrupted by the owner."
      : "Stopped before an answer.";
    const limitReason = boundary ? null : ceilingReason ?? run.limit_reason ?? null;
    const finishedAt = this.#now();

    // Everything that can await happens while the run is still active. If
    // the object is evicted here, recovery reattaches the run and retries this
    // finalization instead of stranding a terminal run with no reply/events.
    let status = provisionalStatus;
    let saveFailed = false;
    let doneReply: { validated: ReturnType<typeof validateReply>; streamed: string } | null = null;
    let outcome: ApiMessageOutcome | undefined;
    let outcomeLastUserOnly = false;
    let runToolRounds = 0;
    let runEntries: readonly EntryRecord[] = [];
    const isWorkThread = Boolean(run.work_id) || this.#isWorkSession(run.session_id);
    if (boundary) {
      if (boundary === "handoff") {
        const titles = this.#budgetWorks(runId).map(work => "「" + work.title + "」");
        const text = "已转到后台 Work：" + titles.join("、") + "。可以继续在这里聊天，完成后会通知你。";
        doneReply = { validated: { text, prose: text, artifacts: [], errors: [] }, streamed: text };
      } else {
        const wrappedText = this.#storedStream("run.delta", runId)?.text ?? "";
        if (result.status === "done") {
          const piSession = this.#piSession(run.session_id);
          const entries = piSession ? await piSession.messages().catch(() => []) : [];
          const turns = assistantTurnTexts(entries, run.started_at);
          if (turns.length > 0) {
            const validated = validateReply(turns);
            if (
              validated.text.trim() ||
              validated.prose.trim() ||
              (validated.blocks?.length ?? 0) > 0
            ) {
              // Card text is left out of the live stream; a card-only reply streams nothing.
              const streamed = validated.prose || (validated.blocks ? "" : validated.text);
              doneReply = { validated, streamed };
            }
          }
        }
        if (!doneReply && wrappedText.trim()) {
          doneReply = {
            validated: { text: wrappedText, prose: wrappedText, artifacts: [], errors: [] },
            streamed: wrappedText,
          };
        }
        const hasPendingImages = this.#hasPendingRunImages(runId);
        if (!doneReply && hasPendingImages) {
          doneReply = {
            validated: { text: "", prose: "", artifacts: [], errors: [] },
            streamed: "",
          };
        }
        const hasVisibleReply =
          hasPendingImages ||
          Boolean(
            doneReply &&
              (doneReply.validated.text.trim() ||
                doneReply.validated.prose.trim() ||
                (doneReply.validated.blocks?.length ?? 0) > 0 ||
                doneReply.streamed.trim()),
          );
        const isToolCallCap = budget?.reason === "toolCalls";
        if (!isToolCallCap || !hasVisibleReply) {
          outcome = {
            status: "notice",
            text: isToolCallCap && budget.maxToolCalls !== null
              ? `这次对话已达到工具调用上限（${budget.toolCallsUsed}/${budget.maxToolCalls}），任务可能尚未完成。`
              : "这次对话已达到时间上限，任务可能尚未完成。",
            action: { label: "继续", message: "继续" },
          };
          outcomeLastUserOnly = isToolCallCap;
        }
      }
    } else if (status === "done") {
      try {
        const piSession = this.#piSession(run.session_id);
        const entries = piSession ? await piSession.messages() : [];
        if (run.work_id) {
          runEntries = entries;
          runToolRounds = assistantToolTurnCount(entries, run.started_at);
        }
        const turns = assistantTurnTexts(entries, run.started_at);
        const fallbackText =
          (result.text ?? "").trim() || (run.work_id ? (run.pending_question ?? "") : "");
        const validated = validateReply(turns.length > 0 ? turns : fallbackText);
        // Card text is left out of the live stream; a card-only reply streams nothing.
        const streamed = validated.prose || (validated.blocks ? "" : validated.text);
        doneReply = { validated, streamed };
      } catch {
        status = "failed";
        saveFailed = true;
      }
    } else if (run.work_id) {
      const piSession = this.#piSession(run.session_id);
      runEntries = piSession ? await piSession.messages().catch(() => []) : [];
      runToolRounds = assistantToolTurnCount(runEntries, run.started_at);
    }
    const hasPendingSecret =
      run.work_id && status === "done"
        ? (
            await this.#hub()
              .listSecretRequests({ sessionId: run.session_id, pending: true })
              .catch(() => [])
          ).length > 0
        : false;
    const failureRaw = this.#runFailures.get(runId) ?? result.reason;
    const providerError = this.#providerErrors.get(runId);
    const reason = saveFailed
      ? "The reply could not be saved."
      : ceilingReason ?? failureText(failureRaw, providerError);
    const before = parseUsageTotals(run.usage_before_json);
    const usageSnapshot = await this.#readUsageSnapshot(run, before, finishedAt);
    // The reply message carries the same figures the run row is about to bank.
    // Re-read the row so a clock change during the awaits above is included.
    const timingRun = this.#runRow(runId) ?? run;
    const replyUsage = messageUsageFromRun({
      snapshot: usageSnapshot,
      startedAt: timingRun.started_at,
      finishedAt,
      activeMs: storedRunActiveMs({
        active_ms: timingRun.active_ms,
        clock_started_at: timingRun.clock_started_at,
        finished_at: finishedAt,
      }),
    });

    // Commit the terminal row, the stored reply, Work state, and every finish
    // event in one transaction so a restart cannot separate them.
    const newEvents: ApiEvent[] = [];
    let committed = false;
    let workStillOpen = false;
    this.ctx.storage.transactionSync(() => {
      const updated = this.ctx.storage.sql.exec(
        `UPDATE bot_runs SET status = ?, updated_at = ?, retrying = 0, limit_reason = ?,
           active_machine_id = NULL, active_machine_name = NULL, usage_record_json = ?,
           ${CLOSE_CLOCK}
         WHERE id = ? AND status IN ${ACTIVE_STATUSES}`,
        status,
        finishedAt,
        limitReason,
        JSON.stringify(usageSnapshot),
        finishedAt,
        finishedAt,
        runId,
      );
      if (updated.rowsWritten === 0) return;
      committed = true;
      let insertedMessageId: string | null = null;
      let workResultSummary: string | null = null;
      if (outcome) this.#setRunOutcome(runId, outcome, outcomeLastUserOnly);
      if (status === "done" && !doneReply) {
        this.#deleteRunImages(runId);
        this.#deleteRunDeltas(runId);
        newEvents.push(this.#insertEventRow("run.finished", {
          sessionId: run.session_id,
          runId,
          status: "done",
          ...(outcome ? { outcome } : {}),
          ...(finalToolUse ? { toolUse: finalToolUse } : {}),
        }));
      } else if (status === "done" && doneReply) {
        const verified = doneReply;
        if (
          !isWorkThread &&
          verified.streamed.length > 0 &&
          !this.#storedStream("run.delta", runId)?.text
        ) {
          newEvents.push(
            this.#insertEventRow("run.delta", {
              sessionId: run.session_id,
              runId,
              text: verified.streamed,
            }),
          );
        }
        const inserted = this.#insertMessage({
          sessionId: run.session_id,
          role: "assistant",
          text: verified.validated.text,
          blocks: verified.validated.blocks,
          ...(finalToolUse ? { toolUse: finalToolUse } : {}),
          runId,
        });
        if (replyUsage) inserted.usage = replyUsage;
        insertedMessageId = inserted.id;
        workResultSummary = (verified.validated.prose || inserted.text).trim() || null;
        saveArtifacts(this.ctx.storage.sql, {
          sessionId: run.session_id,
          messageId: inserted.id,
          createdAt: inserted.createdAt,
          artifacts: verified.validated.artifacts,
        });
        const images = this.#claimRunImages(runId, inserted.id);
        if (images.length > 0) inserted.images = images;
        this.#deleteRunDeltas(runId);
        if (!isWorkThread) {
          newEvents.push(
            this.#insertEventRow("session.message", {
              sessionId: run.session_id,
              message: inserted,
            }),
          );
          newEvents.push(
            this.#insertEventRow("run.finished", {
              sessionId: run.session_id,
              runId,
              status: "done",
              text: inserted.text,
              ...(outcome ? { outcome } : {}),
              ...(finalToolUse ? { toolUse: finalToolUse } : {}),
              message: inserted,
            }),
          );
        }
        this.ctx.storage.sql.exec(
          "UPDATE bot_runs SET result_text = ? WHERE id = ?",
          resultLine(verified.validated.prose || inserted.text),
          runId,
        );
      } else if (status === "stopped") {
        const stoppedRecord = stoppedOutcome!;
        const stoppedReason = stoppedRecord.text;
        workResultSummary = stoppedSummary;
        this.#deleteRunImages(runId);
        this.#deleteRunDeltas(runId);
        this.#setRunOutcome(runId, stoppedRecord);
        if (!isWorkThread) {
          newEvents.push(
            this.#insertEventRow("run.finished", {
              sessionId: run.session_id,
              runId,
              status: "stopped",
              text: stoppedReason,
              outcome: stoppedRecord,
            }),
          );
        }
        this.ctx.storage.sql.exec(
          "UPDATE bot_runs SET result_text = ? WHERE id = ?",
          resultLine(stoppedReason),
          runId,
        );
      } else {
        workResultSummary = reason;
        this.#deleteRunImages(runId);
        this.#deleteRunDeltas(runId);
        this.#setRunOutcome(runId, { status: "failed", text: reason });
        if (!isWorkThread) {
          newEvents.push(
            this.#insertEventRow("run.finished", {
              sessionId: run.session_id,
              runId,
              status: "failed",
              text: reason,
            }),
          );
        }
        this.ctx.storage.sql.exec(
          "UPDATE bot_runs SET result_text = ? WHERE id = ?",
          resultLine(reason),
          runId,
        );
      }
      if (run.work_id) {
        const work = this.#workRow(run.work_id);
        if (work) {
          const nextRounds = (work.tool_rounds ?? 0) + runToolRounds;
          this.#noteWorkRounds(run, runEntries, true);
          if (status === "done" && run.pending_question) {
            workStillOpen = true;
            this.ctx.storage.sql.exec(
              `UPDATE bot_work
                  SET state = 'needs_you', needs = 'question', current_run_id = NULL,
                      result_summary = ?, result_message_id = COALESCE(?, result_message_id),
                      tool_rounds = ?, finished_at = NULL
                WHERE id = ?`,
              run.pending_question,
              insertedMessageId,
              nextRounds,
              work.id,
            );
          } else if (status === "done" && hasPendingSecret) {
            workStillOpen = true;
            this.ctx.storage.sql.exec(
              `UPDATE bot_work
                  SET state = 'needs_you', needs = 'secret', current_run_id = NULL,
                      tool_rounds = ?, result_message_id = COALESCE(?, result_message_id)
                WHERE id = ?`,
              nextRounds,
              insertedMessageId,
              work.id,
            );
          } else if (status === "stopped" && this.#restartingWorks.has(work.id)) {
            workStillOpen = true;
            this.ctx.storage.sql.exec(
              `UPDATE bot_work
                  SET current_run_id = NULL, tool_rounds = ?
                WHERE id = ?`,
              nextRounds,
              work.id,
            );
          } else {
            const nextWorkState: "done" | "failed" | "stopped" =
              status === "done" ? "done" : status === "stopped" ? "stopped" : "failed";
            const summary = workResultSummary ?? "";
            this.ctx.storage.sql.exec(
              `UPDATE bot_work
                  SET state = ?, needs = NULL, current_run_id = NULL,
                      result_summary = ?, result_message_id = COALESCE(?, result_message_id),
                      tool_rounds = ?, finished_at = ?,
                      reported_at = COALESCE(reported_at, ?)
                WHERE id = ?`,
              nextWorkState,
              summary,
              insertedMessageId,
              nextRounds,
              finishedAt,
              finishedAt,
              work.id,
            );
            if (nextWorkState === "stopped") {
              this.ctx.storage.sql.exec(
                "UPDATE bot_work_messages SET status = 'withdrawn', submitted_run_id = NULL WHERE work_id = ? AND status = 'waiting'",
                work.id,
              );
            }
            // Completed and failed Works with when_done='continue' wake their
            // chat, which is told the result instead when it followed up too
            // often already. Stopped Works never auto-retry or auto-wake.
            this.#noteFinishedWorkForOrigin(work, nextWorkState, summary, finishedAt);
          }
        }
      }
      const workEvent = this.#insertWorkEvent(runId);
      if (workEvent) newEvents.push(workEvent);
    });
    if (!committed) return;
    for (const event of newEvents) this.#publishEvent(event);
    this.#logRunTiming(
      runId,
      status,
      finishedAt,
      status === "failed" ? safeRunFailureReason(failureRaw, providerError) : null,
    );
    await this.#sendUsageRecord(runId);

    if (workStillOpen) return;

    if (status === "done") {
      const skippedMachines =
        run.origin === "routine" ? this.#routineSkippedMachines(run.id) : [];
      if (skippedMachines.length > 0) {
        await this.#reportRoutineOutcome(
          run,
          "skipped_machine_offline",
          routineOfflineReason(skippedMachines),
        );
      } else {
        await this.#reportRoutineOutcome(run, "finished", null);
      }
      if (!outcome) await this.#notifyOutcomeForRun(run, "finished", null);
      return;
    }
    if (status === "stopped") {
      await this.#reportRoutineOutcome(run, "failed", stoppedSummary);
      return;
    }
    await this.#reportRoutineOutcome(run, "failed", reason);
    await this.#notifyOutcomeForRun(run, ceilingReason ? "ceiling" : "failed", reason);
  }

  async stop(botId: string, sessionId: string): Promise<{ stopped: boolean; runId?: string }> {
    void botId;
    await this.#ensureReady();
    const run = this.#activeRunRowForSession(sessionId);
    if (!run || run.status === "stopping") return { stopped: false };
    await this.#abortRun(run, "user");
    return { stopped: true, runId: run.id };
  }

  async pause(botId: string, sessionId: string): Promise<{ paused: boolean; runId?: string }> {
    void botId;
    await this.#ensureReady();
    const run = this.#activeRunRowForSession(sessionId);
    if (!run || run.status === "stopping") return { paused: false };
    this.ctx.storage.sql.exec(
      `UPDATE bot_runs SET status = 'paused', paused = 1, updated_at = ?,
         active_ms = CASE WHEN clock_started_at IS NULL THEN active_ms
           ELSE active_ms + MAX(0, ? - clock_started_at) END,
         clock_started_at = NULL
       WHERE id = ?`,
      this.#now(),
      this.#now(),
      run.id,
    );
    this.#updateBudget(run.id);
    await this.#signalScreenWaitersForRun(run.id, { kind: "reacquire" }).catch(() => undefined);
    await this.#broker.releaseScreenForRun(run.id, run.session_id, false).catch(() => undefined);
    await this.#broker.setUsageState(run.id, "paused").catch(() => undefined);
    this.#appendEvent("run.paused", { sessionId: run.session_id, runId: run.id });
    this.#emitWork(run.id);
    return { paused: true, runId: run.id };
  }

  async resume(botId: string, sessionId: string): Promise<{ resumed: boolean; runId?: string }> {
    void botId;
    await this.#ensureReady();
    const run = this.#activeRunRowForSession(sessionId);
    if (!run || run.status === "stopping") return { resumed: false };
    this.ctx.storage.sql.exec(
      `UPDATE bot_runs SET status = 'running', paused = 0, updated_at = ?,
         clock_started_at = COALESCE(clock_started_at, ?) WHERE id = ?`,
      this.#now(),
      this.#now(),
      run.id,
    );
    this.#syncBudgetWaits(run.id);
    this.#setKv("pause_next_tool", "0");
    await this.#broker.setUsageState(run.id, "working").catch(() => undefined);
    await this.#signalParked(run.id);
    this.#appendEvent("run.resumed", { sessionId: run.session_id, runId: run.id });
    this.#emitWork(run.id);
    return { resumed: true, runId: run.id };
  }

  async #signalParked(runId: string): Promise<void> {
    const parked = this.ctx.storage.sql
      .exec<ParkedToolRow>("SELECT * FROM bot_parked_tools WHERE run_id = ?", runId)
      .toArray();
    for (const row of parked) {
      await this.pi.signal(row.task_id as never, PauseSignal, runId, { resume: true });
    }
  }

  // -------------------------------------------------------------------------
  // History & reply clicks
  // -------------------------------------------------------------------------

  #activeRunSnapshot(activeRow: RunRow): ApiRun {
    const run = this.#runRecord(activeRow);
    const streamText = this.#storedStream("run.delta", activeRow.id)?.text;
    const streamSpec = this.#storedStream("run.spec", activeRow.id);
    return {
      ...run,
      ...(streamText ? { streamText } : {}),
      ...(streamSpec ? { streamSpec } : {}),
    };
  }

  /**
   * Shared reply envelope for full and windowed history reads. The caller has
   * already captured the messages, active run and `snapshotSeq` in one
   * synchronous SQLite segment after `#flushAllDeltas()`; only approvals and
   * secret requests below come from the Hub and may lag that boundary.
   */
  async #historyReply(
    session: SessionRecord,
    messages: ApiMessage[],
    activeRun: ApiRun | null,
    snapshotSeq: number,
    window?: {
      hasOlder: boolean;
      hasNewer: boolean;
      oldestCursor: string | null;
      newestCursor: string | null;
      coverage?: "latest" | "older";
    },
  ): Promise<any> {
    const memoryReceipts = this.#memoryReceiptsForSession(session.id);
    const soulReceipts = this.#soulReceiptsForSession(session.id);
    const memoryBatches = this.#memoryBatchesForSession(session.id);
    const memoryUses = this.#memoryUsesForSession(session.id);
    const queuedMessages = this.#listQueuedMessages(session.id);
    // Pending approvals/secrets come from the Hub and may lag behind the
    // snapshot; they never move the event boundary above.
    let pending: SessionPending;
    try {
      pending = await this.#hub().getSessionPending(session.id);
    } catch {
      pending = { approvals: [], secretRequests: [], partial: true };
    }
    return {
      session,
      messages,
      activeRun,
      lastSeq: snapshotSeq,
      snapshotSeq,
      ...(window ?? {}),
      memoryReceipts,
      soulReceipts,
      memoryBatches,
      memoryUses,
      approvals: pending.approvals.map(toApiApproval),
      secretRequests: pending.secretRequests,
      ...(pending.partial ? { pendingPartial: true } : {}),
      queuedMessages,
    };
  }

  async getHistory(botId: string, session: SessionRecord): Promise<any> {
    // Legacy full history: the shape and behaviour older clients rely on.
    void botId;
    await this.#ensureReady();
    await this.#ensureSession(session.id, session.title).catch(() => undefined);
    // Snapshot boundary: flush buffered deltas and capture messages, the active
    // run (with its streamed text/spec), the durable memory receipts and the
    // persistent high watermark in one synchronous segment BEFORE the first
    // Hub RPC await. Events committed while the RPC is in flight therefore
    // have seq > lastSeq and are replayed from the cursor instead of being
    // counted as included but absent from `messages`.
    this.#flushAllDeltas();
    const usageByRun = this.#messageUsageByRun(session.id);
    const media = this.#messageMediaForSession(session.id);
    const messages = this.ctx.storage.sql
      .exec<MessageRow>(
        "SELECT * FROM bot_messages WHERE session_id = ? ORDER BY created_at ASC, id ASC",
        session.id,
      )
      .toArray()
      .map((row) => this.#messageWithUsage(row, usageByRun, media));
    const activeRow = this.#activeRunRowForSession(session.id);
    const activeRun = activeRow ? this.#activeRunSnapshot(activeRow) : null;
    const snapshotSeq = this.#lastSeq();
    return await this.#historyReply(session, messages, activeRun, snapshotSeq);
  }

  /**
   * Windowed history (P1-3). Messages are ordered by (created_at, id):
   * - no cursor: the newest `limit` messages;
   * - `before`: the `limit` messages right before that keyset cursor (older page);
   * - `after`: up to `limit` messages strictly newer than that cursor, starting
   *   at the oldest one after it. It is forward tail paging, NOT a complete
   *   delta/edit stream: in-place changes (outcome, usage) arrive as WS events
   *   or by re-reading the page.
   * The returned window is contiguous and authoritative for the interval
   * between `oldestCursor` and `newestCursor` at `snapshotSeq`.
   */
  async getHistoryPage(
    botId: string,
    session: SessionRecord,
    query: { limit?: number; before?: string | null; after?: string | null } = {},
  ): Promise<any> {
    void botId;
    await this.#ensureReady();
    await this.#ensureSession(session.id, session.title).catch(() => undefined);
    const requestedLimit = Math.floor(query.limit ?? HISTORY_PAGE_DEFAULT);
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit >= 1
        ? Math.min(HISTORY_PAGE_MAX, requestedLimit)
        : HISTORY_PAGE_DEFAULT;
    const before = query.before ? decodeHistoryCursor(query.before) : null;
    const after = query.after ? decodeHistoryCursor(query.after) : null;
    if ((query.before && !before) || (query.after && !after)) {
      throw new Error("invalid_history_cursor");
    }
    // Same snapshot boundary as getHistory: flush buffered deltas, then read
    // the window, usage, media, active run and persistent high watermark in
    // one synchronous segment before the first await.
    this.#flushAllDeltas();
    let rows: MessageRow[];
    let hasOlder = false;
    let hasNewer = false;
    if (after) {
      const fetched = this.ctx.storage.sql
        .exec<MessageRow>(
          `SELECT * FROM bot_messages
            WHERE session_id = ?
              AND (created_at > ? OR (created_at = ? AND id > ?))
            ORDER BY created_at ASC, id ASC
            LIMIT ?`,
          session.id,
          after.createdAt,
          after.createdAt,
          after.id,
          limit + 1,
        )
        .toArray();
      hasNewer = fetched.length > limit;
      rows = hasNewer ? fetched.slice(0, limit) : fetched;
      const first = rows[0];
      if (first) {
        hasOlder =
          this.ctx.storage.sql
            .exec(
              `SELECT 1 AS present FROM bot_messages
                WHERE session_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
                LIMIT 1`,
              session.id,
              first.created_at,
              first.created_at,
              first.id,
            )
            .toArray().length > 0;
      }
    } else {
      // The newest page (no cursor) or the page right before `before`: both
      // walk the (session_id, created_at, id) index backwards, newest first.
      const fetched = before
        ? this.ctx.storage.sql
            .exec<MessageRow>(
              `SELECT * FROM bot_messages
                WHERE session_id = ?
                  AND (created_at < ? OR (created_at = ? AND id < ?))
                ORDER BY created_at DESC, id DESC
                LIMIT ?`,
              session.id,
              before.createdAt,
              before.createdAt,
              before.id,
              limit + 1,
            )
            .toArray()
        : this.ctx.storage.sql
            .exec<MessageRow>(
              `SELECT * FROM bot_messages
                WHERE session_id = ?
                ORDER BY created_at DESC, id DESC
                LIMIT ?`,
              session.id,
              limit + 1,
            )
            .toArray();
      hasOlder = fetched.length > limit;
      rows = (hasOlder ? fetched.slice(0, limit) : fetched).reverse();
      const last = rows[rows.length - 1];
      if (last) {
        hasNewer =
          this.ctx.storage.sql
            .exec(
              `SELECT 1 AS present FROM bot_messages
                WHERE session_id = ? AND (created_at > ? OR (created_at = ? AND id > ?))
                LIMIT 1`,
              session.id,
              last.created_at,
              last.created_at,
              last.id,
            )
            .toArray().length > 0;
      }
    }
    const usageByRun = this.#messageUsageByRun(session.id);
    const media = this.#messageMediaForSession(session.id);
    const messages = rows.map((row) => this.#messageWithUsage(row, usageByRun, media));
    const activeRow = this.#activeRunRowForSession(session.id);
    const activeRun = activeRow ? this.#activeRunSnapshot(activeRow) : null;
    const snapshotSeq = this.#lastSeq();
    const oldest = rows[0];
    const newest = rows[rows.length - 1];
    return await this.#historyReply(session, messages, activeRun, snapshotSeq, {
      hasOlder,
      hasNewer,
      oldestCursor: oldest ? encodeHistoryCursor(oldest.created_at, oldest.id) : null,
      newestCursor: newest ? encodeHistoryCursor(newest.created_at, newest.id) : null,
      coverage: before || hasNewer ? "older" : "latest",
    });
  }

  async getMessagesPage(
    botId: string,
    sessionId: string,
    offset: number,
    limit: number,
  ): Promise<ApiMessage[]> {
    void botId;
    await this.#ensureReady();
    const failRemaining = Number(this.#getKv("test_fail_messages_page") ?? "0");
    if (Number.isFinite(failRemaining) && failRemaining > 0) {
      this.#setKv("test_fail_messages_page", String(failRemaining - 1));
      throw new Error("temporary messages page failure");
    }
    this.#flushAllDeltas();
    const usageByRun = this.#messageUsageByRun(sessionId);
    const media = this.#messageMediaForSession(sessionId);
    return this.ctx.storage.sql
      .exec<MessageRow>(
        `SELECT * FROM bot_messages
         WHERE session_id = ?
         ORDER BY created_at ASC, id ASC
         LIMIT ? OFFSET ?`,
        sessionId,
        Math.max(1, Math.min(200, Math.floor(limit))),
        Math.max(0, Math.floor(offset)),
      )
      .toArray()
      .map((row) => this.#messageWithUsage(row, usageByRun, media));
  }

  async clickReply(input: {
    botId: string;
    session: SessionRecord;
    messageId: string;
    elementId: string;
    blockId?: string;
    option?: number;
    clientId?: string;
  }): Promise<any> {
    await this.#ensureReady();
    const rejected = { accepted: false, blocked: blockedResult("invalid_request"), draft: "" };
    const spec = this.#clickedSpec(input.session.id, input.messageId, input.blockId);
    const click = spec === undefined ? null : validateReplyClick(spec, input.elementId, input.option);
    if (!click) return rejected;
    return this.#withSessionLock(input.session.id, () =>
      this.#sendMessage(
        {
          botId: input.botId,
          sessionId: input.session.id,
          sessionTitle: input.session.title,
          text: click.message,
          ...(input.clientId ? { clientId: input.clientId } : {}),
        },
        { origin: "chat", source: "owner_button", button: { label: click.label } },
      ),
    );
  }

  /** The owner's answer to a `Form` in a stored reply. */
  async submitForm(input: {
    botId: string;
    session: SessionRecord;
    messageId: string;
    blockId: string;
    elementId: string;
    submissionId: string;
    values: unknown;
  }): Promise<any> {
    await this.#ensureReady();
    const refused = (reason: string) => ({
      accepted: false,
      blocked: { ...blockedResult("invalid_request"), message: reason, recovery: "" },
      draft: "",
    });
    const { messageId, blockId, elementId, submissionId } = input;
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(submissionId)) return refused("Invalid submission id.");
    const form = validateFormSubmission(
      this.#clickedSpec(input.session.id, messageId, blockId),
      elementId,
      input.values,
    );
    if (!form.ok) return refused(form.reason);
    // The stored message's id is the idempotency key, so a resend never repeats.
    const clientId = `form_${submissionId}`;
    return this.#withSessionLock(input.session.id, async () => {
      const earlier = this.ctx.storage.sql
        .exec<MessageRow>("SELECT * FROM bot_messages WHERE id = ?", clientId)
        .toArray()[0];
      if (earlier) {
        const ref = this.#messageRow(earlier).formRef;
        if (
          earlier.session_id !== input.session.id ||
          ref?.messageId !== messageId ||
          ref.blockId !== blockId ||
          ref.elementId !== elementId
        ) {
          return refused("Invalid submission id.");
        }
      }
      const result = await this.#sendMessage(
        {
          botId: input.botId,
          sessionId: input.session.id,
          sessionTitle: input.session.title,
          text: form.text,
          clientId,
        },
        {
          origin: "chat",
          source: "owner_form_value",
          form: {
            title: form.title,
            ownWords: form.ownWords,
            ref: { messageId, blockId, elementId, submissionId, values: form.values },
          },
        },
      );
      // The form keeps its own values, so nothing goes back to the composer.
      return result.accepted ? result : { ...result, draft: "" };
    });
  }

  /** The stored card a click refers to: a block of this message, or an older single card. */
  #clickedSpec(sessionId: string, messageId: string, blockId: string | undefined): unknown {
    try {
      const stored = this.ctx.storage.sql
        .exec<{ blocks_json: string | null }>(
          "SELECT blocks_json FROM bot_messages WHERE id = ? AND session_id = ?",
          messageId,
          sessionId,
        )
        .toArray()[0];
      if (stored?.blocks_json) {
        const block = (JSON.parse(stored.blocks_json) as ReplyBlock[]).find(
          (candidate) => candidate.id === blockId,
        );
        return block?.type === "ui" ? block.spec : undefined;
      }
      if (blockId !== undefined) return undefined;
      const legacy = this.ctx.storage.sql
        .exec<{ spec_json: string }>("SELECT spec_json FROM bot_replies WHERE message_id = ?", messageId)
        .toArray()[0];
      return legacy ? (JSON.parse(legacy.spec_json) as unknown) : undefined;
    } catch {
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Test model scripting (no effect unless test_mode is on)
  // -------------------------------------------------------------------------

  #bindScriptQueue(): void {
    if (this.#getKv("test_mode") !== "1") return;
    const count =
      this.ctx.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM bot_script_queue")
        .toArray()[0]?.count ?? 0;
    const steps = Array.from({ length: count }, () => (context: TranscriptContext) => {
      const row = this.ctx.storage.sql
        .exec<{ id: number; turn_json: string }>(
          "SELECT id, turn_json FROM bot_script_queue ORDER BY id ASC LIMIT 1",
        )
        .toArray()[0];
      if (!row) {
        return fauxAssistantMessage("No scripted response remaining.");
      }
      this.ctx.storage.sql.exec("DELETE FROM bot_script_queue WHERE id = ?", row.id);
      this.ctx.storage.sql.exec(
        "INSERT INTO bot_model_requests (request_json) VALUES (?)",
        JSON.stringify({ at: this.#now() }),
      );
      const turn = JSON.parse(row.turn_json) as ScriptedTurn;
      const withUsage = (message: ReturnType<typeof fauxAssistantMessage>) => {
        const usage = "usage" in turn ? turn.usage : undefined;
        if (!usage) return message;
        this.#addTestUsage(usage);
        const input = usage.input ?? 0;
        const output = usage.output ?? 0;
        const cacheRead = usage.cacheRead ?? 0;
        const cacheWrite = usage.cacheWrite ?? 0;
        const costTotal = usage.costTotal ?? 0;
        message.usage = {
          input,
          output,
          cacheRead,
          cacheWrite,
          totalTokens: input + output + cacheRead + cacheWrite,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: costTotal,
            ...(usage.totalFromProvider ? { totalFromProvider: true } : {}),
          },
        };
        return message;
      };
      if (turn.kind === "text") return withUsage(fauxAssistantMessage(turn.text));
      if (turn.kind === "error") {
        return fauxAssistantMessage(turn.text ?? "", {
          stopReason: "error",
          errorMessage: turn.message,
        });
      }
      if (turn.kind === "echoLastToolResult") {
        const last = [...context.messages]
          .reverse()
          .find((message) => message.role === "toolResult");
        const text =
          last === undefined
            ? "(no tool result)"
            : last.content
                .map((block) =>
                  block.type === "text" ? block.text : `[image ${block.mimeType}]`,
                )
                .join("\n");
        return fauxAssistantMessage(`${text}${turn.suffix ?? ""}`);
      }
      if (turn.kind === "echoLastUser") {
        const last = [...context.messages]
          .reverse()
          .find((message) => message.role === "user");
        const text =
          last === undefined
            ? "(no user message)"
            : typeof last.content === "string"
              ? last.content
              : last.content
                  .map((block) =>
                    block.type === "text" ? block.text : `[image ${block.mimeType}]`,
                  )
                  .join("\n");
        return fauxAssistantMessage(`${text}${turn.suffix ?? ""}`);
      }
      if (turn.kind === "toolCalls") {
        return withUsage(
          fauxAssistantMessage(
            turn.calls.map((call) => fauxToolCall(call.name, call.args, { id: call.id })),
            { stopReason: "toolUse" },
          ),
        );
      }
      return withUsage(
        fauxAssistantMessage([fauxToolCall(turn.name, turn.args, { id: turn.id })], {
          stopReason: "toolUse",
        }),
      );
    });
    this.#faux.setResponses(steps);
  }

  /**
   * Emits an approval the Hub resolved outside this bot's tool loop, such as
   * Outlaw mode's computer safety-net receipts, so open chats update live.
   */
  async publishApprovalResolved(approvalId: string): Promise<void> {
    await this.#ensureReady();
    const approval = await this.#hub().getApproval(approvalId).catch(() => null);
    if (!approval || approval.botId !== this.botId) return;
    this.#emitApprovalEvent("resolved", toApiApproval(approval));
  }

  async applyApprovalDecision(botId: string, approvalId: string): Promise<void> {
    void botId;
    await this.#ensureReady();
    const hub = this.#hub();
    const approval = await hub.getApproval(approvalId).catch(() => null);
    if (!approval || approval.botId !== this.botId) return;
    if (approval.kind === "soul") {
      this.#emitApprovalEvent("resolved", toApiApproval(approval));
      return;
    }
    if (approval.kind === "step") {
      if (approval.status !== "pending") {
        const decision: ApiApprovalDecision =
          approval.status === "approved" ? (approval.decision ?? "deny") : "deny";
        const outcome = await this.#wakeStepApproval(approvalId, decision);
        if (outcome === "failed") {
          throw new Error("The approval was saved but the waiting step could not be woken.");
        }
      }
      // Always emit resolved so other devices stop showing the card as open even
      // while paused or if activateStepGrant later fails; tool.ts emits an updated
      // resolved event with grantExpiresAt once activation succeeds (item 6).
      this.#emitApprovalEvent("resolved", toApiApproval(approval));
      this.#clearWorkNeedsApprovalIfReady(approval.runId);
      return;
    }
    if (approval.kind !== "connector") return;
    if (approval.decision) {
      const outcome = await this.#connectors.wakeApproval(approvalId, approval.decision);
      if (outcome === "failed") {
        throw new Error("The approval was saved but the waiting tool could not be woken.");
      }
    }
    this.#emitApprovalEvent("resolved", toApiApproval(approval));
    this.#clearWorkNeedsApprovalIfReady(approval.runId);
  }

  async failNextApprovalWakesForTests(count: number): Promise<void> {
    if (count <= 0) this.#deleteKv("test_approval_wake_fail");
    else this.#setKv("test_approval_wake_fail", String(Math.floor(count)));
  }

  async setApprovalTtlForTests(ms: number | null): Promise<void> {
    if (ms === null) this.#deleteKv("approval_ttl_ms");
    else this.#setKv("approval_ttl_ms", String(Math.max(0, Math.floor(ms))));
  }

  async setConnectorDeadlineForTests(ms: number | null): Promise<void> {
    if (ms === null) this.#deleteKv("connector_deadline_ms");
    else this.#setKv("connector_deadline_ms", String(Math.max(1, Math.floor(ms))));
  }

  async configureTestModel(input: {
    turns?: readonly ScriptedTurn[];
    holdTool?: boolean;
  } = {}): Promise<void> {
    this.#setKv("test_mode", "1");
    this.#models.clearProviders();
    this.#models.setProvider(this.#faux.provider);
    if (input.holdTool !== undefined) {
      this.#setKv("hold_tool", input.holdTool ? "1" : "0");
    }
    if (input.turns) {
      await this.scriptTurns(input.turns);
    } else {
      this.#bindScriptQueue();
    }
  }

  async scriptTurns(turns: readonly ScriptedTurn[]): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM bot_script_queue");
    for (const turn of turns) {
      this.ctx.storage.sql.exec(
        "INSERT INTO bot_script_queue (turn_json) VALUES (?)",
        JSON.stringify(turn),
      );
    }
    this.#bindScriptQueue();
  }

  async setHoldTool(runId: string | null, hold: boolean): Promise<void> {
    if (hold) {
      this.#setKv("hold_tool", "1");
      if (runId) this.#setKv("hold_tool_run", runId);
      else this.#deleteKv("hold_tool_run");
    } else {
      this.#setKv("hold_tool", "0");
      this.#deleteKv("hold_tool_run");
    }
  }

  async releaseHeldTool(runId: string): Promise<void> {
    await this.setHoldTool(runId, false);
    await this.#signalParked(runId);
  }

  async setPauseOnNextTool(enabled: boolean): Promise<void> {
    this.#setKv("pause_next_tool", enabled ? "1" : "0");
  }

  async setRunTokenForTests(botId: string, runId: string, token: string): Promise<void> {
    void botId;
    this.#runTokens.set(runId, token);
  }

  async simulateEviction(): Promise<void> {
    if (this.#approvalReconcileTimer !== null) {
      clearTimeout(this.#approvalReconcileTimer);
      this.#approvalReconcileTimer = null;
    }
    if (this.#workWakeRetryTimer !== null) {
      clearTimeout(this.#workWakeRetryTimer);
      this.#workWakeRetryTimer = null;
    }
    await this.pi.dispose();
  }

  clearParkedToolForTests(runId: string, callId: string): void {
    this.#clearParkedTool(runId, callId);
  }

  getBotRecordForTests(botId: string): Promise<BotRecord | null> {
    return this.#hub().getBot(botId);
  }

  // -------------------------------------------------------------------------
  // First-class Work runtime (always enabled)
  // -------------------------------------------------------------------------

  #workRow(workId: string): WorkRow | null {
    return (
      this.ctx.storage.sql
        .exec<WorkRow>("SELECT * FROM bot_work WHERE id = ?", workId)
        .toArray()[0] ?? null
    );
  }

  #workRowByThread(threadSessionId: string): WorkRow | null {
    return (
      this.ctx.storage.sql
        .exec<WorkRow>(
          "SELECT * FROM bot_work WHERE thread_session_id = ? ORDER BY created_at DESC LIMIT 1",
          threadSessionId,
        )
        .toArray()[0] ?? null
    );
  }

  #pendingWorkNotes(originSessionId: string): WorkNoteRow[] {
    return this.ctx.storage.sql
      .exec<WorkNoteRow>(
        `SELECT * FROM bot_work_notes
          WHERE origin_session_id = ? AND delivered_at IS NULL
          ORDER BY created_at ASC`,
        originSessionId,
      )
      .toArray();
  }

  /**
   * Leaves a finished Work's result for its origin chat. Completed and failed
   * Works with when_done='continue' wake the chat; record-only notes wait for
   * the owner's next message. Stopped Works never wake their chat.
   * Returns whether the note asks for a wake.
   */
  #noteFinishedWorkForOrigin(
    work: WorkRow,
    state: "done" | "failed" | "stopped",
    summary: string,
    finishedAt: number,
  ): boolean {
    if (work.reported_at !== null || !work.origin_session_id) return false;
    const needsWake =
      (state === "done" || state === "failed") && work.when_done === "continue" ? 1 : 0;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO bot_work_notes
         (work_id, origin_session_id, title, state, summary, chain_depth, needs_wake, created_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      work.id,
      work.origin_session_id,
      work.title,
      state,
      summary,
      work.chain_depth ?? 0,
      needsWake,
      finishedAt,
    );
    return needsWake === 1;
  }

  #workNotesByIds(workIds: readonly string[]): WorkNoteRow[] {
    if (workIds.length === 0) return [];
    const results: WorkNoteRow[] = [];
    for (const workId of workIds) {
      const row = this.ctx.storage.sql
        .exec<WorkNoteRow>(
          "SELECT * FROM bot_work_notes WHERE work_id = ? AND delivered_at IS NULL",
          workId,
        )
        .toArray()[0];
      if (row) results.push(row);
    }
    return results;
  }

  #markWorkNeedsApproval(workId: string): void {
    const updated = this.ctx.storage.sql.exec(
      "UPDATE bot_work SET state = 'needs_you', needs = 'approval' WHERE id = ? AND state = 'running'",
      workId,
    );
    if (updated.rowsWritten > 0) {
      this.#emitWorkV2(workId);
      // A parked-approval Work releases its active execution slot.
      this.#scheduleWorkDispatch();
    }
  }

  #clearWorkNeedsApprovalIfReady(runId: string): void {
    const run = this.#runRow(runId);
    if (!run?.work_id) return;
    if (this.#hasParkedApproval(runId)) return;
    const updated = this.ctx.storage.sql.exec(
      "UPDATE bot_work SET state = 'running', needs = NULL WHERE id = ? AND state = 'needs_you' AND needs = 'approval'",
      run.work_id,
    );
    if (updated.rowsWritten > 0) {
      this.#emitWorkV2(run.work_id);
    }
  }

  /** The computers this bot may use now, with their agents. Empty when that can not be read. */
  async #routingMachines(bot: BotRecord): Promise<RoutingMachineCapabilities[]> {
    const hub = this.#hub();
    const [allowedMachines, allMachineInfo] =
      bot.computerMode === "none"
        ? [[], []]
        : await Promise.all([
            hub.listMachinesForBot(this.botId).catch(() => []),
            hub.listMachineInfo().catch(() => []),
          ]);
    const infoById = new Map(allMachineInfo.map((info) => [info.id, info]));
    return allowedMachines
      .filter((machine) => machine.state === "active")
      .map((machine) => {
        const info = infoById.get(machine.id);
        return {
          id: machine.id,
          name: machine.name,
          online: info?.online ?? false,
          paused: info?.paused ?? machine.paused,
          capabilities: machine.capabilities,
          agentUsage: info?.agentUsage ?? [],
        };
      });
  }

  async #resolveExecutorForWork(
    bot: BotRecord,
    requestedExecutor: WorkExecutor,
    source: "chat" | "schedule" | "owner",
    options: { targetMachine?: { id: string; name: string } | null } = {},
  ) {
    const targetMachine = options.targetMachine ?? null;
    const routingMachines = await this.#routingMachines(bot);
    const machineNamesById = new Map(routingMachines.map(({ id, name }) => [id, name] as const));
    if (targetMachine && !routingMachines.some((machine) => machine.id === targetMachine.id)) {
      return {
        executor: "needs_you" as const,
        machineId: targetMachine.id,
        machineName: targetMachine.name,
        locked: true,
        why: `Computer '${targetMachine.name}' is not available for this bot now. The Work was not started and nothing was routed to another computer.`,
      };
    }
    const lastUsedRows = this.ctx.storage.sql
      .exec<{ machine_id: string; agent_id: string; last_started_at: number }>(
        `SELECT machine_id, agent_id, MAX(started_at) AS last_started_at
           FROM bot_work_jobs
           GROUP BY machine_id, agent_id`,
      )
      .toArray();
    const lastUsedByMachineAgent = new Map<string, number>();
    for (const entry of lastUsedRows) {
      lastUsedByMachineAgent.set(`${entry.machine_id}:${entry.agent_id}`, entry.last_started_at);
    }
    const candidates = buildLocalAgentCandidatesFromMachines(
      targetMachine
        ? routingMachines.filter((machine) => machine.id === targetMachine.id)
        : routingMachines,
      {
        pinnedMachineId: bot.pinnedMachineId,
        lastUsedByMachineAgent,
        now: this.#now(),
      },
    );
    return resolveWorkExecutor({
      requestedExecutor,
      candidates,
      source,
      machineNamesById,
      ...(targetMachine ? { targetMachine } : {}),
    });
  }

  async #startWorkFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    timeZone: string;
    title: string;
    brief: string;
    executor?: WorkExecutor;
    whenDone?: WorkWhenDone;
    machine?: string;
  }): Promise<MemoryToolOutcome> {
    const hub = this.#hub();
    const bot = await hub.getBot(this.botId);
    if (!bot) {
      return { ok: false, text: "This bot no longer exists." };
    }
    const originRun = this.#runRow(input.runId);
    if (!originRun || originRun.work_id || this.#isWorkSession(input.sessionId)) {
      return { ok: false, text: "Work threads cannot start nested Works." };
    }
    const title = input.title.trim();
    if (title.length === 0 || [...title].length > MAX_WORK_TITLE_CHARS) {
      return { ok: false, text: `title must be 1-${MAX_WORK_TITLE_CHARS} characters.` };
    }
    const brief = input.brief.trim();
    if (brief.length === 0 || [...brief].length > MAX_WORK_BRIEF_CHARS) {
      return { ok: false, text: `brief must be 1-${MAX_WORK_BRIEF_CHARS} characters.` };
    }

    // Idempotent replay by (origin_run_id, origin_call_id).
    const existing = this.ctx.storage.sql
      .exec<WorkRow>(
        "SELECT * FROM bot_work WHERE origin_run_id = ? AND origin_call_id = ?",
        input.runId,
        input.callId,
      )
      .toArray()[0];
    if (existing) {
      return {
        ok: true,
        text: JSON.stringify({
          work_id: existing.id,
          state: existing.state,
          executor: existing.executor,
          executor_locked: existing.executor_locked === 1,
          when_done: existing.when_done,
        }),
      };
    }

    const machineSelector = input.machine?.trim();
    let targetMachine: { id: string; name: string } | null = null;
    if (machineSelector) {
      const [routingMachines, knownMachines] = await Promise.all([
        this.#routingMachines(bot),
        hub.listMachineInfo().catch(() => []),
      ]);
      const resolvedMachine = resolveRequestedMachine({
        selector: machineSelector,
        allowed: routingMachines,
        known: knownMachines,
        computerMode: bot.computerMode,
      });
      if (!resolvedMachine.ok) {
        return { ok: false, text: resolvedMachine.error };
      }
      targetMachine = resolvedMachine.machine;
    }

    const queuedCount =
      this.ctx.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM bot_work WHERE state = 'queued'")
        .toArray()[0]?.count ?? 0;
    if (queuedCount >= MAX_QUEUED_WORKS) {
      return {
        ok: false,
        text: `Too many Works are already queued (limit ${MAX_QUEUED_WORKS}). Wait for one to finish or stop one first.`,
      };
    }

    const requestedExecutor: WorkExecutor = input.executor ?? "auto";
    const whenDone: WorkWhenDone = input.whenDone ?? "continue";

    const resolvedExecutor = await this.#resolveExecutorForWork(
      bot,
      requestedExecutor,
      originRun.origin === "routine" ? "schedule" : "chat",
      targetMachine ? { targetMachine } : {},
    );
    if (resolvedExecutor.executor === "needs_you") {
      return {
        ok: false,
        text: JSON.stringify({
          executor: "needs_you",
          requested_executor: requestedExecutor,
          executor_locked: true,
          why: resolvedExecutor.why,
        }),
      };
    }

    const executor: WorkExecutor = resolvedExecutor.executor;
    const executorLocked = resolvedExecutor.locked ? 1 : 0;
    const targetMachineId = resolvedExecutor.machineId;
    const originMessage = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM bot_messages WHERE run_id = ? AND role = 'user' LIMIT 1",
        input.runId,
      )
      .toArray()[0];

    const workId = `work_${crypto.randomUUID().replace(/-/g, "")}`;
    const threadSession = await hub.createSession({
      botId: this.botId,
      title,
      kind: "work",
    });

    const hasRoutineProvenance =
      originRun.origin === "routine" &&
      Boolean(originRun.routine_id) &&
      Boolean(originRun.routine_occurrence_key);
    // Composite occurrence_key lets one routine occurrence dispatch multiple Works
    // while bot_work.occurrence_key UNIQUE + (origin_run_id, origin_call_id) keep
    // each dispatch idempotent.
    const routineId = hasRoutineProvenance ? originRun.routine_id : null;
    const occurrenceKey = hasRoutineProvenance
      ? `${originRun.routine_occurrence_key}:${input.callId}`
      : null;
    const routineScheduledFor = hasRoutineProvenance ? originRun.routine_scheduled_for : null;
    const routineTimezone = hasRoutineProvenance ? originRun.timezone : null;

    let created: WorkRow | null = null;
    let duplicate: WorkRow | null = null;
    let workEvent: ApiEvent | null = null;
    const createdAt = this.#now();

    this.ctx.storage.transactionSync(() => {
      const raced = this.ctx.storage.sql
        .exec<WorkRow>(
          "SELECT * FROM bot_work WHERE origin_run_id = ? AND origin_call_id = ?",
          input.runId,
          input.callId,
        )
        .toArray()[0];
      if (raced) {
        duplicate = raced;
        return;
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO bot_work (
           id, title, brief, source, origin_session_id, origin_run_id, origin_call_id,
           origin_message_id, routine_id, occurrence_key, thread_session_id, state, needs,
           when_done, executor, executor_locked, target_machine_id, target_machine_pinned,
           tool_rounds, chain_depth, created_at, routine_scheduled_for, routine_timezone
         ) VALUES (?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        workId,
        title,
        brief,
        input.sessionId,
        input.runId,
        input.callId,
        originMessage?.id ?? null,
        routineId,
        occurrenceKey,
        threadSession.id,
        whenDone,
        executor,
        executorLocked,
        targetMachineId,
        targetMachine ? 1 : 0,
        originRun.chain_depth ?? 0,
        createdAt,
        routineScheduledFor,
        routineTimezone,
      );
      this.#workSessionIds.add(threadSession.id);
      created = this.#workRow(workId);
      workEvent = this.#insertWorkV2Event(workId);
    });

    if (duplicate) {
      await hub.deleteSession(threadSession.id).catch(() => undefined);
      const dup = duplicate as WorkRow;
      return {
        ok: true,
        text: JSON.stringify({
          work_id: dup.id,
          state: dup.state,
          executor: dup.executor,
          executor_locked: dup.executor_locked === 1,
          ...(dup.target_machine_id ? { machine_id: dup.target_machine_id } : {}),
          when_done: dup.when_done,
        }),
      };
    }

    if (workEvent) this.#publishEvent(workEvent);
    // Start queued Works asynchronously AFTER commit (never takes origin session lock).
    this.#scheduleWorkDispatch();
    const row = created!;
    return {
      ok: true,
      text: JSON.stringify({
        work_id: row.id,
        state: row.state,
        executor: row.executor,
        executor_locked: row.executor_locked === 1,
        ...(row.target_machine_id ? { machine_id: row.target_machine_id } : {}),
        ...(row.target_machine_pinned === 1 ? { machine_pinned: true } : {}),
        ...(resolvedExecutor.machineName ? { machine_name: resolvedExecutor.machineName } : {}),
        why: resolvedExecutor.why,
        when_done: row.when_done,
      }),
    };
  }

  async #readWorkFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    workId?: string;
  }): Promise<MemoryToolOutcome> {
    const bot = await this.#hub().getBot(this.botId);
    if (!bot) {
      return { ok: false, text: "This bot no longer exists." };
    }
    const workId = input.workId?.trim();
    if (workId) {
      const row = this.#workRow(workId);
      if (!row) {
        return { ok: false, text: `Work '${workId}' was not found for this bot.` };
      }
      const work = rowToApiWorkV2(this.botId, row);
      const machineName = work.targetMachineId
        ? ((await this.#hub().getMachineInfo(work.targetMachineId).catch(() => null))?.name ??
          null)
        : null;
      return {
        ok: true,
        text: JSON.stringify({
          work_id: work.id,
          title: work.title,
          state: work.state,
          needs: work.needs,
          executor: work.executor,
          executor_locked: work.executorLocked,
          when_done: work.whenDone,
          ...(work.targetMachineId ? { machine_id: work.targetMachineId } : {}),
          ...(machineName ? { machine_name: machineName } : {}),
          ...(row.target_machine_pinned === 1 ? { machine_pinned: true } : {}),
          origin_session_id: work.originSessionId,
          result_summary: work.resultSummary,
          tool_rounds: work.toolRounds,
          created_at: work.createdAt,
          started_at: work.startedAt,
          finished_at: work.finishedAt,
        }),
      };
    }
    const rows = this.ctx.storage.sql
      .exec<WorkRow>(
        `SELECT * FROM bot_work
          ORDER BY
            CASE WHEN state IN ('running', 'needs_you', 'paused', 'queued') THEN 0 ELSE 1 END ASC,
            COALESCE(finished_at, started_at, created_at) DESC,
            id DESC
          LIMIT 20`,
      )
      .toArray();
    const machineNamesById = new Map(
      (await this.#hub().listMachineInfo().catch(() => [])).map((machine) => [
        machine.id,
        machine.name,
      ] as const),
    );
    return {
      ok: true,
      text: JSON.stringify({
        works: rows.map((row) => {
          const work = rowToApiWorkV2(this.botId, row);
          const machineName = work.targetMachineId
            ? (machineNamesById.get(work.targetMachineId) ?? null)
            : null;
          return {
            work_id: work.id,
            title: work.title,
            state: work.state,
            needs: work.needs,
            executor: work.executor,
            when_done: work.whenDone,
            ...(work.targetMachineId ? { machine_id: work.targetMachineId } : {}),
            ...(machineName ? { machine_name: machineName } : {}),
            ...(row.target_machine_pinned === 1 ? { machine_pinned: true } : {}),
            origin_session_id: work.originSessionId,
            result_summary: work.resultSummary,
            created_at: work.createdAt,
            started_at: work.startedAt,
            finished_at: work.finishedAt,
          };
        }),
      }),
    };
  }

  #workMessageRow(messageId: string): WorkMessageRow | null {
    return (
      this.ctx.storage.sql
        .exec<WorkMessageRow>("SELECT * FROM bot_work_messages WHERE id = ?", messageId)
        .toArray()[0] ?? null
    );
  }

  #waitingWorkMessages(workId: string, options: { unsubmittedOnly?: boolean } = {}): WorkMessageRow[] {
    const query = options.unsubmittedOnly
      ? `SELECT * FROM bot_work_messages
          WHERE work_id = ? AND status = 'waiting' AND submitted_run_id IS NULL
          ORDER BY created_at ASC, id ASC`
      : `SELECT * FROM bot_work_messages
          WHERE work_id = ? AND status = 'waiting'
          ORDER BY created_at ASC, id ASC`;
    return this.ctx.storage.sql.exec<WorkMessageRow>(query, workId).toArray();
  }

  #markWorkMessageDelivered(messageId: string): void {
    this.ctx.storage.sql.exec(
      `UPDATE bot_work_messages
          SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?)
        WHERE id = ? AND status = 'waiting'`,
      this.#now(),
      messageId,
    );
  }

  #markSettledWorkMessagesDelivered(
    workId: string,
    runId: string,
    pendingOperationIds: ReadonlySet<string>,
  ): void {
    const submitted = this.ctx.storage.sql
      .exec<WorkMessageRow>(
        `SELECT * FROM bot_work_messages
          WHERE work_id = ? AND status = 'waiting' AND submitted_run_id = ?`,
        workId,
        runId,
      )
      .toArray();
    const now = this.#now();
    for (const msg of submitted) {
      if (pendingOperationIds.has(msg.id)) continue;
      this.ctx.storage.sql.exec(
        `UPDATE bot_work_messages
            SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?)
          WHERE id = ? AND status = 'waiting'`,
        now,
        msg.id,
      );
    }
  }

  /**
   * On a failed Work run, Pi's default `afterFailedRun: "keep"` leaves queued
   * steers in `pi.inbox`. Withdraw those queued Pi entries so reopening later
   * never double-delivers, while keeping `bot_work_messages` rows as `waiting`
   * so explicit reopen delivers them cleanly.
   */
  async #releaseQueuedSteersOnFailure(
    workId: string,
    runId: string,
    piSession: PiSession,
  ): Promise<void> {
    const pending = await this.pi.pending({ session: piSession.id }).catch(() => []);
    for (const op of pending) {
      if (op.status !== "queued") continue;
      await this.pi
        .abort({ session: piSession.id, operationId: op.operationId })
        .catch(() => undefined);
    }
    this.ctx.storage.sql.exec(
      `UPDATE bot_work_messages
          SET submitted_run_id = NULL
        WHERE work_id = ? AND status = 'waiting' AND submitted_run_id = ?`,
      workId,
      runId,
    );
  }

  async #describeWaitingBehind(runId: string, workId: string): Promise<string | undefined> {
    const asyncJob = this.ctx.storage.sql
      .exec<AsyncJobRow>(
        "SELECT * FROM bot_async_jobs WHERE run_id = ? ORDER BY created_at ASC LIMIT 1",
        runId,
      )
      .toArray()[0];
    if (asyncJob) {
      const toolRow = this.ctx.storage.sql
        .exec<{ machine_name: string | null }>(
          `SELECT machine_name FROM bot_tool_calls
            WHERE run_id = ? AND tool_name = ? AND status = 'started'
            ORDER BY id DESC LIMIT 1`,
          runId,
          asyncJob.tool_name,
        )
        .toArray()[0];
      const run = this.#runRow(runId);
      let machineName = toolRow?.machine_name ?? run?.active_machine_name ?? null;
      if (!machineName && asyncJob.machine_id) {
        machineName =
          (await this.#hub().getMachineInfo(asyncJob.machine_id).catch(() => null))?.name ?? null;
      }
      return formatWorkWaitingBehind({
        toolName: asyncJob.tool_name,
        machineName,
        elapsedMs: this.#now() - asyncJob.created_at,
      });
    }
    const workJob = this.ctx.storage.sql
      .exec<WorkJobRow>(
        `SELECT * FROM bot_work_jobs
          WHERE work_id = ? AND state = 'running'
          ORDER BY started_at ASC LIMIT 1`,
        workId,
      )
      .toArray()[0];
    if (workJob) {
      const machineName =
        (await this.#hub().getMachineInfo(workJob.machine_id).catch(() => null))?.name ?? null;
      return formatWorkWaitingBehind({
        toolName: `agent_${workJob.agent_id}`,
        machineName,
        elapsedMs: this.#now() - workJob.started_at,
      });
    }
    return undefined;
  }

  async #sendToWorkFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    workId: string;
    message: string;
    when: WorkMessageMode;
  }): Promise<MemoryToolOutcome> {
    const bot = await this.#hub().getBot(this.botId);
    if (!bot) {
      return { ok: false, text: "This bot no longer exists." };
    }
    const originRun = this.#runRow(input.runId);
    if (!originRun || originRun.work_id || this.#isWorkSession(input.sessionId)) {
      return { ok: false, text: "Tool 'send_to_work' is not available inside a Work thread." };
    }
    const ownerMessage = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM bot_messages WHERE run_id = ? AND role = 'user' LIMIT 1",
        input.runId,
      )
      .toArray()[0];
    const messageId = `wmsg_${input.runId}_${input.callId}`.replace(/\0/g, "");
    const result = await this.#sendToWork(
      input.workId.trim(),
      input.message,
      input.when,
      "bot",
      {
        messageId,
        ownerMessageId: ownerMessage?.id ?? null,
      },
    );
    if (!result.ok) {
      return { ok: false, text: result.error ?? "Could not send guidance to Work." };
    }
    return {
      ok: true,
      text: JSON.stringify({
        work_id: result.workId,
        message_id: result.messageId,
        status: result.status,
        ...(result.waitingBehind ? { waiting_behind: result.waitingBehind } : {}),
        ...(result.note ? { note: result.note } : {}),
        ...(result.deduplicated ? { deduplicated: true } : {}),
      }),
    };
  }

  async #askOwnerFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    workId: string;
    question: string;
  }): Promise<MemoryToolOutcome> {
    const run = this.#runRow(input.runId);
    if (!run || !run.work_id || run.work_id !== input.workId) {
      return { ok: false, text: "Tool 'ask_owner' is only available inside a Work thread." };
    }
    const question = input.question.trim();
    if (question.length === 0 || [...question].length > MAX_WORK_QUESTION_CHARS) {
      return {
        ok: false,
        text: `question must be 1-${MAX_WORK_QUESTION_CHARS} characters.`,
      };
    }
    this.ctx.storage.sql.exec(
      "UPDATE bot_runs SET pending_question = ?, updated_at = ? WHERE id = ?",
      question,
      this.#now(),
      run.id,
    );
    return {
      ok: true,
      text: JSON.stringify({
        status: "waiting_for_owner",
        question,
        instruction:
          "Question recorded. Stop calling tools now and reply briefly with your question to end this turn while waiting for the owner.",
      }),
    };
  }

  async #sendToWork(
    workId: string,
    rawText: string,
    mode: WorkMessageMode = "next_step",
    author: WorkMessageAuthor = "owner",
    options: {
      messageId?: string;
      ownerMessageId?: string | null;
    } = {},
  ): Promise<ApiSendToWorkResult> {
    const bot = await this.#hub().getBot(this.botId);
    if (!bot) {
      return { ok: false, error: "This bot no longer exists." };
    }
    const text = rawText.trim();
    if (text.length === 0 || [...text].length > MAX_MESSAGE_CHARS) {
      return {
        ok: false,
        error: `message must be 1-${MAX_MESSAGE_CHARS} characters.`,
      };
    }
    if (mode !== "next_step" && mode !== "now") {
      return { ok: false, error: `Invalid mode '${String(mode)}'. Use 'next_step' or 'now'.` };
    }
    if (author !== "owner" && author !== "bot") {
      return { ok: false, error: `Invalid author '${String(author)}'.` };
    }
    const initialRow = this.#workRow(workId);
    if (!initialRow) {
      return { ok: false, error: `Work '${workId}' was not found for this bot.` };
    }

    return this.#withSessionLock(initialRow.thread_session_id, async () => {
      const work = this.#workRow(workId);
      if (!work) {
        return { ok: false, error: `Work '${workId}' was not found for this bot.` };
      }

      const messageId =
        options.messageId?.trim().replace(/\0/g, "") ||
        `wmsg_${crypto.randomUUID().replace(/-/g, "")}`;
      let msgRow = this.#workMessageRow(messageId);
      let isRetry = false;
      if (msgRow) {
        if (msgRow.work_id !== work.id) {
          return { ok: false, error: "Message id belongs to a different Work." };
        }
        isRetry = true;
        if (msgRow.status === "delivered") {
          const fallbackStatus: WorkSendStatus =
            msgRow.mode === "now" ? "restarted" : "will_be_read_next";
          return {
            ok: true,
            workId: work.id,
            messageId: msgRow.id,
            status: fallbackStatus,
            deduplicated: true,
            work: rowToApiWorkV2(this.botId, work),
            message: rowToApiWorkMessage(msgRow),
          };
        }
      } else {
        const createdAt = this.#now();
        this.ctx.storage.sql.exec(
          `INSERT INTO bot_work_messages
             (id, work_id, author, text, owner_message_id, mode, status, submitted_run_id, created_at, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, 'waiting', NULL, ?, NULL)`,
          messageId,
          work.id,
          author,
          text,
          options.ownerMessageId ?? null,
          mode,
          createdAt,
        );
        msgRow = this.#workMessageRow(messageId)!;
      }

      const activeRun = work.current_run_id
        ? this.#runRow(work.current_run_id)
        : this.#activeRunRowForSession(work.thread_session_id);
      const formattedSteer = formatWorkGuidance({
        author: msgRow.author as WorkMessageAuthor,
        text: msgRow.text,
        mode: msgRow.mode as WorkMessageMode,
      });

      const reopenIntoQueued = (status: "reopened" | "restarted" | "queued", note?: string) => {
        let event: ApiEvent | null = null;
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            `UPDATE bot_work
                SET state = 'queued', needs = NULL, current_run_id = NULL,
                    finished_at = NULL, reported_at = NULL
              WHERE id = ?`,
            work.id,
          );
          this.ctx.storage.sql.exec("DELETE FROM bot_work_notes WHERE work_id = ?", work.id);
          event = this.#insertWorkV2Event(work.id);
        });
        if (event) this.#publishEvent(event);
        this.#scheduleWorkDispatch();
        const updatedWork = this.#workRow(work.id)!;
        const updatedMsg = this.#workMessageRow(msgRow!.id)!;
        return {
          ok: true,
          workId: updatedWork.id,
          messageId: updatedMsg.id,
          status,
          ...(note ? { note } : {}),
          ...(isRetry ? { deduplicated: true } : {}),
          work: rowToApiWorkV2(this.botId, updatedWork),
          message: rowToApiWorkMessage(updatedMsg),
        } satisfies ApiSendToWorkResult;
      };

      // 1. Paused: NEVER unpause (even in `now` mode). Keep saved as `waiting` until Resume.
      if (work.state === "paused") {
        return {
          ok: true,
          workId: work.id,
          messageId: msgRow.id,
          status: "queued",
          note: "Work is paused; guidance was saved and will be read on Resume.",
          ...(isRetry ? { deduplicated: true } : {}),
          work: rowToApiWorkV2(this.botId, work),
          message: rowToApiWorkMessage(msgRow),
        };
      }

      // 2. Queued: saved in bot_work_messages; #startWorkRun will include it with the brief.
      if (work.state === "queued") {
        this.#scheduleWorkDispatch();
        return {
          ok: true,
          workId: work.id,
          messageId: msgRow.id,
          status: "queued",
          ...(isRetry ? { deduplicated: true } : {}),
          work: rowToApiWorkV2(this.botId, work),
          message: rowToApiWorkMessage(msgRow),
        };
      }

      // 3. Waiting on secret: store guidance, NEVER pretend the secret was provided.
      if (work.state === "needs_you" && work.needs === "secret") {
        return {
          ok: true,
          workId: work.id,
          messageId: msgRow.id,
          status: "queued",
          waitingBehind: "Pending secret request",
          note: "Guidance saved; still waiting for the owner to provide the requested secret.",
          ...(isRetry ? { deduplicated: true } : {}),
          work: rowToApiWorkV2(this.botId, work),
          message: rowToApiWorkMessage(msgRow),
        };
      }

      // 4. Waiting on question (ask_owner): answering clears needs_you and requeues the Work.
      if (work.state === "needs_you" && work.needs === "question") {
        return reopenIntoQueued("queued");
      }

      // 5. Finished (done / failed / stopped): reopen the SAME Work in the same thread.
      if (work.state === "done" || work.state === "failed" || work.state === "stopped") {
        return reopenIntoQueued("reopened");
      }

      // 6. Running OR needs_you (approval):
      const isWaitingApproval = work.state === "needs_you" && work.needs === "approval";

      if (mode === "now") {
        if (isRetry && !activeRun) {
          return reopenIntoQueued("restarted");
        }
        const waitingBehind = activeRun
          ? await this.#describeWaitingBehind(activeRun.id, work.id)
          : undefined;
        this.#restartingWorks.add(work.id);
        try {
          await this.#stopAndWaitForSession(
            work.thread_session_id,
            author === "owner" ? "user" : "unexpected",
          );
        } finally {
          this.#restartingWorks.delete(work.id);
        }
        const afterStop = this.#workRow(work.id);
        if (!afterStop) {
          return { ok: false, error: `Work '${workId}' was deleted while restarting.` };
        }
        const note = isWaitingApproval
          ? "Cancelled pending approval and restarted; any new gated action will require a new approval."
          : waitingBehind
            ? `Cancelled ${waitingBehind} and restarted; partial edits may remain.`
            : undefined;
        return reopenIntoQueued("restarted", note);
      }

      // mode === "next_step" while running or waiting on approval:
      // Submit directly to Pi with whenBusy: "steer", whenIdle: "reject", operationId: msg.id.
      const piSession = this.#piSession(work.thread_session_id);
      if (piSession && activeRun && isActiveRunStatus(activeRun.status)) {
        const waitingBehind = isWaitingApproval
          ? "Pending owner approval"
          : await this.#describeWaitingBehind(activeRun.id, work.id);
        try {
          const receipt = await piSession.submit(formattedSteer, {
            operationId: msgRow.id,
            whenBusy: "steer",
            whenIdle: "reject",
          });
          this.ctx.storage.sql.exec(
            "UPDATE bot_work_messages SET submitted_run_id = ? WHERE id = ? AND status = 'waiting'",
            activeRun.id,
            msgRow.id,
          );
          const updatedMsg = this.#workMessageRow(msgRow.id)!;
          return {
            ok: true,
            workId: work.id,
            messageId: updatedMsg.id,
            status: "will_be_read_next",
            ...(waitingBehind ? { waitingBehind } : {}),
            ...(!receipt.accepted || isRetry ? { deduplicated: true } : {}),
            work: rowToApiWorkV2(this.botId, work),
            message: rowToApiWorkMessage(updatedMsg),
          };
        } catch (error) {
          const isIdle =
            error instanceof ConversationIdle ||
            (error instanceof Error && error.name === "ConversationIdle");
          if (!isIdle) {
            return {
              ok: false,
              error: error instanceof Error ? error.message : "Could not steer running Work.",
            };
          }
          // Run just ended in Pi before steer landed: wait for its finalize loop,
          // then respect paused/secret or reopen cleanly on the same Work!
          const sessionLoop = this.#sessionLoops.get(work.thread_session_id);
          if (sessionLoop) {
            await sessionLoop.catch(() => undefined);
          }
          const settledWork = this.#workRow(work.id);
          if (!settledWork) {
            return { ok: false, error: `Work '${workId}' was not found for this bot.` };
          }
          if (settledWork.state === "paused") {
            return {
              ok: true,
              workId: settledWork.id,
              messageId: msgRow.id,
              status: "queued",
              note: "Work is paused; guidance was saved and will be read on Resume.",
              work: rowToApiWorkV2(this.botId, settledWork),
              message: rowToApiWorkMessage(this.#workMessageRow(msgRow.id)!),
            };
          }
          if (settledWork.state === "needs_you" && settledWork.needs === "secret") {
            return {
              ok: true,
              workId: settledWork.id,
              messageId: msgRow.id,
              status: "queued",
              waitingBehind: "Pending secret request",
              note: "Guidance saved; still waiting for the owner to provide the requested secret.",
              work: rowToApiWorkV2(this.botId, settledWork),
              message: rowToApiWorkMessage(this.#workMessageRow(msgRow.id)!),
            };
          }
          return reopenIntoQueued("reopened");
        }
      }

      // No live Pi session/run despite running state: wait for any lingering loop and reopen.
      const sessionLoop = this.#sessionLoops.get(work.thread_session_id);
      if (sessionLoop) {
        await sessionLoop.catch(() => undefined);
      }
      return reopenIntoQueued("reopened");
    });
  }

  async #controlWorkFromTool(input: {
    callId: string;
    runId: string;
    sessionId: string;
    workId: string;
    action: WorkControlAction;
  }): Promise<MemoryToolOutcome> {
    const bot = await this.#hub().getBot(this.botId);
    if (!bot) {
      return { ok: false, text: "This bot no longer exists." };
    }
    const result = await this.#controlWork(input.workId.trim(), input.action);
    if (!result.ok) {
      return { ok: false, text: result.error ?? "Could not control Work." };
    }
    return {
      ok: true,
      text: JSON.stringify({
        work_id: result.work!.id,
        state: result.work!.state,
        needs: result.work!.needs,
      }),
    };
  }

  async #controlWork(
    workId: string,
    action: WorkControlAction,
    cause: RunStopCause = "unexpected",
  ): Promise<{ ok: boolean; work?: ApiWorkV2; error?: string }> {
    const row = this.#workRow(workId);
    if (!row) {
      return { ok: false, error: `Work '${workId}' was not found for this bot.` };
    }

    if (action === "pause") {
      if (row.state === "paused") {
        return { ok: true, work: rowToApiWorkV2(this.botId, row) };
      }
      if (row.state === "queued") {
        this.ctx.storage.sql.exec(
          "UPDATE bot_work SET state = 'paused' WHERE id = ? AND state = 'queued'",
          workId,
        );
        this.#emitWorkV2(workId);
        return { ok: true, work: rowToApiWorkV2(this.botId, this.#workRow(workId)!) };
      }
      if (row.state === "running" && row.current_run_id) {
        const activeRun = this.#runRow(row.current_run_id);
        if (activeRun && activeRun.status === "running") {
          const now = this.#now();
          this.ctx.storage.transactionSync(() => {
            this.ctx.storage.sql.exec(
              `UPDATE bot_runs SET status = 'paused', paused = 1, updated_at = ?,
                 active_ms = CASE WHEN clock_started_at IS NULL THEN active_ms
                   ELSE active_ms + MAX(0, ? - clock_started_at) END,
                 clock_started_at = NULL
               WHERE id = ? AND status = 'running'`,
              now,
              now,
              activeRun.id,
            );
            this.ctx.storage.sql.exec(
              "UPDATE bot_work SET state = 'paused' WHERE id = ? AND state = 'running'",
              workId,
            );
          });
          await this.#signalScreenWaitersForRun(activeRun.id, { kind: "reacquire" }).catch(
            () => undefined,
          );
          await this.#broker
            .releaseScreenForRun(activeRun.id, activeRun.session_id, false)
            .catch(() => undefined);
          await this.#broker.setUsageState(activeRun.id, "paused").catch(() => undefined);
          this.#emitWorkV2(workId);
          // Paused Work releases its active execution slot.
          this.#scheduleWorkDispatch();
          return { ok: true, work: rowToApiWorkV2(this.botId, this.#workRow(workId)!) };
        }
      }
      return {
        ok: false,
        error: `Work '${workId}' cannot be paused from state '${row.state}'.`,
      };
    }

    if (action === "resume") {
      if (row.state === "running" && workRunIsGone(this.ctx.storage.sql, this.#now(), workId)) {
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            "UPDATE bot_work SET state = 'queued', current_run_id = NULL WHERE id = ?",
            workId,
          );
          // The lost run never read these.
          this.ctx.storage.sql.exec(
            "UPDATE bot_work_messages SET submitted_run_id = NULL WHERE work_id = ? AND status = 'waiting'",
            workId,
          );
        });
        this.#emitWorkV2(workId);
        this.#scheduleWorkDispatch();
        return { ok: true, work: rowToApiWorkV2(this.botId, this.#workRow(workId)!) };
      }
      if (row.state !== "paused") {
        return {
          ok: false,
          error: `Work '${workId}' is not paused (current state: '${row.state}').`,
        };
      }
      if (this.#pausedRunOfWork(row)) {
        // With no free place it waits in the queue, and its run stays paused.
        if (this.#canAdmitWorkRun()) {
          await this.#resumePausedWorkRun(row);
          return { ok: true, work: rowToApiWorkV2(this.botId, this.#workRow(workId)!) };
        }
      }
      this.ctx.storage.sql.exec(
        "UPDATE bot_work SET state = 'queued' WHERE id = ? AND state = 'paused'",
        workId,
      );
      this.#emitWorkV2(workId);
      this.#scheduleWorkDispatch();
      return { ok: true, work: rowToApiWorkV2(this.botId, this.#workRow(workId)!) };
    }

    // action === "stop"
    if (row.state === "done" || row.state === "failed" || row.state === "stopped") {
      return { ok: true, work: rowToApiWorkV2(this.botId, row) };
    }
    const activeRun = row.current_run_id
      ? this.#runRow(row.current_run_id)
      : this.#activeRunRowForSession(row.thread_session_id);
    if (activeRun && isActiveRunStatus(activeRun.status)) {
      await this.#abortRun(activeRun, cause);
      return { ok: true, work: rowToApiWorkV2(this.botId, this.#workRow(workId)!) };
    }
    const finishedAt = this.#now();
    const summary = cause === "user" ? "Interrupted by the owner." : "Stopped before an answer.";
    let event: ApiEvent | null = null;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE bot_work
            SET state = 'stopped', needs = NULL, current_run_id = NULL,
                result_summary = COALESCE(result_summary, ?),
                finished_at = ?, reported_at = COALESCE(reported_at, ?)
          WHERE id = ? AND state NOT IN ('done', 'failed', 'stopped')`,
        summary,
        finishedAt,
        finishedAt,
        workId,
      );
      this.ctx.storage.sql.exec(
        "UPDATE bot_work_messages SET status = 'withdrawn', submitted_run_id = NULL WHERE work_id = ? AND status = 'waiting'",
        workId,
      );
      event = this.#insertWorkV2Event(workId);
    });
    if (event) this.#publishEvent(event);
    if (row.source === "schedule" && row.routine_id && row.occurrence_key) {
      const routine = await this.#hub()
        .recordRoutineOutcome({
          occurrenceKey: row.occurrence_key,
          routineId: row.routine_id,
          status: "failed",
          reason: summary,
        })
        .catch(() => null);
      if (routine) this.#emitRoutineChangedEvent("updated", routine);
    }
    this.#scheduleWorkDispatch();
    return { ok: true, work: rowToApiWorkV2(this.botId, this.#workRow(workId)!) };
  }

  /** The run a Work was paused in, when it can go on. */
  #pausedRunOfWork(row: WorkRow): RunRow | null {
    const run = row.current_run_id ? this.#runRow(row.current_run_id) : null;
    return run?.status === "paused" ? run : null;
  }

  /** Lets a paused run go on where it was. The caller checked for a free place. */
  async #resumePausedWorkRun(row: WorkRow): Promise<void> {
    const workId = row.id;
    const activeRun = this.#pausedRunOfWork(row);
    if (!activeRun) return;
    const now = this.#now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE bot_runs SET status = 'running', paused = 0, updated_at = ?,
           clock_started_at = COALESCE(clock_started_at, ?)
         WHERE id = ? AND status = 'paused'`,
        now,
        now,
        activeRun.id,
      );
      this.ctx.storage.sql.exec(
        "UPDATE bot_work SET state = 'running' WHERE id = ? AND state IN ('paused', 'queued')",
        workId,
      );
    });
    this.#setKv("pause_next_tool", "0");
    await this.#broker.setUsageState(activeRun.id, "working").catch(() => undefined);
    // Deliver any guidance queued while the Work was paused before unparking.
    const piSession = this.#piSession(row.thread_session_id);
    if (piSession) {
      const waitingMsgs = this.#waitingWorkMessages(workId, { unsubmittedOnly: true });
      for (const msg of waitingMsgs) {
        try {
          await piSession.submit(
            formatWorkGuidance({
              author: msg.author as WorkMessageAuthor,
              text: msg.text,
              mode: msg.mode as WorkMessageMode,
            }),
            {
              operationId: msg.id,
              whenBusy: "steer",
              whenIdle: "reject",
            },
          );
          this.ctx.storage.sql.exec(
            "UPDATE bot_work_messages SET submitted_run_id = ? WHERE id = ? AND status = 'waiting'",
            activeRun.id,
            msg.id,
          );
        } catch {
          // If Pi is already idle, the message stays waiting for the next run.
        }
      }
    }
    await this.#signalParked(activeRun.id);
    this.#emitWorkV2(workId);
  }

  #scheduleWorkDispatch(): void {
    if (this.#workDispatching) {
      this.#workDispatchAgain = true;
      return;
    }
    this.ctx.waitUntil(this.#dispatchQueuedWorks().catch(() => undefined));
  }

  async #dispatchQueuedWorks(): Promise<void> {
    if (this.#workDispatching) {
      this.#workDispatchAgain = true;
      return;
    }
    this.#workDispatching = true;
    try {
      await this.#gate;
      do {
        this.#workDispatchAgain = false;
        const bot = await this.#hub().getBot(this.botId).catch(() => null);
        if (!bot) break;
        const queued = this.ctx.storage.sql
          .exec<WorkRow>(
            "SELECT * FROM bot_work WHERE state = 'queued' ORDER BY created_at ASC, id ASC",
          )
          .toArray();
        for (const next of queued) {
          if (!this.#canAdmitWorkRun()) break;
          const waiting = this.#workRow(next.id);
          if (waiting?.state === "queued" && this.#pausedRunOfWork(waiting)) {
            await this.#resumePausedWorkRun(waiting);
            continue;
          }
          if (this.#activeRunRowForSession(next.thread_session_id)) continue;
          const outcome = await this.#startWorkRun(next);
          if (outcome.status === "busy" && !this.#canAdmitWorkRun()) break;
        }
      } while (this.#workDispatchAgain);
    } finally {
      this.#workDispatching = false;
    }
  }

  async #startWorkRun(
    work: WorkRow,
  ): Promise<
    | { status: "started"; runId: string }
    | { status: "busy" }
    | { status: "failed"; reason: string }
    | { status: "skip" }
  > {
    return this.#withSessionLock(work.thread_session_id, () =>
      this.#startWorkRunLocked(work),
    );
  }

  async #startWorkRunLocked(
    work: WorkRow,
  ): Promise<
    | { status: "started"; runId: string }
    | { status: "busy" }
    | { status: "failed"; reason: string }
    | { status: "skip" }
  > {
    const fresh = this.#workRow(work.id);
    if (!fresh || fresh.state !== "queued") return { status: "skip" };
    if (!this.#canAdmitWorkRun()) return { status: "busy" };
    if (this.#activeRunRowForSession(fresh.thread_session_id)) return { status: "busy" };

    const pendingSecrets = this.#pendingSecretNotes(fresh.thread_session_id);
    const waitingMessages = this.#waitingWorkMessages(fresh.id, { unsubmittedOnly: true });
    const isSecretResume = fresh.started_at !== null && pendingSecrets.length > 0;
    const isFollowUpRun = fresh.started_at !== null && !isSecretResume && waitingMessages.length > 0;
    const originRun = fresh.origin_run_id ? this.#runRow(fresh.origin_run_id) : null;
    const timeZone = fresh.routine_timezone ?? originRun?.timezone ?? "UTC";

    let text: string;
    let workOwnerWords: string[] = [];
    for (const msg of waitingMessages) {
      if (msg.author === "owner") {
        workOwnerWords.push(msg.text);
      }
    }
    if (isSecretResume) {
      const parts = pendingSecrets.map((note) => note.note);
      if (waitingMessages.length > 0) {
        parts.push(
          formatWorkFollowUpPrompt({
            title: fresh.title,
            brief: fresh.brief,
            messages: waitingMessages,
            includeBrief: waitingMessages.some((m) => m.mode === "now"),
          }),
        );
      }
      text = parts.join("\n\n");
    } else if (isFollowUpRun) {
      const hasNowRestart = waitingMessages.some((m) => m.mode === "now");
      text = formatWorkFollowUpPrompt({
        title: fresh.title,
        brief: fresh.brief,
        messages: waitingMessages,
        includeBrief: hasNowRestart,
        interruptedNote: hasNowRestart
          ? "The previous step was interrupted by new guidance. If a local agent or command was running, partial file edits may remain on disk — inspect the workspace before continuing."
          : null,
      });
    } else {
      const ownerMessage = fresh.origin_message_id
        ? this.ctx.storage.sql
            .exec<{
              text: string;
              source: string | null;
              via: string | null;
              own: string | null;
              origin: string | null;
              workId: string | null;
            }>(
              `SELECT m.text, m.source_kind AS source, m.via, m.own_words_json AS own,
                      r.origin, r.work_id AS workId
               FROM bot_messages m LEFT JOIN bot_runs r ON r.id = m.run_id
               WHERE m.id = ? LIMIT 1`,
              fresh.origin_message_id,
            )
            .toArray()[0]
        : undefined;
      const initialOwnerWords = ownerMessage ? ownerWords(ownerMessage) : [];
      workOwnerWords.push(...initialOwnerWords);
      const ownerExactText = initialOwnerWords.join("\n").trim() || null;
      const targetMachineName = fresh.target_machine_id
        ? ((await this.#hub().getMachineInfo(fresh.target_machine_id).catch(() => null))?.name ??
          null)
        : null;
      text = formatWorkInitialPrompt({
        title: fresh.title,
        brief: fresh.brief,
        ownerMessageText: ownerExactText,
        guidance: waitingMessages,
        executor: fresh.executor as WorkExecutor,
        executorLocked: fresh.executor_locked === 1,
        targetMachineName,
      });
      if (fresh.started_at !== null) {
        text += "\n\n[App note: This Work already started once and stopped before it finished. Check what is already done before you continue.]";
      }
    }

    if (fresh.switched_from) {
      const machine = fresh.target_machine_id
        ? await this.#hub().getMachineInfo(fresh.target_machine_id).catch(() => null)
        : null;
      text += `\n\n${workSwitchNote({
        from: fresh.switched_from,
        to: fresh.executor as WorkExecutor,
        computer: machine?.name ?? null,
      })}`;
    }

    const result = await this.#sendMessage(
      {
        botId: this.botId,
        sessionId: fresh.thread_session_id,
        sessionTitle: fresh.title,
        text,
        timeZone,
      },
      {
        origin: fresh.source === "schedule" ? "routine" : "chat",
        source: "work_brief",
        workId: fresh.id,
        ...(fresh.source === "schedule" && fresh.routine_id && fresh.occurrence_key
          ? {
              routine: {
                id: fresh.routine_id,
                name: fresh.title,
                occurrenceKey: fresh.occurrence_key,
                scheduledFor: fresh.routine_scheduled_for ?? fresh.created_at,
                promptAuthor:
                  fresh.routine_prompt_author === "owner" ||
                  fresh.routine_prompt_author === "bot"
                    ? fresh.routine_prompt_author
                    : null,
              },
            }
          : {}),
        workOwnerWords,
        chainDepth: fresh.chain_depth ?? 0,
        ...(isSecretResume ? { continuation: true as const } : {}),
        ...(waitingMessages.length > 0
          ? { workMessageIds: waitingMessages.map((msg) => msg.id) }
          : {}),
      },
    );

    if (result.accepted) return { status: "started", runId: result.run.id as string };
    if (result.blocked?.reason === "too_many_runs" || result.blocked?.reason === "bot_busy") {
      return { status: "busy" };
    }
    const reason =
      typeof result.blocked?.message === "string" && result.blocked.message.trim().length > 0
        ? result.blocked.message
        : "The Work could not start.";
    const finishedAt = this.#now();
    let event: ApiEvent | null = null;
    let workWake = false;
    this.ctx.storage.transactionSync(() => {
      const updated = this.ctx.storage.sql.exec(
        `UPDATE bot_work
            SET state = 'failed', needs = NULL, current_run_id = NULL,
                result_summary = ?, finished_at = ?, reported_at = COALESCE(reported_at, ?)
          WHERE id = ? AND state = 'queued'`,
        reason,
        finishedAt,
        finishedAt,
        fresh.id,
      );
      if (updated.rowsWritten > 0) {
        workWake = this.#noteFinishedWorkForOrigin(fresh, "failed", reason, finishedAt);
      }
      event = this.#insertWorkV2Event(fresh.id);
    });
    if (event) this.#publishEvent(event);
    if (fresh.source === "schedule" && fresh.routine_id && fresh.occurrence_key) {
      const routine = await this.#hub()
        .recordRoutineOutcome({
          occurrenceKey: fresh.occurrence_key,
          routineId: fresh.routine_id,
          status: "failed",
          reason,
        })
        .catch(() => null);
      if (routine) this.#emitRoutineChangedEvent("updated", routine);
    }
    if (workWake) {
      this.ctx.waitUntil(this.#wakeAllPendingWorkOrigins().catch(() => undefined));
    }
    return { status: "failed", reason };
  }

  #consumeWorkWakeLookupFailure(): boolean {
    const raw = this.#getKv("test_work_wake_lookup_fail");
    const remaining = raw ? Number(raw) : NaN;
    if (!Number.isFinite(remaining) || remaining <= 0) return false;
    const next = Math.floor(remaining) - 1;
    if (next <= 0) this.#deleteKv("test_work_wake_lookup_fail");
    else this.#setKv("test_work_wake_lookup_fail", String(next));
    return true;
  }

  /**
   * Shows results in the chat that the bot will not pick up by itself, so none
   * gets lost silently. They still go to the bot with the owner's next message.
   */
  #postWorkResultsInChat(
    originSessionId: string,
    notes: readonly WorkNoteRow[],
    why: "depth" | "late" | "missed",
  ): void {
    const events: ApiEvent[] = [];
    this.ctx.storage.transactionSync(() => {
      for (const note of notes) {
        // A late one may still wake the chat when the Hub answers again.
        if (why !== "late") {
          this.ctx.storage.sql.exec(
            "UPDATE bot_work_notes SET needs_wake = 0 WHERE work_id = ?",
            note.work_id,
          );
        }
        const message = this.#insertMessage({
          sessionId: originSessionId,
          role: "assistant",
          text: workResultForChat(note, why),
        });
        events.push(this.#insertEventRow("session.message", { sessionId: originSessionId, message }));
      }
    });
    for (const event of events) this.#publishEvent(event);
  }

  #scheduleWorkWakeRetry(): void {
    if (this.#workWakeRetryTimer !== null) return;
    if (this.#workWakeRetryAttempts >= WORK_WAKE_MAX_RETRY_ATTEMPTS) return;
    const delay = Math.min(
      60_000,
      this.#hubRetryDelayMs() * 2 ** this.#workWakeRetryAttempts,
    );
    this.#workWakeRetryAttempts += 1;
    this.#workWakeRetryTimer = setTimeout(() => {
      this.#workWakeRetryTimer = null;
      this.ctx.waitUntil(this.#wakeAllPendingWorkOrigins().catch(() => undefined));
    }, delay);
  }

  async #wakeAllPendingWorkOrigins(): Promise<void> {
    await this.#gate;
    const origins = this.ctx.storage.sql
      .exec<{ origin_session_id: string }>(
        `SELECT origin_session_id FROM bot_work_notes
          WHERE needs_wake = 1 AND delivered_at IS NULL
          GROUP BY origin_session_id
          ORDER BY MIN(created_at) ASC`,
      )
      .toArray();
    let lookupError = false;
    for (const origin of origins) {
      const result = await this.#wakeOriginForPendingWorkNotes(origin.origin_session_id).catch(
        () => undefined,
      );
      if (result === false) lookupError = true;
    }
    if (!lookupError) this.#workWakeRetryAttempts = 0;
  }

  async #wakeOriginForPendingWorkNotes(originSessionId: string): Promise<boolean> {
    await this.#gate;
    if (this.#pendingWorkNotes(originSessionId).every((note) => note.needs_wake !== 1)) {
      return true;
    }
    return this.#withSessionLock(originSessionId, async () => {
      const notes = this.#pendingWorkNotes(originSessionId);
      let wakeNotes = notes.filter((note) => note.needs_wake === 1);
      if (wakeNotes.length === 0) return true;
      // Wait for main chat to be idle and queue behind any owner messages.
      if (
        this.#activeRunRowForSession(originSessionId) ||
        this.#queuedCountForSession(originSessionId) > 0
      ) {
        return true;
      }
      let bot: BotRecord | null;
      let session: SessionRecord | null;
      try {
        if (this.#consumeWorkWakeLookupFailure()) {
          throw new Error("forced work wake lookup failure");
        }
        const hub = this.#hub();
        [bot, session] = await Promise.all([
          hub.getBot(this.botId),
          hub.getSession(originSessionId),
        ]);
      } catch {
        if (this.#workWakeRetryAttempts >= WORK_WAKE_MAX_RETRY_ATTEMPTS) {
          const late = wakeNotes.filter((note) => !this.#lateWorkNotes.has(note.work_id));
          for (const note of late) this.#lateWorkNotes.add(note.work_id);
          this.#postWorkResultsInChat(originSessionId, late, "late");
        } else {
          this.#scheduleWorkWakeRetry();
        }
        return false;
      }
      if (!bot || !session || session.botId !== this.botId) {
        this.ctx.storage.sql.exec(
          "UPDATE bot_work_notes SET needs_wake = 0 WHERE origin_session_id = ? AND delivered_at IS NULL",
          originSessionId,
        );
        return true;
      }
      const oldest = this.#now() - WORK_WAKE_MAX_AGE_MS;
      const missed = wakeNotes.filter((note) => note.created_at < oldest);
      wakeNotes = wakeNotes.filter((note) => !missed.includes(note));
      const tooDeep = wakeNotes.filter((note) => (note.chain_depth ?? 0) >= MAX_WORK_CHAIN_DEPTH);
      wakeNotes = wakeNotes.filter((note) => !tooDeep.includes(note));
      if (missed.length > 0) this.#postWorkResultsInChat(originSessionId, missed, "missed");
      if (tooDeep.length > 0) this.#postWorkResultsInChat(originSessionId, tooDeep, "depth");
      if (wakeNotes.length === 0) return true;
      const nextChainDepth = Math.max(...wakeNotes.map((note) => note.chain_depth ?? 0)) + 1;
      const lastOriginRun = this.ctx.storage.sql
        .exec<{ timezone: string }>(
          "SELECT timezone FROM bot_runs WHERE session_id = ? ORDER BY started_at DESC LIMIT 1",
          originSessionId,
        )
        .toArray()[0];
      const text = formatBatchedWorkWakeMessage(notes);
      await this.#sendMessage(
        {
          botId: this.botId,
          sessionId: originSessionId,
          sessionTitle: session.title,
          text,
          timeZone: lastOriginRun?.timezone ?? "UTC",
        },
        {
          origin: "chat",
          source: "work_note",
          continuation: true,
          chainDepth: nextChainDepth,
          workNoteIds: notes.map((note) => note.work_id),
        },
      );
      return true;
    });
  }

  #switchedFromForWork(workId: string, currentExecutor: string): string | null {
    const row = this.ctx.storage.sql
      .exec<{ agent_id: string }>(
        `SELECT agent_id FROM bot_work_jobs
          WHERE work_id = ? AND state = 'limit_hit'
          ORDER BY started_at DESC LIMIT 1`,
        workId,
      )
      .toArray()[0];
    if (!row || row.agent_id === currentExecutor) return null;
    return row.agent_id;
  }

  #onWorkAgentJobStart(input: {
    runId: string;
    callId: string;
    agentId: WorkLocalAgent;
    machineId: string;
    cwd: string;
    task?: string;
  }): void {
    const run = this.#runRow(input.runId);
    if (!run?.work_id) return;
    const now = this.#now();
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO bot_work_jobs
         (call_id, work_id, run_id, agent_id, machine_id, cwd, state, used_tokens, started_at, ended_at, task)
       VALUES (?, ?, ?, ?, ?, ?, 'running', NULL, ?, NULL, ?)`,
      input.callId,
      run.work_id,
      input.runId,
      input.agentId,
      input.machineId,
      input.cwd,
      now,
      storedJobTask(input.task ?? ""),
    );
  }

  #onWorkAgentJobCancel(input: { runId: string; callId: string }): void {
    const now = this.#now();
    this.ctx.storage.sql.exec(
      `UPDATE bot_work_jobs
          SET state = 'cancelled', ended_at = COALESCE(ended_at, ?)
        WHERE call_id = ? AND state = 'running'`,
      now,
      input.callId,
    );
  }

  async #onWorkAgentJobComplete(input: {
    runId: string;
    callId: string;
    agentId: WorkLocalAgent;
    machineId: string;
    machineName: string;
    result: MachineCallResult;
    formattedText: string;
    isError: boolean;
  }): Promise<{ fallbackNote?: string } | null> {
    const run = this.#runRow(input.runId);
    if (!run?.work_id) return null;
    const work = this.#workRow(run.work_id);
    if (!work) return null;
    const now = this.#now();
    const meta = extractAgentMetaFromMcpResult(input.result.ok ? input.result.mcp : undefined);

    let state: WorkJobState;
    if (!input.result.ok && (input.result.code === "unknown" || input.result.code === "timeout")) {
      state = "unknown";
    } else if (input.result.ok && input.result.status === "cancelled") {
      state = "cancelled";
    } else if (meta?.limitHit === true) {
      state = "limit_hit";
    } else if (!input.isError && /^succeeded:\s*true\b/m.test(input.formattedText)) {
      state = "done";
    } else {
      state = "failed";
    }

    const usedTokens = meta?.usedTokens ?? null;
    const finalAnswer = storedJobAnswer(input.result);
    const updated = this.ctx.storage.sql.exec(
      `UPDATE bot_work_jobs
          SET state = ?, used_tokens = COALESCE(?, used_tokens), ended_at = ?, final_answer = ?
        WHERE call_id = ?`,
      state,
      usedTokens,
      now,
      finalAnswer,
      input.callId,
    );
    if (updated.rowsWritten === 0) {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO bot_work_jobs
           (call_id, work_id, run_id, agent_id, machine_id, cwd, state, used_tokens, started_at, ended_at, final_answer)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)`,
        input.callId,
        work.id,
        input.runId,
        input.agentId,
        input.machineId,
        state,
        usedTokens,
        now,
        now,
        finalAnswer,
      );
    }

    if (state !== "limit_hit") {
      return null;
    }

    const hub = this.#hub();
    await hub
      .reportAgentUsageFromWork(input.machineId, [
        {
          agent_id: input.agentId,
          ready: meta?.ready ?? "yes",
          status: "exhausted",
          ...(meta?.remainingPct !== null && meta?.remainingPct !== undefined
            ? { remaining_pct: meta.remainingPct }
            : {}),
          ...(usedTokens !== null ? { used_tokens: usedTokens } : {}),
          ...(meta?.resetAt !== null && meta?.resetAt !== undefined
            ? { reset_at: meta.resetAt }
            : {}),
          source: "run_error",
          confidence: meta?.confidence ?? "high",
          watching: false,
          measured_at: now,
        },
      ])
      .catch(() => false);

    const priorJobs = this.ctx.storage.sql
      .exec<WorkJobRow>(
        "SELECT * FROM bot_work_jobs WHERE work_id = ? ORDER BY started_at ASC, call_id ASC",
        work.id,
      )
      .toArray();
    const triedAgents = new Set<WorkLocalAgent>();
    let priorSwitches = 0;
    for (const job of priorJobs) {
      if (
        job.agent_id === "codex" ||
        job.agent_id === "claude" ||
        job.agent_id === "antigravity" ||
        job.agent_id === "opencode" ||
        job.agent_id === "pi" ||
        job.agent_id === "grok"
      ) {
        triedAgents.add(job.agent_id);
      }
      if (job.state === "limit_hit" && job.call_id !== input.callId) {
        priorSwitches += 1;
      }
    }

    const [bot, allowedMachines, allMachineInfo] = await Promise.all([
      hub.getBot(this.botId).catch(() => null),
      hub.listMachinesForBot(this.botId).catch(() => []),
      hub.listMachineInfo().catch(() => []),
    ]);
    const infoById = new Map(allMachineInfo.map((info) => [info.id, info]));
    const routingMachines = allowedMachines
      .filter((machine) => machine.state === "active")
      .map((machine) => {
        const info = infoById.get(machine.id);
        return {
          id: machine.id,
          name: machine.name,
          online: info?.online ?? false,
          paused: info?.paused ?? machine.paused,
          capabilities: machine.capabilities,
          agentUsage: info?.agentUsage ?? [],
        };
      });
    const candidates = buildLocalAgentCandidatesFromMachines(routingMachines, {
      pinnedMachineId: bot?.pinnedMachineId ?? null,
      now,
    });
    const fallback = selectLimitFallback({
      failedAgent: input.agentId,
      machineId: input.machineId,
      executorLocked: work.executor_locked === 1,
      candidates,
      triedAgents,
      priorSwitches,
    });

    if (fallback.executor === "needs_you") {
      return {
        fallbackNote: `[Work limit fallback: ${input.agentId} hit its usage limit and this Work is locked to ${input.agentId}. Do not switch silently; inspect the working folder if needed and call ask_owner to ask whether to wait, switch to another agent, or stop.]`,
      };
    }

    this.ctx.storage.sql.exec(
      `UPDATE bot_work
          SET executor = ?, target_machine_id = ?
        WHERE id = ?`,
      fallback.executor,
      fallback.machineId ?? work.target_machine_id,
      work.id,
    );
    this.#emitWorkV2(work.id);

    if (fallback.executor === "cloud_pi") {
      return {
        fallbackNote: `[Work limit fallback: ${input.agentId} hit its usage limit on ${input.machineName} and no other local agent is available there. Inspect the working folder first for any partial edits, then finish the remaining work using your file and command tools on ${input.machineName}. Mention the switch in your final summary.]`,
      };
    }
    return {
      fallbackNote: `[Work limit fallback: ${input.agentId} hit its usage limit on ${input.machineName}. Switched executor to ${fallback.executor}. Inspect the working folder first for any partial edits, then continue the remaining task using agent_${fallback.executor} on ${input.machineName} and say what remains. The app gives it the brief, the owner's messages and the earlier answers. Mention the switch in your final summary.]`,
    };
  }

  recordWorkAgentJobStartForTests(input: {
    runId: string;
    callId: string;
    agentId: WorkLocalAgent;
    machineId: string;
    cwd: string;
    task?: string;
  }): void {
    this.#onWorkAgentJobStart(input);
  }

  completeWorkAgentJobForTests(input: {
    runId: string;
    callId: string;
    agentId: WorkLocalAgent;
    machineId: string;
    machineName: string;
    result: MachineCallResult;
    formattedText: string;
    isError: boolean;
  }): Promise<{ fallbackNote?: string } | null> {
    return this.#onWorkAgentJobComplete(input);
  }

  #enrichWorkV2(row: WorkRow): ApiWorkV2 {
    const work = rowToApiWorkV2(this.botId, row);
    const switchedFrom = row.switched_from ?? this.#switchedFromForWork(row.id, row.executor);
    const stalled = workStall(this.ctx.storage.sql, row.id);
    const { noted } = this.#workRounds(row.id);
    return {
      ...work,
      ...(noted > 0 ? { roundsWithoutOwner: noted } : {}),
      ...(switchedFrom ? { switchedFrom } : {}),
      ...(stalled ? { stalled } : {}),
    };
  }

  /** After a start: watch every Work, and mark what became stalled meanwhile. */
  #checkWorkWatch(): void {
    const sql = this.ctx.storage.sql;
    const now = this.#now();
    refreshWorkWatch(sql, now, null);
    for (const intent of pendingWorkIntents(sql)) {
      if (intent.dueAt <= now) this.#markWorkStalled(intent.subjectId, intent.revision);
    }
    this.#syncWorkIntents();
  }

  #markWorkStalled(workId: string, revision: string): void {
    if (markWorkStalled(this.ctx.storage.sql, this.#now(), workId, revision)) {
      this.#emitWorkV2(workId);
    }
  }

  /** The Hub calls this when a time this bot asked for has come. */
  async runDueIntent(input: {
    botId: string;
    kind: string;
    subjectId: string;
    revision: string;
  }): Promise<void> {
    if (input.botId === this.botId && input.kind === DREAM_INTENT_KIND) {
      await this.#ensureReady();
      await this.#startDream(input.revision);
      return;
    }
    if (input.botId !== this.botId || !WORK_INTENT_KINDS.some((kind) => kind === input.kind)) {
      throw new Error("due intent is not for this bot");
    }
    await this.#ensureReady();
    this.#markWorkStalled(input.subjectId, input.revision);
  }

  /** Tells the Hub when to wake this bot, only when that changed. */
  #syncWorkIntents(): void {
    if (this.#workIntentSyncing) return;
    this.#workIntentSyncing = true;
    this.ctx.waitUntil(this.#pushWorkIntents().catch(() => undefined));
  }

  /** Repeats until the Hub has the current list. A later event or start tries again. */
  async #pushWorkIntents(): Promise<void> {
    try {
      // The caller may still be in a transaction.
      await Promise.resolve();
      for (let failures = 0; failures < 6; ) {
        const intents = pendingWorkIntents(this.ctx.storage.sql);
        const json = JSON.stringify(intents);
        if ((this.#getKv("work_intents_synced") ?? "[]") === json) return;
        try {
          await this.#hub().syncDueIntents({
            botId: this.botId,
            kinds: [...WORK_INTENT_KINDS],
            intents,
          });
          this.#setKv("work_intents_synced", json);
        } catch {
          failures += 1;
          const delay = Math.min(60_000, this.#hubRetryDelayMs() * 4 ** failures);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    } finally {
      // Cleared in the same step as the last check, so no change is missed.
      this.#workIntentSyncing = false;
    }
  }

  // -------------------------------------------------------------------------
  // Dream: tidy this bot's own memory, and rarely its soul, while the owner is quiet
  // -------------------------------------------------------------------------

  #saveDreamReport(failed: ApiDreamFailure | null, refused: ApiDreamRefusals): void {
    const report: DreamReport = { at: this.#now(), failed, refused };
    this.#setKv("dream_report", JSON.stringify(report));
  }

  /** What the memory page says about the last Dream. */
  async dreamStatus(botId: string): Promise<ApiDreamStatus> {
    const none: ApiDreamStatus = { failure: null, refused: null };
    if (botId !== this.botId) return none;
    await this.#ensureReady();
    const state = this.#dreamState();
    const stored = this.#getKv("dream_report");
    let report = stored ? (JSON.parse(stored) as DreamReport) : null;
    // A restart in the middle leaves a try without a report.
    if (!this.#dreaming && state.tries > 0 && (report?.at ?? 0) < state.triedAt) {
      report = { at: state.triedAt, failed: "other", refused: {} };
    }
    if (!report) return none;
    if (report.failed) {
      const nextAt = pendingDream(this.ctx.storage.sql, this.botId, state)?.dueAt ?? null;
      return { failure: { at: report.at, reason: report.failed, nextAt }, refused: null };
    }
    return Object.keys(report.refused).length > 0
      ? { failure: null, refused: { at: report.at, reasons: report.refused } }
      : none;
  }

  #dreamState(): DreamState {
    return JSON.parse(this.#getKv("dream_state")!) as DreamState;
  }

  #saveDreamState(patch: Partial<DreamState>): void {
    this.#setKv("dream_state", JSON.stringify({ ...this.#dreamState(), ...patch }));
  }

  /** What the owner writes while automatic memory is off is never read later. */
  #skipToNow(): void {
    this.#saveDreamState({ cursor: lastEligible(this.ctx.storage.sql, this.#dreamState().cursor) });
  }

  /** Asks the Hub for a wake-up when there is something to read, and for none otherwise. */
  #syncDream(): void {
    if (this.#dreamSyncing) return;
    this.#dreamSyncing = true;
    this.ctx.waitUntil(this.#pushDream().catch(() => undefined));
  }

  async #pushDream(): Promise<void> {
    try {
      // The caller may still be in a transaction.
      await Promise.resolve();
      for (let failures = 0; failures < 6; ) {
        if (this.#dreamIntentJson() === (this.#getKv("dream_intent_synced") ?? "[]")) return;
        try {
          await this.#sendDreamIntent();
        } catch {
          failures += 1;
          const delay = Math.min(60_000, this.#hubRetryDelayMs() * 4 ** failures);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    } finally {
      this.#dreamSyncing = false;
    }
  }

  #dreamIntentJson(): string {
    const intent = pendingDream(this.ctx.storage.sql, this.botId, this.#dreamState());
    return JSON.stringify(intent ? [intent] : []);
  }

  async #sendDreamIntent(): Promise<void> {
    const hub = this.#hub();
    if (!(await hub.getBot(this.botId))?.autoMemory) this.#skipToNow();
    const json = this.#dreamIntentJson();
    await hub.syncDueIntents({
      botId: this.botId,
      kinds: [DREAM_INTENT_KIND],
      intents: JSON.parse(json) as DueIntentInput[],
    });
    this.#setKv("dream_intent_synced", json);
  }

  /** The Hub calls this when the owner turns automatic memory on or off. */
  async autoMemoryChanged(botId: string): Promise<void> {
    if (botId !== this.botId) return;
    await this.#ensureReady();
    // Off or on again, everything written before this moment stays unread.
    this.#skipToNow();
    this.#saveDreamState({ tries: 0, triedLast: "" });
    this.#deleteKv("dream_report");
    this.#deleteKv("dream_intent_synced");
    await this.#sendDreamIntent();
  }

  /**
   * Counts the try and plans the next one before it starts, so a restart in the
   * middle only delays it. The Hub's alarm does not wait for the model.
   */
  async #startDream(revision: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    const state = this.#dreamState();
    if (this.#dreaming || pendingDream(sql, this.botId, state)?.revision !== revision) {
      // The Hub drops the row it just ran, so send the current one again.
      this.#deleteKv("dream_intent_synced");
      await this.#sendDreamIntent();
      return;
    }
    const last = lastEligible(sql, state.cursor);
    this.#saveDreamState({
      tries: state.triedLast === last.id ? state.tries + 1 : 1,
      triedLast: last.id,
      triedAt: this.#now(),
    });
    await this.#sendDreamIntent();
    this.#dreaming = true;
    this.ctx.waitUntil(
      this.#dream()
        .then((result) => {
          this.#saveDreamReport(null, result.refused);
          console.log({ event: "dream_finished", ...result });
        })
        .catch((error: unknown) => {
          const reason = error instanceof DreamFailure ? error.reason : "other";
          this.#saveDreamReport(reason, {});
          console.error({ event: "dream_failed", reason });
        })
        .finally(() => {
          this.#dreaming = false;
          this.#syncDream();
        }),
    );
  }

  /** Orient, gather, consolidate, prune, then commit. A throw is tried again later. */
  async #dream(): Promise<{ read: number; changed: number; refused: ApiDreamRefusals }> {
    const hub = this.#hub();
    const refused: ApiDreamRefusals = {};
    const { cursor } = this.#dreamState();
    const finish = (through: DreamCursor, more: boolean, read: number, changed: number) => {
      this.#saveDreamState({
        cursor: through,
        notBefore: this.#now() + (more ? DREAM_MORE_REST_MS : DREAM_REST_MS),
        tries: 0,
        triedLast: "",
      });
      return { read, changed, refused };
    };

    const earlier = await hub.findDreamBatch(this.botId, cursor.id);
    if (earlier) this.#emitMemoryTidied(earlier);
    const earlierSoul = await hub.findDreamSoul(this.botId, cursor.id);
    if (earlierSoul) this.#emitSoulChanged("learned", earlierSoul);
    if (earlier) return finish(earlier.through, false, 0, earlier.changes.length);
    const base = await hub.readDreamBase(this.botId);
    if (!base) {
      this.#skipToNow();
      return { read: 0, changed: 0, refused };
    }
    const input = gatherDream(this.ctx.storage.sql, cursor, base.forgotten);
    if (!input) return { read: 0, changed: 0, refused };
    const { messages, through, more } = input;
    if (messages.length === 0) return finish(through, false, 0, 0);

    const memories = memoriesForDream(base.memories);
    // One soul change for each time, also when the answer to the first try was lost.
    const soul = earlierSoul ? null : base.soul;
    const answer = await this.#askDreamModel(messages, memories, soul);
    const ops = readDreamDraft(answer.text, messages, memories, refused) ?? [];
    const edit = soul && readDreamSoul(answer.text, messages, memories, soul);
    let changed = 0;
    if (ops.length > 0 || edit) {
      const result = await hub.commitDream({
        botId: this.botId,
        version: base.version,
        fromMessage: cursor.id,
        through,
        messageCount: messages.length,
        modelId: answer.modelId,
        ops,
        soul: edit && {
          ...edit,
          baseVersion: base.soul.version,
          baseHash: soulHash(base.soul.text),
        },
      });
      if (result.status === "stale") {
        throw new DreamFailure("memory_changed", "memory or soul changed meanwhile");
      }
      for (const reason of API_DREAM_REFUSALS) {
        const more = result.refused?.[reason] ?? 0;
        if (more > 0) refused[reason] = (refused[reason] ?? 0) + more;
      }
      if (result.status === "committed") {
        changed = result.batch.changes.length;
        this.#emitMemoryTidied(result.batch);
      }
      if (result.soul) {
        changed += 1;
        this.#emitSoulChanged("learned", result.soul);
      }
    }
    return finish(through, more, messages.length, changed);
  }

  /**
   * Tells open pages what happened to a batch, once for the change and once for
   * its undo. Holds counts and ids, never memory text. Safe to repeat.
   */
  #emitMemoryTidied(batch: MemoryBatchRecord): void {
    const cited = batch.changes.flatMap((change) => change.evidence);
    for (const action of ["applied", "undone"] as const) {
      if (action === "undone" && batch.undoneAt === null) return;
      const key = `${action}:${batch.id}`;
      const sent = this.ctx.storage.sql
        .exec("SELECT 1 FROM bot_events WHERE event_type = 'memory.tidied' AND call_id = ?", key)
        .toArray();
      if (sent.length > 0) continue;
      this.#appendEvent(
        "memory.tidied",
        {
          action,
          batchId: batch.id,
          sessionIds: [...new Set(cited.map((evidence) => evidence.sessionId))],
          text: memoryBatchText(batch.changes),
        },
        key,
      );
    }
  }

  /** Records that a run saw only some of the memories. Says nothing when it saw all. */
  async #noteMemoryUse(runId: string, sessionId: string, keys: readonly string[]): Promise<void> {
    const used = new Set(keys.map(memoryIdFromSnapshotKey)).size;
    const total = await this.#hub().countPromptMemories(this.botId);
    if (used >= total) return;
    const sent = this.ctx.storage.sql
      .exec("SELECT 1 FROM bot_events WHERE event_type = 'run.memory' AND call_id = ?", runId)
      .toArray();
    if (sent.length === 0) this.#appendEvent("run.memory", { sessionId, runId, used, total }, runId);
  }

  #memoryUsesForSession(sessionId: string): ApiMemoryUse[] {
    return this.ctx.storage.sql
      .exec<{ run_id: string; used: number; total: number }>(
        `SELECT json_extract(data_json, '$.runId') AS run_id,
                json_extract(data_json, '$.used') AS used,
                json_extract(data_json, '$.total') AS total
         FROM bot_events
         WHERE event_type = 'run.memory' AND json_extract(data_json, '$.sessionId') = ?
         ORDER BY seq ASC`,
        sessionId,
      )
      .toArray()
      .map((row) => ({ runId: row.run_id, used: row.used, total: row.total }));
  }

  /** The batches that read this chat, from the same events that open pages get. */
  #memoryBatchesForSession(sessionId: string): ApiMemoryBatchReceipt[] {
    return this.ctx.storage.sql
      .exec<{ batch_id: string; text: string; undone: number; created_at: number }>(
        `SELECT json_extract(e.data_json, '$.batchId') AS batch_id,
                json_extract(e.data_json, '$.text') AS text,
                EXISTS (SELECT 1 FROM bot_events u WHERE u.event_type = 'memory.tidied'
                          AND u.call_id = 'undone:' || json_extract(e.data_json, '$.batchId')) AS undone,
                e.created_at
         FROM bot_events e
         WHERE e.event_type = 'memory.tidied'
           AND json_extract(e.data_json, '$.action') = 'applied'
           AND EXISTS (SELECT 1 FROM json_each(e.data_json, '$.sessionIds') WHERE value = ?)
         ORDER BY e.seq ASC`,
        sessionId,
      )
      .toArray()
      .map((row) => ({
        batchId: row.batch_id,
        text: row.text,
        undone: row.undone === 1,
        at: row.created_at,
      }));
  }

  /** Called by the Worker after the owner undid a batch. Safe to repeat. */
  async recordMemoryUndo(botId: string, batch: MemoryBatchRecord): Promise<void> {
    if (botId !== this.botId) return;
    await this.#ensureReady();
    this.#emitMemoryTidied(batch);
  }

  /** The words behind a change, for the owner. Null where the message is gone. */
  async ownerQuotes(
    botId: string,
    cited: readonly ApiMemoryEvidence[],
  ): Promise<(string | null)[]> {
    if (botId !== this.botId) return cited.map(() => null);
    await this.#ensureReady();
    return cited.map(({ messageId, start, end }) => {
      const row = this.ctx.storage.sql
        .exec<{ source: string; text: string; own: string | null }>(
          `SELECT source_kind AS source, text, own_words_json AS own FROM bot_messages
            WHERE id = ? AND role = 'user' AND source_kind IS NOT NULL`,
          messageId,
        )
        .toArray()[0];
      return (row && dreamText(row).slice(start, end)) || null;
    });
  }

  /** One call without tools, on the connection and model the owner chose for this bot. */
  async #askDreamModel(
    messages: readonly DreamMessage[],
    memories: readonly MemoryRecord[],
    soul: DreamSoul | null,
  ): Promise<{ text: string; modelId: string }> {
    const hub = this.#hub();
    const bot = await hub.getBot(this.botId);
    if (!bot?.autoMemory) throw new Error("automatic memory is off");
    const runId = `dream_${crypto.randomUUID()}`;
    const admission = await hub.admitDailyUsage({ runId, botId: this.botId, now: this.#now() });
    if (admission.hardStop && !admission.allowed) {
      throw new DreamFailure("daily_limit", "daily limit reached");
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), DREAM_MODEL_TIMEOUT_MS);
    try {
      const checked = await this.#checkAndConfigure(bot, { skipProbe: true });
      if (!checked.ok) throw new DreamFailure("model_not_ready", "model is not ready");
      const model = this.#models.getModel(checked.modelRef.provider, checked.modelRef.id);
      if (!model) throw new DreamFailure("model_not_ready", "model is not ready");
      const reply = await this.#models.completeSimple(
        model,
        {
          systemPrompt: DREAM_SYSTEM_PROMPT,
          messages: [
            { role: "user", content: dreamPrompt(messages, memories, soul), timestamp: this.#now() },
          ],
        },
        {
          maxTokens: Math.min(DREAM_MAX_OUTPUT_TOKENS, model.maxTokens || DREAM_MAX_OUTPUT_TOKENS),
          signal: abort.signal,
          cacheRetention: "none",
          sessionId: runId,
        },
      );
      const { usage } = reply;
      const zeroCatalogCost =
        checked.connectionKind === "custom_openai" || checked.connectionKind === "chatgpt_legacy";
      const reported =
        (zeroCatalogCost || usage.cost.totalFromProvider) && usage.cost.total > 0
          ? usage.cost.total
          : null;
      const now = this.#now();
      await hub.recordUsage({
        dayUtc: new Date(now).toISOString().slice(0, 10),
        botId: this.botId,
        runId,
        connectionKind: checked.connectionKind,
        modelId: checked.modelId,
        inputTokens: usage.input,
        outputTokens: usage.output,
        cachedTokens: usage.cacheRead,
        reportedCostUsd: reported,
        estimatedCostUsd: reported ?? 0,
        origin: "chat",
        createdAt: now,
      });
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        throw new DreamFailure("model_failed", "model call failed");
      }
      const text = reply.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
      return { text: text.join(""), modelId: checked.modelId };
    } finally {
      clearTimeout(timer);
      await hub.releaseUsageReservation(runId).catch(() => undefined);
    }
  }

  /**
   * Lightweight watchdog read: which chats still have the same active run, and
   * an opaque fingerprint of the Works rows. Never returns messages or events.
   */
  async getRunStates(botId: string): Promise<ApiBotRunStates> {
    void botId;
    await this.#ensureReady();
    const activeRuns = this.#activeRunRows().map((row) => ({
      sessionId: row.session_id,
      runId: row.id,
    }));
    const works = this.ctx.storage.sql.exec<WorkRow>("SELECT * FROM bot_work ORDER BY id ASC").toArray();
    let hash = 0x811c9dc5;
    const mix = (value: string): void => {
      for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
      }
      hash ^= 0x1f;
      hash = Math.imul(hash, 0x01000193);
    };
    for (const row of works) {
      for (const value of [
        row.id,
        row.title,
        row.state,
        row.needs,
        row.current_run_id,
        row.thread_session_id,
        row.origin_session_id,
        row.origin_run_id,
        row.origin_message_id,
        row.result_message_id,
        row.result_summary,
        row.executor,
        row.executor_locked,
        row.switched_from,
        row.target_machine_id,
        row.target_cwd,
        row.when_done,
        row.tool_rounds,
        row.chain_depth,
        row.reported_at,
        row.created_at,
        row.started_at,
        row.finished_at,
      ]) {
        mix(value === null || value === undefined ? "" : String(value));
      }
    }
    return {
      botId: this.botId,
      activeRuns,
      worksVersion: `${works.length}:${(hash >>> 0).toString(16)}`,
    };
  }

  async listWorks(botId: string): Promise<ApiWorkV2[]> {
    if (botId !== this.botId) return [];
    await this.#ensureReady();
    return this.ctx.storage.sql
      .exec<WorkRow>(
        `SELECT * FROM bot_work
          ORDER BY
            CASE WHEN state IN ('running', 'needs_you', 'paused', 'queued') THEN 0 ELSE 1 END ASC,
            COALESCE(finished_at, started_at, created_at) DESC,
            id DESC`,
      )
      .toArray()
      .map((row) => this.#enrichWorkV2(row));
  }

  /** Read-only snapshot of running Works associated with a computer (active job machine or target machine). */
  #listRunningWorksOnMachinesSync(): ApiRunningWork[] {
    if (this.#erased) return [];
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        title: string;
        state: string;
        executor: string;
        target_machine_id: string | null;
        current_run_id: string | null;
        started_at: number | null;
        job_machine_id: string | null;
        job_agent_id: string | null;
        job_cwd: string | null;
        job_state: string | null;
        job_started_at: number | null;
      }>(
        `SELECT
           w.id,
           w.title,
           w.state,
           w.executor,
           w.target_machine_id,
           w.current_run_id,
           w.started_at,
           j.machine_id AS job_machine_id,
           j.agent_id AS job_agent_id,
           j.cwd AS job_cwd,
           j.state AS job_state,
           j.started_at AS job_started_at
         FROM bot_work w
         LEFT JOIN bot_work_jobs j
           ON j.call_id = (
             SELECT j2.call_id
               FROM bot_work_jobs j2
              WHERE j2.work_id = w.id
                AND j2.state = 'running'
                AND j2.ended_at IS NULL
              ORDER BY j2.started_at DESC, j2.call_id DESC
              LIMIT 1
           )
        WHERE w.state = 'running'
        ORDER BY COALESCE(j.started_at, w.started_at, w.created_at) ASC, w.id ASC`,
      )
      .toArray();
    const result: ApiRunningWork[] = [];
    for (const row of rows) {
      const machineId = row.job_machine_id ?? row.target_machine_id;
      if (!machineId) continue;
      const agentId =
        row.job_agent_id && WORK_LOCAL_AGENTS.includes(row.job_agent_id as WorkLocalAgent)
          ? (row.job_agent_id as WorkLocalAgent)
          : undefined;
      const startedAt = row.job_started_at ?? row.started_at;
      result.push({
        machineId,
        id: row.id,
        title: row.title,
        botId: this.botId,
        state: row.state as WorkState,
        executor: row.executor as WorkExecutor,
        ...(row.current_run_id !== null ? { runId: row.current_run_id } : {}),
        ...(agentId !== undefined ? { agentId } : {}),
        ...(row.job_cwd !== null ? { cwd: row.job_cwd } : {}),
        ...(row.job_state !== null ? { jobState: row.job_state as WorkJobState } : {}),
        ...(startedAt !== null ? { startedAt } : {}),
      });
    }
    return result;
  }

  /** Live read of this bot's currently running Works assigned to a computer (no writes). */
  async listRunningWorksOnMachines(): Promise<ApiRunningWork[]> {
    return this.#listRunningWorksOnMachinesSync();
  }

  async getWork(botId: string, workId: string): Promise<ApiWorkV2 | null> {
    if (botId !== this.botId) return null;
    await this.#ensureReady();
    const row = this.#workRow(workId);
    return row ? this.#enrichWorkV2(row) : null;
  }

  async listWorkJobs(botId: string, workId: string): Promise<ApiWorkJob[]> {
    if (botId !== this.botId) return [];
    await this.#ensureReady();
    const work = this.#workRow(workId);
    if (!work) return [];
    return this.ctx.storage.sql
      .exec<WorkJobRow>(
        "SELECT * FROM bot_work_jobs WHERE work_id = ? ORDER BY started_at ASC, call_id ASC",
        workId,
      )
      .toArray()
      .map((row) => rowToApiWorkJob(row));
  }

  /** Recent secret-safe metadata for stored artifacts and shown images on this bot. */
  async listOutputs(botId: string, rawLimit = 12): Promise<ApiOutputItem[]> {
    if (botId !== this.botId) return [];
    await this.#ensureReady();
    const limit = Math.max(1, Math.min(50, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 12)));
    const artifacts = this.ctx.storage.sql
      .exec<{
        id: string;
        session_id: string;
        session_title: string | null;
        message_id: string;
        kind: string;
        title: string;
        created_at: number;
      }>(
        `SELECT a.id, a.session_id, s.title AS session_title, a.message_id, a.kind, a.title, a.created_at
          FROM bot_artifacts a
          LEFT JOIN bot_sessions s ON s.hub_id = a.session_id
          ORDER BY a.created_at DESC, a.rowid DESC
          LIMIT ?`,
        limit,
      )
      .toArray()
      .map(
        (row): ApiOutputArtifact => ({
          type: "artifact",
          id: row.id,
          botId: this.botId,
          sessionId: row.session_id,
          sessionTitle: row.session_title ?? "",
          messageId: row.message_id,
          kind: row.kind as ArtifactKind,
          title: row.title,
          createdAt: row.created_at,
        }),
      );
    const images = this.ctx.storage.sql
      .exec<{
        id: string;
        session_id: string;
        session_title: string | null;
        message_id: string | null;
        mime_type: string;
        width: number;
        height: number;
        caption: string | null;
        source_kind: string;
        source_label: string;
        created_at: number;
      }>(
        `SELECT i.id, i.session_id, s.title AS session_title, i.message_id, i.mime_type,
                i.width, i.height, i.caption, i.source_kind, i.source_label, i.created_at
          FROM bot_images i
          LEFT JOIN bot_sessions s ON s.hub_id = i.session_id
          WHERE i.data IS NOT NULL
          ORDER BY i.created_at DESC, i.rowid DESC
          LIMIT ?`,
        limit,
      )
      .toArray()
      .map(
        (row): ApiOutputImage => ({
          type: "image",
          id: row.id,
          botId: this.botId,
          sessionId: row.session_id,
          sessionTitle: row.session_title ?? "",
          messageId: row.message_id,
          mimeType: row.mime_type as ApiOutputImage["mimeType"],
          width: row.width,
          height: row.height,
          ...(row.caption ? { caption: row.caption } : {}),
          source: row.source_kind === "connector" ? "connector" : "computer",
          sourceLabel: row.source_label,
          createdAt: row.created_at,
        }),
      );
    return [...artifacts, ...images]
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, limit);
  }

  async controlWork(
    botId: string,
    workId: string,
    action: WorkControlAction,
  ): Promise<{ ok: boolean; work?: ApiWorkV2; error?: string }> {
    if (botId !== this.botId) {
      return { ok: false, error: "Bot mismatch." };
    }
    await this.#ensureReady();
    return this.#controlWork(workId, action, "user");
  }

  /** The owner's own API only: a bot must not move its own Work past a lock. */
  async workSwitchOptions(
    botId: string,
    workId: string,
  ): Promise<ApiWorkSwitchOptions | null> {
    if (botId !== this.botId) return null;
    await this.#ensureReady();
    const row = this.#workRow(workId);
    return row ? (await this.#switchTargets(row)).options : null;
  }

  async #switchTargets(row: WorkRow) {
    const bot = await this.#hub().getBot(this.botId);
    const computerId = workComputerId(this.ctx.storage.sql, row);
    const machines = bot ? await this.#routingMachines(bot) : [];
    const machine = machines.find(({ id }) => id === computerId) ?? null;
    return {
      computerId,
      options: workSwitchOptions(row.executor, computerId, machine, this.#now()),
    };
  }

  /**
   * Moves a Work to another agent on the same computer, and starts it. A run
   * that is still going is stopped first. The next agent call gets the background of the earlier ones as
   * usual. This gives no access: the new run and its calls are checked like any other.
   */
  async switchWorkAgent(
    botId: string,
    workId: string,
    agent: WorkLocalAgent,
  ): Promise<ApiWorkControlResult | null> {
    if (botId !== this.botId) return null;
    await this.#ensureReady();
    const found = this.#workRow(workId);
    if (!found) return null;
    const refuse = (error: string): ApiWorkControlResult => ({ ok: false, error });
    return this.#withSessionLock(found.thread_session_id, async () => {
      const { computerId, options } = await this.#switchTargets(found);
      // Read after the wait: the owner may have resumed it meanwhile.
      const row = this.#workRow(workId);
      if (!row) return null;
      if (!isSwitchableWork(row.state)) return refuse("This Work can't change its agent now.");
      if (options.problem) return refuse(options.problem);
      const target = options.agents.find((item) => item.agent === agent);
      if (!target || target.blocked) {
        return refuse(`That agent can't take over on ${options.computer} now.`);
      }
      // A paused run still holds its place in the old agent's turn.
      this.#restartingWorks.add(workId);
      try {
        await this.#stopAndWaitForSession(row.thread_session_id, "user");
      } finally {
        this.#restartingWorks.delete(workId);
      }
      if (!this.#workRow(workId)) return null;
      let event: ApiEvent | null = null;
      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        sql.exec(
          `UPDATE bot_work
              SET state = 'queued', needs = NULL, current_run_id = NULL,
                  finished_at = NULL, reported_at = NULL,
                  executor = ?, executor_locked = 1, target_machine_id = ?, switched_from = ?
            WHERE id = ?`,
          agent,
          computerId,
          row.executor,
          workId,
        );
        // The stopped run may not have read these.
        sql.exec(
          "UPDATE bot_work_messages SET submitted_run_id = NULL WHERE work_id = ? AND status = 'waiting'",
          workId,
        );
        sql.exec("DELETE FROM bot_work_notes WHERE work_id = ?", workId);
        event = this.#insertWorkV2Event(workId);
      });
      if (event) this.#publishEvent(event);
      this.#scheduleWorkDispatch();
      return { ok: true, work: this.#enrichWorkV2(this.#workRow(workId)!) };
    });
  }

  /** The owner's own API only: a bot must not hide its own stuck Work. */
  async dismissWorkStall(
    botId: string,
    workId: string,
    since: number,
  ): Promise<ApiWorkV2 | null> {
    if (botId !== this.botId) return null;
    await this.#ensureReady();
    if (dismissWorkStall(this.ctx.storage.sql, this.#now(), workId, since)) {
      this.#emitWorkV2(workId);
    }
    return this.getWork(botId, workId);
  }

  /** DO RPC for PR 4 UI's Work thread guidance box (and direct owner replies). */
  async sendToWork(
    botId: string,
    workId: string,
    text: string,
    mode: WorkMessageMode = "next_step",
    author: WorkMessageAuthor = "owner",
    options?: {
      messageId?: string;
      ownerMessageId?: string | null;
    },
  ): Promise<ApiSendToWorkResult> {
    if (botId !== this.botId) {
      return { ok: false, error: "Bot mismatch." };
    }
    await this.#ensureReady();
    return this.#sendToWork(workId.trim(), text, mode, author, options);
  }

  async listWorkMessages(botId: string, workId: string): Promise<ApiWorkMessage[]> {
    if (botId !== this.botId) return [];
    await this.#ensureReady();
    const work = this.#workRow(workId);
    if (!work) return [];
    return this.ctx.storage.sql
      .exec<WorkMessageRow>(
        "SELECT * FROM bot_work_messages WHERE work_id = ? ORDER BY created_at ASC, id ASC",
        workId,
      )
      .toArray()
      .map((row) => rowToApiWorkMessage(row));
  }

  async deleteWork(botId: string, workId: string): Promise<boolean> {
    if (botId !== this.botId) return false;
    await this.#ensureReady();
    const row = this.#workRow(workId);
    if (!row) return false;
    // A thread that a scheduled Work got for itself goes with it, like any other.
    const isScheduled =
      row.source === "schedule" &&
      (await this.#hub().getSession(row.thread_session_id).catch(() => null))?.kind !== "work";
    await this.#withSessionLock(row.thread_session_id, async () => {
      if (isScheduled) {
        const ownRun = row.current_run_id ? this.#runRow(row.current_run_id) : null;
        if (ownRun && isActiveRunStatus(ownRun.status)) {
          await this.#stopAndWaitForSession(row.thread_session_id);
        }
      } else {
        await this.#stopAndWaitForSession(row.thread_session_id);
      }
    });
    const threadSessionId = row.thread_session_id;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM bot_work_messages WHERE work_id = ?", workId);
      this.ctx.storage.sql.exec("DELETE FROM bot_work_jobs WHERE work_id = ?", workId);
      this.ctx.storage.sql.exec("DELETE FROM bot_work_handoffs WHERE work_id = ?", workId);
      this.ctx.storage.sql.exec("DELETE FROM bot_work_watch WHERE work_id = ?", workId);
      this.ctx.storage.sql.exec("DELETE FROM bot_work_notes WHERE work_id = ?", workId);
      this.ctx.storage.sql.exec("DELETE FROM bot_work WHERE id = ?", workId);
      this.#deleteKv(`work_rounds:${workId}`);
      this.ctx.storage.sql.exec(
        "DELETE FROM bot_events WHERE event_type = 'work.changed' AND call_id = ?",
        workId,
      );
    });
    this.#lastWorkV2.delete(workId);
    this.#syncWorkIntents();
    if (!isScheduled) {
      this.#workSessionIds.delete(threadSessionId);
      await this.#hub().deleteSession(threadSessionId).catch(() => undefined);
      await this.deleteSession(this.botId, threadSessionId);
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // HTTP / WebSocket
  // -------------------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/events")) {
      return this.#openEvents(request);
    }
    if (url.pathname === "/healthz") {
      return Response.json({ ok: true, object: "BotDO", botId: this.botId, pi: true });
    }
    return new Response("Not Found", { status: 404 });
  }

  /** @deprecated Legacy per-bot stream; remove once clients use `/api/events`. */
  #openEvents(request: Request): Response {
    this.#flushAllDeltas();
    const url = new URL(request.url);
    const after = Math.max(0, Number(url.searchParams.get("after") ?? 0) || 0);
    const deviceId = request.headers.get("x-tinybot-device-id")?.trim() || null;
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ events: this.#listEventRows(after) });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ lastSeq: after, deviceId });
    const events = this.#listEventRows(after);
    let lastSeq = after;
    for (const event of events) {
      server.send(JSON.stringify(event));
      lastSeq = event.seq;
    }
    server.serializeAttachment({ lastSeq, deviceId });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Closes legacy per-bot event streams for a revoked device. */
  async closeEventStreamsForDevice(deviceId: string): Promise<number> {
    if (!deviceId) return 0;
    let closed = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as { deviceId?: unknown } | null;
      if (!attachment || attachment.deviceId !== deviceId) continue;
      try {
        ws.close(1008, "device_revoked");
      } catch {
        // Socket may already be closing.
      }
      closed += 1;
    }
    return closed;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") {
      ws.send("pong");
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    ws.close();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    ws.close();
  }
}
