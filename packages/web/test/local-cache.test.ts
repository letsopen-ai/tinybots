import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApiMessage } from "@tinybots/protocol";
import { FakeIndexedDB } from "./fake-indexeddb";
import {
  CACHE_DB_NAME,
  CACHE_DRAFTS_KEY,
  cacheBudgets,
  clearCacheScopeHint,
  clearLocalCacheData,
  getCacheEpoch,
  getLocalCacheStatus,
  hydrateCache,
  invalidateBotHistories,
  onCacheControl,
  projectCachedBot,
  projectCachedMessage,
  projectCachedSession,
  purgeLocalCache,
  readCacheScopeHint,
  readCachedHistory,
  resetLocalCacheForTests,
  setCacheBudgetsForTests,
  writeCachedHistory,
  writeCacheScopeHint,
  writeRefreshSnapshot,
  type CachedMessage,
  type CacheControlMessage,
} from "../src/lib/local-cache";

let fake: FakeIndexedDB;
let originalIndexedDB: PropertyDescriptor | undefined;

function installFake(latency = 0): FakeIndexedDB {
  fake = new FakeIndexedDB();
  fake.latencyMs = latency;
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: fake,
  });
  return fake;
}

function message(id: string, text: string, extra: Partial<ApiMessage> = {}): ApiMessage {
  return {
    id,
    sessionId: "sess_1",
    role: "assistant",
    text,
    createdAt: 10,
    ...extra,
  };
}

const bot = {
  id: "bot_1",
  name: "Sunny",
  role: "Assistant",
  personality: "Warm",
  glyph: "sun",
  theme: "apricot",
};

const session = {
  id: "sess_1",
  botId: "bot_1",
  title: "Hello",
  lastOpenedAt: 5,
  createdAt: 1,
  updatedAt: 2,
};

beforeEach(() => {
  originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  localStorage.clear();
  clearCacheScopeHint();
  resetLocalCacheForTests();
  installFake();
});

afterEach(async () => {
  setCacheBudgetsForTests(null);
  resetLocalCacheForTests();
  localStorage.clear();
  clearCacheScopeHint();
  if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
  else delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

describe("local cache whitelist projections", () => {
  it("keeps only allowed message fields and drops form values, fallback raw text and local delivery state", () => {
    const projected = projectCachedMessage(
      message("m1", "Confirmed reply", {
        blocks: [{ kind: "text", text: "Confirmed reply" }] as never,
        rich: { root: "card" },
        via: "form",
        formRef: { messageId: "m0", elementId: "form1", values: { secretInput: "do-not-store" } } as never,
        richFallback: { raw: "raw model fallback that must not be cached" } as never,
        delivery: "sending",
        deliveryError: "local only",
        replyClick: { messageId: "m0", elementId: "btn" },
        images: [
          {
            id: "img1",
            mimeType: "image/png",
            width: 10,
            height: 20,
            caption: "Chart",
            source: "computer",
            sourceLabel: "Mac",
            createdAt: 11,
            bytes: "binary-blob-must-not-copy",
            url: "blob:http://localhost/x",
          } as never,
        ],
        attachments: [
          {
            id: "att1",
            name: "notes.txt",
            mimeType: "text/plain",
            size: 12,
            kind: "file",
            createdAt: 12,
            data: "secret bytes",
          } as never,
        ],
        usage: { inputTokens: 1, outputTokens: 2 } as never,
        toolUse: { used: 1 },
        outcome: { status: "done", text: "ok" },
      } as never),
    );
    expect(projected).toMatchObject({
      id: "m1",
      role: "assistant",
      text: "Confirmed reply",
      via: "form",
      createdAt: 10,
    });
    expect(projected.blocks).toBeTruthy();
    expect(projected.rich).toEqual({ root: "card" });
    expect(projected.images?.[0]).toMatchObject({ id: "img1", width: 10, height: 20, sourceLabel: "Mac" });
    expect(projected.attachments?.[0]).toMatchObject({ id: "att1", size: 12, name: "notes.txt" });
    const serialized = JSON.stringify(projected);
    for (const forbidden of [
      "do-not-store",
      "secretInput",
      "formRef",
      "richFallback",
      "raw model fallback",
      "binary-blob-must-not-copy",
      "blob:http",
      "secret bytes",
      "delivery",
      "replyClick",
      "deliveryError",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("projects bots and chat sessions only; work sessions return null", () => {
    const fullBot = {
      id: "b",
      name: "N",
      role: "R",
      personality: "P",
      glyph: "cube",
      theme: "mint",
      soul: "private soul text",
      soulLocks: ["x"],
      modelConnectionId: "secret-connection",
      autoMemory: true,
      computerMode: "machine",
      pin: "mac",
      outlawMode: true,
      lastUsed: { x: 1 },
    };
    expect(projectCachedBot(fullBot)).toEqual({ id: "b", name: "N", role: "R", personality: "P", glyph: "cube", theme: "mint" });
    expect(
      projectCachedSession({ ...session, kind: "work", archivedAt: null }),
    ).toBeNull();
    expect(
      projectCachedSession({ ...session, kind: "chat", archivedAt: 99 }),
    ).toMatchObject({ id: "sess_1", kind: "chat", archivedAt: 99 });
  });
});

describe("local cache storage", () => {
  it("round-trips one refresh snapshot and hydrates only the active history with the matching scope", async () => {
    const written = await writeRefreshSnapshot({
      scopeKey: "dev_scope_a",
      activeBotId: "bot_1",
      openSessionByBot: { bot_1: "sess_1", ghost: "gone" },
      bots: [bot],
      sessions: [
        session,
        { ...session, id: "sess_work", kind: "work" as never, title: "Work thread" },
        { ...session, id: "sess_archived", archivedAt: 50, title: "Old" },
      ],
      activeHistory: {
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Hello",
        lastOpenedAt: 5,
        coveredSeq: 42,
        snapshotSeq: 42,
        messages: [
          projectCachedMessage(message("m1", "First", { role: "user", createdAt: 1 })),
          projectCachedMessage(message("m2", "Reply", { createdAt: 2 })),
        ],
      },
    });
    expect(written).toBe(true);
    const preview = await hydrateCache("dev_scope_a");
    expect(preview).toMatchObject({
      scopeKey: "dev_scope_a",
      activeBotId: "bot_1",
      bots: [bot],
    });
    expect(preview?.openSessionByBot).toEqual({ bot_1: "sess_1" });
    expect(preview?.sessions.map((item) => item.id).sort()).toEqual(["sess_1", "sess_archived"]);
    expect(preview?.sessions.some((item) => item.kind === ("work" as never))).toBe(false);
    expect(preview?.activeHistory?.coveredSeq).toBe(42);
    expect(preview?.activeHistory?.messages.map((item) => item.id)).toEqual(["m1", "m2"]);
    // A different scope never hydrates.
    expect(await hydrateCache("dev_scope_b")).toBeNull();
    // Raw stores live under the dedicated database only and carry no secrets.
    expect([...fake.databases.keys()]).toEqual([CACHE_DB_NAME]);
    const dump = JSON.stringify(fake.allRecords());
    expect(dump).not.toMatch(/token|secret|formRef|richFallback|sending|failed|streamText/i);
  });

  it("rejects older coveredSeq writes and accepts newer ones", async () => {
    await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_1",
      title: "New",
      lastOpenedAt: 5,
      coveredSeq: 10,
      snapshotSeq: 10,
      messages: [projectCachedMessage(message("m10", "ten"))],
    });
    await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_1",
      title: "Old",
      lastOpenedAt: 5,
      coveredSeq: 4,
      snapshotSeq: 4,
      messages: [projectCachedMessage(message("m4", "four"))],
    });
    let stored = await readCachedHistory("sess_1");
    expect(stored?.coveredSeq).toBe(10);
    expect(stored?.title).toBe("New");
    expect(stored?.messages.map((m) => m.id)).toEqual(["m10"]);
    await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_1",
      title: "Newer",
      lastOpenedAt: 6,
      coveredSeq: 12,
      messages: [projectCachedMessage(message("m10", "ten")), projectCachedMessage(message("m12", "twelve"))],
    });
    stored = await readCachedHistory("sess_1");
    expect(stored?.coveredSeq).toBe(12);
    expect(stored?.snapshotSeq).toBe(10);
    expect(stored?.messages.map((m) => m.id)).toEqual(["m10", "m12"]);
  });

  it("trims a session over budget to the newest messages, skips oversized singles and marks truncated", async () => {
    setCacheBudgetsForTests({ globalBytes: 100_000, sessionBytes: 2200 });
    const messages: CachedMessage[] = [];
    for (let index = 0; index < 6; index += 1) {
      messages.push(projectCachedMessage(message(`m${index}`, `${index}:${"x".repeat(900)}`)));
    }
    await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_1",
      title: "Trim",
      lastOpenedAt: 5,
      coveredSeq: 6,
      messages,
    });
    let stored = await readCachedHistory("sess_1");
    expect(stored?.truncated).toBe(true);
    expect(stored?.messages.length).toBeLessThan(6);
    expect(stored?.messages.at(-1)?.id).toBe("m5");
    expect(stored?.messages[0]?.id).not.toBe("m0");

    // Newest single message is larger than the whole budget: it is skipped and
    // older small ones are kept, still marked truncated.
    await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_big",
      title: "Big",
      lastOpenedAt: 6,
      coveredSeq: 2,
      messages: [projectCachedMessage(message("small", "kept")), projectCachedMessage(message("huge", "y".repeat(5000)))],
    });
    stored = await readCachedHistory("sess_big");
    expect(stored?.truncated).toBe(true);
    expect(stored?.messages.map((m) => m.id)).toEqual(["small"]);
  });

  it("evicts least-recently-used histories first and keeps the record being written", async () => {
    setCacheBudgetsForTests({ globalBytes: 3200, sessionBytes: 2000 });
    for (const [index, id] of ["sess_a", "sess_b", "sess_c"].entries()) {
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: id,
        title: `Chat ${id}`,
        lastOpenedAt: index + 1,
        coveredSeq: 1,
        cachedAt: 100 + index,
        messages: [projectCachedMessage(message(`m_${id}`, "z".repeat(900)))],
      });
    }
    expect(await readCachedHistory("sess_a")).toBeNull();
    expect(await readCachedHistory("sess_b")).not.toBeNull();
    expect(await readCachedHistory("sess_c")).not.toBeNull();
    const status = await getLocalCacheStatus();
    expect(status.histories).toBe(2);
    expect(status.messages).toBe(2);
    expect(status.approxBytes).toBeGreaterThan(0);
    expect(status.approxBytes).toBeLessThanOrEqual(3200);
  });

  it("reset invalidates the bot generation before deleting old histories; stale writes cannot resurrect them", async () => {
    installFake(5);
    const oldWrite = writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_1",
      title: "Old generation",
      lastOpenedAt: 5,
      coveredSeq: 50,
      messages: [projectCachedMessage(message("old", "old"))],
    });
    const invalidation = invalidateBotHistories("bot_1");
    expect(await oldWrite).toBe("stale");
    await invalidation;
    expect(await readCachedHistory("sess_1")).toBeNull();
    // The new generation may start at a lower seq without being rejected.
    await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_1",
      title: "New generation",
      lastOpenedAt: 6,
      coveredSeq: 1,
      snapshotSeq: 1,
      messages: [projectCachedMessage(message("new", "new"))],
    });
    const stored = await readCachedHistory("sess_1");
    expect(stored?.coveredSeq).toBe(1);
    expect(stored?.messages.map((m) => m.id)).toEqual(["new"]);
  });

  it("purge broadcasts, bumps epoch, clears the cookie and every store, and blocks in-flight writes", async () => {
    writeCacheScopeHint("dev_scope_a");
    expect(readCacheScopeHint()).toBe("dev_scope_a");
    await writeRefreshSnapshot({
      scopeKey: "dev_scope_a",
      activeBotId: "bot_1",
      openSessionByBot: { bot_1: "sess_1" },
      bots: [bot],
      sessions: [session],
      activeHistory: {
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Hello",
        lastOpenedAt: 5,
        coveredSeq: 2,
        messages: [projectCachedMessage(message("m1", "one"))],
      },
    });
    expect(fake.allRecords().length).toBeGreaterThan(0);
    const seen: CacheControlMessage[] = [];
    const off = onCacheControl((control) => seen.push(control));
    const epochBefore = getCacheEpoch();
    const inFlight = writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_other",
      title: "Race",
      lastOpenedAt: 7,
      coveredSeq: 9,
      messages: [projectCachedMessage(message("race", "race"))],
    });
    const purge = purgeLocalCache("user_clear");
    expect(await inFlight).toBe("stale");
    await purge;
    expect(getCacheEpoch()).toBe(epochBefore + 1);
    expect(readCacheScopeHint()).toBeNull();
    expect(seen.map((item) => item.type)).toContain("suspended");
    expect(seen.map((item) => item.type)).toContain("cleared");
    expect(fake.allRecords()).toEqual([]);
    expect(await hydrateCache("dev_scope_a")).toBeNull();
    off();
  });

  it("clears unsent drafts only when the independent option is checked", async () => {
    const { CACHE_DRAFTS_KEY: draftsKey, clearLocalCacheData: clear } = { CACHE_DRAFTS_KEY, clearLocalCacheData };
    localStorage.setItem(draftsKey, JSON.stringify({ s1: "draft" }));
    localStorage.setItem("tinybots.lastBotAvatar", "sun");
    await clear({ includeDrafts: false });
    expect(localStorage.getItem(draftsKey)).toBeTruthy();
    expect(localStorage.getItem("tinybots.lastBotAvatar")).toBe("sun");
    resetLocalCacheForTests();
    installFake();
    localStorage.setItem(draftsKey, JSON.stringify({ s1: "draft" }));
    await clear({ includeDrafts: true });
    expect(localStorage.getItem(draftsKey)).toBeNull();
    expect(localStorage.getItem("tinybots.lastBotAvatar")).toBe("sun");
  });

  it("degrades to a miss when IndexedDB is blocked or unavailable", async () => {
    Object.defineProperty(globalThis, "indexedDB", {
      configurable: true,
      writable: true,
      value: {
        open() {
          const request: { onblocked?: (event: unknown) => void } = {};
          setTimeout(() => request.onblocked?.({}), 0);
          return request;
        },
      },
    });
    resetLocalCacheForTests();
    expect(await hydrateCache("scope")).toBeNull();
    expect(await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_1",
      title: "x",
      lastOpenedAt: 1,
      coveredSeq: 1,
      messages: [],
    })).toBe("skipped");
    const status = await getLocalCacheStatus();
    expect(status.available).toBe(false);
    expect(cacheBudgets().globalBytes).toBeGreaterThan(0);
  });
});
