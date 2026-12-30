/// <reference types="node" />

import * as NodeCrypto from "node:crypto";

import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface MockDiskFile {
  bytes: Uint8Array;
  lastModified: number;
}

const mocks = vi.hoisted(() => ({
  directories: new Set<string>(),
  files: new Map<string, MockDiskFile>(),
  deleted: vi.fn(),
  fetch: vi.fn(),
  now: 1_800_000_000_000,
}));

vi.mock("expo/fetch", () => ({
  fetch: (...args: unknown[]) => mocks.fetch(...args),
}));

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digestStringAsync: async (_algorithm: string, data: string) =>
    NodeCrypto.createHash("sha256").update(data).digest("hex"),
}));

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;

    constructor(...parts: Array<string | Directory>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }

    get exists(): boolean {
      return mocks.directories.has(this.uri);
    }

    create(): void {
      mocks.directories.add(this.uri);
    }

    delete(): void {
      mocks.directories.delete(this.uri);
    }

    list(): Array<File> {
      const prefix = `${this.uri}/`;
      return [...mocks.files.keys()]
        .filter((uri) => uri.startsWith(prefix) && !uri.slice(prefix.length).includes("/"))
        .map((uri) => new File(uri));
    }
  }

  class File {
    readonly uri: string;

    constructor(source: Directory | string, name?: string) {
      this.uri = typeof source === "string" ? source : `${source.uri}/${name!}`;
    }

    get exists(): boolean {
      return mocks.files.has(this.uri);
    }

    get size(): number {
      return mocks.files.get(this.uri)?.bytes.byteLength ?? 0;
    }

    get lastModified(): number | null {
      return mocks.files.get(this.uri)?.lastModified ?? null;
    }

    get modificationTime(): number | null {
      return this.lastModified;
    }

    async write(data: Uint8Array): Promise<void> {
      mocks.files.set(this.uri, { bytes: new Uint8Array(data), lastModified: mocks.now });
    }

    delete(): void {
      mocks.deleted(this.uri);
      mocks.files.delete(this.uri);
    }
  }

  return { Directory, File, Paths: { cache: "file:///cache" } };
});

import {
  clearAllEnvironmentGatewayHeaders,
  getEnvironmentGatewayHeadersVersion,
  setEnvironmentGatewayHeaders,
} from "./environmentGatewayHeaders";
import {
  __resetGatewayAssetCacheForTest,
  downloadGatewayAssetToLocalUri,
  GATEWAY_CACHE_MAX_AGE_MS,
  GATEWAY_CACHE_MAX_ASSETS,
  GATEWAY_CACHE_MAX_BYTES,
  sweepGatewayAssetCache,
} from "./gatewayCachedAsset";

const CACHE_DIR = "file:///cache/zxcz-gateway-assets";
const LEGACY_CACHE_DIR = "file:///cache/t3-gateway-assets";
const ENV_ID = EnvironmentId.make("env-gateway");

function fnv1a32(input: string): number {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

describe("gatewayCachedAsset", () => {
  beforeEach(() => {
    mocks.directories.clear();
    mocks.files.clear();
    mocks.deleted.mockReset();
    mocks.fetch.mockReset();
    mocks.now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => mocks.now);
    __resetGatewayAssetCacheForTest();
    clearAllEnvironmentGatewayHeaders();
  });

  afterEach(async () => {
    clearAllEnvironmentGatewayHeaders();
    await sweepGatewayAssetCache();
    __resetGatewayAssetCacheForTest();
    vi.restoreAllMocks();
  });

  it("uses SHA-256 filenames so keys that collide under 32-bit FNV never overwrite each other", async () => {
    setEnvironmentGatewayHeaders(ENV_ID, {
      httpBaseUrl: "https://gw.example",
      gatewayHeaders: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret" },
    });
    await sweepGatewayAssetCache();

    const version = getEnvironmentGatewayHeadersVersion();
    const keyA = "14fdxzb-gqh";
    const keyB = "1ajw2c4-273o";
    expect(version).toBe(1);
    expect(fnv1a32(`${ENV_ID}:${version}:${keyA}`)).toBe(fnv1a32(`${ENV_ID}:${version}:${keyB}`));

    mocks.fetch.mockImplementation(async (url: string) => {
      const payload = url.includes("first") ? "first-bytes" : "second-bytes";
      return new Response(payload, { status: 200 });
    });

    const uriA = await downloadGatewayAssetToLocalUri({
      environmentId: ENV_ID,
      url: "https://gw.example/assets/first.png",
      cacheKey: keyA,
    });
    const uriB = await downloadGatewayAssetToLocalUri({
      environmentId: ENV_ID,
      url: "https://gw.example/assets/second.png",
      cacheKey: keyB,
    });

    expect(uriA).not.toBe(uriB);
    expect(uriA).toMatch(/^file:\/\/\/cache\/zxcz-gateway-assets\/gw-[0-9a-f]{64}\.png$/);
    expect(uriB).toMatch(/^file:\/\/\/cache\/zxcz-gateway-assets\/gw-[0-9a-f]{64}\.png$/);
    expect(Buffer.from(mocks.files.get(uriA)!.bytes).toString()).toBe("first-bytes");
    expect(Buffer.from(mocks.files.get(uriB)!.bytes).toString()).toBe("second-bytes");
  });

  it("sweeps expired and over-budget cache files at startup", async () => {
    mocks.directories.add(CACHE_DIR);
    mocks.files.set(`${CACHE_DIR}/gw-expired.png`, {
      bytes: new Uint8Array(100),
      lastModified: mocks.now - GATEWAY_CACHE_MAX_AGE_MS - 1,
    });
    mocks.files.set(`${CACHE_DIR}/gw-old-large.png`, {
      bytes: new Uint8Array(600),
      lastModified: mocks.now - 30_000,
    });
    mocks.files.set(`${CACHE_DIR}/gw-mid-large.png`, {
      bytes: new Uint8Array(500),
      lastModified: mocks.now - 20_000,
    });
    mocks.files.set(`${CACHE_DIR}/gw-fresh.png`, {
      bytes: new Uint8Array(400),
      lastModified: mocks.now - 10_000,
    });

    await sweepGatewayAssetCache({ nowMs: mocks.now, maxBytes: 950, maxCount: 10 });

    expect(mocks.files.has(`${CACHE_DIR}/gw-expired.png`)).toBe(false);
    expect(mocks.files.has(`${CACHE_DIR}/gw-old-large.png`)).toBe(false);
    expect(mocks.files.has(`${CACHE_DIR}/gw-mid-large.png`)).toBe(true);
    expect(mocks.files.has(`${CACHE_DIR}/gw-fresh.png`)).toBe(true);
  });

  it("evicts unexpired legacy and new gateway assets from a single combined capacity pool", async () => {
    mocks.directories.add(LEGACY_CACHE_DIR);
    mocks.directories.add(CACHE_DIR);

    // Unexpired files split across legacy and new directories: total 4 files, 1200 bytes.
    mocks.files.set(`${LEGACY_CACHE_DIR}/gw-legacy-oldest.png`, {
      bytes: new Uint8Array(300),
      lastModified: mocks.now - 40_000,
    });
    mocks.files.set(`${CACHE_DIR}/gw-new-second.png`, {
      bytes: new Uint8Array(300),
      lastModified: mocks.now - 30_000,
    });
    mocks.files.set(`${LEGACY_CACHE_DIR}/gw-legacy-third.png`, {
      bytes: new Uint8Array(300),
      lastModified: mocks.now - 20_000,
    });
    mocks.files.set(`${CACHE_DIR}/gw-new-newest.png`, {
      bytes: new Uint8Array(300),
      lastModified: mocks.now - 10_000,
    });

    // Combined byte budget (700) forces oldest-first eviction across both directories.
    await sweepGatewayAssetCache({ nowMs: mocks.now, maxBytes: 700, maxCount: 10 });

    expect(mocks.files.has(`${LEGACY_CACHE_DIR}/gw-legacy-oldest.png`)).toBe(false);
    expect(mocks.files.has(`${CACHE_DIR}/gw-new-second.png`)).toBe(false);
    expect(mocks.files.has(`${LEGACY_CACHE_DIR}/gw-legacy-third.png`)).toBe(true);
    expect(mocks.files.has(`${CACHE_DIR}/gw-new-newest.png`)).toBe(true);
    expect(mocks.directories.has(LEGACY_CACHE_DIR)).toBe(true);

    // Tightening combined file count budget to 1 evicts the remaining legacy file and removes the empty legacy directory.
    await sweepGatewayAssetCache({ nowMs: mocks.now, maxBytes: 700, maxCount: 1 });

    expect(mocks.files.has(`${LEGACY_CACHE_DIR}/gw-legacy-third.png`)).toBe(false);
    expect(mocks.files.has(`${CACHE_DIR}/gw-new-newest.png`)).toBe(true);
    expect(mocks.directories.has(LEGACY_CACHE_DIR)).toBe(false);
  });

  it("enforces combined capacity limits on legacy assets even before the new cache directory exists", async () => {
    mocks.directories.add(LEGACY_CACHE_DIR);
    mocks.files.set(`${LEGACY_CACHE_DIR}/gw-legacy-a.png`, {
      bytes: new Uint8Array(400),
      lastModified: mocks.now - 30_000,
    });
    mocks.files.set(`${LEGACY_CACHE_DIR}/gw-legacy-b.png`, {
      bytes: new Uint8Array(400),
      lastModified: mocks.now - 10_000,
    });

    await sweepGatewayAssetCache({ nowMs: mocks.now, maxBytes: 500, maxCount: 10 });

    expect(mocks.files.has(`${LEGACY_CACHE_DIR}/gw-legacy-a.png`)).toBe(false);
    expect(mocks.files.has(`${LEGACY_CACHE_DIR}/gw-legacy-b.png`)).toBe(true);
  });

  it("retains unexpired within-budget legacy files when setEnvironmentGatewayHeaders triggers stale-version eviction", async () => {
    mocks.directories.add(LEGACY_CACHE_DIR);
    mocks.directories.add(CACHE_DIR);

    const freshLegacyUri = `${LEGACY_CACHE_DIR}/gw-legacy-fresh.png`;
    const expiredLegacyUri = `${LEGACY_CACHE_DIR}/gw-legacy-expired.png`;
    const staleNewUri = `${CACHE_DIR}/gw-stale-new.png`;
    mocks.files.set(freshLegacyUri, {
      bytes: new Uint8Array(200),
      lastModified: mocks.now - 60_000,
    });
    mocks.files.set(expiredLegacyUri, {
      bytes: new Uint8Array(200),
      lastModified: mocks.now - GATEWAY_CACHE_MAX_AGE_MS - 1,
    });
    mocks.files.set(staleNewUri, {
      bytes: new Uint8Array(200),
      lastModified: mocks.now - 30_000,
    });

    // Initial gateway header registration triggers sweepGatewayAssetCache({ evictStaleVersions: true }).
    setEnvironmentGatewayHeaders(ENV_ID, {
      httpBaseUrl: "https://gw.example",
      gatewayHeaders: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret-v1" },
    });
    await sweepGatewayAssetCache({ nowMs: mocks.now, evictStaleVersions: true });

    expect(mocks.files.has(freshLegacyUri)).toBe(true);
    expect(mocks.files.has(expiredLegacyUri)).toBe(false);
    expect(mocks.files.has(staleNewUri)).toBe(false);
    expect(mocks.directories.has(LEGACY_CACHE_DIR)).toBe(true);
  });

  it("sweeps stale cached files on gateway header rotation while protecting active downloads", async () => {
    setEnvironmentGatewayHeaders(ENV_ID, {
      httpBaseUrl: "https://gw.example",
      gatewayHeaders: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret-v1" },
    });
    await sweepGatewayAssetCache();

    mocks.fetch.mockResolvedValueOnce(new Response("completed-v1", { status: 200 }));
    const completedUri = await downloadGatewayAssetToLocalUri({
      environmentId: ENV_ID,
      url: "https://gw.example/assets/completed.png",
    });
    expect(mocks.files.has(completedUri)).toBe(true);

    let releaseInFlight: (() => void) | undefined;
    let markFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    mocks.fetch.mockImplementationOnce(async () => {
      markFetchStarted?.();
      await new Promise<void>((resolve) => {
        releaseInFlight = resolve;
      });
      return new Response("in-flight-v1", { status: 200 });
    });

    const inFlightPromise = downloadGatewayAssetToLocalUri({
      environmentId: ENV_ID,
      url: "https://gw.example/assets/inflight.png",
    });
    await fetchStarted;

    // Pre-seed a partial file at the active download's URI to verify the sweep never deletes it.
    const activeVersion = getEnvironmentGatewayHeadersVersion();
    const expectedHash = NodeCrypto.createHash("sha256")
      .update(`${ENV_ID}:${activeVersion}:https://gw.example/assets/inflight.png`)
      .digest("hex");
    const activeUri = `${CACHE_DIR}/gw-${expectedHash}.png`;
    mocks.files.set(activeUri, {
      bytes: new Uint8Array(10),
      lastModified: mocks.now - GATEWAY_CACHE_MAX_AGE_MS - 1_000,
    });

    // Rotate headers: triggers sweep with evictStaleVersions.
    setEnvironmentGatewayHeaders(ENV_ID, {
      httpBaseUrl: "https://gw.example",
      gatewayHeaders: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret-v2" },
    });
    await sweepGatewayAssetCache({ evictStaleVersions: true });

    expect(mocks.files.has(completedUri)).toBe(false);
    expect(mocks.files.has(activeUri)).toBe(true);

    releaseInFlight?.();
    const resolvedActiveUri = await inFlightPromise;
    expect(resolvedActiveUri).toBe(activeUri);
    expect(Buffer.from(mocks.files.get(activeUri)!.bytes).toString()).toBe("in-flight-v1");
  });

  it("enforces combined file-count limit across legacy and new directories immediately after a normal download", async () => {
    mocks.directories.add(LEGACY_CACHE_DIR);
    for (let index = 0; index < GATEWAY_CACHE_MAX_ASSETS; index += 1) {
      mocks.files.set(`${LEGACY_CACHE_DIR}/gw-legacy-${index}.png`, {
        bytes: new Uint8Array(64),
        lastModified: mocks.now - (GATEWAY_CACHE_MAX_ASSETS - index) * 1_000,
      });
    }

    setEnvironmentGatewayHeaders(ENV_ID, {
      httpBaseUrl: "https://gw.example",
      gatewayHeaders: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret" },
    });
    await sweepGatewayAssetCache({ nowMs: mocks.now, evictStaleVersions: true });
    expect(mocks.files.size).toBe(GATEWAY_CACHE_MAX_ASSETS);

    mocks.fetch.mockResolvedValueOnce(new Response(new Uint8Array(128), { status: 200 }));
    const newUri = await downloadGatewayAssetToLocalUri({
      environmentId: ENV_ID,
      url: "https://gw.example/assets/fresh-count.png",
    });

    expect(mocks.files.size).toBe(GATEWAY_CACHE_MAX_ASSETS);
    expect(mocks.files.has(`${LEGACY_CACHE_DIR}/gw-legacy-0.png`)).toBe(false);
    expect(mocks.files.has(`${LEGACY_CACHE_DIR}/gw-legacy-1.png`)).toBe(true);
    expect(mocks.files.has(newUri)).toBe(true);
  });

  it("enforces combined byte limit across legacy and new directories immediately after a normal download", async () => {
    mocks.directories.add(LEGACY_CACHE_DIR);
    const halfLimit = GATEWAY_CACHE_MAX_BYTES / 2;
    const legacyOldest = `${LEGACY_CACHE_DIR}/gw-legacy-oldest.bin`;
    const legacyNewer = `${LEGACY_CACHE_DIR}/gw-legacy-newer.bin`;
    mocks.files.set(legacyOldest, {
      bytes: new Uint8Array(halfLimit),
      lastModified: mocks.now - 20_000,
    });
    mocks.files.set(legacyNewer, {
      bytes: new Uint8Array(halfLimit),
      lastModified: mocks.now - 10_000,
    });

    setEnvironmentGatewayHeaders(ENV_ID, {
      httpBaseUrl: "https://gw.example",
      gatewayHeaders: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret" },
    });
    await sweepGatewayAssetCache({ nowMs: mocks.now, evictStaleVersions: true });
    expect(mocks.files.size).toBe(2);

    mocks.fetch.mockResolvedValueOnce(new Response(new Uint8Array(1024), { status: 200 }));
    const newUri = await downloadGatewayAssetToLocalUri({
      environmentId: ENV_ID,
      url: "https://gw.example/assets/fresh-bytes.bin",
    });

    const totalBytes = [...mocks.files.values()].reduce(
      (sum, entry) => sum + entry.bytes.byteLength,
      0,
    );
    expect(totalBytes).toBeLessThanOrEqual(GATEWAY_CACHE_MAX_BYTES);
    expect(mocks.files.has(legacyOldest)).toBe(false);
    expect(mocks.files.has(legacyNewer)).toBe(true);
    expect(mocks.files.has(newUri)).toBe(true);
  });
});
