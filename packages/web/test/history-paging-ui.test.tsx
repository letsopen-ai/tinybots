import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiMessage } from "@tinybots/protocol";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeIndexedDB } from "./fake-indexeddb";
import { FakeLiveServer } from "./fake-live";
import {
  clearCacheScopeHint,
  projectCachedBot,
  projectCachedMessage,
  projectCachedSession,
  resetLocalCacheForTests,
  writeCacheScopeHint,
  writeRefreshSnapshot,
} from "../src/lib/local-cache";

const SCOPE = "dev_scope_paging_ui";
const stores: AppStore[] = [];
let fake: FakeIndexedDB | null = null;
let originalIndexedDB: PropertyDescriptor | undefined;

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

function msg(index: number): ApiMessage {
  return {
    id: `m${String(index).padStart(3, "0")}`,
    sessionId: "sess_1",
    role: index % 2 === 0 ? "assistant" : "user",
    text: `Message ${index}`,
    createdAt: index,
  };
}

function range(from: number, to: number): ApiMessage[] {
  const out: ApiMessage[] = [];
  for (let index = from; index <= to; index += 1) out.push(msg(index));
  return out;
}

function makeServer(messages: ApiMessage[]): FakeLiveServer {
  const server = new FakeLiveServer();
  server.connections[0] = {
    ...server.connections[0]!,
    status: "ready",
    config: { gatewayId: "gw", modelId: "fake-model" },
  };
  server.approvalDevice = { id: SCOPE, approvalWindowMinutes: 5 };
  server.historyHighWater = 1_000;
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
    { id: "sess_1", botId: "bot_1", title: "Long chat", lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
  ]);
  server.messages.set("sess_1", messages);
  return server;
}

async function seedCache(messages: ApiMessage[]): Promise<void> {
  fake = new FakeIndexedDB();
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value: fake });
  writeCacheScopeHint(SCOPE);
  await writeRefreshSnapshot({
    scopeKey: SCOPE,
    activeBotId: "bot_1",
    openSessionByBot: { bot_1: "sess_1" },
    bots: [
      projectCachedBot({
        id: "bot_1",
        name: "Sunny",
        role: "Assistant",
        personality: "Warm",
        glyph: "sun",
        theme: "apricot",
      })!,
    ],
    sessions: [
      projectCachedSession({
        id: "sess_1",
        botId: "bot_1",
        title: "Long chat",
        kind: "chat",
        archivedAt: null,
        lastOpenedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as never)!,
    ],
    activeHistory: {
      botId: "bot_1",
      sessionId: "sess_1",
      title: "Long chat",
      lastOpenedAt: 1,
      coveredSeq: 300,
      snapshotSeq: 300,
      messages: messages.map(projectCachedMessage),
    },
  });
  resetLocalCacheForTests();
}

beforeEach(() => {
  originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  localStorage.clear();
  clearCacheScopeHint();
  resetLocalCacheForTests();
});

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.destroy();
  resetLocalCacheForTests();
  localStorage.clear();
  clearCacheScopeHint();
  if (fake) {
    if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
    else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    fake = null;
  }
});

describe("P1-3 history paging UI", () => {
  it("shows an earlier-messages control for a windowed chat and pages older messages in without losing the tail", async () => {
    const server = makeServer(range(1, 65));
    const store = createAppStore({ transport: server, storage: localStorage });
    stores.push(store);
    render(<App store={store} />);
    await screen.findByText("Message 65");
    // Only the newest 50 (16..65) are on screen; 1..15 wait on the server.
    expect(screen.getByText("Message 16")).toBeTruthy();
    expect(screen.queryByText("Message 15")).toBeNull();
    expect(screen.queryByText("Message 1")).toBeNull();
    const button = screen.getByRole("button", { name: "Load earlier messages" });
    await userEvent.click(button);
    await screen.findByText("Message 1");
    expect(screen.getByText("Message 15")).toBeTruthy();
    expect(screen.getByText("Message 65")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull());
    expect(store.getState().sessions[0]!.messages).toHaveLength(65);
  });

  it("keeps cached older messages visible after the first live page, marks them unverified, and clears the note once paged in", async () => {
    const all = range(1, 80);
    await seedCache(all);
    const server = makeServer(all);
    // Delay the network refresh until after the cached preview was asserted.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getBots = server.getBots.bind(server);
    server.getBots = async () => {
      await gate;
      return getBots();
    };
    const store = createAppStore({ transport: server, storage: localStorage });
    stores.push(store);
    render(<App store={store} />);

    // Preview: the complete cached chat is readable, read-only, no network yet.
    await screen.findByText("Message 1");
    expect(screen.getByText("Message 80")).toBeTruthy();
    expect(server.calls.filter((call) => call.method === "getHistory")).toHaveLength(0);
    expect(screen.queryByTestId("unverified-history-note")).toBeNull();
    release();

    await waitForCondition(() => {
      const state = store.getState();
      const session = state.sessions.find((item) => item.id === "sess_1");
      return state.auth === "ready" && state.cacheView === "live" && session?.loaded === true && !session.fromCache;
    });
    const live = store.getState().sessions.find((item) => item.id === "sess_1")!;
    // Cloud answered with its newest 50 only; the cached older 30 stay visible.
    expect(live.messages).toHaveLength(80);
    expect(live.messages.slice(0, 30).every((message) => message.unverified === true)).toBe(true);
    expect(live.messages.slice(30).every((message) => message.unverified === undefined)).toBe(true);
    await screen.findByTestId("unverified-history-note");
    expect(screen.getByText("Message 1")).toBeTruthy();
    expect(screen.getByText("Message 80")).toBeTruthy();

    // Page the older 30 in: they become verified and the note goes away.
    await userEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
    await waitFor(() =>
      expect(
        store.getState().sessions.find((item) => item.id === "sess_1")!.messages.every(
          (message) => message.unverified === undefined,
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.queryByTestId("unverified-history-note")).toBeNull());
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
    expect(screen.getByText("Message 1")).toBeTruthy();
    expect(store.getState().sessions[0]!.messages.map((message) => message.id)).toEqual(
      all.map((message) => message.id),
    );
  });
});
