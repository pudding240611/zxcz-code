import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  parseReadGitLogOutput,
  readRemoteBranchCommitsIfRemote,
  readRemoteBranchStatusIfRemote,
  readRemoteDiffFileContentsIfRemote,
  readRemoteDiffPreviewIfRemote,
  readRemoteLocalStatusIfRemote,
} from "./RemoteGitAdapter.ts";
import { parseZxczV1InitCapabilities } from "./RemotePolicy.ts";
import type { RemoteBinding } from "./RemoteBinding.ts";

const PROJECT_ID = ProjectId.make("umbrella-subrepo-test");
const BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:umbrella-subrepo-test",
  runnerId: "seattle",
  access: "read-only",
};

const ALL_SUB_REPO_TOOLS = [
  "get_git_status",
  "read_workspace_changes",
  "review_changes",
  "read_git_log",
  "read_git_blob",
] as const;

const FULL_SUPPORTED_TOOLS = [...ALL_SUB_REPO_TOOLS, "read_files", "list_project_files"] as const;

const COMMIT_BASE = "1111111111111111111111111111111111111111";
const COMMIT_HEAD_FE = "2222222222222222222222222222222222222222";
const COMMIT_HEAD_BE = "3333333333333333333333333333333333333333";

function makeFixture(tokenValue = "subrepo-test-token") {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "remote-subrepo-full-" }),
    );
    const placeholder = path.join(baseDir, ".zxcz-remote", PROJECT_ID);
    const configLayer = ServerConfig.layerTest(baseDir, { prefix: "subrepo-full-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    const init = Effect.gen(function* () {
      const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
      yield* fs.makeDirectory(placeholder, { recursive: true });
      yield* fs.chmod(placeholder, 0o555);
      yield* fs.writeFileString(
        path.join(stateDir, "remote-workspace.json"),
        JSON.stringify({ projects: { [PROJECT_ID]: BINDING } }),
      );
      const tokenFile = path.join(secretsDir, `workspace-${PROJECT_ID}.token`);
      yield* fs.writeFileString(tokenFile, tokenValue);
      yield* fs.chmod(tokenFile, 0o600);
    });
    yield* Effect.addFinalizer(() => fs.chmod(placeholder, 0o755).pipe(Effect.ignore));
    return { placeholder, init, layer: configLayer };
  });
}

interface RecordedToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function makeSubRepoTransport(options: {
  readonly subRepoGitTools?: unknown;
  readonly supportedTools?: ReadonlyArray<string>;
  readonly gitSnapshot?: boolean;
  readonly multiRepo?: boolean;
  readonly calls: Array<RecordedToolCall>;
}): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (body.method === "initialize") {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
              experimental: {
                zxcz: {
                  surface: "zxcz-v1",
                  current_admission_seq: 1,
                  git_snapshot: options.gitSnapshot ?? true,
                  multi_repo: options.multiRepo ?? true,
                  supported_tools: options.supportedTools ?? FULL_SUPPORTED_TOOLS,
                  ...(options.subRepoGitTools !== undefined
                    ? { sub_repo_git_tools: options.subRepoGitTools }
                    : {}),
                },
              },
            },
          },
        },
        { headers: { "mcp-session-id": "sess-subrepo" } },
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "tools/call") {
      const name = body.params?.name ?? "";
      const args = body.params?.arguments ?? {};
      options.calls.push({ name, args });

      if (name === "get_git_status") {
        const sub = args.sub_repo;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              success: true,
              output: {
                is_git_repo: sub === "frontend" || sub === "backend",
                branch: sub === "frontend" ? "feat/fe" : sub === "backend" ? "feat/be" : null,
                sub_repos:
                  sub === undefined
                    ? [
                        { path: "frontend", branch: "feat/fe", dirty_count: 1, clean: false },
                        { path: "backend", branch: "feat/be", dirty_count: 0, clean: true },
                      ]
                    : [],
                sub_repos_truncated: false,
              },
            },
          },
        });
      }

      if (name === "read_workspace_changes") {
        const sub = args.sub_repo;
        if (sub === undefined) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  non_git_project: true,
                  sub_repos: [
                    { path: "frontend", branch: "feat/fe", dirty_count: 1, clean: false },
                    { path: "backend", branch: "feat/be", dirty_count: 0, clean: true },
                  ],
                  sub_repos_truncated: false,
                },
              },
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              success: true,
              output: {
                non_git_project: false,
                clean: false,
                branch: sub === "frontend" ? "feat/fe" : "feat/be",
                head: { commit: sub === "frontend" ? COMMIT_HEAD_FE : COMMIT_HEAD_BE },
                files: [
                  {
                    path: sub === "frontend" ? "src/App.tsx" : "src/server.ts",
                    status: "modified",
                    kind: "tracked",
                    additions: 1,
                    deletions: 1,
                  },
                ],
                diff: {
                  files: [
                    {
                      path: sub === "frontend" ? "src/App.tsx" : "src/server.ts",
                      status: "modified",
                      hunks: [
                        {
                          header: "@@ -1,1 +1,1 @@",
                          diff: "@@ -1,1 +1,1 @@\n-const oldVal = 1;\n+const newVal = 2;",
                          truncated: false,
                        },
                      ],
                    },
                  ],
                  truncated: false,
                },
              },
            },
          },
        });
      }

      if (name === "read_git_log") {
        const sub = args.sub_repo;
        const headSha = sub === "backend" ? COMMIT_HEAD_BE : COMMIT_HEAD_FE;
        const subject = sub === "backend" ? "feat(be): add api" : "feat(fe): add button";
        const limit = typeof args.limit === "number" ? args.limit : 10;
        if (limit === 1) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  head_commit: headSha,
                  commits: [
                    {
                      hash: headSha,
                      subject,
                      author_date: "2026-12-26T00:00:00Z",
                      refs: [sub === "backend" ? "HEAD -> feat/be" : "HEAD -> feat/fe"],
                      parents: [COMMIT_BASE],
                    },
                  ],
                  truncated: false,
                },
              },
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              success: true,
              output: {
                head_commit: headSha,
                commits: [
                  {
                    hash: headSha,
                    subject,
                    author_date: "2026-12-26T00:00:00Z",
                    refs: [sub === "backend" ? "HEAD -> feat/be" : "HEAD -> feat/fe"],
                    parents: [COMMIT_BASE],
                  },
                  {
                    hash: COMMIT_BASE,
                    subject: "chore: initial main",
                    author_date: "2026-12-25T00:00:00Z",
                    refs: ["main"],
                    parents: [],
                  },
                ],
                truncated: false,
              },
            },
          },
        });
      }

      if (name === "review_changes") {
        const sub = args.sub_repo;
        const scope = (args.scope ?? {}) as Record<string, unknown>;
        const headSha = sub === "backend" ? COMMIT_HEAD_BE : COMMIT_HEAD_FE;
        const filePath = sub === "backend" ? "src/server.ts" : "src/App.tsx";
        const cont = args.continuation;
        if (scope.kind === "commit") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  summary: {
                    non_git_project: false,
                    branch: sub === "backend" ? "feat/be" : "feat/fe",
                    head: { commit: headSha },
                  },
                  snapshot: {
                    source: {
                      kind: "commit",
                      requested_head: headSha,
                      requested_base: COMMIT_BASE,
                      head_commit: headSha,
                    },
                  },
                  files: [
                    {
                      path: filePath,
                      status: "modified",
                      kind: "tracked",
                      additions: 1,
                      deletions: 1,
                    },
                  ],
                  diff: {
                    files: [
                      {
                        path: filePath,
                        status: "modified",
                        hunks: [
                          {
                            header: "@@ -1,1 +1,1 @@",
                            diff: "@@ -1,1 +1,1 @@\n-const commitBefore = 1;\n+const commitAfter = 2;",
                            truncated: false,
                          },
                        ],
                      },
                    ],
                    has_more: false,
                    truncated: false,
                  },
                },
              },
            },
          });
        }
        if (scope.kind === "committed" && cont === undefined) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  summary: {
                    non_git_project: false,
                    branch: sub === "backend" ? "feat/be" : "feat/fe",
                    head: { commit: headSha },
                  },
                  snapshot: {
                    source: {
                      kind: "committed",
                      requested_head: headSha,
                      requested_base: COMMIT_BASE,
                      merge_base: COMMIT_BASE,
                      head_commit: headSha,
                    },
                  },
                  files: [
                    {
                      path: filePath,
                      status: "modified",
                      kind: "tracked",
                      additions: 1,
                      deletions: 0,
                    },
                  ],
                  diff: {
                    files: [
                      {
                        path: filePath,
                        status: "modified",
                        hunks: [
                          {
                            header: "@@ -1,1 +1,2 @@",
                            diff: "@@ -1,1 +1,2 @@\n const base = 1;\n+const page1 = 2;",
                            truncated: false,
                          },
                        ],
                      },
                    ],
                    has_more: true,
                    truncated: false,
                  },
                  continuation: `wcrc1.${String(sub)}.page2`,
                },
              },
            },
          });
        }
        if (scope.kind === "committed" && typeof cont === "string") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                success: true,
                output: {
                  summary: {
                    non_git_project: false,
                    branch: sub === "backend" ? "feat/be" : "feat/fe",
                    head: { commit: headSha },
                  },
                  files: [
                    {
                      path: filePath,
                      status: "modified",
                      kind: "tracked",
                      additions: 1,
                      deletions: 0,
                    },
                  ],
                  diff: {
                    files: [
                      {
                        path: filePath,
                        status: "modified",
                        hunks: [],
                      },
                    ],
                    has_more: false,
                    truncated: false,
                  },
                },
              },
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              success: true,
              output: {
                summary: {
                  non_git_project: false,
                  branch: sub === "backend" ? "feat/be" : "feat/fe",
                  head: { commit: headSha },
                },
                files: [],
                diff: { files: [], has_more: false, truncated: false },
              },
            },
          },
        });
      }

      if (name === "read_git_blob") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              success: true,
              output: {
                text: `blob:${String(args.sub_repo)}:${String(args.commit)}:${String(args.path)}\n`,
                truncated: false,
              },
            },
          },
        });
      }

      if (name === "read_files") {
        const items = (args.items ?? []) as Array<{ path: string }>;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              success: true,
              output: {
                items: items.map((item) => ({
                  success: true,
                  output: { text: `wt:${item.path}\n`, has_more: false },
                })),
              },
            },
          },
        });
      }
    }
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
  }) as unknown as typeof fetch;
}

describe("zxcz-v1 sub_repo_git_tools capability parsing and RemoteGitAdapter consumption", () => {
  it("parses sub_repo_git_tools strictly and fails closed on empty or malformed arrays", () => {
    const full = parseZxczV1InitCapabilities({
      capabilities: {
        experimental: {
          zxcz: {
            surface: "zxcz-v1",
            current_admission_seq: 1,
            git_snapshot: true,
            multi_repo: true,
            sub_repo_git_tools: [...ALL_SUB_REPO_TOOLS],
          },
        },
      },
    });
    expect(full?.subRepoGitTools).toEqual(new Set(ALL_SUB_REPO_TOOLS));

    const empty = parseZxczV1InitCapabilities({
      capabilities: {
        experimental: {
          zxcz: {
            surface: "zxcz-v1",
            current_admission_seq: 1,
            git_snapshot: true,
            multi_repo: true,
            sub_repo_git_tools: [],
          },
        },
      },
    });
    expect(empty?.subRepoGitTools).toEqual(new Set());

    const malformed = parseZxczV1InitCapabilities({
      capabilities: {
        experimental: {
          zxcz: {
            surface: "zxcz-v1",
            current_admission_seq: 1,
            git_snapshot: true,
            multi_repo: true,
            sub_repo_git_tools: ["get_git_status", "../escape"],
          },
        },
      },
    });
    expect(malformed?.subRepoGitTools).toEqual(new Set());

    const legacy = parseZxczV1InitCapabilities({
      capabilities: {
        experimental: {
          zxcz: {
            surface: "zxcz-v1",
            current_admission_seq: 1,
            git_snapshot: true,
            multi_repo: true,
          },
        },
      },
    });
    expect(legacy?.subRepoGitTools).toBeUndefined();
  });

  effectIt.effect(
    "consumes sub_repo end-to-end across status, log, branch-range pagination, commit diff, and blob/file expansion",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture("subrepo-full-e2e-token");
        const calls: Array<RecordedToolCall> = [];
        const transport = makeSubRepoTransport({
          subRepoGitTools: [...ALL_SUB_REPO_TOOLS],
          calls,
        });

        yield* Effect.gen(function* () {
          yield* fixture.init;
          // 1. Umbrella root advertises subRepos + subRepoHistorySupported: true.
          const rootStatus = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport,
            enableSessionPool: true,
          });
          expect(rootStatus?.isRepo).toBe(false);
          expect(rootStatus?.subRepos?.map((r) => r.path)).toEqual(["frontend", "backend"]);
          expect(rootStatus?.subRepoHistorySupported).toBe(true);

          // 2. Switching between frontend and backend sub-repos returns distinct branch status & commits.
          const feBranch = yield* readRemoteBranchStatusIfRemote(
            `${fixture.placeholder}/frontend`,
            { transport, enableSessionPool: true, enableReadCache: true },
          );
          const beBranch = yield* readRemoteBranchStatusIfRemote(`${fixture.placeholder}/backend`, {
            transport,
            enableSessionPool: true,
            enableReadCache: true,
          });
          expect(feBranch).toEqual({ isRepo: true, refName: "feat/fe" });
          expect(beBranch).toEqual({ isRepo: true, refName: "feat/be" });

          const feCommits = yield* readRemoteBranchCommitsIfRemote(
            { cwd: `${fixture.placeholder}/frontend` },
            { transport, enableSessionPool: true, enableReadCache: true },
          );
          const beCommits = yield* readRemoteBranchCommitsIfRemote(
            { cwd: `${fixture.placeholder}/backend` },
            { transport, enableSessionPool: true, enableReadCache: true },
          );
          expect(feCommits?.commits.map((c) => c.sha)).toEqual([COMMIT_HEAD_FE]);
          expect(beCommits?.commits.map((c) => c.sha)).toEqual([COMMIT_HEAD_BE]);

          // 3. Branch-range diff preview carries sub_repo across workspace, committed, pagination continuation, and log.
          const feBranchDiff = yield* readRemoteDiffPreviewIfRemote(
            { cwd: `${fixture.placeholder}/frontend`, sourceKind: "branch-range" },
            { transport, enableSessionPool: true },
          );
          expect(feBranchDiff?.sources[0]?.kind).toBe("branch-range");
          expect(feBranchDiff?.sources[0]?.diff).toContain("+const page1 = 2;");
          const reviewCalls = calls.filter((c) => c.name === "review_changes");
          expect(reviewCalls.length).toBeGreaterThanOrEqual(2);
          for (const call of reviewCalls) {
            expect(call.args.sub_repo).toBe("frontend");
          }
          expect(reviewCalls.some((c) => c.args.continuation === "wcrc1.frontend.page2")).toBe(
            true,
          );

          // 4. Commit diff preview carries sub_repo on review_changes and read_git_log.
          const beCommitDiff = yield* readRemoteDiffPreviewIfRemote(
            { cwd: `${fixture.placeholder}/backend`, commitSha: COMMIT_HEAD_BE },
            { transport, enableSessionPool: true },
          );
          expect(beCommitDiff?.sources[0]?.kind).toBe("commit");
          expect(beCommitDiff?.sources[0]?.commitSubject).toBe("feat(be): add api");
          expect(beCommitDiff?.sources[0]?.diff).toContain("+const commitAfter = 2;");

          // 5. Full-file expansion works for working-tree modified, commit, and branch-range files.
          const wtModified = yield* readRemoteDiffFileContentsIfRemote(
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
          );
          expect(wtModified).toEqual({
            oldContents: "blob:frontend:HEAD:src/App.tsx\n",
            newContents: "wt:frontend/src/App.tsx\n",
          });

          const commitExpanded = yield* readRemoteDiffFileContentsIfRemote(
            {
              cwd: `${fixture.placeholder}/backend`,
              sourceKind: "commit",
              changeType: "change",
              oldPath: "src/server.ts",
              newPath: "src/server.ts",
              baseRef: COMMIT_BASE,
              headRef: COMMIT_HEAD_BE,
            },
            { transport, enableSessionPool: true },
          );
          expect(commitExpanded).toEqual({
            oldContents: `blob:backend:${COMMIT_BASE}:src/server.ts\n`,
            newContents: `blob:backend:${COMMIT_HEAD_BE}:src/server.ts\n`,
          });

          // Verify zero sub-repo operations fell back to root without sub_repo.
          const subRepoCalls = calls.slice(1);
          for (const call of subRepoCalls) {
            if (call.name === "read_files") {
              const items = call.args.items as Array<{ path: string }>;
              expect(items.every((item) => item.path.startsWith("frontend/"))).toBe(true);
            } else {
              expect(call.args.sub_repo).toBeDefined();
            }
          }
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "fails closed without falling back to parent root when sub_repo_git_tools omits required tools or is empty/malformed",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture("subrepo-partial-token");

        // Case A: Partial capability (only get_git_status & read_workspace_changes, missing review_changes/read_git_log/read_git_blob).
        const partialCalls: Array<RecordedToolCall> = [];
        const partialTransport = makeSubRepoTransport({
          subRepoGitTools: ["get_git_status", "read_workspace_changes"],
          calls: partialCalls,
        });

        yield* Effect.gen(function* () {
          yield* fixture.init;
          const rootStatus = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport: partialTransport,
            enableSessionPool: true,
          });
          expect(rootStatus?.subRepoHistorySupported).toBeUndefined();

          const beforeFailCount = partialCalls.length;
          const logErr = yield* Effect.flip(
            readRemoteBranchCommitsIfRemote(
              { cwd: `${fixture.placeholder}/frontend` },
              { transport: partialTransport, enableSessionPool: true },
            ),
          );
          expect(logErr.detail).toContain("read_git_log");

          const commitErr = yield* Effect.flip(
            readRemoteDiffPreviewIfRemote(
              { cwd: `${fixture.placeholder}/frontend`, commitSha: COMMIT_HEAD_FE },
              { transport: partialTransport, enableSessionPool: true },
            ),
          );
          expect(commitErr.detail).toContain("review_changes");

          const blobErr = yield* Effect.flip(
            readRemoteDiffFileContentsIfRemote(
              {
                cwd: `${fixture.placeholder}/frontend`,
                sourceKind: "commit",
                changeType: "change",
                oldPath: "src/App.tsx",
                newPath: "src/App.tsx",
                baseRef: COMMIT_BASE,
                headRef: COMMIT_HEAD_FE,
              },
              { transport: partialTransport, enableSessionPool: true },
            ),
          );
          expect(blobErr.detail).toContain("read_git_blob");

          const wtModifiedErr = yield* Effect.flip(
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
              { transport: partialTransport, enableSessionPool: true },
            ),
          );
          expect(wtModifiedErr.detail).toContain("read_git_blob");

          // Zero tool calls were forwarded to the runner for any refused operation!
          expect(partialCalls.length).toBe(beforeFailCount);
        }).pipe(Effect.provide(fixture.layer));

        // Case B: Empty sub_repo_git_tools: [] fails closed even on get_git_status & read_workspace_changes.
        const emptyFixture = yield* makeFixture("subrepo-empty-token");
        const emptyCalls: Array<RecordedToolCall> = [];
        const emptyTransport = makeSubRepoTransport({
          subRepoGitTools: [],
          calls: emptyCalls,
        });

        yield* Effect.gen(function* () {
          yield* emptyFixture.init;
          const statusErr = yield* Effect.flip(
            readRemoteBranchStatusIfRemote(`${emptyFixture.placeholder}/frontend`, {
              transport: emptyTransport,
              enableSessionPool: true,
            }),
          );
          expect(statusErr.detail).toContain("get_git_status");

          const localErr = yield* Effect.flip(
            readRemoteLocalStatusIfRemote(`${emptyFixture.placeholder}/frontend`, {
              transport: emptyTransport,
              enableSessionPool: true,
            }),
          );
          expect(localErr.detail).toContain("read_workspace_changes");
          expect(emptyCalls).toEqual([]);
        }).pipe(Effect.provide(emptyFixture.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("parses optional read_git_log suggested_call.arguments.continuation safely", () => {
    const token = "wclg1.0123456789abcdef0123456789abcdef";
    const withSuggestedCall = parseReadGitLogOutput(
      JSON.stringify({
        head_commit: COMMIT_HEAD_FE,
        commits: [
          {
            hash: COMMIT_HEAD_FE,
            subject: "feat(fe): page 0",
            author_date: "2026-12-26T00:00:00Z",
            refs: ["HEAD -> feat/fe"],
            parents: [COMMIT_BASE],
          },
        ],
        truncated: true,
        next_skip: 100,
        suggested_call: {
          tool: "read_git_log",
          followability: "mechanically_followable",
          arguments: {
            project: BINDING.remoteProject,
            sub_repo: "frontend",
            continuation: ` ${token} `,
            head_commit: COMMIT_HEAD_FE,
            limit: 100,
            skip: 100,
            first_parent: true,
          },
        },
      }),
    );
    expect(withSuggestedCall.continuation).toBe(token);

    const legacyWithoutSuggested = parseReadGitLogOutput(
      JSON.stringify({
        head_commit: COMMIT_HEAD_FE,
        commits: [],
        truncated: true,
      }),
    );
    expect(legacyWithoutSuggested.continuation).toBeUndefined();

    const wrongToolOrBlank = parseReadGitLogOutput(
      JSON.stringify({
        head_commit: COMMIT_HEAD_FE,
        commits: [],
        truncated: true,
        suggested_call: {
          tool: "review_changes",
          arguments: { continuation: token },
        },
      }),
    );
    expect(wrongToolOrBlank.continuation).toBeUndefined();

    const blankContinuation = parseReadGitLogOutput(
      JSON.stringify({
        head_commit: COMMIT_HEAD_FE,
        commits: [],
        truncated: true,
        suggested_call: {
          tool: "read_git_log",
          arguments: { continuation: "   " },
        },
      }),
    );
    expect(blankContinuation.continuation).toBeUndefined();
  });

  effectIt.effect(
    "forwards read_git_log continuation across >100-commit sub_repo pages for both preloadedFirstPage and direct pagination, and stays compatible with legacy runners",
    () =>
      Effect.gen(function* () {
        const makeSha = (index: number) => index.toString(16).padStart(40, "0");
        const totalCommits = 215;
        // Index 0 is HEAD (most recent), index 214 is base (`main`).
        const allCommits = Array.from({ length: totalCommits }, (_, idx) => {
          const sha = makeSha(totalCommits - idx);
          const parentSha = idx + 1 < totalCommits ? makeSha(totalCommits - idx - 1) : undefined;
          return {
            hash: sha,
            subject: idx === totalCommits - 1 ? "chore: main base" : `feat(fe): commit #${idx}`,
            author_date: "2026-12-26T00:00:00Z",
            refs: idx === 0 ? ["HEAD -> feat/fe"] : idx === totalCommits - 1 ? ["main"] : [],
            parents: parentSha ? [parentSha] : [],
          };
        });
        const headSha = allCommits[0]!.hash;
        const baseSha = allCommits[totalCommits - 1]!.hash;
        const makeBoundLogToken = (
          subRepo: unknown,
          head: unknown,
          firstParent: boolean,
          step: number,
        ) => {
          const seed = `${BINDING.remoteProject}\0${String(subRepo ?? "")}\0${String(head ?? "")}\0${firstParent ? "1" : "0"}\0${step}`;
          let h1 = 0x811c9dc5;
          let h2 = 0x9e3779b9;
          let h3 = 0x85ebca6b;
          let h4 = 0xc2b2ae35;
          for (let i = 0; i < seed.length; i += 1) {
            const ch = seed.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
            h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
            h3 = Math.imul(h3 ^ (ch * 31), 0xc2b2ae35) >>> 0;
            h4 = Math.imul(h4 ^ (ch ^ (i << 3)), 0x27d4eb2f) >>> 0;
          }
          return `wclg1.${[h1, h2, h3, h4].map((v) => v.toString(16).padStart(8, "0")).join("")}`;
        };
        const tokenPage1 = makeBoundLogToken("frontend", headSha, true, 1);
        const tokenPage2 = makeBoundLogToken("frontend", headSha, true, 2);

        const makePaginatedLogTransport = (options: {
          readonly emitContinuation: boolean;
          readonly requireContinuation: boolean;
          readonly calls: Array<RecordedToolCall>;
        }): typeof fetch => {
          return (async (_url: unknown, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as {
              id?: number;
              method: string;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            if (body.method === "initialize") {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    protocolVersion: "2025-03-26",
                    capabilities: {
                      tools: {},
                      experimental: {
                        zxcz: {
                          surface: "zxcz-v1",
                          current_admission_seq: 1,
                          git_snapshot: true,
                          multi_repo: true,
                          supported_tools: FULL_SUPPORTED_TOOLS,
                          sub_repo_git_tools: ALL_SUB_REPO_TOOLS,
                        },
                      },
                    },
                  },
                },
                { headers: { "mcp-session-id": "sess-subrepo-log-cont" } },
              );
            }
            if (body.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            if (body.method === "tools/call") {
              const name = body.params?.name ?? "";
              const args = body.params?.arguments ?? {};
              options.calls.push({ name, args });

              if (name === "read_workspace_changes") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    structuredContent: {
                      success: true,
                      output: {
                        non_git_project: false,
                        clean: true,
                        branch: "feat/fe",
                        head: { commit: headSha },
                        files: [],
                        diff: { files: [], truncated: false },
                      },
                    },
                  },
                });
              }

              if (name === "review_changes") {
                const scope = (args.scope ?? {}) as Record<string, unknown>;
                return Response.json({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    structuredContent: {
                      success: true,
                      output: {
                        summary: {
                          non_git_project: false,
                          branch: "feat/fe",
                          head: { commit: headSha },
                        },
                        snapshot: {
                          source: {
                            kind: String(scope.kind ?? "workspace"),
                            requested_base: scope.kind === "committed" ? baseSha : null,
                            requested_head: headSha,
                            merge_base: scope.kind === "committed" ? baseSha : null,
                            head_commit: headSha,
                          },
                        },
                        files:
                          scope.kind === "committed"
                            ? [
                                {
                                  path: "src/App.tsx",
                                  status: "modified",
                                  kind: "tracked",
                                  additions: 1,
                                  deletions: 0,
                                },
                              ]
                            : [],
                        diff: {
                          files:
                            scope.kind === "committed"
                              ? [
                                  {
                                    path: "src/App.tsx",
                                    status: "modified",
                                    hunks: [
                                      {
                                        header: "@@ -1,1 +1,2 @@",
                                        diff: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;",
                                        truncated: false,
                                      },
                                    ],
                                  },
                                ]
                              : [],
                          has_more: false,
                          truncated: false,
                        },
                      },
                    },
                  },
                });
              }

              if (name === "read_git_log") {
                const skip = typeof args.skip === "number" ? args.skip : 0;
                const limit = typeof args.limit === "number" ? args.limit : 100;
                const firstParent = args.first_parent === true;
                if (options.requireContinuation && skip > 0) {
                  const expectedStep = skip === 100 ? 1 : 2;
                  const expectedToken = makeBoundLogToken(
                    args.sub_repo,
                    args.head_commit,
                    firstParent,
                    expectedStep,
                  );
                  const valid =
                    typeof args.sub_repo === "string" &&
                    args.sub_repo.length > 0 &&
                    args.head_commit === headSha &&
                    args.continuation === expectedToken;
                  if (!valid) {
                    return Response.json({
                      jsonrpc: "2.0",
                      id: body.id,
                      result: {
                        isError: true,
                        structuredContent: {
                          success: false,
                          error_kind: "continuation_mismatch",
                          error: "continuation_mismatch",
                        },
                      },
                    });
                  }
                }
                const slice = allCommits.slice(skip, skip + limit);
                const truncated = skip + slice.length < allCommits.length;
                const nextStep = skip === 0 ? 1 : 2;
                const nextToken = makeBoundLogToken(args.sub_repo, headSha, firstParent, nextStep);
                return Response.json({
                  jsonrpc: "2.0",
                  id: body.id,
                  result: {
                    structuredContent: {
                      success: true,
                      output: {
                        head_commit: headSha,
                        commits: slice,
                        truncated,
                        ...(truncated ? { next_skip: skip + slice.length } : {}),
                        ...(truncated && options.emitContinuation
                          ? {
                              suggested_call: {
                                tool: "read_git_log",
                                followability: "mechanically_followable",
                                arguments: {
                                  project: BINDING.remoteProject,
                                  sub_repo: args.sub_repo,
                                  continuation: nextToken,
                                  head_commit: headSha,
                                  limit,
                                  skip: skip + slice.length,
                                  ...(args.first_parent === true ? { first_parent: true } : {}),
                                },
                              },
                            }
                          : {}),
                      },
                    },
                  },
                });
              }

              throw new Error(`Unexpected tool call: ${name}`);
            }
            throw new Error(`Unexpected MCP method: ${body.method}`);
          }) as typeof fetch;
        };

        // 1. Strict zxcz-runner PR #22 enforcement: preloadedFirstPage (branch commits + branch-range preview)
        //    and direct pagination (explicit baseRef: "main").
        const strictFixture = yield* makeFixture("subrepo-log-cont-strict");
        const strictCalls: Array<RecordedToolCall> = [];
        const strictTransport = makePaginatedLogTransport({
          emitContinuation: true,
          requireContinuation: true,
          calls: strictCalls,
        });

        yield* Effect.gen(function* () {
          yield* strictFixture.init;

          // Path A1: preloadedFirstPage via readRemoteBranchCommitsIfRemote (baseRef omitted).
          const preloadedCommits = yield* readRemoteBranchCommitsIfRemote(
            { cwd: `${strictFixture.placeholder}/frontend` },
            { transport: strictTransport, enableSessionPool: true },
          );
          expect(preloadedCommits?.commits.length).toBe(100);
          expect(preloadedCommits?.commits[0]?.sha).toBe(headSha);
          expect(preloadedCommits?.truncated).toBe(true);

          const preloadedLogCalls = strictCalls.filter((c) => c.name === "read_git_log");
          expect(preloadedLogCalls.map((c) => c.args.skip ?? 0)).toEqual([0, 100, 200]);
          expect(preloadedLogCalls.map((c) => c.args.continuation)).toEqual([
            undefined,
            tokenPage1,
            tokenPage2,
          ]);
          expect(preloadedLogCalls.every((c) => c.args.first_parent === true)).toBe(true);
          expect(preloadedLogCalls.every((c) => c.args.sub_repo === "frontend")).toBe(true);

          // Path A2: preloadedFirstPage via readRemoteDiffPreviewIfRemote (branch-range).
          const beforePreviewIdx = strictCalls.length;
          const preview = yield* readRemoteDiffPreviewIfRemote(
            { cwd: `${strictFixture.placeholder}/frontend`, sourceKind: "branch-range" },
            { transport: strictTransport, enableSessionPool: true },
          );
          expect(preview?.incomplete).toBeUndefined();
          expect(preview?.sources[0]?.kind).toBe("branch-range");
          expect(preview?.sources[0]?.baseRef).toBe("main");
          expect(preview?.sources[0]?.truncated).toBe(false);
          expect(preview?.sources[0]?.diff).toContain("+const b = 2;");
          const previewLogCalls = strictCalls
            .slice(beforePreviewIdx)
            .filter((c) => c.name === "read_git_log");
          expect(previewLogCalls.map((c) => c.args.skip ?? 0)).toEqual([0, 100, 200]);
          expect(previewLogCalls.map((c) => c.args.continuation)).toEqual([
            undefined,
            tokenPage1,
            tokenPage2,
          ]);
          expect(previewLogCalls.every((c) => c.args.first_parent === true)).toBe(true);
          expect(previewLogCalls.every((c) => c.args.sub_repo === "frontend")).toBe(true);

          // Path B: direct pagination via explicit baseRef (no preloadedFirstPage).
          const beforeDirectIdx = strictCalls.length;
          const directCommits = yield* readRemoteBranchCommitsIfRemote(
            { cwd: `${strictFixture.placeholder}/frontend`, baseRef: "main" },
            { transport: strictTransport, enableSessionPool: true },
          );
          expect(directCommits?.commits.length).toBe(100);
          expect(directCommits?.commits[0]?.sha).toBe(headSha);
          const directLogCalls = strictCalls
            .slice(beforeDirectIdx)
            .filter((c) => c.name === "read_git_log");
          expect(directLogCalls.map((c) => c.args.skip ?? 0)).toEqual([0, 100, 200]);
          expect(directLogCalls.map((c) => c.args.continuation)).toEqual([
            undefined,
            tokenPage1,
            tokenPage2,
          ]);
          expect(directLogCalls.every((c) => c.args.first_parent === true)).toBe(true);
          expect(directLogCalls.every((c) => c.args.sub_repo === "frontend")).toBe(true);
        }).pipe(Effect.provide(strictFixture.layer));

        // 2. Legacy runner compatibility: omits suggested_call/continuation -> client omits continuation on page > 0.
        const legacyFixture = yield* makeFixture("subrepo-log-cont-legacy");
        const legacyCalls: Array<RecordedToolCall> = [];
        const legacyTransport = makePaginatedLogTransport({
          emitContinuation: false,
          requireContinuation: false,
          calls: legacyCalls,
        });

        yield* Effect.gen(function* () {
          yield* legacyFixture.init;
          const legacyPreview = yield* readRemoteDiffPreviewIfRemote(
            { cwd: `${legacyFixture.placeholder}/frontend`, sourceKind: "branch-range" },
            { transport: legacyTransport, enableSessionPool: true },
          );
          expect(legacyPreview?.incomplete).toBeUndefined();
          expect(legacyPreview?.sources[0]?.baseRef).toBe("main");
          expect(legacyPreview?.sources[0]?.truncated).toBe(false);

          const legacyLogCalls = legacyCalls.filter((c) => c.name === "read_git_log");
          expect(legacyLogCalls.map((c) => c.args.skip ?? 0)).toEqual([0, 100, 200]);
          expect(legacyLogCalls.every((c) => !("continuation" in c.args))).toBe(true);
        }).pipe(Effect.provide(legacyFixture.layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
