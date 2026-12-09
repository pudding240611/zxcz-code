import { ProjectId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";

import {
  parseRemoteReviewChanges,
  toRemoteReviewDiffPreviewResult,
  toRemoteVcsLocalStatus,
} from "./remoteWebCodexReview.ts";
import * as RemoteWorkspace from "./RemoteWorkspace.ts";
import { redactWebCodexText } from "./WebCodexRedaction.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as ServerConfig from "../config.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";

const SAMPLE_REVIEW_OUTPUT = {
  snapshot: {
    source: {
      head_commit: "67ee7f6b15f186f21065f598661ea119e31a157f",
    },
  },
  summary: {
    branch: "feat/hardening-and-export-polish",
    head: {
      commit: "67ee7f6b15f186f21065f598661ea119e31a157f",
    },
  },
  files: [
    {
      path: "packages/shared/src/exporters/csv.ts",
      status: "modified",
      additions: 12,
      deletions: 3,
    },
    {
      path: "apps/web/src/App.tsx",
      status: "modified",
      additions: 5,
      deletions: 1,
    },
    {
      path: "packages/shared/src/export-formats.ts",
      status: "deleted",
      additions: 0,
      deletions: 40,
    },
    {
      path: "packages/shared/src/__tests__/exporters.test.ts",
      status: "untracked",
    },
  ],
  diff: {
    files: [
      {
        path: "packages/shared/src/exporters/csv.ts",
        old_path: "packages/shared/src/exporters/csv.ts",
        status: "modified",
        hunks: [
          {
            truncated: false,
            diff: "@@ -1,2 +1,3 @@\n export const a = 1;\n+export const b = 2;\n",
          },
        ],
      },
      {
        path: "apps/web/src/App.tsx",
        old_path: "apps/web/src/App.tsx",
        status: "modified",
        hunks: [
          {
            truncated: false,
            diff: "@@ -10,1 +10,2 @@\n-old\n+new\n",
          },
        ],
      },
    ],
  },
};

describe("remoteWebCodexReview", () => {
  it("translates WebCodex review_changes into unified diff preview and VCS local status", () => {
    const generatedAt = DateTime.makeUnsafe("2026-12-05T08:00:00.000Z");
    const preview = toRemoteReviewDiffPreviewResult({
      cwd: "/tmp/placeholder-remote",
      generatedAt,
      output: SAMPLE_REVIEW_OUTPUT,
    });

    expect(preview).not.toBeNull();
    expect(preview!.sources).toHaveLength(1);
    const source = preview!.sources[0]!;
    expect(source.kind).toBe("working-tree");
    expect(source.headRef).toBe("feat/hardening-and-export-polish");
    expect(source.files).toHaveLength(4);
    expect(source.files?.find((f) => f.path.endsWith("exporters.test.ts"))?.changeType).toBe("new");
    expect(source.files?.find((f) => f.path.endsWith("export-formats.ts"))?.changeType).toBe(
      "deleted",
    );
    expect(source.diff).toContain(
      "diff --git a/packages/shared/src/exporters/csv.ts b/packages/shared/src/exporters/csv.ts",
    );
    expect(source.diff).toContain("+export const b = 2;");
    expect(source.truncated).toBe(false);

    const status = toRemoteVcsLocalStatus({ output: SAMPLE_REVIEW_OUTPUT });
    expect(status).not.toBeNull();
    expect(status!.isRepo).toBe(true);
    expect(status!.refName).toBe("feat/hardening-and-export-polish");
    expect(status!.hasWorkingTreeChanges).toBe(true);
    expect(status!.workingTree.insertions).toBe(17);
    expect(status!.workingTree.deletions).toBe(44);
    expect(status!.workingTree.files).toHaveLength(4);
  });

  it("filters files and diff hunks strictly to trustedSubpaths and hides repo branch", () => {
    const parsed = parseRemoteReviewChanges(SAMPLE_REVIEW_OUTPUT, ["packages/shared"]);
    expect(parsed).not.toBeNull();
    expect(parsed!.files.map((f) => f.path)).toEqual([
      "packages/shared/src/exporters/csv.ts",
      "packages/shared/src/export-formats.ts",
      "packages/shared/src/__tests__/exporters.test.ts",
    ]);
    expect(parsed!.unifiedDiff).toContain("packages/shared/src/exporters/csv.ts");
    expect(parsed!.unifiedDiff).not.toContain("apps/web/src/App.tsx");

    const status = toRemoteVcsLocalStatus({
      output: SAMPLE_REVIEW_OUTPUT,
      trustedSubpaths: ["packages/shared"],
    });
    expect(status).not.toBeNull();
    expect(status!.isRepo).toBe(true);
    expect(status!.refName).toBeNull();
    expect(status!.workingTree.files.map((f) => f.path)).not.toContain("apps/web/src/App.tsx");
    expect(parsed!.branch).toBeNull();
    expect(parsed!.headCommit).toBeNull();
  });

  it("drops renamed files whose old_path is outside trustedSubpaths and rejects malformed renames", () => {
    const parsed = parseRemoteReviewChanges(
      {
        summary: { branch: "main" },
        files: [
          {
            path: "packages/shared/src/leaked.ts",
            old_path: "secrets/private.env",
            status: "renamed",
            additions: 1,
            deletions: 10,
          },
        ],
        diff: {
          files: [
            {
              path: "packages/shared/src/leaked.ts",
              old_path: "secrets/private.env",
              status: "renamed",
              hunks: [{ diff: "@@ -1 +1 @@\n-SECRET=1\n+SECRET=2\n" }],
            },
          ],
        },
      },
      ["packages/shared"],
    );

    expect(parsed).not.toBeNull();
    expect(parsed!.files).toEqual([]);
    expect(parsed!.unifiedDiff).toBe("");
    expect(parsed!.branch).toBeNull();

    // Malformed rename (missing or invalid traversal old_path) fails closed instead of looking clean.
    expect(
      parseRemoteReviewChanges(
        {
          files: [
            {
              path: "packages/shared/src/invalid.ts",
              old_path: "../outside.ts",
              status: "renamed",
            },
          ],
        },
        ["packages/shared"],
      ),
    ).toBeNull();
    expect(
      parseRemoteReviewChanges(
        {
          files: [{ path: "packages/shared/src/missing-old.ts", status: "renamed" }],
        },
        ["packages/shared"],
      ),
    ).toBeNull();
  });

  it("rejects hunks with embedded diff/file headers and returns null on malformed outputs", () => {
    const injected = parseRemoteReviewChanges(
      {
        summary: { branch: "main" },
        files: [
          { path: "packages/shared/src/a.ts", status: "modified", additions: 1, deletions: 0 },
        ],
        diff: {
          files: [
            {
              path: "packages/shared/src/a.ts",
              status: "modified",
              hunks: [
                {
                  diff: "@@ -1,1 +1,2 @@\n ok\n+good\ndiff --git a/secrets/.env b/secrets/.env\n--- a/secrets/.env\n+++ b/secrets/.env\n@@ -1 +1 @@\n+LEAK=1\n",
                },
                {
                  diff: "@@ -5,1 +5,2 @@\n valid\n+kept\n",
                },
              ],
            },
          ],
        },
      },
      ["packages/shared"],
    );
    expect(injected).not.toBeNull();
    expect(injected!.unifiedDiff).not.toContain("secrets/.env");
    expect(injected!.unifiedDiff).toContain("+kept");

    expect(parseRemoteReviewChanges(null)).toBeNull();
    expect(parseRemoteReviewChanges({})).toBeNull();
    expect(toRemoteVcsLocalStatus({ output: "not-json-object" })).toBeNull();
  });

  it("strips ANSI escapes before secret redaction so split tokens cannot be reconstructed", () => {
    const secret = "wc_pat_super_secret_token_9876543210";
    const ansiSplit = "wc_pat_super_\u001b[31msecret_token\u001b[0m_9876543210";
    const redacted = redactWebCodexText(`Bearer ${ansiSplit}`, {
      token: secret,
      origin: "https://hub.example.test",
      mode: "strict",
    });
    expect(redacted).not.toContain(secret);
    expect(redacted).not.toContain("super_secret_token");
  });

  it("keeps a truncated empty review page distinct from a clean working tree", () => {
    const preview = (output: unknown) =>
      toRemoteReviewDiffPreviewResult({
        cwd: "/tmp/placeholder-remote",
        generatedAt: DateTime.makeUnsafe(0),
        output,
      });

    expect(preview({ files: [] })?.sources).toEqual([]);
    for (const marker of [{ has_more: true }, { continuation: "wcrc1.page2" }, { next_call: {} }]) {
      const partial = preview({ files: [], ...marker });
      expect(partial?.sources).toMatchObject([{ kind: "working-tree", diff: "", truncated: true }]);
      expect(partial?.sources[0]?.files).toBeUndefined();
      expect(partial?.incomplete).not.toBe(true);
    }
  });
});

describe("RemoteWorkspace UI parity bridges (WorkspaceFileSystem & WorkspaceEntries)", () => {
  const REMOTE_CWD = "/tmp/remote-placeholder-project";
  const PROJECT_ID = ProjectId.make("project-remote-1");

  const makeMockRemoteLayer = (calls: Array<{ tool: string; args: unknown }>) =>
    Layer.mock(RemoteWorkspace.RemoteWorkspace)({
      resolveActiveProjectForCwd: (cwd) =>
        Effect.succeed(
          cwd === REMOTE_CWD
            ? {
                projectId: PROJECT_ID,
                target: "agent:seattle:demo",
                originFingerprint: "fp-1",
                bindingRevision: "rev-1",
                mode: "full" as const,
                trustedSubpaths: ["packages/shared"],
              }
            : undefined,
        ),
      callReadOnlyForProject: (_projectId, tool, args) => {
        calls.push({ tool, args });
        if (tool === "read_files") {
          const itemPath = (args.items as Array<{ path: string }>)?.[0]?.path;
          if (itemPath === "packages/shared/src/csv.ts") {
            return Effect.succeed({
              success: true,
              output: {
                items: [
                  {
                    path: itemPath,
                    success: true,
                    output: { text: "export const csv = true;\n", truncated: false },
                  },
                ],
              },
            });
          }
          if (itemPath === "apps/web/secret.ts") {
            return Effect.fail(
              new RemoteWorkspace.RemoteWorkspaceError({ reason: "invalid_path" }),
            );
          }
          return Effect.succeed({
            success: true,
            output: {
              items: [{ path: itemPath ?? "", success: false, error: "ENOENT: file not found" }],
            },
          });
        }
        if (tool === "list_project_files") {
          return Effect.succeed({
            success: true,
            output: {
              files: [
                "packages/shared/src/csv.ts",
                "packages/shared/src/ics.ts",
                "packages/shared/logo.png",
                "apps/web/outside.ts",
              ],
            },
          });
        }
        return Effect.succeed({ success: true, output: {} });
      },
    });

  it.effect(
    "reads /workspace/... and relative paths remotely while rejecting outside/host paths and writes",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ tool: string; args: unknown }> = [];
        const mockRemote = makeMockRemoteLayer(calls);
        const baseLayer = ServerConfig.layerTest(REMOTE_CWD, "/tmp/t3-remote-fs-test").pipe(
          Layer.provideMerge(NodeServices.layer),
        );
        const knownLayer = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
          assertContains: () => Effect.void,
        });
        const pathsLayer = WorkspacePaths.layer.pipe(Layer.provide(baseLayer));
        const entriesLayer = WorkspaceEntries.layer.pipe(
          Layer.provide(Layer.mergeAll(baseLayer, mockRemote, pathsLayer)),
        );
        const fsLayer = WorkspaceFileSystem.layer.pipe(
          Layer.provide(
            Layer.mergeAll(baseLayer, mockRemote, knownLayer, pathsLayer, entriesLayer),
          ),
        );

        const program = Effect.gen(function* () {
          const fsSvc = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fromVirtual = yield* fsSvc.readFile({
            cwd: REMOTE_CWD,
            relativePath: "/workspace/packages/shared/src/csv.ts",
          });
          expect(fromVirtual.relativePath).toBe("packages/shared/src/csv.ts");
          expect(fromVirtual.contents).toBe("export const csv = true;\n");

          const missing = yield* fsSvc.readFile({
            cwd: REMOTE_CWD,
            relativePath: "packages/shared/missing.ts",
            allowMissing: true,
          });
          expect(missing.exists).toBe(false);

          const hostEscape = yield* fsSvc
            .readFile({ cwd: REMOTE_CWD, relativePath: "/etc/passwd" })
            .pipe(Effect.result);
          expect(hostEscape._tag).toBe("Failure");

          const outsideSubpath = yield* fsSvc
            .readFile({ cwd: REMOTE_CWD, relativePath: "apps/web/secret.ts" })
            .pipe(Effect.result);
          expect(outsideSubpath._tag).toBe("Failure");

          const writeBlocked = yield* fsSvc
            .writeFile({
              cwd: REMOTE_CWD,
              relativePath: "packages/shared/src/csv.ts",
              contents: "nope",
            })
            .pipe(Effect.result);
          expect(writeBlocked._tag).toBe("Failure");
        });

        yield* program.pipe(Effect.provide(fsLayer));
      }),
  );

  it.effect(
    "serves @ file mentions and directory tree listing from remote WebCodex with trustedSubpaths filtering and cache refresh",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ tool: string; args: unknown }> = [];
        const mockRemote = makeMockRemoteLayer(calls);
        const baseLayer = ServerConfig.layerTest(REMOTE_CWD, "/tmp/t3-remote-entries-test").pipe(
          Layer.provideMerge(NodeServices.layer),
        );
        const pathsLayer = WorkspacePaths.layer.pipe(Layer.provide(baseLayer));
        const entriesLayer = WorkspaceEntries.layer.pipe(
          Layer.provide(Layer.mergeAll(baseLayer, mockRemote, pathsLayer)),
        );

        const program = Effect.gen(function* () {
          const entriesSvc = yield* WorkspaceEntries.WorkspaceEntries;
          const searchRes = yield* entriesSvc.search({
            cwd: REMOTE_CWD,
            query: "csv",
            limit: 20,
          });
          expect(searchRes.entries).toEqual([{ path: "packages/shared/src/csv.ts", kind: "file" }]);

          // Cache hit: second query does not re-fetch list_project_files.
          const imgRes = yield* entriesSvc.search({
            cwd: REMOTE_CWD,
            query: "",
            limit: 20,
            imageOnly: true,
          });
          expect(imgRes.entries).toEqual([{ path: "packages/shared/logo.png", kind: "file" }]);
          expect(calls.filter((c) => c.tool === "list_project_files")).toHaveLength(1);

          // Outside trustedSubpaths is strictly filtered out.
          const outsideRes = yield* entriesSvc.search({
            cwd: REMOTE_CWD,
            query: "outside",
            limit: 20,
          });
          expect(outsideRes.entries).toHaveLength(0);

          // Directory listing for File Explorer tree.
          const dirRes = yield* entriesSvc.list({
            cwd: REMOTE_CWD,
            directoryPath: "packages/shared",
          });
          expect(dirRes.entries).toEqual([
            { path: "packages/shared/src", kind: "directory" },
            { path: "packages/shared/logo.png", kind: "file" },
          ]);

          // Refresh invalidates remote cache.
          yield* entriesSvc.refresh(REMOTE_CWD);
          yield* entriesSvc.search({ cwd: REMOTE_CWD, query: "ics", limit: 10 });
          expect(calls.filter((c) => c.tool === "list_project_files")).toHaveLength(2);
        });

        yield* program.pipe(Effect.provide(entriesLayer));
      }),
  );
});
