import { GitCommandError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import { expandSymlinkHops, resolveSafeLocalPath } from "../workspace/workspaceLease.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

const INDEX_LIST_MAX_BYTES = 64 * 1024 * 1024;

const hasNetworkTarget = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  if (isNetworkPath(target)) return true;
  const expanded = yield* expandSymlinkHops(fileSystem, path, target);
  return expanded.hitNetworkPath || isNetworkPath(expanded.resolved);
});

/** Reads the first line only from a verified regular file so FIFOs/sockets never block. */
const readRegularFileFirstLine = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  filePath: string,
) {
  const expanded = yield* expandSymlinkHops(fileSystem, path, filePath);
  if (expanded.hitNetworkPath || isNetworkPath(expanded.resolved)) {
    return { status: "network" as const };
  }
  if (expanded.hitLoopOrLimit) {
    return { status: "non_regular" as const };
  }
  const info = yield* fileSystem.lstat(expanded.resolved).pipe(Effect.option);
  if (Option.isNone(info)) {
    return { status: "missing" as const };
  }
  if (info.value.type !== "File") {
    return { status: "non_regular" as const };
  }
  const content = yield* fileSystem.readFileString(expanded.resolved).pipe(Effect.option);
  if (Option.isNone(content)) {
    return { status: "non_regular" as const };
  }
  return {
    status: "ok" as const,
    // Strip only line endings; trailing spaces or NBSP can belong to real filesystem paths.
    line: content.value.split(/\r?\n/, 1)[0] ?? "",
  };
});

const gitAdminHasNetworkPointer = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  adminDir: string,
) {
  if (yield* hasNetworkTarget(fileSystem, path, adminDir)) return true;
  const expandedAdmin = yield* expandSymlinkHops(fileSystem, path, adminDir);
  if (expandedAdmin.hitNetworkPath || expandedAdmin.hitLoopOrLimit) {
    return true;
  }
  const safeAdmin = expandedAdmin.resolved;
  for (const pointerFile of ["commondir", "gitdir"] as const) {
    const pointerPath = path.join(safeAdmin, pointerFile);
    const read = yield* readRegularFileFirstLine(fileSystem, path, pointerPath);
    if (read.status === "network" || read.status === "non_regular") return true;
    if (read.status !== "ok" || read.line.length === 0) continue;
    if (isNetworkPath(read.line)) return true;
    const resolvedPointer = path.resolve(safeAdmin, read.line);
    if (yield* hasNetworkTarget(fileSystem, path, resolvedPointer)) return true;
  }
  return false;
});

const gitFileHasNetworkMetadata = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  worktreeDir: string,
  gitFilePath: string,
) {
  const read = yield* readRegularFileFirstLine(fileSystem, path, gitFilePath);
  if (read.status === "network" || read.status === "non_regular") return true;
  if (read.status !== "ok" || !read.line.startsWith("gitdir:")) return false;
  const rawTarget = read.line.slice("gitdir:".length).replace(/^[ \t]+/, "");
  if (rawTarget.length === 0) return false;
  if (isNetworkPath(rawTarget)) return true;
  // Relative gitdir entries resolve from the worktree root; check both roots when `.git` is a link.
  const bases =
    path.dirname(gitFilePath) === worktreeDir
      ? [worktreeDir]
      : [worktreeDir, path.dirname(gitFilePath)];
  for (const base of bases) {
    const resolvedGitDir = path.resolve(base, rawTarget);
    if (yield* gitAdminHasNetworkPointer(fileSystem, path, resolvedGitDir)) return true;
  }
  return false;
});

export type LocalGitMetadata =
  | { readonly kind: "none" }
  | { readonly kind: "unsafe_network" }
  | { readonly kind: "gitfile"; readonly dir: string; readonly target: string }
  | { readonly kind: "dir"; readonly dir: string; readonly target: string }
  | { readonly kind: "other" };

/**
 * Inspects `<dir>/.git` without following network symlinks or letting Git open
 * a UNC `gitdir`/`commondir` reference on Windows.
 */
export const inspectLocalGitMetadata = Effect.fn("WorktreeRemoval.inspectLocalGitMetadata")(
  function* (
    dir: string,
  ): Effect.fn.Return<LocalGitMetadata, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (yield* hasNetworkTarget(fileSystem, path, dir)) return { kind: "unsafe_network" };
    const gitEntry = path.join(dir, ".git");
    const entryInfo = yield* fileSystem.lstat(gitEntry).pipe(Effect.option);
    if (Option.isNone(entryInfo)) return { kind: "none" };
    if (entryInfo.value.type === "SymbolicLink") {
      const expanded = yield* expandSymlinkHops(fileSystem, path, gitEntry);
      if (expanded.hitNetworkPath || isNetworkPath(expanded.resolved)) {
        return { kind: "unsafe_network" };
      }
      if (expanded.hitLoopOrLimit) return { kind: "other" };
      const targetInfo = yield* fileSystem.lstat(expanded.resolved).pipe(Effect.option);
      if (Option.isNone(targetInfo)) return { kind: "other" };
      if (targetInfo.value.type === "File") {
        if (yield* gitFileHasNetworkMetadata(fileSystem, path, dir, expanded.resolved)) {
          return { kind: "unsafe_network" };
        }
        return { kind: "gitfile", dir, target: expanded.resolved };
      }
      if (targetInfo.value.type === "Directory") {
        if (yield* gitAdminHasNetworkPointer(fileSystem, path, expanded.resolved)) {
          return { kind: "unsafe_network" };
        }
        return { kind: "dir", dir, target: expanded.resolved };
      }
      return { kind: "unsafe_network" };
    }
    if (entryInfo.value.type === "File") {
      if (yield* gitFileHasNetworkMetadata(fileSystem, path, dir, gitEntry)) {
        return { kind: "unsafe_network" };
      }
      return { kind: "gitfile", dir, target: gitEntry };
    }
    if (entryInfo.value.type === "Directory") {
      if (yield* gitAdminHasNetworkPointer(fileSystem, path, gitEntry)) {
        return { kind: "unsafe_network" };
      }
      return { kind: "dir", dir, target: gitEntry };
    }
    return { kind: "unsafe_network" };
  },
);

/**
 * Walks up both the symlink-resolved physical parents and lexical parents of `dir`
 * all the way to root so an invalid `.git` directory cannot mask an unsafe parent repo.
 */
export const findNearestLocalGitMetadata = Effect.fn("WorktreeRemoval.findNearestLocalGitMetadata")(
  function* (
    dir: string,
  ): Effect.fn.Return<LocalGitMetadata, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (isNetworkPath(dir)) return { kind: "unsafe_network" };
    const expanded = yield* expandSymlinkHops(fileSystem, path, dir);
    if (expanded.hitNetworkPath || isNetworkPath(expanded.resolved)) {
      return { kind: "unsafe_network" };
    }
    const startDirs = [expanded.resolved, path.resolve(dir)];
    const visited = new Set<string>();
    let firstFound: LocalGitMetadata = { kind: "none" };
    for (const startDir of startDirs) {
      let current = startDir;
      while (true) {
        if (!visited.has(current)) {
          visited.add(current);
          const meta = yield* inspectLocalGitMetadata(current);
          if (meta.kind === "unsafe_network") return meta;
          if (meta.kind !== "none" && firstFound.kind === "none") {
            firstFound = meta;
          }
        }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
    return firstFound;
  },
);

const inspectGitEntryWorktreesSafety = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  meta: Extract<LocalGitMetadata, { readonly kind: "dir" | "gitfile" }>,
) {
  let gitDir: string;
  if (meta.kind === "dir") {
    gitDir = meta.target;
  } else {
    const read = yield* readRegularFileFirstLine(fileSystem, path, meta.target);
    if (read.status === "network" || read.status === "non_regular") {
      return { safeForGitList: false as const, safeCandidates: [] as const };
    }
    if (read.status !== "ok" || !read.line.startsWith("gitdir:")) {
      return { safeForGitList: true as const };
    }
    const rawTarget = read.line.slice("gitdir:".length).replace(/^[ \t]+/, "");
    if (rawTarget.length === 0 || isNetworkPath(rawTarget)) {
      return { safeForGitList: false as const, safeCandidates: [] as const };
    }
    // Git resolves relative `gitdir:` entries from the checkout root, even when `.git` is a symlink.
    const resolved = yield* resolveSafeLocalPath(
      fileSystem,
      path,
      path.resolve(meta.dir, rawTarget),
    );
    if (Option.isNone(resolved)) {
      return { safeForGitList: false as const, safeCandidates: [] as const };
    }
    gitDir = resolved.value;
  }
  let commonDir = gitDir;
  const commonRead = yield* readRegularFileFirstLine(
    fileSystem,
    path,
    path.join(gitDir, "commondir"),
  );
  if (commonRead.status === "network" || commonRead.status === "non_regular") {
    return { safeForGitList: false as const, safeCandidates: [] as const };
  }
  if (commonRead.status === "ok" && commonRead.line.length > 0) {
    if (isNetworkPath(commonRead.line)) {
      return { safeForGitList: false as const, safeCandidates: [] as const };
    }
    const resolvedCommon = yield* resolveSafeLocalPath(
      fileSystem,
      path,
      path.resolve(gitDir, commonRead.line),
    );
    if (Option.isNone(resolvedCommon)) {
      return { safeForGitList: false as const, safeCandidates: [] as const };
    }
    commonDir = resolvedCommon.value;
  }
  const rawWorktreesDir = path.join(commonDir, "worktrees");
  const rawWorktreesStat = yield* fileSystem.lstat(rawWorktreesDir).pipe(Effect.option);
  if (Option.isNone(rawWorktreesStat)) {
    return { safeForGitList: true as const };
  }
  let worktreesDir = rawWorktreesDir;
  if (rawWorktreesStat.value.type === "SymbolicLink") {
    const resolvedWorktrees = yield* resolveSafeLocalPath(fileSystem, path, rawWorktreesDir);
    if (Option.isNone(resolvedWorktrees)) {
      return { safeForGitList: false as const, safeCandidates: [] as const };
    }
    const resolvedStat = yield* fileSystem.lstat(resolvedWorktrees.value).pipe(Effect.option);
    if (Option.isNone(resolvedStat) || resolvedStat.value.type !== "Directory") {
      return { safeForGitList: false as const, safeCandidates: [] as const };
    }
    worktreesDir = resolvedWorktrees.value;
  } else if (rawWorktreesStat.value.type !== "Directory") {
    return { safeForGitList: false as const, safeCandidates: [] as const };
  }
  const entries = yield* fileSystem
    .readDirectory(worktreesDir)
    .pipe(Effect.orElseSucceed(() => []));
  let unsafeRegistration = false;
  const safeLinked: Array<{ readonly worktree: string; readonly main: boolean }> = [];
  for (const name of entries) {
    const entryDir = path.join(worktreesDir, name);
    const entryStat = yield* fileSystem.lstat(entryDir).pipe(Effect.option);
    if (Option.isNone(entryStat) || entryStat.value.type !== "Directory") {
      if (Option.isSome(entryStat) && entryStat.value.type === "SymbolicLink") {
        unsafeRegistration = true;
      }
      continue;
    }
    const gitdirPath = path.join(entryDir, "gitdir");
    const gitdirRead = yield* readRegularFileFirstLine(fileSystem, path, gitdirPath);
    if (gitdirRead.status === "network" || gitdirRead.status === "non_regular") {
      unsafeRegistration = true;
      continue;
    }
    const commondirPath = path.join(entryDir, "commondir");
    const commondirRead = yield* readRegularFileFirstLine(fileSystem, path, commondirPath);
    if (commondirRead.status === "network" || commondirRead.status === "non_regular") {
      unsafeRegistration = true;
      continue;
    }
    if (
      commondirRead.status === "ok" &&
      commondirRead.line.length > 0 &&
      (isNetworkPath(commondirRead.line) ||
        (yield* hasNetworkTarget(fileSystem, path, path.resolve(entryDir, commondirRead.line))))
    ) {
      unsafeRegistration = true;
      continue;
    }
    let unsafeAuxFile = false;
    for (const auxName of ["locked", "HEAD"] as const) {
      const auxRead = yield* readRegularFileFirstLine(
        fileSystem,
        path,
        path.join(entryDir, auxName),
      );
      if (auxRead.status === "network" || auxRead.status === "non_regular") {
        unsafeAuxFile = true;
        break;
      }
    }
    if (unsafeAuxFile) {
      unsafeRegistration = true;
      continue;
    }
    if (gitdirRead.status !== "ok" || gitdirRead.line.length === 0) {
      continue;
    }
    if (isNetworkPath(gitdirRead.line)) {
      unsafeRegistration = true;
      continue;
    }
    const resolvedGitFile = path.resolve(entryDir, gitdirRead.line);
    if (yield* hasNetworkTarget(fileSystem, path, resolvedGitFile)) {
      unsafeRegistration = true;
      continue;
    }
    if (path.basename(resolvedGitFile) === ".git") {
      safeLinked.push({ worktree: path.normalize(path.dirname(resolvedGitFile)), main: false });
    }
  }
  if (!unsafeRegistration) {
    return { safeForGitList: true as const };
  }
  const mainWorktree = path.dirname(commonDir);
  const safeCandidates =
    path.basename(commonDir) === ".git" && !isNetworkPath(mainWorktree)
      ? [{ worktree: path.normalize(mainWorktree), main: true }, ...safeLinked]
      : safeLinked;
  return { safeForGitList: false as const, safeCandidates };
});

/**
 * Inspects `<commonDir>/worktrees/<name>/gitdir` registrations across every ancestor
 * repository before spawning `git worktree list` or `git worktree remove`.
 */
export const inspectRegisteredWorktreesSafety = Effect.fn(
  "WorktreeRemoval.inspectRegisteredWorktreesSafety",
)(function* (cwd: string): Effect.fn.Return<
  | { readonly safeForGitList: true }
  | {
      readonly safeForGitList: false;
      readonly safeCandidates: ReadonlyArray<{ readonly worktree: string; readonly main: boolean }>;
    },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (isNetworkPath(cwd)) return { safeForGitList: false, safeCandidates: [] };
  const expanded = yield* expandSymlinkHops(fileSystem, path, cwd);
  if (expanded.hitNetworkPath || isNetworkPath(expanded.resolved)) {
    return { safeForGitList: false, safeCandidates: [] };
  }
  const visited = new Set<string>();
  for (const startDir of [expanded.resolved, path.resolve(cwd)]) {
    let current = startDir;
    while (true) {
      if (!visited.has(current)) {
        visited.add(current);
        const meta = yield* inspectLocalGitMetadata(current);
        if (meta.kind === "unsafe_network") {
          return { safeForGitList: false, safeCandidates: [] };
        }
        if (meta.kind === "dir" || meta.kind === "gitfile") {
          const safety = yield* inspectGitEntryWorktreesSafety(fileSystem, path, meta);
          if (!safety.safeForGitList) return safety;
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return { safeForGitList: true };
});

/**
 * git-annex replaces a linked worktree's `.git` file with a symlink to its admin
 * directory, so its symlinks into `.git/annex` resolve. Git then refuses to remove it.
 */
const annexedAdminDir = Effect.fn("WorktreeRemoval.annexedAdminDir")(
  function* (worktreePath: string) {
    if (isNetworkPath(worktreePath)) return Option.none<string>();
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const gitEntry = path.join(worktreePath, ".git");
    const entryInfo = yield* fileSystem.lstat(gitEntry);
    if (entryInfo.type !== "SymbolicLink") return Option.none<string>();
    const adminDirOption = yield* resolveSafeLocalPath(fileSystem, path, gitEntry);
    if (Option.isNone(adminDirOption)) return Option.none<string>();
    const adminDir = adminDirOption.value;
    if ((yield* fileSystem.lstat(adminDir)).type !== "Directory") return Option.none<string>();
    if (yield* gitAdminHasNetworkPointer(fileSystem, path, adminDir)) return Option.none<string>();
    const gitdirRead = yield* readRegularFileFirstLine(
      fileSystem,
      path,
      path.join(adminDir, "gitdir"),
    );
    if (gitdirRead.status !== "ok" || gitdirRead.line.length === 0) return Option.none<string>();
    const gitdirTarget = gitdirRead.line;
    if (isNetworkPath(gitdirTarget)) return Option.none<string>();
    const pointsBackTo = path.dirname(path.resolve(adminDir, gitdirTarget));
    const resolvedBack = yield* resolveSafeLocalPath(fileSystem, path, pointsBackTo);
    const resolvedWorktree = yield* resolveSafeLocalPath(fileSystem, path, worktreePath);
    if (Option.isNone(resolvedBack) || Option.isNone(resolvedWorktree))
      return Option.none<string>();
    return resolvedBack.value === resolvedWorktree.value ? Option.some(adminDir) : Option.none();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

export const isLinkedWorktree = Effect.fn("WorktreeRemoval.isLinkedWorktree")(function* (
  worktreePath: string,
) {
  const meta = yield* inspectLocalGitMetadata(worktreePath);
  if (meta.kind === "unsafe_network" || meta.kind === "none" || meta.kind === "other") {
    return false;
  }
  if (meta.kind === "gitfile") return true;
  return Option.isSome(yield* annexedAdminDir(worktreePath));
});

/**
 * Git for Windows before 2.54 follows NTFS junctions; newer Git leaves them behind.
 * On Windows, mirror Git's removal checks, then delete with Node's `rm`, which
 * unlinks junctions without following them. Git then removes the worktree metadata.
 */
export const removeLinkedWorktree = Effect.fn("WorktreeRemoval.removeLinkedWorktree")(function* <
  A,
  E,
  R,
>(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly worktreePath: string;
  readonly force: boolean;
  readonly execute: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly run: (args: ReadonlyArray<string>) => Effect.Effect<A, E, R>;
  readonly capturedRemoteServices?: RemoteBinding.CapturedRemoteServices | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const worktreePath = input.worktreePath;
  const gitFile = path.join(worktreePath, ".git");
  // Git refuses to remove a worktree with untracked files unless forced, but
  // its check honors `status.showUntrackedFiles=no` and would delete them.
  const statusConfig = ["-c", "status.showUntrackedFiles=normal"];
  // Git's own refusals, worded the way it prints them.
  const refuse = (message: string, cause?: unknown) =>
    new GitCommandError({
      operation: input.operation,
      command: "git worktree remove",
      cwd: input.cwd,
      detail: `fatal: ${message}`,
      ...(cause === undefined ? {} : { cause }),
    });
  if (isNetworkPath(input.cwd) || isNetworkPath(worktreePath)) {
    return yield* refuse("Refusing to remove a worktree on a network path.");
  }
  if (
    RemoteBinding.isRemotePlaceholderPath(input.cwd) ||
    RemoteBinding.isRemotePlaceholderPath(worktreePath)
  ) {
    return yield* refuse("Local worktree removal is disabled for remote workspaces.");
  }
  const [cwdInspected, worktreeInspected] = yield* Effect.all([
    RemoteBinding.inspectRemoteWorkspaceCwd(input.cwd, input.capturedRemoteServices),
    RemoteBinding.inspectRemoteWorkspaceCwd(worktreePath, input.capturedRemoteServices),
  ]);
  const remoteInspected =
    cwdInspected.kind !== "native"
      ? cwdInspected
      : worktreeInspected.kind !== "native"
        ? worktreeInspected
        : null;
  if (remoteInspected !== null) {
    return yield* refuse(
      remoteInspected.kind === "remote-invalid"
        ? remoteInspected.detail
        : "Local worktree removal is disabled for remote workspaces.",
    );
  }
  const worktreeMeta = yield* findNearestLocalGitMetadata(worktreePath);
  if (worktreeMeta.kind === "unsafe_network") {
    return yield* refuse("Refusing to remove a worktree with network git metadata.");
  }
  const directWorktreeMeta = yield* inspectLocalGitMetadata(worktreePath);
  if (directWorktreeMeta.kind === "unsafe_network") {
    return yield* refuse("Refusing to remove a worktree with network git metadata.");
  }
  const repoMeta = yield* findNearestLocalGitMetadata(input.cwd);
  if (repoMeta.kind === "unsafe_network") {
    return yield* refuse("Refusing to remove a worktree with network git metadata.");
  }
  // `git worktree remove` enumerates every registered worktree; screen all registrations before
  // deleting the checkout or invoking Git so an unrelated unsafe registration cannot probe UNC/FIFOs.
  const registrationsSafety = yield* inspectRegisteredWorktreesSafety(input.cwd);
  if (!registrationsSafety.safeForGitList) {
    return yield* refuse(
      "Refusing to remove a worktree while repository registrations are unsafe.",
    );
  }
  const annexed = yield* annexedAdminDir(worktreePath);
  if (Option.isSome(annexed)) {
    const adminDir = annexed.value;
    const writeGitFile = fileSystem.writeFileString(gitFile, `gitdir: ${adminDir}\n`);
    // A kept worktree's annexed files resolve only through the symlink; a gitdir
    // file is the fallback when it cannot be recreated.
    yield* Effect.addFinalizer(() =>
      fileSystem.exists(worktreePath).pipe(
        Effect.flatMap((kept) =>
          kept
            ? fileSystem.remove(gitFile, { force: true }).pipe(
                Effect.andThen(fileSystem.symlink(adminDir, gitFile)),
                Effect.catch(() => writeGitFile),
              )
            : Effect.void,
        ),
        Effect.ignore,
      ),
    );
    yield* fileSystem.remove(gitFile).pipe(
      Effect.andThen(writeGitFile),
      Effect.mapError((cause) => refuse(`failed to replace '${gitFile}'`, cause)),
    );
  }
  const linked =
    (yield* HostProcess.isWindows) &&
    (directWorktreeMeta.kind === "gitfile" || Option.isSome(annexed));
  if (!linked) {
    return yield* input.run([
      ...statusConfig,
      "worktree",
      "remove",
      ...(input.force ? ["--force"] : []),
      "--",
      worktreePath,
    ]);
  }

  const gitOutput = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
    input
      .execute({
        operation: input.operation,
        cwd,
        args,
        maxOutputBytes: INDEX_LIST_MAX_BYTES,
        ...(env === undefined ? {} : { env }),
      })
      .pipe(Effect.map((result) => result.stdout));
  const samePath = (left: string, right: string) =>
    Effect.all([fileSystem.realPath(left), fileSystem.realPath(right)]).pipe(
      Effect.map(([a, b]) => a.toLowerCase() === b.toLowerCase()),
      Effect.orElseSucceed(() => false),
    );

  // A registered worktree of this repository: its `.git` file names an admin
  // directory under the common `worktrees/`, whose `gitdir` points back.
  const notAWorktree = refuse(`'${worktreePath}' is not a working tree`);
  const adminDir = path.resolve(
    worktreePath,
    (yield* gitOutput(worktreePath, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.mapError(() => notAWorktree),
    )).replace(/\n$/, ""),
  );
  const commonDir = path.resolve(
    input.cwd,
    (yield* gitOutput(input.cwd, ["rev-parse", "--git-common-dir"])).replace(/\n$/, ""),
  );
  if (isNetworkPath(adminDir) || isNetworkPath(commonDir)) {
    return yield* refuse("Refusing to remove a worktree with network git metadata.");
  }
  const backlinkRead = yield* readRegularFileFirstLine(
    fileSystem,
    path,
    path.join(adminDir, "gitdir"),
  );
  const pointsBack =
    backlinkRead.status === "ok" &&
    backlinkRead.line.length > 0 &&
    !isNetworkPath(backlinkRead.line) &&
    !isNetworkPath(path.resolve(adminDir, backlinkRead.line)) &&
    (yield* samePath(path.resolve(adminDir, backlinkRead.line), gitFile));
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  // Git counts the file's existence as a lock. T3 passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const lockFile = path.join(adminDir, "locked");
  const locked = yield* fileSystem.lstat(lockFile).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(false)
        : Effect.fail(refuse(`cannot inspect the lock of '${worktreePath}'`, error)),
    ),
  );
  if (locked) {
    const reasonRead = yield* readRegularFileFirstLine(fileSystem, path, lockFile);
    const reason = reasonRead.status === "ok" ? reasonRead.line.trim() : "";
    return yield* refuse(
      reason === ""
        ? "cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
        : `cannot remove a locked working tree, lock reason: ${reason}\nuse 'remove -f -f' to override or unlock first`,
    );
  }
  if (!input.force) {
    // Bound like Git's own check, so `core.worktree` can't point it elsewhere.
    const boundEnv = { GIT_DIR: gitFile, GIT_WORK_TREE: worktreePath };
    const submodules = refuse("working trees containing submodules cannot be moved or removed");
    // An unreadable path counts as present, so a doubt refuses.
    const present = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
    if (yield* present(path.join(adminDir, "modules"))) return yield* submodules;
    const index = yield* gitOutput(worktreePath, ["ls-files", "--stage", "-z"], boundEnv);
    for (const entry of index.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const submodule = entry.slice(entry.indexOf("\t") + 1);
      if (yield* present(path.join(worktreePath, submodule, ".git"))) return yield* submodules;
    }
    const status = yield* gitOutput(
      worktreePath,
      [...statusConfig, "status", "--porcelain", "--ignore-submodules=none"],
      boundEnv,
    );
    if (status !== "")
      return yield* refuse(
        `'${worktreePath}' contains modified or untracked files, use --force to delete it`,
      );
  }

  // A file held open can stop the delete partway. Putting `.git` back, when
  // that works, leaves a worktree that a retry can remove.
  const expandedGitFile = yield* expandSymlinkHops(fileSystem, path, gitFile);
  if (
    expandedGitFile.hitNetworkPath ||
    expandedGitFile.hitLoopOrLimit ||
    isNetworkPath(expandedGitFile.resolved)
  ) {
    return yield* notAWorktree;
  }
  const gitFileStat = yield* fileSystem.lstat(expandedGitFile.resolved).pipe(Effect.option);
  if (Option.isNone(gitFileStat) || gitFileStat.value.type !== "File") {
    return yield* notAWorktree;
  }
  const gitFileContents = yield* fileSystem
    .readFileString(expandedGitFile.resolved)
    .pipe(Effect.mapError(() => notAWorktree));
  yield* fileSystem.remove(worktreePath, { recursive: true }).pipe(
    Effect.tapError(() => fileSystem.writeFileString(gitFile, gitFileContents).pipe(Effect.ignore)),
    Effect.mapError((cause) => refuse(`failed to delete '${worktreePath}'`, cause)),
  );
  // The folder is gone, so Git only drops the worktree's metadata.
  return yield* input.run(["worktree", "remove", "--force", "--force", "--", worktreePath]);
}, Effect.scoped);
