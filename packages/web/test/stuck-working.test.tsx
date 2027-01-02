import { afterEach, describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "../src/App";
import type { Session } from "../src/lib/api";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

const specText = '{"op":"add","path":"/elements/card","value":{"type":"Card","props":{"title":"Ready"}}}\n';
const assistantMessage = (runId: string, text = "Here is the card.") => ({
  id: `msg_${runId}`,
  sessionId: "sess_1",
  role: "assistant" as const,
  text,
  runId,
  createdAt: Date.now(),
});

function setup() {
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
    soul: "You are Sunny.",
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    { id: "sess_1", botId: "bot_1", title: "Cards", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
  ]);
  server.messages.set("sess_1", []);
  server.config.autoReply = false;
  const data = new Map<string, string>();
  const store = createAppStore({
    transport: server,
    storage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    },
  });
  stores.push(store);
  return { server, store };
}

async function startRun() {
  const { server, store } = setup();
  const user = userEvent.setup();
  const view = render(<App store={store} />);
  await screen.findByRole("button", { name: "App settings" });
  await user.type(screen.getByLabelText("Message"), "Draw a card");
  await user.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(store.getState().bots[0]?.run).toBeTruthy());
  const runId = store.getState().bots[0]!.run!.id;
  const session = () => store.getState().sessions.find((item) => item.id === "sess_1")!;
  server.emit("bot_1", { type: "run.delta", sessionId: "sess_1", runId, text: "One moment." });
  server.emit("bot_1", { type: "run.spec", sessionId: "sess_1", runId, text: specText, done: true });
  await waitFor(() => expect(session().streamSpec).toEqual({ text: specText, done: true }));
  return { server, store, view, runId, session, user };
}

const sendButton = () => screen.getByRole("button", { name: "Send message" });

function expectCleared(view: HTMLElement, session: () => Session) {
  expect(session().run).toBeNull();
  expect(session().streamSpec).toBeUndefined();
  expect(session().streamText).toBeUndefined();
  expect(session().streamRunId).toBeUndefined();
  expect(view.querySelector(".specPreview")).toBeNull();
  expect(view.querySelector(".activityLive")).toBeNull();
  expect(view.textContent).not.toContain("Card ready — wrapping up");
  expect(view.textContent).not.toContain("card ready");
  expect(sendButton().hasAttribute("disabled")).toBe(false);
}

describe("stuck Working / card ready state", () => {
  it("clears the preview, Working card and composer when the saved reply arrives without run.finished", async () => {
    const { view, server, runId, session } = await startRun();
    // A deploy/restart dropped run.finished: only the stored reply arrives.
    server.emit("bot_1", {
      type: "session.message",
      sessionId: "sess_1",
      message: assistantMessage(runId),
    });
    await waitFor(() => expect(session().run).toBeNull());
    expect(session().messages.at(-1)?.text).toBe("Here is the card.");
    expectCleared(view.container, session);
    expect(screen.getByText("Here is the card.")).toBeTruthy();
  });

  it("clears everything on run.finished and ignores late or duplicate stream events", async () => {
    const { view, server, runId, session } = await startRun();
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId,
      status: "done",
      text: "Here is the card.",
      message: assistantMessage(runId),
    });
    await waitFor(() => expect(session().run).toBeNull());
    expectCleared(view.container, session);

    // A duplicated/replayed spec or delta for the finished run must not
    // resurrect the preview or the working state.
    server.emit("bot_1", {
      type: "run.spec",
      sessionId: "sess_1",
      runId,
      text: specText,
      done: true,
    });
    server.emit("bot_1", {
      type: "run.delta",
      sessionId: "sess_1",
      runId,
      text: "late text",
    });
    await waitFor(() => expect(session().streamSpec).toBeUndefined());
    expectCleared(view.container, session);
    // A duplicate finish stays idempotent too.
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId,
      status: "done",
      text: "Here is the card.",
      message: assistantMessage(runId),
    });
    await waitFor(() => expect(session().messages.filter((m) => m.role === "assistant")).toHaveLength(1));
    expectCleared(view.container, session);
  });

  it("does not show a stuck preview after a done finish without a message and a late spec", async () => {
    const { view, server, runId, session } = await startRun();
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId,
      status: "done",
      text: "Done.",
    });
    await waitFor(() => expect(session().run).toBeNull());
    server.emit("bot_1", {
      type: "run.spec",
      sessionId: "sess_1",
      runId,
      text: specText,
      done: true,
    });
    await waitFor(() => expect(session().streamSpec).toBeUndefined());
    expect(view.container.querySelector(".specPreview")).toBeNull();
    expect(sendButton().hasAttribute("disabled")).toBe(false);
  });

  it("reconciles a missed finish through the lightweight watchdog after reconnecting", async () => {
    const { view, server, runId, session } = await startRun();
    server.simulateDisconnect();

    // The finish events were lost (e.g. the Bot DO restarted before the
    // outbox flushed). The server's chat state has the saved reply and no
    // active run, but no live events carry it to the client.
    server.activeRuns.delete("sess_1");
    const saved = assistantMessage(runId);
    server.messages.set("sess_1", [...(server.messages.get("sess_1") ?? []), saved]);
    server.runStatesSnapshot = {
      at: 1,
      bots: [{ botId: "bot_1", activeRuns: [], worksVersion: "1:aa" }],
    };

    server.simulateReconnect();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Returning to the visible page confirms a still-displayed run once.
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(session().run).toBeNull());
    expectCleared(view.container, session);
    expect(screen.getByText("Here is the card.")).toBeTruthy();
  });
});
