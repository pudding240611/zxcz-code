import {
  normalizeSafeRemoteSubRepoPath,
  threadGitRepositories,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { VcsStatusResult } from "@t3tools/contracts";

import type { ReviewInlineComment } from "./reviewCommentSelection";
import type { ReviewSectionItem } from "./reviewModel";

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
  readonly historySupported: boolean;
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
      historySupported: false,
    };
  }

  const metaByPath = new Map<string, (typeof vcsStatus.subRepos)[number]>();
  for (const repo of vcsStatus.subRepos) {
    const normalized = normalizeSafeRemoteSubRepoPath(repo.path);
    if (normalized !== null && !metaByPath.has(normalized)) {
      metaByPath.set(normalized, repo);
    }
  }
  const resolved = threadGitRepositories({
    changed: [],
    taskFolder: null,
    folders: null,
    remoteSubRepos: vcsStatus.subRepos,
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
      historySupported: false,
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
    historySupported: vcsStatus.subRepoHistorySupported === true,
  };
}

export function formatRemoteSubRepoLabel(
  repo: Pick<MobileRemoteSubRepo, "path" | "branch">,
): string {
  return repo.branch ? `${repo.path} (${repo.branch})` : repo.path;
}

const MAX_REVIEW_COMMENT_SECTION_ID_LENGTH = 255;

function hashSubRepoPath(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let index = 0; index < value.length; index += 1) {
    h1 = Math.imul(h1 ^ value.charCodeAt(index), 0x01000193);
    h2 = Math.imul(h2 ^ value.charCodeAt(value.length - 1 - index), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function resolveRemoteSubRepoScopedSectionId(input: {
  readonly section: Pick<ReviewSectionItem, "id" | "kind"> | null;
  readonly remoteSubRepoPath: string | null;
}): string | null {
  const { section, remoteSubRepoPath } = input;
  if (!section) return null;
  if (section.kind === "turn" || !remoteSubRepoPath) return section.id;
  const scoped = `${section.id}:sub-repo:${remoteSubRepoPath}`;
  if (scoped.length <= MAX_REVIEW_COMMENT_SECTION_ID_LENGTH) {
    return scoped;
  }
  const prefix = `${section.id}:sub-repo:${hashSubRepoPath(remoteSubRepoPath)}:`;
  return `${prefix}${remoteSubRepoPath.slice(0, MAX_REVIEW_COMMENT_SECTION_ID_LENGTH - prefix.length)}`;
}

export function resolveRemoteSubRepoScopedSectionTitle(input: {
  readonly section: Pick<ReviewSectionItem, "title" | "kind"> | null;
  readonly remoteSubRepoPath: string | null;
}): string | null {
  const { section, remoteSubRepoPath } = input;
  if (!section) return null;
  if (section.kind === "turn" || !remoteSubRepoPath) return section.title;
  return `${section.title} · ${remoteSubRepoPath}`;
}

export function filterReviewInlineCommentsForSection(input: {
  readonly comments: ReadonlyArray<ReviewInlineComment>;
  readonly section: Pick<ReviewSectionItem, "id" | "kind"> | null;
  readonly remoteSubRepoPath: string | null;
}): ReadonlyArray<ReviewInlineComment> {
  const scopedSectionId = resolveRemoteSubRepoScopedSectionId(input);
  if (!scopedSectionId || input.comments.length === 0) {
    return [];
  }
  return input.comments.filter((comment) => comment.sectionId === scopedSectionId);
}
