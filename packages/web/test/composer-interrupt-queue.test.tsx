import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "@/App";
import { createAppStore, type AppStore } from "@/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

function serverWithBot() {
  const server = new FakeLiveServer();
  server.connections[0] = {
    ...server.connections[0]!,
    status: "ready",
    config: { gatewayId: "gw", modelId: "fake-model" },
  };
  server.bots.push({
    id: "bot_1",
    name: "Sunny",
    themeColor: "mint-deep",
    personality: "Warm and concise.",
    soul: "You are Sunny, a helpful assistant.",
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
    title: "Release prep",
    lastOpenedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  server.sessions.set("bot_1", [session]);
  server.messages.set("sess_1", []);
  server.config.autoReply = false;
  return { server, session };
}

function renderLive(server: FakeLiveServer) {
  const store = createAppStore({ transport: server, storage: null });
  stores.push(store);
  const user = userEvent.setup();
  const rendered = render(<App store={store} />);
  return { store, user, ...rendered };
}

async function waitReady() {
  await waitFor(() => expect(screen.queryByText("Loading tinybots…")).toBeNull());
  await screen.findByLabelText("Message");
}

function sessionState(store: AppStore) {
  return store.getState().sessions.find((item) => item.id === "sess_1")!;
}

async function queueViaEnter(
  user: ReturnType<typeof userEvent.setup>,
  input: HTMLTextAreaElement,
  text: string,
) {
  await user.type(input, text);
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() =>
    expect(sessionState(useStore()).queuedMessages?.map((item) => item.text)).toContain(text),
  );
}

let activeStore: AppStore | null = null;
function useStore(): AppStore {
  if (!activeStore) throw new Error("no store");
  return activeStore;
}

describe("queue-only composer and queue-level Interrupt", () => {
  it("keeps idle Send, then shows only Queue while working (no Interrupt in the composer)", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Queue message" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Interrupt/ })).toBeNull();

    // Start a run.
    await user.type(input, "Check build status");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());

    // Working: the composer keeps the textarea enabled and offers only Queue.
    const composer = document.getElementById("composer")!;
    expect(input.disabled).toBe(false);
    expect(input.placeholder).toBe("Queue your next message…");
    expect(input.placeholder.toLowerCase()).not.toContain("interrupt");
    const queueBtn = within(composer).getByRole("button", { name: "Queue message" }) as HTMLButtonElement;
    expect(queueBtn.disabled).toBe(true);
    expect(within(composer).queryByRole("button", { name: /Interrupt/ })).toBeNull();
    expect(within(composer).queryByRole("button", { name: "Send message" })).toBeNull();

    // Typing enables Queue; Enter queues (never interrupts).
    await user.type(input, "Also check mobile layout");
    expect(queueBtn.disabled).toBe(false);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(sessionState(store).queuedMessages?.map((item) => item.text)).toEqual([
        "Also check mobile layout",
      ]),
    );
    expect(input.value).toBe("");
    const sendCalls = server.calls.filter((call) => call.method === "sendMessage");
    expect(sendCalls[1]?.args[2]).toMatchObject({
      text: "Also check mobile layout",
      mode: "queue",
    });

    // Queue a second item via the Queue button.
    await user.type(input, "Then open a PR");
    await user.click(within(composer).getByRole("button", { name: "Queue message" }));

    const tray = await screen.findByRole("region", { name: "Queued messages" });
    expect(within(tray).getByText("Queued · 2")).toBeTruthy();
    expect(within(tray).getByText("Also check mobile layout")).toBeTruthy();
    expect(within(tray).getByText("Then open a PR")).toBeTruthy();
    // Every queued row offers the same clearly-scoped Interrupt-all action.
    const interrupts = within(tray).getAllByRole("button", {
      name: "Interrupt and send all 2 queued messages",
    }) as HTMLButtonElement[];
    expect(interrupts).toHaveLength(2);
    for (const button of interrupts) expect(button.textContent).toContain("Interrupt");
    expect(within(tray).queryByRole("button", { name: /^Send now/ })).toBeNull();
    // Still no Interrupt control inside the composer itself.
    expect(within(composer).queryByRole("button", { name: /Interrupt/ })).toBeNull();

    // Offline disables the tray actions; back online enables them again.
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    await waitFor(() => expect(interrupts[0]!.disabled).toBe(true));
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(interrupts[0]!.disabled).toBe(false));

    // Remove the first queued item: the remaining single row explains its scope.
    await user.click(
      within(tray).getByRole("button", { name: "Remove queued message: Also check mobile layout" }),
    );
    await waitFor(() =>
      expect(sessionState(store).queuedMessages?.map((item) => item.text)).toEqual([
        "Then open a PR",
      ]),
    );
    expect(
      within(tray).getByRole("button", { name: "Interrupt and send: Then open a PR" }),
    ).toBeTruthy();

    // Explicit Stop keeps the queued item paused; no Interrupt is shown without a run.
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());
    expect(within(tray).getByText("Paused")).toBeTruthy();
    expect(within(tray).queryByRole("button", { name: /Interrupt/ })).toBeNull();
    const pausedSend = within(tray).getByRole("button", {
      name: "Send now: Then open a PR",
    }) as HTMLButtonElement;
    expect(pausedSend.textContent).toContain("Send now");

    // Paused queue: the action sends it without needing a run to stop.
    expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();
    await user.click(pausedSend);
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    expect(sessionState(store).queuedMessages ?? []).toEqual([]);
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
    expect(sessionState(store).messages.at(-1)?.text).toBe("Then open a PR");
    expect(server.calls.filter((call) => call.method === "interruptQueuedMessages")).toHaveLength(1);
    // Normal sends never use mode "interrupt" any more.
    expect(
      server.calls
        .filter((call) => call.method === "sendMessage")
        .every((call) => call.args[2]?.mode !== "interrupt"),
    ).toBe(true);

    const currentRun = sessionState(store).run!;
    server.completeReply("bot_1", session.id, currentRun.id, "PR opened.");
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());
  });

  it("tray Interrupt stops the active run and sends ALL queued messages together in FIFO order", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Initial long run");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    const firstRunId = sessionState(store).run!.id;

    await queueViaEnter(user, input, "First queued");
    await queueViaEnter(user, input, "Second queued");
    await user.type(input, "Third queued");
    await user.click(screen.getByRole("button", { name: "Queue message" }));
    await waitFor(() => expect(sessionState(store).queuedMessages).toHaveLength(3));
    const queuedIds = sessionState(store).queuedMessages!.map((item) => item.id);

    const tray = await screen.findByRole("region", { name: "Queued messages" });
    const buttons = within(tray).getAllByRole("button", {
      name: "Interrupt and send all 3 queued messages",
    });
    expect(buttons).toHaveLength(3);

    await user.click(buttons[0]!);

    await waitFor(() => {
      const run = sessionState(store).run;
      expect(run && run.id !== firstRunId).toBe(true);
    });
    const after = sessionState(store);
    const newRunId = after.run!.id;
    expect(after.sending).toBe(false);
    expect(after.queuedMessages ?? []).toEqual([]);
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();

    const flushed = after.messages.filter((message) => message.runId === newRunId);
    expect(flushed.map((message) => message.id)).toEqual(queuedIds);
    expect(flushed.map((message) => message.text)).toEqual([
      "First queued",
      "Second queued",
      "Third queued",
    ]);
    for (const message of flushed) {
      expect(message.delivery).toBeUndefined();
    }
    // The first run is stopped; the new run is the session's only active run.
    expect(server.activeRuns.get(session.id)?.id).toBe(newRunId);
    expect(
      server.messages.get(session.id)?.filter((message) => message.role === "user").map((message) => message.text),
    ).toEqual(["Initial long run", "First queued", "Second queued", "Third queued"]);
    expect(server.queuedMessages.get(session.id) ?? []).toEqual([]);
    expect(server.calls.filter((call) => call.method === "interruptQueuedMessages")).toHaveLength(1);
    expect(
      server.calls
        .filter((call) => call.method === "sendMessage")
        .every((call) => call.args[2]?.mode !== "interrupt"),
    ).toBe(true);
    // After the flush the composer is still Queue-only while the new run works.
    const composer = document.getElementById("composer")!;
    expect(within(composer).getByRole("button", { name: "Queue message" })).toBeTruthy();
    expect(within(composer).queryByRole("button", { name: /Interrupt/ })).toBeNull();

    server.completeReply("bot_1", session.id, newRunId, "All three handled.");
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());
  });

  it("shows every flushed message as Sending while stopping, and a second click does not double-send", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Long running task");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    const firstRunId = sessionState(store).run!.id;
    await queueViaEnter(user, input, "Queued alpha");
    await queueViaEnter(user, input, "Queued beta");
    const queuedItems = sessionState(store).queuedMessages!.slice();

    let release!: () => void;
    server.config.sendWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await user.click(
      screen.getAllByRole("button", { name: "Interrupt and send all 2 queued messages" })[0]!,
    );

    // Optimistic state while the interrupt request is in flight.
    await waitFor(() => expect(sessionState(store).sending).toBe(true));
    const pending = sessionState(store);
    expect(pending.queuedMessages).toEqual([]);
    expect(pending.run?.id).toBe(firstRunId);
    expect(pending.run?.status).toBe("stopping");
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
    const sendingBubbles = pending.messages.filter(
      (message) => message.role === "user" && message.delivery === "sending",
    );
    expect(sendingBubbles.map((message) => message.id)).toEqual(queuedItems.map((item) => item.id));
    expect(sendingBubbles.map((message) => message.text)).toEqual(["Queued alpha", "Queued beta"]);
    const pendingComposer = document.getElementById("composer")!;
    expect(
      (within(pendingComposer).getByRole("button", { name: "Queue message" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    // Nothing shows the old streaming state as a fresh interruption control.
    expect(
      server.calls.filter((call) => call.method === "interruptQueuedMessages"),
    ).toHaveLength(1);

    // A second call while the first is in flight is ignored (buttons are gone,
    // and the store guard also rejects a programmatic double click).
    act(() => {
      store.interruptQueuedMessages(session.id);
      store.interruptQueuedMessages(session.id);
    });
    expect(
      server.calls.filter((call) => call.method === "interruptQueuedMessages"),
    ).toHaveLength(1);

    release();
    server.config.sendWait = null;
    await waitFor(() => {
      const run = sessionState(store).run;
      expect(run && run.id !== firstRunId).toBe(true);
    });
    const settled = sessionState(store);
    expect(settled.sending).toBe(false);
    expect(settled.queuedMessages ?? []).toEqual([]);
    expect(
      settled.messages.filter((message) => message.role === "user" && message.delivery === "sending"),
    ).toEqual([]);
    expect(
      settled.messages
        .filter((message) => message.runId === settled.run!.id)
        .map((message) => message.text),
    ).toEqual(["Queued alpha", "Queued beta"]);
    expect(server.calls.filter((call) => call.method === "interruptQueuedMessages")).toHaveLength(1);
    const settledComposer = document.getElementById("composer")!;
    await user.type(input, "Next question");
    expect(
      (within(settledComposer).getByRole("button", { name: "Queue message" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(sessionState(store).run?.status).toBe("running");

    server.completeReply("bot_1", session.id, settled.run!.id, "Done.");
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());
  });

  it("marks every flushed message interrupted when the user stops the batch run", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Long run");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    const firstRunId = sessionState(store).run!.id;

    await queueViaEnter(user, input, "Batch one");
    await queueViaEnter(user, input, "Batch two");

    const tray = await screen.findByRole("region", { name: "Queued messages" });
    await user.click(
      within(tray).getAllByRole("button", {
        name: "Interrupt and send all 2 queued messages",
      })[0]!,
    );

    await waitFor(() => {
      const run = sessionState(store).run;
      expect(run && run.id !== firstRunId).toBe(true);
    });
    const newRunId = sessionState(store).run!.id;

    await server.stop("bot_1", session.id);
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());

    const flushed = sessionState(store).messages.filter((message) => message.runId === newRunId);
    expect(flushed.map((message) => message.text)).toEqual(["Batch one", "Batch two"]);
    for (const message of flushed) {
      expect(message.outcome).toEqual({ status: "interrupted", text: "Interrupted by you.", by: "user" });
    }
    // The user's own interrupt never offers Try again on the flushed messages.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("keeps a budget notice outcome on every message of a flushed batch", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Long run");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    const firstRunId = sessionState(store).run!.id;

    await queueViaEnter(user, input, "Batch one");
    await queueViaEnter(user, input, "Batch two");

    const tray = await screen.findByRole("region", { name: "Queued messages" });
    await user.click(
      within(tray).getAllByRole("button", {
        name: "Interrupt and send all 2 queued messages",
      })[0]!,
    );

    await waitFor(() => {
      const run = sessionState(store).run;
      expect(run && run.id !== firstRunId).toBe(true);
    });
    const newRunId = sessionState(store).run!.id;

    // Main's budget wrap-up emits run.finished with a trusted notice outcome.
    const outcome = {
      status: "notice",
      text: "这次对话已达到时间上限，任务可能尚未完成。",
      action: { label: "继续", message: "继续" },
    } as const;
    act(() => {
      server.emit("bot_1", {
        type: "run.finished",
        sessionId: session.id,
        runId: newRunId,
        status: "done",
        outcome,
      });
      server.activeRuns.delete(session.id);
    });
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());

    // The notice applies to every queued message stored under the batch run,
    // not only the last one, and offers Continue instead of Try again.
    const flushed = sessionState(store).messages.filter((message) => message.runId === newRunId);
    expect(flushed.map((message) => message.text)).toEqual(["Batch one", "Batch two"]);
    for (const message of flushed) {
      expect(message.outcome).toEqual(outcome);
    }
    expect(await screen.findAllByText(outcome.text)).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "继续" })).toHaveLength(2);
    // The earlier run was interrupted by the owner's interrupt-all: no Try again.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    const earlier = sessionState(store).messages.find((message) => message.runId === firstRunId);
    expect(earlier?.outcome).toEqual({
      status: "interrupted",
      text: "Interrupted by you.",
      by: "user",
    });
  });

  it("shows only one tool-call limit notice on the last message of a flushed batch when the reply is empty", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Long run");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    const firstRunId = sessionState(store).run!.id;

    await queueViaEnter(user, input, "Batch one");
    await queueViaEnter(user, input, "Batch two");

    const tray = await screen.findByRole("region", { name: "Queued messages" });
    await user.click(
      within(tray).getAllByRole("button", {
        name: "Interrupt and send all 2 queued messages",
      })[0]!,
    );

    await waitFor(() => {
      const run = sessionState(store).run;
      expect(run && run.id !== firstRunId).toBe(true);
    });
    const newRunId = sessionState(store).run!.id;

    const outcome = {
      status: "notice",
      text: "这次对话已达到工具调用上限（5/5），任务可能尚未完成。",
      action: { label: "继续", message: "继续" },
    } as const;
    act(() => {
      server.emit("bot_1", {
        type: "run.finished",
        sessionId: session.id,
        runId: newRunId,
        status: "done",
        toolUse: { used: 5, limit: 5 },
        outcome,
      });
      server.activeRuns.delete(session.id);
    });
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());

    const flushed = sessionState(store).messages.filter((message) => message.runId === newRunId);
    expect(flushed.map((message) => message.text)).toEqual(["Batch one", "Batch two"]);
    expect(flushed[0]?.outcome).toBeUndefined();
    expect(flushed[1]?.outcome).toEqual(outcome);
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

  it("suppresses tool-call limit notices across a flushed batch when the batch run produces a visible reply", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Long run");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    const firstRunId = sessionState(store).run!.id;

    await queueViaEnter(user, input, "Batch one");
    await queueViaEnter(user, input, "Batch two");

    const tray = await screen.findByRole("region", { name: "Queued messages" });
    await user.click(
      within(tray).getAllByRole("button", {
        name: "Interrupt and send all 2 queued messages",
      })[0]!,
    );

    await waitFor(() => {
      const run = sessionState(store).run;
      expect(run && run.id !== firstRunId).toBe(true);
    });
    const newRunId = sessionState(store).run!.id;

    const outcome = {
      status: "notice",
      text: "这次对话已达到工具调用上限（5/5），任务可能尚未完成。",
      action: { label: "继续", message: "继续" },
    } as const;
    act(() => {
      server.emit("bot_1", {
        type: "run.finished",
        sessionId: session.id,
        runId: newRunId,
        status: "done",
        text: "Handled both queued messages.",
        toolUse: { used: 5, limit: 5 },
        outcome,
        message: {
          id: "a_batch_reply",
          sessionId: session.id,
          role: "assistant",
          text: "Handled both queued messages.",
          runId: newRunId,
          toolUse: { used: 5, limit: 5 },
          createdAt: Date.now(),
        },
      });
      server.activeRuns.delete(session.id);
    });
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());

    await screen.findByText("Handled both queued messages.");
    expect(screen.queryByText(outcome.text)).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
  });

  it("restores the queue and surfaces refusal or network failure, then recovers on retry", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Keep working");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    const firstRunId = sessionState(store).run!.id;
    await queueViaEnter(user, input, "Retry me one");
    await queueViaEnter(user, input, "Retry me two");

    // Refused by the Hub: nothing is lost, the queue comes back and the run is not left "Stopping…".
    server.config.nextBlocked = {
      reason: "daily_limit",
      message: "Daily limit reached. Try again tomorrow.",
      recovery: "Try again",
      nothingRan: true,
    };
    await user.click(
      screen.getAllByRole("button", { name: "Interrupt and send all 2 queued messages" })[0]!,
    );
    await waitFor(() => expect(sessionState(store).blocked).toBe(true));
    const refused = sessionState(store);
    expect(refused.sending).toBe(false);
    expect(refused.queuedMessages?.map((item) => item.text)).toEqual([
      "Retry me one",
      "Retry me two",
    ]);
    expect(refused.blockedResult?.message).toContain("Daily limit");
    expect(refused.run?.id).toBe(firstRunId);
    expect(refused.run?.status).not.toBe("stopping");
    expect(server.activeRuns.get(session.id)?.id).toBe(firstRunId);
    expect(
      refused.messages.some((message) => message.role === "user" && message.delivery === "sending"),
    ).toBe(false);
    const restoredTray = screen.getByRole("region", { name: "Queued messages" });
    expect(
      within(restoredTray).getAllByRole("button", {
        name: "Interrupt and send all 2 queued messages",
      }),
    ).toHaveLength(2);

    // Network failure: same rollback plus a visible toast; retry then succeeds.
    server.config.failSend = true;
    await user.click(
      within(restoredTray).getAllByRole("button", {
        name: "Interrupt and send all 2 queued messages",
      })[0]!,
    );
    await waitFor(() => expect(sessionState(store).sending).toBe(false));
    expect(sessionState(store).queuedMessages?.map((item) => item.text)).toEqual([
      "Retry me one",
      "Retry me two",
    ]);
    expect(sessionState(store).run?.id).toBe(firstRunId);
    expect(sessionState(store).run?.status).not.toBe("stopping");
    expect(store.getState().toast).toContain("Network error");

    server.config.failSend = false;
    const retryTray = screen.getByRole("region", { name: "Queued messages" });
    await user.click(
      within(retryTray).getAllByRole("button", {
        name: "Interrupt and send all 2 queued messages",
      })[0]!,
    );
    await waitFor(() => {
      const run = sessionState(store).run;
      expect(run && run.id !== firstRunId).toBe(true);
    });
    expect(sessionState(store).queuedMessages ?? []).toEqual([]);
    expect(
      sessionState(store).messages
        .filter((message) => message.runId === sessionState(store).run!.id)
        .map((message) => message.text),
    ).toEqual(["Retry me one", "Retry me two"]);

    server.completeReply("bot_1", session.id, sessionState(store).run!.id, "Recovered.");
    await waitFor(() => expect(sessionState(store).run ?? null).toBeNull());
  });

  it("auto-drains queued messages in FIFO order when the active run finishes normally", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    activeStore = store;
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Step 1");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(sessionState(store).run).toBeTruthy());
    const run1 = sessionState(store).run!.id;

    await queueViaEnter(user, input, "Step 2");

    // Complete run 1 -> fake server auto-drains Step 2 and updates queue via session.queue.
    server.completeReply("bot_1", session.id, run1, "Done 1");
    await waitFor(() =>
      expect(sessionState(store).messages.some((message) => message.text === "Step 2")).toBe(true),
    );
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
  });
});

describe("A long paste", () => {
  it("says when part of it was left out, until the text is shorter again", () => {
    const store = createAppStore();
    stores.push(store);
    render(<App store={store} />);
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    const paste = (text: string) => {
      fireEvent.paste(box, { clipboardData: { getData: () => text } });
      // What the browser does at `maxLength`.
      fireEvent.change(box, { target: { value: text.slice(0, box.maxLength) } });
    };
    expect(box.maxLength).toBe(100_000);
    paste("a".repeat(100_000));
    expect(screen.queryByText(/part of it was left out/)).toBeNull();
    fireEvent.change(box, { target: { value: "" } });
    paste("a".repeat(100_001));
    expect(screen.getByText(/part of it was left out/)).toBeTruthy();
    fireEvent.change(box, { target: { value: "short" } });
    expect(screen.queryByText(/part of it was left out/)).toBeNull();
  });
});
