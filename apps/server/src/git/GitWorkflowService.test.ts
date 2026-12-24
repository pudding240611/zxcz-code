import { ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";
import { vi } from "vite-plus/test";

import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-removed-wt-" });
      const removed = `${parent}/removed`;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.strictEqual(yield* workflow.headPath(removed), null);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({})),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: (input) => Effect.die(`spawned Git in ${input.cwd}`),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "uses one repository-state check across remote full status, repositoryRoot, and branch subscriptions",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const p = yield* Path.Path;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({
            prefix: "t3-remote-repo-state-",
            directory: NodeOS.tmpdir(),
          }),
        );
        const stateDir = p.join(baseDir, "userdata");
        const secretsDir = p.join(stateDir, "secrets");
        const projectId = ProjectId.make("proj-remote-state");
        const placeholder = p.join(baseDir, ".zxcz-remote", projectId);
        yield* fs.makeDirectory(secretsDir, { recursive: true });
        yield* fs.makeDirectory(placeholder, { recursive: true });
        yield* fs.chmod(placeholder, 0o555);
        const tokenPath = p.join(secretsDir, `workspace-${projectId}.token`);
        yield* fs.writeFileString(tokenPath, "tok-repo-state\n");
        yield* fs.chmod(tokenPath, 0o600);
        yield* fs.writeFileString(
          p.join(stateDir, remoteWorkspaceBindingFile),
          JSON.stringify({
            projects: {
              [projectId]: {
                workspaceKind: "remote",
                backend: "mcp",
                mcpEndpoint: "http://127.0.0.1:18480/mcp",
                remoteProject: "agent:seattle:demo",
                runnerId: "seattle",
                access: "read-only",
              },
            },
          }),
        );

        let nonGitProject = true;
        let reviewCalls = 0;
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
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
                    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
                  },
                },
              },
              { headers: { "mcp-session-id": "repo-state-session" } },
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
                    name: "review_changes",
                    inputSchema: { type: "object", properties: { project: { type: "string" } } },
                  },
                ],
              },
            });
          }
          reviewCalls += 1;
          const output = {
            continuation: null,
            diff: { has_more: false, truncated: false, files: [] },
            files: [],
            summary: { branch: null, non_git_project: nonGitProject },
          };
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              structuredContent: { success: true, output, error: null },
              content: [{ type: "text", text: JSON.stringify(output) }],
              isError: false,
            },
          });
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => fetchSpy.mockRestore()));

        const remoteBaseLayer = Layer.mergeAll(
          ServerConfig.layerTest(baseDir, baseDir),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            list: () => Effect.succeed([]),
          }),
        ).pipe(Layer.provideMerge(NodeServices.layer));

        const workflowLayer = GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                detect: () => Effect.die("must not detect local git for remote workspace"),
                resolve: () => Effect.die("must not resolve local git for remote workspace"),
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              Layer.mock(GitManager.GitManager)({
                invalidateLocalStatus: () => Effect.void,
                invalidateRemoteStatus: () => Effect.void,
                invalidateStatus: () => Effect.void,
              }),
            ),
          ),
          Layer.provideMerge(remoteBaseLayer),
        );

        const broadcasterLayer = VcsStatusBroadcaster.layer.pipe(
          Layer.provide(
            Layer.mock(BackgroundPolicy.BackgroundPolicy)({
              shouldRunScopeWork: () => Effect.succeed(false),
              shouldRunOpportunisticWork: Effect.succeed(false),
            }),
          ),
          Layer.provideMerge(workflowLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const workflow = yield* GitWorkflowService.GitWorkflowService;
          const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

          // Non-Git remote workspace: full status, repositoryRoot, and branch subscription agree.
          const firstBranch = yield* broadcaster
            .streamBranchStatus({ cwd: placeholder })
            .pipe(Stream.runHead);
          assert.deepEqual(firstBranch, Option.some({ refName: null, isRepo: false }));
          assert.equal(reviewCalls, 1);

          assert.strictEqual(yield* workflow.repositoryRoot(placeholder), null);

          const nonGitFull = yield* broadcaster.getStatus({ cwd: placeholder });
          assert.equal(nonGitFull.isRepo, false);
          assert.strictEqual(nonGitFull.refName, null);

          // Detached-HEAD remote Git workspace: branch subscription and full status both say isRepo: true.
          nonGitProject = false;
          const callsBeforeDetachedRefresh = reviewCalls;
          const detachedBranch = yield* broadcaster.refreshBranchStatus({ cwd: placeholder });
          assert.deepEqual(detachedBranch, { refName: null, isRepo: true });
          assert.equal(reviewCalls - callsBeforeDetachedRefresh, 1);

          assert.strictEqual(yield* workflow.repositoryRoot(placeholder), placeholder);

          const detachedFull = yield* workflow.status({ cwd: placeholder });
          assert.equal(detachedFull.isRepo, true);
          assert.strictEqual(detachedFull.refName, null);
        }).pipe(Effect.provide(broadcasterLayer), Effect.scoped);
      }).pipe(Effect.scoped),
  );
});
