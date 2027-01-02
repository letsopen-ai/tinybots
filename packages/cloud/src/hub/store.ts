import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  MAX_ARCHIVE_RETENTION_DAYS,
  MIN_ARCHIVE_RETENTION_DAYS,
  type ApiArchiveRetentionSettings,
  MAX_MACHINE_NOTE_CHARS,
  MAX_MEMORIES_PER_SCOPE,
  MAX_MEMORY_CHARS,
  MEMORY_RANDOM_TEXT_MESSAGE,
  MEMORY_RETENTION_MS,
  type ApiDreamRefusal,
  type ApiDreamRefusals,
  type ApiSoulHistory,
  type ApiSoulVersion,
  type SoulAuthor,
  AGENT_USAGE_IDS,
  API_BOT_AVATARS,
  API_COMPUTER_MODES,
  APPROVAL_WINDOW_SESSION,
  APPROVAL_WINDOW_TRUSTED,
  MAX_APPROVAL_WINDOW_MS,
  MachineSystemStatsSchema,
  SESSION_KINDS,
  STEP_GRANT_TTL_MS,
  STEP_TARGET_MAX_CHARS,
  canonicalJson,
  parseStepApprovalArguments,
  sanitizeStepLine,
  stepAllowsAlways,
  type ApiStepRule,
  type StepApprovalArguments,
  type StepFact,
  type StepOwnerWords,
  isApprovalWindowChoice,
  isShorterApprovalWindow,
  isApprovalWindowMinutes,
  isStepKind,
  type AgentUsageConfidence,
  type AgentUsageEntry,
  type AgentUsageId,
  type AgentUsageReady,
  type AgentUsageSource,
  type AgentUsageStatus,
  type ApiApproval,
  type ApiApprovalDecision,
  type ApiBotAvatar,
  type ApiComputerMode,
  type ApiMachineAgentUsage,
  type ApiPasskeyNotice,
  type ApiPasskeyNoticeKind,
  type ApiPasskeyStep,
  type ApiPasskeyUndo,
  type ApiRoutineOutcome,
  type ApiRoutineRunIn,
  type ApiRoutineSchedule,
  DEFAULT_ROUTINE_RUN_IN,
  type ApprovalWindowChoice,
  type ApprovalWindowMinutes,
  type MachineSystemStats,
  type Origin,
  type Platform,
  type SessionKind,
  type StepApprovalResult,
  type StepKind,
  type ToolDescriptor,
} from "@tinybots/protocol";
import {
  THEME_COLORS,
  deriveCapabilitiesFromToolSet,
  deriveMachineCapabilities,
  getToolSet,
  upsertToolSet,
  type MachineCapabilities,
  type StoredToolSet,
  type ThemeColor,
} from "./capabilities";
import { RUN_TOKEN_SETTING_KEY } from "./rpc-auth";
import type { VerifiedAssertion } from "../auth/assertion";
import { hasMemoriesFts, type SqlDatabase } from "./schema";
import { knownPasskeyUse, sameDeviceIds } from "./passkey-usage";
import { filterMemoryText } from "../memory/filter";
import {
  countRefusal,
  type DreamCursor,
  type DreamEvidence,
  type DreamForgotten,
  type DreamOp,
  type DreamSoul,
} from "../memory/dream";
import {
  PROMPT_MEMORY_TOKEN_BUDGET,
  estimateMemoryTokens,
  formatPromptMemoryLine,
  memoryQueryTerms,
  promptRelevanceScore,
} from "../memory/selection";
import {
  DEFAULT_BOT_PERSONALITY,
  MAX_BOT_NAME_CHARS,
  MAX_BOT_PERSONALITY_CHARS,
  MAX_BOT_SOUL_CHARS,
  DEFAULT_BOT_SOUL,
} from "../bot/soul";
import { keptLocks, locksAfterRestore } from "../deck/soul";
import { connectorHostOnly } from "../connectors/address";
import {
  APPROVAL_TTL_MS,
  parseApprovalArguments,
  stepApprovalAllowsAlways,
} from "../connectors/approval";
import {
  checkOwnerWords,
  labelFitsWords,
  pathsFitFacts,
  strictestKind,
} from "../ask-first/owner-words";
import {
  describeNextRun,
  describeRoutineSchedule,
  isValidTimeZone,
  nextRoutineRun,
  normalizeRoutineSchedule,
  parseLegacyCron,
  parseStoredSchedule,
  RoutineScheduleError,
} from "../routines/schedule";

export type HubErrorCode =
  | "connector_tools_changed"
  | "bot_not_found"
  | "invalid_bot_name"
  | "invalid_bot_personality"
  | "invalid_bot_soul"
  | "soul_stale"
  | "invalid_theme_color"
  | "invalid_bot_avatar"
  | "invalid_session_title"
  | "model_connection_not_found"
  | "invalid_model_connection_kind"
  | "session_not_found"
  | "invalid_session_kind"
  | "machine_not_found"
  | "machine_name_invalid"
  | "machine_name_taken"
  | "machine_not_pending"
  | "machine_revoked"
  | "machine_access_denied"
  | "machine_agent_invalid"
  | "invalid_machine_bots"
  | "invalid_platform"
  | "invalid_device"
  | "device_token_exists"
  | "pairing_code_not_found"
  | "pairing_code_used"
  | "pairing_code_expired"
  | "tool_hash_invalid"
  | "note_empty"
  | "note_too_long"
  | "usage_mark_invalid_state"
  | "memory_not_found"
  | "memory_invalid_scope"
  | "memory_invalid_kind"
  | "memory_invalid_text"
  | "memory_invalid_bot_scope"
  | "memory_duplicate"
  | "memory_suppressed"
  | "memory_secret"
  | "memory_random"
  | "memory_limit"
  | "routine_not_found"
  | "routine_invalid"
  | "scheduled_tasks_bound"
  | "connector_not_found"
  | "connector_invalid"
  | "connector_tool_not_found"
  | "connector_secret_missing"
  | "connector_sign_in_unavailable"
  | "connector_changed"
  | "connector_sign_in_changed"
  | "connector_origin_changed"
  | "secret_request_not_found"
  | "approval_invalid_decision"
  | "approval_not_found"
  | "approval_already_resolved"
  | "approval_pending"
  | "run_ended"
  | "approval_invalid_status"
  | "approval_invalid"
  | "approval_changed"
  | "approval_proof_required"
  | "approval_proof_invalid"
  | "approval_delegation_invalid"
  | "approval_window_invalid"
  | "action_not_found"
  | "action_invalid"
  | "device_not_found"
  | "device_invite_not_found"
  | "device_invite_used"
  | "device_invite_expired"
  | "device_invite_revoked"
  | "invalid_passkey"
  | "passkey_exists"
  | "passkey_not_found"
  | "device_passkeys_changed"
  | "passkey_proof_required"
  | "passkey_proof_invalid"
  | "last_passkey"
  | "passkey_recovery_hold"
  | "passkey_removed"
  | "passkey_notice_not_found"
  | "passkey_undo_done"
  | "passkey_undo_expired"
  | "passkey_undo_same"
  | "passkey_undo_changed"
  | "no_other_passkey"
  | "no_passkey"
  | "passkey_step_required"
  | "passkey_unavailable"
  | "invalid_webauthn_challenge"
  | "invalid_usage_record"
  | "invalid_setting"
  | "setting_reserved"
  | "push_endpoint_invalid"
  | "push_subscription_limit"
  | "push_unavailable";

export class HubError extends Error {
  readonly code: HubErrorCode;

  constructor(code: HubErrorCode, message: string) {
    super(message);
    this.name = "HubError";
    this.code = code;
  }
}

export const RESERVED_SETTING_PREFIX = "__";

/** Reserved, so that no settings request can write a rule without a passkey. */
const STEP_RULES_PREFIX = `${RESERVED_SETTING_PREFIX}step_always:`;
/** How long the same step from the same words counts as a possible repeat. */
const OWNER_WORDS_REPEAT_MS = 24 * 60 * 60 * 1000;

const sameStepRule = (a: ApiStepRule, b: ApiStepRule): boolean =>
  a.machineId === b.machineId && a.app === b.app && a.kind === b.kind;

function stepRuleOf(approval: ApprovalRecord): ApiStepRule | null {
  const app = parseStepApprovalArguments(parseApprovalArguments(approval.argumentsJson))?.app;
  return approval.stepKind && app
    ? { machineId: approval.machineId, app, kind: approval.stepKind }
    : null;
}


export function isReservedSettingKey(key: string): boolean {
  return (
    key === RUN_TOKEN_SETTING_KEY ||
    key === REQUIRE_PASSKEY_SETTING_KEY ||
    key.startsWith(RESERVED_SETTING_PREFIX)
  );
}

export const MACHINE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;
export { MEMORY_RETENTION_MS };
export const MEMORY_SUPPRESSED_MESSAGE =
  "The owner had this forgotten. If their latest chat message asks you to remember it again, call memory_save again with owner_request set to their exact words. Otherwise leave it forgotten.";
export const ARCHIVE_RETENTION_SETTING_KEY = "archive_retention";
const MEMORY_SUPPRESSION_KEY_SETTING = "__memory_suppression_key";
const MEMORY_EPOCH_SETTING_PREFIX = "__memory_epoch:";
/** Signed-out sign-in challenges are cheap and never evict registration ones. */
export const MAX_SIGNIN_WEBAUTHN_CHALLENGES = 1000;
/** Each signed-in device can have only a few registration ceremonies in flight. */
export const MAX_REGISTRATION_WEBAUTHN_CHALLENGES_PER_DEVICE = 5;
export const MAX_PASSKEY_CHALLENGES_PER_DEVICE = 10;
/** Open tabs on one device each hold their own key. */
export const MAX_DELEGATIONS_PER_DEVICE = 10;
/** How long a setup-link sign-in may add a passkey without an existing one. */
export const PASSKEY_RECOVERY_TTL_MS = 15 * 60 * 1000;
/** How long a passkey from a setup link cannot remove the ones before it. */
export const PASSKEY_RECOVERY_HOLD_MS = 24 * 60 * 60 * 1000;
/** How long the link from `deploy --reset-passkeys` works after it was made. */
export const PASSKEY_RESET_TTL_MS = 15 * 60 * 1000;
/** Clocks differ a little between the deploying computer and the Hub. */
const PASSKEY_RESET_CLOCK_SLACK_MS = 60 * 1000;
/** How long a removed passkey can come back through Undo. */
export const PASSKEY_RESTORE_MS = 7 * 24 * 60 * 60 * 1000;
/** A device that signs in later still sees changes from this long ago. */
export const PASSKEY_NOTICE_NEW_DEVICE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PASSKEY_NOTICES = 50;
const MAX_PASSKEY_EVENTS_READ = 2000;
const DATA_EXPORTS_KEY = "__data_exports";
const MAX_DATA_EXPORTS_KEPT = 10;
export const MAX_ROUTINES_PER_BOT = 200;
/** The owner can keep push subscriptions on a small number of devices. */
export const MAX_PUSH_SUBSCRIPTIONS = 10;
/** Account-wide hub_settings key for requiring passkeys on approvals and access changes. */
export const REQUIRE_PASSKEY_SETTING_KEY = "require_passkey";
/** One device may re-register its browser subscription a few times. */
export const MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE = 5;
/** Waits after the first busy try, and after every later one. */
export const BUSY_RETRY_MS = 30_000;
export const BUSY_RETRY_LATER_MS = 5 * 60 * 1000;
export const START_RETRY_LIMIT = 3;
export const START_RETRY_MS = 5_000;

export const PLATFORMS: readonly Platform[] = ["macos", "windows", "linux"];
export const MODEL_CONNECTION_KINDS = ["ai_gateway", "chatgpt_legacy", "custom_openai", "opencode_go", "openrouter"] as const;
export type ModelConnectionKind = (typeof MODEL_CONNECTION_KINDS)[number];

export const MODEL_CONNECTION_STATUSES = [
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
export type ModelConnectionStatus = (typeof MODEL_CONNECTION_STATUSES)[number];

export const MEMORY_SCOPES = ["bot", "global"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_KINDS = ["preference", "fact", "convention"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const USAGE_MARK_STATES = ["working", "paused"] as const;
export type UsageMarkState = (typeof USAGE_MARK_STATES)[number];

export const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "cancelled"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export type MachineState = "pending" | "active" | "revoked";

export interface BotRecord {
  id: string;
  name: string;
  themeColor: ThemeColor;
  avatar: ApiBotAvatar;
  personality: string;
  soul: string;
  /** Goes up with every change of `soul`. */
  soulVersion: number;
  /** Titles of soul sections only the owner may change. */
  soulLocks: string[];
  modelConnectionId: string | null;
  modelId: string | null;
  autoMemory: boolean;
  /** "none" disables paired computers; "auto" keeps the existing choice. */
  computerMode: ApiComputerMode;
  pinnedMachineId: string | null;
  /** Per-run token ceiling; null uses the default (250,000 routine, none chat). */
  runTokenLimit: number | null;
  /** Per-run cost ceiling in USD; null uses the default ($2 routine when prices are set). */
  runMoneyLimitUsd: number | null;
  /** Whether the default routine run caps apply. Default true. */
  routineCaps: boolean;
  /** Owner-only Outlaw mode: auto-allows sensitive step and connector approvals. Default false. */
  outlawMode: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SessionRecord {
  id: string;
  botId: string;
  title: string;
  kind: SessionKind;
  archivedAt: number | null;
  lastOpenedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface MachineRecord {
  id: string;
  name: string;
  state: MachineState;
  /** Opaque id of the pairing code that created this machine, when known. */
  pairingId: string | null;
  pubkey: string | null;
  platform: Platform;
  /** `null` means all current and future bots; array is an explicit allowlist. */
  toolsHash: string | null;
  lastSeen: number | null;
  paused: boolean;
  nodeVersion: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface MachineForBot extends MachineRecord {
  lastUsedAt: number | null;
  capabilities: MachineCapabilities;
}

export interface PairingCodeRecord {
  codeHash: string;
  pairingId: string | null;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}

export interface MachineNoteRecord {
  id: string;
  machineId: string;
  authorBotId: string;
  text: string;
  createdAt: number;
  updatedAt: number;
}

export interface UsageMarkRecord {
  machineId: string;
  botId: string;
  sessionId: string;
  runId: string;
  state: UsageMarkState;
  summary: string | null;
  updatedAt: number;
}

export interface MachineAgentUsageRecord extends ApiMachineAgentUsage {
  machineId: string;
}

export interface MachineReportRecord {
  machineId: string;
  agents: AgentUsageId[];
  stats?: MachineSystemStats;
  updatedAt: number;
}

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  botId: string | null;
  kind: MemoryKind;
  text: string;
  canonicalText: string;
  sourceMsgId: string | null;
  sourceSessionId: string | null;
  sourceRunId: string | null;
  author: "bot" | "owner" | null;
  authorBotId: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface MemoryToolWriteResult {
  action: "saved" | "replaced" | "forgotten";
  memory: MemoryRecord;
  replaced: MemoryRecord | null;
  outcomeText: string;
}

export interface DeviceRecord {
  id: string;
  label: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  /** Passkey used for this device's passkey sign-in, if it has been recorded. */
  signInPasskeyId: string | null;
  /** True for devices created before sign-in passkeys were recorded. */
  passkeySignInUnknown: boolean;
  /** Numeric window length for older clients. 0 for both session and trusted. */
  approvalWindowMinutes: ApprovalWindowMinutes;
  /** 0, 5, 15, "session" (page memory) or "trusted" (persistent until logout). */
  approvalWindow: ApprovalWindowChoice;
  /** How a link signed this device in, until its passkey step is done. */
  passkeyStep: "setup" | "invite" | null;
  /** Setup-link right to add one passkey without an existing one. */
  passkeyRecoveryUntil: number | null;
  /** The device whose invite let this one in. */
  invitedByDeviceId: string | null;
}

/** How a browser signs in. The Hub uses up the code and saves the device at once. */
export type DeviceSignInMethod =
  | { kind: "setup"; codeHash: string }
  | { kind: "invite"; codeHash: string }
  | { kind: "passkey"; passkeyId: string; counter: number };

export interface PasskeyRemovalChoice {
  /** Exactly the passkeys that belonged to the device when the owner chose. */
  passkeyIds: readonly string[];
  /** Device ids the owner was shown as known users, keyed by passkey id. */
  knownUsedBy: Readonly<Record<string, readonly string[]>>;
}

/**
 * Everything that touches passkeys. Each one needs a fresh passkey check bound
 * to exactly this value; see HubStore.applyPasskeyChange for the one guard.
 * Adding the very first passkey and setup-link recovery are the only ways
 * around it, in HubStore.addPasskeyWithoutCheck.
 */
export type PasskeyChange =
  | { kind: "add"; passkey: NewPasskey }
  /** `targetDeviceId` is set when a whole device is removed or signs out. */
  | { kind: "remove"; passkeyIds: string[]; targetDeviceId: string | null }
  /** Signs out exactly these devices and keeps the passkeys they added. */
  | { kind: "sign-out"; deviceIds: string[] }
  | { kind: "approval-window"; minutes: ApprovalWindowMinutes }
  | { kind: "approval-window"; window: typeof APPROVAL_WINDOW_SESSION | typeof APPROVAL_WINDOW_TRUSTED }
  /** Reverses one recorded change; see HubStore.undoPasskeyEvent. */
  | ({ kind: "undo"; noticeId: string } & PasskeyUndoScope)
  /** Changes nothing by itself: one of the passkeys works on this device. */
  | { kind: "check" };

/** What the owner was told an undo takes away. */
export interface PasskeyUndoScope {
  passkeyIds: string[];
  deviceIds: string[];
}

export interface PasskeyChangeProof {
  deviceId: string;
  /** What the owner's passkey answered for, read back from the challenge. */
  change: PasskeyChange;
  assertion: VerifiedAssertion;
}

export interface PasskeyChangeResult {
  added: PasskeyRecord | null;
  removed: PasskeyRecord[];
  /** Devices this change signed out; their open streams must close. */
  signedOut: string[];
  device: DeviceRecord;
}

/** One passkey change or setup-link sign-in, kept for every device to see. */
/** One full export, kept in `hub_settings` so every device can be told. */
interface DataExportRecord {
  id: string;
  at: number;
  deviceId: string;
  deviceLabel: string;
  /** Devices that closed the notice. */
  dismissedBy: string[];
}

export interface PasskeyEventRecord {
  id: string;
  seq: number;
  /** Exports are kept apart: see `DataExportRecord`. */
  kind: Exclude<ApiPasskeyNoticeKind, "data-export">;
  passkeyId: string | null;
  passkeyName: string | null;
  deviceId: string;
  deviceLabel: string;
  recovery: boolean;
  /** Setting up an empty tinybots: there is nobody to tell. */
  quiet: boolean;
  createdAt: number;
  undoneAt: number | null;
  /** The passkey that confirmed this one, for `added`. */
  vouchedByPasskeyId: string | null;
}

export interface DeviceInviteRecord {
  codeHash: string;
  createdByDeviceId: string;
  expiresAt: number;
  usedAt: number | null;
  createdAt: number;
}

export interface PushSubscriptionRecord {
  id: string;
  deviceId: string;
  endpoint: string;
  origin: string;
  p256dh: string;
  auth: string;
  createdAt: number;
  updatedAt: number;
  lastSentAt: number | null;
}

export type PushDeliveryStatus = "pending" | "sending" | "sent" | "failed" | "dropped";

export interface PushDeliveryRecord {
  approvalId: string;
  subscriptionId: string;
  status: PushDeliveryStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PasskeyRecord {
  id: string;
  credentialId: string;
  publicKey: string;
  deviceId: string;
  name: string;
  counter: number;
  transports: string[];
  createdAt: number;
  lastUsedAt: number | null;
  /** When the setup-link recovery behind this passkey happened, if any. */
  recoveryHoldFrom: number | null;
}

export type WebAuthnChallengePurpose = "register" | "signin";

/** Actions a signed-in device proves with a passkey, one challenge each. */
export type PasskeyChallengePurpose =
  | "approval"
  | "approval-delegation"
  | "passkey-change"
  | "passkey-setting"
  | "access-change"
  | "access-change-nonce";

export interface NewPasskey {
  credentialId: string;
  publicKey: string;
  name: string;
  counter: number;
  transports: string[];
}

export interface ApprovalDelegationRecord {
  id: string;
  deviceId: string;
  passkeyId: string;
  credentialId: string;
  /** Raw P-256 public key, base64url. */
  publicKey: string;
  issuedAt: number;
  /** Only delegations issued under the trusted setting may persist. */
  persistent: boolean;
  /** Epoch ms expiry for timed windows, or null for session and trusted. */
  expiresAt: number | null;
}

/**
 * A proof whose cryptography already passed. Only PasskeyProofService builds
 * one. The store re-checks every row it depends on in the deciding
 * transaction, because crypto is async and rows can change meanwhile.
 */
export type VerifiedApprovalProof =
  | { type: "passkey"; assertion: VerifiedAssertion; argumentsJson: string | null }
  | { type: "delegation"; delegation: ApprovalDelegationRecord; argumentsJson: string | null }
  | { type: "not_required"; argumentsJson: string | null };

/**
 * A proof whose cryptography already passed for one exact access-widening
 * change. Only PasskeyProofService builds one. The store re-checks every row
 * it depends on in the transaction that commits the change.
 */
export type VerifiedAccessProof =
  | {
      type: "passkey";
      deviceId: string;
      changeDigest: string;
      assertion: VerifiedAssertion;
    }
  | {
      type: "delegation";
      deviceId: string;
      changeDigest: string;
      delegation: ApprovalDelegationRecord;
    }
  | {
      type: "not_required";
      deviceId: string;
      changeDigest: string;
    };

export interface WebAuthnChallengeRecord {
  id: string;
  challenge: string;
  purpose: WebAuthnChallengePurpose;
  deviceId: string | null;
  expiresAt: number;
  createdAt: number;
}

export interface ModelConnectionRecord {
  id: string;
  kind: ModelConnectionKind;
  label: string;
  configJson: string;
  hasSecret: boolean;
  status: ModelConnectionStatus;
  updatedAt: number;
}

export type ChatGptDeviceLoginRecordStatus =
  | "pending"
  | "connected"
  | "expired"
  | "failed"
  | "cancelled";

export interface ChatGptDeviceLoginRecord {
  generation: number;
  status: ChatGptDeviceLoginRecordStatus;
  deviceAuthId: string;
  userCode: string;
  verificationUri: string;
  intervalMs: number;
  expiresAt: number;
  message: string | null;
  updatedAt: number;
}

export interface RoutineRecord {
  id: string;
  botId: string;
  sessionId: string | null;
  runIn: ApiRoutineRunIn;
  name: string;
  scheduleCron: string;
  schedule: ApiRoutineSchedule | null;
  timezone: string;
  prompt: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastOutcome: ApiRoutineOutcome | null;
  lastReason: string | null;
  createdAt: number;
  cancelledAt: number | null;
  missedAt: number | null;
  /** Who wrote the current prompt. Null when it is from before this was recorded. */
  promptAuthor: "bot" | "owner" | null;
}

export function formatBoundScheduledTasksError(routines: readonly Pick<RoutineRecord, "name">[]): string {
  const names = routines.map((routine) => `"${routine.name}"`).join(", ");
  const noun = routines.length === 1 ? "task" : "tasks";
  const pronoun = routines.length === 1 ? "it" : "them";
  return `This chat has ${routines.length} active scheduled ${noun} (${names}). Confirm archiving to delete ${pronoun}.`;
}

export interface ArchiveSessionResult {
  session: SessionRecord;
  deletedRoutines: RoutineRecord[];
}

export type RoutineOccurrenceStatus =
  | "pending"
  | "waiting_busy"
  | "retrying"
  | "started"
  | "finished"
  | "failed"
  | "skipped"
  | "skipped_machine_offline";

export interface RoutineOccurrenceRecord {
  occurrenceKey: string;
  routineId: string;
  botId: string;
  scheduledFor: number;
  status: RoutineOccurrenceStatus;
  reason: string | null;
  runId: string | null;
  attempts: number;
  firstAttemptAt: number;
  retryAt: number | null;
  updatedAt: number;
}

export interface RoutineToolWriteResult {
  action: "created" | "updated" | "deleted";
  routine: RoutineRecord | null;
  routineId: string;
  outcomeText: string;
  replayed: boolean;
}

type RoutineToolCallRow = {
  call_id: string;
  run_id: string;
  bot_id: string;
  session_id: string;
  request_key: string;
  action: string;
  routine_id: string;
  outcome_text: string;
  created_at: number;
} & Record<string, SqlStorageValue>;

export type ApprovalKind = "computer" | "connector" | "soul" | "step";
export type ApprovalClosedReason = NonNullable<ApiApproval["closedReason"]>;

export interface ApprovalRecord {
  id: string;
  runId: string;
  botId: string;
  machineId: string;
  toolName: string;
  argsSummary: string;
  status: ApprovalStatus;
  decisionBy: string | null;
  createdAt: number;
  resolvedAt: number | null;
  kind: ApprovalKind;
  connectorId: string | null;
  connectorName: string | null;
  connectorHost: string | null;
  sessionId: string | null;
  callId: string | null;
  argumentsJson: string | null;
  decision: ApiApprovalDecision | null;
  expiresAt: number | null;
  /** The device that answered, and how an allow was proven. */
  decisionDeviceId: string | null;
  decisionDeviceLabel: string | null;
  /**
   * `owner_words`: the owner's own message ordered this step (only for steps).
   * `outlaw_mode`: auto-approved because the bot's Outlaw mode was enabled.
   */
  proofType: "passkey" | "delegation" | "not_required" | "owner_words" | "outlaw_mode" | null;
  proofCredentialId: string | null;
  /** Set when an upgrade, not a person, closed it. */
  closedReason: ApprovalClosedReason | null;
  /** Ask-first step fields (present when `kind === "step"`). */
  stepKind: StepKind | null;
  stepGrantExpiresAt: number | null;
  stepGrantUsedAt: number | null;
  stepGrantCallId: string | null;
  stepGrantResult: StepApprovalResult | null;
  stepGrantSawUnknown: boolean;
}

export interface ActionRecord {
  callId: string;
  runId: string;
  botId: string;
  machineId: string;
  origin: Origin;
  toolName: string;
  status: string;
  durationMs: number | null;
  resultJson: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface UsageReservationRecord {
  runId: string;
  botId: string;
  tokens: number;
  costUsd: number | null;
  hasCost: boolean;
  /** True for an admission estimate; cleared once actual usage is observed. */
  estimated: boolean;
  updatedAt: number;
}

export interface UsageRecord {
  id: string;
  dayUtc: string;
  botId: string;
  runId: string | null;
  connectionKind: ModelConnectionKind;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  estimatedCostUsd: number;
  /** Cost reported by the model service, never a catalog guess. */
  reportedCostUsd: number | null;
  origin: Origin;
  createdAt: number;
}

export interface UsageNoticeRecord {
  id: string;
  dayLocal: string;
  timezone: string;
  level: "80" | "100";
  threshold: number;
  kind: "tokens" | "money";
  usedAmount: number;
  limitAmount: number;
  createdAt: number;
  acknowledgedAt: number | null;
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  estimatedCostUsd: number;
  recordCount: number;
}

export interface HubStoreOptions {
  now?: () => number;
  transactionSync?: <T>(fn: () => T) => T;
  forceFtsFallback?: boolean;
}

type BotRow = {
  id: string;
  name: string;
  theme_color: string;
  avatar: string;
  personality: string;
  soul: string;
  soul_version: number;
  soul_locks: string;
  model_connection_id: string | null;
  model_id: string | null;
  auto_memory: number;
  computer_mode: string;
  pinned_machine_id: string | null;
  run_token_limit: number | null;
  run_money_limit_usd: number | null;
  routine_caps: number;
  outlaw_mode: number;
  created_at: number;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type SoulVersionRow = {
  bot_id: string;
  version: number;
  soul: string;
  locks_json: string;
  author: SoulAuthor | null;
  restored_from: number | null;
  change_id: string | null;
  created_at: number;
};

/** Versions kept per bot, and versions in one page of history. */
export const SOUL_HISTORY_LIMIT = 200;
const SOUL_HISTORY_PAGE = 20;
const SOUL_STALE_MESSAGE = "The soul changed since you opened it. Nothing was saved.";

function toSoulVersion(row: SoulVersionRow): ApiSoulVersion {
  return {
    version: row.version,
    soul: row.soul,
    locks: JSON.parse(row.locks_json) as string[],
    author: row.author,
    restoredFrom: row.restored_from,
    changeId: row.change_id,
    at: row.created_at,
  };
}

type SessionRow = {
  id: string;
  bot_id: string;
  title: string;
  kind: string;
  archived_at: number | null;
  last_opened_at: number;
  created_at: number;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type MachineRow = {
  id: string;
  name: string;
  state: string;
  pairing_id: string | null;
  pubkey: string | null;
  platform: string;
  bots: string | null;
  tools_hash: string | null;
  last_seen: number | null;
  paused: number;
  node_version: string | null;
  created_at: number;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type MachineForBotRow = MachineRow & { last_used_at: number | null };

type PairingCodeRow = {
  code_hash: string;
  pairing_id: string | null;
  expires_at: number;
  used_at: number | null;
  created_at: number;
} & Record<string, SqlStorageValue>;

type MachineNoteRow = {
  id: string;
  machine_id: string;
  author_bot_id: string;
  text: string;
  created_at: number;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type UsageMarkRow = {
  machine_id: string;
  bot_id: string;
  session_id: string;
  run_id: string;
  state: string;
  summary: string | null;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type MachineAgentUsageRow = {
  machine_id: string;
  agent_id: string;
  ready: string;
  status: string;
  remaining_pct: number | null;
  used_tokens: number | null;
  reset_at: number | null;
  source: string;
  confidence: string;
  watching: number;
  measured_at: number;
} & Record<string, SqlStorageValue>;

type MemoryRow = {
  id: string;
  scope: string;
  bot_id: string | null;
  kind: string;
  text: string;
  canonical_text: string;
  source_msg_id: string | null;
  source_session_id: string | null;
  source_run_id: string | null;
  author: string | null;
  author_bot_id: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
} & Record<string, SqlStorageValue>;

type MemoryToolCallRow = {
  call_id: string;
  run_id: string;
  bot_id: string;
  session_id: string;
  request_key: string;
  action: string;
  memory_id: string;
  replaced_id: string | null;
  outcome_text: string;
  created_at: number;
} & Record<string, SqlStorageValue>;

type DeviceRow = {
  id: string;
  label: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  sign_in_passkey_id: string | null;
  passkey_signin_unknown: number;
  approval_window_minutes: number;
  approval_window_mode: string;
  approval_window_persistent: number;
  passkey_step: string | null;
  passkey_recovery_until: number | null;
  invited_by_device_id: string | null;
} & Record<string, SqlStorageValue>;

type PasskeyRow = {
  id: string;
  credential_id: string;
  public_key: string;
  device_id: string;
  name: string;
  counter: number;
  transports: string;
  created_at: number;
  last_used_at: number | null;
  recovery_hold_from: number | null;
} & Record<string, SqlStorageValue>;

type RemovedPasskeyRow = PasskeyRow & { removed_at: number };

type PasskeyEventRow = {
  id: string;
  seq: number;
  kind: string;
  passkey_id: string | null;
  passkey_name: string | null;
  device_id: string;
  device_label: string;
  recovery: number;
  quiet: number;
  created_at: number;
  undone_at: number | null;
  vouched_by_passkey_id: string | null;
} & Record<string, SqlStorageValue>;

type WebAuthnChallengeRow = {
  id: string;
  challenge: string;
  purpose: string;
  device_id: string | null;
  expires_at: number;
  created_at: number;
} & Record<string, SqlStorageValue>;

type PasskeyChallengeRow = {
  id: string;
  challenge: string;
  purpose: string;
  device_id: string;
  subject_json: string;
  expires_at: number;
  created_at: number;
} & Record<string, SqlStorageValue>;

type ApprovalDelegationRow = {
  persistent: number;
  id: string;
  device_id: string;
  passkey_id: string;
  credential_id: string;
  public_key: string;
  issued_at: number;
  expires_at: number | null;
} & Record<string, SqlStorageValue>;

type DeviceInviteRow = {
  code_hash: string;
  created_by_device_id: string;
  expires_at: number;
  used_at: number | null;
  created_at: number;
} & Record<string, SqlStorageValue>;

type PushSubscriptionRow = {
  id: string;
  device_id: string;
  endpoint: string;
  origin: string;
  p256dh: string;
  auth: string;
  created_at: number;
  updated_at: number;
  last_sent_at: number | null;
} & Record<string, SqlStorageValue>;

type PushDeliveryRow = {
  approval_id: string;
  subscription_id: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type ModelConnectionRow = {
  id: string;
  kind: string;
  label: string;
  config_json: string;
  encrypted_secret: string | null;
  status: string;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type ChatGptDeviceLoginRow = {
  id: number;
  generation: number;
  status: string;
  device_auth_id: string;
  user_code: string;
  verification_uri: string;
  interval_ms: number;
  expires_at: number;
  message: string | null;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type RoutineRow = {
  id: string;
  bot_id: string;
  session_id: string | null;
  run_in: string | null;
  name: string;
  schedule_cron: string;
  schedule_json: string | null;
  timezone: string;
  prompt: string;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string | null;
  last_outcome: string | null;
  last_reason: string | null;
  created_at: number;
  cancelled_at: number | null;
  cancelled_enabled: number | null;
  missed_at: number | null;
  prompt_author: string | null;
} & Record<string, SqlStorageValue>;

type RoutineOccurrenceRow = {
  occurrence_key: string;
  routine_id: string;
  bot_id: string;
  scheduled_for: number;
  status: string;
  reason: string | null;
  run_id: string | null;
  attempts: number;
  first_attempt_at: number;
  retry_at: number | null;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type ApprovalRow = {
  id: string;
  run_id: string;
  bot_id: string;
  machine_id: string;
  tool_name: string;
  args_summary: string;
  status: string;
  decision_by: string | null;
  created_at: number;
  resolved_at: number | null;
  kind: string | null;
  connector_id: string | null;
  connector_name: string | null;
  session_id: string | null;
  call_id: string | null;
  arguments_json: string | null;
  decision: string | null;
  expires_at: number | null;
  decision_device_id: string | null;
  proof_type: string | null;
  proof_credential_id: string | null;
  closed_reason: string | null;
  step_kind: string | null;
  step_grant_expires_at: number | null;
  step_grant_used_at: number | null;
  step_grant_call_id: string | null;
  step_grant_result: string | null;
  step_grant_saw_unknown: number | null;
} & Record<string, SqlStorageValue>;

type ActionRow = {
  call_id: string;
  run_id: string;
  bot_id: string;
  machine_id: string;
  origin: string;
  tool_name: string;
  status: string;
  duration_ms: number | null;
  result_json: string | null;
  created_at: number;
  updated_at: number;
} & Record<string, SqlStorageValue>;

type UsageRow = {
  id: string;
  day_utc: string;
  bot_id: string;
  run_id: string | null;
  connection_kind: string;
  model_id: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  estimated_cost_usd: number;
  reported_cost_usd: number | null;
  origin: string;
  created_at: number;
} & Record<string, SqlStorageValue>;

type UsageNoticeRow = {
  id: string;
  day_local: string;
  timezone: string;
  level: string;
  threshold: number;
  kind: string;
  used_amount: number;
  limit_amount: number;
  created_at: number;
  acknowledged_at: number | null;
} & Record<string, SqlStorageValue>;

export function newId(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, "")}`;
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

function isThemeColor(value: string): value is ThemeColor {
  return (THEME_COLORS as readonly string[]).includes(value);
}

const VALID_BOT_AVATARS: ReadonlySet<string> = new Set(API_BOT_AVATARS);

function isBotAvatar(value: string): value is ApiBotAvatar {
  return VALID_BOT_AVATARS.has(value);
}

export function isValidMachineName(name: string): boolean {
  return MACHINE_NAME_PATTERN.test(name);
}

export function normalizeCanonicalMemory(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.!?,;:]+$/u, "");
}

export interface MemoryBatchChange {
  action: "added" | "updated" | "removed";
  memory: MemoryRecord | null;
  previous: MemoryRecord | null;
  evidence: DreamEvidence[];
  /** Nothing touched these memories since, so Undo can put this change back. */
  current: boolean;
}

export interface MemoryBatchRecord {
  id: string;
  botId: string;
  modelId: string;
  messageCount: number;
  through: DreamCursor;
  createdAt: number;
  undoneAt: number | null;
  /** Changes that Undo left alone. */
  undoKept: number;
  changes: MemoryBatchChange[];
}

/** What a Dream starts from. `version` changes when a memory does. */
export interface DreamBase {
  soul: DreamSoul;
  memories: MemoryRecord[];
  version: string;
  forgotten: DreamForgotten;
}

/** `refused` counts the changes that were left out. It is missing when there are none. */
export type DreamCommit = (
  | { status: "committed"; batch: MemoryBatchRecord }
  | { status: "empty" | "stale" | "off" }
) & { refused?: ApiDreamRefusals };

/** Why the Hub would not save a change. */
const DREAM_REFUSAL_OF: Partial<Record<string, ApiDreamRefusal>> = {
  memory_duplicate: "duplicate",
  memory_suppressed: "forgotten",
  memory_limit: "full",
  memory_secret: "secret",
};

type MemoryBatchRow = Record<string, string | number | null> & {
  id: string;
  bot_id: string;
  through_at: number;
  through_id: string;
  message_count: number;
  model_id: string;
  created_at: number;
  undone_at: number | null;
  undo_kept: number | null;
};

type MemorySuppressionReason = "bot_forget" | "owner_delete";

function memoryScopeKey(scope: "bot" | "global", botId: string | null): string {
  return scope === "global" ? "global" : `bot:${botId}`;
}

function normalizeComputerMode(value: unknown): ApiComputerMode {
  if (typeof value === "string" && (API_COMPUTER_MODES as readonly string[]).includes(value)) {
    return value as ApiComputerMode;
  }
  throw new HubError("invalid_setting", "computerMode must be 'auto' or 'none'");
}

function normalizeSessionKind(value: unknown): SessionKind {
  if (value === undefined) return "chat";
  if (typeof value === "string" && (SESSION_KINDS as readonly string[]).includes(value)) {
    return value as SessionKind;
  }
  throw new HubError("invalid_setting", "session kind must be 'chat' or 'work'");
}

export function normalizeArchiveRetention(input: unknown): ApiArchiveRetentionSettings {
  const message = `retentionDays must be an integer from ${MIN_ARCHIVE_RETENTION_DAYS} to ${MAX_ARCHIVE_RETENTION_DAYS}, or null for never`;
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) ||
    !Object.hasOwn(input, "retentionDays")
  ) {
    throw new HubError("invalid_setting", message);
  }
  const { retentionDays } = input as Record<string, unknown>;
  if (retentionDays === null) return { retentionDays };
  if (
    typeof retentionDays !== "number" ||
    !Number.isInteger(retentionDays) ||
    retentionDays < MIN_ARCHIVE_RETENTION_DAYS ||
    retentionDays > MAX_ARCHIVE_RETENTION_DAYS
  ) {
    throw new HubError("invalid_setting", message);
  }
  return { retentionDays };
}

function storedArchiveRetention(input: unknown): ApiArchiveRetentionSettings {
  try {
    return normalizeArchiveRetention(input);
  } catch {
    return { retentionDays: DEFAULT_ARCHIVE_RETENTION_DAYS };
  }
}

/** A stored kind this version does not know must never pass for a chat. */
function storedSessionKind(value: string): SessionKind {
  if ((SESSION_KINDS as readonly string[]).includes(value)) return value as SessionKind;
  throw new Error("stored session kind is unknown");
}

function normalizeRunTokenLimit(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1) {
    throw new HubError("invalid_setting", "runTokenLimit must be a positive integer or null");
  }
  return value;
}

function normalizeRunMoneyLimit(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new HubError("invalid_setting", "runMoneyLimitUsd must be a positive number or null");
  }
  return value;
}

function rowToBot(row: BotRow): BotRecord {
  return {
    id: row.id,
    name: row.name,
    themeColor: row.theme_color as ThemeColor,
    avatar: isBotAvatar(row.avatar) ? row.avatar : "auto",
    personality: row.personality ?? DEFAULT_BOT_PERSONALITY,
    soul: row.soul || DEFAULT_BOT_SOUL,
    soulVersion: row.soul_version,
    soulLocks: JSON.parse(row.soul_locks ?? "[]") as string[],
    modelConnectionId: row.model_connection_id,
    modelId: row.model_id,
    autoMemory: row.auto_memory === 1,
    computerMode: row.computer_mode === "none" ? "none" : "auto",
    pinnedMachineId: row.pinned_machine_id,
    runTokenLimit: row.run_token_limit ?? null,
    runMoneyLimitUsd: row.run_money_limit_usd ?? null,
    routineCaps: row.routine_caps !== 0,
    outlawMode: row.outlaw_mode === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    title: row.title,
    kind: storedSessionKind(row.kind),
    archivedAt: row.archived_at ?? null,
    lastOpenedAt: row.last_opened_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMachine(row: MachineRow): MachineRecord {
  return {
    id: row.id,
    name: row.name,
    state: row.state as MachineState,
    pairingId: row.pairing_id ?? null,
    pubkey: row.pubkey,
    platform: row.platform as Platform,
    toolsHash: row.tools_hash,
    lastSeen: row.last_seen,
    paused: row.paused === 1,
    nodeVersion: row.node_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToPairingCode(row: PairingCodeRow): PairingCodeRecord {
  return {
    codeHash: row.code_hash,
    pairingId: row.pairing_id ?? null,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    createdAt: row.created_at,
  };
}

function rowToMachineNote(row: MachineNoteRow): MachineNoteRecord {
  return {
    id: row.id,
    machineId: row.machine_id,
    authorBotId: row.author_bot_id,
    text: row.text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToUsageMark(row: UsageMarkRow): UsageMarkRecord {
  return {
    machineId: row.machine_id,
    botId: row.bot_id,
    sessionId: row.session_id,
    runId: row.run_id,
    state: row.state as UsageMarkState,
    summary: row.summary,
    updatedAt: row.updated_at,
  };
}

function rowToMachineAgentUsage(
  row: MachineAgentUsageRow,
  now: number,
): MachineAgentUsageRecord {
  const expiredExhausted =
    row.status === "exhausted" && row.reset_at !== null && row.reset_at <= now;
  return {
    machineId: row.machine_id,
    agentId: row.agent_id as AgentUsageId,
    ready: row.ready as AgentUsageReady,
    status: expiredExhausted ? "unknown" : (row.status as AgentUsageStatus),
    remainingPct: expiredExhausted ? null : row.remaining_pct,
    usedTokens: row.used_tokens,
    resetAt: expiredExhausted ? null : row.reset_at,
    source: row.source as AgentUsageSource,
    confidence: row.confidence as AgentUsageConfidence,
    watching: row.watching === 1,
    measuredAt: row.measured_at,
  };
}

function rowToMemory(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    botId: row.bot_id,
    kind: row.kind as MemoryKind,
    text: row.text,
    canonicalText: row.canonical_text,
    sourceMsgId: row.source_msg_id,
    sourceSessionId: row.source_session_id ?? null,
    sourceRunId: row.source_run_id ?? null,
    author: row.author === "bot" || row.author === "owner" ? row.author : null,
    authorBotId: row.author_bot_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function rowToDevice(row: DeviceRow): DeviceRecord {
  return {
    id: row.id,
    label: row.label,
    tokenHash: row.token_hash,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    signInPasskeyId: row.sign_in_passkey_id,
    passkeySignInUnknown: row.passkey_signin_unknown === 1,
    // An unexpected value falls back to the strictest choice.
    approvalWindowMinutes:
      row.approval_window_mode === "session"
        ? 0
        : isApprovalWindowMinutes(row.approval_window_minutes)
          ? row.approval_window_minutes
          : 0,
    approvalWindow:
      row.approval_window_mode === "session"
        ? row.approval_window_persistent === 1
          ? APPROVAL_WINDOW_TRUSTED
          : APPROVAL_WINDOW_SESSION
        : row.approval_window_mode === "timed" && isApprovalWindowMinutes(row.approval_window_minutes)
          ? row.approval_window_minutes
          : 0,
    passkeyStep:
      row.passkey_step === "setup" || row.passkey_step === "invite" ? row.passkey_step : null,
    passkeyRecoveryUntil: row.passkey_recovery_until ?? null,
    invitedByDeviceId: row.invited_by_device_id ?? null,
  };
}

function rowToPushSubscription(row: PushSubscriptionRow): PushSubscriptionRecord {
  return {
    id: row.id,
    deviceId: row.device_id,
    endpoint: row.endpoint,
    origin: row.origin,
    p256dh: row.p256dh,
    auth: row.auth,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSentAt: row.last_sent_at,
  };
}

function rowToPushDelivery(row: PushDeliveryRow): PushDeliveryRecord {
  return {
    approvalId: row.approval_id,
    subscriptionId: row.subscription_id,
    status: row.status as PushDeliveryStatus,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToPasskey(row: PasskeyRow): PasskeyRecord {
  let transports: string[] = [];
  try {
    const parsed = JSON.parse(row.transports) as unknown;
    if (Array.isArray(parsed)) {
      transports = parsed.filter((value): value is string => typeof value === "string");
    }
  } catch {
    // Stored transports are only a UI/authenticator hint; ignore bad JSON.
  }
  return {
    id: row.id,
    credentialId: row.credential_id,
    publicKey: row.public_key,
    deviceId: row.device_id,
    name: row.name,
    counter: row.counter,
    transports,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    recoveryHoldFrom: row.recovery_hold_from ?? null,
  };
}

function rowToPasskeyEvent(row: PasskeyEventRow): PasskeyEventRecord {
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind as PasskeyEventRecord["kind"],
    passkeyId: row.passkey_id,
    passkeyName: row.passkey_name,
    deviceId: row.device_id,
    deviceLabel: row.device_label,
    recovery: row.recovery === 1,
    quiet: row.quiet === 1,
    createdAt: row.created_at,
    undoneAt: row.undone_at,
    vouchedByPasskeyId: row.vouched_by_passkey_id,
  };
}

function inRecoveryHold(passkey: PasskeyRecord, now: number): boolean {
  const from = passkey.recoveryHoldFrom;
  return from !== null && now < from + PASSKEY_RECOVERY_HOLD_MS;
}

/**
 * A passkey from a stolen setup link must not lock the owner out before the
 * notice reaches them. For a day it cannot remove any passkey that was there
 * before the recovery. Passkeys it vouches for or restores carry the same
 * hold, so it cannot get around this with a helper.
 */
function heldBack(by: PasskeyRecord, target: PasskeyRecord, now: number): boolean {
  const from = by.recoveryHoldFrom;
  if (from === null || !inRecoveryHold(by, now) || target.id === by.id) return false;
  const cameWithRecovery = target.createdAt === from && target.recoveryHoldFrom === from;
  return target.createdAt <= from && !cameWithRecovery;
}

function rowToDelegation(row: ApprovalDelegationRow): ApprovalDelegationRecord {
  return {
    persistent: row.persistent === 1,
    id: row.id,
    deviceId: row.device_id,
    passkeyId: row.passkey_id,
    credentialId: row.credential_id,
    publicKey: row.public_key,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
  };
}

function rowToWebAuthnChallenge(row: WebAuthnChallengeRow): WebAuthnChallengeRecord {
  return {
    id: row.id,
    challenge: row.challenge,
    purpose: row.purpose as WebAuthnChallengePurpose,
    deviceId: row.device_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

function rowToDeviceInvite(row: DeviceInviteRow): DeviceInviteRecord {
  return {
    codeHash: row.code_hash,
    createdByDeviceId: row.created_by_device_id,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    createdAt: row.created_at,
  };
}

function rowToModelConnection(row: ModelConnectionRow): ModelConnectionRecord {
  return {
    id: row.id,
    kind: row.kind as ModelConnectionKind,
    label: row.label,
    configJson: row.config_json,
    hasSecret: row.encrypted_secret !== null,
    status: row.status as ModelConnectionStatus,
    updatedAt: row.updated_at,
  };
}

function rowToChatGptDeviceLogin(row: ChatGptDeviceLoginRow): ChatGptDeviceLoginRecord {
  return {
    generation: row.generation,
    status: row.status as ChatGptDeviceLoginRecordStatus,
    deviceAuthId: row.device_auth_id,
    userCode: row.user_code,
    verificationUri: row.verification_uri,
    intervalMs: row.interval_ms,
    expiresAt: row.expires_at,
    message: row.message,
    updatedAt: row.updated_at,
  };
}

function rowToRoutine(row: RoutineRow): RoutineRecord {
  const lastOutcome =
    row.last_outcome === "finished" ||
    row.last_outcome === "failed" ||
    row.last_outcome === "skipped" ||
    row.last_outcome === "skipped_machine_offline"
      ? row.last_outcome
      : null;
  return {
    id: row.id,
    botId: row.bot_id,
    sessionId: row.session_id,
    runIn: row.run_in === "origin-chat" ? "origin-chat" : "own-chat",
    name: row.name,
    scheduleCron: row.schedule_cron,
    schedule:
      parseStoredSchedule(row.schedule_json ?? null) ??
      parseLegacyCron(row.schedule_cron),
    timezone: row.timezone ?? "UTC",
    prompt: row.prompt,
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastOutcome,
    lastReason: row.last_reason ?? null,
    createdAt: row.created_at,
    cancelledAt: row.cancelled_at ?? null,
    missedAt: row.missed_at ?? null,
    promptAuthor:
      row.prompt_author === "bot" || row.prompt_author === "owner" ? row.prompt_author : null,
  };
}

function rowToRoutineOccurrence(row: RoutineOccurrenceRow): RoutineOccurrenceRecord {
  return {
    occurrenceKey: row.occurrence_key,
    routineId: row.routine_id,
    botId: row.bot_id,
    scheduledFor: row.scheduled_for,
    status: row.status as RoutineOccurrenceStatus,
    reason: row.reason,
    runId: row.run_id,
    attempts: row.attempts,
    firstAttemptAt: row.first_attempt_at,
    retryAt: row.retry_at,
    updatedAt: row.updated_at,
  };
}

function rowToApproval(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    runId: row.run_id,
    botId: row.bot_id,
    machineId: row.machine_id,
    toolName: row.tool_name,
    argsSummary: row.args_summary,
    status: row.status as ApprovalStatus,
    decisionBy: row.decision_by,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    kind:
      row.kind === "connector" || row.kind === "soul" || row.kind === "step"
        ? row.kind
        : "computer",
    connectorId: row.connector_id ?? null,
    connectorName: row.connector_name ?? null,
    connectorHost: null,
    sessionId: row.session_id ?? null,
    callId: row.call_id ?? null,
    argumentsJson: row.arguments_json ?? null,
    decision:
      row.decision === "allow_once" || row.decision === "always_allow" || row.decision === "deny"
        ? row.decision
        : null,
    expiresAt: row.expires_at ?? null,
    decisionDeviceId: row.decision_device_id ?? null,
    decisionDeviceLabel: null,
    proofType:
      row.proof_type === "passkey" ||
      row.proof_type === "delegation" ||
      row.proof_type === "not_required" ||
      row.proof_type === "owner_words" ||
      row.proof_type === "outlaw_mode"
        ? row.proof_type
        : null,
    proofCredentialId: row.proof_credential_id ?? null,
    closedReason:
      row.closed_reason === "before-passkeys" || row.closed_reason === "passkey-reset"
        ? row.closed_reason
        : null,
    stepKind: isStepKind(row.step_kind) ? row.step_kind : null,
    stepGrantExpiresAt:
      typeof row.step_grant_expires_at === "number" ? row.step_grant_expires_at : null,
    stepGrantUsedAt:
      typeof row.step_grant_used_at === "number" ? row.step_grant_used_at : null,
    stepGrantCallId: row.step_grant_call_id ?? null,
    stepGrantResult:
      row.step_grant_result === "used" ||
      row.step_grant_result === "unused" ||
      row.step_grant_result === "unknown" ||
      row.step_grant_result === "cancelled" ||
      row.step_grant_result === "expired" ||
      row.step_grant_result === "denied"
        ? row.step_grant_result
        : null,
    stepGrantSawUnknown: row.step_grant_saw_unknown === 1,
  };
}

function rowToAction(row: ActionRow): ActionRecord {
  return {
    callId: row.call_id,
    runId: row.run_id,
    botId: row.bot_id,
    machineId: row.machine_id,
    origin: row.origin as Origin,
    toolName: row.tool_name,
    status: row.status,
    durationMs: row.duration_ms,
    resultJson: row.result_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToUsage(row: UsageRow): UsageRecord {
  return {
    id: row.id,
    dayUtc: row.day_utc,
    botId: row.bot_id,
    runId: row.run_id,
    connectionKind: row.connection_kind as ModelConnectionKind,
    modelId: row.model_id,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedTokens: row.cached_tokens,
    estimatedCostUsd: row.estimated_cost_usd,
    reportedCostUsd: row.reported_cost_usd ?? null,
    origin: row.origin === "routine" ? "routine" : "chat",
    createdAt: row.created_at,
  };
}

function rowToUsageNotice(row: UsageNoticeRow): UsageNoticeRecord {
  return {
    id: row.id,
    dayLocal: row.day_local,
    timezone: row.timezone,
    level: row.level === "100" ? "100" : "80",
    threshold: row.threshold,
    kind: row.kind === "money" ? "money" : "tokens",
    usedAmount: row.used_amount,
    limitAmount: row.limit_amount,
    createdAt: row.created_at,
    acknowledgedAt: row.acknowledged_at ?? null,
  };
}

export class HubStore {
  private readonly now: () => number;
  private readonly transaction: <T>(fn: () => T) => T;
  private readonly forceFtsFallback: boolean;

  constructor(
    private readonly sql: SqlDatabase,
    options: HubStoreOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.transaction = options.transactionSync ?? (<T>(fn: () => T): T => fn());
    this.forceFtsFallback = options.forceFtsFallback ?? false;
  }

  private tx<T>(fn: () => T): T {
    return this.transaction(fn);
  }

  // -------------------------------------------------------------------------
  // Bots & sessions
  // -------------------------------------------------------------------------

  private validateThemeColor(themeColor: string): ThemeColor {
    if (!isThemeColor(themeColor)) {
      throw new HubError(
        "invalid_theme_color",
        `themeColor must be one of ${THEME_COLORS.join(", ")}`,
      );
    }
    return themeColor;
  }

  private validateAvatar(avatar: string): ApiBotAvatar {
    if (!isBotAvatar(avatar)) {
      throw new HubError("invalid_bot_avatar", `avatar must be one of ${API_BOT_AVATARS.join(", ")}`);
    }
    return avatar;
  }

  private assertBotExists(botId: string): void {
    const rows = this.sql.exec<{ id: string }>("SELECT id FROM bots WHERE id = ?", botId).toArray();
    if (rows.length === 0) {
      throw new HubError("bot_not_found", `bot ${botId} does not exist`);
    }
  }

  private assertModelConnectionExists(connectionId: string): void {
    const rows = this.sql
      .exec<{ id: string }>("SELECT id FROM model_connections WHERE id = ?", connectionId)
      .toArray();
    if (rows.length === 0) {
      throw new HubError(
        "model_connection_not_found",
        `model connection ${connectionId} does not exist`,
      );
    }
  }

  private validatePersonality(value: string): string {
    const personality = value.trim();
    if ([...personality].length > MAX_BOT_PERSONALITY_CHARS) {
      throw new HubError(
        "invalid_bot_personality",
        `bot personality must be at most ${MAX_BOT_PERSONALITY_CHARS} characters`,
      );
    }
    return personality;
  }

  validateSoul(value: string): string {
    const soul = value.trim();
    if (soul.length === 0 || [...soul].length > MAX_BOT_SOUL_CHARS) {
      throw new HubError(
        "invalid_bot_soul",
        `bot soul must be 1–${MAX_BOT_SOUL_CHARS} characters`,
      );
    }
    return soul;
  }

  createBot(input: {
    id?: string;
    name: string;
    themeColor?: ThemeColor | string;
    avatar?: ApiBotAvatar | string;
    personality?: string;
    soul?: string;
    modelConnectionId?: string | null;
    modelId?: string | null;
    autoMemory?: boolean;
    computerMode?: ApiComputerMode | string;
    runTokenLimit?: number | null;
    runMoneyLimitUsd?: number | null;
    routineCaps?: boolean;
    createdAt?: number;
  }): BotRecord {
    const name = input.name.trim();
    if (name.length === 0 || name.length > MAX_BOT_NAME_CHARS) {
      throw new HubError("invalid_bot_name", `bot name must be 1–${MAX_BOT_NAME_CHARS} characters`);
    }
    const themeColor = this.validateThemeColor(input.themeColor ?? "mint-deep");
    const avatar = this.validateAvatar(input.avatar ?? "auto");
    const personality = this.validatePersonality(
      input.personality === undefined ? DEFAULT_BOT_PERSONALITY : input.personality,
    );
    const soul = this.validateSoul(
      input.soul === undefined || input.soul.trim().length === 0
        ? DEFAULT_BOT_SOUL
        : input.soul,
    );
    if (input.modelConnectionId) {
      this.assertModelConnectionExists(input.modelConnectionId);
    }
    const computerMode =
      input.computerMode === undefined ? "auto" : normalizeComputerMode(input.computerMode);
    const runTokenLimit = normalizeRunTokenLimit(input.runTokenLimit);
    const runMoneyLimitUsd = normalizeRunMoneyLimit(input.runMoneyLimitUsd);
    const routineCaps = input.routineCaps !== false;
    const id = input.id ?? newId("bot_");
    const timestamp = input.createdAt ?? this.now();
    this.sql.exec(
      `INSERT INTO bots
         (id, name, theme_color, avatar, personality, soul, model_connection_id, model_id,
          auto_memory, computer_mode, pinned_machine_id, run_token_limit,
          run_money_limit_usd, routine_caps, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      id,
      name,
      themeColor,
      avatar,
      personality,
      soul,
      input.modelConnectionId ?? null,
      input.modelId ?? null,
      input.autoMemory === false ? 0 : 1,
      computerMode,
      runTokenLimit,
      runMoneyLimitUsd,
      routineCaps ? 1 : 0,
      timestamp,
      timestamp,
    );
    this.#saveSoul(id, soul, [], {
      author: input.soul?.trim() ? "owner" : "app",
    });
    return this.getBot(id)!;
  }

  /**
   * The only way a soul changes after its bot exists. Every new text gets the
   * next version and one history row; a change of locks alone gets neither.
   */
  #saveSoul(
    botId: string,
    soul: string,
    locks: readonly string[],
    by: { author: SoulAuthor; restoredFrom?: number; changeId?: string },
  ): void {
    const locksJson = JSON.stringify(keptLocks(soul, locks));
    const now = this.now();
    this.sql.exec(
      `UPDATE bots SET soul_version = soul_version + (soul <> ?1), soul = ?1, soul_locks = ?2, updated_at = ?3
        WHERE id = ?4`,
      soul,
      locksJson,
      now,
      botId,
    );
    this.sql.exec(
      `INSERT INTO soul_versions
         (bot_id, version, soul, locks_json, author, restored_from, change_id, created_at)
       SELECT id, soul_version, soul, soul_locks, ?, ?, ?, ? FROM bots WHERE id = ?
       ON CONFLICT (bot_id, version) DO UPDATE SET locks_json = excluded.locks_json`,
      by.author,
      by.restoredFrom ?? null,
      by.changeId ?? null,
      now,
      botId,
    );
    this.sql.exec(
      `DELETE FROM soul_versions WHERE bot_id = ?1
         AND version <= (SELECT soul_version FROM bots WHERE id = ?1) - ?2`,
      botId,
      SOUL_HISTORY_LIMIT,
    );
  }

  /** A bot's own change. The caller has checked it (`DeckStore.applySoulChange`). */
  applyBotSoul(botId: string, soul: string, changeId: string): BotRecord {
    const bot = this.getBot(botId)!;
    this.#saveSoul(botId, this.validateSoul(soul), bot.soulLocks, { author: "bot", changeId });
    return this.getBot(botId)!;
  }

  /** The owner took back the bot's last change. The caller has checked that it is the last. */
  undoBotSoul(botId: string, soul: string, version: number): void {
    const bot = this.getBot(botId)!;
    this.#saveSoul(botId, soul, bot.soulLocks, { author: "owner", restoredFrom: version });
  }

  listSoulVersions(botId: string, before: number | null): ApiSoulHistory {
    const versions = this.sql
      .exec<SoulVersionRow>(
        "SELECT * FROM soul_versions WHERE bot_id = ? AND version < ? ORDER BY version DESC LIMIT ?",
        botId,
        before ?? Number.MAX_SAFE_INTEGER,
        SOUL_HISTORY_PAGE + 1,
      )
      .toArray()
      .map(toSoulVersion);
    const more = versions.length > SOUL_HISTORY_PAGE;
    if (more) versions.pop();
    return { versions, nextBefore: more ? versions.at(-1)!.version : null };
  }

  /**
   * Puts an older soul back as a new version, over the version the owner saw.
   * Locks stay as they are now. A section that comes back has the lock it had then.
   */
  restoreSoul(botId: string, version: number, baseVersion: number): BotRecord | null {
    return this.tx(() => {
      const bot = this.getBot(botId);
      if (!bot) return null;
      if (bot.soulVersion !== baseVersion) throw new HubError("soul_stale", SOUL_STALE_MESSAGE);
      const row = this.sql
        .exec<SoulVersionRow>(
          "SELECT * FROM soul_versions WHERE bot_id = ? AND version = ?",
          botId,
          version,
        )
        .toArray()[0];
      if (!row) return null;
      const old = toSoulVersion(row);
      const locks = locksAfterRestore({ soul: bot.soul, locks: bot.soulLocks }, old);
      this.#saveSoul(botId, old.soul, locks, {
        author: "owner",
        restoredFrom: version,
      });
      return this.getBot(botId)!;
    });
  }

  getBot(botId: string): BotRecord | null {
    const row = this.sql.exec<BotRow>("SELECT * FROM bots WHERE id = ?", botId).toArray()[0];
    return row ? rowToBot(row) : null;
  }

  listBots(): BotRecord[] {
    return this.sql
      .exec<BotRow>("SELECT * FROM bots ORDER BY created_at ASC, rowid ASC")
      .toArray()
      .map(rowToBot);
  }

  updateBot(
    botId: string,
    patch: {
      name?: string;
      themeColor?: ThemeColor | string;
      avatar?: ApiBotAvatar | string;
      personality?: string;
      soul?: string;
      /** The version the new soul was written from; refused when it is not current. */
      baseSoulVersion?: number;
      /** Exactly these sections are locked from now on. Absent: the locks stay as they are. */
      soulLocks?: readonly string[];
      modelConnectionId?: string | null;
      modelId?: string | null;
      autoMemory?: boolean;
      computerMode?: ApiComputerMode | string;
      pinnedMachineId?: string | null;
      runTokenLimit?: number | null;
      runMoneyLimitUsd?: number | null;
      routineCaps?: boolean;
    },
  ): BotRecord {
    const current = this.getBot(botId);
    if (!current) {
      throw new HubError("bot_not_found", `bot ${botId} does not exist`);
    }
    const name = patch.name === undefined ? current.name : patch.name.trim();
    if (name.length === 0 || name.length > MAX_BOT_NAME_CHARS) {
      throw new HubError("invalid_bot_name", `bot name must be 1–${MAX_BOT_NAME_CHARS} characters`);
    }
    const themeColor =
      patch.themeColor === undefined
        ? current.themeColor
        : this.validateThemeColor(patch.themeColor);
    const avatar =
      patch.avatar === undefined ? current.avatar : this.validateAvatar(patch.avatar);
    const personality =
      patch.personality === undefined
        ? current.personality
        : this.validatePersonality(patch.personality);
    const soul =
      patch.soul !== undefined
        ? this.validateSoul(patch.soul)
        : current.soul;
    if (
      patch.soul !== undefined &&
      patch.baseSoulVersion !== undefined &&
      patch.baseSoulVersion !== current.soulVersion &&
      soul !== current.soul
    ) {
      throw new HubError("soul_stale", SOUL_STALE_MESSAGE);
    }
    const modelConnectionId =
      patch.modelConnectionId === undefined ? current.modelConnectionId : patch.modelConnectionId;
    if (modelConnectionId) {
      this.assertModelConnectionExists(modelConnectionId);
    }
    const modelId = patch.modelId === undefined ? current.modelId : patch.modelId;
    const autoMemory = patch.autoMemory === undefined ? current.autoMemory : patch.autoMemory;
    let computerMode =
      patch.computerMode === undefined
        ? current.computerMode
        : normalizeComputerMode(patch.computerMode);
    let pinnedMachineId =
      patch.pinnedMachineId === undefined ? current.pinnedMachineId : patch.pinnedMachineId;
    if (
      patch.pinnedMachineId !== undefined &&
      patch.pinnedMachineId !== null &&
      patch.computerMode === undefined
    ) {
      // Choosing a specific computer switches back from "No computer".
      computerMode = "auto";
    }
    if (computerMode === "none") {
      pinnedMachineId = null;
    }
    if (pinnedMachineId !== null) {
      const machine = this.getMachineRow(pinnedMachineId);
      if (!machine) {
        throw new HubError("machine_not_found", `machine ${pinnedMachineId} does not exist`);
      }
      if (machine.state !== "active") {
        throw new HubError(
          "machine_access_denied",
          `bot ${botId} is not allowed to pin machine ${machine.name}`,
        );
      }
    }
    const runTokenLimit =
      patch.runTokenLimit === undefined
        ? current.runTokenLimit
        : normalizeRunTokenLimit(patch.runTokenLimit);
    const runMoneyLimitUsd =
      patch.runMoneyLimitUsd === undefined
        ? current.runMoneyLimitUsd
        : normalizeRunMoneyLimit(patch.runMoneyLimitUsd);
    const routineCaps = patch.routineCaps === undefined ? current.routineCaps : patch.routineCaps;
    const updatedAt = this.now();
    this.sql.exec(
      `UPDATE bots
         SET name = ?, theme_color = ?, avatar = ?, personality = ?,
             model_connection_id = ?, model_id = ?, auto_memory = ?, computer_mode = ?,
             pinned_machine_id = ?, run_token_limit = ?, run_money_limit_usd = ?,
             routine_caps = ?, updated_at = ?
       WHERE id = ?`,
      name,
      themeColor,
      avatar,
      personality,
      modelConnectionId,
      modelId,
      autoMemory ? 1 : 0,
      computerMode,
      pinnedMachineId,
      runTokenLimit,
      runMoneyLimitUsd,
      routineCaps ? 1 : 0,
      updatedAt,
      botId,
    );
    if (soul !== current.soul || patch.soulLocks !== undefined) {
      this.#saveSoul(botId, soul, patch.soulLocks ?? current.soulLocks, { author: "owner" });
    }
    return this.getBot(botId)!;
  }

  getBotOutlawMode(botId: string): boolean {
    const row = this.sql
      .exec<{ outlaw_mode: number }>("SELECT outlaw_mode FROM bots WHERE id = ?", botId)
      .toArray()[0];
    return row?.outlaw_mode === 1;
  }

  /**
   * Dedicated owner-only setter for Outlaw mode. Never called from `updateBot`
   * or any bot tool; turning it on is passkey-gated by `HubDO.setBotOutlawMode`.
   */
  setBotOutlawMode(
    botId: string,
    enabled: boolean,
    proof?: VerifiedAccessProof | null,
    expectedChangeDigest?: string,
  ): BotRecord {
    return this.tx(() => {
      const current = this.getBot(botId);
      if (!current) {
        throw new HubError("bot_not_found", `bot ${botId} does not exist`);
      }
      if (current.outlawMode === enabled) return current;
      if (enabled) {
        if (!expectedChangeDigest) {
          throw new HubError(
            "passkey_proof_required",
            "turning on Outlaw mode needs a passkey proof",
          );
        }
        // Re-check the device and passkey rows, and save the assertion counter,
        // in the same transaction that widens access.
        this.claimAccessProof(proof, expectedChangeDigest);
      }
      const updatedAt = this.now();
      this.sql.exec(
        "UPDATE bots SET outlaw_mode = ?, updated_at = ? WHERE id = ?",
        enabled ? 1 : 0,
        updatedAt,
        botId,
      );
      if (!enabled) {
        // An allow that existed only because of Outlaw mode must not outlive it.
        this.sql.exec(
          `UPDATE approvals
              SET step_grant_result = CASE WHEN step_grant_saw_unknown = 1 THEN 'unknown' ELSE 'cancelled' END
            WHERE bot_id = ? AND kind = 'step' AND proof_type = 'outlaw_mode'
              AND status = 'approved' AND step_grant_used_at IS NULL AND step_grant_result IS NULL`,
          botId,
        );
        // A connector call auto-approved under Outlaw mode may be waiting for
        // sign-in or a token refresh, so close it here before it can be claimed.
        this.sql.exec(
          `UPDATE approvals
              SET status = 'cancelled', resolved_at = ?
            WHERE bot_id = ? AND kind = 'connector' AND proof_type = 'outlaw_mode'
              AND status = 'approved' AND used_at IS NULL`,
          updatedAt,
          botId,
        );
      }
      return this.getBot(botId)!;
    });
  }

  createSession(input: {
    id?: string;
    botId: string;
    title?: string;
    kind?: SessionKind;
    lastOpenedAt?: number;
    createdAt?: number;
  }): SessionRecord {
    this.assertBotExists(input.botId);
    const title = (input.title ?? "New chat").trim();
    if (title.length === 0) {
      throw new HubError("invalid_session_title", "session title must be non-empty");
    }
    const kind = normalizeSessionKind(input.kind);
    const id = input.id ?? newId("sess_");
    const timestamp = input.createdAt ?? this.now();
    const lastOpenedAt = input.lastOpenedAt ?? timestamp;
    this.sql.exec(
      `INSERT INTO sessions (id, bot_id, title, kind, last_opened_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.botId,
      title,
      kind,
      lastOpenedAt,
      timestamp,
      timestamp,
    );
    return this.getSession(id)!;
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.sql
      .exec<SessionRow>("SELECT * FROM sessions WHERE id = ?", sessionId)
      .toArray()[0];
    return row ? rowToSession(row) : null;
  }

  listSessions(botId: string, options?: { includeArchived?: boolean }): SessionRecord[] {
    this.assertBotExists(botId);
    return this.sql
      .exec<SessionRow>(
        `SELECT * FROM sessions
         WHERE bot_id = ? AND kind = 'chat'
         ${options?.includeArchived ? "" : "AND archived_at IS NULL"}
         ORDER BY last_opened_at DESC, rowid DESC`,
        botId,
      )
      .toArray()
      .map(rowToSession);
  }

  listArchivedSessions(botId: string): SessionRecord[] {
    this.assertBotExists(botId);
    return this.sql
      .exec<SessionRow>(
        `SELECT * FROM sessions
         WHERE bot_id = ? AND kind = 'chat' AND archived_at IS NOT NULL
         ORDER BY archived_at DESC, rowid DESC`,
        botId,
      )
      .toArray()
      .map(rowToSession);
  }

  listActiveBoundRoutinesForSession(sessionId: string): RoutineRecord[] {
    return this.sql
      .exec<RoutineRow>(
        `SELECT * FROM routines
         WHERE run_in = 'origin-chat'
           AND session_id = ?
           AND cancelled_at IS NULL
           AND enabled = 1
           AND next_run_at IS NOT NULL
         ORDER BY created_at ASC, rowid ASC`,
        sessionId,
      )
      .toArray()
      .map(rowToRoutine);
  }

  archiveSession(
    sessionId: string,
    options?: {
      at?: number;
      confirmDeleteScheduledTasks?: boolean;
      confirmedRoutineIds?: readonly string[];
    },
  ): ArchiveSessionResult {
    return this.tx(() => {
      const current = this.getSession(sessionId);
      if (!current) {
        throw new HubError("session_not_found", `session ${sessionId} does not exist`);
      }
      if (current.kind !== "chat") {
        throw new HubError("invalid_session_kind", "only chat sessions can be archived");
      }
      if (current.archivedAt !== null) {
        return { session: current, deletedRoutines: [] };
      }
      const bound = this.listActiveBoundRoutinesForSession(sessionId);
      if (bound.length > 0) {
        const confirmedIds = new Set(options?.confirmedRoutineIds ?? []);
        const allConfirmed =
          options?.confirmDeleteScheduledTasks === true &&
          bound.every((routine) => confirmedIds.has(routine.id));
        if (!allConfirmed) {
          throw new HubError(
            "scheduled_tasks_bound",
            formatBoundScheduledTasksError(bound),
          );
        }
      }
      for (const routine of bound) {
        this.sql.exec("DELETE FROM routine_occurrences WHERE routine_id = ?", routine.id);
        this.sql.exec("DELETE FROM routines WHERE id = ?", routine.id);
      }
      const timestamp = options?.at ?? this.now();
      this.sql.exec(
        "UPDATE sessions SET archived_at = ?, updated_at = ? WHERE id = ?",
        timestamp,
        timestamp,
        sessionId,
      );
      return { session: this.getSession(sessionId)!, deletedRoutines: bound };
    });
  }

  restoreSession(sessionId: string, at?: number): SessionRecord {
    const current = this.getSession(sessionId);
    if (!current) {
      throw new HubError("session_not_found", `session ${sessionId} does not exist`);
    }
    if (current.archivedAt === null) return current;
    this.sql.exec(
      "UPDATE sessions SET archived_at = NULL, updated_at = ? WHERE id = ?",
      at ?? this.now(),
      sessionId,
    );
    return this.getSession(sessionId)!;
  }

  earliestArchivedAt(): number | null {
    return this.sql
      .exec<{ earliest: number | null }>(
        "SELECT MIN(archived_at) AS earliest FROM sessions WHERE archived_at IS NOT NULL",
      )
      .one().earliest;
  }

  listExpiredArchivedSessions(cutoff: number): SessionRecord[] {
    return this.sql
      .exec<SessionRow>(
        `SELECT * FROM sessions WHERE archived_at IS NOT NULL AND archived_at <= ?
         ORDER BY archived_at ASC, rowid ASC`,
        cutoff,
      )
      .toArray()
      .map(rowToSession);
  }

  getArchiveRetention(): ApiArchiveRetentionSettings {
    const stored = this.getSetting(ARCHIVE_RETENTION_SETTING_KEY);
    return stored === null
      ? { retentionDays: DEFAULT_ARCHIVE_RETENTION_DAYS }
      : storedArchiveRetention(stored);
  }

  saveArchiveRetention(input: unknown): ApiArchiveRetentionSettings {
    const next = normalizeArchiveRetention(input);
    this.setSetting(ARCHIVE_RETENTION_SETTING_KEY, next);
    return next;
  }

  touchSession(sessionId: string, at?: number): SessionRecord {
    const current = this.getSession(sessionId);
    if (!current) {
      throw new HubError("session_not_found", `session ${sessionId} does not exist`);
    }
    const timestamp = at ?? this.now();
    this.sql.exec(
      "UPDATE sessions SET last_opened_at = ?, updated_at = ? WHERE id = ?",
      timestamp,
      timestamp,
      sessionId,
    );
    return this.getSession(sessionId)!;
  }

  updateSessionTitle(sessionId: string, title: string): SessionRecord {
    const current = this.getSession(sessionId);
    if (!current) {
      throw new HubError("session_not_found", `session ${sessionId} does not exist`);
    }
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      throw new HubError("invalid_session_title", "session title must be non-empty");
    }
    this.sql.exec(
      "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?",
      trimmed,
      this.now(),
      sessionId,
    );
    return this.getSession(sessionId)!;
  }

  deleteSessionWithCleanup(sessionId: string): {
    deleted: boolean;
    deletedRoutines: RoutineRecord[];
  } {
    return this.tx(() => {
      const current = this.getSession(sessionId);
      if (!current) {
        throw new HubError("session_not_found", `session ${sessionId} does not exist`);
      }
      const boundRows = this.sql
        .exec<RoutineRow>(
          `SELECT * FROM routines
           WHERE run_in = 'origin-chat' AND session_id = ?
           ORDER BY created_at ASC, rowid ASC`,
          sessionId,
        )
        .toArray();
      const deletedRoutines = boundRows
        .filter((row) => row.cancelled_at === null)
        .map(rowToRoutine);
      for (const row of boundRows) {
        this.sql.exec("DELETE FROM routine_occurrences WHERE routine_id = ?", row.id);
        this.sql.exec("DELETE FROM routines WHERE id = ?", row.id);
      }
      this.sql.exec("DELETE FROM credential_requests WHERE session_id = ?", sessionId);
      this.sql.exec("DELETE FROM unknown_results WHERE session_id = ?", sessionId);
      this.sql.exec("DELETE FROM sessions WHERE id = ?", sessionId);
      return { deleted: true, deletedRoutines };
    });
  }

  deleteSession(sessionId: string): boolean {
    return this.deleteSessionWithCleanup(sessionId).deleted;
  }

  // -------------------------------------------------------------------------
  // Pins, machines & access
  // -------------------------------------------------------------------------

  private getMachineRow(machineId: string): MachineRow | null {
    return (
      this.sql.exec<MachineRow>("SELECT * FROM machines WHERE id = ?", machineId).toArray()[0] ??
      null
    );
  }

  hasMachineAccess(machineId: string, botId: string): boolean {
    const row = this.getMachineRow(machineId);
    if (!row || row.state !== "active") {
      return false;
    }
    return this.getBot(botId)?.computerMode !== "none";
  }

  private assertMachineAccess(machineId: string, botId: string): MachineRow {
    this.assertBotExists(botId);
    const machine = this.getMachineRow(machineId);
    if (!machine) {
      throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
    }
    if (machine.state === "revoked") {
      throw new HubError("machine_access_denied", `machine ${machine.name} is revoked`);
    }
    if (machine.state !== "active") {
      throw new HubError(
        "machine_access_denied",
        `bot ${botId} does not have access to machine ${machine.name}`,
      );
    }
    return machine;
  }

  pinMachine(botId: string, machineId: string): BotRecord {
    const bot = this.getBot(botId);
    if (!bot) {
      throw new HubError("bot_not_found", `bot ${botId} does not exist`);
    }
    const machine = this.getMachineRow(machineId);
    if (!machine) {
      throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
    }
    if (machine.state === "revoked") {
      throw new HubError("machine_access_denied", `machine ${machine.name} is revoked`);
    }
    if (machine.state !== "active") {
      throw new HubError(
        "machine_access_denied",
        `bot ${botId} is not allowed to pin machine ${machine.name}`,
      );
    }
    this.sql.exec(
      "UPDATE bots SET computer_mode = 'auto', pinned_machine_id = ?, updated_at = ? WHERE id = ?",
      machineId,
      this.now(),
      botId,
    );
    return this.getBot(botId)!;
  }

  unpinMachine(botId: string): BotRecord {
    const bot = this.getBot(botId);
    if (!bot) {
      throw new HubError("bot_not_found", `bot ${botId} does not exist`);
    }
    this.sql.exec(
      "UPDATE bots SET pinned_machine_id = NULL, updated_at = ? WHERE id = ?",
      this.now(),
      botId,
    );
    return this.getBot(botId)!;
  }

  createPairingCode(
    input: {
      codeHash: string;
      pairingId?: string;
      expiresAt: number;
      createdAt?: number;
    },
    proof: VerifiedAccessProof,
    expectedChangeDigest: string,
  ): PairingCodeRecord {
    if (!input.codeHash) {
      throw new HubError("pairing_code_not_found", "codeHash must be non-empty");
    }
    const createdAt = input.createdAt ?? this.now();
    return this.tx(() => {
      this.claimAccessProof(proof, expectedChangeDigest, createdAt);
      this.sql.exec(
        `INSERT INTO pairing_codes (code_hash, pairing_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, NULL, ?)`,
        input.codeHash,
        input.pairingId?.trim() || null,
        input.expiresAt,
        createdAt,
      );
      return this.getPairingCode(input.codeHash)!;
    });
  }

  getPairingCode(codeHash: string): PairingCodeRecord | null {
    const row = this.sql
      .exec<PairingCodeRow>("SELECT * FROM pairing_codes WHERE code_hash = ?", codeHash)
      .toArray()[0];
    return row ? rowToPairingCode(row) : null;
  }

  consumePairingCode(codeHash: string, at?: number): PairingCodeRecord {
    const timestamp = at ?? this.now();
    return this.tx(() => {
      const code = this.getPairingCode(codeHash);
      if (!code) {
        throw new HubError("pairing_code_not_found", "pairing code not found");
      }
      if (code.usedAt !== null) {
        throw new HubError("pairing_code_used", "pairing code was already used");
      }
      if (code.expiresAt <= timestamp) {
        throw new HubError("pairing_code_expired", "pairing code has expired");
      }
      this.sql.exec(
        "UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?",
        timestamp,
        codeHash,
      );
      return this.getPairingCode(codeHash)!;
    });
  }

  private assertValidPlatform(platform: string): asserts platform is Platform {
    if (!(PLATFORMS as readonly string[]).includes(platform)) {
      throw new HubError("invalid_platform", `unsupported platform ${platform}`);
    }
  }

  pairMachine(input: {
    pairingCodeHash: string;
    id?: string;
    name: string;
    pubkey: string;
    platform: Platform;
    bots?: readonly string[] | null;
    now?: number;
  }): MachineRecord {
    if (!isValidMachineName(input.name)) {
      throw new HubError("machine_name_invalid", "machine name must match ^[a-z][a-z0-9-]{0,15}$");
    }
    this.assertValidPlatform(input.platform);
    if (!input.pubkey) {
      throw new HubError("invalid_platform", "machine public key must be non-empty");
    }
    const timestamp = input.now ?? this.now();
    return this.tx(() => {
      const pairingCode = this.consumePairingCode(input.pairingCodeHash, timestamp);
      const id = input.id ?? `m_${crypto.randomUUID().replace(/-/g, "")}`;
      try {
        this.sql.exec(
          `INSERT INTO machines
             (id, name, state, pairing_id, pubkey, platform, tools_hash, last_seen,
              created_at, updated_at)
           VALUES (?, ?, 'pending', ?, ?, ?, NULL, NULL, ?, ?)`,
          id,
          input.name,
          pairingCode.pairingId,
          input.pubkey,
          input.platform,
          timestamp,
          timestamp,
        );
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new HubError("machine_name_taken", `machine name ${input.name} is taken`);
        }
        throw error;
      }
      return this.getMachine(id)!;
    });
  }

  getMachine(machineId: string): MachineRecord | null {
    const row = this.getMachineRow(machineId);
    return row ? rowToMachine(row) : null;
  }

  getMachineByName(name: string): MachineRecord | null {
    const row = this.sql
      .exec<MachineRow>("SELECT * FROM machines WHERE name = ? AND state <> 'revoked'", name)
      .toArray()[0];
    return row ? rowToMachine(row) : null;
  }

  listMachines(): MachineRecord[] {
    return this.sql
      .exec<MachineRow>("SELECT * FROM machines ORDER BY created_at ASC, rowid ASC")
      .toArray()
      .map(rowToMachine);
  }

  approveMachine(
    machineId: string,
    input: { name?: string } = {},
  ): MachineRecord {
    return this.tx(() => {
      const machine = this.getMachineRow(machineId);
      if (!machine) {
        throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
      }
      if (machine.state === "revoked") {
        throw new HubError("machine_revoked", `machine ${machine.name} is revoked`);
      }
      if (machine.state !== "pending") {
        throw new HubError("machine_not_pending", `machine ${machine.name} is not pending`);
      }
      let name = machine.name;
      if (input.name !== undefined) {
        if (!isValidMachineName(input.name)) {
          throw new HubError(
            "machine_name_invalid",
            "machine name must match ^[a-z][a-z0-9-]{0,15}$",
          );
        }
        name = input.name;
      }
      if (name !== machine.name) {
        const taken = this.sql
          .exec<{
            id: string;
          }>(
            "SELECT id FROM machines WHERE name = ? AND id <> ? AND state <> 'revoked'",
            name,
            machineId,
          )
          .toArray();
        if (taken.length > 0) {
          throw new HubError("machine_name_taken", `machine name ${name} is taken`);
        }
      }
      const updatedAt = this.now();
      this.sql.exec(
        `UPDATE machines
           SET name = ?, state = 'active', updated_at = ?
         WHERE id = ?`,
        name,
        updatedAt,
        machineId,
      );
      return this.getMachine(machineId)!;
    });
  }

  renameMachine(machineId: string, name: string): MachineRecord {
    if (!isValidMachineName(name)) {
      throw new HubError("machine_name_invalid", "machine name must match ^[a-z][a-z0-9-]{0,15}$");
    }
    return this.tx(() => {
      const machine = this.getMachineRow(machineId);
      if (!machine) {
        throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
      }
      if (machine.state === "revoked") {
        throw new HubError("machine_revoked", `machine ${machine.name} is revoked`);
      }
      if (machine.name !== name) {
        const taken = this.sql
          .exec<{
            id: string;
          }>(
            "SELECT id FROM machines WHERE name = ? AND id <> ? AND state <> 'revoked'",
            name,
            machineId,
          )
          .toArray();
        if (taken.length > 0) {
          throw new HubError("machine_name_taken", `machine name ${name} is taken`);
        }
      }
      this.sql.exec(
        "UPDATE machines SET name = ?, updated_at = ? WHERE id = ?",
        name,
        this.now(),
        machineId,
      );
      return this.getMachine(machineId)!;
    });
  }

  revokeMachine(machineId: string): MachineRecord {
    return this.tx(() => {
      const machine = this.getMachineRow(machineId);
      if (!machine) {
        throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
      }
      const timestamp = this.now();
      this.sql.exec(
        `UPDATE machines
           SET state = 'revoked', pubkey = NULL, updated_at = ?
         WHERE id = ?`,
        timestamp,
        machineId,
      );
      this.sql.exec(
        `UPDATE bots
           SET pinned_machine_id = NULL, updated_at = ?
         WHERE pinned_machine_id = ?`,
        timestamp,
        machineId,
      );
      this.sql.exec("DELETE FROM machine_usage_marks WHERE machine_id = ?", machineId);
      this.sql.exec("DELETE FROM machine_agent_usage WHERE machine_id = ?", machineId);
      this.sql.exec("DELETE FROM machine_reports WHERE machine_id = ?", machineId);
      return this.getMachine(machineId)!;
    });
  }

  // -------------------------------------------------------------------------
  // Tool-set cache & capabilities
  // -------------------------------------------------------------------------

  upsertToolSet(
    hash: string,
    tools: readonly ToolDescriptor[],
    options: { now?: () => number; maxTools?: number; maxDescriptionBytes?: number } = {},
  ): StoredToolSet {
    return upsertToolSet(this.sql, hash, tools, {
      now: options.now ?? this.now,
      maxTools: options.maxTools,
      maxDescriptionBytes: options.maxDescriptionBytes,
    });
  }

  getToolSet(hash: string): StoredToolSet | null {
    return getToolSet(this.sql, hash);
  }

  reportMachineTools(
    machineId: string,
    hash: string,
    tools: readonly ToolDescriptor[],
  ): { machine: MachineRecord; toolSet: StoredToolSet } {
    return this.tx(() => {
      const machine = this.getMachineRow(machineId);
      if (!machine) {
        throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
      }
      if (machine.state === "revoked") {
        throw new HubError("machine_revoked", `machine ${machine.name} is revoked`);
      }
      const toolSet = this.upsertToolSet(hash, tools);
      const timestamp = this.now();
      this.sql.exec(
        `UPDATE machines
           SET tools_hash = ?, last_seen = ?, updated_at = ?
         WHERE id = ?`,
        toolSet.hash,
        timestamp,
        timestamp,
        machineId,
      );
      return { machine: this.getMachine(machineId)!, toolSet };
    });
  }

  touchMachine(machineId: string, at?: number): MachineRecord {
    const machine = this.getMachine(machineId);
    if (!machine) {
      throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
    }
    const timestamp = at ?? this.now();
    this.sql.exec(
      "UPDATE machines SET last_seen = ?, updated_at = ? WHERE id = ?",
      timestamp,
      timestamp,
      machineId,
    );
    return this.getMachine(machineId)!;
  }

  updateMachineRuntime(
    machineId: string,
    patch: {
      platform?: Platform;
      nodeVersion?: string | null;
      paused?: boolean;
      lastSeen?: number | null;
    },
  ): MachineRecord {
    const current = this.getMachine(machineId);
    if (!current) {
      throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
    }
    const platform = patch.platform ?? current.platform;
    this.assertValidPlatform(platform);
    const nodeVersion = patch.nodeVersion === undefined ? current.nodeVersion : patch.nodeVersion;
    const paused = patch.paused === undefined ? current.paused : patch.paused;
    const lastSeen = patch.lastSeen === undefined ? current.lastSeen : patch.lastSeen;
    this.sql.exec(
      `UPDATE machines
         SET platform = ?, node_version = ?, paused = ?, last_seen = ?, updated_at = ?
       WHERE id = ?`,
      platform,
      nodeVersion,
      paused ? 1 : 0,
      lastSeen,
      this.now(),
      machineId,
    );
    return this.getMachine(machineId)!;
  }

  getMachineCapabilities(machineId: string): MachineCapabilities {
    const machine = this.getMachine(machineId);
    if (!machine) {
      throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
    }
    return deriveCapabilitiesFromToolSet(this.sql, machine.toolsHash);
  }

  /**
   * Lists active machines this bot may access, ordered by this bot's own
   * recency of use from `actions`. Never-used machines come last in pairing
   * order (addendum 2026-12-16, BOT-COMPUTER-ICONS).
   */
  listMachinesForBot(botId: string): MachineForBot[] {
    this.assertBotExists(botId);
    if (this.getBot(botId)?.computerMode === "none") {
      return [];
    }
    const rows = this.sql
      .exec<MachineForBotRow>(
        `SELECT m.*, (
           SELECT MAX(a.created_at) FROM actions a
           WHERE a.machine_id = m.id AND a.bot_id = ?
         ) AS last_used_at
         FROM machines m
         WHERE m.state = 'active'
         ORDER BY
           (last_used_at IS NULL) ASC,
           last_used_at DESC,
           m.created_at ASC,
           m.rowid ASC`,
        botId,
      )
      .toArray();
    const result: MachineForBot[] = [];
    for (const row of rows) {
      const machine = rowToMachine(row);
      result.push({
        ...machine,
        lastUsedAt: row.last_used_at,
        capabilities: deriveCapabilitiesFromToolSet(this.sql, machine.toolsHash),
      });
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Machine notes (access-checked on every read and write)
  // -------------------------------------------------------------------------

  listMachineNotes(machineId: string, requestingBotId: string): MachineNoteRecord[] {
    this.assertMachineAccess(machineId, requestingBotId);
    return this.sql
      .exec<MachineNoteRow>(
        `SELECT * FROM machine_notes
         WHERE machine_id = ?
         ORDER BY created_at ASC, rowid ASC`,
        machineId,
      )
      .toArray()
      .map(rowToMachineNote);
  }

  addMachineNote(
    machineId: string,
    authorBotId: string,
    text: string,
    at?: number,
  ): MachineNoteRecord {
    this.assertMachineAccess(machineId, authorBotId);
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      throw new HubError("note_empty", "machine note must be non-empty");
    }
    if ([...trimmed].length > MAX_MACHINE_NOTE_CHARS) {
      throw new HubError(
        "note_too_long",
        `machine note must be at most ${MAX_MACHINE_NOTE_CHARS} characters`,
      );
    }
    const id = newId("note_");
    const timestamp = at ?? this.now();
    this.sql.exec(
      `INSERT INTO machine_notes
         (id, machine_id, author_bot_id, text, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      machineId,
      authorBotId,
      trimmed,
      timestamp,
      timestamp,
    );
    return this.getMachineNote(id)!;
  }

  getMachineNote(noteId: string): MachineNoteRecord | null {
    const row = this.sql
      .exec<MachineNoteRow>("SELECT * FROM machine_notes WHERE id = ?", noteId)
      .toArray()[0];
    return row ? rowToMachineNote(row) : null;
  }

  // -------------------------------------------------------------------------
  // Shared usage marks (multi-bot; never blocking)
  // -------------------------------------------------------------------------

  setUsageMark(input: {
    machineId: string;
    botId: string;
    sessionId: string;
    runId: string;
    state: UsageMarkState;
    summary?: string | null;
    updatedAt?: number;
  }): UsageMarkRecord {
    this.assertMachineAccess(input.machineId, input.botId);
    if (!(USAGE_MARK_STATES as readonly string[]).includes(input.state)) {
      throw new HubError("usage_mark_invalid_state", "usage mark state must be working or paused");
    }
    if (!input.sessionId || !input.runId) {
      throw new HubError("usage_mark_invalid_state", "usage mark requires sessionId and runId");
    }
    const timestamp = input.updatedAt ?? this.now();
    this.sql.exec(
      `INSERT INTO machine_usage_marks
         (machine_id, bot_id, session_id, run_id, state, summary, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(machine_id, bot_id) DO UPDATE SET
         session_id = excluded.session_id,
         run_id = excluded.run_id,
         state = excluded.state,
         summary = excluded.summary,
         updated_at = excluded.updated_at`,
      input.machineId,
      input.botId,
      input.sessionId,
      input.runId,
      input.state,
      input.summary ?? null,
      timestamp,
    );
    return this.getUsageMark(input.machineId, input.botId)!;
  }

  clearUsageMark(machineId: string, botId: string, runId?: string): boolean {
    return this.tx(() => {
      const existing = this.getUsageMark(machineId, botId);
      if (!existing) {
        return false;
      }
      if (runId !== undefined && existing.runId !== runId) {
        return false;
      }
      this.sql.exec(
        "DELETE FROM machine_usage_marks WHERE machine_id = ? AND bot_id = ?",
        machineId,
        botId,
      );
      return true;
    });
  }

  getUsageMark(machineId: string, botId: string): UsageMarkRecord | null {
    const row = this.sql
      .exec<UsageMarkRow>(
        "SELECT * FROM machine_usage_marks WHERE machine_id = ? AND bot_id = ?",
        machineId,
        botId,
      )
      .toArray()[0];
    return row ? rowToUsageMark(row) : null;
  }

  listUsageMarks(machineId?: string, filter: { botId?: string } = {}): UsageMarkRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number | null> = [];
    if (machineId !== undefined) {
      conditions.push("machine_id = ?");
      params.push(machineId);
    }
    if (filter.botId !== undefined) {
      conditions.push("bot_id = ?");
      params.push(filter.botId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.sql
      .exec<UsageMarkRow>(
        `SELECT * FROM machine_usage_marks ${where}
         ORDER BY updated_at DESC, machine_id ASC, bot_id ASC`,
        ...params,
      )
      .toArray()
      .map(rowToUsageMark);
  }

  // -------------------------------------------------------------------------
  // Local agent availability & limit signals (latest state per machine/agent)
  // -------------------------------------------------------------------------

  listMachineAgentUsage(machineId?: string, now = this.now()): MachineAgentUsageRecord[] {
    const rows =
      machineId !== undefined
        ? this.sql
            .exec<MachineAgentUsageRow>(
              `SELECT * FROM machine_agent_usage
                WHERE machine_id = ?
                ORDER BY agent_id ASC`,
              machineId,
            )
            .toArray()
        : this.sql
            .exec<MachineAgentUsageRow>(
              `SELECT * FROM machine_agent_usage
                ORDER BY machine_id ASC, agent_id ASC`,
            )
            .toArray();
    return rows.map((row) => rowToMachineAgentUsage(row, now));
  }

  upsertMachineAgentUsage(
    machineId: string,
    entries: readonly AgentUsageEntry[],
    now = this.now(),
  ): boolean {
    if (entries.length === 0) return false;
    return this.tx(() => {
      const machine = this.getMachineRow(machineId);
      if (!machine) {
        throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
      }
      if (machine.state !== "active") {
        throw new HubError("machine_revoked", `machine ${machine.name} is not active`);
      }
      let changed = false;
      for (const entry of entries) {
        const existing = this.sql
          .exec<MachineAgentUsageRow>(
            `SELECT * FROM machine_agent_usage WHERE machine_id = ? AND agent_id = ?`,
            machineId,
            entry.agent_id,
          )
          .toArray()[0];
        const remainingPct =
          entry.remaining_pct !== undefined
            ? Math.max(0, Math.min(100, Math.trunc(entry.remaining_pct)))
            : null;
        const usedTokens =
          entry.used_tokens !== undefined ? Math.max(0, Math.trunc(entry.used_tokens)) : null;
        const resetAt =
          entry.reset_at !== undefined ? Math.max(0, Math.trunc(entry.reset_at)) : null;
        const watching = entry.watching ? 1 : 0;
        const measuredAt = Math.max(0, Math.trunc(entry.measured_at || now));

        if (
          existing &&
          existing.ready === entry.ready &&
          existing.status === entry.status &&
          existing.remaining_pct === remainingPct &&
          existing.used_tokens === usedTokens &&
          existing.reset_at === resetAt &&
          existing.source === entry.source &&
          existing.confidence === entry.confidence &&
          existing.watching === watching
        ) {
          continue;
        }

        this.sql.exec(
          `INSERT INTO machine_agent_usage
             (machine_id, agent_id, ready, status, remaining_pct, used_tokens, reset_at,
              source, confidence, watching, measured_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(machine_id, agent_id) DO UPDATE SET
             ready = excluded.ready,
             status = excluded.status,
             remaining_pct = excluded.remaining_pct,
             used_tokens = COALESCE(excluded.used_tokens, machine_agent_usage.used_tokens),
             reset_at = excluded.reset_at,
             source = excluded.source,
             confidence = excluded.confidence,
             watching = excluded.watching,
             measured_at = excluded.measured_at`,
          machineId,
          entry.agent_id,
          entry.ready,
          entry.status,
          remainingPct,
          usedTokens,
          resetAt,
          entry.source,
          entry.confidence,
          watching,
          measuredAt,
        );
        changed = true;
      }
      return changed;
    });
  }

  resetMachineAgentUsage(
    machineId: string,
    agentId: string,
    now = this.now(),
  ): MachineAgentUsageRecord {
    if (!AGENT_USAGE_IDS.includes(agentId as AgentUsageId)) {
      throw new HubError("machine_agent_invalid", `unknown agent '${agentId}'`);
    }
    return this.tx(() => {
      const machine = this.getMachineRow(machineId);
      if (!machine) {
        throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
      }
      if (machine.state !== "active") {
        throw new HubError("machine_revoked", `machine ${machine.name} is not active`);
      }
      const existing = this.sql
        .exec<MachineAgentUsageRow>(
          `SELECT * FROM machine_agent_usage WHERE machine_id = ? AND agent_id = ?`,
          machineId,
          agentId,
        )
        .toArray()[0];
      const usedTokens = existing?.used_tokens ?? null;
      this.sql.exec(
        `INSERT INTO machine_agent_usage
           (machine_id, agent_id, ready, status, remaining_pct, used_tokens, reset_at,
            source, confidence, watching, measured_at)
         VALUES (?, ?, 'yes', 'ok', NULL, ?, NULL, 'manual', 'high', 0, ?)
         ON CONFLICT(machine_id, agent_id) DO UPDATE SET
           ready = 'yes',
           status = 'ok',
           remaining_pct = NULL,
           used_tokens = excluded.used_tokens,
           reset_at = NULL,
           source = 'manual',
           confidence = 'high',
           watching = 0,
           measured_at = excluded.measured_at`,
        machineId,
        agentId,
        usedTokens,
        now,
      );
      const row = this.sql
        .exec<MachineAgentUsageRow>(
          `SELECT * FROM machine_agent_usage WHERE machine_id = ? AND agent_id = ?`,
          machineId,
          agentId,
        )
        .toArray()[0]!;
      return rowToMachineAgentUsage(row, now);
    });
  }

  // -------------------------------------------------------------------------
  // Machine reports (installed local agent CLIs + optional TinyStats stats)
  // -------------------------------------------------------------------------

  getMachineReport(machineId: string): MachineReportRecord | null {
    const row = this.sql
      .exec<{
        machine_id: string;
        agents_json: string;
        stats_json: string | null;
        updated_at: number;
      }>(
        `SELECT machine_id, agents_json, stats_json, updated_at
           FROM machine_reports
          WHERE machine_id = ?`,
        machineId,
      )
      .toArray()[0];
    if (!row) return null;

    const agents: AgentUsageId[] = [];
    const seen = new Set<AgentUsageId>();
    try {
      const parsed: unknown = JSON.parse(row.agents_json);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            typeof item === "string" &&
            AGENT_USAGE_IDS.includes(item as AgentUsageId) &&
            !seen.has(item as AgentUsageId)
          ) {
            seen.add(item as AgentUsageId);
            agents.push(item as AgentUsageId);
          }
        }
      }
    } catch {
      // Defensive fallback to empty agents list on malformed JSON.
    }

    let stats: MachineSystemStats | undefined;
    if (row.stats_json !== null) {
      try {
        const parsedStats = MachineSystemStatsSchema.safeParse(JSON.parse(row.stats_json));
        if (parsedStats.success) {
          stats = parsedStats.data;
        }
      } catch {
        // Ignore malformed stats JSON.
      }
    }

    return {
      machineId: row.machine_id,
      agents,
      ...(stats ? { stats } : {}),
      updatedAt: row.updated_at,
    };
  }

  upsertMachineReport(
    machineId: string,
    agents: readonly AgentUsageId[],
    stats: MachineSystemStats | null,
    now = this.now(),
  ): boolean {
    const normalizedAgents: AgentUsageId[] = [];
    const seen = new Set<AgentUsageId>();
    for (const agent of agents) {
      if (AGENT_USAGE_IDS.includes(agent) && !seen.has(agent)) {
        seen.add(agent);
        normalizedAgents.push(agent);
      }
    }
    const agentsJson = JSON.stringify(normalizedAgents);
    let statsJson: string | null = null;
    if (stats !== null) {
      const parsed = MachineSystemStatsSchema.safeParse(stats);
      if (parsed.success) {
        statsJson = JSON.stringify(parsed.data);
      }
    }

    return this.tx(() => {
      const machine = this.getMachineRow(machineId);
      if (!machine) {
        throw new HubError("machine_not_found", `machine ${machineId} does not exist`);
      }
      if (machine.state !== "active") {
        throw new HubError("machine_revoked", `machine ${machine.name} is not active`);
      }
      const existing = this.sql
        .exec<{ agents_json: string; stats_json: string | null }>(
          `SELECT agents_json, stats_json FROM machine_reports WHERE machine_id = ?`,
          machineId,
        )
        .toArray()[0];
      if (
        existing &&
        existing.agents_json === agentsJson &&
        existing.stats_json === statsJson
      ) {
        return false;
      }
      this.sql.exec(
        `INSERT INTO machine_reports (machine_id, agents_json, stats_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(machine_id) DO UPDATE SET
           agents_json = excluded.agents_json,
           stats_json = excluded.stats_json,
           updated_at = excluded.updated_at`,
        machineId,
        agentsJson,
        statsJson,
        now,
      );
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Devices & device invites
  // -------------------------------------------------------------------------

  createDevice(input: {
    id?: string;
    label: string;
    tokenHash: string;
    createdAt?: number;
    /** Set by passkey sign-in; the device and passkey use commit together. */
    signInPasskeyId?: string | null;
    signInPasskeyCounter?: number;
    /** Set by link sign-ins, which still have a passkey step to do. */
    passkeyStep?: "setup" | "invite" | null;
    invitedByDeviceId?: string | null;
  }): DeviceRecord {
    const label = input.label.trim();
    if (!label || !input.tokenHash) {
      throw new HubError("invalid_device", "device requires a label and token hash");
    }
    const id = input.id ?? newId("dev_");
    const timestamp = input.createdAt ?? this.now();
    return this.tx(() => {
      if (input.signInPasskeyId) {
        const passkey = this.getPasskey(input.signInPasskeyId);
        if (!passkey) {
          throw new HubError("passkey_not_found", "passkey no longer exists");
        }
        // Another sign-in may have finished since this signature was checked.
        this.saveCounter(passkey, Math.max(0, Math.trunc(input.signInPasskeyCounter ?? 0)), timestamp);
      }
      try {
        this.sql.exec(
          `INSERT INTO devices
             (id, label, token_hash, created_at, last_seen_at, revoked_at,
              sign_in_passkey_id, passkey_signin_unknown, passkey_step,
              passkey_recovery_until, invited_by_device_id)
           VALUES (?, ?, ?, ?, ?, NULL, ?, 0, ?, ?, ?)`,
          id,
          label,
          input.tokenHash,
          timestamp,
          timestamp,
          input.signInPasskeyId ?? null,
          input.passkeyStep ?? null,
          input.passkeyStep === "setup" ? timestamp + PASSKEY_RECOVERY_TTL_MS : null,
          input.invitedByDeviceId ?? null,
        );
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new HubError("device_token_exists", "device token hash already exists");
        }
        throw error;
      }
      const device = this.getDevice(id)!;
      if (input.passkeyStep) {
        const recovery = input.passkeyStep === "setup";
        const event = this.recordPasskeyEvent(`${input.passkeyStep}-signin`, device, null, {
          recovery,
          quiet: this.countPasskeys() === 0 && this.isOnlyDevice(id),
        });
        // Whoever just used the link knows. Everyone else gets the notice.
        this.dismissPasskeyNotice(event.id, id);
      }
      return device;
    });
  }

  /**
   * Signs a browser in. A link's code is used up in the same transaction that
   * saves the device, so a passkey reset can never fall between the two.
   * Returns null when the setup code was already used.
   */
  signInDevice(input: {
    label: string;
    tokenHash: string;
    method: DeviceSignInMethod;
  }): DeviceRecord | null {
    const { label, tokenHash, method } = input;
    return this.tx(() => {
      switch (method.kind) {
        case "setup":
          return this.claimBootstrapCode(method.codeHash)
            ? this.createDevice({ label, tokenHash, passkeyStep: "setup" })
            : null;
        case "invite": {
          const invite = this.consumeDeviceInvite(method.codeHash);
          return this.createDevice({
            label,
            tokenHash,
            passkeyStep: "invite",
            invitedByDeviceId: invite.createdByDeviceId,
          });
        }
        case "passkey":
          return this.createDevice({
            label,
            tokenHash,
            signInPasskeyId: method.passkeyId,
            signInPasskeyCounter: method.counter,
          });
      }
    });
  }

  /**
   * The owner's last word: whoever can deploy can always take tinybots back,
   * whatever passkeys and holds a thief set up. One transaction forgets every
   * passkey, session and open link, and signs in the device that asked. It has
   * no passkey yet, so it goes to the "add your passkey" step. Bots, chats,
   * settings, memories, connectors and paired computers stay, but nothing a
   * thief started can finish afterwards: pairing codes, connector and ChatGPT
   * sign-ins, and allowed actions that did not run yet. Returns null, and
   * changes nothing, when the code was used or is too old.
   */
  resetPasskeys(input: {
    expiresAt: number;
    /** The setup link that could still be open somewhere. */
    setupCodeHash: string | null;
    label: string;
    tokenHash: string;
  }): { device: DeviceRecord; signedOut: string[]; closedApprovals: ApprovalRecord[] } | null {
    const now = this.now();
    if (input.expiresAt <= now) return null;
    // A longer life than the command gives is not a link it made.
    if (input.expiresAt > now + PASSKEY_RESET_TTL_MS + PASSKEY_RESET_CLOCK_SLACK_MS) return null;
    return this.tx(() => {
      if (!this.claimResetCode(input.expiresAt)) return null;
      if (input.setupCodeHash) this.claimBootstrapCode(input.setupCodeHash);
      const signedOut = this.listDevices()
        .filter((device) => device.revokedAt === null)
        .map((device) => this.revokeDevice(device.id).id);
      for (const table of [
        "approval_delegations",
        "passkeys",
        "removed_passkeys",
        "passkey_challenges",
        "webauthn_challenges",
      ]) {
        this.sql.exec(`DELETE FROM ${table}`);
      }
      this.sql.exec("DELETE FROM device_invites WHERE used_at IS NULL");
      this.sql.exec("DELETE FROM pairing_codes WHERE used_at IS NULL");
      this.sql.exec("DELETE FROM connector_oauth_states");
      this.writeRequirePasskeySetting(true);
      // One that is exchanging its code right now finds a newer generation.
      this.sql.exec(
        "UPDATE connectors SET oauth_generation = oauth_generation + 1 WHERE oauth = 1",
      );
      this.sql.exec(
        `UPDATE chatgpt_device_login
            SET status = 'failed', device_auth_id = '', user_code = '', updated_at = ?,
                message = 'Your passkeys were reset before this finished. Try again.'
          WHERE status = 'pending'`,
        now,
      );
      const closedApprovals = this.sql
        .exec<{ id: string }>(
          `UPDATE approvals
              SET status = 'cancelled',
                  closed_reason = 'passkey-reset',
                  step_grant_result = CASE WHEN kind = 'step' THEN 'cancelled' ELSE step_grant_result END
            WHERE (status = 'approved' AND kind = 'connector' AND proof_type IS NOT NULL AND used_at IS NULL)
               OR (status = 'approved' AND kind = 'step' AND step_grant_used_at IS NULL AND step_grant_result IS NULL)
               OR (status = 'pending' AND kind = 'step')
            RETURNING id`,
        )
        .toArray()
        .map(({ id }) => this.getApproval(id)!);
      // An "Always allow" that never ran does not count for later calls either.
      for (const closed of closedApprovals) {
        const { connectorId, botId, toolName, decision, kind } = closed;
        if (decision !== "always_allow") continue;
        if (kind === "step") {
          this.#dropStepRule(botId, stepRuleOf(closed));
          continue;
        }
        this.sql.exec(
          `UPDATE bot_connector_tools SET policy = 'ask'
            WHERE connector_id = ? AND bot_id = ? AND tool_name = ? AND policy = 'allow'`,
          connectorId,
          botId,
          toolName,
        );
      }
      // They are about passkeys and devices that are gone.
      this.sql.exec("UPDATE passkey_events SET quiet = 1");
      const device = this.createDevice({ label: input.label, tokenHash: input.tokenHash });
      return { device, signedOut, closedApprovals };
    });
  }

  /**
   * A server that still has an older secret must not take that code again, so
   * a code only works if it was made after the last one used.
   */
  private claimResetCode(expiresAt: number): boolean {
    const key = "__passkey_reset_used_until";
    const row = this.sql
      .exec<{ value_json: string }>("SELECT value_json FROM hub_settings WHERE key = ?", key)
      .toArray()[0];
    if (row && expiresAt <= Number(row.value_json)) return false;
    this.sql.exec(
      `INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(expiresAt),
      this.now(),
    );
    return true;
  }

  getDevice(deviceId: string): DeviceRecord | null {
    const row = this.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE id = ?", deviceId)
      .toArray()[0];
    return row ? rowToDevice(row) : null;
  }
  /**
   * Atomically records that a bootstrap code hash was consumed. The current
   * hash is stored in hub_settings so only that code can be claimed once; a
   * later deploy that rotates BOOTSTRAP_CODE_HASH can claim the new hash.
   */
  claimBootstrapCode(codeHash: string, at?: number): boolean {
    if (!codeHash) {
      throw new HubError("invalid_device", "bootstrap code hash is required");
    }
    const key = "__bootstrap_code_claimed";
    const timestamp = at ?? this.now();
    return this.tx(() => {
      const row = this.sql
        .exec<{ value_json: string }>("SELECT value_json FROM hub_settings WHERE key = ?", key)
        .toArray()[0];
      if (row) {
        try {
          if (JSON.parse(row.value_json) === codeHash) {
            return false;
          }
        } catch {
          // overwrite corrupt internal state
        }
      }
      this.sql.exec(
        `INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
        key,
        JSON.stringify(codeHash),
        timestamp,
      );
      return true;
    });
  }


  getDeviceByTokenHash(tokenHash: string): DeviceRecord | null {
    const row = this.sql
      .exec<DeviceRow>("SELECT * FROM devices WHERE token_hash = ?", tokenHash)
      .toArray()[0];
    return row ? rowToDevice(row) : null;
  }

  listDevices(): DeviceRecord[] {
    return this.sql
      .exec<DeviceRow>("SELECT * FROM devices ORDER BY created_at ASC, rowid ASC")
      .toArray()
      .map(rowToDevice);
  }

  touchDevice(deviceId: string, at?: number): DeviceRecord {
    if (!this.getDevice(deviceId)) {
      throw new HubError("device_not_found", `device ${deviceId} does not exist`);
    }
    this.sql.exec("UPDATE devices SET last_seen_at = ? WHERE id = ?", at ?? this.now(), deviceId);
    return this.getDevice(deviceId)!;
  }

  /**
   * Signs out the device that asks. This is the only sign-out without a
   * passkey check: every other device goes through applyPasskeyChange.
   * `noPasskeys` means the owner chose to take its passkeys along and saw none.
   */
  signOutThisDevice(deviceId: string, input: { noPasskeys?: boolean } = {}): DeviceRecord {
    return this.tx(() => {
      if (input.noPasskeys && this.listPasskeys().some((key) => key.deviceId === deviceId)) {
        throw new HubError(
          "device_passkeys_changed",
          "this device added a passkey since the dialog opened",
        );
      }
      return this.revokeDevice(deviceId);
    });
  }

  /** Ends a session: its cookie, push subscriptions and approval keys. */
  private revokeDevice(deviceId: string): DeviceRecord {
    const timestamp = this.now();
    return this.tx(() => {
      if (!this.getDevice(deviceId)) {
        throw new HubError("device_not_found", `device ${deviceId} does not exist`);
      }
      this.sql.exec("DELETE FROM approval_delegations WHERE device_id = ?", deviceId);
      this.sql.exec("DELETE FROM passkey_challenges WHERE device_id = ?", deviceId);
      this.sql.exec(
        "DELETE FROM push_deliveries WHERE subscription_id IN (SELECT id FROM push_subscriptions WHERE device_id = ?)",
        deviceId,
      );
      this.sql.exec("DELETE FROM push_subscriptions WHERE device_id = ?", deviceId);
      this.sql.exec(
        `UPDATE devices
           SET revoked_at = ?, passkey_step = NULL, passkey_recovery_until = NULL
         WHERE id = ?`,
        timestamp,
        deviceId,
      );
      return this.getDevice(deviceId)!;
    });
  }

  // -------------------------------------------------------------------------
  // Web Push subscriptions and approval deliveries
  // -------------------------------------------------------------------------

  listPushSubscriptions(filter: { deviceId?: string } = {}): PushSubscriptionRecord[] {
    const where = filter.deviceId === undefined ? "" : "WHERE device_id = ?";
    const params = filter.deviceId === undefined ? [] : [filter.deviceId];
    return this.sql
      .exec<PushSubscriptionRow>(
        `SELECT * FROM push_subscriptions ${where}
         ORDER BY created_at ASC, rowid ASC`,
        ...params,
      )
      .toArray()
      .map(rowToPushSubscription);
  }

  countPushSubscriptions(deviceId?: string): number {
    const row =
      deviceId === undefined
        ? this.sql
            .exec<{ count: number }>("SELECT COUNT(*) AS count FROM push_subscriptions")
            .toArray()[0]
        : this.sql
            .exec<{ count: number }>(
              "SELECT COUNT(*) AS count FROM push_subscriptions WHERE device_id = ?",
              deviceId,
            )
            .toArray()[0];
    return row?.count ?? 0;
  }

  /** Stores one browser push subscription for the signed-in device. */
  savePushSubscription(input: {
    deviceId: string;
    endpoint: string;
    origin: string;
    p256dh: string;
    auth: string;
    updatedAt?: number;
  }): PushSubscriptionRecord {
    if (!this.getDevice(input.deviceId)) {
      throw new HubError("device_not_found", `device ${input.deviceId} does not exist`);
    }
    const timestamp = input.updatedAt ?? this.now();
    return this.tx(() => {
      const existing = this.sql
        .exec<PushSubscriptionRow>(
          "SELECT * FROM push_subscriptions WHERE endpoint = ?",
          input.endpoint,
        )
        .toArray()[0];
      if (existing) {
        this.sql.exec(
          `UPDATE push_subscriptions
             SET device_id = ?, origin = ?, p256dh = ?, auth = ?, updated_at = ?
           WHERE id = ?`,
          input.deviceId,
          input.origin,
          input.p256dh,
          input.auth,
          timestamp,
          existing.id,
        );
        return rowToPushSubscription(
          this.sql
            .exec<PushSubscriptionRow>(
              "SELECT * FROM push_subscriptions WHERE id = ?",
              existing.id,
            )
            .toArray()[0]!,
        );
      }
      const ownerCount = this.countPushSubscriptions();
      const deviceCount = this.countPushSubscriptions(input.deviceId);
      if (ownerCount >= MAX_PUSH_SUBSCRIPTIONS) {
        throw new HubError(
          "push_subscription_limit",
          `at most ${MAX_PUSH_SUBSCRIPTIONS} push subscriptions are allowed`,
        );
      }
      if (deviceCount >= MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE) {
        throw new HubError(
          "push_subscription_limit",
          `at most ${MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE} push subscriptions are allowed per device`,
        );
      }
      const id = newId("push_");
      this.sql.exec(
        `INSERT INTO push_subscriptions
           (id, device_id, endpoint, origin, p256dh, auth, created_at, updated_at, last_sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        id,
        input.deviceId,
        input.endpoint,
        input.origin,
        input.p256dh,
        input.auth,
        timestamp,
        timestamp,
      );
      return rowToPushSubscription(
        this.sql
          .exec<PushSubscriptionRow>("SELECT * FROM push_subscriptions WHERE id = ?", id)
          .toArray()[0]!,
      );
    });
  }

  /** Removes one subscription only when it belongs to the signed-in device. */
  deletePushSubscription(deviceId: string, endpoint: string): boolean {
    const existing = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM push_subscriptions WHERE device_id = ? AND endpoint = ?",
        deviceId,
        endpoint,
      )
      .toArray();
    if (existing.length === 0) return false;
    this.sql.exec(
      "DELETE FROM push_subscriptions WHERE device_id = ? AND endpoint = ?",
      deviceId,
      endpoint,
    );
    return true;
  }

  deletePushSubscriptionById(subscriptionId: string): boolean {
    const existing = this.sql
      .exec<{ id: string }>("SELECT id FROM push_subscriptions WHERE id = ?", subscriptionId)
      .toArray();
    if (existing.length === 0) return false;
    this.sql.exec("DELETE FROM push_subscriptions WHERE id = ?", subscriptionId);
    return true;
  }

  /** Signing out or revoking a device removes all of its push subscriptions. */
  deletePushSubscriptionsForDevice(deviceId: string): number {
    this.sql.exec("DELETE FROM push_subscriptions WHERE device_id = ?", deviceId);
    return this.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM push_subscriptions WHERE device_id = ?",
        deviceId,
      )
      .toArray()[0]?.count ?? 0;
  }

  markPushSubscriptionSent(subscriptionId: string, at?: number): void {
    this.sql.exec(
      "UPDATE push_subscriptions SET last_sent_at = ? WHERE id = ?",
      at ?? this.now(),
      subscriptionId,
    );
  }

  /**
   * Records one delivery per approval and current subscription. A duplicate
   * call is a no-op, which keeps a retried createApproval from sending twice.
   */
  createPushDeliveries(
    approvalId: string,
    subscriptionIds: readonly string[],
    at?: number,
  ): number {
    const timestamp = at ?? this.now();
    let created = 0;
    this.tx(() => {
      for (const subscriptionId of subscriptionIds) {
        const existing = this.sql
          .exec<{ approval_id: string }>(
            "SELECT approval_id FROM push_deliveries WHERE approval_id = ? AND subscription_id = ?",
            approvalId,
            subscriptionId,
          )
          .toArray();
        if (existing.length > 0) continue;
        this.sql.exec(
          `INSERT INTO push_deliveries
             (approval_id, subscription_id, status, attempts, last_error, created_at, updated_at)
           VALUES (?, ?, 'pending', 0, NULL, ?, ?)`,
          approvalId,
          subscriptionId,
          timestamp,
          timestamp,
        );
        created += 1;
      }
    });
    return created;
  }

  listPushDeliveries(filter: {
    approvalId?: string;
    status?: PushDeliveryStatus;
  } = {}): PushDeliveryRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.approvalId !== undefined) {
      conditions.push("approval_id = ?");
      params.push(filter.approvalId);
    }
    if (filter.status !== undefined) {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.sql
      .exec<PushDeliveryRow>(
        `SELECT * FROM push_deliveries ${where}
         ORDER BY created_at ASC, rowid ASC`,
        ...params,
      )
      .toArray()
      .map(rowToPushDelivery);
  }

  /** Atomically takes one pending delivery so only one attempt can send it. */
  claimPushDelivery(approvalId: string, subscriptionId: string, at?: number): boolean {
    const timestamp = at ?? this.now();
    return this.tx(() => {
      const row = this.sql
        .exec<PushDeliveryRow>(
          "SELECT * FROM push_deliveries WHERE approval_id = ? AND subscription_id = ?",
          approvalId,
          subscriptionId,
        )
        .toArray()[0];
      if (!row || row.status !== "pending") return false;
      this.sql.exec(
        `UPDATE push_deliveries
           SET status = 'sending', attempts = attempts + 1, updated_at = ?
         WHERE approval_id = ? AND subscription_id = ? AND status = 'pending'`,
        timestamp,
        approvalId,
        subscriptionId,
      );
      return true;
    });
  }

  finishPushDelivery(
    approvalId: string,
    subscriptionId: string,
    input: { status: Exclude<PushDeliveryStatus, "sending">; error?: string | null },
    at?: number,
  ): void {
    this.sql.exec(
      `UPDATE push_deliveries
         SET status = ?, last_error = ?, updated_at = ?
       WHERE approval_id = ? AND subscription_id = ?`,
      input.status,
      input.error ?? null,
      at ?? this.now(),
      approvalId,
      subscriptionId,
    );
  }

  /** After a restart, a claimed-but-unfinished delivery is never sent again. */
  failStalePushDeliveries(at?: number): number {
    const timestamp = at ?? this.now();
    const stale = this.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM push_deliveries WHERE status = 'sending'",
      )
      .toArray()[0]?.count ?? 0;
    if (stale > 0) {
      this.sql.exec(
        `UPDATE push_deliveries
           SET status = 'failed', last_error = 'interrupted', updated_at = ?
         WHERE status = 'sending'`,
        timestamp,
      );
    }
    return stale;
  }

  /**
   * Claims one completion notification per run and outcome. The row survives
   * a Hub restart, so a late duplicate wake or recovery cannot send twice.
   */
  claimRunOutcomeNotification(
    runId: string,
    outcome: "finished" | "failed" | "ceiling",
    at?: number,
  ): boolean {
    const result = this.sql.exec(
      `INSERT OR IGNORE INTO push_run_notifications (run_id, outcome, created_at)
       VALUES (?, ?, ?)`,
      runId,
      outcome,
      at ?? this.now(),
    );
    return result.rowsWritten > 0;
  }

  pruneRunOutcomeNotifications(before: number): number {
    const result = this.sql.exec(
      "DELETE FROM push_run_notifications WHERE created_at < ?",
      before,
    );
    return result.rowsWritten;
  }

  createDeviceInvite(
    input: {
      codeHash: string;
      createdByDeviceId: string;
      expiresAt: number;
      createdAt?: number;
    },
    proof: VerifiedAccessProof | null,
    expectedChangeDigest: string,
  ): DeviceInviteRecord {
    if (!input.codeHash) {
      throw new HubError("device_invite_not_found", "invite code hash is required");
    }
    if (!this.getDevice(input.createdByDeviceId)) {
      throw new HubError("device_not_found", `device ${input.createdByDeviceId} does not exist`);
    }
    const createdAt = input.createdAt ?? this.now();
    return this.tx(() => {
      this.claimOwnerActionProof(input.createdByDeviceId, proof, expectedChangeDigest);
      this.sql.exec(
        `INSERT INTO device_invites
           (code_hash, created_by_device_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, NULL, ?)`,
        input.codeHash,
        input.createdByDeviceId,
        input.expiresAt,
        createdAt,
      );
      return this.getDeviceInvite(input.codeHash)!;
    });
  }

  getDeviceInvite(codeHash: string): DeviceInviteRecord | null {
    const row = this.sql
      .exec<DeviceInviteRow>("SELECT * FROM device_invites WHERE code_hash = ?", codeHash)
      .toArray()[0];
    return row ? rowToDeviceInvite(row) : null;
  }

  consumeDeviceInvite(codeHash: string, at?: number): DeviceInviteRecord {
    const timestamp = at ?? this.now();
    return this.tx(() => {
      const invite = this.getDeviceInvite(codeHash);
      if (!invite) {
        throw new HubError("device_invite_not_found", "device invite not found");
      }
      if (invite.usedAt !== null) {
        throw new HubError("device_invite_used", "device invite was already used");
      }
      if (invite.expiresAt <= timestamp) {
        throw new HubError("device_invite_expired", "device invite has expired");
      }
      const creator = this.getDevice(invite.createdByDeviceId);
      if (!creator || creator.revokedAt !== null) {
        throw new HubError(
          "device_invite_revoked",
          "device invite was created by a revoked device",
        );
      }
      this.sql.exec(
        "UPDATE device_invites SET used_at = ? WHERE code_hash = ?",
        timestamp,
        codeHash,
      );
      return this.getDeviceInvite(codeHash)!;
    });
  }

  // -------------------------------------------------------------------------
  // Passkeys and WebAuthn challenges
  // -------------------------------------------------------------------------

  /**
   * The one guard for passkey changes. It accepts the owner's fresh passkey
   * check and applies exactly the change that check was for, in one
   * transaction. A new kind of change gets the guard by being added here.
   */
  applyPasskeyChange(
    proof: PasskeyChangeProof,
    options: { removal?: Pick<PasskeyRemovalChoice, "knownUsedBy"> } = {},
  ): PasskeyChangeResult {
    const now = this.now();
    return this.tx(() => {
      const by = this.claimAssertion(proof.deviceId, proof.assertion, now);
      const { change, deviceId } = proof;
      let added: PasskeyRecord | null = null;
      let removed: PasskeyRecord[] = [];
      let signedOut: string[] = [];
      switch (change.kind) {
        case "add":
          added = this.insertPasskey(deviceId, change.passkey, now, by.recoveryHoldFrom, {
            vouchedBy: by.id,
          });
          break;
        case "remove":
          removed = this.removePasskeys(deviceId, by, change, options.removal?.knownUsedBy);
          if (change.targetDeviceId !== null) signedOut = [change.targetDeviceId];
          break;
        case "undo":
          ({ added, removed, signedOut } = this.undoPasskeyEvent(deviceId, by, change.noticeId));
          break;
        case "sign-out":
          this.requireTrustToSignOut(by, deviceId, change.deviceIds);
          signedOut = change.deviceIds.map((id) => this.revokeDevice(id).id);
          break;
        case "approval-window":
          this.saveApprovalWindow(deviceId, "window" in change ? change.window : change.minutes);
          break;
        case "check":
          this.finishPasskeyStep(deviceId);
          break;
        default:
          change satisfies never;
          throw new HubError("passkey_proof_invalid", "unknown passkey change");
      }
      return { added, removed, signedOut, device: this.getDevice(deviceId)! };
    });
  }

  /**
   * The two ways to add a passkey with nothing to check against: the very
   * first one, and a fresh setup-link sign-in. Counting and inserting share a
   * transaction, so two "first" passkeys cannot both get in. Returns null when
   * an existing passkey has to vouch for this one.
   */
  addPasskeyWithoutCheck(deviceId: string, passkey: NewPasskey): PasskeyRecord | null {
    const now = this.now();
    return this.tx(() => {
      const device = this.requireActiveDevice(deviceId);
      const recovering = device.passkeyRecoveryUntil !== null && device.passkeyRecoveryUntil > now;
      const first = this.countPasskeys() === 0;
      if (!first && !recovering) return null;
      return this.insertPasskey(deviceId, passkey, now, first ? null : now, {
        recovery: recovering,
        quiet: first && this.isOnlyDevice(deviceId),
      });
    });
  }

  private isOnlyDevice(deviceId: string): boolean {
    return !this.listDevices().some(
      (device) => device.id !== deviceId && device.revokedAt === null,
    );
  }

  private insertPasskey(
    deviceId: string,
    passkey: NewPasskey,
    now: number,
    recoveryHoldFrom: number | null,
    event: { recovery?: boolean; quiet?: boolean; vouchedBy?: string } = {},
  ): PasskeyRecord {
    const credentialId = passkey.credentialId.trim();
    const publicKey = passkey.publicKey.trim();
    const name = passkey.name.trim();
    if (!credentialId || !publicKey || !name || name.length > 128) {
      throw new HubError("invalid_passkey", "a passkey needs a credential id, public key and name");
    }
    this.requireNewCredential(credentialId);
    const id = newId("pk_");
    this.sql.exec(
      `INSERT INTO passkeys
         (id, credential_id, public_key, device_id, name, counter, transports, created_at,
          last_used_at, recovery_hold_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      id,
      credentialId,
      publicKey,
      deviceId,
      name,
      passkey.counter,
      JSON.stringify(passkey.transports),
      now,
      recoveryHoldFrom,
    );
    this.finishPasskeyStep(deviceId);
    const added = this.getPasskey(id)!;
    this.recordPasskeyEvent("added", this.getDevice(deviceId)!, added, event);
    return added;
  }

  /**
   * Refuses a credential id that is in use or could still come back. With no
   * attestation a software key can claim any id, and one that takes a removed
   * passkey's id would block its Undo.
   */
  requireNewCredential(credentialId: string): void {
    if (this.getPasskeyByCredentialId(credentialId)) {
      throw new HubError("passkey_exists", "this passkey is already registered");
    }
    const removed = this.sql
      .exec(
        "SELECT 1 FROM removed_passkeys WHERE credential_id = ? AND removed_at > ?",
        credentialId,
        this.now() - PASSKEY_RESTORE_MS,
      )
      .toArray();
    if (removed.length > 0) {
      throw new HubError("passkey_removed", "this passkey was removed; undo that instead");
    }
  }

  /** For a day a passkey from a setup link cannot end anybody else's session. */
  private requireTrustToSignOut(
    by: PasskeyRecord,
    deviceId: string,
    deviceIds: readonly string[],
  ): void {
    if (inRecoveryHold(by, this.now()) && deviceIds.some((id) => id !== deviceId)) {
      throw new HubError(
        "passkey_recovery_hold",
        "a passkey from a setup link cannot sign out other devices for a day",
      );
    }
  }

  /**
   * Removes passkeys, and with `targetDeviceId` the device that added them.
   * `knownUsedBy` is what the owner saw; a stale dialog changes nothing.
   */
  private removePasskeys(
    deviceId: string,
    by: PasskeyRecord,
    change: Extract<PasskeyChange, { kind: "remove" }>,
    knownUsedBy: PasskeyRemovalChoice["knownUsedBy"] | undefined,
  ): PasskeyRecord[] {
    const { passkeyIds, targetDeviceId } = change;
    const all = this.listPasskeys();
    if (targetDeviceId !== null) {
      if (!this.getDevice(targetDeviceId)) {
        throw new HubError("device_not_found", `device ${targetDeviceId} does not exist`);
      }
      const deviceIds = all
        .filter((passkey) => passkey.deviceId === targetDeviceId)
        .map((passkey) => passkey.id);
      if (!sameDeviceIds(deviceIds, passkeyIds)) {
        throw new HubError(
          "device_passkeys_changed",
          "the passkeys for this device changed since the dialog opened",
        );
      }
    }
    const devices = this.listDevices();
    const removed = passkeyIds.map((id) => {
      const passkey = all.find((candidate) => candidate.id === id);
      if (!passkey) throw new HubError("passkey_not_found", `passkey ${id} does not exist`);
      if (knownUsedBy) {
        const expected = knownUsedBy[id];
        const usage = knownPasskeyUse(passkey, devices, targetDeviceId ?? undefined);
        if (!expected || !sameDeviceIds(expected, usage.usedBy.map((device) => device.deviceId))) {
          throw new HubError(
            "device_passkeys_changed",
            "passkey use changed since the dialog opened",
          );
        }
      }
      return passkey;
    });
    this.takePasskeys(deviceId, by, removed);
    if (targetDeviceId !== null) this.requireTrustToSignOut(by, deviceId, [targetDeviceId]);
    if (targetDeviceId !== null) this.revokeDevice(targetDeviceId);
    return removed;
  }

  /** The only way a passkey stops working, whoever asked and why. */
  private takePasskeys(
    deviceId: string,
    by: PasskeyRecord,
    passkeys: readonly PasskeyRecord[],
  ): void {
    const now = this.now();
    // An empty list would let any signed-in browser add the "first" one again.
    if (passkeys.length > 0 && this.countPasskeys() <= passkeys.length) {
      throw new HubError("last_passkey", "add another passkey before removing the last one");
    }
    if (passkeys.some((passkey) => heldBack(by, passkey, now))) {
      throw new HubError(
        "passkey_recovery_hold",
        "a passkey from a setup link cannot remove older ones for a day",
      );
    }
    const device = this.getDevice(deviceId)!;
    this.sql.exec("DELETE FROM removed_passkeys WHERE removed_at <= ?", now - PASSKEY_RESTORE_MS);
    for (const passkey of passkeys) {
      // No approval key outlives the passkey that authorized it.
      this.sql.exec("DELETE FROM approval_delegations WHERE passkey_id = ?", passkey.id);
      this.sql.exec(
        `INSERT INTO removed_passkeys
           (id, credential_id, public_key, device_id, name, counter, transports, created_at,
            last_used_at, recovery_hold_from, removed_at)
         SELECT id, credential_id, public_key, device_id, name, counter, transports, created_at,
                last_used_at, recovery_hold_from, ?
           FROM passkeys WHERE id = ?`,
        now,
        passkey.id,
      );
      this.sql.exec("DELETE FROM passkeys WHERE id = ?", passkey.id);
      this.recordPasskeyEvent("removed", device, passkey);
    }
  }

  // -------------------------------------------------------------------------
  // Passkey notices and undo
  // -------------------------------------------------------------------------

  private recordPasskeyEvent(
    kind: PasskeyEventRecord["kind"],
    device: DeviceRecord,
    passkey: PasskeyRecord | null,
    options: { recovery?: boolean; quiet?: boolean; vouchedBy?: string } = {},
  ): PasskeyEventRecord {
    const id = newId("pke_");
    this.sql.exec(
      `INSERT INTO passkey_events
         (id, kind, passkey_id, passkey_name, device_id, device_label, recovery, quiet, created_at,
          vouched_by_passkey_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      kind,
      passkey?.id ?? null,
      passkey?.name ?? null,
      device.id,
      device.label,
      options.recovery ? 1 : 0,
      options.quiet ? 1 : 0,
      this.now(),
      options.vouchedBy ?? null,
    );
    return this.getPasskeyEvent(id)!;
  }

  getPasskeyEvent(id: string): PasskeyEventRecord | null {
    const row = this.sql
      .exec<PasskeyEventRow>("SELECT * FROM passkey_events WHERE id = ?", id)
      .toArray()[0];
    return row ? rowToPasskeyEvent(row) : null;
  }

  /** Events nobody has been told about yet. Reading them marks them told. */
  takeUnannouncedPasskeyEvents(): PasskeyEventRecord[] {
    return this.tx(() => {
      const rows = this.sql
        .exec<PasskeyEventRow>("SELECT * FROM passkey_events WHERE announced_at IS NULL ORDER BY seq")
        .toArray();
      if (rows.length > 0) {
        this.sql.exec(
          "UPDATE passkey_events SET announced_at = ? WHERE announced_at IS NULL",
          this.now(),
        );
      }
      return rows.map(rowToPasskeyEvent).filter((event) => !event.quiet);
    });
  }

  /**
   * What this device has not dismissed yet, newest first. A device that was
   * offline finds everything since it signed in; a newer one the last week, so
   * signing every device out does not hide what happened.
   */
  listPasskeyNotices(deviceId: string): ApiPasskeyNotice[] {
    const device = this.getDevice(deviceId);
    if (!device || device.revokedAt !== null) return [];
    const lines = this.passkeyNoticeLines(device).map(({ event, count }): ApiPasskeyNotice => {
      const undo = this.passkeyUndoState(event, deviceId);
      return {
        id: event.id,
        kind: event.kind,
        ...(count > 1 ? { count } : {}),
        at: event.createdAt,
        device: {
          id: event.deviceId,
          label: event.deviceLabel,
          current: event.deviceId === deviceId,
        },
        passkeyName: event.passkeyName,
        recovery: event.recovery,
        undo,
        ...(undo === "ready" ? { undoes: this.describeUndo(event, deviceId) } : {}),
      };
    });
    // Last, so an export can never push a passkey notice out of view.
    return [...lines, ...this.dataExportNotice(device)];
  }

  /**
   * The events a device still has to see, as the lines it shows. Whatever came
   * later, three kinds always get in, and come first: anything that came from
   * a setup link, the upgrade notice, and every removal that can still be
   * undone. The rest folds together only where no Undo is lost.
   */
  private passkeyNoticeLines(
    device: DeviceRecord,
  ): Array<{ event: PasskeyEventRecord; count: number; covers: PasskeyEventRecord[] }> {
    const now = this.now();
    const since = Math.min(device.createdAt, now - PASSKEY_NOTICE_NEW_DEVICE_MS);
    const read = (pick: string, ...params: SqlStorageValue[]) =>
      this.sql
        .exec<PasskeyEventRow>(
          `SELECT * FROM passkey_events
            WHERE quiet = 0 AND created_at >= ?
              AND id NOT IN (SELECT event_id FROM passkey_event_dismissals WHERE device_id = ?)
              ${pick}`,
          since,
          device.id,
          ...params,
        )
        .toArray()
        .map(rowToPasskeyEvent);
    const line = (event: PasskeyEventRecord, covers = [event], count = 1) => ({
      event,
      covers,
      count,
    });
    const first = read(
      "AND (recovery = 1 OR kind IN ('upgrade', 'require-passkey-off', 'require-passkey-on')) ORDER BY recovery DESC, seq DESC",
    ).map((event) => line(event));
    // A passkey that its own device removed within a day of adding it is a
    // throwaway. A script can make any number of those, so they may fold.
    const kept = read(
      `AND kind = 'removed' AND passkey_id IN (
         SELECT id FROM removed_passkeys
          WHERE removed_at > ?
            AND (removed_at - created_at >= ? OR device_id <> passkey_events.device_id))`,
      now - PASSKEY_RESTORE_MS,
      PASSKEY_RECOVERY_HOLD_MS,
    );
    const keptIds = new Set(kept.map(({ passkeyId }) => passkeyId));
    const seen = new Map(
      [
        ...kept,
        ...read(
          "AND recovery = 0 AND kind NOT IN ('upgrade', 'require-passkey-off', 'require-passkey-on') ORDER BY seq DESC LIMIT ?",
          MAX_PASSKEY_EVENTS_READ,
        ),
      ].map((event) => [event.id, event]),
    );
    const events = [...seen.values()].sort((left, right) => right.seq - left.seq);

    const byPasskey = new Map<string, PasskeyEventRecord[]>();
    for (const event of events) {
      if (event.passkeyId === null) continue;
      byPasskey.set(event.passkeyId, [...(byPasskey.get(event.passkeyId) ?? []), event]);
    }
    const changes: ReturnType<typeof line>[] = [];
    // Throwaways: nothing is left of them but the device that made them.
    const passing = new Map<string, PasskeyEventRecord[][]>();
    for (const history of byPasskey.values()) {
      const [latest] = history;
      const added = history.find((event) => event.kind === "added");
      if (
        latest!.kind === "removed" &&
        added?.deviceId === latest!.deviceId &&
        latest!.createdAt - added.createdAt < PASSKEY_RECOVERY_HOLD_MS
      ) {
        passing.set(added.deviceId, [...(passing.get(added.deviceId) ?? []), history]);
        continue;
      }
      changes.push(...this.foldSettled(history).map((covers) => line(covers[0]!, covers)));
    }
    for (const histories of passing.values()) {
      if (histories.length === 1) {
        changes.push(...this.foldSettled(histories[0]!).map((covers) => line(covers[0]!, covers)));
        continue;
      }
      // Undoing the newest one signs the device out, which ends them all.
      const covers = histories.flat();
      const newest = covers
        .filter((event) => event.kind === "added")
        .reduce((left, right) => (left.seq > right.seq ? left : right));
      changes.push(line(newest, covers, histories.length));
    }
    changes.sort((left, right) => right.event.seq - left.event.seq);
    const restorable = changes.filter(
      ({ event }) => event.kind === "removed" && keptIds.has(event.passkeyId),
    );
    const rest = changes.filter((change) => !restorable.includes(change));

    const invited = events.filter((event) => event.kind === "invite-signin");
    return [
      ...first,
      ...restorable,
      ...rest.slice(0, MAX_PASSKEY_NOTICES),
      ...(invited.length > 0 ? [line(invited[0]!, invited, invited.length)] : []),
    ];
  }

  /** One passkey's events, newest first; what is settled joins the newest. */
  private foldSettled(history: PasskeyEventRecord[]): PasskeyEventRecord[][] {
    const [latest, ...older] = history;
    const open = older.filter((event) => this.passkeyUndoState(event) !== "done");
    return [
      [latest!, ...older.filter((event) => !open.includes(event))],
      ...open.map((event) => [event]),
    ];
  }

  /** Hides a notice, with everything its line stood for, on one device only. */
  dismissPasskeyNotice(noticeId: string, deviceId: string): void {
    const exports = this.listDataExports();
    if (exports.some(({ id }) => id === noticeId)) {
      const seen = exports.findIndex(({ id }) => id === noticeId);
      this.writeDataExports(
        exports.map((record, index) =>
          index < seen || record.dismissedBy.includes(deviceId)
            ? record
            : { ...record, dismissedBy: [...record.dismissedBy, deviceId] },
        ),
      );
      return;
    }
    const event = this.getPasskeyEvent(noticeId);
    if (!event) {
      throw new HubError("passkey_notice_not_found", "that notice does not exist");
    }
    this.tx(() => {
      const device = this.getDevice(deviceId);
      const lines = device ? this.passkeyNoticeLines(device) : [];
      const covers = lines.find((line) => line.event.id === noticeId)?.covers ?? [event];
      for (const { id } of covers) {
        this.sql.exec(
          `INSERT OR IGNORE INTO passkey_event_dismissals (event_id, device_id, created_at)
           VALUES (?, ?, ?)`,
          id,
          deviceId,
          this.now(),
        );
      }
    });
  }

  /**
   * Everything an undo takes away: the passkey, every passkey it vouched for
   * since, however far down, and the devices behind them. Those are the ones
   * that added a passkey or signed in with it, and everyone they invited.
   * `keep` is the passkey that confirms the undo: it stays, and so do the
   * devices that only it leads to.
   */
  private undoReach(
    event: PasskeyEventRecord,
    keep: string | null = null,
  ): { passkeys: PasskeyRecord[]; devices: DeviceRecord[] } {
    if (event.kind !== "added" && event.kind !== "restored" && event.kind !== "setup-signin") {
      return { passkeys: [], devices: [] };
    }
    const passkeyIds = new Set<string>();
    const deviceIds = new Set<string>();
    if (event.kind !== "restored") deviceIds.add(event.deviceId);
    if (event.passkeyId !== null) passkeyIds.add(event.passkeyId);
    // Sets visit what is added during the loop, so these follow the chain.
    for (const id of passkeyIds) {
      for (const row of this.vouchedSince(id, event.seq)) {
        passkeyIds.add(row.passkey_id!);
        if (row.passkey_id !== keep) deviceIds.add(row.device_id);
      }
    }
    const devices = this.listDevices();
    for (const device of devices) {
      const { signInPasskeyId } = device;
      if (signInPasskeyId === null || signInPasskeyId === keep) continue;
      // Devices it signed in before it was removed are no part of its return.
      if (
        event.kind === "restored" &&
        signInPasskeyId === event.passkeyId &&
        device.createdAt < event.createdAt
      ) {
        continue;
      }
      if (passkeyIds.has(signInPasskeyId)) deviceIds.add(device.id);
    }
    this.addInvited(deviceIds, devices);
    return {
      passkeys: this.listPasskeys().filter(({ id }) => passkeyIds.has(id) && id !== keep),
      devices: devices.filter(({ id }) => deviceIds.has(id)),
    };
  }

  private vouchedSince(passkeyId: string, seq: number): PasskeyEventRow[] {
    return this.sql
      .exec<PasskeyEventRow>(
        `SELECT * FROM passkey_events
          WHERE kind = 'added' AND vouched_by_passkey_id = ? AND seq > ?`,
        passkeyId,
        seq,
      )
      .toArray();
  }

  /** Adds everyone these devices invited, directly or through others. */
  private addInvited(deviceIds: Set<string>, devices: DeviceRecord[]): void {
    const invited = new Map<string, string[]>();
    for (const { id, invitedByDeviceId } of devices) {
      if (invitedByDeviceId === null) continue;
      invited.set(invitedByDeviceId, [...(invited.get(invitedByDeviceId) ?? []), id]);
    }
    for (const id of deviceIds) for (const guest of invited.get(id) ?? []) deviceIds.add(guest);
  }

  /** Names what an undo takes away, for the owner to agree to. */
  private describeUndo(
    event: PasskeyEventRecord,
    viewerId: string,
  ): NonNullable<ApiPasskeyNotice["undoes"]> {
    const { passkeys, devices } = this.undoReach(event);
    return {
      passkeys: passkeys.map(({ id, name }) => ({ id, name })),
      devices: devices
        .filter(({ revokedAt }) => revokedAt === null)
        .map(({ id, label }) => ({ id, label, current: id === viewerId })),
    };
  }

  /**
   * The list the owner saw must still be right. It may miss what hangs from
   * something on it, because the undo takes that too. Otherwise a thief could
   * keep inviting devices to hold up the undo.
   */
  requireFullUndo(event: PasskeyEventRecord, shown: PasskeyUndoScope, viewerId: string): void {
    const reach = this.undoReach(event);
    const passkeyIds = new Set(reach.passkeys.map(({ id }) => id));
    const deviceIds = new Set(
      reach.devices.filter(({ revokedAt }) => revokedAt === null).map(({ id }) => id),
    );
    const agreedPasskeys = new Set(shown.passkeyIds);
    const agreedDevices = new Set(shown.deviceIds);
    const stillThere =
      shown.passkeyIds.every((id) => passkeyIds.has(id)) &&
      shown.deviceIds.every((id) => deviceIds.has(id));
    // Nobody signs out the device in their hands without having read it.
    const surprise = deviceIds.has(viewerId) && !agreedDevices.has(viewerId);

    for (const id of agreedPasskeys) {
      for (const row of this.vouchedSince(id, event.seq)) agreedPasskeys.add(row.passkey_id!);
    }
    const devices = this.listDevices();
    for (const { id, signInPasskeyId } of devices) {
      if (signInPasskeyId !== null && agreedPasskeys.has(signInPasskeyId)) agreedDevices.add(id);
    }
    this.addInvited(agreedDevices, devices);
    const covered =
      [...passkeyIds].every((id) => agreedPasskeys.has(id)) &&
      [...deviceIds].every((id) => agreedDevices.has(id));

    if (!stillThere || surprise || !covered) {
      throw new HubError("passkey_undo_changed", "this undo would now take away something else");
    }
  }

  /**
   * Whether some passkey could undo this now, seen from one device. The guard
   * decides for real.
   */
  passkeyUndoState(event: PasskeyEventRecord, viewerId: string | null = null): ApiPasskeyUndo {
    const now = this.now();
    if (
      event.kind === "invite-signin" ||
      event.kind === "upgrade" ||
      event.kind === "require-passkey-off" ||
      event.kind === "require-passkey-on"
    ) return "none";
    if (event.undoneAt !== null) return "done";
    const passkey = event.passkeyId === null ? null : this.getPasskey(event.passkeyId);
    const reach = this.undoReach(event);
    const nothingLeft =
      reach.passkeys.length === 0 && reach.devices.every(({ revokedAt }) => revokedAt !== null);
    switch (event.kind) {
      case "removed":
        if (passkey) return "done";
        if (!this.getRemovedPasskey(event.passkeyId ?? "", now)) return "expired";
        break;
      case "restored":
        if (!passkey) return "done";
        break;
      case "added":
      case "setup-signin":
        if (nothingLeft) return "done";
        break;
    }
    const others = this.listPasskeys().filter(({ id }) => id !== event.passkeyId);
    if (others.length === 0) return "no-other-passkey";
    const signsOutOthers = reach.devices.some(
      (device) => device.revokedAt === null && device.id !== viewerId,
    );
    return others.every(
      (other) =>
        reach.passkeys.some((target) => heldBack(other, target, now)) ||
        (signsOutOthers && inRecoveryHold(other, now)),
    )
      ? "recovery-hold"
      : "ready";
  }

  /** False when the hold keeps every passkey there is from doing this. */
  canTakeAway(passkeyIds: readonly string[], signsOutOthers: boolean): boolean {
    const now = this.now();
    const all = this.listPasskeys();
    const targets = all.filter(({ id }) => passkeyIds.includes(id));
    return all.some(
      (by) =>
        !targets.some((target) => heldBack(by, target, now)) &&
        !(signsOutOthers && inRecoveryHold(by, now)),
    );
  }

  /**
   * Reverses one event inside the guard's transaction. The first of two
   * devices does it; the second finds it done and changes nothing.
   */
  private undoPasskeyEvent(
    deviceId: string,
    by: PasskeyRecord,
    noticeId: string,
  ): Pick<PasskeyChangeResult, "added" | "removed" | "signedOut"> {
    const now = this.now();
    const event = this.getPasskeyEvent(noticeId);
    if (!event) {
      throw new HubError("passkey_notice_not_found", "that notice does not exist");
    }
    // Neither side of a dispute gets to settle it for itself.
    if (event.passkeyId === by.id) {
      throw new HubError("passkey_undo_same", "undoing this needs one of the other passkeys");
    }
    const result: Pick<PasskeyChangeResult, "added" | "removed" | "signedOut"> = {
      added: null,
      removed: [],
      signedOut: [],
    };
    if (
      event.kind === "invite-signin" ||
      event.kind === "upgrade" ||
      event.kind === "require-passkey-off" ||
      event.kind === "require-passkey-on"
    ) {
      throw new HubError("passkey_undo_done", "there is nothing to undo here");
    }
    if (event.undoneAt !== null) return result;

    const passkey = event.passkeyId === null ? null : this.getPasskey(event.passkeyId);
    if (event.kind === "removed") {
      if (!passkey) result.added = this.restorePasskey(deviceId, by, event.passkeyId ?? "", now);
    }
    // Worked out again here: what a thief added since the owner agreed can only
    // hang from a passkey the owner agreed to remove, so it goes too.
    const { passkeys, devices: behind } = this.undoReach(event, by.id);
    if (passkeys.length > 0) this.takePasskeys(deviceId, by, passkeys);
    result.removed = passkeys;
    result.signedOut = behind.filter(({ revokedAt }) => revokedAt === null).map(({ id }) => id);
    this.requireTrustToSignOut(by, deviceId, result.signedOut);
    for (const id of result.signedOut) this.revokeDevice(id);
    for (const { id } of behind) {
      this.sql.exec(
        "DELETE FROM device_invites WHERE created_by_device_id = ? AND used_at IS NULL",
        id,
      );
    }
    this.sql.exec(
      "UPDATE passkey_events SET undone_at = ?, undone_by_device_id = ? WHERE id = ?",
      now,
      deviceId,
      event.id,
    );
    this.dismissPasskeyNotice(event.id, deviceId);
    return result;
  }

  private getRemovedPasskey(id: string, now: number): PasskeyRecord | null {
    const row = this.sql
      .exec<RemovedPasskeyRow>(
        "SELECT * FROM removed_passkeys WHERE id = ? AND removed_at > ?",
        id,
        now - PASSKEY_RESTORE_MS,
      )
      .toArray()[0];
    return row ? rowToPasskey(row) : null;
  }

  /** Brings back the same credential and public key under the same id. */
  private restorePasskey(
    deviceId: string,
    by: PasskeyRecord,
    id: string,
    now: number,
  ): PasskeyRecord {
    const removed = this.getRemovedPasskey(id, now);
    if (!removed) {
      throw new HubError("passkey_undo_expired", "that passkey was removed too long ago");
    }
    if (this.getPasskeyByCredentialId(removed.credentialId)) {
      throw new HubError("passkey_exists", "this passkey is already registered");
    }
    const holds = [removed.recoveryHoldFrom, by.recoveryHoldFrom].filter((at) => at !== null);
    this.sql.exec(
      `INSERT INTO passkeys
         (id, credential_id, public_key, device_id, name, counter, transports, created_at,
          last_used_at, recovery_hold_from)
       SELECT id, credential_id, public_key, device_id, name, counter, transports, created_at,
              last_used_at, ?
         FROM removed_passkeys WHERE id = ?`,
      holds.length > 0 ? Math.max(...holds) : null,
      id,
    );
    this.sql.exec("DELETE FROM removed_passkeys WHERE id = ?", id);
    const restored = this.getPasskey(id)!;
    this.recordPasskeyEvent("restored", this.getDevice(deviceId)!, restored);
    return restored;
  }

  /** What this device still has to do before the app opens, if anything. */
  passkeyStepFor(deviceId: string, at?: number): ApiPasskeyStep | null {
    const device = this.getDevice(deviceId);
    if (!device || device.revokedAt !== null) return null;
    if (this.countPasskeys() === 0) return "add";
    if (device.passkeyStep === null) return null;
    const recovering =
      device.passkeyStep === "setup" &&
      device.passkeyRecoveryUntil !== null &&
      device.passkeyRecoveryUntil > (at ?? this.now());
    return recovering ? "recover" : "check";
  }

  private finishPasskeyStep(deviceId: string): void {
    this.sql.exec(
      "UPDATE devices SET passkey_step = NULL, passkey_recovery_until = NULL WHERE id = ?",
      deviceId,
    );
  }

  private requireActiveDevice(deviceId: string): DeviceRecord {
    const device = this.getDevice(deviceId);
    if (!device || device.revokedAt !== null) {
      throw new HubError("device_not_found", "this device is not signed in");
    }
    return device;
  }

  /**
   * Used when Require passkey is OFF: a device signed in by setup or invite link
   * must still finish its passkey step before approving or widening access.
   */
  private requireDeviceWithFinishedPasskeyStep(deviceId: string): DeviceRecord {
    const device = this.requireActiveDevice(deviceId);
    if (this.passkeyStepFor(deviceId) !== null) {
      throw new HubError("passkey_step_required", "Check your passkey on this device first.");
    }
    return device;
  }

  /**
   * Accepts a verified assertion inside the caller's transaction. Between the
   * signature check and here the passkey may have been removed or used again,
   * so check the row and its counter once more before saving the new counter.
   */
  private claimAssertion(
    deviceId: string,
    assertion: VerifiedAssertion,
    at: number,
  ): PasskeyRecord {
    this.requireActiveDevice(deviceId);
    const passkey = this.getPasskey(assertion.passkeyId);
    if (
      !passkey ||
      passkey.credentialId !== assertion.credentialId ||
      passkey.publicKey !== assertion.publicKey
    ) {
      throw new HubError("passkey_proof_invalid", "that passkey was removed");
    }
    this.saveCounter(passkey, assertion.newCounter, at);
    return passkey;
  }

  /** A counter only goes up. Synced passkeys always send zero. */
  private saveCounter(passkey: PasskeyRecord, counter: number, at: number): void {
    if ((counter > 0 || passkey.counter > 0) && counter <= passkey.counter) {
      throw new HubError("passkey_proof_invalid", "that passkey answer was already used");
    }
    this.sql.exec(
      "UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?",
      counter,
      at,
      passkey.id,
    );
  }

  getPasskey(passkeyId: string): PasskeyRecord | null {
    const row = this.sql
      .exec<PasskeyRow>("SELECT * FROM passkeys WHERE id = ?", passkeyId)
      .toArray()[0];
    return row ? rowToPasskey(row) : null;
  }

  getPasskeyByCredentialId(credentialId: string): PasskeyRecord | null {
    const row = this.sql
      .exec<PasskeyRow>("SELECT * FROM passkeys WHERE credential_id = ?", credentialId)
      .toArray()[0];
    return row ? rowToPasskey(row) : null;
  }

  listPasskeys(): PasskeyRecord[] {
    return this.sql
      .exec<PasskeyRow>("SELECT * FROM passkeys ORDER BY created_at ASC, rowid ASC")
      .toArray()
      .map(rowToPasskey);
  }

  countPasskeys(): number {
    return (
      this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM passkeys").toArray()[0]
        ?.count ?? 0
    );
  }

  /**
   * Stores a challenge for one exact action by one signed-in device. Each
   * device keeps only its newest few, so none can fill Hub storage.
   */
  createPasskeyChallenge(input: {
    challenge: string;
    purpose: PasskeyChallengePurpose;
    deviceId: string;
    subject: object;
    ttlMs: number;
  }): void {
    const now = this.now();
    this.tx(() => {
      this.requireActiveDevice(input.deviceId);
      this.sql.exec("DELETE FROM passkey_challenges WHERE expires_at <= ?", now);
      this.sql.exec(
        `DELETE FROM passkey_challenges WHERE device_id = ? AND id NOT IN (
           SELECT id FROM passkey_challenges WHERE device_id = ?
            ORDER BY created_at DESC, rowid DESC LIMIT ?)`,
        input.deviceId,
        input.deviceId,
        MAX_PASSKEY_CHALLENGES_PER_DEVICE - 1,
      );
      this.sql.exec(
        `INSERT INTO passkey_challenges
           (id, challenge, purpose, device_id, subject_json, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        newId("pch_"),
        input.challenge,
        input.purpose,
        input.deviceId,
        JSON.stringify(input.subject),
        now + input.ttlMs,
        now,
      );
    });
  }

  /**
   * Deletes the challenge and returns what it was issued for, or null. It is
   * single use even when the caller got the purpose or device wrong.
   */
  consumePasskeyChallenge(input: {
    challenge: string;
    purpose: PasskeyChallengePurpose;
    deviceId: string;
  }): Record<string, unknown> | null {
    const now = this.now();
    return this.tx(() => {
      const row = this.sql
        .exec<PasskeyChallengeRow>(
          "SELECT * FROM passkey_challenges WHERE challenge = ?",
          input.challenge,
        )
        .toArray()[0];
      if (!row) return null;
      this.sql.exec("DELETE FROM passkey_challenges WHERE id = ?", row.id);
      if (
        row.expires_at <= now ||
        row.purpose !== input.purpose ||
        row.device_id !== input.deviceId
      ) {
        return null;
      }
      return JSON.parse(row.subject_json) as Record<string, unknown>;
    });
  }

  // -------------------------------------------------------------------------
  // Account-wide "Require passkey" switch
  // -------------------------------------------------------------------------

  private writeRequirePasskeySetting(enabled: boolean): void {
    this.sql.exec(
      `INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      REQUIRE_PASSKEY_SETTING_KEY,
      JSON.stringify(enabled),
      this.now(),
    );
  }

  /**
   * The single shared answer to "is a passkey proof required for approvals and
   * access-widening changes?". Missing value defaults to ON (true).
   */
  isPasskeyRequired(): boolean {
    const row = this.sql
      .exec<{ value_json: string }>(
        "SELECT value_json FROM hub_settings WHERE key = ?",
        REQUIRE_PASSKEY_SETTING_KEY,
      )
      .toArray()[0];
    if (!row) return true;
    try {
      return JSON.parse(row.value_json) !== false;
    } catch {
      return true;
    }
  }

  /**
   * Changes the account-wide "Require passkey" setting inside one transaction.
   * Turning ON is free for any signed-in device (refused if no passkey exists).
   * Turning OFF always needs a fresh WebAuthn assertion and ends open windows.
   */
  setRequirePasskey(
    enabled: boolean,
    deviceId: string,
    assertion?: VerifiedAssertion,
  ): void {
    const now = this.now();
    this.tx(() => {
      const device = this.requireActiveDevice(deviceId);
      if (enabled) {
        if (this.countPasskeys() === 0) {
          throw new HubError("no_passkey", "add a passkey first");
        }
        const wasRequired = this.isPasskeyRequired();
        this.writeRequirePasskeySetting(true);
        if (!wasRequired) {
          this.recordPasskeyEvent("require-passkey-on", device, null);
        }
        return;
      }
      if (!assertion) {
        throw new HubError("passkey_proof_required", "turning this off needs your passkey");
      }
      this.claimAssertion(deviceId, assertion, now);
      const wasRequired = this.isPasskeyRequired();
      this.writeRequirePasskeySetting(false);
      this.sql.exec("DELETE FROM approval_delegations");
      if (wasRequired) {
        this.recordPasskeyEvent("require-passkey-off", device, null);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Approval window and delegated approval keys
  // -------------------------------------------------------------------------

  /** Asking more often takes nothing but a signed-in device. Anything else is refused. */
  shortenApprovalWindow(deviceId: string, choice: ApprovalWindowChoice): DeviceRecord {
    return this.tx(() => {
      const device = this.requireActiveDevice(deviceId);
      if (!isShorterApprovalWindow(choice, device.approvalWindow)) {
        throw new HubError("passkey_proof_required", "this change needs one of your passkeys");
      }
      this.saveApprovalWindow(deviceId, choice);
      return this.getDevice(deviceId)!;
    });
  }

  /** Ends the current window too, so the new choice starts clean. */
  private saveApprovalWindow(deviceId: string, choice: ApprovalWindowChoice): void {
    if (!isApprovalWindowChoice(choice)) {
      throw new HubError(
        "approval_window_invalid",
        "choose every time, 5 minutes, 15 minutes, until restart or sign-out, or until logged out",
      );
    }
    this.sql.exec("DELETE FROM approval_delegations WHERE device_id = ?", deviceId);
    this.sql.exec(
      `UPDATE devices SET approval_window_mode = ?, approval_window_minutes = ?,
         approval_window_persistent = ? WHERE id = ?`,
      typeof choice === "number" ? "timed" : "session",
      typeof choice === "number" ? choice : 0,
      choice === APPROVAL_WINDOW_TRUSTED ? 1 : 0,
      deviceId,
    );
  }

  createDelegation(input: {
    deviceId: string;
    assertion: VerifiedAssertion;
    publicKey: string;
    window: ApprovalWindowChoice;
  }): ApprovalDelegationRecord {
    const now = this.now();
    return this.tx(() => {
      const passkey = this.claimAssertion(input.deviceId, input.assertion, now);
      const device = this.requireActiveDevice(input.deviceId);
      // The setting may have changed while the passkey prompt was open.
      if (input.window === 0 || device.approvalWindow !== input.window) {
        throw new HubError("approval_window_invalid", "the passkey setting for this device changed");
      }
      let expiresAt: number | null = null;
      if (typeof input.window === "number") {
        const windowMs = Math.min(input.window * 60_000, MAX_APPROVAL_WINDOW_MS);
        if (windowMs <= 0) {
          throw new HubError("approval_window_invalid", "the passkey setting for this device changed");
        }
        expiresAt = now + windowMs;
      }
      this.sql.exec(
        "DELETE FROM approval_delegations WHERE expires_at IS NOT NULL AND expires_at <= ?",
        now,
      );
      this.sql.exec(
        `DELETE FROM approval_delegations WHERE device_id = ? AND id NOT IN (
           SELECT id FROM approval_delegations WHERE device_id = ?
            ORDER BY issued_at DESC, rowid DESC LIMIT ?)`,
        device.id,
        device.id,
        MAX_DELEGATIONS_PER_DEVICE - 1,
      );
      const id = newId("adl_");
      this.sql.exec(
        `INSERT INTO approval_delegations
           (id, device_id, passkey_id, credential_id, public_key, issued_at, expires_at, persistent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        device.id,
        passkey.id,
        passkey.credentialId,
        input.publicKey,
        now,
        expiresAt,
        input.window === APPROVAL_WINDOW_TRUSTED ? 1 : 0,
      );
      return this.getDelegation(id)!;
    });
  }

  getDelegation(id: string): ApprovalDelegationRecord | null {
    const row = this.sql
      .exec<ApprovalDelegationRow>("SELECT * FROM approval_delegations WHERE id = ?", id)
      .toArray()[0];
    return row ? rowToDelegation(row) : null;
  }

  /** The windows this device can still approve with, so a page can drop its own. */
  usableDelegationIds(deviceId: string): string[] {
    return this.sql
      .exec<{ id: string }>("SELECT id FROM approval_delegations WHERE device_id = ?", deviceId)
      .toArray()
      .map(({ id }) => id)
      .filter((id) => this.usableDelegation(id, deviceId) !== null);
  }

  /** The delegation, only if this device may still approve with it now. */
  usableDelegation(id: string, deviceId: string, at?: number): ApprovalDelegationRecord | null {
    const now = at ?? this.now();
    const delegation = this.getDelegation(id);
    const device = this.getDevice(deviceId);
    if (!delegation || !device || device.revokedAt !== null) return null;
    if (delegation.deviceId !== deviceId || device.approvalWindow === 0) return null;
    if (delegation.issuedAt > now) return null;
    if (delegation.expiresAt === null) {
      const required = delegation.persistent ? APPROVAL_WINDOW_TRUSTED : APPROVAL_WINDOW_SESSION;
      if (device.approvalWindow !== required) return null;
    } else {
      if (delegation.persistent || typeof device.approvalWindow !== "number") return null;
      if (delegation.expiresAt <= now) return null;
      if (delegation.expiresAt - delegation.issuedAt > MAX_APPROVAL_WINDOW_MS) return null;
    }
    const passkey = this.getPasskey(delegation.passkeyId);
    if (!passkey || passkey.credentialId !== delegation.credentialId) return null;
    return delegation;
  }

  /**
   * Stores a random challenge for at most five minutes. Expired rows are
   * removed and the table is capped so a client cannot fill Hub storage.
   */
  createWebAuthnChallenge(input: {
    challenge: string;
    purpose: WebAuthnChallengePurpose;
    deviceId?: string | null;
    expiresAt: number;
    createdAt?: number;
  }): WebAuthnChallengeRecord {
    const challenge = input.challenge.trim();
    if (!challenge) {
      throw new HubError("invalid_webauthn_challenge", "challenge is required");
    }
    if (input.purpose === "register") {
      if (!input.deviceId || !this.getDevice(input.deviceId)) {
        throw new HubError("device_not_found", "registration challenge needs a device");
      }
    } else if (input.deviceId) {
      throw new HubError(
        "invalid_webauthn_challenge",
        "sign-in challenges are not bound to a device",
      );
    }
    const createdAt = input.createdAt ?? this.now();
    if (input.expiresAt <= createdAt) {
      throw new HubError("invalid_webauthn_challenge", "challenge must expire in the future");
    }
    return this.tx(() => {
      this.sql.exec("DELETE FROM webauthn_challenges WHERE expires_at <= ?", createdAt);
      if (input.purpose === "signin") {
        // A public sign-in request may evict only older sign-in challenges.
        // It must never evict a registration challenge held by the owner.
        const count =
          this.sql
            .exec<{ count: number }>(
              "SELECT COUNT(*) AS count FROM webauthn_challenges WHERE purpose = 'signin'",
            )
            .toArray()[0]?.count ?? 0;
        if (count >= MAX_SIGNIN_WEBAUTHN_CHALLENGES) {
          const excess = count - MAX_SIGNIN_WEBAUTHN_CHALLENGES + 1;
          for (const row of this.sql
            .exec<{ id: string }>(
              `SELECT id FROM webauthn_challenges
                 WHERE purpose = 'signin'
                 ORDER BY created_at ASC, rowid ASC LIMIT ?`,
              excess,
            )
            .toArray()) {
            this.sql.exec("DELETE FROM webauthn_challenges WHERE id = ?", row.id);
          }
        }
      } else {
        // Registration is already limited to signed-in devices. Cap each
        // device separately so one device cannot flood the shared table.
        const count =
          this.sql
            .exec<{ count: number }>(
              `SELECT COUNT(*) AS count FROM webauthn_challenges
                 WHERE purpose = 'register' AND device_id = ?`,
              input.deviceId,
            )
            .toArray()[0]?.count ?? 0;
        if (count >= MAX_REGISTRATION_WEBAUTHN_CHALLENGES_PER_DEVICE) {
          const excess = count - MAX_REGISTRATION_WEBAUTHN_CHALLENGES_PER_DEVICE + 1;
          for (const row of this.sql
            .exec<{ id: string }>(
              `SELECT id FROM webauthn_challenges
                 WHERE purpose = 'register' AND device_id = ?
                 ORDER BY created_at ASC, rowid ASC LIMIT ?`,
              input.deviceId,
              excess,
            )
            .toArray()) {
            this.sql.exec("DELETE FROM webauthn_challenges WHERE id = ?", row.id);
          }
        }
      }
      const id = newId("wch_");
      this.sql.exec(
        `INSERT INTO webauthn_challenges
           (id, challenge, purpose, device_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        challenge,
        input.purpose,
        input.deviceId ?? null,
        input.expiresAt,
        createdAt,
      );
      return rowToWebAuthnChallenge(
        this.sql
          .exec<WebAuthnChallengeRow>(
            "SELECT * FROM webauthn_challenges WHERE id = ?",
            id,
          )
          .toArray()[0]!,
      );
    });
  }

  getWebAuthnChallenge(challenge: string): WebAuthnChallengeRecord | null {
    const row = this.sql
      .exec<WebAuthnChallengeRow>(
        "SELECT * FROM webauthn_challenges WHERE challenge = ?",
        challenge,
      )
      .toArray()[0];
    return row ? rowToWebAuthnChallenge(row) : null;
  }

  /**
   * Deletes the challenge and reports why it cannot be used. Deletion and the
   * checks happen in one transaction, so a challenge is single use even when
   * verification fails or the caller sends the wrong purpose or device.
   */
  consumeWebAuthnChallenge(input: {
    challenge: string;
    purpose: WebAuthnChallengePurpose;
    deviceId?: string | null;
    now?: number;
  }):
    | { status: "ok"; challenge: WebAuthnChallengeRecord }
    | { status: "missing" | "expired" | "purpose" | "device" } {
    const now = input.now ?? this.now();
    return this.tx(() => {
      const row = this.sql
        .exec<WebAuthnChallengeRow>(
          "SELECT * FROM webauthn_challenges WHERE challenge = ?",
          input.challenge,
        )
        .toArray()[0];
      if (!row) return { status: "missing" as const };
      this.sql.exec("DELETE FROM webauthn_challenges WHERE id = ?", row.id);
      if (row.expires_at <= now) return { status: "expired" as const };
      if (row.purpose !== input.purpose) return { status: "purpose" as const };
      if (input.purpose === "register" && row.device_id !== input.deviceId) {
        return { status: "device" as const };
      }
      if (input.purpose === "signin" && row.device_id !== null) {
        return { status: "purpose" as const };
      }
      return { status: "ok" as const, challenge: rowToWebAuthnChallenge(row) };
    });
  }

  // -------------------------------------------------------------------------
  // Memories (+ FTS5 with clean LIKE fallback)
  // -------------------------------------------------------------------------

  private assertNoActiveMemoryDuplicate(
    scope: MemoryScope,
    botId: string | null,
    canonicalText: string,
    excludeId?: string,
  ): void {
    const conditions = ["scope = ?", "deleted_at IS NULL", "canonical_text = ?"];
    const params: Array<string | null> = [scope, canonicalText];
    if (botId === null) {
      conditions.push("bot_id IS NULL");
    } else {
      conditions.push("bot_id = ?");
      params.push(botId);
    }
    if (excludeId !== undefined) {
      conditions.push("id <> ?");
      params.push(excludeId);
    }
    const duplicate = this.sql
      .exec<{
        id: string;
      }>(`SELECT id FROM memories WHERE ${conditions.join(" AND ")} LIMIT 1`, ...params)
      .toArray();
    if (duplicate.length > 0) {
      throw new HubError("memory_duplicate", `memory already exists as ${duplicate[0]!.id}`);
    }
  }

  private memorySuppressionKey(): Buffer {
    const row = this.sql
      .exec<{ value_json: string }>(
        "SELECT value_json FROM hub_settings WHERE key = ?",
        MEMORY_SUPPRESSION_KEY_SETTING,
      )
      .toArray()[0];
    if (!row) {
      const key = randomBytes(32);
      this.sql.exec(
        "INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)",
        MEMORY_SUPPRESSION_KEY_SETTING,
        JSON.stringify(key.toString("hex")),
        this.now(),
      );
      return key;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value_json);
    } catch {
      throw new Error("memory suppression key is malformed");
    }
    if (typeof parsed !== "string" || !/^[0-9a-f]{64}$/.test(parsed)) {
      throw new Error("memory suppression key is malformed");
    }
    return Buffer.from(parsed, "hex");
  }

  private memorySuppressionDigest(
    key: Buffer,
    scopeKey: string,
    canonicalText: string,
  ): string {
    return createHmac("sha256", key)
      .update(`${scopeKey}\0${canonicalText}`)
      .digest("hex");
  }

  private addMemorySuppression(
    scopeKey: string,
    canonicalText: string,
    reason: MemorySuppressionReason,
  ): void {
    const digest = this.memorySuppressionDigest(
      this.memorySuppressionKey(),
      scopeKey,
      canonicalText,
    );
    this.sql.exec(
      `INSERT INTO memory_suppressions (scope_key, digest, reason, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(scope_key, digest) DO UPDATE SET
         reason = excluded.reason,
         created_at = excluded.created_at`,
      scopeKey,
      digest,
      reason,
      this.now(),
    );
  }

  /**
   * Whether a bot may not save this text. An owner request in chat clears only
   * suppressions older than the message that made it.
   */
  private isMemorySuppressed(
    canonicalText: string,
    scopeKeys: readonly string[],
    ownerRequestedAt: number | null,
  ): boolean {
    const key = this.memorySuppressionKey();
    for (const scopeKey of new Set(scopeKeys)) {
      const digest = this.memorySuppressionDigest(key, scopeKey, canonicalText);
      const rows = this.sql
        .exec<{ created_at: number }>(
          "SELECT created_at FROM memory_suppressions WHERE scope_key = ? AND digest = ? LIMIT 1",
          scopeKey,
          digest,
        )
        .toArray();
      const row = rows[0];
      if (row && (ownerRequestedAt === null || row.created_at >= ownerRequestedAt)) return true;
    }
    return false;
  }

  /**
   * A number that rises whenever an existing memory this bot can see changes or
   * goes away. Adding a memory does not raise it.
   */
  getMemoryEpoch(botId: string): number {
    return this.readMemoryEpoch("global") + this.readMemoryEpoch(`bot:${botId}`);
  }

  private readMemoryEpoch(scopeKey: string): number {
    const row = this.sql
      .exec<{ value_json: string }>(
        "SELECT value_json FROM hub_settings WHERE key = ?",
        MEMORY_EPOCH_SETTING_PREFIX + scopeKey,
      )
      .toArray()[0];
    if (!row) return 0;
    const value: unknown = JSON.parse(row.value_json);
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error("memory epoch is malformed");
    }
    return value;
  }

  private raiseMemoryEpoch(scopeKey: string): void {
    this.sql.exec(
      `INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      MEMORY_EPOCH_SETTING_PREFIX + scopeKey,
      JSON.stringify(this.readMemoryEpoch(scopeKey) + 1),
      this.now(),
    );
  }

  private liftMemorySuppression(scopeKey: string, canonicalText: string): void {
    const digest = this.memorySuppressionDigest(
      this.memorySuppressionKey(),
      scopeKey,
      canonicalText,
    );
    this.sql.exec(
      "DELETE FROM memory_suppressions WHERE scope_key = ? AND digest = ?",
      scopeKey,
      digest,
    );
  }

  createMemory(input: {
    id?: string;
    scope: MemoryScope;
    botId?: string | null;
    kind: MemoryKind;
    text: string;
    canonicalText?: string;
    sourceMsgId?: string | null;
    sourceSessionId?: string | null;
    sourceRunId?: string | null;
    author?: "bot" | "owner" | null;
    authorBotId?: string | null;
    createdAt?: number;
    allowRandom?: boolean;
  }): MemoryRecord {
    return this.tx(() => {
      const memory = this.createMemoryInTx(input);
      this.purgeDeletedMemories(this.now() - MEMORY_RETENTION_MS);
      return memory;
    });
  }

  private assertMemoryTextIsSafe(text: string, byOwner: boolean, allowRandom = false): void {
    const filtered = filterMemoryText(text);
    if (filtered.allowed) return;
    if (byOwner && filtered.onlyRandom) {
      if (allowRandom) return;
      throw new HubError("memory_random", MEMORY_RANDOM_TEXT_MESSAGE);
    }
    throw new HubError(
      "memory_secret",
      `memory text was rejected: ${filtered.reason ?? "sensitive content"}`,
    );
  }

  private createMemoryInTx(input: {
    id?: string;
    scope: MemoryScope;
    botId?: string | null;
    kind: MemoryKind;
    text: string;
    canonicalText?: string;
    sourceMsgId?: string | null;
    sourceSessionId?: string | null;
    sourceRunId?: string | null;
    author?: "bot" | "owner" | null;
    authorBotId?: string | null;
    createdAt?: number;
    ownerRequestedAt?: number | null;
    /** The owner saves text that only looks random. A known key shape stays refused. */
    allowRandom?: boolean;
  }): MemoryRecord {
    if (!(MEMORY_SCOPES as readonly string[]).includes(input.scope)) {
      throw new HubError("memory_invalid_scope", "memory scope must be bot or global");
    }
    if (!(MEMORY_KINDS as readonly string[]).includes(input.kind)) {
      throw new HubError("memory_invalid_kind", "invalid memory kind");
    }
    const normalizedText = input.text.trim();
    if (normalizedText.length === 0 || [...normalizedText].length > MAX_MEMORY_CHARS) {
      throw new HubError(
        "memory_invalid_text",
        `memory text must be 1–${MAX_MEMORY_CHARS} characters`,
      );
    }
    const botId = input.scope === "global" ? null : (input.botId ?? null);
    if (input.scope === "bot") {
      if (!botId) {
        throw new HubError("memory_invalid_bot_scope", "bot-scoped memory requires botId");
      }
      this.assertBotExists(botId);
    } else if (input.botId !== undefined && input.botId !== null) {
      throw new HubError("memory_invalid_bot_scope", "global memory must not specify a botId");
    }
    this.assertMemoryTextIsSafe(normalizedText, input.author === "owner", input.allowRandom);
    const canonicalText = normalizeCanonicalMemory(input.canonicalText ?? normalizedText);
    const timestamp = input.createdAt ?? this.now();
    const id = input.id ?? newId("mem_");
    this.assertNoActiveMemoryDuplicate(input.scope, botId, canonicalText);
    const scopeKey = memoryScopeKey(input.scope, botId);
    const isOwner = input.author === "owner";
    const ownerRequestedAt = input.ownerRequestedAt ?? null;
    if (!isOwner) {
      const authorBotId = input.authorBotId ?? botId;
      const suppressedScopes = ["global"];
      if (authorBotId !== null) suppressedScopes.push(`bot:${authorBotId}`);
      if (this.isMemorySuppressed(canonicalText, suppressedScopes, ownerRequestedAt)) {
        throw new HubError("memory_suppressed", MEMORY_SUPPRESSED_MESSAGE);
      }
    }
    const countConditions = ["scope = ?", "deleted_at IS NULL"];
    const countParams: Array<string | null> = [input.scope];
    if (botId === null) {
      countConditions.push("bot_id IS NULL");
    } else {
      countConditions.push("bot_id = ?");
      countParams.push(botId);
    }
    const countRow = this.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM memories WHERE ${countConditions.join(" AND ")}`,
        ...countParams,
      )
      .toArray()[0];
    if ((countRow?.count ?? 0) >= MAX_MEMORIES_PER_SCOPE) {
      throw new HubError(
        "memory_limit",
        `Memory is full: it already has ${MAX_MEMORIES_PER_SCOPE} memories. Delete some that are no longer needed.`,
      );
    }
    this.sql.exec(
      `INSERT INTO memories
         (id, scope, bot_id, kind, text, canonical_text, source_msg_id,
          source_session_id, source_run_id, author, author_bot_id,
          created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      id,
      input.scope,
      botId,
      input.kind,
      normalizedText,
      canonicalText,
      input.sourceMsgId ?? null,
      input.sourceSessionId ?? null,
      input.sourceRunId ?? null,
      input.author ?? null,
      input.authorBotId ?? null,
      timestamp,
      timestamp,
    );
    if (isOwner || ownerRequestedAt !== null) {
      this.liftMemorySuppression(scopeKey, canonicalText);
    }
    return this.getMemory(id)!;
  }

  getMemory(memoryId: string): MemoryRecord | null {
    const row = this.sql
      .exec<MemoryRow>("SELECT * FROM memories WHERE id = ?", memoryId)
      .toArray()[0];
    return row ? rowToMemory(row) : null;
  }

  listMemories(
    filter: {
      scope?: MemoryScope;
      botId?: string | null;
      kind?: MemoryKind;
      includeDeleted?: boolean;
    } = {},
  ): MemoryRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number | null> = [];
    if (filter.scope !== undefined) {
      conditions.push("scope = ?");
      params.push(filter.scope);
    }
    if (filter.botId !== undefined) {
      if (filter.botId === null) {
        conditions.push("bot_id IS NULL");
      } else {
        conditions.push("bot_id = ?");
        params.push(filter.botId);
      }
    }
    if (filter.kind !== undefined) {
      conditions.push("kind = ?");
      params.push(filter.kind);
    }
    if (!filter.includeDeleted) {
      conditions.push("deleted_at IS NULL");
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.sql
      .exec<MemoryRow>(
        `SELECT * FROM memories ${where}
         ORDER BY created_at DESC, rowid DESC`,
        ...params,
      )
      .toArray()
      .map(rowToMemory);
  }

  updateMemory(
    memoryId: string,
    patch: { text?: string; kind?: MemoryKind; canonicalText?: string; allowRandom?: boolean },
  ): MemoryRecord {
    const current = this.getMemory(memoryId);
    if (!current) {
      throw new HubError("memory_not_found", `memory ${memoryId} does not exist`);
    }
    const kind = patch.kind ?? current.kind;
    if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
      throw new HubError("memory_invalid_kind", "invalid memory kind");
    }
    const text = patch.text === undefined ? current.text : patch.text.trim();
    if (text.length === 0 || [...text].length > MAX_MEMORY_CHARS) {
      throw new HubError(
        "memory_invalid_text",
        `memory text must be 1–${MAX_MEMORY_CHARS} characters`,
      );
    }
    // Only the owner edits a memory.
    if (patch.text !== undefined) this.assertMemoryTextIsSafe(text, true, patch.allowRandom);
    const canonicalText =
      patch.canonicalText !== undefined
        ? normalizeCanonicalMemory(patch.canonicalText)
        : patch.text !== undefined
          ? normalizeCanonicalMemory(text)
          : current.canonicalText;
    return this.tx(() => {
      if (current.deletedAt === null) {
        this.assertNoActiveMemoryDuplicate(current.scope, current.botId, canonicalText, memoryId);
      }
      this.sql.exec(
        `UPDATE memories
           SET kind = ?, text = ?, canonical_text = ?, updated_at = ?
         WHERE id = ?`,
        kind,
        text,
        canonicalText,
        this.now(),
        memoryId,
      );
      if (current.deletedAt === null) {
        const scopeKey = memoryScopeKey(current.scope, current.botId);
        this.liftMemorySuppression(scopeKey, canonicalText);
        this.raiseMemoryEpoch(scopeKey);
      }
      return this.getMemory(memoryId)!;
    });
  }

  private markMemoryDeleted(memoryId: string, timestamp: number): void {
    this.sql.exec(
      "UPDATE memories SET deleted_at = ?, updated_at = ? WHERE id = ?",
      timestamp,
      timestamp,
      memoryId,
    );
  }

  private softDeleteMemory(memoryId: string, timestamp: number): MemoryRecord {
    this.markMemoryDeleted(memoryId, timestamp);
    const deleted = this.getMemory(memoryId)!;
    this.raiseMemoryEpoch(memoryScopeKey(deleted.scope, deleted.botId));
    return deleted;
  }

  deleteMemory(memoryId: string, at?: number): MemoryRecord {
    return this.tx(() => {
      const current = this.getMemory(memoryId);
      if (!current) {
        throw new HubError("memory_not_found", `memory ${memoryId} does not exist`);
      }
      const timestamp = at ?? this.now();
      const deleted = this.softDeleteMemory(memoryId, timestamp);
      this.addMemorySuppression(
        memoryScopeKey(current.scope, current.botId),
        current.canonicalText,
        "owner_delete",
      );
      this.purgeDeletedMemories(timestamp - MEMORY_RETENTION_MS);
      return deleted;
    });
  }

  restoreMemory(memoryId: string): MemoryRecord {
    return this.tx(() => {
      const current = this.getMemory(memoryId);
      if (!current) {
        throw new HubError("memory_not_found", `memory ${memoryId} does not exist`);
      }
      this.assertNoActiveMemoryDuplicate(
        current.scope,
        current.botId,
        current.canonicalText,
        memoryId,
      );
      this.sql.exec(
        "UPDATE memories SET deleted_at = NULL, updated_at = ? WHERE id = ?",
        this.now(),
        memoryId,
      );
      const scopeKey = memoryScopeKey(current.scope, current.botId);
      this.liftMemorySuppression(scopeKey, current.canonicalText);
      this.raiseMemoryEpoch(scopeKey);
      return this.getMemory(memoryId)!;
    });
  }

  private readMemoryToolCall(
    runId: string,
    botId: string,
    callId: string,
    requestKey: string,
  ): MemoryToolWriteResult | null {
    const row = this.sql
      .exec<MemoryToolCallRow>(
        "SELECT * FROM memory_tool_calls WHERE run_id = ? AND bot_id = ? AND call_id = ? AND request_key = ?",
        runId,
        botId,
        callId,
        requestKey,
      )
      .toArray()[0];
    if (!row) return null;
    const memory = this.getMemory(row.memory_id);
    if (!memory) {
      throw new HubError("memory_not_found", `memory ${row.memory_id} does not exist`);
    }
    const replaced = row.replaced_id ? this.getMemory(row.replaced_id) : null;
    return {
      action: row.action as MemoryToolWriteResult["action"],
      memory,
      replaced,
      outcomeText: row.outcome_text,
    };
  }

  private insertMemoryToolCall(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    requestKey: string;
    action: MemoryToolWriteResult["action"];
    memoryId: string;
    replacedId: string | null;
    outcomeText: string;
  }): void {
    this.sql.exec(
      `INSERT INTO memory_tool_calls
         (call_id, run_id, bot_id, session_id, request_key, action, memory_id, replaced_id, outcome_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.callId,
      input.runId,
      input.botId,
      input.sessionId,
      input.requestKey,
      input.action,
      input.memoryId,
      input.replacedId,
      input.outcomeText,
      this.now(),
    );
  }

  /** Save or replace a memory once per tool call id, in a single transaction. */
  applyMemorySave(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    scope: MemoryScope;
    kind: MemoryKind;
    text: string;
    replaces?: string | null;
    /** When the owner wrote the chat message that asks for this text again. */
    ownerRequestedAt?: number | null;
  }): MemoryToolWriteResult {
    return this.tx(() => {
      const requestKey = JSON.stringify({
        action: input.replaces ? "replace" : "save",
        kind: input.kind,
        scope: input.scope,
        text: input.text.trim(),
        replaces: input.replaces ?? null,
      });
      const existing = this.readMemoryToolCall(
        input.runId,
        input.botId,
        input.callId,
        requestKey,
      );
      if (existing) return existing;

      let replaced: MemoryRecord | null = null;
      let action: MemoryToolWriteResult["action"] = "saved";
      if (input.replaces) {
        const candidate = this.getMemory(input.replaces);
        if (
          !candidate ||
          candidate.deletedAt !== null ||
          (candidate.scope === "bot" && candidate.botId !== input.botId)
        ) {
          throw new HubError("memory_not_found", `memory ${input.replaces} does not exist`);
        }
        replaced = candidate;
        this.softDeleteMemory(candidate.id, this.now());
        action = "replaced";
      }
      const memory = this.createMemoryInTx({
        scope: input.scope,
        botId: input.scope === "bot" ? input.botId : null,
        kind: input.kind,
        text: input.text,
        sourceSessionId: input.sessionId,
        sourceRunId: input.runId,
        author: "bot",
        authorBotId: input.botId,
        ownerRequestedAt: input.ownerRequestedAt ?? null,
      });
      const outcomeText =
        action === "replaced"
          ? `Memory replaced (id ${memory.id}).`
          : `Remembered (id ${memory.id}).`;
      this.insertMemoryToolCall({
        callId: input.callId,
        runId: input.runId,
        botId: input.botId,
        sessionId: input.sessionId,
        requestKey,
        action,
        memoryId: memory.id,
        replacedId: replaced?.id ?? null,
        outcomeText,
      });
      this.purgeDeletedMemories(this.now() - MEMORY_RETENTION_MS);
      return { action, memory, replaced, outcomeText };
    });
  }

  /** Forget a memory once per tool call id, in a single transaction. */
  applyMemoryForget(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    id: string;
  }): MemoryToolWriteResult {
    return this.tx(() => {
      const requestKey = `forget:${input.id}`;
      const existing = this.readMemoryToolCall(
        input.runId,
        input.botId,
        input.callId,
        requestKey,
      );
      if (existing) return existing;
      const memory = this.getMemory(input.id);
      if (
        !memory ||
        memory.deletedAt !== null ||
        (memory.scope === "bot" && memory.botId !== input.botId)
      ) {
        throw new HubError("memory_not_found", `memory ${input.id} does not exist`);
      }
      const deleted = this.softDeleteMemory(input.id, this.now());
      this.addMemorySuppression(
        memoryScopeKey(memory.scope, memory.botId),
        memory.canonicalText,
        "bot_forget",
      );
      const outcomeText = `Forgotten (id ${deleted.id}).`;
      this.insertMemoryToolCall({
        callId: input.callId,
        runId: input.runId,
        botId: input.botId,
        sessionId: input.sessionId,
        requestKey,
        action: "forgotten",
        memoryId: deleted.id,
        replacedId: null,
        outcomeText,
      });
      this.purgeDeletedMemories(this.now() - MEMORY_RETENTION_MS);
      return { action: "forgotten", memory: deleted, replaced: null, outcomeText };
    });
  }

  // -------------------------------------------------------------------------
  // Dream batches
  // -------------------------------------------------------------------------

  /** What a Dream may read, or null when this bot does not learn. */
  readDreamBase(botId: string): DreamBase | null {
    const bot = this.getBot(botId);
    if (!bot?.autoMemory) return null;
    const memories = this.listMemories({ scope: "bot", botId });
    const settled = this.sql
      .exec<{ at: number | null; undone: number | null }>(
        `SELECT MAX(created_at) AS at,
                MAX(CASE WHEN restored_from IS NOT NULL THEN created_at END) AS undone
           FROM soul_versions WHERE bot_id = ? AND author = 'owner'`,
        botId,
      )
      .one();
    const forgottenAt = this.sql
      .exec<{ at: number | null }>(
        "SELECT MAX(created_at) AS at FROM memory_suppressions WHERE scope_key IN ('global', ?)",
        `bot:${botId}`,
      )
      .one().at;
    return {
      soul: {
        text: bot.soul,
        version: bot.soulVersion,
        locks: bot.soulLocks,
        settledAt: settled.at ?? 0,
        undoneAt: settled.undone ?? 0,
      },
      memories,
      forgotten: this.forgottenSources(botId),
      version: createHash("sha256")
        .update(
          JSON.stringify([
            this.readMemoryEpoch(`bot:${botId}`),
            forgottenAt,
            memories.map((memory) => [memory.id, memory.updatedAt]),
          ]),
        )
        .digest("hex"),
    };
  }

  /**
   * The messages and runs that forgotten memories came from, and the runs that
   * forgot them. A replaced memory leads to the one before it. This lasts as long
   * as the deleted text; the same words stay refused after that.
   */
  private forgottenSources(botId: string): DreamForgotten {
    const deleted = this.sql
      .exec<MemoryRow>(
        "SELECT * FROM memories WHERE deleted_at IS NOT NULL AND (scope = 'global' OR bot_id = ?)",
        botId,
      )
      .toArray()
      .map(rowToMemory);
    const byId = new Map(deleted.map((memory) => [memory.id, memory]));
    const gone = new Set(
      deleted
        .filter((memory) =>
          this.isMemorySuppressed(
            memory.canonicalText,
            [memoryScopeKey(memory.scope, memory.botId)],
            null,
          ),
        )
        .map((memory) => memory.id),
    );
    const messages = new Set<string>();
    const runs = new Set<string>();
    if (gone.size === 0) return { messages: [], runs: [] };

    const calls = this.sql
      .exec<{ action: string; run_id: string; memory_id: string; replaced_id: string | null }>(
        "SELECT action, run_id, memory_id, replaced_id FROM memory_tool_calls",
      )
      .toArray();
    for (const call of calls) {
      if (call.action === "forgotten" && gone.has(call.memory_id)) runs.add(call.run_id);
    }
    const ops = this.sql
      .exec<{ memory_id: string; previous_id: string | null; evidence_json: string }>(
        `SELECT o.memory_id, o.previous_id, o.evidence_json FROM memory_batch_ops o
           JOIN memory_batches b ON b.id = o.batch_id
          WHERE b.bot_id = ? AND o.memory_id IS NOT NULL`,
        botId,
      )
      .toArray();
    // A set also visits what is added while it is read.
    for (const id of gone) {
      const memory = byId.get(id);
      if (memory?.sourceMsgId) messages.add(memory.sourceMsgId);
      if (memory?.sourceRunId) runs.add(memory.sourceRunId);
      for (const call of calls) {
        if (call.memory_id === id && call.replaced_id) gone.add(call.replaced_id);
      }
      for (const op of ops) {
        if (op.memory_id !== id) continue;
        for (const item of JSON.parse(op.evidence_json) as DreamEvidence[]) {
          messages.add(item.messageId);
        }
        if (op.previous_id) gone.add(op.previous_id);
      }
    }
    return { messages: [...messages], runs: [...runs] };
  }

  /** Whether the owner had exactly this text forgotten, for this bot or for all. */
  wasForgotten(botId: string, text: string): boolean {
    return this.isMemorySuppressed(
      normalizeCanonicalMemory(text),
      ["global", `bot:${botId}`],
      null,
    );
  }

  /** The batch that already read on from this message, when its answer was lost. */
  findDreamBatch(botId: string, fromMessage: string): MemoryBatchRecord | null {
    const row = this.sql
      .exec<MemoryBatchRow>(
        "SELECT * FROM memory_batches WHERE bot_id = ? AND from_message = ?",
        botId,
        fromMessage,
      )
      .toArray()[0];
    return row ? this.memoryBatch(row) : null;
  }

  /**
   * Applies a Dream in one transaction, only when nothing changed since
   * `readDreamBase`. A change that breaks a rule is left out and the rest stay.
   * Undo can put back everything a batch replaced or removed.
   * All of them raise the memory epoch once, so prompts are rebuilt once.
   */
  commitDream(input: {
    botId: string;
    version: string;
    fromMessage: string;
    through: DreamCursor;
    messageCount: number;
    modelId: string;
    ops: readonly DreamOp[];
  }): DreamCommit {
    return this.tx(() => {
      const repeated = this.findDreamBatch(input.botId, input.fromMessage);
      if (repeated) return { status: "committed", batch: repeated };
      const base = this.readDreamBase(input.botId);
      if (!base) return { status: "off" };
      if (base.version !== input.version) return { status: "stale" };

      const { botId } = input;
      const at = this.now();
      const batchId = newId("mbt_");
      const active = new Map(base.memories.map((memory) => [memory.id, memory]));
      const forgotten = new Set(base.forgotten.messages);
      const refused: ApiDreamRefusals = {};
      const counted = () => (Object.keys(refused).length > 0 ? { refused } : {});
      let seq = 0;
      let changedOld = false;
      for (const op of input.ops) {
        if (op.evidence.length === 0) {
          countRefusal(refused, "quote");
          continue;
        }
        // The words behind a forgotten memory could bring it back.
        if (op.evidence.some((item) => forgotten.has(item.messageId))) {
          countRefusal(refused, "forgotten");
          continue;
        }
        const previous = op.op === "add" ? null : active.get(op.memoryId);
        if (previous === undefined || (previous && previous.author !== "bot")) {
          countRefusal(refused, "protected");
          continue;
        }
        const applied = this.applyDreamOp(op, botId, at);
        if ("refused" in applied) {
          countRefusal(refused, applied.refused);
          continue;
        }
        const { memory } = applied;
        if (previous) {
          active.delete(previous.id);
          changedOld = true;
        }
        this.sql.exec(
          `INSERT INTO memory_batch_ops (batch_id, seq, memory_id, previous_id, evidence_json)
           VALUES (?, ?, ?, ?, ?)`,
          batchId,
          seq,
          memory?.id ?? null,
          previous?.id ?? null,
          JSON.stringify(op.evidence),
        );
        seq += 1;
      }
      if (seq === 0) return { status: "empty", ...counted() };
      this.sql.exec(
        `INSERT INTO memory_batches
           (id, bot_id, from_message, through_at, through_id, message_count, model_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        batchId,
        botId,
        input.fromMessage,
        input.through.at,
        input.through.id,
        input.messageCount,
        input.modelId,
        at,
      );
      if (changedOld) this.raiseMemoryEpoch(`bot:${botId}`);
      this.purgeDeletedMemories(at - MEMORY_RETENTION_MS);
      return { status: "committed", batch: this.getMemoryBatch(botId, batchId), ...counted() };
    });
  }

  /** The new memory, or null after a removal. Or why the change was refused. */
  private applyDreamOp(
    op: DreamOp,
    botId: string,
    at: number,
  ): { memory: MemoryRecord | null } | { refused: ApiDreamRefusal } {
    try {
      // Its own transaction, so a refused update keeps the old memory.
      return this.tx(() => {
        if (op.op !== "add") this.markMemoryDeleted(op.memoryId, at);
        if (op.op === "remove") return { memory: null };
        this.assertNoActiveMemoryDuplicate("global", null, normalizeCanonicalMemory(op.text));
        // Not an owner request: anything they forgot stays forgotten.
        const memory = this.createMemoryInTx({
          scope: "bot",
          botId,
          kind: op.kind,
          text: op.text,
          sourceMsgId: op.evidence[0]!.messageId,
          sourceSessionId: op.evidence[0]!.sessionId,
          author: "bot",
          authorBotId: botId,
          createdAt: at,
        });
        return { memory };
      });
    } catch (error) {
      if (error instanceof HubError) return { refused: DREAM_REFUSAL_OF[error.code] ?? "format" };
      throw error;
    }
  }

  private memoryBatch(row: MemoryBatchRow): MemoryBatchRecord {
    const changes = this.sql
      .exec<{ memory_id: string | null; previous_id: string | null; evidence_json: string }>(
        "SELECT * FROM memory_batch_ops WHERE batch_id = ? ORDER BY seq",
        row.id,
      )
      .toArray()
      .map((op): MemoryBatchChange => {
        const memory = op.memory_id === null ? null : this.getMemory(op.memory_id);
        const previous = op.previous_id === null ? null : this.getMemory(op.previous_id);
        return {
          action: op.memory_id === null ? "removed" : op.previous_id === null ? "added" : "updated",
          memory,
          previous,
          evidence: JSON.parse(op.evidence_json) as DreamEvidence[],
          current:
            row.undone_at === null &&
            (op.memory_id === null ||
              (memory !== null &&
                memory.deletedAt === null &&
                memory.updatedAt === row.created_at)) &&
            (op.previous_id === null || previous?.deletedAt === row.created_at),
        };
      });
    return {
      id: row.id,
      botId: row.bot_id,
      modelId: row.model_id,
      messageCount: row.message_count,
      through: { at: row.through_at, id: row.through_id },
      createdAt: row.created_at,
      undoneAt: row.undone_at,
      undoKept: row.undo_kept ?? 0,
      changes,
    };
  }

  getMemoryBatch(botId: string, batchId: string): MemoryBatchRecord {
    const row = this.sql
      .exec<MemoryBatchRow>(
        "SELECT * FROM memory_batches WHERE id = ? AND bot_id = ?",
        batchId,
        botId,
      )
      .toArray()[0];
    if (!row) {
      throw new HubError("memory_not_found", `memory batch ${batchId} does not exist`);
    }
    return this.memoryBatch(row);
  }

  /** One page of batches that were not undone, newest first. */
  pageMemoryBatches(botId: string, before: DreamCursor, limit: number): MemoryBatchRecord[] {
    return this.sql
      .exec<MemoryBatchRow>(
        `SELECT * FROM memory_batches
          WHERE bot_id = ? AND undone_at IS NULL
            AND (created_at < ? OR (created_at = ? AND id < ?))
          ORDER BY created_at DESC, id DESC LIMIT ?`,
        botId,
        before.at,
        before.at,
        before.id,
        limit,
      )
      .toArray()
      .map((row) => this.memoryBatch(row));
  }

  listMemoryBatches(botId: string): MemoryBatchRecord[] {
    return this.sql
      .exec<MemoryBatchRow>(
        "SELECT * FROM memory_batches WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 50",
        botId,
      )
      .toArray()
      .map((row) => this.memoryBatch(row));
  }

  /**
   * Puts memory back as it was before a batch, in one transaction, and stops the
   * bot from saving the same text again. A memory that changed again since then
   * is left alone. Undoing twice does nothing the second time.
   */
  undoMemoryBatch(botId: string, batchId: string): { batch: MemoryBatchRecord; kept: number } {
    return this.tx(() => {
      const batch = this.getMemoryBatch(botId, batchId);
      if (batch.undoneAt !== null) return { batch, kept: batch.undoKept };
      const at = this.now();
      let kept = 0;
      for (const { current, memory, previous } of [...batch.changes].reverse()) {
        if (!current || !this.undoDreamChange(memory, previous, batch.createdAt, at)) kept += 1;
      }
      this.raiseMemoryEpoch(`bot:${botId}`);
      this.sql.exec(
        "UPDATE memory_batches SET undone_at = ?, undo_kept = ? WHERE id = ?",
        at,
        kept,
        batchId,
      );
      return { batch: this.getMemoryBatch(botId, batchId), kept };
    });
  }

  private undoDreamChange(
    memory: MemoryRecord | null,
    previous: MemoryRecord | null,
    batchAt: number,
    at: number,
  ): boolean {
    // Forgotten after the batch, so it must not come back.
    if (
      previous &&
      this.isMemorySuppressed(
        previous.canonicalText,
        ["global", `bot:${previous.botId}`],
        batchAt,
      )
    ) {
      return false;
    }
    try {
      return this.tx(() => {
        if (memory) {
          this.markMemoryDeleted(memory.id, at);
          this.addMemorySuppression(`bot:${memory.botId}`, memory.canonicalText, "owner_delete");
        }
        if (previous) {
          this.assertNoActiveMemoryDuplicate(
            previous.scope,
            previous.botId,
            previous.canonicalText,
          );
          this.sql.exec(
            "UPDATE memories SET deleted_at = NULL, updated_at = ? WHERE id = ?",
            at,
            previous.id,
          );
        }
        return true;
      });
    } catch (error) {
      if (error instanceof HubError) return false;
      throw error;
    }
  }

  purgeDeletedMemories(olderThan: number): number {
    const rows = this.sql
      .exec<{
        count: number;
      }>(
        "SELECT COUNT(*) AS count FROM memories WHERE deleted_at IS NOT NULL AND deleted_at < ?",
        olderThan,
      )
      .toArray();
    const count = rows[0]?.count ?? 0;
    if (count > 0) {
      this.sql.exec(
        "DELETE FROM memories WHERE deleted_at IS NOT NULL AND deleted_at < ?",
        olderThan,
      );
    }
    this.sql.exec("DELETE FROM memory_tool_calls WHERE created_at < ?", olderThan);
    // Undo needs the old text, so a batch lasts as long as that does.
    this.sql.exec(
      "DELETE FROM memory_batch_ops WHERE batch_id IN (SELECT id FROM memory_batches WHERE created_at < ?)",
      olderThan,
    );
    this.sql.exec("DELETE FROM memory_batches WHERE created_at < ?", olderThan);
    return count;
  }

  /** Delete routine occurrence and tool-call bookkeeping older than the cutoff. */
  purgeRoutineHistory(olderThan: number): number {
    const occurrenceCount =
      this.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM routine_occurrences WHERE updated_at < ?",
          olderThan,
        )
        .toArray()[0]?.count ?? 0;
    const toolCallCount =
      this.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM routine_tool_calls WHERE created_at < ?",
          olderThan,
        )
        .toArray()[0]?.count ?? 0;
    this.sql.exec("DELETE FROM routines WHERE cancelled_at < ?", olderThan);
    if (occurrenceCount > 0) {
      this.sql.exec("DELETE FROM routine_occurrences WHERE updated_at < ?", olderThan);
    }
    if (toolCallCount > 0) {
      this.sql.exec("DELETE FROM routine_tool_calls WHERE created_at < ?", olderThan);
    }
    return occurrenceCount + toolCallCount;
  }

  searchMemories(
    query: string,
    filter: { scope?: MemoryScope; botId?: string | null; limit?: number } = {},
  ): MemoryRecord[] {
    const trimmed = query.trim();
    if (!trimmed) {
      return [];
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 20, 200));
    const conditions: string[] = ["m.deleted_at IS NULL"];
    const params: Array<string | number | null> = [];
    if (filter.scope !== undefined) {
      conditions.push("m.scope = ?");
      params.push(filter.scope);
    }
    if (filter.botId !== undefined) {
      if (filter.botId === null) {
        conditions.push("m.bot_id IS NULL");
      } else {
        conditions.push("m.bot_id = ?");
        params.push(filter.botId);
      }
    }

    const terms = trimmed.split(/\s+/u).filter((term) => term.length > 0);
    // The trigram tokenizer only indexes 3+ character sequences. Any shorter
    // term (including common two-character Chinese words) uses the LIKE
    // fallback below.
    const canUseTrigram = terms.every((term) => [...term].length >= 3);
    const useFts = canUseTrigram && !this.forceFtsFallback && hasMemoriesFts(this.sql);
    if (useFts) {
      const ftsQuery = terms
        .map((term) => `"${term.replace(/"/g, '""')}"`)
        .join(" AND ");
      try {
        return this.sql
          .exec<MemoryRow>(
            `SELECT m.* FROM memories_fts
             JOIN memories m ON m.id = memories_fts.memory_id
             WHERE memories_fts MATCH ?
               AND ${conditions.join(" AND ")}
             ORDER BY bm25(memories_fts), m.created_at DESC, m.rowid DESC
             LIMIT ?`,
            ftsQuery,
            ...params,
            limit,
          )
          .toArray()
          .map(rowToMemory);
      } catch {
        // Fall through to the LIKE fallback if the FTS query cannot parse.
      }
    }

    const likeConditions = [...conditions];
    const likeParams: Array<string | number | null> = [...params];
    for (const term of terms) {
      likeConditions.push("lower(m.text) LIKE '%' || lower(?) || '%'");
      likeParams.push(term);
    }
    return this.sql
      .exec<MemoryRow>(
        `SELECT m.* FROM memories m
         WHERE ${likeConditions.join(" AND ")}
         ORDER BY m.created_at DESC, m.rowid DESC
         LIMIT ?`,
        ...likeParams,
        limit,
      )
      .toArray()
      .map(rowToMemory);
  }

  /** How many memories a prompt of this bot could hold if there was room for all. */
  countPromptMemories(botId: string): number {
    return this.sql
      .exec<{ count: number }>(
        `SELECT COUNT(*) AS count FROM memories
          WHERE deleted_at IS NULL AND (bot_id = ? OR (scope = 'global' AND bot_id IS NULL))`,
        botId,
      )
      .one().count;
  }

  /**
   * Choose which of a bot's own (and shared global) memories go into a prompt.
   * Everything fits under budget in recency order; otherwise FTS5 relevance
   * ranks matches to the current message first, then recency fills the rest.
   */
  selectPromptMemories(input: {
    botId: string;
    query: string;
    budget?: number;
  }): MemoryRecord[] {
    const budget = Math.max(1, Math.floor(input.budget ?? PROMPT_MEMORY_TOKEN_BUDGET));
    const memories = [
      ...this.listMemories({ scope: "global", botId: null }),
      ...this.listMemories({ scope: "bot", botId: input.botId }),
    ];
    const tokenCost = (memory: MemoryRecord) =>
      estimateMemoryTokens(formatPromptMemoryLine(memory)) + 1;
    const total = memories.reduce((sum, memory) => sum + tokenCost(memory), 0);
    const byRecent = [...memories].sort(
      (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt,
    );
    if (total <= budget) return byRecent;

    const terms = memoryQueryTerms(input.query);
    const query = input.query.toLowerCase();
    const scores = new Map<string, number>();
    for (const memory of memories) {
      scores.set(memory.id, promptRelevanceScore(memory.text, terms, query));
    }

    // Use the existing trigram FTS5 table for relevance. Stopwords and short
    // terms are filtered out before querying; short terms and CJK bigrams still
    // contribute through the weighted lexical score above.
    if (!this.forceFtsFallback && hasMemoriesFts(this.sql)) {
      const ftsTerms = new Set<string>();
      for (const term of terms) {
        if (/^[a-z0-9]+$/.test(term) && term.length >= 3 && term.length <= 64) {
          ftsTerms.add(term);
        }
      }
      for (const run of query.match(/[\u3400-\u9fff]+/g) ?? []) {
        const chars = [...run];
        for (let i = 0; i < chars.length - 2; i += 1) {
          ftsTerms.add(`${chars[i]}${chars[i + 1]}${chars[i + 2]}`);
        }
      }
      const termsList = [...ftsTerms].slice(0, 32);
      if (termsList.length > 0) {
        // Every term is quoted, so quotes, hyphens, colons, parentheses and
        // FTS keywords in the user's message are treated as plain data.
        const ftsQuery = termsList
          .map((term) => `"${term.replace(/"/g, '""')}"`)
          .join(" OR ");
        try {
          const rows = this.sql
            .exec<{ id: string; rank: number }>(
              `SELECT m.id AS id, bm25(memories_fts) AS rank
               FROM memories_fts
               JOIN memories m ON m.id = memories_fts.memory_id
               WHERE memories_fts MATCH ?
                 AND m.deleted_at IS NULL
                 AND ((m.scope = 'global' AND m.bot_id IS NULL)
                   OR (m.scope = 'bot' AND m.bot_id = ?))
               ORDER BY bm25(memories_fts) ASC, m.updated_at DESC
               LIMIT 400`,
              ftsQuery,
              input.botId,
            )
            .toArray();
          const best = Math.max(1, rows.length - 1);
          rows.forEach((row, index) => {
            // bm25 order is authoritative for FTS matches. Normalize it to a
            // graded boost instead of a flat score, then add term-weighted
            // lexical relevance; recency below is only the final tiebreak.
            const position = rows.length === 1 ? 1 : (rows.length - 1 - index) / best;
            scores.set(row.id, (scores.get(row.id) ?? 0) + 2 + position * 8);
          });
        } catch {
          // Fall back to lexical relevance when the FTS query cannot parse.
        }
      }
    }

    const ranked = [...memories].sort((a, b) => {
      const difference = (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0);
      if (difference !== 0) return difference;
      return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
    });
    const selected: MemoryRecord[] = [];
    let used = 0;
    for (const memory of ranked) {
      const cost = tokenCost(memory);
      if (used + cost > budget) continue;
      selected.push(memory);
      used += cost;
    }
    return selected;
  }

  // -------------------------------------------------------------------------
  // Model connections
  // -------------------------------------------------------------------------

  upsertModelConnection(input: {
    id: string;
    kind: ModelConnectionKind;
    label: string;
    configJson?: string;
    encryptedSecret?: string | null;
    status: ModelConnectionStatus;
    updatedAt?: number;
  }): ModelConnectionRecord {
    if (!(MODEL_CONNECTION_KINDS as readonly string[]).includes(input.kind)) {
      throw new HubError(
        "invalid_model_connection_kind",
        `unsupported model connection kind ${input.kind}`,
      );
    }
    if (!(MODEL_CONNECTION_STATUSES as readonly string[]).includes(input.status)) {
      throw new HubError(
        "invalid_model_connection_kind",
        `unsupported model connection status ${input.status}`,
      );
    }
    if (!input.id || !input.label) {
      throw new HubError("invalid_model_connection_kind", "model connection requires id and label");
    }
    if (input.configJson !== undefined) {
      try {
        JSON.parse(input.configJson);
      } catch {
        throw new HubError("invalid_model_connection_kind", "configJson must be valid JSON");
      }
    }
    return this.tx(() => {
      const existing = this.sql
        .exec<ModelConnectionRow>("SELECT * FROM model_connections WHERE id = ?", input.id)
        .toArray()[0];
      const timestamp = input.updatedAt ?? this.now();
      if (existing) {
        // Omitted fields preserve stored state; explicit null clears secrets.
        const configJson = input.configJson === undefined ? existing.config_json : input.configJson;
        const encryptedSecret =
          input.encryptedSecret === undefined ? existing.encrypted_secret : input.encryptedSecret;
        this.sql.exec(
          `UPDATE model_connections
             SET kind = ?, label = ?, config_json = ?, encrypted_secret = ?,
                 status = ?, updated_at = ?
           WHERE id = ?`,
          input.kind,
          input.label,
          configJson,
          encryptedSecret,
          input.status,
          timestamp,
          input.id,
        );
      } else {
        this.sql.exec(
          `INSERT INTO model_connections
             (id, kind, label, config_json, encrypted_secret, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          input.id,
          input.kind,
          input.label,
          input.configJson ?? "{}",
          input.encryptedSecret ?? null,
          input.status,
          timestamp,
        );
      }
      return this.getModelConnection(input.id)!;
    });
  }

  /**
   * Atomically merges a config patch into the current row without touching the
   * stored secret or status. Used by model-only updates so a concurrent token
   * refresh/rotation is never overwritten by a stale config snapshot.
   */
  updateModelConnectionConfig(input: {
    id: string;
    kind: ModelConnectionKind;
    label?: string;
    configPatch: Record<string, unknown>;
    updatedAt?: number;
  }): ModelConnectionRecord | null {
    if (!(MODEL_CONNECTION_KINDS as readonly string[]).includes(input.kind)) {
      throw new HubError(
        "invalid_model_connection_kind",
        `unsupported model connection kind ${input.kind}`,
      );
    }
    return this.tx(() => {
      const existing = this.sql
        .exec<ModelConnectionRow>("SELECT * FROM model_connections WHERE id = ?", input.id)
        .toArray()[0];
      if (!existing) return null;
      let currentConfig: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(existing.config_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          currentConfig = parsed as Record<string, unknown>;
        }
      } catch {
        currentConfig = {};
      }
      const configJson = JSON.stringify({ ...currentConfig, ...input.configPatch });
      this.sql.exec(
        `UPDATE model_connections
           SET kind = ?, label = ?, config_json = ?, updated_at = ?
         WHERE id = ?`,
        input.kind,
        input.label ?? existing.label,
        configJson,
        input.updatedAt ?? this.now(),
        input.id,
      );
      return this.getModelConnection(input.id);
    });
  }

  /**
   * Compare-and-swap refresh write: only persists the rotated secret and expiry
   * metadata when the row still holds the exact ciphertext the refresh was
   * derived from. Preserves newer config fields such as modelId.
   */
  refreshModelConnectionSecretIfCurrent(input: {
    id: string;
    kind: ModelConnectionKind;
    label?: string;
    expectedSecret: string;
    encryptedSecret: string;
    accountId?: string;
    expiresAt?: number;
    updatedAt?: number;
  }): ModelConnectionRecord | null {
    if (!(MODEL_CONNECTION_KINDS as readonly string[]).includes(input.kind)) {
      throw new HubError(
        "invalid_model_connection_kind",
        `unsupported model connection kind ${input.kind}`,
      );
    }
    return this.tx(() => {
      const existing = this.sql
        .exec<ModelConnectionRow>(
          "SELECT * FROM model_connections WHERE id = ?",
          input.id,
        )
        .toArray()[0];
      if (!existing || existing.encrypted_secret !== input.expectedSecret) return null;
      let currentConfig: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(existing.config_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          currentConfig = parsed as Record<string, unknown>;
        }
      } catch {
        currentConfig = {};
      }
      if (input.accountId !== undefined) currentConfig.accountId = input.accountId;
      if (input.expiresAt !== undefined) currentConfig.expiresAt = input.expiresAt;
      const status = existing.status === "expired" ? "connected" : existing.status;
      this.sql.exec(
        `UPDATE model_connections
           SET kind = ?, label = ?, config_json = ?, encrypted_secret = ?,
               status = ?, updated_at = ?
         WHERE id = ? AND encrypted_secret = ?`,
        input.kind,
        input.label ?? existing.label,
        JSON.stringify(currentConfig),
        input.encryptedSecret,
        status,
        input.updatedAt ?? this.now(),
        input.id,
        input.expectedSecret,
      );
      return this.getModelConnection(input.id);
    });
  }

  /** Marks expired only if the stored secret is still the one that failed. */
  markModelConnectionExpiredIfSecretCurrent(input: {
    id: string;
    kind: ModelConnectionKind;
    label?: string;
    expectedSecret: string;
    updatedAt?: number;
  }): ModelConnectionRecord | null {
    if (!(MODEL_CONNECTION_KINDS as readonly string[]).includes(input.kind)) {
      throw new HubError(
        "invalid_model_connection_kind",
        `unsupported model connection kind ${input.kind}`,
      );
    }
    return this.tx(() => {
      const existing = this.sql
        .exec<ModelConnectionRow>("SELECT * FROM model_connections WHERE id = ?", input.id)
        .toArray()[0];
      if (!existing) return null;
      const secretRow = this.sql
        .exec<{ encrypted_secret: string | null }>(
          "SELECT encrypted_secret FROM model_connections WHERE id = ?",
          input.id,
        )
        .toArray()[0];
      if (!secretRow || secretRow.encrypted_secret !== input.expectedSecret) return null;
      this.sql.exec(
        `UPDATE model_connections
           SET kind = ?, label = ?, status = 'expired', updated_at = ?
         WHERE id = ?`,
        input.kind,
        input.label ?? existing.label,
        input.updatedAt ?? this.now(),
        input.id,
      );
      return this.getModelConnection(input.id);
    });
  }

  getModelConnection(id: string): ModelConnectionRecord | null {
    const row = this.sql
      .exec<ModelConnectionRow>("SELECT * FROM model_connections WHERE id = ?", id)
      .toArray()[0];
    return row ? rowToModelConnection(row) : null;
  }

  /**
   * Dedicated internal accessor for decrypted-ciphertext/secret handling.
   * Generic model connection records only expose `hasSecret`.
   */
  getModelConnectionSecret(id: string): string | null {
    const row = this.sql
      .exec<{
        encrypted_secret: string | null;
      }>("SELECT encrypted_secret FROM model_connections WHERE id = ?", id)
      .toArray()[0];
    return row?.encrypted_secret ?? null;
  }

  /** When a run last used this kind of model connection. */
  lastModelUse(kind: ModelConnectionKind): number | null {
    return (
      this.sql
        .exec<{ at: number | null }>(
          "SELECT MAX(created_at) AS at FROM usage_records WHERE connection_kind = ?",
          kind,
        )
        .toArray()[0]?.at ?? null
    );
  }

  listModelConnections(): ModelConnectionRecord[] {
    return this.sql
      .exec<ModelConnectionRow>("SELECT * FROM model_connections ORDER BY rowid ASC")
      .toArray()
      .map(rowToModelConnection);
  }

  getChatGptDeviceLogin(): ChatGptDeviceLoginRecord | null {
    const row = this.sql
      .exec<ChatGptDeviceLoginRow>("SELECT * FROM chatgpt_device_login WHERE id = 1")
      .toArray()[0];
    return row ? rowToChatGptDeviceLogin(row) : null;
  }

  saveChatGptDeviceLogin(input: ChatGptDeviceLoginRecord): void {
    this.tx(() => {
      this.sql.exec(
        `INSERT INTO chatgpt_device_login
           (id, generation, status, device_auth_id, user_code, verification_uri,
            interval_ms, expires_at, message, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           generation = excluded.generation,
           status = excluded.status,
           device_auth_id = excluded.device_auth_id,
           user_code = excluded.user_code,
           verification_uri = excluded.verification_uri,
           interval_ms = excluded.interval_ms,
           expires_at = excluded.expires_at,
           message = excluded.message,
           updated_at = excluded.updated_at`,
        input.generation,
        input.status,
        input.deviceAuthId,
        input.userCode,
        input.verificationUri,
        input.intervalMs,
        input.expiresAt,
        input.message,
        input.updatedAt,
      );
    });
  }

  // -------------------------------------------------------------------------
  // Routines
  // -------------------------------------------------------------------------

  private normalizeRoutineInputSchedule(value: unknown, timezone?: string): ApiRoutineSchedule {
    try {
      return normalizeRoutineSchedule(value, timezone);
    } catch (error) {
      if (error instanceof RoutineScheduleError) {
        throw new HubError("routine_invalid", error.message);
      }
      throw error;
    }
  }

  private validateRoutineTimezone(value: unknown): string {
    const timezone = typeof value === "string" ? value.trim() : "";
    if (!isValidTimeZone(timezone)) {
      throw new HubError("routine_invalid", "timeZone must be a valid IANA time zone");
    }
    return timezone;
  }

  private validateRoutineRunIn(value: unknown): ApiRoutineRunIn {
    if (value === "own-chat" || value === "origin-chat") return value;
    throw new HubError("routine_invalid", "runIn must be 'own-chat' or 'origin-chat'");
  }

  private validateOriginChatSession(botId: string, sessionId: unknown): SessionRecord {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!id) {
      throw new HubError("routine_invalid", "origin-chat routines require an existing chat sessionId");
    }
    const session = this.getSession(id);
    if (!session || session.botId !== botId) {
      throw new HubError("routine_invalid", "selected chat does not exist for this bot");
    }
    if (session.kind !== "chat") {
      throw new HubError(
        "routine_invalid",
        "origin-chat routines must bind to a regular chat, not a Work thread",
      );
    }
    if (session.archivedAt !== null) {
      throw new HubError(
        "routine_invalid",
        "cannot bind or enable a scheduled task on an archived chat",
      );
    }
    return session;
  }

  createRoutine(input: {
    id?: string;
    botId: string;
    sessionId?: string | null;
    runIn?: ApiRoutineRunIn;
    name: string;
    scheduleCron?: string;
    schedule?: unknown;
    timezone?: string;
    prompt: string;
    promptAuthor?: "bot" | "owner";
    enabled?: boolean;
    nextRunAt?: number | null;
    createdAt?: number;
  }): RoutineRecord {
    this.assertBotExists(input.botId);
    const count = this.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM routines WHERE bot_id = ? AND cancelled_at IS NULL AND (next_run_at IS NOT NULL OR enabled = 0)",
        input.botId,
      )
      .toArray()[0]?.count ?? 0;
    if (count >= MAX_ROUTINES_PER_BOT) {
      throw new HubError(
        "routine_invalid",
        `bot already has ${MAX_ROUTINES_PER_BOT} routines`,
      );
    }
    const runIn =
      input.runIn === undefined ? DEFAULT_ROUTINE_RUN_IN : this.validateRoutineRunIn(input.runIn);
    const sessionId =
      runIn === "origin-chat"
        ? this.validateOriginChatSession(input.botId, input.sessionId).id
        : null;
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    const timezone =
      input.timezone === undefined ? "UTC" : this.validateRoutineTimezone(input.timezone);
    const schedule =
      input.schedule !== undefined
        ? this.normalizeRoutineInputSchedule(input.schedule, timezone)
        : input.scheduleCron
          ? parseLegacyCron(input.scheduleCron)
          : null;
    const scheduleCron =
      input.scheduleCron !== undefined && input.scheduleCron.trim().length > 0
        ? input.scheduleCron.trim()
        : schedule
          ? JSON.stringify(schedule)
          : "";
    if (!name || !scheduleCron || !prompt) {
      throw new HubError("routine_invalid", "routine requires name, schedule, and prompt");
    }
    const enabled = input.enabled !== false;
    const createdNow = this.now();
    if (
      schedule?.kind === "once" &&
      input.nextRunAt === undefined &&
      enabled &&
      schedule.at <= createdNow
    ) {
      throw new HubError("routine_invalid", "once schedule must be in the future");
    }
    const nextRunAt =
      input.nextRunAt !== undefined
        ? input.nextRunAt
        : enabled && schedule
          ? nextRoutineRun(schedule, timezone, createdNow)
          : null;
    const id = input.id ?? newId("rt_");
    const createdAt = input.createdAt ?? createdNow;
    this.sql.exec(
      `INSERT INTO routines
         (id, bot_id, session_id, run_in, name, schedule_cron, schedule_json, timezone,
          prompt, enabled, next_run_at, last_run_at, last_status, last_outcome,
          last_reason, created_at, prompt_author)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      id,
      input.botId,
      sessionId,
      runIn,
      name,
      scheduleCron,
      schedule ? JSON.stringify(schedule) : null,
      timezone,
      prompt,
      enabled ? 1 : 0,
      nextRunAt,
      createdAt,
      input.promptAuthor ?? "owner",
    );
    return this.getRoutine(id)!;
  }

  getRoutine(id: string): RoutineRecord | null {
    const row = this.sql.exec<RoutineRow>("SELECT * FROM routines WHERE id = ?", id).toArray()[0];
    return row ? rowToRoutine(row) : null;
  }

  /** Cancelled one-time tasks are left out; they are only reachable to undo. */
  listRoutines(botId?: string): RoutineRecord[] {
    if (botId !== undefined) {
      return this.sql
        .exec<RoutineRow>(
          "SELECT * FROM routines WHERE bot_id = ? AND cancelled_at IS NULL ORDER BY created_at ASC, rowid ASC",
          botId,
        )
        .toArray()
        .map(rowToRoutine);
    }
    return this.sql
      .exec<RoutineRow>("SELECT * FROM routines WHERE cancelled_at IS NULL ORDER BY created_at ASC, rowid ASC")
      .toArray()
      .map(rowToRoutine);
  }

  updateRoutine(
    id: string,
    patch: {
      name?: string;
      scheduleCron?: string;
      schedule?: unknown;
      timezone?: string;
      prompt?: string;
      /** Who is changing it. Only a different prompt changes who wrote it. */
      promptAuthor?: "bot" | "owner";
      enabled?: boolean;
      nextRunAt?: number | null;
      runIn?: ApiRoutineRunIn;
      sessionId?: string | null;
      lastOutcome?: ApiRoutineOutcome | null;
      lastReason?: string | null;
    },
  ): RoutineRecord {
    const current = this.getRoutine(id);
    if (!current) {
      throw new HubError("routine_not_found", `routine ${id} does not exist`);
    }
    if (current.cancelledAt !== null) {
      throw new HubError("routine_invalid", "this task is cancelled; bring it back first");
    }
    const runIn =
      patch.runIn === undefined ? current.runIn : this.validateRoutineRunIn(patch.runIn);
    const name = patch.name === undefined ? current.name : patch.name.trim();
    const timezone =
      patch.timezone === undefined ? current.timezone : this.validateRoutineTimezone(patch.timezone);
    const schedule =
      patch.schedule !== undefined
        ? this.normalizeRoutineInputSchedule(patch.schedule, timezone)
        : patch.scheduleCron !== undefined
          ? (parseLegacyCron(patch.scheduleCron) ?? current.schedule)
          : current.schedule;
    const scheduleCron =
      patch.scheduleCron !== undefined
        ? patch.scheduleCron.trim()
        : patch.schedule !== undefined
          ? JSON.stringify(schedule)
          : current.scheduleCron;
    const prompt = patch.prompt === undefined ? current.prompt : patch.prompt.trim();
    if (!name || !scheduleCron || !prompt) {
      throw new HubError("routine_invalid", "routine requires name, schedule, and prompt");
    }
    const enabled = patch.enabled === undefined ? current.enabled : patch.enabled;
    const now = this.now();
    if (
      patch.schedule !== undefined &&
      schedule?.kind === "once" &&
      enabled &&
      patch.nextRunAt === undefined &&
      schedule.at <= now
    ) {
      throw new HubError("routine_invalid", "once schedule must be in the future");
    }
    const scheduleChanged = patch.schedule !== undefined;
    const timezoneChanged = patch.timezone !== undefined && timezone !== current.timezone;
    const resumed = patch.enabled === true && !current.enabled;
    if (resumed && schedule?.kind === "once" && patch.nextRunAt === undefined && schedule.at <= now) {
      // Switching it on again would leave a task that never runs and says nothing.
      throw new HubError("routine_invalid", "the time for this task has passed; pick a new time");
    }
    let sessionId: string | null;
    if (runIn === "own-chat") {
      // Switching back from origin-chat clears the binding so the scheduler creates a fresh own chat.
      sessionId =
        current.runIn === "origin-chat"
          ? null
          : patch.sessionId === undefined
            ? current.sessionId
            : patch.sessionId;
    } else if (current.runIn !== "origin-chat") {
      // Switching from own-chat to origin-chat must name the target chat explicitly;
      // never silently reuse current.sessionId, which may be the routine's own dedicated chat.
      const explicitSessionId = typeof patch.sessionId === "string" ? patch.sessionId.trim() : "";
      if (!explicitSessionId) {
        throw new HubError(
          "routine_invalid",
          "switching to origin-chat requires an explicit existing chat sessionId",
        );
      }
      sessionId = this.validateOriginChatSession(current.botId, explicitSessionId).id;
    } else {
      const candidateSessionId =
        patch.sessionId !== undefined ? patch.sessionId : current.sessionId;
      const mustValidateBinding =
        patch.runIn !== undefined ||
        patch.sessionId !== undefined ||
        patch.enabled === true ||
        (enabled &&
          (patch.schedule !== undefined ||
            patch.scheduleCron !== undefined ||
            patch.timezone !== undefined ||
            (patch.nextRunAt !== undefined && patch.nextRunAt !== null)));
      sessionId = mustValidateBinding
        ? this.validateOriginChatSession(current.botId, candidateSessionId).id
        : candidateSessionId;
    }
    let nextRunAt: number | null;
    if (patch.nextRunAt !== undefined) {
      nextRunAt = patch.nextRunAt;
    } else if (!enabled) {
      nextRunAt = null;
    } else if (schedule && (scheduleChanged || timezoneChanged || resumed)) {
      nextRunAt = nextRoutineRun(schedule, timezone, now);
    } else {
      nextRunAt = current.nextRunAt;
    }
    const lastOutcome = patch.lastOutcome === undefined ? current.lastOutcome : patch.lastOutcome;
    const lastReason = patch.lastReason === undefined ? current.lastReason : patch.lastReason;
    this.sql.exec(
      `UPDATE routines
         SET name = ?, schedule_cron = ?, schedule_json = ?, timezone = ?, prompt = ?,
             enabled = ?, next_run_at = ?, run_in = ?, session_id = ?, last_outcome = ?, last_reason = ?,
             missed_at = CASE WHEN ? THEN NULL ELSE missed_at END, prompt_author = ?
       WHERE id = ?`,
      name,
      scheduleCron,
      schedule ? JSON.stringify(schedule) : null,
      timezone,
      prompt,
      enabled ? 1 : 0,
      nextRunAt,
      runIn,
      sessionId,
      lastOutcome,
      lastReason,
      // A new time gives a missed task another chance.
      nextRunAt !== null ? 1 : 0,
      prompt === current.prompt ? current.promptAuthor : (patch.promptAuthor ?? "owner"),
      id,
    );
    return this.getRoutine(id)!;
  }

  markRoutineRun(
    id: string,
    input: {
      lastRunAt: number;
      lastStatus: string;
      nextRunAt?: number | null;
      lastOutcome?: ApiRoutineOutcome | null;
      lastReason?: string | null;
      /** A one-time task that never started, or null once it did. */
      missedAt?: number | null;
    },
  ): RoutineRecord {
    const current = this.getRoutine(id);
    if (!current) {
      throw new HubError("routine_not_found", `routine ${id} does not exist`);
    }
    const lastOutcome =
      input.lastOutcome === undefined ? current.lastOutcome : input.lastOutcome;
    const lastReason = input.lastReason === undefined ? current.lastReason : input.lastReason;
    this.sql.exec(
      `UPDATE routines
         SET last_run_at = ?, last_status = ?, last_outcome = ?, last_reason = ?, next_run_at = ?, missed_at = ?
       WHERE id = ?`,
      input.lastRunAt,
      input.lastStatus,
      lastOutcome,
      lastReason,
      input.nextRunAt === undefined ? current.nextRunAt : input.nextRunAt,
      input.missedAt === undefined ? current.missedAt : input.missedAt,
      id,
    );
    return this.getRoutine(id)!;
  }

  deleteRoutine(id: string): boolean {
    if (!this.getRoutine(id)) {
      return false;
    }
    this.sql.exec("DELETE FROM routine_occurrences WHERE routine_id = ?", id);
    this.sql.exec("DELETE FROM routines WHERE id = ?", id);
    return true;
  }

  /**
   * Cancels a one-time task so that it can be brought back. Refused once the
   * task has started: a run in progress is stopped from its chat instead.
   */
  cancelRoutine(id: string): RoutineRecord {
    return this.tx(() => {
      const current = this.getRoutine(id);
      if (!current) {
        throw new HubError("routine_not_found", `routine ${id} does not exist`);
      }
      if (current.schedule?.kind !== "once") {
        throw new HubError("routine_invalid", "only a one-time task can be cancelled");
      }
      if (current.cancelledAt !== null) return current;
      if (current.missedAt === null) {
        const starting =
          current.nextRunAt !== null &&
          this.getRoutineOccurrence(`${id}:${current.nextRunAt}`)?.status === "pending";
        // A paused task has no next run either, but it never started.
        if ((current.nextRunAt === null && current.enabled) || starting) {
          throw new HubError("routine_invalid", "this task has already started");
        }
      }
      this.sql.exec(
        `UPDATE routines
           SET cancelled_at = ?, cancelled_enabled = enabled, enabled = 0, next_run_at = NULL
         WHERE id = ?`,
        this.now(),
        id,
      );
      return this.getRoutine(id)!;
    });
  }

  /** Brings a cancelled one-time task back as it was: same time, and still paused if it was. */
  uncancelRoutine(id: string): RoutineRecord {
    return this.tx(() => {
      const current = this.getRoutine(id);
      if (!current) {
        throw new HubError("routine_not_found", `routine ${id} does not exist`);
      }
      if (current.cancelledAt === null) return current;
      const at = current.schedule?.kind === "once" ? current.schedule.at : null;
      const enabled =
        this.sql
          .exec<{ cancelled_enabled: number | null }>(
            "SELECT cancelled_enabled FROM routines WHERE id = ?",
            id,
          )
          .toArray()[0]?.cancelled_enabled !== 0;
      const waiting = enabled && current.missedAt === null;
      if (waiting && (at === null || at <= this.now())) {
        throw new HubError("routine_invalid", "the time for this task has passed");
      }
      if (current.runIn === "origin-chat" && enabled) {
        this.validateOriginChatSession(current.botId, current.sessionId);
      }
      this.sql.exec(
        `UPDATE routines
           SET cancelled_at = NULL, cancelled_enabled = NULL, enabled = ?, next_run_at = ?
         WHERE id = ?`,
        enabled ? 1 : 0,
        waiting ? at : null,
        id,
      );
      return this.getRoutine(id)!;
    });
  }

  deleteBot(botId: string): boolean {
    const bot = this.getBot(botId);
    if (!bot) return false;
    this.tx(() => {
      this.sql.exec("DELETE FROM routine_occurrences WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM routines WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM credential_requests WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM unknown_results WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM soul_changes WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM soul_versions WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM sessions WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM machine_usage_marks WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM machine_notes WHERE author_bot_id = ?", botId);
      this.sql.exec("DELETE FROM bot_connector_tools WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM bot_connectors WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM memories WHERE scope = 'bot' AND bot_id = ?", botId);
      this.sql.exec("DELETE FROM memory_tool_calls WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM due_intents WHERE bot_id = ?", botId);
      this.sql.exec(
        "DELETE FROM memory_batch_ops WHERE batch_id IN (SELECT id FROM memory_batches WHERE bot_id = ?)",
        botId,
      );
      this.sql.exec("DELETE FROM memory_batches WHERE bot_id = ?", botId);
      this.sql.exec("DELETE FROM memory_suppressions WHERE scope_key = ?", `bot:${botId}`);
      this.sql.exec(
        "DELETE FROM hub_settings WHERE key = ?",
        `${MEMORY_EPOCH_SETTING_PREFIX}bot:${botId}`,
      );
      this.sql.exec("DELETE FROM hub_settings WHERE key = ?", `${STEP_RULES_PREFIX}${botId}`);
      this.sql.exec("DELETE FROM bots WHERE id = ?", botId);
      // Kept, so the Bot object can still be found and erased if this stops here.
      this.sql.exec(
        `INSERT INTO deleted_bots (bot_id, deleted_at) VALUES (?, ?)
         ON CONFLICT (bot_id) DO UPDATE SET deleted_at = excluded.deleted_at, erased_at = NULL`,
        botId,
        this.now(),
      );
    });
    return true;
  }

  /** False for a bot that exists, whatever `deleted_bots` says. */
  isBotDeleted(botId: string): boolean {
    return (
      this.getBot(botId) === null &&
      this.sql.exec("SELECT 1 FROM deleted_bots WHERE bot_id = ?", botId).toArray().length > 0
    );
  }

  /** Deleted bots whose own storage is not known to be erased yet. */
  listBotsToErase(): string[] {
    return this.sql
      .exec<{ bot_id: string }>(
        `SELECT bot_id FROM deleted_bots
          WHERE erased_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM bots WHERE bots.id = deleted_bots.bot_id)
          ORDER BY deleted_at, bot_id`,
      )
      .toArray()
      .map((row) => row.bot_id);
  }

  markBotErased(botId: string): void {
    this.sql.exec("UPDATE deleted_bots SET erased_at = ? WHERE bot_id = ?", this.now(), botId);
  }

  getRoutineOccurrence(occurrenceKey: string): RoutineOccurrenceRecord | null {
    const row = this.sql
      .exec<RoutineOccurrenceRow>(
        "SELECT * FROM routine_occurrences WHERE occurrence_key = ?",
        occurrenceKey,
      )
      .toArray()[0];
    return row ? rowToRoutineOccurrence(row) : null;
  }

  createRoutineOccurrence(input: {
    occurrenceKey: string;
    routineId: string;
    botId: string;
    scheduledFor: number;
    status: RoutineOccurrenceStatus;
    firstAttemptAt: number;
  }): RoutineOccurrenceRecord {
    const now = this.now();
    this.sql.exec(
      `INSERT INTO routine_occurrences
         (occurrence_key, routine_id, bot_id, scheduled_for, status, reason, run_id,
          attempts, first_attempt_at, retry_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?, NULL, ?)`,
      input.occurrenceKey,
      input.routineId,
      input.botId,
      input.scheduledFor,
      input.status,
      input.firstAttemptAt,
      now,
    );
    return this.getRoutineOccurrence(input.occurrenceKey)!;
  }

  deleteRoutineOccurrence(occurrenceKey: string): void {
    this.sql.exec("DELETE FROM routine_occurrences WHERE occurrence_key = ?", occurrenceKey);
  }

  updateRoutineOccurrence(
    occurrenceKey: string,
    patch: {
      status?: RoutineOccurrenceStatus;
      reason?: string | null;
      runId?: string | null;
      attempts?: number;
      retryAt?: number | null;
      firstAttemptAt?: number;
    },
  ): RoutineOccurrenceRecord {
    const current = this.getRoutineOccurrence(occurrenceKey);
    if (!current) {
      throw new HubError("routine_not_found", `routine occurrence ${occurrenceKey} does not exist`);
    }
    this.sql.exec(
      `UPDATE routine_occurrences
         SET status = ?, reason = ?, run_id = ?, attempts = ?, first_attempt_at = ?, retry_at = ?, updated_at = ?
       WHERE occurrence_key = ?`,
      patch.status ?? current.status,
      patch.reason === undefined ? current.reason : patch.reason,
      patch.runId === undefined ? current.runId : patch.runId,
      patch.attempts === undefined ? current.attempts : patch.attempts,
      patch.firstAttemptAt === undefined ? current.firstAttemptAt : patch.firstAttemptAt,
      patch.retryAt === undefined ? current.retryAt : patch.retryAt,
      this.now(),
      occurrenceKey,
    );
    return this.getRoutineOccurrence(occurrenceKey)!;
  }

  finishRoutineOccurrence(input: {
    occurrenceKey: string;
    routineId?: string;
    runId?: string;
    status: "finished" | "failed" | "skipped" | "skipped_machine_offline";
    reason?: string | null;
  }): RoutineRecord | null {
    return this.tx(() => {
      const occurrence = this.getRoutineOccurrence(input.occurrenceKey);
      if (occurrence) {
        this.updateRoutineOccurrence(input.occurrenceKey, {
          status: input.status,
          reason: input.reason ?? occurrence.reason,
          ...(input.runId ? { runId: input.runId } : {}),
        });
      }
      const routineId = occurrence?.routineId ?? input.routineId;
      if (!routineId) return null;
      const routine = this.getRoutine(routineId);
      if (!routine) return null;
      this.sql.exec(
        `UPDATE routines SET last_outcome = ?, last_reason = ?, last_status = ? WHERE id = ?`,
        input.status,
        // A run that started late keeps saying so.
        input.reason ?? (input.status === "finished" ? (occurrence?.reason ?? null) : null),
        input.status,
        routineId,
      );
      return this.getRoutine(routineId)!;
    });
  }

  private readRoutineToolCall(
    runId: string,
    botId: string,
    callId: string,
    requestKey: string,
  ): RoutineToolWriteResult | null {
    const row = this.sql
      .exec<RoutineToolCallRow>(
        "SELECT * FROM routine_tool_calls WHERE run_id = ? AND bot_id = ? AND call_id = ? AND request_key = ?",
        runId,
        botId,
        callId,
        requestKey,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      action: row.action as RoutineToolWriteResult["action"],
      routine: this.getRoutine(row.routine_id),
      routineId: row.routine_id,
      outcomeText: row.outcome_text,
      replayed: true,
    };
  }

  private insertRoutineToolCall(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    requestKey: string;
    action: RoutineToolWriteResult["action"];
    routineId: string;
    outcomeText: string;
  }): void {
    this.sql.exec(
      `INSERT INTO routine_tool_calls
         (call_id, run_id, bot_id, session_id, request_key, action, routine_id, outcome_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.callId,
      input.runId,
      input.botId,
      input.sessionId,
      input.requestKey,
      input.action,
      input.routineId,
      input.outcomeText,
      this.now(),
    );
  }

  applyRoutineCreate(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    name: string;
    schedule: unknown;
    timeZone?: string;
    prompt: string;
    runIn?: ApiRoutineRunIn;
  }): RoutineToolWriteResult {
    return this.tx(() => {
      const runIn =
        input.runIn === undefined ? DEFAULT_ROUTINE_RUN_IN : this.validateRoutineRunIn(input.runIn);
      const baseKey = {
        action: "create",
        name: input.name.trim(),
        schedule: input.schedule,
        timeZone: input.timeZone ?? null,
        prompt: input.prompt.trim(),
      };
      const requestKey = JSON.stringify({
        ...baseKey,
        ...(runIn === "origin-chat" ? { runIn, sessionId: input.sessionId } : {}),
      });
      const existing =
        this.readRoutineToolCall(input.runId, input.botId, input.callId, requestKey) ??
        (input.runIn === undefined && runIn === "origin-chat"
          ? this.readRoutineToolCall(
              input.runId,
              input.botId,
              input.callId,
              JSON.stringify(baseKey),
            )
          : null);
      if (existing) return existing;
      const timezone =
        input.timeZone === undefined ? "UTC" : this.validateRoutineTimezone(input.timeZone);
      const schedule = this.normalizeRoutineInputSchedule(input.schedule, timezone);
      const routine = this.createRoutine({
        botId: input.botId,
        name: input.name,
        prompt: input.prompt,
        promptAuthor: "bot",
        schedule,
        timezone,
        runIn,
        ...(runIn === "origin-chat" ? { sessionId: input.sessionId } : {}),
      });
      const where = runIn === "origin-chat" ? "to run in this chat" : "in its own chat";
      const outcomeText = `Created ${schedule.kind === "once" ? "one-time task" : "routine"} "${routine.name}" (id ${routine.id}) ${where}. ${describeRoutineSchedule(routine.schedule, routine.timezone)}. Next run: ${describeNextRun(routine.nextRunAt, routine.timezone)}.`;
      this.insertRoutineToolCall({
        callId: input.callId,
        runId: input.runId,
        botId: input.botId,
        sessionId: input.sessionId,
        requestKey,
        action: "created",
        routineId: routine.id,
        outcomeText,
      });
      return {
        action: "created",
        routine,
        routineId: routine.id,
        outcomeText,
        replayed: false,
      };
    });
  }

  applyRoutineUpdate(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    id: string;
    name?: string;
    schedule?: unknown;
    prompt?: string;
    timeZone?: string;
    enabled?: boolean;
  }): RoutineToolWriteResult {
    return this.tx(() => {
      const requestKey = JSON.stringify({
        action: "update",
        id: input.id,
        name: input.name ?? null,
        schedule: input.schedule ?? null,
        prompt: input.prompt ?? null,
        timeZone: input.timeZone ?? null,
        enabled: input.enabled ?? null,
      });
      const existing = this.readRoutineToolCall(
        input.runId,
        input.botId,
        input.callId,
        requestKey,
      );
      if (existing) return existing;
      const current = this.getRoutine(input.id);
      if (!current || current.botId !== input.botId || current.cancelledAt !== null) {
        throw new HubError("routine_not_found", `routine ${input.id} does not exist`);
      }
      const effectiveTimezone =
        input.timeZone === undefined
          ? current.timezone
          : this.validateRoutineTimezone(input.timeZone);
      if (input.schedule !== undefined) {
        const schedule = this.normalizeRoutineInputSchedule(input.schedule, effectiveTimezone);
        const enabled = input.enabled === undefined ? current.enabled : input.enabled;
        if (
          schedule.kind === "once" &&
          enabled &&
          schedule.at <= this.now()
        ) {
          throw new HubError("routine_invalid", "once schedule must be in the future");
        }
      }
      const updated = this.updateRoutine(input.id, {
        promptAuthor: "bot",
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.timeZone !== undefined ? { timezone: input.timeZone } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      });
      const outcomeText = `Updated routine "${updated.name}" (id ${updated.id}). ${describeRoutineSchedule(updated.schedule, updated.timezone)}. ${updated.enabled ? `Next run: ${describeNextRun(updated.nextRunAt, updated.timezone)}.` : "Paused."}`;
      this.insertRoutineToolCall({
        callId: input.callId,
        runId: input.runId,
        botId: input.botId,
        sessionId: input.sessionId,
        requestKey,
        action: "updated",
        routineId: updated.id,
        outcomeText,
      });
      return {
        action: "updated",
        routine: updated,
        routineId: updated.id,
        outcomeText,
        replayed: false,
      };
    });
  }

  applyRoutineDelete(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    id: string;
  }): RoutineToolWriteResult {
    return this.tx(() => {
      const requestKey = `delete:${input.id}`;
      const existing = this.readRoutineToolCall(
        input.runId,
        input.botId,
        input.callId,
        requestKey,
      );
      if (existing) return existing;
      const current = this.getRoutine(input.id);
      if (!current || current.botId !== input.botId || current.cancelledAt !== null) {
        throw new HubError("routine_not_found", `routine ${input.id} does not exist`);
      }
      const once = current.schedule?.kind === "once";
      this.deleteRoutine(input.id);
      const outcomeText = `${once ? "Cancelled one-time task" : "Deleted routine"} "${current.name}" (id ${current.id}).`;
      this.insertRoutineToolCall({
        callId: input.callId,
        runId: input.runId,
        botId: input.botId,
        sessionId: input.sessionId,
        requestKey,
        action: "deleted",
        routineId: current.id,
        outcomeText,
      });
      return {
        action: "deleted",
        routine: current,
        routineId: current.id,
        outcomeText,
        replayed: false,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Approvals
  // -------------------------------------------------------------------------

  createApproval(input: {
    id?: string;
    runId: string;
    botId: string;
    machineId?: string;
    toolName: string;
    argsSummary: string;
    createdAt?: number;
    kind?: ApprovalKind;
    connectorId?: string | null;
    connectorName?: string | null;
    sessionId?: string | null;
    callId?: string | null;
    argumentsJson?: string | null;
    expiresAt?: number | null;
    stepKind?: StepKind | null;
  }): ApprovalRecord {
    const kind = input.kind ?? "computer";
    const machineId = input.machineId ?? input.connectorId ?? "";
    if (
      !input.runId ||
      !input.botId ||
      !input.toolName ||
      (kind !== "soul" && !machineId && !input.connectorId)
    ) {
      throw new HubError("approval_invalid", "approval requires run, bot, machine, tool");
    }
    if (kind === "step") {
      if (!isStepKind(input.stepKind) || !input.sessionId) {
        throw new HubError("approval_invalid", "step approval requires stepKind and sessionId");
      }
    }
    const id = input.id ?? newId("apr_");
    const createdAt = input.createdAt ?? this.now();
    const expiresAt = input.expiresAt ?? createdAt + APPROVAL_TTL_MS;
    return this.tx(() => {
      if (kind === "step") {
        // Refuse a step approval for a run that already ended so a stop racing
        // with an ask never leaves an orphan pending card (item 5).
        if (this.isStepRunEnded(input.runId)) {
          throw new HubError("run_ended", "this run has already ended");
        }
        // Refuse a second ask while one is pending for this run so the first
        // parked tool is never silently orphaned/hung.
        const existingPending = this.sql
          .exec<{ id: string }>(
            `SELECT id FROM approvals
              WHERE run_id = ? AND kind = 'step' AND status = 'pending'
              LIMIT 1`,
            input.runId,
          )
          .toArray()[0];
        if (existingPending) {
          throw new HubError(
            "approval_pending",
            "one question at a time; wait for the answer",
          );
        }
        // A new question for the same computer ends any earlier approved-but-unused
        // grant in this run.
        this.sql.exec(
          `UPDATE approvals
              SET step_grant_result = CASE WHEN step_grant_saw_unknown = 1 THEN 'unknown' ELSE 'unused' END
            WHERE run_id = ? AND machine_id = ? AND kind = 'step'
              AND status = 'approved' AND step_grant_used_at IS NULL AND step_grant_result IS NULL`,
          input.runId,
          machineId,
        );
      }
      this.sql.exec(
        `INSERT INTO approvals
           (id, run_id, bot_id, machine_id, tool_name, args_summary, status,
            decision_by, created_at, resolved_at, kind, connector_id, connector_name,
            session_id, call_id, arguments_json, decision, expires_at, step_kind)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        id,
        input.runId,
        input.botId,
        machineId,
        input.toolName,
        input.argsSummary,
        createdAt,
        kind,
        input.connectorId ?? null,
        input.connectorName ?? null,
        input.sessionId ?? null,
        input.callId ?? null,
        input.argumentsJson ?? null,
        expiresAt,
        kind === "step" ? input.stepKind ?? null : null,
      );
      return this.getApproval(id)!;
    });
  }

  /** Adds names that live on other rows: the connector host and the device. */
  #withNames(record: ApprovalRecord): ApprovalRecord {
    if (record.decisionDeviceId) {
      record = {
        ...record,
        decisionDeviceLabel: this.getDevice(record.decisionDeviceId)?.label ?? null,
      };
    }
    if (!record.connectorId) return record;
    const connector = this.sql
      .exec<{ url: string }>("SELECT url FROM connectors WHERE id = ?", record.connectorId)
      .toArray()[0];
    return { ...record, connectorHost: connector ? connectorHostOnly(connector.url) : null };
  }

  getApproval(id: string): ApprovalRecord | null {
    const row = this.sql.exec<ApprovalRow>("SELECT * FROM approvals WHERE id = ?", id).toArray()[0];
    return row ? this.#withNames(rowToApproval(row)) : null;
  }

  listApprovals(
    filter: {
      runId?: string;
      status?: ApprovalStatus;
      botId?: string;
      sessionId?: string;
      connectorId?: string;
    } = {},
  ): ApprovalRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number | null> = [];
    if (filter.runId !== undefined) {
      conditions.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.status !== undefined) {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    if (filter.botId !== undefined) {
      conditions.push("bot_id = ?");
      params.push(filter.botId);
    }
    if (filter.sessionId !== undefined) {
      conditions.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.connectorId !== undefined) {
      conditions.push("connector_id = ?");
      params.push(filter.connectorId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.sql
      .exec<ApprovalRow>(
        `SELECT * FROM approvals ${where}
         ORDER BY created_at ASC, rowid ASC`,
        ...params,
      )
      .toArray()
      .map((row) => this.#withNames(rowToApproval(row)));
  }

  /** Ends an approval without an owner's allow. Allowing needs decideApproval. */
  resolveApproval(
    id: string,
    input: {
      status: Exclude<ApprovalStatus, "pending" | "approved">;
      decisionBy?: string | null;
      decision?: ApiApprovalDecision | null;
      resolvedAt?: number;
    },
  ): ApprovalRecord {
    // Checked at runtime too: this is reachable over RPC.
    if (String(input.status) === "approved" || (input.decision ?? "deny") !== "deny") {
      throw new HubError("approval_proof_required", "allowing an action needs a passkey proof");
    }
    if (!["denied", "expired", "cancelled"].includes(input.status)) {
      throw new HubError("approval_invalid_status", `invalid approval status ${input.status}`);
    }
    return this.tx(() => {
      const current = this.getApproval(id);
      if (!current) {
        throw new HubError("approval_not_found", `approval ${id} does not exist`);
      }
      if (current.status !== "pending") {
        throw new HubError("approval_already_resolved", `approval ${id} is already resolved`);
      }
      const timestamp = input.resolvedAt ?? this.now();
      this.sql.exec(
        `UPDATE approvals
           SET status = ?,
               decision_by = ?,
               decision = ?,
               resolved_at = ?,
               step_grant_result = CASE WHEN kind = 'step' AND ? = 'cancelled' THEN 'cancelled' ELSE step_grant_result END
         WHERE id = ?`,
        input.status,
        input.decisionBy ?? null,
        input.decision ?? null,
        timestamp,
        input.status,
        id,
      );
      return this.getApproval(id)!;
    });
  }

  /**
   * Closes an allow from before passkeys that its bot was still going to use.
   * It never runs; the bot has to ask again.
   */
  closeUnprovenApproval(id: string): ApprovalRecord | null {
    this.sql.exec(
      `UPDATE approvals
          SET status = 'cancelled',
              closed_reason = 'before-passkeys',
              step_grant_result = CASE WHEN kind = 'step' THEN 'cancelled' ELSE step_grant_result END
        WHERE id = ? AND status = 'approved' AND proof_type IS NULL AND kind IN ('connector', 'step')`,
      id,
    );
    return this.getApproval(id);
  }

  /**
   * Marks an allow as used, just before its call goes out. False means it was
   * closed in the meantime and nothing may run. An `outlaw_mode` allow also
   * needs the bot's live Outlaw flag, so a stale one cannot be spent after the
   * mode was turned off even if its row was not swept.
   */
  claimApprovalUse(id: string): boolean {
    return (
      this.sql
        .exec(
          `UPDATE approvals SET used_at = COALESCE(used_at, ?)
            WHERE id = ? AND status = 'approved'
              AND (COALESCE(proof_type, '') <> 'outlaw_mode' OR EXISTS (
                SELECT 1 FROM bots WHERE bots.id = approvals.bot_id AND bots.outlaw_mode = 1
              ))
            RETURNING id`,
          this.now(),
          id,
        )
        .toArray().length === 1
    );
  }

  /**
   * Records the owner's answer once. This is the only way an approval becomes
   * approved: an allow must carry a proof, and every row behind that proof is
   * checked again here, in the same transaction as the decision. Always allow
   * also updates that bot's tool policy.
   */
  decideApproval(
    id: string,
    input: {
      decision: ApiApprovalDecision;
      deviceId: string;
      proof?: VerifiedApprovalProof;
      resolvedAt?: number;
    },
  ): ApprovalRecord {
    const decision = input.decision;
    if (decision !== "allow_once" && decision !== "always_allow" && decision !== "deny") {
      throw new HubError("approval_invalid_decision", "decision must be allow_once, always_allow, or deny");
    }
    return this.tx(() => {
      const current = this.getApproval(id);
      if (!current) {
        throw new HubError("approval_not_found", `approval ${id} does not exist`);
      }
      if (current.status !== "pending") {
        throw new HubError("approval_already_resolved", `approval ${id} is already resolved`);
      }
      const timestamp = input.resolvedAt ?? this.now();
      // A decision that arrives after the deadline is recorded as expired and
      // changes nothing else: it must not run a tool or widen the tool policy.
      if (current.expiresAt !== null && current.expiresAt <= timestamp) {
        this.sql.exec(
          `UPDATE approvals
             SET status = 'expired', decision = NULL, decision_by = NULL, resolved_at = ?,
                 step_grant_result = CASE WHEN kind = 'step' THEN 'expired' ELSE step_grant_result END
           WHERE id = ? AND status = 'pending'`,
          timestamp,
          id,
        );
        return this.getApproval(id)!;
      }
      if (current.kind === "step") {
        if (decision === "always_allow" && !stepApprovalAllowsAlways(current)) {
          throw new HubError(
            "approval_invalid_decision",
            "this step only supports allow_once or deny",
          );
        }
        const status: ApprovalStatus = decision === "deny" ? "denied" : "approved";
        if (decision === "deny") {
          this.requireActiveDevice(input.deviceId);
        } else {
          this.#claimApprovalProof(current, input.deviceId, input.proof, timestamp);
        }
        const proof = decision === "deny" ? undefined : input.proof;
        this.sql.exec(
          `UPDATE approvals
             SET status = ?, decision = ?, decision_by = 'owner', resolved_at = ?,
                 decision_device_id = ?, proof_type = ?, proof_credential_id = ?,
                 step_grant_result = ?
           WHERE id = ? AND status = 'pending'`,
          status,
          decision,
          timestamp,
          input.deviceId,
          proof?.type ?? null,
          proof
            ? proof.type === "passkey"
              ? proof.assertion.credentialId
              : proof.type === "delegation"
                ? proof.delegation.credentialId
                : null
            : null,
          decision === "deny" ? "denied" : null,
          id,
        );
        if (decision === "always_allow") this.#addStepRule(current);
        return this.getApproval(id)!;
      }
      if (current.kind !== "connector" || !current.connectorId) {
        throw new HubError("approval_invalid", "approval is not a connector approval");
      }
      const status: ApprovalStatus = decision === "deny" ? "denied" : "approved";
      if (decision === "deny") {
        this.requireActiveDevice(input.deviceId);
      } else {
        this.#claimApprovalProof(current, input.deviceId, input.proof, timestamp);
      }
      const proof = decision === "deny" ? undefined : input.proof;
      this.sql.exec(
        `UPDATE approvals
           SET status = ?, decision = ?, decision_by = 'owner', resolved_at = ?,
               decision_device_id = ?, proof_type = ?, proof_credential_id = ?
         WHERE id = ? AND status = 'pending'`,
        status,
        decision,
        timestamp,
        input.deviceId,
        proof?.type ?? null,
        proof
          ? proof.type === "passkey"
            ? proof.assertion.credentialId
            : proof.type === "delegation"
              ? proof.delegation.credentialId
              : null
          : null,
        id,
      );
      if (decision === "always_allow") {
        this.sql.exec(
          `INSERT INTO bot_connector_tools (connector_id, bot_id, tool_name, policy)
           VALUES (?, ?, ?, 'allow')
           ON CONFLICT(connector_id, bot_id, tool_name)
           DO UPDATE SET policy = 'allow'`,
          current.connectorId,
          current.botId,
          current.toolName,
        );
      }
      return this.getApproval(id)!;
    });
  }

  /** Throws unless every row behind a verified approval proof still holds. */
  #claimApprovalProof(
    current: ApprovalRecord,
    deviceId: string,
    proof: VerifiedApprovalProof | undefined,
    at: number,
  ): void {
    if (!this.isPasskeyRequired()) {
      this.requireDeviceWithFinishedPasskeyStep(deviceId);
      if (!proof || proof.argumentsJson !== current.argumentsJson) {
        throw new HubError("approval_changed", "the action changed after you looked at it");
      }
      return;
    }
    if (!proof || proof.type === "not_required") {
      throw new HubError("approval_proof_required", "allowing an action needs a passkey proof");
    }
    // The digest was checked against this exact text before the transaction.
    if (proof.argumentsJson !== current.argumentsJson) {
      throw new HubError("approval_changed", "the action changed after you looked at it");
    }
    if (proof.type === "passkey") {
      this.claimAssertion(deviceId, proof.assertion, at);
      return;
    }
    const delegation = this.usableDelegation(proof.delegation.id, deviceId, at);
    if (!delegation || delegation.publicKey !== proof.delegation.publicKey) {
      throw new HubError("approval_delegation_invalid", "the passkey window ended");
    }
  }

  /**
   * Throws unless every row behind a verified access-change proof still holds.
   * Call inside the synchronous transaction that writes the widening change.
   */
  claimAccessProof(
    proof: VerifiedAccessProof | null | undefined,
    expectedChangeDigest: string,
    at?: number,
  ): void {
    if (!this.isPasskeyRequired()) {
      if (!proof?.deviceId) {
        throw new HubError("device_not_found", "sign in to make this change");
      }
      this.requireDeviceWithFinishedPasskeyStep(proof.deviceId);
      return;
    }
    if (this.countPasskeys() === 0) {
      throw new HubError("no_passkey", "add a passkey first");
    }
    if (!proof || proof.type === "not_required") {
      throw new HubError("passkey_proof_required", "this change needs your passkey");
    }
    if (proof.changeDigest !== expectedChangeDigest) {
      throw new HubError("passkey_proof_invalid", "that passkey answer was for another change");
    }
    const now = at ?? this.now();
    if (proof.type === "passkey") {
      this.claimAssertion(proof.deviceId, proof.assertion, now);
      return;
    }
    const delegation = this.usableDelegation(proof.delegation.id, proof.deviceId, now);
    if (!delegation || delegation.publicKey !== proof.delegation.publicKey) {
      throw new HubError("approval_delegation_invalid", "the passkey window ended");
    }
  }

  /**
   * Whether an invite or an export asks for a passkey now. With no passkey yet
   * there is nothing to ask, and an invite is how one gets added elsewhere.
   */
  ownerActionNeedsPasskey(): boolean {
    return this.isPasskeyRequired() && this.countPasskeys() > 0;
  }

  /** As `claimAccessProof`, for the actions that stay free when it is not needed. */
  private claimOwnerActionProof(
    deviceId: string,
    proof: VerifiedAccessProof | null,
    expectedChangeDigest: string,
  ): void {
    if (this.ownerActionNeedsPasskey()) {
      if (proof && proof.deviceId !== deviceId) {
        throw new HubError("passkey_proof_invalid", "that passkey answer was for another device");
      }
      this.claimAccessProof(proof, expectedChangeDigest);
    }
  }

  /** Allows one export and remembers it, so every device can be told. */
  startDataExport(
    deviceId: string,
    proof: VerifiedAccessProof | null,
    expectedChangeDigest: string,
  ): DataExportRecord {
    return this.tx(() => {
      const device = this.requireActiveDevice(deviceId);
      this.claimOwnerActionProof(deviceId, proof, expectedChangeDigest);
      const record: DataExportRecord = {
        id: newId("exp_"),
        at: this.now(),
        deviceId: device.id,
        deviceLabel: device.label,
        dismissedBy: [],
      };
      this.writeDataExports([record, ...this.listDataExports()].slice(0, MAX_DATA_EXPORTS_KEPT));
      return record;
    });
  }

  private listDataExports(): DataExportRecord[] {
    const row = this.sql
      .exec<{ value_json: string }>(
        "SELECT value_json FROM hub_settings WHERE key = ?",
        DATA_EXPORTS_KEY,
      )
      .toArray()[0];
    try {
      const saved: unknown = JSON.parse(row?.value_json ?? "[]");
      return Array.isArray(saved) ? (saved as DataExportRecord[]) : [];
    } catch {
      return [];
    }
  }

  private writeDataExports(records: DataExportRecord[]): void {
    this.sql.exec(
      `INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      DATA_EXPORTS_KEY,
      JSON.stringify(records),
      this.now(),
    );
  }

  /** Exports this device has not dismissed, newest first, as one line. */
  private dataExportNotice(device: DeviceRecord): ApiPasskeyNotice[] {
    const since = Math.min(device.createdAt, this.now() - PASSKEY_NOTICE_NEW_DEVICE_MS);
    const unseen = this.listDataExports().filter(
      (record) => record.at >= since && !record.dismissedBy.includes(device.id),
    );
    const [latest] = unseen;
    if (!latest) return [];
    return [
      {
        id: latest.id,
        kind: "data-export",
        ...(unseen.length > 1 ? { count: unseen.length } : {}),
        at: latest.at,
        device: {
          id: latest.deviceId,
          label: latest.deviceLabel,
          current: latest.deviceId === device.id,
        },
        passkeyName: null,
        recovery: false,
        undo: "none",
      },
    ];
  }

  /**
   * Starts the 30-minute grant clock once, when the bot resumes after the
   * owner allowed a step. Also marks the computer's screen as needing a fresh
   * look before the next mutating screen call.
   */
  activateStepGrant(approvalId: string, at?: number): ApprovalRecord | null {
    return this.tx(() => {
      const current = this.getApproval(approvalId);
      if (!current || current.kind !== "step") return current;
      if (current.status !== "approved" || current.decision === "deny") return current;
      if (current.stepGrantUsedAt !== null || current.stepGrantResult !== null) return current;
      if (current.stepGrantExpiresAt !== null) return current;
      const now = at ?? this.now();
      const expiresAt = now + STEP_GRANT_TTL_MS;
      const updated = this.sql
        .exec(
          `UPDATE approvals
              SET step_grant_expires_at = ?
            WHERE id = ? AND kind = 'step' AND status = 'approved'
              AND decision IN ('allow_once', 'always_allow') AND step_grant_used_at IS NULL
              AND step_grant_result IS NULL AND step_grant_expires_at IS NULL
            RETURNING id`,
          expiresAt,
          approvalId,
        )
        .toArray();
      if (updated.length === 1) {
        // Require a fresh look after approval whether the lease is currently
        // held or was released while waiting.
        const leaseUpdated = this.sql
          .exec(
            `UPDATE screen_leases SET needs_look = 1
              WHERE machine_id = ? AND run_id = ? RETURNING machine_id`,
            current.machineId,
            current.runId,
          )
          .toArray();
        if (leaseUpdated.length === 0) {
          this.sql.exec(
            `UPDATE screen_lease_fences SET last_run_id = ?
              WHERE machine_id = ? AND last_run_id = ?`,
            `__step_approval:${approvalId}`,
            current.machineId,
            current.runId,
          );
        }
      }
      return this.getApproval(approvalId);
    });
  }

  /** Expires any active unused step grants past their 30-minute deadline. */
  expireStepGrants(at?: number): number {
    const now = at ?? this.now();
    const rows = this.sql
      .exec<{ id: string }>(
        `UPDATE approvals
            SET step_grant_result = CASE WHEN step_grant_saw_unknown = 1 THEN 'unknown' ELSE 'expired' END
          WHERE kind = 'step' AND status = 'approved' AND decision IN ('allow_once', 'always_allow')
            AND step_grant_used_at IS NULL AND step_grant_result IS NULL
            AND step_grant_expires_at IS NOT NULL AND step_grant_expires_at <= ?
          RETURNING id`,
        now,
      )
      .toArray();
    return rows.length;
  }

  /**
   * Atomically spends one matching step grant inside the Hub transaction right
   * before sending the call. Returns the spent approval record, or null.
   */
  consumeStepGrant(input: {
    botId: string;
    sessionId: string | null;
    runId: string | null;
    machineId: string;
    kinds: readonly StepKind[];
    callId: string;
    /** The button or command, and the folders it deletes when all are known. */
    label?: string;
    paths?: readonly string[];
    /** Every button this may press, as the computer showed it. Never the bot's words. */
    seen?: readonly string[];
    /** A recursive delete by a command, and not a button. */
    command?: boolean;
    at?: number;
  }): ApprovalRecord | null {
    if (!input.runId || !input.sessionId || input.kinds.length === 0) return null;
    return this.tx(() => {
      const now = input.at ?? this.now();
      this.expireStepGrants(now);
      const placeholders = input.kinds.map(() => "?").join(", ");
      const candidate = this.sql
        .exec<{ id: string }>(
          `SELECT id FROM approvals
            WHERE kind = 'step'
              AND status = 'approved'
              AND decision IN ('allow_once', 'always_allow')
              AND proof_type IS NOT NULL
              AND (proof_type <> 'outlaw_mode' OR EXISTS (
                SELECT 1 FROM bots WHERE bots.id = approvals.bot_id AND bots.outlaw_mode = 1
              ))
              AND bot_id = ?
              AND session_id = ?
              AND run_id = ?
              AND machine_id = ?
              AND step_kind IN (${placeholders})
              AND step_grant_used_at IS NULL
              AND step_grant_result IS NULL
              AND step_grant_expires_at IS NOT NULL
              AND step_grant_expires_at > ?
            ORDER BY created_at DESC, rowid DESC
            LIMIT 1`,
          input.botId,
          input.sessionId,
          input.runId,
          input.machineId,
          ...input.kinds,
          now,
        )
        .toArray()[0];
      if (!candidate) return null;
      const words = this.#ownerWordsOf(candidate.id);
      if (words && !this.#fitsOwnerWords(words, input)) return null;
      const spent = this.sql
        .exec(
          `UPDATE approvals
              SET step_grant_used_at = ?, step_grant_call_id = ?, step_grant_result = 'used'
            WHERE id = ? AND proof_type IS NOT NULL
              AND step_grant_used_at IS NULL AND step_grant_result IS NULL
              AND step_grant_expires_at > ?
            RETURNING id`,
          now,
          input.callId,
          candidate.id,
          now,
        )
        .toArray();
      if (spent.length !== 1) return null;
      if (words) {
        // The receipt in the chat says what the owner's words were used for.
        words.ownerWords.ran = sanitizeStepLine(input.label ?? "", STEP_TARGET_MAX_CHARS);
        this.sql.exec(
          "UPDATE approvals SET arguments_json = ? WHERE id = ?",
          canonicalJson(words),
          candidate.id,
        );
      }
      return this.getApproval(candidate.id);
    });
  }

  /** The facts of a grant from the owner's own words, or null for any other grant. */
  #ownerWordsOf(
    id: string,
  ): (StepApprovalArguments & { ownerWords: StepOwnerWords }) | null {
    const row = this.sql
      .exec<{ arguments_json: string | null }>(
        "SELECT arguments_json FROM approvals WHERE id = ? AND proof_type = 'owner_words'",
        id,
      )
      .toArray()[0];
    if (!row) return null;
    const args = parseStepApprovalArguments(
      JSON.parse(row.arguments_json ?? "{}") as Record<string, unknown>,
    );
    if (!args?.ownerWords) throw new HubError("approval_invalid", "the owner's words are missing");
    return { ...args, ownerWords: args.ownerWords };
  }

  /** Nobody looked at this step, so it may only do what the Hub can compare. */
  #fitsOwnerWords(
    words: StepApprovalArguments & { ownerWords: StepOwnerWords },
    input: {
      kinds: readonly StepKind[];
      seen?: readonly string[];
      paths?: readonly string[];
      command?: boolean;
    },
  ): boolean {
    if (strictestKind(input.kinds) !== words.kind) return false;
    if (input.command) return pathsFitFacts(input.paths ?? [], words.facts);
    const seen = input.seen ?? [];
    return (
      seen.length > 0 &&
      seen.every((label) => labelFitsWords(label, words.kind, words.facts, words.ownerWords.text))
    );
  }

  /**
   * Gives the single-use grant for a step that the owner's current message
   * orders in exact words, without a question and without a passkey. The Hub
   * checks the words again here. Null means: ask as usual.
   */
  grantStepFromOwnerWords(input: {
    runId: string;
    botId: string;
    sessionId: string;
    callId: string;
    machineId: string;
    machineName: string;
    argsSummary: string;
    step: StepApprovalArguments;
    quote: string;
    message: { id: string; text: string; sentAt: number };
  }): ApprovalRecord | null {
    const { step, message } = input;
    const check = checkOwnerWords(message.text, {
      kind: step.kind,
      question: step.question,
      facts: step.facts,
      target: step.target,
      machineName: input.machineName,
      quote: input.quote,
    });
    if (!check.ok || !message.id) return null;
    const session = this.getSession(input.sessionId);
    if (!session || session.botId !== input.botId) return null;
    return this.tx(() => {
      const now = this.now();
      // One message orders a step of one kind once, also when the grant ended
      // unused, and "Send $50 to Bob" is not one step to pay and one to send. The
      // same step again within a day may be a second payment.
      const before = this.sql
        .exec<{ run_id: string; step_kind: string; arguments_json: string | null; used: number }>(
          `SELECT run_id, step_kind, arguments_json, step_grant_used_at IS NOT NULL OR step_grant_result = 'unknown' AS used
             FROM approvals
            WHERE bot_id = ? AND kind = 'step' AND proof_type = 'owner_words'
              AND (run_id = ? OR created_at > ?)`,
          input.botId,
          input.runId,
          now - OWNER_WORDS_REPEAT_MS,
        )
        .toArray();
      const values = (facts: readonly StepFact[]) =>
        facts.map((fact) => fact.value.toLowerCase()).sort();
      const wanted = values(step.facts);
      for (const row of before) {
        const earlier = parseStepApprovalArguments(
          JSON.parse(row.arguments_json ?? "{}") as Record<string, unknown>,
        );
        if (!earlier) return null;
        const said = values(earlier.facts);
        if (row.run_id === input.runId || earlier.ownerWords?.messageId === message.id) {
          if (row.step_kind === step.kind || said.some((value) => wanted.includes(value))) return null;
        }
        if (row.used && canonicalJson(said) === canonicalJson(wanted)) return null;
      }
      const created = this.createApproval({
        runId: input.runId,
        botId: input.botId,
        machineId: input.machineId,
        toolName: "ask_owner_first",
        argsSummary: input.argsSummary,
        createdAt: now,
        expiresAt: now + STEP_GRANT_TTL_MS,
        kind: "step",
        stepKind: step.kind,
        connectorName: input.machineName,
        sessionId: input.sessionId,
        callId: input.callId,
        argumentsJson: canonicalJson({
          ...step,
          ownerWords: { text: check.text, messageId: message.id, sentAt: message.sentAt },
        }),
      });
      this.sql.exec(
        `UPDATE approvals
            SET status = 'approved', decision = 'allow_once', decision_by = 'owner', resolved_at = ?,
                proof_type = 'owner_words', step_grant_expires_at = ?
          WHERE id = ? AND kind = 'step' AND status = 'pending'`,
        now,
        now + STEP_GRANT_TTL_MS,
        created.id,
      );
      return this.getApproval(created.id);
    });
  }

  /**
   * Auto-grants a single-use step approval when the bot's live Outlaw mode is on.
   * Never trusts model/tool arguments; checks `bots.outlaw_mode` inside the transaction.
   * Returns null when Outlaw mode is off so normal approval flow runs.
   */
  grantStepFromOutlawMode(input: {
    runId: string;
    botId: string;
    sessionId: string;
    callId: string;
    machineId: string;
    machineName: string;
    argsSummary: string;
    step: StepApprovalArguments;
  }): ApprovalRecord | null {
    return this.tx(() => {
      if (!this.getBotOutlawMode(input.botId)) return null;
      const now = this.now();
      const created = this.createApproval({
        runId: input.runId,
        botId: input.botId,
        machineId: input.machineId,
        toolName: "ask_owner_first",
        argsSummary: input.argsSummary,
        createdAt: now,
        expiresAt: now + STEP_GRANT_TTL_MS,
        kind: "step",
        stepKind: input.step.kind,
        connectorName: input.machineName,
        sessionId: input.sessionId,
        callId: input.callId,
        argumentsJson: canonicalJson(input.step),
      });
      this.sql.exec(
        `UPDATE approvals
            SET status = 'approved', decision = 'allow_once', decision_by = 'outlaw_mode',
                resolved_at = ?, proof_type = 'outlaw_mode', step_grant_expires_at = ?
          WHERE id = ? AND kind = 'step' AND status = 'pending'`,
        now,
        now + STEP_GRANT_TTL_MS,
        created.id,
      );
      return this.getApproval(created.id);
    });
  }

  /**
   * Auto-approves a computer safety-net gate (recursive delete or matched screen
   * click) when the bot's live Outlaw mode is on, recording it immediately as used
   * in the audit trail. Returns null if Outlaw mode is off.
   */
  recordOutlawComputerGateStep(input: {
    runId: string;
    botId: string;
    sessionId: string;
    callId: string;
    machineId: string;
    machineName: string;
    stepKind: StepKind;
    target: string;
    question: string;
  }): ApprovalRecord | null {
    return this.tx(() => {
      if (!this.getBotOutlawMode(input.botId)) return null;
      const now = this.now();
      const id = newId("apr_");
      const stepArgs: StepApprovalArguments = {
        kind: input.stepKind,
        question: input.question,
        facts: [{ label: "Target", value: input.target }],
        machineId: input.machineId,
        machineName: input.machineName,
        target: input.target,
      };
      const argsSummary = `${input.stepKind.charAt(0).toUpperCase() + input.stepKind.slice(1)} on ${input.machineName}: ${input.question}`;
      this.sql.exec(
        `INSERT INTO approvals
           (id, run_id, bot_id, machine_id, tool_name, args_summary, status,
            decision_by, created_at, resolved_at, kind, connector_id, connector_name,
            session_id, call_id, arguments_json, decision, expires_at, step_kind,
            proof_type, step_grant_expires_at, step_grant_used_at, step_grant_call_id, step_grant_result)
         VALUES (?, ?, ?, ?, 'ask_owner_first', ?, 'approved', 'outlaw_mode', ?, ?, 'step', NULL, ?, ?, ?, ?, 'allow_once', ?, ?, 'outlaw_mode', ?, ?, ?, 'used')`,
        id,
        input.runId,
        input.botId,
        input.machineId,
        argsSummary,
        now,
        now,
        input.machineName,
        input.sessionId,
        input.callId,
        canonicalJson(stepArgs),
        now + STEP_GRANT_TTL_MS,
        input.stepKind,
        now + STEP_GRANT_TTL_MS,
        now,
        input.callId,
      );
      return this.getApproval(id);
    });
  }

  /**
   * Auto-approves a connector `ask` tool call when the bot's live Outlaw mode is on.
   * Never trusts model/tool arguments; checks `bots.outlaw_mode` inside the transaction.
   * Returns null when Outlaw mode is off so normal approval flow runs.
   */
  createConnectorOutlawApproval(input: {
    runId: string;
    botId: string;
    connectorId: string;
    connectorName: string;
    toolName: string;
    argsSummary: string;
    sessionId?: string | null;
    callId?: string | null;
    argumentsJson?: string | null;
    createdAt?: number;
    expiresAt?: number | null;
  }): ApprovalRecord | null {
    return this.tx(() => {
      if (!this.getBotOutlawMode(input.botId)) return null;
      const now = input.createdAt ?? this.now();
      const created = this.createApproval({
        runId: input.runId,
        botId: input.botId,
        machineId: input.connectorId,
        toolName: input.toolName,
        argsSummary: input.argsSummary,
        createdAt: now,
        expiresAt: input.expiresAt ?? now + APPROVAL_TTL_MS,
        kind: "connector",
        connectorId: input.connectorId,
        connectorName: input.connectorName,
        sessionId: input.sessionId ?? null,
        callId: input.callId ?? null,
        argumentsJson: input.argumentsJson ?? null,
      });
      this.sql.exec(
        `UPDATE approvals
            SET status = 'approved', decision = 'allow_once', decision_by = 'outlaw_mode',
                resolved_at = ?, proof_type = 'outlaw_mode'
          WHERE id = ? AND kind = 'connector' AND status = 'pending'`,
        now,
        created.id,
      );
      return this.getApproval(created.id);
    });
  }

  // "Always allow this kind of step in this app": kept per bot in the settings table.

  listStepRules(botId: string): ApiStepRule[] {
    const row = this.sql
      .exec<{ value_json: string }>(
        "SELECT value_json FROM hub_settings WHERE key = ?",
        `${STEP_RULES_PREFIX}${botId}`,
      )
      .toArray()[0];
    return row ? (JSON.parse(row.value_json) as ApiStepRule[]) : [];
  }

  #saveStepRules(botId: string, rules: readonly ApiStepRule[]): void {
    const key = `${STEP_RULES_PREFIX}${botId}`;
    if (rules.length === 0) {
      this.sql.exec("DELETE FROM hub_settings WHERE key = ?", key);
      return;
    }
    this.sql.exec(
      `INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(rules),
      this.now(),
    );
  }

  #addStepRule(approval: ApprovalRecord): void {
    const rule = stepRuleOf(approval);
    const rules = this.listStepRules(approval.botId);
    if (!rule || rules.some((entry) => sameStepRule(entry, rule))) return;
    this.#saveStepRules(approval.botId, [...rules, rule]);
  }

  #dropStepRule(botId: string, rule: ApiStepRule | null): void {
    if (!rule) return;
    this.#saveStepRules(
      botId,
      this.listStepRules(botId).filter((entry) => !sameStepRule(entry, rule)),
    );
  }

  /** The owner takes an "Always allow" back. This only narrows, so it needs no proof. */
  removeStepRule(botId: string, rule: ApiStepRule): ApiStepRule[] {
    this.tx(() => this.#dropStepRule(botId, rule));
    return this.listStepRules(botId);
  }

  /** Whether the owner always allows every meaning of this button in this app. */
  isStepAlwaysAllowed(input: {
    botId: string;
    machineId: string;
    app: string | null | undefined;
    kinds: readonly StepKind[];
  }): boolean {
    const { app, machineId, kinds } = input;
    if (kinds.length === 0 || !kinds.every((kind) => stepAllowsAlways(kind, app))) return false;
    const rules = this.listStepRules(input.botId);
    return kinds.every((kind) =>
      rules.some((rule) => sameStepRule(rule, { machineId, app: app!, kind })),
    );
  }

  /**
   * Marks any active unused step grant for this run/machine as having seen an
   * unnamed changing screen call, so we never falsely claim "didn't use it".
   */
  noteUnknownScreenCallForActiveGrants(runId: string, machineId: string, at?: number): void {
    const now = at ?? this.now();
    this.sql.exec(
      `UPDATE approvals
          SET step_grant_saw_unknown = 1
        WHERE kind = 'step' AND status = 'approved' AND decision IN ('allow_once', 'always_allow')
          AND run_id = ? AND machine_id = ?
          AND step_grant_used_at IS NULL AND step_grant_result IS NULL
          AND (step_grant_expires_at IS NULL OR step_grant_expires_at > ?)`,
      runId,
      machineId,
      now,
    );
  }

  isStepRunEnded(runId: string): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM step_ended_runs WHERE run_id = ? LIMIT 1", runId)
        .toArray().length > 0
    );
  }

  /**
   * Ends all pending step approvals and unused step grants and deletes
   * ephemeral look/refusal/dir state for a finished, stopped, or expired run.
   */
  endStepGrantsForRun(
    runId: string,
    reason: "finished" | "stopped" | "expired" = "finished",
    at?: number,
  ): Array<{ id: string; botId: string }> {
    const now = at ?? this.now();
    return this.tx(() => {
      this.expireStepGrants(now);
      const pendingClosed = this.sql
        .exec<{ id: string; bot_id: string }>(
          `UPDATE approvals
              SET status = 'cancelled', resolved_at = ?, step_grant_result = 'cancelled'
            WHERE kind = 'step' AND run_id = ? AND status = 'pending'
            RETURNING id, bot_id`,
          now,
          runId,
        )
        .toArray();
      const nextResult = reason === "stopped" ? "cancelled" : reason === "expired" ? "expired" : "unused";
      this.sql.exec(
        `UPDATE approvals
            SET step_grant_result = CASE WHEN step_grant_saw_unknown = 1 THEN 'unknown' ELSE ? END
          WHERE kind = 'step' AND run_id = ? AND status = 'approved'
            AND step_grant_used_at IS NULL AND step_grant_result IS NULL`,
        nextResult,
        runId,
      );
      this.sql.exec("DELETE FROM step_screen_looks WHERE run_id = ?", runId);
      this.sql.exec("DELETE FROM step_refusal_counts WHERE run_id = ?", runId);
      this.sql.exec("DELETE FROM step_run_dirs WHERE run_id = ?", runId);
      this.sql.exec(
        `INSERT OR REPLACE INTO step_ended_runs (run_id, ended_at) VALUES (?, ?)`,
        runId,
        now,
      );
      // Bound table size to recent ended runs (7 days).
      this.sql.exec(
        "DELETE FROM step_ended_runs WHERE ended_at < ?",
        now - 7 * 24 * 60 * 60 * 1000,
      );
      return pendingClosed.map((row) => ({ id: row.id, botId: row.bot_id }));
    });
  }

  saveScreenLook(input: {
    machineId: string;
    runId: string;
    snapshotId: string | null;
    windowId: number | null;
    pid: number | null;
    appName: string | null;
    windowTitle: string | null;
    sourceTool: string;
    matchedJson: string;
    truncated: boolean;
    at?: number;
  }): void {
    if (this.isStepRunEnded(input.runId)) return;
    const windowKey = input.windowId !== null && Number.isFinite(input.windowId) ? input.windowId : -1;
    const now = input.at ?? this.now();
    this.sql.exec(
      `INSERT INTO step_screen_looks
         (machine_id, run_id, window_key, snapshot_id, window_id, pid, app_name, window_title,
          source_tool, matched_json, truncated, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(machine_id, run_id, window_key) DO UPDATE SET
         snapshot_id = excluded.snapshot_id,
         window_id = excluded.window_id,
         pid = excluded.pid,
         app_name = excluded.app_name,
         window_title = excluded.window_title,
         source_tool = excluded.source_tool,
         matched_json = excluded.matched_json,
         truncated = excluded.truncated,
         updated_at = excluded.updated_at`,
      input.machineId,
      input.runId,
      windowKey,
      input.snapshotId,
      input.windowId,
      input.pid,
      input.appName,
      input.windowTitle,
      input.sourceTool,
      input.matchedJson,
      input.truncated ? 1 : 0,
      now,
    );
    // Keep only the 5 most recently updated windows per (machine_id, run_id).
    this.sql.exec(
      `DELETE FROM step_screen_looks
        WHERE machine_id = ? AND run_id = ?
          AND window_key NOT IN (
            SELECT window_key FROM step_screen_looks
             WHERE machine_id = ? AND run_id = ?
             ORDER BY updated_at DESC, rowid DESC
             LIMIT 5
          )`,
      input.machineId,
      input.runId,
      input.machineId,
      input.runId,
    );
  }

  getScreenLook(
    machineId: string,
    runId: string,
    lookup?: { windowId?: number | null; snapshotId?: string | null },
  ): {
    machineId: string;
    runId: string;
    snapshotId: string | null;
    windowId: number | null;
    pid: number | null;
    appName: string | null;
    windowTitle: string | null;
    sourceTool: string;
    matchedJson: string;
    truncated: boolean;
    updatedAt: number;
  } | null {
    type LookRow = {
      machine_id: string;
      run_id: string;
      window_key: number;
      snapshot_id: string | null;
      window_id: number | null;
      pid: number | null;
      app_name: string | null;
      window_title: string | null;
      source_tool: string;
      matched_json: string;
      truncated: number;
      updated_at: number;
    };
    let row: LookRow | undefined;
    // Strict lookup (item 4): when caller specifies a snapshotId or windowId
    // that we have no look for, return null instead of falling back to latest.
    if (lookup?.snapshotId) {
      row = this.sql
        .exec<LookRow>(
          `SELECT * FROM step_screen_looks
            WHERE machine_id = ? AND run_id = ? AND snapshot_id = ?
            ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
          machineId,
          runId,
          lookup.snapshotId,
        )
        .toArray()[0];
      if (!row) return null;
    } else if (lookup?.windowId !== undefined && lookup?.windowId !== null) {
      row = this.sql
        .exec<LookRow>(
          `SELECT * FROM step_screen_looks
            WHERE machine_id = ? AND run_id = ? AND window_key = ?
            LIMIT 1`,
          machineId,
          runId,
          lookup.windowId,
        )
        .toArray()[0];
      if (!row) return null;
    } else {
      row = this.sql
        .exec<LookRow>(
          `SELECT * FROM step_screen_looks
            WHERE machine_id = ? AND run_id = ?
            ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
          machineId,
          runId,
        )
        .toArray()[0];
    }
    if (!row) return null;
    return {
      machineId: row.machine_id,
      runId: row.run_id,
      snapshotId: row.snapshot_id,
      windowId: row.window_id,
      pid: row.pid,
      appName: row.app_name,
      windowTitle: row.window_title,
      sourceTool: row.source_tool,
      matchedJson: row.matched_json,
      truncated: row.truncated === 1,
      updatedAt: row.updated_at,
    };
  }

  listScreenLooks(
    machineId: string,
    runId: string,
  ): Array<{
    machineId: string;
    runId: string;
    snapshotId: string | null;
    windowId: number | null;
    pid: number | null;
    appName: string | null;
    windowTitle: string | null;
    sourceTool: string;
    matchedJson: string;
    truncated: boolean;
    updatedAt: number;
  }> {
    return this.sql
      .exec<{
        machine_id: string;
        run_id: string;
        window_key: number;
        snapshot_id: string | null;
        window_id: number | null;
        pid: number | null;
        app_name: string | null;
        window_title: string | null;
        source_tool: string;
        matched_json: string;
        truncated: number;
        updated_at: number;
      }>(
        `SELECT * FROM step_screen_looks
          WHERE machine_id = ? AND run_id = ?
          ORDER BY updated_at DESC, rowid DESC`,
        machineId,
        runId,
      )
      .toArray()
      .map((row) => ({
        machineId: row.machine_id,
        runId: row.run_id,
        snapshotId: row.snapshot_id,
        windowId: row.window_id,
        pid: row.pid,
        appName: row.app_name,
        windowTitle: row.window_title,
        sourceTool: row.source_tool,
        matchedJson: row.matched_json,
        truncated: row.truncated === 1,
        updatedAt: row.updated_at,
      }));
  }

  recordStepRefusal(runId: string, machineId: string, targetKey: string): number {
    const now = this.now();
    const row = this.sql
      .exec<{ count: number }>(
        `INSERT INTO step_refusal_counts (run_id, machine_id, target_key, count, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(run_id, machine_id, target_key) DO UPDATE SET
           count = step_refusal_counts.count + 1,
           updated_at = excluded.updated_at
         RETURNING count`,
        runId,
        machineId,
        targetKey,
        now,
      )
      .toArray()[0];
    return row?.count ?? 1;
  }

  clearStepRefusal(runId: string, machineId: string, targetKey: string): void {
    this.sql.exec(
      "DELETE FROM step_refusal_counts WHERE run_id = ? AND machine_id = ? AND target_key = ?",
      runId,
      machineId,
      targetKey,
    );
  }

  recordRunCreatedDir(runId: string, machineId: string, path: string): void {
    if (this.isStepRunEnded(runId)) return;
    this.sql.exec(
      `INSERT OR IGNORE INTO step_run_dirs (run_id, machine_id, path, created_at)
       VALUES (?, ?, ?, ?)`,
      runId,
      machineId,
      path,
      this.now(),
    );
  }

  listRunCreatedDirs(runId: string, machineId: string): string[] {
    return this.sql
      .exec<{ path: string }>(
        "SELECT path FROM step_run_dirs WHERE run_id = ? AND machine_id = ?",
        runId,
        machineId,
      )
      .toArray()
      .map((row) => row.path);
  }

  // -------------------------------------------------------------------------
  // Actions (also power per-bot machine recency ordering)
  // -------------------------------------------------------------------------

  createAction(input: {
    callId: string;
    runId: string;
    botId: string;
    machineId: string;
    origin: Origin;
    toolName: string;
    status: string;
    durationMs?: number | null;
    resultJson?: string | null;
    createdAt?: number;
  }): ActionRecord {
    if (!input.callId || !input.runId || !input.botId || !input.machineId || !input.toolName) {
      throw new HubError("action_invalid", "action requires call, run, bot, machine, tool");
    }
    if (input.origin !== "chat" && input.origin !== "routine") {
      throw new HubError("action_invalid", "action origin must be chat or routine");
    }
    const createdAt = input.createdAt ?? this.now();
    this.sql.exec(
      `INSERT INTO actions
         (call_id, run_id, bot_id, machine_id, origin, tool_name, status,
          duration_ms, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.callId,
      input.runId,
      input.botId,
      input.machineId,
      input.origin,
      input.toolName,
      input.status,
      input.durationMs ?? null,
      input.resultJson ?? null,
      createdAt,
      createdAt,
    );
    return this.getAction(input.callId)!;
  }

  getAction(callId: string): ActionRecord | null {
    const row = this.sql
      .exec<ActionRow>("SELECT * FROM actions WHERE call_id = ?", callId)
      .toArray()[0];
    return row ? rowToAction(row) : null;
  }

  updateAction(
    callId: string,
    patch: {
      status?: string;
      durationMs?: number | null;
      resultJson?: string | null;
      updatedAt?: number;
    },
  ): ActionRecord {
    const current = this.getAction(callId);
    if (!current) {
      throw new HubError("action_not_found", `action ${callId} does not exist`);
    }
    this.sql.exec(
      `UPDATE actions
         SET status = ?, duration_ms = ?, result_json = ?, updated_at = ?
       WHERE call_id = ?`,
      patch.status ?? current.status,
      patch.durationMs === undefined ? current.durationMs : patch.durationMs,
      patch.resultJson === undefined ? current.resultJson : patch.resultJson,
      patch.updatedAt ?? this.now(),
      callId,
    );
    return this.getAction(callId)!;
  }

  listActions(
    filter: {
      runId?: string;
      botId?: string;
      machineId?: string;
      limit?: number;
    } = {},
  ): ActionRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number | null> = [];
    if (filter.runId !== undefined) {
      conditions.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.botId !== undefined) {
      conditions.push("bot_id = ?");
      params.push(filter.botId);
    }
    if (filter.machineId !== undefined) {
      conditions.push("machine_id = ?");
      params.push(filter.machineId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = filter.limit ?? 100;
    return this.sql
      .exec<ActionRow>(
        `SELECT * FROM actions ${where}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
        ...params,
        limit,
      )
      .toArray()
      .map(rowToAction);
  }

  // -------------------------------------------------------------------------
  // Usage records
  // -------------------------------------------------------------------------

  // In-flight daily usage reservations are internal, so they live under a
  // reserved settings key and never appear in the public settings API.
  listUsageReservations(): UsageReservationRecord[] {
    const row = this.sql
      .exec<{ value_json: string }>(
        "SELECT value_json FROM hub_settings WHERE key = ?",
        "__usage_reservations",
      )
      .toArray()[0];
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.value_json) as unknown;
      if (!Array.isArray(parsed)) return [];
      const out: UsageReservationRecord[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const raw = item as Record<string, unknown>;
        if (typeof raw.runId !== "string" || raw.runId.length === 0) continue;
        if (typeof raw.botId !== "string" || raw.botId.length === 0) continue;
        const tokens = typeof raw.tokens === "number" && Number.isFinite(raw.tokens) ? Math.max(0, raw.tokens) : 0;
        const costUsd =
          typeof raw.costUsd === "number" && Number.isFinite(raw.costUsd)
            ? Math.max(0, raw.costUsd)
            : null;
        const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
          ? raw.updatedAt
          : 0;
        out.push({
          runId: raw.runId,
          botId: raw.botId,
          tokens,
          costUsd,
          hasCost: raw.hasCost === true && costUsd !== null,
          estimated: raw.estimated === true,
          updatedAt,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  saveUsageReservations(reservations: readonly UsageReservationRecord[]): void {
    if (reservations.length === 0) {
      this.sql.exec("DELETE FROM hub_settings WHERE key = ?", "__usage_reservations");
      return;
    }
    this.sql.exec(
      `INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      "__usage_reservations",
      JSON.stringify(reservations),
      this.now(),
    );
  }

  recordUsage(input: {
    id?: string;
    dayUtc: string;
    botId: string;
    runId?: string | null;
    connectionKind: ModelConnectionKind;
    modelId: string;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    estimatedCostUsd?: number;
    reportedCostUsd?: number | null;
    origin?: Origin;
    createdAt?: number;
  }): UsageRecord {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dayUtc)) {
      throw new HubError("invalid_usage_record", "dayUtc must be YYYY-MM-DD");
    }
    if (!input.botId || !input.modelId) {
      throw new HubError("invalid_usage_record", "usage requires botId and modelId");
    }
    if (!(MODEL_CONNECTION_KINDS as readonly string[]).includes(input.connectionKind)) {
      throw new HubError("invalid_usage_record", "invalid usage connectionKind");
    }
    if (input.origin !== undefined && input.origin !== "chat" && input.origin !== "routine") {
      throw new HubError("invalid_usage_record", "invalid usage origin");
    }
    if (input.runId) {
      const existing = this.sql
        .exec<UsageRow>("SELECT * FROM usage_records WHERE run_id = ? LIMIT 1", input.runId)
        .toArray()[0];
      if (existing) return rowToUsage(existing);
    }
    const inputTokens = input.inputTokens ?? 0;
    const outputTokens = input.outputTokens ?? 0;
    const cachedTokens = input.cachedTokens ?? 0;
    const reportedCostUsd =
      input.reportedCostUsd === undefined ? null : input.reportedCostUsd;
    const estimatedCostUsd = input.estimatedCostUsd ?? reportedCostUsd ?? 0;
    for (const value of [inputTokens, outputTokens, cachedTokens]) {
      if (!Number.isInteger(value) || value < 0) {
        throw new HubError("invalid_usage_record", "token counts must be non-negative integers");
      }
    }
    if (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) {
      throw new HubError("invalid_usage_record", "estimatedCostUsd must be non-negative");
    }
    if (
      reportedCostUsd !== null &&
      (!Number.isFinite(reportedCostUsd) || reportedCostUsd < 0)
    ) {
      throw new HubError("invalid_usage_record", "reportedCostUsd must be non-negative");
    }
    const id = input.id ?? newId("usg_");
    const createdAt = input.createdAt ?? this.now();
    this.sql.exec(
      `INSERT INTO usage_records
         (id, day_utc, bot_id, run_id, connection_kind, model_id,
          input_tokens, output_tokens, cached_tokens, estimated_cost_usd,
          reported_cost_usd, origin, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.dayUtc,
      input.botId,
      input.runId ?? null,
      input.connectionKind,
      input.modelId,
      inputTokens,
      outputTokens,
      cachedTokens,
      estimatedCostUsd,
      reportedCostUsd,
      input.origin ?? "chat",
      createdAt,
    );
    return this.getUsageRecord(id)!;
  }

  getUsageRecord(id: string): UsageRecord | null {
    const row = this.sql
      .exec<UsageRow>("SELECT * FROM usage_records WHERE id = ?", id)
      .toArray()[0];
    return row ? rowToUsage(row) : null;
  }

  listUsage(
    filter: {
      dayUtc?: string;
      botId?: string;
      origin?: Origin;
      from?: number;
      to?: number;
    } = {},
  ): UsageRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number | null> = [];
    if (filter.dayUtc !== undefined) {
      conditions.push("day_utc = ?");
      params.push(filter.dayUtc);
    }
    if (filter.botId !== undefined) {
      conditions.push("bot_id = ?");
      params.push(filter.botId);
    }
    if (filter.origin !== undefined) {
      conditions.push("origin = ?");
      params.push(filter.origin);
    }
    if (filter.from !== undefined) {
      conditions.push("created_at >= ?");
      params.push(filter.from);
    }
    if (filter.to !== undefined) {
      conditions.push("created_at < ?");
      params.push(filter.to);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.sql
      .exec<UsageRow>(
        `SELECT * FROM usage_records ${where}
         ORDER BY created_at DESC, rowid DESC`,
        ...params,
      )
      .toArray()
      .map(rowToUsage);
  }

  sumUsage(filter: { dayUtc?: string; botId?: string } = {}): UsageSummary {
    const conditions: string[] = [];
    const params: Array<string | number | null> = [];
    if (filter.dayUtc !== undefined) {
      conditions.push("day_utc = ?");
      params.push(filter.dayUtc);
    }
    if (filter.botId !== undefined) {
      conditions.push("bot_id = ?");
      params.push(filter.botId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const row = this.sql
      .exec<{
        input_tokens: number | null;
        output_tokens: number | null;
        cached_tokens: number | null;
        estimated_cost_usd: number | null;
        record_count: number;
      }>(
        `SELECT
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           SUM(cached_tokens) AS cached_tokens,
           SUM(estimated_cost_usd) AS estimated_cost_usd,
           COUNT(*) AS record_count
         FROM usage_records ${where}`,
        ...params,
      )
      .toArray()[0];
    return {
      inputTokens: row?.input_tokens ?? 0,
      outputTokens: row?.output_tokens ?? 0,
      cachedTokens: row?.cached_tokens ?? 0,
      estimatedCostUsd: row?.estimated_cost_usd ?? 0,
      recordCount: row?.record_count ?? 0,
    };
  }

  createUsageNotice(input: {
    id?: string;
    dayLocal: string;
    timezone: string;
    level: "80" | "100";
    threshold: number;
    kind: "tokens" | "money";
    usedAmount: number;
    limitAmount: number;
    createdAt?: number;
  }): UsageNoticeRecord {
    this.sql.exec(
      `INSERT OR IGNORE INTO usage_notices
         (id, day_local, timezone, level, threshold, kind, used_amount,
          limit_amount, created_at, acknowledged_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      input.id ?? newId("usn_"),
      input.dayLocal,
      input.timezone,
      input.level,
      input.threshold,
      input.kind,
      input.usedAmount,
      input.limitAmount,
      input.createdAt ?? this.now(),
    );
    return this.sql
      .exec<UsageNoticeRow>(
        "SELECT * FROM usage_notices WHERE day_local = ? AND level = ?",
        input.dayLocal,
        input.level,
      )
      .toArray()
      .map(rowToUsageNotice)[0]!;
  }

  listUsageNotices(
    filter: { dayLocal?: string; unacknowledged?: boolean } = {},
  ): UsageNoticeRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.dayLocal !== undefined) {
      conditions.push("day_local = ?");
      params.push(filter.dayLocal);
    }
    if (filter.unacknowledged) {
      conditions.push("acknowledged_at IS NULL");
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.sql
      .exec<UsageNoticeRow>(
        `SELECT * FROM usage_notices ${where}
         ORDER BY created_at ASC, rowid ASC`,
        ...params,
      )
      .toArray()
      .map(rowToUsageNotice);
  }

  acknowledgeUsageNotices(ids: readonly string[]): number {
    const wanted = new Set(ids);
    const unacknowledged = this.listUsageNotices({ unacknowledged: true }).filter((notice) =>
      wanted.has(notice.id),
    );
    const at = this.now();
    for (const notice of unacknowledged) {
      this.sql.exec(
        "UPDATE usage_notices SET acknowledged_at = ? WHERE id = ? AND acknowledged_at IS NULL",
        at,
        notice.id,
      );
    }
    return unacknowledged.length;
  }

  // Paged reads used by the owner export so a large account streams in batches.
  listBotsPage(afterId: string | null, limit: number): BotRecord[] {
    const rows = afterId
      ? this.sql
          .exec<BotRow>("SELECT * FROM bots WHERE id > ? ORDER BY id ASC LIMIT ?", afterId, limit)
          .toArray()
      : this.sql.exec<BotRow>("SELECT * FROM bots ORDER BY id ASC LIMIT ?", limit).toArray();
    return rows.map(rowToBot);
  }

  listSessionsPage(afterId: string | null, limit: number): SessionRecord[] {
    const rows = afterId
      ? this.sql
          .exec<SessionRow>(
            "SELECT * FROM sessions WHERE id > ? ORDER BY id ASC LIMIT ?",
            afterId,
            limit,
          )
          .toArray()
      : this.sql.exec<SessionRow>("SELECT * FROM sessions ORDER BY id ASC LIMIT ?", limit).toArray();
    return rows.map(rowToSession);
  }

  listMemoriesPage(afterId: string | null, limit: number): MemoryRecord[] {
    const where = "deleted_at IS NULL";
    const rows = afterId
      ? this.sql
          .exec<MemoryRow>(
            `SELECT * FROM memories WHERE ${where} AND id > ? ORDER BY id ASC LIMIT ?`,
            afterId,
            limit,
          )
          .toArray()
      : this.sql
          .exec<MemoryRow>(
            `SELECT * FROM memories WHERE ${where} ORDER BY id ASC LIMIT ?`,
            limit,
          )
          .toArray();
    return rows.map(rowToMemory);
  }

  listRoutinesPage(afterId: string | null, limit: number): RoutineRecord[] {
    const rows = afterId
      ? this.sql
          .exec<RoutineRow>(
            "SELECT * FROM routines WHERE id > ? ORDER BY id ASC LIMIT ?",
            afterId,
            limit,
          )
          .toArray()
      : this.sql
          .exec<RoutineRow>("SELECT * FROM routines ORDER BY id ASC LIMIT ?", limit)
          .toArray();
    return rows.map(rowToRoutine);
  }

  listMachineNotesPage(afterId: string | null, limit: number): MachineNoteRecord[] {
    const rows = afterId
      ? this.sql
          .exec<MachineNoteRow>(
            "SELECT * FROM machine_notes WHERE id > ? ORDER BY id ASC LIMIT ?",
            afterId,
            limit,
          )
          .toArray()
      : this.sql
          .exec<MachineNoteRow>("SELECT * FROM machine_notes ORDER BY id ASC LIMIT ?", limit)
          .toArray();
    return rows.map(rowToMachineNote);
  }

  // -------------------------------------------------------------------------
  // Hub settings (daily soft budget, bootstrap state, ...)
  // -------------------------------------------------------------------------

  private assertSettingKeyAllowed(key: string): void {
    if (isReservedSettingKey(key)) {
      throw new HubError("setting_reserved", `setting ${key} is reserved for internal use`);
    }
  }

  getSetting(key: string): unknown | null {
    this.assertSettingKeyAllowed(key);
    const row = this.sql
      .exec<{ value_json: string }>("SELECT value_json FROM hub_settings WHERE key = ?", key)
      .toArray()[0];
    if (!row) {
      return null;
    }
    try {
      return JSON.parse(row.value_json);
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown): void {
    if (!key) {
      throw new HubError("invalid_setting", "setting key must be non-empty");
    }
    this.assertSettingKeyAllowed(key);
    const valueJson = JSON.stringify(value);
    if (valueJson === undefined) {
      throw new HubError("invalid_setting", "setting value must be JSON-serializable");
    }
    this.sql.exec(
      `INSERT INTO hub_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
      key,
      valueJson,
      this.now(),
    );
  }

  deleteSetting(key: string): boolean {
    this.assertSettingKeyAllowed(key);
    const existing = this.sql
      .exec<{ key: string }>("SELECT key FROM hub_settings WHERE key = ?", key)
      .toArray();
    if (existing.length === 0) {
      return false;
    }
    this.sql.exec("DELETE FROM hub_settings WHERE key = ?", key);
    return true;
  }

  /**
   * Convenience helper mirroring deriveMachineCapabilities for callers that
   * already hold a tool list (used by system-prompt + Computers UI paths).
   */
  static deriveCapabilities(tools: readonly ToolDescriptor[]): MachineCapabilities {
    return deriveMachineCapabilities(tools);
  }
}
