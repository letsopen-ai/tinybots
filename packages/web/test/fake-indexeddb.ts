/**
 * Tiny dependency-free IndexedDB fake for tests.
 *
 * It implements only what approval-key-store.ts uses (open/upgrade, one object
 * store, readonly/readwrite transactions, get/put/delete) and structured-clones
 * values on put and get, so a non-extractable CryptoKey is held the same way a
 * browser holds it: as a clone, never as JSON or raw bytes.
 */

type EventHandler = ((event: unknown) => void) | null;

interface FakeHost {
  latencyMs: number;
  later(callback: () => void): void;
  countWrite(databaseName?: string): void;
  beforePut?(info: { database: string; store: string; key: string; value: unknown }): void;
}

const CACHE_DB = "tinybots-cache-v1";

export class FakeRequest<T = unknown> {
  result: T | undefined = undefined;
  error: unknown = null;
  onsuccess: EventHandler = null;
  onerror: EventHandler = null;
  onupgradeneeded: EventHandler = null;
  onblocked: EventHandler = null;
  readyState: "pending" | "done" = "pending";
}

function cloneValue<T>(value: T): T {
  return typeof structuredClone === "function" ? structuredClone(value) : value;
}

class FakeObjectStoreData {
  readonly data = new Map<string, unknown>();
  readonly indexes = new Map<string, string>();

  constructor(
    readonly keyPath: string | null,
    private readonly host: FakeHost,
    readonly databaseName = "",
    readonly storeName = "",
  ) {}

  createIndex(name: string, keyPath: string): void {
    this.indexes.set(name, keyPath);
  }

  get(key: string): unknown {
    const value = this.data.get(key);
    return value === undefined ? undefined : cloneValue(value);
  }

  put(value: unknown, explicitKey?: unknown): string {
    if (!value || typeof value !== "object") {
      throw new Error("DataError");
    }
    const key = this.keyPath
      ? (value as Record<string, unknown>)[this.keyPath]
      : explicitKey;
    if (typeof key !== "string") throw new Error("DataError");
    this.host.beforePut?.({ database: this.databaseName, store: this.storeName, key, value });
    this.data.set(key, cloneValue(value));
    this.host.countWrite(this.databaseName);
    return key;
  }

  delete(key: string): undefined {
    if (this.data.delete(key)) this.host.countWrite(this.databaseName);
    return undefined;
  }

  getAll(): unknown[] {
    return [...this.data.values()].map((value) => cloneValue(value));
  }

  clear(): undefined {
    if (this.data.size > 0) this.host.countWrite(this.databaseName);
    this.data.clear();
    return undefined;
  }
}

class FakeObjectStoreHandle {
  constructor(
    private readonly transaction: FakeTransaction,
    private readonly data: FakeObjectStoreData,
  ) {}

  get(key: string): FakeRequest<unknown> {
    return this.transaction.schedule(() => this.data.get(key));
  }

  put(value: unknown, key?: unknown): FakeRequest<string> {
    return this.transaction.schedule(() => this.data.put(value, key));
  }

  delete(key: string): FakeRequest<undefined> {
    return this.transaction.schedule(() => this.data.delete(key));
  }

  getAll(): FakeRequest<unknown[]> {
    return this.transaction.schedule(() => this.data.getAll());
  }

  clear(): FakeRequest<undefined> {
    return this.transaction.schedule(() => this.data.clear());
  }
}

class FakeTransaction {
  error: unknown = null;
  oncomplete: EventHandler = null;
  onerror: EventHandler = null;
  onabort: EventHandler = null;
  private pending = 0;
  private finished = false;
  private completionScheduled = false;

  constructor(
    private readonly database: FakeDatabase,
    private readonly names: string[],
    readonly mode: "readonly" | "readwrite",
    private readonly host: FakeHost,
  ) {}

  objectStore(name: string): FakeObjectStoreHandle {
    if (this.finished) throw new Error("TransactionInactiveError");
    if (!this.names.includes(name)) throw new Error("NotFoundError");
    const data = this.database.stores.get(name);
    if (!data) throw new Error("NotFoundError");
    return new FakeObjectStoreHandle(this, data);
  }

  schedule<T>(operation: () => T): FakeRequest<T> {
    if (this.finished) throw new Error("TransactionInactiveError");
    const request = new FakeRequest<T>();
    this.pending += 1;
    this.host.later(() => {
      if (this.finished) return;
      try {
        request.result = operation();
        request.readyState = "done";
        request.onsuccess?.({ target: request });
      } catch (error) {
        request.error = error;
        request.readyState = "done";
        this.fail(error, request);
        return;
      }
      if (this.finished) return;
      this.pending -= 1;
      this.maybeComplete();
    });
    return request;
  }

  abort(): void {
    if (this.finished) return;
    this.fail(new Error("AbortError"));
  }

  private fail(error: unknown, request?: FakeRequest<unknown>): void {
    if (this.finished) return;
    this.finished = true;
    this.error = error;
    this.host.later(() => {
      if (request) request.onerror?.({ target: request });
      this.onerror?.({ target: this });
      this.onabort?.({ target: this });
    });
  }

  private maybeComplete(): void {
    if (this.finished || this.completionScheduled || this.pending !== 0) return;
    this.completionScheduled = true;
    this.host.later(() => {
      if (this.finished) return;
      if (this.pending !== 0) {
        this.completionScheduled = false;
        return;
      }
      this.finished = true;
      this.oncomplete?.({ target: this });
    });
  }
}

class FakeDatabase {
  readonly stores = new Map<string, FakeObjectStoreData>();
  readonly objectStoreNames: { contains(name: string): boolean };

  constructor(
    readonly name: string,
    public version: number,
    private readonly host: FakeHost,
  ) {
    this.objectStoreNames = { contains: (name) => this.stores.has(name) };
  }

  createObjectStore(name: string, options?: { keyPath?: string }): FakeObjectStoreData {
    if (this.stores.has(name)) throw new Error("ConstraintError");
    const store = new FakeObjectStoreData(options?.keyPath ?? null, this.host, this.name, name);
    this.stores.set(name, store);
    return store;
  }

  deleteObjectStore(name: string): void {
    this.stores.delete(name);
  }

  transaction(
    storeNames: string | string[],
    mode: "readonly" | "readwrite" = "readonly",
  ): FakeTransaction {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    for (const name of names) {
      if (!this.stores.has(name)) throw new Error("NotFoundError");
    }
    return new FakeTransaction(this, names, mode, this.host);
  }

  close(): void {
    // A real IndexedDB close ends this connection only; opening again gives a
    // fresh connection to the same data. The fake keeps one shared object.
  }
}

export class FakeIndexedDB implements FakeHost {
  readonly databases = new Map<string, FakeDatabase>();
  latencyMs = 0;
  /** Number of put/delete calls that actually changed stored data. */
  writes = 0;
  /** Optional fault-injection hook invoked before each objectStore.put(). */
  beforePut?: (info: { database: string; store: string; key: string; value: unknown }) => void;

  later(callback: () => void): void {
    setTimeout(callback, this.latencyMs);
  }

  cacheWrites = 0;

  countWrite(databaseName?: string): void {
    // Approval-key tests treat this fake as the approval store only; the web
    // chat cache shares the same browser fake but is counted separately.
    if (databaseName === CACHE_DB) {
      this.cacheWrites += 1;
      return;
    }
    this.writes += 1;
  }

  open(name: string, version = 1): FakeRequest<FakeDatabase> {
    const request = new FakeRequest<FakeDatabase>();
    this.later(() => {
      try {
        let database = this.databases.get(name);
        let upgrade = false;
        if (!database) {
          database = new FakeDatabase(name, version, this);
          this.databases.set(name, database);
          upgrade = true;
        } else if (version > database.version) {
          database.version = version;
          upgrade = true;
        }
        request.result = database;
        if (upgrade) request.onupgradeneeded?.({ target: request });
        request.readyState = "done";
        request.onsuccess?.({ target: request });
      } catch (error) {
        request.error = error;
        request.readyState = "done";
        request.onerror?.({ target: request });
      }
    });
    return request;
  }

  /** Raw approval-store records (excludes the separate web chat cache database). */
  records(): unknown[] {
    return this.recordsExcept(CACHE_DB);
  }

  private recordsExcept(excluded: string): unknown[] {
    const all: unknown[] = [];
    for (const database of this.databases.values()) {
      if (database.name === excluded) continue;
      for (const store of database.stores.values()) {
        all.push(...store.data.values());
      }
    }
    return all;
  }

  /** Every record in every database, including the web chat cache. */
  allRecords(): unknown[] {
    const all: unknown[] = [];
    for (const database of this.databases.values()) {
      for (const store of database.stores.values()) {
        all.push(...store.data.values());
      }
    }
    return all;
  }
}
