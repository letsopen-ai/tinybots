import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiWorkV2 } from "@tinybots/protocol";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

function makeWork(overrides: Partial<ApiWorkV2>): ApiWorkV2 {
  const now = Date.now();
  return {
    id: "work_1",
    botId: "bot_1",
    title: "Update guide",
    brief: "Do it.",
    source: "chat",
    originSessionId: "s_a",
    originRunId: null,
    originCallId: null,
    originMessageId: null,
    routineId: null,
    occurrenceKey: null,
    threadSessionId: "wt_1",
    state: "paused",
    needs: null,
    whenDone: "continue",
    executor: "codex",
    executorLocked: false,
    targetMachineId: null,
    targetCwd: null,
    currentRunId: null,
    resultSummary: null,
    resultMessageId: null,
    toolRounds: 5,
    chainDepth: 0,
    reportedAt: null,
    createdAt: now - 60_000,
    startedAt: now - 50_000,
    finishedAt: null,
    ...overrides,
  };
}

async function open(overrides: Partial<ApiWorkV2> = {}, prepare?: (server: FakeLiveServer) => void) {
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
    workEnabled: true,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    { id: "s_a", botId: "bot_1", title: "Release prep", lastOpenedAt: 20, createdAt: 1, updatedAt: 20 },
  ]);
  server.messages.set("s_a", [
    { id: "m_1", sessionId: "s_a", role: "user", text: "Hello", createdAt: 100 },
  ]);
  server.works = [makeWork(overrides)];
  prepare?.(server);
  const store = createAppStore({ transport: server, storage: null });
  stores.push(store);
  const user = userEvent.setup();
  render(<App store={store} />);
  await screen.findByRole("log", { name: "Release prep with Sunny" });
  act(() => store.openDeck("bot_1"));
  await screen.findAllByText("Update guide");
  act(() => store.openWorkThread("bot_1", "work_1"));
  await screen.findByText("Brief");
  const calls = (method: string) =>
    server.calls.filter((call) => call.method === method).map((call) => call.args);
  return { server, store, user, calls };
}
const button = () => screen.queryByRole("button", { name: "Switch agent" });
const panel = () => screen.findByRole("region", { name: "Switch agent" });

describe("switching the agent of a Work", () => {
  it("V1 offers it only on a paused or stopped Work", async () => {
    for (const state of ["paused", "stopped"] as const) {
      await open({ state });
      expect(button()).toBeTruthy();
      cleanup();
    }
    for (const state of ["queued", "running", "needs_you", "done", "failed"] as const) {
      await open({ state });
      expect([state, button()]).toEqual([state, null]);
      cleanup();
    }
  });

  it("V2 names the computer and the agents, and why one can not take over", async () => {
    const { user, calls } = await open({}, (server) => {
      server.switchOptions.agents = [
        { agent: "claude", blocked: null, resetAt: null },
        { agent: "opencode", blocked: "signed_out", resetAt: null },
        { agent: "pi", blocked: "not_installed", resetAt: null },
        { agent: "antigravity", blocked: "limit", resetAt: null },
      ];
    });
    // The computer is asked only when the owner wants to switch.
    expect(calls("getWorkSwitchOptions")).toEqual([]);
    await user.click(button()!);
    const box = await panel();
    await within(box).findByText("Switch agent on Office Mac");
    const agents = within(box).getAllByRole("button") as HTMLButtonElement[];
    expect(agents.map((item) => [item.textContent, item.disabled])).toEqual([
      ["Cancel", false],
      ["Claude", false],
      ["opencodeSigned out", true],
      ["PiNot installed", true],
      ["AntigravityLimit reached", true],
    ]);
    expect(calls("getWorkSwitchOptions")).toEqual([["bot_1", "work_1"]]);
    await user.click(within(box).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("region", { name: "Switch agent" })).toBeNull();
    expect(calls("switchWorkAgent")).toEqual([]);
  });

  it("V3 says when a limit ends", async () => {
    const { user } = await open({}, (server) => {
      const at = new Date();
      at.setHours(23, 59, 0, 0);
      server.switchOptions.agents = [{ agent: "claude", blocked: "limit", resetAt: at.getTime() }];
    });
    await user.click(button()!);
    expect(await screen.findByText(/^Limit until today at 11:59/)).toBeTruthy();
  });

  it("V4 switches, says so, and shows the new agent", async () => {
    const { user, calls } = await open({ state: "stopped", finishedAt: Date.now() });
    await user.click(button()!);
    await user.click(await within(await panel()).findByRole("button", { name: "Claude" }));
    expect(await screen.findByText("Switched to Claude. This Work will start again.")).toBeTruthy();
    expect(calls("switchWorkAgent")).toEqual([["bot_1", "work_1", "claude"]]);
    const drawer = document.querySelector<HTMLElement>(".wkDrawer")!;
    expect(within(drawer).getByText("Queued")).toBeTruthy();
    expect(within(drawer).getByText("Switched from Codex")).toBeTruthy();
    expect(button()).toBeNull();
    expect(screen.queryByRole("region", { name: "Switch agent" })).toBeNull();
  });

  it("V5 says why nobody can take over", async () => {
    const { user } = await open({}, (server) => {
      server.switchOptions = { computer: null, agents: [], problem: "This Work has not used a computer." };
    });
    await user.click(button()!);
    const box = await panel();
    expect(await within(box).findByText("This Work has not used a computer.")).toBeTruthy();
    expect(within(box).queryByText(/starts right away/)).toBeNull();
    expect(within(box).getAllByRole("button")).toHaveLength(1);
  });

  it("V6 keeps the panel and shows the reason when it fails, then can try again", async () => {
    const { server, user, calls } = await open();
    const real = server.switchWorkAgent.bind(server);
    server.switchWorkAgent = async () => {
      throw new Error("Office Mac is offline.");
    };
    await user.click(button()!);
    const claude = await within(await panel()).findByRole("button", { name: "Claude" });
    await user.click(claude);
    expect((await screen.findByRole("alert")).textContent).toBe("Office Mac is offline.");
    expect(button()).toBeTruthy();
    server.switchWorkAgent = real;
    await user.click(claude);
    await waitFor(() => expect(calls("switchWorkAgent")).toHaveLength(1));
    expect(await screen.findByText("Switched to Claude. This Work will start again.")).toBeTruthy();
  });

  it("V7 shows why the agents could not be read", async () => {
    const { user } = await open({}, (server) => {
      server.getWorkSwitchOptions = async () => {
        throw new Error("Not found.");
      };
    });
    await user.click(button()!);
    expect((await screen.findByRole("alert")).textContent).toBe("Not found.");
    expect(screen.queryByText("Loading agents…")).toBeNull();
  });
});
