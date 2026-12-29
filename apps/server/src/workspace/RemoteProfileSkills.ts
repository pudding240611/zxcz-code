// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 computes deterministic skill bundle and shadow-home digests.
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

const SAFE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const WRITABLE_DIR_MODE = 0o700;
const WRITABLE_FILE_MODE = 0o600;
const READONLY_FILE_MODE = 0o400;
const ROAMING_MANIFEST_FILENAME = ".roaming-manifest.json";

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

const shadowSkillsLocks = new Map<string, Semaphore.Semaphore>();

const getShadowSkillsLock = (skillsDir: string): Semaphore.Semaphore => {
  let lock = shadowSkillsLocks.get(skillsDir);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    shadowSkillsLocks.set(skillsDir, lock);
  }
  return lock;
};

/** Resolves the Hub-side isolated shadow home and skills directory for a remote workspace driver. */
export const resolveRemoteShadowSkillsPaths = (
  path: Path.Path,
  input: {
    readonly stateDir: string;
    readonly driver: RemoteProfileSkillDriver;
    readonly instanceId: string;
    readonly projectId: string;
    readonly shadowHomeDir?: string | undefined;
  },
): {
  readonly shadowHomeDir: string;
  readonly skillsDir: string;
  readonly rootGuardDir: string;
} => {
  const hash = NodeCrypto.createHash("sha256").update(input.instanceId).digest("hex").slice(0, 16);
  const safeProject = SAFE_PROJECT_ID.test(input.projectId) ? input.projectId : "default";
  const driverFolder = input.driver === "claudeAgent" ? "claude" : input.driver;
  const shadowHomeDir =
    input.shadowHomeDir !== undefined
      ? path.resolve(input.shadowHomeDir)
      : path.resolve(input.stateDir, "remote-homes", driverFolder, hash, safeProject);
  const skillsDir =
    input.driver === "antigravity"
      ? path.join(shadowHomeDir, "config", "skills")
      : path.join(shadowHomeDir, "skills");
  const rootGuardDir =
    input.shadowHomeDir !== undefined ? shadowHomeDir : path.resolve(input.stateDir);
  return { shadowHomeDir, skillsDir, rootGuardDir };
};

const isNotFoundError = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  (cause as { readonly _tag?: unknown })._tag === "PlatformError" &&
  "reason" in cause &&
  typeof (cause as { readonly reason?: { readonly _tag?: unknown } }).reason === "object" &&
  (cause as { readonly reason?: { readonly _tag?: unknown } }).reason?._tag === "NotFound";

/**
 * Safely clears every entry inside `targetDir` without ever following a symbolic link.
 * Restores owner write permissions on existing read-only directories/files before removal.
 */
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
  yield* fs.chmod(targetDir, WRITABLE_DIR_MODE).pipe(
    Effect.mapError(
      (cause) =>
        new RemoteProfileSkillsError({
          reason: "io_error",
          detail: "Could not unlock remote shadow skills directory for cleanup.",
          cause,
        }),
    ),
  );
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
      yield* fs.remove(childPath, { force: true }).pipe(
        Effect.mapError(
          (cause) =>
            new RemoteProfileSkillsError({
              reason: "io_error",
              detail: "Could not remove unexpected symbolic link in remote shadow skills.",
              cause,
            }),
        ),
      );
      continue;
    }
    if (childStat.type === "Directory") {
      yield* clearDirectoryWithoutFollowingSymlinks(childPath, depth + 1);
      yield* fs.remove(childPath, { recursive: true, force: true }).pipe(
        Effect.mapError(
          (cause) =>
            new RemoteProfileSkillsError({
              reason: "io_error",
              detail: "Could not remove stale remote shadow skill directory.",
              cause,
            }),
        ),
      );
      continue;
    }
    yield* fs.chmod(childPath, WRITABLE_FILE_MODE).pipe(Effect.ignore);
    yield* fs.remove(childPath, { force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new RemoteProfileSkillsError({
            reason: "io_error",
            detail: "Could not remove stale remote shadow skill file.",
            cause,
          }),
      ),
    );
  }
});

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
      yield* fs.makeDirectory(current, { mode: WRITABLE_DIR_MODE }).pipe(
        Effect.mapError(
          (cause) =>
            new RemoteProfileSkillsError({
              reason: "io_error",
              detail: "Could not create Hub remote shadow home directory.",
              cause,
            }),
        ),
      );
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
  readonly driver: RemoteProfileSkillDriver;
  readonly instanceId: string;
  readonly projectId: string;
  readonly profileId: EnvironmentProfileId;
  readonly repositoryIdentity?: string | undefined;
  /** Optional explicit Hub shadow home override (e.g. agy `cleanGeminiHome`). */
  readonly shadowHomeDir?: string | undefined;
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
  readonly shadowHomeDir: string;
  readonly skillsDir: string;
  readonly digest: string;
  readonly fileDigests: Readonly<Record<string, string>>;
  readonly skills: ReadonlyArray<MaterializedRemoteProfileSkill>;
  readonly warnings: ReadonlyArray<RoamingHygieneWarning>;
}

/**
 * Verifies approved profile skills via offline `RoamingHygiene`, computes a deterministic SHA-256
 * bundle digest, clears stale copies, and materializes read-only skill files exclusively into the
 * Hub-side Shadow Home (never into `.zxcz-remote` placeholders or remote runners).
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
  const { shadowHomeDir, skillsDir, rootGuardDir } = resolveRemoteShadowSkillsPaths(path, input);

  if (
    isRemotePlaceholderPath(shadowHomeDir) ||
    isRemotePlaceholderPath(skillsDir) ||
    isRemotePlaceholderPath(input.stateDir)
  ) {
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

  const lock = getShadowSkillsLock(skillsDir);
  return yield* lock.withPermits(1)(
    Effect.gen(function* () {
      const shadowParent = path.dirname(skillsDir);
      yield* ensureSafeDirectoryChain(rootGuardDir, shadowParent);

      // Fast-path: if the existing skillsDir already holds this exact verified digest on disk,
      // avoid churning files that a concurrent session may be reading.
      const existingManifestPath = path.join(skillsDir, ROAMING_MANIFEST_FILENAME);
      const existingMatches = yield* Effect.gen(function* () {
        const verifiedExisting = yield* verifyNoSymlinkEscape(rootGuardDir, skillsDir).pipe(
          Effect.option,
        );
        if (verifiedExisting._tag === "None" || isRemotePlaceholderPath(verifiedExisting.value)) {
          return false;
        }
        const rawManifest = yield* fs.readFileString(existingManifestPath).pipe(Effect.option);
        if (rawManifest._tag === "None") return false;
        const parsed = decodeManifestJson(rawManifest.value);
        if (parsed._tag === "None" || parsed.value.digest !== digest) return false;
        for (const entry of renderedEntries) {
          const existingSkillPath = path.join(skillsDir, entry.skill.slug, "SKILL.md");
          const verifiedSkill = yield* verifyNoSymlinkEscape(skillsDir, existingSkillPath).pipe(
            Effect.option,
          );
          if (verifiedSkill._tag === "None") return false;
          const diskContent = yield* fs.readFileString(existingSkillPath).pipe(Effect.option);
          if (diskContent._tag === "None" || sha256Utf8(diskContent.value) !== entry.sha256) {
            return false;
          }
        }
        return true;
      });

      if (existingMatches) {
        return {
          profileId: input.profileId,
          repositoryIdentity: normalizedRepo,
          shadowHomeDir,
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

      // Stage the full snapshot into a sibling directory, verify SHA-256 digests, and atomically
      // swap it into `skillsDir` so concurrent readers never observe half-written skill trees.
      const nonce = NodeCrypto.randomBytes(6).toString("hex");
      const stagingDir = path.join(shadowParent, `.skills-stage-${nonce}`);
      const backupDir = path.join(shadowParent, `.skills-old-${nonce}`);
      let swapped = false;

      yield* Effect.gen(function* () {
        yield* verifyNoSymlinkEscape(rootGuardDir, stagingDir).pipe(
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "symlink_escape",
                detail: cause.message,
                cause,
              }),
          ),
        );
        yield* fs.makeDirectory(stagingDir, { mode: WRITABLE_DIR_MODE }).pipe(
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "io_error",
                detail: "Could not create remote shadow skills staging directory.",
                cause,
              }),
          ),
        );

        for (const entry of renderedEntries) {
          const skillDir = path.join(stagingDir, entry.skill.slug);
          const skillPath = path.join(skillDir, "SKILL.md");
          yield* fs.makeDirectory(skillDir, { mode: WRITABLE_DIR_MODE }).pipe(
            Effect.mapError(
              (cause) =>
                new RemoteProfileSkillsError({
                  reason: "io_error",
                  detail: `Could not create remote shadow directory for skill '${entry.skill.slug}'.`,
                  cause,
                }),
            ),
          );
          yield* verifyNoSymlinkEscape(stagingDir, skillPath).pipe(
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
                  detail: `Could not verify materialized skill '${entry.skill.slug}'.`,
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
                detail: "Could not encode remote shadow skills manifest.",
                cause,
              }),
          ),
        );
        yield* writeReadOnlyFileAtomically(
          stagingDir,
          path.join(stagingDir, ROAMING_MANIFEST_FILENAME),
          `${encodedManifest}\n`,
        );

        // Verify target skillsDir is not a symlink before swapping.
        const targetStat = yield* fs.lstat(skillsDir).pipe(
          Effect.catchIf(isNotFoundError, () => Effect.undefined),
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "io_error",
                detail: "Could not inspect remote shadow skills directory before swap.",
                cause,
              }),
          ),
        );
        if (targetStat !== undefined) {
          if (targetStat.type === "SymbolicLink") {
            return yield* new RemoteProfileSkillsError({
              reason: "symlink_escape",
              detail: "Refusing to replace a symbolic link at remote shadow skills path.",
            });
          }
          if (targetStat.type !== "Directory") {
            return yield* new RemoteProfileSkillsError({
              reason: "io_error",
              detail: "Remote shadow skills path is not a directory.",
            });
          }
          yield* fs.rename(skillsDir, backupDir).pipe(
            Effect.mapError(
              (cause) =>
                new RemoteProfileSkillsError({
                  reason: "io_error",
                  detail: "Could not rotate previous remote shadow skills snapshot.",
                  cause,
                }),
            ),
          );
        }

        yield* fs.rename(stagingDir, skillsDir).pipe(
          Effect.tapError(() =>
            targetStat !== undefined
              ? fs.rename(backupDir, skillsDir).pipe(Effect.ignore)
              : Effect.void,
          ),
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "io_error",
                detail: "Could not publish staged remote shadow skills snapshot.",
                cause,
              }),
          ),
        );
        swapped = true;
        if (targetStat !== undefined) {
          yield* clearDirectoryWithoutFollowingSymlinks(backupDir).pipe(Effect.ignore);
          yield* fs.remove(backupDir, { recursive: true, force: true }).pipe(Effect.ignore);
        }
      }).pipe(
        Effect.onExit(() =>
          swapped
            ? Effect.void
            : clearDirectoryWithoutFollowingSymlinks(stagingDir).pipe(
                Effect.andThen(fs.remove(stagingDir, { recursive: true, force: true })),
                Effect.ignore,
              ),
        ),
      );

      return {
        profileId: input.profileId,
        repositoryIdentity: normalizedRepo,
        shadowHomeDir,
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

/** Clears any stale Hub-side shadow skills directory if it already exists, defending against symlinks. */
export const clearRemoteProfileSkills = Effect.fn("RemoteProfileSkills.clearRemoteProfileSkills")(
  function* (input: {
    readonly stateDir: string;
    readonly driver: RemoteProfileSkillDriver;
    readonly instanceId: string;
    readonly projectId: string;
    readonly shadowHomeDir?: string | undefined;
  }): Effect.fn.Return<void, RemoteProfileSkillsError, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { shadowHomeDir, skillsDir, rootGuardDir } = resolveRemoteShadowSkillsPaths(path, input);
    if (
      isRemotePlaceholderPath(shadowHomeDir) ||
      isRemotePlaceholderPath(skillsDir) ||
      isRemotePlaceholderPath(input.stateDir)
    ) {
      return yield* new RemoteProfileSkillsError({
        reason: "placeholder_forbidden",
        detail: "Refusing to modify a .zxcz-remote placeholder path.",
      });
    }
    const rootExists = yield* fs.exists(rootGuardDir).pipe(Effect.orElseSucceed(() => false));
    if (!rootExists) return;
    const lock = getShadowSkillsLock(skillsDir);
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        // Validate the entire parent chain from rootGuardDir BEFORE inspecting or touching skillsDir.
        const verifiedPath = yield* verifyNoSymlinkEscape(rootGuardDir, skillsDir).pipe(
          Effect.mapError(
            (cause) =>
              new RemoteProfileSkillsError({
                reason: "symlink_escape",
                detail: cause.message,
                cause,
              }),
          ),
        );
        if (isRemotePlaceholderPath(verifiedPath)) {
          return yield* new RemoteProfileSkillsError({
            reason: "placeholder_forbidden",
            detail: "Remote shadow skills directory resolved inside a .zxcz-remote placeholder.",
          });
        }
        const stat = yield* fs.lstat(skillsDir).pipe(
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
        yield* clearDirectoryWithoutFollowingSymlinks(skillsDir);
      }),
    );
  },
);

/**
 * Materializes skills referenced by an already-projected `ProviderAdapterV2ProfileConfig` into
 * the Hub-side Shadow Home, re-verifying source symlink containment and offline hygiene.
 */
export const materializeProjectedProfileSkills = Effect.fn(
  "RemoteProfileSkills.materializeProjectedProfileSkills",
)(function* (input: {
  readonly stateDir: string;
  readonly driver: RemoteProfileSkillDriver;
  readonly instanceId: string;
  readonly projectId: string;
  readonly profileId: EnvironmentProfileId;
  readonly repositoryIdentity?: string | undefined;
  readonly shadowHomeDir?: string | undefined;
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
    shadowHomeDir: input.shadowHomeDir,
    skills: loadedSkills,
  });
});
