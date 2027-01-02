import { compareHistoryKeys, decodeHistoryCursor, type ApiHistory } from "@tinybots/protocol";

/**
 * History windows (P1-3).
 *
 * A windowed history response is authoritative only for the `(createdAt, id)`
 * interval it declares, and the messages it returns keep the server's array
 * order (which is authoritative even if a client clock is behind). Merging a
 * window never treats unverified older copies as deleted:
 *
 * - messages inside the window come from the server; a local message inside
 *   the interval that the server did not return was deleted on the server and
 *   is dropped;
 * - local messages older than the window are kept and flagged `unverified`
 *   (not confirmed in this round), unless the server also says `hasOlder:
 *   false` — then nothing older exists on the server, so those copies were
 *   deleted and are dropped too;
 * - local messages newer than the window (live-confirmed messages that
 *   arrived after the snapshot) are kept as they are;
 * - without both cursors nothing can be proven covered, so nothing local is
 *   dropped.
 *
 * Optimistic local sends are handled by the caller (they are never fed into
 * the merge and stay appended in their own order), so a skewed client clock
 * cannot move them into the middle of server messages.
 *
 * The same function is used for the in-memory session and for the IndexedDB
 * cache record, so both follow one rule set.
 */

export interface KeyedMessage {
  id: string;
  createdAt: number;
}

export type WindowedHistoryShape = Pick<
  ApiHistory,
  "hasOlder" | "hasNewer" | "oldestCursor" | "newestCursor"
>;

/**
 * True when the response declares a paging window. Legacy full-history
 * responses (and older servers) omit all four fields and must keep the
 * whole-snapshot replacement semantics.
 */
export function isWindowedHistory(history: WindowedHistoryShape): boolean {
  return (
    history.hasOlder !== undefined ||
    history.hasNewer !== undefined ||
    history.oldestCursor !== undefined ||
    history.newestCursor !== undefined
  );
}

/** Persistent event high watermark a history response was taken at. */
export function historySnapshotSeq(history: Pick<ApiHistory, "snapshotSeq" | "lastSeq">): number {
  return typeof history.snapshotSeq === "number" && Number.isFinite(history.snapshotSeq)
    ? history.snapshotSeq
    : history.lastSeq;
}

export interface MergeHistoryWindowInput<T extends KeyedMessage> {
  /**
   * Local messages to merge into. In live mode these are the session's
   * non-optimistic messages (which may already include cached older pages and
   * live-confirmed messages that arrived after the snapshot).
   */
  existing: readonly T[];
  /** The authoritative messages of this window, in server order. */
  incoming: readonly T[];
  /** Cursors as declared by the server; null/undefined for an empty window. */
  oldestCursor?: string | null;
  newestCursor?: string | null;
  /**
   * Server's `hasOlder`: false means no message older than the window exists
   * on the server, so local copies older than it were deleted. Absent/undefined
   * is treated conservatively as "there may be older messages" (keep them).
   */
  hasOlder?: boolean;
  /**
   * Optional predicate controlling whether a local message not in `incoming`
   * (e.g. strictly newer than the window, or present when an authoritative
   * latest window is empty with `hasOlder === false`) is kept.
   *
   * When omitted, all messages strictly newer than the window are kept
   * (appropriate for older `before` pages). Authoritative latest pages pass a
   * predicate returning true only for messages genuinely confirmed by a live
   * event with `seq > snapshotSeq`, so rolled-back or deleted tail messages
   * are dropped instead of surviving resets and reloads.
   */
  keepNewer?: (message: T) => boolean;
}

/**
 * Merge one authoritative window into `existing`.
 *
 * Result order: older retained messages (existing order, flagged `unverified`),
 * then the incoming messages in server order, then newer local messages
 * (existing order). Incoming messages never carry `unverified`.
 */
export function mergeHistoryWindow<T extends KeyedMessage & { unverified?: true }>(
  input: MergeHistoryWindowInput<T>,
): T[] {
  const oldest = input.oldestCursor ? decodeHistoryCursor(input.oldestCursor) : null;
  const newest = input.newestCursor ? decodeHistoryCursor(input.newestCursor) : null;
  const incomingIds = new Set(input.incoming.map((message) => message.id));
  const fresh: T[] = input.incoming.map((message) => {
    const copy = { ...message };
    delete copy.unverified;
    return copy;
  });
  const olderKept: T[] = [];
  const newerKept: T[] = [];
  if (oldest && newest) {
    const wellFormed = compareHistoryKeys(oldest, newest) <= 0;
    for (const message of input.existing) {
      if (incomingIds.has(message.id)) continue;
      if (input.keepNewer && input.keepNewer(message)) {
        // Confirmed by a live event strictly newer than this snapshot: keep it
        // even if its `(createdAt, id)` ties or sorts inside the window.
        newerKept.push(message);
        continue;
      }
      const vsOldest = compareHistoryKeys(message, oldest);
      const vsNewest = compareHistoryKeys(message, newest);
      if (vsOldest < 0) {
        // Strictly older than the window.
        if (input.hasOlder === false) {
          // The server has nothing older: this copy is no longer on the server.
          continue;
        }
        olderKept.push({ ...message, unverified: true });
        continue;
      }
      if (vsNewest > 0) {
        // Strictly newer than the window: keep only when no predicate restricts
        // newer messages (older `before` pages). When `keepNewer` is provided
        // and returned false above, this message was rolled back / deleted.
        if (!input.keepNewer) newerKept.push(message);
        continue;
      }
      // Inside [oldest, newest]: absent from the server response means deleted.
      // (If malformed bounds overlap, keep conservatively instead of deleting.)
      if (!wellFormed) olderKept.push({ ...message, unverified: true });
    }
  } else if (input.keepNewer && input.hasOlder === false && input.incoming.length === 0) {
    // Authoritative empty latest page (`hasOlder: false`, no messages on the
    // server): drop every local message except those confirmed by a live event
    // strictly newer than this snapshot.
    for (const message of input.existing) {
      if (incomingIds.has(message.id)) continue;
      if (input.keepNewer(message)) newerKept.push(message);
    }
  } else {
    // Empty window or missing cursors without proof of emptiness: keep local.
    for (const message of input.existing) {
      if (!incomingIds.has(message.id)) olderKept.push(message);
    }
  }
  return [...olderKept, ...fresh, ...newerKept];
}

/** One authoritative window recorded in a cache record. */
export interface CachedHistoryWindow {
  oldestCursor: string | null;
  newestCursor: string | null;
  /** Persistent high watermark at which the window was read. */
  snapshotSeq: number;
}

/**
 * Add a freshly verified window to a cache record's verified windows. Windows
 * that overlap the new one are dropped (their messages are now covered by the
 * new snapshot; a partially overlapping old window is discarded whole, which
 * only downgrades verification, never data). Disjoint windows — including
 * older `before` pages and newer live pages — are kept, sorted oldest first.
 */
export function addVerifiedWindow(
  existing: readonly CachedHistoryWindow[],
  added: CachedHistoryWindow,
  options: { dropNewer?: boolean } = {},
): CachedHistoryWindow[] {
  const addedOldest = added.oldestCursor ? decodeHistoryCursor(added.oldestCursor) : null;
  const addedNewest = added.newestCursor ? decodeHistoryCursor(added.newestCursor) : null;
  if (!addedOldest || !addedNewest) return [...existing];
  const kept = existing.filter((window) => {
    if (!window.oldestCursor || !window.newestCursor) return false;
    const windowOldest = decodeHistoryCursor(window.oldestCursor);
    const windowNewest = decodeHistoryCursor(window.newestCursor);
    if (!windowOldest || !windowNewest) return false;
    if (compareHistoryKeys(windowNewest, addedOldest) < 0) return true;
    if (options.dropNewer) return false;
    return compareHistoryKeys(windowOldest, addedNewest) > 0;
  });
  kept.push({ ...added });
  kept.sort((a, b) => {
    const aKey = a.oldestCursor ? decodeHistoryCursor(a.oldestCursor) : null;
    const bKey = b.oldestCursor ? decodeHistoryCursor(b.oldestCursor) : null;
    if (!aKey || !bKey) return 0;
    return compareHistoryKeys(aKey, bKey);
  });
  return kept;
}

/** True when a cached message lies inside any verified window of its record. */
export function isInsideVerifiedWindow(
  message: KeyedMessage & { unverified?: true },
  windows: readonly CachedHistoryWindow[],
): boolean {
  if (message.unverified) return false;
  for (const window of windows) {
    if (!window.oldestCursor || !window.newestCursor) continue;
    const oldest = decodeHistoryCursor(window.oldestCursor);
    const newest = decodeHistoryCursor(window.newestCursor);
    if (!oldest || !newest) continue;
    if (compareHistoryKeys(message, oldest) >= 0 && compareHistoryKeys(message, newest) <= 0) {
      return true;
    }
  }
  return false;
}
