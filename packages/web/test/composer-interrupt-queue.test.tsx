import { afterEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

describe("Composer Interrupt & Queue modes", () => {
  it("keeps idle composer unchanged, then switches to Queue (Enter) + Interrupt while working", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    await waitReady();

    // Idle state: single Send message button.
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Queue message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Interrupt and send" })).toBeNull();

    // Start a run.
    await user.type(input, "Check build status");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.getState().sessions[0]?.run).toBeTruthy());

    // Working state: textarea stays enabled; Queue + Interrupt buttons appear.
    expect(input.disabled).toBe(false);
    expect(input.placeholder).toBe("Queue or interrupt…");
    const queueBtn = screen.getByRole("button", { name: "Queue message" }) as HTMLButtonElement;
    const interruptBtn = screen.getByRole("button", { name: "Interrupt and send" }) as HTMLButtonElement;
    expect(queueBtn.disabled).toBe(true);
    expect(interruptBtn.disabled).toBe(true);

    // Typing enables both actions; Enter defaults to Queue (safe default).
    await user.type(input, "Also check mobile layout");
    expect(queueBtn.disabled).toBe(false);
    expect(interruptBtn.disabled).toBe(false);

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(store.getState().sessions[0]?.queuedMessages?.map((q) => q.text)).toEqual([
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
    await user.click(screen.getByRole("button", { name: "Queue message" }));

    const tray = await screen.findByRole("region", { name: "Queued messages" });
    expect(within(tray).getByText("Queued · 2")).toBeTruthy();
    expect(within(tray).getByText("Also check mobile layout")).toBeTruthy();
    expect(within(tray).getByText("Then open a PR")).toBeTruthy();

    // Remove the first queued item.
    await user.click(
      within(tray).getByRole("button", { name: "Remove queued message: Also check mobile layout" }),
    );
    await waitFor(() =>
      expect(store.getState().sessions[0]?.queuedMessages?.map((q) => q.text)).toEqual([
        "Then open a PR",
      ]),
    );

    // Explicit Stop keeps the queued item visible and paused (does NOT auto-fire).
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(store.getState().sessions[0]?.run ?? null).toBeNull());
    expect(within(screen.getByRole("region", { name: "Queued messages" })).getByText("Paused")).toBeTruthy();
    expect(store.getState().sessions[0]?.queuedMessages?.map((q) => q.text)).toEqual([
      "Then open a PR",
    ]);

    // Idle composer returns while paused tray stays above it with Send now + Clear.
    expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();
    await user.click(
      screen.getByRole("button", { name: "Send now: Then open a PR" }),
    );
    await waitFor(() => expect(store.getState().sessions[0]?.run).toBeTruthy());
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
    expect(store.getState().sessions[0]?.messages.at(-1)?.text).toBe("Then open a PR");
    expect(server.calls.some((call) => call.method === "dispatchQueuedMessage")).toBe(true);

    // Complete run cleanly.
    const currentRun = store.getState().sessions[0]!.run!;
    server.completeReply("bot_1", session.id, currentRun.id, "PR opened.");
    await waitFor(() => expect(store.getState().sessions[0]?.run ?? null).toBeNull());
  });

  it("dispatches Interrupt immediately while working and supports Send now on a queued item while busy", async () => {
    const { server } = serverWithBot();
    const { store, user } = renderLive(server);
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Initial long run");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.getState().sessions[0]?.run).toBeTruthy());
    const firstRunId = store.getState().sessions[0]!.run!.id;

    // Click Interrupt directly from the composer.
    await user.type(input, "Urgent change");
    await user.click(screen.getByRole("button", { name: "Interrupt and send" }));

    await waitFor(() => {
      const run = store.getState().sessions[0]?.run;
      expect(run && run.id !== firstRunId).toBe(true);
    });
    const interruptCall = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1);
    expect(interruptCall?.args[2]).toMatchObject({
      text: "Urgent change",
      mode: "interrupt",
    });

    // Queue a message while the interrupted run is active, then tap Send now to interrupt again.
    await user.type(input, "Jump the line");
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("Jump the line");
    const secondRunId = store.getState().sessions[0]!.run!.id;

    await user.click(screen.getByRole("button", { name: "Send now: Jump the line" }));
    await waitFor(() => {
      const run = store.getState().sessions[0]?.run;
      expect(run && run.id !== secondRunId).toBe(true);
    });
    expect(screen.queryByRole("region", { name: "Queued messages" })).toBeNull();
  });

  it("auto-drains queued messages in FIFO order when the active run finishes normally", async () => {
    const { server, session } = serverWithBot();
    const { store, user } = renderLive(server);
    await waitReady();

    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    await user.type(input, "Step 1");
    await user.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.getState().sessions[0]?.run).toBeTruthy());
    const run1 = store.getState().sessions[0]!.run!.id;

    await user.type(input, "Step 2");
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("Step 2");

    // Complete run 1 -> fake server auto-drains Step 2 and updates queue via session.queue.
    server.completeReply("bot_1", session.id, run1, "Done 1");
    await waitFor(() =>
      expect(store.getState().sessions[0]?.messages.some((m) => m.text === "Step 2")).toBe(true),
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
