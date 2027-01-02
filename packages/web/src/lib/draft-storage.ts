/**
 * Generation-isolated, per-chat revisioned browser storage for unsent drafts.
 *
 * Each draft clear (`includeDrafts: true`) advances a draft-only generation
 * epoch and writes an empty tombstone marker under `tinybot.drafts.v2.<epoch>`.
 * Drafts live in independent, immutable per-chat records under
 * `tinybot.drafts.r3.<epoch>.<chat>.<rev>.<writer>` so two tabs editing drafts
 * in the same generation never read-modify-write a shared map: edits to
 * different chats cannot drop each other, and a stale same-chat write carries
 * a lower revision than the peer draft it would otherwise replace.
 *
 * Legacy plain maps in `tinybot.drafts.v1` (and the earlier single-envelope v2
 * snapshot shape) still load and migrate on the first write.
 */

// Kept from the pre-rebrand build so unsent drafts survive the upgrade. This is
// a local browser key, not a brand surface.
export const DRAFT_LEGACY_KEY = "tinybot.drafts.v1";
export const CACHE_DRAFTS_GENERATION_PREFIX = "tinybot.drafts.v2.";
export const CACHE_DRAFTS_INDEX_KEY = "tinybot.drafts.v2.index";
export const CACHE_DRAFTS_RECORD_PREFIX = "tinybot.drafts.r3.";
export const DRAFT_LOCK_CLAIM_PREFIX = "tinybot.drafts.lock.";
export const DRAFTS_FORMAT_VERSION = 2;
const DRAFT_RECORD_VERSION = 3;

// Cap below 1e21 so String(epoch) always uses decimal digits (never scientific
// notation) and round-trips through generation key parsing.
const MAX_DRAFT_EPOCH_EXCLUSIVE = 1e21;
const DRAFT_CLEAR_LOCK_NAME = "tinybot.drafts.clear";
const DRAFT_LOCK_STALE_MS = 10_000;
const DRAFT_LOCK_POLL_MS = 5;
const MAX_DRAFT_CLEAR_ATTEMPTS = 8;

const LOCK_QUEUE_PROP_SYMBOL = Symbol.for("tinybot.draftStorage.lockQueue");
const LOCK_QUEUES_SYMBOL = Symbol.for("tinybot.draftStorage.lockQueues");
const NULL_STORAGE_KEY_SYMBOL = Symbol.for("tinybot.draftStorage.nullStorageKey");

let lockClaimCounter = 0;

class DraftLockLostError extends Error {
  constructor() {
    super("Draft clear lock was lost.");
    this.name = "DraftLockLostError";
  }
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> &
  Partial<Pick<Storage, "key" | "length">>;

export interface StoredDrafts {
  epoch: number;
  drafts: Record<string, string>;
}

export interface DraftToken {
  rev: number;
  writer: string;
  /** Text this token was observed with; compared when present. */
  text?: string;
}

export interface StoredDraftRecord {
  epoch: number;
  sessionId: string;
  rev: number;
  writer: string;
  text: string;
}

export interface DraftStorageState {
  epoch: number;
  /** Visible non-empty drafts at the newest generation. */
  drafts: Record<string, string>;
  /** Newest record per chat, including empty tombstones. */
  records: Record<string, StoredDraftRecord>;
}

export interface DraftRecordWriteRequest {
  epoch: number;
  sessionId: string;
  text: string;
  writer?: string;
  /** When supplied, the write is conditional on the current record token. */
  expected?: DraftToken;
  /** On a concurrent equal-revision write, let the peer record win. */
  preferPeerOnTie?: boolean;
}

export interface DraftRecordWriteResult {
  ok: boolean;
  /** Our write was superseded by another writer (or the expected token changed). */
  conflict?: boolean;
  staleGeneration?: boolean;
  writeFailed?: boolean;
  /** Newest record for this chat after the operation (when available). */
  record?: StoredDraftRecord;
  text?: string;
  state?: DraftStorageState;
}

function getLockQueues(): WeakMap<object, Promise<void>> {
  const g = globalThis as Record<symbol, unknown>;
  let queues = g[LOCK_QUEUES_SYMBOL] as WeakMap<object, Promise<void>> | undefined;
  if (!queues) {
    queues = new WeakMap<object, Promise<void>>();
    g[LOCK_QUEUES_SYMBOL] = queues;
  }
  return queues;
}

function getNullStorageKey(): object {
  const g = globalThis as Record<symbol, unknown>;
  let key = g[NULL_STORAGE_KEY_SYMBOL] as object | undefined;
  if (!key) {
    key = {};
    g[NULL_STORAGE_KEY_SYMBOL] = key;
  }
  return key;
}

function isPromiseLike(value: unknown): value is Promise<void> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function readStorageLockTail(
  storage: DraftStorage | null | undefined,
): Promise<void> | undefined {
  if (storage) {
    try {
      const attached = (storage as unknown as Record<symbol, unknown>)[
        LOCK_QUEUE_PROP_SYMBOL
      ];
      if (isPromiseLike(attached)) return attached;
    } catch {
      // Fall back to globalThis WeakMap.
    }
  }
  const queues = getLockQueues();
  const key: object = storage ?? getNullStorageKey();
  return queues.get(key);
}

function writeStorageLockTail(
  storage: DraftStorage | null | undefined,
  tail: Promise<void> | undefined,
): void {
  if (storage) {
    try {
      const target = storage as unknown as Record<symbol, unknown>;
      if (tail === undefined) {
        if (Object.prototype.hasOwnProperty.call(target, LOCK_QUEUE_PROP_SYMBOL)) {
          delete target[LOCK_QUEUE_PROP_SYMBOL];
        }
      } else {
        Object.defineProperty(target, LOCK_QUEUE_PROP_SYMBOL, {
          value: tail,
          writable: true,
          configurable: true,
          enumerable: false,
        });
        if (target[LOCK_QUEUE_PROP_SYMBOL] === tail) {
          return;
        }
      }
    } catch {
      // Non-extensible or host object rejecting symbol properties; fall back to globalThis WeakMap.
    }
  }
  const queues = getLockQueues();
  const key: object = storage ?? getNullStorageKey();
  if (tail === undefined) {
    queues.delete(key);
  } else {
    queues.set(key, tail);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isValidDraftsEpoch(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < MAX_DRAFT_EPOCH_EXCLUSIVE
  );
}

export function nextDraftEpoch(base: number): number {
  const safeBase = isValidDraftsEpoch(base) ? base : 0;
  let step = 1;
  while (safeBase + step <= safeBase) {
    step *= 2;
  }
  const next = safeBase + step;
  if (!isValidDraftsEpoch(next)) {
    throw new RangeError("Draft generation epoch overflow");
  }
  return next;
}

function extractStringDrafts(source: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

function generationKey(epoch: number): string {
  return `${CACHE_DRAFTS_GENERATION_PREFIX}${epoch}`;
}

function parseGenerationKeyEpoch(key: string): number | null {
  if (!key.startsWith(CACHE_DRAFTS_GENERATION_PREFIX)) return null;
  const suffix = key.slice(CACHE_DRAFTS_GENERATION_PREFIX.length);
  if (!/^(?:0|[1-9]\d*)$/.test(suffix)) return null;
  const epoch = Number(suffix);
  return isValidDraftsEpoch(epoch) && String(epoch) === suffix ? epoch : null;
}

function parseV2Envelope(raw: string, expectedEpoch?: number): StoredDrafts | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return null;
    if (
      parsed.v === DRAFTS_FORMAT_VERSION &&
      isValidDraftsEpoch(parsed.epoch) &&
      (expectedEpoch === undefined || parsed.epoch === expectedEpoch) &&
      isPlainRecord(parsed.drafts)
    ) {
      return { epoch: parsed.epoch, drafts: extractStringDrafts(parsed.drafts) };
    }
    return null;
  } catch {
    return null;
  }
}

function parseLegacyBaseValue(raw: string): StoredDrafts | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return null;
    // Legacy plain maps only carry string values, so a non-string `v` marks a
    // versioned envelope (tolerated at the legacy base key for migration); a
    // session literally named "v" still reads as a legacy plain map.
    if (Object.prototype.hasOwnProperty.call(parsed, "v") && typeof parsed.v !== "string") {
      if (
        parsed.v === DRAFTS_FORMAT_VERSION &&
        isValidDraftsEpoch(parsed.epoch) &&
        isPlainRecord(parsed.drafts)
      ) {
        return { epoch: parsed.epoch, drafts: extractStringDrafts(parsed.drafts) };
      }
      return null;
    }
    // Reject versionless envelope-like objects (e.g. `{ epoch: 1, drafts: {} }`)
    // so metadata fields never leak as fake drafts.
    if (
      Object.prototype.hasOwnProperty.call(parsed, "drafts") &&
      typeof parsed.drafts !== "string"
    ) {
      return null;
    }
    return { epoch: 0, drafts: extractStringDrafts(parsed) };
  } catch {
    return null;
  }
}

function isEnumerableStorage(
  storage: DraftStorage,
): storage is DraftStorage & Pick<Storage, "key" | "length"> {
  try {
    return typeof storage.key === "function" && typeof storage.length === "number";
  } catch {
    return false;
  }
}

function snapshotStorageKeys(
  storage: DraftStorage & Pick<Storage, "key" | "length">,
): string[] {
  const keys: string[] = [];
  try {
    const count = storage.length;
    for (let i = 0; i < count; i += 1) {
      const key = storage.key(i);
      if (typeof key === "string") keys.push(key);
    }
  } catch {
    // Storage enumeration failed; treat as empty.
  }
  return keys;
}

function safeGetItem(storage: DraftStorage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function safeRemoveItem(storage: DraftStorage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Best-effort cleanup.
  }
}

function readNonEnumerableIndex(storage: DraftStorage): number[] {
  const raw = safeGetItem(storage, CACHE_DRAFTS_INDEX_KEY);
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : isPlainRecord(parsed) && Array.isArray(parsed.epochs)
        ? parsed.epochs
        : null;
    if (!rawList) return [];
    const epochs: number[] = [];
    for (const item of rawList) {
      if (isValidDraftsEpoch(item)) epochs.push(item);
    }
    return epochs;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Per-chat revision records
// ---------------------------------------------------------------------------

function encodeRecordSegment(value: string): string {
  return encodeURIComponent(value).replace(/\./g, "%2E");
}

function decodeRecordSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function recordKeyPrefix(epoch: number, sessionId: string): string {
  return `${CACHE_DRAFTS_RECORD_PREFIX}${epoch}.${encodeRecordSegment(sessionId)}.`;
}

function recordKey(record: StoredDraftRecord): string {
  return `${recordKeyPrefix(record.epoch, record.sessionId)}${record.rev}.${encodeRecordSegment(record.writer)}`;
}

function parseRecordKey(
  key: string,
): { epoch: number; sessionId: string; rev: number; writer: string } | null {
  if (!key.startsWith(CACHE_DRAFTS_RECORD_PREFIX)) return null;
  const rest = key.slice(CACHE_DRAFTS_RECORD_PREFIX.length);
  const parts = rest.split(".");
  if (parts.length !== 4) return null;
  const [epochRaw, chatRaw, revRaw, writerRaw] = parts;
  if (!epochRaw || !chatRaw || !revRaw || !writerRaw) return null;
  if (!/^(?:0|[1-9]\d*)$/.test(epochRaw) || !/^(?:0|[1-9]\d*)$/.test(revRaw)) return null;
  const epoch = Number(epochRaw);
  const rev = Number(revRaw);
  if (!isValidDraftsEpoch(epoch) || !Number.isSafeInteger(rev) || rev < 0) return null;
  const sessionId = decodeRecordSegment(chatRaw);
  const writer = decodeRecordSegment(writerRaw);
  if (sessionId === null || writer === null || writer === "") return null;
  return { epoch, sessionId, rev, writer };
}

function parseRecordValue(
  parsedKey: { epoch: number; sessionId: string; rev: number; writer: string },
  raw: string,
): StoredDraftRecord | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return null;
    if (
      parsed.v !== DRAFT_RECORD_VERSION ||
      parsed.epoch !== parsedKey.epoch ||
      parsed.sessionId !== parsedKey.sessionId ||
      parsed.rev !== parsedKey.rev ||
      parsed.writer !== parsedKey.writer ||
      typeof parsed.text !== "string"
    ) {
      return null;
    }
    return {
      epoch: parsedKey.epoch,
      sessionId: parsedKey.sessionId,
      rev: parsedKey.rev,
      writer: parsedKey.writer,
      text: parsed.text,
    };
  } catch {
    return null;
  }
}

function recordBeats(candidate: StoredDraftRecord, current: StoredDraftRecord | undefined): boolean {
  if (!current) return true;
  if (candidate.rev !== current.rev) return candidate.rev > current.rev;
  if (candidate.writer !== current.writer) return candidate.writer > current.writer;
  return false;
}

function readEnumerableDraftState(
  storage: DraftStorage & Pick<Storage, "key" | "length">,
): DraftStorageState | null {
  const snapshots = new Map<number, Record<string, string>>();
  const recordsByEpoch = new Map<number, Map<string, StoredDraftRecord>>();
  let maxEpoch = -1;

  for (const key of snapshotStorageKeys(storage)) {
    if (key.startsWith(CACHE_DRAFTS_RECORD_PREFIX)) {
      const parsedKey = parseRecordKey(key);
      if (!parsedKey) continue;
      const raw = safeGetItem(storage, key);
      if (raw === null) continue;
      const record = parseRecordValue(parsedKey, raw);
      if (!record) continue;
      if (record.epoch > maxEpoch) maxEpoch = record.epoch;
      let byChat = recordsByEpoch.get(record.epoch);
      if (!byChat) {
        byChat = new Map<string, StoredDraftRecord>();
        recordsByEpoch.set(record.epoch, byChat);
      }
      if (recordBeats(record, byChat.get(record.sessionId))) {
        byChat.set(record.sessionId, record);
      }
      continue;
    }
    const keyEpoch = parseGenerationKeyEpoch(key);
    if (keyEpoch === null) continue;
    const raw = safeGetItem(storage, key);
    if (raw === null) continue;
    const parsed = parseV2Envelope(raw, keyEpoch);
    if (!parsed) continue;
    snapshots.set(keyEpoch, parsed.drafts);
    if (keyEpoch > maxEpoch) maxEpoch = keyEpoch;
  }

  if (maxEpoch >= 0) {
    const records: Record<string, StoredDraftRecord> = {};
    const baseDrafts = snapshots.get(maxEpoch) ?? {};
    for (const [sessionId, text] of Object.entries(baseDrafts)) {
      records[sessionId] = { epoch: maxEpoch, sessionId, rev: 0, writer: "", text };
    }
    const byChat = recordsByEpoch.get(maxEpoch);
    if (byChat) {
      for (const [sessionId, record] of byChat) {
        records[sessionId] = record;
      }
    }
    const drafts: Record<string, string> = {};
    for (const [sessionId, record] of Object.entries(records)) {
      if (record.text !== "") drafts[sessionId] = record.text;
    }
    return { epoch: maxEpoch, drafts, records };
  }

  const legacyRaw = safeGetItem(storage, DRAFT_LEGACY_KEY);
  if (legacyRaw === null) return null;
  const legacy = parseLegacyBaseValue(legacyRaw);
  if (!legacy) return null;
  const records: Record<string, StoredDraftRecord> = {};
  for (const [sessionId, text] of Object.entries(legacy.drafts)) {
    records[sessionId] = { epoch: legacy.epoch, sessionId, rev: 0, writer: "", text };
  }
  return { epoch: legacy.epoch, drafts: { ...legacy.drafts }, records };
}

function readNonEnumerableDraftState(storage: DraftStorage): DraftStorageState | null {
  let best: { epoch: number; drafts: Record<string, string> } | null = null;
  for (const epoch of readNonEnumerableIndex(storage)) {
    const raw = safeGetItem(storage, generationKey(epoch));
    if (raw === null) continue;
    const parsed = parseV2Envelope(raw, epoch);
    if (parsed && (!best || parsed.epoch > best.epoch)) {
      best = parsed;
    }
  }
  if (!best) {
    const legacyRaw = safeGetItem(storage, DRAFT_LEGACY_KEY);
    if (legacyRaw === null) return null;
    best = parseLegacyBaseValue(legacyRaw);
    if (!best) return null;
  }
  const records: Record<string, StoredDraftRecord> = {};
  for (const [sessionId, text] of Object.entries(best.drafts)) {
    records[sessionId] = { epoch: best.epoch, sessionId, rev: 0, writer: "", text };
  }
  return { epoch: best.epoch, drafts: { ...best.drafts }, records };
}

export function readDraftState(
  storage: DraftStorage | null | undefined,
): DraftStorageState | null {
  if (!storage) return null;
  return isEnumerableStorage(storage)
    ? readEnumerableDraftState(storage)
    : readNonEnumerableDraftState(storage);
}

export function readDraftsSnapshot(
  storage: DraftStorage | null | undefined,
): StoredDrafts | null {
  const state = readDraftState(storage);
  if (!state) return null;
  return { epoch: state.epoch, drafts: { ...state.drafts } };
}

export function draftTokenOf(record: StoredDraftRecord | undefined): DraftToken {
  return record
    ? { rev: record.rev, writer: record.writer, text: record.text }
    : { rev: 0, writer: "", text: "" };
}

export function draftTokenMatches(current: DraftToken, expected: DraftToken): boolean {
  if (current.rev !== expected.rev || current.writer !== expected.writer) return false;
  if (expected.text !== undefined && current.text !== expected.text) return false;
  return true;
}

function writeRecordSerialized(record: StoredDraftRecord): string {
  return JSON.stringify({
    v: DRAFT_RECORD_VERSION,
    epoch: record.epoch,
    sessionId: record.sessionId,
    rev: record.rev,
    writer: record.writer,
    text: record.text,
  });
}

interface SameRevRecord {
  key: string;
  record: StoredDraftRecord;
}

function findRecordsAtRev(
  storage: DraftStorage & Pick<Storage, "key" | "length">,
  epoch: number,
  sessionId: string,
  rev: number,
): SameRevRecord[] {
  const prefix = `${CACHE_DRAFTS_RECORD_PREFIX}${epoch}.${encodeRecordSegment(sessionId)}.${rev}.`;
  const found: SameRevRecord[] = [];
  for (const key of snapshotStorageKeys(storage)) {
    if (!key.startsWith(prefix)) continue;
    const parsedKey = parseRecordKey(key);
    if (!parsedKey || parsedKey.rev !== rev || parsedKey.sessionId !== sessionId) continue;
    const raw = safeGetItem(storage, key);
    if (raw === null) continue;
    const record = parseRecordValue(parsedKey, raw);
    if (record) found.push({ key, record });
  }
  return found;
}

function cleanupLowerRecords(
  storage: DraftStorage & Pick<Storage, "key" | "length">,
  epoch: number,
  sessionId: string,
  keepRev: number,
): void {
  const prefix = `${CACHE_DRAFTS_RECORD_PREFIX}${epoch}.${encodeRecordSegment(sessionId)}.`;
  for (const key of snapshotStorageKeys(storage)) {
    if (!key.startsWith(prefix)) continue;
    const parsedKey = parseRecordKey(key);
    if (!parsedKey || parsedKey.epoch !== epoch || parsedKey.sessionId !== sessionId) continue;
    if (parsedKey.rev < keepRev) safeRemoveItem(storage, key);
  }
}

function writeDraftRecordNonEnumerable(
  storage: DraftStorage,
  request: DraftRecordWriteRequest,
): DraftRecordWriteResult {
  const epoch = request.epoch;
  const state = readNonEnumerableDraftState(storage);
  if (state && state.epoch > epoch) {
    return { ok: false, staleGeneration: true, state, record: state.records[request.sessionId], text: state.drafts[request.sessionId] ?? "" };
  }
  const current = state && state.epoch === epoch ? state.records[request.sessionId] : undefined;
  const currentToken = draftTokenOf(current);
  if (request.expected !== undefined && !draftTokenMatches(currentToken, request.expected)) {
    return { ok: false, conflict: true, record: current, text: current?.text ?? "" };
  }
  const baseDrafts = state && state.epoch === epoch ? { ...state.drafts } : {};
  if (request.text) baseDrafts[request.sessionId] = request.text;
  else delete baseDrafts[request.sessionId];
  if (!writeDraftsSnapshot(storage, { epoch, drafts: baseDrafts })) {
    return { ok: false, writeFailed: true, record: current, text: current?.text ?? "" };
  }
  // Non-enumerable custom storages keep snapshot semantics; revisions are
  // synthesized from the persisted text for token comparisons.
  const record: StoredDraftRecord = {
    epoch,
    sessionId: request.sessionId,
    rev: 0,
    writer: "",
    text: request.text,
  };
  return { ok: true, record, text: request.text };
}

export function writeDraftRecord(
  storage: DraftStorage | null | undefined,
  request: DraftRecordWriteRequest,
): DraftRecordWriteResult {
  if (!storage || !isValidDraftsEpoch(request.epoch)) {
    return { ok: false, writeFailed: true, text: "" };
  }
  if (!isEnumerableStorage(storage)) {
    return writeDraftRecordNonEnumerable(storage, request);
  }
  const epoch = request.epoch;
  let state = readEnumerableDraftState(storage);
  if (state && state.epoch > epoch) {
    return { ok: false, staleGeneration: true, state, record: state.records[request.sessionId], text: state.drafts[request.sessionId] ?? "" };
  }

  // Migrate legacy plain maps / old single-envelope v2 snapshots, or create
  // the generation marker, without touching per-chat records of this epoch.
  const markerRaw = safeGetItem(storage, generationKey(epoch));
  if (markerRaw === null || parseV2Envelope(markerRaw, epoch) === null) {
    const baselineDrafts = state && state.epoch === epoch ? { ...state.drafts } : {};
    const serializedMarker = JSON.stringify({
      v: DRAFTS_FORMAT_VERSION,
      epoch,
      drafts: baselineDrafts,
    });
    try {
      storage.setItem(generationKey(epoch), serializedMarker);
    } catch {
      return { ok: false, writeFailed: true, record: state?.records[request.sessionId], text: state?.drafts[request.sessionId] ?? "" };
    }
    safeRemoveItem(storage, DRAFT_LEGACY_KEY);
    state = readEnumerableDraftState(storage);
    if (state && state.epoch > epoch) {
      return { ok: false, staleGeneration: true, state, record: state.records[request.sessionId], text: state.drafts[request.sessionId] ?? "" };
    }
  }

  const current = state && state.epoch === epoch ? state.records[request.sessionId] : undefined;
  const currentToken = draftTokenOf(current);
  if (request.expected !== undefined && !draftTokenMatches(currentToken, request.expected)) {
    return { ok: false, conflict: true, record: current, text: current?.text ?? "" };
  }

  const writer = request.writer ?? newDraftWriterId();
  const record: StoredDraftRecord = {
    epoch,
    sessionId: request.sessionId,
    rev: (current?.rev ?? 0) + 1,
    writer,
    text: request.text,
  };
  const serialized = writeRecordSerialized(record);
  try {
    storage.setItem(recordKey(record), serialized);
  } catch {
    return { ok: false, writeFailed: true, record: current, text: current?.text ?? "" };
  }

  // A test/wrapper may defer the actual setItem; treat that as provisionally
  // accepted without deleting older records yet.
  if (safeGetItem(storage, recordKey(record)) !== serialized) {
    return { ok: true, record, text: record.text };
  }

  const sameRevPeers = findRecordsAtRev(storage, epoch, request.sessionId, record.rev).filter(
    (entry) => entry.record.writer !== record.writer,
  );
  if (sameRevPeers.length > 0 && request.preferPeerOnTie) {
    safeRemoveItem(storage, recordKey(record));
    const after = readEnumerableDraftState(storage);
    const winner = after && after.epoch === epoch ? after.records[request.sessionId] : current;
    return { ok: true, conflict: true, record: winner, text: winner?.text ?? "" };
  }

  cleanupLowerRecords(storage, epoch, request.sessionId, record.rev);
  // A fresh write at the current generation also sweeps stale entries left by
  // tabs that were frozen across a clear.
  cleanupDraftsBelowEpoch(storage, epoch);
  const after = readEnumerableDraftState(storage);
  const winner = after && after.epoch === epoch ? after.records[request.sessionId] : undefined;
  if (winner && !recordBeats(record, winner)) {
    return { ok: true, conflict: true, record: winner, text: winner.text };
  }
  return { ok: true, record: winner ?? record, text: (winner ?? record).text };
}

// ---------------------------------------------------------------------------
// Snapshot writer (legacy/tests/migration) and clear markers
// ---------------------------------------------------------------------------

export function writeDraftsSnapshot(
  storage: DraftStorage | null | undefined,
  snapshot: StoredDrafts,
): boolean {
  if (!storage || !isValidDraftsEpoch(snapshot.epoch)) return false;
  const epoch = snapshot.epoch;
  const cleanDrafts = extractStringDrafts(snapshot.drafts);
  const serialized = JSON.stringify({
    v: DRAFTS_FORMAT_VERSION,
    epoch,
    drafts: cleanDrafts,
  });

  const genKey = generationKey(epoch);

  if (isEnumerableStorage(storage)) {
    try {
      storage.setItem(genKey, serialized);
    } catch {
      // Storage can be full or blocked in private browsing; keep drafts in memory.
      return false;
    }

    safeRemoveItem(storage, DRAFT_LEGACY_KEY);

    for (const key of snapshotStorageKeys(storage)) {
      const keyEpoch = parseGenerationKeyEpoch(key);
      if (keyEpoch !== null) {
        if (keyEpoch < epoch) safeRemoveItem(storage, key);
        continue;
      }
      const parsedRecord = parseRecordKey(key);
      if (parsedRecord && parsedRecord.epoch <= epoch) {
        safeRemoveItem(storage, key);
      }
    }
    return true;
  }

  // Non-enumerable storage: persisted index is the sole source of truth for
  // discoverability across wrappers. Capture prior value so an index write
  // failure rolls back the generation key instead of leaving an invisible draft.
  const priorRaw = safeGetItem(storage, genKey);
  try {
    storage.setItem(genKey, serialized);
  } catch {
    return false;
  }

  const existingIndex = readNonEnumerableIndex(storage);
  const retainedSet = new Set<number>([epoch]);
  const lowerEpochs: number[] = [];
  for (const existingEpoch of existingIndex) {
    if (existingEpoch < epoch) {
      lowerEpochs.push(existingEpoch);
    } else {
      retainedSet.add(existingEpoch);
    }
  }
  const retainedEpochs = Array.from(retainedSet).sort((a, b) => a - b);

  try {
    storage.setItem(CACHE_DRAFTS_INDEX_KEY, JSON.stringify(retainedEpochs));
  } catch {
    if (priorRaw === null) {
      safeRemoveItem(storage, genKey);
    } else {
      try {
        storage.setItem(genKey, priorRaw);
      } catch {
        safeRemoveItem(storage, genKey);
      }
    }
    return false;
  }

  safeRemoveItem(storage, DRAFT_LEGACY_KEY);
  for (const lowerEpoch of lowerEpochs) {
    safeRemoveItem(storage, generationKey(lowerEpoch));
  }
  return true;
}

function cleanupDraftsBelowEpoch(
  storage: DraftStorage & Pick<Storage, "key" | "length">,
  epoch: number,
): void {
  for (const key of snapshotStorageKeys(storage)) {
    const keyEpoch = parseGenerationKeyEpoch(key);
    if (keyEpoch !== null) {
      if (keyEpoch < epoch) safeRemoveItem(storage, key);
      continue;
    }
    const parsedRecord = parseRecordKey(key);
    if (parsedRecord && parsedRecord.epoch < epoch) safeRemoveItem(storage, key);
  }
}

function commitDraftTombstone(
  storage: DraftStorage,
  epoch: number,
  fenceAlive: () => boolean,
): void {
  if (!isEnumerableStorage(storage)) {
    if (!fenceAlive()) throw new DraftLockLostError();
    const written = writeDraftsSnapshot(storage, { epoch, drafts: {} });
    const verified = readDraftState(storage);
    if (written && verified && verified.epoch >= epoch) return;
    clearAllDraftsStorage(storage);
    if (!writeDraftsSnapshot(storage, { epoch, drafts: {} })) {
      throw new Error("Failed to commit durable draft clear marker to browser storage.");
    }
    const retried = readDraftState(storage);
    if (!retried || retried.epoch < epoch) {
      throw new Error("Failed to commit durable draft clear marker to browser storage.");
    }
    return;
  }

  const marker = JSON.stringify({ v: DRAFTS_FORMAT_VERSION, epoch, drafts: {} });
  const writeMarker = (): boolean => {
    try {
      storage.setItem(generationKey(epoch), marker);
    } catch {
      return false;
    }
    return parseV2Envelope(safeGetItem(storage, generationKey(epoch)) ?? "", epoch) !== null;
  };

  if (!fenceAlive()) throw new DraftLockLostError();
  const current = readDraftState(storage);
  if (current && current.epoch > epoch) {
    throw new DraftLockLostError();
  }
  if (!writeMarker()) {
    // Quota or storage rejection prevented writing the new tombstone key.
    // Remove all existing draft keys to free space and wipe old drafts, then
    // retry the tombstone write.
    clearAllDraftsStorage(storage);
    if (!writeMarker()) {
      throw new Error("Failed to commit durable draft clear marker to browser storage.");
    }
  }
  if (!fenceAlive()) throw new DraftLockLostError();

  safeRemoveItem(storage, DRAFT_LEGACY_KEY);
  cleanupDraftsBelowEpoch(storage, epoch);
  const verified = readDraftState(storage);
  if (!verified || verified.epoch < epoch) {
    if (!fenceAlive()) throw new DraftLockLostError();
    // Require a durable generation marker before reporting a protected clear;
    // otherwise a paused lower-generation writer could later resurrect text.
    throw new Error("Failed to commit durable draft clear marker to browser storage.");
  }
}

export async function beginDraftClear(
  storage: DraftStorage | null | undefined,
  minEpoch = 0,
): Promise<number> {
  const safeMin = isValidDraftsEpoch(minEpoch) ? minEpoch : 0;
  for (let attempt = 0; attempt < MAX_DRAFT_CLEAR_ATTEMPTS; attempt += 1) {
    try {
      return await withDraftClearLock(storage, (fenceAlive) => {
        if (!fenceAlive()) throw new DraftLockLostError();
        const stored = readDraftState(storage);
        const base = Math.max(stored ? stored.epoch : 0, safeMin);
        const nextEpoch = nextDraftEpoch(base);
        if (!storage) return nextEpoch;
        commitDraftTombstone(storage, nextEpoch, fenceAlive);
        if (!fenceAlive()) throw new DraftLockLostError();
        return nextEpoch;
      });
    } catch (error) {
      if (error instanceof DraftLockLostError) continue;
      throw error;
    }
  }
  throw new Error("Could not acquire a stable draft clear lock.");
}

export function clearLegacyDraftsStorage(
  storage: DraftStorage | null | undefined,
): void {
  if (!storage) return;
  safeRemoveItem(storage, DRAFT_LEGACY_KEY);
}

export function clearAllDraftsStorage(storage: DraftStorage | null | undefined): void {
  if (!storage) return;
  safeRemoveItem(storage, DRAFT_LEGACY_KEY);
  if (isEnumerableStorage(storage)) {
    for (const key of snapshotStorageKeys(storage)) {
      if (
        key.startsWith(CACHE_DRAFTS_GENERATION_PREFIX) ||
        key.startsWith(CACHE_DRAFTS_RECORD_PREFIX)
      ) {
        safeRemoveItem(storage, key);
      }
    }
  } else {
    for (const epoch of readNonEnumerableIndex(storage)) {
      safeRemoveItem(storage, generationKey(epoch));
    }
    safeRemoveItem(storage, CACHE_DRAFTS_INDEX_KEY);
  }
}

export function hasStoredDraftGenerations(
  storage: DraftStorage | null | undefined,
): boolean {
  if (!storage) return false;

  if (isEnumerableStorage(storage)) {
    for (const key of snapshotStorageKeys(storage)) {
      if (key.startsWith(CACHE_DRAFTS_RECORD_PREFIX)) {
        const parsedKey = parseRecordKey(key);
        if (!parsedKey) continue;
        const raw = safeGetItem(storage, key);
        if (raw !== null && parseRecordValue(parsedKey, raw) !== null) return true;
        continue;
      }
      const keyEpoch = parseGenerationKeyEpoch(key);
      if (keyEpoch === null) continue;
      const raw = safeGetItem(storage, key);
      if (raw !== null && parseV2Envelope(raw, keyEpoch) !== null) return true;
    }
  } else {
    for (const epoch of readNonEnumerableIndex(storage)) {
      const raw = safeGetItem(storage, generationKey(epoch));
      if (raw !== null && parseV2Envelope(raw, epoch) !== null) return true;
    }
  }

  const legacyRaw = safeGetItem(storage, DRAFT_LEGACY_KEY);
  if (legacyRaw !== null && parseV2Envelope(legacyRaw) !== null) {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

function generateLockClaimId(): string {
  lockClaimCounter += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${crypto.randomUUID()}-${lockClaimCounter}`;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${lockClaimCounter}`;
}

export function newDraftWriterId(): string {
  lockClaimCounter += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `w-${crypto.randomUUID()}-${lockClaimCounter}`;
  }
  return `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${lockClaimCounter}`;
}

interface BakeryClaim {
  key: string;
  choosing: boolean;
  n: number;
  at: number;
}

function parseBakeryClaim(key: string, raw: string): BakeryClaim | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return null;
    if (
      typeof parsed.choosing === "boolean" &&
      typeof parsed.n === "number" &&
      Number.isInteger(parsed.n) &&
      parsed.n >= 0 &&
      typeof parsed.at === "number" &&
      Number.isFinite(parsed.at)
    ) {
      return { key, choosing: parsed.choosing, n: parsed.n, at: parsed.at };
    }
    return null;
  } catch {
    return null;
  }
}

function readBakeryClaims(
  storage: DraftStorage & Pick<Storage, "key" | "length">,
  now: number,
): BakeryClaim[] {
  const claims: BakeryClaim[] = [];
  for (const key of snapshotStorageKeys(storage)) {
    if (!key.startsWith(DRAFT_LOCK_CLAIM_PREFIX)) continue;
    const raw = safeGetItem(storage, key);
    if (raw === null) continue;
    const parsed = parseBakeryClaim(key, raw);
    if (!parsed) continue;
    if (now - parsed.at > DRAFT_LOCK_STALE_MS) {
      safeRemoveItem(storage, key);
      continue;
    }
    claims.push(parsed);
  }
  return claims;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function withStorageBakeryLock<T>(
  storage: DraftStorage & Pick<Storage, "key" | "length">,
  fn: (fenceAlive: () => boolean) => Promise<T> | T,
): Promise<T> {
  const myKey = `${DRAFT_LOCK_CLAIM_PREFIX}${generateLockClaimId()}`;
  let myTicket = 0;
  let myAt = Date.now();
  let claimPublished = false;

  const publishTicket = (): boolean => {
    myAt = Date.now();
    try {
      storage.setItem(myKey, JSON.stringify({ choosing: true, n: 0, at: myAt }));
    } catch {
      return false;
    }
    claimPublished = true;
    let maxN = 0;
    for (const claim of readBakeryClaims(storage, myAt)) {
      if (claim.key !== myKey && claim.n > maxN) {
        maxN = claim.n;
      }
    }
    myTicket = maxN + 1;
    myAt = Date.now();
    try {
      storage.setItem(
        myKey,
        JSON.stringify({ choosing: false, n: myTicket, at: myAt }),
      );
    } catch {
      safeRemoveItem(storage, myKey);
      claimPublished = false;
      return false;
    }
    if (safeGetItem(storage, myKey) === null) {
      // Storage silently dropped the write; avoid spinning forever.
      claimPublished = false;
      return false;
    }
    return true;
  };

  const fenceAlive = (): boolean => {
    if (!claimPublished) return false;
    const raw = safeGetItem(storage, myKey);
    if (raw === null) return false;
    const parsed = parseBakeryClaim(myKey, raw);
    return Boolean(parsed && !parsed.choosing && parsed.n === myTicket);
  };

  if (!publishTicket()) {
    // Storage cannot accept new lock claim keys (e.g. quota full or read-only);
    // run directly so beginDraftClear's quota recovery / error path executes.
    return await fn(() => true);
  }

  try {
    while (true) {
      const now = Date.now();
      const claims = readBakeryClaims(storage, now);
      if (!claims.some((claim) => claim.key === myKey)) {
        // Our claim expired or was evicted while this tab was frozen; re-enter
        // the doorway so we never enter the critical section with a stale ticket.
        if (!publishTicket()) {
          return await fn(() => true);
        }
        continue;
      }
      const blocked = claims.some(
        (other) =>
          other.key !== myKey &&
          (other.choosing ||
            (other.n > 0 &&
              (other.n < myTicket ||
                (other.n === myTicket && other.key < myKey)))),
      );
      if (!blocked) break;
      if (now - myAt >= DRAFT_LOCK_STALE_MS / 2) {
        myAt = now;
        try {
          storage.setItem(
            myKey,
            JSON.stringify({ choosing: false, n: myTicket, at: myAt }),
          );
        } catch {
          break;
        }
      }
      await delayMs(DRAFT_LOCK_POLL_MS);
    }

    return await fn(fenceAlive);
  } finally {
    if (claimPublished) {
      safeRemoveItem(storage, myKey);
    }
  }
}

async function withInProcessLock<T>(
  storage: DraftStorage | null | undefined,
  fn: () => Promise<T> | T,
): Promise<T> {
  const previous = readStorageLockTail(storage) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  writeStorageLockTail(storage, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (readStorageLockTail(storage) === tail) {
      writeStorageLockTail(storage, undefined);
    }
  }
}

async function withDraftClearLock<T>(
  storage: DraftStorage | null | undefined,
  fn: (fenceAlive: () => boolean) => Promise<T> | T,
): Promise<T> {
  const browserStorage = browserDraftStorage();
  const locks =
    typeof navigator !== "undefined" &&
    navigator.locks &&
    typeof navigator.locks.request === "function" &&
    storage != null &&
    browserStorage !== null &&
    storage === browserStorage
      ? navigator.locks
      : null;
  if (locks) {
    let entered = false;
    try {
      return await locks.request(
        DRAFT_CLEAR_LOCK_NAME,
        { mode: "exclusive" },
        async () => {
          entered = true;
          return await fn(() => true);
        },
      );
    } catch (error) {
      if (entered) throw error;
      // Web Locks unavailable (e.g. opaque origin / sandboxed context); fall back.
    }
  }
  return withInProcessLock(storage, () => {
    if (storage && isEnumerableStorage(storage)) {
      return withStorageBakeryLock(storage, fn);
    }
    return fn(() => true);
  });
}

export function browserDraftStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
