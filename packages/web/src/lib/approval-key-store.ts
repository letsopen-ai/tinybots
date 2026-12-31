import { APPROVAL_WINDOW_TRUSTED } from "@tinybots/protocol";

/**
 * Device-local storage for a trusted approval key.
 *
 * Only the "trusted" window is ever written here: the non-extractable
 * WebCrypto key itself (structured-cloned by IndexedDB) plus small metadata.
 * Nothing is serialized or exported as bytes. Timed and legacy session windows never call save.
 *
 * Every operation is best-effort. When IndexedDB is unavailable (private
 * browsing, blocked storage) or fails, callers fall back to the in-memory key.
 */

export interface StoredApprovalKey {
  delegationId: string;
  deviceId: string;
  savedAt: number;
  windowChoice: typeof APPROVAL_WINDOW_TRUSTED;
  /** Non-extractable. IndexedDB clones the CryptoKey; it is never serialized. */
  privateKey: CryptoKey;
}

interface StoredRecord extends StoredApprovalKey {
  id: typeof RECORD_ID;
}

const DB_NAME = "tinybots-approval-key";
const DB_VERSION = 1;
const STORE_NAME = "approval-key";
const RECORD_ID = "current";
/** Keeps a stuck or blocked IndexedDB from holding up an approval forever. */
const IDB_TIMEOUT_MS = 2000;

function idbFactory(): IDBFactory | null {
  try {
    return typeof indexedDB === "undefined" || !indexedDB ? null : indexedDB;
  } catch {
    return null;
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const factory = idbFactory();
    if (!factory) {
      reject(new Error("IndexedDB is not available."));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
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
      if (timer !== undefined) clearTimeout(timer);
      if (db) resolve(db);
      else reject(error instanceof Error ? error : new Error("IndexedDB could not be opened."));
    };
    timer = setTimeout(() => finish(null), IDB_TIMEOUT_MS);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    request.onblocked = () => finish(null);
    request.onerror = () => finish(null, request.error ?? undefined);
    request.onsuccess = () => finish(request.result);
  });
}

/** Reads the stored record without trusting its shape; approve.ts validates it. */
export async function loadStoredApprovalKey(): Promise<unknown | null> {
  if (!idbFactory()) return null;
  let db: IDBDatabase | null = null;
  try {
    db = await openDatabase();
    const database = db;
    return await new Promise<unknown | null>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: unknown | null) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(value);
      };
      let tx: IDBTransaction;
      try {
        tx = database.transaction(STORE_NAME, "readonly");
      } catch {
        finish(null);
        return;
      }
      timer = setTimeout(() => finish(null), IDB_TIMEOUT_MS);
      let value: unknown = null;
      tx.oncomplete = () => finish(value);
      tx.onerror = () => finish(null);
      tx.onabort = () => finish(null);
      try {
        const request = tx.objectStore(STORE_NAME).get(RECORD_ID);
        request.onsuccess = () => {
          value = request.result ?? null;
        };
      } catch {
        finish(null);
      }
    });
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

/**
 * Runs one readwrite transaction, reading the single record first so a stale
 * tab can neither overwrite a newer key nor delete it.
 */
async function updateStoredRecord(
  action: (existing: unknown, store: IDBObjectStore) => void,
): Promise<boolean> {
  if (!idbFactory()) return false;
  let db: IDBDatabase | null = null;
  try {
    db = await openDatabase();
    const database = db;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(ok);
      };
      let tx: IDBTransaction;
      try {
        tx = database.transaction(STORE_NAME, "readwrite");
      } catch {
        finish(false);
        return;
      }
      timer = setTimeout(() => {
        try {
          tx.abort();
        } catch {
          // Already finished.
        }
        finish(false);
      }, IDB_TIMEOUT_MS);
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      try {
        const store = tx.objectStore(STORE_NAME);
        const existingRequest = store.get(RECORD_ID);
        existingRequest.onsuccess = () => {
          try {
            action(existingRequest.result ?? null, store);
          } catch {
            try {
              tx.abort();
            } catch {
              // Already finished.
            }
            finish(false);
          }
        };
      } catch {
        try {
          tx.abort();
        } catch {
          // Already finished.
        }
        finish(false);
      }
    });
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed.
    }
  }
}

function existingIsNewer(existing: unknown, incoming: StoredApprovalKey): boolean {
  if (!existing || typeof existing !== "object") return false;
  const record = existing as Partial<StoredRecord>;
  return (
    record.windowChoice === APPROVAL_WINDOW_TRUSTED &&
    typeof record.savedAt === "number" &&
    record.savedAt > incoming.savedAt
  );
}

/** Stores the trusted key. Never overwrites a newer key another tab saved. */
export async function saveStoredApprovalKey(key: StoredApprovalKey): Promise<boolean> {
  // Timed and legacy session windows must never reach storage, even if a caller gets it wrong.
  if (key.windowChoice !== APPROVAL_WINDOW_TRUSTED) return false;
  return updateStoredRecord((existing, store) => {
    if (existingIsNewer(existing, key)) return;
    const record: StoredRecord = { id: RECORD_ID, ...key };
    store.put(record);
  });
}

/** Deletes the stored record only if it is still the delegation being dropped. */
export async function deleteStoredApprovalKey(delegationId: string): Promise<void> {
  await updateStoredRecord((existing, store) => {
    if (
      existing &&
      typeof existing === "object" &&
      (existing as { delegationId?: unknown }).delegationId === delegationId
    ) {
      store.delete(RECORD_ID);
    }
  });
}

/** Removes any stored trusted key (sign-out, auth loss, passkey changes). */
export async function clearStoredApprovalKey(): Promise<void> {
  await updateStoredRecord((_existing, store) => {
    store.delete(RECORD_ID);
  });
}
