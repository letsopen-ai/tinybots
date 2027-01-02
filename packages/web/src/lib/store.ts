import {
  generatePairingCode,
  type ApiStepRule,
  type ApiChatGptDeviceLogin,
  type ApiCodexModelCatalog,
  type ApiArchiveSessionRequest,
  type ApiCreateRoutineRequest,
  type ApiGatewayList,
  type ApiGatewayModelCatalog,
  type ApiProviderModelCatalog,
  type ApiQueuedMessage,
  type ApiSecretFulfilRequest,
  type ApiSecretWarning,
  type ApiSendMode,
  type ApiSendToWorkResult,
  MAX_BOT_PERSONALITY_CHARS,
  MAX_BOT_SOUL_CHARS,
  MAX_MACHINE_NOTE_CHARS,
  MAX_MEMORY_CHARS,
  type ApiDreamStatus,
  type ApiMemoryBatch,
  type ApiSoulHistory,
  type ApiSoulVersion,
  type ApiTaskDecision,
  type ApiUnknownDecision,
  modelWindowProblem,
  type ApiModelWindowRequest,
  type ApiUpdateRoutineRequest,
  type ApiUsageSettingsPatch,
  type ApiWorkControlAction,
  type ApiWorkControlResult,
  type ApiWorkSwitchOptions,
  type WorkLocalAgent,
  type ApiWorkDetailResponse,
  type ApiFormSubmitRequest,
  type ApiPasskeyNotice,
  type SecretConsumerKind,
  type ApprovalWindowChoice,
  type WorkMessageMode,
  type AgentControlActionRequest,
} from "@tinybots/protocol";
import type { FormSubmitResult } from "@/components/reply-ui/context";
import {
  type DeckList,
  deckFor,
  markForgotten,
  markSoulUndone,
  markMemoryBatchUndone,
  pauseClock,
  putLearned,
  putRoutine,
  putWork,
  putWorkV2,
  removeWorkV2,
  resumeClock,
} from "./deck";
import {
  DEMO_CALL_ARGUMENTS,
  addBusyDemo,
  addDemoApproval,
  addWorkDemo,
  createDemoDecks,
  demoWorkItem,
  demoMemoryBatch,
} from "./demo-deck";
import type { InboxCallDetails, UnknownAnswer } from "./live-deck";
import type { DraftStorage } from "./draft-storage";
import { createLiveStore } from "./live-store";
import {
  LiveClient,
  type LiveDeviceRemovalChoice,
  type LiveTransport,
} from "./live";
import {
  type ApiApprovalDecision,
  type ApiConnector,
  type AppSettingsPage,
  type ConnectProviderInput,
  type ConnectProviderResult,
  type ConnectProviderStage,
  type AppSnapshot,
  type AppState,
  type Bot,
  type BotsView,
  type BotSettingsPage,
  type CloudConnectionId,
  type ComputerChoice,
  type Machine,
  type MemoryItem,
  type MemoryReceipt,
  type ModelConnection,
  type Screen,
  type Session,
  type TaskMode,
  type TaskReceipt,
  type TaskRun,
  type ThemeId,
  type TinybotsApi,
  type TinybotsEvent,
  canUseMachine,
  cloudIssue,
  formatMachineLastSeen,
  createApiAdapter,
  createDemoSnapshot,
  withExtraDemoBots,
  hasCliAccess,
  sortedSessionsForBot,
  updateCloudConnection,
} from "./api";

export interface PasskeyRemovalResult {
  ok: boolean;
  conflict: boolean;
  /** Says why nothing changed when a passkey check did not go through. */
  message?: string;
}

export type PasskeyAddResult =
  | { status: "added" }
  /** Made, but not saved until a passkey the owner already has says yes. */
  | { status: "confirm"; message?: string }
  | { status: "failed"; message: string };

export interface DeviceRemovalResult extends PasskeyRemovalResult {
  signedOut: boolean;
}

export type LogoutResult = PasskeyRemovalResult;

export interface TaskTiming {
  step1: number;
  step2: number;
  step3: number;
}

export interface Scheduler {
  setTimeout: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface CreateAppStoreOptions {
  api?: TinybotsApi;
  transport?: LiveTransport;
  now?: () => number;
  timing?: Partial<TaskTiming>;
  scheduler?: Scheduler;
  snapshot?: AppSnapshot;
  storage?: DraftStorage | null;
  /** Watchdog interval (ms) while a visible chat still shows a running run. */
  runWatchdogIntervalMs?: number;
}

const DEFAULT_TIMING: TaskTiming = { step1: 1500, step2: 40000, step3: 6000 };

const DEFAULT_SCHEDULER: Scheduler = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle),
};

export interface AppActions {
  selectSession(sessionId: string): void;
  /** Load the next older page of a windowed chat history (no-op otherwise). */
  loadOlderHistory(sessionId: string): void;
  selectBotTopSession(botId: string): void;
  setDraft(sessionId: string, draft: string): void;
  toggleSessions(botId: string): void;
  sendMessage(text: string, sessionId?: string, mode?: ApiSendMode): void;
  /** Validate and upload picked files into this chat's composer attachments. */
  attachFiles(sessionId: string, files: File[]): void;
  removePendingAttachment(sessionId: string, localId: string): void;
  retryPendingAttachment(sessionId: string, localId: string): void;
  removeQueuedMessage(sessionId: string, id: string): void;
  clearQueuedMessages(sessionId: string): void;
  dispatchQueuedMessage(sessionId: string, id: string): void;
  /** Interrupt the active run (if any) and send every queued message together. */
  interruptQueuedMessages(sessionId: string): void;
  pauseRun(botId?: string): void;
  resumeRun(botId?: string): void;
  stopRun(botId?: string): void;
  /** Narrow ACP control for one live local-agent call (cancel, steer, permission decision). */
  agentControl(
    botId: string,
    callId: string,
    action: AgentControlActionRequest,
  ): Promise<{ ok: boolean; error?: string }>;
  togglePin(botId: string, machineId: string): void;
  /** Saves an explicit computer choice: auto (Let choose), none (No computer), or a machine. */
  chooseComputer(botId: string, choice: ComputerChoice): void;
  setTheme(botId: string, theme: ThemeId): void;
  selectModel(botId: string, connectionId: CloudConnectionId): boolean;
  setAutoMemory(botId: string, enabled: boolean): void;
  setBotOutlawMode(botId: string, enabled: boolean): Promise<string | null>;
  updateBotLimits(
    botId: string,
    patch: {
      runTokenLimit?: number | null;
      runMoneyLimitUsd?: number | null;
    },
  ): Promise<string | null>;
  setRunNotifications(enabled: boolean): Promise<string | null>;
  setSessionPresence(botId: string, sessionId: string, viewing: boolean): void;
  setDelegateToCodex(botId: string, enabled: boolean): void;
  undoMemory(memoryId: string): void;
  restoreMemory(memoryId: string): void;
  deleteMemory(memoryId: string): void;
  /** True when saved. A text says why not, and false that the text can not be saved. */
  editMemory(
    memoryId: string,
    text: string,
    saveAnyway?: boolean,
  ): boolean | Promise<boolean | string>;
  openScreen(screen: Screen, options?: { replace?: boolean }): void;
  openRoot(screen: Screen): void;
  openBots(
    view?: BotsView,
    botId?: string,
    page?: BotSettingsPage,
    options?: { soulHistory?: true },
  ): void;
  expandBotsBot(botId: string, page?: BotSettingsPage): void;
  openAppSettings(page?: AppSettingsPage): void;
  replaceScreen(screen: Screen): void;
  backScreen(): void;
  closeModal(): void;
  openBotComputers(botId?: string): void;
  openMachineFromComputers(machineId: string): void;
  openMachineFromBot(botId: string, machineId: string): void;
  saveMachineAccess(machineId: string, botAccess: string[] | null): void;
  addMachineNote(machineId: string, text: string): string | null;
  startPairing(): void;
  simulateCodeEntry(): boolean;
  approveComputer(shortName: string, botAccess: string[] | null): string | null;
  setGatewayBilling(billing: "keys" | "credits"): void;
  setGatewayId(gatewayId: string): void;
  setGatewayModel(model: string): void;
  setChatGptState(state: "connected" | "expired" | "off"): void;
  setCustomState(state: "off" | "settings" | "stored" | "unreachable" | "rejected"): void;
  disconnectConnection(id: CloudConnectionId): void;
  /** A problem stays until it is closed. `isNote` is for news that needs no reading. */
  setToast(text: string | null, isNote?: boolean): void;
  dispatch(event: TinybotsEvent): void;
  destroy(): void;
  /** Clears the rebuildable local cache; optionally also removes unsent drafts. */
  clearLocalCache(options?: { includeDrafts?: boolean }): Promise<void>;
  /** Feature switch: false disables cache hydration/writes and falls back to the network path. */
  setLocalCacheEnabled(enabled: boolean): void;
  refresh(): void;
  createBot(input: {
    name: string;
    theme: ThemeId;
    connectionId: CloudConnectionId;
  }): void;
  /** Deletes the bot for good. Returns an error message, or null when it is gone. */
  deleteBot(botId: string): Promise<string | null>;
  renameBot(botId: string, name: string): boolean | Promise<boolean>;
  /** `soulVersion` is the version the text was written from; an older one is refused. */
  saveSoul(
    botId: string,
    input: { personality: string; soul: string; soulVersion?: number; soulLocks?: string[] },
  ): boolean | Promise<boolean>;
  createSession(botId: string, title?: string): void;
  renameSession(sessionId: string, title: string): string | null | Promise<string | null>;
  archiveSession(sessionId: string, options?: ApiArchiveSessionRequest): Promise<boolean>;
  restoreSession(sessionId: string): Promise<boolean>;
  deleteSession(sessionId: string): Promise<boolean>;
  loadArchivedSessions(): Promise<string | null>;
  loadArchiveRetention(): Promise<string | null>;
  saveArchiveRetention(retentionDays: number | null): Promise<string | null>;
  retryMessage(sessionId: string, messageId: string): void;
  /** Removes a user message bubble that never reached the Hub. */
  discardFailedMessage(sessionId: string, messageId: string): void;
  clickReply(
    sessionId: string,
    messageId: string,
    elementId: string,
    /** What the click sends, shown right away as the owner's message. */
    message: string,
    blockId?: string,
    option?: number,
  ): void;
  submitForm(
    sessionId: string,
    messageId: string,
    body: ApiFormSubmitRequest,
  ): Promise<FormSubmitResult>;
  loadDevices(): Promise<boolean>;
  createInvite(): void;
  /** Downloads everything. Resolves to what went wrong, or null. */
  exportData(): Promise<string | null>;
  revokeDevice(
    deviceId: string,
    choice?: LiveDeviceRemovalChoice,
  ): Promise<DeviceRemovalResult>;
  logout(choice?: LiveDeviceRemovalChoice): Promise<LogoutResult>;
  loadPasskeys(): Promise<boolean>;
  loadPasskeyStatus(): void;
  addPasskey(name: string): Promise<PasskeyAddResult>;
  /**
   * Second half of adding when passkeys exist. "confirm" means try this half
   * again; "failed" means start over.
   */
  confirmPasskey(): Promise<PasskeyAddResult>;
  /** Proves on a newly signed-in device that one of the passkeys works. */
  checkPasskey(): Promise<string | null>;
  /** Leaves the full-screen passkey step. The Hub still guards approvals. */
  closePasskeyStep(): void;
  setApprovalWindow(choice: ApprovalWindowChoice): Promise<string | null>;
  setRequirePasskey(enabled: boolean): Promise<{ cancelled: boolean; failure: string | null }>;
  removePasskey(passkeyId: string, knownUsedBy?: string[]): Promise<PasskeyRemovalResult>;
  /** Reverses a passkey change, with a check by another passkey. */
  undoPasskeyNotice(notice: ApiPasskeyNotice): Promise<string | null>;
  /** Hides a passkey notice on this device. */
  dismissPasskeyNotice(noticeId: string): Promise<void>;
  signInWithPasskey(): Promise<string | null>;
  loadMachines(): void | Promise<void>;
  renameMachine(machineId: string, name: string): string | null | Promise<string | null>;
  removeMachine(machineId: string): boolean | Promise<boolean>;
  /** Ask a computer to update to the version the owner confirmed. Returns an error. */
  updateMachine(machineId: string, version: string): Promise<string | null>;
  /** Clears a mistaken exhausted signal for a local agent (`source: manual`). */
  resetMachineAgentUsage?(
    machineId: string,
    agentId: import("@tinybots/protocol").AgentUsageId,
  ): Promise<string | null>;
  loadMemories(botId?: string): void;
  addMemory(input: {
    text: string;
    kind: "preference" | "fact" | "convention";
    scope: "bot" | "global";
    /** The owner read that the text looks random. */
    saveAnyway?: boolean;
    /** Owner bot for a private memory; defaults to the active chat bot. */
    botId?: string;
  }): string | null | Promise<string | null>;
  saveGatewayConnection(gatewayId: string, modelId: string): Promise<string> | string;
  saveChatGptConnection(input: {
    accessToken: string;
    refreshToken?: string;
    modelId?: string;
    accountId?: string;
    expiresAt?: number;
  }): Promise<string> | string;
  refreshChatGptConnection(): Promise<string> | string;
  startChatGptDeviceLogin(): Promise<ApiChatGptDeviceLogin>;
  pollChatGptDeviceLogin(): Promise<ApiChatGptDeviceLogin>;
  cancelChatGptDeviceLogin(): Promise<void>;
  loadChatGptModels(): Promise<ApiCodexModelCatalog>;
  saveChatGptModel(modelId: string): Promise<string | null>;
  loadGatewayGateways(): Promise<ApiGatewayList>;
  loadGatewayModels(): Promise<ApiGatewayModelCatalog>;
  saveCustomConnection(baseUrl: string, modelId: string): Promise<string> | string;
  /** The owner's own context and reply size for a connection. Resolves to what went wrong, or null. */
  saveModelWindow(id: CloudConnectionId, input: ApiModelWindowRequest): Promise<string | null>;
  /** "Always allow in this app" for one bot. Null when they could not be read or changed. */
  loadStepRules(botId: string): Promise<ApiStepRule[] | null>;
  removeStepRule(botId: string, rule: ApiStepRule): Promise<ApiStepRule[] | null>;
  saveProviderConnection(
    id: "opencode" | "openrouter",
    input: { apiKey?: string; modelId?: string },
  ):
    | Promise<{ ok: boolean; message: string }>
    | { ok: boolean; message: string };
  loadProviderModels(
    id: "opencode" | "openrouter",
  ): Promise<ApiProviderModelCatalog> | ApiProviderModelCatalog;
  loadConnectors(): void;
  createConnector(input: {
    name: string;
    url: string;
    authKind: string;
    token?: string;
    headerName?: string;
    headerValue?: string;
  }): Promise<{ failure: string | null; connector: ApiConnector | null; cancelled?: boolean }>;
  updateConnector(
    connectorId: string,
    patch: {
      name?: string;
      url?: string;
      authKind?: string;
      token?: string;
      headerName?: string;
      headerValue?: string;
    },
  ): Promise<{ failure: string | null; cancelled?: boolean } | string | null>;
  deleteConnector(connectorId: string): Promise<string | null>;
  testConnector(connectorId: string): Promise<string | null>;
  beginConnectorSignIn(
    connectorId: string,
  ): Promise<{ failure: string | null; cancelled?: boolean } | string | null>;
  signOutConnector(connectorId: string): Promise<string | null>;
  /** `readTools`: the read-only tools the owner saw listed; they start as Allow. */
  setConnectorBotEnabled(
    connectorId: string,
    botId: string,
    enabled: boolean,
    readTools?: readonly string[],
  ): Promise<void>;
  allowConnectorReadTools(
    connectorId: string,
    botId: string,
    readTools: readonly string[],
  ): Promise<void>;
  setConnectorToolPolicy(
    connectorId: string,
    botId: string,
    toolName: string,
    policy: string,
  ): Promise<void>;
  connectProvider(
    input: ConnectProviderInput,
    options?: { onProgress?: (stage: ConnectProviderStage) => void },
  ): Promise<ConnectProviderResult>;
  decideApproval(
    botId: string,
    approvalId: string,
    decision: ApiApprovalDecision,
  ): Promise<string | null>;
  /** Sends the value straight to the Hub. It is never kept in app state. */
  fulfilSecretRequest(
    requestId: string,
    input: ApiSecretFulfilRequest,
  ): Promise<SecretSaveResult>;
  cancelSecretRequest(requestId: string): Promise<string | null>;
  loadSecrets(): void;
  replaceSecret(
    kind: SecretConsumerKind,
    id: string,
    input: { value: string; confirmDomain?: string },
  ): Promise<SecretSaveResult>;
  deleteSecret(kind: SecretConsumerKind, id: string): Promise<string | null>;
  loadRoutines(botId?: string): void;
  createRoutine(botId: string, input: ApiCreateRoutineRequest): Promise<string | null>;
  updateRoutine(id: string, patch: ApiUpdateRoutineRequest): Promise<string | null>;
  deleteRoutine(id: string): Promise<boolean>;
  pauseRoutine(id: string): Promise<boolean>;
  resumeRoutine(id: string): Promise<boolean>;
  runRoutine(id: string): Promise<string | null>;
  openRoutineChat(botId: string, sessionId: string): void;
  /** Cancels a one-time task that has not started. Returns an error, or null. */
  cancelTask(id: string): Promise<string | null>;
  /** Undoes `cancelTask`. */
  restoreTask(id: string): Promise<string | null>;
  /** Shows a bot's Deck in the main view. Opening any chat leaves it. */
  openDeck(botId: string): void;
  /** Goes back to the chat that was open. */
  closeDeck(): void;
  setDeckDraft(botId: string, text: string): void;
  /** Starts a new chat with this first message and opens it. Returns an error, or null. */
  startChat(botId: string, text: string): Promise<string | null>;
  /** Loads one bot's Work, Inbox, Learned and Scheduled; events keep them current. */
  loadDeck(botId: string): Promise<void>;
  loadOutputs(botId: string): Promise<void>;
  loadWorks(botId: string): Promise<void>;
  loadMoreDeck(botId: string, list: DeckList): Promise<void>;
  /** The owner's answer about a task the server gave up on. Null when it was saved. */
  resolveTask(botId: string, itemId: string, decision: ApiTaskDecision): Promise<string | null>;
  /** The owner's answer about an action whose result is unknown. */
  resolveUnknown(
    botId: string,
    itemId: string,
    decision: ApiUnknownDecision,
  ): Promise<UnknownAnswer>;
  /** What exactly was sent for an unknown result, read when the owner asks. */
  inboxCallDetails(botId: string, itemId: string): Promise<InboxCallDetails>;
  /** Puts back the exact soul from before a learned change. */
  undoSoulChange(botId: string, changeId: string): Promise<string | null>;
  /** How the last background memory update went. Null when it could not be read. */
  loadDreamStatus(botId: string): Promise<ApiDreamStatus | null>;
  /** One batch of memory changes with old and new texts, or an error text. */
  loadMemoryBatch(botId: string, batchId: string): Promise<ApiMemoryBatch | string>;
  /** Undoes a batch. Resolves to how many changes stayed, or an error text. */
  undoMemoryBatch(botId: string, batchId: string): Promise<number | string>;
  /** One page of the soul's history, newest first. Null when it could not be read. */
  loadSoulVersions(botId: string, before?: number): Promise<ApiSoulHistory | null>;
  /** Puts an older soul back as a new version. Resolves to an error text or null. */
  restoreSoul(botId: string, version: number): Promise<string | null>;
  /** Opens a Work thread drawer/view (from Deck or an origin-chat result card). */
  openWorkThread(botId: string, workId: string, options?: { focusGuidance?: boolean }): void;
  /** Lazy-loads a Work's details, messages, jobs, and thread history. */
  loadWorkDetail(botId: string, workId: string): Promise<ApiWorkDetailResponse | null>;
  /** Sends owner guidance (`next_step` or `now`) to a Work thread. */
  sendWorkMessage(
    botId: string,
    workId: string,
    text: string,
    mode?: WorkMessageMode,
  ): Promise<ApiSendToWorkResult>;
  /** Pauses, resumes, or stops a Work by id. */
  controlWork(
    botId: string,
    workId: string,
    action: ApiWorkControlAction,
  ): Promise<ApiWorkControlResult>;
  /** Who could take over this Work on its computer, or an error text. */
  loadWorkSwitchOptions(botId: string, workId: string): Promise<ApiWorkSwitchOptions | string>;
  /** Moves a paused or stopped Work to another agent and starts it. */
  switchWorkAgent(
    botId: string,
    workId: string,
    agent: WorkLocalAgent,
  ): Promise<ApiWorkControlResult>;
  /** Hides the stalled notice that began at `since`. The Work itself does not change. */
  dismissWorkStall(botId: string, workId: string, since: number): Promise<ApiWorkControlResult>;
  /** Deletes a Work and its thread. */
  deleteWork(botId: string, workId: string): Promise<boolean>;
  loadUsage(): void;
  saveUsageSettings(patch: ApiUsageSettingsPatch): Promise<string | null>;
  acknowledgeUsageNotices(ids: string[]): Promise<void>;
  loadPushConfig(): void;
  enablePushNotifications(): Promise<string | null>;
  disablePushNotifications(): Promise<string | null>;
  sendTestPushNotification(): Promise<string | null>;
  openApprovalTarget(target: {
    botId: string;
    sessionId: string;
    approvalId?: string;
  }): void;
}

export type SecretSaveResult =
  | { ok: true; testedOk: boolean | null }
  | {
      ok: false;
      message: string;
      /** The owner must type this hostname first. */
      confirm?: { hostname: string; warnings: ApiSecretWarning[] };
      /** Something is already saved there. */
      overwrite?: true;
      /** Owner closed the passkey prompt; show no error banner. */
      cancelled?: boolean;
    };

export interface AppStore extends AppActions {
  getState(): AppState;
  subscribe(listener: () => void): () => void;
}

export type { ApiConnector };

export {
  getBot,
  getSession,
  getTopSessionForBot,
  getActiveBot,
  getActiveSession,
  getPinnedMachine,
  getBotComputers,
  modelStatusForConnection,
  machineById,
  memoryById,
  issueForBot,
} from "./selectors";
import {
  getActiveBot as selectorGetActiveBot,
  getTopSessionForBot as selectorGetTopSessionForBot,
} from "./selectors";

const looksSensitive = (text: string): boolean =>
  /\bsk-[\w-]{10,}|\bbearer\s+\S{10,}|(?:api[ _-]?key|token|password|secret)\s*[:=]\s*\S|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(
    text,
  );

const memoryBlocked = (text: string): boolean =>
  /password|token|secret|api.key|\d{4}|sk-|[a-z0-9]{25}/i.test(text);

function formatMachineNames(machines: readonly Machine[], ids: readonly string[]): string {
  const names = ids
    .map((id) => machines.find((machine) => machine.id === id)?.name ?? id)
    .filter(Boolean);
  if (names.length === 0) return "";
  if (names.length === 1) return names[0] ?? "";
  try {
    return new Intl.ListFormat("en").format(names);
  } catch {
    return names.join(", ");
  }
}

function cloneState(state: AppState): AppState {
  return structuredClone(state);
}

function nextIdFactory(initial = 0): () => number {
  let value = initial;
  return () => {
    value += 1;
    return value;
  };
}

function addTaskReceipt(session: Session, kind: TaskReceipt["kind"], text: string, now: number): void {
  const lastMessage = session.messages[session.messages.length - 1];
  session.taskReceipts.push({
    id: `tr-${now}-${session.taskReceipts.length + 1}`,
    kind,
    text,
    afterMessageId: lastMessage?.id,
    createdAt: now,
  });
}

const TASK_COPY: Record<
  TaskMode,
  { title: string; toolLabel: string; actions: [string, string, string]; completion: string }
> = {
  flight: {
    title: "Checking in",
    toolLabel: "Safari",
    actions: ["Opening your booking", "Selecting window seat 14A", "Confirming check-in"],
    completion: "Checked in for Tokyo. You’re in 14A, a window seat.",
  },
  folder: {
    title: "Finding files",
    toolLabel: "Files",
    actions: ["Opening the folder", "Looking for matches", "Reviewing files"],
    completion: "I found the latest draft in the project folder.",
  },
  cli: {
    title: "Running Codex",
    toolLabel: "AI Agents",
    actions: ["Starting Codex", "Working in the project folder", "Collecting the result"],
    completion: "Codex finished the sample task.",
  },
  screen: {
    title: "Working",
    toolLabel: "Screen",
    actions: ["Opening the app", "Reviewing the screen", "Finishing up"],
    completion: "The desktop preview is complete. No real changes were made.",
  },
};

type ChooseResult =
  | { targets: string[] }
  | { error: string }
  | { plain: true; memory?: boolean };

function chooseForTask(
  state: AppState,
  bot: Bot,
  text: string,
  cli: boolean,
  folder: boolean,
): ChooseResult {
  const words = ` ${text.toLowerCase().replace(/[^a-z0-9-]+/g, " ")} `;
  const mentions = (name: string): boolean => words.includes(` ${name} `);
  const named = state.machines.filter(
    (machine) => mentions(machine.name.toLowerCase()) || mentions(machine.id),
  );
  if (bot.computerMode === "none") {
    return {
      error: `No computer is set for ${bot.name}. Chat, memory and connectors still work.`,
    };
  }
  const pin = state.machines.find((machine) => machine.id === bot.pin);
  const needsPin = /\bpinned (computer|machine|device)\b/i.test(text);
  const unclear = /\b(that|other|which) (computer|machine|device)\b/i.test(text);
  const ask: ChooseResult = {
    error: "Which computer should I use? Send the request again with its name.",
  };
  if (named.length === 0 && unclear) return ask;
  if (needsPin && !pin) return ask;
  if (needsPin && pin && !named.includes(pin)) named.push(pin);

  const capable = (machine: Machine): boolean =>
    cli ? hasCliAccess(machine) : folder ? machine.tools.folders : machine.tools.screen;

  const unavailable = (machine: Machine): ChooseResult => {
    if (!canUseMachine(machine, bot.id)) {
      return { error: `${bot.name} can’t access ${machine.name}. Nothing ran.` };
    }
    if (!machine.online) {
      const seen = formatMachineLastSeen(machine);
      return {
        error: `${machine.name} is not connected.${seen ? ` ${seen}.` : ""} Nothing ran or queued. Send the request again when it reconnects.`,
      };
    }
    const tools = cli ? "AI Agents" : folder ? "Files" : "Screen";
    return {
      error: `Enable ${tools} in the tinybots desktop app on ${machine.name} first. Nothing ran.`,
    };
  };

  if (named.length > 0) {
    const blocked = named.find((machine) => !canUseMachine(machine, bot.id) || !machine.online || !capable(machine));
    return blocked ? unavailable(blocked) : { targets: named.map((machine) => machine.id) };
  }

  const pc = mentions("pc") || /\b(on windows|windows computer)\b/i.test(text);
  const mac = mentions("mac") || mentions("macbook") || mentions("macos");
  if (pc && mac) return ask;
  const platform = pc ? "Windows" : mac ? "macOS" : null;
  const allowed = state.machines.filter(
    (machine) => canUseMachine(machine, bot.id) && (!platform || machine.os === platform),
  );
  if (allowed.length === 0 && platform) {
    return { error: `${bot.name} has no access to a ${platform} computer. Nothing ran.` };
  }
  if (allowed.length === 0) {
    return { error: `No computers are available to ${bot.name}. Check agent access in Computers.` };
  }
  const equipped = allowed.filter(capable);
  const ready = equipped.filter((machine) => machine.online);
  if (pin && ready.includes(pin)) return { targets: [pin.id] };
  if (ready.length === 1 && ready[0]) return { targets: [ready[0].id] };
  const projectMac = ready.find((machine) => machine.id === "mbp");
  if (projectMac && folder && /draft|project folder/i.test(text)) {
    return { targets: [projectMac.id] };
  }
  if (ready.length > 1) return ask;
  const candidates = equipped.length ? equipped : allowed;
  if (candidates.length > 1) return ask;
  const only = candidates[0];
  return only ? unavailable(only) : ask;
}

function saveMemoryIfNeeded(
  state: AppState,
  bot: Bot,
  text: string,
  now: number,
): MemoryItem | null {
  if (!bot.autoMemory || memoryBlocked(text)) return null;
  const match = text.match(/(?:remember(?: that)?[,:]? |i (?:prefer|like|always) )([^.!?\n]+)/i);
  if (!match) return null;
  const raw = match[0] ?? "";
  let fact = /window seat/i.test(raw)
    ? `Prefers window seats${/evening/i.test(raw) ? " on evening flights" : ""}`
    : raw.replace(/^remember(?: that)?[,:]? /i, "").trim();
  fact = fact.trim();
  if (!fact || fact.length > 300) return null;
  const duplicate = state.memories.some(
    (memory) =>
      !memory.deleted &&
      (memory.ownerBotId === bot.id || memory.ownerBotId === null) &&
      memory.text.toLowerCase() === fact.toLowerCase(),
  );
  if (duplicate) return null;
  const memory: MemoryItem = {
    id: `mem-${now}-${state.memories.length + 1}`,
    ownerBotId: bot.id,
    text: fact,
    source: text,
    deleted: false,
    createdAt: now,
  };
  state.memories.push(memory);
  return memory;
}

export function createAppStore(options: CreateAppStoreOptions = {}): AppStore {
  if (options.transport) {
    return createLiveStore(options.transport, {
      now: options.now,
      storage: options.storage,
      runWatchdogIntervalMs: options.runWatchdogIntervalMs,
    });
  }
  const useDemo =
    options.api !== undefined ||
    import.meta.env.MODE === "test" ||
    (import.meta.env.DEV &&
      typeof location !== "undefined" &&
      new URLSearchParams(location.search).get("demo") === "1");
  if (!options.api && !useDemo) {
    return createLiveStore(new LiveClient(), {
      now: options.now,
      storage: options.storage,
      runWatchdogIntervalMs: options.runWatchdogIntervalMs,
    });
  }
  const api = options.api ?? createApiAdapter();
  const now = options.now ?? (() => Date.now());
  const timing: TaskTiming = { ...DEFAULT_TIMING, ...options.timing };
  const scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
  const nextId = nextIdFactory();

  const fourBots =
    import.meta.env.DEV &&
    !options.snapshot &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("bots") === "4";
  const workDemo =
    import.meta.env.DEV &&
    !options.snapshot &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("work") === "1";
  let snapshot = options.snapshot ?? api.loadSnapshot() ?? createDemoSnapshot(now());
  if (fourBots) snapshot = withExtraDemoBots(snapshot, now());
  let state: AppState = {
    ...structuredClone(snapshot),
    archivedSessions: [],
    ...createDemoDecks(snapshot, now()),
    modalStack: [],
    modalNotice: "",
    toast: null,
    pairing: null,
    mode: "mock",
    auth: "ready",
    online: true,
    reconnecting: false,
    memoriesAvailable: true,
    machinesAvailable: true,
    aiGateway: { available: true, defaultGatewayId: "default" },
    devices: [],
    invite: null,
  };
  addDemoApproval(state);
  if (fourBots) addBusyDemo(state, now());
  if (workDemo) addWorkDemo(state, now());
  const demoSouls = new Map<string, ApiSoulVersion[]>();
  const listeners = new Set<() => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** What the demo script does next for each run. Only its action is shown. */
  const script = new Map<string, { next: number; dueAt: number; remainingMs: number }>();

  function emitChange(): void {
    for (const listener of listeners) listener();
  }

  function setState(updater: (draft: AppState) => void): void {
    const draft = cloneState(state);
    updater(draft);
    state = draft;
    emitChange();
  }

  /** The demo keeps its soul history in memory, newest first. */
  function demoSoulHistory(bot: Bot): ApiSoulVersion[] {
    let versions = demoSouls.get(bot.id);
    if (!versions) {
      const version = (soul: string, number: number, rest: Partial<ApiSoulVersion>) => ({
        version: number,
        soul,
        locks: bot.soulLocks ?? [],
        author: null,
        restoredFrom: null,
        changeId: null,
        at: now() - 72 * 3_600_000,
        ...rest,
      });
      const change = state.decks?.[bot.id]?.learned.find((item) => item.type === "soul");
      const current = bot.soulVersion ?? 1;
      versions =
        change?.type === "soul" && change.soul === bot.soul && current > 1
          ? [
              version(bot.soul, current, { author: "bot", changeId: change.id, at: change.at }),
              version(change.previousSoul, current - 1, {}),
            ]
          : [version(bot.soul, current, {})];
      demoSouls.set(bot.id, versions);
    }
    return versions;
  }

  function putDemoSoul(
    bot: Bot,
    soul: string,
    by: Pick<ApiSoulVersion, "author"> & Partial<ApiSoulVersion>,
    locks = bot.soulLocks ?? [],
  ): void {
    const versions = demoSoulHistory(bot);
    bot.soulLocks = locks;
    if (soul === bot.soul) return;
    bot.soul = soul;
    bot.soulVersion = versions[0]!.version + 1;
    versions.unshift({
      restoredFrom: null,
      changeId: null,
      ...by,
      version: bot.soulVersion,
      soul,
      locks,
      at: now(),
    });
  }

  function syncDemoBotRun(draft: AppState, botId: string): void {
    const bot = draft.bots.find((candidate) => candidate.id === botId);
    if (!bot) return;
    const runs = draft.sessions
      .filter((session) => session.botId === botId && session.run)
      .map((session) => session.run!);
    runs.sort((a, b) => b.startedAt - a.startedAt);
    bot.run = runs[0] ?? null;
  }

  function demoRunSession(draft: AppState, target?: string) {
    if (target) {
      const direct = draft.sessions.find((session) => session.id === target);
      if (direct) return direct;
    }
    const botId = target ?? draft.activeBotId;
    const bot = draft.bots.find((candidate) => candidate.id === botId);
    if (!bot) return undefined;
    const open = draft.sessions.find(
      (session) => session.id === draft.openSessionByBot[bot.id] && session.botId === bot.id,
    );
    if (open?.run) return open;
    const running = draft.sessions.filter(
      (session) => session.botId === bot.id && session.run,
    );
    if (running.length > 0) {
      running.sort((a, b) => (b.run?.startedAt ?? 0) - (a.run?.startedAt ?? 0));
      return running[0];
    }
    return open;
  }

  function clearRunTimer(runId: string): void {
    const timer = timers.get(runId);
    if (timer !== undefined) {
      scheduler.clearTimeout(timer);
      timers.delete(runId);
    }
  }

  function durationForStep(step: number): number {
    return step === 1 ? timing.step1 : step === 2 ? timing.step2 : timing.step3;
  }

  function scheduleRun(botId: string, runId: string, delay: number): void {
    clearRunTimer(runId);
    const timer = scheduler.setTimeout(() => {
      timers.delete(runId);
      onRunTimer(botId, runId);
    }, delay);
    timers.set(runId, timer);
  }

  function finishDemoWork(
    draft: AppState,
    run: TaskRun,
    end: { state: "done" | "stopped"; result: string; at: number },
  ): void {
    const ended = { ...run, ...pauseClock(run, end.at) };
    putWork(deckFor(draft, run.botId), demoWorkItem(draft, ended, end));
  }

  function onRunTimer(botId: string, runId: string): void {
    let nextSchedule: { botId: string; runId: string; delay: number } | null = null;
    setState((draft) => {
      const session = draft.sessions.find((candidate) => candidate.run?.id === runId);
      const run = session?.run;
      const plan = script.get(runId);
      if (!session || !run || !plan || run.paused) return;
      const currentTime = now();
      const copy = TASK_COPY[run.mode];
      const action = copy.actions[plan.next];
      if (action) {
        plan.next += 1;
        const delay = durationForStep(plan.next);
        plan.dueAt = currentTime + delay;
        plan.remainingMs = delay;
        run.action = action;
        putWork(deckFor(draft, session.botId), demoWorkItem(draft, run));
        syncDemoBotRun(draft, session.botId);
        nextSchedule = { botId, runId, delay };
        return;
      }
      script.delete(runId);
      addTaskReceipt(session, "completed", copy.completion, currentTime);
      finishDemoWork(draft, run, { state: "done", result: copy.completion, at: currentTime });
      session.run = null;
      syncDemoBotRun(draft, session.botId);
      const nextQueued = session.queuedMessages?.shift();
      if (nextQueued) {
        const bot = draft.bots.find((candidate) => candidate.id === session.botId);
        if (bot) {
          nextSchedule = runDemoMessageInDraft(draft, bot, session, nextQueued.text, currentTime);
        }
      }
    });
    if (nextSchedule) {
      const { botId: nextBotId, runId: nextRunId, delay } = nextSchedule;
      scheduleRun(nextBotId, nextRunId, delay);
    }
  }

  function runDemoMessageInDraft(
    draft: AppState,
    bot: Bot,
    session: Session,
    text: string,
    currentTime: number,
  ): { botId: string; runId: string; delay: number } | null {
    const memory = saveMemoryIfNeeded(draft, bot, text, currentTime);

    session.messages.push({
      id: `msg-${nextId()}`,
      role: "user",
      text,
      createdAt: currentTime,
    });

    const cli = bot.delegateToCodex;
    const flight = !cli && /flight|check(?: me)?[ -]?in|seat|boarding/i.test(text);
    const folder = !cli && !flight && /file|folder|draft|document/i.test(text);
    const plain =
      !cli &&
      !flight &&
      !folder &&
      (/^(hi|hello|hey|thanks)[!. ]*$/i.test(text) ||
        /^(remember|i prefer|i like|i always)\b/i.test(text));

    let replyText = "";
    let targets: string[] | null = null;

    if (plain) {
      replyText =
        memory !== null
          ? "I’ll keep that in mind."
          : /^remember\b/i.test(text)
            ? "No new memory saved. Check your memory settings or use a short, non-sensitive preference."
            : "I’m here. What would you like to do?";
    } else {
      const result = chooseForTask(draft, bot, text, cli, folder);
      if ("error" in result) {
        replyText = result.error;
      } else if ("targets" in result) {
        targets = result.targets;
      }
    }

    let mode: TaskMode = cli ? "cli" : flight ? "flight" : folder ? "folder" : "screen";
    if (targets) {
      const names = formatMachineNames(draft.machines, targets);
      replyText = flight
        ? `I’ll check you in on ${names} and look for a window seat.`
        : cli
          ? `I’ll send this task to Codex on ${names}.`
          : folder
            ? `I’ll look on ${names}.`
            : `I’ll take a look on ${names}.`;
      const pin = draft.machines.find((machine) => machine.id === bot.pin);
      if (pin && !targets.includes(pin.id)) {
        replyText += ` ${pin.name} stays pinned${pin.online ? "." : " but is offline."}`;
      }
    } else if (!plain) {
      mode = "screen";
    }

    const assistantId = `msg-${nextId()}`;
    session.messages.push({
      id: assistantId,
      role: "assistant",
      text: replyText,
      createdAt: currentTime,
    });

    if (memory) {
      const receipt: MemoryReceipt = {
        id: `mr-${nextId()}`,
        memoryId: memory.id,
        afterMessageId: assistantId,
        createdAt: currentTime,
      };
      putLearned(deckFor(draft, bot.id), {
        type: "memory",
        id: memory.id,
        botId: bot.id,
        scope: "bot",
        text: memory.text,
        at: memory.createdAt,
        sessionId: session.id,
        sessionTitle: session.title,
      });
      session.memoryReceipts.push(receipt);
    }

    if (targets) {
      const copy = TASK_COPY[mode];
      const runId = `run-${nextId()}`;
      const delay = durationForStep(1);
      const run: TaskRun = {
        id: runId,
        botId: bot.id,
        sessionId: session.id,
        machines: targets,
        mode,
        title: copy.title,
        toolLabel: copy.toolLabel,
        paused: false,
        startedAt: currentTime,
        activeMs: 0,
        clockStartedAt: currentTime,
        action: copy.actions[0],
        computer: {
          id: targets[0]!,
          name: formatMachineNames(draft.machines, targets.slice(0, 1)),
        },
      };
      script.set(runId, { next: 1, dueAt: currentTime + delay, remainingMs: delay });
      putWork(deckFor(draft, bot.id), demoWorkItem(draft, run));
      for (const machineId of targets) {
        bot.lastUsed = { ...bot.lastUsed, [machineId]: currentTime };
      }
      session.run = run;
      syncDemoBotRun(draft, bot.id);
      return { botId: bot.id, runId, delay };
    }
    return null;
  }

  function ensurePairing(draft: AppState): void {
    const currentTime = now();
    if (!draft.pairing || currentTime >= draft.pairing.expiresAt) {
      draft.pairing = {
        code: generatePairingCode(),
        expiresAt: currentTime + 600000,
      };
    }
  }

  function resolveBlocked(draft: AppState): void {
    for (const bot of draft.bots) {
      const connection = draft.cloud[bot.model];
      if (cloudIssue(connection)) continue;
      for (const session of draft.sessions) {
        if (session.botId === bot.id) session.blocked = false;
      }
    }
  }

  function activateBotTopSession(draft: AppState, botId: string): void {
    const top = selectorGetTopSessionForBot(draft, botId);
    draft.activeBotId = botId;
    draft.openSessionByBot[botId] = top.id;
  }

  function openScreenInternal(draft: AppState, screen: Screen, replace: boolean): void {
    if (screen.name === "pair") ensurePairing(draft);
    if (replace && draft.modalStack.length > 0) {
      draft.modalStack = [...draft.modalStack.slice(0, -1), screen];
    } else {
      draft.modalStack = [...draft.modalStack, screen];
    }
    draft.modalNotice = "";
  }

  function removeDemoInboxItem(draft: AppState, botId: string, itemId: string): void {
    const deck = deckFor(draft, botId);
    deck.inbox = deck.inbox.filter((item) => item.id !== itemId);
    draft.inboxCounts = { ...draft.inboxCounts, [botId]: deck.inbox.length };
  }

  function switchDemoRoutine(id: string, enabled: boolean): boolean {
    if (!state.routines?.some((routine) => routine.id === id)) return false;
    setState((draft) => {
      const routine = draft.routines?.find((candidate) => candidate.id === id);
      if (!routine) return;
      routine.enabled = enabled;
      routine.nextRunAt = enabled ? now() + 86_400_000 : null;
    });
    return true;
  }

  const actions: AppActions = {
    selectSession(sessionId) {
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!session) return;
        const currentTime = now();
        const maxOpened = draft.sessions.reduce(
          (max, candidate) => Math.max(max, candidate.lastOpenedAt),
          0,
        );
        session.lastOpenedAt = Math.max(currentTime, maxOpened + 1);
        draft.activeBotId = session.botId;
        draft.openSessionByBot[session.botId] = session.id;
        draft.deckOpen = false;
        const top = draft.modalStack.at(-1);
        if (top?.name === "bots") draft.modalStack = [];
      });
    },

    loadOlderHistory(sessionId) {
      // The demo store keeps complete histories in memory; nothing to page in.
      void sessionId;
    },

    selectBotTopSession(botId) {
      setState((draft) => {
        if (!draft.bots.some((bot) => bot.id === botId)) return;
        activateBotTopSession(draft, botId);
        draft.deckOpen = false;
      });
    },

    setDraft(sessionId, draftText) {
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (session) session.draft = draftText;
      });
    },

    toggleSessions(botId) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (bot) bot.expanded = !bot.expanded;
      });
    },

    sendMessage(rawText, explicitSessionId, mode) {
      const text = rawText.trim();
      if (!text) return;
      let started: { botId: string; runId: string; delay: number } | null = null;
      let stoppedRunId: string | null = null;
      setState((draft) => {
        const activeBot = draft.bots.find((bot) => bot.id === draft.activeBotId);
        if (!activeBot) return;
        const session = explicitSessionId
          ? draft.sessions.find((candidate) => candidate.id === explicitSessionId)
          : selectorGetTopSessionForBot(draft, activeBot.id);
        if (!session) return;
        const bot = draft.bots.find((candidate) => candidate.id === session.botId);
        if (!bot) return;

        if (looksSensitive(text)) {
          session.draft = "";
          draft.toast = "Keep credentials out of this demo.";
          draft.toastIsNote = false;
          return;
        }

        if (session.run) {
          if (mode === "queue") {
            session.draft = "";
            draft.toast = null;
            const queued: ApiQueuedMessage = {
              id: `q-${nextId()}`,
              sessionId: session.id,
              text,
              createdAt: now(),
            };
            session.queuedMessages = [...(session.queuedMessages ?? []), queued];
            return;
          }
          if (mode !== "interrupt") return;
          stoppedRunId = session.run.id;
          script.delete(session.run.id);
          finishDemoWork(draft, session.run, {
            state: "stopped",
            result: "Stopped before an answer.",
            at: now(),
          });
          session.run = null;
          syncDemoBotRun(draft, session.botId);
        }

        const issue = cloudIssue(draft.cloud[bot.model]);
        if (issue) {
          session.blocked = true;
          session.draft = text;
          return;
        }

        session.blocked = false;
        session.draft = "";
        draft.toast = null;
        started = runDemoMessageInDraft(draft, bot, session, text, now());
      });
      if (stoppedRunId) clearRunTimer(stoppedRunId);
      if (started) {
        const { botId, runId, delay } = started;
        scheduleRun(botId, runId, delay);
      }
    },

    attachFiles(sessionId, files) {
      void sessionId;
      if (files.length === 0) return;
      actions.setToast("Attachments are available in live chats.");
    },

    removePendingAttachment(sessionId, localId) {
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (session?.pendingAttachments) {
          session.pendingAttachments = session.pendingAttachments.filter(
            (item) => item.localId !== localId,
          );
        }
      });
    },

    retryPendingAttachment() {
      // Demo store has no uploads.
    },

    removeQueuedMessage(sessionId, id) {
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!session?.queuedMessages) return;
        session.queuedMessages = session.queuedMessages.filter((item) => item.id !== id);
      });
    },

    clearQueuedMessages(sessionId) {
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        if (!session) return;
        session.queuedMessages = [];
      });
    },

    dispatchQueuedMessage(sessionId, id) {
      let started: { botId: string; runId: string; delay: number } | null = null;
      let stoppedRunId: string | null = null;
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        const queued = session?.queuedMessages?.find((item) => item.id === id);
        if (!session || !queued) return;
        const bot = draft.bots.find((candidate) => candidate.id === session.botId);
        if (!bot) return;
        session.queuedMessages = (session.queuedMessages ?? []).filter((item) => item.id !== id);
        if (session.run) {
          stoppedRunId = session.run.id;
          script.delete(session.run.id);
          finishDemoWork(draft, session.run, {
            state: "stopped",
            result: "Stopped before an answer.",
            at: now(),
          });
          session.run = null;
          syncDemoBotRun(draft, session.botId);
        }
        session.blocked = false;
        draft.toast = null;
        started = runDemoMessageInDraft(draft, bot, session, queued.text, now());
      });
      if (stoppedRunId) clearRunTimer(stoppedRunId);
      if (started) {
        const { botId, runId, delay } = started;
        scheduleRun(botId, runId, delay);
      }
    },

    interruptQueuedMessages(sessionId) {
      let started: { botId: string; runId: string; delay: number } | null = null;
      let stoppedRunId: string | null = null;
      setState((draft) => {
        const session = draft.sessions.find((candidate) => candidate.id === sessionId);
        const queued = (session?.queuedMessages ?? []).slice();
        if (!session || queued.length === 0) return;
        const bot = draft.bots.find((candidate) => candidate.id === session.botId);
        if (!bot) return;
        session.queuedMessages = [];
        if (session.run) {
          stoppedRunId = session.run.id;
          script.delete(session.run.id);
          finishDemoWork(draft, session.run, {
            state: "stopped",
            result: "Stopped before an answer.",
            at: now(),
          });
          session.run = null;
          syncDemoBotRun(draft, session.botId);
        }
        session.blocked = false;
        draft.toast = null;
        started = runDemoMessageInDraft(
          draft,
          bot,
          session,
          queued.map((item) => item.text).join("\n\n"),
          now(),
        );
      });
      if (stoppedRunId) clearRunTimer(stoppedRunId);
      if (started) {
        const { botId, runId, delay } = started;
        scheduleRun(botId, runId, delay);
      }
    },

    pauseRun(target) {
      let clearId: string | null = null;
      setState((draft) => {
        const session = demoRunSession(draft, target);
        const run = session?.run;
        if (!session || !run || run.paused) return;
        const plan = script.get(run.id);
        if (plan) plan.remainingMs = Math.max(0, plan.dueAt - now());
        run.paused = true;
        Object.assign(run, pauseClock(run, now()));
        putWork(deckFor(draft, session.botId), demoWorkItem(draft, run));
        syncDemoBotRun(draft, session.botId);
        clearId = run.id;
      });
      if (clearId) clearRunTimer(clearId);
    },

    resumeRun(target) {
      let resume: { botId: string; runId: string; delay: number } | null = null;
      setState((draft) => {
        const session = demoRunSession(draft, target);
        const run = session?.run;
        if (!session || !run || !run.paused) return;
        const currentTime = now();
        const plan = script.get(run.id);
        const delay = plan?.remainingMs ?? 0;
        if (plan) plan.dueAt = currentTime + delay;
        run.paused = false;
        Object.assign(run, resumeClock(run, currentTime));
        putWork(deckFor(draft, session.botId), demoWorkItem(draft, run));
        syncDemoBotRun(draft, session.botId);
        resume = { botId: session.botId, runId: run.id, delay };
      });
      if (resume) {
        const { botId: resumeBotId, runId, delay } = resume;
        scheduleRun(resumeBotId, runId, delay);
      }
    },

    agentControl() {
      return Promise.resolve({ ok: false, error: "unsupported_in_mock" });
    },

    stopRun(target) {
      let clearId: string | null = null;
      setState((draft) => {
        const session = demoRunSession(draft, target);
        const run = session?.run;
        if (!session || !run) return;
        clearId = run.id;
        const names = formatMachineNames(draft.machines, run.machines);
        addTaskReceipt(
          session,
          "stopped",
          `Stopped on ${names}. Any completed steps may still apply.`,
          now(),
        );
        script.delete(run.id);
        finishDemoWork(draft, run, {
          state: "stopped",
          result: "Stopped before an answer.",
          at: now(),
        });
        session.run = null;
        syncDemoBotRun(draft, session.botId);
      });
      if (clearId) clearRunTimer(clearId);
    },

    togglePin(botId, machineId) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        const machine = draft.machines.find((candidate) => candidate.id === machineId);
        if (!bot || !machine || !canUseMachine(machine, botId)) return;
        const wasPinned = bot.computerMode === "auto" && bot.pin === machineId;
        bot.computerMode = "auto";
        bot.pin = wasPinned ? null : machineId;
      });
    },

    chooseComputer(botId, choice) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (!bot) return;
        if (choice.kind === "none") {
          bot.computerMode = "none";
          bot.pin = null;
          return;
        }
        if (choice.kind === "auto") {
          bot.computerMode = "auto";
          bot.pin = null;
          return;
        }
        const machine = draft.machines.find((candidate) => candidate.id === choice.machineId);
        if (!machine || !canUseMachine(machine, botId)) return;
        bot.computerMode = "auto";
        bot.pin = machine.id;
      });
    },

    setTheme(botId, theme) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (bot) bot.theme = theme;
      });
    },

    selectModel(botId, connectionId) {
      const connection = state.cloud[connectionId];
      if (!connection || cloudIssue(connection)) return false;
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (!bot) return;
        bot.model = connectionId;
        for (const session of draft.sessions) {
          if (session.botId === botId) session.blocked = false;
        }
      });
      return true;
    },

    setAutoMemory(botId, enabled) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (bot) bot.autoMemory = enabled;
      });
    },

    setBotOutlawMode(botId, enabled) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (bot) bot.outlawMode = enabled;
      });
      return Promise.resolve(null);
    },

    updateBotLimits(botId, patch) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (!bot) return;
            if (patch.runTokenLimit !== undefined) bot.runTokenLimit = patch.runTokenLimit;
        if (patch.runMoneyLimitUsd !== undefined) {
          bot.runMoneyLimitUsd = patch.runMoneyLimitUsd;
        }
      });
      return Promise.resolve(null);
    },

    setRunNotifications() {
      return Promise.resolve("Notifications are available in the live app.");
    },

    setSessionPresence() {
      // Presence is only sent in the live app.
    },

    setDelegateToCodex(botId, enabled) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (bot) bot.delegateToCodex = enabled;
      });
    },

    undoMemory(memoryId) {
      setState((draft) => {
        const memory = draft.memories.find((candidate) => candidate.id === memoryId);
        if (memory) memory.deleted = true;
        markForgotten(draft, memoryId, true);
      });
    },

    deleteMemory(memoryId) {
      setState((draft) => {
        const memory = draft.memories.find((candidate) => candidate.id === memoryId);
        if (memory) memory.deleted = true;
        markForgotten(draft, memoryId, true);
      });
    },

    restoreMemory(memoryId) {
      setState((draft) => {
        const memory = draft.memories.find((candidate) => candidate.id === memoryId);
        if (memory) memory.deleted = false;
        markForgotten(draft, memoryId, false);
      });
    },

    editMemory(memoryId, rawText) {
      const text = rawText.trim();
      if (!text || text.length > MAX_MEMORY_CHARS || memoryBlocked(text)) return false;
      let edited = false;
      setState((draft) => {
        const memory = draft.memories.find((candidate) => candidate.id === memoryId);
        if (!memory) return;
        memory.text = text;
        for (const deck of Object.values(draft.decks ?? {})) {
          const learned = deck.learned.find((item) => item.type === "memory" && item.id === memoryId);
          if (learned) learned.text = text;
        }
        edited = true;
      });
      return edited;
    },

    openScreen(screen, openOptions) {
      setState((draft) => {
        openScreenInternal(draft, screen, openOptions?.replace ?? false);
      });
    },

    openRoot(screen) {
      setState((draft) => {
        if (screen.name === "pair") ensurePairing(draft);
        draft.modalStack = [screen];
        draft.modalNotice = "";
      });
    },

    openBots(view = "overview", botId, page, options) {
      const targetId = view === "bot" ? (botId ?? state.activeBotId) : botId;
      if (view === "bot" && !state.bots.some((bot) => bot.id === targetId)) return;
      setState((draft) => {
        draft.modalStack =
          view === "bot"
            ? [{ name: "bots", view, botId: targetId, page: page ?? "identity", ...options }]
            : [{ name: "bots", view, page }];
        draft.modalNotice = "";
      });
    },

    expandBotsBot(botId, page) {
      if (!state.bots.some((bot) => bot.id === botId)) return;
      setState((draft) => {
        const screen: Screen = { name: "bots", view: "bot", botId, page: page ?? "identity" };
        const top = draft.modalStack.at(-1);
        // A single Bots screen: expanding a bot updates it in place instead of
        // stacking a second disconnected layout.
        draft.modalStack =
          top?.name === "bots" ? [...draft.modalStack.slice(0, -1), screen] : [screen];
        draft.modalNotice = "";
      });
    },

    openAppSettings(page = "providers") {
      setState((draft) => {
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
    },

    replaceScreen(screen) {
      setState((draft) => {
        openScreenInternal(draft, screen, true);
      });
    },

    backScreen() {
      setState((draft) => {
        draft.modalStack = draft.modalStack.slice(0, -1);
        draft.modalNotice = "";
      });
    },

    closeModal() {
      setState((draft) => {
        draft.modalStack = [];
        draft.modalNotice = "";
      });
    },

    openBotComputers(botId) {
      setState((draft) => {
        const targetId = botId ?? draft.activeBotId;
        if (!draft.bots.some((bot) => bot.id === targetId)) return;
        activateBotTopSession(draft, targetId);
        draft.modalStack = [{ name: "botComputers", botId: targetId }];
        draft.modalNotice = "";
      });
    },

    openMachineFromComputers(machineId) {
      setState((draft) => {
        // The machine detail sits on top of App settings → Computers, so Back
        // returns to the computer list it was opened from.
        draft.modalStack = [...draft.modalStack, { name: "machine", machineId }];
        draft.modalNotice = "";
      });
    },

    openMachineFromBot(botId, machineId) {
      setState((draft) => {
        if (!draft.bots.some((bot) => bot.id === botId)) return;
        if (!draft.machines.some((machine) => machine.id === machineId)) return;
        activateBotTopSession(draft, botId);
        draft.modalStack = [
          { name: "botComputers", botId },
          { name: "machine", machineId },
        ];
        draft.modalNotice = "";
      });
    },

    saveMachineAccess(machineId, botAccess) {
      setState((draft) => {
        const machine = draft.machines.find((candidate) => candidate.id === machineId);
        if (!machine) return;
        const before = new Set(
          draft.bots.filter((bot) => canUseMachine(machine, bot.id)).map((bot) => bot.id),
        );
        machine.botAccess = botAccess;
        const after = new Set(
          botAccess === null ? draft.bots.map((bot) => bot.id) : botAccess,
        );
        const currentTime = now();
        for (const bot of draft.bots) {
          if (!before.has(bot.id) || after.has(bot.id)) continue;
          if (bot.pin === machineId) {
            bot.pin = null;
            const session = sortedSessionsForBot(draft.sessions, bot.id)[0];
            if (session) {
              addTaskReceipt(
                session,
                "info",
                `${machine.name} was unpinned because ${bot.name} lost access.`,
                currentTime,
              );
            }
          }
          for (const session of draft.sessions) {
            if (session.botId !== bot.id) continue;
            const run = session.run;
            if (!run?.machines.includes(machineId)) continue;
            const remaining = run.machines.filter((id) => id !== machineId);
            if (remaining.length > 0) {
              run.machines = remaining;
              addTaskReceipt(
                session,
                "info",
                `${bot.name} stopped using ${machine.name}. The task ${run.paused ? "remains paused" : "continues"} on ${formatMachineNames(draft.machines, remaining)}.`,
                currentTime,
              );
            } else {
              clearRunTimer(run.id);
              addTaskReceipt(
                session,
                "stopped",
                `${bot.name}’s task stopped because it has no remaining computers.`,
                currentTime,
              );
              script.delete(run.id);
              finishDemoWork(draft, run, {
                state: "stopped",
                result: "Stopped: no computer left to use.",
                at: currentTime,
              });
              session.run = null;
            }
          }
          syncDemoBotRun(draft, bot.id);
          const available = draft.machines.some(
            (candidate) => canUseMachine(candidate, bot.id) && hasCliAccess(candidate),
          );
          if (!available) bot.delegateToCodex = false;
        }
        draft.modalNotice = "Agent access updated. Local tool permissions are unchanged.";
        const top = draft.modalStack.at(-1);
        if (top?.name === "manageAccess") {
          draft.modalStack = draft.modalStack.slice(0, -1);
          const below = draft.modalStack.at(-1);
          if (!below || below.name !== "machine") {
            draft.modalStack = [...draft.modalStack, { name: "machine", machineId }];
          }
        }
      });
    },

    addMachineNote(machineId, rawText) {
      const machine = state.machines.find((candidate) => candidate.id === machineId);
      const bot = selectorGetActiveBot(state);
      if (!machine || !canUseMachine(machine, bot.id)) return `Unavailable to ${bot.name}`;
      const text = rawText.trim();
      if (!text || text.length > MAX_MACHINE_NOTE_CHARS || looksSensitive(text)) {
        return "Enter a short note without credentials.";
      }
      setState((draft) => {
        const target = draft.machines.find((candidate) => candidate.id === machineId);
        if (!target) return;
        target.notes.unshift({
          id: `note-${nextId()}`,
          machineId,
          authorBotId: bot.id,
          text,
          createdAt: now(),
        });
      });
      return null;
    },

    startPairing() {
      setState((draft) => {
        draft.pairing = {
          code: generatePairingCode(),
          expiresAt: now() + 600000,
        };
      });
    },

    simulateCodeEntry() {
      const pairing = state.pairing;
      if (!pairing || now() >= pairing.expiresAt) {
        actions.startPairing();
        return false;
      }
      setState((draft) => {
        draft.pairing = null;
        const top = draft.modalStack.at(-1);
        if (top?.name === "pair") {
          draft.modalStack = [...draft.modalStack.slice(0, -1), { name: "approval" }];
        } else {
          draft.modalStack = [...draft.modalStack, { name: "approval" }];
        }
        draft.modalNotice = "";
      });
      return true;
    },

    approveComputer(rawShortName, botAccess) {
      const shortName = rawShortName.trim();
      if (!/^[a-z][a-z0-9-]{0,15}$/.test(shortName)) {
        return "Choose a unique, valid short name.";
      }
      if (state.machines.some((machine) => machine.id === shortName)) {
        return "Choose a unique, valid short name.";
      }
      let normalizedAccess = botAccess;
      if (botAccess !== null && state.bots.every((bot) => botAccess.includes(bot.id))) {
        normalizedAccess = null;
      }
      setState((draft) => {
        if (draft.machines.some((machine) => machine.id === shortName)) return;
        const machine: Machine = {
          id: shortName,
          name: shortName,
          os: "macOS",
          online: true,
          tools: { screen: false, folders: false, commands: false, agentCli: false },
          botAccess: normalizedAccess,
          notes: [],
        };
        draft.machines.push(machine);
        const top = draft.modalStack.at(-1);
        if (top?.name === "approval") {
          draft.modalStack = [
            ...draft.modalStack.slice(0, -1),
            { name: "machine", machineId: shortName },
          ];
        } else {
          draft.modalStack = [...draft.modalStack, { name: "machine", machineId: shortName }];
        }
        draft.modalNotice = "";
      });
      return null;
    },

    setGatewayBilling(billing) {
      setState((draft) => {
        draft.cloud = updateCloudConnection(draft.cloud, "gateway", { state: billing });
        resolveBlocked(draft);
      });
    },

    setGatewayId(gatewayId) {
      setState((draft) => {
        draft.cloud = updateCloudConnection(draft.cloud, "gateway", { gatewayId });
      });
    },

    setGatewayModel(model) {
      setState((draft) => {
        draft.cloud = updateCloudConnection(draft.cloud, "gateway", {
          model,
          gatewayModel: model,
        });
      });
    },

    setChatGptState(nextState) {
      setState((draft) => {
        draft.cloud = updateCloudConnection(draft.cloud, "chatgpt", { state: nextState });
        resolveBlocked(draft);
      });
    },

    setCustomState(nextState) {
      setState((draft) => {
        const patch: Partial<ModelConnection> = { state: nextState };
        if (nextState === "stored") patch.keyStored = true;
        if (nextState === "settings" || nextState === "off") patch.keyStored = false;
        draft.cloud = updateCloudConnection(draft.cloud, "custom", patch);
        resolveBlocked(draft);
      });
    },

    disconnectConnection(id) {
      setState((draft) => {
        const patch: Partial<ModelConnection> =
          id === "custom"
            ? { state: "off", keyStored: false }
            : id === "opencode" || id === "openrouter"
              ? {
                  state: "off",
                  keyStored: false,
                  hasSecret: false,
                  apiStatus: "not_configured",
                }
              : { state: "off" };
        draft.cloud = updateCloudConnection(draft.cloud, id, patch);
        resolveBlocked(draft);
      });
    },

    setToast(text, isNote = false) {
      setState((draft) => {
        draft.toast = text;
        draft.toastIsNote = isNote;
      });
    },

    async clearLocalCache() {
      return;
    },
    setLocalCacheEnabled() {
      return;
    },
    dispatch(event) {
      if (event.type === "task.paused") actions.pauseRun(event.botId);
      else if (event.type === "task.resumed") actions.resumeRun(event.botId);
      else if (event.type === "task.stopped" || event.type === "task.completed") {
        actions.stopRun(event.botId);
      } else if (event.type === "memory.undone") actions.undoMemory(event.memoryId);
      else if (event.type === "memory.restored") actions.restoreMemory(event.memoryId);
      else if (event.type === "cloud.updated") {
        setState((draft) => {
          draft.cloud = { ...draft.cloud, [event.connection.id]: event.connection };
          resolveBlocked(draft);
        });
      } else if (event.type === "machine.status") {
        setState((draft) => {
          const machine = draft.machines.find((candidate) => candidate.id === event.machineId);
          if (!machine) return;
          machine.online = event.online;
          if (event.lastSeen !== undefined) machine.lastSeen = event.lastSeen;
        });
      } else if (event.type === "machine.note.added") {
        setState((draft) => {
          const machine = draft.machines.find((candidate) => candidate.id === event.machineId);
          if (machine) machine.notes.unshift(event.note);
        });
      } else if (event.type === "machine.access") {
        actions.saveMachineAccess(event.machineId, event.botAccess);
      } else if (event.type === "machine.paired") {
        setState((draft) => {
          if (!draft.machines.some((machine) => machine.id === event.machine.id)) {
            draft.machines.push(event.machine);
          }
        });
      }
    },

    refresh() {
      // The demo snapshot is already loaded.
    },

    createBot() {
      // Creating live bots is available in the live app.
    },

    deleteBot() {
      return Promise.resolve("Live bots are not connected in the demo.");
    },

    renameBot() {
      return false;
    },

    saveSoul(botId, input) {
      const soul = input.soul.trim();
      const personality = input.personality.trim();
      if (
        !soul ||
        [...soul].length > MAX_BOT_SOUL_CHARS ||
        [...personality].length > MAX_BOT_PERSONALITY_CHARS
      ) {
        return false;
      }
      let saved = false;
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        if (!bot) return;
        bot.personality = personality;
        bot.role = personality || "Assistant";
        putDemoSoul(bot, soul, { author: "owner" }, input.soulLocks);
        saved = true;
      });
      return saved;
    },

    createSession() {
      // Creating live chats is available in the live app.
    },

    renameSession() {
      return "Live chats are not connected in the demo.";
    },

    async archiveSession(_sessionId, _options) {
      actions.setToast("Archiving chats is available in the live app.");
      return false;
    },

    async restoreSession() {
      return false;
    },

    async deleteSession() {
      return false;
    },

    async loadArchivedSessions() {
      return null;
    },

    async loadArchiveRetention() {
      return "Archive retention is available in the live app.";
    },

    async saveArchiveRetention() {
      return "Archive retention is available in the live app.";
    },

    retryMessage(sessionId, messageId) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      const message = session?.messages.find((candidate) => candidate.id === messageId);
      if (!session || !message) return;
      actions.sendMessage(message.text, sessionId);
    },

    discardFailedMessage(sessionId, messageId) {
      const session = state.sessions.find((candidate) => candidate.id === sessionId);
      const index = session?.messages.findIndex(
        (candidate) => candidate.id === messageId && candidate.delivery === "failed",
      ) ?? -1;
      if (session && index >= 0) session.messages.splice(index, 1);
    },

    clickReply(sessionId, _messageId, _elementId, _message) {
      void sessionId;
    },

    submitForm() {
      return Promise.resolve({ ok: false as const, message: "Forms are sent in the live app." });
    },

    loadDevices() {
      return Promise.resolve(false);
    },

    loadPasskeys() {
      return Promise.resolve(false);
    },

    loadPasskeyStatus() {
      // Passkey availability is available in the live app.
    },

    addPasskey() {
      return Promise.resolve({
        status: "failed" as const,
        message: "Passkeys are available in the live app.",
      });
    },

    confirmPasskey() {
      return Promise.resolve({
        status: "failed" as const,
        message: "Passkeys are available in the live app.",
      });
    },

    checkPasskey() {
      return Promise.resolve("Passkeys are available in the live app.");
    },

    closePasskeyStep() {
      // The passkey step is available in the live app.
    },

    setApprovalWindow() {
      return Promise.resolve("Passkeys are available in the live app.");
    },

    setRequirePasskey(enabled: boolean) {
      setState((draft) => {
        draft.requirePasskey = enabled;
      });
      return Promise.resolve({ cancelled: false, failure: null });
    },

    undoPasskeyNotice() {
      return Promise.resolve("Passkeys are available in the live app.");
    },

    dismissPasskeyNotice() {
      return Promise.resolve();
    },

    removePasskey() {
      return Promise.resolve({ ok: false, conflict: false });
    },

    signInWithPasskey() {
      return Promise.resolve("Passkeys are available in the live app.");
    },

    createInvite() {
      // Device invites are available in the live app.
    },

    exportData() {
      return Promise.resolve("Exports are available in the live app.");
    },

    revokeDevice() {
      return Promise.resolve({ ok: false, conflict: false, signedOut: false });
    },

    logout() {
      return Promise.resolve({ ok: false, conflict: false });
    },

    loadPushConfig() {
      // Notifications are available in the live app.
    },

    enablePushNotifications() {
      return Promise.resolve("Notifications are available in the live app.");
    },

    disablePushNotifications() {
      return Promise.resolve("Notifications are available in the live app.");
    },

    sendTestPushNotification() {
      return Promise.resolve("Notifications are available in the live app.");
    },

    openApprovalTarget() {
      // Notification links are available in the live app.
    },

    loadMachines() {
      // Demo computers are already loaded.
    },

    renameMachine() {
      return null;
    },

    removeMachine() {
      return false;
    },

    updateMachine() {
      return Promise.resolve("Updates are available for paired computers only.");
    },

    resetMachineAgentUsage(machineId, agentId) {
      const now = Date.now();
      setState((draft) => {
        const machine = draft.machines.find((item) => item.id === machineId);
        if (!machine) return;
        const list = machine.agentUsage ?? [];
        const existing = list.find((entry) => entry.agentId === agentId);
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
          measuredAt: now,
        };
        machine.agentUsage = existing
          ? list.map((entry) => (entry.agentId === agentId ? updated : entry))
          : [...list, updated];
      });
      return Promise.resolve(null);
    },

    loadMemories() {
      // Demo memories are already loaded.
    },

    addMemory() {
      return null;
    },

    saveGatewayConnection() {
      return "";
    },

    saveChatGptConnection() {
      return "";
    },

    refreshChatGptConnection() {
      return "";
    },

    startChatGptDeviceLogin() {
      return Promise.resolve({
        status: "pending" as const,
        userCode: "ABCD-EFGH",
        verificationUri: "https://auth.openai.com/codex/device",
        expiresAt: Date.now() + 15 * 60 * 1000,
        intervalSeconds: 5,
      });
    },

    pollChatGptDeviceLogin() {
      return Promise.resolve({ status: "not_started" as const });
    },

    cancelChatGptDeviceLogin() {
      return Promise.resolve();
    },

    loadChatGptModels() {
      return Promise.reject(
        new Error("ChatGPT models load live when connected to a Tinybots Hub."),
      );
    },

    loadGatewayGateways() {
      return Promise.reject(
        new Error("AI Gateway names load live when connected to a Tinybots Hub."),
      );
    },

    loadGatewayModels() {
      return Promise.reject(
        new Error("AI Gateway models load live when connected to a Tinybots Hub."),
      );
    },

    saveChatGptModel(modelId) {
      setState((draft) => {
        const current = draft.cloud.chatgpt;
        draft.cloud = updateCloudConnection(draft.cloud, "chatgpt", {
          model: modelId,
          config: { ...current.config, modelId },
        });
        resolveBlocked(draft);
      });
      return Promise.resolve(null);
    },

    saveCustomConnection() {
      return "";
    },

    loadStepRules: () => Promise.resolve([]),
    removeStepRule: () => Promise.resolve([]),

    saveModelWindow(id, input) {
      const problem = modelWindowProblem(input);
      if (problem) return Promise.resolve(problem);
      setState((draft) => {
        const connection = draft.cloud[id];
        const { contextWindow: _context, maxTokens: _reply, ...config } = connection.config ?? {};
        draft.cloud = {
          ...draft.cloud,
          [id]: {
            ...connection,
            config: {
              ...config,
              ...(input.contextWindow === null ? {} : { contextWindow: input.contextWindow }),
              ...(input.maxTokens === null ? {} : { maxTokens: input.maxTokens }),
            },
          },
        };
      });
      return Promise.resolve(null);
    },

    saveProviderConnection(id, input) {
      const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
      const modelId = typeof input.modelId === "string" ? input.modelId.trim() : "";
      const connection = state.cloud[id];
      if (!connection) return { ok: false, message: "Unknown connection." };
      if (!modelId && !apiKey) return { ok: false, message: "Enter an API key or choose a model." };
      const hasStoredSecret = connection.hasSecret === true;
      if (!apiKey && !hasStoredSecret) {
        return {
          ok: false,
          message: `Save ${id === "openrouter" ? "an" : "a"} ${connection.name} API key before choosing a model.`,
        };
      }
      const nextModel = modelId || connection.config?.modelId || connection.model || "";
      const hasSecret = Boolean(apiKey) || hasStoredSecret;
      setState((draft) => {
        const current = draft.cloud[id];
        draft.cloud = {
          ...draft.cloud,
          [id]: {
            ...current,
            model: nextModel,
            config: { ...(current.config ?? {}), modelId: nextModel },
            state: hasSecret ? "stored" : "settings",
            keyStored: hasSecret,
            hasSecret,
            apiStatus: hasSecret ? "connected" : "key_missing",
          },
        };
      });
      if (apiKey) {
        return {
          ok: true,
          message: `Saved. ${connection.name} API key is stored encrypted and never shown again.`,
        };
      }
      return {
        ok: true,
        message: `Saved. ${connection.name} model updated to ${nextModel}.`,
      };
    },

    loadProviderModels(id) {
      const label = id === "opencode" ? "OpenCode Go" : "OpenRouter";
      return Promise.reject(
        new Error(`${label} models load live when connected to a Tinybots Hub.`),
      );
    },

    loadConnectors() {
      // Connectors are available in the live app.
    },

    createConnector() {
      return Promise.resolve({
        failure: "Connectors are available in the live app.",
        connector: null,
      });
    },

    updateConnector() {
      return Promise.resolve("Connectors are available in the live app.");
    },

    deleteConnector() {
      return Promise.resolve("Connectors are available in the live app.");
    },

    testConnector() {
      return Promise.resolve("Connectors are available in the live app.");
    },

    beginConnectorSignIn() {
      return Promise.resolve("Connectors are available in the live app.");
    },

    signOutConnector() {
      return Promise.resolve("Connectors are available in the live app.");
    },

    allowConnectorReadTools() {
      return Promise.resolve();
    },

    setConnectorBotEnabled() {
      return Promise.resolve();
    },

    setConnectorToolPolicy() {
      return Promise.resolve();
    },

    connectProvider() {
      return Promise.resolve({
        ok: false,
        failure: "Connector setup is available in the live app.",
        saved: false,
        needsConfirmation: false,
        existing: null,
        connectorId: null,
        name: null,
        host: null,
        toolCount: null,
        testError: null,
        enabledForBot: false,
      });
    },

    decideApproval(botId, approvalId, decision) {
      setState((draft) => {
        removeDemoInboxItem(draft, botId, approvalId);
        for (const session of draft.sessions) {
          const approval = session.approvals?.find((candidate) => candidate.id === approvalId);
          if (!approval) continue;
          approval.status = decision === "deny" ? "denied" : "approved";
          approval.decision = decision;
          approval.resolvedAt = now();
        }
      });
      return Promise.resolve(null);
    },

    fulfilSecretRequest() {
      return Promise.resolve({ ok: false as const, message: "Secrets are available in the live app." });
    },

    cancelSecretRequest() {
      return Promise.resolve("Secrets are available in the live app.");
    },

    loadSecrets() {
      // Secrets are available in the live app.
    },

    replaceSecret() {
      return Promise.resolve({ ok: false as const, message: "Secrets are available in the live app." });
    },

    deleteSecret() {
      return Promise.resolve("Secrets are available in the live app.");
    },

    loadRoutines() {
      // Routines are available in the live app.
    },

    createRoutine() {
      return Promise.resolve("Routines are available in the live app.");
    },

    updateRoutine() {
      return Promise.resolve("Routines are available in the live app.");
    },

    deleteRoutine() {
      return Promise.resolve(false);
    },

    pauseRoutine(id) {
      return Promise.resolve(switchDemoRoutine(id, false));
    },

    resumeRoutine(id) {
      return Promise.resolve(switchDemoRoutine(id, true));
    },

    runRoutine() {
      return Promise.resolve("Routines are available in the live app.");
    },

    openRoutineChat() {
      // Routine chats are available in the live app.
    },

    cancelTask(id) {
      setState((draft) => {
        const task = (draft.routines ?? []).find((candidate) => candidate.id === id);
        if (task) putRoutine(draft, { ...task, cancelledAt: now() });
      });
      return Promise.resolve(null);
    },

    restoreTask(id) {
      setState((draft) => {
        const task = (draft.cancelledTasks ?? []).find((candidate) => candidate.id === id);
        if (task) putRoutine(draft, { ...task, cancelledAt: null });
      });
      return Promise.resolve(null);
    },

    openDeck(botId) {
      setState((draft) => {
        if (!draft.bots.some((bot) => bot.id === botId)) return;
        activateBotTopSession(draft, botId);
        draft.deckOpen = true;
        draft.modalStack = [];
      });
    },

    closeDeck() {
      setState((draft) => {
        draft.deckOpen = false;
      });
    },

    setDeckDraft(botId, text) {
      setState((draft) => {
        draft.deckDrafts = { ...draft.deckDrafts, [botId]: text };
      });
    },

    startChat(botId, rawText) {
      const text = rawText.trim();
      if (!text || !state.bots.some((bot) => bot.id === botId)) return Promise.resolve(null);
      const sessionId = `chat-${nextId()}`;
      setState((draft) => {
        draft.sessions.push({
          id: sessionId,
          botId,
          title: text.slice(0, 60),
          messages: [],
          draft: "",
          blocked: false,
          archivedAt: null,
          lastOpenedAt: now(),
          memoryReceipts: [],
          taskReceipts: [],
        });
        draft.deckDrafts = { ...draft.deckDrafts, [botId]: "" };
      });
      actions.selectSession(sessionId);
      actions.sendMessage(text, sessionId);
      return Promise.resolve(null);
    },

    loadDeck() {
      return Promise.resolve();
    },

    loadOutputs() {
      return Promise.resolve();
    },

    loadWorks() {
      return Promise.resolve();
    },

    loadMoreDeck() {
      return Promise.resolve();
    },

    resolveTask(botId, itemId) {
      setState((draft) => removeDemoInboxItem(draft, botId, itemId));
      return Promise.resolve(null);
    },

    resolveUnknown(botId, itemId) {
      setState((draft) => removeDemoInboxItem(draft, botId, itemId));
      return Promise.resolve({ ok: true, repeatInChat: false });
    },

    inboxCallDetails(botId, itemId) {
      const item = state.decks?.[botId]?.inbox.find((candidate) => candidate.id === itemId);
      return Promise.resolve(
        item
          ? { ok: true, arguments: DEMO_CALL_ARGUMENTS }
          : { ok: false, message: "That item no longer exists." },
      );
    },

    undoSoulChange(botId, changeId) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        const change = deckFor(draft, botId).learned.find((item) => item.id === changeId);
        if (!bot || change?.type !== "soul" || change.soul !== bot.soul) return;
        putDemoSoul(bot, change.previousSoul, { author: "owner" });
        change.undoneAt = now();
        markSoulUndone(draft, changeId);
      });
      return Promise.resolve(null);
    },

    loadDreamStatus() {
      return Promise.resolve(null);
    },

    loadMemoryBatch(_botId, batchId) {
      return Promise.resolve(demoMemoryBatch(state, batchId) ?? "These details are gone.");
    },

    undoMemoryBatch(_botId, batchId) {
      const batch = demoMemoryBatch(state, batchId);
      if (!batch) return Promise.resolve("These details are gone.");
      setState((draft) => {
        for (const { memory, previous } of batch.changes) {
          for (const item of draft.memories) {
            if (item.id === memory?.id) item.deleted = true;
            if (item.id === previous?.id) item.deleted = false;
          }
        }
        markMemoryBatchUndone(draft, batchId);
      });
      return Promise.resolve(0);
    },

    loadSoulVersions(botId) {
      const bot = state.bots.find((candidate) => candidate.id === botId);
      return Promise.resolve(bot ? { versions: [...demoSoulHistory(bot)], nextBefore: null } : null);
    },

    restoreSoul(botId, version) {
      setState((draft) => {
        const bot = draft.bots.find((candidate) => candidate.id === botId);
        const old = bot && demoSoulHistory(bot).find((item) => item.version === version);
        if (bot && old) putDemoSoul(bot, old.soul, { author: "owner", restoredFrom: version }, old.locks);
      });
      return Promise.resolve(null);
    },

    openWorkThread(botId, workId, options) {
      actions.openScreen({
        name: "workThread",
        botId,
        workId,
        ...(options?.focusGuidance ? { focusGuidance: true } : {}),
      });
    },

    loadWorkDetail(botId, workId) {
      const deck = state.decks?.[botId];
      const work = deck?.works.find((candidate) => candidate.id === workId);
      if (!work) return Promise.resolve(null);
      return Promise.resolve({
        work,
        messages: deck?.workMessages[workId] ?? [],
        jobs: deck?.workJobs[workId] ?? [],
      });
    },

    sendWorkMessage(botId, workId, text, mode = "next_step") {
      const trimmed = text.trim();
      if (!trimmed) return Promise.resolve({ ok: false, error: "Message is required." });
      const existing = state.decks?.[botId]?.works.find((candidate) => candidate.id === workId);
      if (!existing) return Promise.resolve({ ok: false, error: "Work not found." });
      const createdAt = now();
      const message = {
        id: `wmsg_${createdAt}`,
        workId,
        author: "owner" as const,
        text: trimmed,
        ownerMessageId: null,
        mode,
        status: "waiting" as const,
        createdAt,
        deliveredAt: null,
      };
      const nextWork = {
        ...existing,
        state: existing.state === "needs_you" || existing.state === "done" || existing.state === "stopped" || existing.state === "failed"
          ? ("running" as const)
          : existing.state,
        needs: existing.state === "needs_you" ? null : existing.needs,
      };
      setState((draft) => {
        const deck = deckFor(draft, botId);
        putWorkV2(deck, nextWork);
        deck.workMessages[workId] = [...(deck.workMessages[workId] ?? []), message];
      });
      return Promise.resolve({
        ok: true,
        workId,
        messageId: message.id,
        status: mode === "now" ? "restarted" : "will_be_read_next",
        work: nextWork,
        message,
      });
    },

    controlWork(botId, workId, action) {
      const existing = state.decks?.[botId]?.works.find((candidate) => candidate.id === workId);
      if (!existing) return Promise.resolve({ ok: false, error: "Work not found." });
      const nextState =
        action === "pause"
          ? "paused"
          : action === "resume"
            ? "running"
            : "stopped";
      const nextWork = {
        ...existing,
        state: nextState as typeof existing.state,
        stalled: undefined,
        ...(nextState === "stopped" ? { finishedAt: now() } : {}),
      };
      setState((draft) => putWorkV2(deckFor(draft, botId), nextWork));
      return Promise.resolve({ ok: true, work: nextWork });
    },

    loadWorkSwitchOptions(botId, workId) {
      const work = state.decks?.[botId]?.works.find((candidate) => candidate.id === workId);
      if (!work) return Promise.resolve("Work not found.");
      const agents: ApiWorkSwitchOptions["agents"] = [
        { agent: "codex", blocked: null, resetAt: null },
        { agent: "claude", blocked: null, resetAt: null },
        { agent: "antigravity", blocked: "signed_out", resetAt: null },
        { agent: "opencode", blocked: "limit", resetAt: now() + 2 * 60 * 60_000 },
      ];
      return Promise.resolve({
        computer: "MacBook Pro",
        agents: agents.filter(({ agent }) => agent !== work.executor),
        problem: null,
      });
    },

    switchWorkAgent(botId, workId, agent) {
      const existing = state.decks?.[botId]?.works.find((candidate) => candidate.id === workId);
      if (!existing) return Promise.resolve({ ok: false, error: "Work not found." });
      const nextWork = {
        ...existing,
        state: "queued" as const,
        needs: null,
        finishedAt: null,
        executor: agent,
        executorLocked: true,
        switchedFrom: existing.executor,
      };
      setState((draft) => putWorkV2(deckFor(draft, botId), nextWork));
      return Promise.resolve({ ok: true, work: nextWork });
    },

    dismissWorkStall(botId, workId) {
      const existing = state.decks?.[botId]?.works.find((candidate) => candidate.id === workId);
      if (!existing) return Promise.resolve({ ok: false, error: "Work not found." });
      const nextWork = { ...existing, stalled: undefined };
      setState((draft) => putWorkV2(deckFor(draft, botId), nextWork));
      return Promise.resolve({ ok: true, work: nextWork });
    },

    deleteWork(botId, workId) {
      const existing = state.decks?.[botId]?.works.find((candidate) => candidate.id === workId);
      if (!existing) return Promise.resolve(false);
      setState((draft) => removeWorkV2(deckFor(draft, botId), workId));
      return Promise.resolve(true);
    },

    loadUsage() {
      // Usage is available in the live app.
    },

    saveUsageSettings() {
      return Promise.resolve("Usage is available in the live app.");
    },

    acknowledgeUsageNotices() {
      return Promise.resolve();
    },

    destroy() {
      for (const timer of timers.values()) scheduler.clearTimeout(timer);
      timers.clear();
      listeners.clear();
    },
  };

  return {
    ...actions,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
