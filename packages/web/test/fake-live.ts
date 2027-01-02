import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  DEFAULT_ROUTINE_RUN_IN,
  MAX_ARCHIVE_RETENTION_DAYS,
  MIN_ARCHIVE_RETENTION_DAYS,
  isShorterApprovalWindow,
} from "@tinybots/protocol";
import type {
  ApiAccessChangeProof,
  ApiAppStreamCaughtUp,
  ApiRunStatesSnapshot,
  ApprovalWindowChoice,
  ApiStepRule,
  ApiFormSubmitRequest,
  ApiInboxItem,
  ApiInboxCallDetails,
  ApiInboxPage,
  ApiLearnedItem,
  ApiLearnedPage,
  ApiLearnedSoul,
  ApiDreamStatus,
  ApiMemoryBatch,
  ApiMemoryBatchReceipt,
  ApiMemoryUse,
  ApiMemoryBatchUndo,
  ApiOutputItem,
  ApiOutputsResponse,
  ApiResolveUnknownResult,
  ApiSendToWorkResult,
  ApiTaskDecision,
  ApiUnknownDecision,
  ApiWorkControlAction,
  ApiWorkControlResult,
  ApiWorkSwitchOptions,
  WorkLocalAgent,
  ApiWorkDetailResponse,
  ApiWorkItem,
  ApiWorkJob,
  ApiWorkListResponse,
  ApiWorkMessage,
  ApiWorkMessageRequest,
  ApiWorkPage,
  ApiWorkV2,
  ApiAppEvent,
  ApiArchiveSessionRequest,
  ApiAttachment,
  ApiAttachmentUploadRequest,
  ApiApproval,
  ApiApprovalDecision,
  ApiApprovalDevice,
  ApiApprovalProof,
  ApiPasskeyNotice,
  ApiPasskeyStep,
  ApiBot,
  ApiBlocked,
  ApiChatGptDeviceLogin,
  ApiCodexModelCatalog,
  ApiConnection,
  ApiConnector,
  ApiConnectorTool,
  ApiCreateRoutineRequest,
  ApiEvent,
  ApiGatewayList,
  ApiGatewayModel,
  ApiGatewayModelCatalog,
  ApiHistory,
  ApiInterruptQueueResult,
  ApiMachine,
  ApiMemory,
  ApiMessage,
  ApiMessageOutcome,
  ApiModelConnectionsResponse,
  ApiPushConfig,
  ApiPushSubscription,
  ApiProviderCatalogKind,
  ApiProviderModel,
  ApiProviderModelCatalog,
  ApiPushTestResult,
  ApiQueuedMessage,
  ApiRoutine,
  ApiRun,
  ApiRunRoutineResult,
  ApiSecretEntry,
  ApiSecretFulfilRequest,
  ApiSecretList,
  ApiSecretRequest,
  ApiSoulHistory,
  ApiSoulVersion,
  ApiSecretWarning,
  ApiSendMessageResult,
  ApiSendMode,
  ApiSendResult,
  ApiSession,
  ApiUpdateRoutineRequest,
  ApiUsageSettings,
  ApiUsageSettingsPatch,
  ApiUsageSummary,
  ApiUsageTotals,
  SecretConsumerKind,
} from "@tinybots/protocol";
import {
  MEMORY_RANDOM_TEXT_MESSAGE,
  choiceMessage,
  decodeHistoryCursor,
  encodeHistoryCursor,
  filterMemoryText,
  mismatchedKeyProvider,
} from "@tinybots/protocol";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import { CHATGPT_DEFAULT_MODEL } from "../src/lib/api";
import {
  LiveApiError,
  type LiveDevice,
  type LiveDeviceRemovalChoice,
  type LiveDeviceRemovalResult,
  type LiveStreamHandlers,
  type LiveInvite,
  type LivePageQuery,
  type LivePasskey,
  type LivePasskeyChange,
  type LivePasskeyChangeResult,
  type LivePasskeyList,
  type LiveTransport,
} from "../src/lib/live";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const API_IDS: Record<string, { kind: ApiConnection["kind"]; label: string }> = {
  ai_gateway: { kind: "ai_gateway", label: "Cloudflare AI Gateway" },
  chatgpt_legacy: { kind: "chatgpt_legacy", label: "ChatGPT (Codex)" },
  custom_openai: { kind: "custom_openai", label: "Custom OpenAI-compatible API" },
  opencode_go: { kind: "opencode_go", label: "OpenCode Go" },
  openrouter: { kind: "openrouter", label: "OpenRouter" },
};

const FAKE_CODEX_MODELS: ApiCodexModelCatalog["models"] = [
  {
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3-Astra",
    description: "Our most capable and intuitive model.",
    priority: 1,
    defaultReasoningLevel: "low",
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    description: "Previous generation model for complex coding and professional work.",
    priority: 2,
    defaultReasoningLevel: "low",
  },
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    description: "Fast, go-to model for coding and everyday work.",
    priority: 3,
    defaultReasoningLevel: "low",
  },
  {
    id: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    description: "Efficient model that excels at visual understanding and computer use.",
    priority: 5,
    defaultReasoningLevel: "low",
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    description: "Previous generation model for coding and everyday work.",
    priority: 6,
    defaultReasoningLevel: "low",
  },
  {
    id: "gpt-6-astra",
    displayName: "GPT-6-Astra",
    description: "Previous generation model for complex coding and professional work.",
    priority: 7,
    defaultReasoningLevel: "low",
  },
  {
    id: "gpt-6-sol",
    displayName: "GPT-6-Sol",
    description: "Earlier model for coding and everyday work.",
    priority: 8,
    defaultReasoningLevel: "medium",
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    description: "Fast and affordable model for easier tasks.",
    priority: 9,
    defaultReasoningLevel: "medium",
  },
  {
    id: "gpt-5.6-luna",
    displayName: "GPT-5.6-Luna",
    description: "Earlier fast model for simpler tasks.",
    priority: 12,
    defaultReasoningLevel: "medium",
  },
];

function fakeModel(
  id: string,
  name: string,
  description: string,
  contextWindow: number,
  maxTokens: number,
  input: ApiProviderModel["input"],
  options: { recommended?: boolean; free?: boolean; supportsTools?: boolean } = {},
): ApiProviderModel {
  return {
    id,
    name,
    displayName: name,
    description,
    contextWindow,
    maxTokens,
    input,
    supportsTools: options.supportsTools ?? true,
    recommended: options.recommended ?? false,
    free: options.free ?? false,
  };
}

export const FAKE_PROVIDER_CATALOGS: Record<ApiProviderCatalogKind, ApiProviderModelCatalog> = {
  opencode_go: {
    provider: "opencode_go",
    models: [
      fakeModel(
        "deepseek-v4.1-flash",
        "DeepSeek V4.1 Flash 1214",
        "December 14 update of DeepSeek V4.1 Flash for long-horizon agentic work, coding and computer use.",
        1_000_000,
        384_000,
        ["text", "image"],
        { recommended: true },
      ),
      fakeModel(
        "deepseek-v4-pro",
        "DeepSeek V4 Pro",
        "Flagship DeepSeek model for coding, reasoning and agentic work.",
        1_000_000,
        384_000,
        ["text"],
      ),
      fakeModel(
        "iceman-contributor-free",
        "Iceman Contributor Free",
        "Free community chat model.",
        128_000,
        32_000,
        ["text"],
        { free: true },
      ),
      fakeModel(
        "beam-contributor",
        "Beam Contributor",
        "Free contributor chat model.",
        128_000,
        32_000,
        ["text"],
        { free: true },
      ),
      fakeModel(
        "subq-savant-1.4-free",
        "SubQ Savant 1.4 Free",
        "Free Savant chat model.",
        128_000,
        32_000,
        ["text"],
        { free: true },
      ),
    ],
    defaultModelId: "deepseek-v4.1-flash",
    recommendedModelId: "deepseek-v4.1-flash",
    source: "live",
    status: "ok",
  },
  openrouter: {
    provider: "openrouter",
    models: [
      fakeModel(
        "deepseek/deepseek-v4.1-flash-1214",
        "DeepSeek: DeepSeek V4.1 Flash 1214",
        "Inexpensive, tool-capable DeepSeek V4.1 Flash with a 1M context window.",
        1_048_576,
        943_718,
        ["text", "image"],
        { recommended: true },
      ),
      fakeModel(
        "openai/gpt-6.2-sol",
        "OpenAI: GPT-6.2 Sol",
        "Fast OpenAI model for coding and everyday agentic work, with tool calling.",
        1_050_000,
        128_000,
        ["text", "image"],
      ),
      fakeModel(
        "openai/gpt-6.3-astra",
        "OpenAI: GPT-6.3 Astra",
        "OpenAI flagship model for complex coding and professional work, with tools.",
        1_050_000,
        128_000,
        ["text", "image"],
      ),
    ],
    defaultModelId: "deepseek/deepseek-v4.1-flash-1214",
    recommendedModelId: "deepseek/deepseek-v4.1-flash-1214",
    source: "live",
    status: "ok",
  },
};



const FAKE_GATEWAY_GATEWAYS: ApiGatewayList = {
  gateways: [
    { id: "gw", name: "Default Gateway" },
    { id: "gw-lab", name: "Lab Gateway" },
    { id: "tinybot", name: "tinybot" },
  ],
  source: "live",
  status: "ok",
};

const FAKE_GATEWAY_MODELS: ApiGatewayModel[] = [
  {
    id: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash 1214",
    provider: "DeepSeek",
    source: "workers_ai",
    recommended: true,
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    input: ["text", "image"],
    supportsTools: true,
  },
  {
    id: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash 1017",
    provider: "DeepSeek",
    source: "workers_ai",
    recommended: false,
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    input: ["text", "image"],
    supportsTools: true,
  },
  {
    id: "openai/gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    provider: "OpenAI",
    source: "catalog",
    recommended: false,
    supportsTools: true,
  },
  {
    id: "anthropic/claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    provider: "Anthropic",
    source: "catalog",
    recommended: false,
    supportsTools: true,
  },
  {
    id: "openai/gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    provider: "OpenAI",
    source: "catalog",
    recommended: false,
    supportsTools: true,
  },
];

const FAKE_GATEWAY_MODEL_CATALOG: ApiGatewayModelCatalog = {
  models: FAKE_GATEWAY_MODELS,
  defaultModelId: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  recommendedModelId: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
  source: "live",
  status: "ok",
};

export class FakeLiveServer implements LiveTransport {
  private counter = 0;
  private acceptedSends = new Map<string, ApiSendMessageResult>();
  pairingCodeCalls = 0;
  bots: ApiBot[] = [];
  retentionDays: number | null = DEFAULT_ARCHIVE_RETENTION_DAYS;
  sessions = new Map<string, ApiSession[]>();
  messages = new Map<string, ApiMessage[]>();
  queuedMessages = new Map<string, ApiQueuedMessage[]>();
  runs = new Map<string, ApiRun>();
  events = new Map<string, ApiEvent[]>();
  listeners = new Set<{
    getCursors: () => Readonly<Record<string, number>>;
    handlers: LiveStreamHandlers;
    connected: boolean;
  }>();
  memoryBatches = new Map<string, ApiMemoryBatch>();
  dreamStatus: ApiDreamStatus = { failure: null, refused: null };
  /** Batch lines by chat. */
  batchReceipts = new Map<string, ApiMemoryBatchReceipt[]>();
  /** Runs by chat that could not see all memories. */
  memoryUses = new Map<string, ApiMemoryUse[]>();
  /** Soul history by bot, newest first. */
  soulVersions = new Map<string, ApiSoulVersion[]>();
  streamConnections = 0;
  /** Watchdog response returned by getRunStates(); tests set it explicitly. */
  runStatesSnapshot: ApiRunStatesSnapshot = { at: 0, bots: [] };
  runStatesError: unknown = null;
  connections: ApiConnection[] = [
    {
      id: "ai_gateway",
      kind: "ai_gateway",
      label: "Cloudflare AI Gateway",
      status: "not_configured",
      config: {},
      hasSecret: false,
      updatedAt: 1,
    },
    {
      id: "chatgpt_legacy",
      kind: "chatgpt_legacy",
      label: "ChatGPT (Codex)",
      status: "not_configured",
      config: {},
      hasSecret: false,
      updatedAt: 1,
    },
    {
      id: "custom_openai",
      kind: "custom_openai",
      label: "Custom OpenAI-compatible API",
      status: "not_configured",
      config: {},
      hasSecret: false,
      updatedAt: 1,
    },
    {
      id: "opencode_go",
      kind: "opencode_go",
      label: "OpenCode Go",
      status: "not_configured",
      config: { modelId: "deepseek-v4.1-flash" },
      hasSecret: false,
      updatedAt: 1,
    },
    {
      id: "openrouter",
      kind: "openrouter",
      label: "OpenRouter",
      status: "not_configured",
      config: { modelId: "deepseek/deepseek-v4.1-flash-1214" },
      hasSecret: false,
      updatedAt: 1,
    },
  ];
  memories: ApiMemory[] = [];
  connectors: ApiConnector[] = [];
  connectorTools: ApiConnectorTool[] = [];
  approvals = new Map<string, ApiApproval>();
  machines: ApiMachine[] = [];
  routines: ApiRoutine[] = [];
  work: ApiWorkItem[] = [];
  inbox: ApiInboxItem[] = [];
  learned: ApiLearnedItem[] = [];
  works: ApiWorkV2[] = [];
  workMessages = new Map<string, ApiWorkMessage[]>();
  workJobs = new Map<string, ApiWorkJob[]>();
  outputs: ApiOutputItem[] = [];
  nextWaitingBehind: string | undefined = undefined;
  usage: ApiUsageSummary | null = null;
  devices: LiveDevice[] = [];
  passkeys: LivePasskey[] = [];
  passkeyStep: ApiPasskeyStep | null = null;
  passkeyNotices: ApiPasskeyNotice[] = [];
  /** Undo answers as if this device had made the change. */
  undoSignsOut = false;
  approvalDevice: ApiApprovalDevice | null = null;
  /** Adding needs an existing passkey to say yes, as the Hub does. */
  passkeyConfirm = false;
  private waitingPasskey: LivePasskey | null = null;
  invites: LiveInvite[] = [];
  calls: Array<{ method: string; args: unknown[] }> = [];
  uploadedAttachments = new Map<string, { attachment: ApiAttachment; data: string }>();
  activeRuns = new Map<string, ApiRun>();
  pushSubscriptions: ApiPushSubscription[] = [];
  pushTestResult: ApiPushTestResult = { sent: 1, failed: 0 };
  runNotifications = true;
  presence: Array<{ botId: string; sessionId: string; viewing: boolean }> = [];
  chatGptDevice: ApiChatGptDeviceLogin = { status: "not_started" };
  chatGptDeviceStart: ApiChatGptDeviceLogin | null = null;
  chatGptDevicePolls: ApiChatGptDeviceLogin[] = [];
  chatGptModels: ApiCodexModelCatalog = {
    models: FAKE_CODEX_MODELS.map((model) => ({ ...model })),
    defaultModelId: CHATGPT_DEFAULT_MODEL,
    source: "live",
    status: "ok",
  };

  config = {
    failSoulHistory: false,
    auth401: false,
    memories404: false,
    machines404: false,
    autoReply: true,
    replyChunks: ["Hello", " from the Hub."],
    nextBlocked: null as ApiBlocked | null,
    failSend: false,
    /** Accept (or queue) the next send, then drop its response once. */
    loseNextSendResponse: false,
    failUpdateBot: null as string | null,
    /** Delays the response (and the echo) so tests can inspect the pending state. */
    sendWait: null as Promise<void> | null,
    tokenExpired: false,
    finishBeforeResponse: null as { status: "done" | "failed" | "stopped"; text: string } | null,
    connectorTestError: null as string | null,
    connectorOAuth: null as null | "sign_in" | "reauth" | "unsupported",
    connectorSignInUrl: "https://auth.example.test/authorize",
    failRunRoutine: null as string | null,
    runRoutineWaits: false,
    unreachableAnswers: 0,
    /** The bot can no longer find the exact call of an unknown result. */
    callsAreGone: false,
    failPasskey: false,
    failExport: false,
    /** What the Hub answers a passkey check with, by its stable code. */
    passkeyProofError: null as { status: number; code: string } | null,
    passkeyAvailableError: null as number | null,
    failListPasskeys: false,
    listPasskeysWait: null as Promise<void> | null,
    failListApprovals: false,
    failRemoveDevice: false,
    deviceRemovalConflict: false,
    failRemovePasskey: false,
    passkeyRemovalConflict: false,
    failChatGptDeviceStart: null as string | null,
    failPutConnection: null as string | null,
    providerCatalogs: {} as Partial<Record<ApiProviderCatalogKind, ApiProviderModelCatalog>>,
    failProviderCatalogs: {} as Partial<Record<ApiProviderCatalogKind, string>>,
    failChatGptModels: null as string | null,
    failGatewayGateways: null as string | null,
    /** Simulate missing optional Cloudflare API discovery credentials. */
    gatewayDiscoveryUnavailable: false,
    gatewayGateways: null as ApiGatewayList | null,
    failGatewayModels: null as string | null,
    gatewayModels: null as ApiGatewayModelCatalog | null,
    /** Simulate a Worker without an AI binding. */
    gatewayAvailable: true,
    gatewayNotice: null as string | null,
    /** Simulate a Worker AI_GATEWAY_ID default. */
    gatewayDefaultId: "default",
  };

  /** Runs before getHistory takes its snapshot, for ordering tests. */
  beforeHistory: ((botId: string, sessionId: string) => void) | null = null;

  /** Simulated persistent event high watermark for windowed history snapshots. */
  historyHighWater = 0;

  private id(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }

  private maybeLoseSendResponse(): void {
    if (!this.config.loseNextSendResponse) return;
    this.config.loseNextSendResponse = false;
    throw new LiveApiError(0, "network_error", "Network error. Check your connection.");
  }

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  private requireAuth(): void {
    if (this.config.auth401) {
      throw new LiveApiError(401, "unauthorized", "unauthorized");
    }
  }

  activeRunsForBot(botId: string): ApiRun[] {
    return [...this.activeRuns.values()].filter((run) => run.botId === botId);
  }

  private withActiveRuns(bot: ApiBot): ApiBot {
    return { ...bot, activeRuns: this.activeRunsForBot(bot.id) };
  }

  async getBots(): Promise<{ bots: ApiBot[] }> {
    this.record("getBots");
    this.requireAuth();
    return { bots: this.bots.map((bot) => this.withActiveRuns(bot)) };
  }

  async getBot(botId: string): Promise<{ bot: ApiBot }> {
    this.record("getBot", botId);
    this.requireAuth();
    const bot = this.bots.find((candidate) => candidate.id === botId);
    if (!bot) throw new LiveApiError(404, "bot_not_found", "bot not found");
    return { bot: this.withActiveRuns(bot) };
  }

  async createBot(input: {
    name: string;
    themeColor?: string;
    avatar?: string;
    personality?: string;
    soul?: string;
    modelConnectionId?: string | null;
    modelId?: string | null;
    autoMemory?: boolean;
    computerMode?: ApiBot["computerMode"];
    runTokenLimit?: number | null;
    runMoneyLimitUsd?: number | null;
    routineCaps?: boolean;
  }): Promise<{ bot: ApiBot }> {
    this.record("createBot", input);
    this.requireAuth();
    const now = Date.now();
    let botId = this.id("bot");
    while (this.bots.some((candidate) => candidate.id === botId)) botId = this.id("bot");
    const bot: ApiBot = {
      id: botId,
      name: input.name,
      themeColor: (input.themeColor ?? "mint-deep") as ApiBot["themeColor"],
      avatar: (input.avatar ?? "auto") as ApiBot["avatar"],
      personality: input.personality ?? "Warm, curious and concise.",
      soul: input.soul ?? `You are ${input.name}, a helpful personal assistant.`,
      modelConnectionId: input.modelConnectionId ?? null,
      modelId: input.modelId ?? null,
      autoMemory: input.autoMemory !== false,
      computerMode: input.computerMode ?? "auto",
      pinnedMachineId: null,
      runTokenLimit: input.runTokenLimit ?? null,
      runMoneyLimitUsd: input.runMoneyLimitUsd ?? null,
      routineCaps: input.routineCaps !== false,
      createdAt: now,
      updatedAt: now,
    };
    this.bots.push(bot);
    this.sessions.set(bot.id, []);
    return { bot };
  }

  async updateBot(
    botId: string,
    patch: {
      name?: string;
      themeColor?: string;
      avatar?: string;
      personality?: string;
      soul?: string;
      soulVersion?: number;
      soulLocks?: string[];
      modelConnectionId?: string | null;
      modelId?: string | null;
      autoMemory?: boolean;
      computerMode?: ApiBot["computerMode"];
      pinnedMachineId?: string | null;
      runTokenLimit?: number | null;
      runMoneyLimitUsd?: number | null;
      routineCaps?: boolean;
    },
  ): Promise<{ bot: ApiBot }> {
    this.record("updateBot", botId, patch);
    this.requireAuth();
    if (this.config.failUpdateBot) {
      throw new LiveApiError(500, "update_failed", this.config.failUpdateBot);
    }
    const bot = this.bots.find((candidate) => candidate.id === botId);
    if (!bot) throw new LiveApiError(404, "bot_not_found", "bot not found");
    if (patch.name !== undefined) bot.name = patch.name;
    if (patch.themeColor !== undefined) bot.themeColor = patch.themeColor as ApiBot["themeColor"];
    if (patch.avatar !== undefined) bot.avatar = patch.avatar as ApiBot["avatar"];
    if (patch.personality !== undefined) bot.personality = patch.personality;
    if (patch.soul !== undefined && patch.soul !== bot.soul) {
      const version = bot.soulVersion ?? 1;
      if (patch.soulVersion !== undefined && patch.soulVersion !== version) {
        throw new LiveApiError(409, "soul_stale", "The soul changed since you opened it. Nothing was saved.");
      }
      this.putSoul(bot, patch.soul, null);
    }
    if (patch.soulLocks !== undefined) bot.soulLocks = patch.soulLocks;
    if (patch.modelConnectionId !== undefined) bot.modelConnectionId = patch.modelConnectionId;
    if (patch.modelId !== undefined) bot.modelId = patch.modelId;
    if (patch.autoMemory !== undefined) bot.autoMemory = patch.autoMemory;
    if (patch.computerMode !== undefined) bot.computerMode = patch.computerMode;
    if (patch.pinnedMachineId !== undefined) {
      bot.pinnedMachineId = patch.pinnedMachineId;
      if (patch.pinnedMachineId !== null && patch.computerMode === undefined) {
        bot.computerMode = "auto";
      }
    }
    if (bot.computerMode === "none") bot.pinnedMachineId = null;
    if (patch.runTokenLimit !== undefined) bot.runTokenLimit = patch.runTokenLimit;
    if (patch.runMoneyLimitUsd !== undefined) bot.runMoneyLimitUsd = patch.runMoneyLimitUsd;
    if (patch.routineCaps !== undefined) bot.routineCaps = patch.routineCaps;
    bot.updatedAt = Date.now();
    return { bot: this.withActiveRuns(bot) };
  }

  private putSoul(bot: ApiBot, soul: string, restoredFrom: number | null): void {
    bot.soul = soul;
    bot.soulVersion = (bot.soulVersion ?? 1) + 1;
    this.soulVersions.set(bot.id, [
      {
        version: bot.soulVersion,
        soul,
        locks: bot.soulLocks ?? [],
        author: "owner",
        restoredFrom,
        changeId: null,
        at: Date.now(),
      },
      ...(this.soulVersions.get(bot.id) ?? []),
    ]);
  }

  async listSoulVersions(botId: string, before = Infinity): Promise<ApiSoulHistory> {
    this.record("listSoulVersions", botId, before);
    this.requireAuth();
    if (this.config.failSoulHistory) throw new LiveApiError(500, "failed", "failed");
    const rows = (this.soulVersions.get(botId) ?? []).filter((row) => row.version < before);
    const versions = structuredClone(rows.slice(0, 20));
    return { versions, nextBefore: rows.length > 20 ? versions.at(-1)!.version : null };
  }

  async restoreSoul(botId: string, version: number, soulVersion: number): Promise<{ bot: ApiBot }> {
    this.record("restoreSoul", botId, version, soulVersion);
    this.requireAuth();
    const bot = this.bots.find((candidate) => candidate.id === botId)!;
    if (soulVersion !== bot.soulVersion) {
      throw new LiveApiError(409, "soul_stale", "The soul changed since you opened it. Nothing was saved.");
    }
    const old = this.soulVersions.get(botId)!.find((row) => row.version === version)!;
    bot.soulLocks = [...new Set([...old.locks, ...(bot.soulLocks ?? [])])];
    this.putSoul(bot, old.soul, version);
    return { bot: this.withActiveRuns(bot) };
  }

  async getSessions(botId: string): Promise<{ sessions: ApiSession[] }> {
    this.record("getSessions", botId);
    this.requireAuth();
    return {
      sessions: (this.sessions.get(botId) ?? [])
        .filter((session) => session.archivedAt == null)
        .map((session) => ({ ...session, archivedAt: null }))
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt),
    };
  }

  async listArchivedSessions(botId: string) {
    this.record("listArchivedSessions", botId);
    this.requireAuth();
    return {
      sessions: (this.sessions.get(botId) ?? [])
        .filter((session) => session.archivedAt != null && session.kind !== "work")
        .map((session) => ({ ...session })),
    };
  }

  private setArchivedAt(botId: string, sessionId: string, archivedAt: number | null) {
    this.requireAuth();
    const session = this.sessions.get(botId)?.find((item) => item.id === sessionId);
    if (!session) throw new LiveApiError(404, "session_not_found", "session not found");
    if (session.kind === "work") {
      throw new LiveApiError(400, "invalid_session_kind", "Only chats can be archived.");
    }
    session.archivedAt = archivedAt === null ? null : session.archivedAt ?? archivedAt;
    this.activeRuns.delete(sessionId);
    return { session: { ...session } };
  }

  async archiveSession(
    botId: string,
    sessionId: string,
    options?: ApiArchiveSessionRequest,
  ): Promise<{ session: ApiSession; deletedRoutineIds?: string[] }> {
    this.record("archiveSession", botId, sessionId, ...(options !== undefined ? [options] : []));
    const activeBound = this.routines.filter(
      (routine) =>
        (routine.runIn ?? "own-chat") === "origin-chat" &&
        routine.sessionId === sessionId &&
        routine.cancelledAt == null &&
        routine.enabled &&
        routine.nextRunAt !== null,
    );
    if (activeBound.length > 0) {
      const confirmedIds = new Set(options?.confirmedRoutineIds ?? []);
      const allConfirmed =
        options?.confirmDeleteScheduledTasks === true &&
        activeBound.every((routine) => confirmedIds.has(routine.id));
      if (!allConfirmed) {
        const names = activeBound.map((routine) => `"${routine.name}"`).join(", ");
        const noun = activeBound.length === 1 ? "task" : "tasks";
        const pronoun = activeBound.length === 1 ? "it" : "them";
        throw new LiveApiError(
          409,
          "scheduled_tasks_bound",
          `This chat has ${activeBound.length} active scheduled ${noun} (${names}). Confirm archiving to delete ${pronoun}.`,
        );
      }
    }
    const result = this.setArchivedAt(botId, sessionId, Date.now());
    const deletedRoutineIds: string[] = [];
    if (activeBound.length > 0) {
      const ids = new Set(activeBound.map((routine) => routine.id));
      this.routines = this.routines.filter((routine) => !ids.has(routine.id));
      for (const routine of activeBound) {
        deletedRoutineIds.push(routine.id);
        this.emit(botId, {
          type: "routine.changed",
          action: "deleted",
          routineId: routine.id,
          routine: null,
        });
      }
    }
    return {
      ...result,
      ...(deletedRoutineIds.length > 0 ? { deletedRoutineIds } : {}),
    };
  }

  async restoreSession(botId: string, sessionId: string) {
    this.record("restoreSession", botId, sessionId);
    return this.setArchivedAt(botId, sessionId, null);
  }

  async getArchiveRetention() {
    this.record("getArchiveRetention");
    this.requireAuth();
    return { settings: { retentionDays: this.retentionDays } };
  }

  async saveArchiveRetention(retentionDays: number | null) {
    this.record("saveArchiveRetention", retentionDays);
    this.requireAuth();
    if (
      retentionDays !== null &&
      (!Number.isInteger(retentionDays) ||
        retentionDays < MIN_ARCHIVE_RETENTION_DAYS ||
        retentionDays > MAX_ARCHIVE_RETENTION_DAYS)
    ) {
      throw new LiveApiError(400, "invalid_setting", "Invalid retention days.");
    }
    this.retentionDays = retentionDays;
    return { settings: { retentionDays } };
  }

  async createSession(botId: string, title = "New chat"): Promise<{ session: ApiSession }> {
    this.record("createSession", botId, title);
    this.requireAuth();
    const now = Date.now();
    const existingIds = new Set<string>();
    for (const list of this.sessions.values()) {
      for (const item of list) existingIds.add(item.id);
    }
    let sessionId = this.id("sess");
    while (existingIds.has(sessionId)) sessionId = this.id("sess");
    const session: ApiSession = {
      id: sessionId,
      botId,
      title,
      archivedAt: null,
      lastOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const list = this.sessions.get(botId) ?? [];
    list.push(session);
    this.sessions.set(botId, list);
    this.messages.set(session.id, []);
    return { session };
  }

  async renameSession(botId: string, sessionId: string, title: string): Promise<{ session: ApiSession }> {
    this.record("renameSession", botId, sessionId, title);
    this.requireAuth();
    const session = (this.sessions.get(botId) ?? []).find((item) => item.id === sessionId);
    if (!session) throw new LiveApiError(404, "session_not_found", "session not found");
    session.title = title;
    return { session };
  }

  async deleteBot(botId: string): Promise<{ deleted: boolean }> {
    this.record("deleteBot", botId);
    this.requireAuth();
    if (!this.bots.some((bot) => bot.id === botId)) {
      throw new LiveApiError(404, "bot_not_found", "bot not found");
    }
    this.emitApp({ type: "bot.deleted", at: Date.now(), botId });
    return { deleted: true };
  }

  async deleteSession(botId: string, sessionId: string): Promise<{ deleted: boolean }> {
    this.record("deleteSession", botId, sessionId);
    this.requireAuth();
    this.activeRuns.delete(sessionId);
    this.sessions.set(
      botId,
      (this.sessions.get(botId) ?? []).filter((item) => item.id !== sessionId),
    );
    this.messages.delete(sessionId);
    return { deleted: true };
  }

  async getHistory(
    botId: string,
    sessionId: string,
    options: { limit?: number; before?: string | null; after?: string | null } = {},
  ): Promise<ApiHistory> {
    this.record("getHistory", botId, sessionId, options);
    this.requireAuth();
    this.beforeHistory?.(botId, sessionId);
    const session = (this.sessions.get(botId) ?? []).find((item) => item.id === sessionId);
    if (!session) throw new LiveApiError(404, "session_not_found", "session not found");
    const activeRun = this.activeRuns.get(sessionId) ?? null;
    // P1-3 windowed history: mirrors the Worker's keyset rules. Requests without
    // limit/before/after keep the legacy full-history shape.
    const allMessages = this.messages.get(sessionId) ?? [];
    const windowed = options.limit !== undefined || options.before || options.after;
    let windowMessages = allMessages.slice();
    let windowFields: Partial<ApiHistory> = {};
    if (windowed) {
      const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
      // The stored array is the server's authoritative order. Tests seed it in
      // (createdAt, id) order; a few seed a phone-clock message out of key order
      // on purpose, so windows slice the array and only use keys for cursors.
      const sorted = allMessages.slice();
      const isAfter = (message: ApiMessage, key: { createdAt: number; id: string }) =>
        message.createdAt > key.createdAt ||
        (message.createdAt === key.createdAt && message.id > key.id);
      const isBefore = (message: ApiMessage, key: { createdAt: number; id: string }) =>
        message.createdAt < key.createdAt ||
        (message.createdAt === key.createdAt && message.id < key.id);
      let hasOlder = false;
      let hasNewer = false;
      if (options.after) {
        const key = decodeHistoryCursor(options.after);
        if (!key) throw new LiveApiError(400, "invalid_request", "invalid cursor");
        const newer = sorted.filter((message) => isAfter(message, key));
        windowMessages = newer.slice(0, limit);
        hasNewer = newer.length > limit;
        hasOlder = sorted.some((message) => isBefore(message, key));
      } else if (options.before) {
        const key = decodeHistoryCursor(options.before);
        if (!key) throw new LiveApiError(400, "invalid_request", "invalid cursor");
        const older = sorted.filter((message) => isBefore(message, key));
        const from = Math.max(0, older.length - limit);
        windowMessages = older.slice(from);
        hasOlder = from > 0;
        hasNewer = sorted.some((message) => isAfter(message, key));
      } else {
        const from = Math.max(0, sorted.length - limit);
        windowMessages = sorted.slice(from);
        hasOlder = from > 0;
      }
      const oldest = windowMessages[0];
      const newest = windowMessages[windowMessages.length - 1];
      windowFields = {
        hasOlder,
        hasNewer,
        oldestCursor: oldest ? encodeHistoryCursor(oldest.createdAt, oldest.id) : null,
        newestCursor: newest ? encodeHistoryCursor(newest.createdAt, newest.id) : null,
        coverage: options.before || hasNewer ? "older" : "latest",
      };
    }
    const receipts = (this.events.get(botId) ?? [])
      .filter(
        (event): event is Extract<ApiEvent, { type: "memory.changed" }> =>
          event.type === "memory.changed" && event.sessionId === sessionId,
      )
      .map((event) => ({
        sessionId: event.sessionId,
        runId: event.runId,
        ...(event.messageId ? { messageId: event.messageId } : {}),
        action: event.action,
        memory: event.memory,
        ...(event.replaced ? { replaced: event.replaced } : {}),
        at: event.at,
      }));
    const history: ApiHistory = {
      session,
      messages: windowMessages,
      ...(windowed
        ? {
            // The persistent event high watermark: at least the newest stored
            // event seq, and tests may raise it to simulate a server whose
            // watermark is already above a cached copy's snapshotSeq.
            snapshotSeq: Math.max((this.events.get(botId) ?? []).at(-1)?.seq ?? 0, this.historyHighWater),
          }
        : {}),
      ...windowFields,
      activeRun: activeRun
        ? {
            ...activeRun,
            ...(activeRun.streamText !== undefined ? { streamText: activeRun.streamText } : {}),
          }
        : null,
      lastSeq: (this.events.get(botId) ?? []).at(-1)?.seq ?? 0,
      memoryReceipts: receipts,
      memoryBatches: this.batchReceipts.get(sessionId) ?? [],
      memoryUses: this.memoryUses.get(sessionId) ?? [],
      soulReceipts: (this.events.get(botId) ?? []).flatMap((event, _index, all) =>
        event.type === "soul.changed" && event.action === "learned" && event.sessionId === sessionId
          ? [
              {
                changeId: event.change.id,
                ...(event.messageId ? { messageId: event.messageId } : {}),
                text: event.change.text,
                soulVersion: event.soulVersion,
                ...(event.change.policy ? { policy: true as const } : {}),
                undone: all.some(
                  (other) =>
                    other.type === "soul.changed" &&
                    other.action === "undone" &&
                    other.change.id === event.change.id,
                ),
                at: event.at,
              },
            ]
          : [],
      ),
      approvals: [...this.approvals.values()]
        .filter((approval) => approval.sessionId === sessionId && approval.botId === botId)
        .sort((a, b) => a.createdAt - b.createdAt),
      secretRequests: structuredClone(
        this.secretRequests.filter((request) => request.sessionId === sessionId),
      ),
      queuedMessages: (this.queuedMessages.get(sessionId) ?? []).slice(),
    };
    return history;
  }

  emit(
    botId: string,
    event: DistributiveOmit<ApiEvent, "seq" | "botId" | "at"> & { at?: number },
    deliver = true,
  ): ApiEvent {
    const list = this.events.get(botId) ?? [];
    const seq = (list.at(-1)?.seq ?? 0) + 1;
    const full = { ...event, seq, botId, at: event.at ?? Date.now() } as ApiEvent;
    list.push(full);
    this.events.set(botId, list);
    if (deliver) this.deliverEvent(botId, full);
    return full;
  }

  deliverEvent(botId: string, event: ApiEvent): void {
    for (const listener of this.listeners) {
      if (!listener.connected) continue;
      if (event.seq > (listener.getCursors()[botId] ?? 0)) {
        listener.handlers.onEvent(botId, event);
      }
    }
  }

  /** Deliver a frame without cursor filtering, as a server replay could. */
  deliverDuplicate(botId: string, event: ApiEvent): void {
    for (const listener of this.listeners) {
      if (listener.connected) listener.handlers.onEvent(botId, event);
    }
  }

  emitApp(event: ApiAppEvent): void {
    if (event.type === "bot.created" && !this.bots.some((bot) => bot.id === event.bot.id)) {
      this.bots.push(event.bot);
    }
    if (event.type === "bot.deleted") {
      this.bots = this.bots.filter((bot) => bot.id !== event.botId);
    }
    for (const listener of this.listeners) {
      if (listener.connected) listener.handlers.onAppEvent(event);
    }
  }

  private appStateEvent(): ApiAppEvent {
    return {
      type: "app.state",
      at: Date.now(),
      bots: this.bots.map((bot) => ({ ...bot })),
      machines: this.machines.map((machine) => ({ ...machine })),
      inboxCounts: Object.fromEntries(
        this.bots.map((bot) => [bot.id, this.inbox.filter((item) => item.botId === bot.id).length]),
      ),
    };
  }

  setActiveRun(run: ApiRun): void {
    this.activeRuns.set(run.sessionId, run);
  }

  private attachmentsForIds(botId: string, ids: readonly string[] | undefined): ApiAttachment[] {
    const out: ApiAttachment[] = [];
    for (const id of ids ?? []) {
      const found = this.uploadedAttachments.get(`${botId}:${id}`);
      if (found) out.push(found.attachment);
    }
    return out;
  }

  private cloneAttachmentsForReuse(
    botId: string,
    sessionId: string,
    messageId: string,
  ): ApiAttachment[] {
    if (
      typeof messageId !== "string" ||
      messageId.trim().length === 0 ||
      messageId.length > 128
    ) {
      throw new LiveApiError(400, "invalid_request", "reuseAttachmentMessageId is invalid.");
    }
    const source = (this.messages.get(sessionId) ?? []).find(
      (item) => item.id === messageId && item.role === "user",
    );
    if (!source) {
      throw new LiveApiError(400, "invalid_request", "That message cannot be reused.");
    }
    const sourceAttachments = source.attachments ?? [];
    if (sourceAttachments.length === 0) {
      throw new LiveApiError(400, "invalid_request", "That message has no attachments to reuse.");
    }
    const createdAt = Date.now();
    return sourceAttachments.map((item) => {
      const id = this.id("att");
      const clone: ApiAttachment = { ...item, id, createdAt };
      const stored = this.uploadedAttachments.get(`${botId}:${item.id}`);
      if (stored) {
        this.uploadedAttachments.set(`${botId}:${id}`, { attachment: clone, data: stored.data });
      }
      return clone;
    });
  }

  completeReply(botId: string, sessionId: string, runId: string, text: string): void {
    const run = this.activeRuns.get(sessionId);
    if (!run) return;
    const assistant: ApiMessage = {
      id: this.id("msg"),
      sessionId,
      role: "assistant",
      text,
      runId,
      createdAt: Date.now(),
    };
    this.messages.set(sessionId, [...(this.messages.get(sessionId) ?? []), assistant]);
    this.activeRuns.delete(sessionId);
    this.emit(botId, { type: "session.message", sessionId, message: assistant });
    this.emit(botId, {
      type: "run.finished",
      sessionId,
      runId,
      status: "done",
      text,
      message: assistant,
    });
    const queue = this.queuedMessages.get(sessionId) ?? [];
    const next = queue[0];
    if (next) {
      const rest = queue.slice(1);
      this.queuedMessages.set(sessionId, rest);
      this.acceptedSends.delete(next.id);
      this.emit(botId, { type: "session.queue", sessionId, queuedMessages: rest.slice() });
      void this.sendMessage(botId, sessionId, {
        text: next.text,
        ...(next.attachments?.length
          ? { attachmentIds: next.attachments.map((item) => item.id) }
          : {}),
        clientId: next.id,
      });
    }
  }

  async sendMessage(
    botId: string,
    sessionId: string,
    body: {
      text: string;
      attachmentIds?: string[];
      reuseAttachmentMessageId?: string;
      clientId?: string;
      timeZone?: string;
      mode?: ApiSendMode;
    },
  ): Promise<ApiSendMessageResult> {
    this.record("sendMessage", botId, sessionId, body);
    this.requireAuth();
    if (this.config.sendWait) await this.config.sendWait;
    if (this.config.failSend) {
      throw new LiveApiError(0, "network_error", "Network error. Check your connection.");
    }
    const previous = body.clientId ? this.acceptedSends.get(body.clientId) : undefined;
    if (previous && body.clientId) {
      const previousQueued = "queued" in previous && previous.queued === true;
      if (!previousQueued) return previous;
      const stillQueued = (this.queuedMessages.get(sessionId) ?? []).some(
        (item) => item.id === body.clientId,
      );
      if (stillQueued) return previous;
      this.acceptedSends.delete(body.clientId);
    }
    const session = (this.sessions.get(botId) ?? []).find((item) => item.id === sessionId);
    if (!session) throw new LiveApiError(404, "session_not_found", "session not found");
    if (session.archivedAt != null) {
      throw new LiveApiError(409, "session_archived", "This chat is archived. Restore it first.");
    }
    const explicitIds = body.attachmentIds ?? [];
    if (explicitIds.length > 0 && new Set(explicitIds).size !== explicitIds.length) {
      throw new LiveApiError(400, "invalid_request", "Duplicate attachment id.");
    }
    let attachments: ApiAttachment[];
    if (body.reuseAttachmentMessageId !== undefined) {
      if (explicitIds.length > 0) {
        throw new LiveApiError(
          400,
          "invalid_request",
          "reuseAttachmentMessageId cannot be combined with attachmentIds.",
        );
      }
      attachments = this.cloneAttachmentsForReuse(
        botId,
        sessionId,
        body.reuseAttachmentMessageId,
      );
    } else {
      attachments = this.attachmentsForIds(botId, explicitIds);
      if (attachments.length !== explicitIds.length) {
        throw new LiveApiError(400, "invalid_request", "One of the attachments could not be found.");
      }
    }
    if (!body.text.trim() && attachments.length === 0) {
      throw new LiveApiError(400, "invalid_request", "A message needs text or an attachment.");
    }
    if (this.config.nextBlocked) {
      const blocked = this.config.nextBlocked;
      this.config.nextBlocked = null;
      this.emit(botId, { type: "run.blocked", sessionId, blocked });
      return { accepted: false, blocked, draft: body.text };
    }
    const existing = this.activeRuns.get(sessionId);
    const existingQueue = this.queuedMessages.get(sessionId) ?? [];
    if (body.mode === "queue" && (existing || existingQueue.length > 0)) {
      const queuedMessage: ApiQueuedMessage = {
        id: body.clientId ?? this.id("qmsg"),
        sessionId,
        text: body.text,
        ...(attachments.length ? { attachments } : {}),
        createdAt: Date.now(),
      };
      const next = [...existingQueue, queuedMessage];
      this.queuedMessages.set(sessionId, next);
      this.emit(botId, { type: "session.queue", sessionId, queuedMessages: next.slice() });
      const result = { accepted: true, queued: true, queuedMessage } as const;
      if (body.clientId) this.acceptedSends.set(body.clientId, result);
      this.maybeLoseSendResponse();
      return result;
    }
    if (existing) {
      if (body.mode === "interrupt") {
        await this.stop(botId, sessionId);
      } else {
        const blocked: ApiBlocked = {
          reason: "bot_busy",
          message: "This chat is already running a task. Stop it or wait for it to finish.",
          recovery: "Open the running chat",
          nothingRan: true,
          activeRun: existing,
        };
        return { accepted: false, blocked, draft: body.text };
      }
    }
    const now = Date.now();
    const runId = this.id("run");
    const userMessage: ApiMessage = {
      id: body.clientId ?? this.id("msg"),
      sessionId,
      role: "user",
      text: body.text,
      ...(attachments.length ? { attachments } : {}),
      runId,
      createdAt: now,
    };
    if (session.title === "New chat") {
      session.title = (body.text || attachments[0]?.name || "Attachment").slice(0, 60);
    }
    this.messages.set(sessionId, [...(this.messages.get(sessionId) ?? []), userMessage]);
    const run: ApiRun = {
      id: runId,
      botId,
      sessionId,
      sessionTitle: session.title,
      sourceSessionId: sessionId,
      sourceSessionTitle: session.title,
      status: "running",
      startedAt: now,
      updatedAt: now,
      streamText: "",
    };
    this.activeRuns.set(sessionId, run);
    this.emit(botId, { type: "session.message", sessionId, message: userMessage });
    this.emit(botId, { type: "run.started", sessionId, run });
    const finishEarly = this.config.finishBeforeResponse;
    if (finishEarly) {
      if (finishEarly.status === "done") {
        this.completeReply(botId, sessionId, runId, finishEarly.text);
      } else {
        for (const message of this.messages.get(sessionId) ?? []) {
          if (message.role === "user" && message.runId === runId) {
            message.outcome = { status: finishEarly.status, text: finishEarly.text };
          }
        }
        this.activeRuns.delete(sessionId);
        this.emit(botId, {
          type: "run.finished",
          sessionId,
          runId,
          status: finishEarly.status,
          text: finishEarly.text,
        });
      }
    }
    const replyChunks = this.config.replyChunks;
    if (this.config.autoReply) {
      for (const chunk of replyChunks) {
        setTimeout(() => {
          const current = this.activeRuns.get(sessionId);
          if (!current || current.id !== runId) return;
          current.streamText = `${current.streamText ?? ""}${chunk}`;
          this.emit(botId, { type: "run.delta", sessionId, runId, text: chunk });
        }, 0);
      }
      setTimeout(() => {
        this.completeReply(botId, sessionId, runId, replyChunks.join(""));
      }, 5);
    }
    const result = { accepted: true, message: userMessage, run } as const;
    if (body.clientId) this.acceptedSends.set(body.clientId, result);
    this.maybeLoseSendResponse();
    return result;
  }

  async uploadAttachment(
    botId: string,
    body: ApiAttachmentUploadRequest,
  ): Promise<{ attachment: ApiAttachment }> {
    this.record("uploadAttachment", botId, body);
    this.requireAuth();
    const id = this.id("att");
    const size = Math.floor((body.data.replace(/^data:[^,]*,/, "").length * 3) / 4);
    const attachment: ApiAttachment = {
      id,
      name: body.name || "attachment",
      mimeType: body.mimeType,
      size,
      kind: body.kind,
      ...(body.kind === "image" ? { width: 120, height: 80 } : {}),
      createdAt: Date.now(),
    };
    this.uploadedAttachments.set(`${botId}:${id}`, { attachment, data: body.data });
    return { attachment };
  }

  async downloadAttachment(botId: string, attachmentId: string): Promise<Blob> {
    this.record("downloadAttachment", botId, attachmentId);
    this.requireAuth();
    const found = this.uploadedAttachments.get(`${botId}:${attachmentId}`);
    if (!found) throw new LiveApiError(404, "attachment_not_found", "attachment not found");
    const base64 = found.data.replace(/^data:[^,]*,/, "");
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new Blob([bytes], { type: found.attachment.mimeType });
  }

  async clickReply(
    botId: string,
    sessionId: string,
    messageId: string,
    elementId: string,
    blockId?: string,
    option?: number,
    clientId?: string,
  ): Promise<ApiSendResult> {
    this.record(
      "clickReply",
      botId,
      sessionId,
      messageId,
      elementId,
      blockId ?? null,
      option ?? null,
      clientId ?? null,
    );
    this.requireAuth();
    const message = (this.messages.get(sessionId) ?? []).find((item) => item.id === messageId);
    const block = message?.blocks?.find((item) => item.id === blockId);
    const spec = (block?.type === "ui" ? block.spec : message?.rich) as
      | {
          elements?: Record<
            string,
            {
              type?: string;
              props?: { options?: Array<{ label: string; message?: string }> };
              on?: { press?: { params?: { message?: string } } };
            }
          >;
        }
      | undefined;
    const element = spec?.elements?.[elementId];
    const chosen =
      element?.type === "Choices" && option !== undefined
        ? element.props?.options?.[option]
        : undefined;
    const text = chosen
      ? choiceMessage(chosen)
      : (element?.on?.press?.params?.message ?? "clicked");
    const result = await this.sendMessage(botId, sessionId, {
      text,
      ...(clientId ? { clientId } : {}),
    });
    if (result.accepted && "queued" in result && result.queued) {
      throw new Error("clickReply never queues");
    }
    return result;
  }

  async removeQueuedMessage(
    botId: string,
    sessionId: string,
    id: string,
  ): Promise<{ removed: boolean; queuedMessages: ApiQueuedMessage[] }> {
    this.record("removeQueuedMessage", botId, sessionId, id);
    this.requireAuth();
    const list = this.queuedMessages.get(sessionId) ?? [];
    const next = list.filter((item) => item.id !== id);
    const removed = next.length !== list.length;
    this.queuedMessages.set(sessionId, next);
    if (removed) {
      this.acceptedSends.delete(id);
      this.emit(botId, { type: "session.queue", sessionId, queuedMessages: next.slice() });
    }
    return { removed, queuedMessages: next.slice() };
  }

  async clearQueuedMessages(
    botId: string,
    sessionId: string,
  ): Promise<{ cleared: number; queuedMessages: ApiQueuedMessage[] }> {
    this.record("clearQueuedMessages", botId, sessionId);
    this.requireAuth();
    const list = this.queuedMessages.get(sessionId) ?? [];
    this.queuedMessages.set(sessionId, []);
    if (list.length > 0) {
      for (const item of list) this.acceptedSends.delete(item.id);
      this.emit(botId, { type: "session.queue", sessionId, queuedMessages: [] });
    }
    return { cleared: list.length, queuedMessages: [] };
  }

  async dispatchQueuedMessage(
    botId: string,
    sessionId: string,
    id: string,
  ): Promise<ApiSendResult> {
    this.record("dispatchQueuedMessage", botId, sessionId, id);
    this.requireAuth();
    const list = this.queuedMessages.get(sessionId) ?? [];
    const target = list.find((item) => item.id === id);
    if (!target) {
      return {
        accepted: false,
        blocked: {
          reason: "invalid_request",
          message: "That queued message is no longer waiting.",
          recovery: "",
          nothingRan: true,
        },
        draft: "",
      };
    }
    const next = list.filter((item) => item.id !== id);
    this.queuedMessages.set(sessionId, next);
    this.acceptedSends.delete(id);
    this.emit(botId, { type: "session.queue", sessionId, queuedMessages: next.slice() });
    const result = await this.sendMessage(botId, sessionId, {
      text: target.text,
      ...(target.attachments?.length
        ? { attachmentIds: target.attachments.map((item) => item.id) }
        : {}),
      clientId: target.id,
      mode: "interrupt",
    });
    if (result.accepted && "queued" in result && result.queued) {
      throw new Error("dispatchQueuedMessage never queues");
    }
    return result;
  }

  async interruptQueuedMessages(
    botId: string,
    sessionId: string,
  ): Promise<ApiInterruptQueueResult> {
    this.record("interruptQueuedMessages", botId, sessionId);
    this.requireAuth();
    if (this.config.sendWait) await this.config.sendWait;
    if (this.config.failSend) {
      throw new LiveApiError(0, "network_error", "Network error. Check your connection.");
    }
    const session = (this.sessions.get(botId) ?? []).find((item) => item.id === sessionId);
    if (!session) throw new LiveApiError(404, "session_not_found", "session not found");
    if (session.archivedAt != null) {
      throw new LiveApiError(409, "session_archived", "This chat is archived. Restore it first.");
    }
    const list = this.queuedMessages.get(sessionId) ?? [];
    if (list.length === 0) {
      return {
        accepted: false,
        blocked: {
          reason: "invalid_request",
          message: "There are no queued messages to send.",
          recovery: "",
          nothingRan: true,
        },
        draft: "",
      };
    }
    if (this.config.nextBlocked) {
      const blocked = this.config.nextBlocked;
      this.config.nextBlocked = null;
      this.emit(botId, { type: "run.blocked", sessionId, blocked });
      return { accepted: false, blocked, draft: "" };
    }
    const existing = this.activeRuns.get(sessionId);
    if (existing) await this.stop(botId, sessionId);
    if (this.activeRunsForBot(botId).length >= 3) {
      return {
        accepted: false,
        blocked: {
          reason: "too_many_runs",
          message:
            "Too many chats running at once for this bot (limit 3). Stop one or wait for a chat to finish, then send again.",
          recovery: "Try again",
          nothingRan: true,
        },
        draft: "",
      };
    }
    const now = Date.now();
    const runId = this.id("run");
    if (session.title === "New chat") {
      session.title = (list[0]!.text || list[0]!.attachments?.[0]?.name || "Attachment")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60);
    }
    const messages: ApiMessage[] = list.map((item, index) => ({
      id: item.id,
      sessionId,
      role: "user",
      text: item.text,
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      runId,
      createdAt: now + index,
    }));
    for (const item of list) this.acceptedSends.delete(item.id);
    this.queuedMessages.set(sessionId, []);
    this.emit(botId, { type: "session.queue", sessionId, queuedMessages: [] });
    this.messages.set(sessionId, [...(this.messages.get(sessionId) ?? []), ...messages]);
    const run: ApiRun = {
      id: runId,
      botId,
      sessionId,
      sessionTitle: session.title,
      sourceSessionId: sessionId,
      sourceSessionTitle: session.title,
      status: "running",
      startedAt: now,
      updatedAt: now,
      streamText: "",
    };
    this.activeRuns.set(sessionId, run);
    for (const message of messages) {
      this.emit(botId, { type: "session.message", sessionId, message });
    }
    this.emit(botId, { type: "run.started", sessionId, run });
    const replyChunks = this.config.replyChunks;
    if (this.config.autoReply) {
      for (const chunk of replyChunks) {
        setTimeout(() => {
          const current = this.activeRuns.get(sessionId);
          if (!current || current.id !== runId) return;
          current.streamText = `${current.streamText ?? ""}${chunk}`;
          this.emit(botId, { type: "run.delta", sessionId, runId, text: chunk });
        }, 0);
      }
      setTimeout(() => {
        this.completeReply(botId, sessionId, runId, replyChunks.join(""));
      }, 5);
    }
    return { accepted: true, messages, run };
  }

  /** Set to refuse the next form as a busy bot would. */
  refuseForms = false;

  async submitForm(
    botId: string,
    sessionId: string,
    messageId: string,
    body: ApiFormSubmitRequest,
  ): Promise<ApiSendResult> {
    this.record("submitForm", botId, sessionId, messageId, body);
    this.requireAuth();
    if (this.refuseForms) {
      return {
        accepted: false,
        blocked: {
          reason: "bot_busy",
          message: "This chat is still working.",
          recovery: "Wait for it to finish.",
          nothingRan: true,
        },
        draft: "",
      };
    }
    const result = await this.sendMessage(botId, sessionId, { text: Object.values(body.values).join(", ") });
    if (result.accepted && "queued" in result && result.queued) {
      throw new Error("submitForm never queues");
    }
    if (result.accepted) {
      result.message.via = "form";
      result.message.formRef = { messageId, ...body };
    }
    return result;
  }

  async stop(botId: string, sessionId: string): Promise<{ stopped: boolean; runId?: string }> {
    this.record("stop", botId, sessionId);
    this.requireAuth();
    const run = this.activeRuns.get(sessionId);
    if (!run || run.botId !== botId) return { stopped: false };
    this.finishStopped(botId, sessionId, run, {
      status: "interrupted",
      text: "Interrupted by you.",
      by: "user",
    });
    return { stopped: true, runId: run.id };
  }

  /** Test hook: the run stopped unexpectedly on its own, not by the owner. */
  unexpectedStop(botId: string, sessionId: string): void {
    this.requireAuth();
    const run = this.activeRuns.get(sessionId);
    if (!run || run.botId !== botId) return;
    this.finishStopped(botId, sessionId, run, {
      status: "stopped",
      text: "Stopped before an answer.",
    });
  }

  private finishStopped(botId: string, sessionId: string, run: ApiRun, outcome: ApiMessageOutcome): void {
    run.status = "stopping";
    this.activeRuns.delete(sessionId);
    for (const message of this.messages.get(sessionId) ?? []) {
      if (message.role === "user" && message.runId === run.id) message.outcome = { ...outcome };
    }
    this.emit(botId, {
      type: "run.finished",
      sessionId,
      runId: run.id,
      status: "stopped",
      text: outcome.text,
      outcome,
    });
    // The real Bot DO cancels waiting approvals with the run.
    for (const approval of this.approvals.values()) {
      if (approval.botId !== botId || approval.runId !== run.id || approval.status !== "pending") {
        continue;
      }
      approval.status = "cancelled";
      approval.resolvedAt = Date.now();
      this.emit(botId, {
        type: "approval.resolved",
        sessionId: approval.sessionId,
        runId: approval.runId,
        approval: { ...approval },
      });
    }
  }

  async pause(botId: string, sessionId: string): Promise<{ paused: boolean; runId?: string }> {
    this.record("pause", botId, sessionId);
    this.requireAuth();
    const run = this.activeRuns.get(sessionId);
    if (!run || run.botId !== botId) return { paused: false };
    run.status = "paused";
    this.emit(botId, { type: "run.paused", sessionId, runId: run.id });
    return { paused: true, runId: run.id };
  }

  async resume(botId: string, sessionId: string): Promise<{ resumed: boolean; runId?: string }> {
    this.record("resume", botId, sessionId);
    this.requireAuth();
    const run = this.activeRuns.get(sessionId);
    if (!run || run.botId !== botId) return { resumed: false };
    run.status = "running";
    this.emit(botId, { type: "run.resumed", sessionId, runId: run.id });
    return { resumed: true, runId: run.id };
  }

  async getConnections(): Promise<ApiModelConnectionsResponse> {
    this.record("getConnections");
    this.requireAuth();
    return {
      connections: this.connections.map((connection) => ({ ...connection })),
      capabilities: {
        ai_gateway: {
          ...(this.config.gatewayAvailable
            ? { available: true }
            : {
                available: false,
                notice:
                  this.config.gatewayNotice ??
                  "Cloudflare AI Gateway needs the Worker AI binding. Configure an AI binding in Cloudflare.",
              }),
          defaultGatewayId: this.config.gatewayDefaultId?.trim() || "default",
        },
      },
    };
  }

  async getChatGptModels(): Promise<ApiCodexModelCatalog> {
    this.record("getChatGptModels");
    this.requireAuth();
    if (this.config.failChatGptModels) {
      throw new LiveApiError(502, "codex_catalog_unavailable", this.config.failChatGptModels);
    }
    return {
      ...this.chatGptModels,
      models: this.chatGptModels.models.map((model) => ({ ...model })),
    };
  }

  async updateChatGptModel(modelId: string): Promise<{ connection: ApiConnection }> {
    this.record("updateChatGptModel", modelId);
    this.requireAuth();
    const known = this.chatGptModels.models.some((model) => model.id === modelId);
    if (!modelId.trim() || !known) {
      throw new LiveApiError(400, "invalid_model", `Unknown Codex model ${modelId}`);
    }
    const existing = this.connections.find((connection) => connection.id === "chatgpt_legacy")!;
    const connection: ApiConnection = {
      ...existing,
      config: { ...existing.config, modelId },
      updatedAt: Date.now(),
    };
    this.connections = this.connections.map((item) =>
      item.id === "chatgpt_legacy" ? connection : item,
    );
    return { connection };
  }

  stepRules: ApiStepRule[] = [];

  async listStepRules(): Promise<{ rules: ApiStepRule[] }> {
    return { rules: structuredClone(this.stepRules) };
  }

  async removeStepRule(botId: string, rule: ApiStepRule): Promise<{ rules: ApiStepRule[] }> {
    this.record("removeStepRule", botId, rule);
    this.stepRules = this.stepRules.filter((entry) => JSON.stringify(entry) !== JSON.stringify(rule));
    return this.listStepRules();
  }

  async saveModelWindow(
    id: string,
    input: { contextWindow: number | null; maxTokens: number | null },
  ): Promise<{ connection: ApiConnection }> {
    this.record("saveModelWindow", id, input);
    this.requireAuth();
    const connection = this.connections.find((item) => item.id === id)!;
    const { contextWindow: _context, maxTokens: _reply, ...config } = connection.config;
    connection.config = {
      ...config,
      ...(input.contextWindow === null ? {} : { contextWindow: input.contextWindow }),
      ...(input.maxTokens === null ? {} : { maxTokens: input.maxTokens }),
    };
    return { connection: structuredClone(connection) };
  }

  async putConnection(id: string, body: Record<string, unknown>): Promise<{ connection: ApiConnection }> {
    this.record("putConnection", id, body);
    this.requireAuth();
    if (this.config.failPutConnection) {
      throw new LiveApiError(400, "connector_master_key_missing", this.config.failPutConnection);
    }
    const meta = API_IDS[id];
    if (!meta) throw new LiveApiError(404, "model_connection_not_found", "unknown connection");
    const existing = this.connections.find((connection) => connection.id === id)!;
    const config = { ...existing.config };
    let status: ApiConnection["status"] = "not_configured";
    let hasSecret = existing.hasSecret;
    if (meta.kind === "ai_gateway") {
      if (!this.config.gatewayAvailable) {
        throw new LiveApiError(
          400,
          "ai_binding_not_configured",
          "Cloudflare AI Gateway needs the Worker AI binding. Configure an AI binding in Cloudflare.",
        );
      }
      const defaultGatewayId = this.config.gatewayDefaultId?.trim() || "default";
      if (typeof body.gatewayId === "string") {
        config.gatewayId = body.gatewayId.trim() || defaultGatewayId;
      } else if (!config.gatewayId?.trim()) {
        config.gatewayId = defaultGatewayId;
      }
      if (typeof body.modelId === "string") config.modelId = body.modelId;
      status = config.gatewayId && config.modelId ? "ready" : "not_configured";
    } else if (meta.kind === "custom_openai") {
      if (typeof body.baseUrl === "string") config.baseUrl = body.baseUrl;
      if (typeof body.modelId === "string") config.modelId = body.modelId;
      status = config.baseUrl && config.modelId ? "key_stored" : "not_configured";
    } else if (meta.kind === "opencode_go" || meta.kind === "openrouter") {
      const hasModelIdField = Object.hasOwn(body, "modelId");
      const hasApiKeyField = Object.hasOwn(body, "apiKey");
      if (!hasModelIdField && !hasApiKeyField) {
        throw new LiveApiError(400, "invalid_setting", "apiKey or modelId is required");
      }
      let nextModelId: string | undefined;
      if (hasModelIdField) {
        if (typeof body.modelId !== "string" || body.modelId.trim().length === 0) {
          throw new LiveApiError(400, "invalid_model", "modelId must be a non-empty string");
        }
        nextModelId = body.modelId.trim();
        if (
          nextModelId.length > 256 ||
          !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(nextModelId)
        ) {
          throw new LiveApiError(400, "invalid_model", "modelId is not a valid model id");
        }
      }
      let apiKey: string | undefined;
      if (hasApiKeyField) {
        if (typeof body.apiKey !== "string") {
          throw new LiveApiError(400, "invalid_setting", "apiKey must be a non-empty string");
        }
        apiKey = body.apiKey.trim();
        if (apiKey.length === 0) {
          throw new LiveApiError(400, "invalid_setting", "apiKey must be a non-empty string");
        }
        if (apiKey.length > 1024 || /[\s\u0000-\u001f\u007f]/.test(apiKey)) {
          throw new LiveApiError(400, "invalid_setting", "apiKey is not valid");
        }
      }
      if (!apiKey && !existing.hasSecret) {
        throw new LiveApiError(
          400,
          "invalid_setting",
          "apiKey is required before saving a model",
        );
      }
      if (nextModelId) config.modelId = nextModelId;
      if (!config.modelId) {
        config.modelId =
          meta.kind === "opencode_go"
            ? "deepseek-v4.1-flash"
            : "deepseek/deepseek-v4.1-flash-1214";
      }
      if (apiKey) hasSecret = true;
      status = "connected";
    } else {
      if (typeof body.accountId === "string") config.accountId = body.accountId;
      if (typeof body.modelId === "string") config.modelId = body.modelId;
      if (typeof body.expiresAt === "number") config.expiresAt = body.expiresAt;
      hasSecret = typeof body.accessToken === "string" && body.accessToken.length > 0;
      status = hasSecret ? "connected" : "not_configured";
    }
    const connection: ApiConnection = {
      id,
      kind: meta.kind,
      label: meta.label,
      status,
      config,
      hasSecret,
      updatedAt: Date.now(),
    };
    this.connections = this.connections.map((item) => (item.id === id ? connection : item));
    return { connection };
  }

  private applyChatGptDeviceResult(result: ApiChatGptDeviceLogin): ApiChatGptDeviceLogin {
    this.chatGptDevice = result;
    if (result.status === "connected") {
      const existing = this.connections.find((connection) => connection.id === "chatgpt_legacy")!;
      const connection: ApiConnection =
        result.connection ??
        {
          ...existing,
          status: "connected",
          hasSecret: true,
          config: {
            modelId: CHATGPT_DEFAULT_MODEL,
            accountId: "acct_device",
            expiresAt: Date.now() + 3_600_000,
          },
          updatedAt: Date.now(),
        };
      this.connections = this.connections.map((item) =>
        item.id === "chatgpt_legacy" ? connection : item,
      );
      return { status: "connected", connection };
    }
    return result;
  }

  async startChatGptDeviceLogin(): Promise<ApiChatGptDeviceLogin> {
    this.record("startChatGptDeviceLogin");
    this.requireAuth();
    if (this.config.failChatGptDeviceStart) {
      throw new LiveApiError(502, "chatgpt_device_unavailable", this.config.failChatGptDeviceStart);
    }
    const pending: ApiChatGptDeviceLogin = this.chatGptDeviceStart ?? {
      status: "pending",
      userCode: "ABCD-EFGH",
      verificationUri: "https://auth.openai.com/codex/device",
      expiresAt: Date.now() + 15 * 60 * 1000,
      intervalSeconds: 5,
    };
    return this.applyChatGptDeviceResult(pending);
  }

  async getChatGptDeviceLoginStatus(): Promise<ApiChatGptDeviceLogin> {
    this.record("getChatGptDeviceLoginStatus");
    this.requireAuth();
    const next = this.chatGptDevicePolls.shift();
    return this.applyChatGptDeviceResult(next ?? this.chatGptDevice);
  }

  async cancelChatGptDeviceLogin(): Promise<ApiChatGptDeviceLogin> {
    this.record("cancelChatGptDeviceLogin");
    this.requireAuth();
    return this.applyChatGptDeviceResult({ status: "not_started" });
  }

  async refreshConnection(id: string): Promise<{ connection: ApiConnection }> {
    this.record("refreshConnection", id);
    this.requireAuth();
    const connection = this.connections.find((item) => item.id === id) ?? this.connections[1]!;
    const status: ApiConnection["status"] = this.config.tokenExpired ? "expired" : "connected";
    const updated = { ...connection, status };
    this.connections = this.connections.map((item) => (item.id === id ? updated : item));
    return { connection: updated };
  }

  async deleteConnection(id: string): Promise<{ connection: ApiConnection }> {
    this.record("deleteConnection", id);
    this.requireAuth();
    const meta = API_IDS[id];
    if (!meta) throw new LiveApiError(404, "model_connection_not_found", "unknown connection");
    const connection: ApiConnection = {
      id,
      kind: meta.kind,
      label: meta.label,
      status: "not_configured",
      config: {},
      hasSecret: false,
      updatedAt: Date.now(),
    };
    this.connections = this.connections.map((item) => (item.id === id ? connection : item));
    return { connection };
  }

  async getGatewayGateways(): Promise<ApiGatewayList> {
    this.record("getGatewayGateways");
    this.requireAuth();
    if (this.config.gatewayDiscoveryUnavailable) {
      throw new LiveApiError(
        400,
        "cloudflare_api_not_configured",
        "Live AI Gateway name discovery needs the optional Cloudflare API credentials. The default gateway or a manual Gateway ID still works.",
      );
    }
    if (this.config.failGatewayGateways) {
      throw new LiveApiError(502, "gateway_catalog_unavailable", this.config.failGatewayGateways);
    }
    const list = this.config.gatewayGateways ?? FAKE_GATEWAY_GATEWAYS;
    return { ...list, gateways: list.gateways.map((gateway) => ({ ...gateway })) };
  }

  async getGatewayModels(): Promise<ApiGatewayModelCatalog> {
    this.record("getGatewayModels");
    this.requireAuth();
    if (!this.config.gatewayAvailable) {
      throw new LiveApiError(
        400,
        "ai_binding_not_configured",
        "Cloudflare AI Gateway needs the Worker AI binding. Configure an AI binding in Cloudflare.",
      );
    }
    if (this.config.failGatewayModels) {
      throw new LiveApiError(502, "gateway_catalog_unavailable", this.config.failGatewayModels);
    }
    const catalog = this.config.gatewayModels ?? FAKE_GATEWAY_MODEL_CATALOG;
    return {
      ...catalog,
      models: catalog.models.map((model) => ({
        ...model,
        ...(model.input ? { input: [...model.input] } : {}),
      })),
    };
  }

  async getConnectionModels(id: string): Promise<ApiProviderModelCatalog> {
    this.record("getConnectionModels", id);
    this.requireAuth();
    const meta = API_IDS[id];
    if (!meta || (meta.kind !== "opencode_go" && meta.kind !== "openrouter")) {
      throw new LiveApiError(404, "model_connection_not_found", "unknown connection");
    }
    const failure = this.config.failProviderCatalogs[meta.kind];
    if (failure) {
      throw new LiveApiError(502, "provider_catalog_unavailable", failure);
    }
    const catalog = this.config.providerCatalogs[meta.kind] ?? FAKE_PROVIDER_CATALOGS[meta.kind];
    return {
      ...catalog,
      models: catalog.models.map((model) => ({ ...model, input: [...model.input] })),
    };
  }

  async getDevices(): Promise<{ devices: LiveDevice[] }> {
    this.record("getDevices");
    this.requireAuth();
    return { devices: this.devices.map((device) => ({ ...device })) };
  }

  /** Invites and exports, as the Hub guards them. */
  private requireOwnerProof(proof: ApiAccessChangeProof | undefined): void {
    this.requireAuth();
    if (this.requirePasskey && this.passkeys.length > 0 && !proof) {
      throw new LiveApiError(403, "passkey_proof_required", "passkey_proof_required");
    }
  }

  async downloadExport(proof?: ApiAccessChangeProof): Promise<{ blob: Blob; fileName: string }> {
    this.record("downloadExport", proof);
    this.requireOwnerProof(proof);
    if (this.config.failExport) {
      throw new LiveApiError(0, "network_error", "The download stopped before it was complete.");
    }
    return { blob: new Blob(["zip"]), fileName: "tinybots-export-2026-12-18.zip" };
  }

  private saveApprovalWindow(next: ApprovalWindowChoice): void {
    const id = this.approvalDevice?.id ?? "dev_self";
    this.approvalDevice = {
      id,
      approvalWindowMinutes: typeof next === "number" ? next : 0,
      approvalWindow: next,
    };
    this.devices = this.devices.map((device) =>
      device.id === id ? { ...device, trusted: typeof next === "string" } : device,
    );
  }

  async shortenApprovalWindow(
    window: ApprovalWindowChoice,
  ): Promise<{ device: ApiApprovalDevice }> {
    this.record("shortenApprovalWindow", window);
    this.requireAuth();
    const current = this.approvalDevice?.approvalWindow ?? this.approvalDevice?.approvalWindowMinutes ?? 5;
    if (!isShorterApprovalWindow(window, current)) {
      throw new LiveApiError(403, "passkey_proof_required", "passkey_proof_required");
    }
    this.saveApprovalWindow(window);
    return { device: this.approvalDevice! };
  }

  async createInvite(proof?: ApiAccessChangeProof): Promise<LiveInvite> {
    this.record("createInvite", proof);
    this.requireOwnerProof(proof);
    const invite: LiveInvite = {
      code: "invite-code",
      url: "https://hub.example.test/invite#invite-code",
      expiresAt: Date.now() + 600_000,
    };
    this.invites.push(invite);
    return invite;
  }

  async revokeDevice(
    deviceId: string,
    choice?: LiveDeviceRemovalChoice,
  ): Promise<LiveDeviceRemovalResult> {
    this.record("revokeDevice", deviceId, choice);
    this.requireAuth();
    if (this.config.deviceRemovalConflict) {
      throw new LiveApiError(409, "device_passkeys_changed", "passkeys changed");
    }
    if (this.config.failRemoveDevice) {
      throw new LiveApiError(500, "remove_failed", "could not remove device");
    }
    const device = this.devices.find((item) => item.id === deviceId);
    if (!device) throw new LiveApiError(404, "device_not_found", "device not found");
    let removedPasskeys = 0;
    if (!device.current) this.requireProof(choice?.response);
    if (choice?.passkeys === "remove") {
      const ids = new Set(choice.passkeyIds ?? []);
      const before = this.passkeys.length;
      this.passkeys = this.passkeys.filter(
        (passkey) => !(ids.has(passkey.id) && passkey.deviceId === deviceId),
      );
      removedPasskeys = before - this.passkeys.length;
    }
    device.revokedAt = Date.now();
    return { device: { ...device }, removedPasskeys };
  }

  async logout(choice?: LiveDeviceRemovalChoice): Promise<{ ok: true }> {
    this.record("logout", choice);
    if (this.config.deviceRemovalConflict) {
      throw new LiveApiError(409, "device_passkeys_changed", "passkeys changed");
    }
    if (this.config.failRemoveDevice) {
      throw new LiveApiError(500, "remove_failed", "could not remove device");
    }
    if (choice?.passkeys === "remove") {
      this.requireProof(choice.response);
      const ids = new Set(choice.passkeyIds ?? []);
      this.passkeys = this.passkeys.filter((passkey) => !ids.has(passkey.id));
    }
    return { ok: true };
  }

  async passkeyAvailable(): Promise<{ available: boolean }> {
    this.record("passkeyAvailable");
    if (this.config.passkeyAvailableError !== null) {
      throw new LiveApiError(
        this.config.passkeyAvailableError,
        "availability_failed",
        "Could not check for passkeys.",
      );
    }
    return { available: this.passkeys.length > 0 };
  }

  async beginPasskeySignIn(): Promise<{ options: PublicKeyCredentialRequestOptionsJSON }> {
    this.record("beginPasskeySignIn");
    if (this.config.failPasskey) throw new LiveApiError(401, "invalid_passkey", "invalid_passkey");
    return {
      options: {
        challenge: "fake-challenge",
        rpId: "hub.example.test",
        timeout: 60_000,
        userVerification: "required",
      },
    };
  }

  async finishPasskeySignIn(
    response: AuthenticationResponseJSON,
    label?: string,
  ): Promise<{ device: LiveDevice }> {
    this.record("finishPasskeySignIn", response, label);
    if (this.config.failPasskey) throw new LiveApiError(401, "invalid_passkey", "invalid_passkey");
    const device: LiveDevice = {
      id: this.id("dev"),
      label: label ?? "Passkey device",
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      revokedAt: null,
      current: true,
    };
    this.devices = this.devices.map((entry) => ({ ...entry, current: false }));
    this.devices.push(device);
    return { device };
  }

  private requireProof(response: unknown): void {
    if (this.config.passkeyProofError) {
      const { status, code } = this.config.passkeyProofError;
      throw new LiveApiError(status, code, code);
    }
    if (!response) throw new LiveApiError(403, "passkey_proof_required", "needs a passkey");
  }

  private promptOptions(challenge: string): PublicKeyCredentialRequestOptionsJSON {
    return { challenge, rpId: "hub.example.test", timeout: 60_000, userVerification: "required" };
  }

  async beginPasskeyChange(
    change: LivePasskeyChange,
  ): Promise<{ options: PublicKeyCredentialRequestOptionsJSON }> {
    this.record("beginPasskeyChange", change);
    this.requireAuth();
    return { options: this.promptOptions("change-challenge") };
  }

  applyPasskeyChange(
    change: LivePasskeyChange,
    response: AuthenticationResponseJSON,
  ): Promise<LivePasskeyChangeResult> {
    return this.#applyPasskeyChange(change, response);
  }

  async #applyPasskeyChange(
    change: LivePasskeyChange,
    response: AuthenticationResponseJSON,
  ): Promise<LivePasskeyChangeResult> {
    this.record("applyPasskeyChange", change, response);
    this.requireAuth();
    this.requireProof(response);
    this.approvalDevice ??= { id: "dev_self", approvalWindowMinutes: 5, approvalWindow: 5 };
    if (change.kind === "approval-window") {
      this.saveApprovalWindow("window" in change ? change.window : change.minutes);
    }
    if (change.kind === "undo") {
      this.passkeyNotices = this.passkeyNotices.filter(({ id }) => id !== change.noticeId);
      return { device: this.approvalDevice, ...(this.undoSignsOut ? { signedOut: true } : {}) };
    }
    this.passkeyStep = null;
    const passkey = change.kind === "add" ? this.waitingPasskey : null;
    if (passkey) this.passkeys.push(passkey);
    return { device: this.approvalDevice, ...(passkey ? { passkey } : {}) };
  }

  async beginApprovalWindow(
    publicKey: string,
    window: ApprovalWindowChoice,
  ): Promise<{ options: PublicKeyCredentialRequestOptionsJSON }> {
    this.record("beginApprovalWindow", publicKey, window);
    this.requireAuth();
    return { options: this.promptOptions("window-challenge") };
  }

  async finishApprovalWindow(
    response: AuthenticationResponseJSON,
  ): Promise<{ delegation: { id: string; expiresInMs: number | null } }> {
    this.record("finishApprovalWindow", response);
    this.requireAuth();
    this.requireProof(response);
    const choice =
      this.approvalDevice?.approvalWindow ?? this.approvalDevice?.approvalWindowMinutes ?? 5;
    return {
      delegation: {
        id: this.id("adl"),
        expiresInMs: typeof choice === "number" ? choice * 60_000 : null,
      },
    };
  }

  async beginApproval(
    botId: string,
    approvalId: string,
    decision: ApiApprovalDecision,
    argumentsDigest: string,
  ): Promise<{ options: PublicKeyCredentialRequestOptionsJSON }> {
    this.record("beginApproval", botId, approvalId, decision, argumentsDigest);
    this.requireAuth();
    if (this.approvals.get(approvalId)?.status !== "pending") {
      throw new LiveApiError(409, "approval_already_resolved", "approval already resolved");
    }
    return { options: this.promptOptions("approval-challenge") };
  }

  requirePasskey = true;

  async beginRequirePasskeyOff(): Promise<{ options: PublicKeyCredentialRequestOptionsJSON }> {
    this.record("beginRequirePasskeyOff");
    this.requireAuth();
    return { options: this.promptOptions("require-passkey-off-challenge") };
  }

  async setRequirePasskey(
    enabled: boolean,
    response?: AuthenticationResponseJSON,
  ): Promise<{ requirePasskey: boolean }> {
    this.record("setRequirePasskey", enabled, response);
    this.requireAuth();
    if (!enabled) this.requireProof(response);
    this.requirePasskey = enabled;
    return { requirePasskey: enabled };
  }

  async listPasskeys(): Promise<LivePasskeyList> {
    this.record("listPasskeys");
    this.requireAuth();
    if (this.config.listPasskeysWait) await this.config.listPasskeysWait;
    if (this.config.failListPasskeys) {
      throw new LiveApiError(500, "passkeys_unavailable", "could not load passkeys");
    }
    return {
      passkeys: this.passkeys.map((passkey) => ({ ...passkey })),
      step: this.passkeyStep,
      device: this.approvalDevice,
      notices: this.passkeyNotices.map((notice) => ({ ...notice })),
      requirePasskey: this.requirePasskey,
    };
  }

  async dismissPasskeyNotice(noticeId: string): Promise<{ dismissed: true }> {
    this.record("dismissPasskeyNotice", noticeId);
    this.requireAuth();
    this.passkeyNotices = this.passkeyNotices.filter(({ id }) => id !== noticeId);
    return { dismissed: true };
  }

  async beginPasskeyRegistration(
    name?: string,
  ): Promise<{ options: PublicKeyCredentialCreationOptionsJSON }> {
    this.record("beginPasskeyRegistration", name);
    this.requireAuth();
    if (this.config.failPasskey) throw new LiveApiError(503, "passkey_unavailable", "unavailable");
    return {
      options: {
        challenge: "fake-registration-challenge",
        rp: { id: "hub.example.test", name: "tinybots" },
        user: { id: "dGlueWJvdC1vd25lcg", name: "tinybots owner", displayName: "tinybots owner" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        timeout: 60_000,
        attestation: "none",
        authenticatorSelection: {
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required",
        },
        excludeCredentials: [],
      },
    };
  }

  async finishPasskeyRegistration(
    response: RegistrationResponseJSON,
    name?: string,
  ): Promise<{ passkey: LivePasskey } | { confirm: PublicKeyCredentialRequestOptionsJSON }> {
    this.record("finishPasskeyRegistration", response, name);
    this.requireAuth();
    if (this.config.failPasskey) throw new LiveApiError(400, "invalid_passkey", "invalid_passkey");
    const passkey: LivePasskey = {
      id: this.id("pk"),
      name: name ?? "Passkey",
      createdAt: Date.now(),
      lastUsedAt: null,
      deviceId: this.devices.find((device) => device.current)?.id ?? "",
      usedBy: [],
      unknownUse: false,
    };
    if (this.passkeyConfirm) {
      this.waitingPasskey = passkey;
      return { confirm: this.promptOptions("confirm-challenge") };
    }
    this.passkeys.push(passkey);
    this.passkeyStep = null;
    return { passkey };
  }

  async deletePasskey(
    passkeyId: string,
    knownUsedBy: string[] | undefined,
    response: AuthenticationResponseJSON,
  ): Promise<{ deleted: boolean }> {
    this.record("deletePasskey", passkeyId, knownUsedBy, response);
    this.requireAuth();
    this.requireProof(response);
    if (this.config.passkeyRemovalConflict) {
      throw new LiveApiError(409, "device_passkeys_changed", "passkeys changed");
    }
    if (this.config.failRemovePasskey) {
      throw new LiveApiError(500, "remove_failed", "could not remove passkey");
    }
    this.passkeys = this.passkeys.filter((passkey) => passkey.id !== passkeyId);
    return { deleted: true };
  }

  async getMachines(): Promise<{ machines: ApiMachine[] }> {
    this.record("getMachines");
    this.requireAuth();
    if (this.config.machines404) throw new LiveApiError(404, "not_found", "not found");
    return { machines: this.machines.map((machine) => ({ ...machine })) };
  }

  async beginAccessChange(
    change: Record<string, unknown>,
    delegationId?: string,
  ): Promise<
    | { mode: "free" }
    | { mode: "passkey"; options: PublicKeyCredentialRequestOptionsJSON }
    | { mode: "delegation"; challenge: string; changeDigest: string }
  > {
    this.record("beginAccessChange", change, delegationId);
    this.requireAuth();
    if (delegationId) {
      return {
        mode: "delegation",
        challenge: `acc_chal_${++this.counter}`,
        changeDigest: `acc_digest_${this.counter}`,
      };
    }
    return { mode: "passkey", options: this.promptOptions("access-change-challenge") };
  }

  async createPairingCode(): Promise<{ code: string; expiresAt: number; pairingId?: string }> {
    this.record("createPairingCode");
    this.requireAuth();
    if (this.config.machines404) throw new LiveApiError(404, "not_found", "not found");
    this.pairingCodeCalls += 1;
    return {
      code: "K7M9Q2X48RTV",
      expiresAt: Date.now() + 600_000,
      pairingId: `pair_${this.pairingCodeCalls}`,
    };
  }

  async renameMachine(machineId: string, name: string): Promise<{ machine: ApiMachine }> {
    this.record("renameMachine", machineId, name);
    this.requireAuth();
    const machine = this.machines.find((item) => item.id === machineId);
    if (!machine) throw new LiveApiError(404, "machine_not_found", "machine not found");
    machine.name = name;
    return { machine: { ...machine } };
  }

  /** Set to make the next update request fail like the Hub would. */
  updateRefusal: string | null = null;

  async updateMachine(machineId: string, version: string): Promise<{ machine: ApiMachine }> {
    this.record("updateMachine", machineId, version);
    this.requireAuth();
    const machine = this.machines.find((item) => item.id === machineId);
    if (!machine?.update) throw new LiveApiError(404, "machine_not_found", "machine not found");
    if (this.updateRefusal) {
      throw new LiveApiError(409, "release_changed", this.updateRefusal);
    }
    machine.update = {
      ...machine.update,
      job: { phase: "requested", version, progress: null, error: null, updatedAt: Date.now() },
    };
    return { machine: { ...machine } };
  }

  async resetMachineAgentUsage(
    machineId: string,
    agentId: import("@tinybots/protocol").AgentUsageId,
  ): Promise<{ machine: ApiMachine }> {
    this.record("resetMachineAgentUsage", machineId, agentId);
    this.requireAuth();
    const machine = this.machines.find((item) => item.id === machineId);
    if (!machine) throw new LiveApiError(404, "machine_not_found", "machine not found");
    const existing = (machine.agentUsage ?? []).find((entry) => entry.agentId === agentId);
    const updated = {
      agentId,
      ready: "yes" as const,
      status: "ok" as const,
      remainingPct: null,
      usedTokens: existing?.usedTokens ?? null,
      resetAt: null,
      source: "manual" as const,
      confidence: "high" as const,
      watching: false,
      measuredAt: Date.now(),
    };
    machine.agentUsage = existing
      ? (machine.agentUsage ?? []).map((entry) => (entry.agentId === agentId ? updated : entry))
      : [...(machine.agentUsage ?? []), updated];
    return { machine: { ...machine, agentUsage: [...machine.agentUsage] } };
  }

  async deleteMachine(machineId: string): Promise<{ ok: true }> {
    this.record("deleteMachine", machineId);
    this.requireAuth();
    this.machines = this.machines.filter((machine) => machine.id !== machineId);
    return { ok: true };
  }

  async getMemories(botId: string): Promise<{ memories: ApiMemory[] }> {
    this.record("getMemories", botId);
    this.requireAuth();
    if (this.config.memories404) throw new LiveApiError(404, "not_found", "not found");
    return { memories: this.memories.filter((memory) => memory.scope === "global" || memory.botId === botId) };
  }

  async createMemory(
    botId: string,
    input: { text: string; kind: string; scope: string; saveAnyway?: boolean },
  ): Promise<{ memory: ApiMemory }> {
    this.record("createMemory", botId, input);
    this.requireAuth();
    this.checkMemoryText(input.text, input.saveAnyway);
    const now = Date.now();
    const memory: ApiMemory = {
      id: this.id("mem"),
      botId: input.scope === "global" ? null : botId,
      scope: input.scope as ApiMemory["scope"],
      kind: input.kind as ApiMemory["kind"],
      text: input.text,
      sourceSessionId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.memories.push(memory);
    return { memory };
  }

  /** The same rules as the Hub: random text needs a second click, a key never passes. */
  private checkMemoryText(text: string, saveAnyway = false): void {
    const filtered = filterMemoryText(text);
    if (filtered.allowed || (filtered.onlyRandom && saveAnyway)) return;
    throw filtered.onlyRandom
      ? new LiveApiError(400, "memory_random", MEMORY_RANDOM_TEXT_MESSAGE)
      : new LiveApiError(400, "memory_secret", `memory text was rejected: ${filtered.reason}`);
  }

  async updateMemory(
    memoryId: string,
    text: string,
    saveAnyway?: boolean,
  ): Promise<{ memory: ApiMemory }> {
    this.record("updateMemory", memoryId, text);
    this.requireAuth();
    this.checkMemoryText(text, saveAnyway);
    const memory = this.memories.find((item) => item.id === memoryId);
    if (!memory) throw new LiveApiError(404, "memory_not_found", "memory not found");
    memory.text = text;
    memory.updatedAt = Date.now();
    return { memory: { ...memory } };
  }

  async deleteMemory(memoryId: string): Promise<{ memory: ApiMemory }> {
    this.record("deleteMemory", memoryId);
    this.requireAuth();
    const memory = this.memories.find((item) => item.id === memoryId);
    if (!memory) throw new LiveApiError(404, "memory_not_found", "memory not found");
    return { memory: { ...memory } };
  }

  async restoreMemory(memoryId: string): Promise<{ memory: ApiMemory }> {
    this.record("restoreMemory", memoryId);
    this.requireAuth();
    const memory = this.memories.find((item) => item.id === memoryId);
    if (!memory) throw new LiveApiError(404, "memory_not_found", "memory not found");
    return { memory: { ...memory } };
  }

  async getConnectors(): Promise<{ connectors: ApiConnector[] }> {
    this.record("getConnectors");
    this.requireAuth();
    return { connectors: this.connectors.map((connector) => structuredClone(connector)) };
  }

  async createConnector(input: {
    name: string;
    url: string;
    authKind: string;
    token?: string;
    headerName?: string;
    headerValue?: string;
    enableBotId?: string;
  }): Promise<{ connector: ApiConnector }> {
    this.record("createConnector", input);
    this.requireAuth();
    if (!input.url.startsWith("https://")) {
      throw new LiveApiError(400, "connector_invalid", "address must use HTTPS");
    }
    const now = Date.now();
    const connector: ApiConnector = {
      id: this.id("conn"),
      name: input.name,
      url: input.url,
      authKind: input.authKind as ApiConnector["authKind"],
      headerName: input.authKind === "header" ? (input.headerName ?? null) : null,
      hasSecret: input.authKind !== "none",
      status: "untested",
      lastError: null,
      toolsSyncedAt: null,
      createdAt: now,
      updatedAt: now,
      tools: [],
      bots: this.bots.map((bot) => ({
        botId: bot.id,
        enabled: input.enableBotId === bot.id,
        tools: {},
      })),
    };
    this.connectors.push(connector);
    return { connector: structuredClone(connector) };
  }

  async updateConnector(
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
  ): Promise<{ connector: ApiConnector }> {
    this.record("updateConnector", connectorId, patch);
    this.requireAuth();
    const connector = this.connectors.find((item) => item.id === connectorId);
    if (!connector) throw new LiveApiError(404, "connector_not_found", "connector not found");
    if (patch.url && !patch.url.startsWith("https://")) {
      throw new LiveApiError(400, "connector_invalid", "address must use HTTPS");
    }
    const changed =
      (patch.url !== undefined && patch.url !== connector.url) ||
      (patch.authKind !== undefined && patch.authKind !== connector.authKind) ||
      (patch.headerName !== undefined &&
        patch.headerName !== (connector.headerName ?? "")) ||
      Boolean(patch.token) ||
      Boolean(patch.headerValue);
    if (patch.name !== undefined) connector.name = patch.name;
    if (patch.url !== undefined) connector.url = patch.url;
    if (patch.authKind !== undefined) connector.authKind = patch.authKind as ApiConnector["authKind"];
    if (patch.headerName !== undefined) connector.headerName = patch.headerName || null;
    if (patch.token || patch.headerValue) connector.hasSecret = true;
    if (patch.enableBotId) {
      let setting = connector.bots.find((entry) => entry.botId === patch.enableBotId);
      if (!setting) {
        setting = { botId: patch.enableBotId, enabled: true, tools: {} };
        connector.bots.push(setting);
      } else {
        setting.enabled = true;
      }
    }
    if (connector.authKind === "none") {
      connector.headerName = null;
      connector.hasSecret = false;
    }
    if (changed) {
      connector.status = "untested";
      connector.lastError = null;
      connector.toolsSyncedAt = null;
      connector.tools = [];
      for (const bot of connector.bots) bot.tools = {};
    }
    connector.updatedAt = Date.now();
    return { connector: structuredClone(connector) };
  }

  async deleteConnector(connectorId: string): Promise<{ deleted: boolean }> {
    this.record("deleteConnector", connectorId);
    this.requireAuth();
    this.connectors = this.connectors.filter((item) => item.id !== connectorId);
    return { deleted: true };
  }

  async testConnector(connectorId: string): Promise<{ connector: ApiConnector }> {
    this.record("testConnector", connectorId);
    this.requireAuth();
    const connector = this.connectors.find((item) => item.id === connectorId);
    if (!connector) throw new LiveApiError(404, "connector_not_found", "connector not found");
    const host = new URL(connector.url).host;
    if (this.config.connectorOAuth === "unsupported") {
      connector.status = "error";
      connector.lastError =
        "This service is not supported yet. Use an access token if the service offers one.";
    } else if (this.config.connectorOAuth === "sign_in") {
      connector.authKind = "oauth";
      connector.status = "untested";
      connector.lastError = null;
      connector.hasSecret = false;
      connector.oauth = {
        host,
        signInHost: host,
        signInNeeded: true,
        reauthNeeded: false,
        needsMoreAccess: false,
      };
    } else if (this.config.connectorOAuth === "reauth") {
      connector.authKind = "oauth";
      connector.status = "error";
      connector.lastError = `Sign in again to ${host}.`;
      connector.hasSecret = false;
      connector.oauth = {
        host,
        signInHost: `auth.${host}`,
        signInNeeded: true,
        reauthNeeded: true,
        needsMoreAccess: false,
      };
    } else if (this.config.connectorTestError) {
      connector.status = "error";
      connector.lastError = this.config.connectorTestError;
    } else {
      connector.status = "ready";
      connector.lastError = null;
      connector.tools = structuredClone(this.connectorTools);
      connector.toolsSyncedAt = Date.now();
      for (const bot of connector.bots) {
        for (const tool of connector.tools) {
          if (!bot.tools[tool.name]) bot.tools[tool.name] = "ask";
        }
      }
    }
    connector.updatedAt = Date.now();
    return { connector: structuredClone(connector) };
  }

  async beginConnectorSignIn(
    connectorId: string,
  ): Promise<{ authorizationUrl: string }> {
    this.record("beginConnectorSignIn", connectorId);
    this.requireAuth();
    const connector = this.connectors.find((item) => item.id === connectorId);
    if (!connector) throw new LiveApiError(404, "connector_not_found", "connector not found");
    return { authorizationUrl: this.config.connectorSignInUrl };
  }

  async signOutConnector(connectorId: string): Promise<{ connector: ApiConnector }> {
    this.record("signOutConnector", connectorId);
    this.requireAuth();
    const connector = this.connectors.find((item) => item.id === connectorId);
    if (!connector) throw new LiveApiError(404, "connector_not_found", "connector not found");
    connector.hasSecret = false;
    connector.status = "untested";
    connector.lastError = null;
    connector.toolsSyncedAt = null;
    connector.tools = [];
    connector.oauth = connector.oauth
      ? { ...connector.oauth, signInNeeded: true, reauthNeeded: false, needsMoreAccess: false }
      : connector.oauth;
    connector.updatedAt = Date.now();
    return { connector: structuredClone(connector) };
  }

  async setConnectorBotEnabled(
    connectorId: string,
    botId: string,
    enabled: boolean,
    _proof?: unknown,
    readTools: readonly string[] = [],
  ): Promise<{ connector: ApiConnector }> {
    this.record(
      "setConnectorBotEnabled",
      connectorId,
      botId,
      enabled,
      ...(readTools.length > 0 ? [readTools] : []),
    );
    this.requireAuth();
    const connector = this.connectors.find((item) => item.id === connectorId);
    if (!connector) throw new LiveApiError(404, "connector_not_found", "connector not found");
    let setting = connector.bots.find((entry) => entry.botId === botId);
    if (!setting) {
      setting = { botId, enabled: false, tools: {} };
      connector.bots.push(setting);
    }
    setting.enabled = enabled;
    for (const name of readTools) setting.tools[name] = "allow";
    for (const tool of connector.tools) {
      if (!setting.tools[tool.name]) setting.tools[tool.name] = "ask";
    }
    connector.updatedAt = Date.now();
    return { connector: structuredClone(connector) };
  }

  async allowConnectorReadTools(
    connectorId: string,
    botId: string,
    readTools: readonly string[],
  ): Promise<{ connector: ApiConnector }> {
    this.record("allowConnectorReadTools", connectorId, botId, readTools);
    this.requireAuth();
    const connector = this.connectors.find((item) => item.id === connectorId);
    const setting = connector?.bots.find((entry) => entry.botId === botId);
    if (!connector || !setting) throw new LiveApiError(404, "bot_not_found", "bot not found");
    for (const name of readTools) setting.tools[name] = "allow";
    return { connector: structuredClone(connector) };
  }

  async setConnectorToolPolicy(
    connectorId: string,
    botId: string,
    toolName: string,
    policy: string,
  ): Promise<{ connector: ApiConnector }> {
    this.record("setConnectorToolPolicy", connectorId, botId, toolName, policy);
    this.requireAuth();
    const connector = this.connectors.find((item) => item.id === connectorId);
    if (!connector) throw new LiveApiError(404, "connector_not_found", "connector not found");
    const setting = connector.bots.find((entry) => entry.botId === botId);
    if (!setting) throw new LiveApiError(404, "bot_not_found", "bot not found");
    setting.tools[toolName] = policy as "off" | "ask" | "allow";
    connector.updatedAt = Date.now();
    return { connector: structuredClone(connector) };
  }

  async setBotOutlawMode(botId: string, enabled: boolean): Promise<{ bot: ApiBot }> {
    this.record("setBotOutlawMode", botId, enabled);
    this.requireAuth();
    const bot = this.bots.find((item) => item.id === botId);
    if (!bot) throw new LiveApiError(404, "bot_not_found", "bot not found");
    bot.outlawMode = enabled;
    bot.updatedAt = Date.now();
    return { bot: this.withActiveRuns(bot) };
  }

  secretRequests: ApiSecretRequest[] = [];
  secrets: ApiSecretEntry[] = [];
  secretTestedOk: boolean | null = true;

  async getSecrets(): Promise<ApiSecretList> {
    this.record("getSecrets");
    this.requireAuth();
    return structuredClone({
      secrets: this.secrets,
      requests: this.secretRequests.filter((request) => request.status === "pending"),
    });
  }

  /** The same rules as the Hub. Records what was asked, never the value itself. */
  async fulfilSecretRequest(requestId: string, input: ApiSecretFulfilRequest) {
    this.record("fulfilSecretRequest", requestId, {
      hasSecret: Boolean(input.values.secret),
      modelId: input.values.modelId,
      confirmDomain: input.confirmDomain,
      confirmOverwrite: input.confirmOverwrite,
    });
    this.requireAuth();
    const request = this.secretRequests.find((item) => item.id === requestId);
    if (!request) throw new LiveApiError(404, "secret_request_not_found", "This request no longer exists.");
    const provider = mismatchedKeyProvider(input.values.secret ?? "", request.target.hostname);
    const warnings: ApiSecretWarning[] = [
      ...(request.target.verified ? [] : [{ kind: "unverified" as const }]),
      ...(provider ? [{ kind: "key_shape" as const, provider }] : []),
    ];
    if (warnings.length > 0 && input.confirmDomain !== request.target.hostname) {
      return {
        error: { code: "secret_confirm_domain" as const, message: "Confirm the address." },
        hostname: request.target.hostname,
        warnings,
      };
    }
    return { request: this.resolveSecret(request, "saved") };
  }

  async cancelSecretRequest(requestId: string) {
    this.record("cancelSecretRequest", requestId);
    this.requireAuth();
    const request = this.secretRequests.find((item) => item.id === requestId);
    if (!request) throw new LiveApiError(404, "secret_request_not_found", "This request no longer exists.");
    return { request: this.resolveSecret(request, "cancelled") };
  }

  requestSecret(request: ApiSecretRequest): void {
    this.secretRequests.push(request);
    this.emit(request.botId, {
      type: "secret.requested",
      sessionId: request.sessionId,
      runId: request.runId,
      request: structuredClone(request),
    });
  }

  resolveSecret(request: ApiSecretRequest, status: "saved" | "cancelled"): ApiSecretRequest {
    request.status = status;
    request.resolvedAt = Date.now();
    request.testedOk = status === "saved" ? this.secretTestedOk : null;
    this.emit(request.botId, {
      type: "secret.resolved",
      sessionId: request.sessionId,
      runId: request.runId,
      resolution: {
        requestId: request.id,
        targetLabel: request.target.label,
        targetOrigin: request.target.origin,
        status,
        testedOk: request.testedOk,
      },
    });
    return structuredClone(request);
  }

  async replaceSecret(
    kind: SecretConsumerKind,
    id: string,
    input: { value: string; confirmDomain?: string },
  ) {
    this.record("replaceSecret", kind, id, { hasSecret: Boolean(input.value), confirmDomain: input.confirmDomain });
    this.requireAuth();
    const entry = this.secrets.find((item) => item.kind === kind && item.id === id);
    if (!entry) throw new LiveApiError(404, "secret_not_found", "This secret no longer exists.");
    const hostname = new URL(entry.origin).hostname;
    const provider = mismatchedKeyProvider(input.value, hostname);
    if (provider && input.confirmDomain !== hostname) {
      return {
        error: { code: "secret_confirm_domain" as const, message: "Confirm the address." },
        hostname,
        warnings: [{ kind: "key_shape" as const, provider }],
      };
    }
    entry.updatedAt = Date.now();
    return { testedOk: this.secretTestedOk };
  }

  async deleteSecret(kind: SecretConsumerKind, id: string): Promise<{ deleted: boolean }> {
    this.record("deleteSecret", kind, id);
    this.requireAuth();
    this.secrets = this.secrets.filter((item) => item.kind !== kind || item.id !== id);
    return { deleted: true };
  }

  async listApprovals(
    botId: string,
    status?: ApiApproval["status"],
  ): Promise<{ approvals: ApiApproval[] }> {
    this.record("listApprovals", botId, status);
    this.requireAuth();
    if (this.config.failListApprovals) {
      throw new LiveApiError(503, "approvals_unavailable", "approval list unavailable");
    }
    return {
      approvals: [...this.approvals.values()]
        .filter(
          (approval) =>
            approval.botId === botId && (!status || approval.status === status),
        )
        .sort((a, b) => a.createdAt - b.createdAt),
    };
  }

  async decideApproval(
    botId: string,
    approvalId: string,
    decision: ApiApprovalDecision,
    proof?: ApiApprovalProof,
    argumentsDigest?: string,
  ): Promise<{ approval: ApiApproval }> {
    if (argumentsDigest !== undefined) {
      this.record("decideApproval", botId, approvalId, decision, proof, argumentsDigest);
    } else {
      this.record("decideApproval", botId, approvalId, decision, proof);
    }
    this.requireAuth();
    const approval = this.approvals.get(approvalId);
    if (!approval || approval.botId !== botId) {
      throw new LiveApiError(404, "approval_not_found", "approval not found");
    }
    if (approval.status !== "pending") {
      if (approval.decision === decision) return { approval: { ...approval } };
      throw new LiveApiError(409, "approval_already_resolved", "approval already resolved");
    }
    if (decision !== "deny") this.requireProof(proof);
    approval.status = decision === "deny" ? "denied" : "approved";
    approval.decision = decision;
    approval.resolvedAt = Date.now();
    this.emit(botId, {
      type: "approval.resolved",
      sessionId: approval.sessionId,
      runId: approval.runId,
      approval: { ...approval },
    });
    return { approval: { ...approval } };
  }

  async getRoutines(botId?: string): Promise<{ routines: ApiRoutine[] }> {
    this.record("getRoutines", botId);
    this.requireAuth();
    return {
      routines: botId
        ? this.routines.filter((routine) => routine.botId === botId)
        : this.routines.slice(),
    };
  }

  private scheduleText(schedule: ApiRoutine["schedule"], timeZone: string): string {
    if (!schedule) return "custom schedule";
    if (schedule.kind === "daily") return `every day at ${schedule.time} (${timeZone})`;
    if (schedule.kind === "weekdays") {
      return `every weekdays at ${schedule.time} (${timeZone})`;
    }
    if (schedule.kind === "monthly") {
      return `on day ${schedule.day} of each month at ${schedule.time} (${timeZone})`;
    }
    if (schedule.kind === "once") {
      return `once at ${new Date(schedule.at).toISOString()} (${timeZone})`;
    }
    return `every ${schedule.minutes} minutes`;
  }

  async createRoutine(
    botId: string,
    input: ApiCreateRoutineRequest,
  ): Promise<{ routine: ApiRoutine }> {
    this.record("createRoutine", botId, input);
    this.requireAuth();
    const now = Date.now();
    const timeZone = input.timeZone ?? "UTC";
    const schedule =
      input.schedule.kind === "once" && typeof input.schedule.at === "string"
        ? { kind: "once" as const, at: Date.parse(input.schedule.at) || now + 3_600_000 }
        : input.schedule;
    const nextRunAt =
      schedule.kind === "once"
        ? schedule.at > now
          ? schedule.at
          : null
        : now + 3_600_000;
    const runIn = input.runIn ?? DEFAULT_ROUTINE_RUN_IN;
    let sessionId: string | null = null;
    if (runIn === "origin-chat") {
      const candidate = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      if (!candidate) {
        throw new LiveApiError(
          400,
          "routine_invalid",
          "origin-chat routines require an existing chat sessionId",
        );
      }
      const target = (this.sessions.get(botId) ?? []).find((session) => session.id === candidate);
      if (!target) {
        throw new LiveApiError(
          400,
          "routine_invalid",
          "selected chat does not exist for this bot",
        );
      }
      if (target.kind === "work") {
        throw new LiveApiError(
          400,
          "routine_invalid",
          "origin-chat routines must bind to a regular chat, not a Work thread",
        );
      }
      if (target.archivedAt != null) {
        throw new LiveApiError(
          400,
          "routine_invalid",
          "cannot bind or enable a scheduled task on an archived chat",
        );
      }
      sessionId = target.id;
    }
    const routine: ApiRoutine = {
      id: this.id("rt"),
      botId,
      name: input.name,
      schedule,
      scheduleText: this.scheduleText(schedule, timeZone),
      timeZone,
      prompt: input.prompt,
      runIn,
      enabled: true,
      nextRunAt,
      lastRunAt: null,
      lastOutcome: null,
      lastReason: null,
      sessionId,
      createdAt: now,
    };
    this.routines.push(routine);
    this.emit(botId, {
      type: "routine.changed",
      action: "created",
      routineId: routine.id,
      routine,
    });
    return { routine: { ...routine } };
  }

  async updateRoutine(
    id: string,
    patch: ApiUpdateRoutineRequest,
  ): Promise<{ routine: ApiRoutine }> {
    this.record("updateRoutine", id, patch);
    this.requireAuth();
    const routine = this.routines.find((item) => item.id === id);
    if (!routine) throw new LiveApiError(404, "routine_not_found", "routine not found");
    if (patch.name !== undefined) routine.name = patch.name;
    if (patch.prompt !== undefined) routine.prompt = patch.prompt;
    if (patch.timeZone !== undefined) routine.timeZone = patch.timeZone;
    if (patch.runIn !== undefined) {
      const prevRunIn = routine.runIn ?? "own-chat";
      routine.runIn = patch.runIn;
      if (patch.runIn === "own-chat" && prevRunIn === "origin-chat") {
        routine.sessionId = null;
      }
    }
    if (patch.sessionId !== undefined && (routine.runIn ?? "own-chat") === "origin-chat") {
      routine.sessionId = patch.sessionId;
    }
    if (patch.schedule !== undefined) {
      const schedule =
        patch.schedule.kind === "once" && typeof patch.schedule.at === "string"
          ? { kind: "once" as const, at: Date.parse(patch.schedule.at) || Date.now() + 3_600_000 }
          : patch.schedule;
      routine.schedule = schedule;
      routine.scheduleText = this.scheduleText(schedule, routine.timeZone);
      if (routine.enabled) {
        routine.nextRunAt =
          schedule.kind === "once"
            ? schedule.at > Date.now()
              ? schedule.at
              : null
            : Date.now() + 3_600_000;
      }
    }
    if (patch.enabled !== undefined) {
      routine.enabled = patch.enabled;
      if (!patch.enabled) routine.nextRunAt = null;
      else if (routine.schedule?.kind === "once") {
        routine.nextRunAt =
          routine.schedule.at > Date.now() ? routine.schedule.at : null;
      } else routine.nextRunAt = Date.now() + 3_600_000;
    }
    routine.scheduleText = this.scheduleText(routine.schedule, routine.timeZone);
    this.emit(routine.botId, {
      type: "routine.changed",
      action: patch.enabled === false ? "paused" : patch.enabled === true ? "resumed" : "updated",
      routineId: routine.id,
      routine: { ...routine },
    });
    return { routine: { ...routine } };
  }

  async deleteRoutine(id: string): Promise<{ deleted: boolean; routine?: ApiRoutine }> {
    this.record("deleteRoutine", id);
    this.requireAuth();
    const routine = this.routines.find((item) => item.id === id);
    if (!routine) throw new LiveApiError(404, "routine_not_found", "routine not found");
    this.routines = this.routines.filter((item) => item.id !== id);
    this.emit(routine.botId, {
      type: "routine.changed",
      action: "deleted",
      routineId: id,
      routine: null,
    });
    return { deleted: true, routine: { ...routine } };
  }

  async pauseRoutine(id: string): Promise<{ routine: ApiRoutine }> {
    this.record("pauseRoutine", id);
    this.requireAuth();
    return this.updateRoutine(id, { enabled: false });
  }

  async resumeRoutine(id: string): Promise<{ routine: ApiRoutine }> {
    this.record("resumeRoutine", id);
    this.requireAuth();
    return this.updateRoutine(id, { enabled: true });
  }

  private async setTaskCancelled(id: string, cancelled: boolean): Promise<{ routine: ApiRoutine }> {
    this.requireAuth();
    const routine = this.routines.find((item) => item.id === id);
    if (!routine) throw new LiveApiError(404, "routine_not_found", "routine not found");
    const at = routine.schedule?.kind === "once" ? routine.schedule.at : null;
    if (cancelled && routine.nextRunAt === null && routine.missedAt == null) {
      throw new LiveApiError(409, "task_conflict", "this task has already started");
    }
    routine.cancelledAt = cancelled ? Date.now() : null;
    routine.enabled = !cancelled;
    routine.nextRunAt = cancelled ? null : at;
    this.emit(routine.botId, {
      type: "routine.changed",
      action: "updated",
      routineId: id,
      routine: { ...routine },
    });
    return { routine: { ...routine } };
  }

  async cancelTask(id: string): Promise<{ routine: ApiRoutine }> {
    this.record("cancelTask", id);
    return this.setTaskCancelled(id, true);
  }

  async restoreTask(id: string): Promise<{ routine: ApiRoutine }> {
    this.record("restoreTask", id);
    return this.setTaskCancelled(id, false);
  }

  private deckPage<T>(rows: T[], query: LivePageQuery = {}): { rows: T[]; nextCursor: string | null } {
    const start = Number(query.cursor ?? 0);
    const end = start + (query.limit ?? 20);
    return { rows: structuredClone(rows.slice(start, end)), nextCursor: end < rows.length ? String(end) : null };
  }

  /** Lets a test change things while a read is on its way back. */
  holdDeckReads: Promise<void> | null = null;

  async getWork(botId: string, query?: LivePageQuery): Promise<ApiWorkPage> {
    this.record("getWork", botId, query);
    this.requireAuth();
    const rows = this.work.filter((item) => item.botId === botId);
    const { rows: finished, nextCursor } = this.deckPage(
      rows.filter((item) => item.finishedAt !== null),
      query,
    );
    const page: ApiWorkPage = {
      seq: this.events.get(botId)?.at(-1)?.seq ?? 0,
      at: Date.now(),
      active: query?.cursor ? [] : structuredClone(rows.filter((item) => item.finishedAt === null)),
      finished,
      nextCursor,
    };
    await this.holdDeckReads;
    return page;
  }

  async getInbox(botId: string, query?: LivePageQuery): Promise<ApiInboxPage> {
    this.record("getInbox", botId, query);
    this.requireAuth();
    const all = this.inbox.filter((item) => item.botId === botId);
    const { rows: items, nextCursor } = this.deckPage(all, query);
    await this.holdDeckReads;
    return { items, nextCursor, pending: all.length };
  }

  async getLearned(botId: string, query?: LivePageQuery): Promise<ApiLearnedPage> {
    this.record("getLearned", botId, query);
    this.requireAuth();
    const { rows: items, nextCursor } = this.deckPage(
      this.learned.filter((item) => item.botId === botId),
      query,
    );
    await this.holdDeckReads;
    return { items, nextCursor };
  }

  async resolveInboxTask(botId: string, itemId: string, decision: ApiTaskDecision) {
    this.record("resolveInboxTask", botId, itemId, decision);
    this.requireAuth();
    if (!this.inbox.some((candidate) => candidate.id === itemId)) {
      throw new LiveApiError(404, "task_not_found", "That was already answered.");
    }
    this.inbox = this.inbox.filter((candidate) => candidate.id !== itemId);
    return { pending: this.inbox.filter((candidate) => candidate.botId === botId).length };
  }

  async resolveInboxItem(
    botId: string,
    itemId: string,
    decision: ApiUnknownDecision,
  ): Promise<ApiResolveUnknownResult> {
    this.record("resolveInboxItem", botId, itemId, decision);
    this.requireAuth();
    if (this.config.unreachableAnswers > 0) {
      this.config.unreachableAnswers -= 1;
      throw new LiveApiError(503, "bot_unreachable", "Saved, but the bot did not hear it yet. Try again.");
    }
    const item = this.inbox.find((candidate) => candidate.id === itemId);
    if (item?.type !== "unknown") {
      throw new LiveApiError(409, "unknown_result_already_resolved", "That was already answered.");
    }
    this.inbox = this.inbox.filter((candidate) => candidate.id !== itemId);
    return {
      item: { ...item, status: decision, resolvedAt: Date.now() },
      pending: this.inbox.filter((candidate) => candidate.botId === botId).length,
      ...(this.config.callsAreGone ? { repeatInChat: true as const } : {}),
    };
  }

  async getInboxCallDetails(botId: string, itemId: string): Promise<ApiInboxCallDetails> {
    this.record("getInboxCallDetails", botId, itemId);
    this.requireAuth();
    return { arguments: this.config.callsAreGone ? null : { to: "anna@example.com" } };
  }

  async undoSoulChange(
    botId: string,
    changeId: string,
  ): Promise<{ change: ApiLearnedSoul; soul: string; soulVersion: number }> {
    this.record("undoSoulChange", botId, changeId);
    this.requireAuth();
    const change = this.learned.find((item) => item.id === changeId);
    if (change?.type !== "soul") throw new LiveApiError(404, "soul_change_not_found", "gone");
    this.learned = this.learned.filter((item) => item !== change);
    const bot = this.bots.find((candidate) => candidate.id === botId)!;
    bot.soul = change.previousSoul;
    bot.soulVersion = (bot.soulVersion ?? 1) + 1;
    return {
      change: { ...change, undoneAt: Date.now(), canUndo: false },
      soul: bot.soul,
      soulVersion: bot.soulVersion,
    };
  }

  async getDreamStatus(botId: string): Promise<ApiDreamStatus> {
    this.record("getDreamStatus", botId);
    this.requireAuth();
    return this.dreamStatus;
  }

  async getMemoryBatch(botId: string, batchId: string): Promise<{ batch: ApiMemoryBatch }> {
    this.record("getMemoryBatch", botId, batchId);
    this.requireAuth();
    const batch = this.memoryBatches.get(batchId);
    if (!batch) throw new LiveApiError(404, "memory_batch_not_found", "gone");
    return { batch };
  }

  async undoMemoryBatch(botId: string, batchId: string): Promise<ApiMemoryBatchUndo> {
    this.record("undoMemoryBatch", botId, batchId);
    this.requireAuth();
    const { batch } = await this.getMemoryBatch(botId, batchId);
    const undone = { ...batch, undoneAt: Date.now() };
    this.memoryBatches.set(batchId, undone);
    this.learned = this.learned.filter((item) => item.id !== batchId);
    return { batch: undone, kept: batch.changes.filter((change) => !change.current).length };
  }

  async getRunStates(): Promise<ApiRunStatesSnapshot> {
    this.record("getRunStates");
    this.requireAuth();
    if (this.runStatesError) throw this.runStatesError;
    return structuredClone(this.runStatesSnapshot);
  }

  async listWorks(botId: string): Promise<ApiWorkListResponse> {
    this.record("listWorks", botId);
    this.requireAuth();
    await this.holdDeckReads;
    return { works: structuredClone(this.works.filter((work) => work.botId === botId)) };
  }

  async getWorkDetail(botId: string, workId: string): Promise<ApiWorkDetailResponse> {
    this.record("getWorkDetail", botId, workId);
    this.requireAuth();
    const work = this.works.find((candidate) => candidate.botId === botId && candidate.id === workId);
    if (!work) throw new LiveApiError(404, "work_not_found", `work ${workId} does not exist`);
    return {
      work: structuredClone(work),
      messages: structuredClone(this.workMessages.get(workId) ?? []),
      jobs: structuredClone(this.workJobs.get(workId) ?? []),
    };
  }

  async sendWorkMessage(
    botId: string,
    workId: string,
    body: ApiWorkMessageRequest,
  ): Promise<ApiSendToWorkResult> {
    this.record("sendWorkMessage", botId, workId, body);
    this.requireAuth();
    const work = this.works.find((candidate) => candidate.botId === botId && candidate.id === workId);
    if (!work) throw new LiveApiError(404, "work_not_found", `work ${workId} does not exist`);
    const createdAt = Date.now();
    const mode = body.mode ?? "next_step";
    const msg: ApiWorkMessage = {
      id: body.messageId ?? `wmsg_${createdAt}`,
      workId,
      author: "owner",
      text: body.text.trim(),
      ownerMessageId: null,
      mode,
      status: "waiting",
      createdAt,
      deliveredAt: null,
    };
    const list = this.workMessages.get(workId) ?? [];
    list.push(msg);
    this.workMessages.set(workId, list);
    if (work.state === "done" || work.state === "failed" || work.state === "stopped") {
      work.state = "running";
      work.finishedAt = null;
    } else if (work.state === "needs_you" && work.needs === "question") {
      work.state = "running";
      work.needs = null;
    }
    const waitingBehind = this.nextWaitingBehind;
    this.nextWaitingBehind = undefined;
    return {
      ok: true,
      workId,
      messageId: msg.id,
      status: mode === "now" ? "restarted" : "will_be_read_next",
      ...(waitingBehind ? { waitingBehind } : {}),
      work: structuredClone(work),
      message: structuredClone(msg),
    };
  }

  async controlWork(
    botId: string,
    workId: string,
    action: ApiWorkControlAction,
  ): Promise<ApiWorkControlResult> {
    this.record("controlWork", botId, workId, action);
    this.requireAuth();
    const work = this.works.find((candidate) => candidate.botId === botId && candidate.id === workId);
    if (!work) throw new LiveApiError(404, "work_not_found", `work ${workId} does not exist`);
    if (action !== "pause") delete work.stalled;
    if (action === "pause") work.state = "paused";
    else if (action === "resume") work.state = "running";
    else if (action === "stop") {
      work.state = "stopped";
      work.finishedAt = Date.now();
    }
    return { ok: true, work: structuredClone(work) };
  }

  switchOptions: ApiWorkSwitchOptions = {
    computer: "Office Mac",
    agents: [
      { agent: "claude", blocked: null, resetAt: null },
      { agent: "opencode", blocked: "signed_out", resetAt: null },
    ],
    problem: null,
  };

  async getWorkSwitchOptions(
    botId: string,
    workId: string,
  ): Promise<{ options: ApiWorkSwitchOptions }> {
    this.record("getWorkSwitchOptions", botId, workId);
    this.requireAuth();
    return { options: structuredClone(this.switchOptions) };
  }

  async switchWorkAgent(
    botId: string,
    workId: string,
    agent: WorkLocalAgent,
  ): Promise<ApiWorkControlResult> {
    this.record("switchWorkAgent", botId, workId, agent);
    this.requireAuth();
    const work = this.works.find((candidate) => candidate.botId === botId && candidate.id === workId);
    if (!work) throw new LiveApiError(404, "work_not_found", `work ${workId} does not exist`);
    Object.assign(work, {
      state: "queued",
      finishedAt: null,
      switchedFrom: work.executor,
      executor: agent,
      executorLocked: true,
    });
    return { ok: true, work: structuredClone(work) };
  }

  async dismissWorkStall(
    botId: string,
    workId: string,
    since: number,
  ): Promise<ApiWorkControlResult> {
    this.record("dismissWorkStall", botId, workId, since);
    this.requireAuth();
    const work = this.works.find((candidate) => candidate.botId === botId && candidate.id === workId);
    if (!work) throw new LiveApiError(404, "work_not_found", `work ${workId} does not exist`);
    if (work.stalled?.since === since) delete work.stalled;
    return { ok: true, work: structuredClone(work) };
  }

  async deleteWork(botId: string, workId: string): Promise<{ deleted: boolean }> {
    this.record("deleteWork", botId, workId);
    this.requireAuth();
    const before = this.works.length;
    this.works = this.works.filter((candidate) => !(candidate.botId === botId && candidate.id === workId));
    if (this.works.length === before) {
      throw new LiveApiError(404, "work_not_found", `work ${workId} does not exist`);
    }
    this.workMessages.delete(workId);
    this.workJobs.delete(workId);
    return { deleted: true };
  }

  async getOutputs(botId: string, limit?: number): Promise<ApiOutputsResponse> {
    this.record("getOutputs", botId, limit);
    this.requireAuth();
    await this.holdDeckReads;
    const filtered = this.outputs.filter((item) => item.botId === botId);
    return { items: structuredClone(limit ? filtered.slice(0, limit) : filtered) };
  }

  async runRoutine(id: string): Promise<ApiRunRoutineResult> {
    this.record("runRoutine", id);
    this.requireAuth();
    if (this.config.failRunRoutine) {
      throw new LiveApiError(503, "run_failed", this.config.failRunRoutine);
    }
    const routine = this.routines.find((item) => item.id === id);
    if (!routine) throw new LiveApiError(404, "routine_not_found", "routine not found");
    if (this.config.runRoutineWaits) {
      return { started: false, routine: { ...routine }, reason: "bot_busy", waiting: true };
    }
    if (this.activeRunsForBot(routine.botId).length > 0) {
      return { started: false, routine: { ...routine }, reason: "bot_busy" };
    }
    if (!routine.sessionId) {
      const created = await this.createSession(routine.botId, routine.name);
      routine.sessionId = created.session.id;
    }
    routine.lastRunAt = Date.now();
    routine.lastOutcome = null;
    this.emit(routine.botId, {
      type: "routine.fired",
      routineId: routine.id,
      sessionId: routine.sessionId,
      scheduledFor: Date.now(),
      status: "started",
      runId: this.id("run"),
    });
    return { started: true, routine: { ...routine }, sessionId: routine.sessionId };
  }

  private emptyUsageTotals(): ApiUsageTotals {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      recordCount: 0,
      routineInputTokens: 0,
      routineOutputTokens: 0,
      routineCachedTokens: 0,
      routineTotalTokens: 0,
      routineRecordCount: 0,
      costUsd: 0,
      hasCost: false,
      reportedCostUsd: 0,
      pricedCostUsd: 0,
      missingCostCount: 0,
    };
  }

  private defaultUsage(timeZone = "UTC"): ApiUsageSummary {
    const now = Date.now();
    const totals = this.emptyUsageTotals();
    return {
      timeZone,
      todayDate: new Date().toISOString().slice(0, 10),
      settings: { timeZone, dailyLimit: null, hardStop: false, prices: {} },
      today: { from: now - 86_400_000, to: now + 86_400_000, ...totals },
      last7: { from: now - 7 * 86_400_000, to: now + 86_400_000, ...totals },
      last30: { from: now - 30 * 86_400_000, to: now + 86_400_000, ...totals },
      bots: this.bots.map((bot) => ({
        botId: bot.id,
        botName: bot.name,
        today: { ...totals },
        last7: { ...totals },
        last30: { ...totals },
      })),
      days: [],
      notices: [],
    };
  }

  async getUsage(timeZone?: string): Promise<{ usage: ApiUsageSummary }> {
    this.record("getUsage", timeZone);
    this.requireAuth();
    if (!this.usage) this.usage = this.defaultUsage(timeZone);
    const usage = structuredClone(this.usage);
    usage.notices = usage.notices.filter((notice) => notice.acknowledgedAt === null);
    return { usage };
  }

  async saveUsageSettings(
    patch: ApiUsageSettingsPatch,
  ): Promise<{ usage: ApiUsageSummary; settings: ApiUsageSettings }> {
    this.record("saveUsageSettings", patch);
    this.requireAuth();
    if (!this.usage) this.usage = this.defaultUsage();
    const next: ApiUsageSettings = {
      timeZone: patch.timeZone ?? this.usage.settings.timeZone,
      dailyLimit:
        patch.dailyLimit !== undefined ? patch.dailyLimit : this.usage.settings.dailyLimit,
      hardStop:
        patch.hardStop !== undefined ? patch.hardStop : this.usage.settings.hardStop === true,
      prices: patch.prices !== undefined ? patch.prices : this.usage.settings.prices,
    };
    this.usage = { ...this.usage, settings: next, timeZone: next.timeZone };
    return { usage: structuredClone(this.usage), settings: next };
  }

  async acknowledgeUsageNotices(ids: string[]): Promise<{ ok: boolean; acknowledged: number }> {
    this.record("acknowledgeUsageNotices", ids);
    this.requireAuth();
    let acknowledged = 0;
    if (this.usage) {
      this.usage.notices = this.usage.notices.map((notice) => {
        if (!ids.includes(notice.id)) return notice;
        acknowledged += 1;
        return { ...notice, acknowledgedAt: Date.now() };
      });
    }
    return { ok: true, acknowledged };
  }

  async getPushConfig(endpoint?: string | null): Promise<ApiPushConfig> {
    this.record("getPushConfig", endpoint ?? null);
    this.requireAuth();
    return {
      available: true,
      publicKey: "BPublicVapidKeyForTests",
      deviceSubscriptions: this.pushSubscriptions.length,
      deviceSubscribed: endpoint
        ? this.pushSubscriptions.some((entry) => entry.endpoint === endpoint)
        : false,
      subscriptions: this.pushSubscriptions.length,
      runNotifications: this.runNotifications,
    };
  }

  async savePushSubscription(
    subscription: ApiPushSubscription,
  ): Promise<ApiPushConfig & { subscribed: boolean }> {
    this.record("savePushSubscription", subscription);
    this.requireAuth();
    this.pushSubscriptions = [
      ...this.pushSubscriptions.filter((entry) => entry.endpoint !== subscription.endpoint),
      subscription,
    ];
    return {
      ...(await this.getPushConfig(subscription.endpoint)),
      subscribed: true,
    };
  }

  async deletePushSubscription(
    endpoint: string | null,
  ): Promise<ApiPushConfig & { subscribed: boolean }> {
    this.record("deletePushSubscription", endpoint);
    this.requireAuth();
    this.pushSubscriptions = endpoint
      ? this.pushSubscriptions.filter((entry) => entry.endpoint !== endpoint)
      : [];
    return {
      ...(await this.getPushConfig(endpoint)),
      subscribed: endpoint
        ? this.pushSubscriptions.some((entry) => entry.endpoint === endpoint)
        : false,
    };
  }

  async sendTestPush(): Promise<ApiPushTestResult> {
    this.record("sendTestPush");
    this.requireAuth();
    return this.pushTestResult;
  }

  async setRunNotifications(enabled: boolean, endpoint?: string | null): Promise<ApiPushConfig> {
    this.record("setRunNotifications", enabled, endpoint ?? null);
    this.requireAuth();
    this.runNotifications = enabled;
    return this.getPushConfig(endpoint ?? null);
  }

  async setSessionPresence(
    botId: string,
    sessionId: string,
    viewing: boolean,
  ): Promise<{ ok: boolean; viewing: boolean }> {
    this.record("setSessionPresence", botId, sessionId, viewing);
    this.requireAuth();
    this.presence.push({ botId, sessionId, viewing });
    return { ok: true, viewing };
  }

  connectStream(
    getCursors: () => Readonly<Record<string, number>>,
    handlers: LiveStreamHandlers,
  ): () => void {
    this.record("connectStream");
    this.streamConnections += 1;
    const listener = { getCursors, handlers, connected: true };
    this.listeners.add(listener);
    handlers.onAppEvent(this.appStateEvent());
    const cursors = getCursors();
    for (const [botId, list] of this.events) {
      for (const event of list) {
        if (event.seq > (cursors[botId] ?? 0)) handlers.onEvent(botId, event);
      }
    }
    handlers.onStatus("open");
    return () => {
      listener.connected = false;
      this.listeners.delete(listener);
    };
  }

  simulateDisconnect(_botId?: string): void {
    for (const listener of this.listeners) {
      listener.connected = false;
      listener.handlers.onStatus("closed");
    }
  }

  /** Replays app state and the events the client missed, as the real socket does. */
  simulateCaughtUp(frame: ApiAppStreamCaughtUp): void {
    for (const listener of this.listeners) {
      if (listener.connected) listener.handlers.onCaughtUp?.(frame);
    }
  }

  simulateReconnect(_botId?: string): void {
    for (const listener of this.listeners) {
      listener.connected = true;
      listener.handlers.onAppEvent(this.appStateEvent());
      listener.handlers.onStatus("connecting");
      const cursors = listener.getCursors();
      for (const [botId, list] of this.events) {
        for (const event of list) {
          if (event.seq > (cursors[botId] ?? 0)) listener.handlers.onEvent(botId, event);
        }
      }
      listener.handlers.onStatus("open");
    }
  }
}

export function serverWithBot() {
  const server = new FakeLiveServer();
  server.connections[0] = {
    ...server.connections[0]!,
    status: "ready",
    config: { gatewayId: "gw", modelId: "fake-model" },
  };
  server.bots.push({
    id: "bot_1",
    name: "Sunny",
    themeColor: "apricot",
    personality: "Warm and concise.",
    soul: "You are Sunny, a helpful personal assistant.",
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  const session = {
    id: "sess_1",
    botId: "bot_1",
    title: "Tokyo flight",
    lastOpenedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  server.sessions.set("bot_1", [session]);
  server.messages.set("sess_1", []);
  return { server, session };
}
