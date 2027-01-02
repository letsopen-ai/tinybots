import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  ApiApproval,
  ApiInboxItem,
  ApiMachine,
  ApiOutputItem,
  ApiRoutine,
  ApiSecretRequest,
  ApiWorkV2,
} from "@tinybots/protocol";
import App from "../src/App";
import { deckStatus } from "../src/components/deck/Deck";
import { LiveApiError } from "../src/lib/live";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];
const realMatchMedia = window.matchMedia;
let phone = false;

beforeEach(() => {
  phone = false;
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
  cleanup();
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: realMatchMedia,
  });
});

function workServer(): FakeLiveServer {
  const server = new FakeLiveServer();
  server.connections[0] = {
    ...server.connections[0]!,
    status: "ready",
    config: { gatewayId: "gw", modelId: "gpt-5" },
  };
  server.bots.push({
    id: "bot_1",
    name: "Sunny",
    themeColor: "apricot",
    personality: "Fast helper",
    soul: "Be crisp.",
    modelConnectionId: "ai_gateway",
    modelId: "gpt-5",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    { id: "s_a", botId: "bot_1", title: "Release prep", lastOpenedAt: 20, createdAt: 1, updatedAt: 20 },
    { id: "s_b", botId: "bot_1", title: "Daily brief", lastOpenedAt: 10, createdAt: 1, updatedAt: 10 },
  ]);
  server.messages.set("s_a", [
    { id: "m_1", sessionId: "s_a", role: "user", text: "Audit the checkout module", createdAt: 100 },
  ]);
  server.messages.set("s_b", []);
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
    originSessionId: "s_a",
    originRunId: "run_origin_1",
    originCallId: "call_1",
    originMessageId: "m_1",
    routineId: null,
    occurrenceKey: null,
    threadSessionId: `wt_${id}`,
    state: "running",
    needs: null,
    whenDone: "continue",
    executor: "codex",
    executorLocked: false,
    targetMachineId: "m_1",
    targetCwd: "/repo",
    currentRunId: "run_w1",
    resultSummary: null,
    resultMessageId: null,
    toolRounds: 5,
    chainDepth: 0,
    reportedAt: null,
    createdAt: now - 30_000,
    startedAt: now - 25_000,
    finishedAt: null,
    ...overrides,
  };
}

function makeSecretRequest(id: string, sessionId = "wt_w_secret"): ApiSecretRequest {
  const now = Date.now();
  return {
    id,
    botId: "bot_1",
    sessionId,
    runId: "run_sec_1",
    purpose: "Need Linear API key to create the follow-up ticket.",
    target: {
      kind: "connector",
      label: "Linear",
      url: "https://mcp.linear.app/mcp",
      origin: "https://mcp.linear.app",
      hostname: "mcp.linear.app",
      verified: true,
      sentAs: "API key · Bearer",
    },
    fields: [
      { key: "secret", label: "Linear API key", secret: true, optional: false, placeholder: "lin_api_…" },
    ],
    status: "pending",
    createdAt: now - 15_000,
    expiresAt: now + 3_600_000,
    resolvedAt: null,
    testedOk: null,
  };
}

async function openDeck(server: FakeLiveServer) {
  const store = createAppStore({ transport: server, storage: null });
  stores.push(store);
  const user = userEvent.setup();
  render(<App store={store} />);
  await screen.findByRole("log", { name: "Release prep with Sunny" });
  act(() => store.openDeck("bot_1"));
  await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
  return { store, user };
}

describe("Work on screen after an approval is answered", () => {
  /** One Work that waits only for an approval. Answers reach the server, events never come back. */
  function approvalServer() {
    const server = workServer();
    const approval: ApiApproval = {
      id: "apr_1",
      runId: "run_w1",
      botId: "bot_1",
      sessionId: "wt_w_apr",
      connectorId: "con_1",
      connectorName: "Notion",
      connectorHost: "notion.example",
      toolName: "create_page",
      arguments: { title: "Trip plan" },
      argsSummary: "Trip plan",
      status: "pending",
      decision: null,
      createdAt: Date.now() - 5_000,
      expiresAt: Date.now() + 3_600_000,
      resolvedAt: null,
    };
    server.requirePasskey = false;
    server.approvals.set(approval.id, approval);
    server.inbox = [
      {
        type: "approval",
        id: approval.id,
        botId: "bot_1",
        sessionId: approval.sessionId,
        sessionTitle: "Work: Plan trip",
        runId: approval.runId,
        toolName: approval.toolName,
        connectorName: approval.connectorName,
        createdAt: approval.createdAt,
        expiresAt: approval.expiresAt,
      } as ApiInboxItem,
    ];
    server.works = [makeWork("w_apr", { title: "Plan trip", state: "needs_you", needs: "approval" })];
    server.sessions.get("bot_1")!.push({
      id: "wt_w_apr",
      botId: "bot_1",
      title: "Work: Plan trip",
      kind: "work",
      lastOpenedAt: 5,
      createdAt: 1,
      updatedAt: 5,
    });
    server.messages.set("wt_w_apr", []);
    const settle = (decision: NonNullable<ApiApproval["decision"]>) => {
      const settled: ApiApproval = {
        ...approval,
        status: decision === "deny" ? "denied" : "approved",
        decision,
        resolvedAt: Date.now(),
      };
      server.approvals.set(approval.id, settled);
      server.works = [makeWork("w_apr", { title: "Plan trip" })];
      return { approval: { ...settled } };
    };
    server.decideApproval = async (_botId, _approvalId, decision) => settle(decision);
    return { server, settle };
  }

  const alreadyResolved = async (): Promise<never> => {
    throw new LiveApiError(409, "approval_already_resolved", "approval already resolved");
  };

  it.each([
    { name: "Allow", button: "Allow once", receipt: "Allowed once", elsewhere: false },
    { name: "Always allow", button: "Always allow", receipt: "Always allowed", elsewhere: false },
    { name: "Deny", button: "Deny", receipt: "Denied", elsewhere: false },
    { name: "an answer given elsewhere", button: "Deny", receipt: "Allowed once", elsewhere: true },
  ])(
    "moves the Inbox, the Deck row and the chat card on after $name",
    async ({ button, receipt, elsewhere }) => {
      const { server, settle } = approvalServer();
      const { store, user } = await openDeck(server);
      await act(async () => void (await store.loadPasskeys()));
      const inbox = screen.getByRole("region", { name: "Inbox" });
      const workBox = screen.getByRole("region", { name: "Work" });
      expect(await within(workBox).findByText("Needs approval")).toBeTruthy();
      const answer = await within(inbox).findByRole("button", { name: button });
      if (elsewhere) {
        settle("allow_once");
        server.decideApproval = alreadyResolved;
      }

      await user.click(answer);
      expect(await within(inbox).findByText(receipt)).toBeTruthy();
      expect(within(inbox).queryByRole("button", { name: "Allow once" })).toBeNull();
      expect(await within(workBox).findByText("Running")).toBeTruthy();
      expect(within(workBox).queryByText("Needs approval")).toBeNull();

      act(() => store.closeDeck());
      const card = await screen.findByRole("article", { name: "Work: Plan trip" });
      expect(within(card).getByText("Running")).toBeTruthy();
    },
  );

  it.each([false, true])("moves an open Work thread on (answered elsewhere: %s)", async (elsewhere) => {
    const { server, settle } = approvalServer();
    const { store } = await openDeck(server);
    act(() => store.openWorkThread("bot_1", "w_apr"));
    const dialog = await screen.findByRole("dialog", { name: "Plan trip" });
    expect(await within(dialog).findByText("Needs approval")).toBeTruthy();
    if (elsewhere) {
      settle("allow_once");
      server.decideApproval = alreadyResolved;
    }
    await act(async () => {
      expect(await store.decideApproval("bot_1", "apr_1", "deny")).toBeNull();
    });
    expect(await within(dialog).findByText("Running")).toBeTruthy();
    expect(within(dialog).queryByText("Needs approval")).toBeNull();
  });
});

describe("Deck Redesign & Real Work UI", () => {
  it("auto-collapses empty Inbox, hides empty Outputs, and places Computers below Scheduled & Learned", async () => {
    const server = workServer();
    await openDeck(server);

    const inbox = screen.getByRole("region", { name: "Inbox" });
    expect(inbox.className).toContain("isCollapsed");
    expect(within(inbox).getByText("Nothing needs you.")).toBeTruthy();

    // Outputs section is completely omitted when empty.
    expect(screen.queryByRole("region", { name: "Outputs" })).toBeNull();

    // Verify DOM order: Inbox -> Work -> Scheduled -> Learned -> Computers
    const sections = [...document.querySelectorAll(".dkGrid > section")].map((el) =>
      el.getAttribute("aria-label"),
    );
    expect(sections).toEqual(["Inbox", "Work", "Scheduled", "Learned", "Computers"]);
  });

  it("renders pending secret requests in Inbox with SecretCard and de-duplicates needs_you Work rows", async () => {
    const server = workServer();
    const secretReq = makeSecretRequest("sreq_1", "wt_w_sec");
    server.secretRequests.push(secretReq);
    server.inbox = [
      {
        type: "secret",
        id: secretReq.id,
        botId: "bot_1",
        sessionId: "wt_w_sec",
        sessionTitle: "File Linear issue",
        runId: secretReq.runId,
        createdAt: secretReq.createdAt,
        request: secretReq,
      } satisfies ApiInboxItem,
    ];
    server.works = [
      makeWork("w_sec", {
        title: "File Linear issue",
        threadSessionId: "wt_w_sec",
        state: "needs_you",
        needs: "secret",
        executor: "claude",
        switchedFrom: "codex",
      }),
    ];

    const { user } = await openDeck(server);

    const inbox = screen.getByRole("region", { name: "Inbox" });
    expect(inbox.className).not.toContain("isCollapsed");
    expect(within(inbox).getByRole("heading", { name: "Secret needed: Linear" })).toBeTruthy();
    expect(within(inbox).getByLabelText("Linear API key")).toBeTruthy();
    expect(within(inbox).getByRole("button", { name: "Open Work" })).toBeTruthy();

    const workBox = screen.getByRole("region", { name: "Work" });
    expect(within(workBox).getByText("File Linear issue")).toBeTruthy();
    expect(within(workBox).getByText("Needs secret")).toBeTruthy();
    expect(within(workBox).getByText("Claude")).toBeTruthy();
    expect(within(workBox).getByText("Switched from Codex")).toBeTruthy();
    // De-duplicated: shows "Handle in Inbox ↑" instead of Pause/Stop!
    expect(within(workBox).getByRole("button", { name: "Handle in Inbox ↑" })).toBeTruthy();
    expect(within(workBox).queryByRole("button", { name: /Pause File Linear issue/ })).toBeNull();

    // Cancel secret request removes it from Inbox cleanly.
    await user.click(within(inbox).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(inbox.className).toContain("isCollapsed"));
  });

  it("opens Work thread drawer, shows honest waitingBehind, Passkey warning, and sends next_step / Interrupt", async () => {
    const server = workServer();
    server.works = [makeWork("w_run_1", { title: "Refactor auth", executor: "codex", toolRounds: 7 })];
    server.sessions.get("bot_1")!.push({
      id: "wt_w_run_1",
      botId: "bot_1",
      title: "Work: Refactor auth",
      kind: "work",
      lastOpenedAt: 30,
      createdAt: 1,
      updatedAt: 30,
    });
    server.messages.set("wt_w_run_1", [
      { id: "wm_1", sessionId: "wt_w_run_1", role: "assistant", text: "Inspected 4 auth routes.", createdAt: 200 },
    ]);
    server.nextWaitingBehind = "Codex on MacBook Pro, 42s so far";

    const { user } = await openDeck(server);

    const workBox = screen.getByRole("region", { name: "Work" });
    await user.click(within(workBox).getByRole("button", { name: /^Refactor auth/ }));

    const dialog = await screen.findByRole("dialog", { name: "Refactor auth" });
    expect(await within(dialog).findByText("Inspected 4 auth routes.")).toBeTruthy();
    expect(within(dialog).getByText(/Guidance is text only — never a Passkey approval/)).toBeTruthy();

    const field = within(dialog).getByLabelText("Guidance for Refactor auth");
    await user.type(field, "Skip legacy OAuth1");
    await user.click(within(dialog).getByRole("button", { name: "Send" }));

    expect(
      await within(dialog).findByText(/Waiting behind Codex on MacBook Pro, 42s so far/),
    ).toBeTruthy();

    await user.type(field, "Switch to token tests now");
    await user.click(within(dialog).getByRole("button", { name: "Interrupt" }));
    expect(
      await within(dialog).findByText(/Interrupted current step and restarted with your guidance/),
    ).toBeTruthy();
  });

  it("renders compact result cards in origin chat with View Work and Follow up", async () => {
    const server = workServer();
    server.works = [
      makeWork("w_done_1", {
        title: "Verify invoices",
        state: "done",
        executor: "cloud_pi",
        resultSummary: "All 14 invoice specs passed with zero regressions.",
        finishedAt: Date.now() - 5_000,
      }),
    ];

    const store = createAppStore({ transport: server, storage: null });
    stores.push(store);
    const user = userEvent.setup();
    render(<App store={store} />);

    const card = await screen.findByRole("article", { name: "Work: Verify invoices" });
    expect(within(card).getByText("Done")).toBeTruthy();
    expect(within(card).getByText("Cloud Pi")).toBeTruthy();
    expect(within(card).getByText(/All 14 invoice specs passed/)).toBeTruthy();

    await user.click(within(card).getByRole("button", { name: "Follow up" }));
    const dialog = await screen.findByRole("dialog", { name: "Verify invoices" });
    expect(within(dialog).getByLabelText("Guidance for Verify invoices")).toBeTruthy();
  });

  it("renders all completed Works for the active chat on desktop and excludes other chats' completed Works", async () => {
    const server = workServer();
    const now = Date.now();
    server.works = [
      makeWork("w_done_a", {
        title: "Verify invoices",
        state: "done",
        originSessionId: "s_a",
        finishedAt: now - 5_000,
      }),
      makeWork("w_failed_a", {
        title: "Sync ledger entries",
        state: "failed",
        originSessionId: "s_a",
        finishedAt: now - 2_000,
      }),
      makeWork("w_stopped_a", {
        title: "Export quarterly CSV",
        state: "stopped",
        originSessionId: "s_a",
        finishedAt: now - 10_000,
      }),
      makeWork("w_done_other", {
        title: "Summarize daily brief",
        state: "done",
        originSessionId: "s_b",
        finishedAt: now - 1_000,
      }),
    ];

    const store = createAppStore({ transport: server, storage: null });
    stores.push(store);
    render(<App store={store} />);

    expect(await screen.findByRole("article", { name: "Work: Verify invoices" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "Work: Sync ledger entries" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "Work: Export quarterly CSV" })).toBeTruthy();
    expect(screen.queryByRole("article", { name: "Work: Summarize daily brief" })).toBeNull();
  });

  it("shows a Work's target computer on its chat card, Deck row, and Work thread", async () => {
    const server = workServer();
    server.machines = [
      {
        id: "m_1",
        name: "Studio Mac",
        state: "active",
        platform: "macos",
        bots: null,
        toolsHash: null,
        tools: [],
        paused: false,
        nodeVersion: "0.2.0",
        online: true,
        lastSeen: Date.now(),
        createdAt: 1,
        updatedAt: 1,
      } as ApiMachine,
    ];
    server.works = [
      makeWork("w_machine", {
        title: "Pinned report",
        state: "running",
        targetMachineId: "m_1",
      }),
    ];

    const store = createAppStore({ transport: server, storage: null });
    stores.push(store);
    render(<App store={store} />);
    const card = await screen.findByRole("article", { name: "Work: Pinned report" });
    expect(within(card).getByText("Studio Mac")).toBeTruthy();

    act(() => store.openDeck("bot_1"));
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    const workBox = screen.getByRole("region", { name: "Work" });
    expect(within(workBox).getAllByText("Studio Mac").length).toBeGreaterThanOrEqual(1);

    act(() => store.openWorkThread("bot_1", "w_machine"));
    const dialog = await screen.findByRole("dialog", { name: "Pinned report" });
    expect(within(dialog).getByText("Studio Mac")).toBeTruthy();
  });

  it("keeps the Work title on its own row and the agent/computer meta on a separate row with full tooltips", async () => {
    const server = workServer();
    const longMachine = "cnie-macmini-kun-with-a-very-long-name";
    server.machines = [
      {
        id: "m_1",
        name: longMachine,
        state: "active",
        platform: "macos",
        bots: null,
        toolsHash: null,
        tools: [],
        paused: false,
        nodeVersion: "0.2.0",
        online: true,
        lastSeen: Date.now(),
        createdAt: 1,
        updatedAt: 1,
      } as ApiMachine,
    ];
    const longTitle = "Fix desktop viewport scrolling (whole page scrolls)";
    server.works = [
      makeWork("w_layout", {
        title: longTitle,
        state: "running",
        executor: "antigravity",
        targetMachineId: "m_1",
      }),
    ];

    const store = createAppStore({ transport: server, storage: null });
    stores.push(store);
    render(<App store={store} />);
    const card = await screen.findByRole("article", { name: `Work: ${longTitle}` });
    const state = within(card).getByText("Running");
    const title = within(card).getByText(longTitle);
    const executor = within(card).getByText("Antigravity");
    const machine = within(card).getByText(longMachine);
    const meta = card.querySelector(".wkCardMeta");

    // Status and title are their own rows: neither shares width with the meta facts.
    expect(state.parentElement?.className).toContain("wkCardHead");
    expect(title.parentElement?.className).toContain("wkCardHead");
    expect(meta).toBeTruthy();
    expect(meta?.contains(title)).toBe(false);
    expect(meta?.contains(state)).toBe(false);
    expect(meta?.contains(executor)).toBe(true);
    expect(meta?.contains(machine)).toBe(true);
    // Truncated meta keeps the full values in tooltips.
    expect(executor.getAttribute("title")).toBe("Agent: Antigravity");
    expect(machine.getAttribute("title")).toBe(`Computer: ${longMachine}`);
    // The agent carries its own tinted mark; the computer carries a laptop icon.
    expect(executor.parentElement?.className).toContain("wkMetaExec");
    expect(executor.parentElement?.className).toContain("is-antigravity");
    const agentLogo = executor.parentElement?.querySelector('svg[data-agent-logo="antigravity"]');
    expect(agentLogo?.getAttribute("width")).toBe("13");
    const computerIcon = machine.parentElement?.querySelector("svg.wkMetaIcon");
    expect(computerIcon?.getAttribute("width")).toBe("13");
  });

  it("renders conditional Outputs strip, Scheduled One-time/Routine + New/Manage, Learned Manage & click-to-chat", async () => {
    const server = workServer();
    const now = Date.now();
    server.outputs = [
      {
        type: "artifact",
        id: "art_1",
        botId: "bot_1",
        sessionId: "s_b",
        sessionTitle: "Daily brief",
        messageId: "m_9",
        kind: "mermaid",
        title: "Release flow",
        createdAt: now - 60_000,
      } satisfies ApiOutputItem,
    ];
    server.routines = [
      {
        id: "r_once",
        botId: "bot_1",
        name: "Ping QA",
        prompt: "Ping QA",
        schedule: { kind: "once", at: now + 3_600_000 },
        scheduleText: "once",
        timeZone: "UTC",
        enabled: true,
        nextRunAt: now + 3_600_000,
        lastRunAt: null,
        lastOutcome: null,
        lastReason: null,
        sessionId: "s_b",
        createdAt: 1,
      } as ApiRoutine,
    ];
    server.learned = [
      {
        type: "memory",
        id: "mem_1",
        botId: "bot_1",
        scope: "bot",
        text: "Prefers dark mode screenshots",
        at: now - 120_000,
        sessionId: "s_b",
        sessionTitle: "Daily brief",
      },
    ];

    const { store, user } = await openDeck(server);

    const outputs = screen.getByRole("region", { name: "Outputs" });
    expect(within(outputs).getByText("Release flow")).toBeTruthy();
    expect(within(outputs).getByText("Diagram")).toBeTruthy();

    const scheduled = screen.getByRole("region", { name: "Scheduled" });
    expect(within(scheduled).getByText("One-time")).toBeTruthy();
    expect(within(scheduled).getByRole("button", { name: "+ New" })).toBeTruthy();
    expect(within(scheduled).getByRole("button", { name: "Manage" })).toBeTruthy();

    const learned = screen.getByRole("region", { name: "Learned" });
    expect(within(learned).getByRole("button", { name: "Manage" })).toBeTruthy();
    await user.click(
      within(learned).getByRole("button", { name: /^Prefers dark mode screenshots/ }),
    );
    expect(store.getState().deckOpen).toBe(false);
    expect(await screen.findByRole("log", { name: "Daily brief with Sunny" })).toBeTruthy();
  });

  it("always renders first-class Works and deckStatus without a workEnabled flag (and ignores legacy server fields)", async () => {
    const server = workServer();
    // Simulate an older server payload still carrying workEnabled: false.
    (server.bots[0] as Record<string, unknown>).workEnabled = false;
    server.works = [
      makeWork("w_active", { title: "Check billing logs", state: "running" }),
      makeWork("w_done", {
        title: "Verify backups",
        state: "done",
        resultSummary: "Backups verified.",
        finishedAt: Date.now() - 10_000,
      }),
    ];

    const { store } = await openDeck(server);
    const bot = store.getState().bots[0]!;
    expect("workEnabled" in bot).toBe(false);

    const workBox = screen.getByRole("region", { name: "Work" });
    expect(within(workBox).getByText("Check billing logs")).toBeTruthy();
    expect(within(workBox).getByText("Verify backups")).toBeTruthy();
    expect(within(workBox).queryByRole("button", { name: "Turn on" })).toBeNull();
    expect(deckStatus(store.getState(), bot)).toEqual({
      text: "Working on Check billing logs",
      working: true,
      mode: "working",
    });
    expect(screen.getByText("Working on Check billing logs")).toBeTruthy();
  });

  it("shows token and cost caps in Bots -> Run limits with no Background Work switch", async () => {
    const server = workServer();
    const { user } = await openDeck(server);

    await user.click(screen.getByRole("button", { name: "Sunny’s settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Bots" });
    await user.click(
      within(within(dialog).getByRole("group", { name: "Sunny settings pages" })).getByRole(
        "button",
        { name: "Run limits" },
      ),
    );
    expect(within(dialog).getByLabelText("Per-run token cap")).toBeTruthy();
    expect(within(dialog).getByLabelText("Per-run cost cap in USD")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Save limits" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /Usage & budget/ })).toBeTruthy();
    expect(within(dialog).queryByRole("switch", { name: "Background Work" })).toBeNull();
    expect(within(dialog).queryByText("Background Work")).toBeNull();
  });

  it("shows upgraded mobile Chats with + New chat, working dot, and routine clock", async () => {
    phone = true;
    const server = workServer();
    server.routines = [
      {
        id: "r_daily",
        botId: "bot_1",
        name: "Daily brief",
        prompt: "Summary",
        schedule: { kind: "daily", time: "08:00" },
        scheduleText: "daily",
        timeZone: "UTC",
        enabled: true,
        nextRunAt: Date.now() + 3_600_000,
        lastRunAt: null,
        lastOutcome: null,
        lastReason: null,
        sessionId: "s_b",
        createdAt: 1,
      } as ApiRoutine,
    ];
    await openDeck(server);
    const chats = screen.getByRole("region", { name: "Chats" });
    expect(within(chats).getByRole("button", { name: "+ New chat" })).toBeTruthy();
    expect(within(chats).getByRole("img", { name: "Routine chat" })).toBeTruthy();
  });
});
