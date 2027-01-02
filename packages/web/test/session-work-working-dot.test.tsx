import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiWorkItem, ApiWorkV2 } from "@tinybots/protocol";
import App from "../src/App";
import { isSessionWorking, type Session, type TaskRun } from "../src/lib/api";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];
const realMatchMedia = window.matchMedia;
let phone = false;

function setViewport(mobile: boolean): void {
  phone = mobile;
}

beforeEach(() => {
  setViewport(false);
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      get matches() {
        return phone && query.includes("max-width: 800px");
      },
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
});

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: realMatchMedia,
  });
});

function liveServer(): FakeLiveServer {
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
    personality: "Fast helper",
    soul: "Be crisp.",
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    { id: "s_old", botId: "bot_1", title: "Background research", lastOpenedAt: 10, createdAt: 1, updatedAt: 10 },
    { id: "s_mid", botId: "bot_1", title: "Release prep", lastOpenedAt: 15, createdAt: 1, updatedAt: 15 },
    { id: "s_new", botId: "bot_1", title: "Daily brief", lastOpenedAt: 20, createdAt: 1, updatedAt: 20 },
  ]);
  server.messages.set("s_old", []);
  server.messages.set("s_mid", []);
  server.messages.set("s_new", []);
  return server;
}

function makeWork(id: string, overrides: Partial<ApiWorkV2> = {}): ApiWorkV2 {
  const now = Date.now();
  return {
    id,
    botId: "bot_1",
    title: "Audit checkout flow",
    brief: "Inspect checkout handlers and run unit tests.",
    source: "chat",
    originSessionId: "s_old",
    originRunId: "run_origin_1",
    originCallId: "call_1",
    originMessageId: null,
    routineId: null,
    occurrenceKey: null,
    threadSessionId: `wt_${id}`,
    state: "running",
    needs: null,
    whenDone: "continue",
    executor: "codex",
    executorLocked: false,
    targetMachineId: "mac_1",
    targetCwd: "/repo",
    currentRunId: "run_w_1",
    resultSummary: null,
    resultMessageId: null,
    toolRounds: 0,
    chainDepth: 0,
    reportedAt: null,
    createdAt: now - 30_000,
    startedAt: now - 25_000,
    finishedAt: null,
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s_old",
    botId: "bot_1",
    title: "Background research",
    messages: [],
    draft: "",
    blocked: false,
    archivedAt: null,
    lastOpenedAt: 10,
    memoryReceipts: [],
    taskReceipts: [],
    run: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<TaskRun> = {}): TaskRun {
  return {
    id: "run_1",
    botId: "bot_1",
    sessionId: "s_old",
    machines: [],
    mode: "flight",
    title: "",
    toolLabel: "",
    paused: false,
    startedAt: 1,
    status: "running",
    ...overrides,
  };
}

function legacyItem(work: ApiWorkV2): ApiWorkItem {
  const state: ApiWorkItem["state"] =
    work.state === "queued" || work.state === "running"
      ? "running"
      : work.state === "needs_you"
        ? "waiting"
        : work.state;
  return {
    runId: work.id,
    botId: work.botId,
    sessionId: work.threadSessionId,
    sessionTitle: work.title,
    origin: "chat",
    state,
    waitingOn: null,
    startedAt: work.startedAt ?? work.createdAt,
    activeMs: null,
    clockStartedAt: null,
    action: state === "running" ? "Working" : null,
    computer: null,
    finishedAt: work.finishedAt,
    result: null,
    offlineComputers: [],
  };
}

function publishWork(server: FakeLiveServer, work: ApiWorkV2): void {
  const index = server.works.findIndex((item) => item.id === work.id);
  if (index === -1) server.works.push(work);
  else server.works[index] = work;
  server.emit(work.botId, {
    type: "work.changed",
    sessionId: work.threadSessionId,
    runId: work.id,
    workId: work.id,
    work,
    item: legacyItem(work),
  });
}

function renderLive(server: FakeLiveServer) {
  const store = createAppStore({ transport: server, storage: null });
  stores.push(store);
  const user = userEvent.setup();
  render(<App store={store} />);
  return { store, user };
}

describe("isSessionWorking", () => {
  it("reflects direct runs and actively running linked Works", () => {
    const idleSession = makeSession();

    expect(isSessionWorking(idleSession)).toBe(false);
    expect(isSessionWorking(idleSession, [makeWork("w_running")])).toBe(true);

    for (const state of ["queued", "paused", "needs_you", "done", "failed", "stopped"] as const) {
      expect(isSessionWorking(idleSession, [makeWork(`w_${state}`, { state })]), state).toBe(false);
    }

    expect(
      isSessionWorking(idleSession, [
        makeWork("w_stalled", { state: "running", stalled: { reason: "no_run", since: 1 } }),
      ]),
    ).toBe(false);

    expect(
      isSessionWorking(idleSession, [makeWork("w_other_chat", { originSessionId: "s_other" })]),
    ).toBe(false);
    expect(isSessionWorking(idleSession, [makeWork("w_other_bot", { botId: "bot_2" })])).toBe(
      false,
    );
    expect(isSessionWorking(idleSession, [makeWork("w_no_origin", { originSessionId: null })])).toBe(
      false,
    );

    expect(
      isSessionWorking(idleSession, [
        makeWork("w_paused", { state: "paused" }),
        makeWork("w_other", { originSessionId: "s_other", state: "running" }),
        makeWork("w_same", { originSessionId: "s_old", state: "running" }),
      ]),
    ).toBe(true);

    expect(isSessionWorking(makeSession({ run: makeRun() }))).toBe(true);
    expect(isSessionWorking(makeSession({ run: makeRun({ paused: true, status: "paused" }) }))).toBe(
      false,
    );
    expect(isSessionWorking(makeSession({ run: makeRun({ retrying: true }) }))).toBe(false);
    expect(
      isSessionWorking(makeSession({ run: makeRun({ paused: true, status: "paused" }) }), [
        makeWork("w_running"),
      ]),
    ).toBe(true);
  });
});

describe("session working dot for linked background Work", () => {
  it("loads running Work for the sidebar without opening Deck, sorts it first, and clears on pause/done events", async () => {
    setViewport(false);
    const server = liveServer();
    const runningWork = makeWork("w_run");
    server.works = [runningWork];

    const { store } = renderLive(server);
    const sunny = await screen.findByRole("region", { name: "Sunny" });
    await waitFor(() => expect(store.getState().decks?.bot_1?.loaded.works).toBe(true));
    expect(store.getState().deckOpen).toBeFalsy();

    const workingRow = await within(sunny).findByRole("button", {
      name: "Open Background research with Sunny, working",
    });
    const dot = workingRow.querySelector(".sessionWorkingDot .workingDot");
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute("aria-hidden")).toBe("true");
    expect(workingRow.querySelector(".sessionWorkingDot .srOnly")?.textContent).toBe("Working");

    const rows = within(sunny).getAllByRole("button", { name: /^Open .* with Sunny/ });
    expect(rows[0]).toBe(workingRow);

    const idleRow = within(sunny).getByRole("button", { name: "Open Daily brief with Sunny" });
    expect(idleRow.querySelector(".sessionWorkingDot")).toBeNull();

    act(() => publishWork(server, { ...runningWork, state: "paused" }));
    await waitFor(() => {
      const row = within(sunny).getByRole("button", {
        name: "Open Background research with Sunny",
      });
      expect(row.querySelector(".sessionWorkingDot")).toBeNull();
    });

    act(() => publishWork(server, { ...runningWork, state: "running" }));
    const resumedRow = await within(sunny).findByRole("button", {
      name: "Open Background research with Sunny, working",
    });
    expect(resumedRow.querySelector(".sessionWorkingDot .workingDot")).not.toBeNull();

    act(() => publishWork(server, { ...runningWork, state: "done", finishedAt: Date.now() }));
    await waitFor(() => {
      const row = within(sunny).getByRole("button", {
        name: "Open Background research with Sunny",
      });
      expect(row.querySelector(".sessionWorkingDot")).toBeNull();
    });
  });

  it("follows work.changed while staying in the open origin chat and ignores non-working states", async () => {
    setViewport(false);
    const server = liveServer();

    const { store, user } = renderLive(server);
    const sunny = await screen.findByRole("region", { name: "Sunny" });
    await waitFor(() => expect(store.getState().decks?.bot_1?.loaded.works).toBe(true));

    await user.click(
      within(sunny).getByRole("button", { name: "Open Background research with Sunny" }),
    );
    await screen.findByRole("log", { name: "Background research with Sunny" });

    const work = makeWork("w_live", { state: "queued" });
    const nonWorking: ApiWorkV2[] = [
      { ...work, state: "queued" },
      { ...work, state: "paused" },
      { ...work, state: "needs_you", needs: "question" },
      { ...work, state: "running", needs: null, stalled: { reason: "no_run", since: Date.now() } },
      { ...work, state: "failed", finishedAt: Date.now() },
      { ...work, state: "stopped", finishedAt: Date.now() },
      { ...work, state: "done", finishedAt: Date.now() },
    ];

    for (const candidate of nonWorking) {
      act(() => publishWork(server, candidate));
      await waitFor(() =>
        expect(
          store.getState().decks?.bot_1?.works.find((item) => item.id === work.id)?.state,
        ).toBe(candidate.state),
      );
      const row = within(sunny).getByRole("button", {
        name: "Open Background research with Sunny",
      });
      expect(row.querySelector(".sessionWorkingDot")).toBeNull();
    }

    act(() =>
      publishWork(server, {
        ...work,
        state: "running",
        stalled: undefined,
        finishedAt: null,
        needs: null,
      }),
    );
    const workingRow = await within(sunny).findByRole("button", {
      name: "Open Background research with Sunny, working",
    });
    expect(workingRow.querySelector(".sessionWorkingDot .workingDot")).not.toBeNull();
    expect(screen.getByRole("log", { name: "Background research with Sunny" })).toBeTruthy();

    act(() =>
      publishWork(server, {
        ...work,
        state: "running",
        stalled: { reason: "no_run", since: Date.now() },
        finishedAt: null,
        needs: null,
      }),
    );
    await waitFor(() => {
      const row = within(sunny).getByRole("button", {
        name: "Open Background research with Sunny",
      });
      expect(row.querySelector(".sessionWorkingDot")).toBeNull();
    });
  });

  it("shows the Work-running chat in mobile Deck Chats and Jump to", async () => {
    setViewport(true);
    const server = liveServer();
    const mobileWork = makeWork("w_mobile");
    server.works = [mobileWork];

    const { store, user } = renderLive(server);
    const jumpButton = await screen.findByRole("button", { name: "Jump to" });
    await waitFor(() => expect(store.getState().decks?.bot_1?.loaded.works).toBe(true));

    await user.click(jumpButton);
    const sheet = await screen.findByRole("dialog", { name: "Jump to" });
    const jumpRow = within(sheet).getByRole("button", { name: /Background research.*Working/ });
    expect(jumpRow.querySelector(".wkStateBadge.is-running")).not.toBeNull();

    await user.click(within(sheet).getByRole("button", { name: "Close" }));
    act(() => store.openDeck("bot_1"));

    const chatsRegion = await screen.findByRole("region", { name: "Chats" });
    const chatButton = within(chatsRegion).getByText("Background research").closest("button");
    expect(chatButton).not.toBeNull();
    expect(chatButton?.querySelector(".dkChatWorking .workingDot")).not.toBeNull();
    expect(chatButton?.querySelector(".dkChatWorking")?.textContent).toContain("Working");

    act(() => publishWork(server, { ...mobileWork, state: "paused" }));
    await waitFor(() => {
      const row = within(chatsRegion).getByText("Background research").closest("button");
      expect(row?.querySelector(".dkChatWorking")).toBeNull();
    });
  });
});

describe("Work card in the open origin chat", () => {
  const cardWork = (overrides: Partial<ApiWorkV2> = {}) =>
    makeWork("w_card", { originSessionId: "s_new", ...overrides });
  const card = () => screen.queryByRole("article", { name: "Work: Audit checkout flow" });

  async function openChat(server: FakeLiveServer) {
    const { store } = renderLive(server);
    await screen.findByRole("log", { name: "Daily brief with Sunny" });
    await waitFor(() => expect(store.getState().decks?.bot_1?.loaded.works).toBe(true));
    return store;
  }

  for (const mobile of [false, true]) {
    it(`shows a Work whose event never came once the connection is back (${mobile ? "mobile" : "desktop"})`, async () => {
      setViewport(mobile);
      const server = liveServer();
      await openChat(server);
      act(() => server.simulateDisconnect("bot_1"));
      server.works.push(cardWork());
      expect(card()).toBeNull();
      act(() => server.simulateReconnect("bot_1"));
      await waitFor(() => expect(card()).not.toBeNull());
    });
  }

  it("reads the list again with the chat after a failed read", async () => {
    const server = liveServer();
    const store = await openChat(server);
    const failing = vi.spyOn(server, "listWorks").mockRejectedValue(new Error("offline"));
    await act(() => store.loadWorks("bot_1"));
    expect(store.getState().decks?.bot_1?.failed.works).toBe(true);
    failing.mockRestore();
    server.works.push(cardWork());
    act(() => store.selectSession("s_mid"));
    await waitFor(() => expect(store.getState().decks?.bot_1?.works).toHaveLength(1));
  });

  it("reconnect retries a failed Works read once without reloading chat history", async () => {
    const server = liveServer();
    const store = await openChat(server);
    const failing = vi.spyOn(server, "listWorks").mockRejectedValueOnce(new Error("offline"));
    await act(() => store.loadWorks("bot_1"));
    expect(store.getState().decks?.bot_1?.failed.works).toBe(true);
    failing.mockRestore();

    let release!: () => void;
    server.holdDeckReads = new Promise<void>((resolve) => {
      release = resolve;
    });
    let histories = 0;
    server.beforeHistory = () => {
      histories += 1;
    };
    const before = server.calls.filter((call) => call.method === "listWorks").length;
    act(() => server.simulateReconnect("bot_1"));
    await waitFor(
      () => server.calls.filter((call) => call.method === "listWorks").length - before === 1,
    );
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // v2 reconnect replays events by cursor: Works are refreshed, history is not.
    expect(histories).toBe(0);
    expect(server.calls.filter((call) => call.method === "listWorks").length - before).toBe(1);
    expect(store.getState().decks?.bot_1?.failed.works).toBe(false);
  });

  for (const mobile of [false, true]) {
    it(`shows the Work card while streaming when start_work finishes even if work.changed was missed (${mobile ? "mobile" : "desktop"})`, async () => {
      setViewport(mobile);
      const server = liveServer();
      server.config.autoReply = false;
      const store = await openChat(server);

      act(() => {
        server.emit("bot_1", {
          type: "run.started",
          sessionId: "s_new",
          run: {
            id: "run_live",
            botId: "bot_1",
            sourceSessionId: "s_new",
            sessionTitle: "Daily brief",
            status: "running",
            paused: false,
            startedAt: Date.now(),
          },
        });
        server.emit("bot_1", {
          type: "run.delta",
          sessionId: "s_new",
          runId: "run_live",
          text: "Starting a background Work for you…",
        });
      });

      // Server commits the Work and emits run.tool finished, while work.changed is missed on the open stream.
      server.works.push(cardWork({ originRunId: "run_live" }));
      act(() => {
        server.emit("bot_1", {
          type: "run.tool",
          sessionId: "s_new",
          runId: "run_live",
          toolName: "start_work",
          status: "finished",
        });
      });

      await waitFor(() => expect(card()).not.toBeNull());
      expect(store.getState().sessions.find((s) => s.id === "s_new")?.run?.id).toBe("run_live");
    });
  }

  it("re-reads Works when the lightweight watchdog reconciles an open chat whose live events stopped", async () => {
    const server = liveServer();
    server.config.autoReply = false;
    const store = await openChat(server);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => {
        store.sendMessage("Audit checkout flow", "s_new");
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(store.getState().sessions.find((s) => s.id === "s_new")?.run).not.toBeNull();
      const runId = store.getState().sessions.find((s) => s.id === "s_new")!.run!.id;
      server.runStatesSnapshot = {
        at: 1,
        bots: [
          {
            botId: "bot_1",
            activeRuns: [{ sessionId: "s_new", runId }],
            worksVersion: "1:aa",
          },
        ],
      };
      const historiesBefore = server.calls.filter(
        (call) => call.method === "getHistory" && call.args[1] === "s_new",
      ).length;
      // First 30 s watchdog tick is consistent: baseline Works fingerprint only.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(server.calls.some((call) => call.method === "getRunStates")).toBe(true);
      expect(
        server.calls.filter((call) => call.method === "getHistory" && call.args[1] === "s_new").length,
      ).toBe(historiesBefore);

      // Live events stop arriving while the socket stays open: server finishes the reply and creates the Work.
      server.activeRuns.delete("s_new");
      server.messages.set("s_new", [
        ...(server.messages.get("s_new") ?? []),
        {
          id: "msg_reply_1",
          sessionId: "s_new",
          role: "assistant",
          text: "I started a Work to audit the checkout flow.",
          runId,
          createdAt: Date.now(),
        },
      ]);
      server.works.push(cardWork({ originRunId: runId }));
      server.runStatesSnapshot = {
        at: 2,
        bots: [{ botId: "bot_1", activeRuns: [], worksVersion: "2:bb" }],
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByText("I started a Work to audit the checkout flow.")).toBeTruthy();
      expect(card()).not.toBeNull();
      expect(
        server.calls.filter((call) => call.method === "getHistory" && call.args[1] === "s_new").length,
      ).toBe(historiesBefore + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a failed boot Works read once the stream finishes opening without switching chats", async () => {
    const server = liveServer();
    server.works.push(cardWork());
    let failOnce = true;
    const origListWorks = server.listWorks.bind(server);
    vi.spyOn(server, "listWorks").mockImplementation(async (botId) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient boot failure");
      }
      return origListWorks(botId);
    });

    // Hold the initial stream's "open" until after boot's listWorks has failed.
    let openStream!: () => void;
    const origConnect = server.connectStream.bind(server);
    vi.spyOn(server, "connectStream").mockImplementation((getCursors, handlers) => {
      let openCalled = false;
      openStream = () => {
        if (!openCalled) {
          openCalled = true;
          handlers.onStatus("open");
        }
      };
      return origConnect(getCursors, {
        ...handlers,
        onStatus: (status) => {
          if (status !== "open") handlers.onStatus(status);
        },
      });
    });

    const { store } = renderLive(server);
    await screen.findByRole("log", { name: "Daily brief with Sunny" });
    await waitFor(() => expect(store.getState().decks?.bot_1?.failed.works).toBe(true));
    expect(card()).toBeNull();

    act(() => openStream());
    await waitFor(() => expect(card()).not.toBeNull());
    expect(store.getState().decks?.bot_1?.failed.works).toBe(false);
  });

  it("reconciles Works when the initial stream attempt closes before opening and succeeds on retry", async () => {
    const server = liveServer();
    let emitStatus!: (status: "connecting" | "open" | "closed") => void;
    const origConnect = server.connectStream.bind(server);
    vi.spyOn(server, "connectStream").mockImplementation((getCursors, handlers) => {
      emitStatus = (status) => handlers.onStatus(status);
      return origConnect(getCursors, {
        ...handlers,
        onStatus: (status) => {
          if (status !== "open") handlers.onStatus(status);
        },
      });
    });

    const { store } = renderLive(server);
    await screen.findByRole("log", { name: "Daily brief with Sunny" });
    await waitFor(() => expect(store.getState().decks?.bot_1?.loaded.works).toBe(true));

    // Initial connect drops before ever reaching "open"; Work starts while stream is down (no event).
    act(() => emitStatus("closed"));
    server.works.push(cardWork());
    expect(card()).toBeNull();

    // Retry reaches "open" for the first time.
    act(() => emitStatus("open"));
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("scrolls a followed chat to the bottom when a live Work card arrives", async () => {
    const server = liveServer();
    await openChat(server);
    const log = screen.getByRole("log", { name: "Daily brief with Sunny" });
    let scrollHeight = 400;
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(log, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    log.scrollTop = 0;

    // A live Work card arrives and grows the thread below the fold.
    scrollHeight = 620;
    act(() => publishWork(server, cardWork()));
    await waitFor(() => expect(card()).not.toBeNull());
    await waitFor(() => expect(log.scrollTop).toBe(620));
  });
});
