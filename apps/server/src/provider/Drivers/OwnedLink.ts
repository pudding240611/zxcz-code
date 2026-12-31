// @effect-diagnostics nodeBuiltinImport:off -- OwnedLink requires lstat/readlink/realpath and sha256 verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

const OWNED_LINK_MANIFEST_FILENAME = ".zxcz-owned-links.json";

const CLAUDE_SHARED_SYMLINK_ENTRIES = ["CLAUDE.md", "agents", "commands"] as const;

const CREDENTIAL_OR_SESSION_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.credentials(?:\.|$)/i,
  /^credentials(?:\.|$)/i,
  /^\.?oauth/i,
  /token/i,
  /^\.?auth(?:\.|[-_]|$)/i,
  /^\.env(?:\.|$)/i,
  /^\.claude\.json$/i,
  /^sessions?$/i,
  /^projects$/i,
  /^history\.jsonl$/i,
  /^statsig$/i,
];

const SENSITIVE_SETTINGS_TOP_LEVEL_KEYS = new Set([
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "otelHeadersHelper",
]);

const SENSITIVE_SETTINGS_ENV_KEY_PATTERNS: ReadonlyArray<RegExp> = [
  /^ANTHROPIC_/i,
  /^CLAUDE_CODE_OAUTH/i,
  /^CLAUDE_CODE_API/i,
  /^AWS_/i,
  /^VERTEX_/i,
  /_TOKEN$/i,
  /_KEY$/i,
  /_SECRET$/i,
  /_BASE_URL$/i,
  /_ENDPOINT$/i,
];

export function isClaudeCredentialOrSessionEntry(entryName: string): boolean {
  const normalized = entryName.trim();
  if (normalized.length === 0 || normalized === OWNED_LINK_MANIFEST_FILENAME) {
    return true;
  }
  return CREDENTIAL_OR_SESSION_PATTERNS.some((pattern) => pattern.test(normalized));
}

interface ManagedFileRecord {
  readonly sha256: string;
  readonly sourcePath: string;
}

interface OwnedLinkManifest {
  readonly version: 1;
  readonly sourceDir: string;
  readonly links: Readonly<Record<string, string>>;
  readonly managedFiles: Readonly<Record<string, ManagedFileRecord>>;
}

interface SyncOwnedLinksResult {
  readonly created: ReadonlyArray<string>;
  readonly updated: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly skippedConflicts: ReadonlyArray<string>;
  readonly unchanged: ReadonlyArray<string>;
}

interface CleanupOwnedLinksResult {
  readonly removed: ReadonlyArray<string>;
  readonly preserved: ReadonlyArray<string>;
}

const targetLocks = new Map<string, Promise<unknown>>();

async function withTargetLock<T>(targetDir: string, fn: () => Promise<T>): Promise<T> {
  const key = NodePath.resolve(targetDir);
  const previous = targetLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  targetLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (targetLocks.get(key) === tail) {
      targetLocks.delete(key);
    }
  }
}

function sha256Hex(content: string): string {
  return NodeCrypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function isAllowedManifestRelPath(relPath: string): boolean {
  if (
    relPath === "CLAUDE.md" ||
    relPath === "agents" ||
    relPath === "commands" ||
    relPath === "settings.json"
  ) {
    return true;
  }
  if (!relPath.startsWith("skills/")) return false;
  const skillName = relPath.slice("skills/".length);
  if (
    skillName.length === 0 ||
    skillName.includes("/") ||
    skillName.includes("\\") ||
    skillName === "." ||
    skillName === ".." ||
    skillName.startsWith(".")
  ) {
    return false;
  }
  return !isClaudeCredentialOrSessionEntry(skillName);
}

function isInsideDirectory(parentDir: string, candidate: string): boolean {
  const rel = NodePath.relative(parentDir, candidate);
  return (
    rel !== "" && rel !== ".." && !rel.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(rel)
  );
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

async function realpathOrUndefined(filePath: string): Promise<string | undefined> {
  try {
    return await NodeFSP.realpath(filePath);
  } catch {
    return undefined;
  }
}

async function readManifest(
  targetDir: string,
): Promise<
  | { readonly status: "missing" | "corrupt" }
  | { readonly status: "ok"; readonly manifest: OwnedLinkManifest }
> {
  const manifestPath = NodePath.join(targetDir, OWNED_LINK_MANIFEST_FILENAME);
  const stats = await lstatOrUndefined(manifestPath);
  if (stats === undefined) {
    return { status: "missing" };
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    return { status: "corrupt" };
  }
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
      return { status: "corrupt" };
    }
    const links: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      (parsed as { links: Record<string, unknown> }).links,
    )) {
      if (typeof value === "string" && isAllowedManifestRelPath(key)) {
        links[key] = value;
      }
    }
    const managedFiles: Record<string, ManagedFileRecord> = {};
    const rawManaged = (parsed as { managedFiles?: unknown }).managedFiles;
    if (typeof rawManaged === "object" && rawManaged !== null) {
      for (const [key, value] of Object.entries(rawManaged as Record<string, unknown>)) {
        if (
          isAllowedManifestRelPath(key) &&
          typeof value === "object" &&
          value !== null &&
          typeof (value as { sha256?: unknown }).sha256 === "string" &&
          typeof (value as { sourcePath?: unknown }).sourcePath === "string"
        ) {
          managedFiles[key] = {
            sha256: (value as { sha256: string }).sha256,
            sourcePath: (value as { sourcePath: string }).sourcePath,
          };
        }
      }
    }
    return {
      status: "ok",
      manifest: {
        version: 1,
        sourceDir: (parsed as { sourceDir: string }).sourceDir,
        links,
        managedFiles,
      },
    };
  } catch {
    return { status: "corrupt" };
  }
}

async function writeManifestAtomic(targetDir: string, manifest: OwnedLinkManifest): Promise<void> {
  const manifestPath = NodePath.join(targetDir, OWNED_LINK_MANIFEST_FILENAME);
  const linkKeys = Object.keys(manifest.links);
  const managedKeys = Object.keys(manifest.managedFiles);
  if (linkKeys.length === 0 && managedKeys.length === 0) {
    const stats = await lstatOrUndefined(manifestPath);
    if (stats?.isFile() && !stats.isSymbolicLink()) {
      await NodeFSP.unlink(manifestPath);
    }
    return;
  }
  const sortedLinks: Record<string, string> = {};
  for (const key of linkKeys.sort()) {
    sortedLinks[key] = manifest.links[key]!;
  }
  const sortedManaged: Record<string, ManagedFileRecord> = {};
  for (const key of managedKeys.sort()) {
    sortedManaged[key] = manifest.managedFiles[key]!;
  }
  const payload: OwnedLinkManifest = {
    version: 1,
    sourceDir: manifest.sourceDir,
    links: sortedLinks,
    managedFiles: sortedManaged,
  };
  await NodeFSP.mkdir(targetDir, { recursive: true });
  const tempPath = NodePath.join(
    targetDir,
    `${OWNED_LINK_MANIFEST_FILENAME}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`,
  );
  await NodeFSP.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await NodeFSP.rename(tempPath, manifestPath);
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

async function verifyAndRemoveManagedFile(
  filePath: string,
  expectedSha256: string,
): Promise<boolean> {
  const stats = await lstatOrUndefined(filePath);
  if (!stats?.isFile() || stats.isSymbolicLink()) {
    return false;
  }
  const content = await NodeFSP.readFile(filePath, "utf8");
  if (sha256Hex(content) !== expectedSha256) {
    return false;
  }
  await NodeFSP.unlink(filePath);
  return true;
}

function sanitizeClaudeSettingsObject(input: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_SETTINGS_TOP_LEVEL_KEYS.has(key)) {
      continue;
    }
    if (key === "env" && typeof value === "object" && value !== null && !Array.isArray(value)) {
      const sanitizedEnv: Record<string, unknown> = {};
      for (const [envKey, envValue] of Object.entries(value as Record<string, unknown>)) {
        if (SENSITIVE_SETTINGS_ENV_KEY_PATTERNS.some((pattern) => pattern.test(envKey))) {
          continue;
        }
        sanitizedEnv[envKey] = envValue;
      }
      if (Object.keys(sanitizedEnv).length > 0) {
        sanitized.env = sanitizedEnv;
      }
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

async function readSanitizedSourceSettings(
  sourceRealDir: string,
): Promise<
  { readonly sourcePath: string; readonly content: string; readonly sha256: string } | undefined
> {
  const candidate = NodePath.join(sourceRealDir, "settings.json");
  const realCandidate = await realpathOrUndefined(candidate);
  if (realCandidate === undefined || !isInsideDirectory(sourceRealDir, realCandidate)) {
    return undefined;
  }
  if (isClaudeCredentialOrSessionEntry(NodePath.basename(realCandidate))) {
    return undefined;
  }
  try {
    const raw = await NodeFSP.readFile(realCandidate, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const sanitized = sanitizeClaudeSettingsObject(parsed as Record<string, unknown>);
    const content = `${JSON.stringify(sanitized, null, 2)}\n`;
    return {
      sourcePath: candidate,
      content,
      sha256: sha256Hex(content),
    };
  } catch {
    return undefined;
  }
}

async function isSafeSourceTarget(sourceRealDir: string, candidate: string): Promise<boolean> {
  const realCandidate = await realpathOrUndefined(candidate);
  if (realCandidate === undefined) {
    return false;
  }
  if (!isInsideDirectory(sourceRealDir, realCandidate)) {
    return false;
  }
  return !isClaudeCredentialOrSessionEntry(NodePath.basename(realCandidate));
}

async function collectDesiredClaudeLinks(
  sourceDir: string,
  sourceRealDir: string,
): Promise<Map<string, string>> {
  const desired = new Map<string, string>();
  const resolvedSourceDir = NodePath.resolve(sourceDir);

  for (const entry of CLAUDE_SHARED_SYMLINK_ENTRIES) {
    if (isClaudeCredentialOrSessionEntry(entry)) continue;
    const candidate = NodePath.join(resolvedSourceDir, entry);
    if (await isSafeSourceTarget(sourceRealDir, candidate)) {
      desired.set(entry, candidate);
    }
  }

  const skillsSourceDir = NodePath.join(resolvedSourceDir, "skills");
  const skillsStats = await lstatOrUndefined(skillsSourceDir);
  if (skillsStats?.isDirectory() && !skillsStats.isSymbolicLink()) {
    const entries = await NodeFSP.readdir(skillsSourceDir);
    for (const skillName of entries.sort()) {
      const relPath = `skills/${skillName}`;
      if (!isAllowedManifestRelPath(relPath)) {
        continue;
      }
      const candidate = NodePath.join(skillsSourceDir, skillName);
      if (await isSafeSourceTarget(sourceRealDir, candidate)) {
        desired.set(relPath, candidate);
      }
    }
  }

  return desired;
}

/** Syncs non-credential symlinks and a sha256-tracked sanitized settings.json copy into `targetDir`. */
export async function syncClaudeSharedConfigAsync(input: {
  readonly sourceDir: string;
  readonly targetDir: string;
}): Promise<SyncOwnedLinksResult> {
  return withTargetLock(input.targetDir, async () => {
    const resolvedSourceDir = NodePath.resolve(input.sourceDir);
    const resolvedTargetDir = NodePath.resolve(input.targetDir);

    const sourceRealDir = await realpathOrUndefined(resolvedSourceDir);
    if (sourceRealDir === undefined) {
      return { created: [], updated: [], removed: [], skippedConflicts: [], unchanged: [] };
    }
    const targetRealDir = await realpathOrUndefined(resolvedTargetDir);
    if (
      resolvedSourceDir === resolvedTargetDir ||
      (targetRealDir !== undefined && sourceRealDir === targetRealDir)
    ) {
      return { created: [], updated: [], removed: [], skippedConflicts: [], unchanged: [] };
    }

    const manifestRead = await readManifest(resolvedTargetDir);
    if (manifestRead.status === "corrupt") {
      // Conservative degradation: never blind-delete when manifest is corrupt.
      return { created: [], updated: [], removed: [], skippedConflicts: [], unchanged: [] };
    }
    const existingManifest = manifestRead.status === "ok" ? manifestRead.manifest : undefined;
    const previousLinks = existingManifest?.links ?? {};
    const previousManagedFiles = existingManifest?.managedFiles ?? {};
    const desiredLinks = await collectDesiredClaudeLinks(resolvedSourceDir, sourceRealDir);
    const desiredSettings = await readSanitizedSourceSettings(sourceRealDir);

    const created: Array<string> = [];
    const updated: Array<string> = [];
    const removed: Array<string> = [];
    const skippedConflicts: Array<string> = [];
    const unchanged: Array<string> = [];
    const nextLinks: Record<string, string> = {};
    const nextManagedFiles: Record<string, ManagedFileRecord> = {};

    // 1. Remove stale owned symlinks that are no longer desired.
    for (const [relPath, recordedTarget] of Object.entries(previousLinks)) {
      if (desiredLinks.has(relPath)) continue;
      const linkPath = NodePath.join(resolvedTargetDir, relPath);
      if (await verifyAndUnlinkOwned(linkPath, recordedTarget)) {
        removed.push(relPath);
      }
    }

    // 2. Plan symlink operations & write-ahead manifest before creating new links.
    const pendingCreates: Array<{ relPath: string; linkPath: string; expectedTarget: string }> = [];
    const pendingUpdates: Array<{ relPath: string; linkPath: string; expectedTarget: string }> = [];

    for (const [relPath, expectedTarget] of desiredLinks) {
      const linkPath = NodePath.join(resolvedTargetDir, relPath);
      const parentDir = NodePath.dirname(linkPath);
      const recordedTarget = previousLinks[relPath];

      if (parentDir !== resolvedTargetDir) {
        const parentStats = await lstatOrUndefined(parentDir);
        if (
          parentStats !== undefined &&
          (!parentStats.isDirectory() || parentStats.isSymbolicLink())
        ) {
          skippedConflicts.push(relPath);
          continue;
        }
      }

      const existingStats = await lstatOrUndefined(linkPath);
      if (existingStats === undefined) {
        nextLinks[relPath] = expectedTarget;
        pendingCreates.push({ relPath, linkPath, expectedTarget });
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
          nextLinks[relPath] = expectedTarget;
          pendingUpdates.push({ relPath, linkPath, expectedTarget });
          continue;
        }
      }

      skippedConflicts.push(relPath);
    }

    // 3. Plan managed sanitized settings.json operation.
    const settingsPath = NodePath.join(resolvedTargetDir, "settings.json");
    const previousSettingsRecord = previousManagedFiles["settings.json"];
    let settingsAction: "none" | "create" | "update" | "remove" = "none";

    if (desiredSettings === undefined) {
      if (previousSettingsRecord !== undefined) {
        settingsAction = "remove";
      }
    } else {
      const existingStats = await lstatOrUndefined(settingsPath);
      if (existingStats === undefined) {
        nextManagedFiles["settings.json"] = {
          sha256: desiredSettings.sha256,
          sourcePath: desiredSettings.sourcePath,
        };
        settingsAction = "create";
      } else if (
        previousSettingsRecord !== undefined &&
        existingStats.isFile() &&
        !existingStats.isSymbolicLink()
      ) {
        const currentContent = await NodeFSP.readFile(settingsPath, "utf8");
        const currentHash = sha256Hex(currentContent);
        if (currentHash === desiredSettings.sha256) {
          nextManagedFiles["settings.json"] = {
            sha256: desiredSettings.sha256,
            sourcePath: desiredSettings.sourcePath,
          };
          unchanged.push("settings.json");
        } else if (currentHash === previousSettingsRecord.sha256) {
          nextManagedFiles["settings.json"] = {
            sha256: desiredSettings.sha256,
            sourcePath: desiredSettings.sourcePath,
          };
          settingsAction = "update";
        } else {
          skippedConflicts.push("settings.json");
        }
      } else {
        skippedConflicts.push("settings.json");
      }
    }

    // Write-ahead manifest before mutating symlinks/files.
    if (
      existingManifest !== undefined ||
      Object.keys(nextLinks).length > 0 ||
      Object.keys(nextManagedFiles).length > 0
    ) {
      await writeManifestAtomic(resolvedTargetDir, {
        version: 1,
        sourceDir: resolvedSourceDir,
        links: nextLinks,
        managedFiles: nextManagedFiles,
      });
    }

    // Execute planned symlink mutations.
    for (const op of pendingCreates) {
      const parentDir = NodePath.dirname(op.linkPath);
      await NodeFSP.mkdir(parentDir, { recursive: true });
      await NodeFSP.symlink(op.expectedTarget, op.linkPath);
      created.push(op.relPath);
    }
    for (const op of pendingUpdates) {
      await NodeFSP.unlink(op.linkPath);
      await NodeFSP.symlink(op.expectedTarget, op.linkPath);
      updated.push(op.relPath);
    }

    // Execute planned managed settings.json mutation.
    if (settingsAction === "create" && desiredSettings !== undefined) {
      await NodeFSP.mkdir(resolvedTargetDir, { recursive: true });
      await NodeFSP.writeFile(settingsPath, desiredSettings.content, {
        encoding: "utf8",
        mode: 0o600,
      });
      created.push("settings.json");
    } else if (settingsAction === "update" && desiredSettings !== undefined) {
      await NodeFSP.writeFile(settingsPath, desiredSettings.content, {
        encoding: "utf8",
        mode: 0o600,
      });
      updated.push("settings.json");
    } else if (settingsAction === "remove" && previousSettingsRecord !== undefined) {
      if (await verifyAndRemoveManagedFile(settingsPath, previousSettingsRecord.sha256)) {
        removed.push("settings.json");
      }
    }

    return {
      created,
      updated,
      removed,
      skippedConflicts,
      unchanged,
    };
  });
}

/**
 * Safely removes all verified owned symlinks and unmodified managed files in `targetDir`,
 * leaving user-owned files, directories, and third-party symlinks untouched.
 */
export async function cleanupClaudeSharedConfigAsync(
  targetDir: string,
): Promise<CleanupOwnedLinksResult> {
  return withTargetLock(targetDir, async () => {
    const resolvedTargetDir = NodePath.resolve(targetDir);
    const manifestRead = await readManifest(resolvedTargetDir);
    if (manifestRead.status !== "ok") {
      return { removed: [], preserved: [] };
    }
    const existingManifest = manifestRead.manifest;

    const removed: Array<string> = [];
    const preserved: Array<string> = [];

    for (const [relPath, recordedTarget] of Object.entries(existingManifest.links)) {
      const linkPath = NodePath.join(resolvedTargetDir, relPath);
      if (await verifyAndUnlinkOwned(linkPath, recordedTarget)) {
        removed.push(relPath);
      } else {
        preserved.push(relPath);
      }
    }

    for (const [relPath, record] of Object.entries(existingManifest.managedFiles)) {
      const filePath = NodePath.join(resolvedTargetDir, relPath);
      if (await verifyAndRemoveManagedFile(filePath, record.sha256)) {
        removed.push(relPath);
      } else {
        preserved.push(relPath);
      }
    }

    const manifestPath = NodePath.join(resolvedTargetDir, OWNED_LINK_MANIFEST_FILENAME);
    const manifestStats = await lstatOrUndefined(manifestPath);
    if (manifestStats?.isFile() && !manifestStats.isSymbolicLink()) {
      await NodeFSP.unlink(manifestPath);
    }

    return { removed, preserved };
  });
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
