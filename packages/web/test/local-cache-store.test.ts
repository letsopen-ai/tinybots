import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiMessage } from "@tinybots/protocol";
import type { ConnectProviderResult } from "../src/lib/api";
import { createAppStore, type AppActions, type AppStore } from "../src/lib/store";
import {
  createPreviewActionGuard,
  PREVIEW_ACTION_POLICY,
  PREVIEW_READONLY_MESSAGE,
  PreviewReadOnlyError,
  type PreviewActionPolicy,
} from "../src/lib/live-store";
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
  setCacheBudgetsForTests,
  setLocalCacheEnabled,
  writeCachedHistory,
  projectCachedMessage,
} from "../src/lib/local-cache";
import {
  beginDraftClear,
  CACHE_DRAFTS_GENERATION_PREFIX,
  CACHE_DRAFTS_INDEX_KEY,
  CACHE_DRAFTS_RECORD_PREFIX,
  clearAllDraftsStorage,
  clearLegacyDraftsStorage,
  DRAFT_LOCK_CLAIM_PREFIX,
  hasStoredDraftGenerations,
  nextDraftEpoch,
  readDraftsSnapshot,
  writeDraftRecord,
  writeDraftsSnapshot,
  type DraftStorage,
} from "../src/lib/draft-storage";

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

function setGeneration(epoch: number, drafts: Record<string, string>): void {
  localStorage.setItem(
    `${CACHE_DRAFTS_GENERATION_PREFIX}${epoch}`,
    JSON.stringify({ v: 2, epoch, drafts }),
  );
}

function generationKeysInStorage(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(CACHE_DRAFTS_GENERATION_PREFIX)) keys.push(key);
  }
  return keys.sort();
}

function storedDraftsEnvelope(): { v?: number; epoch?: number; drafts: Record<string, string> } | null {
  const snapshot = readDraftsSnapshot(localStorage);
  if (!snapshot) return null;
  return { v: 2, epoch: snapshot.epoch, drafts: snapshot.drafts };
}

function removeGeneration(epoch: number): void {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key) keys.push(key);
  }
  for (const key of keys) {
    if (
      key === `${CACHE_DRAFTS_GENERATION_PREFIX}${epoch}` ||
      key.startsWith(`${CACHE_DRAFTS_RECORD_PREFIX}${epoch}.`)
    ) {
      localStorage.removeItem(key);
    }
  }
}

function storedDrafts(): Record<string, string> {
  return storedDraftsEnvelope()?.drafts ?? {};
}

async function withControllableBroadcastChannel<T>(fn: () => Promise<T>): Promise<T> {
  const originalBC = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  ControllableBroadcastChannel.reset();
  resetLocalCacheForTests();
  Object.defineProperty(globalThis, "BroadcastChannel", {
    configurable: true,
    writable: true,
    value: ControllableBroadcastChannel,
  });
  try {
    return await fn();
  } finally {
    ControllableBroadcastChannel.reset();
    if (originalBC) Object.defineProperty(globalThis, "BroadcastChannel", originalBC);
    else delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    resetLocalCacheForTests();
  }
}

class ControllableBroadcastChannel {
  static hub = new Set<ControllableBroadcastChannel>();
  static created: ControllableBroadcastChannel[] = [];

  readonly name: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  paused = false;
  closed = false;
  readonly inbox: unknown[] = [];

  constructor(name: string) {
    this.name = name;
    ControllableBroadcastChannel.hub.add(this);
    ControllableBroadcastChannel.created.push(this);
  }

  postMessage(data: unknown): void {
    if (this.closed) return;
    const cloned = JSON.parse(JSON.stringify(data)) as unknown;
    for (const peer of ControllableBroadcastChannel.hub) {
      if (peer === this || peer.closed || peer.name !== this.name) continue;
      if (peer.paused) {
        peer.inbox.push(cloned);
      } else {
        peer.onmessage?.({ data: cloned } as MessageEvent);
      }
    }
  }

  deliverAll(): void {
    while (!this.closed && this.inbox.length > 0) {
      const next = this.inbox.shift();
      this.onmessage?.({ data: next } as MessageEvent);
    }
  }

  close(): void {
    this.closed = true;
    ControllableBroadcastChannel.hub.delete(this);
  }

  static reset(): void {
    ControllableBroadcastChannel.hub.clear();
    ControllableBroadcastChannel.created = [];
  }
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
  setCacheBudgetsForTests(null);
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
    expect(await store.archiveSession("sess_1")).toBe(false);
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
    expect(storedDrafts()).toEqual({ sess_1: "unsent draft" });
    expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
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
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 1, drafts: {} });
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

  it("skips cache writes for staleAfterReset sessions until authoritative history lands (F363-2)", async () => {
    const server = cachedServer({
      title: "Before reset",
      messages: [cloudMessage("m_pre", "assistant", "Stale pre-reset message", 1)],
    });
    server.config.autoReply = false;
    const store = await seedCache(server);
    expect((await readCachedHistory("sess_1"))?.messages.map((m) => m.id)).toEqual(["m_pre"]);

    // Prepare post-reset server state and intercept reset history reads.
    server.messages.set("sess_1", [cloudMessage("m_auth", "assistant", "Authoritative post-reset reply", 20)]);
    const origGetHistory = server.getHistory.bind(server);
    let historyMode: "slow_fail" | "slow_succeed" | "normal" = "slow_fail";
    let releaseHistory: (() => void) | null = null;
    server.getHistory = async (botId: string, sessionId: string) => {
      if (historyMode === "slow_fail") {
        await new Promise<void>((resolve) => {
          releaseHistory = resolve;
        });
        throw new Error("temporary history failure");
      }
      if (historyMode === "slow_succeed") {
        await new Promise<void>((resolve) => {
          releaseHistory = resolve;
        });
      }
      const history = await origGetHistory(botId, sessionId);
      return { ...history, lastSeq: 12, snapshotSeq: 12 };
    };

    // Server sends caught_up resetRequired; reset history is in flight and slow.
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 5,
      resetRequired: true,
      reason: "replay_limit_events",
    });
    await waitFor(() => releaseHistory !== null);

    // Buffered live events arrive after caught_up while the session is still staleAfterReset.
    server.emit("bot_1", {
      type: "session.message",
      sessionId: "sess_1",
      message: cloudMessage("m_buf_msg", "assistant", "Buffered message during reset", 10),
    });
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId: "run_buf",
      status: "done",
      text: "Buffered finished during reset",
      message: cloudMessage("m_buf_done", "assistant", "Buffered finished during reset", 11),
    } as never);

    // Wait past the 350 ms debounce: stale pre-reset messages must NOT be written under the new epoch.
    await new Promise((resolve) => setTimeout(resolve, 420));
    expect(await readCachedHistory("sess_1")).toBeNull();
    expect(JSON.stringify(fake.allRecords())).not.toContain("Stale pre-reset message");

    // Even if the reset history request fails, subsequent live events still must not write stale history.
    releaseHistory!();
    releaseHistory = null;
    await waitFor(() => store.getState().toast !== null);
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId: "run_buf_2",
      status: "done",
      text: "Still stale",
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await readCachedHistory("sess_1")).toBeNull();
    expect(JSON.stringify(fake.allRecords())).not.toContain("Stale pre-reset message");

    // Once a subsequent authoritative reset refresh succeeds, cache is written cleanly with authoritative history.
    historyMode = "slow_succeed";
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 12,
      resetRequired: true,
      reason: "cursor_ahead",
    });
    await waitFor(() => releaseHistory !== null);
    releaseHistory!();
    await waitFor(async () => {
      const cached = await readCachedHistory("sess_1");
      return cached?.messages.map((m) => m.id).join(",") === "m_auth";
    });
    expect(store.getState().sessions[0]!.messages.map((m) => m.id)).toContain("m_auth");
    expect(JSON.stringify(fake.allRecords())).not.toContain("Stale pre-reset message");
  });

  it("cross-tab clear during slow hydration cancels hydrating and never renders cleared preview (F363-3)", async () => {
    const seedServer = cachedServer({
      title: "Sensitive cached chat",
      messages: [cloudMessage("m_secret", "assistant", "Must never flash after clear", 1)],
    });
    const tabB = await seedCache(seedServer);
    expect(readCacheScopeHint()).toBe(SCOPE);

    // Slow down IDB so Tab A stays in `hydrating` while Tab B clears.
    fake.latencyMs = 50;
    const cloudA = cachedServer({
      title: "Cloud A",
      messages: [cloudMessage("m_cloud", "assistant", "Cloud reply", 2)],
    });
    let releaseNetwork!: () => void;
    const networkGate = new Promise<void>((resolve) => {
      releaseNetwork = resolve;
    });
    const origGetBots = cloudA.getBots.bind(cloudA);
    cloudA.getBots = async () => {
      await networkGate;
      return origGetBots();
    };

    const tabA = track(createAppStore({ transport: cloudA, storage: localStorage }));
    const observedViews: Array<string | undefined> = [tabA.getState().cacheView];
    let sawCachedMessages = false;
    const unsub = tabA.subscribe(() => {
      const s = tabA.getState();
      observedViews.push(s.cacheView);
      if (s.sessions.some((sess) => sess.messages.some((m) => m.id === "m_secret"))) {
        sawCachedMessages = true;
      }
    });

    expect(tabA.getState().cacheView).toBe("hydrating");

    // Tab B clears while Tab A's IDB hydration is still in flight.
    await tabB.clearLocalCache();

    // Wait long enough for the slow IDB hydration transaction to settle.
    await new Promise((resolve) => setTimeout(resolve, 300));
    unsub();

    expect(sawCachedMessages).toBe(false);
    expect(observedViews).not.toContain("preview");
    expect(observedViews).not.toContain("offline");
    expect(tabA.getState().cacheView).toBe("none");
    expect(tabA.getState().hydratedScope).toBeNull();
    expect(tabA.getState().cacheSuspended).toBe(true);
    expect(tabA.getState().bots).toEqual([]);
    expect(tabA.getState().sessions).toEqual([]);

    releaseNetwork();
    await waitFor(() => tabA.getState().auth === "ready");
    expect(tabA.getState().cacheSuspended).toBe(true);
  });

  it("simulated BroadcastChannel clear during slow hydration cancels hydrating even without shared store call (F363-3)", async () => {
    await seedCache(
      cachedServer({
        title: "Broadcast cached chat",
        messages: [cloudMessage("m_bc", "assistant", "Cleared via BroadcastChannel", 1)],
      }),
    );
    reloadPage();

    fake.latencyMs = 80;
    const cloudA = cachedServer({ title: "Cloud A", messages: [] });
    let releaseNetwork!: () => void;
    const networkGate = new Promise<void>((resolve) => {
      releaseNetwork = resolve;
    });
    const origGetBots = cloudA.getBots.bind(cloudA);
    cloudA.getBots = async () => {
      await networkGate;
      return origGetBots();
    };

    const tabA = track(createAppStore({ transport: cloudA, storage: localStorage }));
    const observedViews: Array<string | undefined> = [tabA.getState().cacheView];
    const unsub = tabA.subscribe(() => observedViews.push(tabA.getState().cacheView));
    expect(tabA.getState().cacheView).toBe("hydrating");

    const peerChannel = new BroadcastChannel("tinybots-cache");
    peerChannel.postMessage({ type: "cleared", reason: "user_clear" });
    await waitFor(() => tabA.getState().cacheView === "none" && tabA.getState().cacheSuspended === true);

    await new Promise((resolve) => setTimeout(resolve, 400));
    peerChannel.close();
    unsub();

    expect(observedViews).not.toContain("preview");
    expect(observedViews).not.toContain("offline");
    expect(tabA.getState().cacheView).toBe("none");
    expect(tabA.getState().hydratedScope).toBeNull();
    expect(tabA.getState().cacheSuspended).toBe(true);

    releaseNetwork();
    await waitFor(() => tabA.getState().auth === "ready");
  });

  it("clearing with includeDrafts wipes drafts in other tabs so later typing never writes old drafts back (F363-4)", async () => {
    const serverA = cachedServer({
      title: "Chat 1",
      messages: [cloudMessage("m1", "assistant", "Hello", 1)],
    });
    const secondSession = {
      id: "sess_2",
      botId: "bot_1",
      title: "Chat 2",
      lastOpenedAt: 2,
      createdAt: 1,
      updatedAt: 2,
    };
    serverA.sessions.get("bot_1")!.push(secondSession);
    serverA.messages.set("sess_2", []);

    const serverB = cachedServer({
      title: "Chat 1",
      messages: [cloudMessage("m1", "assistant", "Hello", 1)],
    });
    serverB.sessions.get("bot_1")!.push({ ...secondSession });
    serverB.messages.set("sess_2", []);

    const tabA = await seedCache(serverA);
    const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
    await waitFor(() => tabB.getState().auth === "ready");

    tabA.setDraft("sess_1", "Tab A draft 1");
    tabB.setDraft("sess_1", "Tab B secret draft 1");
    tabB.setDraft("sess_2", "Tab B secret draft 2");
    tabB.setDeckDraft("bot_1", "Tab B deck draft");
    expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("Tab B secret draft 1");
    expect(tabB.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("Tab B secret draft 2");
    expect(tabB.getState().deckDrafts?.bot_1).toBe("Tab B deck draft");

    // Tab A clears cache WITH includeDrafts: true.
    await tabA.clearLocalCache({ includeDrafts: true });

    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 1, drafts: {} });
    expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
    expect(tabA.getState().sessions.every((s) => s.draft === "")).toBe(true);
    expect(tabB.getState().sessions.every((s) => s.draft === "")).toBe(true);
    expect(tabB.getState().deckDrafts).toBeUndefined();

    // Tab B now types in sess_2: localStorage must only contain the new draft, never the deleted ones.
    tabB.setDraft("sess_2", "Brand new draft");
    const persisted = storedDrafts();
    expect(persisted).toEqual({ sess_2: "Brand new draft" });
    expect(JSON.stringify(persisted)).not.toContain("Tab B secret draft 1");
    expect(JSON.stringify(persisted)).not.toContain("Tab B secret draft 2");
    expect(JSON.stringify(persisted)).not.toContain("Tab A draft 1");
  });

  it("clearing without includeDrafts keeps drafts intact in other tabs (F363-4)", async () => {
    const serverA = cachedServer({
      title: "Chat 1",
      messages: [cloudMessage("m1", "assistant", "Hello", 1)],
    });
    const serverB = cachedServer({
      title: "Chat 1",
      messages: [cloudMessage("m1", "assistant", "Hello", 1)],
    });

    const tabA = await seedCache(serverA);
    const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
    await waitFor(() => tabB.getState().auth === "ready");

    tabB.setDraft("sess_1", "Keep this unsent draft");
    tabB.setDeckDraft("bot_1", "Keep this deck draft");

    // Default clear (includeDrafts omitted / false) must NOT clear drafts in Tab A or Tab B.
    await tabA.clearLocalCache();

    expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("Keep this unsent draft");
    expect(tabB.getState().deckDrafts?.bot_1).toBe("Keep this deck draft");
    expect(storedDrafts()).toEqual({
      sess_1: "Keep this unsent draft",
    });

    // A BroadcastChannel cleared message with includeDrafts: true and a valid draftsEpoch wipes drafts too.
    const peerChannel = new BroadcastChannel("tinybots-cache");
    peerChannel.postMessage({
      type: "cleared",
      reason: "user_clear",
      includeDrafts: true,
      draftsEpoch: 1,
    });
    await waitFor(
      () =>
        tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft === "" &&
        tabB.getState().deckDrafts === undefined,
    );
    expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 1, drafts: {} });
    expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}1`]);
    peerChannel.close();
    tabB.setDraft("sess_1", "After peer broadcast");
    expect(storedDrafts()).toEqual({
      sess_1: "After peer broadcast",
    });
  });

  it("runtime enable after starting disabled sets scope hint, writes snapshot/history and enables subsequent live writes without reload (F363-5)", async () => {
    setLocalCacheEnabled(false);
    const server = cachedServer({
      title: "Started disabled",
      messages: [cloudMessage("m1", "user", "Hi", 1), cloudMessage("m2", "assistant", "Hello", 2)],
    });
    server.config.autoReply = false;
    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready");
    expect(store.getState().cacheView).toBe("none");
    expect(readCacheScopeHint()).toBeNull();
    expect(await readCachedHistory("sess_1")).toBeNull();

    // Enable local cache at runtime without reloading the page.
    store.setLocalCacheEnabled(true);
    expect(store.getState().cacheView).toBe("live");
    expect(store.getState().cacheSuspended).toBe(false);
    expect(store.getState().hydratedScope).toBe(SCOPE);
    expect(readCacheScopeHint()).toBe(SCOPE);

    await waitFor(async () => {
      const cached = await readCachedHistory("sess_1");
      return cached?.messages.map((m) => m.id).join(",") === "m1,m2";
    });
    const status = await getLocalCacheStatus();
    expect(status.enabled).toBe(true);
    expect(status.suspended).toBe(false);
    expect(status.histories).toBe(1);
    expect(status.messages).toBe(2);

    // Subsequent confirmed WS messages also write to IDB.
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId: "run_after_enable",
      status: "done",
      text: "After enable",
      message: cloudMessage("m3", "assistant", "After enable", 3),
    } as never);
    await waitFor(async () => (await readCachedHistory("sess_1"))?.messages.some((m) => m.id === "m3") === true);

    // Disabling at runtime still suspends and stops further writes.
    store.setLocalCacheEnabled(false);
    expect(store.getState().cacheSuspended).toBe(true);
    expect(store.getState().cacheView).toBe("none");
    server.emit("bot_1", {
      type: "run.finished",
      sessionId: "sess_1",
      runId: "run_after_disable",
      status: "done",
      text: "After disable",
      message: cloudMessage("m4", "assistant", "After disable", 4),
    } as never);
    await waitFor(() => store.getState().sessions[0]!.messages.some((m) => m.id === "m4"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await readCachedHistory("sess_1")).toBeNull();
    const rawDump = JSON.stringify(fake.allRecords());
    expect(rawDump).toContain("After enable");
    expect(rawDump).not.toContain("After disable");
  });

  it("runtime enable triggers refresh when approvalDevice id is not yet available (F363-5)", async () => {
    setLocalCacheEnabled(false);
    const server = cachedServer({
      title: "Deferred device",
      messages: [cloudMessage("m1", "assistant", "Ready", 1)],
    });
    // Start without an approvalDevice id, then provide one on the subsequent refresh.
    server.approvalDevice = null;
    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready");
    expect(store.getState().approvalDevice).toBeNull();
    expect(readCacheScopeHint()).toBeNull();

    server.approvalDevice = { id: SCOPE, approvalWindowMinutes: 5 };
    store.setLocalCacheEnabled(true);
    await waitFor(() => store.getState().cacheView === "live" && readCacheScopeHint() === SCOPE);
    await waitFor(async () => (await readCachedHistory("sess_1"))?.messages.map((m) => m.id).join(",") === "m1");
  });

  it("populates cacheTruncated on preview and on-demand cached session load, and clears it on authoritative load (F363-7)", async () => {
    setCacheBudgetsForTests({ globalBytes: 100_000, sessionBytes: 2200 });
    const bigMessages: ApiMessage[] = [];
    for (let i = 0; i < 6; i += 1) {
      bigMessages.push(cloudMessage(`m_${i}`, "assistant", `${i}:${"x".repeat(900)}`, i + 1));
    }
    const seedServer = cachedServer({ title: "Truncated chat", messages: bigMessages });
    seedServer.sessions.get("bot_1")!.push({
      id: "sess_2",
      botId: "bot_1",
      title: "Second truncated chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 2,
    });
    seedServer.messages.set("sess_2", []);
    await seedCache(seedServer);
    // Also cache a truncated history for sess_2 to test on-demand preview switching.
    await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_2",
      title: "Second truncated chat",
      lastOpenedAt: 0,
      coveredSeq: 2,
      snapshotSeq: 2,
      truncated: true,
      messages: [projectCachedMessage({ id: "s2_m1", sessionId: "sess_2", role: "assistant", text: "Recent only", createdAt: 2 })],
    });
    expect((await readCachedHistory("sess_1"))?.truncated).toBe(true);
    reloadPage();

    const cloud = cachedServer({
      title: "Truncated chat",
      messages: [cloudMessage("m_full", "assistant", "Full online history", 10)],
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
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.cacheTruncated).toBe(true);

    // Switching to sess_2 in preview loads its cached history on-demand and surfaces cacheTruncated.
    store.selectSession("sess_2");
    await waitFor(() => store.getState().sessions.find((s) => s.id === "sess_2")?.loaded === true);
    expect(store.getState().sessions.find((s) => s.id === "sess_2")?.cacheTruncated).toBe(true);

    // Switch back and release cloud refresh: authoritative history clears cacheTruncated.
    store.selectSession("sess_1");
    release();
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.cacheTruncated).toBeUndefined();
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.fromCache).toBeUndefined();
  });

  it("classifies every store action exhaustively and enforces contract-correct preview refusals + PREVIEW_READONLY rejection (F363-8)", async () => {
    await seedCache(
      cachedServer({
        title: "Readonly check",
        messages: [cloudMessage("m1", "assistant", "Cached message", 1)],
      }),
    );
    reloadPage();

    const cloud = cachedServer({ title: "Cloud", messages: [] });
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

    // Exhaustive check: every action key on the store is classified, and every classified key exists.
    const storeActionKeys = Object.keys(store)
      .filter((key) => key !== "getState" && key !== "subscribe")
      .sort();
    const policyKeys = Object.keys(PREVIEW_ACTION_POLICY).sort();
    expect(storeActionKeys).toEqual(policyKeys);
    for (const key of storeActionKeys) {
      expect(typeof (store as unknown as Record<string, unknown>)[key]).toBe("function");
      expect(Object.prototype.hasOwnProperty.call(PREVIEW_ACTION_POLICY, key)).toBe(true);
    }

    // Representative refused actions return contract-correct values (never truthy strings for booleans/voids).
    expect(store.sendMessage("blocked", "sess_1")).toBeUndefined();
    expect(store.retryMessage("sess_1", "m1")).toBeUndefined();
    expect(store.discardFailedMessage("sess_1", "m1")).toBeUndefined();
    expect(store.clickReply("sess_1", "m1", "el", "click")).toBeUndefined();
    expect(store.createSession("bot_1")).toBeUndefined();
    expect(await store.dismissPasskeyNotice("n1")).toBeUndefined();
    expect(await store.loadDeck("bot_1")).toBeUndefined();
    expect(await store.acknowledgeUsageNotices(["u1"])).toBeUndefined();

    expect(store.selectModel("bot_1", "chatgpt")).toBe(false);
    expect(store.simulateCodeEntry()).toBe(false);
    expect(await store.archiveSession("sess_1")).toBe(false);
    expect(await store.restoreSession("sess_1")).toBe(false);
    expect(await store.deleteSession("sess_1")).toBe(false);
    expect(await store.renameBot("bot_1", "New")).toBe(false);
    expect(await store.saveSoul("bot_1", { personality: "p", soul: "s" })).toBe(false);
    expect(await store.editMemory("mem_1", "text")).toBe(false);
    expect(await store.deleteRoutine("r1")).toBe(false);
    expect(await store.deleteWork("bot_1", "w1")).toBe(false);

    expect(store.addMachineNote("mac_1", "note")).toBe(PREVIEW_READONLY_MESSAGE);
    expect(store.approveComputer("mac", null)).toBe(PREVIEW_READONLY_MESSAGE);
    expect(await store.deleteBot("bot_1")).toBe(PREVIEW_READONLY_MESSAGE);
    expect(await store.renameSession("sess_1", "New")).toBe(PREVIEW_READONLY_MESSAGE);
    expect(await store.decideApproval("bot_1", "a1", "allow_once")).toBe(PREVIEW_READONLY_MESSAGE);

    expect(await store.loadStepRules("bot_1")).toBeNull();
    expect(await store.loadDreamStatus("bot_1")).toBeNull();
    expect(await store.loadSoulVersions("bot_1")).toBeNull();
    expect(await store.loadWorkDetail("bot_1", "w1")).toBeNull();

    expect(await store.agentControl("bot_1", "c1", { action: "cancel" } as never)).toEqual({
      ok: false,
      error: PREVIEW_READONLY_MESSAGE,
    });
    expect(await store.submitForm("sess_1", "m1", { blockId: "b1", elementId: "e1", values: {} } as never)).toEqual({
      ok: false,
      message: PREVIEW_READONLY_MESSAGE,
    });
    expect(await store.addPasskey("key")).toEqual({
      status: "failed",
      message: PREVIEW_READONLY_MESSAGE,
    });
    expect(await store.logout()).toEqual({
      ok: false,
      conflict: false,
      signedOut: false,
      message: PREVIEW_READONLY_MESSAGE,
    });
    expect(await store.setRequirePasskey(true)).toMatchObject({
      cancelled: false,
      failure: PREVIEW_READONLY_MESSAGE,
    });
    expect(await store.connectProvider({} as never)).toEqual({
      ok: false,
      failure: PREVIEW_READONLY_MESSAGE,
      saved: false,
      needsConfirmation: false,
      existing: null,
      connectorId: null,
      name: null,
      host: null,
      toolCount: null,
      testError: null,
      enabledForBot: false,
    });
    await expect(store.loadChatGptModels()).rejects.toMatchObject({
      name: "PreviewReadOnlyError",
      code: "PREVIEW_READONLY",
    });
    await expect(store.loadProviderModels("openrouter")).rejects.toMatchObject({
      name: "PreviewReadOnlyError",
      code: "PREVIEW_READONLY",
    });

    // No server/network mutations or presence occurred during preview.
    expect(cloud.streamConnections).toBe(0);
    expect(cloud.presence).toEqual([]);
    expect(cloud.calls.filter((call) => call.method !== "getBots" && call.method !== "getConnections" && call.method !== "getMachines" && call.method !== "getPasskeys")).toEqual([]);

    // Unlisted / unknown actions are explicitly rejected with PREVIEW_READONLY (sync throws, async rejects).
    let readOnly = true;
    let syncRan = false;
    let asyncRan = false;
    const guarded = createPreviewActionGuard(
      {
        unknownSyncAction() {
          syncRan = true;
          return "ok";
        },
        async unknownAsyncAction() {
          asyncRan = true;
          return "ok";
        },
      },
      () => readOnly,
    );
    let syncErr: unknown;
    try {
      guarded.unknownSyncAction();
    } catch (error) {
      syncErr = error;
    }
    expect(syncErr).toBeInstanceOf(PreviewReadOnlyError);
    expect((syncErr as PreviewReadOnlyError).code).toBe("PREVIEW_READONLY");
    expect(syncRan).toBe(false);

    await expect(guarded.unknownAsyncAction()).rejects.toMatchObject({
      name: "PreviewReadOnlyError",
      code: "PREVIEW_READONLY",
    });
    expect(asyncRan).toBe(false);

    readOnly = false;
    expect(guarded.unknownSyncAction()).toBe("ok");
    expect(await guarded.unknownAsyncAction()).toBe("ok");
    expect(syncRan).toBe(true);
    expect(asyncRan).toBe(true);

    release();
    await waitFor(() => store.getState().auth === "ready");
  });

  it("N371-5: PREVIEW_ACTION_POLICY refusal return shapes match every AppActions return contract at compile time", () => {
    type PolicyRefusalReturn<P extends PreviewActionPolicy> = P extends "refuse_void"
      ? void
      : P extends "refuse_async_void"
        ? Promise<void>
        : P extends "refuse_false"
          ? boolean
          : P extends "refuse_async_false"
            ? Promise<boolean>
            : P extends "refuse_error_string"
              ? string
              : P extends "refuse_async_error_string"
                ? Promise<string>
                : P extends "refuse_async_null"
                  ? Promise<null>
                  : P extends "refuse_async_ok_error"
                    ? Promise<{ ok: false; error: string }>
                    : P extends "refuse_async_ok_message"
                      ? Promise<{ ok: false; message: string }>
                      : P extends "refuse_async_status_failed"
                        ? Promise<{ status: "failed"; message: string }>
                        : P extends "refuse_async_removal"
                          ? Promise<{
                              ok: false;
                              conflict: false;
                              signedOut: false;
                              message: string;
                            }>
                          : P extends "refuse_async_failure"
                            ? Promise<{ cancelled: false; failure: string; connector: null }>
                            : P extends "refuse_async_connect_provider"
                              ? Promise<ConnectProviderResult>
                              : P extends "refuse_reject_async"
                                ? Promise<never>
                                : never;

    type ContractCheck = {
      [K in keyof AppActions]: (typeof PREVIEW_ACTION_POLICY)[K] extends "allow"
        ? true
        : PolicyRefusalReturn<(typeof PREVIEW_ACTION_POLICY)[K]> extends ReturnType<
              NonNullable<AppActions[K]>
            >
          ? true
          : ["refusal return shape does not satisfy AppActions return type", K];
    };

    // Every value in ContractCheck must be `true`; any mismatch fails `tsc --noEmit`.
    type AssertAllTrue<T extends Record<string, true>> = T;
    const verified: AssertAllTrue<ContractCheck> | null = null;
    expect(verified).toBeNull();
  });

  it("N371-3(a): rollback reset with no live events drops rolled-back message from memory, IDB, and reload preview", async () => {
    const server = cachedServer({
      title: "Rollback clean",
      messages: [
        cloudMessage("m1", "user", "Keep 1", 1),
        cloudMessage("m2", "assistant", "Keep 2", 2),
        cloudMessage("m_rolled", "assistant", "Rolled back by server", 3),
      ],
    });
    server.config.autoReply = false;
    const origGetHistory = server.getHistory.bind(server);
    let historySeq = 180;
    server.getHistory = async (botId: string, sessionId: string) => {
      const history = await origGetHistory(botId, sessionId);
      return { ...history, lastSeq: historySeq, snapshotSeq: historySeq };
    };

    const store = await seedCache(server);
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.messages.map((m) => m.id)).toEqual([
      "m1",
      "m2",
      "m_rolled",
    ]);

    // Server rolls back to seq 10 and drops m_rolled.
    server.messages.set("sess_1", [
      cloudMessage("m1", "user", "Keep 1", 1),
      cloudMessage("m2", "assistant", "Keep 2", 2),
    ]);
    historySeq = 10;

    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 10,
      resetRequired: true,
      reason: "cursor_ahead",
    });

    await waitFor(() => {
      const ids = store.getState().sessions.find((s) => s.id === "sess_1")?.messages.map((m) => m.id);
      return ids?.join(",") === "m1,m2";
    });
    await waitFor(async () => {
      const cached = await readCachedHistory("sess_1");
      return cached?.messages.map((m) => m.id).join(",") === "m1,m2";
    });

    // Reload preview only shows surviving messages, never m_rolled.
    reloadPage();
    const nextServer = cachedServer({ title: "Rollback clean", messages: [] });
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const nextGetBots = nextServer.getBots.bind(nextServer);
    nextServer.getBots = async () => {
      await reloadGate;
      return nextGetBots();
    };
    const reloaded = track(createAppStore({ transport: nextServer, storage: localStorage }));
    await waitFor(() => reloaded.getState().cacheView === "preview");
    expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.messages.map((m) => m.id)).toEqual([
      "m1",
      "m2",
    ]);
    releaseReload();
    await waitFor(() => reloaded.getState().auth === "ready");
  });

  it("N371-3(b): rollback reset racing a post-reset live event drops pre-reset m_rolled from UI+cache while keeping the post-reset message across reload", async () => {
    const server = cachedServer({
      title: "Rollback race",
      messages: [
        cloudMessage("m1", "user", "Keep 1", 1),
        cloudMessage("m2", "assistant", "Keep 2", 2),
        cloudMessage("m_rolled", "assistant", "Pre-reset rolled back", 3),
      ],
    });
    server.config.autoReply = false;
    const origGetHistory = server.getHistory.bind(server);
    let historySeq = 180;
    let holdHistory = false;
    let releaseResetHistory: (() => void) | null = null;
    server.getHistory = async (botId: string, sessionId: string) => {
      if (holdHistory) {
        await new Promise<void>((resolve) => {
          releaseResetHistory = resolve;
        });
      }
      const history = await origGetHistory(botId, sessionId);
      return { ...history, lastSeq: historySeq, snapshotSeq: historySeq };
    };

    const store = await seedCache(server);
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.messages.map((m) => m.id)).toEqual([
      "m1",
      "m2",
      "m_rolled",
    ]);

    // Server rolls back to seq 10 (without m_rolled) and holds the reset history
    // response so a post-reset live event (seq 11) arrives while it is in flight.
    server.messages.set("sess_1", [
      cloudMessage("m1", "user", "Keep 1", 1),
      cloudMessage("m2", "assistant", "Keep 2", 2),
    ]);
    historySeq = 10;
    holdHistory = true;

    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 10,
      resetRequired: true,
      reason: "cursor_ahead",
    });
    await waitFor(() => releaseResetHistory !== null);

    // Post-reset live event (seq 11) arrives during the in-flight reset history request.
    server.deliverEvent("bot_1", {
      seq: 11,
      botId: "bot_1",
      at: 200,
      type: "session.message",
      sessionId: "sess_1",
      message: cloudMessage("m_post_reset", "assistant", "Post-reset live reply", 200),
    });

    // Let authoritative history (snapshotSeq 10, [m1, m2]) resolve.
    holdHistory = false;
    releaseResetHistory!();

    await waitFor(() => {
      const ids = store.getState().sessions.find((s) => s.id === "sess_1")?.messages.map((m) => m.id);
      return ids?.join(",") === "m1,m2,m_post_reset";
    });
    expect(
      store.getState().sessions.find((s) => s.id === "sess_1")?.messages.map((m) => m.id),
    ).toEqual(["m1", "m2", "m_post_reset"]);

    // Cache must also drop m_rolled and persist [m1, m2, m_post_reset].
    await waitFor(async () => {
      const cached = await readCachedHistory("sess_1");
      return cached?.messages.map((m) => m.id).join(",") === "m1,m2,m_post_reset";
    });
    const cached = await readCachedHistory("sess_1");
    expect(cached?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m_post_reset"]);
    expect(cached?.coveredSeq).toBe(11);

    // Reloading into preview shows the exact post-reset set without m_rolled.
    reloadPage();
    const nextServer = cachedServer({ title: "Rollback race", messages: [] });
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const nextGetBots = nextServer.getBots.bind(nextServer);
    nextServer.getBots = async () => {
      await reloadGate;
      return nextGetBots();
    };
    const reloaded = track(createAppStore({ transport: nextServer, storage: localStorage }));
    await waitFor(() => reloaded.getState().cacheView === "preview");
    expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.messages.map((m) => m.id)).toEqual([
      "m1",
      "m2",
      "m_post_reset",
    ]);
    releaseReload();
    await waitFor(() => reloaded.getState().auth === "ready");
  });

  it("N371-6: receiving cross-tab includeDrafts clear also removes stale localStorage map while keeping epoch dedupe", async () => {
    await withControllableBroadcastChannel(async () => {
      const server = cachedServer({
        title: "Draft race",
        messages: [cloudMessage("m1", "assistant", "Hello", 1)],
      });
      const tabB = await seedCache(server);
      tabB.setDraft("sess_1", "Stale draft written right before broadcast");
      expect(storedDrafts()).toEqual({
        sess_1: "Stale draft written right before broadcast",
      });

      // Simulate Tab A having cleared storage earlier, then Tab B's pre-broadcast
      // write putting the old map back in localStorage right before Tab B receives
      // Tab A's BroadcastChannel frame.
      const peerChannel = new BroadcastChannel("tinybots-cache");
      peerChannel.postMessage({
        type: "suspended",
        reason: "user_clear",
        includeDrafts: true,
        draftsEpoch: 77,
        epoch: 77,
      });

      expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 77, drafts: {} });
      expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
      expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}77`]);

      // User types a brand-new draft in Tab B after the suspended frame; repeated
      // same-epoch suspended/cleared frames must NOT wipe it.
      tabB.setDraft("sess_1", "Fresh draft after clear");
      peerChannel.postMessage({
        type: "suspended",
        reason: "user_clear",
        includeDrafts: true,
        draftsEpoch: 77,
        epoch: 77,
      });
      peerChannel.postMessage({
        type: "cleared",
        reason: "user_clear",
        includeDrafts: true,
        draftsEpoch: 77,
        epoch: 77,
      });
      expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
        "Fresh draft after clear",
      );
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 77,
        drafts: { sess_1: "Fresh draft after clear" },
      });
      peerChannel.close();
    });
  });

  it("issue #374: frozen tab processing an older includeDrafts broadcast late clears its own stale draft without deleting another tab's newer post-clear draft, and subsequent edits preserve other chats' drafts", async () => {
    await withControllableBroadcastChannel(async () => {
      let tabC: AppStore | null = null;
      let resetFreshCache: (() => void) | null = null;
      try {
        const secondSession = {
          id: "sess_2",
          botId: "bot_1",
          title: "Chat 2",
          lastOpenedAt: 2,
          createdAt: 1,
          updatedAt: 2,
        };
        const withSecondSession = (s: FakeLiveServer) => {
          s.sessions.get("bot_1")!.push({ ...secondSession });
          s.messages.set("sess_2", []);
          return s;
        };

        const serverA = withSecondSession(
          cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] }),
        );
        const serverB = withSecondSession(
          cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] }),
        );
        const serverC = withSecondSession(
          cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] }),
        );

        const tabA = await seedCache(serverA);
        const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
        await waitFor(() => tabB.getState().auth === "ready");
        const channelsBeforeC = ControllableBroadcastChannel.created.length;

        // Create Tab C from a fresh module instance so it has its own BroadcastChannel
        // and does not receive the in-process notifyLocal fan-out from Tab A.
        vi.resetModules();
        const freshStoreMod = await import("../src/lib/store");
        const freshCacheMod = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod.resetLocalCacheForTests;
        tabC = freshStoreMod.createAppStore({ transport: serverC, storage: localStorage });
        await waitFor(() => tabC!.getState().auth === "ready");

        const channelC = ControllableBroadcastChannel.created[channelsBeforeC];
        expect(channelC).toBeDefined();
        // Freeze Tab C's channel before Tab A clears drafts.
        channelC!.paused = true;

        tabC.setDraft("sess_1", "Tab C pre-clear stale draft");
        tabC.setDeckDraft("bot_1", "Tab C pre-clear deck draft");
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab C pre-clear stale draft",
        );

        // Tab A clears cache with includeDrafts: true (A and B advance to draft epoch 1;
        // C queues the BroadcastChannel frames while frozen).
        await tabA.clearLocalCache({ includeDrafts: true });
        const clearEpoch = storedDraftsEnvelope()?.epoch;
        expect(clearEpoch).toBe(1);
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 1, drafts: {} });
        expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
        expect(channelC!.inbox.length).toBeGreaterThanOrEqual(2);
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab C pre-clear stale draft",
        );

        // Tab B types a brand-new post-clear draft at draft epoch 1.
        tabB.setDraft("sess_1", "Tab B brand-new post-clear draft");
        expect(storedDrafts()).toEqual({ sess_1: "Tab B brand-new post-clear draft" });

        // Frozen Tab C unfreezes and processes A's older includeDrafts frames late.
        channelC!.deliverAll();

        // C's own stale in-memory drafts are cleared, while B's newer draft survives in storage.
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(tabC.getState().deckDrafts).toBeUndefined();
        expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B brand-new post-clear draft",
        );
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: clearEpoch,
          drafts: { sess_1: "Tab B brand-new post-clear draft" },
        });

        // Round 3 finding 1: Tab C edits a DIFFERENT chat (sess_2) at the same generation
        // while keeping a post-clear deckDraft. It must merge into storage instead of erasing B's sess_1 draft.
        tabC.setDeckDraft("bot_1", "Tab C post-clear deck draft");
        tabC.setDraft("sess_2", "Tab C post-clear sess_2 draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: clearEpoch,
          drafts: {
            sess_1: "Tab B brand-new post-clear draft",
            sess_2: "Tab C post-clear sess_2 draft",
          },
        });
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B brand-new post-clear draft",
        );
        expect(tabC.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe(
          "Tab C post-clear sess_2 draft",
        );
        expect(tabC.getState().deckDrafts?.bot_1).toBe("Tab C post-clear deck draft");

        // Clean up Tab C and simulate a full reload to verify BOTH B's and C's drafts persist.
        tabC.destroy();
        tabC = null;
        resetFreshCache();
        resetFreshCache = null;

        reloadPage();
        const reloadedServer = withSecondSession(
          cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] }),
        );
        const reloaded = track(createAppStore({ transport: reloadedServer, storage: localStorage }));
        await waitFor(() => reloaded.getState().auth === "ready");
        expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B brand-new post-clear draft",
        );
        expect(reloaded.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe(
          "Tab C post-clear sess_2 draft",
        );
      } finally {
        tabC?.destroy();
        resetFreshCache?.();
      }
    });
  });

  it("issue #374: a second legitimate includeDrafts clear at a newer epoch deletes drafts typed after the first clear across tabs", async () => {
    const serverA = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    const serverB = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });

    const tabA = await seedCache(serverA);
    const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
    await waitFor(() => tabB.getState().auth === "ready");

    tabA.setDraft("sess_1", "Draft before first clear");
    await tabA.clearLocalCache({ includeDrafts: true });
    const firstClearEpoch = storedDraftsEnvelope()?.epoch;
    expect(firstClearEpoch).toBe(1);
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: firstClearEpoch, drafts: {} });
    expect(tabA.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
    expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

    // Tab B types a new draft after the first clear.
    tabB.setDraft("sess_1", "Draft after first clear");
    tabB.setDeckDraft("bot_1", "Deck draft after first clear");
    expect(storedDraftsEnvelope()).toEqual({
      v: 2,
      epoch: firstClearEpoch,
      drafts: { sess_1: "Draft after first clear" },
    });

    // Second legitimate clear advances draft epoch to first + 1 and wipes memory + storage.
    await tabA.clearLocalCache({ includeDrafts: true });
    const secondClearEpoch = storedDraftsEnvelope()?.epoch;
    expect(secondClearEpoch).toBe(firstClearEpoch! + 1);
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: secondClearEpoch, drafts: {} });
    expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}${secondClearEpoch}`]);
    expect(tabA.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
    expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
    expect(tabB.getState().deckDrafts).toBeUndefined();

    // Typing after the second clear records the newer epoch.
    tabB.setDraft("sess_1", "Draft after second clear");
    expect(storedDraftsEnvelope()).toEqual({
      v: 2,
      epoch: secondClearEpoch,
      drafts: { sess_1: "Draft after second clear" },
    });
  });

  it("issue #374: delayed lower-epoch broadcast does not clear memory or storage and same-epoch frames stay idempotent", async () => {
    await withControllableBroadcastChannel(async () => {
      const server = cachedServer({ title: "Out of order", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
      const tabB = await seedCache(server);
      tabB.setDraft("sess_1", "Initial draft");

      const peerChannel = new BroadcastChannel("tinybots-cache");
      // Advance Tab B to epoch 50 via a clear, then type a fresh draft at epoch 50.
      peerChannel.postMessage({
        type: "suspended",
        reason: "user_clear",
        includeDrafts: true,
        draftsEpoch: 50,
        epoch: 50,
      });
      expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 50, drafts: {} });

      tabB.setDraft("sess_1", "Epoch 50 draft");
      tabB.setDeckDraft("bot_1", "Epoch 50 deck draft");

      // Delayed broadcasts with lower epochs (10, 49) and repeated epoch 50 frames
      // are delivered deterministically and must preserve everything.
      peerChannel.postMessage({ type: "suspended", reason: "user_clear", includeDrafts: true, draftsEpoch: 10, epoch: 10 });
      peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, draftsEpoch: 49, epoch: 49 });
      peerChannel.postMessage({ type: "suspended", reason: "user_clear", includeDrafts: true, draftsEpoch: 50, epoch: 50 });
      peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, draftsEpoch: 50, epoch: 50 });

      expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("Epoch 50 draft");
      expect(tabB.getState().deckDrafts?.bot_1).toBe("Epoch 50 deck draft");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 50,
        drafts: { sess_1: "Epoch 50 draft" },
      });

      // If this generation's entry vanished, a late older frame must not
      // lower the stored marker below the generation this tab already knows.
      removeGeneration(50);
      peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, draftsEpoch: 40, epoch: 40 });
      expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 50, drafts: {} });
      expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("Epoch 50 draft");
      // The same-generation draft can still be re-persisted over its tombstone.
      tabB.setDraft("sess_1", "Epoch 50 draft restored");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 50,
        drafts: { sess_1: "Epoch 50 draft restored" },
      });
      peerChannel.close();
    });
  });

  it("issue #374: reload/back-compat reads legacy plain-map drafts, upgrades to v2 on edit, handles malformed shapes safely, and respects v2 epochs across reload", async () => {
    await withControllableBroadcastChannel(async () => {
      // 1) Legacy plain-map format loads intact, stays epoch 0 until cleared, upgrades to v2 generation key on edit (removing legacy base), and is cleared by includeDrafts clear.
      localStorage.setItem(CACHE_DRAFTS_KEY, JSON.stringify({ sess_1: "legacy draft", nonString: 123 }));
      const server1 = cachedServer({ title: "Legacy", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
      const store1 = track(createAppStore({ transport: server1, storage: localStorage }));
      await waitFor(() => store1.getState().auth === "ready");
      expect(store1.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("legacy draft");

      store1.setDraft("sess_1", "legacy draft edited");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 0,
        drafts: { sess_1: "legacy draft edited" },
      });
      expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
      expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}0`]);

      await store1.clearLocalCache({ includeDrafts: true });
      expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 1, drafts: {} });
      expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}1`]);
      expect(store1.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

      // 1b) Legacy base holding an old single-key v2 envelope migrates seamlessly.
      reloadPage();
      localStorage.clear();
      localStorage.setItem(
        CACHE_DRAFTS_KEY,
        JSON.stringify({ v: 2, epoch: 7, drafts: { sess_1: "migrated base v2 draft" } }),
      );
      const migrateStore = track(
        createAppStore({ transport: cachedServer({ title: "Migrate", messages: [] }), storage: localStorage }),
      );
      await waitFor(() => migrateStore.getState().auth === "ready");
      expect(migrateStore.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
        "migrated base v2 draft",
      );
      migrateStore.setDraft("sess_1", "migrated and edited");
      expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 7,
        drafts: { sess_1: "migrated and edited" },
      });

      // 2) v2 generation stored drafts survive reload; late duplicate frame at stored epoch preserves them; clear at stored+1 writes tombstone.
      reloadPage();
      localStorage.clear();
      setGeneration(42, { sess_1: "persisted v2 draft" });
      const server2 = cachedServer({ title: "Reload v2", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
      const store2 = track(createAppStore({ transport: server2, storage: localStorage }));
      await waitFor(() => store2.getState().auth === "ready");
      expect(store2.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("persisted v2 draft");

      const peerChannel = new BroadcastChannel("tinybots-cache");
      peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, draftsEpoch: 42, epoch: 42 });
      expect(store2.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("persisted v2 draft");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 42,
        drafts: { sess_1: "persisted v2 draft" },
      });

      peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, draftsEpoch: 43, epoch: 43 });
      expect(store2.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 43, drafts: {} });
      expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}43`]);
      peerChannel.close();

      // 3) Malformed / unknown shapes never crash or turn metadata into fake drafts.
      const malformedValues = [
        "{not valid json",
        JSON.stringify([1, 2, 3]),
        JSON.stringify({ v: 3, epoch: 5, drafts: { sess_1: "future" }, meta: "must not leak" }),
        JSON.stringify({ v: 2, epoch: -1, drafts: { sess_1: "bad epoch" }, note: "must not leak" }),
        JSON.stringify({ v: 2, epoch: 5, drafts: "not an object", note: "must not leak" }),
        JSON.stringify({ epoch: 5, drafts: { sess_1: "missing v" }, extra: "must not leak" }),
      ];
      for (const raw of malformedValues) {
        reloadPage();
        localStorage.clear();
        localStorage.setItem(CACHE_DRAFTS_KEY, raw);
        localStorage.setItem(`${CACHE_DRAFTS_GENERATION_PREFIX}99`, raw);
        localStorage.setItem(
          `${CACHE_DRAFTS_GENERATION_PREFIX}50`,
          JSON.stringify({ v: 2, epoch: 51, drafts: { sess_1: "mismatched epoch" } }),
        );
        const malformedServer = cachedServer({ title: "Malformed", messages: [] });
        const malformedStore = track(createAppStore({ transport: malformedServer, storage: localStorage }));
        await waitFor(() => malformedStore.getState().auth === "ready");
        expect(malformedStore.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        // Typing creates a clean v2 map with only the new draft, no leaked metadata keys.
        malformedStore.setDraft("sess_1", "clean draft");
        expect(storedDrafts()).toEqual({ sess_1: "clean draft" });
      }
    });
  });

  it("issue #374: large/max-safe-integer epoch comparisons and generation-isolated writes prevent stale tabs from overwriting newer storage", async () => {
    await withControllableBroadcastChannel(async () => {
      const largeEpoch = Number.MAX_SAFE_INTEGER - 1; // 9_007_199_254_740_990
      setGeneration(largeEpoch, { sess_1: "high-epoch draft" });
      const server = cachedServer({ title: "Large epoch", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
      const store = track(createAppStore({ transport: server, storage: localStorage }));
      await waitFor(() => store.getState().auth === "ready");
      expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("high-epoch draft");

      const peerChannel = new BroadcastChannel("tinybots-cache");
      // Lower epoch => preserved (delivered synchronously).
      peerChannel.postMessage({
        type: "cleared",
        reason: "user_clear",
        includeDrafts: true,
        draftsEpoch: largeEpoch - 1,
        epoch: 1,
      });
      // Equal epoch => preserved (delivered synchronously).
      peerChannel.postMessage({
        type: "cleared",
        reason: "user_clear",
        includeDrafts: true,
        draftsEpoch: largeEpoch,
        epoch: 2,
      });
      expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("high-epoch draft");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: largeEpoch,
        drafts: { sess_1: "high-epoch draft" },
      });

      // Higher epoch (Number.MAX_SAFE_INTEGER) => tombstone written + memory cleared + older key cleaned up.
      peerChannel.postMessage({
        type: "cleared",
        reason: "user_clear",
        includeDrafts: true,
        draftsEpoch: Number.MAX_SAFE_INTEGER,
        epoch: 3,
      });
      expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: Number.MAX_SAFE_INTEGER, drafts: {} });
      expect(generationKeysInStorage()).toEqual([
        `${CACHE_DRAFTS_GENERATION_PREFIX}${Number.MAX_SAFE_INTEGER}`,
      ]);
      peerChannel.close();

      // Rollover past Number.MAX_SAFE_INTEGER: a real clear allocates strictly greater
      // (2^53 = 9007199254740992), and a subsequent clear steps by IEEE-754 ULP (+2).
      store.setDraft("sess_1", "draft at MAX_SAFE_INTEGER");
      await store.clearLocalCache({ includeDrafts: true });
      const postMaxSafeEpoch = Number.MAX_SAFE_INTEGER + 1; // 9007199254740992 (2^53)
      expect(postMaxSafeEpoch).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
      expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: postMaxSafeEpoch, drafts: {} });
      expect(generationKeysInStorage()).toEqual([
        `${CACHE_DRAFTS_GENERATION_PREFIX}${postMaxSafeEpoch}`,
      ]);

      // A stale writer at MAX_SAFE_INTEGER cannot restore over postMaxSafeEpoch.
      expect(
        writeDraftsSnapshot(localStorage, {
          epoch: Number.MAX_SAFE_INTEGER,
          drafts: { sess_1: "stale max-safe restore" },
        }),
      ).toBe(true);
      expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: postMaxSafeEpoch, drafts: {} });

      // Next clear from 2^53 steps by ULP (+2) to 9007199254740994 and stays strictly increasing.
      const nextAfterTwoTo53 = await beginDraftClear(localStorage);
      expect(nextAfterTwoTo53).toBe(9007199254740994);
      expect(nextAfterTwoTo53).toBeGreaterThan(postMaxSafeEpoch);
      expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: nextAfterTwoTo53, drafts: {} });

      // Generation isolation: a stale-generation write (epoch 5) cannot overwrite or delete a newer-epoch generation.
      reloadPage();
      localStorage.clear();
      const newerEpoch = 9_000_000_000_000;
      setGeneration(newerEpoch, { sess_1: "newer tab draft" });

      expect(
        writeDraftsSnapshot(localStorage, {
          epoch: 5,
          drafts: { sess_1: "stale overwrite attempt" },
        }),
      ).toBe(true);
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: newerEpoch,
        drafts: { sess_1: "newer tab draft" },
      });

      expect(writeDraftsSnapshot(localStorage, { epoch: 5, drafts: {} })).toBe(true);
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: newerEpoch,
        drafts: { sess_1: "newer tab draft" },
      });
    });
  });

  it("issue #374: generation tombstone isolates stale-generation writes before broadcast delivery, allows same-epoch writes, and persists on erasing the last draft", async () => {
    await withControllableBroadcastChannel(async () => {
      let staleTab: AppStore | null = null;
      let resetFreshCache: (() => void) | null = null;
      try {
        const serverA = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverB = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverStale = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });

        const tabA = await seedCache(serverA);
        const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
        await waitFor(() => tabB.getState().auth === "ready");
        const channelsBeforeStale = ControllableBroadcastChannel.created.length;

        // Create a stale-generation tab in a separate module instance with a paused BroadcastChannel.
        vi.resetModules();
        const freshStoreMod = await import("../src/lib/store");
        const freshCacheMod = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod.resetLocalCacheForTests;
        staleTab = freshStoreMod.createAppStore({ transport: serverStale, storage: localStorage });
        await waitFor(() => staleTab!.getState().auth === "ready");

        const staleChannel = ControllableBroadcastChannel.created[channelsBeforeStale];
        expect(staleChannel).toBeDefined();
        staleChannel!.paused = true;

        staleTab.setDraft("sess_1", "Stale pre-clear draft");
        expect(storedDrafts()).toEqual({ sess_1: "Stale pre-clear draft" });

        // Tab A clears drafts: tombstone `{ v: 2, epoch: 1, drafts: {} }` lands in generation 1.
        await tabA.clearLocalCache({ includeDrafts: true });
        const clearEpoch = storedDraftsEnvelope()?.epoch;
        expect(clearEpoch).toBe(1);
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });
        expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: clearEpoch, drafts: {} });

        // A stale gen-0 storage write (or erase) landing AFTER clear only touches gen 0; gen 1 tombstone still wins.
        writeDraftsSnapshot(localStorage, { epoch: 0, drafts: { sess_1: "Stale post-clear write attempt" } });
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });
        expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: clearEpoch, drafts: {} });

        writeDraftsSnapshot(localStorage, { epoch: 0, drafts: {} });
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });
        writeDraftsSnapshot(localStorage, { epoch: 0, drafts: { sess_1: "Stale draft before broadcast" } });
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });

        // When stale tab later processes the clear broadcast, its memory clears and logical storage remains clean.
        staleChannel!.deliverAll();
        expect(staleTab.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });

        // A draft typed at the tombstone's own epoch (Tab B at clearEpoch) overwrites generation 1 and cleans up gen 0.
        tabB.setDraft("sess_1", "Same-epoch post-clear draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: clearEpoch,
          drafts: { sess_1: "Same-epoch post-clear draft" },
        });
        expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}${clearEpoch}`]);

        // Erasing the last draft writes an empty tombstone at clearEpoch (NOT null),
        // so an older-generation write still cannot resurrect cleared drafts.
        tabB.setDraft("sess_1", "");
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });
        expect(localStorage.getItem(`${CACHE_DRAFTS_GENERATION_PREFIX}${clearEpoch}`)).not.toBeNull();

        writeDraftsSnapshot(localStorage, { epoch: 0, drafts: { sess_1: "Resurrected after erase" } });
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });

        // Reload confirms cleared drafts never reappear.
        staleTab.destroy();
        staleTab = null;
        resetFreshCache();
        resetFreshCache = null;

        reloadPage();
        const reloaded = track(
          createAppStore({ transport: cachedServer({ title: "Chat", messages: [] }), storage: localStorage }),
        );
        await waitFor(() => reloaded.getState().auth === "ready");
        expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      } finally {
        staleTab?.destroy();
        resetFreshCache?.();
      }
    });
  });

  it("issue #374 regression (finding 1): cache-only clear (includeDrafts: false) does not advance draft generation or disable draft saving in open tabs", async () => {
    const serverA = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    const serverB = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });

    // Tab A opens while cache epoch is low and draft storage is empty (draft generation 0).
    const tabA = await seedCache(serverA);
    const cacheEpochBefore = getCacheEpoch();

    // Cache-only clear advances global cache epoch without touching drafts.
    await tabA.clearLocalCache({ includeDrafts: false });
    expect(getCacheEpoch()).toBeGreaterThan(cacheEpochBefore);

    // Tab B opens fresh after the cache-only clear, types a draft, then erases it.
    const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
    await waitFor(() => tabB.getState().auth === "ready");
    tabB.setDraft("sess_1", "Temporary draft in Tab B");
    tabB.setDraft("sess_1", "");
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 0, drafts: {} });

    // Tab A's subsequent edit must still persist even though global cache epoch > draft generation.
    expect(getCacheEpoch()).toBeGreaterThan(storedDraftsEnvelope()!.epoch!);
    tabA.setDraft("sess_1", "Tab A draft survives cache-only clear");
    expect(storedDraftsEnvelope()).toEqual({
      v: 2,
      epoch: 0,
      drafts: { sess_1: "Tab A draft survives cache-only clear" },
    });

    // Reloading confirms Tab A's draft persisted cleanly.
    reloadPage();
    const reloaded = track(
      createAppStore({ transport: cachedServer({ title: "Chat", messages: [] }), storage: localStorage }),
    );
    await waitFor(() => reloaded.getState().auth === "ready");
    expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
      "Tab A draft survives cache-only clear",
    );
  });

  it("issue #374 regression (finding 2): stale-generation writer paused after reconciliation interleaving after clear + post-clear draft cannot overwrite newer generation", async () => {
    await withControllableBroadcastChannel(async () => {
      let staleTabC: AppStore | null = null;
      let resetFreshCache: (() => void) | null = null;
      try {
        const serverA = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverB = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverC = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });

        const tabA = await seedCache(serverA);
        const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
        await waitFor(() => tabB.getState().auth === "ready");
        const channelsBeforeC = ControllableBroadcastChannel.created.length;

        // Proxy localStorage for Tab C so we can pause its setItem AFTER reconciliation
        // has already chosen generation 0, then replay it AFTER Tab A clears and Tab B writes gen 1.
        let pauseNextSet = false;
        let pendingSet: { key: string; value: string } | null = null;
        const pausableStorageC: DraftStorage = {
          get length() {
            return localStorage.length;
          },
          key: (index: number) => localStorage.key(index),
          getItem: (key: string) => localStorage.getItem(key),
          removeItem: (key: string) => localStorage.removeItem(key),
          setItem: (key: string, value: string) => {
            if (pauseNextSet) {
              pauseNextSet = false;
              pendingSet = { key, value };
              return;
            }
            localStorage.setItem(key, value);
          },
        };

        // Fresh-module Tab C starts at draft generation 0 with a paused channel.
        vi.resetModules();
        const freshStoreMod = await import("../src/lib/store");
        const freshCacheMod = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod.resetLocalCacheForTests;
        staleTabC = freshStoreMod.createAppStore({ transport: serverC, storage: pausableStorageC });
        await waitFor(() => staleTabC!.getState().auth === "ready");

        const channelC = ControllableBroadcastChannel.created[channelsBeforeC]!;
        channelC.paused = true;

        // Pause Tab C's write right at setItem (after reconciliation already passed at gen 0).
        pauseNextSet = true;
        staleTabC.setDraft("sess_1", "Stale C in-flight pre-clear write");
        expect(pendingSet).not.toBeNull();
        expect(pendingSet!.key).toBe(`${CACHE_DRAFTS_GENERATION_PREFIX}0`);

        // Tab A clears drafts (generation 1) and Tab B writes a new post-clear draft (generation 1).
        await tabA.clearLocalCache({ includeDrafts: true });
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 1, drafts: {} });
        tabB.setDraft("sess_1", "Tab B post-clear draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B post-clear draft" },
        });

        // Stale Tab C's paused gen-0 setItem now completes AFTER both clear and B's gen-1 write.
        localStorage.setItem(pendingSet!.key, pendingSet!.value);
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B post-clear draft" },
        });
        expect(readDraftsSnapshot(localStorage)).toEqual({
          epoch: 1,
          drafts: { sess_1: "Tab B post-clear draft" },
        });

        // Even a reload before C receives the clear broadcast still reads B's generation-1 draft.
        const reloadedMidFlight = track(
          createAppStore({ transport: cachedServer({ title: "Chat", messages: [] }), storage: localStorage }),
        );
        await waitFor(() => reloadedMidFlight.getState().auth === "ready");
        expect(reloadedMidFlight.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B post-clear draft",
        );

        // Delivering the clear clears C's stale memory without harming B's stored draft.
        channelC.deliverAll();
        expect(staleTabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B post-clear draft" },
        });

        // A subsequent generation-1 write cleans up C's leftover generation-0 key.
        tabB.setDraft("sess_1", "Tab B post-clear draft v2");
        expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}1`]);
      } finally {
        staleTabC?.destroy();
        resetFreshCache?.();
      }
    });
  });

  it("issue #374 regression (finding 3): real clearLocalCache({ includeDrafts: true }) allocates strictly higher draft epoch even when stored generation is ahead of cache counter", async () => {
    await withControllableBroadcastChannel(async () => {
      let stalePeer: AppStore | null = null;
      let resetFreshCache: (() => void) | null = null;
      try {
        // Stored draft generation is 42 while global cache epoch is still low (0).
        setGeneration(42, { sess_1: "ahead draft" });
        expect(getCacheEpoch()).toBeLessThan(42);

        const serverA = cachedServer({ title: "Ahead", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverB = cachedServer({ title: "Ahead", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverPeer = cachedServer({ title: "Ahead", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });

        const tabA = await seedCache(serverA);
        const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
        await waitFor(() => tabB.getState().auth === "ready");
        expect(tabA.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("ahead draft");
        expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("ahead draft");

        const channelsBeforePeer = ControllableBroadcastChannel.created.length;
        vi.resetModules();
        const freshStoreMod = await import("../src/lib/store");
        const freshCacheMod = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod.resetLocalCacheForTests;
        stalePeer = freshStoreMod.createAppStore({ transport: serverPeer, storage: localStorage });
        await waitFor(() => stalePeer!.getState().auth === "ready");
        expect(stalePeer.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("ahead draft");

        const peerChannel = ControllableBroadcastChannel.created[channelsBeforePeer]!;
        peerChannel.paused = true;

        // Real clear must allocate draft generation 43 (> 42) regardless of low cache epoch.
        await tabA.clearLocalCache({ includeDrafts: true });
        expect(getCacheEpoch()).toBeLessThan(43);
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 43, drafts: {} });
        expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}43`]);
        expect(tabA.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

        // A stale epoch-42 write cannot restore the draft over generation 43.
        writeDraftsSnapshot(localStorage, { epoch: 42, drafts: { sess_1: "Stale epoch-42 restore attempt" } });
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 43, drafts: {} });

        // Deliver clear frames -> stale peer clears memory cleanly.
        peerChannel.deliverAll();
        expect(stalePeer.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

        // Reload confirms cleared draft stays cleared.
        stalePeer.destroy();
        stalePeer = null;
        resetFreshCache();
        resetFreshCache = null;

        reloadPage();
        const reloaded = track(
          createAppStore({ transport: cachedServer({ title: "Ahead", messages: [] }), storage: localStorage }),
        );
        await waitFor(() => reloaded.getState().auth === "ready");
        expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      } finally {
        stalePeer?.destroy();
        resetFreshCache?.();
      }
    });
  });

  it("issue #374: draft-storage supports non-enumerable custom storages across fresh wrappers and null storage safely", async () => {
    const data = new Map<string, string>();
    const makeWrapper = (): DraftStorage => ({
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    });
    const wrapper1 = makeWrapper();

    // Legacy base reads at epoch 0 and is removed on v2 write.
    wrapper1.setItem(CACHE_DRAFTS_KEY, JSON.stringify({ sess_1: "legacy" }));
    expect(readDraftsSnapshot(wrapper1)).toEqual({ epoch: 0, drafts: { sess_1: "legacy" } });
    expect(hasStoredDraftGenerations(wrapper1)).toBe(false);

    const clearEpoch = await beginDraftClear(wrapper1, 0);
    expect(clearEpoch).toBe(1);
    expect(wrapper1.getItem(CACHE_DRAFTS_KEY)).toBeNull();
    expect(readDraftsSnapshot(wrapper1)).toEqual({ epoch: 1, drafts: {} });
    expect(hasStoredDraftGenerations(wrapper1)).toBe(true);

    // Fresh wrapper2 around the same backing Map discovers generation 1 via persisted index.
    expect(writeDraftsSnapshot(wrapper1, { epoch: 1, drafts: { sess_1: "gen1" } })).toBe(true);
    const wrapper2 = makeWrapper();
    expect(readDraftsSnapshot(wrapper2)).toEqual({ epoch: 1, drafts: { sess_1: "gen1" } });
    expect(hasStoredDraftGenerations(wrapper2)).toBe(true);

    // Stale lower-generation write via fresh wrapper3 preserves index and higher-generation discovery.
    const wrapper3 = makeWrapper();
    expect(writeDraftsSnapshot(wrapper3, { epoch: 0, drafts: { sess_1: "stale gen0" } })).toBe(true);
    expect(readDraftsSnapshot(wrapper2)).toEqual({ epoch: 1, drafts: { sess_1: "gen1" } });

    // clearAllDraftsStorage cleans up all generation keys, legacy base, and index key.
    clearAllDraftsStorage(wrapper2);
    expect(readDraftsSnapshot(wrapper2)).toBeNull();
    expect(wrapper2.getItem(CACHE_DRAFTS_INDEX_KEY)).toBeNull();
    expect(data.size).toBe(0);

    // Round 3 finding 6: when index persistence fails on a non-enumerable adapter,
    // writeDraftsSnapshot rolls back the generation key and returns false so no
    // invisible/unindexed draft is ever left behind for fresh wrappers.
    const indexFailData = new Map<string, string>();
    const makeReadWrapper = (): DraftStorage => ({
      getItem: (key: string) => indexFailData.get(key) ?? null,
      setItem: (key: string, value: string) => {
        indexFailData.set(key, value);
      },
      removeItem: (key: string) => {
        indexFailData.delete(key);
      },
    });
    const failingIndexWrapper: DraftStorage = {
      getItem: (key: string) => indexFailData.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key === CACHE_DRAFTS_INDEX_KEY) {
          throw new Error("QuotaExceededError on index");
        }
        indexFailData.set(key, value);
      },
      removeItem: (key: string) => {
        indexFailData.delete(key);
      },
    };
    expect(
      writeDraftsSnapshot(failingIndexWrapper, { epoch: 1, drafts: { sess_1: "must rollback" } }),
    ).toBe(false);
    expect(readDraftsSnapshot(failingIndexWrapper)).toBeNull();
    expect(readDraftsSnapshot(makeReadWrapper())).toBeNull();
    expect(hasStoredDraftGenerations(makeReadWrapper())).toBe(false);
    expect(indexFailData.size).toBe(0);

    // If an existing gen-1 draft already exists, a failed index update rolls back to the prior value.
    const okWrapper = makeReadWrapper();
    expect(writeDraftsSnapshot(okWrapper, { epoch: 1, drafts: { sess_1: "prior valid draft" } })).toBe(true);
    expect(
      writeDraftsSnapshot(failingIndexWrapper, { epoch: 1, drafts: { sess_1: "failed overwrite" } }),
    ).toBe(false);
    expect(readDraftsSnapshot(makeReadWrapper())).toEqual({
      epoch: 1,
      drafts: { sess_1: "prior valid draft" },
    });

    // Clear with failing index rejects (cannot persist durable marker) and leaves no hidden old text.
    await expect(beginDraftClear(failingIndexWrapper, 1)).rejects.toThrow();
    expect(readDraftsSnapshot(makeReadWrapper())).toBeNull();
    expect(indexFailData.size).toBe(0);

    // Real enumerable localStorage never persists the non-enumerable index key.
    expect(writeDraftsSnapshot(localStorage, { epoch: 2, drafts: { sess_1: "enum" } })).toBe(true);
    expect(localStorage.getItem(CACHE_DRAFTS_INDEX_KEY)).toBeNull();

    // Null storage degrades safely and advances epoch strictly monotonically past MAX_SAFE_INTEGER.
    expect(readDraftsSnapshot(null)).toBeNull();
    expect(hasStoredDraftGenerations(null)).toBe(false);
    expect(await beginDraftClear(null, 0)).toBe(1);
    expect(await beginDraftClear(null, 42)).toBe(43);
    const pastMaxSafe = await beginDraftClear(null, Number.MAX_SAFE_INTEGER);
    expect(pastMaxSafe).toBe(9007199254740992);
    expect(nextDraftEpoch(pastMaxSafe)).toBe(9007199254740994);
  });

  it("issue #374 regression (round 2, finding 1): concurrent clears serialize generation allocation across modules and Web Locks without same-generation collision", async () => {
    await withControllableBroadcastChannel(async () => {
      let tabC: AppStore | null = null;
      let resetFreshCache: (() => void) | null = null;
      const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
      try {
        // Part A: Cross-module in-process Symbol.for fallback lock (no navigator.locks).
        Object.defineProperty(navigator, "locks", {
          configurable: true,
          value: undefined,
        });

        const serverA = cachedServer({ title: "Concurrent", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverB = cachedServer({ title: "Concurrent", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverC = cachedServer({ title: "Concurrent", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });

        const tabA = await seedCache(serverA);
        const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
        await waitFor(() => tabB.getState().auth === "ready");

        vi.resetModules();
        const freshStoreMod = await import("../src/lib/store");
        const freshCacheMod = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod.resetLocalCacheForTests;
        tabC = freshStoreMod.createAppStore({ transport: serverC, storage: localStorage });
        await waitFor(() => tabC!.getState().auth === "ready");

        tabB.setDraft("sess_1", "Pre-clear draft");

        const observedClearEpochs: number[] = [];
        const observerChannel = new BroadcastChannel("tinybots-cache");
        observerChannel.onmessage = (event) => {
          const msg = event.data as { type?: string; includeDrafts?: boolean; draftsEpoch?: number };
          if (msg.type === "suspended" && msg.includeDrafts && typeof msg.draftsEpoch === "number") {
            observedClearEpochs.push(msg.draftsEpoch);
          }
        };

        // Fire two real clears concurrently from two separate module instances sharing localStorage.
        await Promise.all([
          tabA.clearLocalCache({ includeDrafts: true }),
          tabC.clearLocalCache({ includeDrafts: true }),
        ]);

        // Both clears allocated strictly distinct monotonic generations (1 then 2), never [1, 1].
        expect(observedClearEpochs).toEqual([1, 2]);
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 2, drafts: {} });
        expect(generationKeysInStorage()).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}2`]);
        expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

        // Part B: Controlled Web Locks interleaving where Tab B saves a post-first-clear draft
        // while Tab C's concurrent clear is queued on the lock.
        let lockQueue = Promise.resolve();
        let pauseSecondLockEntry = false;
        let secondLockQueuedResolve: (() => void) | null = null;
        const secondLockQueued = new Promise<void>((resolve) => {
          secondLockQueuedResolve = resolve;
        });
        let releaseSecondLockEntry: (() => void) | null = null;
        const secondLockGate = new Promise<void>((resolve) => {
          releaseSecondLockEntry = resolve;
        });
        let lockRequests = 0;

        Object.defineProperty(navigator, "locks", {
          configurable: true,
          value: {
            request: <T,>(
              _name: string,
              _options: { mode?: string },
              callback: () => Promise<T> | T,
            ): Promise<T> => {
              lockRequests += 1;
              const reqNum = lockRequests;
              const prev = lockQueue;
              let release!: () => void;
              const current = new Promise<void>((resolve) => {
                release = resolve;
              });
              lockQueue = prev.then(() => current);
              return (async () => {
                await prev;
                if (reqNum === 2 && pauseSecondLockEntry) {
                  secondLockQueuedResolve?.();
                  await secondLockGate;
                }
                try {
                  return await callback();
                } finally {
                  release();
                }
              })();
            },
          },
        });

        observedClearEpochs.length = 0;
        pauseSecondLockEntry = true;

        const clearAPromise = tabA.clearLocalCache({ includeDrafts: true });
        const clearCPromise = tabC.clearLocalCache({ includeDrafts: true });

        // First clear (Tab A) commits generation 3 and releases the lock; Tab C is queued before entering.
        await clearAPromise;
        await secondLockQueued;
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 3, drafts: {} });

        // Tab B types a brand-new draft at generation 3 while Tab C's second clear is still pending.
        tabB.setDraft("sess_1", "Tab B gen-3 draft before C commits");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 3,
          drafts: { sess_1: "Tab B gen-3 draft before C commits" },
        });

        // Now Tab C enters the lock: it reads generation 3 and allocates generation 4 (NEVER 3!),
        // broadcasting generation 4 so Tab B's memory and storage stay 100% consistent.
        releaseSecondLockEntry!();
        await clearCPromise;

        expect(lockRequests).toBe(2);
        expect(observedClearEpochs).toEqual([3, 4]);
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 4, drafts: {} });
        expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

        // Subsequent draft in Tab B writes at generation 4 and survives reload.
        tabB.setDraft("sess_1", "Tab B gen-4 draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 4,
          drafts: { sess_1: "Tab B gen-4 draft" },
        });

        // If navigator.locks.request rejects before running the callback, clear falls back to in-process lock.
        Object.defineProperty(navigator, "locks", {
          configurable: true,
          value: {
            request: () => Promise.reject(new Error("SecurityError: opaque origin")),
          },
        });
        expect(await beginDraftClear(localStorage)).toBe(5);
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 5, drafts: {} });

        observerChannel.close();
      } finally {
        tabC?.destroy();
        resetFreshCache?.();
        if (originalLocks) Object.defineProperty(navigator, "locks", originalLocks);
        else delete (navigator as { locks?: unknown }).locks;
      }
    });
  });

  it("issue #374 regression (round 2, finding 2): quota failure during clear wipes old drafts, retries tombstone, and throws if old drafts remain readable", async () => {
    // 1) Storage double that rejects NEW keys with QuotaExceededError while allowing overwrite/removal.
    const backing1 = new Map<string, string>();
    const rejectNewKeysStorage: DraftStorage = {
      get length() {
        return backing1.size;
      },
      key: (index: number) => Array.from(backing1.keys())[index] ?? null,
      getItem: (key: string) => backing1.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (!backing1.has(key)) {
          const err = new Error("QuotaExceededError");
          err.name = "QuotaExceededError";
          throw err;
        }
        backing1.set(key, value);
      },
      removeItem: (key: string) => {
        backing1.delete(key);
      },
    };
    // Seed both legacy and gen-0 drafts directly in the backing map.
    backing1.set(CACHE_DRAFTS_KEY, JSON.stringify({ sess_1: "legacy secret draft" }));
    backing1.set(
      `${CACHE_DRAFTS_GENERATION_PREFIX}0`,
      JSON.stringify({ v: 2, epoch: 0, drafts: { sess_1: "gen0 secret draft" } }),
    );

    // Direct beginDraftClear: cannot write durable gen-1 marker even after wiping old keys -> must reject
    // (old drafts are still removed as best-effort, but clear does not report durable success).
    await expect(beginDraftClear(rejectNewKeysStorage, 0)).rejects.toThrow();
    expect(readDraftsSnapshot(rejectNewKeysStorage)).toBeNull();
    expect(backing1.size).toBe(0);

    // Same quota double exercised through real store.clearLocalCache({ includeDrafts: true }):
    // rejects because no durable marker can be committed, removes old keys, and leaves global localStorage untouched.
    backing1.set(
      `${CACHE_DRAFTS_GENERATION_PREFIX}0`,
      JSON.stringify({ v: 2, epoch: 0, drafts: { sess_1: "store quota draft" } }),
    );
    const quotaServer = cachedServer({ title: "Quota", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    const quotaStore = track(createAppStore({ transport: quotaServer, storage: rejectNewKeysStorage }));
    await waitFor(() => quotaStore.getState().auth === "ready");
    expect(quotaStore.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("store quota draft");

    await expect(quotaStore.clearLocalCache({ includeDrafts: true })).rejects.toThrow();
    expect(readDraftsSnapshot(rejectNewKeysStorage)).toBeNull();
    expect(backing1.size).toBe(0);
    expect(generationKeysInStorage()).toEqual([]); // no ghost markers in global localStorage

    // 2) Retry-succeeds case: quota rejects new keys only while old drafts occupy space;
    // after fallback clears old drafts, tombstone retry succeeds and persists gen 1.
    const backing2 = new Map<string, string>();
    const maxKeys = 1;
    const tightQuotaStorage: DraftStorage = {
      get length() {
        return backing2.size;
      },
      key: (index: number) => Array.from(backing2.keys())[index] ?? null,
      getItem: (key: string) => backing2.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (!backing2.has(key) && backing2.size >= maxKeys) {
          const err = new Error("QuotaExceededError");
          err.name = "QuotaExceededError";
          throw err;
        }
        backing2.set(key, value);
      },
      removeItem: (key: string) => {
        backing2.delete(key);
      },
    };
    backing2.set(
      `${CACHE_DRAFTS_GENERATION_PREFIX}0`,
      JSON.stringify({ v: 2, epoch: 0, drafts: { sess_1: "large gen0 draft" } }),
    );

    expect(await beginDraftClear(tightQuotaStorage, 0)).toBe(1);
    expect(readDraftsSnapshot(tightQuotaStorage)).toEqual({ epoch: 1, drafts: {} });

    // 3) Unrecoverable failure case: both setItem and removeItem fail so old drafts remain readable -> must throw.
    const lockedData = new Map<string, string>([
      [
        `${CACHE_DRAFTS_GENERATION_PREFIX}0`,
        JSON.stringify({ v: 2, epoch: 0, drafts: { sess_1: "undeletable secret" } }),
      ],
    ]);
    const readOnlyStorage: DraftStorage = {
      get length() {
        return lockedData.size;
      },
      key: (index: number) => Array.from(lockedData.keys())[index] ?? null,
      getItem: (key: string) => lockedData.get(key) ?? null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };

    await expect(beginDraftClear(readOnlyStorage, 0)).rejects.toThrow();
    const lockedStore = track(
      createAppStore({
        transport: cachedServer({ title: "Locked", messages: [cloudMessage("m1", "assistant", "Hi", 1)] }),
        storage: readOnlyStorage,
      }),
    );
    await waitFor(() => lockedStore.getState().auth === "ready");
    await expect(lockedStore.clearLocalCache({ includeDrafts: true })).rejects.toThrow();
    // Old draft still readable -> clear did not silently succeed.
    expect(readDraftsSnapshot(readOnlyStorage)).toEqual({
      epoch: 0,
      drafts: { sess_1: "undeletable secret" },
    });
  });

  it("issue #374 regression (round 2, finding 3): tab that missed a clear broadcast reconciles on next edit, discards stale drafts and deckDrafts, and persists the fresh edit", async () => {
    await withControllableBroadcastChannel(async () => {
      const serverA = cachedServer({
        title: "Missed broadcast",
        messages: [cloudMessage("m1", "assistant", "Hi", 1)],
      });
      const secondSession = {
        id: "sess_2",
        botId: "bot_1",
        title: "Chat 2",
        lastOpenedAt: 2,
        createdAt: 1,
        updatedAt: 2,
      };
      serverA.sessions.get("bot_1")!.push(secondSession);
      serverA.messages.set("sess_2", []);

      const tabA = await seedCache(serverA);
      // Pause Tab A's BroadcastChannel to simulate BroadcastChannel unavailable / missed frame.
      for (const ch of ControllableBroadcastChannel.created) {
        ch.paused = true;
      }

      tabA.setDraft("sess_1", "Stale gen0 draft 1");
      tabA.setDraft("sess_2", "Stale gen0 draft 2");
      tabA.setDeckDraft("bot_1", "Stale gen0 deck draft 1");
      tabA.setDeckDraft("bot_2", "Stale gen0 deck draft 2");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 0,
        drafts: { sess_1: "Stale gen0 draft 1", sess_2: "Stale gen0 draft 2" },
      });

      // Another tab clears drafts to gen 1 without Tab A ever receiving the broadcast.
      expect(await beginDraftClear(localStorage, 0)).toBe(1);
      expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 1, drafts: {} });

      // User types a fresh edit in Tab A -> reconciles to gen 1, discards stale sess_2 & deckDrafts,
      // and persists the brand-new edit at gen 1.
      tabA.setDraft("sess_1", "Fresh edit after missed broadcast");
      expect(tabA.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
        "Fresh edit after missed broadcast",
      );
      expect(tabA.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("");
      expect(tabA.getState().deckDrafts).toBeUndefined();
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 1,
        drafts: { sess_1: "Fresh edit after missed broadcast" },
      });

      // Reload confirms Tab A's fresh edit survived and stale gen-0 drafts did not resurrect.
      const reloaded = track(
        createAppStore({
          transport: (() => {
            const s = cachedServer({ title: "Reload", messages: [] });
            s.sessions.get("bot_1")!.push({ ...secondSession });
            s.messages.set("sess_2", []);
            return s;
          })(),
          storage: localStorage,
        }),
      );
      await waitFor(() => reloaded.getState().auth === "ready");
      expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
        "Fresh edit after missed broadcast",
      );
      expect(reloaded.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("");

      // Another missed clear (to gen 2) followed by a deckDraft edit discards stale session drafts
      // and stale other-bot deckDrafts while retaining the fresh deckDraft edit.
      tabA.setDeckDraft("bot_1", "Gen1 deck 1");
      tabA.setDeckDraft("bot_2", "Gen1 deck 2");
      expect(await beginDraftClear(localStorage, 1)).toBe(2);
      // Peer also wrote a gen-2 draft for sess_2 that Tab A should adopt rather than wipe.
      writeDraftsSnapshot(localStorage, { epoch: 2, drafts: { sess_2: "Peer gen2 draft" } });

      tabA.setDeckDraft("bot_1", "Fresh gen2 deck 1");
      expect(tabA.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      expect(tabA.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("Peer gen2 draft");
      expect(tabA.getState().deckDrafts).toEqual({ bot_1: "Fresh gen2 deck 1" });

      // Editing sess_1 at gen 2 preserves Peer's adopted sess_2 gen-2 draft alongside Tab A's fresh edit.
      tabA.setDraft("sess_1", "Tab A gen2 draft");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 2,
        drafts: { sess_1: "Tab A gen2 draft", sess_2: "Peer gen2 draft" },
      });
    });
  });

  it("issue #374 regression (round 2, finding 4): delayed legacy frames without draftsEpoch never delete versioned drafts, while legacy plain-map drafts still clear", async () => {
    await withControllableBroadcastChannel(async () => {
      const server = cachedServer({ title: "Mixed version", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
      const tab = await seedCache(server);

      // Advance to gen 1 via real clear, then save a new gen-1 draft + deckDraft.
      await tab.clearLocalCache({ includeDrafts: true });
      tab.setDraft("sess_1", "Gen 1 draft protected from legacy frames");
      tab.setDeckDraft("bot_1", "Gen 1 deck draft");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 1,
        drafts: { sess_1: "Gen 1 draft protected from legacy frames" },
      });

      const peerChannel = new BroadcastChannel("tinybots-cache");
      // Delayed legacy frames carrying old global cache epoch (77), no epoch, or invalid draftsEpoch
      // must NOT wipe gen-1 memory or storage.
      peerChannel.postMessage({ type: "suspended", reason: "user_clear", includeDrafts: true, epoch: 77 });
      peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, epoch: 77 });
      peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true });
      peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, draftsEpoch: -1 });

      expect(tab.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
        "Gen 1 draft protected from legacy frames",
      );
      expect(tab.getState().deckDrafts?.bot_1).toBe("Gen 1 deck draft");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 1,
        drafts: { sess_1: "Gen 1 draft protected from legacy frames" },
      });

      // Even a tab at draftsEpoch === 0 whose storage holds versioned v2.0 is protected from legacy frames.
      reloadPage();
      localStorage.clear();
      const tabV2Gen0 = track(
        createAppStore({ transport: cachedServer({ title: "V2 Gen0", messages: [] }), storage: localStorage }),
      );
      await waitFor(() => tabV2Gen0.getState().auth === "ready");
      tabV2Gen0.setDraft("sess_1", "Versioned gen0 draft");
      expect(hasStoredDraftGenerations(localStorage)).toBe(true);

      const peerChannel2 = new BroadcastChannel("tinybots-cache");
      peerChannel2.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, epoch: 77 });
      expect(tabV2Gen0.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("Versioned gen0 draft");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: 0,
        drafts: { sess_1: "Versioned gen0 draft" },
      });
      peerChannel2.close();

      // Legacy plain-map storage (no versioned generation keys) at draftsEpoch === 0 CAN still be cleared by a legacy frame.
      reloadPage();
      localStorage.clear();
      localStorage.setItem(CACHE_DRAFTS_KEY, JSON.stringify({ sess_1: "Old plain-map legacy draft" }));
      expect(hasStoredDraftGenerations(localStorage)).toBe(false);

      const legacyTab = track(
        createAppStore({ transport: cachedServer({ title: "Legacy", messages: [] }), storage: localStorage }),
      );
      await waitFor(() => legacyTab.getState().auth === "ready");
      expect(legacyTab.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
        "Old plain-map legacy draft",
      );

      const legacyPeerChannel = new BroadcastChannel("tinybots-cache");
      legacyPeerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true, epoch: 77 });
      expect(legacyTab.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
      expect(readDraftsSnapshot(localStorage)).toBeNull();
      legacyPeerChannel.close();
      peerChannel.close();
    });
  });

  it("issue #374 regression (round 3, finding 2): sending or queueing stale text in a missed-broadcast tab preserves another tab's newer draft for the same chat", async () => {
    await withControllableBroadcastChannel(async () => {
      let tabC: AppStore | null = null;
      let resetFreshCache: (() => void) | null = null;
      try {
        const serverA = cachedServer({ title: "Send", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverB = cachedServer({ title: "Send", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverC = cachedServer({ title: "Send", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });

        const tabA = await seedCache(serverA);
        const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
        await waitFor(() => tabB.getState().auth === "ready");

        const channelsBeforeC = ControllableBroadcastChannel.created.length;
        vi.resetModules();
        const freshStoreMod = await import("../src/lib/store");
        const freshCacheMod = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod.resetLocalCacheForTests;
        tabC = freshStoreMod.createAppStore({ transport: serverC, storage: localStorage });
        await waitFor(() => tabC!.getState().auth === "ready");

        const channelC = ControllableBroadcastChannel.created[channelsBeforeC]!;
        channelC.paused = true;

        // Tab C holds a pre-clear draft at gen 0.
        tabC.setDraft("sess_1", "Tab C stale pre-clear draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 0,
          drafts: { sess_1: "Tab C stale pre-clear draft" },
        });

        // Tab A clears drafts to gen 1 (missed by Tab C) and Tab B writes a new gen-1 draft for sess_1.
        await tabA.clearLocalCache({ includeDrafts: true });
        tabB.setDraft("sess_1", "Tab B newer gen-1 draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B newer gen-1 draft" },
        });

        // Path A: Tab C sends its stale text via normal send -> B's gen-1 draft survives untouched.
        tabC.sendMessage("Tab C stale pre-clear draft", "sess_1");
        await waitFor(() => serverC.calls.some((call) => call.method === "sendMessage"));
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B newer gen-1 draft" },
        });

        // Reload confirms B's gen-1 draft persisted and C's stale text was not resurrected.
        const reloadedAfterSend = track(
          createAppStore({ transport: cachedServer({ title: "Reload send", messages: [] }), storage: localStorage }),
        );
        await waitFor(() => reloadedAfterSend.getState().auth === "ready");
        expect(reloadedAfterSend.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B newer gen-1 draft",
        );

        // Path B: Repeat for mode: "queue" on another missed-broadcast tab.
        tabC.destroy();
        tabC = null;
        resetFreshCache();
        resetFreshCache = null;

        const serverC2 = cachedServer({ title: "Queue", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const channelsBeforeC2 = ControllableBroadcastChannel.created.length;
        vi.resetModules();
        const freshStoreMod2 = await import("../src/lib/store");
        const freshCacheMod2 = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod2.resetLocalCacheForTests;
        tabC = freshStoreMod2.createAppStore({ transport: serverC2, storage: localStorage });
        await waitFor(() => tabC!.getState().auth === "ready");
        const channelC2 = ControllableBroadcastChannel.created[channelsBeforeC2]!;
        channelC2.paused = true;

        // Tab C2 is at gen 1 with its own draft; Tab A clears to gen 2; Tab B writes a gen-2 draft.
        tabC.setDraft("sess_1", "Tab C2 stale gen-1 draft");
        await tabA.clearLocalCache({ includeDrafts: true });
        tabB.setDraft("sess_1", "Tab B newer gen-2 draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 2,
          drafts: { sess_1: "Tab B newer gen-2 draft" },
        });

        tabC.sendMessage("Tab C2 stale gen-1 draft", "sess_1", "queue");
        await waitFor(() => serverC2.calls.some((call) => call.method === "sendMessage"));
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 2,
          drafts: { sess_1: "Tab B newer gen-2 draft" },
        });

        const reloadedAfterQueue = track(
          createAppStore({ transport: cachedServer({ title: "Reload queue", messages: [] }), storage: localStorage }),
        );
        await waitFor(() => reloadedAfterQueue.getState().auth === "ready");
        expect(reloadedAfterQueue.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B newer gen-2 draft",
        );

        // Path C: Same-generation different-draft send preserves Tab B's newer same-chat draft
        // and syncs Tab C's composer to it, while Tab B's normal send clears its matching draft.
        channelC2.deliverAll();
        tabC.setDraft("sess_1", "Tab C2 gen-2 draft");
        tabB.setDraft("sess_1", "Tab B overwritten gen-2 draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 2,
          drafts: { sess_1: "Tab B overwritten gen-2 draft" },
        });

        const callsBeforeSameGen = serverC2.calls.filter((call) => call.method === "sendMessage").length;
        tabC.sendMessage("Tab C2 gen-2 draft", "sess_1");
        await waitFor(
          () => serverC2.calls.filter((call) => call.method === "sendMessage").length > callsBeforeSameGen,
        );
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 2,
          drafts: { sess_1: "Tab B overwritten gen-2 draft" },
        });
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B overwritten gen-2 draft",
        );

        // Normal single-tab send of the matching draft still clears persisted storage cleanly.
        tabB.sendMessage("Tab B overwritten gen-2 draft", "sess_1");
        await waitFor(() => serverB.calls.some((call) => call.method === "sendMessage"));
        expect(tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 2, drafts: {} });
      } finally {
        tabC?.destroy();
        resetFreshCache?.();
      }
    });
  });

  it("issue #374 regression (round 3, finding 3): legacy frame cleanup removes only DRAFT_LEGACY_KEY and never deletes concurrently inserted versioned generations", async () => {
    await withControllableBroadcastChannel(async () => {
      // 1) Direct unit test for clearLegacyDraftsStorage.
      const unitBacking = new Map<string, string>([
        [CACHE_DRAFTS_KEY, JSON.stringify({ sess_1: "legacy" })],
        [
          `${CACHE_DRAFTS_GENERATION_PREFIX}1`,
          JSON.stringify({ v: 2, epoch: 1, drafts: { sess_1: "gen1 keep" } }),
        ],
        [CACHE_DRAFTS_INDEX_KEY, JSON.stringify([1])],
      ]);
      const unitStorage: DraftStorage = {
        get length() {
          return unitBacking.size;
        },
        key: (index: number) => Array.from(unitBacking.keys())[index] ?? null,
        getItem: (key: string) => unitBacking.get(key) ?? null,
        setItem: (key: string, value: string) => {
          unitBacking.set(key, value);
        },
        removeItem: (key: string) => {
          unitBacking.delete(key);
        },
      };
      clearLegacyDraftsStorage(unitStorage);
      expect(unitBacking.has(CACHE_DRAFTS_KEY)).toBe(false);
      expect(unitBacking.has(`${CACHE_DRAFTS_GENERATION_PREFIX}1`)).toBe(true);
      expect(unitBacking.has(CACHE_DRAFTS_INDEX_KEY)).toBe(true);
      expect(readDraftsSnapshot(unitStorage)).toEqual({
        epoch: 1,
        drafts: { sess_1: "gen1 keep" },
      });

      // 2) Simulated TOCTOU race in handleCacheControl: during hasStoredDraftGenerations's check
      // (reading DRAFT_LEGACY_KEY right before returning false), another tab writes gen-1 draft.
      // Legacy cleanup must remove only DRAFT_LEGACY_KEY and preserve gen-1 intact.
      const raceBacking = new Map<string, string>([
        [CACHE_DRAFTS_KEY, JSON.stringify({ sess_1: "old legacy plain draft" })],
      ]);
      let injectOnLegacyCheck = false;
      let injected = false;
      const raceStorage: DraftStorage = {
        get length() {
          return raceBacking.size;
        },
        key: (index: number) => Array.from(raceBacking.keys())[index] ?? null,
        getItem: (key: string) => {
          const val = raceBacking.get(key) ?? null;
          if (injectOnLegacyCheck && key === CACHE_DRAFTS_KEY && !injected) {
            injected = true;
            raceBacking.set(
              `${CACHE_DRAFTS_GENERATION_PREFIX}1`,
              JSON.stringify({ v: 2, epoch: 1, drafts: { sess_1: "concurrent gen1 draft" } }),
            );
          }
          return val;
        },
        setItem: (key: string, value: string) => {
          raceBacking.set(key, value);
        },
        removeItem: (key: string) => {
          raceBacking.delete(key);
        },
      };

      const raceTab = track(
        createAppStore({
          transport: cachedServer({ title: "Legacy Race", messages: [] }),
          storage: raceStorage,
        }),
      );
      await waitFor(() => raceTab.getState().auth === "ready");
      expect(raceTab.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
        "old legacy plain draft",
      );

      injectOnLegacyCheck = true;
      const peerChannel = new BroadcastChannel("tinybots-cache");
      peerChannel.postMessage({
        type: "cleared",
        reason: "user_clear",
        includeDrafts: true,
        epoch: 77,
      });
      peerChannel.close();

      expect(injected).toBe(true);
      expect(raceBacking.has(CACHE_DRAFTS_KEY)).toBe(false);
      expect(raceTab.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
      expect(readDraftsSnapshot(raceStorage)).toEqual({
        epoch: 1,
        drafts: { sess_1: "concurrent gen1 draft" },
      });
    });
  });

  it("issue #374 regression (round 3, finding 4): Bakery storage mutex serializes concurrent clears across distinct enumerable wrappers when Web Locks are unavailable", async () => {
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
    try {
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: undefined,
      });

      const makeBackingAndWrappers = () => {
        const backing = new Map<string, string>();
        const makeEnumerableWrapper = (): DraftStorage => ({
          get length() {
            return backing.size;
          },
          key: (index: number) => Array.from(backing.keys())[index] ?? null,
          getItem: (key: string) => backing.get(key) ?? null,
          setItem: (key: string, value: string) => {
            backing.set(key, value);
          },
          removeItem: (key: string) => {
            backing.delete(key);
          },
        });
        return { backing, w1: makeEnumerableWrapper(), w2: makeEnumerableWrapper() };
      };

      // 1) Direct concurrent beginDraftClear across two distinct wrappers (separate realms/tabs).
      {
        const { backing, w1, w2 } = makeBackingAndWrappers();
        const [e1, e2] = await Promise.all([beginDraftClear(w1), beginDraftClear(w2)]);
        expect([e1, e2].sort((a, b) => a - b)).toEqual([1, 2]);
        expect(readDraftsSnapshot(w1)).toEqual({ epoch: 2, drafts: {} });
        expect(Array.from(backing.keys()).filter((k) => k.startsWith(DRAFT_LOCK_CLAIM_PREFIX))).toEqual([]);
      }

      // 2) True Bakery contention: both wrappers publish claims simultaneously behind a holder,
      // then serialize cleanly to distinct monotonic generations with zero leftover claims.
      {
        const { backing, w1, w2 } = makeBackingAndWrappers();
        const holderKey = `${DRAFT_LOCK_CLAIM_PREFIX}000-holder`;
        backing.set(holderKey, JSON.stringify({ choosing: false, n: 1, at: Date.now() }));

        const p1 = beginDraftClear(w1);
        const p2 = beginDraftClear(w2);

        await waitFor(() => {
          const activeClaims = Array.from(backing.entries()).filter(
            ([k, v]) => k.startsWith(DRAFT_LOCK_CLAIM_PREFIX) && k !== holderKey && JSON.parse(v).choosing === false,
          );
          return activeClaims.length === 2;
        });

        backing.delete(holderKey);
        const [e1, e2] = await Promise.all([p1, p2]);
        expect([e1, e2].sort((a, b) => a - b)).toEqual([1, 2]);
        expect(readDraftsSnapshot(w1)).toEqual({ epoch: 2, drafts: {} });
        expect(Array.from(backing.keys()).filter((k) => k.startsWith(DRAFT_LOCK_CLAIM_PREFIX))).toEqual([]);
      }

      // 3) Controlled paused-second-clear scenario: Tab C's clear blocks in Bakery while Tab A commits gen 1
      // and Tab B saves a gen-1 draft; when released, Tab C reads gen 1 and allocates gen 2 (never gen 1).
      {
        const { backing, w1, w2 } = makeBackingAndWrappers();
        const tabAHolderKey = `${DRAFT_LOCK_CLAIM_PREFIX}000-tabA`;
        backing.set(tabAHolderKey, JSON.stringify({ choosing: false, n: 1, at: Date.now() }));

        const clearCPromise = beginDraftClear(w2);
        await waitFor(() =>
          Array.from(backing.entries()).some(
            ([k, v]) =>
              k.startsWith(DRAFT_LOCK_CLAIM_PREFIX) && k !== tabAHolderKey && JSON.parse(v).choosing === false,
          ),
        );

        // Tab A finishes gen 1 tombstone and Tab B writes a new gen-1 draft before releasing lock.
        expect(writeDraftsSnapshot(w1, { epoch: 1, drafts: {} })).toBe(true);
        expect(writeDraftsSnapshot(w1, { epoch: 1, drafts: { sess_1: "Tab B gen-1 draft" } })).toBe(true);
        backing.delete(tabAHolderKey);

        const epochC = await clearCPromise;
        expect(epochC).toBe(2);
        expect(readDraftsSnapshot(w1)).toEqual({ epoch: 2, drafts: {} });
        expect(Array.from(backing.keys()).filter((k) => k.startsWith(DRAFT_LOCK_CLAIM_PREFIX))).toEqual([]);
      }

      // 4) Stale lock claims (> 10s old) are evicted automatically so clears never hang.
      {
        const { backing, w1 } = makeBackingAndWrappers();
        const staleKey = `${DRAFT_LOCK_CLAIM_PREFIX}000-crashed-tab`;
        backing.set(staleKey, JSON.stringify({ choosing: true, n: 0, at: Date.now() - 20_000 }));
        expect(await beginDraftClear(w1)).toBe(1);
        expect(backing.has(staleKey)).toBe(false);
        expect(Array.from(backing.keys()).filter((k) => k.startsWith(DRAFT_LOCK_CLAIM_PREFIX))).toEqual([]);
      }

      // 5) Non-extensible (frozen) non-enumerable storage still serializes safely via WeakMap fallback.
      {
        const backing = new Map<string, string>();
        const frozenStorage: DraftStorage = Object.freeze({
          getItem: (key: string) => backing.get(key) ?? null,
          setItem: (key: string, value: string) => {
            backing.set(key, value);
          },
          removeItem: (key: string) => {
            backing.delete(key);
          },
        });
        const [e1, e2] = await Promise.all([
          beginDraftClear(frozenStorage),
          beginDraftClear(frozenStorage),
        ]);
        expect([e1, e2].sort((a, b) => a - b)).toEqual([1, 2]);
        expect(readDraftsSnapshot(frozenStorage)).toEqual({ epoch: 2, drafts: {} });
      }
    } finally {
      if (originalLocks) Object.defineProperty(navigator, "locks", originalLocks);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });

  it("issue #374 regression (round 4, finding 1): failed queue request restores draft only when generation and chat have not advanced", async () => {
    await withControllableBroadcastChannel(async () => {
      let tabC: AppStore | null = null;
      let resetFreshCache: (() => void) | null = null;
      try {
        // 1) Normal single-tab queue failure still restores draft to composer and storage.
        const serverSingle = cachedServer({
          title: "Single Queue Fail",
          messages: [cloudMessage("m1", "assistant", "Hi", 1)],
        });
        const singleTab = await seedCache(serverSingle);
        singleTab.setDraft("sess_1", "Keep me on queue error");
        serverSingle.config.failSend = true;
        singleTab.sendMessage("Keep me on queue error", "sess_1", "queue");
        await waitFor(() => singleTab.getState().toast !== null);
        expect(singleTab.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Keep me on queue error",
        );
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 0,
          drafts: { sess_1: "Keep me on queue error" },
        });
        serverSingle.config.failSend = false;

        // Clean state for multi-tab scenarios.
        singleTab.destroy();
        reloadPage();
        localStorage.clear();

        const serverA = cachedServer({
          title: "Queue Restore",
          messages: [cloudMessage("m1", "assistant", "Hi", 1)],
        });
        const serverB = cachedServer({
          title: "Queue Restore",
          messages: [cloudMessage("m1", "assistant", "Hi", 1)],
        });
        const serverC = cachedServer({
          title: "Queue Restore",
          messages: [cloudMessage("m1", "assistant", "Hi", 1)],
        });

        const tabA = await seedCache(serverA);
        const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
        await waitFor(() => tabB.getState().auth === "ready");

        const channelsBeforeC = ControllableBroadcastChannel.created.length;
        vi.resetModules();
        const freshStoreMod = await import("../src/lib/store");
        const freshCacheMod = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod.resetLocalCacheForTests;
        tabC = freshStoreMod.createAppStore({ transport: serverC, storage: localStorage });
        await waitFor(() => tabC!.getState().auth === "ready");
        const channelC = ControllableBroadcastChannel.created[channelsBeforeC]!;
        channelC.paused = true;

        // 2) Missed-broadcast / stale tab C queues old text at gen 0; meanwhile Tab A clears
        // to gen 1 and Tab B writes a newer gen-1 draft; then C's queue request fails.
        tabC.setDraft("sess_1", "Stale C queued draft");
        let releaseQueueFail1!: () => void;
        serverC.config.sendWait = new Promise<void>((resolve) => {
          releaseQueueFail1 = resolve;
        });
        serverC.config.failSend = true;
        tabC.sendMessage("Stale C queued draft", "sess_1", "queue");
        await waitFor(() => serverC.calls.some((call) => call.method === "sendMessage"));
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

        await tabA.clearLocalCache({ includeDrafts: true });
        tabB.setDraft("sess_1", "Tab B newer gen-1 draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B newer gen-1 draft" },
        });

        // Reject C's pending queue request -> must NOT restore stale text over gen-1 draft.
        releaseQueueFail1();
        await waitFor(() => tabC!.getState().toast !== null);
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B newer gen-1 draft" },
        });

        const reloadedAfterGenFail = track(
          createAppStore({
            transport: cachedServer({ title: "Reload", messages: [] }),
            storage: localStorage,
          }),
        );
        await waitFor(() => reloadedAfterGenFail.getState().auth === "ready");
        expect(reloadedAfterGenFail.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B newer gen-1 draft",
        );

        // 3) Same-generation scenario: Tab C advances to gen 1, queues text, Tab B replaces
        // the same chat's draft at gen 1, then Tab C's queue request fails -> Tab B's replacement
        // survives in storage and Tab C's composer syncs to it.
        channelC.deliverAll();
        tabC.setDraft("sess_1", "Tab C gen-1 queued text");
        let releaseQueueFail2!: () => void;
        serverC.config.sendWait = new Promise<void>((resolve) => {
          releaseQueueFail2 = resolve;
        });
        serverC.config.failSend = true;
        const callsBeforeSameGen = serverC.calls.filter((call) => call.method === "sendMessage").length;
        tabC.sendMessage("Tab C gen-1 queued text", "sess_1", "queue");
        await waitFor(
          () => serverC.calls.filter((call) => call.method === "sendMessage").length > callsBeforeSameGen,
        );
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

        tabB.setDraft("sess_1", "Tab B same-gen replacement");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B same-gen replacement" },
        });

        releaseQueueFail2();
        await waitFor(
          () => (tabC!.getState().sessions.find((s) => s.id === "sess_1")?.queuedMessages ?? []).length === 0,
        );
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B same-gen replacement" },
        });
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B same-gen replacement",
        );

        // 4) Newer clear broadcast arrives at Tab C (advancing draftsEpoch 1 -> 2) BEFORE
        // Tab C's pending queue request fails -> old text is NOT restored.
        channelC.paused = false;
        tabC.setDraft("sess_1", "Tab C pre-gen2 clear text");
        let releaseQueueFail3!: () => void;
        serverC.config.sendWait = new Promise<void>((resolve) => {
          releaseQueueFail3 = resolve;
        });
        serverC.config.failSend = true;
        const callsBeforeClear = serverC.calls.filter((call) => call.method === "sendMessage").length;
        tabC.sendMessage("Tab C pre-gen2 clear text", "sess_1", "queue");
        await waitFor(
          () => serverC.calls.filter((call) => call.method === "sendMessage").length > callsBeforeClear,
        );

        await tabA.clearLocalCache({ includeDrafts: true });
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 2, drafts: {} });

        releaseQueueFail3();
        await waitFor(
          () => (tabC!.getState().sessions.find((s) => s.id === "sess_1")?.queuedMessages ?? []).length === 0,
        );
        expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 2, drafts: {} });
      } finally {
        tabC?.destroy();
        resetFreshCache?.();
      }
    });
  });

  it("issue #374 regression (round 4, finding 3): failed draft save preserves unsaved local edits across same-tab edits until persistence succeeds or a newer clear supersedes", async () => {
    const backing = new Map<string, string>();
    let failWrites = false;
    const flakyStorage: DraftStorage = {
      get length() {
        return backing.size;
      },
      key: (index: number) => Array.from(backing.keys())[index] ?? null,
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failWrites) {
          const err = new Error("QuotaExceededError");
          err.name = "QuotaExceededError";
          throw err;
        }
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };

    const server = cachedServer({
      title: "Flaky Storage",
      messages: [cloudMessage("m1", "assistant", "Hi", 1)],
    });
    const secondSession = {
      id: "sess_2",
      botId: "bot_1",
      title: "Chat 2",
      lastOpenedAt: 2,
      createdAt: 1,
      updatedAt: 2,
    };
    server.sessions.get("bot_1")!.push(secondSession);
    server.messages.set("sess_2", []);

    const store = track(createAppStore({ transport: server, storage: flakyStorage }));
    await waitFor(() => store.getState().auth === "ready");

    // 1) Initial write succeeds.
    store.setDraft("sess_1", "initial");
    expect(readDraftsSnapshot(flakyStorage)).toEqual({ epoch: 0, drafts: { sess_1: "initial" } });

    // 2) Subsequent writes fail: chat 1 keeps "unsaved latest" in memory while storage holds "initial".
    failWrites = true;
    store.setDraft("sess_1", "unsaved latest");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("unsaved latest");
    expect(readDraftsSnapshot(flakyStorage)).toEqual({ epoch: 0, drafts: { sess_1: "initial" } });

    // 3) Editing chat 2 while storage still fails must NOT revert chat 1 back to "initial".
    store.setDraft("sess_2", "chat2 unsaved");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("unsaved latest");
    expect(store.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("chat2 unsaved");
    expect(readDraftsSnapshot(flakyStorage)).toEqual({ epoch: 0, drafts: { sess_1: "initial" } });

    // 4) Unsaved deletion of chat 1 is also preserved when editing chat 2.
    store.setDraft("sess_1", "");
    store.setDraft("sess_2", "chat2 after erase");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
    expect(store.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("chat2 after erase");

    // Restore unsaved edit on chat 1, then let storage recover: next write persists BOTH latest values.
    store.setDraft("sess_1", "unsaved latest v2");
    failWrites = false;
    store.setDraft("sess_2", "chat2 saved");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("unsaved latest v2");
    expect(store.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("chat2 saved");
    expect(readDraftsSnapshot(flakyStorage)).toEqual({
      epoch: 0,
      drafts: { sess_1: "unsaved latest v2", sess_2: "chat2 saved" },
    });

    // 5) A newer generation clear supersedes older unsaved edits.
    failWrites = true;
    store.setDraft("sess_1", "unsaved before clear");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("unsaved before clear");

    failWrites = false;
    expect(await beginDraftClear(flakyStorage, 0)).toBe(1);
    store.setDraft("sess_2", "fresh gen-1 draft");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
    expect(store.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("fresh gen-1 draft");
    expect(readDraftsSnapshot(flakyStorage)).toEqual({
      epoch: 1,
      drafts: { sess_2: "fresh gen-1 draft" },
    });
  });

  it("issue #374 regression (round 4, finding 5): sending suggested reply, programmatic different text, or plain-text retry preserves unrelated composer draft and pending attachments", async () => {
    const server = cachedServer({
      title: "Preserve Composer",
      messages: [
        cloudMessage("m_user_old", "user", "Earlier prompt", 1),
        cloudMessage("m_assistant", "assistant", "Choose an option", 2),
      ],
    });
    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready");

    // Seed composer draft + uploaded pending attachment.
    store.setDraft("sess_1", "my draft");
    const file = new File([new Uint8Array([137, 80, 78, 71])], "note.png", { type: "image/png" });
    store.attachFiles("sess_1", [file]);
    await waitFor(() => {
      const pending = store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments ?? [];
      return pending.length === 1 && pending[0]?.status === "uploaded";
    });
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 0, drafts: { sess_1: "my draft" } });

    // 1) Suggested reply / programmatic different text send leaves composer draft + attachments intact.
    store.sendMessage("suggested different text", "sess_1");
    await waitFor(() => server.calls.some((call) => call.method === "sendMessage"));
    const suggestedBody = server.calls.find((call) => call.method === "sendMessage")!.args[2] as {
      text: string;
      attachmentIds?: string[];
    };
    expect(suggestedBody.text).toBe("suggested different text");
    expect(suggestedBody.attachmentIds).toBeUndefined();
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("my draft");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments).toHaveLength(1);
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 0, drafts: { sess_1: "my draft" } });

    // 2) Queueing different text also leaves composer draft + attachments intact.
    const callsBeforeQueue = server.calls.filter((call) => call.method === "sendMessage").length;
    store.sendMessage("different queued text", "sess_1", "queue");
    await waitFor(
      () => server.calls.filter((call) => call.method === "sendMessage").length > callsBeforeQueue,
    );
    const queuedBody = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as { text: string; mode?: string; attachmentIds?: string[] };
    expect(queuedBody.text).toBe("different queued text");
    expect(queuedBody.mode).toBe("queue");
    expect(queuedBody.attachmentIds).toBeUndefined();
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("my draft");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments).toHaveLength(1);
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 0, drafts: { sess_1: "my draft" } });

    // 3) Plain-text "Try again" on an earlier delivered message preserves composer draft + attachments.
    await waitFor(() => !store.getState().sessions.find((s) => s.id === "sess_1")?.sending);
    const callsBeforeRetry = server.calls.filter((call) => call.method === "sendMessage").length;
    store.retryMessage("sess_1", "m_user_old");
    await waitFor(
      () => server.calls.filter((call) => call.method === "sendMessage").length > callsBeforeRetry,
    );
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("my draft");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments).toHaveLength(1);
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 0, drafts: { sess_1: "my draft" } });

    // 4) Submitting the actual composer draft sends its attachment and clears composer + storage.
    await waitFor(() => !store.getState().sessions.find((s) => s.id === "sess_1")?.sending);
    const callsBeforeComposer = server.calls.filter((call) => call.method === "sendMessage").length;
    store.sendMessage("my draft", "sess_1");
    await waitFor(
      () => server.calls.filter((call) => call.method === "sendMessage").length > callsBeforeComposer,
    );
    const composerBody = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as { text: string; attachmentIds?: string[] };
    expect(composerBody.text).toBe("my draft");
    expect(composerBody.attachmentIds).toHaveLength(1);
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments).toEqual([]);
    expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 0, drafts: {} });
  });

  it("issue #374 regression (round 5, high 1): concurrent same-generation edits to different chats both survive", async () => {
    const secondSession = {
      id: "sess_2",
      botId: "bot_1",
      title: "Chat 2",
      lastOpenedAt: 2,
      createdAt: 1,
      updatedAt: 2,
    };
    const serverA = cachedServer({ title: "Concurrent", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    serverA.sessions.get("bot_1")!.push({ ...secondSession });
    serverA.messages.set("sess_2", []);
    const serverB = cachedServer({ title: "Concurrent", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    serverB.sessions.get("bot_1")!.push({ ...secondSession });
    serverB.messages.set("sess_2", []);

    let pauseNextRecordSet = false;
    let pendingSet: { key: string; value: string } | null = null;
    const pausableA: DraftStorage = {
      get length() {
        return localStorage.length;
      },
      key: (index: number) => localStorage.key(index),
      getItem: (key: string) => localStorage.getItem(key),
      removeItem: (key: string) => localStorage.removeItem(key),
      setItem: (key: string, value: string) => {
        if (pauseNextRecordSet && key.startsWith(CACHE_DRAFTS_RECORD_PREFIX)) {
          pauseNextRecordSet = false;
          pendingSet = { key, value };
          return;
        }
        localStorage.setItem(key, value);
      },
    };

    const tabA = track(createAppStore({ transport: serverA, storage: pausableA }));
    await waitFor(() => tabA.getState().auth === "ready");
    const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
    await waitFor(() => tabB.getState().auth === "ready");

    // Tab A pauses right at its per-chat record write; Tab B edits another chat.
    pauseNextRecordSet = true;
    tabA.setDraft("sess_1", "Tab A edit");
    expect(pendingSet).not.toBeNull();
    expect(pendingSet!.key.startsWith(CACHE_DRAFTS_RECORD_PREFIX)).toBe(true);
    tabB.setDraft("sess_2", "Tab B edit");
    localStorage.setItem(pendingSet!.key, pendingSet!.value);

    expect(readDraftsSnapshot(localStorage)).toEqual({
      epoch: 0,
      drafts: { sess_1: "Tab A edit", sess_2: "Tab B edit" },
    });
    expect(storedDraftsEnvelope()).toEqual({
      v: 2,
      epoch: 0,
      drafts: { sess_1: "Tab A edit", sess_2: "Tab B edit" },
    });

    reloadPage();
    const reloadedServer = cachedServer({ title: "Concurrent", messages: [] });
    reloadedServer.sessions.get("bot_1")!.push({ ...secondSession });
    reloadedServer.messages.set("sess_2", []);
    const reloaded = track(createAppStore({ transport: reloadedServer, storage: localStorage }));
    await waitFor(() => reloaded.getState().auth === "ready");
    expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("Tab A edit");
    expect(reloaded.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("Tab B edit");
  });

  it("issue #374 regression (round 5, high 1): stale same-chat revision and equal-revision concurrent records cannot overwrite a newer peer draft", async () => {
    const serverA = cachedServer({ title: "Revisions", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    const serverB = cachedServer({ title: "Revisions", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    let pauseNextRecordSet = false;
    let pendingSet: { key: string; value: string } | null = null;
    const pausable: DraftStorage = {
      get length() {
        return localStorage.length;
      },
      key: (index: number) => localStorage.key(index),
      getItem: (key: string) => localStorage.getItem(key),
      removeItem: (key: string) => localStorage.removeItem(key),
      setItem: (key: string, value: string) => {
        if (pauseNextRecordSet && key.startsWith(CACHE_DRAFTS_RECORD_PREFIX)) {
          pauseNextRecordSet = false;
          pendingSet = { key, value };
          return;
        }
        localStorage.setItem(key, value);
      },
    };
    const tabA = track(createAppStore({ transport: serverA, storage: pausable }));
    await waitFor(() => tabA.getState().auth === "ready");
    const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
    await waitFor(() => tabB.getState().auth === "ready");

    tabA.setDraft("sess_1", "Base draft");
    expect(readDraftsSnapshot(localStorage)).toEqual({
      epoch: 0,
      drafts: { sess_1: "Base draft" },
    });

    pauseNextRecordSet = true;
    tabA.setDraft("sess_1", "Tab A stale edit");
    expect(pendingSet).not.toBeNull();
    tabB.setDraft("sess_1", "Tab B newer edit");
    tabB.setDraft("sess_1", "Tab B newest edit");
    // The stale rev-2 record lands after Tab B's rev-3 record; it stays stored
    // but cannot win as the visible draft.
    localStorage.setItem(pendingSet!.key, pendingSet!.value);
    expect(readDraftsSnapshot(localStorage)).toEqual({
      epoch: 0,
      drafts: { sess_1: "Tab B newest edit" },
    });

    // Low-level equal-revision contention: the deterministic writer tie-break
    // picks the lexicographically greater writer, and conditional writes with
    // preferPeerOnTie withdraw instead of replacing a concurrent peer record.
    localStorage.clear();
    resetLocalCacheForTests();
    expect(writeDraftRecord(localStorage, { epoch: 0, sessionId: "sess_1", text: "base", writer: "w-base" }).ok).toBe(true);
    expect(pendingSet).not.toBeNull();
    const pendingBefore = pendingSet;
    let pauseTie = true;
    let pendingTie: { key: string; value: string } | null = null;
    const tieStorage: DraftStorage = {
      get length() {
        return localStorage.length;
      },
      key: (index: number) => localStorage.key(index),
      getItem: (key: string) => localStorage.getItem(key),
      removeItem: (key: string) => localStorage.removeItem(key),
      setItem: (key: string, value: string) => {
        if (pauseTie && key.startsWith(CACHE_DRAFTS_RECORD_PREFIX) && key.includes(".2.")) {
          pauseTie = false;
          pendingTie = { key, value };
          return;
        }
        localStorage.setItem(key, value);
      },
    };
    expect(writeDraftRecord(tieStorage, { epoch: 0, sessionId: "sess_1", text: "alpha", writer: "w-aaa" }).ok).toBe(true);
    expect(pendingTie).not.toBeNull();
    expect(writeDraftRecord(localStorage, { epoch: 0, sessionId: "sess_1", text: "zeta", writer: "w-zzz" }).text).toBe("zeta");
    localStorage.setItem(pendingTie!.key, pendingTie!.value);
    expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: 0, drafts: { sess_1: "zeta" } });
    expect(pendingBefore).not.toBeNull();

    // Current winner is rev 2 / w-zzz. A conditional stale overlay (higher
    // writer id w-zzz2) races a concurrent peer rev-3 write (w-peer) landing
    // first; preferPeerOnTie withdraws the conditional record.
    let injectedPeer = false;
    const peerKey = `${CACHE_DRAFTS_RECORD_PREFIX}0.sess_1.3.w-peer`;
    const peerValue = JSON.stringify({
      v: 3,
      epoch: 0,
      sessionId: "sess_1",
      rev: 3,
      writer: "w-peer",
      text: "peer replacement",
    });
    const racingStorage: DraftStorage = {
      get length() {
        return localStorage.length;
      },
      key: (index: number) => localStorage.key(index),
      getItem: (key: string) => localStorage.getItem(key),
      removeItem: (key: string) => localStorage.removeItem(key),
      setItem: (key: string, value: string) => {
        if (!injectedPeer && key.startsWith(CACHE_DRAFTS_RECORD_PREFIX) && key.includes(".3.")) {
          injectedPeer = true;
          localStorage.setItem(peerKey, peerValue);
        }
        localStorage.setItem(key, value);
      },
    };
    const conditional = writeDraftRecord(racingStorage, {
      epoch: 0,
      sessionId: "sess_1",
      text: "stale conditional overlay",
      writer: "w-zzz2",
      expected: { rev: 2, writer: "w-zzz", text: "zeta" },
      preferPeerOnTie: true,
    });
    expect(injectedPeer).toBe(true);
    expect(conditional.ok).toBe(true);
    expect(conditional.conflict).toBe(true);
    expect(conditional.text).toBe("peer replacement");
    expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: 0, drafts: { sess_1: "peer replacement" } });

    reloadPage();
    const reloaded = track(createAppStore({ transport: cachedServer({ title: "Revisions", messages: [] }), storage: localStorage }));
    await waitFor(() => reloaded.getState().auth === "ready");
    expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("peer replacement");
  });

  it("issue #374 regression (round 5, high 2): an unsaved local overlay never overwrites a peer's newer same-chat draft on send, failed queue, or flush", async () => {
    const backing = new Map<string, string>();
    let failC = false;
    const makeStorage = (shouldFail: () => boolean): DraftStorage => ({
      get length() {
        return backing.size;
      },
      key: (index: number) => Array.from(backing.keys())[index] ?? null,
      getItem: (key: string) => backing.get(key) ?? null,
      removeItem: (key: string) => {
        backing.delete(key);
      },
      setItem: (key: string, value: string) => {
        if (shouldFail()) {
          const err = new Error("QuotaExceededError");
          err.name = "QuotaExceededError";
          throw err;
        }
        backing.set(key, value);
      },
    });
    const storageC = makeStorage(() => failC);
    const storageB = makeStorage(() => false);
    const addSession = (server: FakeLiveServer, id: string) => {
      server.sessions.get("bot_1")!.push({
        id,
        botId: "bot_1",
        title: id,
        lastOpenedAt: 2,
        createdAt: 1,
        updatedAt: 2,
      });
      server.messages.set(id, []);
    };
    const serverC = cachedServer({ title: "Overlay", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    const serverB = cachedServer({ title: "Overlay", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    addSession(serverC, "sess_2");
    addSession(serverC, "sess_3");
    addSession(serverB, "sess_2");
    addSession(serverB, "sess_3");

    const tabC = track(createAppStore({ transport: serverC, storage: storageC }));
    await waitFor(() => tabC.getState().auth === "ready");
    const tabB = track(createAppStore({ transport: serverB, storage: storageB }));
    await waitFor(() => tabB.getState().auth === "ready");

    // 1) Send with a dirty local overlay while peer wrote a newer same-chat draft.
    tabC.setDraft("sess_1", "C persisted base");
    expect(readDraftsSnapshot(storageC)).toEqual({ epoch: 0, drafts: { sess_1: "C persisted base" } });
    failC = true;
    tabC.setDraft("sess_1", "C unsaved newer");
    expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("C unsaved newer");
    expect(readDraftsSnapshot(storageC)).toEqual({ epoch: 0, drafts: { sess_1: "C persisted base" } });
    tabB.setDraft("sess_1", "B peer newer");
    failC = false;
    tabC.sendMessage("C unsaved newer", "sess_1");
    await waitFor(() => serverC.calls.some((call) => call.method === "sendMessage"));
    expect(readDraftsSnapshot(storageC)).toEqual({ epoch: 0, drafts: { sess_1: "B peer newer" } });
    expect(tabC.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("B peer newer");

    // 2) Failed queue with a dirty local overlay preserves the peer replacement.
    tabC.setDraft("sess_2", "C queue base");
    failC = true;
    tabC.setDraft("sess_2", "C unsaved queued");
    failC = false;
    tabB.setDraft("sess_2", "B peer queued replacement");
    serverC.config.failSend = true;
    const callsBeforeQueue = serverC.calls.filter((call) => call.method === "sendMessage").length;
    tabC.sendMessage("C unsaved queued", "sess_2", "queue");
    await waitFor(
      () => serverC.calls.filter((call) => call.method === "sendMessage").length > callsBeforeQueue,
    );
    await waitFor(() => tabC.getState().toast !== null);
    serverC.config.failSend = false;
    expect(readDraftsSnapshot(storageC)).toEqual({
      epoch: 0,
      drafts: {
        sess_1: "B peer newer",
        sess_2: "B peer queued replacement",
      },
    });
    expect(tabC.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("B peer queued replacement");
    expect(tabC.getState().sessions.find((s) => s.id === "sess_2")?.queuedMessages ?? []).toEqual([]);

    // 3) A later successful edit flushes dirty overlays; a stale same-chat
    // overlay is dropped and synced to the peer instead of overwriting it.
    tabC.setDraft("sess_3", "C stale base");
    failC = true;
    tabC.setDraft("sess_3", "C stale overlay");
    tabB.setDraft("sess_3", "B fresh peer");
    failC = false;
    tabC.setDraft("sess_2", "C fresh unrelated");
    expect(tabC.getState().sessions.find((s) => s.id === "sess_3")?.draft).toBe("B fresh peer");
    expect(tabC.getState().sessions.find((s) => s.id === "sess_2")?.draft).toBe("C fresh unrelated");
    expect(readDraftsSnapshot(storageC)).toEqual({
      epoch: 0,
      drafts: {
        sess_1: "B peer newer",
        sess_2: "C fresh unrelated",
        sess_3: "B fresh peer",
      },
    });
  });

  it("issue #374 regression (round 5, high 3): a suggested reply with an empty composer preserves pending attachments, while an attachment-only composer send still consumes them", async () => {
    const server = cachedServer({ title: "Suggested attachments", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready");

    const file = new File([new Uint8Array([137, 80, 78, 71])], "note.png", { type: "image/png" });
    store.attachFiles("sess_1", [file]);
    await waitFor(() => {
      const pending = store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments ?? [];
      return pending.length === 1 && pending[0]?.status === "uploaded";
    });
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");

    // Suggested reply while the composer is empty must not grab the unrelated
    // pending attachment or clear it.
    store.sendMessage("Suggested reply", "sess_1");
    await waitFor(() => server.calls.some((call) => call.method === "sendMessage"));
    const suggested = server.calls.find((call) => call.method === "sendMessage")!.args[2] as {
      text: string;
      attachmentIds?: string[];
    };
    expect(suggested.text).toBe("Suggested reply");
    expect(suggested.attachmentIds).toBeUndefined();
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe("");
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments).toHaveLength(1);
    expect(storedDraftsEnvelope()).toBeNull();

    // Queueing a suggested reply does not consume them either.
    await waitFor(() => !store.getState().sessions.find((s) => s.id === "sess_1")?.sending);
    const callsBeforeQueue = server.calls.filter((call) => call.method === "sendMessage").length;
    store.sendMessage("Suggested queue", "sess_1", "queue");
    await waitFor(
      () => server.calls.filter((call) => call.method === "sendMessage").length > callsBeforeQueue,
    );
    const suggestedQueue = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as { text: string; mode?: string; attachmentIds?: string[] };
    expect(suggestedQueue.text).toBe("Suggested queue");
    expect(suggestedQueue.mode).toBe("queue");
    expect(suggestedQueue.attachmentIds).toBeUndefined();
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments).toHaveLength(1);

    // Submitting the composer itself (empty text plus the attachment) still
    // includes and clears the pending attachment.
    await waitFor(() => !store.getState().sessions.find((s) => s.id === "sess_1")?.sending);
    const callsBeforeComposer = server.calls.filter((call) => call.method === "sendMessage").length;
    store.sendMessage("", "sess_1");
    await waitFor(
      () => server.calls.filter((call) => call.method === "sendMessage").length > callsBeforeComposer,
    );
    const attachmentOnly = server.calls
      .filter((call) => call.method === "sendMessage")
      .at(-1)!.args[2] as { text: string; attachmentIds?: string[] };
    expect(attachmentOnly.text).toBe("");
    expect(attachmentOnly.attachmentIds).toHaveLength(1);
    expect(store.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments).toEqual([]);
  });

  it("issue #374 regression (round 5, medium): failed queue recovery never restores old attachments beside a peer replacement draft or into a newer generation", async () => {
    const serverC = cachedServer({
      title: "Queue attachments",
      messages: [cloudMessage("m1", "assistant", "Hi", 1)],
    });
    serverC.sessions.get("bot_1")!.push({
      id: "sess_2",
      botId: "bot_1",
      title: "Chat 2",
      lastOpenedAt: 2,
      createdAt: 1,
      updatedAt: 2,
    });
    serverC.messages.set("sess_2", []);
    const serverB = cachedServer({ title: "Queue attachments", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
    const tabC = track(createAppStore({ transport: serverC, storage: localStorage }));
    await waitFor(() => tabC.getState().auth === "ready");
    const tabB = track(createAppStore({ transport: serverB, storage: localStorage }));
    await waitFor(() => tabB.getState().auth === "ready");

    // 1) Same-generation peer replacement draft: old queued attachment must not be restored beside it.
    tabC.setDraft("sess_1", "Old queue with attachment");
    tabC.attachFiles("sess_1", [new File([new Uint8Array([137, 80, 78, 71])], "old.png", { type: "image/png" })]);
    await waitFor(() => {
      const pending = tabC.getState().sessions.find((s) => s.id === "sess_1")?.pendingAttachments ?? [];
      return pending.length === 1 && pending[0]?.status === "uploaded";
    });
    let releaseFirst!: () => void;
    serverC.config.sendWait = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    serverC.config.failSend = true;
    const callsBeforeFirst = serverC.calls.filter((call) => call.method === "sendMessage").length;
    tabC.sendMessage("Old queue with attachment", "sess_1", "queue");
    await waitFor(
      () => serverC.calls.filter((call) => call.method === "sendMessage").length > callsBeforeFirst,
    );
    tabB.setDraft("sess_1", "Peer replacement draft");
    releaseFirst();
    await waitFor(() => tabC.getState().toast !== null);
    serverC.config.failSend = false;
    expect(readDraftsSnapshot(localStorage)).toEqual({
      epoch: 0,
      drafts: { sess_1: "Peer replacement draft" },
    });
    const sessionAfterPeer = tabC.getState().sessions.find((s) => s.id === "sess_1");
    expect(sessionAfterPeer?.draft).toBe("Peer replacement draft");
    expect(sessionAfterPeer?.pendingAttachments ?? []).toEqual([]);
    expect(sessionAfterPeer?.queuedRetry).toBeUndefined();

    // 2) Newer generation clear while the queue request is in flight: old attachment is not restored either.
    tabC.setDraft("sess_2", "Old queue before clear");
    tabC.attachFiles("sess_2", [new File([new Uint8Array([137, 80, 78, 71])], "old2.png", { type: "image/png" })]);
    await waitFor(() => {
      const pending = tabC.getState().sessions.find((s) => s.id === "sess_2")?.pendingAttachments ?? [];
      return pending.length === 1 && pending[0]?.status === "uploaded";
    });
    let releaseSecond!: () => void;
    serverC.config.sendWait = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    serverC.config.failSend = true;
    const callsBeforeSecond = serverC.calls.filter((call) => call.method === "sendMessage").length;
    tabC.sendMessage("Old queue before clear", "sess_2", "queue");
    await waitFor(
      () => serverC.calls.filter((call) => call.method === "sendMessage").length > callsBeforeSecond,
    );
    await tabB.clearLocalCache({ includeDrafts: true });
    releaseSecond();
    await waitFor(() =>
      (tabC.getState().sessions.find((s) => s.id === "sess_2")?.queuedMessages ?? []).length === 0,
    );
    serverC.config.failSend = false;
    expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: 1, drafts: {} });
    const sessionAfterClear = tabC.getState().sessions.find((s) => s.id === "sess_2");
    expect(sessionAfterClear?.draft).toBe("");
    expect(sessionAfterClear?.pendingAttachments ?? []).toEqual([]);
  });

  it("issue #374 regression (round 5, medium): an expired bakery-lock owner is fenced after eviction and cannot publish a stale clear over a newer generation", async () => {
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
    try {
      Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
      const backing = new Map<string, string>();
      let injectedCompetitor = false;
      const storage: DraftStorage = {
        get length() {
          return backing.size;
        },
        key: (index: number) => Array.from(backing.keys())[index] ?? null,
        getItem: (key: string) => backing.get(key) ?? null,
        removeItem: (key: string) => {
          backing.delete(key);
        },
        setItem: (key: string, value: string) => {
          // Simulate a frozen owner whose claim expired and was evicted: while
          // it is stalled writing its gen-1 tombstone, a rival clear commits
          // gen 1 and another tab writes a gen-1 draft.
          if (!injectedCompetitor && key === `${CACHE_DRAFTS_GENERATION_PREFIX}1`) {
            injectedCompetitor = true;
            for (const claimKey of Array.from(backing.keys())) {
              if (claimKey.startsWith(DRAFT_LOCK_CLAIM_PREFIX)) backing.delete(claimKey);
            }
            backing.set(`${CACHE_DRAFTS_GENERATION_PREFIX}1`, JSON.stringify({ v: 2, epoch: 1, drafts: {} }));
            backing.set(
              `${CACHE_DRAFTS_RECORD_PREFIX}1.sess_1.1.w-b`,
              JSON.stringify({
                v: 3,
                epoch: 1,
                sessionId: "sess_1",
                rev: 1,
                writer: "w-b",
                text: "Tab B gen-1 draft",
              }),
            );
          }
          backing.set(key, value);
        },
      };

      const epoch = await beginDraftClear(storage, 0);
      expect(injectedCompetitor).toBe(true);
      // The evicted owner detected the lost fence, reacquired the lock, and
      // serialized its clear after the rival's generation instead of treating
      // the stale gen-1 attempt as its published result.
      expect(epoch).toBe(2);
      expect(readDraftsSnapshot(storage)).toEqual({ epoch: 2, drafts: {} });
      expect(Array.from(backing.keys()).filter((key) => key.startsWith(DRAFT_LOCK_CLAIM_PREFIX))).toEqual([]);
      expect(
        Array.from(backing.keys()).filter((key) => key.startsWith(CACHE_DRAFTS_GENERATION_PREFIX)),
      ).toEqual([`${CACHE_DRAFTS_GENERATION_PREFIX}2`]);
    } finally {
      if (originalLocks) Object.defineProperty(navigator, "locks", originalLocks);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });
})
