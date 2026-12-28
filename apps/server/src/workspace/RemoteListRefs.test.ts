import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import type { RemoteBinding } from "./RemoteBinding.ts";
import {
  readRemoteDiffPreviewIfRemote,
  readRemoteListRefsIfRemote,
  readRemoteLocalStatusIfRemote,
} from "./RemoteGitAdapter.ts";

const PROJECT_ID = ProjectId.make("remote-list-refs-test");
const BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18481/mcp",
  remoteProject: "agent:seattle:remote-list-refs-test",
  runnerId: "seattle",
  access: "read-only",
};
const SHA_A = "1".repeat(40);
const SHA_B = "2".repeat(40);
const SHA_C = "3".repeat(40);

const refRow = (
  name: string,
  full_ref: string,
  commit = SHA_A,
  extra: Record<string, unknown> = {},
) => ({ name, full_ref, commit, ...extra });

function makeFixture(tokenValue = "list-refs-test-token") {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "remote-list-refs-" }),
    );
    const placeholder = path.join(baseDir, ".zxcz-remote", PROJECT_ID);
    const layer = ServerConfig.layerTest(baseDir, { prefix: "list-refs-" }).pipe(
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
    return { placeholder, init, layer };
  });
}

interface RecordedToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function makeRefsTransport(options: {
  readonly supportedTools: ReadonlyArray<string>;
  readonly subRepoGitTools?: ReadonlyArray<string>;
  readonly calls: Array<RecordedToolCall>;
  readonly handleTool: (name: string, args: Record<string, unknown>) => Record<string, unknown>;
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
                  git_snapshot: true,
                  multi_repo: true,
                  supported_tools: options.supportedTools,
                  ...(options.subRepoGitTools !== undefined
                    ? { sub_repo_git_tools: options.subRepoGitTools }
                    : {}),
                },
              },
            },
          },
        },
        { headers: { "mcp-session-id": "sess-refs" } },
      );
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/call") {
      const name = body.params?.name ?? "";
      const args = body.params?.arguments ?? {};
      options.calls.push({ name, args });
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          content: [{ type: "text", text: "ok" }],
          structuredContent: { success: true, output: options.handleTool(name, args) },
        },
      });
    }
    throw new Error(`Unexpected JSON-RPC method: ${body.method}`);
  }) as typeof fetch;
}

describe("RemoteGitAdapter readRemoteListRefsIfRemote", () => {
  effectIt.effect(
    "lists local, remote, and all refs for remote root, filtering symbolic and malformed refs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const calls: Array<RecordedToolCall> = [];
        const transport = makeRefsTransport({
          supportedTools: ["read_workspace_changes", "read_git_refs"],
          calls,
          handleTool: (name, args) => {
            if (name === "read_workspace_changes") {
              return {
                branch: "feat/demo",
                non_git_project: false,
                files: [],
                insertions: 0,
                deletions: 0,
              };
            }
            if (args.ref_kind === "local") {
              return {
                project: BINDING.remoteProject,
                ref_kind: "local",
                refs: [
                  refRow("main", "refs/heads/main", SHA_A, { is_head: false }),
                  refRow("feat/demo", "refs/heads/feat/demo", SHA_B, { is_head: true }),
                  refRow("../bad-ref", "refs/heads/../bad-ref", SHA_C),
                  refRow("v1.0.0", "refs/tags/v1.0.0", SHA_C),
                ],
                count: 4,
                truncated: false,
              };
            }
            return {
              project: BINDING.remoteProject,
              ref_kind: "remote",
              refs: [
                refRow("origin/HEAD", "refs/remotes/origin/HEAD", SHA_A, { is_symbolic: true }),
                refRow("origin/main", "refs/remotes/origin/main", SHA_A),
                refRow("upstream/release/2.0", "refs/remotes/upstream/release/2.0", SHA_C),
                refRow("bare-remote", "refs/remotes/bare-remote", SHA_C),
              ],
              count: 4,
              truncated: false,
            };
          },
        });

        yield* Effect.gen(function* () {
          yield* fixture.init;
          const status = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, { transport });
          expect(status?.remoteRefsSupported).toBe(true);

          const local = yield* readRemoteListRefsIfRemote(
            { cwd: fixture.placeholder, refKind: "local", limit: 100 },
            { transport },
          );
          expect(local?.refs).toEqual([
            { name: "main", current: false, isDefault: true, worktreePath: null },
            { name: "feat/demo", current: true, isDefault: false, worktreePath: null },
          ]);

          const remote = yield* readRemoteListRefsIfRemote(
            { cwd: fixture.placeholder, refKind: "remote", limit: 100 },
            { transport },
          );
          expect(remote?.hasPrimaryRemote).toBe(true);
          expect(remote?.refs).toEqual([
            {
              name: "origin/main",
              isRemote: true,
              remoteName: "origin",
              current: false,
              isDefault: false,
              worktreePath: null,
            },
            {
              name: "upstream/release/2.0",
              isRemote: true,
              remoteName: "upstream",
              current: false,
              isDefault: false,
              worktreePath: null,
            },
          ]);

          const all = yield* readRemoteListRefsIfRemote(
            { cwd: fixture.placeholder, query: "main" },
            { transport },
          );
          expect(all?.refs.map((r) => r.name)).toEqual([
            "main",
            "feat/demo",
            "origin/main",
            "upstream/release/2.0",
          ]);
          const allCalls = calls.filter(
            (c) => c.name === "read_git_refs" && c.args.query === "main",
          );
          expect(allCalls.map((c) => c.args.ref_kind).toSorted()).toEqual(["local", "remote"]);
          expect(allCalls.every((c) => c.args.limit === 103)).toBe(true);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "supports sub_repo ref listing with isolated cache, refresh bypass, and sub_repo mismatch fail-closed",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const calls: Array<RecordedToolCall> = [];
        let ignoreSubRepoInResponse = false;
        const tools = ["read_workspace_changes", "review_changes", "read_git_log", "read_git_refs"];
        const transport = makeRefsTransport({
          supportedTools: tools,
          subRepoGitTools: tools,
          calls,
          handleTool: (name, args) => {
            if (name === "read_workspace_changes") {
              return {
                non_git_project: true,
                sub_repos: [
                  { path: "frontend", branch: "feat/fe", clean: true, dirty_count: 0 },
                  { path: "backend", branch: "feat/be", clean: true, dirty_count: 0 },
                ],
                sub_repos_truncated: false,
              };
            }
            const branch = args.sub_repo === "frontend" ? "release/fe" : "release/be";
            return {
              project: BINDING.remoteProject,
              ...(ignoreSubRepoInResponse ? {} : { sub_repo: args.sub_repo }),
              ref_kind: "local",
              refs: [refRow(branch, `refs/heads/${branch}`)],
              count: 1,
              truncated: false,
            };
          },
        });

        yield* Effect.gen(function* () {
          yield* fixture.init;
          const umbrellaStatus = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport,
          });
          expect(umbrellaStatus?.subRepoHistorySupported).toBe(true);
          expect(umbrellaStatus?.remoteRefsSupported).toBe(true);

          const feCwd = `${fixture.placeholder}/frontend`;
          const beCwd = `${fixture.placeholder}/backend`;
          const fe1 = yield* readRemoteListRefsIfRemote(
            { cwd: feCwd, refKind: "local" },
            { transport, enableReadCache: true },
          );
          const fe2 = yield* readRemoteListRefsIfRemote(
            { cwd: feCwd, refKind: "local" },
            { transport, enableReadCache: true },
          );
          const be1 = yield* readRemoteListRefsIfRemote(
            { cwd: beCwd, refKind: "local" },
            { transport, enableReadCache: true },
          );
          expect(fe1?.refs.map((r) => r.name)).toEqual(["release/fe"]);
          expect(fe2?.refs.map((r) => r.name)).toEqual(["release/fe"]);
          expect(be1?.refs.map((r) => r.name)).toEqual(["release/be"]);
          expect(calls.filter((c) => c.name === "read_git_refs")).toHaveLength(2);

          yield* readRemoteListRefsIfRemote(
            { cwd: feCwd, refKind: "local", refresh: true },
            { transport, enableReadCache: true },
          );
          expect(calls.filter((c) => c.name === "read_git_refs")).toHaveLength(3);

          ignoreSubRepoInResponse = true;
          const mismatchErr = yield* Effect.flip(
            readRemoteListRefsIfRemote(
              { cwd: feCwd, refKind: "local", refresh: true },
              { transport },
            ),
          );
          expect(mismatchErr._tag).toBe("GitCommandError");
          expect(mismatchErr.detail).toContain("mismatched sub_repo");
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "fails closed on legacy runners for root and sub_repo without invoking read_git_refs",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const calls: Array<RecordedToolCall> = [];
        const legacyTransport = makeRefsTransport({
          supportedTools: ["read_workspace_changes", "review_changes", "read_git_log"],
          subRepoGitTools: ["read_workspace_changes", "review_changes", "read_git_log"],
          calls,
          handleTool: () => ({
            branch: "main",
            non_git_project: false,
            files: [],
            insertions: 0,
            deletions: 0,
          }),
        });
        const rootOnlyTransport = makeRefsTransport({
          supportedTools: ["read_workspace_changes", "read_git_refs"],
          subRepoGitTools: ["read_workspace_changes"],
          calls,
          handleTool: () => ({
            non_git_project: true,
            sub_repos: [{ path: "frontend", branch: "main", clean: true, dirty_count: 0 }],
            sub_repos_truncated: false,
          }),
        });

        yield* Effect.gen(function* () {
          yield* fixture.init;
          expect(
            (yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
              transport: legacyTransport,
            }))?.remoteRefsSupported,
          ).toBe(false);
          const rootErr = yield* Effect.flip(
            readRemoteListRefsIfRemote(
              { cwd: fixture.placeholder, refKind: "local" },
              { transport: legacyTransport },
            ),
          );
          expect(rootErr._tag).toBe("GitCommandError");
          expect(rootErr.detail).toContain("read_git_refs");

          expect(
            (yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
              transport: rootOnlyTransport,
            }))?.remoteRefsSupported,
          ).toBe(false);
          const subRepoErr = yield* Effect.flip(
            readRemoteListRefsIfRemote(
              { cwd: `${fixture.placeholder}/frontend`, refKind: "local" },
              { transport: rootOnlyTransport },
            ),
          );
          expect(subRepoErr._tag).toBe("GitCommandError");
          expect(subRepoErr.detail).toContain("sub_repo");
          expect(calls.filter((c) => c.name === "read_git_refs")).toHaveLength(0);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  effectIt.effect(
    "paginates combined all refs past 500, continues after symbolic filtering, and resolves diverged explicitBaseRef in diff preview",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const calls: Array<RecordedToolCall> = [];
        const makeBatch = (kind: "local" | "remote", count: number) =>
          Array.from({ length: count }, (_, i) =>
            refRow(
              kind === "local" ? `loc-${i}` : `origin/rem-${i}`,
              kind === "local" ? `refs/heads/loc-${i}` : `refs/remotes/origin/rem-${i}`,
            ),
          );
        const pagingTransport = makeRefsTransport({
          supportedTools: ["read_git_refs", "review_changes", "read_git_log"],
          calls,
          handleTool: (name, args) => {
            if (name === "read_git_refs" && args.prefix === "release/1.0") {
              const refs =
                args.ref_kind === "local" ? [refRow("release/1.0", "refs/heads/release/1.0")] : [];
              return {
                project: BINDING.remoteProject,
                ref_kind: args.ref_kind,
                refs,
                count: refs.length,
                truncated: false,
              };
            }
            if (name === "read_git_refs" && args.query === "sym") {
              const limit = Number(args.limit ?? 10);
              const refs = [
                refRow("origin/HEAD", "refs/remotes/origin/HEAD", SHA_A, { is_symbolic: true }),
                refRow("origin/a", "refs/remotes/origin/a"),
                refRow("origin/b", "refs/remotes/origin/b"),
                ...(limit > 5 ? [refRow("origin/c", "refs/remotes/origin/c")] : []),
              ];
              return {
                project: BINDING.remoteProject,
                ref_kind: "remote",
                refs,
                count: refs.length,
                truncated: limit <= 5,
              };
            }
            if (name === "read_git_refs") {
              const kind = args.ref_kind === "remote" ? "remote" : "local";
              return {
                project: BINDING.remoteProject,
                ref_kind: kind,
                refs: makeBatch(kind, 300),
                count: 300,
                truncated: false,
              };
            }
            if (name === "read_git_log") {
              return {
                head_commit: SHA_B,
                commits: [
                  {
                    hash: SHA_B,
                    subject: "feat",
                    author_date: "2026-12-27T00:00:00Z",
                    refs: ["HEAD -> feat/demo"],
                    parents: [],
                  },
                ],
                truncated: false,
              };
            }
            return {
              branch: "feat/demo",
              non_git_project: false,
              files: [
                {
                  path: "a.ts",
                  change_type: "modified",
                  additions: 1,
                  deletions: 0,
                  patch: "@@ -1 +1 @@\n-old\n+new\n",
                },
              ],
              truncated: false,
            };
          },
        });

        yield* Effect.gen(function* () {
          yield* fixture.init;
          const allPage = yield* readRemoteListRefsIfRemote(
            { cwd: fixture.placeholder, refKind: "all", cursor: 400, limit: 100 },
            { transport: pagingTransport },
          );
          expect(allPage?.refs).toHaveLength(100);
          expect(allPage?.nextCursor).toBe(500);
          const lastAllPage = yield* readRemoteListRefsIfRemote(
            { cwd: fixture.placeholder, refKind: "all", cursor: 500, limit: 100 },
            { transport: pagingTransport },
          );
          expect(lastAllPage?.refs).toHaveLength(100);
          expect(lastAllPage?.nextCursor).toBeNull();

          const symPage = yield* readRemoteListRefsIfRemote(
            { cwd: fixture.placeholder, refKind: "remote", query: "sym", cursor: 0, limit: 2 },
            { transport: pagingTransport },
          );
          expect(symPage?.refs.map((r) => r.name)).toEqual(["origin/a", "origin/b"]);
          expect(symPage?.nextCursor).toBe(2);

          const preview = yield* readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, sourceKind: "branch-range", baseRef: "release/1.0" },
            { transport: pagingTransport },
          );
          expect(preview?.sources[0]?.baseRef).toBe("release/1.0");
          expect(
            calls.some(
              (c) =>
                c.name === "review_changes" &&
                (c.args.scope as { base_commit?: string } | undefined)?.base_commit === SHA_A,
            ),
          ).toBe(true);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
