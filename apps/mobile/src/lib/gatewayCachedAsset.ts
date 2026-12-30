import type { EnvironmentId } from "@t3tools/contracts";
import { fetch as expoFetch } from "expo/fetch";
import { useEffect, useState, useSyncExternalStore } from "react";

import {
  getEnvironmentGatewayHeadersVersion,
  sameOriginHeadersForEnvironmentUrl,
  subscribeEnvironmentGatewayHeaders,
} from "./environmentGatewayHeaders";

const CACHE_DIR_NAME = "zxcz-gateway-assets";
const LEGACY_CACHE_DIR_NAME = "t3-gateway-assets";
export const GATEWAY_CACHE_MAX_ASSETS = 96;
export const GATEWAY_CACHE_MAX_BYTES = 50 * 1024 * 1024;
export const GATEWAY_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;

interface CachedAssetEntry {
  readonly uri: string;
  readonly key: string;
  readonly version: number;
  readonly sizeBytes: number;
  lastAccessedAt: number;
}

export interface SweepGatewayAssetCacheOptions {
  readonly nowMs?: number;
  readonly maxAgeMs?: number;
  readonly maxBytes?: number;
  readonly maxCount?: number;
  readonly evictStaleVersions?: boolean;
}

const completedCache = new Map<string, CachedAssetEntry>();
const inFlightDownloads = new Map<string, Promise<string>>();
const activeFileUris = new Map<string, number>();
let hasSweptAtStartup = false;
let activeSweep: Promise<void> = Promise.resolve();

function retainActiveFile(uri: string): void {
  activeFileUris.set(uri, (activeFileUris.get(uri) ?? 0) + 1);
}

function releaseActiveFile(uri: string): void {
  const count = activeFileUris.get(uri) ?? 0;
  if (count <= 1) {
    activeFileUris.delete(uri);
  } else {
    activeFileUris.set(uri, count - 1);
  }
}

function deleteCompletedCacheEntriesForUri(uri: string): void {
  for (const [key, entry] of completedCache) {
    if (entry.uri === uri) {
      completedCache.delete(key);
    }
  }
}

async function hashCacheKey(input: string): Promise<string> {
  const { CryptoDigestAlgorithm, digestStringAsync } = await import("expo-crypto");
  return digestStringAsync(CryptoDigestAlgorithm.SHA256, input);
}

function fileExtensionFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const dot = pathname.lastIndexOf(".");
    if (dot >= 0) {
      const ext = pathname.slice(dot).toLowerCase();
      if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return "";
}

async function runSweepGatewayAssetCache(options?: SweepGatewayAssetCacheOptions): Promise<void> {
  const now = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? GATEWAY_CACHE_MAX_AGE_MS;
  const maxBytes = options?.maxBytes ?? GATEWAY_CACHE_MAX_BYTES;
  const maxCount = options?.maxCount ?? GATEWAY_CACHE_MAX_ASSETS;

  try {
    const { Directory, File, Paths } = await import("expo-file-system");
    const legacyDirectory = new Directory(Paths.cache, LEGACY_CACHE_DIR_NAME);
    const directory = new Directory(Paths.cache, CACHE_DIR_NAME);
    const directories = [legacyDirectory, directory].filter((candidate) => candidate.exists);
    if (directories.length === 0) {
      return;
    }

    const currentVersion = getEnvironmentGatewayHeadersVersion();
    const liveUris = new Set<string>();
    const accessTimeByUri = new Map<string, number>();
    for (const [key, entry] of completedCache) {
      if (entry.version !== currentVersion) {
        completedCache.delete(key);
      } else {
        liveUris.add(entry.uri);
        accessTimeByUri.set(entry.uri, entry.lastAccessedAt);
      }
    }

    const retained: Array<{
      readonly file: InstanceType<typeof File>;
      readonly sizeBytes: number;
      readonly sortTime: number;
      readonly isActive: boolean;
    }> = [];

    for (const currentDirectory of directories) {
      const isLegacyDirectory = currentDirectory === legacyDirectory;
      let entries: ReturnType<InstanceType<typeof Directory>["list"]>;
      try {
        entries = currentDirectory.list();
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!(entry instanceof File)) {
          continue;
        }
        const isActive = activeFileUris.has(entry.uri);
        const sizeBytes = typeof entry.size === "number" && entry.size > 0 ? entry.size : 0;
        const fileTime = entry.lastModified ?? entry.modificationTime ?? null;
        const knownAccess = accessTimeByUri.get(entry.uri);
        const effectiveTime = fileTime ?? knownAccess ?? 0;
        // Legacy cache files never join liveUris in a new session; bound them only by 24h age and the shared capacity pool.
        const isStaleVersion =
          !isLegacyDirectory && options?.evictStaleVersions === true && !liveUris.has(entry.uri);
        const isExpired = fileTime === null ? knownAccess === undefined : now - fileTime > maxAgeMs;

        if (!isActive && (isStaleVersion || isExpired)) {
          try {
            entry.delete();
          } catch {
            // Ignore cache eviction errors.
          }
          deleteCompletedCacheEntriesForUri(entry.uri);
          continue;
        }

        retained.push({
          file: entry,
          sizeBytes,
          sortTime: Math.max(effectiveTime, knownAccess ?? 0),
          isActive,
        });
      }
    }

    let remainingCount = retained.length;
    let totalBytes = retained.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (remainingCount > maxCount || totalBytes > maxBytes) {
      const evictable = retained
        .filter((item) => !item.isActive)
        .sort((left, right) => left.sortTime - right.sortTime);
      for (const item of evictable) {
        if (remainingCount <= maxCount && totalBytes <= maxBytes) {
          break;
        }
        try {
          item.file.delete();
        } catch {
          // Ignore cache eviction errors.
        }
        deleteCompletedCacheEntriesForUri(item.file.uri);
        remainingCount -= 1;
        totalBytes -= item.sizeBytes;
      }
    }

    if (legacyDirectory.exists) {
      try {
        if (legacyDirectory.list().length === 0) {
          legacyDirectory.delete();
        }
      } catch {
        // Ignore legacy directory cleanup errors.
      }
    }
  } catch {
    // Ignore filesystem inspection errors during best-effort cache sweeps.
  }
}

/**
 * Sweeps the gateway asset cache directory by age, file count, and total size while leaving
 * files belonging to active downloads untouched.
 */
export function sweepGatewayAssetCache(options?: SweepGatewayAssetCacheOptions): Promise<void> {
  const next = activeSweep.then(() => runSweepGatewayAssetCache(options));
  activeSweep = next.catch(() => {});
  return next;
}

subscribeEnvironmentGatewayHeaders(() => {
  void sweepGatewayAssetCache({ evictStaleVersions: true });
});

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Downloads via `expo/fetch` (`redirect: "manual"`) to a local file so native loaders never hold secrets, isolating shared in-flight downloads from per-caller aborts. */
export async function downloadGatewayAssetToLocalUri(input: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
  readonly cacheKey?: string;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const headers = sameOriginHeadersForEnvironmentUrl(input.environmentId, input.url);
  if (headers === undefined || !/^https?:\/\//i.test(input.url)) {
    return input.url;
  }
  if (!hasSweptAtStartup) {
    hasSweptAtStartup = true;
    void sweepGatewayAssetCache();
  }
  const version = getEnvironmentGatewayHeadersVersion();
  const entryKey = `${input.environmentId}:${version}:${input.cacheKey ?? input.url}`;
  const cached = completedCache.get(entryKey);
  if (cached !== undefined) {
    cached.lastAccessedAt = Date.now();
    completedCache.delete(entryKey);
    completedCache.set(entryKey, cached);
    return cached.uri;
  }

  let downloadPromise = inFlightDownloads.get(entryKey);
  if (downloadPromise === undefined) {
    downloadPromise = (async () => {
      const [{ Directory, File, Paths }, hash] = await Promise.all([
        import("expo-file-system"),
        hashCacheKey(entryKey),
      ]);
      const directory = new Directory(Paths.cache, CACHE_DIR_NAME);
      if (!directory.exists) {
        directory.create();
      }
      const ext = fileExtensionFromUrl(input.url);
      const fileName = `gw-${hash}${ext}`;
      const file = new File(directory, fileName);
      retainActiveFile(file.uri);
      let committed = false;
      try {
        const response = await expoFetch(input.url, {
          headers: { ...headers },
          redirect: "manual",
        });
        if (response.status >= 300 && response.status < 400) {
          throw new Error(`Refused redirect (${response.status}) while loading gateway asset.`);
        }
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} while loading gateway asset.`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        await file.write(bytes);

        completedCache.set(entryKey, {
          uri: file.uri,
          key: entryKey,
          version,
          sizeBytes: bytes.byteLength,
          lastAccessedAt: Date.now(),
        });
        committed = true;

        const legacyDirectory = new Directory(Paths.cache, LEGACY_CACHE_DIR_NAME);
        const candidates: Array<{
          readonly uri: string;
          readonly sizeBytes: number;
          readonly sortTime: number;
          readonly isProtected: boolean;
          readonly cacheKey?: string;
          readonly file?: InstanceType<typeof File>;
        }> = [];

        if (legacyDirectory.exists) {
          let legacyEntries: ReturnType<InstanceType<typeof Directory>["list"]> = [];
          try {
            legacyEntries = legacyDirectory.list();
          } catch {
            legacyEntries = [];
          }
          for (const entry of legacyEntries) {
            if (!(entry instanceof File)) {
              continue;
            }
            const sizeBytes = typeof entry.size === "number" && entry.size > 0 ? entry.size : 0;
            const fileTime = entry.lastModified ?? entry.modificationTime ?? 0;
            candidates.push({
              uri: entry.uri,
              sizeBytes,
              sortTime: fileTime,
              isProtected: entry.uri === file.uri || activeFileUris.has(entry.uri),
              file: entry,
            });
          }
        }

        for (const [key, entry] of completedCache) {
          candidates.push({
            uri: entry.uri,
            sizeBytes: entry.sizeBytes,
            sortTime: entry.lastAccessedAt,
            isProtected: entry.uri === file.uri || activeFileUris.has(entry.uri),
            cacheKey: key,
          });
        }

        let remainingCount = candidates.length;
        let totalCachedBytes = candidates.reduce((sum, item) => sum + item.sizeBytes, 0);
        if (
          remainingCount > GATEWAY_CACHE_MAX_ASSETS ||
          totalCachedBytes > GATEWAY_CACHE_MAX_BYTES
        ) {
          const evictable = candidates
            .filter((item) => !item.isProtected)
            .sort((left, right) => left.sortTime - right.sortTime);
          for (const evicted of evictable) {
            if (
              remainingCount <= GATEWAY_CACHE_MAX_ASSETS &&
              totalCachedBytes <= GATEWAY_CACHE_MAX_BYTES
            ) {
              break;
            }
            if (evicted.cacheKey !== undefined) {
              completedCache.delete(evicted.cacheKey);
            }
            remainingCount -= 1;
            totalCachedBytes -= evicted.sizeBytes;
            try {
              (evicted.file ?? new File(evicted.uri)).delete();
            } catch {
              // Ignore cache eviction errors.
            }
          }
          if (legacyDirectory.exists) {
            try {
              if (legacyDirectory.list().length === 0) {
                legacyDirectory.delete();
              }
            } catch {
              // Ignore legacy directory cleanup errors.
            }
          }
        }
        return file.uri;
      } catch (error) {
        if (!committed) {
          try {
            if (file.exists) file.delete();
          } catch {
            // Ignore partial cache cleanup errors.
          }
        }
        throw error;
      } finally {
        releaseActiveFile(file.uri);
      }
    })().finally(() => {
      inFlightDownloads.delete(entryKey);
    });

    inFlightDownloads.set(entryKey, downloadPromise);
  }

  return awaitWithSignal(downloadPromise, input.signal);
}

export function __resetGatewayAssetCacheForTest(): void {
  completedCache.clear();
  inFlightDownloads.clear();
  activeFileUris.clear();
  hasSweptAtStartup = false;
  activeSweep = Promise.resolve();
}

/**
 * Resolves a remote URL to a local `file://` URI whenever Cloudflare Access gateway headers are
 * active for `environmentId`, returning the original URI synchronously when no gateway headers apply.
 */
export function useGatewaySafeUri(
  environmentId: EnvironmentId | null | undefined,
  uri: string | null,
  cacheKey?: string,
): { readonly uri: string | null; readonly loading: boolean; readonly error: string | null } {
  const gatewayVersion = useSyncExternalStore(
    subscribeEnvironmentGatewayHeaders,
    getEnvironmentGatewayHeadersVersion,
    getEnvironmentGatewayHeadersVersion,
  );
  const needsGatewayFetch =
    environmentId != null &&
    uri !== null &&
    /^https?:\/\//i.test(uri) &&
    sameOriginHeadersForEnvironmentUrl(environmentId, uri) !== undefined;
  const requestKey =
    needsGatewayFetch && uri !== null
      ? `${environmentId}:${gatewayVersion}:${cacheKey ?? uri}`
      : null;

  const [state, setState] = useState<{
    readonly key: string;
    readonly localUri: string | null;
    readonly error: string | null;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- downloads gateway-authenticated media with redirect:"manual" so native loaders never receive service-token headers
  useEffect(() => {
    if (!needsGatewayFetch || requestKey === null || environmentId == null || uri === null) {
      return;
    }
    const controller = new AbortController();
    void downloadGatewayAssetToLocalUri({
      environmentId,
      url: uri,
      ...(cacheKey === undefined ? {} : { cacheKey }),
      signal: controller.signal,
    }).then(
      (localUri) => {
        if (!controller.signal.aborted) {
          setState({ key: requestKey, localUri, error: null });
        }
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            key: requestKey,
            localUri: null,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      },
    );
    return () => controller.abort();
  }, [needsGatewayFetch, requestKey, environmentId, uri, cacheKey]);

  if (!needsGatewayFetch) {
    return { uri, loading: false, error: null };
  }
  const active = state?.key === requestKey ? state : null;
  return {
    uri: active?.localUri ?? null,
    loading: active === null,
    error: active?.error ?? null,
  };
}
