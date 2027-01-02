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
  clearAllDraftsStorage,
  readDraftsSnapshot,
  writeDraftsSnapshot,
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
  let best: { v: number; epoch: number; drafts: Record<string, string> } | null = null;
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (!key || !key.startsWith(CACHE_DRAFTS_GENERATION_PREFIX)) continue;
    const suffix = key.slice(CACHE_DRAFTS_GENERATION_PREFIX.length);
    if (!/^(?:0|[1-9]\d*)$/.test(suffix)) continue;
    const keyEpoch = Number(suffix);
    if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 0) continue;
    const raw = localStorage.getItem(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        parsed.v === 2 &&
        parsed.epoch === keyEpoch &&
        parsed.drafts &&
        typeof parsed.drafts === "object" &&
        !Array.isArray(parsed.drafts)
      ) {
        if (!best || keyEpoch > best.epoch) {
          best = {
            v: 2,
            epoch: keyEpoch,
            drafts: parsed.drafts as Record<string, string>,
          };
        }
      }
    } catch {
      // Ignore malformed generation keys.
    }
  }
  if (best) return best;
  const raw = localStorage.getItem(CACHE_DRAFTS_KEY);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.v === 2) {
    return {
      v: parsed.v as number,
      epoch: parsed.epoch as number,
      drafts: (parsed.drafts ?? {}) as Record<string, string>,
    };
  }
  return { drafts: parsed as Record<string, string> };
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

    // A BroadcastChannel cleared message with includeDrafts: true from another tab wipes drafts too.
    const peerChannel = new BroadcastChannel("tinybots-cache");
    peerChannel.postMessage({ type: "cleared", reason: "user_clear", includeDrafts: true });
    await waitFor(
      () =>
        tabB.getState().sessions.find((s) => s.id === "sess_1")?.draft === "" &&
        tabB.getState().deckDrafts === undefined,
    );
    expect(localStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
    expect(generationKeysInStorage()).toEqual([]);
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
        epoch: 77,
      });
      peerChannel.postMessage({
        type: "cleared",
        reason: "user_clear",
        includeDrafts: true,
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

  it("issue #374: frozen tab processing an older includeDrafts broadcast late clears its own stale draft without deleting another tab's newer post-clear draft", async () => {
    await withControllableBroadcastChannel(async () => {
      let tabC: AppStore | null = null;
      let resetFreshCache: (() => void) | null = null;
      try {
        const serverA = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverB = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const serverC = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });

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

        // Clean up Tab C and simulate a full reload to verify B's draft persists.
        tabC.destroy();
        tabC = null;
        resetFreshCache();
        resetFreshCache = null;

        reloadPage();
        const reloadedServer = cachedServer({ title: "Chat", messages: [cloudMessage("m1", "assistant", "Hi", 1)] });
        const reloaded = track(createAppStore({ transport: reloadedServer, storage: localStorage }));
        await waitFor(() => reloaded.getState().auth === "ready");
        expect(reloaded.getState().sessions.find((s) => s.id === "sess_1")?.draft).toBe(
          "Tab B brand-new post-clear draft",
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
      localStorage.removeItem(`${CACHE_DRAFTS_GENERATION_PREFIX}50`);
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

      // Generation isolation: a stale-generation tab writing or erasing cannot overwrite or delete a newer-epoch generation.
      reloadPage();
      localStorage.clear();
      setGeneration(5, { sess_1: "stale tab draft" });
      const staleServer = cachedServer({ title: "Stale writer", messages: [] });
      const staleTab = track(createAppStore({ transport: staleServer, storage: localStorage }));
      await waitFor(() => staleTab.getState().auth === "ready");

      // Another tab advances storage to a newer generation (9_000_000_000_000).
      const newerEpoch = 9_000_000_000_000;
      setGeneration(newerEpoch, { sess_1: "newer tab draft" });

      // Stale tab edits its draft -> only writes its own generation-5 key, newer generation stays intact.
      staleTab.setDraft("sess_1", "stale overwrite attempt");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: newerEpoch,
        drafts: { sess_1: "newer tab draft" },
      });

      // Stale tab empties its draft -> newer generation still intact.
      staleTab.setDraft("sess_1", "");
      expect(storedDraftsEnvelope()).toEqual({
        v: 2,
        epoch: newerEpoch,
        drafts: { sess_1: "newer tab draft" },
      });
    });
  });

  it("issue #374: generation tombstone isolates stale-tab writes before broadcast delivery, allows same-epoch writes, and persists on erasing the last draft", async () => {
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

        // Stale tab types AFTER clear but BEFORE receiving the broadcast -> writes only to gen 0; gen 1 tombstone still wins.
        staleTab.setDraft("sess_1", "Stale post-clear write attempt");
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });
        expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: clearEpoch, drafts: {} });

        // Even erasing in the stale tab must not remove or downgrade the gen 1 tombstone.
        staleTab.setDraft("sess_1", "");
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });
        staleTab.setDraft("sess_1", "Stale draft before broadcast");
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
        // so an older-generation tab still cannot resurrect cleared drafts.
        tabB.setDraft("sess_1", "");
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });
        expect(localStorage.getItem(`${CACHE_DRAFTS_GENERATION_PREFIX}${clearEpoch}`)).not.toBeNull();

        // Verify a lower-epoch tab loaded earlier cannot resurrect cleared drafts over the post-erase tombstone.
        staleTab.destroy();
        staleTab = null;
        resetFreshCache();
        resetFreshCache = null;

        const savedTombstone = localStorage.getItem(`${CACHE_DRAFTS_GENERATION_PREFIX}${clearEpoch}`)!;
        localStorage.removeItem(`${CACHE_DRAFTS_GENERATION_PREFIX}${clearEpoch}`);
        setGeneration(0, { sess_1: "epoch-0 draft" });
        const oldServer = cachedServer({ title: "Old tab", messages: [] });
        const oldTab = track(createAppStore({ transport: oldServer, storage: localStorage }));
        await waitFor(() => oldTab.getState().auth === "ready");
        // Restore the higher-epoch tombstone written by Tab B's erase.
        localStorage.setItem(`${CACHE_DRAFTS_GENERATION_PREFIX}${clearEpoch}`, savedTombstone);
        oldTab.setDraft("sess_1", "Resurrected after erase");
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: clearEpoch, drafts: {} });

        // Reload confirms cleared drafts never reappear.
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

  it("issue #374 regression (finding 2): stale-generation writer interleaving after clear + post-clear draft cannot overwrite newer generation", async () => {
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

        // Fresh-module Tab C starts at draft generation 0 with a paused channel.
        vi.resetModules();
        const freshStoreMod = await import("../src/lib/store");
        const freshCacheMod = await import("../src/lib/local-cache");
        resetFreshCache = freshCacheMod.resetLocalCacheForTests;
        staleTabC = freshStoreMod.createAppStore({ transport: serverC, storage: localStorage });
        await waitFor(() => staleTabC!.getState().auth === "ready");

        const channelC = ControllableBroadcastChannel.created[channelsBeforeC]!;
        channelC.paused = true;
        staleTabC.setDraft("sess_1", "Pre-clear draft in C");

        // Tab A clears drafts (generation 1) and Tab B writes a new post-clear draft (generation 1).
        await tabA.clearLocalCache({ includeDrafts: true });
        expect(storedDraftsEnvelope()).toEqual({ v: 2, epoch: 1, drafts: {} });
        tabB.setDraft("sess_1", "Tab B post-clear draft");
        expect(storedDraftsEnvelope()).toEqual({
          v: 2,
          epoch: 1,
          drafts: { sess_1: "Tab B post-clear draft" },
        });

        // Stale Tab C completes a pending write at generation 0 AFTER both clear and B's write.
        staleTabC.setDraft("sess_1", "Stale C late write");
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

        // Stale peer still at epoch 42 cannot restore the draft over generation 43.
        stalePeer.setDraft("sess_1", "Stale epoch-42 restore attempt");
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

  it("issue #374: draft-storage supports non-enumerable custom storages and null storage safely", () => {
    const data = new Map<string, string>();
    const nonEnumStorage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    };

    // Legacy base reads at epoch 0 and is removed on v2 write.
    nonEnumStorage.setItem(CACHE_DRAFTS_KEY, JSON.stringify({ sess_1: "legacy" }));
    expect(readDraftsSnapshot(nonEnumStorage)).toEqual({ epoch: 0, drafts: { sess_1: "legacy" } });

    const clearEpoch = beginDraftClear(nonEnumStorage, 0);
    expect(clearEpoch).toBe(1);
    expect(nonEnumStorage.getItem(CACHE_DRAFTS_KEY)).toBeNull();
    expect(readDraftsSnapshot(nonEnumStorage)).toEqual({ epoch: 1, drafts: {} });

    // Newer generation write + stale generation write: higher generation always wins.
    writeDraftsSnapshot(nonEnumStorage, { epoch: 1, drafts: { sess_1: "gen1" } });
    writeDraftsSnapshot(nonEnumStorage, { epoch: 0, drafts: { sess_1: "stale gen0" } });
    expect(readDraftsSnapshot(nonEnumStorage)).toEqual({ epoch: 1, drafts: { sess_1: "gen1" } });

    // clearAllDraftsStorage clears all tracked generations and legacy base.
    clearAllDraftsStorage(nonEnumStorage);
    expect(readDraftsSnapshot(nonEnumStorage)).toBeNull();
    expect(data.size).toBe(0);

    // Null storage degrades safely and still advances epoch.
    expect(readDraftsSnapshot(null)).toBeNull();
    expect(beginDraftClear(null, 0)).toBe(1);
    expect(beginDraftClear(null, 42)).toBe(43);
    expect(beginDraftClear(null, Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });
});
