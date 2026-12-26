import { threadGitRepositories } from "@t3tools/client-runtime/state/thread-repositories";
import type { VcsStatusResult } from "@t3tools/contracts";

export interface MobileRemoteSubRepo {
  readonly path: string;
  readonly cwd: string;
  readonly branch: string | null;
  readonly clean: boolean;
  readonly dirtyCount: number;
}

export interface MobileRemoteSubRepoState {
  readonly isMultiRepo: boolean;
  readonly subRepos: ReadonlyArray<MobileRemoteSubRepo>;
  readonly selectedSubRepo: MobileRemoteSubRepo | null;
  readonly activeDiffCwd: string | null;
  readonly truncated: boolean;
}

function isSafeSubRepoRelativePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    return false;
  }
  const normalized = trimmed.replace(/\/+$/g, "");
  if (normalized.length === 0) return false;
  return normalized
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function resolveMobileRemoteSubRepos(input: {
  readonly threadCwd: string | null;
  readonly vcsStatus: VcsStatusResult | null | undefined;
  readonly selectedSubRepoPath: string | null;
}): MobileRemoteSubRepoState {
  const { threadCwd, vcsStatus, selectedSubRepoPath } = input;
  if (!threadCwd || !vcsStatus || vcsStatus.isRepo || !vcsStatus.subRepos?.length) {
    return {
      isMultiRepo: false,
      subRepos: [],
      selectedSubRepo: null,
      activeDiffCwd: threadCwd,
      truncated: false,
    };
  }

  const safeSubRepos = vcsStatus.subRepos.filter((repo) => isSafeSubRepoRelativePath(repo.path));
  if (safeSubRepos.length === 0) {
    return {
      isMultiRepo: false,
      subRepos: [],
      selectedSubRepo: null,
      activeDiffCwd: threadCwd,
      truncated: false,
    };
  }

  const metaByPath = new Map(
    safeSubRepos.map((repo) => [repo.path.trim().replace(/^\/+|\/+$/g, ""), repo]),
  );
  const resolved = threadGitRepositories({
    changed: [],
    taskFolder: null,
    folders: null,
    remoteSubRepos: safeSubRepos,
    threadCwd,
  });

  const subRepos: Array<MobileRemoteSubRepo> = [];
  for (const repo of resolved) {
    if (repo.remoteSubRepo !== true) continue;
    const meta = metaByPath.get(repo.name);
    subRepos.push({
      path: repo.name,
      cwd: repo.cwd,
      branch: meta?.branch ?? null,
      clean: meta?.clean ?? true,
      dirtyCount: meta?.dirtyCount ?? 0,
    });
  }

  if (subRepos.length === 0) {
    return {
      isMultiRepo: false,
      subRepos: [],
      selectedSubRepo: null,
      activeDiffCwd: threadCwd,
      truncated: false,
    };
  }

  const selectedSubRepo =
    (selectedSubRepoPath !== null
      ? subRepos.find((repo) => repo.path === selectedSubRepoPath)
      : undefined) ?? subRepos[0]!;

  return {
    isMultiRepo: true,
    subRepos,
    selectedSubRepo,
    activeDiffCwd: selectedSubRepo.cwd,
    truncated: vcsStatus.subReposTruncated === true,
  };
}

export function formatRemoteSubRepoLabel(
  repo: Pick<MobileRemoteSubRepo, "path" | "branch">,
): string {
  return repo.branch ? `${repo.path} (${repo.branch})` : repo.path;
}
