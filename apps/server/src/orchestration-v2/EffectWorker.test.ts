import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  VcsProcessExitError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EffectLeaseRecovery from "./EffectLeaseRecovery.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadAboveModeLimitError,
} from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const oldSessionId = ProviderSessionId.make("provider-session:effect-worker-restart:old");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker-restart");
const attemptId = RunAttemptId.make("run-attempt:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");

function restartEffect(
  now: DateTime.Utc,
  sessionTransition: NonNullable<
    Extract<
      EffectOutbox.OrchestrationEffectV2["request"],
      { readonly type: "provider-turn.restart" }
    >["sessionTransition"]
  >,
): EffectOutbox.OrchestrationEffectV2 {
  const timestamp = DateTime.formatIso(now);
  return {
    id: `effect:restart:${sessionTransition.type}`,
    commandId: CommandId.make(`command:restart:${sessionTransition.type}`),
    threadId,
    request: {
      type: "provider-turn.restart",
      providerSessionId: oldSessionId,
      providerThreadId,
      providerTurnId,
      interruptedAttemptId: attemptId,
      runId,
      sessionTransition,
    },
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
}

function layerExecutorFor(input: {
  readonly events: Ref.Ref<ReadonlyArray<string>>;
  readonly failFirstStart?: Ref.Ref<boolean>;
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly interrupt?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interrupt"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly respond?: RuntimeRequestService.RuntimeRequestServiceV2["Service"]["respond"];
  readonly threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
  readonly findThread?: ProjectionStore.ProjectionStoreV2["Service"]["findThread"];
  readonly purgeDeletedThread?: ProjectionMaintenance.ProjectionMaintenanceV2["Service"]["purgeDeletedThread"];
}) {
  const record = (event: string) => Ref.update(input.events, (events) => [...events, event]);
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      ProviderTurnControlService.ProviderTurnControlServiceV2.of({
        interrupt: input.interrupt ?? (() => Effect.void),
        steer: input.steer ?? (() => Effect.void),
        applyModelSelection: () => Effect.void,
        applyThreadTitle: () => Effect.void,
        interruptAndAwaitTerminal: (request) =>
          record(
            request.replacementProviderSessionId === undefined
              ? "interrupt"
              : `interrupt:${request.replacementProviderSessionId}`,
          ),
      }),
    ),
    Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        shutdown: Effect.void,
        open: () => Effect.die("unused open"),
        get: () => Effect.succeedNone,
        isLive: () => Effect.succeed(false),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => record("release"),
        detach: () => record("detach"),
        otherWorkingThreads: () => Effect.succeed([]),
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
        subscribePromptSuggestion: () => Stream.empty,
      }),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () =>
          Effect.gen(function* () {
            yield* record("start");
            if (
              input.failFirstStart !== undefined &&
              (yield* Ref.getAndSet(input.failFirstStart, false))
            ) {
              return yield* new ProviderTurnStartService.ProviderTurnStartError({
                runId,
                cause: "simulated first start failure",
              });
            }
          }),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({
        respond: input.respond ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
      ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
        execute: () => Effect.void,
      }),
    ),
  );
  return EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDependencies,
        input.threadCommands
          ? Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, input.threadCommands)
          : ThreadCommandExecutor.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)(input.threads ?? {}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)(
          input.findThread ? { findThread: input.findThread } : {},
        ),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)(
          input.purgeDeletedThread ? { purgeDeletedThread: input.purgeDeletedThread } : {},
        ),
        ServerSettings.layerTest(
          input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
        ),
      ),
    ),
  );
}

it.effect.each([
  {
    name: "settles a stopped run when its adapter has already lost the native turn",
    unresponsive: false,
    dispatched: ["thread.background-work.settle"],
  },
  {
    name: "leaves the run running and flags the Stop when the provider never confirms it",
    unresponsive: true,
    dispatched: ["thread.interrupt.unresponsive"],
  },
])("$name", ({ unresponsive, dispatched }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events,
      interrupt: () =>
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "interrupt",
          providerTurnId,
          ...(unresponsive ? { unresponsive } : {}),
          cause: unresponsive ? "Timed out." : "Provider turn is not active.",
        }),
      threads: {
        dispatch: (command) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.interrupt",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
        },
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), dispatched);
  }),
);

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: oldSessionId,
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          layerExecutorFor({
            events: yield* Ref.make<ReadonlyArray<string>>([]),
            steer: () => outcome,
            threads: {
              getThreadRecords: ((
                _id: ThreadId,
                fields: ReadonlyArray<ProjectionStore.ProjectionRecordField>,
                filter?: ProjectionStore.ProjectionRecordFilter,
              ) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(
                  Effect.as({
                    messages: [],
                    runs: [],
                  }),
                )) as ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"],
            },
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
    assert.isAbove(accepted.length, 0);
    assert.isAbove(turnEnded.length, 0);
  }),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");
const restoreFailure = (detail: string) =>
  new CheckpointRollbackService.CheckpointRollbackExecutionError({
    reason: "unexpected-failure",
    threadId,
    providerThreadId,
    checkpointId: rollbackCheckpointId,
    cause: new CheckpointService.CheckpointRestoreError({
      scopeId: rollbackScopeId,
      checkpointId: rollbackCheckpointId,
      cause: new VcsProcessExitError({
        operation: "GitVcsDriverCore.restoreCheckpoint",
        command: "git",
        cwd: "/private/repo",
        exitCode: 128,
        detail,
        failureKind: "command-failed",
      }),
    }),
  });

it.effect.each([
  {
    name: "a held Git index lock",
    failure: restoreFailure(lockedIndexMessage),
    message: lockedIndexMessage,
  },
  {
    name: "raw Git output",
    failure: restoreFailure("error: could not clean /private/repo/secret.txt"),
    message: CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
  },
])("reports a rollback blocked by $name only after the last attempt", ({ failure, message }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      rollback: () => Effect.fail(failure),
      threads: {
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [message]);
  }),
);

it.effect("does not report an answer whose last delivery attempt is interrupted", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const reported = yield* Ref.make(0);
    const layer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      respond: () => Effect.interrupt,
      threads: {
        dispatch: (command) =>
          Ref.update(reported, (count) =>
            command.type === "runtime-request.delivery.fail" ? count + 1 : count,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      },
    });
    const exit = yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      return yield* Effect.exit(
        executor.execute(
          {
            ...restartEffect(now, { type: "detach" }),
            request: {
              type: "runtime-request.respond",
              providerSessionId: oldSessionId,
              requestId: RuntimeRequestId.make("runtime-request:effect-worker-interrupted"),
              answers: { next: "Ship it" },
            },
          },
          { willRetry: false },
        ),
      );
    }).pipe(Effect.provide(layer));
    assert.isTrue(Exit.hasInterrupts(exit));
    assert.equal(yield* Ref.get(reported), 0);
  }),
);

it.effect("requeues a claim when a pre-execution worker check fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-pre-execution-failure";
    const workerId = "worker-pre-execution-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-pre-execution-failure"),
      threadId: ThreadId.make("thread:worker-pre-execution-failure"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make<
      ReadonlyArray<{
        readonly effectId: string;
        readonly workerId: string;
        readonly error: string;
        readonly delayMs: number;
      }>
    >([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "get",
            effectId,
            cause: "simulated cancellation-state read failure",
          }),
        ),
      retry: (input) =>
        Ref.update(retries, (existing) => [...existing, input]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      assert.include(Cause.pretty(exit.cause), "simulated cancellation-state read failure");
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    const retry = (yield* Ref.get(retries))[0];
    assert.isDefined(retry);
    assert.equal(retry.effectId, effectId);
    assert.equal(retry.workerId, workerId);
    assert.equal(retry.delayMs, 0);
    assert.include(retry.error, "simulated cancellation-state read failure");
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-requeue-lock-timeout"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      retry: () =>
        Effect.gen(function* () {
          if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
            yield* Deferred.succeed(firstLockTimeout, undefined);
            return yield* new EffectOutbox.EffectOutboxError({
              operation: "retry",
              effectId,
              cause: new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({ cause: null }),
              }),
            });
          }
          yield* Ref.set(requeued, true);
          return true;
        }),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
  }),
);

it.effect.each([
  { name: "requeue", request: { type: "provider-runtime.continue", sourceRunId: runId } },
  { name: "terminalize", request: { type: "provider-turn.start", runId } },
] as const)("interrupts $name settlement retries when the worker shuts down", ({ request }) =>
  Effect.gen(function* () {
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      ...restartEffect(yield* DateTime.now, { type: "detach" }),
      request,
    };
    const settlementStarted = yield* Deferred.make<void>();
    const releaseLock = yield* Ref.make(false);
    const lockedWrite = Effect.gen(function* () {
      yield* Deferred.succeed(settlementStarted, undefined);
      // An in-flight database write can finish its own wait before noticing shutdown.
      yield* Effect.sleep(Duration.millis(1));
      if (yield* Ref.get(releaseLock)) return true;
      return yield* new EffectOutbox.EffectOutboxError({
        operation: "settlement",
        effectId: claimedEffect.id,
        cause: new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
      });
    });
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () => Effect.fail(new EffectOutbox.EffectOutboxError({ operation: "succeed" })),
      retry: () => lockedWrite,
      fail: () => lockedWrite,
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({ execute: () => Effect.void }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const daemon = yield* EffectWorker.runDaemonWithOptions({ concurrency: 1 }).pipe(
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(settlementStarted);
    const shutdown = yield* Fiber.interrupt(daemon).pipe(
      Effect.timeoutOption(Duration.millis(100)),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.millis(100));
    const stopped = yield* Fiber.join(shutdown);
    yield* Ref.set(releaseLock, true);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Fiber.await(daemon);
    assert.isTrue(Option.isSome(stopped));
  }),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-cancellation-registration-race"),
      threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => {
        cancellationArmed = true;
        return Deferred.await(signal);
      },
      get: () =>
        Effect.gen(function* () {
          if (cancellationArmed) {
            yield* Deferred.succeed(signal, undefined);
          }
          return Option.some(claimedEffect);
        }),
      clearCancellation: () => Effect.void,
      succeed: () => Ref.update(settlementCount, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
      threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
      request: {
        type: "provider-turn.start",
        runId: RunId.make("run:worker-process-bound-settlement-failure"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make(0);
    const terminalErrors = yield* Ref.make<ReadonlyArray<string>>([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "succeed",
            effectId,
            cause: "simulated success settlement failure",
          }),
        ),
      retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
      fail: ({ error }) =>
        Ref.update(terminalErrors, (existing) => [...existing, error]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const terminalError = (yield* Ref.get(terminalErrors))[0];
    assert.isDefined(terminalError);
    assert.include(terminalError, "after execution started");
    assert.include(terminalError, "simulated success settlement failure");
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = layerExecutorFor({
      events,
      continueAfterRestart: true,
      threads: {
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      },
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["confirmed", "unconfirmed", "failed"] as const)(
  "a native subagent stop only repairs %s provider evidence",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        interrupt: (input) => {
          assert.equal(input.subagent?.nativeTaskId, "native-task");
          return Ref.update(events, (current) => [...current, "stop-child"]).pipe(
            Effect.andThen(
              outcome === "failed"
                ? new ProviderTurnControlService.ProviderTurnControlError({
                    threadId,
                    providerTurnId,
                    operation: "interrupt",
                    cause: "SDK stop failed",
                  })
                : Effect.succeed(
                    outcome === "confirmed"
                      ? {
                          status: "cancelled" as const,
                          completedAt: now,
                          result: "Stopped by Claude",
                        }
                      : undefined,
                  ),
            ),
          );
        },
        threads: {
          dispatch: (command) => {
            assert.equal(command.type, "thread.background-work.settle");
            if (command.type === "thread.background-work.settle") {
              assert.equal(command.subagent?.id, "subagent");
              assert.deepEqual(command.subagent?.outcome, {
                status: "cancelled",
                completedAt: now,
                result: "Stopped by Claude",
              });
            }
            return Ref.update(events, (current) => [...current, "settle-child"]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            );
          },
        },
      });
      const execution = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
            subagent: { id: NodeId.make("subagent"), nativeTaskId: "native-task" },
          },
        });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.equal(Exit.isFailure(execution), outcome === "failed");
      assert.deepEqual(
        yield* Ref.get(events),
        outcome === "confirmed" ? ["stop-child", "settle-child"] : ["stop-child"],
      );
    }),
);

it.effect.each([3, 4])(
  "enforces process-loss count %s after 22 minutes through the executor",
  (processLossCount) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const instanceId = ProviderInstanceId.make("codex");
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        continueAfterRestart: true,
        threads: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId: ProjectId.make("project:executor-recovery"),
                providerInstanceId: instanceId,
                archivedAt: null,
                deletedAt: null,
                lineage: { parentThreadId: null, relationshipToParent: null },
              },
              runs: [
                {
                  id: runId,
                  providerInstanceId: instanceId,
                  status: "cancelled",
                  requestedAt: DateTime.subtract(now, { minutes: 22 }),
                  completedAt: now,
                  ordinal: 1,
                },
              ],
              messages: [],
              providerTurns: [],
              runtimeRequests: [],
              turnItems: [],
              attempts: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: () =>
            Ref.update(events, (entries) => [...entries, "dispatch"]).pipe(Effect.as({} as never)),
          recoverDelegatedTask: () =>
            Ref.update(events, (entries) => [...entries, "recover-child"]),
        },
      });
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: { type: "provider-runtime.continue", sourceRunId: runId, processLossCount },
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        yield* Ref.get(events),
        processLossCount > 3 ? ["recover-child"] : ["dispatch", "recover-child"],
      );
    }),
);

it.effect("thread-content.purge cleans up provider event logs before purging content", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const baseLayer = layerExecutorFor({
      events,
      findThread: (id) =>
        Effect.succeed({ id, deletedAt: now } as unknown as OrchestrationV2AppThread),
      purgeDeletedThread: (id) =>
        Ref.update(events, (current) => [...current, `purge:${id}`]).pipe(Effect.as(1)),
    });
    const layer = baseLayer.pipe(
      Layer.provide(
        Layer.succeed(ResourceCleanupService.ResourceCleanupService, {
          cleanupScheduledTasks: () => Effect.void,
          cleanupTerminals: () => Effect.void,
          cleanupPreviews: () => Effect.void,
          cleanupDevices: () => Effect.void,
          cleanupAttachments: () => Effect.void,
          cleanupProviderEventLogs: (id) =>
            Ref.update(events, (current) => [...current, `logs:${id}`]),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: { type: "thread-content.purge" },
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), [`logs:${threadId}`, `purge:${threadId}`]);
  }),
);

it.effect(
  "thread-content.purge waits for the thread lock and skips deletion when the thread is live",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const deletedAt = yield* Ref.make<DateTime.Utc | null>(now);
      const lockHeld = yield* Deferred.make<void>();
      const purgeRequestedLock = yield* Deferred.make<void>();
      const releaseLock = yield* Deferred.make<void>();
      const rawCommands = yield* ThreadCommandExecutor.make;
      const observedCommands: ThreadCommandExecutor.ThreadCommandExecutor["Service"] = {
        ...rawCommands,
        withLock: (key, effect) =>
          Deferred.succeed(purgeRequestedLock, undefined).pipe(
            Effect.andThen(rawCommands.withLock(key, effect)),
          ),
      };
      const baseLayer = layerExecutorFor({
        events,
        threadCommands: observedCommands,
        findThread: (id) =>
          Effect.gen(function* () {
            yield* Ref.update(events, (current) => [...current, `find:${id}`]);
            const currentDeletedAt = yield* Ref.get(deletedAt);
            return { id, deletedAt: currentDeletedAt } as unknown as OrchestrationV2AppThread;
          }),
        purgeDeletedThread: (id) =>
          Ref.update(events, (current) => [...current, `purge:${id}`]).pipe(Effect.as(1)),
      });
      const layer = baseLayer.pipe(
        Layer.provide(
          Layer.succeed(ResourceCleanupService.ResourceCleanupService, {
            cleanupScheduledTasks: () => Effect.void,
            cleanupTerminals: () => Effect.void,
            cleanupPreviews: () => Effect.void,
            cleanupDevices: () => Effect.void,
            cleanupAttachments: () => Effect.void,
            cleanupProviderEventLogs: (id) =>
              Ref.update(events, (current) => [...current, `logs:${id}`]),
          }),
        ),
      );
      const holder = yield* Effect.forkChild(
        rawCommands.withLock(
          threadId,
          Effect.gen(function* () {
            yield* Deferred.succeed(lockHeld, undefined);
            yield* Deferred.await(releaseLock);
            yield* Ref.set(deletedAt, null);
            yield* Ref.update(events, (current) => [...current, "restored"]);
          }),
        ),
      );
      yield* Deferred.await(lockHeld);
      const purge = yield* Effect.forkChild(
        Effect.gen(function* () {
          const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
          yield* executor.execute({
            ...restartEffect(now, { type: "detach" }),
            request: { type: "thread-content.purge" },
          });
        }).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(purgeRequestedLock);
      yield* Deferred.succeed(releaseLock, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(purge);
      assert.deepEqual(yield* Ref.get(events), ["restored", `find:${threadId}`]);
    }),
);

it.effect(
  "delegated-tasks.stop applies persisted modeLimit and terminal-fails with modeRefusal so inline callers see the refusal",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const seenLimits = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const failedCalls = yield* Ref.make<
        ReadonlyArray<{
          readonly effectId: string;
          readonly request?: EffectOutbox.OrchestrationEffectRequestV2;
        }>
      >([]);
      const succeededCalls = yield* Ref.make<ReadonlyArray<string>>([]);
      const raisedChildId = ThreadId.make("thread:raised-child");
      const stopEffect: EffectOutbox.OrchestrationEffectV2 = {
        ...restartEffect(now, { type: "detach" }),
        id: "effect:cmd:parent-stop:delegated-tasks.stop",
        request: {
          type: "delegated-tasks.stop",
          modeLimit: { runtimeMode: "approval-required", interactionMode: "default" },
        },
      };
      const executorLayer = layerExecutorFor({
        events,
        threads: {
          stopDelegatedTasks: () =>
            Effect.gen(function* () {
              const limit = yield* DispatchModeLimit;
              yield* Ref.update(seenLimits, (current) => [...current, limit]);
              return yield* new OrchestratorThreadAboveModeLimitError({
                commandId: CommandId.make("cmd:stop-child"),
                threadId: raisedChildId,
                mode: "runtime",
                runtimeMode: "full-access",
                interactionMode: "default",
              });
            }),
        },
      });
      let claimedOnce = false;
      const workerLayer = EffectWorker.layer.pipe(
        Layer.provide(
          Layer.merge(
            executorLayer,
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              claimNext: () =>
                Effect.sync(() => {
                  if (claimedOnce) return Option.none();
                  claimedOnce = true;
                  return Option.some(stopEffect);
                }),
              get: () => Effect.succeedSome(stopEffect),
              awaitCancellation: () => Effect.never,
              clearCancellation: () => Effect.void,
              succeed: ({ effectId }) =>
                Ref.update(succeededCalls, (current) => [...current, effectId]).pipe(
                  Effect.as(true),
                ),
              fail: ({ effectId, request }) =>
                Ref.update(failedCalls, (current) => [
                  ...current,
                  { effectId, ...(request === undefined ? {} : { request }) },
                ]).pipe(Effect.as(true)),
              retry: () => Effect.die("mode refusal must not retry"),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.isTrue(yield* worker.runOnce());
      }).pipe(Effect.provide(workerLayer));

      assert.deepEqual(yield* Ref.get(seenLimits), [
        { runtimeMode: "approval-required", interactionMode: "default" },
      ]);
      assert.deepEqual(yield* Ref.get(succeededCalls), []);
      const failed = yield* Ref.get(failedCalls);
      assert.equal(failed.length, 1);
      assert.deepEqual(failed[0]?.request, {
        type: "delegated-tasks.stop",
        modeLimit: { runtimeMode: "approval-required", interactionMode: "default" },
        modeRefusal: {
          threadId: raisedChildId,
          mode: "runtime",
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
    }),
);

it.effect(
  "delegated-tasks.stop preserves accumulated progress on 30s timeout and retains updatedRequest in fail recovery",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const idleChildId = ThreadId.make("thread:timeout-idle-child");
      const stopEffect: EffectOutbox.OrchestrationEffectV2 = {
        ...restartEffect(now, { type: "detach" }),
        id: "effect:cmd:timeout-stop:delegated-tasks.stop",
        request: {
          type: "delegated-tasks.stop",
        },
      };
      const executorLayer = layerExecutorFor({
        events,
        threads: {
          stopDelegatedTasks: (input) =>
            Effect.sync(() => {
              input.progress?.excludedStopThreadIds.add(idleChildId);
              input.progress?.settledSubtreeThreadIds.add(idleChildId);
            }).pipe(
              Effect.andThen(
                Effect.never.pipe(Effect.onInterrupt(() => Effect.sleep("50 millis"))),
              ),
            ),
        },
      });
      const retriedRequests = yield* Ref.make<
        ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2 | undefined>
      >([]);
      let claimedOnce = false;
      let retryAttempts = 0;
      const workerLayer = EffectWorker.layer.pipe(
        Layer.provide(
          Layer.merge(
            executorLayer,
            Layer.mock(EffectOutbox.EffectOutboxV2)({
              claimNext: () =>
                Effect.sync(() => {
                  if (claimedOnce) return Option.none();
                  claimedOnce = true;
                  return Option.some(stopEffect);
                }),
              get: () => Effect.succeedSome(stopEffect),
              awaitCancellation: () => Effect.never,
              clearCancellation: () => Effect.void,
              succeed: () => Effect.succeed(true),
              fail: () => Effect.succeed(true),
              retry: ({ request }) =>
                Effect.suspend(() => {
                  retryAttempts += 1;
                  if (retryAttempts === 1) {
                    // Force requeueClaim recovery path on the first retry write failure.
                    return Effect.fail(
                      new EffectOutbox.EffectOutboxError({
                        operation: "retry",
                        effectId: stopEffect.id,
                        cause: new Error("transient retry write error"),
                      }),
                    );
                  }
                  return Ref.update(retriedRequests, (current) => [...current, request]).pipe(
                    Effect.as(true),
                  );
                }),
            }),
          ),
        ),
      );

      const fiber = yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        return yield* Effect.exit(worker.runOnce());
      }).pipe(Effect.provide(workerLayer), Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("30 seconds");
      yield* TestClock.adjust("50 millis");
      yield* Fiber.join(fiber);

      const saved = yield* Ref.get(retriedRequests);
      assert.equal(saved.length, 1);
      assert.deepEqual(saved[0], {
        type: "delegated-tasks.stop",
        excludedStopThreadIds: [idleChildId],
        settledSubtreeThreadIds: [idleChildId],
      });
    }),
);

it.effect(
  "delegated-tasks.stop retains updatedRequest on failed succeed requeue and terminal fail recovery",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const idleChildId = ThreadId.make("thread:succeed-recovery-idle-child");
      const refusedChildId = ThreadId.make("thread:fail-recovery-refused-child");

      // 1. Failed `succeed` write requeues with accumulated progress.
      {
        const stopEffect: EffectOutbox.OrchestrationEffectV2 = {
          ...restartEffect(now, { type: "detach" }),
          id: "effect:cmd:succeed-fail-stop:delegated-tasks.stop",
          request: { type: "delegated-tasks.stop" },
        };
        const retriedRequests = yield* Ref.make<
          ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2 | undefined>
        >([]);
        let claimedOnce = false;
        const workerLayer = EffectWorker.layer.pipe(
          Layer.provide(
            Layer.merge(
              layerExecutorFor({
                events,
                threads: {
                  stopDelegatedTasks: (input) =>
                    Effect.sync(() => {
                      input.progress?.excludedStopThreadIds.add(idleChildId);
                      input.progress?.settledSubtreeThreadIds.add(idleChildId);
                    }),
                },
              }),
              Layer.mock(EffectOutbox.EffectOutboxV2)({
                claimNext: () =>
                  Effect.sync(() => {
                    if (claimedOnce) return Option.none();
                    claimedOnce = true;
                    return Option.some(stopEffect);
                  }),
                get: () => Effect.succeedSome(stopEffect),
                awaitCancellation: () => Effect.never,
                clearCancellation: () => Effect.void,
                succeed: () =>
                  Effect.fail(
                    new EffectOutbox.EffectOutboxError({
                      operation: "succeed",
                      effectId: stopEffect.id,
                      cause: new Error("transient succeed write error"),
                    }),
                  ),
                fail: () => Effect.succeed(true),
                retry: ({ request }) =>
                  Ref.update(retriedRequests, (current) => [...current, request]).pipe(
                    Effect.as(true),
                  ),
              }),
            ),
          ),
        );
        const exit = yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          return yield* Effect.exit(worker.runOnce());
        }).pipe(Effect.provide(workerLayer));
        assert.isTrue(Exit.isFailure(exit));
        const saved = yield* Ref.get(retriedRequests);
        assert.deepEqual(saved, [
          {
            type: "delegated-tasks.stop",
            excludedStopThreadIds: [idleChildId],
            settledSubtreeThreadIds: [idleChildId],
          },
        ]);
      }

      // 2. Failed terminal `fail` write recovers via terminalizeClaim with modeRefusal intact.
      {
        const stopEffect: EffectOutbox.OrchestrationEffectV2 = {
          ...restartEffect(now, { type: "detach" }),
          id: "effect:cmd:mode-refusal-recovery:delegated-tasks.stop",
          request: {
            type: "delegated-tasks.stop",
            modeLimit: { runtimeMode: "approval-required", interactionMode: "default" },
          },
        };
        const failedRequests = yield* Ref.make<
          ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2 | undefined>
        >([]);
        let claimedOnce = false;
        let failAttempts = 0;
        const workerLayer = EffectWorker.layer.pipe(
          Layer.provide(
            Layer.merge(
              layerExecutorFor({
                events,
                threads: {
                  stopDelegatedTasks: () =>
                    Effect.fail(
                      new OrchestratorThreadAboveModeLimitError({
                        commandId: stopEffect.commandId,
                        threadId: refusedChildId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      }),
                    ),
                },
              }),
              Layer.mock(EffectOutbox.EffectOutboxV2)({
                claimNext: () =>
                  Effect.sync(() => {
                    if (claimedOnce) return Option.none();
                    claimedOnce = true;
                    return Option.some(stopEffect);
                  }),
                get: () => Effect.succeedSome(stopEffect),
                awaitCancellation: () => Effect.never,
                clearCancellation: () => Effect.void,
                succeed: () => Effect.succeed(true),
                retry: () => Effect.succeed(true),
                fail: ({ request }) =>
                  Effect.suspend(() => {
                    failAttempts += 1;
                    if (failAttempts === 1) {
                      return Effect.fail(
                        new EffectOutbox.EffectOutboxError({
                          operation: "fail",
                          effectId: stopEffect.id,
                          cause: new Error("transient fail write error"),
                        }),
                      );
                    }
                    return Ref.update(failedRequests, (current) => [...current, request]).pipe(
                      Effect.as(true),
                    );
                  }),
              }),
            ),
          ),
        );
        const exit = yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          return yield* Effect.exit(worker.runOnce());
        }).pipe(Effect.provide(workerLayer));
        assert.isTrue(Exit.isFailure(exit));
        const saved = yield* Ref.get(failedRequests);
        assert.deepEqual(saved, [
          {
            type: "delegated-tasks.stop",
            modeLimit: { runtimeMode: "approval-required", interactionMode: "default" },
            modeRefusal: {
              threadId: refusedChildId,
              mode: "runtime",
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          },
        ]);
      }

      // 3. When both initial retry and immediate requeueClaim fail with transient non-lock DB errors,
      // bounded background lease recovery releases the lease once the DB recovers within budget.
      {
        const stopEffect: EffectOutbox.OrchestrationEffectV2 = {
          ...restartEffect(now, { type: "detach" }),
          id: "effect:cmd:worker-bg-lease-recovery:delegated-tasks.stop",
          request: { type: "delegated-tasks.stop" },
        };
        const recoveredRequests = yield* Ref.make<
          ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2 | undefined>
        >([]);
        let claimedOnce = false;
        let retryAttempts = 0;
        const workerLayer = EffectWorker.layer.pipe(
          Layer.provide(
            Layer.merge(
              layerExecutorFor({
                events,
                threads: {
                  stopDelegatedTasks: (input) =>
                    Effect.sync(() => {
                      input.progress?.excludedStopThreadIds.add(idleChildId);
                    }).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new OrchestratorDispatchError({
                            commandId: stopEffect.commandId,
                            commandType: "thread.stop",
                            cause: "transient stop error",
                          }),
                        ),
                      ),
                    ),
                },
              }),
              Layer.mock(EffectOutbox.EffectOutboxV2)({
                claimNext: () =>
                  Effect.sync(() => {
                    if (claimedOnce) return Option.none();
                    claimedOnce = true;
                    return Option.some(stopEffect);
                  }),
                get: () => Effect.succeedSome(stopEffect),
                awaitCancellation: () => Effect.never,
                clearCancellation: () => Effect.void,
                succeed: () => Effect.succeed(true),
                fail: () => Effect.succeed(true),
                retry: ({ request }) =>
                  Effect.suspend(() => {
                    retryAttempts += 1;
                    // Attempts 1 (initial retry) and 2 (immediate requeueClaim) fail with non-lock errors;
                    // attempt 3 (bounded background lease recovery) succeeds once DB recovers.
                    if (retryAttempts <= 2) {
                      return Effect.fail(
                        new EffectOutbox.EffectOutboxError({
                          operation: "retry",
                          effectId: stopEffect.id,
                          cause: new Error("temporary non-lock DB outage"),
                        }),
                      );
                    }
                    return Ref.update(recoveredRequests, (current) => [...current, request]).pipe(
                      Effect.as(true),
                    );
                  }),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const exit = yield* Effect.exit(worker.runOnce());
          assert.isTrue(Exit.isFailure(exit));
          assert.equal(retryAttempts, 2);
          yield* TestClock.adjust("200 millis");
          yield* Effect.yieldNow;
          const saved = yield* Ref.get(recoveredRequests);
          assert.deepEqual(saved, [
            {
              type: "delegated-tasks.stop",
              excludedStopThreadIds: [idleChildId],
            },
          ]);
        }).pipe(Effect.provide(workerLayer));
      }
    }),
);

it.effect(
  "stops bounded background lease-release retries under persistent DB outage and recovers via durable lease expiry",
  () =>
    Effect.gen(function* () {
      const realOutbox = yield* EffectOutbox.EffectOutboxV2;
      const outage = yield* Ref.make(true);
      const releaseAttempts = yield* Ref.make<Record<string, number>>({});
      const executed = yield* Ref.make<ReadonlyArray<string>>([]);
      const failWhileDown =
        <I extends { readonly effectId: string }, A>(
          operation: string,
          track: boolean,
          fallback: (input: I) => Effect.Effect<A, EffectOutbox.EffectOutboxError>,
        ) =>
        (input: I) =>
          Ref.get(outage).pipe(
            Effect.flatMap((down) =>
              !down
                ? fallback(input)
                : (track
                    ? Ref.update(releaseAttempts, (counts) => ({
                        ...counts,
                        [input.effectId]: (counts[input.effectId] ?? 0) + 1,
                      }))
                    : Effect.void
                  ).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new EffectOutbox.EffectOutboxError({
                          operation,
                          effectId: input.effectId,
                          cause: new Error("persistent DB outage"),
                        }),
                      ),
                    ),
                  ),
            ),
          );
      const flakyOutbox: EffectOutbox.EffectOutboxV2Shape = {
        ...realOutbox,
        succeed: failWhileDown("succeed", false, realOutbox.succeed),
        retry: failWhileDown("retry", true, realOutbox.retry),
        fail: failWhileDown("fail", true, realOutbox.fail),
      };

      const replayThread = ThreadId.make("thread:bounded-lease-expiry:replay");
      const processThread = ThreadId.make("thread:bounded-lease-expiry:process");
      yield* realOutbox.enqueue([
        {
          id: "effect:b:replay",
          commandId: CommandId.make("cmd:b1"),
          threadId: replayThread,
          request: { type: "terminal.cleanup" },
        },
        {
          id: "effect:b:replay-next",
          commandId: CommandId.make("cmd:b2"),
          threadId: replayThread,
          request: { type: "preview.cleanup" },
        },
        {
          id: "effect:b:process",
          commandId: CommandId.make("cmd:b3"),
          threadId: processThread,
          request: { type: "provider-turn.start", runId: RunId.make("run:b") },
        },
        {
          id: "effect:b:process-next",
          commandId: CommandId.make("cmd:b4"),
          threadId: processThread,
          request: { type: "preview.cleanup" },
        },
      ]);

      const workerLayer = EffectWorker.layerWithOptions({
        workerId: "bounded-expiry-worker",
        leaseDurationMs: 5_000,
        leaseRelease: {
          maxAttempts: 3,
          maxDurationMs: 2_000,
          initialDelayMs: 200,
          maxDelayMs: 400,
        },
      }).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(EffectOutbox.EffectOutboxV2, flakyOutbox),
            Layer.succeed(
              EffectWorker.OrchestrationEffectExecutorV2,
              EffectWorker.OrchestrationEffectExecutorV2.of({
                execute: (effect) => Ref.update(executed, (items) => [...items, effect.id]),
              }),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(worker.runOnce())));
        assert.isTrue(Exit.isFailure(yield* Effect.exit(worker.runOnce())));

        // 1 immediate recovery attempt + 3 bounded background attempts (200 + 400 + 400 = 1000ms).
        yield* TestClock.adjust(Duration.millis(1_500));
        const countsAfterBudget = yield* Ref.get(releaseAttempts);
        assert.strictEqual(countsAfterBudget["effect:b:replay"], 4);
        assert.strictEqual(countsAfterBudget["effect:b:process"], 4);

        // Advancing further proves background fibers exited instead of retrying forever.
        yield* TestClock.adjust(Duration.millis(2_000));
        assert.deepEqual(yield* Ref.get(releaseAttempts), countsAfterBudget);

        // DB recovers and lease expires at t = 5_000ms.
        yield* Ref.set(outage, false);
        yield* TestClock.adjust(Duration.millis(1_500));
        assert.strictEqual(yield* worker.drain(), 3);
      }).pipe(Effect.provide(workerLayer));

      const ran = yield* Ref.get(executed);
      assert.strictEqual(ran.filter((id) => id === "effect:b:replay").length, 2);
      assert.strictEqual(ran.filter((id) => id === "effect:b:process").length, 1);
      assert.include(ran, "effect:b:replay-next");
      assert.include(ran, "effect:b:process-next");
      assert.strictEqual(
        Option.getOrThrow(yield* realOutbox.get("effect:b:process")).status,
        "cancelled",
      );
      for (const id of ["effect:b:replay", "effect:b:replay-next", "effect:b:process-next"]) {
        const row = Option.getOrThrow(yield* realOutbox.get(id));
        assert.strictEqual(row.status, "succeeded");
        assert.isNull(row.leaseExpiresAt);
      }
    }).pipe(
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);

it.effect(
  "bounds lease-release concurrency, deduplicates per effectId, and enforces the wall-clock deadline",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scheduler = yield* EffectLeaseRecovery.makeLeaseReleaseScheduler({
          maxAttempts: 3,
          maxDurationMs: 2_000,
          initialDelayMs: 100,
          maxDelayMs: 200,
          maxConcurrency: 2,
        });
        let active = 0;
        let maxActive = 0;
        const attemptsByEffect = new Map<string, number>();
        const failingRelease = (effectId: string) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              active += 1;
              maxActive = Math.max(maxActive, active);
              attemptsByEffect.set(effectId, (attemptsByEffect.get(effectId) ?? 0) + 1);
            }),
            () =>
              Effect.sleep(Duration.millis(50)).pipe(
                Effect.andThen(
                  Effect.fail(new EffectOutbox.EffectOutboxError({ operation: "retry", effectId })),
                ),
              ),
            () =>
              Effect.sync(() => {
                active -= 1;
              }),
          );

        const effectIds = Array.from({ length: 6 }, (_, i) => `effect:concurrent:${i}`);
        for (const effectId of effectIds) {
          yield* scheduler.schedule({
            effectId,
            operation: "requeue",
            release: failingRelease(effectId),
          });
          yield* scheduler.schedule({
            effectId,
            operation: "requeue",
            release: failingRelease(effectId),
          });
        }
        yield* TestClock.adjust(Duration.millis(3_000));
        assert.strictEqual(active, 0);
        assert.isAtMost(maxActive, 2);
        for (const effectId of effectIds) assert.strictEqual(attemptsByEffect.get(effectId), 3);

        let postCleanupAttempted = false;
        yield* scheduler.schedule({
          effectId: effectIds[0]!,
          operation: "requeue",
          release: Effect.sync(() => {
            postCleanupAttempted = true;
            return true;
          }),
        });
        yield* TestClock.adjust(Duration.millis(100));
        assert.isTrue(postCleanupAttempted);

        const tightScheduler = yield* EffectLeaseRecovery.makeLeaseReleaseScheduler({
          maxAttempts: 10,
          maxDurationMs: 500,
          initialDelayMs: 100,
          maxDelayMs: 100,
          maxConcurrency: 1,
        });
        let slowAttempts = 0;
        yield* tightScheduler.schedule({
          effectId: "effect:deadline-cut",
          operation: "requeue",
          release: Effect.sync(() => {
            slowAttempts += 1;
          }).pipe(
            Effect.andThen(Effect.sleep(Duration.millis(250))),
            Effect.andThen(
              Effect.fail(
                new EffectOutbox.EffectOutboxError({
                  operation: "retry",
                  effectId: "effect:deadline-cut",
                }),
              ),
            ),
          ),
        });
        yield* TestClock.adjust(Duration.millis(2_000));
        assert.strictEqual(slowAttempts, 2);
      }),
    ),
);

it.effect(
  "wakes an idle daemon automatically at lease_expires_at to reclaim an abandoned lease",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const abandonedId = "effect:daemon-lease-wake:1";
      const recovered = yield* Deferred.make<void>();
      yield* outbox.enqueue([
        {
          id: abandonedId,
          commandId: CommandId.make("cmd:daemon-wake"),
          threadId: ThreadId.make("thread:daemon-wake"),
          request: { type: "terminal.cleanup" },
        },
      ]);
      assert.isTrue(
        Option.isSome(
          yield* outbox.claimById({
            effectId: abandonedId,
            workerId: "crashed",
            leaseDurationMs: 2_000,
          }),
        ),
      );

      const daemonWorkerLayer = EffectWorker.layerWithOptions({
        workerId: "daemon-wake",
        leaseDurationMs: 2_000,
      }).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
            Layer.succeed(
              EffectWorker.OrchestrationEffectExecutorV2,
              EffectWorker.OrchestrationEffectExecutorV2.of({
                execute: (effect) =>
                  effect.id === abandonedId
                    ? Deferred.succeed(recovered, undefined).pipe(Effect.asVoid)
                    : Effect.void,
              }),
            ),
          ),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({
            concurrency: 1,
            livenessPollIntervalMs: 60_000,
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          const waitRecovered = yield* Deferred.await(recovered).pipe(
            Effect.timeoutOption(Duration.millis(5_000)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.millis(2_000));
          assert.isTrue(Option.isSome(yield* Fiber.join(waitRecovered)));
        }),
      ).pipe(Effect.provide(daemonWorkerLayer));
      assert.strictEqual(Option.getOrThrow(yield* outbox.get(abandonedId)).status, "succeeded");
    }).pipe(
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);

it.effect(
  "generation-fences same-worker stale settlements and deduplicates background lease releases per claim generation",
  () =>
    Effect.gen(function* () {
      const realOutbox = yield* EffectOutbox.EffectOutboxV2;
      const renewBlocked = yield* Ref.make(true);
      const effectId = "effect:worker-gen-fence:1";
      yield* realOutbox.enqueue([
        {
          id: effectId,
          commandId: CommandId.make("cmd:worker-gen-fence"),
          threadId: ThreadId.make("thread:worker-gen-fence"),
          request: { type: "terminal.cleanup" },
        },
      ]);

      const attempt1Started = yield* Deferred.make<void>();
      const releaseAttempt1 = yield* Deferred.make<void>();
      const attempt2Started = yield* Deferred.make<void>();
      const releaseAttempt2 = yield* Deferred.make<void>();

      const flakyOutbox: EffectOutbox.EffectOutboxV2Shape = {
        ...realOutbox,
        renewLease: (input) =>
          Ref.get(renewBlocked).pipe(
            Effect.flatMap((blocked) =>
              blocked
                ? Effect.fail(
                    new EffectOutbox.EffectOutboxError({
                      operation: "renew-lease",
                      effectId: input.effectId,
                      cause: new Error("temporary DB outage during renewal"),
                    }),
                  )
                : realOutbox.renewLease(input),
            ),
          ),
      };

      const workerLayer = EffectWorker.layerWithOptions({
        workerId: "same-worker",
        leaseDurationMs: 1_000,
      }).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(EffectOutbox.EffectOutboxV2, flakyOutbox),
            Layer.succeed(
              EffectWorker.OrchestrationEffectExecutorV2,
              EffectWorker.OrchestrationEffectExecutorV2.of({
                execute: (effect) =>
                  effect.attemptCount === 1
                    ? Deferred.succeed(attempt1Started, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseAttempt1)),
                      )
                    : Deferred.succeed(attempt2Started, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseAttempt2)),
                      ),
              }),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const attempt1Fiber = yield* worker.runOnce().pipe(Effect.forkChild);
        yield* Deferred.await(attempt1Started);

        // Lease expires while renewal fails; DB recovers and same workerId reclaims attempt 2.
        yield* TestClock.adjust(Duration.millis(1_000));
        yield* Ref.set(renewBlocked, false);
        const attempt2Fiber = yield* worker.runOnce().pipe(Effect.forkChild);
        yield* Deferred.await(attempt2Started);

        const duringAttempt2 = Option.getOrThrow(yield* realOutbox.get(effectId));
        assert.strictEqual(duringAttempt2.status, "running");
        assert.strictEqual(duringAttempt2.attemptCount, 2);

        // Stale attempt 1 finishes after attempt 2 holds the lease under the same workerId.
        yield* Deferred.succeed(releaseAttempt1, undefined);
        const attempt1Exit = yield* Fiber.await(attempt1Fiber);
        assert.isTrue(Exit.isFailure(attempt1Exit));

        // Attempt 2's active claim must remain intact.
        const stillRunningAttempt2 = Option.getOrThrow(yield* realOutbox.get(effectId));
        assert.strictEqual(stillRunningAttempt2.status, "running");
        assert.strictEqual(stillRunningAttempt2.attemptCount, 2);
        assert.strictEqual(stillRunningAttempt2.leaseOwner, "same-worker");

        yield* Deferred.succeed(releaseAttempt2, undefined);
        assert.isTrue(yield* Fiber.join(attempt2Fiber));
        assert.strictEqual(Option.getOrThrow(yield* realOutbox.get(effectId)).status, "succeeded");
      }).pipe(Effect.provide(workerLayer));

      // Scheduler dedupes same (effectId, attemptCount) while allowing attempt 2 alongside attempt 1.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const scheduler = yield* EffectLeaseRecovery.makeLeaseReleaseScheduler({
            maxAttempts: 1,
            maxDurationMs: 2_000,
            initialDelayMs: 100,
            maxDelayMs: 100,
            maxConcurrency: 2,
          });
          const runs: Array<number> = [];
          const scheduleRelease = (attemptCount: number) =>
            scheduler.schedule({
              effectId,
              attemptCount,
              operation: "requeue",
              release: Effect.sync(() => {
                runs.push(attemptCount);
                return true;
              }),
            });
          yield* scheduleRelease(1);
          yield* scheduleRelease(1);
          yield* scheduleRelease(2);
          yield* TestClock.adjust(Duration.millis(200));
          assert.sameMembers(runs, [1, 2]);
        }),
      );
    }).pipe(
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);

it.effect(
  "preserves a replacement claim's cancellation signal after a stale expired attempt finishes",
  () =>
    Effect.gen(function* () {
      const realOutbox = yield* EffectOutbox.EffectOutboxV2;
      const renewBlocked = yield* Ref.make(true);
      const threadId = ThreadId.make("thread:worker-cancel-fence");
      const effectId = "effect:worker-cancel-fence:1";
      yield* realOutbox.enqueue([
        {
          id: effectId,
          commandId: CommandId.make("cmd:worker-cancel-fence"),
          threadId,
          request: { type: "terminal.cleanup" },
        },
      ]);

      const attempt1Started = yield* Deferred.make<void>();
      const releaseAttempt1 = yield* Deferred.make<void>();
      const attempt2Started = yield* Deferred.make<void>();
      const attempt2Interrupted = yield* Deferred.make<void>();

      const flakyOutbox: EffectOutbox.EffectOutboxV2Shape = {
        ...realOutbox,
        renewLease: (input) =>
          Ref.get(renewBlocked).pipe(
            Effect.flatMap((blocked) =>
              blocked
                ? Effect.fail(
                    new EffectOutbox.EffectOutboxError({
                      operation: "renew-lease",
                      effectId: input.effectId,
                      cause: new Error("temporary DB outage during renewal"),
                    }),
                  )
                : realOutbox.renewLease(input),
            ),
          ),
      };

      const workerLayer = EffectWorker.layerWithOptions({
        workerId: "same-worker-cancel",
        leaseDurationMs: 1_000,
      }).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(EffectOutbox.EffectOutboxV2, flakyOutbox),
            Layer.succeed(
              EffectWorker.OrchestrationEffectExecutorV2,
              EffectWorker.OrchestrationEffectExecutorV2.of({
                execute: (effect) =>
                  effect.attemptCount === 1
                    ? Deferred.succeed(attempt1Started, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseAttempt1)),
                      )
                    : Deferred.succeed(attempt2Started, undefined).pipe(
                        Effect.andThen(
                          Effect.never.pipe(
                            Effect.onInterrupt(() =>
                              Deferred.succeed(attempt2Interrupted, undefined).pipe(Effect.asVoid),
                            ),
                          ),
                        ),
                      ),
              }),
            ),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const attempt1Fiber = yield* worker.runOnce().pipe(Effect.forkChild);
        yield* Deferred.await(attempt1Started);

        yield* TestClock.adjust(Duration.millis(1_000));
        yield* Ref.set(renewBlocked, false);
        const attempt2Fiber = yield* worker.runOnce().pipe(Effect.forkChild);
        yield* Deferred.await(attempt2Started);

        // Stale attempt 1 exits after attempt 2 armed its cancellation waiter.
        yield* Deferred.succeed(releaseAttempt1, undefined);
        const attempt1Exit = yield* Fiber.await(attempt1Fiber);
        assert.isTrue(Exit.isFailure(attempt1Exit));

        // Cancelling the unsettled effect must still interrupt attempt 2's active executor.
        const cancelledIds = yield* realOutbox.cancelUnsettled({
          threadId,
          effectTypes: ["terminal.cleanup"],
          reason: "thread deleted",
        });
        assert.deepEqual(cancelledIds, [effectId]);
        yield* realOutbox.signalCancellations(cancelledIds);

        const waitInterrupted = yield* Deferred.await(attempt2Interrupted).pipe(
          Effect.timeoutOption(Duration.millis(500)),
          Effect.forkChild,
        );
        yield* TestClock.adjust(Duration.millis(500));
        assert.isTrue(Option.isSome(yield* Fiber.join(waitInterrupted)));
        assert.isTrue(yield* Fiber.join(attempt2Fiber));
        assert.strictEqual(Option.getOrThrow(yield* realOutbox.get(effectId)).status, "cancelled");
      }).pipe(Effect.provide(workerLayer));
    }).pipe(
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);

it.effect(
  "does not spin an idle daemon when an expired running row has an unknown effect_type",
  () =>
    Effect.gen(function* () {
      const realOutbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const unknownId = "effect:daemon-unknown:1";
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const expiresIso = DateTime.formatIso(DateTime.add(now, { milliseconds: 1_000 }));
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id,
          command_id,
          thread_id,
          effect_type,
          payload_json,
          status,
          attempt_count,
          available_at,
          lease_owner,
          lease_expires_at,
          created_at,
          updated_at
        )
        VALUES (
          ${unknownId},
          'cmd:daemon-unknown',
          'thread:daemon-unknown',
          'future-build.unknown-effect',
          '{"type":"future-build.unknown-effect"}',
          'running',
          1,
          ${nowIso},
          'future-worker',
          ${expiresIso},
          ${nowIso},
          ${nowIso}
        )
      `;

      let leaseExpiryReads = 0;
      const countingOutbox: EffectOutbox.EffectOutboxV2Shape = {
        ...realOutbox,
        nextLeaseExpiryAt: Effect.sync(() => {
          leaseExpiryReads += 1;
        }).pipe(Effect.andThen(realOutbox.nextLeaseExpiryAt)),
      };

      const daemonWorkerLayer = EffectWorker.layerWithOptions({
        workerId: "daemon-unknown",
        leaseDurationMs: 2_000,
      }).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(EffectOutbox.EffectOutboxV2, countingOutbox),
            Layer.succeed(
              EffectWorker.OrchestrationEffectExecutorV2,
              EffectWorker.OrchestrationEffectExecutorV2.of({
                execute: () => Effect.void,
              }),
            ),
          ),
        ),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({
            concurrency: 1,
            livenessPollIntervalMs: 60_000,
          }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.millis(1_000));
          yield* TestClock.adjust(Duration.millis(5_000));
        }),
      ).pipe(Effect.provide(daemonWorkerLayer));

      const rows = yield* sql<{ readonly status: string }>`
        SELECT status
        FROM orchestration_v2_effect_outbox
        WHERE effect_id = ${unknownId}
      `;
      assert.strictEqual(rows[0]?.status, "failed");
      assert.isTrue(Option.isNone(yield* realOutbox.nextLeaseExpiryAt));
      assert.isAtMost(leaseExpiryReads, 5);
    }).pipe(
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);
