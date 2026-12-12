import { GitCommandError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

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

const readFirstLine = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.readFileString(filePath).pipe(
    Effect.map((content) => content.split(/\r?\n/, 1)[0]?.trim() ?? ""),
    Effect.option,
  );

const gitAdminHasNetworkPointer = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  adminDir: string,
) {
  if (yield* hasNetworkTarget(fileSystem, path, adminDir)) return true;
  const expandedAdmin = yield* expandSymlinkHops(fileSystem, path, adminDir);
  if (expandedAdmin.hitNetworkPath) return true;
  const safeAdmin = expandedAdmin.resolved;
  for (const pointerFile of ["commondir", "gitdir"] as const) {
    const pointerPath = path.join(safeAdmin, pointerFile);
    if (yield* hasNetworkTarget(fileSystem, path, pointerPath)) return true;
    const raw = yield* readFirstLine(fileSystem, pointerPath);
    if (Option.isNone(raw) || raw.value.length === 0) continue;
    if (isNetworkPath(raw.value)) return true;
    const resolvedPointer = path.resolve(safeAdmin, raw.value);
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
  const firstLine = yield* readFirstLine(fileSystem, gitFilePath);
  if (Option.isNone(firstLine) || !firstLine.value.startsWith("gitdir:")) return false;
  const rawTarget = firstLine.value.slice("gitdir:".length).trim();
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
  | { readonly kind: "gitfile"; readonly target: string }
  | { readonly kind: "dir"; readonly target: string }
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
        return { kind: "gitfile", target: expanded.resolved };
      }
      if (targetInfo.value.type === "Directory") {
        if (yield* gitAdminHasNetworkPointer(fileSystem, path, expanded.resolved)) {
          return { kind: "unsafe_network" };
        }
        return { kind: "dir", target: expanded.resolved };
      }
      return { kind: "other" };
    }
    if (entryInfo.value.type === "File") {
      if (yield* gitFileHasNetworkMetadata(fileSystem, path, dir, gitEntry)) {
        return { kind: "unsafe_network" };
      }
      return { kind: "gitfile", target: gitEntry };
    }
    if (entryInfo.value.type === "Directory") {
      if (yield* gitAdminHasNetworkPointer(fileSystem, path, gitEntry)) {
        return { kind: "unsafe_network" };
      }
      return { kind: "dir", target: gitEntry };
    }
    return { kind: "other" };
  },
);

/** Walks up from `dir` to screen the nearest `.git` entry before Git repository discovery. */
export const findNearestLocalGitMetadata = Effect.fn("WorktreeRemoval.findNearestLocalGitMetadata")(
  function* (
    dir: string,
  ): Effect.fn.Return<LocalGitMetadata, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (yield* hasNetworkTarget(fileSystem, path, dir)) return { kind: "unsafe_network" };
    let current = path.resolve(dir);
    while (true) {
      const meta = yield* inspectLocalGitMetadata(current);
      if (meta.kind !== "none") return meta;
      const parent = path.dirname(current);
      if (parent === current) return { kind: "none" };
      current = parent;
    }
  },
);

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
    const gitdirTarget = (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim();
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
  const worktreeMeta = yield* inspectLocalGitMetadata(worktreePath);
  if (worktreeMeta.kind === "unsafe_network") {
    return yield* refuse("Refusing to remove a worktree with network git metadata.");
  }
  const repoMeta = yield* findNearestLocalGitMetadata(input.cwd);
  if (repoMeta.kind === "unsafe_network") {
    return yield* refuse("Refusing to remove a worktree with network git metadata.");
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
    (yield* HostProcess.isWindows) && (worktreeMeta.kind === "gitfile" || Option.isSome(annexed));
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
  const pointsBack = yield* fileSystem.readFileString(path.join(adminDir, "gitdir")).pipe(
    Effect.flatMap((gitdir) => {
      const target = gitdir.trim();
      if (isNetworkPath(target)) return Effect.succeed(false);
      const resolved = path.resolve(adminDir, target);
      if (isNetworkPath(resolved)) return Effect.succeed(false);
      return samePath(resolved, gitFile);
    }),
    Effect.orElseSucceed(() => false),
  );
  if (!pointsBack || !(yield* samePath(path.dirname(adminDir), path.join(commonDir, "worktrees"))))
    return yield* notAWorktree;
  // Git counts the file's existence as a lock. T3 passes at most one
  // `--force`, which never removes a locked worktree. Anything but a
  // confirmed absence refuses.
  const lockFile = path.join(adminDir, "locked");
  const locked = yield* fileSystem.stat(lockFile).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(false)
        : Effect.fail(refuse(`cannot inspect the lock of '${worktreePath}'`, error)),
    ),
  );
  if (locked) {
    const reason = (yield* fileSystem.readFileString(lockFile).pipe(Effect.option)).pipe(
      Option.map((text) => text.trim()),
      Option.getOrElse(() => ""),
    );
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
  const gitFileContents = yield* fileSystem
    .readFileString(gitFile)
    .pipe(Effect.mapError(() => notAWorktree));
  yield* fileSystem.remove(worktreePath, { recursive: true }).pipe(
    Effect.tapError(() => fileSystem.writeFileString(gitFile, gitFileContents).pipe(Effect.ignore)),
    Effect.mapError((cause) => refuse(`failed to delete '${worktreePath}'`, cause)),
  );
  // The folder is gone, so Git only drops the worktree's metadata.
  return yield* input.run(["worktree", "remove", "--force", "--force", "--", worktreePath]);
}, Effect.scoped);
