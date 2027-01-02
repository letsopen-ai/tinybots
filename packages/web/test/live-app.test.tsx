import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MAX_BOT_PERSONALITY_CHARS, MAX_BOT_SOUL_CHARS } from "@tinybots/protocol";
import App from "../src/App";
import { REPLY_ACTION } from "../src/lib/json-render";
import type { BotSettingsPage } from "../src/lib/api";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer, serverWithBot } from "./fake-live";

vi.mock("@simplewebauthn/browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/browser")>()),
  startAuthentication: vi.fn(async () => ({ id: "credential-id" })),
}));

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

function renderLive(server: FakeLiveServer, storage = memoryStorage()) {
  const store = createAppStore({ transport: server, storage });
  stores.push(store);
  const user = userEvent.setup();
  const view = render(<App store={store} />);
  return { store, user, ...view };
}

function dialog(name: string | RegExp): HTMLElement {
  return screen.getByRole("dialog", { name });
}

/** One page inside the Bots panel; the sheet is titled with the bot name. */
function openBotPage(
  store: AppStore,
  botId: string,
  _botName: string,
  page: BotSettingsPage,
): HTMLElement {
  act(() => store.openBots("bot", botId, page));
  return dialog("Bots");
}

/** Open an App settings page from the sidebar entry. */
async function openAppPage(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
): Promise<HTMLElement> {
  await user.click(screen.getByRole("button", { name: "App settings" }));
  await user.click(within(dialog("App settings")).getByRole("button", { name: label }));
  return dialog("App settings");
}

async function waitReady(): Promise<void> {
  await screen.findByRole("button", { name: "App settings" });
}

function stubClipboard() {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

describe("live app: sign-in, onboarding and chat", () => {
  it("shows the Card Studio sign-in page on 401", async () => {
    const server = new FakeLiveServer();
    server.config.auth401 = true;
    renderLive(server);
    await screen.findByText("Sign in to tinybots");
    expect(screen.getByText(/setup link.*invite link/i)).toBeTruthy();
    expect(screen.queryByText("Sunny")).toBeNull();
  });

  it("creates the first bot and chats with a streamed reply, then reloads history", async () => {
    const server = new FakeLiveServer();
    server.connections[0] = {
      ...server.connections[0]!,
      status: "ready",
      config: { gatewayId: "gw", modelId: "fake-model" },
    };
    const storage = memoryStorage();
    const first = renderLive(server, storage);
    await screen.findByText("Name your first bot");
    await first.user.type(screen.getByLabelText("Bot name"), "Sunny");
    await first.user.click(screen.getByRole("radio", { name: "Apricot" }));
    await first.user.click(screen.getByRole("button", { name: "Create bot" }));

    await screen.findByRole("log", { name: "New chat with Sunny" });
    const input = screen.getByLabelText("Message") as HTMLInputElement;
    await first.user.type(input, "Hello from the browser");
    await first.user.click(screen.getByRole("button", { name: "Send message" }));

    await screen.findByText("Hello from the Hub.");
    expect(input.value).toBe("");
    expect(within(screen.getByRole("log")).getByText("Hello from the browser")).toBeTruthy();
    const sendCall = server.calls.find((call) => call.method === "sendMessage")!;
    acceptSendCall(sendCall);
    expect(server.bots[0]?.name).toBe("Sunny");

    first.unmount();
    const reloaded = renderLive(server, storage);
    await reloaded.store.getState();
    await screen.findByText("Hello from the Hub.");
    expect(within(screen.getByRole("log")).getByText("Hello from the browser")).toBeTruthy();
  });

  function acceptSendCall(call: { args: unknown[] }): void {
    const body = call.args[2] as { text: string; clientId?: string; timeZone?: string };
    expect(body.text).toBe("Hello from the browser");
    expect(body.clientId).toBeTruthy();
    expect(body.timeZone).toBeTruthy();
  }

  it("does not create a bot on AI Gateway when the AI binding disappears while the create form is open", async () => {
    const server = new FakeLiveServer();
    server.config.gatewayAvailable = true;
    const { store, user } = renderLive(server);
    await screen.findByText("Name your first bot");
    expect(screen.getByRole("button", { name: "Cloudflare AI Gateway" })).toBeTruthy();

    server.config.gatewayAvailable = false;
    act(() => store.refresh());
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Cloudflare AI Gateway" })).toBeNull(),
    );

    await user.type(screen.getByLabelText("Bot name"), "Sunny");
    await user.click(screen.getByRole("button", { name: "Create bot" }));
    const create = server.calls.find((call) => call.method === "createBot");
    expect(create).toBeTruthy();
    expect(
      (create!.args[0] as { modelConnectionId?: string }).modelConnectionId,
    ).toBe("chatgpt_legacy");
  });

  it.each(["live", "history"])("continues a %s budget notice in the same chat", async (path) => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    const outcome = {
      status: "notice", text: "Turn paused", action: { label: "继续", message: "继续" },
    } as const;
    if (path === "history") {
      server.messages.set(session.id, [{
        id: "old", sessionId: session.id, role: "user", runId: "old-run",
        text: "Original request", createdAt: 1, outcome,
      }]);
    }
    const { user, store } = renderLive(server);
    await waitReady();
    if (path === "live") {
      act(() => store.sendMessage("Original request", session.id));
      await waitFor(() => expect(server.activeRuns.has(session.id)).toBe(true));
      const run = server.activeRuns.get(session.id)!;
      server.emit("bot_1", { type: "run.finished", sessionId: session.id, runId: run.id, status: "done", outcome });
      server.activeRuns.delete(session.id);
    }
    await screen.findByText("Turn paused");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(screen.getByRole("button", { name: outcome.action.label }));
    await waitFor(() => {
      const sent = server.calls.filter(call => call.method === "sendMessage").at(-1);
      expect(sent?.args[1]).toBe(session.id);
      expect(sent?.args[2]).toMatchObject({ text: outcome.action.message });
    });
  });

  it.each(["live", "history"])(
    "keeps the /5 budget quiet, hints only near the limit, and folds final usage under the reply (%s)",
    async (path) => {
      const { server, session } = serverWithBot();
      server.config.autoReply = false;
      const finalToolUse = { used: 5, limit: 5 };
      if (path === "history") {
        server.messages.set(session.id, [
          {
            id: "u1", sessionId: session.id, role: "user", runId: "old-run",
            text: "Do work", createdAt: 1,
          },
          {
            id: "a1", sessionId: session.id, role: "assistant", runId: "old-run",
            text: "Wrapped up after checking.", toolUse: finalToolUse, createdAt: 2,
          },
        ]);
      }
      const { store, user } = renderLive(server);
      await waitReady();
      if (path === "live") {
        act(() => store.sendMessage("Do work", session.id));
        await waitFor(() => expect(server.activeRuns.has(session.id)).toBe(true));
        const run = server.activeRuns.get(session.id)!;
        // Plenty of budget left: the counter is not shown at all.
        server.emit("bot_1", {
          type: "run.tool",
          sessionId: session.id,
          runId: run.id,
          toolName: "fs_read",
          status: "started",
          toolUse: { used: 2, limit: 5 },
        });
        await waitFor(() => expect(store.getState().sessions.find((candidate) => candidate.id === session.id)?.run?.toolUse).toEqual({ used: 2, limit: 5 }));
        expect(screen.queryByText(/Tool calls/)).toBeNull();
        expect(screen.queryByText(/\/5/)).toBeNull();

        // One call left: a restrained hint appears, with the full count in its tooltip.
        server.emit("bot_1", {
          type: "run.tool",
          sessionId: session.id,
          runId: run.id,
          toolName: "fs_read",
          status: "started",
          toolUse: { used: 4, limit: 5 },
        });
        await screen.findByText("1 tool call left");
        expect(screen.getByTitle("Tool calls: 4/5")).toBeTruthy();

        server.emit("bot_1", {
          type: "run.finished",
          sessionId: session.id,
          runId: run.id,
          status: "done",
          text: "Wrapped up after checking.",
          toolUse: finalToolUse,
          message: {
            id: "a_live",
            sessionId: session.id,
            role: "assistant",
            text: "Wrapped up after checking.",
            runId: run.id,
            toolUse: finalToolUse,
            createdAt: Date.now(),
          },
        });
        server.activeRuns.delete(session.id);
      }
      await screen.findByText("Wrapped up after checking.");
      expect(screen.queryByText(/工具调用上限/)).toBeNull();
      expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
      // Final metadata is collapsed: only the count and the spent-budget hint show.
      const toggle = await screen.findByRole("button", {
        name: "5 tools · tool budget used up",
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByText("Tool calls: 5/5")).toBeNull();
      expect(toggle.textContent).not.toContain("/5");

      await user.click(toggle);
      await screen.findByText("Tool calls: 5/5");
      expect(toggle.getAttribute("aria-expanded")).toBe("true");

      await user.click(toggle);
      expect(screen.queryByText("Tool calls: 5/5")).toBeNull();
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
    },
  );

  it.each(["live", "history"])(
    "hides legacy tool-call limit notices when the same run already has a visible assistant reply (%s)",
    async (path) => {
      const { server, session } = serverWithBot();
      server.config.autoReply = false;
      const finalToolUse = { used: 5, limit: 5 };
      const outcome = {
        status: "notice",
        text: "这次对话已达到工具调用上限（5/5），任务可能尚未完成。",
        action: { label: "继续", message: "继续" },
      } as const;
      if (path === "history") {
        server.messages.set(session.id, [
          {
            id: "u_legacy", sessionId: session.id, role: "user", runId: "legacy-run",
            text: "Log issue", createdAt: 1, outcome,
          },
          {
            id: "a_legacy", sessionId: session.id, role: "assistant", runId: "legacy-run",
            text: "已记录为 #359。", toolUse: finalToolUse, createdAt: 2,
          },
        ]);
      }
      const { store } = renderLive(server);
      await waitReady();
      if (path === "live") {
        act(() => store.sendMessage("Log issue", session.id));
        await waitFor(() => expect(server.activeRuns.has(session.id)).toBe(true));
        const run = server.activeRuns.get(session.id)!;
        server.emit("bot_1", {
          type: "run.finished",
          sessionId: session.id,
          runId: run.id,
          status: "done",
          text: "已记录为 #359。",
          toolUse: finalToolUse,
          outcome,
          message: {
            id: "a_legacy_live",
            sessionId: session.id,
            role: "assistant",
            text: "已记录为 #359。",
            runId: run.id,
            toolUse: finalToolUse,
            createdAt: Date.now(),
          },
        });
        server.activeRuns.delete(session.id);
      }
      await screen.findByText("已记录为 #359。");
      expect(screen.queryByText(outcome.text)).toBeNull();
      expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
      // Server state is not mutated — only rendering suppresses the stale notice.
      const storedUser = store
        .getState()
        .sessions.find((candidate) => candidate.id === session.id)
        ?.messages.find((candidate) => candidate.role === "user");
      expect(storedUser?.outcome).toEqual(outcome);
    },
  );

  it.each(["live", "history"])(
    "shows tool-call limit notice with Continue when the run has no visible assistant reply (%s)",
    async (path) => {
      const { server, session } = serverWithBot();
      server.config.autoReply = false;
      const outcome = {
        status: "notice",
        text: "这次对话已达到工具调用上限（5/5），任务可能尚未完成。",
        action: { label: "继续", message: "继续" },
      } as const;
      if (path === "history") {
        server.messages.set(session.id, [
          {
            id: "u_empty", sessionId: session.id, role: "user", runId: "empty-run",
            text: "Keep checking", createdAt: 1, outcome,
          },
        ]);
      }
      const { store, user } = renderLive(server);
      await waitReady();
      if (path === "live") {
        act(() => store.sendMessage("Keep checking", session.id));
        await waitFor(() => expect(server.activeRuns.has(session.id)).toBe(true));
        const run = server.activeRuns.get(session.id)!;
        server.emit("bot_1", {
          type: "run.finished",
          sessionId: session.id,
          runId: run.id,
          status: "done",
          toolUse: { used: 5, limit: 5 },
          outcome,
        });
        server.activeRuns.delete(session.id);
      }
      await screen.findByText(outcome.text);
      const continueBtn = screen.getByRole("button", { name: "继续" });
      await user.click(continueBtn);
      await waitFor(() => {
        const sent = server.calls.filter((call) => call.method === "sendMessage").at(-1);
        expect(sent?.args[1]).toBe(session.id);
        expect(sent?.args[2]).toMatchObject({ text: "继续" });
      });
    },
  );

  it.each(["live", "history"])(
    "keeps time-limit notices visible alongside a visible assistant reply (%s)",
    async (path) => {
      const { server, session } = serverWithBot();
      server.config.autoReply = false;
      const outcome = {
        status: "notice",
        text: "这次对话已达到时间上限，任务可能尚未完成。",
        action: { label: "继续", message: "继续" },
      } as const;
      if (path === "history") {
        server.messages.set(session.id, [
          {
            id: "u_time", sessionId: session.id, role: "user", runId: "time-run",
            text: "Long task", createdAt: 1, outcome,
          },
          {
            id: "a_time", sessionId: session.id, role: "assistant", runId: "time-run",
            text: "Partial progress before timeout.", createdAt: 2,
          },
        ]);
      }
      const { store } = renderLive(server);
      await waitReady();
      if (path === "live") {
        act(() => store.sendMessage("Long task", session.id));
        await waitFor(() => expect(server.activeRuns.has(session.id)).toBe(true));
        const run = server.activeRuns.get(session.id)!;
        server.emit("bot_1", {
          type: "run.finished",
          sessionId: session.id,
          runId: run.id,
          status: "done",
          text: "Partial progress before timeout.",
          outcome,
          message: {
            id: "a_time_live",
            sessionId: session.id,
            role: "assistant",
            text: "Partial progress before timeout.",
            runId: run.id,
            createdAt: Date.now(),
          },
        });
        server.activeRuns.delete(session.id);
      }
      await screen.findByText("Partial progress before timeout.");
      await screen.findByText(outcome.text);
      expect(screen.getByRole("button", { name: "继续" })).toBeTruthy();
    },
  );

  it("deduplicates legacy persisted tool-call limit notices across a flushed batch in history", async () => {
    const { server, session } = serverWithBot();
    server.config.autoReply = false;
    const outcome = {
      status: "notice",
      text: "这次对话已达到工具调用上限（5/5），任务可能尚未完成。",
      action: { label: "继续", message: "继续" },
    } as const;
    server.messages.set(session.id, [
      {
        id: "u_batch_1", sessionId: session.id, role: "user", runId: "batch-empty-run",
        text: "Queued one", createdAt: 1, outcome,
      },
      {
        id: "u_batch_2", sessionId: session.id, role: "user", runId: "batch-empty-run",
        text: "Queued two", createdAt: 2, outcome,
      },
    ]);
    const { user } = renderLive(server);
    await waitReady();
    await screen.findByText("Queued one");
    await screen.findByText("Queued two");
    expect(await screen.findAllByText(outcome.text)).toHaveLength(1);
    const continueButtons = screen.getAllByRole("button", { name: "继续" });
    expect(continueButtons).toHaveLength(1);
    await user.click(continueButtons[0]!);
    await waitFor(() => {
      const sent = server.calls.filter((call) => call.method === "sendMessage").at(-1);
      expect(sent?.args[1]).toBe(session.id);
      expect(sent?.args[2]).toMatchObject({ text: "继续" });
    });
  });

  it("renders interactive replies with clicks, failed and stopped outcomes with Try again", async () => {
    const { server, session } = serverWithBot();
    const spec = {
      root: "card",
      elements: {
        card: { type: "Card", props: { title: "Folder" }, children: ["action"] },
        action: {
          type: "ActionButton",
          props: { label: "Open folder" },
          children: [],
          on: { press: { action: REPLY_ACTION, params: { message: "Open my project folder" } } },
        },
      },
    };
    server.messages.set(session.id, [
      {
        id: "assistant_1",
        sessionId: session.id,
        role: "assistant",
        text: "Choose one:",
        rich: spec,
        createdAt: 2,
      },
    ]);
    server.config.autoReply = false;
    const { user } = renderLive(server);
    await waitReady();
    await screen.findByRole("button", { name: /^Open folder/ });
    await user.click(screen.getByRole("button", { name: /^Open folder/ }));
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "clickReply")).toBe(true),
    );
    const click = server.calls.find((call) => call.method === "clickReply")!;
    expect(click.args[2]).toBe("assistant_1");
    expect(click.args[3]).toBe("action");

    await screen.findByText("Open my project folder");
    const run = server.activeRuns.get(session.id)!;
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: session.id,
      runId: run.id,
      status: "failed",
      text: "The model connection rejected the key.",
    });
    server.activeRuns.delete(session.id);
    await screen.findByText("The model connection rejected the key.");
    const retry = screen.getByRole("button", { name: "Try again" });
    await user.click(retry);
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage").length).toBe(2),
    );
  });

  it("renders the visible raw-JSON fallback from stored history", async () => {
    const { server, session } = serverWithBot();
    const raw = '{"op":"add","path":"/elements/card","value":{"type":"Missing"}}';
    server.messages.set(session.id, [
      {
        id: "assistant_fallback",
        sessionId: session.id,
        role: "assistant",
        text: "Intro prose.\n\nNote after the card.",
        richFallback: { raw, reason: "unknown component type: Missing" },
        createdAt: 2,
      },
    ]);
    const { user } = renderLive(server);
    await waitReady();
    await screen.findByText(/Intro prose\./);
    await screen.findByText(/Note after the card\./);
    expect(screen.getByText("Couldn't draw this card.")).toBeTruthy();
    expect(screen.queryByText(raw)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show raw JSON" }));
    expect(screen.getByText(raw)).toBeTruthy();
  });

  it("retries a failed bubble and opens the right model settings from blocked results", async () => {
    const { server } = serverWithBot();
    server.config.failSend = true;
    const { user } = renderLive(server);
    await waitReady();
    const input = screen.getByLabelText("Message") as HTMLInputElement;
    await user.type(input, "Remember my draft");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Network error");
    expect(input.value).toBe("");

    server.config.failSend = false;
    server.config.nextBlocked = {
      reason: "chatgpt_expired",
      message: "Your ChatGPT connection expired. Reconnect ChatGPT in Settings → Model, then send again.",
      recovery: "Open Model",
      nothingRan: true,
    };
    await user.click(screen.getByRole("button", { name: "Retry" }));
    const alert = await screen.findByRole("alert");
    // The new try takes the old problem away.
    expect(screen.queryByText(/Network error/)).toBeNull();
    expect(alert.textContent).toContain("Nothing ran");
    expect(input.value).toBe("");
    await user.click(within(alert).getByRole("button", { name: /Open Model/ }));
    await screen.findByRole("dialog", { name: "ChatGPT (Codex)" });
    expect(screen.getByRole("button", { name: "Connect ChatGPT" })).toBeTruthy();
    expect(screen.queryByLabelText("ChatGPT access token")).toBeNull();
  });
});

describe("live app: memory, model, devices and computers", () => {
  it("hides memory screens when routes return 404 and shows memory CRUD and receipts when available", async () => {
    const { server: hiddenServer } = serverWithBot();
    hiddenServer.config.memories404 = true;
    const hidden = renderLive(hiddenServer);
    await waitReady();
    await waitFor(() => expect(hidden.store.getState().memoriesAvailable).toBe(false));
    let sheet = openBotPage(hidden.store, "bot_1", "Sunny", "memory");
    expect(within(sheet).getByText("Memory is not available on this server yet.")).toBeTruthy();
    hidden.unmount();

    const { server } = serverWithBot();
    server.memories.push({
      id: "mem_1",
      botId: "bot_1",
      scope: "bot",
      kind: "preference",
      text: "Prefers nonstop flights.",
      sourceSessionId: "sess_1",
      createdAt: 1,
      updatedAt: 1,
    });
    const { user, store } = renderLive(server);
    await waitReady();
    sheet = openBotPage(store, "bot_1", "Sunny", "memory");
    await within(sheet).findByText("Prefers nonstop flights.");
    await user.type(within(sheet).getByLabelText("New memory"), "Prefers aisle seats.");
    await user.click(within(sheet).getByRole("button", { name: "Save memory" }));
    await within(sheet).findByText("Memory saved.");
    expect(server.calls.some((call) => call.method === "createMemory")).toBe(true);
    await user.click(within(sheet).getByRole("button", { name: "Close" }));

    const now = Date.now();
    const memory = {
      id: "mem_2",
      botId: "bot_1",
      scope: "bot" as const,
      kind: "fact" as const,
      text: "Lives in Shanghai.",
      sourceSessionId: "sess_1",
      createdAt: now,
      updatedAt: now,
    };
    server.emit("bot_1", {
      type: "memory.changed",
      sessionId: "sess_1",
      runId: "run_x",
      messageId: "assistant_x",
      action: "saved",
      memory,
    });
    await screen.findByText(/Remembered:/);
    expect(screen.getByText(/Lives in Shanghai\./)).toBeTruthy();

    server.emit("bot_1", {
      type: "memory.changed",
      sessionId: "",
      runId: "",
      action: "saved",
      memory: {
        id: "mem_user",
        botId: "bot_1",
        scope: "bot",
        kind: "fact",
        text: "Added from settings.",
        sourceSessionId: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    await screen.findByText(/Added from settings\./);
    expect(screen.getAllByRole("button", { name: "Undo" }).length).toBeGreaterThan(0);
  });

  it("edits a bot's soul and shows its memories separately from shared memories", async () => {
    const { server } = serverWithBot();
    server.memories.push(
      {
        id: "mem_shared",
        botId: null,
        scope: "global",
        kind: "convention",
        text: "Shared convention: use metric units.",
        sourceSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "mem_sunny",
        botId: "bot_1",
        scope: "bot",
        kind: "preference",
        text: "Sunny remembers window seats.",
        sourceSessionId: "sess_1",
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: "mem_other",
        botId: "bot_other",
        scope: "bot",
        kind: "fact",
        text: "Other bot private memory.",
        sourceSessionId: null,
        createdAt: 3,
        updatedAt: 3,
      },
    );
    const { user, store } = renderLive(server);
    await waitReady();
    let sheet = openBotPage(store, "bot_1", "Sunny", "identity");
    const soulEditor = within(sheet).getByLabelText("Soul instructions") as HTMLTextAreaElement;
    expect(soulEditor.value).toBe("You are Sunny, a helpful personal assistant.");
    await user.clear(soulEditor);
    await user.type(soulEditor, "You are Sunny, a calm travel planner.");
    const personality = within(sheet).getByLabelText("Bot personality");
    await user.clear(personality);
    await user.type(personality, "Calm and organised");
    await user.click(within(sheet).getByRole("button", { name: "Save changes" }));
    await within(sheet).findByText("Identity saved.");
    const patch = server.calls.filter((call) => call.method === "updateBot").at(-1)!;
    expect(patch.args[1]).toMatchObject({
      personality: "Calm and organised",
      soul: "You are Sunny, a calm travel planner.",
    });
    expect(store.getState().bots[0]?.soul).toBe("You are Sunny, a calm travel planner.");

    act(() => store.expandBotsBot("bot_1", "memory"));
    sheet = dialog("Bots");
    await within(sheet).findByText("Memories for Sunny");
    expect(within(sheet).getByText("Shared with all bots", { selector: "h3" })).toBeTruthy();
    expect(within(sheet).getByText("Sunny remembers window seats.")).toBeTruthy();
    expect(within(sheet).getByText("Shared convention: use metric units.")).toBeTruthy();
    expect(within(sheet).queryByText("Other bot private memory.")).toBeNull();
  });

  it("clamps soul and personality by Unicode code points", async () => {
    const { server } = serverWithBot();
    const { user, store } = renderLive(server);
    await waitReady();
    const sheet = openBotPage(store, "bot_1", "Sunny", "identity");
    const soulEditor = within(sheet).getByLabelText("Soul instructions") as HTMLTextAreaElement;
    fireEvent.change(soulEditor, { target: { value: "😀".repeat(MAX_BOT_SOUL_CHARS + 1) } });
    expect([...soulEditor.value].length).toBe(MAX_BOT_SOUL_CHARS);
    expect(soulEditor.value.length).toBe(MAX_BOT_SOUL_CHARS * 2);
    const personality = within(sheet).getByLabelText("Bot personality") as HTMLInputElement;
    fireEvent.change(personality, { target: { value: "😀".repeat(MAX_BOT_PERSONALITY_CHARS + 1) } });
    expect([...personality.value].length).toBe(MAX_BOT_PERSONALITY_CHARS);
    expect(personality.value.length).toBe(MAX_BOT_PERSONALITY_CHARS * 2);
  });

  it("saves real model settings with readable results and never shows saved tokens or asks for CUSTOM_API_KEY", async () => {
    const { server } = serverWithBot();
    const { user, store } = renderLive(server);
    await waitReady();
    let sheet = openBotPage(store, "bot_1", "Sunny", "model");
    expect(within(sheet).getByLabelText("Connections for Sunny")).toBeTruthy();
    act(() => store.openAppSettings("providers"));
    sheet = dialog("App settings");
    await user.click(within(sheet).getByRole("button", { name: /^Custom OpenAI-compatible API/ }));
    let cloud = dialog("Custom OpenAI-compatible API");
    expect(cloud.textContent).toContain("CUSTOM_API_KEY");
    expect(cloud.textContent).toContain("Worker secret");
    expect(within(cloud).queryByLabelText(/API key/i)).toBeNull();
    await user.type(within(cloud).getByLabelText("Base endpoint URL"), "https://llm.example.com/v1");
    await user.type(within(cloud).getByLabelText("Custom model ID"), "model-x");
    await user.click(within(cloud).getByRole("button", { name: "Save custom API" }));
    await within(cloud).findByText(/Saved\. Settings stored/);
    expect(server.connections[2]?.status).toBe("key_stored");
    await user.click(within(cloud).getByRole("button", { name: "Back" }));

    sheet = dialog("App settings");
    await user.click(within(sheet).getByRole("button", { name: /^ChatGPT \(Codex\)/ }));
    cloud = dialog("ChatGPT (Codex)");
    expect(within(cloud).queryByLabelText("ChatGPT access token")).toBeNull();
    expect(within(cloud).queryByLabelText("ChatGPT refresh token")).toBeNull();
    server.chatGptDevicePolls = [
      {
        status: "connected",
        connection: {
          ...server.connections[1]!,
          status: "connected",
          hasSecret: true,
          config: { modelId: "gpt-6.2-sol", accountId: "acct_device" },
          updatedAt: Date.now(),
        },
      },
    ];
    await user.click(within(cloud).getByRole("button", { name: "Connect ChatGPT" }));
    expect(within(cloud).getByLabelText("ChatGPT sign-in code").textContent).toBe("ABCD-EFGH");
    const signInLink = within(cloud).getByRole("link", { name: "Open ChatGPT sign-in" });
    expect(signInLink.getAttribute("href")).toBe("https://auth.openai.com/codex/device");
    expect(signInLink.getAttribute("target")).toBe("_blank");
    expect(cloud.textContent).toContain("Waiting for you to finish signing in");
    await within(cloud).findByText(/Connected\. The ChatGPT token is saved encrypted/, {}, { timeout: 6000 });
    expect(cloud.textContent).toContain("token hidden");
    expect(server.calls.some((call) => call.method === "startChatGptDeviceLogin")).toBe(true);
    expect(server.calls.some((call) => call.method === "getChatGptDeviceLoginStatus")).toBe(true);
    expect(server.calls.some((call) => call.method === "putConnection" && call.args[0] === "chatgpt_legacy")).toBe(false);
  });

  it("manages devices, invite links and sign out", async () => {
    const { server } = serverWithBot();
    server.devices = [
      { id: "dev_1", label: "Phone", createdAt: 1, lastSeenAt: 2, revokedAt: null, current: true },
      { id: "dev_2", label: "Laptop", createdAt: 1, lastSeenAt: 2, revokedAt: null, current: false },
    ];
    const { user } = renderLive(server);
    await waitReady();
    const sheet = await openAppPage(user, "Sign-in & security");
    await within(sheet).findByText("Phone");
    expect(within(sheet).getByText("Laptop")).toBeTruthy();
    await user.click(within(sheet).getByRole("button", { name: "Create invite link" }));
    await within(sheet).findByText(/\/invite#invite-code/);
    expect(within(sheet).getByRole("button", { name: "Copy link" })).toBeTruthy();
    const laptop = within(sheet).getByText("Laptop").closest(".item") as HTMLElement;
    await user.click(within(laptop).getByRole("button", { name: "Remove" }));
    const confirm = await screen.findByRole("dialog", { name: "Remove Laptop?" });
    expect(within(confirm).getByText("This device has no passkeys.")).toBeTruthy();
    await user.click(within(confirm).getByRole("button", { name: "Remove device" }));
    await waitFor(() => expect(server.calls.some((call) => call.method === "revokeDevice")).toBe(true));
    await user.click(within(sheet).getByRole("button", { name: "Sign out" }));
    await screen.findByText("Sign in to tinybots");
  });

  it("shows computers unavailable on 404 and lists, pairs and opens live machines otherwise", async () => {
    const { server: missing } = serverWithBot();
    missing.config.machines404 = true;
    const unavailable = renderLive(missing);
    await waitReady();
    let sheet = await openAppPage(unavailable.user, "Computers");
    expect(within(sheet).getByText(/Computers are not available on this server yet/)).toBeTruthy();
    expect(within(sheet).queryByRole("button", { name: "Add computer" })).toBeNull();
    unavailable.unmount();

    const { server } = serverWithBot();
    server.machines = [
      {
        id: "mac_1",
        name: "MacBook Pro",
        state: "active",
        platform: "macos",
        bots: null,
        toolsHash: null,
        tools: [
          { def: { name: "screen", inputSchema: {} }, kind: "screen", readonly: false },
          { def: { name: "files", inputSchema: {} }, kind: "fs", readonly: false },
        ],
        paused: false,
        nodeVersion: "0.1.0",
        online: true,
        lastSeen: Date.now(),
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const { user } = renderLive(server);
    await waitReady();
    sheet = await openAppPage(user, "Computers");
    expect(within(sheet).getByText("MacBook Pro")).toBeTruthy();
    expect(within(sheet).getByText(/Screen/)).toBeTruthy();
    await user.click(within(sheet).getByRole("button", { name: "Add computer" }));
    sheet = dialog("Add computer");
    expect(server.pairingCodeCalls).toBe(0);
    expect(within(sheet).getByText("Needs your passkey")).toBeTruthy();
    await user.click(within(sheet).getByRole("button", { name: "Show pairing code" }));
    const link = await within(sheet).findByText(/#pair=/);
    expect(link.textContent).toBe(`${window.location.origin}/#pair=K7M9-Q2X4-8RTV`);
    expect(within(sheet).getByText(/Valid for 10:00 · Code/)).toBeTruthy();
    expect(within(sheet).getByRole("button", { name: "Copy pairing link" })).toBeTruthy();
    expect(within(sheet).queryByRole("button", { name: "Copy Hub address" })).toBeNull();
    expect(within(sheet).queryByRole("button", { name: "Copy pairing code" })).toBeNull();
    expect(within(sheet).queryByRole("button", { name: "Simulate code entry" })).toBeNull();
    await user.click(within(sheet).getByRole("button", { name: "Close" }));

    await user.click(screen.getByRole("button", { name: "Computer, Sunny’s pick" }));
    await user.click(
      within(screen.getByRole("menu", { name: "Computer" })).getByRole("menuitemradio", {
        name: /^MacBook Pro/,
      }),
    );
    await waitFor(() =>
      expect(server.calls.some((call) => call.method === "updateBot")).toBe(true),
    );
    expect(screen.getByRole("button", { name: "Computer, MacBook Pro" })).toBeTruthy();
    sheet = await openAppPage(user, "Computers");
    await user.click(within(sheet).getByRole("button", { name: /MacBook Pro, Connected/ }));
    sheet = dialog("MacBook Pro");
    expect(within(sheet).getByRole("button", { name: "Save name" })).toBeTruthy();
    expect(within(sheet).getByRole("button", { name: "Remove computer" })).toBeTruthy();
    expect(within(sheet).queryByText("Manage agent access")).toBeNull();
    expect(within(sheet).queryByText("Machine notes")).toBeNull();
  });

  it("copies one pairing link from inside the field and shows the card after it is created", async () => {
    const { server } = serverWithBot();
    const { user } = renderLive(server);
    await waitReady();
    let sheet = await openAppPage(user, "Computers");
    await user.click(within(sheet).getByRole("button", { name: "Add computer" }));
    sheet = dialog("Add computer");
    expect(server.pairingCodeCalls).toBe(0);
    expect(within(sheet).getByText("Needs your passkey")).toBeTruthy();
    await user.click(within(sheet).getByRole("button", { name: "Show pairing code" }));
    const link = await within(sheet).findByText(/#pair=/);
    const writeText = stubClipboard();

    expect(within(sheet).queryByRole("button", { name: "Copy Hub address" })).toBeNull();
    expect(within(sheet).queryByRole("button", { name: "Copy pairing code" })).toBeNull();
    const addressField = link.closest(".hubAddressField") as HTMLElement;
    expect(addressField).toBeTruthy();
    const copyButton = within(addressField).getByRole("button", {
      name: "Copy pairing link",
    });
    expect(copyButton.textContent?.trim()).toBe("");
    await user.click(copyButton);
    expect(writeText).toHaveBeenLastCalledWith(
      `${window.location.origin}/#pair=K7M9-Q2X4-8RTV`,
    );
    expect(copyButton.textContent).toContain("Copied");
    expect(copyButton.querySelector("svg path")?.getAttribute("d")).toBe(
      "M4 12l5 5L20 6",
    );
  }, 10_000);

  it("polls computers and confirms clearly once the new computer connects", async () => {
    const { server } = serverWithBot();
    const { user, store } = renderLive(server);
    await waitReady();
    let sheet = await openAppPage(user, "Computers");
    await user.click(within(sheet).getByRole("button", { name: "Add computer" }));
    sheet = dialog("Add computer");
    await user.click(within(sheet).getByRole("button", { name: "Show pairing code" }));
    await within(sheet).findByText(/#pair=/);

    // The node POST /pair creates the machine first, then the Hub reports it
    // online only after the Ed25519 WebSocket handshake and status frame.
    server.machines = [
      {
        id: "mac_new",
        name: "MacBook Pro",
        state: "active",
        pairingId: "pair_1",
        platform: "macos",
        bots: null,
        toolsHash: null,
        tools: [],
        paused: false,
        nodeVersion: "0.1.0",
        online: false,
        lastSeen: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    // Wait for the real status polling timer in PairScreen to pick it up.
    await within(sheet).findByText("Paired with MacBook Pro. Waiting for it to connect…", undefined, {
      timeout: 5_000,
    });
    server.machines[0] = { ...server.machines[0]!, online: true, lastSeen: Date.now() };
    await within(sheet).findByText("MacBook Pro is connected.", undefined, { timeout: 5_000 });
    expect(within(sheet).getByText(/paired and online/)).toBeTruthy();
    await user.click(within(sheet).getByRole("button", { name: "Open MacBook Pro" }));
    expect(store.getState().pairing).toBeNull();
    sheet = dialog("MacBook Pro");
    expect(within(sheet).getByRole("button", { name: "Save name" })).toBeTruthy();
  }, 15_000);

  it("clears a connected pairing on Done and reopens with a fresh pairing link", async () => {
    const { server } = serverWithBot();
    const { user, store } = renderLive(server);
    await waitReady();
    let sheet = await openAppPage(user, "Computers");
    await user.click(within(sheet).getByRole("button", { name: "Add computer" }));
    sheet = dialog("Add computer");
    expect(server.pairingCodeCalls).toBe(0);
    await user.click(within(sheet).getByRole("button", { name: "Show pairing code" }));
    await within(sheet).findByText(/#pair=/);
    expect(server.pairingCodeCalls).toBe(1);

    server.machines = [
      {
        id: "mac_first",
        name: "MacBook Pro",
        state: "active",
        pairingId: "pair_1",
        platform: "macos",
        bots: null,
        toolsHash: null,
        tools: [],
        paused: false,
        nodeVersion: "0.1.0",
        online: true,
        lastSeen: Date.now(),
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    await store.loadMachines();
    await within(sheet).findByText("MacBook Pro is connected.");
    await user.click(within(sheet).getByRole("button", { name: "Done" }));
    expect(store.getState().pairing).toBeNull();

    sheet = await openAppPage(user, "Computers");
    await user.click(within(sheet).getByRole("button", { name: "Add computer" }));
    sheet = dialog("Add computer");
    expect(server.pairingCodeCalls).toBe(1);
    await user.click(within(sheet).getByRole("button", { name: "Show pairing code" }));
    await within(sheet).findByText(/#pair=/);
    expect(within(sheet).queryByText(/is connected/)).toBeNull();
    expect(store.getState().pairing?.pairingId).toBe("pair_2");
    expect(server.pairingCodeCalls).toBe(2);

    // A second computer can be added with the fresh pairing.
    server.machines.push({
      id: "mac_second",
      name: "Studio Mac",
      state: "active",
      pairingId: "pair_2",
      platform: "macos",
      bots: null,
      toolsHash: null,
      tools: [],
      paused: false,
      nodeVersion: "0.1.0",
      online: true,
      lastSeen: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await store.loadMachines();
    await within(sheet).findByText("Studio Mac is connected.");
  });

  it("scrolls to the newest message, goes to the bottom after sending, and follows streamed text unless scrolled up", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    server.messages.set("sess_1", [
      {
        id: "m1",
        sessionId: "sess_1",
        role: "user",
        text: "Earlier question",
        createdAt: 1,
      },
      {
        id: "m2",
        sessionId: "sess_1",
        role: "assistant",
        text: "Earlier answer",
        createdAt: 2,
      },
    ]);
    const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    const clientHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.id === "thread" ? 1000 : 100;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get() {
        return this.id === "thread" ? 400 : 100;
      },
    });
    try {
      const { user, store } = renderLive(server);
      await waitReady();
      const thread = screen.getByRole("log");
      await waitFor(() => expect(thread.scrollTop).toBe(1000));

      // Sending a new message forces the view to the bottom.
      const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
      await user.type(input, "New message");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(thread.scrollTop).toBe(1000));
      const run = store.getState().bots[0]!.run!;

      // If the user scrolls up, streamed text must not yank them down.
      thread.scrollTop = 200;
      fireEvent.scroll(thread);
      server.emit("bot_1", {
        type: "run.delta",
        sessionId: "sess_1",
        runId: run.id,
        text: "First chunk",
      });
      await waitFor(() => expect(store.getState().sessions[0]?.streamText).toBe("First chunk"));
      expect(thread.scrollTop).toBe(200);

      // Returning to the bottom resumes following the stream.
      thread.scrollTop = 600;
      fireEvent.scroll(thread);
      server.emit("bot_1", {
        type: "run.delta",
        sessionId: "sess_1",
        runId: run.id,
        text: " second chunk",
      });
      await waitFor(() =>
        expect(store.getState().sessions[0]?.streamText).toBe("First chunk second chunk"),
      );
      expect(thread.scrollTop).toBe(1000);
    } finally {
      if (scrollHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "scrollHeight", scrollHeightDescriptor);
      }
      if (clientHeightDescriptor) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeightDescriptor);
      }
    }
  });

  it("runs two chats in parallel, keeps the idle chat usable, and stops one without stopping the other", async () => {
    const { server, session } = serverWithBot();
    server.sessions.get("bot_1")!.push({
      id: "sess_2",
      botId: "bot_1",
      title: "Second chat",
      lastOpenedAt: 0,
      createdAt: 2,
      updatedAt: 2,
    });
    server.messages.set("sess_2", []);
    server.config.autoReply = false;
    const { store, user } = renderLive(server);
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Work in A");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(store.getState().sessions.find((item) => item.id === "sess_1")?.run).toBeTruthy(),
    );
    const runA = store.getState().sessions.find((item) => item.id === "sess_1")!.run!;
    expect(screen.getByLabelText("Task progress")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Queue message" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Interrupt/ })).toBeNull();

    const botCard = screen.getByRole("region", { name: "Sunny" });
    await user.click(within(botCard).getByRole("button", { name: /Open Second chat with Sunny/ }));

    // Chat B is idle and usable while chat A is running.
    expect(screen.getByRole("log", { name: "Second chat with Sunny" })).toBeTruthy();
    expect(screen.queryByLabelText("Task progress")).toBeNull();
    expect(screen.queryByText("Work in A")).toBeNull();
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(
      within(botCard).getByRole("button", { name: "Open Tokyo flight with Sunny, working" }).querySelector(
        ".sessionWorkingDot .workingDot",
      ),
    ).toBeTruthy();

    await user.type(screen.getByLabelText("Message"), "Work in B");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(store.getState().sessions.find((item) => item.id === "sess_2")?.run).toBeTruthy(),
    );
    const runB = store.getState().sessions.find((item) => item.id === "sess_2")!.run!;
    expect(runB.id).not.toBe(runA.id);
    await screen.findByLabelText("Task progress");

    server.emit("bot_1", {
      type: "run.delta",
      sessionId: session.id,
      runId: runA.id,
      text: "A chunk",
    });
    server.emit("bot_1", {
      type: "run.delta",
      sessionId: "sess_2",
      runId: runB.id,
      text: "B chunk",
    });
    await waitFor(() => {
      expect(store.getState().sessions.find((item) => item.id === "sess_1")?.streamText).toBe(
        "A chunk",
      );
      expect(store.getState().sessions.find((item) => item.id === "sess_2")?.streamText).toBe(
        "B chunk",
      );
    });
    expect(screen.getByText("B chunk")).toBeTruthy();
    expect(screen.queryByText("A chunk")).toBeNull();

    // Switch back to chat A: it shows A's stream and A's activity only.
    await user.click(within(botCard).getByRole("button", { name: /Open Tokyo flight with Sunny/ }));
    await screen.findByText("A chunk");
    expect(screen.queryByText("B chunk")).toBeNull();
    expect(screen.getByLabelText("Task progress")).toBeTruthy();

    // Stopping chat A leaves chat B running with its stream intact.
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(store.getState().sessions.find((item) => item.id === "sess_1")?.run ?? null).toBeNull(),
    );
    expect(screen.queryByLabelText("Task progress")).toBeNull();
    expect(store.getState().sessions.find((item) => item.id === "sess_2")?.run?.id).toBe(runB.id);
    expect(store.getState().bots[0]?.run?.id).toBe(runB.id);

    await user.click(within(botCard).getByRole("button", { name: /Open Second chat with Sunny/ }));
    await screen.findByLabelText("Task progress");
    expect(screen.getByText("B chunk")).toBeTruthy();
  });

  it("uses a growing textarea with lines, IME-safe Enter, 100k limit and typing allowed during a run", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    const { user, store } = renderLive(server);
    await waitReady();
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    expect(input.tagName).toBe("TEXTAREA");
    expect(input.maxLength).toBe(100_000);

    await user.click(input);
    await user.paste("line one\nline two");
    expect(input.value).toBe("line one\nline two");
    expect(store.getState().sessions[0]?.draft).toBe("line one\nline two");

    // Enter confirming an IME composition and Shift+Enter do not send.
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(server.calls.some((call) => call.method === "sendMessage")).toBe(false);
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(server.calls.some((call) => call.method === "sendMessage")).toBe(false);

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(server.calls.some((call) => call.method === "sendMessage")).toBe(true));
    await waitFor(() => expect(store.getState().bots[0]?.run !== null).toBe(true));
    expect(input.disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Queue message" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Interrupt/ })).toBeNull();

    await user.click(input);
    await user.type(input, " more");
    expect(input.value).toContain("more");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(server.calls.filter((call) => call.method === "sendMessage")).toHaveLength(2),
    );
    expect(server.calls.filter((call) => call.method === "sendMessage")[1]?.args[2]).toMatchObject({
      text: "more",
      mode: "queue",
    });

    fireEvent.change(input, { target: { value: "x".repeat(100_000) } });
    expect(store.getState().sessions[0]?.draft).toHaveLength(100_000);
  });

  it("clears the composer and adds the bubble in the same render, before the Hub answers", async () => {
    const { server } = serverWithBot();
    server.config.autoReply = false;
    let releaseSend!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const { user, store } = renderLive(server);
    await waitReady();
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Instant bubble");

    // Enter submits without waiting for the Hub; the send promise is pending.
    fireEvent.keyDown(input, { key: "Enter" });

    expect(server.calls.some((call) => call.method === "sendMessage")).toBe(true);
    expect(input.value).toBe("");
    expect(within(screen.getByRole("log")).getByText("Instant bubble")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    await act(async () => {
      releaseSend();
    });
    await waitFor(() => expect(store.getState().sessions[0]?.sending).toBe(false));
    // The echo and the response reconcile onto the single optimistic bubble.
    expect(within(screen.getByRole("log")).getAllByText("Instant bubble")).toHaveLength(1);
    expect(store.getState().sessions[0]?.messages).toHaveLength(1);
    expect(input.value).toBe("");
  });
});

describe("archived chats", () => {
  it("archives a sidebar chat without selecting it and closes Chat settings on archive", async () => {
    const { server, session } = serverWithBot();
    server.sessions.get(session.botId)!.push({ ...session, id: "other", title: "Notes", lastOpenedAt: 0 });
    const { user, store } = renderLive(server);
    await waitReady();
    const archive = screen.getByRole("button", { name: "Archive chat Notes" });
    expect(archive.closest(".session")).toBeNull();
    await user.click(archive);
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Open Notes with/ })).toBeNull());
    expect(store.getState().openSessionByBot[session.botId]).toBe(session.id);
    act(() => store.openScreen({ name: "session" }));
    const sheet = within(dialog("Chat settings"));
    expect(sheet.getByLabelText("Chat name")).toBeTruthy();
    expect(sheet.queryByRole("button", { name: /delete chat/i })).toBeNull();
    await user.click(sheet.getByRole("button", { name: "Archive chat" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Chat settings" })).toBeNull());
    expect(store.getState().archivedSessions).toHaveLength(2);
    expect(server.calls.some((call) => call.method === "deleteSession")).toBe(false);
  });

  it("orders chats across bots, restores one and requires confirmation for permanent deletion", async () => {
    const { server, session } = serverWithBot();
    server.bots.push({ ...server.bots[0]!, id: "bot_2", name: "Pip" });
    const at = Date.UTC(2026, 11, 20, 12);
    server.sessions.get(session.botId)!.push({ ...session, id: "old", title: "Notes", archivedAt: at });
    server.sessions.set("bot_2", [
      { ...session, botId: "bot_2", id: "active", title: "Active" },
      { ...session, botId: "bot_2", id: "new", title: "Plans", archivedAt: at + 86400000 },
    ]);
    const { user, store } = renderLive(server);
    await waitReady();
    expect(screen.queryByRole("button", { name: /Open Notes with/ })).toBeNull();
    const panel = await openAppPage(user, "Archived chats");
    const rows = await within(panel).findAllByRole("region", { name: /with (Pip|Sunny)/ });
    expect(rows.map((item) => item.getAttribute("aria-label"))).toEqual(["Plans with Pip", "Notes with Sunny"]);
    const newer = within(rows[0]!);
    expect(newer.getByText(/Pip · Archived .*2026/)).toBeTruthy();
    expect(newer.getByText(/Auto-deletes .*2027/)).toBeTruthy();
    await user.click(newer.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(within(panel).queryByText("Plans")).toBeNull());
    expect(store.getState().sessions.some((item) => item.id === "new" && item.botId === "bot_2")).toBe(true);
    const older = within(rows[1]!);
    await user.click(older.getByRole("button", { name: "Delete permanently" }));
    expect(server.calls.some((call) => call.method === "deleteSession")).toBe(false);
    await user.click(older.getByRole("button", { name: "Confirm deletion" }));
    expect(await within(panel).findByText("No archived chats.")).toBeTruthy();
    expect(server.calls).toContainEqual({ method: "deleteSession", args: ["bot_1", "old"] });
  });

  it("keeps the row available after a failed restore or confirmed delete", async () => {
    const { server, session } = serverWithBot();
    server.sessions.get(session.botId)!.push({ ...session, id: "old", archivedAt: Date.now() });
    vi.spyOn(server, "restoreSession").mockRejectedValueOnce(new Error("Restore unavailable"));
    vi.spyOn(server, "deleteSession").mockRejectedValueOnce(new Error("Delete unavailable"));
    const { user } = renderLive(server);
    await waitReady();
    const page = within(await openAppPage(user, "Archived chats"));
    await user.click(await page.findByRole("button", { name: "Restore" }));
    expect(await page.findByText("Restore unavailable")).toBeTruthy();
    await user.click(page.getByRole("button", { name: "Delete permanently" }));
    await user.click(page.getByRole("button", { name: "Confirm deletion" }));
    expect(await page.findByText("Delete unavailable")).toBeTruthy();
    await user.click(page.getByRole("button", { name: "Cancel" }));
    await user.click(page.getByRole("button", { name: "Restore" }));
    expect(await page.findByText("No archived chats.")).toBeTruthy();
  });

  it("validates retention, reports server errors and saves custom days and Never", async () => {
    const { server, session } = serverWithBot();
    server.sessions.get(session.botId)!.push({ ...session, id: "old", archivedAt: Date.now() });
    const { user } = renderLive(server);
    await waitReady();
    const page = within(await openAppPage(user, "Archived chats"));
    const days = await page.findByRole("spinbutton", { name: "Days" });
    expect(days).toHaveProperty("value", "60");
    const save = page.getByRole("button", { name: "Save retention" });
    fireEvent.change(days, { target: { value: "3651" } });
    await user.click(save);
    expect(await page.findByText(/Enter a whole number/)).toBeTruthy();
    expect(server.calls.some((call) => call.method === "saveArchiveRetention")).toBe(false);
    fireEvent.change(days, { target: { value: "42" } });
    vi.spyOn(server, "saveArchiveRetention").mockRejectedValueOnce(new Error("Invalid archive setting"));
    await user.click(save);
    expect(await page.findByText("Invalid archive setting")).toBeTruthy();
    expect(server.retentionDays).toBe(60);
    await user.click(save);
    expect(await page.findByText("Retention saved.")).toBeTruthy();
    expect(server.retentionDays).toBe(42);
    await user.click(page.getByRole("button", { name: "Never" }));
    await user.click(save);
    expect(await page.findByText("Kept forever")).toBeTruthy();
    expect(server.retentionDays).toBeNull();
  });
});
