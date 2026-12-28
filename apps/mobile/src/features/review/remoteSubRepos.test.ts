import type { VcsStatusResult } from "@t3tools/contracts";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
import { describe, expect, it } from "vite-plus/test";

import { buildNativeReviewDiffData } from "./nativeReviewDiffAdapter";
import {
  filterReviewInlineCommentsForSection,
  formatRemoteSubRepoLabel,
  resolveMobileRemoteSubRepos,
  resolveRemoteSubRepoScopedSectionId,
  resolveRemoteSubRepoScopedSectionTitle,
} from "./remoteSubRepos";
import {
  formatReviewCommentContext,
  parseReviewInlineComments,
  type ReviewCommentTarget,
} from "./reviewCommentSelection";
import { buildReviewParsedDiff } from "./reviewModel";

function makeStatus(overrides: Partial<VcsStatusResult>): VcsStatusResult {
  return {
    isRepo: false,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: false,
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    pr: null,
    ...overrides,
  };
}

describe("resolveMobileRemoteSubRepos", () => {
  it("resolves sub-repos for non-Git umbrella remote workspaces and falls back cleanly", () => {
    const status = makeStatus({
      isRepo: false,
      subRepos: [
        {
          path: "frontend",
          branch: "main",
          aheadCount: 0,
          behindCount: 0,
          clean: false,
          dirtyCount: 2,
        },
        {
          path: "services/api",
          branch: "feat/sync",
          aheadCount: 1,
          behindCount: 0,
          clean: true,
          dirtyCount: 0,
        },
      ],
      subReposTruncated: true,
    });

    const initial = resolveMobileRemoteSubRepos({
      threadCwd: "/home/dev/.zxcz-remote/proj-1",
      vcsStatus: status,
      selectedSubRepoPath: null,
    });
    expect(initial.isMultiRepo).toBe(true);
    expect(initial.truncated).toBe(true);
    expect(initial.historySupported).toBe(false);
    expect(initial.selectedSubRepo).toEqual({
      path: "frontend",
      cwd: "/home/dev/.zxcz-remote/proj-1/frontend",
      branch: "main",
      clean: false,
      dirtyCount: 2,
    });
    expect(initial.activeDiffCwd).toBe("/home/dev/.zxcz-remote/proj-1/frontend");

    const explicit = resolveMobileRemoteSubRepos({
      threadCwd: "/home/dev/.zxcz-remote/proj-1/",
      vcsStatus: status,
      selectedSubRepoPath: "services/api",
    });
    expect(explicit.selectedSubRepo?.path).toBe("services/api");
    expect(explicit.activeDiffCwd).toBe("/home/dev/.zxcz-remote/proj-1/services/api");
    expect(formatRemoteSubRepoLabel(explicit.selectedSubRepo!)).toBe("services/api (feat/sync)");

    const fallback = resolveMobileRemoteSubRepos({
      threadCwd: "/home/dev/.zxcz-remote/proj-1",
      vcsStatus: status,
      selectedSubRepoPath: "removed-repo",
    });
    expect(fallback.selectedSubRepo?.path).toBe("frontend");
  });

  it("stays inactive when root is already a Git repository or has no sub-repos", () => {
    const rootRepo = resolveMobileRemoteSubRepos({
      threadCwd: "/home/dev/.zxcz-remote/proj-1",
      vcsStatus: makeStatus({
        isRepo: true,
        refName: "main",
        subRepos: [
          {
            path: "nested",
            branch: "main",
            aheadCount: 0,
            behindCount: 0,
            clean: true,
            dirtyCount: 0,
          },
        ],
      }),
      selectedSubRepoPath: "nested",
    });
    expect(rootRepo).toEqual({
      isMultiRepo: false,
      subRepos: [],
      selectedSubRepo: null,
      activeDiffCwd: "/home/dev/.zxcz-remote/proj-1",
      truncated: false,
      historySupported: false,
    });
    expect(formatRemoteSubRepoLabel({ path: "nested", branch: null })).toBe("nested");
  });

  it("ignores unsafe traversal sub-repo paths", () => {
    const result = resolveMobileRemoteSubRepos({
      threadCwd: "/home/dev/.zxcz-remote/proj-1",
      vcsStatus: makeStatus({
        isRepo: false,
        subRepos: [
          { path: "../escape", branch: "main", clean: true, dirtyCount: 0 },
          { path: "a/../b", branch: "main", clean: true, dirtyCount: 0 },
          { path: "./sub", branch: "main", clean: true, dirtyCount: 0 },
          { path: "/abs", branch: "main", clean: true, dirtyCount: 0 },
          { path: "sub\\win", branch: "main", clean: true, dirtyCount: 0 },
          { path: "sub\0evil", branch: "main", clean: true, dirtyCount: 0 },
          { path: "apps/mobile", branch: null, clean: false, dirtyCount: 1 },
        ],
      }),
      selectedSubRepoPath: "../escape",
    });
    expect(result.isMultiRepo).toBe(true);
    expect(result.subRepos).toHaveLength(1);
    expect(result.selectedSubRepo?.path).toBe("apps/mobile");
    expect(result.activeDiffCwd).toBe("/home/dev/.zxcz-remote/proj-1/apps/mobile");
    expect(formatRemoteSubRepoLabel(result.selectedSubRepo!)).toBe("apps/mobile");
  });

  it("isolates draft review comments across remote sub-repos sharing identical file paths", () => {
    const workingTree = {
      id: "git:working-tree",
      kind: "working-tree" as const,
      title: "Uncommitted",
    };
    const turnSection = { id: "turn:2", kind: "turn" as const, title: "Turn 2" };
    const repoASectionId = resolveRemoteSubRepoScopedSectionId({
      section: workingTree,
      remoteSubRepoPath: "repo-a",
    })!;
    const repoASectionTitle = resolveRemoteSubRepoScopedSectionTitle({
      section: workingTree,
      remoteSubRepoPath: "repo-a",
    })!;
    expect(repoASectionId).toBe("git:working-tree:sub-repo:repo-a");
    expect(repoASectionTitle).toBe("Uncommitted · repo-a");
    expect(
      resolveRemoteSubRepoScopedSectionId({ section: workingTree, remoteSubRepoPath: null }),
    ).toBe("git:working-tree");
    expect(
      resolveRemoteSubRepoScopedSectionId({ section: turnSection, remoteSubRepoPath: "repo-a" }),
    ).toBe("turn:2");

    const target: ReviewCommentTarget = {
      sectionId: repoASectionId,
      sectionTitle: repoASectionTitle,
      filePath: "README.md",
      startIndex: 0,
      endIndex: 0,
      lines: [
        {
          kind: "line",
          id: "line-1",
          change: "add",
          oldLineNumber: null,
          newLineNumber: 1,
          content: "repo A change",
          additionTokenIndex: 0,
          deletionTokenIndex: null,
          comparison: null,
        },
      ],
    };
    const upgraded = upgradeLegacyContextMessage(
      formatReviewCommentContext(target, "Fix typo in repo A"),
    );
    const parsedComments = parseReviewInlineComments(upgraded.text, {
      version: 1,
      records: upgraded.records,
    });
    expect(parsedComments).toHaveLength(1);

    const parsedDiff = buildReviewParsedDiff(
      "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -0,0 +1 @@\n+hello\n",
      "diff-hash",
    );
    const repoBComments = filterReviewInlineCommentsForSection({
      comments: parsedComments,
      section: workingTree,
      remoteSubRepoPath: "repo-b",
    });
    expect(repoBComments).toEqual([]);
    expect(
      buildNativeReviewDiffData({ parsedDiff, comments: repoBComments }).rows.some(
        (row) => row.kind === "comment",
      ),
    ).toBe(false);

    const repoAComments = filterReviewInlineCommentsForSection({
      comments: parsedComments,
      section: workingTree,
      remoteSubRepoPath: "repo-a",
    });
    expect(repoAComments).toHaveLength(1);
    expect(
      buildNativeReviewDiffData({ parsedDiff, comments: repoAComments }).rows.some(
        (row) => row.kind === "comment" && row.commentText === "Fix typo in repo A",
      ),
    ).toBe(true);

    const longA = resolveRemoteSubRepoScopedSectionId({
      section: workingTree,
      remoteSubRepoPath: `${"a".repeat(255)}1`,
    })!;
    const longB = resolveRemoteSubRepoScopedSectionId({
      section: workingTree,
      remoteSubRepoPath: `${"a".repeat(255)}2`,
    })!;
    expect(longA.length).toBeLessThanOrEqual(255);
    expect(longB.length).toBeLessThanOrEqual(255);
    expect(longA).not.toBe(longB);
  });

  it("surfaces subRepoHistorySupported only for multi-repo workspaces and scopes git:branch-range comments", () => {
    const subRepos = [{ path: "frontend", branch: "feat/web", clean: false, dirtyCount: 1 }];
    expect(
      resolveMobileRemoteSubRepos({
        threadCwd: "/home/dev/.zxcz-remote/proj-1",
        vcsStatus: makeStatus({ isRepo: false, subRepos, subRepoHistorySupported: true }),
        selectedSubRepoPath: null,
      }).historySupported,
    ).toBe(true);
    expect(
      resolveMobileRemoteSubRepos({
        threadCwd: "/home/dev/.zxcz-remote/proj-1",
        vcsStatus: makeStatus({ isRepo: false, subRepos, subRepoHistorySupported: false }),
        selectedSubRepoPath: null,
      }).historySupported,
    ).toBe(false);
    expect(
      resolveMobileRemoteSubRepos({
        threadCwd: "/home/dev/.zxcz-remote/proj-1",
        vcsStatus: makeStatus({
          isRepo: true,
          refName: "main",
          subRepos,
          subRepoHistorySupported: true,
        }),
        selectedSubRepoPath: null,
      }).historySupported,
    ).toBe(false);

    const branchRange = {
      id: "git:branch-range",
      kind: "branch-range" as const,
      title: "Branch",
    };
    expect(
      resolveRemoteSubRepoScopedSectionId({ section: branchRange, remoteSubRepoPath: "frontend" }),
    ).toBe("git:branch-range:sub-repo:frontend");
    expect(
      resolveRemoteSubRepoScopedSectionTitle({
        section: branchRange,
        remoteSubRepoPath: "frontend",
      }),
    ).toBe("Branch · frontend");
  });
});
