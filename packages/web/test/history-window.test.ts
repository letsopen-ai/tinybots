import { describe, expect, it } from "vitest";
import { encodeHistoryCursor } from "@tinybots/protocol";
import {
  addVerifiedWindow,
  historySnapshotSeq,
  isInsideVerifiedWindow,
  isWindowedHistory,
  mergeHistoryWindow,
  type CachedHistoryWindow,
} from "../src/lib/history-window";

interface TestMessage {
  id: string;
  createdAt: number;
  text?: string;
  unverified?: true;
}

function message(index: number): TestMessage {
  return { id: `m${String(index).padStart(3, "0")}`, createdAt: index, text: `text ${index}` };
}

function range(from: number, to: number): TestMessage[] {
  const out: TestMessage[] = [];
  for (let index = from; index <= to; index += 1) out.push(message(index));
  return out;
}

function cursorOf(item: TestMessage): string {
  return encodeHistoryCursor(item.createdAt, item.id);
}

describe("history window detection and snapshot seq", () => {
  it("treats only responses with paging fields as windowed; legacy full history stays whole-snapshot", () => {
    expect(isWindowedHistory({})).toBe(false);
    expect(isWindowedHistory({ hasOlder: undefined, newestCursor: undefined })).toBe(false);
    expect(isWindowedHistory({ hasOlder: false })).toBe(true);
    expect(isWindowedHistory({ hasNewer: true })).toBe(true);
    expect(isWindowedHistory({ oldestCursor: null })).toBe(true);
    expect(isWindowedHistory({ newestCursor: null })).toBe(true);
  });

  it("prefers snapshotSeq and falls back to lastSeq for older Workers", () => {
    expect(historySnapshotSeq({ snapshotSeq: 42, lastSeq: 40 })).toBe(42);
    expect(historySnapshotSeq({ snapshotSeq: 0, lastSeq: 0 })).toBe(0);
    expect(historySnapshotSeq({ lastSeq: 17 })).toBe(17);
  });
});

describe("mergeHistoryWindow", () => {
  it("replaces only the covered interval: cached 200, cloud latest 50 matches the tail, old 150 stay flagged unverified", () => {
    const existing = range(1, 200);
    const incoming = range(151, 200);
    const merged = mergeHistoryWindow({
      existing,
      incoming,
      oldestCursor: cursorOf(incoming[0]!),
      newestCursor: cursorOf(incoming.at(-1)!),
      hasOlder: true,
    });
    expect(merged).toHaveLength(200);
    expect(merged.map((item) => item.id)).toEqual(existing.map((item) => item.id));
    // Old 150: kept, never presented as verified.
    expect(merged.slice(0, 150).every((item) => item.unverified === true)).toBe(true);
    // Latest 50: fresh copies from the server, no unverified flag.
    expect(merged.slice(150).every((item) => item.unverified === undefined)).toBe(true);
  });

  it("removes a message the server deleted inside the covered window and keeps the rest", () => {
    const existing = range(1, 200);
    const incoming = range(151, 200).filter((item) => item.id !== "m175");
    const merged = mergeHistoryWindow({
      existing,
      incoming,
      oldestCursor: cursorOf(incoming[0]!),
      newestCursor: cursorOf(incoming.at(-1)!),
      hasOlder: true,
    });
    const ids = merged.map((item) => item.id);
    expect(ids).not.toContain("m175");
    expect(ids).toHaveLength(199);
    expect(merged.filter((item) => item.unverified).map((item) => item.id)).toEqual(
      range(1, 150).map((item) => item.id),
    );
  });

  it("drops older copies when the server says hasOlder is false (nothing older exists on the server)", () => {
    const existing = [...range(1, 50), ...range(151, 200)];
    const incoming = range(151, 200);
    const merged = mergeHistoryWindow({
      existing,
      incoming,
      oldestCursor: cursorOf(incoming[0]!),
      newestCursor: cursorOf(incoming.at(-1)!),
      hasOlder: false,
    });
    expect(merged.map((item) => item.id)).toEqual(incoming.map((item) => item.id));
    expect(merged.some((item) => item.unverified)).toBe(false);
  });

  it("keeps messages newer than the window (live-confirmed after the snapshot) untouched", () => {
    const incoming = range(151, 200);
    const live: TestMessage = { id: "m201", createdAt: 201, text: "arrived live" };
    const optimistic: TestMessage = { id: "m_phone", createdAt: 1, text: "optimistic" };
    // Optimistic sends are filtered by the caller; only non-delivery local
    // messages are part of the merge.
    const merged = mergeHistoryWindow({
      existing: [...range(1, 150), live],
      incoming,
      oldestCursor: cursorOf(incoming[0]!),
      newestCursor: cursorOf(incoming.at(-1)!),
      hasOlder: false,
    });
    expect(merged.map((item) => item.id)).toEqual([...incoming.map((item) => item.id), "m201"]);
    expect(merged.at(-1)).toBe(live);
    expect(merged.at(-1)!.unverified).toBeUndefined();
    void optimistic;
  });

  it("merges an older `before` page between cached older messages and already loaded newer pages", () => {
    // State after the latest page: cached 1..100 (unverified) + verified 151..200.
    const existing: TestMessage[] = [
      ...range(1, 100).map((item) => ({ ...item, unverified: true as const })),
      ...range(151, 200),
    ];
    const page = range(101, 150);
    const merged = mergeHistoryWindow({
      existing,
      incoming: page,
      oldestCursor: cursorOf(page[0]!),
      newestCursor: cursorOf(page.at(-1)!),
      hasOlder: true,
    });
    expect(merged.map((item) => item.id)).toEqual(range(1, 200).map((item) => item.id));
    expect(merged.slice(0, 100).every((item) => item.unverified === true)).toBe(true);
    expect(merged.slice(100).every((item) => item.unverified === undefined)).toBe(true);
    // Loading the first page next verifies the rest and clears hasOlder.
    const first = range(1, 100);
    const last = mergeHistoryWindow({
      existing: merged,
      incoming: first,
      oldestCursor: cursorOf(first[0]!),
      newestCursor: cursorOf(first.at(-1)!),
      hasOlder: false,
    });
    expect(last.map((item) => item.id)).toEqual(range(1, 200).map((item) => item.id));
    expect(last.some((item) => item.unverified)).toBe(false);
  });

  it("keeps same-millisecond ties apart by id on both boundaries", () => {
    const a: TestMessage = { id: "a", createdAt: 100 };
    const b: TestMessage = { id: "b", createdAt: 100 };
    const c: TestMessage = { id: "c", createdAt: 100 };
    const merged = mergeHistoryWindow({
      existing: [a, b, c],
      incoming: [b],
      oldestCursor: cursorOf(b),
      newestCursor: cursorOf(b),
      hasOlder: false,
    });
    // Same millisecond: id "a" is older than the window and dropped because
    // hasOlder=false proves it no longer exists; id "c" sorts after the window
    // and stays untouched. Only the id breaks the tie, never createdAt alone.
    expect(merged.map((item) => item.id)).toEqual(["b", "c"]);
    expect(merged[1]!.unverified).toBeUndefined();
    const keepNewer = mergeHistoryWindow({
      existing: [a, b, c],
      incoming: [a, b],
      oldestCursor: cursorOf(a),
      newestCursor: cursorOf(b),
      hasOlder: true,
    });
    expect(keepNewer.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(keepNewer[2]!.unverified).toBeUndefined();
  });

  it("never deletes anything without both cursors (empty or partial window)", () => {
    const existing = range(1, 10);
    expect(
      mergeHistoryWindow({ existing, incoming: [], oldestCursor: null, newestCursor: null, hasOlder: false }),
    ).toEqual(existing);
    const fresh = [message(11)];
    const merged = mergeHistoryWindow({
      existing,
      incoming: fresh,
      oldestCursor: null,
      newestCursor: null,
      hasOlder: false,
    });
    expect(merged.map((item) => item.id)).toEqual([...existing.map((item) => item.id), "m011"]);
  });

  it("preserves the server's array order even when timestamps are not monotonic", () => {
    const reply: TestMessage = { id: "m_reply", createdAt: 200 };
    const phone: TestMessage = { id: "m_phone", createdAt: 100 };
    const merged = mergeHistoryWindow({
      existing: [],
      incoming: [reply, phone],
      oldestCursor: encodeHistoryCursor(200, "m_reply"),
      newestCursor: encodeHistoryCursor(100, "m_phone"),
      hasOlder: false,
    });
    expect(merged.map((item) => item.id)).toEqual(["m_reply", "m_phone"]);
  });

  it("N367-1: keepNewer drops rolled-back tail messages while keeping live-confirmed post-snapshot messages", () => {
    const existing = [...range(1, 10), { id: "m011_live", createdAt: 11, text: "live" }];
    const incoming = range(1, 8);
    // Rollback with no live messages: m009 and m010 are dropped.
    const rolledBack = mergeHistoryWindow({
      existing: range(1, 10),
      incoming,
      oldestCursor: cursorOf(incoming[0]!),
      newestCursor: cursorOf(incoming.at(-1)!),
      hasOlder: false,
      keepNewer: () => false,
    });
    expect(rolledBack.map((item) => item.id)).toEqual(incoming.map((item) => item.id));

    // Rollback with a genuinely newer live message: m009/m010 dropped, m011_live kept.
    const withLive = mergeHistoryWindow({
      existing,
      incoming,
      oldestCursor: cursorOf(incoming[0]!),
      newestCursor: cursorOf(incoming.at(-1)!),
      hasOlder: false,
      keepNewer: (item) => item.id === "m011_live",
    });
    expect(withLive.map((item) => item.id)).toEqual([...incoming.map((item) => item.id), "m011_live"]);

    // Same-millisecond tie where a live-confirmed message's id sorts inside the window:
    // keepNewer still preserves it.
    const tiedLive: TestMessage = { id: "m008_a", createdAt: 8, text: "same-ms live" };
    const newestTie: TestMessage = { id: "m008_z", createdAt: 8, text: "snapshot newest" };
    const withTie = mergeHistoryWindow({
      existing: [message(1), tiedLive, newestTie],
      incoming: [message(1), newestTie],
      oldestCursor: cursorOf(message(1)),
      newestCursor: cursorOf(newestTie),
      hasOlder: false,
      keepNewer: (item) => item.id === "m008_a",
    });
    expect(withTie.map((item) => item.id)).toEqual(["m001", "m008_z", "m008_a"]);

    // Authoritative empty latest page (`hasOlder: false`, no messages on server):
    // drops rolled-back copies and keeps only post-snapshot live messages.
    expect(
      mergeHistoryWindow({
        existing: range(1, 5),
        incoming: [],
        oldestCursor: null,
        newestCursor: null,
        hasOlder: false,
        keepNewer: () => false,
      }),
    ).toEqual([]);
    expect(
      mergeHistoryWindow({
        existing: [...range(1, 5), { id: "m_live", createdAt: 6 }],
        incoming: [],
        oldestCursor: null,
        newestCursor: null,
        hasOlder: false,
        keepNewer: (item) => item.id === "m_live",
      }).map((item) => item.id),
    ).toEqual(["m_live"]);
  });
});

describe("verified window bookkeeping", () => {
  const window = (from: number, to: number, snapshotSeq = 10): CachedHistoryWindow => ({
    oldestCursor: cursorOf(message(from)),
    newestCursor: cursorOf(message(to)),
    snapshotSeq,
  });

  it("adds disjoint pages and keeps them sorted oldest first", () => {
    let windows = addVerifiedWindow([], window(151, 200, 12));
    windows = addVerifiedWindow(windows, window(101, 150, 13));
    expect(windows.map((item) => [item.oldestCursor, item.newestCursor])).toEqual([
      [cursorOf(message(101)), cursorOf(message(150))],
      [cursorOf(message(151)), cursorOf(message(200))],
    ]);
    expect(windows.map((item) => item.snapshotSeq)).toEqual([13, 12]);
  });

  it("drops overlapping windows (only verification is downgraded, never messages)", () => {
    let windows = addVerifiedWindow([], window(101, 150));
    windows = addVerifiedWindow(windows, window(151, 200));
    windows = addVerifiedWindow(windows, window(141, 190, 20));
    expect(windows).toHaveLength(1);
    expect(windows[0]).toMatchObject({
      oldestCursor: cursorOf(message(141)),
      newestCursor: cursorOf(message(190)),
      snapshotSeq: 20,
    });
  });

  it("ignores windows without bounds and reports membership correctly", () => {
    const windows = addVerifiedWindow([], { oldestCursor: null, newestCursor: null, snapshotSeq: 1 });
    expect(windows).toEqual([]);
    const recorded = [window(101, 150)];
    expect(isInsideVerifiedWindow(message(120), recorded)).toBe(true);
    expect(isInsideVerifiedWindow(message(150), recorded)).toBe(true);
    expect(isInsideVerifiedWindow(message(100), recorded)).toBe(false);
    expect(isInsideVerifiedWindow(message(151), recorded)).toBe(false);
    expect(isInsideVerifiedWindow({ ...message(120), unverified: true }, recorded)).toBe(false);
  });

  it("drops stale windows strictly newer than a latest window when dropNewer is true", () => {
    let windows = addVerifiedWindow([], window(1, 50, 10));
    windows = addVerifiedWindow(windows, window(151, 200, 10));
    // Rollback latest window covers 51..100: older [1..50] stays, stale [151..200] drops.
    const afterLatest = addVerifiedWindow(windows, window(51, 100, 20), { dropNewer: true });
    expect(afterLatest.map((item) => [item.oldestCursor, item.newestCursor])).toEqual([
      [cursorOf(message(1)), cursorOf(message(50))],
      [cursorOf(message(51)), cursorOf(message(100))],
    ]);
  });
});
