import { it as effectIt } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CheckpointRollbackService from "../orchestration-v2/CheckpointRollbackService.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CommandPolicy from "../orchestration-v2/CommandPolicy.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderSwitchService from "../orchestration-v2/ProviderSwitchService.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../orchestration-v2/ProviderTurnStartService.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { RemoteRoutes, type RemoteBinding } from "./RemoteBinding.ts";
import type { RemoteWorkspaceProxy } from "./RemotePolicy.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";

const binding: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:stop-persist",
  runnerId: "seattle",
  access: "write",
};

const isRemoteWorkspaceStopError = Schema.is(ProviderTurnControlService.RemoteWorkspaceStopError);

function makeStubProxy(state: {
  confirmed: boolean;
  pending: boolean;
  stopCalls?: number;
}): RemoteWorkspaceProxy {
  return {
    handle: async () => ({ content: [] }),
    close: () => {},
    hasPendingStopWork: () => state.pending,
    stopJobs: async () => {
      state.stopCalls = (state.stopCalls ?? 0) + 1;
      if (state.confirmed) {
        state.pending = false;
        return {
          attempted: true,
          confirmed: true,
          stoppedJobIds: ["wc_job_timeout"],
        };
      }
      return {
        attempted: true,
        confirmed: false,
        stoppedJobIds: [],
        detail: "Remote runner timed out before confirming terminal state.",
      };
    },
  };
}

function makeOrchestratorTestLayer(
  routes: RemoteRoutes,
  dbLayer:
    | typeof SqlitePersistence.layerMemory
    | Layer.Layer<SqlClient.SqlClient> = SqlitePersistence.layerMemory,
  faults?: {
    readonly shouldFailGetThreadRecords?: () => boolean;
    readonly shouldFailRemoteStopWrite?: () => boolean;
  },
  sessionOverrides?: Partial<ProviderSessionManager.ProviderSessionManagerV2Shape>,
) {
  const instanceId = ProviderInstanceId.make("codex");
  const adapter = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("unused"),
  } as ProviderAdapter.ProviderAdapterV2["Service"];
  const rawStoresLayer = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(dbLayer));
  const faultProjectionLayer =
    faults?.shouldFailGetThreadRecords === undefined
      ? Layer.empty
      : Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const base = yield* ProjectionStore.ProjectionStoreV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...base,
              getThreadRecords: ((threadId, tables, options) =>
                faults.shouldFailGetThreadRecords?.()
                  ? Effect.fail(
                      new ProjectionStore.ProjectionStoreReadError({
                        threadId,
                        cause: new Error("simulated transient projection read failure"),
                      }),
                    )
                  : base.getThreadRecords(
                      threadId,
                      tables,
                      options,
                    )) as typeof base.getThreadRecords,
            });
          }),
        ).pipe(Layer.provide(rawStoresLayer));
  const storesLayer =
    faults?.shouldFailGetThreadRecords === undefined
      ? rawStoresLayer
      : Layer.merge(rawStoresLayer, faultProjectionLayer);
  const rawEventSinkLayer = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(rawStoresLayer, dbLayer, ThreadViewers.layer)),
  );
  const eventSinkLayer =
    faults?.shouldFailRemoteStopWrite === undefined
      ? rawEventSinkLayer
      : Layer.effect(
          EventSink.EventSinkV2,
          Effect.gen(function* () {
            const base = yield* EventSink.EventSinkV2;
            return EventSink.EventSinkV2.of({
              ...base,
              write: (input) =>
                input.events.some((event) => event.type === "thread.remote-stop-updated") &&
                faults.shouldFailRemoteStopWrite?.()
                  ? Effect.fail(
                      new EventSink.EventSinkWriteError({
                        eventCount: input.events.length,
                        cause: new Error("simulated transient eventSink write failure"),
                      }),
                    )
                  : base.write(input),
            });
          }),
        ).pipe(Layer.provide(rawEventSinkLayer));
  const sessionsLayer = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
    remoteRoutes: routes,
    get: () => Effect.succeedNone,
    isLive: () => Effect.succeed(false),
    ...sessionOverrides,
  });
  const settingsLayer = ServerSettings.layerTest();
  const orchestratorLayer = Orchestrator.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        CommandPolicy.layer,
        storesLayer,
        eventSinkLayer,
        IdAllocator.layer,
        ProviderAdapterRegistry.layerFromAdapters([adapter]).pipe(
          Layer.provide(McpProviderSessions.layer),
        ),
        Layer.mock(CheckpointService.CheckpointServiceV2)({
          prepareRootRunScope: (input) =>
            Effect.succeed({
              id: CheckpointScopeId.make(`scope:${input.runId}`),
              threadId: input.threadId,
              runId: input.runId,
              nodeId: input.rootNodeId,
              parentScopeId: null,
              providerThreadId: input.providerThreadId,
              kind: "root_run",
              ordinalWithinParent: 0,
              advancesAppRunCount: true,
              cwd: input.cwd,
              createdAt: input.createdAt,
            }),
        }),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        sessionsLayer,
        Layer.mock(ProviderSwitchService.ProviderSwitchServiceV2)({}),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: (input) =>
            Effect.succeed({
              runtimeMode: input.thread.runtimeMode,
              interactionMode: input.thread.interactionMode,
              cwd: input.thread.worktreePath ?? "/tmp/remote-stop-persist-test",
            }),
        }),
        settingsLayer,
        Layer.mock(TaskFolderStore.TaskFolderStore)({}),
        Layer.mock(ThreadForkService.ThreadForkServiceV2)({}),
      ),
    ),
  );
  const threadManagementLayer = ThreadManagementService.layer.pipe(
    Layer.provide(Layer.mergeAll(orchestratorLayer, sessionsLayer, settingsLayer, storesLayer)),
  );
  const turnControlLayer = ProviderTurnControlService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(eventSinkLayer, McpAppModelContext.layerEmpty, storesLayer, sessionsLayer),
    ),
  );
  const workerLayer = EffectWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        storesLayer,
        EffectWorker.layerExecutor.pipe(
          Layer.provide(
            Layer.mergeAll(
              sessionsLayer,
              Layer.mock(RunFinalizationService.RunFinalizationService)({}),
              Layer.mock(ResourceCleanupService.ResourceCleanupService)({}),
              Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
              turnControlLayer,
              Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({}),
              Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
              Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
              ThreadCommandExecutor.layer,
              threadManagementLayer,
              storesLayer,
              Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
              settingsLayer,
            ),
          ),
        ),
      ),
    ),
  );
  const recoveryLayer = ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(Layer.mergeAll(storesLayer, eventSinkLayer, IdAllocator.layer, settingsLayer)),
  );
  return Layer.mergeAll(
    orchestratorLayer,
    threadManagementLayer,
    workerLayer,
    recoveryLayer,
    storesLayer,
    eventSinkLayer,
    sessionsLayer,
    dbLayer,
  );
}

effectIt.effect(
  "persists three-state remote stop lifecycle, does not mark timed-out outbox succeeded, and confirms/releases on replay",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const testLayer = makeOrchestratorTestLayer(routes);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const projectId = ProjectId.make("project:remote-stop-timeout");
        const threadId = ThreadId.make("thread:remote-stop-timeout");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:timeout"),
          threadId,
          projectId,
          title: "Timeout stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:timeout"),
          threadId,
          messageId: MessageId.make("msg:send:timeout"),
          text: "run remote job",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const proxyState = { confirmed: false, pending: true };
        const release = routes.bind(threadId, binding, makeStubProxy(proxyState), run.id);
        release();

        const stopCommandId = CommandId.make("cmd:stop:timeout");
        const stopResult = yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId,
        });

        // Commit transaction records state 1: stop_accepted.
        const acceptedEvent = stopResult.storedEvents.find(
          ({ event }) => event.type === "thread.remote-stop-updated",
        );
        expect(acceptedEvent?.event.type).toBe("thread.remote-stop-updated");
        if (acceptedEvent?.event.type === "thread.remote-stop-updated") {
          expect(acceptedEvent.event.payload?.state).toBe("stop_accepted");
          expect(acceptedEvent.event.payload?.writerLockHolderThreadId).toBe(threadId);
        }

        // Timed-out runner persists state 3: remote_state_unknown and keeps outbox pending (not succeeded).
        const effectId = `effect:${stopCommandId}:remote-workspace.stop`;
        const effectAfterTimeout = Option.getOrUndefined(yield* outbox.get(effectId));
        expect(effectAfterTimeout?.status).toBe("pending");
        expect(effectAfterTimeout?.attemptCount).toBe(1);
        expect(routes.hasUnconfirmedStop(threadId)).toBe(true);
        expect(routes.getWriterLockHolder(threadId)).toBe(threadId);

        const projectionAfterTimeout = yield* orchestrator.getThreadProjection(threadId);
        expect(projectionAfterTimeout.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projectionAfterTimeout.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(projectionAfterTimeout.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(
          threadId,
        );
        expect(projectionAfterTimeout.thread.remoteStopStatus?.runId).toBe(run.id);
        const shellAfterTimeout = yield* projections.getThreadShell(threadId);
        expect(shellAfterTimeout?.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(shellAfterTimeout?.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);

        expect(() =>
          routes.bind(
            ThreadId.make("thread:other-writer"),
            binding,
            makeStubProxy({ confirmed: true, pending: false }),
          ),
        ).toThrow(/busy/i);

        // Once the runner recovers and confirms terminal state, replaying the stop confirms and releases.
        proxyState.confirmed = true;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId,
        });

        const effectAfterRetry = Option.getOrUndefined(yield* outbox.get(effectId));
        expect(effectAfterRetry?.status).toBe("succeeded");
        expect(routes.hasUnconfirmedStop(threadId)).toBe(false);
        expect(routes.getWriterLockHolder(threadId)).toBeNull();

        const projectionAfterRetry = yield* orchestrator.getThreadProjection(threadId);
        expect(projectionAfterRetry.thread.remoteStopStatus?.state).toBe(
          "remote_terminal_confirmed",
        );
        expect(projectionAfterRetry.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(projectionAfterRetry.thread.remoteStopStatus?.writerLockHolderThreadId).toBeNull();
        const shellAfterRetry = yield* projections.getThreadShell(threadId);
        expect(shellAfterRetry?.remoteStopStatus?.state).toBe("remote_terminal_confirmed");

        const nextRelease = routes.bind(
          ThreadId.make("thread:other-writer"),
          binding,
          makeStubProxy({ confirmed: true, pending: false }),
        );
        nextRelease();
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "bounds automatic worker retries, transitions to needsAttention + failed outbox, and still allows later manual recovery",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const testLayer = makeOrchestratorTestLayer(routes);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:remote-stop-bounded");
        const threadId = ThreadId.make("thread:remote-stop-bounded");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:bounded"),
          threadId,
          projectId,
          title: "Bounded stop retries",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:bounded"),
          threadId,
          messageId: MessageId.make("msg:send:bounded"),
          text: "run remote job",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const proxyState = { confirmed: false, pending: true, stopCalls: 0 };
        const release = routes.bind(threadId, binding, makeStubProxy(proxyState), run.id);
        release();

        const stopCommandId = CommandId.make("cmd:stop:bounded");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId,
        });
        const effectId = `effect:${stopCommandId}:remote-workspace.stop`;
        expect(Option.getOrUndefined(yield* outbox.get(effectId))?.status).toBe("pending");
        expect(proxyState.stopCalls).toBe(1);

        // Drain the remaining 4 bounded worker retries (attempts 2..5) with backoff.
        for (let attempt = 2; attempt <= 5; attempt += 1) {
          yield* TestClock.adjust("35 seconds");
          expect(yield* worker.runOnce()).toBe(true);
          expect(proxyState.stopCalls).toBe(attempt);
          const row = Option.getOrUndefined(yield* outbox.get(effectId));
          expect(row?.attemptCount).toBe(attempt);
          expect(row?.status).toBe(attempt < 5 ? "pending" : "failed");
        }

        // Bounded: no further automatic worker attempts once failed.
        yield* TestClock.adjust("1 minute");
        expect(yield* worker.runOnce()).toBe(false);
        expect(proxyState.stopCalls).toBe(5);

        const needsAttentionProjection = yield* orchestrator.getThreadProjection(threadId);
        expect(needsAttentionProjection.thread.remoteStopStatus?.state).toBe(
          "remote_state_unknown",
        );
        expect(needsAttentionProjection.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(needsAttentionProjection.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(
          threadId,
        );

        // A later manual replay can still reclaim the failed effect, confirm, and release the lock.
        proxyState.confirmed = true;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId,
        });
        expect(Option.getOrUndefined(yield* outbox.get(effectId))?.status).toBe("succeeded");
        expect(routes.hasUnconfirmedStop(threadId)).toBe(false);
        const recoveredProjection = yield* orchestrator.getThreadProjection(threadId);
        expect(recoveredProjection.thread.remoteStopStatus?.state).toBe(
          "remote_terminal_confirmed",
        );
        expect(recoveredProjection.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(recoveredProjection.thread.remoteStopStatus?.writerLockHolderThreadId).toBeNull();
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "reports remote_state_unknown with writer lock holder from forceStopThread and confirms on retry",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const testLayer = makeOrchestratorTestLayer(routes);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projectId = ProjectId.make("project:remote-force-stop");
        const threadId = ThreadId.make("thread:remote-force-stop");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:force"),
          threadId,
          projectId,
          title: "Force stop remote",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:force"),
          threadId,
          messageId: MessageId.make("msg:send:force"),
          text: "run remote job",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const proxyState = { confirmed: false, pending: true };
        const release = routes.bind(threadId, binding, makeStubProxy(proxyState), run.id);
        release();

        const firstResult = yield* threads.forceStopThread({ threadId, runId: run.id });
        expect(firstResult.outcome).toBe("remote_state_unknown");
        expect(firstResult.remoteStop?.state).toBe("remote_state_unknown");
        expect(firstResult.remoteStop?.needsAttention).toBe(true);
        expect(firstResult.remoteStop?.writerLockHolderThreadId).toBe(threadId);
        expect(firstResult.remoteStop?.runId).toBe(run.id);

        const projAfterFirst = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterFirst.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterFirst.thread.remoteStopStatus?.needsAttention).toBe(true);

        // Retrying forceStopThread once the runner confirms releases the lock and updates state.
        proxyState.confirmed = true;
        const retryResult = yield* threads.forceStopThread({ threadId, runId: run.id });
        expect(retryResult.outcome).toBe("released");
        expect(retryResult.remoteStop?.state).toBe("remote_terminal_confirmed");
        expect(retryResult.remoteStop?.needsAttention).toBe(false);
        expect(retryResult.remoteStop?.writerLockHolderThreadId).toBeNull();
        expect(routes.hasUnconfirmedStop(threadId)).toBe(false);

        const projAfterRetry = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterRetry.thread.remoteStopStatus?.state).toBe("remote_terminal_confirmed");
        expect(projAfterRetry.thread.remoteStopStatus?.writerLockHolderThreadId).toBeNull();
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "propagates projection read and warning write failures from executeCommittedRemoteWorkspaceStop",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const threadId = ThreadId.make("thread:remote-stop-proj-fail");
      const proxyState = { confirmed: false, pending: true };
      const release = routes.bind(threadId, binding, makeStubProxy(proxyState));
      release();

      const failingReadProjections = {
        getThreadRecords: () =>
          Effect.fail(
            new ProjectionStore.ProjectionStoreReadError({
              threadId,
              cause: new Error("simulated sqlite read failure"),
            }),
          ),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
      const okEventSink = {
        write: () => Effect.succeed([]),
      } as unknown as EventSink.EventSinkV2["Service"];

      const readExit = yield* Effect.exit(
        ProviderTurnControlService.executeCommittedRemoteWorkspaceStop({
          remoteRoutes: routes,
          projections: failingReadProjections,
          eventSink: okEventSink,
          threadId,
        }),
      );
      expect(Exit.isFailure(readExit)).toBe(true);
      if (Exit.isFailure(readExit)) {
        const squashed = Cause.squash(readExit.cause);
        expect(isRemoteWorkspaceStopError(squashed)).toBe(true);
        if (isRemoteWorkspaceStopError(squashed)) {
          expect(squashed.reason).toBe("persistence");
        }
      }

      const okProjections = {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { id: threadId, remoteStopStatus: null },
            runs: [],
            turnItems: [],
          }),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
      const failingEventSink = {
        write: () =>
          Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: 1,
              cause: new Error("simulated eventSink write failure"),
            }),
          ),
      } as unknown as EventSink.EventSinkV2["Service"];

      const writeExit = yield* Effect.exit(
        ProviderTurnControlService.executeCommittedRemoteWorkspaceStop({
          remoteRoutes: routes,
          projections: okProjections,
          eventSink: failingEventSink,
          threadId,
        }),
      );
      expect(Exit.isFailure(writeExit)).toBe(true);
      if (Exit.isFailure(writeExit)) {
        const squashed = Cause.squash(writeExit.cause);
        expect(isRemoteWorkspaceStopError(squashed)).toBe(true);
        if (isRemoteWorkspaceStopError(squashed)) {
          expect(squashed.reason).toBe("persistence");
        }
      }

      // Final worker settlement (attempt 5): a transient write or projection-read failure on the
      // last attempt must NOT mark the outbox row failed while needsAttention is still false.
      for (const finalFailureKind of [
        "write",
        "read-then-confirm",
        "confirm-then-write",
      ] as const) {
        const workerRoutes = new RemoteRoutes();
        let failReadOnce = false;
        let failWriteOnce = false;
        const workerTestLayer = makeOrchestratorTestLayer(
          workerRoutes,
          SqlitePersistence.layerMemory,
          {
            shouldFailGetThreadRecords: () => {
              if (!failReadOnce) return false;
              failReadOnce = false;
              return true;
            },
            shouldFailRemoteStopWrite: () => {
              if (!failWriteOnce) return false;
              failWriteOnce = false;
              return true;
            },
          },
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const projectId = ProjectId.make(`project:final-persist:${finalFailureKind}`);
          const workerThreadId = ThreadId.make(`thread:final-persist:${finalFailureKind}`);
          const instanceId = ProviderInstanceId.make("codex");
          const modelSelection = { instanceId, model: "gpt-5.1-codex" };

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd:create:final:${finalFailureKind}`),
            threadId: workerThreadId,
            projectId,
            title: "Final worker persistence failure",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:send:final:${finalFailureKind}`),
            threadId: workerThreadId,
            messageId: MessageId.make(`msg:send:final:${finalFailureKind}`),
            text: "run remote job",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const run = (yield* orchestrator.getThreadProjection(workerThreadId)).runs.at(-1)!;
          const workerProxyState = { confirmed: false, pending: true, stopCalls: 0 };
          const workerRelease = workerRoutes.bind(
            workerThreadId,
            binding,
            makeStubProxy(workerProxyState),
            run.id,
          );
          workerRelease();

          const stopCommandId = CommandId.make(`cmd:stop:final:${finalFailureKind}`);
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: stopCommandId,
            threadId: workerThreadId,
          });
          const effectId = `effect:${stopCommandId}:remote-workspace.stop`;

          // Attempts 2..4 time out normally, persisting needsAttention=false while retries remain.
          for (let attempt = 2; attempt <= 4; attempt += 1) {
            yield* TestClock.adjust("35 seconds");
            expect(yield* worker.runOnce()).toBe(true);
            expect(Option.getOrUndefined(yield* outbox.get(effectId))?.status).toBe("pending");
          }
          const beforeFinal = yield* orchestrator.getThreadProjection(workerThreadId);
          expect(beforeFinal.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
          expect(beforeFinal.thread.remoteStopStatus?.needsAttention).toBe(false);

          // Attempt 5 hits a transient persistence error before terminal status is durable.
          if (finalFailureKind === "write") {
            failWriteOnce = true;
          } else if (finalFailureKind === "confirm-then-write") {
            workerProxyState.confirmed = true;
            failWriteOnce = true;
          } else {
            failReadOnce = true;
          }
          yield* TestClock.adjust("35 seconds");
          expect(yield* worker.runOnce()).toBe(true);
          const afterTransientFailure = Option.getOrUndefined(yield* outbox.get(effectId));
          expect(afterTransientFailure?.attemptCount).toBe(5);
          expect(afterTransientFailure?.status).toBe("pending");
          if (finalFailureKind !== "confirm-then-write") {
            expect(workerRoutes.getWriterLockHolder(workerThreadId)).toBe(workerThreadId);
          }

          // Attempt 6 runs once storage recovers: either persists needsAttention=true and fails the
          // outbox row, or confirms/releases and marks the outbox row succeeded.
          if (finalFailureKind === "read-then-confirm") {
            workerProxyState.confirmed = true;
          }
          yield* TestClock.adjust("35 seconds");
          expect(yield* worker.runOnce()).toBe(true);
          const afterRecovery = Option.getOrUndefined(yield* outbox.get(effectId));
          expect(afterRecovery?.attemptCount).toBe(6);
          const finalProj = yield* orchestrator.getThreadProjection(workerThreadId);
          if (finalFailureKind === "write") {
            expect(afterRecovery?.status).toBe("failed");
            expect(finalProj.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
            expect(finalProj.thread.remoteStopStatus?.needsAttention).toBe(true);
            expect(finalProj.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(
              workerThreadId,
            );
            yield* TestClock.adjust("1 minute");
            expect(yield* worker.runOnce()).toBe(false);
          } else {
            expect(afterRecovery?.status).toBe("succeeded");
            expect(finalProj.thread.remoteStopStatus?.state).toBe("remote_terminal_confirmed");
            expect(finalProj.thread.remoteStopStatus?.needsAttention).toBe(false);
            expect(finalProj.thread.remoteStopStatus?.writerLockHolderThreadId).toBeNull();
            expect(workerRoutes.getWriterLockHolder(workerThreadId)).toBeNull();
          }
        }).pipe(Effect.provide(workerTestLayer));
      }
    }),
);

effectIt.effect(
  "reconciles stop_accepted and unconfirmed remote stops to needsAttention across startup recovery, replay, and forceStopThread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sharedDbLayer = Layer.succeed(SqlClient.SqlClient, sql);
      const projectId = ProjectId.make("project:remote-stop-restart");
      const threadId = ThreadId.make("thread:remote-stop-restart");
      const acceptedThreadId = ThreadId.make("thread:remote-stop-accepted-restart");
      const cancelledThreadId = ThreadId.make("thread:remote-stop-cancelled-replay");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      const stopCommandId = CommandId.make("cmd:stop:restart");
      const effectId = `effect:${stopCommandId}:remote-workspace.stop`;
      const acceptedStopCommandId = CommandId.make("cmd:stop:accepted-restart");
      const acceptedEffectId = `effect:${acceptedStopCommandId}:remote-workspace.stop`;
      const cancelledStopCommandId = CommandId.make("cmd:stop:cancelled-replay");
      const cancelledEffectId = `effect:${cancelledStopCommandId}:remote-workspace.stop`;

      // Process 1:
      // - threadId: first stop attempt times out (remote_state_unknown, needsAttention=false, pending backoff outbox row).
      // - acceptedThreadId: crashes right after enqueue while stop_accepted (needsAttention=false) and outbox row is running.
      // - cancelledThreadId: simulates an already-cancelled outbox row whose replay must still reconcile.
      const routesBeforeRestart = new RemoteRoutes();
      const { runId, acceptedRunId } = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        for (const id of [threadId, acceptedThreadId, cancelledThreadId]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd:create:${id}`),
            threadId: id,
            projectId,
            title: `Restart stop ${id}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`msg:send:${id}`),
            text: "run remote job",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        }
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const release = routesBeforeRestart.bind(
          threadId,
          binding,
          makeStubProxy({ confirmed: false, pending: true }),
          run.id,
        );
        release();

        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId,
        });
        expect(Option.getOrUndefined(yield* outbox.get(effectId))?.status).toBe("pending");
        const proj = yield* orchestrator.getThreadProjection(threadId);
        expect(proj.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(proj.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(proj.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);

        const acceptedBinding: RemoteBinding = {
          ...binding,
          remoteProject: "agent:seattle:stop-accepted-restart",
        };
        const acceptedRun = (yield* orchestrator.getThreadProjection(acceptedThreadId)).runs.at(
          -1,
        )!;
        const enteredAcceptedStop = yield* Deferred.make<void>();
        const releaseAccepted = routesBeforeRestart.bind(
          acceptedThreadId,
          acceptedBinding,
          {
            handle: async () => ({ content: [] }),
            close: () => {},
            hasPendingStopWork: () => true,
            stopJobs: async () => {
              Deferred.doneUnsafe(enteredAcceptedStop, Exit.void);
              return await new Promise<never>(() => {});
            },
          },
          acceptedRun.id,
        );
        releaseAccepted();
        const acceptedStopFiber = yield* orchestrator
          .dispatch({
            type: "thread.stop",
            commandId: acceptedStopCommandId,
            threadId: acceptedThreadId,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(enteredAcceptedStop);
        // Simulate abrupt process crash while inline settlement holds the running lease:
        // leave the SQLite row in status='running' and projection in state='stop_accepted'.
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'running', lease_owner = 'crashed-inline'
          WHERE effect_id = ${acceptedEffectId}
        `;
        const acceptedProjBeforeCrash = yield* orchestrator.getThreadProjection(acceptedThreadId);
        expect(acceptedProjBeforeCrash.thread.remoteStopStatus?.state).toBe("stop_accepted");
        expect(acceptedProjBeforeCrash.thread.remoteStopStatus?.needsAttention).toBe(false);
        yield* Fiber.interrupt(acceptedStopFiber);
        // Restore running status after Fiber.interrupt's inline lease release so startup sees a crashed running row.
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'running', lease_owner = 'crashed-inline'
          WHERE effect_id = ${acceptedEffectId}
        `;

        const cancelledBinding: RemoteBinding = {
          ...binding,
          remoteProject: "agent:seattle:stop-cancelled-replay",
        };
        const cancelledRun = (yield* orchestrator.getThreadProjection(cancelledThreadId)).runs.at(
          -1,
        )!;
        const releaseCancelled = routesBeforeRestart.bind(
          cancelledThreadId,
          cancelledBinding,
          makeStubProxy({ confirmed: false, pending: true }),
          cancelledRun.id,
        );
        releaseCancelled();
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: cancelledStopCommandId,
          threadId: cancelledThreadId,
        });
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'cancelled', lease_owner = NULL
          WHERE effect_id = ${cancelledEffectId}
        `;

        return { runId: run.id, acceptedRunId: acceptedRun.id };
      }).pipe(Effect.provide(makeOrchestratorTestLayer(routesBeforeRestart, sharedDbLayer)));

      // Process 2: run real startup reconciliation (ProviderRuntimeRecoveryService.recover, including
      // reconcileAfterProcessLoss) against fresh in-memory RemoteRoutes and the same SQLite database.
      const routesAfterRestart = new RemoteRoutes();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;

        // Even before startup recovery runs, replaying an already-cancelled row must reconcile instead of skipping.
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: cancelledStopCommandId,
          threadId: cancelledThreadId,
        });
        expect(Option.getOrUndefined(yield* outbox.get(cancelledEffectId))?.status).toBe("failed");
        const cancelledProj = yield* orchestrator.getThreadProjection(cancelledThreadId);
        expect(cancelledProj.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(cancelledProj.thread.remoteStopStatus?.needsAttention).toBe(true);

        const summary = yield* recovery.recover;
        expect(summary.requeuedEffects).toBeGreaterThanOrEqual(1);

        // Startup reconciliation must NOT cancel remote-workspace.stop rows, and must immediately
        // transition both stop_accepted and needsAttention=false stops to durable needsAttention=true.
        expect(Option.getOrUndefined(yield* outbox.get(effectId))?.status).toBe("pending");
        expect(Option.getOrUndefined(yield* outbox.get(acceptedEffectId))?.status).toBe("pending");

        const projAfterRecover = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterRecover.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterRecover.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterRecover.thread.remoteStopStatus?.runId).toBe(runId);
        expect(projAfterRecover.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);
        expect(
          (yield* projections.getThreadShell(threadId))?.remoteStopStatus?.needsAttention,
        ).toBe(true);

        const acceptedAfterRecover = yield* orchestrator.getThreadProjection(acceptedThreadId);
        expect(acceptedAfterRecover.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(acceptedAfterRecover.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(acceptedAfterRecover.thread.remoteStopStatus?.runId).toBe(acceptedRunId);
        expect(acceptedAfterRecover.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(
          acceptedThreadId,
        );

        // Draining recovery effects immediately transitions both outbox rows to failed without waiting on pre-crash backoff.
        while (yield* worker.runRecoveryOnce) {
          // drain all claimable recovery effects
        }
        expect(Option.getOrUndefined(yield* outbox.get(effectId))?.status).toBe("failed");
        expect(Option.getOrUndefined(yield* outbox.get(acceptedEffectId))?.status).toBe("failed");

        // Replaying the surviving outbox row must NOT mark it succeeded or remote_terminal_confirmed.
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId,
        });
        const effectAfterReplay = Option.getOrUndefined(yield* outbox.get(effectId));
        expect(effectAfterReplay?.status).not.toBe("succeeded");
        expect(effectAfterReplay?.status).toBe("failed");

        const projAfterReplay = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterReplay.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterReplay.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterReplay.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);

        // Force stop against fresh routes must also preserve remote_state_unknown + needsAttention.
        const forceStopResult = yield* threads.forceStopThread({ threadId, runId });
        expect(forceStopResult.outcome).toBe("remote_state_unknown");
        expect(forceStopResult.remoteStop?.state).toBe("remote_state_unknown");
        expect(forceStopResult.remoteStop?.needsAttention).toBe(true);
        expect(forceStopResult.remoteStop?.writerLockHolderThreadId).toBe(threadId);

        const projAfterForceStop = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterForceStop.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterForceStop.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterForceStop.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);
      }).pipe(Effect.provide(makeOrchestratorTestLayer(routesAfterRestart, sharedDbLayer)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

effectIt.effect(
  "preserves stop_accepted in committed projection when idle thread.stop cancels uncancelled limitRecovery",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const testLayer = makeOrchestratorTestLayer(routes);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("project:remote-stop-limit-recovery");
        const threadId = ThreadId.make("thread:remote-stop-limit-recovery");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };
        const now = yield* DateTime.now;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:limit"),
          threadId,
          projectId,
          title: "Limit recovery stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:limit"),
          threadId,
          messageId: MessageId.make("msg:send:limit"),
          text: "run remote job",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        // Settle the run first so the next thread.stop takes the idle thread.stop path.
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop:settle-run"),
          threadId,
        });
        // Arm an uncancelled limitRecovery on the thread so holdStoppedThread cancels it.
        const currentThread = yield* projections.getThread(threadId);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:arm-limit-recovery"),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: now,
              payload: {
                ...currentThread,
                limitRecovery: {
                  runId: run.id,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 10 })),
                  autoResume: true,
                },
                updatedAt: now,
              },
            },
          ],
        });
        const armedProjection = yield* orchestrator.getThreadProjection(threadId);
        expect(armedProjection.thread.limitRecovery?.cancelled).not.toBe(true);

        // Bind a pending remote job and pause stopJobs so the test fiber can inspect the
        // committed SQLite projection before inline settlement writes the stop outcome.
        const enteredStop = yield* Deferred.make<void>();
        let releaseStop!: () => void;
        const stopGate = new Promise<void>((resolve) => {
          releaseStop = resolve;
        });
        const observingProxy: RemoteWorkspaceProxy = {
          handle: async () => ({ content: [] }),
          close: () => {},
          hasPendingStopWork: () => true,
          stopJobs: async () => {
            Deferred.doneUnsafe(enteredStop, Exit.void);
            await stopGate;
            return {
              attempted: true,
              confirmed: false,
              stoppedJobIds: [],
              detail: "Remote runner timed out before confirming terminal state.",
            };
          },
        };
        const release = routes.bind(threadId, binding, observingProxy, run.id);
        release();

        const stopping = yield* orchestrator
          .dispatch({
            type: "thread.stop",
            commandId: CommandId.make("cmd:stop:idle-with-limit"),
            threadId,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(enteredStop);
        const committed = yield* projections.getThread(threadId);
        releaseStop();
        yield* Fiber.join(stopping);

        expect(committed.limitRecovery?.cancelled).toBe(true);
        expect(committed.remoteStopStatus?.state).toBe("stop_accepted");
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "preserves remote_state_unknown + needsAttention for a legacy pending outbox row with no remoteStopStatus across restart, while settling superseded legacy stops",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const testLayer = makeOrchestratorTestLayer(routes);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:remote-stop-legacy");
        const threadId = ThreadId.make("thread:remote-stop-legacy");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:legacy"),
          threadId,
          projectId,
          title: "Legacy upgrade stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:legacy-a"),
          threadId,
          messageId: MessageId.make("msg:send:legacy-a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runA = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        expect((yield* orchestrator.getThreadProjection(threadId)).thread.remoteStopStatus).toBe(
          undefined,
        );

        // Simulate a pre-upgrade pending remote-workspace.stop outbox row (no remoteStopStatus persisted,
        // and fresh RemoteRoutes has no route entry).
        const legacyCmdId = CommandId.make("cmd:legacy-stop-a");
        const legacyEffectId = `effect:${legacyCmdId}:remote-workspace.stop`;
        yield* outbox.enqueue([
          {
            id: legacyEffectId,
            commandId: legacyCmdId,
            threadId,
            request: {
              type: "remote-workspace.stop",
              targetRunId: runA.id,
              routeOwnerRunId: runA.id,
              warnRunId: runA.id,
            },
          },
        ]);

        // Cancel the initial provider-turn.start effect so the worker claims the legacy stop next.
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "test setup",
        });

        expect(yield* worker.runOnce()).toBe(true);
        const legacyRow = Option.getOrUndefined(yield* outbox.get(legacyEffectId));
        expect(legacyRow?.status).not.toBe("succeeded");
        expect(legacyRow?.status).toBe("failed");

        const projAfterLegacy = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterLegacy.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterLegacy.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterLegacy.thread.remoteStopStatus?.runId).toBe(runA.id);

        // A separate thread where a newer run B superseded a legacy run A stop without remoteStopStatus
        // should still settle cleanly as superseded.
        const threadSuperseded = ThreadId.make("thread:remote-stop-legacy-superseded");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:legacy-sup"),
          threadId: threadSuperseded,
          projectId,
          title: "Legacy superseded stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:legacy-sup-a"),
          threadId: threadSuperseded,
          messageId: MessageId.make("msg:send:legacy-sup-a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const supRunA = (yield* orchestrator.getThreadProjection(threadSuperseded)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop:legacy-sup-a"),
          threadId: threadSuperseded,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:legacy-sup-b"),
          threadId: threadSuperseded,
          messageId: MessageId.make("msg:send:legacy-sup-b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* outbox.cancelUnsettled({
          threadId: threadSuperseded,
          effectTypes: ["provider-turn.start"],
          reason: "test setup",
        });
        const supCmdId = CommandId.make("cmd:legacy-sup-stop-a");
        const supEffectId = `effect:${supCmdId}:remote-workspace.stop`;
        yield* outbox.enqueue([
          {
            id: supEffectId,
            commandId: supCmdId,
            threadId: threadSuperseded,
            request: {
              type: "remote-workspace.stop",
              targetRunId: supRunA.id,
              routeOwnerRunId: supRunA.id,
            },
          },
        ]);
        expect(yield* worker.runOnce()).toBe(true);
        expect(Option.getOrUndefined(yield* outbox.get(supEffectId))?.status).toBe("succeeded");
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "records run B (not prior confirmed run A) on unconfirmed forceStopThread and preserves unknown across restart",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sharedDbLayer = Layer.succeed(SqlClient.SqlClient, sql);
      const projectId = ProjectId.make("project:remote-force-consecutive");
      const threadId = ThreadId.make("thread:remote-force-consecutive");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };

      // Process 1: Run A force-stops cleanly (confirmed), then Run B force-stops with a timed-out runner.
      const routesBeforeRestart = new RemoteRoutes();
      const runBId = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:consec"),
          threadId,
          projectId,
          title: "Consecutive runs force stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:consec-a"),
          threadId,
          messageId: MessageId.make("msg:send:consec-a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runA = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const releaseA = routesBeforeRestart.bind(
          threadId,
          binding,
          makeStubProxy({ confirmed: true, pending: true }),
          runA.id,
        );
        releaseA();

        const forceStopA = yield* threads.forceStopThread({ threadId, runId: runA.id });
        expect(forceStopA.outcome).toBe("released");
        expect(forceStopA.remoteStop?.state).toBe("remote_terminal_confirmed");
        expect(forceStopA.remoteStop?.runId).toBe(runA.id);

        // Start Run B on the same thread and bind a timing-out remote job.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:consec-b"),
          threadId,
          messageId: MessageId.make("msg:send:consec-b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runB = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        expect(runB.id).not.toBe(runA.id);
        const releaseB = routesBeforeRestart.bind(
          threadId,
          binding,
          makeStubProxy({ confirmed: false, pending: true }),
          runB.id,
        );
        releaseB();

        const forceStopB = yield* threads.forceStopThread({ threadId, runId: runB.id });
        expect(forceStopB.outcome).toBe("remote_state_unknown");
        expect(forceStopB.remoteStop?.state).toBe("remote_state_unknown");
        expect(forceStopB.remoteStop?.needsAttention).toBe(true);
        expect(forceStopB.remoteStop?.runId).toBe(runB.id);
        expect(forceStopB.remoteStop?.writerLockHolderThreadId).toBe(threadId);

        const projAfterB = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterB.thread.remoteStopStatus?.runId).toBe(runB.id);
        return runB.id;
      }).pipe(Effect.provide(makeOrchestratorTestLayer(routesBeforeRestart, sharedDbLayer)));

      // Process 2: fresh RemoteRoutes after restart must keep Run B unknown, never reporting released.
      const routesAfterRestart = new RemoteRoutes();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;

        const forceStopAfterRestart = yield* threads.forceStopThread({ threadId, runId: runBId });
        expect(forceStopAfterRestart.outcome).toBe("remote_state_unknown");
        expect(forceStopAfterRestart.remoteStop?.state).toBe("remote_state_unknown");
        expect(forceStopAfterRestart.remoteStop?.needsAttention).toBe(true);
        expect(forceStopAfterRestart.remoteStop?.runId).toBe(runBId);
        expect(forceStopAfterRestart.remoteStop?.writerLockHolderThreadId).toBe(threadId);

        const projAfterRestart = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterRestart.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterRestart.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterRestart.thread.remoteStopStatus?.runId).toBe(runBId);
      }).pipe(Effect.provide(makeOrchestratorTestLayer(routesAfterRestart, sharedDbLayer)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

effectIt.effect(
  "fences and confirms a matching live active route whose last job finishes between enqueue and execution",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const testLayer = makeOrchestratorTestLayer(routes);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const projectId = ProjectId.make("project:active-route-settled-race");
        const threadId = ThreadId.make("thread:active-route-settled-race");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:active-settled"),
          threadId,
          projectId,
          title: "Active route last job finished before stop execution",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:active-settled"),
          threadId,
          messageId: MessageId.make("msg:send:active-settled"),
          text: "run short remote job",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;

        // Pending during Orchestrator commit decision, then finishes before executeCommittedRemoteWorkspaceStop runs,
        // while the live active route lease is still open.
        let pendingChecks = 0;
        let fenced = false;
        let stopCalls = 0;
        const activeProxy: RemoteWorkspaceProxy = {
          handle: async () => ({ content: [] }),
          close: () => {},
          fenceStop: () => {
            fenced = true;
          },
          hasPendingStopWork: () => {
            pendingChecks += 1;
            return pendingChecks === 1;
          },
          stopJobs: async () => {
            stopCalls += 1;
            return {
              attempted: false,
              confirmed: true,
              stoppedJobIds: [],
            };
          },
        };
        const release = routes.bind(threadId, binding, activeProxy, run.id);

        const stopCommandId = CommandId.make("cmd:stop:active-settled");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId,
        });

        const effectId = `effect:${stopCommandId}:remote-workspace.stop`;
        const settledEffect = Option.getOrUndefined(yield* outbox.get(effectId));
        expect(fenced).toBe(true);
        expect(routes.get(threadId)).toBeNull();
        expect(stopCalls).toBe(1);
        expect(settledEffect?.status).toBe("succeeded");

        const proj = yield* orchestrator.getThreadProjection(threadId);
        expect(proj.thread.remoteStopStatus?.state).toBe("remote_terminal_confirmed");
        expect(proj.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(proj.thread.remoteStopStatus?.runId).toBe(run.id);

        release();
        expect(routes.getWriterLockHolder(threadId)).toBeNull();
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "keeps idle interrupt receipt recoverable when unconfirmed remote stop status write fails and persists unknown on replay",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      let remainingWriteFailures = 0;
      const testLayer = makeOrchestratorTestLayer(routes, SqlitePersistence.layerMemory, {
        shouldFailRemoteStopWrite: () => {
          if (remainingWriteFailures <= 0) return false;
          remainingWriteFailures -= 1;
          return true;
        },
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const projectId = ProjectId.make("project:idle-stop-write-fail");
        const threadId = ThreadId.make("thread:idle-stop-write-fail");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:idle-write-fail"),
          threadId,
          projectId,
          title: "Idle interrupt status write failure",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:idle-write-fail"),
          threadId,
          messageId: MessageId.make("msg:send:idle-write-fail"),
          text: "run remote job",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        // Settle the run first so subsequent interruptThread exercises the idle remote stop paths.
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:stop:settle-before-idle"),
          threadId,
        });

        const proxyState = { confirmed: false, pending: true, stopCalls: 0 };
        const release = routes.bind(threadId, binding, makeStubProxy(proxyState), run.id);
        release();

        // Fail both the initial idle status write and the first reserved-receipt replay status write,
        // verifying both idle interrupt paths keep the receipt recoverable until unknown status is durable.
        remainingWriteFailures = 2;
        const idleStopCmdId = CommandId.make("cmd:idle-interrupt:write-fail");

        const firstExit = yield* Effect.exit(
          threads.interruptThread({
            projectId,
            commandId: idleStopCmdId,
            threadId,
            runId: run.id,
          }),
        );
        expect(Exit.isFailure(firstExit)).toBe(true);
        expect(proxyState.stopCalls).toBe(1);
        expect(routes.getWriterLockHolder(threadId)).toBe(threadId);
        expect(
          (yield* orchestrator.getThreadProjection(threadId)).thread.remoteStopStatus,
        ).toBeUndefined();
        const receiptAfterFirst = Option.getOrUndefined(
          yield* receipts.getByCommandId(idleStopCmdId),
        );
        expect(
          CommandReceiptStore.isIdlePendingRemoteStopError(receiptAfterFirst?.error ?? null),
        ).toBe(true);

        const secondExit = yield* Effect.exit(
          threads.interruptThread({
            projectId,
            commandId: idleStopCmdId,
            threadId,
            runId: run.id,
          }),
        );
        expect(Exit.isFailure(secondExit)).toBe(true);
        expect(proxyState.stopCalls).toBe(2);
        expect(
          (yield* orchestrator.getThreadProjection(threadId)).thread.remoteStopStatus,
        ).toBeUndefined();
        const receiptAfterSecond = Option.getOrUndefined(
          yield* receipts.getByCommandId(idleStopCmdId),
        );
        expect(
          CommandReceiptStore.isIdlePendingRemoteStopError(receiptAfterSecond?.error ?? null),
        ).toBe(true);

        // Storage recovers on third replay while runner still times out: unknown status is now durable
        // and the rejected receipt finalizes.
        const thirdExit = yield* Effect.exit(
          threads.interruptThread({
            projectId,
            commandId: idleStopCmdId,
            threadId,
            runId: run.id,
          }),
        );
        expect(Exit.isFailure(thirdExit)).toBe(true);
        expect(proxyState.stopCalls).toBe(3);
        const projAfterReplay = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterReplay.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterReplay.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterReplay.thread.remoteStopStatus?.runId).toBe(run.id);
        expect(projAfterReplay.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);
        const receiptAfterThird = Option.getOrUndefined(
          yield* receipts.getByCommandId(idleStopCmdId),
        );
        expect(receiptAfterThird?.status).toBe("rejected");
        expect(
          CommandReceiptStore.isIdlePendingRemoteStopError(receiptAfterThird?.error ?? null),
        ).toBe(false);

        // Once the runner recovers on a new idle stop command, even if the confirmed status write
        // fails transiently once, replay recovers via confirmedStops and finalizes accepted.
        proxyState.confirmed = true;
        remainingWriteFailures = 1;
        const confirmCmdId = CommandId.make("cmd:idle-interrupt:confirm-write-fail");
        const failedConfirmWrite = yield* Effect.exit(
          threads.interruptThread({
            projectId,
            commandId: confirmCmdId,
            threadId,
            runId: run.id,
          }),
        );
        expect(Exit.isFailure(failedConfirmWrite)).toBe(true);
        const recoveredConfirm = yield* threads.interruptThread({
          projectId,
          commandId: confirmCmdId,
          threadId,
          runId: run.id,
        });
        expect(recoveredConfirm.type).toBe("already_terminal");
        const projAfterConfirm = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterConfirm.thread.remoteStopStatus?.state).toBe("remote_terminal_confirmed");
        expect(projAfterConfirm.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(routes.getWriterLockHolder(threadId)).toBeNull();
        const receiptAfterConfirm = Option.getOrUndefined(
          yield* receipts.getByCommandId(confirmCmdId),
        );
        expect(receiptAfterConfirm?.status).toBe("accepted");
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect.each(["an unconfirmed stop", "a confirmed stop with provider timeout"] as const)(
  "keeps live provider-turn.interrupt retryable until persistence recovers for %s",
  (scenario) =>
    Effect.gen(function* () {
      const providerTimeout = scenario === "a confirmed stop with provider timeout";
      const routes = new RemoteRoutes();
      const sessionId = ProviderSessionId.make("session:live-remote-interrupt");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      let remainingReadFailures = 0;
      let failRemoteStopWrite = false;
      let interruptTurnCalls = 0;

      const liveRuntime = {
        providerSession: {
          id: sessionId,
          providerInstanceId: instanceId,
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          capabilities: CodexProviderCapabilitiesV2,
          cwd: "/tmp/remote-stop-persist-test",
          runtimeMode: "full-access",
          interactionMode: "default",
          startedAt: DateTime.makeUnsafe("2026-04-01T00:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-04-01T00:00:00.000Z"),
        },
        interruptTurn: (interruptInput: {
          readonly providerThread: { readonly id: ProviderThreadId };
          readonly providerTurnId: ProviderTurnId;
        }) =>
          Effect.gen(function* () {
            interruptTurnCalls += 1;
            if (providerTimeout) {
              return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                driver: ProviderDriverKind.make("codex"),
                providerThreadId: interruptInput.providerThread.id,
                providerTurnId: interruptInput.providerTurnId,
                timeoutMs: 1_000,
              });
            }
            if (interruptTurnCalls > 1) {
              return yield* new ProviderAdapter.ProviderAdapterInterruptError({
                driver: ProviderDriverKind.make("codex"),
                providerThreadId: interruptInput.providerThread.id,
                providerTurnId: interruptInput.providerTurnId,
                cause: "Provider turn is not active.",
              });
            }
          }),
        steerTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
        startTurn: () => Effect.die("unused"),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

      const testLayer = makeOrchestratorTestLayer(
        routes,
        SqlitePersistence.layerMemory,
        {
          shouldFailGetThreadRecords: () => {
            if (remainingReadFailures > 0) {
              remainingReadFailures -= 1;
              return true;
            }
            return false;
          },
          shouldFailRemoteStopWrite: () => failRemoteStopWrite,
        },
        {
          get: (requestedSessionId) =>
            Effect.succeed(
              requestedSessionId === sessionId ? Option.some(liveRuntime) : Option.none(),
            ),
          isLive: (requestedSessionId) => Effect.succeed(requestedSessionId === sessionId),
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:live-interrupt-persist");
        const threadId = ThreadId.make("thread:live-interrupt-persist");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:live-interrupt"),
          threadId,
          projectId,
          title: "Live interrupt persistence",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:live-interrupt"),
          threadId,
          messageId: MessageId.make("msg:send:live-interrupt"),
          text: "run live remote job",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const initialProjection = yield* orchestrator.getThreadProjection(threadId);
        const run = initialProjection.runs.at(-1)!;
        const providerThread = initialProjection.providerThreads.find(
          (candidate) => candidate.id === run.providerThreadId,
        )!;
        const providerTurnId = ProviderTurnId.make("provider-turn:live-interrupt");
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:live-interrupt:run-running"),
              type: "run.updated",
              threadId,
              runId: run.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...run,
                status: "running",
                startedAt: now,
              },
            },
            {
              id: EventId.make("event:live-interrupt:session-bind"),
              type: "provider-thread.updated",
              threadId,
              runId: run.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...providerThread,
                providerSessionId: sessionId,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:live-interrupt:turn-running"),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: providerTurnId,
                providerThreadId: providerThread.id,
                nodeId: run.rootNodeId!,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "simulated live turn already running",
        });

        const proxyState = { confirmed: providerTimeout, pending: true, stopCalls: 0 };
        const release = routes.bind(threadId, binding, makeStubProxy(proxyState), run.id);

        const interruptCmdId = CommandId.make("cmd:interrupt:live-interrupt");
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: interruptCmdId,
          threadId,
          runId: run.id,
        });

        const interruptEffectId = `effect:${interruptCmdId}:provider-turn.interrupt:${providerTurnId}`;
        expect(Option.getOrUndefined(yield* outbox.get(interruptEffectId))?.status).toBe("pending");
        expect(
          Option.isNone(yield* outbox.get(`effect:${interruptCmdId}:remote-workspace.stop`)),
        ).toBe(true);

        const runWorkerStep = Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(worker.runOnce());
          yield* TestClock.adjust("3 seconds");
          return yield* Fiber.join(fiber);
        });

        remainingReadFailures = providerTimeout ? 0 : 1;
        failRemoteStopWrite = providerTimeout;
        expect(yield* runWorkerStep).toBe(true);
        expect(remainingReadFailures).toBe(0);

        const afterAttempt1 = Option.getOrUndefined(yield* outbox.get(interruptEffectId));
        expect(afterAttempt1?.status).toBe("pending");
        expect(afterAttempt1?.attemptCount).toBe(1);
        expect(interruptTurnCalls).toBe(1);
        expect(routes.getWriterLockHolder(threadId)).toBe(threadId);
        const projAfterAttempt1 = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterAttempt1.thread.remoteStopStatus?.state).toBe("stop_accepted");
        expect(projAfterAttempt1.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(projAfterAttempt1.thread.remoteStopStatus?.runId).toBe(run.id);
        expect(
          projAfterAttempt1.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
          ),
        ).toBe(false);

        failRemoteStopWrite = true;
        for (let attempt = 2; attempt <= 5; attempt += 1) {
          yield* TestClock.adjust("1 minute");
          expect(yield* runWorkerStep).toBe(true);
          const row = Option.getOrUndefined(yield* outbox.get(interruptEffectId));
          expect(row?.status).toBe("pending");
          expect(row?.attemptCount).toBe(attempt);
          expect(routes.getWriterLockHolder(threadId)).toBe(threadId);
          const proj = yield* orchestrator.getThreadProjection(threadId);
          expect(proj.thread.remoteStopStatus?.state).toBe("stop_accepted");
          expect(proj.thread.remoteStopStatus?.needsAttention).toBe(false);
          expect(
            proj.turnItems.some(
              (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
            ),
          ).toBe(false);
        }

        failRemoteStopWrite = false;
        yield* TestClock.adjust("1 minute");
        expect(yield* runWorkerStep).toBe(true);

        const afterRecovery = Option.getOrUndefined(yield* outbox.get(interruptEffectId));
        expect(afterRecovery?.status).toBe("succeeded");
        expect(afterRecovery?.attemptCount).toBe(6);
        expect(interruptTurnCalls).toBe(6);
        expect(routes.getWriterLockHolder(threadId)).toBe(threadId);

        const projAfterRecovery = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterRecovery.thread.remoteStopStatus?.state).toBe(
          providerTimeout ? "remote_terminal_confirmed" : "remote_state_unknown",
        );
        expect(projAfterRecovery.thread.remoteStopStatus?.needsAttention).toBe(!providerTimeout);
        expect(projAfterRecovery.thread.remoteStopStatus?.runId).toBe(run.id);
        expect(projAfterRecovery.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);
        expect(
          projAfterRecovery.turnItems.some(
            (item) => item.type === "error" && item.title === "Remote job stop unconfirmed",
          ),
        ).toBe(!providerTimeout);
        expect(
          projAfterRecovery.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
          ),
        ).toBe(true);

        release();
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "does not let a delayed forceStopThread teardown overwrite a promoted run's unconfirmed remote stop",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const sessionId = ProviderSessionId.make("session:delayed-teardown");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      const teardownStarted = yield* Deferred.make<void>();
      const allowTeardown = yield* Deferred.make<boolean>();
      let releaseCallCount = 0;

      const testLayer = makeOrchestratorTestLayer(
        routes,
        SqlitePersistence.layerMemory,
        undefined,
        {
          isLive: (requestedSessionId) => Effect.succeed(requestedSessionId === sessionId),
          otherWorkingThreads: () => Effect.succeed([]),
          releaseUnlessBusy: () => {
            releaseCallCount += 1;
            if (releaseCallCount === 1) {
              return Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(allowTeardown)),
              );
            }
            return Effect.succeed(true);
          },
          detach: () => Effect.void,
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const eventSink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const projectId = ProjectId.make("project:force-stop-delayed-teardown");
        const threadId = ThreadId.make("thread:force-stop-delayed-teardown");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:delayed-teardown"),
          threadId,
          projectId,
          title: "Delayed force stop teardown",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:run-a"),
          threadId,
          messageId: MessageId.make("msg:send:run-a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const projA = yield* orchestrator.getThreadProjection(threadId);
        const runA = projA.runs.at(-1)!;
        const attemptA = projA.attempts.find((candidate) => candidate.id === runA.activeAttemptId)!;
        const providerThreadA = projA.providerThreads.find(
          (candidate) => candidate.id === runA.providerThreadId,
        )!;
        const providerTurnAId = ProviderTurnId.make("provider-turn:run-a");
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:delayed-teardown:attempt-a-running"),
              type: "run-attempt.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...attemptA,
                status: "running",
                startedAt: now,
              },
            },
            {
              id: EventId.make("event:delayed-teardown:run-a-running"),
              type: "run.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...runA,
                status: "running",
                startedAt: now,
              },
            },
            {
              id: EventId.make("event:delayed-teardown:session-a"),
              type: "provider-thread.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...providerThreadA,
                providerSessionId: sessionId,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:delayed-teardown:turn-a"),
              type: "provider-turn.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: providerTurnAId,
                providerThreadId: providerThreadA.id,
                nodeId: runA.rootNodeId!,
                runAttemptId: runA.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });

        // Queue run B behind active run A so settling run A promotes run B.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:run-b"),
          threadId,
          messageId: MessageId.make("msg:send:run-b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const runB = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id !== runA.id,
        )!;
        expect(runB.status).toBe("queued");

        // Bind run A's remote route (which will confirm cleanly on force stop).
        const proxyAState = { confirmed: true, pending: true, stopCalls: 0 };
        const releaseA = routes.bind(threadId, binding, makeStubProxy(proxyAState), runA.id);

        // Start forceStopThread for run A; it settles run A (promoting run B) then blocks in teardown.
        const forceStopAFiber = yield* Effect.forkChild(
          threads.forceStopThread({ threadId, runId: runA.id }),
        );
        yield* Deferred.await(teardownStarted);
        releaseA();
        expect(proxyAState.stopCalls).toBe(1);

        const projDuringTeardown = yield* orchestrator.getThreadProjection(threadId);
        const promotedRunB = projDuringTeardown.runs.find((run) => run.id === runB.id);
        expect(promotedRunB?.status).not.toBe("queued");

        // Run B binds its own remote route and its stop times out while run A waits for teardown.
        const proxyBState = { confirmed: false, pending: true, stopCalls: 0 };
        const releaseB = routes.bind(threadId, binding, makeStubProxy(proxyBState), runB.id);
        releaseB();

        const forceStopBResult = yield* threads.forceStopThread({ threadId, runId: runB.id });
        expect(forceStopBResult.outcome).toBe("remote_state_unknown");
        expect(forceStopBResult.remoteStop?.runId).toBe(runB.id);
        expect(forceStopBResult.remoteStop?.needsAttention).toBe(true);

        const projAfterStopB = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterStopB.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterStopB.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterStopB.thread.remoteStopStatus?.runId).toBe(runB.id);

        // Now run A's delayed teardown completes; its late confirmation must not replace run B's status.
        yield* Deferred.succeed(allowTeardown, true);
        yield* Fiber.join(forceStopAFiber);

        const projAfterTeardown = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterTeardown.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterTeardown.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterTeardown.thread.remoteStopStatus?.runId).toBe(runB.id);
        expect(projAfterTeardown.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);

        const storedEvents = yield* Stream.runCollect(
          eventStore.read({
            threadId,
            eventType: "thread.remote-stop-updated",
          }),
        );
        const remoteStopEvents = [...storedEvents]
          .map((record) => record.event)
          .filter(
            (
              event,
            ): event is Extract<typeof event, { readonly type: "thread.remote-stop-updated" }> =>
              event.type === "thread.remote-stop-updated",
          );
        expect(remoteStopEvents.length).toBeGreaterThanOrEqual(1);
        expect(remoteStopEvents.every((event) => event.payload.runId === runB.id)).toBe(true);
        expect(
          remoteStopEvents.some((event) => event.payload.state === "remote_terminal_confirmed"),
        ).toBe(false);
        expect(remoteStopEvents.at(-1)?.payload.state).toBe("remote_state_unknown");
        expect(remoteStopEvents.at(-1)?.payload.needsAttention).toBe(true);
        expect(remoteStopEvents.at(-1)?.payload.runId).toBe(runB.id);
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "keeps accepted, unknown, and confirmed stop status on the stop target run when warning attaches to a different run",
  () =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const testLayer = makeOrchestratorTestLayer(routes);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:two-run-warn-identity");
        const threadId = ThreadId.make("thread:two-run-warn-identity");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:two-run-warn"),
          threadId,
          projectId,
          title: "Two-run warn identity",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        // Run A has a providerThreadId + rootNodeId and leaves pending remote work behind after ending.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:two-run-a"),
          threadId,
          messageId: MessageId.make("msg:send:two-run-a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runA = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        expect(runA.rootNodeId).not.toBeNull();
        expect(runA.providerThreadId).not.toBeNull();

        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:two-run-warn:complete-a"),
              type: "run.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...runA,
                status: "completed",
                completedAt: now,
              },
            },
          ],
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "run A completed",
        });

        const proxyState = { confirmed: false, pending: true, stopCalls: 0 };
        const releaseA = routes.bind(threadId, binding, makeStubProxy(proxyState), runA.id);
        releaseA();

        // Run B also finishes (e.g. local/read-only run) while Run A's pending remote route stays held,
        // so idle thread.stop targets Run A (route owner) while attaching warnings to Run B (warnRun).
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:two-run-b"),
          threadId,
          messageId: MessageId.make("msg:send:two-run-b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runB = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id !== runA.id,
        )!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:two-run-warn:complete-b"),
              type: "run.updated",
              threadId,
              runId: runB.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...runB,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "run B completed",
        });

        const stopCmdId = CommandId.make("cmd:stop:two-run-warn");
        const stopResult = yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopCmdId,
          threadId,
        });

        const acceptedEvent = stopResult.storedEvents.find(
          ({ event }) => event.type === "thread.remote-stop-updated",
        );
        expect(acceptedEvent?.event.type).toBe("thread.remote-stop-updated");
        if (acceptedEvent?.event.type === "thread.remote-stop-updated") {
          expect(acceptedEvent.event.payload.state).toBe("stop_accepted");
          expect(acceptedEvent.event.payload.runId).toBe(runA.id);
        }

        const effectId = `effect:${stopCmdId}:remote-workspace.stop`;
        const stopEffect = Option.getOrUndefined(yield* outbox.get(effectId));
        expect(stopEffect?.status).toBe("pending");
        expect(stopEffect?.request.type).toBe("remote-workspace.stop");
        if (stopEffect?.request.type === "remote-workspace.stop") {
          expect(stopEffect.request.targetRunId).toBe(runA.id);
          expect(stopEffect.request.routeOwnerRunId).toBe(runA.id);
          expect(stopEffect.request.warnRunId).toBe(runB.id);
        }

        // First attempt timed out: warning item attaches to warnRun (run B), while remoteStopStatus
        // keeps the stop target/owner identity (run A) so a later confirmation matches and clears it.
        const projAfterTimeout = yield* orchestrator.getThreadProjection(threadId);
        expect(
          projAfterTimeout.turnItems.some(
            (item) =>
              item.type === "error" &&
              item.title === "Remote job stop unconfirmed" &&
              item.runId === runB.id,
          ),
        ).toBe(true);
        expect(projAfterTimeout.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterTimeout.thread.remoteStopStatus?.runId).toBe(runA.id);

        // Once the runner confirms on retry, the outbox succeeds, the writer lock releases, and
        // ProjectionStore transitions remoteStopStatus to remote_terminal_confirmed.
        proxyState.confirmed = true;
        yield* TestClock.adjust("1 minute");
        expect(yield* worker.runOnce()).toBe(true);

        const effectAfterRetry = Option.getOrUndefined(yield* outbox.get(effectId));
        expect(effectAfterRetry?.status).toBe("succeeded");
        expect(routes.getWriterLockHolder(threadId)).toBeNull();

        const projAfterRetry = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterRetry.thread.remoteStopStatus?.state).toBe("remote_terminal_confirmed");
        expect(projAfterRetry.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(projAfterRetry.thread.remoteStopStatus?.runId).toBe(runA.id);
        expect(projAfterRetry.thread.remoteStopStatus?.writerLockHolderThreadId).toBeNull();
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect.each(["original", "newer"] as const)(
  "protects the rebound remote route when the %s run owns the accepted stop on interrupt retry",
  (stopOwner) =>
    Effect.gen(function* () {
      const routes = new RemoteRoutes();
      const sessionId = ProviderSessionId.make("session:rebind-before-retry");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      let failRemoteStopWrite = false;
      let interruptTurnCalls = 0;

      const liveRuntime = {
        providerSession: {
          id: sessionId,
          providerInstanceId: instanceId,
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          capabilities: CodexProviderCapabilitiesV2,
          cwd: "/tmp/remote-stop-persist-test",
          runtimeMode: "full-access",
          interactionMode: "default",
          startedAt: DateTime.makeUnsafe("2026-04-01T00:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-04-01T00:00:00.000Z"),
        },
        interruptTurn: (interruptInput: {
          readonly providerThread: { readonly id: ProviderThreadId };
          readonly providerTurnId: ProviderTurnId;
        }) =>
          Effect.suspend(() => {
            interruptTurnCalls += 1;
            if (interruptTurnCalls > 1) {
              return Effect.fail(
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: ProviderDriverKind.make("codex"),
                  providerThreadId: interruptInput.providerThread.id,
                  providerTurnId: interruptInput.providerTurnId,
                  cause: "Provider turn is not active.",
                }),
              );
            }
            return Effect.void;
          }),
        steerTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
        startTurn: () => Effect.die("unused"),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

      const testLayer = makeOrchestratorTestLayer(
        routes,
        SqlitePersistence.layerMemory,
        {
          shouldFailRemoteStopWrite: () => failRemoteStopWrite,
        },
        {
          get: (requestedSessionId) =>
            Effect.succeed(
              requestedSessionId === sessionId ? Option.some(liveRuntime) : Option.none(),
            ),
          isLive: (requestedSessionId) => Effect.succeed(requestedSessionId === sessionId),
        },
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:rebind-before-retry");
        const threadId = ThreadId.make("thread:rebind-before-retry");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:rebind-before-retry"),
          threadId,
          projectId,
          title: "Rebind before live interrupt retry",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:rebind-a"),
          threadId,
          messageId: MessageId.make("msg:send:rebind-a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const projA = yield* orchestrator.getThreadProjection(threadId);
        const runA = projA.runs.at(-1)!;
        const attemptA = projA.attempts.find((candidate) => candidate.id === runA.activeAttemptId)!;
        const providerThreadA = projA.providerThreads.find(
          (candidate) => candidate.id === runA.providerThreadId,
        )!;
        const providerTurnAId = ProviderTurnId.make("provider-turn:rebind-a");
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:rebind:attempt-a-running"),
              type: "run-attempt.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...attemptA, status: "running", startedAt: now },
            },
            {
              id: EventId.make("event:rebind:run-a-running"),
              type: "run.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...runA, status: "running", startedAt: now },
            },
            {
              id: EventId.make("event:rebind:session-a"),
              type: "provider-thread.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...providerThreadA, providerSessionId: sessionId, updatedAt: now },
            },
            {
              id: EventId.make("event:rebind:turn-a-running"),
              type: "provider-turn.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: providerTurnAId,
                providerThreadId: providerThreadA.id,
                nodeId: runA.rootNodeId!,
                runAttemptId: runA.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "run A live",
        });

        const proxyAState = { confirmed: false, pending: true, stopCalls: 0 };
        const releaseA = routes.bind(threadId, binding, makeStubProxy(proxyAState), runA.id);

        const interruptCmdId = CommandId.make("cmd:interrupt:rebind-a");
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: interruptCmdId,
          threadId,
          runId: runA.id,
        });
        const interruptEffectId = `effect:${interruptCmdId}:provider-turn.interrupt:${providerTurnAId}`;

        // Attempt 1 fails to persist run A's unknown status, leaving provider-turn.interrupt pending.
        failRemoteStopWrite = true;
        const attempt1Fiber = yield* Effect.forkChild(worker.runOnce());
        yield* TestClock.adjust("3 seconds");
        expect(yield* Fiber.join(attempt1Fiber)).toBe(true);
        failRemoteStopWrite = false;

        expect(proxyAState.stopCalls).toBe(1);
        expect(Option.getOrUndefined(yield* outbox.get(interruptEffectId))?.status).toBe("pending");

        // Run A's turn settles, its route confirms and retires, and Run B binds a fresh route on
        // the same provider session before Run A's interrupt retry executes.
        const settledAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:rebind:turn-a-settled"),
              type: "provider-turn.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: settledAt,
              payload: {
                id: providerTurnAId,
                providerThreadId: providerThreadA.id,
                nodeId: runA.rootNodeId!,
                runAttemptId: runA.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "interrupted",
                startedAt: now,
                completedAt: settledAt,
              },
            },
            {
              id: EventId.make("event:rebind:attempt-a-settled"),
              type: "run-attempt.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: settledAt,
              payload: {
                ...attemptA,
                status: "interrupted",
                startedAt: now,
                completedAt: settledAt,
              },
            },
            {
              id: EventId.make("event:rebind:run-a-settled"),
              type: "run.updated",
              threadId,
              runId: runA.id,
              providerInstanceId: instanceId,
              occurredAt: settledAt,
              payload: { ...runA, status: "interrupted", startedAt: now, completedAt: settledAt },
            },
          ],
        });

        proxyAState.confirmed = true;
        const confirmedA = yield* Effect.promise(() => routes.prepareStop(threadId));
        expect(confirmedA.confirmed).toBe(true);
        routes.retireConfirmedRoute(threadId);
        releaseA();

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:rebind-b"),
          threadId,
          messageId: MessageId.make("msg:send:rebind-b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "run B simulated live",
        });
        const runB = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id !== runA.id,
        )!;
        const proxyBState = { confirmed: true, pending: true, stopCalls: 0 };
        const releaseB = routes.bind(threadId, binding, makeStubProxy(proxyBState), runB.id);

        if (stopOwner === "newer") {
          const acceptedAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("event:rebind:accepted-b"),
                type: "thread.remote-stop-updated",
                threadId,
                runId: runB.id,
                occurredAt: acceptedAt,
                payload: {
                  state: "stop_accepted",
                  needsAttention: false,
                  runId: runB.id,
                  writerLockHolderThreadId: threadId,
                  detail: null,
                  updatedAt: DateTime.formatIso(acceptedAt),
                },
              },
            ],
          });
        }

        yield* TestClock.adjust("1 minute");
        const attempt2Fiber = yield* Effect.forkChild(worker.runOnce());
        yield* TestClock.adjust("3 seconds");
        expect(yield* Fiber.join(attempt2Fiber)).toBe(true);

        expect(proxyBState.stopCalls).toBe(0);
        expect(routes.hasActiveRoute(threadId)).toBe(true);
        expect(routes.getStopTargetOwnerRunId(threadId)).toBe(runB.id);
        expect(routes.getWriterLockHolder(threadId)).toBe(threadId);
        expect(Option.getOrUndefined(yield* outbox.get(interruptEffectId))?.status).toBe(
          "succeeded",
        );
        const projAfterRetry = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterRetry.thread.remoteStopStatus).toMatchObject(
          stopOwner === "original"
            ? { state: "remote_state_unknown", needsAttention: true, runId: runA.id }
            : { state: "stop_accepted", needsAttention: false, runId: runB.id },
        );

        releaseB();
      }).pipe(Effect.provide(testLayer));
    }),
);

effectIt.effect(
  "persists stop_accepted on live run.interrupt and reconciles to needsAttention if server restarts between a failed write and retry",
  () =>
    Effect.gen(function* () {
      const dbLayer = SqlitePersistence.layerMemory;
      const sharedDb = yield* Layer.build(dbLayer);
      const persistentDbLayer = Layer.succeedContext(sharedDb);
      const sessionId = ProviderSessionId.make("session:live-restart-gap");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      const projectId = ProjectId.make("project:live-restart-gap");
      const threadId = ThreadId.make("thread:live-restart-gap");

      const routesProcess1 = new RemoteRoutes();
      let failRemoteStopWrite = false;
      const liveRuntime = {
        providerSession: {
          id: sessionId,
          providerInstanceId: instanceId,
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          capabilities: CodexProviderCapabilitiesV2,
          cwd: "/tmp/remote-stop-persist-test",
          runtimeMode: "full-access",
          interactionMode: "default",
          startedAt: DateTime.makeUnsafe("2026-04-01T00:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-04-01T00:00:00.000Z"),
        },
        interruptTurn: () => Effect.void,
        steerTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
        startTurn: () => Effect.die("unused"),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

      const process1Layer = makeOrchestratorTestLayer(
        routesProcess1,
        persistentDbLayer,
        {
          shouldFailRemoteStopWrite: () => failRemoteStopWrite,
        },
        {
          get: (requestedSessionId) =>
            Effect.succeed(
              requestedSessionId === sessionId ? Option.some(liveRuntime) : Option.none(),
            ),
          isLive: (requestedSessionId) => Effect.succeed(requestedSessionId === sessionId),
        },
      );

      let runId!: RunId;

      const interruptCmdId = CommandId.make("cmd:interrupt:live-restart-gap");
      const providerTurnId = ProviderTurnId.make("provider-turn:live-restart-gap");
      const interruptEffectId = `effect:${interruptCmdId}:provider-turn.interrupt:${providerTurnId}`;

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create:live-restart-gap"),
          threadId,
          projectId,
          title: "Live interrupt restart gap",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:send:live-restart-gap"),
          threadId,
          messageId: MessageId.make("msg:send:live-restart-gap"),
          text: "run live remote job",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const initialProjection = yield* orchestrator.getThreadProjection(threadId);
        const run = initialProjection.runs.at(-1)!;
        runId = run.id;
        const providerThread = initialProjection.providerThreads.find(
          (candidate) => candidate.id === run.providerThreadId,
        )!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:live-restart-gap:run-running"),
              type: "run.updated",
              threadId,
              runId: run.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            {
              id: EventId.make("event:live-restart-gap:session-bind"),
              type: "provider-thread.updated",
              threadId,
              runId: run.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: { ...providerThread, providerSessionId: sessionId, updatedAt: now },
            },
            {
              id: EventId.make("event:live-restart-gap:turn-running"),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: providerTurnId,
                providerThreadId: providerThread.id,
                nodeId: run.rootNodeId!,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "simulated live turn already running",
        });

        const proxyState = { confirmed: false, pending: true, stopCalls: 0 };
        const release = routesProcess1.bind(threadId, binding, makeStubProxy(proxyState), run.id);

        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: interruptCmdId,
          threadId,
          runId: run.id,
        });

        // Live run.interrupt must atomically persist stop_accepted.
        const projAfterDispatch = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterDispatch.thread.remoteStopStatus?.state).toBe("stop_accepted");
        expect(projAfterDispatch.thread.remoteStopStatus?.needsAttention).toBe(false);
        expect(projAfterDispatch.thread.remoteStopStatus?.runId).toBe(run.id);
        expect(projAfterDispatch.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);

        // Attempt 1 fails to persist remote_state_unknown, keeping provider-turn.interrupt pending.
        failRemoteStopWrite = true;
        const attempt1Fiber = yield* Effect.forkChild(worker.runOnce());
        yield* TestClock.adjust("3 seconds");
        expect(yield* Fiber.join(attempt1Fiber)).toBe(true);
        failRemoteStopWrite = false;

        expect(Option.getOrUndefined(yield* outbox.get(interruptEffectId))?.status).toBe("pending");
        release();
      }).pipe(Effect.provide(process1Layer));

      // Process 2 restarts before retry: recovery cancels process-bound provider-turn.interrupt
      // and must reconcile the persisted stop_accepted to durable remote_state_unknown (needsAttention: true).
      const routesProcess2 = new RemoteRoutes();
      const process2Layer = makeOrchestratorTestLayer(routesProcess2, persistentDbLayer);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;

        yield* recovery.recover;

        expect(Option.getOrUndefined(yield* outbox.get(interruptEffectId))?.status).toBe(
          "cancelled",
        );
        const projAfterRestart = yield* orchestrator.getThreadProjection(threadId);
        expect(projAfterRestart.thread.remoteStopStatus?.state).toBe("remote_state_unknown");
        expect(projAfterRestart.thread.remoteStopStatus?.needsAttention).toBe(true);
        expect(projAfterRestart.thread.remoteStopStatus?.runId).toBe(runId);
        expect(projAfterRestart.thread.remoteStopStatus?.writerLockHolderThreadId).toBe(threadId);
      }).pipe(Effect.provide(process2Layer));
    }),
);
