import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type {
  EventId,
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
  OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import {
  emptyProjection,
  type ProjectionRecordField,
  type ProjectionRecords,
} from "../ProjectionStore.ts";

export const TEST_NOW = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

export const TEST_SELECTION_A: ModelSelection = {
  instanceId: "codex-1" as ProviderInstanceId,
  model: "gpt-5",
};

export const TEST_SELECTION_B: ModelSelection = {
  instanceId: "claude-1" as ProviderInstanceId,
  model: "claude-sonnet",
};

export const makeTestThread = (
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  id: "thread-1" as ThreadId,
  projectId: "project-1" as ProjectId,
  title: "Test thread",
  providerInstanceId: TEST_SELECTION_A.instanceId,
  modelSelection: TEST_SELECTION_A,
  runtimeMode: "auto",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    rootThreadId: "thread-1" as ThreadId,
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

export const makeTestMessage = (
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id: "msg-1" as MessageId,
  threadId: "thread-1" as ThreadId,
  runId: null,
  nodeId: null,
  role: "user",
  text: "notice",
  attachments: [],
  streaming: false,
  createdBy: "agent",
  creationSource: "server",
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
  ...overrides,
});

export const makeTestRun = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: "run-1" as RunId,
  threadId: "thread-1" as ThreadId,
  ordinal: 1,
  providerInstanceId: TEST_SELECTION_A.instanceId,
  modelSelection: TEST_SELECTION_A,
  providerThreadId: "pt-1" as ProviderThreadId,
  userMessageId: "msg-1" as MessageId,
  rootNodeId: "node-1" as NodeId,
  activeAttemptId: "attempt-1" as RunAttemptId,
  status: "queued",
  queuePosition: 1,
  requestedAt: TEST_NOW,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

export const makeTestNode = (
  overrides: Partial<OrchestrationV2ExecutionNode> = {},
): OrchestrationV2ExecutionNode => ({
  id: "node-1" as NodeId,
  threadId: "thread-1" as ThreadId,
  runId: "run-1" as RunId,
  parentNodeId: null,
  rootNodeId: "node-1" as NodeId,
  kind: "root_turn",
  status: "pending",
  countsForRun: true,
  providerThreadId: "pt-1" as ProviderThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: null,
  completedAt: null,
  ...overrides,
});

export const makeTestAttempt = (
  overrides: Partial<OrchestrationV2RunAttempt> = {},
): OrchestrationV2RunAttempt => ({
  id: "attempt-1" as RunAttemptId,
  runId: "run-1" as RunId,
  attemptOrdinal: 1,
  rootNodeId: "node-1" as NodeId,
  providerInstanceId: TEST_SELECTION_A.instanceId,
  providerThreadId: "pt-1" as ProviderThreadId,
  providerTurnId: null,
  reason: "initial",
  status: "pending",
  startedAt: null,
  completedAt: null,
  ...overrides,
});

export const makeTestProviderThread = (
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread => ({
  id: "pt-1" as ProviderThreadId,
  driver: "codex" as ProviderDriverKind,
  providerInstanceId: TEST_SELECTION_A.instanceId,
  providerSessionId: null,
  appThreadId: "thread-1" as ThreadId,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: TEST_NOW,
  updatedAt: TEST_NOW,
  ...overrides,
});

export const makeTestProjection = (
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection => {
  const thread = overrides.thread ?? makeTestThread();
  return {
    ...emptyProjection({
      id: "evt-create" as EventId,
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: TEST_NOW,
      type: "thread.created",
      payload: thread,
    }),
    ...overrides,
  };
};

export const pickProjectionRecords = <K extends ProjectionRecordField>(
  projection: OrchestrationV2ThreadProjection,
  fields: ReadonlyArray<K>,
): ProjectionRecords<K> => {
  const result: Record<string, unknown> = { thread: projection.thread };
  for (const field of fields) {
    result[field] = projection[field];
  }
  return result as ProjectionRecords<K>;
};

export const makeTestEmit =
  (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>) =>
  <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) => {
    const withId = Object.assign({ id: "evt-1" as EventId }, event) as Event;
    return Ref.update(events, (existing) => [...existing, withId]).pipe(Effect.as(withId));
  };

export const testIdAllocator: Pick<typeof IdAllocator.IdAllocatorV2.Service, "derive"> = {
  derive: IdAllocator.derive,
};
