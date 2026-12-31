import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import type {
  CommandId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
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

import {
  WORKSPACE_PREPARATION_INPUT,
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
});
