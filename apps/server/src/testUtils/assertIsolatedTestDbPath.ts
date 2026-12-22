// @effect-diagnostics nodeBuiltinImport:off -- The guard must resolve filesystem links before fixture services start.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const pathFrom = (directory: string, path: string) =>
  NodePath.isAbsolute(path) ? path : `${directory}${NodePath.sep}${path}`;

async function realLocation(path: string, depth = 0): Promise<string> {
  if (depth > 40) throw new Error("Too many links in test database path.");
  try {
    return await NodeFSP.realpath(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const entry = await NodeFSP.lstat(path).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  const parent = NodePath.dirname(path);
  if (parent === path) throw new Error("Could not resolve the test database path.");
  const resolvedParent = await realLocation(parent, depth + 1);
  if (entry?.isSymbolicLink()) {
    const link = await NodeFSP.readlink(path);
    // A relative link's `..` applies after any preceding symlink component resolves.
    return realLocation(pathFrom(resolvedParent, link), depth + 1);
  }
  return NodePath.join(resolvedParent, NodePath.basename(path));
}

const within = (root: string, path: string, { strict = false } = {}) => {
  const relative = NodePath.relative(root, path);
  return (
    (!strict || relative !== "") &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
};

const SQLITE_SIDEKICK_SUFFIXES = ["", "-wal", "-shm"] as const;
const LIVE_DATABASE_BASENAMES = ["statev2.sqlite", "state.sqlite"] as const;

async function fileIdentity(path: string): Promise<string | null> {
  try {
    const info = await NodeFSP.stat(path);
    return `${info.dev}:${info.ino}`;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function assertIsolatedTestDbPath(
  filename: string,
  options: {
    readonly fixtureRoot?: string;
    readonly homeDir?: string;
    readonly liveUserdata?: string;
    readonly processTmpDir?: string;
  } = {},
): Promise<void> {
  if (filename === ":memory:") return;
  if (filename === "" || filename.startsWith("file:") || filename.split(/[\\/]/u).includes("..")) {
    throw new Error("Use a plain, normalized test database path.");
  }
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const liveCandidates =
    options.liveUserdata !== undefined
      ? [NodePath.resolve(options.liveUserdata)]
      : [
          NodePath.resolve(NodePath.join(homeDir, ".zxcz", "userdata")),
          NodePath.resolve(NodePath.join(homeDir, ".t3", "userdata")),
        ];
  const [resolved, ...liveResolvedList] = await Promise.all([
    realLocation(NodePath.resolve(filename)),
    ...liveCandidates.map((live) => realLocation(live)),
  ]);
  const processTmpDir = options.processTmpDir ?? process.env.TMPDIR;
  let resolvedTmpDir: string | undefined;
  let resolvedTmpDirLoaded = false;
  for (let index = 0; index < liveCandidates.length; index += 1) {
    const live = liveCandidates[index]!;
    const liveResolved = liveResolvedList[index]!;
    if (within(live, resolved) || within(liveResolved, resolved)) {
      if (!resolvedTmpDirLoaded) {
        resolvedTmpDir = processTmpDir
          ? await realLocation(pathFrom(process.cwd(), processTmpDir))
          : undefined;
        resolvedTmpDirLoaded = true;
      }
      if (
        resolvedTmpDir === undefined ||
        !within(NodePath.join(liveResolved, "antigravity-tmp"), resolvedTmpDir, { strict: true }) ||
        !within(resolvedTmpDir, resolved, { strict: true })
      ) {
        throw new Error("Test database resolves inside live zxcz Code userdata.");
      }
    }
  }
  const targetIdentities = new Set(
    (
      await Promise.all(
        SQLITE_SIDEKICK_SUFFIXES.map((suffix) => fileIdentity(`${resolved}${suffix}`)),
      )
    ).filter((id): id is string => id !== null),
  );
  if (targetIdentities.size > 0) {
    for (const liveResolved of liveResolvedList) {
      for (const dbName of LIVE_DATABASE_BASENAMES) {
        for (const suffix of SQLITE_SIDEKICK_SUFFIXES) {
          const liveId = await fileIdentity(NodePath.join(liveResolved, `${dbName}${suffix}`));
          if (liveId !== null && targetIdentities.has(liveId)) {
            throw new Error("Test database resolves inside live zxcz Code userdata.");
          }
        }
      }
    }
  }
  if (
    options.fixtureRoot !== undefined &&
    !within(await realLocation(NodePath.resolve(options.fixtureRoot)), resolved)
  ) {
    throw new Error("Test database resolves outside its fixture directory.");
  }
}
