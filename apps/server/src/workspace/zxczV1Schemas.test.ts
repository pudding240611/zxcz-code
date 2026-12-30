import { describe, expect, it } from "@effect/vitest";

import {
  ACTIVE_JOB_LIFECYCLES,
  ALLOWED_REMOTE_GIT_ERROR_CODES,
  decodeDiffFilesArray,
  decodeGitSnapshotRecord,
  decodeOrthogonalJobState,
  decodeReadGitLogRecord,
  decodeReadGitRefsRecord,
  decodeReadWorkspaceChangesRecord,
  decodeReviewChangesRecord,
  decodeStopJobState,
  decodeZxczStructuredContent,
  sanitizeOptionalBoundedString,
  sanitizeRemoteBranch,
  sanitizeRemoteSubRepos,
  TERMINAL_JOB_LIFECYCLES,
} from "./zxczV1Schemas.ts";

describe("zxczV1Schemas typed Effect.Schema decoders", () => {
  it("preserves error code allowlist and job lifecycle sets", () => {
    expect(ALLOWED_REMOTE_GIT_ERROR_CODES.has("merge_commit_parent_policy_required")).toBe(true);
    expect(ALLOWED_REMOTE_GIT_ERROR_CODES.has("outside_project")).toBe(true);
    expect(ALLOWED_REMOTE_GIT_ERROR_CODES.has("unknown_code")).toBe(false);
    expect(ACTIVE_JOB_LIFECYCLES.has("running")).toBe(true);
    expect(TERMINAL_JOB_LIFECYCLES.has("completed")).toBe(true);
  });

  it("decodes structured content envelopes and fails closed on malformed envelopes", () => {
    expect(
      decodeZxczStructuredContent({
        structuredContent: { success: true, output: { ok: 1 }, error: null },
      }),
    ).toEqual({ success: true, output: { ok: 1 }, error: null });
    expect(
      decodeZxczStructuredContent({
        structuredContent: { success: true, output: "scalar" },
      }),
    ).toEqual({ success: true, output: { value: "scalar" }, error: null });
    expect(
      decodeZxczStructuredContent({
        structuredContent: { success: "yes", output: {} },
      }),
    ).toBeUndefined();
    expect(
      decodeZxczStructuredContent({
        structuredContent: { success: false, error: 123 },
      }),
    ).toBeUndefined();
  });

  it("classifies orthogonal job states and stop_job states fail-closed", () => {
    expect(
      decodeOrthogonalJobState({
        server_recovery_state: "none",
        terminal: true,
        lifecycle: "completed",
      }),
    ).toBe("terminal");
    expect(
      decodeOrthogonalJobState({
        server_recovery_state: "recovering",
        terminal: false,
        lifecycle: "running",
      }),
    ).toBe("active");
    expect(
      decodeOrthogonalJobState({
        server_recovery_state: "recovering",
        terminal: true,
        lifecycle: "completed",
      }),
    ).toBe("invalid");
    expect(
      decodeStopJobState({
        status_after: "stopped",
        terminal: true,
        server_recovery_state: "none",
      }),
    ).toBe("terminal");
    expect(
      decodeStopJobState({ status_after: "bogus", terminal: true, server_recovery_state: "none" }),
    ).toBe("invalid");
  });

  it("decodes git snapshot, git log, workspace changes, review changes, and git refs fail-closed", () => {
    expect(sanitizeRemoteBranch("main")).toBe("main");
    expect(sanitizeRemoteBranch("../evil")).toBeNull();
    expect(sanitizeOptionalBoundedString("  abc  ", 10)).toBe("abc");
    expect(sanitizeOptionalBoundedString("too-long", 3)).toBeNull();
    expect(sanitizeRemoteSubRepos([{ path: "sub/repo", branch: "main", clean: true }])).toEqual([
      {
        path: "sub/repo",
        branch: "main",
        aheadCount: 0,
        behindCount: 0,
        clean: true,
        dirtyCount: 0,
      },
    ]);

    expect(() => decodeGitSnapshotRecord({ is_git_repo: "yes" })).toThrow(
      "Unrecognized remote git snapshot response.",
    );
    expect(decodeGitSnapshotRecord({ is_git_repo: true, branch: "feat/x" })).toEqual({
      isRepo: true,
      refName: "feat/x",
      subRepos: [],
      subReposTruncated: false,
    });

    const sha = "a".repeat(40);
    expect(
      decodeReadGitLogRecord({
        commits: [
          { hash: sha, parents: [], subject: "init", author_date: "2026-01-01", refs: ["HEAD"] },
        ],
        head_commit: sha,
        truncated: false,
      }),
    ).toEqual({
      commits: [{ sha, parents: [], subject: "init", committedAt: "2026-01-01", refs: ["HEAD"] }],
      headCommit: sha,
      truncated: false,
    });
    expect(() => decodeReadGitLogRecord({ commits: "bad" })).toThrow(
      "Unrecognized remote git log response.",
    );

    expect(
      decodeDiffFilesArray([
        { path: "src/a.ts", status: "modified", hunks: [{ diff: "@@ -1 +1 @@\n-a\n+b" }] },
      ]),
    ).toEqual([
      {
        path: "src/a.ts",
        oldPath: null,
        status: "modified",
        hunks: [{ diff: "@@ -1 +1 @@\n-a\n+b", header: "@@ -1 +1 @@", truncated: false }],
      },
    ]);

    expect(
      decodeReadWorkspaceChangesRecord({
        branch: "main",
        files: [{ path: "src/a.ts", additions: 2, deletions: 1 }],
      }).insertions,
    ).toBe(2);

    expect(
      decodeReviewChangesRecord({
        files: [{ path: "src/a.ts", additions: 3, deletions: 1 }],
        diff: { files: [], has_more: false, truncated: false },
      }).files,
    ).toHaveLength(1);

    const refs = decodeReadGitRefsRecord(
      {
        ref_kind: "local",
        refs: [{ name: "main", full_ref: "refs/heads/main", commit: sha, is_head: true }],
        truncated: false,
      },
      "local",
      undefined,
      (d) => new Error(d),
    );
    expect(refs.refs).toHaveLength(1);
    expect(refs.commitByName.get("main")).toBe(sha);
  });
});
