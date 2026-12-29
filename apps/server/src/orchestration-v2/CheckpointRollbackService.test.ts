import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProviderDriverKind,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  CheckpointScopeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { withTurnStartReservation, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import { resolveCodexRollbackTurnCount } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import * as RemoteGitAdapter from "../workspace/RemoteGitAdapter.ts";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";

const unrelatedProject = Option.some({
  workspaceRoot: "/nonexistent/t3-rollback-project",
} as never);
const layerCheckpointRollbackService = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      layerNoTaskFolders,
      Layer.mock(ServerConfig.ServerConfig)({ worktreesDir: "/synthetic-worktrees" } as never),
      ServerSettings.layerTest(),
      Layer.mock(GitWorkflow.GitWorkflowService)({}),
      Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeed(unrelatedProject) }),
    ),
  ),
);

it.effect.each(["initial", "waiting"])(
  "rejects a non-ready checkpoint from %s before opening a session or restoring files",
  (state) => {
    const threadId = ThreadId.make("thread:rollback-non-ready");
    const providerThreadId = ProviderThreadId.make("provider-thread:rollback-non-ready");
    const providerSessionId = ProviderSessionId.make("provider-session:rollback-non-ready");
    const checkpointId = CheckpointId.make("checkpoint:rollback-non-ready");
    const scopeId = CheckpointScopeId.make("checkpoint-scope:rollback-non-ready");
    const providerInstanceId = ProviderInstanceId.make("provider_rollback_non_ready");
    const restore = vi.fn(() => Effect.die("checkpoint restore must not run"));
    const open = vi.fn(() => Effect.die("provider session open must not run"));
    const resolveRuntimePolicy = vi.fn(() => Effect.die("runtime policy resolution must not run"));
    const readEntered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    let projection = {
      thread: {
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "test-model" },
        deletedAt: null,
      },
      providerThread: { id: providerThreadId, providerSessionId, providerInstanceId },
      checkpoint: {
        id: checkpointId,
        scopeId,
        status: state === "waiting" ? "ready" : "stale",
        appRunOrdinal: 0,
      },
      scope: { id: scopeId, cwd: process.cwd() },
    } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
    const getThread = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThread"]>(() =>
      Deferred.succeed(readEntered, undefined).pipe(Effect.as(projection.thread)),
    );
    const getCheckpointRollbackContext = vi.fn(() => Effect.succeed(projection));
    const testLayer = layerCheckpointRollbackService.pipe(
      Layer.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          Layer.mock(CheckpointService.CheckpointServiceV2)({
            restore,
            discardRepositorySnapshots: () => Effect.void,
          }),
          Layer.mock(EventSink.EventSinkV2)({}),
          IdAllocator.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread,
            getCheckpointRollbackContext,
            getRestoreIsolationThreads: () => Effect.succeed({ threads: [], peers: [] }),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: resolveRuntimePolicy }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const holder =
        state === "waiting"
          ? yield* withWorkspaceLease(process.cwd(), Deferred.await(release)).pipe(
              Effect.forkChild({ startImmediately: true }),
            )
          : undefined;
      const rollback = yield* service
        .execute({
          threadId,
          providerThreadId,
          checkpointId,
          scopeId,
        })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      if (state === "waiting") {
        yield* Deferred.await(readEntered);
        projection = {
          ...projection,
          checkpoint: { ...projection.checkpoint!, status: "stale" },
        };
        yield* Deferred.succeed(release, undefined);
        if (holder !== undefined) yield* Fiber.join(holder);
      }
      const error = yield* Fiber.join(rollback);

      assert.deepEqual(getThread.mock.calls, [[threadId]]);
      assert.deepEqual(getCheckpointRollbackContext.mock.calls, [
        [
          threadId,
          {
            threadId,
            providerThreadId,
            checkpointId,
            scopeId,
          },
        ],
      ]);
      assert.equal(error.reason, "rollback-target-invalid");
      assert.equal(
        error.message,
        `Rollback target ${checkpointId} for provider thread ${providerThreadId} on thread ${threadId} is incomplete or invalid.`,
      );
      assert.equal(error.cause, undefined);
      assert.equal(resolveRuntimePolicy.mock.calls.length, 0);
      assert.equal(open.mock.calls.length, 0);
      assert.equal(restore.mock.calls.length, 0);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect.each([
  { order: "cleanup-first", restoreFiles: true },
  { order: "rollback-first", restoreFiles: true },
  { order: "cleanup-first", restoreFiles: false, unmanaged: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true },
  { order: "cleanup-first", restoreFiles: false, leavesFolder: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, shared: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, createFails: true },
])("locks rollback with %s", (row) =>
  Effect.gen(function* () {
    const { order, restoreFiles, unmanaged, leavesFolder, shared, createFails } = row;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rollback-" }),
    );
    const worktreesDir = path.join(workspaceRoot, "worktrees");
    const worktreePath = unmanaged
      ? path.join(workspaceRoot, "elsewhere", "feature")
      : path.join(worktreesDir, "repo", "feature");
    yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
    const threadId = ThreadId.make("rollback-worktree");
    const projectId = ProjectId.make("rollback-worktree-project");
    const providerThreadId = ProviderThreadId.make("rollback-worktree-provider-thread");
    const providerSessionId = ProviderSessionId.make("rollback-worktree-provider-session");
    const providerInstanceId = ProviderInstanceId.make("rollback-worktree-provider-instance");
    const checkpointId = CheckpointId.make("rollback-worktree-checkpoint");
    const scopeId = CheckpointScopeId.make("rollback-worktree-scope");
    const branch = "feature/rollback";
    const release = Deferred.makeUnsafe<void>();
    const openEntered = Deferred.makeUnsafe<void>();
    const calls: string[] = [];
    let cleanupEntered = false;
    const providerThread = { id: providerThreadId, providerSessionId, providerInstanceId };
    const projection = {
      thread: {
        id: threadId,
        projectId,
        worktreePath,
        branch,
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "test-model" },
        deletedAt: null,
      },
      providerThread,
      providerSession: undefined,
      checkpoint: { id: checkpointId, scopeId, status: "ready", appRunOrdinal: 0 },
      scope: { id: scopeId, cwd: worktreePath },
      runsToRollback: [],
      targetAttempt: undefined,
      rolledBackAttemptIds: [],
      staleCheckpoints: [],
      rootNodes: [],
      providerTurns: [],
    } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
    const testLayer = CheckpointRollbackService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          NodeServices.layer,
          layerNoTaskFolders,
          Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as never),
          ServerSettings.layerTest(),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: (id) => {
              assert.equal(id, projectId);
              return Effect.succeedSome({ workspaceRoot } as never);
            },
          }),
          Layer.mock(GitWorkflow.GitWorkflowService)({
            pruneWorktrees: (input) =>
              Effect.sync(() => {
                assert.deepEqual(input, { cwd: workspaceRoot });
                calls.push("prune");
              }),
            createWorktree: (input) =>
              Effect.gen(function* () {
                assert.deepEqual(input, {
                  cwd: workspaceRoot,
                  refName: branch,
                  path: worktreePath,
                });
                calls.push("create");
                if (createFails) return yield* Effect.die("the branch is gone");
                yield* fileSystem
                  .makeDirectory(path.join(worktreePath, ".git"), { recursive: true })
                  .pipe(Effect.orDie);
                return {} as never;
              }),
          }),
          Layer.mock(CheckpointService.CheckpointServiceV2)({
            discardRepositorySnapshots: () => Effect.void,
            restore: () =>
              Effect.gen(function* () {
                assert.isTrue(
                  yield* fileSystem.exists(path.join(worktreePath, ".git")).pipe(Effect.orDie),
                );
                calls.push("files");
              }),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: () =>
              Effect.sync(() => {
                calls.push("projection");
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(projection.thread),
            getCheckpointRollbackContext: () => Effect.succeed(projection),
            getRestoreIsolationThreads: () => {
              const sharer = {
                id: ThreadId.make("rollback-worktree-sharer"),
                projectId,
                worktreePath,
                deletedAt: null,
                lineage: { parentThreadId: null, relationshipToParent: null },
              };
              return Effect.succeed({
                threads: shared ? ([sharer] as never) : [],
                peers: shared ? ([sharer] as never) : [],
              });
            },
            getCheckpointContext: () => Effect.succeed({ checkpointScopes: [] } as never),
            getThreadProviderContext: () => Effect.succeed({ providerSessions: [] } as never),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            open: (input) =>
              Effect.gen(function* () {
                assert.equal(input.runtimePolicy.cwd, worktreePath);
                if (!(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie))) {
                  return yield* new ProviderWorkspaceMissingError({
                    threadId,
                    cwd: worktreePath,
                  });
                }
                calls.push("session");
                yield* Deferred.succeed(openEntered, undefined);
                if (order === "rollback-first") yield* Deferred.await(release);
                return {} as never;
              }),
          }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({
            resolve: ({ thread }) => {
              assert.equal(thread.worktreePath, worktreePath);
              return Effect.succeed({ cwd: thread.worktreePath } as never);
            },
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
          // A failed `git worktree remove` can leave the folder without its checkout.
          if (leavesFolder) {
            yield* fileSystem.makeDirectory(worktreePath);
            yield* fileSystem.writeFileString(path.join(worktreePath, "unsaved.txt"), "keep");
          }
          calls.push("cleanup");
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const rollback = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
        .pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") assert.deepEqual(calls, []);
      if (order === "rollback-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "rollback-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "rollback-first") assert.isFalse(cleanupEntered);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      if (unmanaged || shared) {
        const error = yield* Fiber.join(rollback).pipe(Effect.flip);
        assert.equal(error._tag, "CheckpointRollbackExecutionError");
        assert.deepEqual(calls, ["cleanup"]);
        if (shared) {
          assert.equal(error.reason, "shared-workspace");
          assert.isTrue(yield* fileSystem.exists(path.join(worktreePath, "unsaved.txt")));
        }
        return;
      }
      if (createFails) {
        yield* Fiber.join(rollback).pipe(Effect.exit);
        assert.deepEqual(calls, ["cleanup", "prune", "create"]);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktreePath, "unsaved.txt")),
          "keep",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(path.dirname(worktreePath)), ["feature"]);
        return;
      }
      yield* Fiber.join(rollback);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      const rollbackCalls = restoreFiles
        ? ["session", "files", "projection"]
        : ["session", "projection"];
      const recreates = !leavesFolder || restoreFiles;
      assert.deepEqual(
        calls,
        order === "cleanup-first"
          ? ["cleanup", ...(recreates ? ["prune", "create"] : []), ...rollbackCalls]
          : [...rollbackCalls, "cleanup"],
      );
      if (!recreates) {
        assert.isTrue(yield* fileSystem.exists(path.join(worktreePath, "unsaved.txt")));
      }
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { restoreFiles: true, status: "ready" },
  { restoreFiles: false, status: "ready" },
  // A failed capture still pins the conversation.
  { restoreFiles: false, status: "error" },
])(
  "holds turn starts inside the worktree during rollback with restoreFiles $restoreFiles to a $status checkpoint",
  ({ restoreFiles, status }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rollback-reservation-" }),
      );
      const worktreesDir = path.join(workspaceRoot, "worktrees");
      const worktreePath = path.join(worktreesDir, "repo", "feature");
      yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
      const threadId = ThreadId.make("rollback-reservation");
      const providerThreadId = ProviderThreadId.make("rollback-reservation-provider-thread");
      const providerInstanceId = ProviderInstanceId.make("rollback-reservation-provider");
      const checkpointId = CheckpointId.make("rollback-reservation-checkpoint");
      const scopeId = CheckpointScopeId.make("rollback-reservation-scope");
      const release = Deferred.makeUnsafe<void>();
      const openEntered = Deferred.makeUnsafe<void>();
      const restoreEntered = Deferred.makeUnsafe<void>();
      const releaseRestore = Deferred.makeUnsafe<void>();
      const calls: string[] = [];
      const projection = {
        thread: {
          id: threadId,
          projectId: ProjectId.make("rollback-reservation-project"),
          worktreePath,
          branch: "feature/rollback-reservation",
          activeProviderThreadId: providerThreadId,
          modelSelection: { instanceId: providerInstanceId, model: "test-model" },
          deletedAt: null,
        },
        providerThread: {
          id: providerThreadId,
          providerSessionId: ProviderSessionId.make("rollback-reservation-session"),
          providerInstanceId,
        },
        providerSession: undefined,
        checkpoint: { id: checkpointId, scopeId, status, appRunOrdinal: 0 },
        scope: { id: scopeId, cwd: worktreePath },
        runsToRollback: [],
        targetAttempt: undefined,
        rolledBackAttemptIds: [],
        staleCheckpoints: [],
        rootNodes: [],
        providerTurns: [],
      } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
      const testLayer = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ThreadCommandExecutor.layer,
            NodeServices.layer,
            Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as never),
            ServerSettings.layerTest(),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot } as never),
            }),
            layerNoTaskFolders,
            Layer.mock(GitWorkflow.GitWorkflowService)({}),
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              discardRepositorySnapshots: () => Effect.void,
              restore: () =>
                Deferred.succeed(restoreEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseRestore)),
                  Effect.andThen(Effect.sync(() => calls.push("files"))),
                ),
            }),
            Layer.mock(EventSink.EventSinkV2)({ write: () => Effect.succeed([]) }),
            IdAllocator.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed(projection.thread),
              getCheckpointRollbackContext: () => Effect.succeed(projection),
              getRestoreIsolationThreads: () => Effect.succeed({ threads: [], peers: [] }),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              open: () =>
                Deferred.succeed(openEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({} as never),
                ),
            }),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              resolve: () => Effect.succeed({ cwd: worktreePath } as never),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const rollback = yield* service
          .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(openEntered);
        // A synchronous realPath lets the forked start reach the reservation
        // before the next assertion, so "not entered" means "waiting".
        const startTurn = withTurnStartReservation(
          FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
          path,
          path.join(worktreePath, "packages", "app"),
          Effect.sync(() => calls.push("turn start")),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        const turnStart = yield* startTurn;
        if (restoreFiles) {
          assert.deepEqual(calls, []);
          yield* Deferred.succeed(release, undefined);
          // The reservation must still be held while files are being restored,
          // not only while the provider rollback is in flight.
          yield* Deferred.await(restoreEntered);
          const duringRestore = yield* startTurn;
          assert.deepEqual(calls, []);
          yield* Deferred.succeed(releaseRestore, undefined);
          yield* Fiber.join(duringRestore);
        } else {
          // Nothing is rewritten, so the turn start must not wait for the provider.
          yield* Fiber.join(turnStart);
          yield* Deferred.succeed(release, undefined);
        }
        yield* Fiber.join(rollback);
        yield* Fiber.join(turnStart);
        assert.deepEqual(
          calls,
          restoreFiles ? ["files", "turn start", "turn start"] : ["turn start"],
        );
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const seedRollbackHistory = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("rollback-history");
  const providerThreadId = ProviderThreadId.make("rollback-history-provider");
  const providerSessionId = ProviderSessionId.make("rollback-history-session");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "test" };
  const scopeId = CheckpointScopeId.make("rollback-history-root");
  const otherScopeId = CheckpointScopeId.make("rollback-history-child");
  const repositoryScopeId = CheckpointScopeId.make("rollback-history-repository");
  const runId = (ordinal: number) => RunId.make(`rollback-history-run-${ordinal}`);
  const nodeId = (ordinal: number) => NodeId.make(`rollback-history-node-${ordinal}`);
  const attemptId = (ordinal: number) => RunAttemptId.make(`rollback-history-attempt-${ordinal}`);
  const turnId = (ordinal: number) => ProviderTurnId.make(`rollback-history-turn-${ordinal}`);
  const checkpointId = (ordinal: number) =>
    CheckpointId.make(`rollback-history-checkpoint-${ordinal}`);
  type EventInput<Event = OrchestrationV2DomainEvent> = Event extends OrchestrationV2DomainEvent
    ? Omit<Event, "id" | "occurredAt" | "threadId">
    : never;
  let sequence = 0;
  const apply = (event: EventInput) =>
    store.apply({
      ...event,
      id: EventId.make(`rollback-history-event-${sequence++}`),
      threadId,
      occurredAt: now,
    } as OrchestrationV2DomainEvent);
  yield* apply({
    type: "thread.created",
    payload: {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId: ProjectId.make("rollback-history-project"),
      title: "Rollback history",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
      activeProviderThreadId: providerThreadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const providerThread = {
    id: providerThreadId,
    driver,
    providerInstanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: 1,
    lastRunOrdinal: 6,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  yield* apply({ type: "provider-thread.updated", payload: providerThread });
  for (const id of [scopeId, otherScopeId]) {
    yield* apply({
      type: "checkpoint-scope.created",
      payload: {
        id,
        threadId,
        runId: runId(1),
        nodeId: nodeId(1),
        parentScopeId: id === scopeId ? null : scopeId,
        providerThreadId,
        kind: id === scopeId ? "root_run" : "subagent",
        ordinalWithinParent: 0,
        advancesAppRunCount: id === scopeId,
        cwd: process.cwd(),
        createdAt: now,
      },
    });
  }
  const statuses = [
    "completed",
    "completed",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ] as const;
  for (const [index, status] of statuses.entries()) {
    const ordinal = index + 1;
    yield* apply({
      type: "run.created",
      payload: {
        id: runId(ordinal),
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`rollback-history-message-${ordinal}`),
        rootNodeId: nodeId(ordinal),
        activeAttemptId: attemptId(ordinal),
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: checkpointId(ordinal),
        contextHandoffId: null,
      },
    });
    yield* apply({
      type: "node.updated",
      payload: {
        id: nodeId(ordinal),
        threadId,
        runId: runId(ordinal),
        parentNodeId: null,
        rootNodeId: nodeId(ordinal),
        kind: "root_turn",
        status,
        countsForRun: true,
        providerThreadId,
        providerTurnId: turnId(ordinal),
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: scopeId,
        startedAt: now,
        completedAt: now,
      },
    });
    // Rollback must exclude every attempt of discarded runs, including an inactive retry.
    for (const attemptOrdinal of ordinal === 7 ? [6.5, 7] : [ordinal]) {
      yield* apply({
        type: "run-attempt.created",
        runId: runId(ordinal),
        payload: {
          id: attemptId(attemptOrdinal),
          runId: runId(ordinal),
          attemptOrdinal: attemptOrdinal === ordinal ? 2 : 1,
          rootNodeId: nodeId(ordinal),
          providerInstanceId,
          providerThreadId,
          providerTurnId: turnId(attemptOrdinal),
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* apply({
        type: "provider-turn.updated",
        payload: {
          id: turnId(attemptOrdinal),
          providerThreadId,
          nodeId: nodeId(ordinal),
          runAttemptId: attemptId(attemptOrdinal),
          nativeTurnRef: { driver, nativeId: `native-turn-${attemptOrdinal}`, strength: "strong" },
          ordinal: attemptOrdinal * 2,
          status: status === "rolled_back" ? "completed" : status,
          startedAt: now,
          completedAt: now,
        },
      });
    }
  }
  // A continuation shares the target attempt; its first provider turn is no longer the boundary.
  yield* apply({
    type: "provider-turn.updated",
    payload: {
      id: turnId(2.5),
      providerThreadId,
      nodeId: nodeId(2),
      runAttemptId: attemptId(2),
      nativeTurnRef: { driver, nativeId: "native-turn-2-continuation", strength: "strong" },
      ordinal: 5,
      status: "completed",
      startedAt: now,
      completedAt: now,
    },
  });
  for (let ordinal = 0; ordinal <= 8; ordinal++) {
    yield* apply({
      type: "checkpoint.captured",
      payload: {
        id: checkpointId(ordinal),
        threadId,
        scopeId: ordinal === 8 ? otherScopeId : scopeId,
        runId: ordinal === 0 ? null : runId(Math.min(ordinal, 7)),
        nodeId: nodeId(Math.max(1, Math.min(ordinal, 7))),
        parentCheckpointId: null,
        ordinalWithinScope: ordinal,
        appRunOrdinal: ordinal === 0 ? null : ordinal,
        ref: CheckpointRef.make(`refs/t3/rollback-history/${ordinal}`),
        status: ordinal === 7 ? "stale" : "ready",
        files: [],
        capturedAt: now,
      },
    });
  }

  // A tracked repository records only the turns that changed it: runs 2 and 4 here.
  yield* apply({
    type: "checkpoint-scope.created",
    payload: {
      id: repositoryScopeId,
      threadId,
      runId: runId(2),
      nodeId: nodeId(2),
      parentScopeId: scopeId,
      providerThreadId,
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
      cwd: process.cwd(),
      label: "api",
      repositoryPath: process.cwd(),
      createdAt: now,
    },
  });
  for (const ordinal of [2, 4]) {
    yield* apply({
      type: "checkpoint.captured",
      payload: {
        id: CheckpointId.make(`rollback-history-repository-checkpoint-${ordinal}`),
        threadId,
        scopeId: repositoryScopeId,
        runId: runId(ordinal),
        nodeId: nodeId(ordinal),
        parentCheckpointId: null,
        ordinalWithinScope: ordinal,
        appRunOrdinal: null,
        ref: CheckpointRef.make(`refs/t3/rollback-history/repository/${ordinal}`),
        status: "ready",
        files: [],
        capturedAt: now,
      },
    });
  }

  const rollbackCounts: number[] = [];
  const restored: CheckpointId[] = [];
  const deletedRefs: CheckpointId[] = [];
  const discardedRepositoryOrdinals: number[] = [];
  const committed: OrchestrationV2DomainEvent[] = [];
  const serviceLayer = layerCheckpointRollbackService.pipe(
    Layer.provide(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        IdAllocator.layer,
        Layer.mock(CheckpointService.CheckpointServiceV2)({
          restore: ({ targets }) =>
            Effect.sync(() => {
              restored.push(
                ...targets.map((target) => checkpointId(target.checkpoint.ordinalWithinScope)),
              );
            }),
          deleteStaleRefs: ({ checkpoints }) =>
            Effect.sync(() => {
              deletedRefs.push(...checkpoints.map((checkpoint) => checkpoint.id));
            }),
          discardRepositorySnapshots: ({ ordinals }) =>
            Effect.sync(() => {
              discardedRepositoryOrdinals.push(...ordinals);
            }),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          write: ({ events }) =>
            Effect.gen(function* () {
              for (const event of events) yield* store.apply(event);
              committed.push(...events);
              return [];
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new EventSink.EventSinkWriteError({
                    eventCount: events.length,
                    cause,
                  }),
              ),
            ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open: () =>
            Effect.succeed({
              rollbackThread: (input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) =>
                Effect.gen(function* () {
                  rollbackCounts.push(yield* resolveCodexRollbackTurnCount(input));
                  return { providerThread: input.providerThread };
                }),
            } as never),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
      ),
    ),
  );
  const rollback = (ordinal: number, restoreFiles?: boolean) =>
    Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      yield* service.execute({
        threadId,
        providerThreadId,
        scopeId,
        checkpointId: checkpointId(ordinal),
        ...(restoreFiles === undefined ? {} : { restoreFiles }),
      });
    }).pipe(Effect.provide(serviceLayer));

  return {
    store,
    now,
    threadId,
    scopeId,
    runId,
    nodeId,
    checkpointId,
    rollback,
    rollbackCounts,
    restored,
    deletedRefs,
    discardedRepositoryOrdinals,
    repositoryScopeId,
    committed,
  };
});

it.layer(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "rollback history reads",
  (it) => {
    it.effect("rolls back later terminal runs despite obsolete unrelated SQLite payloads", () =>
      Effect.gen(function* () {
        const history = yield* seedRollbackHistory;
        const sql = yield* SqlClient.SqlClient;
        const { threadId, runId, nodeId, checkpointId } = history;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES ('rollback-obsolete-transcript', ${threadId}, ${runId(1)}, ${nodeId(1)},
            NULL, NULL, NULL, 1, 'assistant_message', 'completed', ${DateTime.formatIso(history.now)},
            '{"obsolete":"transcript"}')`;
        yield* sql`UPDATE orchestration_v2_projection_runs
          SET payload_json = '{"obsolete":"run"}' WHERE run_id = ${runId(1)}`;
        yield* sql`UPDATE orchestration_v2_projection_nodes
          SET payload_json = '{"obsolete":"node"}' WHERE node_id = ${nodeId(1)}`;
        yield* sql`UPDATE orchestration_v2_projection_checkpoints
          SET payload_json = json_set(payload_json, '$.files', 'obsolete file summary')
          WHERE checkpoint_id IN (${checkpointId(0)}, ${checkpointId(1)}, ${checkpointId(7)}, ${checkpointId(8)})`;
        assert.equal(
          (yield* Effect.exit(history.store.getThreadProjection(threadId)))._tag,
          "Failure",
        );

        yield* history.rollback(2);

        assert.deepEqual(history.rollbackCounts, [4]);
        assert.deepEqual(history.restored, [checkpointId(2)]);
        assert.sameMembers(history.deletedRefs, [3, 4, 5, 6].map(checkpointId));
        const runs = yield* sql<{ ordinal: number; status: string }>`
          SELECT ordinal, status FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} ORDER BY ordinal`;
        assert.deepEqual(
          runs.map((run) => run.status),
          [
            "completed",
            "completed",
            "rolled_back",
            "rolled_back",
            "rolled_back",
            "rolled_back",
            "rolled_back",
          ],
        );
        const nodes = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} ORDER BY node_id`;
        assert.deepEqual(
          nodes.map((node) => node.status),
          runs.map((run) => run.status),
        );
        const checkpoints = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_v2_projection_checkpoints
          WHERE thread_id = ${threadId} AND scope_id != ${history.repositoryScopeId}
          ORDER BY ordinal_within_scope`;
        assert.deepEqual(
          checkpoints.map((checkpoint) => checkpoint.status),
          ["ready", "ready", "ready", "stale", "stale", "stale", "stale", "stale", "ready"],
        );
        // The repository keeps its state at the target and loses what the discarded runs recorded,
        // including the snapshots that have no record.
        const repositoryCheckpoints = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_v2_projection_checkpoints
          WHERE scope_id = ${history.repositoryScopeId} ORDER BY ordinal_within_scope`;
        assert.deepEqual(
          repositoryCheckpoints.map((checkpoint) => checkpoint.status),
          ["ready", "stale"],
        );
        assert.deepEqual(history.discardedRepositoryOrdinals, [3, 4, 5, 6]);
      }),
    );

    it.effect("rewinds the conversation to a run whose snapshot capture failed", () =>
      Effect.gen(function* () {
        const history = yield* seedRollbackHistory;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_checkpoints
          SET status = 'error', payload_json = json_set(payload_json, '$.status', 'error')
          WHERE checkpoint_id = ${history.checkpointId(2)}`;

        yield* history.rollback(2, false);

        assert.deepEqual(history.rollbackCounts, [4]);
        assert.deepEqual(history.restored, []);
      }),
    );

    it.effect(
      "rewinds stopped runs repeatedly without counting discarded provider turns again",
      () =>
        Effect.gen(function* () {
          const history = yield* seedRollbackHistory;
          yield* history.rollback(5);
          yield* history.rollback(2);
          yield* history.rollback(0);
          yield* history.rollback(0);

          assert.deepEqual(history.rollbackCounts, [1, 3, 3]);
          assert.sameMembers(history.deletedRefs, [1, 2, 3, 4, 5, 6].map(history.checkpointId));
          assert.sameMembers(
            history.committed
              .filter((event) => event.type === "run.updated")
              .map((event) => event.payload.id),
            [1, 2, 3, 4, 5, 6].map(history.runId),
          );
          const records = yield* history.store.getThreadRecords(history.threadId, [
            "runs",
            "nodes",
            "checkpoints",
          ]);
          assert.isTrue(records.runs.every((run) => run.status === "rolled_back"));
          assert.isTrue(records.nodes.every((node) => node.status === "rolled_back"));
          assert.sameMembers(
            records.checkpoints
              .filter((checkpoint) => checkpoint.status === "ready")
              .map((checkpoint) => checkpoint.id),
            [history.checkpointId(0), history.checkpointId(8)],
          );
        }),
    );

    it.effect("skips a pending rollback once the thread is deleted", () =>
      Effect.gen(function* () {
        const history = yield* seedRollbackHistory;
        const thread = yield* history.store.getThread(history.threadId);
        yield* history.store.apply({
          id: EventId.make("rollback-history-deleted"),
          type: "thread.deleted",
          threadId: history.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: history.now,
          payload: { ...thread, deletedAt: history.now, updatedAt: history.now },
        });

        yield* history.rollback(2);

        assert.deepEqual(history.rollbackCounts, []);
        assert.deepEqual(history.restored, []);
        assert.deepEqual(history.committed, []);
      }),
    );

    it.effect("rejects rollback when the thread has an active run", () =>
      Effect.gen(function* () {
        const history = yield* seedRollbackHistory;
        const records = yield* history.store.getThreadRecords(history.threadId, ["runs"]);
        const latestRun = records.runs.at(-1)!;
        yield* history.store.apply({
          id: EventId.make("rollback-history-active-run"),
          type: "run.updated",
          threadId: history.threadId,
          runId: latestRun.id,
          providerInstanceId: latestRun.providerInstanceId,
          occurredAt: history.now,
          payload: { ...latestRun, status: "running", completedAt: null },
        });

        const error = yield* Effect.flip(history.rollback(2));
        assert.equal(error._tag, "CheckpointRollbackExecutionError");
        if (error._tag === "CheckpointRollbackExecutionError") {
          assert.equal(error.reason, "rollback-target-invalid");
        }
        assert.deepEqual(history.rollbackCounts, []);
        assert.deepEqual(history.restored, []);
        assert.deepEqual(history.committed, []);
      }),
    );

    it.effect(
      "re-reads rollback context under thread lock before committing and preserves provider thread identity",
      () =>
        Effect.gen(function* () {
          const history = yield* seedRollbackHistory;
          const records = yield* history.store.getThreadRecords(history.threadId, [
            "providerThreads",
          ]);
          const providerThread = records.providerThreads[0]!;
          const scopeId = history.scopeId;
          const concurrentCheckpointId = CheckpointId.make(
            "rollback-history-concurrent-checkpoint",
          );
          const deletedRefs: CheckpointId[] = [];
          const committed: OrchestrationV2DomainEvent[] = [];
          const serviceLayer = layerCheckpointRollbackService.pipe(
            Layer.provide(
              Layer.mergeAll(
                ThreadCommandExecutor.layer,
                IdAllocator.layer,
                Layer.mock(CheckpointService.CheckpointServiceV2)({
                  restore: () => Effect.void,
                  deleteStaleRefs: ({ checkpoints }) =>
                    Effect.sync(() => {
                      deletedRefs.push(...checkpoints.map((checkpoint) => checkpoint.id));
                    }),
                  discardRepositorySnapshots: () => Effect.void,
                }),
                Layer.mock(EventSink.EventSinkV2)({
                  write: ({ events }) =>
                    Effect.gen(function* () {
                      for (const event of events) yield* history.store.apply(event);
                      committed.push(...events);
                      return [];
                    }).pipe(
                      Effect.mapError(
                        (cause) =>
                          new EventSink.EventSinkWriteError({
                            eventCount: events.length,
                            cause,
                          }),
                      ),
                    ),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  open: () =>
                    Effect.succeed({
                      rollbackThread: (
                        input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput,
                      ) =>
                        Effect.gen(function* () {
                          // Simulate a concurrent checkpoint.capture landing between initial load and the lock.
                          yield* history.store.apply({
                            id: EventId.make("rollback-history-concurrent-capture"),
                            type: "checkpoint.captured",
                            threadId: history.threadId,
                            runId: history.runId(6),
                            nodeId: history.nodeId(6),
                            providerInstanceId: providerThread.providerInstanceId,
                            occurredAt: history.now,
                            payload: {
                              id: concurrentCheckpointId,
                              threadId: history.threadId,
                              scopeId,
                              runId: history.runId(6),
                              nodeId: history.nodeId(6),
                              parentCheckpointId: null,
                              ordinalWithinScope: 9,
                              appRunOrdinal: 6,
                              ref: CheckpointRef.make("refs/t3/rollback-history/concurrent"),
                              status: "ready",
                              files: [],
                              capturedAt: history.now,
                            },
                          });
                          return {
                            providerThread: {
                              ...input.providerThread,
                              id: ProviderThreadId.make("provider-thread:replacement"),
                              createdAt: DateTime.makeUnsafe("2026-09-09T00:00:00.000Z"),
                              nativeThreadRef: {
                                driver: input.providerThread.driver,
                                nativeId: "native-replacement",
                                strength: "strong" as const,
                              },
                            },
                          };
                        }),
                    } as never),
                }),
                Layer.mock(RuntimePolicy.RuntimePolicyV2)({
                  resolve: () => Effect.succeed({} as never),
                }),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
            yield* service.execute({
              threadId: history.threadId,
              providerThreadId: providerThread.id,
              scopeId,
              checkpointId: history.checkpointId(2),
            });
          }).pipe(Effect.provide(serviceLayer));

          const updatedProviderThread = committed.find(
            (event) => event.type === "provider-thread.updated",
          );
          assert.isDefined(updatedProviderThread);
          if (updatedProviderThread?.type === "provider-thread.updated") {
            assert.equal(updatedProviderThread.payload.id, providerThread.id);
            assert.deepEqual(updatedProviderThread.payload.createdAt, providerThread.createdAt);
            assert.equal(
              updatedProviderThread.payload.nativeThreadRef?.nativeId,
              "native-replacement",
            );
          }
          assert.include(deletedRefs, concurrentCheckpointId);
          assert.isTrue(
            committed.some(
              (event) =>
                event.type === "checkpoint.captured" &&
                event.payload.id === concurrentCheckpointId &&
                event.payload.status === "stale",
            ),
          );
        }),
    );

    it.effect.each(["provider-changed", "deleted"] as const)(
      "stops before committing or deleting refs when the thread changes under lock (%s)",
      (race) =>
        Effect.gen(function* () {
          const history = yield* seedRollbackHistory;
          const records = yield* history.store.getThreadRecords(history.threadId, [
            "providerThreads",
          ]);
          const providerThread = records.providerThreads[0]!;
          const scopeId = history.scopeId;
          const deletedRefs: CheckpointId[] = [];
          const discardedOrdinals: number[] = [];
          const committed: OrchestrationV2DomainEvent[] = [];
          const serviceLayer = layerCheckpointRollbackService.pipe(
            Layer.provide(
              Layer.mergeAll(
                ThreadCommandExecutor.layer,
                IdAllocator.layer,
                Layer.mock(CheckpointService.CheckpointServiceV2)({
                  restore: () => Effect.void,
                  deleteStaleRefs: ({ checkpoints }) =>
                    Effect.sync(() => {
                      deletedRefs.push(...checkpoints.map((checkpoint) => checkpoint.id));
                    }),
                  discardRepositorySnapshots: ({ ordinals }) =>
                    Effect.sync(() => {
                      discardedOrdinals.push(...ordinals);
                    }),
                }),
                Layer.mock(EventSink.EventSinkV2)({
                  write: ({ events }) =>
                    Effect.sync(() => {
                      committed.push(...events);
                      return [];
                    }),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  open: () =>
                    Effect.succeed({
                      rollbackThread: (
                        input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput,
                      ) =>
                        Effect.gen(function* () {
                          const thread = yield* history.store.getThread(history.threadId);
                          if (race === "deleted") {
                            yield* history.store.apply({
                              id: EventId.make("rollback-race-deleted"),
                              type: "thread.deleted",
                              threadId: history.threadId,
                              providerInstanceId: thread.providerInstanceId,
                              occurredAt: history.now,
                              payload: {
                                ...thread,
                                deletedAt: history.now,
                                updatedAt: history.now,
                              },
                            });
                          } else {
                            yield* history.store.apply({
                              id: EventId.make("rollback-race-provider-changed"),
                              type: "thread.metadata-updated",
                              threadId: history.threadId,
                              providerInstanceId: thread.providerInstanceId,
                              occurredAt: history.now,
                              payload: {
                                ...thread,
                                activeProviderThreadId: ProviderThreadId.make(
                                  "provider-thread:switched",
                                ),
                                updatedAt: history.now,
                              },
                            });
                          }
                          return { providerThread: input.providerThread };
                        }),
                    } as never),
                }),
                Layer.mock(RuntimePolicy.RuntimePolicyV2)({
                  resolve: () => Effect.succeed({} as never),
                }),
              ),
            ),
          );

          const result = yield* Effect.gen(function* () {
            const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
            return yield* service.execute({
              threadId: history.threadId,
              providerThreadId: providerThread.id,
              scopeId,
              checkpointId: history.checkpointId(2),
            });
          }).pipe(Effect.provide(serviceLayer), Effect.exit);

          if (race === "deleted") {
            assert.equal(result._tag, "Success");
          } else {
            assert.equal(result._tag, "Failure");
            if (result._tag === "Failure") {
              const failure = result.cause.reasons.find(
                (reason): reason is Extract<typeof reason, { readonly _tag: "Fail" }> =>
                  reason._tag === "Fail",
              )?.error;
              assert.equal(failure?._tag, "CheckpointRollbackExecutionError");
              if (failure?._tag === "CheckpointRollbackExecutionError") {
                assert.equal(failure.reason, "active-provider-changed");
              }
            }
          }
          assert.deepEqual(committed, []);
          assert.deepEqual(deletedRefs, []);
          assert.deepEqual(discardedOrdinals, []);
        }),
    );
  },
);

it.effect(
  "negotiates remote_checkpoints via RemoteCheckpointRollbackHooks before mutating provider session and never falls back to local restore",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const p = yield* Path.Path;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-cp-rb-remote-" }),
      );
      const stateDir = p.join(baseDir, "userdata");
      const secretsDir = p.join(stateDir, "secrets");
      const projectId = ProjectId.make("proj_rb_remote");
      const placeholder = p.join(baseDir, ".zxcz-remote", projectId);
      yield* fs.makeDirectory(placeholder, { recursive: true });
      yield* fs.chmod(placeholder, 0o555);
      yield* fs.makeDirectory(secretsDir, { recursive: true });
      const tokenFile = p.join(secretsDir, `workspace-${projectId}.token`);
      yield* fs.writeFileString(tokenFile, "tok_rb_secret\n");
      yield* fs.chmod(tokenFile, 0o600);
      const binding: RemoteBinding.RemoteBinding = {
        workspaceKind: "remote",
        backend: "mcp",
        mcpEndpoint: "http://127.0.0.1:18443/mcp",
        remoteProject: "agent:seattle:rbdemo",
        runnerId: "seattle",
        access: "write",
      };
      yield* fs.writeFileString(
        p.join(stateDir, remoteWorkspaceBindingFile),
        JSON.stringify({ projects: { [projectId]: binding } }),
      );

      const now = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread-rb-remote");
      const providerThreadId = ProviderThreadId.make("pt-rb-remote");
      const scopeId = CheckpointScopeId.make("scope-rb-remote");
      const cpId = CheckpointId.make("cp-rb-1");
      const staleCpId = CheckpointId.make("cp-rb-2");
      const routes = new RemoteBinding.RemoteRoutes();
      const releaseWriteLock = routes.bind(threadId, binding, {
        handle: async () => ({}),
        close: () => {},
        hasPendingStopWork: () => false,
      });

      let rollbackThreadCalls = 0;
      let localRestoreCalls = 0;
      const remoteRpcCalls: string[] = [];

      const makeTransport = (remoteCheckpoints: boolean): typeof fetch =>
        (async (_input: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
          };
          const jsonResp = (result: unknown) =>
            new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }), {
              status: 200,
              headers: { "content-type": "application/json", "mcp-session-id": "sess-rb" },
            });
          if (body.method === "initialize") {
            return jsonResp({
              protocolVersion: "2025-03-26",
              capabilities: {
                experimental: {
                  zxcz: {
                    surface: "zxcz-v1",
                    current_admission_seq: 1,
                    supported_tools: ["read_files", "get_git_status"],
                    git_snapshot: true,
                    multi_repo: false,
                    ...(remoteCheckpoints ? { remote_checkpoints: true } : {}),
                  },
                },
              },
            });
          }
          if (body.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (body.method?.startsWith("zxcz/")) {
            remoteRpcCalls.push(body.method);
            if (body.method === "zxcz/restore_checkpoint") {
              return jsonResp({
                success: true,
                output: {
                  project: body.params?.project,
                  turn_id: body.params?.turn_id,
                  restored: true,
                },
                error: null,
              });
            }
          }
          return jsonResp({});
        }) as typeof fetch;

      const runWithTransport = (remoteCheckpoints: boolean, restoreFiles = true) => {
        const hooks = CheckpointRollbackService.makeRemoteCheckpointRollbackHooks(routes, {
          transport: makeTransport(remoteCheckpoints),
          enableSessionPool: false,
        });
        const baseServiceLayer = CheckpointRollbackService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerConfig.ServerConfig, {
                stateDir,
                secretsDir,
              } as unknown as ServerConfig.ServerConfig["Service"]),
              Layer.succeed(CheckpointRollbackService.RemoteCheckpointRollbackHooks, hooks),
              Layer.mock(CheckpointService.CheckpointServiceV2)({
                restore: () => {
                  localRestoreCalls += 1;
                  return Effect.void;
                },
                deleteStaleRefs: () => Effect.void,
                discardRepositorySnapshots: () => Effect.void,
                repositoryScopesIfReadable: () => Effect.succeed([]),
              }),
              Layer.mock(GitWorkflow.GitWorkflowService)({}),
              Layer.mock(EventSink.EventSinkV2)({ write: () => Effect.succeed([]) }),
              Layer.mock(IdAllocator.IdAllocatorV2)({
                allocate: { event: () => Effect.succeed("evt-rb" as never) },
              } as never),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread: () =>
                  Effect.succeed({
                    id: threadId,
                    projectId,
                    worktreePath: null,
                    branch: null,
                    deletedAt: null,
                  } as never),
                getCheckpointRollbackContext: () =>
                  Effect.succeed({
                    thread: {
                      id: threadId,
                      projectId,
                      worktreePath: null,
                      branch: null,
                      deletedAt: null,
                      activeProviderThreadId: providerThreadId,
                      providerInstanceId: "inst-1",
                      modelSelection: { instanceId: "inst-1", provider: "codex", model: "m" },
                    },
                    hasActiveRun: false,
                    providerThread: {
                      id: providerThreadId,
                      providerSessionId: "sess-1",
                      providerInstanceId: "inst-1",
                      driver: "codex",
                      createdAt: now,
                    },
                    checkpoint: {
                      id: cpId,
                      scopeId,
                      status: "ready",
                      appRunOrdinal: 0,
                      ordinalWithinScope: 0,
                      runId: null,
                    },
                    scope: { id: scopeId, repositoryPath: null, cwd: placeholder },
                    targetAttempt: undefined,
                    providerTurns: [],
                    rolledBackAttemptIds: [],
                    runsToRollback: [
                      { id: "run-1", ordinal: 1, rootNodeId: null, providerInstanceId: "inst-1" },
                    ],
                    rootNodes: [],
                    staleCheckpoints: [
                      {
                        id: staleCpId,
                        scopeId,
                        status: "ready",
                        runId: "run-1",
                        nodeId: "node-1",
                      },
                    ],
                  } as never),
              }),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                open: () =>
                  Effect.succeed({
                    rollbackThread: ({ providerThread }: { providerThread: unknown }) => {
                      rollbackThreadCalls += 1;
                      return Effect.succeed({ providerThread });
                    },
                  } as never),
              }),
              Layer.mock(RuntimePolicy.RuntimePolicyV2)({
                resolve: () => Effect.succeed({} as never),
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () =>
                  Effect.succeedSome({ id: projectId, workspaceRoot: placeholder } as never),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({} as never),
              layerNoTaskFolders,
              Layer.mock(ThreadCommandExecutor.ThreadCommandExecutor)({
                withLock: <A, E, R>(_id: ThreadId, eff: Effect.Effect<A, E, R>) => eff,
              }),
            ),
          ),
        );
        return Effect.gen(function* () {
          const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
          return yield* service.execute({
            threadId,
            providerThreadId,
            scopeId,
            checkpointId: cpId,
            restoreFiles,
          });
        }).pipe(Effect.provide(baseServiceLayer));
      };

      // Release initial lock so rollback itself acquires & holds the exclusive write lock on an idle thread.
      releaseWriteLock();

      // 0. Another thread holding the write lock rejects rollback BEFORE calling rollbackThread.
      const otherHolderRelease = routes.bind(ThreadId.make("thread-other-writer"), binding, {
        handle: async () => ({}),
        close: () => {},
        hasPendingStopWork: () => false,
      });
      const lockedErr = yield* Effect.flip(runWithTransport(true));
      assert.equal(
        CheckpointRollbackService.rollbackFailureClientMessage(lockedErr),
        RemoteGitAdapter.REMOTE_ROLLBACK_WRITE_LOCK_REQUIRED_MESSAGE,
      );
      assert.equal(rollbackThreadCalls, 0);
      otherHolderRelease();

      // 1. Legacy runner fails closed BEFORE calling rollbackThread or local restore.
      const legacyErr = yield* Effect.flip(runWithTransport(false));
      assert.equal(
        CheckpointRollbackService.rollbackFailureClientMessage(legacyErr),
        RemoteGitAdapter.REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE,
      );
      assert.equal(rollbackThreadCalls, 0);
      assert.equal(localRestoreCalls, 0);

      // 2. Capable runner executes top-level zxcz/restore_checkpoint (without project-wide delete_checkpoints)
      //    and releases its exclusive write lock afterward.
      yield* runWithTransport(true);
      assert.equal(rollbackThreadCalls, 1);
      assert.equal(localRestoreCalls, 0);
      assert.deepEqual(remoteRpcCalls, ["zxcz/restore_checkpoint"]);
      // Write lock must be released after rollback finishes.
      const postRollbackRelease = routes.bind(threadId, binding, {
        handle: async () => ({}),
        close: () => {},
        hasPendingStopWork: () => false,
      });
      postRollbackRelease();

      // 3. Conversation-only rewind (restoreFiles: false) does not invoke remote checkpoint RPCs.
      yield* runWithTransport(true, false);
      assert.equal(rollbackThreadCalls, 2);
      assert.deepEqual(remoteRpcCalls, ["zxcz/restore_checkpoint"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
