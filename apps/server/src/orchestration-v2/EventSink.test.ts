import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("guards sparse provider rows without ignoring changes or unknown fields", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const id = ThreadId.make("guard");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const thread: OrchestrationV2AppThread = {
      id,
      projectId: ProjectId.make("project"),
      title: "Guard",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    const empty: OrchestrationV2ProviderThread = {
      id: ProviderThreadId.make("guard-source"),
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId,
      providerSessionId: null,
      appThreadId: id,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      goal: null,
      createdAt: now,
      updatedAt: now,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("create"),
          type: "thread.created",
          threadId: id,
          occurredAt: now,
          payload: thread,
        },
        {
          id: EventId.make("source"),
          type: "provider-thread.updated",
          threadId: id,
          occurredAt: now,
          payload: {
            ...empty,
            pendingBackgroundTasks: [{ taskId: "work", kind: "background_task" }],
          },
        },
      ],
    });
    const {
      providerThreads: [expected],
    } = yield* store.getThreadRecords(id, ["providerThreads"]);
    assert.isDefined(expected);
    const clearTasks = sink.writeIfProviderThreadUnchanged({
      expected,
      events: [
        {
          id: EventId.make("cleared"),
          type: "provider-thread.updated",
          threadId: id,
          occurredAt: now,
          payload: empty,
        },
      ],
    });
    const readPayload = sql<{ readonly payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_provider_threads
      WHERE provider_thread_id = ${empty.id}
    `.pipe(Effect.map((rows) => rows[0]?.payload_json));
    const original = yield* readPayload;
    assert.isDefined(original);
    // Simulate a sparse stored row written before optional fields defaulted on decode.
    const sparse = JSON.stringify(
      Object.fromEntries(
        Object.entries(JSON.parse(original) as Record<string, unknown>).filter(
          ([key]) => key !== "contextUsage" && key !== "nativeMetadata" && key !== "goal",
        ),
      ),
    );
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json =
      ${sparse} WHERE provider_thread_id = ${empty.id}`;
    assert.isNull(expected.nativeMetadata);
    for (const field of [
      "$.future",
      "$.nativeMetadata.title",
      "$.pendingBackgroundTasks[0].kind",
    ]) {
      yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json =
        json_set(${sparse}, ${field}, 'new') WHERE provider_thread_id = ${empty.id}`;
      const changed = yield* readPayload;
      assert.notEqual(changed, sparse, field);
      assert.isFalse((yield* clearTasks).committed, field);
      assert.equal(yield* readPayload, changed);
    }
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json =
      ${sparse} WHERE provider_thread_id = ${empty.id}`;
    assert.isTrue((yield* clearTasks).committed);
  }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect("keeps a prompt whose provider completion is already being stored", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:stopped-history");
    const runId = RunId.make("run:checked-start");
    const activeAttemptId = RunAttemptId.make("attempt:checked-start");
    const oldRunId = RunId.make("run:previous");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Stopped history",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    const makeRun = (id: RunId, overrides: Partial<OrchestrationV2Run>): OrchestrationV2Run => ({
      id,
      threadId,
      ordinal: 1,
      userMessageId: `message:${id}` as OrchestrationV2Run["userMessageId"],
      rootNodeId: NodeId.make(`node:${id}`),
      providerInstanceId,
      providerThreadId: null,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      status: "starting",
      activeAttemptId: null,
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    });
    const stopped = {
      id: ProviderTurnId.make("turn:stopped"),
      providerThreadId: ProviderThreadId.make("provider-thread:stopped"),
      nodeId: NodeId.make("node:stopped"),
      runAttemptId: RunAttemptId.make("attempt:stopped"),
      nativeTurnRef: null,
      ordinal: 1,
      status: "interrupted" as const,
      startedAt: now,
      completedAt: now,
    };
    const prior = {
      id: EventId.make("event:stopped"),
      type: "provider-turn.updated" as const,
      threadId,
      runId: oldRunId,
      occurredAt: now,
      payload: stopped,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("stopped:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        {
          id: EventId.make("stopped:previous"),
          type: "run.created",
          threadId,
          runId: oldRunId,
          occurredAt: now,
          payload: makeRun(oldRunId, {
            status: "interrupted",
            activeAttemptId: stopped.runAttemptId,
            completedAt: now,
          }),
        },
        {
          id: EventId.make("stopped:current"),
          type: "run.created",
          threadId,
          runId,
          occurredAt: now,
          payload: makeRun(runId, { status: "starting", ordinal: 2, activeAttemptId }),
        },
        prior,
      ],
    });
    const received = yield* Deferred.make<void>();
    const store = yield* Deferred.make<void>();
    const finished = { ...stopped, status: "completed" as const };
    const consumer = yield* sink
      .consumeProviderEvents(
        Stream.make({
          type: "provider_turn.updated",
          driver,
          providerTurn: finished,
        } satisfies ProviderAdapter.ProviderAdapterV2Event),
        ({ providerTurn }) =>
          Deferred.succeed(received, undefined).pipe(
            Effect.andThen(Deferred.await(store)),
            Effect.andThen(
              sink.write({
                events: [{ ...prior, id: EventId.make("event:completed"), payload: providerTurn }],
              }),
            ),
            Effect.asVoid,
          ),
        Effect.succeed(true),
        Effect.succeed(true),
      )
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(received);
    // Start recovery before letting the provider store the completion.
    const marking = yield* sink
      .writeIfRunCurrent({
        threadId,
        runId,
        activeAttemptId,
        expectedStatus: "starting",
        whileProviderTurnsStopped: [stopped.id],
        events: [
          {
            ...prior,
            id: EventId.make("event:lost"),
            payload: { ...stopped, promptDropped: true },
          },
        ],
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(store, undefined);
    yield* Fiber.join(consumer);
    assert.isFalse((yield* Fiber.join(marking)).committed);
  }).pipe(Effect.provide(Layer.fresh(layer))),
);
