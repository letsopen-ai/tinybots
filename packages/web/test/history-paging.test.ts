import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeHistoryCursor, encodeHistoryCursor, type ApiMessage } from "@tinybots/protocol";
import { createAppStore, type AppStore } from "../src/lib/store";
import { LiveApiError } from "../src/lib/live";
import type { Session } from "../src/lib/api";
import { FakeIndexedDB } from "./fake-indexeddb";
import { FakeLiveServer } from "./fake-live";
import {
  CACHE_HISTORY_SCHEMA_VERSION,
  clearCacheScopeHint,
  hydrateCache,
  projectCachedBot,
  projectCachedMessage,
  projectCachedSession,
  readCachedHistory,
  resetLocalCacheForTests,
  writeCacheScopeHint,
  writeRefreshSnapshot,
} from "../src/lib/local-cache";

const SCOPE = "dev_scope_paging";
const stores: AppStore[] = [];
let fake: FakeIndexedDB | null = null;
let originalIndexedDB: PropertyDescriptor | undefined;

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

function msg(index: number, extra: Partial<ApiMessage> = {}): ApiMessage {
  return {
    id: `m${String(index).padStart(3, "0")}`,
    sessionId: "sess_1",
    role: index % 2 === 0 ? "assistant" : "user",
    text: `Message ${index}`,
    createdAt: index,
    ...extra,
  };
}

function range(from: number, to: number): ApiMessage[] {
  const out: ApiMessage[] = [];
  for (let index = from; index <= to; index += 1) out.push(msg(index));
  return out;
}

function serverWithMessages(messages: ApiMessage[]) {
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
  const session = {
    id: "sess_1",
    botId: "bot_1",
    title: "Long chat",
    lastOpenedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  };
  server.sessions.set("bot_1", [session]);
  server.messages.set("sess_1", messages);
  return { server, session };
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

function track(store: AppStore): AppStore {
  stores.push(store);
  return store;
}

function sessionOf(store: AppStore): Session {
  return store.getState().sessions.find((item) => item.id === "sess_1")!;
}

beforeEach(() => {
  originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  localStorage.clear();
  clearCacheScopeHint();
  resetLocalCacheForTests();
});

afterEach(() => {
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

describe("P1-3 web history paging", () => {
  it("first screen loads only the newest page; loadOlderHistory walks older pages by keyset until hasOlder is false", async () => {
    const { server } = serverWithMessages(range(1, 120));
    const store = track(createAppStore({ transport: server, storage: memoryStorage() }));
    await waitFor(() => store.getState().auth === "ready");
    await waitFor(() => sessionOf(store).loaded === true);

    let session = sessionOf(store);
    expect(session.messages.map((message) => message.id)).toEqual(
      range(71, 120).map((message) => message.id),
    );
    expect(session.windowedHistory).toBe(true);
    expect(session.hasOlder).toBe(true);
    expect(session.loadingOlder).toBe(false);
    expect(decodeHistoryCursor(session.oldestCursor!)).toEqual({ createdAt: 71, id: "m071" });
    expect(decodeHistoryCursor(session.newestCursor!)).toEqual({ createdAt: 120, id: "m120" });
    const calls = server.calls.filter((call) => call.method === "getHistory");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.slice(0, 3)).toEqual(["bot_1", "sess_1", { limit: 50 }]);

    // Page 2: the 50 messages right before m071.
    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).messages.length === 100);
    session = sessionOf(store);
    expect(session.messages.map((message) => message.id)).toEqual(
      range(21, 120).map((message) => message.id),
    );
    expect(session.hasOlder).toBe(true);
    expect(session.oldestCursor).toBe(encodeHistoryCursor(21, "m021"));
    expect(session.loadingOlder).toBe(false);
    const secondCall = server.calls.filter((call) => call.method === "getHistory")[1]!;
    expect(secondCall.args.slice(0, 3)).toEqual([
      "bot_1",
      "sess_1",
      { limit: 50, before: encodeHistoryCursor(71, "m071") },
    ]);

    // Page 3: the first 20 messages; nothing older remains.
    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).messages.length === 120);
    session = sessionOf(store);
    expect(session.messages.map((message) => message.id)).toEqual(
      range(1, 120).map((message) => message.id),
    );
    expect(session.hasOlder).toBe(false);
    expect(session.oldestCursor).toBe(encodeHistoryCursor(1, "m001"));
    expect(new Set(session.messages.map((message) => message.id)).size).toBe(120);
    expect(session.messages.every((message) => message.unverified === undefined)).toBe(true);

    // No more history requests once the beginning is reached.
    const countBefore = server.calls.filter((call) => call.method === "getHistory").length;
    store.loadOlderHistory("sess_1");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.calls.filter((call) => call.method === "getHistory")).toHaveLength(countBefore);
  });

  it("breaks same-millisecond ties by id across pages and shows in-place edits when a page is read again", async () => {
    // 60 messages that all share one millisecond; ids decide the order.
    const tied: ApiMessage[] = [];
    for (let index = 0; index < 60; index += 1) {
      tied.push({
        id: `t_${String(index).padStart(2, "0")}`,
        sessionId: "sess_1",
        role: index % 2 === 0 ? "assistant" : "user",
        text: `Tied ${index}`,
        createdAt: 500,
      });
    }
    const { server } = serverWithMessages(tied);
    const store = track(createAppStore({ transport: server, storage: memoryStorage() }));
    await waitFor(() => store.getState().auth === "ready");
    await waitFor(() => sessionOf(store).loaded === true);
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(
      tied.slice(10).map((message) => message.id),
    );
    expect(decodeHistoryCursor(sessionOf(store).oldestCursor!)).toEqual({ createdAt: 500, id: "t_10" });
    expect(sessionOf(store).hasOlder).toBe(true);

    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).messages.length === 60);
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(tied.map((m) => m.id));
    expect(sessionOf(store).hasOlder).toBe(false);

    // In-place change (outcome written when a run fails) is not a new message:
    // it only arrives by re-reading the page that covers the row.
    server.messages.get("sess_1")!.find((message) => message.id === "t_55")!.outcome = {
      status: "failed",
      text: "stopped by the cloud",
    };
    store.refresh();
    await waitFor(() => store.getState().auth === "ready");
    await waitFor(
      () => sessionOf(store).messages.find((message) => message.id === "t_55")?.outcome?.text === "stopped by the cloud",
    );
    // Refresh returned the latest page again; older verified messages from the
    // in-memory list stay (they are not in this window, and hasOlder is true).
    const afterRefresh = sessionOf(store);
    expect(afterRefresh.messages).toHaveLength(60);
    // The 50 in this refresh window are freshly verified; only the 10 older
    // messages (outside the window, hasOlder=true) stay flagged unverified.
    expect(afterRefresh.messages.slice(0, 10).every((message) => message.unverified === true)).toBe(true);
    expect(afterRefresh.messages.slice(10).every((message) => message.unverified === undefined)).toBe(true);
    expect(afterRefresh.hasOlder).toBe(true);
  });

  it("drops a late older page that was requested before a refresh replaced the session state", async () => {
    const { server } = serverWithMessages(range(1, 120));
    const store = track(createAppStore({ transport: server, storage: memoryStorage() }));
    await waitFor(() => store.getState().auth === "ready");
    await waitFor(() => sessionOf(store).loaded === true);
    expect(sessionOf(store).messages).toHaveLength(50);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = server.getHistory.bind(server);
    let gated = true;
    server.getHistory = async (botId, sessionId, options = {}) => {
      if (gated && options.before) {
        gated = false;
        const page = await original(botId, sessionId, options);
        await gate;
        return page;
      }
      return original(botId, sessionId, options);
    };
    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).loadingOlder === true);

    // A refresh replaces the session list while that page is still in flight.
    const refreshesBefore = server.calls.filter((call) => call.method === "getBots").length;
    store.refresh();
    await waitFor(() => server.calls.filter((call) => call.method === "getBots").length > refreshesBefore);
    // Refresh commits a fresh session list (loadingOlder is gone) after its own
    // history request resolved; only then is the older-page gate released.
    await waitFor(
      () =>
        server.calls.filter((call) => call.method === "getHistory").length >= 3 &&
        store.getState().auth === "ready" &&
        sessionOf(store).loaded === true &&
        sessionOf(store).loadingOlder !== true,
    );
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(
      range(71, 120).map((message) => message.id),
    );

    // The stale page resolves late and is dropped: the refreshed state keeps
    // its own window and cursor instead of regressing to the older request.
    release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const after = sessionOf(store);
    expect(after.messages.map((message) => message.id)).toEqual(
      range(71, 120).map((message) => message.id),
    );
    expect(after.hasOlder).toBe(true);
    expect(after.oldestCursor).toBe(encodeHistoryCursor(71, "m071"));
    expect(after.loadingOlder ?? false).toBe(false);

    // A fresh request after the refresh pages normally.
    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).messages.length === 100);
    expect(sessionOf(store).messages[0]!.id).toBe("m021");
    expect(sessionOf(store).messages[50]!.id).toBe("m071");
  });

  it("still accepts a legacy full-history response from an older server (no window fields)", async () => {
    const { server } = serverWithMessages(range(1, 120));
    // An older Worker ignores the limit query and answers with the whole list.
    server.getHistory = async (botId, sessionId) => {
      server.calls.push({ method: "getHistory", args: [botId, sessionId] });
      const full = await FakeLiveServer.prototype.getHistory.call(server, botId, sessionId);
      delete full.hasOlder;
      delete full.hasNewer;
      delete full.oldestCursor;
      delete full.newestCursor;
      delete full.snapshotSeq;
      return full;
    };
    const store = track(createAppStore({ transport: server, storage: memoryStorage() }));
    await waitFor(() => store.getState().auth === "ready");
    await waitFor(() => sessionOf(store).loaded === true);
    const session = sessionOf(store);
    expect(session.messages).toHaveLength(120);
    expect(session.messages[0]!.id).toBe("m001");
    expect(session.windowedHistory).toBe(false);
    expect(session.hasOlder).toBe(false);
    expect(session.messages.every((message) => message.unverified === undefined)).toBe(true);
    // Nothing to page on a legacy session.
    const before = server.calls.length;
    store.loadOlderHistory("sess_1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.calls).toHaveLength(before);
  });

  it("passes the newest applied activity timestamp back as updatedSince on the next snapshot request", async () => {
    const { server } = serverWithMessages(range(1, 2));
    const second = {
      id: "sess_2",
      botId: "bot_1",
      title: "Second chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    server.sessions.get("bot_1")!.push(second);
    server.messages.set("sess_2", []);
    const optionsSeen: Array<{ updatedSince?: number } | undefined> = [];
    const getAgentActivity = vi.fn(async (_botId: string, options?: { updatedSince?: number }) => {
      optionsSeen.push(options);
      return {
        activity: [
          {
            callId: "call_1",
            sessionId: "sess_1",
            machineId: "mac_1",
            updatedAt: 111,
            events: [
              {
                seq: 1,
                ts: 111,
                event: {
                  kind: "started",
                  runtime: "acp",
                  agent: "claude",
                  can_steer: false,
                  can_permission: false,
                },
              },
            ],
          },
        ],
      };
    });
    Object.assign(server, { getAgentActivity });
    const store = track(createAppStore({ transport: server, storage: memoryStorage() }));
    await waitFor(() => store.getState().auth === "ready");
    await waitFor(() => optionsSeen.length === 1);
    // Fresh page: no cursor yet, so the server's bounded active-call default.
    expect(optionsSeen[0]).toEqual({});
    await waitFor(() => Boolean(sessionOf(store).agentActivities?.call_1));

    store.selectSession("sess_2");
    await waitFor(() => optionsSeen.length === 2);
    expect(optionsSeen[1]).toEqual({ updatedSince: 111 });
  });
});

describe("P1-3 web history paging with the local cache", () => {
  async function seedCacheWith200(coveredSeq = 300): Promise<void> {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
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
        coveredSeq,
        snapshotSeq: coveredSeq,
        messages: range(1, 200).map(projectCachedMessage),
      },
    });
    // Fresh document: module memory resets; cookie + IndexedDB stay.
    resetLocalCacheForTests();
  }

  /** Cloud chat: 200 stored messages m001..m174, m176..m201 (m175 deleted, m201 added). */
  function cloudAfterEdits(): ApiMessage[] {
    return [...range(1, 174), ...range(176, 201)];
  }

  function cachedServer(messages: ApiMessage[]): FakeLiveServer {
    const { server } = serverWithMessages(messages);
    server.approvalDevice = { id: SCOPE, approvalWindowMinutes: 5 };
    // The cached copy was taken at snapshotSeq 300; the server's persistent
    // event watermark must be past that for its newer snapshot to win.
    server.historyHighWater = 1_000;
    return server;
  }

  it("cached 200 + cloud first page of 50: old pages stay as unverified, in-window deletion is honored, and older pages verify on demand", async () => {
    await seedCacheWith200();
    const server = cachedServer(cloudAfterEdits());
    // Hold the network refresh so the cached copy is what the owner sees first.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const getBots = server.getBots.bind(server);
    server.getBots = async () => {
      await gate;
      return getBots();
    };
    const store = track(createAppStore({ transport: server, storage: localStorage }));
    // The cached copy is shown while the first request is in flight: all 200.
    await waitFor(() => store.getState().cacheView === "preview");
    expect(sessionOf(store).fromCache).toBe(true);
    expect(sessionOf(store).messages).toHaveLength(200);
    expect(sessionOf(store).messages[0]!.text).toBe("Message 1");
    expect(server.calls.filter((call) => call.method === "getHistory")).toHaveLength(0);
    release();

    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).loaded === true && sessionOf(store).fromCache === undefined);

    // Cloud's first page = the newest 50 messages at its snapshot:
    // m151..m174, m176..m201 (m175 was deleted inside the window).
    const firstPageIds = [...range(151, 174), ...range(176, 201)].map((message) => message.id);
    expect(firstPageIds).toHaveLength(50);

    let session = sessionOf(store);
    expect(session.windowedHistory).toBe(true);
    expect(session.hasOlder).toBe(true);
    expect(session.messages).toHaveLength(200);
    // Cached old 150: still there, flagged unverified, in their original order.
    expect(session.messages.slice(0, 150).map((message) => message.id)).toEqual(
      range(1, 150).map((message) => message.id),
    );
    expect(session.messages.slice(0, 150).every((message) => message.unverified === true)).toBe(true);
    // The window replaced its own interval: fresh messages, no flags, m175 gone.
    expect(session.messages.slice(150).map((message) => message.id)).toEqual(firstPageIds);
    expect(session.messages.slice(150).every((message) => message.unverified === undefined)).toBe(true);
    expect(session.messages.some((message) => message.id === "m175")).toBe(false);

    // The cache record on disk follows the same rule: 150 old unverified + the verified window.
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return (
        stored?.schemaVersion === CACHE_HISTORY_SCHEMA_VERSION &&
        stored.messages.length === 200 &&
        stored.messages.some((message) => message.id === "m201") &&
        !stored.messages.some((message) => message.id === "m175")
      );
    });
    let stored = await readCachedHistory("sess_1");
    expect(stored!.messages.slice(0, 150).every((message) => message.unverified === true)).toBe(true);
    expect(stored!.messages.slice(150).every((message) => message.unverified === undefined)).toBe(true);
    expect(stored!.windows).toHaveLength(1);
    expect(decodeHistoryCursor(stored!.windows[0]!.oldestCursor!)).toEqual({ createdAt: 151, id: "m151" });
    expect(decodeHistoryCursor(stored!.windows[0]!.newestCursor!)).toEqual({ createdAt: 201, id: "m201" });
    expect(stored!.windows[0]!.snapshotSeq).toBe(stored!.snapshotSeq);

    // Ask for the previous (older) page: m101..m150 come back and get verified.
    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).messages.filter((message) => message.unverified).length === 100);
    session = sessionOf(store);
    expect(session.messages).toHaveLength(200);
    expect(session.messages.slice(0, 100).every((message) => message.unverified === true)).toBe(true);
    expect(session.messages.slice(100).every((message) => message.unverified === undefined)).toBe(true);
    expect(session.messages.map((message) => message.id)).toEqual([
      ...range(1, 174).map((message) => message.id),
      ...range(176, 201).map((message) => message.id),
    ]);
    expect(session.hasOlder).toBe(true);
    expect(session.oldestCursor).toBe(encodeHistoryCursor(101, "m101"));

    // Persisted: two verified windows, still 100 unverified old cached messages.
    await waitFor(async () => {
      const record = await readCachedHistory("sess_1");
      return record?.windows.length === 2 && record.messages.filter((message) => message.unverified).length === 100;
    });
    stored = await readCachedHistory("sess_1");
    expect(stored!.windows.map((window) => decodeHistoryCursor(window.oldestCursor!)?.id)).toEqual([
      "m101",
      "m151",
    ]);
    expect(stored!.messages.some((message) => message.id === "m175")).toBe(false);

    // A fresh page (reload) previews the merged cache: all 200 stored messages,
    // with the still-unverified 100 marked in the record, not passed off as fresh.
    resetLocalCacheForTests();
    const preview = await hydrateCache(SCOPE);
    expect(preview!.activeHistory!.messages).toHaveLength(200);
    expect(preview!.activeHistory!.messages.filter((message) => message.unverified).length).toBe(100);
  });

  it("F367-1: older (`before`) page read at high-water 200 does not raise includedSeq or cache coveredSeq, so delayed WS events 181..200 are still applied", async () => {
    // Seed cache at coveredSeq=100 so the initial latest page at H=150 wins.
    await seedCacheWith200(100);

    const server = cachedServer(range(1, 200));
    server.historyHighWater = 150;
    server.activeRuns.set("sess_1", {
      id: "run_live_1",
      botId: "bot_1",
      sessionId: "sess_1",
      sessionTitle: "Long chat",
      sourceSessionId: "sess_1",
      sourceSessionTitle: "Long chat",
      status: "running",
      startedAt: 1000,
      updatedAt: 1000,
    });

    // Also verify client works even when an older server omits `coverage` on the before page.
    const originalGetHistory = server.getHistory.bind(server);
    server.getHistory = async (botId, sessionId, options = {}) => {
      const result = await originalGetHistory(botId, sessionId, options);
      if (options.before) {
        delete result.coverage;
      }
      return result;
    };

    // Hold refresh briefly so the 200 cached messages hydrate into preview first.
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const originalGetBots = server.getBots.bind(server);
    let gated = true;
    server.getBots = async () => {
      if (gated) {
        gated = false;
        await refreshGate;
      }
      return originalGetBots();
    };

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().cacheView === "preview");
    expect(sessionOf(store).messages).toHaveLength(200);
    releaseRefresh();

    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).loaded === true && sessionOf(store).fromCache === undefined);
    expect(sessionOf(store).run?.id).toBe("run_live_1");

    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 150 && stored.windows.length === 1;
    });

    // Server advances to high-water 200 (run finishes & writes m201 at seq 181..200),
    // but WS events 181..200 are still in flight when the user clicks Load earlier.
    server.historyHighWater = 200;
    server.activeRuns.delete("sess_1");

    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).messages.filter((message) => message.unverified).length === 100);

    // Wait for the older-page cache write to complete: coveredSeq MUST remain 150,
    // NOT 200, while older window [m101, m150] is recorded and m001..m100 stay unverified.
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.windows.length === 2;
    });
    let stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(150);
    expect(stored!.snapshotSeq).toBe(150);
    expect(stored!.messages.slice(0, 100).every((message) => message.unverified === true)).toBe(true);
    expect(stored!.messages.slice(100).every((message) => message.unverified === undefined)).toBe(true);
    // Active run was NOT clobbered by the older page while WS events are still in flight.
    expect(sessionOf(store).run?.id).toBe("run_live_1");

    // Now delayed WS events seq 181 (session.message) and seq 200 (run.finished) arrive.
    const lateReply: ApiMessage = {
      id: "m201",
      sessionId: "sess_1",
      role: "assistant",
      text: "Final answer from seq 181",
      runId: "run_live_1",
      createdAt: 201,
    };
    server.messages.get("sess_1")!.push(lateReply);
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 181,
      botId: "bot_1",
      sessionId: "sess_1",
      message: lateReply,
      at: 201,
    });
    server.deliverDuplicate("bot_1", {
      type: "run.finished",
      seq: 200,
      botId: "bot_1",
      sessionId: "sess_1",
      runId: "run_live_1",
      status: "done",
      at: 202,
    });

    // Both delayed WS events MUST be applied (not skipped as <= includedSeq).
    await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m201"));
    expect(sessionOf(store).messages.find((message) => message.id === "m201")?.text).toBe(
      "Final answer from seq 181",
    );
    expect(sessionOf(store).run).toBeNull();

    // Only after the WS events are applied does cached coveredSeq advance to 200.
    await waitFor(async () => {
      const record = await readCachedHistory("sess_1");
      return record?.coveredSeq === 200 && record.messages.some((message) => message.id === "m201");
    });

    // A subsequent latest page (refresh at H=250) replaces only its covered window
    // [m152..m201]; older cached messages m001..m151 stay retained and marked unverified.
    server.historyHighWater = 250;
    store.refresh();
    await waitFor(async () => {
      const record = await readCachedHistory("sess_1");
      return record?.coveredSeq === 250 && record.snapshotSeq === 250;
    });
    stored = await readCachedHistory("sess_1");
    expect(stored!.messages).toHaveLength(201);
    expect(stored!.messages.slice(0, 151).every((message) => message.unverified === true)).toBe(true);
    expect(stored!.messages.slice(151).every((message) => message.unverified === undefined)).toBe(true);
  });

  it("F367-2: merging the same agent activity response twice does not duplicate events and surfaces same-ms terminal status", async () => {
    const { server } = serverWithMessages(range(1, 2));
    server.sessions.get("bot_1")!.push({
      id: "sess_2",
      botId: "bot_1",
      title: "Second chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    server.messages.set("sess_2", []);

    let fetchCount = 0;
    const baseEvents = [
      {
        seq: 1,
        ts: 500,
        event: {
          kind: "started" as const,
          runtime: "acp" as const,
          agent: "claude",
          can_steer: false,
          can_permission: false,
        },
      },
      {
        seq: 2,
        ts: 500,
        event: { kind: "message_delta" as const, block_id: "b1", text: "Working on it." },
      },
    ];
    const completedEvent = {
      seq: 3,
      ts: 500,
      event: { kind: "status" as const, state: "completed" as const, stop_reason: "end_turn" },
    };

    const optionsSeen: Array<{ updatedSince?: number } | undefined> = [];
    const getAgentActivity = vi.fn(async (_botId: string, options?: { updatedSince?: number }) => {
      fetchCount += 1;
      optionsSeen.push(options);
      if (fetchCount === 1) {
        return {
          activity: [
            {
              callId: "call_same_ms",
              sessionId: "sess_1",
              machineId: "mac_1",
              updatedAt: 500,
              events: baseEvents,
            },
          ],
        };
      }
      // Calls 2 and 3 return the same call at the same updatedAt ms (inclusive >=),
      // now including the terminal completed event.
      return {
        activity: [
          {
            callId: "call_same_ms",
            sessionId: "sess_1",
            machineId: "mac_1",
            updatedAt: 500,
            events: [...baseEvents, completedEvent],
          },
        ],
      };
    });
    Object.assign(server, { getAgentActivity });

    const store = track(createAppStore({ transport: server, storage: memoryStorage() }));
    await waitFor(() => store.getState().auth === "ready");
    await waitFor(() => sessionOf(store).agentActivities?.call_same_ms?.status === "running");
    expect(sessionOf(store).agentActivities?.call_same_ms?.blocks).toEqual([
      { id: "b1", kind: "message", text: "Working on it." },
    ]);

    // Second incremental refresh passes updatedSince=500 and receives the same-ms
    // terminal event without duplicating the existing delta text.
    store.selectSession("sess_2");
    await waitFor(() => optionsSeen.length === 2);
    expect(optionsSeen[1]).toEqual({ updatedSince: 500 });
    await waitFor(() => sessionOf(store).agentActivities?.call_same_ms?.status === "completed");
    expect(sessionOf(store).agentActivities?.call_same_ms?.blocks).toEqual([
      { id: "b1", kind: "message", text: "Working on it." },
    ]);

    // Third refresh merges the exact same response again: still zero duplication.
    store.selectSession("sess_1");
    await waitFor(() => optionsSeen.length === 3);
    expect(optionsSeen[2]).toEqual({ updatedSince: 500 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessionOf(store).agentActivities?.call_same_ms?.status).toBe("completed");
    expect(sessionOf(store).agentActivities?.call_same_ms?.seq).toBe(3);
    expect(sessionOf(store).agentActivities?.call_same_ms?.blocks).toEqual([
      { id: "b1", kind: "message", text: "Working on it." },
    ]);
  });

  it("F367-3: resets loadingOlder when a superseding loadHistory fails and ignores the late older page", async () => {
    const { server } = serverWithMessages(range(1, 120));
    const store = track(createAppStore({ transport: server, storage: memoryStorage() }));
    await waitFor(() => store.getState().auth === "ready");
    await waitFor(() => sessionOf(store).loaded === true);
    expect(sessionOf(store).messages).toHaveLength(50);

    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let failNextLatest = false;
    let holdNextOlder = true;
    const original = server.getHistory.bind(server);
    server.getHistory = async (botId, sessionId, options = {}) => {
      if (options.before && holdNextOlder) {
        holdNextOlder = false;
        const page = await original(botId, sessionId, options);
        await olderGate;
        return page;
      }
      if (!options.before && failNextLatest) {
        failNextLatest = false;
        throw new Error("network down during superseding loadHistory");
      }
      return original(botId, sessionId, options);
    };

    // 1) Start loadOlderHistory and verify it is in flight.
    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).loadingOlder === true);

    // 2) Trigger a superseding loadHistory (via caught_up reset) that fails.
    failNextLatest = true;
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 500,
      resetRequired: true,
      reason: "replay_limit",
    });

    // loadingOlder must clear immediately when superseded and remain false after failure.
    await waitFor(() => sessionOf(store).loadingOlder === false);
    await waitFor(() => store.getState().toast?.includes("network down") === true);
    expect(sessionOf(store).loadingOlder).toBe(false);

    // 3) The superseded older-page response resolves late: it must be dropped
    // and must not flip loadingOlder or corrupt the message list.
    releaseOlder();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sessionOf(store).loadingOlder).toBe(false);
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(
      range(71, 120).map((message) => message.id),
    );

    // 4) User can click "Load earlier messages" again and it works normally.
    store.loadOlderHistory("sess_1");
    await waitFor(() => sessionOf(store).messages.length === 100);
    expect(sessionOf(store).loadingOlder).toBe(false);
  });

  it("N367-1 (a): cursor_ahead rollback reset with NO live events removes rolled-back messages from UI, IDB, subsequent live writes, and reload", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
    const server = cachedServer(range(1, 10));
    server.historyHighWater = 100;

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).messages.length === 10);
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.messages.length === 10 && stored.coveredSeq === 100;
    });

    // Server rolls back to m001..m008 at latestSeq=10 and sends cursor_ahead reset
    // with NO live events arriving during or after reset.
    server.messages.set("sess_1", range(1, 8));
    server.historyHighWater = 10;
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 10,
      resetRequired: true,
      reason: "cursor_ahead",
    });

    // UI must drop m009 and m010 immediately when authoritative history lands.
    await waitFor(() => sessionOf(store).messages.length === 8);
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(
      range(1, 8).map((message) => message.id),
    );

    // IDB dump must NOT contain m009 or m010.
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 10 && stored.messages.length === 8;
    });
    let dump = JSON.stringify(fake.allRecords());
    expect(dump).not.toContain("m009");
    expect(dump).not.toContain("m010");

    // Next post-reset live event must NEVER write m009 or m010 back into the new-generation cache.
    const nextMsg = msg(11, { text: "Post-reset reply" });
    server.messages.get("sess_1")!.push(nextMsg);
    server.historyHighWater = 12;
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 11,
      botId: "bot_1",
      sessionId: "sess_1",
      message: nextMsg,
      at: 11,
    });
    server.deliverDuplicate("bot_1", {
      type: "run.finished",
      seq: 12,
      botId: "bot_1",
      sessionId: "sess_1",
      runId: "run_post_reset",
      status: "done",
      at: 12,
    });
    await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m011"));
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 12 && stored.messages.some((message) => message.id === "m011");
    });
    dump = JSON.stringify(fake.allRecords());
    expect(dump).not.toContain("m009");
    expect(dump).not.toContain("m010");

    // Simulate reload: preview and post-refresh live state + IDB show only m001..m008 + m011.
    store.destroy();
    resetLocalCacheForTests();
    let releaseReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      releaseReload = resolve;
    });
    const originalGetBots = server.getBots.bind(server);
    let gated = true;
    server.getBots = async () => {
      if (gated) {
        gated = false;
        await reloadGate;
      }
      return originalGetBots();
    };
    const reloaded = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => reloaded.getState().cacheView === "preview");
    expect(sessionOf(reloaded).messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m011",
    ]);
    releaseReload();
    await waitFor(() => reloaded.getState().auth === "ready" && reloaded.getState().cacheView === "live");
    await waitFor(() => sessionOf(reloaded).fromCache === undefined);
    expect(sessionOf(reloaded).messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m011",
    ]);
    const finalStored = await readCachedHistory("sess_1");
    expect(finalStored!.messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m011",
    ]);
  });

  it("N367-1 (b): cursor_ahead rollback reset with a post-reset live event arriving during in-flight history drops rolled-back messages and keeps the live message in UI, IDB, and reload", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
    const server = cachedServer(range(1, 10));
    server.historyHighWater = 100;

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).messages.length === 10);
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.messages.length === 10 && stored.coveredSeq === 100;
    });

    // Hold the reset getHistory response in flight while a post-reset live event arrives.
    let releaseResetHistory!: () => void;
    const resetHistoryGate = new Promise<void>((resolve) => {
      releaseResetHistory = resolve;
    });
    let holdNextHistory = true;
    const originalGetHistory = server.getHistory.bind(server);
    server.getHistory = async (botId, sessionId, options = {}) => {
      const response = await originalGetHistory(botId, sessionId, options);
      if (holdNextHistory) {
        holdNextHistory = false;
        await resetHistoryGate;
      }
      return response;
    };

    // Server rolls back to m001..m008 at seq 10 and sends cursor_ahead reset.
    server.messages.set("sess_1", range(1, 8));
    server.historyHighWater = 10;
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 10,
      resetRequired: true,
      reason: "cursor_ahead",
    });

    // Wait for invalidateBotHistories to clear the old generation from IDB.
    await waitFor(async () => (await readCachedHistory("sess_1")) === null);

    // While reset history is still in flight, a post-reset live message + run.finished arrive.
    const livePostReset: ApiMessage = {
      id: "m_post_reset",
      sessionId: "sess_1",
      role: "assistant",
      text: "Post-reset live message",
      createdAt: 11,
    };
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 11,
      botId: "bot_1",
      sessionId: "sess_1",
      message: livePostReset,
      at: 11,
    });
    server.deliverDuplicate("bot_1", {
      type: "run.finished",
      seq: 12,
      botId: "bot_1",
      sessionId: "sess_1",
      runId: "run_live_post_reset",
      status: "done",
      at: 12,
    });
    await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m_post_reset"));

    // While staleAfterReset is still pending, IDB must NOT have pre-reset m009/m010 written!
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await readCachedHistory("sess_1")).toBeNull();

    // Release authoritative reset history (m001..m008 at snapshotSeq 10).
    releaseResetHistory();

    // UI must drop m009 & m010 while keeping m_post_reset.
    await waitFor(() => !sessionOf(store).messages.some((message) => message.id === "m009"));
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m_post_reset",
    ]);

    // IDB must contain m001..m008 + m_post_reset at coveredSeq 12, with ZERO m009/m010.
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return (
        stored?.coveredSeq === 12 &&
        stored.messages.length === 9 &&
        stored.messages.some((message) => message.id === "m_post_reset")
      );
    });
    const dump = JSON.stringify(fake.allRecords());
    expect(dump).not.toContain("m009");
    expect(dump).not.toContain("m010");

    // Simulate reload: preview shows m001..m008 + m_post_reset (no m009/m010).
    store.destroy();
    resetLocalCacheForTests();
    const preview = await hydrateCache(SCOPE);
    expect(preview!.activeHistory!.messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m_post_reset",
    ]);
  });

  it("N367-1 (c): non-reset live event with seq > snapshotSeq racing latest history is still kept, and opening a non-active session with stale cached tail drops rolled-back messages", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
    const server = cachedServer(range(1, 60));
    server.sessions.get("bot_1")!.push({
      id: "sess_2",
      botId: "bot_1",
      title: "Second chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    server.messages.set("sess_2", range(1, 8).map((m) => ({ ...m, sessionId: "sess_2" })));
    server.historyHighWater = 150;

    // Seed sess_2 in IDB with stale tail m009..m010 at coveredSeq=100 (older than server's 150).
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
        projectCachedSession({
          id: "sess_2",
          botId: "bot_1",
          title: "Second chat",
          kind: "chat",
          archivedAt: null,
          lastOpenedAt: 0,
          createdAt: 1,
          updatedAt: 1,
        } as never)!,
      ],
      activeHistory: {
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Long chat",
        lastOpenedAt: 1,
        coveredSeq: 100,
        snapshotSeq: 100,
        messages: range(1, 60).map(projectCachedMessage),
      },
    });
    await import("../src/lib/local-cache").then(({ writeCachedHistory }) =>
      writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_2",
        title: "Second chat",
        lastOpenedAt: 0,
        coveredSeq: 100,
        snapshotSeq: 100,
        messages: range(1, 10).map((m) => projectCachedMessage({ ...m, sessionId: "sess_2" })),
      }),
    );
    resetLocalCacheForTests();

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).loaded === true && sessionOf(store).fromCache === undefined);

    // 1) Opening non-active sess_2 reads cachedSeed (m001..m010) and fetches m001..m008:
    // rolled-back m009..m010 MUST NOT appear in UI or remain in IDB.
    store.selectSession("sess_2");
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === "sess_2")?.loaded === true,
    );
    const sess2 = store.getState().sessions.find((item) => item.id === "sess_2")!;
    expect(sess2.messages.map((message) => message.id)).toEqual(
      range(1, 8).map((message) => message.id),
    );
    await waitFor(async () => {
      const stored2 = await readCachedHistory("sess_2");
      return stored2?.coveredSeq === 150 && stored2.messages.length === 8;
    });
    const stored2 = await readCachedHistory("sess_2");
    expect(stored2!.messages.map((message) => message.id)).toEqual(
      range(1, 8).map((message) => message.id),
    );

    // 2) Normal non-reset case: live event (seq 160) arrives while a latest
    // history read (snapshotSeq 150) is in flight -> live event is KEPT.
    const originalGetHistory = server.getHistory.bind(server);
    server.sessions.get("bot_1")!.push({
      id: "sess_3",
      botId: "bot_1",
      title: "Race chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    server.messages.set("sess_3", range(1, 60).map((m) => ({ ...m, sessionId: "sess_3" })));
    server.historyHighWater = 150;
    store.refresh();
    await waitFor(() => store.getState().sessions.some((item) => item.id === "sess_3"));
    let releaseSess3!: () => void;
    const sess3Gate = new Promise<void>((resolve) => {
      releaseSess3 = resolve;
    });
    let holdSess3 = true;
    server.getHistory = async (botId, sessionId, options = {}) => {
      const page = await originalGetHistory(botId, sessionId, options);
      if (sessionId === "sess_3" && holdSess3) {
        holdSess3 = false;
        await sess3Gate;
      }
      return page;
    };
    store.selectSession("sess_3");
    await waitFor(() => holdSess3 === false);
    const liveNewMsg: ApiMessage = {
      id: "m061_live",
      sessionId: "sess_3",
      role: "assistant",
      text: "Arrived live during non-reset loadHistory",
      createdAt: 61,
    };
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 160,
      botId: "bot_1",
      sessionId: "sess_3",
      message: liveNewMsg,
      at: 61,
    });
    await waitFor(() =>
      store
        .getState()
        .sessions.find((item) => item.id === "sess_3")
        ?.messages.some((message) => message.id === "m061_live") === true,
    );
    releaseSess3();
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === "sess_3")?.loaded === true,
    );
    const sess3 = store.getState().sessions.find((item) => item.id === "sess_3")!;
    expect(sess3.messages.at(-1)?.id).toBe("m061_live");
    expect(sess3.messages.length).toBe(51);
  });

  it("issue #375: server rollback while page is closed rebases IDB on refresh so subsequent reloads do not preview rolled-back messages", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
    const server = cachedServer(range(1, 10));
    server.historyHighWater = 100;

    // 1) Initial load caches m001..m010 at coveredSeq/snapshotSeq 100.
    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).messages.length === 10);
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.messages.length === 10 && stored.coveredSeq === 100;
    });

    // 2) Close page (IDB + localStorage + scope cookie persist).
    store.destroy();
    resetLocalCacheForTests();

    // 3) While closed, the server rolls back to m001..m008 at seq 10.
    server.messages.set("sess_1", range(1, 8));
    server.historyHighWater = 10;

    // 4) Reload #1: gate getBots so preview is observable, then release.
    const baseGetBots = server.getBots.bind(server);
    let releaseReload1!: () => void;
    const gate1 = new Promise<void>((resolve) => {
      releaseReload1 = resolve;
    });
    let gated1 = true;
    server.getBots = async () => {
      if (gated1) {
        gated1 = false;
        await gate1;
      }
      return baseGetBots();
    };

    const reload1 = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => reload1.getState().cacheView === "preview");
    expect(sessionOf(reload1).messages.map((message) => message.id)).toEqual(
      range(1, 10).map((message) => message.id),
    );
    releaseReload1();

    await waitFor(() => reload1.getState().auth === "ready" && reload1.getState().cacheView === "live");
    await waitFor(() => sessionOf(reload1).loaded === true && sessionOf(reload1).fromCache === undefined);
    expect(sessionOf(reload1).messages.map((message) => message.id)).toEqual(
      range(1, 8).map((message) => message.id),
    );

    // IDB must rebase to coveredSeq/snapshotSeq 10 with only m001..m008 (no m009/m010).
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 10 && stored.snapshotSeq === 10 && stored.messages.length === 8;
    });
    const rebased = await readCachedHistory("sess_1");
    expect(rebased!.messages.map((message) => message.id)).toEqual(
      range(1, 8).map((message) => message.id),
    );
    expect(rebased!.coveredSeq).toBe(10);
    expect(rebased!.snapshotSeq).toBe(10);
    let dump = JSON.stringify(fake.allRecords());
    expect(dump).not.toContain("m009");
    expect(dump).not.toContain("m010");

    // 5) Reload #2: preview MUST show only m001..m008 and NEVER briefly resurrect m009/m010.
    reload1.destroy();
    resetLocalCacheForTests();
    let releaseReload2!: () => void;
    const gate2 = new Promise<void>((resolve) => {
      releaseReload2 = resolve;
    });
    let gated2 = true;
    server.getBots = async () => {
      if (gated2) {
        gated2 = false;
        await gate2;
      }
      return baseGetBots();
    };

    const reload2 = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => reload2.getState().cacheView === "preview");
    expect(sessionOf(reload2).messages.map((message) => message.id)).toEqual(
      range(1, 8).map((message) => message.id),
    );
    releaseReload2();
    await waitFor(() => reload2.getState().auth === "ready" && reload2.getState().cacheView === "live");
    await waitFor(() => sessionOf(reload2).loaded === true && sessionOf(reload2).fromCache === undefined);
    expect(sessionOf(reload2).messages.map((message) => message.id)).toEqual(
      range(1, 8).map((message) => message.id),
    );

    // 6) Post-rollback live event at seq 11 advances coveredSeq to 11 and excludes m009/m010.
    const postRollbackMsg = msg(11, { text: "Post-rollback live message" });
    server.messages.get("sess_1")!.push(postRollbackMsg);
    server.historyHighWater = 11;
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 11,
      botId: "bot_1",
      sessionId: "sess_1",
      message: postRollbackMsg,
      at: 11,
    });
    await waitFor(() => sessionOf(reload2).messages.some((message) => message.id === "m011"));
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 11 && stored.messages.some((message) => message.id === "m011");
    });
    dump = JSON.stringify(fake.allRecords());
    expect(dump).not.toContain("m009");
    expect(dump).not.toContain("m010");

    // 7) Same-document refresh() after another rollback (to seq 5, m001..m006)
    // resets in-memory coveredSeqBySession so a following live event at seq 6
    // writes coveredSeq 6 (not the pre-refresh watermark 11).
    server.messages.set("sess_1", range(1, 6));
    server.historyHighWater = 5;
    reload2.refresh();
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 5 && stored.snapshotSeq === 5 && stored.messages.length === 6;
    });
    const postSameDocMsg = msg(7, { id: "m007_fresh", text: "After same-doc refresh" });
    server.messages.get("sess_1")!.push(postSameDocMsg);
    server.historyHighWater = 6;
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 6,
      botId: "bot_1",
      sessionId: "sess_1",
      message: postSameDocMsg,
      at: 7,
    });
    await waitFor(() => sessionOf(reload2).messages.some((message) => message.id === "m007_fresh"));
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.messages.some((message) => message.id === "m007_fresh") === true;
    });
    const afterSameDocLive = await readCachedHistory("sess_1");
    expect(afterSameDocLive!.coveredSeq).toBe(6);
    expect(afterSameDocLive!.messages.map((message) => message.id)).toEqual([
      ...range(1, 6).map((message) => message.id),
      "m007_fresh",
    ]);
  });

  it("issue #375: live-ahead race during loadHistory does not rebase cache or drop live-confirmed messages", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
    const server = cachedServer(range(1, 5));
    server.sessions.get("bot_1")!.push({
      id: "sess_2",
      botId: "bot_1",
      title: "Live-race chat",
      lastOpenedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    server.messages.set(
      "sess_2",
      range(1, 8).map((message) => ({ ...message, sessionId: "sess_2" })),
    );
    server.historyHighWater = 10;

    // Seed IDB with sess_2 already at coveredSeq 11 (e.g., from a live event
    // already persisted) containing m001..m008 + m009_live.
    const liveMsg: ApiMessage = {
      id: "m009_live",
      sessionId: "sess_2",
      role: "assistant",
      text: "Persisted live message at seq 11",
      createdAt: 9,
    };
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
        projectCachedSession({
          id: "sess_2",
          botId: "bot_1",
          title: "Live-race chat",
          kind: "chat",
          archivedAt: null,
          lastOpenedAt: 0,
          createdAt: 1,
          updatedAt: 1,
        } as never)!,
      ],
      activeHistory: {
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Long chat",
        lastOpenedAt: 1,
        coveredSeq: 10,
        snapshotSeq: 10,
        messages: range(1, 5).map(projectCachedMessage),
      },
    });
    const { writeCachedHistory } = await import("../src/lib/local-cache");
    await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_2",
      title: "Live-race chat",
      lastOpenedAt: 0,
      coveredSeq: 11,
      snapshotSeq: 10,
      messages: [
        ...range(1, 8).map((message) => projectCachedMessage({ ...message, sessionId: "sess_2" })),
        projectCachedMessage(liveMsg),
      ],
    });
    resetLocalCacheForTests();

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).loaded === true && sessionOf(store).fromCache === undefined);

    // Hold loadHistory("bot_1", "sess_2") (which returns snapshotSeq 10, m001..m008)
    // while a live event at seq 11 arrives for sess_2.
    let releaseSess2!: () => void;
    const sess2Gate = new Promise<void>((resolve) => {
      releaseSess2 = resolve;
    });
    let held = false;
    const originalGetHistory = server.getHistory.bind(server);
    server.getHistory = async (botId, sessionId, options = {}) => {
      const response = await originalGetHistory(botId, sessionId, options);
      if (sessionId === "sess_2" && !held) {
        held = true;
        await sess2Gate;
      }
      return response;
    };

    store.selectSession("sess_2");
    await waitFor(() => held === true);

    // Live run.finished at seq 11 arrives while the snapshotSeq 10 history read is in flight.
    server.deliverDuplicate("bot_1", {
      type: "run.finished",
      seq: 11,
      botId: "bot_1",
      sessionId: "sess_2",
      runId: "run_live_11",
      status: "done",
      at: 11,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Release the older snapshotSeq 10 response: because live state is ahead (seq 11 > 10),
    // loadHistory must NOT mark authoritativeSnapshot: true, so IDB must NOT rebase down
    // to coveredSeq 10 or drop m009_live.
    releaseSess2();
    await waitFor(
      () => store.getState().sessions.find((item) => item.id === "sess_2")?.loaded === true,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    const stored2 = await readCachedHistory("sess_2");
    expect(stored2).not.toBeNull();
    expect(stored2!.coveredSeq).toBe(11);
    expect(stored2!.messages.map((message) => message.id)).toContain("m009_live");
  });

  it("issue #375: superseded refresh cannot overwrite newer refresh state or downgrade IDB", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
    const server = cachedServer(range(1, 8));
    server.historyHighWater = 10;

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).messages.length === 8);
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 10 && stored.messages.length === 8;
    });

    // Hold refresh A at getHistory (seq 10, 8 messages) while refresh B runs and commits seq 11 (9 messages).
    let releaseRefreshA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseRefreshA = resolve;
    });
    let heldA = false;
    const originalGetHistory = server.getHistory.bind(server);
    server.getHistory = async (botId, sessionId, options = {}) => {
      const response = await originalGetHistory(botId, sessionId, options);
      if (!heldA) {
        heldA = true;
        await gateA;
      }
      return response;
    };

    store.refresh();
    await waitFor(() => heldA === true);

    const newerMsg = msg(9, { text: "Committed by refresh B" });
    server.messages.get("sess_1")!.push(newerMsg);
    server.historyHighWater = 11;
    store.refresh();

    await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m009"));
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 11 && stored.messages.length === 9;
    });
    await waitFor(() => server.calls.filter((call) => call.method === "getMemories").length >= 2);
    const memoriesBeforeReleaseA = server.calls.filter((call) => call.method === "getMemories").length;

    // Release superseded refresh A: it must be discarded quietly without committing or touching IDB.
    releaseRefreshA();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(server.calls.filter((call) => call.method === "getMemories")).toHaveLength(
      memoriesBeforeReleaseA,
    );
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(
      range(1, 9).map((message) => message.id),
    );
    const stored = await readCachedHistory("sess_1");
    expect(stored).not.toBeNull();
    expect(stored!.coveredSeq).toBe(11);
    expect(stored!.snapshotSeq).toBe(11);
    expect(stored!.messages.map((message) => message.id)).toEqual(
      range(1, 9).map((message) => message.id),
    );
  });

  it("issue #375: live session.message arriving during an in-flight refresh survives in UI and IDB without lowering coveredSeq", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
    const server = cachedServer(range(1, 8));
    server.historyHighWater = 10;

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).messages.length === 8);
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 10 && stored.messages.length === 8;
    });

    // 1) Hold a seq-10 refresh while a seq-11 live message arrives and persists to IDB.
    let releaseRefresh1!: () => void;
    const gate1 = new Promise<void>((resolve) => {
      releaseRefresh1 = resolve;
    });
    let held1 = false;
    const originalGetHistory = server.getHistory.bind(server);
    server.getHistory = async (botId, sessionId, options = {}) => {
      const response = await originalGetHistory(botId, sessionId, options);
      if (!held1) {
        held1 = true;
        await gate1;
      }
      return response;
    };

    const memoriesBeforeRefresh1 = server.calls.filter((call) => call.method === "getMemories").length;
    store.refresh();
    await waitFor(() => held1 === true);

    const liveMsg11 = msg(9, { id: "m009_live", text: "Live message at seq 11" });
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 11,
      botId: "bot_1",
      sessionId: "sess_1",
      message: liveMsg11,
      at: 9,
    });
    await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m009_live"));
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 11 && stored.messages.some((message) => message.id === "m009_live");
    });

    // Release seq-10 refresh and wait for commit: m009_live must survive in UI and IDB, with coveredSeq >= 11.
    releaseRefresh1();
    await waitFor(
      () => server.calls.filter((call) => call.method === "getMemories").length > memoriesBeforeRefresh1,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sessionOf(store).messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m009_live",
    ]);
    let stored = await readCachedHistory("sess_1");
    expect(stored).not.toBeNull();
    expect(stored!.coveredSeq).toBeGreaterThanOrEqual(11);
    expect(stored!.messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m009_live",
    ]);

    // 2) Also cover when a live seq-12 message arrives during a held seq-11 refresh
    // and the refresh commits before the debounced live cache write fires.
    server.messages.get("sess_1")!.push(liveMsg11);
    server.historyHighWater = 11;
    let releaseRefresh2!: () => void;
    const gate2 = new Promise<void>((resolve) => {
      releaseRefresh2 = resolve;
    });
    let held2 = false;
    server.getHistory = async (botId, sessionId, options = {}) => {
      const response = await originalGetHistory(botId, sessionId, options);
      if (!held2) {
        held2 = true;
        await gate2;
      }
      return response;
    };

    const memoriesBeforeRefresh2 = server.calls.filter((call) => call.method === "getMemories").length;
    store.refresh();
    await waitFor(() => held2 === true);

    const liveMsg12 = msg(10, { id: "m010_live", text: "Unflushed live message at seq 12" });
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 12,
      botId: "bot_1",
      sessionId: "sess_1",
      message: liveMsg12,
      at: 10,
    });
    await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m010_live"));

    // Release immediately (before the 350ms live debounce timer fires).
    releaseRefresh2();
    await waitFor(
      () => server.calls.filter((call) => call.method === "getMemories").length > memoriesBeforeRefresh2,
    );
    await waitFor(async () => {
      const record = await readCachedHistory("sess_1");
      return (
        record !== null &&
        record.coveredSeq >= 12 &&
        record.messages.some((message) => message.id === "m010_live")
      );
    });
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m009_live",
      "m010_live",
    ]);
    stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(12);
    expect(stored!.messages.map((message) => message.id)).toEqual([
      ...range(1, 8).map((message) => message.id),
      "m009_live",
      "m010_live",
    ]);
  });

  it.each(["listPasskeys", "getMemories", "getConnectors", "getRoutines", "getUsage"] as const)(
    "issue #375: delayed 401 from superseded refresh helper (%s) cannot sign out or purge newer cache",
    async (helperMethod) => {
      fake = new FakeIndexedDB();
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        writable: true,
        value: fake,
      });
      const server = cachedServer(range(1, 8));
      server.historyHighWater = 10;

      const store = track(createAppStore({ transport: server, storage: localStorage }));
      await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
      await waitFor(() => sessionOf(store).messages.length === 8);
      await waitFor(async () => {
        const stored = await readCachedHistory("sess_1");
        return stored?.coveredSeq === 10 && stored.messages.length === 8;
      });
      // Let initial boot's post-commit helpers settle before intercepting refresh A.
      await waitFor(
        () =>
          server.calls.some((call) => call.method === "getRoutines") &&
          server.calls.some((call) => call.method === "getUsage"),
      );

      let release401!: () => void;
      const gate = new Promise<void>((resolve) => {
        release401 = resolve;
      });
      let held = false;
      const original = (server[helperMethod] as (...args: unknown[]) => Promise<unknown>).bind(
        server,
      );
      (server as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[
        helperMethod
      ] = async (...args: unknown[]) => {
        if (!held) {
          held = true;
          await gate;
          throw new LiveApiError(401, "unauthorized", "unauthorized");
        }
        return original(...args);
      };

      // Start refresh A and wait until it enters the intercepted helper.
      store.refresh();
      await waitFor(() => held === true);

      // Refresh B supersedes A and commits seq 11 with a 9th message.
      server.messages.get("sess_1")!.push(msg(9, { text: "Committed by refresh B" }));
      server.historyHighWater = 11;
      store.refresh();

      await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m009"));
      await waitFor(async () => {
        const stored = await readCachedHistory("sess_1");
        return stored?.coveredSeq === 11 && stored.messages.length === 9;
      });

      // Release refresh A's delayed 401: it must be ignored without signing out or purging IDB.
      release401();
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(store.getState().auth).toBe("ready");
      expect(store.getState().cacheView).toBe("live");
      expect(sessionOf(store).messages.map((message) => message.id)).toEqual(
        range(1, 9).map((message) => message.id),
      );
      const stored = await readCachedHistory("sess_1");
      expect(stored).not.toBeNull();
      expect(stored!.coveredSeq).toBe(11);
      expect(stored!.snapshotSeq).toBe(11);
      expect(stored!.messages.map((message) => message.id)).toEqual(
        range(1, 9).map((message) => message.id),
      );
    },
  );

  it("issue #375: delayed refresh cannot undo a newer stream reset", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });
    const server = cachedServer(range(1, 8));
    server.historyHighWater = 20;

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).messages.length === 8);
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 20 && stored.messages.length === 8;
    });

    // Hold refresh A at seq 20 (8 messages).
    let releaseRefreshA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseRefreshA = resolve;
    });
    let heldA = false;
    const originalGetHistory = server.getHistory.bind(server);
    server.getHistory = async (botId, sessionId, options = {}) => {
      const response = await originalGetHistory(botId, sessionId, options);
      if (!heldA) {
        heldA = true;
        await gateA;
      }
      return response;
    };

    store.refresh();
    await waitFor(() => heldA === true);

    // While refresh A is in flight, a replay_limit reset advances the bot to seq 30 (9 messages).
    server.messages.get("sess_1")!.push(msg(9, { id: "m009_reset", text: "Post-reset message" }));
    server.historyHighWater = 30;
    server.simulateCaughtUp({
      type: "caught_up",
      botId: "bot_1",
      latestSeq: 30,
      resetRequired: true,
      reason: "replay_limit",
    });

    await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m009_reset"));
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 30 && stored.messages.length === 9;
    });

    // Release delayed pre-reset refresh A: UI and IDB must remain at seq 30 with all 9 messages.
    releaseRefreshA();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const expectedIds = [...range(1, 8).map((message) => message.id), "m009_reset"];
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(expectedIds);
    const stored = await readCachedHistory("sess_1");
    expect(stored).not.toBeNull();
    expect(stored!.coveredSeq).toBe(30);
    expect(stored!.messages.map((message) => message.id)).toEqual(expectedIds);
  });

  it("issue #375: first live write after windowed rollback does not restore old cached messages", async () => {
    fake = new FakeIndexedDB();
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: fake,
    });

    // Seed IDB with 200 old-generation messages (m001..m200) at coveredSeq 300.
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
        messages: range(1, 200).map(projectCachedMessage),
      },
    });
    resetLocalCacheForTests();

    // Server rolled back to only m100..m180 at seq 100 (latest window = m131..m180, 50 msgs).
    const server = cachedServer(range(100, 180));
    server.historyHighWater = 100;

    // Gate getBots so cached preview (m001..m200) hydrates before refresh commits.
    const baseGetBots = server.getBots.bind(server);
    let releaseBots!: () => void;
    const botsGate = new Promise<void>((resolve) => {
      releaseBots = resolve;
    });
    let gated = true;
    server.getBots = async () => {
      if (gated) {
        gated = false;
        await botsGate;
      }
      return baseGetBots();
    };

    const store = track(createAppStore({ transport: server, storage: localStorage }));
    await waitFor(() => store.getState().cacheView === "preview");
    expect(sessionOf(store).messages).toHaveLength(200);
    releaseBots();

    await waitFor(() => store.getState().auth === "ready" && store.getState().cacheView === "live");
    await waitFor(() => sessionOf(store).loaded === true && sessionOf(store).fromCache === undefined);

    const expectedWindowIds = range(131, 180).map((message) => message.id);
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(expectedWindowIds);
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return stored?.coveredSeq === 100 && stored.snapshotSeq === 100 && stored.messages.length === 50;
    });

    // Deliver the first live confirmed message after rollback (seq 101): UI and IDB must
    // contain only the rolled-back window + the live message, never old m001..m099 / m181..m200.
    const liveMsg = msg(181, { id: "m181_live", text: "First live after rollback" });
    server.messages.get("sess_1")!.push(liveMsg);
    server.historyHighWater = 101;
    server.deliverDuplicate("bot_1", {
      type: "session.message",
      seq: 101,
      botId: "bot_1",
      sessionId: "sess_1",
      message: liveMsg,
      at: 181,
    });

    await waitFor(() => sessionOf(store).messages.some((message) => message.id === "m181_live"));
    await waitFor(async () => {
      const stored = await readCachedHistory("sess_1");
      return (
        stored !== null &&
        stored.coveredSeq === 101 &&
        stored.messages.some((message) => message.id === "m181_live")
      );
    });

    const expectedAfterLive = [...expectedWindowIds, "m181_live"];
    expect(sessionOf(store).messages.map((message) => message.id)).toEqual(expectedAfterLive);
    const stored = await readCachedHistory("sess_1");
    expect(stored).not.toBeNull();
    expect(stored!.coveredSeq).toBe(101);
    expect(stored!.messages.map((message) => message.id)).toEqual(expectedAfterLive);
    const dump = JSON.stringify(fake.allRecords());
    expect(dump).not.toContain("m001");
    expect(dump).not.toContain("m099");
    expect(dump).not.toContain("m200");
  });
});
