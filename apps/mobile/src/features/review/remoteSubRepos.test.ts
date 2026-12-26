import type { VcsStatusResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { formatRemoteSubRepoLabel, resolveMobileRemoteSubRepos } from "./remoteSubRepos";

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

    // Disappeared selection falls back to first remaining sub-repo.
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
          {
            path: "apps/mobile",
            branch: null,
            clean: false,
            dirtyCount: 1,
          },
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
});
