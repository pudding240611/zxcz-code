// @effect-diagnostics nodeBuiltinImport:off - standalone Node tooling runs without an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { pruneOrphanedVitestCache } from "./lib/vitest-cache-gc.ts";

export function isLinkedGitWorktree(directory: string): boolean {
  const gitStat = NodeFS.lstatSync(NodePath.join(directory, ".git"), { throwIfNoEntry: false });
  return gitStat?.isFile() === true;
}

function realPathOrUndefined(target: string): string | undefined {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    return undefined;
  }
}

function directoryBytes(root: string): number {
  let bytes = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(child);
        continue;
      }
      if (entry.isFile()) {
        const stat = NodeFS.lstatSync(child, { throwIfNoEntry: false });
        if (stat?.isFile()) bytes += stat.size;
      }
    }
  }
  return bytes;
}

function listWorkspaceDistDirs(worktree: string): Array<string> {
  const distDirs: Array<string> = [];
  for (const group of ["apps", "packages"]) {
    const groupDir = NodePath.join(worktree, group);
    if (!NodeFS.lstatSync(groupDir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const entry of NodeFS.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      distDirs.push(NodePath.posix.join(group, entry.name, "dist"));
    }
  }
  return distDirs;
}

export function cleanWorktreeCaches(options: {
  readonly worktree: string;
  readonly projectRoot?: string | undefined;
  readonly all?: boolean | undefined;
  readonly nowMs?: number | undefined;
}): {
  readonly mode: "full" | "vitest-gc-only";
  readonly removedBytes: number;
  readonly removedPaths: ReadonlyArray<string>;
} {
  const worktree = NodePath.resolve(options.worktree);
  const realWorktree = realPathOrUndefined(worktree);
  const realProjectRoot = options.projectRoot
    ? realPathOrUndefined(options.projectRoot)
    : undefined;
  const isIsolatedWorktree =
    isLinkedGitWorktree(worktree) &&
    (realProjectRoot === undefined || realWorktree !== realProjectRoot);

  if (!options.all && !isIsolatedWorktree) {
    const result = pruneOrphanedVitestCache(
      NodePath.join(worktree, "node_modules", ".vitest-cache"),
      {
        force: true,
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      },
    );
    return {
      mode: "vitest-gc-only",
      removedBytes: result.removedBytes,
      removedPaths: result.removedFiles > 0 ? ["node_modules/.vitest-cache (orphans)"] : [],
    };
  }

  if (realWorktree === undefined) {
    return { mode: "full", removedBytes: 0, removedPaths: [] };
  }

  const candidates = [
    "node_modules/.vitest-cache",
    "node_modules/.vite",
    "node_modules/.vite-temp",
    "node_modules/.cache",
    ".turbo",
    "apps/desktop/dist-electron",
    ...listWorkspaceDistDirs(worktree),
  ];

  let removedBytes = 0;
  const removedPaths: Array<string> = [];
  for (const relative of candidates) {
    const target = NodePath.join(worktree, relative);
    const stat = NodeFS.lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) continue;
    const realTarget = realPathOrUndefined(target);
    if (realTarget === undefined || !realTarget.startsWith(`${realWorktree}${NodePath.sep}`)) {
      continue;
    }
    const bytes = directoryBytes(target);
    NodeFS.rmSync(target, { recursive: true, force: true });
    removedBytes += bytes;
    removedPaths.push(relative);
  }

  return { mode: "full", removedBytes, removedPaths };
}

if (import.meta.main) {
  const all = process.argv.includes("--all");
  const projectRoot = [process.env.ZXCZ_PROJECT_ROOT, process.env.T3CODE_PROJECT_ROOT].find(
    (value) => value !== undefined && value.trim() !== "",
  );
  const result = cleanWorktreeCaches({
    worktree: NodePath.dirname(import.meta.dirname),
    projectRoot,
    all,
  });
  const mib = (result.removedBytes / (1024 * 1024)).toFixed(1);
  const targets = result.removedPaths.length > 0 ? ` (${result.removedPaths.join(", ")})` : "";
  process.stdout.write(`Cleaned ${mib} MiB [${result.mode}]${targets}\n`);
}
