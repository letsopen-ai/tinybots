/**
 * Generation-isolated browser storage for unsent composer drafts.
 *
 * Each clear with `includeDrafts: true` advances a draft-specific generation
 * epoch and writes an empty tombstone under `tinybot.drafts.v2.<epoch>`.
 * Because every generation occupies its own storage key, a stale tab that
 * writes before receiving a clear broadcast (or completes a pending write after
 * a clear) only writes to its own lower-generation key and can never overwrite
 * or delete a newer generation.
 */

// Kept from the pre-rebrand build so unsent drafts survive the upgrade. This is
// a local browser key, not a brand surface.
export const DRAFT_LEGACY_KEY = "tinybot.drafts.v1";
export const CACHE_DRAFTS_GENERATION_PREFIX = "tinybot.drafts.v2.";
export const CACHE_DRAFTS_INDEX_KEY = "tinybot.drafts.v2.index";
export const DRAFTS_FORMAT_VERSION = 2;

// Cap below 1e21 so String(epoch) always uses decimal digits (never scientific
// notation) and round-trips through generation key parsing.
const MAX_DRAFT_EPOCH_EXCLUSIVE = 1e21;
const DRAFT_CLEAR_LOCK_NAME = "tinybot.drafts.clear";

const LOCK_QUEUES_SYMBOL = Symbol.for("tinybot.draftStorage.lockQueues");
const NULL_STORAGE_KEY_SYMBOL = Symbol.for("tinybot.draftStorage.nullStorageKey");
const NON_ENUM_TABLE_SYMBOL = Symbol.for("tinybot.draftStorage.nonEnumerableGenerations");

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> &
  Partial<Pick<Storage, "key" | "length">>;

export interface StoredDrafts {
  epoch: number;
  drafts: Record<string, string>;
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

function getNonEnumerableTable(): WeakMap<object, Set<number>> {
  const g = globalThis as Record<symbol, unknown>;
  let table = g[NON_ENUM_TABLE_SYMBOL] as WeakMap<object, Set<number>> | undefined;
  if (!table) {
    table = new WeakMap<object, Set<number>>();
    g[NON_ENUM_TABLE_SYMBOL] = table;
  }
  return table;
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

function collectNonEnumerableEpochs(storage: DraftStorage): Set<number> {
  const epochs = new Set<number>(readNonEnumerableIndex(storage));
  const tracked = getNonEnumerableTable().get(storage);
  if (tracked) {
    for (const epoch of tracked) {
      epochs.add(epoch);
    }
  }
  return epochs;
}

async function withInProcessLock<T>(
  storage: DraftStorage | null | undefined,
  fn: () => Promise<T> | T,
): Promise<T> {
  const queues = getLockQueues();
  const key: object = storage ?? getNullStorageKey();
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  queues.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(key) === tail) {
      queues.delete(key);
    }
  }
}

async function withDraftClearLock<T>(
  storage: DraftStorage | null | undefined,
  fn: () => Promise<T> | T,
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
          return await fn();
        },
      );
    } catch (error) {
      if (entered) throw error;
      // Web Locks unavailable (e.g. opaque origin / sandboxed context); fall back.
    }
  }
  return withInProcessLock(storage, fn);
}

export function browserDraftStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function hasStoredDraftGenerations(
  storage: DraftStorage | null | undefined,
): boolean {
  if (!storage) return false;

  if (isEnumerableStorage(storage)) {
    const keys = snapshotStorageKeys(storage);
    for (const key of keys) {
      const keyEpoch = parseGenerationKeyEpoch(key);
      if (keyEpoch === null) continue;
      const raw = safeGetItem(storage, key);
      if (raw !== null && parseV2Envelope(raw, keyEpoch) !== null) {
        return true;
      }
    }
  } else {
    for (const epoch of collectNonEnumerableEpochs(storage)) {
      const raw = safeGetItem(storage, generationKey(epoch));
      if (raw !== null && parseV2Envelope(raw, epoch) !== null) {
        return true;
      }
    }
  }

  const legacyRaw = safeGetItem(storage, DRAFT_LEGACY_KEY);
  if (legacyRaw !== null && parseV2Envelope(legacyRaw) !== null) {
    return true;
  }

  return false;
}

export function readDraftsSnapshot(
  storage: DraftStorage | null | undefined,
): StoredDrafts | null {
  if (!storage) return null;

  let best: StoredDrafts | null = null;

  if (isEnumerableStorage(storage)) {
    const keys = snapshotStorageKeys(storage);
    for (const key of keys) {
      const keyEpoch = parseGenerationKeyEpoch(key);
      if (keyEpoch === null) continue;
      if (best && keyEpoch <= best.epoch) continue;
      const raw = safeGetItem(storage, key);
      if (raw === null) continue;
      const parsed = parseV2Envelope(raw, keyEpoch);
      if (parsed && (!best || parsed.epoch > best.epoch)) {
        best = parsed;
      }
    }
  } else {
    for (const epoch of collectNonEnumerableEpochs(storage)) {
      if (best && epoch <= best.epoch) continue;
      const raw = safeGetItem(storage, generationKey(epoch));
      if (raw === null) continue;
      const parsed = parseV2Envelope(raw, epoch);
      if (parsed && (!best || parsed.epoch > best.epoch)) {
        best = parsed;
      }
    }
  }

  if (best) return best;

  const legacyRaw = safeGetItem(storage, DRAFT_LEGACY_KEY);
  if (legacyRaw === null) return null;
  return parseLegacyBaseValue(legacyRaw);
}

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

  // Write the generation-isolated key first without any read-before-write guard.
  try {
    storage.setItem(generationKey(epoch), serialized);
  } catch {
    // Storage can be full or blocked in private browsing; keep drafts in memory.
    return false;
  }

  safeRemoveItem(storage, DRAFT_LEGACY_KEY);

  if (isEnumerableStorage(storage)) {
    const keys = snapshotStorageKeys(storage);
    for (const key of keys) {
      const keyEpoch = parseGenerationKeyEpoch(key);
      if (keyEpoch !== null && keyEpoch < epoch) {
        safeRemoveItem(storage, key);
      }
    }
  } else {
    const nonEnumTable = getNonEnumerableTable();
    let tracked = nonEnumTable.get(storage);
    if (!tracked) {
      tracked = new Set<number>();
      nonEnumTable.set(storage, tracked);
    }
    const knownEpochs = new Set<number>([
      ...readNonEnumerableIndex(storage),
      ...tracked,
      epoch,
    ]);
    const retainedEpochs: number[] = [];
    for (const existingEpoch of knownEpochs) {
      if (existingEpoch < epoch) {
        tracked.delete(existingEpoch);
        safeRemoveItem(storage, generationKey(existingEpoch));
      } else {
        retainedEpochs.push(existingEpoch);
      }
    }
    tracked.add(epoch);
    retainedEpochs.sort((a, b) => a - b);
    try {
      storage.setItem(CACHE_DRAFTS_INDEX_KEY, JSON.stringify(retainedEpochs));
    } catch {
      // Best-effort index persistence; in-process tracking still retains epoch.
    }
  }

  return true;
}

function hasCommittedDraftClear(
  storage: DraftStorage,
  expectedEpoch: number,
): boolean {
  const verified = readDraftsSnapshot(storage);
  if (!verified) return false;
  // Our tombstone is present, or a concurrent writer already committed a
  // same/newer generation after it. In both cases no older drafts remain (a
  // successful write removes lower generations) and newer data must survive.
  return verified.epoch >= expectedEpoch;
}

export async function beginDraftClear(
  storage: DraftStorage | null | undefined,
  minEpoch = 0,
): Promise<number> {
  return withDraftClearLock(storage, () => {
    const stored = readDraftsSnapshot(storage);
    const safeMin = isValidDraftsEpoch(minEpoch) ? minEpoch : 0;
    const base = Math.max(stored ? stored.epoch : 0, safeMin);
    const nextEpoch = nextDraftEpoch(base);
    if (!storage) return nextEpoch;

    writeDraftsSnapshot(storage, { epoch: nextEpoch, drafts: {} });
    if (hasCommittedDraftClear(storage, nextEpoch)) {
      return nextEpoch;
    }

    // Quota or storage rejection prevented writing the new tombstone key.
    // Remove all existing draft keys to free space and wipe old drafts, then
    // retry the tombstone write.
    clearAllDraftsStorage(storage);
    writeDraftsSnapshot(storage, { epoch: nextEpoch, drafts: {} });
    if (hasCommittedDraftClear(storage, nextEpoch)) {
      return nextEpoch;
    }

    const remaining = readDraftsSnapshot(storage);
    if (remaining && remaining.epoch >= nextEpoch) {
      // A concurrent newer-generation writer landed after the fallback; keep it.
      return nextEpoch;
    }
    if (remaining && Object.keys(remaining.drafts).length > 0) {
      throw new Error("Failed to clear stored drafts from browser storage.");
    }
    return nextEpoch;
  });
}

export function clearAllDraftsStorage(storage: DraftStorage | null | undefined): void {
  if (!storage) return;
  safeRemoveItem(storage, DRAFT_LEGACY_KEY);
  if (isEnumerableStorage(storage)) {
    const keys = snapshotStorageKeys(storage);
    for (const key of keys) {
      if (key.startsWith(CACHE_DRAFTS_GENERATION_PREFIX)) {
        safeRemoveItem(storage, key);
      }
    }
  } else {
    const tracked = getNonEnumerableTable().get(storage);
    for (const epoch of collectNonEnumerableEpochs(storage)) {
      safeRemoveItem(storage, generationKey(epoch));
    }
    safeRemoveItem(storage, CACHE_DRAFTS_INDEX_KEY);
    tracked?.clear();
  }
}
