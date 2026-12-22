import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const MAX_SYMLINK_DEPTH = 40;
const SQLITE_SIDEKICK_SUFFIXES = ["", "-wal", "-shm"] as const;
const LIVE_DATABASE_BASENAMES = ["statev2.sqlite", "state.sqlite"] as const;

const comparablePath = (value: string, platform: NodeJS.Platform): string =>
  platform === "linux" ? value : value.toLowerCase();

const isWithinPath = (
  root: string,
  candidate: string,
  path: Path.Path,
  platform: NodeJS.Platform,
  strict = false,
): boolean => {
  const relative = path.relative(
    comparablePath(root, platform),
    comparablePath(candidate, platform),
  );
  return (
    (!strict || relative !== "") &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

export const resolveProtectedHomes = Effect.fn("resolveProtectedLiveHomes")(function* (
  override: string | undefined,
) {
  const path = yield* Path.Path;
  if (override !== undefined) {
    return [path.resolve(override)] as const;
  }
  const home = yield* HostProcess.HomeDirectory;
  return [path.resolve(path.join(home, ".zxcz")), path.resolve(path.join(home, ".t3"))] as const;
});

/**
 * Resolves symlinks along `target` up to the nearest existing ancestor, including dangling leaf
 * symlinks, so guards can catch aliases even when the destination database does not exist yet.
 */
export const resolveCanonicalLocation = Effect.fn("liveHomeGuard.resolveCanonicalLocation")(
  function* (
    target: string,
    depth = 0,
  ): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const absolute = path.resolve(target);
    if (depth > MAX_SYMLINK_DEPTH) {
      return absolute;
    }
    const real = yield* fs.realPath(absolute).pipe(Effect.option);
    if (Option.isSome(real)) {
      return real.value;
    }
    const parent = path.dirname(absolute);
    if (parent === absolute) {
      return absolute;
    }
    const resolvedParent = yield* resolveCanonicalLocation(parent, depth + 1);
    const rebased = path.join(resolvedParent, path.basename(absolute));
    const linkTarget = yield* fs.readLink(rebased).pipe(Effect.option);
    if (Option.isSome(linkTarget)) {
      const next = path.isAbsolute(linkTarget.value)
        ? linkTarget.value
        : path.resolve(resolvedParent, linkTarget.value);
      return yield* resolveCanonicalLocation(next, depth + 1);
    }
    return rebased;
  },
);

export const fileIdentity = Effect.fn("liveHomeGuard.fileIdentity")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(file).pipe(
    Effect.map((info) => Option.map(info.ino, (ino) => `${info.dev}:${ino}`)),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
});

const isAllowedAntigravityTmpTarget = Effect.fn("isAllowedAntigravityTmpTarget")(function* (
  liveUserdata: string,
  candidate: string,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const rawTmpDir = env.TMPDIR?.trim();
  if (!rawTmpDir) return false;
  const resolvedTmpDir = yield* resolveCanonicalLocation(rawTmpDir);
  const antigravityTmpRoot = path.join(liveUserdata, "antigravity-tmp");
  return (
    isWithinPath(antigravityTmpRoot, resolvedTmpDir, path, platform, true) &&
    isWithinPath(resolvedTmpDir, candidate, path, platform, true)
  );
});

export interface LiveHomeTargetCheckInput {
  readonly protectedHomes: ReadonlyArray<string>;
  readonly baseDir?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly files: ReadonlyArray<string>;
}

/**
 * Returns true if any target directory or SQLite file (including `-wal`/`-shm` sidecars) resolves
 * to a protected home, inside its live `userdata` directory, or shares a hardlink `dev:ino`
 * identity with a live database file.
 */
export const targetsProtectedLiveHome = Effect.fn("targetsProtectedLiveHome")(function* (
  input: LiveHomeTargetCheckInput,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const targetFiles = input.files.flatMap((file) =>
    SQLITE_SIDEKICK_SUFFIXES.map((suffix) => `${file}${suffix}`),
  );
  const candidatePaths = yield* Effect.forEach(
    [
      ...(input.baseDir !== undefined ? [input.baseDir] : []),
      ...(input.stateDir !== undefined ? [input.stateDir] : []),
      ...targetFiles,
    ],
    (candidate) => resolveCanonicalLocation(candidate),
  );
  const targetIdentities = new Set<string>();
  for (const file of targetFiles) {
    const id = yield* fileIdentity(file);
    if (Option.isSome(id)) {
      targetIdentities.add(id.value);
    }
  }

  for (const protectedHome of input.protectedHomes) {
    const resolvedHome = yield* resolveCanonicalLocation(protectedHome);
    const liveHomes = [protectedHome, resolvedHome].map((home) => comparablePath(home, platform));
    const liveUserdataRaw = path.join(protectedHome, "userdata");
    const liveUserdataResolved = yield* resolveCanonicalLocation(liveUserdataRaw);
    const liveUserdataDirs = [
      ...new Set([liveUserdataRaw, liveUserdataResolved, path.join(resolvedHome, "userdata")]),
    ];

    for (const candidate of candidatePaths) {
      const comparableCandidate = comparablePath(candidate, platform);
      if (liveHomes.includes(comparableCandidate)) {
        return true;
      }
      for (const liveUserdata of liveUserdataDirs) {
        if (
          isWithinPath(liveUserdata, candidate, path, platform) &&
          !(yield* isAllowedAntigravityTmpTarget(liveUserdata, candidate))
        ) {
          return true;
        }
      }
    }

    if (targetIdentities.size > 0) {
      for (const liveUserdata of liveUserdataDirs) {
        for (const dbName of LIVE_DATABASE_BASENAMES) {
          for (const suffix of SQLITE_SIDEKICK_SUFFIXES) {
            const liveId = yield* fileIdentity(path.join(liveUserdata, `${dbName}${suffix}`));
            if (Option.isSome(liveId) && targetIdentities.has(liveId.value)) {
              return true;
            }
          }
        }
      }
    }
  }

  return false;
});
