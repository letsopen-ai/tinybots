import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiMachine, ToolDescriptor } from "@tinybots/protocol";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];
const realMatchMedia = window.matchMedia;

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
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

function agentTool(name: string): ToolDescriptor {
  return {
    def: { name, inputSchema: { type: "object" } },
    kind: "agent",
    readonly: false,
  };
}

describe("DeckComputers agent status pills", () => {
  it("renders compact agent pills, shows 'Not reported' for unknown, and supports 'Mark available' for exhausted", async () => {
    const user = userEvent.setup();
    const server = new FakeLiveServer();
    const now = Date.now();
    const resetAt = now + 2 * 60 * 60 * 1000;

    server.connections[0] = {
      ...server.connections[0]!,
      status: "ready",
      config: { gatewayId: "gw", modelId: "fake-model" },
    };
    server.bots.push({
      id: "bot_1",
      name: "Sunny",
      themeColor: "apricot",
      personality: "Warm.",
      soul: "Soul now.",
      modelConnectionId: "ai_gateway",
      modelId: "fake-model",
      autoMemory: true,
      computerMode: "auto",
      pinnedMachineId: null,
      createdAt: 1,
      updatedAt: 1,
    });
    server.sessions.set("bot_1", [
      { id: "sess_1", botId: "bot_1", title: "Chat", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
    ]);
    server.messages.set("sess_1", []);
    const mac: ApiMachine = {
      id: "mac_1",
      name: "MacBook Pro",
      state: "active",
      platform: "macos",
      bots: null,
      toolsHash: "sha256:agents",
      tools: [
        agentTool("agent_codex"),
        agentTool("agent_claude"),
        agentTool("agent_opencode"),
        agentTool("agent_pi"),
      ],
      paused: false,
      nodeVersion: "0.2.1",
      online: true,
      lastSeen: now,
      createdAt: 1,
      updatedAt: 1,
      agentUsage: [
        {
          agentId: "codex",
          ready: "yes",
          status: "exhausted",
          remainingPct: null,
          usedTokens: 210_000,
          resetAt,
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now - 5 * 60_000,
        },
        {
          agentId: "claude",
          ready: "signed_out",
          status: "unknown",
          remainingPct: null,
          usedTokens: null,
          resetAt: null,
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now - 2 * 60_000,
        },
        {
          agentId: "opencode",
          ready: "yes",
          status: "low",
          remainingPct: 10,
          usedTokens: null,
          resetAt: null,
          source: "run_error",
          confidence: "high",
          watching: false,
          measuredAt: now - 3 * 60_000,
        },
        {
          agentId: "pi",
          ready: "yes",
          status: "unknown",
          remainingPct: null,
          usedTokens: 15_000,
          resetAt: null,
          source: "unknown",
          confidence: "high",
          watching: false,
          measuredAt: now - 60_000,
        },
      ],
    };
    server.machines = [mac];

    const store = createAppStore({
      mode: "live",
      transport: server,
      storage: memoryStorage(),
    });
    stores.push(store);
    render(<App store={store} />);
    await waitFor(() => expect(store.getState().auth).toBe("ready"));
    act(() => store.openDeck("bot_1"));
    await screen.findByRole("region", { name: "Sunny’s Deck" });
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());

    const group = await screen.findByRole("radiogroup", { name: "Computer for Sunny" });
    const piPill = within(group).getByRole("button", { name: "Pi" });
    const opencodePill = within(group).getByRole("button", { name: "opencode · low" });
    const claudePill = within(group).getByRole("button", { name: "Claude · sign in" });
    const codexPill = within(group).getByRole("button", { name: /^Codex · back / });

    expect(piPill).toBeTruthy();
    expect(opencodePill).toBeTruthy();
    expect(claudePill).toBeTruthy();
    expect(codexPill).toBeTruthy();

    // Tapping Pi pill shows "Not reported" (never 0% or 100%) and does NOT pin MacBook Pro.
    await user.click(piPill);
    const piRegion = await screen.findByRole("region", { name: "MacBook Pro Pi status" });
    expect(piRegion.textContent).toContain("Not reported");
    expect(piRegion.textContent).not.toContain("0%");
    expect(piRegion.textContent).not.toContain("100%");
    expect(store.getState().bots[0]?.pin).toBeNull();

    // Tapping Codex pill shows "Hit its limit during a Work" + "Mark available" button.
    await user.click(codexPill);
    const codexRegion = await screen.findByRole("region", { name: "MacBook Pro Codex status" });
    expect(codexRegion.textContent).toContain("Hit its limit during a Work");
    const markBtn = within(codexRegion).getByRole("button", { name: "Mark available" });
    await user.click(markBtn);

    await waitFor(() => {
      expect(
        server.calls.some(
          (call) =>
            call.method === "resetMachineAgentUsage" &&
            call.args[0] === "mac_1" &&
            call.args[1] === "codex",
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(within(group).getByRole("button", { name: "Codex" })).toBeTruthy();
    });
    expect(codexRegion.textContent).toContain("Marked available");
  });
});
