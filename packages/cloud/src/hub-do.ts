import { DurableObject } from "cloudflare:workers";
import {
  type ApiArchiveRetentionSettings,
  type ApiSoulHistory,
  MACHINE_ONLINE_WINDOW_MS,
  isNodeToHubFrame,
  parseFrameJson,
  serializeFrame,
  type AgentUsageEntry,
  type AgentUsageId,
  type ApiMachineAgentUsage,
  type ApiRunningWork,
  type CallFrame,
  type CallEventFrame,
  type CallControlAction,
  type CallControlFrame,
  type CancelFrame,
  type ChallengeFrame,
  type ApiMachineUpdate,
  type FileCancelFrame,
  type FileFetchFrame,
  type FileRange,
  type Frame,
  type HubFeaturesFrame,
  type UpdateFrame,
  type MachineCallInput,
  NODE_CAP_AGENT_USAGE,
  NODE_CAP_AGENT_ACP,
  NODE_CAP_FILE_RELAY,
  NODE_CAP_KEEP_CALLS,
  NODE_CAP_BOT_AVATAR,
  NODE_CAP_MACHINE_REPORT,
  NODE_CAPS_HEADER,
  type MachineCallResult,
  type MachineCancelResult,
  type MachineDispatchResult,
  type MachineJsonRpcResponse,
  type MachineState,
  type MachineSystemStats,
  type Platform,
  type PongFrame,
  type ResultFrame,
  type RevokedFrame,
  type ToolDescriptor,
  type ApiStepRule,
  type ApprovalWindowChoice,
  type StepKind,
} from "@tinybots/protocol";
import {
  createdByMkdir,
  readMkdir,
  type MkdirRequest,
  inspectCommandForRecursiveDelete,
} from "./ask-first/command-net";
import { normalizeLabel } from "./ask-first/labels";
import {
  extractObserveResult,
  formatStepRefusalMessage,
  inspectScreenCall,
  isChangingScreenTool,
  isLookTool,
  mergeScreenLook,
  parseScreenLook,
  type MatchedScreenElement,
  type ParsedScreenLook,
  refusalKeyForStep,
} from "./ask-first/screen-net";
import { countToolSets, type MachineCapabilities, type RpcStoredToolSet } from "./hub/capabilities";
import { generateChallengeNonce, verifyEd25519Challenge } from "./machines/crypto";
import {
  baseMachineName,
  machineNameWithSuffix,
  type PairingRedeemInput,
  type PairingRedeemResult,
} from "./machines/pairing";
import { DEFAULT_UPDATE_FEED_URL, ReleaseFeed, type FeedFetcher } from "./machines/release-feed";
import { RemoteUpdateStore, isActiveUpdatePhase } from "./machines/remote-update";
import {
  RunTokenError,
  RunTokenService,
  type IssueRunTokenInput,
  type VerifiedRunToken,
  type VerifyRunTokenRequirements,
} from "./hub/rpc-auth";
import {
  ScreenLeaseStore,
  type AcquireScreenLeaseResult,
  type ScreenLeaseRun,
  type ScreenWaitStatus,
  type ScreenWakeupRecord,
} from "./hub/screen-lease";
import {
  DueIntentStore,
  type DueIntentClaim,
  type DueIntentInput,
  type DueIntentKind,
} from "./hub/due-intents";
import { initializeSchema, type InitializeSchemaResult } from "./hub/schema";
import { RoutineScheduler } from "./routines/scheduler";
import {
  ChatGptDeviceLoginService,
  type ChatGptDeviceStatusResult,
} from "./models/chatgpt-device";
import type {
  ApiAppEvent,
  ApiAppStreamCaughtUp,
  ApiBotRunStates,
  ApiChatGptDeviceLogin,
  ApiEvent,
  ApiRunStatesSnapshot,
  ApiWatchEventsResult,
  ApiInboxPage,
  ApiInboxUnknown,
  ApiLearnedPage,
  ApiMachine,
  ApiResolveTaskResult,
  ApiResolveUnknownResult,
  ApiTaskDecision,
  ApiScreenLeaseHolder,
  ApiUnknownDecision,
} from "@tinybots/protocol";
import { toApiBot, toApiMachine } from "./api-shapes";
import type { StartFileFetchResult } from "./file-relay";
import {
  callOutcomeOf,
  type DeckResult,
  DeckStore,
  parseTaskId,
  type SoulChange,
  type UnknownResultInput,
  unknownResultId,
} from "./deck/store";
import { PushService } from "./push/service";
import { ConnectorService } from "./connectors/service";
import { ConnectorStore } from "./connectors/store";
import type {
  ApiPasskeyNotice,
  ApiPasskeyStep,
  ApiSecretFulfilRequest,
  ApiSecretList,
  ApiSecretRequest,
  Origin,
} from "@tinybots/protocol";
import {
  accessChangeDigest,
  connectorBotEnableSpec,
  connectorCreateChangeSpec,
  connectorSignInSpec,
  connectorReadToolsSpec,
  connectorToolPolicySpec,
  evaluateConnectorUpdate,
  normalizeConnectorToken,
  normalizeTrimmedField,
  outlawModeSpec,
  pairingCodeSpec,
  type ConnectorCreateInput,
  ownerActionSpec,
  type ConnectorUpdatePatch,
  type OwnerActionKind,
} from "./approvals/access-change";
import { PasskeyProofService, type RequestOptions } from "./approvals/proofs";
import type { WebAuthnConfig } from "./auth/webauthn";
import {
  SecretService,
  type CreateSecretRequestResult,
  type SecretRequestInput,
  type SecretWriteResult,
} from "./secrets/service";
import { SecretStore } from "./secrets/store";
import {
  HubError,
  HubStore,
  MEMORY_RETENTION_MS,
  type ActionRecord,
  type ApprovalRecord,
  type ApprovalStatus,
  type BotRecord,
  type DeviceInviteRecord,
  type DeviceRecord,
  type PasskeyRecord,
  type PasskeyChangeResult,
  type WebAuthnChallengePurpose,
  type WebAuthnChallengeRecord,
  type MachineForBot,
  type MachineNoteRecord,
  type MachineRecord,
  type MemoryKind,
  type MemoryRecord,
  type MemoryScope,
  type MemoryToolWriteResult,
  type ModelConnectionRecord,
  type PairingCodeRecord,
  type RoutineRecord,
  type SessionRecord,
  type UsageMarkRecord,
  type UsageMarkState,
  type UsageRecord,
  type UsageReservationRecord,
  type UsageSummary,
  type VerifiedAccessProof,
  type DreamBase,
  type DreamCommit,
  type MemoryBatchRecord,
} from "./hub/store";
import { DREAM_INTENT_KIND, countRefusal, type DreamSoulEdit } from "./memory/dream";
import type { Env } from "./env";
import { isValidTimeZone } from "./routines/schedule";
import {
  USAGE_SETTINGS_KEY,
  buildUsageSummary,
  computeUsageTotals,
  dailyLimitStatus,
  defaultUsageSettings,
  evaluateDailyLimitWithReservations,
  evaluateDailyLimit,
  localDayKey,
  mergeUsageSettings,
  normalizeUsageSettings,
  summaryDayRange,
  type DailyUsageCheck,
  type StoredUsageSettings,
} from "./usage";
import type {
  ApiPushConfig,
  ApiPushSubscription,
  ApiPushTestResult,
  ApiUsageSettingsPatch,
  ApiUsageSummary,
} from "@tinybots/protocol";

export const DEFAULT_HUB_ID = "hub_main";
export const AUTO_PING_REQUEST = '{"t":"ping"}';
export const AUTO_PONG_RESPONSE = '{"t":"pong"}';

const DEADLINE_GRACE_MS = 10_000;
const ARCHIVE_SWEEP_LAST_KEY = "hub_archive_sweep_last_at";
const ARCHIVE_DAY_MS = 24 * 60 * 60 * 1000;
const ARCHIVE_SWEEP_INTERVAL_MS = ARCHIVE_DAY_MS;
const ALARM_FAILURES_KEY = "hub_alarm_failures";
/** Shorter than the lease, so a slow bot is retried by plan and not taken over. */
const DUE_INTENT_TIMEOUT_MS = 20_000;
/** Longer than a bot waits for its own runs to stop. */
const BOT_ERASE_TIMEOUT_MS = 20_000;
const ALARM_RETRY_BASE_MS = 30_000;
const ALARM_RETRY_MAX_MS = 60 * 60_000;
const MACHINE_CALL_FALLBACK_DEADLINE_MS = 60_000;
const MAX_MACHINE_RESULT_BYTES = 256 * 1024;
const MACHINE_CALL_RETENTION_MS = 24 * 60 * 60 * 1000;
const RUN_NOTIFICATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const NODE_HANDSHAKE_TIMEOUT_MS = 15_000;
export const MAX_UNAUTHENTICATED_NODE_SOCKETS = 8;
const DEFAULT_ADMISSION_TOKEN_ESTIMATE = 1_000;
const DEFAULT_ADMISSION_COST_ESTIMATE_USD = 0.01;

type WsStage =
  | "awaiting_hello"
  | "awaiting_auth"
  | "authenticated"
  | "superseded"
  | "expired"
  | "closed"
  | "unauthenticated_closed";

interface NodeWsAttachment {
  stage: WsStage;
  connectionId: string;
  connectedAt: number;
  lastHeartbeatAt: number;
  machineId?: string;
  hubId?: string;
  nonce?: string;
  platform?: Platform;
  nodeVersion?: string;
  /** The node accepts `bot_avatar` on `call`. */
  botAvatar?: boolean;
  /** Tools of the last report that the Hub left out. */
  droppedTools?: number;
  /** The node advertises `agent-usage` and accepts `hub_features.agent_usage`. */
  agentUsage?: boolean;
  /** The node advertises `file-relay` and accepts `hub_features.file_relay`. */
  fileRelay?: boolean;
  /** The node advertises `agent-acp` and accepts `hub_features.agent_acp` + `call_control`. */
  agentAcp?: boolean;
  /** The node advertises `machine-report` and accepts `hub_features.machine_report`. */
  machineReport?: boolean;
  /** True once this socket sent its first `status` frame (survives hibernation). */
  seenFileRelayStatus?: boolean;
}

/**
 * How long a call waits for its computer to reconnect. Only a node that
 * advertises `keep-calls` keeps running, and its connection id says so, because
 * a Hub restart loses the socket but keeps `machine_calls.connection_id`.
 * While a call waits, that column holds `waiting:<give up at>` instead.
 */
const MACHINE_CALL_RECONNECT_MS = 5 * 60_000;
const KEEPS_CALLS_PREFIX = "keep:";
const WAITING_PREFIX = "waiting:";

function waitingUntil(connectionId: string): number | null {
  return connectionId.startsWith(WAITING_PREFIX)
    ? Number(connectionId.slice(WAITING_PREFIX.length))
    : null;
}

/** Outcome of acquiring a screen lease, including machine/access checks. */
export type HubAcquireScreenLeaseResult =
  | AcquireScreenLeaseResult
  | {
      status: "unavailable";
      code:
        | "machine_not_found"
        | "machine_revoked"
        | "machine_access_denied"
        | "machine_offline"
        | "machine_paused";
      error: string;
      lastSeen?: number | null;
    };

interface AppWsAttachment {
  kind: "app";
  deviceId: string;
  connectionId: string;
  /** True once the connection's initial snapshot + catch-up was sent. */
  synced: boolean;
  /**
   * v2: bot ids currently in the explicit unavailable-but-retryable state.
   * Persisted across DO hibernation so wake can re-enter unavailable/pending
   * state and probe only those bots without closing the healthy app socket.
   */
  unavailableBotIds?: string[];
  /**
   * Legacy pre-N371-7 marker retained only for reading old attachments created
   * before `unavailableBotIds` existed.
   */
  hasUnavailableBots?: boolean;
}

interface AppSocketState {
  ws: WebSocket;
  connectionId: string;
  syncStarted: boolean;
  closed: boolean;
  /** Last event sequence sent per bot. Missing entries default to 0 (v1). */
  cursors: Map<string, number>;
  /** True when the client explicitly synced with protocol v2. */
  v2: boolean;
  /** Bots whose initial catch-up is still in flight; live events buffer. */
  pendingBots: Set<string>;
  pending: Map<string, Map<number, ApiEvent>>;
  /**
   * v2 only: highest event seq evicted from `pending` due to per-bot buffer
   * overflow while `pendingBots` holds the bot. Cleared once catch-up reaches
   * `latestSeq >= droppedSeq` or falls back to an authoritative reset.
   * Same in-memory lifetime as `pending` (unsynced sockets are closed on DO
   * wake via `closeUnsyncedAppSockets`).
   */
  pendingDroppedSeq: Map<string, number>;
  /**
   * v2 only: bots whose fast catch-up retries exhausted while the Bot DO was
   * unavailable. Kept in `pendingBots` with no pinned cursor (never blindly
   * advanced) and probed on bounded long backoff, on a subsequent client
   * `sync`, or when a live event arrives after backoff timers stop.
   */
  unavailableBots: Set<string>;
  catchUps: Set<string>;
  /** Scheduled retries/recovery probes for failed catch-ups, one per bot. */
  retryTimers: Map<string, ReturnType<typeof setTimeout>>;
  retryAttempts: Map<string, number>;
  /** Post-exhaustion long-backoff recovery probe count per bot (v2). */
  recoveryAttempts: Map<string, number>;
  /**
   * v2: timestamp of the last live-event-triggered recovery probe per bot, used
   * to debounce bursts from a still-unavailable Bot DO.
   */
  lastLiveRecoveryProbeAt: Map<string, number>;
  /**
   * State rebuilt after Hub hibernation. The bot outbox is ordered and
   * gapless, so events are relayed directly and the client filters repeats.
   */
  adopted: boolean;
}

const APP_CATCHUP_TIMEOUT_MS = 2_000;
const APP_CATCHUP_CONCURRENCY = 8;
const APP_PENDING_PER_BOT_LIMIT = 1_000;
/** v2: automatic fast retries for one bot's failed/timed-out catch-up. */
const APP_CATCHUP_MAX_RETRIES = 3;
/** v2: extra bounded catch-up passes to recover from pending-buffer overflow. */
const APP_CATCHUP_MAX_OVERFLOW_PASSES = 3;
/**
 * v2: bounded long-backoff recovery probes after fast retries exhaust while a
 * Bot DO is unavailable, so recovery emits an authoritative reset once the Bot
 * DO returns without tight-looping or blindly advancing Hub cursors.
 */
const APP_CATCHUP_RECOVERY_BASE_MS = 5_000;
const APP_CATCHUP_RECOVERY_MAX_MS = 60_000;
const APP_CATCHUP_RECOVERY_MAX_ATTEMPTS = 5;
/** v2: minimum interval between live-event-triggered recovery probes per bot. */
const APP_CATCHUP_LIVE_RECOVERY_DEBOUNCE_MS = 1_500;

interface PendingCall {
  callId: string;
  machineId: string;
  botId: string;
  connectionId: string;
  async: boolean;
  resolve: (result: MachineCallResult) => void;
  deadlineAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  screenReadonly?: boolean;
  runId?: string;
  mkdir?: MkdirRequest;
  lookArgs?: Record<string, unknown>;
}

interface AuthenticatedSocket {
  ws: WebSocket;
  att: NodeWsAttachment;
  heardAt: number;
}

/** RPC-safe machine view; tool descriptors travel as JSON text. */
export interface RpcMachineInfo {
  id: string;
  name: string;
  state: MachineState;
  pairingId: string | null;
  platform: Platform;
  bots: string[] | null;
  toolsHash: string | null;
  toolsJson: string;
  /** Reported tools the Hub left out. Known only while connected. */
  droppedTools?: number;
  paused: boolean;
  nodeVersion: string | null;
  online: boolean;
  lastSeen: number | null;
  screenLease: ApiScreenLeaseHolder | null;
  createdAt: number;
  updatedAt: number;
  update: ApiMachineUpdate;
  agentUsage?: ApiMachineAgentUsage[];
  agents?: AgentUsageId[];
  systemStats?: MachineSystemStats;
}

export type RequestMachineUpdateResult =
  | { ok: true }
  | { ok: false; status: number; code: string; error: string };

/** An expected failure travels as a value, so its code survives RPC. */
export type HubOutcome<T> =
  | { ok: true; result: T }
  | { ok: false; code: string; error: string };

export type BotAndSessionResult =
  | { ok: true; bot: BotRecord; session: SessionRecord }
  | { ok: false; code: "bot_not_found" | "session_not_found"; error: string };

export interface SessionPending {
  approvals: ApprovalRecord[];
  secretRequests: ApiSecretRequest[];
  partial: boolean;
}

/** Proof context required by every Hub RPC method that can widen access. */
export interface AccessProofInput {
  deviceId: string;
  proof?: unknown;
  site: WebAuthnConfig | null;
}

export type AccessChangeOptionsResult =
  | { mode: "free" }
  | { mode: "passkey"; options: RequestOptions }
  | { mode: "delegation"; challenge: string; changeDigest: string };

/** The run id of a Dream's soul change. The same for a second try, so it is made once. */
const dreamSoulRun = (botId: string, fromMessage: string): string =>
  `dream:${botId}:${fromMessage}`;

/**
 * Singleton Hub Durable Object (v7 §3, addendum 2026-12-16).
 *
 * Owns SQLite primary data, the machine registry, the content-addressed
 * reported tool-list cache, scoped per-run RPC credentials, machine notes,
 * shared usage marks, and the typed repository consumed by internal RPC
 * callers (Worker routes, Bot DO, routines/MCP, and the WSS broker).
 */
export class HubDO extends DurableObject<Env> {
  private readonly store: HubStore;
  private readonly proofs: PasskeyProofService;
  private readonly routines: RoutineScheduler;
  private readonly chatGptDevice: ChatGptDeviceLoginService;
  private readonly connectorStore: ConnectorStore;
  private readonly connectors: ConnectorService;
  private readonly secretRequests: SecretStore;
  private readonly secrets: SecretService;
  private readonly deck: DeckStore;
  private readonly push: PushService;
  private readonly runTokens: RunTokenService;
  private readonly updates: RemoteUpdateStore;
  private readonly releases: ReleaseFeed;
  private readonly screenLeases: ScreenLeaseStore;
  private readonly dueIntents: DueIntentStore;
  private screenWakeupFlush: Promise<void> | null = null;
  private alarmRefresh: Promise<void> = Promise.resolve();
  private testNowOverride: number | null = null;
  private failNextApprovalReads = 0;
  private appRetryBaseMs = 200;
  private appRecoveryBaseMs = APP_CATCHUP_RECOVERY_BASE_MS;
  private appLiveRecoveryDebounceMs: number | null = null;
  private appWatchRpcDelayMs = 0;
  private machineDeadlineGraceMs = DEADLINE_GRACE_MS;
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly activeFileFetches = new Map<
    string,
    { machineId: string; fileId: string; connectionId: string; createdAt: number }
  >();
  private readonly appStates = new Map<string, AppSocketState>();
  private schemaInfo: InitializeSchemaResult = {
    version: 0,
    fts5: false,
    appliedVersions: [],
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const transactionSync = <T>(fn: () => T): T => ctx.storage.transactionSync(fn);
    this.store = new HubStore(ctx.storage.sql, {
      transactionSync,
      now: () => this.now(),
    });
    this.proofs = new PasskeyProofService(this.store, () => this.now());
    const connectorStore = new ConnectorStore(ctx.storage.sql, { transactionSync });
    this.connectorStore = connectorStore;
    this.connectors = new ConnectorService(connectorStore, env, {
      getApproval: (id) => this.store.getApproval(id),
      claimApprovalUse: (id) => this.store.claimApprovalUse(id),
      claimAccessProof: (proof, expectedChangeDigest, at) =>
        this.store.claimAccessProof(proof, expectedChangeDigest, at),
      transactionSync,
    });
    this.secretRequests = new SecretStore(ctx.storage.sql, () => this.now());
    this.secrets = new SecretService({
      requests: this.secretRequests,
      hub: this.store,
      connectors: this.connectors,
      connectorStore,
      env,
      now: () => this.now(),
      transactionSync,
    });
    this.deck = new DeckStore(
      ctx.storage.sql,
      this.store,
      () => this.now(),
      transactionSync,
      (id) => this.secrets.getRequest(id),
    );
    this.push = new PushService({
      store: this.store,
      env,
      now: () => this.now(),
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
    this.routines = new RoutineScheduler({
      store: this.store,
      env,
      now: () => this.now(),
      notifyOutcome: (input) => {
        this.push.scheduleRunOutcome(input);
        this.pruneMachineCalls();
        void this.refreshAlarm().catch(() => undefined);
      },
    });
    this.chatGptDevice = new ChatGptDeviceLoginService({
      store: this.store,
      env,
      now: () => this.now(),
    });
    this.runTokens = new RunTokenService({ sql: ctx.storage.sql });
    this.dueIntents = new DueIntentStore(ctx.storage.sql, transactionSync, (parked) => {
      console.log({
        event: "due_intent_parked",
        kind: parked.kind,
        botId: parked.botId,
        attempts: parked.attempts,
      });
      this.broadcastInbox(parked.botId);
    });
    this.screenLeases = new ScreenLeaseStore(ctx.storage.sql, {
      transactionSync,
      now: () => this.now(),
    });
    this.updates = new RemoteUpdateStore(ctx.storage.sql, () => this.now());
    this.releases = new ReleaseFeed(
      ctx.storage,
      () => {
        const configured = env.UPDATE_FEED_URL?.trim();
        if (configured === "off") return null;
        return configured || DEFAULT_UPDATE_FEED_URL;
      },
      () => this.now(),
      (task) => ctx.waitUntil(task),
    );
    ctx.blockConcurrencyWhile(async () => {
      const oldSoulApprovals = this.pendingSoulApprovals();
      this.schemaInfo = initializeSchema(ctx.storage.sql, { transactionSync });
      await this.releases.load();
      this.store.purgeDeletedMemories(this.now() - MEMORY_RETENTION_MS);
      this.store.purgeRoutineHistory(this.now() - MEMORY_RETENTION_MS);
      this.pruneMachineCalls();
      this.restorePendingCalls();
      this.processScreenLeaseExpiries();
      this.push.resumePending();
      this.announcePasskeyEvents();
      await this.refreshAlarm();
      this.scheduleScreenWakeups();
      if (oldSoulApprovals.length > 0) ctx.waitUntil(this.announceClosedApprovals(oldSoulApprovals));
      // Not awaited: a Bot object asks the Hub something as it starts.
      ctx.waitUntil(this.eraseDeletedBots());
      // Restore unavailable-bot tracking on synced sockets adopted across DO
      // hibernation and trigger recovery probes directly without dropping healthy bots.
      this.restoreUnavailableAppBots();
    });
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(AUTO_PING_REQUEST, AUTO_PONG_RESPONSE),
    );
    // Hibernation preserves accepted sockets and attachments, not sync state.
    // An unsynced socket has no catch-up snapshot to resume; force a reconnect.
    this.closeUnsyncedAppSockets();
  }

  /** Soul proposals the v23 migration is about to cancel; empty ever after. */
  private pendingSoulApprovals(): Array<{ id: string; botId: string }> {
    try {
      return this.ctx.storage.sql
        .exec<{ id: string; bot_id: string }>(
          "SELECT id, bot_id FROM approvals WHERE kind = 'soul' AND status = 'pending'",
        )
        .toArray()
        .map((row) => ({ id: row.id, botId: row.bot_id }));
    } catch {
      return []; // A new or very old database has no such column yet.
    }
  }

  /** Tells bots and open chats that those cards are closed. Reloading shows the same. */
  private async announceClosedApprovals(
    approvals: ReadonlyArray<{ id: string; botId: string }>,
  ): Promise<void> {
    for (const { id, botId } of approvals) {
      this.push.dropApproval(id);
      this.broadcastInbox(botId);
      const bot = this.env.BOT.get(this.env.BOT.idFromName(botId)) as unknown as {
        applyApprovalDecision(botId: string, approvalId: string): Promise<void>;
      };
      await bot.applyApprovalDecision(botId, id).catch(() => undefined);
    }
  }

  private get hubId(): string {
    return this.env.HUB_ID ?? DEFAULT_HUB_ID;
  }

  now(): number {
    return this.testNowOverride ?? Date.now();
  }

  setTestNow(now: number | null): void {
    this.testNowOverride = now;
  }

  async alarm(): Promise<void> {
    let failed = false;
    const step = async (name: string, work: () => unknown): Promise<void> => {
      try {
        await work();
      } catch {
        failed = true;
        console.error({ event: "hub_alarm_step_failed", step: name });
      }
    };

    await step("restore_calls", () => this.restorePendingCalls());
    await step("routines", () => this.routines.tick());
    await step("chatgpt_device", () => this.chatGptDevice.alarm());
    await step("handshakes", () => this.expireUnauthenticatedNodeSockets());
    await step("presence", () => this.expireStaleNodeSockets());
    await step("machine_updates", () => this.expireMachineUpdates());
    await step("screen_leases", () => this.processScreenLeaseExpiries());
    await step("machine_calls", () => this.pruneMachineCalls());
    await step("screen_wakeups", async () => {
      if (this.screenWakeupFlush) await this.screenWakeupFlush.catch(() => undefined);
      for (
        let batch = 0;
        batch < 100 && this.screenLeases.listDueWakeups(1).length > 0;
        batch += 1
      ) {
        await this.drainDueScreenWakeups();
      }
    });
    await step("due_intents", () => this.runDueIntents());
    await step("archive_cleanup", () => this.sweepExpiredArchivedSessions());
    const overdueAt = await this.recordAlarmOutcome(failed);
    await this.refreshAlarm(overdueAt);
    await step("screen_schedule", () => this.scheduleScreenWakeups());
  }

  /**
   * A bot says what it wants to be woken for. The list replaces its earlier rows
   * of the same kinds. An empty table never sets the alarm.
   */
  async syncDueIntents(input: {
    botId: string;
    kinds: DueIntentKind[];
    intents: DueIntentInput[];
  }): Promise<void> {
    // A deleted bot may still send one last list.
    if (!this.store.getBot(input.botId)) return;
    this.replaceDueIntents(input.botId, input.kinds, input.intents);
    await this.refreshAlarm();
  }

  /** A bot that moved on also takes its given-up tasks out of the Inbox. */
  private replaceDueIntents(
    botId: string,
    kinds: readonly DueIntentKind[],
    intents: readonly DueIntentInput[],
  ): void {
    const before = this.dueIntents.parkedCount(botId);
    this.dueIntents.replace(botId, kinds, intents, this.now());
    if (this.dueIntents.parkedCount(botId) !== before) this.broadcastInbox(botId);
  }

  /** The owner answers a task the Hub gave up on. "Try again" starts four new tries. */
  async resolveParkedTask(
    botId: string,
    id: string,
    decision: ApiTaskDecision,
  ): Promise<DeckResult<ApiResolveTaskResult>> {
    const task = parseTaskId(id);
    if (
      !task ||
      !this.dueIntents.resolveParked(botId, task.kind, task.subjectId, decision, this.now())
    ) {
      return { ok: false, code: "task_not_found", message: "That was already answered." };
    }
    this.broadcastInbox(botId);
    if (decision === "retry") await this.refreshAlarm();
    return { ok: true, value: { pending: this.deck.inboxCount(botId) } };
  }

  private async runDueIntents(): Promise<void> {
    await Promise.all(
      this.dueIntents.claimDue(this.now()).map(async (claim) => {
        try {
          await this.runDueIntent(claim);
          this.dueIntents.finish(claim);
        } catch {
          this.dueIntents.fail(claim, this.now());
          console.error({ event: "due_intent_failed", kind: claim.kind, attempts: claim.attempts });
        }
      }),
    );
  }

  /** One bot that hangs must not hold the alarm that all others share. */
  private async runDueIntent(claim: DueIntentClaim): Promise<void> {
    const bot = this.env.BOT.get(this.env.BOT.idFromName(claim.botId)) as unknown as {
      runDueIntent(input: {
        botId: string;
        kind: DueIntentKind;
        subjectId: string;
        revision: string;
      }): Promise<void>;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bot.runDueIntent({
          botId: claim.botId,
          kind: claim.kind,
          subjectId: claim.subjectId,
          revision: claim.revision,
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("due intent timed out")), DUE_INTENT_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async recordAlarmOutcome(failed: boolean): Promise<number | null> {
    const previous = (await this.ctx.storage.get<number>(ALARM_FAILURES_KEY)) ?? 0;
    if (!failed) {
      if (previous > 0) await this.ctx.storage.delete(ALARM_FAILURES_KEY);
      return null;
    }
    const failures = Math.min(previous + 1, 20);
    await this.ctx.storage.put(ALARM_FAILURES_KEY, failures);
    return (
      this.now() + Math.min(ALARM_RETRY_MAX_MS, ALARM_RETRY_BASE_MS * 2 ** (failures - 1))
    );
  }

  setMachineDeadlineGraceForTests(ms: number | null): void {
    this.machineDeadlineGraceMs =
      typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : DEADLINE_GRACE_MS;
  }

  private isUnauthenticatedNodeSocket(att: NodeWsAttachment): boolean {
    return att.stage === "awaiting_hello" || att.stage === "awaiting_auth";
  }

  private openUnauthenticatedNodeSockets(): Array<{ ws: WebSocket; att: NodeWsAttachment }> {
    const sockets: Array<{ ws: WebSocket; att: NodeWsAttachment }> = [];
    for (const ws of this.ctx.getWebSockets("node")) {
      if (ws.readyState !== 1) continue;
      const att = this.getAttachment(ws);
      if (this.isUnauthenticatedNodeSocket(att)) sockets.push({ ws, att });
    }
    return sockets;
  }

  private nextUnauthenticatedDeadline(): number | null {
    let earliest: number | null = null;
    for (const { att } of this.openUnauthenticatedNodeSockets()) {
      const deadline = att.connectedAt + NODE_HANDSHAKE_TIMEOUT_MS;
      if (earliest === null || deadline < earliest) earliest = deadline;
    }
    return earliest;
  }

  private hasConnectedAppViewer(): boolean {
    for (const ws of this.ctx.getWebSockets("app")) {
      if (ws.readyState !== 1) continue;
      if (this.getAppAttachment(ws)) return true;
    }
    return false;
  }

  private machineHasActiveCall(machineId: string): boolean {
    const row = this.ctx.storage.sql
      .exec<{ one: number }>(
        "SELECT 1 AS one FROM machine_calls WHERE machine_id = ? AND status = 'dispatching' LIMIT 1",
        machineId,
      )
      .toArray()[0];
    return row !== undefined;
  }

  /**
   * Wake the Hub when an authenticated node socket leaves the presence
   * window, but only while something observes or depends on its presence:
   * a connected app viewer, an in-flight call, or a screen lease/waiter.
   * Healthy idle nodes need no alarm; stale or closed sockets still get one
   * cleanup pass. Presence reads themselves are computed from the clock.
   */
  private nextNodePresenceDeadline(): number | null {
    const now = Date.now();
    const hasViewer = this.hasConnectedAppViewer();
    let earliest: number | null = null;
    for (const ws of this.ctx.getWebSockets("node")) {
      const att = this.getAttachment(ws);
      if (att.stage !== "authenticated") continue;
      if (ws.readyState !== 1) {
        if (earliest === null || now < earliest) earliest = now;
        continue;
      }
      const heardAt = this.lastHeardAt(ws, att);
      const stale = now - heardAt >= MACHINE_ONLINE_WINDOW_MS;
      const needed =
        hasViewer ||
        (att.machineId !== undefined &&
          (this.machineHasActiveCall(att.machineId) ||
            this.screenLeases.hasPresenceDependency(att.machineId)));
      if (!stale && !needed) continue;
      const deadline = stale ? now : heardAt + MACHINE_ONLINE_WINDOW_MS;
      if (earliest === null || deadline < earliest) earliest = deadline;
    }
    return earliest;
  }

  private closeUnauthenticatedSocket(ws: WebSocket, att: NodeWsAttachment, reason: string): void {
    this.setAttachment(ws, { ...att, stage: "unauthenticated_closed" });
    try {
      ws.close(1008, reason);
    } catch {
      // Socket may already be closing.
    }
  }

  private expireUnauthenticatedNodeSockets(): void {
    const now = this.now();
    for (const ws of this.ctx.getWebSockets("node")) {
      if (ws.readyState !== 1) continue;
      const att = this.getAttachment(ws);
      if (!this.isUnauthenticatedNodeSocket(att)) continue;
      if (now - att.connectedAt >= NODE_HANDSHAKE_TIMEOUT_MS) {
        this.closeUnauthenticatedSocket(ws, att, "handshake_timeout");
      }
    }
  }

  /**
   * Drop authenticated sockets whose heartbeats stopped (sleep, lost network)
   * after the online window and tell connected browsers the computer is gone.
   * lastSeen is the last frame actually heard, not the expiry time.
   */
  private expireStaleNodeSockets(): void {
    const now = Date.now();
    const expired = new Map<string, number>();
    for (const ws of this.ctx.getWebSockets("node")) {
      const att = this.getAttachment(ws);
      if (att.stage !== "authenticated" || !att.machineId) continue;
      const notOpen = ws.readyState !== 1;
      const heardAt = notOpen
        ? Math.max(att.lastHeartbeatAt, att.connectedAt)
        : this.lastHeardAt(ws, att);
      if (!notOpen && now - heardAt < MACHINE_ONLINE_WINDOW_MS) continue;
      this.setAttachment(ws, { ...att, stage: "expired" });
      expired.set(att.machineId, Math.max(expired.get(att.machineId) ?? heardAt, heardAt));
      this.holdOrFailCallsForConnection(att.connectionId, "machine heartbeat lost");
      if (notOpen) continue;
      try {
        ws.close(1001, "heartbeat_timeout");
      } catch {
        // Socket may already be closing.
      }
    }
    for (const [machineId, heardAt] of expired) {
      let presence: { online: boolean; lastSeen: number | null } = {
        online: false,
        lastSeen: heardAt,
      };
      try {
        const record = this.store.getMachine(machineId);
        if (!record) continue;
        const lastSeen = record.lastSeen === null ? heardAt : Math.max(record.lastSeen, heardAt);
        this.store.updateMachineRuntime(machineId, { lastSeen });
        const updated = this.store.getMachine(machineId) ?? record;
        presence = this.getMachinePresence(updated, now);
      } catch {
        // Machine may have been removed while the socket was stale.
      }
      this.queueMachineStatus(machineId, presence);
      if (!presence.online) {
        const changed = this.screenLeases.markMachineOffline(machineId);
        this.broadcastScreenLeaseChanges(changed);
      }
    }
  }

  private machineCallFallbackDeadline(createdAt: number): number {
    return createdAt + MACHINE_CALL_FALLBACK_DEADLINE_MS + this.machineDeadlineGraceMs;
  }

  /**
   * Arms one Durable Object alarm for the earliest routine or unauthenticated
   * node handshake deadline. This lets the Hub hibernate between alarms and
   * avoids in-memory timers that would keep it awake.
   */
  private nextMachineCallDeadline(): number | null {
    const row = this.ctx.storage.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(MIN(
             COALESCE(deadline_at, created_at + ?),
             CASE WHEN connection_id LIKE '${WAITING_PREFIX}%'
               THEN CAST(substr(connection_id, ${WAITING_PREFIX.length + 1}) AS INTEGER)
               ELSE 9e15 END
           )) AS at
           FROM machine_calls WHERE status = 'dispatching'`,
        MACHINE_CALL_FALLBACK_DEADLINE_MS + this.machineDeadlineGraceMs,
      )
      .toArray()[0];
    return typeof row?.at === "number" ? row.at : null;
  }

  private nextCleanupDeadline(): number | null {
    const call = this.ctx.storage.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(updated_at) AS at FROM machine_calls WHERE status <> 'dispatching' AND result_json IS NULL",
      )
      .toArray()[0];
    const push = this.ctx.storage.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(created_at) AS at FROM push_run_notifications",
      )
      .toArray()[0];
    const candidates: number[] = [];
    if (typeof call?.at === "number") {
      candidates.push(call.at + MACHINE_CALL_RETENTION_MS + 1_000);
    }
    if (typeof push?.at === "number") {
      candidates.push(push.at + RUN_NOTIFICATION_RETENTION_MS + 1_000);
    }
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  private async nextArchiveSweepAt(): Promise<number | null> {
    const { retentionDays } = this.store.getArchiveRetention();
    if (retentionDays === null) return null;
    const earliest = this.store.earliestArchivedAt();
    if (earliest === null) return null;
    const earliestExpiry = earliest + retentionDays * ARCHIVE_DAY_MS;
    const last = await this.ctx.storage.get<number>(ARCHIVE_SWEEP_LAST_KEY);
    return last === undefined
      ? earliestExpiry
      : Math.max(last + ARCHIVE_SWEEP_INTERVAL_MS, earliestExpiry);
  }

  private async sweepExpiredArchivedSessions(): Promise<void> {
    const now = this.now();
    const last = await this.ctx.storage.get<number>(ARCHIVE_SWEEP_LAST_KEY);
    if (last !== undefined && now - last < ARCHIVE_SWEEP_INTERVAL_MS) return;
    const { retentionDays } = this.store.getArchiveRetention();
    if (retentionDays === null) return;
    await this.ctx.storage.put(ARCHIVE_SWEEP_LAST_KEY, now);
    const cutoff = now - retentionDays * ARCHIVE_DAY_MS;
    for (const session of this.store.listExpiredArchivedSessions(cutoff)) {
      try {
        const stub = this.env.BOT.get(this.env.BOT.idFromName(session.botId)) as unknown as {
          stopAndWait(botId: string, sessionId: string): Promise<boolean>;
          deleteSession(botId: string, sessionId: string): Promise<void>;
        };
        if (!(await stub.stopAndWait(session.botId, session.id))) continue;
        // The owner may have restored the chat or extended retention during the RPC.
        const currentDays = this.store.getArchiveRetention().retentionDays;
        if (currentDays === null) break;
        if (session.archivedAt === null || session.archivedAt > now - currentDays * ARCHIVE_DAY_MS) {
          continue;
        }
        if (this.store.getSession(session.id)?.archivedAt !== session.archivedAt) continue;
        await this.deleteSession(session.id);
        await stub.deleteSession(session.botId, session.id);
      } catch {
        console.error({ event: "archive_cleanup_failed", sessionId: session.id });
      }
    }
  }

  private async recomputeAlarm(overdueAt: number | null = null): Promise<void> {
    const routineAt = this.routines.nextAlarmAt();
    const chatGptAt = this.chatGptDevice.nextAlarmAt();
    const handshakeAt = this.nextUnauthenticatedDeadline();
    const presenceAt = this.nextNodePresenceDeadline();
    const machineAt = this.nextMachineCallDeadline();
    const cleanupAt = this.nextCleanupDeadline();
    const updateAt = this.updates.nextDeadline();
    const screenLeaseAt = this.screenLeases.nextAlarmAt();
    const candidates = [
      routineAt,
      chatGptAt,
      handshakeAt,
      presenceAt,
      machineAt,
      cleanupAt,
      updateAt,
      screenLeaseAt,
      this.dueIntents.nextDueAt(),
      await this.nextArchiveSweepAt(),
    ].filter((value): value is number => value !== null);
    const current = await this.ctx.storage.getAlarm();
    if (candidates.length === 0) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const now = this.now();
    const adjusted =
      overdueAt === null
        ? candidates
        : candidates.map((value) => (value <= now ? overdueAt : value));
    const next = Math.min(...adjusted);
    if (next !== current) await this.ctx.storage.setAlarm(next);
  }

  /**
   * Serialize alarm recomputation so concurrent refreshes cannot overwrite a
   * newer deadline with an older read (or a stale delete). Each call runs
   * after the previous one settles and re-reads current state.
   */
  private refreshAlarm(overdueAt: number | null = null): Promise<void> {
    const run = this.alarmRefresh
      .catch(() => undefined)
      .then(() => this.recomputeAlarm(overdueAt));
    this.alarmRefresh = run;
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ws/node") {
      if (request.method !== "GET") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const now = this.now();
      this.expireUnauthenticatedNodeSockets();
      const waiting = this.openUnauthenticatedNodeSockets().sort(
        (a, b) => a.att.connectedAt - b.att.connectedAt,
      );
      if (waiting.length >= MAX_UNAUTHENTICATED_NODE_SOCKETS) {
        // Keep the pool bounded by evicting the oldest unauthenticated sockets
        // instead of refusing new connections, so a flood cannot lock out a
        // paired computer trying to connect. Authenticated sockets are never
        // counted or evicted.
        const evictCount = waiting.length - MAX_UNAUTHENTICATED_NODE_SOCKETS + 1;
        for (const { ws, att } of waiting.slice(0, evictCount)) {
          this.closeUnauthenticatedSocket(ws, att, "unauthenticated_limit");
        }
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, ["node"]);
      const caps = request.headers.get(NODE_CAPS_HEADER)?.split(",").map((cap) => cap.trim()) ?? [];
      this.setAttachment(server, {
        stage: "awaiting_hello",
        ...(caps.includes(NODE_CAP_BOT_AVATAR) ? { botAvatar: true } : {}),
        ...(caps.includes(NODE_CAP_AGENT_USAGE) ? { agentUsage: true } : {}),
        ...(caps.includes(NODE_CAP_FILE_RELAY) ? { fileRelay: true } : {}),
        ...(caps.includes(NODE_CAP_AGENT_ACP) ? { agentAcp: true } : {}),
        ...(caps.includes(NODE_CAP_MACHINE_REPORT) ? { machineReport: true } : {}),
        connectionId: `${caps.includes(NODE_CAP_KEEP_CALLS) ? KEEPS_CALLS_PREFIX : ""}${crypto.randomUUID()}`,
        connectedAt: now,
        lastHeartbeatAt: now,
      });
      await this.refreshAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/api/events") {
      if (request.method !== "GET") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const deviceId = request.headers.get("x-tinybot-device-id")?.trim();
      if (!deviceId) {
        return new Response("Unauthorized", { status: 401 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, ["app"]);
      this.setAppAttachment(server, {
        kind: "app",
        deviceId,
        connectionId: crypto.randomUUID(),
        synced: false,
      });
      await this.refreshAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/healthz") {
      return Response.json({
        ok: true,
        object: "HubDO",
        schemaVersion: this.schemaInfo.version,
        fts5: this.schemaInfo.fts5,
        cachedToolSets: countToolSets(this.ctx.storage.sql),
      });
    }
    return new Response("Not Found", { status: 404 });
  }

  /**
   * Validates an incoming thin-envelope text frame from a desktop node.
   */
  async parseNodeMessage(raw: string): Promise<Frame> {
    return parseFrameJson(raw);
  }

  // -------------------------------------------------------------------------
  // Bots & sessions
  // -------------------------------------------------------------------------

  async createBot(input: Parameters<HubStore["createBot"]>[0]): Promise<BotRecord> {
    const created = this.store.createBot(input);
    this.broadcastAppEvent({ type: "bot.created", at: this.now(), bot: toApiBot(created) });
    if (this.hasSyncedAppSockets()) {
      // Enable forwarding on the existing app stream without holding up bot
      // creation. Any event emitted while the Bot DO wakes is persisted and
      // flushed from its outbox as soon as the watch is on.
      this.reconcileBotWatch(created.id);
    }
    return created;
  }

  async getBot(botId: string): Promise<BotRecord | null> {
    return this.store.getBot(botId);
  }

  async listBots(): Promise<BotRecord[]> {
    return this.store.listBots();
  }

  async updateBot(botId: string, patch: Parameters<HubStore["updateBot"]>[1]): Promise<BotRecord> {
    const before = this.store.getBot(botId)?.autoMemory;
    const bot = this.store.updateBot(botId, patch);
    if (bot.autoMemory !== before) {
      if (!bot.autoMemory) {
        this.replaceDueIntents(botId, [DREAM_INTENT_KIND], []);
        await this.refreshAlarm();
      }
      const stub = this.env.BOT.get(this.env.BOT.idFromName(botId)) as unknown as {
        autoMemoryChanged(botId: string): Promise<void>;
      };
      this.ctx.waitUntil(stub.autoMemoryChanged(botId).catch(() => undefined));
    }
    return bot;
  }

  async getBotOutlawMode(botId: string): Promise<boolean> {
    return this.store.getBotOutlawMode(botId);
  }

  /**
   * Owner-only Outlaw mode toggle. Turning it ON requires a passkey-verified
   * access-change proof bound to `outlawModeSpec(botId)`. Turning it OFF is
   * always allowed immediately without a passkey prompt.
   */
  async setBotOutlawMode(
    botId: string,
    enabled: boolean,
    auth?: AccessProofInput,
  ): Promise<HubOutcome<BotRecord>> {
    return this.outcome(async () => {
      const current = this.store.getBot(botId);
      if (!current) {
        throw new HubError("bot_not_found", `bot ${botId} does not exist`);
      }
      let proof: VerifiedAccessProof | null = null;
      let expectedDigest: string | undefined;
      if (enabled && !current.outlawMode) {
        if (!auth) {
          throw new HubError("approval_proof_required", "turning on Outlaw mode requires a passkey");
        }
        expectedDigest = await accessChangeDigest(outlawModeSpec(botId));
        proof = await this.proofs.verifyAccessChange({
          deviceId: auth.deviceId,
          changeDigest: expectedDigest,
          proof: auth.proof,
          site: auth.site,
        });
      }
      const updated = this.store.setBotOutlawMode(botId, enabled, proof, expectedDigest);
      this.broadcastAppEvent({ type: "bot.updated", at: this.now(), bot: toApiBot(updated) });
      return updated;
    });
  }

  async deleteBot(botId: string): Promise<boolean> {
    const deleted = this.store.deleteBot(botId);
    if (deleted) {
      this.broadcastScreenLeaseChanges(this.screenLeases.releaseForBot(botId));
      this.scheduleScreenWakeups();
      this.broadcastAppEvent({ type: "bot.deleted", at: this.now(), botId });
      await this.eraseBot(botId);
    }
    await this.refreshAlarm();
    return deleted;
  }

  /** A Bot object asks this when it starts, so a deleted bot never runs again. */
  async isBotDeleted(botId: string): Promise<boolean> {
    return this.store.isBotDeleted(botId);
  }

  /**
   * Has a deleted bot's own object erase everything it holds. Never throws and
   * sets no alarm: what fails stays listed, and the next Hub start tries again.
   */
  private async eraseBot(botId: string): Promise<void> {
    const bot = this.env.BOT.get(this.env.BOT.idFromName(botId)) as unknown as {
      eraseStorage(): Promise<void>;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bot.eraseStorage(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("erase timed out")), BOT_ERASE_TIMEOUT_MS);
        }),
      ]);
      this.store.markBotErased(botId);
    } catch {
      console.error({ event: "bot_erase_failed" });
    } finally {
      clearTimeout(timer);
    }
    // A run may have asked for a screen again before it was stopped.
    this.broadcastScreenLeaseChanges(this.screenLeases.releaseForBot(botId));
    this.scheduleScreenWakeups();
  }

  /** Bots deleted earlier, one at a time. Usually there are none. */
  private async eraseDeletedBots(): Promise<void> {
    for (const botId of this.store.listBotsToErase()) await this.eraseBot(botId);
  }

  async createSession(input: Parameters<HubStore["createSession"]>[0]): Promise<SessionRecord> {
    return this.store.createSession(input);
  }

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    return this.store.getSession(sessionId);
  }

  async getBotAndSession(
    botId: string,
    sessionId: string,
  ): Promise<BotAndSessionResult> {
    const bot = this.store.getBot(botId);
    if (!bot) {
      return { ok: false, code: "bot_not_found", error: `bot ${botId} does not exist` };
    }
    const session = this.store.getSession(sessionId);
    if (!session || session.botId !== botId) {
      return {
        ok: false,
        code: "session_not_found",
        error: `session ${sessionId} does not exist for this bot`,
      };
    }
    return { ok: true, bot, session };
  }

  async listSessions(botId: string, options?: { includeArchived?: boolean }): Promise<SessionRecord[]> {
    return this.store.listSessions(botId, options);
  }

  async listArchivedSessions(botId: string): Promise<SessionRecord[]> {
    return this.store.listArchivedSessions(botId);
  }

  private async emitRoutinesDeleted(
    botId: string,
    routines: readonly RoutineRecord[],
  ): Promise<void> {
    if (routines.length === 0) return;
    const stub = this.env.BOT.get(this.env.BOT.idFromName(botId)) as unknown as {
      recordRoutineEvent(input: Record<string, unknown>): Promise<void>;
    };
    for (const routine of routines) {
      try {
        await stub.recordRoutineEvent({
          type: "routine.changed",
          action: "deleted",
          routineId: routine.id,
          routine: null,
        });
      } catch {
        // Best-effort event emission; the store transaction already committed.
      }
    }
  }

  async listActiveBoundRoutinesForSession(sessionId: string): Promise<RoutineRecord[]> {
    return this.store.listActiveBoundRoutinesForSession(sessionId);
  }

  async archiveSession(
    sessionId: string,
    options?: { confirmDeleteScheduledTasks?: boolean; confirmedRoutineIds?: string[] },
  ): Promise<ReturnType<HubStore["archiveSession"]>> {
    const result = this.store.archiveSession(sessionId, options);
    await this.refreshAlarm();
    if (result.deletedRoutines.length > 0) {
      await this.emitRoutinesDeleted(result.session.botId, result.deletedRoutines);
    }
    return result;
  }

  async restoreSession(sessionId: string): Promise<SessionRecord> {
    const session = this.store.restoreSession(sessionId);
    await this.refreshAlarm();
    return session;
  }

  async getArchiveRetention(): Promise<ApiArchiveRetentionSettings> {
    return this.store.getArchiveRetention();
  }

  async saveArchiveRetention(input: unknown): Promise<ApiArchiveRetentionSettings> {
    const settings = this.store.saveArchiveRetention(input);
    await this.refreshAlarm();
    return settings;
  }

  async touchSession(sessionId: string, at?: number): Promise<SessionRecord> {
    return this.store.touchSession(sessionId, at);
  }

  async updateSessionTitle(sessionId: string, title: string): Promise<SessionRecord> {
    return this.store.updateSessionTitle(sessionId, title);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const botId = this.store.getSession(sessionId)?.botId;
    const { deleted, deletedRoutines } = this.store.deleteSessionWithCleanup(sessionId);
    if (botId) {
      this.broadcastInbox(botId);
      if (deletedRoutines.length > 0) {
        await this.emitRoutinesDeleted(botId, deletedRoutines);
      }
    }
    await this.refreshAlarm();
    return deleted;
  }

  // -------------------------------------------------------------------------
  // Deck: Inbox and Learned
  // -------------------------------------------------------------------------

  private broadcastInbox(botId: string): void {
    this.broadcastAppEvent({
      type: "inbox.changed",
      at: this.now(),
      botId,
      pending: this.deck.inboxCount(botId),
    });
  }

  async recordUnknownResult(input: UnknownResultInput): Promise<void> {
    if (!this.deck.recordUnknown(input)) return;
    // The computer may have answered between the timeout and this call.
    const outcome =
      input.target.kind === "computer" ? this.deck.callOutcome(input.runId, input.callId) : null;
    const id = unknownResultId(input.runId, input.callId);
    if (outcome === "error") this.deck.noteReportedError(id);
    if (outcome && outcome !== "error" && this.deck.settleUnknown(id, outcome)) {
      this.tellBot(input.botId, id, "applyUnknownResolution");
    } else this.broadcastInbox(input.botId);
  }

  /**
   * A real result settles the question, so the owner is not asked and nothing is
   * repeated. An error settles nothing; the owner only sees that it was reported.
   */
  private settleFromResult(botId: string, machineCallId: string): void {
    const id = this.deck.unsettledUnknownForCall(botId, machineCallId);
    const item = id ? this.deck.getUnknown(id) : null;
    if (!id || !item) return;
    const outcome = this.deck.callOutcome(item.runId, this.deck.unknownCallId(id) ?? "");
    if (item.status === "retry") {
      // Only the bot knows whether it was already told to try again.
      if (outcome === "ran") this.tellBot(botId, id, "cancelUndeliveredRetry");
      return;
    }
    if (outcome === "error") {
      this.deck.noteReportedError(id);
      this.broadcastInbox(botId);
      return;
    }
    if (!outcome || !this.deck.settleUnknown(id, outcome)) return;
    this.broadcastInbox(botId);
    this.tellBot(botId, id, "applyUnknownResolution");
  }

  /**
   * Asked by the bot before it delivers a "try again", while nothing else can.
   * Returns the call when the computer has reported that the step already ran.
   */
  async retryAlreadyRan(
    botId: string,
    id: string,
  ): Promise<{ item: ApiInboxUnknown; callId: string } | null> {
    const { known, changed } = this.deck.retryAlreadyRan(botId, id);
    if (changed) this.broadcastInbox(botId);
    return known ? this.getUnknownCall(id) : null;
  }

  private tellBot(
    botId: string,
    id: string,
    method: "applyUnknownResolution" | "cancelUndeliveredRetry",
  ): void {
    const bot = this.env.BOT.get(this.env.BOT.idFromName(botId)) as unknown as Record<
      typeof method,
      (botId: string, id: string) => Promise<unknown>
    >;
    this.ctx.waitUntil(
      (async () => {
        for (const wait of [0, 1_000, 5_000]) {
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
          try {
            await bot[method](botId, id);
            return;
          } catch {
            // Without the note the bot still believes the result is unknown, and
            // the item is settled, so nothing can ask it to repeat the step.
          }
        }
      })(),
    );
  }

  async getUnknownResult(id: string): Promise<ApiInboxUnknown | null> {
    return this.deck.getUnknown(id);
  }

  /** For the bot only: which call in its transcript an item is about. */
  async getUnknownCall(id: string): Promise<{ item: ApiInboxUnknown; callId: string } | null> {
    const item = this.deck.getUnknown(id);
    const callId = this.deck.unknownCallId(id);
    return item && callId !== null ? { item, callId } : null;
  }

  async currentSoulChange(botId: string): Promise<SoulChange | null> {
    return this.deck.currentSoulChange(botId);
  }

  async resolveUnknownResult(
    botId: string,
    id: string,
    decision: ApiUnknownDecision,
  ): Promise<DeckResult<ApiResolveUnknownResult>> {
    const result = this.deck.resolveUnknown(botId, id, decision);
    if (!result.ok) return result;
    this.broadcastInbox(botId);
    return {
      ok: true,
      value: { item: result.value, pending: this.deck.inboxCount(botId) },
    };
  }

  async listInbox(input: Parameters<DeckStore["listInbox"]>[0]): Promise<ApiInboxPage> {
    return this.deck.listInbox(input);
  }

  async listLearned(input: Parameters<DeckStore["listLearned"]>[0]): Promise<ApiLearnedPage> {
    return this.deck.listLearned(input);
  }

  async applySoulChange(
    input: Parameters<DeckStore["applySoulChange"]>[0],
  ): Promise<ReturnType<DeckStore["applySoulChange"]>> {
    return this.deck.applySoulChange(input);
  }

  async listSoulVersions(botId: string, before: number | null): Promise<ApiSoulHistory> {
    return this.store.listSoulVersions(botId, before);
  }

  async restoreSoul(botId: string, version: number, baseVersion: number): Promise<BotRecord | null> {
    return this.store.restoreSoul(botId, version, baseVersion);
  }

  async undoSoulChange(
    botId: string,
    id: string,
  ): Promise<ReturnType<DeckStore["undoSoulChange"]>> {
    return this.deck.undoSoulChange(botId, id);
  }

  // -------------------------------------------------------------------------
  // Pins, machines & access
  // -------------------------------------------------------------------------

  async pinMachine(botId: string, machineId: string): Promise<BotRecord> {
    return this.store.pinMachine(botId, machineId);
  }

  async unpinMachine(botId: string): Promise<BotRecord> {
    return this.store.unpinMachine(botId);
  }

  async createPairingCode(
    input: Parameters<HubStore["createPairingCode"]>[0],
    auth: AccessProofInput,
  ): Promise<HubOutcome<PairingCodeRecord>> {
    return this.outcome(async () => {
      const expectedDigest = await accessChangeDigest(pairingCodeSpec());
      const proof = await this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest: expectedDigest,
        proof: auth.proof,
        site: auth.site,
      });
      return this.store.createPairingCode(input, proof, expectedDigest);
    });
  }

  async consumePairingCode(codeHash: string, at?: number): Promise<PairingCodeRecord> {
    return this.store.consumePairingCode(codeHash, at);
  }

  async pairMachine(input: Parameters<HubStore["pairMachine"]>[0]): Promise<MachineRecord> {
    const machine = this.store.pairMachine(input);
    this.broadcastAppEvent({ type: "machines.changed", at: this.now() });
    return machine;
  }

  async getMachine(machineId: string): Promise<MachineRecord | null> {
    return this.store.getMachine(machineId);
  }

  async getMachineByName(name: string): Promise<MachineRecord | null> {
    return this.store.getMachineByName(name);
  }

  async listMachines(): Promise<MachineRecord[]> {
    return this.store.listMachines();
  }

  async approveMachine(
    machineId: string,
    input: Parameters<HubStore["approveMachine"]>[1] = {},
  ): Promise<MachineRecord> {
    const machine = this.store.approveMachine(machineId, input);
    this.broadcastAppEvent({ type: "machines.changed", at: this.now() });
    return machine;
  }

  async renameMachine(machineId: string, name: string): Promise<MachineRecord> {
    const machine = this.store.renameMachine(machineId, name);
    this.broadcastAppEvent({ type: "machines.changed", at: this.now() });
    return machine;
  }

  async revokeMachine(machineId: string): Promise<MachineRecord> {
    const revoked = this.store.revokeMachine(machineId);
    this.disconnectRevokedMachine(revoked);
    this.broadcastAppEvent({ type: "machines.changed", at: this.now() });
    return revoked;
  }

  async tryRemoveMachine(
    machineId: string,
  ): Promise<
    { ok: true; machine: MachineRecord } | { ok: false; code: string; error: string }
  > {
    try {
      const revoked = this.store.revokeMachine(machineId);
      this.disconnectRevokedMachine(revoked);
      this.broadcastAppEvent({ type: "machines.changed", at: this.now() });
      return { ok: true, machine: revoked };
    } catch (error) {
      if (error instanceof HubError) {
        return { ok: false, code: error.code, error: error.message };
      }
      throw error;
    }
  }

  async tryRenameMachine(
    machineId: string,
    name: string,
  ): Promise<
    { ok: true; machine: MachineRecord } | { ok: false; code: string; error: string }
  > {
    try {
      const machine = this.store.renameMachine(machineId, name);
      this.broadcastAppEvent({ type: "machines.changed", at: this.now() });
      return { ok: true, machine };
    } catch (error) {
      if (error instanceof HubError) {
        return { ok: false, code: error.code, error: error.message };
      }
      throw error;
    }
  }

  private disconnectRevokedMachine(revoked: MachineRecord): void {
    this.failPendingCallsForMachine(revoked.id, `machine ${revoked.name} was removed`);
    this.broadcastScreenLeaseChanges(this.screenLeases.releaseMachine(revoked.id, "revoked"));
    this.scheduleScreenWakeups();
    const frame: RevokedFrame = { t: "revoked", m: revoked.id };
    for (const ws of this.ctx.getWebSockets("node")) {
      const att = this.getAttachment(ws);
      if (att.stage === "authenticated" && att.machineId === revoked.id) {
        try {
          ws.send(serializeFrame(frame));
        } catch {
          // Socket may already be closing.
        }
        this.setAttachment(ws, { ...att, stage: "superseded" });
        ws.close(1008, "machine_revoked");
      }
    }
  }

  async hasMachineAccess(machineId: string, botId: string): Promise<boolean> {
    return this.store.hasMachineAccess(machineId, botId);
  }

  // -------------------------------------------------------------------------
  // Tool-set cache, capabilities & ordering
  // -------------------------------------------------------------------------

  async upsertToolSet(hash: string, tools: readonly ToolDescriptor[]): Promise<RpcStoredToolSet> {
    return this.store.upsertToolSet(hash, tools) as unknown as RpcStoredToolSet;
  }

  async getToolSet(hash: string): Promise<RpcStoredToolSet | null> {
    return this.store.getToolSet(hash) as unknown as RpcStoredToolSet | null;
  }

  async reportMachineTools(
    machineId: string,
    hash: string,
    tools: readonly ToolDescriptor[],
  ): Promise<{ machine: MachineRecord; toolSet: RpcStoredToolSet }> {
    const result = this.store.reportMachineTools(machineId, hash, tools);
    return {
      machine: result.machine,
      toolSet: result.toolSet as unknown as RpcStoredToolSet,
    };
  }

  async touchMachine(machineId: string, at?: number): Promise<MachineRecord> {
    return this.store.touchMachine(machineId, at);
  }

  async getMachineCapabilities(machineId: string): Promise<MachineCapabilities> {
    return this.store.getMachineCapabilities(machineId);
  }

  async listMachinesForBot(botId: string): Promise<MachineForBot[]> {
    return this.store.listMachinesForBot(botId);
  }

  // -------------------------------------------------------------------------
  // Machine notes
  // -------------------------------------------------------------------------

  async listMachineNotes(machineId: string, requestingBotId: string): Promise<MachineNoteRecord[]> {
    return this.store.listMachineNotes(machineId, requestingBotId);
  }

  async addMachineNote(
    machineId: string,
    authorBotId: string,
    text: string,
    at?: number,
  ): Promise<MachineNoteRecord> {
    return this.store.addMachineNote(machineId, authorBotId, text, at);
  }

  // -------------------------------------------------------------------------
  // Shared usage marks (multi-bot, non-blocking)
  // -------------------------------------------------------------------------

  async setUsageMark(input: {
    machineId: string;
    botId: string;
    sessionId: string;
    runId: string;
    state: UsageMarkState;
    summary?: string | null;
    updatedAt?: number;
  }): Promise<UsageMarkRecord> {
    return this.store.setUsageMark(input);
  }

  async clearUsageMark(machineId: string, botId: string, runId?: string): Promise<boolean> {
    return this.store.clearUsageMark(machineId, botId, runId);
  }

  async getUsageMark(machineId: string, botId: string): Promise<UsageMarkRecord | null> {
    return this.store.getUsageMark(machineId, botId);
  }

  async listUsageMarks(
    machineId?: string,
    filter: { botId?: string } = {},
  ): Promise<UsageMarkRecord[]> {
    return this.store.listUsageMarks(machineId, filter);
  }

  // -------------------------------------------------------------------------
  // Per-computer screen leases (PR 1 of 2)
  // -------------------------------------------------------------------------

  private screenToolMeta(
    machine: MachineRecord,
    toolName: string,
  ): { known: boolean; isScreen: boolean; readonly: boolean } {
    if (!machine.toolsHash) return { known: false, isScreen: false, readonly: false };
    const toolSet = this.store.getToolSet(machine.toolsHash);
    if (!toolSet) return { known: false, isScreen: false, readonly: false };
    const descriptor = toolSet.tools.find((entry) => entry.def.name === toolName);
    if (!descriptor) return { known: false, isScreen: false, readonly: false };
    return { known: true, isScreen: descriptor.kind === "screen", readonly: descriptor.readonly };
  }

  private broadcastScreenLeaseChanges(machineIds: readonly string[]): void {
    const at = this.now();
    for (const machineId of new Set(machineIds)) {
      this.broadcastAppEvent({
        type: "screen.lease",
        at,
        machineId,
        holder: this.screenLeases.getLease(machineId),
      });
    }
  }

  private processScreenLeaseExpiries(): void {
    const changed = this.screenLeases.processExpiries();
    if (changed.length > 0) this.broadcastScreenLeaseChanges(changed);
  }

  private completeScreenInflight(callId: string, readonlyOk: boolean): void {
    const changed = this.screenLeases.completeInflight(callId, { readonlyOk });
    if (changed.length > 0) {
      this.broadcastScreenLeaseChanges(changed);
    }
    this.scheduleScreenWakeups();
  }

  private scheduleScreenWakeups(): void {
    if (this.screenWakeupFlush) return;
    const pending = this.screenLeases.listDueWakeups(1);
    if (pending.length === 0) return;
    const flush = this.flushScreenWakeups().finally(() => {
      this.screenWakeupFlush = null;
    });
    this.screenWakeupFlush = flush;
    this.ctx.waitUntil(flush.catch(() => undefined));
  }

  private async drainDueScreenWakeups(): Promise<void> {
    const wakeups = this.screenLeases.listDueWakeups(50);
    for (const wakeup of wakeups) {
      try {
        const bot = this.env.BOT.get(this.env.BOT.idFromName(wakeup.botId)) as unknown as {
          onScreenLeaseWake(wakeup: ScreenWakeupRecord): Promise<{ delivered: boolean; gone?: boolean }>;
        };
        const ack = await bot.onScreenLeaseWake(wakeup);
        if (ack?.gone) {
          this.screenLeases.deleteWakeupsForRun({
            botId: wakeup.botId,
            sessionId: wakeup.sessionId,
            runId: wakeup.runId,
          });
        } else if (ack?.delivered) {
          this.screenLeases.deleteWakeup(wakeup.id);
        } else {
          this.screenLeases.recordWakeupFailure(wakeup.id);
        }
      } catch {
        // Exponential backoff up to 5 minutes so an unreachable bot never storms alarms.
        this.screenLeases.recordWakeupFailure(wakeup.id);
      }
    }
  }

  private async flushScreenWakeups(): Promise<void> {
    await this.drainDueScreenWakeups();
    await this.refreshAlarm().catch(() => undefined);
  }

  setScreenLeaseTimersForTests(timers: {
    idleMs?: number | null;
    waitTimeoutMs?: number | null;
    offlineGraceMs?: number | null;
  }): void {
    this.screenLeases.setTimersForTests(timers);
    void this.refreshAlarm().catch(() => undefined);
  }

  async flushScreenLeaseAlarmForTests(): Promise<void> {
    this.processScreenLeaseExpiries();
    await this.flushScreenWakeups();
    await this.refreshAlarm();
  }

  async acquireScreenLease(input: {
    machineId: string;
    botId: string;
    sessionId: string;
    runId: string;
    toolName: string;
  }): Promise<HubAcquireScreenLeaseResult> {
    const machine = this.store.getMachine(input.machineId);
    if (!machine) {
      return {
        status: "unavailable",
        code: "machine_not_found",
        error: `machine ${input.machineId} does not exist`,
      };
    }
    if (machine.state === "revoked") {
      return {
        status: "unavailable",
        code: "machine_revoked",
        error: `machine ${machine.name} was removed`,
      };
    }
    if (this.store.getBot(input.botId)?.computerMode === "none") {
      return {
        status: "unavailable",
        code: "machine_access_denied",
        error: "No computer is selected for this bot.",
      };
    }
    if (!this.store.hasMachineAccess(input.machineId, input.botId)) {
      return {
        status: "unavailable",
        code: "machine_access_denied",
        error: `bot ${input.botId} is not allowed on machine ${machine.name}`,
      };
    }
    const now = this.now();
    const socket = this.findOnlineSocket(input.machineId, now);
    if (!socket) {
      const presence = this.getMachinePresence(machine, now);
      return {
        status: "unavailable",
        code: "machine_offline",
        error: `machine ${machine.name} is offline`,
        lastSeen: presence.lastSeen,
      };
    }
    if (machine.paused) {
      return {
        status: "unavailable",
        code: "machine_paused",
        error: `machine ${machine.name} is paused`,
      };
    }
    const result = this.screenLeases.acquire(input);
    this.broadcastScreenLeaseChanges(result.changedMachines);
    this.scheduleScreenWakeups();
    await this.refreshAlarm().catch(() => undefined);
    return result;
  }

  async renewScreenLease(input: {
    machineId: string;
    botId: string;
    sessionId: string;
    runId: string;
    fence: number;
  }): Promise<{ ok: boolean; idleExpiresAt?: number; needsLook?: boolean }> {
    const result = this.screenLeases.renew(input);
    await this.refreshAlarm().catch(() => undefined);
    return result;
  }

  async releaseScreenForRun(
    input: ScreenLeaseRun & { ended?: boolean; reason?: "finished" | "stopped" | "expired" },
  ): Promise<void> {
    if (input.ended) {
      const closed = this.store.endStepGrantsForRun(input.runId, input.reason ?? "finished");
      for (const item of closed) {
        this.push.dropApproval(item.id);
        this.broadcastInbox(item.botId);
      }
    }
    const changed = this.screenLeases.releaseForRun(input);
    this.broadcastScreenLeaseChanges(changed);
    this.scheduleScreenWakeups();
    await this.refreshAlarm().catch(() => undefined);
  }

  async activateStepGrant(approvalId: string): Promise<ApprovalRecord | null> {
    return this.store.activateStepGrant(approvalId);
  }

  async endStepGrantsForRun(
    runId: string,
    reason: "finished" | "stopped" | "expired" = "finished",
  ): Promise<void> {
    const closed = this.store.endStepGrantsForRun(runId, reason);
    for (const item of closed) {
      this.push.dropApproval(item.id);
      this.broadcastInbox(item.botId);
    }
  }

  async releaseScreenHeldForRun(input: ScreenLeaseRun): Promise<void> {
    const changed = this.screenLeases.releaseHeldForRun(input);
    this.broadcastScreenLeaseChanges(changed);
    this.scheduleScreenWakeups();
    await this.refreshAlarm().catch(() => undefined);
  }

  async releaseScreenIfMatch(input: ScreenLeaseRun & { machineId: string; fence: number }): Promise<void> {
    const changed = this.screenLeases.releaseIfMatch(
      input.machineId,
      { botId: input.botId, sessionId: input.sessionId, runId: input.runId },
      input.fence,
    );
    this.broadcastScreenLeaseChanges(changed);
    this.scheduleScreenWakeups();
    await this.refreshAlarm().catch(() => undefined);
  }

  async clearStaleScreenLeases(botId: string, activeRunIds: readonly string[]): Promise<void> {
    const changed = this.screenLeases.clearStaleForBot(botId, activeRunIds);
    this.broadcastScreenLeaseChanges(changed);
    this.scheduleScreenWakeups();
    await this.refreshAlarm().catch(() => undefined);
  }

  async getScreenWaitStatus(input: ScreenLeaseRun & { machineId: string }): Promise<ScreenWaitStatus> {
    return this.screenLeases.getWaitStatus(input.machineId, {
      botId: input.botId,
      sessionId: input.sessionId,
      runId: input.runId,
    });
  }

  async getScreenLease(machineId: string): Promise<ApiScreenLeaseHolder | null> {
    return this.screenLeases.getLease(machineId);
  }

  async listScreenLeases(): Promise<Array<{ machineId: string; holder: ApiScreenLeaseHolder }>> {
    return [...this.screenLeases.listLeases().entries()].map(([machineId, holder]) => ({
      machineId,
      holder,
    }));
  }

  // -------------------------------------------------------------------------
  // Scoped per-run Bot DO → Hub DO credentials
  // -------------------------------------------------------------------------

  async issueRunToken(input: IssueRunTokenInput): Promise<string> {
    return this.runTokens.issueRunToken(input);
  }

  async verifyRunToken(
    token: string,
    requirements: VerifyRunTokenRequirements,
  ): Promise<VerifiedRunToken> {
    const verified = await this.runTokens.verifyRunToken(token, requirements);
    if (requirements.machineId !== undefined) {
      const allowed = await this.hasMachineAccess(
        requirements.machineId,
        requirements.requiredBotId,
      );
      if (!allowed) {
        throw new RunTokenError(
          "machine_not_allowed",
          "bot no longer has access to the requested machine",
        );
      }
    }
    return verified;
  }

  // -------------------------------------------------------------------------
  // Devices & invites (ready for P1-1 Worker auth routes)
  // -------------------------------------------------------------------------

  async createDevice(input: Parameters<HubStore["createDevice"]>[0]): Promise<DeviceRecord> {
    const device = this.store.createDevice(input);
    this.announcePasskeyEvents();
    return device;
  }
  async getDevice(deviceId: string): Promise<DeviceRecord | null> {
    return this.store.getDevice(deviceId);
  }

  async listDevices(): Promise<DeviceRecord[]> {
    return this.store.listDevices();
  }

  /** Uses up the sign-in code and saves the device together. Null when refused. */
  async signInDevice(
    input: Parameters<HubStore["signInDevice"]>[0],
  ): Promise<HubOutcome<DeviceRecord | null>> {
    const signedIn = await this.outcome(() => this.store.signInDevice(input));
    this.announcePasskeyEvents();
    return signedIn;
  }

  /** The deploy-side way back in; see HubStore.resetPasskeys. */
  async resetPasskeys(
    input: Parameters<HubStore["resetPasskeys"]>[0],
  ): Promise<ReturnType<HubStore["resetPasskeys"]>> {
    const reset = this.store.resetPasskeys(input);
    if (!reset) return null;
    // A bot that was about to use one of these hears that it has to ask again.
    this.ctx.waitUntil(this.announceClosedApprovals(reset.closedApprovals));
    await this.refreshAlarm();
    return reset;
  }

  async getDeviceByTokenHash(tokenHash: string): Promise<DeviceRecord | null> {
    return this.store.getDeviceByTokenHash(tokenHash);
  }

  async touchDevice(deviceId: string, at?: number): Promise<DeviceRecord> {
    return this.store.touchDevice(deviceId, at);
  }

  /** Signs out the device that asks. Others need applyPasskeyChange. */
  async signOutThisDevice(
    deviceId: string,
    input?: Parameters<HubStore["signOutThisDevice"]>[1],
  ): Promise<HubOutcome<DeviceRecord>> {
    return this.outcome(() => this.store.signOutThisDevice(deviceId, input));
  }

  /** Expected failures as values: a thrown error loses its class over RPC. */
  private async outcome<T>(run: () => Promise<T> | T): Promise<HubOutcome<T>> {
    try {
      return { ok: true, result: await run() };
    } catch (error) {
      if (error instanceof HubError) {
        return { ok: false, code: error.code, error: error.message };
      }
      throw error;
    }
  }

  async createDeviceInvite(
    input: Parameters<HubStore["createDeviceInvite"]>[0],
    auth: Pick<AccessProofInput, "proof" | "site">,
  ): Promise<HubOutcome<DeviceInviteRecord>> {
    return this.outcome(async () => {
      const { proof, digest } = await this.proveOwnerAction("device-invite", {
        ...auth,
        deviceId: input.createdByDeviceId,
      });
      return this.store.createDeviceInvite(input, proof, digest);
    });
  }

  /** Lets one export start, and tells every device about it. */
  async startDataExport(auth: AccessProofInput): Promise<HubOutcome<null>> {
    return this.outcome(async () => {
      const { proof, digest } = await this.proveOwnerAction("data-export", auth);
      const record = this.store.startDataExport(auth.deviceId, proof, digest);
      this.broadcastPasskeysChanged();
      this.push.schedulePasskeyEvents([{ id: record.id, kind: "data-export" }]);
      return null;
    });
  }

  /** Checks the passkey answer; the store checks it again as it writes. */
  private async proveOwnerAction(
    kind: OwnerActionKind,
    auth: AccessProofInput,
  ): Promise<{ proof: VerifiedAccessProof | null; digest: string }> {
    const digest = await accessChangeDigest(ownerActionSpec(kind));
    if (!this.store.ownerActionNeedsPasskey()) return { proof: null, digest };
    const proof = await this.proofs.verifyAccessChange({
      ...auth,
      proof: auth.proof,
      changeDigest: digest,
    });
    return { proof, digest };
  }

  async consumeDeviceInvite(codeHash: string, at?: number): Promise<DeviceInviteRecord> {
    return this.store.consumeDeviceInvite(codeHash, at);
  }

  /** Null on missing, used or expired invite; avoids throwing across RPC. */
  // -------------------------------------------------------------------------
  // Passkeys and WebAuthn challenges
  // -------------------------------------------------------------------------

  async getPasskey(passkeyId: string): Promise<PasskeyRecord | null> {
    return this.store.getPasskey(passkeyId);
  }

  async getPasskeyByCredentialId(credentialId: string): Promise<PasskeyRecord | null> {
    return this.store.getPasskeyByCredentialId(credentialId);
  }

  async listPasskeys(): Promise<PasskeyRecord[]> {
    return this.store.listPasskeys();
  }

  async countPasskeys(): Promise<number> {
    return this.store.countPasskeys();
  }

  async usableDelegationIds(deviceId: string): Promise<string[]> {
    return this.store.usableDelegationIds(deviceId);
  }

  async passkeyStep(deviceId: string): Promise<ApiPasskeyStep | null> {
    return this.store.passkeyStepFor(deviceId);
  }

  /** Saves the passkey, or returns the check an existing passkey must pass. */
  async addPasskey(input: Parameters<PasskeyProofService["addPasskey"]>[0]) {
    const added = await this.outcome(() => this.proofs.addPasskey(input));
    this.announcePasskeyEvents();
    return added;
  }

  async beginPasskeyChange(input: Parameters<PasskeyProofService["beginChange"]>[0]) {
    return this.outcome(() => this.proofs.beginChange(input));
  }

  /** The one way to change passkeys or their settings once one exists. */
  async applyPasskeyChange(
    input: Parameters<PasskeyProofService["applyChange"]>[0],
  ): Promise<HubOutcome<PasskeyChangeResult>> {
    const applied = await this.outcome(() => this.proofs.applyChange(input));
    if (applied.ok) {
      for (const deviceId of applied.result.signedOut) {
        await this.closeAppEventStreamsForDevice(deviceId);
      }
      // Undoing a sign-in records nothing new, but its notice changed.
      // Changing the approval window also flips the Trusted badge on other devices.
      const told = this.announcePasskeyEvents();
      if (
        !told &&
        (input.change.kind === "undo" || input.change.kind === "approval-window")
      ) {
        this.broadcastPasskeysChanged();
      }
    }
    return applied;
  }

  /** Free: this device only asks for the passkey more often from now on. */
  async shortenApprovalWindow(
    deviceId: string,
    choice: ApprovalWindowChoice,
  ): Promise<HubOutcome<DeviceRecord>> {
    return this.outcome(() => {
      const device = this.store.shortenApprovalWindow(deviceId, choice);
      this.broadcastPasskeysChanged();
      return device;
    });
  }

  /**
   * Tells every device about new passkey events: open ones through the app
   * socket, the rest by push and on their next open. The store marks what was
   * told, so a restart in between loses nothing.
   */
  private announcePasskeyEvents(): boolean {
    const events = this.store.takeUnannouncedPasskeyEvents();
    if (events.length === 0) return false;
    this.broadcastPasskeysChanged();
    this.push.schedulePasskeyEvents(events);
    return true;
  }

  private broadcastPasskeysChanged(): void {
    this.broadcastAppEvent({ type: "passkeys.changed", at: this.now() });
  }

  async listPasskeyNotices(deviceId: string): Promise<ApiPasskeyNotice[]> {
    return this.store.listPasskeyNotices(deviceId);
  }

  async dismissPasskeyNotice(noticeId: string, deviceId: string): Promise<HubOutcome<null>> {
    return this.outcome(() => {
      this.store.dismissPasskeyNotice(noticeId, deviceId);
      return null;
    });
  }

  async isPasskeyRequired(): Promise<boolean> {
    return this.store.isPasskeyRequired();
  }

  async beginRequirePasskeyOff(
    input: Parameters<PasskeyProofService["beginRequirePasskeyOff"]>[0],
  ) {
    return this.outcome(() => this.proofs.beginRequirePasskeyOff(input));
  }

  async setRequirePasskey(
    input: Parameters<PasskeyProofService["setRequirePasskey"]>[0],
  ) {
    const result = await this.outcome(() => this.proofs.setRequirePasskey(input));
    if (result.ok) {
      this.announcePasskeyEvents();
    }
    return result;
  }

  async beginApprovalDelegation(input: Parameters<PasskeyProofService["beginDelegation"]>[0]) {
    return this.outcome(() => this.proofs.beginDelegation(input));
  }

  async finishApprovalDelegation(input: Parameters<PasskeyProofService["finishDelegation"]>[0]) {
    return this.outcome(() => this.proofs.finishDelegation(input));
  }

  async createWebAuthnChallenge(input: {
    challenge: string;
    purpose: WebAuthnChallengePurpose;
    deviceId?: string | null;
    expiresAt: number;
    createdAt?: number;
  }): Promise<WebAuthnChallengeRecord> {
    return this.store.createWebAuthnChallenge(input);
  }

  async consumeWebAuthnChallenge(input: {
    challenge: string;
    purpose: WebAuthnChallengePurpose;
    deviceId?: string | null;
    now?: number;
  }): Promise<ReturnType<HubStore["consumeWebAuthnChallenge"]>> {
    return this.store.consumeWebAuthnChallenge(input);
  }

  // -------------------------------------------------------------------------
  // Memories (ready for P1-4; FTS5 with LIKE fallback)
  // -------------------------------------------------------------------------

  async createMemory(input: {
    id?: string;
    scope: MemoryScope;
    botId?: string | null;
    kind: MemoryKind;
    text: string;
    canonicalText?: string;
    sourceMsgId?: string | null;
    author?: "bot" | "owner" | null;
    createdAt?: number;
    allowRandom?: boolean;
  }): Promise<MemoryRecord> {
    return this.store.createMemory(input);
  }

  async getMemory(memoryId: string): Promise<MemoryRecord | null> {
    return this.store.getMemory(memoryId);
  }

  async listMemories(
    filter: Parameters<HubStore["listMemories"]>[0] = {},
  ): Promise<MemoryRecord[]> {
    return this.store.listMemories(filter);
  }

  async getMemoryEpoch(botId: string): Promise<number> {
    return this.store.getMemoryEpoch(botId);
  }

  async updateMemory(
    memoryId: string,
    patch: Parameters<HubStore["updateMemory"]>[1],
  ): Promise<MemoryRecord> {
    return this.store.updateMemory(memoryId, patch);
  }

  async deleteMemory(memoryId: string, at?: number): Promise<MemoryRecord> {
    return this.store.deleteMemory(memoryId, at);
  }

  async restoreMemory(memoryId: string): Promise<MemoryRecord> {
    return this.store.restoreMemory(memoryId);
  }

  async readDreamBase(botId: string): Promise<DreamBase | null> {
    return this.store.readDreamBase(botId);
  }

  async findDreamBatch(botId: string, fromMessage: string): Promise<MemoryBatchRecord | null> {
    return this.store.findDreamBatch(botId, fromMessage);
  }

  /** The soul change of the Dream that read on from this message, unless it was undone. */
  async findDreamSoul(botId: string, fromMessage: string): Promise<SoulChange | null> {
    const found = this.deck.soulChangeOfRun(botId, dreamSoulRun(botId, fromMessage));
    return found?.change.undoneAt === null ? found : null;
  }

  /**
   * Saves what a Dream changed in memory and in the soul, or nothing when either
   * is not what the Dream read. A soul change that breaks a rule is left out.
   */
  async commitDream(
    input: Parameters<HubStore["commitDream"]>[0] & {
      soul?: (DreamSoulEdit & { baseVersion: number; baseHash: string }) | null;
    },
  ): Promise<DreamCommit & { soul?: SoulChange }> {
    const { soul, ...memory } = input;
    const { botId } = input;
    return this.ctx.storage.transactionSync(() => {
      if (soul && this.store.getBot(botId)?.soulVersion !== soul.baseVersion) {
        return { status: "stale" as const };
      }
      const result = this.store.commitDream(memory);
      if (!soul || result.status === "stale") return result;
      const said = soul.evidence.filter((item) => "at" in item).sort((a, b) => b.at - a.at)[0];
      if (!said || this.store.wasForgotten(botId, soul.line)) return result;
      const changed = this.deck.applySoulChange({
        botId,
        sessionId: said.sessionId,
        runId: dreamSoulRun(botId, input.fromMessage),
        callId: "dream",
        soul: soul.soul,
        baseHash: soul.baseHash,
        baseVersion: soul.baseVersion,
        evidence: soul.evidence,
      });
      if (changed.ok) return { ...result, soul: changed.value };
      if (changed.code !== "soul_policy") return result;
      console.log({ event: "soul_policy_text", by: "dream", saved: false });
      const refused = { ...result.refused };
      countRefusal(refused, "policy");
      return { ...result, refused };
    });
  }

  async listMemoryBatches(botId: string): Promise<MemoryBatchRecord[]> {
    return this.store.listMemoryBatches(botId);
  }

  async getMemoryBatch(botId: string, batchId: string): Promise<MemoryBatchRecord> {
    return this.store.getMemoryBatch(botId, batchId);
  }

  async undoMemoryBatch(
    botId: string,
    batchId: string,
  ): Promise<{ batch: MemoryBatchRecord; kept: number }> {
    return this.store.undoMemoryBatch(botId, batchId);
  }

  async purgeDeletedMemories(olderThan: number): Promise<number> {
    return this.store.purgeDeletedMemories(olderThan);
  }

  async purgeRoutineHistory(olderThan: number): Promise<number> {
    return this.store.purgeRoutineHistory(olderThan);
  }

  async applyMemorySave(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    scope: MemoryScope;
    kind: MemoryKind;
    text: string;
    replaces?: string | null;
    ownerRequestedAt?: number | null;
  }): Promise<MemoryToolWriteResult> {
    return this.store.applyMemorySave(input);
  }

  async applyMemoryForget(input: {
    callId: string;
    runId: string;
    botId: string;
    sessionId: string;
    id: string;
  }): Promise<MemoryToolWriteResult> {
    return this.store.applyMemoryForget(input);
  }

  async searchMemories(
    query: string,
    filter: Parameters<HubStore["searchMemories"]>[1] = {},
  ): Promise<MemoryRecord[]> {
    return this.store.searchMemories(query, filter);
  }

  async countPromptMemories(botId: string): Promise<number> {
    return this.store.countPromptMemories(botId);
  }

  async selectPromptMemories(input: {
    botId: string;
    query: string;
    budget?: number;
  }): Promise<MemoryRecord[]> {
    return this.store.selectPromptMemories(input);
  }

  // -------------------------------------------------------------------------
  // Model connections
  // -------------------------------------------------------------------------

  async upsertModelConnection(
    input: Parameters<HubStore["upsertModelConnection"]>[0],
  ): Promise<ModelConnectionRecord> {
    return this.store.upsertModelConnection(input);
  }

  async getModelConnection(id: string): Promise<ModelConnectionRecord | null> {
    return this.store.getModelConnection(id);
  }

  async getModelConnectionSecret(id: string): Promise<string | null> {
    return this.store.getModelConnectionSecret(id);
  }

  async listModelConnections(): Promise<ModelConnectionRecord[]> {
    return this.store.listModelConnections();
  }

  async updateModelConnectionConfig(
    input: Parameters<HubStore["updateModelConnectionConfig"]>[0],
  ): Promise<ModelConnectionRecord | null> {
    return this.store.updateModelConnectionConfig(input);
  }

  async refreshModelConnectionSecretIfCurrent(
    input: Parameters<HubStore["refreshModelConnectionSecretIfCurrent"]>[0],
  ): Promise<ModelConnectionRecord | null> {
    return this.store.refreshModelConnectionSecretIfCurrent(input);
  }

  async markModelConnectionExpiredIfSecretCurrent(
    input: Parameters<HubStore["markModelConnectionExpiredIfSecretCurrent"]>[0],
  ): Promise<ModelConnectionRecord | null> {
    return this.store.markModelConnectionExpiredIfSecretCurrent(input);
  }

  async startChatGptDeviceLogin(): Promise<ApiChatGptDeviceLogin> {
    try {
      const started = await this.chatGptDevice.start();
      await this.refreshAlarm();
      return started;
    } catch (error) {
      await this.refreshAlarm();
      return {
        status: "failed",
        message:
          error instanceof Error && error.message.length > 0
            ? error.message
            : "Could not start ChatGPT sign-in. Try again.",
      };
    }
  }

  async getChatGptDeviceLoginStatus(): Promise<ChatGptDeviceStatusResult> {
    const status = this.chatGptDevice.status();
    await this.refreshAlarm();
    return status;
  }

  async cancelChatGptDeviceLogin(): Promise<ChatGptDeviceStatusResult> {
    const status = this.chatGptDevice.cancel();
    await this.refreshAlarm();
    return status;
  }

  // -------------------------------------------------------------------------
  // Routines
  // -------------------------------------------------------------------------

  async createRoutine(input: Parameters<HubStore["createRoutine"]>[0]): Promise<RoutineRecord> {
    const routine = this.store.createRoutine(input);
    await this.refreshAlarm();
    return routine;
  }

  async getRoutine(id: string): Promise<RoutineRecord | null> {
    return this.store.getRoutine(id);
  }

  async listRoutines(botId?: string): Promise<RoutineRecord[]> {
    return this.store.listRoutines(botId);
  }

  async updateRoutine(
    id: string,
    patch: Parameters<HubStore["updateRoutine"]>[1],
  ): Promise<RoutineRecord> {
    const routine = this.store.updateRoutine(id, patch);
    await this.refreshAlarm();
    return routine;
  }

  async markRoutineRun(
    id: string,
    input: Parameters<HubStore["markRoutineRun"]>[1],
  ): Promise<RoutineRecord> {
    const routine = this.store.markRoutineRun(id, input);
    await this.refreshAlarm();
    return routine;
  }

  async deleteRoutine(id: string): Promise<boolean> {
    const deleted = this.store.deleteRoutine(id);
    await this.refreshAlarm();
    return deleted;
  }

  /** Cancels or brings back a one-time task. */
  async setTaskCancelled(id: string, cancelled: boolean): Promise<DeckResult<RoutineRecord>> {
    try {
      const value = cancelled ? this.store.cancelRoutine(id) : this.store.uncancelRoutine(id);
      await this.refreshAlarm();
      return { ok: true, value };
    } catch (error) {
      if (!(error instanceof HubError)) throw error;
      return {
        ok: false,
        code: error.code === "routine_invalid" ? "task_conflict" : error.code,
        message: error.message,
      };
    }
  }

  async recordRoutineOutcome(input: {
    occurrenceKey: string;
    routineId?: string;
    runId?: string;
    status: "finished" | "failed" | "skipped" | "skipped_machine_offline";
    reason?: string | null;
  }): Promise<RoutineRecord | null> {
    const routine = this.store.finishRoutineOccurrence(input);
    await this.refreshAlarm();
    return routine;
  }

  async runRoutineNow(routineId: string): Promise<ReturnType<RoutineScheduler["runNow"]>> {
    const result = await this.routines.runNow(routineId);
    if (result.waiting) await this.refreshAlarm();
    return result;
  }

  async applyRoutineCreate(
    input: Parameters<HubStore["applyRoutineCreate"]>[0],
  ): Promise<ReturnType<HubStore["applyRoutineCreate"]>> {
    const result = this.store.applyRoutineCreate(input);
    await this.refreshAlarm();
    return result;
  }

  async applyRoutineUpdate(
    input: Parameters<HubStore["applyRoutineUpdate"]>[0],
  ): Promise<ReturnType<HubStore["applyRoutineUpdate"]>> {
    const result = this.store.applyRoutineUpdate(input);
    await this.refreshAlarm();
    return result;
  }

  async applyRoutineDelete(
    input: Parameters<HubStore["applyRoutineDelete"]>[0],
  ): Promise<ReturnType<HubStore["applyRoutineDelete"]>> {
    const result = this.store.applyRoutineDelete(input);
    await this.refreshAlarm();
    return result;
  }

  async tryApplyRoutineCreate(
    input: Parameters<HubStore["applyRoutineCreate"]>[0],
  ): Promise<
    | { ok: true; result: ReturnType<HubStore["applyRoutineCreate"]> }
    | { ok: false; error: string }
  > {
    try {
      const result = this.store.applyRoutineCreate(input);
      await this.refreshAlarm();
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The routine could not be created.",
      };
    }
  }

  async tryApplyRoutineUpdate(
    input: Parameters<HubStore["applyRoutineUpdate"]>[0],
  ): Promise<
    | { ok: true; result: ReturnType<HubStore["applyRoutineUpdate"]> }
    | { ok: false; error: string }
  > {
    try {
      const result = this.store.applyRoutineUpdate(input);
      await this.refreshAlarm();
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The routine could not be updated.",
      };
    }
  }

  async tryApplyRoutineDelete(
    input: Parameters<HubStore["applyRoutineDelete"]>[0],
  ): Promise<
    | { ok: true; result: ReturnType<HubStore["applyRoutineDelete"]> }
    | { ok: false; error: string }
  > {
    try {
      const result = this.store.applyRoutineDelete(input);
      await this.refreshAlarm();
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The routine could not be deleted.",
      };
    }
  }

  // -------------------------------------------------------------------------
  // Approvals
  // -------------------------------------------------------------------------

  async createApproval(input: Parameters<HubStore["createApproval"]>[0]): Promise<ApprovalRecord> {
    const approval = this.store.createApproval(input);
    this.push.scheduleApproval(approval);
    this.broadcastInbox(approval.botId);
    return approval;
  }

  async getApproval(id: string): Promise<ApprovalRecord | null> {
    if (this.failNextApprovalReads > 0) {
      this.failNextApprovalReads -= 1;
      throw new Error("temporary approval read failure");
    }
    return this.store.getApproval(id);
  }

  /** Test hook: fail the next N approval reads without deleting anything. */
  failNextApprovalReadsForTests(count: number): void {
    this.failNextApprovalReads = Math.max(0, Math.floor(count));
  }

  async listApprovals(
    filter: {
      runId?: string;
      status?: ApprovalStatus;
      botId?: string;
      sessionId?: string;
      connectorId?: string;
    } = {},
  ): Promise<ApprovalRecord[]> {
    return this.store.listApprovals(filter);
  }

  /**
   * Reads both approvals and secret requests for a session in one RPC.
   * Each side is isolated in its own try/catch so a single-side read failure
   * never throws: the failed side is `[]` with `partial: true`, while the
   * other side is still returned.
   */
  async getSessionPending(sessionId: string): Promise<SessionPending> {
    if (this.sessionPendingDelayMs > 0) {
      // Test hook: lets an event commit while getHistory awaits this RPC.
      await new Promise((resolve) => setTimeout(resolve, this.sessionPendingDelayMs));
    }
    let partial = false;
    let approvals: ApprovalRecord[] = [];
    try {
      approvals = this.store.listApprovals({ sessionId });
    } catch {
      partial = true;
    }
    let secretRequests: ApiSecretRequest[] = [];
    try {
      secretRequests = this.secrets.listRequests({ sessionId });
    } catch {
      partial = true;
    }
    return { approvals, secretRequests, partial };
  }

  async resolveApproval(
    id: string,
    input: Parameters<HubStore["resolveApproval"]>[1],
  ): Promise<ApprovalRecord> {
    const resolved = this.store.resolveApproval(id, input);
    this.push.dropApproval(id);
    this.broadcastInbox(resolved.botId);
    if (resolved.kind === "step") {
      try {
        const stub = this.env.BOT.get(this.env.BOT.idFromName(resolved.botId)) as unknown as {
          applyApprovalDecision(botId: string, approvalId: string): Promise<void>;
        };
        this.ctx.waitUntil(
          stub.applyApprovalDecision(resolved.botId, resolved.id).catch(() => undefined),
        );
      } catch {
        // Bot reconciliation on next startup also wakes resolved step approvals.
      }
    }
    return resolved;
  }

  /** The owner's current message orders this step: see `HubStore.grantStepFromOwnerWords`. */
  async grantStepFromOwnerWords(
    input: Parameters<HubStore["grantStepFromOwnerWords"]>[0],
  ): Promise<ApprovalRecord | null> {
    return this.store.grantStepFromOwnerWords(input);
  }

  /** Auto-grants a step approval when the bot's live Outlaw mode is on. */
  async grantStepFromOutlawMode(
    input: Parameters<HubStore["grantStepFromOutlawMode"]>[0],
  ): Promise<ApprovalRecord | null> {
    return this.store.grantStepFromOutlawMode(input);
  }

  /** Auto-approves a connector `ask` tool call when the bot's live Outlaw mode is on. */
  async createConnectorOutlawApproval(
    input: Parameters<HubStore["createConnectorOutlawApproval"]>[0],
  ): Promise<ApprovalRecord | null> {
    return this.store.createConnectorOutlawApproval(input);
  }

  /** The app whose last look in this run has the button `target`, by the computer's own word. */
  async appOfStep(input: {
    botId: string;
    runId: string;
    machineId: string;
    kind: StepKind;
    target: string;
  }): Promise<{ app: string; always: boolean } | null> {
    const wanted = normalizeLabel(input.target);
    const looks = this.store
      .listScreenLooks(input.machineId, input.runId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const look of looks) {
      const matched = JSON.parse(look.matchedJson) as MatchedScreenElement[];
      const found = matched.some(
        (element) => element.kinds.includes(input.kind) && normalizeLabel(element.label) === wanted,
      );
      if (!found) continue;
      const { appName: app } = look;
      const { botId, machineId, kind } = input;
      if (!app) return null;
      return { app, always: this.store.isStepAlwaysAllowed({ botId, machineId, app, kinds: [kind] }) };
    }
    return null;
  }

  async listStepRules(botId: string): Promise<ApiStepRule[]> {
    return this.store.listStepRules(botId);
  }

  async removeStepRule(botId: string, rule: ApiStepRule): Promise<ApiStepRule[]> {
    return this.store.removeStepRule(botId, rule);
  }

  /** Idempotent cancel for step approvals so abort/stop never throws an RPC error. */
  async cancelStepApproval(id: string, resolvedAt?: number): Promise<ApprovalRecord | null> {
    const current = this.store.getApproval(id);
    if (!current || current.status !== "pending") return null;
    try {
      const resolved = this.store.resolveApproval(id, { status: "cancelled", resolvedAt });
      this.push.dropApproval(id);
      this.broadcastInbox(resolved.botId);
      return resolved;
    } catch {
      return null;
    }
  }

  /** An allow from before passkeys never runs; this records that it is closed. */
  async closeUnprovenApproval(id: string): Promise<ApprovalRecord | null> {
    return this.store.closeUnprovenApproval(id);
  }

  async beginApproval(input: Parameters<PasskeyProofService["beginApproval"]>[0]) {
    return this.outcome(() => this.proofs.beginApproval(input));
  }

  /** The one way to answer an approval. An allow needs a valid proof. */
  async decideApproval(
    input: Parameters<PasskeyProofService["decide"]>[0],
  ): Promise<HubOutcome<ApprovalRecord>> {
    return this.outcome(() => this.#decideApproval(input));
  }

  async #decideApproval(
    input: Parameters<PasskeyProofService["decide"]>[0],
  ): Promise<ApprovalRecord> {
    const resolved = await this.proofs.decide(input);
    this.push.dropApproval(resolved.id);
    this.broadcastInbox(resolved.botId);
    return resolved;
  }

  // -------------------------------------------------------------------------
  // Web Push
  // -------------------------------------------------------------------------

  async getPushConfig(
    deviceId: string,
    origin: string,
    endpoint?: string | null,
  ): Promise<ApiPushConfig> {
    return this.push.getConfig({ deviceId, origin, endpoint });
  }

  async savePushSubscription(
    deviceId: string,
    subscription: ApiPushSubscription,
    origin: string,
  ): Promise<ApiPushConfig> {
    return this.push.saveSubscription({ deviceId, subscription, origin });
  }

  removePushSubscription(deviceId: string, endpoint: string): ApiPushConfig {
    return endpoint
      ? this.push.removeSubscription(deviceId, endpoint)
      : this.push.removeAllForDevice(deviceId);
  }

  async sendTestPush(deviceId: string, origin: string): Promise<ApiPushTestResult> {
    return this.push.sendTest({ deviceId, origin });
  }

  // -------------------------------------------------------------------------
  // Remote connectors (Part of #13)
  // -------------------------------------------------------------------------

  async listConnectors(): Promise<ReturnType<ConnectorService["listConnectors"]>> {
    return this.connectors.listConnectors();
  }

  async getConnector(id: string): Promise<ReturnType<ConnectorService["getConnector"]>> {
    return this.connectors.getConnector(id);
  }

  private connectorUpdateState(id: string) {
    const current = this.connectorStore.getConnector(id);
    if (!current) {
      throw new HubError("connector_not_found", `connector ${id} does not exist`);
    }
    return {
      id: current.id,
      name: current.name,
      url: current.url,
      authKind: current.authKind,
      headerName: current.headerName,
      isBotEnabled: (botId: string) => this.connectorStore.isBotConnectorEnabled(id, botId),
    };
  }

  /**
   * Computes the exact change digest for an access-change challenge request.
   * Returns `{ widens: false }` if the change matches current Hub state or
   * only tightens access (so no passkey prompt is issued).
   */
  private async digestForAccessChange(
    change: unknown,
  ): Promise<{ widens: false } | { widens: true; digest: string }> {
    const raw = (change && typeof change === "object" ? change : {}) as Record<string, unknown>;
    const serverKey = this.env.SESSION_SIGNING_KEY;
    switch (raw.kind) {
      case "pairing-code":
        return { widens: true, digest: await accessChangeDigest(pairingCodeSpec()) };
      case "device-invite":
      case "data-export":
        if (!this.store.ownerActionNeedsPasskey()) return { widens: false };
        return { widens: true, digest: await accessChangeDigest(ownerActionSpec(raw.kind)) };
      case "connector-create": {
        const token = normalizeConnectorToken(raw);
        const enableBotId = normalizeTrimmedField(raw.enableBotId);
        const spec = await connectorCreateChangeSpec(
          {
            name: typeof raw.name === "string" ? raw.name : "",
            url: typeof raw.url === "string" ? raw.url : "",
            authKind: raw.authKind ?? "none",
            ...(token !== undefined ? { token } : {}),
            ...(typeof raw.headerName === "string" ? { headerName: raw.headerName } : {}),
            ...(typeof raw.headerValue === "string" ? { headerValue: raw.headerValue } : {}),
            ...(enableBotId !== undefined ? { enableBotId } : {}),
          },
          serverKey,
        );
        return { widens: true, digest: await accessChangeDigest(spec) };
      }
      case "connector-update": {
        const id = typeof raw.connectorId === "string" ? raw.connectorId : "";
        if (!id) throw new HubError("connector_invalid", "invalid connector id");
        const patch: ConnectorUpdatePatch = {};
        if (Object.hasOwn(raw, "name") && typeof raw.name === "string") patch.name = raw.name;
        if (Object.hasOwn(raw, "url") && typeof raw.url === "string") patch.url = raw.url;
        if (Object.hasOwn(raw, "authKind")) patch.authKind = raw.authKind;
        const token = normalizeConnectorToken(raw);
        if (token !== undefined) {
          patch.token = token;
        }
        if (Object.hasOwn(raw, "headerName") && typeof raw.headerName === "string") {
          patch.headerName = raw.headerName;
        }
        if (
          Object.hasOwn(raw, "headerValue") &&
          typeof raw.headerValue === "string" &&
          raw.headerValue !== ""
        ) {
          patch.headerValue = raw.headerValue;
        }
        const enableBotId = normalizeTrimmedField(raw.enableBotId);
        if (enableBotId !== undefined) {
          patch.enableBotId = enableBotId;
        }
        const evaluated = await evaluateConnectorUpdate(
          this.connectorUpdateState(id),
          patch,
          serverKey,
        );
        if (!evaluated.widens) return { widens: false };
        return { widens: true, digest: await accessChangeDigest(evaluated.spec) };
      }
      case "connector-bot-enable": {
        const connectorId = typeof raw.connectorId === "string" ? raw.connectorId : "";
        const botId = typeof raw.botId === "string" ? raw.botId : "";
        if (!connectorId || !botId) {
          throw new HubError("connector_invalid", "invalid connector or bot id");
        }
        if (!this.connectorStore.getConnector(connectorId)) {
          throw new HubError("connector_not_found", `connector ${connectorId} does not exist`);
        }
        if (!this.connectorStore.botExists(botId)) {
          throw new HubError("bot_not_found", `bot ${botId} does not exist`);
        }
        if (this.connectorStore.isBotConnectorEnabled(connectorId, botId)) {
          return { widens: false };
        }
        return {
          widens: true,
          digest: await accessChangeDigest(
            connectorBotEnableSpec(
              connectorId,
              botId,
              this.connectors.readToolNames(connectorId, raw.readTools),
            ),
          ),
        };
      }
      case "connector-read-tools": {
        const connectorId = typeof raw.connectorId === "string" ? raw.connectorId : "";
        const botId = typeof raw.botId === "string" ? raw.botId : "";
        const checked = this.readToolsChange(connectorId, botId, raw.readTools);
        if (!checked.widens) return { widens: false };
        return {
          widens: true,
          digest: await accessChangeDigest(
            connectorReadToolsSpec(connectorId, botId, checked.readTools),
          ),
        };
      }
      case "connector-tool-policy": {
        const connectorId = typeof raw.connectorId === "string" ? raw.connectorId : "";
        const botId = typeof raw.botId === "string" ? raw.botId : "";
        const toolName = typeof raw.toolName === "string" ? raw.toolName : "";
        if (!connectorId || !botId || !toolName) {
          throw new HubError("connector_invalid", "invalid connector, bot or tool name");
        }
        if (!this.connectorStore.getConnector(connectorId)) {
          throw new HubError("connector_not_found", `connector ${connectorId} does not exist`);
        }
        if (!this.connectorStore.botExists(botId)) {
          throw new HubError("bot_not_found", `bot ${botId} does not exist`);
        }
        if (!this.connectorStore.getConnectorTool(connectorId, toolName)) {
          throw new HubError(
            "connector_tool_not_found",
            `connector tool '${toolName}' does not exist`,
          );
        }
        if (this.connectorStore.getBotConnectorToolPolicy(connectorId, botId, toolName) === "allow") {
          return { widens: false };
        }
        return {
          widens: true,
          digest: await accessChangeDigest(connectorToolPolicySpec(connectorId, botId, toolName)),
        };
      }
      case "connector-sign-in": {
        const connectorId = typeof raw.connectorId === "string" ? raw.connectorId : "";
        if (!connectorId) throw new HubError("connector_invalid", "invalid connector id");
        const connector = this.connectorStore.getConnector(connectorId);
        if (!connector) {
          throw new HubError("connector_not_found", `connector ${connectorId} does not exist`);
        }
        return {
          widens: true,
          digest: await accessChangeDigest(connectorSignInSpec(connectorId, connector.url)),
        };
      }
      case "outlaw-mode": {
        const botId = typeof raw.botId === "string" ? raw.botId : "";
        if (!botId) throw new HubError("bot_not_found", "bot id is required");
        const bot = this.store.getBot(botId);
        if (!bot) throw new HubError("bot_not_found", `bot ${botId} does not exist`);
        if (bot.outlawMode) return { widens: false };
        return {
          widens: true,
          digest: await accessChangeDigest(outlawModeSpec(botId)),
        };
      }
      case "secret-fulfil": {
        const requestId = typeof raw.requestId === "string" ? raw.requestId : "";
        const values = (raw.values && typeof raw.values === "object" ? raw.values : {}) as Record<
          string,
          unknown
        >;
        return this.secrets.accessChangeDigestForFulfil(requestId, {
          values: {
            ...(typeof values.secret === "string" ? { secret: values.secret } : {}),
            ...(typeof values.modelId === "string" ? { modelId: values.modelId } : {}),
          },
          confirmOverwrite: false,
        });
      }
      case "secret-replace": {
        const kind = typeof raw.secretKind === "string" ? raw.secretKind : "";
        const id = typeof raw.secretId === "string" ? raw.secretId : "";
        return this.secrets.accessChangeDigestForReplace(kind, id, { value: raw.value });
      }
      default:
        throw new HubError("connector_invalid", "unknown access change");
    }
  }

  async beginAccessChange(input: {
    deviceId: string;
    change: unknown;
    delegationId?: string;
    site: WebAuthnConfig;
  }): Promise<HubOutcome<AccessChangeOptionsResult>> {
    return this.outcome(async () => {
      const evaluated = await this.digestForAccessChange(input.change);
      if (!evaluated.widens) return { mode: "free" as const };
      return this.proofs.beginAccessChange({
        deviceId: input.deviceId,
        changeDigest: evaluated.digest,
        ...(input.delegationId ? { delegationId: input.delegationId } : {}),
        site: input.site,
      });
    });
  }

  async createConnector(
    input: ConnectorCreateInput,
    auth: AccessProofInput,
  ): Promise<HubOutcome<Awaited<ReturnType<ConnectorService["createConnector"]>>>> {
    return this.outcome(async () => {
      const spec = await connectorCreateChangeSpec(input, this.env.SESSION_SIGNING_KEY);
      const expectedDigest = await accessChangeDigest(spec);
      const proof = await this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest: expectedDigest,
        proof: auth.proof,
        site: auth.site,
      });
      return this.connectors.createConnector(input, proof, expectedDigest);
    });
  }

  async updateConnector(
    id: string,
    patch: ConnectorUpdatePatch,
    auth: AccessProofInput,
  ): Promise<HubOutcome<Awaited<ReturnType<ConnectorService["updateConnector"]>>>> {
    return this.outcome(async () => {
      const evaluated = await evaluateConnectorUpdate(
        this.connectorUpdateState(id),
        patch,
        this.env.SESSION_SIGNING_KEY,
      );
      if (!evaluated.widens) {
        return this.connectors.updateConnector(id, patch, null, null);
      }
      const expectedDigest = await accessChangeDigest(evaluated.spec);
      const proof = await this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest: expectedDigest,
        proof: auth.proof,
        site: auth.site,
      });
      return this.connectors.updateConnector(id, patch, proof, expectedDigest);
    });
  }

  async deleteConnector(id: string): Promise<boolean> {
    return this.connectors.deleteConnector(id);
  }

  async refreshConnector(
    id: string,
    baseUrl?: string,
  ): Promise<Awaited<ReturnType<ConnectorService["refreshConnector"]>>> {
    return this.connectors.refreshConnector(id, baseUrl);
  }

  async beginConnectorSignIn(
    id: string,
    auth: AccessProofInput,
    baseUrl?: string,
  ): Promise<HubOutcome<Awaited<ReturnType<ConnectorService["beginSignIn"]>>>> {
    return this.outcome(async () => {
      if (!this.connectorStore.getConnector(id)) {
        throw new HubError("connector_not_found", `connector ${id} does not exist`);
      }
      const resolvedBase = baseUrl?.replace(/\/+$/, "") ||
        (this.env.PUBLIC_HOST?.trim() ? `https://${this.env.PUBLIC_HOST.trim()}` : null);
      if (!resolvedBase) {
        throw new HubError(
          "connector_sign_in_unavailable",
          "Sign-in needs the tinybots HTTPS address.",
        );
      }
      const connector = this.connectorStore.getConnector(id);
      if (!connector) {
        throw new HubError("connector_not_found", `connector ${id} does not exist`);
      }
      const expectedDigest = await accessChangeDigest(connectorSignInSpec(id, connector.url));
      const proof = await this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest: expectedDigest,
        proof: auth.proof,
        site: auth.site,
      });
      return this.connectors.beginSignIn(
        id,
        auth.deviceId,
        baseUrl,
        proof,
        expectedDigest,
        connector.url,
      );
    });
  }

  async completeConnectorSignIn(
    input: Parameters<ConnectorService["completeSignIn"]>[0],
  ): Promise<Awaited<ReturnType<ConnectorService["completeSignIn"]>>> {
    return this.connectors.completeSignIn(input);
  }

  async signOutConnector(id: string): Promise<Awaited<ReturnType<ConnectorService["signOut"]>>> {
    return this.connectors.signOut(id);
  }

  private readToolsChange(
    connectorId: string,
    botId: string,
    raw: unknown,
  ): { widens: boolean; readTools: string[] } {
    if (!this.connectorStore.getConnector(connectorId)) {
      throw new HubError("connector_not_found", `connector ${connectorId} does not exist`);
    }
    if (!this.connectorStore.botExists(botId)) {
      throw new HubError("bot_not_found", `bot ${botId} does not exist`);
    }
    const readTools = this.connectors.readToolNames(connectorId, raw);
    return {
      readTools,
      widens: readTools.some(
        (name) =>
          this.connectorStore.getBotConnectorToolPolicy(connectorId, botId, name) === "ask",
      ),
    };
  }

  /** "Allow all read-only tools" for a connector that a bot already uses. */
  async allowConnectorReadTools(
    connectorId: string,
    botId: string,
    rawReadTools: unknown,
    auth: AccessProofInput,
  ): Promise<HubOutcome<ReturnType<ConnectorService["allowReadTools"]>>> {
    return this.outcome(async () => {
      const { widens, readTools } = this.readToolsChange(connectorId, botId, rawReadTools);
      if (!widens) return this.connectors.getConnector(connectorId);
      const expectedDigest = await accessChangeDigest(
        connectorReadToolsSpec(connectorId, botId, readTools),
      );
      const proof = await this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest: expectedDigest,
        proof: auth.proof,
        site: auth.site,
      });
      return this.connectors.allowReadTools(connectorId, botId, readTools, proof, expectedDigest);
    });
  }

  async setConnectorBotEnabled(
    connectorId: string,
    botId: string,
    enabled: boolean,
    auth: AccessProofInput,
    rawReadTools?: unknown,
  ): Promise<HubOutcome<ReturnType<ConnectorService["setBotEnabled"]>>> {
    return this.outcome(async () => {
      if (!this.connectorStore.getConnector(connectorId)) {
        throw new HubError("connector_not_found", `connector ${connectorId} does not exist`);
      }
      if (!this.connectorStore.botExists(botId)) {
        throw new HubError("bot_not_found", `bot ${botId} does not exist`);
      }
      const wasEnabled = this.connectorStore.isBotConnectorEnabled(connectorId, botId);
      if (!enabled || wasEnabled) {
        return this.connectors.setBotEnabled(connectorId, botId, enabled, null, null);
      }
      const readTools = this.connectors.readToolNames(connectorId, rawReadTools);
      const expectedDigest = await accessChangeDigest(
        connectorBotEnableSpec(connectorId, botId, readTools),
      );
      const proof = await this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest: expectedDigest,
        proof: auth.proof,
        site: auth.site,
      });
      return this.connectors.setBotEnabled(
        connectorId,
        botId,
        enabled,
        proof,
        expectedDigest,
        readTools,
      );
    });
  }

  async setConnectorToolPolicy(
    connectorId: string,
    botId: string,
    toolName: string,
    policy: unknown,
    auth: AccessProofInput,
  ): Promise<HubOutcome<ReturnType<ConnectorService["setToolPolicy"]>>> {
    return this.outcome(async () => {
      if (policy !== "off" && policy !== "ask" && policy !== "allow") {
        throw new HubError("connector_invalid", "tool policy must be off, ask, or allow");
      }
      if (!this.connectorStore.getConnector(connectorId)) {
        throw new HubError("connector_not_found", `connector ${connectorId} does not exist`);
      }
      if (!this.connectorStore.botExists(botId)) {
        throw new HubError("bot_not_found", `bot ${botId} does not exist`);
      }
      if (!this.connectorStore.getConnectorTool(connectorId, toolName)) {
        throw new HubError(
          "connector_tool_not_found",
          `connector tool '${toolName}' does not exist`,
        );
      }
      const currentPolicy = this.connectorStore.getBotConnectorToolPolicy(
        connectorId,
        botId,
        toolName,
      );
      if (policy !== "allow" || currentPolicy === "allow") {
        return this.connectors.setToolPolicy(connectorId, botId, toolName, policy, null, null);
      }
      const expectedDigest = await accessChangeDigest(
        connectorToolPolicySpec(connectorId, botId, toolName),
      );
      const proof = await this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest: expectedDigest,
        proof: auth.proof,
        site: auth.site,
      });
      return this.connectors.setToolPolicy(
        connectorId,
        botId,
        toolName,
        policy,
        proof,
        expectedDigest,
      );
    });
  }

  async listConnectorToolsForBot(
    botId: string,
  ): Promise<ReturnType<ConnectorService["listToolsForBot"]>> {
    return this.connectors.listToolsForBot(botId);
  }

  async getConnectorToolAccess(input: {
    connectorId: string;
    botId: string;
    toolName: string;
  }): Promise<ReturnType<ConnectorService["getToolAccess"]>> {
    return this.connectors.getToolAccess(input.connectorId, input.botId, input.toolName);
  }

  async callConnectorTool(
    input: Parameters<ConnectorService["callTool"]>[0],
  ): Promise<Awaited<ReturnType<ConnectorService["callTool"]>>> {
    return this.connectors.callTool(input);
  }

  async cancelConnectorCall(callId: string): Promise<void> {
    this.connectors.cancelCall(callId);
  }

  // -------------------------------------------------------------------------
  // Secret requests and Settings → Secrets
  // -------------------------------------------------------------------------

  async createSecretRequest(input: SecretRequestInput): Promise<CreateSecretRequestResult> {
    const result = await this.secrets.createRequest(input);
    if (result.ok) this.broadcastInbox(input.botId);
    return result;
  }

  async getSecretRequest(id: string): Promise<ApiSecretRequest | null> {
    return this.secrets.getRequest(id);
  }

  async listSecretRequests(filter: { sessionId?: string; pending?: boolean }): Promise<ApiSecretRequest[]> {
    return this.secrets.listRequests(filter);
  }

  async fulfilSecretRequest(
    id: string,
    input: ApiSecretFulfilRequest,
    auth: AccessProofInput,
    baseUrl?: string,
  ): Promise<SecretWriteResult> {
    const result = await this.secrets.fulfil(id, input, auth.deviceId, baseUrl, (changeDigest) =>
      this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest,
        proof: auth.proof,
        site: auth.site,
      }),
    );
    if (result.ok) this.broadcastInbox(result.request.botId);
    return result;
  }

  async cancelSecretRequest(id: string): Promise<SecretWriteResult> {
    const result = await this.secrets.cancel(id);
    if (result.ok) this.broadcastInbox(result.request.botId);
    return result;
  }

  async claimSecretAutoContinue(id: string): Promise<boolean> {
    return this.secretRequests.claimAutoContinue(id);
  }

  async listSecrets(): Promise<ApiSecretList> {
    return {
      secrets: this.secrets.listSecrets(),
      requests: this.secrets.listRequests({ pending: true }),
    };
  }

  async replaceSecret(
    kind: string,
    id: string,
    input: Parameters<SecretService["replaceSecret"]>[2],
    auth: AccessProofInput,
    baseUrl?: string,
  ): Promise<Awaited<ReturnType<SecretService["replaceSecret"]>>> {
    return this.secrets.replaceSecret(kind, id, input, auth.deviceId, baseUrl, (changeDigest) =>
      this.proofs.verifyAccessChange({
        deviceId: auth.deviceId,
        changeDigest,
        proof: auth.proof,
        site: auth.site,
      }),
    );
  }

  async deleteSecret(kind: string, id: string, deviceId: string): Promise<boolean> {
    return this.secrets.deleteSecret(kind, id, deviceId);
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  async createAction(input: Parameters<HubStore["createAction"]>[0]): Promise<ActionRecord> {
    return this.store.createAction(input);
  }

  async getAction(callId: string): Promise<ActionRecord | null> {
    return this.store.getAction(callId);
  }

  async updateAction(
    callId: string,
    patch: Parameters<HubStore["updateAction"]>[1],
  ): Promise<ActionRecord> {
    return this.store.updateAction(callId, patch);
  }

  async listActions(filter: Parameters<HubStore["listActions"]>[0] = {}): Promise<ActionRecord[]> {
    return this.store.listActions(filter);
  }

  // -------------------------------------------------------------------------
  // Usage records & settings
  // -------------------------------------------------------------------------

  async recordUsage(input: Parameters<HubStore["recordUsage"]>[0]): Promise<UsageRecord> {
    const record = this.store.recordUsage(input);
    {
      const current = this.store.listUsageReservations();
      const settings = this.usageSettings();
      const range = summaryDayRange(this.now(), settings.timeZone, 1);
      const next = current.filter(
        (reservation) =>
          reservation.runId !== input.runId &&
          reservation.updatedAt >= range.from &&
          reservation.updatedAt < range.tomorrow,
      );
      if (next.length !== current.length) this.store.saveUsageReservations(next);
    }
    try {
      const settings = this.usageSettings();
      if (settings.dailyLimit) {
        const range = summaryDayRange(record.createdAt, settings.timeZone, 1);
        const dayRecords = this.store.listUsage({
          from: range.from,
          to: range.tomorrow,
        });
        for (const crossed of evaluateDailyLimit(dayRecords, settings, record.createdAt)) {
          this.store.createUsageNotice({
            dayLocal: crossed.day,
            timezone: settings.timeZone,
            level: crossed.level,
            threshold: crossed.threshold,
            kind: crossed.kind,
            usedAmount: crossed.used,
            limitAmount: crossed.limit,
            createdAt: record.createdAt,
          });
        }
      }
    } catch {
      // Usage accounting and soft-limit notices must never fail a run.
    }
    return record;
  }

  private usageSettings(): StoredUsageSettings {
    const stored = this.store.getSetting(USAGE_SETTINGS_KEY);
    if (stored === null) return defaultUsageSettings();
    try {
      return normalizeUsageSettings(stored);
    } catch {
      return defaultUsageSettings();
    }
  }

  async getUsageSummary(
    input: { timeZone?: string; now?: number } = {},
  ): Promise<ApiUsageSummary> {
    if (input.timeZone !== undefined && !isValidTimeZone(input.timeZone)) {
      throw new HubError("invalid_setting", "timeZone must be a valid IANA time zone");
    }
    const settings = this.usageSettings();
    const now = input.now ?? this.now();
    const effectiveZone = input.timeZone ?? settings.timeZone;
    const range = summaryDayRange(now, effectiveZone, 30);
    const records = this.store.listUsage({ from: range.from, to: range.tomorrow });
    const todayKey = localDayKey(now, effectiveZone);
    const notices = this.store.listUsageNotices({ dayLocal: todayKey, unacknowledged: true });
    return buildUsageSummary({
      records,
      bots: this.store.listBots(),
      settings,
      timeZone: effectiveZone,
      now,
      notices,
    });
  }

  async saveUsageSettings(patch: ApiUsageSettingsPatch): Promise<StoredUsageSettings> {
    const current = this.usageSettings();
    const merged = mergeUsageSettings(current, patch);
    this.store.setSetting(USAGE_SETTINGS_KEY, merged);
    return merged;
  }

  async getUsageSettings(): Promise<StoredUsageSettings> {
    return this.usageSettings();
  }

  async getDailyLimitStatus(now = this.now()): Promise<ReturnType<typeof dailyLimitStatus>> {
    const settings = this.usageSettings();
    const range = summaryDayRange(now, settings.timeZone, 1);
    const records = this.store.listUsage({ from: range.from, to: range.tomorrow });
    return dailyLimitStatus(records, settings, now);
  }

  /** Atomic admission check including usage claimed by active runs. */
  async checkDailyLimitCapacity(now = this.now()): Promise<DailyUsageCheck> {
    const settings = this.usageSettings();
    const range = summaryDayRange(now, settings.timeZone, 1);
    const records = this.store.listUsage({ from: range.from, to: range.tomorrow });
    const reservations = this.store
      .listUsageReservations()
      .filter((item) => item.updatedAt >= range.from && item.updatedAt < range.tomorrow);
    return evaluateDailyLimitWithReservations(records, reservations, settings, now);
  }

  /**
   * Reserve estimated budget when a chat is admitted, so parallel chats cannot
   * all spend the same remaining daily budget before their ceiling checks.
   * The estimate is clamped to the remaining budget; a zero remaining budget is
   * refused. The reservation is later replaced by actual usage on ceiling
   * checks and removed/settled by recordUsage or releaseUsageReservation.
   */
  async admitDailyUsage(input: {
    runId: string;
    botId: string;
    now?: number;
  }): Promise<DailyUsageCheck> {
    const settings = this.usageSettings();
    const now = input.now ?? this.now();
    const current = this.store.listUsageReservations();
    if (!settings.hardStop || !settings.dailyLimit) {
      const next = current.filter((item) => item.runId !== input.runId);
      if (next.length !== current.length) this.store.saveUsageReservations(next);
      return {
        allowed: true,
        hardStop: settings.hardStop,
        kind: settings.dailyLimit?.kind ?? null,
        limitAmount: settings.dailyLimit?.amount ?? null,
        used: 0,
        hasCost: false,
      };
    }
    const range = summaryDayRange(now, settings.timeZone, 1);
    const currentDay = current.filter(
      (item) => item.updatedAt >= range.from && item.updatedAt < range.tomorrow,
    );
    const previous = currentDay.find((item) => item.runId === input.runId);
    const others = currentDay.filter((item) => item.runId !== input.runId);
    const records = this.store.listUsage({ from: range.from, to: range.tomorrow });
    const totals = computeUsageTotals(records, settings.prices);
    const limit = settings.dailyLimit;
    const base = { hardStop: true, kind: limit.kind, limitAmount: limit.amount };
    if (limit.kind === "tokens") {
      const reservedTokens = others.reduce((sum, item) => sum + item.tokens, 0);
      const used = totals.totalTokens + reservedTokens;
      const hasCost = totals.hasCost || others.some((item) => item.hasCost);
      if (previous) {
        const next = [...others, previous];
        this.store.saveUsageReservations(next);
        return { ...base, allowed: true, used: used + previous.tokens, hasCost };
      }
      const remaining = limit.amount - used;
      if (remaining <= 0) {
        this.store.saveUsageReservations(others);
        return { ...base, allowed: false, used, hasCost };
      }
      const estimate = Math.min(
        DEFAULT_ADMISSION_TOKEN_ESTIMATE,
        Math.max(1, Math.floor(remaining)),
      );
      const reservation: UsageReservationRecord = {
        runId: input.runId,
        botId: input.botId,
        tokens: estimate,
        costUsd: null,
        hasCost: false,
        estimated: true,
        updatedAt: now,
      };
      this.store.saveUsageReservations([...others, reservation]);
      return { ...base, allowed: true, used: used + estimate, hasCost };
    }
    const reservedCost = others.reduce(
      (sum, item) => sum + (item.hasCost && item.costUsd !== null ? item.costUsd : 0),
      0,
    );
    const reservedHasCost = others.some(
      (item) => item.hasCost && item.costUsd !== null,
    );
    const usedCost = totals.costUsd + reservedCost;
    const hasCost = totals.hasCost || reservedHasCost;
    if (previous) {
      const next = [...others, previous];
      this.store.saveUsageReservations(next);
      const prevCost = previous.hasCost && previous.costUsd !== null ? previous.costUsd : 0;
      return { ...base, allowed: true, used: usedCost + prevCost, hasCost: hasCost || previous.hasCost };
    }
    const remaining = limit.amount - usedCost;
    if (remaining <= 0) {
      this.store.saveUsageReservations(others);
      return { ...base, allowed: false, used: usedCost, hasCost: hasCost || true };
    }
    const estimate = Math.min(
      DEFAULT_ADMISSION_COST_ESTIMATE_USD,
      Math.max(0.000001, remaining),
    );
    const reservation: UsageReservationRecord = {
      runId: input.runId,
      botId: input.botId,
      tokens: 0,
      costUsd: estimate,
      hasCost: true,
      estimated: true,
      updatedAt: now,
    };
    this.store.saveUsageReservations([...others, reservation]);
    return { ...base, allowed: true, used: usedCost + estimate, hasCost: true };
  }

  /**
   * Drop reservations for this bot that have no active or unsettled run.
   * `activeRunIds` is the set of run ids to keep (active runs plus terminal
   * runs whose usage snapshot has not been recorded yet).
   */
  async pruneUsageReservations(input: {
    botId: string;
    activeRunIds: readonly string[];
  }): Promise<void> {
    const current = this.store.listUsageReservations();
    const active = new Set(input.activeRunIds);
    const next = current.filter(
      (item) => item.botId !== input.botId || active.has(item.runId),
    );
    if (next.length !== current.length) this.store.saveUsageReservations(next);
  }

  /**
   * Atomically claim this run's cumulative usage against the daily hard stop.
   * Two concurrent chats are serialised by the Hub turn: the second sees the
   * first's reservation and cannot both pass the same remaining budget.
   */
  async reserveDailyUsage(input: {
    runId: string;
    botId: string;
    tokens: number;
    costUsd: number | null;
    now?: number;
  }): Promise<DailyUsageCheck> {
    const settings = this.usageSettings();
    const now = input.now ?? this.now();
    const range = summaryDayRange(now, settings.timeZone, 1);
    const all = this.store.listUsageReservations();
    const currentDay = all.filter(
      (item) => item.updatedAt >= range.from && item.updatedAt < range.tomorrow,
    );
    const others = currentDay.filter((item) => item.runId !== input.runId);
    const previous = currentDay.find((item) => item.runId === input.runId);
    const records = this.store.listUsage({ from: range.from, to: range.tomorrow });
    const costUsd =
      input.costUsd !== null && Number.isFinite(input.costUsd)
        ? Math.max(0, input.costUsd)
        : null;
    const requestedTokens = Math.max(
      0,
      Number.isFinite(input.tokens) ? Math.floor(input.tokens) : 0,
    );
    const check = evaluateDailyLimitWithReservations(records, others, settings, now, {
      tokens: requestedTokens,
      costUsd,
      hasCost: costUsd !== null,
    });
    // A run that already reserved this much usage has passed the budget gate
    // and may finish, even if another run later spent and recorded its own
    // already-consumed tokens before this run's final ceiling check.
    const coveredByPrevious =
      previous !== undefined &&
      !previous.estimated &&
      settings.hardStop &&
      settings.dailyLimit !== null &&
      (settings.dailyLimit.kind === "tokens"
        ? previous.tokens >= requestedTokens
        : costUsd === null ||
          (previous.hasCost && (previous.costUsd ?? 0) >= costUsd));
    const allowed = check.allowed || coveredByPrevious;
    const effectiveCheck = coveredByPrevious ? { ...check, allowed: true } : check;
    let next: UsageReservationRecord[];
    if (!settings.hardStop || !settings.dailyLimit) {
      next = others;
    } else if (allowed) {
      // A ceiling check only raises the hold: never drop below the admission
      // estimate until the run settles actual usage through recordUsage.
      const heldTokens = Math.max(requestedTokens, previous?.tokens ?? 0);
      const previousCost =
        previous?.hasCost && previous.costUsd !== null ? previous.costUsd : 0;
      const heldCostUsd =
        costUsd !== null || previous?.hasCost === true
          ? Math.max(costUsd ?? 0, previousCost)
          : null;
      next = [
        ...others,
        {
          runId: input.runId,
          botId: input.botId,
          tokens: heldTokens,
          costUsd: heldCostUsd,
          hasCost: heldCostUsd !== null,
          estimated: false,
          updatedAt: now,
        },
      ];
    } else {
      // Keep the previous allowed reservation (if any); the rejected run is
      // stopping and will record its actual usage on finalize.
      next = previous ? [...others, previous] : others;
    }
    if (next.length !== all.length || allowed || !previous) {
      this.store.saveUsageReservations(next);
    }
    return effectiveCheck;
  }

  async releaseUsageReservation(runId: string): Promise<void> {
    const current = this.store.listUsageReservations();
    const next = current.filter((item) => item.runId !== runId);
    if (next.length !== current.length) this.store.saveUsageReservations(next);
  }

  async notifyRunOutcome(input: {
    botId: string;
    sessionId: string;
    runId: string;
    origin: Origin;
    outcome: "finished" | "failed" | "ceiling";
    reason?: string | null;
  }): Promise<void> {
    this.push.scheduleRunOutcome(input);
    this.pruneMachineCalls();
    await this.refreshAlarm().catch(() => undefined);
  }

  async setRunNotifications(enabled: boolean): Promise<boolean> {
    this.push.setRunNotifications(enabled);
    return this.push.runNotificationsEnabled();
  }

  async acknowledgeUsageNotices(ids: readonly string[]): Promise<number> {
    return this.store.acknowledgeUsageNotices(ids);
  }

  async listUsageNotices(
    filter: Parameters<HubStore["listUsageNotices"]>[0] = {},
  ): Promise<ReturnType<HubStore["listUsageNotices"]>> {
    return this.store.listUsageNotices(filter);
  }

  async exportPage(input: {
    kind: "bots" | "sessions" | "memories" | "routines" | "machine_notes";
    afterId: string | null;
    limit: number;
  }): Promise<unknown[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit)));
    switch (input.kind) {
      case "bots":
        return this.store.listBotsPage(input.afterId, limit);
      case "sessions":
        return this.store.listSessionsPage(input.afterId, limit);
      case "memories":
        return this.store.listMemoriesPage(input.afterId, limit);
      case "routines":
        return this.store.listRoutinesPage(input.afterId, limit);
      case "machine_notes":
        return this.store.listMachineNotesPage(input.afterId, limit);
    }
  }

  async listUsage(filter: Parameters<HubStore["listUsage"]>[0] = {}): Promise<UsageRecord[]> {
    return this.store.listUsage(filter);
  }

  async sumUsage(filter: Parameters<HubStore["sumUsage"]>[0] = {}): Promise<UsageSummary> {
    return this.store.sumUsage(filter);
  }

  async getSetting(key: string): Promise<unknown | null> {
    return this.store.getSetting(key);
  }

  async setSetting(key: string, value: unknown): Promise<void> {
    this.store.setSetting(key, value);
  }

  async deleteSetting(key: string): Promise<boolean> {
    return this.store.deleteSetting(key);
  }

  // -------------------------------------------------------------------------
  // Machine pairing, presence and WSS node connection
  // -------------------------------------------------------------------------

  async redeemPairingCode(input: PairingRedeemInput): Promise<PairingRedeemResult> {
    const now = Date.now();
    const record = this.store.getPairingCode(input.codeHash);
    if (!record) {
      return { ok: false, code: "pairing_code_not_found", error: "pairing code is invalid" };
    }
    if (record.usedAt !== null) {
      return { ok: false, code: "pairing_code_used", error: "pairing code was already used" };
    }
    if (record.expiresAt <= now) {
      return { ok: false, code: "pairing_code_expired", error: "pairing code has expired" };
    }

    const baseName = baseMachineName(input.hostname);
    let name = baseName;
    let suffix = 2;
    while (this.store.getMachineByName(name)) {
      name = machineNameWithSuffix(baseName, suffix);
      suffix += 1;
    }
    try {
      const paired = this.store.pairMachine({
        pairingCodeHash: input.codeHash,
        name,
        pubkey: input.pubkey,
        platform: input.platform,
        now,
      });
      const machine = this.store.approveMachine(paired.id);
      this.broadcastAppEvent({ type: "machines.changed", at: this.now() });
      return { ok: true, machine };
    } catch (error) {
      if (error instanceof HubError) {
        if (error.code === "machine_name_taken") {
          return { ok: false, code: "machine_name_taken", error: error.message };
        }
        if (error.code === "pairing_code_used") {
              return { ok: false, code: "pairing_code_used", error: "pairing code was already used" };
        }
        if (error.code === "pairing_code_expired") {
              return { ok: false, code: "pairing_code_expired", error: "pairing code has expired" };
        }
        if (error.code === "pairing_code_not_found") {
              return { ok: false, code: "pairing_code_not_found", error: "pairing code is invalid" };
        }
        return { ok: false, code: "invalid_request", error: error.message };
      }
      throw error;
    }
  }

  private getAppAttachment(ws: WebSocket): AppWsAttachment | null {
    const raw = ws.deserializeAttachment() as Partial<AppWsAttachment> | null;
    if (
      raw &&
      raw.kind === "app" &&
      typeof raw.deviceId === "string" &&
      typeof raw.connectionId === "string"
    ) {
      const unavailableBotIds = Array.isArray(raw.unavailableBotIds)
        ? [
            ...new Set(
              raw.unavailableBotIds.filter(
                (id): id is string => typeof id === "string" && id.length > 0,
              ),
            ),
          ].sort()
        : [];
      return {
        kind: "app",
        deviceId: raw.deviceId,
        connectionId: raw.connectionId,
        synced: raw.synced === true,
        ...(unavailableBotIds.length > 0 ? { unavailableBotIds } : {}),
        ...(unavailableBotIds.length === 0 && raw.hasUnavailableBots === true
          ? { hasUnavailableBots: true }
          : {}),
      };
    }
    return null;
  }

  private setAppAttachment(ws: WebSocket, att: AppWsAttachment): void {
    ws.serializeAttachment(att);
  }

  private getAttachment(ws: WebSocket): NodeWsAttachment {
    const raw = ws.deserializeAttachment() as NodeWsAttachment | null;
    if (
      raw &&
      typeof raw === "object" &&
      typeof raw.stage === "string" &&
      typeof raw.connectionId === "string" &&
      typeof raw.connectedAt === "number" &&
      typeof raw.lastHeartbeatAt === "number"
    ) {
      return raw;
    }
    return {
      stage: "awaiting_hello",
      connectionId: "unknown",
      connectedAt: 0,
      lastHeartbeatAt: 0,
    };
  }

  private setAttachment(ws: WebSocket, att: NodeWsAttachment): void {
    ws.serializeAttachment(att);
  }

  private lastHeardAt(ws: WebSocket, att: NodeWsAttachment): number {
    const auto = this.ctx.getWebSocketAutoResponseTimestamp(ws);
    return Math.max(att.lastHeartbeatAt, att.connectedAt, auto ? auto.getTime() : 0);
  }

  private findOnlineSocket(machineId: string, now = Date.now()): AuthenticatedSocket | null {
    let best: AuthenticatedSocket | null = null;
    for (const ws of this.ctx.getWebSockets("node")) {
      const att = this.getAttachment(ws);
      if (att.stage !== "authenticated" || att.machineId !== machineId) {
        continue;
      }
      if (ws.readyState !== 1) {
        continue;
      }
      const heardAt = this.lastHeardAt(ws, att);
      if (now - heardAt >= MACHINE_ONLINE_WINDOW_MS) {
        continue;
      }
      if (!best || heardAt > best.heardAt) {
        best = { ws, att, heardAt };
      }
    }
    return best;
  }

  private getMachinePresence(
    machine: MachineRecord,
    now = Date.now(),
  ): { online: boolean; lastSeen: number | null; droppedTools: number } {
    let lastSeen = machine.lastSeen;
    let online = false;
    let droppedTools = 0;
    for (const ws of this.ctx.getWebSockets("node")) {
      const att = this.getAttachment(ws);
      if (att.stage !== "authenticated" || att.machineId !== machine.id) {
        continue;
      }
      if (ws.readyState !== 1) {
        continue;
      }
      const heardAt = this.lastHeardAt(ws, att);
      if (lastSeen === null || heardAt > lastSeen) {
        lastSeen = heardAt;
      }
      if (now - heardAt < MACHINE_ONLINE_WINDOW_MS) {
        online = true;
        droppedTools = att.droppedTools ?? 0;
      }
    }
    if (lastSeen !== null && (machine.lastSeen === null || lastSeen > machine.lastSeen)) {
      try {
        this.store.touchMachine(machine.id, lastSeen);
      } catch {
        // Machine row disappeared; presence is still reported.
      }
    }
    return { online, lastSeen, droppedTools };
  }

  /**
   * Send computer presence once on the app stream. /api/machines stays the
   * authority for the full machine view; no per-bot fan-out is involved.
   */
  private queueMachineStatus(
    machineId: string,
    presence: { online: boolean; lastSeen: number | null },
  ): void {
    this.broadcastAppEvent({
      type: "machine.status",
      at: this.now(),
      machineId,
      online: presence.online,
      lastSeen: presence.lastSeen,
    });
  }

  private toMachineInfo(machine: MachineRecord): RpcMachineInfo {
    const presence = this.getMachinePresence(machine);
    const toolSet = machine.toolsHash ? this.store.getToolSet(machine.toolsHash) : null;
    const report = this.store.getMachineReport(machine.id);
    return {
      id: machine.id,
      name: machine.name,
      state: machine.state,
      pairingId: machine.pairingId,
      platform: machine.platform,
      bots: null,
      toolsHash: machine.toolsHash,
      toolsJson: JSON.stringify(toolSet?.tools ?? []),
      ...(presence.droppedTools > 0 ? { droppedTools: presence.droppedTools } : {}),
      paused: machine.paused,
      nodeVersion: machine.nodeVersion,
      online: presence.online,
      lastSeen: presence.lastSeen,
      screenLease: this.screenLeases.getLease(machine.id),
      createdAt: machine.createdAt,
      updatedAt: machine.updatedAt,
      update: this.updates.view(machine, this.releases.peek()),
      agentUsage: this.store.listMachineAgentUsage(machine.id, this.now()).map(
        ({ machineId: _machineId, ...entry }) => entry,
      ),
      ...(report ? { agents: report.agents } : {}),
      ...(report?.stats ? { systemStats: report.stats } : {}),
    };
  }

  /**
   * Aggregated read-only watchdog snapshot for every bot. Each Bot DO returns
   * only active run ids and a Works fingerprint; failed bots are omitted so a
   * transient RPC error never looks like a settled run.
   */
  async getRunStates(): Promise<ApiRunStatesSnapshot> {
    const bots = this.store.listBots();
    const settled = await Promise.allSettled(
      bots.map(async (bot) => {
        const stub = this.env.BOT.get(this.env.BOT.idFromName(bot.id)) as unknown as {
          getRunStates(botId: string): Promise<ApiBotRunStates>;
        };
        return await stub.getRunStates(bot.id);
      }),
    );
    const states: ApiBotRunStates[] = [];
    for (const entry of settled) {
      if (entry.status === "fulfilled" && entry.value && entry.value.botId) {
        states.push(entry.value);
      }
    }
    return { at: this.now(), bots: states };
  }

  /** Live read of running Works across all bots except `excludeBotId` (avoids DO re-entry). */
  async listRunningWorks(excludeBotId: string): Promise<ApiRunningWork[]> {
    const bots = this.store.listBots().filter((bot) => bot.id !== excludeBotId);
    if (bots.length === 0) return [];
    const settled = await Promise.allSettled(
      bots.map(async (bot) => {
        const stub = this.env.BOT.get(this.env.BOT.idFromName(bot.id)) as unknown as {
          listRunningWorksOnMachines(): Promise<ApiRunningWork[]>;
        };
        return await stub.listRunningWorksOnMachines();
      }),
    );
    const results: ApiRunningWork[] = [];
    for (const entry of settled) {
      if (entry.status === "fulfilled" && Array.isArray(entry.value)) {
        results.push(...entry.value);
      }
    }
    return results;
  }

  private expireMachineUpdates(): void {
    if (this.updates.expire().length > 0) this.broadcastMachinesChanged();
  }

  private broadcastMachinesChanged(): void {
    this.broadcastAppEvent({ type: "machines.changed", at: this.now() });
  }

  setReleaseFetcherForTests(fetcher: FeedFetcher): void {
    this.releases.fetcher = fetcher;
  }

  /**
   * Refresh the cached newest release if it is stale. Only the signed-in web
   * API calls this; bot and broker reads use the cached value.
   */
  async refreshRelease(): Promise<void> {
    this.expireMachineUpdates();
    await this.releases.current();
  }

  /**
   * Ask a computer to update. Reachable only from the signed-in web API: no bot
   * tool, run token or MCP route calls this. The frame says "update now" and
   * names the version the person saw; the app takes everything else from its
   * built-in signed feed.
   */
  async requestMachineUpdate(
    machineId: string,
    version: string,
  ): Promise<RequestMachineUpdateResult> {
    const refuse = (status: number, code: string, error: string): RequestMachineUpdateResult => ({
      ok: false,
      status,
      code,
      error,
    });
    const release = await this.releases.current();
    // No await from here on, so two requests cannot both start an update.
    this.expireMachineUpdates();
    const machine = this.store.getMachine(machineId);
    if (!machine || machine.state !== "active") {
      return refuse(404, "machine_not_found", "computer does not exist");
    }
    const row = this.updates.get(machineId);
    if (row && isActiveUpdatePhase(row.phase)) return { ok: true };
    const socket = this.findOnlineSocket(machineId);
    if (!socket) {
      return refuse(409, "machine_offline", "This computer is offline.");
    }
    if (row?.remote !== true) {
      return refuse(
        409,
        "remote_update_unsupported",
        "This computer cannot be updated from the web.",
      );
    }
    if (!release) {
      return refuse(503, "release_unknown", "Could not check for a newer version. Try again later.");
    }
    if (release.version !== version) {
      return refuse(
        409,
        "release_changed",
        `The newest version is now ${release.version}. Check it and try again.`,
      );
    }
    const current = this.updates.view(machine, release);
    if (!current.available || !machine.nodeVersion) {
      return refuse(409, "up_to_date", "There is no newer version for this computer.");
    }
    const requestId = `upd_${crypto.randomUUID()}`;
    this.updates.start({
      machineId,
      requestId,
      connectionId: socket.att.connectionId,
      version: release.version,
      fromVersion: machine.nodeVersion,
    });
    const frame: UpdateFrame = { t: "update", m: machineId, id: requestId, version: release.version };
    try {
      socket.ws.send(serializeFrame(frame));
    } catch {
      this.updates.job(machineId, {
        id: requestId,
        phase: "failed",
        error: "Could not reach this computer.",
      });
    }
    this.broadcastMachinesChanged();
    await this.refreshAlarm();
    return { ok: true };
  }

  async resetMachineAgentUsage(
    machineId: string,
    agentId: string,
  ): Promise<RequestMachineUpdateResult> {
    try {
      this.store.resetMachineAgentUsage(machineId, agentId, this.now());
      this.broadcastMachinesChanged();
      return { ok: true };
    } catch (error) {
      if (error instanceof HubError) {
        const status =
          error.code === "machine_not_found"
            ? 404
            : error.code === "machine_agent_invalid"
              ? 400
              : 409;
        return { ok: false, status, code: error.code, error: error.message };
      }
      return {
        ok: false,
        status: 500,
        code: "internal_error",
        error: "could not reset agent availability",
      };
    }
  }

  /**
   * Records a local-agent usage/limit signal observed directly by a Work run
   * without touching any Hub alarm.
   */
  async reportAgentUsageFromWork(
    machineId: string,
    entries: readonly AgentUsageEntry[],
  ): Promise<boolean> {
    try {
      const changed = this.store.upsertMachineAgentUsage(machineId, entries, this.now());
      if (changed) {
        this.broadcastMachinesChanged();
      }
      return changed;
    } catch {
      return false;
    }
  }

  async listMachineInfo(): Promise<RpcMachineInfo[]> {
    return this.store
      .listMachines()
      .filter((machine) => machine.state !== "revoked")
      .map((machine) => this.toMachineInfo(machine));
  }

  async getMachineInfo(machineId: string): Promise<RpcMachineInfo | null> {
    const machine = this.store.getMachine(machineId);
    if (!machine || machine.state === "revoked") {
      return null;
    }
    return this.toMachineInfo(machine);
  }

  private notifyAsyncResult(botId: string, callId: string): void {
    try {
      const stub = this.env.BOT.get(this.env.BOT.idFromName(botId)) as unknown as {
        deliverAsyncJob(callId: string): Promise<string>;
      };
      this.ctx.waitUntil(stub.deliverAsyncJob(callId).catch(() => undefined));
    } catch {
      // The Bot DO pulls the stored result on its next start if a signal is lost.
    }
  }

  /** Keeps a stored result within its limit: cut with a marker, never dropped. */
  private capResultForStorage(result: MachineCallResult): MachineCallResult {
    const encoder = new TextEncoder();
    // Escaping can make stored text much longer, so always measure the JSON.
    const size = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
    const limit = MAX_MACHINE_RESULT_BYTES;
    if (size(result) <= limit) return result;
    const limitKiB = limit / 1024;
    const marker = `\n[Output truncated to fit the ${limitKiB} KiB result limit.]`;
    const fit = (text: string, build: (text: string) => MachineCallResult): MachineCallResult => {
      let kept = text;
      let capped = build(`${kept}${marker}`);
      for (let bytes = size(capped); bytes > limit && kept.length > 0; bytes = size(capped)) {
        kept = kept.slice(0, Math.floor(kept.length * Math.min(0.95, limit / bytes)));
        // Never leave half of a surrogate pair at the cut.
        if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
        capped = build(`${kept}${marker}`);
      }
      return capped;
    };
    if (!result.ok) return fit(result.error, (error) => ({ ...result, error }));
    const { mcp, error, ...rest } = result;
    if (!mcp) return fit(error ?? "", (text) => ({ ...rest, error: text }));
    const raw = mcp.result as unknown;
    const record =
      raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    const text = Array.isArray(record?.content)
      ? record.content
          .map((block) => {
            const item = (block ?? {}) as Record<string, unknown>;
            if (item.type === "text" && typeof item.text === "string") return item.text;
            if (item.type === "image") {
              return `[image omitted: result exceeded the ${limitKiB} KiB storage limit]`;
            }
            return "";
          })
          .filter(Boolean)
          .join("\n")
      : JSON.stringify(raw ?? mcp.error ?? null);
    // Keep small extra fields; a big one (such as structuredContent) repeats the text.
    const { content: _content, ...extra } = record ?? {};
    const kept = size(extra) <= limit / 8 ? extra : record?.isError === true ? { isError: true } : {};
    const failed = raw === undefined && mcp.error !== undefined ? { isError: true } : {};
    return fit(text, (cut) => ({
      ...rest,
      ...(error !== undefined && size(error) <= limit / 8 ? { error } : {}),
      mcp: {
        jsonrpc: mcp.jsonrpc,
        id: mcp.id,
        result: { ...kept, ...failed, content: [{ type: "text", text: cut }] },
      } as unknown as MachineJsonRpcResponse,
    }));
  }

  private storeResultJson(result: MachineCallResult): string {
    return JSON.stringify(this.capResultForStorage(result));
  }

  private failureResult(
    machineId: string,
    callId: string,
    code: "unknown" | "timeout",
    error: string,
  ): MachineCallResult {
    return { ok: false, machineId, callId, code, error };
  }

  private hasSocketConnection(connectionId: string): boolean {
    for (const ws of this.ctx.getWebSockets("node")) {
      if (ws.readyState !== 1) continue;
      const att = this.getAttachment(ws);
      if (att.stage === "authenticated" && att.connectionId === connectionId) return true;
    }
    return false;
  }

  private schedulePendingTimer(pending: PendingCall): void {
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.deadlineAt === undefined) return;
    const delay = Math.max(0, pending.deadlineAt - Date.now());
    pending.timer = setTimeout(() => this.expirePendingCall(pending), delay);
  }

  private expirePendingCall(pending: PendingCall): void {
    if (this.pendingCalls.get(pending.callId) !== pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingCalls.delete(pending.callId);
    const live = this.findOnlineSocket(pending.machineId);
    if (live) {
      const cancel: CancelFrame = { t: "cancel", m: pending.machineId, id: pending.callId };
      try {
        live.ws.send(serializeFrame(cancel));
      } catch {
        // Socket may be closing.
      }
    }
    const gaveUpAt = waitingUntil(pending.connectionId);
    const result =
      gaveUpAt !== null && gaveUpAt <= Date.now()
        ? this.finishFailedPending(pending, "unknown", "machine did not reconnect in time")
        : this.finishFailedPending(pending, "timeout", "call deadline exceeded", "timeout");
    this.completeScreenInflight(pending.callId, false);
    pending.resolve(result);
    void this.refreshAlarm().catch(() => undefined);
  }

  private finishFailedPending(
    pending: PendingCall,
    code: "unknown" | "timeout",
    error: string,
    status = "unknown",
  ): MachineCallResult {
    const result = this.failureResult(pending.machineId, pending.callId, code, error);
    const stored = pending.async ? this.storeResultJson(result) : null;
    this.ctx.storage.sql.exec(
      "UPDATE machine_calls SET status = ?, result_json = ?, updated_at = ? WHERE call_id = ? AND status = 'dispatching'",
      status,
      stored,
      Date.now(),
      pending.callId,
    );
    if (pending.async) this.notifyAsyncResult(pending.botId, pending.callId);
    return result;
  }

  private failStaleMachineRows(
    column: "connection_id" | "machine_id" | "call_id",
    value: string,
    error: string,
    handled: ReadonlySet<string>,
  ): void {
    const rows = this.ctx.storage.sql
      .exec<{
        call_id: string;
        machine_id: string;
        bot_id: string;
        async: number;
      }>(
        `SELECT call_id, machine_id, bot_id, async FROM machine_calls
         WHERE ${column} = ? AND status = 'dispatching'`,
        value,
      )
      .toArray();
    for (const row of rows) {
      if (handled.has(row.call_id)) continue;
      const result = this.failureResult(row.machine_id, row.call_id, "unknown", error);
      const stored = row.async === 1 ? this.storeResultJson(result) : null;
      this.ctx.storage.sql.exec(
        "UPDATE machine_calls SET status = 'unknown', result_json = ?, updated_at = ? WHERE call_id = ? AND status = 'dispatching'",
        stored,
        Date.now(),
        row.call_id,
      );
      if (row.async === 1) this.notifyAsyncResult(row.bot_id, row.call_id);
    }
  }

  private failPendingCallsForConnection(connectionId: string, error: string): void {
    const handled = new Set<string>();
    for (const [callId, pending] of [...this.pendingCalls.entries()]) {
      if (pending.connectionId !== connectionId) {
        continue;
      }
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingCalls.delete(callId);
      const result = this.finishFailedPending(pending, "unknown", error);
      pending.resolve(result);
      handled.add(callId);
    }
    this.failStaleMachineRows("connection_id", connectionId, error, handled);
  }

  /**
   * The connection dropped. Commands, file work and agents on a node that keeps
   * them running wait for it to come back; every other call fails now.
   */
  private holdOrFailCallsForConnection(connectionId: string, error: string): void {
    if (connectionId.startsWith(KEEPS_CALLS_PREFIX)) {
      const rows = this.ctx.storage.sql
        .exec<{ call_id: string; machine_id: string; tool_name: string; async: number }>(
          `SELECT call_id, machine_id, tool_name, async FROM machine_calls
           WHERE connection_id = ? AND status = 'dispatching'`,
          connectionId,
        )
        .toArray();
      for (const row of rows) {
        const machine = this.store.getMachine(row.machine_id);
        const meta = machine ? this.screenToolMeta(machine, row.tool_name) : null;
        // After a Hub restart nobody waits for a plain call's answer any more.
        const wanted = row.async === 1 || this.pendingCalls.has(row.call_id);
        if (!meta?.known || meta.isScreen || !wanted) continue;
        this.moveCall(row.call_id, `${WAITING_PREFIX}${Date.now() + MACHINE_CALL_RECONNECT_MS}`);
      }
    }
    this.failPendingCallsForConnection(connectionId, error);
  }

  /** Ends one call whose outcome is not known. */
  private failCall(callId: string, error: string): void {
    const pending = this.pendingCalls.get(callId);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingCalls.delete(callId);
      pending.resolve(this.finishFailedPending(pending, "unknown", error));
    }
    this.failStaleMachineRows("call_id", callId, error, new Set());
  }

  private moveCall(callId: string, connectionId: string): void {
    this.ctx.storage.sql.exec(
      "UPDATE machine_calls SET connection_id = ? WHERE call_id = ? AND status = 'dispatching'",
      connectionId,
      callId,
    );
    const pending = this.pendingCalls.get(callId);
    if (pending) pending.connectionId = connectionId;
  }

  /** Gives waiting calls to the new connection and returns their ids. */
  private resumeWaitingCalls(machineId: string, connectionId: string): string[] {
    const ids = this.ctx.storage.sql
      .exec<{ call_id: string }>(
        `SELECT call_id FROM machine_calls
         WHERE machine_id = ? AND status = 'dispatching' AND connection_id LIKE '${WAITING_PREFIX}%'
         ORDER BY created_at ASC`,
        machineId,
      )
      .toArray()
      .map((row) => row.call_id);
    for (const callId of ids) this.moveCall(callId, connectionId);
    if (connectionId.startsWith(KEEPS_CALLS_PREFIX)) {
      // Back to each call's own deadline.
      if (ids.length > 0) this.restorePendingCalls();
      return ids;
    }
    // This app stops its calls when the connection drops.
    this.failPendingCallsForConnection(connectionId, "machine reconnected");
    return [];
  }

  private failPendingCallsForMachine(machineId: string, error: string): void {
    const handled = new Set<string>();
    for (const [callId, pending] of [...this.pendingCalls.entries()]) {
      if (pending.machineId !== machineId) {
        continue;
      }
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingCalls.delete(callId);
      const result = this.finishFailedPending(pending, "unknown", error);
      pending.resolve(result);
      handled.add(callId);
    }
    this.failStaleMachineRows("machine_id", machineId, error, handled);
  }

  /**
   * Rebuilds in-memory deadlines from machine_calls after a Hub restart,
   * hibernation or alarm. Expired rows get a stored failure and a Bot wake;
   * rows on dead connections fail immediately instead of waiting forever.
   */
  private restorePendingCalls(): void {
    const now = Date.now();
    this.holdCallsLeftByRestart();
    const rows = this.ctx.storage.sql
      .exec<{
        call_id: string;
        machine_id: string;
        connection_id: string;
        bot_id: string;
        tool_name: string;
        async: number;
        deadline_at: number | null;
        created_at: number;
      }>(
        `SELECT call_id, machine_id, connection_id, bot_id, tool_name, async, deadline_at, created_at
         FROM machine_calls WHERE status = 'dispatching' ORDER BY created_at ASC`,
      )
      .toArray();
    for (const row of rows) {
      const existing = this.pendingCalls.get(row.call_id);
      const waiting = waitingUntil(row.connection_id);
      const deadlineAt = Math.min(
        row.deadline_at ?? this.machineCallFallbackDeadline(row.created_at),
        waiting ?? Infinity,
      );
      const machine = this.store.getMachine(row.machine_id);
      const meta = machine
        ? this.screenToolMeta(machine, row.tool_name)
        : { known: false, isScreen: false, readonly: false };
      if (!meta.known || meta.isScreen) {
        this.screenLeases.seedInflightIfMissing(
          row.call_id,
          row.machine_id,
          deadlineAt,
        );
      }
      if (existing) {
        existing.connectionId = row.connection_id;
        if (existing.deadlineAt !== deadlineAt) {
          existing.deadlineAt = deadlineAt;
          this.schedulePendingTimer(existing);
        } else if (now < deadlineAt && !existing.timer) {
          this.schedulePendingTimer(existing);
        }
        if (now >= deadlineAt) {
          this.expirePendingCall(existing);
        }
        continue;
      }
      if (waiting === null && !this.hasSocketConnection(row.connection_id)) {
        const result = this.failureResult(
          row.machine_id,
          row.call_id,
          "unknown",
          "machine connection was lost while the call was in flight",
        );
        const stored = row.async === 1 ? this.storeResultJson(result) : null;
        this.ctx.storage.sql.exec(
          "UPDATE machine_calls SET status = 'unknown', result_json = ?, updated_at = ? WHERE call_id = ? AND status = 'dispatching'",
          stored,
          now,
          row.call_id,
        );
        if (row.async === 1) {
          this.notifyAsyncResult(row.bot_id, row.call_id);
        }
        continue;
      }
      const pending: PendingCall = {
        callId: row.call_id,
        machineId: row.machine_id,
        botId: row.bot_id,
        connectionId: row.connection_id,
        async: row.async === 1,
        deadlineAt,
        resolve: () => undefined,
      };
      this.pendingCalls.set(row.call_id, pending);
      if (now >= deadlineAt) this.expirePendingCall(pending);
      else this.schedulePendingTimer(pending);
    }
  }

  /** A restarted Hub has the rows of a dropped connection, but never saw it close. */
  private holdCallsLeftByRestart(): void {
    const connections = this.ctx.storage.sql
      .exec<{ connection_id: string }>(
        `SELECT DISTINCT connection_id FROM machine_calls
         WHERE status = 'dispatching' AND connection_id LIKE '${KEEPS_CALLS_PREFIX}%'`,
      )
      .toArray();
    for (const { connection_id } of connections) {
      if (this.hasSocketConnection(connection_id)) continue;
      this.holdOrFailCallsForConnection(
        connection_id,
        "machine connection was lost while the call was in flight",
      );
    }
  }

  private pruneMachineCalls(): void {
    try {
      const cutoff = Date.now() - MACHINE_CALL_RETENTION_MS;
      this.ctx.storage.sql.exec(
        "DELETE FROM machine_calls WHERE status <> 'dispatching' AND result_json IS NULL AND updated_at <= ?",
        cutoff,
      );
      this.store.pruneRunOutcomeNotifications(Date.now() - RUN_NOTIFICATION_RETENTION_MS);
    } catch {
      // Cleanup is best effort.
    }
  }

  /**
   * Tells the bot to put a Hub-recorded approval receipt on its live event
   * stream, so an open chat shows it without reloading history.
   */
  private publishApprovalResolved(botId: string, approvalId: string): void {
    try {
      const stub = this.env.BOT.get(this.env.BOT.idFromName(botId)) as unknown as {
        publishApprovalResolved(approvalId: string): Promise<void>;
      };
      this.ctx.waitUntil(stub.publishApprovalResolved(approvalId).catch(() => undefined));
    } catch {
      // History reload still shows the recorded approval.
    }
  }

  async callMachine(input: MachineCallInput): Promise<MachineCallResult> {
    return (await this.startMachineCall(input, false)) as MachineCallResult;
  }

  /** Starts a long node job and returns as soon as the call frame is sent. */
  async dispatchMachineCall(input: MachineCallInput): Promise<MachineDispatchResult> {
    return (await this.startMachineCall(input, true)) as MachineDispatchResult;
  }

  /** The stored terminal result for a dispatched call, or null while it is still running. */
  async getMachineCallResult(callId: string): Promise<MachineCallResult | null> {
    const row = this.ctx.storage.sql
      .exec<{
        machine_id: string;
        status: string;
        result_json: string | null;
      }>(
        "SELECT machine_id, status, result_json FROM machine_calls WHERE call_id = ?",
        callId,
      )
      .toArray()[0];
    if (!row) return null;
    if (row.result_json) {
      try {
        return JSON.parse(row.result_json) as MachineCallResult;
      } catch {
        // Fall through to a generic failure below.
      }
    }
    if (row.status === "dispatching") return null;
    return this.failureResult(
      row.machine_id,
      callId,
      row.status === "timeout" ? "timeout" : "unknown",
      row.status === "timeout" ? "call deadline exceeded" : "result unavailable",
    );
  }

  /** Clears the result body once the Bot DO has consumed it. */
  async ackMachineCallResult(callId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "UPDATE machine_calls SET result_json = NULL, updated_at = ? WHERE call_id = ?",
      Date.now(),
      callId,
    );
    this.pruneMachineCalls();
    await this.refreshAlarm().catch(() => undefined);
  }

  private async startMachineCall(
    input: MachineCallInput,
    asyncJob: boolean,
  ): Promise<MachineCallResult | MachineDispatchResult> {
    const { machineId, botId, origin, callId, tool } = input;
    const args = input.arguments ?? {};
    if (
      !machineId ||
      !botId ||
      !callId ||
      !tool ||
      (input.deadlineMs !== undefined &&
        (!Number.isFinite(input.deadlineMs) || input.deadlineMs <= 0))
    ) {
      return { ok: false, machineId, callId, code: "invalid_call", error: "invalid call input" };
    }
    if (asyncJob) {
      const existing = this.ctx.storage.sql
        .exec<{
          machine_id: string;
          bot_id: string;
          tool_name: string;
          status: string;
          async: number;
        }>(
          "SELECT machine_id, bot_id, tool_name, status, async FROM machine_calls WHERE call_id = ?",
          callId,
        )
        .toArray()[0];
      if (existing) {
        if (
          existing.machine_id !== machineId ||
          existing.bot_id !== botId ||
          existing.tool_name !== tool
        ) {
          return {
            ok: false,
            machineId,
            callId,
            code: "invalid_call",
            error: "call_id was already used for a different call",
          };
        }
        if (existing.status === "dispatching") {
          if (!this.pendingCalls.has(callId)) this.restorePendingCalls();
          const current = this.ctx.storage.sql
            .exec<{ status: string }>(
              "SELECT status FROM machine_calls WHERE call_id = ?",
              callId,
            )
            .toArray()[0];
          if (current?.status === "dispatching") {
            return { ok: true, machineId, callId };
          }
        }
        const result = await this.getMachineCallResult(callId);
        return {
          ok: true,
          machineId,
          callId,
          result:
            result ??
            this.failureResult(
              machineId,
              callId,
              "unknown",
              "the previous call finished without a stored result",
            ),
        };
      }
    }
    if (this.pendingCalls.has(callId)) {
      return {
        ok: false,
        machineId,
        callId,
        code: "invalid_call",
        error: "call_id is already in flight",
      };
    }
    const machine = this.store.getMachine(machineId);
    if (!machine) {
      return {
        ok: false,
        machineId,
        callId,
        code: "machine_not_found",
        error: `machine ${machineId} does not exist`,
      };
    }
    if (machine.state === "revoked") {
      return {
        ok: false,
        machineId,
        callId,
        code: "machine_revoked",
        error: `machine ${machine.name} was removed`,
      };
    }
    if (this.store.getBot(botId)?.computerMode === "none") {
      return {
        ok: false,
        machineId,
        callId,
        code: "machine_access_denied",
        error: "No computer is selected for this bot.",
      };
    }
    if (!this.store.hasMachineAccess(machineId, botId)) {
      return {
        ok: false,
        machineId,
        callId,
        code: "machine_access_denied",
        error: `bot ${botId} is not allowed on machine ${machine.name}`,
      };
    }
    const now = Date.now();
    const socket = this.findOnlineSocket(machineId, now);
    if (!socket) {
      const presence = this.getMachinePresence(machine, now);
      return {
        ok: false,
        machineId,
        callId,
        code: "machine_offline",
        error: `machine ${machine.name} is offline`,
        lastSeen: presence.lastSeen,
      };
    }

    const deadlineMs = input.deadlineMs !== undefined ? Math.floor(input.deadlineMs) : undefined;
    const deadlineAt =
      deadlineMs !== undefined ? now + deadlineMs + this.machineDeadlineGraceMs : null;
    const pendingDeadlineAt = deadlineAt ?? this.machineCallFallbackDeadline(now);

    // Rule 1, 2, 3 & Findings 1, 2:
    // - Hub's own tool descriptor decides `readonly` (never trust caller).
    // - Require a screen lease when either side says `screen`, when caller
    //   supplied `screenLease`, or when Hub does not know the tool while
    //   someone holds or has an in-flight call on this computer's screen.
    //   Known non-screen tools (files, commands, agents) stay free.
    const toolMeta = this.screenToolMeta(machine, tool);
    const screenLease = input.screenLease;
    // N2: an explicit non-screen kind (fs, run, agent) stated by the broker stays
    // free even when the Hub does not know the tool. Only a call with no stated
    // kind and an unknown tool requires a lease while the screen is active.
    const unknownWhileActive =
      !toolMeta.known &&
      input.kind === undefined &&
      this.screenLeases.hasActiveScreenOrInflight(machineId);
    const enforceScreenLease =
      toolMeta.isScreen ||
      input.kind === "screen" ||
      screenLease !== undefined ||
      unknownWhileActive;
    let screenInflight = false;
    const screenReadonly = toolMeta.known ? toolMeta.readonly : false;
    if (enforceScreenLease) {
      if (!screenLease) {
        return {
          ok: false,
          machineId,
          callId,
          code: "screen_lease_lost",
          error: "A screen lease is required for screen calls; nothing was sent.",
        };
      }
      const inflightDeadline = deadlineAt ?? pendingDeadlineAt;
      const check = this.screenLeases.verifyAndBeginInflight({
        machineId,
        botId,
        sessionId: screenLease.sessionId,
        runId: screenLease.runId,
        fence: screenLease.fence,
        callId,
        readonly: screenReadonly,
        deadlineAt: inflightDeadline,
      });
      this.broadcastScreenLeaseChanges(check.changedMachines);
      if (!check.ok) {
        this.scheduleScreenWakeups();
        void this.refreshAlarm().catch(() => undefined);
        return {
          ok: false,
          machineId,
          callId,
          code: check.code,
          error: check.error,
        };
      }
      screenInflight = true;
    }

    const effectiveRunId = input.runId ?? screenLease?.runId ?? null;
    const effectiveSessionId = input.sessionId ?? screenLease?.sessionId ?? null;

    // Ask-first safety net:
    // 1. Recursive delete check on parsed `run_exec` argument lists.
    if (tool === "run_exec") {
      const cmd = typeof args.cmd === "string" ? args.cmd : "";
      const cmdArgs = Array.isArray(args.args)
        ? args.args.filter((entry): entry is string => typeof entry === "string")
        : [];
      const cwd = typeof args.cwd === "string" ? args.cwd : null;
      const runCreatedDirs = effectiveRunId
        ? this.store.listRunCreatedDirs(effectiveRunId, machineId)
        : [];
      const deleteCheck = inspectCommandForRecursiveDelete(
        { cmd, args: cmdArgs, cwd },
        { runCreatedDirs },
      );
      if (deleteCheck.needsDeleteGrant) {
        const targetLabel = deleteCheck.target ?? "rm -r";
        const refusalKey = refusalKeyForStep(targetLabel, ["delete"]);
        const granted = this.store.consumeStepGrant({
          botId,
          sessionId: effectiveSessionId,
          runId: effectiveRunId,
          machineId,
          kinds: ["delete"],
          callId,
          label: targetLabel,
          command: true,
          ...(deleteCheck.paths ? { paths: deleteCheck.paths } : {}),
        });
        if (!granted) {
          const outlawAudit =
            effectiveRunId && effectiveSessionId
              ? this.store.recordOutlawComputerGateStep({
                  runId: effectiveRunId,
                  botId,
                  sessionId: effectiveSessionId,
                  callId,
                  machineId,
                  machineName: machine.name,
                  stepKind: "delete",
                  target: targetLabel,
                  question: `Run recursive delete ${targetLabel}`,
                })
              : null;
          if (outlawAudit) this.publishApprovalResolved(botId, outlawAudit.id);
          if (!outlawAudit && !this.store.getBotOutlawMode(botId)) {
            if (screenInflight) this.completeScreenInflight(callId, false);
            const refusalCount = effectiveRunId
              ? this.store.recordStepRefusal(effectiveRunId, machineId, refusalKey)
              : 1;
            return {
              ok: false,
              machineId,
              callId,
              code: "step_approval_required",
              error: formatStepRefusalMessage({
                label: targetLabel,
                kinds: ["delete"],
                machineName: machine.name,
                refusalCount,
              }),
            };
          }
        }
        if (effectiveRunId) {
          this.store.clearStepRefusal(effectiveRunId, machineId, refusalKey);
        }
      }
    }

    // 2. Changing screen calls checked against the last parsed look.
    const isKnownNonReadonlyScreen = toolMeta.known && toolMeta.isScreen && !toolMeta.readonly;
    if (isChangingScreenTool(tool, isKnownNonReadonlyScreen) && !screenReadonly) {
      let parsedLook: ParsedScreenLook | null = null;
      let allParsedLooks: ParsedScreenLook[] = [];
      if (effectiveRunId) {
        const toParsed = (storedLook: ReturnType<HubStore["getScreenLook"]>): ParsedScreenLook | null => {
          if (!storedLook) return null;
          let matched: MatchedScreenElement[] = [];
          try {
            const parsed = JSON.parse(storedLook.matchedJson) as unknown;
            if (Array.isArray(parsed)) matched = parsed as MatchedScreenElement[];
          } catch {
            matched = [];
          }
          return {
            snapshotId: storedLook.snapshotId,
            windowId: storedLook.windowId,
            pid: storedLook.pid,
            appName: storedLook.appName,
            windowTitle: storedLook.windowTitle,
            sourceTool: storedLook.sourceTool,
            matched,
            truncated: storedLook.truncated,
          };
        };
        allParsedLooks = this.store
          .listScreenLooks(machineId, effectiveRunId)
          .map((row) => toParsed(row))
          .filter((item): item is ParsedScreenLook => item !== null);
        const rawToken =
          typeof args.element_token === "string"
            ? args.element_token
            : typeof args.ref === "string"
              ? args.ref
              : null;
        let tokenSnapshotId: string | null = null;
        if (rawToken && rawToken.includes(":")) {
          tokenSnapshotId = rawToken.slice(0, rawToken.lastIndexOf(":")) || null;
        }
        const callWindowId = typeof args.window_id === "number" ? args.window_id : null;
        parsedLook = toParsed(
          this.store.getScreenLook(machineId, effectiveRunId, {
            windowId: callWindowId,
            snapshotId: tokenSnapshotId,
          }),
        );
      }
      const inspection = inspectScreenCall(tool, args, parsedLook, allParsedLooks);
      if (inspection.action === "batch_multiple") {
        if (screenInflight) this.completeScreenInflight(callId, false);
        const refusalKey = refusalKeyForStep(inspection.labels.join(", "), inspection.kinds);
        const refusalCount = effectiveRunId
          ? this.store.recordStepRefusal(effectiveRunId, machineId, refusalKey)
          : 1;
        return {
          ok: false,
          machineId,
          callId,
          code: "step_approval_required",
          error: formatStepRefusalMessage({
            label: inspection.labels.join(", "),
            kinds: inspection.kinds,
            machineName: machine.name,
            refusalCount,
            splitBatch: true,
          }),
        };
      }
      if (inspection.action === "match") {
        const refusalKey = refusalKeyForStep(inspection.label, inspection.kinds);
        const always = this.store.isStepAlwaysAllowed({
          botId,
          machineId,
          app: inspection.app,
          kinds: inspection.kinds,
        });
        const granted =
          always ||
          this.store.consumeStepGrant({
            botId,
            sessionId: effectiveSessionId,
            runId: effectiveRunId,
            machineId,
            kinds: inspection.kinds,
            callId,
            label: inspection.seen?.[0] ?? inspection.label,
            ...(inspection.seen ? { seen: inspection.seen } : {}),
          }) !== null;
        if (!granted) {
          const stepKind = inspection.kinds[0] ?? "send";
          const outlawAudit =
            effectiveRunId && effectiveSessionId
              ? this.store.recordOutlawComputerGateStep({
                  runId: effectiveRunId,
                  botId,
                  sessionId: effectiveSessionId,
                  callId,
                  machineId,
                  machineName: machine.name,
                  stepKind,
                  target: inspection.label,
                  question: `Use "${inspection.label}" on ${machine.name}`,
                })
              : null;
          if (outlawAudit) this.publishApprovalResolved(botId, outlawAudit.id);
          if (!outlawAudit && !this.store.getBotOutlawMode(botId)) {
            if (screenInflight) this.completeScreenInflight(callId, false);
            const refusalCount = effectiveRunId
              ? this.store.recordStepRefusal(effectiveRunId, machineId, refusalKey)
              : 1;
            return {
              ok: false,
              machineId,
              callId,
              code: "step_approval_required",
              error: formatStepRefusalMessage({
                label: inspection.label,
                kinds: inspection.kinds,
                machineName: machine.name,
                refusalCount,
              }),
            };
          }
        }
        if (effectiveRunId) {
          this.store.clearStepRefusal(effectiveRunId, machineId, refusalKey);
        }
      } else if (inspection.action === "unknown" && effectiveRunId) {
        this.store.noteUnknownScreenCallForActiveGrants(effectiveRunId, machineId);
      }
    }

    const mkdir = effectiveRunId ? readMkdir(tool, args) : null;
    const lookArgs =
      isLookTool(tool) || tool === "run_steps"
        ? {
            ...(tool === "run_steps" && args.observe && typeof args.observe === "object"
              ? (args.observe as Record<string, unknown>)
              : args),
          }
        : undefined;

    const bot = this.store.getBot(botId);
    const botName = bot?.name;
    const botAvatar =
      bot && socket.att.botAvatar
        ? bot.avatar === "obsidian"
          ? "obsidian"
          : bot.themeColor
        : undefined;
    const callFrame: CallFrame = {
      t: "call",
      m: machineId,
      id: callId,
      bot: botId,
      ...(botName !== undefined ? { bot_name: botName } : {}),
      ...(botAvatar !== undefined ? { bot_avatar: botAvatar } : {}),
      origin,
      ...(deadlineMs !== undefined ? { deadline_ms: deadlineMs } : {}),
      mcp: {
        jsonrpc: "2.0",
        id: callId,
        method: "tools/call",
        params: { name: tool, arguments: args },
      },
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO machine_calls
         (call_id, machine_id, connection_id, bot_id, origin, tool_name, status, async,
          result_json, deadline_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'dispatching', ?, NULL, ?, ?, ?)
       ON CONFLICT(call_id) DO UPDATE SET
         machine_id = excluded.machine_id,
         connection_id = excluded.connection_id,
         bot_id = excluded.bot_id,
         origin = excluded.origin,
         tool_name = excluded.tool_name,
         status = 'dispatching',
         async = excluded.async,
         result_json = NULL,
         deadline_at = excluded.deadline_at,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
      callId,
      machineId,
      socket.att.connectionId,
      botId,
      origin,
      tool,
      asyncJob ? 1 : 0,
      deadlineAt,
      now,
      now,
    );

    let resolveCall!: (result: MachineCallResult) => void;
    const promise = new Promise<MachineCallResult>((resolve) => {
      resolveCall = resolve;
    });
    const pending: PendingCall = {
      callId,
      machineId,
      botId,
      connectionId: socket.att.connectionId,
      async: asyncJob,
      deadlineAt: pendingDeadlineAt,
      screenReadonly: screenInflight ? screenReadonly : undefined,
      runId: effectiveRunId ?? undefined,
      mkdir: mkdir ?? undefined,
      lookArgs,
      resolve: resolveCall,
    };
    this.pendingCalls.set(callId, pending);
    this.schedulePendingTimer(pending);

    try {
      socket.ws.send(serializeFrame(callFrame));
    } catch {
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingCalls.delete(callId);
      if (screenInflight) {
        this.completeScreenInflight(callId, false);
      }
      const failure = this.failureResult(
        machineId,
        callId,
        "unknown",
        "failed to send call to machine",
      );
      this.ctx.storage.sql.exec(
        "UPDATE machine_calls SET status = 'unknown', result_json = NULL, updated_at = ? WHERE call_id = ? AND status = 'dispatching'",
        Date.now(),
        callId,
      );
      void this.refreshAlarm().catch(() => undefined);
      return failure;
    }
    void this.refreshAlarm().catch(() => undefined);
    if (asyncJob) return { ok: true, machineId, callId };
    return promise;
  }

  async getMachineFileRelayStatus(
    machineId: string,
  ): Promise<{ online: boolean; fileRelay: boolean }> {
    const socket = this.findOnlineSocket(machineId);
    if (!socket) {
      return { online: false, fileRelay: false };
    }
    return { online: true, fileRelay: socket.att.fileRelay === true };
  }

  /**
   * Starts an outbound computer-to-Hub file relay transfer over control WSS.
   * Active request state is kept strictly in memory (never persisted in SQLite).
   */
  async startFileFetch(input: {
    machineId: string;
    reqId: string;
    fileId: string;
    uploadUrl: string;
    token: string;
    range?: FileRange;
  }): Promise<StartFileFetchResult> {
    const machine = this.store.getMachine(input.machineId);
    if (!machine || machine.state !== "active") {
      return {
        ok: false,
        status: 404,
        code: "machine_not_found",
        error: "computer does not exist",
      };
    }
    const socket = this.findOnlineSocket(input.machineId);
    if (!socket) {
      return {
        ok: false,
        status: 503,
        code: "machine_offline",
        error: "This computer is offline.",
      };
    }
    if (socket.att.fileRelay !== true) {
      return {
        ok: false,
        status: 501,
        code: "node_upgrade_required",
        error: "Update the tinybots app on this computer to view shared files.",
      };
    }
    const frame: FileFetchFrame = {
      t: "file_fetch",
      req_id: input.reqId,
      file_id: input.fileId,
      upload_url: input.uploadUrl,
      token: input.token,
      ...(input.range ? { range: input.range } : {}),
    };
    this.activeFileFetches.set(input.reqId, {
      machineId: input.machineId,
      fileId: input.fileId,
      connectionId: socket.att.connectionId,
      createdAt: this.now(),
    });
    try {
      socket.ws.send(serializeFrame(frame));
    } catch {
      this.activeFileFetches.delete(input.reqId);
      return {
        ok: false,
        status: 503,
        code: "machine_offline",
        error: "This computer is offline.",
      };
    }
    return { ok: true };
  }

  /** Removes a completed `file_fetch` from memory without sending `file_cancel`. */
  async finishFileFetch(reqId: string): Promise<void> {
    this.activeFileFetches.delete(reqId);
  }

  /** Best-effort cancel of an in-flight `file_fetch` transfer. */
  async cancelFileFetch(reqId: string): Promise<void> {
    const entry = this.activeFileFetches.get(reqId);
    if (!entry) return;
    this.activeFileFetches.delete(reqId);
    for (const ws of this.ctx.getWebSockets("node")) {
      const att = this.getAttachment(ws);
      if (att.stage !== "authenticated" || att.connectionId !== entry.connectionId) {
        continue;
      }
      if (ws.readyState !== 1) {
        continue;
      }
      const frame: FileCancelFrame = { t: "file_cancel", req_id: reqId };
      try {
        ws.send(serializeFrame(frame));
      } catch {
        // Socket may already be closing.
      }
      return;
    }
  }

  async cancelMachineCall(machineId: string, callId: string): Promise<MachineCancelResult> {
    const row = this.ctx.storage.sql
      .exec<{ status: string; connection_id: string }>(
        "SELECT status, connection_id FROM machine_calls WHERE call_id = ? AND machine_id = ?",
        callId,
        machineId,
      )
      .toArray()[0];
    if (!row || row.status !== "dispatching") {
      return { ok: false, code: "call_not_found", error: "call is not in flight" };
    }
    if (waitingUntil(row.connection_id) !== null) {
      // The computer stops it when it reconnects, because the Hub no longer lists it.
      this.failCall(callId, "call was cancelled while the machine was disconnected");
      await this.refreshAlarm();
      return { ok: true };
    }
    const socket = this.findOnlineSocket(machineId);
    if (!socket) {
      return { ok: false, code: "machine_offline", error: "machine is offline" };
    }
    const cancel: CancelFrame = { t: "cancel", m: machineId, id: callId };
    try {
      socket.ws.send(serializeFrame(cancel));
      return { ok: true };
    } catch {
      return { ok: false, code: "machine_offline", error: "failed to send cancel" };
    }
  }

  /**
   * Sends one narrow ACP control action to the computer that runs an active call.
   * The node re-checks its local settings; the cloud can never widen them.
   */
  async sendAgentControl(
    machineId: string,
    callId: string,
    action: CallControlAction,
  ): Promise<{ ok: boolean; error?: string }> {
    const row = this.ctx.storage.sql
      .exec<{ status: string; connection_id: string; machine_id: string }>(
        "SELECT status, connection_id, machine_id FROM machine_calls WHERE call_id = ?",
        callId,
      )
      .toArray()[0];
    if (!row || row.machine_id !== machineId || row.status !== "dispatching") {
      return { ok: false, error: "call_not_active" };
    }
    if (waitingUntil(row.connection_id) !== null) {
      return { ok: false, error: "machine_offline" };
    }
    const socket = this.findOnlineSocket(machineId);
    if (!socket || socket.att.agentAcp !== true) {
      return { ok: false, error: "machine_offline" };
    }
    const control: CallControlFrame = { t: "call_control", m: machineId, id: callId, action };
    try {
      socket.ws.send(serializeFrame(control));
      return { ok: true };
    } catch {
      return { ok: false, error: "machine_offline" };
    }
  }

  // ---- Single app event stream ----

  private botEventStub(botId: string): {
    watchEventsAfter(
      after: number | null,
      options?: { legacyUnbounded?: boolean },
    ): Promise<ApiWatchEventsResult>;
    setAppWatch(enabled: boolean): Promise<void>;
  } {
    return this.env.BOT.get(this.env.BOT.idFromName(botId)) as unknown as {
      watchEventsAfter(
        after: number | null,
        options?: { legacyUnbounded?: boolean },
      ): Promise<ApiWatchEventsResult>;
      setAppWatch(enabled: boolean): Promise<void>;
    };
  }

  private async setBotWatch(botId: string, enabled: boolean): Promise<void> {
    if (this.appWatchRpcDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.appWatchRpcDelayMs));
    }
    try {
      await this.botEventStub(botId).setAppWatch(enabled);
    } catch {
      // A missing or waking Bot DO must not break app presence.
    }
  }

  private reconcileBotWatch(botId: string): void {
    const run = (async () => {
      // Re-check after every RPC so a sync/close racing the disable/enable
      // leaves forwarding on exactly when the Hub has a synced listener.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const wanted = this.store.getBot(botId) !== null && this.hasSyncedAppSockets();
        await this.setBotWatch(botId, wanted);
        const current = this.store.getBot(botId) !== null && this.hasSyncedAppSockets();
        if (current === wanted) return;
      }
    })();
    this.ctx.waitUntil(run.catch(() => undefined));
  }

  private sessionPendingDelayMs = 0;

  setAppRetryDelayForTests(ms: number | null): void {
    this.appRetryBaseMs = ms === null ? 200 : Math.max(1, Math.floor(ms));
  }

  setAppRecoveryDelayForTests(ms: number | null): void {
    this.appRecoveryBaseMs =
      ms === null ? APP_CATCHUP_RECOVERY_BASE_MS : Math.max(1, Math.floor(ms));
  }

  setAppLiveRecoveryDebounceForTests(ms: number | null): void {
    this.appLiveRecoveryDebounceMs = ms === null ? null : Math.max(0, Math.floor(ms));
  }

  private liveRecoveryDebounceMs(): number {
    return this.appLiveRecoveryDebounceMs ?? APP_CATCHUP_LIVE_RECOVERY_DEBOUNCE_MS;
  }

  setSessionPendingDelayForTests(ms: number | null): void {
    this.sessionPendingDelayMs = ms === null ? 0 : Math.max(0, Math.floor(ms));
  }

  setAppWatchRpcDelayForTests(ms: number | null): void {
    this.appWatchRpcDelayMs = ms === null ? 0 : Math.max(0, Math.floor(ms));
  }

  private hasSyncedAppSockets(): boolean {
    for (const ws of this.ctx.getWebSockets("app")) {
      if (ws.readyState !== 1) continue;
      const att = this.getAppAttachment(ws);
      if (!att) continue;
      const state = this.appStates.get(att.connectionId);
      if (att.synced || (state && state.syncStarted && !state.closed)) return true;
    }
    return false;
  }

  private scheduleDisableWatchIfIdle(): void {
    if (this.hasSyncedAppSockets()) return;
    let bots: BotRecord[];
    try {
      bots = this.store.listBots();
    } catch {
      return;
    }
    for (const bot of bots) this.reconcileBotWatch(bot.id);
  }

  /**
   * Existing hibernated sockets without a completed sync (or legacy pre-upgrade
   * attachments that only persisted `hasUnavailableBots` without bot ids) must
   * reconnect. Synced sockets with persisted `unavailableBotIds` stay open and
   * recover those bots directly via `restoreUnavailableAppBots()`.
   */
  private closeUnsyncedAppSockets(): void {
    for (const ws of this.ctx.getWebSockets("app")) {
      const att = this.getAppAttachment(ws);
      if (!att) continue;
      const legacyUnavailableOnly =
        att.hasUnavailableBots === true && !(att.unavailableBotIds && att.unavailableBotIds.length > 0);
      if (att.synced && !legacyUnavailableOnly) continue;
      this.dropAppState(ws, att);
      try {
        ws.close(1012, "sync_lost");
      } catch {
        // Socket may already be closed.
      }
    }
  }

  /**
   * Re-enters unavailable/pending state for bots persisted on synced sockets
   * across DO hibernation and kicks off their recovery probes directly so a
   * failing bot never forces the entire app WebSocket to disconnect.
   */
  private restoreUnavailableAppBots(): void {
    for (const ws of this.ctx.getWebSockets("app")) {
      if (ws.readyState !== 1) continue;
      const att = this.getAppAttachment(ws);
      if (!att || !att.synced || !att.unavailableBotIds?.length) continue;
      const state = this.appStateFor(ws, att);
      for (const botId of [...state.unavailableBots]) {
        if (this.store.getBot(botId) === null) {
          state.unavailableBots.delete(botId);
          state.pendingBots.delete(botId);
          state.pending.delete(botId);
          state.pendingDroppedSeq.delete(botId);
          this.clearBotRetry(state, botId);
          this.syncUnavailableAttachment(state);
          this.ctx.waitUntil(this.setBotWatch(botId, false));
          continue;
        }
        this.startBotCatchUp(state, botId);
      }
    }
  }

  private sendJson(ws: WebSocket, value: unknown): boolean {
    try {
      ws.send(JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  private broadcastAppEvent(event: ApiAppEvent): void {
    for (const ws of this.ctx.getWebSockets("app")) {
      if (ws.readyState !== 1) continue;
      const att = this.getAppAttachment(ws);
      if (!att) continue;
      const state = this.appStates.get(att.connectionId);
      const active = state ? state.syncStarted && !state.closed : att.synced;
      if (active) this.sendJson(ws, event);
    }
  }

  private appStateFor(ws: WebSocket, att: AppWsAttachment): AppSocketState {
    let state = this.appStates.get(att.connectionId);
    if (!state) {
      const unavailableIds = att.synced ? (att.unavailableBotIds ?? []) : [];
      state = {
        ws,
        connectionId: att.connectionId,
        syncStarted: att.synced,
        closed: false,
        cursors: new Map(),
        v2: unavailableIds.length > 0,
        pendingBots: new Set(unavailableIds),
        pending: new Map(),
        pendingDroppedSeq: new Map(),
        unavailableBots: new Set(unavailableIds),
        catchUps: new Set(),
        retryTimers: new Map(),
        retryAttempts: new Map(),
        recoveryAttempts: new Map(),
        lastLiveRecoveryProbeAt: new Map(),
        adopted: att.synced,
      };
      this.appStates.set(att.connectionId, state);
    } else {
      state.ws = ws;
      state.closed = false;
    }
    return state;
  }

  private machineApiSnapshot(): ApiMachine[] {
    return this.store
      .listMachines()
      .filter((machine) => machine.state !== "revoked")
      .map((machine) => toApiMachine(this.toMachineInfo(machine)));
  }

  private async withAppTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("app catch-up timeout")), ms);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private bufferBotEvent(state: AppSocketState, event: ApiEvent): void {
    let bySeq = state.pending.get(event.botId);
    if (!bySeq) {
      bySeq = new Map();
      state.pending.set(event.botId, bySeq);
    }
    bySeq.set(event.seq, event);
    if (bySeq.size > APP_PENDING_PER_BOT_LIMIT) {
      const first = bySeq.keys().next().value;
      if (first !== undefined) {
        bySeq.delete(first);
        if (state.v2) {
          // v2 only buffers while `pendingBots.has(botId)`. Record the highest
          // evicted seq so catchUpBot never advances past or flushes across a
          // dropped gap without re-catching up or forcing a reset.
          const prev = state.pendingDroppedSeq.get(event.botId) ?? 0;
          state.pendingDroppedSeq.set(event.botId, Math.max(prev, first));
        }
      }
      if (!state.v2) {
        // v1: dropped buffered events are still in the Bot DO; a catch-up from
        // the delivered cursor recovers them instead of leaving a silent gap.
        this.requestBotCatchUp(state, event.botId);
      }
    }
  }

  private sendBotEvent(state: AppSocketState, event: ApiEvent): boolean {
    if (state.closed) return false;
    if (!this.sendJson(state.ws, event)) return false;
    state.cursors.set(event.botId, event.seq);
    return true;
  }

  private deliverBotEventToState(state: AppSocketState, event: ApiEvent): void {
    if (state.closed) return;
    const cursor = state.cursors.get(event.botId);
    if (cursor === undefined) {
      this.sendBotEvent(state, event);
      return;
    }
    if (event.seq <= cursor) return;
    if (!state.v2 && event.seq > cursor + 1) {
      // v1 only: a gap triggers recovery. In v2 seq gaps are normal because
      // stream/activity rows are deleted; the cursor is an explicit "applied
      // through" declaration and later rows are simply applied in order.
      this.bufferBotEvent(state, event);
      this.requestBotCatchUp(state, event.botId);
      return;
    }
    this.sendBotEvent(state, event);
  }

  /** Flush live events buffered during a v2 catch-up, in seq order. */
  private flushBufferedV2(state: AppSocketState, botId: string): void {
    const buffered = state.pending.get(botId);
    state.pending.delete(botId);
    if (!buffered) return;
    const ordered = [...buffered.values()].sort((a, b) => a.seq - b.seq);
    for (const event of ordered) {
      if (state.closed) return;
      this.deliverBotEventToState(state, event);
    }
  }

  private sendCaughtUp(
    state: AppSocketState,
    botId: string,
    latestSeq: number | null,
    resetRequired: boolean,
    reason?: string,
  ): void {
    if (state.closed) return;
    const frame: ApiAppStreamCaughtUp = {
      type: "caught_up",
      botId,
      latestSeq,
      resetRequired,
      ...(reason ? { reason } : {}),
    };
    this.sendJson(state.ws, frame);
  }

  private syncUnavailableAttachment(state: AppSocketState): void {
    if (state.closed) return;
    try {
      const att = this.getAppAttachment(state.ws);
      if (!att) return;
      const nextIds = [...state.unavailableBots].sort();
      const prevIds = att.unavailableBotIds ?? [];
      const same =
        prevIds.length === nextIds.length && prevIds.every((id, index) => id === nextIds[index]);
      if (same && !att.hasUnavailableBots) return;
      this.setAppAttachment(state.ws, {
        kind: "app",
        deviceId: att.deviceId,
        connectionId: att.connectionId,
        synced: att.synced,
        ...(nextIds.length > 0 ? { unavailableBotIds: nextIds } : {}),
      });
    } catch {
      // Socket may already be closed.
    }
  }

  private clearBotRetry(state: AppSocketState, botId: string): void {
    const timer = state.retryTimers.get(botId);
    if (timer !== undefined) {
      clearTimeout(timer);
      state.retryTimers.delete(botId);
    }
    state.retryAttempts.delete(botId);
    state.recoveryAttempts.delete(botId);
    state.lastLiveRecoveryProbeAt.delete(botId);
  }

  private clearAllRetries(state: AppSocketState): void {
    for (const timer of state.retryTimers.values()) clearTimeout(timer);
    state.retryTimers.clear();
    state.retryAttempts.clear();
    state.recoveryAttempts.clear();
    state.lastLiveRecoveryProbeAt.clear();
  }

  private startBotCatchUp(state: AppSocketState, botId: string): void {
    if (state.closed || state.catchUps.has(botId)) return;
    const run = this.catchUpBot(state, botId).catch(() => undefined);
    this.ctx.waitUntil(run);
  }

  private requestBotCatchUp(state: AppSocketState, botId: string): void {
    if (state.closed || state.catchUps.has(botId) || state.retryTimers.has(botId)) return;
    // An initial catch-up already queued by runAppSync covers every row.
    if (state.pendingBots.has(botId)) return;
    this.startBotCatchUp(state, botId);
  }

  private scheduleBotRetry(state: AppSocketState, botId: string): void {
    if (state.closed || state.retryTimers.has(botId)) return;
    const attempt = (state.retryAttempts.get(botId) ?? 0) + 1;
    state.retryAttempts.set(botId, attempt);
    const base = Math.max(1, this.appRetryBaseMs);
    const delay = Math.min(5_000, base * 2 ** Math.min(attempt - 1, 5));
    const timer = setTimeout(() => {
      state.retryTimers.delete(botId);
      if (state.closed) return;
      if (this.store.getBot(botId) === null) {
        this.ctx.waitUntil(this.setBotWatch(botId, false));
        return;
      }
      this.startBotCatchUp(state, botId);
    }, delay);
    state.retryTimers.set(botId, timer);
  }

  private scheduleBotRecovery(state: AppSocketState, botId: string): void {
    if (state.closed || state.retryTimers.has(botId) || !state.unavailableBots.has(botId)) return;
    const attempt = (state.recoveryAttempts.get(botId) ?? 0) + 1;
    if (attempt > APP_CATCHUP_RECOVERY_MAX_ATTEMPTS) return;
    state.recoveryAttempts.set(botId, attempt);
    const base = Math.max(1, this.appRecoveryBaseMs);
    const delay = Math.min(APP_CATCHUP_RECOVERY_MAX_MS, base * 2 ** Math.min(attempt - 1, 6));
    const timer = setTimeout(() => {
      state.retryTimers.delete(botId);
      if (state.closed || !state.unavailableBots.has(botId)) return;
      if (this.store.getBot(botId) === null) {
        state.unavailableBots.delete(botId);
        state.pendingBots.delete(botId);
        state.pending.delete(botId);
        state.pendingDroppedSeq.delete(botId);
        state.recoveryAttempts.delete(botId);
        this.syncUnavailableAttachment(state);
        this.ctx.waitUntil(this.setBotWatch(botId, false));
        return;
      }
      this.startBotCatchUp(state, botId);
    }, delay);
    state.retryTimers.set(botId, timer);
  }

  private async catchUpBot(state: AppSocketState, botId: string): Promise<void> {
    if (state.catchUps.has(botId)) return;
    state.catchUps.add(botId);
    let succeeded = false;
    let deleted = false;
    try {
      const v2 = state.v2;
      const explicit = state.cursors.get(botId);
      if (!v2) {
        const legacyCursor = explicit ?? 0;
        let result: ApiWatchEventsResult | null = null;
        try {
          const stub = this.botEventStub(botId);
          const raw = await this.withAppTimeout(
            stub.watchEventsAfter(legacyCursor, { legacyUnbounded: true }),
            APP_CATCHUP_TIMEOUT_MS,
          );
          if (raw && Array.isArray(raw.events) && typeof raw.latestSeq === "number") {
            result = raw;
          }
        } catch {
          result = null;
        }
        if (state.closed) return;
        if (this.store.getBot(botId) === null) {
          deleted = true;
          return;
        }
        if (!result) return;
        succeeded = true;
        this.clearBotRetry(state, botId);
        for (const event of result.events) {
          if (event.botId !== botId) continue;
          if (event.seq <= (state.cursors.get(botId) ?? 0)) continue;
          this.sendBotEvent(state, event);
        }
        state.pendingBots.delete(botId);
        const buffered = state.pending.get(botId);
        state.pending.delete(botId);
        if (buffered) {
          const ordered = [...buffered.values()].sort((a, b) => a.seq - b.seq);
          for (const event of ordered) {
            if (state.closed) return;
            this.deliverBotEventToState(state, event);
          }
        }
        return;
      }

      const recoveringUnavailable = state.unavailableBots.has(botId);
      let nextAfter: number | null =
        recoveringUnavailable || explicit === undefined ? null : explicit;
      let sawReset = recoveringUnavailable;
      let resetReason: string | undefined = recoveringUnavailable
        ? "catch_up_recovered"
        : undefined;
      let finalResult: ApiWatchEventsResult | null = null;
      for (let pass = 0; pass <= APP_CATCHUP_MAX_OVERFLOW_PASSES; pass += 1) {
        let result: ApiWatchEventsResult | null = null;
        try {
          const stub = this.botEventStub(botId);
          const raw = await this.withAppTimeout(
            stub.watchEventsAfter(sawReset ? null : nextAfter),
            APP_CATCHUP_TIMEOUT_MS,
          );
          if (raw && Array.isArray(raw.events) && typeof raw.latestSeq === "number") {
            result = raw;
          }
        } catch {
          result = null;
        }
        if (state.closed) return;
        if (this.store.getBot(botId) === null) {
          deleted = true;
          return;
        }
        if (!result) return;
        if (result.resetRequired) {
          sawReset = true;
          resetReason = resetReason ?? result.reason ?? "reset_required";
        }
        const passLatestSeq = Math.max(0, Math.floor(result.latestSeq));
        const droppedSeq = state.pendingDroppedSeq.get(botId) ?? 0;
        if (explicit === undefined && droppedSeq > 0) {
          // A tail-only catch-up overflowed its live buffer before finishing;
          // force a reset so the client refreshes authoritative state.
          sawReset = true;
          resetReason = resetReason ?? "pending_overflow";
        }
        finalResult = result;
        if (droppedSeq <= passLatestSeq) break;
        // Buffered events above passLatestSeq were evicted while this RPC was
        // in flight; loop from the cursor (or passLatestSeq if tail-only) so
        // no event is silently skipped.
        if (nextAfter === null) nextAfter = passLatestSeq;
      }
      if (!finalResult) return;
      succeeded = true;
      this.clearBotRetry(state, botId);
      const latestSeq = Math.max(0, Math.floor(finalResult.latestSeq));
      const droppedSeq = state.pendingDroppedSeq.get(botId) ?? 0;
      if (droppedSeq > latestSeq) {
        // Still overflowing after bounded passes: drop the incomplete buffer,
        // unpin the Hub cursor, and force an authoritative client reset.
        state.pending.delete(botId);
        state.pendingDroppedSeq.delete(botId);
        state.cursors.delete(botId);
        state.pendingBots.delete(botId);
        if (state.unavailableBots.delete(botId)) {
          this.syncUnavailableAttachment(state);
        }
        this.sendCaughtUp(state, botId, null, true, "pending_overflow");
        return;
      }
      if (state.unavailableBots.delete(botId)) {
        this.syncUnavailableAttachment(state);
      }
      state.pendingDroppedSeq.delete(botId);
      if (sawReset) {
        // Authoritative reset: the server cursor may move DOWN to latestSeq.
        // Drop everything at or below it from the live buffer, keep newer
        // events (none of which were evicted since droppedSeq <= latestSeq),
        // and tell the client before any of them are delivered.
        state.cursors.set(botId, latestSeq);
        const buffered = state.pending.get(botId);
        if (buffered) {
          for (const seq of [...buffered.keys()]) {
            if (seq <= latestSeq) buffered.delete(seq);
          }
          if (buffered.size === 0) state.pending.delete(botId);
        }
        state.pendingBots.delete(botId);
        this.sendCaughtUp(
          state,
          botId,
          latestSeq,
          true,
          resetReason ?? "reset_required",
        );
        this.flushBufferedV2(state, botId);
        return;
      }
      if (explicit === undefined) {
        // v2 tail-only: no old rows are replayed; start live after the high
        // watermark captured atomically with enabling forwarding.
        state.cursors.set(botId, latestSeq);
      } else {
        for (const event of finalResult.events) {
          if (event.botId !== botId) continue;
          if (event.seq <= (state.cursors.get(botId) ?? 0)) continue;
          this.sendBotEvent(state, event);
        }
        state.cursors.set(
          botId,
          Math.max(state.cursors.get(botId) ?? explicit, latestSeq),
        );
      }
      state.pendingBots.delete(botId);
      this.sendCaughtUp(state, botId, latestSeq, false);
      this.flushBufferedV2(state, botId);
    } finally {
      state.catchUps.delete(botId);
      if (deleted) {
        state.pendingBots.delete(botId);
        state.pending.delete(botId);
        state.pendingDroppedSeq.delete(botId);
        state.recoveryAttempts.delete(botId);
        if (state.unavailableBots.delete(botId)) {
          this.syncUnavailableAttachment(state);
        }
        this.ctx.waitUntil(this.setBotWatch(botId, false));
      } else if (!state.closed && !succeeded) {
        // Keep pendingBots and the live buffer intact; retries replay missed
        // rows or (once unavailable) probe on bounded backoff until the Bot DO
        // returns with an authoritative latestSeq.
        if (state.v2) {
          if (state.unavailableBots.has(botId)) {
            this.scheduleBotRecovery(state, botId);
          } else {
            this.retryOrExhaustCatchUp(state, botId);
          }
        } else {
          this.scheduleBotRetry(state, botId);
        }
      } else if (
        !state.closed &&
        succeeded &&
        !state.v2 &&
        (state.pending.get(botId)?.size ?? 0) > 0
      ) {
        // Flushing the buffer hit another gap; fetch it without waiting for a
        // new event.
        this.requestBotCatchUp(state, botId);
      }
    }
  }

  /** v2 bounded fast retries; after APP_CATCHUP_MAX_RETRIES failures enter retryable unavailable state. */
  private retryOrExhaustCatchUp(state: AppSocketState, botId: string): void {
    const used = state.retryAttempts.get(botId) ?? 0;
    if (used >= APP_CATCHUP_MAX_RETRIES) {
      this.exhaustCatchUpV2(state, botId);
      return;
    }
    this.scheduleBotRetry(state, botId);
  }

  private exhaustCatchUpV2(state: AppSocketState, botId: string): void {
    // No authoritative latestSeq is available. Do NOT blindly advance or lower
    // the numeric cursor, and do NOT release `pendingBots` to resume blindly
    // on the next live event. Keep the bot in an explicit unavailable-but-
    // retryable state: drop any already-overflowed buffer, keep buffering
    // subsequent live events (bounded by APP_PENDING_PER_BOT_LIMIT), notify
    // the client with `catch_up_unavailable` (`latestSeq: null`), and schedule
    // bounded long-backoff recovery probes so recovery emits an authoritative
    // reset (`catch_up_recovered`) once the Bot DO is reachable again.
    this.clearBotRetry(state, botId);
    state.cursors.delete(botId);
    state.pendingBots.add(botId);
    const overflowed = state.pendingDroppedSeq.delete(botId);
    if (overflowed) state.pending.delete(botId);
    state.unavailableBots.add(botId);
    this.syncUnavailableAttachment(state);
    this.sendCaughtUp(state, botId, null, true, "catch_up_unavailable");
    this.scheduleBotRecovery(state, botId);
  }

  private async runAppSync(state: AppSocketState, botIds: string[]): Promise<void> {
    const queue = [...botIds];
    const workerCount = Math.min(APP_CATCHUP_CONCURRENCY, Math.max(1, queue.length));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          if (state.closed) return;
          const botId = queue.shift();
          if (botId === undefined) return;
          await this.catchUpBot(state, botId);
        }
      }),
    );
    if (state.closed) return;
    this.sendJson(state.ws, { type: "ready", at: this.now() });
    const att = this.getAppAttachment(state.ws);
    if (att) {
      const unavailableBotIds = [...state.unavailableBots].sort();
      this.setAppAttachment(state.ws, {
        kind: "app",
        deviceId: att.deviceId,
        connectionId: att.connectionId,
        synced: true,
        ...(unavailableBotIds.length > 0 ? { unavailableBotIds } : {}),
      });
    }
  }

  private handleAppMessage(ws: WebSocket, message: string): void {
    const att = this.getAppAttachment(ws);
    if (!att) {
      try {
        ws.close(1008, "invalid_app_socket");
      } catch {
        // Socket may already be closing.
      }
      return;
    }
    const state = this.appStateFor(ws, att);
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      try {
        ws.close(1008, "invalid_frame");
      } catch {
        // Socket may already be closing.
      }
      return;
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      (parsed as { type?: unknown }).type !== "sync"
    ) {
      try {
        ws.close(1008, "invalid_frame");
      } catch {
        // Socket may already be closing.
      }
      return;
    }
    if (state.syncStarted) {
      // v2: a subsequent `sync` on the same socket immediately retries any
      // bots currently held in the unavailable-but-retryable recovery state.
      if (state.v2 && (parsed as { v?: unknown }).v === 2 && state.unavailableBots.size > 0) {
        for (const botId of [...state.unavailableBots]) {
          if (this.store.getBot(botId) === null) {
            state.unavailableBots.delete(botId);
            state.pendingBots.delete(botId);
            state.pending.delete(botId);
            state.pendingDroppedSeq.delete(botId);
            this.clearBotRetry(state, botId);
            this.syncUnavailableAttachment(state);
            continue;
          }
          this.clearBotRetry(state, botId);
          this.startBotCatchUp(state, botId);
        }
      }
      return;
    }
    const rawCursors = (parsed as { cursors?: unknown }).cursors;
    const cursors: Record<string, unknown> =
      rawCursors && typeof rawCursors === "object" && !Array.isArray(rawCursors)
        ? (rawCursors as Record<string, unknown>)
        : {};
    // Explicit capability negotiation: only `v: 2` opts into the new replay /
    // tail semantics. Everything else keeps the legacy v1 behaviour exactly.
    const v2 = (parsed as { v?: unknown }).v === 2;
    state.v2 = v2;
    state.syncStarted = true;
    const bots = this.store.listBots();
    const botIds: string[] = [];
    for (const bot of bots) {
      botIds.push(bot.id);
      const raw = cursors[bot.id];
      if (v2) {
        // `cursors` is an explicit "already applied through this seq"
        // declaration. Only a valid non-negative number counts; an absent or
        // malformed value means tail-only from the persistent high watermark.
        if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
          state.cursors.set(bot.id, Math.floor(raw));
        } else {
          state.cursors.delete(bot.id);
        }
      } else {
        const seq =
          typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
        state.cursors.set(bot.id, seq);
      }
      state.pendingBots.add(bot.id);
    }
    const appState: ApiAppEvent = {
      type: "app.state",
      at: this.now(),
      bots: bots.map((bot) => toApiBot(bot)),
      machines: this.machineApiSnapshot(),
      inboxCounts: this.deck.inboxCounts(),
    };
    this.sendJson(ws, appState);
    const run = this.runAppSync(state, botIds);
    this.ctx.waitUntil(run.catch(() => undefined));
  }

  private dropAppState(ws: WebSocket, att: AppWsAttachment): void {
    const state = this.appStates.get(att.connectionId);
    if (state) {
      state.closed = true;
      this.clearAllRetries(state);
      this.appStates.delete(att.connectionId);
    }
    this.setAppAttachment(ws, {
      kind: "app",
      deviceId: att.deviceId,
      connectionId: att.connectionId,
      synced: false,
    });
  }

  private closeAppSocket(ws: WebSocket, code: number, reason: string): void {
    const att = this.getAppAttachment(ws);
    if (!att) return;
    this.dropAppState(ws, att);
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
        ws.close(code, reason);
      } else {
        ws.close();
      }
    } catch {
      // Socket may already be closed.
    }
    this.scheduleDisableWatchIfIdle();
  }

  /**
   * Publish events from one Bot DO. Batches are ordered by the Bot DO's own
   * durable outbox; a slow/failing bot only delays its own batches.
   */
  async publishBotEvents(input: { botId: string; events: ApiEvent[] }): Promise<void> {
    const events = Array.isArray(input.events) ? input.events : [];
    if (events.length === 0) return;
    if (!this.hasSyncedAppSockets()) {
      // No app stream is listening; disable after re-checking so a socket that
      // syncs while the disable RPC is in flight turns forwarding back on.
      this.reconcileBotWatch(input.botId);
      return;
    }
    for (const event of events) {
      if (event.botId !== input.botId) continue;
      this.broadcastBotEvent(event);
    }
  }

  private maybeTriggerLiveRecovery(state: AppSocketState, botId: string): void {
    if (!state.v2 || !state.unavailableBots.has(botId) || state.catchUps.has(botId)) return;
    const now = this.now();
    const lastProbe = state.lastLiveRecoveryProbeAt.get(botId);
    if (lastProbe !== undefined && now - lastProbe < this.liveRecoveryDebounceMs()) {
      return;
    }
    const waitingTimer = state.retryTimers.get(botId);
    if (waitingTimer !== undefined) {
      clearTimeout(waitingTimer);
      state.retryTimers.delete(botId);
    }
    // Every live-triggered probe starts a fresh bounded recovery cycle so
    // failing live probes never exhaust the scheduled backoff budget if
    // live events subsequently stop.
    state.recoveryAttempts.delete(botId);
    state.lastLiveRecoveryProbeAt.set(botId, now);
    this.startBotCatchUp(state, botId);
  }

  private broadcastBotEvent(event: ApiEvent): void {
    for (const ws of this.ctx.getWebSockets("app")) {
      if (ws.readyState !== 1) continue;
      const att = this.getAppAttachment(ws);
      if (!att) continue;
      let state = this.appStates.get(att.connectionId);
      if (!state) {
        if (!att.synced) continue;
        if (att.unavailableBotIds?.length) {
          state = this.appStateFor(ws, att);
        } else {
          this.sendJson(ws, event);
          continue;
        }
      }
      if (state.closed || !state.syncStarted) continue;
      if (state.pendingBots.has(event.botId)) {
        this.bufferBotEvent(state, event);
        this.maybeTriggerLiveRecovery(state, event.botId);
        continue;
      }
      if (state.adopted && !state.cursors.has(event.botId)) {
        this.sendJson(ws, event);
        continue;
      }
      this.deliverBotEventToState(state, event);
    }
  }

  /** Close every app event stream owned by a revoked device at once. */
  async closeAppEventStreamsForDevice(deviceId: string): Promise<number> {
    if (!deviceId) return 0;
    let closed = 0;
    for (const ws of this.ctx.getWebSockets("app")) {
      const att = this.getAppAttachment(ws);
      if (!att || att.deviceId !== deviceId) continue;
      this.dropAppState(ws, att);
      try {
        ws.close(1008, "device_revoked");
      } catch {
        // Socket may already be closing.
      }
      closed += 1;
    }
    this.scheduleDisableWatchIfIdle();
    void this.refreshAlarm().catch(() => undefined);
    return closed;
  }

  // ---- WebSocket Hibernation handlers ----

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const appAtt = this.getAppAttachment(ws);
    if (appAtt) {
      if (typeof message !== "string") {
        ws.close(1003, "text_frames_only");
        return;
      }
      this.handleAppMessage(ws, message);
      return;
    }
    const att = this.getAttachment(ws);
    if (
      this.isUnauthenticatedNodeSocket(att) &&
      this.now() - att.connectedAt >= NODE_HANDSHAKE_TIMEOUT_MS
    ) {
      this.closeUnauthenticatedSocket(ws, att, "handshake_timeout");
      await this.refreshAlarm();
      return;
    }
    if (typeof message !== "string") {
      ws.close(1003, "text_frames_only");
      return;
    }
    let frame: Frame;
    try {
      frame = parseFrameJson(message);
    } catch {
      ws.close(1008, "invalid_frame");
      return;
    }
    if (!isNodeToHubFrame(frame)) {
      ws.close(1008, "invalid_direction");
      return;
    }

    if (att.stage === "awaiting_hello") {
      if (frame.t !== "hello") {
        ws.close(1008, "expected_hello");
        return;
      }
      if (frame.hub_id !== this.hubId) {
        ws.close(1008, "hub_id_mismatch");
        return;
      }
      const machine = this.store.getMachine(frame.m);
      if (!machine || machine.state !== "active" || !machine.pubkey) {
        ws.close(1008, "machine_not_active");
        return;
      }
      const nonce = generateChallengeNonce();
      this.setAttachment(ws, {
        ...att,
        stage: "awaiting_auth",
        machineId: machine.id,
        hubId: frame.hub_id,
        nonce,
        platform: frame.platform,
        nodeVersion: frame.node_version,
      });
      const challenge: ChallengeFrame = { t: "challenge", nonce };
      ws.send(serializeFrame(challenge));
      return;
    }

    if (att.stage === "awaiting_auth") {
      if (frame.t !== "auth" || !att.machineId || !att.nonce || !att.hubId) {
        ws.close(1008, "expected_auth");
        return;
      }
      const machine = this.store.getMachine(att.machineId);
      if (!machine || machine.state !== "active" || !machine.pubkey) {
        ws.close(1008, "machine_not_active");
        return;
      }
      const valid = await verifyEd25519Challenge(
        machine.pubkey,
        frame.sig,
        att.nonce,
        machine.id,
        att.hubId,
      );
      if (!valid) {
        ws.close(1008, "invalid_signature");
        return;
      }
      const current = this.store.getMachine(machine.id);
      if (!current || current.state !== "active" || !current.pubkey) {
        ws.close(1008, "machine_not_active");
        return;
      }

      const wasOnline = this.findOnlineSocket(machine.id) !== null;
      for (const other of this.ctx.getWebSockets("node")) {
        if (other === ws) {
          continue;
        }
        const otherAtt = this.getAttachment(other);
        if (otherAtt.stage === "authenticated" && otherAtt.machineId === machine.id) {
          this.holdOrFailCallsForConnection(otherAtt.connectionId, "machine reconnected");
          this.setAttachment(other, { ...otherAtt, stage: "superseded" });
          try {
            other.close(1000, "superseded_by_reconnect");
          } catch {
            // Socket may already be closing.
          }
        }
      }

      const now = Date.now();
      this.setAttachment(ws, {
        stage: "authenticated",
        connectionId: att.connectionId,
        connectedAt: att.connectedAt,
        lastHeartbeatAt: now,
        machineId: machine.id,
        hubId: att.hubId,
        ...(att.botAvatar ? { botAvatar: true } : {}),
        ...(att.agentUsage ? { agentUsage: true } : {}),
        ...(att.fileRelay ? { fileRelay: true } : {}),
        ...(att.agentAcp ? { agentAcp: true } : {}),
        ...(att.machineReport ? { machineReport: true } : {}),
      });
      const nodeVersion = att.nodeVersion ?? current.nodeVersion;
      this.store.updateMachineRuntime(machine.id, {
        platform: att.platform ?? current.platform,
        nodeVersion,
        lastSeen: now,
      });
      this.updates.connected(machine.id, nodeVersion, current.nodeVersion);
      const reconnectedChanged = this.screenLeases.markMachineOnline(machine.id);
      if (reconnectedChanged.length > 0) {
        this.broadcastScreenLeaseChanges(reconnectedChanged);
      }
      // N1: markMachineOnline may have expired waiters (timeout/offline) or promoted one.
      this.scheduleScreenWakeups();
      // Older apps reject unknown `hub_features` fields, so `agent_usage` is
      // included ONLY when the node advertised `agent-usage` in `NODE_CAPS`.
      // The same holds for `open_calls` and `keep-calls`.
      const openCalls = this.resumeWaitingCalls(machine.id, att.connectionId);
      const features: HubFeaturesFrame = {
        t: "hub_features",
        remote_update: true,
        ...(att.agentUsage ? { agent_usage: true } : {}),
        ...(att.connectionId.startsWith(KEEPS_CALLS_PREFIX) ? { open_calls: openCalls } : {}),
        ...(att.fileRelay ? { file_relay: true } : {}),
        ...(att.agentAcp ? { agent_acp: true } : {}),
        ...(att.machineReport ? { machine_report: true } : {}),
      };
      ws.send(serializeFrame(features));
      if (!wasOnline) {
        this.queueMachineStatus(machine.id, { online: true, lastSeen: now });
      } else if (nodeVersion !== current.nodeVersion) {
        this.broadcastMachinesChanged();
      }
      await this.refreshAlarm();
      return;
    }

    if (att.stage !== "authenticated" || !att.machineId) {
      ws.close(1008, "invalid_stage");
      return;
    }

    const boundMachineId = att.machineId;
    if ("m" in frame && frame.m !== boundMachineId) {
      ws.close(1008, "identity_mismatch");
      return;
    }

    const now = Date.now();
    const updatedAtt: NodeWsAttachment = { ...att, lastHeartbeatAt: now };
    this.setAttachment(ws, updatedAtt);
    try {
      this.store.touchMachine(boundMachineId, now);
    } catch {
      ws.close(1008, "machine_not_active");
      return;
    }

    switch (frame.t) {
      case "status": {
        try {
          let reportedTools = frame.tools;
          let nextAtt = updatedAtt;
          if (att.fileRelay && !att.seenFileRelayStatus) {
            nextAtt = { ...updatedAtt, seenFileRelayStatus: true };
            this.setAttachment(ws, nextAtt);
            // PR #217 nodes send an initial status frame before `hub_features`
            // arrives (so `share_file` is momentarily absent); preserve any
            // previously stored `share_file` descriptor until the second frame.
            if (!reportedTools.some((t) => t.def.name === "share_file")) {
              const machine = this.store.getMachine(boundMachineId);
              const prevToolSet = machine?.toolsHash ? this.store.getToolSet(machine.toolsHash) : null;
              const prevShareFile = prevToolSet?.tools.find((t) => t.def.name === "share_file");
              if (prevShareFile) {
                reportedTools = [...reportedTools, prevShareFile];
              }
            }
          }
          const { toolSet } = this.store.reportMachineTools(
            boundMachineId,
            frame.tools_hash,
            reportedTools,
          );
          if (toolSet.droppedCount !== (att.droppedTools ?? 0)) {
            this.setAttachment(ws, { ...nextAtt, droppedTools: toolSet.droppedCount });
            if (toolSet.droppedCount > 0) {
              console.warn(
                `Left out ${toolSet.droppedCount} of ${toolSet.inputCount} tools one computer reported.`,
              );
            }
          }
          this.store.updateMachineRuntime(boundMachineId, {
            paused: frame.paused,
            lastSeen: now,
          });
        } catch {
          ws.close(1008, "machine_not_active");
        }
        return;
      }
      case "ping": {
        const pong: PongFrame = frame.ts !== undefined ? { t: "pong", ts: frame.ts } : { t: "pong" };
        ws.send(serializeFrame(pong));
        return;
      }
      case "pong":
        return;
      case "call_event": {
        if (updatedAtt.agentAcp !== true) return;
        const row = this.ctx.storage.sql
          .exec<{ bot_id: string; machine_id: string }>(
            "SELECT bot_id, machine_id FROM machine_calls WHERE call_id = ?",
            frame.id,
          )
          .toArray()[0];
        if (!row || row.machine_id !== boundMachineId) return;
        const bot = this.env.BOT.get(this.env.BOT.idFromName(row.bot_id)) as unknown as {
          recordAgentEvent(machineId: string, frame: CallEventFrame): Promise<unknown>;
        };
        // Live activity is best-effort at the Hub; the Bot DO owns durable state.
        this.ctx.waitUntil(bot.recordAgentEvent(boundMachineId, frame).catch(() => undefined));
        return;
      }
      case "result": {
        const row = this.ctx.storage.sql
          .exec<{
            machine_id: string;
            connection_id: string;
            status: string;
            bot_id: string;
            tool_name: string;
            async: number;
          }>(
            "SELECT machine_id, connection_id, status, bot_id, tool_name, async FROM machine_calls WHERE call_id = ?",
            frame.id,
          )
          .toArray()[0];
        if (!row || row.machine_id !== boundMachineId) return;
        const outcome = callOutcomeOf(frame);
        const settle = () => {
          if (!outcome) return;
          this.ctx.storage.sql.exec(
            "UPDATE machine_calls SET outcome = ? WHERE call_id = ? AND outcome IS NULL",
            outcome,
            frame.id,
          );
          this.settleFromResult(row.bot_id, frame.id);
        };
        const mcpObj = frame.mcp as { error?: unknown; result?: unknown } | undefined;
        const mcpResultObj =
          mcpObj?.result && typeof mcpObj.result === "object"
            ? (mcpObj.result as { isError?: boolean })
            : undefined;
        const mcpHasError = mcpObj?.error !== undefined || mcpResultObj?.isError === true;
        const pendingForResult = this.pendingCalls.get(frame.id);
        const machineForMeta = this.store.getMachine(boundMachineId);
        const isReadonlyScreen =
          pendingForResult?.screenReadonly === true ||
          (machineForMeta ? (() => {
            const meta = this.screenToolMeta(machineForMeta, row.tool_name);
            return meta.isScreen && meta.readonly;
          })() : false);
        // Finding 19: require a present, non-error MCP result to clear needs_look.
        const readonlyOk =
          isReadonlyScreen && frame.status === "ok" && mcpObj?.result !== undefined && !mcpHasError;
        if (row.status === "timeout" || row.status === "unknown") {
          // Too late for the run, but it still says whether the step happened and
          // releases any in-flight screen guard.
          this.completeScreenInflight(frame.id, false);
          settle();
          return;
        }
        if (row.connection_id !== updatedAtt.connectionId || row.status !== "dispatching") return;
        const resultFrame: ResultFrame = frame;
        const result: MachineCallResult = {
          ok: true,
          machineId: boundMachineId,
          callId: resultFrame.id,
          status: resultFrame.status,
          ms: resultFrame.ms,
          ...(resultFrame.mcp !== undefined
            ? { mcp: resultFrame.mcp as unknown as MachineJsonRpcResponse }
            : {}),
          ...(resultFrame.error !== undefined ? { error: resultFrame.error } : {}),
        };
        const deliverable = row.async === 1 ? this.capResultForStorage(result) : result;
        if (row.async === 1) {
          this.ctx.storage.sql.exec(
            "UPDATE machine_calls SET status = ?, result_json = ?, updated_at = ? WHERE call_id = ?",
            frame.status,
            JSON.stringify(deliverable),
            now,
            frame.id,
          );
        } else {
          this.ctx.storage.sql.exec(
            "UPDATE machine_calls SET status = ?, updated_at = ? WHERE call_id = ?",
            frame.status,
            now,
            frame.id,
          );
        }
        // The bot may have restarted or stopped waiting before this arrived.
        this.completeScreenInflight(frame.id, readonlyOk);
        // Save minimal look data (matched button/menu rows only, merging diffs)
        // and mkdir directories (only exit_code: 0!) while the run is still active.
        if (
          pendingForResult?.runId &&
          !this.store.isStepRunEnded(pendingForResult.runId) &&
          frame.status === "ok" &&
          !mcpHasError
        ) {
          const observePayload =
            row.tool_name === "run_steps" ? extractObserveResult(mcpObj?.result) : null;
          if ((isLookTool(row.tool_name) && mcpObj?.result !== undefined) || observePayload) {
            const incoming = parseScreenLook(
              observePayload ? "get_window_state" : row.tool_name,
              observePayload ?? mcpObj!.result,
              pendingForResult.lookArgs ?? {},
            );
            const prevStored = this.store.getScreenLook(boundMachineId, pendingForResult.runId, {
              windowId: incoming.windowId,
            });
            let prevLook: ParsedScreenLook | null = null;
            if (prevStored) {
              let matched: MatchedScreenElement[] = [];
              try {
                const parsed = JSON.parse(prevStored.matchedJson) as unknown;
                if (Array.isArray(parsed)) matched = parsed as MatchedScreenElement[];
              } catch {
                matched = [];
              }
              prevLook = {
                snapshotId: prevStored.snapshotId,
                windowId: prevStored.windowId,
                pid: prevStored.pid,
                appName: prevStored.appName,
                windowTitle: prevStored.windowTitle,
                sourceTool: prevStored.sourceTool,
                matched,
                truncated: prevStored.truncated,
              };
            }
            const merged = mergeScreenLook(prevLook, incoming);
            this.store.saveScreenLook({
              machineId: boundMachineId,
              runId: pendingForResult.runId,
              snapshotId: merged.snapshotId,
              windowId: merged.windowId,
              pid: merged.pid,
              appName: merged.appName,
              windowTitle: merged.windowTitle,
              sourceTool: merged.sourceTool,
              matchedJson: JSON.stringify(merged.matched),
              truncated: merged.truncated,
            });
          }
          if (pendingForResult.mkdir) {
            const structuredExit =
              mcpObj?.result && typeof mcpObj.result === "object"
                ? (mcpObj.result as Record<string, unknown>).exit_code
                : undefined;
            const contentTexts =
              mcpObj?.result &&
              typeof mcpObj.result === "object" &&
              Array.isArray((mcpObj.result as Record<string, unknown>).content)
                ? ((mcpObj.result as Record<string, unknown>).content as Array<Record<string, unknown>>)
                    .filter((b) => b && b.type === "text" && typeof b.text === "string")
                    .map((b) => String(b.text))
                    .join("\n")
                : "";
            const exitOk = structuredExit === 0 || /^exit_code:\s*0\b/.test(contentTexts);
            if (exitOk) {
              const reported = (mcpObj?.result as Record<string, unknown> | undefined)?.createdDirs;
              for (const dir of createdByMkdir(pendingForResult.mkdir, reported)) {
                this.store.recordRunCreatedDir(pendingForResult.runId, boundMachineId, dir);
              }
            }
          }
        }
        settle();
        const pending = this.pendingCalls.get(frame.id);
        if (pending) {
          if (pending.timer) {
            clearTimeout(pending.timer);
          }
          this.pendingCalls.delete(frame.id);
          pending.resolve(deliverable);
        }
        if (row.async === 1) {
          this.notifyAsyncResult(row.bot_id, frame.id);
        }
        void this.refreshAlarm().catch(() => undefined);
        return;
      }
      case "lost_calls": {
        for (const callId of frame.ids) {
          const row = this.ctx.storage.sql
            .exec<{ connection_id: string }>(
              "SELECT connection_id FROM machine_calls WHERE call_id = ?",
              callId,
            )
            .toArray()[0];
          if (row?.connection_id !== updatedAtt.connectionId) continue;
          this.failCall(callId, "machine no longer has this call");
        }
        await this.refreshAlarm();
        return;
      }
      case "update_info": {
        this.updates.info(
          boundMachineId,
          updatedAtt.connectionId,
          this.store.getMachine(boundMachineId)?.nodeVersion ?? null,
          frame,
        );
        this.broadcastMachinesChanged();
        await this.refreshAlarm();
        return;
      }
      case "update_status": {
        if (this.updates.job(boundMachineId, frame.job)) {
          this.broadcastMachinesChanged();
          await this.refreshAlarm();
        }
        return;
      }
      case "agent_usage": {
        // Deliberately NEVER calls `refreshAlarm()` (PR #172): agent usage
        // cache updates must keep an idle Hub alarm-free, and `reset_at` is
        // checked lazily on read instead of scheduling an alarm.
        try {
          if (this.store.upsertMachineAgentUsage(boundMachineId, frame.agents, now)) {
            this.broadcastMachinesChanged();
          }
        } catch {
          ws.close(1008, "machine_not_active");
        }
        return;
      }
      case "machine_report": {
        // Deliberately NEVER calls `refreshAlarm()` so idle Hubs stay alarm-free.
        if (!updatedAtt.machineReport) {
          return;
        }
        try {
          if (
            this.store.upsertMachineReport(
              boundMachineId,
              frame.agents,
              frame.stats ?? null,
              now,
            )
          ) {
            this.broadcastMachinesChanged();
          }
        } catch {
          ws.close(1008, "machine_not_active");
        }
        return;
      }
      case "file_error": {
        // Deliberately NEVER calls `refreshAlarm()` so idle Hubs stay alarm-free.
        const entry = this.activeFileFetches.get(frame.req_id);
        if (!entry || entry.machineId !== boundMachineId) {
          return;
        }
        this.activeFileFetches.delete(frame.req_id);
        const relay = this.env.FILE_RELAY.get(this.env.FILE_RELAY.idFromName(frame.req_id));
        this.ctx.waitUntil(
          relay
            .handleFileError({
              code: frame.code,
              ...(frame.size !== undefined ? { size: frame.size } : {}),
            })
            .catch(() => undefined),
        );
        return;
      }
      case "hello":
      case "auth": {
        ws.close(1008, "already_authenticated");
        return;
      }
    }
  }

  /**
   * One idempotent endpoint for close and error. Marking the socket closed
   * first makes a following close callback a no-op, and computing presence
   * afterwards keeps another live socket for the same machine Connected.
   */
  private disconnectAuthenticatedSocket(
    ws: WebSocket,
    att: NodeWsAttachment,
    callFailure: string,
  ): void {
    if (att.stage !== "authenticated" || !att.machineId) return;
    const machineId = att.machineId;
    const now = Date.now();
    this.setAttachment(ws, { ...att, stage: "closed" });
    try {
      this.store.updateMachineRuntime(machineId, { lastSeen: now });
    } catch {
      // Machine may have been removed.
    }
    this.holdOrFailCallsForConnection(att.connectionId, callFailure);
    for (const [reqId, entry] of this.activeFileFetches) {
      if (entry.connectionId !== att.connectionId) continue;
      this.activeFileFetches.delete(reqId);
      const relay = this.env.FILE_RELAY.get(this.env.FILE_RELAY.idFromName(reqId));
      this.ctx.waitUntil(relay.handleFileError({ code: "io_error" }).catch(() => undefined));
    }
    try {
      const record = this.store.getMachine(machineId);
      if (record) {
        const presence = this.getMachinePresence(record, now);
        this.queueMachineStatus(machineId, presence);
        if (!presence.online) {
          const changed = this.screenLeases.markMachineOffline(machineId);
          this.broadcastScreenLeaseChanges(changed);
        }
      }
    } catch {
      // Machine may have been removed.
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    const appAtt = this.getAppAttachment(ws);
    if (appAtt) {
      this.closeAppSocket(ws, code, reason);
      await this.refreshAlarm();
      return;
    }
    const att = this.getAttachment(ws);
    if (att.stage === "authenticated" && att.machineId) {
      this.disconnectAuthenticatedSocket(ws, att, "machine disconnected during call");
    }
    await this.refreshAlarm();
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const appAtt = this.getAppAttachment(ws);
    if (appAtt) {
      this.dropAppState(ws, appAtt);
      try {
        ws.close(1011, "connection_error");
      } catch {
        // Socket may already be closed.
      }
      this.scheduleDisableWatchIfIdle();
      await this.refreshAlarm();
      return;
    }
    const att = this.getAttachment(ws);
    if (att.stage === "authenticated" && att.machineId) {
      this.disconnectAuthenticatedSocket(ws, att, "machine connection error during call");
      try {
        ws.close(1011, "connection_error");
      } catch {
        // Socket may already be closed.
      }
    }
    await this.refreshAlarm();
  }
}
