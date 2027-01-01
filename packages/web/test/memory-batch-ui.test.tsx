import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  MEMORY_RETENTION_MS,
  type ApiLearnedItem,
  type ApiMemory,
  type ApiMemoryBatch,
  type ApiMemoryBatchChange,
} from "@tinybots/protocol";
import App from "../src/App";
import { LiveApiError } from "../src/lib/live";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeLiveServer } from "./fake-live";

const stores: AppStore[] = [];
const TEXT = "1 added, 1 updated, 1 removed";
const NOTE = "After Undo, Nova will not save these again unless you ask.";

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  localStorage.clear();
});

const memory = (id: string, text: string): ApiMemory => ({
  id, botId: "bot_1", scope: "bot", kind: "fact", text, sourceSessionId: "sess_1",
  author: "bot", authorBotId: "bot_1", createdAt: 1, updatedAt: 1,
});
const change = (extra: Partial<ApiMemoryBatchChange>, quote: string | null = "my words"): ApiMemoryBatchChange => ({
  action: "added", memory: null, previous: null, current: true,
  evidence: [{ sessionId: "sess_1", messageId: "m_1", start: 0, end: 8, quote }],
  ...extra,
});

function liveServer(batch: Partial<ApiMemoryBatch> = {}): FakeLiveServer {
  const server = new FakeLiveServer();
  server.connections[0] = {
    ...server.connections[0]!,
    status: "ready",
    config: { gatewayId: "gw", modelId: "fake-model" },
  };
  server.bots.push({
    id: "bot_1", name: "Nova", themeColor: "apricot", personality: "Warm.", soul: "Be kind.", soulVersion: 1,
    modelConnectionId: "ai_gateway", modelId: "fake-model", autoMemory: true, computerMode: "auto",
    pinnedMachineId: null, createdAt: 1, updatedAt: 1,
  });
  server.sessions.set("bot_1", [
    { id: "sess_1", botId: "bot_1", title: "Plans", lastOpenedAt: 2, createdAt: 1, updatedAt: 1 },
    { id: "sess_2", botId: "bot_1", title: "Later", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
  ]);
  server.messages.set("sess_1", [
    { id: "m_1", sessionId: "sess_1", role: "user", text: "I moved.", createdAt: 10 },
    { id: "m_2", sessionId: "sess_1", role: "assistant", text: "Noted.", createdAt: 20 },
  ]);
  server.memoryBatches.set("mbt_1", {
    id: "mbt_1", botId: "bot_1", modelId: "fake-model", messageCount: 3, createdAt: Date.now(), undoneAt: null,
    changes: [
      change({ memory: memory("a", "Has a boat") }, "bought a boat"),
      change({ action: "updated", memory: memory("b2", "Lives in Oslo"), previous: memory("b1", "Lives in Bergen") }, "moved to Oslo"),
      change({ action: "removed", previous: memory("c", "Owns a car") }, null),
    ],
    ...batch,
  });
  return server;
}

const row = (extra: Partial<ApiLearnedItem> = {}) =>
  ({ type: "batch", id: "mbt_1", botId: "bot_1", text: TEXT, at: Date.now(), sessionId: null, sessionTitle: null, ...extra }) as ApiLearnedItem;

const tidy = (server: FakeLiveServer, action: "applied" | "undone" = "applied", sessionIds = ["sess_1"]) =>
  void server.emit("bot_1", { type: "memory.tidied", action, batchId: "mbt_1", sessionIds, text: TEXT });

async function open(server: FakeLiveServer) {
  const store = createAppStore({ transport: server, storage: null as never });
  stores.push(store);
  render(<App store={store} />);
  await screen.findByText("Noted.");
  return { store, user: userEvent.setup() };
}

async function openLearned(server: FakeLiveServer) {
  const view = await open(server);
  act(() => view.store.openDeck("bot_1"));
  const box = await screen.findByRole("region", { name: "Learned" });
  await waitFor(() => expect(within(box).queryByText("Loading…")).toBeNull());
  return { ...view, box };
}

const line = () => document.querySelector<HTMLElement>(".memoryNotice")!;
const count = (server: FakeLiveServer, method: string) =>
  server.calls.filter((call) => call.method === method).length;
const lines = (box: HTMLElement) =>
  within(within(box).getByRole("list", { name: "Memory changes" })).getAllByRole("listitem").map((item) => item.textContent);

describe("the line in a chat", () => {
  it("M1 shows one line with what changed, and Undo", async () => {
    const server = liveServer();
    const { user, store } = await open(server);
    act(() => tidy(server));
    act(() => tidy(server));
    expect(document.querySelectorAll(".memoryNotice")).toHaveLength(1);
    expect(line().textContent).toBe(`Memory updated ${TEXT}UndoView${NOTE}`);
    const order = [...document.querySelectorAll("#thread .entry")].map(
      (entry) => entry.querySelector(".bubble")?.textContent ?? entry.textContent,
    );
    expect(order).toEqual(["I moved.", "Noted.", line().textContent]);
    expect(store.getState().sessions.filter((item) => item.memoryBatches)).toHaveLength(1);
    // Nothing is read until the owner looks.
    expect(count(server, "getMemoryBatch")).toBe(0);

    await user.click(within(line()).getByRole("button", { name: `View the memory change: ${TEXT}` }));
    await within(line()).findByText("Has a boat");
    expect(lines(line())).toEqual([
      "+Added: Has a boatYou wrote: “bought a boat”",
      "−Before: Lives in Bergen+Now: Lives in OsloYou wrote: “moved to Oslo”",
      "−Removed: Owns a carThe message was deleted.",
    ]);
    await user.click(within(line()).getByRole("button", { name: `Undo the memory change: ${TEXT}` }));
    await waitFor(() => expect(line().textContent).toBe(`Memory change undone ${TEXT}View`));
    // A replay of the first event does not bring Undo back.
    act(() => tidy(server));
    expect(line().textContent).toBe(`Memory change undone ${TEXT}View`);
  });

  it("M2 is there after a reload and only in its own chats", async () => {
    const server = liveServer();
    server.batchReceipts.set("sess_1", [
      { batchId: "mbt_0", text: "2 added", undone: true, at: Date.now() - 5 },
      { batchId: "mbt_1", text: TEXT, undone: false, at: Date.now() },
      { batchId: "mbt_old", text: "3 added", undone: false, at: Date.now() - MEMORY_RETENTION_MS - 1 },
    ]);
    const { store } = await open(server);
    expect([...document.querySelectorAll(".memoryNotice")].map((item) => item.textContent)).toEqual([
      // The old texts are gone after 30 days, so there is nothing to undo.
      "Memory updated 3 addedView",
      "Memory change undone 2 addedView",
      `Memory updated ${TEXT}UndoView${NOTE}`,
    ]);
    await act(async () => store.selectSession("sess_2"));
    expect(document.querySelectorAll(".memoryNotice")).toHaveLength(0);
    act(() => tidy(server, "applied", ["sess_1", "sess_2"]));
    expect(document.querySelectorAll(".memoryNotice")).toHaveLength(1);
    act(() => tidy(server, "undone", []));
    expect(line().textContent).toContain("Memory change undone");
  });

  it("M3 says when a change stayed, when Undo fails and when the details are gone", async () => {
    const server = liveServer({
      changes: [change({ memory: memory("a", "Has a boat"), current: false }), change({ memory: memory("b", "Has a dog") })],
    });
    const { user } = await open(server);
    act(() => tidy(server));
    await user.click(within(line()).getByRole("button", { name: /^View/ }));
    await within(line()).findByText("Has a boat");
    expect(lines(line())).toEqual([
      "+Added: Has a boatYou wrote: “my words” · Changed again later",
      "+Added: Has a dogYou wrote: “my words”",
    ]);
    const undo = server.undoMemoryBatch.bind(server);
    server.undoMemoryBatch = () => Promise.reject(new LiveApiError(500, "failed", "It did not work."));
    await user.click(within(line()).getByRole("button", { name: /^Undo/ }));
    expect((await within(line()).findByRole("status")).textContent).toBe("It did not work.");
    server.undoMemoryBatch = undo;
    await user.click(within(line()).getByRole("button", { name: /^Undo/ }));
    await within(line()).findByText("1 change stayed. It changed again later.");
    expect(within(line()).queryByRole("button", { name: /^Undo/ })).toBeNull();

    server.memoryBatches.clear();
    await user.click(within(line()).getByRole("button", { name: /^View/ }));
    expect((await within(line()).findByRole("alert")).textContent).toBe(
      "These details are gone. They are kept for 30 days.",
    );
  });

  it("M4 reads the memories again, but only for the bot on screen", async () => {
    const server = liveServer();
    server.bots.push({ ...server.bots[0]!, id: "bot_2", name: "Kit" });
    const { store } = await open(server);
    await waitFor(() => expect(store.getState().memoriesAvailable).toBe(true));
    const before = count(server, "getMemories");
    act(() => void server.emit("bot_2", { type: "memory.tidied", action: "applied", batchId: "x", sessionIds: [], text: TEXT }));
    expect(count(server, "getMemories")).toBe(before);
    server.memories.push(memory("a", "Has a boat"));
    act(() => tidy(server));
    await waitFor(() => expect(store.getState().memories.map((item) => item.text)).toEqual(["Has a boat"]));
    // A list nobody opened is not read.
    expect(count(server, "getLearned")).toBe(0);
  });
});

describe("Learned", () => {
  it("L1 shows a batch with its changes, and Undo for all of it", async () => {
    const server = liveServer();
    server.learned = [row()];
    const { user, box } = await openLearned(server);
    const item = box.querySelector<HTMLElement>("[data-learned-id=mbt_1]")!;
    expect(item.textContent).toBe(`Memory updated${TEXT} · Just nowUndo`);
    expect(count(server, "getMemoryBatch")).toBe(0);
    const head = within(item).getByRole("button", { name: /^Memory updated/ });
    expect(head.getAttribute("aria-expanded")).toBe("false");
    await user.click(head);
    await within(box).findByText("Lives in Bergen");
    expect(lines(box)).toHaveLength(3);
    await user.click(head);
    expect(within(box).queryByText("Lives in Bergen")).toBeNull();

    await user.click(within(item).getByRole("button", { name: `Undo the memory change: ${TEXT}` }));
    await waitFor(() => expect(box.querySelector("[data-learned-id=mbt_1]")!.textContent).toBe(`Undone${TEXT}`));
    expect(count(server, "undoMemoryBatch")).toBe(1);
  });

  it("L2 follows a dream and an undo made elsewhere", async () => {
    const server = liveServer();
    const { box } = await openLearned(server);
    server.learned = [row()];
    act(() => tidy(server));
    await within(box).findByText("Memory updated");
    // Also when the list can not be read at that moment.
    server.getLearned = () => Promise.reject(new LiveApiError(500, "failed", "failed"));
    act(() => tidy(server, "undone"));
    await waitFor(() => expect(within(box).queryByText("Memory updated")).toBeNull());
  });

  it("L3 keeps the row when Undo fails, and says what stayed when it works", async () => {
    const server = liveServer({ changes: [change({ current: false }), change({ current: false, memory: memory("b", "B") })] });
    server.learned = [row()];
    const { user, box } = await openLearned(server);
    const undo = server.undoMemoryBatch.bind(server);
    server.undoMemoryBatch = () => Promise.reject(new LiveApiError(500, "failed", "It did not work."));
    const press = () => user.click(within(box).getByRole("button", { name: /^Undo the memory change/ }));
    await press();
    expect((await within(box).findByRole("alert")).textContent).toBe("It did not work.");
    expect(within(box).getByText("Memory updated")).toBeTruthy();
    server.undoMemoryBatch = undo;
    await press();
    await within(box).findByText("2 changes stayed. They changed again later.");
    expect(within(box).queryByRole("alert")).toBeNull();
  });
});

describe("the demo", () => {
  it("X1 shows and undoes its batch in the work demo only", async () => {
    vi.stubEnv("DEV", true);
    window.history.replaceState(null, "", "/?demo=1&work=1");
    try {
      const store = createAppStore({ storage: null as never });
      stores.push(store);
      const session = () => store.getState().sessions.find((item) => item.memoryBatches);
      const id = session()!.memoryBatches![0]!.batchId;
      const batch = await store.loadMemoryBatch("sunny", id);
      if (typeof batch === "string") throw new Error(batch);
      const active = () => store.getState().memories.filter((item) => !item.deleted).map((item) => item.id);
      const now = batch.changes.flatMap((item) => item.memory?.id ?? []);
      const old = batch.changes.flatMap((item) => item.previous?.id ?? []);
      expect(active()).toEqual(expect.arrayContaining(now));
      expect(await store.undoMemoryBatch("sunny", id)).toBe(0);
      expect(active()).toEqual(expect.arrayContaining(old));
      expect(active().filter((item) => now.includes(item))).toEqual([]);
      expect(session()!.memoryBatches![0]!.undone).toBe(true);
    } finally {
      window.history.replaceState(null, "", "/");
      vi.unstubAllEnvs();
    }
  });
});
