import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { makeRestoreMissingWorktree } from "./restoreMissingWorktree.ts";

function makeLayer(input: {
  readonly workspaceRoot: string;
  readonly currentBranch: string | null;
  readonly commitRefs: ReadonlySet<string>;
  readonly remoteName?: string | null;
  readonly remoteHeadSha?: string;
  readonly createWorktreeCalls: Array<
    Parameters<GitWorkflowService.GitWorkflowService["Service"]["createWorktree"]>[0]
  >;
}) {
  const projectId = ProjectId.make("project:restore-worktree-test");
  return Layer.mergeAll(
    ServerConfig.layerTest(input.workspaceRoot, { prefix: "zxcz-restore-worktree-" }),
    ServerSettings.layerTest(),
    Layer.mock(TaskFolders.TaskFolders)({
      find: () => Effect.succeed(null),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id: projectId,
                title: "Test project",
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
                deletedAt: null,
              } as never)
            : Option.none(),
        ),
    }),
    Layer.mock(GitWorkflowService.GitWorkflowService)({
      pruneWorktrees: () => Effect.void,
      listLocalBranchNames: () => Effect.succeed([]),
      resolvePrimaryRemoteName: () => Effect.succeed(input.remoteName ?? "origin"),
      invalidateLocalStatus: () => Effect.void,
      localStatus: () =>
        Effect.succeed({
          refName: input.currentBranch,
        } as never),
      hasCommit: ({ refName }) => Effect.succeed(input.commitRefs.has(refName)),
      resolveRemoteTrackingCommit: () =>
        Effect.succeed({
          commitSha: input.remoteHeadSha ?? "1111111111111111111111111111111111111111",
        } as never),
      createWorktree: (args) =>
        Effect.sync(() => {
          input.createWorktreeCalls.push(args);
          return {
            worktree: {
              path: args.path ?? "",
              refName: args.newRefName ?? args.refName,
            },
          };
        }),
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
}

it.effect("skips an unborn orphan branch and falls back to the remote default HEAD", () => {
  const createWorktreeCalls: Array<
    Parameters<GitWorkflowService.GitWorkflowService["Service"]["createWorktree"]>[0]
  > = [];
  const remoteHeadSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const layer = makeLayer({
    workspaceRoot: "/tmp/restore-worktree-repo",
    currentBranch: "gh-pages",
    commitRefs: new Set(["refs/remotes/origin/HEAD"]),
    remoteName: "origin",
    remoteHeadSha,
    createWorktreeCalls,
  });

  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const restore = yield* makeRestoreMissingWorktree;
    const worktreePath = path.join(config.worktreesDir, "repo", "feature-restore");

    yield* restore({
      id: ThreadId.make("thread:restore-unborn"),
      projectId: ProjectId.make("project:restore-worktree-test"),
      worktreePath,
      branch: "feature/restore",
    });

    assert.equal(createWorktreeCalls.length, 1);
    assert.deepEqual(createWorktreeCalls[0], {
      cwd: "/tmp/restore-worktree-repo",
      refName: remoteHeadSha,
      newRefName: "feature/restore",
      baseRefName: "refs/remotes/origin/HEAD",
      path: worktreePath,
    });
  }).pipe(Effect.provide(layer));
});

it.effect("uses the checked-out local branch when it has commits", () => {
  const createWorktreeCalls: Array<
    Parameters<GitWorkflowService.GitWorkflowService["Service"]["createWorktree"]>[0]
  > = [];
  const layer = makeLayer({
    workspaceRoot: "/tmp/restore-worktree-repo",
    currentBranch: "main",
    commitRefs: new Set(["refs/heads/main", "refs/remotes/origin/HEAD"]),
    remoteName: "origin",
    createWorktreeCalls,
  });

  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const restore = yield* makeRestoreMissingWorktree;
    const worktreePath = path.join(config.worktreesDir, "repo", "feature-from-main");

    yield* restore({
      id: ThreadId.make("thread:restore-main"),
      projectId: ProjectId.make("project:restore-worktree-test"),
      worktreePath,
      branch: "feature/from-main",
    });

    assert.equal(createWorktreeCalls.length, 1);
    assert.deepEqual(createWorktreeCalls[0], {
      cwd: "/tmp/restore-worktree-repo",
      refName: "refs/heads/main",
      newRefName: "feature/from-main",
      baseRefName: "refs/heads/main",
      path: worktreePath,
    });
  }).pipe(Effect.provide(layer));
});
