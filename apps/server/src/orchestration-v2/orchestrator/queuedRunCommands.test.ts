import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type {
  CommandId,
  MessageId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";

import type { PendingOrchestrationEffectV2 } from "../EffectOutbox.ts";
import { OrchestratorDispatchError } from "./errors.ts";
import {
  WORKSPACE_PREPARATION_INPUT,
  createQueuedRunCommandHandlers,
  followsCurrentConversation,
  nextQueuedRun,
  preparedRunState,
  queueTailModelSelection,
  queuedRunCancellationEvents,
  queuedRunModelSelection,
  withoutPreparationResult,
} from "./queuedRunCommands.ts";
import {
  TEST_NOW,
  TEST_SELECTION_A,
  TEST_SELECTION_B,
  makeTestAttempt,
  makeTestEmit,
  makeTestMessage,
  makeTestNode,
  makeTestProjection,
  makeTestProviderThread,
  makeTestRun,
  makeTestThread,
  pickProjectionRecords,
  testIdAllocator,
} from "./testFixtures.ts";

const makePreparationItem = (
  overrides: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> => ({
  id: "item-prep-1" as TurnItemId,
  threadId: "thread-1" as ThreadId,
  runId: "run-1" as RunId,
  nodeId: "node-1" as ReturnType<typeof makeTestNode>["id"],
  providerThreadId: "pt-1" as ReturnType<typeof makeTestProviderThread>["id"],
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running",
  title: WORKSPACE_PREPARATION_INPUT,
  startedAt: TEST_NOW,
  completedAt: null,
  updatedAt: TEST_NOW,
  type: "command_execution",
  input: WORKSPACE_PREPARATION_INPUT,
  ...overrides,
});

const makeHandlers = (options: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly stopReached?: boolean;
  readonly onCancelEmit?: () => void;
  readonly onDisposeCohort?: () => void;
}) => {
  const projection = makeTestProjection({
    runs: options.runs,
    messages: options.messages ?? [],
  });

  return createQueuedRunCommandHandlers({
    projectionStore: {
      getThreadRecords: (_threadId, fields) =>
        Effect.succeed(pickProjectionRecords(projection, fields)),
    },
    idAllocator: testIdAllocator,
    runtimePolicy: {
      resolve: () => Effect.die("runtimePolicy.resolve must not run in early-return test"),
    },
    checkpointService: {
      prepareRootRunScope: () =>
        Effect.die("checkpointService.prepareRootRunScope must not run in early-return test"),
    },
    quotaRoutingOption: Option.none(),
    loadProjectionForCommand: (_command, fields) =>
      Effect.succeed(pickProjectionRecords(projection, fields)),
    emit: (events) => makeTestEmit(events),
    nextTurnItemOrdinal: () => Effect.succeed(1),
    stopReachedRun: () => Effect.succeed(options.stopReached ?? false),
    limitForbidsParkedSteer: Effect.succeed(false),
    ensureGoalCommandSupported: () => Effect.void,
    emitQueuedRunCancellation: () =>
      Effect.sync(() => {
        options.onCancelEmit?.();
      }),
    disposeDelegatedCompletionCohort: () =>
      Effect.sync(() => {
        options.onDisposeCohort?.();
      }),
    resolvePreTurnQuotaSwitch: () => Effect.succeed({ status: "stay" as const }),
  });
};

describe("orchestrator/queuedRunCommands", () => {
  it("strips preparation result fields cleanly", () => {
    const item = makePreparationItem({
      output: "failed",
      exitCode: 1,
      outputIndicatesFailure: true,
      title: "Workspace preparation failed",
    });

    const cleaned = withoutPreparationResult(item);
    expect(cleaned).not.toHaveProperty("output");
    expect(cleaned).not.toHaveProperty("exitCode");
    expect(cleaned).not.toHaveProperty("outputIndicatesFailure");
    expect(cleaned.input).toBe(WORKSPACE_PREPARATION_INPUT);
  });

  it("skips queueHeld runs in nextQueuedRun and resolves conversation-following model selections", () => {
    const heldRun = makeTestRun({ id: "run-held" as RunId, queuePosition: 1, queueHeld: true });
    const readyRun = makeTestRun({
      id: "run-ready" as RunId,
      queuePosition: 2,
      userMessageId: "msg-follow" as MessageId,
      modelSelection: TEST_SELECTION_A,
    });
    const followMessage = makeTestMessage({
      id: "msg-follow" as MessageId,
      followsThreadSelection: true,
    });
    const thread = makeTestThread({ modelSelection: TEST_SELECTION_B });

    expect(nextQueuedRun({ runs: [heldRun, readyRun], messages: [followMessage] })?.id).toBe(
      "run-ready",
    );
    expect(followsCurrentConversation(followMessage)).toBe(true);
    expect(queuedRunModelSelection({ thread, messages: [followMessage] }, readyRun)).toEqual(
      TEST_SELECTION_B,
    );
    expect(
      queueTailModelSelection({ thread, runs: [readyRun], messages: [followMessage] }),
    ).toEqual(TEST_SELECTION_B);
  });

  it("emits cancellation events for run, attempt, and root node when present", () => {
    const run = makeTestRun();
    const node = makeTestNode();
    const attempt = makeTestAttempt();

    const fullEvents = queuedRunCancellationEvents(
      { nodes: [node], attempts: [attempt] },
      run,
      TEST_NOW,
    );
    expect(fullEvents.map((e) => e.type)).toEqual([
      "run.updated",
      "run-attempt.updated",
      "node.updated",
    ]);

    const runOnlyEvents = queuedRunCancellationEvents({ nodes: [], attempts: [] }, run, TEST_NOW);
    expect(runOnlyEvents.map((e) => e.type)).toEqual(["run.updated"]);
  });

  it("validates preparedRunState for preparing vs retry commands", () => {
    const preparingRun = makeTestRun({ status: "preparing" });
    const failedRun = makeTestRun({ status: "failed" });
    const baseProjection = {
      attempts: [makeTestAttempt()],
      nodes: [makeTestNode()],
      providerThreads: [makeTestProviderThread()],
      turnItems: [makePreparationItem()],
    };

    const releaseCmd = {
      type: "prepared-run.release" as const,
      commandId: "cmd-1" as CommandId,
      threadId: "thread-1" as ThreadId,
      runId: "run-1" as RunId,
    };
    const retryCmd = {
      type: "prepared-run.retry" as const,
      commandId: "cmd-2" as CommandId,
      threadId: "thread-1" as ThreadId,
      runId: "run-1" as RunId,
    };

    expect(
      preparedRunState(releaseCmd, { ...baseProjection, runs: [preparingRun] }),
    ).not.toBeNull();
    expect(preparedRunState(releaseCmd, { ...baseProjection, runs: [failedRun] })).toBeNull();
    expect(preparedRunState(retryCmd, { ...baseProjection, runs: [failedRun] })).not.toBeNull();
    expect(preparedRunState(retryCmd, { ...baseProjection, runs: [preparingRun] })).toBeNull();
  });

  it.effect("rejects late run.output.submit after thread stop without emitting events", () =>
    Effect.gen(function* () {
      const activeRunWithOutputSchema = makeTestRun({
        status: "running",
        outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      });
      const handlers = makeHandlers({
        runs: [activeRunWithOutputSchema],
        stopReached: true,
      });
      const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);

      const result = yield* Effect.result(
        handlers.dispatchRunOutputSubmit(
          {
            type: "run.output.submit",
            commandId: "cmd-output-late" as CommandId,
            threadId: "thread-1" as ThreadId,
            runId: "run-1" as RunId,
            value: { ok: true },
          },
          events,
        ),
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(OrchestratorDispatchError);
        expect(String(result.failure.cause)).toContain("was stopped");
      }
      expect(yield* Ref.get(events)).toEqual([]);
    }),
  );

  it.effect(
    "rejects late queued-run.edit and prepared-run.release on terminal runs without writing events or effects",
    () =>
      Effect.gen(function* () {
        const cancelledRun = makeTestRun({ status: "cancelled", queuePosition: null });
        const handlers = makeHandlers({
          runs: [cancelledRun],
          messages: [makeTestMessage({ id: cancelledRun.userMessageId, runId: cancelledRun.id })],
        });

        const editEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        const editEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
        const editResult = yield* Effect.result(
          handlers.dispatchQueuedRunEdit(
            {
              type: "queued-run.edit",
              commandId: "cmd-edit-late" as CommandId,
              threadId: "thread-1" as ThreadId,
              runId: "run-1" as RunId,
              text: "updated prompt",
            },
            editEvents,
            editEffects,
          ),
        );

        expect(editResult._tag).toBe("Failure");
        if (editResult._tag === "Failure") {
          expect(editResult.failure).toBeInstanceOf(OrchestratorDispatchError);
          expect(editResult.failure.cause).toBe(`Run ${cancelledRun.id} is not queued.`);
        }
        expect(yield* Ref.get(editEvents)).toEqual([]);
        expect(yield* Ref.get(editEffects)).toEqual([]);

        const releaseEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        const releaseEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
        const releaseResult = yield* Effect.result(
          handlers.dispatchPreparedRunRelease(
            {
              type: "prepared-run.release",
              commandId: "cmd-release-late" as CommandId,
              threadId: "thread-1" as ThreadId,
              runId: "run-1" as RunId,
            },
            releaseEvents,
            releaseEffects,
          ),
        );

        expect(releaseResult._tag).toBe("Failure");
        if (releaseResult._tag === "Failure") {
          expect(releaseResult.failure).toBeInstanceOf(OrchestratorDispatchError);
        }
        expect(yield* Ref.get(releaseEvents)).toEqual([]);
        expect(yield* Ref.get(releaseEffects)).toEqual([]);
      }),
  );

  it.effect(
    "rejects duplicate queued-run.cancel and queued-run.reorder on already-cancelled runs without side effects",
    () =>
      Effect.gen(function* () {
        let cancelEmissions = 0;
        let cohortDisposals = 0;
        const cancelledRun = makeTestRun({ status: "cancelled", queuePosition: null });
        const handlers = makeHandlers({
          runs: [cancelledRun],
          onCancelEmit: () => {
            cancelEmissions += 1;
          },
          onDisposeCohort: () => {
            cohortDisposals += 1;
          },
        });

        const cancelEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        const cancelResult = yield* Effect.result(
          handlers.dispatchQueuedRunCancel(
            {
              type: "queued-run.cancel",
              commandId: "cmd-cancel-dup" as CommandId,
              threadId: "thread-1" as ThreadId,
              runId: "run-1" as RunId,
            },
            cancelEvents,
          ),
        );

        expect(cancelResult._tag).toBe("Failure");
        if (cancelResult._tag === "Failure") {
          expect(cancelResult.failure).toBeInstanceOf(OrchestratorDispatchError);
        }
        expect(cancelEmissions).toBe(0);
        expect(cohortDisposals).toBe(0);
        expect(yield* Ref.get(cancelEvents)).toEqual([]);

        const reorderEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
        const reorderResult = yield* Effect.result(
          handlers.dispatchQueuedRunReorder(
            {
              type: "queued-run.reorder",
              commandId: "cmd-reorder-dup" as CommandId,
              threadId: "thread-1" as ThreadId,
              runId: "run-1" as RunId,
              beforeRunId: null,
            },
            reorderEvents,
          ),
        );

        expect(reorderResult._tag).toBe("Failure");
        if (reorderResult._tag === "Failure") {
          expect(reorderResult.failure).toBeInstanceOf(OrchestratorDispatchError);
        }
        expect(yield* Ref.get(reorderEvents)).toEqual([]);
      }),
  );
});
