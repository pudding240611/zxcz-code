// @effect-diagnostics nodeBuiltinImport:off -- OwnedLink requires lstat/readlink/realpath and sha256 verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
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
  readonly previousSha256?: string;
}

type LinkRecord = string | { readonly target: string; readonly previousTarget: string };

interface OwnedLinkManifest {
  readonly version: 1;
  readonly sourceDir: string;
  readonly links: Readonly<Record<string, LinkRecord>>;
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

async function withTargetLock<T>(
  targetDir: string,
  fn: (physicalDir: string) => Promise<T>,
): Promise<T> {
  const key = await NodeFSP.realpath(targetDir);
  const previous = targetLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  targetLocks.set(key, tail);
  await previous;
  try {
    return await fn(key);
  } finally {
    release();
    if (targetLocks.get(key) === tail) {
      targetLocks.delete(key);
    }
  }
}

function sha256Hex(content: string | Buffer): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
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
    skillName.includes("\0") ||
    skillName.includes("/") ||
    skillName.includes("\\") ||
    skillName.startsWith(".")
  ) {
    return false;
  }
  return !isClaudeCredentialOrSessionEntry(skillName);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && NodePath.isAbsolute(value) && !value.includes("\0");
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

async function readManifest(targetDir: string): Promise<OwnedLinkManifest | "corrupt" | undefined> {
  const manifestPath = NodePath.join(targetDir, OWNED_LINK_MANIFEST_FILENAME);
  const stats = await lstatOrUndefined(manifestPath);
  if (stats === undefined) return undefined;
  if (!stats.isFile()) return "corrupt";

  try {
    const value: unknown = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      !isAbsolutePath(value.sourceDir) ||
      !isRecord(value.links) ||
      !isRecord(value.managedFiles)
    ) {
      return "corrupt";
    }

    const links: Record<string, LinkRecord> = {};
    for (const [key, entry] of Object.entries(value.links)) {
      if (key === "settings.json" || !isAllowedManifestRelPath(key)) return "corrupt";
      if (isAbsolutePath(entry)) {
        links[key] = entry;
      } else if (
        isRecord(entry) &&
        isAbsolutePath(entry.target) &&
        isAbsolutePath(entry.previousTarget)
      ) {
        links[key] = { target: entry.target, previousTarget: entry.previousTarget };
      } else {
        return "corrupt";
      }
    }

    const managedFiles: Record<string, ManagedFileRecord> = {};
    for (const [key, entry] of Object.entries(value.managedFiles)) {
      if (
        key !== "settings.json" ||
        !isRecord(entry) ||
        !isAbsolutePath(entry.sourcePath) ||
        !isHash(entry.sha256) ||
        (entry.previousSha256 !== undefined && !isHash(entry.previousSha256))
      ) {
        return "corrupt";
      }
      managedFiles[key] = {
        sourcePath: entry.sourcePath,
        sha256: entry.sha256,
        ...(entry.previousSha256 === undefined ? {} : { previousSha256: entry.previousSha256 }),
      };
    }
    return { version: 1, sourceDir: value.sourceDir, links, managedFiles };
  } catch {
    return "corrupt";
  }
}

async function replaceAtomically(
  filePath: string,
  write: (tempPath: string) => Promise<void>,
  canReplace?: () => Promise<boolean>,
): Promise<boolean> {
  const tempPath = NodePath.join(
    NodePath.dirname(filePath),
    `.zxcz-owned-${process.pid}.${NodeCrypto.randomBytes(12).toString("hex")}.tmp`,
  );
  let removeTemp = true;
  try {
    try {
      await write(tempPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") removeTemp = false;
      throw error;
    }
    if (canReplace !== undefined && !(await canReplace())) return false;
    await NodeFSP.rename(tempPath, filePath);
    removeTemp = false;
    return true;
  } finally {
    if (removeTemp) await NodeFSP.rm(tempPath, { force: true });
  }
}

function writePrivateFile(filePath: string, content: string, canReplace?: () => Promise<boolean>) {
  return replaceAtomically(
    filePath,
    (tempPath) =>
      NodeFSP.writeFile(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 }),
    canReplace,
  );
}

async function writeManifest(targetDir: string, manifest: OwnedLinkManifest): Promise<void> {
  const manifestPath = NodePath.join(targetDir, OWNED_LINK_MANIFEST_FILENAME);
  if (Object.keys(manifest.links).length === 0 && Object.keys(manifest.managedFiles).length === 0) {
    if ((await lstatOrUndefined(manifestPath))?.isFile()) await NodeFSP.unlink(manifestPath);
    return;
  }
  await writePrivateFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function readLinkTarget(linkPath: string): Promise<string | undefined> {
  if (!(await lstatOrUndefined(linkPath))?.isSymbolicLink()) return undefined;
  return NodePath.resolve(NodePath.dirname(linkPath), await NodeFSP.readlink(linkPath));
}

function ownsLink(record: LinkRecord | undefined, target: string | undefined): boolean {
  return (
    target !== undefined &&
    record !== undefined &&
    (typeof record === "string"
      ? target === record
      : target === record.target || target === record.previousTarget)
  );
}

async function readFileHash(filePath: string): Promise<string | undefined> {
  if (!(await lstatOrUndefined(filePath))?.isFile()) return undefined;
  return sha256Hex(await NodeFSP.readFile(filePath));
}

function ownsFile(record: ManagedFileRecord | undefined, hash: string | undefined): boolean {
  return hash !== undefined && (hash === record?.sha256 || hash === record?.previousSha256);
}

async function hasSafeParent(targetDir: string, linkPath: string): Promise<boolean> {
  const parent = NodePath.dirname(linkPath);
  if (parent === targetDir) return true;
  const stats = await lstatOrUndefined(parent);
  return stats === undefined || stats.isDirectory();
}

async function removeOwnedLink(targetDir: string, linkPath: string, record: LinkRecord) {
  if (!(await hasSafeParent(targetDir, linkPath))) return "unsafe-parent";
  const owned = ownsLink(record, await readLinkTarget(linkPath));
  if (!(await hasSafeParent(targetDir, linkPath))) return "unsafe-parent";
  if (!owned) return "unowned";
  await NodeFSP.unlink(linkPath);
  return "removed";
}

async function readSanitizedSourceSettings(sourceDir: string) {
  const sourcePath = NodePath.join(sourceDir, "settings.json");
  if (!(await lstatOrUndefined(sourcePath))?.isFile()) return undefined;
  try {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(sourcePath, "utf8"));
    if (!isRecord(parsed)) return undefined;

    // Only copy scalar preferences. Settings such as env, hooks and permissions can carry credentials.
    const preferences: Record<string, string | boolean> = {};
    if (typeof parsed.theme === "string") preferences.theme = parsed.theme;
    if (typeof parsed.language === "string") preferences.language = parsed.language;
    for (const key of ["alwaysThinkingEnabled", "showTurnDuration", "spinnerTipsEnabled"]) {
      if (typeof parsed[key] === "boolean") preferences[key] = parsed[key];
    }
    const content = `${JSON.stringify(preferences, null, 2)}\n`;
    return { sourcePath, content, sha256: sha256Hex(content) };
  } catch {
    return undefined;
  }
}

async function isShareableTree(candidate: string): Promise<boolean> {
  const stats = await lstatOrUndefined(candidate);
  if (stats?.isFile()) return true;
  if (!stats?.isDirectory()) return false;
  for (const name of await NodeFSP.readdir(candidate)) {
    if (
      isClaudeCredentialOrSessionEntry(name) ||
      !(await isShareableTree(NodePath.join(candidate, name)))
    ) {
      return false;
    }
  }
  return true;
}

async function isShareableEntry(candidate: string): Promise<boolean> {
  const physicalPath = await realpathOrUndefined(candidate);
  return (
    physicalPath !== undefined &&
    NodePath.relative(candidate, physicalPath) === "" &&
    (await isShareableTree(candidate))
  );
}

async function collectDesiredClaudeLinks(sourceDir: string): Promise<Map<string, string>> {
  const desired = new Map<string, string>();
  for (const entry of CLAUDE_SHARED_SYMLINK_ENTRIES) {
    const candidate = NodePath.join(sourceDir, entry);
    if (await isShareableEntry(candidate)) desired.set(entry, candidate);
  }
  const skillsDir = NodePath.join(sourceDir, "skills");
  if ((await lstatOrUndefined(skillsDir))?.isDirectory()) {
    for (const name of await NodeFSP.readdir(skillsDir)) {
      const relPath = `skills/${name}`;
      const candidate = NodePath.join(skillsDir, name);
      if (isAllowedManifestRelPath(relPath) && (await isShareableEntry(candidate))) {
        desired.set(relPath, candidate);
      }
    }
  }
  return desired;
}

export async function syncClaudeSharedConfigAsync(input: {
  readonly sourceDir: string;
  readonly targetDir: string;
}): Promise<SyncOwnedLinksResult> {
  const result = {
    created: [] as Array<string>,
    updated: [] as Array<string>,
    removed: [] as Array<string>,
    skippedConflicts: [] as Array<string>,
    unchanged: [] as Array<string>,
  };
  const sourceDir = await realpathOrUndefined(input.sourceDir);
  if (sourceDir === undefined) return result;
  await NodeFSP.mkdir(input.targetDir, { recursive: true });
  return withTargetLock(input.targetDir, async (targetDir) => {
    if (sourceDir === targetDir) return result;
    const previous = await readManifest(targetDir);
    if (previous === "corrupt") return result;

    const links = { ...previous?.links };
    const managedFiles = { ...previous?.managedFiles };
    const manifest: OwnedLinkManifest = { version: 1, sourceDir, links, managedFiles };
    const desiredLinks = await collectDesiredClaudeLinks(sourceDir);
    const desiredSettings = await readSanitizedSourceSettings(sourceDir);

    for (const [relPath, record] of Object.entries(links)) {
      if (desiredLinks.has(relPath)) continue;
      const removal = await removeOwnedLink(targetDir, NodePath.join(targetDir, relPath), record);
      if (removal === "unsafe-parent") {
        result.skippedConflicts.push(relPath);
        continue;
      }
      if (removal === "removed") result.removed.push(relPath);
      delete links[relPath];
    }

    const pendingLinks: Array<{ relPath: string; target: string; current?: string }> = [];
    // Keep both identities until a replacement succeeds so interrupted writes remain recoverable.
    for (const [relPath, target] of desiredLinks) {
      const linkPath = NodePath.join(targetDir, relPath);
      if (!(await hasSafeParent(targetDir, linkPath))) {
        result.skippedConflicts.push(relPath);
        continue;
      }
      const current = await readLinkTarget(linkPath);
      const owned = ownsLink(links[relPath], current);
      if (owned && current === target) {
        links[relPath] = target;
        result.unchanged.push(relPath);
      } else if (owned && current !== undefined) {
        links[relPath] = { target, previousTarget: current };
        pendingLinks.push({ relPath, target, current });
      } else if ((await lstatOrUndefined(linkPath)) === undefined) {
        links[relPath] = target;
        pendingLinks.push({ relPath, target });
      } else {
        delete links[relPath];
        result.skippedConflicts.push(relPath);
      }
    }

    if (pendingLinks.length > 0) await writeManifest(targetDir, manifest);
    for (const { relPath, target, current } of pendingLinks) {
      const linkPath = NodePath.join(targetDir, relPath);
      if (await hasSafeParent(targetDir, linkPath)) {
        if (current === undefined) {
          await NodeFSP.mkdir(NodePath.dirname(linkPath), { recursive: true });
          if (await hasSafeParent(targetDir, linkPath)) {
            await NodeFSP.symlink(target, linkPath);
            result.created.push(relPath);
            continue;
          }
        } else if (
          await replaceAtomically(
            linkPath,
            (tempPath) => NodeFSP.symlink(target, tempPath),
            async () =>
              (await hasSafeParent(targetDir, linkPath)) &&
              (await readLinkTarget(linkPath)) === current,
          )
        ) {
          links[relPath] = target;
          result.updated.push(relPath);
          continue;
        }
      }
      const previousLink = previous?.links[relPath];
      if (previousLink === undefined) delete links[relPath];
      else links[relPath] = previousLink;
      result.skippedConflicts.push(relPath);
    }

    const settingsPath = NodePath.join(targetDir, "settings.json");
    const previousSettings = managedFiles["settings.json"];
    const settingsStats = await lstatOrUndefined(settingsPath);
    const currentHash = await readFileHash(settingsPath);
    const ownedSettings = ownsFile(previousSettings, currentHash);
    if (desiredSettings === undefined) {
      if (ownedSettings) {
        await NodeFSP.unlink(settingsPath);
        result.removed.push("settings.json");
      }
      delete managedFiles["settings.json"];
    } else if (ownedSettings || settingsStats === undefined) {
      const { content, ...record } = desiredSettings;
      const privateMode =
        Effect.runSync(HostProcess.isWindows) || ((settingsStats?.mode ?? 0) & 0o7777) === 0o600;
      if (currentHash === record.sha256 && privateMode) {
        managedFiles["settings.json"] = record;
        result.unchanged.push("settings.json");
      } else {
        managedFiles["settings.json"] = {
          ...record,
          ...(currentHash === undefined ? {} : { previousSha256: currentHash }),
        };
        await writeManifest(targetDir, manifest);
        const replaced = await writePrivateFile(settingsPath, content, async () =>
          currentHash === undefined
            ? (await lstatOrUndefined(settingsPath)) === undefined
            : (await readFileHash(settingsPath)) === currentHash,
        );
        if (replaced) {
          managedFiles["settings.json"] = record;
          (settingsStats === undefined ? result.created : result.updated).push("settings.json");
        } else {
          delete managedFiles["settings.json"];
          result.skippedConflicts.push("settings.json");
        }
      }
    } else {
      delete managedFiles["settings.json"];
      result.skippedConflicts.push("settings.json");
    }

    if (
      previous !== undefined ||
      Object.keys(links).length > 0 ||
      Object.keys(managedFiles).length > 0
    ) {
      await writeManifest(targetDir, manifest);
    }
    return result;
  });
}

export async function cleanupClaudeSharedConfigAsync(
  targetDir: string,
  expectedPhysicalDir?: string,
): Promise<CleanupOwnedLinksResult> {
  const result = { removed: [] as Array<string>, preserved: [] as Array<string> };
  if ((await realpathOrUndefined(targetDir)) === undefined) return result;
  return withTargetLock(targetDir, async (physicalDir) => {
    if (expectedPhysicalDir !== undefined && physicalDir !== expectedPhysicalDir) return result;
    const manifest = await readManifest(physicalDir);
    if (manifest === undefined || manifest === "corrupt") return result;

    const links = { ...manifest.links };
    for (const [relPath, record] of Object.entries(links)) {
      const removal = await removeOwnedLink(
        physicalDir,
        NodePath.join(physicalDir, relPath),
        record,
      );
      (removal === "removed" ? result.removed : result.preserved).push(relPath);
      if (removal !== "unsafe-parent") delete links[relPath];
    }

    for (const [relPath, record] of Object.entries(manifest.managedFiles)) {
      const filePath = NodePath.join(physicalDir, relPath);
      if (ownsFile(record, await readFileHash(filePath))) {
        await NodeFSP.unlink(filePath);
        result.removed.push(relPath);
      } else {
        result.preserved.push(relPath);
      }
    }
    await writeManifest(physicalDir, { ...manifest, links, managedFiles: {} });
    return result;
  });
}

export const syncClaudeSharedConfig = Effect.fn("OwnedLink.syncClaudeSharedConfig")(
  function* (input: { readonly sourceDir: string; readonly targetDir: string }) {
    return yield* Effect.promise(() => syncClaudeSharedConfigAsync(input));
  },
);

export const cleanupClaudeSharedConfig = Effect.fn("OwnedLink.cleanupClaudeSharedConfig")(
  function* (physicalDir: string) {
    return yield* Effect.promise(() => cleanupClaudeSharedConfigAsync(physicalDir, physicalDir));
  },
);
