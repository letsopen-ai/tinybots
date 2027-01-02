import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApiMessage } from "@tinybots/protocol";
import { FakeIndexedDB } from "./fake-indexeddb";
import { readDraftsSnapshot } from "../src/lib/draft-storage";
import {
  CACHE_DB_NAME,
  CACHE_DRAFTS_KEY,
  CACHE_HISTORY_SCHEMA_VERSION,
  cacheBudgets,
  cacheSuspendedReason,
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
  const validCardSpec = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "Summary" }, children: ["body"] },
      body: { type: "Text", props: { text: "Safe card text" }, children: [] },
    },
  };

  it("keeps only allowed message fields and drops form values, fallback raw text and local delivery state", () => {
    const projected = projectCachedMessage(
      message("m1", "Confirmed reply", {
        blocks: [{ id: "b1", type: "text", markdown: "Confirmed reply" }],
        rich: validCardSpec,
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
    expect(projected.blocks).toEqual([{ id: "b1", type: "text", markdown: "Confirmed reply" }]);
    expect(projected.rich).toEqual(validCardSpec);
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

  it("rebuilds blocks and rich via explicit whitelists and keeps broken.raw and forbidden fields out of IDB", async () => {
    const withBrokenAndForbidden = message("m_privacy", "Safe summary", {
      blocks: [
        { id: "b_text", type: "text", markdown: "Visible markdown", raw: "EXTRA_TEXT_RAW", secret: "TEXT_SECRET" },
        { id: "b_ui", type: "ui", spec: validCardSpec, repaired: true, raw: "EXTRA_UI_RAW" },
        {
          id: "b_bad_ui",
          type: "ui",
          spec: { root: "evil", elements: { evil: { type: "EvilWidget", props: { raw: "UNVETTED_UI_SECRET" } } } },
        },
        {
          id: "b_art",
          type: "artifact",
          artifactId: "art_1",
          title: "Flowchart",
          kind: "mermaid",
          height: 360,
          content: "ARTIFACT_RAW_CONTENT_MUST_NOT_CACHE",
          raw: "ARTIFACT_EXTRA_RAW",
        },
        {
          id: "b_broken_card",
          type: "broken",
          raw: "BROKEN_CARD_UNRENDERED_RAW_64K_SECRET",
          reason: "invalid spec",
        },
        {
          id: "b_broken_art",
          type: "broken",
          raw: "BROKEN_ARTIFACT_UNRENDERED_RAW_SECRET",
          reason: "too large",
          source: "artifact",
        },
        {
          id: "b_unknown",
          type: "unrecognized_block",
          raw: "UNKNOWN_BLOCK_RAW_SECRET",
          payload: "UNKNOWN_BLOCK_PAYLOAD",
        },
      ] as never,
      rich: { raw: "UNVETTED_RICH_RAW_SECRET", secret: "UNVETTED_RICH_PAYLOAD" } as never,
      richFallback: { raw: "RICH_FALLBACK_RAW_SECRET", reason: "parse error" } as never,
      formRef: {
        messageId: "m0",
        blockId: "b0",
        elementId: "f1",
        submissionId: "sub1",
        values: { apiKey: "FORM_REF_SECRET_VALUE" },
      } as never,
      memoryReceipts: [{ text: "MEMORY_RECEIPT_SECRET" }],
      soulReceipts: [{ text: "SOUL_RECEIPT_SECRET" }],
      memoryBatches: [{ summary: "MEMORY_BATCH_SECRET" }],
      memoryUses: [{ snippet: "MEMORY_USE_SECRET" }],
      taskReceipts: [{ title: "TASK_RECEIPT_SECRET" }],
      approvals: [{ id: "app_1", secret: "APPROVAL_SECRET" }],
      secretRequests: [{ id: "sec_1", value: "SECRET_REQUEST_VALUE" }],
      approvalProof: { signature: "APPROVAL_PROOF_SECRET" },
      token: "BEARER_TOKEN_SECRET",
    } as never);

    const withValidRich = message("m_valid_rich", "Card reply", {
      rich: validCardSpec,
    });

    await writeRefreshSnapshot({
      scopeKey: "dev_scope_privacy",
      activeBotId: "bot_1",
      openSessionByBot: { bot_1: "sess_1" },
      bots: [bot],
      sessions: [session],
      activeHistory: {
        botId: "bot_1",
        sessionId: "sess_1",
        title: "Privacy check",
        lastOpenedAt: 10,
        coveredSeq: 10,
        snapshotSeq: 10,
        messages: [
          projectCachedMessage(withBrokenAndForbidden),
          projectCachedMessage(withValidRich),
        ],
      },
    });

    const stored = await readCachedHistory("sess_1");
    expect(stored?.messages).toHaveLength(2);
    expect(stored?.messages[0]?.blocks).toEqual([
      { id: "b_text", type: "text", markdown: "Visible markdown" },
      { id: "b_ui", type: "ui", spec: validCardSpec, repaired: true },
      { id: "b_art", type: "artifact", artifactId: "art_1", title: "Flowchart", kind: "mermaid", height: 360 },
      { id: "b_broken_card", type: "broken", reason: "invalid spec" },
      { id: "b_broken_art", type: "broken", reason: "too large", source: "artifact" },
    ]);
    expect(stored?.messages[0]?.rich).toBeUndefined();
    expect(stored?.messages[1]?.rich).toEqual(validCardSpec);

    const idbDump = JSON.stringify(fake.allRecords());
    expect(idbDump).not.toMatch(/"raw"\s*:/);
    for (const forbidden of [
      "EXTRA_TEXT_RAW",
      "TEXT_SECRET",
      "EXTRA_UI_RAW",
      "UNVETTED_UI_SECRET",
      "ARTIFACT_RAW_CONTENT_MUST_NOT_CACHE",
      "ARTIFACT_EXTRA_RAW",
      "BROKEN_CARD_UNRENDERED_RAW_64K_SECRET",
      "BROKEN_ARTIFACT_UNRENDERED_RAW_SECRET",
      "UNKNOWN_BLOCK_RAW_SECRET",
      "UNKNOWN_BLOCK_PAYLOAD",
      "unrecognized_block",
      "UNVETTED_RICH_RAW_SECRET",
      "UNVETTED_RICH_PAYLOAD",
      "RICH_FALLBACK_RAW_SECRET",
      "richFallback",
      "FORM_REF_SECRET_VALUE",
      "formRef",
      "MEMORY_RECEIPT_SECRET",
      "memoryReceipts",
      "SOUL_RECEIPT_SECRET",
      "soulReceipts",
      "MEMORY_BATCH_SECRET",
      "memoryBatches",
      "MEMORY_USE_SECRET",
      "memoryUses",
      "TASK_RECEIPT_SECRET",
      "taskReceipts",
      "APPROVAL_SECRET",
      "approvals",
      "SECRET_REQUEST_VALUE",
      "secretRequests",
      "APPROVAL_PROOF_SECRET",
      "approvalProof",
      "BEARER_TOKEN_SECRET",
    ]) {
      expect(idbDump).not.toContain(forbidden);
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
    expect(readDraftsSnapshot(localStorage)).toEqual({ epoch: 1, drafts: {} });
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

describe("QuotaExceeded fault injection (F363-6)", () => {
  function quotaError(): DOMException {
    return new DOMException("Storage quota exceeded", "QuotaExceededError");
  }

  async function seedFiveHistories(): Promise<void> {
    for (let i = 1; i <= 5; i += 1) {
      const res = await writeCachedHistory({
        botId: "bot_1",
        sessionId: `sess_${i}`,
        title: `Chat ${i}`,
        lastOpenedAt: i,
        coveredSeq: i,
        snapshotSeq: i,
        cachedAt: i * 100,
        messages: [projectCachedMessage(message(`m_${i}`, `history ${i}`))],
      });
      expect(res).toBe("written");
    }
  }

  it("writeCachedHistory evicts oldest ~20% on QuotaExceededError and succeeds on retry without suspending", async () => {
    await seedFiveHistories();
    let injected = 0;
    fake.beforePut = ({ store, key }) => {
      if (store === "histories" && key === "sess_6" && injected === 0) {
        injected += 1;
        throw quotaError();
      }
    };

    const result = await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_6",
      title: "Chat 6",
      lastOpenedAt: 6,
      coveredSeq: 6,
      snapshotSeq: 6,
      cachedAt: 600,
      messages: [projectCachedMessage(message("m_6", "recovered history"))],
    });
    fake.beforePut = undefined;

    expect(injected).toBe(1);
    expect(result).toBe("written");
    expect(cacheSuspendedReason()).toBeNull();
    // Oldest 20% of 5 (= 1) evicted: sess_1 gone, sess_2..5 and sess_6 present.
    expect(await readCachedHistory("sess_1")).toBeNull();
    for (const id of ["sess_2", "sess_3", "sess_4", "sess_5", "sess_6"]) {
      expect(await readCachedHistory(id)).not.toBeNull();
    }
    const status = await getLocalCacheStatus();
    expect(status.suspended).toBe(false);
    expect(status.reason).toBeNull();
    expect(status.lastError).toBeNull();
    expect(status.histories).toBe(5);
  });

  it("writeCachedHistory suspends with reason quota when the retry also fails with QuotaExceededError", async () => {
    await seedFiveHistories();
    const controlEvents: CacheControlMessage[] = [];
    const off = onCacheControl((msg) => controlEvents.push(msg));
    let attempts = 0;
    fake.beforePut = ({ store, key }) => {
      if (store === "histories" && key === "sess_6") {
        attempts += 1;
        throw quotaError();
      }
    };

    const result = await writeCachedHistory({
      botId: "bot_1",
      sessionId: "sess_6",
      title: "Chat 6",
      lastOpenedAt: 6,
      coveredSeq: 6,
      snapshotSeq: 6,
      cachedAt: 600,
      messages: [projectCachedMessage(message("m_6", "still fails"))],
    });
    fake.beforePut = undefined;
    off();

    expect(attempts).toBe(2); // Initial attempt + exactly 1 retry.
    expect(result).toBe("error");
    expect(await readCachedHistory("sess_1")).toBeNull(); // Eviction happened before retry.
    expect(await readCachedHistory("sess_6")).toBeNull();
    expect(cacheSuspendedReason()).toBe("quota");
    expect(controlEvents).toContainEqual({ type: "suspended", reason: "quota" });
    const status = await getLocalCacheStatus();
    expect(status.suspended).toBe(true);
    expect(status.reason).toBe("quota");
    // Further writes are skipped once suspended.
    expect(
      await writeCachedHistory({
        botId: "bot_1",
        sessionId: "sess_7",
        title: "Skipped",
        lastOpenedAt: 7,
        coveredSeq: 7,
        messages: [],
      }),
    ).toBe("skipped");
  });

  it("writeRefreshSnapshot evicts oldest ~20% on QuotaExceededError and succeeds on retry without suspending", async () => {
    await seedFiveHistories();
    const sessions = [1, 2, 3, 4, 5, 6].map((i) => ({
      ...session,
      id: `sess_${i}`,
      title: `Chat ${i}`,
      lastOpenedAt: i,
    }));
    let injected = 0;
    fake.beforePut = ({ store, key }) => {
      if (store === "meta" && key === "scope" && injected === 0) {
        injected += 1;
        throw quotaError();
      }
    };

    const ok = await writeRefreshSnapshot({
      scopeKey: "dev_scope_quota_ok",
      activeBotId: "bot_1",
      openSessionByBot: { bot_1: "sess_6" },
      bots: [bot],
      sessions,
      activeHistory: {
        botId: "bot_1",
        sessionId: "sess_6",
        title: "Chat 6",
        lastOpenedAt: 6,
        coveredSeq: 6,
        snapshotSeq: 6,
        cachedAt: 600,
        messages: [projectCachedMessage(message("m_6", "snapshot recovered"))],
      },
    });
    fake.beforePut = undefined;

    expect(injected).toBe(1);
    expect(ok).toBe(true);
    expect(cacheSuspendedReason()).toBeNull();
    // Oldest 20% of 5 (= 1) evicted: sess_1 gone, sess_2..5 and sess_6 present.
    expect(await readCachedHistory("sess_1")).toBeNull();
    for (const id of ["sess_2", "sess_3", "sess_4", "sess_5", "sess_6"]) {
      expect(await readCachedHistory(id)).not.toBeNull();
    }
    const preview = await hydrateCache("dev_scope_quota_ok");
    expect(preview?.activeHistory?.sessionId).toBe("sess_6");
    expect(preview?.activeHistory?.messages.map((m) => m.id)).toEqual(["m_6"]);
    const status = await getLocalCacheStatus();
    expect(status.suspended).toBe(false);
    expect(status.reason).toBeNull();
    expect(status.lastError).toBeNull();
  });

  it("writeRefreshSnapshot suspends with reason quota when the retry also fails with QuotaExceededError", async () => {
    await seedFiveHistories();
    const controlEvents: CacheControlMessage[] = [];
    const off = onCacheControl((msg) => controlEvents.push(msg));
    const sessions = [1, 2, 3, 4, 5, 6].map((i) => ({
      ...session,
      id: `sess_${i}`,
      title: `Chat ${i}`,
      lastOpenedAt: i,
    }));
    let attempts = 0;
    fake.beforePut = ({ store, key }) => {
      if (store === "meta" && key === "scope") {
        attempts += 1;
        throw quotaError();
      }
    };

    const ok = await writeRefreshSnapshot({
      scopeKey: "dev_scope_quota_fail",
      activeBotId: "bot_1",
      openSessionByBot: { bot_1: "sess_6" },
      bots: [bot],
      sessions,
      activeHistory: {
        botId: "bot_1",
        sessionId: "sess_6",
        title: "Chat 6",
        lastOpenedAt: 6,
        coveredSeq: 6,
        snapshotSeq: 6,
        cachedAt: 600,
        messages: [projectCachedMessage(message("m_6", "snapshot fails twice"))],
      },
    });
    fake.beforePut = undefined;
    off();

    expect(attempts).toBe(2); // Initial attempt + exactly 1 retry.
    expect(ok).toBe(false);
    expect(await readCachedHistory("sess_1")).toBeNull(); // Eviction ran before retry.
    expect(await readCachedHistory("sess_6")).toBeNull();
    expect(cacheSuspendedReason()).toBe("quota");
    expect(controlEvents).toContainEqual({ type: "suspended", reason: "quota" });
    const status = await getLocalCacheStatus();
    expect(status.suspended).toBe(true);
    expect(status.reason).toBe("quota");
  });
});

describe("N371-2 legacy history schema purge", () => {
  it("actively deletes old v1 history records containing broken.raw on hydrate while keeping current-schema records", async () => {
    const sessCurrent = { ...session, id: "sess_current", title: "Current", lastOpenedAt: 20 };
    const sessLegacy = { ...session, id: "sess_legacy", title: "Legacy", lastOpenedAt: 10 };

    // Write valid current-schema scope + sessions + active history.
    await writeRefreshSnapshot({
      scopeKey: "dev_scope_migrate",
      activeBotId: "bot_1",
      openSessionByBot: { bot_1: "sess_current" },
      bots: [bot],
      sessions: [sessCurrent, sessLegacy],
      activeHistory: {
        botId: "bot_1",
        sessionId: "sess_current",
        title: "Current",
        lastOpenedAt: 20,
        snapshotSeq: 12,
        coveredSeq: 12,
        messages: [projectCachedMessage(message("m_cur", "Safe current message"))],
      },
    });

    // Inject a pre-F363-1 v1 history record containing forbidden `blocks[].raw`
    // directly into IndexedDB (simulating an existing user upgrading from #363).
    const db = fake.databases.get(CACHE_DB_NAME)!;
    const historiesStore = db.stores.get("histories")!;
    historiesStore.data.set("sess_legacy", {
      sessionId: "sess_legacy",
      botId: "bot_1",
      schemaVersion: 1,
      title: "Legacy",
      lastOpenedAt: 10,
      snapshotSeq: 5,
      coveredSeq: 5,
      cachedAt: 100,
      truncated: false,
      approxBytes: 512,
      messages: [
        {
          id: "m_legacy",
          role: "assistant",
          text: "broken reply",
          createdAt: 10,
          blocks: [
            {
              id: "b_legacy",
              type: "broken",
              reason: "invalid json",
              raw: "SECRET_PRE_FIX_BROKEN_RAW_PAYLOAD",
            },
          ],
        },
      ],
    });

    // Simulate a fresh page load hydrating from IndexedDB.
    resetLocalCacheForTests();
    const preview = await hydrateCache("dev_scope_migrate");

    // Current-schema active history hydrates cleanly.
    expect(preview).not.toBeNull();
    expect(preview?.activeHistory?.schemaVersion).toBe(CACHE_HISTORY_SCHEMA_VERSION);
    expect(preview?.activeHistory?.sessionId).toBe("sess_current");
    expect(preview?.activeHistory?.messages.map((m) => m.id)).toEqual(["m_cur"]);

    // Old v1 record was actively deleted from IndexedDB, and an entire IDB dump
    // contains zero occurrences of the legacy raw text.
    expect(historiesStore.data.has("sess_legacy")).toBe(false);
    expect(historiesStore.data.has("sess_current")).toBe(true);
    const dump = JSON.stringify(
      Object.fromEntries(
        [...db.stores.entries()].map(([name, store]) => [name, [...store.data.entries()]]),
      ),
    );
    expect(dump).not.toContain("SECRET_PRE_FIX_BROKEN_RAW_PAYLOAD");
    expect(dump).not.toContain("m_legacy");

    // Also verify on-demand readCachedHistory deletes an old-schema record if detected later.
    historiesStore.data.set("sess_legacy_ondemand", {
      sessionId: "sess_legacy_ondemand",
      botId: "bot_1",
      schemaVersion: 1,
      title: "Legacy On-Demand",
      lastOpenedAt: 9,
      snapshotSeq: 4,
      coveredSeq: 4,
      cachedAt: 90,
      truncated: false,
      approxBytes: 256,
      messages: [
        {
          id: "m_od",
          role: "assistant",
          text: "broken",
          createdAt: 9,
          blocks: [{ id: "b_od", type: "broken", reason: "bad", raw: "ONDEMAND_RAW_SECRET" }],
        },
      ],
    });
    expect(await readCachedHistory("sess_legacy_ondemand")).toBeNull();
    expect(historiesStore.data.has("sess_legacy_ondemand")).toBe(false);
  });
});
