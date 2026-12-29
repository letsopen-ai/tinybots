import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { ApiMachine } from "@tinybots/protocol";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];
afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

const SESSION = { id: "s_1", botId: "bot_1", title: "Chat", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 };

async function open(online: boolean | null, tools = ["agent_codex"]) {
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
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [SESSION]);
  server.messages.set("s_1", []);
  server.machines = [
    {
      id: "m_1",
      name: "Studio",
      state: "active",
      platform: "macos",
      bots: null,
      toolsHash: "sha256:x",
      tools: tools.map((name) => ({
        kind: "agent",
        def: { name, description: name, parameters: { type: "object", properties: {} } },
      })),
      paused: false,
      nodeVersion: "0.2.1",
      online,
      lastSeen: 1,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as ApiMachine,
  ];
  const store = createAppStore({ transport: server, storage: null });
  stores.push(store);
  render(<App store={store} />);
  await screen.findByRole("log", { name: "Chat with Sunny" });
  await waitFor(() => expect(store.getState().machines).toHaveLength(1));
  act(() => store.openBots("bot", "bot_1", "model"));
  return { server, store, row: () => within(screen.getByTestId("codex-row")) };
}

describe("Codex on the Model page of a live bot", () => {
  it("stays while the computer is offline, and has no switch that does nothing", async () => {
    const { row } = await open(false);
    expect(row().getByText("On Studio · computer offline")).toBeTruthy();
    expect(row().queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("switch", { name: "Delegate to Codex" })).toBeNull();
  });

  it("names the computer that offers it, or says that none does", async () => {
    expect((await open(true)).row().getByText("On Studio")).toBeTruthy();
    cleanup();
    expect((await open(true, ["agent_claude"])).row().getByText("No computer with Codex yet")).toBeTruthy();
  });
});

describe("a new HTML artifact in the open chat", () => {
  const reply = (id: string, createdAt: number) => ({
    id: `m_${id}`,
    sessionId: "s_1",
    role: "assistant" as const,
    text: id,
    runId: `run_${id}`,
    createdAt,
    blocks: [{ id: "b1", type: "artifact" as const, artifactId: id, title: id, kind: "html" as const }],
  });
  const frames = () => [...document.querySelectorAll("iframe.artifactFrame")].map((frame) => frame.getAttribute("title"));

  // A fast reply is never seen streaming, so both ways count.
  it.each([true, false])("starts when its reply comes in here, and waits for Run after a reload (streamed: %s)", async (streamed) => {
    const { server, store } = await open(true);
    act(() => store.closeModal());
    const message = { ...reply("Counter", 5), runId: "run_1" };
    if (streamed) {
      server.emit("bot_1", { type: "run.delta", sessionId: "s_1", runId: "run_1", text: "Here" } as never);
      await screen.findByText("Here");
    }
    server.emit("bot_1", { type: "session.message", sessionId: "s_1", message } as never);
    server.emit("bot_1", { type: "run.finished", sessionId: "s_1", runId: "run_1", status: "done", message } as never);
    await waitFor(() => expect(document.querySelector("iframe.artifactFrame")).not.toBeNull());

    cleanup();
    server.messages.set("s_1", [message] as never);
    const again = createAppStore({ transport: server, storage: null });
    stores.push(again);
    render(<App store={again} />);
    await screen.findByRole("button", { name: "Run" });
    expect(document.querySelector("iframe.artifactFrame")).toBeNull();

    // An old one next to it still waits when a new one comes.
    const next = reply("Second", 6);
    server.emit("bot_1", { type: "session.message", sessionId: "s_1", message: next } as never);
    await waitFor(() => expect(frames()).toEqual(["Second, made by Sunny"]));
    expect(screen.getAllByRole("button", { name: "Run" })).toHaveLength(1);
  });

  it("is old again after another chat was open", async () => {
    const { server, store } = await open(true);
    act(() => store.closeModal());
    server.emit("bot_1", { type: "session.message", sessionId: "s_1", message: reply("Counter", 5) } as never);
    await waitFor(() => expect(frames()).toHaveLength(1));
    act(() => store.createSession("bot_1"));
    await waitFor(() => expect(frames()).toEqual([]));
    act(() => store.selectSession("s_1"));
    await screen.findByRole("button", { name: "Run" });
    expect(frames()).toEqual([]);
  });
});
