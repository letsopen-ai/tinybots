import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiDreamStatus } from "@tinybots/protocol";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";
import { CURRENT_TIMING_LARGE } from "./test-helpers";

const stores: AppStore[] = [];
const RANDOM = "Badge Zk3Qp9Xw7Lm2Vt8Rb5Nc4Hd6Jf";

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

function setup() {
  const store = createAppStore({ timing: CURRENT_TIMING_LARGE });
  stores.push(store);
  const user = userEvent.setup();
  const view = render(<App store={store} />);
  return { store, user, ...view };
}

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
    themeColor: "apricot",
    personality: "Warm and concise.",
    soul: "You are Sunny, a helpful personal assistant.",
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    {
      id: "sess_1",
      botId: "bot_1",
      title: "Tokyo flight",
      lastOpenedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ]);
  server.messages.set("sess_1", []);
  server.bots.push({
    id: "bot_2",
    name: "Pip",
    themeColor: "mint-deep",
    personality: "Calm and organised.",
    soul: "You are Pip, a calm project helper.",
    modelConnectionId: "ai_gateway",
    modelId: "fake-model",
    autoMemory: true,
    computerMode: "auto",
    pinnedMachineId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  server.sessions.set("bot_2", [
    {
      id: "sess_2",
      botId: "bot_2",
      title: "Project notes",
      lastOpenedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ]);
  server.messages.set("sess_2", []);
  return server;
}

function renderLive(server: FakeLiveServer) {
  const store = createAppStore({ transport: server, storage: memoryStorage() });
  stores.push(store);
  const user = userEvent.setup();
  const view = render(<App store={store} />);
  return { store, user, ...view };
}

function openShared(store: AppStore): HTMLElement {
  act(() => store.openBots("shared"));
  return screen.getByRole("dialog");
}

describe("Milestone 1 Shared memory", () => {
  it("lists only owner-wide memories and edits, deletes and restores them", async () => {
    const { store, user } = setup();
    const panel = openShared(store);
    const list = within(panel).getByRole("list", { name: "Shared memories" });
    expect(within(list).getByText("Home airport is San Francisco (SFO).")).toBeTruthy();
    // Bot memories stay private and never leak into the shared list.
    expect(within(list).queryByText("Prefer nonstop flights.")).toBeNull();
    expect(within(list).queryByText("Use Markdown for project notes.")).toBeNull();
    expect(within(list).getByText("All bots")).toBeTruthy();

    await user.click(within(list).getByRole("button", { name: "Edit" }));
    const edit = within(list).getByLabelText("Memory text") as HTMLTextAreaElement;
    await user.clear(edit);
    await user.type(edit, "Home airport is Oakland (OAK).");
    await user.click(within(list).getByRole("button", { name: "Save" }));
    expect(within(list).getByText("Home airport is Oakland (OAK).")).toBeTruthy();

    await user.click(within(list).getByRole("button", { name: "Delete" }));
    expect(within(list).getByText("Removed")).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Restore" })).toBeTruthy();
    expect(
      within(panel).getByRole("button", { name: /^Shared memory/ }).textContent,
    ).toContain("0");

    await user.click(within(list).getByRole("button", { name: "Restore" }));
    expect(within(list).queryByText("Removed")).toBeNull();
    expect(within(list).getByRole("button", { name: "Edit" })).toBeTruthy();
  });

  it("shows inherited shared memories read-only on a bot memory page", async () => {
    const { store } = setup();
    const panel = openShared(store);
    act(() => store.expandBotsBot("sunny", "memory"));

    const inherited = within(panel).getByRole("list", {
      name: "Inherited shared memories",
    });
    expect(within(inherited).getByText("Home airport is San Francisco (SFO).")).toBeTruthy();
    expect(within(inherited).queryByRole("button")).toBeNull();

    const own = within(panel).getByRole("list", { name: "Memories for Sunny" });
    expect(within(own).getByText("Prefer nonstop flights.")).toBeTruthy();
    expect(within(own).queryByText("Home airport is San Francisco (SFO).")).toBeNull();
  });

  it("moves from a bot memory page to its own Shared memory view", async () => {
    const { store, user } = setup();
    act(() => store.openBots("bot", "sunny", "memory"));
    const panel = screen.getByRole("dialog");
    await user.click(within(panel).getByRole("button", { name: "Shared memory" }));

    expect(store.getState().modalStack).toEqual([{ name: "bots", view: "shared" }]);
    expect(
      within(panel).getByRole("button", { name: /^Shared memory/ }).getAttribute(
        "aria-current",
      ),
    ).toBe("page");
    expect(screen.getByText("Bots", { selector: "#modal-title" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Shared memory", level: 3 })).toBeTruthy();
    expect(within(panel).getByRole("region", { name: "Shared memory" })).toBeTruthy();
  });

  it("keeps Shared memory out of App settings", () => {
    const { store } = setup();
    act(() => store.openAppSettings("providers"));
    const panel = screen.getByRole("dialog");
    const nav = within(panel).getByRole("navigation", { name: "App settings" });
    const labels = within(nav)
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(labels).not.toContain("Shared memory");
    expect(within(panel).queryByText("Shared memory")).toBeNull();
  });

  it("saves a bot memory with the private bot scope for that page's bot", async () => {
    const server = serverWithBot();
    const { store, user } = renderLive(server);
    await screen.findByRole("button", { name: "App settings" });
    act(() => store.openBots("bot", "bot_2", "memory"));
    const panel = screen.getByRole("dialog");

    await user.type(within(panel).getByLabelText("New memory"), "Coffee order is flat white.");
    await user.click(within(panel).getByRole("button", { name: "Save memory" }));
    const own = await within(panel).findByRole("list", { name: "Memories for Pip" });
    await within(own).findByText("Coffee order is flat white.");

    const call = server.calls.find((entry) => entry.method === "createMemory");
    expect(call?.args[0]).toBe("bot_2");
    expect(call?.args[1]).toMatchObject({
      text: "Coffee order is flat white.",
      scope: "bot",
    });
    expect(server.memories.at(-1)).toMatchObject({ scope: "bot", botId: "bot_2" });

    // The private memory is not shared with every bot.
    act(() => store.openBots("shared"));
    expect(within(panel).queryByText("Coffee order is flat white.")).toBeNull();
  });

  it("asks before it saves random text, and never offers that for a key", async () => {
    const server = serverWithBot();
    const { store, user } = renderLive(server);
    await screen.findByRole("button", { name: "App settings" });
    act(() => store.openBots("bot", "bot_2", "memory"));
    const panel = screen.getByRole("dialog");
    const field = within(panel).getByLabelText("New memory") as HTMLTextAreaElement;
    expect(field.maxLength).toBe(1_000);
    const save = () => user.click(within(panel).getByRole("button", { name: "Save memory" }));
    const anyway = () => within(panel).queryByRole("button", { name: "Save anyway" });

    await user.type(field, "Use sk-" + "abcdefghij0123456789");
    await save();
    await within(panel).findByText(/looks like an API key/);
    expect(anyway()).toBeNull();

    await user.clear(field);
    await user.type(field, RANDOM);
    await save();
    await within(panel).findByText(/looks like a random code/);
    expect(server.memories).toHaveLength(0);
    // Other text is a new question.
    await user.type(field, " x");
    expect(anyway()).toBeNull();
    await save();
    await waitFor(() => expect(anyway()).toBeTruthy());
    await user.click(anyway()!);
    const own = await within(panel).findByRole("list", { name: "Memories for Pip" });
    await within(own).findByText(`${RANDOM} x`);

    await user.click(within(own).getByRole("button", { name: "Edit" }));
    await user.type(within(own).getByLabelText("Memory text"), "y");
    await user.click(within(own).getByRole("button", { name: "Save" }));
    await user.click(await within(own).findByRole("button", { name: "Save anyway" }));
    await within(own).findByText(`${RANDOM} xy`);
  });

  it("says why the last Dream failed, paused or left something out", async () => {
    const server = serverWithBot();
    const { store } = renderLive(server);
    await screen.findByRole("button", { name: "App settings" });
    const read = async (status: ApiDreamStatus) => {
      server.dreamStatus = status;
      act(() => store.openBots("bot", "bot_1", "memory"));
      act(() => store.openBots("bot", "bot_2", "memory"));
      return within(screen.getByRole("dialog"));
    };
    const at = Date.now();
    let page = await read({ failure: { at, reason: "model_failed", nextAt: null }, refused: null });
    await page.findByText(/^Last Dream failed \(.+ at .+\): the model did not answer\. It tries again after your next message\.$/);
    expect(page.getByText(/Earlier ones are not read\./)).toBeTruthy();
    page = await read({ failure: { at, reason: "daily_limit", nextAt: at + 3_600_000 }, refused: null });
    await page.findByText(/^Dream is paused: the daily usage limit was reached \(.+\)\. Next try: .+\.$/);
    page = await read({ failure: null, refused: { at, reasons: { duplicate: 1, quote: 2 } } });
    await page.findByText(/left out 3 changes: 2 without your exact words, 1 already saved\.$/);
    page = await read({ failure: null, refused: null });
    await waitFor(() => expect(page.queryByText(/Dream/)).toBeNull());
  });

  it("says when a list is full, and how many memories a reply could see", async () => {
    const server = serverWithBot();
    server.memories = Array.from({ length: 1_000 }, (_, i) => ({
      id: `mem_${i}`, botId: null, scope: "global" as const, kind: "fact" as const, text: `Fact ${i}`,
      sourceSessionId: null, createdAt: i, updatedAt: i,
    }));
    server.messages.set("sess_1", [
      { id: "m_1", sessionId: "sess_1", role: "user", text: "Hello", createdAt: 1 },
      { id: "m_2", sessionId: "sess_1", role: "assistant", text: "Hi there", runId: "run_1", createdAt: 2 },
      { id: "m_3", sessionId: "sess_1", role: "user", text: "Again", createdAt: 3 },
    ]);
    server.memoryUses.set("sess_1", [{ runId: "run_1", used: 80, total: 1_000 }]);
    const { store } = renderLive(server);
    // Memory use is folded into the reply's metadata disclosure by default.
    const entry = (await screen.findByText("Hi there")).closest(".entry") as HTMLElement;
    expect(entry.textContent).toContain("Hi there");
    expect(within(entry).queryByText("Used 80 of 1000 memories")).toBeNull();
    const toggle = within(entry).getByRole("button", { name: "80/1000 memories" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(within(entry).getByText("Used 80 of 1000 memories")).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // The next run says it on its own reply, also folded.
    act(() => {
      void server.emit("bot_1", { type: "run.memory", sessionId: "sess_1", runId: "run_2", used: 81, total: 1_000 });
      void server.emit("bot_1", {
        type: "session.message", sessionId: "sess_1",
        message: { id: "m_4", sessionId: "sess_1", role: "assistant", text: "Yes?", runId: "run_2", createdAt: 4 },
      });
    });
    const nextEntry = (await screen.findByText("Yes?")).closest(".entry") as HTMLElement;
    expect(within(nextEntry).queryByText("Used 81 of 1000 memories")).toBeNull();
    const nextToggle = within(nextEntry).getByRole("button", { name: "81/1000 memories" });
    fireEvent.click(nextToggle);
    expect(within(nextEntry).getByText("Used 81 of 1000 memories")).toBeTruthy();
    act(() => store.openBots("shared"));
    await screen.findByText(/This list is full \(1000 memories\)/);
  }, 20_000);
});
