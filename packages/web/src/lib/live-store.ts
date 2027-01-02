import {
  WebAuthnError,
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import type {
  AppActions,
  AppStore,
  DeviceRemovalResult,
  LogoutResult,
  PasskeyAddResult,
  PasskeyRemovalResult,
  SecretSaveResult,
} from "./store";
import {
  markForgotten,
  pauseClock,
  putLearnedMemory,
  putRoutine,
  putSoul,
  putSoulReceipt,
  putMemoryBatch,
  putMemoryUse,
  resumeClock,
  serverNow,
  setDeckRead,
} from "./deck";
import { isToolCallLimitNotice } from "./chat-outcome";
import { createLiveDeck } from "./live-deck";
import {
  applyAgentActivityEvent,
  mergeAgentActivitySnapshot,
  newAgentActivity,
} from "./agent-activity";
import type { FormSubmitResult } from "@/components/reply-ui/context";
import {
  answerApproval,
  clearApprovalKey,
  beginApprovalDeviceCheck,
  captureApprovalKeyBaseline,
  invalidateApprovalKeys,
  releaseApprovalKey,
  matchApprovalKey,
  runAccessChange,
} from "./approve";
import { withPasskeyPrompt } from "./passkey-prompt";
import { RESET_PASSKEYS_COMMAND, passkeyDeviceLabel } from "./passkey-label";
import {
  PasskeyCeremonyTimeoutError,
  linkAbortSignals,
  runPasskeyCeremony,
} from "./passkey-ceremony";
import {
  CHATGPT_CONNECTION_LABEL,
  CHATGPT_DEFAULT_MODEL,
  connectionDisplayLabel,
  sortedSessionsForBot,
  type AppSettingsPage,
  type AppState,
  type Bot,
  type ConnectProviderInput,
  type ConnectProviderResult,
  type ConnectProviderStage,
  type ProviderConnectorSummary,
  type BotsView,
  type BotSettingsPage,
  type CloudConnectionId,
  type ComputerChoice,
  type DeviceInfo,
  type Machine,
  type MemoryItem,
  type MemoryReceipt,
  type Message,
  type PasskeyInfo,
  type ModelConnection,
  type ReplyClickTarget,
  type Screen,
  type Session,
  type TaskRun,
  type ThemeId,
} from "./api";
import {
  cacheFeatureEnabled,
  cacheSuspendedReason,
  clearLocalCacheData,
  deleteCachedHistory,
  discardUntrustedCache,
  getCacheEpoch,
  hydrateCache,
  invalidateBotHistories,
  onCacheControl,
  projectCachedBot,
  projectCachedMessage,
  projectCachedSession,
  purgeLocalCache,
  readCacheScopeHint,
  readCachedHistory,
  removeCachedSession,
  resumeLocalCache,
  setLocalCacheEnabled as setCacheFeatureEnabled,
  suspendLocalCache,
  writeCacheScopeHint,
  writeCachedHistory,
  writeRefreshSnapshot,
  type CachedBot,
  type CachedMessage,
  type CacheControlMessage,
  type CacheHistoryInput,
  type CacheRefreshSession,
} from "./local-cache";
import {
  browserDraftStorage,
  clearLegacyDraftsStorage,
  draftTokenMatches,
  draftTokenOf,
  hasStoredDraftGenerations,
  isValidDraftsEpoch,
  newDraftWriterId,
  readDraftState,
  readDraftsSnapshot,
  writeDraftRecord,
  writeDraftsSnapshot,
  type DraftStorage,
  type DraftStorageState,
  type DraftToken,
} from "./draft-storage";
import { historySnapshotSeq, isWindowedHistory, mergeHistoryWindow } from "./history-window";
import { getTopSessionForBot } from "./selectors";
import {
  attachmentKindForFile,
  attachmentProblem,
  blobToBase64,
  inferredMimeForFile,
  type PendingAttachment,
} from "./attachments";
import {
  APPROVAL_WINDOW_SESSION,
  APPROVAL_WINDOW_TRUSTED,
  HISTORY_PAGE_DEFAULT,
  isShorterApprovalWindow,
  API_THEME_COLORS,
  MCP_SETUP_PROVIDERS,
  PAIRING_CODE_TTL_MS,
  connectorMatchesMcpProvider,
  isMcpSetupProviderId,
  type ApiAttachment,
  type ApiFormSubmitRequest,
  type ApiPasskeyNotice,
  type ApprovalWindowChoice,
  type ApprovalWindowMinutes,
} from "@tinybots/protocol";
import {
  LiveApiError,
  type LiveDevice,
  type LiveDeviceRemovalChoice,
  type LiveInvite,
  type LivePasskey,
  type LivePasskeyChange,
  type LiveSecretRefusal,
  type LiveTransport,
  type PasskeyPromptOptions,
} from "./live";
import {
  closeApprovalNotification,
  currentBrowserPushEndpoint,
  parsePushTargetMessage,
  readPushTargetFromSearch,
  subscribeBrowserPush,
  unsubscribeBrowserPush,
  type PushTarget,
} from "./push";
import type {
  ApiAppEvent,
  ApiAppStreamCaughtUp,
  ApiRunStatesSnapshot,
  ApiApproval,
  ApiApprovalDevice,
  ApiApprovalDecision,
  ApiSecretRequest,
  ApiBot,
  ApiChatGptDeviceLogin,
  ApiConnection,
  ApiConnector,
  ApiEvent,
  ApiHistory,
  ApiInterruptQueueResult,
  ApiMachine,
  ApiMemory,
  ApiMemoryReceipt,
  ApiMessage,
  ApiQueuedMessage,
  ApiRoutine,
  ApiRun,
  ApiRunRoutineResult,
  ApiSendMessageResult,
  ApiSendMode,
  ApiSendRefused,
  ApiSendResult,
  ApiSession,
  ApiUsageSettingsPatch,
} from "@tinybots/protocol";
import { activeBoundRoutinesForSession } from "./routines";

export interface LiveStoreOptions {
  now?: () => number;
  storage?: DraftStorage | null;
  /** Watchdog interval while a visible chat still claims to be running. */
  runWatchdogIntervalMs?: number;
}

interface PendingSend {
  clientId: string;
  text: string;
  createdAt: number;
  attachments?: ApiAttachment[];
  /** Retry by cloning this earlier message's bound attachments. */
  reuseAttachmentMessageId?: string;
  /** Set when the message comes from clicking a card instead of the composer. */
  replyClick?: ReplyClickTarget;
}

function sameAttachmentIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

const API_TO_UI: Record<string, CloudConnectionId> = {
  ai_gateway: "gateway",
  chatgpt_legacy: "chatgpt",
  custom_openai: "custom",
  opencode_go: "opencode",
  openrouter: "openrouter",
};

const UI_TO_API: Record<CloudConnectionId, string> = {
  gateway: "ai_gateway",
  chatgpt: "chatgpt_legacy",
  custom: "custom_openai",
  opencode: "opencode_go",
  openrouter: "openrouter",
};

const SHORT_LABEL: Record<CloudConnectionId, string> = {
  gateway: "AI Gateway",
  chatgpt: "ChatGPT",
  custom: "Custom API",
  opencode: "OpenCode Go",
  openrouter: "OpenRouter",
};

const PROVIDER_RECOMMENDED_MODELS: Partial<Record<CloudConnectionId, string>> = {
  opencode: "deepseek-v4.1-flash",
  openrouter: "deepseek/deepseek-v4.1-flash-1214",
};

function defaultCloud(): Record<CloudConnectionId, ModelConnection> {
  return {
    gateway: {
      id: "gateway",
      name: "Cloudflare AI Gateway",
      short: SHORT_LABEL.gateway,
      state: "off",
      apiStatus: "not_configured",
    },
    chatgpt: {
      id: "chatgpt",
      name: CHATGPT_CONNECTION_LABEL,
      short: SHORT_LABEL.chatgpt,
      state: "off",
      apiStatus: "not_configured",
      config: { modelId: CHATGPT_DEFAULT_MODEL },
    },
    custom: {
      id: "custom",
      name: "Custom OpenAI-compatible API",
      short: SHORT_LABEL.custom,
      state: "off",
      apiStatus: "not_configured",
    },
    opencode: {
      id: "opencode",
      name: "OpenCode Go",
      short: SHORT_LABEL.opencode,
      state: "off",
      model: PROVIDER_RECOMMENDED_MODELS.opencode,
      apiStatus: "not_configured",
      config: { modelId: PROVIDER_RECOMMENDED_MODELS.opencode },
    },
    openrouter: {
      id: "openrouter",
      name: "OpenRouter",
      short: SHORT_LABEL.openrouter,
      state: "off",
      model: PROVIDER_RECOMMENDED_MODELS.openrouter,
      apiStatus: "not_configured",
      config: { modelId: PROVIDER_RECOMMENDED_MODELS.openrouter },
    },
  };
}

function mapConnection(connection: ApiConnection): ModelConnection {
  const id = API_TO_UI[connection.kind] ?? "gateway";
  const status = connection.status;
  let state: ModelConnection["state"];
  if (id === "gateway") {
    state = status === "not_configured" ? "off" : "keys";
  } else if (id === "chatgpt") {
    state = status === "connected" ? "connected" : status === "expired" ? "expired" : "off";
  } else if (id === "opencode" || id === "openrouter") {
    state =
      status === "connected" || status === "key_stored"
        ? "stored"
        : status === "key_missing"
          ? "settings"
          : status === "unreachable"
            ? "unreachable"
            : status === "key_rejected"
              ? "rejected"
              : "off";
  } else {
    state =
      status === "key_stored"
        ? "stored"
        : status === "key_missing"
          ? "settings"
          : status === "unreachable"
            ? "unreachable"
            : status === "key_rejected"
              ? "rejected"
              : "off";
  }
  return {
    id,
    name: connectionDisplayLabel(connection.kind, connection.label),
    short: SHORT_LABEL[id],
    state,
    model: connection.config.modelId,
    gatewayId: connection.config.gatewayId,
    gatewayModel: connection.config.modelId,
    baseUrl: connection.config.baseUrl,
    keyStored:
      status === "key_stored" ||
      ((id === "opencode" || id === "openrouter") && connection.hasSecret),
    apiStatus: status,
    hasSecret: connection.hasSecret,
    apiKind: connection.kind,
    config: connection.config,
    updatedAt: connection.updatedAt,
  };
}

function apiToUiConnection(id: string | null | undefined): CloudConnectionId | null {
  if (!id) return null;
  return API_TO_UI[id] ?? null;
}

function mapApiRun(run: ApiRun, existing?: TaskRun | null): TaskRun {
  const paused = run.status === "paused";
  const sameRun = existing?.id === run.id;
  const activeMachineId =
    run.activeMachineId ?? (sameRun ? existing?.activeMachineId : undefined);
  const activeMachineName =
    run.activeMachineName ??
    (run.activeMachineId ? undefined : sameRun ? existing?.activeMachineName : undefined);
  return {
    id: run.id,
    botId: run.botId,
    sessionId: run.sourceSessionId ?? run.sessionId,
    machines: [],
    mode: "screen",
    title: run.retrying ? "Retrying…" : paused ? "Paused" : "Working",
    toolLabel: existing?.currentTool ?? "tinybots",
    paused,
    retrying: run.retrying === true,
    startedAt: run.startedAt,
    ...(run.activeMs !== undefined
      ? { activeMs: run.activeMs, clockStartedAt: run.clockStartedAt ?? null, action: run.action }
      : sameRun
        ? {
            activeMs: existing?.activeMs,
            clockStartedAt: existing?.clockStartedAt,
            action: existing?.action,
          }
        : {}),
    ...(run.waitingOn !== undefined
      ? { waitingOn: run.waitingOn }
      : sameRun
        ? { waitingOn: existing?.waitingOn }
        : {}),
    ...(run.toolUse !== undefined
      ? { toolUse: run.toolUse }
      : sameRun && existing?.toolUse !== undefined
        ? { toolUse: existing.toolUse }
        : {}),
    ...(sameRun ? { computer: existing?.computer } : {}),
    live: true,
    status: run.status,
    sourceSessionTitle: run.sourceSessionTitle ?? run.sessionTitle,
    currentTool: existing?.currentTool,
    ...(activeMachineId ? { activeMachineId } : {}),
    ...(activeMachineName ? { activeMachineName } : {}),
  };
}

function mapApiBot(
  bot: ApiBot,
  existing: Bot | undefined,
  index: number,
): Bot {
  const theme: ThemeId =
    bot.avatar === "obsidian"
      ? "obsidian"
      : (API_THEME_COLORS as readonly string[]).includes(bot.themeColor)
        ? (bot.themeColor as ThemeId)
        : "mint-deep";
  const model = apiToUiConnection(bot.modelConnectionId);
  const activeRun =
    bot.activeRuns !== undefined
      ? bot.activeRuns[0]
        ? mapApiRun(bot.activeRuns[0])
        : null
      : bot.activeRun === undefined
        ? existing?.run ?? null
        : bot.activeRun
          ? mapApiRun(bot.activeRun, existing?.run)
          : null;
  return {
    id: bot.id,
    name: bot.name,
    role: bot.personality || "Assistant",
    personality: bot.personality ?? "",
    // A list read before the last change must not bring the older soul back.
    ...((existing?.soulVersion ?? 0) > (bot.soulVersion ?? Infinity)
      ? {
          soul: existing!.soul,
          soulVersion: existing!.soulVersion,
          ...(existing!.soulLocks ? { soulLocks: existing!.soulLocks } : {}),
        }
      : {
          soul: bot.soul ?? "",
          soulVersion: bot.soulVersion,
          ...(bot.soulLocks ? { soulLocks: bot.soulLocks } : {}),
        }),
    glyph: existing?.glyph ?? (index % 2 === 0 ? "sun" : "cube"),
    theme,
    model: model ?? "gateway",
    modelSet: bot.modelConnectionId !== null,
    autoMemory: bot.autoMemory,
    computerMode: bot.computerMode ?? "auto",
    runTokenLimit: bot.runTokenLimit ?? null,
    runMoneyLimitUsd: bot.runMoneyLimitUsd ?? null,
    outlawMode: bot.outlawMode === true,
    delegateToCodex: false,
    pin: bot.pinnedMachineId,
    lastUsed: existing?.lastUsed ?? {},
    expanded: existing?.expanded ?? false,
    run: activeRun,
  };
}

function mapApiMessage(message: ApiMessage): Message {
  return {
    id: message.id,
    role: message.role,
    text: message.text,
    ...(message.blocks !== undefined ? { blocks: message.blocks } : {}),
    ...(message.via ? { via: message.via } : {}),
    ...(message.formRef ? { formRef: message.formRef } : {}),
    ...(message.rich !== undefined ? { rich: message.rich } : {}),
    ...(message.richFallback !== undefined ? { richFallback: message.richFallback } : {}),
    ...(message.images !== undefined ? { images: message.images } : {}),
    ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
    ...(message.outcome ? { outcome: message.outcome } : {}),
    ...(message.toolUse ? { toolUse: message.toolUse } : {}),
    ...(message.usage ? { usage: message.usage } : {}),
    ...(message.runId ? { runId: message.runId } : {}),
    createdAt: message.createdAt,
  };
}

function mapApiSession(session: ApiSession, draft: string, existing?: Session): Session {
  return {
    id: session.id,
    botId: session.botId,
    title: session.title,
    archivedAt: session.archivedAt ?? null,
    ...(session.kind ? { kind: session.kind } : existing?.kind ? { kind: existing.kind } : {}),
    messages: existing?.messages ?? [],
    draft: existing?.draft ?? draft,
    ...(existing?.pendingAttachments?.length
      ? { pendingAttachments: existing.pendingAttachments }
      : {}),
    ...(existing?.attachmentError ? { attachmentError: existing.attachmentError } : {}),
    ...(existing?.queuedRetry ? { queuedRetry: existing.queuedRetry } : {}),
    blocked: existing?.blocked ?? false,
    ...(existing?.blockedResult ? { blockedResult: existing.blockedResult } : {}),
    lastOpenedAt: session.lastOpenedAt,
    memoryReceipts: existing?.memoryReceipts ?? [],
    ...(existing?.soulReceipts ? { soulReceipts: existing.soulReceipts } : {}),
    ...(existing?.memoryBatches ? { memoryBatches: existing.memoryBatches } : {}),
    ...(existing?.memoryUses ? { memoryUses: existing.memoryUses } : {}),
    taskReceipts: existing?.taskReceipts ?? [],
    approvals: existing?.approvals ?? [],
    ...(existing?.streamText !== undefined ? { streamText: existing.streamText } : {}),
    ...(existing?.streamSpec !== undefined ? { streamSpec: existing.streamSpec } : {}),
    ...(existing?.streamRunId !== undefined ? { streamRunId: existing.streamRunId } : {}),
    loaded: existing?.loaded ?? false,
    sending: existing?.sending ?? false,
    queuedMessages: existing?.queuedMessages ?? [],
    run: null,
  };
}

/** Clear streaming state only when it belongs to this run. */
function clearRunStreaming(session: Session, runId: string): void {
  if (session.streamRunId && session.streamRunId !== runId) return;
  delete session.streamText;
  delete session.streamSpec;
  delete session.streamRunId;
  session.liveImages = session.liveImages?.filter((image) => image.runId !== runId);
  if (session.liveImages?.length === 0) delete session.liveImages;
}

/** Keep the legacy bot-level mirror for card badges while chats own their runs. */
function syncBotRun(draft: AppState, botId: string): void {
  const bot = draft.bots.find((candidate) => candidate.id === botId);
  if (!bot) return;
  const runs: TaskRun[] = [];
  for (const session of draft.sessions) {
    if (session.botId === botId && session.run) runs.push(session.run);
  }
  if (runs.length === 0) {
    bot.run = null;
    return;
  }
  runs.sort((a, b) => b.startedAt - a.startedAt);
  bot.run = runs[0]!;
}

/** Apply every active run from a bot detail response to its own chat. */
function applyActiveRunsToDraft(
  draft: AppState,
  botId: string,
  activeRuns: ApiRun[],
): void {
  for (const run of activeRuns) {
    const sessionId = run.sourceSessionId ?? run.sessionId;
    const session = draft.sessions.find(
      (candidate) => candidate.id === sessionId && candidate.botId === botId,
    );
    if (session) session.run = mapApiRun(run, session.run);
  }
  syncBotRun(draft, botId);
}

function mapApiMemory(memory: ApiMemory): MemoryItem {
  return {
    id: memory.id,
    ownerBotId: memory.scope === "global" ? null : memory.botId,
    text: memory.text,
    source: memory.sourceSessionId ?? "",
    deleted: false,
    createdAt: memory.createdAt,
    kind: memory.kind,
    scope: memory.scope,
    sourceSessionId: memory.sourceSessionId,
    updatedAt: memory.updatedAt,
  };
}

const LOCAL_AGENT_TOOL_LABELS: ReadonlyArray<
  readonly [string, string, import("@tinybots/protocol").AgentUsageId]
> = [
  ["agent_codex", "Codex", "codex"],
  ["agent_claude", "Claude", "claude"],
  ["agent_antigravity", "Antigravity", "antigravity"],
  ["agent_opencode", "opencode", "opencode"],
  ["agent_pi", "Pi", "pi"],
  ["agent_grok", "Grok Build", "grok"],
];

function mapApiMachine(machine: ApiMachine, now: number): Machine {
  const os = machine.platform === "macos" ? "macOS" : machine.platform === "windows" ? "Windows" : "Linux";
  const kinds = new Set(machine.tools.map((tool) => tool.kind));
  const names = machine.tools.map((tool) => tool.def.name.toLowerCase());
  const nameSet = new Set(names);
  const enabledAgents = LOCAL_AGENT_TOOL_LABELS.filter(([toolName]) => nameSet.has(toolName));
  const agentNames = enabledAgents.map(([, label]) => label);
  const agentIds = enabledAgents.map(([, , agentId]) => agentId);
  const agentCli =
    kinds.has("agent") ||
    agentNames.length > 0 ||
    names.some(
      (name) =>
        name.startsWith("agent_") ||
        name.includes("codex") ||
        name.includes("claude") ||
        name.includes("antigravity") ||
        name.includes("opencode") ||
        name.includes("grok") ||
        name.includes("agent"),
    );
  const lastSeenHoursAgo =
    machine.lastSeen === null
      ? undefined
      : Math.max(1, Math.round((now - machine.lastSeen) / 3_600_000));
  return {
    id: machine.id,
    name: machine.name,
    os,
    online: typeof machine.online === "boolean" ? machine.online : null,
    ...(lastSeenHoursAgo !== undefined ? { lastSeenHoursAgo } : {}),
    lastSeen: machine.lastSeen,
    tools: {
      screen: kinds.has("screen"),
      folders: kinds.has("fs"),
      commands: kinds.has("run"),
      agentCli,
    },
    ...(agentNames.length > 0 ? { agentNames } : {}),
    ...(agentIds.length > 0 ? { agentIds } : {}),
    ...(machine.agentUsage && machine.agentUsage.length > 0
      ? { agentUsage: machine.agentUsage }
      : {}),
    ...(machine.droppedTools ? { droppedTools: machine.droppedTools } : {}),
    botAccess: machine.bots,
    notes: [],
    state: machine.state,
    version: machine.nodeVersion,
    ...(machine.update ? { update: machine.update } : {}),
    ...(machine.screenLease !== undefined ? { screenLease: machine.screenLease } : {}),
  };
}

function mapLivePasskey(passkey: LivePasskey): PasskeyInfo {
  return {
    id: passkey.id,
    name: passkey.name,
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
    deviceId: passkey.deviceId ?? "",
    usedBy: passkey.usedBy ?? [],
    unknownUse: passkey.unknownUse ?? false,
    holdUntil: passkey.holdUntil ?? null,
  };
}

/**
 * Browsers use NotAllowedError for a cancelled or timed-out prompt. The pinned
 * browser library passes that error through as a WebAuthnError with
 * ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY and keeps NotAllowedError as its name
 * and cause name; programmatic aborts use ERROR_CEREMONY_ABORTED. Plain
 * AbortError is included because Android Chrome can surface it directly.
 */
function isPasskeyCancellation(error: unknown): boolean {
  if (!(error instanceof WebAuthnError)) {
    return (
      error instanceof Error &&
      (error.name === "NotAllowedError" || error.name === "AbortError")
    );
  }
  const cause = (error as { cause?: unknown }).cause;
  return (
    error.code === "ERROR_CEREMONY_ABORTED" ||
    error.name === "NotAllowedError" ||
    error.name === "AbortError" ||
    (cause instanceof Error &&
      (cause.name === "NotAllowedError" || cause.name === "AbortError"))
  );
}

function passkeyErrorDetail(error: unknown): string {
  if (error instanceof LiveApiError) {
    const code = error.code && error.code !== `http_${error.status}` ? ` ${error.code}` : "";
    const message = error.message && error.message !== error.code ? `: ${error.message}` : "";
    return `HTTP ${error.status}${code}${message}`;
  }
  if (error instanceof WebAuthnError) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const name = (cause as { name?: unknown }).name;
      const message = (cause as { message?: unknown }).message;
      if (typeof message === "string" && message) {
        return `${typeof name === "string" && name ? name : error.name}: ${message}`;
      }
    }
    return `${error.name}: ${error.message}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  if (typeof error === "string") return error;
  return "";
}

function withPasskeyDetail(message: string, error: unknown): string {
  const detail = passkeyErrorDetail(error);
  return detail ? `${message} (${detail})` : message;
}

function passkeySignInMessage(error: unknown): string {
  if (
    error instanceof PasskeyCeremonyTimeoutError ||
    (error instanceof Error && error.name === "TimeoutError")
  ) {
    return withPasskeyDetail(
      "Passkey sign-in timed out before the passkey prompt completed. Try again, or use your setup or invite link below.",
      error,
    );
  }
  if (isPasskeyCancellation(error)) {
    return withPasskeyDetail(
      "Passkey sign-in was cancelled or timed out. Try again, or use your setup or invite link below.",
      error,
    );
  }
  if (error instanceof WebAuthnError) {
    if (error.code === "ERROR_INVALID_DOMAIN" || error.code === "ERROR_INVALID_RP_ID") {
      return withPasskeyDetail(
        "This address can’t use passkeys. Open tinybots on its usual domain and try again.",
        error,
      );
    }
  }
  if (error instanceof LiveApiError) {
    if (error.status === 0) {
      return withPasskeyDetail("Network error. Check your connection and try again.", error);
    }
    if (error.status === 429) {
      return withPasskeyDetail("Too many attempts. Try again shortly.", error);
    }
    if (error.status === 404 || error.status === 503) {
      return withPasskeyDetail(
        "No passkey is available on this server yet. Use your setup or invite link below.",
        error,
      );
    }
  }
  return withPasskeyDetail(
    "That passkey didn’t work. Try again, or use your setup or invite link below.",
    error,
  );
}

function passkeyRegistrationMessage(error: unknown): string {
  if (
    error instanceof PasskeyCeremonyTimeoutError ||
    (error instanceof Error && error.name === "TimeoutError")
  ) {
    return withPasskeyDetail(
      "Passkey setup timed out before the prompt completed. Try again when you are ready.",
      error,
    );
  }
  if (isPasskeyCancellation(error)) {
    return withPasskeyDetail(
      "Passkey setup was cancelled or timed out. Try again when you are ready.",
      error,
    );
  }
  if (error instanceof WebAuthnError) {
    if (error.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") {
      return withPasskeyDetail("This device already has a passkey for tinybots.", error);
    }
    if (
      error.code === "ERROR_INVALID_DOMAIN" ||
      error.code === "ERROR_INVALID_RP_ID" ||
      error.code === "ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT"
    ) {
      return withPasskeyDetail(
        "This browser can’t add a passkey for this address. Open tinybots on its usual domain and try again.",
        error,
      );
    }
  }
  if (error instanceof LiveApiError) {
    if (error.code === "passkey_removed") {
      return "That passkey was removed less than 7 days ago. Bring it back with Undo, or add a different one.";
    }
    if (error.code === "passkey_exists") return "That passkey is already in your list.";
    if (error.status === 0) {
      return withPasskeyDetail("Network error. Check your connection and try again.", error);
    }
    if (error.status === 503) {
      return withPasskeyDetail("Passkeys are not available on this server yet.", error);
    }
  }
  return withPasskeyDetail("Could not add that passkey. Try again.", error);
}

type PasskeySettingChange =
  | { kind: "check" }
  | { kind: "approval-window"; minutes: ApprovalWindowMinutes }
  | { kind: "approval-window"; window: typeof APPROVAL_WINDOW_SESSION | typeof APPROVAL_WINDOW_TRUSTED };

/** Hands a file the app already has to the browser's downloads. */
function saveFile(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  // Some browsers read the file only after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function wasCancelled(error: unknown): boolean {
  return (
    error instanceof PasskeyCeremonyTimeoutError ||
    (error instanceof Error && error.name === "TimeoutError") ||
    isPasskeyCancellation(error)
  );
}

/**
 * Why a passkey check did not go through. `kept` says what stayed the same, so
 * a closed prompt is never mistaken for a yes.
 */
function passkeyCheckMessage(error: unknown, kept: string): string {
  if (wasCancelled(error)) return `The passkey check was closed or timed out. ${kept}`;
  if (error instanceof LiveApiError) {
    switch (error.code) {
      case "last_passkey":
        return "That’s your only passkey. Add another one first, then remove this one.";
      case "passkey_recovery_hold":
        return `A passkey from a setup link can’t remove older ones or sign out other devices on its first day. Use an older one, or wait. Lost them all? On the computer you deploy from, run ${RESET_PASSKEYS_COMMAND}`;
      case "passkey_undo_same":
        return "That’s the passkey this is about. Use another one.";
      case "no_other_passkey":
        return `Undo needs another passkey, and there isn’t one. On the computer you deploy from, run ${RESET_PASSKEYS_COMMAND}`;
      case "passkey_exists":
        return "It can’t come back while another passkey uses the same id. Remove that one first, then press Undo again.";
      case "passkey_undo_expired":
        return "It was removed more than 7 days ago, so it can’t come back.";
      case "passkey_undo_changed":
        return "This changed while you were looking. Press Undo again to see the new list.";
      case "passkey_undo_done":
        return "That’s already undone.";
      case "no_passkey":
        return `This needs a passkey, and there isn’t one yet. Add one first. ${kept}`;
      case "passkey_step_required":
        return "Check your passkey on this device first.";
      case "approval_changed":
        return `This changed while you were looking. Check it and answer again. ${kept}`;
      case "passkey_unavailable":
        return `Passkeys don’t work on this address. Open tinybots on its usual one. ${kept}`;
      case "approval_proof_invalid":
      case "approval_proof_required":
      case "approval_delegation_invalid":
      case "passkey_proof_invalid":
      case "passkey_proof_required":
        return `That passkey check didn’t work. ${kept} Try again.`;
      default:
        if (error.status === 0) return `No connection. ${kept} Try again.`;
    }
  }
  if (error instanceof WebAuthnError) {
    if (error.code === "ERROR_INVALID_DOMAIN" || error.code === "ERROR_INVALID_RP_ID") {
      return `Passkeys don’t work on this address. Open tinybots on its usual one. ${kept}`;
    }
  }
  return `Something went wrong. ${kept} Try again.`;
}

async function authenticateWithPasskey(options: PublicKeyCredentialRequestOptionsJSON) {
  let dispose = () => {};
  try {
    return await withPasskeyPrompt(() =>
      runPasskeyCeremony((timeoutSignal) =>
      startAuthentication({
        optionsJSON: options,
        overrideGetOptions(getOptions) {
          const linked = linkAbortSignals(getOptions.signal, timeoutSignal);
          dispose = linked.dispose;
          // Leave mediation at the browser/library default ("optional"), matching
          // the standard SimpleWebAuthn flow used by working passkey sites.
          return {
            ...getOptions,
            signal: linked.signal,
          };
        },
      }),
      ),
    );
  } finally {
    dispose();
  }
}

async function registerWithPasskey(options: PublicKeyCredentialCreationOptionsJSON) {
  let dispose = () => {};
  try {
    return await withPasskeyPrompt(() =>
      runPasskeyCeremony((timeoutSignal) =>
      startRegistration({
        optionsJSON: options,
        overrideCreateOptions(createOptions) {
          const linked = linkAbortSignals(createOptions.signal, timeoutSignal);
          dispose = linked.dispose;
          return {
            ...createOptions,
            signal: linked.signal,
          };
        },
      }),
      ),
    );
  } finally {
    dispose();
  }
}

function mapLiveDevice(device: LiveDevice): DeviceInfo {
  return {
    id: device.id,
    label: device.label,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    revokedAt: device.revokedAt,
    current: device.current,
    trusted: device.trusted,
  };
}

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function timeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function memoryReceiptFromEvent(
  event: Extract<ApiEvent, { type: "memory.changed" }>,
  session: Session,
): MemoryReceipt {
  // User actions from Settings have an empty run id and no message id; keep
  // those receipts as standalone entries at the end of the open chat.
  const afterMessageId =
    event.messageId ?? (event.runId ? session.messages.at(-1)?.id : undefined) ?? "";
  return {
    id: `mr-${event.seq}`,
    memoryId: event.memory.id,
    afterMessageId,
    createdAt: event.at,
    action: event.action,
    memoryText: event.memory.text,
  };
}

function memoryReceiptFromHistory(
  receipt: ApiMemoryReceipt,
  index: number,
  session: Session,
): MemoryReceipt {
  const at = receipt.at ?? receipt.memory.updatedAt;
  const afterMessageId =
    receipt.messageId ?? (receipt.runId ? session.messages.at(-1)?.id : undefined) ?? "";
  return {
    id: `mr-hist-${index}-${receipt.memory.id}-${receipt.action}`,
    memoryId: receipt.memory.id,
    afterMessageId,
    createdAt: at,
    action: receipt.action,
    memoryText: receipt.memory.text,
  };
}

function messageMatches(a: Message, b: Message): boolean {
  return a.id === b.id;
}

function upsertMessage(session: Session, message: Message): Message {
  const existing = session.messages.find((candidate) => messageMatches(candidate, message));
  if (!existing) {
    session.messages.push(message);
    return message;
  }
  // Server messages omit local fields, so a plain merge would leave a stale Retry.
  delete existing.delivery;
  delete existing.deliveryError;
  delete existing.replyClick;
  return Object.assign(existing, message);
}

function localMessage(session: Session, pending: PendingSend): Message {
  const existing = session.messages.find((message) => message.id === pending.clientId);
  if (existing) return existing;
  const message: Message = {
    id: pending.clientId,
    role: "user",
    text: pending.text,
    ...(pending.attachments?.length ? { attachments: pending.attachments } : {}),
    ...(pending.reuseAttachmentMessageId
      ? { reuseAttachmentMessageId: pending.reuseAttachmentMessageId }
      : {}),
    createdAt: pending.createdAt,
  };
  session.messages.push(message);
  return message;
}

function markSending(session: Session, pending: PendingSend): void {
  const message = localMessage(session, pending);
  if (pending.reuseAttachmentMessageId) {
    message.reuseAttachmentMessageId = pending.reuseAttachmentMessageId;
  } else {
    delete message.reuseAttachmentMessageId;
  }
  message.delivery = "sending";
  delete message.deliveryError;
  if (pending.replyClick) message.replyClick = pending.replyClick;
}

function markFailed(session: Session, pending: PendingSend, reason: string): void {
  const message = localMessage(session, pending);
  if (pending.reuseAttachmentMessageId) {
    message.reuseAttachmentMessageId = pending.reuseAttachmentMessageId;
  } else {
    delete message.reuseAttachmentMessageId;
  }
  message.delivery = "failed";
  message.deliveryError = reason;
  if (pending.replyClick) message.replyClick = pending.replyClick;
}

/** Remove a placeholder when the Hub queues it or assigns a different id. */
function discardOptimisticMessage(session: Session, clientId: string): void {
  const index = session.messages.findIndex((message) => message.id === clientId);
  if (index === -1) return;
  const message = session.messages[index];
  if (message?.runId || message?.outcome) {
    delete message.delivery;
    delete message.deliveryError;
    delete message.replyClick;
    return;
  }
  session.messages.splice(index, 1);
}

function upsertApproval(session: Session, approval: ApiApproval): void {
  const list = session.approvals ?? (session.approvals = []);
  const index = list.findIndex((candidate) => candidate.id === approval.id);
  if (index === -1) list.push(approval);
  else list[index] = { ...list[index], ...approval };
}

function upsertSecretRequest(session: Session, request: ApiSecretRequest): void {
  const list = session.secretRequests ?? (session.secretRequests = []);
  const index = list.findIndex((candidate) => candidate.id === request.id);
  if (index === -1) list.push(request);
  // An answered request never becomes pending again, whatever arrives late.
  else if (request.status !== "pending" || list[index]!.status === "pending") list[index] = request;
}

/**
 * Applies one bot's successful pending list to every session of that bot.
 * The list is authoritative for approvals that were still pending, so a local
 * pending entry missing from it is dropped (it was answered, stopped or
 * expired elsewhere). Resolved entries stay for their cards.
 */
function reconcilePendingApprovals(
  draft: AppState,
  botId: string,
  pending: readonly ApiApproval[],
): void {
  const pendingIds = new Set(pending.map((approval) => approval.id));
  for (const session of draft.sessions) {
    if (session.botId !== botId) continue;
    const kept = (session.approvals ?? []).filter(
      (approval) => approval.status !== "pending" || pendingIds.has(approval.id),
    );
    for (const approval of pending) {
      if (approval.sessionId !== session.id) continue;
      if (!kept.some((candidate) => candidate.id === approval.id)) kept.push(approval);
    }
    session.approvals = kept;
  }
}

function statusMessageForConnection(connection: ApiConnection): string {
  switch (connection.kind) {
    case "ai_gateway":
      return connection.status === "ready"
        ? "Saved. Cloudflare AI Gateway is ready."
        : "Saved. Add a model ID to make the gateway ready.";
    case "chatgpt_legacy":
      if (connection.status === "connected") {
        return "Connected. The ChatGPT token is saved encrypted and never shown again.";
      }
      if (connection.status === "expired") return "The ChatGPT connection expired. Reconnect with a new token.";
      return "ChatGPT is not connected.";
    case "opencode_go":
    case "openrouter": {
      const name = connection.kind === "opencode_go" ? "OpenCode Go" : "OpenRouter";
      const article = connection.kind === "openrouter" ? "an" : "a";
      if (connection.status === "connected") {
        return `Saved. ${name} API key is stored encrypted and never shown again.`;
      }
      if (connection.status === "key_missing") {
        return `Saved. Add ${article} ${name} API key to connect.`;
      }
      if (connection.status === "key_rejected") {
        return `Saved, but ${name} rejected the API key. Replace it.`;
      }
      if (connection.status === "unreachable") {
        return `Saved, but ${name} is unreachable from Cloudflare.`;
      }
      return `Saved. ${name} is not configured yet.`;
    }
    case "custom_openai":
      if (connection.status === "key_stored") {
        return "Saved. Settings stored and CUSTOM_API_KEY is present in Workers Secrets.";
      }
      if (connection.status === "key_missing") {
        return "Saved. CUSTOM_API_KEY is missing. Set it as a Worker secret: fill CUSTOM_API_KEY from a hidden prompt and run `pnpm run deploy -- --host hub.example.com`, or run `pnpm exec cf workers secrets update CUSTOM_API_KEY --worker tinybots-cloud`, then reload.";
      }
      if (connection.status === "key_rejected") return "Saved, but the endpoint rejected the key. Replace the Worker secret.";
      if (connection.status === "unreachable") return "Saved, but the endpoint is unreachable from Cloudflare.";
      return "Saved. The custom API is not configured yet.";
    default:
      return "Saved.";
  }
}

export function createLiveStore(
  transport: LiveTransport,
  options: LiveStoreOptions = {},
): AppStore {
  const now = options.now ?? (() => Date.now());
  const storage = options.storage !== undefined ? options.storage : browserDraftStorage();

  function applyChatGptDeviceResult(result: ApiChatGptDeviceLogin): ApiChatGptDeviceLogin {
    if (result.status === "connected" && result.connection) {
      const mapped = mapConnection(result.connection);
      setState((draft) => {
        draft.cloud = { ...draft.cloud, chatgpt: mapped };
      });
    }
    return result;
  }

  const initialStoredDrafts = readDraftsSnapshot(storage);
  let drafts: Record<string, string> = initialStoredDrafts ? initialStoredDrafts.drafts : {};
  let draftsEpoch = initialStoredDrafts ? initialStoredDrafts.epoch : 0;
  const draftWriterId = newDraftWriterId();
  const dirtyDrafts = new Map<string, { epoch: number; base: DraftToken; value: string }>();

  function setLocalDraft(target: Record<string, string>, sessionId: string, value: string): void {
    if (value) target[sessionId] = value;
    else delete target[sessionId];
  }

  function applyEligibleDirty(
    target: Record<string, string>,
    state: DraftStorageState,
    epoch: number,
  ): void {
    for (const [sessionId, entry] of Array.from(dirtyDrafts.entries())) {
      if (entry.epoch !== epoch) {
        dirtyDrafts.delete(sessionId);
        continue;
      }
      if (state.epoch !== epoch) continue;
      const current = state.records[sessionId];
      if (!draftTokenMatches(draftTokenOf(current), entry.base)) {
        // A peer wrote a newer same-chat revision; its draft supersedes the
        // stale local overlay instead of being overwritten by it.
        dirtyDrafts.delete(sessionId);
        continue;
      }
      setLocalDraft(target, sessionId, entry.value);
    }
  }

  function flushDirtyDrafts(): boolean {
    let adoptedNewer = false;
    for (const sessionId of Array.from(dirtyDrafts.keys())) {
      const entry = dirtyDrafts.get(sessionId);
      if (!entry) continue;
      if (entry.epoch !== draftsEpoch) {
        dirtyDrafts.delete(sessionId);
        continue;
      }
      const state = readDraftState(storage);
      if (state && state.epoch > draftsEpoch) {
        draftsEpoch = state.epoch;
        dirtyDrafts.clear();
        drafts = { ...state.drafts };
        adoptedNewer = true;
        break;
      }
      const stateAt = state && state.epoch === draftsEpoch ? state : null;
      const current = stateAt?.records[sessionId];
      if (stateAt && !draftTokenMatches(draftTokenOf(current), entry.base)) {
        dirtyDrafts.delete(sessionId);
        setLocalDraft(drafts, sessionId, stateAt.drafts[sessionId] ?? "");
        continue;
      }
      const result = writeDraftRecord(storage, {
        epoch: draftsEpoch,
        sessionId,
        text: entry.value,
        writer: draftWriterId,
        expected: entry.base,
        preferPeerOnTie: true,
      });
      if (result.staleGeneration) {
        const newer = result.state ?? readDraftState(storage);
        if (newer && newer.epoch > draftsEpoch) {
          draftsEpoch = newer.epoch;
          dirtyDrafts.clear();
          drafts = { ...newer.drafts };
          adoptedNewer = true;
        } else {
          dirtyDrafts.delete(sessionId);
        }
        break;
      }
      if (result.writeFailed) continue;
      dirtyDrafts.delete(sessionId);
      setLocalDraft(drafts, sessionId, result.text ?? entry.value);
    }
    return adoptedNewer;
  }

  function draftsMapsEqual(
    a: Record<string, string>,
    b: Record<string, string>,
    ignoreSessionId?: string,
  ): boolean {
    for (const [key, value] of Object.entries(a)) {
      if (key === ignoreSessionId) continue;
      if (b[key] !== value) return false;
    }
    for (const [key, value] of Object.entries(b)) {
      if (key === ignoreSessionId) continue;
      if (a[key] !== value) return false;
    }
    return true;
  }

  function syncDraftsToState(options: { clearDeckDrafts?: boolean } = {}): void {
    setState((draft) => {
      if (options.clearDeckDrafts) delete draft.deckDrafts;
      for (const session of draft.sessions) {
        session.draft = drafts[session.id] ?? "";
      }
      for (const session of draft.archivedSessions) {
        session.draft = drafts[session.id] ?? "";
      }
    });
  }

  function reconcileDraftsFromStorage(): boolean {
    const stored = readDraftsSnapshot(storage);
    if (!stored || stored.epoch <= draftsEpoch) return false;
    draftsEpoch = stored.epoch;
    drafts = { ...stored.drafts };
    dirtyDrafts.clear();
    syncDraftsToState({ clearDeckDrafts: true });
    return true;
  }

  function draftFor(sessionId: string): string {
    return drafts[sessionId] ?? "";
  }

  function setDraftValue(sessionId: string, value: string): boolean {
    const prevDrafts = drafts;
    let adoptedNewer = false;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = readDraftState(storage);
      if (state && state.epoch > draftsEpoch) {
        draftsEpoch = state.epoch;
        dirtyDrafts.clear();
        drafts = { ...state.drafts };
        adoptedNewer = true;
      }
      let base: Record<string, string>;
      let stateAt: DraftStorageState | null = null;
      if (state && state.epoch === draftsEpoch) {
        stateAt = state;
        base = { ...state.drafts };
        applyEligibleDirty(base, state, draftsEpoch);
      } else {
        base = { ...drafts };
        for (const [sid, entry] of Array.from(dirtyDrafts.entries())) {
          if (entry.epoch !== draftsEpoch) dirtyDrafts.delete(sid);
        }
      }
      const baseToken = draftTokenOf(stateAt?.records[sessionId]);
      setLocalDraft(base, sessionId, value);
      drafts = base;
      dirtyDrafts.delete(sessionId);

      const result = writeDraftRecord(storage, {
        epoch: draftsEpoch,
        sessionId,
        text: value,
        writer: draftWriterId,
      });
      if (result.staleGeneration) {
        // A clear committed between our read and write; adopt the newer
        // generation on the next iteration and persist the fresh edit there.
        continue;
      }
      if (result.writeFailed) {
        dirtyDrafts.set(sessionId, { epoch: draftsEpoch, base: baseToken, value });
        break;
      }
      if (result.conflict && (result.text ?? "") !== value) {
        setLocalDraft(drafts, sessionId, result.text ?? "");
      }
      if (flushDirtyDrafts()) adoptedNewer = true;
      break;
    }

    const targetText = drafts[sessionId] ?? "";
    const targetChanged = targetText !== value || (value === "" && sessionId in drafts);
    const synced =
      adoptedNewer || targetChanged || !draftsMapsEqual(prevDrafts, drafts, sessionId);
    if (synced) syncDraftsToState({ clearDeckDrafts: adoptedNewer });
    return synced;
  }

  function clearSubmittedDraft(
    sessionId: string,
    submittedDraft: string,
    submittedEpoch: number,
  ): void {
    if (!submittedDraft) return;
    const prevDrafts = drafts;
    const dirtyTarget = dirtyDrafts.get(sessionId);
    const state = readDraftState(storage);
    if (state && state.epoch > submittedEpoch) {
      // A newer generation exists (missed clear broadcast). Leave storage and
      // draftsEpoch untouched; only drop the submitted local copy.
      if (drafts[sessionId] === submittedDraft) {
        const next = { ...drafts };
        delete next[sessionId];
        drafts = next;
      }
      if (dirtyTarget?.epoch === submittedEpoch) dirtyDrafts.delete(sessionId);
      return;
    }

    if (!state || state.epoch < submittedEpoch) {
      if (drafts[sessionId] === submittedDraft) {
        const next = { ...drafts };
        delete next[sessionId];
        drafts = next;
      }
      if (dirtyTarget?.epoch === submittedEpoch) dirtyDrafts.delete(sessionId);
      return;
    }

    // state.epoch === submittedEpoch
    const stateAt = state;
    const prevRecord = stateAt.records[sessionId];
    const prevToken = draftTokenOf(prevRecord);
    let submittedBase: DraftToken | null = null;
    if (dirtyTarget && dirtyTarget.epoch === submittedEpoch && dirtyTarget.value === submittedDraft) {
      submittedBase = dirtyTarget.base;
    } else if (prevRecord && prevRecord.text === submittedDraft) {
      submittedBase = prevToken;
    }

    const base: Record<string, string> = { ...stateAt.drafts };
    applyEligibleDirty(base, stateAt, submittedEpoch);
    dirtyDrafts.delete(sessionId);

    const canClear = submittedBase !== null && draftTokenMatches(prevToken, submittedBase);
    if (canClear) {
      const result = writeDraftRecord(storage, {
        epoch: submittedEpoch,
        sessionId,
        text: "",
        writer: draftWriterId,
        expected: submittedBase!,
        preferPeerOnTie: true,
      });
      if (result.staleGeneration) {
        if (drafts[sessionId] === submittedDraft) {
          const next = { ...drafts };
          delete next[sessionId];
          drafts = next;
        }
        return;
      }
      if (result.writeFailed) {
        delete base[sessionId];
        drafts = base;
        dirtyDrafts.set(sessionId, { epoch: submittedEpoch, base: submittedBase!, value: "" });
      } else if (result.conflict) {
        setLocalDraft(base, sessionId, result.text ?? "");
        drafts = base;
        flushDirtyDrafts();
      } else {
        delete base[sessionId];
        drafts = base;
        flushDirtyDrafts();
      }
    } else {
      // Another tab wrote a newer same-chat draft (or our submitted text was
      // never persisted): preserve storage and sync this tab to it.
      setLocalDraft(base, sessionId, stateAt.drafts[sessionId] ?? "");
      drafts = base;
    }

    if (!draftsMapsEqual(prevDrafts, drafts) || drafts[sessionId] !== prevDrafts[sessionId]) {
      syncDraftsToState();
    }
  }

  function restoreSubmittedDraft(
    sessionId: string,
    text: string,
    submittedEpoch: number,
  ): boolean {
    if (draftsEpoch !== submittedEpoch) return false;
    if (drafts[sessionId]) return false;
    const state = readDraftState(storage);
    if (state && state.epoch > submittedEpoch) return false;
    const stateAt = state && state.epoch === submittedEpoch ? state : null;
    const current = stateAt?.records[sessionId];
    const currentToken = draftTokenOf(current);
    const dirtyTarget = dirtyDrafts.get(sessionId);
    const ourPendingClear = Boolean(
      dirtyTarget &&
        dirtyTarget.epoch === submittedEpoch &&
        dirtyTarget.value === "" &&
        draftTokenMatches(currentToken, dirtyTarget.base),
    );

    if (current && current.text !== "" && !ourPendingClear) {
      // Peer wrote a newer draft for this chat after our send cleared it.
      const base: Record<string, string> = stateAt ? { ...stateAt.drafts } : { ...drafts };
      if (stateAt) applyEligibleDirty(base, stateAt, submittedEpoch);
      setLocalDraft(base, sessionId, current.text);
      drafts = base;
      syncDraftsToState();
      return false;
    }

    if (!text) {
      // Attachment-only queue failure: the slot is free (no peer draft),
      // caller may restore its pending attachments.
      return true;
    }

    const base: Record<string, string> = stateAt ? { ...stateAt.drafts } : { ...drafts };
    if (stateAt) applyEligibleDirty(base, stateAt, submittedEpoch);
    setLocalDraft(base, sessionId, text);
    drafts = base;
    dirtyDrafts.delete(sessionId);

    const result = writeDraftRecord(storage, {
      epoch: submittedEpoch,
      sessionId,
      text,
      writer: draftWriterId,
      expected: currentToken,
      preferPeerOnTie: true,
    });
    if (result.staleGeneration) return false;
    if (result.writeFailed) {
      dirtyDrafts.set(sessionId, { epoch: submittedEpoch, base: currentToken, value: text });
      syncDraftsToState();
      return true;
    }
    if (result.conflict) {
      setLocalDraft(base, sessionId, result.text ?? "");
      drafts = base;
      syncDraftsToState();
      return false;
    }
    flushDirtyDrafts();
    syncDraftsToState();
    return true;
  }

  let state: AppState = {
    bots: [],
    sessions: [],
    archivedSessions: [],
    machines: [],
    memories: [],
    cloud: defaultCloud(),
    aiGateway: { available: true, defaultGatewayId: "default" },
    activeBotId: "",
    openSessionByBot: {},
    modalStack: [],
    modalNotice: "",
    toast: null,
    pairing: null,
    mode: "live",
    auth: "loading",
    bootError: null,
    cacheView: "none",
    hydratedScope: null,
    cacheSuspended: false,
    online: typeof navigator === "undefined" ? true : navigator.onLine,
    reconnecting: false,
    memoriesAvailable: false,
    machinesAvailable: false,
    devices: [],
    push: null,
    focusApprovalId: null,
    passkeys: undefined,
    passkeyStep: null,
    approvalDevice: null,
    requirePasskey: true,
    passkeyAvailable: null,
    passkeyCheckFailed: false,
    invite: null,
    routines: [],
    routinesAvailable: false,
    usage: null,
    usageAvailable: false,
    usageNotices: [],
  };

  // -------------------------------------------------------------------------
  // Local cache: read-only preview projection, canonical writes, purge hooks
  // -------------------------------------------------------------------------

  function previewBot(bot: CachedBot): Bot {
    return {
      id: bot.id,
      name: bot.name || "Assistant",
      role: bot.role || "Assistant",
      personality: bot.personality || "",
      soul: "",
      glyph: bot.glyph === "cube" ? "cube" : "sun",
      theme: bot.theme as ThemeId,
      model: "gateway",
      autoMemory: false,
      computerMode: "auto",
      delegateToCodex: false,
      pin: null,
      lastUsed: {},
      expanded: false,
      run: null,
    };
  }

  function clearAllDraftsInMemory(): void {
    drafts = {};
    dirtyDrafts.clear();
    syncDraftsToState({ clearDeckDrafts: true });
  }

  function previewMessage(message: CachedMessage): Message {
    const result: Message = {
      id: message.id,
      role: message.role,
      text: message.text,
      createdAt: message.createdAt,
    };
    if (Array.isArray(message.blocks)) {
      result.blocks = message.blocks.map((block) =>
        block && typeof block === "object" && block.type === "broken"
          ? { ...block, raw: "" }
          : block,
      );
    }
    if (message.rich !== undefined) result.rich = message.rich;
    if (message.via) result.via = message.via;
    if (message.images?.length) result.images = message.images as unknown as Message["images"];
    if (message.attachments?.length) result.attachments = message.attachments;
    if (message.runId) result.runId = message.runId;
    if (message.usage) result.usage = message.usage;
    if (message.toolUse) result.toolUse = message.toolUse;
    if (message.outcome) result.outcome = message.outcome;
    if (message.unverified) result.unverified = true;
    return result;
  }

  function applyCachePreview(preview: Awaited<ReturnType<typeof hydrateCache>> & {}): void {
    if (!preview) return;
    if (cacheSuspendedReason() !== null || state.cacheSuspended === true) return;
    const bots = preview.bots.map(previewBot);
    const sessions: Session[] = [];
    const archivedSessions: Session[] = [];
    for (const cached of preview.sessions) {
      const mapped = mapApiSession(
        {
          id: cached.id,
          botId: cached.botId,
          title: cached.title,
          ...(cached.kind ? { kind: cached.kind } : {}),
          archivedAt: cached.archivedAt,
          lastOpenedAt: cached.lastOpenedAt,
          createdAt: cached.createdAt,
          updatedAt: cached.updatedAt,
        },
        draftFor(cached.id),
      );
      const isActiveCached = cached.id === preview.activeHistory?.sessionId;
      mapped.fromCache = true;
      mapped.loaded = isActiveCached;
      mapped.messages = isActiveCached
        ? (preview.activeHistory?.messages ?? []).map(previewMessage)
        : [];
      if (isActiveCached && preview.activeHistory?.truncated) {
        mapped.cacheTruncated = true;
      }
      if (isActiveCached && preview.activeHistory) {
        rememberCoveredSeq(preview.activeHistory.sessionId, preview.activeHistory.coveredSeq);
      }
      if (cached.archivedAt !== null) archivedSessions.push(mapped);
      else sessions.push(mapped);
    }
    // If the network already failed while hydration was in flight, this late
    // preview becomes the read-only offline view instead of error/Boot.
    const offline = state.auth === "error";
    state = {
      ...state,
      bots,
      sessions,
      archivedSessions,
      activeBotId: preview.activeBotId,
      openSessionByBot: preview.openSessionByBot,
      cacheView: offline ? "offline" : "preview",
      hydratedScope: preview.scopeKey,
      auth: state.auth === "ready" ? "ready" : "loading",
      bootError: null,
    };
    emitChange();
  }

  function startCacheHydration(): void {
    if (!cacheFeatureEnabled()) {
      state = { ...state, cacheView: "none", hydratedScope: null, cacheSuspended: false };
      return;
    }
    if (cacheSuspendedReason() !== null || state.cacheSuspended === true) {
      state = { ...state, cacheView: "none", hydratedScope: null, cacheSuspended: true };
      return;
    }
    const hint = readCacheScopeHint();
    if (!hint) {
      state = { ...state, cacheView: "none", hydratedScope: null };
      // Old data without a matching hint is untrusted and must not be shown.
      void discardUntrustedCache("scope_hint_missing");
      return;
    }
    const generation = authoritativeGeneration;
    const hydrationGen = ++hydrationGeneration;
    const epoch = getCacheEpoch();
    state = { ...state, cacheView: "hydrating", hydratedScope: hint };
    void hydrateCache(hint)
      .then((preview) => {
        if (
          destroyed ||
          generation !== authoritativeGeneration ||
          hydrationGen !== hydrationGeneration
        ) {
          return;
        }
        if (state.auth === "ready" || state.auth === "signin" || state.passkeyStep) return;
        const epochChanged = getCacheEpoch() !== epoch;
        const suspendedNow = cacheSuspendedReason() !== null || state.cacheSuspended === true;
        const hintChanged = readCacheScopeHint() !== hint;
        if (epochChanged || suspendedNow || hintChanged || state.cacheView !== "hydrating") {
          if (state.cacheView === "hydrating" || (suspendedNow && state.cacheSuspended !== true)) {
            state = {
              ...state,
              cacheView: state.cacheView === "hydrating" ? "none" : state.cacheView,
              hydratedScope: state.cacheView === "hydrating" ? null : state.hydratedScope,
              ...(suspendedNow || epochChanged ? { cacheSuspended: true } : {}),
            };
            emitChange();
          }
          return;
        }
        if (!preview) {
          state = { ...state, cacheView: "none", hydratedScope: null };
          emitChange();
          void discardUntrustedCache("hydration_miss");
          return;
        }
        applyCachePreview(preview);
      })
      .catch(() => {
        if (
          destroyed ||
          generation !== authoritativeGeneration ||
          hydrationGen !== hydrationGeneration
        ) {
          return;
        }
        if (state.cacheView === "hydrating") {
          state = { ...state, cacheView: "none", hydratedScope: null };
          emitChange();
        }
      });
  }

  function cacheReadOnlyView(): boolean {
    return state.cacheView === "preview" || state.cacheView === "offline";
  }

  async function loadCachedSessionPreview(sessionId: string): Promise<void> {
    if (!cacheReadOnlyView() || destroyed) return;
    const epoch = getCacheEpoch();
    const cached = await readCachedHistory(sessionId);
    if (
      !cached ||
      destroyed ||
      !cacheReadOnlyView() ||
      getCacheEpoch() !== epoch ||
      cacheSuspendedReason() !== null ||
      state.cacheSuspended === true
    ) {
      return;
    }
    let applied = false;
    setState((draft) => {
      const target = draft.sessions.find((session) => session.id === sessionId);
      if (!target || !target.fromCache) return;
      applied = true;
      target.messages = cached.messages.map(previewMessage);
      target.loaded = true;
      target.title = cached.title;
      if (cached.truncated) target.cacheTruncated = true;
      else delete target.cacheTruncated;
    });
    if (applied) rememberCoveredSeq(sessionId, cached.coveredSeq);
  }

  function cacheLiveWritable(): boolean {
    return (
      cacheFeatureEnabled() &&
      cacheSuspendedReason() === null &&
      state.auth === "ready" &&
      state.cacheView === "live" &&
      state.cacheSuspended !== true &&
      cacheScopeKey !== null
    );
  }

  function cancelCacheWrites(): void {
    if (cacheWriteTimer !== null) {
      clearTimeout(cacheWriteTimer);
      cacheWriteTimer = null;
    }
    cacheDirtySessions.clear();
  }

  function rememberCoveredSeq(sessionId: string, seq: number): void {
    if (!Number.isFinite(seq) || seq < 0) return;
    coveredSeqBySession.set(sessionId, Math.max(coveredSeqBySession.get(sessionId) ?? 0, Math.floor(seq)));
  }

  function cacheWritableSession(botId: string, sessionId: string): Session | null {
    if (!cacheLiveWritable()) return null;
    if (staleAfterReset.has(sessionId)) return null;
    const session = state.sessions.find(
      (candidate) => candidate.id === sessionId && candidate.botId === botId,
    );
    if (!session || session.kind === "work" || session.archivedAt !== null || session.loaded === false) {
      return null;
    }
    if (closedChats.has(sessionId) || staleAfterReset.has(sessionId)) return null;
    return session;
  }

  function scheduleCacheWrite(botId: string, sessionId: string, immediate = false): void {
    if (!cacheWritableSession(botId, sessionId)) return;
    const existing = cacheDirtySessions.get(sessionId);
    cacheDirtySessions.set(sessionId, { botId, immediate: immediate || existing?.immediate === true });
    if (immediate) {
      if (cacheWriteTimer !== null) {
        clearTimeout(cacheWriteTimer);
        cacheWriteTimer = null;
      }
      void flushCacheWrites();
      return;
    }
    if (cacheWriteTimer !== null) return;
    cacheWriteTimer = setTimeout(() => {
      cacheWriteTimer = null;
      void flushCacheWrites();
    }, 350);
  }

  async function flushCacheWrites(): Promise<void> {
    if (!cacheLiveWritable()) {
      cacheDirtySessions.clear();
      return;
    }
    const entries = [...cacheDirtySessions.entries()];
    cacheDirtySessions.clear();
    for (const [sessionId, meta] of entries) {
      if (!cacheLiveWritable()) return;
      const session = cacheWritableSession(meta.botId, sessionId);
      if (!session) continue;
      const messages = session.messages
        .filter((message) => !message.delivery)
        .map((message) =>
          projectCachedMessage(message as unknown as ApiMessage & { unverified?: true }),
        );
      const covered = Math.max(
        coveredSeqBySession.get(sessionId) ?? 0,
        includedSeqBySession.get(sessionId) ?? 0,
        lastEventSeqBySession.get(sessionId) ?? 0,
      );
      if (covered <= 0) continue;
      await writeCachedHistory({
        botId: session.botId,
        sessionId,
        title: session.title,
        lastOpenedAt: session.lastOpenedAt,
        coveredSeq: covered,
        messages,
        archivedAt: session.archivedAt,
      });
    }
  }

  /**
   * Persist one authoritative history response. A windowed response (P1-3)
   * only speaks for the interval between its cursors: the cache replaces that
   * interval, keeps older stored messages as unverified, and drops what the
   * server deleted inside the window. Legacy full responses keep replacing
   * the whole record. Live-confirmed updates arrive through flushCacheWrites.
   */
  function cacheWriteAuthoritative(
    botId: string,
    history: ApiHistory,
    options: { mode?: "latest" | "older"; authoritativeSnapshot?: boolean } = {},
  ): void {
    if (!cacheLiveWritable()) return;
    if (history.session.kind === "work") return;
    if (history.session.archivedAt != null) return;
    const isOlder = options.mode === "older" || history.coverage === "older";
    const isAuthoritativeSnapshot = !isOlder && options.authoritativeSnapshot === true;
    const seq = historySnapshotSeq(history);
    // Only a latest/full read updates the session's covered watermark; an
    // older (`before`) page only verifies its own historical interval and must
    // never claim coverage up to the server's current global high watermark.
    // An authoritative latest snapshot known not to lag live state may also
    // lower the watermark when rebasing after a server rollback.
    if (!isOlder) {
      if (isAuthoritativeSnapshot && Number.isFinite(seq) && seq >= 0) {
        coveredSeqBySession.set(history.session.id, Math.floor(seq));
      } else {
        rememberCoveredSeq(history.session.id, seq);
      }
    }
    const windowed = isWindowedHistory(history);
    if (isOlder && !windowed) return;
    void writeCachedHistory({
      botId,
      sessionId: history.session.id,
      title: history.session.title,
      lastOpenedAt: history.session.lastOpenedAt,
      snapshotSeq: seq,
      coveredSeq: isOlder ? (coveredSeqBySession.get(history.session.id) ?? 0) : seq,
      ...(isAuthoritativeSnapshot ? { authoritativeSnapshot: true } : {}),
      ...(windowed
        ? {
            window: {
              oldestCursor: history.oldestCursor ?? null,
              newestCursor: history.newestCursor ?? null,
              hasOlder: history.hasOlder === true,
              coverage: isOlder ? "older" : "latest",
            },
          }
        : {}),
      messages: history.messages.map(projectCachedMessage),
      archivedAt: history.session.archivedAt ?? null,
    });
  }

  function handleCacheControl(message: CacheControlMessage): void {
    if (destroyed) return;
    hydrationGeneration += 1;
    suspendLocalCache(message.reason || message.type);
    cancelCacheWrites();
    if (
      (message.type === "cleared" || message.type === "suspended") &&
      message.includeDrafts === true
    ) {
      if (isValidDraftsEpoch(message.draftsEpoch)) {
        const clearEpoch = message.draftsEpoch;
        if (clearEpoch > draftsEpoch) {
          draftsEpoch = clearEpoch;
          clearAllDraftsInMemory();
        }
        // Independently of the in-memory decision, ensure an empty tombstone
        // exists at this generation when storage is absent or older, while
        // preserving same-or-newer-generation drafts. The marker never drops
        // below a clear this tab already observed, so a late older frame
        // cannot lower storage and let an intermediate stale tab win later.
        const markerEpoch = Math.max(clearEpoch, draftsEpoch);
        const stored = readDraftsSnapshot(storage);
        if (!stored || stored.epoch < markerEpoch) {
          writeDraftsSnapshot(storage, { epoch: markerEpoch, drafts: {} });
        }
      } else if (draftsEpoch === 0 && !hasStoredDraftGenerations(storage)) {
        // Legacy peer frame without a valid draftsEpoch: only clear legacy
        // plain-map storage (never delete versioned generation keys or newer
        // in-memory generations).
        clearLegacyDraftsStorage(storage);
        clearAllDraftsInMemory();
      }
    }
    if (message.type === "scope-changed" && message.reason !== "miss") {
      // treated like suspension below
    }
    if (
      state.cacheView === "hydrating" ||
      state.cacheView === "preview" ||
      state.cacheView === "offline"
    ) {
      coveredSeqBySession.clear();
      state = {
        ...state,
        bots: [],
        sessions: [],
        archivedSessions: [],
        activeBotId: "",
        openSessionByBot: {},
        cacheView: "none",
        hydratedScope: null,
        cacheSuspended: true,
      };
      emitChange();
      return;
    }
    if (state.cacheSuspended !== true) {
      state = { ...state, cacheSuspended: true };
      emitChange();
    }
  }

  function purgeStoreCache(reason: string): void {
    hydrationGeneration += 1;
    cancelCacheWrites();
    cacheDirtySessions.clear();
    void purgeLocalCache(reason);
  }

  const onServiceWorkerMessage = (event: MessageEvent): void => {
    const target = parsePushTargetMessage(event.data);
    if (target) applyPushTarget(target);
  };
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);
  }

  const listeners = new Set<() => void>();
  const cursorByBot = new Map<string, number>();
  // History and stream events started before archive may still arrive after it.
  const closedChats = new Set<string>();
  const pendingArchives = new Set<string>();
  // Do not replace a successful mutation with an older Settings response.
  let archiveRevision = 0;

  const includedSeqBySession = new Map<string, number>();
  // Last live event applied per chat, so a history snapshot taken before a
  // race is not applied over newer stream state.
  const lastEventSeqBySession = new Map<string, number>();
  // Origin live-event seq for each message inserted/updated by WS events.
  // Cleared on reset generation bump so pre-reset rolled-back messages are
  // never preserved when a post-reset event races an authoritative load; a
  // latest history page only keeps local messages strictly confirmed after
  // its snapshotSeq.
  const liveMessageSeqBySession = new Map<string, Map<string, number>>();
  function recordLiveMessageSeq(sessionId: string, messageId: string, seq: number): void {
    if (!messageId || !Number.isFinite(seq) || seq <= 0) return;
    let byMessage = liveMessageSeqBySession.get(sessionId);
    if (!byMessage) {
      byMessage = new Map();
      liveMessageSeqBySession.set(sessionId, byMessage);
    }
    byMessage.set(messageId, Math.max(byMessage.get(messageId) ?? 0, Math.floor(seq)));
  }
  function maxLiveMessageSeq(sessionId: string): number {
    const byMessage = liveMessageSeqBySession.get(sessionId);
    if (!byMessage || byMessage.size === 0) return 0;
    let max = 0;
    for (const seq of byMessage.values()) {
      if (seq > max) max = seq;
    }
    return max;
  }
  const earlyEventsByBot = new Map<string, ApiEvent[]>();
  // Lightweight watchdog replaces the old 10 s full-history poll.
  const RUN_WATCHDOG_DEFAULT_MS = 30_000;
  const runWatchdogIntervalMs = Math.max(1, options.runWatchdogIntervalMs ?? RUN_WATCHDOG_DEFAULT_MS);
  let runWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let runWatchdogInFlight = false;
  const watchdogWorksVersionByBot = new Map<string, string>();
  // v2 reset bookkeeping: generation dedupes repeated caught_up frames and
  // rejects late responses from an older reset generation.
  const resetGenerationByBot = new Map<string, number>();
  const resetRefreshInFlightByBot = new Map<string, number>();
  const lastResetFrameByBot = new Map<string, { key: string; at: number }>();
  // Sessions whose canonical state predates a server reset. They keep showing
  // what they have, but opening them (or being active now) triggers history.
  const staleAfterReset = new Set<string>();
  // Sequence concurrent history reads per session; only the newest response
  // may apply.
  const historyRequestIdBySession = new Map<string, number>();
  // Tracks the currently active older-page (`before`) request per session so
  // superseding `loadHistory` / reset / failure paths always converge
  // `loadingOlder` back to false without stomping on a newer older-page read.
  let olderHistoryRequestSeq = 0;
  const activeOlderHistoryBySession = new Map<string, number>();
  // Bumped by every refresh() commit: history reads started before it belong
  // to the state it replaced and are dropped when they resolve late.
  let historyRefreshEpoch = 0;
  // Monotonically increasing sequence for refresh(): only the latest refresh
  // may commit state, touch streams, write the cache, or surface errors.
  let refreshRequestSeq = 0;
  const RESET_DUPLICATE_WINDOW_MS = 2_000;
  const finishedRunIds = new Set<string>();
  // Local cache bookkeeping: only canonical confirmed state is ever projected.
  let authoritativeGeneration = 0;
  let hydrationGeneration = 0;
  let cacheScopeKey: string | null = null;
  let cacheWriteTimer: ReturnType<typeof setTimeout> | null = null;
  let cacheControlUnsubscribe: (() => void) | null = null;
  const cacheDirtySessions = new Map<string, { botId: string; immediate: boolean }>();
  const coveredSeqBySession = new Map<string, number>();
  // Newest activity snapshot timestamp applied per bot, sent back as
  // `updatedSince` so incremental reads also return calls that finished since.
  const agentActivitySinceByBot = new Map<string, number>();
  // One in-flight send per session, keyed by session id. The entry keeps the
  // optimistic message visible across a history refresh and rejects a second
  // submit while the first round trip is still open.
  const pendingSends = new Map<string, PendingSend>();
  const pendingFiles = new Map<string, File>();
  const pendingQueues = new Map<string, Map<string, ApiQueuedMessage>>();
  // Per-bot request sequence for the Computer setting, so a late success or
  // failure from an older choice cannot overwrite a newer one.
  const computerChoiceSeqByBot = new Map<string, number>();
  let streamCloser: (() => void) | null = null;
  let streamStatus: "connecting" | "open" | "closed" = "closed";
  let streamActive = false;
  let hadOpenStream = false;
  let destroyed = false;
  let pendingPushTarget: PushTarget | null = null;
  let pushTargetResolving = false;
  const MACHINE_RELOAD_COALESCE_MS = 25;
  let machineRequestCounter = 0;
  let latestAppliedMachineRequest = 0;
  let machineReloadTimer: ReturnType<typeof setTimeout> | null = null;
  let machineReloadQueued = false;
  let machineReloadInFlight = false;

  function hasActiveState(session: Session): boolean {
    return (
      session.run !== null ||
      session.streamRunId !== undefined ||
      session.streamText !== undefined ||
      session.streamSpec !== undefined ||
      (session.liveImages?.length ?? 0) > 0
    );
  }

  function hasTrackedActiveState(): boolean {
    return state.sessions.some(hasActiveState);
  }

  function sessionNeedsFreshHistory(session: Session): boolean {
    return session.loaded === false || staleAfterReset.has(session.id);
  }

  function isPageVisible(): boolean {
    return typeof document === "undefined" || document.visibilityState !== "hidden";
  }

  function runWatchdogEnabled(): boolean {
    return (
      !destroyed &&
      streamActive &&
      streamStatus === "open" &&
      state.auth === "ready" &&
      hasTrackedActiveState() &&
      isPageVisible() &&
      typeof transport.getRunStates === "function"
    );
  }

  function clearRunWatchdog(): void {
    if (runWatchdogTimer !== null) {
      clearTimeout(runWatchdogTimer);
      runWatchdogTimer = null;
    }
  }

  function emitChange(): void {
    for (const listener of listeners) listener();
    syncRunWatchdog();
  }

  function syncRunWatchdog(delayMs = runWatchdogIntervalMs): void {
    if (!runWatchdogEnabled()) {
      clearRunWatchdog();
      return;
    }
    if (runWatchdogTimer !== null || runWatchdogInFlight) return;
    runWatchdogTimer = setTimeout(() => {
      runWatchdogTimer = null;
      void runWatchdogCheck();
    }, delayMs);
  }

  /**
   * Fallback for a lost terminal event while the socket stayed open. One
   * aggregated read-only RPC reports active run ids and Works fingerprints;
   * only a mismatch pulls the affected session's history or the bot's Works.
   * Runs only while visible, live and ready, and stops as soon as nothing is
   * shown as running or the page is hidden.
   */
  async function runWatchdogCheck(): Promise<void> {
    if (runWatchdogInFlight || !runWatchdogEnabled()) return;
    runWatchdogInFlight = true;
    try {
      const snapshot = (await transport.getRunStates!()) as ApiRunStatesSnapshot;
      if (!runWatchdogEnabled()) return;
      const affectedBotIds = new Set(
        state.sessions.filter(hasActiveState).map((session) => session.botId),
      );
      const mismatches: Array<{ botId: string; sessionId: string }> = [];
      for (const botState of snapshot.bots ?? []) {
        const botId = botState.botId;
        if (!affectedBotIds.has(botId)) continue;
        const activeBySession = new Map<string, string>();
        for (const run of botState.activeRuns ?? []) activeBySession.set(run.sessionId, run.runId);
        for (const session of state.sessions) {
          if (session.botId !== botId || !hasActiveState(session)) continue;
          const displayedRunId = session.run?.id ?? session.streamRunId ?? null;
          const serverRunId = activeBySession.get(session.id) ?? null;
          if (displayedRunId !== serverRunId) {
            mismatches.push({ botId, sessionId: session.id });
          }
        }
        if (typeof botState.worksVersion === "string") {
          const previous = watchdogWorksVersionByBot.get(botId);
          if (previous === undefined) {
            watchdogWorksVersionByBot.set(botId, botState.worksVersion);
          } else if (previous !== botState.worksVersion) {
            watchdogWorksVersionByBot.set(botId, botState.worksVersion);
            void deck.loadWorks(botId);
          }
        }
      }
      for (const { botId, sessionId } of mismatches) {
        if (!runWatchdogEnabled()) return;
        const current = state.sessions.find(
          (session) => session.id === sessionId && session.botId === botId,
        );
        if (!current || !hasActiveState(current)) continue;
        void loadHistory(botId, sessionId, { reason: "watchdog" });
      }
    } catch (error) {
      if (!destroyed) handleAuthError(error);
    } finally {
      runWatchdogInFlight = false;
      if (!destroyed) syncRunWatchdog();
    }
  }

  function onRunWatchdogVisibility(): void {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      clearRunWatchdog();
      return;
    }
    // Refresh any active sessions kept stale by a reset while the page was hidden.
    if (!destroyed && state.auth === "ready" && !cacheReadOnlyView()) {
      for (const session of state.sessions) {
        if (
          !closedChats.has(session.id) &&
          staleAfterReset.has(session.id) &&
          hasActiveState(session)
        ) {
          void loadHistory(session.botId, session.id, { reason: "reset" });
        }
      }
    }
    // Back in the foreground with something still shown as running: at most
    // one immediate confirmation, then return to the normal interval.
    if (runWatchdogEnabled()) {
      clearRunWatchdog();
      syncRunWatchdog(0);
    }
  }

  function setState(updater: (draft: AppState) => void): void {
    const draft = structuredClone(state);
    updater(draft);
    state = draft;
    emitChange();
  }

  function updateReconnecting(): void {
    const reconnecting = hadOpenStream && streamStatus !== "open";
    if (state.reconnecting !== reconnecting) {
      state = { ...state, reconnecting };
      emitChange();
    }
  }

  function closeStreams(): void {
    clearRunWatchdog();
    const close = streamCloser;
    streamCloser = null;
    streamActive = false;
    streamStatus = "closed";
    hadOpenStream = false;
    earlyEventsByBot.clear();
    if (state.reconnecting) {
      state = { ...state, reconnecting: false };
      emitChange();
    }
    if (close) close();
  }

  /** Coalesce machine change signals (and stream opens) into one reload. */
  function scheduleMachinesReload(): void {
    if (destroyed) return;
    machineReloadQueued = true;
    if (machineReloadTimer !== null || machineReloadInFlight) return;
    machineReloadTimer = setTimeout(() => {
      machineReloadTimer = null;
      void runQueuedMachinesReload();
    }, MACHINE_RELOAD_COALESCE_MS);
  }

  async function runQueuedMachinesReload(): Promise<void> {
    if (destroyed || !machineReloadQueued || machineReloadInFlight) return;
    machineReloadQueued = false;
    machineReloadInFlight = true;
    try {
      await loadMachines();
    } finally {
      machineReloadInFlight = false;
      if (!destroyed && machineReloadQueued && machineReloadTimer === null) {
        machineReloadTimer = setTimeout(() => {
          machineReloadTimer = null;
          void runQueuedMachinesReload();
        }, MACHINE_RELOAD_COALESCE_MS);
      }
    }
  }

  /** What the last failed send said, so the next send can take it away. */
  let sendProblem: string | null = null;

  function updateToast(text: string | null, isNote = false): void {
    setState((draft) => {
      draft.toast = text;
      draft.toastIsNote = isNote;
    });
  }

  /** Nothing that can approve outlives the sign-in it belongs to. */
  function forgetPasskeyState(): void {
    clearApprovalKey();
    pendingPasskeyConfirm = null;
    passkeyStepClosed = false;
    setState((draft) => {
      draft.passkeyStep = null;
      draft.passkeyNotices = [];
      draft.approvalDevice = null;
    });
  }

  function handleAuthError(error: unknown): boolean {
    if (error instanceof LiveApiError && error.status === 401) {
      refreshRequestSeq += 1;
      purgeStoreCache("auth_401");
      closeStreams();
      closedChats.clear();
      staleAfterReset.clear();
      liveMessageSeqBySession.clear();
      resetRefreshInFlightByBot.clear();
      watchdogWorksVersionByBot.clear();
      coveredSeqBySession.clear();
      forgetPasskeyState();
      setState((draft) => {
        draft.auth = "signin";
        draft.cacheView = "none";
        draft.hydratedScope = null;
        draft.cacheSuspended = true;
        draft.bots = [];
        draft.sessions = [];
        draft.archivedSessions = [];
        delete draft.archiveRetention;
        draft.machines = [];
        draft.memories = [];
        draft.activeBotId = "";
        draft.openSessionByBot = {};
        draft.modalStack = [];
        delete draft.deckOpen;
        delete draft.deckDrafts;
        delete draft.decks;
        delete draft.inboxCounts;
        draft.routines = [];
        draft.cancelledTasks = [];
      });
      return true;
    }
    return false;
  }

  const deck = createLiveDeck({
    transport,
    getState: () => state,
    setState,
    now,
    handleAuthError,
    isDestroyed: () => destroyed,
    reloadMemories: (botId) => {
      if (botId === state.activeBotId) void loadMemories(botId);
    },
    addApprovals: (draft, approvals) => {
      for (const approval of approvals) {
        const session = ensureSession(draft, approval.botId, approval.sessionId);
        // An answer that arrived meanwhile is newer than this list.
        if (!session.approvals?.some(({ id }) => id === approval.id)) upsertApproval(session, approval);
      }
    },
  });

  function ensureSession(draft: AppState, botId: string, sessionId: string, title?: string): Session {
    let session = draft.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) {
      const isWorkThread = (draft.decks?.[botId]?.works ?? []).some(
        (work) => work.threadSessionId === sessionId,
      );
      session = {
        id: sessionId,
        botId,
        archivedAt: null,
        title: title ?? "New chat",
        ...(isWorkThread ? { kind: "work" as const } : {}),
        messages: [],
        draft: draftFor(sessionId),
        blocked: false,
        lastOpenedAt: now(),
        memoryReceipts: [],
        taskReceipts: [],
        loaded: false,
        run: null,
      };
      draft.sessions.push(session);
    } else if (title && session.title === "New chat") {
      // Events for a newly created routine chat arrive as session.message
      // before run.started carries the real title; fill the placeholder.
      session.title = title;
    }
    return session;
  }

  /**
   * Resolve a run action target. New callers pass the chat's session id;
   * legacy callers pass a bot id and get that bot's open or active chat.
   */
  function runSessionForTarget(draft: AppState, target?: string): Session | undefined {
    if (target) {
      const direct = draft.sessions.find((candidate) => candidate.id === target);
      if (direct) return direct;
    }
    const botId = target ?? draft.activeBotId;
    const bot = draft.bots.find((candidate) => candidate.id === botId);
    if (!bot) return undefined;
    const sessions = draft.sessions.filter((candidate) => candidate.botId === bot.id);
    const open = sessions.find(
      (candidate) => candidate.id === draft.openSessionByBot[bot.id],
    );
    if (open?.run) return open;
    const running = sessions.filter((candidate) => candidate.run);
    if (running.length > 0) {
      running.sort((a, b) => (b.run?.startedAt ?? 0) - (a.run?.startedAt ?? 0));
      return running[0];
    }
    return open;
  }

  /** Raw live activity events received since load, used to merge over a raced snapshot. */
  const agentActivityEvents = new Map<string, import("@tinybots/protocol").AgentActivityEvent[]>();

  function applyAgentActivitySnapshots(
    draft: AppState,
    botId: string,
    snapshots: readonly import("@tinybots/protocol").AgentActivitySnapshot[],
  ): void {
    for (const snapshot of snapshots) {
      // Never resurrect an archived/deleted chat from an activity snapshot.
      const target = draft.sessions.find(
        (candidate) => candidate.id === snapshot.sessionId && candidate.botId === botId,
      );
      if (!target || target.archivedAt != null) continue;
      // Merge idempotently over any existing call state and re-apply live
      // events that raced the snapshot and are newer than its last sequence.
      const merged = mergeAgentActivitySnapshot(
        target.agentActivities?.[snapshot.callId],
        snapshot,
        agentActivityEvents.get(snapshot.callId),
      );
      target.agentActivities = {
        ...(target.agentActivities ?? {}),
        [snapshot.callId]: merged,
      };
    }
  }

  function applyHistoryToDraft(
    draft: AppState,
    botId: string,
    history: ApiHistory,
    options: {
      initial?: boolean;
      preserveLiveState?: boolean;
      cachedSeed?: readonly Message[];
      discardExisting?: boolean;
      mode?: "latest" | "older";
    } = {},
  ): void {
    const isOlderPage = options.mode === "older" || history.coverage === "older";
    const historySeq = historySnapshotSeq(history);
    if (!isOlderPage) {
      // While the socket is live, live events drive the outgoing cursor; a
      // history for one session must not advance the bot cursor past an event
      // still in flight for another session. Initial/offline loads seed it so a
      // reconnect never starts from 0 for a chat already loaded.
      if (options.initial || !streamActive) {
        cursorByBot.set(botId, Math.max(cursorByBot.get(botId) ?? 0, historySeq));
      }
      includedSeqBySession.set(
        history.session.id,
        Math.max(includedSeqBySession.get(history.session.id) ?? 0, historySeq),
      );
    }
    const session = ensureSession(draft, botId, history.session.id, history.session.title);
    const existingStreamRunId = session.streamRunId;
    // A live event for this chat that landed while the history request was
    // in flight, or after the snapshot boundary was taken, is newer than the
    // snapshot: keep it instead of overwriting it. A snapshot older than an
    // already-applied live event can never replace that event's messages.
    const appliedLiveSeq = lastEventSeqBySession.get(history.session.id) ?? 0;
    const newerLiveEvent = options.preserveLiveState === true || historySeq < appliedLiveSeq;
    const liveSeqs = liveMessageSeqBySession.get(history.session.id);
    const keepLiveNewer = (message: Message): boolean => {
      const seq = liveSeqs?.get(message.id);
      return seq !== undefined && seq > historySeq;
    };
    session.title = history.session.title;
    if (history.session.kind) session.kind = history.session.kind;
    session.lastOpenedAt = history.session.lastOpenedAt;
    const historyMessages = history.messages.map(mapApiMessage);
    if (isWindowedHistory(history)) {
      // P1-3 windowed read: authoritative only for [oldestCursor, newestCursor].
      // Existing messages inside the window are replaced (a server-side delete
      // removes them); older local/cached copies survive flagged unverified;
      // on latest pages, only live messages genuinely confirmed with
      // seq > historySeq stay (rolled-back/deleted tail messages are dropped);
      // optimistic sends stay. `cachedSeed` restores cached older pages when
      // refresh() rebuilt the session from scratch.
      const existingMessages = options.discardExisting
        ? session.messages.filter((message) => message.delivery !== undefined)
        : session.messages.length > 0
          ? session.messages
          : options.cachedSeed && options.cachedSeed.length > 0
            ? options.cachedSeed.map((message) => ({ ...message }))
            : session.messages;
      // Optimistic local sends are not server rows: keep them out of the
      // key-based merge (a phone clock behind would sort them into the middle)
      // and append the still-unconfirmed ones after the merged list, in order.
      const optimistic = existingMessages.filter((message) => message.delivery !== undefined);
      const merged = mergeHistoryWindow<Message>({
        existing: existingMessages.filter((message) => message.delivery === undefined),
        incoming: historyMessages,
        oldestCursor: history.oldestCursor ?? null,
        newestCursor: history.newestCursor ?? null,
        hasOlder: history.hasOlder,
        ...(isOlderPage ? {} : { keepNewer: keepLiveNewer }),
      });
      const mergedIds = new Set(merged.map((message) => message.id));
      for (const message of optimistic) {
        if (!mergedIds.has(message.id)) merged.push(message);
      }
      session.messages = merged;
      session.hasOlder = history.hasOlder === true;
      if (isOlderPage) {
        if (history.oldestCursor) session.oldestCursor = history.oldestCursor;
        if (!session.newestCursor) session.newestCursor = history.newestCursor ?? null;
      } else {
        session.oldestCursor = history.oldestCursor ?? null;
        session.newestCursor = history.newestCursor ?? null;
      }
      session.windowedHistory = true;
    } else {
      // Legacy full snapshot (older server or explicit full read): the whole
      // list is authoritative, exactly as before paging existed. Keep only
      // optimistic sends and live messages confirmed strictly after this
      // snapshot so rolled-back pre-reset messages are dropped.
      const known = new Set(historyMessages.map((message) => message.id));
      for (const message of session.messages) {
        if (
          ((!options.discardExisting && keepLiveNewer(message)) || message.delivery) &&
          !known.has(message.id)
        ) {
          historyMessages.push(message);
        }
      }
      session.messages = historyMessages;
      session.hasOlder = false;
      session.oldestCursor = null;
      session.newestCursor = null;
      session.windowedHistory = false;
    }
    session.loadingOlder = false;
    if (isOlderPage) {
      // An older (`before`) page only interval-merges historical messages. It
      // must not overwrite live run/queue/receipt state from a higher global
      // watermark whose newer WS events may still be in flight.
      session.loaded = true;
      const pending = pendingSends.get(session.id);
      if (pending) markSending(session, pending);
      session.sending = pending !== undefined;
      return;
    }
    if (liveSeqs) {
      for (const [messageId, originSeq] of liveSeqs) {
        if (originSeq <= historySeq) liveSeqs.delete(messageId);
      }
      if (liveSeqs.size === 0) liveMessageSeqBySession.delete(history.session.id);
    }
    session.blocked = false;
    delete session.blockedResult;
    delete session.fromCache;
    delete session.cacheTruncated;
    session.loaded = true;
    const pending = pendingSends.get(session.id);
    if (pending) markSending(session, pending);
    session.sending = pending !== undefined;
    const receipts = (history.memoryReceipts ?? []).map((receipt, index) =>
      memoryReceiptFromHistory(receipt, index, session),
    );
    session.memoryReceipts = receipts;
    // Merged: a change made after this history was read must not disappear.
    for (const receipt of history.soulReceipts ?? []) putSoulReceipt(session, receipt);
    for (const receipt of history.memoryBatches ?? []) putMemoryBatch(session, receipt);
    for (const use of history.memoryUses ?? []) putMemoryUse(session, use);
    session.approvals = (history.approvals ?? []).slice();
    session.secretRequests = (history.secretRequests ?? []).slice();
    if (!newerLiveEvent) {
      const serverQueued = (history.queuedMessages ?? []).slice();
      const inFlightQueued = pendingQueues.get(session.id);
      if (inFlightQueued && inFlightQueued.size > 0) {
        const seen = new Set(serverQueued.map((item) => item.id));
        for (const item of inFlightQueued.values()) {
          if (!seen.has(item.id) && !session.messages.some((message) => message.id === item.id)) {
            serverQueued.push(item);
          }
        }
      }
      session.queuedMessages = serverQueued;
      const activeRun = history.activeRun;
      if (activeRun && activeRun.sourceSessionId === session.id) {
        session.streamRunId = activeRun.id;
        session.run = mapApiRun(activeRun, session.run);
        if (activeRun.streamText !== undefined) {
          session.streamText = activeRun.streamText;
        } else if (existingStreamRunId !== activeRun.id) {
          delete session.streamText;
          delete session.liveImages;
        }
        if (activeRun.streamSpec !== undefined) {
          session.streamSpec = activeRun.streamSpec;
        } else if (existingStreamRunId !== activeRun.id) {
          delete session.streamSpec;
        }
      } else {
        delete session.streamText;
        delete session.streamSpec;
        delete session.streamRunId;
        delete session.liveImages;
        session.run = null;
      }
    }
    syncBotRun(draft, botId);
  }

  function upsertRoutine(draft: AppState, routine: ApiRoutine): void {
    putRoutine(draft, routine);
    draft.routinesAvailable = true;
  }

  async function loadRoutines(botId?: string, isCurrent?: () => boolean): Promise<void> {
    if (isCurrent && !isCurrent()) return;
    try {
      const { routines } = await transport.getRoutines(botId);
      if (isCurrent && !isCurrent()) return;
      setState((draft) => {
        draft.routinesAvailable = true;
        if (botId) {
          const kept = (draft.routines ?? []).filter((routine) => routine.botId !== botId);
          draft.routines = [...kept, ...routines];
        } else {
          draft.routines = routines;
        }
        for (const bot of draft.bots) {
          if (!botId || bot.id === botId) setDeckRead(draft, bot.id, "scheduled", true);
        }
      });
    } catch (error) {
      if (isCurrent && !isCurrent()) return;
      if (error instanceof LiveApiError && error.status === 404) {
        setState((draft) => {
          draft.routinesAvailable = false;
          draft.routines = [];
          for (const bot of draft.bots) setDeckRead(draft, bot.id, "scheduled", true);
        });
        return;
      }
      if (handleAuthError(error)) return;
      setState((draft) => {
        for (const bot of draft.bots) {
          if (!botId || bot.id === botId) setDeckRead(draft, bot.id, "scheduled", false);
        }
      });
    }
  }

  async function loadUsage(
    options: { silent?: boolean; isCurrent?: () => boolean } = {},
  ): Promise<void> {
    const isCurrent = options.isCurrent;
    if (isCurrent && !isCurrent()) return;
    try {
      const { usage } = await transport.getUsage(timeZone());
      if (isCurrent && !isCurrent()) return;
      const notices = usage.notices ?? [];
      setState((draft) => {
        draft.usage = usage;
        draft.usageAvailable = true;
        draft.usageNotices = notices;
      });
      if (usage.settings.timeZone !== timeZone()) {
        try {
          const saved = await transport.saveUsageSettings({ timeZone: timeZone() });
          if (isCurrent && !isCurrent()) return;
          setState((draft) => {
            draft.usage = saved.usage;
          });
        } catch {
          // A time-zone sync is best effort.
        }
      }
    } catch (error) {
      if (isCurrent && !isCurrent()) return;
      if (error instanceof LiveApiError && error.status === 404) {
        setState((draft) => {
          draft.usageAvailable = false;
        });
        return;
      }
      if (handleAuthError(error)) return;
      if (!options.silent) {
        // Usage is optional; never interrupt chat with a fetch error.
      }
    }
  }

  async function refreshBotSessions(botId: string): Promise<void> {
    try {
      const { sessions } = await transport.getSessions(botId);
      setState((draft) => {
        for (const apiSession of sessions) {
          if (closedChats.has(apiSession.id)) continue;
          const existing = draft.sessions.find(
            (candidate) => candidate.id === apiSession.id && candidate.botId === botId,
          );
          if (existing) {
            // Keep titles and recency in sync when a routine or another device
            // creates or renames a chat before this client fetched the list.
            existing.title = apiSession.title;
            existing.lastOpenedAt = apiSession.lastOpenedAt;
            continue;
          }
          draft.sessions.push({
            ...mapApiSession(apiSession, draftFor(apiSession.id)),
            loaded: false,
          });
        }
      });
      settlePendingPushTarget();
    } catch (error) {
      handleAuthError(error);
    }
  }

  function handleEvent(botId: string, event: ApiEvent): void {
    if (destroyed) return;
    if (!state.bots.some((bot) => bot.id === botId)) {
      const queued = earlyEventsByBot.get(botId) ?? [];
      if (queued.length < 1_000) queued.push(event);
      earlyEventsByBot.set(botId, queued);
      return;
    }
    if (event.type === "run.finished") finishedRunIds.add(event.runId);
    const cursor = cursorByBot.get(botId) ?? 0;
    // A chat's history can be newer than a Deck list, so this comes before the
    // check that skips events the open chat already contains.
    if (event.seq > cursor) {
      deck.onEvent(botId, event);
      // If start_work finished on an open stream without a matching work.changed,
      // read Works immediately so the card appears while the reply is streaming.
      if (
        event.type === "run.tool" &&
        event.toolName === "start_work" &&
        event.status === "finished"
      ) {
        void deck.loadWorks(botId);
      }
    }
    const eventSessionId = "sessionId" in event ? event.sessionId : undefined;
    if (eventSessionId && streamActive) {
      const included = includedSeqBySession.get(eventSessionId) ?? 0;
      if (event.seq <= included) {
        cursorByBot.set(botId, Math.max(cursor, event.seq));
        return;
      }
    }
    if (event.seq <= cursor) return;
    cursorByBot.set(botId, event.seq);
    // Late run events must not recreate a closed chat via ensureSession.
    if (eventSessionId && closedChats.has(eventSessionId)) return;
    if (eventSessionId) {
      lastEventSeqBySession.set(
        eventSessionId,
        Math.max(lastEventSeqBySession.get(eventSessionId) ?? 0, event.seq),
      );
    }

    if (event.type === "connection.status") {
      setState((draft) => {
        const mapped = mapConnection(event.connection);
        draft.cloud = { ...draft.cloud, [mapped.id]: mapped };
      });
      return;
    }

    if (event.type === "memory.changed") {
      setState((draft) => {
        // Memory route receipts use an empty sessionId for user actions. Show
        // those as standalone receipts in the bot's open (or first) chat.
        const existingReceipts = draft.sessions.filter((candidate) =>
          candidate.memoryReceipts.some((receipt) => receipt.memoryId === event.memory.id),
        );
        if (
          (event.action === "forgotten" || event.action === "restored") &&
          existingReceipts.length > 0
        ) {
          for (const candidate of existingReceipts) {
            for (const receipt of candidate.memoryReceipts) {
              if (receipt.memoryId === event.memory.id) {
                receipt.action = event.action;
                receipt.memoryText = event.memory.text;
              }
            }
          }
        } else {
          const openId = draft.openSessionByBot[botId];
          const targetSessionId =
            event.sessionId ||
            (openId && draft.sessions.some((candidate) => candidate.id === openId)
              ? openId
              : undefined) ||
            draft.sessions.find((candidate) => candidate.botId === botId)?.id;
          if (targetSessionId) {
            const session = ensureSession(draft, botId, targetSessionId);
            session.memoryReceipts.push(memoryReceiptFromEvent(event, session));
          }
        }
        const mapped = mapApiMemory(event.memory);
        const memory: MemoryItem = { ...mapped, deleted: event.action === "forgotten" };
        const index = draft.memories.findIndex((candidate) => candidate.id === event.memory.id);
        if (event.action === "forgotten") {
          memory.deleted = true;
          if (index === -1) draft.memories.push(memory);
          else draft.memories[index] = { ...draft.memories[index]!, text: event.memory.text, deleted: true };
        } else if (event.action === "restored") {
          memory.deleted = false;
          if (index === -1) draft.memories.push(memory);
          else draft.memories[index] = { ...draft.memories[index]!, ...memory, deleted: false };
        } else {
          if (event.replaced) {
            const replacedIndex = draft.memories.findIndex((candidate) => candidate.id === event.replaced!.id);
            if (replacedIndex !== -1) {
              draft.memories[replacedIndex] = {
                ...draft.memories[replacedIndex]!,
                deleted: true,
              };
            }
          }
          if (index === -1) draft.memories.push(memory);
          else draft.memories[index] = { ...draft.memories[index]!, ...memory };
        }
      });
      return;
    }

    if (event.type === "routine.changed") {
      setState((draft) => {
        draft.routinesAvailable = true;
        if (event.action === "deleted") {
          draft.routines = (draft.routines ?? []).filter(
            (routine) => routine.id !== event.routineId,
          );
          draft.cancelledTasks = (draft.cancelledTasks ?? []).filter(
            (routine) => routine.id !== event.routineId,
          );
        } else if (event.routine) {
          upsertRoutine(draft, event.routine);
        }
      });
      return;
    }

    if (event.type === "routine.fired") {
      setState((draft) => {
        const routine = (draft.routines ?? []).find((item) => item.id === event.routineId);
        if (!routine) return;
        if (event.sessionId) routine.sessionId = event.sessionId;
        if (event.status !== "started") {
          routine.lastOutcome = event.status;
          routine.lastReason = event.reason ?? null;
          routine.lastRunAt = event.scheduledFor;
        }
      });
      void loadRoutines(botId);
      if (event.sessionId) void refreshBotSessions(botId);
      return;
    }

    setState((draft) => {
      switch (event.type) {
        case "session.message": {
          const session = ensureSession(draft, botId, event.sessionId);
          const message = mapApiMessage(event.message);
          recordLiveMessageSeq(event.sessionId, message.id, event.seq);
          const stored = upsertMessage(session, message);
          if (message.role === "user" && pendingSends.get(session.id)?.clientId === message.id) {
            stored.delivery = "sending";
          }
          if (message.role === "user" && session.queuedMessages?.some((item) => item.id === message.id)) {
            session.queuedMessages = session.queuedMessages.filter((item) => item.id !== message.id);
          }
          if (message.role === "assistant") {
            if (message.runId) {
              // The saved reply is the run's final output. Even when
              // run.finished is dropped or delayed, the chat must stop
              // waiting and drop its streaming previews for this run.
              finishedRunIds.add(message.runId);
              clearRunStreaming(session, message.runId);
              if (session.run?.id === message.runId) {
                session.run = null;
                syncBotRun(draft, botId);
              }
            }
            if (message.images?.length) {
              const shown = new Set(message.images.map((image) => image.id));
              session.liveImages = session.liveImages?.filter((image) => !shown.has(image.id));
              if (session.liveImages?.length === 0) delete session.liveImages;
            }
          }
          break;
        }
        case "session.queue": {
          const session = ensureSession(draft, botId, event.sessionId);
          const next = event.queuedMessages.slice();
          const inFlightQueued = pendingQueues.get(event.sessionId);
          if (inFlightQueued && inFlightQueued.size > 0) {
            const seen = new Set(next.map((item) => item.id));
            for (const item of inFlightQueued.values()) {
              if (!seen.has(item.id)) next.push(item);
            }
          }
          session.queuedMessages = next;
          break;
        }
        case "run.started": {
          const session = ensureSession(draft, botId, event.sessionId, event.run.sessionTitle);
          if (finishedRunIds.has(event.run.id)) break;
          if (session.streamRunId && session.streamRunId !== event.run.id) {
            delete session.streamText;
            delete session.streamSpec;
            delete session.liveImages;
          }
          session.streamRunId = event.run.id;
          session.run = mapApiRun(event.run, session.run);
          syncBotRun(draft, botId);
          break;
        }
        case "run.delta": {
          if (finishedRunIds.has(event.runId)) break;
          const session = ensureSession(draft, botId, event.sessionId);
          if (session.streamRunId && session.streamRunId !== event.runId) {
            delete session.streamText;
            delete session.streamSpec;
            delete session.liveImages;
          }
          session.streamRunId = event.runId;
          session.streamText = event.replace
            ? event.text
            : `${session.streamText ?? ""}${event.text}`;
          if (session.streamText === "") delete session.streamText;
          if (session.run?.id === event.runId) {
            session.run = {
              ...session.run,
              status: session.run.paused ? "paused" : "running",
            };
            syncBotRun(draft, botId);
          }
          break;
        }
        case "run.spec": {
          if (finishedRunIds.has(event.runId)) break;
          const session = ensureSession(draft, botId, event.sessionId);
          if (session.streamRunId && session.streamRunId !== event.runId) {
            delete session.streamText;
            delete session.streamSpec;
            delete session.liveImages;
          }
          session.streamRunId = event.runId;
          if (event.replace && !event.text && !event.done) {
            delete session.streamSpec;
            break;
          }
          session.streamSpec = {
            text: event.replace ? event.text : `${session.streamSpec?.text ?? ""}${event.text}`,
            done: event.done === true,
          };
          break;
        }
        case "run.memory": {
          putMemoryUse(ensureSession(draft, botId, event.sessionId), event);
          break;
        }
        case "run.image": {
          if (finishedRunIds.has(event.runId)) break;
          const session = ensureSession(draft, botId, event.sessionId);
          if (session.streamRunId && session.streamRunId !== event.runId) {
            delete session.streamText;
            delete session.streamSpec;
            delete session.liveImages;
          }
          session.streamRunId = event.runId;
          const live = session.liveImages ?? [];
          if (!live.some((image) => image.id === event.image.id)) {
            session.liveImages = [...live, { ...event.image, runId: event.runId }];
          }
          break;
        }
        case "agent.activity": {
          const session = ensureSession(draft, botId, event.sessionId);
          const previous =
            session.agentActivities?.[event.callId] ??
            newAgentActivity(event.callId, event.machineId);
          const entry = { seq: event.activitySeq, ts: event.ts, event: event.event };
          const log = agentActivityEvents.get(event.callId) ?? [];
          if (!log.some((item) => item.seq === entry.seq)) {
            log.push(entry);
            if (log.length > 4096) log.shift();
            agentActivityEvents.set(event.callId, log);
          }
          const next = applyAgentActivityEvent(previous, entry, event.machineId);
          session.agentActivities = {
            ...(session.agentActivities ?? {}),
            [event.callId]: next,
          };
          break;
        }
        case "run.tool": {
          const session = ensureSession(draft, botId, event.sessionId);
          if (session.run?.id === event.runId) {
            const base = event.machineName
              ? `${event.toolName} · ${event.machineName}`
              : event.toolName;
            const label = event.status === "started" ? base : `${base} (${event.status})`;
            const nextActive =
              event.machineId && event.status === "started"
                ? {
                    activeMachineId: event.machineId,
                    activeMachineName:
                      event.machineName ??
                      draft.machines.find((candidate) => candidate.id === event.machineId)?.name,
                  }
                : null;
            session.run = {
              ...session.run,
              currentTool: label,
              toolLabel: label,
              ...(event.toolUse !== undefined ? { toolUse: event.toolUse } : {}),
              ...(nextActive ?? {}),
            };
            syncBotRun(draft, botId);
          }
          break;
        }
        case "run.paused": {
          const session = ensureSession(draft, botId, event.sessionId);
          if (session.run?.id === event.runId) {
            session.run = {
              ...session.run,
              ...pauseClock(session.run, event.at),
              paused: true,
              status: "paused",
              title: "Paused",
            };
            syncBotRun(draft, botId);
          }
          break;
        }
        case "run.resumed": {
          const session = ensureSession(draft, botId, event.sessionId);
          if (session.run?.id === event.runId) {
            session.run = {
              ...session.run,
              ...resumeClock(session.run, event.at),
              paused: false,
              status: "running",
              title: "Working",
            };
            syncBotRun(draft, botId);
          }
          break;
        }
        case "run.retrying": {
          const session = ensureSession(draft, botId, event.sessionId);
          if (session.run?.id === event.runId) {
            session.run = {
              ...session.run,
              retrying: event.retrying,
              title: event.retrying ? "Retrying…" : session.run.paused ? "Paused" : "Working",
            };
            syncBotRun(draft, botId);
          }
          break;
        }
        case "run.finished": {
          finishedRunIds.add(event.runId);
          const session = ensureSession(draft, botId, event.sessionId);
          if (event.message) {
            recordLiveMessageSeq(event.sessionId, event.message.id, event.seq);
            upsertMessage(session, mapApiMessage(event.message));
          }
          if (event.toolUse) {
            const assistant = session.messages.find(
              (candidate) => candidate.role === "assistant" && candidate.runId === event.runId,
            );
            if (assistant && !assistant.toolUse) assistant.toolUse = event.toolUse;
          }
          clearRunStreaming(session, event.runId);
          if (event.outcome || event.status !== "done") {
            const text =
              event.text ??
              (event.status === "stopped"
                ? "Stopped before an answer."
                : "The model could not complete the reply.");
            const targets = session.messages.filter(
              (candidate): candidate is Message =>
                candidate.role === "user" && candidate.runId === event.runId,
            );
            if (targets.length === 0) {
              const fallback = [...session.messages]
                .reverse()
                .find((candidate) => candidate.role === "user");
              if (fallback) targets.push(fallback);
            }
            const effectiveTargets = isToolCallLimitNotice(event.outcome)
              ? targets.slice(-1)
              : targets;
            for (const target of effectiveTargets) {
              if (event.outcome) target.outcome = event.outcome;
              // An older Worker sends `stopped` without an outcome: it stays a
              // retryable unexpected stop, never a user interrupt.
              else if (event.status !== "done") target.outcome = { status: event.status, text };
            }
          }
          if (session.run?.id === event.runId) session.run = null;
          syncBotRun(draft, botId);
          break;
        }
        case "run.blocked": {
          const session = ensureSession(draft, botId, event.sessionId);
          session.blocked = true;
          session.blockedResult = event.blocked;
          if (event.blocked.reason === "bot_busy" && event.blocked.activeRun) {
            session.run = mapApiRun(event.blocked.activeRun, session.run);
            syncBotRun(draft, botId);
          }
          break;
        }
        case "approval.requested": {
          const session = ensureSession(draft, botId, event.sessionId);
          upsertApproval(session, event.approval);
          if (session.run?.id === event.runId) {
            session.run = {
              ...session.run,
              currentTool: `Approval: ${event.approval.connectorName} · ${event.approval.toolName}`,
            };
            syncBotRun(draft, botId);
          }
          break;
        }
        case "approval.resolved": {
          const session = ensureSession(draft, botId, event.sessionId);
          upsertApproval(session, event.approval);
          void closeApprovalNotification(event.approval.id);
          if (session.run?.id === event.runId) {
            session.run = {
              ...session.run,
              currentTool: `${event.approval.connectorName} · ${event.approval.toolName}`,
            };
            syncBotRun(draft, botId);
          }
          break;
        }
        case "secret.requested": {
          upsertSecretRequest(ensureSession(draft, botId, event.sessionId), event.request);
          break;
        }
        case "secret.resolved": {
          const session = ensureSession(draft, botId, event.sessionId);
          const { requestId, status, testedOk } = event.resolution;
          const known = session.secretRequests?.find((request) => request.id === requestId);
          if (known) {
            upsertSecretRequest(session, { ...known, status, testedOk, resolvedAt: event.at });
          }
          break;
        }
        default:
          break;
      }
    });
    if (event.type === "secret.resolved" && event.resolution.status === "saved") {
      void refreshSecretConsumers();
    }
    settlePendingPushTarget();
    if (event.type === "run.finished") void loadUsage({ silent: true });
    // Cache only canonical confirmed state. run.delta/run.spec/run.tool and
    // agent.activity never write; a persisted session.message or a final
    // message carried by run.finished does. Sessions marked staleAfterReset
    // must not write pre-reset in-memory messages until authoritative history lands.
    if (event.type === "session.message" && event.message) {
      if (!staleAfterReset.has(event.sessionId)) {
        rememberCoveredSeq(event.sessionId, event.seq);
        scheduleCacheWrite(botId, event.sessionId, false);
      }
    } else if (event.type === "run.finished") {
      if (!staleAfterReset.has(event.sessionId)) {
        rememberCoveredSeq(event.sessionId, event.seq);
        scheduleCacheWrite(botId, event.sessionId, true);
      }
    }
  }

  /**
   * v2 per-bot control frame. A normal frame just settles the catch-up
   * bookkeeping. A reset frame synchronously lowers/clears the client cursor
   * and every session boundary for that bot, invalidates in-flight history
   * reads for the bot, marks loaded/active chats stale, and fetches open chats
   * (plus visible active chats) once per reset generation.
   */
  function handleCaughtUp(frame: ApiAppStreamCaughtUp): void {
    if (destroyed) return;
    const botId = frame.botId;
    const hasLatest =
      typeof frame.latestSeq === "number" && Number.isFinite(frame.latestSeq) && frame.latestSeq >= 0;
    if (hasLatest) {
      cursorByBot.set(botId, Math.floor(frame.latestSeq!));
    } else {
      cursorByBot.delete(botId);
    }
    if (!frame.resetRequired) {
      // Normal completion: clear any pending/reset marker for this bot.
      return;
    }
    const key = `${hasLatest ? Math.floor(frame.latestSeq!) : "null"}:${frame.reason ?? "reset"}`;
    const nowMs = Date.now();
    const previous = lastResetFrameByBot.get(botId);
    if (
      previous &&
      previous.key === key &&
      (resetRefreshInFlightByBot.has(botId) || nowMs - previous.at < RESET_DUPLICATE_WINDOW_MS)
    ) {
      // Duplicate frame for the same reset generation: cursors were already
      // synchronized above; do not bump generation/requestIds or trigger
      // another full read.
      return;
    }
    earlyEventsByBot.delete(botId);
    const generation = (resetGenerationByBot.get(botId) ?? 0) + 1;
    resetGenerationByBot.set(botId, generation);
    lastResetFrameByBot.set(botId, { key, at: nowMs });
    const botSessions = state.sessions.filter((session) => session.botId === botId);
    let clearedLoadingOlder = false;
    for (const session of botSessions) {
      includedSeqBySession.delete(session.id);
      lastEventSeqBySession.delete(session.id);
      liveMessageSeqBySession.delete(session.id);
      coveredSeqBySession.delete(session.id);
      cacheDirtySessions.delete(session.id);
      activeOlderHistoryBySession.delete(session.id);
      if (session.loadingOlder === true) clearedLoadingOlder = true;
      // Invalidate every in-flight history read for this bot (open, watchdog,
      // older reset) so a late pre-reset snapshot can never raise
      // includedSeqBySession or overwrite post-reset state.
      historyRequestIdBySession.set(
        session.id,
        (historyRequestIdBySession.get(session.id) ?? 0) + 1,
      );
      if (session.loaded !== false || hasActiveState(session)) {
        staleAfterReset.add(session.id);
      }
    }
    if (clearedLoadingOlder) {
      setState((draft) => {
        for (const session of draft.sessions) {
          if (session.botId === botId && session.loadingOlder === true) {
            session.loadingOlder = false;
          }
        }
      });
    }
    // Invalidate the old cache generation before deleting this bot's histories;
    // newer snapshots are written with the next generation, never seq-compared
    // against the old one.
    void invalidateBotHistories(botId);
    const targets: string[] = [];
    const openIds = new Set(Object.values(state.openSessionByBot));
    const activeOpen = state.openSessionByBot[state.activeBotId];
    if (activeOpen) openIds.add(activeOpen);
    const pageVisible = isPageVisible();
    for (const session of botSessions) {
      if (closedChats.has(session.id)) continue;
      // Immediate refresh for:
      // 1) All open chats of this bot (including those still loading /
      //    loaded === false, so an invalidated open read is replaced).
      // 2) Non-open chats with tracked active runtime state while the page is
      //    visible; when hidden, skip immediate refresh and keep them stale
      //    until returning to visible or opened.
      const isOpen = openIds.has(session.id);
      const isVisibleActive = pageVisible && hasActiveState(session);
      if (!isOpen && !isVisibleActive) continue;
      targets.push(session.id);
    }
    resetRefreshInFlightByBot.set(botId, generation);
    if (targets.length === 0) {
      resetRefreshInFlightByBot.delete(botId);
      return;
    }
    void Promise.all(
      targets.map((sessionId) =>
        loadHistory(botId, sessionId, { resetGeneration: generation, reason: "reset" }),
      ),
    ).finally(() => {
      if (resetRefreshInFlightByBot.get(botId) === generation) {
        resetRefreshInFlightByBot.delete(botId);
      }
    });
  }

  function connectAppStream(): void {
    if (streamCloser || destroyed) return;
    streamActive = true;
    let openedOnce = false;
    let sawClosedBeforeOpen = false;
    const close = transport.connectStream(
      () => Object.fromEntries(cursorByBot),
      {
        onEvent: (botId, event) => handleEvent(botId, event),
        onAppEvent: (event) => handleAppEvent(event),
        onCaughtUp: (frame) => handleCaughtUp(frame),
        onStatus: (status) => {
          streamStatus = status;
          if (status === "closed" && !openedOnce) {
            sawClosedBeforeOpen = true;
          }
          if (status === "open") {
            hadOpenStream = true;
            if (openedOnce || sawClosedBeforeOpen) {
              reconcileAfterReconnect();
            } else {
              // Retry a boot Works read that already failed before the stream
              // finished opening, without queueing a duplicate on a normal boot.
              for (const bot of state.bots) {
                if (state.decks?.[bot.id]?.failed.works) {
                  void deck.loadWorks(bot.id, true);
                }
              }
            }
            openedOnce = true;
            sawClosedBeforeOpen = false;
            if (pendingPushTarget) void resolvePushTarget(pendingPushTarget);
          }
          updateReconnecting();
        },
      },
    );
    streamCloser = close;
  }

  /**
   * A v2 reconnect replays missed durable events by cursor; it no longer
   * reloads every open/running history. Works are refreshed, and the
   * lightweight watchdog will confirm anything that still looks active.
   * Resets are handled by caught_up.
   */
  function reconcileAfterReconnect(): void {
    if (destroyed) return;
    for (const bot of state.bots) void deck.loadWorks(bot.id);
    watchdogWorksVersionByBot.clear();
    syncRunWatchdog();
  }

  function flushEarlyEvents(botId: string): void {
    const queued = earlyEventsByBot.get(botId);
    if (!queued) return;
    earlyEventsByBot.delete(botId);
    for (const event of queued) handleEvent(botId, event);
  }

  function upsertBotFromEvent(apiBot: ApiBot): void {
    const existing = state.bots.find((candidate) => candidate.id === apiBot.id);
    if (existing) {
      setState((draft) => {
        const index = draft.bots.findIndex((candidate) => candidate.id === apiBot.id);
        if (index !== -1) {
          draft.bots[index] = mapApiBot(apiBot, draft.bots[index], index);
        }
      });
      return;
    }
    const stable =
      state.bots.length > 0 &&
      state.activeBotId !== "" &&
      state.sessions.some((session) => session.botId === state.activeBotId);
    if (stable) {
      const mapped = mapApiBot(apiBot, undefined, state.bots.length);
      setState((draft) => {
        if (draft.bots.some((candidate) => candidate.id === apiBot.id)) return;
        draft.bots = [...draft.bots, mapped];
      });
      flushEarlyEvents(apiBot.id);
      void refreshBotSessions(apiBot.id);
      return;
    }
    // Onboarding has no active chat yet, and the app view requires a bot with
    // at least one session. Wait for the creator's session instead of briefly
    // rendering a bot with no chat (the same client's REST createBot flow adds
    // both atomically).
    void (async () => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (destroyed || state.bots.some((bot) => bot.id === apiBot.id)) return;
        try {
          const { sessions } = await transport.getSessions(apiBot.id);
          if (destroyed || state.bots.some((bot) => bot.id === apiBot.id)) return;
          if (sessions.length > 0) {
            const mappedSessions = sessions.map((session) =>
              mapApiSession(session, draftFor(session.id)),
            );
            const first = mappedSessions[0]!;
            setState((draft) => {
              if (draft.bots.some((bot) => bot.id === apiBot.id)) return;
              const mapped = mapApiBot(apiBot, undefined, draft.bots.length);
              draft.bots = [...draft.bots, mapped];
              const known = new Set(draft.sessions.map((session) => session.id));
              for (const session of mappedSessions) {
                if (!known.has(session.id)) draft.sessions.push(session);
              }
              draft.activeBotId = apiBot.id;
              draft.openSessionByBot = {
                ...draft.openSessionByBot,
                [apiBot.id]: first.id,
              };
            });
            flushEarlyEvents(apiBot.id);
            void loadHistory(apiBot.id, first.id);
            void loadMemories(apiBot.id);
            return;
          }
        } catch {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    })();
  }

  function removeBot(botId: string): void {
    const wasActive = state.activeBotId === botId;
    cursorByBot.delete(botId);
    earlyEventsByBot.delete(botId);
    setState((draft) => {
      draft.bots = draft.bots.filter((candidate) => candidate.id !== botId);
      draft.sessions = draft.sessions.filter((session) => session.botId !== botId);
      draft.archivedSessions = draft.archivedSessions.filter((session) => session.botId !== botId);
      const open = { ...draft.openSessionByBot };
      delete open[botId];
      draft.openSessionByBot = open;
      delete draft.decks?.[botId];
      delete draft.inboxCounts?.[botId];
      if (draft.activeBotId === botId) {
        // The app view needs a bot with a chat.
        const next = draft.bots.find((bot) =>
          draft.sessions.some((session) => session.botId === bot.id),
        );
        draft.activeBotId = next?.id ?? draft.bots[0]?.id ?? "";
      }
      // Nothing on screen may still point at the deleted bot.
      draft.modalStack = draft.modalStack.flatMap((screen): Screen[] => {
        if (!("botId" in screen) || screen.botId !== botId) return [screen];
        return screen.name === "bots" && draft.bots.length > 0
          ? [{ name: "bots", view: "overview" }]
          : [];
      });
    });
    if (!wasActive || !state.activeBotId) return;
    const session = state.sessions.some((candidate) => candidate.botId === state.activeBotId)
      ? getTopSessionForBot(state, state.activeBotId)
      : undefined;
    if (session) {
      void openSessionData(session.botId, session.id, sessionNeedsFreshHistory(session));
    }
    void loadMemories(state.activeBotId);
  }

  function applyMachinesSnapshot(machines: ApiMachine[]): void {
    if (destroyed) return;
    const requestId = ++machineRequestCounter;
    if (requestId < latestAppliedMachineRequest) return;
    latestAppliedMachineRequest = requestId;
    const stamp = now();
    const active = machines.filter((machine) => machine.state !== "revoked");
    setState((draft) => {
      applyMachinesToDraft(draft, active, stamp);
    });
  }

  function applyAppState(event: Extract<ApiAppEvent, { type: "app.state" }>): void {
    if (destroyed) return;
    const nextBotIds = new Set(event.bots.map((bot) => bot.id));
    const hasLoadedSession = state.sessions.some((session) => nextBotIds.has(session.botId));
    if (event.bots.length > 0 && !hasLoadedSession) {
      // Another device created the first bot while this client was away: fetch
      // its sessions before switching from onboarding to the chat view.
      applyMachinesSnapshot(event.machines);
      void (async () => {
        const fetched = await Promise.all(
          event.bots.map(async (bot) => {
            try {
              return (await transport.getSessions(bot.id)).sessions;
            } catch {
              return [];
            }
          }),
        );
        if (destroyed) return;
        applyAppStateWithSessions(event, fetched);
      })();
      return;
    }
    const fetched = event.bots.map(() => [] as ApiSession[]);
    applyAppStateWithSessions(event, fetched);
    applyMachinesSnapshot(event.machines);
  }

  function applyAppStateWithSessions(
    event: Extract<ApiAppEvent, { type: "app.state" }>,
    fetchedSessions: ApiSession[][],
  ): void {
    const previousBotIds = new Set(state.bots.map((bot) => bot.id));
    const nextBots = event.bots.map((apiBot, index) =>
      mapApiBot(
        apiBot,
        state.bots.find((candidate) => candidate.id === apiBot.id),
        index,
      ),
    );
    const nextBotIds = new Set(nextBots.map((bot) => bot.id));
    for (const botId of [...cursorByBot.keys()]) {
      if (!nextBotIds.has(botId)) cursorByBot.delete(botId);
    }
    setState((draft) => {
      draft.bots = nextBots;
      const keptSessions = draft.sessions.filter((session) => nextBotIds.has(session.botId));
      const knownSessions = new Set(keptSessions.map((session) => session.id));
      for (let index = 0; index < event.bots.length; index += 1) {
        for (const apiSession of fetchedSessions[index] ?? []) {
          if (knownSessions.has(apiSession.id)) continue;
          knownSessions.add(apiSession.id);
          keptSessions.push(mapApiSession(apiSession, draftFor(apiSession.id)));
        }
      }
      draft.sessions = keptSessions;
      const open: Record<string, string> = {};
      for (const [botId, sessionId] of Object.entries(draft.openSessionByBot)) {
        if (nextBotIds.has(botId)) open[botId] = sessionId;
      }
      draft.openSessionByBot = open;
      let active = nextBotIds.has(draft.activeBotId) ? draft.activeBotId : "";
      if (!active || !keptSessions.some((session) => session.botId === active)) {
        active =
          nextBots.find((bot) => keptSessions.some((session) => session.botId === bot.id))?.id ??
          nextBots[0]?.id ??
          "";
      }
      draft.activeBotId = active;
      if (active && !open[active]) {
        const top = keptSessions
          .filter((session) => session.botId === active)
          .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0];
        if (top) draft.openSessionByBot = { ...open, [active]: top.id };
      }
    });
    const appliedSessions = state.sessions;
    for (let index = 0; index < event.bots.length; index += 1) {
      const bot = event.bots[index]!;
      flushEarlyEvents(bot.id);
      if (previousBotIds.has(bot.id)) continue;
      const firstSession = appliedSessions
        .filter((session) => session.botId === bot.id)
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0];
      if (firstSession) {
        void loadHistory(bot.id, firstSession.id);
      } else {
        void refreshBotSessions(bot.id);
      }
    }
    if (state.activeBotId && !previousBotIds.has(state.activeBotId)) {
      void loadMemories(state.activeBotId);
    }
  }
  function handleAppEvent(event: ApiAppEvent): void {
    if (destroyed) return;
    switch (event.type) {
      case "app.state":
        applyAppState(event);
        deck.onAppState(event.at, event.inboxCounts);
        // A reconnect may have missed a passkey change.
        void loadPasskeys();
        return;
      case "inbox.changed":
        deck.onInboxChanged(event.botId, event.pending);
        return;
      case "passkeys.changed":
        void loadPasskeys();
        if (devicesLoaded) void loadDevices();
        return;
      case "machine.status":
      case "machines.changed":
        scheduleMachinesReload();
        return;
      case "screen.lease":
        setState((draft) => {
          const machine = draft.machines.find((candidate) => candidate.id === event.machineId);
          if (machine) machine.screenLease = event.holder;
        });
        return;
      case "bot.created":
      case "bot.updated":
        upsertBotFromEvent(event.bot);
        return;
      case "bot.deleted":
        removeBot(event.botId);
        return;
    }
  }

  async function loadConnectionsIntoState(): Promise<{
    cloud: Record<CloudConnectionId, ModelConnection>;
    aiGateway: { available: boolean; notice?: string; defaultGatewayId?: string };
  }> {
    const result = await transport.getConnections();
    const cloud = defaultCloud();
    for (const connection of result.connections) {
      const mapped = mapConnection(connection);
      cloud[mapped.id] = mapped;
    }
    const capability = result.capabilities?.ai_gateway;
    // Older Workers omit capabilities; do not disable a working connection.
    const aiGateway =
      capability && typeof capability.available === "boolean"
        ? {
            available: capability.available,
            ...(capability.notice ? { notice: capability.notice } : {}),
            ...(capability.defaultGatewayId
              ? { defaultGatewayId: capability.defaultGatewayId }
              : {}),
          }
        : { available: true, defaultGatewayId: "default" };
    return { cloud, aiGateway };
  }

  /**
   * The bot's pending approvals, or null when the list could not be fetched.
   * Null is not the same as an empty list: on failure the caller keeps the
   * approvals it already knows instead of clearing every waiting mark.
   */
  async function fetchPendingApprovals(
    botIds: readonly string[],
  ): Promise<Map<string, ApiApproval[] | null>> {
    const results = await Promise.all(
      botIds.map(async (botId) => {
        try {
          const { approvals } = await transport.listApprovals(botId, "pending");
          return [botId, approvals] as const;
        } catch {
          // An older Worker without the approvals list must not stop boot; the
          // open chat still gets its approvals from history and live events.
          return [botId, null] as const;
        }
      }),
    );
    return new Map(results);
  }

  /** How an approval was settled elsewhere, or null when that can not be read. */
  async function recordedApproval(botId: string, approvalId: string): Promise<ApiApproval | null> {
    try {
      const { approvals } = await transport.listApprovals(botId);
      return approvals.find(({ id, status }) => id === approvalId && status !== "pending") ?? null;
    } catch (error) {
      handleAuthError(error);
      return null;
    }
  }

  function removePushParamsFromUrl(): void {
    if (typeof window === "undefined") return;
    try {
      const url = new URL(window.location.href);
      for (const key of ["bot", "session", "approval"]) url.searchParams.delete(key);
      window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // The app still lands on the approval for this visit.
    }
  }

  function knownPushTarget(target: PushTarget): Session | null {
    if (!state.bots.some((candidate) => candidate.id === target.botId)) return null;
    return (
      state.sessions.find(
        (candidate) =>
          candidate.id === target.sessionId && candidate.botId === target.botId,
      ) ?? null
    );
  }

  function openPushTarget(target: PushTarget, session: Session): void {
    pendingPushTarget = null;
    setState((draft) => {
      draft.activeBotId = target.botId;
      draft.openSessionByBot[target.botId] = target.sessionId;
      draft.deckOpen = false;
      draft.modalStack = [];
      draft.focusApprovalId = target.approvalId ?? null;
      const item = draft.sessions.find((candidate) => candidate.id === target.sessionId);
      if (item) item.lastOpenedAt = now();
    });
    void openSessionData(target.botId, target.sessionId, sessionNeedsFreshHistory(session));
    removePushParamsFromUrl();
  }

  /**
   * Fetches one bot's sessions for a notification target. "unavailable" means
   * the app is offline or signed out, so the target stays pending.
   */
  async function fetchPushTargetSessions(
    target: PushTarget,
  ): Promise<"found" | "missing" | "unavailable"> {
    try {
      const { sessions } = await transport.getSessions(target.botId);
      setState((draft) => {
        for (const apiSession of sessions) {
          if (closedChats.has(apiSession.id)) continue;
          const existing = draft.sessions.find(
            (candidate) =>
              candidate.id === apiSession.id && candidate.botId === target.botId,
          );
          if (existing) {
            existing.title = apiSession.title;
            existing.lastOpenedAt = apiSession.lastOpenedAt;
            continue;
          }
          draft.sessions.push({
            ...mapApiSession(apiSession, draftFor(apiSession.id)),
            loaded: false,
          });
        }
      });
      return sessions.some((session) => session.id === target.sessionId)
        ? "found"
        : "missing";
    } catch (error) {
      if (handleAuthError(error)) return "unavailable";
      return "unavailable";
    }
  }

  async function resolvePushTarget(target: PushTarget): Promise<void> {
    if (destroyed) return;
    const known = knownPushTarget(target);
    if (known) {
      openPushTarget(target, known);
      return;
    }
    pendingPushTarget = target;
    if (pushTargetResolving) return;
    pushTargetResolving = true;
    try {
      if (!state.bots.some((candidate) => candidate.id === target.botId)) {
        await refresh();
      }
      if (destroyed) return;
      const afterRefresh = knownPushTarget(target);
      if (afterRefresh) {
        openPushTarget(target, afterRefresh);
        return;
      }
      if (state.auth !== "ready") return;
      if (!state.bots.some((candidate) => candidate.id === target.botId)) {
        pendingPushTarget = null;
        removePushParamsFromUrl();
        updateToast("That chat is no longer available.");
        return;
      }
      const outcome = await fetchPushTargetSessions(target);
      if (destroyed) return;
      const afterFetch = knownPushTarget(target);
      if (afterFetch) {
        openPushTarget(target, afterFetch);
        return;
      }
      if (outcome === "missing") {
        pendingPushTarget = null;
        removePushParamsFromUrl();
        updateToast("That chat is no longer available.");
      }
      // "unavailable" keeps the target; online/reconnect/event handling retries.
    } finally {
      pushTargetResolving = false;
    }
  }

  /** Opens a notification target, fetching a bot or chat the window does not know. */
  function applyPushTarget(target: PushTarget): void {
    void resolvePushTarget(target);
  }

  function settlePendingPushTarget(): void {
    if (!pendingPushTarget) return;
    if (!knownPushTarget(pendingPushTarget)) return;
    void resolvePushTarget(pendingPushTarget);
  }

  function applyPendingPushNavigation(): void {
    if (typeof window === "undefined") return;
    const fromUrl = readPushTargetFromSearch(window.location.search);
    if (fromUrl) {
      applyPushTarget(fromUrl);
      return;
    }
    if (pendingPushTarget) applyPushTarget(pendingPushTarget);
  }

  async function loadPushConfig(): Promise<void> {
    try {
      const endpoint = await currentBrowserPushEndpoint();
      const config = await transport.getPushConfig(endpoint);
      setState((draft) => {
        draft.push = config;
      });
    } catch {
      setState((draft) => {
        draft.push = {
          available: false,
          publicKey: null,
          deviceSubscriptions: 0,
          deviceSubscribed: false,
          subscriptions: 0,
          runNotifications: true,
        };
      });
    }
  }

  async function enablePushNotifications(): Promise<string | null> {
    let config = state.push ?? null;
    if (!config) {
      try {
        config = await transport.getPushConfig();
        setState((draft) => {
          draft.push = config;
        });
      } catch {
        return "Could not reach notifications on this server.";
      }
    }
    if (!config.available || !config.publicKey) {
      return "Notifications are not configured on this server.";
    }
    const subscribed = await subscribeBrowserPush(config.publicKey);
    if ("error" in subscribed) return subscribed.error;
    try {
      const saved = await transport.savePushSubscription(subscribed.subscription);
      setState((draft) => {
        draft.push = saved;
      });
      return null;
    } catch (error) {
      await unsubscribeBrowserPush();
      if (handleAuthError(error)) return "Sign in again to turn on notifications.";
      return error instanceof Error ? error.message : "Could not turn on notifications.";
    }
  }

  async function disablePushNotifications(): Promise<string | null> {
    const endpoint = await currentBrowserPushEndpoint();
    try {
      const saved = await transport.deletePushSubscription(endpoint);
      await unsubscribeBrowserPush();
      setState((draft) => {
        draft.push = saved;
      });
      return null;
    } catch (error) {
      if (handleAuthError(error)) return "Sign in again to turn off notifications.";
      return error instanceof Error ? error.message : "Could not turn off notifications.";
    }
  }

  async function sendTestPushNotification(): Promise<string | null> {
    try {
      const result = await transport.sendTestPush();
      if (result.sent > 0) return null;
      if (result.failed > 0) {
        // A rejected key removes the subscription on the Hub; show Off.
        await loadPushConfig();
        return "The push service did not accept the test notification.";
      }
      return "Turn on notifications for this device first.";
    } catch (error) {
      if (handleAuthError(error)) return "Sign in again to send a test notification.";
      return error instanceof Error ? error.message : "Could not send a test notification.";
    }
  }

  async function saveBotLimits(
    botId: string,
    patch: {
      runTokenLimit?: number | null;
      runMoneyLimitUsd?: number | null;
    },
  ): Promise<string | null> {
    try {
      await transport.updateBot(botId, patch);
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (!bot) return;
        if (patch.runTokenLimit !== undefined) bot.runTokenLimit = patch.runTokenLimit;
        if (patch.runMoneyLimitUsd !== undefined) {
          bot.runMoneyLimitUsd = patch.runMoneyLimitUsd;
        }
      });
      return null;
    } catch (error) {
      if (handleAuthError(error)) return "Sign in again to save the limits.";
      return error instanceof Error ? error.message : "Could not save the limits.";
    }
  }

  async function saveRunNotifications(enabled: boolean): Promise<string | null> {
    try {
      const endpoint = await currentBrowserPushEndpoint();
      const config = await transport.setRunNotifications(enabled, endpoint);
      setState((draft) => {
        draft.push = config;
      });
      return null;
    } catch (error) {
      if (handleAuthError(error)) return "Sign in again to change notifications.";
      return error instanceof Error
        ? error.message
        : "Could not change notification settings.";
    }
  }

  function sendSessionPresence(botId: string, sessionId: string, viewing: boolean): void {
    if (destroyed) return;
    void transport.setSessionPresence(botId, sessionId, viewing).catch(() => undefined);
  }

  async function refresh(): Promise<void> {
    if (destroyed) return;
    const refreshId = ++refreshRequestSeq;
    const resetGenAtStart = new Map(resetGenerationByBot);
    const hasResetSinceStart = (): boolean => {
      if (resetGenerationByBot.size !== resetGenAtStart.size) return true;
      for (const [botId, gen] of resetGenerationByBot) {
        if ((resetGenAtStart.get(botId) ?? 0) !== gen) return true;
      }
      return false;
    };
    const isSupersededRefresh = (): boolean =>
      destroyed || refreshId !== refreshRequestSeq || hasResetSinceStart();
    const isCurrentRefresh = (): boolean => !isSupersededRefresh();
    const lastEventSeqAtStart = new Map(lastEventSeqBySession);
    const liveMessageSeqAtStart = new Map<string, Map<string, number>>();
    for (const [sessionId, byMessage] of liveMessageSeqBySession) {
      liveMessageSeqAtStart.set(sessionId, new Map(byMessage));
    }
    setState((draft) => {
      draft.auth = draft.auth === "ready" ? "ready" : "loading";
      draft.bootError = null;
    });
    try {
      const { bots: apiBots } = await transport.getBots();
      if (isSupersededRefresh()) return;
      const passkeysLoaded = loadPasskeys(isCurrentRefresh);
      const machinesRequestId = ++machineRequestCounter;
      const [connectionsResult, machinesResult] = await Promise.allSettled([
        loadConnectionsIntoState(),
        transport.getMachines(),
      ]);
      if (isSupersededRefresh()) return;
      let cloud = defaultCloud();
      let aiGateway: { available: boolean; notice?: string; defaultGatewayId?: string } = {
        available: true,
        defaultGatewayId: "default",
      };
      if (connectionsResult.status === "fulfilled") {
        cloud = connectionsResult.value.cloud;
        aiGateway = connectionsResult.value.aiGateway;
      } else if (handleAuthError(connectionsResult.reason)) {
        return;
      }
      let machines: Machine[] = structuredClone(state.machines);
      let machinesAvailable = state.machinesAvailable ?? false;
      if (machinesResult.status === "fulfilled") {
        if (machinesRequestId >= latestAppliedMachineRequest) {
          latestAppliedMachineRequest = machinesRequestId;
          machinesAvailable = true;
          const stamp = now();
          machines = machinesResult.value.machines
            .filter((machine) => machine.state !== "revoked")
            .map((machine) => mapApiMachine(machine, stamp));
        }
      } else if (machinesResult.reason instanceof LiveApiError && machinesResult.reason.status === 404) {
        if (machinesRequestId >= latestAppliedMachineRequest) {
          latestAppliedMachineRequest = machinesRequestId;
          machines = [];
          machinesAvailable = false;
        }
      } else if (handleAuthError(machinesResult.reason)) {
        return;
      }

      // Before anything opens: this device may have to add or check a passkey.
      await passkeysLoaded;
      if (isSupersededRefresh()) return;
      if (state.auth === "signin") return;

      if (apiBots.length === 0) {
        closeStreams();
        cursorByBot.clear();
        includedSeqBySession.clear();
        lastEventSeqBySession.clear();
        liveMessageSeqBySession.clear();
        setState((draft) => {
          draft.cloud = cloud;
          draft.aiGateway = aiGateway;
          draft.machines = machines;
          draft.machinesAvailable = machinesAvailable;
          draft.memoriesAvailable = false;
          draft.bots = [];
          draft.sessions = [];
          draft.archivedSessions = [];
          delete draft.archiveRetention;
          draft.activeBotId = "";
          draft.openSessionByBot = {};
          draft.auth = "ready";
          draft.pairing = null;
        });
        connectAppStream();
        return;
      }

      const details = await Promise.all(
        apiBots.map(async (bot) => {
          const [detail, { sessions }] = await Promise.all([
            transport.getBot(bot.id),
            transport.getSessions(bot.id),
          ]);
          // Archiving the last chat may have succeeded just before a disconnect.
          // On retry or reload, ensure the bot has an openable chat.
          if (sessions.length === 0) {
            if (isSupersededRefresh()) return { detail: detail.bot, sessions };
            const { session } = await transport.createSession(bot.id, "New chat");
            return { detail: detail.bot, sessions: [session] };
          }
          return { detail: detail.bot, sessions };
        }),
      );
      if (isSupersededRefresh()) return;

      const nextBots = details.map((entry, index) =>
        mapApiBot(entry.detail, state.bots.find((candidate) => candidate.id === entry.detail.id), index),
      );
      const preferredActiveBotId = nextBots.some((bot) => bot.id === state.activeBotId)
        ? state.activeBotId
        : nextBots[0]!.id;
      const apiSessions: ApiSession[] = [];
      const openSessionByBot: Record<string, string> = {};
      const historyRequests: Array<{ botId: string; sessionId: string }> = [];
      for (const entry of details) {
        const sorted = entry.sessions
          .slice()
          .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
        apiSessions.push(...sorted);
        const preferred = state.openSessionByBot[entry.detail.id];
        const chosen = sorted.find((session) => session.id === preferred) ?? sorted[0];
        if (chosen) {
          openSessionByBot[entry.detail.id] = chosen.id;
          // First screen loads history only for the active bot's open chat.
          // Other bots keep lightweight details/sessions metadata (run badges
          // come from the bot detail) and load history lazily when opened.
          if (entry.detail.id === preferredActiveBotId) {
            historyRequests.push({ botId: entry.detail.id, sessionId: chosen.id });
          }
        }
      }

      const histories = await Promise.all(
        historyRequests.map(async (request) => {
          // Windowed since P1-3: the newest page only. Older pages come from the
          // cache as a merge base (below) or on demand via loadOlderHistory.
          const history = await transport.getHistory(request.botId, request.sessionId, {
            limit: HISTORY_PAGE_DEFAULT,
          });
          return { ...request, history };
        }),
      );
      if (isSupersededRefresh()) return;

      // Read the pending list and one limited agent-activity snapshot for the
      // actually open chat after the active history above. The history carries
      // the event sequence this refresh resumes from, so an approval answered
      // between the two reads is either absent from this list or its resolved
      // event is replayed by the new stream. Other bots' activity is lazy.
      const [pendingByBot, activeActivity] = await Promise.all([
        fetchPendingApprovals(apiBots.map((bot) => bot.id)),
        typeof transport.getAgentActivity === "function"
          ? transport
              .getAgentActivity(preferredActiveBotId, agentActivityOptions(preferredActiveBotId))
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      if (isSupersededRefresh()) return;

      let activeBotId = preferredActiveBotId;

      // A send can start or fail while the histories are loading. Merge with
      // the latest local messages so a slow refresh cannot undo that transition.
      const existingSessions = new Map(state.sessions.map((session) => [session.id, session]));
      // Merge bases for windowed histories: the previewed copy when this page
      // showed one. Other chats read their stored record when opened (in
      // loadHistory), so the first authoritative refresh never waits on IDB.
      // A legacy full response ignores the seed and replaces all.
      const cachedSeeds = new Map<string, Message[]>();
      for (const existing of state.sessions) {
        if (existing.fromCache && existing.messages.length > 0) {
          cachedSeeds.set(existing.id, existing.messages);
        }
      }
      const nextSessions = apiSessions.map((apiSession) => {
        const existing = existingSessions.get(apiSession.id);
        // A read-only cache projection is withdrawn, never merged into live state.
        const mapped = mapApiSession(
          apiSession,
          draftFor(apiSession.id),
          existing?.fromCache ? undefined : existing,
        );
        mapped.loaded = false;
        return mapped;
      });
      const scopeKey = state.approvalDevice?.id ?? null;
      const cacheEnabled = cacheFeatureEnabled();
      const cacheSuspendedNow = cacheSuspendedReason() !== null || state.cacheSuspended === true;
      const nextState: AppState = {
        ...structuredClone(state),
        bots: nextBots,
        sessions: nextSessions,
        cloud,
        aiGateway,
        machines,
        machinesAvailable,
        activeBotId,
        openSessionByBot,
        auth: "ready",
        bootError: null,
        cacheView: cacheEnabled ? "live" : "none",
        hydratedScope: cacheEnabled ? scopeKey : null,
        cacheSuspended: cacheSuspendedNow,
      };
      // Preserve only live events that arrived while this refresh was in flight.
      // Pre-refresh tracking is cleared as before so rolled-back old-generation
      // messages are still discarded on a real refresh. Any stream reset during
      // this refresh supersedes it above before reaching this commit.
      const newlyObservedEventSeq = new Map<string, number>();
      for (const [sessionId, seq] of lastEventSeqBySession) {
        if (seq > (lastEventSeqAtStart.get(sessionId) ?? 0)) {
          newlyObservedEventSeq.set(sessionId, seq);
        }
      }
      const newlyObservedLiveMessages = new Map<string, Map<string, number>>();
      for (const [sessionId, byMessage] of liveMessageSeqBySession) {
        const startByMessage = liveMessageSeqAtStart.get(sessionId);
        let added: Map<string, number> | null = null;
        for (const [messageId, seq] of byMessage) {
          if (seq > (startByMessage?.get(messageId) ?? 0)) {
            if (!added) added = new Map();
            added.set(messageId, seq);
          }
        }
        if (added) newlyObservedLiveMessages.set(sessionId, added);
      }
      cursorByBot.clear();
      includedSeqBySession.clear();
      lastEventSeqBySession.clear();
      liveMessageSeqBySession.clear();
      for (const [sessionId, seq] of newlyObservedEventSeq) {
        lastEventSeqBySession.set(sessionId, seq);
      }
      for (const [sessionId, byMessage] of newlyObservedLiveMessages) {
        liveMessageSeqBySession.set(sessionId, byMessage);
      }
      agentActivitySinceByBot.clear();
      staleAfterReset.clear();
      resetRefreshInFlightByBot.clear();
      lastResetFrameByBot.clear();
      watchdogWorksVersionByBot.clear();
      // Any history read (first page or older page) started against the state
      // this refresh replaces must not be applied when it lands late.
      for (const [requestSessionId, requestId] of historyRequestIdBySession) {
        historyRequestIdBySession.set(requestSessionId, requestId + 1);
      }
      activeOlderHistoryBySession.clear();
      historyRefreshEpoch += 1;
      // The bot detail lists every active run, so chats that are not open
      // still know their own run is working. Open histories then confirm it.
      {
        const draft = structuredClone(nextState);
        for (const entry of details) {
          applyActiveRunsToDraft(draft, entry.detail.id, entry.detail.activeRuns ?? []);
        }
        nextState.bots = draft.bots;
        nextState.sessions = draft.sessions;
      }
      for (const { botId, history } of histories) {
        // Build against a temporary state so the shared reducer stays consistent.
        const draft = structuredClone(nextState);
        const isOlder = history.coverage === "older";
        const seq = historySnapshotSeq(history);
        const sessionId = history.session.id;
        const observedEventSeq = newlyObservedEventSeq.get(sessionId) ?? 0;
        const observedLiveMsgSeq = maxLiveMessageSeq(sessionId);
        const liveAhead = observedEventSeq > seq || observedLiveMsgSeq > seq;
        const priorCoveredSeq = coveredSeqBySession.get(sessionId);
        const isRollback =
          !isOlder && !liveAhead && priorCoveredSeq !== undefined && seq < priorCoveredSeq;
        applyHistoryToDraft(draft, botId, history, {
          initial: true,
          cachedSeed: isRollback ? undefined : cachedSeeds.get(sessionId),
          ...(isRollback ? { discardExisting: true } : {}),
        });
        nextState.bots = draft.bots;
        nextState.sessions = draft.sessions;
      }
      if (activeActivity && Array.isArray(activeActivity.activity)) {
        const draft = structuredClone(nextState);
        applyAgentActivitySnapshots(draft, preferredActiveBotId, activeActivity.activity);
        nextState.bots = draft.bots;
        nextState.sessions = draft.sessions;
        rememberAgentActivitySnapshots(preferredActiveBotId, activeActivity.activity);
      }
      // A session that is not open has no history yet, so the bot's pending
      // list is the truth for it. Drop local pending entries the list no
      // longer has, and add the pending entries it does have.
      for (const [botId, approvals] of pendingByBot) {
        if (approvals === null) continue;
        reconcilePendingApprovals(nextState, botId, approvals);
      }
      activeBotId = nextState.activeBotId;
      closeStreams();
      for (const session of nextSessions) closedChats.delete(session.id);
      state = nextState;
      authoritativeGeneration += 1;
      cacheScopeKey = cacheEnabled && scopeKey ? scopeKey : null;
      connectAppStream();
      emitChange();
      deck.reloadAll();
      for (const bot of nextState.bots) {
        void deck.loadWorks(bot.id);
      }
      if (cacheEnabled && scopeKey) {
        const activeHistoryEntry = histories.find(
          (entry) => entry.botId === nextState.activeBotId,
        );
        const activeHistory = activeHistoryEntry?.history ?? null;
        const snapshotBots = nextState.bots
          .map((bot) => projectCachedBot(bot))
          .filter((bot): bot is NonNullable<typeof bot> => bot !== null);
        const snapshotSessions = apiSessions
          .map((session) => projectCachedSession(session))
          .filter((session): session is NonNullable<typeof session> => session !== null);
        let activeHistoryInput: import("./local-cache").CacheHistoryInput | null = null;
        let flushActiveLiveSession: { botId: string; sessionId: string } | null = null;
        if (
          activeHistory &&
          activeHistory.session.kind !== "work" &&
          activeHistory.session.archivedAt == null
        ) {
          const seq = historySnapshotSeq(activeHistory);
          const sessionId = activeHistory.session.id;
          const observedEventSeq = newlyObservedEventSeq.get(sessionId) ?? 0;
          const observedLiveMsgSeq = maxLiveMessageSeq(sessionId);
          const liveAhead = observedEventSeq > seq || observedLiveMsgSeq > seq;
          if (liveAhead) {
            // A live event confirmed while this refresh was in flight is ahead
            // of the snapshot: keep the higher watermark, withhold rebase
            // authority from this snapshot write, and flush canonical state.
            rememberCoveredSeq(sessionId, Math.max(seq, observedEventSeq, observedLiveMsgSeq));
            flushActiveLiveSession = { botId: activeHistoryEntry!.botId, sessionId };
          } else if (Number.isFinite(seq) && seq >= 0) {
            // Refresh replaces canonical state, so an authoritative rollback
            // snapshot must lower this session's watermark rather than keep the
            // old generation's max.
            coveredSeqBySession.set(sessionId, Math.floor(seq));
          }
          activeHistoryInput = {
            botId: activeHistoryEntry!.botId,
            sessionId,
            title: activeHistory.session.title,
            lastOpenedAt: activeHistory.session.lastOpenedAt,
            snapshotSeq: seq,
            coveredSeq: seq,
            ...(liveAhead ? {} : { authoritativeSnapshot: true }),
            // Windowed first page: the cache replaces only this interval and
            // keeps older stored pages as unverified. Legacy full responses
            // (older servers) omit `window` and keep replacing the record.
            ...(isWindowedHistory(activeHistory)
              ? {
                  window: {
                    oldestCursor: activeHistory.oldestCursor ?? null,
                    newestCursor: activeHistory.newestCursor ?? null,
                    hasOlder: activeHistory.hasOlder === true,
                    coverage: activeHistory.coverage ?? "latest",
                  },
                }
              : {}),
            messages: activeHistory.messages.map(projectCachedMessage),
            archivedAt: activeHistory.session.archivedAt ?? null,
          };
        }
        const commitScope = scopeKey;
        void (async () => {
          try {
            if (isSupersededRefresh()) return;
            const priorHint = readCacheScopeHint();
            if (priorHint && priorHint !== commitScope) {
              await discardUntrustedCache("scope_changed");
              if (isSupersededRefresh()) return;
            }
            writeCacheScopeHint(commitScope);
            if (isSupersededRefresh()) return;
            await writeRefreshSnapshot({
              scopeKey: commitScope,
              activeBotId: nextState.activeBotId,
              openSessionByBot,
              bots: snapshotBots,
              sessions: snapshotSessions,
              activeHistory: activeHistoryInput,
            });
            if (isSupersededRefresh()) return;
            const postCommitLiveAhead =
              activeHistoryInput !== null &&
              ((lastEventSeqBySession.get(activeHistoryInput.sessionId) ?? 0) >
                (activeHistoryInput.snapshotSeq ?? 0) ||
                maxLiveMessageSeq(activeHistoryInput.sessionId) >
                  (activeHistoryInput.snapshotSeq ?? 0));
            if (flushActiveLiveSession) {
              scheduleCacheWrite(
                flushActiveLiveSession.botId,
                flushActiveLiveSession.sessionId,
                true,
              );
            } else if (postCommitLiveAhead && activeHistoryInput) {
              scheduleCacheWrite(activeHistoryInput.botId, activeHistoryInput.sessionId, true);
            }
          } catch {
            // Cache is rebuildable; network state stays live.
          }
        })();
      }

      await loadMemories(activeBotId, isCurrentRefresh);
      if (isSupersededRefresh()) return;
      await loadConnectors(isCurrentRefresh);
      if (isSupersededRefresh()) return;
      applySignInReturn();
      applyPendingPushNavigation();
      void loadRoutines(undefined, isCurrentRefresh);
      void loadUsage({ silent: true, isCurrent: isCurrentRefresh });
    } catch (error) {
      if (isSupersededRefresh()) return;
      if (handleAuthError(error)) return;
      const hasReadOnlyPreview =
        (state.cacheView === "preview" || state.cacheView === "offline") && state.bots.length > 0;
      if (hasReadOnlyPreview) {
        // Pure network failure/timeout/5xx/403 keeps the read-only copy and
        // offers Retry; it never replaces the preview with an error screen.
        setState((draft) => {
          draft.cacheView = "offline";
        });
        return;
      }
      const message =
        error instanceof LiveApiError
          ? error.message
          : "Could not reach tinybots. Check your connection and try again.";
      setState((draft) => {
        draft.auth = "error";
        draft.bootError = message;
      });
    }
  }

  function agentActivityOptions(botId: string): { updatedSince?: number } {
    const since = agentActivitySinceByBot.get(botId);
    return since !== undefined && Number.isFinite(since) ? { updatedSince: since } : {};
  }

  function rememberAgentActivitySnapshots(
    botId: string,
    snapshots: readonly import("@tinybots/protocol").AgentActivitySnapshot[],
  ): void {
    let latest = agentActivitySinceByBot.get(botId) ?? 0;
    for (const snapshot of snapshots) {
      if (typeof snapshot.updatedAt === "number" && Number.isFinite(snapshot.updatedAt)) {
        latest = Math.max(latest, snapshot.updatedAt);
      }
    }
    if (latest > 0) agentActivitySinceByBot.set(botId, latest);
  }

  /**
   * Agent activity snapshots are optional and no longer fetched with every
   * history read. They load once when a chat is actually opened/switched to
   * or explicitly refreshed; live updates then arrive as agent.activity events.
   * The server answers with active calls only (plus calls updated after the
   * newest snapshot this page has applied) and caps events/bytes per call.
   */
  async function loadAgentActivity(botId: string): Promise<void> {
    if (destroyed || cacheReadOnlyView() || typeof transport.getAgentActivity !== "function") return;
    try {
      const result = await transport.getAgentActivity(botId, agentActivityOptions(botId));
      if (destroyed || !result) return;
      rememberAgentActivitySnapshots(botId, result.activity);
      setState((draft) => applyAgentActivitySnapshots(draft, botId, result.activity));
    } catch {
      // Optional replay; live agent.activity events still update the chat.
    }
  }

  /** Opening a chat: authoritative history first (if needed), then one
   * limited activity snapshot so it reflects everything history covered. */
  async function openSessionData(
    botId: string,
    sessionId: string,
    needsHistory: boolean,
  ): Promise<void> {
    if (needsHistory) await loadHistory(botId, sessionId, { reason: "open" });
    if (destroyed) return;
    if (state.activeBotId === botId && state.openSessionByBot[botId] === sessionId) {
      await loadAgentActivity(botId);
    }
  }

  /**
   * Read the cached copy of a chat as a merge base for its first window.
   * Best-effort: a miss, legacy record or blocked IDB just means no seed.
   */
  async function readCachedSeed(
    botId: string,
    sessionId: string,
  ): Promise<{ messages: Message[]; coveredSeq: number } | undefined> {
    // Only a page that already holds the cache hint can own cached records;
    // without it there is nothing trustworthy (or even present) to read, and
    // skipping the IDB round trip keeps first paint off storage latency.
    if (!cacheFeatureEnabled() || cacheSuspendedReason() !== null || !readCacheScopeHint()) {
      return undefined;
    }
    const epoch = getCacheEpoch();
    try {
      const cached = await readCachedHistory(sessionId);
      // A purge/suspension or a scope switch while IDB was being read makes the
      // seed untrustworthy; the caller then simply merges without a base.
      if (
        destroyed ||
        getCacheEpoch() !== epoch ||
        cacheSuspendedReason() !== null ||
        state.cacheSuspended === true ||
        !readCacheScopeHint()
      ) {
        return undefined;
      }
      if (!cached || cached.botId !== botId || cached.messages.length === 0) return undefined;
      return {
        messages: cached.messages.map(previewMessage),
        coveredSeq: cached.coveredSeq,
      };
    } catch {
      return undefined;
    }
  }

  function clearLoadingOlderIfIdle(botId: string, sessionId: string): void {
    if (activeOlderHistoryBySession.has(sessionId)) return;
    const current = state.sessions.find(
      (candidate) => candidate.id === sessionId && candidate.botId === botId,
    );
    if (!current || current.loadingOlder !== true) return;
    setState((draft) => {
      const target = draft.sessions.find(
        (candidate) => candidate.id === sessionId && candidate.botId === botId,
      );
      if (target) target.loadingOlder = false;
    });
  }

  async function loadHistory(
    botId: string,
    sessionId: string,
    options: { resetGeneration?: number; reason?: "watchdog" | "reset" | "open" | "reconnect" } = {},
  ): Promise<void> {
    if (cacheReadOnlyView()) return;
    const resetGenAtStart = options.resetGeneration ?? (resetGenerationByBot.get(botId) ?? 0);
    const authGenAtStart = authoritativeGeneration;
    const requestId = (historyRequestIdBySession.get(sessionId) ?? 0) + 1;
    historyRequestIdBySession.set(sessionId, requestId);
    // Starting a new latest-page read supersedes any in-flight older-page read
    // for this session: clear its tracker and reset `loadingOlder` immediately
    // so a subsequent failure or discard cannot leave the button stuck.
    activeOlderHistoryBySession.delete(sessionId);
    clearLoadingOlderIfIdle(botId, sessionId);
    const refreshEpochAtStart = historyRefreshEpoch;
    const liveSeqAtStart = lastEventSeqBySession.get(sessionId) ?? 0;
    const current = state.sessions.find(
      (candidate) => candidate.id === sessionId && candidate.botId === botId,
    );
    // Only a session with nothing on screen needs the cached older pages as a
    // merge base; an already loaded session keeps its canonical list. The read
    // runs in parallel with the request so it adds no latency to the window.
    const seedPromise: Promise<{ messages: Message[]; coveredSeq: number } | undefined> =
      current && current.messages.length === 0 && current.loaded === false
        ? readCachedSeed(botId, sessionId)
        : Promise.resolve(undefined);
    try {
      // Windowed read (P1-3): newest HISTORY_PAGE_DEFAULT messages. Older pages
      // are fetched on demand by loadOlderHistory. A server that predates
      // paging ignores the query and answers with the legacy full history,
      // which applyHistoryToDraft still treats as a whole snapshot.
      const history = await transport.getHistory(botId, sessionId, {
        limit: HISTORY_PAGE_DEFAULT,
      });
      if (destroyed || closedChats.has(sessionId)) return;
      // Discard if superseded by a newer read for this session, a bot reset
      // generation bump, or a full refresh.
      if (
        historyRequestIdBySession.get(sessionId) !== requestId ||
        (resetGenerationByBot.get(botId) ?? 0) !== resetGenAtStart ||
        authoritativeGeneration !== authGenAtStart ||
        historyRefreshEpoch !== refreshEpochAtStart
      ) {
        return;
      }
      if (
        historyRequestIdBySession.get(sessionId) !== requestId ||
        (resetGenerationByBot.get(botId) ?? 0) !== resetGenAtStart ||
        authoritativeGeneration !== authGenAtStart
      ) {
        return;
      }
      const cachedSeedEntry = isWindowedHistory(history) ? await seedPromise : undefined;
      if (closedChats.has(sessionId)) return;
      if (historyRequestIdBySession.get(sessionId) !== requestId) return;
      if (historyRefreshEpoch !== refreshEpochAtStart) return;
      // Applying this latest page invalidates any older-page read that may have
      // started against the previous base while this request was in flight.
      activeOlderHistoryBySession.delete(sessionId);
      const snapshotSeq = historySnapshotSeq(history);
      const liveMsgSeq = maxLiveMessageSeq(sessionId);
      const liveAhead =
        (lastEventSeqBySession.get(sessionId) ?? 0) > snapshotSeq ||
        liveMsgSeq > snapshotSeq;
      const priorCoveredSeq = Math.max(
        coveredSeqBySession.get(sessionId) ?? 0,
        cachedSeedEntry?.coveredSeq ?? 0,
      );
      const isRollback = !liveAhead && priorCoveredSeq > snapshotSeq;
      setState((draft) => {
        applyHistoryToDraft(draft, botId, history, {
          preserveLiveState: (lastEventSeqBySession.get(sessionId) ?? 0) > liveSeqAtStart,
          cachedSeed: isRollback ? undefined : cachedSeedEntry?.messages,
          ...(isRollback ? { discardExisting: true } : {}),
          mode: "latest",
        });
      });
      staleAfterReset.delete(sessionId);
      cacheWriteAuthoritative(botId, history, {
        mode: "latest",
        authoritativeSnapshot: !liveAhead,
      });
      if (liveMsgSeq > snapshotSeq) {
        rememberCoveredSeq(sessionId, liveMsgSeq);
        scheduleCacheWrite(botId, sessionId, true);
      }
      // Activity is intentionally NOT fetched here. Callers opening a chat use
      // loadAgentActivity once instead.
      const targetBot = state.bots.find((candidate) => candidate.id === botId);
      const works = state.decks?.[botId];
      if (targetBot && (!works?.loaded.works || works.failed.works)) {
        // A retry only joins a read already running (e.g. the reconnect refresh);
        // that read is fresh enough and another queued read would be redundant.
        void deck.loadWorks(botId, works?.loaded.works === true);
      }
    } catch (error) {
      if (destroyed) return;
      if (handleAuthError(error)) return;
      if (
        historyRequestIdBySession.get(sessionId) !== requestId ||
        (resetGenerationByBot.get(botId) ?? 0) !== resetGenAtStart ||
        authoritativeGeneration !== authGenAtStart
      ) {
        return;
      }
      updateToast(error instanceof Error ? error.message : "Could not load this chat.");
    } finally {
      clearLoadingOlderIfIdle(botId, sessionId);
    }
  }

  /**
   * Load the page right before the oldest server page this session has
   * (P1-3 `before` keyset). The page is merged into the same canonical list:
   * it replaces its own interval (so in-place outcome/usage edits on those
   * rows come back) and extends hasOlder/oldestCursor. Cached messages outside
   * the page are never deleted by a page that does not cover them. No-op while
   * another older page is in flight or when the server says nothing is older.
   */
  async function loadOlderHistory(sessionId: string): Promise<void> {
    if (cacheReadOnlyView()) return;
    const current = state.sessions.find((session) => session.id === sessionId);
    if (!current || current.loadingOlder === true || current.hasOlder !== true) return;
    const cursor = current.oldestCursor ?? null;
    if (!cursor) return;
    const botId = current.botId;
    const resetGenAtStart = resetGenerationByBot.get(botId) ?? 0;
    const authGenAtStart = authoritativeGeneration;
    const requestId = historyRequestIdBySession.get(sessionId) ?? 0;
    const refreshEpochAtStart = historyRefreshEpoch;
    const liveSeqAtStart = lastEventSeqBySession.get(sessionId) ?? 0;
    const olderRequestId = (olderHistoryRequestSeq += 1);
    activeOlderHistoryBySession.set(sessionId, olderRequestId);
    setState((draft) => {
      const target = draft.sessions.find((session) => session.id === sessionId);
      if (target && target.botId === botId) target.loadingOlder = true;
    });
    const isStale = (): boolean =>
      destroyed ||
      closedChats.has(sessionId) ||
      (historyRequestIdBySession.get(sessionId) ?? 0) !== requestId ||
      (resetGenerationByBot.get(botId) ?? 0) !== resetGenAtStart ||
      authoritativeGeneration !== authGenAtStart ||
      historyRefreshEpoch !== refreshEpochAtStart ||
      activeOlderHistoryBySession.get(sessionId) !== olderRequestId;
    try {
      const history = await transport.getHistory(botId, sessionId, {
        limit: HISTORY_PAGE_DEFAULT,
        before: cursor,
      });
      // A newer full/latest load or reset generation bump (refresh, reset,
      // watchdog, open) replaced the base this page was requested against;
      // drop the late page instead of merging it into post-reset state.
      if (isStale()) return;
      setState((draft) => {
        applyHistoryToDraft(draft, botId, history, {
          preserveLiveState: (lastEventSeqBySession.get(sessionId) ?? 0) > liveSeqAtStart,
          mode: "older",
        });
      });
      cacheWriteAuthoritative(botId, history, { mode: "older" });
    } catch (error) {
      if (destroyed) return;
      if (handleAuthError(error)) return;
      if (isStale()) return;
      updateToast(error instanceof Error ? error.message : "Could not load earlier messages.");
    } finally {
      if (activeOlderHistoryBySession.get(sessionId) === olderRequestId) {
        activeOlderHistoryBySession.delete(sessionId);
        setState((draft) => {
          const target = draft.sessions.find((session) => session.id === sessionId);
          if (target && target.botId === botId) target.loadingOlder = false;
        });
      }
    }
  }

  async function loadMemories(botId?: string, isCurrent?: () => boolean): Promise<void> {
    if (isCurrent && !isCurrent()) return;
    if (cacheReadOnlyView()) return;
    const targetBotId = botId ?? state.activeBotId;
    if (!targetBotId) {
      setState((draft) => {
        draft.memories = [];
        draft.memoriesAvailable = false;
      });
      return;
    }
    try {
      const { memories } = await transport.getMemories(targetBotId);
      if (isCurrent && !isCurrent()) return;
      setState((draft) => {
        draft.memoriesAvailable = true;
        const deleted = draft.memories.filter((memory) => memory.deleted);
        const active = memories.map(mapApiMemory);
        const merged = active.slice();
        for (const forgotten of deleted) {
          if (!merged.some((memory) => memory.id === forgotten.id)) merged.push(forgotten);
        }
        draft.memories = merged;
      });
    } catch (error) {
      if (isCurrent && !isCurrent()) return;
      if (error instanceof LiveApiError && error.status === 404) {
        setState((draft) => {
          draft.memoriesAvailable = false;
          draft.memories = [];
        });
        return;
      }
      if (handleAuthError(error)) return;
    }
  }

  function applyMachinesToDraft(
    draft: AppState,
    active: ApiMachine[],
    stamp: number,
  ): void {
    draft.machinesAvailable = true;
    draft.machines = active.map((machine) => mapApiMachine(machine, stamp));
    const pairing = draft.pairing;
    if (!pairing || pairing.connectedMachine) return;
    if (pairing.pairingId) {
      const matched = active.find((machine) => machine.pairingId === pairing.pairingId);
      if (matched) {
        draft.pairing = matched.online
          ? {
              ...pairing,
              connectedMachine: { id: matched.id, name: matched.name },
              pendingMachine: null,
            }
          : {
              ...pairing,
              pendingMachine: { id: matched.id, name: matched.name },
            };
      } else if (pairing.pendingMachine) {
        draft.pairing = { ...pairing, pendingMachine: null };
      }
      return;
    }
    // Fallback for a Hub that did not return a pairingId. Track one
    // candidate after the baseline so another machine cannot hijack it.
    if (pairing.pendingMachine) {
      const tracked = active.find((machine) => machine.id === pairing.pendingMachine!.id);
      if (!tracked) {
        draft.pairing = { ...pairing, pendingMachine: null };
      } else if (tracked.online) {
        draft.pairing = {
          ...pairing,
          connectedMachine: { id: tracked.id, name: tracked.name },
          pendingMachine: null,
        };
      } else if (tracked.name !== pairing.pendingMachine.name) {
        draft.pairing = {
          ...pairing,
          pendingMachine: { id: tracked.id, name: tracked.name },
        };
      }
      return;
    }
    const known = new Set(pairing.knownMachineIds ?? []);
    const pairingCreatedAt = pairing.expiresAt - PAIRING_CODE_TTL_MS;
    const fresh = active.filter(
      (machine) => !known.has(machine.id) && machine.createdAt >= pairingCreatedAt,
    );
    if (fresh.length === 0) return;
    const candidate = fresh.find((machine) => machine.online) ?? fresh[0]!;
    draft.pairing = candidate.online
      ? {
          ...pairing,
          connectedMachine: { id: candidate.id, name: candidate.name },
          pendingMachine: null,
        }
      : {
          ...pairing,
          pendingMachine: { id: candidate.id, name: candidate.name },
        };
  }

  async function loadMachines(): Promise<void> {
    if (destroyed) return;
    const requestId = ++machineRequestCounter;
    try {
      const result = await transport.getMachines();
      if (destroyed || requestId < latestAppliedMachineRequest) return;
      latestAppliedMachineRequest = requestId;
      const stamp = now();
      const active = result.machines.filter((machine) => machine.state !== "revoked");
      setState((draft) => {
        applyMachinesToDraft(draft, active, stamp);
      });
    } catch (error) {
      if (destroyed) return;
      if (handleAuthError(error)) return;
      if (requestId < latestAppliedMachineRequest) return;
      if (error instanceof LiveApiError && error.status === 404) {
        latestAppliedMachineRequest = requestId;
        setState((draft) => {
          draft.machinesAvailable = false;
          draft.machines = [];
          draft.pairing = null;
        });
        return;
      }
      updateToast(error instanceof Error ? error.message : "Could not load computers.");
    }
  }

  let devicesLoaded = false;
  async function loadDevices(): Promise<boolean> {
    try {
      const result = await transport.getDevices();
      devicesLoaded = true;
      setState((draft) => {
        draft.devices = result.devices.map(mapLiveDevice);
      });
      return true;
    } catch (error) {
      if (handleAuthError(error)) return false;
      updateToast(error instanceof Error ? error.message : "Could not load devices.");
      return false;
    }
  }

  let passkeyRequestCounter = 0;
  /** The owner left the step; a later reload must not bring it back. */
  let passkeyStepClosed = false;

  async function loadPasskeys(isCurrent?: () => boolean): Promise<boolean> {
    if (isCurrent && !isCurrent()) return true;
    const requestId = ++passkeyRequestCounter;
    const check = beginApprovalDeviceCheck();
    try {
      const result = await transport.listPasskeys();
      if (isCurrent && !isCurrent()) return true;
      // A newer read is on its way, and this one may miss the latest change.
      if (requestId !== passkeyRequestCounter) return true;
      matchApprovalKey(result.requirePasskey === false ? null : (result.device ?? null), check);
      setState((draft) => {
        draft.passkeys = result.passkeys.map(mapLivePasskey);
        draft.approvalDevice = result.device ?? null;
        draft.requirePasskey = result.requirePasskey ?? true;
        draft.passkeyNotices = result.notices ?? [];
        // Keep "Passkey added" on screen until the owner moves on.
        if (draft.passkeyStep !== "added" && draft.passkeyStep !== "checked") {
          const step = result.step ?? null;
          draft.passkeyStep = passkeyStepClosed ? null : step;
        }
        // A required passkey step immediately replaces any local preview and
        // must not be blocked by the preview's read-only action layer.
        if (
          draft.passkeyStep &&
          draft.cacheView !== "live" &&
          draft.cacheView !== "none"
        ) {
          draft.cacheView = "none";
          draft.hydratedScope = null;
          draft.bots = [];
          draft.sessions = [];
          draft.archivedSessions = [];
          draft.activeBotId = "";
          draft.openSessionByBot = {};
        }
      });
      return true;
    } catch (error) {
      if (isCurrent && !isCurrent()) return false;
      if (handleAuthError(error)) return false;
      // Leave the list unknown so the app does not imply there are no passkeys.
      return false;
    }
  }

  async function loadPasskeyStatus(): Promise<void> {
    setState((draft) => {
      draft.passkeyAvailable = null;
      draft.passkeyCheckFailed = false;
    });
    try {
      const result = await transport.passkeyAvailable();
      setState((draft) => {
        draft.passkeyAvailable = result.available;
        draft.passkeyCheckFailed = false;
      });
    } catch {
      setState((draft) => {
        draft.passkeyAvailable = null;
        draft.passkeyCheckFailed = true;
      });
    }
  }

  /** A made passkey waiting for one the owner already has to say yes. */
  let pendingPasskeyConfirm: PasskeyPromptOptions | null = null;

  function passkeyAdded(passkey: LivePasskey): void {
    pendingPasskeyConfirm = null;
    setState((draft) => {
      const existing = draft.passkeys ?? [];
      draft.passkeys = [
        ...existing.filter((candidate) => candidate.id !== passkey.id),
        mapLivePasskey(passkey),
      ];
      if (draft.passkeyStep) draft.passkeyStep = "added";
    });
    // Refresh device approval settings right away so pairing/changes right
    // after onboarding know the new passkey and window setting immediately.
    void loadPasskeys();
  }

  let pairingInFlight = false;
  let inviteInFlight = false;

  /**
   * Runs one access-widening request with a passkey answer or single-use
   * delegation signature. If the Hub reports no passkey exists yet, reloads
   * passkey state so the app leads straight to "Add your passkey".
   */
  async function withAccessProof<T>(
    change: Record<string, unknown>,
    send: (proof?: import("@tinybots/protocol").ApiAccessChangeProof) => Promise<T>,
  ): Promise<T> {
    try {
      return await runAccessChange({
        transport,
        change,
        device: () => state.approvalDevice ?? null,
        requirePasskey: () => state.requirePasskey !== false,
        reloadDevice: loadPasskeys,
        prompt: authenticateWithPasskey,
        send,
      });
    } catch (error) {
      if (error instanceof LiveApiError && error.code === "no_passkey") {
        // This is what the owner put off with "Later", so show it again now.
        passkeyStepClosed = false;
        void loadPasskeys();
      }
      throw error;
    }
  }

  /**
   * An invite or an export. Without any passkey both are free, and an invite is
   * the way to add the first one from a browser that can.
   */
  async function withOwnerActionProof<T>(
    kind: "device-invite" | "data-export",
    send: (proof?: import("@tinybots/protocol").ApiAccessChangeProof) => Promise<T>,
  ): Promise<T> {
    if (state.passkeys === null || state.passkeys === undefined) await loadPasskeys();
    if (state.passkeys?.length === 0) {
      try {
        return await send();
      } catch (error) {
        // Another device added the first passkey since this page looked.
        if (!(error instanceof LiveApiError) || error.code !== "passkey_proof_required") throw error;
        await loadPasskeys();
      }
    }
    return withAccessProof({ kind }, send);
  }

  function accessChangeErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof LiveApiError && error.code === "no_passkey") {
      return "Add your passkey first to change this setting.";
    }
    if (error instanceof LiveApiError && error.code === "passkey_step_required") {
      return "Check your passkey on this device first.";
    }
    if (error instanceof LiveApiError) {
      if (
        error.code === "passkey_proof_invalid" ||
        error.code === "passkey_proof_required" ||
        error.code === "approval_delegation_invalid" ||
        error.code === "approval_window_invalid"
      ) {
        return passkeyCheckMessage(error, "Nothing changed.");
      }
      if (error.code === "passkey_unavailable") {
        return "Passkeys don’t work on this address. Open tinybots on its usual one.";
      }
    }
    return error instanceof Error ? error.message : fallback;
  }

  function connectorPatchMayWiden(
    connectorId: string,
    patch: {
      name?: string;
      url?: string;
      authKind?: string;
      token?: string;
      headerName?: string;
      headerValue?: string;
      enableBotId?: string;
    },
  ): boolean {
    const current = (state.connectors ?? []).find((candidate) => candidate.id === connectorId);
    if (!current) return true;
    if (patch.url !== undefined && patch.url.trim() !== current.url) return true;
    if (patch.authKind !== undefined && patch.authKind !== current.authKind) return true;
    if (
      patch.headerName !== undefined &&
      (patch.authKind ?? current.authKind) === "header" &&
      patch.headerName.trim() !== (current.headerName ?? "")
    ) {
      return true;
    }
    if (patch.token !== undefined && patch.token.trim() !== "") return true;
    if (patch.headerValue !== undefined && patch.headerValue !== "") return true;
    if (patch.enableBotId !== undefined) {
      const enabled = current.bots.find((entry) => entry.botId === patch.enableBotId)?.enabled;
      if (!enabled) return true;
    }
    return false;
  }

  async function addPasskey(name: string): Promise<PasskeyAddResult> {
    pendingPasskeyConfirm = null;
    if (!browserSupportsWebAuthn()) {
      return {
        status: "failed",
        message:
          "This browser can’t add a passkey. Use a browser that supports passkeys or a security key.",
      };
    }
    try {
      const { options } = await transport.beginPasskeyRegistration(name);
      const response = await registerWithPasskey(options);
      const result = await transport.finishPasskeyRegistration(response, name);
      if ("confirm" in result) {
        // A browser wants one tap per prompt, so the second one waits for it.
        pendingPasskeyConfirm = result.confirm;
        return { status: "confirm" };
      }
      passkeyAdded(result.passkey);
      return { status: "added" };
    } catch (error) {
      handleAuthError(error);
      return { status: "failed", message: passkeyRegistrationMessage(error) };
    }
  }

  async function confirmPasskey(): Promise<PasskeyAddResult> {
    const options = pendingPasskeyConfirm;
    if (!options) {
      return { status: "failed", message: "That took too long. Add the passkey again." };
    }
    try {
      const response = await authenticateWithPasskey(options);
      // The Hub takes each answer once, so a refused one means starting over.
      pendingPasskeyConfirm = null;
      const result = await transport.applyPasskeyChange({ kind: "add" }, response);
      if (result.passkey) passkeyAdded(result.passkey);
      return { status: "added" };
    } catch (error) {
      handleAuthError(error);
      if (pendingPasskeyConfirm) {
        return {
          status: "confirm",
          message: passkeyCheckMessage(error, "The new passkey is not saved yet."),
        };
      }
      return {
        status: "failed",
        message: "That passkey check didn’t work or took too long. Add the passkey again.",
      };
    }
  }

  /** A fresh passkey answer for exactly this change. */
  async function answerFor(change: Exclude<LivePasskeyChange, { kind: "add" }>) {
    const { options } = await transport.beginPasskeyChange(change);
    return authenticateWithPasskey(options);
  }

  /** A shorter window needs no passkey. Null when this change does need one. */
  async function askMoreOften(
    change: PasskeySettingChange,
  ): Promise<{ device: ApiApprovalDevice } | null> {
    const device = state.approvalDevice;
    if (change.kind !== "approval-window" || !device) return null;
    const next = "window" in change ? change.window : change.minutes;
    if (!isShorterApprovalWindow(next, device.approvalWindow ?? device.approvalWindowMinutes)) {
      return null;
    }
    try {
      return await transport.shortenApprovalWindow(next);
    } catch (error) {
      // Another tab changed it first, so it is not shorter any more.
      if (error instanceof LiveApiError && error.code === "passkey_proof_required") return null;
      throw error;
    }
  }

  async function changePasskeySetting(
    change: PasskeySettingChange,
  ): Promise<string | null> {
    try {
      const baseline = change.kind === "approval-window" ? await captureApprovalKeyBaseline() : null;
      const result =
        (await askMoreOften(change)) ??
        (await transport.applyPasskeyChange(change, await answerFor(change)));
      if (baseline) await invalidateApprovalKeys(baseline);
      setState((draft) => {
        draft.approvalDevice = result.device;
        if (change.kind === "check" && draft.passkeyStep) draft.passkeyStep = "checked";
      });
      if (change.kind === "approval-window") void loadDevices();
      return null;
    } catch (error) {
      handleAuthError(error);
      return passkeyCheckMessage(error, "Nothing changed.");
    }
  }

  async function removePasskey(
    passkeyId: string,
    knownUsedBy?: string[],
  ): Promise<PasskeyRemovalResult> {
    try {
      const response = await answerFor({
        kind: "remove",
        passkeyIds: [passkeyId],
        targetDeviceId: null,
      });
      await transport.deletePasskey(passkeyId, knownUsedBy, response);
      clearApprovalKey();
      setState((draft) => {
        draft.passkeys = (draft.passkeys ?? []).filter((passkey) => passkey.id !== passkeyId);
      });
      return { ok: true, conflict: false };
    } catch (error) {
      return removalFailure(error);
    }
  }

  /** Undoes a notice as it was shown: anything the owner did not see is refused. */
  async function undoPasskeyNotice(notice: ApiPasskeyNotice): Promise<string | null> {
    const noticeId = notice.id;
    try {
      const change: LivePasskeyChange = {
        kind: "undo",
        noticeId,
        passkeyIds: notice.undoes?.passkeys.map(({ id }) => id) ?? [],
        deviceIds: notice.undoes?.devices.map(({ id }) => id) ?? [],
      };
      const result = await transport.applyPasskeyChange(change, await answerFor(change));
      clearApprovalKey();
      if (result.signedOut) {
        endSession();
        return null;
      }
      hidePasskeyNotice(noticeId);
      await loadPasskeys();
      return null;
    } catch (error) {
      if (handleAuthError(error)) return null;
      // Another device may have been faster; show what is true now.
      if (error instanceof LiveApiError) void loadPasskeys();
      const message = passkeyCheckMessage(error, "Nothing changed.");
      return wasCancelled(error)
        ? `${message} Undo needs one of your other passkeys. Lost them all? On the computer you deploy from, run ${RESET_PASSKEYS_COMMAND}`
        : message;
    }
  }

  function hidePasskeyNotice(noticeId: string): void {
    setState((draft) => {
      draft.passkeyNotices = (draft.passkeyNotices ?? []).filter(({ id }) => id !== noticeId);
    });
  }

  async function dismissPasskeyNotice(noticeId: string): Promise<void> {
    try {
      await transport.dismissPasskeyNotice(noticeId);
      hidePasskeyNotice(noticeId);
    } catch (error) {
      if (handleAuthError(error)) return;
      updateToast("Could not dismiss that notice.");
    }
  }

  function removalFailure(error: unknown): PasskeyRemovalResult {
    if (error instanceof LiveApiError && error.code === "device_passkeys_changed") {
      return { ok: false, conflict: true };
    }
    if (handleAuthError(error)) return { ok: false, conflict: false };
    const passkeyProblem = !(error instanceof LiveApiError) || error.code.includes("passkey");
    return {
      ok: false,
      conflict: false,
      ...(passkeyProblem ? { message: passkeyCheckMessage(error, "Nothing was removed.") } : {}),
    };
  }

  /**
   * Adds the passkey check a sign-out needs. Leaving on your own needs none,
   * unless passkeys go too; signing out another device always needs one.
   */
  async function withRemovalAnswer(
    deviceId: string | undefined,
    current: boolean,
    choice?: LiveDeviceRemovalChoice,
  ): Promise<LiveDeviceRemovalChoice | undefined> {
    const passkeyIds = choice?.passkeys === "remove" ? (choice.passkeyIds ?? []) : [];
    if (!deviceId || (current && passkeyIds.length === 0)) return choice;
    const response = await answerFor(
      choice?.passkeys === "remove"
        ? { kind: "remove", passkeyIds, targetDeviceId: deviceId }
        : { kind: "sign-out", deviceIds: [deviceId] },
    );
    return { ...choice, response };
  }

  async function removeDevice(
    deviceId: string,
    choice?: LiveDeviceRemovalChoice,
  ): Promise<DeviceRemovalResult> {
    const current = state.devices?.find((device) => device.id === deviceId)?.current === true;
    try {
      const result = await transport.revokeDevice(
        deviceId,
        await withRemovalAnswer(deviceId, current, choice),
      );
      const removed = new Set(choice?.passkeys === "remove" ? (choice.passkeyIds ?? []) : []);
      if (current || removed.size > 0) clearApprovalKey();
      if (current) {
        purgeStoreCache("device_revoked");
        closeStreams();
        closedChats.clear();
        coveredSeqBySession.clear();
        forgetPasskeyState();
        setState((draft) => {
          draft.auth = "signin";
          draft.cacheView = "none";
          draft.hydratedScope = null;
          draft.cacheSuspended = true;
          draft.bots = [];
          draft.sessions = [];
          draft.archivedSessions = [];
          delete draft.archiveRetention;
          draft.devices = [];
          draft.passkeys = [];
          draft.modalStack = [];
        });
        return { ok: true, conflict: false, signedOut: true };
      }
      setState((draft) => {
        draft.devices = (draft.devices ?? []).map((device) =>
          device.id === deviceId ? { ...device, ...mapLiveDevice(result.device) } : device,
        );
        draft.passkeys = (draft.passkeys ?? []).filter(
          (passkey) => !removed.has(passkey.id),
        );
      });
      return { ok: true, conflict: false, signedOut: false };
    } catch (error) {
      return { ...removalFailure(error), signedOut: false };
    }
  }

  async function logout(choice?: LiveDeviceRemovalChoice): Promise<LogoutResult> {
    try {
      const self = state.devices?.find((device) => device.current)?.id;
      await transport.logout(await withRemovalAnswer(self, true, choice));
    } catch (error) {
      const failure = removalFailure(error);
      if (!failure.conflict && !failure.message) updateToast("Could not sign out.");
      return failure;
    }
    endSession();
    return { ok: true, conflict: false };
  }

  /** Clears everything a signed-out browser should not show. */
  function endSession(): void {
    refreshRequestSeq += 1;
    purgeStoreCache("logout");
    closeStreams();
    closedChats.clear();
    archiveRevision++;
    forgetPasskeyState();
    cursorByBot.clear();
    includedSeqBySession.clear();
    lastEventSeqBySession.clear();
    liveMessageSeqBySession.clear();
    coveredSeqBySession.clear();
    finishedRunIds.clear();
    setState((draft) => {
      draft.auth = "signin";
      draft.cacheView = "none";
      draft.hydratedScope = null;
      draft.cacheSuspended = true;
      draft.bots = [];
      draft.sessions = [];
      draft.archivedSessions = [];
      delete draft.archiveRetention;
      draft.machines = [];
      draft.memories = [];
      draft.devices = [];
      draft.invite = null;
      draft.connectors = undefined;
      draft.cloud = defaultCloud();
      draft.activeBotId = "";
      draft.openSessionByBot = {};
      draft.modalStack = [];
      draft.pairing = null;
      delete draft.deckOpen;
      delete draft.deckDrafts;
      delete draft.decks;
      delete draft.inboxCounts;
      draft.routines = [];
      draft.cancelledTasks = [];
    });
  }

  async function signInWithPasskey(): Promise<string | null> {
    if (!browserSupportsWebAuthn()) {
      return "This browser can’t use passkeys. Use your setup or invite link below, or open tinybots in a browser that supports passkeys or a security key.";
    }
    try {
      const { options } = await transport.beginPasskeySignIn();
      const response = await authenticateWithPasskey(options);
      await transport.finishPasskeySignIn(response, passkeyDeviceLabel());
      setState((draft) => {
        draft.auth = "loading";
        draft.bootError = null;
      });
      await refresh();
      return null;
    } catch (error) {
      if (handleAuthError(error)) return passkeySignInMessage(error);
      return passkeySignInMessage(error);
    }
  }

  async function loadConnectors(isCurrent?: () => boolean): Promise<void> {
    if (isCurrent && !isCurrent()) return;
    try {
      const result = await transport.getConnectors();
      if (isCurrent && !isCurrent()) return;
      setState((draft) => {
        draft.connectors = result.connectors;
      });
    } catch (error) {
      if (isCurrent && !isCurrent()) return;
      if (handleAuthError(error)) return;
      if (error instanceof LiveApiError && error.status === 404) {
        setState((draft) => {
          draft.connectors = [];
        });
        return;
      }
      updateToast(error instanceof Error ? error.message : "Could not load connectors.");
    }
  }

  async function loadSecrets(): Promise<void> {
    try {
      const secrets = await transport.getSecrets();
      setState((draft) => {
        draft.secrets = secrets;
      });
    } catch (error) {
      if (handleAuthError(error)) return;
      if (error instanceof LiveApiError && error.status === 404) {
        setState((draft) => {
          draft.secrets = { secrets: [], requests: [] };
        });
        return;
      }
      updateToast(error instanceof Error ? error.message : "Could not load secrets.");
    }
  }

  /** A saved secret changes a connector or a model connection; show it everywhere. */
  async function refreshSecretConsumers(): Promise<void> {
    if (state.secrets) void loadSecrets();
    try {
      const [{ connectors }, connections] = await Promise.all([
        transport.getConnectors(),
        loadConnectionsIntoState(),
      ]);
      setState((draft) => {
        draft.connectors = connectors;
        draft.cloud = connections.cloud;
        draft.aiGateway = connections.aiGateway;
      });
    } catch (error) {
      // The secret is saved; the next refresh shows the rest.
      handleAuthError(error);
    }
  }

  function applySecretRequest(request: ApiSecretRequest): void {
    setState((draft) => {
      const session = draft.sessions.find((candidate) => candidate.id === request.sessionId);
      if (session) upsertSecretRequest(session, request);
      if (draft.secrets && request.status !== "pending") {
        draft.secrets.requests = draft.secrets.requests.filter((item) => item.id !== request.id);
      }
      if (request.status !== "pending") {
        const botDeck = draft.decks?.[request.botId];
        if (botDeck) {
          const before = botDeck.inbox.length;
          botDeck.inbox = botDeck.inbox.filter((item) => item.id !== request.id);
          if (botDeck.inbox.length < before && draft.inboxCounts?.[request.botId] !== undefined) {
            draft.inboxCounts[request.botId] = Math.max(0, draft.inboxCounts[request.botId]! - 1);
          }
        }
      }
    });
  }

  function secretRefusal(refusal: LiveSecretRefusal): Extract<SecretSaveResult, { ok: false }> {
    if ("request" in refusal && refusal.request) applySecretRequest(refusal.request);
    return {
      ok: false,
      message: refusal.error.message,
      ...("warnings" in refusal
        ? { confirm: { hostname: refusal.hostname, warnings: refusal.warnings } }
        : {}),
      ...(refusal.error.code === "secret_confirm_overwrite" ? { overwrite: true as const } : {}),
    };
  }

  /** Never repeats what was sent: messages come from the Hub or are fixed. */
  function secretFailure(error: unknown): string {
    if (handleAuthError(error)) return "Sign in again, then save the secret.";
    return error instanceof LiveApiError ? error.message : "Could not reach your Hub. Nothing was saved.";
  }

  function applySignInReturn(): void {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const signin = params.get("signin");
    if (!signin) return;
    const connectorId = params.get("connector");
    const message =
      signin === "ready"
        ? "Signed in. The connector is ready."
        : signin === "cancelled"
          ? "Sign-in was cancelled. You can try again."
          : signin === "expired"
            ? "That sign-in expired. Try again."
            : "Sign-in didn't finish. Try again.";
    window.history.replaceState({}, "", window.location.pathname);
    setState((draft) => {
      draft.modalStack = connectorId
        ? [
            { name: "appSettings", page: "connectors" },
            { name: "connector", connectorId },
          ]
        : [{ name: "appSettings", page: "connectors" }];
    });
    updateToast(message, signin === "ready");
  }

  function replaceConnector(connector: ApiConnector): void {
    setState((draft) => {
      const existing = draft.connectors ?? [];
      const index = existing.findIndex((candidate) => candidate.id === connector.id);
      if (index === -1) draft.connectors = [...existing, connector];
      else draft.connectors = existing.map((candidate, at) => (at === index ? connector : candidate));
    });
  }

  function summarizeProviderConnector(
    connector: ApiConnector,
    providerId: keyof typeof MCP_SETUP_PROVIDERS,
  ): ProviderConnectorSummary {
    return {
      id: connector.id,
      name: connector.name,
      host: MCP_SETUP_PROVIDERS[providerId].host,
      updatedAt: typeof connector.updatedAt === "number" ? connector.updatedAt : null,
    };
  }

  function connectProviderResult(
    partial: Partial<ConnectProviderResult> = {},
  ): ConnectProviderResult {
    return {
      ok: false,
      failure: null,
      saved: false,
      needsConfirmation: false,
      existing: null,
      connectorId: null,
      name: null,
      host: null,
      toolCount: null,
      testError: null,
      enabledForBot: false,
      ...partial,
    };
  }

  /**
   * Orchestrates the typed provider secret flow entirely in the live client:
   * resolve the trusted catalog target, create or explicitly overwrite the
   * connector, test it and enable it for the active bot. The token is only
   * passed through to the connector write request; it is never written to
   * store state, toasts, events or error strings.
   */
  async function connectProvider(
    input: ConnectProviderInput,
    options?: { onProgress?: (stage: ConnectProviderStage) => void },
  ): Promise<ConnectProviderResult> {
    if (!isMcpSetupProviderId(input.provider)) {
      return connectProviderResult({ failure: "This connector provider is not supported." });
    }
    const providerId = input.provider;
    const provider = MCP_SETUP_PROVIDERS[providerId];
    const rawInput = typeof input.token === "string" ? input.token : "";
    const secret = rawInput.trim();
    const redact = (message: string): string => {
      let safe = message;
      for (const value of [rawInput, secret]) {
        if (value) safe = safe.split(value).join("[redacted]");
      }
      return safe;
    };
    const notify = (stage: ConnectProviderStage): void => {
      try {
        options?.onProgress?.(stage);
      } catch {
        // A progress callback must never interrupt saving.
      }
    };
    const failure = (
      message: string,
      extra: Partial<ConnectProviderResult> = {},
    ): ConnectProviderResult => connectProviderResult({ failure: redact(message), ...extra });
    const missingToken = (extra: Partial<ConnectProviderResult> = {}) =>
      failure(`Enter your ${provider.name} access token.`, extra);

    try {
      const listed = await transport.getConnectors();
      setState((draft) => {
        draft.connectors = listed.connectors;
      });

      const matches = listed.connectors.filter((candidate) =>
        connectorMatchesMcpProvider(candidate.url, providerId),
      );
      let target: ApiConnector | null = null;
      if (input.connectorId) {
        target =
          listed.connectors.find((candidate) => candidate.id === input.connectorId) ?? null;
        if (!target || !connectorMatchesMcpProvider(target.url, providerId)) {
          return failure("The saved connector could not be found for this provider.");
        }
        if (secret && !input.confirmOverwrite) {
          return connectProviderResult({
            failure: "Confirm replacing the saved token first.",
            needsConfirmation: true,
            existing: summarizeProviderConnector(target, providerId),
          });
        }
      } else if (matches.length > 0) {
        const existing = matches[0]!;
        if (!secret) return missingToken({ existing: summarizeProviderConnector(existing, providerId) });
        if (!input.confirmOverwrite) {
          return connectProviderResult({
            failure: "Confirm replacing the saved token first.",
            needsConfirmation: true,
            existing: summarizeProviderConnector(existing, providerId),
          });
        }
        target = existing;
      } else if (!secret) {
        return missingToken();
      }

      let enabledForBot = false;
      if (secret) {
        notify("saving");
        try {
          if (target) {
            const patch = {
              url: provider.url,
              authKind: provider.authKind,
              token: secret,
              enableBotId: input.botId,
            };
            const result = await withAccessProof(
              { kind: "connector-update", connectorId: target.id, ...patch },
              (proof) => transport.updateConnector(target!.id, patch, proof),
            );
            replaceConnector(result.connector);
            target = result.connector;
          } else {
            const payload = {
              name: provider.name,
              url: provider.url,
              authKind: provider.authKind,
              token: secret,
              enableBotId: input.botId,
            };
            const result = await withAccessProof(
              { kind: "connector-create", ...payload },
              (proof) => transport.createConnector(payload, proof),
            );
            replaceConnector(result.connector);
            target = result.connector;
          }
          enabledForBot =
            target.bots.find((entry) => entry.botId === input.botId)?.enabled ?? false;
        } catch (error) {
          if (wasCancelled(error)) {
            return connectProviderResult({ failure: null, cancelled: true });
          }
          if (handleAuthError(error)) {
            return failure("Signed out.");
          }
          return failure(redact(accessChangeErrorMessage(error, "Could not save the connector.")));
        }
        notify("saved");
      }

      if (!target) return missingToken();
      const connectorId = target.id;
      const connectorName = target.name || provider.name;
      const base = {
        saved: true,
        connectorId,
        name: connectorName,
        host: provider.host,
      };

      notify("testing");
      let tested = target;
      let testError: string | null = null;
      try {
        const result = await transport.testConnector(connectorId);
        replaceConnector(result.connector);
        tested = result.connector;
        if (tested.status !== "ready") {
          testError = tested.lastError ?? "GitHub MCP did not become ready.";
        }
      } catch (error) {
        if (handleAuthError(error)) {
          return connectProviderResult({ ...base, failure: "Signed out." });
        }
        testError = redact(
          error instanceof Error && error.message
            ? error.message
            : "Could not test the GitHub connection.",
        );
      }

      let enabledConnector = tested;
      if (!enabledForBot) {
        notify("enabling");
        try {
          const result = await withAccessProof(
            { kind: "connector-bot-enable", connectorId, botId: input.botId },
            (proof) => transport.setConnectorBotEnabled(connectorId, input.botId, true, proof),
          );
          replaceConnector(result.connector);
          enabledConnector = result.connector;
        } catch (error) {
          if (wasCancelled(error)) {
            return connectProviderResult({
              ...base,
              failure: null,
              cancelled: true,
              toolCount: tested.tools.length,
              testError,
              enabledForBot: false,
            });
          }
          if (handleAuthError(error)) {
            return connectProviderResult({ ...base, failure: "Signed out.", testError, toolCount: tested.tools.length });
          }
          const message = redact(
            accessChangeErrorMessage(error, "Could not enable GitHub for this bot."),
          );
          return connectProviderResult({
            ...base,
            failure: message,
            toolCount: tested.tools.length,
            testError,
            enabledForBot: false,
          });
        }
      }
      const toolCount =
        enabledConnector.tools.length > 0 ? enabledConnector.tools.length : tested.tools.length;
      if (testError) {
        return connectProviderResult({
          ...base,
          failure: testError,
          toolCount,
          testError,
          enabledForBot: true,
        });
      }
      return connectProviderResult({
        ...base,
        ok: true,
        toolCount,
        enabledForBot: true,
      });
    } catch (error) {
      if (handleAuthError(error)) return failure("Signed out.");
      const message =
        error instanceof Error && error.message
          ? error.message
          : "Could not save the GitHub connector.";
      return failure(message);
    }
  }

  function restoreUploadedAttachments(
    session: Session,
    attachments: readonly ApiAttachment[] | undefined,
  ): void {
    if (!attachments?.length) return;
    const existing = session.pendingAttachments ?? [];
    const known = new Set(existing.map((item) => item.attachment?.id).filter(Boolean));
    const restored: PendingAttachment[] = [];
    for (const attachment of attachments) {
      if (known.has(attachment.id)) continue;
      restored.push({
        localId: randomId(),
        name: attachment.name,
        mimeType: attachment.mimeType,
        size: attachment.size,
        kind: attachment.kind,
        status: "uploaded",
        attachment,
      });
    }
    if (restored.length > 0) {
      session.pendingAttachments = [...existing, ...restored];
    }
  }

  async function uploadPendingAttachment(
    botId: string,
    sessionId: string,
    localId: string,
    fileOverride?: File,
  ): Promise<void> {
    const file = fileOverride ?? pendingFiles.get(localId);
    if (!file) return;
    const current = state.sessions
      .find((candidate) => candidate.id === sessionId)
      ?.pendingAttachments?.find((item) => item.localId === localId);
    if (!current) return;
    setState((draft) => {
      const session = draft.sessions.find((candidate) => candidate.id === sessionId);
      const item = session?.pendingAttachments?.find((candidate) => candidate.localId === localId);
      if (!session || !item) return;
      item.status = "uploading";
      delete item.error;
      session.attachmentError = null;
    });
    try {
      const data = await blobToBase64(file);
      const result = await transport.uploadAttachment(botId, {
        sessionId,
        name: current.name,
        mimeType: current.mimeType,
        kind: current.kind,
        data,
      });
      pendingFiles.delete(localId);
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        const item = session?.pendingAttachments?.find((candidate) => candidate.localId === localId);
        if (!session || !item) return;
        item.status = "uploaded";
        item.attachment = result.attachment;
        delete item.error;
        session.attachmentError = null;
      });
    } catch (error) {
      if (handleAuthError(error)) return;
      const message = error instanceof Error && error.message
        ? error.message
        : "Could not upload the attachment.";
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        const item = session?.pendingAttachments?.find((candidate) => candidate.localId === localId);
        if (!session || !item) return;
        item.status = "error";
        item.error = message;
        session.attachmentError = message;
      });
    }
  }

  function attachFilesToSession(sessionId: string, files: File[]): void {
    const session = state.sessions.find((candidate) => candidate.id === sessionId);
    if (!session || files.length === 0) return;
    const existing = session.pendingAttachments ?? [];
    let totalBytes = existing.reduce((sum, item) => sum + item.size, 0);
    const accepted: PendingAttachment[] = [];
    const errors: string[] = [];
    for (const file of files) {
      const problem = attachmentProblem(file, {
        count: existing.length + accepted.length,
        bytes: totalBytes,
      });
      if (problem) {
        errors.push(problem);
        continue;
      }
      const localId = randomId();
      const kind = attachmentKindForFile(file);
      const mimeType = inferredMimeForFile(file);
      const previewUrl =
        kind === "image" &&
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
          ? URL.createObjectURL(file)
          : undefined;
      pendingFiles.set(localId, file);
      accepted.push({
        localId,
        name: file.name.trim() || "attachment",
        mimeType,
        size: file.size,
        kind,
        ...(previewUrl ? { previewUrl } : {}),
        status: "uploading",
      });
      totalBytes += file.size;
    }
    if (accepted.length === 0 && errors.length === 0) return;
    setState((draft) => {
      const current = draft.sessions.find((candidate) => candidate.id === sessionId);
      if (!current) return;
      current.pendingAttachments = [...(current.pendingAttachments ?? []), ...accepted];
      current.attachmentError = errors.length > 0 ? errors.join(" ") : null;
    });
    for (const item of accepted) {
      void uploadPendingAttachment(session.botId, sessionId, item.localId);
    }
  }

  function removePendingAttachmentFromSession(sessionId: string, localId: string): void {
    const session = state.sessions.find((candidate) => candidate.id === sessionId);
    const item = session?.pendingAttachments?.find((candidate) => candidate.localId === localId);
    if (item?.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(item.previewUrl);
    }
    pendingFiles.delete(localId);
    setState((draft) => {
      const current = draft.sessions.find((candidate) => candidate.id === sessionId);
      if (!current) return;
      current.pendingAttachments = (current.pendingAttachments ?? []).filter(
        (candidate) => candidate.localId !== localId,
      );
      if (current.pendingAttachments.length === 0) current.attachmentError = null;
    });
  }

  function retryPendingAttachmentUpload(sessionId: string, localId: string): void {
    const session = state.sessions.find((candidate) => candidate.id === sessionId);
    const item = session?.pendingAttachments?.find((candidate) => candidate.localId === localId);
    if (!session || !item || item.status !== "error") return;
    const file = pendingFiles.get(localId);
    if (file) void uploadPendingAttachment(session.botId, sessionId, localId, file);
  }

  function handleSendResult(
    botId: string,
    sessionId: string,
    result: ApiSendMessageResult | ApiSendResult,
    sentText: string,
    clientId: string,
    sentAttachments?: ApiAttachment[],
    reuseAttachmentMessageId?: string,
  ): void {
    setState((draft) => {
      const session = ensureSession(draft, botId, sessionId);
      session.sending = false;
      delete session.queuedRetry;
      if (result.accepted) {
        session.blocked = false;
        delete session.blockedResult;
        if ("queued" in result && result.queued) {
          discardOptimisticMessage(session, clientId);
          const existing = session.queuedMessages ?? [];
          const index = existing.findIndex(
            (item) => item.id === clientId || item.id === result.queuedMessage.id,
          );
          if (index === -1) {
            session.queuedMessages = [...existing, result.queuedMessage];
          } else {
            const next = existing.slice();
            next[index] = result.queuedMessage;
            session.queuedMessages = next;
          }
          return;
        }
        if (session.queuedMessages?.some((item) => item.id === clientId || item.id === result.message.id)) {
          session.queuedMessages = session.queuedMessages.filter(
            (item) => item.id !== clientId && item.id !== result.message.id,
          );
        }
        const message = mapApiMessage(result.message);
        if (!message.id) message.id = clientId;
        // The optimistic bubble already holds the client id. A Hub that
        // echoes a different id must not leave both behind.
        if (message.id !== clientId) discardOptimisticMessage(session, clientId);
        upsertMessage(session, message);
        if (session.title === "New chat") {
          const title = (sentText || sentAttachments?.[0]?.name || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 60);
          if (title) session.title = title;
        }
        // The composer was cleared when the send started; do not clear it
        // again here or a draft typed during the round trip would be lost.
        if (!finishedRunIds.has(result.run.id)) {
          session.streamRunId = result.run.id;
          session.run = mapApiRun(result.run, session.run);
          syncBotRun(draft, botId);
        }
      } else {
        session.blocked = true;
        session.blockedResult = result.blocked;
        const reason = result.blocked.message || result.blocked.reason || "Message was not sent.";
        const pending = pendingSends.get(sessionId);
        markFailed(
          session,
          pending?.clientId === clientId
            ? pending
            : {
                clientId,
                text: sentText,
                createdAt: now(),
                ...(sentAttachments?.length ? { attachments: sentAttachments } : {}),
                ...(reuseAttachmentMessageId ? { reuseAttachmentMessageId } : {}),
              },
          reason,
        );
        if (session.queuedMessages?.some((item) => item.id === clientId)) {
          session.queuedMessages = session.queuedMessages.filter((item) => item.id !== clientId);
        }
        if (result.blocked.reason === "bot_busy" && result.blocked.activeRun) {
          session.run = mapApiRun(result.blocked.activeRun, session.run);
          syncBotRun(draft, botId);
        }
      }
    });
  }

  function rollbackInterruptQueue(
    botId: string,
    sessionId: string,
    items: readonly ApiQueuedMessage[],
    previousRun: NonNullable<Session["run"]> | null,
    options: { restoreQueue: boolean; blocked?: ApiSendRefused["blocked"]; toast?: string },
  ): void {
    setState((draft) => {
      const session = draft.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return;
      session.sending = false;
      for (const item of items) discardOptimisticMessage(session, item.id);
      if (options.restoreQueue) {
        const current = session.queuedMessages ?? [];
        const restoredIds = new Set(items.map((item) => item.id));
        session.queuedMessages = [
          ...items,
          ...current.filter((item) => !restoredIds.has(item.id)),
        ];
      }
      if (
        previousRun &&
        session.run &&
        session.run.id === previousRun.id &&
        session.run.status === "stopping"
      ) {
        session.run = previousRun;
        syncBotRun(draft, botId);
      }
      if (options.blocked) {
        session.blocked = true;
        session.blockedResult = options.blocked;
      }
    });
    if (options.toast) updateToast(options.toast);
  }

  function handleInterruptQueueResult(
    botId: string,
    sessionId: string,
    result: ApiInterruptQueueResult,
    items: readonly ApiQueuedMessage[],
    previousRun: NonNullable<Session["run"]> | null,
  ): void {
    if (!result.accepted) {
      rollbackInterruptQueue(botId, sessionId, items, previousRun, {
        // invalid_request means the Hub no longer had those rows (for example
        // a double click). Other refusals left the queue untouched.
        restoreQueue: result.blocked.reason !== "invalid_request",
        blocked: result.blocked,
      });
      return;
    }
    setState((draft) => {
      const session = ensureSession(draft, botId, sessionId);
      session.sending = false;
      session.blocked = false;
      delete session.blockedResult;
      const flushedIds = new Set(items.map((item) => item.id));
      if (session.queuedMessages?.length) {
        session.queuedMessages = session.queuedMessages.filter((item) => !flushedIds.has(item.id));
      }
      const returned = new Set<string>();
      result.messages.forEach((raw, index) => {
        const message = mapApiMessage(raw);
        const expected = items[index];
        if (expected && message.id !== expected.id) discardOptimisticMessage(session, expected.id);
        if (!message.id && expected) message.id = expected.id;
        if (message.id) returned.add(message.id);
        upsertMessage(session, message);
      });
      for (const item of items) {
        if (!returned.has(item.id)) discardOptimisticMessage(session, item.id);
      }
      if (session.title === "New chat" && items[0]) {
        const title = (items[0].text || items[0].attachments?.[0]?.name || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60);
        if (title) session.title = title;
      }
      if (!finishedRunIds.has(result.run.id)) {
        session.streamRunId = result.run.id;
        session.run = mapApiRun(result.run, session.run);
        syncBotRun(draft, botId);
      }
    });
  }

  async function queueToSession(
    botId: string,
    sessionId: string,
    rawText: string,
    attachments?: ApiAttachment[],
    clientIdOverride?: string,
    preserveComposer = false,
  ): Promise<void> {
    const text = rawText.trim();
    if (!text && !attachments?.length) return;
    if (state.auth === "signin") return;
    const submittedDraft = preserveComposer ? "" : (drafts[sessionId] ?? "");
    const submittedEpoch = draftsEpoch;
    const submittedComposerDraft =
      !preserveComposer && submittedDraft !== "" && text === submittedDraft.trim();
    const clearComposer =
      !preserveComposer && (submittedDraft === "" || submittedComposerDraft);
    const clientId = clientIdOverride ?? randomId();
    const createdAt = now();
    const optimistic: ApiQueuedMessage = {
      id: clientId,
      sessionId,
      text,
      ...(attachments?.length ? { attachments } : {}),
      createdAt,
    };
    let sessionQueue = pendingQueues.get(sessionId);
    if (!sessionQueue) {
      sessionQueue = new Map();
      pendingQueues.set(sessionId, sessionQueue);
    }
    sessionQueue.set(clientId, optimistic);
    const clearedPending = clearComposer
      ? (state.sessions.find((candidate) => candidate.id === sessionId)?.pendingAttachments ?? [])
      : [];
    setState((draft) => {
      const session = ensureSession(draft, botId, sessionId);
      const existing = session.queuedMessages ?? [];
      if (!existing.some((item) => item.id === clientId)) {
        session.queuedMessages = [...existing, optimistic];
      }
      if (clearComposer) {
        session.draft = "";
        session.pendingAttachments = [];
        session.attachmentError = null;
        delete session.queuedRetry;
      }
    });
    for (const item of clearedPending) {
      if (item.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(item.previewUrl);
      }
    }
    if (submittedComposerDraft) {
      clearSubmittedDraft(sessionId, submittedDraft, submittedEpoch);
    }
    try {
      const result = await transport.sendMessage(botId, sessionId, {
        text,
        ...(attachments?.length
          ? { attachmentIds: attachments.map((item) => item.id) }
          : {}),
        clientId,
        timeZone: timeZone(),
        mode: "queue",
      });
      pendingQueues.get(sessionId)?.delete(clientId);
      if (pendingQueues.get(sessionId)?.size === 0) pendingQueues.delete(sessionId);
      handleSendResult(botId, sessionId, result, text, clientId, attachments);
    } catch (error) {
      pendingQueues.get(sessionId)?.delete(clientId);
      if (pendingQueues.get(sessionId)?.size === 0) pendingQueues.delete(sessionId);
      if (handleAuthError(error)) return;
      let removedQueued = false;
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!session) return;
        const had = session.queuedMessages?.some((item) => item.id === clientId) ?? false;
        if (had) {
          removedQueued = true;
          session.queuedMessages = (session.queuedMessages ?? []).filter(
            (item) => item.id !== clientId,
          );
        }
      });
      if (removedQueued && clearComposer) {
        const currentSession = state.sessions.find((candidate) => candidate.id === sessionId);
        const slotEmpty = !(currentSession?.draft ?? "");
        const restored = slotEmpty
          ? restoreSubmittedDraft(sessionId, text, submittedEpoch)
          : false;
        if (restored) {
          setState((draft) => {
            const session = draft.sessions.find((candidate) => candidate.id === sessionId);
            if (!session) return;
            restoreUploadedAttachments(session, attachments);
            session.queuedRetry = {
              clientId,
              text,
              attachmentIds: (attachments ?? []).map((item) => item.id),
            };
          });
        }
      }
      updateToast(error instanceof Error ? error.message : "Could not queue. Your draft is kept.");
    }
  }

  async function sendToSession(
    botId: string,
    sessionId: string,
    input: string | Message,
    mode?: ApiSendMode,
    explicitAttachments?: ApiAttachment[],
    clientIdOverride?: string,
    preserveComposer = false,
  ): Promise<void> {
    if (typeof input === "string" && mode === "queue") {
      await queueToSession(
        botId,
        sessionId,
        input,
        explicitAttachments,
        clientIdOverride,
        preserveComposer,
      );
      return;
    }
    const retry = typeof input === "string" ? undefined : input;
    const text = typeof input === "string" ? input.trim() : input.text;
    const attachments = (retry?.attachments ?? explicitAttachments ?? []).filter(
      (item) => item.id,
    );
    if (!text && attachments.length === 0) return;
    if (state.auth === "signin") return;
    if (pendingSends.has(sessionId)) return;
    const submittedDraft = retry || preserveComposer ? "" : (drafts[sessionId] ?? "");
    const submittedEpoch = draftsEpoch;
    const submittedComposerDraft =
      !retry && !preserveComposer && submittedDraft !== "" && text === submittedDraft.trim();
    const clearComposer =
      !retry && !preserveComposer && (submittedDraft === "" || submittedComposerDraft);
    const clientId = retry?.id ?? clientIdOverride ?? randomId();
    const pending: PendingSend = {
      clientId,
      text,
      createdAt: retry?.createdAt ?? now(),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(retry?.reuseAttachmentMessageId
        ? { reuseAttachmentMessageId: retry.reuseAttachmentMessageId }
        : {}),
    };
    pendingSends.set(sessionId, pending);
    // This try replaces the one that failed, so its message no longer applies.
    if (sendProblem !== null && state.toast === sendProblem) updateToast(null);
    sendProblem = null;
    const clearedPending = clearComposer
      ? (state.sessions.find((candidate) => candidate.id === sessionId)?.pendingAttachments ?? [])
      : [];
    // Atomic send: the thread entry and the cleared composer are one state
    // update, so nothing on screen waits for the Hub round trip. The Hub uses
    // the client id as the message id, so its echo and the acceptance response
    // reconcile onto this bubble instead of adding a duplicate.
    setState((draft) => {
      const session = ensureSession(draft, botId, sessionId);
      session.sending = true;
      if (mode === "interrupt" && session.run) {
        session.run = { ...session.run, status: "stopping", title: "Stopping…" };
        syncBotRun(draft, botId);
      }
      markSending(session, pending);
      if (retry) return;
      if (clearComposer) {
        session.draft = "";
        session.pendingAttachments = [];
        session.attachmentError = null;
      }
      if (session.title === "New chat") {
        const title = (text || attachments[0]?.name || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60);
        if (title) session.title = title;
      }
    });
    if (submittedComposerDraft) {
      clearSubmittedDraft(sessionId, submittedDraft, submittedEpoch);
    }
    if (clearComposer) {
      for (const item of clearedPending) {
        if (item.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
    }
    await deliverSend(botId, sessionId, pending, mode);
  }

  async function deliverSend(
    botId: string,
    sessionId: string,
    pending: PendingSend,
    mode?: ApiSendMode,
  ): Promise<void> {
    const { text, clientId, attachments, reuseAttachmentMessageId } = pending;
    await deliverPending(botId, sessionId, pending, "Could not send.", () =>
      transport.sendMessage(botId, sessionId, {
        text,
        ...(reuseAttachmentMessageId
          ? { reuseAttachmentMessageId }
          : attachments?.length
            ? { attachmentIds: attachments.map((item) => item.id) }
            : {}),
        clientId,
        timeZone: timeZone(),
        ...(mode ? { mode } : {}),
      }),
    );
  }

  /** Settles an optimistic bubble with the Hub's answer, or marks it failed. */
  async function deliverPending(
    botId: string,
    sessionId: string,
    pending: PendingSend,
    fallback: string,
    request: () => Promise<ApiSendMessageResult | ApiSendResult>,
  ): Promise<void> {
    try {
      const result = await request();
      handleSendResult(
        botId,
        sessionId,
        result,
        pending.text,
        pending.clientId,
        pending.attachments,
        pending.reuseAttachmentMessageId,
      );
    } catch (error) {
      if (handleAuthError(error)) return;
      const reason = (error instanceof Error && error.message) || fallback;
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!session) return;
        session.sending = false;
        markFailed(session, pending, reason);
      });
      sendProblem = reason;
      updateToast(sendProblem);
    } finally {
      pendingSends.delete(sessionId);
    }
  }

  async function clickReplyInSession(
    botId: string,
    sessionId: string,
    replyClick: ReplyClickTarget,
    rawText: string,
    retry?: { clientId: string; createdAt: number },
  ): Promise<void> {
    const text = rawText.trim();
    if (!text) return;
    if (state.auth === "signin") return;
    if (pendingSends.has(sessionId)) return;
    const pending: PendingSend = {
      clientId: retry?.clientId ?? randomId(),
      text,
      createdAt: retry?.createdAt ?? now(),
      replyClick,
    };
    pendingSends.set(sessionId, pending);
    if (sendProblem !== null && state.toast === sendProblem) updateToast(null);
    sendProblem = null;
    setState((draft) => {
      const session = ensureSession(draft, botId, sessionId);
      session.sending = true;
      markSending(session, pending);
    });
    await deliverPending(botId, sessionId, pending, "Could not send that reply.", () =>
      transport.clickReply(
        botId,
        sessionId,
        replyClick.messageId,
        replyClick.elementId,
        replyClick.blockId,
        replyClick.option,
        pending.clientId,
      ),
    );
  }

  /** A refused form is reported to the form itself, which keeps its values. */
  async function submitFormInSession(
    botId: string,
    sessionId: string,
    messageId: string,
    body: ApiFormSubmitRequest,
  ): Promise<FormSubmitResult> {
    try {
      const result = await transport.submitForm(botId, sessionId, messageId, body);
      if (!result.accepted) {
        const { message, recovery } = result.blocked;
        return { ok: false, message: [message, recovery].filter(Boolean).join(" ") };
      }
      handleSendResult(
        botId,
        sessionId,
        result,
        result.message.text,
        result.message.id,
        result.message.attachments,
      );
      return { ok: true };
    } catch (error) {
      if (handleAuthError(error)) return { ok: false, message: "Sign in again to send this." };
      return {
        ok: false,
        message: error instanceof Error ? error.message : "Could not send the form.",
      };
    }
  }

  async function updateBotPatch(
    botId: string,
    patch: Parameters<LiveTransport["updateBot"]>[1],
  ): Promise<ApiBot | null> {
    try {
      const result = await transport.updateBot(botId, patch);
      return result.bot;
    } catch (error) {
      if (handleAuthError(error)) return null;
      updateToast(error instanceof Error ? error.message : "Could not save the change.");
      return null;
    }
  }

  function chooseComputer(botId: string, choice: ComputerChoice): void {
    const bot = state.bots.find((candidate) => candidate.id === botId);
    if (!bot) return;
    if (choice.kind === "machine") {
      const machine = state.machines.find((candidate) => candidate.id === choice.machineId);
      if (!machine) return;
      if (machine.botAccess !== null && !machine.botAccess.includes(botId)) return;
    }
    const previousMode = bot.computerMode;
    const previousPin = bot.pin;
    const requestSeq = (computerChoiceSeqByBot.get(botId) ?? 0) + 1;
    computerChoiceSeqByBot.set(botId, requestSeq);
    const patch: Parameters<LiveTransport["updateBot"]>[1] =
      choice.kind === "none"
        ? { computerMode: "none", pinnedMachineId: null }
        : choice.kind === "auto"
          ? { computerMode: "auto", pinnedMachineId: null }
          : { computerMode: "auto", pinnedMachineId: choice.machineId };
    const nextMode = patch.computerMode ?? "auto";
    const nextPin = patch.pinnedMachineId ?? null;
    setState((draft) => {
      const target = draft.bots.find((candidate) => candidate.id === botId);
      if (!target) return;
      target.computerMode = nextMode;
      target.pin = nextPin;
    });
    void updateBotPatch(botId, patch).then((updated) => {
      if (computerChoiceSeqByBot.get(botId) !== requestSeq) return;
      if (!updated) {
        setState((draft) => {
          const target = draft.bots.find((candidate) => candidate.id === botId);
          if (!target) return;
          target.computerMode = previousMode;
          target.pin = previousPin;
        });
        return;
      }
      setState((draft) => {
        const target = draft.bots.find((candidate) => candidate.id === botId);
        if (!target) return;
        target.computerMode = updated.computerMode ?? "auto";
        target.pin = updated.pinnedMachineId;
      });
    });
  }

  /** Cancels or restores a one-time task. Returns an error to show, or null. */
  async function taskAction(
    request: Promise<{ routine: ApiRoutine }>,
    fallback: string,
  ): Promise<string | null> {
    try {
      const { routine } = await request;
      setState((draft) => upsertRoutine(draft, routine));
      return null;
    } catch (error) {
      if (handleAuthError(error)) return "Signed out.";
      return error instanceof Error ? error.message : fallback;
    }
  }

  function archiveError(error: unknown, fallback: string): string {
    if (handleAuthError(error)) return "Signed out.";
    return error instanceof Error ? error.message : fallback;
  }

  const actions: AppActions = {
    selectSession(sessionId) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return;
      const previousActiveBotId = state.activeBotId;
      const previousOpenId = state.openSessionByBot[session.botId];
      const currentTime = now();
      setState((draft) => {
        const target = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!target) return;
        const maxOpened = draft.sessions.reduce(
          (max, candidate) => Math.max(max, candidate.lastOpenedAt),
          0,
        );
        target.lastOpenedAt = Math.max(currentTime, maxOpened + 1);
        draft.activeBotId = target.botId;
        draft.openSessionByBot[target.botId] = target.id;
        draft.deckOpen = false;
        if (draft.modalStack.at(-1)?.name === "bots") {
          draft.modalStack = [];
        }
      });
      // Opening or switching to a chat refreshes its limited agent-activity
      // snapshot once after any history; live updates then arrive as
      // agent.activity events.
      const switched = previousActiveBotId !== session.botId || previousOpenId !== session.id;
      if (cacheReadOnlyView()) {
        // Preview navigation only reads IDB; no network, activity or presence.
        if (!session.loaded) void loadCachedSessionPreview(session.id);
        return;
      }
      const needsHistory = sessionNeedsFreshHistory(session);
      if (switched) {
        void openSessionData(session.botId, session.id, needsHistory);
      } else if (needsHistory) {
        void loadHistory(session.botId, session.id);
      }
      if (previousActiveBotId !== session.botId) {
        void loadMemories(session.botId);
      }
    },

    /** Load the next older history page for this chat (P1-3 `before` keyset). */
    loadOlderHistory(sessionId) {
      void loadOlderHistory(sessionId);
    },

    selectBotTopSession(botId) {
      const sessions = state.sessions
        .filter((session) => session.botId === botId)
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
      const preferredId = state.openSessionByBot[botId];
      const preferred = preferredId
        ? sessions.find((session) => session.id === preferredId)
        : undefined;
      const top = preferred ?? sessions[0];
      if (top) actions.selectSession(top.id);
    },

    setDraft(sessionId, draftText) {
      const synced = setDraftValue(sessionId, draftText);
      if (!synced) {
        setState((draft) => {
          const session = draft.sessions.find((candidate) => candidate.id === sessionId);
          if (session) session.draft = draftText;
        });
      }
    },

    toggleSessions(botId) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (bot) bot.expanded = !bot.expanded;
      });
    },

    sendMessage(rawText, explicitSessionId, mode) {
      const text = rawText.trim();
      const bot = state.bots.find((candidate) => candidate.id === state.activeBotId);
      if (!bot) return;
      const session = explicitSessionId
        ? state.sessions.find((candidate) => candidate.id === explicitSessionId)
        : state.sessions.find((candidate) => candidate.id === state.openSessionByBot[bot.id]);
      if (!session) return;
      const currentDraft = drafts[session.id] ?? session.draft ?? "";
      // Only a submission of the composer's own contents consumes its pending
      // attachments and clears it. A suggested/programmatic reply sent while
      // the composer is empty (or holds different text) leaves them untouched.
      const submittingComposer = text === currentDraft.trim();
      const pending = submittingComposer ? (session.pendingAttachments ?? []) : [];
      const notReady = pending.filter((item) => item.status !== "uploaded" || !item.attachment);
      if (notReady.length > 0) {
        if (notReady.some((item) => item.status === "error")) {
          updateToast("Remove or retry failed attachments before sending.");
        }
        return;
      }
      const attachments = pending
        .map((item) => item.attachment)
        .filter((item): item is ApiAttachment => item !== undefined);
      if (!text && attachments.length === 0) return;
      if (mode !== "queue" && (session.sending || pendingSends.has(session.id))) return;
      const queuedRetry = submittingComposer ? session.queuedRetry : undefined;
      const attachmentIds = attachments.map((item) => item.id);
      const clientIdOverride =
        queuedRetry &&
        queuedRetry.text === text &&
        sameAttachmentIds(queuedRetry.attachmentIds, attachmentIds)
          ? queuedRetry.clientId
          : undefined;
      void sendToSession(
        session.botId,
        session.id,
        rawText,
        mode,
        attachments,
        clientIdOverride,
        !submittingComposer,
      );
    },

    attachFiles(sessionId, files) {
      attachFilesToSession(sessionId, files);
    },

    removePendingAttachment(sessionId, localId) {
      removePendingAttachmentFromSession(sessionId, localId);
    },

    retryPendingAttachment(sessionId, localId) {
      retryPendingAttachmentUpload(sessionId, localId);
    },

    removeQueuedMessage(sessionId, id) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return;
      const previous = (session.queuedMessages ?? []).slice();
      setState((draft) => {
        const current = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!current?.queuedMessages) return;
        current.queuedMessages = current.queuedMessages.filter((item) => item.id !== id);
      });
      void transport
        .removeQueuedMessage(session.botId, sessionId, id)
        .then((res) => {
          setState((draft) => {
            const current = draft.sessions.find((candidate) => candidate.id === sessionId);
            if (current) current.queuedMessages = res.queuedMessages.slice();
          });
        })
        .catch((error) => {
          if (handleAuthError(error)) return;
          setState((draft) => {
            const current = draft.sessions.find((candidate) => candidate.id === sessionId);
            if (current) current.queuedMessages = previous;
          });
          updateToast("Could not remove the queued message.");
        });
    },

    clearQueuedMessages(sessionId) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return;
      const previous = (session.queuedMessages ?? []).slice();
      setState((draft) => {
        const current = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (current) current.queuedMessages = [];
      });
      void transport
        .clearQueuedMessages(session.botId, sessionId)
        .then((res) => {
          setState((draft) => {
            const current = draft.sessions.find((candidate) => candidate.id === sessionId);
            if (current) current.queuedMessages = res.queuedMessages.slice();
          });
        })
        .catch((error) => {
          if (handleAuthError(error)) return;
          setState((draft) => {
            const current = draft.sessions.find((candidate) => candidate.id === sessionId);
            if (current) current.queuedMessages = previous;
          });
          updateToast("Could not clear queued messages.");
        });
    },

    dispatchQueuedMessage(sessionId, id) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      const item = session?.queuedMessages?.find((candidate) => candidate.id === id);
      if (!session || !item || session.sending || pendingSends.has(sessionId)) return;
      const botId = session.botId;
      const previous = (session.queuedMessages ?? []).slice();
      pendingSends.set(sessionId, {
        clientId: item.id,
        text: item.text,
        createdAt: item.createdAt,
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      });
      setState((draft) => {
        const current = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!current) return;
        current.sending = true;
        current.queuedMessages = (current.queuedMessages ?? []).filter((candidate) => candidate.id !== id);
        if (current.run) {
          current.run = { ...current.run, status: "stopping", title: "Stopping…" };
          syncBotRun(draft, botId);
        }
      });
      void transport
        .dispatchQueuedMessage(botId, sessionId, id)
        .then((result) => {
          if (result.accepted) {
            handleSendResult(botId, sessionId, result, item.text, item.id, item.attachments);
          } else {
            setState((draft) => {
              const current = draft.sessions.find((candidate) => candidate.id === sessionId);
              if (!current) return;
              current.sending = false;
              current.blocked = true;
              current.blockedResult = result.blocked;
              if (result.blocked.reason !== "invalid_request") {
                current.queuedMessages = previous;
              }
            });
          }
        })
        .catch((error) => {
          if (handleAuthError(error)) return;
          setState((draft) => {
            const current = draft.sessions.find((candidate) => candidate.id === sessionId);
            if (!current) return;
            current.sending = false;
            current.queuedMessages = previous;
          });
          updateToast(error instanceof Error ? error.message : "Could not send queued message.");
        })
        .finally(() => {
          pendingSends.delete(sessionId);
        });
    },

    interruptQueuedMessages(sessionId) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      const items = (session?.queuedMessages ?? []).slice();
      if (!session || items.length === 0) return;
      if (session.sending || pendingSends.has(sessionId)) return;
      const botId = session.botId;
      const previousRun = session.run ?? null;
      pendingSends.set(sessionId, {
        clientId: items[0]!.id,
        text: items[0]!.text,
        createdAt: items[0]!.createdAt,
        ...(items[0]!.attachments?.length ? { attachments: items[0]!.attachments } : {}),
      });
      const flushedIds = new Set(items.map((item) => item.id));
      setState((draft) => {
        const current = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!current) return;
        current.sending = true;
        current.queuedMessages = (current.queuedMessages ?? []).filter(
          (item) => !flushedIds.has(item.id),
        );
        // Every flushed message shows as its own Sending bubble in FIFO order
        // while the old run stops and the new one starts.
        for (const item of items) {
          markSending(current, {
            clientId: item.id,
            text: item.text,
            createdAt: item.createdAt,
            ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          });
        }
        if (current.run) {
          current.run = { ...current.run, status: "stopping", title: "Stopping…" };
          syncBotRun(draft, botId);
        }
      });
      void transport
        .interruptQueuedMessages(botId, sessionId)
        .then((result) => {
          handleInterruptQueueResult(botId, sessionId, result, items, previousRun);
        })
        .catch((error) => {
          if (handleAuthError(error)) return;
          rollbackInterruptQueue(botId, sessionId, items, previousRun, {
            restoreQueue: true,
            toast:
              error instanceof Error && error.message
                ? error.message
                : "Could not send queued messages.",
          });
        })
        .finally(() => {
          pendingSends.delete(sessionId);
        });
    },

    retryMessage(sessionId, messageId) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      const message = session?.messages.find((candidate) => candidate.id === messageId);
      if (!session || !message || message.role !== "user") return;
      if (message.delivery === "sending") return;
      if (message.delivery === "failed" && message.replyClick) {
        void clickReplyInSession(session.botId, session.id, message.replyClick, message.text, {
          clientId: message.id,
          createdAt: message.createdAt,
        });
        return;
      }
      if (message.delivery === "failed") {
        void sendToSession(session.botId, session.id, message);
        return;
      }
      if (message.attachments?.length) {
        const retry: Message = {
          id: randomId(),
          role: "user",
          text: message.text,
          attachments: message.attachments,
          createdAt: now(),
          reuseAttachmentMessageId: message.id,
        };
        void sendToSession(session.botId, session.id, retry);
        return;
      }
      void sendToSession(
        session.botId,
        session.id,
        message.text,
        undefined,
        undefined,
        undefined,
        true,
      );
    },

    discardFailedMessage(sessionId, messageId) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      const message = session?.messages.find((candidate) => candidate.id === messageId);
      if (!session || !message || message.role !== "user" || message.delivery !== "failed") return;
      setState((draft) => {
        const current = draft.sessions.find((candidate) => candidate.id === sessionId);
        const index = current?.messages.findIndex(
          (candidate) =>
            candidate.id === messageId &&
            candidate.role === "user" &&
            candidate.delivery === "failed",
        ); // only a failed local bubble can be discarded
        if (current && index !== undefined && index >= 0) current.messages.splice(index, 1);
      });
      if (sendProblem !== null && state.toast === sendProblem) updateToast(null);
      sendProblem = null;
    },

    clickReply(sessionId, messageId, elementId, message, blockId, option) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return;
      const target: ReplyClickTarget = {
        messageId,
        elementId,
        ...(blockId ? { blockId } : {}),
        ...(option === undefined ? {} : { option }),
      };
      void clickReplyInSession(session.botId, session.id, target, message);
    },

    async submitForm(sessionId, messageId, body) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return { ok: false, message: "This chat is no longer open." };
      return submitFormInSession(session.botId, session.id, messageId, body);
    },

    pauseRun(target) {
      const session = runSessionForTarget(state, target);
      const run = session?.run;
      if (!session || !run) return;
      const sessionId = session.id;
      const botId = session.botId;
      if (run.live) {
        setState((draft) => {
          const current = draft.sessions.find((candidate) => candidate.id === sessionId);
          if (current?.run) {
            current.run = {
              ...current.run,
              ...pauseClock(current.run, serverNow(draft, now())),
              paused: true,
              status: "paused",
              title: "Paused",
            };
            syncBotRun(draft, botId);
          }
        });
        void transport.pause(botId, sessionId).catch((error) => {
          if (!handleAuthError(error)) updateToast("Could not pause the run.");
        });
        return;
      }
      // Demo runs are handled by the mock store.
    },

    resumeRun(target) {
      const session = runSessionForTarget(state, target);
      const run = session?.run;
      if (!session || !run) return;
      const sessionId = session.id;
      const botId = session.botId;
      if (run.live) {
        setState((draft) => {
          const current = draft.sessions.find((candidate) => candidate.id === sessionId);
          if (current?.run) {
            current.run = {
              ...current.run,
              ...resumeClock(current.run, serverNow(draft, now())),
              paused: false,
              status: "running",
              title: "Working",
            };
            syncBotRun(draft, botId);
          }
        });
        void transport.resume(botId, sessionId).catch((error) => {
          if (!handleAuthError(error)) updateToast("Could not resume the run.");
        });
      }
    },

    async agentControl(botId, callId, action) {
      if (!transport.agentControl) return { ok: false, error: "unsupported" };
      try {
        const result = await transport.agentControl(botId, callId, action);
        if (!result.ok) {
          updateToast(
            result.error === "call_not_active"
              ? "This agent call has already finished."
              : "Could not reach the agent.",
          );
        }
        return result;
      } catch (error) {
        if (!handleAuthError(error)) updateToast("Could not reach the agent.");
        return { ok: false, error: error instanceof Error ? error.message : "failed" };
      }
    },

    stopRun(target) {
      const session = runSessionForTarget(state, target);
      const run = session?.run;
      if (!session || !run) return;
      const sessionId = session.id;
      const botId = session.botId;
      if (run.live) {
        setState((draft) => {
          const current = draft.sessions.find((candidate) => candidate.id === sessionId);
          if (current?.run) {
            current.run = { ...current.run, status: "stopping", title: "Stopping…" };
            syncBotRun(draft, botId);
          }
        });
        void transport.stop(botId, sessionId).catch((error) => {
          if (!handleAuthError(error)) updateToast("Could not stop the run.");
        });
      }
    },

    togglePin(botId, machineId) {
      const bot = state.bots.find((candidate) => candidate.id === botId);
      const machine = state.machines.find((candidate) => candidate.id === machineId);
      if (!bot || !machine) return;
      if (machine.botAccess !== null && !machine.botAccess.includes(botId)) return;
      const wasPinned = bot.computerMode === "auto" && bot.pin === machineId;
      chooseComputer(
        botId,
        wasPinned ? { kind: "auto" } : { kind: "machine", machineId },
      );
    },

    chooseComputer,

    setTheme(botId, theme) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (bot) bot.theme = theme;
      });
      void updateBotPatch(botId, {
        themeColor: theme === "obsidian" ? "mint-deep" : theme,
        avatar: theme === "obsidian" ? "obsidian" : "auto",
      });
    },

    selectModel(botId, connectionId) {
      const connection = state.cloud[connectionId];
      if (!connection) return false;
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (!bot) return;
        bot.model = connectionId;
        bot.modelSet = true;
      });
      void updateBotPatch(botId, { modelConnectionId: UI_TO_API[connectionId] }).then((updated) => {
        if (!updated) return;
        setState((draft) => {
          const bot = draft.bots.find((candidate) => candidate.id === botId);
          if (bot) {
            bot.model = apiToUiConnection(updated.modelConnectionId) ?? bot.model;
            bot.modelSet = updated.modelConnectionId !== null;
          }
        });
      });
      return true;
    },

    setAutoMemory(botId, enabled) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (bot) bot.autoMemory = enabled;
      });
      void updateBotPatch(botId, { autoMemory: enabled });
    },

    async setBotOutlawMode(botId, enabled) {
      const current = state.bots.find((candidate) => candidate.id === botId);
      const alreadyOn = current?.outlawMode === true;
      try {
        const result =
          enabled && !alreadyOn
            ? await withAccessProof(
                { kind: "outlaw-mode", botId },
                (proof) => transport.setBotOutlawMode(botId, true, proof),
              )
            : await transport.setBotOutlawMode(botId, enabled);
        setState((draft) => {
          const bot = draft.bots.find((candidate) => candidate.id === botId);
          if (bot) bot.outlawMode = result.bot.outlawMode === true;
        });
        return null;
      } catch (error) {
        if (wasCancelled(error)) return null;
        if (handleAuthError(error)) return "Sign in again to change Outlaw mode.";
        return accessChangeErrorMessage(
          error,
          enabled ? "Could not turn on Outlaw mode." : "Could not turn off Outlaw mode.",
        );
      }
    },

    updateBotLimits(botId, patch) {
      return saveBotLimits(botId, patch);
    },

    setRunNotifications(enabled) {
      return saveRunNotifications(enabled);
    },

    setSessionPresence(botId, sessionId, viewing) {
      sendSessionPresence(botId, sessionId, viewing);
    },

    setDelegateToCodex() {
      // Local CLI delegation has no backend route yet; hidden in live builds.
    },

    undoMemory(memoryId) {
      actions.deleteMemory(memoryId);
    },

    deleteMemory(memoryId) {
      setState((draft) => {
        const memory = draft.memories.find((candidate) => candidate.id === memoryId);
        if (memory) memory.deleted = true;
        markForgotten(draft, memoryId, true);
      });
      void transport
        .deleteMemory(memoryId)
        .then((result) => {
          const updated = result.memory ?? (result.id ? (result as ApiMemory) : null);
          if (updated) {
            setState((draft) => {
              const memory = draft.memories.find((candidate) => candidate.id === memoryId);
              if (memory) {
                memory.deleted = true;
                memory.text = updated.text;
              }
            });
          }
        })
        .catch((error) => {
          if (handleAuthError(error)) return;
          setState((draft) => {
            const memory = draft.memories.find((candidate) => candidate.id === memoryId);
            if (memory) memory.deleted = false;
            markForgotten(draft, memoryId, false);
          });
          updateToast("Could not forget that memory.");
        });
    },

    restoreMemory(memoryId) {
      setState((draft) => {
        const memory = draft.memories.find((candidate) => candidate.id === memoryId);
        if (memory) memory.deleted = false;
        markForgotten(draft, memoryId, false);
      });
      void transport
        .restoreMemory(memoryId)
        .then((result) => {
          const updated = result.memory ?? (result.id ? (result as ApiMemory) : null);
          if (updated) {
            setState((draft) => {
              const index = draft.memories.findIndex((candidate) => candidate.id === memoryId);
              const mapped = mapApiMemory(updated);
              if (index === -1) draft.memories.push(mapped);
              else draft.memories[index] = { ...draft.memories[index]!, ...mapped, deleted: false };
              putLearnedMemory(draft, updated);
            });
          }
        })
        .catch((error) => {
          if (handleAuthError(error)) return;
          setState((draft) => {
            const memory = draft.memories.find((candidate) => candidate.id === memoryId);
            if (memory) memory.deleted = true;
            markForgotten(draft, memoryId, true);
          });
          updateToast("Could not restore that memory.");
        });
    },

    editMemory(memoryId, rawText, saveAnyway) {
      const text = rawText.trim();
      if (!text) return Promise.resolve(false);
      return transport
        .updateMemory(memoryId, text, saveAnyway)
        .then((result) => {
          const updated = result.memory ?? (result.id ? (result as ApiMemory) : null);
          if (updated) {
            setState((draft) => {
              const memory = draft.memories.find((candidate) => candidate.id === memoryId);
              if (memory) memory.text = updated.text;
              putLearnedMemory(draft, updated);
            });
          }
          return true;
        })
        .catch((error) => {
          if (handleAuthError(error)) return false;
          return error instanceof Error ? error.message : false;
        });
    },

    loadRoutines(botId) {
      void loadRoutines(botId);
    },

    createRoutine(botId, input) {
      return transport
        .createRoutine(botId, input)
        .then(({ routine }) => {
          setState((draft) => {
            upsertRoutine(draft, routine);
          });
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not create the routine.";
        });
    },

    updateRoutine(id, patch) {
      return transport
        .updateRoutine(id, patch)
        .then(({ routine }) => {
          setState((draft) => {
            upsertRoutine(draft, routine);
          });
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not update the routine.";
        });
    },

    deleteRoutine(id) {
      return transport
        .deleteRoutine(id)
        .then(() => {
          setState((draft) => {
            draft.routines = (draft.routines ?? []).filter((routine) => routine.id !== id);
          });
          return true;
        })
        .catch((error) => {
          if (handleAuthError(error)) return false;
          updateToast("Could not delete the routine.");
          return false;
        });
    },

    pauseRoutine(id) {
      return transport
        .pauseRoutine(id)
        .then(({ routine }) => {
          setState((draft) => upsertRoutine(draft, routine));
          return true;
        })
        .catch((error) => {
          if (handleAuthError(error)) return false;
          updateToast("Could not pause the routine.");
          return false;
        });
    },

    resumeRoutine(id) {
      return transport
        .resumeRoutine(id)
        .then(({ routine }) => {
          setState((draft) => upsertRoutine(draft, routine));
          return true;
        })
        .catch((error) => {
          if (handleAuthError(error)) return false;
          updateToast("Could not resume the routine.");
          return false;
        });
    },

    runRoutine(id) {
      return transport
        .runRoutine(id)
        .then((result: ApiRunRoutineResult) => {
          setState((draft) => {
            upsertRoutine(draft, result.routine);
          });
          if (result.waiting) {
            updateToast("This bot is busy. The routine starts when it has a free place.", true);
            return null;
          }
          if (!result.started) {
            const message =
              result.reason === "bot_busy"
                ? "This bot is busy, so the routine did not run. Try again when the bot is free."
                : `The routine did not run: ${result.reason ?? "it could not start"}.`;
            updateToast(message);
            return message;
          }
          updateToast("Routine started.", true);
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not run the routine.";
        });
    },

    cancelTask(id) {
      return taskAction(transport.cancelTask(id), "Could not cancel that task.");
    },

    restoreTask(id) {
      return taskAction(transport.restoreTask(id), "Could not bring that task back.");
    },

    openDeck(botId) {
      if (!state.bots.some((bot) => bot.id === botId)) return;
      const changed = state.activeBotId !== botId;
      setState((draft) => {
        clearConnectedPairing(draft);
        draft.activeBotId = botId;
        draft.deckOpen = true;
        draft.modalStack = [];
        draft.modalNotice = "";
      });
      if (changed) void loadMemories(botId);
    },

    closeDeck() {
      // Also loads the chat's history when it was never opened.
      actions.selectBotTopSession(state.activeBotId);
    },

    setDeckDraft(botId, text) {
      reconcileDraftsFromStorage();
      setState((draft) => {
        draft.deckDrafts = { ...draft.deckDrafts, [botId]: text };
      });
    },

    async startChat(botId, rawText) {
      const text = rawText.trim();
      if (!text) return null;
      try {
        const { session } = await transport.createSession(botId, "New chat");
        setState((draft) => {
          if (!draft.sessions.some((candidate) => candidate.id === session.id)) {
            draft.sessions.push({ ...mapApiSession(session, ""), loaded: true });
          }
          draft.deckDrafts = { ...draft.deckDrafts, [botId]: "" };
        });
        actions.selectSession(session.id);
        void sendToSession(botId, session.id, text);
        return null;
      } catch (error) {
        if (handleAuthError(error)) return "Signed out.";
        return error instanceof Error ? error.message : "Could not start a chat.";
      }
    },

    loadDeck(botId) {
      void loadRoutines(botId);
      return deck.load(botId);
    },

    loadOutputs(botId) {
      return deck.loadOutputs(botId);
    },

    loadWorks(botId) {
      return deck.loadWorks(botId);
    },

    loadMoreDeck(botId, list) {
      return deck.loadMore(botId, list);
    },

    resolveUnknown(botId, itemId, decision) {
      return deck.resolveUnknown(botId, itemId, decision);
    },

    resolveTask(botId, itemId, decision) {
      return deck.resolveTask(botId, itemId, decision);
    },

    inboxCallDetails(botId, itemId) {
      return deck.callDetails(botId, itemId);
    },

    undoSoulChange(botId, changeId) {
      return deck.undoSoulChange(botId, changeId);
    },

    loadDreamStatus(botId) {
      // An older Worker does not have it, and nothing depends on it.
      return transport.getDreamStatus(botId).catch(() => null);
    },

    loadMemoryBatch(botId, batchId) {
      return deck.memoryBatch(botId, batchId);
    },

    undoMemoryBatch(botId, batchId) {
      return deck.undoMemoryBatch(botId, batchId);
    },

    async loadSoulVersions(botId, before) {
      try {
        return await transport.listSoulVersions(botId, before);
      } catch (error) {
        handleAuthError(error);
        return null;
      }
    },

    async restoreSoul(botId, version) {
      const current = state.bots.find((candidate) => candidate.id === botId)?.soulVersion;
      if (current === undefined) return "Could not restore that version.";
      try {
        const { bot: updated } = await transport.restoreSoul(botId, version, current);
        setState((draft) => {
          const bot = draft.bots.find((candidate) => candidate.id === botId);
          if (bot) putSoul(bot, updated.soul, updated.soulVersion, updated.soulLocks);
        });
        return null;
      } catch (error) {
        if (handleAuthError(error)) return "Signed out.";
        // Most likely the soul changed meanwhile, so show the new one.
        void refresh();
        return error instanceof Error ? error.message : "Could not restore that version.";
      }
    },

    openWorkThread(botId, workId, options) {
      actions.openScreen({
        name: "workThread",
        botId,
        workId,
        ...(options?.focusGuidance ? { focusGuidance: true } : {}),
      });
    },

    async loadWorkDetail(botId, workId) {
      const detail = await deck.getWorkDetail(botId, workId);
      if (detail?.work.threadSessionId) {
        await loadHistory(botId, detail.work.threadSessionId);
      }
      return detail;
    },

    sendWorkMessage(botId, workId, text, mode) {
      return deck.sendWorkMessage(botId, workId, text, mode);
    },

    controlWork(botId, workId, action) {
      return deck.controlWork(botId, workId, action);
    },

    loadWorkSwitchOptions(botId, workId) {
      return deck.loadWorkSwitchOptions(botId, workId);
    },

    switchWorkAgent(botId, workId, agent) {
      return deck.switchWorkAgent(botId, workId, agent);
    },

    dismissWorkStall(botId, workId, since) {
      return deck.dismissWorkStall(botId, workId, since);
    },

    deleteWork(botId, workId) {
      return deck.deleteWork(botId, workId);
    },

    openRoutineChat(botId, sessionId) {
      void (async () => {
        let session = state.sessions.find(
          (candidate) => candidate.id === sessionId && candidate.botId === botId,
        );
        if (!session) {
          await refreshBotSessions(botId);
          session = state.sessions.find(
            (candidate) => candidate.id === sessionId && candidate.botId === botId,
          );
        }
        if (!session) {
          updateToast("That routine chat is not available yet.");
          return;
        }
        actions.selectSession(sessionId);
        actions.closeModal();
      })();
    },

    loadUsage() {
      void loadUsage();
    },

    saveUsageSettings(patch: ApiUsageSettingsPatch) {
      return transport
        .saveUsageSettings(patch)
        .then(({ usage }) => {
          setState((draft) => {
            draft.usage = usage;
            draft.usageAvailable = true;
          });
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not save usage settings.";
        });
    },

    acknowledgeUsageNotices(ids) {
      setState((draft) => {
        draft.usageNotices = (draft.usageNotices ?? []).filter(
          (notice) => !ids.includes(notice.id),
        );
      });
      return transport
        .acknowledgeUsageNotices(ids)
        .then(() => undefined)
        .catch((error) => {
          if (handleAuthError(error)) return;
          updateToast("Could not dismiss that notice.");
        });
    },

    openScreen(screen, openOptions) {
      setState((draft) => {
        if (screen.name === "pair") ensurePairingState(draft);
        else clearConnectedPairing(draft);
        if (openOptions?.replace && draft.modalStack.length > 0) {
          draft.modalStack = [...draft.modalStack.slice(0, -1), screen];
        } else {
          draft.modalStack = [...draft.modalStack, screen];
        }
        draft.modalNotice = "";
      });
      if (screen.name === "devices") void loadDevices();
      if (screen.name === "connector") void loadConnectors();
      if (screen.name === "appSettings") {
        if (screen.page === "connectors") void loadConnectors();
        if (screen.page === "secrets") void loadSecrets();
        if (screen.page === "computers") void loadMachines();
        if (screen.page === "security") void loadDevices();
        if (screen.page === "usage") void loadUsage();
      }
      if (screen.name === "botComputers") void loadMachines();
      if (screen.name === "usage") void loadUsage();
    },

    openRoot(screen) {
      setState((draft) => {
        if (screen.name === "pair") ensurePairingState(draft);
        else clearConnectedPairing(draft);
        draft.modalStack = [screen];
        draft.modalNotice = "";
      });
      if (screen.name === "devices") void loadDevices();
      if (screen.name === "connector") void loadConnectors();
      if (screen.name === "appSettings") {
        if (screen.page === "connectors") void loadConnectors();
        if (screen.page === "secrets") void loadSecrets();
        if (screen.page === "computers") void loadMachines();
        if (screen.page === "security") void loadDevices();
        if (screen.page === "usage") void loadUsage();
      }
      if (screen.name === "usage") void loadUsage();
    },

    openBots(
      view: BotsView = "overview",
      botId?: string,
      page?: BotSettingsPage,
      options?: { soulHistory?: true },
    ) {
      const targetId = view === "bot" ? (botId ?? state.activeBotId) : botId;
      if (view === "bot" && !state.bots.some((bot) => bot.id === targetId)) return;
      setState((draft) => {
        clearConnectedPairing(draft);
        draft.modalStack =
          view === "bot"
            ? [{ name: "bots", view, botId: targetId, page: page ?? "identity", ...options }]
            : [{ name: "bots", view, page }];
        draft.modalNotice = "";
      });
      if (view === "shared" || page === "memory") void loadMemories();
      if (page === "access") void loadMachines();
      if (page === "routines") void loadRoutines(targetId);
    },

    expandBotsBot(botId: string, page?: BotSettingsPage) {
      if (!state.bots.some((bot) => bot.id === botId)) return;
      setState((draft) => {
        clearConnectedPairing(draft);
        const screen: Screen = { name: "bots", view: "bot", botId, page: page ?? "identity" };
        const top = draft.modalStack.at(-1);
        // A single Bots screen: expanding a bot updates it in place instead of
        // stacking a second disconnected layout.
        draft.modalStack =
          top?.name === "bots" ? [...draft.modalStack.slice(0, -1), screen] : [screen];
        draft.modalNotice = "";
      });
      if (page === "memory") void loadMemories();
      if (page === "access") void loadMachines();
      if (page === "routines") void loadRoutines(botId);
    },

    openAppSettings(page: AppSettingsPage = "providers") {
      setState((draft) => {
        clearConnectedPairing(draft);
        const screen: Screen = { name: "appSettings", page };
        const top = draft.modalStack.at(-1);
        if (top?.name === "appSettings") {
          draft.modalStack = [...draft.modalStack.slice(0, -1), screen];
        } else if (top?.name === "bots") {
          // Keep Bots underneath so back returns to the Bots rail.
          draft.modalStack = [...draft.modalStack, screen];
        } else {
          draft.modalStack = [screen];
        }
        draft.modalNotice = "";
      });
      if (page === "connectors") void loadConnectors();
      if (page === "secrets") void loadSecrets();
      if (page === "computers") void loadMachines();
      if (page === "security") void loadDevices();
      if (page === "usage") void loadUsage();
    },

    replaceScreen(screen) {
      setState((draft) => {
        if (screen.name === "pair") ensurePairingState(draft);
        else clearConnectedPairing(draft);
        if (draft.modalStack.length > 0) {
          draft.modalStack = [...draft.modalStack.slice(0, -1), screen];
        } else {
          draft.modalStack = [screen];
        }
        draft.modalNotice = "";
      });
      if (screen.name === "devices") void loadDevices();
      if (screen.name === "connector") void loadConnectors();
      if (screen.name === "usage") void loadUsage();
    },

    backScreen() {
      setState((draft) => {
        clearConnectedPairing(draft);
        draft.modalStack = draft.modalStack.slice(0, -1);
        draft.modalNotice = "";
      });
    },

    closeModal() {
      setState((draft) => {
        clearConnectedPairing(draft);
        draft.modalStack = [];
        draft.modalNotice = "";
      });
    },

    openBotComputers(botId) {
      const targetId = botId ?? state.activeBotId;
      if (!state.bots.some((bot) => bot.id === targetId)) return;
      if (state.activeBotId !== targetId) actions.selectBotTopSession(targetId);
      setState((draft) => {
        clearConnectedPairing(draft);
        draft.modalStack = [{ name: "botComputers", botId: targetId }];
        draft.modalNotice = "";
      });
      void loadMachines();
    },

    openMachineFromComputers(machineId) {
      setState((draft) => {
        clearConnectedPairing(draft);
        // The machine detail sits on top of App settings → Computers, so Back
        // returns to the computer list it was opened from.
        draft.modalStack = [...draft.modalStack, { name: "machine", machineId }];
        draft.modalNotice = "";
      });
    },

    openMachineFromBot(botId, machineId) {
      if (!state.bots.some((bot) => bot.id === botId)) return;
      if (!state.machines.some((machine) => machine.id === machineId)) return;
      if (state.activeBotId !== botId) actions.selectBotTopSession(botId);
      setState((draft) => {
        draft.modalStack = [
          { name: "botComputers", botId },
          { name: "machine", machineId },
        ];
        draft.modalNotice = "";
      });
    },

    saveMachineAccess() {
      // Access changes have no backend route yet; hidden in live builds.
    },

    addMachineNote() {
      return "Machine notes are not available yet.";
    },

    startPairing() {
      if (!state.machinesAvailable) {
        updateToast("Computers are not available on this server yet.");
        return;
      }
      if (pairingInFlight) return;
      pairingInFlight = true;
      setState((draft) => {
        draft.pairingBusy = true;
      });
      void withAccessProof({ kind: "pairing-code" }, (proof) =>
        transport.createPairingCode(proof),
      )
        .then((result) => {
          setState((draft) => {
            draft.pairing = {
              code: result.code,
              expiresAt: result.expiresAt,
              pairingId: result.pairingId,
              knownMachineIds: draft.machines.map((machine) => machine.id),
              pendingMachine: null,
              connectedMachine: null,
            };
            draft.modalNotice = "";
          });
        })
        .catch((error) => {
          if (wasCancelled(error)) return;
          if (error instanceof LiveApiError && error.status === 404) {
            setState((draft) => {
              draft.machinesAvailable = false;
            });
            return;
          }
          if (handleAuthError(error)) return;
          updateToast(accessChangeErrorMessage(error, "Could not create a pairing code."));
        })
        .finally(() => {
          pairingInFlight = false;
          setState((draft) => {
            draft.pairingBusy = false;
          });
        });
    },

    simulateCodeEntry() {
      return false;
    },

    approveComputer() {
      return "Pair from the tinybots desktop app to add this computer.";
    },

    setGatewayBilling() {
      // Cloudflare billing is configured in the Cloudflare dashboard, not Hub.
    },

    setGatewayId(gatewayId) {
      setState((draft) => {
        draft.cloud = {
          ...draft.cloud,
          gateway: { ...draft.cloud.gateway, gatewayId },
        };
      });
    },

    setGatewayModel(model) {
      setState((draft) => {
        draft.cloud = {
          ...draft.cloud,
          gateway: {
            ...draft.cloud.gateway,
            model,
            gatewayModel: model,
          },
        };
      });
    },

    setChatGptState(nextState) {
      setState((draft) => {
        draft.cloud = {
          ...draft.cloud,
          chatgpt: { ...draft.cloud.chatgpt, state: nextState },
        };
      });
    },

    setCustomState(nextState) {
      setState((draft) => {
        draft.cloud = {
          ...draft.cloud,
          custom: { ...draft.cloud.custom, state: nextState },
        };
      });
    },

    disconnectConnection(id) {
      setState((draft) => {
        draft.cloud = {
          ...draft.cloud,
          [id]: { ...draft.cloud[id], state: "off", apiStatus: "not_configured", config: {}, hasSecret: false },
        };
      });
      void transport
        .deleteConnection(UI_TO_API[id])
        .then((result) => {
          const mapped = mapConnection(result.connection);
          setState((draft) => {
            draft.cloud = { ...draft.cloud, [mapped.id]: mapped };
          });
        })
        .catch((error) => {
          if (handleAuthError(error)) return;
          updateToast("Could not disconnect the connection.");
        });
    },

    setToast(text, isNote) {
      updateToast(text, isNote);
    },

    dispatch() {
      // Live events arrive over the single Hub app event stream.
    },

    destroy() {
      destroyed = true;
      releaseApprovalKey();
      cancelCacheWrites();
      cacheControlUnsubscribe?.();
      cacheControlUnsubscribe = null;
      closeStreams();
      if (machineReloadTimer !== null) {
        clearTimeout(machineReloadTimer);
        machineReloadTimer = null;
      }
      clearRunWatchdog();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onRunWatchdogVisibility);
      }
      machineReloadQueued = false;
      machineReloadInFlight = false;
      if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", onServiceWorkerMessage);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onWindowOnline);
        window.removeEventListener("offline", onWindowOffline);
      }
      listeners.clear();
    },

    refresh() {
      void refresh();
    },

    createBot(input) {
      void (async () => {
        try {
          const { bot } = await transport.createBot({
            name: input.name.trim(),
            themeColor: input.theme === "obsidian" ? "mint-deep" : input.theme,
            avatar: input.theme === "obsidian" ? "obsidian" : "auto",
            modelConnectionId: UI_TO_API[input.connectionId],
          });
          const { session } = await transport.createSession(bot.id, "New chat");
          const mappedBot = mapApiBot(
            bot,
            state.bots.find((candidate) => candidate.id === bot.id),
            state.bots.length,
          );
          const mappedSession: Session = {
            ...mapApiSession(session, ""),
            loaded: true,
            blocked: false,
          };
          if (!cursorByBot.has(bot.id)) cursorByBot.set(bot.id, 0);
          setState((draft) => {
            const existing = draft.bots.findIndex((candidate) => candidate.id === bot.id);
            if (existing === -1) draft.bots = [...draft.bots, mappedBot];
            else draft.bots[existing] = mappedBot;
            if (!draft.sessions.some((candidate) => candidate.id === session.id)) {
              draft.sessions = [...draft.sessions, mappedSession];
            }
            draft.activeBotId = bot.id;
            draft.openSessionByBot = { ...draft.openSessionByBot, [bot.id]: session.id };
            draft.modalStack = [];
            draft.auth = "ready";
            draft.bootError = null;
          });
          flushEarlyEvents(bot.id);
          void loadMemories(bot.id);
        } catch (error) {
          if (handleAuthError(error)) return;
          updateToast(error instanceof Error ? error.message : "Could not create the bot.");
        }
      })();
    },

    async deleteBot(botId) {
      try {
        await transport.deleteBot(botId);
      } catch (error) {
        if (handleAuthError(error)) return "Signed out.";
        // Already deleted, for example on another device.
        if (!(error instanceof LiveApiError && error.code === "bot_not_found")) {
          return "Could not delete this bot. Try again.";
        }
      }
      removeBot(botId);
      return null;
    },

    renameBot(botId, name) {
      const cleaned = name.trim();
      if (!cleaned) return Promise.resolve(false);
      return updateBotPatch(botId, { name: cleaned }).then((updated) => {
        if (!updated) return false;
        setState((draft) => {
          const bot = draft.bots.find((candidate) => candidate.id === botId);
          if (!bot) return;
          bot.name = updated.name;
          putSoul(bot, updated.soul, updated.soulVersion, updated.soulLocks);
        });
        return true;
      });
    },

    saveSoul(botId, input) {
      const personality = input.personality.trim();
      const soul = input.soul.trim();
      if (!soul) return Promise.resolve(false);
      const base = input.soulVersion;
      return updateBotPatch(botId, {
        personality,
        soul,
        ...(base === undefined ? {} : { soulVersion: base }),
        ...(input.soulLocks ? { soulLocks: input.soulLocks } : {}),
      }).then((updated) => {
        if (!updated) {
          // It may be refused because of a newer soul that this page has not seen.
          if (base !== undefined) void refresh();
          return false;
        }
        setState((draft) => {
          const bot = draft.bots.find((candidate) => candidate.id === botId);
          if (bot) {
            bot.personality = updated.personality;
            putSoul(bot, updated.soul, updated.soulVersion, updated.soulLocks);
            bot.role = updated.personality || "Assistant";
          }
        });
        return true;
      });
    },

    createSession(botId, title = "New chat") {
      void (async () => {
        try {
          const { session } = await transport.createSession(botId, title);
          const mapped: Session = { ...mapApiSession(session, ""), loaded: true };
          setState((draft) => {
            draft.sessions.push(mapped);
            draft.activeBotId = botId;
            draft.openSessionByBot[botId] = session.id;
            draft.deckOpen = false;
            if (draft.modalStack.at(-1)?.name === "bots") draft.modalStack = [];
            draft.modalNotice = "";
          });
        } catch (error) {
          if (handleAuthError(error)) return;
          updateToast(error instanceof Error ? error.message : "Could not create a chat.");
        }
      })();
    },

    renameSession(sessionId, title) {
      const cleaned = title.trim();
      if (!cleaned) return Promise.resolve("Enter a title.");
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return Promise.resolve("Chat not found.");
      return transport
        .renameSession(session.botId, sessionId, cleaned)
        .then((result) => {
          setState((draft) => {
            const target = draft.sessions.find((candidate) => candidate.id === sessionId);
            if (target) target.title = result.session.title;
          });
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not rename this chat.";
        });
    },

    async archiveSession(sessionId, options) {
      const target = state.sessions.find((item) => item.id === sessionId);
      if (!target || target.kind === "work" || pendingArchives.has(sessionId)) return false;
      const { botId } = target;
      pendingArchives.add(sessionId);
      try {
        const result = await transport.archiveSession(botId, sessionId, options);
        const { session } = result;
        const deletedRoutineIds =
          result.deletedRoutineIds ??
          (options?.confirmDeleteScheduledTasks
            ? activeBoundRoutinesForSession(state.routines, sessionId).map((routine) => routine.id)
            : []);
        const deletedSet = new Set(deletedRoutineIds);
        if (!state.sessions.some((item) => item.id === sessionId)) return false;
        closedChats.add(sessionId);
        archiveRevision++;
        const next = sortedSessionsForBot(state.sessions, botId).find((item) => item.id !== sessionId);
        let replacement: Session | undefined;
        if (!next) {
          // Keep a usable chat mounted until the replacement is ready.
          try {
            const created = await transport.createSession(botId, "New chat");
            replacement = { ...mapApiSession(created.session, ""), loaded: true };
          } catch (error) {
            if (handleAuthError(error)) return false;
            setState((draft) => {
              draft.sessions = draft.sessions.filter((item) => item.id !== sessionId);
              if (deletedSet.size > 0) {
                draft.routines = (draft.routines ?? []).filter((routine) => !deletedSet.has(routine.id));
                draft.cancelledTasks = (draft.cancelledTasks ?? []).filter(
                  (routine) => !deletedSet.has(routine.id),
                );
              }
              draft.archivedSessions.push(mapApiSession(session, ""));
              delete draft.openSessionByBot[botId];
              draft.auth = "error";
              draft.bootError = "Chat archived. Could not create a new chat.";
            });
            return false;
          }
        }
        if (!state.bots.some((bot) => bot.id === botId)) return false;
        const wasOpen = state.openSessionByBot[botId] === sessionId;
        setState((draft) => {
          draft.sessions = draft.sessions.filter((item) => item.id !== sessionId);
          if (deletedSet.size > 0) {
            draft.routines = (draft.routines ?? []).filter((routine) => !deletedSet.has(routine.id));
            draft.cancelledTasks = (draft.cancelledTasks ?? []).filter(
              (routine) => !deletedSet.has(routine.id),
            );
          }
          if (replacement && !draft.sessions.some((item) => item.id === replacement.id)) {
            draft.sessions.push(replacement);
          }
          syncBotRun(draft, botId);
          draft.archivedSessions = draft.archivedSessions.filter((item) => item.id !== sessionId);
          draft.archivedSessions.unshift(mapApiSession(session, ""));
          const preferred = next ?? replacement;
          if (preferred && (wasOpen || !next)) draft.openSessionByBot[botId] = preferred.id;
        });
        if (wasOpen && next && sessionNeedsFreshHistory(next)) void loadHistory(botId, next.id);
        coveredSeqBySession.delete(sessionId);
        cacheDirtySessions.delete(sessionId);
        void deleteCachedHistory(sessionId);
        updateToast(
          deletedRoutineIds.length > 0
            ? `Chat archived · deleted ${deletedRoutineIds.length} scheduled ${
                deletedRoutineIds.length === 1 ? "task" : "tasks"
              }`
            : "Chat archived",
          true,
        );
        return true;
      } catch (error) {
        if (error instanceof LiveApiError && error.code === "scheduled_tasks_bound") {
          await loadRoutines(botId);
        }
        updateToast(archiveError(error, "Could not archive this chat."));
        return false;
      } finally {
        pendingArchives.delete(sessionId);
      }
    },

    async restoreSession(sessionId) {
      const target = state.archivedSessions.find((item) => item.id === sessionId);
      if (!target) return false;
      try {
        const { session } = await transport.restoreSession(target.botId, sessionId);
        if (!state.bots.some((bot) => bot.id === target.botId)) return false;
        closedChats.delete(sessionId);
        archiveRevision++;
        setState((draft) => {
          draft.archivedSessions = draft.archivedSessions.filter((item) => item.id !== sessionId);
          if (!draft.sessions.some((item) => item.id === sessionId)) {
            draft.sessions.push(mapApiSession(session, draftFor(sessionId)));
          }
        });
        updateToast("Chat restored", true);
        return true;
      } catch (error) {
        updateToast(archiveError(error, "Could not restore this chat."));
        return false;
      }
    },

    async deleteSession(sessionId) {
      const target = state.archivedSessions.find((item) => item.id === sessionId);
      if (!target) return false;
      try {
        const { deleted } = await transport.deleteSession(target.botId, sessionId);
        if (!deleted) throw new Error("Could not delete this chat.");
        setDraftValue(sessionId, "");
        archiveRevision++;
        coveredSeqBySession.delete(sessionId);
        cacheDirtySessions.delete(sessionId);
        void removeCachedSession(sessionId);
        setState((draft) => {
          draft.archivedSessions = draft.archivedSessions.filter((item) => item.id !== sessionId);
        });
        updateToast("Chat permanently deleted", true);
        return true;
      } catch (error) {
        updateToast(archiveError(error, "Could not delete this chat."));
        return false;
      }
    },

    async loadArchivedSessions() {
      const revision = archiveRevision;
      try {
        const lists = await Promise.all(state.bots.map((bot) => transport.listArchivedSessions(bot.id)));
        if (state.auth !== "ready") return "Signed out.";
        if (revision !== archiveRevision) return actions.loadArchivedSessions();
        const archived = lists
          .flatMap(({ sessions }) => sessions)
          .filter((session): session is ApiSession & { archivedAt: number } => session.archivedAt != null)
          .sort((a, b) => b.archivedAt - a.archivedAt);
        setState((draft) => {
          draft.archivedSessions = archived.map((session) => mapApiSession(session, ""));
        });
        return null;
      } catch (error) {
        return archiveError(error, "Could not load archived chats.");
      }
    },

    async loadArchiveRetention() {
      try {
        const { settings } = await transport.getArchiveRetention();
        if (state.auth !== "ready") return "Signed out.";
        setState((draft) => {
          draft.archiveRetention = settings;
        });
        return null;
      } catch (error) {
        return archiveError(error, "Could not load archive retention.");
      }
    },

    async saveArchiveRetention(retentionDays) {
      try {
        const { settings } = await transport.saveArchiveRetention(retentionDays);
        if (state.auth !== "ready") return "Signed out.";
        setState((draft) => {
          draft.archiveRetention = settings;
        });
        return null;
      } catch (error) {
        return archiveError(error, "Could not save archive retention.");
      }
    },

    loadDevices() {
      return loadDevices();
    },

    loadPasskeys() {
      return loadPasskeys();
    },

    loadPasskeyStatus() {
      void loadPasskeyStatus();
    },

    addPasskey(name) {
      return addPasskey(name);
    },

    confirmPasskey() {
      return confirmPasskey();
    },

    checkPasskey() {
      return changePasskeySetting({ kind: "check" });
    },

    closePasskeyStep() {
      pendingPasskeyConfirm = null;
      passkeyStepClosed = true;
      setState((draft) => {
        draft.passkeyStep = null;
      });
    },

    undoPasskeyNotice(notice) {
      return undoPasskeyNotice(notice);
    },

    dismissPasskeyNotice(noticeId) {
      return dismissPasskeyNotice(noticeId);
    },

    setApprovalWindow(choice: ApprovalWindowChoice) {
      return changePasskeySetting(
        typeof choice === "string"
          ? { kind: "approval-window", window: choice }
          : { kind: "approval-window", minutes: choice },
      );
    },

    async setRequirePasskey(enabled: boolean) {
      try {
        if (enabled) {
          const result = await transport.setRequirePasskey(true);
          setState((draft) => {
            draft.requirePasskey = result.requirePasskey;
          });
          void loadPasskeys();
          return { cancelled: false, failure: null };
        }
        const { options } = await transport.beginRequirePasskeyOff();
        const response = await authenticateWithPasskey(options);
        const result = await transport.setRequirePasskey(false, response);
        clearApprovalKey();
        setState((draft) => {
          draft.requirePasskey = result.requirePasskey;
        });
        void loadPasskeys();
        return { cancelled: false, failure: null };
      } catch (error) {
        if (isPasskeyCancellation(error)) {
          return { cancelled: true, failure: null };
        }
        handleAuthError(error);
        return { cancelled: false, failure: passkeyCheckMessage(error, "Nothing changed.") };
      }
    },

    removePasskey(passkeyId, knownUsedBy) {
      return removePasskey(passkeyId, knownUsedBy);
    },

    signInWithPasskey() {
      return signInWithPasskey();
    },

    async exportData() {
      try {
        const { blob, fileName } = await withOwnerActionProof("data-export", (proof) =>
          transport.downloadExport(proof),
        );
        saveFile(blob, fileName);
        return null;
      } catch (error) {
        if (handleAuthError(error)) return null;
        if (wasCancelled(error)) return passkeyCheckMessage(error, "Nothing was exported.");
        if (error instanceof LiveApiError && error.status === 0) {
          return "The download didn’t finish. Check your connection and try again.";
        }
        return accessChangeErrorMessage(error, "Could not export your data. Try again.");
      }
    },

    createInvite() {
      if (inviteInFlight) return;
      inviteInFlight = true;
      void withOwnerActionProof("device-invite", (proof) => transport.createInvite(proof))
        .then((invite: LiveInvite) => {
          setState((draft) => {
            draft.invite = { code: invite.code, url: invite.url, expiresAt: invite.expiresAt };
            draft.devices = draft.devices ?? [];
          });
        })
        .catch((error) => {
          if (wasCancelled(error) || handleAuthError(error)) return;
          updateToast(
            error instanceof LiveApiError && error.status === 403
              ? accessChangeErrorMessage(error, "Could not create an invite link.")
              : "Could not create an invite link.",
          );
        })
        .finally(() => {
          inviteInFlight = false;
        });
    },

    revokeDevice(deviceId, choice) {
      return removeDevice(deviceId, choice);
    },

    logout(choice) {
      return logout(choice);
    },

    loadPushConfig() {
      void loadPushConfig();
    },

    enablePushNotifications() {
      return enablePushNotifications();
    },

    disablePushNotifications() {
      return disablePushNotifications();
    },

    sendTestPushNotification() {
      return sendTestPushNotification();
    },

    openApprovalTarget(target) {
      applyPushTarget(target);
    },

    loadMachines() {
      return loadMachines();
    },

    renameMachine(machineId, name) {
      const cleaned = name.trim();
      if (!cleaned) return Promise.resolve("Enter a name.");
      return transport
        .renameMachine(machineId, cleaned)
        .then((result) => {
          const stamp = now();
          setState((draft) => {
            const index = draft.machines.findIndex((machine) => machine.id === machineId);
            const mapped = mapApiMachine(result.machine, stamp);
            if (index === -1) draft.machines.push(mapped);
            else draft.machines[index] = mapped;
          });
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not rename this computer.";
        });
    },

    updateMachine(machineId, version) {
      return transport
        .updateMachine(machineId, version)
        .then(async () => {
          await loadMachines();
          return null;
        })
        .catch(async (error: unknown) => {
          await loadMachines();
          return error instanceof Error ? error.message : "Could not start the update.";
        });
    },

    resetMachineAgentUsage(machineId, agentId) {
      if (!transport.resetMachineAgentUsage) {
        return Promise.resolve("Agent status reset is not supported on this server.");
      }
      return transport
        .resetMachineAgentUsage(machineId, agentId)
        .then((response) => {
          const mapped = mapApiMachine(response.machine, Date.now());
          setState((draft) => {
            const index = draft.machines.findIndex((item) => item.id === mapped.id);
            if (index === -1) draft.machines.push(mapped);
            else draft.machines[index] = mapped;
          });
          return null;
        })
        .catch((error: unknown) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not mark agent available.";
        });
    },

    removeMachine(machineId) {
      return transport
        .deleteMachine(machineId)
        .then(async () => {
          const pinnedBots = state.bots.filter((bot) => bot.pin === machineId);
          setState((draft) => {
            draft.machines = draft.machines.filter((machine) => machine.id !== machineId);
            for (const bot of draft.bots) {
              if (bot.pin === machineId) bot.pin = null;
            }
          });
          await Promise.all(
            pinnedBots.map((bot) => updateBotPatch(bot.id, { pinnedMachineId: null })),
          );
          return true;
        })
        .catch((error) => {
          if (handleAuthError(error)) return false;
          throw error;
        });
    },

    loadMemories(botId) {
      void loadMemories(botId);
    },

    addMemory(input) {
      const text = input.text.trim();
      if (!text) return Promise.resolve("Enter a memory.");
      const botId = input.botId ?? state.activeBotId;
      if (!botId) return Promise.resolve("Choose a bot first.");
      return transport
        .createMemory(botId, {
          text,
          kind: input.kind,
          scope: input.scope,
          ...(input.saveAnyway ? { saveAnyway: true } : {}),
        })
        .then((result) => {
          const memory = result.memory ?? (result.id ? (result as ApiMemory) : null);
          if (memory) {
            setState((draft) => {
              const mapped = mapApiMemory(memory);
              const existing = draft.memories.findIndex((candidate) => candidate.id === mapped.id);
              if (existing === -1) draft.memories.push(mapped);
              else draft.memories[existing] = mapped;
            });
          } else {
            void loadMemories(botId);
          }
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not save that memory.";
        });
    },

    saveGatewayConnection(gatewayId, modelId) {
      return transport
        .putConnection("ai_gateway", { gatewayId, modelId })
        .then((result) => {
          const mapped = mapConnection(result.connection);
          setState((draft) => {
            draft.cloud = { ...draft.cloud, gateway: mapped };
          });
          return statusMessageForConnection(result.connection);
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not save the gateway.";
        });
    },

    saveChatGptConnection(input) {
      const body: Record<string, unknown> = { accessToken: input.accessToken.trim() };
      if (input.refreshToken?.trim()) body.refreshToken = input.refreshToken.trim();
      if (input.modelId?.trim()) body.modelId = input.modelId.trim();
      if (input.accountId?.trim()) body.accountId = input.accountId.trim();
      if (input.expiresAt !== undefined) body.expiresAt = input.expiresAt;
      return transport
        .putConnection("chatgpt_legacy", body)
        .then((result) => {
          const mapped = mapConnection(result.connection);
          setState((draft) => {
            draft.cloud = { ...draft.cloud, chatgpt: mapped };
          });
          return statusMessageForConnection(result.connection);
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not save the ChatGPT connection.";
        });
    },

    loadChatGptModels() {
      return transport.getChatGptModels().catch((error) => {
        handleAuthError(error);
        throw error;
      });
    },

    loadGatewayGateways() {
      return transport.getGatewayGateways().catch((error) => {
        handleAuthError(error);
        throw error;
      });
    },

    loadGatewayModels() {
      return transport.getGatewayModels().catch((error) => {
        handleAuthError(error);
        throw error;
      });
    },

    saveChatGptModel(modelId) {
      return transport
        .updateChatGptModel(modelId)
        .then((result) => {
          const mapped = mapConnection(result.connection);
          setState((draft) => {
            draft.cloud = { ...draft.cloud, chatgpt: mapped };
          });
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not save the model.";
        });
    },

    refreshChatGptConnection() {
      return transport
        .refreshConnection("chatgpt_legacy")
        .then((result) => {
          const mapped = mapConnection(result.connection);
          setState((draft) => {
            draft.cloud = { ...draft.cloud, chatgpt: mapped };
          });
          return result.connection.status === "connected"
            ? "Refreshed. ChatGPT is connected."
            : "Couldn't refresh. Reconnect ChatGPT with a new token.";
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not refresh ChatGPT.";
        });
    },

    startChatGptDeviceLogin() {
      return transport
        .startChatGptDeviceLogin()
        .then((result) => applyChatGptDeviceResult(result))
        .catch((error) => {
          if (handleAuthError(error)) {
            return { status: "failed", message: "Signed out." } as ApiChatGptDeviceLogin;
          }
          return {
            status: "failed",
            message:
              error instanceof Error ? error.message : "Could not start ChatGPT sign-in.",
          } as ApiChatGptDeviceLogin;
        });
    },

    pollChatGptDeviceLogin() {
      return transport
        .getChatGptDeviceLoginStatus()
        .then((result) => applyChatGptDeviceResult(result))
        .catch((error) => {
          if (handleAuthError(error)) {
            return { status: "failed", message: "Signed out." } as ApiChatGptDeviceLogin;
          }
          return {
            status: "failed",
            message:
              error instanceof Error ? error.message : "Could not check ChatGPT sign-in.",
          } as ApiChatGptDeviceLogin;
        });
    },

    async cancelChatGptDeviceLogin() {
      try {
        const result = await transport.cancelChatGptDeviceLogin();
        applyChatGptDeviceResult(result);
      } catch (error) {
        handleAuthError(error);
      }
    },

    loadConnectors() {
      void loadConnectors();
    },

    async createConnector(input) {
      try {
        const result = await withAccessProof(
          { kind: "connector-create", ...input },
          (proof) => transport.createConnector(input, proof),
        );
        replaceConnector(result.connector);
        return { failure: null, connector: result.connector };
      } catch (error) {
        if (wasCancelled(error)) return { failure: null, connector: null, cancelled: true };
        if (handleAuthError(error)) return { failure: "Signed out.", connector: null };
        return {
          failure: accessChangeErrorMessage(error, "Could not add the connector."),
          connector: null,
        };
      }
    },

    async updateConnector(connectorId, patch) {
      try {
        const result = connectorPatchMayWiden(connectorId, patch)
          ? await withAccessProof(
              { kind: "connector-update", connectorId, ...patch },
              (proof) => transport.updateConnector(connectorId, patch, proof),
            )
          : await transport.updateConnector(connectorId, patch);
        replaceConnector(result.connector);
        return null;
      } catch (error) {
        if (wasCancelled(error)) return { failure: null, cancelled: true };
        if (handleAuthError(error)) return "Signed out.";
        return accessChangeErrorMessage(error, "Could not save the connector.");
      }
    },

    async deleteConnector(connectorId) {
      try {
        await transport.deleteConnector(connectorId);
        setState((draft) => {
          draft.connectors = (draft.connectors ?? []).filter(
            (connector) => connector.id !== connectorId,
          );
        });
        return null;
      } catch (error) {
        if (handleAuthError(error)) return "Signed out.";
        return error instanceof Error ? error.message : "Could not remove the connector.";
      }
    },

    async testConnector(connectorId) {
      try {
        const result = await transport.testConnector(connectorId);
        replaceConnector(result.connector);
        return null;
      } catch (error) {
        if (handleAuthError(error)) return "Signed out.";
        return error instanceof Error ? error.message : "Could not test the connector.";
      }
    },

    async beginConnectorSignIn(connectorId) {
      try {
        const result = await withAccessProof(
          { kind: "connector-sign-in", connectorId },
          (proof) => transport.beginConnectorSignIn(connectorId, proof),
        );
        window.location.assign(result.authorizationUrl);
        return null;
      } catch (error) {
        if (wasCancelled(error)) return { failure: null, cancelled: true };
        if (handleAuthError(error)) return "Signed out.";
        return accessChangeErrorMessage(error, "Could not start sign-in.");
      }
    },

    async signOutConnector(connectorId) {
      try {
        const result = await transport.signOutConnector(connectorId);
        replaceConnector(result.connector);
        return null;
      } catch (error) {
        if (handleAuthError(error)) return "Signed out.";
        return error instanceof Error ? error.message : "Could not sign out the connector.";
      }
    },

    async allowConnectorReadTools(connectorId, botId, readTools) {
      try {
        const result = await withAccessProof(
          { kind: "connector-read-tools", connectorId, botId, readTools },
          (proof) => transport.allowConnectorReadTools(connectorId, botId, readTools, proof),
        );
        replaceConnector(result.connector);
      } catch (error) {
        if (wasCancelled(error)) return;
        if (handleAuthError(error)) return;
        updateToast(accessChangeErrorMessage(error, "Could not allow the read-only tools."));
      }
    },

    async setConnectorBotEnabled(connectorId, botId, enabled, readTools) {
      const current = (state.connectors ?? []).find((candidate) => candidate.id === connectorId);
      const alreadyEnabled = current?.bots.find((entry) => entry.botId === botId)?.enabled === true;
      try {
        const result =
          enabled && !alreadyEnabled
            ? await withAccessProof(
                {
                  kind: "connector-bot-enable",
                  connectorId,
                  botId,
                  ...(readTools?.length ? { readTools } : {}),
                },
                (proof) =>
                  transport.setConnectorBotEnabled(connectorId, botId, enabled, proof, readTools),
              )
            : await transport.setConnectorBotEnabled(connectorId, botId, enabled);
        replaceConnector(result.connector);
      } catch (error) {
        if (wasCancelled(error)) return;
        if (handleAuthError(error)) return;
        updateToast(accessChangeErrorMessage(error, "Could not change connector access."));
      }
    },

    async setConnectorToolPolicy(connectorId, botId, toolName, policy) {
      const current = (state.connectors ?? []).find((candidate) => candidate.id === connectorId);
      const currentPolicy = current?.bots.find((entry) => entry.botId === botId)?.tools[toolName];
      try {
        const result =
          policy === "allow" && currentPolicy !== "allow"
            ? await withAccessProof(
                { kind: "connector-tool-policy", connectorId, botId, toolName },
                (proof) =>
                  transport.setConnectorToolPolicy(connectorId, botId, toolName, policy, proof),
              )
            : await transport.setConnectorToolPolicy(connectorId, botId, toolName, policy);
        replaceConnector(result.connector);
      } catch (error) {
        if (wasCancelled(error)) return;
        if (handleAuthError(error)) return;
        updateToast(accessChangeErrorMessage(error, "Could not save the tool policy."));
      }
    },

    connectProvider,

    async fulfilSecretRequest(requestId, input) {
      const pendingRequest =
        state.secrets?.requests.find((candidate) => candidate.id === requestId) ??
        state.sessions
          .flatMap((session) => session.secretRequests ?? [])
          .find((candidate) => candidate.id === requestId) ??
        Object.values(state.decks ?? {})
          .flatMap((entry) => entry.inbox)
          .flatMap((item) =>
            item.type === "secret" && item.id === requestId ? [item.request] : [],
          )[0];
      const isModel = pendingRequest?.target.kind === "model";
      try {
        const result = isModel
          ? await transport.fulfilSecretRequest(requestId, input)
          : await withAccessProof(
              { kind: "secret-fulfil", requestId, values: input.values },
              (proof) => transport.fulfilSecretRequest(requestId, input, proof),
            );
        if ("error" in result) return secretRefusal(result);
        applySecretRequest(result.request);
        deck.refreshWork(result.request.botId);
        await refreshSecretConsumers();
        return { ok: true, testedOk: result.request.testedOk };
      } catch (error) {
        if (wasCancelled(error)) return { ok: false, message: "", cancelled: true };
        return { ok: false, message: secretFailure(error) };
      }
    },

    async cancelSecretRequest(requestId) {
      try {
        const result = await transport.cancelSecretRequest(requestId);
        if ("error" in result) return secretRefusal(result).message;
        applySecretRequest(result.request);
        deck.refreshWork(result.request.botId);
        return null;
      } catch (error) {
        return secretFailure(error);
      }
    },

    loadSecrets() {
      void loadSecrets();
    },

    async replaceSecret(kind, id, input) {
      try {
        const result =
          kind === "model"
            ? await transport.replaceSecret(kind, id, input)
            : await withAccessProof(
                { kind: "secret-replace", secretKind: kind, secretId: id, value: input.value },
                (proof) => transport.replaceSecret(kind, id, input, proof),
              );
        if ("error" in result) return secretRefusal(result);
        await refreshSecretConsumers();
        return { ok: true, testedOk: result.testedOk };
      } catch (error) {
        if (wasCancelled(error)) return { ok: false, message: "", cancelled: true };
        return { ok: false, message: secretFailure(error) };
      }
    },

    async deleteSecret(kind, id) {
      try {
        await transport.deleteSecret(kind, id);
        await refreshSecretConsumers();
        return null;
      } catch (error) {
        return secretFailure(error);
      }
    },

    async decideApproval(botId, approvalId, decision: ApiApprovalDecision) {
      // The proof covers what is on screen right now, not what the Hub holds.
      const shown = state.sessions
        .filter((session) => session.botId === botId)
        .flatMap((session) => session.approvals ?? [])
        .find((candidate) => candidate.id === approvalId);
      if (!shown) return "This is no longer waiting for you.";
      const apply = (approval: ApiApproval): void =>
        setState((draft) => {
          for (const session of draft.sessions) {
            if (session.botId !== botId) continue;
            if (session.approvals?.some((candidate) => candidate.id === approvalId)) {
              upsertApproval(session, approval);
            }
          }
        });
      try {
        const approval = await answerApproval({
          transport,
          approval: shown,
          decision,
          device: () => state.approvalDevice ?? null,
          requirePasskey: () => state.requirePasskey !== false,
          reloadDevice: loadPasskeys,
          prompt: authenticateWithPasskey,
        });
        apply(approval);
        // Not awaited: the answer is saved, so its receipt must not wait for this read.
        deck.refreshWork(botId, shown.runId);
        return null;
      } catch (error) {
        if (handleAuthError(error)) return null;
        if (error instanceof LiveApiError && error.status === 409) {
          const history = loadHistory(botId, shown.sessionId);
          if (error.code === "approval_already_resolved") {
            deck.refreshWork(botId, shown.runId);
            // Awaited, so the caller can show what was really decided.
            const recorded = await recordedApproval(botId, approvalId);
            if (recorded) apply(recorded);
            else await history;
            return null;
          }
        }
        return passkeyCheckMessage(error, "Nothing was allowed; this still waits for you.");
      }
    },

    saveProviderConnection(id, input) {
      const body: Record<string, unknown> = {};
      const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
      const modelId = typeof input.modelId === "string" ? input.modelId.trim() : "";
      if (apiKey) body.apiKey = apiKey;
      if (modelId) body.modelId = modelId;
      return transport
        .putConnection(UI_TO_API[id], body)
        .then((result) => {
          const mapped = mapConnection(result.connection);
          setState((draft) => {
            draft.cloud = { ...draft.cloud, [mapped.id]: mapped };
          });
          if (apiKey) {
            return { ok: true, message: statusMessageForConnection(result.connection) };
          }
          return {
            ok: true,
            message:
              result.connection.status === "key_missing"
                ? statusMessageForConnection(result.connection)
                : `Saved. ${mapped.name} model updated to ${mapped.model ?? modelId}.`,
          };
        })
        .catch((error) => {
          if (handleAuthError(error)) return { ok: false, message: "Signed out." };
          return {
            ok: false,
            message: error instanceof Error ? error.message : `Could not save ${id}.`,
          };
        });
    },

    async loadStepRules(botId) {
      try {
        return (await transport.listStepRules(botId)).rules;
      } catch (error) {
        handleAuthError(error);
        return null;
      }
    },

    async removeStepRule(botId, rule) {
      try {
        return (await transport.removeStepRule(botId, rule)).rules;
      } catch (error) {
        if (!handleAuthError(error)) updateToast("Could not remove it. Try again.");
        return null;
      }
    },

    saveModelWindow(id, input) {
      return transport
        .saveModelWindow(UI_TO_API[id], input)
        .then((result) => {
          const mapped = mapConnection(result.connection);
          setState((draft) => {
            draft.cloud = { ...draft.cloud, [mapped.id]: mapped };
          });
          return null;
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not save the model size.";
        });
    },

    loadProviderModels(id) {
      return transport.getConnectionModels(UI_TO_API[id]).catch((error) => {
        handleAuthError(error);
        throw error;
      });
    },

    saveCustomConnection(baseUrl, modelId) {
      return transport
        .putConnection("custom_openai", { baseUrl: baseUrl.trim(), modelId: modelId.trim() })
        .then((result) => {
          const mapped = mapConnection(result.connection);
          setState((draft) => {
            draft.cloud = { ...draft.cloud, custom: mapped };
          });
          return statusMessageForConnection(result.connection);
        })
        .catch((error) => {
          if (handleAuthError(error)) return "Signed out.";
          return error instanceof Error ? error.message : "Could not save the custom API.";
        });
    },

    async clearLocalCache(options = {}) {
      hydrationGeneration += 1;
      cancelCacheWrites();
      coveredSeqBySession.clear();
      const includeDrafts = options.includeDrafts === true;
      const minDraftEpoch = draftsEpoch;
      await clearLocalCacheData({
        includeDrafts,
        ...(includeDrafts ? { minDraftEpoch, draftStorage: storage } : {}),
      });
      if (includeDrafts && draftsEpoch <= minDraftEpoch) {
        clearAllDraftsInMemory();
      }
      setState((draft) => {
        draft.cacheSuspended = true;
        if (
          draft.cacheView === "hydrating" ||
          draft.cacheView === "preview" ||
          draft.cacheView === "offline"
        ) {
          draft.bots = [];
          draft.sessions = [];
          draft.archivedSessions = [];
          draft.activeBotId = "";
          draft.openSessionByBot = {};
          draft.cacheView = "none";
          draft.hydratedScope = null;
        }
      });
    },

    setLocalCacheEnabled(enabled) {
      setCacheFeatureEnabled(enabled);
      if (!enabled) {
        hydrationGeneration += 1;
        cancelCacheWrites();
        cacheScopeKey = null;
        setState((draft) => {
          draft.cacheSuspended = true;
          if (
            draft.cacheView === "hydrating" ||
            draft.cacheView === "preview" ||
            draft.cacheView === "offline"
          ) {
            draft.bots = [];
            draft.sessions = [];
            draft.archivedSessions = [];
            draft.activeBotId = "";
            draft.openSessionByBot = {};
            draft.cacheView = "none";
            draft.hydratedScope = null;
          } else if (draft.auth === "ready") {
            draft.cacheView = "none";
            draft.hydratedScope = null;
          }
        });
        return;
      }

      // Runtime enable: clear this page's suspended/paused flags, derive scope
      // from current auth state, write the scope hint cookie, and persist a
      // snapshot immediately (or trigger refresh if the device id is not yet known).
      resumeLocalCache();
      const scopeKey = state.approvalDevice?.id ?? null;
      if (state.auth === "ready") {
        if (scopeKey) {
          cacheScopeKey = scopeKey;
          setState((draft) => {
            draft.cacheView = "live";
            draft.hydratedScope = scopeKey;
            draft.cacheSuspended = false;
          });
          const snapshotBots = state.bots
            .map((bot) => projectCachedBot(bot))
            .filter((bot): bot is NonNullable<typeof bot> => bot !== null);
          const snapshotSessions: CacheRefreshSession[] = [
            ...state.sessions,
            ...state.archivedSessions,
          ]
            .filter((session) => session.kind !== "work" && !session.fromCache)
            .map((session) => {
              const firstAt = session.messages[0]?.createdAt ?? session.lastOpenedAt;
              const lastAt = session.messages.at(-1)?.createdAt ?? session.lastOpenedAt;
              return {
                id: session.id,
                botId: session.botId,
                title: session.title,
                ...(session.kind === "chat" ? { kind: "chat" as const } : {}),
                archivedAt: session.archivedAt,
                lastOpenedAt: session.lastOpenedAt,
                createdAt: firstAt,
                updatedAt: lastAt,
              };
            });
          const activeSessionId = state.openSessionByBot[state.activeBotId];
          const activeSession = activeSessionId
            ? state.sessions.find(
                (session) =>
                  session.id === activeSessionId && session.botId === state.activeBotId,
              )
            : undefined;
          let activeHistoryInput: CacheHistoryInput | null = null;
          if (
            activeSession &&
            activeSession.kind !== "work" &&
            activeSession.archivedAt === null &&
            activeSession.loaded !== false &&
            !activeSession.fromCache &&
            !staleAfterReset.has(activeSession.id) &&
            !closedChats.has(activeSession.id)
          ) {
            const covered = Math.max(
              coveredSeqBySession.get(activeSession.id) ?? 0,
              includedSeqBySession.get(activeSession.id) ?? 0,
              lastEventSeqBySession.get(activeSession.id) ?? 0,
            );
            rememberCoveredSeq(activeSession.id, covered);
            activeHistoryInput = {
              botId: activeSession.botId,
              sessionId: activeSession.id,
              title: activeSession.title,
              lastOpenedAt: activeSession.lastOpenedAt,
              snapshotSeq: includedSeqBySession.get(activeSession.id) ?? covered,
              coveredSeq: covered,
              messages: activeSession.messages
                .filter((message) => !message.delivery)
                .map((message) => projectCachedMessage(message as unknown as ApiMessage)),
              archivedAt: activeSession.archivedAt,
            };
          }
          const commitScope = scopeKey;
          const openMap = { ...state.openSessionByBot };
          const activeBotId = state.activeBotId;
          const priorHint = readCacheScopeHint();
          if (!priorHint || priorHint === commitScope) {
            writeCacheScopeHint(commitScope);
          }
          void (async () => {
            try {
              if (priorHint && priorHint !== commitScope) {
                await discardUntrustedCache("scope_changed");
                if (!cacheFeatureEnabled() || cacheScopeKey !== commitScope) return;
                writeCacheScopeHint(commitScope);
              }
              await writeRefreshSnapshot({
                scopeKey: commitScope,
                activeBotId,
                openSessionByBot: openMap,
                bots: snapshotBots,
                sessions: snapshotSessions,
                activeHistory: activeHistoryInput,
              });
            } catch {
              // Cache is rebuildable; network state stays live.
            }
          })();
          return;
        }
        // Device id is not available yet; trigger a refresh to fetch it and seed cache.
        cacheScopeKey = null;
        setState((draft) => {
          draft.cacheView = "none";
          draft.hydratedScope = null;
          draft.cacheSuspended = false;
        });
        void refresh().catch(() => undefined);
        return;
      }

      setState((draft) => {
        draft.cacheView = "none";
        draft.hydratedScope = null;
        draft.cacheSuspended = false;
      });
      if (state.auth === "error") {
        void refresh().catch(() => undefined);
      } else if (state.auth === "loading") {
        startCacheHydration();
      }
    },
  };

  function clearConnectedPairing(draft: AppState): void {
    if (draft.pairing?.connectedMachine) draft.pairing = null;
  }

  function ensurePairingState(draft: AppState): void {
    if (!draft.machinesAvailable) return;
    const current = draft.pairing;
    if (current && !current.connectedMachine && now() < current.expiresAt) return;
    // Never create a pairing code on load or expiry: making a code needs the
    // owner's passkey, so the pairing screen waits for the button press.
    draft.pairing = null;
  }

  function onWindowOnline(): void {
    setState((draft) => {
      draft.online = true;
    });
    if (pendingPushTarget) void resolvePushTarget(pendingPushTarget);
    if (state.cacheView === "offline") void refresh();
  }

  function onWindowOffline(): void {
    setState((draft) => {
      draft.online = false;
    });
  }

  if (typeof window !== "undefined") {
    window.addEventListener("online", onWindowOnline);
    window.addEventListener("offline", onWindowOffline);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onRunWatchdogVisibility);
  }

  cacheControlUnsubscribe = onCacheControl(handleCacheControl);
  startCacheHydration();
  void refresh();

  const guardedActions = createPreviewActionGuard(
    actions,
    () => cacheReadOnlyView() && !state.passkeyStep,
  );

  return {
    ...guardedActions,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const PREVIEW_READONLY_MESSAGE = "本机副本为只读，联网更新完成后才能操作。";

export class PreviewReadOnlyError extends Error {
  readonly code = "PREVIEW_READONLY" as const;
  readonly action: string;

  constructor(action: string, message = PREVIEW_READONLY_MESSAGE) {
    super(message);
    this.name = "PreviewReadOnlyError";
    this.action = action;
  }
}

export type PreviewActionPolicy =
  | "allow"
  | "refuse_void"
  | "refuse_async_void"
  | "refuse_false"
  | "refuse_async_false"
  | "refuse_error_string"
  | "refuse_async_error_string"
  | "refuse_async_null"
  | "refuse_async_ok_error"
  | "refuse_async_ok_message"
  | "refuse_async_status_failed"
  | "refuse_async_removal"
  | "refuse_async_failure"
  | "refuse_async_connect_provider"
  | "refuse_reject_async";

/**
 * Exhaustive classification of every AppActions method during read-only local
 * cache preview/offline mode. Typed against `keyof AppActions` so adding a new
 * action fails typecheck and unit tests until explicitly classified.
 */
export const PREVIEW_ACTION_POLICY = {
  // Local readonly navigation, draft editing, cache controls and refresh.
  selectSession: "allow",
  selectBotTopSession: "allow",
  setDraft: "allow",
  toggleSessions: "allow",
  expandBotsBot: "allow",
  setToast: "allow",
  openScreen: "allow",
  openRoot: "allow",
  openBots: "allow",
  openAppSettings: "allow",
  replaceScreen: "allow",
  backScreen: "allow",
  closeModal: "allow",
  openBotComputers: "allow",
  openMachineFromComputers: "allow",
  openMachineFromBot: "allow",
  dispatch: "allow",
  destroy: "allow",
  clearLocalCache: "allow",
  setLocalCacheEnabled: "allow",
  refresh: "allow",

  // Refused sync void actions.
  loadOlderHistory: "refuse_void",
  sendMessage: "refuse_void",
  attachFiles: "refuse_void",
  removePendingAttachment: "refuse_void",
  retryPendingAttachment: "refuse_void",
  removeQueuedMessage: "refuse_void",
  clearQueuedMessages: "refuse_void",
  dispatchQueuedMessage: "refuse_void",
  interruptQueuedMessages: "refuse_void",
  pauseRun: "refuse_void",
  resumeRun: "refuse_void",
  stopRun: "refuse_void",
  togglePin: "refuse_void",
  chooseComputer: "refuse_void",
  setTheme: "refuse_void",
  setAutoMemory: "refuse_void",
  setSessionPresence: "refuse_void",
  setDelegateToCodex: "refuse_void",
  undoMemory: "refuse_void",
  restoreMemory: "refuse_void",
  deleteMemory: "refuse_void",
  saveMachineAccess: "refuse_void",
  startPairing: "refuse_void",
  setGatewayBilling: "refuse_void",
  setGatewayId: "refuse_void",
  setGatewayModel: "refuse_void",
  setChatGptState: "refuse_void",
  setCustomState: "refuse_void",
  disconnectConnection: "refuse_void",
  createBot: "refuse_void",
  createSession: "refuse_void",
  retryMessage: "refuse_void",
  discardFailedMessage: "refuse_void",
  clickReply: "refuse_void",
  createInvite: "refuse_void",
  loadPasskeyStatus: "refuse_void",
  closePasskeyStep: "refuse_void",
  loadMemories: "refuse_void",
  loadConnectors: "refuse_void",
  loadSecrets: "refuse_void",
  loadRoutines: "refuse_void",
  openRoutineChat: "refuse_void",
  openDeck: "refuse_void",
  closeDeck: "refuse_void",
  setDeckDraft: "refuse_void",
  openWorkThread: "refuse_void",
  loadUsage: "refuse_void",
  loadPushConfig: "refuse_void",
  openApprovalTarget: "refuse_void",

  // Refused async Promise<void> actions.
  dismissPasskeyNotice: "refuse_async_void",
  loadMachines: "refuse_async_void",
  cancelChatGptDeviceLogin: "refuse_async_void",
  setConnectorBotEnabled: "refuse_async_void",
  allowConnectorReadTools: "refuse_async_void",
  setConnectorToolPolicy: "refuse_async_void",
  loadDeck: "refuse_async_void",
  loadOutputs: "refuse_async_void",
  loadWorks: "refuse_async_void",
  loadMoreDeck: "refuse_async_void",
  acknowledgeUsageNotices: "refuse_async_void",

  // Refused sync boolean actions.
  selectModel: "refuse_false",
  simulateCodeEntry: "refuse_false",

  // Refused async Promise<boolean> actions.
  editMemory: "refuse_async_false",
  renameBot: "refuse_async_false",
  saveSoul: "refuse_async_false",
  archiveSession: "refuse_async_false",
  restoreSession: "refuse_async_false",
  deleteSession: "refuse_async_false",
  loadDevices: "refuse_async_false",
  loadPasskeys: "refuse_async_false",
  removeMachine: "refuse_async_false",
  deleteRoutine: "refuse_async_false",
  pauseRoutine: "refuse_async_false",
  resumeRoutine: "refuse_async_false",
  deleteWork: "refuse_async_false",

  // Refused sync string | null error-returning actions.
  addMachineNote: "refuse_error_string",
  approveComputer: "refuse_error_string",

  // Refused async Promise<string | null> or Promise<T | string> error-returning actions.
  setBotOutlawMode: "refuse_async_error_string",
  updateBotLimits: "refuse_async_error_string",
  setRunNotifications: "refuse_async_error_string",
  deleteBot: "refuse_async_error_string",
  renameSession: "refuse_async_error_string",
  loadArchivedSessions: "refuse_async_error_string",
  loadArchiveRetention: "refuse_async_error_string",
  saveArchiveRetention: "refuse_async_error_string",
  exportData: "refuse_async_error_string",
  checkPasskey: "refuse_async_error_string",
  setApprovalWindow: "refuse_async_error_string",
  undoPasskeyNotice: "refuse_async_error_string",
  signInWithPasskey: "refuse_async_error_string",
  renameMachine: "refuse_async_error_string",
  updateMachine: "refuse_async_error_string",
  resetMachineAgentUsage: "refuse_async_error_string",
  addMemory: "refuse_async_error_string",
  saveGatewayConnection: "refuse_async_error_string",
  saveChatGptConnection: "refuse_async_error_string",
  refreshChatGptConnection: "refuse_async_error_string",
  saveChatGptModel: "refuse_async_error_string",
  saveCustomConnection: "refuse_async_error_string",
  saveModelWindow: "refuse_async_error_string",
  deleteConnector: "refuse_async_error_string",
  testConnector: "refuse_async_error_string",
  signOutConnector: "refuse_async_error_string",
  decideApproval: "refuse_async_error_string",
  cancelSecretRequest: "refuse_async_error_string",
  deleteSecret: "refuse_async_error_string",
  createRoutine: "refuse_async_error_string",
  updateRoutine: "refuse_async_error_string",
  runRoutine: "refuse_async_error_string",
  cancelTask: "refuse_async_error_string",
  restoreTask: "refuse_async_error_string",
  startChat: "refuse_async_error_string",
  resolveTask: "refuse_async_error_string",
  undoSoulChange: "refuse_async_error_string",
  loadMemoryBatch: "refuse_async_error_string",
  undoMemoryBatch: "refuse_async_error_string",
  restoreSoul: "refuse_async_error_string",
  loadWorkSwitchOptions: "refuse_async_error_string",
  saveUsageSettings: "refuse_async_error_string",
  enablePushNotifications: "refuse_async_error_string",
  disablePushNotifications: "refuse_async_error_string",
  sendTestPushNotification: "refuse_async_error_string",

  // Refused async Promise<T | null> loaders (null means unavailable).
  loadStepRules: "refuse_async_null",
  removeStepRule: "refuse_async_null",
  loadDreamStatus: "refuse_async_null",
  loadSoulVersions: "refuse_async_null",
  loadWorkDetail: "refuse_async_null",

  // Refused async structured result actions.
  agentControl: "refuse_async_ok_error",
  sendWorkMessage: "refuse_async_ok_error",
  controlWork: "refuse_async_ok_error",
  switchWorkAgent: "refuse_async_ok_error",
  dismissWorkStall: "refuse_async_ok_error",

  submitForm: "refuse_async_ok_message",
  saveProviderConnection: "refuse_async_ok_message",
  fulfilSecretRequest: "refuse_async_ok_message",
  replaceSecret: "refuse_async_ok_message",
  resolveUnknown: "refuse_async_ok_message",
  inboxCallDetails: "refuse_async_ok_message",

  addPasskey: "refuse_async_status_failed",
  confirmPasskey: "refuse_async_status_failed",
  startChatGptDeviceLogin: "refuse_async_status_failed",
  pollChatGptDeviceLogin: "refuse_async_status_failed",

  revokeDevice: "refuse_async_removal",
  logout: "refuse_async_removal",
  removePasskey: "refuse_async_removal",

  setRequirePasskey: "refuse_async_failure",
  createConnector: "refuse_async_failure",
  updateConnector: "refuse_async_failure",
  beginConnectorSignIn: "refuse_async_failure",

  connectProvider: "refuse_async_connect_provider",

  // Refused async catalog loaders whose error contract is rejection.
  loadChatGptModels: "refuse_reject_async",
  loadGatewayGateways: "refuse_reject_async",
  loadGatewayModels: "refuse_reject_async",
  loadProviderModels: "refuse_reject_async",
} as const satisfies Readonly<Record<keyof AppActions, PreviewActionPolicy>>;

function isAsyncFunction(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  return (
    fn.constructor?.name === "AsyncFunction" ||
    Object.prototype.toString.call(fn) === "[object AsyncFunction]"
  );
}

function refusePreviewAction(
  action: string,
  policy: PreviewActionPolicy | undefined,
  original: unknown,
): unknown {
  switch (policy) {
    case "refuse_void":
      return undefined;
    case "refuse_async_void":
      return Promise.resolve(undefined);
    case "refuse_false":
      return false;
    case "refuse_async_false":
      return Promise.resolve(false);
    case "refuse_error_string":
      return PREVIEW_READONLY_MESSAGE;
    case "refuse_async_error_string":
      return Promise.resolve(PREVIEW_READONLY_MESSAGE);
    case "refuse_async_null":
      return Promise.resolve(null);
    case "refuse_async_ok_error":
      return Promise.resolve({ ok: false, error: PREVIEW_READONLY_MESSAGE });
    case "refuse_async_ok_message":
      return Promise.resolve({ ok: false, message: PREVIEW_READONLY_MESSAGE });
    case "refuse_async_status_failed":
      return Promise.resolve({ status: "failed" as const, message: PREVIEW_READONLY_MESSAGE });
    case "refuse_async_removal":
      return Promise.resolve({
        ok: false,
        conflict: false,
        signedOut: false,
        message: PREVIEW_READONLY_MESSAGE,
      });
    case "refuse_async_failure":
      return Promise.resolve({
        cancelled: false,
        failure: PREVIEW_READONLY_MESSAGE,
        connector: null,
      });
    case "refuse_async_connect_provider":
      return Promise.resolve({
        ok: false,
        failure: PREVIEW_READONLY_MESSAGE,
        saved: false,
        needsConfirmation: false,
        existing: null,
        connectorId: null,
        name: null,
        host: null,
        toolCount: null,
        testError: null,
        enabledForBot: false,
      } satisfies ConnectProviderResult);
    case "refuse_reject_async":
      return Promise.reject(new PreviewReadOnlyError(action));
    default: {
      // Unlisted action: explicitly reject with PREVIEW_READONLY rather than
      // returning a truthy string that violates sync/boolean/void contracts.
      const error = new PreviewReadOnlyError(action);
      if (isAsyncFunction(original)) return Promise.reject(error);
      throw error;
    }
  }
}

/**
 * Read-only preview/offline enforcement at the action layer: every write or
 * network action is explicitly classified and refused here, not only disabled
 * in the UI. Unlisted actions are explicitly rejected with PREVIEW_READONLY.
 */
export function createPreviewActionGuard<T extends object>(
  targetActions: T,
  isReadOnly: () => boolean,
  policyTable: Readonly<Record<string, PreviewActionPolicy>> = PREVIEW_ACTION_POLICY,
): T {
  return new Proxy(targetActions, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (typeof property === "string" && isReadOnly()) {
          const policy = Object.prototype.hasOwnProperty.call(policyTable, property)
            ? policyTable[property]
            : undefined;
          if (policy !== "allow") {
            return refusePreviewAction(property, policy, value);
          }
        }
        return value.apply(receiver, args);
      };
    },
  });
}

