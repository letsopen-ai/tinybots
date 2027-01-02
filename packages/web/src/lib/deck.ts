import {
  type ApiApproval,
  type ApiInboxApproval,
  type ApiInboxItem,
  type ApiInboxSecret,
  type ApiInboxTask,
  type ApiInboxUnknown,
  type ApiLearnedItem,
  type ApiLearnedPage,
  type ApiMemory,
  type ApiOutputItem,
  type ApiRoutine,
  type ApiMemoryBatchReceipt,
  type ApiMemoryUse,
  type ApiSoulReceipt,
  type ApiWorkItem,
  type ApiWorkJob,
  type ApiWorkMessage,
  type ApiWorkPage,
  type ApiWorkV2,
  type ApiWorkWaiting,
  isActiveWork,
  isTerminalWorkState,
} from "@tinybots/protocol";
import type { AppState, Bot, Session, TaskRun } from "./api";
import { sessionsAwaitingApproval } from "./approvals";
import { validTimestamp } from "./when";

/** A learned item. `forgotten` hides it here while Undo can still bring it back. */
export type DeckLearnedItem = ApiLearnedItem & { forgotten?: boolean };

export type DeckList = "work" | "inbox" | "learned";
/** Everything a Deck loads. Scheduled rows live in `AppState.routines`. */
export type DeckSection = DeckList | "scheduled" | "works" | "outputs";

/** What this device has loaded for one bot's Deck. */
export interface DeckData {
  work: ApiWorkItem[];
  /** First-class `bot_work` records for this bot (Work is always on). */
  works: ApiWorkV2[];
  /** Lazy-loaded Work thread guidance messages keyed by work id. */
  workMessages: Record<string, ApiWorkMessage[]>;
  /** Lazy-loaded Work local-agent jobs keyed by work id. */
  workJobs: Record<string, ApiWorkJob[]>;
  /** Recent artifacts and images created by this bot. */
  outputs: ApiOutputItem[];
  /** Bot event sequence the loaded work page includes; -1 until it is loaded. */
  workSeq: number;
  /** Newest `work.changed` applied per run, so an older page can not undo it. */
  workSeqByRun: Record<string, number>;
  inbox: ApiInboxItem[];
  learned: DeckLearnedItem[];
  loaded: Record<DeckSection, boolean>;
  /** The last read failed. What was loaded before is kept. */
  failed: Record<DeckSection, boolean>;
  cursor: Record<DeckList, string | null>;
}

export function emptyDeck(): DeckData {
  return {
    work: [],
    works: [],
    workMessages: {},
    workJobs: {},
    outputs: [],
    workSeq: -1,
    workSeqByRun: {},
    inbox: [],
    learned: [],
    loaded: { work: false, inbox: false, learned: false, scheduled: false, works: false, outputs: false },
    failed: { work: false, inbox: false, learned: false, scheduled: false, works: false, outputs: false },
    cursor: { work: null, inbox: null, learned: null },
  };
}

/** Sets a soul from the server, unless this device already has a newer one. */
export function putSoul(
  bot: Bot,
  soul: string,
  version: number | undefined,
  locks?: readonly string[],
): void {
  if (version !== undefined && (bot.soulVersion ?? 0) > version) return;
  bot.soul = soul;
  bot.soulVersion = version;
  if (locks) bot.soulLocks = [...locks];
}

/** Adds or updates one soul change in a chat. An undone change stays undone. */
export function putSoulReceipt(session: Session, receipt: ApiSoulReceipt): void {
  const receipts = (session.soulReceipts ??= []);
  const index = receipts.findIndex((item) => item.changeId === receipt.changeId);
  if (index === -1) receipts.push(receipt);
  else receipts[index] = { ...receipt, undone: receipt.undone || receipts[index]!.undone };
}

export function markSoulUndone(draft: AppState, changeId: string): void {
  for (const session of draft.sessions) {
    for (const receipt of session.soulReceipts ?? []) {
      if (receipt.changeId === changeId) receipt.undone = true;
    }
  }
}

/** Adds or updates one batch of memory changes in a chat. An undone one stays undone. */
export function putMemoryBatch(session: Session, receipt: ApiMemoryBatchReceipt): void {
  const batches = (session.memoryBatches ??= []);
  const index = batches.findIndex((item) => item.batchId === receipt.batchId);
  if (index === -1) batches.push(receipt);
  else batches[index] = { ...receipt, undone: receipt.undone || batches[index]!.undone };
}

/** Notes once that a run saw only some of the memories. */
export function putMemoryUse(session: Session, use: ApiMemoryUse): void {
  const uses = (session.memoryUses ??= []);
  if (!uses.some((item) => item.runId === use.runId)) {
    uses.push({ runId: use.runId, used: use.used, total: use.total });
  }
}

/** Marks a batch undone in every chat, and takes it off the Learned list. */
export function markMemoryBatchUndone(draft: AppState, batchId: string): void {
  for (const session of draft.sessions) {
    for (const receipt of session.memoryBatches ?? []) {
      if (receipt.batchId === batchId) receipt.undone = true;
    }
  }
  for (const deck of Object.values(draft.decks ?? {})) {
    deck.learned = deck.learned.filter((item) => item.type !== "batch" || item.id !== batchId);
  }
}

export function deckFor(draft: AppState, botId: string): DeckData {
  const decks = (draft.decks ??= {});
  return (decks[botId] ??= emptyDeck());
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

/** The server's time, so a device clock that is off does not skew timers. */
export function serverNow(state: Pick<AppState, "clockOffsetMs">, now = Date.now()): number {
  return now + (state.clockOffsetMs ?? 0);
}

type RunClock = Pick<TaskRun, "startedAt" | "activeMs" | "clockStartedAt">;

/** Active time of a run. Without a recorded clock it counts from the start. */
export function runElapsedMs(run: RunClock, at: number): number {
  if (run.activeMs == null) return Math.max(0, at - run.startedAt);
  if (run.clockStartedAt == null) return run.activeMs;
  return run.activeMs + Math.max(0, at - run.clockStartedAt);
}

export function pauseClock(run: RunClock, at: number): Pick<TaskRun, "activeMs" | "clockStartedAt"> {
  return { activeMs: runElapsedMs(run, at), clockStartedAt: null };
}

export function resumeClock(run: RunClock, at: number): Pick<TaskRun, "activeMs" | "clockStartedAt"> {
  return { activeMs: runElapsedMs(run, at), clockStartedAt: run.clockStartedAt ?? at };
}

/** Who the UI names when another run holds a computer's screen. */
export function screenWaitHolder(waiting: Extract<ApiWorkWaiting, { kind: "screen" }>): string {
  return waiting.sameBot ? waiting.holderSessionTitle : waiting.holderBotName;
}

/** The current step in a few words, or null when there is nothing to say. */
export function workActionText(
  work: Pick<TaskRun, "action" | "waitingOn"> & { computer?: { name: string } | null },
): string | null {
  if (work.waitingOn?.kind === "screen") {
    return `Waiting for the screen. ${screenWaitHolder(work.waitingOn)} is using it.`;
  }
  if (work.waitingOn?.kind === "computer") return `Waiting for ${work.waitingOn.name}`;
  if (work.waitingOn?.kind === "approval") return "Waiting for you";
  if (!work.action) return null;
  return work.computer ? `${work.action} · ${work.computer.name}` : work.action;
}

// ---------------------------------------------------------------------------
// Updates, shared by the live store and the demo
// ---------------------------------------------------------------------------

function newestFirst(a: { at: number; id: string }, b: { at: number; id: string }): number {
  return b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

export function putWork(deck: DeckData, item: ApiWorkItem): void {
  const index = deck.work.findIndex((candidate) => candidate.runId === item.runId);
  if (index === -1) deck.work.push(item);
  else deck.work[index] = item;
}

export function putWorkV2(deck: DeckData, work: ApiWorkV2): void {
  const index = deck.works.findIndex((candidate) => candidate.id === work.id);
  if (index === -1) deck.works.push(work);
  else deck.works[index] = work;
}

export function removeWorkV2(deck: DeckData, workId: string): void {
  deck.works = deck.works.filter((candidate) => candidate.id !== workId);
  delete deck.workMessages[workId];
  delete deck.workJobs[workId];
}

/**
 * The server's list wins, except for what changed here after it was asked for.
 * `isNewer` takes a Work id or a thread session id: a newer Work that is still
 * here keeps its row, and one that is gone is not put back.
 */
export function applyWorksList(
  deck: DeckData,
  works: readonly ApiWorkV2[],
  isNewer: (id: string) => boolean = () => false,
): void {
  deck.works = [
    ...deck.works.filter((work) => isNewer(work.id)),
    ...works.filter((work) => !isNewer(work.id) && !isNewer(work.threadSessionId)),
  ];
  deck.loaded.works = true;
  deck.failed.works = false;
}

export function applyOutputsList(deck: DeckData, items: readonly ApiOutputItem[]): void {
  deck.outputs = items.slice();
  deck.loaded.outputs = true;
  deck.failed.outputs = false;
}

/** A page read before some events arrived must not put older rows back. */
export function applyWorkPage(deck: DeckData, page: ApiWorkPage, more: boolean): void {
  const isNewer = (runId: string): boolean => (deck.workSeqByRun[runId] ?? 0) > page.seq;
  const rows = [...page.active, ...page.finished];
  const kept = more ? deck.work : deck.work.filter((item) => isNewer(item.runId));
  const known = new Set(kept.map((item) => item.runId));
  deck.work = [...kept, ...rows.filter((item) => !known.has(item.runId))];
  deck.cursor.work = page.nextCursor;
  if (more) return;
  deck.loaded.work = true;
  deck.workSeq = Math.max(deck.workSeq, page.seq);
  deck.workSeqByRun = Object.fromEntries(
    Object.entries(deck.workSeqByRun).filter(([, seq]) => seq > page.seq),
  );
}

export function putLearned(deck: DeckData, item: DeckLearnedItem): void {
  const index = deck.learned.findIndex(
    (candidate) => candidate.type === item.type && candidate.id === item.id,
  );
  if (index === -1) deck.learned.push(item);
  else deck.learned[index] = item;
}

export function applyLearnedPage(deck: DeckData, page: ApiLearnedPage, more: boolean): void {
  const kept = more ? deck.learned : [];
  const known = new Set(kept.map((item) => `${item.type}:${item.id}`));
  deck.learned = [...kept, ...page.items.filter((item) => !known.has(`${item.type}:${item.id}`))];
  deck.cursor.learned = page.nextCursor;
  if (!more) deck.loaded.learned = true;
}

/** Hides a forgotten memory on every Deck, or shows it again. */
export function markForgotten(draft: AppState, memoryId: string, forgotten: boolean): void {
  for (const deck of Object.values(draft.decks ?? {})) {
    for (const item of deck.learned) {
      if (item.type === "memory" && item.id === memoryId) item.forgotten = forgotten;
    }
  }
}

/** Adds a memory a bot saved by itself to that bot's list, if it is loaded. */
export function putLearnedMemory(draft: AppState, memory: ApiMemory): void {
  if (memory.author !== "bot" || !memory.authorBotId) return;
  const deck = draft.decks?.[memory.authorBotId];
  if (!deck) return;
  const sessionId = memory.sourceSessionId;
  putLearned(deck, {
    type: "memory",
    id: memory.id,
    botId: memory.authorBotId,
    scope: memory.scope,
    text: memory.text,
    at: memory.createdAt,
    sessionId,
    sessionTitle: draft.sessions.find((session) => session.id === sessionId)?.title ?? null,
  });
}

/** Stores a routine or one-time task; a cancelled task leaves the list but stays undoable. */
export function putRoutine(draft: AppState, routine: ApiRoutine): void {
  const others = (list: ApiRoutine[] | undefined): ApiRoutine[] =>
    (list ?? []).filter((candidate) => candidate.id !== routine.id);
  if (routine.cancelledAt != null) {
    draft.routines = others(draft.routines);
    draft.cancelledTasks = [...others(draft.cancelledTasks), routine];
    return;
  }
  draft.cancelledTasks = others(draft.cancelledTasks);
  const list = draft.routines ?? [];
  const index = list.findIndex((candidate) => candidate.id === routine.id);
  if (index === -1) list.push(routine);
  else list[index] = routine;
  draft.routines = list;
}

export function setDeckRead(draft: AppState, botId: string, section: DeckSection, ok: boolean): void {
  const deck = deckFor(draft, botId);
  deck.failed[section] = !ok;
  if (ok) deck.loaded[section] = true;
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export interface DeckReadState {
  loaded: boolean;
  failed: boolean;
}

export function selectDeckRead(state: AppState, botId: string, section: DeckSection): DeckReadState {
  const deck = state.decks?.[botId];
  return { loaded: deck?.loaded[section] ?? false, failed: deck?.failed[section] ?? false };
}

function sessionTitle(state: AppState, sessionId: string | null, fallback: string | null) {
  // Renames reach the chat list first.
  return state.sessions.find((session) => session.id === sessionId)?.title ?? fallback;
}

export interface WorkView {
  /** Newest start first. */
  active: ApiWorkItem[];
  /** Newest finish first. */
  finished: ApiWorkItem[];
  loaded: boolean;
  hasMore: boolean;
}

export function selectWork(state: AppState, botId: string): WorkView {
  const deck = state.decks?.[botId];
  const rows = (deck?.work ?? []).map((item) => ({
    ...item,
    sessionTitle: sessionTitle(state, item.sessionId, item.sessionTitle) ?? "",
  }));
  return {
    active: rows
      .filter(isActiveWork)
      .sort((a, b) => newestFirst({ at: a.startedAt, id: a.runId }, { at: b.startedAt, id: b.runId })),
    finished: rows
      .filter((item) => !isActiveWork(item))
      .sort((a, b) =>
        newestFirst({ at: a.finishedAt ?? 0, id: a.runId }, { at: b.finishedAt ?? 0, id: b.runId }),
      ),
    loaded: deck?.loaded.work ?? false,
    hasMore: deck?.cursor.work != null,
  };
}

export interface WorksV2View {
  active: ApiWorkV2[];
  finished: ApiWorkV2[];
  all: ApiWorkV2[];
  loaded: boolean;
}

const ACTIVE_WORK_STATE_ORDER: Record<ApiWorkV2["state"], number> = {
  running: 0,
  needs_you: 1,
  paused: 2,
  queued: 3,
  done: 4,
  failed: 5,
  stopped: 6,
};

export function selectWorksV2(state: AppState, botId: string): WorksV2View {
  const deck = state.decks?.[botId];
  const all = (deck?.works ?? []).slice();
  const active = all
    .filter((item) => !isTerminalWorkState(item.state))
    .sort(
      (a, b) =>
        ACTIVE_WORK_STATE_ORDER[a.state] - ACTIVE_WORK_STATE_ORDER[b.state] ||
        newestFirst(
          { at: validTimestamp(a.startedAt) ?? validTimestamp(a.createdAt) ?? 0, id: a.id },
          { at: validTimestamp(b.startedAt) ?? validTimestamp(b.createdAt) ?? 0, id: b.id },
        ),
    );
  const finished = all
    .filter((item) => isTerminalWorkState(item.state))
    .sort((a, b) =>
      newestFirst(
        { at: validTimestamp(a.finishedAt) ?? validTimestamp(a.createdAt) ?? 0, id: a.id },
        { at: validTimestamp(b.finishedAt) ?? validTimestamp(b.createdAt) ?? 0, id: b.id },
      ),
    );
  return {
    active,
    finished,
    all: [...active, ...finished],
    loaded: deck?.loaded.works ?? false,
  };
}

export function selectOutputs(state: AppState, botId: string): { items: ApiOutputItem[]; loaded: boolean } {
  const deck = state.decks?.[botId];
  const items = (deck?.outputs ?? []).map((item) => ({
    ...item,
    sessionTitle: sessionTitle(state, item.sessionId, item.sessionTitle) ?? item.sessionTitle,
  }));
  return { items, loaded: deck?.loaded.outputs ?? false };
}

/** An inbox row. Approvals bring their card once this device knows it; secrets carry theirs directly. */
export type InboxRow =
  | ApiInboxUnknown
  | ApiInboxSecret
  | ApiInboxTask
  | (ApiInboxApproval & { approval: ApiApproval | null });

export interface InboxView {
  items: InboxRow[];
  loaded: boolean;
  hasMore: boolean;
}

export function selectInbox(state: AppState, botId: string, now = Date.now()): InboxView {
  const deck = state.decks?.[botId];
  const at = serverNow(state, now);
  const items: InboxRow[] = [];
  for (const item of deck?.inbox ?? []) {
    if (item.type === "task") {
      items.push(item);
      continue;
    }
    const session = state.sessions.find((candidate) => candidate.id === item.sessionId);
    const row = { ...item, sessionTitle: session?.title ?? item.sessionTitle };
    if (row.type === "unknown") {
      if (row.status === "pending" || row.status === "already_ran") items.push(row);
      continue;
    }
    if (row.type === "secret") {
      const liveRequest =
        session?.secretRequests?.find((candidate) => candidate.id === row.id) ?? row.request;
      if (liveRequest.status !== "pending" || liveRequest.expiresAt <= at) continue;
      items.push({ ...row, request: liveRequest });
      continue;
    }
    const approval = session?.approvals?.find((candidate) => candidate.id === row.id) ?? null;
    // Answered here, or run out, before the server's next word about it.
    if (row.expiresAt <= at || (approval && approval.status !== "pending")) continue;
    items.push({ ...row, approval });
  }
  items.sort((a, b) =>
    newestFirst({ at: a.createdAt, id: a.id }, { at: b.createdAt, id: b.id }),
  );
  return { items, loaded: deck?.loaded.inbox ?? false, hasMore: deck?.cursor.inbox != null };
}

/** Pending inbox items of one bot. Known for every bot, also with its Deck closed. */
export function selectInboxCount(state: AppState, botId: string, now = Date.now()): number {
  const at = serverNow(state, now);
  if (state.inboxCounts?.[botId] !== undefined) return state.inboxCounts[botId]!;
  // An older Worker sends no counts, so fall back to pending approvals + secret requests on sessions.
  const approvalsCount = sessionsAwaitingApproval(state.sessions, botId, at).size;
  const secretsCount = state.sessions
    .filter((session) => session.botId === botId)
    .flatMap((session) => session.secretRequests ?? [])
    .filter((req) => req.status === "pending" && req.expiresAt > at).length;
  return approvalsCount + secretsCount;
}

export interface LearnedView {
  /** Newest first. */
  items: ApiLearnedItem[];
  loaded: boolean;
  hasMore: boolean;
}

export function selectLearned(state: AppState, botId: string): LearnedView {
  const deck = state.decks?.[botId];
  const soul = state.bots.find((bot) => bot.id === botId)?.soul;
  const items: ApiLearnedItem[] = (deck?.learned ?? [])
    .filter((item) => !item.forgotten && !(item.type === "soul" && item.undoneAt !== null))
    .map(({ forgotten: _forgotten, ...item }) => ({
      ...(item as ApiLearnedItem),
      sessionTitle: sessionTitle(state, item.sessionId, item.sessionTitle),
    }))
    .sort(newestFirst);
  const latestSoul = items.find((item) => item.type === "soul");
  return {
    // Only the newest change can be undone, and only while the soul is still that text.
    items: items.map((item) =>
      item.type === "soul" ? { ...item, canUndo: item === latestSoul && item.soul === soul } : item,
    ),
    loaded: deck?.loaded.learned ?? false,
    hasMore: deck?.cursor.learned != null,
  };
}

export interface ScheduledRow {
  id: string;
  /** A "task" runs once and has no label or switch; a "routine" has both. */
  kind: "task" | "routine";
  title: string;
  on: boolean;
  /** When it runs next, or when a missed task should have run. */
  at: number | null;
  /** Why a one-time task never ran. */
  missedReason: string | null;
  routine: ApiRoutine;
}

/** One-time tasks and routines together: soonest first, switched-off ones last. */
export function selectScheduled(state: AppState, botId: string): ScheduledRow[] {
  const rows: ScheduledRow[] = [];
  for (const routine of state.routines ?? []) {
    if (routine.botId !== botId || routine.cancelledAt != null) continue;
    const once = routine.schedule?.kind === "once" ? routine.schedule : null;
    const missed = once !== null && routine.missedAt != null;
    // A one-time task that started is done here; its result is in Work.
    if (once && !missed && routine.enabled && routine.nextRunAt === null) continue;
    rows.push({
      id: routine.id,
      kind: once ? "task" : "routine",
      title: routine.name,
      on: routine.enabled,
      at: routine.nextRunAt ?? once?.at ?? null,
      missedReason: missed ? (routine.lastReason ?? "It did not run.") : null,
      routine,
    });
  }
  return rows.sort(
    (a, b) =>
      Number(b.on) - Number(a.on) ||
      (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER) ||
      a.title.localeCompare(b.title),
  );
}
