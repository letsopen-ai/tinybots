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
export const DRAFTS_FORMAT_VERSION = 2;

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> &
  Partial<Pick<Storage, "key" | "length">>;

export interface StoredDrafts {
  epoch: number;
  drafts: Record<string, string>;
}

const nonEnumerableGenerations = new WeakMap<object, Map<number, StoredDrafts>>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isValidDraftsEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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
  return isValidDraftsEpoch(epoch) ? epoch : null;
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

export function browserDraftStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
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
    const table = nonEnumerableGenerations.get(storage);
    if (table) {
      for (const epoch of table.keys()) {
        if (best && epoch <= best.epoch) continue;
        const raw = safeGetItem(storage, generationKey(epoch));
        if (raw === null) continue;
        const parsed = parseV2Envelope(raw, epoch);
        if (parsed && (!best || parsed.epoch > best.epoch)) {
          best = parsed;
        }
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
): void {
  if (!storage || !isValidDraftsEpoch(snapshot.epoch)) return;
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
    return;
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
    let table = nonEnumerableGenerations.get(storage);
    if (!table) {
      table = new Map<number, StoredDrafts>();
      nonEnumerableGenerations.set(storage, table);
    }
    table.set(epoch, { epoch, drafts: { ...cleanDrafts } });
    for (const existingEpoch of [...table.keys()]) {
      if (existingEpoch < epoch) {
        table.delete(existingEpoch);
        safeRemoveItem(storage, generationKey(existingEpoch));
      }
    }
  }
}

export function beginDraftClear(
  storage: DraftStorage | null | undefined,
  minEpoch = 0,
): number {
  const stored = readDraftsSnapshot(storage);
  const safeMin = isValidDraftsEpoch(minEpoch) ? minEpoch : 0;
  const base = Math.max(stored ? stored.epoch : 0, safeMin);
  const nextEpoch = base >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : base + 1;
  writeDraftsSnapshot(storage, { epoch: nextEpoch, drafts: {} });
  return nextEpoch;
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
    const table = nonEnumerableGenerations.get(storage);
    if (table) {
      for (const epoch of [...table.keys()]) {
        safeRemoveItem(storage, generationKey(epoch));
      }
      table.clear();
    }
  }
}
