import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeHistoryCursor, encodeHistoryCursor, type ApiMessage } from "@tinybots/protocol";
import { createAppStore, type AppStore } from "../src/lib/store";
import type { Session } from "../src/lib/api";
import { FakeIndexedDB } from "./fake-indexeddb";
import { FakeLiveServer } from "./fake-live";
import {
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
  async function seedCacheWith200(): Promise<void> {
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
        coveredSeq: 300,
        snapshotSeq: 300,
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
        stored?.schemaVersion === 2 &&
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
});
