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
  getLocalCacheStatus,
  projectCachedMessage,
  resetLocalCacheForTests,
  writeCacheScopeHint,
  writeRefreshSnapshot,
} from "../src/lib/local-cache";
import { readDraftsSnapshot } from "../src/lib/draft-storage";

const SCOPE = "dev_scope_ui";
const stores: AppStore[] = [];
let fake: FakeIndexedDB;
let originalIndexedDB: PropertyDescriptor | undefined;

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

function makeServer(messages: ApiMessage[], title = "Cloud chat"): FakeLiveServer {
  const server = new FakeLiveServer();
  server.connections[0] = {
    ...server.connections[0]!,
    status: "ready",
    config: { gatewayId: "gw", modelId: "fake-model" },
  };
  server.approvalDevice = { id: SCOPE, approvalWindowMinutes: 5 };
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
    { id: "sess_1", botId: "bot_1", title, lastOpenedAt: 1, createdAt: 1, updatedAt: 1 },
  ]);
  server.messages.set("sess_1", messages);
  return server;
}

async function seedPreview(
  title = "Cached title",
  text = "Old cached reply",
  options: { truncated?: boolean } = {},
): Promise<void> {
  writeCacheScopeHint(SCOPE);
  await writeRefreshSnapshot({
    scopeKey: SCOPE,
    activeBotId: "bot_1",
    openSessionByBot: { bot_1: "sess_1" },
    bots: [{ id: "bot_1", name: "Sunny", role: "Assistant", personality: "Warm", glyph: "sun", theme: "apricot" }],
    sessions: [{ id: "sess_1", botId: "bot_1", title, lastOpenedAt: 1, createdAt: 1, updatedAt: 1, archivedAt: null }],
    activeHistory: {
      botId: "bot_1",
      sessionId: "sess_1",
      title,
      lastOpenedAt: 1,
      coveredSeq: 3,
      snapshotSeq: 3,
      ...(options.truncated ? { truncated: true } : {}),
      messages: [projectCachedMessage({ id: "cached_1", sessionId: "sess_1", role: "assistant", text, createdAt: 1 })],
    },
  });
}

beforeEach(() => {
  originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  fake = new FakeIndexedDB();
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, writable: true, value: fake });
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
  if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
  else delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

describe("local cache UI", () => {
  it("renders the read-only preview instead of BootScreen with a neutral updating banner, then swaps to cloud data", async () => {
    await seedPreview();
    resetLocalCacheForTests();
    const cloud = makeServer([
      { id: "cloud_1", sessionId: "sess_1", role: "assistant", text: "Fresh from cloud", createdAt: 2 },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getBots = cloud.getBots.bind(cloud);
    cloud.getBots = async () => {
      await gate;
      return getBots();
    };
    const store = createAppStore({ transport: cloud, storage: localStorage });
    stores.push(store);
    render(<App store={store} />);
    await screen.findByText("Old cached reply");
    expect(screen.getByText(/本机副本 · 更新中/)).toBeTruthy();
    expect(store.getState().auth).not.toBe("ready");
    expect(cloud.presence).toEqual([]);
    expect(cloud.streamConnections).toBe(0);
    // The preview is read-only: a send from the composer produces no API call.
    const input = screen.getByLabelText("Message");
    await userEvent.type(input, "typed locally");
    await userEvent.keyboard("{Enter}");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cloud.calls.some((call) => call.method === "sendMessage")).toBe(false);
    expect(cloud.presence).toEqual([]);

    release();
    await screen.findByText("Fresh from cloud");
    await waitForCondition(() => store.getState().cacheView === "live");
    expect(screen.queryByText("Old cached reply")).toBeNull();
    expect(screen.queryByText(/本机副本/)).toBeNull();
  });

  it("shows the offline read-only banner with Retry after a network failure and recovers", async () => {
    await seedPreview("Offline cached title", "Readable while network is down");
    resetLocalCacheForTests();
    const cloud = makeServer([
      { id: "cloud_2", sessionId: "sess_1", role: "assistant", text: "Back online reply", createdAt: 3 },
    ]);
    let fail = true;
    const getBots = cloud.getBots.bind(cloud);
    cloud.getBots = async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (fail) throw new Error("network down");
      return getBots();
    };
    const store = createAppStore({ transport: cloud, storage: localStorage });
    stores.push(store);
    render(<App store={store} />);
    await screen.findByText("Readable while network is down");
    await screen.findByText(/本机副本 · 离线/);
    expect(store.getState().auth).not.toBe("error");
    const retry = screen.getByRole("button", { name: "Retry" });
    fail = false;
    await userEvent.click(retry);
    await screen.findByText("Back online reply");
    await waitForCondition(() => store.getState().cacheView === "live");
  });

  it("offers two-step clear in settings with the kept/deleted lists and an unchecked draft option", async () => {
    const cloud = makeServer([
      { id: "cloud_3", sessionId: "sess_1", role: "assistant", text: "Chat stays", createdAt: 1 },
    ], "Settings chat");
    const store = createAppStore({ transport: cloud, storage: localStorage });
    stores.push(store);
    await waitForCondition(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitForCondition(async () => (await getLocalCacheStatus()).histories > 0);
    store.setDraft("sess_1", "keep my draft");
    render(<App store={store} />);
    await screen.findByText("Chat stays");
    // Open the settings screen directly; desktop rail and mobile hub share this page body.
    store.openAppSettings("cache");
    const body = await waitFor(() => screen.getByTestId("app-settings-page"));
    expect(body.getAttribute("aria-label")).toBe("Local cache");
    await screen.findByText(/rebuildable copy/);

    await userEvent.click(screen.getByRole("button", { name: /Clear local cache…/ }));
    expect(screen.getByText(/tinybots-cache-v1/)).toBeTruthy();
    expect(screen.getByText(/trusted approval key \(tinybots-approval-key\)/)).toBeTruthy();
    expect(screen.getByText(/server chats, settings and credentials/)).toBeTruthy();
    const draftOption = screen.getByRole("checkbox", { name: /Also delete unsent drafts/ }) as HTMLInputElement;
    expect(draftOption.checked).toBe(false);
    // Nothing is deleted before confirmation.
    expect((await getLocalCacheStatus()).histories).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "Clear local cache" }));
    await waitForCondition(async () => (await getLocalCacheStatus()).histories === 0);
    await screen.findByText(/Local cache cleared/);
    expect(store.getState().cacheSuspended).toBe(true);
    expect(store.getState().sessions[0]!.messages.some((message) => message.text === "Chat stays")).toBe(true);
    expect(store.getState().sessions[0]!.draft).toBe("keep my draft");
    expect(readDraftsSnapshot(localStorage)?.drafts.sess_1).toBe("keep my draft");
    expect(cloud.calls.some((call) => call.method === "logout" || call.method === "deleteSession")).toBe(false);
  });

  it("surfaces a truncation notice in preview when cached history is truncated and clears it after authoritative load (F363-7)", async () => {
    await seedPreview("Partial chat", "Latest cached reply", { truncated: true });
    resetLocalCacheForTests();
    const cloud = makeServer([
      { id: "cloud_old", sessionId: "sess_1", role: "assistant", text: "Earlier online message", createdAt: 1 },
      { id: "cloud_new", sessionId: "sess_1", role: "assistant", text: "Latest online reply", createdAt: 2 },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getBots = cloud.getBots.bind(cloud);
    cloud.getBots = async () => {
      await gate;
      return getBots();
    };
    const store = createAppStore({ transport: cloud, storage: localStorage });
    stores.push(store);
    render(<App store={store} />);

    await screen.findByText("Latest cached reply");
    const notice = screen.getByText(/Showing recent cached messages only — earlier messages can be loaded when online/i);
    expect(notice.getAttribute("role")).toBe("status");

    release();
    await screen.findByText("Earlier online message");
    await waitForCondition(() => store.getState().cacheView === "live");
    expect(
      screen.queryByText(/Showing recent cached messages only — earlier messages can be loaded when online/i),
    ).toBeNull();
  });
});
