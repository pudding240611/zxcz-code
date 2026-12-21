import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  type ServerProvider,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeOS from "node:os";
import * as NodePath from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PROJECT_FAVICON_FALLBACK_MARKER } from "@t3tools/shared/projectFavicon";
import { expect } from "vite-plus/test";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { ServerConfig } from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as CheckpointCaptureService from "../orchestration-v2/CheckpointCaptureService.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeGitVcsDriverCore } from "../vcs/GitVcsDriverCore.ts";
import { removeLinkedWorktree } from "../vcs/worktreeRemoval.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProvisioningService from "../vcs/VcsProvisioningService.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import {
  inspectRemoteWorkspaceCwd,
  isRemoteThreadOrCwdTarget,
  type RemoteBinding,
} from "./RemoteBinding.ts";
import * as AssetAccess from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LayoutCommandApprovals from "./LayoutCommandApprovals.ts";
import * as TaskFolders from "./TaskFolders.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "./WorkspaceFolders.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const binding: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:renewal-radar",
  runnerId: "seattle",
  access: "write",
};

function setupRemoteEnv() {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const p = yield* Path.Path;
    const baseDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({
        prefix: "zxcz-remote-guards-",
        directory: NodeOS.tmpdir(),
      }),
    );
    const stateDir = p.join(baseDir, "userdata");
    const secretsDir = p.join(stateDir, "secrets");
    const projectId = ProjectId.make("proj-remote-guard");
    const retiredProjectId = ProjectId.make("08110ed7-1d55-49bc-abfe-72c5ae73b056");
    const placeholder = p.join(baseDir, ".zxcz-remote", projectId);
    const retiredRoot = p.join(baseDir, "seattle-dev");
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* fs.makeDirectory(secretsDir, { recursive: true });
    yield* fs.makeDirectory(placeholder, { recursive: true });
    yield* fs.chmod(placeholder, 0o555);
    yield* fs.makeDirectory(retiredRoot, { recursive: true });
    yield* fs.writeFileString(p.join(secretsDir, `workspace-${projectId}.token`), "tok\n");
    yield* fs.writeFileString(
      p.join(stateDir, remoteWorkspaceBindingFile),
      JSON.stringify({
        projects: {
          [projectId]: binding,
          [retiredProjectId]: "agent:cloudnium-seattle:seattle-dev",
        },
      }),
    );

    const projectRows = [
      {
        projectId,
        title: "remote",
        hasCustomTitle: false,
        workspaceRoot: placeholder,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        trackedFolders: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-12-15T00:00:00Z" as never,
        updatedAt: "2026-12-15T00:00:00Z" as never,
        deletedAt: null,
      },
      {
        projectId: retiredProjectId,
        title: "retired",
        hasCustomTitle: false,
        workspaceRoot: retiredRoot,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        trackedFolders: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-12-15T00:00:00Z" as never,
        updatedAt: "2026-12-15T00:00:00Z" as never,
        deletedAt: null,
      },
    ];
    const mockProjectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
      list: () => Effect.succeed(projectRows),
      get: (id) =>
        Effect.succeed(Option.fromNullishOr(projectRows.find((r) => r.projectId === id))),
    });
    const configLayer = ServerConfig.layerTest(baseDir, baseDir);
    return {
      baseDir,
      placeholder,
      retiredRoot,
      projectId,
      retiredProjectId,
      envLayer: Layer.mergeAll(configLayer, mockProjectStoreLayer).pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      ),
    };
  });
}

effectIt.effect(
  "forces missing local checkpoints and skips repositoryScopes for remote workspaces in CheckpointCaptureService",
  () =>
    Effect.gen(function* () {
      const env = yield* setupRemoteEnv();
      const now = DateTime.makeUnsafe("2026-12-15T20:00:00Z");
      const threadId = ThreadId.make("thread-remote-capture");
      const runId = RunId.make("run:remote:1");
      const scopeId = CheckpointScopeId.make("scope:remote:1");
      const rootNodeId = NodeId.make("node:remote:1");
      const attemptId = RunAttemptId.make("attempt:remote:1");
      const providerThreadId = ProviderThreadId.make("pt:remote:1");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const forceMissingCalls: boolean[] = [];
      let repoScopesCalled = false;
      const committedEvents: string[] = [];

      const captureLayer = CheckpointCaptureService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              repositoryScopes: () =>
                Effect.sync(() => {
                  repoScopesCalled = true;
                  return [];
                }),
              nestedScopePaths: () => Effect.die("should not call nestedScopePaths"),
              capturesSoFar: () => Effect.succeed(0),
              materializeBaselineCheckpoint: ({
                forceMissing,
                scope,
                ordinalWithinScope,
                nodeId,
                capturedAt,
              }) => {
                forceMissingCalls.push(forceMissing === true);
                return Effect.succeed({
                  id: `ckpt:${ordinalWithinScope}` as never,
                  threadId,
                  scopeId: scope.id,
                  runId: null,
                  nodeId,
                  parentCheckpointId: null,
                  ordinalWithinScope,
                  appRunOrdinal: ordinalWithinScope,
                  ref: "refs/t3/missing" as never,
                  status: "missing",
                  files: [],
                  capturedAt,
                } satisfies OrchestrationV2Checkpoint);
              },
              capture: ({
                forceMissing,
                scope,
                ordinalWithinScope,
                appRunOrdinal,
                nodeId,
                capturedAt,
              }) => {
                forceMissingCalls.push(forceMissing === true);
                return Effect.succeed({
                  id: `ckpt:${ordinalWithinScope}` as never,
                  threadId,
                  scopeId: scope.id,
                  runId,
                  nodeId,
                  parentCheckpointId: null,
                  ordinalWithinScope,
                  appRunOrdinal,
                  ref: "refs/t3/missing" as never,
                  status: "missing",
                  files: [],
                  capturedAt,
                } satisfies OrchestrationV2Checkpoint);
              },
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getCheckpointCaptureContext: () =>
                Effect.succeed({
                  thread: {
                    createdBy: "user",
                    creationSource: "web",
                    id: threadId,
                    projectId: env.projectId,
                    title: "Remote",
                    providerInstanceId,
                    modelSelection: {
                      instanceId: providerInstanceId,
                      model: "gpt-5.4",
                    } satisfies ModelSelection,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    activeProviderThreadId: providerThreadId,
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: threadId,
                    },
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    lastVisitedAt: null,
                    deletedAt: null,
                  },
                  run: {
                    id: runId,
                    threadId,
                    ordinal: 1,
                    providerInstanceId,
                    modelSelection: {
                      instanceId: providerInstanceId,
                      model: "gpt-5.4",
                    } satisfies ModelSelection,
                    providerThreadId,
                    userMessageId: MessageId.make("msg:remote:1"),
                    rootNodeId,
                    activeAttemptId: attemptId,
                    status: "completed",
                    requestedAt: now,
                    startedAt: now,
                    completedAt: now,
                    checkpointId: null,
                    contextHandoffId: null,
                  },
                  rootNode: {
                    id: rootNodeId,
                    threadId,
                    runId,
                    parentNodeId: null,
                    rootNodeId,
                    kind: "root_turn" as const,
                    status: "completed" as const,
                    countsForRun: true,
                    providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    runtimeRequestId: null,
                    checkpointScopeId: scopeId,
                    startedAt: now,
                    completedAt: now,
                  },
                  scope: {
                    id: scopeId,
                    threadId,
                    runId,
                    nodeId: rootNodeId,
                    parentScopeId: null,
                    providerThreadId,
                    kind: "root_run" as const,
                    ordinalWithinParent: 0,
                    advancesAppRunCount: true,
                    cwd: env.placeholder,
                    createdAt: now,
                  },
                  providerThread: {
                    id: providerThreadId,
                    appThreadId: threadId,
                    ownerNodeId: rootNodeId,
                    providerInstanceId,
                    providerSessionId: null,
                    driver: ProviderDriverKind.make("codex"),
                    nativeThreadRef: {
                      driver: ProviderDriverKind.make("codex"),
                      nativeId: "n1",
                      strength: "strong",
                    },
                    nativeConversationHeadRef: null,
                    status: "not_loaded",
                    firstRunOrdinal: 1,
                    lastRunOrdinal: 1,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  },
                  preservedCheckpointOrdinals: [],
                  repositoryScopes: [],
                  repositoryScopesWithBaseline: [],
                  sideChat: false,
                }),
              getThreadRecords: () =>
                Effect.succeed({
                  runs: [
                    {
                      id: runId,
                      threadId,
                      ordinal: 1,
                      activeAttemptId: attemptId,
                      providerInstanceId,
                      providerThreadId,
                      status: "completed",
                      requestedAt: now,
                      startedAt: now,
                      completedAt: now,
                      checkpointId: null,
                      delegatedCompletion: null,
                    },
                  ],
                  turnItems: [],
                } as never),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              commitCommand: ({ events }) => {
                committedEvents.push(...events.map((e) => e.type));
                return Effect.succeed({
                  receipt: {} as never,
                  storedEvents: [],
                  committed: true,
                  cancelledEffectCount: 0,
                });
              },
            }),
            Layer.mock(ThreadCommandExecutor.ThreadCommandExecutor)({
              withLock: (_threadId, eff) => eff,
            }),
            IdAllocator.layer,
          ),
        ),
        Layer.provideMerge(env.envLayer),
      );

      yield* Effect.gen(function* () {
        const service = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
        yield* service.execute({ threadId, runId, scopeId });
      }).pipe(Effect.provide(captureLayer));

      expect(repoScopesCalled).toBe(false);
      expect(forceMissingCalls.length).toBeGreaterThanOrEqual(2);
      expect(forceMissingCalls.every(Boolean)).toBe(true);
      expect(committedEvents).toContain("checkpoint.captured");
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "fails closed across CheckpointDiffQuery, WorkspaceFileSystem, WorkspaceEntries, GitWorkflowService mutations, and VcsProvisioningService for remote and retired workspaces",
  () =>
    Effect.gen(function* () {
      const env = yield* setupRemoteEnv();
      const threadId = ThreadId.make("thread-remote-diff");
      const runId = RunId.make("run:remote:diff:1");
      const scopeId = CheckpointScopeId.make("scope:remote:diff:1");

      const diffLayer = CheckpointDiffQuery.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
              getCheckpointContext: () =>
                Effect.succeed({
                  runs: [{ id: runId, ordinal: 1, status: "completed" }],
                  checkpointScopes: [
                    { id: scopeId, runId, kind: "root_run", cwd: env.placeholder },
                  ],
                  checkpoints: [],
                }),
            }),
            Layer.mock(CheckpointStore.CheckpointStore)({
              diffCheckpoints: () => Effect.die("must not inspect local checkpoint git"),
              listAuthoredPaths: () => Effect.die("must not inspect local checkpoint git"),
            }),
          ),
        ),
        Layer.provideMerge(env.envLayer),
      );

      yield* Effect.gen(function* () {
        const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
        const turnErr = yield* Effect.flip(
          query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 }),
        );
        expect(turnErr._tag).toBe("CheckpointTurnRangeUnavailableError");
        const fullErr = yield* Effect.flip(query.getFullThreadDiff({ threadId, toTurnCount: 1 }));
        expect(fullErr._tag).toBe("CheckpointTurnRangeUnavailableError");
      }).pipe(Effect.provide(diffLayer));

      const entriesLayer = WorkspaceEntries.layer.pipe(
        Layer.provideMerge(WorkspacePaths.layer),
        Layer.provideMerge(env.envLayer),
      );
      const fsLayer = WorkspaceFileSystem.layer.pipe(
        Layer.provide(entriesLayer),
        Layer.provide(WorkspacePaths.layer),
        Layer.provide(
          Layer.mock(KnownWorkspaces.KnownWorkspaces)({
            contains: () => Effect.die("must not reach KnownWorkspaces on remote root"),
            assertContains: () => Effect.die("must not reach KnownWorkspaces on remote root"),
          }),
        ),
        Layer.provideMerge(env.envLayer),
      );

      yield* Effect.gen(function* () {
        const wfs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        for (const root of [env.placeholder, env.retiredRoot]) {
          const meta = yield* wfs.getMetadata({ paths: [root] });
          expect(meta.entries).toEqual([null]);
          const readErr = yield* Effect.flip(
            wfs.readFile({ cwd: root, relativePath: "README.md" }),
          );
          expect(readErr._tag).toBe("WorkspaceFileSystemOperationError");
          const writeErr = yield* Effect.flip(
            wfs.writeFile({ cwd: root, relativePath: "pwn.txt", contents: "x" }),
          );
          expect(writeErr._tag).toBe("WorkspaceFileSystemOperationError");
        }
      }).pipe(Effect.provide(fsLayer));

      yield* Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        for (const root of [env.placeholder, env.retiredRoot]) {
          yield* entries.refresh(root);
          const browseErr = yield* Effect.flip(entries.browse({ cwd: root, partialPath: "./" }));
          expect(browseErr._tag).toBe("WorkspaceEntriesReadDirectoryError");
          const listErr = yield* Effect.flip(entries.list({ cwd: root }));
          expect(listErr._tag).toBe("WorkspaceEntriesReadDirectoryError");
          const searchErr = yield* Effect.flip(
            entries.search({ cwd: root, query: "a", limit: 10 }),
          );
          expect(searchErr._tag).toBe("WorkspaceEntriesReadDirectoryError");
        }
      }).pipe(Effect.provide(entriesLayer));

      const workflowLayer = GitWorkflowService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              get: () => Effect.die("must not invoke local VCS registry"),
              resolve: () => Effect.die("must not invoke local VCS registry"),
              detect: () => Effect.die("must not invoke local VCS registry"),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(GitManager.GitManager)({}),
          ),
        ),
        Layer.provideMerge(env.envLayer),
      );

      yield* Effect.gen(function* () {
        const wf = yield* GitWorkflowService.GitWorkflowService;
        for (const root of [env.placeholder, env.retiredRoot]) {
          expect(yield* wf.headPath(root)).toBeNull();
          expect(yield* wf.remoteStatus({ cwd: root })).toBeNull();
          expect(yield* wf.upstreamDivergence(root)).toBeNull();
          const pullErr = yield* Effect.flip(wf.pullCurrentBranch(root));
          expect(pullErr._tag).toBe("GitCommandError");
          const refsErr = yield* Effect.flip(wf.listRefs({ cwd: root }));
          expect(refsErr._tag).toBe("GitCommandError");
          const switchErr = yield* Effect.flip(wf.switchRef({ cwd: root, refName: "main" }));
          expect(switchErr._tag).toBe("GitCommandError");
          const wtErr = yield* Effect.flip(
            wf.createWorktree({
              cwd: root,
              refName: "main",
              newRefName: "feat",
              path: `${root}-wt`,
            }),
          );
          expect(wtErr._tag).toBe("GitCommandError");
          const destErr = yield* Effect.flip(
            wf.createWorktree({
              cwd: env.baseDir,
              refName: "main",
              newRefName: "feat",
              path: root,
            }),
          );
          expect(destErr._tag).toBe("GitCommandError");
        }
      }).pipe(Effect.provide(workflowLayer));

      const initLayer = VcsProvisioningService.layer.pipe(
        Layer.provide(
          Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
            get: () => Effect.die("must not init remote placeholder"),
          }),
        ),
        Layer.provideMerge(env.envLayer),
      );

      yield* Effect.gen(function* () {
        const provisioning = yield* VcsProvisioningService.VcsProvisioningService;
        for (const root of [env.placeholder, env.retiredRoot]) {
          const err = yield* Effect.flip(provisioning.initRepository({ cwd: root }));
          expect(err._tag).toBe("VcsUnsupportedOperationError");
        }
      }).pipe(Effect.provide(initLayer));

      const foldersLayer = WorkspaceFolders.layer.pipe(
        Layer.provide(
          Layer.mock(TaskFolderStore.TaskFolderStore)({
            findContaining: () => Effect.succeed(null),
          }),
        ),
        Layer.provideMerge(env.envLayer),
      );
      yield* Effect.gen(function* () {
        const folders = yield* WorkspaceFolders.WorkspaceFolders;
        const listErr = yield* Effect.flip(folders.list({ projectId: env.projectId }));
        expect(listErr._tag).toBe("WorkspaceFoldersError");
        for (const root of [env.placeholder, env.retiredRoot]) {
          const scanErr = yield* Effect.flip(folders.scan({ workspaceRoot: root }));
          expect(scanErr._tag).toBe("WorkspaceFoldersError");
        }
      }).pipe(Effect.provide(foldersLayer));

      const repoServiceLayer = SourceControlRepositoryService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => Effect.die("must not call source control link resolver"),
              get: () => Effect.die("must not reach source control provider for remote workspace"),
            }),
          ),
        ),
        Layer.provideMerge(env.envLayer),
      );
      yield* Effect.gen(function* () {
        const repoService = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        for (const root of [env.placeholder, env.retiredRoot]) {
          const pubErr = yield* Effect.flip(
            repoService.publishRepository({
              cwd: root,
              provider: SourceControlProviderKind.make("github"),
              repository: "org/repo",
              visibility: "private",
            }),
          );
          expect(pubErr._tag).toBe("SourceControlRepositoryError");
          const cloneErr = yield* Effect.flip(
            repoService.prepareClone({
              destinationPath: root,
              remoteUrl: "https://example.com/a.git",
            }),
          );
          expect(cloneErr._tag).toBe("SourceControlRepositoryError");
          const discardErr = yield* Effect.flip(repoService.discardClone(root));
          expect(discardErr._tag).toBe("SourceControlRepositoryError");
        }
      }).pipe(Effect.provide(repoServiceLayer));

      // Zero-turn CheckpointDiffQuery rejects remote threads via getThreadShell without ProjectionStoreV2.
      const shellOnlyDiffLayer = CheckpointDiffQuery.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  projectId: env.projectId,
                  worktreePath: null,
                } as never),
              getCheckpointContext: () =>
                Effect.succeed({
                  runs: [],
                  checkpointScopes: [],
                  checkpoints: [],
                }),
            }),
            Layer.mock(CheckpointStore.CheckpointStore)({}),
          ),
        ),
        Layer.provideMerge(env.envLayer),
      );
      yield* Effect.gen(function* () {
        const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
        const turnErr = yield* Effect.flip(
          query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 0 }),
        );
        expect(turnErr._tag).toBe("CheckpointTurnRangeUnavailableError");
      }).pipe(Effect.provide(shellOnlyDiffLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "prevents deleted row shadowing, fails closed on ProjectStore errors, and blocks UNC network paths before fs.realPath",
  () =>
    Effect.gen(function* () {
      const env = yield* setupRemoteEnv();
      const fs = yield* FileSystem.FileSystem;
      const p = yield* Path.Path;
      const nativeParent = yield* fs.makeTempDirectoryScoped({
        prefix: "zxcz-native-parent-",
        directory: NodeOS.tmpdir(),
      });
      const nestedRetired = p.join(nativeParent, "retired-sub");
      yield* fs.makeDirectory(nestedRetired, { recursive: true });
      yield* fs.writeFileString(p.join(nestedRetired, "secret.txt"), "top-secret");

      const shadowedProjectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
        list: () =>
          Effect.succeed([
            {
              projectId: ProjectId.make("deleted-native"),
              title: "deleted",
              hasCustomTitle: false,
              workspaceRoot: nestedRetired,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-12-10T00:00:00Z" as never,
              updatedAt: "2026-12-10T00:00:00Z" as never,
              deletedAt: "2026-12-11T00:00:00Z" as never,
            },
            {
              projectId: env.retiredProjectId,
              title: "retired",
              hasCustomTitle: false,
              workspaceRoot: nestedRetired,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-12-15T00:00:00Z" as never,
              updatedAt: "2026-12-15T00:00:00Z" as never,
              deletedAt: null,
            },
          ]),
      });

      const realPathCalls: string[] = [];
      const trackingFsLayer = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        realPath: (target) => {
          realPathCalls.push(target);
          return fs.realPath(target);
        },
      });

      yield* Effect.gen(function* () {
        const uncInspected = yield* inspectRemoteWorkspaceCwd("\\\\evil\\share\\secret.txt");
        expect(uncInspected.kind).toBe("native");
        expect(realPathCalls.some((c) => c.includes("evil"))).toBe(false);

        const retiredInspected = yield* inspectRemoteWorkspaceCwd(nestedRetired);
        expect(retiredInspected.kind).toBe("remote-invalid");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(env.baseDir, env.baseDir),
            shadowedProjectStoreLayer,
          ).pipe(Layer.provideMerge(trackingFsLayer), Layer.provide(NodeServices.layer)),
        ),
      );

      // Failing ProjectStore.list fails closed as remote-invalid rather than native.
      yield* Effect.gen(function* () {
        const failedInspected = yield* inspectRemoteWorkspaceCwd(nativeParent);
        expect(failedInspected.kind).toBe("remote-invalid");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(env.baseDir, env.baseDir),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              list: () => Effect.fail({ _tag: "ProjectStoreV2Error" } as never),
            }),
          ).pipe(Layer.provide(NodeServices.layer)),
        ),
      );

      // Relative readFile into a nested retired directory inside a native root fails closed,
      // and UNC relativePath rejects as WorkspacePathOutsideRootError without hitting inspectRemoteWorkspaceCwd on UNC.
      const nestedConfigLayer = Layer.mergeAll(
        ServerConfig.layerTest(env.baseDir, env.baseDir),
        shadowedProjectStoreLayer,
      ).pipe(Layer.provide(NodeServices.layer));
      const nestedWfsLayer = WorkspaceFileSystem.layer.pipe(
        Layer.provide(
          WorkspaceEntries.layer.pipe(
            Layer.provideMerge(WorkspacePaths.layer),
            Layer.provideMerge(nestedConfigLayer),
          ),
        ),
        Layer.provide(WorkspacePaths.layer),
        Layer.provide(
          Layer.mock(KnownWorkspaces.KnownWorkspaces)({
            contains: () => Effect.succeed(true),
            assertContains: () => Effect.void,
          }),
        ),
        Layer.provideMerge(nestedConfigLayer),
      );
      yield* Effect.gen(function* () {
        const wfs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const nestedReadErr = yield* Effect.flip(
          wfs.readFile({ cwd: nativeParent, relativePath: "retired-sub/secret.txt" }),
        );
        expect(nestedReadErr._tag).toBe("WorkspaceFileSystemOperationError");
        const uncReadErr = yield* Effect.flip(
          wfs.readFile({ cwd: nativeParent, relativePath: "\\\\evil\\share\\secret.txt" }),
        );
        expect(uncReadErr._tag).toBe("WorkspacePathOutsideRootError");
      }).pipe(Effect.provide(nestedWfsLayer));

      // Managed worktree allocation (path: null) rejects remote placeholder and retired destinations
      // before invoking `git worktree add`.
      const nativeRepo = p.join(nativeParent, "real-repo");
      yield* fs.makeDirectory(nativeRepo, { recursive: true });
      const spawnedCommands: string[] = [];
      const mockSpawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          spawnedCommands.push(args.join(" "));
          const stdout = args.includes("--git-common-dir") ? ".git\n" : "";
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const retiredSymlinkDir = p.join(nativeParent, "worktrees-to-retired");
      const remoteSymlinkDir = p.join(nativeParent, "worktrees-to-placeholder");
      yield* fs.symlink(env.retiredRoot, retiredSymlinkDir);
      yield* fs.symlink(env.placeholder, remoteSymlinkDir);
      const deepRetiredDest = p.join(
        retiredSymlinkDir,
        ...Array.from({ length: 68 }, (_, i) => `seg-${i}`),
      );
      yield* Effect.gen(function* () {
        const driver = yield* makeGitVcsDriverCore();
        for (const worktreesDirectory of [
          env.placeholder,
          env.retiredRoot,
          retiredSymlinkDir,
          remoteSymlinkDir,
          deepRetiredDest,
        ]) {
          const err = yield* Effect.flip(
            driver.createWorktree(
              { cwd: nativeRepo, refName: "main", newRefName: "feat-remote-dest", path: null },
              { worktreesDirectory },
            ),
          );
          expect(err._tag).toBe("GitCommandError");
        }
        expect(spawnedCommands.some((cmd) => cmd.includes("worktree add"))).toBe(false);

        const relAlias = p.join(nativeParent, "rel-to-retired");
        yield* fs.symlink(env.retiredRoot, relAlias);
        const prevCwd = process.cwd();
        try {
          process.chdir(nativeParent);
          const relInspected = yield* inspectRemoteWorkspaceCwd("rel-to-retired");
          expect(relInspected.kind).toBe("remote-invalid");
        } finally {
          process.chdir(prevCwd);
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(env.baseDir, env.baseDir),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              list: () =>
                Effect.succeed([
                  {
                    projectId: env.projectId,
                    title: "remote",
                    hasCustomTitle: false,
                    workspaceRoot: env.placeholder,
                    defaultModelSelection: null,
                    defaultThreadEnvMode: null,
                    autoPull: false,
                    faviconPath: null,
                    projectIcon: null,
                    scripts: [],
                    trackedFolders: [],
                    pinnedAt: null,
                    archivedAt: null,
                    createdAt: "2026-12-15T00:00:00Z" as never,
                    updatedAt: "2026-12-15T00:00:00Z" as never,
                    deletedAt: null,
                  },
                  {
                    projectId: env.retiredProjectId,
                    title: "retired",
                    hasCustomTitle: false,
                    workspaceRoot: env.retiredRoot,
                    defaultModelSelection: null,
                    defaultThreadEnvMode: null,
                    autoPull: false,
                    faviconPath: null,
                    projectIcon: null,
                    scripts: [],
                    trackedFolders: [],
                    pinnedAt: null,
                    archivedAt: null,
                    createdAt: "2026-12-15T00:00:00Z" as never,
                    updatedAt: "2026-12-15T00:00:00Z" as never,
                    deletedAt: null,
                  },
                ]),
            }),
          ).pipe(
            Layer.provideMerge(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, mockSpawner)),
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(NodeCrypto.layer),
          ),
        ),
      );

      // Native paths with >64 missing segments stay native when no remote bindings are configured.
      const nativeOnlyDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: "zxcz-native-deep-",
          directory: NodeOS.tmpdir(),
        }),
      );
      const deepNative = p.join(nativeOnlyDir, ...Array.from({ length: 70 }, (_, i) => `seg-${i}`));
      const nativeInspected = yield* inspectRemoteWorkspaceCwd(deepNative).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(nativeOnlyDir, nativeOnlyDir),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(nativeInspected.kind).toBe("native");

      // Relative or symlinked placeholder paths still fail closed even when remote-workspace.json is `{}` / empty.
      const emptyCfgBase = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({
          prefix: "zxcz-empty-bindings-",
          directory: NodeOS.tmpdir(),
        }),
      );
      const placeholderDir = p.join(emptyCfgBase, ".zxcz-remote", "empty-cfg-proj");
      yield* fs.makeDirectory(placeholderDir, { recursive: true });
      const aliasSymlink = p.join(emptyCfgBase, "external-alias");
      yield* fs.symlink(placeholderDir, aliasSymlink);
      yield* fs.writeFileString(p.join(emptyCfgBase, "remote-workspace.json"), "{}\n");
      const symlinkInspected = yield* inspectRemoteWorkspaceCwd(aliasSymlink).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(symlinkInspected.kind).toBe("remote-invalid");

      // Symlinked placeholder followed by >64 missing segments still fails closed with empty bindings.
      const deepSymlink = p.join(
        aliasSymlink,
        ...Array.from({ length: 70 }, (_, i) => `missing-${i}`),
      );
      const deepSymlinkInspected = yield* inspectRemoteWorkspaceCwd(deepSymlink).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(deepSymlinkInspected.kind).toBe("remote-invalid");

      // Symlinked placeholder nested beneath >64 real parent directories plus >64 missing segments still fails closed.
      const deepRealParent = p.join(
        emptyCfgBase,
        ...Array.from({ length: 65 }, (_, i) => `real-${i}`),
      );
      yield* fs.makeDirectory(deepRealParent, { recursive: true });
      const nestedSymlink = p.join(deepRealParent, "nested-alias");
      yield* fs.symlink(placeholderDir, nestedSymlink);
      const deepNestedSymlink = p.join(
        nestedSymlink,
        ...Array.from({ length: 70 }, (_, i) => `trailing-${i}`),
      );
      const deepNestedInspected = yield* inspectRemoteWorkspaceCwd(deepNestedSymlink).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(deepNestedInspected.kind).toBe("remote-invalid");

      const deepRealNativeTail = p.join(
        deepRealParent,
        ...Array.from({ length: 70 }, (_, i) => `native-tail-${i}`),
      );
      const deepRealNativeInspected = yield* inspectRemoteWorkspaceCwd(deepRealNativeTail).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(deepRealNativeInspected.kind).toBe("native");

      // Direct shallow dangling symlink to a missing `.zxcz-remote/<id>` placeholder fails closed even with empty bindings.
      const missingPlaceholderTarget = p.join(
        emptyCfgBase,
        ".zxcz-remote",
        "dangling-missing-proj",
      );
      const shallowDanglingSymlink = p.join(emptyCfgBase, "shallow-dangling-alias");
      yield* fs.symlink(missingPlaceholderTarget, shallowDanglingSymlink);
      const shallowDanglingInspected = yield* inspectRemoteWorkspaceCwd(
        shallowDanglingSymlink,
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(shallowDanglingInspected.kind).toBe("remote-invalid");

      // Multi-hop dangling symlink chains and dangling symlinks through alias directories fail closed.
      const chainedLink = p.join(emptyCfgBase, "chained-dangling-link");
      yield* fs.symlink(shallowDanglingSymlink, chainedLink);
      const chainedInspected = yield* inspectRemoteWorkspaceCwd(chainedLink).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(chainedInspected.kind).toBe("remote-invalid");

      const remoteRootAlias = p.join(emptyCfgBase, "remote-root-alias");
      yield* fs.symlink(p.join(emptyCfgBase, ".zxcz-remote"), remoteRootAlias);
      const viaAliasDangling = p.join(emptyCfgBase, "via-alias-dangling");
      yield* fs.symlink(p.join(remoteRootAlias, "missing-proj2"), viaAliasDangling);
      const viaAliasInspected = yield* inspectRemoteWorkspaceCwd(viaAliasDangling).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(viaAliasInspected.kind).toBe("remote-invalid");

      // >16-link dangling chains (e.g. 18 links) resolve to remote placeholder, and >40-link / cyclic
      // symlink exhaustion fails closed instead of falling back to native.
      let chain18Target = missingPlaceholderTarget;
      for (let i = 0; i < 18; i += 1) {
        const nextLink = p.join(emptyCfgBase, `deep-chain-${i}`);
        yield* fs.symlink(chain18Target, nextLink);
        chain18Target = nextLink;
      }
      const deepChain18Inspected = yield* inspectRemoteWorkspaceCwd(chain18Target).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(deepChain18Inspected.kind).toBe("remote-invalid");

      const cycleA = p.join(emptyCfgBase, "cycle-a");
      const cycleB = p.join(emptyCfgBase, "cycle-b");
      yield* fs.symlink(cycleB, cycleA);
      yield* fs.symlink(cycleA, cycleB);
      const cyclicInspected = yield* inspectRemoteWorkspaceCwd(cycleA).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
          ),
        ),
      );
      expect(cyclicInspected.kind).toBe("remote-invalid");

      // Symlink targeting `alias/../missing` where `alias -> .zxcz-remote/exists` fails closed
      // before and after `.zxcz-remote/missing` is created, and leading `//` on POSIX resolves
      // symlinked placeholders for both inspectRemoteWorkspaceCwd and isRemoteThreadOrCwdTarget.
      const existsPlaceholder = p.join(emptyCfgBase, ".zxcz-remote", "exists");
      yield* fs.makeDirectory(existsPlaceholder, { recursive: true });
      const posixAlias = p.join(emptyCfgBase, "posix-alias");
      yield* fs.symlink(existsPlaceholder, posixAlias);
      const viaParentLink = p.join(emptyCfgBase, "via-alias-parent");
      yield* fs.symlink("posix-alias/../missing-dotdot", viaParentLink);

      const guardLayer = Layer.mergeAll(
        ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
        Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
      );
      const beforeCreate = yield* inspectRemoteWorkspaceCwd(viaParentLink).pipe(
        Effect.provide(guardLayer),
      );
      expect(beforeCreate.kind).toBe("remote-invalid");

      yield* fs.makeDirectory(p.join(emptyCfgBase, ".zxcz-remote", "missing-dotdot"), {
        recursive: true,
      });
      const afterCreate = yield* inspectRemoteWorkspaceCwd(viaParentLink).pipe(
        Effect.provide(guardLayer),
      );
      expect(afterCreate.kind).toBe("remote-invalid");

      const doubleSlashAlias = `/${posixAlias}`;
      const doubleSlashInspected = yield* inspectRemoteWorkspaceCwd(doubleSlashAlias).pipe(
        Effect.provide(guardLayer),
      );
      expect(doubleSlashInspected.kind).toBe("remote-invalid");
      const doubleSlashIsRemote = yield* isRemoteThreadOrCwdTarget({ cwd: doubleSlashAlias }).pipe(
        Effect.provide(guardLayer),
      );
      expect(doubleSlashIsRemote).toBe(true);

      // Physical `alias/../child` still fails closed even when an ordinary sibling `child` exists,
      // both directly and via symlink target, and POSIX symlink filenames with literal `\` stay intact.
      const nativeSiblingChild = p.join(emptyCfgBase, "child");
      const remoteSiblingChild = p.join(emptyCfgBase, ".zxcz-remote", "child");
      yield* fs.makeDirectory(nativeSiblingChild, { recursive: true });
      yield* fs.makeDirectory(remoteSiblingChild, { recursive: true });
      const siblingDotDotPath = `${p.join(emptyCfgBase, "posix-alias")}/../child`;
      const siblingDotDotInspected = yield* inspectRemoteWorkspaceCwd(siblingDotDotPath).pipe(
        Effect.provide(guardLayer),
      );
      expect(siblingDotDotInspected.kind).toBe("remote-invalid");

      const linkToSiblingDotDot = p.join(emptyCfgBase, "link-to-sibling-dotdot");
      yield* fs.symlink("posix-alias/../child", linkToSiblingDotDot);
      const linkDotDotInspected = yield* inspectRemoteWorkspaceCwd(linkToSiblingDotDot).pipe(
        Effect.provide(guardLayer),
      );
      expect(linkDotDotInspected.kind).toBe("remote-invalid");

      const backslashSymlink = p.join(emptyCfgBase, "alias\\with\\backslash");
      yield* fs.symlink(existsPlaceholder, backslashSymlink);
      const backslashInspected = yield* inspectRemoteWorkspaceCwd(
        p.join(backslashSymlink, "missing.txt"),
      ).pipe(Effect.provide(guardLayer));
      expect(backslashInspected.kind).toBe("remote-invalid");

      // Home-relative `~/home-alias` fails closed in both inspectRemoteWorkspaceCwd and WorkspaceEntries.listIgnoredFiles
      // before invoking local Git, and POSIX `//...` symlink targets fail closed in WorkspaceFileSystem readFile & writeFile.
      const homeAlias = p.join(emptyCfgBase, "home-alias");
      yield* fs.symlink(existsPlaceholder, homeAlias);
      const mockHomeInspected = yield* inspectRemoteWorkspaceCwd("~/home-alias").pipe(
        Effect.provide(guardLayer),
        Effect.provideService(HostProcess.HomeDirectory, emptyCfgBase),
      );
      expect(mockHomeInspected.kind).toBe("remote-invalid");

      const entryGitCalls: string[] = [];
      const mockEntriesSpawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
          entryGitCalls.push(args.join(" "));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const nativeWfsRoot = p.join(emptyCfgBase, "native-wfs-root");
      yield* fs.makeDirectory(nativeWfsRoot, { recursive: true });
      const insideNativeAlias = p.join(nativeWfsRoot, "posix-alias");
      yield* fs.symlink(existsPlaceholder, insideNativeAlias);
      const entriesWfsConfigLayer = guardLayer.pipe(
        Layer.provideMerge(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, mockEntriesSpawner),
        ),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      );
      const entriesLayer = WorkspaceEntries.layer.pipe(
        Layer.provideMerge(WorkspacePaths.layer),
        Layer.provideMerge(entriesWfsConfigLayer),
      );
      const wfsGuardLayer = WorkspaceFileSystem.layer.pipe(
        Layer.provideMerge(entriesLayer),
        Layer.provideMerge(WorkspacePaths.layer),
        Layer.provideMerge(
          Layer.mock(KnownWorkspaces.KnownWorkspaces)({
            contains: () => Effect.succeed(true),
            assertContains: () => Effect.void,
          }),
        ),
        Layer.provideMerge(entriesWfsConfigLayer),
      );
      yield* Effect.gen(function* () {
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const wfs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const homeIgnoredErr = yield* Effect.flip(
          entries.listIgnoredFiles({ cwd: "~/home-alias" }),
        );
        expect(homeIgnoredErr._tag).toBe("WorkspaceEntriesReadDirectoryError");
        expect(entryGitCalls).toEqual([]);

        const doubleSlashRelPath = `/${insideNativeAlias}/missing.txt`;
        const readRelErr = yield* Effect.flip(
          wfs.readFile({
            cwd: nativeWfsRoot,
            relativePath: doubleSlashRelPath,
            allowMissing: true,
          }),
        );
        expect(readRelErr._tag).toBe("WorkspaceFileSystemOperationError");
        const readBothErr = yield* Effect.flip(
          wfs.readFile({
            cwd: `/${insideNativeAlias}`,
            relativePath: doubleSlashRelPath,
            allowMissing: true,
          }),
        );
        expect(readBothErr._tag).toBe("WorkspaceFileSystemOperationError");
        const writeRelErr = yield* Effect.flip(
          wfs.writeFile({
            cwd: nativeWfsRoot,
            relativePath: doubleSlashRelPath,
            contents: "nope",
          }),
        );
        expect(["WorkspaceFileSystemOperationError", "WorkspacePathOutsideRootError"]).toContain(
          writeRelErr._tag,
        );
      }).pipe(
        Effect.provide(Layer.mergeAll(entriesLayer, wfsGuardLayer)),
        Effect.provideService(HostProcess.HomeDirectory, emptyCfgBase),
      );

      // Windows 2-hop absolute symlink chain to `.zxcz-remote/<id>` fails closed without duplicating the drive root,
      // and a local symlink pointing to a UNC target fails closed without calling realPath on UNC.
      const winRealPathCalls: string[] = [];
      const winLinks = new Map<string, string>([
        ["C:\\work\\link1", "C:\\dir1\\link2"],
        ["C:\\dir1\\link2", "C:\\dir2\\.zxcz-remote\\win-proj"],
        ["C:\\work\\unc-link", "\\\\evil\\share\\repo"],
      ]);
      const winMockFs = {
        ...fs,
        readLink: (target: string) => {
          const hit = winLinks.get(target);
          return hit !== undefined
            ? Effect.succeed(hit)
            : Effect.fail({ _tag: "PlatformError", reason: { _tag: "NotFound" } } as never);
        },
        realPath: (target: string) => {
          winRealPathCalls.push(target);
          if (target === "C:\\dir2\\.zxcz-remote\\win-proj") {
            return Effect.succeed(target);
          }
          return Effect.fail({ _tag: "PlatformError", reason: { _tag: "NotFound" } } as never);
        },
      } as unknown as FileSystem.FileSystem;
      const winGuardLayer = Layer.mergeAll(
        ServerConfig.layerTest(emptyCfgBase, emptyCfgBase).pipe(Layer.provide(NodeServices.layer)),
        Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
        Layer.succeed(FileSystem.FileSystem, winMockFs),
        NodePath.layerWin32,
      );
      const winChainInspected = yield* inspectRemoteWorkspaceCwd("C:\\work\\link1\\missing").pipe(
        Effect.provide(winGuardLayer),
      );
      expect(winChainInspected.kind).toBe("remote-invalid");
      const winUncInspected = yield* inspectRemoteWorkspaceCwd("C:\\work\\unc-link\\sub").pipe(
        Effect.provide(winGuardLayer),
      );
      expect(winUncInspected.kind).toBe("remote-invalid");
      expect(winRealPathCalls.some((c) => c.includes("evil"))).toBe(false);

      // SourceControlRepositoryService.publishRepository, prepareClone, and discardClone all fail closed
      // on uncollapsed `<base>/posix-alias/../proj-1` and `~/posix-alias/../proj-1` before reaching Git/provider.
      const scProjPlaceholder = p.join(emptyCfgBase, ".zxcz-remote", "sc-proj-1");
      yield* fs.makeDirectory(scProjPlaceholder, { recursive: true });
      yield* fs.makeDirectory(p.join(emptyCfgBase, "sc-proj-1"), { recursive: true });
      const scPublishLayer = SourceControlRepositoryService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
            Layer.mock(ProjectStore.ProjectStoreV2)({ list: () => Effect.succeed([]) }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => Effect.die("must not reach source control link resolver"),
              get: () => Effect.die("must not reach source control provider for symlinked remote"),
            }),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const repoService = yield* SourceControlRepositoryService.SourceControlRepositoryService;
        for (const candidateCwd of [`${posixAlias}/../sc-proj-1`, "~/posix-alias/../sc-proj-1"]) {
          const pubErr = yield* Effect.flip(
            repoService.publishRepository({
              cwd: candidateCwd,
              provider: SourceControlProviderKind.make("github"),
              repository: "org/repo",
              visibility: "private",
            }),
          );
          expect(pubErr._tag).toBe("SourceControlRepositoryError");
          const cloneErr = yield* Effect.flip(
            repoService.prepareClone({
              destinationPath: candidateCwd,
              remoteUrl: "https://example.com/a.git",
            }),
          );
          expect(cloneErr._tag).toBe("SourceControlRepositoryError");
          const discardErr = yield* Effect.flip(repoService.discardClone(candidateCwd));
          expect(discardErr._tag).toBe("SourceControlRepositoryError");
        }
      }).pipe(
        Effect.provide(scPublishLayer),
        Effect.provideService(HostProcess.HomeDirectory, emptyCfgBase),
      );

      // Remote threads and remote placeholders fail closed in AssetAccess.issueAssetUrl before reading host media files.
      const hostPngPath = p.join(emptyCfgBase, "host-secret.png");
      const minimalPng = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0,
        0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 10, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0,
        0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
      ]);
      yield* fs.writeFile(hostPngPath, minimalPng);
      const remoteAssetThreadId = ThreadId.make("thread-remote-asset");
      const orphanAssetThreadId = ThreadId.make("thread-orphan-asset");
      const remotePlaceholder = p.join(emptyCfgBase, ".zxcz-remote", "sc-proj-1");
      const remoteProjectRow = {
        projectId: ProjectId.make("sc-proj-1"),
        workspaceRoot: remotePlaceholder,
        deletedAt: null,
      } as never;
      const assetGuardLayer = Layer.mergeAll(
        ServerConfig.layerTest(emptyCfgBase, emptyCfgBase),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          list: () => Effect.succeed([remoteProjectRow]),
          get: (pid) =>
            pid === ProjectId.make("sc-proj-1")
              ? Effect.succeedSome(remoteProjectRow)
              : Effect.succeedNone,
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: (tid) =>
            Effect.succeed(
              tid === remoteAssetThreadId
                ? ({
                    projectId: ProjectId.make("sc-proj-1"),
                    worktreePath: null,
                  } as never)
                : tid === orphanAssetThreadId
                  ? ({
                      projectId: ProjectId.make("orphan-proj-1"),
                      worktreePath: null,
                    } as never)
                  : null,
            ),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({}),
        Layer.mock(AssetSigner.AssetSigner)({
          sign: () => Effect.succeed("mock-sig"),
          verify: () => Effect.succeed(false),
        }),
        Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
        Layer.mock(NativeAppIconResolver.NativeAppIconResolver)({}),
        Layer.mock(WorkspacePreviewRevisions.WorkspacePreviewRevisions)({}),
        WorkspacePaths.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(NodeCrypto.layer));

      yield* Effect.gen(function* () {
        const doubleSlashPosixAlias = `//${posixAlias.replace(/^\/+/, "")}`;
        for (const input of [
          {
            resource: {
              _tag: "media-file" as const,
              threadId: remoteAssetThreadId,
              path: hostPngPath,
            },
          },
          {
            resource: {
              _tag: "media-file" as const,
              threadId: orphanAssetThreadId,
              path: hostPngPath,
            },
          },
          {
            resource: {
              _tag: "media-file" as const,
              threadId: remoteAssetThreadId,
              path: hostPngPath,
            },
            workspaceRoot: remotePlaceholder,
          },
          {
            resource: {
              _tag: "media-file" as const,
              threadId: remoteAssetThreadId,
              path: "host.png",
            },
            workspaceRoot: remotePlaceholder,
          },
          {
            resource: {
              _tag: "workspace-file" as const,
              threadId: remoteAssetThreadId,
              path: "host.png",
            },
            workspaceRoot: remotePlaceholder,
          },
          {
            resource: {
              _tag: "draft-workspace-file" as const,
              cwd: remotePlaceholder,
              path: hostPngPath,
            },
          },
          {
            resource: {
              _tag: "draft-workspace-file" as const,
              cwd: doubleSlashPosixAlias,
              path: hostPngPath,
            },
          },
          {
            resource: {
              _tag: "media-file" as const,
              threadId: ThreadId.make("thread-untracked"),
              path: hostPngPath,
            },
            workspaceRoot: doubleSlashPosixAlias,
          },
        ]) {
          const assetErr = yield* Effect.flip(AssetAccess.issueAssetUrl(input));
          expect(assetErr._tag).toBe("AssetWorkspaceResolutionError");
        }
        const favRes = yield* AssetAccess.issueAssetUrl({
          resource: { _tag: "project-favicon", cwd: doubleSlashPosixAlias },
        });
        expect(favRes.relativeUrl.endsWith(`/${PROJECT_FAVICON_FALLBACK_MARKER}`)).toBe(true);
      }).pipe(
        Effect.provide(assetGuardLayer),
        Effect.provideService(HostProcess.HomeDirectory, emptyCfgBase),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "skips local folder discovery in RuntimePolicy.resolve and WorkspaceFolders for remote projects",
  () =>
    Effect.gen(function* () {
      const env = yield* setupRemoteEnv();
      const baseFs = yield* FileSystem.FileSystem;
      const p = yield* Path.Path;
      const now = DateTime.makeUnsafe("2026-12-15T20:00:00Z");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const modelSelection = {
        instanceId: providerInstanceId,
        model: "gpt-5.4",
      } satisfies ModelSelection;

      // Put a nested git repo in retiredRoot to prove discovery would find it if not skipped.
      yield* baseFs.makeDirectory(p.join(env.retiredRoot, "nested-repo", ".git"), {
        recursive: true,
      });

      const probedPaths: Array<string> = [];
      const recordIfRemoteRoot = (target: string) => {
        if (target.startsWith(env.placeholder) || target.startsWith(env.retiredRoot)) {
          probedPaths.push(target);
        }
      };
      const spyingFs = FileSystem.makeNoop({
        ...baseFs,
        exists: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.exists(target);
        },
        readDirectory: (target, options) => {
          recordIfRemoteRoot(target);
          return baseFs.readDirectory(target, options);
        },
        readFileString: (target, encoding) => {
          recordIfRemoteRoot(target);
          return baseFs.readFileString(target, encoding);
        },
        stat: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.stat(target);
        },
        lstat: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.lstat(target);
        },
        realPath: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.realPath(target);
        },
      });
      const spyingEnvLayer = env.envLayer.pipe(
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, spyingFs)),
      );
      const mockProviderRegistryLayer = Layer.succeed(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
        {
          getInstance: () =>
            Effect.succeed({
              snapshot: {
                getSnapshot: Effect.succeed({
                  supportedRuntimeModes: undefined,
                } as ServerProvider),
              },
            } as ProviderInstance),
          listInstances: Effect.succeed([]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.never,
        },
      );
      const makeThread = (projectId: ProjectId): OrchestrationV2AppThread => {
        const threadId = ThreadId.make(`thread:${projectId}`);
        return {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Remote thread",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
      };

      // 1. RuntimePolicy.resolve never invokes WorkspaceFolders.forThread for remote projects.
      let forThreadCalls = 0;
      const runtimePolicySpyLayer = RuntimePolicy.layerFromProjectStore.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(mockProviderRegistryLayer),
        Layer.provide(
          Layer.mock(WorkspaceFolders.WorkspaceFolders)({
            forThread: () =>
              Effect.sync(() => {
                forThreadCalls += 1;
                return { folders: [], extraRoots: [] };
              }),
          }),
        ),
        Layer.provideMerge(spyingEnvLayer),
      );
      yield* Effect.gen(function* () {
        const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
        const placeholderPolicy = yield* runtimePolicy.resolve({
          thread: makeThread(env.projectId),
          modelSelection,
        });
        expect(placeholderPolicy.cwd).toBe(env.placeholder);
        expect(placeholderPolicy.workspace).toBeUndefined();

        const retiredPolicy = yield* runtimePolicy.resolve({
          thread: makeThread(env.retiredProjectId),
          modelSelection,
        });
        expect(retiredPolicy.cwd).toBe(env.retiredRoot);
        expect(retiredPolicy.workspace).toBeUndefined();
      }).pipe(Effect.provide(runtimePolicySpyLayer));
      expect(forThreadCalls).toBe(0);
      expect(probedPaths).toEqual([]);

      // 2. Real WorkspaceFolders.forThread / submodules / discoverFolders never probe remote roots.
      const realFoldersLayer = WorkspaceFolders.layer.pipe(
        Layer.provide(
          Layer.mock(TaskFolderStore.TaskFolderStore)({
            findContaining: () => Effect.die("must not probe task folders for remote project"),
          }),
        ),
        Layer.provideMerge(spyingEnvLayer),
      );
      yield* Effect.gen(function* () {
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        for (const pid of [env.projectId, env.retiredProjectId]) {
          expect(yield* workspaceFolders.forThread({ projectId: pid, worktreePath: null })).toEqual(
            { folders: [], extraRoots: [] },
          );
          expect(
            yield* workspaceFolders.submodules({
              projectId: pid,
              worktreePath: null,
              folders: [],
            }),
          ).toEqual([]);
        }
        expect(yield* WorkspaceFolders.discoverFolders(env.placeholder)).toEqual([]);
      }).pipe(Effect.provide(realFoldersLayer));
      expect(probedPaths).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "rejects remote project worktree planning in TaskFolders.plan and ThreadLaunchService.checkWorktreeBase before touching local files",
  () =>
    Effect.gen(function* () {
      const env = yield* setupRemoteEnv();
      const baseFs = yield* FileSystem.FileSystem;
      const p = yield* Path.Path;

      const nativeProjectId = ProjectId.make("proj-native-plan");
      const nativeRoot = p.join(env.baseDir, "native-local");
      const symlinkProjectId = ProjectId.make("proj-symlink-remote");
      const symlinkRoot = p.join(env.baseDir, "symlink-to-remote");
      yield* baseFs.makeDirectory(p.join(nativeRoot, "app", ".git"), { recursive: true });
      yield* baseFs.symlink(env.placeholder, symlinkRoot);

      // Seed retiredRoot with both a nested repo and a t3.json layout command to prove neither is read.
      yield* baseFs.makeDirectory(p.join(env.retiredRoot, "nested-repo", ".git"), {
        recursive: true,
      });
      yield* baseFs.writeFileString(
        p.join(env.retiredRoot, "t3.json"),
        JSON.stringify({ worktreeLayout: { create: "echo should-not-run" } }),
      );

      const probedPaths: Array<string> = [];
      let bindingReadCount = 0;
      const recordIfRemoteRoot = (target: string) => {
        if (target.startsWith(env.placeholder) || target.startsWith(env.retiredRoot)) {
          probedPaths.push(target);
        }
      };
      const spyingFs = FileSystem.makeNoop({
        ...baseFs,
        exists: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.exists(target);
        },
        readDirectory: (target, options) => {
          recordIfRemoteRoot(target);
          return baseFs.readDirectory(target, options);
        },
        readFileString: (target, encoding) => {
          recordIfRemoteRoot(target);
          if (p.basename(target) === remoteWorkspaceBindingFile) {
            bindingReadCount += 1;
          }
          return baseFs.readFileString(target, encoding);
        },
        readLink: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.readLink(target);
        },
        stat: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.stat(target);
        },
        lstat: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.lstat(target);
        },
        realPath: (target) => {
          recordIfRemoteRoot(target);
          return baseFs.realPath(target);
        },
      });

      const makeRow = (projectId: ProjectId, title: string, workspaceRoot: string) => ({
        projectId,
        title,
        hasCustomTitle: false,
        workspaceRoot,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        trackedFolders: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-12-15T00:00:00Z" as never,
        updatedAt: "2026-12-15T00:00:00Z" as never,
        deletedAt: null,
      });
      const projectRows = [
        makeRow(env.projectId, "remote", env.placeholder),
        makeRow(env.retiredProjectId, "retired", env.retiredRoot),
        makeRow(symlinkProjectId, "symlink-remote", symlinkRoot),
        makeRow(nativeProjectId, "native", nativeRoot),
      ];
      let projectListCalls = 0;
      const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
        list: () =>
          Effect.sync(() => {
            projectListCalls += 1;
            return projectRows;
          }),
        get: (id) =>
          Effect.succeed(Option.fromNullishOr(projectRows.find((r) => r.projectId === id))),
      });
      const baseLayer = Layer.mergeAll(
        ServerConfig.layerTest(env.baseDir, env.baseDir),
        projectStoreLayer,
      ).pipe(
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, spyingFs)),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      );
      const gitMock = Layer.mock(GitWorkflowService.GitWorkflowService)({
        repositoryRoot: () => Effect.die("must not call local git for remote project"),
        hasCommit: ({ cwd }) =>
          cwd.startsWith(nativeRoot)
            ? Effect.succeed(true)
            : Effect.die("must not call local git for remote project"),
        listLocalBranchNames: () => Effect.die("must not call local git for remote project"),
      });
      const taskFoldersLayer = TaskFolders.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            ManagedPolicy.layerTest(),
            gitMock,
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(TaskFolderStore.TaskFolderStore)({}),
            Layer.mock(VcsProcess.VcsProcess)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(LayoutCommandApprovals.LayoutCommandApprovals)({}),
          ),
        ),
        Layer.provideMerge(baseLayer),
      );
      const launchLayer = ThreadLaunchService.layer.pipe(
        Layer.provide(taskFoldersLayer),
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            gitMock,
            IdAllocator.layer,
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) =>
                Effect.succeed(
                  Option.fromNullishOr(
                    projectRows
                      .filter((r) => r.projectId === id)
                      .map((r) => ({
                        id: r.projectId,
                        title: r.title,
                        workspaceRoot: r.workspaceRoot,
                      }))[0],
                  ) as never,
                ),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              isScratchProject: () => Effect.succeed(false),
              namedProjectsRoot: env.baseDir,
            }),
            Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
              getByCommandId: () => Effect.succeedNone,
            }),
            Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
            Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
            Layer.mock(TerminalManager.TerminalManager)({}),
            Layer.mock(CheckpointStore.CheckpointStore)({}),
            Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(TextGeneration.TextGeneration)({}),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.mock(EventSink.EventSinkV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          ),
        ),
        Layer.provideMerge(taskFoldersLayer),
      );

      yield* Effect.gen(function* () {
        const taskFolders = yield* TaskFolders.TaskFolders;
        const launches = yield* ThreadLaunchService.ThreadLaunchService;

        for (const remoteId of [env.projectId, env.retiredProjectId]) {
          const planErr = yield* Effect.flip(taskFolders.plan({ projectId: remoteId }));
          expect(planErr._tag).toBe("TaskFolderError");
          expect(planErr.operation).toBe("plan");
          expect(planErr.message).toMatch(/remote workspace/i);

          const checkErr = yield* Effect.flip(
            launches.checkWorktreeBase({
              projectId: remoteId,
              workspaceStrategy: { type: "worktree", baseRef: "HEAD" },
            }),
          );
          expect(checkErr._tag).toBe("TaskFolderError");
          expect(checkErr.message).toMatch(/remote workspace/i);
        }
        expect(probedPaths).toEqual([]);

        const symlinkErr = yield* Effect.flip(taskFolders.plan({ projectId: symlinkProjectId }));
        expect(symlinkErr._tag).toBe("TaskFolderError");
        expect(symlinkErr.operation).toBe("plan");
        expect(symlinkErr.message).toMatch(/remote workspace/i);
        expect(projectListCalls).toBe(0);

        // Native/local projects remain unaffected and never list all projects or probe unrelated bound roots.
        probedPaths.length = 0;
        projectListCalls = 0;
        bindingReadCount = 0;
        const nativePlan = yield* taskFolders.plan({ projectId: nativeProjectId });
        expect(nativePlan).not.toBeNull();
        expect(nativePlan!.repositories.map((repo) => repo.name)).toEqual(["app"]);
        expect(projectListCalls).toBe(0);
        expect(probedPaths).toEqual([]);
        expect(bindingReadCount).toBe(1);
      }).pipe(Effect.provide(launchLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "plans native projects in TaskFolders.plan without listing projects or probing unrelated bound roots, including when remote-workspace.json is absent",
  () =>
    Effect.gen(function* () {
      const baseFs = yield* FileSystem.FileSystem;
      const p = yield* Path.Path;
      const baseDir = yield* baseFs.realPath(
        yield* baseFs.makeTempDirectoryScoped({
          prefix: "zxcz-native-plan-no-remote-scan-",
          directory: NodeOS.tmpdir(),
        }),
      );
      const stateDir = p.join(baseDir, "userdata");
      const nativeProjectId = ProjectId.make("proj-native-only");
      const nativeRoot = p.join(baseDir, "native-repo");
      const unrelatedRetiredId = ProjectId.make("proj-unrelated-retired");
      const unrelatedRetiredRoot = p.join(baseDir, "unresponsive-mount-retired");
      yield* baseFs.makeDirectory(stateDir, { recursive: true });
      yield* baseFs.makeDirectory(p.join(nativeRoot, "service", ".git"), { recursive: true });

      const guardFs = FileSystem.makeNoop({
        ...baseFs,
        exists: (target) =>
          target.startsWith(unrelatedRetiredRoot)
            ? Effect.die(`must not probe unrelated retired root: ${target}`)
            : baseFs.exists(target),
        readLink: (target) =>
          target.startsWith(unrelatedRetiredRoot)
            ? Effect.die(`must not readLink unrelated retired root: ${target}`)
            : baseFs.readLink(target),
        realPath: (target) =>
          target.startsWith(unrelatedRetiredRoot)
            ? Effect.die(`must not realPath unrelated retired root: ${target}`)
            : baseFs.realPath(target),
        stat: (target) =>
          target.startsWith(unrelatedRetiredRoot)
            ? Effect.die(`must not stat unrelated retired root: ${target}`)
            : baseFs.stat(target),
      });

      const nativeRow = {
        projectId: nativeProjectId,
        title: "native",
        hasCustomTitle: false,
        workspaceRoot: nativeRoot,
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        autoPull: false,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        trackedFolders: [],
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-12-15T00:00:00Z" as never,
        updatedAt: "2026-12-15T00:00:00Z" as never,
        deletedAt: null,
      };
      const projectStoreLayer = Layer.mock(ProjectStore.ProjectStoreV2)({
        list: () => Effect.die("TaskFolders.plan must not list all projects"),
        get: (id) =>
          Effect.succeed(id === nativeProjectId ? Option.some(nativeRow) : Option.none()),
      });
      const taskFoldersLayer = TaskFolders.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            ManagedPolicy.layerTest(),
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              hasCommit: () => Effect.succeed(true),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(TaskFolderStore.TaskFolderStore)({}),
            Layer.mock(VcsProcess.VcsProcess)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(LayoutCommandApprovals.LayoutCommandApprovals)({}),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), projectStoreLayer).pipe(
            Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, guardFs)),
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(NodeCrypto.layer),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const taskFolders = yield* TaskFolders.TaskFolders;

        // 1. Native planning succeeds cleanly when remote-workspace.json is absent.
        const absentPlan = yield* taskFolders.plan({ projectId: nativeProjectId });
        expect(absentPlan).not.toBeNull();
        expect(absentPlan!.repositories.map((repo) => repo.name)).toEqual(["service"]);

        // 2. Native planning succeeds without listing projects or probing unrelated bound/retired roots.
        yield* baseFs.writeFileString(
          p.join(stateDir, remoteWorkspaceBindingFile),
          JSON.stringify({
            projects: {
              [unrelatedRetiredId]: "agent:cloudnium-seattle:seattle-dev",
            },
          }),
        );
        const withUnrelatedBindingPlan = yield* taskFolders.plan({ projectId: nativeProjectId });
        expect(withUnrelatedBindingPlan).not.toBeNull();
        expect(withUnrelatedBindingPlan!.repositories.map((repo) => repo.name)).toEqual([
          "service",
        ]);

        // 3. Corrupt/malformed remote-workspace.json fails closed with TaskFolderError.
        yield* baseFs.writeFileString(
          p.join(stateDir, remoteWorkspaceBindingFile),
          "{not-valid-json",
        );
        const corruptErr = yield* Effect.flip(taskFolders.plan({ projectId: nativeProjectId }));
        expect(corruptErr._tag).toBe("TaskFolderError");
        expect(corruptErr.operation).toBe("plan");
        expect(corruptErr.message).toMatch(/remote workspace configuration/i);
      }).pipe(Effect.provide(taskFoldersLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "rejects remote-project worktree removal before probing the local filesystem for .git",
  () =>
    Effect.gen(function* () {
      const env = yield* setupRemoteEnv();
      const baseFs = yield* FileSystem.FileSystem;
      const p = yield* Path.Path;
      const nativeDir = p.join(env.baseDir, "native-wt");
      yield* baseFs.makeDirectory(nativeDir, { recursive: true });

      const fsCalls: Array<{ readonly op: string; readonly target: string }> = [];
      const track =
        <A extends ReadonlyArray<unknown>, R>(op: string, fn: (target: string, ...rest: A) => R) =>
        (target: string, ...rest: A): R => {
          fsCalls.push({ op, target });
          return fn(target, ...rest);
        };
      const spyingFs: FileSystem.FileSystem = {
        ...baseFs,
        exists: track("exists", baseFs.exists),
        lstat: track("lstat", baseFs.lstat),
        stat: track("stat", baseFs.stat),
        realPath: track("realPath", baseFs.realPath),
        readLink: track("readLink", baseFs.readLink),
        readDirectory: track("readDirectory", baseFs.readDirectory),
        readFileString: track("readFileString", baseFs.readFileString),
      };
      const spyingEnvLayer = Layer.merge(
        env.envLayer,
        Layer.succeed(FileSystem.FileSystem, spyingFs),
      );
      const workflowLayer = GitWorkflowService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              get: () => Effect.die("must not invoke local VCS registry"),
              resolve: () => Effect.die("must not invoke local VCS registry"),
              detect: () => Effect.die("must not invoke local VCS registry"),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              removeWorktree: () => Effect.die("must not invoke git.removeWorktree"),
            }),
            Layer.mock(GitManager.GitManager)({}),
          ),
        ),
        Layer.provideMerge(spyingEnvLayer),
      );
      const gitProbeCalls = () =>
        fsCalls.filter(
          (call) => p.basename(call.target) === ".git" || call.target.includes(".git"),
        );

      // 1. GitWorkflowService.removeWorktree rejects placeholder paths with zero local FS calls.
      yield* Effect.gen(function* () {
        const wf = yield* GitWorkflowService.GitWorkflowService;
        for (const input of [
          { cwd: env.placeholder, path: nativeDir },
          { cwd: nativeDir, path: env.placeholder },
          { cwd: env.placeholder, path: "wt-sub" },
        ]) {
          fsCalls.length = 0;
          const err = yield* Effect.flip(wf.removeWorktree(input));
          expect(err._tag).toBe("GitCommandError");
          expect(err.detail).toContain("remote");
          expect(fsCalls).toEqual([]);
        }
        // Retired (non-placeholder) remote project rejects before any .git probing.
        for (const input of [
          { cwd: env.retiredRoot, path: nativeDir },
          { cwd: nativeDir, path: env.retiredRoot },
        ]) {
          fsCalls.length = 0;
          const err = yield* Effect.flip(wf.removeWorktree(input));
          expect(err._tag).toBe("GitCommandError");
          expect(gitProbeCalls()).toEqual([]);
        }
      }).pipe(Effect.provide(workflowLayer));

      // 2. removeLinkedWorktree rejects remote placeholder paths with zero FS calls and retired roots before .git probing.
      yield* Effect.gen(function* () {
        for (const input of [
          { cwd: env.placeholder, worktreePath: nativeDir },
          { cwd: nativeDir, worktreePath: env.placeholder },
        ]) {
          fsCalls.length = 0;
          const err = yield* Effect.flip(
            removeLinkedWorktree({
              operation: "test.removeLinkedWorktree",
              cwd: input.cwd,
              worktreePath: input.worktreePath,
              force: false,
              execute: () => Effect.die("must not execute git"),
              run: () => Effect.die("must not run git"),
            }),
          );
          expect(err._tag).toBe("GitCommandError");
          expect(err.detail).toContain("remote");
          expect(fsCalls).toEqual([]);
        }
        fsCalls.length = 0;
        const retiredErr = yield* Effect.flip(
          removeLinkedWorktree({
            operation: "test.removeLinkedWorktree",
            cwd: env.retiredRoot,
            worktreePath: nativeDir,
            force: false,
            execute: () => Effect.die("must not execute git"),
            run: () => Effect.die("must not run git"),
          }),
        );
        expect(retiredErr._tag).toBe("GitCommandError");
        expect(gitProbeCalls()).toEqual([]);
      }).pipe(Effect.provide(spyingEnvLayer));

      // 3. GitVcsDriverCore.removeWorktree rejects placeholder and retired remote projects before probing .git.
      yield* Effect.gen(function* () {
        const driver = yield* makeGitVcsDriverCore();
        fsCalls.length = 0;
        const placeholderErr = yield* Effect.flip(
          driver.removeWorktree({ cwd: env.placeholder, path: nativeDir }),
        );
        expect(placeholderErr._tag).toBe("GitCommandError");
        expect(fsCalls).toEqual([]);

        fsCalls.length = 0;
        const retiredErr = yield* Effect.flip(
          driver.removeWorktree({ cwd: env.retiredRoot, path: nativeDir }),
        );
        expect(retiredErr._tag).toBe("GitCommandError");
        expect(gitProbeCalls()).toEqual([]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            spyingEnvLayer,
            Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
              spawn: () => Effect.die("must not spawn git"),
            }),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
