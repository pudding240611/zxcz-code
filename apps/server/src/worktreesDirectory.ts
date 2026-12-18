import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";

/** Null for filesystem roots or settings not absolute on this host, including synced foreign-platform paths. */
export function resolveWorktreesDirectory(
  setting: string,
  defaultDir: string,
  path: Path.Path,
  home: string,
): string | null {
  if (setting === "") return defaultDir;
  const expanded = expandHomePath(setting, home);
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  return isFilesystemRoot(resolved, path) ? null : resolved;
}

/** Callers re-check after resolving symlinks: a link can point at a root. */
export function isFilesystemRoot(directory: string, path: Path.Path): boolean {
  return path.dirname(directory) === directory;
}

export function managedWorktreesDirectories(
  settings: {
    readonly worktreesDirectory: string;
    readonly previousWorktreesDirectories: ReadonlyArray<string>;
  },
  defaultDir: string,
  path: Path.Path,
  home: string,
): ReadonlyArray<string> {
  const resolvedDefault = path.resolve(defaultDir);
  const directories = new Set([resolvedDefault]);
  const legacyHomeWorktrees = path.resolve(path.join(home, ".t3", "worktrees"));
  const zxczHomeWorktrees = path.resolve(path.join(home, ".zxcz", "worktrees"));
  if (resolvedDefault === zxczHomeWorktrees) directories.add(legacyHomeWorktrees);
  else if (resolvedDefault === legacyHomeWorktrees) directories.add(zxczHomeWorktrees);
  for (const setting of [settings.worktreesDirectory, ...settings.previousWorktreesDirectories]) {
    const directory = resolveWorktreesDirectory(setting, resolvedDefault, path, home);
    if (directory !== null) directories.add(directory);
  }
  return [...directories];
}

/** Match Git's symlink-following location: nearest real ancestor plus missing path components. */
export function resolveRealPathOrAncestor(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> {
  return fileSystem.realPath(target).pipe(
    Effect.catch(() => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : Effect.map(resolveRealPathOrAncestor(fileSystem, path, parent), (real) =>
            path.join(real, path.basename(target)),
          );
    }),
  );
}

/** Existing managed worktree roots resolved through symlinks (e.g. `.t3` -> `.zxcz`) and deduplicated. */
export const resolveManagedWorktreesDirectories = Effect.fn(
  "worktreesDirectory.resolveManagedWorktreesDirectories",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly directories: ReadonlyArray<string>;
  readonly foldCase?: boolean;
}) {
  const { fileSystem, path, directories, foldCase = false } = input;
  const seen = new Set<string>();
  const roots: Array<string> = [];
  for (const directory of directories) {
    const root = yield* fileSystem.exists(directory).pipe(
      Effect.flatMap((exists) => (exists ? fileSystem.realPath(directory) : Effect.succeed(null))),
      Effect.orElseSucceed(() => null),
    );
    if (root === null || isFilesystemRoot(root, path)) continue;
    const key = foldCase ? root.toLowerCase() : root;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return roots;
});

// Client paths/branches are untrusted; recreate only real paths matching managed-folder/repo/branch.
export const makeIsManagedWorktreePath = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const isWindows = (yield* HostProcess.Platform) === "win32";
  const normalize = (value: string) => (isWindows ? value.toLowerCase() : value);

  return Effect.fn("worktreesDirectory.isManagedWorktreePath")(function* (worktreePath: string) {
    // git resolves a relative path against the project, not the server cwd.
    if (!path.isAbsolute(worktreePath)) return false;
    // Require normalized paths; Git and realPath disagree on .. after symlink traversal.
    if (path.resolve(worktreePath) !== worktreePath) return false;
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => ({
        worktreesDirectory: "",
        previousWorktreesDirectories: [],
      })),
    );
    const resolvedRoots = yield* Effect.forEach(
      managedWorktreesDirectories(
        settings,
        serverConfig.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      ),
      (directory) => resolveRealPathOrAncestor(fileSystem, path, directory),
    );
    const roots = [...new Map(resolvedRoots.map((root) => [normalize(root), root])).values()];
    const candidate = yield* resolveRealPathOrAncestor(fileSystem, path, worktreePath);
    const candidateKey = normalize(candidate);
    return roots.some((root) => {
      if (isFilesystemRoot(root, path)) return false;
      const relative = path.relative(normalize(root), candidateKey);
      const segments = relative.split(path.sep);
      return (
        !path.isAbsolute(relative) &&
        segments.length === 2 &&
        segments.every((segment) => segment !== "" && segment !== "..")
      );
    });
  });
});
