// @effect-diagnostics nodeBuiltinImport:off -- standalone Node tooling runs without an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { pruneOrphanedVitestCache } from "./vitest-cache-gc.ts";

function withCacheFixture(run: (cacheDir: string) => void) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-vitest-gc-"));
  try {
    run(root);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

it("prunes only unreferenced blobs past the grace window while keeping live manifests and recent blobs", () =>
  withCacheFixture((cacheDir) => {
    const liveHash = "a".repeat(40);
    const staleOrphan = "b".repeat(40);
    const freshOrphan = "c".repeat(40);
    const nowMs = 10_000_000;
    const graceMs = 60_000;

    NodeFS.writeFileSync(NodePath.join(cacheDir, "_metadata.json"), '{"lockfileHash":"1"}');
    NodeFS.writeFileSync(
      NodePath.join(cacheDir, "_manifest-t3-1234.json"),
      JSON.stringify({ name: "t3", modules: { ssr: { "/repo/a.ts": liveHash } } }),
    );
    NodeFS.writeFileSync(NodePath.join(cacheDir, liveHash), "live-bytes");
    NodeFS.writeFileSync(NodePath.join(cacheDir, staleOrphan), "stale-bytes-here");
    NodeFS.writeFileSync(NodePath.join(cacheDir, freshOrphan), "fresh-bytes");

    const oldSec = (nowMs - graceMs - 5_000) / 1000;
    const freshSec = (nowMs - 5_000) / 1000;
    NodeFS.utimesSync(NodePath.join(cacheDir, liveHash), oldSec, oldSec);
    NodeFS.utimesSync(NodePath.join(cacheDir, staleOrphan), oldSec, oldSec);
    NodeFS.utimesSync(NodePath.join(cacheDir, freshOrphan), freshSec, freshSec);

    const first = pruneOrphanedVitestCache(cacheDir, { nowMs, graceMs });
    expect(first).toEqual({ removedFiles: 1, removedBytes: 16, skipped: false });
    expect(NodeFS.existsSync(NodePath.join(cacheDir, liveHash))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(cacheDir, freshOrphan))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(cacheDir, staleOrphan))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(cacheDir, "_manifest-t3-1234.json"))).toBe(true);

    // Next call inside minIntervalMs is skipped unless forced.
    const secondOrphan = "d".repeat(40);
    NodeFS.writeFileSync(NodePath.join(cacheDir, secondOrphan), "second");
    NodeFS.utimesSync(NodePath.join(cacheDir, secondOrphan), oldSec, oldSec);
    expect(pruneOrphanedVitestCache(cacheDir, { nowMs: nowMs + 1_000, graceMs })).toEqual({
      removedFiles: 0,
      removedBytes: 0,
      skipped: true,
    });
    expect(
      pruneOrphanedVitestCache(cacheDir, { nowMs: nowMs + 1_000, graceMs, force: true }),
    ).toEqual({ removedFiles: 1, removedBytes: 6, skipped: false });
  }));

it("aborts without deleting when any manifest is unreadable or corrupt", () =>
  withCacheFixture((cacheDir) => {
    const orphan = "e".repeat(40);
    const nowMs = 10_000_000;
    const oldSec = (nowMs - 120_000) / 1000;
    NodeFS.writeFileSync(NodePath.join(cacheDir, "_manifest-broken.json"), "{not-json");
    NodeFS.writeFileSync(NodePath.join(cacheDir, orphan), "keep-me");
    NodeFS.utimesSync(NodePath.join(cacheDir, orphan), oldSec, oldSec);

    expect(pruneOrphanedVitestCache(cacheDir, { nowMs, graceMs: 1_000, force: true })).toEqual({
      removedFiles: 0,
      removedBytes: 0,
      skipped: true,
    });
    expect(NodeFS.existsSync(NodePath.join(cacheDir, orphan))).toBe(true);
  }));
