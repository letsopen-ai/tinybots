/**
 * Rebuildable, read-only chat cache for the web app (desktop + mobile PWA).
 *
 * IndexedDB `tinybots-cache-v1` v1 is independent of the approval key store
 * and never holds credentials, pending actions, run state or live overlays.
 * Every operation is best-effort: private mode, blocked storage, quota or
 * corrupt records degrade to a cache miss and the app uses the network path.
 */
import type { Spec } from "@json-render/core";
import {
  validateReplyPayload,
  type ApiAttachment,
  type ApiImage,
  type ApiMessage,
  type ApiSession,
  type ArtifactKind,
  type SessionKind,
} from "@tinybots/protocol";
import {
  addVerifiedWindow,
  mergeHistoryWindow,
  type CachedHistoryWindow,
} from "./history-window";
import {
  beginDraftClear,
  browserDraftStorage,
  DRAFT_LEGACY_KEY,
  type DraftStorage,
} from "./draft-storage";

export const CACHE_DB_NAME = "tinybots-cache-v1";
const CACHE_DB_VERSION = 1;
/** Schema version of the meta.scope record. */
const CACHE_SCHEMA_VERSION = 1;
/**
 * History record schema version. v3 (P1-3 paging) adds verified windows and
 * per-message `unverified` flags on top of the v2 whitelist projection
 * (F363-1 removed `blocks[].raw`). Older records — pre-fix v1 snapshots that
 * may still contain raw block text, and v2 records without windows — are
 * rejected by validation and actively purged from IndexedDB.
 */
export const CACHE_HISTORY_SCHEMA_VERSION = 3;
const META_SCOPE = "scope";
const META_STATUS = "status";
const UI_KEY = "ui";
const STORES = ["meta", "ui", "bots", "sessions", "histories"] as const;
type CacheStoreName = (typeof STORES)[number];
const IDB_TIMEOUT_MS = 2000;
const WRITE_TIMEOUT_MS = 4000;
const SCOPE_COOKIE = "tinybots_cache_scope";
const EPOCH_KEY = "tinybots.cache.epoch";
const ENABLED_KEY = "tinybots.cache.enabled";
const CHANNEL_NAME = "tinybots-cache";
const MB = 1024 * 1024;

/** Whitelisted bot display fields. Never a full Bot record. */
export interface CachedBot {
  id: string;
  name: string;
  role: string;
  personality: string;
  glyph: string;
  theme: string;
}

/** Only ordinary chat session metadata; work sessions are never stored. */
export interface CachedSession {
  id: string;
  botId: string;
  title: string;
  kind?: "chat";
  archivedAt: number | null;
  lastOpenedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface CachedImage {
  id: string;
  mimeType: string;
  width: number;
  height: number;
  caption?: string;
  source: string;
  sourceLabel: string;
  createdAt: number;
  removed?: true;
}

/** Whitelisted cached reply block. Drops `broken.raw`, artifact content, and unknown block types/fields. */
export type CachedReplyBlock =
  | { id: string; type: "text"; markdown: string }
  | { id: string; type: "ui"; spec: Spec; repaired?: boolean }
  | {
      id: string;
      type: "artifact";
      artifactId: string;
      title: string;
      kind: ArtifactKind;
      height?: number;
    }
  | { id: string; type: "broken"; reason: string; source?: "artifact" };

export interface CachedMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  blocks?: CachedReplyBlock[];
  rich?: Spec;
  via?: "button" | "form";
  images?: CachedImage[];
  attachments?: ApiAttachment[];
  createdAt: number;
  runId?: string;
  usage?: ApiMessage["usage"];
  toolUse?: ApiMessage["toolUse"];
  outcome?: ApiMessage["outcome"];
  /** Retained from an earlier copy; not confirmed by an authoritative window. */
  unverified?: true;
}

export interface CachedHistory {
  sessionId: string;
  botId: string;
  schemaVersion: typeof CACHE_HISTORY_SCHEMA_VERSION;
  title: string;
  lastOpenedAt: number;
  /** Snapshot of the newest authoritative window reconciled into this record. */
  snapshotSeq: number;
  /**
   * Highest persistent event high watermark this record has been reconciled
   * against (a window response or a confirmed live update). Used to order
   * writes, not as a claim that every message is current.
   */
  coveredSeq: number;
  cachedAt: number;
  truncated: boolean;
  approxBytes: number;
  messages: CachedMessage[];
  /**
   * Authoritative windows that confirmed the messages currently inside them,
   * oldest first. Messages outside every window are kept cache copies that
   * were not verified (and carry `unverified: true` when they must be marked).
   */
  windows: CachedHistoryWindow[];
}

interface CacheScopeMeta {
  schemaVersion: 1;
  scopeKey: string;
  hintVersion: 1;
  createdAt: number;
  updatedAt: number;
}

interface CacheStatusMeta {
  lastSyncAt: number | null;
  lastAttemptAt: number | null;
  approxBytes: number;
  lastError: string | null;
}

interface CacheUiRecord {
  id: "ui";
  activeBotId: string;
  openSessionByBot: Record<string, string>;
  updatedAt: number;
}

export interface CachePreview {
  scopeKey: string;
  activeBotId: string;
  openSessionByBot: Record<string, string>;
  bots: CachedBot[];
  sessions: CachedSession[];
  activeHistory: CachedHistory | null;
}

export interface LocalCacheStatus {
  enabled: boolean;
  available: boolean;
  suspended: boolean;
  reason: string | null;
  approxBytes: number;
  histories: number;
  messages: number;
  lastSyncAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
}

export type CacheControlMessage =
  | { type: "cleared"; reason: string; includeDrafts?: boolean; epoch?: number; draftsEpoch?: number }
  | { type: "suspended"; reason: string; includeDrafts?: boolean; epoch?: number; draftsEpoch?: number }
  | { type: "scope-changed"; reason: string };

export interface CacheRefreshBot extends CachedBot {}
export interface CacheRefreshInput {
  scopeKey: string;
  activeBotId: string;
  openSessionByBot: Record<string, string>;
  bots: CacheRefreshBot[];
  sessions: Array<CacheRefreshSession>;
  activeHistory?: CacheHistoryInput | null;
  now?: number;
}
export interface CacheRefreshSession extends Omit<CachedSession, "archivedAt"> {
  archivedAt?: number | null;
}
export interface CacheHistoryInput {
  botId: string;
  sessionId: string;
  title: string;
  lastOpenedAt: number;
  snapshotSeq?: number;
  coveredSeq: number;
  messages: CachedMessage[];
  cachedAt?: number;
  truncated?: boolean;
  archivedAt?: number | null;
  /**
   * Opt-in: only an authoritative latest snapshot (initial/full refresh, or a
   * latest history read known not to lag live state) may start a new
   * local-cache generation when its snapshot watermark is lower than the
   * stored record's `coveredSeq` (e.g. after a server rollback while the page
   * was closed). Ignored for older (`before`) pages.
   */
  authoritativeSnapshot?: boolean;
  /**
   * Present for an authoritative paged response: `messages` are only the
   * messages of this window and are merged into the stored copy by replacing
   * the covered interval. Absent for a complete canonical list (legacy full
   * snapshot or live-confirmed state), which replaces the stored messages.
   */
  window?: {
    oldestCursor: string | null;
    newestCursor: string | null;
    /** Server's hasOlder: false proves nothing older exists, so stale older copies are dropped. */
    hasOlder?: boolean;
    /**
     * `"older"` marks a historical `before` page that only verifies its own
     * interval: it preserves the record's existing `coveredSeq` and
     * `snapshotSeq`, and never creates a tail-less record when none exists.
     */
    coverage?: "latest" | "older";
  } | null;
}

// ---------------------------------------------------------------------------
// Small platform helpers
// ---------------------------------------------------------------------------

function idbFactory(): IDBFactory | null {
  try {
    return typeof indexedDB === "undefined" || !indexedDB ? null : indexedDB;
  } catch {
    return null;
  }
}

function localGet(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function localSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // Storage may be full or blocked; cache degradation covers it.
  }
}

function localRemove(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    // Ignore.
  }
}

const encoder = new TextEncoder();
function approxSize(value: unknown): number {
  try {
    return encoder.encode(JSON.stringify(value)).byteLength;
  } catch {
    return 0;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isMobileClient(): boolean {
  try {
    const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
    if (typeof matchMedia === "function" && matchMedia("(max-width: 800px)").matches) return true;
  } catch {
    // Fall through to the conservative desktop budgets.
  }
  return false;
}

let budgetOverride: { globalBytes: number; sessionBytes: number } | null = null;

export function cacheBudgets(): { globalBytes: number; sessionBytes: number } {
  if (budgetOverride) return budgetOverride;
  return isMobileClient()
    ? { globalBytes: 32 * MB, sessionBytes: 2 * MB }
    : { globalBytes: 64 * MB, sessionBytes: 4 * MB };
}

export function setCacheBudgetsForTests(override: { globalBytes: number; sessionBytes: number } | null): void {
  budgetOverride = override;
}

// ---------------------------------------------------------------------------
// Feature switch, epoch, suspension and cross-tab control
// ---------------------------------------------------------------------------

let memoryEpoch = 0;
let suspendedReason: string | null = null;
let unavailableReason: string | null = null;
let legacyHistoriesChecked = false;
const botHistoryEpoch = new Map<string, number>();
const controlListeners = new Set<(message: CacheControlMessage) => void>();
let channel: BroadcastChannel | null | undefined;

function controlChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  try {
    channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL_NAME);
    if (channel) {
      channel.onmessage = (event) => {
        const message = event.data as CacheControlMessage | null;
        if (!message || typeof message !== "object") return;
        if (message.type === "cleared" || message.type === "suspended" || message.type === "scope-changed") {
          if (message.type !== "scope-changed" || message.reason === "miss") {
            suspendedReason = message.reason || message.type;
          }
          for (const listener of controlListeners) {
            try {
              listener(message);
            } catch {
              // A listener must not break other tabs.
            }
          }
        }
      };
    }
  } catch {
    channel = null;
  }
  return channel;
 }

function announce(message: CacheControlMessage): void {
  try {
    controlChannel()?.postMessage(message);
  } catch {
    // Cross-tab notifications are best effort.
  }
}

function notifyLocal(message: CacheControlMessage): void {
  for (const listener of controlListeners) {
    try {
      listener(message);
    } catch {
      // Ignore listener failures.
    }
  }
}

export function onCacheControl(listener: (message: CacheControlMessage) => void): () => void {
  controlChannel();
  controlListeners.add(listener);
  return () => controlListeners.delete(listener);
}

export function cacheFeatureEnabled(): boolean {
  return localGet(ENABLED_KEY) !== "0";
}

export function setLocalCacheEnabled(enabled: boolean): void {
  if (enabled) localRemove(ENABLED_KEY);
  else localSet(ENABLED_KEY, "0");
}

export function getCacheEpoch(): number {
  const raw = Number(localGet(EPOCH_KEY) ?? "0");
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : memoryEpoch;
}

function bumpCacheEpoch(): number {
  const next = Math.max(getCacheEpoch(), memoryEpoch) + 1;
  memoryEpoch = next;
  localSet(EPOCH_KEY, String(next));
  return next;
}

export function cacheSuspendedReason(): string | null {
  return suspendedReason;
}

export function cacheUnavailableReason(): string | null {
  return unavailableReason;
}

export function suspendLocalCache(reason: string): void {
  if (suspendedReason === null) suspendedReason = reason;
}

/** Resumes cache writes on this page when the user explicitly turns cache back on. */
export function resumeLocalCache(): void {
  suspendedReason = null;
  memoryEpoch = getCacheEpoch();
}

/** Only a fresh page (module instance) may resume after a suspension. */
export function resumeLocalCacheForTests(): void {
  suspendedReason = null;
  unavailableReason = null;
  memoryEpoch = getCacheEpoch();
}

export function resetLocalCacheForTests(): void {
  try {
    channel?.close();
  } catch {
    // Ignore.
  }
  channel = undefined;
  dbPromise = null;
  suspendedReason = null;
  unavailableReason = null;
  legacyHistoriesChecked = false;
  budgetOverride = null;
  botHistoryEpoch.clear();
  controlListeners.clear();
  queue = Promise.resolve();
  memoryEpoch = getCacheEpoch();
}

function canWrite(epoch: number): boolean {
  return (
    cacheFeatureEnabled() &&
    suspendedReason === null &&
    unavailableReason === null &&
    getCacheEpoch() === epoch
  );
}

// ---------------------------------------------------------------------------
// Scope hint cookie (JS-readable, non-secret, host-only)
// ---------------------------------------------------------------------------

export function readCacheScopeHint(): string | null {
  try {
    if (typeof document === "undefined" || !document.cookie) return null;
    for (const part of document.cookie.split(";")) {
      const [rawName, ...rest] = part.trim().split("=");
      if (rawName !== SCOPE_COOKIE) continue;
      const value = decodeURIComponent(rest.join("="));
      return value.length > 0 ? value : null;
    }
  } catch {
    // Ignore malformed cookies.
  }
  return null;
}

export function writeCacheScopeHint(scopeKey: string): void {
  try {
    if (typeof document === "undefined") return;
    const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${SCOPE_COOKIE}=${encodeURIComponent(scopeKey)}; Path=/; Max-Age=2592000${secure}; SameSite=Strict`;
  } catch {
    // Ignore.
  }
}

export function clearCacheScopeHint(): void {
  try {
    if (typeof document === "undefined") return;
    const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${SCOPE_COOKIE}=; Path=/; Max-Age=0${secure}; SameSite=Strict`;
  } catch {
    // Ignore.
  }
}

// ---------------------------------------------------------------------------
// IndexedDB plumbing
// ---------------------------------------------------------------------------

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const factory = idbFactory();
    if (!factory) {
      unavailableReason = "unavailable";
      reject(new Error("IndexedDB is not available."));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(CACHE_DB_NAME, CACHE_DB_VERSION);
    } catch (error) {
      unavailableReason = "open_failed";
      reject(error);
      return;
    }
    let settled = false;
    const finish = (db: IDBDatabase | null, error?: unknown) => {
      if (settled) {
        if (db) {
          try {
            db.close();
          } catch {
            // Already closed.
          }
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (db) resolve(db);
      else {
        unavailableReason = "open_failed";
        reject(error instanceof Error ? error : new Error("IndexedDB could not be opened."));
      }
    };
    const timer = setTimeout(() => finish(null), IDB_TIMEOUT_MS);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
      if (!db.objectStoreNames.contains("ui")) db.createObjectStore("ui");
      if (!db.objectStoreNames.contains("bots")) db.createObjectStore("bots", { keyPath: "id" });
      if (!db.objectStoreNames.contains("sessions")) {
        const sessions = db.createObjectStore("sessions", { keyPath: "id" });
        try {
          sessions.createIndex("botId", "botId", { unique: false });
        } catch {
          // The fake or an unusual browser may not implement indexes; reads use getAll.
        }
      }
      if (!db.objectStoreNames.contains("histories")) {
        db.createObjectStore("histories", { keyPath: "sessionId" });
      }
    };
    request.onblocked = () => finish(null);
    request.onerror = () => finish(null, request.error ?? undefined);
    request.onsuccess = () => finish(request.result);
  });
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

async function withTx<T>(
  stores: CacheStoreName | CacheStoreName[],
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction) => Promise<T>,
  timeoutMs = IDB_TIMEOUT_MS,
): Promise<T> {
  const db = await withTimeout(openDb(), IDB_TIMEOUT_MS, "IndexedDB open timeout");
  const tx = db.transaction(stores as string | string[], mode);
  const done = txDone(tx);
  // Prevent unhandled rejection when work(tx) rejects before done is awaited.
  done.catch(() => undefined);
  const value = await withTimeout(work(tx), timeoutMs, "IndexedDB timeout");
  await withTimeout(done, timeoutMs, "IndexedDB commit timeout");
  return value;
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const message = (error as { message?: unknown }).message;
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    (typeof message === "string" && /quota/i.test(message))
  );
}

function errorReason(error: unknown): string {
  if (isQuotaError(error)) return "quota";
  if (error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string") {
    return `write_failed:${(error as { name: string }).name}`;
  }
  return "write_failed";
}

// ---------------------------------------------------------------------------
// Serialization + cross-tab lock
// ---------------------------------------------------------------------------

let queue: Promise<void> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function withWebLock<T>(task: () => Promise<T>): Promise<T> {
  try {
    const locks = (navigator as unknown as { locks?: LockManager }).locks;
    if (locks && typeof locks.request === "function" && typeof navigator !== "undefined") {
      return locks.request("tinybots-cache-write", async () => task()) as Promise<T>;
    }
  } catch {
    // Fall back to the transaction's own serialization.
  }
  return task();
}

function serialWrite<T>(task: () => Promise<T>): Promise<T> {
  return enqueue(() => withWebLock(task));
}

// ---------------------------------------------------------------------------
// Whitelist projections
// ---------------------------------------------------------------------------

function stringField(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function finiteField(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function projectCachedBot(bot: {
  id?: unknown;
  name?: unknown;
  role?: unknown;
  personality?: unknown;
  glyph?: unknown;
  theme?: unknown;
}): CachedBot | null {
  if (typeof bot.id !== "string" || !bot.id) return null;
  return {
    id: bot.id,
    name: stringField(bot.name, "Assistant"),
    role: stringField(bot.role),
    personality: stringField(bot.personality),
    glyph: stringField(bot.glyph, "spark"),
    theme: stringField(bot.theme, "apricot"),
  };
}

export function projectCachedSession(session: ApiSession): CachedSession | null {
  if (session.kind === "work") return null;
  if (typeof session.id !== "string" || typeof session.botId !== "string") return null;
  const kind: SessionKind | undefined = session.kind;
  if (kind !== undefined && kind !== "chat") return null;
  return {
    id: session.id,
    botId: session.botId,
    title: stringField(session.title, "Chat"),
    ...(kind === "chat" ? { kind: "chat" as const } : {}),
    archivedAt:
      typeof session.archivedAt === "number" && Number.isFinite(session.archivedAt)
        ? session.archivedAt
        : null,
    lastOpenedAt: finiteField(session.lastOpenedAt),
    createdAt: finiteField(session.createdAt),
    updatedAt: finiteField(session.updatedAt),
  };
}

function projectImages(images: ApiImage[] | undefined): CachedImage[] | undefined {
  if (!Array.isArray(images) || images.length === 0) return undefined;
  return images.map((image) => ({
    id: image.id,
    mimeType: image.mimeType,
    width: image.width,
    height: image.height,
    ...(typeof image.caption === "string" ? { caption: image.caption } : {}),
    source: image.source,
    sourceLabel: image.sourceLabel,
    createdAt: image.createdAt,
    ...(image.removed ? { removed: true as const } : {}),
  }));
}

function projectAttachments(attachments: ApiAttachment[] | undefined): ApiAttachment[] | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
  return attachments.map((attachment) => ({
    id: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    size: attachment.size,
    kind: attachment.kind,
    ...(attachment.width !== undefined ? { width: attachment.width } : {}),
    ...(attachment.height !== undefined ? { height: attachment.height } : {}),
    createdAt: attachment.createdAt,
  }));
}

function projectCachedRich(rich: unknown): Spec | undefined {
  if (rich === undefined || rich === null) return undefined;
  // Legacy `rich` is only ever a single validated json-render card Spec; reject raw/unvetted payloads.
  if (typeof rich !== "object" || Array.isArray(rich)) return undefined;
  const validation = validateReplyPayload(rich, { repair: true });
  if (!validation.ok) return undefined;
  return cloneJson(validation.spec);
}

function projectCachedBlocks(blocks: unknown): CachedReplyBlock[] | undefined {
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined;
  const projected: CachedReplyBlock[] = [];
  for (const candidate of blocks) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const block = candidate as Record<string, unknown>;
    const id = typeof block.id === "string" && block.id.length > 0 ? block.id : null;
    const type = typeof block.type === "string" ? block.type : null;
    if (!id || !type) continue;
    if (type === "text") {
      if (typeof block.markdown !== "string") continue;
      projected.push({ id, type: "text", markdown: block.markdown });
    } else if (type === "ui") {
      const spec = projectCachedRich(block.spec);
      if (!spec) continue;
      projected.push({
        id,
        type: "ui",
        spec,
        ...(block.repaired === true ? { repaired: true } : {}),
      });
    } else if (type === "artifact") {
      const artifactId = typeof block.artifactId === "string" ? block.artifactId : null;
      const title = typeof block.title === "string" ? block.title : null;
      const kind = block.kind === "html" || block.kind === "mermaid" ? block.kind : null;
      if (!artifactId || title === null || !kind) continue;
      const height =
        typeof block.height === "number" && Number.isFinite(block.height) ? block.height : undefined;
      projected.push({
        id,
        type: "artifact",
        artifactId,
        title,
        kind,
        ...(height !== undefined ? { height } : {}),
      });
    } else if (type === "broken") {
      // Drop `raw` (unrendered model fence up to 64 KB) just like `richFallback.raw`.
      projected.push({
        id,
        type: "broken",
        reason: stringField(block.reason),
        ...(block.source === "artifact" ? { source: "artifact" as const } : {}),
      });
    }
    // Unknown block types are dropped by default.
  }
  return projected.length > 0 ? projected : undefined;
}

/**
 * Rebuilds only whitelisted confirmed-message display fields.
 * Rebuilds `blocks` per `ReplyBlock` variant (dropping `broken.raw`, artifact content,
 * unvalidated UI specs, and unknown block types/fields), validates legacy `rich` specs
 * via `validateReplyPayload`, and drops `formRef`, `richFallback`, memory/task/soul
 * receipts, approvals, secret requests, delivery, and retry data.
 */
export function projectCachedMessage(message: ApiMessage & { unverified?: true }): CachedMessage {
  const projected: CachedMessage = {
    id: message.id,
    role: message.role,
    text: outputText(message.text),
    createdAt: finiteField(message.createdAt),
  };
  const blocks = projectCachedBlocks(message.blocks);
  if (blocks) projected.blocks = blocks;
  const rich = projectCachedRich(message.rich);
  if (rich) projected.rich = rich;
  if (message.via === "button" || message.via === "form") projected.via = message.via;
  const images = projectImages(message.images);
  if (images) projected.images = images;
  const attachments = projectAttachments(message.attachments);
  if (attachments) projected.attachments = attachments;
  if (typeof message.runId === "string") projected.runId = message.runId;
  if (message.usage) projected.usage = cloneJson(message.usage);
  if (message.toolUse) projected.toolUse = cloneJson(message.toolUse);
  if (message.outcome) {
    projected.outcome = cloneJson({
      status: message.outcome.status,
      ...(typeof message.outcome.text === "string" ? { text: message.outcome.text } : {}),
    }) as ApiMessage["outcome"];
  }
  // Local verification state only: messages kept from an older copy that the
  // server did not re-confirm stay marked, so a reload never passes them off
  // as freshly verified.
  if (message.unverified === true) projected.unverified = true;
  return projected;
}

function outputText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function cloneJson<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

// ---------------------------------------------------------------------------
// Hydration: one read-only transaction
// ---------------------------------------------------------------------------

function validCachedBot(value: unknown): value is CachedBot {
  return Boolean(value && typeof value === "object" && typeof (value as CachedBot).id === "string");
}

function validCachedSession(value: unknown): value is CachedSession {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as CachedSession).id === "string" &&
      typeof (value as CachedSession).botId === "string",
  );
}

function validCachedWindow(value: unknown): value is CachedHistoryWindow {
  const window = value as CachedHistoryWindow;
  return Boolean(
    window &&
      typeof window === "object" &&
      (window.oldestCursor === null || typeof window.oldestCursor === "string") &&
      (window.newestCursor === null || typeof window.newestCursor === "string") &&
      typeof window.snapshotSeq === "number" &&
      Number.isFinite(window.snapshotSeq),
  );
}

function validCachedHistory(value: unknown): value is CachedHistory {
  const history = value as CachedHistory;
  return Boolean(
    history &&
      typeof history === "object" &&
      history.schemaVersion === CACHE_HISTORY_SCHEMA_VERSION &&
      typeof history.sessionId === "string" &&
      typeof history.botId === "string" &&
      typeof history.coveredSeq === "number" &&
      Array.isArray(history.messages) &&
      Array.isArray(history.windows) &&
      history.windows.every(validCachedWindow) &&
      history.messages.every(
        (message) =>
          message &&
          typeof message === "object" &&
          typeof message.id === "string" &&
          (message.role === "user" || message.role === "assistant") &&
          typeof message.text === "string" &&
          typeof message.createdAt === "number",
      ),
  );
}

/**
 * Actively deletes old-schema or malformed history records (for example pre-F363-1
 * v1 histories that may contain `blocks[].raw`) so stale raw text never lingers
 * in IndexedDB. Re-checks validity inside the write transaction before deleting
 * so a concurrent valid write for the same session is never clobbered.
 */
async function purgeStaleHistoriesById(staleIds: string[], epoch: number): Promise<void> {
  if (staleIds.length === 0 || !canWrite(epoch)) return;
  try {
    await serialWrite(async () => {
      if (!canWrite(epoch)) return;
      await withTx(
        ["histories", "meta"],
        "readwrite",
        async (tx) => {
          if (!canWrite(epoch)) return;
          const historyStore = tx.objectStore("histories");
          let deleted = 0;
          for (const sessionId of staleIds) {
            const current = await idbRequest(historyStore.get(sessionId));
            if (current !== undefined && !validCachedHistory(current)) {
              await idbRequest(historyStore.delete(sessionId));
              deleted += 1;
            }
          }
          if (deleted > 0) {
            const approxBytes = await sumHistoryBytes(tx);
            const status = await statusFromTx(tx, { approxBytes });
            await idbRequest(tx.objectStore("meta").put(status, META_STATUS));
          }
        },
        WRITE_TIMEOUT_MS,
      );
    });
  } catch {
    // Best effort: invalid records are still ignored by readers.
  }
}

export async function hydrateCache(scopeKey: string): Promise<CachePreview | null> {
  if (!cacheFeatureEnabled() || suspendedReason !== null) return null;
  const factory = idbFactory();
  if (!factory) {
    unavailableReason = "unavailable";
    return null;
  }
  const epoch = getCacheEpoch();
  const checkLegacy = !legacyHistoriesChecked;
  try {
    const outcome = await withTimeout(
      new Promise<{ preview: CachePreview | null; staleIds: string[] }>((resolve) => {
        let settled = false;
        const finish = (value: { preview: CachePreview | null; staleIds: string[] }) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        openDb().then(
          (db) => {
            let tx: IDBTransaction;
            try {
              tx = db.transaction(["meta", "ui", "bots", "sessions", "histories"], "readonly");
            } catch {
              finish({ preview: null, staleIds: [] });
              return;
            }
            const meta = tx.objectStore("meta");
            const uiStore = tx.objectStore("ui");
            const botsStore = tx.objectStore("bots");
            const sessionsStore = tx.objectStore("sessions");
            const historiesStore = tx.objectStore("histories");
            let scope: unknown = null;
            let ui: unknown = null;
            let bots: unknown[] = [];
            let sessions: unknown[] = [];
            let history: unknown = null;
            let allHistories: unknown[] | null = null;
            tx.onerror = () => finish({ preview: null, staleIds: [] });
            tx.onabort = () => finish({ preview: null, staleIds: [] });
            tx.oncomplete = () => {
              const staleIds: string[] = [];
              if (allHistories !== null) {
                for (const record of allHistories) {
                  if (
                    record &&
                    typeof record === "object" &&
                    typeof (record as { sessionId?: unknown }).sessionId === "string" &&
                    !validCachedHistory(record)
                  ) {
                    staleIds.push((record as { sessionId: string }).sessionId);
                  }
                }
              } else if (
                history &&
                typeof history === "object" &&
                typeof (history as { sessionId?: unknown }).sessionId === "string" &&
                !validCachedHistory(history)
              ) {
                staleIds.push((history as { sessionId: string }).sessionId);
              }
              finish({
                preview: buildPreview(scopeKey, scope, ui, bots, sessions, history),
                staleIds,
              });
            };
            const scopeReq = meta.get(META_SCOPE);
            scopeReq.onsuccess = () => {
              scope = scopeReq.result;
            };
            const uiReq = uiStore.get(UI_KEY);
            uiReq.onsuccess = () => {
              ui = uiReq.result;
              const openMap = ui && typeof ui === "object" ? (ui as CacheUiRecord).openSessionByBot : null;
              const activeBot = ui && typeof ui === "object" ? (ui as CacheUiRecord).activeBotId : "";
              if (typeof activeBot === "string" && openMap && typeof openMap[activeBot] === "string") {
                try {
                  const historyReq = historiesStore.get(openMap[activeBot]!);
                  historyReq.onsuccess = () => {
                    history = historyReq.result;
                  };
                } catch {
                  history = null;
                }
              }
            };
            const botsReq = botsStore.getAll();
            botsReq.onsuccess = () => {
              bots = Array.isArray(botsReq.result) ? botsReq.result : [];
            };
            const sessionsReq = sessionsStore.getAll();
            sessionsReq.onsuccess = () => {
              sessions = Array.isArray(sessionsReq.result) ? sessionsReq.result : [];
            };
            if (checkLegacy) {
              const allHistoriesReq = historiesStore.getAll();
              allHistoriesReq.onsuccess = () => {
                allHistories = Array.isArray(allHistoriesReq.result) ? allHistoriesReq.result : [];
              };
            }
          },
          () => finish({ preview: null, staleIds: [] }),
        );
      }),
      IDB_TIMEOUT_MS + 250,
      "hydration timeout",
    );
    if (checkLegacy) legacyHistoriesChecked = true;
    if (outcome.staleIds.length > 0) {
      await purgeStaleHistoriesById(outcome.staleIds, epoch);
    }
    return outcome.preview;
  } catch {
    unavailableReason = unavailableReason ?? "hydration_failed";
    return null;
  }
}

function buildPreview(
  scopeKey: string,
  scope: unknown,
  ui: unknown,
  bots: unknown[],
  sessions: unknown[],
  history: unknown,
): CachePreview | null {
  try {
    const meta = scope as Partial<CacheScopeMeta> | null;
    if (
      !meta ||
      meta.schemaVersion !== CACHE_SCHEMA_VERSION ||
      meta.hintVersion !== 1 ||
      meta.scopeKey !== scopeKey
    ) {
      return null;
    }
    if (!ui || typeof ui !== "object") return null;
    const uiRecord = ui as Partial<CacheUiRecord>;
    const cachedBots = bots.filter(validCachedBot);
    if (cachedBots.length === 0) return null;
    const botIds = new Set(cachedBots.map((bot) => bot.id));
    const cachedSessions = sessions
      .filter(validCachedSession)
      .filter((session) => botIds.has(session.botId) && session.kind !== ("work" as string));
    const openSessionByBot: Record<string, string> = {};
    if (uiRecord.openSessionByBot && typeof uiRecord.openSessionByBot === "object") {
      for (const [botId, sessionId] of Object.entries(uiRecord.openSessionByBot)) {
        if (typeof sessionId !== "string" || !botIds.has(botId)) continue;
        if (cachedSessions.some((session) => session.id === sessionId && session.botId === botId)) {
          openSessionByBot[botId] = sessionId;
        }
      }
    }
    let activeBotId =
      typeof uiRecord.activeBotId === "string" && botIds.has(uiRecord.activeBotId)
        ? uiRecord.activeBotId
        : cachedBots[0]!.id;
    if (!openSessionByBot[activeBotId]) {
      const top = cachedSessions
        .filter((session) => session.botId === activeBotId && session.archivedAt === null)
        .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)[0];
      if (top) openSessionByBot[activeBotId] = top.id;
    }
    const activeHistory =
      validCachedHistory(history) && history.botId === activeBotId && history.sessionId === openSessionByBot[activeBotId]
        ? history
        : null;
    return {
      scopeKey,
      activeBotId,
      openSessionByBot,
      bots: cachedBots,
      sessions: cachedSessions,
      activeHistory,
    };
  } catch {
    return null;
  }
}

/** On-demand preview read for a session the user switches to (never network). */
export async function readCachedHistory(sessionId: string): Promise<CachedHistory | null> {
  if (!cacheFeatureEnabled() || suspendedReason !== null) return null;
  const epoch = getCacheEpoch();
  try {
    const value = await withTimeout(
      withTx("histories", "readonly", async (tx) => idbRequest(tx.objectStore("histories").get(sessionId))),
      IDB_TIMEOUT_MS,
      "history read timeout",
    );
    if (validCachedHistory(value)) return value;
    if (value !== undefined) {
      await purgeStaleHistoriesById([sessionId], epoch);
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Writes: refresh snapshot + debounced histories
// ---------------------------------------------------------------------------

function normaliseScope(scopeKey: string, now: number): CacheScopeMeta {
  return {
    schemaVersion: CACHE_SCHEMA_VERSION,
    scopeKey,
    hintVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
}

async function statusFromTx(tx: IDBTransaction, partial: Partial<CacheStatusMeta>): Promise<CacheStatusMeta> {
  const meta = tx.objectStore("meta");
  const current = (await idbRequest(meta.get(META_STATUS))) as Partial<CacheStatusMeta> | undefined;
  return {
    lastSyncAt: partial.lastSyncAt !== undefined ? partial.lastSyncAt : current?.lastSyncAt ?? null,
    lastAttemptAt: partial.lastAttemptAt !== undefined ? partial.lastAttemptAt : current?.lastAttemptAt ?? null,
    approxBytes: partial.approxBytes !== undefined ? partial.approxBytes : current?.approxBytes ?? 0,
    lastError: partial.lastError !== undefined ? partial.lastError : current?.lastError ?? null,
  };
}

async function sumHistoryBytes(tx: IDBTransaction): Promise<number> {
  const histories = (await idbRequest(tx.objectStore("histories").getAll())) as CachedHistory[];
  return histories.reduce((sum, item) => sum + (typeof item.approxBytes === "number" ? item.approxBytes : 0), 0);
}

/** One refresh commit: scope, UI pointers, bots, session metadata, active history, stale deletes. */
export async function writeRefreshSnapshot(input: CacheRefreshInput): Promise<boolean> {
  if (!cacheFeatureEnabled() || suspendedReason !== null || unavailableReason !== null) return false;
  const epoch = getCacheEpoch();
  const now = input.now ?? Date.now();
  const bots = input.bots.filter((bot) => bot && typeof bot.id === "string");
  const sessions = input.sessions.filter(
    (session) => session && typeof session.id === "string" && typeof session.botId === "string" && session.kind !== ("work" as string),
  );
  const attempt = async (): Promise<boolean> => {
    await withTx(
      ["meta", "ui", "bots", "sessions", "histories"],
      "readwrite",
      async (tx) => {
        if (!canWrite(epoch)) throw new Error("stale_epoch");
        const meta = tx.objectStore("meta");
        const existingScope = (await idbRequest(meta.get(META_SCOPE))) as CacheScopeMeta | undefined;
        await idbRequest(
          meta.put(
            existingScope && existingScope.scopeKey === input.scopeKey
              ? { ...existingScope, updatedAt: now }
              : normaliseScope(input.scopeKey, now),
            META_SCOPE,
          ),
        );
        await idbRequest(
          tx
            .objectStore("ui")
            .put({ id: UI_KEY, activeBotId: input.activeBotId, openSessionByBot: input.openSessionByBot, updatedAt: now }, UI_KEY),
        );

        const oldSessions = (await idbRequest(tx.objectStore("sessions").getAll())) as CachedSession[];
        const archivedKeep = new Map<string, CachedSession>();
        for (const old of oldSessions) {
          if (!old || typeof old.id !== "string") continue;
          if (old.archivedAt !== null && typeof old.archivedAt === "number") archivedKeep.set(old.id, old);
        }
        const botStore = tx.objectStore("bots");
        const sessionStore = tx.objectStore("sessions");
        const historyStore = tx.objectStore("histories");
        const oldBots = (await idbRequest(botStore.getAll())) as Array<{ id?: string }>;
        const botIds = new Set(bots.map((bot) => bot.id));
        for (const old of oldBots) if (typeof old?.id === "string" && !botIds.has(old.id)) await idbRequest(botStore.delete(old.id));
        for (const bot of bots) await idbRequest(botStore.put(bot));

        const activeIds = new Set(sessions.filter((s) => (s.archivedAt ?? null) === null).map((s) => s.id));
        const keepSessionIds = new Set<string>();
        for (const session of sessions) {
          const record: CachedSession = {
            id: session.id,
            botId: session.botId,
            title: session.title,
            ...(session.kind === "chat" ? { kind: "chat" as const } : {}),
            archivedAt: session.archivedAt ?? null,
            lastOpenedAt: session.lastOpenedAt,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
          };
          await idbRequest(sessionStore.put(record));
          keepSessionIds.add(record.id);
        }
        for (const old of oldSessions) {
          if (typeof old?.id !== "string") continue;
          if (keepSessionIds.has(old.id)) continue;
          if (archivedKeep.has(old.id) && botIds.has(old.botId)) {
            // Metadata of an archived chat may stay; its history must not.
            await idbRequest(sessionStore.put(archivedKeep.get(old.id)));
            continue;
          }
          await idbRequest(sessionStore.delete(old.id));
        }
        const histories = (await idbRequest(historyStore.getAll())) as CachedHistory[];
        for (const history of histories) {
          if (!history || typeof history.sessionId !== "string") continue;
          if (!validCachedHistory(history) || !activeIds.has(history.sessionId) || !keepSessionIds.has(history.sessionId)) {
            await idbRequest(historyStore.delete(history.sessionId));
          } else {
            const session = sessions.find((item) => item.id === history.sessionId);
            if (!session || session.botId !== history.botId) await idbRequest(historyStore.delete(history.sessionId));
          }
        }
        if (input.activeHistory) {
          await putHistoryInTx(tx, input.activeHistory, epoch, now, input.scopeKey);
        }
        const approxBytes = await sumHistoryBytes(tx);
        const status = await statusFromTx(tx, {
          lastSyncAt: now,
          lastAttemptAt: now,
          approxBytes,
          lastError: null,
        });
        await idbRequest(meta.put(status, META_STATUS));
      },
      WRITE_TIMEOUT_MS,
    );
    return true;
  };
  try {
    return await serialWrite(() =>
      attemptWriteWithQuotaRetry("refresh", () => canWrite(epoch), attempt, {
        stale: false,
        failed: false,
      }),
    );
  } catch (error) {
    handleWriteFailure(error, "refresh");
    return false;
  }
}

function trimMessagesForBudget(messages: CachedMessage[], budget: number): { messages: CachedMessage[]; truncated: boolean; bytes: number } {
  const keptReversed: CachedMessage[] = [];
  let bytes = 0;
  let truncated = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const size = approxSize(message) + 32;
    if (size > budget) {
      truncated = true;
      continue;
    }
    if (bytes + size > budget) {
      truncated = true;
      break;
    }
    keptReversed.push(message);
    bytes += size;
  }
  return { messages: keptReversed.reverse(), truncated: truncated || keptReversed.length < messages.length, bytes };
}

function normaliseCachedMessages(messages: CachedMessage[]): CachedMessage[] {
  const seen = new Set<string>();
  const result: CachedMessage[] = [];
  for (const message of messages) {
    if (!message || typeof message.id !== "string" || seen.has(message.id)) continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    seen.add(message.id);
    result.push(projectCachedMessage(message as unknown as ApiMessage));
  }
  return result;
}

async function putHistoryInTx(
  tx: IDBTransaction,
  input: CacheHistoryInput,
  epoch: number,
  now: number,
  scopeKey?: string,
): Promise<"written" | "skipped" | "stale"> {
  if (!canWrite(epoch)) throw new Error("stale_epoch");
  if (input.archivedAt !== null && input.archivedAt !== undefined) return "skipped";
  const historyStore = tx.objectStore("histories");
  const rawExisting = (await idbRequest(historyStore.get(input.sessionId))) as unknown;
  const rawBotId =
    rawExisting && typeof rawExisting === "object" && typeof (rawExisting as { botId?: unknown }).botId === "string"
      ? (rawExisting as { botId: string }).botId
      : null;
  if (scopeKey && rawBotId !== null && rawBotId !== input.botId) return "skipped";
  // A record of another schema version (a v1 full snapshot) is never treated
  // as a paged cache: it is discarded and rebuilt from this write.
  const existing =
    validCachedHistory(rawExisting) && rawExisting.botId === input.botId ? rawExisting : undefined;
  const windowInput = input.window ?? null;
  const isOlderWindow = windowInput?.coverage === "older";
  if (isOlderWindow && !existing) {
    // An older (`before`) page only covers a historical interval and must never
    // create a cache record missing the latest tail or claiming coverage at the
    // older read's global high watermark.
    return "skipped";
  }
  const incomingCovered = Number.isFinite(input.coveredSeq)
    ? Math.max(0, Math.floor(input.coveredSeq))
    : 0;
  const rawSnapshot = input.snapshotSeq ?? incomingCovered;
  const incomingSnapshot = Number.isFinite(rawSnapshot)
    ? Math.max(0, Math.floor(rawSnapshot))
    : incomingCovered;
  const rebaseGeneration =
    !isOlderWindow &&
    input.authoritativeSnapshot === true &&
    existing !== undefined &&
    incomingSnapshot < existing.coveredSeq;
  // Stale-write guard: an older high watermark never overwrites a newer copy,
  // unless an authoritative latest snapshot signals a new local-cache
  // generation (e.g. server rollback while the page was closed).
  // Older (`before`) pages preserve `existing.coveredSeq` instead of competing
  // on the global high watermark (`botHistoryEpoch` still guards resets).
  if (!isOlderWindow && !rebaseGeneration && existing && incomingCovered < existing.coveredSeq) {
    return "stale";
  }
  const mergeBase = rebaseGeneration ? undefined : existing;
  const budgets = cacheBudgets();
  const incomingMessages = normaliseCachedMessages(input.messages);
  let merged: CachedMessage[];
  let windows: CachedHistoryWindow[];
  if (windowInput) {
    // Windowed authoritative response: replace only the covered interval.
    // Older stored messages survive, flagged unverified; a stored message the
    // server no longer returns inside the window is deleted. On an older
    // (`before`) page, newer cached messages stay untouched; on an
    // authoritative latest page (`coverage !== "older"`), any cached message
    // newer than the window is stale/rolled-back and must be dropped rather
    // than resurrected. When rebasing to a new generation, `mergeBase` is
    // absent so old-generation messages and windows are discarded outright.
    merged = mergeHistoryWindow<CachedMessage>({
      existing: mergeBase?.messages ?? [],
      incoming: incomingMessages,
      oldestCursor: windowInput.oldestCursor,
      newestCursor: windowInput.newestCursor,
      hasOlder: windowInput.hasOlder,
      ...(isOlderWindow ? {} : { keepNewer: () => false }),
    });
    windows =
      windowInput.oldestCursor && windowInput.newestCursor
        ? addVerifiedWindow(
            mergeBase?.windows ?? [],
            {
              oldestCursor: windowInput.oldestCursor,
              newestCursor: windowInput.newestCursor,
              snapshotSeq: incomingSnapshot,
            },
            { dropNewer: !isOlderWindow },
          )
        : !isOlderWindow && windowInput.hasOlder === false && incomingMessages.length === 0
          ? []
          : [...(mergeBase?.windows ?? [])];
  } else {
    // Complete canonical list (legacy full snapshot or live-confirmed state):
    // replaces the stored messages; window metadata is carried forward unless
    // rebasing to a new generation.
    merged = incomingMessages;
    windows = [...(mergeBase?.windows ?? [])];
  }
  const trimmed = trimMessagesForBudget(merged, Math.max(1024, budgets.sessionBytes - 512));
  const snapshotSeq =
    isOlderWindow && existing
      ? existing.snapshotSeq
      : mergeBase
        ? Math.max(
            mergeBase.snapshotSeq ?? 0,
            input.snapshotSeq ?? (windowInput ? incomingCovered : mergeBase.snapshotSeq ?? 0),
          )
        : incomingSnapshot;
  const coveredSeq = isOlderWindow && existing ? existing.coveredSeq : incomingCovered;
  const record: CachedHistory = {
    sessionId: input.sessionId,
    botId: input.botId,
    schemaVersion: CACHE_HISTORY_SCHEMA_VERSION,
    title: input.title,
    lastOpenedAt: input.lastOpenedAt,
    snapshotSeq,
    coveredSeq,
    cachedAt: input.cachedAt ?? now,
    truncated: Boolean(input.truncated) || trimmed.truncated,
    approxBytes: 0,
    messages: trimmed.messages,
    windows,
  };
  record.approxBytes = approxSize(record);
  // A single history record is smaller than the global budget by construction;
  // if not (tiny test budget), drop the oldest until it fits.
  while (record.approxBytes > budgets.globalBytes && record.messages.length > 1) {
    record.messages = record.messages.slice(1);
    record.truncated = true;
    record.approxBytes = approxSize(record);
  }
  if (record.approxBytes > budgets.globalBytes) return "skipped";
  await idbRequest(historyStore.put(record));
  await evictHistoriesInTx(tx, budgets.globalBytes, input.sessionId);
  return "written";
}

async function evictHistoriesInTx(tx: IDBTransaction, budget: number, protectSessionId: string): Promise<void> {
  const store = tx.objectStore("histories");
  const all = (await idbRequest(store.getAll())) as CachedHistory[];
  let total = all.reduce((sum, item) => sum + (item?.approxBytes ?? 0), 0);
  if (total <= budget) return;
  const victims = all
    .filter((item) => item && typeof item.sessionId === "string" && item.sessionId !== protectSessionId)
    .sort((a, b) => {
      // Active/protected last: oldest opened/cached goes first.
      const aTime = Math.min(a.lastOpenedAt || 0, a.cachedAt || 0);
      const bTime = Math.min(b.lastOpenedAt || 0, b.cachedAt || 0);
      return aTime - bTime;
    });
  for (const victim of victims) {
    if (total <= budget) break;
    await idbRequest(store.delete(victim.sessionId));
    total -= victim.approxBytes ?? 0;
  }
}

function handleWriteFailure(error: unknown, reason: string): void {
  if (isQuotaError(error)) {
    unavailableReason = unavailableReason; // keep availability, mark quota
    if (suspendedReason === null) suspendedReason = "quota";
    void updateStatus({ lastError: "quota", lastAttemptAt: Date.now() }).catch(() => undefined);
    notifyLocal({ type: "suspended", reason: "quota" });
    announce({ type: "suspended", reason: "quota" });
    return;
  }
  const classified = errorReason(error);
  if (classified === "write_failed:AbortError" || classified === "write_failed:InvalidStateError") {
    void reason;
  }
  void updateStatus({ lastError: classified, lastAttemptAt: Date.now() }).catch(() => undefined);
}

async function updateStatus(patch: Partial<CacheStatusMeta>): Promise<void> {
  if (unavailableReason) return;
  try {
    await withTx("meta", "readwrite", async (tx) => {
      const meta = tx.objectStore("meta");
      const status = await statusFromTx(tx, patch);
      await idbRequest(meta.put(status, META_STATUS));
    });
  } catch {
    // Status is best-effort.
  }
}

/** Evicts the oldest ~20% of history records after a quota error (one retry only). */
async function evictOldestForQuota(): Promise<void> {
  await withTx("histories", "readwrite", async (tx) => {
    const store = tx.objectStore("histories");
    const all = (await idbRequest(store.getAll())) as CachedHistory[];
    if (all.length === 0) return;
    const sorted = all.slice().sort((a, b) => (a.cachedAt || 0) - (b.cachedAt || 0));
    const removeCount = Math.max(1, Math.ceil(sorted.length * 0.2));
    for (const item of sorted.slice(0, removeCount)) await idbRequest(store.delete(item.sessionId));
  });
}

/**
 * Executes a serialized cache write with one quota-recovery retry:
 * on QuotaExceededError, evicts the oldest ~20% of histories and retries once.
 * Suspends with reason "quota" only if the retry also fails.
 */
async function attemptWriteWithQuotaRetry<T>(
  reason: "refresh" | "history",
  canProceed: () => boolean,
  attempt: () => Promise<T>,
  fallback: { stale: T; failed: T },
): Promise<T> {
  if (!canProceed()) return fallback.stale;
  try {
    return await attempt();
  } catch (error) {
    if (error instanceof Error && error.message === "stale_epoch") {
      return fallback.stale;
    }
    if (isQuotaError(error)) {
      try {
        await evictOldestForQuota();
        if (!canProceed()) return fallback.stale;
        return await attempt();
      } catch (retryError) {
        if (retryError instanceof Error && retryError.message === "stale_epoch") {
          return fallback.stale;
        }
        handleWriteFailure(retryError, reason);
        return fallback.failed;
      }
    }
    handleWriteFailure(error, reason);
    return fallback.failed;
  }
}

/** Writes one canonical history (authoritative snapshot or confirmed live update). */
export async function writeCachedHistory(input: CacheHistoryInput): Promise<"written" | "skipped" | "stale" | "error"> {
  if (!cacheFeatureEnabled() || suspendedReason !== null || unavailableReason !== null) return "skipped";
  const epoch = getCacheEpoch();
  const botEpoch = botHistoryEpoch.get(input.botId) ?? 0;
  const now = input.cachedAt ?? Date.now();
  const canProceed = () => canWrite(epoch) && (botHistoryEpoch.get(input.botId) ?? 0) === botEpoch;
  const attempt = async (): Promise<"written" | "skipped" | "stale"> => {
    let outcome: "written" | "skipped" | "stale" = "written";
    await withTx("histories", "readwrite", async (tx) => {
      if (!canProceed()) throw new Error("stale_epoch");
      outcome = await putHistoryInTx(tx, input, epoch, now);
      if (outcome !== "written") return;
      const budgets = cacheBudgets();
      await evictHistoriesInTx(tx, budgets.globalBytes, input.sessionId);
    }, WRITE_TIMEOUT_MS);
    if (outcome === "written") {
      await updateStatus({ approxBytes: await computeApproxBytes(), lastSyncAt: now, lastAttemptAt: now, lastError: null });
    }
    return outcome;
  };
  try {
    return await serialWrite(() =>
      attemptWriteWithQuotaRetry("history", canProceed, attempt, {
        stale: "stale",
        failed: "error",
      }),
    );
  } catch {
    return "error";
  }
}

async function computeApproxBytes(): Promise<number> {
  try {
    return await withTx("histories", "readonly", async (tx) => sumHistoryBytes(tx));
  } catch {
    return 0;
  }
}

/** Deletes one history record (archive/delete/close cleanup). */
export async function deleteCachedHistory(sessionId: string): Promise<void> {
  if (unavailableReason || !cacheFeatureEnabled()) return;
  const epoch = getCacheEpoch();
  try {
    await serialWrite(async () => {
      if (getCacheEpoch() !== epoch) return;
      await withTx("histories", "readwrite", async (tx) => {
        await idbRequest(tx.objectStore("histories").delete(sessionId));
      });
      await updateStatus({ approxBytes: await computeApproxBytes() });
    });
  } catch {
    // Best effort.
  }
}

/** Server reset: invalidate the bot's old generation before deleting its histories. */
export async function invalidateBotHistories(botId: string): Promise<void> {
  botHistoryEpoch.set(botId, (botHistoryEpoch.get(botId) ?? 0) + 1);
  if (unavailableReason || !cacheFeatureEnabled()) return;
  try {
    await serialWrite(async () => {
      await withTx("histories", "readwrite", async (tx) => {
        const store = tx.objectStore("histories");
        const all = (await idbRequest(store.getAll())) as CachedHistory[];
        for (const item of all) {
          if (item && item.botId === botId) await idbRequest(store.delete(item.sessionId));
        }
      });
      await updateStatus({ approxBytes: await computeApproxBytes() });
    });
  } catch {
    // Best effort; the epoch bump still rejects older writes.
  }
}

/** Removes a session from the cache metadata (archived/deleted/closed cleanup). */
export async function removeCachedSession(sessionId: string): Promise<void> {
  await deleteCachedHistory(sessionId);
  if (unavailableReason || !cacheFeatureEnabled()) return;
  try {
    await serialWrite(async () => {
      await withTx(["sessions", "histories"], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore("histories").delete(sessionId));
        await idbRequest(tx.objectStore("sessions").delete(sessionId));
      });
    });
  } catch {
    // Best effort.
  }
}

// ---------------------------------------------------------------------------
// Purge / clear
// ---------------------------------------------------------------------------

async function clearAllStores(): Promise<void> {
  await withTimeout(
    withTx(STORES as unknown as CacheStoreName[], "readwrite", async (tx) => {
      for (const store of STORES) await idbRequest(tx.objectStore(store).clear());
    }, WRITE_TIMEOUT_MS),
    WRITE_TIMEOUT_MS + 250,
    "clear timeout",
  );
}

/** Explicit/local purge: suspend this page, bump epoch, clear cookie, broadcast, then clear stores. */
export async function purgeLocalCache(
  reason: string,
  options: {
    includeDrafts?: boolean;
    minDraftEpoch?: number;
    draftStorage?: DraftStorage | null;
  } = {},
): Promise<void> {
  const includeDrafts = options.includeDrafts === true;
  const targetDraftStorage =
    options.draftStorage !== undefined ? options.draftStorage : browserDraftStorage();
  const draftsEpoch = includeDrafts
    ? await beginDraftClear(targetDraftStorage, options.minDraftEpoch)
    : undefined;
  suspendLocalCache(reason);
  const epoch = bumpCacheEpoch();
  clearCacheScopeHint();
  botHistoryEpoch.clear();
  const suspendedMessage: CacheControlMessage = includeDrafts
    ? { type: "suspended", reason, includeDrafts: true, epoch, draftsEpoch }
    : { type: "suspended", reason, epoch };
  announce(suspendedMessage);
  notifyLocal(suspendedMessage);
  try {
    await enqueue(async () => {
      // Clear regardless of epoch/suspension; it already happened after bump.
      if (getCacheEpoch() !== epoch) return;
      await clearAllStores();
    });
    const clearedMessage: CacheControlMessage = includeDrafts
      ? { type: "cleared", reason, includeDrafts: true, epoch, draftsEpoch }
      : { type: "cleared", reason, epoch };
    announce(clearedMessage);
    notifyLocal(clearedMessage);
  } catch {
    // Storage already unusable; best effort.
  }
}

/** Startup mismatch/missing hint: clear untrusted data asynchronously without disabling future writes. */
export async function discardUntrustedCache(reason: string): Promise<void> {
  const epoch = bumpCacheEpoch();
  clearCacheScopeHint();
  botHistoryEpoch.clear();
  try {
    await enqueue(async () => {
      if (getCacheEpoch() !== epoch) return;
      await clearAllStores();
    });
    announce({ type: "cleared", reason });
  } catch {
    // Best effort.
  }
}

/** Manual clear from settings: optionally also remove unsent drafts. Preserves memory chat on the caller side. */
export async function clearLocalCacheData(
  options: {
    includeDrafts?: boolean;
    minDraftEpoch?: number;
    draftStorage?: DraftStorage | null;
  } = {},
): Promise<void> {
  await purgeLocalCache("user_clear", {
    includeDrafts: options.includeDrafts === true,
    ...(options.minDraftEpoch !== undefined ? { minDraftEpoch: options.minDraftEpoch } : {}),
    ...(options.draftStorage !== undefined ? { draftStorage: options.draftStorage } : {}),
  });
}

export const CACHE_DRAFTS_KEY = DRAFT_LEGACY_KEY;

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export async function getLocalCacheStatus(scopeKey?: string | null): Promise<LocalCacheStatus> {
  const base: LocalCacheStatus = {
    enabled: cacheFeatureEnabled(),
    available: Boolean(idbFactory()) && unavailableReason === null,
    suspended: suspendedReason !== null,
    reason: suspendedReason ?? unavailableReason,
    approxBytes: 0,
    histories: 0,
    messages: 0,
    lastSyncAt: null,
    lastAttemptAt: null,
    lastError: null,
  };
  if (!base.available || !base.enabled) return base;
  try {
    return await withTx(["meta", "histories"], "readonly", async (tx) => {
      const meta = tx.objectStore("meta");
      const scope = (await idbRequest(meta.get(META_SCOPE))) as CacheScopeMeta | undefined;
      const status = ((await idbRequest(meta.get(META_STATUS))) as CacheStatusMeta | undefined) ?? null;
      let histories = 0;
      let messages = 0;
      if (!scopeKey || scope?.scopeKey === scopeKey) {
        const all = ((await idbRequest(tx.objectStore("histories").getAll())) as unknown[]).filter(
          validCachedHistory,
        );
        histories = all.length;
        messages = all.reduce((sum, item) => sum + (Array.isArray(item?.messages) ? item.messages.length : 0), 0);
      }
      return {
        ...base,
        approxBytes: status?.approxBytes ?? 0,
        histories,
        messages,
        lastSyncAt: status?.lastSyncAt ?? null,
        lastAttemptAt: status?.lastAttemptAt ?? null,
        lastError: status?.lastError ?? null,
        reason: base.reason ?? status?.lastError ?? null,
      };
    });
  } catch {
    return { ...base, available: false, reason: base.reason ?? "unavailable" };
  }
}
