import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type {
  CommandId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import type { CheckpointServiceV2 } from "../CheckpointService.ts";
import type {
  ProjectionRecordField,
  ProjectionRecords,
  ProjectionStoreV2,
} from "../ProjectionStore.ts";
import type { RuntimePolicyV2 } from "../RuntimePolicy.ts";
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

const selectionA: ModelSelection = {
  instanceId: "codex-1" as ProviderInstanceId,
  model: "gpt-5",
};
const selectionB: ModelSelection = {
  instanceId: "claude-1" as ProviderInstanceId,
  model: "claude-sonnet",
};

const makeRun = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run =>
  ({
    id: "run-1" as RunId,
    threadId: "thread-1" as ThreadId,
    ordinal: 1,
    status: "queued",
    queuePosition: 1,
    userMessageId: "msg-1" as MessageId,
    rootNodeId: "node-1" as NodeId,
    activeAttemptId: "attempt-1" as RunAttemptId,
    providerInstanceId: selectionA.instanceId,
    providerThreadId: "pt-1" as ProviderThreadId,
    modelSelection: selectionA,
    ...overrides,
  }) as unknown as OrchestrationV2Run;

const makeHandlers = (options: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly stopReached?: boolean;
  readonly onCancelEmit?: () => void;
  readonly onDisposeCohort?: () => void;
}) => {
  const thread = {
    id: "thread-1" as ThreadId,
    providerInstanceId: selectionA.instanceId,
    modelSelection: selectionA,
    archivedAt: null,
    deletedAt: null,
  } as unknown as OrchestrationV2AppThread;

  const projection = {
    thread,
    runs: options.runs,
    messages: options.messages ?? [],
    nodes: [],
    attempts: [],
    subagents: [],
    turnItems: [],
    providerThreads: [],
  };

  return createQueuedRunCommandHandlers({
    projectionStore: {
      getThreadRecords: () => Effect.succeed(projection),
    } as unknown as typeof ProjectionStoreV2.Service,
    idAllocator: {} as unknown as typeof IdAllocator.IdAllocatorV2.Service,
    runtimePolicy: {} as unknown as typeof RuntimePolicyV2.Service,
    checkpointService: {} as unknown as typeof CheckpointServiceV2.Service,
    quotaRoutingOption: Option.none(),
    loadProjectionForCommand: <K extends ProjectionRecordField>() =>
      Effect.succeed(projection as unknown as ProjectionRecords<K>),
    emit:
      (events) =>
      <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) => {
        const withId = { ...event, id: "evt-1" } as unknown as Event;
        return Ref.update(events, (existing) => [...existing, withId]).pipe(Effect.as(withId));
      },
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
    const item = {
      type: "command_execution" as const,
      input: WORKSPACE_PREPARATION_INPUT,
      output: "failed",
      exitCode: 1,
      outputIndicatesFailure: true,
      title: "Workspace preparation failed",
    } as unknown as Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;

    const cleaned = withoutPreparationResult(item);
    expect(cleaned).not.toHaveProperty("output");
    expect(cleaned).not.toHaveProperty("exitCode");
    expect(cleaned).not.toHaveProperty("outputIndicatesFailure");
    expect(cleaned.input).toBe(WORKSPACE_PREPARATION_INPUT);
  });

  it("skips queueHeld runs in nextQueuedRun and resolves conversation-following model selections", () => {
    const heldRun = makeRun({ id: "run-held" as RunId, queuePosition: 1, queueHeld: true });
    const readyRun = makeRun({
      id: "run-ready" as RunId,
      queuePosition: 2,
      userMessageId: "msg-follow" as MessageId,
      modelSelection: selectionA,
    });
    const followMessage = {
      id: "msg-follow" as MessageId,
      followsThreadSelection: true,
    } as unknown as OrchestrationV2ConversationMessage;
    const thread = { modelSelection: selectionB } as unknown as OrchestrationV2AppThread;

    expect(nextQueuedRun({ runs: [heldRun, readyRun], messages: [followMessage] })?.id).toBe(
      "run-ready",
    );
    expect(followsCurrentConversation(followMessage)).toBe(true);
    expect(queuedRunModelSelection({ thread, messages: [followMessage] }, readyRun)).toEqual(
      selectionB,
    );
    expect(
      queueTailModelSelection({ thread, runs: [readyRun], messages: [followMessage] }),
    ).toEqual(selectionB);
  });

  it("emits cancellation events for run, attempt, and root node when present", () => {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const run = makeRun();
    const node = {
      id: "node-1" as NodeId,
      status: "pending",
    } as unknown as OrchestrationV2ExecutionNode;
    const attempt = {
      id: "attempt-1" as RunAttemptId,
      status: "pending",
    } as unknown as OrchestrationV2RunAttempt;

    const fullEvents = queuedRunCancellationEvents(
      { nodes: [node], attempts: [attempt] },
      run,
      now,
    );
    expect(fullEvents.map((e) => e.type)).toEqual([
      "run.updated",
      "run-attempt.updated",
      "node.updated",
    ]);

    const runOnlyEvents = queuedRunCancellationEvents({ nodes: [], attempts: [] }, run, now);
    expect(runOnlyEvents.map((e) => e.type)).toEqual(["run.updated"]);
  });

  it("validates preparedRunState for preparing vs retry commands", () => {
    const preparingRun = makeRun({ status: "preparing" });
    const failedRun = makeRun({ status: "failed" });
    const baseProjection = {
      attempts: [
        { id: "attempt-1" as RunAttemptId },
      ] as unknown as ReadonlyArray<OrchestrationV2RunAttempt>,
      nodes: [{ id: "node-1" as NodeId }] as unknown as ReadonlyArray<OrchestrationV2ExecutionNode>,
      providerThreads: [
        { id: "pt-1" as ProviderThreadId },
      ] as unknown as ReadonlyArray<OrchestrationV2ProviderThread>,
      turnItems: [
        {
          runId: "run-1" as RunId,
          type: "command_execution" as const,
          input: WORKSPACE_PREPARATION_INPUT,
        },
      ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>,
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
      const activeRunWithOutputSchema = makeRun({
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
    "rejects duplicate queued-run.cancel and queued-run.reorder on already-cancelled runs without side effects",
    () =>
      Effect.gen(function* () {
        let cancelEmissions = 0;
        let cohortDisposals = 0;
        const cancelledRun = makeRun({ status: "cancelled", queuePosition: null });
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
