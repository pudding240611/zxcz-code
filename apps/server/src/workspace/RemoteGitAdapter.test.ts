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
import { type RemoteBinding } from "./RemoteBinding.ts";
import {
  parseReadGitLogOutput,
  parseReadWorkspaceChangesOutput,
  parseReviewChangesOutput,
  readRemoteBranchCommitsIfRemote,
  readRemoteDiffFileContentsIfRemote,
  readRemoteDiffPreviewIfRemote,
  readRemoteLocalStatusIfRemote,
} from "./RemoteGitAdapter.ts";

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
): typeof fetch {
  return async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    expect(init?.headers).toMatchObject({
      "X-WebCodex-MCP-Surface": "zxcz-v1",
      "X-WebCodex-MCP-Profile": "direct",
    });
    if (req.method === "initialize") {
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
                    output: { text: "a".repeat(180 * 1024 + 1), has_more: false },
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
        const scanRequests = [
          { head: summaryHead, skip: undefined },
          ...(laterPage ? [{ head: summaryHead, skip: 100 }] : []),
        ];
        expect(requests).toEqual([...scanRequests, ...scanRequests]);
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
        expect(offlineErr.detail).toBe("Failed to read remote workspace Git status.");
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
