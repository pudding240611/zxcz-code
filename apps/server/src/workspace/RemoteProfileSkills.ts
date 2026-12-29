// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 computes deterministic content-addressed skill snapshot digests.
import * as NodeCrypto from "node:crypto";
import {
  EnvironmentProfileId,
  normalizeRepositoryIdentity,
  type RoamingSkill,
} from "@t3tools/contracts";
import type { ProviderAdapterV2ProfileConfig } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  assertRoamingBundleHygiene,
  renderVerifiedMaterializedSkill,
  verifyNoSymlinkEscape,
  type RoamingHygieneWarning,
} from "../environment/RoamingHygiene.ts";
import { isRemotePlaceholderPath } from "./RemoteBinding.ts";

const WRITABLE_DIR_MODE = 0o700;
const READONLY_DIR_MODE = 0o500;
const WRITABLE_FILE_MODE = 0o600;
const READONLY_FILE_MODE = 0o400;
const ROAMING_MANIFEST_FILENAME = ".roaming-manifest.json";
export const ROAMING_SKILL_SNAPSHOTS_DIR_NAME = "roaming-skill-snapshots";
const SNAPSHOT_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}-(?:all|[0-9a-f]{12})-[0-9a-f]{16}$/u;

const RoamingSkillsManifest = Schema.Struct({
  version: Schema.Literal(1),
  profileId: EnvironmentProfileId,
  repositoryIdentity: Schema.NullOr(Schema.String),
  digest: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
});

const decodeManifestJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(RoamingSkillsManifest)),
);
const encodeManifestJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(RoamingSkillsManifest)),
);

export type RemoteProfileSkillDriver = "codex" | "claudeAgent" | "antigravity";

export const toRemoteSkillDriver = (driver: string): RemoteProfileSkillDriver | undefined => {
  switch (driver) {
    case "codex":
      return "codex";
    case "claudeAgent":
      return "claudeAgent";
    case "antigravity":
      return "antigravity";
    default:
      return undefined;
  }
};

export class RemoteProfileSkillsError extends Schema.TaggedError<RemoteProfileSkillsError>()(
  "RemoteProfileSkillsError",
  {
    reason: Schema.Literals([
      "placeholder_forbidden",
      "hygiene_rejected",
      "symlink_escape",
      "integrity_mismatch",
      "io_error",
    ]),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface RemoteProfileSkillFileEntry {
  readonly relativePath: string;
  readonly content: string;
}

/**
 * Computes a deterministic SHA-256 digest over a sorted skill file set and its profile/repo scope,
 * inspired by `vercel-labs/skills` `hashSkillFiles`.
 */
export const computeSkillFilesDigest = (input: {
  readonly profileId: EnvironmentProfileId;
  readonly repositoryIdentity?: string | undefined;
  readonly files: ReadonlyArray<RemoteProfileSkillFileEntry>;
}): string => {
  const normalizedRepo = normalizeRepositoryIdentity(input.repositoryIdentity) ?? "";
  const sorted = [...input.files].sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  );
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`zxcz-remote-profile-skills-v1\0${input.profileId}\0${normalizedRepo}\0`, "utf8");
  for (const file of sorted) {
    const contentBytes = Buffer.from(file.content, "utf8");
    hash.update(`${file.relativePath}\0${contentBytes.byteLength}\0`, "utf8");
    hash.update(contentBytes);
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
};

const sha256Utf8 = (content: string): string =>
  NodeCrypto.createHash("sha256").update(content, "utf8").digest("hex");

const snapshotLocks = new Map<string, Semaphore.Semaphore>();

const getSnapshotLock = (key: string): Semaphore.Semaphore => {
  let lock = snapshotLocks.get(key);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    snapshotLocks.set(key, lock);
  }
  return lock;
};

/**
 * Resolves the content-addressed immutable snapshot paths under Hub `stateDir`:
 * `<stateDir>/profiles/roaming-skill-snapshots/<profileId>-<repoKey>-<digest16>/skills`.
 */
export const resolveImmutableSkillSnapshotPaths = (
  path: Path.Path,
  input: {
    readonly stateDir: string;
    readonly profileId: EnvironmentProfileId;
    readonly repositoryIdentity?: string | undefined;
    readonly digest: string;
  },
): {
  readonly snapshotsRoot: string;
  readonly snapshotKey: string;
  readonly snapshotDir: string;
  readonly skillsDir: string;
  readonly rootGuardDir: string;
} => {
  const normalizedRepo = normalizeRepositoryIdentity(input.repositoryIdentity);
  const repoKey = normalizedRepo === undefined ? "all" : sha256Utf8(normalizedRepo).slice(0, 12);
  const snapshotKey = `${input.profileId}-${repoKey}-${input.digest.slice(0, 16)}`;
  const rootGuardDir = path.resolve(input.stateDir);
  const snapshotsRoot = path.join(rootGuardDir, "profiles", ROAMING_SKILL_SNAPSHOTS_DIR_NAME);
  const snapshotDir = path.join(snapshotsRoot, snapshotKey);
  const skillsDir = path.join(snapshotDir, "skills");
  return { snapshotsRoot, snapshotKey, snapshotDir, skillsDir, rootGuardDir };
};

/**
 * Returns true when `dir` points to a content-addressed Hub immutable skill snapshot directory
 * (`.../profiles/roaming-skill-snapshots/<profile>-<repoKey>-<digest16>/skills`).
 */
export const isImmutableRoamingSkillsSnapshotDir = (dir: string | undefined): dir is string => {
  if (typeof dir !== "string" || !dir.startsWith("/") || dir.includes("\0") || dir.includes("\\")) {
    return false;
  }
  if (isRemotePlaceholderPath(dir)) return false;
  const segments = dir.split("/").filter(Boolean);
  if (segments.length < 4) return false;
  if (segments.some((segment) => segment === "." || segment === "..")) return false;
  const skillsLeaf = segments.at(-1);
  const snapshotKey = segments.at(-2);
  const snapshotsDir = segments.at(-3);
  const profilesDir = segments.at(-4);
  return (
    skillsLeaf === "skills" &&
    snapshotKey !== undefined &&
    SNAPSHOT_KEY_PATTERN.test(snapshotKey) &&
    snapshotsDir === ROAMING_SKILL_SNAPSHOTS_DIR_NAME &&
    profilesDir === "profiles"
  );
};

/**
 * Validates that a `ProviderAdapterV2ProfileConfig` is safe to inject into an A+ remote workspace
 * provider session: host-local MCP servers must be stripped (`mcpServers.length === 0`) and any
 * referenced skills must live strictly inside a Hub-side immutable skill snapshot directory.
 */
export const sanitizeRemoteProfileConfig = (
  profileConfig: ProviderAdapterV2ProfileConfig | undefined,
): ProviderAdapterV2ProfileConfig | undefined => {
  if (profileConfig === undefined) return undefined;
  // Fail-closed: raw local profile projections carrying host MCP servers are never admitted remotely.
  if (profileConfig.mcpServers.length > 0) return undefined;

  const hasValidSkillsDir = isImmutableRoamingSkillsSnapshotDir(profileConfig.skillsDir);
  const safeSkills = hasValidSkillsDir
    ? profileConfig.skills.filter(
        (skill) =>
          !isRemotePlaceholderPath(skill.skillPath) &&
          !skill.skillPath.includes("..") &&
          !skill.skillPath.includes("\0") &&
          !skill.skillPath.includes("\\") &&
          skill.skillPath.startsWith(`${profileConfig.skillsDir}/`) &&
          skill.skillPath.endsWith("/SKILL.md"),
      )
    : [];
  const personalInstructions = profileConfig.personalInstructions?.trim();
  const hasInstructions = personalInstructions !== undefined && personalInstructions.length > 0;
  if (!hasInstructions && safeSkills.length === 0) return undefined;

  return {
    profile: profileConfig.profile,
    revision: profileConfig.revision,
    ...(hasInstructions ? { personalInstructions: profileConfig.personalInstructions } : {}),
    ...(hasValidSkillsDir && safeSkills.length > 0 ? { skillsDir: profileConfig.skillsDir } : {}),
    skills: safeSkills,
    mcpServers: [],
  };
};

const isNotFoundError = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  (cause as { readonly _tag?: unknown })._tag === "PlatformError" &&
  "reason" in cause &&
  typeof (cause as { readonly reason?: { readonly _tag?: unknown } }).reason === "object" &&
  (cause as { readonly reason?: { readonly _tag?: unknown } }).reason?._tag === "NotFound";

const clearDirectoryWithoutFollowingSymlinks = Effect.fn(
  "RemoteProfileSkills.clearDirectoryWithoutFollowingSymlinks",
)(function* (
  targetDir: string,
  depth = 0,
): Effect.fn.Return<void, RemoteProfileSkillsError, FileSystem.FileSystem | Path.Path> {
  if (depth > 8) {
    return yield* new RemoteProfileSkillsError({
      reason: "symlink_escape",
      detail: "Materialized skills directory exceeded maximum nesting depth.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* fs.lstat(targetDir).pipe(
    Effect.catchIf(isNotFoundError, () => Effect.undefined),
    Effect.mapError(
      (cause) =>
        new RemoteProfileSkillsError({
          reason: "io_error",
          detail: "Could not inspect remote shadow skills directory.",
          cause,
        }),
    ),
  );
  if (stat === undefined) return;
  if (stat.type === "SymbolicLink") {
    return yield* new RemoteProfileSkillsError({
      reason: "symlink_escape",
      detail: "Refusing to clear or write through a symbolic link in remote shadow skills.",
    });
  }
  if (stat.type !== "Directory") {
    return yield* new RemoteProfileSkillsError({
      reason: "io_error",
      detail: "Remote shadow skills path is not a directory.",
    });
  }
  yield* fs.chmod(targetDir, WRITABLE_DIR_MODE).pipe(Effect.ignore);
  const entries = yield* fs.readDirectory(targetDir).pipe(
    Effect.mapError(
      (cause) =>
        new RemoteProfileSkillsError({
          reason: "io_error",
          detail: "Could not list remote shadow skills directory.",
          cause,
        }),
    ),
  );
  for (const entry of entries) {
    const childPath = path.join(targetDir, entry);
    const childStat = yield* fs.lstat(childPath).pipe(
      Effect.catchIf(isNotFoundError, () => Effect.undefined),
      Effect.mapError(
        (cause) =>
          new RemoteProfileSkillsError({
            reason: "io_error",
            detail: "Could not inspect existing remote shadow skill entry.",
            cause,
          }),
      ),
    );
    if (childStat === undefined) continue;
    if (childStat.type === "SymbolicLink") {
      yield* fs.remove(childPath, { force: true }).pipe(Effect.ignore);
      continue;
    }
    if (childStat.type === "Directory") {
      yield* clearDirectoryWithoutFollowingSymlinks(childPath, depth + 1);
      yield* fs.remove(childPath, { recursive: true, force: true }).pipe(Effect.ignore);
      continue;
    }
    yield* fs.chmod(childPath, WRITABLE_FILE_MODE).pipe(Effect.ignore);
    yield* fs.remove(childPath, { force: true }).pipe(Effect.ignore);
  }
});

const unlockDirectoryTreeWithoutFollowingSymlinks = Effect.fn(
  "RemoteProfileSkills.unlockDirectoryTreeWithoutFollowingSymlinks",
)(function* (
  targetDir: string,
  depth = 0,
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  if (depth > 8) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* fs.lstat(targetDir).pipe(Effect.option);
  if (stat._tag === "None" || stat.value.type !== "Directory") return;
  yield* fs.chmod(targetDir, WRITABLE_DIR_MODE).pipe(Effect.ignore);
  const entries = yield* fs.readDirectory(targetDir).pipe(Effect.orElseSucceed(() => []));
  for (const entry of entries) {
    const childPath = path.join(targetDir, entry);
    const childStat = yield* fs.lstat(childPath).pipe(Effect.option);
    if (childStat._tag === "None") continue;
    if (childStat.value.type === "Directory") {
      yield* unlockDirectoryTreeWithoutFollowingSymlinks(childPath, depth + 1);
    } else if (childStat.value.type === "File") {
      yield* fs.chmod(childPath, WRITABLE_FILE_MODE).pipe(Effect.ignore);
    }
  }
});

/**
 * Restores writable permissions on read-only immutable snapshot directories under `stateDir`
 * without following symlinks, for safe GC or ephemeral test stateDir teardown.
 */
export const unlockSkillSnapshotsDir = Effect.fn("RemoteProfileSkills.unlockSkillSnapshotsDir")(
  function* (stateDir: string): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const path = yield* Path.Path;
    yield* unlockDirectoryTreeWithoutFollowingSymlinks(
      path.join(stateDir, "profiles", ROAMING_SKILL_SNAPSHOTS_DIR_NAME),
    );
  },
);

const ensureSafeDirectoryChain = Effect.fn("RemoteProfileSkills.ensureSafeDirectoryChain")(
  function* (
    rootDir: string,
    targetDir: string,
  ): Effect.fn.Return<void, RemoteProfileSkillsError, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(rootDir, { recursive: true, mode: WRITABLE_DIR_MODE }).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteProfileSkillsError({
            reason: "io_error",
            detail: "Could not ensure Hub remote shadow root directory.",
            cause,
          }),
      ),
    );
    const relative = path.relative(path.resolve(rootDir), path.resolve(targetDir));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return yield* new RemoteProfileSkillsError({
        reason: "symlink_escape",
        detail: "Remote shadow skills directory escaped its Hub root directory.",
      });
    }
    let current = path.resolve(rootDir);
    const segments = relative.length === 0 ? [] : relative.split(path.sep).filter(Boolean);
    for (const segment of segments) {
      current = path.join(current, segment);
      const stat = yield* fs.lstat(current).pipe(
        Effect.catchIf(isNotFoundError, () => Effect.undefined),
        Effect.mapError(
          (cause) =>
            new RemoteProfileSkillsError({
              reason: "io_error",
              detail: "Could not inspect Hub remote shadow path segment.",
              cause,
            }),
        ),
      );
      if (stat !== undefined) {
        if (stat.type === "SymbolicLink") {
          return yield* new RemoteProfileSkillsError({
            reason: "symlink_escape",
            detail: "Refusing to traverse symbolic link in Hub remote shadow home.",
          });
        }
        if (stat.type !== "Directory") {
          return yield* new RemoteProfileSkillsError({
            reason: "io_error",
            detail: "Expected directory in Hub remote shadow home path.",
          });
        }
        continue;
      }
      const mkdirResult = yield* fs
        .makeDirectory(current, { mode: WRITABLE_DIR_MODE })
        .pipe(Effect.result);
      if (mkdirResult._tag === "Failure") {
        const isAlreadyExists =
          mkdirResult.failure._tag === "PlatformError" &&
          mkdirResult.failure.reason._tag === "AlreadyExists";
        if (!isAlreadyExists) {
          return yield* new RemoteProfileSkillsError({
            reason: "io_error",
            detail: "Could not create Hub remote shadow home directory.",
            cause: mkdirResult.failure,
          });
        }
        const racedStat = yield* fs.lstat(current).pipe(
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "io_error",
                detail: "Could not re-inspect Hub remote shadow path segment.",
                cause,
              }),
          ),
        );
        if (racedStat.type === "SymbolicLink") {
          return yield* new RemoteProfileSkillsError({
            reason: "symlink_escape",
            detail: "Refusing to traverse symbolic link in Hub remote shadow home.",
          });
        }
        if (racedStat.type !== "Directory") {
          return yield* new RemoteProfileSkillsError({
            reason: "io_error",
            detail: "Expected directory in Hub remote shadow home path.",
          });
        }
      }
    }
    const verified = yield* verifyNoSymlinkEscape(rootDir, targetDir).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteProfileSkillsError({
            reason: "symlink_escape",
            detail: cause.message,
            cause,
          }),
      ),
    );
    if (isRemotePlaceholderPath(verified)) {
      return yield* new RemoteProfileSkillsError({
        reason: "placeholder_forbidden",
        detail: "Remote shadow skills directory resolved inside a .zxcz-remote placeholder.",
      });
    }
  },
);

const writeReadOnlyFileAtomically = Effect.fn("RemoteProfileSkills.writeReadOnlyFileAtomically")(
  function* (
    directory: string,
    targetPath: string,
    content: string,
  ): Effect.fn.Return<void, RemoteProfileSkillsError, FileSystem.FileSystem> {
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const tempPath = yield* fs.makeTempFileScoped({
          directory,
          prefix: ".remote-skill-",
        });
        yield* fs.writeFileString(tempPath, content, { mode: WRITABLE_FILE_MODE });
        yield* fs.chmod(tempPath, READONLY_FILE_MODE);
        yield* fs.rename(tempPath, targetPath);
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteProfileSkillsError({
            reason: "io_error",
            detail: "Could not atomically write read-only remote shadow skill file.",
            cause,
          }),
      ),
    );
  },
);

export interface MaterializeRemoteProfileSkillsInput {
  readonly stateDir: string;
  readonly driver?: RemoteProfileSkillDriver | undefined;
  readonly instanceId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly profileId: EnvironmentProfileId;
  readonly repositoryIdentity?: string | undefined;
  readonly skills: ReadonlyArray<RoamingSkill>;
}

export interface MaterializedRemoteProfileSkill {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly skillPath: string;
  readonly sha256: string;
}

export interface MaterializedRemoteProfileSkills {
  readonly profileId: EnvironmentProfileId;
  readonly repositoryIdentity: string | undefined;
  readonly snapshotDir: string;
  readonly skillsDir: string;
  readonly digest: string;
  readonly fileDigests: Readonly<Record<string, string>>;
  readonly skills: ReadonlyArray<MaterializedRemoteProfileSkill>;
  readonly warnings: ReadonlyArray<RoamingHygieneWarning>;
}

/**
 * Verifies approved profile skills via offline `RoamingHygiene`, computes a deterministic SHA-256
 * bundle digest, and publishes an immutable content-addressed read-only snapshot under Hub
 * `stateDir/profiles/roaming-skill-snapshots/<profile>-<repoKey>-<digest16>/skills`.
 * Concurrent sessions with different profiles or revisions never overwrite each other's files.
 */
export const materializeRemoteProfileSkills = Effect.fn(
  "RemoteProfileSkills.materializeRemoteProfileSkills",
)(function* (
  input: MaterializeRemoteProfileSkillsInput,
): Effect.fn.Return<
  MaterializedRemoteProfileSkills,
  RemoteProfileSkillsError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (isRemotePlaceholderPath(input.stateDir)) {
    return yield* new RemoteProfileSkillsError({
      reason: "placeholder_forbidden",
      detail: "Remote profile skills must never be materialized inside a .zxcz-remote placeholder.",
    });
  }

  const normalizedRepo = normalizeRepositoryIdentity(input.repositoryIdentity);
  const warnings = yield* assertRoamingBundleHygiene({
    personalInstructions: "",
    skills: input.skills,
    mcpTemplates: [],
  }).pipe(
    Effect.mapError(
      (cause) =>
        new RemoteProfileSkillsError({
          reason: "hygiene_rejected",
          detail: cause.message,
          cause,
        }),
    ),
  );

  const scopedSkills = input.skills
    .filter((skill) => {
      if (skill.repositoryIdentity === undefined) return true;
      return (
        normalizedRepo !== undefined &&
        normalizeRepositoryIdentity(skill.repositoryIdentity) === normalizedRepo
      );
    })
    .toSorted((left, right) => (left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0));

  const renderedEntries: Array<{
    readonly skill: RoamingSkill;
    readonly relativePath: string;
    readonly content: string;
    readonly sha256: string;
  }> = [];

  for (const skill of scopedSkills) {
    const content = yield* renderVerifiedMaterializedSkill(skill).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteProfileSkillsError({
            reason: "hygiene_rejected",
            detail: cause.message,
            cause,
          }),
      ),
    );
    renderedEntries.push({
      skill,
      relativePath: `${skill.slug}/SKILL.md`,
      content,
      sha256: sha256Utf8(content),
    });
  }

  const digest = computeSkillFilesDigest({
    profileId: input.profileId,
    repositoryIdentity: normalizedRepo,
    files: renderedEntries.map(({ relativePath, content }) => ({ relativePath, content })),
  });
  const fileDigests = Object.fromEntries(
    renderedEntries.map((entry) => [entry.relativePath, entry.sha256]),
  );

  const { snapshotsRoot, snapshotDir, skillsDir, rootGuardDir } =
    resolveImmutableSkillSnapshotPaths(path, {
      stateDir: input.stateDir,
      profileId: input.profileId,
      repositoryIdentity: normalizedRepo,
      digest,
    });

  if (isRemotePlaceholderPath(snapshotDir) || isRemotePlaceholderPath(skillsDir)) {
    return yield* new RemoteProfileSkillsError({
      reason: "placeholder_forbidden",
      detail: "Remote profile skills must never be materialized inside a .zxcz-remote placeholder.",
    });
  }

  const verifyPublishedSnapshot = Effect.gen(function* () {
    const verifiedSnapshot = yield* verifyNoSymlinkEscape(rootGuardDir, snapshotDir).pipe(
      Effect.option,
    );
    if (verifiedSnapshot._tag === "None" || isRemotePlaceholderPath(verifiedSnapshot.value)) {
      return false;
    }
    const verifiedDir = yield* verifyNoSymlinkEscape(rootGuardDir, skillsDir).pipe(Effect.option);
    if (verifiedDir._tag === "None" || isRemotePlaceholderPath(verifiedDir.value)) {
      return false;
    }

    // 1. Exact check of snapshotDir root: must contain ONLY the `skills` directory.
    const snapshotEntries = yield* fs.readDirectory(snapshotDir).pipe(Effect.option);
    if (
      snapshotEntries._tag === "None" ||
      snapshotEntries.value.length !== 1 ||
      snapshotEntries.value[0] !== "skills"
    ) {
      return false;
    }
    const skillsDirStat = yield* fs.lstat(skillsDir).pipe(Effect.option);
    if (skillsDirStat._tag === "None" || skillsDirStat.value.type !== "Directory") {
      return false;
    }

    // 2. Exact check of skillsDir entries: must contain ONLY `.roaming-manifest.json` + expected slugs.
    const skillsDirEntries = yield* fs.readDirectory(skillsDir).pipe(Effect.option);
    if (skillsDirEntries._tag === "None") return false;
    const expectedTopLevel = new Set<string>([
      ROAMING_MANIFEST_FILENAME,
      ...renderedEntries.map((entry) => entry.skill.slug),
    ]);
    if (skillsDirEntries.value.length !== expectedTopLevel.size) return false;
    for (const name of skillsDirEntries.value) {
      if (!expectedTopLevel.has(name)) return false;
    }

    const manifestPath = path.join(skillsDir, ROAMING_MANIFEST_FILENAME);
    const manifestStat = yield* fs.lstat(manifestPath).pipe(Effect.option);
    if (manifestStat._tag === "None" || manifestStat.value.type !== "File") return false;
    const rawManifest = yield* fs.readFileString(manifestPath).pipe(Effect.option);
    if (rawManifest._tag === "None") return false;
    const parsed = decodeManifestJson(rawManifest.value);
    if (parsed._tag === "None" || parsed.value.digest !== digest) return false;

    // 3. Exact check of each skill directory: must be a Directory containing ONLY `SKILL.md` with matching SHA-256.
    for (const entry of renderedEntries) {
      const skillDir = path.join(skillsDir, entry.skill.slug);
      const skillDirStat = yield* fs.lstat(skillDir).pipe(Effect.option);
      if (skillDirStat._tag === "None" || skillDirStat.value.type !== "Directory") {
        return false;
      }
      const slugEntries = yield* fs.readDirectory(skillDir).pipe(Effect.option);
      if (
        slugEntries._tag === "None" ||
        slugEntries.value.length !== 1 ||
        slugEntries.value[0] !== "SKILL.md"
      ) {
        return false;
      }
      const skillPath = path.join(skillDir, "SKILL.md");
      const skillFileStat = yield* fs.lstat(skillPath).pipe(Effect.option);
      if (skillFileStat._tag === "None" || skillFileStat.value.type !== "File") {
        return false;
      }
      const verifiedSkill = yield* verifyNoSymlinkEscape(skillsDir, skillPath).pipe(Effect.option);
      if (verifiedSkill._tag === "None") return false;
      const diskContent = yield* fs.readFileString(skillPath).pipe(Effect.option);
      if (diskContent._tag === "None" || sha256Utf8(diskContent.value) !== entry.sha256) {
        return false;
      }
    }
    return true;
  });

  const lock = getSnapshotLock(snapshotDir);
  return yield* lock.withPermits(1)(
    Effect.gen(function* () {
      yield* ensureSafeDirectoryChain(rootGuardDir, snapshotsRoot);

      // Fast-path: immutable snapshot already published and verified on disk.
      if (yield* verifyPublishedSnapshot) {
        return {
          profileId: input.profileId,
          repositoryIdentity: normalizedRepo,
          snapshotDir,
          skillsDir,
          digest,
          fileDigests,
          skills: renderedEntries.map((entry) => ({
            slug: entry.skill.slug,
            title: entry.skill.title,
            description: entry.skill.description,
            skillPath: path.join(skillsDir, entry.skill.slug, "SKILL.md"),
            sha256: entry.sha256,
          })),
          warnings,
        };
      }

      // Check that the target snapshotDir itself is not a planted symlink before publishing.
      const existingStat = yield* fs.lstat(snapshotDir).pipe(
        Effect.catchIf(isNotFoundError, () => Effect.undefined),
        Effect.mapError(
          (cause) =>
            new RemoteProfileSkillsError({
              reason: "io_error",
              detail: "Could not inspect immutable skill snapshot directory.",
              cause,
            }),
        ),
      );
      if (existingStat !== undefined) {
        if (existingStat.type === "SymbolicLink") {
          return yield* new RemoteProfileSkillsError({
            reason: "symlink_escape",
            detail: "Refusing to publish through a symbolic link at immutable skill snapshot path.",
          });
        }
        // A corrupt/incomplete prior snapshot at the same content address is moved aside safely.
        const corruptDir = path.join(
          snapshotsRoot,
          `.corrupt-${NodeCrypto.randomBytes(6).toString("hex")}`,
        );
        yield* fs.rename(snapshotDir, corruptDir).pipe(
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "io_error",
                detail: "Could not quarantine corrupt skill snapshot directory.",
                cause,
              }),
          ),
        );
        yield* clearDirectoryWithoutFollowingSymlinks(corruptDir).pipe(
          Effect.andThen(fs.remove(corruptDir, { recursive: true, force: true })),
          Effect.ignore,
        );
      }

      const nonce = NodeCrypto.randomBytes(6).toString("hex");
      const stageSnapshotDir = path.join(snapshotsRoot, `.stage-${nonce}`);
      const stageSkillsDir = path.join(stageSnapshotDir, "skills");
      let published = false;

      yield* Effect.gen(function* () {
        yield* verifyNoSymlinkEscape(rootGuardDir, stageSnapshotDir).pipe(
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "symlink_escape",
                detail: cause.message,
                cause,
              }),
          ),
        );
        yield* fs.makeDirectory(stageSkillsDir, { recursive: true, mode: WRITABLE_DIR_MODE }).pipe(
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "io_error",
                detail: "Could not create immutable skill snapshot staging directory.",
                cause,
              }),
          ),
        );

        for (const entry of renderedEntries) {
          const skillDir = path.join(stageSkillsDir, entry.skill.slug);
          const skillPath = path.join(skillDir, "SKILL.md");
          yield* fs.makeDirectory(skillDir, { mode: WRITABLE_DIR_MODE }).pipe(
            Effect.mapError(
              (cause) =>
                new RemoteProfileSkillsError({
                  reason: "io_error",
                  detail: `Could not create staged directory for skill '${entry.skill.slug}'.`,
                  cause,
                }),
            ),
          );
          yield* verifyNoSymlinkEscape(stageSkillsDir, skillPath).pipe(
            Effect.mapError(
              (cause) =>
                new RemoteProfileSkillsError({
                  reason: "symlink_escape",
                  detail: cause.message,
                  cause,
                }),
            ),
          );
          yield* writeReadOnlyFileAtomically(skillDir, skillPath, entry.content);
          const readBack = yield* fs.readFileString(skillPath).pipe(
            Effect.mapError(
              (cause) =>
                new RemoteProfileSkillsError({
                  reason: "io_error",
                  detail: `Could not verify staged skill '${entry.skill.slug}'.`,
                  cause,
                }),
            ),
          );
          if (sha256Utf8(readBack) !== entry.sha256) {
            return yield* new RemoteProfileSkillsError({
              reason: "integrity_mismatch",
              detail: `Materialized skill '${entry.skill.slug}' failed SHA-256 verification.`,
            });
          }
        }

        const encodedManifest = yield* encodeManifestJson({
          version: 1,
          profileId: input.profileId,
          repositoryIdentity: normalizedRepo ?? null,
          digest,
          files: fileDigests,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "io_error",
                detail: "Could not encode immutable skill snapshot manifest.",
                cause,
              }),
          ),
        );
        yield* writeReadOnlyFileAtomically(
          stageSkillsDir,
          path.join(stageSkillsDir, ROAMING_MANIFEST_FILENAME),
          `${encodedManifest}\n`,
        );

        // Lock snapshot directories read-only (0o500) bottom-up before atomic publication.
        for (const entry of renderedEntries) {
          yield* fs
            .chmod(path.join(stageSkillsDir, entry.skill.slug), READONLY_DIR_MODE)
            .pipe(Effect.ignore);
        }
        yield* fs.chmod(stageSkillsDir, READONLY_DIR_MODE).pipe(Effect.ignore);
        yield* fs.chmod(stageSnapshotDir, READONLY_DIR_MODE).pipe(Effect.ignore);

        const renameResult = yield* fs.rename(stageSnapshotDir, snapshotDir).pipe(Effect.result);
        if (renameResult._tag === "Success") {
          published = true;
        } else if (yield* verifyPublishedSnapshot) {
          // Another process published the identical content-addressed snapshot concurrently.
          published = false;
        } else {
          return yield* new RemoteProfileSkillsError({
            reason: "io_error",
            detail: "Could not publish immutable skill snapshot directory.",
            cause: renameResult.failure,
          });
        }
      }).pipe(
        Effect.onExit(() =>
          published
            ? Effect.void
            : clearDirectoryWithoutFollowingSymlinks(stageSnapshotDir).pipe(
                Effect.andThen(fs.remove(stageSnapshotDir, { recursive: true, force: true })),
                Effect.ignore,
              ),
        ),
      );

      return {
        profileId: input.profileId,
        repositoryIdentity: normalizedRepo,
        snapshotDir,
        skillsDir,
        digest,
        fileDigests,
        skills: renderedEntries.map((entry) => ({
          slug: entry.skill.slug,
          title: entry.skill.title,
          description: entry.skill.description,
          skillPath: path.join(skillsDir, entry.skill.slug, "SKILL.md"),
          sha256: entry.sha256,
        })),
        warnings,
      };
    }),
  );
});

/**
 * Materializes skills referenced by an already-projected `ProviderAdapterV2ProfileConfig` into
 * a content-addressed immutable read-only Hub snapshot, re-verifying source symlink containment
 * and offline hygiene.
 */
export const materializeProjectedProfileSkills = Effect.fn(
  "RemoteProfileSkills.materializeProjectedProfileSkills",
)(function* (input: {
  readonly stateDir: string;
  readonly driver?: RemoteProfileSkillDriver | undefined;
  readonly instanceId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly profileId: EnvironmentProfileId;
  readonly repositoryIdentity?: string | undefined;
  readonly profileConfig: ProviderAdapterV2ProfileConfig;
}): Effect.fn.Return<
  MaterializedRemoteProfileSkills,
  RemoteProfileSkillsError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const loadedSkills: Array<RoamingSkill> = [];

  for (const projected of input.profileConfig.skills) {
    const sourceRoot = input.profileConfig.skillsDir ?? path.dirname(projected.skillPath);
    yield* verifyNoSymlinkEscape(sourceRoot, projected.skillPath).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteProfileSkillsError({
            reason: "symlink_escape",
            detail: cause.message,
            cause,
          }),
      ),
    );
    const content = yield* fs.readFileString(projected.skillPath).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteProfileSkillsError({
            reason: "io_error",
            detail: `Could not read projected profile skill '${projected.slug}'.`,
            cause,
          }),
      ),
    );
    loadedSkills.push({
      slug: projected.slug,
      title: projected.title,
      description: projected.description,
      content,
    });
  }

  return yield* materializeRemoteProfileSkills({
    stateDir: input.stateDir,
    driver: input.driver,
    instanceId: input.instanceId,
    projectId: input.projectId,
    profileId: input.profileId,
    repositoryIdentity: input.repositoryIdentity,
    skills: loadedSkills,
  });
});
