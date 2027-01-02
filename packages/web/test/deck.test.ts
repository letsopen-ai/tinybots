import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ApiApproval,
  ApiInboxItem,
  ApiLearnedItem,
  ApiLearnedSoul,
  ApiMemory,
  ApiRoutine,
  ApiSecretRequest,
  ApiWorkItem,
  ApiWorkV2,
} from "@tinybots/protocol";
import type { AppState } from "../src/lib/api";
import {
  applyWorksList,
  emptyDeck,
  runElapsedMs,
  selectInbox,
  selectInboxCount,
  selectLearned,
  selectScheduled,
  selectWork,
  selectWorksV2,
} from "../src/lib/deck";
import { workDurationLabel } from "../src/components/deck/work-format";
import { LiveApiError } from "../src/lib/live";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
  vi.useRealTimers();
});

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

const SOUL = "You are Sunny.";

async function setup() {
  const server = new FakeLiveServer();
  for (const id of ["bot_1", "bot_2"]) {
    server.bots.push({
      id,
      name: id,
      themeColor: "apricot",
      personality: "Warm.",
      soul: SOUL,
      modelConnectionId: "ai_gateway",
      modelId: "fake-model",
      autoMemory: true,
      computerMode: "auto",
      pinnedMachineId: null,
      createdAt: 1,
      updatedAt: 1,
    });
    const chats = ["a", "b"].map((chat, index) => ({
      id: `${id}_${chat}`,
      botId: id,
      title: `Chat ${chat}`,
      lastOpenedAt: 10 - index,
      createdAt: 1,
      updatedAt: 1,
    }));
    server.sessions.set(id, chats);
    for (const chat of chats) server.messages.set(chat.id, []);
  }
  const store = createAppStore({ transport: server, storage: null });
  stores.push(store);
  await waitFor(() => store.getState().auth === "ready" && store.getState().routinesAvailable === true);
  const work = () => selectWork(store.getState(), "bot_1");
  const inbox = () => selectInbox(store.getState(), "bot_1");
  const learned = () => selectLearned(store.getState(), "bot_1");
  const reads = (method: string) => server.calls.filter((call) => call.method === method).length;
  return { server, store, work, inbox, learned, reads };
}

function workItem(runId: string, extra: Partial<ApiWorkItem> = {}): ApiWorkItem {
  return {
    runId,
    botId: "bot_1",
    sessionId: "bot_1_a",
    sessionTitle: "Old title",
    origin: "chat",
    state: "running",
    waitingOn: null,
    startedAt: 1_000,
    activeMs: 0,
    clockStartedAt: 1_000,
    action: "Thinking",
    computer: null,
    finishedAt: null,
    result: null,
    offlineComputers: [],
    ...extra,
  };
}

const finished = (runId: string, at: number): ApiWorkItem =>
  workItem(runId, { state: "done", finishedAt: at, clockStartedAt: null, action: null, result: "ok" });

const changed = (item: ApiWorkItem) =>
  ({ type: "work.changed", sessionId: item.sessionId, runId: item.runId, item }) as const;

function unknownItem(id: string, extra: object = {}): ApiInboxItem {
  return {
    type: "unknown",
    id,
    botId: "bot_1",
    sessionId: "bot_1_a",
    sessionTitle: "Chat a",
    runId: "r",
    toolName: "send_email",
    target: { kind: "connector", id: "c", name: "Mail" },
    summary: "Send email in Mail",
    reason: "disconnected",
    status: "pending",
    createdAt: 5,
    resolvedAt: null,
    ...extra,
  };
}

function memory(id: string, extra: Partial<ApiMemory> = {}): ApiMemory {
  return {
    id,
    botId: "bot_1",
    scope: "bot",
    kind: "fact",
    text: id,
    sourceSessionId: "bot_1_a",
    sourceRunId: "r",
    author: "bot",
    authorBotId: "bot_1",
    createdAt: 50,
    updatedAt: 50,
    ...extra,
  };
}

const saved = (item: ApiMemory, action: "saved" | "forgotten" | "restored" = "saved") =>
  ({ type: "memory.changed", action, sessionId: "bot_1_a", runId: "r", memory: item }) as const;

function routine(id: string, extra: Partial<ApiRoutine> = {}): ApiRoutine {
  return {
    id,
    botId: "bot_1",
    name: id,
    schedule: { kind: "daily", time: "08:00" },
    scheduleText: "",
    timeZone: "UTC",
    prompt: "",
    runIn: "own-chat",
    enabled: true,
    nextRunAt: 100,
    lastRunAt: null,
    lastOutcome: null,
    lastReason: null,
    sessionId: null,
    createdAt: 1,
    ...extra,
  };
}

const once = (id: string, at: number, extra: Partial<ApiRoutine> = {}) =>
  routine(id, { schedule: { kind: "once", at }, nextRunAt: at, ...extra });

describe("Work in the live store", () => {
  it("loads, follows events, uses the chat's current title and pages", async () => {
    const { server, store, work } = await setup();
    server.work = [workItem("r_now"), ...Array.from({ length: 25 }, (_, n) => finished(`r_${n}`, 1_000 - n))];
    await store.loadDeck("bot_1");
    expect(work()).toMatchObject({ loaded: true, hasMore: true });
    expect(work().active).toMatchObject([{ runId: "r_now", sessionTitle: "Chat a" }]);
    expect(work().finished).toHaveLength(20);
    await store.loadMoreDeck("bot_1", "work");
    expect(work().finished).toHaveLength(25);
    expect(work().hasMore).toBe(false);

    server.emit("bot_1", changed({ ...finished("r_now", 5_000), result: "Booked." }));
    expect(work().active).toEqual([]);
    expect(work().finished[0]).toMatchObject({ runId: "r_now", result: "Booked." });
    server.emit("bot_1", { type: "work.removed", sessionId: "bot_1_a" });
    expect(work().finished).toEqual([]);
  });

  it("does not let a slow page put an older row back", async () => {
    const { server, store, work } = await setup();
    server.work = [workItem("r_1")];
    let release = () => {};
    server.holdDeckReads = new Promise((resolve) => (release = resolve));
    const loading = store.loadDeck("bot_1");
    server.emit("bot_1", changed(finished("r_1", 9)));
    release();
    await loading;
    expect(work().active).toEqual([]);
    expect(work().finished.map((item) => item.runId)).toEqual(["r_1"]);
  });

  it("catches up after a reconnect", async () => {
    const { server, store, work } = await setup();
    server.work = [workItem("r_1"), workItem("r_2", { sessionId: "bot_1_b" })];
    await store.loadDeck("bot_1");
    server.simulateDisconnect("bot_1");
    server.emit("bot_1", changed(finished("r_1", 9)));
    server.emit(
      "bot_1",
      changed(workItem("r_2", { sessionId: "bot_1_b", state: "paused", activeMs: 7, clockStartedAt: null })),
    );
    expect(work().active).toHaveLength(2);
    server.simulateReconnect("bot_1");
    expect(work().active).toMatchObject([{ runId: "r_2", state: "paused", activeMs: 7 }]);
    expect(work().finished).toMatchObject([{ runId: "r_1" }]);
  });

  it("gives each parallel chat its own clock, action and pause", async () => {
    const fixedNow = 1_700_000_000_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);
    try {
      const { server, store } = await setup();
      for (const chat of ["a", "b"]) {
        const run = {
          id: `r_${chat}`,
          botId: "bot_1",
          sessionId: `bot_1_${chat}`,
          sessionTitle: chat,
          sourceSessionId: `bot_1_${chat}`,
          sourceSessionTitle: chat,
          status: "running" as const,
          startedAt: fixedNow - 60_000,
          updatedAt: 1,
          activeMs: 0,
          clockStartedAt: fixedNow - 60_000,
          action: "Thinking",
        };
        server.setActiveRun(run);
        server.emit("bot_1", { type: "run.started", sessionId: run.sessionId, run });
      }
      server.emit("bot_1", changed(workItem("r_b", { sessionId: "bot_1_b", action: "Typing" })));
      const run = (chat: string) =>
        store.getState().sessions.find((session) => session.id === `bot_1_${chat}`)!.run!;
      expect(run("a").action).toBe("Thinking");
      expect(run("b").action).toBe("Typing");

      store.pauseRun("bot_1_a");
      expect(run("a").paused).toBe(true);
      expect(run("a").clockStartedAt).toBeNull();
      expect(run("b").paused).toBe(false);
      const held = runElapsedMs(run("a"), fixedNow);
      expect(held).toBeGreaterThanOrEqual(60_000);
      expect(runElapsedMs(run("a"), fixedNow + 3_600_000)).toBe(held);
      store.resumeRun("bot_1_a");
      expect(run("a").clockStartedAt).not.toBeNull();
      expect(runElapsedMs(run("a"), fixedNow)).toBeLessThan(held + 5_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Inbox in the live store", () => {
  it("knows every bot's count without loading a Deck, and keeps it live", async () => {
    const { server, store, reads } = await setup();
    server.inbox = [unknownItem("u_1"), unknownItem("u_2", { botId: "bot_2" })];
    server.simulateReconnect();
    const count = (botId: string) => selectInboxCount(store.getState(), botId);
    expect([count("bot_1"), count("bot_2")]).toEqual([1, 1]);
    server.emitApp({ type: "inbox.changed", at: 1, botId: "bot_2", pending: 4 });
    expect([count("bot_1"), count("bot_2")]).toEqual([1, 4]);
    expect(reads("getInbox")).toBe(0);
  });

  it("reloads an open list on a change and after a reconnect", async () => {
    const { server, store, inbox } = await setup();
    await store.loadDeck("bot_1");
    expect(inbox()).toMatchObject({ items: [], loaded: true });
    server.inbox = [unknownItem("u_1")];
    server.emitApp({ type: "inbox.changed", at: 1, botId: "bot_1", pending: 1 });
    await waitFor(() => inbox().items.length === 1);
    server.simulateDisconnect("bot_1");
    server.inbox = [unknownItem("u_1"), unknownItem("u_2")];
    server.simulateReconnect("bot_1");
    await waitFor(() => inbox().items.length === 2);
  });

  it("brings the approval card, and drops it once answered or expired", async () => {
    const { server, store, inbox } = await setup();
    const expiresAt = Date.now() + 60_000;
    const approval = {
      id: "apr_1",
      sessionId: "bot_1_a",
      runId: "r",
      connectorName: "Notion",
      toolName: "create_page",
      status: "pending",
      createdAt: 9,
      expiresAt,
    } as ApiApproval;
    server.inbox = [
      unknownItem("u_1"),
      {
        type: "approval",
        id: "apr_1",
        botId: "bot_1",
        sessionId: "bot_1_a",
        sessionTitle: "",
        runId: "r",
        toolName: "create_page",
        connectorName: "Notion",
        createdAt: 9,
        expiresAt,
      },
    ];
    await store.loadDeck("bot_1");
    expect(inbox().items).toMatchObject([{ id: "apr_1", approval: null }, { id: "u_1" }]);
    server.emit("bot_1", { type: "approval.requested", sessionId: "bot_1_a", runId: "r", approval });
    expect(inbox().items[0]).toMatchObject({ approval: { id: "apr_1" } });
    expect(selectInbox(store.getState(), "bot_1", expiresAt + 5_000).items).toHaveLength(1);
    server.emit("bot_1", {
      type: "approval.resolved",
      sessionId: "bot_1_a",
      runId: "r",
      approval: { ...approval, status: "denied" },
    });
    expect(inbox().items.map((item) => item.id)).toEqual(["u_1"]);
  });

  it("settles an unknown result, repeating the answer until the bot heard it", async () => {
    const { server, store, inbox, reads } = await setup();
    server.inbox = [unknownItem("u_1")];
    await store.loadDeck("bot_1");
    server.config.unreachableAnswers = 1;
    expect(await store.resolveUnknown("bot_1", "u_1", "retry")).toEqual({
      ok: true,
      repeatInChat: false,
    });
    expect(reads("resolveInboxItem")).toBe(2);
    expect(inbox().items).toEqual([]);
    expect(selectInboxCount(store.getState(), "bot_1")).toBe(0);
    expect(await store.resolveUnknown("bot_1", "u_1", "happened")).toMatchObject({
      ok: false,
      message: expect.stringMatching(/already answered/),
    });
  });

  it("shows an item again when the step had already run, until the owner closes it", async () => {
    const { server, store, inbox } = await setup();
    server.inbox = [unknownItem("u_1", { status: "already_ran" })];
    await store.loadDeck("bot_1");
    expect(inbox().items).toMatchObject([{ id: "u_1", status: "already_ran" }]);
    expect(await store.resolveUnknown("bot_1", "u_1", "happened")).toMatchObject({ ok: true });
    expect(inbox().items).toEqual([]);
  });

  it("reads what was sent only on request, and says so when it is gone", async () => {
    const { server, store, reads } = await setup();
    server.inbox = [unknownItem("u_1")];
    await store.loadDeck("bot_1");
    expect(reads("getInboxCallDetails")).toBe(0);
    expect(await store.inboxCallDetails("bot_1", "u_1")).toEqual({
      ok: true,
      arguments: { to: "anna@example.com" },
    });
    expect(JSON.stringify(store.getState())).not.toContain("anna@example.com");
    server.config.callsAreGone = true;
    expect(await store.inboxCallDetails("bot_1", "u_1")).toMatchObject({ ok: false });
    expect(await store.resolveUnknown("bot_1", "u_1", "retry")).toEqual({
      ok: true,
      repeatInChat: true,
    });
  });
});

function workV2(id: string, extra: Partial<ApiWorkV2> = {}): ApiWorkV2 {
  return {
    id,
    botId: "bot_1",
    title: id,
    brief: "",
    source: "chat",
    originSessionId: "bot_1_a",
    originRunId: null,
    originCallId: null,
    originMessageId: null,
    routineId: null,
    occurrenceKey: null,
    threadSessionId: `wt_${id}`,
    state: "running",
    needs: null,
    whenDone: "continue",
    executor: "codex",
    executorLocked: false,
    targetMachineId: null,
    targetCwd: null,
    currentRunId: `run_${id}`,
    resultSummary: null,
    resultMessageId: null,
    toolRounds: 0,
    chainDepth: 0,
    reportedAt: null,
    createdAt: 1,
    startedAt: 1,
    finishedAt: null,
    ...extra,
  };
}

const waitingWork = (id: string) => workV2(id, { state: "needs_you", needs: "approval" });

const changedV2 = (work: ApiWorkV2) => ({
  ...changed(workItem(`run_${work.id}`, { sessionId: work.threadSessionId })),
  workId: work.id,
  work,
});

describe("Work after an approval is answered", () => {
  /** A loaded Deck with one Work that waits only for the approval `apr_1`. */
  async function waiting() {
    const base = await setup();
    const { server, store } = base;
    const expiresAt = Date.now() + 60_000;
    const approval: ApiApproval = {
      id: "apr_1",
      runId: "run_w_1",
      botId: "bot_1",
      sessionId: "bot_1_a",
      connectorId: "con_1",
      connectorName: "Notion",
      connectorHost: "notion.example",
      toolName: "create_page",
      arguments: {},
      argsSummary: "",
      status: "pending",
      decision: null,
      createdAt: 9,
      expiresAt,
      resolvedAt: null,
    };
    server.approvals.set(approval.id, approval);
    server.inbox = [
      {
        type: "approval",
        id: approval.id,
        botId: "bot_1",
        sessionId: approval.sessionId,
        sessionTitle: "Chat a",
        runId: approval.runId,
        toolName: approval.toolName,
        connectorName: approval.connectorName,
        createdAt: 9,
        expiresAt,
      },
    ];
    server.works = [waitingWork("w_1")];
    server.requirePasskey = false;
    await store.loadPasskeys();
    await store.loadDeck("bot_1");
    const works = () => selectWorksV2(store.getState(), "bot_1").all;
    const shownApproval = () =>
      store
        .getState()
        .sessions.flatMap((session) => session.approvals ?? [])
        .find(({ id }) => id === "apr_1");
    /** The server settles it and the Work goes on, but no event reaches this device. */
    const settleSilently = (status: "approved" | "denied", decision: ApiApproval["decision"]) => {
      const settled: ApiApproval = { ...approval, status, decision, resolvedAt: Date.now() };
      server.approvals.set(approval.id, settled);
      server.works = [workV2("w_1")];
      return { approval: { ...settled } };
    };
    expect(works()).toMatchObject([{ id: "w_1", state: "needs_you", needs: "approval" }]);
    expect(shownApproval()?.status).toBe("pending");
    return { ...base, works, shownApproval, settleSilently };
  }

  it.each([
    ["allow_once", "approved"],
    ["always_allow", "approved"],
    ["deny", "denied"],
  ] as const)("reads the Work again after %s, without any event", async (decision, status) => {
    const { server, store, inbox, reads, works, shownApproval, settleSilently } = await waiting();
    server.decideApproval = async () => settleSilently(status, decision);
    const before = reads("listWorks");
    expect(await store.decideApproval("bot_1", "apr_1", decision)).toBeNull();
    expect(shownApproval()).toMatchObject({ status, decision });
    expect(inbox().items).toEqual([]);
    await waitFor(() => works()[0]?.state === "running");
    expect(works()).toMatchObject([{ id: "w_1", state: "running", needs: null }]);
    expect(reads("listWorks")).toBe(before + 1);
  });

  it("does not hold the answer back while the Work is read", async () => {
    const { server, store, shownApproval, settleSilently } = await waiting();
    server.decideApproval = async () => settleSilently("denied", "deny");
    server.listWorks = () => new Promise(() => {});
    expect(await store.decideApproval("bot_1", "apr_1", "deny")).toBeNull();
    expect(shownApproval()?.status).toBe("denied");
  });

  it("keeps a saved answer saved when the Work can not be read", async () => {
    const { server, store, works, shownApproval, settleSilently } = await waiting();
    server.decideApproval = async () => settleSilently("denied", "deny");
    server.listWorks = async () => {
      throw new LiveApiError(503, "unavailable", "unavailable");
    };
    expect(await store.decideApproval("bot_1", "apr_1", "deny")).toBeNull();
    await waitFor(() => store.getState().decks?.bot_1?.failed.works === true);
    expect(shownApproval()?.status).toBe("denied");
    expect(works()).toHaveLength(1);
  });

  // Either read is enough to learn what was decided, so each is tried alone.
  it.each(["history", "approvals"])(
    "shows what another device decided when the %s can not be read",
    async (broken) => {
      const { server, store, inbox, works, shownApproval, settleSilently } = await waiting();
      settleSilently("approved", "allow_once");
      server.decideApproval = async () => {
        throw new LiveApiError(409, "approval_already_resolved", "approval already resolved");
      };
      if (broken === "approvals") server.config.failListApprovals = true;
      else {
        server.getHistory = async () => {
          throw new LiveApiError(503, "unavailable", "unavailable");
        };
      }
      expect(await store.decideApproval("bot_1", "apr_1", "deny")).toBeNull();
      expect(shownApproval()).toMatchObject({ status: "approved", decision: "allow_once" });
      expect(inbox().items).toEqual([]);
      await waitFor(() => works()[0]?.state === "running");
    },
  );

  it("leaves the approval and the Work waiting when the answer was not saved", async () => {
    const { server, store, inbox, reads, works, shownApproval } = await waiting();
    server.decideApproval = async () => {
      throw new LiveApiError(500, "failed", "The server is away.");
    };
    const before = reads("listWorks");
    expect(await store.decideApproval("bot_1", "apr_1", "deny")).toEqual(expect.any(String));
    expect(shownApproval()?.status).toBe("pending");
    expect(inbox().items).toHaveLength(1);
    expect(works()).toMatchObject([{ state: "needs_you", needs: "approval" }]);
    expect(reads("listWorks")).toBe(before);
  });

  it("catches up from approval.resolved alone, with one more read for a burst", async () => {
    const { server, reads, works, settleSilently } = await waiting();
    const { approval } = settleSilently("approved", "allow_once");
    const before = reads("listWorks");
    for (let n = 0; n < 5; n += 1) {
      server.emit("bot_1", {
        type: "approval.resolved",
        sessionId: approval.sessionId,
        runId: approval.runId,
        approval,
      });
    }
    await waitFor(() => works()[0]?.state === "running");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reads("listWorks")).toBe(before + 2);
  });

  describe("when the server still shows it as waiting right after the answer", () => {
    /** Answers `apr_1`, and lets the first read finish. Timers are fake from here. */
    async function answered() {
      const base = await waiting();
      const { server, store, reads, settleSilently } = base;
      server.decideApproval = async () => {
        const result = settleSilently("approved", "allow_once");
        server.works = [waitingWork("w_1")];
        return result;
      };
      const before = reads("listWorks");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      expect(await store.decideApproval("bot_1", "apr_1", "allow_once")).toBeNull();
      await vi.advanceTimersByTimeAsync(0);
      const newReads = () => reads("listWorks") - before;
      expect(newReads()).toBe(1);
      expect(base.works()).toMatchObject([{ state: "needs_you", needs: "approval" }]);
      return { ...base, newReads };
    }

    it("reads again until the waiting step resumed", async () => {
      const { server, works, newReads } = await answered();
      server.works = [workV2("w_1")];
      await vi.advanceTimersByTimeAsync(250);
      expect(works()).toMatchObject([{ state: "running", needs: null }]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(newReads()).toBe(2);
    });

    it("stops after two more reads when something else keeps it waiting", async () => {
      const { works, newReads } = await answered();
      await vi.advanceTimersByTimeAsync(250);
      expect(newReads()).toBe(2);
      await vi.advanceTimersByTimeAsync(750);
      expect(newReads()).toBe(3);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(newReads()).toBe(3);
      expect(works()).toMatchObject([{ state: "needs_you", needs: "approval" }]);
    });

    it("does not read again once the store is gone", async () => {
      const { store, newReads } = await answered();
      stores.splice(stores.indexOf(store), 1);
      store.destroy();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(newReads()).toBe(1);
    });
  });
});

describe("Work after another Inbox item is answered", () => {
  const secretRequest = (): ApiSecretRequest => ({
    id: "sec_1",
    botId: "bot_1",
    sessionId: "bot_1_a",
    runId: "run_w_1",
    purpose: "To go on.",
    target: {
      kind: "model",
      label: "Model",
      url: "https://model.example/v1",
      origin: "https://model.example",
      hostname: "model.example",
      verified: true,
      sentAs: "API key · Bearer",
    },
    fields: [{ key: "secret", label: "API key", secret: true, optional: false, placeholder: "" }],
    status: "pending",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    resolvedAt: null,
    testedOk: null,
  });

  it.each<[string, (store: AppStore) => Promise<unknown>, unknown]>([
    [
      "a saved secret",
      (store) => store.fulfilSecretRequest("sec_1", { values: { secret: "value" } }),
      { ok: true },
    ],
    ["a cancelled secret", (store) => store.cancelSecretRequest("sec_1"), null],
    ["an unknown result", (store) => store.resolveUnknown("bot_1", "u_1", "happened"), { ok: true }],
    ["a failed task", (store) => store.resolveTask("bot_1", "t_1", "retry"), null],
  ])("reads the Work again after %s, without a Work event", async (_name, answer, result) => {
    const { server, store } = await setup();
    server.inbox = [
      unknownItem("u_1"),
      { type: "task", id: "t_1", botId: "bot_1", task: "work", workId: "w_1", attempts: 4, createdAt: 1 },
    ];
    server.works = [workV2("w_1", { state: "needs_you", needs: "secret" })];
    await store.loadDeck("bot_1");
    server.requestSecret(secretRequest());
    const works = () => selectWorksV2(store.getState(), "bot_1").all;
    expect(works()).toMatchObject([{ state: "needs_you" }]);

    server.works = [workV2("w_1")];
    const outcome = await answer(store);
    if (result === null) expect(outcome).toBeNull();
    else expect(outcome).toMatchObject(result as object);
    await waitFor(() => works()[0]?.state === "running");
  });
});

describe("Works read while they change", () => {
  it("merges a list: newer rows stay, removed ones stay away, the server wins otherwise", () => {
    const deck = emptyDeck();
    deck.works = [workV2("newer", { state: "done" }), waitingWork("older"), workV2("dropped")];
    const newer = new Set(["newer", "deleted", "wt_chat_gone"]);
    applyWorksList(
      deck,
      [waitingWork("newer"), workV2("older"), workV2("deleted"), workV2("chat_gone"), workV2("added")],
      (id) => newer.has(id),
    );
    expect(deck.works.map(({ id, state }) => [id, state])).toEqual([
      ["newer", "done"],
      ["older", "running"],
      ["added", "running"],
    ]);
    expect(deck.loaded.works).toBe(true);
  });

  it("does not let a slow list undo events that came after it was asked for", async () => {
    const { server, store } = await setup();
    server.works = [waitingWork("w_1"), workV2("w_gone"), waitingWork("w_2")];
    await store.loadDeck("bot_1");
    const states = () =>
      Object.fromEntries(
        selectWorksV2(store.getState(), "bot_1").all.map(({ id, state }) => [id, state]),
      );
    const old = [waitingWork("w_1"), workV2("w_gone"), workV2("w_2")];
    const real = server.listWorks.bind(server);
    let release = (_: { works: ApiWorkV2[] }): void => {};
    server.listWorks = () => new Promise((resolve) => (release = resolve));
    const loading = store.loadDeck("bot_1");
    server.emit("bot_1", changedV2(workV2("w_1", { state: "done", finishedAt: 5 })));
    server.emit("bot_1", changedV2(workV2("w_new")));
    server.emit("bot_1", { type: "work.removed", sessionId: "wt_w_gone" });
    release({ works: old });
    await loading;
    expect(states()).toEqual({ w_1: "done", w_new: "running", w_2: "running" });

    // A read that began after those events has the last word again.
    server.listWorks = real;
    server.works = [workV2("w_1")];
    await store.loadDeck("bot_1");
    expect(states()).toEqual({ w_1: "running" });
  });

  it("does not let slow details undo a newer event", async () => {
    const { server, store } = await setup();
    server.works = [waitingWork("w_1")];
    await store.loadDeck("bot_1");
    const real = server.getWorkDetail.bind(server);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    server.getWorkDetail = async (...args) => {
      const detail = await real(...args);
      await held;
      return detail;
    };
    const loading = store.loadWorkDetail("bot_1", "w_1");
    server.emit("bot_1", changedV2(workV2("w_1")));
    release();
    await loading;
    expect(selectWorksV2(store.getState(), "bot_1").all).toMatchObject([
      { id: "w_1", state: "running", needs: null },
    ]);
    expect(store.getState().decks?.bot_1?.workMessages.w_1).toEqual([]);
  });

  it("orders finished Works newest completion first with deterministic fallback for missing/invalid timestamps", () => {
    const state = {
      decks: {
        bot_1: {
          ...emptyDeck(),
          loaded: { ...emptyDeck().loaded, works: true },
          works: [
            workV2("w_zero_a", { state: "done", createdAt: Number.NaN, finishedAt: null }),
            workV2("w_zero_b", { state: "failed", createdAt: -5, finishedAt: Number.POSITIVE_INFINITY }),
            workV2("w_neg_fallback", { state: "stopped", createdAt: 200, finishedAt: -100 }),
            workV2("w_nan_fallback", { state: "done", createdAt: 300, finishedAt: Number.NaN }),
            workV2("w_out_of_range_fallback", {
              state: "done",
              createdAt: 400,
              finishedAt: Number.MAX_SAFE_INTEGER,
            }),
            workV2("w_inf_fallback", { state: "done", createdAt: 150, finishedAt: Number.POSITIVE_INFINITY }),
            workV2("w_valid_older", { state: "done", createdAt: 900, finishedAt: 250 }),
            workV2("w_tie_a", { state: "done", createdAt: 50, finishedAt: 500 }),
            workV2("w_tie_b", { state: "failed", createdAt: 50, finishedAt: 500 }),
            workV2("w_newest", { state: "done", createdAt: 10, finishedAt: 800 }),
          ],
        },
      },
    } as unknown as AppState;

    expect(selectWorksV2(state, "bot_1").finished.map((work) => work.id)).toEqual([
      "w_newest",
      "w_tie_b",
      "w_tie_a",
      "w_out_of_range_fallback",
      "w_nan_fallback",
      "w_valid_older",
      "w_neg_fallback",
      "w_inf_fallback",
      "w_zero_b",
      "w_zero_a",
    ]);

    expect(workDurationLabel({ state: "done", startedAt: 1_000, finishedAt: 5_000 }, 9_000)).toBe("0:04");
    expect(workDurationLabel({ state: "done", startedAt: 1_000, finishedAt: Number.NaN }, 9_000)).toBeNull();
    expect(
      workDurationLabel({ state: "done", startedAt: 1_000, finishedAt: Number.POSITIVE_INFINITY }, 9_000),
    ).toBeNull();
    expect(
      workDurationLabel({ state: "done", startedAt: 1_000, finishedAt: Number.MAX_SAFE_INTEGER }, 9_000),
    ).toBeNull();
    expect(workDurationLabel({ state: "done", startedAt: 1_000, finishedAt: -50 }, 9_000)).toBeNull();
    expect(workDurationLabel({ state: "done", startedAt: Number.NaN, finishedAt: 5_000 }, 9_000)).toBeNull();
    expect(
      workDurationLabel({ state: "done", startedAt: Number.MAX_SAFE_INTEGER, finishedAt: 5_000 }, 9_000),
    ).toBeNull();
  });
});

describe("Learned in the live store", () => {
  it("adds, forgets and restores memories, newest first", async () => {
    const { server, store, learned } = await setup();
    server.memories = [memory("m_old", { createdAt: 10 })];
    server.learned = [
      {
        type: "memory",
        id: "m_old",
        botId: "bot_1",
        scope: "bot",
        text: "m_old",
        at: 10,
        sessionId: "bot_1_a",
        sessionTitle: "Chat a",
      },
    ];
    await store.loadDeck("bot_1");
    server.emit("bot_1", saved(memory("m_new")));
    server.emit("bot_1", saved(memory("m_owner", { author: "owner", authorBotId: null })));
    const ids = () => learned().items.map((item) => item.id);
    expect(ids()).toEqual(["m_new", "m_old"]);
    expect(learned().items[0]).toMatchObject({ sessionTitle: "Chat a", at: 50 });

    store.deleteMemory("m_old");
    expect(ids()).toEqual(["m_new"]);
    store.restoreMemory("m_old");
    expect(ids()).toEqual(["m_new", "m_old"]);
    // Forgotten on another device, then brought back there.
    server.emit("bot_1", saved(memory("m_new"), "forgotten"));
    expect(ids()).toEqual(["m_old"]);
    server.emit("bot_1", saved(memory("m_new"), "restored"));
    expect(ids()).toEqual(["m_new", "m_old"]);
  });

  it("shows a memory again when forgetting it failed", async () => {
    const { server, store, learned } = await setup();
    await store.loadDeck("bot_1");
    server.emit("bot_1", saved(memory("m_unknown_to_server")));
    store.deleteMemory("m_unknown_to_server");
    expect(learned().items).toEqual([]);
    await waitFor(() => learned().items.length === 1);
    expect(store.getState().toast).toMatch(/Could not forget/);
  });

  it("keeps the owner's newer soul when an older change is replayed", async () => {
    const { server, store } = await setup();
    const soul = () => store.getState().bots.find((bot) => bot.id === "bot_1")!.soul;
    server.simulateDisconnect("bot_1");
    // While this page is away the bot learns, then the owner writes a new soul elsewhere.
    server.emit("bot_1", {
      type: "soul.changed",
      action: "learned",
      sessionId: "bot_1_a",
      runId: "r",
      soul: "Bot version",
      soulVersion: 2,
      change: {
        type: "soul",
        id: "s1",
        botId: "bot_1",
        text: "x",
        at: 1,
        sessionId: "bot_1_a",
        sessionTitle: "",
        previousSoul: SOUL,
        soul: "Bot version",
        undoneAt: null,
        canUndo: true,
      },
    });
    Object.assign(server.bots.find((bot) => bot.id === "bot_1")!, {
      soul: "Owner version",
      soulVersion: 3,
    });
    server.simulateReconnect("bot_1");
    await waitFor(() => soul() === "Owner version");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(soul()).toBe("Owner version");
  });

  it("applies soul changes and only lets the newest one be undone", async () => {
    const { server, store, learned } = await setup();
    const change = (id: string, previousSoul: string, soul: string, at: number): ApiLearnedSoul => ({
      type: "soul",
      id,
      botId: "bot_1",
      text: soul,
      at,
      sessionId: "bot_1_a",
      sessionTitle: "Chat a",
      previousSoul,
      soul,
      undoneAt: null,
      canUndo: true,
    });
    const first = change("s_1", SOUL, "Two", 1);
    const second = change("s_2", "Two", "Three", 2);
    server.learned = [second, first] as ApiLearnedItem[];
    await store.loadDeck("bot_1");
    for (const item of [first, second]) {
      server.emit("bot_1", {
        type: "soul.changed",
        action: "learned",
        sessionId: "bot_1_a",
        runId: "r",
        change: item,
        soul: item.soul,
        soulVersion: item.at + 1,
      });
    }
    server.bots.find((bot) => bot.id === "bot_1")!.soulVersion = 3;
    const undoable = () =>
      learned().items.map((item) => [item.id, item.type === "soul" && item.canUndo]);
    const soul = () => store.getState().bots.find((bot) => bot.id === "bot_1")!.soul;
    expect(soul()).toBe("Three");
    expect(undoable()).toEqual([["s_2", true], ["s_1", false]]);
    expect(await store.undoSoulChange("bot_1", "s_2")).toBeNull();
    expect(soul()).toBe("Two");
    expect(undoable()).toEqual([["s_1", true]]);
  });

  it("reads again when something was learned during a read", async () => {
    const { server, store, learned, reads } = await setup();
    let release = () => {};
    server.holdDeckReads = new Promise((resolve) => (release = resolve));
    const loading = store.loadDeck("bot_1");
    server.learned = [
      { type: "memory", id: "m_1", botId: "bot_1", scope: "bot", text: "x", at: 1, sessionId: null, sessionTitle: null },
    ];
    server.emit("bot_1", saved(memory("m_1")));
    release();
    await loading;
    expect(reads("getLearned")).toBe(2);
    expect(learned().items.map((item) => item.id)).toEqual(["m_1"]);
  });
});

describe("Scheduled", () => {
  it("puts tasks and routines in one list, soonest first and off ones last", () => {
    const state = {
      routines: [
        routine("off", { enabled: false, nextRunAt: null }),
        routine("later", { nextRunAt: 300 }),
        once("soon", 200),
        once("ran", 50, { nextRunAt: null, lastOutcome: "finished" }),
        once("missed", 90, { nextRunAt: null, missedAt: 95, lastReason: "bot was busy" }),
        once("cancelled", 80, { cancelledAt: 70 }),
        routine("elsewhere", { botId: "bot_2" }),
      ],
    } as unknown as AppState;
    expect(
      selectScheduled(state, "bot_1").map((row) => [row.id, row.kind, row.on, row.at, row.missedReason]),
    ).toEqual([
      ["missed", "task", true, 90, "bot was busy"],
      ["soon", "task", true, 200, null],
      ["later", "routine", true, 300, null],
      ["off", "routine", false, null, null],
    ]);
  });

  it("cancels a task with undo, and says when it is too late", async () => {
    const { server, store } = await setup();
    const at = Date.now() + 60_000;
    server.routines = [once("task", at), once("started", at, { nextRunAt: null })];
    await store.loadDeck("bot_1");
    const ids = () => selectScheduled(store.getState(), "bot_1").map((row) => row.id);
    await waitFor(() => ids().length === 1);
    expect(await store.cancelTask("task")).toBeNull();
    expect(ids()).toEqual([]);
    expect(store.getState().cancelledTasks).toMatchObject([{ id: "task" }]);
    expect(await store.restoreTask("task")).toBeNull();
    expect(ids()).toEqual(["task"]);
    expect(await store.cancelTask("started")).toMatch(/already started/);
  });
});

describe("Deck in the demo", () => {
  it("fills every list and keeps Work true to the demo run", async () => {
    vi.useFakeTimers();
    const store = createAppStore({ timing: { step1: 100, step2: 200, step3: 100 } });
    stores.push(store);
    const state = () => store.getState();
    expect(selectInboxCount(state(), "sunny")).toBe(3);
    expect(selectInbox(state(), "sunny").items.map((item) => item.type)).toEqual([
      "approval",
      "approval",
      "unknown",
    ]);
    expect(selectLearned(state(), "sunny").items.map((item) => item.type)).toEqual([
      "soul",
      "memory",
      "memory",
    ]);
    expect(selectScheduled(state(), "sunny").map((row) => row.kind)).toEqual(["task", "routine", "routine"]);
    expect(selectScheduled(state(), "pip")[0]?.missedReason).toMatch(/missed/);

    store.sendMessage("Check me in.");
    expect(selectWork(state(), "sunny").active).toMatchObject([
      { state: "running", action: "Opening your booking", sessionTitle: "Tokyo flight" },
    ]);
    vi.advanceTimersByTime(50);
    store.pauseRun("sunny");
    vi.advanceTimersByTime(60_000);
    expect(selectWork(state(), "sunny").active).toMatchObject([{ state: "paused", activeMs: 50 }]);
    store.resumeRun("sunny");
    vi.advanceTimersByTime(1_000);
    expect(selectWork(state(), "sunny").active).toEqual([]);
    expect(selectWork(state(), "sunny").finished[0]).toMatchObject({
      state: "done",
      activeMs: 400,
      result: "Checked in for Tokyo. You’re in 14A, a window seat.",
    });

    const soul = selectLearned(state(), "sunny").items[0]!;
    await store.undoSoulChange("sunny", soul.id);
    expect(state().bots.find((bot) => bot.id === "sunny")!.soul).not.toContain("confirm details");
    expect(selectLearned(state(), "sunny").items).toHaveLength(2);
    await store.resolveUnknown("sunny", "demo-unknown", "happened");
    expect(selectInboxCount(state(), "sunny")).toBe(2);
    await store.cancelTask("demo-task");
    expect(selectScheduled(state(), "sunny")).toHaveLength(2);
    await store.restoreTask("demo-task");
    expect(selectScheduled(state(), "sunny")[0]?.id).toBe("demo-task");
  });
});
