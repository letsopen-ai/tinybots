import type {
  ApiApproval,
  ApiEvent,
  ApiInboxPage,
  ApiMemoryBatch,
  ApiSendToWorkResult,
  ApiTaskDecision,
  ApiUnknownDecision,
  ApiWorkControlAction,
  ApiWorkControlResult,
  ApiWorkSwitchOptions,
  WorkLocalAgent,
  ApiWorkDetailResponse,
  ApiWorkItem,
  WorkMessageMode,
} from "@tinybots/protocol";
import { DECK_PAGE_DEFAULT, DECK_PAGE_MAX } from "@tinybots/protocol";
import type { AppState, TaskRun } from "./api";
import {
  type DeckList,
  applyLearnedPage,
  applyOutputsList,
  applyWorkPage,
  applyWorksList,
  deckFor,
  markForgotten,
  putLearned,
  putLearnedMemory,
  markSoulUndone,
  putSoul,
  putSoulReceipt,
  putMemoryBatch,
  markMemoryBatchUndone,
  putWork,
  putWorkV2,
  removeWorkV2,
  setDeckRead,
} from "./deck";
import { LiveApiError, type LiveTransport } from "./live";

const LISTS: readonly DeckList[] = ["work", "inbox", "learned"];
const RETRY_ANSWER_MS = [500, 1500];
/** Waits before each extra Works read while an answered approval still shows as waiting. */
const RESUME_READS_MS = [250, 750];

/** `repeatInChat`: nothing was tried again, because the exact call is gone. */
export type UnknownAnswer = { ok: true; repeatInChat: boolean } | { ok: false; message: string };

export type InboxCallDetails =
  | { ok: true; arguments: Record<string, unknown> }
  | { ok: false; message: string };

export interface LiveDeckDeps {
  transport: LiveTransport;
  getState(): AppState;
  setState(updater: (draft: AppState) => void): void;
  now(): number;
  /** True when the error signed the owner out, so nothing else should be said. */
  handleAuthError(error: unknown): boolean;
  isDestroyed(): boolean;
  /** Reads the memories again, if this bot's are on screen. */
  reloadMemories(botId: string): void;
  /** Adds approvals this device has not heard of. Known ones stay as they are. */
  addApprovals(draft: AppState, approvals: readonly ApiApproval[]): void;
}

/** Loads the Deck lists of the live store and keeps them current from events. */
export function createLiveDeck(deps: LiveDeckDeps) {
  const { transport, getState, setState } = deps;
  /** Reads in flight. `again` means something changed since that read began. */
  const reads = new Map<string, { again: boolean }>();
  /** The same for the Works of each bot. `done` settles after the last read. */
  const worksReads = new Map<string, { again: boolean; done: Promise<void> }>();
  /** Runs, as `botId:runId`, whose Work is being read again until it leaves the approval. */
  const resuming = new Set<string>();
  /**
   * How new each Work is here, by Work id, or by thread session id once that is
   * removed. Events and the owner's own changes count from when they arrive, and
   * reads from when they were asked for, so a slow read can not undo a change.
   */
  const workStamps = new Map<string, number>();
  let workClock = 0;

  const isWorkNewer = (id: string, askedAt: number): boolean => (workStamps.get(id) ?? 0) > askedAt;

  /** Call it when a Work changes or goes away here for any reason but a read. */
  function touchWork(id: string): void {
    workStamps.set(id, ++workClock);
  }

  function setCount(draft: AppState, botId: string, pending: number): void {
    draft.inboxCounts = { ...draft.inboxCounts, [botId]: pending };
  }

  /** An approval's details come by another way, and can be missing when an event was missed. */
  async function missingApprovals(botId: string, page: ApiInboxPage): Promise<ApiApproval[]> {
    const known = new Set(
      getState().sessions.flatMap((session) => session.approvals ?? []).map(({ id }) => id),
    );
    const missing = new Set(
      page.items.filter((item) => item.type === "approval" && !known.has(item.id)).map(({ id }) => id),
    );
    if (missing.size === 0) return [];
    try {
      const { approvals } = await transport.listApprovals(botId, "pending");
      return approvals.filter((approval) => missing.has(approval.id));
    } catch {
      // The Inbox still lists the item, and says that its details are missing.
      return [];
    }
  }

  function applyInbox(
    botId: string,
    page: ApiInboxPage,
    approvals: readonly ApiApproval[],
    more: boolean,
  ): void {
    setState((draft) => {
      deps.addApprovals(draft, approvals);
      const deck = deckFor(draft, botId);
      const kept = more ? deck.inbox : [];
      const known = new Set(kept.map((item) => item.id));
      deck.inbox = [...kept, ...page.items.filter((item) => !known.has(item.id))];
      deck.cursor.inbox = page.nextCursor;
      deck.loaded.inbox = true;
      setCount(draft, botId, page.pending);
    });
  }

  async function read(botId: string, list: DeckList, more: boolean): Promise<void> {
    const deck = getState().decks?.[botId];
    const cursor = more ? deck?.cursor[list] : null;
    if (more && !cursor) return;
    // A reload keeps as much of the inbox on screen as one page can hold.
    const limit =
      list === "inbox" && !more
        ? Math.min(DECK_PAGE_MAX, Math.max(DECK_PAGE_DEFAULT, deck?.inbox.length ?? 0))
        : DECK_PAGE_DEFAULT;
    const query = { limit, ...(cursor ? { cursor } : {}) };
    const gone = (): boolean =>
      deps.isDestroyed() || !getState().bots.some((bot) => bot.id === botId);
    if (list === "work") {
      const page = await transport.getWork(botId, query);
      if (!gone()) setState((draft) => applyWorkPage(deckFor(draft, botId), page, more));
    } else if (list === "inbox") {
      const page = await transport.getInbox(botId, query);
      const approvals = await missingApprovals(botId, page);
      if (!gone()) applyInbox(botId, page, approvals, more);
    } else {
      const page = await transport.getLearned(botId, query);
      if (!gone()) setState((draft) => applyLearnedPage(deckFor(draft, botId), page, more));
    }
  }

  /** One read per list at a time; a change during a read makes it run once more. */
  async function load(botId: string, list: DeckList, more = false): Promise<void> {
    const key = `${list}:${botId}`;
    const running = reads.get(key);
    if (running) {
      if (!more) running.again = true;
      return;
    }
    const current = { again: false };
    reads.set(key, current);
    try {
      await read(botId, list, more);
      if (getState().decks?.[botId]?.failed[list]) {
        setState((draft) => setDeckRead(draft, botId, list, true));
      }
    } catch (error) {
      // The list keeps what it has; `loaded` stays false when it never loaded.
      if (deps.handleAuthError(error)) current.again = false;
      else if (!deps.isDestroyed() && getState().bots.some((bot) => bot.id === botId)) {
        setState((draft) => setDeckRead(draft, botId, list, false));
      }
    } finally {
      reads.delete(key);
    }
    if (current.again && !deps.isDestroyed()) await load(botId, list);
  }

  /**
   * One read at a time. A call during a read makes it run once more, and waits for that,
   * unless `joinInFlight` is set: then it only waits for the read already running.
   */
  function loadWorks(botId: string, joinInFlight = false): Promise<void> {
    const running = worksReads.get(botId);
    if (running) {
      if (!joinInFlight) running.again = true;
      return running.done;
    }
    const current = { again: false, done: Promise.resolve() };
    worksReads.set(botId, current);
    // Signing out removes the bots, so a read that waited its turn is dropped then.
    const wanted = (): boolean =>
      current.again && !deps.isDestroyed() && getState().bots.some((bot) => bot.id === botId);
    current.done = (async () => {
      try {
        do {
          current.again = false;
          await readWorks(botId);
        } while (wanted());
      } finally {
        worksReads.delete(botId);
      }
    })();
    return current.done;
  }

  async function readWorks(botId: string): Promise<void> {
    if (!transport.listWorks) {
      setState((draft) => applyWorksList(deckFor(draft, botId), []));
      return;
    }
    const gone = (): boolean =>
      deps.isDestroyed() || !getState().bots.some((bot) => bot.id === botId);
    const askedAt = ++workClock;
    try {
      const { works } = await transport.listWorks(botId);
      if (gone()) return;
      setState((draft) =>
        applyWorksList(deckFor(draft, botId), works, (id) => isWorkNewer(id, askedAt)),
      );
      for (const { id } of works) if (!isWorkNewer(id, askedAt)) workStamps.set(id, askedAt);
    } catch (error) {
      if (deps.handleAuthError(error)) return;
      if (error instanceof LiveApiError && error.status === 404) {
        if (!gone()) setState((draft) => applyWorksList(deckFor(draft, botId), []));
        return;
      }
      if (!gone()) setState((draft) => setDeckRead(draft, botId, "works", false));
    }
  }

  async function loadOutputs(botId: string): Promise<void> {
    if (!transport.getOutputs) {
      setState((draft) => applyOutputsList(deckFor(draft, botId), []));
      return;
    }
    const gone = (): boolean =>
      deps.isDestroyed() || !getState().bots.some((bot) => bot.id === botId);
    try {
      const { items } = await transport.getOutputs(botId);
      if (!gone()) setState((draft) => applyOutputsList(deckFor(draft, botId), items));
    } catch (error) {
      if (deps.handleAuthError(error)) return;
      if (error instanceof LiveApiError && error.status === 404) {
        if (!gone()) setState((draft) => applyOutputsList(deckFor(draft, botId), []));
        return;
      }
      if (!gone()) setState((draft) => setDeckRead(draft, botId, "outputs", false));
    }
  }

  function reload(lists: readonly DeckList[]): void {
    for (const [botId, deck] of Object.entries(getState().decks ?? {})) {
      for (const list of lists) if (deck.loaded[list] || deck.failed[list]) void load(botId, list);
      if (lists.includes("work") && (deck.loaded.works || deck.failed.works)) void loadWorks(botId);
      if (lists.includes("work") && (deck.loaded.outputs || deck.failed.outputs)) void loadOutputs(botId);
    }
  }

  /**
   * Reads one bot's Work again after the owner answered something in the Inbox.
   * The event that normally says so can be missed, and is not sent when it was
   * answered elsewhere. `runId` is the run an answered approval belongs to.
   */
  function refreshWork(botId: string, runId?: string): void {
    const deck = getState().decks?.[botId];
    if (deck?.loaded.works || deck?.failed.works || worksReads.has(botId)) {
      const read = loadWorks(botId);
      if (runId) void read.then(() => readUntilResumed(botId, runId));
    }
    if (deck?.loaded.work || deck?.failed.work || reads.has(`work:${botId}`)) void load(botId, "work");
  }

  /**
   * A step approval is cleared only when the waiting tool resumes, a moment after
   * the answer was saved, so the first read can still show the Work as waiting.
   * It can also wait for another approval, so this gives up after a few reads.
   */
  async function readUntilResumed(botId: string, runId: string): Promise<void> {
    const key = `${botId}:${runId}`;
    if (resuming.has(key)) return;
    const waits = (): boolean =>
      !deps.isDestroyed() &&
      getState().decks?.[botId]?.works.some(
        (work) =>
          work.currentRunId === runId && work.state === "needs_you" && work.needs === "approval",
      ) === true;
    resuming.add(key);
    try {
      for (const wait of RESUME_READS_MS) {
        if (!waits()) return;
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (!waits()) return;
        await loadWorks(botId);
      }
    } finally {
      resuming.delete(key);
    }
  }

  /** The event names no memories, so what is on screen is read again. */
  function memoriesChanged(botId: string): void {
    if (getState().decks?.[botId]?.loaded.learned || reads.has(`learned:${botId}`)) {
      void load(botId, "learned");
    }
    deps.reloadMemories(botId);
  }

  /** The chat's own progress line shows the same clock and step as the Deck. */
  function applyToRun(draft: AppState, item: ApiWorkItem): void {
    const session = draft.sessions.find((candidate) => candidate.id === item.sessionId);
    if (session?.run?.id !== item.runId) return;
    const next: TaskRun = {
      ...session.run,
      activeMs: item.activeMs,
      clockStartedAt: item.clockStartedAt,
      action: item.action,
      waitingOn: item.waitingOn,
      computer: item.computer,
    };
    session.run = next;
    const bot = draft.bots.find((candidate) => candidate.id === item.botId);
    if (bot?.run?.id === item.runId) bot.run = next;
  }

  return {
    load(botId: string): Promise<void> {
      return Promise.all([
        ...LISTS.map((list) => load(botId, list)),
        loadWorks(botId),
        loadOutputs(botId),
      ]).then(() => undefined);
    },

    loadWorks,

    refreshWork,

    loadOutputs,

    loadMore(botId: string, list: DeckList): Promise<void> {
      return load(botId, list, true);
    },

    /** After a full refresh, which moves the event cursor past what was loaded. */
    reloadAll(): void {
      reload(LISTS);
    },

    /** Each (re)connection starts with this; bot events are replayed after it. */
    onAppState(at: number, counts: Record<string, number> | undefined): void {
      setState((draft) => {
        draft.clockOffsetMs = at - deps.now();
        draft.inboxCounts = counts;
        const known = new Set(draft.bots.map((bot) => bot.id));
        for (const botId of Object.keys(draft.decks ?? {})) {
          if (!known.has(botId)) delete draft.decks![botId];
        }
      });
      // `inbox.changed` is not replayed, so one may have been missed.
      reload(["inbox"]);
    },

    onInboxChanged(botId: string, pending: number): void {
      setState((draft) => setCount(draft, botId, pending));
      if (getState().decks?.[botId]?.loaded.inbox || reads.has(`inbox:${botId}`)) {
        void load(botId, "inbox");
      }
    },

    /** Runs once per new event, before the chat's own bookkeeping. */
    onEvent(botId: string, event: ApiEvent): void {
      if (event.type === "work.changed") {
        if (event.work) touchWork(event.work.id);
        setState((draft) => {
          applyToRun(draft, event.item);
          const deck = deckFor(draft, botId);
          if (event.work) {
            putWorkV2(deck, event.work);
            deck.loaded.works = true;
          }
          if (event.seq <= deck.workSeq) return;
          deck.workSeqByRun[event.runId] = event.seq;
          putWork(deck, event.item);
        });
      } else if (event.type === "approval.resolved") {
        // Answered on another device: a Work still shown as waiting may have missed its own event.
        const waits = getState().decks?.[botId]?.works.some(
          (work) => work.needs === "approval" || work.stalled?.reason === "approval",
        );
        if (waits) refreshWork(botId, event.runId);
      } else if (event.type === "work.removed") {
        touchWork(event.sessionId);
        setState((draft) => {
          const deck = draft.decks?.[botId];
          if (!deck) return;
          deck.work = deck.work.filter((item) => item.sessionId !== event.sessionId);
          deck.works = deck.works.filter((item) => item.threadSessionId !== event.sessionId);
        });
        const reading = reads.get(`work:${botId}`);
        if (reading) reading.again = true;
      } else if (event.type === "secret.requested" || event.type === "secret.resolved") {
        if (getState().decks?.[botId]?.loaded.inbox || reads.has(`inbox:${botId}`)) {
          void load(botId, "inbox");
        }
      } else if (event.type === "memory.tidied") {
        setState((draft) => {
          if (event.action === "undone") return markMemoryBatchUndone(draft, event.batchId);
          for (const session of draft.sessions) {
            if (!event.sessionIds.includes(session.id)) continue;
            putMemoryBatch(session, {
              batchId: event.batchId,
              text: event.text,
              undone: false,
              at: event.at,
            });
          }
        });
        memoriesChanged(botId);
      } else if (event.type === "memory.changed" || event.type === "soul.changed") {
        setState((draft) => {
          if (event.type === "soul.changed") {
            const bot = draft.bots.find((candidate) => candidate.id === botId);
            // After a reconnect an event from before the owner's last edit is replayed.
            if (bot) putSoul(bot, event.soul, event.soulVersion);
            if (event.action === "undone") markSoulUndone(draft, event.change.id);
            else {
              const chats = [event.sessionId, ...(event.change.evidence ?? []).map((item) => item.sessionId)];
              for (const session of draft.sessions) {
                if (!chats.includes(session.id)) continue;
                putSoulReceipt(session, {
                  changeId: event.change.id,
                  ...(event.messageId ? { messageId: event.messageId } : {}),
                  text: event.change.text,
                  soulVersion: event.soulVersion,
                  undone: false,
                  ...(event.change.policy ? { policy: true as const } : {}),
                  at: event.at,
                });
              }
            }
            const deck = draft.decks?.[botId];
            if (deck) putLearned(deck, event.change);
            return;
          }
          if (event.replaced) markForgotten(draft, event.replaced.id, true);
          if (event.action === "forgotten") markForgotten(draft, event.memory.id, true);
          else putLearnedMemory(draft, event.memory);
        });
        const reading = reads.get(`learned:${botId}`);
        if (reading) reading.again = true;
      }
    },

    /** Read on request and never stored: it holds what the bot was about to send. */
    async callDetails(botId: string, itemId: string): Promise<InboxCallDetails> {
      try {
        const { arguments: args } = await transport.getInboxCallDetails(botId, itemId);
        return args
          ? { ok: true, arguments: args }
          : { ok: false, message: "I can't find exactly what was sent any more." };
      } catch (error) {
        if (deps.handleAuthError(error)) return { ok: false, message: "Signed out." };
        return {
          ok: false,
          message: error instanceof Error ? error.message : "Could not load the details.",
        };
      }
    },

    async resolveUnknown(
      botId: string,
      itemId: string,
      decision: ApiUnknownDecision,
    ): Promise<UnknownAnswer> {
      for (let attempt = 0; ; attempt += 1) {
        try {
          const { pending, repeatInChat } = await transport.resolveInboxItem(botId, itemId, decision);
          setState((draft) => {
            const deck = deckFor(draft, botId);
            deck.inbox = deck.inbox.filter((item) => item.id !== itemId);
            setCount(draft, botId, pending);
          });
          refreshWork(botId);
          return { ok: true, repeatInChat: repeatInChat === true };
        } catch (error) {
          if (deps.handleAuthError(error)) return { ok: false, message: "Signed out." };
          const wait = RETRY_ANSWER_MS[attempt];
          // The answer is saved once; repeating it only makes sure the bot hears it.
          if (error instanceof LiveApiError && error.code === "bot_unreachable" && wait) {
            await new Promise((resolve) => setTimeout(resolve, wait));
            continue;
          }
          void load(botId, "inbox");
          return {
            ok: false,
            message: error instanceof Error ? error.message : "Could not save that answer.",
          };
        }
      }
    },

    /** Null when it was saved, else what to tell the owner. */
    async resolveTask(
      botId: string,
      itemId: string,
      decision: ApiTaskDecision,
    ): Promise<string | null> {
      try {
        const { pending } = await transport.resolveInboxTask(botId, itemId, decision);
        setState((draft) => {
          const deck = deckFor(draft, botId);
          deck.inbox = deck.inbox.filter((item) => item.id !== itemId);
          setCount(draft, botId, pending);
        });
        refreshWork(botId);
        return null;
      } catch (error) {
        if (deps.handleAuthError(error)) return "Signed out.";
        void load(botId, "inbox");
        return error instanceof Error ? error.message : "Could not save that answer.";
      }
    },

    async undoSoulChange(botId: string, changeId: string): Promise<string | null> {
      try {
        const { change, soul, soulVersion } = await transport.undoSoulChange(botId, changeId);
        setState((draft) => {
          const bot = draft.bots.find((candidate) => candidate.id === botId);
          if (bot) putSoul(bot, soul, soulVersion);
          markSoulUndone(draft, changeId);
          putLearned(deckFor(draft, botId), change);
        });
        return null;
      } catch (error) {
        if (deps.handleAuthError(error)) return "Signed out.";
        void load(botId, "learned");
        return error instanceof Error ? error.message : "Could not undo that.";
      }
    },

    /** Read when the owner looks, and not kept: it holds old and removed memories. */
    async memoryBatch(botId: string, batchId: string): Promise<ApiMemoryBatch | string> {
      try {
        return (await transport.getMemoryBatch(botId, batchId)).batch;
      } catch (error) {
        if (deps.handleAuthError(error)) return "Signed out.";
        return error instanceof LiveApiError && error.status === 404
          ? "These details are gone. They are kept for 30 days."
          : "Could not load the changes.";
      }
    },

    /** How many changes stayed because they changed again, or an error text. */
    async undoMemoryBatch(botId: string, batchId: string): Promise<number | string> {
      try {
        const { kept } = await transport.undoMemoryBatch(botId, batchId);
        setState((draft) => markMemoryBatchUndone(draft, batchId));
        memoriesChanged(botId);
        return kept;
      } catch (error) {
        if (deps.handleAuthError(error)) return "Signed out.";
        return error instanceof Error ? error.message : "Could not undo that.";
      }
    },

    async getWorkDetail(botId: string, workId: string): Promise<ApiWorkDetailResponse | null> {
      if (!transport.getWorkDetail) return null;
      const askedAt = ++workClock;
      try {
        const detail = await transport.getWorkDetail(botId, workId);
        const isOld =
          isWorkNewer(workId, askedAt) || isWorkNewer(detail.work.threadSessionId, askedAt);
        if (!isOld) workStamps.set(workId, askedAt);
        setState((draft) => {
          const deck = deckFor(draft, botId);
          if (!isOld) putWorkV2(deck, detail.work);
          // Removed while this was read, so there is nothing to add details to.
          else if (!deck.works.some((work) => work.id === workId)) return;
          deck.workMessages[workId] = detail.messages;
          deck.workJobs[workId] = detail.jobs;
        });
        return detail;
      } catch (error) {
        deps.handleAuthError(error);
        return null;
      }
    },

    async sendWorkMessage(
      botId: string,
      workId: string,
      text: string,
      mode: WorkMessageMode = "next_step",
    ): Promise<ApiSendToWorkResult> {
      if (!transport.sendWorkMessage) {
        return { ok: false, error: "Work guidance is not available on this server." };
      }
      try {
        const result = await transport.sendWorkMessage(botId, workId, { text, mode });
        if (result.work) touchWork(workId);
        setState((draft) => {
          const deck = deckFor(draft, botId);
          if (result.work) putWorkV2(deck, result.work);
          if (result.message) {
            const list = deck.workMessages[workId] ?? [];
            const idx = list.findIndex((m) => m.id === result.message!.id);
            if (idx === -1) list.push(result.message);
            else list[idx] = result.message;
            deck.workMessages[workId] = list;
          }
        });
        return result;
      } catch (error) {
        if (deps.handleAuthError(error)) return { ok: false, error: "Signed out." };
        return {
          ok: false,
          error: error instanceof Error ? error.message : "Could not send guidance.",
        };
      }
    },

    async controlWork(
      botId: string,
      workId: string,
      action: ApiWorkControlAction,
    ): Promise<ApiWorkControlResult> {
      if (!transport.controlWork) {
        return { ok: false, error: "Work controls are not available on this server." };
      }
      try {
        const result = await transport.controlWork(botId, workId, action);
        if (result.work) {
          touchWork(workId);
          setState((draft) => putWorkV2(deckFor(draft, botId), result.work!));
        }
        return result;
      } catch (error) {
        if (deps.handleAuthError(error)) return { ok: false, error: "Signed out." };
        return {
          ok: false,
          error: error instanceof Error ? error.message : "Could not update Work.",
        };
      }
    },

    async loadWorkSwitchOptions(
      botId: string,
      workId: string,
    ): Promise<ApiWorkSwitchOptions | string> {
      if (!transport.getWorkSwitchOptions) return "Update the server to switch agents.";
      try {
        return (await transport.getWorkSwitchOptions(botId, workId)).options;
      } catch (error) {
        if (deps.handleAuthError(error)) return "Signed out.";
        return error instanceof Error ? error.message : "Could not read the agents.";
      }
    },

    async switchWorkAgent(
      botId: string,
      workId: string,
      agent: WorkLocalAgent,
    ): Promise<ApiWorkControlResult> {
      if (!transport.switchWorkAgent) {
        return { ok: false, error: "Update the server to switch agents." };
      }
      try {
        const result = await transport.switchWorkAgent(botId, workId, agent);
        if (result.work) {
          touchWork(workId);
          setState((draft) => putWorkV2(deckFor(draft, botId), result.work!));
        }
        return result;
      } catch (error) {
        if (deps.handleAuthError(error)) return { ok: false, error: "Signed out." };
        return { ok: false, error: error instanceof Error ? error.message : "Could not switch." };
      }
    },

    async dismissWorkStall(
      botId: string,
      workId: string,
      since: number,
    ): Promise<ApiWorkControlResult> {
      if (!transport.dismissWorkStall) {
        return { ok: false, error: "Update the server to dismiss this." };
      }
      try {
        const result = await transport.dismissWorkStall(botId, workId, since);
        if (result.work) {
          touchWork(workId);
          setState((draft) => putWorkV2(deckFor(draft, botId), result.work!));
        }
        return result;
      } catch (error) {
        if (deps.handleAuthError(error)) return { ok: false, error: "Signed out." };
        return { ok: false, error: error instanceof Error ? error.message : "Could not dismiss." };
      }
    },

    async deleteWork(botId: string, workId: string): Promise<boolean> {
      if (!transport.deleteWork) return false;
      try {
        const { deleted } = await transport.deleteWork(botId, workId);
        if (deleted) {
          touchWork(workId);
          setState((draft) => removeWorkV2(deckFor(draft, botId), workId));
        }
        return deleted;
      } catch (error) {
        deps.handleAuthError(error);
        return false;
      }
    },
  };
}
