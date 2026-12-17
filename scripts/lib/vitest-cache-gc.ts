// @effect-diagnostics nodeBuiltinImport:off - standalone Node tooling runs without an Effect runtime.
// @effect-diagnostics globalDate:off -- standalone Vitest cache GC runs outside Effect.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const DEFAULT_GRACE_MS = 10 * 60 * 1_000;
const DEFAULT_MIN_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const BLOB_NAME = /^[0-9a-f]{40}$/;
const STAMP_FILE = "_gc-stamp";

function collectManifestHashes(document: unknown, referenced: Set<string>): boolean {
  if (typeof document !== "object" || document === null || Array.isArray(document)) return false;
  const modules = (document as { readonly modules?: unknown }).modules;
  if (modules === undefined) return true;
  if (typeof modules !== "object" || modules === null || Array.isArray(modules)) return false;
  for (const envEntries of Object.values(modules)) {
    if (typeof envEntries !== "object" || envEntries === null || Array.isArray(envEntries)) {
      return false;
    }
    for (const hash of Object.values(envEntries)) {
      if (typeof hash === "string") referenced.add(hash);
    }
  }
  return true;
}

export function pruneOrphanedVitestCache(
  cacheDir: string,
  options?: {
    readonly nowMs?: number;
    readonly graceMs?: number;
    readonly minIntervalMs?: number;
    readonly force?: boolean;
  },
): { readonly removedFiles: number; readonly removedBytes: number; readonly skipped: boolean } {
  const nowMs = options?.nowMs ?? Date.now();
  const graceMs = options?.graceMs ?? DEFAULT_GRACE_MS;
  const minIntervalMs = options?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;

  const dirStat = NodeFS.lstatSync(cacheDir, { throwIfNoEntry: false });
  if (!dirStat?.isDirectory()) return { removedFiles: 0, removedBytes: 0, skipped: true };

  const stampPath = NodePath.join(cacheDir, STAMP_FILE);
  if (options?.force !== true) {
    const stampStat = NodeFS.lstatSync(stampPath, { throwIfNoEntry: false });
    if (stampStat?.isFile() && nowMs - stampStat.mtimeMs < minIntervalMs) {
      return { removedFiles: 0, removedBytes: 0, skipped: true };
    }
  }

  let entries: ReadonlyArray<string>;
  try {
    entries = NodeFS.readdirSync(cacheDir);
  } catch {
    return { removedFiles: 0, removedBytes: 0, skipped: true };
  }

  const manifests = entries.filter(
    (name) => name.startsWith("_manifest-") && name.endsWith(".json"),
  );
  if (manifests.length === 0) return { removedFiles: 0, removedBytes: 0, skipped: true };

  const referenced = new Set<string>();
  for (const manifest of manifests) {
    try {
      const parsed: unknown = JSON.parse(
        NodeFS.readFileSync(NodePath.join(cacheDir, manifest), "utf8"),
      );
      if (!collectManifestHashes(parsed, referenced)) {
        return { removedFiles: 0, removedBytes: 0, skipped: true };
      }
    } catch {
      return { removedFiles: 0, removedBytes: 0, skipped: true };
    }
  }

  let removedFiles = 0;
  let removedBytes = 0;
  for (const name of entries) {
    if (!BLOB_NAME.test(name) || referenced.has(name)) continue;
    const filePath = NodePath.join(cacheDir, name);
    const stat = NodeFS.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile() || nowMs - stat.mtimeMs < graceMs) continue;
    try {
      NodeFS.rmSync(filePath, { force: true });
      removedFiles += 1;
      removedBytes += stat.size;
    } catch {
      // Concurrent test processes may unlink the same stale blob first.
    }
  }

  try {
    NodeFS.writeFileSync(stampPath, `${nowMs}\n`);
  } catch {
    // Stamp failure only forfeits the cooldown window.
  }

  return { removedFiles, removedBytes, skipped: false };
}
