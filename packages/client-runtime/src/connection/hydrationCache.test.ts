import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  HYDRATION_CACHE_SCHEMA_VERSION,
  HydrationCache,
  hydrationCacheStorageKey,
  isIndexedDbAvailable,
  layer as hydrationCacheLayer,
  makeHydrationCache,
  makeIndexedDbHydrationBackend,
  makeMemoryHydrationBackend,
} from "./hydrationCache.ts";

describe("HydrationCache", () => {
  it.effect("hydrates cold-start snapshots keyed by (environmentId, backendId) monotonically", () =>
    Effect.gen(function* () {
      const backend = makeMemoryHydrationBackend();
      const cache = yield* HydrationCache.pipe(Effect.provide(hydrationCacheLayer({ backend })));
      const key = { environmentId: "env-1", backendId: "backend-a" };

      expect(Option.isNone(yield* cache.read(key))).toBe(true);

      expect(
        yield* cache.write({
          ...key,
          snapshotSequence: 42,
          payload: { threads: ["t1", "t2"] },
        }),
      ).toBe(true);

      // Older sequence from a stale tab must not overwrite a newer snapshot.
      expect(
        yield* cache.write({
          ...key,
          snapshotSequence: 40,
          payload: { threads: ["t1"] },
        }),
      ).toBe(false);

      const loaded = yield* cache.read<{ readonly threads: ReadonlyArray<string> }>(
        key,
        (payload): payload is { readonly threads: ReadonlyArray<string> } =>
          payload !== null &&
          typeof payload === "object" &&
          Array.isArray((payload as { readonly threads?: unknown }).threads),
      );
      expect(Option.isSome(loaded)).toBe(true);
      if (Option.isSome(loaded)) {
        expect(loaded.value.snapshotSequence).toBe(42);
        expect(loaded.value.payload).toEqual({ threads: ["t1", "t2"] });
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "evicts schema-version mismatches, expired records, and corrupted payloads fail-safely",
    () =>
      Effect.gen(function* () {
        const backend = makeMemoryHydrationBackend();
        const cache = yield* makeHydrationCache({
          backend,
          schemaVersion: HYDRATION_CACHE_SCHEMA_VERSION,
          ttlMs: 1_000,
        });
        const key = { environmentId: "env-1", backendId: "backend-b" };
        const storageKey = hydrationCacheStorageKey(key);

        // Corrupted payload in storage -> returns None and evicts cleanly.
        yield* backend.putIf(storageKey, "corrupted-non-object", () => true);
        expect(Option.isNone(yield* cache.read(key))).toBe(true);
        expect(yield* backend.get(storageKey)).toBeUndefined();

        // Schema version mismatch -> returns None and evicts cleanly.
        yield* backend.putIf(
          storageKey,
          {
            schemaVersion: HYDRATION_CACHE_SCHEMA_VERSION + 99,
            environmentId: key.environmentId,
            backendId: key.backendId,
            snapshotSequence: 10,
            savedAtMs: 0,
            payload: { ok: true },
          },
          () => true,
        );
        expect(Option.isNone(yield* cache.read(key))).toBe(true);
        expect(yield* backend.get(storageKey)).toBeUndefined();

        // Valid write expires after ttlMs.
        yield* cache.write({ ...key, snapshotSequence: 12, payload: { ok: true } });
        yield* TestClock.adjust("1500 millis");
        expect(Option.isNone(yield* cache.read(key))).toBe(true);
        expect(yield* backend.get(storageKey)).toBeUndefined();
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("evicts oldest entries when exceeding maxEntries", () =>
    Effect.gen(function* () {
      const backend = makeMemoryHydrationBackend();
      const cache = yield* makeHydrationCache({ backend, maxEntries: 2 });

      yield* cache.write({
        environmentId: "env-1",
        backendId: "b",
        snapshotSequence: 1,
        payload: 1,
      });
      yield* TestClock.adjust("10 millis");
      yield* cache.write({
        environmentId: "env-2",
        backendId: "b",
        snapshotSequence: 1,
        payload: 2,
      });
      yield* TestClock.adjust("10 millis");
      yield* cache.write({
        environmentId: "env-3",
        backendId: "b",
        snapshotSequence: 1,
        payload: 3,
      });

      expect(Option.isNone(yield* cache.read({ environmentId: "env-1", backendId: "b" }))).toBe(
        true,
      );
      expect(Option.isSome(yield* cache.read({ environmentId: "env-2", backendId: "b" }))).toBe(
        true,
      );
      expect(Option.isSome(yield* cache.read({ environmentId: "env-3", backendId: "b" }))).toBe(
        true,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("falls back fail-safely when indexedDB is unavailable or throws on access", () =>
    Effect.gen(function* () {
      expect(isIndexedDbAvailable({})).toBe(false);
      expect(
        isIndexedDbAvailable({
          get indexedDB() {
            throw new Error("SecurityError");
          },
        }),
      ).toBe(false);
      const fallbackBackend = makeIndexedDbHydrationBackend();
      const cache = yield* makeHydrationCache({ backend: fallbackBackend });
      expect(
        yield* cache.write({
          environmentId: "env-fallback",
          backendId: "b1",
          snapshotSequence: 5,
          payload: { ok: true },
        }),
      ).toBe(true);
      const loaded = yield* cache.read({ environmentId: "env-fallback", backendId: "b1" });
      expect(Option.isSome(loaded)).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
