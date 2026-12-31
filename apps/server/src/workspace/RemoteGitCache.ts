const DEFAULT_CACHE_TTL_MS = 5_000;
const DEFAULT_ERROR_BACKOFF_BASE_MS = 2_000;
const DEFAULT_ERROR_BACKOFF_MAX_MS = 15_000;
const DEFAULT_ERROR_BACKOFF_RESET_MS = 60_000;
const MAX_CACHE_ENTRIES = 64;
const MAX_REVIEW_SNAPSHOT_ENTRIES = 128;
const DEFAULT_REVIEW_SNAPSHOT_TTL_MS = 60_000;
const MAX_SCOPE_ENTRIES = 256;
const MAX_BACKOFF_ENTRIES_PER_SCOPE = 16;
const MAX_STALE_READ_RETRIES = 4;

interface CredentialBackoffState {
  consecutiveTransientErrors: number;
  errorBackoffUntil: number;
  lastTransientErrorAt: number;
  lastErrorRequestSeq: number;
  lastTransientError: unknown;
}

interface ScopeState {
  generation: number;
  activeWrites: number;
  readonly backoffByCredential: Map<string, CredentialBackoffState>;
}

interface CacheEntry {
  readonly scopeKey: string;
  readonly value: unknown;
  readonly expiresAt: number;
}

interface ReviewSnapshotEntry {
  readonly scopeKey: string;
  readonly generation: number;
  readonly snapshotId: string;
  readonly expiresAt: number;
}

interface RemoteGitCacheBucket {
  nextGeneration: number;
  nextRequestSeq: number;
  evictedGenerationFloor: number;
  readonly scopes: Map<string, ScopeState>;
  readonly entries: Map<string, CacheEntry>;
  readonly reviewSnapshots: Map<string, ReviewSnapshotEntry>;
  readonly staleReviewSnapshotKeys: Set<string>;
  readonly inFlight: Map<string, Promise<unknown>>;
}

function createBucket(): RemoteGitCacheBucket {
  return {
    nextGeneration: 0,
    nextRequestSeq: 0,
    evictedGenerationFloor: 0,
    scopes: new Map(),
    entries: new Map(),
    reviewSnapshots: new Map(),
    staleReviewSnapshotKeys: new Set(),
    inFlight: new Map(),
  };
}

const defaultRemoteGitCacheBucket = createBucket();
const cacheBucketsByTransport = new WeakMap<typeof fetch, RemoteGitCacheBucket>();

export function isDefaultRemoteTransport(transport: typeof fetch | undefined): boolean {
  return transport === undefined || transport === globalThis.fetch;
}

function getCacheBucket(transport: typeof fetch | undefined): RemoteGitCacheBucket {
  if (isDefaultRemoteTransport(transport)) {
    return defaultRemoteGitCacheBucket;
  }
  const custom = transport!;
  let bucket = cacheBucketsByTransport.get(custom);
  if (!bucket) {
    bucket = createBucket();
    cacheBucketsByTransport.set(custom, bucket);
  }
  return bucket;
}

function makeScopeKey(mcpEndpoint: string, remoteProject: string): string {
  return `${mcpEndpoint}\0${remoteProject}`;
}

function evictIdleScopesIfNeeded(bucket: RemoteGitCacheBucket): void {
  if (bucket.scopes.size < MAX_SCOPE_ENTRIES) return;
  for (const [key, state] of bucket.scopes) {
    if (bucket.scopes.size < MAX_SCOPE_ENTRIES) break;
    if (state.activeWrites > 0) continue;
    bucket.evictedGenerationFloor = Math.max(bucket.evictedGenerationFloor, state.generation);
    bucket.scopes.delete(key);
  }
}

function getScopeState(bucket: RemoteGitCacheBucket, scopeKey: string): ScopeState | undefined {
  const existing = bucket.scopes.get(scopeKey);
  if (!existing) return undefined;
  bucket.scopes.delete(scopeKey);
  bucket.scopes.set(scopeKey, existing);
  return existing;
}

function getOrCreateScopeState(bucket: RemoteGitCacheBucket, scopeKey: string): ScopeState {
  const existing = getScopeState(bucket, scopeKey);
  if (existing) return existing;
  evictIdleScopesIfNeeded(bucket);
  const created: ScopeState = {
    generation: bucket.evictedGenerationFloor,
    activeWrites: 0,
    backoffByCredential: new Map(),
  };
  bucket.scopes.set(scopeKey, created);
  return created;
}

function getScopeGeneration(bucket: RemoteGitCacheBucket, scopeKey: string): number {
  return bucket.scopes.get(scopeKey)?.generation ?? bucket.evictedGenerationFloor;
}

function isScopeWriteActive(bucket: RemoteGitCacheBucket, scopeKey: string): boolean {
  return (bucket.scopes.get(scopeKey)?.activeWrites ?? 0) > 0;
}

function purgeScopeEntries(bucket: RemoteGitCacheBucket, scopeKey: string): void {
  for (const [key, entry] of bucket.entries) {
    if (entry.scopeKey === scopeKey) {
      bucket.entries.delete(key);
    }
  }
  // Keep reviewSnapshots entries so getRememberedRemoteReviewSnapshot can detect write-induced
  // generation mismatch and fail closed instead of silently bypassing stage-2 drift checks.
}

type RememberedReviewSnapshotLookup =
  | { readonly kind: "never_recorded" }
  | { readonly kind: "valid"; readonly fingerprint: string }
  | { readonly kind: "expired" }
  | { readonly kind: "invalidated_by_write" };

const MAX_STALE_REVIEW_SNAPSHOT_KEYS = 512;

function markReviewSnapshotStale(bucket: RemoteGitCacheBucket, fullKey: string): void {
  bucket.staleReviewSnapshotKeys.delete(fullKey);
  bucket.staleReviewSnapshotKeys.add(fullKey);
  while (bucket.staleReviewSnapshotKeys.size > MAX_STALE_REVIEW_SNAPSHOT_KEYS) {
    const oldest = bucket.staleReviewSnapshotKeys.values().next().value;
    if (oldest === undefined) break;
    bucket.staleReviewSnapshotKeys.delete(oldest);
  }
}

export function rememberRemoteReviewSnapshot(input: {
  readonly transport?: typeof fetch | undefined;
  readonly mcpEndpoint: string;
  readonly remoteProject: string;
  readonly targetKey: string;
  readonly fingerprint: string;
  readonly ttlMs?: number | undefined;
}): void {
  const bucket = getCacheBucket(input.transport);
  const scopeKey = makeScopeKey(input.mcpEndpoint, input.remoteProject);
  const fullKey = `${scopeKey}\0${input.targetKey}`;
  const generation = getScopeGeneration(bucket, scopeKey);
  bucket.staleReviewSnapshotKeys.delete(fullKey);
  bucket.reviewSnapshots.delete(fullKey);
  bucket.reviewSnapshots.set(fullKey, {
    scopeKey,
    generation,
    snapshotId: input.fingerprint,
    expiresAt: performance.now() + (input.ttlMs ?? DEFAULT_REVIEW_SNAPSHOT_TTL_MS),
  });
  while (bucket.reviewSnapshots.size > MAX_REVIEW_SNAPSHOT_ENTRIES) {
    const oldest = bucket.reviewSnapshots.keys().next().value;
    if (oldest === undefined) break;
    bucket.reviewSnapshots.delete(oldest);
    markReviewSnapshotStale(bucket, oldest);
  }
}

export function getRememberedRemoteReviewSnapshot(input: {
  readonly transport?: typeof fetch | undefined;
  readonly mcpEndpoint: string;
  readonly remoteProject: string;
  readonly targetKey: string;
}): RememberedReviewSnapshotLookup {
  const bucket = getCacheBucket(input.transport);
  const scopeKey = makeScopeKey(input.mcpEndpoint, input.remoteProject);
  const fullKey = `${scopeKey}\0${input.targetKey}`;
  const entry = bucket.reviewSnapshots.get(fullKey);
  if (!entry) {
    return bucket.staleReviewSnapshotKeys.has(fullKey)
      ? { kind: "expired" }
      : { kind: "never_recorded" };
  }
  if (entry.generation !== getScopeGeneration(bucket, scopeKey)) {
    return { kind: "invalidated_by_write" };
  }
  if (entry.expiresAt <= performance.now()) {
    bucket.reviewSnapshots.delete(fullKey);
    markReviewSnapshotStale(bucket, fullKey);
    return { kind: "expired" };
  }
  return { kind: "valid", fingerprint: entry.snapshotId };
}

function bumpScopeGeneration(bucket: RemoteGitCacheBucket, scopeKey: string): ScopeState {
  const state = getOrCreateScopeState(bucket, scopeKey);
  bucket.nextGeneration += 1;
  state.generation = bucket.nextGeneration;
  state.backoffByCredential.clear();
  purgeScopeEntries(bucket, scopeKey);
  return state;
}

export function beginRemoteWrite(
  transport: typeof fetch | undefined,
  mcpEndpoint: string,
  remoteProject: string,
): void {
  const bucket = getCacheBucket(transport);
  const scopeKey = makeScopeKey(mcpEndpoint, remoteProject);
  const state = bumpScopeGeneration(bucket, scopeKey);
  state.activeWrites += 1;
}

export function endRemoteWrite(
  transport: typeof fetch | undefined,
  mcpEndpoint: string,
  remoteProject: string,
): void {
  const bucket = getCacheBucket(transport);
  const scopeKey = makeScopeKey(mcpEndpoint, remoteProject);
  const state = bumpScopeGeneration(bucket, scopeKey);
  state.activeWrites = Math.max(0, state.activeWrites - 1);
}

export function invalidateRemoteGitCacheForProject(
  transport: typeof fetch | undefined,
  mcpEndpoint: string,
  remoteProject: string,
): void {
  const bucket = getCacheBucket(transport);
  const scopeKey = makeScopeKey(mcpEndpoint, remoteProject);
  bumpScopeGeneration(bucket, scopeKey);
}

function deepFreezeCacheValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreezeCacheValue(item);
    }
    return Object.freeze(value);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  for (const prop of Object.values(value as Record<string, unknown>)) {
    deepFreezeCacheValue(prop);
  }
  return Object.freeze(value);
}

function raceWithCallerAbort<A>(promise: Promise<A>, signal: AbortSignal): Promise<A> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function encodeCacheOptionalString(
  value: string | undefined,
): readonly ["u"] | readonly ["s", string] {
  return value === undefined ? ["u"] : ["s", value];
}

export function encodeCacheNullableString(
  value: string | null | undefined,
): readonly ["u"] | readonly ["n"] | readonly ["s", string] {
  if (value === undefined) return ["u"];
  if (value === null) return ["n"];
  return ["s", value];
}

export function encodeCacheOptionalBoolean(
  value: boolean | undefined,
): readonly ["u"] | readonly ["b", boolean] {
  return value === undefined ? ["u"] : ["b", value];
}

function storeCacheEntry<A>(
  bucket: RemoteGitCacheBucket,
  scopeKey: string,
  cacheKey: string,
  value: A,
  ttlMs: number,
  storeNow: number,
): A {
  const frozen = deepFreezeCacheValue(value);
  for (const [entryKey, entry] of bucket.entries) {
    if (entry.expiresAt <= storeNow) {
      bucket.entries.delete(entryKey);
    }
  }
  bucket.entries.delete(cacheKey);
  while (bucket.entries.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = bucket.entries.keys().next().value;
    if (oldestKey === undefined) break;
    bucket.entries.delete(oldestKey);
  }
  bucket.entries.set(cacheKey, {
    scopeKey,
    value: frozen,
    expiresAt: storeNow + ttlMs,
  });
  return frozen;
}

function storeBackoffEntry(
  state: ScopeState,
  backoffKey: string,
  entry: CredentialBackoffState,
  now: number,
): void {
  state.backoffByCredential.delete(backoffKey);
  if (state.backoffByCredential.size >= MAX_BACKOFF_ENTRIES_PER_SCOPE) {
    for (const [existingKey, existing] of state.backoffByCredential) {
      if (existing.errorBackoffUntil <= now) {
        state.backoffByCredential.delete(existingKey);
      }
    }
  }
  while (state.backoffByCredential.size >= MAX_BACKOFF_ENTRIES_PER_SCOPE) {
    const oldestKey = state.backoffByCredential.keys().next().value;
    if (oldestKey === undefined) break;
    state.backoffByCredential.delete(oldestKey);
  }
  state.backoffByCredential.set(backoffKey, entry);
}

export async function runCachedRemoteGitRead<A>(input: {
  readonly transport: typeof fetch | undefined;
  readonly mcpEndpoint: string;
  readonly remoteProject: string;
  readonly cacheKey: string;
  readonly credentialKey?: string | undefined;
  readonly backoffCategory?: string | undefined;
  readonly ttlMs?: number | undefined;
  readonly callerSignal: AbortSignal;
  readonly isCacheable?: ((value: NoInfer<A>) => boolean) | undefined;
  readonly isTransientError?: ((error: unknown) => boolean) | undefined;
  readonly errorBackoffBaseMs?: number | undefined;
  readonly errorBackoffMaxMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly run: () => Promise<A>;
}): Promise<A> {
  const bucket = getCacheBucket(input.transport);
  const scopeKey = makeScopeKey(input.mcpEndpoint, input.remoteProject);
  const credentialKey = input.credentialKey ?? "";
  const backoffCategory = input.backoffCategory ?? "default";
  const backoffKey = `${credentialKey}\0${backoffCategory}`;
  const ttlMs = Math.max(1, Math.floor(input.ttlMs ?? DEFAULT_CACHE_TTL_MS));
  const readNow = input.now ?? (() => performance.now());

  const executeAttempt = async (attempt: number): Promise<A> => {
    if (input.callerSignal.aborted) {
      throw input.callerSignal.reason ?? new Error("Aborted");
    }
    const now = readNow();
    const startGen = getScopeGeneration(bucket, scopeKey);
    const writeActive = isScopeWriteActive(bucket, scopeKey);
    if (!writeActive) {
      const cached = bucket.entries.get(input.cacheKey);
      if (cached) {
        if (cached.expiresAt > now) {
          bucket.entries.delete(input.cacheKey);
          bucket.entries.set(input.cacheKey, cached);
          return cached.value as A;
        }
        bucket.entries.delete(input.cacheKey);
      }
    }

    const inFlightKey = `${input.cacheKey}\0${startGen}`;
    let shared = bucket.inFlight.get(inFlightKey) as Promise<A> | undefined;
    if (!shared) {
      if (!writeActive) {
        const backoff = bucket.scopes.get(scopeKey)?.backoffByCredential.get(backoffKey);
        if (
          backoff &&
          backoff.errorBackoffUntil > now &&
          backoff.lastTransientError !== undefined
        ) {
          throw backoff.lastTransientError;
        }
      }
      bucket.nextRequestSeq += 1;
      const requestSeq = bucket.nextRequestSeq;
      shared = input
        .run()
        .then(
          (value) => {
            const latestState = bucket.scopes.get(scopeKey);
            if (latestState && latestState.generation === startGen) {
              const existingBackoff = latestState.backoffByCredential.get(backoffKey);
              // Only a request started at or after the failure that armed backoff may clear it.
              if (existingBackoff && requestSeq >= existingBackoff.lastErrorRequestSeq) {
                latestState.backoffByCredential.delete(backoffKey);
              }
            }
            if (
              getScopeGeneration(bucket, scopeKey) === startGen &&
              !isScopeWriteActive(bucket, scopeKey) &&
              (input.isCacheable?.(value) ?? true)
            ) {
              return storeCacheEntry(bucket, scopeKey, input.cacheKey, value, ttlMs, readNow());
            }
            return value;
          },
          (err: unknown) => {
            if (
              input.isTransientError?.(err) === true &&
              getScopeGeneration(bucket, scopeKey) === startGen &&
              !isScopeWriteActive(bucket, scopeKey)
            ) {
              const state = getOrCreateScopeState(bucket, scopeKey);
              const errNow = readNow();
              const prev = state.backoffByCredential.get(backoffKey);
              if (!prev || errNow >= prev.errorBackoffUntil) {
                const resetStreak =
                  prev !== undefined &&
                  prev.lastTransientErrorAt > 0 &&
                  errNow - prev.lastTransientErrorAt > DEFAULT_ERROR_BACKOFF_RESET_MS;
                const consecutiveTransientErrors =
                  prev === undefined || resetStreak ? 1 : prev.consecutiveTransientErrors + 1;
                const baseMs = Math.max(
                  1,
                  Math.floor(input.errorBackoffBaseMs ?? DEFAULT_ERROR_BACKOFF_BASE_MS),
                );
                const maxMs = Math.max(
                  baseMs,
                  Math.floor(input.errorBackoffMaxMs ?? DEFAULT_ERROR_BACKOFF_MAX_MS),
                );
                const exponent = Math.min(consecutiveTransientErrors - 1, 10);
                const delayMs = Math.min(maxMs, baseMs * 2 ** exponent);
                storeBackoffEntry(
                  state,
                  backoffKey,
                  {
                    consecutiveTransientErrors,
                    errorBackoffUntil: errNow + delayMs,
                    lastTransientErrorAt: errNow,
                    lastErrorRequestSeq: Math.max(prev?.lastErrorRequestSeq ?? 0, requestSeq),
                    lastTransientError: err,
                  },
                  errNow,
                );
              } else if (requestSeq > prev.lastErrorRequestSeq) {
                // Keep the active window intact while recording the newer failing sequence so earlier in-flight successes cannot clear it.
                storeBackoffEntry(
                  state,
                  backoffKey,
                  {
                    ...prev,
                    lastErrorRequestSeq: requestSeq,
                  },
                  errNow,
                );
              }
            }
            throw err;
          },
        )
        .finally(() => {
          if (bucket.inFlight.get(inFlightKey) === shared) {
            bucket.inFlight.delete(inFlightKey);
          }
        });
      // Prevent unhandled rejections if all callers abort before the shared read settles.
      shared.catch(() => undefined);
      bucket.inFlight.set(inFlightKey, shared);
    }

    const result = await raceWithCallerAbort(shared, input.callerSignal);
    const currentGen = getScopeGeneration(bucket, scopeKey);
    if (currentGen !== startGen) {
      if (input.callerSignal.aborted) {
        throw input.callerSignal.reason ?? new Error("Aborted");
      }
      // If a remote write/job is still active, return the live uncached snapshot without spinning.
      if (isScopeWriteActive(bucket, scopeKey)) {
        return result;
      }
      if (attempt < MAX_STALE_READ_RETRIES) {
        return executeAttempt(attempt + 1);
      }
      throw new Error("Remote workspace changed concurrently during read.");
    }

    return result;
  };

  return executeAttempt(0);
}
