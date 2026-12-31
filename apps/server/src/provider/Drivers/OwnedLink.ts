// @effect-diagnostics nodeBuiltinImport:off -- OwnedLink requires lstat/readlink semantics for symlink ownership verification.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

export const OWNED_LINK_MANIFEST_FILENAME = ".zxcz-owned-links.json";

export const CLAUDE_SHARED_TOP_LEVEL_ENTRIES = [
  "CLAUDE.md",
  "agents",
  "commands",
  "settings.json",
] as const;

const CREDENTIAL_OR_SESSION_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.credentials(?:\.|$)/i,
  /^credentials(?:\.|$)/i,
  /^\.?oauth/i,
  /^\.?auth(?:\.|[-_]|$)/i,
  /^\.claude\.json$/i,
  /^sessions?$/i,
  /^projects$/i,
  /^history\.jsonl$/i,
  /^statsig$/i,
];

export function isClaudeCredentialOrSessionEntry(entryName: string): boolean {
  const normalized = entryName.trim();
  if (normalized.length === 0 || normalized === OWNED_LINK_MANIFEST_FILENAME) {
    return true;
  }
  return CREDENTIAL_OR_SESSION_PATTERNS.some((pattern) => pattern.test(normalized));
}

export interface OwnedLinkManifest {
  readonly version: 1;
  readonly sourceDir: string;
  readonly links: Readonly<Record<string, string>>;
}

export interface SyncOwnedLinksResult {
  readonly created: ReadonlyArray<string>;
  readonly updated: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly skippedConflicts: ReadonlyArray<string>;
  readonly unchanged: ReadonlyArray<string>;
}

export interface CleanupOwnedLinksResult {
  readonly removed: ReadonlyArray<string>;
  readonly preserved: ReadonlyArray<string>;
}

function normalizePosixRelPath(relPath: string): string {
  return relPath.split(NodePath.sep).join("/");
}

async function readManifest(targetDir: string): Promise<OwnedLinkManifest | undefined> {
  const manifestPath = NodePath.join(targetDir, OWNED_LINK_MANIFEST_FILENAME);
  try {
    const raw = await NodeFSP.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { version?: unknown }).version !== 1 ||
      typeof (parsed as { sourceDir?: unknown }).sourceDir !== "string" ||
      typeof (parsed as { links?: unknown }).links !== "object" ||
      (parsed as { links?: unknown }).links === null
    ) {
      return undefined;
    }
    const links: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      (parsed as { links: Record<string, unknown> }).links,
    )) {
      if (typeof value === "string" && key.length > 0) {
        links[key] = value;
      }
    }
    return {
      version: 1,
      sourceDir: (parsed as { sourceDir: string }).sourceDir,
      links,
    };
  } catch {
    return undefined;
  }
}

async function writeManifest(targetDir: string, manifest: OwnedLinkManifest): Promise<void> {
  const manifestPath = NodePath.join(targetDir, OWNED_LINK_MANIFEST_FILENAME);
  const keys = Object.keys(manifest.links);
  if (keys.length === 0) {
    await NodeFSP.rm(manifestPath, { force: true });
    return;
  }
  const sortedLinks: Record<string, string> = {};
  for (const key of keys.sort()) {
    sortedLinks[key] = manifest.links[key]!;
  }
  const payload: OwnedLinkManifest = {
    version: 1,
    sourceDir: manifest.sourceDir,
    links: sortedLinks,
  };
  await NodeFSP.mkdir(targetDir, { recursive: true });
  await NodeFSP.writeFile(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function lstatOrUndefined(filePath: string) {
  try {
    return await NodeFSP.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function readResolvedSymlinkTarget(linkPath: string): Promise<string | undefined> {
  const stats = await lstatOrUndefined(linkPath);
  if (!stats?.isSymbolicLink()) {
    return undefined;
  }
  const rawTarget = await NodeFSP.readlink(linkPath);
  return NodePath.resolve(NodePath.dirname(linkPath), rawTarget);
}

async function verifyAndUnlinkOwned(linkPath: string, expectedTarget: string): Promise<boolean> {
  const actualTarget = await readResolvedSymlinkTarget(linkPath);
  if (actualTarget === undefined) {
    return false;
  }
  if (actualTarget !== NodePath.resolve(expectedTarget)) {
    return false;
  }
  await NodeFSP.unlink(linkPath);
  return true;
}

async function collectDesiredClaudeLinks(sourceDir: string): Promise<Map<string, string>> {
  const desired = new Map<string, string>();
  const resolvedSourceDir = NodePath.resolve(sourceDir);

  for (const entry of CLAUDE_SHARED_TOP_LEVEL_ENTRIES) {
    if (isClaudeCredentialOrSessionEntry(entry)) continue;
    const candidate = NodePath.join(resolvedSourceDir, entry);
    const stats = await lstatOrUndefined(candidate);
    if (stats !== undefined) {
      desired.set(entry, candidate);
    }
  }

  const skillsSourceDir = NodePath.join(resolvedSourceDir, "skills");
  const skillsStats = await lstatOrUndefined(skillsSourceDir);
  if (skillsStats?.isDirectory()) {
    const entries = await NodeFSP.readdir(skillsSourceDir);
    for (const skillName of entries.sort()) {
      if (isClaudeCredentialOrSessionEntry(skillName) || skillName.startsWith(".")) {
        continue;
      }
      const candidate = NodePath.join(skillsSourceDir, skillName);
      desired.set(normalizePosixRelPath(NodePath.join("skills", skillName)), candidate);
    }
  }

  return desired;
}

/**
 * Synchronizes non-credential Claude config entries from `sourceDir` into an isolated
 * account `targetDir` using owned symlinks. Never overwrites or deletes user-owned files,
 * directories, or third-party symlinks, and never shares credentials or session state.
 */
export async function syncClaudeSharedConfigAsync(input: {
  readonly sourceDir: string;
  readonly targetDir: string;
}): Promise<SyncOwnedLinksResult> {
  const resolvedSourceDir = NodePath.resolve(input.sourceDir);
  const resolvedTargetDir = NodePath.resolve(input.targetDir);

  if (resolvedSourceDir === resolvedTargetDir) {
    return {
      created: [],
      updated: [],
      removed: [],
      skippedConflicts: [],
      unchanged: [],
    };
  }

  const existingManifest = await readManifest(resolvedTargetDir);
  const previousLinks = existingManifest?.links ?? {};
  const desiredLinks = await collectDesiredClaudeLinks(resolvedSourceDir);

  const created: Array<string> = [];
  const updated: Array<string> = [];
  const removed: Array<string> = [];
  const skippedConflicts: Array<string> = [];
  const unchanged: Array<string> = [];
  const nextLinks: Record<string, string> = {};

  // 1. Remove stale owned links that are no longer desired.
  for (const [relPath, recordedTarget] of Object.entries(previousLinks)) {
    if (desiredLinks.has(relPath)) continue;
    const linkPath = NodePath.join(resolvedTargetDir, relPath);
    const unlinked = await verifyAndUnlinkOwned(linkPath, recordedTarget);
    if (unlinked) {
      removed.push(relPath);
    }
  }

  // 2. Create or update desired links without touching non-owned assets.
  for (const [relPath, expectedTarget] of desiredLinks) {
    const linkPath = NodePath.join(resolvedTargetDir, relPath);
    const parentDir = NodePath.dirname(linkPath);
    const recordedTarget = previousLinks[relPath];

    // For nested paths like `skills/<name>`, ensure parent is a real directory (never overwrite a user symlink/file).
    if (parentDir !== resolvedTargetDir) {
      const parentStats = await lstatOrUndefined(parentDir);
      if (parentStats !== undefined && !parentStats.isDirectory()) {
        skippedConflicts.push(relPath);
        continue;
      }
      if (parentStats === undefined) {
        await NodeFSP.mkdir(parentDir, { recursive: true });
      }
    } else {
      await NodeFSP.mkdir(resolvedTargetDir, { recursive: true });
    }

    const existingStats = await lstatOrUndefined(linkPath);
    if (existingStats === undefined) {
      await NodeFSP.symlink(expectedTarget, linkPath);
      nextLinks[relPath] = expectedTarget;
      created.push(relPath);
      continue;
    }

    if (recordedTarget !== undefined) {
      const actualTarget = await readResolvedSymlinkTarget(linkPath);
      if (actualTarget === NodePath.resolve(expectedTarget)) {
        nextLinks[relPath] = expectedTarget;
        unchanged.push(relPath);
        continue;
      }
      if (actualTarget === NodePath.resolve(recordedTarget)) {
        await NodeFSP.unlink(linkPath);
        await NodeFSP.symlink(expectedTarget, linkPath);
        nextLinks[relPath] = expectedTarget;
        updated.push(relPath);
        continue;
      }
    }

    // Target exists and is not an owned link (real file, directory, or user symlink).
    skippedConflicts.push(relPath);
  }

  if (existingManifest !== undefined || Object.keys(nextLinks).length > 0) {
    await writeManifest(resolvedTargetDir, {
      version: 1,
      sourceDir: resolvedSourceDir,
      links: nextLinks,
    });
  }

  return {
    created,
    updated,
    removed,
    skippedConflicts,
    unchanged,
  };
}

/**
 * Safely removes all verified owned symlinks in `targetDir` and clears the manifest,
 * leaving user-owned files, directories, and third-party symlinks untouched.
 */
export async function cleanupClaudeSharedConfigAsync(
  targetDir: string,
): Promise<CleanupOwnedLinksResult> {
  const resolvedTargetDir = NodePath.resolve(targetDir);
  const existingManifest = await readManifest(resolvedTargetDir);
  if (existingManifest === undefined) {
    return { removed: [], preserved: [] };
  }

  const removed: Array<string> = [];
  const preserved: Array<string> = [];

  for (const [relPath, recordedTarget] of Object.entries(existingManifest.links)) {
    const linkPath = NodePath.join(resolvedTargetDir, relPath);
    const unlinked = await verifyAndUnlinkOwned(linkPath, recordedTarget);
    if (unlinked) {
      removed.push(relPath);
    } else {
      preserved.push(relPath);
    }
  }

  await NodeFSP.rm(NodePath.join(resolvedTargetDir, OWNED_LINK_MANIFEST_FILENAME), { force: true });
  return { removed, preserved };
}

export const syncClaudeSharedConfig = Effect.fn("OwnedLink.syncClaudeSharedConfig")(
  function* (input: { readonly sourceDir: string; readonly targetDir: string }) {
    return yield* Effect.promise(() => syncClaudeSharedConfigAsync(input));
  },
);

export const cleanupClaudeSharedConfig = Effect.fn("OwnedLink.cleanupClaudeSharedConfig")(
  function* (targetDir: string) {
    return yield* Effect.promise(() => cleanupClaudeSharedConfigAsync(targetDir));
  },
);
