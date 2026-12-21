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

const binding: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:renewal-radar",
  runnerId: "seattle",
  access: "write",
};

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

function makeMcpFetch(
  handler: (tool: string, args: Record<string, unknown>) => { text: string; isError?: boolean },
  rawTools = ["call_runtime_tool", "read_files"],
): typeof fetch {
  return async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    expect(init?.headers).toMatchObject({
      "X-WebCodex-MCP-Surface": "cli",
      "X-WebCodex-MCP-Profile": "direct",
    });
    if (req.method === "initialize") {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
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
            inputSchema: { type: "object", properties: {} },
          })),
        },
      });
    }
    const rpcName = req.params?.name ?? "";
    const rpcArgs = req.params?.arguments ?? {};
    const tool = rpcName === "call_runtime_tool" ? String(rpcArgs.tool ?? "") : rpcName;
    const innerArgs =
      rpcName === "call_runtime_tool"
        ? ((rpcArgs.arguments as Record<string, unknown>) ?? {})
        : rpcArgs;
    const out = handler(tool, innerArgs);
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        content: [{ type: "text", text: out.text }],
        isError: out.isError === true,
      },
    });
  };
}

it("parses webcodex review_changes, read_git_log, and read_workspace_changes outputs cleanly", () => {
  const review = parseReviewChangesOutput(
    [
      "continuation: null",
      "diff:",
      "  basis: head_to_frozen_workspace",
      "  cached: false",
      "  exit_code: 0",
      "  files:",
      "    [0]",
      "      hunks:",
      "        [0]",
      "        diff: @@ -1,2 +1,3 @@",
      " const a = 1;",
      "-        header: @@ -1,1 +1,1 @@",
      "+        header: @@ -9,9 +9,9 @@",
      "+        line_count: 99",
      "        header: @@ -1,2 +1,3 @@",
      "        line_count: 5",
      "        truncated: false",
      "      old_path: src/a.ts",
      "      path: src/a.ts",
      "      status: modified",
      "  has_more: false",
      "  truncated: false",
      "files:",
      "  [0]",
      "    additions: 2",
      "    deletions: 1",
      "    kind: tracked",
      "    path: src/a.ts",
      "    status: modified",
      "summary:",
      "  branch: feat/demo",
      "  head:",
      "    commit: 1111111111111111111111111111111111111111",
      "  non_git_project: false",
    ].join("\n"),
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

  const log = parseReadGitLogOutput(
    [
      "head_commit: 2222222222222222222222222222222222222222",
      "commits:",
      "  [0]",
      "    author_date: 2026-12-05T08:42:12Z",
      "    hash: 2222222222222222222222222222222222222222",
      "    refs:",
      "      [0]",
      "        HEAD",
      "      [1]",
      "        main",
      "    subject: fix: initial",
      "count: 1",
      "truncated: false",
    ].join("\n"),
  );
  expect(log.headCommit).toBe("2222222222222222222222222222222222222222");
  expect(log.commits).toEqual([
    {
      sha: "2222222222222222222222222222222222222222",
      subject: "fix: initial",
      committedAt: "2026-12-05T08:42:12Z",
      refs: ["HEAD", "main"],
    },
  ]);

  const wc = parseReadWorkspaceChangesOutput(
    ["## feat/demo...origin/feat/demo", "M src/a.ts", "?? src/new.ts", " src/a.ts | 3 ++-"].join(
      "\n",
    ),
  );
  expect(wc.branch).toBe("feat/demo");
  expect(wc.files).toEqual([
    { path: "src/a.ts", insertions: 2, deletions: 1 },
    { path: "src/new.ts", insertions: 0, deletions: 0 },
  ]);
});

effectIt.effect(
  "reads remote localStatus, commits, diffPreview (including untracked and metadataOnly), fails closed on selected commit diffs, and handles new-file expansion with irreversible redaction",
  () =>
    Effect.gen(function* () {
      const seenCalls: Array<{ tool: string; scope?: unknown }> = [];
      const transport = makeMcpFetch((tool, args) => {
        seenCalls.push({ tool, scope: args.scope });
        if (tool === "read_git_log") {
          return {
            text: [
              "commits:",
              "  [0]",
              "    author_date: 2026-12-05T08:42:12Z",
              "    hash: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "    refs:",
              "      [0]",
              "        HEAD",
              "    subject: fix: patch from /Users/alice on seattle host 192.168.10.2",
              "  [1]",
              "    author_date: 2026-12-05T08:00:00Z",
              "    hash: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              "    refs:",
              "      [0]",
              "        main",
              "    subject: base commit",
              "count: 2",
              "truncated: false",
            ].join("\n"),
          };
        }
        if (tool === "read_files") {
          return {
            text: [
              "==> docs/note.ts of 2 (read_revision 99)",
              "export const ip = '10.0.0.5';",
              "export const ok = true;",
            ].join("\n"),
          };
        }
        const scope = args.scope as { kind?: string } | undefined;
        const isStatOnly =
          Array.isArray(args.paths) &&
          args.paths.length === 1 &&
          args.paths[0] === "__zxcz_stat_only__";
        if (scope?.kind === "committed") {
          return {
            text: [
              "continuation: null",
              "diff:",
              "  files:",
              ...(isStatOnly
                ? []
                : [
                    "    [0]",
                    "      hunks:",
                    "        [0]",
                    "        diff: @@ -1,1 +1,1 @@",
                    "-old",
                    "+new",
                    "        header: @@ -1,1 +1,1 @@",
                    "        line_count: 3",
                    "        truncated: false",
                    "      old_path: README.md",
                    "      path: README.md",
                    "      status: modified",
                  ]),
              "  has_more: false",
              "  truncated: false",
              "files:",
              "  [0]",
              "    additions: 1",
              "    deletions: 1",
              "    kind: tracked",
              "    path: README.md",
              "    status: modified",
            ].join("\n"),
          };
        }
        const pageCont = args.continuation;
        if (!pageCont && !isStatOnly) {
          return {
            text: [
              "continuation: page-2",
              "diff:",
              "  files:",
              "    [0]",
              "      hunks:",
              "        [0]",
              "        diff: @@ -1,1 +1,2 @@",
              " hello",
              "+from /home/alice/repo",
              "        header: @@ -1,1 +1,2 @@",
              "        line_count: 3",
              "        truncated: false",
              "      old_path: README.md",
              "      path: README.md",
              "      status: modified",
              "  has_more: true",
              "  truncated: false",
              "files:",
              "  [0]",
              "    additions: 1",
              "    deletions: 0",
              "    kind: tracked",
              "    path: README.md",
              "    status: modified",
              "  [1]",
              "    kind: untracked",
              "    path: docs/note.ts",
              "    status: untracked",
              "summary:",
              "  branch: feat/hardening",
              "  head:",
              "    commit: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              "  non_git_project: false",
            ].join("\n"),
          };
        }
        return {
          text: [
            "continuation: null",
            "diff:",
            "  files:",
            ...(isStatOnly
              ? []
              : [
                  "    [0]",
                  "      hunks:",
                  "        [0]",
                  "        diff: @@ -0,0 +1,2 @@",
                  "+export const a = 1;",
                  "+export const b = 2;",
                  "        header: @@ -0,0 +1,2 @@",
                  "        line_count: 3",
                  "        truncated: false",
                  "      old_path: null",
                  "      path: docs/note.ts",
                  "      status: added",
                ]),
            "  has_more: false",
            "  truncated: false",
            "files:",
            "  [0]",
            "    additions: 1",
            "    deletions: 0",
            "    kind: tracked",
            "    path: README.md",
            "    status: modified",
            "  [1]",
            "    kind: untracked",
            "    path: docs/note.ts",
            "    status: untracked",
            "summary:",
            "  branch: feat/hardening",
            "  head:",
            "    commit: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "  non_git_project: false",
          ].join("\n"),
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

        const full = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder },
          { transport },
        );
        expect(full?.sources.map((s) => s.kind)).toEqual(["working-tree", "branch-range"]);
        const wt = full?.sources.find((s) => s.kind === "working-tree");
        expect(wt).toBeDefined();
        expect(wt!.diff).toContain("diff --git a/README.md b/README.md");
        expect(wt!.diff).toContain("new file mode 100644");
        expect(wt!.diff).not.toMatch(/\/home\/alice\/repo/);
        expect(wt!.files?.find((f) => f.path === "docs/note.ts")?.additions).toBe(2);

        const deferred = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, metadataOnly: true },
          { transport },
        );
        expect(deferred?.sources[0]?.diff).toBe("");
        expect(deferred?.sources[0]?.patchesDeferred).toBe(true);
        expect(deferred?.sources[0]?.files).toHaveLength(2);

        const commitErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
            { transport },
          ),
        );
        expect(commitErr._tag).toBe("VcsUnsupportedOperationError");
        expect(commitErr.detail).toContain("not supported by this remote runner");

        const expandedNew = yield* readRemoteDiffFileContentsIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            changeType: "new",
            baseRef: "HEAD",
            headRef: null,
            oldPath: "docs/note.ts",
            newPath: "docs/note.ts",
          },
          { transport },
        );
        expect(expandedNew?.oldContents).toBe("");
        expect(expandedNew?.newContents).not.toContain("10.0.0.5");
        expect(expandedNew?.newContents).toContain("export const ok = true;");

        const expandedOldErr = yield* Effect.flip(
          readRemoteDiffFileContentsIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              changeType: "change",
              baseRef: "HEAD",
              headRef: null,
              oldPath: "README.md",
              newPath: "README.md",
            },
            { transport },
          ),
        );
        expect(expandedOldErr._tag).toBe("GitCommandError");
      }).pipe(Effect.provide(fixture.layer));
      expect(seenCalls.length).toBeGreaterThan(3);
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
        subject: "feature change",
        refs: [],
      }));
      const transport = makeMcpFetch((tool, args) => {
        if (tool === "read_git_log") {
          requests.push({ head: args.head_commit, skip: args.skip });
          if (laterPage && args.skip === undefined) {
            return {
              text: JSON.stringify({
                head_commit: summaryHead,
                commits: pinnedPage,
                truncated: true,
              }),
            };
          }
          const hash =
            response === "pinned" && args.head_commit === summaryHead ? summaryHead : newerHead;
          return {
            text: JSON.stringify({
              head_commit: response === "later page unknown" ? null : hash,
              commits: [
                { hash, subject: "feature change", refs: ["HEAD -> feature"] },
                { hash: base, subject: "main", refs: ["main"] },
              ],
              truncated: false,
            }),
          };
        }
        expect(tool).toBe("review_changes");
        const scope = args.scope as { kind: string };
        if (scope.kind === "committed") committedScopes.push(scope);
        return {
          text: JSON.stringify({
            summary: { branch: "feature", head: { commit: summaryHead } },
            diff: { files: [], has_more: false, truncated: false },
            files: [],
          }),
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
  "fails closed for retired bindings, bad placeholder permissions, unreachable runner, and missing gateway tool, while ignoring native paths",
  () =>
    Effect.gen(function* () {
      const retiredId = ProjectId.make("retired-id");
      const baseFixture = yield* makeRemoteFixture({
        projectRows: [{ projectId: retiredId, workspaceRoot: "/tmp/seattle-dev-retired" }],
      });
      yield* Effect.gen(function* () {
        // Native paths return null and let local Git run normally.
        expect(yield* readRemoteLocalStatusIfRemote("/tmp/some-native-repo")).toBeNull();

        // Retired pre-A+ binding entry fails closed without calling fetch.
        let called = false;
        const err = yield* Effect.flip(
          readRemoteLocalStatusIfRemote("/tmp/seattle-dev-retired", {
            transport: async () => {
              called = true;
              throw new Error("should not reach transport");
            },
          }),
        );
        expect(err._tag).toBe("GitCommandError");
        expect(called).toBe(false);

        // Unreachable endpoint fails closed with GitCommandError.
        const offlineErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(baseFixture.placeholder, {
            transport: async () => {
              throw new Error("ECONNREFUSED");
            },
          }),
        );
        expect(offlineErr._tag).toBe("GitCommandError");

        // Missing call_runtime_tool fails closed with GitCommandError.
        const missingToolErr = yield* Effect.flip(
          readRemoteBranchCommitsIfRemote(
            { cwd: baseFixture.placeholder },
            {
              transport: makeMcpFetch(() => ({ text: "" }), ["read_files"]),
            },
          ),
        );
        expect(missingToolErr._tag).toBe("GitCommandError");
      }).pipe(Effect.provide(baseFixture.layer));

      const writableFixture = yield* makeRemoteFixture({ placeholderMode: 0o755 });
      yield* Effect.gen(function* () {
        const permErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(writableFixture.placeholder, {
            transport: makeMcpFetch(() => ({ text: "" })),
          }),
        );
        expect(permErr._tag).toBe("GitCommandError");
      }).pipe(Effect.provide(writableFixture.layer));

      const jsonParsed = parseReviewChangesOutput(
        JSON.stringify({
          error: null,
          success: true,
          output: {
            continuation: null,
            diff: {
              has_more: false,
              truncated: false,
              files: [
                {
                  path: "apps/server/src/app.ts",
                  old_path: "apps/server/src/app.ts",
                  status: "modified",
                  hunks: [
                    {
                      diff: "@@ -1,2 +1,3 @@\n import a from 'a';\n+import b from 'b';",
                      header: "@@ -1,2 +1,3 @@",
                      truncated: false,
                    },
                  ],
                },
              ],
            },
            files: [
              {
                path: "apps/server/src/app.ts",
                previous_path: null,
                status: "modified",
                additions: 1,
                deletions: 0,
              },
            ],
            summary: { branch: "feat/x", non_git_project: false },
          },
        }),
      );
      expect(jsonParsed.files).toEqual([
        {
          path: "apps/server/src/app.ts",
          oldPath: null,
          status: "modified",
          kind: "tracked",
          additions: 1,
          deletions: 0,
        },
      ]);
      expect(jsonParsed.diffFiles).toHaveLength(1);
      expect(jsonParsed.diffFiles[0]?.hunks[0]?.diff).toContain("+import b from 'b';");
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "preserves runnerId paths/cursors, neutralizes __WS_ literals, enforces commitSha/read_files limits, and resolves master branch-range fallback",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      const shaParent = "a".repeat(40);
      const shaHead = "b".repeat(40);
      const leakedUuid = "__WS_01234567-89ab-cdef-0123-456789abcdef__";

      expect(() =>
        parseReadWorkspaceChangesOutput(JSON.stringify({ success: false, error: "gateway error" })),
      ).toThrow();
      expect(
        parseReadWorkspaceChangesOutput(
          "  indented commit note not a status line\n M docs/seattle/notes.md\nM src/single.ts\nT  src/typechange.ts\n M | 2 +-\n A | 3 +++\n C | Bin 0 -> 12 bytes",
        ),
      ).toMatchObject({
        files: [
          { path: "M", insertions: 1, deletions: 1 },
          { path: "A", insertions: 3, deletions: 0 },
          { path: "C", insertions: 0, deletions: 0 },
          { path: "docs/seattle/notes.md", insertions: 0, deletions: 0 },
          { path: "src/single.ts", insertions: 0, deletions: 0 },
          { path: "src/typechange.ts", insertions: 0, deletions: 0 },
        ],
        insertions: 4,
        deletions: 1,
      });

      const transport = makeMcpFetch((tool, args) => {
        if (tool === "review_changes") {
          const scope = args.scope as { kind?: string } | undefined;
          if (scope?.kind === "workspace") {
            return {
              text: JSON.stringify({
                error: null,
                success: true,
                output: {
                  continuation: args.continuation === "page-seattle-2" ? null : "page-seattle-2",
                  diff: {
                    has_more: args.continuation !== "page-seattle-2",
                    truncated: false,
                    files:
                      args.continuation === "page-seattle-2"
                        ? [
                            {
                              path: "docs/seattle/notes.md",
                              old_path: "../../escape.md",
                              status: "modified",
                              hunks: [
                                {
                                  diff: `@@ -1 +1 @@\n-old\n+line with ${leakedUuid} and /home/seattleuser/app`,
                                  header: "@@ -1 +1 @@",
                                  truncated: false,
                                },
                              ],
                            },
                            {
                              path: "unrelated.ts",
                              old_path: null,
                              status: "modified",
                              hunks: [
                                {
                                  diff: "@@ -1 +1 @@\n+x",
                                  header: "@@ -1 +1 @@",
                                  truncated: false,
                                },
                              ],
                            },
                          ]
                        : [],
                  },
                  files: [
                    {
                      path: "docs/seattle/notes.md",
                      previous_path: "../../escape.md",
                      status: "modified",
                      additions: 1,
                      deletions: 1,
                    },
                  ],
                  summary: {
                    branch: "feat/demo",
                    non_git_project: false,
                    head: { commit: shaHead },
                  },
                },
              }),
            };
          }
          return {
            text: JSON.stringify({
              error: null,
              success: true,
              output: {
                continuation: null,
                diff: { has_more: false, truncated: false, files: [] },
                files: [],
                summary: { branch: "feat/demo", non_git_project: false },
              },
            }),
          };
        }
        if (tool === "read_git_log") {
          return {
            text: [
              "commits:",
              "  [0]",
              `    hash: ${shaHead}`,
              "    author_date: 2026-12-15T10:00:00Z",
              `    subject: fix /Users/seattledev/repo ${leakedUuid}`,
              "    refs:",
              "        feat/demo",
              "  [1]",
              `    hash: ${shaParent}`,
              "    author_date: 2026-12-14T10:00:00Z",
              "    subject: base on master",
              "    refs:",
              "        master",
              "truncated: false",
            ].join("\n"),
          };
        }
        if (tool === "read_files") {
          const itemPath = ((args.items as Array<{ path: string }>)[0] ?? { path: "" }).path;
          if (itemPath === "partial-range.ts") {
            return { text: "==> partial-range.ts:1-2 of 100 (read_revision rev_1)\nline1\nline2" };
          }
          if (itemPath === "more-lines.ts") {
            return { text: "line1\nmore lines available\n" };
          }
          if (itemPath === "incomplete-lines.ts") {
            return { text: "==> incomplete-lines.ts of 10 (read_revision rev_1)\nline1\nline2\n" };
          }
          if (itemPath === "bad-header.ts") {
            return { text: "==> bad-header unexpected format\nline1" };
          }
          if (itemPath === "no-header.ts") {
            return { text: "unexpected runner output without header" };
          }
          return { text: `ok ${leakedUuid}\n/home/seattleuser/secret` };
        }
        return { text: "" };
      });

      yield* Effect.gen(function* () {
        const preview = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "working-tree",
            file: {
              sourceKind: "working-tree",
              path: "docs/seattle/notes.md",
              previousPath: null,
            },
          },
          { transport },
        );
        const workingTree = preview?.sources.find((s) => s.kind === "working-tree");
        expect(workingTree?.files).toEqual([
          {
            path: "docs/seattle/notes.md",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
        ]);
        expect(workingTree?.diff).toContain("docs/seattle/notes.md");
        expect(workingTree?.diff).not.toContain("unrelated.ts");
        expect(workingTree?.diff).not.toContain(leakedUuid);
        expect(workingTree?.diff).not.toContain("/home/seattleuser/app");

        const commits = yield* readRemoteBranchCommitsIfRemote(
          { cwd: fixture.placeholder },
          { transport },
        );
        expect(commits?.commits).toHaveLength(1);
        expect(commits?.commits[0]?.sha).toBe(shaHead);
        expect(commits?.truncated).toBe(false);
        expect(commits?.commits[0]?.subject).not.toContain(leakedUuid);
        expect(commits?.commits[0]?.subject).not.toContain("/Users/seattledev/repo");

        // Unresolved explicit baseRef fails closed identically to getDiffPreview.
        const missingBaseCommitErr = yield* Effect.flip(
          readRemoteBranchCommitsIfRemote(
            { cwd: fixture.placeholder, baseRef: "nonexistent-base" },
            { transport },
          ),
        );
        expect(missingBaseCommitErr._tag).toBe("GitCommandError");

        // Omitted baseRef resolves master automatically on feature branches.
        const branchPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport },
        );
        expect(branchPreview?.sources[0]?.baseRef).toBe("master");
        expect(branchPreview?.sources[0]?.mergeBase).toBe(shaParent);

        // Invalid commitSha rejects fail-closed with bounded user detail.
        const badCommitErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, commitSha: "HEAD~1" },
            { transport },
          ),
        );
        expect(badCommitErr.detail).toBe("Selected commit request is invalid.");

        // Raw gateway errors do not leak into GitCommandError.detail or serialized cause.
        const netErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport: async () => {
              throw new Error("INTERNAL_TOKEN_OR_HOST_10.99.1.2");
            },
          }),
        );
        expect(netErr.detail).toBe("Failed to read remote workspace Git status.");
        expect(netErr.cause).toBeUndefined();

        // Partial/truncated read_files responses fail closed instead of returning partial contents.
        for (const truncPath of [
          "partial-range.ts",
          "more-lines.ts",
          "incomplete-lines.ts",
          "bad-header.ts",
        ]) {
          const truncErr = yield* Effect.flip(
            readRemoteDiffFileContentsIfRemote(
              {
                cwd: fixture.placeholder,
                sourceKind: "working-tree",
                changeType: "new",
                baseRef: "HEAD",
                headRef: null,
                oldPath: truncPath,
                newPath: truncPath,
              },
              { transport },
            ),
          );
          expect(truncErr.detail).toBe("Remote file exceeds expansion preview byte limit.");
        }
        const noHeaderErr = yield* Effect.flip(
          readRemoteDiffFileContentsIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              changeType: "new",
              baseRef: "HEAD",
              headRef: null,
              oldPath: "no-header.ts",
              newPath: "no-header.ts",
            },
            { transport },
          ),
        );
        expect(noHeaderErr.detail).toBe("Failed to read remote file contents.");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "composes committed, uncommitted, reverted, and untracked changes in branch-range and supports main HEAD===base",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      const headSha = "cccccccccccccccccccccccccccccccccccccccc";
      const mainSha = "dddddddddddddddddddddddddddddddddddddddd";
      let onMain = false;

      const transport = makeMcpFetch((tool, args) => {
        if (tool === "read_git_log") {
          return {
            text: onMain
              ? [
                  "commits:",
                  "  [0]",
                  "    author_date: 2026-12-05T08:42:12Z",
                  `    hash: ${mainSha}`,
                  "    refs:",
                  "      [0]",
                  "        HEAD",
                  "      [1]",
                  "        main",
                  "    subject: main tip",
                  "count: 1",
                  "truncated: false",
                ].join("\n")
              : [
                  "commits:",
                  "  [0]",
                  "    author_date: 2026-12-05T08:42:12Z",
                  `    hash: ${headSha}`,
                  "    refs:",
                  "      [0]",
                  "        HEAD",
                  "      [1]",
                  "        feat/combined",
                  "    subject: feat work",
                  "  [1]",
                  "    author_date: 2026-12-05T08:00:00Z",
                  `    hash: ${mainSha}`,
                  "    refs:",
                  "      [0]",
                  "        main",
                  "    subject: main tip",
                  "count: 2",
                  "truncated: false",
                ].join("\n"),
          };
        }
        const scope = args.scope as { kind?: string } | undefined;
        const paths = Array.isArray(args.paths) ? (args.paths as string[]) : undefined;
        const isStatOnly = paths?.length === 1 && paths[0] === "__zxcz_stat_only__";
        if (scope?.kind === "committed") {
          const wantShared = !isStatOnly && (!paths || paths.includes("shared.ts"));
          const wantReverted = !isStatOnly && (!paths || paths.includes("reverted.ts"));
          const wantOnlyCommitted = !isStatOnly && (!paths || paths.includes("only-committed.ts"));
          return {
            text: [
              "continuation: null",
              "diff:",
              "  files:",
              ...(wantOnlyCommitted
                ? [
                    "    [0]",
                    "      hunks:",
                    "        [0]",
                    "        diff: @@ -0,0 +1,1 @@",
                    "+export const committed = true;",
                    "        header: @@ -0,0 +1,1 @@",
                    "        line_count: 2",
                    "        truncated: false",
                    "      old_path: null",
                    "      path: only-committed.ts",
                    "      status: added",
                  ]
                : []),
              ...(wantShared
                ? [
                    "    [1]",
                    "      hunks:",
                    "        [0]",
                    "        diff: @@ -1 +1,2 @@",
                    " base",
                    "+from-commit",
                    "        header: @@ -1 +1,2 @@",
                    "        line_count: 3",
                    "        truncated: false",
                    "      old_path: shared.ts",
                    "      path: shared.ts",
                    "      status: modified",
                  ]
                : []),
              ...(wantReverted
                ? [
                    "    [2]",
                    "      hunks:",
                    "        [0]",
                    "        diff: @@ -0,0 +1,1 @@",
                    "+reverted line",
                    "        header: @@ -0,0 +1,1 @@",
                    "        line_count: 2",
                    "        truncated: false",
                    "      old_path: null",
                    "      path: reverted.ts",
                    "      status: added",
                  ]
                : []),
              "  has_more: false",
              "  truncated: false",
              "files:",
              "  [0]",
              "    additions: 1",
              "    deletions: 0",
              "    kind: tracked",
              "    path: only-committed.ts",
              "    status: added",
              "  [1]",
              "    additions: 1",
              "    deletions: 0",
              "    kind: tracked",
              "    path: shared.ts",
              "    status: modified",
              "  [2]",
              "    additions: 1",
              "    deletions: 0",
              "    kind: tracked",
              "    path: reverted.ts",
              "    status: added",
              "summary:",
              "  branch: feat/combined",
              "  head:",
              `    commit: ${headSha}`,
              "  non_git_project: false",
            ].join("\n"),
          };
        }

        const wantShared = !isStatOnly && (!paths || paths.includes("shared.ts"));
        const wantReverted = !isStatOnly && (!paths || paths.includes("reverted.ts"));
        const wantUntracked = !isStatOnly && (!paths || paths.includes("untracked-wt.txt"));
        return {
          text: [
            "continuation: null",
            "diff:",
            "  files:",
            ...(wantShared
              ? [
                  "    [0]",
                  "      hunks:",
                  "        [0]",
                  "        diff: @@ -1,2 +1,3 @@",
                  " base",
                  " from-commit",
                  "+from-worktree",
                  "        header: @@ -1,2 +1,3 @@",
                  "        line_count: 4",
                  "        truncated: false",
                  "      old_path: shared.ts",
                  "      path: shared.ts",
                  "      status: modified",
                ]
              : []),
            ...(wantReverted
              ? [
                  "    [1]",
                  "      hunks:",
                  "        [0]",
                  "        diff: @@ -1,1 +0,0 @@",
                  "-reverted line",
                  "        header: @@ -1,1 +0,0 @@",
                  "        line_count: 2",
                  "        truncated: false",
                  "      old_path: reverted.ts",
                  "      path: reverted.ts",
                  "      status: deleted",
                ]
              : []),
            ...(wantUntracked
              ? [
                  "    [2]",
                  "      hunks:",
                  "        [0]",
                  "        diff: @@ -0,0 +1,1 @@",
                  "+hello untracked",
                  "        header: @@ -0,0 +1,1 @@",
                  "        line_count: 2",
                  "        truncated: false",
                  "      old_path: null",
                  "      path: untracked-wt.txt",
                  "      status: untracked",
                ]
              : []),
            "  has_more: false",
            "  truncated: false",
            "files:",
            "  [0]",
            "    additions: 1",
            "    deletions: 0",
            "    kind: tracked",
            "    path: shared.ts",
            "    status: modified",
            "  [1]",
            "    additions: 0",
            "    deletions: 1",
            "    kind: tracked",
            "    path: reverted.ts",
            "    status: deleted",
            "  [2]",
            "    additions: 1",
            "    deletions: 0",
            "    kind: untracked",
            "    path: untracked-wt.txt",
            "    status: untracked",
            "summary:",
            `  branch: ${onMain ? "main" : "feat/combined"}`,
            "  head:",
            `    commit: ${onMain ? mainSha : headSha}`,
            "  non_git_project: false",
          ].join("\n"),
        };
      });

      yield* Effect.gen(function* () {
        const branchPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport },
        );
        const changes = branchPreview?.sources.find((s) => s.kind === "branch-range");
        expect(changes).toBeDefined();
        expect(changes!.files).toEqual([
          {
            path: "only-committed.ts",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
          {
            path: "shared.ts",
            previousPath: null,
            changeType: "change",
            additions: 2,
            deletions: 0,
          },
          {
            path: "untracked-wt.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);
        expect(changes!.diff.match(/^diff --git a\/shared\.ts b\/shared\.ts$/gm)?.length).toBe(1);
        expect(changes!.diff).toContain("+from-commit");
        expect(changes!.diff).toContain("+from-worktree");
        expect(changes!.diff).toContain("+hello untracked");
        expect(changes!.diff).not.toContain("reverted.ts");

        // metadataOnly refines overlapping stats while keeping non-overlapping patches deferred.
        const deferred = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range", metadataOnly: true },
          { transport },
        );
        const deferredChanges = deferred?.sources.find((s) => s.kind === "branch-range");
        expect(deferredChanges?.patchesDeferred).toBe(true);
        expect(deferredChanges?.diff).toBe("");
        expect(deferredChanges?.files).toEqual([
          {
            path: "only-committed.ts",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
          {
            path: "shared.ts",
            previousPath: null,
            changeType: "change",
            additions: 2,
            deletions: 0,
          },
          {
            path: "untracked-wt.txt",
            previousPath: null,
            changeType: "new",
            additions: 1,
            deletions: 0,
          },
        ]);

        // On main (HEAD === main), branch-range returns working-tree changes instead of failing.
        onMain = true;
        const mainPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, baseRef: "main", sourceKind: "branch-range" },
          { transport },
        );
        const mainChanges = mainPreview?.sources.find((s) => s.kind === "branch-range");
        expect(mainChanges?.baseRef).toBe("main");
        expect(mainChanges?.files?.map((f) => f.path)).toEqual([
          "shared.ts",
          "reverted.ts",
          "untracked-wt.txt",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "branch-range redacts after composition, paginates read_git_log, separates rename+recreate, counts ++/-- lines, and scales metadataOnly >16",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      const baseSha = "a".repeat(40);
      const headSha = "b".repeat(40);
      const overlapCount = 20;

      const makeOverlapTransport = (mode: "normal" | "truncated-log"): typeof fetch =>
        makeMcpFetch(
          (toolName, innerArgs) => {
            if (toolName === "read_git_log") {
              const skip = Number(innerArgs.skip ?? 0);
              if (mode === "truncated-log") {
                const pageCommits = Array.from({ length: 100 }, (_, i) => ({
                  hash: (skip + i + 1).toString(16).padStart(40, "0"),
                  subject: `commit ${skip + i}`,
                  author_date: "2026-12-16T00:00:00Z",
                  refs: skip === 0 && i === 0 ? ["HEAD", "feat/deep"] : [],
                }));
                return { text: JSON.stringify({ commits: pageCommits, truncated: true }) };
              }
              if (skip === 0) {
                expect(Object.hasOwn(innerArgs, "skip")).toBe(false);
                return {
                  text: JSON.stringify({
                    commits: [
                      {
                        hash: headSha,
                        subject: "local main ahead",
                        author_date: "2026-12-16T00:00:00Z",
                        refs: ["HEAD", "main"],
                      },
                    ],
                    truncated: true,
                  }),
                };
              }
              return {
                text: JSON.stringify({
                  commits: [
                    {
                      hash: baseSha,
                      subject: "origin/main base",
                      author_date: "2026-12-15T00:00:00Z",
                      refs: ["origin/main"],
                    },
                  ],
                  truncated: false,
                }),
              };
            }

            const scope = (innerArgs.scope ?? {}) as { kind?: string };
            const requestedPaths = Array.isArray(innerArgs.paths)
              ? (innerArgs.paths as string[])
              : undefined;
            const defer = requestedPaths?.includes("__zxcz_stat_only__") === true;
            if (scope.kind === "committed") {
              const committedFiles = [
                {
                  path: "ip.ts",
                  old_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 1,
                  hunks: [
                    {
                      diff: "@@ -1,1 +1,1 @@\n-const ip = '10.20.30.0';\n+const ip = '10.20.30.1';",
                      header: "@@ -1,1 +1,1 @@",
                      truncated: false,
                    },
                  ],
                },
                {
                  path: "sql.sql",
                  old_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 1,
                  hunks: [
                    {
                      diff: "@@ -1,1 +1,1 @@\n--- old comment\n+SELECT 1;",
                      header: "@@ -1,1 +1,1 @@",
                      truncated: false,
                    },
                  ],
                },
                {
                  path: "old.ts",
                  old_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 0,
                  hunks: [
                    {
                      diff: "@@ -1,0 +2,1 @@\n+from-commit",
                      header: "@@ -1,0 +2,1 @@",
                      truncated: false,
                    },
                  ],
                },
                {
                  path: "anchors.ts",
                  old_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 0,
                  deletions: 1,
                  hunks: [
                    {
                      diff: "@@ -7,1 +6,0 @@\n-removed-7",
                      header: "@@ -7,1 +6,0 @@",
                      truncated: false,
                    },
                  ],
                },
                ...Array.from({ length: overlapCount }, (_, i) => ({
                  path: `rev-${i}.ts`,
                  old_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 0,
                  hunks: [
                    {
                      diff: `@@ -1,0 +2,1 @@\n+rev-${i}`,
                      header: "@@ -1,0 +2,1 @@",
                      truncated: false,
                    },
                  ],
                })),
              ].filter((f) => !requestedPaths || defer || requestedPaths.includes(f.path));
              return {
                text: JSON.stringify({
                  diff: {
                    files: defer ? [] : committedFiles,
                    has_more: false,
                    truncated: false,
                  },
                  files: committedFiles,
                  summary: { branch: "main", non_git_project: false },
                }),
              };
            }

            const wtFiles = [
              {
                path: "ip.ts",
                old_path: null,
                status: "modified",
                kind: "tracked",
                additions: 1,
                deletions: 1,
                hunks: [
                  {
                    diff: "@@ -1,1 +1,1 @@\n-const ip = '10.20.30.1';\n+const ip = '10.20.30.2';",
                    header: "@@ -1,1 +1,1 @@",
                    truncated: false,
                  },
                ],
              },
              {
                path: "anchors.ts",
                old_path: null,
                status: "modified",
                kind: "tracked",
                additions: 1,
                deletions: 0,
                hunks: [
                  {
                    diff: "@@ -7,0 +8,1 @@\n+inserted-after-7",
                    header: "@@ -7,0 +8,1 @@",
                    truncated: false,
                  },
                ],
              },
              {
                path: "sql.sql",
                old_path: null,
                status: "modified",
                kind: "tracked",
                additions: 1,
                deletions: 1,
                hunks: [
                  {
                    diff: "@@ -1,1 +1,1 @@\n-SELECT 1;\n+++ new val",
                    header: "@@ -1,1 +1,1 @@",
                    truncated: false,
                  },
                ],
              },
              {
                path: "new.ts",
                old_path: "old.ts",
                status: "renamed",
                kind: "tracked",
                additions: 0,
                deletions: 0,
                hunks: [
                  {
                    diff: "@@ -2,1 +2,1 @@\n from-commit",
                    header: "@@ -2,1 +2,1 @@",
                    truncated: false,
                  },
                ],
              },
              {
                path: "old.ts",
                old_path: null,
                status: "added",
                kind: "untracked",
                additions: 1,
                deletions: 0,
                hunks: [
                  {
                    diff: "@@ -0,0 +1,1 @@\n+brand-new-old",
                    header: "@@ -0,0 +1,1 @@",
                    truncated: false,
                  },
                ],
              },
              ...Array.from({ length: overlapCount }, (_, i) => ({
                path: `rev-${i}.ts`,
                old_path: null,
                status: "modified",
                kind: "tracked",
                additions: 0,
                deletions: 1,
                hunks: [
                  {
                    diff: `@@ -2,1 +1,0 @@\n-rev-${i}`,
                    header: "@@ -2,1 +1,0 @@",
                    truncated: false,
                  },
                ],
              })),
            ].filter(
              (f) =>
                !requestedPaths ||
                defer ||
                requestedPaths.includes(f.path) ||
                (f.old_path !== null && requestedPaths.includes(f.old_path)),
            );
            return {
              text: JSON.stringify({
                diff: {
                  files: defer ? [] : wtFiles,
                  has_more: false,
                  truncated: false,
                },
                files: wtFiles,
                summary: { branch: "main", non_git_project: false },
              }),
            };
          },
          ["call_runtime_tool", "list_project_files"],
        );

      yield* Effect.gen(function* () {
        // 1. Pagination finds origin/main past page 0 (even when local main is at HEAD on page 0),
        //    post-composition redaction preserves distinct IPs, -- / ++ lines count accurately,
        //    -U0 empty anchors at line 6 and line 7 stay separate hunks, and rename+recreate preserves both files.
        const fullPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport: makeOverlapTransport("normal") },
        );
        const br = fullPreview?.sources.find((s) => s.kind === "branch-range");
        expect(br).toBeDefined();
        expect(br!.mergeBase).toBe(baseSha);
        expect(br!.baseRef).toBe("origin/main");
        expect(fullPreview?.incomplete).toBeUndefined();
        expect(br!.diff).not.toContain("10.20.30.");
        expect(br!.diff).toContain("-const ip = '⟦redacted⟧';");
        expect(br!.diff).toContain("+const ip = '⟦redacted⟧';");
        expect(br!.diff).toContain("@@ -7 +6,0 @@\n-removed-7");
        expect(br!.diff).toContain("@@ -8,0 +8 @@\n+inserted-after-7");
        expect(br!.files).toEqual([
          { path: "ip.ts", previousPath: null, changeType: "change", additions: 1, deletions: 1 },
          { path: "sql.sql", previousPath: null, changeType: "change", additions: 1, deletions: 1 },
          {
            path: "new.ts",
            previousPath: "old.ts",
            changeType: "rename-changed",
            additions: 1,
            deletions: 0,
          },
          {
            path: "anchors.ts",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
          { path: "old.ts", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);

        // 2. metadataOnly scales >16 overlaps cleanly in chunks and cancels all 20 reverted files.
        const deferredPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range", metadataOnly: true },
          { transport: makeOverlapTransport("normal") },
        );
        const deferredBr = deferredPreview?.sources.find((s) => s.kind === "branch-range");
        expect(deferredBr?.files?.map((f) => f.path)).toEqual([
          "ip.ts",
          "sql.sql",
          "new.ts",
          "anchors.ts",
          "old.ts",
        ]);

        // 3. Exhausted truncated log without base ref marks incomplete and omits mergeBase.
        const truncatedPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport: makeOverlapTransport("truncated-log") },
        );
        const truncatedBr = truncatedPreview?.sources.find((s) => s.kind === "branch-range");
        expect(truncatedPreview?.incomplete).toBe(true);
        expect(truncatedBr?.truncated).toBe(true);
        expect(truncatedBr?.mergeBase).toBeUndefined();

        // 4. Deferred per-file branch-range requests preserve intermediate rename paths for composition.
        const makeRenameChainTransport = () =>
          makeMcpFetch(
            (toolName, args) => {
              if (toolName === "read_git_log") {
                return {
                  text: JSON.stringify({
                    commits: [
                      {
                        hash: headSha,
                        subject: "head chain",
                        author_date: "2026-12-16T00:00:00Z",
                        refs: ["HEAD", "feat/chain"],
                      },
                      {
                        hash: baseSha,
                        subject: "base chain",
                        author_date: "2026-12-15T00:00:00Z",
                        refs: ["main", "origin/main"],
                      },
                    ],
                    truncated: false,
                  }),
                };
              }
              const scope = args.scope as
                | { kind: string; base_commit?: string; head_commit?: string }
                | undefined;
              const requestedPaths = Array.isArray(args.paths)
                ? (args.paths as Array<string>)
                : undefined;
              const defer = requestedPaths?.[0] === "__zxcz_stat_only__";
              if (scope?.kind === "committed") {
                const files = [
                  {
                    path: "chain-b.ts",
                    old_path: "chain-a.ts",
                    status: "renamed",
                    kind: "tracked",
                    additions: 0,
                    deletions: 0,
                    hunks: [
                      {
                        diff: "@@ -1,1 +1,1 @@\n-old\n+mid",
                        header: "@@ -1,1 +1,1 @@",
                        truncated: false,
                      },
                    ],
                  },
                  {
                    path: "chain-c.ts",
                    old_path: null,
                    status: "added",
                    kind: "tracked",
                    additions: 1,
                    deletions: 0,
                    hunks: [
                      {
                        diff: "@@ -0,0 +1,1 @@\n+hello",
                        header: "@@ -0,0 +1,1 @@",
                        truncated: false,
                      },
                    ],
                  },
                ].filter(
                  (f) =>
                    !requestedPaths ||
                    defer ||
                    requestedPaths.includes(f.path) ||
                    (f.old_path !== null && requestedPaths.includes(f.old_path)),
                );
                return {
                  text: JSON.stringify({
                    diff: { files: defer ? [] : files, has_more: false, truncated: false },
                    files,
                    summary: { branch: "feat/chain", head_commit: headSha, non_git_project: false },
                  }),
                };
              }
              const wtFiles = [
                {
                  path: "chain-b.ts",
                  old_path: null,
                  status: "deleted",
                  kind: "tracked",
                  additions: 1,
                  deletions: 1,
                  hunks: [
                    {
                      diff: "@@ -1,1 +0,0 @@\n-mid",
                      header: "@@ -1,1 +0,0 @@",
                      truncated: false,
                    },
                  ],
                },
                {
                  path: "chain-d.ts",
                  old_path: "chain-c.ts",
                  status: "renamed",
                  kind: "tracked",
                  additions: 0,
                  deletions: 0,
                  hunks: [
                    {
                      diff: "@@ -1,1 +1,1 @@\n-hello\n+world",
                      header: "@@ -1,1 +1,1 @@",
                      truncated: false,
                    },
                  ],
                },
              ].filter(
                (f) =>
                  !requestedPaths ||
                  defer ||
                  requestedPaths.includes(f.path) ||
                  (f.old_path !== null && requestedPaths.includes(f.old_path)),
              );
              return {
                text: JSON.stringify({
                  diff: { files: defer ? [] : wtFiles, has_more: false, truncated: false },
                  files: wtFiles,
                  summary: { branch: "feat/chain", head_commit: headSha, non_git_project: false },
                }),
              };
            },
            ["call_runtime_tool", "list_project_files"],
          );
        const chainMeta = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range", metadataOnly: true },
          { transport: makeRenameChainTransport() },
        );
        const chainMetaBr = chainMeta?.sources.find((s) => s.kind === "branch-range");
        expect(chainMetaBr?.files).toEqual([
          {
            path: "chain-a.ts",
            previousPath: null,
            changeType: "deleted",
            additions: 0,
            deletions: 1,
          },
          { path: "chain-d.ts", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);

        const deletedPatchPreview = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "branch-range",
            file: { sourceKind: "branch-range", path: "chain-a.ts", previousPath: null },
          },
          { transport: makeRenameChainTransport() },
        );
        const deletedBr = deletedPatchPreview?.sources.find((s) => s.kind === "branch-range");
        expect(deletedBr?.files).toEqual([
          {
            path: "chain-a.ts",
            previousPath: null,
            changeType: "deleted",
            additions: 0,
            deletions: 1,
          },
        ]);
        expect(deletedBr?.diff).toContain("--- a/chain-a.ts\n+++ /dev/null");
        expect(deletedBr?.diff).not.toContain("rename to chain-b.ts");

        const addedPatchPreview = yield* readRemoteDiffPreviewIfRemote(
          {
            cwd: fixture.placeholder,
            sourceKind: "branch-range",
            file: { sourceKind: "branch-range", path: "chain-d.ts", previousPath: null },
          },
          { transport: makeRenameChainTransport() },
        );
        const addedBr = addedPatchPreview?.sources.find((s) => s.kind === "branch-range");
        expect(addedBr?.files).toEqual([
          { path: "chain-d.ts", previousPath: null, changeType: "new", additions: 1, deletions: 0 },
        ]);
        expect(addedBr?.diff).toContain("--- /dev/null\n+++ b/chain-d.ts");
        expect(addedBr?.diff).not.toContain("rename from chain-c.ts");

        // 5. Exhausted feature-branch log with no matching base ref marks incomplete and truncated instead of returning empty complete diff.
        const divergentTransport = makeMcpFetch(
          (toolName, args) => {
            if (toolName === "read_git_log") {
              return {
                text: JSON.stringify({
                  commits: [
                    {
                      hash: headSha,
                      subject: "divergent feature commit",
                      author_date: "2026-12-16T00:00:00Z",
                      refs: ["HEAD", "feat/divergent"],
                    },
                  ],
                  truncated: false,
                }),
              };
            }
            const requestedPaths = Array.isArray(args.paths)
              ? (args.paths as Array<string>)
              : undefined;
            const wtFiles = [
              {
                path: "feat.ts",
                old_path: null,
                status: "modified",
                kind: "tracked",
                additions: 1,
                deletions: 0,
                hunks: [
                  {
                    diff: "@@ -1,0 +1,1 @@\n+divergent",
                    header: "@@ -1,0 +1,1 @@",
                    truncated: false,
                  },
                ],
              },
            ].filter((f) => !requestedPaths || requestedPaths.includes(f.path));
            return {
              text: JSON.stringify({
                diff: { files: wtFiles, has_more: false, truncated: false },
                files: wtFiles,
                summary: { branch: "feat/divergent", head_commit: headSha, non_git_project: false },
              }),
            };
          },
          ["call_runtime_tool", "list_project_files"],
        );
        const divergentPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport: divergentTransport },
        );
        const divergentBr = divergentPreview?.sources.find((s) => s.kind === "branch-range");
        expect(divergentPreview?.incomplete).toBe(true);
        expect(divergentBr?.truncated).toBe(true);
        expect(divergentBr?.mergeBase).toBeUndefined();

        const divergentCommits = yield* readRemoteBranchCommitsIfRemote(
          { cwd: fixture.placeholder },
          { transport: divergentTransport },
        );
        expect(divergentCommits?.commits).toHaveLength(1);
        expect(divergentCommits?.truncated).toBe(true);

        // 6. Branch commits and diff preview agree when workspace branch is `main`, HEAD carries
        //    extra branch refs (`["HEAD","feature","main"]`), and `origin/main` is on the parent.
        const multiHeadRefTransport = makeMcpFetch(
          (toolName, args) => {
            if (toolName === "read_git_log") {
              return {
                text: JSON.stringify({
                  commits: [
                    {
                      hash: headSha,
                      subject: "local main ahead",
                      author_date: "2026-12-16T00:00:00Z",
                      refs: ["HEAD", "feature", "main"],
                    },
                    {
                      hash: baseSha,
                      subject: "origin main parent",
                      author_date: "2026-12-15T00:00:00Z",
                      refs: ["origin/main"],
                    },
                  ],
                  truncated: false,
                }),
              };
            }
            const scope = args.scope as { kind?: string } | undefined;
            if (scope?.kind === "committed") {
              const committedFiles = [
                {
                  path: "multi-ref.ts",
                  old_path: null,
                  status: "added",
                  kind: "tracked",
                  additions: 1,
                  deletions: 0,
                  hunks: [
                    {
                      diff: "@@ -0,0 +1,1 @@\n+multi",
                      header: "@@ -0,0 +1,1 @@",
                      truncated: false,
                    },
                  ],
                },
              ];
              return {
                text: JSON.stringify({
                  diff: { files: committedFiles, has_more: false, truncated: false },
                  files: committedFiles,
                  summary: { branch: "main", head: { commit: headSha }, non_git_project: false },
                }),
              };
            }
            return {
              text: JSON.stringify({
                diff: { files: [], has_more: false, truncated: false },
                files: [],
                summary: { branch: "main", head: { commit: headSha }, non_git_project: false },
              }),
            };
          },
          ["call_runtime_tool", "list_project_files"],
        );
        const multiRefCommits = yield* readRemoteBranchCommitsIfRemote(
          { cwd: fixture.placeholder },
          { transport: multiHeadRefTransport },
        );
        expect(multiRefCommits?.commits).toHaveLength(1);
        expect(multiRefCommits?.commits[0]?.sha).toBe(headSha);
        const multiRefPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "branch-range" },
          { transport: multiHeadRefTransport },
        );
        const multiRefBr = multiRefPreview?.sources.find((s) => s.kind === "branch-range");
        expect(multiRefBr?.baseRef).toBe("origin/main");
        expect(multiRefBr?.mergeBase).toBe(baseSha);

        // 7. Empty/unrecognized/error payloads fail closed instead of pretending to be a clean repo.
        for (const badPayload of [
          "",
          "error: unavailable",
          JSON.stringify({ ok: false, output: "runner offline" }),
          JSON.stringify({ status: "failed", exit_code: 1, files: [] }),
          JSON.stringify({ status: 500, commits: [] }),
          JSON.stringify({ status: 500, output: "## main" }),
          "error: runner failed\ncommits:",
          "summary:\n  error: runner unavailable\nfiles:",
          "state: failed\nfiles:",
          JSON.stringify({ is_error: true }),
          JSON.stringify({ is_error: true, commits: [], files: [], diff: {}, summary: {} }),
        ]) {
          const badTransport = makeMcpFetch(() => ({ text: badPayload }));
          const localErr = yield* Effect.flip(
            readRemoteLocalStatusIfRemote(fixture.placeholder, { transport: badTransport }),
          );
          expect(localErr._tag).toBe("GitCommandError");
          const commitsErr = yield* Effect.flip(
            readRemoteBranchCommitsIfRemote(
              { cwd: fixture.placeholder },
              { transport: badTransport },
            ),
          );
          expect(commitsErr._tag).toBe("GitCommandError");
          const previewErr = yield* Effect.flip(
            readRemoteDiffPreviewIfRemote(
              { cwd: fixture.placeholder },
              { transport: badTransport },
            ),
          );
          expect(previewErr._tag).toBe("GitCommandError");
        }

        // Fallback read_workspace_changes returning `exit_code: 1` fails closed even with `## main`,
        // while `status: clean` succeeds cleanly.
        const fallbackErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(fixture.placeholder, {
            transport: makeMcpFetch((toolName) =>
              toolName === "review_changes"
                ? { text: "error: review unavailable" }
                : { text: "exit_code: 1\n## main\n" },
            ),
          }),
        );
        expect(fallbackErr._tag).toBe("GitCommandError");

        const cleanStatus = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: makeMcpFetch((toolName) =>
            toolName === "review_changes"
              ? { text: "error: review unavailable" }
              : { text: "status: clean\n## main\n" },
          ),
        });
        expect(cleanStatus).toMatchObject({
          isRepo: true,
          refName: "main",
          hasWorkingTreeChanges: false,
        });

        const indentedLogErr = yield* Effect.flip(
          readRemoteBranchCommitsIfRemote(
            { cwd: fixture.placeholder },
            { transport: makeMcpFetch(() => ({ text: "commits:\n  error: fatal\n" })) },
          ),
        );
        expect(indentedLogErr._tag).toBe("GitCommandError");

        const snakeIsErrorTransport: typeof fetch = async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method: string };
          if (req.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            });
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
                  { name: "call_runtime_tool", inputSchema: { type: "object", properties: {} } },
                  { name: "read_files", inputSchema: { type: "object", properties: {} } },
                ],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { is_error: true, content: [{ type: "text", text: "## main\n" }] },
          });
        };
        const snakeStatusErr = yield* Effect.flip(
          readRemoteLocalStatusIfRemote(fixture.placeholder, { transport: snakeIsErrorTransport }),
        );
        expect(snakeStatusErr._tag).toBe("GitCommandError");
        const snakeDiffErr = yield* Effect.flip(
          readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder },
            { transport: snakeIsErrorTransport },
          ),
        );
        expect(snakeDiffErr._tag).toBe("GitCommandError");

        // 8. Branch-range retains newly added files emptied in workspace, and honors ignoreWhitespace.
        const wsParentSha = "c".repeat(40);
        const wsHeadSha = "d".repeat(40);
        const emptyAddedAndWsTransport = makeMcpFetch((tool, args) => {
          if (tool === "read_git_log") {
            return {
              text: [
                "commits:",
                "  [0]",
                `    hash: ${wsHeadSha}`,
                "    author_date: 2026-12-15T10:00:00Z",
                "    subject: feat commit",
                "    refs:",
                "        HEAD -> feat/demo",
                "  [1]",
                `    hash: ${wsParentSha}`,
                "    author_date: 2026-12-14T10:00:00Z",
                "    subject: base commit",
                "    refs:",
                "        origin/main",
                "truncated: false",
              ].join("\n"),
            };
          }
          if (tool === "review_changes") {
            const scope = args.scope as { kind?: string } | undefined;
            const defer =
              Array.isArray(args.paths) && args.paths.includes(".zxcz-review-stat-only");
            if (scope?.kind === "committed") {
              const files = [
                {
                  path: "empty-added.txt",
                  old_path: null,
                  status: "added",
                  kind: "tracked",
                  additions: 1,
                  deletions: 0,
                  hunks: [
                    {
                      diff: "@@ -0,0 +1 @@\n+temporary line",
                      header: "@@ -0,0 +1 @@",
                      truncated: false,
                    },
                  ],
                },
                {
                  path: "ws-only.ts",
                  old_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 1,
                  hunks: [
                    {
                      diff: "@@ -1 +1 @@\n-const x = 1;\n+  const   x  =  1 ;",
                      header: "@@ -1 +1 @@",
                      truncated: false,
                    },
                  ],
                },
              ];
              return {
                text: JSON.stringify({
                  diff: {
                    files: defer ? [] : files,
                    has_more: false,
                    truncated: false,
                  },
                  files: files.map((f) => ({
                    path: f.path,
                    previous_path: f.old_path,
                    status: f.status,
                    kind: f.kind,
                    additions: f.additions,
                    deletions: f.deletions,
                  })),
                  summary: {
                    branch: "feat/demo",
                    head: { commit: wsHeadSha },
                    non_git_project: false,
                  },
                }),
              };
            }
            const wsFiles = [
              {
                path: "empty-added.txt",
                old_path: null,
                status: "modified",
                kind: "tracked",
                additions: 0,
                deletions: 1,
                hunks: [
                  {
                    diff: "@@ -1 +0,0 @@\n-temporary line",
                    header: "@@ -1 +0,0 @@",
                    truncated: false,
                  },
                ],
              },
              {
                path: "mixed-ws.ts",
                old_path: null,
                status: "modified",
                kind: "tracked",
                additions: 2,
                deletions: 2,
                hunks: [
                  {
                    diff: "@@ -1,2 +1,2 @@\n-  const a = 1;\n-  const b = 2;\n+    const a = 1;\n+    const b = 3;",
                    header: "@@ -1,2 +1,2 @@",
                    truncated: false,
                  },
                ],
              },
              {
                path: "wt-ws-only.ts",
                old_path: null,
                status: "modified",
                kind: "tracked",
                additions: 1,
                deletions: 1,
                hunks: [
                  {
                    diff: "@@ -1 +1 @@\n-const y = 2;\n+  const y = 2;",
                    header: "@@ -1 +1 @@",
                    truncated: false,
                  },
                ],
              },
            ];
            return {
              text: JSON.stringify({
                diff: {
                  files: defer ? [] : wsFiles,
                  has_more: false,
                  truncated: false,
                },
                files: wsFiles.map((f) => ({
                  path: f.path,
                  previous_path: f.old_path,
                  status: f.status,
                  kind: f.kind,
                  additions: f.additions,
                  deletions: f.deletions,
                })),
                summary: {
                  branch: "feat/demo",
                  head: { commit: wsHeadSha },
                  non_git_project: false,
                },
              }),
            };
          }
          return { text: "" };
        });

        const normalBranchPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, ignoreWhitespace: false },
          { transport: emptyAddedAndWsTransport },
        );
        const normalBranch = normalBranchPreview?.sources.find((s) => s.kind === "branch-range");
        expect(normalBranch?.files).toContainEqual({
          path: "empty-added.txt",
          previousPath: null,
          changeType: "new",
          additions: 0,
          deletions: 0,
        });
        expect(normalBranch?.diff).toContain(
          "diff --git a/empty-added.txt b/empty-added.txt\nnew file mode 100644",
        );
        expect((normalBranch?.files ?? []).map((f) => f.path)).toContain("ws-only.ts");

        const wsIgnoredPreview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, ignoreWhitespace: true },
          { transport: emptyAddedAndWsTransport },
        );
        const wsIgnoredWt = wsIgnoredPreview?.sources.find((s) => s.kind === "working-tree");
        const wsIgnoredBranch = wsIgnoredPreview?.sources.find((s) => s.kind === "branch-range");
        expect(wsIgnoredWt?.files).toEqual([
          {
            path: "empty-added.txt",
            previousPath: null,
            changeType: "change",
            additions: 0,
            deletions: 1,
          },
          {
            path: "mixed-ws.ts",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
        ]);
        expect(wsIgnoredWt?.diff).not.toContain("wt-ws-only.ts");
        expect(wsIgnoredWt?.diff).not.toContain("-  const a = 1;");
        expect(wsIgnoredWt?.diff).toContain("+    const b = 3;");
        expect(wsIgnoredBranch?.files).toEqual([
          {
            path: "empty-added.txt",
            previousPath: null,
            changeType: "new",
            additions: 0,
            deletions: 0,
          },
          {
            path: "mixed-ws.ts",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
        ]);
        expect(wsIgnoredBranch?.diffHash).not.toBe(normalBranch?.diffHash);

        const metaEmptyAndWs = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, metadataOnly: true, ignoreWhitespace: true },
          { transport: emptyAddedAndWsTransport },
        );
        const metaBranch = metaEmptyAndWs?.sources.find((s) => s.kind === "branch-range");
        expect(metaBranch?.patchesDeferred).toBe(true);
        expect(metaBranch?.diff).toBe("");
        expect(metaBranch?.files).toEqual(wsIgnoredBranch?.files);

        // 9. Large (>500-line) mixed hunks, zero-count hunk coords, and incomplete truncated patch files.
        const hugeOldLines = [
          ...Array.from({ length: 250 }, (_, idx) => `-  const indentOnlyA_${idx} = ${idx};`),
          "-  const realChangeA = 1;",
          ...Array.from({ length: 253 }, (_, idx) => `-  const indentOnlyB_${idx} = ${idx};`),
          "-  const realChangeB = 2;",
        ];
        const hugeNewLines = [
          ...Array.from({ length: 250 }, (_, idx) => `+    const indentOnlyA_${idx} = ${idx};`),
          "+    const realChangeA = 10;",
          ...Array.from({ length: 253 }, (_, idx) => `+    const indentOnlyB_${idx} = ${idx};`),
          "+    const realChangeB = 20;",
        ];
        const edgeWsTransport = makeMcpFetch((tool) => {
          if (tool === "read_git_log") {
            return {
              text: [
                "commits:",
                "  [0]",
                `    hash: ${wsHeadSha}`,
                "    author_date: 2026-12-15T10:00:00Z",
                "    subject: edge commit",
                "    refs:",
                "        HEAD -> main",
                "truncated: false",
              ].join("\n"),
            };
          }
          if (tool === "review_changes") {
            return {
              text: JSON.stringify({
                diff: {
                  has_more: false,
                  truncated: true,
                  files: [
                    {
                      path: "large-mixed.ts",
                      old_path: null,
                      status: "modified",
                      kind: "tracked",
                      hunks: [
                        {
                          diff: [
                            `@@ -1,${hugeOldLines.length} +1,${hugeNewLines.length} @@`,
                            ...hugeOldLines,
                            ...hugeNewLines,
                          ].join("\n"),
                          header: `@@ -1,${hugeOldLines.length} +1,${hugeNewLines.length} @@`,
                          truncated: false,
                        },
                      ],
                    },
                    {
                      path: "zero-insert.ts",
                      old_path: null,
                      status: "modified",
                      kind: "tracked",
                      hunks: [
                        {
                          diff: "@@ -5,0 +6 @@\n+insertedLine()",
                          header: "@@ -5,0 +6 @@",
                          truncated: false,
                        },
                      ],
                    },
                    {
                      path: "partial-ws.ts",
                      old_path: null,
                      status: "modified",
                      kind: "tracked",
                      hunks: [
                        {
                          diff: "@@ -1 +1 @@\n-const onlyWs = 1;\n+  const onlyWs = 1;",
                          header: "@@ -1 +1 @@",
                          truncated: false,
                        },
                      ],
                    },
                  ],
                },
                files: [
                  {
                    path: "large-mixed.ts",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: hugeNewLines.length,
                    deletions: hugeOldLines.length,
                  },
                  {
                    path: "zero-insert.ts",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 1,
                    deletions: 0,
                  },
                  {
                    path: "partial-ws.ts",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 4,
                    deletions: 4,
                  },
                ],
                summary: { branch: "main", head: { commit: wsHeadSha }, non_git_project: false },
              }),
            };
          }
          return { text: "" };
        });

        for (const metadataOnly of [false, true] as const) {
          const edgeRes = yield* readRemoteDiffPreviewIfRemote(
            {
              cwd: fixture.placeholder,
              sourceKind: "working-tree",
              ignoreWhitespace: true,
              metadataOnly,
            },
            { transport: edgeWsTransport },
          );
          const wt = edgeRes?.sources[0];
          expect(wt?.files).toEqual([
            {
              path: "large-mixed.ts",
              previousPath: null,
              changeType: "change",
              additions: 2,
              deletions: 2,
            },
            {
              path: "zero-insert.ts",
              previousPath: null,
              changeType: "change",
              additions: 1,
              deletions: 0,
            },
            {
              path: "partial-ws.ts",
              previousPath: null,
              changeType: "change",
              additions: 3,
              deletions: 3,
            },
          ]);
          if (!metadataOnly) {
            expect(wt?.diff).toContain("@@ -5,0 +6 @@\n+insertedLine()");
            expect(wt?.diff).toContain("diff --git a/partial-ws.ts b/partial-ws.ts");
          }
        }
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "fails closed on outer MCP error envelopes, preserves \\v/\\f and truncated overlapping branch patches, and handles 2000x2000 ignoreWhitespace hunks",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      const baseSha = "c".repeat(40);
      const headSha = "d".repeat(40);

      yield* Effect.gen(function* () {
        // 1. Outer MCP `error` envelopes fail closed across initialize, tools/list, call_runtime_tool, and read_files.
        for (const phase of ["initialize", "tools/list", "gateway", "read_files"] as const) {
          let readFilesCalled = false;
          const errTransport: typeof fetch = async (_url, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method: string;
              params?: { name?: string };
            };
            if (req.method === "initialize") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  ...(phase === "initialize" ? { error: "init denied" } : {}),
                  protocolVersion: "2025-03-26",
                  capabilities: { tools: {} },
                },
              });
            }
            if (req.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            if (req.method === "tools/list") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  ...(phase === "tools/list" ? { error: "list denied" } : {}),
                  tools: [
                    {
                      name: "call_runtime_tool",
                      inputSchema: { type: "object", properties: {} },
                    },
                    {
                      name: "read_files",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                },
              });
            }
            if (req.params?.name === "read_files") {
              readFilesCalled = true;
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  ...(phase === "read_files" ? { error: "read denied" } : {}),
                  content: [{ type: "text", text: "==> a.ts:1-1 of 1 (read_revision 5)\nok\n" }],
                },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                ...(phase === "gateway" ? { error: "gateway denied" } : {}),
                content: [{ type: "text", text: "status: clean\n## main\n" }],
              },
            });
          };

          if (phase === "read_files") {
            const fileErr = yield* Effect.flip(
              readRemoteDiffFileContentsIfRemote(
                {
                  cwd: fixture.placeholder,
                  sourceKind: "working-tree",
                  changeType: "new",
                  baseRef: null,
                  headRef: null,
                  oldPath: "a.ts",
                  newPath: "a.ts",
                },
                { transport: errTransport },
              ),
            );
            expect(readFilesCalled).toBe(true);
            expect(fileErr._tag).toBe("GitCommandError");
          } else {
            const localErr = yield* Effect.flip(
              readRemoteLocalStatusIfRemote(fixture.placeholder, { transport: errTransport }),
            );
            expect(localErr._tag).toBe("GitCommandError");
            if (phase === "gateway") {
              const okFile = yield* readRemoteDiffFileContentsIfRemote(
                {
                  cwd: fixture.placeholder,
                  sourceKind: "working-tree",
                  changeType: "new",
                  baseRef: null,
                  headRef: null,
                  oldPath: "a.ts",
                  newPath: "a.ts",
                },
                { transport: errTransport },
              );
              expect(okFile).toEqual({ oldContents: "", newContents: "ok\n" });
            }
          }
        }

        // 2. \v and \f remain visible under ignoreWhitespace (matching git diff -w) and 2000x2000 hunks scale cleanly.
        const largeOld = Array.from({ length: 2000 }, (_, i) => `-old_${i}`);
        const largeNew = Array.from({ length: 2000 }, (_, i) => `+new_${i}`);
        const wsEdgeTransport = makeMcpFetch((tool) => {
          if (tool === "read_git_log") {
            return {
              text: [
                "commits:",
                "  [0]",
                `    hash: ${headSha}`,
                "    author_date: 2026-12-16T00:00:00Z",
                "    subject: head",
                "    refs:",
                "      [0]",
                "        HEAD",
                "      [1]",
                "        main",
                "truncated: false",
              ].join("\n"),
            };
          }
          if (tool === "review_changes") {
            return {
              text: JSON.stringify({
                diff: {
                  has_more: false,
                  truncated: false,
                  files: [
                    {
                      path: "ctrl-chars.txt",
                      old_path: null,
                      status: "modified",
                      kind: "tracked",
                      hunks: [
                        {
                          diff: "@@ -1,2 +1,2 @@\n-ab\n+a\vb\n-cd\n+c\fd",
                          header: "@@ -1,2 +1,2 @@",
                          truncated: false,
                        },
                      ],
                    },
                    {
                      path: "big-2k.txt",
                      old_path: null,
                      status: "modified",
                      kind: "tracked",
                      hunks: [
                        {
                          diff: [
                            `@@ -1,${largeOld.length} +1,${largeNew.length} @@`,
                            ...largeOld,
                            ...largeNew,
                          ].join("\n"),
                          header: `@@ -1,${largeOld.length} +1,${largeNew.length} @@`,
                          truncated: false,
                        },
                      ],
                    },
                  ],
                },
                files: [
                  {
                    path: "ctrl-chars.txt",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 2,
                    deletions: 2,
                  },
                  {
                    path: "big-2k.txt",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 2000,
                    deletions: 2000,
                  },
                ],
                summary: { branch: "main", head: { commit: headSha }, non_git_project: false },
              }),
            };
          }
          return { text: "" };
        });

        const wsCtrlRes = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree", ignoreWhitespace: true },
          { transport: wsEdgeTransport },
        );
        const wsCtrlWt = wsCtrlRes?.sources.find((s) => s.kind === "working-tree");
        expect(wsCtrlWt?.files).toContainEqual({
          path: "ctrl-chars.txt",
          previousPath: null,
          changeType: "change",
          additions: 2,
          deletions: 2,
        });
        expect(wsCtrlWt?.diff).toContain("+a\vb");
        expect(wsCtrlWt?.diff).toContain("+c\fd");

        // 3. Truncated overlapping branch patches keep the file and unseen stats across both whitespace modes.
        const overlapTruncTransport = makeMcpFetch((tool, args) => {
          if (tool === "read_git_log") {
            return {
              text: [
                "commits:",
                "  [0]",
                `    hash: ${headSha}`,
                "    author_date: 2026-12-16T00:00:00Z",
                "    subject: feat",
                "    refs:",
                "      [0]",
                "        HEAD",
                "      [1]",
                "        feat/trunc-overlap",
                "  [1]",
                `    hash: ${baseSha}`,
                "    author_date: 2026-12-15T00:00:00Z",
                "    subject: base",
                "    refs:",
                "      [0]",
                "        main",
                "count: 2",
                "truncated: false",
              ].join("\n"),
            };
          }
          const scope = args.scope as { kind?: string } | undefined;
          if (scope?.kind === "committed") {
            return {
              text: JSON.stringify({
                diff: {
                  has_more: false,
                  truncated: false,
                  files: [
                    {
                      path: "overlap.txt",
                      old_path: null,
                      status: "modified",
                      kind: "tracked",
                      hunks: [
                        { diff: "@@ -1 +1 @@\n-a\n+b", header: "@@ -1 +1 @@", truncated: false },
                      ],
                    },
                  ],
                },
                files: [
                  {
                    path: "overlap.txt",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 1,
                    deletions: 1,
                  },
                ],
                summary: {
                  branch: "feat/trunc-overlap",
                  head: { commit: headSha },
                  non_git_project: false,
                },
              }),
            };
          }
          return {
            text: JSON.stringify({
              diff: {
                has_more: false,
                truncated: false,
                files: [
                  {
                    path: "overlap.txt",
                    old_path: null,
                    status: "modified",
                    kind: "tracked",
                    hunks: [
                      { diff: "@@ -1 +1 @@\n-b\n+a", header: "@@ -1 +1 @@", truncated: false },
                    ],
                  },
                ],
              },
              files: [
                {
                  path: "overlap.txt",
                  previous_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 4,
                  deletions: 1,
                },
              ],
              summary: {
                branch: "feat/trunc-overlap",
                head: { commit: headSha },
                non_git_project: false,
              },
            }),
          };
        });

        for (const ignoreWhitespace of [false, true] as const) {
          const overlapPreview = yield* readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, sourceKind: "branch-range", ignoreWhitespace },
            { transport: overlapTruncTransport },
          );
          const br = overlapPreview?.sources.find((s) => s.kind === "branch-range");
          expect(br?.files).toEqual([
            {
              path: "overlap.txt",
              previousPath: null,
              changeType: "change",
              additions: 3,
              deletions: 0,
            },
          ]);
          expect(br?.diff).toContain("diff --git a/overlap.txt b/overlap.txt");
          expect(br?.truncated).toBe(true);
          expect(overlapPreview?.incomplete).toBe(true);
        }

        // 4. Partial overlapping deletions never retain impossible + lines or positive additions.
        const partialOverlapDeleteTransport = makeMcpFetch((tool, args) => {
          if (tool === "read_git_log") {
            return {
              text: [
                "commits:",
                "  [0]",
                `    hash: ${headSha}`,
                "    author_date: 2026-12-16T00:00:00Z",
                "    subject: feat",
                "    refs:",
                "      [0]",
                "        HEAD",
                "      [1]",
                "        feat/partial-del",
                "  [1]",
                `    hash: ${baseSha}`,
                "    author_date: 2026-12-15T00:00:00Z",
                "    subject: base",
                "    refs:",
                "      [0]",
                "        main",
                "count: 2",
                "truncated: false",
              ].join("\n"),
            };
          }
          const scope = args.scope as { kind?: string } | undefined;
          if (scope?.kind === "committed") {
            return {
              text: JSON.stringify({
                diff: {
                  has_more: false,
                  truncated: false,
                  files: [
                    {
                      path: "x.txt",
                      old_path: null,
                      status: "modified",
                      kind: "tracked",
                      hunks: [
                        { diff: "@@ -1 +1 @@\n-a\n+b", header: "@@ -1 +1 @@", truncated: false },
                      ],
                    },
                  ],
                },
                files: [
                  {
                    path: "x.txt",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 1,
                    deletions: 1,
                  },
                ],
                summary: {
                  branch: "feat/partial-del",
                  head: { commit: headSha },
                  non_git_project: false,
                },
              }),
            };
          }
          return {
            text: JSON.stringify({
              diff: {
                has_more: false,
                truncated: false,
                files: [],
              },
              files: [
                {
                  path: "x.txt",
                  previous_path: null,
                  status: "deleted",
                  kind: "tracked",
                  additions: 0,
                  deletions: 1,
                },
              ],
              summary: {
                branch: "feat/partial-del",
                head: { commit: headSha },
                non_git_project: false,
              },
            }),
          };
        });

        for (const ignoreWhitespace of [false, true] as const) {
          const partialDelPreview = yield* readRemoteDiffPreviewIfRemote(
            { cwd: fixture.placeholder, sourceKind: "branch-range", ignoreWhitespace },
            { transport: partialOverlapDeleteTransport },
          );
          const br = partialDelPreview?.sources.find((s) => s.kind === "branch-range");
          expect(br?.files).toEqual([
            {
              path: "x.txt",
              previousPath: null,
              changeType: "deleted",
              additions: 0,
              deletions: 1,
            },
          ]);
          expect(br?.truncated).toBe(true);
          expect(partialDelPreview?.incomplete).toBe(true);
          expect(br?.diff).toContain("deleted file mode 100644");
          expect(br?.diff).not.toContain("+b");
        }

        // 5. Dual-missing overlapping patches (including 0/0 binary/mode-only files) preserve files and mark truncated & incomplete across all whitespace and metadataOnly modes.
        const dualMissingTransport = makeMcpFetch((tool, args) => {
          if (tool === "read_git_log") {
            return {
              text: [
                "commits:",
                "  [0]",
                `    hash: ${headSha}`,
                "    author_date: 2026-12-16T00:00:00Z",
                "    subject: feat",
                "    refs:",
                "      [0]",
                "        HEAD",
                "      [1]",
                "        feat/dual-missing",
                "  [1]",
                `    hash: ${baseSha}`,
                "    author_date: 2026-12-15T00:00:00Z",
                "    subject: base",
                "    refs:",
                "      [0]",
                "        main",
                "count: 2",
                "truncated: false",
              ].join("\n"),
            };
          }
          const scope = args.scope as { kind?: string } | undefined;
          if (scope?.kind === "committed") {
            return {
              text: JSON.stringify({
                diff: { has_more: false, truncated: false, files: [] },
                files: [
                  {
                    path: "a.txt",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 1,
                    deletions: 1,
                  },
                  {
                    path: "b.txt",
                    previous_path: null,
                    status: "added",
                    kind: "tracked",
                    additions: 2,
                    deletions: 0,
                  },
                  {
                    path: "c.bin",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 0,
                    deletions: 0,
                  },
                ],
                summary: {
                  branch: "feat/dual-missing",
                  head: { commit: headSha },
                  non_git_project: false,
                },
              }),
            };
          }
          return {
            text: JSON.stringify({
              diff: { has_more: false, truncated: false, files: [] },
              files: [
                {
                  path: "a.txt",
                  previous_path: null,
                  status: "deleted",
                  kind: "tracked",
                  additions: 0,
                  deletions: 2,
                },
                {
                  path: "b.txt",
                  previous_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 1,
                  deletions: 1,
                },
                {
                  path: "c.bin",
                  previous_path: null,
                  status: "modified",
                  kind: "tracked",
                  additions: 0,
                  deletions: 0,
                },
              ],
              summary: {
                branch: "feat/dual-missing",
                head: { commit: headSha },
                non_git_project: false,
              },
            }),
          };
        });

        for (const metadataOnly of [false, true] as const) {
          for (const ignoreWhitespace of [false, true] as const) {
            const dualMissingPreview = yield* readRemoteDiffPreviewIfRemote(
              {
                cwd: fixture.placeholder,
                sourceKind: "branch-range",
                metadataOnly,
                ignoreWhitespace,
              },
              { transport: dualMissingTransport },
            );
            const br = dualMissingPreview?.sources.find((s) => s.kind === "branch-range");
            expect(br?.files).toEqual([
              {
                path: "a.txt",
                previousPath: null,
                changeType: "deleted",
                additions: 0,
                deletions: 2,
              },
              {
                path: "b.txt",
                previousPath: null,
                changeType: "new",
                additions: 2,
                deletions: 0,
              },
              {
                path: "c.bin",
                previousPath: null,
                changeType: "change",
                additions: 0,
                deletions: 0,
              },
            ]);
            expect(br?.truncated).toBe(true);
            expect(dualMissingPreview?.incomplete).toBe(true);
          }
        }

        // 6. Overlapping 0/0 modified files with empty-hunk records (one or both sides) are retained and flagged incomplete across all modes.
        for (const patchMode of ["both-absent", "one-empty-hunk", "both-empty-hunks"] as const) {
          const emptyHunkTransport = makeMcpFetch((tool, args) => {
            if (tool === "read_git_log") {
              return {
                text: [
                  "commits:",
                  "  [0]",
                  `    hash: ${headSha}`,
                  "    author_date: 2026-12-16T00:00:00Z",
                  "    subject: feat",
                  "    refs:",
                  "      [0]",
                  "        HEAD",
                  "      [1]",
                  "        feat/empty-hunk",
                  "  [1]",
                  `    hash: ${baseSha}`,
                  "    author_date: 2026-12-15T00:00:00Z",
                  "    subject: base",
                  "    refs:",
                  "      [0]",
                  "        main",
                  "count: 2",
                  "truncated: false",
                ].join("\n"),
              };
            }
            const scope = args.scope as { kind?: string } | undefined;
            const cBinPatch = {
              path: "c.bin",
              old_path: null,
              status: "modified",
              kind: "tracked",
              hunks: [],
            };
            const cBinStat = {
              path: "c.bin",
              previous_path: null,
              status: "modified",
              kind: "tracked",
              additions: 0,
              deletions: 0,
            };
            const includePatch =
              patchMode === "both-empty-hunks" ||
              (patchMode === "one-empty-hunk" && scope?.kind === "committed");
            return {
              text: JSON.stringify({
                diff: {
                  has_more: false,
                  truncated: false,
                  files: includePatch ? [cBinPatch] : [],
                },
                files: [cBinStat],
                summary: {
                  branch: "feat/empty-hunk",
                  head: { commit: headSha },
                  non_git_project: false,
                },
              }),
            };
          });

          for (const metadataOnly of [false, true] as const) {
            for (const ignoreWhitespace of [false, true] as const) {
              const emptyHunkPreview = yield* readRemoteDiffPreviewIfRemote(
                {
                  cwd: fixture.placeholder,
                  sourceKind: "branch-range",
                  metadataOnly,
                  ignoreWhitespace,
                },
                { transport: emptyHunkTransport },
              );
              const br = emptyHunkPreview?.sources.find((s) => s.kind === "branch-range");
              expect(br?.files).toEqual([
                {
                  path: "c.bin",
                  previousPath: null,
                  changeType: "change",
                  additions: 0,
                  deletions: 0,
                },
              ]);
              expect(br?.truncated).toBe(true);
              expect(emptyHunkPreview?.incomplete).toBe(true);
            }
          }
        }

        // 13. Overlapping EOF newline removal (`a\n` -> `b\n` -> `a`) is preserved across all metadataOnly x ignoreWhitespace combinations,
        //     while a true symmetric no-newline round-trip (`a` -> `b` -> `a`) still cancels cleanly.
        for (const [caseName, expectCancelled, committedDiff, workspaceDiff] of [
          [
            "eof-newline-removed",
            false,
            "@@ -1 +1 @@\n-a\n+b",
            "@@ -1 +1 @@\n-b\n+a\n\\ No newline at end of file",
          ],
          [
            "symmetric-no-eof-newline",
            true,
            "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file",
            "@@ -1 +1 @@\n-b\n\\ No newline at end of file\n+a\n\\ No newline at end of file",
          ],
        ] as const) {
          const eofTransport = makeMcpFetch((toolName, args) => {
            if (toolName === "read_git_log") {
              return {
                text: [
                  "commits:",
                  "  [0]",
                  `    hash: ${headSha}`,
                  "    author_date: 2026-12-15T01:00:00Z",
                  `    subject: ${caseName}`,
                  "    refs:",
                  "      [0]",
                  "        HEAD",
                  "      [1]",
                  `        feat/${caseName}`,
                  "  [1]",
                  `    hash: ${baseSha}`,
                  "    author_date: 2026-12-15T00:00:00Z",
                  "    subject: base",
                  "    refs:",
                  "      [0]",
                  "        main",
                  "count: 2",
                  "truncated: false",
                ].join("\n"),
              };
            }
            const scope = args.scope as { kind?: string } | undefined;
            const hunkDiff = scope?.kind === "committed" ? committedDiff : workspaceDiff;
            return {
              text: JSON.stringify({
                diff: {
                  has_more: false,
                  truncated: false,
                  files: [
                    {
                      path: "eof.txt",
                      old_path: null,
                      status: "modified",
                      kind: "tracked",
                      hunks: [{ diff: hunkDiff, header: "@@ -1 +1 @@", truncated: false }],
                    },
                  ],
                },
                files: [
                  {
                    path: "eof.txt",
                    previous_path: null,
                    status: "modified",
                    kind: "tracked",
                    additions: 1,
                    deletions: 1,
                  },
                ],
                summary: {
                  branch: `feat/${caseName}`,
                  head: { commit: headSha },
                  non_git_project: false,
                },
              }),
            };
          });

          for (const metadataOnly of [false, true] as const) {
            for (const ignoreWhitespace of [false, true] as const) {
              const eofPreview = yield* readRemoteDiffPreviewIfRemote(
                {
                  cwd: fixture.placeholder,
                  sourceKind: "branch-range",
                  metadataOnly,
                  ignoreWhitespace,
                },
                { transport: eofTransport },
              );
              const br = eofPreview?.sources.find((s) => s.kind === "branch-range");
              expect(br?.truncated).toBe(false);
              expect(eofPreview?.incomplete).toBeUndefined();
              if (expectCancelled) {
                expect(br?.files).toEqual([]);
                if (!metadataOnly) {
                  expect(br?.diff).toBe("");
                }
              } else {
                expect(br?.files).toEqual([
                  {
                    path: "eof.txt",
                    previousPath: null,
                    changeType: "change",
                    additions: 1,
                    deletions: 1,
                  },
                ]);
                if (!metadataOnly) {
                  expect(br?.diff).toContain("\\ No newline at end of file");
                }
              }
            }
          }
        }
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

for (const stop of ["interruption", "deadline"] as const) {
  effectIt.effect(`stops remote diff paging on ${stop}`, () => {
    // Model the platform's separately owned timeout, not the caller fiber's interruption.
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
        text: [
          "continuation: next",
          "diff:",
          "  has_more: true",
          "  truncated: false",
          "summary:",
          "  branch: main",
          "  non_git_project: false",
        ].join("\n"),
      }));
      const signals = new Set<AbortSignal>();
      let requests = 0;
      const transport: typeof fetch = async (url, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error("Expected an MCP request signal.");
        signals.add(signal);
        requests += 1;
        // Initialize, notify, list tools and finish page one before stalling page two.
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

it("parses rename diffstats and spaced, quoted, and non-ASCII paths without wrong paths or duplicates", () => {
  const wc = parseReadWorkspaceChangesOutput(
    [
      "## main...origin/main",
      "RM src/old.ts -> src/new.ts",
      "RM src/old -> src/new}.ts",
      "R  src/{v1}/old.ts -> src/{v1}/new.ts",
      'R  old -> "new{a => b}.ts"',
      'R  "src/{a => b}/old.ts" -> "src/{a => b}/new.ts"',
      "R  src/sub/move_up.ts -> src/move_up.ts",
      "R  src/move_down.ts -> src/sub/move_down.ts",
      "R  sub/root_up.ts -> root_up.ts",
      'RM "dir one/old file.ts" -> "dir two/new file.ts"',
      'RM "src/caf\\303\\251 old.ts" -> "src/caf\\303\\251 new.ts"',
      'R  src/dir/old.ts -> "src/dir/caf\\303\\251.ts"',
      "R  assets/old.png -> assets/new.png",
      ' M "caf\\303\\251.ts"',
      ' M "quo\\"te.ts"',
      ' M "src/a -> b.ts"',
      ' M "src/a => b.ts"',
      'R  "a -> b.ts" -> "c -> d.ts"',
      "R  a -> b",
      '?? "a => b"',
      "R  c -> d",
      '!! "c => d"',
      ' M " report.txt"',
      ' M " diagram.png"',
      ' M " lead => target.txt"',
      ' M "trailing.txt "',
      'R  old-report.txt -> " next-report.txt"',
      'R  "caf\\303\\251-report.txt" -> " quoted-next.txt"',
      '?? "untracked \\"q\\" caf\\303\\251.ts"',
      '?? "\\056\\056/escape.ts"',
      " src/{old.ts => new.ts} | 3 ++-",
      " src/{old => new}.ts} | 1 +",
      " src/{v1}/{old.ts => new.ts} | 0",
      " old => new{a => b}.ts | 0",
      " src/{a => b}/{old.ts => new.ts} | 0",
      " src/{sub => }/move_up.ts | 0",
      " src/{ => sub}/move_down.ts | 0",
      " {sub => }/root_up.ts | 0",
      " dir one/old file.ts => dir two/new file.ts | 2 +-",
      ' "src/caf\\303\\251 old.ts" => "src/caf\\303\\251 new.ts" | 1 +',
      ' src/dir/old.ts => "src/dir/caf\\303\\251.ts" | 0',
      " assets/{old.png => new.png} | Bin 10 -> 12 bytes",
      ' "caf\\303\\251.ts" | 1 +',
      ' "quo\\"te.ts" | 1 +',
      " src/a -> b.ts | 1 +",
      " src/a => b.ts | 1 +",
      " a => b | 1 +",
      " c => d | 2 --",
      "  report.txt   | 1 +",
      "  diagram.png  | Bin 0 -> 8 bytes",
      "  lead => target.txt | 1 +",
      " trailing.txt  | 1 +",
      " old-report.txt =>  next-report.txt | 1 +",
      ' "caf\\303\\251-report.txt" =>  quoted-next.txt | 1 +',
      " 18 files changed, 15 insertions(+), 4 deletions(-)",
    ].join("\n"),
  );

  expect(wc.branch).toBe("main");
  expect(wc.files).toEqual([
    { path: "src/new.ts", insertions: 2, deletions: 1 },
    { path: "src/new}.ts", insertions: 1, deletions: 0 },
    { path: "src/{v1}/new.ts", insertions: 0, deletions: 0 },
    { path: "new{a => b}.ts", insertions: 0, deletions: 0 },
    { path: "src/{a => b}/new.ts", insertions: 0, deletions: 0 },
    { path: "src/move_up.ts", insertions: 0, deletions: 0 },
    { path: "src/sub/move_down.ts", insertions: 0, deletions: 0 },
    { path: "root_up.ts", insertions: 0, deletions: 0 },
    { path: "dir two/new file.ts", insertions: 1, deletions: 1 },
    { path: "src/café new.ts", insertions: 1, deletions: 0 },
    { path: "src/dir/café.ts", insertions: 0, deletions: 0 },
    { path: "assets/new.png", insertions: 0, deletions: 0 },
    { path: "café.ts", insertions: 1, deletions: 0 },
    { path: 'quo"te.ts', insertions: 1, deletions: 0 },
    { path: "src/a -> b.ts", insertions: 1, deletions: 0 },
    { path: "src/a => b.ts", insertions: 1, deletions: 0 },
    { path: "b", insertions: 1, deletions: 0 },
    { path: "d", insertions: 0, deletions: 2 },
    { path: "c -> d.ts", insertions: 0, deletions: 0 },
    { path: "a => b", insertions: 0, deletions: 0 },
    { path: "c => d", insertions: 0, deletions: 0 },
    { path: 'untracked "q" café.ts', insertions: 0, deletions: 0 },
  ]);
  expect(wc.insertions).toBe(10);
  expect(wc.deletions).toBe(4);
});

it("reconciles repeated diffstat labels across colliding tracked literal files and renames", () => {
  const wc = parseReadWorkspaceChangesOutput(
    [
      "## main",
      ' M "a => b"',
      "RM a -> b",
      "R  z -> c",
      ' M "z => c"',
      "RM src/old.ts -> src/new.ts",
      ' M "src/{old.ts => new.ts}"',
      ' M "p => q => r"',
      'RM p -> "q => r"',
      'RM "p => q" -> r',
      ' M "x => y"',
      "RD x -> y",
      " a => b | 1 +",
      " a => b | 1 +",
      " z => c | 1 +",
      " z => c | 3 +++",
      " src/{old.ts => new.ts} | 2 +-",
      " src/{old.ts => new.ts} | 3 +++",
      " p => q => r | 1 +",
      " p => q => r | 2 ++",
      " p => q => r | 3 +++",
      " x | 4 ----",
      " x => y | 1 +",
      " 11 files changed, 17 insertions(+), 5 deletions(-)",
    ].join("\n"),
  );

  expect(wc.files).toEqual([
    { path: "a => b", insertions: 1, deletions: 0 },
    { path: "b", insertions: 1, deletions: 0 },
    { path: "c", insertions: 1, deletions: 0 },
    { path: "z => c", insertions: 3, deletions: 0 },
    { path: "src/new.ts", insertions: 1, deletions: 1 },
    { path: "src/{old.ts => new.ts}", insertions: 3, deletions: 0 },
    { path: "p => q => r", insertions: 1, deletions: 0 },
    { path: "q => r", insertions: 2, deletions: 0 },
    { path: "r", insertions: 3, deletions: 0 },
    { path: "x", insertions: 0, deletions: 4 },
    { path: "x => y", insertions: 1, deletions: 0 },
    { path: "y", insertions: 0, deletions: 0 },
  ]);
  expect(wc.insertions).toBe(17);
  expect(wc.deletions).toBe(5);
});

it("reconciles unambiguous abbreviated diffstat paths and drops ambiguous abbreviations without inventing phantom files", () => {
  const longBase = `${"0".repeat(90)}001.ts`;
  const longDirFile = "a/b/c/d/e/very-long-directory-name-one/very-long-directory-name-two/file.ts";
  const longRenameOld =
    "a/b/c/d/e/very-long-directory-name-one/very-long-directory-name-two/old.ts";
  const longRenameNew =
    "a/b/c/d/e/very-long-directory-name-one/very-long-directory-name-two/new.ts";
  const longQuotedTail = `${"k".repeat(70)}.ts`;
  const longQuotedPath = `src/café/${longQuotedTail}`;
  const ambigTail = `${"z".repeat(80)}.ts`;
  const ambig1 = `src/ambig1/${ambigTail}`;
  const ambig2 = `src/ambig2/${ambigTail}`;
  const literalEllipsisShared =
    ".../d/e/very-long-directory-name-one/very-long-directory-name-two/shared.ts";
  const longTruncatedShared =
    "a/b/c/d/e/very-long-directory-name-one/very-long-directory-name-two/shared.ts";

  const wc = parseReadWorkspaceChangesOutput(
    [
      "## main",
      " M ...notes",
      " M mynotes",
      " M verylongprefix_notes",
      "RM ...old -> ...new",
      " M mynew",
      "RM ...dir/old.ts -> ...dir/new.ts",
      ` M ${literalEllipsisShared}`,
      ` M ${longTruncatedShared}`,
      ` M ${longBase}`,
      ` M ${longDirFile}`,
      `RM ${longRenameOld} -> ${longRenameNew}`,
      ` M "src/caf\\303\\251/${longQuotedTail}"`,
      ` M ${ambig1}`,
      ` M ${ambig2}`,
      `?? src/untracked/${longBase}`,
      `!! src/ignored/${longBase}`,
      " ...notes | 1 +",
      " mynotes | 2 ++",
      " verylongprefix_notes | 1 +",
      " ...old => ...new | 1 +",
      " mynew | 1 +",
      " ...dir/{old.ts => new.ts} | 1 +",
      ` ${literalEllipsisShared} | 1 +`,
      ` ${literalEllipsisShared} | 3 +++`,
      ` ...${longBase.slice(28)} | 2 +-`,
      " .../e/very-long-directory-name-one/very-long-directory-name-two/file.ts | 1 +",
      " .../very-long-directory-name-two/{old.ts => new.ts} | 3 ++-",
      ` ...${longQuotedTail.slice(5)}" | 1 +`,
      ` ...${ambigTail.slice(12)} | 4 ++++`,
      ` ...${ambigTail.slice(12)} | 2 --`,
    ].join("\n"),
  );

  expect(wc.files).toEqual([
    { path: "...notes", insertions: 1, deletions: 0 },
    { path: "mynotes", insertions: 2, deletions: 0 },
    { path: "verylongprefix_notes", insertions: 1, deletions: 0 },
    { path: "...new", insertions: 1, deletions: 0 },
    { path: "mynew", insertions: 1, deletions: 0 },
    { path: "...dir/new.ts", insertions: 1, deletions: 0 },
    { path: literalEllipsisShared, insertions: 1, deletions: 0 },
    { path: longTruncatedShared, insertions: 3, deletions: 0 },
    { path: longBase, insertions: 1, deletions: 1 },
    { path: longDirFile, insertions: 1, deletions: 0 },
    { path: longRenameNew, insertions: 2, deletions: 1 },
    { path: longQuotedPath, insertions: 1, deletions: 0 },
    { path: ambig1, insertions: 0, deletions: 0 },
    { path: ambig2, insertions: 0, deletions: 0 },
    { path: `src/untracked/${longBase}`, insertions: 0, deletions: 0 },
    { path: `src/ignored/${longBase}`, insertions: 0, deletions: 0 },
  ]);
  expect(wc.insertions).toBe(16);
  expect(wc.deletions).toBe(2);
});

it("reconciles abbreviated diffstat paths for quoted renames and mid-escape truncations", () => {
  const longSource =
    "a_very_long_source_filename_beyond_the_usual_display_limit_for_git_diffstat.txt";
  const longQuoteSource =
    "another_very_long_source_filename_beyond_the_usual_display_limit_for_git_diffstat.txt";
  const longSharedDirSource =
    "dir/sub/a_very_long_source_filename_beyond_the_usual_display_limit_for_git_diffstat.txt";
  const longNoQuoteSource =
    "core_noquote_very_long_source_filename_beyond_the_usual_display_limit_for_git_diffstat.txt";
  const midOctalTail = `${"x".repeat(60)}.txt`;
  const midOctalPath = `${"é".repeat(15)}_${midOctalTail}`;
  const midOctalEscaped = `${"\\303\\251".repeat(15)}_${midOctalTail}`;

  const wc = parseReadWorkspaceChangesOutput(
    [
      "## main",
      `R  ${longSource} -> "caf\\303\\251.txt"`,
      `R  ${longQuoteSource} -> "quote\\"name.txt"`,
      'R  "caf\\303\\251_very_long_source_filename_beyond_the_usual_display_limit_for_git_diffstat.txt" -> plain-dest.txt',
      `R  ${longSharedDirSource} -> "dir/sub/caf\\303\\251-nested.txt"`,
      `R  ${longNoQuoteSource} -> résumé.txt`,
      ` M "${midOctalEscaped}"`,
      ' ...ond_the_usual_display_limit_for_git_diffstat.txt => "caf\\303\\251.txt" | 1 +',
      ' ...ond_the_usual_display_limit_for_git_diffstat.txt => "quote\\"name.txt" | 2 +-',
      ' ...name_beyond_the_usual_display_limit_for_git_diffstat.txt" => plain-dest.txt | 3 +++',
      ' .../sub/caf\\303\\251-nested.txt" | 4 ++++',
      " ...ond_the_usual_display_limit_for_git_diffstat.txt => résumé.txt | 1 +",
      ` ...251_${midOctalTail}" | 2 ++`,
      " 6 files changed, 12 insertions(+), 1 deletion(-)",
    ].join("\n"),
  );

  expect(wc.files).toEqual([
    { path: "café.txt", insertions: 1, deletions: 0 },
    { path: 'quote"name.txt', insertions: 1, deletions: 1 },
    { path: "plain-dest.txt", insertions: 3, deletions: 0 },
    { path: "dir/sub/café-nested.txt", insertions: 4, deletions: 0 },
    { path: "résumé.txt", insertions: 1, deletions: 0 },
    { path: midOctalPath, insertions: 2, deletions: 0 },
  ]);
  expect(wc.insertions).toBe(12);
  expect(wc.deletions).toBe(1);
});

it("preserves literal quote and null filenames in structured review changes", () => {
  const quotedPath = '"literal.ts"';
  const quotedPrevious = '"previous.ts"';
  const parsed = parseReviewChangesOutput(
    JSON.stringify({
      continuation: null,
      diff: {
        files: [
          { path: quotedPath, old_path: quotedPrevious, status: "renamed" },
          { path: "renamed.txt", old_path: "null", status: "renamed" },
          { path: "added.txt", old_path: null, status: "added" },
        ],
      },
      files: [
        { path: quotedPath, previous_path: quotedPrevious, status: "renamed" },
        { path: "renamed.txt", previous_path: "null", status: "renamed" },
        { path: "added.txt", previous_path: null, status: "added" },
      ],
    }),
  );

  const expected = [
    { path: quotedPath, oldPath: quotedPrevious },
    { path: "renamed.txt", oldPath: "null" },
    { path: "added.txt", oldPath: null },
  ];
  expect(parsed.files.map(({ path, oldPath }) => ({ path, oldPath }))).toEqual(expected);
  expect(parsed.diffFiles.map(({ path, oldPath }) => ({ path, oldPath }))).toEqual(expected);
});

effectIt.effect(
  "parses Git-quoted review_changes paths and synthesizes Git-standard patch headers for spaces, quotes, non-ASCII, and renames",
  () =>
    Effect.gen(function* () {
      const jsonReview = parseReviewChangesOutput(
        JSON.stringify({
          continuation: null,
          diff: {
            has_more: false,
            truncated: false,
            files: [
              {
                path: "café/résumé.ts",
                old_path: "café/résumé.ts",
                status: "modified",
                hunks: [{ diff: "@@ -1,1 +1,1 @@\n-a\n+b", header: "@@ -1,1 +1,1 @@" }],
              },
              {
                path: 'new "q".ts',
                previous_path: 'old "q".ts',
                status: "renamed",
                hunks: [{ diff: "@@ -1,1 +1,1 @@\n-old\n+new", header: "@@ -1,1 +1,1 @@" }],
              },
              {
                path: " report.ts",
                status: "modified",
                hunks: [{ diff: "@@ -1,1 +1,1 @@\n-a\n+b", header: "@@ -1,1 +1,1 @@" }],
              },
            ],
          },
          files: [
            {
              path: "café/résumé.ts",
              status: "modified",
              kind: "tracked",
              additions: 1,
              deletions: 1,
            },
            {
              path: 'new "q".ts',
              previous_path: 'old "q".ts',
              status: "renamed",
              kind: "tracked",
              additions: 1,
              deletions: 1,
            },
            {
              path: " report.ts",
              status: "modified",
              kind: "tracked",
              additions: 1,
              deletions: 0,
            },
          ],
          summary: { branch: "main", non_git_project: false },
        }),
      );
      expect(jsonReview.files.map((f) => ({ path: f.path, oldPath: f.oldPath }))).toEqual([
        { path: "café/résumé.ts", oldPath: null },
        { path: 'new "q".ts', oldPath: 'old "q".ts' },
        { path: " report.ts", oldPath: null },
      ]);
      expect(jsonReview.diffFiles.map((f) => ({ path: f.path, oldPath: f.oldPath }))).toEqual([
        { path: "café/résumé.ts", oldPath: "café/résumé.ts" },
        { path: 'new "q".ts', oldPath: 'old "q".ts' },
        { path: " report.ts", oldPath: null },
      ]);

      const fixture = yield* makeRemoteFixture();
      const transport = makeMcpFetch(() => ({
        text: [
          "continuation: null",
          "diff:",
          "  files:",
          "    [0]",
          "      hunks:",
          "        [0]",
          "        diff: @@ -1,1 +1,1 @@",
          "-before",
          "+after",
          "        header: @@ -1,1 +1,1 @@",
          "        truncated: false",
          '      old_path: "caf\\303\\251/r\\303\\251sum\\303\\251.ts"',
          '      path: "caf\\303\\251/r\\303\\251sum\\303\\251.ts"',
          "      status: modified",
          "    [1]",
          "      hunks:",
          "        [0]",
          "        diff: @@ -1,1 +1,1 @@",
          "-old",
          "+new",
          "        header: @@ -1,1 +1,1 @@",
          "        truncated: false",
          '      previous_path: "old \\"q\\".ts"',
          '      path: "new \\"q\\".ts"',
          "      status: renamed",
          "    [2]",
          "      hunks:",
          '      old_path: "dir one/old file.ts"',
          '      path: "dir two/new file.ts"',
          "      status: renamed",
          "    [3]",
          "      hunks:",
          "        [0]",
          "        diff: @@ -1,1 +1,1 @@",
          "-before",
          "+after",
          "        header: @@ -1,1 +1,1 @@",
          "        truncated: false",
          "      path:  report.ts",
          "      status: modified",
          "  has_more: false",
          "  truncated: false",
          "files:",
          "  [0]",
          "    additions: 1",
          "    deletions: 1",
          "    kind: tracked",
          '    path: "caf\\303\\251/r\\303\\251sum\\303\\251.ts"',
          "    status: modified",
          "  [1]",
          "    additions: 1",
          "    deletions: 1",
          "    kind: tracked",
          '    previous_path: "old \\"q\\".ts"',
          '    path: "new \\"q\\".ts"',
          "    status: renamed",
          "  [2]",
          "    additions: 0",
          "    deletions: 0",
          "    kind: tracked",
          '    old_path: "dir one/old file.ts"',
          '    path: "dir two/new file.ts"',
          "    status: renamed",
          "  [3]",
          "    additions: 1",
          "    deletions: 0",
          "    kind: tracked",
          "    path:  report.ts",
          "    status: modified",
          "summary:",
          "  branch: main",
          "  non_git_project: false",
        ].join("\n"),
      }));

      yield* Effect.gen(function* () {
        const preview = yield* readRemoteDiffPreviewIfRemote(
          { cwd: fixture.placeholder, sourceKind: "working-tree" },
          { transport },
        );
        const wt = preview?.sources[0];
        expect(wt?.files).toEqual([
          {
            path: "café/résumé.ts",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 1,
          },
          {
            path: 'new "q".ts',
            previousPath: 'old "q".ts',
            changeType: "rename-changed",
            additions: 1,
            deletions: 1,
          },
          {
            path: "dir two/new file.ts",
            previousPath: "dir one/old file.ts",
            changeType: "rename-pure",
            additions: 0,
            deletions: 0,
          },
        ]);
        expect(wt?.diff).toContain(
          "diff --git a/café/résumé.ts b/café/résumé.ts\n--- a/café/résumé.ts\n+++ b/café/résumé.ts",
        );
        expect(wt?.diff).toContain(
          [
            'diff --git "a/old \\"q\\".ts" "b/new \\"q\\".ts"',
            "similarity index 0%",
            'rename from "old \\"q\\".ts"',
            'rename to "new \\"q\\".ts"',
            '--- "a/old \\"q\\".ts"',
            '+++ "b/new \\"q\\".ts"',
          ].join("\n"),
        );
        expect(wt?.diff).toContain(
          [
            "diff --git a/dir one/old file.ts b/dir two/new file.ts",
            "similarity index 100%",
            "rename from dir one/old file.ts",
            "rename to dir two/new file.ts",
            "--- a/dir one/old file.ts",
            "+++ b/dir two/new file.ts",
          ].join("\n"),
        );
        expect(wt?.diff).not.toContain("report.ts");
        const localStatus = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport,
        });
        expect(localStatus?.workingTree.files.map((f) => f.path)).toEqual([
          "café/résumé.ts",
          'new "q".ts',
          "dir two/new file.ts",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "reports non-Git remote workspaces when review_changes fails and read_workspace_changes returns non_git_project: true",
  () =>
    Effect.gen(function* () {
      const fixture = yield* makeRemoteFixture();
      for (const fallbackPayload of [
        JSON.stringify({ non_git_project: true }),
        JSON.stringify({ summary: { non_git_project: true } }),
        "summary:\n  non_git_project: true\n",
      ]) {
        const transport = makeMcpFetch((tool) =>
          tool === "review_changes"
            ? { text: "error: review_changes unavailable", isError: true }
            : { text: fallbackPayload },
        );
        yield* Effect.gen(function* () {
          const status = yield* readRemoteLocalStatusIfRemote(fixture.placeholder, { transport });
          expect(status).toEqual({
            isRepo: false,
            hasPrimaryRemote: false,
            isDefaultRef: false,
            refName: null,
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
          });
          const commits = yield* readRemoteBranchCommitsIfRemote(
            { cwd: fixture.placeholder },
            { transport },
          );
          expect(commits).toEqual({ commits: [], truncated: false });
        }).pipe(Effect.provide(fixture.layer));
      }

      const errorFallbackTransport = makeMcpFetch((tool) =>
        tool === "review_changes"
          ? { text: "error: review_changes unavailable", isError: true }
          : { text: "non_git_project: true\nerror: runner failed\n" },
      );
      const err = yield* Effect.flip(
        readRemoteLocalStatusIfRemote(fixture.placeholder, {
          transport: errorFallbackTransport,
        }).pipe(Effect.provide(fixture.layer)),
      );
      expect(err._tag).toBe("GitCommandError");
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "fails closed for selected-commit diffs on remote runners (merge, root, single-parent, uppercase SHA, and per-file commit requests) without calling read_git_log or review_changes",
  () =>
    Effect.gen(function* () {
      const mergeSha = "c62b5df321bfbefc15e8d5f06e4d0b1804782651";
      const secondParentSha = "cda81fd6d9800000000000000000000000000000";
      const rootSha = "1111111111111111111111111111111111111111";
      const regularSha = "2222222222222222222222222222222222222222";
      const seenTools: string[] = [];
      const transport = makeMcpFetch((tool, args) => {
        seenTools.push(tool);
        if (tool === "read_git_log") {
          const head = typeof args.head_commit === "string" ? args.head_commit : "";
          if (head === mergeSha) {
            // Reproduces webcodex v0.5.1 log order where log[1] is the second parent rather than first parent.
            return {
              text: [
                "commits:",
                "  [0]",
                "    author_date: 2026-12-05T08:42:12Z",
                `    hash: ${mergeSha}`,
                "    subject: Merge branch 'feature'",
                "  [1]",
                "    author_date: 2026-12-05T08:41:00Z",
                `    hash: ${secondParentSha}`,
                "    subject: Feature commit",
                "count: 2",
                "truncated: false",
              ].join("\n"),
            };
          }
          if (head === rootSha) {
            return {
              text: [
                "commits:",
                "  [0]",
                "    author_date: 2026-12-01T00:00:00Z",
                `    hash: ${rootSha}`,
                "    subject: Initial commit",
                "count: 1",
                "truncated: false",
              ].join("\n"),
            };
          }
          return {
            text: [
              "commits:",
              "  [0]",
              "    author_date: 2026-12-05T08:00:00Z",
              `    hash: ${head}`,
              "    subject: Regular commit",
              "  [1]",
              "    author_date: 2026-12-04T08:00:00Z",
              `    hash: ${rootSha}`,
              "    subject: Initial commit",
              "count: 2",
              "truncated: false",
            ].join("\n"),
          };
        }
        return {
          text: [
            "continuation: null",
            "diff:",
            "  has_more: false",
            "  truncated: false",
            "files:",
          ].join("\n"),
        };
      });

      const fixture = yield* makeRemoteFixture();
      yield* Effect.gen(function* () {
        for (const request of [
          { cwd: fixture.placeholder, commitSha: mergeSha },
          { cwd: fixture.placeholder, commitSha: rootSha },
          { cwd: fixture.placeholder, commitSha: regularSha },
          { cwd: fixture.placeholder, commitSha: mergeSha.toUpperCase() },
          {
            cwd: fixture.placeholder,
            commitSha: mergeSha,
            file: { path: "README.md", previousPath: null, sourceKind: "commit" as const },
          },
        ]) {
          const err = yield* Effect.flip(readRemoteDiffPreviewIfRemote(request, { transport }));
          expect(err._tag).toBe("VcsUnsupportedOperationError");
          expect(err.detail).toBe("Selected commit diffs are not supported by this remote runner.");
          expect(err.message).toContain("not supported by this remote runner");
          expect(err.message).not.toContain(fixture.placeholder);
        }

        for (const invalidRequest of [
          { cwd: fixture.placeholder, commitSha: "HEAD~1" },
          {
            cwd: fixture.placeholder,
            file: { path: "README.md", previousPath: null, sourceKind: "commit" as const },
          },
          {
            cwd: fixture.placeholder,
            commitSha: mergeSha,
            file: { path: "README.md", previousPath: null, sourceKind: "working-tree" as const },
          },
        ]) {
          const err = yield* Effect.flip(
            readRemoteDiffPreviewIfRemote(invalidRequest, { transport }),
          );
          expect(err._tag).toBe("GitCommandError");
          expect(err.detail).toBe("Selected commit request is invalid.");
        }

        expect(seenTools).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
