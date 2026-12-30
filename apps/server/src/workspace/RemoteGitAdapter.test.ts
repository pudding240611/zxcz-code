import { ProjectId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";
import { expect, it, vi } from "vite-plus/test";
import { ServerConfig } from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import {
  inspectRemoteWorkspaceCwd,
  type RemoteBinding,
  validateRemoteSubRepoPath,
} from "./RemoteBinding.ts";
import {
  invalidateRemoteGitCacheForCwd,
  normalizeGitCommitDateToUtc,
  parseReadGitLogOutput,
  parseReadWorkspaceChangesOutput,
  parseReviewChangesOutput,
  readRemoteBranchCommitsIfRemote,
  readRemoteBranchStatusIfRemote,
  readRemoteCapabilitiesIfRemote,
  readRemoteDiffFileContentsIfRemote,
  readRemoteDiffPreviewIfRemote,
  readRemoteFilePreviewIfRemote,
  readRemoteLocalStatusIfRemote,
  MAX_REMOTE_FILE_PREVIEW_BYTES,
} from "./RemoteGitAdapter.ts";
import type { RemoteDiagEventInput, RemoteDiagSink } from "./RemoteDiagnostics.ts";
import {
  invalidateRemoteGitCacheForProject,
  rememberRemoteReviewSnapshot,
} from "./RemoteGitCache.ts";
import { connectWorkspace } from "./RemotePolicy.ts";

const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const binding: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:renewal-radar",
  runnerId: "seattle",
  access: "write",
};

const DEFAULT_RAW_TOOLS = [
  "review_changes",
  "read_workspace_changes",
  "read_git_log",
  "read_git_blob",
  "read_files",
];

function makeRemoteFixture(options?: {
  readonly placeholderMode?: number;
  readonly bindingsOverride?: Record<string, unknown>;
  readonly projectRows?: ReadonlyArray<{ projectId: ProjectId; workspaceRoot: string }>;
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const p = yield* Path.Path;
    const baseDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({
        prefix: "zxcz-remote-git-test-",
        directory: NodeOS.tmpdir(),
      }),
    );
    const stateDir = p.join(baseDir, "userdata");
    const secretsDir = p.join(stateDir, "secrets");
    const remoteRoot = p.join(baseDir, ".zxcz-remote");
    const projectId = ProjectId.make("proj-remote-1");
    const placeholder = p.join(remoteRoot, projectId);
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.makeDirectory(secretsDir, { recursive: true });
    yield* fs.makeDirectory(placeholder, { recursive: true });
    yield* fs.chmod(placeholder, options?.placeholderMode ?? 0o555);
    const tokenPath = p.join(secretsDir, `workspace-${projectId}.token`);
    yield* fs.writeFileString(tokenPath, "tok-secret-git\n");
    yield* fs.chmod(tokenPath, 0o600);

    const bindings = options?.bindingsOverride ?? {
      [projectId]: binding,
      "retired-id": "agent:cloudnium-seattle:seattle-dev",
    };
    yield* fs.writeFileString(
      p.join(stateDir, remoteWorkspaceBindingFile),
      JSON.stringify({ projects: bindings }),
    );

    const serverConfigLayer = ServerConfig.layerTest(baseDir, baseDir);
    const mockProjectsLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
      list: () =>
        Effect.succeed(
          (options?.projectRows ?? []).map((row) => ({
            projectId: row.projectId,
            title: "p",
            hasCustomTitle: false,
            workspaceRoot: row.workspaceRoot,
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            trackedFolders: [],
            pinnedAt: null,
            archivedAt: null,
            createdAt: "2026-12-15T00:00:00.000Z" as never,
            updatedAt: "2026-12-15T00:00:00.000Z" as never,
            deletedAt: null,
          })),
        ),
    });

    return {
      placeholder,
      retiredCwd: p.join(baseDir, "seattle-dev"),
      layer: Layer.mergeAll(serverConfigLayer, mockProjectsLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    };
  });
}

type MockToolOutcome = {
  readonly output: Record<string, unknown>;
  readonly success?: boolean;
  readonly error?: string | null;
  readonly isError?: boolean;
};

function makeMcpFetch(
  handler: (tool: string, args: Record<string, unknown>) => MockToolOutcome,
  rawTools: ReadonlyArray<string> = DEFAULT_RAW_TOOLS,
  zxczCapabilities?: Record<string, unknown>,
): typeof fetch {
  return async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const headers = new Headers(init?.headers);
    expect(init?.headers).toMatchObject({
      "X-Zxcz-MCP-Surface": "zxcz-v1",
      "X-Zxcz-MCP-Profile": "direct",
    });
    expect(headers.get("x-webcodex-mcp-surface")).toBeNull();
    expect(headers.get("x-webcodex-mcp-profile")).toBeNull();
    expect(headers.get("x-webcodex-mcp-project")).toBeNull();
    if (req.method === "initialize") {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
              experimental: {
                zxcz: { surface: "zxcz-v1", current_admission_seq: 1, ...zxczCapabilities },
              },
            },
          },
        },
        { headers: { "mcp-session-id": "git-session" } },
      );
    }
    if (req.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: rawTools.map((name) => ({
            name,
            inputSchema: { type: "object", properties: { project: { type: "string" } } },
          })),
        },
      });
    }
    const tool = req.params?.name ?? "";
    const args = req.params?.arguments ?? {};
    expect(args.project).toBe(binding.remoteProject);
    const out = handler(tool, args);
    const success = out.success ?? !out.isError;
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        structuredContent: {
          success,
          output: out.output,
          error: out.error ?? (success ? null : "tool failed"),
        },
        content: [{ type: "text", text: JSON.stringify(out.output) }],
        isError: out.isError === true || !success,
      },
    });
  };
}

it("parses structured review_changes, read_git_log (with parents), and read_workspace_changes outputs", () => {
  const review = parseReviewChangesOutput(
    JSON.stringify({
      error: null,
      success: true,
      output: {
        continuation: null,
        diff: {
          basis: "head_to_frozen_workspace",
          cached: false,
          exit_code: 0,
          has_more: false,
          truncated: false,
          files: [
            {
              path: "src/a.ts",
              old_path: "src/a.ts",
              status: "modified",
              hunks: [
                {
                  diff: "@@ -1,2 +1,3 @@\n const a = 1;\n+        line_count: 99",
                  header: "@@ -1,2 +1,3 @@",
                  truncated: false,
                },
              ],
            },
          ],
        },
        files: [
          {
            path: "src/a.ts",
            previous_path: null,
            status: "modified",
            kind: "tracked",
            additions: 2,
            deletions: 1,
          },
        ],
        summary: {
          branch: "feat/demo",
          head: { commit: "1111111111111111111111111111111111111111" },
          non_git_project: false,
        },
      },
    }),
  );
  expect(review.branch).toBe("feat/demo");
  expect(review.headCommit).toBe("1111111111111111111111111111111111111111");
  expect(review.diffFiles[0]?.hunks[0]?.diff).toContain("+        line_count: 99");
  expect(review.files).toEqual([
    {
      path: "src/a.ts",
      oldPath: null,
      status: "modified",
      kind: "tracked",
      additions: 2,
      deletions: 1,
    },
  ]);

  const parentA = "1111111111111111111111111111111111111111";
  const parentB = "3333333333333333333333333333333333333333";
  const head = "2222222222222222222222222222222222222222";
  const log = parseReadGitLogOutput(
    JSON.stringify({
      head_commit: head,
      commits: [
        {
          hash: head,
          parents: [parentA, parentB, "not-a-sha"],
          subject: "Merge feat",
          author_date: "2026-12-05T08:42:12Z",
          refs: ["HEAD", "main"],
        },
      ],
      count: 1,
      truncated: false,
    }),
  );
  expect(log.headCommit).toBe(head);
  expect(log.commits).toEqual([
    {
      sha: head,
      parents: [parentA, parentB],
      subject: "Merge feat",
      committedAt: "2026-12-05T08:42:12Z",
      refs: ["HEAD", "main"],
    },
  ]);

  const wc = parseReadWorkspaceChangesOutput(
    JSON.stringify({
      branch: "feat/demo",
      non_git_project: false,
      files: [
        { path: "src/a.ts", additions: 2, deletions: 1 },
        { path: "src/new.ts", additions: 0, deletions: 0 },
        { path: "../escape.ts", additions: 5, deletions: 0 },
      ],
    }),
  );
  expect(wc.branch).toBe("feat/demo");
  expect(wc.files).toEqual([
    { path: "src/a.ts", insertions: 2, deletions: 1 },
    { path: "src/new.ts", insertions: 0, deletions: 0 },
  ]);
  expect(() =>
    parseReadWorkspaceChangesOutput(JSON.stringify({ success: false, error: "gateway error" })),
  ).toThrow();
});

effectIt.effect(
  "reads localStatus, first_parent branch commits, diffPreview (including untracked and metadataOnly), and redacts output irreversibly",
  () =>
    Effect.gen(function* () {
      const headSha = "a".repeat(40);
      const baseSha = "b".repeat(40);
      const logArgsSeen: Array<Record<string, unknown>> = [];
      const transport = makeMcpFetch((tool, args) => {
        if (tool === "read_git_log") {
          logArgsSeen.push(args);
          return {
            output: {
              head_commit: headSha,
              commits: [
                {
                  hash: headSha,
                  parents: [baseSha],
                  subject: "fix: patch from /Users/alice on seattle host 192.168.10.2",
                  author_date: "2026-12-05T08:42:12Z",
                  refs: ["HEAD"],
                },
                {
                  hash: baseSha,
                  parents: [],
                  subject: "base commit",
                  author_date: "2026-12-05T08:00:00Z",
                  refs: ["main"],
                },
              ],
              count: 2,
              truncated: false,
            },
          };
        }
        const scope = args.scope as { kind?: string } | undefined;
        const isStatOnly =
          Array.isArray(args.paths) &&
          args.paths.length === 1 &&
          args.paths[0] === "__zxcz_stat_only__";
        if (scope?.kind === "committed") {
          return {
            output: {
              continuation: null,
              diff: {
                has_more: false,
                truncated: false,
                files: isStatOnly
                  ? []
                  : [
                      {
                        path: "README.md",
                        old_path: "README.md",
                        status: "modified",
                        hunks: [
                          {
                            diff: "@@ -1,1 +1,1 @@\n-old\n+new",
                            header: "@@ -1,1 +1,1 @@",
                            truncated: false,
                          },
                        ],
                      },
                    ],
              },
              files: [
                {
                  path: "README.md",
                  previous_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 1,
                },
              ],
              summary: {
                branch: "feat/hardening",
                head: { commit: headSha },
                non_git_project: false,
              },
            },
          };
        }
        if (!args.continuation && !isStatOnly) {
          return {
            output: {
              continuation: "page-2",
              diff: {
                has_more: true,
                truncated: false,
                files: [
                  {
                    path: "README.md",
                    old_path: "README.md",
                    status: "modified",
                    hunks: [
                      {
                        diff: "@@ -1,1 +1,2 @@\n hello\n+from /home/alice/repo",
                        header: "@@ -1,1 +1,2 @@",
                        truncated: false,
                      },
                    ],
                  },
                ],
              },
              files: [
                {
                  path: "README.md",
                  previous_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 0,
                },
                {
                  path: "docs/note.ts",
                  previous_path: null,
                  status: "untracked",
                  kind: "untracked",
                  additions: 0,
                  deletions: 0,
                },
              ],
              summary: {
                branch: "feat/hardening",
                head: { commit: headSha },
                non_git_project: false,
              },
            },
          };
        }
        return {
          output: {
            continuation: null,
            diff: {
              has_more: false,
              truncated: false,
              files: isStatOnly
                ? []
                : [
                    {
                      path: "docs/note.ts",
                      old_path: null,
                      status: "added",
                      hunks: [
                        {
                          diff: "@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;",
                          header: "@@ -0,0 +1,2 @@",
                          truncated: false,
                        },
                      ],
                    },
                  ],
            },
            files: [
              {
                path: "README.md",
                previous_path: null,
                status: "modified",
                kind: "tracked",
                additions: 1,
                deletions: 0,
              },
              {
                path: "docs/note.ts",
                previous_path: null,
                status: "untracked",
                kind: "untracked",
                additions: 0,
                deletions: 0,
              },
            ],
            summary: {
              branch: "feat/hardening",
              head: { commit: headSha },
              non_git_project: false,
            },
          },
        };
      });

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const status = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, { transport });
        expect(status).toEqual({
          isRepo: true,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: "feat/hardening",
          hasWorkingTreeChanges: true,
          workingTree: {
            files: [
              { path: "README.md", insertions: 1, deletions: 0 },
              { path: "docs/note.ts", insertions: 0, deletions: 0 },
            ],
            insertions: 1,
            deletions: 0,
          },
          remoteRefsSupported: false,
        });

        const commits = yield* readRemoteBranchCommitsIfRemote(
          { cwd: fixture.placeholder, baseRef: "main" },
          { transport },
        );
        expect(commits?.commits).toHaveLength(1);
        expect(commits?.commits[0]?.subject).not.toMatch(/alice|seattle|192\.168\.10\.2/);
        expect(commits?.truncated).toBe(false);
        expect(logArgsSeen[0]?.first_parent).toBe(true);

        const full = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder },
          { transport },
        );
        expect(full?.sources.map((s) => s.kind)).toEqual(["working-tree", "branch-range"]);
        const wt = full?.sources.find((s) => s.kind === "working-tree");
        expect(wt?.diff).toContain("diff --git a/README.md b/README.md");
        expect(wt?.diff).toContain("new file mode 100644");
        expect(wt?.diff).not.toContain("/home/alice/repo");
        expect(wt?.files?.find((f) => f.path === "docs/note.ts")?.additions).toBe(2);

        const deferred = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, metadataOnly: true },
          { transport },
        );
        expect(deferred?.sources[0]?.diff).toBe("");
        expect(deferred?.sources[0]?.patchesDeferred).toBe(true);
        expect(deferred?.sources[0]?.files).toHaveLength(2);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "supports selected commit diffs for ordinary, root, merge (first_parent & exact), HEAD, per-file commit filters, and missing-policy fail-closed",
  () =>
    Effect.gen(function* () {
      const ordinarySha = "1".repeat(40);
      const parentSha = "2".repeat(40);
      const rootSha = "3".repeat(40);
      const mergeSha = "4".repeat(40);
      const secondParentSha = "5".repeat(40);
      const seenScopes: Array<Record<string, unknown>> = [];

      const makeCommitTransport = (requireExplicitMergePolicy = false) =>
        makeMcpFetch((tool, args) => {
          if (tool === "read_git_log") {
            const head = typeof args.head_commit === "string" ? args.head_commit : mergeSha;
            return {
              output: {
                head_commit: head,
                commits: [
                  {
                    hash: head,
                    parents:
                      head === rootSha
                        ? []
                        : head === mergeSha
                          ? [parentSha, secondParentSha]
                          : [parentSha],
                    subject: `feat: commit ${head.slice(0, 7)} from /Users/bob host 10.1.2.3`,
                    author_date: "2026-12-24T00:00:00Z",
                    refs: [],
                  },
                ],
                count: 1,
                truncated: false,
              },
            };
          }
          const scope = args.scope as Record<string, unknown>;
          seenScopes.push(scope);
          if (requireExplicitMergePolicy && scope.commit === mergeSha && !scope.parent_policy) {
            return {
              success: false,
              isError: true,
              output: { error_kind: "merge_commit_parent_policy_required" },
              error: "merge_commit_parent_policy_required",
            };
          }
          const commit = scope.commit === "HEAD" ? ordinarySha : String(scope.commit);
          const base =
            commit === rootSha
              ? EMPTY_TREE_SHA1
              : scope.parent_policy === "exact"
                ? String(scope.parent_commit)
                : parentSha;
          return {
            output: {
              continuation: null,
              snapshot: {
                source: {
                  kind: "commit",
                  requested_base: base,
                  requested_head: commit,
                  merge_base: base,
                },
              },
              diff: {
                has_more: false,
                truncated: false,
                files: [
                  {
                    path: "src/main.ts",
                    old_path: commit === rootSha ? null : "src/main.ts",
                    status: commit === rootSha ? "added" : "modified",
                    hunks: [
                      { diff: "@@ -1 +1 @@\n-a\n+b", header: "@@ -1 +1 @@", truncated: false },
                    ],
                  },
                  {
                    path: "src/other.ts",
                    old_path: "src/other.ts",
                    status: "modified",
                    hunks: [
                      { diff: "@@ -1 +1 @@\n-c\n+d", header: "@@ -1 +1 @@", truncated: false },
                    ],
                  },
                ],
              },
              files: [
                {
                  path: "src/main.ts",
                  previous_path: null,
                  status: commit === rootSha ? "added" : "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: commit === rootSha ? 0 : 1,
                },
                {
                  path: "src/other.ts",
                  previous_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 1,
                },
              ],
              summary: { branch: "main", non_git_project: false },
            },
          };
        });

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const transport = makeCommitTransport();
        const ordinary = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, commitSha: ordinarySha.toUpperCase() },
          { transport },
        );
        expect(ordinary?.sources[0]).toMatchObject({
          kind: "commit",
          headRef: ordinarySha,
          baseRef: parentSha,
        });
        expect(ordinary?.sources[0]?.commitSubject).not.toMatch(/bob|10\.1\.2\.3/);

        const headPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, commitSha: "HEAD" },
          { transport },
        );
        expect(headPreview?.sources[0]?.headRef).toBe(ordinarySha);

        const rootPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, commitSha: rootSha },
          { transport },
        );
        expect(rootPreview?.sources[0]?.baseRef).toBe(EMPTY_TREE_SHA1);

        const mergeFirst = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, commitSha: mergeSha },
          { transport, commitParentPolicy: { policy: "first_parent" } },
        );
        expect(mergeFirst?.sources[0]?.baseRef).toBe(parentSha);
        expect(seenScopes.at(-1)).toEqual({
          kind: "commit",
          commit: mergeSha,
          parent_policy: "first_parent",
        });

        const mergeExact = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, commitSha: mergeSha },
          {
            transport,
            commitParentPolicy: { policy: "exact", parentCommit: secondParentSha },
          },
        );
        expect(mergeExact?.sources[0]?.baseRef).toBe(secondParentSha);
        expect(seenScopes.at(-1)).toEqual({
          kind: "commit",
          commit: mergeSha,
          parent_policy: "exact",
          parent_commit: secondParentSha,
        });

        const filtered = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            commitSha: ordinarySha,
            file: { sourceKind: "commit", path: "src/main.ts", previousPath: null },
          },
          { transport },
        );
        expect(filtered?.sources[0]?.files?.map((f) => f.path)).toEqual(["src/main.ts"]);
        expect(filtered?.sources[0]?.diff).not.toContain("src/other.ts");
        expect(Object.hasOwn(seenScopes.at(-1)!, "parent_policy")).toBe(false);

        // Omitting commitParentPolicy sends no parent_policy and surfaces runner reason_code fail-closed.
        let omittedPolicyScope: Record<string, unknown> | undefined;
        const missingPolicyErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, commitSha: mergeSha },
            {
              transport: makeMcpFetch((_tool, args) => {
                if (args.scope && typeof args.scope === "object") {
                  omittedPolicyScope = args.scope as Record<string, unknown>;
                }
                return {
                  success: false,
                  isError: true,
                  output: { reason_code: "merge_commit_parent_policy_required" },
                  error: "review_changes failed: merge_commit_parent_policy_required",
                };
              }),
            },
          ),
        );
        expect(omittedPolicyScope).toEqual({ kind: "commit", commit: mergeSha });
        expect(Object.hasOwn(omittedPolicyScope!, "parent_policy")).toBe(false);
        expect(missingPolicyErr._tag).toBe("GitCommandError");
        expect(missingPolicyErr.detail).toContain("merge_commit_parent_policy_required");

        // 64-hex SHA-256 commit IDs fail closed before hitting the runner.
        const sha256Commit = "f".repeat(64);
        const sha256PreviewErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, commitSha: sha256Commit },
            { transport },
          ),
        );
        expect(sha256PreviewErr._tag).toBe("GitCommandError");
        expect(sha256PreviewErr.detail).toContain("SHA-256");

        // Invalid commitSha / mismatched file sourceKind / exact policy missing parentCommit fail closed.
        for (const bad of [
          { cwd: fixture.placeholder, commitSha: "HEAD~1" },
          {
            cwd: fixture.placeholder,
            commitSha: ordinarySha,
            file: { sourceKind: "working-tree" as const, path: "a.ts", previousPath: null },
          },
          {
            cwd: fixture.placeholder,
            file: { sourceKind: "commit" as const, path: "a.ts", previousPath: null },
          },
        ]) {
          const err = yield* Effect.flip(readRemoteDiffPreviewIfRemote(bad, { transport }));
          expect(err._tag).toBe("GitCommandError");
          expect(err.detail).toBe("Selected commit request is invalid.");
        }
        const badExactErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, commitSha: mergeSha },
            { transport, commitParentPolicy: { policy: "exact", parentCommit: "nope" } },
          ),
        );
        expect(badExactErr._tag).toBe("GitCommandError");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "expands diff file contents via read_git_blob and read_files across working-tree, branch-range, and commit sources with redaction and byte limits",
  () =>
    Effect.gen(function* () {
      const baseSha = "a".repeat(40);
      const headSha = "b".repeat(40);
      const seenBlobCalls: Array<Record<string, unknown>> = [];
      const transport = makeMcpFetch((tool, args) => {
        if (tool === "read_git_blob") {
          seenBlobCalls.push(args);
          if (args.path === "too-big-blob.ts") {
            return { output: { text: "x", truncated: true } };
          }
          return {
            output: {
              project: binding.remoteProject,
              commit: args.commit,
              path: args.path,
              text: `old ${String(args.commit).slice(0, 7)} ${String(args.path)} ip=10.0.0.5\n`,
              truncated: false,
            },
          };
        }
        if (tool === "read_files") {
          const filePath = ((args.items as Array<{ path: string }>)[0] ?? { path: "" }).path;
          if (filePath === "too-big-wt.ts") {
            return {
              output: {
                items: [
                  {
                    index: 0,
                    path: filePath,
                    success: true,
                    output: { text: "partial", has_more: true },
                  },
                ],
              },
            };
          }
          if (filePath === "oversized-wt.ts") {
            return {
              output: {
                items: [
                  {
                    index: 0,
                    path: filePath,
                    success: true,
                    output: { text: "a".repeat(1536 * 1024 + 1), has_more: false },
                  },
                ],
              },
            };
          }
          return {
            output: {
              items: [
                {
                  index: 0,
                  path: filePath,
                  success: true,
                  output: { text: `new ${filePath} /Users/alice/secret\n`, has_more: false },
                },
              ],
            },
          };
        }
        return {
          output: {
            head_commit: headSha,
            commits: [
              { hash: headSha, parents: [baseSha], subject: "h", refs: ["HEAD -> feat"] },
              { hash: baseSha, parents: [], subject: "b", refs: ["main"] },
            ],
            truncated: false,
          },
        };
      });

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const wtChange = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            changeType: "change",
            baseRef: "HEAD",
            headRef: null,
            oldPath: "src/a.ts",
            newPath: "src/a.ts",
          },
          { transport },
        );
        expect(wtChange?.oldContents).not.toContain("10.0.0.5");
        expect(wtChange?.oldContents).toContain("old HEAD src/a.ts");
        expect(wtChange?.newContents).not.toContain("/Users/alice/secret");
        expect(wtChange?.newContents).toContain("new src/a.ts");

        const wtNew = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            changeType: "new",
            baseRef: "HEAD",
            headRef: null,
            oldPath: "src/new.ts",
            newPath: "src/new.ts",
          },
          { transport },
        );
        expect(wtNew?.oldContents).toBe("");
        expect(wtNew?.newContents).toContain("new src/new.ts");

        const branchRename = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "branch-range",
            changeType: "rename-changed",
            baseRef: "main",
            headRef: "feat",
            oldPath: "src/old.ts",
            newPath: "src/renamed.ts",
          },
          { transport },
        );
        expect(branchRename?.oldContents).toContain(`old ${baseSha.slice(0, 7)} src/old.ts`);
        expect(branchRename?.newContents).toContain("new src/renamed.ts");

        const commitRootNew = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "commit",
            changeType: "new",
            baseRef: EMPTY_TREE_SHA1,
            headRef: headSha,
            oldPath: "src/root.ts",
            newPath: "src/root.ts",
          },
          { transport },
        );
        expect(commitRootNew?.oldContents).toBe("");
        expect(commitRootNew?.newContents).toContain(`old ${headSha.slice(0, 7)} src/root.ts`);

        const sha256BlobErr = yield* Effect.flip(
          readRemoteDiffFileContentsIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "commit",
              changeType: "new",
              baseRef: EMPTY_TREE_SHA1,
              headRef: "f".repeat(64),
              oldPath: "src/root.ts",
              newPath: "src/root.ts",
            },
            { transport },
          ),
        );
        expect(sha256BlobErr._tag).toBe("GitCommandError");
        expect(sha256BlobErr.detail).toContain("SHA-256");

        const commitDeleted = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "commit",
            changeType: "deleted",
            baseRef: baseSha,
            headRef: headSha,
            oldPath: "src/del.ts",
            newPath: "src/del.ts",
          },
          { transport },
        );
        expect(commitDeleted?.oldContents).toContain(`old ${baseSha.slice(0, 7)} src/del.ts`);
        expect(commitDeleted?.newContents).toBe("");

        // Truncated / oversized / traversal fail closed.
        for (const [kind, oldPath, newPath, changeType, detail] of [
          [
            "commit",
            "too-big-blob.ts",
            "too-big-blob.ts",
            "deleted",
            "exceeds expansion preview byte limit",
          ],
          [
            "working-tree",
            "too-big-wt.ts",
            "too-big-wt.ts",
            "new",
            "exceeds expansion preview byte limit",
          ],
          [
            "working-tree",
            "oversized-wt.ts",
            "oversized-wt.ts",
            "new",
            "exceeds expansion preview byte limit",
          ],
          ["commit", "../secret.env", "a.ts", "change", "workspace-relative"],
        ] as const) {
          const err = yield* Effect.flip(
            readRemoteDiffFileContentsIfRemote(
              {
                cwd: fixture.placeholder,
                sourceKind: kind,
                changeType,
                baseRef: baseSha,
                headRef: headSha,
                oldPath,
                newPath,
              },
              { transport },
            ),
          );
          expect(err._tag).toBe("GitCommandError");
          expect(err.detail).toContain(detail);
        }
        expect(seenBlobCalls.length).toBeGreaterThanOrEqual(4);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect.each(["pinned", "moved", "later page moved", "later page unknown"] as const)(
  "keeps the summary HEAD and first history page consistent when the runner returns %s history",
  (response) =>
    Effect.gen(function* () {
      const summaryHead = "a".repeat(40);
      const newerHead = "b".repeat(40);
      const base = "c".repeat(40);
      const laterPage = response === "later page moved" || response === "later page unknown";
      const requests: Array<{ head?: unknown; skip?: unknown }> = [];
      const committedScopes: unknown[] = [];
      const pinnedPage = Array.from({ length: 100 }, (_, index) => ({
        hash: index === 0 ? summaryHead : index.toString(16).padStart(40, "d"),
        parents: [],
        subject: "feature change",
        refs: [],
      }));
      const transport = makeMcpFetch((tool, args) => {
        if (tool === "read_git_log") {
          requests.push({ head: args.head_commit, skip: args.skip });
          if (laterPage && args.skip === undefined) {
            return { output: { head_commit: summaryHead, commits: pinnedPage, truncated: true } };
          }
          const hash =
            response === "pinned" && args.head_commit === summaryHead ? summaryHead : newerHead;
          return {
            output: {
              head_commit: response === "later page unknown" ? null : hash,
              commits: [
                { hash, parents: [base], subject: "feature change", refs: ["HEAD -> feature"] },
                { hash: base, parents: [], subject: "main", refs: ["main"] },
              ],
              truncated: false,
            },
          };
        }
        if (tool === "read_workspace_changes") {
          return {
            output: {
              branch: "feature",
              head: { commit: summaryHead },
              clean: true,
              non_git_project: false,
              files_truncated: false,
              files: [],
            },
          };
        }
        expect(tool).toBe("review_changes");
        const scope = args.scope as { kind: string };
        if (scope.kind === "committed") committedScopes.push(scope);
        return {
          output: {
            summary: { branch: "feature", head: { commit: summaryHead } },
            diff: { files: [], has_more: false, truncated: false },
            files: [],
          },
        };
      });
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const log = yield* readRemoteBranchCommitsIfRemote(
          { cwd: fixture.placeholder },
          { transport },
        );
        const preview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport },
        );
        if (response === "pinned") {
          expect(log?.commits.map((commit) => commit.sha)).toEqual([summaryHead]);
          expect(log?.truncated).toBe(false);
          expect(preview?.incomplete).toBeUndefined();
          expect(committedScopes).toEqual([
            { kind: "committed", base_commit: base, head_commit: summaryHead },
          ]);
        } else {
          expect(log?.commits.map((commit) => commit.sha)).toEqual(
            response === "moved" ? [] : pinnedPage.map((commit) => commit.hash),
          );
          expect(log?.truncated).toBe(true);
          expect(preview?.incomplete).toBe(true);
          expect(committedScopes).toEqual([]);
        }
        const branchLogRequests = [
          { head: undefined, skip: undefined },
          ...(response === "pinned" || response === "moved"
            ? [{ head: summaryHead, skip: undefined }]
            : []),
          ...(laterPage ? [{ head: summaryHead, skip: 100 }] : []),
        ];
        const previewRequests = [
          { head: undefined, skip: undefined },
          ...(response === "pinned" || response === "moved"
            ? [{ head: summaryHead, skip: undefined }]
            : []),
          ...(laterPage ? [{ head: summaryHead, skip: 100 }] : []),
        ];
        expect(requests).toEqual([...branchLogRequests, ...previewRequests]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "composes committed, uncommitted, reverted, untracked, rename-chain, EOF-newline, and ignoreWhitespace branch-range diffs",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      const headSha = "c".repeat(40);
      const mainSha = "d".repeat(40);
      const leakedUuid = "__WS_01234567-89ab-cdef-0123-456789abcdef__";

      const transport = makeMcpFetch((tool, args) => {
        if (tool === "read_git_log") {
          return {
            output: {
              head_commit: headSha,
              commits: [
                {
                  hash: headSha,
                  parents: [mainSha],
                  subject: "feat",
                  refs: ["HEAD", "feat/combined"],
                },
                { hash: mainSha, parents: [], subject: "main", refs: ["main"] },
              ],
              count: 2,
              truncated: false,
            },
          };
        }
        const scope = args.scope as { kind?: string } | undefined;
        const paths = Array.isArray(args.paths) ? (args.paths as string[]) : undefined;
        const isStatOnly = paths?.length === 1 && paths[0] === "__zxcz_stat_only__";
        if (scope?.kind === "committed") {
          const files = [
            {
              path: "only-committed.ts",
              old_path: null,
              status: "added",
              kind: "tracked",
              additions: 1,
              deletions: 0,
              hunks: [
                {
                  diff: `@@ -0,0 +1,1 @@\n+export const c = '${leakedUuid}';`,
                  header: "@@ -0,0 +1,1 @@",
                  truncated: false,
                },
              ],
            },
            {
              path: "shared.ts",
              old_path: "shared.ts",
              status: "modified",
              kind: "tracked",
              additions: 1,
              deletions: 0,
              hunks: [
                {
                  diff: "@@ -1 +1,2 @@\n base\n+from-commit",
                  header: "@@ -1 +1,2 @@",
                  truncated: false,
                },
              ],
            },
            {
              path: "reverted.ts",
              old_path: null,
              status: "added",
              kind: "tracked",
              additions: 1,
              deletions: 0,
              hunks: [
                {
                  diff: "@@ -0,0 +1,1 @@\n+reverted line",
                  header: "@@ -0,0 +1,1 @@",
                  truncated: false,
                },
              ],
            },
            {
              path: "ctrl.txt",
              old_path: "ctrl.txt",
              status: "modified",
              kind: "tracked",
              additions: 2,
              deletions: 2,
              hunks: [
                {
                  diff: "@@ -1,2 +1,2 @@\n-ab\n+a\vb\n-cd\n+c\fd",
                  header: "@@ -1,2 +1,2 @@",
                  truncated: false,
                },
              ],
            },
          ];
          return {
            output: {
              continuation: null,
              diff: { has_more: false, truncated: false, files: isStatOnly ? [] : files },
              files,
              summary: {
                branch: "feat/combined",
                head: { commit: headSha },
                non_git_project: false,
              },
            },
          };
        }
        const wtFiles = [
          {
            path: "shared.ts",
            old_path: "shared.ts",
            status: "modified",
            kind: "tracked",
            additions: 1,
            deletions: 0,
            hunks: [
              {
                diff: "@@ -1,2 +1,3 @@\n base\n from-commit\n+from-worktree",
                header: "@@ -1,2 +1,3 @@",
                truncated: false,
              },
            ],
          },
          {
            path: "reverted.ts",
            old_path: "reverted.ts",
            status: "deleted",
            kind: "tracked",
            additions: 0,
            deletions: 1,
            hunks: [
              {
                diff: "@@ -1,1 +0,0 @@\n-reverted line",
                header: "@@ -1,1 +0,0 @@",
                truncated: false,
              },
            ],
          },
          {
            path: "untracked.txt",
            old_path: null,
            status: "untracked",
            kind: "untracked",
            additions: 1,
            deletions: 0,
            hunks: [
              {
                diff: "@@ -0,0 +1,1 @@\n+hello 10.20.30.40",
                header: "@@ -0,0 +1,1 @@",
                truncated: false,
              },
            ],
          },
          {
            path: "ws-only.ts",
            old_path: "ws-only.ts",
            status: "modified",
            kind: "tracked",
            additions: 1,
            deletions: 1,
            hunks: [
              {
                diff: "@@ -1 +1 @@\n-const x = 1;\n+  const  x = 1;",
                header: "@@ -1 +1 @@",
                truncated: false,
              },
            ],
          },
        ];
        return {
          output: {
            continuation: null,
            diff: { has_more: false, truncated: false, files: isStatOnly ? [] : wtFiles },
            files: wtFiles,
            summary: { branch: "feat/combined", head: { commit: headSha }, non_git_project: false },
          },
        };
      });

      yield* Effect.gen(function* () {
        const preview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range", ignoreWhitespace: true },
          { transport },
        );
        const br = preview?.sources.find((s) => s.kind === "branch-range");
        expect(br?.files?.map((f) => f.path)).toEqual([
          "only-committed.ts",
          "shared.ts",
          "ctrl.txt",
          "untracked.txt",
        ]);
        expect(br?.diff).not.toContain(leakedUuid);
        expect(br?.diff).not.toContain("10.20.30.40");
        expect(br?.diff).not.toContain("reverted.ts");
        expect(br?.diff).not.toContain("ws-only.ts");
        expect(br?.diff).toContain("+a\vb");
        expect(br?.diff).toContain("+c\fd");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "fails closed for retired bindings, bad placeholder permissions, unreachable runner, outer MCP errors, non-Git workspaces, and missing zxcz-v1 capability",
  () =>
    Effect.gen(function* () {
      const retiredId = ProjectId.make("retired-id");
      const baseFixture = yield* makeRemoteFixture({
        projectRows: [{ projectId: retiredId, workspaceRoot: "/tmp/seattle-dev-retired" }],
      });
      yield* Effect.gen(function* () {
        expect(yield* readRemoteLocalStatusIfRemote("/tmp/some-native-repo")).toBeNull();

        let called = false;
        const retiredErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote("/tmp/seattle-dev-retired", {
            transport: async () => {
              called = true;
              throw new Error("should not reach transport");
            },
          }),
        );
        expect(retiredErr._tag).toBe("GitCommandError");
        expect(called).toBe(false);

        const offlineErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(baseFixture.placeholder, {
            transport: async () => {
              throw new Error("INTERNAL_TOKEN_OR_HOST_10.99.1.2");
            },
          }),
        );
        expect(offlineErr.detail).toBe("Failed to read sandboxed workspace Git status.");
        expect(offlineErr.cause).toBeUndefined();

        // Missing zxcz-v1 capability fails closed.
        const noCapErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(baseFixture.placeholder, {
            transport: async (_url, init) => {
              const req = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
              });
            },
          }),
        );
        expect(noCapErr._tag).toBe("GitCommandError");

        // Missing review_changes/read_workspace_changes fails closed.
        const missingToolErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(baseFixture.placeholder, {
            transport: makeMcpFetch(() => ({ output: {} }), ["read_files"]),
          }),
        );
        expect(missingToolErr._tag).toBe("GitCommandError");

        // Outer MCP error envelope fails closed.
        const outerErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(baseFixture.placeholder, {
            transport: makeMcpFetch(() => ({ output: {}, isError: true, success: false })),
          }),
        );
        expect(outerErr._tag).toBe("GitCommandError");

        // Non-Git workspace fallback reports isRepo: false cleanly.
        const nonGitTransport = makeMcpFetch((tool) =>
          tool === "review_changes"
            ? { output: {}, success: false, isError: true }
            : { output: { summary: { non_git_project: true } } },
        );
        const nonGitStatus = yield* readRemoteLocalStatusIfRemote(baseFixture.placeholder, {
          transport: nonGitTransport,
        });
        expect(nonGitStatus).toEqual({
          isRepo: false,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: null,
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          remoteRefsSupported: false,
        });
        const nonGitCommits = yield* readRemoteBranchCommitsIfRemote(
          { cwd: baseFixture.placeholder },
          { transport: nonGitTransport },
        );
        expect(nonGitCommits).toEqual({ commits: [], truncated: false });
      }).pipe(Effect.provide(baseFixture.layer));

      const writableFixture = yield* makeRemoteFixture({ placeholderMode: 0o755 });
      yield* Effect.gen(function* () {
        const permErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(writableFixture.placeholder, {
            transport: makeMcpFetch(() => ({ output: {} })),
          }),
        );
        expect(permErr._tag).toBe("GitCommandError");
      }).pipe(Effect.provide(writableFixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

for (const stop of ["interruption", "deadline"] as const) {
  effectIt.effect(`stops remote diff paging on ${stop}`, () => {
    const deadline = new AbortController();
    return Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          deadline.abort();
          timeout.mockRestore();
        }),
      );
      const secondPage = yield* Deferred.make<AbortSignal>();
      const bodyCancelled = yield* Deferred.make<void>();
      const baseFetch = makeMcpFetch(() => ({
        output: {
          continuation: "next",
          diff: { has_more: true, truncated: false, files: [] },
          files: [],
          summary: { branch: "main", non_git_project: false },
        },
      }));
      const signals = new Set<AbortSignal>();
      let requests = 0;
      const transport: typeof fetch = async (url, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error("Expected an MCP request signal.");
        signals.add(signal);
        requests += 1;
        if (requests !== 5) return baseFetch(url, init);
        return new Response(
          new ReadableStream<Uint8Array>({
            pull: () => {
              Deferred.doneUnsafe(secondPage, Effect.succeed(signal));
            },
            cancel: () => {
              Deferred.doneUnsafe(bodyCancelled, Effect.void);
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      };
      const preview = yield* readRemoteDiffPreviewIfRemote(
        { cwd: fixture.placeholder, sourceKind: "working-tree" },
        { transport },
      ).pipe(Effect.provide(fixture.layer), Effect.forkScoped);
      const signal = yield* Deferred.await(secondPage);
      if (stop === "interruption") {
        yield* Fiber.interrupt(preview);
        expect(signal.aborted).toBe(true);
      } else {
        expect(timeout).toHaveBeenCalledExactlyOnceWith(20_000);
        expect(signals.size).toBe(1);
        deadline.abort();
        const error = yield* Fiber.join(preview).pipe(Effect.flip);
        expect(error._tag).toBe("GitCommandError");
      }
      yield* Deferred.await(bodyCancelled);
      expect(requests).toBe(5);
    }).pipe(Effect.provide(NodeServices.layer));
  });
}

effectIt.effect(
  "pools verified read-only MCP sessions with singleflight init, token isolation, and retry-once eviction",
  () =>
    Effect.gen(function* () {
      let initCount = 0;
      let toolsListCount = 0;
      let failNextToolCallWith404 = false;
      const seenTokens = new Set<string>();
      const initStarted = yield* Deferred.make<void>();
      const releaseInit = Promise.withResolvers<void>();
      const transport: typeof fetch = async (_url, init) => {
        const headers = new Headers(init?.headers);
        seenTokens.add(headers.get("authorization") ?? "");
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (req.method === "initialize") {
          initCount += 1;
          if (initCount === 1) {
            Deferred.doneUnsafe(initStarted, Effect.void);
            await releaseInit.promise;
          }
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {
                  tools: {},
                  experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: initCount } },
                },
              },
            },
            { headers: { "mcp-session-id": `sess-${initCount}` } },
          );
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          toolsListCount += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              tools: DEFAULT_RAW_TOOLS.map((name) => ({
                name,
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              })),
            },
          });
        }
        if (failNextToolCallWith404) {
          failNextToolCallWith404 = false;
          return new Response("session expired", { status: 404 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            structuredContent: {
              success: true,
              output: {
                branch: "main",
                head: { commit: "1".repeat(40) },
                clean: true,
                non_git_project: false,
                files_truncated: false,
                files: [],
              },
              error: null,
            },
            content: [{ type: "text", text: "ok" }],
          },
        });
      };

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const firstFiber = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
          enableSessionPool: true,
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(initStarted);
        const secondFiber = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
          enableSessionPool: true,
        }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        releaseInit.resolve();
        const [first, second] = yield* Effect.all([
          Fiber.join(firstFiber),
          Fiber.join(secondFiber),
        ]);
        expect(first?.refName).toBe("main");
        expect(second?.refName).toBe("main");
        expect(initCount).toBe(1);
        expect(toolsListCount).toBe(1);

        const third = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
          enableSessionPool: true,
        });
        expect(third?.isRepo).toBe(true);
        expect(initCount).toBe(1);

        failNextToolCallWith404 = true;
        const fourth = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
          enableSessionPool: true,
        });
        expect(fourth?.refName).toBe("main");
        expect(initCount).toBe(2);
        expect(toolsListCount).toBe(2);
      }).pipe(Effect.provide(fixture.layer));

      const rotated = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const p = yield* Path.Path;
        const tokenPath = p.join(
          p.dirname(p.dirname(rotated.placeholder)),
          "userdata",
          "secrets",
          "workspace-proj-remote-1.token",
        );
        yield* fs.writeFileString(tokenPath, "tok-rotated-secret\n");
        yield* fs.chmod(tokenPath, 0o600);
        const res = yield* readRemoteLocalStatusIfRemote(rotated.placeholder, {
          transport,
          enableSessionPool: true,
        });
        expect(res?.refName).toBe("main");
        expect(initCount).toBe(3);
        expect(seenTokens.size).toBe(2);
      }).pipe(Effect.provide(rotated.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "uses read_workspace_changes fast path when clean and falls back to review_changes when dirty lacks line stats",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      let dirty = false;
      const transport = makeMcpFetch((tool) => {
        calls.push(tool);
        if (tool === "read_workspace_changes") {
          return {
            output: dirty
              ? {
                  branch: "feat/fast",
                  head: { commit: "2".repeat(40) },
                  clean: false,
                  non_git_project: false,
                  files_truncated: false,
                  files: [{ path: "a.ts", status: "modified" }],
                }
              : {
                  branch: "main",
                  head: { commit: "1".repeat(40) },
                  clean: true,
                  non_git_project: false,
                  files_truncated: false,
                  files: [],
                },
          };
        }
        expect(tool).toBe("review_changes");
        return {
          output: {
            summary: {
              branch: "feat/fast",
              head: { commit: "2".repeat(40) },
              non_git_project: false,
            },
            diff: { files: [], has_more: false, truncated: false },
            files: [{ path: "a.ts", additions: 4, deletions: 1 }],
          },
        };
      });

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const cleanStatus = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
        });
        expect(cleanStatus?.refName).toBe("main");
        expect(cleanStatus?.hasWorkingTreeChanges).toBe(false);
        expect(calls).toEqual(["read_workspace_changes"]);

        calls.length = 0;
        dirty = true;
        const dirtyStatus = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
        });
        expect(dirtyStatus?.refName).toBe("feat/fast");
        expect(dirtyStatus?.workingTree).toEqual({
          files: [{ path: "a.ts", insertions: 4, deletions: 1 }],
          insertions: 4,
          deletions: 1,
        });
        expect(calls).toEqual(["read_workspace_changes", "review_changes"]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "runs read_workspace_changes and page-0 read_git_log in parallel for getBranchCommits and skips duplicate log calls when head matches",
  () =>
    Effect.gen(function* () {
      const headSha = "3".repeat(40);
      const mainSha = "4".repeat(40);
      let logCalls = 0;
      const transport = makeMcpFetch((tool) => {
        if (tool === "read_workspace_changes") {
          return {
            output: {
              branch: "feat/parallel",
              head: { commit: headSha },
              clean: true,
              non_git_project: false,
              files_truncated: false,
              files: [],
            },
          };
        }
        if (tool === "read_git_log") {
          logCalls += 1;
          return {
            output: {
              head_commit: headSha,
              commits: [
                {
                  hash: headSha,
                  parents: [mainSha],
                  subject: "feat",
                  refs: ["HEAD -> feat/parallel"],
                },
                { hash: mainSha, parents: [], subject: "base", refs: ["main"] },
              ],
              truncated: false,
            },
          };
        }
        throw new Error(`Unexpected tool call: ${tool}`);
      });

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const commits = yield* readRemoteBranchCommitsIfRemote(
          { cwd: fixture.placeholder },
          { transport },
        );
        expect(commits?.commits.map((c) => c.sha)).toEqual([headSha]);
        expect(logCalls).toBe(1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "isolates aborted singleflight callers, suppresses unhandled init rejections, isolates transport buckets, and evicts oldest lastUsedAt",
  () =>
    Effect.gen(function* () {
      const initStarted = yield* Deferred.make<void>();
      const releaseInit = Promise.withResolvers<void>();
      let initCount = 0;
      const transportA: typeof fetch = async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
        if (req.method === "initialize") {
          initCount += 1;
          if (initCount === 1) {
            Deferred.doneUnsafe(initStarted, Effect.void);
            await releaseInit.promise;
          }
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {
                  tools: {},
                  experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: initCount } },
                },
              },
            },
            { headers: { "mcp-session-id": `sess-a-${initCount}` } },
          );
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              tools: DEFAULT_RAW_TOOLS.map((name) => ({
                name,
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              })),
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            structuredContent: {
              success: true,
              output: {
                branch: "main",
                head: { commit: "1".repeat(40) },
                clean: true,
                non_git_project: false,
                files_truncated: false,
                files: [],
              },
              error: null,
            },
            content: [{ type: "text", text: "ok" }],
          },
        });
      };

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const firstFiber = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: transportA,
          enableSessionPool: true,
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(initStarted);
        const secondFiber = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: transportA,
          enableSessionPool: true,
        }).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(firstFiber);
        releaseInit.resolve();
        const second = yield* Fiber.join(secondFiber);
        expect(second?.refName).toBe("main");
        expect(initCount).toBe(1);

        // Separate transport function uses an independent WeakMap session bucket.
        let initCountB = 0;
        const transportB: typeof fetch = async (url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as { method: string };
          if (req.method === "initialize") initCountB += 1;
          return transportA(url, init);
        };
        const resB = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: transportB,
          enableSessionPool: true,
        });
        expect(resB?.refName).toBe("main");
        expect(initCountB).toBe(1);
        expect(initCount).toBe(2);
      }).pipe(Effect.provide(fixture.layer));

      // Background singleflight init failure after caller interrupt must not raise unhandledRejection.
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        const failInitStarted = yield* Deferred.make<void>();
        const releaseFailInit = Promise.withResolvers<void>();
        const failingTransport: typeof fetch = async () => {
          Deferred.doneUnsafe(failInitStarted, Effect.void);
          await releaseFailInit.promise;
          return new Response("boom", { status: 503 });
        };
        const failFixture = yield* makeRemoteFixture();
        const failFiber = yield* readRemoteLocalStatusIfRemote(failFixture.placeholder, {
          transport: failingTransport,
          enableSessionPool: true,
        }).pipe(Effect.provide(failFixture.layer), Effect.forkScoped);
        yield* Deferred.await(failInitStarted);
        yield* Fiber.interrupt(failFiber);
        releaseFailInit.reject(new Error("socket reset"));
        yield* Effect.yieldNow;
        yield* Effect.promise(() => Promise.resolve());
        expect(unhandled).toHaveLength(0);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }

      // Pool max-size (16) evicts oldest lastUsedAt rather than stale insertion order.
      let nowMs = 1_000;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
      try {
        const poolInits: string[] = [];
        const lruTransport: typeof fetch = async (_url, init) => {
          const headers = new Headers(init?.headers);
          const token = headers.get("authorization") ?? "";
          const req = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
          if (req.method === "initialize") {
            poolInits.push(token);
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
                  },
                },
              },
              { headers: { "mcp-session-id": `sess-${poolInits.length}` } },
            );
          }
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                tools: DEFAULT_RAW_TOOLS.map((name) => ({
                  name,
                  inputSchema: { type: "object", properties: { project: { type: "string" } } },
                })),
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  branch: "main",
                  head: { commit: "1".repeat(40) },
                  clean: true,
                  non_git_project: false,
                  files_truncated: false,
                  files: [],
                },
                error: null,
              },
              content: [{ type: "text", text: "ok" }],
            },
          });
        };

        const lruFixture = yield* makeRemoteFixture();
        const fs = yield* FileSystem.FileSystem;
        const p = yield* Path.Path;
        const tokenPath = p.join(
          p.dirname(p.dirname(lruFixture.placeholder)),
          "userdata",
          "secrets",
          "workspace-proj-remote-1.token",
        );
        const runWithToken = (tok: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(tokenPath, `${tok}\n`);
            yield* fs.chmod(tokenPath, 0o600);
            return yield* readRemoteLocalStatusIfRemote(lruFixture.placeholder, {
              transport: lruTransport,
              enableSessionPool: true,
            }).pipe(Effect.provide(lruFixture.layer));
          });

        for (let i = 0; i < 16; i += 1) {
          nowMs += 10;
          yield* runWithToken(`tok-${i}`);
        }
        // Touch tok-0 so tok-1 becomes the oldest lastUsedAt.
        nowMs += 10;
        yield* runWithToken("tok-0");
        // Inserting tok-16 must evict tok-1 while retaining tok-0.
        nowMs += 10;
        yield* runWithToken("tok-16");
        expect(poolInits).toHaveLength(17);

        nowMs += 10;
        yield* runWithToken("tok-0");
        expect(poolInits).toHaveLength(17);

        nowMs += 10;
        yield* runWithToken("tok-1");
        expect(poolInits).toHaveLength(18);
      } finally {
        nowSpy.mockRestore();
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "retries newly created sessions once on 404, skips retry on 403/readFiles tool errors, and rethrows review_changes transport errors",
  () =>
    Effect.gen(function* () {
      const makeSessionTransport = (
        onTool: (
          tool: string,
          callIndex: number,
        ) => Response | { readonly output: Record<string, unknown>; readonly success?: boolean },
        rawTools = DEFAULT_RAW_TOOLS,
      ) => {
        let initCount = 0;
        let toolCallCount = 0;
        const transport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method: string;
            params?: { name?: string };
          };
          if (req.method === "initialize") {
            initCount += 1;
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: {
                      zxcz: { surface: "zxcz-v1", current_admission_seq: initCount },
                    },
                  },
                },
              },
              { headers: { "mcp-session-id": `sess-${initCount}` } },
            );
          }
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                tools: rawTools.map((name) => ({
                  name,
                  inputSchema: { type: "object", properties: { project: { type: "string" } } },
                })),
              },
            });
          }
          toolCallCount += 1;
          const out = onTool(req.params?.name ?? "", toolCallCount);
          if (out instanceof Response) return out;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: {
                success: out.success ?? true,
                output: out.output,
                error: out.success === false ? "tool failed" : null,
              },
              content: [{ type: "text", text: "ok" }],
            },
          });
        };
        return {
          transport,
          getInitCount: () => initCount,
          getToolCallCount: () => toolCallCount,
        };
      };

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        // 1. Newly created session (reused === false) hitting HTTP 404 on first tool call retries once.
        const fresh404 = makeSessionTransport((_tool, callIndex) =>
          callIndex === 1
            ? new Response("missing session", { status: 404 })
            : {
                output: {
                  branch: "main",
                  head: { commit: "1".repeat(40) },
                  clean: true,
                  non_git_project: false,
                  files_truncated: false,
                  files: [],
                },
              },
        );
        const recovered = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: fresh404.transport,
          enableSessionPool: true,
        });
        expect(recovered?.refName).toBe("main");
        expect(fresh404.getInitCount()).toBe(2);
        expect(fresh404.getToolCallCount()).toBe(2);

        // 2. HTTP 403 is non-evictable and must not retry.
        const forbidden = makeSessionTransport(() => new Response("forbidden", { status: 403 }));
        const forbiddenErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport: forbidden.transport,
            enableSessionPool: true,
          }),
        );
        expect(forbiddenErr._tag).toBe("GitCommandError");
        expect(forbidden.getInitCount()).toBe(1);
        expect(forbidden.getToolCallCount()).toBe(1);

        // 3. Tool-level read_files failure does not trigger eviction or retry.
        const readFilesFail = makeSessionTransport(() => ({
          success: false,
          output: { items: [] },
        }));
        const readErr = yield* Effect.flip(
          readRemoteDiffFileContentsIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              changeType: "new",
              baseRef: null,
              headRef: "HEAD",
              oldPath: "a.ts",
              newPath: "a.ts",
            },
            { transport: readFilesFail.transport, enableSessionPool: true },
          ),
        );
        expect(readErr._tag).toBe("GitCommandError");
        expect(readFilesFail.getInitCount()).toBe(1);
        expect(readFilesFail.getToolCallCount()).toBe(1);

        // 4. readLocalStatus rethrows review_changes HTTP 404 (recovers via retry) and 503 (fails closed)
        // even when read_workspace_changes returned dirty files without line stats.
        const dirtyNoStats = {
          output: {
            branch: "feat/dirty",
            head: { commit: "2".repeat(40) },
            clean: false,
            non_git_project: false,
            files_truncated: false,
            files: [{ path: "a.ts", status: "modified" }],
          },
        };
        const status404 = makeSessionTransport((tool, idx) => {
          if (tool === "read_workspace_changes") return dirtyNoStats;
          if (idx === 2) return new Response("expired", { status: 404 });
          return {
            output: {
              summary: { branch: "feat/dirty", non_git_project: false },
              diff: { files: [], has_more: false, truncated: false },
              files: [{ path: "a.ts", additions: 2, deletions: 1 }],
            },
          };
        });
        const statusAfterRetry = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: status404.transport,
          enableSessionPool: true,
        });
        expect(statusAfterRetry?.workingTree).toEqual({
          files: [{ path: "a.ts", insertions: 2, deletions: 1 }],
          insertions: 2,
          deletions: 1,
        });
        expect(status404.getInitCount()).toBe(2);

        const status503 = makeSessionTransport((tool) =>
          tool === "read_workspace_changes"
            ? dirtyNoStats
            : new Response("unavailable", { status: 503 }),
        );
        const status503Err = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport: status503.transport,
            enableSessionPool: true,
          }),
        );
        expect(status503Err._tag).toBe("GitCommandError");
        expect(status503.getInitCount()).toBe(2);

        // 5. getBranchCommits without read_workspace_changes rethrows review_changes transport errors.
        const commits503 = makeSessionTransport(
          () => new Response("unavailable", { status: 503 }),
          ["review_changes", "read_git_log"],
        );
        const commits503Err = yield* Effect.flip(
          readRemoteBranchCommitsIfRemote(
            { cwd: fixture.placeholder },
            { transport: commits503.transport, enableSessionPool: true },
          ),
        );
        expect(commits503Err._tag).toBe("GitCommandError");
        expect(commits503.getInitCount()).toBe(2);

        // 6. Selected-commit diffPreview rethrows read_git_log transport errors even when review_changes succeeds.
        const commitSha = "1".repeat(40);
        const commitLog503 = makeSessionTransport((tool) =>
          tool === "read_git_log"
            ? new Response("unavailable", { status: 503 })
            : {
                output: {
                  summary: {
                    head: { commit: commitSha },
                    non_git_project: false,
                    snapshot_source: {
                      kind: "commit",
                      requested_head: commitSha,
                      requested_base: "2".repeat(40),
                      merge_base: "2".repeat(40),
                      head_commit: commitSha,
                    },
                  },
                  diff: { files: [], has_more: false, truncated: false },
                  files: [],
                },
              },
        );
        const commitLog503Err = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, commitSha },
            { transport: commitLog503.transport, enableSessionPool: true },
          ),
        );
        expect(commitLog503Err._tag).toBe("GitCommandError");
        expect(commitLog503.getInitCount()).toBe(2);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "uses initialize supported_tools fast-path to skip tools/list, sends advisory project header, and falls back when absent",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const fastMethods: Array<{
          readonly method: string;
          readonly projectHeader: string | null;
        }> = [];
        const fastTransport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body)) as {
            readonly id?: number;
            readonly method: string;
            readonly params?: { readonly name?: string };
          };
          const headers = new Headers(init?.headers);
          expect(headers.get("x-webcodex-mcp-project")).toBeNull();
          fastMethods.push({
            method: req.method,
            projectHeader: headers.get("x-zxcz-mcp-project"),
          });
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: {
                      zxcz: {
                        surface: "zxcz-v1",
                        protocol_version: "1.1",
                        current_admission_seq: 5,
                        metadata_source: "runner",
                        os: "linux",
                        arch: "x86_64",
                        max_output_bytes: 262144,
                        supported_tools: ["read_workspace_changes", "review_changes"],
                        git_snapshot: false,
                        multi_repo: false,
                      },
                    },
                  },
                },
              },
              { headers: { "mcp-session-id": "sess-fast-1" } },
            );
          }
          if (req.method === "tools/list") {
            throw new Error("tools/list should be skipped when supported_tools is advertised");
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  summary: { branch: "main", non_git_project: false },
                  files: [],
                },
              },
              content: [{ type: "text", text: "ok" }],
            },
          });
        };

        const status = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: fastTransport,
          enableSessionPool: true,
        });
        expect(status?.refName).toBe("main");
        const caps = yield* readRemoteCapabilitiesIfRemote(fixture.placeholder, {
          transport: fastTransport,
          enableSessionPool: true,
        });
        expect(caps?.usedSupportedToolsFastPath).toBe(true);
        expect(caps?.capabilities.protocolVersion).toBe("1.1");
        expect(caps?.capabilities.metadataSource).toBe("runner");
        expect(caps?.capabilities.maxOutputBytes).toBe(262144);
        expect(caps?.capabilities.gitSnapshot).toBe(false);
        expect(caps?.capabilities.multiRepo).toBe(false);
        // Mutating the returned supportedTools Set must not corrupt the pooled session's rawTools.
        (caps?.capabilities.supportedTools as Set<string> | undefined)?.clear();
        const statusAfterMutation = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: fastTransport,
          enableSessionPool: true,
        });
        expect(statusAfterMutation?.refName).toBe("main");
        // Advisory project header sent ONLY on initialize, never on subsequent requests.
        expect(fastMethods.map((m) => m.method)).toEqual([
          "initialize",
          "notifications/initialized",
          "tools/call",
          "tools/call",
        ]);
        expect(fastMethods[0]?.projectHeader).toBe(binding.remoteProject);
        expect(fastMethods[1]?.projectHeader).toBeNull();
        expect(fastMethods[2]?.projectHeader).toBeNull();
        expect(fastMethods[3]?.projectHeader).toBeNull();

        // Fallback to tools/list when supported_tools is absent (v0.6.0 runner).
        const legacyMethods: string[] = [];
        const legacyTransport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body)) as {
            readonly id?: number;
            readonly method: string;
          };
          legacyMethods.push(req.method);
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {
                  tools: {},
                  experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 0 } },
                },
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: [{ name: "read_workspace_changes" }] },
          });
        };
        const legacyCaps = yield* readRemoteCapabilitiesIfRemote(fixture.placeholder, {
          transport: legacyTransport,
          enableSessionPool: true,
        });
        expect(legacyCaps?.usedSupportedToolsFastPath).toBe(false);
        expect(legacyMethods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "parallelizes workspace review_changes and read_git_log in diffPreview and preserves transport errors before nonGitProject",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const headSha = "a".repeat(40);
        const baseSha = "b".repeat(40);
        let inFlight = 0;
        let maxInFlight = 0;
        let releaseBarrier!: () => void;
        const bothStarted = new Promise<void>((resolve) => {
          releaseBarrier = resolve;
        });

        const parallelTransport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body)) as {
            readonly id?: number;
            readonly method: string;
            readonly params?: {
              readonly name?: string;
              readonly arguments?: Record<string, unknown>;
            };
          };
          if (req.method === "notifications/initialized")
            return new Response(null, { status: 202 });
          if (req.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {
                  tools: {},
                  experimental: {
                    zxcz: {
                      surface: "zxcz-v1",
                      current_admission_seq: 1,
                      supported_tools: ["review_changes", "read_git_log"],
                    },
                  },
                },
              },
            });
          }
          const tool = req.params?.name;
          const scopeKind = (req.params?.arguments?.scope as { kind?: string } | undefined)?.kind;
          if ((tool === "review_changes" && scopeKind === "workspace") || tool === "read_git_log") {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            if (inFlight >= 2) releaseBarrier();
            await bothStarted;
            inFlight -= 1;
          }
          if (tool === "read_git_log") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                structuredContent: {
                  success: true,
                  output: {
                    head_commit: headSha,
                    commits: [
                      {
                        hash: headSha,
                        parents: [baseSha],
                        subject: "feat",
                        author_date: "2026-01-01T00:00:00Z",
                        refs: ["HEAD -> feat"],
                      },
                      {
                        hash: baseSha,
                        parents: [],
                        subject: "main",
                        author_date: "2026-01-01T00:00:00Z",
                        refs: ["main"],
                      },
                    ],
                    truncated: false,
                  },
                },
                content: [{ type: "text", text: "ok" }],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  summary: { branch: "feat", head: { commit: headSha }, non_git_project: false },
                  diff: { files: [], has_more: false, truncated: false },
                  files: [],
                },
              },
              content: [{ type: "text", text: "ok" }],
            },
          });
        };

        const preview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport: parallelTransport, enableSessionPool: true },
        );
        expect(maxInFlight).toBe(2);
        expect(preview?.sources).toHaveLength(1);
        expect(preview?.sources[0]?.mergeBase).toBe(baseSha);

        // Transport error on speculative read_git_log must still surface and trigger session retry even when workspace reports non_git_project.
        let initCalls = 0;
        let logCalls = 0;
        const nonGitTransportError: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body)) as {
            readonly id?: number;
            readonly method: string;
            readonly params?: { readonly name?: string };
          };
          if (req.method === "notifications/initialized")
            return new Response(null, { status: 202 });
          if (req.method === "initialize") {
            initCalls += 1;
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: {
                      zxcz: {
                        surface: "zxcz-v1",
                        current_admission_seq: 1,
                        supported_tools: ["review_changes", "read_git_log"],
                      },
                    },
                  },
                },
              },
              { headers: { "mcp-session-id": `sess-ng-${initCalls}` } },
            );
          }
          if (req.params?.name === "read_git_log") {
            logCalls += 1;
            if (logCalls === 1) {
              return new Response("session expired", { status: 404 });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                structuredContent: {
                  success: false,
                  output: { error_kind: "not_a_git_repo" },
                },
                content: [{ type: "text", text: "not a git repo" }],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  summary: { non_git_project: true },
                  diff: { files: [], has_more: false, truncated: false },
                  files: [],
                },
              },
              content: [{ type: "text", text: "ok" }],
            },
          });
        };

        const nonGitPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport: nonGitTransportError, enableSessionPool: true },
        );
        expect(initCalls).toBe(2);
        expect(nonGitPreview?.sources).toEqual([]);

        // Non-Git workspace where read_git_log returns a success envelope without commits must still return empty sources.
        const nonGitShapePreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          {
            transport: makeMcpFetch(() => ({
              output: {
                summary: { non_git_project: true },
                diff: { files: [], has_more: false, truncated: false },
                files: [],
              },
            })),
          },
        );
        expect(nonGitShapePreview?.sources).toEqual([]);

        // Generic parser/shape error on read_git_log in a real Git repo must fail closed (not be swallowed).
        const badLogShapeTransport = makeMcpFetch((tool) =>
          tool === "read_git_log"
            ? { output: { unexpected: true } }
            : {
                output: {
                  summary: { branch: "feat", head: { commit: headSha }, non_git_project: false },
                  diff: { files: [], has_more: false, truncated: false },
                  files: [],
                },
              },
        );
        const badLogCommitErr = yield* Effect.flip(
          readRemoteBranchCommitsIfRemote(
            { cwd: fixture.placeholder },
            { transport: badLogShapeTransport },
          ),
        );
        expect(badLogCommitErr._tag).toBe("GitCommandError");
        const badLogPreviewErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, sourceKind: "branch-range" },
            { transport: badLogShapeTransport },
          ),
        );
        expect(badLogPreviewErr._tag).toBe("GitCommandError");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "caches read-only Git snapshots with single-flight abort isolation, write-overlap retry, key separation, and invalidation",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        let statusCalls = 0;
        let currentBranch = "main";
        let gateNextStatus: (() => void) | undefined;
        let nextStatusGate: Promise<void> | undefined;
        let statusEntered: (() => void) | undefined;

        const cacheTransport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body)) as {
            readonly id?: number;
            readonly method: string;
            readonly params?: { readonly name?: string };
          };
          if (req.method === "notifications/initialized")
            return new Response(null, { status: 202 });
          if (req.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: {
                      zxcz: {
                        surface: "zxcz-v1",
                        current_admission_seq: 1,
                        supported_tools: [
                          "read_workspace_changes",
                          "list_project_files",
                          "edit_project_files",
                          "list_jobs",
                          "fence_execution_requests",
                        ],
                      },
                    },
                  },
                },
              },
              { headers: { "mcp-session-id": "sess-cache-1" } },
            );
          }
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                tools: [
                  "list_project_files",
                  "edit_project_files",
                  "list_jobs",
                  "fence_execution_requests",
                ].map((name) => ({
                  name,
                  inputSchema: { type: "object", properties: { project: { type: "string" } } },
                })),
              },
            });
          }
          if (req.params?.name === "edit_project_files") {
            currentBranch = "after-edit";
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                structuredContent: { success: true, output: { ok: true } },
                content: [{ type: "text", text: "ok" }],
              },
            });
          }
          if (req.params?.name === "list_project_files") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                structuredContent: { success: true, output: { entries: [] } },
                content: [{ type: "text", text: "ok" }],
              },
            });
          }
          statusCalls += 1;
          const observedBranch = currentBranch;
          statusEntered?.();
          if (nextStatusGate) {
            const gate = nextStatusGate;
            nextStatusGate = undefined;
            await gate;
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  summary: { branch: observedBranch, non_git_project: false },
                  files: [],
                },
              },
              content: [{ type: "text", text: "ok" }],
            },
          });
        };

        // 1. Cache hit + frozen snapshot.
        const first = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: cacheTransport,
          enableSessionPool: true,
          enableReadCache: true,
        });
        const second = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: cacheTransport,
          enableSessionPool: true,
          enableReadCache: true,
        });
        expect(first?.refName).toBe("main");
        expect(second?.refName).toBe("main");
        expect(statusCalls).toBe(1);
        expect(Object.isFrozen(first)).toBe(true);

        // 2. Single-flight coalescing + caller abort isolation: aborting fiber 1 must not abort fiber 2.
        invalidateRemoteGitCacheForProject(
          cacheTransport,
          binding.mcpEndpoint,
          binding.remoteProject,
        );
        nextStatusGate = new Promise<void>((resolve) => {
          gateNextStatus = resolve;
        });
        const enteredPromise = new Promise<void>((resolve) => {
          statusEntered = resolve;
        });
        const fiber1 = yield* Effect.forkChild(
          readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport: cacheTransport,
            enableSessionPool: true,
            enableReadCache: true,
          }),
        );
        const fiber2 = yield* Effect.forkChild(
          readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport: cacheTransport,
            enableSessionPool: true,
            enableReadCache: true,
          }),
        );
        yield* Effect.promise(() => enteredPromise);
        yield* Fiber.interrupt(fiber1);
        gateNextStatus!();
        const res2 = yield* Fiber.join(fiber2);
        expect(res2?.refName).toBe("main");
        expect(statusCalls).toBe(2);

        // 3. Write-overlap stale-response protection: read started before write retries once and returns post-write data.
        invalidateRemoteGitCacheForProject(
          cacheTransport,
          binding.mcpEndpoint,
          binding.remoteProject,
        );
        nextStatusGate = new Promise<void>((resolve) => {
          gateNextStatus = resolve;
        });
        const enteredBeforeWrite = new Promise<void>((resolve) => {
          statusEntered = resolve;
        });
        const proxy = yield* Effect.promise(() =>
          connectWorkspace(binding, "test-secret-token", cacheTransport),
        );
        try {
          const readFiber = yield* Effect.forkChild(
            readRemoteLocalStatusIfRemote(fixture.placeholder, {
              transport: cacheTransport,
              enableSessionPool: true,
              enableReadCache: true,
            }),
          );
          yield* Effect.promise(() => enteredBeforeWrite);
          yield* Effect.promise(() =>
            proxy.handle({
              method: "tools/call",
              params: {
                name: "edit_project_files",
                arguments: {
                  changes: [{ path: "a.ts", edits: [{ old_text: "a", new_text: "b" }] }],
                },
              },
            }),
          );
          gateNextStatus!();
          const postWriteStatus = yield* Fiber.join(readFiber);
          expect(postWriteStatus?.refName).toBe("after-edit");
          expect(statusCalls).toBe(4);
        } finally {
          proxy.close();
        }

        // 4. invalidateRemoteGitCacheForCwd busts default-bucket cache cleanly without throwing on native paths.
        yield* invalidateRemoteGitCacheForCwd("/not/a/remote/path");
        yield* invalidateRemoteGitCacheForCwd(fixture.placeholder);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "separates diffPreview cache keys for sentinel-like baseRef, trackedOnly, completionToken, and file.previousPath",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        let calls = 0;
        const transport = makeMcpFetch((tool) => {
          if (tool === "read_git_log") {
            return {
              output: {
                head_commit: "a".repeat(40),
                commits: [
                  {
                    hash: "a".repeat(40),
                    parents: [],
                    subject: "feat",
                    author_date: "2026-01-01T00:00:00Z",
                    refs: ["HEAD -> feat", "__u"],
                  },
                ],
                truncated: false,
              },
            };
          }
          calls += 1;
          return {
            output: {
              summary: { branch: "feat", head: { commit: "a".repeat(40) }, non_git_project: false },
              diff: { files: [], has_more: false, truncated: false },
              files: [],
            },
          };
        });

        yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree" },
          { transport, enableReadCache: true },
        );
        yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree", baseRef: "__u" },
          { transport, enableReadCache: true },
        );
        yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree", trackedOnly: true },
          { transport, enableReadCache: true },
        );
        yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree", completionToken: "tok-1" },
          { transport, enableReadCache: true },
        );
        const validSnapCompletionToken = `h@snap:${Buffer.from(
          JSON.stringify([null, null, null, null, "a".repeat(40), null, null, "feat"]),
          "utf8",
        ).toString("base64url")}`;
        yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            completionToken: validSnapCompletionToken,
            file: { path: "b.ts", previousPath: "a.ts", sourceKind: "working-tree" },
          },
          { transport, enableReadCache: true },
        );
        yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            completionToken: validSnapCompletionToken,
            file: { path: "b.ts", previousPath: null, sourceKind: "working-tree" },
          },
          { transport, enableReadCache: true },
        );
        expect(calls).toBe(6);

        // Repeat first request -> cache hit (calls stays 6).
        yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree" },
          { transport, enableReadCache: true },
        );
        expect(calls).toBe(6);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("validateRemoteSubRepoPath enforces strict POSIX relative path bounds", () => {
  expect(validateRemoteSubRepoPath("frontend")).toBe("frontend");
  expect(validateRemoteSubRepoPath("packages/web/")).toBe("packages/web");
  expect(validateRemoteSubRepoPath("a/b/c/d/e/f/g/h")).toBe("a/b/c/d/e/f/g/h");
  for (const bad of [
    "",
    "   ",
    "/",
    "/etc",
    "../escape",
    "a/../b",
    ".",
    "./a",
    ".git",
    ".GIT",
    "packages/.Git",
    "a\\b",
    "C:foo",
    "foo:bar",
    "bad\nname",
    "a/b/c/d/e/f/g/h/i",
    "x".repeat(257),
    "é".repeat(129),
  ]) {
    expect(validateRemoteSubRepoPath(bad), JSON.stringify(bad)).toBeNull();
  }
});

effectIt.effect(
  "inspectRemoteWorkspaceCwd keeps allowSubRepo opt-in and rejects raw traversal segments before resolve",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const subCwd = `${fixture.placeholder}/frontend`;
        // Default allowSubRepo=false rejects sub-repo paths.
        const rejectedDefault = yield* inspectRemoteWorkspaceCwd(subCwd);
        expect(rejectedDefault.kind).toBe("remote-invalid");

        // Opt-in allowSubRepo=true accepts clean sub-repo path and splits subRepo cleanly.
        const allowed = yield* inspectRemoteWorkspaceCwd(subCwd, undefined, { allowSubRepo: true });
        expect(allowed).toMatchObject({
          kind: "remote-valid",
          cwd: fixture.placeholder,
          subRepo: "frontend",
        });

        // Pre-resolve traversal segments (`..`, `.`, `.GIT`) must still fail closed even when allowSubRepo=true.
        for (const bad of [
          `${fixture.placeholder}/a/../frontend`,
          `${fixture.placeholder}/./frontend`,
          `${fixture.placeholder}/.GIT`,
          `${fixture.placeholder}/frontend\\sub`,
        ]) {
          const res = yield* inspectRemoteWorkspaceCwd(bad, undefined, { allowSubRepo: true });
          expect(res.kind, bad).toBe("remote-invalid");
        }
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

function makeMockMcpTransport(
  onToolCall: (name: string, args: Record<string, unknown>) => Record<string, unknown>,
  options?: {
    readonly rawTools?: ReadonlyArray<string>;
    readonly initCapabilities?: Record<string, unknown>;
  },
): typeof fetch {
  const rawTools = options?.rawTools ?? DEFAULT_RAW_TOOLS;
  return async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (req.method === "initialize") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: options?.initCapabilities ?? {
              experimental: {
                zxcz: {
                  surface: "zxcz-v1",
                  current_admission_seq: 1,
                },
              },
            },
            serverInfo: { name: "mock-runner", version: "0.6.1" },
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "mcp-session-id": "mock-sess-c2b1",
          },
        },
      );
    }
    if (req.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { tools: rawTools.map((name) => ({ name })) },
      });
    }
    if (req.method === "tools/call" && req.params?.name) {
      const output = onToolCall(req.params.name, req.params.arguments ?? {});
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: { success: true, output },
          content: [{ type: "text", text: JSON.stringify(output) }],
        },
      });
    }
    return new Response("not found", { status: 404 });
  };
}

effectIt.effect(
  "readRemoteBranchStatusIfRemote uses 1-RTT get_git_status when git_snapshot is supported and falls back on legacy runners",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
        const snapshotTransport = makeMockMcpTransport(
          (name, args) => {
            calls.push({ tool: name, args });
            if (name === "get_git_status") {
              if (args.sub_repo === "frontend") {
                return {
                  is_git_repo: true,
                  sub_repo: "frontend",
                  branch: "feat/ui",
                  clean: false,
                  stdout: " M app.tsx\n",
                };
              }
              return {
                is_git_repo: true,
                branch: "main",
                clean: true,
                stdout: "",
              };
            }
            throw new Error(`unexpected tool ${name}`);
          },
          {
            rawTools: ["get_git_status", "read_workspace_changes"],
            initCapabilities: {
              experimental: {
                zxcz: {
                  surface: "zxcz-v1",
                  protocol_version: "1.1",
                  current_admission_seq: 1,
                  metadata_source: "runner",
                  supported_tools: ["get_git_status", "read_workspace_changes"],
                  git_snapshot: true,
                  multi_repo: true,
                },
              },
            },
          },
        );

        const rootBranch = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: snapshotTransport,
          enableSessionPool: true,
          enableReadCache: true,
        });
        expect(rootBranch).toEqual({ refName: "main", isRepo: true });

        const subBranch = yield* readRemoteBranchStatusIfRemote(`${fixture.placeholder}/frontend`, {
          transport: snapshotTransport,
          enableSessionPool: true,
          enableReadCache: true,
        });
        expect(subBranch).toEqual({ refName: "feat/ui", isRepo: true });
        expect(calls).toEqual([
          { tool: "get_git_status", args: { project: binding.remoteProject } },
          {
            tool: "get_git_status",
            args: { project: binding.remoteProject, sub_repo: "frontend" },
          },
        ]);

        // Legacy runner without git_snapshot falls back gracefully for root and fails closed for sub_repo.
        const legacyCalls: string[] = [];
        const legacyTransport = makeMockMcpTransport(
          (name) => {
            legacyCalls.push(name);
            if (name === "read_workspace_changes") {
              return { branch: "legacy-main", clean: true, files: [] };
            }
            throw new Error(`unexpected tool ${name}`);
          },
          { rawTools: ["read_workspace_changes"] },
        );
        const legacyBranch = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: legacyTransport,
        });
        expect(legacyBranch).toEqual({ refName: "legacy-main", isRepo: true });
        expect(legacyCalls).toEqual(["read_workspace_changes"]);

        const legacySubErr = yield* Effect.flip(
          readRemoteBranchStatusIfRemote(`${fixture.placeholder}/frontend`, {
            transport: legacyTransport,
          }),
        );
        expect(legacySubErr.detail).toContain("multi-repository sub_repo targeting");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "supports multi-repo parent discovery, sub_repo local status/diff/file expansion, and fail-closed boundaries",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
        const transport = makeMockMcpTransport(
          (name, args) => {
            calls.push({ tool: name, args });
            if (name === "read_workspace_changes") {
              if (args.sub_repo === "frontend") {
                return {
                  branch: "feat/web",
                  sub_repo: "frontend",
                  clean: false,
                  files: [
                    {
                      path: "src/App.tsx",
                      status: "modified",
                      kind: "text",
                      additions: 3,
                      deletions: 1,
                    },
                    {
                      path: "src/New.tsx",
                      status: "untracked",
                      kind: "text",
                      additions: 2,
                      deletions: 0,
                    },
                  ],
                  ...(args.include_diff === true
                    ? {
                        hunks: [
                          {
                            path: "src/App.tsx",
                            status: "modified",
                            hunks: [
                              {
                                header: "@@ -1,2 +1,4 @@",
                                diff: "@@ -1,2 +1,4 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n+const c = 4;",
                                truncated: false,
                              },
                            ],
                          },
                        ],
                        hunks_truncated: false,
                      }
                    : {}),
                };
              }
              return {
                non_git_project: true,
                sub_repos: [
                  {
                    path: "frontend",
                    branch: "feat/web",
                    head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    upstream: "origin/feat/web",
                    ahead: 2,
                    behind: 1,
                    clean: false,
                    dirty_count: 2,
                  },
                  {
                    path: "../escape",
                    branch: "evil",
                    clean: true,
                    dirty_count: 0,
                  },
                  {
                    path: "backend",
                    branch: "bad..ref",
                    head: "   ",
                    ahead: -5,
                    behind: 1.5,
                    clean: true,
                    dirty_count: 0,
                  },
                ],
                sub_repos_truncated: true,
              };
            }
            if (name === "read_files") {
              const items = args.items as Array<{ path: string }>;
              return {
                items: items.map((item) => ({
                  success: true,
                  output: { text: `content of ${item.path}\n`, has_more: false },
                })),
              };
            }
            throw new Error(`unexpected tool ${name}`);
          },
          {
            rawTools: ["get_git_status", "read_workspace_changes", "read_files"],
            initCapabilities: {
              experimental: {
                zxcz: {
                  surface: "zxcz-v1",
                  protocol_version: "1.1",
                  current_admission_seq: 1,
                  metadata_source: "runner",
                  supported_tools: ["get_git_status", "read_workspace_changes", "read_files"],
                  git_snapshot: true,
                  multi_repo: true,
                },
              },
            },
          },
        );

        // 1. Non-Git parent root returns sanitized subRepos & subReposTruncated.
        const rootStatus = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
          enableSessionPool: true,
          enableReadCache: true,
        });
        expect(rootStatus?.isRepo).toBe(false);
        expect(rootStatus?.subReposTruncated).toBe(true);
        expect(rootStatus?.subRepos).toEqual([
          {
            path: "frontend",
            branch: "feat/web",
            head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            upstream: "origin/feat/web",
            aheadCount: 2,
            behindCount: 1,
            clean: false,
            dirtyCount: 2,
          },
          {
            path: "backend",
            branch: null,
            aheadCount: 0,
            behindCount: 0,
            clean: true,
            dirtyCount: 0,
          },
        ]);

        // 2. Sub-repo local status preserves exact insertions/deletions and sets workingTree.rootPath.
        const subStatus = yield* readRemoteLocalStatusIfRemote(`${fixture.placeholder}/frontend`, {
          transport,
          enableSessionPool: true,
          enableReadCache: true,
        });
        expect(subStatus).toEqual({
          isRepo: true,
          hasPrimaryRemote: false,
          isDefaultRef: false,
          refName: "feat/web",
          hasWorkingTreeChanges: true,
          workingTree: {
            rootPath: `${fixture.placeholder}/frontend`,
            files: [
              { path: "src/App.tsx", insertions: 3, deletions: 1 },
              { path: "src/New.tsx", insertions: 2, deletions: 0 },
            ],
            insertions: 5,
            deletions: 1,
          },
          remoteRefsSupported: false,
        });
        expect(subStatus?.subRepos).toBeUndefined();

        // 3. Sub-repo working-tree diff preview renders hunks in 1 RTT (including ignoreWhitespace).
        const subDiff = yield* readRemoteDiffPreviewIfRemote(
          { cwd: `${fixture.placeholder}/frontend`, sourceKind: "working-tree" },
          { transport, enableSessionPool: true, enableReadCache: true },
        );
        expect(subDiff?.sources).toHaveLength(1);
        expect(subDiff?.sources[0]?.kind).toBe("working-tree");
        expect(subDiff?.sources[0]?.files).toHaveLength(2);
        expect(subDiff?.sources[0]?.files?.[0]?.previousPath).toBeNull();
        expect(subDiff?.sources[0]?.diff).toContain("diff --git a/src/App.tsx b/src/App.tsx");
        expect(subDiff?.sources[0]?.diff).toContain("+const b = 3;");

        const subDiffIgnoreWs = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: `${fixture.placeholder}/frontend`,
            sourceKind: "working-tree",
            ignoreWhitespace: true,
          },
          { transport, enableSessionPool: true, enableReadCache: true },
        );
        expect(subDiffIgnoreWs?.sources).toHaveLength(1);

        // 4. Unsupported sub-repo scopes fail closed explicitly (including omitted sourceKind + baseRef/mergeBase).
        const branchDiffErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: `${fixture.placeholder}/frontend`, sourceKind: "branch-range" },
            { transport, enableSessionPool: true },
          ),
        );
        expect(branchDiffErr.detail).toContain("Only working-tree diffs");

        const baseRefImplicitErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: `${fixture.placeholder}/frontend`, baseRef: "main" },
            { transport, enableSessionPool: true },
          ),
        );
        expect(baseRefImplicitErr.detail).toContain("Only working-tree diffs");

        const mergeBaseImplicitErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: `${fixture.placeholder}/frontend`,
              mergeBase: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
            },
            { transport, enableSessionPool: true },
          ),
        );
        expect(mergeBaseImplicitErr.detail).toContain("Only working-tree diffs");

        const commitsErr = yield* Effect.flip(
          readRemoteBranchCommitsIfRemote(
            { cwd: `${fixture.placeholder}/frontend` },
            { transport, enableSessionPool: true },
          ),
        );
        expect(commitsErr.detail).toContain("Branch commit history is not supported");

        // 5. Sub-repo file expansion supports working-tree new files and fails closed on modified files.
        const newFileContents = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: `${fixture.placeholder}/frontend`,
            sourceKind: "working-tree",
            changeType: "new",
            oldPath: "src/New.tsx",
            newPath: "src/New.tsx",
            baseRef: "HEAD",
            headRef: null,
          },
          { transport, enableSessionPool: true },
        );
        expect(newFileContents).toEqual({
          oldContents: "",
          newContents: "content of frontend/src/New.tsx\n",
        });

        const modifiedFileErr = yield* Effect.flip(
          readRemoteDiffFileContentsIfRemote(
            {
              cwd: `${fixture.placeholder}/frontend`,
              sourceKind: "working-tree",
              changeType: "change",
              oldPath: "src/App.tsx",
              newPath: "src/App.tsx",
              baseRef: "HEAD",
              headRef: null,
            },
            { transport, enableSessionPool: true },
          ),
        );
        expect(modifiedFileErr.detail).toContain("Full-file context expansion is not supported");

        // 6. Invalidating via sub-repo cwd clears the project cache.
        yield* invalidateRemoteGitCacheForCwd(`${fixture.placeholder}/frontend`);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("parseReadWorkspaceChangesOutput allows exit_code 128 on non_git_project but rejects other non-zero exit codes", () => {
  const nonGitParsed = parseReadWorkspaceChangesOutput(
    JSON.stringify({
      success: true,
      error: null,
      output: {
        exit_code: 128,
        non_git_project: true,
        git_available: false,
        sub_repos: [
          { path: "repo-alpha", branch: "main", clean: false, dirty_count: 2 },
          { path: "repo-beta", branch: "main", clean: true, dirty_count: 0 },
        ],
        sub_repos_truncated: false,
      },
    }),
  );
  expect(nonGitParsed.nonGitProject).toBe(true);
  expect(nonGitParsed.subRepos).toHaveLength(2);
  expect(nonGitParsed.subRepos[0]).toMatchObject({
    path: "repo-alpha",
    branch: "main",
    clean: false,
    dirtyCount: 2,
  });

  expect(() =>
    parseReadWorkspaceChangesOutput(
      JSON.stringify({
        success: true,
        error: null,
        output: { exit_code: 128, non_git_project: false, files: [] },
      }),
    ),
  ).toThrow();

  expect(() =>
    parseReadWorkspaceChangesOutput(
      JSON.stringify({
        success: true,
        error: null,
        output: { exit_code: 1, non_git_project: true, sub_repos: [] },
      }),
    ),
  ).toThrow();
});

it("sanitizeRemoteBranch preserves Unicode whitespace consistent with GitRefName while rejecting ASCII whitespace", () => {
  const unicodeBranch = parseReadWorkspaceChangesOutput(
    JSON.stringify({
      success: true,
      error: null,
      output: { branch: "feat/\u00a0nb-space", files: [] },
    }),
  );
  expect(unicodeBranch.branch).toBe("feat/\u00a0nb-space");

  const asciiSpaceBranch = parseReadWorkspaceChangesOutput(
    JSON.stringify({
      success: true,
      error: null,
      output: { branch: "feat/has space", files: [] },
    }),
  );
  expect(asciiSpaceBranch.branch).toBeNull();
});

effectIt.effect(
  "proxies remote read-only file previews via read_files with redaction, byte caps, binary/path guards, and sub_repo targeting",
  () =>
    Effect.gen(function* () {
      const okFile = (path: string, text: string, extra?: Record<string, unknown>) => ({
        output: { items: [{ path, success: true, output: { text, has_more: false, ...extra } }] },
      });
      const errFile = (path: string, reason_code: string) => ({
        output: {
          items: [
            {
              path,
              success: false,
              output: { error_kind: "read_file_failed", reason_code, path, state_changed: false },
            },
          ],
        },
      });
      const responses: Record<string, MockToolOutcome> = {
        "missing.json": errFile("missing.json", "not_found"),
        "dir-path": errFile("dir-path", "not_file"),
        "escape.txt": errFile("escape.txt", "outside_project"),
        "nul-blob.txt": okFile("nul-blob.txt", "abc\u0000def"),
        "base64-blob.txt": {
          output: {
            items: [{ path: "base64-blob.txt", success: true, output: { is_binary: true } }],
          },
        },
        "credentials.json": okFile(
          "credentials.json",
          '{"password":"plain-secret","nested":{"client_secret":"nested-secret"},"empty":""}',
        ),
        "src/app.ts": okFile(
          "src/app.ts",
          [
            "const host = '/Users/alice/dev/repo';",
            "const auth = 'Bearer supersecrettoken1234567890';",
            "const gh = 'ghp_1234567890abcdefghij1234567890';",
            "const ip = '10.42.0.9';",
            "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALeakedKeyMaterial\n-----END RSA PRIVATE KEY-----",
          ].join("\n"),
        ),
        ".env.local": okFile(
          ".env.local",
          '# db\nDATABASE_PASSWORD=super-secret-pass\nFALLBACK_SECRET=${DB_PASS:-inline-secret}\nEMPTY=""\nPLACEHOLDER=${DB_PASS}\n',
        ),
        ".netrc": okFile(
          ".netrc",
          'machine api.example.com login alice password "my secret pass" account acct-secret\n',
        ),
        ".npmrc": okFile(
          ".npmrc",
          "//registry.npmjs.org/:_authToken=npm_topsecret999\nregistry=https://registry.npmjs.org/\n",
        ),
        ".env.example": okFile(".env.example", "PORT=3000\nPUBLIC_MODE=demo\n"),
        "certs/private.key": okFile("certs/private.key", "# key\nraw-key-material-line\n"),
        "utf8-big.txt": okFile(
          "utf8-big.txt",
          `${"汉".repeat(18)} Bearer supersecrettoken1234567890 tail`,
          { total_bytes: 512 },
        ),
      };
      const seenPaths: string[] = [];
      const transport = makeMcpFetch(
        (tool, args) => {
          if (tool !== "read_files") return { output: {} };
          const reqPath = ((args.items as Array<{ path: string }>)[0] ?? { path: "" }).path;
          seenPaths.push(reqPath);
          return responses[reqPath] ?? okFile(reqPath, "ok");
        },
        DEFAULT_RAW_TOOLS,
        { multi_repo: true },
      );

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const readOk = (
          relativePath: string,
          opts?: { cwd?: string; allowMissing?: boolean; maxBytes?: number },
        ) =>
          readRemoteFilePreviewIfRemote(
            {
              cwd: opts?.cwd ?? fixture.placeholder,
              relativePath,
              ...(opts?.allowMissing ? { allowMissing: true } : {}),
            },
            { transport, ...(opts?.maxBytes ? { maxBytes: opts.maxBytes } : {}) },
          );
        const readFail = (relativePath: string, cwd = fixture.placeholder, custom = transport) =>
          readRemoteFilePreviewIfRemote({ cwd, relativePath }, { transport: custom }).pipe(
            Effect.flip,
          );

        // 1. Native returns null; retired fails closed without falling through.
        const nativeDir = yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "zxcz-native-preview-" })),
        );
        expect(yield* readOk("README.md", { cwd: nativeDir })).toBeNull();
        const retiredPlaceholder = `${fixture.placeholder.slice(0, fixture.placeholder.lastIndexOf("/"))}/retired-id`;
        expect((yield* readFail("README.md", retiredPlaceholder)).failure).toBe("operation_failed");

        // 2. Source file happy path: readOnly=true, host paths/IPs/tokens/PEM keys redacted.
        const appRes = yield* readOk("./src/app.ts");
        expect(appRes).toMatchObject({
          relativePath: "src/app.ts",
          readOnly: true,
          exists: true,
          truncated: false,
        });
        for (const leaked of [
          "/Users/alice",
          "10.42.0.9",
          "supersecrettoken",
          "ghp_1234",
          "MIIBOg",
        ]) {
          expect(appRes!.contents).not.toContain(leaked);
        }
        expect(appRes!.contents).toContain("[redacted-secret]");

        // 3. Sensitive config/key files mask values while .env.example remains readable.
        const envRes = yield* readOk(".env.local");
        expect(envRes!.contents).toContain("DATABASE_PASSWORD=[redacted-secret]");
        expect(envRes!.contents).toContain("FALLBACK_SECRET=[redacted-secret]");
        expect(envRes!.contents).toContain('EMPTY=""');
        expect(envRes!.contents).toContain("PLACEHOLDER=${DB_PASS}");
        expect(envRes!.contents).not.toContain("super-secret-pass");
        expect(envRes!.contents).not.toContain("inline-secret");
        expect((yield* readOk(".netrc"))!.contents).toBe("[redacted-secret]\n");
        const npmrcRes = yield* readOk(".npmrc");
        expect(npmrcRes!.contents).toContain("//registry.npmjs.org/:_authToken=[redacted-secret]");
        expect(npmrcRes!.contents).not.toContain("npm_topsecret999");
        const credsRes = yield* readOk("credentials.json");
        expect(credsRes!.contents).not.toContain("plain-secret");
        expect(credsRes!.contents).not.toContain("nested-secret");
        expect(credsRes!.contents).toContain('"[redacted-secret]"');
        expect((yield* readOk(".env.example"))!.contents).toBe("PORT=3000\nPUBLIC_MODE=demo\n");
        expect((yield* readOk("certs/private.key"))!.contents).toBe("# key\n[redacted-secret]\n");

        // 4. Strict byte ceiling with valid UTF-8 boundary and boundary-straddling secret scrub.
        const bigRes = yield* readOk("utf8-big.txt", { maxBytes: 64 });
        expect(bigRes).toMatchObject({ truncated: true, byteLength: 512, readOnly: true });
        expect(Buffer.byteLength(bigRes!.contents, "utf8")).toBeLessThanOrEqual(64);
        expect(bigRes!.contents).not.toContain("\uFFFD");
        expect(bigRes!.contents).not.toContain("supersecrettoken");

        // 5. Binary extensions rejected before any RPC; NUL & base64 content rejected as binary_file.
        const rpcCountBeforeBin = seenPaths.length;
        expect((yield* readFail("assets/logo.png")).failure).toBe("binary_file");
        expect(seenPaths.length).toBe(rpcCountBeforeBin);
        for (const binPath of ["nul-blob.txt", "base64-blob.txt"]) {
          expect((yield* readFail(binPath)).failure).toBe("binary_file");
        }

        // 6. Traversal, absolute, .git, directory, symlink escape, and allowMissing handling.
        for (const badPath of [
          "../etc/passwd",
          "/etc/passwd",
          "~/.ssh/id_rsa",
          ".git/config",
          "sub/.git/HEAD",
        ]) {
          expect((yield* readFail(badPath)).failure).toBe("workspace_path_outside_root");
        }
        for (const dirPath of ["src/", "dir-path"]) {
          expect((yield* readFail(dirPath)).failure).toBe("path_not_file");
        }
        expect((yield* readFail("escape.txt")).failure).toBe("resolved_path_outside_root");
        expect(yield* readOk("missing.json", { allowMissing: true })).toEqual({
          relativePath: "missing.json",
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
          readOnly: true,
        });
        expect((yield* readFail("missing.json")).failure).toBe("operation_failed");

        // 7. Sub-repo cwd fails closed until runner read_files enforces sub_repo confinement.
        expect((yield* readFail("README.md", `${fixture.placeholder}/sub-a`)).failure).toBe(
          "operation_failed",
        );
        expect(MAX_REMOTE_FILE_PREVIEW_BYTES).toBe(256 * 1024);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "applies per-project transient error backoff across sibling reads and clears immediately on invalidation",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        let shouldFail503 = true;
        let toolCalls = 0;
        const transport: typeof fetch = async (_input, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as {
            id?: unknown;
            method?: string;
            params?: { name?: string };
          };
          if (req.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2025-03-26",
                  serverInfo: { name: "zxcz-runner", version: "0.6.2" },
                  capabilities: {
                    tools: {},
                    experimental: {
                      zxcz: {
                        surface: "zxcz-v1",
                        protocol_version: "1.1",
                        current_admission_seq: 1,
                        metadata_source: "runner",
                        supported_tools: ["get_git_status", "read_workspace_changes"],
                        git_snapshot: true,
                        multi_repo: true,
                      },
                    },
                  },
                },
              },
              { headers: { "mcp-session-id": "sess-backoff" } },
            );
          }
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                tools: ["get_git_status", "read_workspace_changes"].map((name) => ({
                  name,
                  inputSchema: { type: "object", properties: { project: { type: "string" } } },
                })),
              },
            });
          }
          toolCalls += 1;
          if (shouldFail503) {
            return new Response("Service Unavailable", { status: 503 });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  branch: "main",
                  non_git_project: false,
                  files: [],
                },
              },
              content: [{ type: "text", text: "ok" }],
            },
          });
        };

        // First call fails with 503 (session retry runs once inside withReadOnlyMcpClient).
        const firstErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport,
            enableSessionPool: true,
            enableReadCache: true,
          }),
        );
        expect(firstErr._tag).toBe("GitCommandError");
        const callsAfterFirstFailure = toolCalls;
        expect(callsAfterFirstFailure).toBeGreaterThanOrEqual(1);

        // Sibling read on the same project fails fast during backoff without new network RPCs.
        const backedOffErr = yield* Effect.flip(
          readRemoteBranchStatusIfRemote(fixture.placeholder, {
            transport,
            enableSessionPool: true,
            enableReadCache: true,
          }),
        );
        expect(backedOffErr._tag).toBe("GitCommandError");
        expect(toolCalls).toBe(callsAfterFirstFailure);

        // Invalidation clears backoff immediately so the next read succeeds live.
        shouldFail503 = false;
        invalidateRemoteGitCacheForProject(transport, binding.mcpEndpoint, binding.remoteProject);
        const recovered = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
          enableSessionPool: true,
          enableReadCache: true,
        });
        expect(recovered?.refName).toBe("main");
        expect(toolCalls).toBe(callsAfterFirstFailure + 1);

        // A transient 503 on a heavy sub-repo diff preview must NOT arm backoff on root local status.
        invalidateRemoteGitCacheForProject(transport, binding.mcpEndpoint, binding.remoteProject);
        shouldFail503 = true;
        const diffErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: `${fixture.placeholder}/frontend`, sourceKind: "working-tree" },
            { transport, enableSessionPool: true, enableReadCache: true },
          ),
        );
        expect(diffErr._tag).toBe("GitCommandError");
        const callsAfterDiff503 = toolCalls;
        shouldFail503 = false;
        const rootStatusDuringDiffBackoff = yield* readRemoteLocalStatusIfRemote(
          fixture.placeholder,
          { transport, enableSessionPool: true, enableReadCache: true },
        );
        expect(rootStatusDuringDiffBackoff?.refName).toBe("main");
        expect(toolCalls).toBe(callsAfterDiff503 + 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("emits read_diff_preview diagnostics for remote sub-repository diff previews", () =>
  Effect.gen(function* () {
    const fixture = yield* makeRemoteFixture();
    yield* Effect.gen(function* () {
      const emitted: Array<RemoteDiagEventInput> = [];
      const diag: RemoteDiagSink = {
        enabled: true,
        emit: (event) => {
          emitted.push(event);
        },
        flush: async () => {},
        close: async () => {},
      };
      const transport = makeMockMcpTransport(
        (tool, args) => {
          if (tool === "read_workspace_changes" && args.sub_repo === "frontend") {
            return {
              branch: "feat/web",
              sub_repo: "frontend",
              clean: false,
              files: [
                {
                  path: "src/App.tsx",
                  status: "modified",
                  kind: "text",
                  additions: 1,
                  deletions: 0,
                },
              ],
              hunks: [
                {
                  path: "src/App.tsx",
                  status: "modified",
                  hunks: [
                    { header: "@@ -1 +1,2 @@", diff: "@@ -1 +1,2 @@\n a\n+b", truncated: false },
                  ],
                },
              ],
              hunks_truncated: false,
            };
          }
          return {};
        },
        {
          rawTools: ["read_workspace_changes"],
          initCapabilities: {
            experimental: {
              zxcz: {
                surface: "zxcz-v1",
                protocol_version: "1.1",
                current_admission_seq: 1,
                metadata_source: "runner",
                supported_tools: ["read_workspace_changes"],
                git_snapshot: true,
                multi_repo: true,
              },
            },
          },
        },
      );

      const preview = yield* readRemoteDiffPreviewIfRemote(
        { cwd: `${fixture.placeholder}/frontend`, sourceKind: "working-tree" },
        { transport, enableSessionPool: true, diag },
      );
      expect(preview?.sources[0]?.title).toBe("Uncommitted");
      expect(
        emitted.some(
          (entry) =>
            entry.event === "remote.git_adapter" &&
            entry.phase === "read_diff_preview" &&
            entry.outcome === "ok" &&
            entry.fileCount === 1,
        ),
      ).toBe(true);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "gates sub_repo read_files previews on sub_repo_file_tools and enforces confinement, sensitive-path, binary, and truncation boundaries",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        const subRepoCwd = `${fixture.placeholder}/sub-a`;
        const recordedCalls: Array<Record<string, unknown>> = [];

        const makeSubRepoFileTransport = (subRepoFileTools?: ReadonlyArray<string>) =>
          makeMockMcpTransport(
            (name, args) => {
              if (name !== "read_files") return {};
              recordedCalls.push(args);
              const items = Array.isArray(args.items) ? args.items : [];
              const first = (items[0] ?? {}) as { path?: string };
              const filePath = first.path ?? "";
              if (filePath === "src/app.ts") {
                return {
                  items: [
                    {
                      success: true,
                      output: {
                        text: "export const host = '/Users/alice/secret';\nexport const ok = 1;\n",
                        total_bytes: 63,
                        has_more: false,
                      },
                    },
                  ],
                };
              }
              if (filePath === "escape-link.ts") {
                return {
                  items: [
                    {
                      success: false,
                      reason_code: "outside_project",
                      error: { code: "outside_project", message: "escapes sub_repo" },
                    },
                  ],
                };
              }
              if (filePath === "netrc-alias.txt") {
                return {
                  items: [
                    {
                      success: false,
                      error_kind: "read_file_failed",
                      error: {
                        code: "sensitive_path",
                        message: "sensitive target missing from readable allowlist",
                      },
                    },
                  ],
                };
              }
              if (filePath === "huge-range.txt") {
                return {
                  items: [
                    {
                      success: false,
                      reason_code: "range_too_large",
                      error: { code: "range_too_large", message: "requested range too large" },
                    },
                  ],
                };
              }
              if (filePath === "bad-utf8.txt") {
                return {
                  items: [
                    {
                      success: false,
                      reason_code: "invalid_utf8",
                      error: { code: "invalid_utf8", message: "invalid utf-8" },
                    },
                  ],
                };
              }
              if (filePath === "stream-truncated.txt") {
                return {
                  items: [
                    {
                      success: true,
                      output: {
                        text: "chunk-prefix\n",
                        total_bytes: MAX_REMOTE_FILE_PREVIEW_BYTES + 1024,
                        has_more: true,
                      },
                    },
                  ],
                };
              }
              return { items: [{ success: false, reason_code: "not_found" }] };
            },
            {
              rawTools: ["read_files", "read_git_blob"],
              initCapabilities: {
                experimental: {
                  zxcz: {
                    surface: "zxcz-v1",
                    current_admission_seq: 1,
                    supported_tools: ["read_files", "read_git_blob"],
                    git_snapshot: true,
                    multi_repo: true,
                    ...(subRepoFileTools !== undefined
                      ? { sub_repo_file_tools: subRepoFileTools }
                      : {}),
                  },
                },
              },
            },
          );

        // 1. Legacy runners (absent or empty sub_repo_file_tools) fail closed with zero read_files RPCs.
        for (const legacyTools of [undefined, [] as ReadonlyArray<string>]) {
          const legacyErr = yield* readRemoteFilePreviewIfRemote(
            { cwd: subRepoCwd, relativePath: "src/app.ts" },
            { transport: makeSubRepoFileTransport(legacyTools) },
          ).pipe(Effect.flip);
          expect(legacyErr.failure).toBe("operation_failed");
          expect(legacyErr.message).toContain("sub_repo");
        }
        expect(recordedCalls).toHaveLength(0);

        const capableTransport = makeSubRepoFileTransport(["read_files"]);

        // 2. Capable runner forwards sub_repo and returns readOnly preview with redaction intact.
        const okRes = yield* readRemoteFilePreviewIfRemote(
          { cwd: subRepoCwd, relativePath: "src/app.ts" },
          { transport: capableTransport },
        );
        expect(okRes).toMatchObject({
          relativePath: "src/app.ts",
          exists: true,
          readOnly: true,
          truncated: false,
        });
        expect(okRes!.contents).not.toContain("/Users/alice");
        expect(recordedCalls[0]).toMatchObject({
          sub_repo: "sub-a",
          items: [{ path: "src/app.ts" }],
        });

        // 3. Traversal rejected pre-RPC; sibling-repo symlink escape maps to resolved_path_outside_root.
        const callsBeforeTraversal = recordedCalls.length;
        const traversalErr = yield* readRemoteFilePreviewIfRemote(
          { cwd: subRepoCwd, relativePath: "../sub-b/secret.ts" },
          { transport: capableTransport },
        ).pipe(Effect.flip);
        expect(traversalErr.failure).toBe("workspace_path_outside_root");
        expect(recordedCalls.length).toBe(callsBeforeTraversal);

        const escapeErr = yield* readRemoteFilePreviewIfRemote(
          { cwd: subRepoCwd, relativePath: "escape-link.ts" },
          { transport: capableTransport },
        ).pipe(Effect.flip);
        expect(escapeErr.failure).toBe("resolved_path_outside_root");

        // 4. Symlink-to-credential (sensitive_path) and range_too_large fail closed even with allowMissing=true.
        const sensitiveErr = yield* readRemoteFilePreviewIfRemote(
          { cwd: subRepoCwd, relativePath: "netrc-alias.txt", allowMissing: true },
          { transport: capableTransport },
        ).pipe(Effect.flip);
        expect(sensitiveErr.failure).toBe("operation_failed");

        const rangeErr = yield* readRemoteFilePreviewIfRemote(
          { cwd: subRepoCwd, relativePath: "huge-range.txt", allowMissing: true },
          { transport: capableTransport },
        ).pipe(Effect.flip);
        expect(rangeErr.failure).toBe("operation_failed");

        // 5. Binary (invalid_utf8) and streaming byte-budget truncation (has_more=true).
        const binErr = yield* readRemoteFilePreviewIfRemote(
          { cwd: subRepoCwd, relativePath: "bad-utf8.txt" },
          { transport: capableTransport },
        ).pipe(Effect.flip);
        expect(binErr.failure).toBe("binary_file");

        const truncRes = yield* readRemoteFilePreviewIfRemote(
          { cwd: subRepoCwd, relativePath: "stream-truncated.txt" },
          { transport: capableTransport },
        );
        expect(truncRes).toMatchObject({
          relativePath: "stream-truncated.txt",
          exists: true,
          readOnly: true,
          truncated: true,
        });

        // 6. Working-tree diff expansion also routes through sub_repo-scoped read_files when capable.
        const callsBeforeExpand = recordedCalls.length;
        const expanded = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: subRepoCwd,
            oldPath: "src/app.ts",
            newPath: "src/app.ts",
            baseRef: "HEAD",
            headRef: null,
            sourceKind: "working-tree",
            changeType: "new",
          },
          { transport: capableTransport },
        );
        expect(expanded?.newContents).toContain("export const ok = 1;");
        expect(expanded?.newContents).not.toContain("/Users/alice");
        expect(recordedCalls[callsBeforeExpand]).toMatchObject({
          sub_repo: "sub-a",
          items: [{ path: "src/app.ts" }],
        });
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "scrubs inner output.error credentials/endpoints and rejects unknown error_kind codes",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        let getGitStatusCalled = false;
        const innerErrorTransport = makeMcpFetch(
          (name) => {
            if (name === "get_git_status") {
              getGitStatusCalled = true;
              return {
                output: {
                  error:
                    `fatal: ssh://fixture-user@10.24.0.9 git@runner.example:org/repo.git ${binding.mcpEndpoint} ` +
                    `Authorization: Bearer short123 header Authorization: Basic dXNlcjpwYXNz Proxy-Authorization: Bearer proxy456 ` +
                    `Authorization: "Basic cXVvdGVkMTIz" Authorization: 'Bearer sq456' Proxy-Authorization="Token tok789" ` +
                    `Authorization: \\"Basic ZXNjMTIz\\" Authorization: Basic "inner456" ` +
                    `Authorization: "Digest username=\\"fixture-alice\\", realm=\\"git\\", nonce=\\"nonce12345\\", response=\\"digestresp01\\"" ` +
                    `{"err":"Authorization: \\"Digest username=\\\\\\"fixture-bob\\\\\\", nonce=\\\\\\"nonce67890\\\\\\", response=\\\\\\"digestresp02\\\\\\"\\""} ` +
                    `Authorization: Digest username="fixture-carol", realm="git", nonce="nonce54321", response="digestresp03" ` +
                    `Authorization: Digest username*=UTF-8''fixture-dave, realm="git", nonce="nonce77777", response="digestresp04" ` +
                    `Authorization: Basic dXNlcjpw= Proxy-Authorization: Bearer adjacentsecret99 ` +
                    `Proxy-Authorization=Basic\u00A0Zml4OnB3 Authorization: Bearer\u00A0nbspbearertok ` +
                    `Authorization: Digest\u00A0username="fixture-eve",\u00A0nonce="nbspnonce88",\u00A0response="nbspresp99" ` +
                    `Authorization: Basic\u2028Authorization: Bearer lssecret123\u2029` +
                    `Authorization: Basic\u2029Proxy-Authorization: Token pstok456\r` +
                    `Authorization: Basic\rAuthorization: Bearer crsecret789 ` +
                    `Proxy-Authorization: 'Basic cHJveHliYXNpYw=='`,
                },
              };
            }
            return { output: {} };
          },
          ["get_git_status"],
          { git_snapshot: true },
        );

        const innerErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: innerErrorTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(getGitStatusCalled).toBe(true);
        expect(innerErr.detail).toContain("fatal:");
        expect(innerErr.detail).not.toContain("fixture-user@");
        expect(innerErr.detail).not.toContain("git@runner.example");
        expect(innerErr.detail).not.toContain(binding.mcpEndpoint);
        expect(innerErr.detail).not.toContain("10.24.0.9");
        expect(innerErr.detail).not.toContain("short123");
        expect(innerErr.detail).not.toContain("dXNlcjpwYXNz");
        expect(innerErr.detail).not.toContain("proxy456");
        expect(innerErr.detail).not.toContain("cXVvdGVkMTIz");
        expect(innerErr.detail).not.toContain("sq456");
        expect(innerErr.detail).not.toContain("tok789");
        expect(innerErr.detail).not.toContain("ZXNjMTIz");
        expect(innerErr.detail).not.toContain("inner456");
        expect(innerErr.detail).not.toContain("nonce12345");
        expect(innerErr.detail).not.toContain("digestresp01");
        expect(innerErr.detail).not.toContain("nonce67890");
        expect(innerErr.detail).not.toContain("digestresp02");
        expect(innerErr.detail).not.toContain("nonce54321");
        expect(innerErr.detail).not.toContain("digestresp03");
        expect(innerErr.detail).not.toContain("nonce77777");
        expect(innerErr.detail).not.toContain("digestresp04");
        expect(innerErr.detail).not.toContain("dXNlcjpw=");
        expect(innerErr.detail).not.toContain("adjacentsecret99");
        expect(innerErr.detail).not.toContain("Zml4OnB3");
        expect(innerErr.detail).not.toContain("nbspbearertok");
        expect(innerErr.detail).not.toContain("nbspnonce88");
        expect(innerErr.detail).not.toContain("nbspresp99");
        expect(innerErr.detail).not.toContain("lssecret123");
        expect(innerErr.detail).not.toContain("pstok456");
        expect(innerErr.detail).not.toContain("crsecret789");
        expect(innerErr.detail).not.toContain("cHJveHliYXNpYw==");

        // Single long line with 5,000 padded Basic Authorization headers must scrub linearly without O(N^2) slowdown.
        const manyAuthLine = Array.from(
          { length: 5_000 },
          () => "Authorization: Basic dXNlcjpw=",
        ).join(" ");
        const manyAuthTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status"
              ? { output: { error: `fatal: ${manyAuthLine}` } }
              : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const manyAuthErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: manyAuthTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(manyAuthErr.detail).not.toContain("dXNlcjpw=");

        // Leading Authorization headers, Cookie headers, PEM private keys, and JSON headers across U+2028/U+2029
        // must scrub all secrets without swallowing subsequent diagnostics.
        const unicodeBreakTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status"
              ? {
                  output: {
                    error:
                      "Authorization: Basic Zml4OnB3\u2028fatal: repository not found\n" +
                      "Proxy-Authorization: Bearer tok123\u2029remote: access denied\n" +
                      "remote: error\u2028Cookie: session=supersecret\u2029fatal: failed\n" +
                      "-----BEGIN OPENSSH PRIVATE KEY-----\u2028b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\u2029-----END OPENSSH PRIVATE KEY-----\n" +
                      '{"authorization":"Bearer part1\u2028part2","cookie":["sid=[abc]",\u2029"tok=[def]"]}\n' +
                      '{"\\u0063ookie"\u2028:\u2029[\u2028"sid=[1]"\u2028,\u2029"tok=2"\u2028]}\n' +
                      '{\\"cookie\\":[\\"escsid=[ghi]\\",\u2029\\"esctok=jkl\\"]}\n' +
                      '{"note":"hello \\"world\\"","cookie":["quotedprev=[mno]",\u2029"quotednext=pqr"]}\n' +
                      `${JSON.stringify({
                        payload: JSON.stringify({
                          "\\u0063ookie": ["nestedbs=[stu]\\", "nestednext=vwx"],
                        }).replace("\\\\u0063", "\\u0063"),
                      })}\n` +
                      'fatal: body={\\"\\\\u0063ookie\\":[\\"barebs=[yz1]\\\\\\\\\\",\u2029\\"barenext=234\\"]}',
                  },
                }
              : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const unicodeBreakErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: unicodeBreakTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(unicodeBreakErr.detail).not.toContain("Zml4OnB3");
        expect(unicodeBreakErr.detail).not.toContain("tok123");
        expect(unicodeBreakErr.detail).not.toContain("supersecret");
        expect(unicodeBreakErr.detail).not.toContain("b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=");
        expect(unicodeBreakErr.detail).not.toContain("part1");
        expect(unicodeBreakErr.detail).not.toContain("part2");
        expect(unicodeBreakErr.detail).not.toContain("sid=[abc]");
        expect(unicodeBreakErr.detail).not.toContain("tok=[def]");
        expect(unicodeBreakErr.detail).not.toContain("sid=[1]");
        expect(unicodeBreakErr.detail).not.toContain("tok=2");
        expect(unicodeBreakErr.detail).not.toContain("escsid=[ghi]");
        expect(unicodeBreakErr.detail).not.toContain("esctok=jkl");
        expect(unicodeBreakErr.detail).toContain('"note":"hello \\"world\\""');
        expect(unicodeBreakErr.detail).not.toContain("quotedprev=[mno]");
        expect(unicodeBreakErr.detail).not.toContain("quotednext=pqr");
        expect(unicodeBreakErr.detail).not.toContain("nestedbs=[stu]");
        expect(unicodeBreakErr.detail).not.toContain("nestednext=vwx");
        expect(unicodeBreakErr.detail).not.toContain("barebs=[yz1]");
        expect(unicodeBreakErr.detail).not.toContain("barenext=234");
        expect(unicodeBreakErr.detail).toContain("\u2028fatal: repository not found");
        expect(unicodeBreakErr.detail).toContain("\u2029remote: access denied");
        expect(unicodeBreakErr.detail).toContain("remote: error\u2028Cookie:");
        expect(unicodeBreakErr.detail).toContain("\u2029fatal: failed");

        // 20,000 non-key strings followed by a sensitive JSON cookie array must scrub linearly in O(N).
        const largeJsonArrayPayload = `${JSON.stringify(
          Array.from({ length: 20_000 }, (_, k) => `item-${k}`),
        )} {"cookie":["tailsecret=[abc]"]}`;
        const largeJsonArrayTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status"
              ? { output: { error: `fatal: ${largeJsonArrayPayload}` } }
              : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const largeJsonArrayErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: largeJsonArrayTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(largeJsonArrayErr.detail).not.toContain("tailsecret=[abc]");

        // Quoted outer string containing raw newline + escaped cookie array, truncated cookie array,
        // and adversarial nested unclosed arrays must all scrub linearly without leaks.
        const rawNlEscapedAndTruncTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status"
              ? {
                  output: {
                    error:
                      'fatal: response="{\\"cookie\\":[\\"rawnlsid=[abc]\\",\n\\"rawnltok=def\\"]}"\n' +
                      '{"cookie":["truncsid=[xyz]","trunctok=half_cut',
                  },
                }
              : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const rawNlEscapedAndTruncErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: rawNlEscapedAndTruncTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(rawNlEscapedAndTruncErr.detail).not.toContain("rawnlsid=[abc]");
        expect(rawNlEscapedAndTruncErr.detail).not.toContain("rawnltok=def");
        expect(rawNlEscapedAndTruncErr.detail).not.toContain("truncsid=[xyz]");
        expect(rawNlEscapedAndTruncErr.detail).not.toContain("trunctok=half_cut");

        const adversarialNestedPayload = `${'{"cookie":['.repeat(10_000)}"deepsecret=[abc]"`;
        const adversarialNestedTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status"
              ? { output: { error: `fatal: ${adversarialNestedPayload}` } }
              : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const adversarialNestedErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: adversarialNestedTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(adversarialNestedErr.detail).not.toContain("deepsecret=[abc]");

        // Arrays with null/number/boolean/nested objects, quoted Cookie/Set-Cookie lines,
        // and inputs with zero `]` characters must scrub completely in O(N) time.
        const nullAndCookieTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status"
              ? {
                  output: {
                    error:
                      '{"cookie":["nullpre=sec1", null, 0, true, {}, {"v":"objsec2"}, "nullpost=sec3"]}\n' +
                      '{\\"cookie\\":[\\"escnullpre=sec4\\", null, {}, \\"escnullpost=sec5\\"]}\n' +
                      'Cookie: theme="dark"; sid="quoted_cookie_sec1"\n' +
                      "Cookie: prefs=a,b_comma_sec1; sid=after_comma_sec2\n" +
                      "Cookie: sid=adj_cookie_sec1,Authorization: Bearer adj_auth_sec2\n" +
                      "Cookie: sid=adj_cookie_sec3,X-Api-Key: adj_key_sec4\n" +
                      "Set-Cookie: sid=adj_sc_sec5,X-Api-Key=adj_key_sec6\n" +
                      'Cookie: expires="cookie_exp_sec1"; sid=cookie_exp_sec2\n' +
                      "Cookie: owner=O'Reilly_sec1; sid=after_quote_sec2\n" +
                      "fatal: couldn't authenticate, Cookie: owner=O'Reilly_sec3; sid=apostrophe_sec4\n" +
                      "fatal: 'Cookie: owner=O'Reilly_sec5; sid=wrapped_sec6' retry=true\n" +
                      "fatal: 'couldn't send Cookie: owner=O'Reilly_sec7; sid=inner_ap_sec8' retry=true\n" +
                      'Set-Cookie: id="quoted_setcookie_sec2"; Path=/; HttpOnly\n' +
                      'Set-Cookie: first="fold_q_sec1"; Path=/, second=fold_q_sec2; HttpOnly\n' +
                      'Set-Cookie: first="sp_eq_sec3", second =sp_eq_sec4; HttpOnly\n' +
                      'Set-Cookie: first=sp_eq_sec5, second = "sp_eq_sec6"\n' +
                      'Set-Cookie: a=fold_exp_sec3; Expires=Wed, 21 Oct 2026 07:28:00 GMT, expires="fold_exp_sec4"\n' +
                      "fatal: Set-Cookie: id=exp_sec3; Expires=Wed, 21 Oct 2026 07:28:00 GMT rejected by upstream\n" +
                      "fatal: Set-Cookie: id=gmt_sec7; Expires=Wed, 21 Oct 2026 07:28:00 GMT retry=true\n" +
                      "https://example.com/search?q=Cookie:keep_query_val&page=2\n" +
                      "fatal: 'Cookie: a=encl_sec1; b=encl_sec2' kept_after_quote\n" +
                      'fatal: Cookie: a="secA"; b="secB" rejected\n' +
                      '\\"cookie":["unpaired_esc_sec"]\n' +
                      'prefix " {"cookie":["stray_quote_sec"]}',
                  },
                }
              : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const nullAndCookieErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: nullAndCookieTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(nullAndCookieErr.detail).not.toContain("nullpre=sec1");
        expect(nullAndCookieErr.detail).not.toContain("objsec2");
        expect(nullAndCookieErr.detail).not.toContain("nullpost=sec3");
        expect(nullAndCookieErr.detail).toContain("null");
        expect(nullAndCookieErr.detail).not.toContain("escnullpre=sec4");
        expect(nullAndCookieErr.detail).not.toContain("escnullpost=sec5");
        expect(nullAndCookieErr.detail).not.toContain("quoted_cookie_sec1");
        expect(nullAndCookieErr.detail).not.toContain("b_comma_sec1");
        expect(nullAndCookieErr.detail).not.toContain("after_comma_sec2");
        expect(nullAndCookieErr.detail).not.toContain("adj_cookie_sec1");
        expect(nullAndCookieErr.detail).not.toContain("adj_auth_sec2");
        expect(nullAndCookieErr.detail).not.toContain("adj_cookie_sec3");
        expect(nullAndCookieErr.detail).not.toContain("adj_key_sec4");
        expect(nullAndCookieErr.detail).not.toContain("adj_sc_sec5");
        expect(nullAndCookieErr.detail).not.toContain("adj_key_sec6");
        expect(nullAndCookieErr.detail).not.toContain("cookie_exp_sec1");
        expect(nullAndCookieErr.detail).not.toContain("cookie_exp_sec2");
        expect(nullAndCookieErr.detail).not.toContain("O'Reilly_sec1");
        expect(nullAndCookieErr.detail).not.toContain("after_quote_sec2");
        expect(nullAndCookieErr.detail).not.toContain("O'Reilly_sec3");
        expect(nullAndCookieErr.detail).not.toContain("apostrophe_sec4");
        expect(nullAndCookieErr.detail).not.toContain("O'Reilly_sec5");
        expect(nullAndCookieErr.detail).not.toContain("wrapped_sec6");
        expect(nullAndCookieErr.detail).not.toContain("O'Reilly_sec7");
        expect(nullAndCookieErr.detail).not.toContain("inner_ap_sec8");
        expect(nullAndCookieErr.detail).toContain(
          "'couldn't send Cookie: [redacted-secret]' retry=true",
        );
        expect(nullAndCookieErr.detail).toContain("' retry=true");
        expect(nullAndCookieErr.detail).not.toContain("quoted_setcookie_sec2");
        expect(nullAndCookieErr.detail).not.toContain("fold_q_sec1");
        expect(nullAndCookieErr.detail).not.toContain("fold_q_sec2");
        expect(nullAndCookieErr.detail).not.toContain("sp_eq_sec3");
        expect(nullAndCookieErr.detail).not.toContain("sp_eq_sec4");
        expect(nullAndCookieErr.detail).not.toContain("sp_eq_sec5");
        expect(nullAndCookieErr.detail).not.toContain("sp_eq_sec6");
        expect(nullAndCookieErr.detail).not.toContain("fold_exp_sec3");
        expect(nullAndCookieErr.detail).not.toContain("fold_exp_sec4");
        expect(nullAndCookieErr.detail).not.toContain("exp_sec3");
        expect(nullAndCookieErr.detail).toContain("rejected by upstream");
        expect(nullAndCookieErr.detail).not.toContain("gmt_sec7");
        expect(nullAndCookieErr.detail).toContain("Cookie: [redacted-secret] retry=true");
        expect(nullAndCookieErr.detail).toContain(
          "https://example.com/search?q=Cookie:keep_query_val&page=2",
        );
        expect(nullAndCookieErr.detail).not.toContain("encl_sec1");
        expect(nullAndCookieErr.detail).not.toContain("encl_sec2");
        expect(nullAndCookieErr.detail).toContain("' kept_after_quote");
        expect(nullAndCookieErr.detail).not.toContain("secA");
        expect(nullAndCookieErr.detail).not.toContain("secB");
        expect(nullAndCookieErr.detail).toContain("rejected");
        expect(nullAndCookieErr.detail).not.toContain("unpaired_esc_sec");
        expect(nullAndCookieErr.detail).not.toContain("stray_quote_sec");

        // Single long URL containing 4,000 query values with `Cookie:` must pass through untouched in O(N) time.
        const longUrlQuery = `https://example.com/search?${Array.from(
          { length: 4_000 },
          (_, k) => `k${k}=Cookie:val${k}`,
        ).join("&")}`;
        const longUrlTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status"
              ? { output: { error: `fatal: ${longUrlQuery}` } }
              : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const longUrlErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: longUrlTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(longUrlErr.detail).toBe(`fatal: ${longUrlQuery}`);

        const zeroClosingBracketPayload = [
          '{"cookie":['.repeat(4_000),
          '\\"cookie":['.repeat(4_000),
          `prefix " ${'{"cookie":['.repeat(4_000)}`,
        ].join("\n");
        const zeroBracketTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status"
              ? { output: { error: `fatal: ${zeroClosingBracketPayload}` } }
              : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const zeroBracketErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: zeroBracketTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(zeroBracketErr.detail).toContain("fatal:");

        const unknownCodeTransport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method: string;
            params?: { name?: string };
          };
          if (req.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: {
                      zxcz: { surface: "zxcz-v1", current_admission_seq: 1, git_snapshot: true },
                    },
                  },
                },
              },
              { headers: { "mcp-session-id": "sess-unknown-code" } },
            );
          }
          if (req.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                tools: [
                  {
                    name: "get_git_status",
                    inputSchema: { type: "object", properties: { project: { type: "string" } } },
                  },
                ],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: {
                success: false,
                output: { error_kind: "fixture_host_10_1_2_3" },
                error: "failed",
              },
              content: [{ type: "text", text: "failed" }],
            },
          });
        };

        const unknownCodeErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: unknownCodeTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        expect(unknownCodeErr.detail).not.toContain("fixture_host_10_1_2_3");
        expect(unknownCodeErr.detail).toContain("returned an error");

        // Binding fields containing a brand token (`zxcz`) must still be scrubbed before branding neutralization.
        const brandedBinding: RemoteBinding = {
          ...binding,
          runnerId: "zxcz",
          remoteProject: "agent:zxcz:repo-a",
        };
        const brandedFixture = yield* makeRemoteFixture({
          bindingsOverride: { [ProjectId.make("proj-remote-1")]: brandedBinding },
        });
        yield* Effect.gen(function* () {
          const brandedTransport: typeof fetch = async (_url, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method: string;
            };
            if (req.method === "initialize") {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    protocolVersion: "2025-03-26",
                    capabilities: {
                      tools: {},
                      experimental: {
                        zxcz: { surface: "zxcz-v1", current_admission_seq: 1, git_snapshot: true },
                      },
                    },
                  },
                },
                { headers: { "mcp-session-id": "sess-branded" } },
              );
            }
            if (req.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            if (req.method === "tools/list") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  tools: [
                    {
                      name: "get_git_status",
                      inputSchema: { type: "object", properties: { project: { type: "string" } } },
                    },
                  ],
                },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                structuredContent: {
                  success: true,
                  output: {
                    error: `fatal: failed for ${brandedBinding.remoteProject} at ${brandedBinding.mcpEndpoint}`,
                  },
                  error: null,
                },
                content: [{ type: "text", text: "error" }],
              },
            });
          };
          const brandedErr = yield* readRemoteBranchStatusIfRemote(brandedFixture.placeholder, {
            transport: brandedTransport,
            enableReadCache: false,
          }).pipe(Effect.flip);
          expect(brandedErr.detail).toContain("fatal:");
          expect(brandedErr.detail).not.toContain("agent:zxcz:repo-a");
          expect(brandedErr.detail).not.toContain("agent:workspace:repo-a");
          expect(brandedErr.detail).not.toContain("18480");
        }).pipe(Effect.provide(brandedFixture.layer));

        // Remote JSON file preview uses source mode: preserves unquoted numeric runnerId while redacting quoted strings.
        const numericBinding: RemoteBinding = {
          ...binding,
          runnerId: "9007199254740993",
          remoteProject: "agent:9007199254740993:repo-a",
        };
        const numericFixture = yield* makeRemoteFixture({
          bindingsOverride: { [ProjectId.make("proj-remote-1")]: numericBinding },
        });
        yield* Effect.gen(function* () {
          const previewTransport: typeof fetch = async (_url, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method: string;
            };
            if (req.method === "initialize") {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    protocolVersion: "2025-03-26",
                    capabilities: {
                      tools: {},
                      experimental: {
                        zxcz: { surface: "zxcz-v1", current_admission_seq: 1 },
                      },
                    },
                  },
                },
                { headers: { "mcp-session-id": "sess-numeric-preview" } },
              );
            }
            if (req.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            if (req.method === "tools/list") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  tools: [
                    {
                      name: "read_files",
                      inputSchema: { type: "object", properties: { project: { type: "string" } } },
                    },
                  ],
                },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                structuredContent: {
                  success: true,
                  output: {
                    items: [
                      {
                        path: "data.json",
                        success: true,
                        output: {
                          text: '{\n  "id": 9007199254740993,\n  "runner": "9007199254740993"\n}',
                          has_more: false,
                        },
                      },
                    ],
                  },
                  error: null,
                },
                content: [{ type: "text", text: "ok" }],
              },
            });
          };
          const preview = yield* readRemoteFilePreviewIfRemote(
            { cwd: numericFixture.placeholder, relativePath: "data.json" },
            { transport: previewTransport },
          );
          expect(preview?.contents).toContain('"id": 9007199254740993,');
          expect(preview?.contents).toContain('"runner": "⟦redacted⟧"');
        }).pipe(Effect.provide(numericFixture.layer));

        // Structured defense-in-depth redaction for IPv6 ULA/link-local, URLs with ports, hostnames, and error stacks.
        const stackErrorText = [
          "fatal: unable to access 'https://fixture-user:tok123@fixture-git.internal:8443/org/repo.git':",
          "Failed to connect to [fd12:3456::1]:8443; peer host:fe80::1%eth0: No route to host; mapped ::ffff:c0a8:0101:443",
          "Error: EHOSTUNREACH fc00::1: Connection refused",
          "    at fetchPack (/Users/fixture-user/work/runner/git.ts:55:11)",
          "    at runWsl (/mnt/c/Users/fixture-user/work/repo/exec.ts:19:4)",
          "    at runWin (file:///C:/Users/fixture-user/work/repo/main.ts:7:2)",
          "    at runWinLower (file:///C:/users/fixture-user/work/repo/sub.ts:11:3)",
          "safe ref: http://192.0.2.10:8080/health [2001:db8::1]:443",
        ].join("\n");

        const stackTransport = makeMcpFetch(
          (name) =>
            name === "get_git_status" ? { output: { error: stackErrorText } } : { output: {} },
          ["get_git_status"],
          { git_snapshot: true },
        );
        const stackErr = yield* readRemoteBranchStatusIfRemote(fixture.placeholder, {
          transport: stackTransport,
          enableReadCache: false,
        }).pipe(Effect.flip);
        for (const leaked of [
          "fixture-user",
          "tok123",
          "fixture-git.internal",
          "fd12:3456::1",
          "fe80::1",
          "c0a8:0101",
          "fc00::1",
          "/Users/",
          "/mnt/c/Users/",
          "C:/Users/",
          "C:/users/",
        ]) {
          expect(stackErr.detail).not.toContain(leaked);
        }
        expect(stackErr.detail).toContain("fatal:");
        expect(stackErr.detail).toContain("http://192.0.2.10:8080/health");
        expect(stackErr.detail).toContain("[2001:db8::1]:443");

        // Parser-level gateway error extraction (without binding callback) also scrubs IPv6, URLs, and stacks.
        for (const parseFn of [parseReadGitLogOutput, parseReviewChangesOutput]) {
          const thrownMessage = yield* Effect.try({
            try: () =>
              parseFn(
                JSON.stringify({
                  success: false,
                  error: stackErrorText,
                }),
              ),
            catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
          }).pipe(Effect.flip);
          expect(thrownMessage).toContain("fatal:");
          for (const leaked of [
            "fixture-user",
            "tok123",
            "fixture-git.internal",
            "fd12:3456::1",
            "fe80::1",
            "c0a8:0101",
            "fc00::1",
            "/mnt/c/Users/",
            "C:/Users/",
            "C:/users/",
          ]) {
            expect(thrownMessage).not.toContain(leaked);
          }
          expect(thrownMessage).toContain("http://192.0.2.10:8080/health");
          expect(thrownMessage).toContain("[2001:db8::1]:443");
        }
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "hydrates >4 pages and >512 KB remote diffs with snapshotId, guards looping continuations, and chunks >180 KB context expansion",
  () =>
    Effect.gen(function* () {
      const headSha = "a".repeat(40);
      const baseSha = "b".repeat(40);
      const seenReviewPages: Array<string | undefined> = [];
      const seenReadFilesArgs: Array<Record<string, unknown>> = [];
      const line120 = `${"x".repeat(119)}\n`;
      // 6 pages x ~110 KB = ~660 KB (>4 pages and >512 KB).
      const bigHunkPayload = (page: number) =>
        `@@ -${page * 1000 + 1},1 +${page * 1000 + 1},900 @@\n` +
        Array.from({ length: 900 }, (_, i) => `+p${page}_l${i}_${line120.slice(10)}`).join("");

      const transport = makeMcpFetch((tool, args) => {
        if (tool === "review_changes") {
          const paths = args.paths as string[] | undefined;
          const continuation = args.continuation as string | undefined;
          seenReviewPages.push(continuation);
          const allFiles = [
            {
              path: "src/huge.ts",
              status: "modified",
              kind: "tracked",
              additions: 5400,
              deletions: 6,
            },
            {
              path: "src/other.ts",
              status: "modified",
              kind: "tracked",
              additions: 2,
              deletions: 1,
            },
          ];
          const hugeSnapshot = {
            snapshot_id: "snap_frozen_001",
            source: {
              kind: "workspace",
              head_commit: headSha,
              frozen_tree: "a".repeat(40),
              status_fingerprint: "fp_huge_v1",
            },
          };
          if (paths?.includes("__zxcz_stat_only__")) {
            return {
              output: {
                snapshot: hugeSnapshot,
                summary: { branch: "feat", head: { commit: headSha } },
                files: allFiles,
                diff: { files: [], has_more: true, truncated: false },
                continuation: "page_1",
              },
            };
          }
          if (paths?.includes("src/loop.ts")) {
            return {
              output: {
                snapshot: hugeSnapshot,
                summary: { branch: "feat", head: { commit: headSha } },
                files: [
                  {
                    path: "src/loop.ts",
                    status: "modified",
                    kind: "tracked",
                    additions: 1,
                    deletions: 0,
                  },
                ],
                diff: {
                  files: [
                    {
                      path: "src/loop.ts",
                      status: "modified",
                      hunks: [{ diff: "@@ -1,1 +1,1 @@\n-a\n+b", header: "@@ -1,1 +1,1 @@" }],
                    },
                  ],
                  has_more: true,
                  truncated: false,
                },
                continuation: "stuck_cursor",
              },
            };
          }
          const pageIndex = continuation ? Number(continuation.replace("page_", "")) : 0;
          const hasMore = pageIndex < 5;
          // Page 1 simulates a continued fragment of page 0's large hunk (`continued: true`, body only).
          const isContinuedFragment = pageIndex === 1;
          const hunkHeader =
            pageIndex <= 1
              ? "@@ -1,1 +1,1800 @@"
              : `@@ -${pageIndex * 1000 + 1},1 +${pageIndex * 1000 + 1},900 @@`;
          const hunkDiff = isContinuedFragment
            ? Array.from({ length: 900 }, (_, i) => `+p1_cont_l${i}_${line120.slice(15)}`).join("")
            : bigHunkPayload(pageIndex);
          return {
            output: {
              snapshot: {
                snapshot_id: "snap_frozen_001",
                source: {
                  kind: "workspace",
                  head_commit: headSha,
                  frozen_tree: "a".repeat(40),
                  status_fingerprint: "fp_huge_v1",
                },
              },
              // Real runner omits `summary` (including `branch`) on continuation pages (pageIndex > 0).
              ...(pageIndex === 0
                ? { summary: { branch: "feat", head: { commit: headSha } } }
                : {}),
              files: allFiles,
              diff: {
                files: [
                  {
                    path: "src/huge.ts",
                    status: "modified",
                    hunks: [
                      {
                        diff: hunkDiff,
                        header: hunkHeader,
                        truncated: pageIndex === 0,
                        ...(isContinuedFragment ? { continued: true } : {}),
                      },
                    ],
                  },
                ],
                has_more: hasMore,
                // Real runner sets page-level truncated=true when has_more=true (page_hunk_limit / page_byte_budget).
                truncated: hasMore,
              },
              ...(hasMore ? { continuation: `page_${pageIndex + 1}` } : {}),
            },
          };
        }
        if (tool === "read_files") {
          seenReadFilesArgs.push(args);
          const item = ((args.items as Array<Record<string, unknown>>)[0] ?? {}) as {
            path?: string;
            start_line?: number;
            limit?: number;
            max_lines?: number;
            expected_read_revision?: number;
          };
          if (item.max_lines !== undefined) {
            throw new Error("unknown field `max_lines`");
          }
          if (item.path === "src/huge-context.ts") {
            const start = item.start_line ?? 1;
            if (start === 1 && item.limit === 400) {
              // Chunk 1 ends with a blank line (`\n` at end when runner joins lines with '\n').
              const chunk1 = `${Array.from({ length: 399 }, (_, i) => `line_${i + 1}_${"a".repeat(300)}`).join("\n")}\n`;
              return {
                output: {
                  items: [
                    {
                      index: 0,
                      path: item.path,
                      success: true,
                      output: {
                        text: chunk1,
                        has_more: true,
                        end_line: 400,
                        next_start_line: 401,
                        read_revision: 77,
                      },
                    },
                  ],
                },
              };
            }
            if (start === 401) {
              // Chunk 2: another ~120 KB -> total ~240 KB (>180 KB)
              const chunk2 = Array.from(
                { length: 400 },
                (_, i) => `line_${i + 401}_${"b".repeat(300)}`,
              ).join("\n");
              return {
                output: {
                  items: [
                    {
                      index: 0,
                      path: item.path,
                      success: true,
                      output: { text: chunk2, has_more: false, end_line: 800, read_revision: 77 },
                    },
                  ],
                },
              };
            }
            // Explicit lineRange request
            const count = item.limit ?? 10;
            const ranged = Array.from({ length: count }, (_, i) => `ranged_${start + i}`).join(
              "\n",
            );
            return {
              output: {
                items: [
                  {
                    index: 0,
                    path: item.path,
                    success: true,
                    output: { text: ranged, has_more: false, end_line: start + count - 1 },
                  },
                ],
              },
            };
          }
          return { output: { items: [] } };
        }
        if (tool === "read_git_blob") {
          const startLine = typeof args.start_line === "number" ? args.start_line : undefined;
          const endLine = typeof args.end_line === "number" ? args.end_line : undefined;
          const totalLines = 900;
          if (startLine === undefined || endLine === undefined) {
            // Simulate runner clamping full >180 KiB blob to truncated=true.
            return {
              output: {
                text: "blob_line_1_truncated",
                truncated: true,
                total_lines: totalLines,
              },
            };
          }
          const clampedEnd = Math.min(endLine, totalLines);
          // Real runner's read_git_blob preserves per-line '\n' and sets truncated=true whenever start>1 || end<total.
          const slice = Array.from(
            { length: Math.max(0, clampedEnd - startLine + 1) },
            (_, i) => `blob_line_${startLine + i}_${"z".repeat(250)}\n`,
          ).join("");
          return {
            output: {
              text: slice,
              truncated: startLine > 1 || clampedEnd < totalLines,
              start_line: startLine,
              end_line: clampedEnd,
              total_lines: totalLines,
            },
          };
        }
        return {
          output: {
            commits: [{ hash: headSha, parents: [baseSha], subject: "s", refs: ["HEAD -> feat"] }],
            truncated: false,
          },
        };
      });

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        // Stage 1: metadataOnly returns full file manifest in 1 call; parser captures snapshotId.
        const manifest = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree", metadataOnly: true },
          { transport, enableReadCache: false },
        );
        expect(manifest?.sources[0]?.patchesDeferred).toBe(true);
        expect(manifest?.sources[0]?.files?.map((f) => f.path)).toEqual([
          "src/huge.ts",
          "src/other.ts",
        ]);
        expect(
          parseReviewChangesOutput(
            JSON.stringify({ snapshot: { snapshot_id: "snap_frozen_001" }, files: [] }),
          ).snapshotId,
        ).toBe("snap_frozen_001");

        // Stage 2: on-demand single-file hydration pulls all 6 pages (>4 pages, >512 KB) without false truncation,
        // carrying Phase 1 completionToken even when continuation pages omit `summary.branch`.
        const manifestToken = manifest?.sources[0]?.diffHash ?? "";
        expect(manifestToken).toContain("@snap:");
        seenReviewPages.length = 0;
        const hydrated = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            completionToken: manifestToken,
            file: { path: "src/huge.ts", previousPath: null, sourceKind: "working-tree" },
          },
          { transport, enableReadCache: false },
        );
        expect(seenReviewPages).toEqual([
          undefined,
          "page_1",
          "page_2",
          "page_3",
          "page_4",
          "page_5",
        ]);
        expect(hydrated?.sources[0]?.truncated).toBe(false);
        expect(Buffer.byteLength(hydrated?.sources[0]?.diff ?? "", "utf8")).toBeGreaterThan(
          512 * 1024,
        );

        // Missing or malformed completionToken on Phase 2 fails closed (no `never_recorded` bypass).
        const missingTokErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              file: { path: "src/huge.ts", previousPath: null, sourceKind: "working-tree" },
            },
            { transport, enableReadCache: false },
          ),
        );
        expect(missingTokErr.detail).toContain(
          "Sandboxed workspace changed since the diff list was loaded",
        );

        const malformedTokErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              completionToken: "not-a-snap-token",
              file: { path: "src/huge.ts", previousPath: null, sourceKind: "working-tree" },
            },
            { transport, enableReadCache: false },
          ),
        );
        expect(malformedTokErr.detail).toContain(
          "Sandboxed workspace changed since the diff list was loaded",
        );

        // Looping continuation guard terminates without duplicating hunks.
        seenReviewPages.length = 0;
        const looped = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            completionToken: manifestToken,
            file: { path: "src/loop.ts", previousPath: null, sourceKind: "working-tree" },
          },
          { transport, enableReadCache: false },
        );
        expect(seenReviewPages).toEqual([undefined, "stuck_cursor"]);
        expect(looped?.sources[0]?.truncated).toBe(true);
        expect((looped?.sources[0]?.diff.match(/@@ -1,1 \+1,1 @@/g) ?? []).length).toBe(1);

        // >180 KB working-tree (read_files) and historical blob (read_git_blob) auto-chunk cleanly.
        seenReadFilesArgs.length = 0;
        const expanded = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            changeType: "change",
            baseRef: "HEAD",
            headRef: null,
            oldPath: "src/huge-context.ts",
            newPath: "src/huge-context.ts",
          },
          { transport },
        );
        expect(Buffer.byteLength(expanded?.newContents ?? "", "utf8")).toBeGreaterThan(180 * 1024);
        expect(Buffer.byteLength(expanded?.oldContents ?? "", "utf8")).toBeGreaterThan(180 * 1024);
        expect(expanded?.newContents).toContain("line_399_");
        // Trailing blank line at end of chunk 1 is preserved as '\n\n' before line_401.
        expect(expanded?.newContents).toContain("\n\nline_401_");
        expect(expanded?.oldContents).toContain("blob_line_1_");
        expect(expanded?.oldContents).toContain("\nblob_line_900_");
        expect(seenReadFilesArgs).toHaveLength(2);
        const firstReadItems = seenReadFilesArgs[0]?.items as
          | Array<Record<string, unknown>>
          | undefined;
        const secondReadItems = seenReadFilesArgs[1]?.items as
          | Array<Record<string, unknown>>
          | undefined;
        expect(firstReadItems?.[0]).toMatchObject({
          start_line: 1,
          limit: 400,
        });
        expect(secondReadItems?.[0]).toMatchObject({
          start_line: 401,
          limit: 400,
          expected_read_revision: 77,
        });

        // Explicit lineRange passes start_line/limit to read_files and start_line/end_line to read_git_blob.
        seenReadFilesArgs.length = 0;
        const ranged = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            changeType: "change",
            baseRef: "HEAD",
            headRef: null,
            oldPath: "src/huge-context.ts",
            newPath: "src/huge-context.ts",
          },
          { transport, lineRange: { startLine: 200, endLine: 205 } },
        );
        const rangedReadItems = seenReadFilesArgs[0]?.items as
          | Array<Record<string, unknown>>
          | undefined;
        expect(rangedReadItems?.[0]).toMatchObject({
          start_line: 200,
          limit: 6,
        });
        expect(ranged?.newContents).toBe(
          "ranged_200\nranged_201\nranged_202\nranged_203\nranged_204\nranged_205",
        );
        expect(ranged?.oldContents).toContain("blob_line_200_");
        expect(ranged?.oldContents).toContain("blob_line_205_");
        expect(ranged?.oldContents).not.toContain("blob_line_199_");
        expect(ranged?.oldContents).not.toContain("blob_line_206_");

        // P2-1: Cross-stage hydration succeeds when runner generates distinct projection-dependent
        // `snapshot_id` values for stage 1 (sentinel) vs stage 2 (paths + max_hunk_lines) while
        // `snapshot.source` (including `frozen_tree` and `status_fingerprint`) matches, and fails
        // closed when working-tree `frozen_tree`/`status_fingerprint` changes even with same branch+HEAD.
        let stageHeadCommit = headSha;
        let stageFrozenTree = "c".repeat(40);
        let stageStatusFingerprint = "fp_wt_v1";
        const driftTransport = makeMcpFetch((tool, args) => {
          if (tool === "review_changes") {
            const paths = args.paths as string[] | undefined;
            const isStage1 = Boolean(paths?.includes("__zxcz_stat_only__"));
            return {
              output: {
                // Real runner hashes `paths` + `max_hunk_lines` into `snapshot_id`, so stage 1 & 2 differ.
                snapshot: {
                  snapshot_id: isStage1 ? "snap_proj_stage1" : "snap_proj_stage2",
                  source: {
                    kind: "workspace",
                    head_commit: stageHeadCommit,
                    frozen_tree: stageFrozenTree,
                    status_fingerprint: stageStatusFingerprint,
                  },
                },
                summary: { branch: "feat", head: { commit: stageHeadCommit } },
                files: [
                  {
                    path: "src/a.ts",
                    status: "modified",
                    kind: "tracked",
                    additions: 1,
                    deletions: 0,
                  },
                ],
                diff: {
                  files: isStage1
                    ? []
                    : [
                        {
                          path: "src/a.ts",
                          status: "modified",
                          hunks: [
                            { diff: "@@ -1,1 +1,1 @@\n-old\n+new", header: "@@ -1,1 +1,1 @@" },
                          ],
                        },
                      ],
                  has_more: false,
                  truncated: false,
                },
              },
            };
          }
          return { output: {} };
        });
        const stage1ClientA = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree", metadataOnly: true },
          { transport: driftTransport, enableReadCache: false },
        );
        const tokenS1 = stage1ClientA?.sources[0]?.diffHash ?? "";
        expect(tokenS1).toContain("@snap:");

        // Same snapshot.source (including frozen_tree & status_fingerprint), different projection snapshot_id -> succeeds!
        const sameSourceOk = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            completionToken: tokenS1,
            file: {
              path: "src/a.ts",
              previousPath: null,
              sourceKind: "working-tree",
            },
          },
          { transport: driftTransport, enableReadCache: false },
        );
        expect(sameSourceOk?.sources[0]?.diff).toContain("+new");

        // 1) Only `frozen_tree` changes (same branch, HEAD, and status_fingerprint) -> fails closed!
        stageFrozenTree = "d".repeat(40);
        const frozenTreeDriftErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              completionToken: tokenS1,
              file: {
                path: "src/a.ts",
                previousPath: null,
                sourceKind: "working-tree",
              },
            },
            { transport: driftTransport, enableReadCache: false },
          ),
        );
        expect(frozenTreeDriftErr.detail).toContain(
          "Sandboxed workspace changed since the diff list was loaded",
        );

        // 2) Only `status_fingerprint` changes (same branch, HEAD, and frozen_tree) -> fails closed!
        stageFrozenTree = "c".repeat(40);
        stageStatusFingerprint = "fp_wt_v2";
        const statusFpDriftErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              completionToken: tokenS1,
              file: {
                path: "src/a.ts",
                previousPath: null,
                sourceKind: "working-tree",
              },
            },
            { transport: driftTransport, enableReadCache: false },
          ),
        );
        expect(statusFpDriftErr.detail).toContain(
          "Sandboxed workspace changed since the diff list was loaded",
        );

        // 3) Multi-client isolation: Client B loads Phase 1 list S2 (overwriting server single-slot cache),
        //    then Client A requests Phase 2 carrying stale S1 completionToken -> accurately rejected!
        stageFrozenTree = "e".repeat(40);
        stageStatusFingerprint = "fp_wt_v3";
        const stage1ClientB = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree", metadataOnly: true },
          { transport: driftTransport, enableReadCache: false },
        );
        const tokenS2 = stage1ClientB?.sources[0]?.diffHash ?? "";
        expect(tokenS2).toContain("@snap:");
        expect(tokenS2).not.toBe(tokenS1);
        const clientAStaleErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              completionToken: tokenS1,
              file: {
                path: "src/a.ts",
                previousPath: null,
                sourceKind: "working-tree",
              },
            },
            { transport: driftTransport, enableReadCache: false },
          ),
        );
        expect(clientAStaleErr.detail).toContain(
          "Sandboxed workspace changed since the diff list was loaded",
        );
        // Meanwhile Client B with fresh S2 token succeeds!
        const clientBOk = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            completionToken: tokenS2,
            file: {
              path: "src/a.ts",
              previousPath: null,
              sourceKind: "working-tree",
            },
          },
          { transport: driftTransport, enableReadCache: false },
        );
        expect(clientBOk?.sources[0]?.diff).toContain("+new");

        // Underlying snapshot.source HEAD moves -> also fails closed (legacy caller without snapshotToken)!
        stageHeadCommit = baseSha;
        const driftErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              file: { path: "src/a.ts", previousPath: null, sourceKind: "working-tree" },
            },
            { transport: driftTransport, enableReadCache: false },
          ),
        );
        expect(driftErr.detail).toContain(
          "Sandboxed workspace changed since the diff list was loaded",
        );

        // Expired stage-1 baseline (TTL elapsed) fails closed instead of silently skipping drift check.
        rememberRemoteReviewSnapshot({
          transport: driftTransport,
          mcpEndpoint: binding.mcpEndpoint,
          remoteProject: binding.remoteProject,
          targetKey: JSON.stringify(["", { kind: "workspace" }]),
          fingerprint: "fp_expired",
          ttlMs: 0,
        });
        const expiredErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              file: { path: "src/a.ts", previousPath: null, sourceKind: "working-tree" },
            },
            { transport: driftTransport, enableReadCache: false },
          ),
        );
        expect(expiredErr.detail).toContain(
          "Sandboxed workspace changed since the diff list was loaded",
        );

        // P2-2 & P2-3: read_git_blob pins resolved HEAD SHA across chunks, rejects commit drift,
        // detects 80 KiB mid-line truncation, and validates whole-file byte_length.
        const seenPinnedCommits: string[] = [];
        const pinnedTransport = makeMcpFetch((tool, args) => {
          if (tool === "read_git_blob") {
            seenPinnedCommits.push(String(args.commit));
            if (args.path === "src/pin-ok.ts") {
              const startLine = typeof args.start_line === "number" ? args.start_line : undefined;
              const endLine = typeof args.end_line === "number" ? args.end_line : undefined;
              if (startLine === undefined || endLine === undefined) {
                return {
                  output: {
                    commit: headSha,
                    text: "x",
                    truncated: true,
                    total_lines: 2,
                    byte_length: 12,
                  },
                };
              }
              return {
                output: {
                  commit: headSha,
                  text: "line1\nline2\n",
                  truncated: false,
                  start_line: 1,
                  end_line: 2,
                  total_lines: 2,
                  byte_length: 12,
                },
              };
            }
            if (args.path === "src/commit-drift.ts") {
              const startLine = typeof args.start_line === "number" ? args.start_line : undefined;
              if (startLine === undefined) {
                return {
                  output: { commit: headSha, text: "x", truncated: true, total_lines: 500 },
                };
              }
              return {
                output: {
                  commit: baseSha,
                  text: "drifted\n",
                  truncated: false,
                  start_line: 1,
                  end_line: 1,
                  total_lines: 1,
                },
              };
            }
            if (args.path === "src/hex-80k-long-line.ts") {
              const startLine = typeof args.start_line === "number" ? args.start_line : undefined;
              if (startLine === undefined) {
                return { output: { commit: headSha, text: "x", truncated: true, total_lines: 2 } };
              }
              // 80 KiB single-line cut without trailing '\n' on non-final line 1.
              return {
                output: {
                  commit: headSha,
                  text: "a".repeat(80 * 1024),
                  truncated: true,
                  start_line: 1,
                  end_line: 1,
                  total_lines: 2,
                },
              };
            }
            if (args.path === "src/byte-len-mismatch.ts") {
              const startLine = typeof args.start_line === "number" ? args.start_line : undefined;
              if (startLine === undefined) {
                return {
                  output: {
                    commit: headSha,
                    text: "x",
                    truncated: true,
                    total_lines: 1,
                    byte_length: 90_000,
                  },
                };
              }
              return {
                output: {
                  commit: headSha,
                  text: "a".repeat(80_000),
                  truncated: false,
                  start_line: 1,
                  end_line: 1,
                  total_lines: 1,
                  byte_length: 90_000,
                },
              };
            }
          }
          if (tool === "read_files") {
            return {
              output: {
                items: [
                  { index: 0, path: "ok", success: true, output: { text: "ok", has_more: false } },
                ],
              },
            };
          }
          return { output: {} };
        });

        const pinnedOk = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            changeType: "change",
            baseRef: "HEAD",
            headRef: null,
            oldPath: "src/pin-ok.ts",
            newPath: "src/pin-ok.ts",
          },
          { transport: pinnedTransport },
        );
        expect(pinnedOk?.oldContents).toBe("line1\nline2\n");
        expect(seenPinnedCommits).toEqual(["HEAD", headSha]);

        const commitDriftErr = yield* Effect.flip(
          readRemoteDiffFileContentsIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              changeType: "change",
              baseRef: "HEAD",
              headRef: null,
              oldPath: "src/commit-drift.ts",
              newPath: "src/commit-drift.ts",
            },
            { transport: pinnedTransport },
          ),
        );
        expect(commitDriftErr.detail).toContain("Remote git commit changed");

        const hex80kErr = yield* Effect.flip(
          readRemoteDiffFileContentsIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              changeType: "change",
              baseRef: "HEAD",
              headRef: null,
              oldPath: "src/hex-80k-long-line.ts",
              newPath: "src/hex-80k-long-line.ts",
            },
            { transport: pinnedTransport },
          ),
        );
        expect(hex80kErr.detail).toContain("exceeds expansion preview byte limit");

        const byteLenErr = yield* Effect.flip(
          readRemoteDiffFileContentsIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              changeType: "change",
              baseRef: "HEAD",
              headRef: null,
              oldPath: "src/byte-len-mismatch.ts",
              newPath: "src/byte-len-mismatch.ts",
            },
            { transport: pinnedTransport },
          ),
        );
        expect(byteLenErr.detail).toContain("exceeds expansion preview byte limit");

        // Sub-repo read_workspace_changes truncated Phase 1 encodes @snap: in diffHash;
        // Phase 2 succeeds with matching token and fails closed after sub-repo state drifts.
        let subRepoAdditions = 10;
        const subRepoTransport = makeMcpFetch(
          (tool) => {
            if (tool === "read_workspace_changes") {
              return {
                output: {
                  branch: "main",
                  head: { commit: headSha },
                  clean: false,
                  files_truncated: false,
                  hunks_truncated: true,
                  files: [
                    {
                      path: "pkg/a.ts",
                      status: "modified",
                      kind: "tracked",
                      additions: subRepoAdditions,
                      deletions: 1,
                    },
                  ],
                  diff: {
                    files: [
                      {
                        path: "pkg/a.ts",
                        status: "modified",
                        hunks: [{ diff: "@@ -1,1 +1,1 @@\n-old\n+new", header: "@@ -1,1 +1,1 @@" }],
                      },
                    ],
                    truncated: true,
                  },
                },
              };
            }
            return { output: {} };
          },
          ["get_git_status", "read_workspace_changes"],
          {
            git_snapshot: true,
            multi_repo: true,
            sub_repo_git_tools: ["get_git_status", "read_workspace_changes"],
          },
        );
        const subRepoCwd = `${fixture.placeholder}/packages/sub`;
        const subPhase1 = yield* readRemoteDiffPreviewIfRemote(
          { cwd: subRepoCwd, sourceKind: "working-tree" },
          { transport: subRepoTransport, enableReadCache: false },
        );
        const subToken = subPhase1?.sources[0]?.diffHash ?? "";
        expect(subPhase1?.sources[0]?.truncated).toBe(true);
        expect(subToken).toContain("@snap:");

        const subPhase2Ok = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: subRepoCwd,
            sourceKind: "working-tree",
            completionToken: subToken,
            file: { path: "pkg/a.ts", previousPath: null, sourceKind: "working-tree" },
          },
          { transport: subRepoTransport, enableReadCache: false },
        );
        expect(subPhase2Ok?.sources[0]?.diff).toContain("+new");

        subRepoAdditions = 25;
        const subDriftErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            {
              cwd: subRepoCwd,
              sourceKind: "working-tree",
              completionToken: subToken,
              file: { path: "pkg/a.ts", previousPath: null, sourceKind: "working-tree" },
            },
            { transport: subRepoTransport, enableReadCache: false },
          ),
        );
        expect(subDriftErr.detail).toContain(
          "Sandboxed workspace changed since the diff list was loaded",
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("normalizeGitCommitDateToUtc normalizes non-UTC timezone offsets in read_git_log output to UTC ISO strings", () => {
  expect(normalizeGitCommitDateToUtc("2026-04-15T10:30:00+08:00")).toBe("2026-04-15T02:30:00.000Z");
  expect(normalizeGitCommitDateToUtc("2026-04-15 10:30:00 +0800")).toBe("2026-04-15T02:30:00.000Z");
  expect(normalizeGitCommitDateToUtc("2026-04-15T02:30:00-07:00")).toBe("2026-04-15T09:30:00.000Z");
  expect(normalizeGitCommitDateToUtc("2026-04-15T02:30:00Z")).toBe("2026-04-15T02:30:00Z");

  const parsed = parseReadGitLogOutput(
    JSON.stringify({
      commits: [
        {
          hash: "a".repeat(40),
          parents: [],
          subject: "Normalize timezone",
          author_date: "2026-04-15T10:30:00+08:00",
          refs: ["HEAD -> main"],
        },
        {
          hash: "b".repeat(40),
          parents: [],
          subject: "RFC2822 offset",
          author_date: "Wed, 15 Apr 2026 10:30:00 +0800",
          refs: [],
        },
      ],
      truncated: false,
    }),
  );
  expect(parsed.commits.map((c) => c.committedAt)).toEqual([
    "2026-04-15T02:30:00.000Z",
    "2026-04-15T02:30:00.000Z",
  ]);
});
