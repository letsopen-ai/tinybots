import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApiMessage } from "@tinybots/protocol";
import { encodeHistoryCursor } from "@tinybots/protocol";
import { FakeIndexedDB } from "./fake-indexeddb";
import {
  CACHE_DB_NAME,
  CACHE_HISTORY_SCHEMA_VERSION,
  clearCacheScopeHint,
  hydrateCache,
  projectCachedMessage,
  readCachedHistory,
  resetLocalCacheForTests,
  writeCachedHistory,
  writeCacheScopeHint,
  writeRefreshSnapshot,
  type CachedMessage,
} from "../src/lib/local-cache";

let fake: FakeIndexedDB;
let originalIndexedDB: PropertyDescriptor | undefined;

const BOT = {
  id: "bot_1",
  name: "Sunny",
  role: "Assistant",
  personality: "Warm",
  glyph: "sun",
  theme: "apricot",
};
const SESSION = {
  id: "sess_1",
  botId: "bot_1",
  title: "Long chat",
  lastOpenedAt: 5,
  createdAt: 1,
  updatedAt: 2,
};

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
  resetLocalCacheForTests();
  localStorage.clear();
  clearCacheScopeHint();
  if (originalIndexedDB) Object.defineProperty(globalThis, "indexedDB", originalIndexedDB);
  else delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

function apiMessage(index: number, text = `text ${index}`): ApiMessage {
  return {
    id: `m${String(index).padStart(3, "0")}`,
    sessionId: "sess_1",
    role: index % 2 === 0 ? "assistant" : "user",
    text,
    createdAt: index,
  };
}

function cachedRange(from: number, to: number): CachedMessage[] {
  const out: CachedMessage[] = [];
  for (let index = from; index <= to; index += 1) out.push(projectCachedMessage(apiMessage(index)));
  return out;
}

function cursor(index: number): string {
  return encodeHistoryCursor(index, `m${String(index).padStart(3, "0")}`);
}

/** Seed the full v2 cache record: merged snapshot mode, 200 messages. */
async function seedFullHistory(count = 200, coveredSeq = 300): Promise<void> {
  const result = await writeCachedHistory({
    botId: "bot_1",
    sessionId: "sess_1",
    title: "Long chat",
    lastOpenedAt: 5,
    coveredSeq,
    snapshotSeq: coveredSeq,
    messages: cachedRange(1, count),
  });
  expect(result).toBe("written");
}

async function writeLatestWindow(options: {
  messages: CachedMessage[];
  oldestCursor: string | null;
  newestCursor: string | null;
  hasOlder: boolean;
  coveredSeq: number;
  snapshotSeq?: number;
  coverage?: "latest" | "older";
  authoritativeSnapshot?: boolean;
}): Promise<"written" | "skipped" | "stale" | "error"> {
  return await writeCachedHistory({
    botId: "bot_1",
    sessionId: "sess_1",
    title: "Long chat",
    lastOpenedAt: 5,
    coveredSeq: options.coveredSeq,
    snapshotSeq: options.snapshotSeq ?? options.coveredSeq,
    ...(options.authoritativeSnapshot !== undefined
      ? { authoritativeSnapshot: options.authoritativeSnapshot }
      : {}),
    window: {
      oldestCursor: options.oldestCursor,
      newestCursor: options.newestCursor,
      hasOlder: options.hasOlder,
      ...(options.coverage ? { coverage: options.coverage } : {}),
    },
    messages: options.messages,
  });
}

describe("P1-3 local cache: windowed history merge", () => {
  it("replaces only the covered interval: 200 cached, cloud latest 50 consistent → old 150 kept and marked unverified", async () => {
    await seedFullHistory(200, 300);
    const latest = cachedRange(151, 200).map((message) =>
      message.id === "m160" ? { ...message, text: "edited in cloud" } : message,
    );
    expect(
      await writeLatestWindow({
        messages: latest,
        oldestCursor: cursor(151),
        newestCursor: cursor(200),
        hasOlder: true,
        coveredSeq: 310,
      }),
    ).toBe("written");

    const stored = await readCachedHistory("sess_1");
    expect(stored).not.toBeNull();
    expect(stored!.schemaVersion).toBe(CACHE_HISTORY_SCHEMA_VERSION);
    expect(stored!.messages).toHaveLength(200);
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(1, 200).map((message) => message.id),
    );
    // Retained old 150: kept, flagged, never passed off as verified.
    const old = stored!.messages.slice(0, 150);
    expect(old.every((message) => message.unverified === true)).toBe(true);
    expect(old[0]!.text).toBe("text 1");
    // Latest 50: replaced by the server copies, flags cleared.
    const tail = stored!.messages.slice(150);
    expect(tail.every((message) => message.unverified === undefined)).toBe(true);
    expect(tail.find((message) => message.id === "m160")!.text).toBe("edited in cloud");
    // Coverage is recorded as an explicit verified window, not as "everything".
    expect(stored!.windows).toEqual([
      { oldestCursor: cursor(151), newestCursor: cursor(200), snapshotSeq: 310 },
    ]);
    expect(stored!.snapshotSeq).toBe(310);
    expect(stored!.coveredSeq).toBe(310);
  });

  it("removes a message deleted inside the covered window, and hasOlder:false drops older copies the server no longer has", async () => {
    await seedFullHistory(200, 300);
    const withDeletion = cachedRange(151, 200).filter((message) => message.id !== "m175");
    expect(
      await writeLatestWindow({
        messages: withDeletion,
        oldestCursor: cursor(151),
        newestCursor: cursor(200),
        hasOlder: true,
        coveredSeq: 310,
      }),
    ).toBe("written");
    let stored = await readCachedHistory("sess_1");
    expect(stored!.messages.map((message) => message.id)).not.toContain("m175");
    expect(stored!.messages).toHaveLength(199);
    expect(stored!.messages.filter((message) => message.id !== "m175")).toHaveLength(199);
    // The deletion is scoped: messages outside the window are untouched.
    expect(stored!.messages.find((message) => message.id === "m001")!.unverified).toBe(true);
    expect(stored!.messages.find((message) => message.id === "m199")!.unverified).toBeUndefined();

    // Now the server reports that nothing older than m151 exists at all
    // (the older 150 were deleted there): hasOlder=false proves the cached
    // copies are gone, so they are dropped instead of kept as unverified.
    expect(
      await writeLatestWindow({
        messages: cachedRange(151, 200),
        oldestCursor: cursor(151),
        newestCursor: cursor(200),
        hasOlder: false,
        coveredSeq: 320,
      }),
    ).toBe("written");
    stored = await readCachedHistory("sess_1");
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(151, 200).map((message) => message.id),
    );
    expect(stored!.messages.some((message) => message.unverified === true)).toBe(false);
    // Overlapping older window metadata was superseded by the new window.
    expect(stored!.windows).toEqual([
      { oldestCursor: cursor(151), newestCursor: cursor(200), snapshotSeq: 320 },
    ]);
  });

  it("merges an older before page: verified windows grow, retained older pages stay unverified, per-message flags survive reload", async () => {
    await seedFullHistory(200, 300);
    await writeLatestWindow({
      messages: cachedRange(151, 200),
      oldestCursor: cursor(151),
      newestCursor: cursor(200),
      hasOlder: true,
      coveredSeq: 310,
    });
    // Page 2 (before the oldest cursor): messages 101..150, one edited in place.
    const page2 = cachedRange(101, 150).map((message) =>
      message.id === "m120" ? { ...message, outcome: { status: "failed" as const, text: "stopped" } } : message,
    );
    expect(
      await writeLatestWindow({
        messages: page2,
        oldestCursor: cursor(101),
        newestCursor: cursor(150),
        hasOlder: true,
        coveredSeq: 320,
        coverage: "older",
      }),
    ).toBe("written");
    let stored = await readCachedHistory("sess_1");
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(1, 200).map((message) => message.id),
    );
    const unverified = stored!.messages.filter((message) => message.unverified === true).map((m) => m.id);
    expect(unverified).toEqual(cachedRange(1, 100).map((message) => message.id));
    expect(stored!.messages.find((message) => message.id === "m120")!.outcome).toEqual({
      status: "failed",
      text: "stopped",
    });
    expect(stored!.windows.map((window) => [window.oldestCursor, window.newestCursor, window.snapshotSeq])).toEqual([
      [cursor(101), cursor(150), 320],
      [cursor(151), cursor(200), 310],
    ]);
    expect(stored!.snapshotSeq).toBe(310);

    // Simulate a reload: the record is read straight back from IndexedDB and
    // still reports which pages are verified and which are not.
    resetLocalCacheForTests();
    stored = await readCachedHistory("sess_1");
    expect(stored!.messages.filter((message) => message.unverified === true)).toHaveLength(100);
    expect(stored!.windows).toHaveLength(2);

    // Page 3 (the oldest page): everything is verified now, hasOlder=false.
    expect(
      await writeLatestWindow({
        messages: cachedRange(1, 100),
        oldestCursor: cursor(1),
        newestCursor: cursor(100),
        hasOlder: false,
        coveredSeq: 330,
        coverage: "older",
      }),
    ).toBe("written");
    stored = await readCachedHistory("sess_1");
    expect(stored!.messages.some((message) => message.unverified === true)).toBe(false);
    expect(stored!.messages).toHaveLength(200);
    expect(stored!.windows.map((window) => window.oldestCursor)).toEqual([
      cursor(1),
      cursor(101),
      cursor(151),
    ]);
  });

  it("rejects stale window writes and lets a full canonical write replace messages while keeping window metadata", async () => {
    await seedFullHistory(200, 300);
    await writeLatestWindow({
      messages: cachedRange(151, 200),
      oldestCursor: cursor(151),
      newestCursor: cursor(200),
      hasOlder: true,
      coveredSeq: 310,
    });
    // A late response from an older high watermark must not roll the record back.
    expect(
      await writeLatestWindow({
        messages: cachedRange(151, 199),
        oldestCursor: cursor(151),
        newestCursor: cursor(199),
        hasOlder: true,
        coveredSeq: 305,
      }),
    ).toBe("stale");
    const afterStale = await readCachedHistory("sess_1");
    expect(afterStale!.coveredSeq).toBe(310);
    expect(afterStale!.messages).toHaveLength(200);

    // Live-confirmed canonical state write (no window): replaces the message
    // list (including flags the live session carries) and keeps the windows.
    const liveState: CachedMessage[] = [
      { ...projectCachedMessage(apiMessage(140)), unverified: true as const },
      projectCachedMessage(apiMessage(199)),
      projectCachedMessage(apiMessage(201, "arrived live")),
    ];
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Long chat",
        lastOpenedAt: 5,
        coveredSeq: 312,
        messages: liveState,
      }),
    ).toBe("written");
    const afterFull = await readCachedHistory("sess_1");
    expect(afterFull!.messages.map((message) => message.id)).toEqual(["m140", "m199", "m201"]);
    expect(afterFull!.messages[0]!.unverified).toBe(true);
    expect(afterFull!.messages[1]!.unverified).toBeUndefined();
    expect(afterFull!.windows).toHaveLength(1);
    expect(afterFull!.snapshotSeq).toBe(310);
    expect(afterFull!.coveredSeq).toBe(312);
  });

  it("never reads or merges a legacy v1 history record as a paged window: it is ignored on hydration and replaced on write", async () => {
    writeCacheScopeHint("dev_scope");
    await writeRefreshSnapshot({
      scopeKey: "dev_scope",
      activeBotId: "bot_1",
      openSessionByBot: { bot_1: "sess_1" },
      bots: [BOT],
      sessions: [SESSION],
    });
    // Inject a record in the P0 shape (schemaVersion 1, no windows, full 200).
    const db = fake.databases.get(CACHE_DB_NAME)!;
    const store = db.stores.get("histories")!;
    const v1 = {
      sessionId: "sess_1",
      botId: "bot_1",
      schemaVersion: 1,
      title: "Long chat",
      lastOpenedAt: 5,
      snapshotSeq: 300,
      coveredSeq: 300,
      cachedAt: Date.now(),
      truncated: false,
      approxBytes: 123,
      messages: cachedRange(1, 200),
    };
    store.data.set("sess_1", v1);

    // Hydration ignores the legacy record entirely (no preview messages).
    const preview = await hydrateCache("dev_scope");
    expect(preview).not.toBeNull();
    expect(preview!.activeHistory).toBeNull();
    expect(await readCachedHistory("sess_1")).toBeNull();

    // The first windowed write replaces it outright: it is NOT merged with the
    // v1 snapshot's 200 messages, so old rows cannot masquerade as verified or
    // even unverified pages of a v2 record.
    expect(
      await writeLatestWindow({
        messages: cachedRange(151, 200),
        oldestCursor: cursor(151),
        newestCursor: cursor(200),
        hasOlder: true,
        coveredSeq: 10,
      }),
    ).toBe("written");
    const stored = await readCachedHistory("sess_1");
    expect(stored!.schemaVersion).toBe(CACHE_HISTORY_SCHEMA_VERSION);
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(151, 200).map((message) => message.id),
    );
    expect(stored!.messages.some((message) => message.unverified === true)).toBe(false);
    expect(stored!.coveredSeq).toBe(10);

    // A refresh snapshot also sweeps legacy records it finds lying around.
    store.data.set("sess_stale", { ...v1, sessionId: "sess_stale" });
    await writeRefreshSnapshot({
      scopeKey: "dev_scope",
      activeBotId: "bot_1",
      openSessionByBot: { bot_1: "sess_1" },
      bots: [BOT],
      sessions: [SESSION],
    });
    expect(store.data.has("sess_stale")).toBe(false);
    // The valid v2 record survives the sweep.
    expect(store.data.has("sess_1")).toBe(true);
  });

  it("older (`before`) window preserves existing coveredSeq/snapshotSeq, skips creating a record without a latest anchor, and lets a later latest page replace only its window", async () => {
    // 1) Without an existing record, an older (`before`) page must NOT create a
    // tail-less cache record claiming coveredSeq at the older read's high water.
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_no_anchor",
        title: "Unanchored",
        lastOpenedAt: 5,
        coveredSeq: 0,
        snapshotSeq: 200,
        window: {
          oldestCursor: cursor(101),
          newestCursor: cursor(150),
          hasOlder: true,
          coverage: "older",
        },
        messages: cachedRange(101, 150),
      }),
    ).toBe("skipped");
    expect(await readCachedHistory("sess_no_anchor")).toBeNull();

    // 2) Seed 200 cached messages, then reconcile latest page (151..200) at H=150.
    await seedFullHistory(200, 100);
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Long chat",
        lastOpenedAt: 5,
        coveredSeq: 150,
        snapshotSeq: 150,
        window: {
          oldestCursor: cursor(151),
          newestCursor: cursor(200),
          hasOlder: true,
          coverage: "latest",
        },
        messages: cachedRange(151, 200),
      }),
    ).toBe("written");

    // 3) Older (`before`) page 101..150 read when server high-water is 200:
    // merges and verifies 101..150, retains 1..100 as unverified, records the
    // verified older window, and MUST NOT raise coveredSeq or snapshotSeq to 200.
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Long chat",
        lastOpenedAt: 5,
        coveredSeq: 150,
        snapshotSeq: 200,
        window: {
          oldestCursor: cursor(101),
          newestCursor: cursor(150),
          hasOlder: true,
          coverage: "older",
        },
        messages: cachedRange(101, 150),
      }),
    ).toBe("written");

    let stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(150);
    expect(stored!.snapshotSeq).toBe(150);
    expect(stored!.messages).toHaveLength(200);
    expect(stored!.messages.slice(0, 100).every((message) => message.unverified === true)).toBe(true);
    expect(stored!.messages.slice(100).every((message) => message.unverified === undefined)).toBe(true);
    expect(stored!.windows).toEqual([
      { oldestCursor: cursor(101), newestCursor: cursor(150), snapshotSeq: 200 },
      { oldestCursor: cursor(151), newestCursor: cursor(200), snapshotSeq: 150 },
    ]);

    // 4) Even if a live event already raised coveredSeq to 181, a late older
    // page still merges its interval and preserves coveredSeq=181 (not rejected
    // as stale and not bumped to 200).
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Long chat",
        lastOpenedAt: 5,
        coveredSeq: 181,
        messages: [...stored!.messages, projectCachedMessage(apiMessage(201, "live 181"))],
      }),
    ).toBe("written");
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Long chat",
        lastOpenedAt: 5,
        coveredSeq: 150,
        snapshotSeq: 200,
        window: {
          oldestCursor: cursor(51),
          newestCursor: cursor(100),
          hasOlder: true,
          coverage: "older",
        },
        messages: cachedRange(51, 100),
      }),
    ).toBe("written");
    stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(181);
    expect(stored!.snapshotSeq).toBe(150);
    expect(stored!.messages).toHaveLength(201);
    expect(stored!.messages.slice(0, 50).every((message) => message.unverified === true)).toBe(true);
    expect(stored!.messages.slice(50).every((message) => message.unverified === undefined)).toBe(true);

    // 5) Subsequent latest page at H=250 (152..201) replaces ONLY its window;
    // older cached messages 1..151 are retained and marked unverified.
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Long chat",
        lastOpenedAt: 5,
        coveredSeq: 250,
        snapshotSeq: 250,
        window: {
          oldestCursor: cursor(152),
          newestCursor: cursor(201),
          hasOlder: true,
          coverage: "latest",
        },
        messages: cachedRange(152, 201),
      }),
    ).toBe("written");
    stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(250);
    expect(stored!.snapshotSeq).toBe(250);
    expect(stored!.messages).toHaveLength(201);
    expect(stored!.messages.slice(0, 151).every((message) => message.unverified === true)).toBe(true);
    expect(stored!.messages.slice(151).every((message) => message.unverified === undefined)).toBe(true);
  });

  it("N367-1: latest window drops rolled-back cached messages newer than the window (and empty latest rollback clears all)", async () => {
    await seedFullHistory(10, 100);
    expect(
      await writeLatestWindow({
        messages: cachedRange(1, 10),
        oldestCursor: cursor(1),
        newestCursor: cursor(10),
        hasOlder: false,
        coveredSeq: 100,
        coverage: "latest",
      }),
    ).toBe("written");

    // Authoritative latest page no longer has m009..m010 (rolled back / deleted at tail):
    // cached messages newer than newestCursor (m008) must be dropped, while older
    // messages (when hasOlder: true) stay unverified.
    expect(
      await writeLatestWindow({
        messages: cachedRange(5, 8),
        oldestCursor: cursor(5),
        newestCursor: cursor(8),
        hasOlder: true,
        coveredSeq: 110,
        coverage: "latest",
      }),
    ).toBe("written");
    let stored = await readCachedHistory("sess_1");
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(1, 8).map((message) => message.id),
    );
    expect(stored!.messages.slice(0, 4).every((message) => message.unverified === true)).toBe(true);
    expect(stored!.messages.slice(4).every((message) => message.unverified === undefined)).toBe(true);
    expect(stored!.windows).toEqual([
      { oldestCursor: cursor(5), newestCursor: cursor(8), snapshotSeq: 110 },
    ]);

    // Authoritative latest page rolled back to empty (`hasOlder: false`, no messages):
    // drops all cached messages and clears verified windows.
    expect(
      await writeLatestWindow({
        messages: [],
        oldestCursor: null,
        newestCursor: null,
        hasOlder: false,
        coveredSeq: 120,
        coverage: "latest",
      }),
    ).toBe("written");
    stored = await readCachedHistory("sess_1");
    expect(stored!.messages).toEqual([]);
    expect(stored!.windows).toEqual([]);
  });

  it("issue #375: authoritativeSnapshot with lower watermark rebases the record outright, while non-authoritative and older pages do not", async () => {
    // Seed sess_1 at coveredSeq/snapshotSeq 100 with m001..m010 (m001..m004 unverified,
    // verified window [m005..m010]), plus an unrelated session sess_other.
    await seedFullHistory(10, 90);
    expect(
      await writeLatestWindow({
        messages: cachedRange(5, 10),
        oldestCursor: cursor(5),
        newestCursor: cursor(10),
        hasOlder: true,
        coveredSeq: 100,
        coverage: "latest",
      }),
    ).toBe("written");
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_other",
        title: "Other chat",
        lastOpenedAt: 4,
        coveredSeq: 100,
        snapshotSeq: 100,
        messages: cachedRange(1, 3),
      }),
    ).toBe("written");

    // 1) Lower write WITHOUT authoritativeSnapshot is still rejected as stale
    // and leaves the stored record completely unchanged.
    expect(
      await writeLatestWindow({
        messages: cachedRange(3, 8),
        oldestCursor: cursor(3),
        newestCursor: cursor(8),
        hasOlder: true,
        coveredSeq: 10,
        coverage: "latest",
      }),
    ).toBe("stale");
    let stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(100);
    expect(stored!.snapshotSeq).toBe(100);
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(1, 10).map((message) => message.id),
    );
    expect(stored!.windows).toEqual([
      { oldestCursor: cursor(5), newestCursor: cursor(10), snapshotSeq: 100 },
    ]);

    // 2) An older (`before`) page with lower watermark NEVER rebases, even if
    // authoritativeSnapshot is accidentally set: coveredSeq/snapshotSeq stay 100.
    expect(
      await writeLatestWindow({
        messages: cachedRange(1, 4),
        oldestCursor: cursor(1),
        newestCursor: cursor(4),
        hasOlder: false,
        coveredSeq: 10,
        coverage: "older",
        authoritativeSnapshot: true,
      }),
    ).toBe("written");
    stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(100);
    expect(stored!.snapshotSeq).toBe(100);
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(1, 10).map((message) => message.id),
    );
    expect(stored!.windows).toHaveLength(2);

    // 3) Authoritative latest window with lower watermark (seq 10 < 100) starts
    // a new generation: drops m009/m010, drops old-generation older messages
    // m001/m002 (no unverified survivors), replaces windows with only the new
    // window, and lowers both snapshotSeq and coveredSeq to 10.
    expect(
      await writeLatestWindow({
        messages: cachedRange(3, 8),
        oldestCursor: cursor(3),
        newestCursor: cursor(8),
        hasOlder: true,
        coveredSeq: 10,
        coverage: "latest",
        authoritativeSnapshot: true,
      }),
    ).toBe("written");
    stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(10);
    expect(stored!.snapshotSeq).toBe(10);
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(3, 8).map((message) => message.id),
    );
    expect(stored!.messages.some((message) => message.unverified === true)).toBe(false);
    expect(stored!.windows).toEqual([
      { oldestCursor: cursor(3), newestCursor: cursor(8), snapshotSeq: 10 },
    ]);
    // Other sessions' records are untouched (record-level generation reset).
    expect((await readCachedHistory("sess_other"))?.coveredSeq).toBe(100);

    // 4) writeRefreshSnapshot with authoritativeSnapshot: true also rebases
    // full (non-windowed) snapshots to a lower generation and drops old windows.
    writeCacheScopeHint("dev_scope");
    expect(
      await writeRefreshSnapshot({
        scopeKey: "dev_scope",
        activeBotId: "bot_1",
        openSessionByBot: { bot_1: "sess_1" },
        bots: [BOT],
        sessions: [
          SESSION,
          { ...SESSION, id: "sess_other", title: "Other chat", lastOpenedAt: 4 },
        ],
        activeHistory: {
          botId: "bot_1",
          sessionId: "sess_1",
          title: "Long chat",
          lastOpenedAt: 5,
          coveredSeq: 4,
          snapshotSeq: 4,
          authoritativeSnapshot: true,
          messages: cachedRange(1, 5),
        },
      }),
    ).toBe(true);
    stored = await readCachedHistory("sess_1");
    expect(stored!.coveredSeq).toBe(4);
    expect(stored!.snapshotSeq).toBe(4);
    expect(stored!.messages.map((message) => message.id)).toEqual(
      cachedRange(1, 5).map((message) => message.id),
    );
    expect(stored!.windows).toEqual([]);
    expect((await readCachedHistory("sess_other"))?.coveredSeq).toBe(100);
  });
});
