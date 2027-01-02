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
export const DRAFT_LOCK_CLAIM_PREFIX = "tinybot.drafts.lock.";
export const DRAFTS_FORMAT_VERSION = 2;

// Cap below 1e21 so String(epoch) always uses decimal digits (never scientific
// notation) and round-trips through generation key parsing.
const MAX_DRAFT_EPOCH_EXCLUSIVE = 1e21;
const DRAFT_CLEAR_LOCK_NAME = "tinybot.drafts.clear";
const DRAFT_LOCK_STALE_MS = 10_000;
const DRAFT_LOCK_POLL_MS = 5;

const LOCK_QUEUE_PROP_SYMBOL = Symbol.for("tinybot.draftStorage.lockQueue");
const LOCK_QUEUES_SYMBOL = Symbol.for("tinybot.draftStorage.lockQueues");
const NULL_STORAGE_KEY_SYMBOL = Symbol.for("tinybot.draftStorage.nullStorageKey");

let lockClaimCounter = 0;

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

function generateLockClaimId(): string {
  lockClaimCounter += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${crypto.randomUUID()}-${lockClaimCounter}`;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${lockClaimCounter}`;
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
  fn: () => Promise<T> | T,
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

  if (!publishTicket()) {
    // Storage cannot accept new lock claim keys (e.g. quota full or read-only);
    // run directly so beginDraftClear's quota recovery / error path executes.
    return await fn();
  }

  try {
    while (true) {
      const now = Date.now();
      const claims = readBakeryClaims(storage, now);
      if (!claims.some((claim) => claim.key === myKey)) {
        // Our claim expired or was evicted while this tab was frozen; re-enter
        // the doorway so we never enter the critical section with a stale ticket.
        if (!publishTicket()) {
          break;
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

    return await fn();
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
  return withInProcessLock(storage, () => {
    if (storage && isEnumerableStorage(storage)) {
      return withStorageBakeryLock(storage, fn);
    }
    return fn();
  });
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
    for (const epoch of readNonEnumerableIndex(storage)) {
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
    for (const epoch of readNonEnumerableIndex(storage)) {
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

  const genKey = generationKey(epoch);

  if (isEnumerableStorage(storage)) {
    // Write the generation-isolated key first without any read-before-write guard.
    try {
      storage.setItem(genKey, serialized);
    } catch {
      // Storage can be full or blocked in private browsing; keep drafts in memory.
      return false;
    }

    safeRemoveItem(storage, DRAFT_LEGACY_KEY);

    const keys = snapshotStorageKeys(storage);
    for (const key of keys) {
      const keyEpoch = parseGenerationKeyEpoch(key);
      if (keyEpoch !== null && keyEpoch < epoch) {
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

    // Require a durable generation marker before reporting a protected clear;
    // otherwise a paused lower-generation writer could later resurrect text.
    throw new Error("Failed to commit durable draft clear marker to browser storage.");
  });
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
    const keys = snapshotStorageKeys(storage);
    for (const key of keys) {
      if (key.startsWith(CACHE_DRAFTS_GENERATION_PREFIX)) {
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
