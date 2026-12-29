import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export const HYDRATION_CACHE_SCHEMA_VERSION = 1;
const HYDRATION_CACHE_DB_NAME = "zxcz-code-hydration-cache";
const HYDRATION_CACHE_STORE_NAME = "snapshots";
const HYDRATION_CACHE_DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
const HYDRATION_CACHE_MAX_ENTRIES = 32;

export interface HydrationCacheKey {
  readonly environmentId: string;
  readonly backendId: string;
}

export interface HydrationCacheRecord<T = unknown> {
  readonly schemaVersion: number;
  readonly environmentId: string;
  readonly backendId: string;
  readonly snapshotSequence: number;
  readonly savedAtMs: number;
  readonly payload: T;
}

export interface HydrationCacheBackend {
  readonly get: (key: string) => Effect.Effect<unknown>;
  /**
   * Atomically read-compare-write and enforce maxEntries eviction in a single
   * transaction; resolves true only after the transaction commits.
   */
  readonly putIf: (
    key: string,
    value: unknown,
    shouldWrite: (existing: unknown) => boolean,
    maxEntries?: number,
  ) => Effect.Effect<boolean>;
  /** Atomically delete only if the current stored value still matches the predicate. */
  readonly deleteIf: (
    key: string,
    shouldDelete: (existing: unknown) => boolean,
  ) => Effect.Effect<boolean>;
  readonly delete: (key: string) => Effect.Effect<void>;
  readonly clear: Effect.Effect<void>;
}

export function hydrationCacheStorageKey(key: HydrationCacheKey): string {
  return `${key.environmentId}\u0000${key.backendId}`;
}

export function isIndexedDbAvailable(
  env: { readonly indexedDB?: unknown } = globalThis as { readonly indexedDB?: unknown },
): boolean {
  try {
    return typeof env.indexedDB === "object" && env.indexedDB !== null;
  } catch {
    return false;
  }
}

function readSavedAtMs(raw: unknown): number {
  return raw !== null &&
    typeof raw === "object" &&
    typeof (raw as { readonly savedAtMs?: unknown }).savedAtMs === "number"
    ? (raw as { readonly savedAtMs: number }).savedAtMs
    : 0;
}

/** In-memory backend for environments without IndexedDB (React Native, Node, tests). */
export function makeMemoryHydrationBackend(): HydrationCacheBackend {
  const store = new Map<string, unknown>();
  return {
    get: (key) => Effect.sync(() => store.get(key)),
    putIf: (key, value, shouldWrite, maxEntries) =>
      Effect.sync(() => {
        if (!shouldWrite(store.get(key))) return false;
        store.set(key, value);
        if (maxEntries !== undefined && store.size > maxEntries) {
          const entries = [...store.entries()]
            .map(([entryKey, raw]) => ({ key: entryKey, savedAtMs: readSavedAtMs(raw) }))
            .sort((left, right) => left.savedAtMs - right.savedAtMs);
          const excess = entries.length - maxEntries;
          for (let index = 0; index < excess; index += 1) {
            store.delete(entries[index]!.key);
          }
        }
        return true;
      }),
    deleteIf: (key, shouldDelete) =>
      Effect.sync(() => {
        if (!store.has(key) || !shouldDelete(store.get(key))) return false;
        store.delete(key);
        return true;
      }),
    delete: (key) =>
      Effect.sync(() => {
        store.delete(key);
      }),
    clear: Effect.sync(() => {
      store.clear();
    }),
  };
}

/**
 * Lightweight IndexedDB backend with single-transaction atomic compare-and-put
 * + overflow eviction, versionchange handling, and retryable fail-safe open.
 */
export function makeIndexedDbHydrationBackend(options?: {
  readonly dbName?: string;
  readonly storeName?: string;
  readonly schemaVersion?: number;
  readonly indexedDB?: IDBFactory;
}): HydrationCacheBackend {
  const dbName = options?.dbName ?? HYDRATION_CACHE_DB_NAME;
  const storeName = options?.storeName ?? HYDRATION_CACHE_STORE_NAME;
  const version = options?.schemaVersion ?? HYDRATION_CACHE_SCHEMA_VERSION;
  const factory = (() => {
    try {
      return options?.indexedDB ?? (globalThis as { readonly indexedDB?: IDBFactory }).indexedDB;
    } catch {
      return undefined;
    }
  })();

  if (factory === undefined) {
    return makeMemoryHydrationBackend();
  }

  let dbPromise: Promise<IDBDatabase | null> | null = null;

  const openDb = (): Promise<IDBDatabase | null> => {
    if (dbPromise !== null) return dbPromise;
    let settled = false;
    let currentPromise: Promise<IDBDatabase | null> | null = null;
    const clearIfCurrent = () => {
      if (currentPromise !== null && dbPromise === currentPromise) {
        dbPromise = null;
      }
    };
    const pending = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const request = factory.open(dbName, version);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (db.objectStoreNames.contains(storeName)) {
            db.deleteObjectStore(storeName);
          }
          db.createObjectStore(storeName);
        };
        request.onsuccess = () => {
          const db = request.result;
          if (settled) {
            db.close();
            return;
          }
          settled = true;
          db.onversionchange = () => {
            db.close();
            clearIfCurrent();
          };
          resolve(db);
        };
        request.onerror = () => {
          if (settled) return;
          settled = true;
          clearIfCurrent();
          resolve(null);
        };
        request.onblocked = () => {
          if (settled) return;
          settled = true;
          clearIfCurrent();
          resolve(null);
        };
      } catch {
        if (!settled) {
          settled = true;
          clearIfCurrent();
          resolve(null);
        }
      }
    });
    // Never cache a failed open permanently so transient failures can recover.
    currentPromise = pending.then((db) => {
      if (db === null) {
        clearIfCurrent();
      }
      return db;
    });
    dbPromise = currentPromise;
    return currentPromise;
  };

  const runReadTx = <A, F = A>(
    op: (store: IDBObjectStore) => IDBRequest<A>,
    fallback: F,
  ): Effect.Effect<A | F> =>
    Effect.promise(async () => {
      const db = await openDb();
      if (db === null) return fallback;
      return await new Promise<A | F>((resolve) => {
        try {
          const tx = db.transaction(storeName, "readonly");
          const req = op(tx.objectStore(storeName));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(fallback);
          tx.onerror = () => resolve(fallback);
          tx.onabort = () => resolve(fallback);
        } catch {
          resolve(fallback);
        }
      });
    });

  const runWriteTx = (
    op: (store: IDBObjectStore, markResult: (changed: boolean) => void) => void,
  ): Effect.Effect<boolean> =>
    Effect.promise(async () => {
      const db = await openDb();
      if (db === null) return false;
      return await new Promise<boolean>((resolve) => {
        let changed = false;
        try {
          const tx = db.transaction(storeName, "readwrite");
          op(tx.objectStore(storeName), (value) => {
            changed = value;
          });
          tx.oncomplete = () => resolve(changed);
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
    });

  return {
    get: (key) => runReadTx<unknown>((store) => store.get(key), undefined),
    putIf: (key, value, shouldWrite, maxEntries) =>
      runWriteTx((store, markResult) => {
        const getReq = store.get(key);
        getReq.onsuccess = () => {
          if (!shouldWrite(getReq.result)) {
            markResult(false);
            return;
          }
          store.put(value, key);
          markResult(true);
          if (maxEntries === undefined) return;
          // Evict oldest records inside the same readwrite transaction so concurrent
          // writes from other tabs can never be deleted by a stale enumeration.
          const collected: Array<{ readonly key: IDBValidKey; readonly savedAtMs: number }> = [];
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (cursor !== null) {
              collected.push({ key: cursor.key, savedAtMs: readSavedAtMs(cursor.value) });
              cursor.continue();
              return;
            }
            if (collected.length <= maxEntries) return;
            collected.sort((left, right) => left.savedAtMs - right.savedAtMs);
            const excess = collected.length - maxEntries;
            for (let index = 0; index < excess; index += 1) {
              store.delete(collected[index]!.key);
            }
          };
        };
      }),
    deleteIf: (key, shouldDelete) =>
      runWriteTx((store, markResult) => {
        const getReq = store.get(key);
        getReq.onsuccess = () => {
          if (getReq.result === undefined || !shouldDelete(getReq.result)) {
            markResult(false);
            return;
          }
          store.delete(key);
          markResult(true);
        };
      }),
    delete: (key) =>
      runWriteTx((store, markResult) => {
        store.delete(key);
        markResult(true);
      }).pipe(Effect.asVoid),
    clear: runWriteTx((store, markResult) => {
      store.clear();
      markResult(true);
    }).pipe(Effect.asVoid),
  };
}

function isValidHydrationRecord(
  raw: unknown,
  expectedKey: HydrationCacheKey,
  schemaVersion: number,
  nowMs: number,
  ttlMs: number,
): raw is HydrationCacheRecord {
  if (raw === null || typeof raw !== "object") return false;
  const candidate = raw as Partial<HydrationCacheRecord>;
  if (candidate.schemaVersion !== schemaVersion) return false;
  if (candidate.environmentId !== expectedKey.environmentId) return false;
  if (candidate.backendId !== expectedKey.backendId) return false;
  if (
    typeof candidate.snapshotSequence !== "number" ||
    !Number.isInteger(candidate.snapshotSequence) ||
    candidate.snapshotSequence < 0
  ) {
    return false;
  }
  if (
    typeof candidate.savedAtMs !== "number" ||
    !Number.isFinite(candidate.savedAtMs) ||
    nowMs - candidate.savedAtMs > ttlMs
  ) {
    return false;
  }
  return Object.hasOwn(candidate, "payload");
}

export interface HydrationCacheShape {
  readonly read: <T>(
    key: HydrationCacheKey,
    validate?: (payload: unknown) => payload is T,
  ) => Effect.Effect<Option.Option<HydrationCacheRecord<T>>>;
  readonly write: <T>(
    input: HydrationCacheKey & {
      readonly snapshotSequence: number;
      readonly payload: T;
      readonly authoritative?: boolean;
    },
  ) => Effect.Effect<boolean>;
  readonly invalidate: (key: HydrationCacheKey) => Effect.Effect<void>;
  readonly clear: Effect.Effect<void>;
}

export class HydrationCache extends Context.Service<HydrationCache, HydrationCacheShape>()(
  "@t3tools/client-runtime/connection/hydrationCache",
) {}

export function makeHydrationCache(options?: {
  readonly backend?: HydrationCacheBackend;
  readonly schemaVersion?: number;
  readonly ttlMs?: number;
  readonly maxEntries?: number;
}): Effect.Effect<HydrationCacheShape> {
  return Effect.sync(() => {
    const backend =
      options?.backend ??
      (isIndexedDbAvailable() ? makeIndexedDbHydrationBackend() : makeMemoryHydrationBackend());
    const schemaVersion = options?.schemaVersion ?? HYDRATION_CACHE_SCHEMA_VERSION;
    const ttlMs = options?.ttlMs ?? HYDRATION_CACHE_DEFAULT_TTL_MS;
    const maxEntries = options?.maxEntries ?? HYDRATION_CACHE_MAX_ENTRIES;

    const read: HydrationCacheShape["read"] = Effect.fn("HydrationCache.read")(function* <T>(
      key: HydrationCacheKey,
      validate?: (payload: unknown) => payload is T,
    ) {
      const storageKey = hydrationCacheStorageKey(key);
      const raw = yield* backend.get(storageKey);
      if (raw === undefined) {
        return Option.none<HydrationCacheRecord<T>>();
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (
        !isValidHydrationRecord(raw, key, schemaVersion, nowMs, ttlMs) ||
        (validate !== undefined && !validate(raw.payload))
      ) {
        yield* backend.deleteIf(
          storageKey,
          (current) =>
            !isValidHydrationRecord(current, key, schemaVersion, nowMs, ttlMs) ||
            (validate !== undefined && !validate(current.payload)),
        );
        return Option.none<HydrationCacheRecord<T>>();
      }
      return Option.some(raw as HydrationCacheRecord<T>);
    });

    const write: HydrationCacheShape["write"] = Effect.fn("HydrationCache.write")(function* <T>(
      input: HydrationCacheKey & {
        readonly snapshotSequence: number;
        readonly payload: T;
        readonly authoritative?: boolean;
      },
    ) {
      if (!Number.isInteger(input.snapshotSequence) || input.snapshotSequence < 0) {
        return false;
      }
      const storageKey = hydrationCacheStorageKey(input);
      const nowMs = yield* Clock.currentTimeMillis;
      const record: HydrationCacheRecord = {
        schemaVersion,
        environmentId: input.environmentId,
        backendId: input.backendId,
        snapshotSequence: input.snapshotSequence,
        savedAtMs: nowMs,
        payload: input.payload,
      };
      return yield* backend.putIf(
        storageKey,
        record,
        (existing) =>
          input.authoritative === true ||
          !(
            isValidHydrationRecord(existing, input, schemaVersion, nowMs, ttlMs) &&
            existing.snapshotSequence > input.snapshotSequence
          ),
        maxEntries,
      );
    });

    const invalidate: HydrationCacheShape["invalidate"] = (key) =>
      backend.delete(hydrationCacheStorageKey(key));

    return {
      read,
      write,
      invalidate,
      clear: backend.clear,
    };
  });
}

export const layer = (options?: Parameters<typeof makeHydrationCache>[0]) =>
  Layer.effect(HydrationCache, makeHydrationCache(options));
