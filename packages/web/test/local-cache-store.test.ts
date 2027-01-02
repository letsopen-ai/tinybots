import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApiMessage } from "@tinybots/protocol";
import { createAppStore, type AppStore } from "../src/lib/store";
import { FakeIndexedDB } from "./fake-indexeddb";
import { FakeLiveServer, serverWithBot } from "./fake-live";
import {
  CACHE_DRAFTS_KEY,
  clearCacheScopeHint,
  getCacheEpoch,
  getLocalCacheStatus,
  readCacheScopeHint,
  readCachedHistory,
  resetLocalCacheForTests,
} from "../src/lib/local-cache";

const SCOPE = "dev_scope_cache";
const stores: AppStore[] = [];
let fake: FakeIndexedDB;
let originalIndexedDB: PropertyDescriptor | undefined;

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

function cloudMessage(id: string, role: "user" | "assistant", text: string, createdAt = 1): ApiMessage {
  return { id, sessionId: "sess_1", role, text, createdAt };
}

function cachedServer(options: { messages?: ApiMessage[]; title?: string } = {}): FakeLiveServer {
  const { server, session } = serverWithBot();
  server.approvalDevice = { id: SCOPE, approvalWindowMinutes: 5 };
  if (options.title) session.title = options.title;
  server.messages.set("sess_1", options.messages ?? []);
  return server;
}

function track(store: AppStore): AppStore {
  stores.push(store);
  return store;
}

async function seedCache(server: FakeLiveServer): Promise<AppStore> {
  const store = track(createAppStore({ transport: server, storage: localStorage }));
  await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
  await waitFor(async () => (await getLocalCacheStatus()).histories > 0);
  return store;
}

function reloadPage(): void {
  for (const store of stores.splice(0)) store.destroy();
  // Simulate a fresh document: module memory resets, IndexedDB/cookie/localStorage persist.
  resetLocalCacheForTests();
}

beforeEach(() => {
  originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  fake = new FakeIndexedDB();
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: fake,
  });
  localStorage.clear();
  clearCacheScopeHint();
  resetLocalCacheForTests();
});

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  resetLocalCacheForTests();
  localStorage.clear();
  clearCacheScopeHint();
  if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
  else delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

describe("local cache in the live store", () => {
  it("shows a read-only preview while refresh is pending, blocks writes at the action layer, then replaces it with cloud state and rewrites cache", async () => {
    const seed = await seedCache(
      cachedServer({
        title: "Old cached title",
        messages: [cloudMessage("m1", "user", "Old question", 1), cloudMessage("m2", "assistant", "Old cached reply", 2)],
      }),
    );
    expect(readCacheScopeHint()).toBe(SCOPE);
    expect(seed.getState().cacheView).toBe("live");
    reloadPage();

    const cloud = cachedServer({
      title: "Cloud title",
      messages: [cloudMessage("m1", "user", "Old question", 1), cloudMessage("m_new", "assistant", "Cloud reply", 3)],
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getBots = cloud.getBots.bind(cloud);
    cloud.getBots = async () => {
      await gate;
      return getBots();
    };
    const store = track(createAppStore({ transport: cloud, storage: localStorage }));
    await waitFor(() => store.getState().cacheView === "preview");
    const preview = store.getState();
    expect(preview.auth).not.toBe("ready");
    expect(preview.bots.map((bot) => bot.name)).toEqual(["Sunny"]);
    expect(preview.sessions[0]).toMatchObject({
      id: "sess_1",
      title: "Old cached title",
      fromCache: true,
      loaded: true,
    });
    expect(preview.sessions[0]!.messages.map((message) => message.text)).toEqual([
      "Old question",
      "Old cached reply",
    ]);
    expect(preview.sessions[0]!.run).toBeNull();
    // Preview makes no presence, WS, history or other API calls.
    expect(cloud.streamConnections).toBe(0);
    expect(cloud.presence).toEqual([]);
    expect(cloud.calls.filter((call) => call.method === "getHistory")).toHaveLength(0);

    // Action-layer refusal: send, run control, delete, settings/model changes.
    const beforeMessages = store.getState().sessions[0]!.messages.map((message) => message.id);
    store.sendMessage("Must not send", "sess_1");
    store.stopRun("sess_1");
    store.pauseRun("sess_1");
    store.togglePin("bot_1", "mac_1");
    store.setAutoMemory("bot_1", true);
    expect(store.selectModel("bot_1", "chatgpt")).toBe(false);
    expect(await store.archiveSession("sess_1")).toBe("本机副本为只读，联网更新完成后才能操作。");
    expect(await store.decideApproval("bot_1", "approval_x", { decision: "approve" } as never)).toMatch(/只读/);
    expect(cloud.calls.some((call) => ["sendMessage", "stop", "pause", "updateBot", "archiveSession", "resolveApproval"].includes(call.method))).toBe(false);
    expect(cloud.presence).toEqual([]);
    expect(store.getState().sessions[0]!.messages.map((message) => message.id)).toEqual(beforeMessages);
    // Draft editing stays local and works while previewing.
    store.setDraft("sess_1", "Draft while offline");
    expect(store.getState().sessions[0]!.draft).toBe("Draft while offline");

    release();
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    const liveState = store.getState();
    expect(liveState.sessions[0]!.title).toBe("Cloud title");
    expect(liveState.sessions[0]!.messages.map((message) => message.id)).toEqual(["m1", "m_new"]);
    expect(liveState.sessions[0]!.fromCache).toBeUndefined();
    expect(cloud.calls.filter((call) => call.method === "getHistory")).toHaveLength(1);
    expect(cloud.streamConnections).toBe(1);
    await waitFor(async () => {
      const cached = await readCachedHistory("sess_1");
      return cached?.messages.map((message) => message.id).join(",") === "m1,m_new" && cached.title === "Cloud title";
    });
  });

  it("discards a late hydration once real refresh data has arrived", async () => {
    await seedCache(
      cachedServer({
        title: "Cached before",
        messages: [cloudMessage("m_old", "assistant", "Stale preview", 1)],
      }),
    );
    reloadPage();
    fake.latencyMs = 40; // slow IDB read
    const cloud = cachedServer({
      title: "Fresh cloud title",
      messages: [cloudMessage("m_fresh", "assistant", "Fresh cloud reply", 2)],
    });
    const store = track(createAppStore({ transport: cloud, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(store.getState().sessions[0]!.title).toBe("Fresh cloud title");
    expect(store.getState().sessions[0]!.messages.map((message) => message.id)).toEqual(["m_fresh"]);
    expect(store.getState().cacheView).toBe("live");
  });

  it("keeps the preview as read-only offline on network failure and recovers on Retry/online", async () => {
    await seedCache(
      cachedServer({
        title: "Offline title",
        messages: [cloudMessage("m1", "assistant", "Available offline preview", 1)],
      }),
    );
    reloadPage();
    const cloud = cachedServer({
      title: "Recovered title",
      messages: [cloudMessage("m2", "assistant", "Recovered cloud reply", 2)],
    });
    let fail = true;
    const getBots = cloud.getBots.bind(cloud);
    cloud.getBots = async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (fail) throw new Error("network down");
      return getBots();
    };
    const store = track(createAppStore({ transport: cloud, storage: localStorage }));
    await waitFor(() => store.getState().cacheView === "preview");
    await waitFor(() => store.getState().cacheView === "offline");
    expect(store.getState().auth).not.toBe("error");
    expect(store.getState().bootError ?? null).toBeNull();
    expect(store.getState().sessions[0]!.messages.map((message) => message.text)).toEqual([
      "Available offline preview",
    ]);
    store.sendMessage("Still read-only", "sess_1");
    expect(cloud.calls.some((call) => call.method === "sendMessage")).toBe(false);

    fail = false;
    window.dispatchEvent(new Event("online"));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    expect(store.getState().sessions[0]!.title).toBe("Recovered title");
    expect(store.getState().sessions[0]!.messages.map((message) => message.id)).toEqual(["m2"]);
  });

  it("purges on 401 and sends the app back to sign in", async () => {
    await seedCache(
      cachedServer({ title: "Before 401", messages: [cloudMessage("m1", "assistant", "Cached", 1)] }),
    );
    reloadPage();
    const denied = new FakeLiveServer();
    denied.config.auth401 = true;
    const store = track(createAppStore({ transport: denied, storage: localStorage }));
    await waitFor(() => store.getState().auth === "signin");
    expect(store.getState().cacheView).toBe("none");
    expect(store.getState().bots).toEqual([]);
    expect(readCacheScopeHint()).toBeNull();
    await waitFor(async () => (await getLocalCacheStatus()).histories === 0);
    expect(fake.allRecords().filter((record) => !(record && typeof record === "object" && "lastAttemptAt" in record))).toEqual([]);
  });

  it("manual clear empties the cache, keeps the current chat, pauses writes, and only clears drafts when asked", async () => {
    const server = cachedServer({
      title: "Keep chat",
      messages: [cloudMessage("m1", "assistant", "Still on screen", 1)],
    });
    const store = await seedCache(server);
    store.setDraft("sess_1", "unsent draft");
    const callsBefore = server.calls.length;
    await store.clearLocalCache();
    expect(store.getState().cacheSuspended).toBe(true);
    expect(store.getState().sessions[0]!.messages.map((message) => message.text)).toEqual(["Still on screen"]);
    expect(store.getState().sessions[0]!.draft).toBe("unsent draft");
    expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toContain("unsent draft");
    expect(server.calls.length).toBe(callsBefore); // no server request / logout
    expect(readCacheScopeHint()).toBeNull();
    expect((await getLocalCacheStatus()).histories).toBe(0);

    // The cleared page stays paused: confirmed activity no longer writes back.
    const epoch = getCacheEpoch();
    server.emit("bot_1", {
      type: "session.message",
      sessionId: "sess_1",
      message: cloudMessage("m_live", "assistant", "New while paused", 2),
    });
    await waitFor(() => store.getState().sessions[0]!.messages.some((message) => message.id === "m_live"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await readCachedHistory("sess_1")).toBeNull();
    expect(getCacheEpoch()).toBe(epoch);

    // Separate opt-in draft deletion cannot be recovered.
    reloadPage();
    localStorage.setItem(CACHE_DRAFTS_KEY, JSON.stringify({ sess_1: "unsent draft" }));
    await track(createAppStore({ transport: server, storage: localStorage })).clearLocalCache({ includeDrafts: true });
    expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
  });

  it("writes only canonical confirmed messages: delta and optimistic sends never land, session.message debounces and run.finished flushes", async () => {
    const server = cachedServer({
      title: "Live cache",
      messages: [cloudMessage("m0", "assistant", "Already confirmed", 1)],
    });
    server.config.autoReply = false;
    await seedCache(server);
    const storedIds = async () => (await readCachedHistory("sess_1"))?.messages.map((m) => m.id);
    expect(await storedIds()).toEqual(["m0"]);

    // A streaming delta or partial spec never writes; the stored copy stays at
    // the last confirmed message.
    server.emit("bot_1", {
      type: "run.started",
      sessionId: "sess_1",
      run: {
        id: "run_1",
        botId: "bot_1",
        sessionId: "sess_1",
        sessionTitle: "Live cache",
        sourceSessionId: "sess_1",
        sourceSessionTitle: "Live cache",
        status: "running",
        startedAt: 100,
        updatedAt: 100,
      } as never,
    });
    server.emit("bot_1", {
      type: "run.delta",
      sessionId: "sess_1",
      runId: "run_1",
      text: "streaming half reply",
    });
    server.emit("bot_1", {
      type: "run.spec",
      sessionId: "sess_1",
      runId: "run_1",
      text: "{\"op\":\"add\"}",
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await storedIds()).toEqual(["m0"]);
    expect(JSON.stringify(await readCachedHistory("sess_1"))).not.toContain("streaming half reply");

    // Confirmed persisted session.message writes after the debounce.
    server.emit("bot_1", {
      type: "session.message",
      sessionId: "sess_1",
      message: cloudMessage("m_confirmed", "assistant", "Confirmed from WS", 101),
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await storedIds()).toEqual(["m0"]); // debounce not elapsed yet
    await waitFor(async () => (await storedIds())?.includes("m_confirmed") === true);
    expect(await storedIds()).toEqual(["m0", "m_confirmed"]);

    // run.finished with a canonical message flushes immediately (no 350 ms wait),
    // and a status-only finish writes no half reply.
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId: "run_1",
      status: "done",
      text: "Final reply",
      message: cloudMessage("m_final", "assistant", "Final reply", 102),
    } as never);
    await waitFor(async () => (await storedIds())?.includes("m_final") === true);
    expect(await storedIds()).toEqual(["m0", "m_confirmed", "m_final"]);
  });

  it("a server passkeyStep supersedes an in-flight or already shown preview", async () => {
    await seedCache(
      cachedServer({ title: "Cached before passkey", messages: [cloudMessage("m1", "assistant", "Preview text", 1)] }),
    );
    reloadPage();
    const gated = cachedServer({
      title: "Needs passkey",
      messages: [cloudMessage("m2", "assistant", "Server text", 2)],
    });
    gated.passkeyStep = "check";
    const store = track(createAppStore({ transport: gated, storage: localStorage }));
    await waitFor(() => store.getState().passkeyStep === "check");
    // Even if hydration finished late, the passkey gate remains authoritative.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(store.getState().passkeyStep).toBe("check");
    expect(store.getState().cacheView).not.toBe("preview");
    expect(store.getState().cacheView).not.toBe("offline");
  });
});
