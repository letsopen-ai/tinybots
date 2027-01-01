import { afterEach, describe, expect, it } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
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

function unmountLive(view: { store: AppStore; unmount: () => void }) {
  view.unmount();
  const index = stores.indexOf(view.store);
  if (index >= 0) stores.splice(index, 1);
  view.store.destroy();
}

async function waitReady() {
  await waitFor(() => expect(screen.queryByText("Loading tinybots…")).toBeNull());
  await screen.findByLabelText("Message");
}

function sessionState(store: AppStore) {
  return store.getState().sessions.find((item) => item.id === "sess_1")!;
}

async function startRun(user: ReturnType<typeof userEvent.setup>) {
  const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
  await user.type(input, "Check the build");
  await user.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByText("Check the build");
}

function outcomeRow(text: string): HTMLElement {
  const row = screen.getByText(text).closest(".outcome");
  if (!row) throw new Error(`no outcome row for ${text}`);
  return row as HTMLElement;
}

describe("run outcomes: user interrupt vs unexpected stop", () => {
  it("shows a user stop as Interrupted by you with no Try again, live and after reload", async () => {
    const { server } = serverWithBot();
    const live = renderLive(server);
    const { user } = live;
    await waitReady();
    await startRun(user);

    await user.click(screen.getByRole("button", { name: "Stop" }));
    await screen.findByText("Interrupted by you.");
    const row = outcomeRow("Interrupted by you.");
    expect(row.className).toContain("interrupted");
    expect(row.getAttribute("role")).toBe("status");
    expect(within(row).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    // Reload: the persisted outcome still renders as the owner's interrupt.
    unmountLive(live);
    const reloaded = renderLive(server);
    await waitReady();
    expect(reloaded.store.getState().sessions[0]?.messages[0]?.outcome).toEqual({
      status: "interrupted",
      text: "Interrupted by you.",
      by: "user",
    });
    await screen.findByText("Interrupted by you.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("keeps a distinct stopped presentation with Try again for an unexpected stop", async () => {
    const { server } = serverWithBot();
    const live = renderLive(server);
    const { store, user } = live;
    await waitReady();
    await startRun(user);

    act(() => server.unexpectedStop("bot_1", "sess_1"));
    await screen.findByText("Stopped before an answer.");
    const row = outcomeRow("Stopped before an answer.");
    expect(row.className).toContain("stopped");
    expect(row.className).not.toContain("interrupted");
    const retry = within(row).getByRole("button", { name: "Try again" });
    expect(retry).toBeTruthy();
    expect(screen.queryByText("Interrupted by you.")).toBeNull();
    expect(sessionState(store).messages[0]?.outcome).toEqual({
      status: "stopped",
      text: "Stopped before an answer.",
    });

    // Reload keeps the unexpected stop retryable.
    unmountLive(live);
    renderLive(server);
    await waitReady();
    await screen.findByText("Stopped before an answer.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("treats a legacy stopped event without an outcome as an unexpected stop", async () => {
    const { server } = serverWithBot();
    const { user } = renderLive(server);
    await waitReady();
    await startRun(user);
    const run = server.activeRuns.get("sess_1")!;
    act(() => {
      server.emit("bot_1", {
        type: "run.finished",
        sessionId: "sess_1",
        runId: run.id,
        status: "stopped",
        text: "Stopped before an answer.",
      });
      server.activeRuns.delete("sess_1");
    });
    await screen.findByText("Stopped before an answer.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("Interrupted by you.")).toBeNull();
  });
});
