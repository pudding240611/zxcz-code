import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as EventStore from "./EventStore.ts";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CLAUDE_PROVIDER } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DelegatedStopScope, DispatchModeLimit } from "./DispatchModeLimit.ts";
import { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { pendingStoppedDelegatedTasks } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const decodeEffectRequestJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-stop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const encodeEffectRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

it.effect.each([
  ["idle", "thread.stop"],
  ["idle", "run.interrupt"],
  ["idle", "subagent.stop"],
  ["running", "subagent.stop"],
  ["bound", "subagent.stop"],
  ["correlated", "subagent.stop"],
  ["archived", "thread.stop"],
  ["missing", "thread.stop"],
  ["running", "thread.stop"],
  ["queued", "thread.stop"],
  ["waiting", "thread.stop"],
  ["correlated", "thread.stop"],
  ["provider-active", "thread.stop"],
  ["roster", "thread.stop"],
  ["background", "thread.stop"],
  ["question", "thread.stop"],
  ["restart", "thread.stop"],
] as const)(
  "Stop clears an orphaned follow-up when its child is finished; its own Stop does unless a run is bound (%s via %s)",
  ([childState, type]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:orphan-parent:${childState}`);
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "original task");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const original = parent.subagents[0]!;
      const originalItem = parent.turnItems.find((item) => item.type === "subagent")!;
      const originalNode = parent.nodes.find((node) => node.id === original.id)!;
      const taskId = NodeId.make(`node:orphan-followup:${childState}`);
      const itemId = TurnItemId.make(`item:orphan-followup:${childState}`);
      const followupChildThreadId =
        childState === "missing" ? ThreadId.make("thread:missing-child") : childThreadId;
      const now = yield* DateTime.now;
      let sequence = 0;
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:orphan:${childState}:${sequence++}`),
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          status: "completed",
          result: "Original result",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* apply({
        type: "context-transfer.created",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...child.contextTransfers[0]!,
          id: ContextTransferId.make(`transfer:original-result:${childState}`),
          type: "subagent_result",
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: { threadId: childThreadId, runId: child.runs[0]!.id },
          targetRunId: parent.runs[0]!.id,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalItem, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          id: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
          result: null,
          completedAt: null,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, id: taskId, status: "running" },
      });
      assert.equal(originalItem.type, "subagent");
      if (originalItem.type !== "subagent") return;
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...originalItem,
          id: itemId,
          nodeId: taskId,
          subagentId: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
        },
      });
      const runAtStart = child.runs[0]!;
      const childRunStatus =
        childState === "running" || childState === "queued" || childState === "waiting"
          ? childState
          : childState === "bound"
            ? "running"
            : "completed";
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: { ...runAtStart, status: "running", delegatedTaskId: taskId },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        taskId,
      );
      // A terminal write based on the attempt's start snapshot loses a later steer binding.
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: {
          ...runAtStart,
          status: childRunStatus,
          completedAt: childRunStatus === "completed" ? now : null,
          ...(childState === "correlated" || childState === "bound"
            ? { delegatedTaskId: taskId }
            : {}),
        },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        childState === "correlated" || childState === "bound" ? taskId : undefined,
      );
      if (childState === "provider-active" || childState === "roster") {
        yield* apply({
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.providerThreads[0]!,
            status: childState === "provider-active" ? "active" : "idle",
            pendingBackgroundTasks:
              childState === "roster" ? [{ taskId: "background-task", kind: "command" }] : [],
          },
        });
      }
      if (childState === "background") {
        yield* apply({
          type: "turn-item.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...originalItem,
            id: TurnItemId.make("item:child-background"),
            threadId: childThreadId,
            runId: runAtStart.id,
            nodeId: runAtStart.rootNodeId,
            type: "command_execution",
            status: "running",
            input: "test background work",
          },
        });
      }
      if (childState === "question") {
        yield* apply({
          type: "runtime-request.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:child-question"),
            nodeId: runAtStart.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      if (childState === "restart") {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* outbox.enqueue([
          {
            id: `effect:restart-continuation:${runAtStart.id}`,
            commandId: CommandId.make("command:child-restart"),
            threadId: childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: runAtStart.id },
          },
        ]);
      }
      yield* apply({
        type: "run.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...parent.runs[0]!, status: "completed", completedAt: now },
      });
      if (type === "run.interrupt") {
        const run = parent.runs[0]!;
        yield* apply({
          type: "provider-turn.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("provider-turn:orphan-parent"),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* apply({
          type: "run-attempt.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...parent.attempts[0]!, status: "completed", completedAt: now },
        });
        yield* apply({
          type: "node.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...parent.nodes.find((node) => node.id === run.rootNodeId)!,
            status: "completed",
            completedAt: now,
          },
        });
      }
      if (childState === "archived") {
        yield* apply({
          type: "thread.archived",
          threadId: childThreadId,
          occurredAt: now,
          payload: { ...child.thread, archivedAt: now },
        });
      }
      const childBeforeStop = yield* orchestrator.getThreadProjection(childThreadId);
      assert.lengthOf(
        ((yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []).filter(
          (task) => task.kind === "subagent",
        ),
        1,
      );
      const stop = {
        commandId: CommandId.make(`stop-orphan:${childState}`),
        threadId: parentThreadId,
      };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: parent.runs.at(-1)!.id, holdQueue: true }
          : type === "subagent.stop"
            ? { ...stop, type, runId: original.runId!, subagentId: taskId }
            : { ...stop, type },
      );
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      // The Lineage stop of one subagent leaves the parent's watches alone.
      assert.lengthOf(
        (after.thread.pullRequests ?? []).filter((link) => link.watch !== undefined),
        type === "subagent.stop" ? 1 : 0,
      );
      // A task with a bound run, live or ended, keeps its settlement path.
      const expected =
        childState === "bound" || childState === "correlated"
          ? "running"
          : type === "subagent.stop" || childState === "idle" || childState === "archived"
            ? "cancelled"
            : "running";
      assert.equal(after.subagents.find((task) => task.id === taskId)?.status, expected);
      assert.equal(after.nodes.find((node) => node.id === taskId)?.status, expected);
      assert.equal(after.turnItems.find((item) => item.id === itemId)?.status, expected);
      assert.equal(
        after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        type === "subagent.stop" && expected === "running" ? undefined : "disposed",
      );
      assert.equal(
        after.subagents.find((task) => task.id === original.id)?.result,
        "Original result",
      );
      assert.deepEqual(yield* orchestrator.getThreadProjection(childThreadId), childBeforeStop);
      if (expected === "cancelled") {
        assert.lengthOf(
          (
            (yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []
          ).filter((task) => task.kind === "subagent"),
          0,
        );
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop-orphan-again:${childState}`),
          threadId: parentThreadId,
        });
        const repeated = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(repeated.subagents.find((task) => task.id === taskId)?.status, "cancelled");
        assert.deepEqual(repeated.messages, after.messages);
        assert.deepEqual(repeated.contextTransfers, after.contextTransfers);
        if (type === "subagent.stop") {
          // A client that missed the cancel, such as one resumed from an older cache, still
          // shows the task as running. Its Stop gets the ended task back.
          const eventStore = yield* EventStore.EventStoreV2;
          const afterSequence = yield* eventStore.latestSequence({ threadId: parentThreadId });
          yield* orchestrator.dispatch({
            ...stop,
            commandId: CommandId.make(`stop-orphan-stale-client:${childState}`),
            type,
            runId: original.runId!,
            subagentId: taskId,
          });
          const resent = yield* eventStore
            .read({ threadId: parentThreadId, afterSequence })
            .pipe(Stream.runCollect);
          assert.deepEqual(
            resent.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload.status] : [],
            ),
            ["cancelled"],
          );
        }
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop still stops the thread when a delegated child cannot be read", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:unreadable-child-parent");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "unreadable child");
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = '{"obsolete":true}'
      WHERE thread_id = ${childThreadId}
    `;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop:unreadable-child"),
      threadId: parentThreadId,
      runId: (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!.id,
      holdQueue: true,
    });
    assert.deepEqual(yield* threadState(parentThreadId), { runs: ["interrupted"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["run.interrupt", "thread.stop"] as const)(
  "%s Stop ends watches, holds queues, and stops the delegated tasks under the thread",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child task");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(childThreadId, 2))));
      const grandchildThreadId = yield* delegate(childThreadId, "grandchild task");
      yield* send(childThreadId, "child follow-up", "queue_after_active");

      const now = yield* DateTime.now;
      const firstRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:stop-parent:first-run-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: firstRun.id,
        occurredAt: now,
        payload: { ...firstRun, status: "completed", completedAt: now },
      });
      yield* send(parentThreadId, "second", "start_immediately");
      const secondRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;

      const stopCommandId = CommandId.make("stop-parent");
      yield* orchestrator.dispatch(
        type === "thread.stop"
          ? { type, commandId: stopCommandId, threadId: parentThreadId }
          : {
              type,
              commandId: stopCommandId,
              threadId: parentThreadId,
              runId: secondRun.id,
              holdQueue: true,
            },
      );

      assert.deepEqual(yield* threadState(parentThreadId), {
        runs: ["completed", "interrupted"],
        watched: [],
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents[0]?.completionDelivery?.state, "disposed");
      const effects = yield* sql<{ readonly effect_type: string }>`
      SELECT effect_type FROM orchestration_v2_effect_outbox WHERE command_id = ${stopCommandId}
    `;
      assert.include(
        effects.map((row) => row.effect_type),
        "delegated-tasks.stop",
      );

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual(yield* threadState(childThreadId), {
        runs: ["interrupted", "queued:held"],
        watched: [],
      });
      assert.deepEqual((yield* threadState(grandchildThreadId)).runs, ["interrupted"]);

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted", "queued:held"]);
      // The walk stops each level itself, so the child stops it sends queue no walk of their own.
      const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
      assert.deepEqual(
        walks.map((row) => row.command_id),
        [stopCommandId],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "thread.stop persists caller DispatchModeLimit on delegated-tasks.stop outbox effects and enforces it on replay",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-limit-parent");
      yield* createWatchingThread(parentThreadId, 90);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("stop-limit:parent-mode"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* send(parentThreadId, "parent", "start_immediately");
      const allowedChildId = yield* delegate(parentThreadId, "allowed child");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("stop-limit:allowed-mode"),
        threadId: allowedChildId,
        runtimeMode: "approval-required",
      });
      const raisedChildId = yield* delegate(parentThreadId, "raised child");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("stop-limit:raised-mode"),
        threadId: raisedChildId,
        runtimeMode: "full-access",
      });

      const stopCommandId = CommandId.make("stop-limit:parent-stop");
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId: parentThreadId,
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
        );

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_effect_outbox
        WHERE command_id = ${stopCommandId} AND effect_type = 'delegated-tasks.stop'
      `;
      assert.isDefined(row);
      const request = decodeEffectRequestJson(row!.payload_json);
      if (request.type !== "delegated-tasks.stop" || request.modeLimit === undefined) {
        assert.fail("Expected delegated-tasks.stop request with modeLimit");
      }
      assert.deepEqual(request.modeLimit, {
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      assert.equal(request.targetSubagentIds?.length, 2);

      // Replaying the persisted mode ceiling with settleOutbox stops the in-ceiling child,
      // refuses the full-access child, and settles the outbox row so no delayed second pass runs.
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const stopExit = yield* Effect.exit(
        threads
          .stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: stopCommandId,
            settleOutbox: true,
          })
          .pipe(Effect.provideService(DispatchModeLimit, request.modeLimit)),
      );
      assert.isTrue(Exit.isFailure(stopExit));
      assert.deepEqual((yield* threadState(allowedChildId)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(raisedChildId)).runs, ["starting"]);
      const [settledRow] = yield* sql<{
        readonly status: string;
        readonly payload_json: string;
      }>`
        SELECT status, payload_json FROM orchestration_v2_effect_outbox
        WHERE command_id = ${stopCommandId} AND effect_type = 'delegated-tasks.stop'
      `;
      assert.equal(settledRow?.status, "failed");
      const settledRequest = decodeEffectRequestJson(settledRow!.payload_json);
      if (settledRequest.type !== "delegated-tasks.stop") {
        assert.fail("Expected delegated-tasks.stop request");
      }
      assert.deepEqual(settledRequest.modeRefusal, {
        threadId: raisedChildId,
        mode: "runtime",
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      // Retrying the same stop command replays the mode refusal without re-walking the live tree
      // and cannot interrupt new work started on a child afterwards.
      yield* send(allowedChildId, "new-work", "start_immediately");
      const refusedRef = yield* Ref.make<
        | {
            readonly threadId: ThreadId;
            readonly mode: "runtime" | "interaction";
            readonly runtimeMode:
              | "approval-required"
              | "auto-accept-edits"
              | "auto"
              | "full-access";
            readonly interactionMode: "plan" | "default";
          }
        | undefined
      >(undefined);
      const retryExit = yield* Effect.exit(
        threads
          .stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: stopCommandId,
            settleOutbox: true,
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              ...request.modeLimit,
              refused: refusedRef,
            }),
          ),
      );
      assert.isTrue(Exit.isFailure(retryExit));
      assert.deepEqual(yield* Ref.get(refusedRef), settledRequest.modeRefusal);
      assert.deepEqual((yield* threadState(allowedChildId)).runs, ["interrupted", "starting"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "retrying a failed Stop skips previously-idle children and does not interrupt newer work",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-retry-idle-parent");
      yield* createWatchingThread(parentThreadId, 91);
      yield* send(parentThreadId, "parent", "start_immediately");

      const idleChildId = yield* delegate(parentThreadId, "idle child");
      const idleRun = (yield* projections.getThreadRecords(idleChildId, ["runs"])).runs[0]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop-retry:finish-idle-child"),
        threadId: idleChildId,
        runId: idleRun.id,
      });
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE child_thread_id = ${idleChildId}`;

      // Second idle child that attempt 1 never reaches before failing (tests reused child thread).
      const reusedIdleChildId = yield* delegate(parentThreadId, "reused idle child");
      const reusedRun = (yield* projections.getThreadRecords(reusedIdleChildId, ["runs"])).runs[0]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop-retry:finish-reused-child"),
        threadId: reusedIdleChildId,
        runId: reusedRun.id,
      });
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE child_thread_id = ${reusedIdleChildId}`;

      const activeChildId = yield* delegate(parentThreadId, "active child");
      const stopCommandId = CommandId.make("stop-retry:parent-stop");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: stopCommandId,
        threadId: parentThreadId,
      });

      // Simulate a transient failure on the active child on attempt 1 while idleChildId is idle;
      // reusedIdleChildId is never reached during attempt 1.
      let failActiveChild = true;
      const attempt1Exit = yield* Effect.exit(
        orchestrator.runInlineDelegatedTasksStop(stopCommandId, (progress) =>
          Effect.gen(function* () {
            // Mark idle child settled during attempt 1 (as stopDelegatedTasksWalk does).
            progress.excludedStopThreadIds.add(idleChildId);
            progress.settledSubtreeThreadIds.add(idleChildId);
            if (failActiveChild) {
              return yield* new Orchestrator.OrchestratorDispatchError({
                commandId: stopCommandId,
                commandType: "thread.stop",
                cause: "transient failure stopping active child",
              });
            }
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(attempt1Exit));

      // Advance clock past stopCommittedAt, then start brand-new work on idleChildId,
      // reusedIdleChildId (which attempt 1 never reached), queue newer work on activeChildId,
      // and delegate a brand-new child.
      yield* TestClock.adjust("1 second");
      yield* send(idleChildId, "post-stop-work", "start_immediately");
      yield* send(reusedIdleChildId, "post-stop-reused-work", "start_immediately");
      yield* send(activeChildId, "post-stop-queued-on-active", "queue_after_active");
      assert.deepEqual((yield* threadState(idleChildId)).runs, ["interrupted", "starting"]);
      assert.deepEqual((yield* threadState(reusedIdleChildId)).runs, ["interrupted", "starting"]);
      assert.deepEqual((yield* threadState(activeChildId)).runs, ["starting", "queued"]);
      yield* send(parentThreadId, "post-stop-parent-run", "start_immediately");
      const newlyDelegatedChildId = yield* delegate(parentThreadId, "newly delegated child");
      assert.deepEqual((yield* threadState(newlyDelegatedChildId)).runs, ["starting"]);

      // Retrying Stop with the same commandId stops activeChildId's targeted run without holding
      // its newer post-stop queued run, and leaves idleChildId, reusedIdleChildId, and the new child untouched.
      failActiveChild = false;
      yield* threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: stopCommandId,
        settleOutbox: true,
      });
      const activeAfter = yield* projections.getThreadRecords(activeChildId, ["runs"]);
      assert.deepEqual(
        activeAfter.runs.map((run) => [run.status, run.queueHeld === true]),
        [
          ["interrupted", false],
          ["starting", false],
        ],
      );
      assert.deepEqual((yield* threadState(idleChildId)).runs, ["interrupted", "starting"]);
      assert.deepEqual((yield* threadState(reusedIdleChildId)).runs, ["interrupted", "starting"]);
      assert.deepEqual((yield* threadState(newlyDelegatedChildId)).runs, ["starting"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "inline retry narrows caller DispatchModeLimit against persisted modeLimit on the claimed Stop row",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-inline-narrow-parent");
      yield* createWatchingThread(parentThreadId, 94);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("stop-inline-narrow:parent-mode"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* send(parentThreadId, "parent", "start_immediately");
      const raisedChildId = yield* delegate(parentThreadId, "raised child");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("stop-inline-narrow:child-mode"),
        threadId: raisedChildId,
        runtimeMode: "full-access",
      });

      const stopCommandId = CommandId.make("stop-inline-narrow:parent-stop");
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId: parentThreadId,
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
        );

      // Replaying inline under a wider (full-access) caller limit must still honor the persisted supervised ceiling.
      const failure = yield* Effect.flip(
        threads
          .stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: stopCommandId,
            settleOutbox: true,
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
          ),
      );
      assert.equal(failure._tag, "OrchestratorThreadAboveModeLimitError");
      assert.deepEqual((yield* threadState(raisedChildId)).runs, ["starting"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("inline Stop wakes when a worker requeues a running row and claims it immediately", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const parentThreadId = ThreadId.make("thread:stop-requeue-wake-parent");
    yield* createWatchingThread(parentThreadId, 93);
    yield* send(parentThreadId, "parent", "start_immediately");
    yield* delegate(parentThreadId, "child");

    const stopCommandId = CommandId.make("stop-requeue-wake:parent-stop");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: stopCommandId,
      threadId: parentThreadId,
    });

    const effectId = `effect:${stopCommandId}:delegated-tasks.stop`;
    const claimed = yield* outbox.claimById({ effectId, workerId: "worker:requeue" });
    assert.isTrue(claimed._tag === "Some");

    let ranInline = false;
    const inlineFiber = yield* orchestrator
      .runInlineDelegatedTasksStop(stopCommandId, () =>
        Effect.sync(() => {
          ranInline = true;
        }),
      )
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    assert.isFalse(ranInline);

    // Requeueing to pending (even with a future delayMs that holds workers off) must wake inline Stop.
    assert.isTrue(
      yield* outbox.retry({
        effectId,
        workerId: "worker:requeue",
        error: "transient worker retry",
        delayMs: 30_000,
      }),
    );
    yield* Fiber.join(inlineFiber);
    assert.isTrue(ranInline);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "inline MCP Stop surfaces a modeRefusal persisted by a worker that claimed the row first",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const parentThreadId = ThreadId.make("thread:stop-worker-race-parent");
      yield* createWatchingThread(parentThreadId, 92);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("stop-worker-race:parent-mode"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      yield* send(parentThreadId, "parent", "start_immediately");
      const raisedChildId = yield* delegate(parentThreadId, "raised child");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("stop-worker-race:child-mode"),
        threadId: raisedChildId,
        runtimeMode: "full-access",
      });

      const stopCommandId = CommandId.make("stop-worker-race:parent-stop");
      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: stopCommandId,
          threadId: parentThreadId,
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
        );

      // Simulate the background EffectWorker claiming the row first and persisting modeRefusal.
      const effectId = `effect:${stopCommandId}:delegated-tasks.stop`;
      const claimed = yield* outbox.claimById({ effectId, workerId: "worker:race" });
      assert.isTrue(claimed._tag === "Some");
      const modeRefusal = {
        threadId: raisedChildId,
        mode: "runtime" as const,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };
      assert.isTrue(
        yield* outbox.fail({
          effectId,
          workerId: "worker:race",
          error: "Descendant above mode limit.",
          request: {
            type: "delegated-tasks.stop",
            modeLimit: { runtimeMode: "approval-required", interactionMode: "default" },
            modeRefusal,
          },
        }),
      );

      // The inline MCP stop now receives the exact mode refusal instead of false success.
      const refusedRef = yield* Ref.make<
        | {
            readonly threadId: ThreadId;
            readonly mode: "runtime" | "interaction";
            readonly runtimeMode:
              | "approval-required"
              | "auto-accept-edits"
              | "auto"
              | "full-access";
            readonly interactionMode: "plan" | "default";
          }
        | undefined
      >(undefined);
      const inlineExit = yield* Effect.exit(
        threads
          .stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: stopCommandId,
            settleOutbox: true,
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "approval-required",
              interactionMode: "default",
              refused: refusedRef,
            }),
          ),
      );
      assert.isTrue(Exit.isFailure(inlineExit));
      assert.deepEqual(yield* Ref.get(refusedRef), modeRefusal);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "stopDelegatedTasks skips idle completed children while still stopping active follow-ups and grandchildren",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-skip-idle-parent");
      yield* createWatchingThread(parentThreadId, 30);
      yield* send(parentThreadId, "parent", "start_immediately");
      const idleChildId = yield* delegate(parentThreadId, "idle completed child");
      const intermediateChildId = yield* delegate(
        parentThreadId,
        "completed child with active grandchild",
      );
      const activeGrandchildId = yield* delegate(intermediateChildId, "running grandchild");
      const followupChildId = yield* delegate(parentThreadId, "completed child with follow-up");

      const now = yield* DateTime.now;
      const completeThreadRun = (threadId: ThreadId, eventPrefix: string) =>
        Effect.gen(function* () {
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          yield* projections.apply({
            id: EventId.make(`event:${eventPrefix}:run-completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          });
        });

      yield* completeThreadRun(idleChildId, "stop-skip-idle:leaf");
      yield* completeThreadRun(intermediateChildId, "stop-skip-idle:intermediate");
      yield* completeThreadRun(followupChildId, "stop-skip-idle:followup");

      const parentSubagents = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      for (const task of parentSubagents) {
        yield* projections.apply({
          id: EventId.make(`event:stop-skip-idle:task:${task.id}`),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: task.runId!,
          nodeId: task.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "done",
            completedAt: now,
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          },
        });
      }

      // Mark the intermediate child's task for its grandchild completed too, while leaving the
      // grandchild's own run active, so recursion must still inspect descendants.
      const intermediateBefore = yield* orchestrator.getThreadProjection(intermediateChildId);
      const intermediateTask = intermediateBefore.subagents[0]!;
      const intermediateTaskItem = intermediateBefore.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === intermediateTask.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:stop-skip-idle:grandchild-task"),
        type: "subagent.updated",
        threadId: intermediateChildId,
        runId: intermediateTask.runId!,
        nodeId: intermediateTask.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          ...intermediateTask,
          status: "completed",
          result: "done",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-skip-idle:grandchild-task-item"),
        type: "turn-item.updated",
        threadId: intermediateChildId,
        runId: intermediateTask.runId!,
        nodeId: intermediateTask.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: { ...intermediateTaskItem, status: "completed", completedAt: now, updatedAt: now },
      });

      // Start a new follow-up turn directly on the third child after its original task completed.
      yield* send(followupChildId, "follow-up work", "start_immediately");

      yield* threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("stop-skip-idle"),
      });

      const idleProjection = yield* orchestrator.getThreadProjection(idleChildId);
      assert.isEmpty(
        idleProjection.turnItems.filter((item) => item.type === "run_interrupt_request"),
      );
      assert.isFalse((yield* projections.getThreadShell(idleChildId))?.latestRunStopRequested);

      const intermediateProjection = yield* orchestrator.getThreadProjection(intermediateChildId);
      assert.isEmpty(
        intermediateProjection.turnItems.filter((item) => item.type === "run_interrupt_request"),
      );
      assert.deepEqual((yield* threadState(activeGrandchildId)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(followupChildId)).runs, ["completed", "interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a repeated Stop that changes nothing still stops the delegated tasks", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:stop-again");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "first", "start_immediately");
    yield* delegate(parentThreadId, "stop-again child");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-again:run-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:first"),
      threadId: parentThreadId,
    });

    // The first Stop already disposed the delivery and ended the watch, so this one writes no
    // events, like Stop on a thread an older server stopped without stopping its children.
    const again = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:second"),
      threadId: parentThreadId,
    });
    assert.lengthOf(again.storedEvents, 0);
    const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
    assert.deepEqual(
      walks.map((row) => row.command_id),
      ["stop-again:first", "stop-again:second"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "%s cancels buffered wakes and preserves durable queued messages",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:stop-buffered:${type}`);
      yield* createWatchingThread(threadId, 5);
      yield* send(threadId, "active", "start_immediately");
      yield* send(threadId, "user follow-up", "queue_after_active");
      for (const creationSource of ["provider", "server"] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`notification:${type}:${creationSource}`),
          threadId,
          messageId: MessageId.make(`notification:${type}:${creationSource}`),
          text: "Background activity updated",
          attachments: [],
          createdBy: "agent",
          creationSource,
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const buffered = before.runs.find((run) =>
        before.messages.some(
          (message) => message.id === run.userMessageId && message.creationSource === "provider",
        ),
      )!;
      const stop = { commandId: CommandId.make(`stop:${type}`), threadId };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: before.runs[0]!.id, holdQueue: true }
          : { ...stop, type },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.runs.find((run) => run.id === buffered.id)?.status, "cancelled");
      assert.equal(
        stopped.attempts.find((attempt) => attempt.runId === buffered.id)?.status,
        "cancelled",
      );
      assert.equal(
        stopped.nodes.find((node) => node.id === buffered.rootNodeId)?.status,
        "cancelled",
      );
      assert.deepEqual(
        stopped.runs.filter((run) => run.status === "queued").map((run) => run.queueHeld),
        [true, true],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message the user sends after Stop releases the held queue; an agent's does not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-release");
    const agentSend = (text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`agent-send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "queued before the stop", "queue_after_active");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-release"),
      threadId,
    });
    assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted", "queued:held"]);

    // An agent's message starts on the idle thread, but the hold is the user's.
    yield* agentSend("agent nudge");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "starting",
    ]);
    const nudge = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-release:nudge-completed"),
      type: "run.updated",
      threadId,
      runId: nudge.id,
      occurredAt: now,
      payload: { ...nudge, status: "completed", completedAt: now },
    });

    // A scheduled task the user created is not the user coming back.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("scheduled-send"),
      threadId,
      messageId: MessageId.make(`message:${threadId}:scheduled`),
      text: "Nightly check",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
    });
    const scheduled = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "completed",
      "starting",
    ]);
    yield* projections.apply({
      id: EventId.make("event:stop-release:scheduled-completed"),
      type: "run.updated",
      threadId,
      runId: scheduled.id,
      occurredAt: now,
      payload: { ...scheduled, status: "completed", completedAt: now },
    });

    // The user is back: the held message follows their run, and a wake that
    // queues behind it is not held by the old Stop.
    yield* send(threadId, "back", "start_immediately");
    yield* agentSend("task finished");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued",
      "completed",
      "completed",
      "starting",
      "queued",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an agent's auto send queues behind a run that is still stopping instead of steering it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("thread:stop-mcp-send");
      yield* createWatchingThread(threadId, 6);
      yield* send(threadId, "active", "start_immediately");
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerSessionId = ProviderSessionId.make("session:stop-mcp-send");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:session"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: { ...initial.providerThreads[0]!, providerSessionId },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:running"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:stop-mcp-send"),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* send(threadId, "queued before the stop", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-mcp-send"),
        threadId,
      });
      assert.deepEqual((yield* threadState(threadId)).runs, ["running", "queued:held"]);

      const result = yield* threads.sendToThread({
        projectId: ProjectId.make("project:thread-stop"),
        commandId: CommandId.make("command:stop-mcp-send"),
        threadId,
        messageId: MessageId.make("message:stop-mcp-send"),
        text: "Follow up after Stop",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(result.delivery, "queued");
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "running",
        "queued:held",
        "queued:held",
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "thread.stop ends an idle thread's watches and accepts a thread with nothing to stop",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:stop-idle");
      yield* createWatchingThread(threadId, 3);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-idle"),
        threadId,
      });
      assert.deepEqual(yield* threadState(threadId), { runs: [], watched: [] });

      const again = yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-idle-again"),
        threadId,
      });
      assert.lengthOf(again.storedEvents, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "a completed watch records whether it ended through Stop (%s)",
  (stopped) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`thread:watch-completion:${stopped}`);
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "watch", "start_immediately");
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const completedRun = {
        ...run,
        providerThreadId: run.providerThreadId ?? ProviderThreadId.make("provider-thread:watch"),
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:watch-completed"),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: completedRun,
      });
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);

      yield* orchestrator.dispatch(
        stopped
          ? { type: "thread.stop", commandId: CommandId.make("stop-watch"), threadId }
          : {
              type: "thread.pull-request.watch",
              commandId: CommandId.make("finish-watch"),
              threadId,
              ...pullRequest(7),
              watching: false,
            },
      );
      const shell = yield* projections.getThreadShell(threadId);
      const snapshot = (yield* projections.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const memoryShell = ProjectionStore.threadShellFromProjection(
        yield* orchestrator.getThreadProjection(threadId),
      );
      for (const result of [shell, snapshot, memoryShell]) {
        assert.equal(result?.status, "completed");
        assert.isEmpty(result?.pendingBackgroundTasks ?? []);
        assert.equal(result?.latestRunStopRequested, stopped);
      }

      yield* send(threadId, "next", "start_immediately");
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a run Stop reached cannot delegate or start a watch, even after it ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-barrier");
    yield* createWatchingThread(threadId, 4);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = { ...(yield* orchestrator.getThreadProjection(threadId)).runs[0]!, startedAt: now };
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running" },
    });
    yield* send(threadId, "queued", "queue_after_active");
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-queued"),
      threadId,
      runId: queued.id,
    });
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupt-request"),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:stop-barrier:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId: run.providerThreadId!,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stop",
      },
    });

    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegate(threadId, "late task"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));

    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupted"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "interrupted", completedAt: now },
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["interrupted", "cancelled"],
      watched: [4],
    });

    for (const watching of [false, true]) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`manual-watch:${watching}`),
        threadId,
        ...pullRequest(4),
        watching,
      });
    }
    assert.deepEqual((yield* threadState(threadId)).watched, [4]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop keeps a restart continuation of the stopped run from starting", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:stop-restart");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-restart:cancelled"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "cancelled", startedAt: null, completedAt: now },
    });
    const at = DateTime.formatIso(now);
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, created_at, updated_at
      ) VALUES (
        ${`effect:restart-continuation:${run.id}`}, 'command:restart', ${threadId},
        'provider-runtime.continue',
        ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: run.id })},
        'pending', 0, ${at}, ${at}, ${at}
      )
    `;

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-restart"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("restart-continuation"),
      threadId,
      messageId: MessageId.make("message:restart-continuation"),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: run.id,
    });
    assert.deepEqual(yield* threadState(threadId), { runs: ["cancelled"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "a successful %s blocks a newer restart continuation when completion timestamps tie",
  (stopType) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:stop-resumed-queue");
      yield* createWatchingThread(threadId, 12);
      yield* send(threadId, "first", "start_immediately");
      yield* send(threadId, "queued", "queue_after_active");
      const now = yield* DateTime.now;
      const [first, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.isDefined(first);
      assert.isDefined(queued);
      for (const run of [first!, queued!]) {
        yield* projections.apply({
          id: EventId.make(`event:stop-resumed-queue:hold:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            run.id === first!.id
              ? { ...run, status: "completed", completedAt: now }
              : { ...run, queueHeld: true },
        });
      }
      yield* send(threadId, "restart source", "start_immediately");
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* projections.apply({
        id: EventId.make("event:stop-resumed-queue:restart-cancelled"),
        type: "run.updated",
        threadId,
        runId: source.id,
        occurredAt: now,
        payload: { ...source, status: "cancelled", startedAt: now, completedAt: now },
      });
      const at = DateTime.formatIso(now);
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          attempt_count, available_at, created_at, updated_at
        ) VALUES (
          ${`effect:restart-continuation:${source.id}`}, 'command:restart', ${threadId},
          'provider-runtime.continue',
          ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: source.id })},
          'pending', 0, ${at}, ${at}, ${at}
        )
      `;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-older-queue"),
        threadId,
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === queued!.id,
        )?.status,
        "starting",
      );
      yield* orchestrator.dispatch(
        stopType === "thread.stop"
          ? { type: "thread.stop", commandId: CommandId.make("stop-resumed-queue"), threadId }
          : {
              type: "run.interrupt",
              commandId: CommandId.make("stop-resumed-queue"),
              threadId,
              runId: queued!.id,
              holdQueue: true,
            },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      const interrupted = stopped.runs.find((run) => run.id === queued!.id)!;
      assert.equal(interrupted.status, "interrupted");
      assert.equal(DateTime.toEpochMillis(interrupted.completedAt!), DateTime.toEpochMillis(now));
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-after-stop"),
        threadId,
        messageId: MessageId.make("message:restart-after-stop"),
        text: "Continue.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: source.id,
      });
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["completed", "cancelled", "interrupted"],
        watched: [],
      });
    }).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(TestClock.layer())))),
);

it.effect.each([
  { ending: "cancelled", question: "resolved" },
  { ending: "interrupted", question: "resolved" },
  { ending: "completed", question: "pending" },
  { ending: "failed", question: "pending" },
] as const)(
  "a $ending delegated task leaves its async question $question",
  ({ ending, question }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:stop-question-parent:${ending}`);
      yield* createWatchingThread(parentThreadId, 20);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, `question task ${ending}`);
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).nodes.find(
          (node) => node.id === childRun.rootNodeId,
        )?.runId,
        childRun.id,
      );
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-question:request"),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:stop-question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const request = Effect.map(
        orchestrator.getThreadProjection(childThreadId),
        (projection) => projection.runtimeRequests[0],
      );

      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, "pending");
      if (ending === "interrupted") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-question-child"),
          threadId: childThreadId,
        });
      } else {
        yield* projections.apply({
          id: EventId.make(`event:stop-question:${ending}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: ending, startedAt: now, completedAt: now },
        });
      }
      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, question);
      assert.equal((yield* request)?.decision, question === "resolved" ? "cancel" : undefined);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a delegated task that cannot be stopped fails the walk after its siblings stop", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentThreadId = ThreadId.make("thread:stop-partial");
    yield* createWatchingThread(parentThreadId, 6);
    yield* send(parentThreadId, "work", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "stoppable task");
    const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-partial:missing-task"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: task.runId!,
      nodeId: NodeId.make("node:stop-partial:missing"),
      providerInstanceId: instanceId,
      occurredAt: yield* DateTime.now,
      payload: {
        ...task,
        id: NodeId.make("node:stop-partial:missing"),
        childThreadId: ThreadId.make("thread:stop-partial:missing"),
        startedAt: DateTime.subtract(task.startedAt!, { hours: 1 }),
      },
    });

    const walked = yield* Effect.exit(
      threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("stop-partial"),
      }),
    );
    assert.isTrue(Exit.isFailure(walked));
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop marks a turn it cannot interrupt so a late agent watch is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-lost-session");
    yield* createWatchingThread(threadId, 11);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:stop-lost-session"),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-lost-session"),
      threadId,
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 12))));
    assert.deepEqual(yield* threadState(threadId), { runs: ["running"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["missing session", "completed", "failed", "cancelled"] as const)(
  "a native child Stop only settles a confirmed %s outcome and preserves its owner and sibling",
  (providerState) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:native-child-stop");
      yield* createWatchingThread(threadId, 20);
      yield* send(threadId, "owner", "start_immediately");
      yield* delegate(threadId, "native-child-fixture");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const now = yield* DateTime.now;
      const subagent = {
        ...before.subagents[0]!,
        origin: "provider_native" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        nativeTaskRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: "claude-task",
          strength: "strong" as const,
        },
        status: "running" as const,
        startedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:agent"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: now,
        payload: subagent,
      });
      const sibling = {
        ...subagent,
        id: NodeId.make("node:native-stop-sibling"),
        childThreadId: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:sibling"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: sibling.id,
        occurredAt: now,
        payload: sibling,
      });
      const item = before.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === subagent.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:item"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...item, status: "running", completedAt: null },
      });
      const childRoot = {
        ...before.nodes.find((node) => node.id === run.rootNodeId)!,
        id: NodeId.make("node:native-stop-child-root"),
        threadId: subagent.childThreadId!,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-root"),
        type: "node.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: childRoot,
      });
      const childTurnId = ProviderTurnId.make("turn:native-stop-child");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-turn"),
        type: "provider-turn.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: {
          id: childTurnId,
          providerThreadId: ProviderThreadId.make("provider-thread:native-stop-child"),
          nodeId: childRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const providerThread = before.providerThreads.find(
        (thread) => thread.id === run.providerThreadId,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          driver: CLAUDE_PROVIDER,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerSessionId: ProviderSessionId.make("session:native-child-stop"),
        },
      });
      const providerTurnId = ProviderTurnId.make("turn:native-child-stop");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:owner-completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      yield* send(threadId, "queued", "queue_after_active");
      const stateBefore = yield* threadState(threadId);
      const eventStore = yield* EventStore.EventStoreV2;
      const afterSequence = yield* eventStore.latestSequence({ threadId });
      const confirmedStatus =
        providerState === "completed" || providerState === "failed" || providerState === "cancelled"
          ? providerState
          : null;
      const confirmedOutcome =
        confirmedStatus === null
          ? undefined
          : { status: confirmedStatus, completedAt: now, result: "Actual provider outcome" };
      const commandId = CommandId.make("stop-native-child");
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId,
        threadId,
        runId: run.id,
        subagentId: subagent.id,
      });
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      const effects = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}
    `;
      assert.equal(effects.length, 1);
      assert.deepEqual(JSON.parse(effects[0]!.payload_json), {
        type: "provider-turn.interrupt",
        providerSessionId: "session:native-child-stop",
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, nativeTaskId: "claude-task" },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents[0]?.status,
        "running",
      );
      const unrelated = yield* Effect.exit(
        orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("stop-unknown-child"),
          threadId,
          runId: run.id,
          subagentId: NodeId.make("unknown-child"),
        }),
      );
      assert.isTrue(Exit.isFailure(unrelated));
      yield* TestClock.adjust("1 second");
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE command_id != ${commandId}`;
      if (providerState === "missing session") {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
      } else {
        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("repair-native-child"),
          threadId,
          providerThreadId: providerThread.id,
          providerTurnId,
          subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome! },
        });
      }
      const settled = yield* orchestrator.getThreadProjection(threadId);
      const cancelled = settled.subagents.find((task) => task.id === subagent.id)!;
      if (confirmedOutcome === undefined) {
        const events = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
        assert.isFalse(
          events.some(
            ({ event }) =>
              (event.type === "subagent.updated" ||
                event.type === "node.updated" ||
                event.type === "turn-item.updated") &&
              ["completed", "failed", "cancelled", "interrupted"].includes(event.payload.status),
          ),
        );
        assert.equal(cancelled.status, "running");
        assert.equal(
          (yield* orchestrator.getThreadProjection(childRoot.threadId)).nodes.find(
            (node) => node.id === childRoot.id,
          )?.status,
          "running",
        );
        assert.deepEqual(yield* threadState(threadId), stateBefore);
        return;
      }

      const repaired = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
      const terminal = repaired.flatMap(({ event }) =>
        (event.type === "subagent.updated" ||
          event.type === "node.updated" ||
          event.type === "turn-item.updated") &&
        event.payload.status === confirmedStatus
          ? [event]
          : [],
      );
      assert.deepEqual(terminal.map((event) => event.type).sort(), [
        "node.updated",
        "subagent.updated",
        "turn-item.updated",
      ]);
      for (const event of terminal) {
        assert.equal(event.nodeId, subagent.id);
        assert.equal(
          DateTime.toEpochMillis(event.payload.completedAt!),
          DateTime.toEpochMillis(confirmedOutcome!.completedAt),
        );
        if (event.type === "subagent.updated" || event.type === "turn-item.updated") {
          assert.isDefined(event.payload.updatedAt);
        }
      }

      assert.equal(cancelled.status, confirmedStatus);
      assert.isNotNull(cancelled.completedAt);
      assert.equal(
        DateTime.toEpochMillis(cancelled.completedAt!),
        DateTime.toEpochMillis(confirmedOutcome!.completedAt),
      );
      assert.equal(cancelled.result, confirmedOutcome!.result);
      assert.equal(
        settled.turnItems.find((candidate) => candidate.id === item.id)?.status,
        confirmedStatus,
      );
      const child = yield* orchestrator.getThreadProjection(childRoot.threadId);
      assert.equal(child.nodes.find((node) => node.id === childRoot.id)?.status, confirmedStatus);
      assert.equal(
        child.providerTurns.find((turn) => turn.id === childTurnId)?.status,
        confirmedStatus,
      );
      assert.isNotNull(child.nodes.find((node) => node.id === childRoot.id)?.completedAt);
      assert.equal(settled.subagents.find((task) => task.id === sibling.id)?.status, "running");
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      yield* TestClock.adjust("1 second");
      const resumedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:resume"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: resumedAt,
        payload: { ...cancelled, status: "running", startedAt: resumedAt, completedAt: null },
      });
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("old-stop-after-resume"),
        threadId,
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === subagent.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an unanswered Stop is flagged until Force stop ends the run with its own reason", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:force-stop");
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const started = yield* orchestrator.getThreadProjection(threadId);
    const run = started.runs[0]!;
    const providerThreadId = run.providerThreadId!;
    const providerTurnId = ProviderTurnId.make("provider-turn:force-stop");
    const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
      projections.apply({
        ...event,
        id: EventId.make(`event:force-stop:${event.type}`),
        threadId,
      } as OrchestrationV2DomainEvent);
    const attempt = started.attempts[0]!;
    const attemptId = attempt.id;
    yield* apply({
      type: "run.updated",
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now, activeAttemptId: attemptId },
    });
    yield* apply({
      type: "run-attempt.updated",
      occurredAt: now,
      payload: { ...attempt, status: "running", startedAt: now },
    });
    yield* apply({
      type: "provider-turn.updated",
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: run.rootNodeId!,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* apply({
      type: "turn-item.updated",
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:force-stop:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stopped by user",
      },
    });
    const target = { threadId, providerThreadId, providerTurnId };
    const request = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
      projection.turnItems.find((item) => item.type === "run_interrupt_request"),
    );

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:unresponsive"),
    });
    const flagged = yield* request;
    assert.isTrue(
      flagged?.type === "run_interrupt_request" && flagged.unresponsiveAt !== undefined,
    );
    assert.deepEqual((yield* threadState(threadId)).runs, ["running"]);

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.background-work.settle",
      commandId: CommandId.make("force-stop:settle"),
      reason: "Force stopped by user",
    });
    const settled = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      settled.runs.map((candidate) => candidate.status),
      ["interrupted"],
    );
    const result = settled.turnItems.find((item) => item.type === "run_interrupt_result");
    assert.equal(
      result?.type === "run_interrupt_result" ? result.message : undefined,
      "Force stopped by user",
    );

    // A provider confirming late changes nothing once the run has ended.
    const late = yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:late-unresponsive"),
    });
    assert.lengthOf(late.storedEvents, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["Stop", "Force stop"] as const)(
  "%s ends a running run whose provider turn already completed",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:stop-completed-turn");
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "go", "start_immediately");
      const now = yield* DateTime.now;
      const started = yield* orchestrator.getThreadProjection(threadId);
      const run = started.runs[0]!;
      const attempt = started.attempts[0]!;
      const providerThreadId = run.providerThreadId!;
      const providerTurnId = ProviderTurnId.make("provider-turn:stop-completed-turn");
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:stop-completed-turn:${event.type}`),
          threadId,
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "run.updated",
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now, activeAttemptId: attempt.id },
      });
      yield* apply({
        type: "run-attempt.updated",
        occurredAt: now,
        payload: { ...attempt, status: "completed", startedAt: now, completedAt: now },
      });
      yield* apply({
        type: "provider-turn.updated",
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: run.rootNodeId!,
          runAttemptId: attempt.id,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      // The provider session was already released.
      yield* apply({
        type: "provider-thread.updated",
        occurredAt: now,
        payload: {
          ...started.providerThreads.find((thread) => thread.id === providerThreadId)!,
          providerSessionId: ProviderSessionId.make("session:gone"),
        },
      });
      yield* send(threadId, "follow", "queue_after_active");

      if (action === "Stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-completed-turn"),
          threadId,
        });
      } else {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.forceStopThread({ threadId });
      }
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.notEqual(stopped.runs[0]?.status, "running", "the stopped run is still running");
      assert.deepInclude(stopped.attempts[0], { status: "completed", completedAt: now });
      assert.isTrue(
        stopped.turnItems.some((item) => item.type === "run_interrupt_result"),
        "the stopped run has no interrupt result",
      );
    }).pipe(Effect.provide(layerTest)),
);

// A finished delegated child whose native subagent the provider never reported ending,
// with no open turn item, and a nested native subagent on that agent's own thread.
it.effect(
  "Stop settles a delegated row whose finished child still records a running native subagent",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:held-row");
      yield* createWatchingThread(parentThreadId, 30);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "held child");
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const childRun = child.runs[0]!;
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const now = yield* DateTime.now;
      const nativeThreadId = ThreadId.make("thread:held-row-native");
      const nestedThreadId = ThreadId.make("thread:held-row-nested");
      yield* createWatchingThread(nativeThreadId, 31);
      yield* createWatchingThread(nestedThreadId, 32);
      const nativeProviderThreadId = ProviderThreadId.make("provider-thread:held-row-native");
      const runningRoot = (threadId: ThreadId, id: NodeId) => ({
        ...child.nodes.find((node) => node.id === childRun.rootNodeId)!,
        id,
        rootNodeId: id,
        threadId,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      });
      const nativeRoot = runningRoot(nativeThreadId, NodeId.make("node:held-row-native-root"));
      const nestedRoot = runningRoot(nestedThreadId, NodeId.make("node:held-row-nested-root"));
      for (const root of [nativeRoot, nestedRoot]) {
        yield* projections.apply({
          id: EventId.make(`event:held-row:${root.id}`),
          type: "node.updated",
          threadId: root.threadId,
          nodeId: root.id,
          occurredAt: now,
          payload: root,
        });
      }
      yield* projections.apply({
        id: EventId.make("event:held-row:native-turn"),
        type: "provider-turn.updated",
        threadId: nativeThreadId,
        nodeId: nativeRoot.id,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("turn:held-row-native"),
          providerThreadId: nativeProviderThreadId,
          nodeId: nativeRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const native = {
        ...task,
        id: NodeId.make("node:held-row-native"),
        threadId: childThreadId,
        runId: childRun.id,
        parentNodeId: childRun.rootNodeId!,
        origin: "provider_native" as const,
        providerThreadId: nativeProviderThreadId,
        childThreadId: nativeThreadId,
        status: "running" as const,
        completionDelivery: undefined,
      };
      yield* projections.apply({
        id: EventId.make("event:held-row:native"),
        type: "subagent.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: native,
      });
      yield* projections.apply({
        id: EventId.make("event:held-row:nested"),
        type: "subagent.updated",
        threadId: nativeThreadId,
        occurredAt: now,
        payload: {
          ...native,
          id: NodeId.make("node:held-row-nested"),
          threadId: nativeThreadId,
          runId: null,
          parentNodeId: nativeRoot.id,
          childThreadId: nestedThreadId,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:held-row:child-completed"),
        type: "run.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: { ...childRun, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
        "running",
      );
      const statuses = Effect.gen(function* () {
        const nativeAfter = yield* orchestrator.getThreadProjection(nativeThreadId);
        const nestedAfter = yield* orchestrator.getThreadProjection(nestedThreadId);
        return {
          row: (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
          native: (yield* orchestrator.getThreadProjection(childThreadId)).subagents.find(
            (subagent) => subagent.id === native.id,
          )?.status,
          nativeRoot: nativeAfter.nodes.find((node) => node.id === nativeRoot.id)?.status,
          nested: nativeAfter.subagents[0]?.status,
          nestedRoot: nestedAfter.nodes.find((node) => node.id === nestedRoot.id)?.status,
        };
      });

      // The row's Stop: the parent's task, then the child thread.
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId: CommandId.make("held-row:stop-task"),
        threadId: parentThreadId,
        runId: task.runId!,
        subagentId: task.id,
      });
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("held-row:stop-child"),
        threadId: childThreadId,
      });
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* worker.drain();
      assert.deepEqual(yield* statuses, {
        row: "completed",
        native: "interrupted",
        nativeRoot: "interrupted",
        nested: "interrupted",
        nestedRoot: "interrupted",
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { followUp: "started its turn", startedBeforeRelease: true },
  { followUp: "was promoted", startedBeforeRelease: false },
  { followUp: "switched provider instance", startedBeforeRelease: true, switchesInstance: true },
  { followUp: "has fresh context", startedBeforeRelease: true, freshContext: true },
])(
  "Force stop keeps only the session of a queued follow-up that $followUp",
  ({ startedBeforeRelease, switchesInstance = false, freshContext = false }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-force-stop-follow-up");
      const driver = adapter.driver;
      const otherInstanceId = ProviderInstanceId.make("codex-other");
      const eventQueues = new Map<
        ProviderSessionId,
        Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>
      >();
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const interrupted: Array<ProviderAdapter.ProviderAdapterV2InterruptInput> = [];
      let opened = 0;
      // Fresh context on a one-thread-per-session provider puts the follow-up on its own session.
      // The session itself reports shared threads so fresh-context cleanup leaves the stopped
      // run's session to Force stop, as pending background work would.
      const adapterCapabilities = freshContext
        ? {
            ...CodexProviderCapabilitiesV2,
            sessions: {
              ...CodexProviderCapabilitiesV2.sessions,
              supportsMultipleProviderThreadsPerSession: false,
            },
          }
        : CodexProviderCapabilitiesV2;
      const liveAdapter = (
        instanceId: ProviderInstanceId,
      ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(adapterCapabilities),
        openSession: (input) =>
          Effect.gen(function* () {
            opened += 1;
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            eventQueues.set(input.providerSessionId, events);
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: (interrupt) => Effect.sync(() => interrupted.push(interrupt)),
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      });
      // The settlement promotes the follow-up; optionally its turn starts before Force stop releases.
      const layerSessionsStartingFollowUpFirst = Layer.effect(
        ProviderSessionManager.ProviderSessionManagerV2,
        Effect.gen(function* () {
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          return ProviderSessionManager.ProviderSessionManagerV2.of({
            ...sessions,
            releaseUnlessBusy: (input) =>
              (startedBeforeRelease ? worker.drain().pipe(Effect.orDie) : Effect.void).pipe(
                Effect.andThen(sessions.releaseUnlessBusy(input)),
              ),
          });
        }),
      );
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provide(layerSessionsStartingFollowUpFirst),
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-force-stop-follow-up" },
              ProviderAdapterRegistry.layerFromAdapters([
                liveAdapter(instanceId),
                liveAdapter(otherInstanceId),
              ]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("thread:force-stop-follow-up");
        const runningTurn = orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:force-stop-follow-up"),
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Force stop follow-up",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const firstRunning = yield* runningTurn;
        yield* send(threadId, "first", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(firstRunning);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:force-stop-follow-up"),
          threadId,
          messageId: MessageId.make("message:force-stop-follow-up"),
          text: "follow-up",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...(switchesInstance
            ? { modelSelection: { ...modelSelection, instanceId: otherInstanceId } }
            : {}),
          ...(freshContext ? { freshContext } : {}),
          createdBy: "user",
          creationSource: "web",
        });

        const result = yield* threads.forceStopThread({ threadId });
        yield* worker.drain();

        assert.deepEqual(
          started.map((turn) => turn.runOrdinal),
          [1, 2],
          "the queued follow-up did not start its turn",
        );
        assert.equal(
          opened,
          switchesInstance || freshContext ? 2 : 1,
          "Force stop tore down the session the follow-up was promoted onto",
        );
        const [stopped, followUp] = [started[0]!, started[1]!];
        const providerSessionId = followUp.providerThread.providerSessionId!;
        assert.equal(
          yield* sessions.isLive(stopped.providerThread.providerSessionId!),
          !switchesInstance && !freshContext,
          "Force stop kept the stopped run's session for a follow-up on another session",
        );
        assert.isFalse(
          interrupted.some((interrupt) =>
            String(interrupt.providerTurnId).includes(followUp.attemptId),
          ),
          "Force stop of the first run interrupted the follow-up's turn",
        );
        assert.isTrue(
          yield* sessions.isLive(providerSessionId),
          "Force stop of the first run released the session the follow-up's turn is running on",
        );
        assert.deepEqual(
          result,
          { outcome: "released", sharedWithThreadIds: [] },
          "Force stop detached the thread the follow-up runs on as if its session were shared",
        );

        // The first run's provider never confirms the stop; the follow-up's turn ends normally.
        yield* Queue.offer(eventQueues.get(providerSessionId)!, {
          type: "turn.terminal",
          driver,
          providerThreadId: followUp.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${followUp.attemptId}`),
          runOrdinal: followUp.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* worker.drain();
        yield* TestClock.adjust("31 minutes");
        assert.isFalse(
          yield* sessions.isLive(providerSessionId),
          "the stopped run's unconfirmed turn kept the session from going idle",
        );
      }).pipe(Effect.provide(layerLive));
    }),
);

it.effect(
  "a child the user resumes after the parent's Stop wakes the parent when it finishes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-resume-parent");
      yield* createWatchingThread(parentThreadId, 3);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "resumed child task");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const stopCommandId = CommandId.make("stop-resume-parent");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: stopCommandId,
        threadId: parentThreadId,
        runId: parentRun.id,
        holdQueue: true,
      });
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      yield* orchestrator.recoverDelegatedTasks;
      const interrupted = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(interrupted.status, "interrupted");
      const childTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      assert.equal(childTask.status, "interrupted");

      // The user presses Resume on the stopped child.
      const resumeMessageId = MessageId.make("message:stop-resume-child:resume");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("resume:stop-resume-child"),
        threadId: childThreadId,
        messageId: resumeMessageId,
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: interrupted.id,
        createdBy: "user",
        creationSource: "web",
      });
      const resumed = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.userMessageId === resumeMessageId,
      )!;
      assert.isDefined(resumed.delegatedTaskId);

      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-resume-child:answer"),
        type: "message.updated",
        threadId: childThreadId,
        runId: resumed.id,
        occurredAt: now,
        payload: {
          id: MessageId.make("message:stop-resume-child:answer"),
          threadId: childThreadId,
          runId: resumed.id,
          nodeId: null,
          role: "assistant",
          text: "CHILD_DONE",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-resume-child:completed"),
        type: "run.updated",
        threadId: childThreadId,
        runId: resumed.id,
        occurredAt: now,
        payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;

      const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === resumed.delegatedTaskId,
      );
      assert.equal(followup?.status, "completed");
      // The resume came after the Stop, so its result is owed to the parent like any follow-up's.
      assert.notEqual(followup?.completionDelivery?.state, "disposed");
      // Reopening the cohort for the follow-up must not drop the Stop note for the interrupted task.
      const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(
        pendingStoppedDelegatedTasks({
          providerThreadId: parentRun.providerThreadId,
          runs: parentProjection.runs,
          providerTurns: parentProjection.providerTurns,
          attempts: parentProjection.attempts,
          subagents: parentProjection.subagents,
          compactionMessageIds: new Set(),
        }).map((task) => task.id),
        [childTask.id],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a delayed scoped Stop cancels a pre-cutoff queued wake when a post-cutoff sibling stays open, and strips disposed tasks without holding a mixed wake",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const delegateOnRun = (
        parentThreadId: ThreadId,
        parentRun: { readonly id: RunId; readonly rootNodeId: NodeId | null },
        task: string,
      ) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate:${task}`),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const projection = yield* orchestrator.getThreadProjection(parentThreadId);
          return projection.subagents.find((candidate) => candidate.prompt === task)!
            .childThreadId!;
        });
      const completeChild = (childThreadId: ThreadId, tag: string, answer: string) =>
        Effect.gen(function* () {
          const at = yield* DateTime.now;
          const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
          yield* projections.apply({
            id: EventId.make(`event:${tag}:answer`),
            type: "message.updated",
            threadId: childThreadId,
            runId: run.id,
            occurredAt: at,
            payload: {
              id: MessageId.make(`message:${tag}:answer`),
              threadId: childThreadId,
              runId: run.id,
              nodeId: null,
              role: "assistant",
              text: answer,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: at,
              updatedAt: at,
            },
          });
          yield* projections.apply({
            id: EventId.make(`event:${tag}:done`),
            type: "run.updated",
            threadId: childThreadId,
            runId: run.id,
            occurredAt: at,
            payload: { ...run, status: "completed", startedAt: at, completedAt: at },
          });
        });

      const dispatchReservedWake = (
        threadId: ThreadId,
        parentRunId: RunId,
        delivery: {
          readonly generation: number;
          readonly messageId: MessageId;
          readonly taskIds: ReadonlyArray<NodeId>;
        },
        commandTag: string,
      ) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`wake:${commandTag}`),
            threadId,
            messageId: delivery.messageId,
            text: `Wake for ${commandTag}`,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
            },
          });
          return (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === delivery.messageId,
          )!;
        });

      // Part 1: pre-cutoff queued wake carries olderTask while post-cutoff newerTask is still running,
      // alongside an ordinary pre-cutoff queued prompt that Stop puts on hold and an active turn still interrupting.
      const grandparentId = ThreadId.make("thread:stop-cohort-wake-grandparent");
      yield* createWatchingThread(grandparentId, 98);
      yield* send(grandparentId, "grandparent", "start_immediately");
      const childId = yield* delegate(grandparentId, "child with mixed cohort wake");
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      const childStartedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-cohort-wake:child-running"),
        type: "run.updated",
        threadId: childId,
        runId: childRun.id,
        occurredAt: childStartedAt,
        payload: { ...childRun, status: "running", startedAt: childStartedAt },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-cohort-wake:child-provider-turn"),
        type: "provider-turn.updated",
        threadId: childId,
        occurredAt: childStartedAt,
        payload: {
          id: ProviderTurnId.make("provider-turn:stop-cohort-wake:child"),
          providerThreadId: childRun.providerThreadId!,
          nodeId: childRun.rootNodeId!,
          runAttemptId: childRun.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: childStartedAt,
          completedAt: null,
        },
      });
      // Queue an ordinary pre-cutoff user prompt that Stop will hold.
      yield* send(childId, "ordinary-queued-prompt", "queue_after_active");
      const ordinaryPromptRun = (yield* orchestrator.getThreadProjection(childId)).runs.at(-1)!;
      assert.equal(ordinaryPromptRun.status, "queued");
      const olderGrandchildId = yield* delegateOnRun(childId, childRun, "older grandchild");

      // Complete olderGrandchildId so Orchestrator reserves and queues a pre-cutoff wake on childId.
      yield* completeChild(olderGrandchildId, "stop-cohort-wake:older", "OLDER_RESULT");
      yield* orchestrator.recoverDelegatedTasks;
      const childAfterOlder = yield* orchestrator.getThreadProjection(childId);
      const olderTask = childAfterOlder.subagents[0]!;
      const preCutoffDelivery = childAfterOlder.runs.find((run) => run.id === childRun.id)!
        .delegatedCompletion?.delivery;
      assert.isNotNull(preCutoffDelivery);
      const preCutoffWakeRun = yield* dispatchReservedWake(
        childId,
        childRun.id,
        preCutoffDelivery!,
        "pre-cutoff-older",
      );
      assert.equal(preCutoffWakeRun.status, "queued");

      // Commit grandparent Stop before newerGrandchild starts.
      const stopCommandId = CommandId.make("stop-cohort-wake:grandparent-stop");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: stopCommandId,
        threadId: grandparentId,
      });

      // Advance clock past stopCommittedAt and spawn a post-cutoff sibling in the same cohort.
      yield* TestClock.adjust("1 second");
      const newerGrandchildId = yield* delegateOnRun(childId, childRun, "newer grandchild");
      const newerTask = (yield* orchestrator.getThreadProjection(childId)).subagents.find(
        (task) => task.childThreadId === newerGrandchildId,
      )!;

      // Run the delayed Stop walk while childRun is still running (provider turn still interrupting).
      yield* threads.stopDelegatedTasks({
        threadId: grandparentId,
        commandId: stopCommandId,
        settleOutbox: true,
      });

      const childAfterStop = yield* orchestrator.getThreadProjection(childId);
      const ordinaryAfterStop = childAfterStop.runs.find((run) => run.id === ordinaryPromptRun.id)!;
      const wakeAfterStop = childAfterStop.runs.find((run) => run.id === preCutoffWakeRun.id)!;
      const childRunAfterStop = childAfterStop.runs.find((run) => run.id === childRun.id)!;
      const olderAfterStop = childAfterStop.subagents.find((task) => task.id === olderTask.id)!;
      const newerAfterStop = childAfterStop.subagents.find((task) => task.id === newerTask.id)!;

      // The ordinary pre-cutoff prompt is held, olderTask is disposed and its queued wake is cancelled,
      // and the cohort stays open with delivery cleared so newerTask schedules a fresh unheld wake.
      assert.equal(ordinaryAfterStop.status, "queued");
      assert.isTrue(ordinaryAfterStop.queueHeld === true);
      assert.equal(childRunAfterStop.status, "running");
      assert.equal(olderAfterStop.completionDelivery?.state, "disposed");
      assert.equal(wakeAfterStop.status, "cancelled");
      assert.equal(childRunAfterStop.delegatedCompletion?.disposition, "open");
      assert.isNull(childRunAfterStop.delegatedCompletion?.delivery);
      assert.notEqual(newerAfterStop.completionDelivery?.state, "disposed");

      // Completing newerGrandchildId while childRun is still interrupting and ordinaryPromptRun is held
      // reserves and queues a fresh replacement wake that does NOT inherit queueHeld.
      yield* completeChild(newerGrandchildId, "stop-cohort-wake:newer", "NEWER_RESULT");
      yield* orchestrator.recoverDelegatedTasks;

      const childAfterNewer = yield* orchestrator.getThreadProjection(childId);
      const newerDelivery = childAfterNewer.runs.find((run) => run.id === childRun.id)!
        .delegatedCompletion?.delivery;
      assert.isNotNull(newerDelivery);
      assert.notEqual(newerDelivery!.messageId, preCutoffDelivery!.messageId);
      assert.deepEqual(newerDelivery!.taskIds, [newerTask.id]);
      const freshWakeRun = yield* dispatchReservedWake(
        childId,
        childRun.id,
        newerDelivery!,
        "post-cutoff-newer",
      );
      assert.notEqual(freshWakeRun.id, preCutoffWakeRun.id);
      assert.equal(freshWakeRun.status, "queued");
      assert.isFalse(freshWakeRun.queueHeld === true);

      // Part 2: if a post-cutoff sibling already coalesced into a pre-cutoff queued wake before
      // the delayed Stop ran, Stop strips the disposed pre-cutoff task and leaves the wake unheld.
      const mixedGrandparentId = ThreadId.make("thread:stop-mixed-wake-grandparent");
      yield* createWatchingThread(mixedGrandparentId, 99);
      yield* send(mixedGrandparentId, "mixed grandparent", "start_immediately");
      const mixedChildId = yield* delegate(mixedGrandparentId, "mixed child");
      const mixedChildRun = (yield* orchestrator.getThreadProjection(mixedChildId)).runs[0]!;
      const mixedOlderId = yield* delegateOnRun(mixedChildId, mixedChildRun, "mixed older");
      yield* completeChild(mixedOlderId, "stop-mixed-wake:older", "MIXED_OLDER");
      yield* orchestrator.recoverDelegatedTasks;
      const mixedAfterOlder = yield* orchestrator.getThreadProjection(mixedChildId);
      const mixedDelivery = mixedAfterOlder.runs.find((run) => run.id === mixedChildRun.id)!
        .delegatedCompletion?.delivery;
      assert.isNotNull(mixedDelivery);
      const mixedWakeMsgId = mixedDelivery!.messageId;
      const mixedWakeRun = yield* dispatchReservedWake(
        mixedChildId,
        mixedChildRun.id,
        mixedDelivery!,
        "mixed-older",
      );
      assert.equal(mixedWakeRun.status, "queued");

      const mixedStopId = CommandId.make("stop-mixed-wake:grandparent-stop");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: mixedStopId,
        threadId: mixedGrandparentId,
      });

      // Spawn a post-cutoff sibling and coalesce it into the queued pre-cutoff wake before Stop walks.
      yield* TestClock.adjust("1 second");
      const mixedNewerId = yield* delegateOnRun(mixedChildId, mixedChildRun, "mixed newer");
      const mixedNewerTask = (yield* orchestrator.getThreadProjection(mixedChildId)).subagents.find(
        (task) => task.childThreadId === mixedNewerId,
      )!;
      yield* completeChild(mixedNewerId, "stop-mixed-wake:newer", "MIXED_NEWER");
      yield* orchestrator.recoverDelegatedTasks;

      yield* threads.stopDelegatedTasks({
        threadId: mixedGrandparentId,
        commandId: mixedStopId,
        settleOutbox: true,
      });

      const mixedAfterStop = yield* orchestrator.getThreadProjection(mixedChildId);
      const mixedWakeAfterStop = mixedAfterStop.runs.find((run) => run.id === mixedWakeRun.id)!;
      const mixedWakeMsgAfterStop = mixedAfterStop.messages.find(
        (msg) => msg.id === mixedWakeMsgId,
      )!;
      const mixedRunAfterStop = mixedAfterStop.runs.find((run) => run.id === mixedChildRun.id)!;
      assert.equal(mixedWakeAfterStop.status, "queued");
      assert.isFalse(mixedWakeAfterStop.queueHeld === true);
      assert.deepEqual(mixedRunAfterStop.delegatedCompletion?.delivery?.taskIds, [
        mixedNewerTask.id,
      ]);
      assert.deepEqual(mixedWakeMsgAfterStop.delegatedCompletion?.taskIds, [mixedNewerTask.id]);
      assert.notInclude(mixedWakeMsgAfterStop.text, "MIXED_OLDER");
      assert.include(mixedWakeMsgAfterStop.text, "MIXED_NEWER");

      // Part 3: if that mixed pre-cutoff wake already advanced to `starting` (before provider start)
      // when the delayed scoped Stop interrupts it, Stop disposes the pre-cutoff task and finalization
      // re-reserves a fresh wake for the post-cutoff sibling instead of marking it delivered.
      const startingGrandparentId = ThreadId.make("thread:stop-starting-wake-grandparent");
      yield* createWatchingThread(startingGrandparentId, 100);
      yield* send(startingGrandparentId, "starting grandparent", "start_immediately");
      const startingChildId = yield* delegate(startingGrandparentId, "starting child");
      const startingChildRun = (yield* orchestrator.getThreadProjection(startingChildId)).runs[0]!;
      const startingOlderId = yield* delegateOnRun(
        startingChildId,
        startingChildRun,
        "starting older",
      );
      yield* completeChild(startingOlderId, "stop-starting-wake:older", "STARTING_OLDER");
      yield* orchestrator.recoverDelegatedTasks;
      const startingAfterOlder = yield* orchestrator.getThreadProjection(startingChildId);
      const startingDelivery = startingAfterOlder.runs.find(
        (run) => run.id === startingChildRun.id,
      )!.delegatedCompletion?.delivery;
      assert.isNotNull(startingDelivery);
      const startingWakeRun = yield* dispatchReservedWake(
        startingChildId,
        startingChildRun.id,
        startingDelivery!,
        "starting-older",
      );
      assert.equal(startingWakeRun.status, "queued");

      const startingStopId = CommandId.make("stop-starting-wake:grandparent-stop");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: startingStopId,
        threadId: startingGrandparentId,
      });

      // Spawn and complete a post-cutoff sibling so it coalesces into the queued wake,
      // then finish startingChildRun and advance the wake to `starting` (startedAt: null).
      yield* TestClock.adjust("1 second");
      const startingNewerId = yield* delegateOnRun(
        startingChildId,
        startingChildRun,
        "starting newer",
      );
      const startingNewerTask = (yield* orchestrator.getThreadProjection(
        startingChildId,
      )).subagents.find((task) => task.childThreadId === startingNewerId)!;
      yield* completeChild(startingNewerId, "stop-starting-wake:newer", "STARTING_NEWER");
      yield* orchestrator.recoverDelegatedTasks;

      const atStarting = yield* DateTime.now;
      const startingChildBeforePromote = yield* orchestrator.getThreadProjection(startingChildId);
      const latestChildRun = startingChildBeforePromote.runs.find(
        (run) => run.id === startingChildRun.id,
      )!;
      const latestWakeRun = startingChildBeforePromote.runs.find(
        (run) => run.id === startingWakeRun.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:stop-starting-wake:child-completed"),
        type: "run.updated",
        threadId: startingChildId,
        runId: latestChildRun.id,
        occurredAt: atStarting,
        payload: {
          ...latestChildRun,
          status: "completed",
          startedAt: latestChildRun.requestedAt,
          completedAt: atStarting,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-starting-wake:wake-starting"),
        type: "run.updated",
        threadId: startingChildId,
        runId: latestWakeRun.id,
        occurredAt: atStarting,
        payload: { ...latestWakeRun, status: "starting", startedAt: null },
      });

      // Delayed scoped Stop leaves the starting mixed wake uninterrupted, disposes olderTask,
      // and rewrites the stored wake prompt so provider turn start sends only startingNewerTask.
      yield* threads.stopDelegatedTasks({
        threadId: startingGrandparentId,
        commandId: startingStopId,
        settleOutbox: true,
      });
      yield* orchestrator.recoverDelegatedTasks;

      const startingAfterStop = yield* orchestrator.getThreadProjection(startingChildId);
      const survivingWake = startingAfterStop.runs.find((run) => run.id === startingWakeRun.id)!;
      const survivingWakeMessage = startingAfterStop.messages.find(
        (msg) => msg.id === startingDelivery!.messageId,
      )!;
      const startingOlderAfter = startingAfterStop.subagents.find(
        (task) => task.childThreadId === startingOlderId,
      )!;
      const startingNewerAfter = startingAfterStop.subagents.find(
        (task) => task.id === startingNewerTask.id,
      )!;
      const startingCohortAfter = startingAfterStop.runs.find(
        (run) => run.id === startingChildRun.id,
      )!.delegatedCompletion;

      assert.equal(survivingWake.status, "starting");
      assert.equal(startingOlderAfter.completionDelivery?.state, "disposed");
      assert.equal(startingNewerAfter.completionDelivery?.state, "claimed");
      assert.equal(startingCohortAfter?.disposition, "open");
      assert.isNotNull(startingCohortAfter?.delivery);
      assert.equal(startingCohortAfter?.delivery?.messageId, startingDelivery!.messageId);
      assert.deepEqual(startingCohortAfter?.delivery?.taskIds, [startingNewerTask.id]);
      assert.deepEqual(survivingWakeMessage.delegatedCompletion?.taskIds, [startingNewerTask.id]);
      assert.notInclude(survivingWakeMessage.text, "STARTING_OLDER");
      assert.include(survivingWakeMessage.text, "STARTING_NEWER");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "scoped Stop rewrites a mixed wake paused after running write so the provider only receives post-cutoff results",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-running-wake-prune");
      const driver = adapter.driver;
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      let pausedWake: { readonly threadId: ThreadId; readonly excludedRunId: RunId } | null = null;
      let pausedWakeRunId: RunId | null = null;
      const runningCommitted = yield* Deferred.make<void>();
      const resumeBeforeStartTurn = yield* Deferred.make<void>();
      const liveAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "completed",
                      startedAt: now,
                      completedAt: now,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-running-wake-prune" },
              ProviderAdapterRegistry.layerFromAdapters([liveAdapter]),
              {
                databaseLayer: layerDatabase,
                runEffectWorker: false,
                wrapProjectionStore: (store) => ({
                  ...store,
                  getRun: (threadId, runId) =>
                    store.getRun(threadId, runId).pipe(
                      Effect.tap((run) => {
                        if (
                          pausedWake !== null &&
                          threadId === pausedWake.threadId &&
                          run !== undefined &&
                          run.id !== pausedWake.excludedRunId &&
                          run.status === "running"
                        ) {
                          pausedWake = null;
                          pausedWakeRunId = run.id;
                          return Deferred.succeed(runningCommitted, undefined).pipe(
                            Effect.andThen(Deferred.await(resumeBeforeStartTurn)),
                          );
                        }
                        return Effect.void;
                      }),
                    ),
                }),
              },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const grandparentId = ThreadId.make("thread:running-wake-grandparent");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${grandparentId}`),
          threadId: grandparentId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Grandparent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* send(grandparentId, "parent work", "start_immediately");
        const childId = yield* delegate(grandparentId, "delegate child");
        const childBefore = yield* orchestrator.getThreadProjection(childId);
        const childInitialRun = childBefore.runs[0]!;

        const settleSubagent = (targetId: ThreadId, summary: string) =>
          Effect.gen(function* () {
            const proj = yield* orchestrator.getThreadProjection(targetId);
            const run = proj.runs.at(-1)!;
            const settledAt = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`evt:msg:${targetId}`),
                  type: "message.updated",
                  threadId: targetId,
                  runId: run.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: settledAt,
                  payload: {
                    id: MessageId.make(`message:assistant:${targetId}`),
                    threadId: targetId,
                    runId: run.id,
                    nodeId: null,
                    role: "assistant",
                    text: summary,
                    attachments: [],
                    streaming: false,
                    createdBy: "agent",
                    creationSource: "server",
                    createdAt: settledAt,
                    updatedAt: settledAt,
                  },
                },
                {
                  id: EventId.make(`evt:done:${targetId}`),
                  type: "run.updated",
                  threadId: targetId,
                  runId: run.id,
                  ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: settledAt,
                  payload: {
                    ...run,
                    status: "completed",
                    completedAt: settledAt,
                  },
                },
              ],
            });
          });

        const olderId = yield* delegate(childId, "older work");
        yield* TestClock.adjust("1 second");
        const stopId = CommandId.make("stop:running-wake-prune");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopId,
          threadId: grandparentId,
        });
        // Simulate a delayed stop worker so the mixed wake reaches `running` before Stop arrives.
        const delayedStopAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET available_at = ${delayedStopAt}
          WHERE effect_type = 'thread.stop-delegated'
        `;
        yield* TestClock.adjust("1 second");
        const newerId = yield* delegate(childId, "newer work");

        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`evt:complete:${childInitialRun.id}`),
              type: "run.updated",
              threadId: childId,
              runId: childInitialRun.id,
              ...(childInitialRun.rootNodeId === null
                ? {}
                : { nodeId: childInitialRun.rootNodeId }),
              providerInstanceId: childInitialRun.providerInstanceId,
              occurredAt: now,
              payload: {
                ...childInitialRun,
                status: "completed",
                completedAt: now,
              },
            },
          ],
        });
        yield* settleSubagent(olderId, "RUNNING_OLDER");
        yield* settleSubagent(newerId, "RUNNING_NEWER");
        yield* orchestrator.recoverDelegatedTasks;

        const beforeDrain = yield* orchestrator.getThreadProjection(childId);
        const delivery = beforeDrain.runs.find((run) => run.id === childInitialRun.id)!
          .delegatedCompletion?.delivery;
        assert.isNotNull(delivery);
        assert.equal(delivery?.taskIds.length, 2);

        let wakeRun = beforeDrain.runs.find((run) => run.userMessageId === delivery!.messageId);
        if (wakeRun === undefined) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake:running-wake-prune"),
            threadId: childId,
            messageId: delivery!.messageId,
            text: "Delegated task older [completed]: RUNNING_OLDER\n\nDelegated task newer [completed]: RUNNING_NEWER",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: childInitialRun.id,
              generation: delivery!.generation,
              taskIds: delivery!.taskIds,
            },
          });
          wakeRun = (yield* orchestrator.getThreadProjection(childId)).runs.find(
            (run) => run.userMessageId === delivery!.messageId,
          );
        }
        assert.isDefined(wakeRun);
        assert.equal(wakeRun!.status, "starting");

        pausedWake = { threadId: childId, excludedRunId: childInitialRun.id };
        const drainFiber = yield* Effect.forkScoped(worker.drain());
        yield* Deferred.await(runningCommitted);
        assert.equal(pausedWakeRunId, wakeRun!.id);

        const duringPause = yield* orchestrator.getThreadProjection(childId);
        assert.equal(duringPause.runs.find((run) => run.id === pausedWakeRunId)?.status, "running");
        assert.isUndefined(started.find((turn) => turn.runId === pausedWakeRunId));

        yield* threads.stopDelegatedTasks({
          threadId: grandparentId,
          commandId: stopId,
          settleOutbox: true,
        });

        yield* Deferred.succeed(resumeBeforeStartTurn, undefined);
        yield* Fiber.join(drainFiber);

        const olderTaskId = beforeDrain.subagents.find((t) => t.childThreadId === olderId)!.id;
        const newerTaskId = beforeDrain.subagents.find((t) => t.childThreadId === newerId)!.id;
        const wakeTurn = started.find((turn) => turn.runId === pausedWakeRunId);
        assert.isDefined(wakeTurn);
        assert.notInclude(wakeTurn!.message.text, "RUNNING_OLDER");
        assert.notInclude(wakeTurn!.message.text, "RUNNING_NEWER");
        assert.notInclude(wakeTurn!.message.text, olderTaskId);
        assert.include(
          wakeTurn!.message.text,
          `task_status ${JSON.stringify({ taskId: newerTaskId })}`,
        );
        assert.isDefined(wakeTurn!.resolveLatestMessageText);

        // Persisted wake turn item (notification or user_message) must also be pruned so later
        // provider handoffs never reintroduce the disposed pre-cutoff result.
        const afterPrune = yield* orchestrator.getThreadProjection(childId);
        const wakeTurnItem = afterPrune.turnItems.find(
          (item) =>
            (item.type === "notification" || item.type === "user_message") &&
            item.runId === pausedWakeRunId,
        );
        assert.isDefined(wakeTurnItem);
        if (wakeTurnItem?.type === "notification") {
          assert.equal(wakeTurnItem.source.kind, "delegated_task");
          if (wakeTurnItem.source.kind === "delegated_task") {
            assert.equal(wakeTurnItem.source.taskIds.length, 1);
          }
          assert.notInclude(wakeTurnItem.summary, "older work");
          assert.include(wakeTurnItem.summary, "newer work");
        } else if (wakeTurnItem?.type === "user_message") {
          assert.notInclude(wakeTurnItem.text, "RUNNING_OLDER");
          assert.include(wakeTurnItem.text, "RUNNING_NEWER");
        }
      }).pipe(Effect.provide(layerLive));
    }).pipe(Effect.scoped),
);

it.effect(
  "scoped Stop interrupts a post-cutoff-created wake containing only pre-cutoff results, and resolveLatestMessageText re-reads pruned prompts inside adapter startTurn",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-adapter-window");
      const driver = adapter.driver;
      const submittedPrompts: Array<{ readonly runId: RunId; readonly text: string }> = [];
      let pauseInAdapterForRun: RunId | null = null;
      const enteredAdapter = yield* Deferred.make<void>();
      const releaseAdapter = yield* Deferred.make<void>();

      const liveAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  if (pauseInAdapterForRun === turn.runId) {
                    pauseInAdapterForRun = null;
                    yield* Deferred.succeed(enteredAdapter, undefined);
                    yield* Deferred.await(releaseAdapter);
                  }
                  const effectiveText =
                    turn.resolveLatestMessageText === undefined
                      ? turn.message.text
                      : yield* turn.resolveLatestMessageText();
                  if (effectiveText === null) return;
                  submittedPrompts.push({ runId: turn.runId, text: effectiveText });
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "completed",
                      startedAt: now,
                      completedAt: now,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-adapter-window" },
              ProviderAdapterRegistry.layerFromAdapters([liveAdapter]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagementService.ThreadManagementService;

        const settleSubagent = (targetId: ThreadId, summary: string) =>
          Effect.gen(function* () {
            const proj = yield* orchestrator.getThreadProjection(targetId);
            const run = proj.runs.at(-1)!;
            const settledAt = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`evt:msg:${targetId}`),
                  type: "message.updated",
                  threadId: targetId,
                  runId: run.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: settledAt,
                  payload: {
                    id: MessageId.make(`message:assistant:${targetId}`),
                    threadId: targetId,
                    runId: run.id,
                    nodeId: null,
                    role: "assistant",
                    text: summary,
                    attachments: [],
                    streaming: false,
                    createdBy: "agent",
                    creationSource: "server",
                    createdAt: settledAt,
                    updatedAt: settledAt,
                  },
                },
                {
                  id: EventId.make(`evt:done:${targetId}`),
                  type: "run.updated",
                  threadId: targetId,
                  runId: run.id,
                  ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: settledAt,
                  payload: {
                    ...run,
                    status: "completed",
                    completedAt: settledAt,
                  },
                },
              ],
            });
          });

        // Case A: A wake containing ONLY a pre-cutoff task whose wake run was created AFTER the
        // Stop cutoff must still be interrupted by the delayed scoped Stop and never submitted.
        const gpA = ThreadId.make("thread:pre-cutoff-only-gp");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${gpA}`),
          threadId: gpA,
          projectId: ProjectId.make("project:thread-stop"),
          title: "GP A",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* send(gpA, "gp a work", "start_immediately");
        const childA = yield* delegate(gpA, "child a");
        const childARun = (yield* orchestrator.getThreadProjection(childA)).runs[0]!;
        const olderA = yield* delegate(childA, "older a");
        yield* TestClock.adjust("1 second");
        const stopA = CommandId.make("stop:pre-cutoff-only");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopA,
          threadId: gpA,
        });
        const delayedA = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET available_at = ${delayedA}
          WHERE effect_type = 'thread.stop-delegated'
        `;
        yield* TestClock.adjust("2 seconds");
        const nowA = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`evt:complete:${childARun.id}`),
              type: "run.updated",
              threadId: childA,
              runId: childARun.id,
              ...(childARun.rootNodeId === null ? {} : { nodeId: childARun.rootNodeId }),
              providerInstanceId: childARun.providerInstanceId,
              occurredAt: nowA,
              payload: { ...childARun, status: "completed", completedAt: nowA },
            },
          ],
        });
        yield* settleSubagent(olderA, "ONLY_PRE_CUTOFF");
        yield* orchestrator.recoverDelegatedTasks;

        const projABefore = yield* orchestrator.getThreadProjection(childA);
        const deliveryA = projABefore.runs.find((run) => run.id === childARun.id)!
          .delegatedCompletion?.delivery;
        assert.isNotNull(deliveryA);
        let wakeA = projABefore.runs.find((run) => run.userMessageId === deliveryA!.messageId);
        if (wakeA === undefined) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake:pre-cutoff-only"),
            threadId: childA,
            messageId: deliveryA!.messageId,
            text: "Delegated task older a [completed]: ONLY_PRE_CUTOFF",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: childARun.id,
              generation: deliveryA!.generation,
              taskIds: deliveryA!.taskIds,
            },
          });
          wakeA = (yield* orchestrator.getThreadProjection(childA)).runs.find(
            (run) => run.userMessageId === deliveryA!.messageId,
          );
        }
        assert.isDefined(wakeA);
        assert.equal(wakeA!.status, "starting");

        yield* threads.stopDelegatedTasks({
          threadId: gpA,
          commandId: stopA,
          settleOutbox: true,
        });
        yield* worker.drain();

        const projAAfter = yield* orchestrator.getThreadProjection(childA);
        assert.equal(projAAfter.runs.find((run) => run.id === wakeA!.id)?.status, "interrupted");
        assert.isNull(
          projAAfter.runs.find((run) => run.id === childARun.id)?.delegatedCompletion?.delivery,
        );
        assert.isUndefined(submittedPrompts.find((entry) => entry.runId === wakeA!.id));

        // Case B: A mixed wake paused INSIDE adapter startTurn (e.g. during Codex config/read)
        // picks up the pruned prompt via resolveLatestMessageText before transmitting.
        const gpB = ThreadId.make("thread:adapter-window-gp");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${gpB}`),
          threadId: gpB,
          projectId: ProjectId.make("project:thread-stop"),
          title: "GP B",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* send(gpB, "gp b work", "start_immediately");
        const childB = yield* delegate(gpB, "child b");
        const childBRun = (yield* orchestrator.getThreadProjection(childB)).runs[0]!;
        const olderB = yield* delegate(childB, "older b");
        yield* TestClock.adjust("1 second");
        const stopB = CommandId.make("stop:adapter-window");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopB,
          threadId: gpB,
        });
        const delayedB = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET available_at = ${delayedB}
          WHERE effect_type = 'thread.stop-delegated'
        `;
        yield* TestClock.adjust("1 second");
        const newerB = yield* delegate(childB, "newer b");
        const nowB = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`evt:complete:${childBRun.id}`),
              type: "run.updated",
              threadId: childB,
              runId: childBRun.id,
              ...(childBRun.rootNodeId === null ? {} : { nodeId: childBRun.rootNodeId }),
              providerInstanceId: childBRun.providerInstanceId,
              occurredAt: nowB,
              payload: { ...childBRun, status: "completed", completedAt: nowB },
            },
          ],
        });
        yield* settleSubagent(olderB, "ADAPTER_OLDER");
        yield* settleSubagent(newerB, "ADAPTER_NEWER");
        yield* orchestrator.recoverDelegatedTasks;

        const projBBefore = yield* orchestrator.getThreadProjection(childB);
        const deliveryB = projBBefore.runs.find((run) => run.id === childBRun.id)!
          .delegatedCompletion?.delivery;
        assert.isNotNull(deliveryB);
        let wakeB = projBBefore.runs.find((run) => run.userMessageId === deliveryB!.messageId);
        if (wakeB === undefined) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake:adapter-window"),
            threadId: childB,
            messageId: deliveryB!.messageId,
            text: "Delegated task older b [completed]: ADAPTER_OLDER\n\nDelegated task newer b [completed]: ADAPTER_NEWER",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: childBRun.id,
              generation: deliveryB!.generation,
              taskIds: deliveryB!.taskIds,
            },
          });
          wakeB = (yield* orchestrator.getThreadProjection(childB)).runs.find(
            (run) => run.userMessageId === deliveryB!.messageId,
          );
        }
        assert.isDefined(wakeB);

        pauseInAdapterForRun = wakeB!.id;
        const drainB = yield* Effect.forkScoped(worker.drain());
        yield* Deferred.await(enteredAdapter);

        yield* threads.stopDelegatedTasks({
          threadId: gpB,
          commandId: stopB,
          settleOutbox: true,
        });
        yield* Deferred.succeed(releaseAdapter, undefined);
        yield* Fiber.join(drainB);

        const olderTaskB = projBBefore.subagents.find((t) => t.childThreadId === olderB)!.id;
        const newerTaskB = projBBefore.subagents.find((t) => t.childThreadId === newerB)!.id;
        const sentB = submittedPrompts.find((entry) => entry.runId === wakeB!.id);
        assert.isDefined(sentB);
        assert.notInclude(sentB!.text, "ADAPTER_OLDER");
        assert.notInclude(sentB!.text, "ADAPTER_NEWER");
        assert.notInclude(sentB!.text, olderTaskB);
        assert.include(sentB!.text, `task_status ${JSON.stringify({ taskId: newerTaskB })}`);
      }).pipe(Effect.provide(layerLive));
    }).pipe(Effect.scoped),
);

it.effect(
  "resolveLatestMessageText aborts a disposed wake whose provider turn already emitted running and scoped Stop preserves post-cutoff watches",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-acp-and-watches");
      const driver = adapter.driver;
      const submittedPrompts: Array<{ readonly runId: RunId; readonly text: string }> = [];
      let pauseAfterRunningTurnForRun: RunId | null = null;
      const emittedRunning = yield* Deferred.make<void>();
      const releasePrompt = yield* Deferred.make<void>();
      const promptResolved = yield* Deferred.make<string | null>();
      const sessionScope = yield* Effect.scope;

      const liveAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  const turnNow = yield* DateTime.now;
                  const runningTurn = {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong" as const,
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running" as const,
                    startedAt: turnNow,
                    completedAt: null,
                  };
                  // Emit provider_turn.updated("running") BEFORE transmitting the prompt, as ACP does.
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: runningTurn,
                  });
                  if (pauseAfterRunningTurnForRun === turn.runId) {
                    pauseAfterRunningTurnForRun = null;
                    yield* Deferred.succeed(emittedRunning, undefined);
                    // Fork prompt transmission into session scope, matching ACP's followPrompt fiber.
                    yield* Effect.gen(function* () {
                      yield* Deferred.await(releasePrompt);
                      const latest =
                        turn.resolveLatestMessageText === undefined
                          ? turn.message.text
                          : yield* turn.resolveLatestMessageText();
                      yield* Deferred.succeed(promptResolved, latest);
                      if (latest === null) {
                        yield* Queue.offer(events, {
                          type: "provider_turn.updated",
                          driver,
                          providerTurn: {
                            ...runningTurn,
                            status: "interrupted",
                            completedAt: turnNow,
                          },
                        });
                        return;
                      }
                      submittedPrompts.push({ runId: turn.runId, text: latest });
                      yield* Queue.offer(events, {
                        type: "provider_turn.updated",
                        driver,
                        providerTurn: {
                          ...runningTurn,
                          status: "completed",
                          completedAt: turnNow,
                        },
                      });
                    }).pipe(Effect.forkIn(sessionScope));
                    return;
                  }
                  submittedPrompts.push({ runId: turn.runId, text: turn.message.text });
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: { ...runningTurn, status: "completed", completedAt: turnNow },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-acp-and-watches" },
              ProviderAdapterRegistry.layerFromAdapters([liveAdapter]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagementService.ThreadManagementService;

        const createThread = (threadId: ThreadId, title: string) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make("project:thread-stop"),
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

        // Part 1: ACP emits running provider turn before prompt submission; Stop clears cohort delivery
        // while app run stays running, and resolveLatestMessageText returns null so no prompt is sent.
        const gp = ThreadId.make("thread:acp-gp");
        yield* createThread(gp, "GP");
        yield* send(gp, "gp work", "start_immediately");
        const child = yield* delegate(gp, "acp child");
        const childRun = (yield* orchestrator.getThreadProjection(child)).runs[0]!;
        const older = yield* delegate(child, "acp older");
        yield* TestClock.adjust("1 second");
        const stopCmd = CommandId.make("stop:acp-window");
        yield* orchestrator.dispatch({ type: "thread.stop", commandId: stopCmd, threadId: gp });
        const delayed = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET available_at = ${delayed}
          WHERE effect_type = 'thread.stop-delegated'
        `;
        yield* TestClock.adjust("1 second");
        const nowComplete = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`evt:complete:${childRun.id}`),
              type: "run.updated",
              threadId: child,
              runId: childRun.id,
              ...(childRun.rootNodeId === null ? {} : { nodeId: childRun.rootNodeId }),
              providerInstanceId: childRun.providerInstanceId,
              occurredAt: nowComplete,
              payload: { ...childRun, status: "completed", completedAt: nowComplete },
            },
          ],
        });
        const olderRun = (yield* orchestrator.getThreadProjection(older)).runs[0]!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`evt:msg:${older}`),
              type: "message.updated",
              threadId: older,
              runId: olderRun.id,
              providerInstanceId: olderRun.providerInstanceId,
              occurredAt: nowComplete,
              payload: {
                id: MessageId.make(`msg:reply:${older}`),
                threadId: older,
                runId: olderRun.id,
                nodeId: null,
                role: "assistant",
                text: "ACP_DISPOSED_RESULT",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: nowComplete,
                updatedAt: nowComplete,
              },
            },
            {
              id: EventId.make(`evt:complete:${olderRun.id}`),
              type: "run.updated",
              threadId: older,
              runId: olderRun.id,
              ...(olderRun.rootNodeId === null ? {} : { nodeId: olderRun.rootNodeId }),
              providerInstanceId: olderRun.providerInstanceId,
              occurredAt: nowComplete,
              payload: { ...olderRun, status: "completed", completedAt: nowComplete },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const projBefore = yield* orchestrator.getThreadProjection(child);
        const delivery = projBefore.runs.find((run) => run.id === childRun.id)!.delegatedCompletion
          ?.delivery;
        assert.isNotNull(delivery);
        let wakeRun = projBefore.runs.find((run) => run.userMessageId === delivery!.messageId);
        if (wakeRun === undefined) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake:acp-window"),
            threadId: child,
            messageId: delivery!.messageId,
            text: "Delegated task acp older [completed]: ACP_DISPOSED_RESULT",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: childRun.id,
              generation: delivery!.generation,
              taskIds: delivery!.taskIds,
            },
          });
          wakeRun = (yield* orchestrator.getThreadProjection(child)).runs.find(
            (run) => run.userMessageId === delivery!.messageId,
          );
        }
        assert.isDefined(wakeRun);

        const providerTurnRunningPersisted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.threadId === child &&
              event.type === "provider-turn.updated" &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        pauseAfterRunningTurnForRun = wakeRun!.id;
        yield* worker.drain();
        yield* Deferred.await(emittedRunning);
        yield* Fiber.join(providerTurnRunningPersisted);
        // Verify the provider turn is persisted as running while the app run is still running.
        const projDuringAcpWindow = yield* orchestrator.getThreadProjection(child);
        assert.equal(
          projDuringAcpWindow.runs.find((run) => run.id === wakeRun!.id)?.status,
          "running",
        );
        assert.isTrue(projDuringAcpWindow.providerTurns.some((turn) => turn.status === "running"));

        yield* threads.stopDelegatedTasks({
          threadId: gp,
          commandId: stopCmd,
          settleOutbox: true,
        });
        // Stop queued the interrupt and cleared cohort delivery while the app run is still running.
        const projAfterStop = yield* orchestrator.getThreadProjection(child);
        assert.equal(projAfterStop.runs.find((run) => run.id === wakeRun!.id)?.status, "running");
        assert.isNull(
          projAfterStop.runs.find((run) => run.id === childRun.id)?.delegatedCompletion?.delivery,
        );

        yield* Deferred.succeed(releasePrompt, undefined);
        const resolvedAfterStop = yield* Deferred.await(promptResolved);
        assert.isNull(resolvedAfterStop);
        assert.isUndefined(submittedPrompts.find((entry) => entry.runId === wakeRun!.id));

        // Part 2: Delayed scoped Stop removes pre-cutoff watches while preserving post-cutoff thread & PR watches.
        const watchParent = ThreadId.make("thread:watch-parent");
        const watchTargetPre = ThreadId.make("thread:watch-target-pre");
        const watchTargetPost = ThreadId.make("thread:watch-target-post");
        yield* createThread(watchParent, "Watch Parent");
        yield* createThread(watchTargetPre, "Pre Target");
        yield* createThread(watchTargetPost, "Post Target");
        yield* send(watchParent, "parent work", "start_immediately");
        const watchChild = yield* delegate(watchParent, "watch child");
        const preWatchAt = yield* DateTime.now;
        yield* TestClock.adjust("1 second");
        const stopWatchesCmd = CommandId.make("stop:watches-cutoff");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: stopWatchesCmd,
          threadId: watchParent,
        });
        const delayedWatch = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET available_at = ${delayedWatch}
          WHERE effect_type = 'thread.stop-delegated'
        `;
        yield* TestClock.adjust("2 seconds");
        const postWatchAt = yield* DateTime.now;
        assert.isTrue(DateTime.isGreaterThan(postWatchAt, preWatchAt));
        const preWatchIso = DateTime.formatIso(preWatchAt);
        const postWatchIso = DateTime.formatIso(postWatchAt);
        const watchChildProj = yield* orchestrator.getThreadProjection(watchChild);
        const withWatches = {
          ...watchChildProj.thread,
          threadWatches: [
            { targetThreadId: watchTargetPre, mode: "once" as const, createdAt: preWatchIso },
            { targetThreadId: watchTargetPost, mode: "once" as const, createdAt: postWatchIso },
          ],
          pullRequests: [
            {
              host: "github",
              repository: "org/repo",
              number: 1,
              url: "https://github.com/org/repo/pull/1",
              source: "manual" as const,
              linkedAt: preWatchIso,
              snapshot: null,
              stack: null,
              watch: {
                startedAt: preWatchIso,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: preWatchIso,
                remarkIds: [],
                conflicting: false,
                wakes: 0,
              },
            },
            {
              host: "github",
              repository: "org/repo",
              number: 2,
              url: "https://github.com/org/repo/pull/2",
              source: "manual" as const,
              linkedAt: postWatchIso,
              snapshot: null,
              stack: null,
              watch: {
                startedAt: postWatchIso,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: postWatchIso,
                remarkIds: [],
                conflicting: false,
                wakes: 0,
              },
            },
          ],
        };
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("evt:thread-watches"),
              type: "thread.watch-updated",
              threadId: watchChild,
              providerInstanceId: watchChildProj.thread.providerInstanceId,
              occurredAt: postWatchAt,
              payload: withWatches,
            },
            {
              id: EventId.make("evt:pr-watches"),
              type: "thread.pull-request-synced",
              threadId: watchChild,
              providerInstanceId: watchChildProj.thread.providerInstanceId,
              occurredAt: postWatchAt,
              payload: withWatches,
            },
          ],
        });

        yield* threads.stopDelegatedTasks({
          threadId: watchParent,
          commandId: stopWatchesCmd,
          settleOutbox: true,
        });
        const watchChildAfter = (yield* orchestrator.getThreadProjection(watchChild)).thread;
        assert.deepEqual(
          (watchChildAfter.threadWatches ?? []).map((watch) => watch.targetThreadId),
          [watchTargetPost],
        );
        const pr1 = (watchChildAfter.pullRequests ?? []).find((link) => link.number === 1);
        const pr2 = (watchChildAfter.pullRequests ?? []).find((link) => link.number === 2);
        assert.isUndefined(pr1?.watch);
        assert.isDefined(pr2?.watch);
      }).pipe(Effect.provide(layerLive));
    }).pipe(Effect.scoped),
);

it.effect(
  "abortUnstartedDelegatedWake settles the wake when an adapter returns silently on null resolveLatestMessageText",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-silent-abort");
      const driver = adapter.driver;
      const submittedPrompts: Array<{ readonly runId: RunId; readonly text: string }> = [];
      let pauseWakeRunId: RunId | null = null;
      const pauseInStartTurn = yield* Deferred.make<void>();
      const releaseStartTurn = yield* Deferred.make<void>();

      const liveAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  if (pauseWakeRunId === turn.runId) {
                    pauseWakeRunId = null;
                    yield* Deferred.succeed(pauseInStartTurn, undefined);
                    yield* Deferred.await(releaseStartTurn);
                    // Mirrors Codex/Claude/Cursor/Pi: returns without emitting a terminal event.
                    const latest =
                      turn.resolveLatestMessageText === undefined
                        ? turn.message.text
                        : yield* turn.resolveLatestMessageText();
                    if (latest === null) return;
                    submittedPrompts.push({ runId: turn.runId, text: latest });
                  } else {
                    submittedPrompts.push({ runId: turn.runId, text: turn.message.text });
                  }
                  const turnNow = yield* DateTime.now;
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong" as const,
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "completed" as const,
                      startedAt: turnNow,
                      completedAt: turnNow,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-silent-adapter-abort" },
              ProviderAdapterRegistry.layerFromAdapters([liveAdapter]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* ThreadManagementService.ThreadManagementService;

        const createThread = (threadId: ThreadId, title: string) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${threadId}`),
            threadId,
            projectId: ProjectId.make("project:thread-stop"),
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

        const gp = ThreadId.make("thread:silent-gp");
        yield* createThread(gp, "GP");
        yield* send(gp, "gp work", "start_immediately");
        const child = yield* delegate(gp, "silent child");
        const childRun = (yield* orchestrator.getThreadProjection(child)).runs[0]!;
        const older = yield* delegate(child, "silent older");
        yield* TestClock.adjust("1 second");
        const stopCmd = CommandId.make("stop:silent-gp");
        yield* orchestrator.dispatch({ type: "thread.stop", commandId: stopCmd, threadId: gp });
        const delayed = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET available_at = ${delayed}
          WHERE effect_type = 'thread.stop-delegated'
        `;
        yield* TestClock.adjust("1 second");
        const nowComplete = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`evt:complete:${childRun.id}`),
              type: "run.updated",
              threadId: child,
              runId: childRun.id,
              ...(childRun.rootNodeId === null ? {} : { nodeId: childRun.rootNodeId }),
              providerInstanceId: childRun.providerInstanceId,
              occurredAt: nowComplete,
              payload: { ...childRun, status: "completed", completedAt: nowComplete },
            },
          ],
        });
        const olderRun = (yield* orchestrator.getThreadProjection(older)).runs[0]!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`evt:msg:${older}`),
              type: "message.updated",
              threadId: older,
              runId: olderRun.id,
              providerInstanceId: olderRun.providerInstanceId,
              occurredAt: nowComplete,
              payload: {
                id: MessageId.make(`msg:reply:${older}`),
                threadId: older,
                runId: olderRun.id,
                nodeId: null,
                role: "assistant",
                text: "SILENT_DISPOSED_RESULT",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: nowComplete,
                updatedAt: nowComplete,
              },
            },
            {
              id: EventId.make(`evt:complete:${olderRun.id}`),
              type: "run.updated",
              threadId: older,
              runId: olderRun.id,
              ...(olderRun.rootNodeId === null ? {} : { nodeId: olderRun.rootNodeId }),
              providerInstanceId: olderRun.providerInstanceId,
              occurredAt: nowComplete,
              payload: { ...olderRun, status: "completed", completedAt: nowComplete },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const projBefore = yield* orchestrator.getThreadProjection(child);
        const delivery = projBefore.runs.find((run) => run.id === childRun.id)!.delegatedCompletion
          ?.delivery;
        assert.isNotNull(delivery);
        let wakeRun = projBefore.runs.find((run) => run.userMessageId === delivery!.messageId);
        if (wakeRun === undefined) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake:silent-window"),
            threadId: child,
            messageId: delivery!.messageId,
            text: "Delegated task silent older [completed]: SILENT_DISPOSED_RESULT",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: childRun.id,
              generation: delivery!.generation,
              taskIds: delivery!.taskIds,
            },
          });
          wakeRun = (yield* orchestrator.getThreadProjection(child)).runs.find(
            (run) => run.userMessageId === delivery!.messageId,
          );
        }
        assert.isDefined(wakeRun);

        pauseWakeRunId = wakeRun!.id;
        const startFiber = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(pauseInStartTurn);

        yield* threads.stopDelegatedTasks({
          threadId: gp,
          commandId: stopCmd,
          settleOutbox: true,
        });
        yield* Deferred.succeed(releaseStartTurn, undefined);
        yield* Fiber.join(startFiber);

        const wakeAfter = (yield* orchestrator.getThreadProjection(child)).runs.find(
          (run) => run.id === wakeRun!.id,
        )!;
        assert.equal(wakeAfter.status, "interrupted");
        assert.isFalse(submittedPrompts.some((entry) => entry.runId === wakeRun!.id));
      }).pipe(Effect.provide(layerLive));
    }).pipe(Effect.scoped),
);

it.effect(
  "delayed provider shutdown does not overwrite Stop cutoff or mode limit for remote follow-ups",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:stop-delayed-shutdown-parent");
      const remoteChild = {
        environmentId: EnvironmentId.make("environment:linked-peer"),
        label: "Linked peer",
        threadId: ThreadId.make("thread:linked-child"),
      };
      const ceiling = {
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
      };

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("stop-delayed:create"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:thread-stop"),
        title: "Delayed shutdown Stop parent",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(parentThreadId, "parent work", "start_immediately");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

      const initial = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("stop-delayed:remote-initial"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Initial remote task",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        completionWake: "always",
      });
      const initialTaskEvent = initial.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const initialTaskId =
        initialTaskEvent?.event.type === "subagent.updated"
          ? initialTaskEvent.event.payload.id
          : undefined;
      assert.isDefined(initialTaskId);
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("stop-delayed:remote-initial-complete"),
        parentThreadId,
        taskId: initialTaskId!,
        status: "completed",
        result: "Initial remote result",
        stoppedThere: "ran-out",
      });

      const preCutoffFollowUpStartedAt = yield* DateTime.now;
      yield* TestClock.adjust("5 seconds");
      const stopCommittedAt = yield* DateTime.now;

      yield* orchestrator
        .dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-delayed:parent-stop"),
          threadId: parentThreadId,
        })
        .pipe(Effect.provideService(DispatchModeLimit, ceiling));

      // Start a new parent run after Stop and initiate a post-cutoff follow-up on it.
      yield* TestClock.adjust("5 seconds");
      yield* send(parentThreadId, "post-stop parent work", "start_immediately");
      const postStopRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
      const postCutoffFollowUpStartedAt = yield* DateTime.now;

      // Delayed provider shutdown completes the stopped parent run after the post-cutoff follow-up started.
      yield* TestClock.adjust("5 seconds");
      const delayedShutdownAt = yield* DateTime.now;
      const stoppedRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRun.id,
      )!;
      assert.equal(stoppedRun.delegatedCompletion?.disposition, "stopped");
      assert.equal(
        stoppedRun.delegatedCompletion?.stopCommittedAt,
        DateTime.formatIso(stopCommittedAt),
      );
      assert.deepEqual(stoppedRun.delegatedCompletion?.stopModeLimit, ceiling);
      yield* projections.apply({
        id: EventId.make("event:stop-delayed:provider-shutdown"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: delayedShutdownAt,
        payload: { ...stoppedRun, status: "interrupted", completedAt: delayedShutdownAt },
      });

      // Post-cutoff follow-up must not be interrupted by the later completedAt.
      const postCutoff = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("stop-delayed:remote-post-cutoff"),
        parentThreadId,
        parentRunId: postStopRun.id,
        parentNodeId: postStopRun.rootNodeId!,
        task: "Post-cutoff remote follow-up",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        startedAt: postCutoffFollowUpStartedAt,
        completionWake: "always",
      });
      const postCutoffEvent = postCutoff.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const postCutoffTask =
        postCutoffEvent?.event.type === "subagent.updated"
          ? postCutoffEvent.event.payload
          : undefined;
      assert.isDefined(postCutoffTask);
      assert.equal(postCutoffTask!.status, "running");
      assert.isNull(postCutoffTask!.completedAt);
      assert.isUndefined(postCutoffTask!.remoteChild?.stopCommittedAt);
      assert.isUndefined(postCutoffTask!.remoteChild?.stopModeLimit);

      // Pre-cutoff follow-up arriving after delayed shutdown must retain the original Stop's cutoff and ceiling.
      const preCutoff = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("stop-delayed:remote-pre-cutoff"),
        parentThreadId,
        parentRunId: postStopRun.id,
        parentNodeId: postStopRun.rootNodeId!,
        task: "Pre-cutoff remote follow-up",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild,
        startedAt: preCutoffFollowUpStartedAt,
        completionWake: "always",
      });
      const preCutoffEvent = preCutoff.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const preCutoffTask =
        preCutoffEvent?.event.type === "subagent.updated"
          ? preCutoffEvent.event.payload
          : undefined;
      assert.isDefined(preCutoffTask);
      assert.equal(preCutoffTask!.status, "interrupted");
      assert.deepEqual(preCutoffTask!.remoteChild?.stopCommittedAt, stopCommittedAt);
      assert.deepEqual(preCutoffTask!.remoteChild?.stopModeLimit, ceiling);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "Send-now interrupting a delegated-completion wake does not set a thread-wide Stop cutoff",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:send-now-wake-no-cutoff");
      const remoteChildA = {
        environmentId: EnvironmentId.make("environment:linked-peer"),
        label: "Linked peer A",
        threadId: ThreadId.make("thread:linked-child-a"),
      };
      const remoteChildB = {
        environmentId: EnvironmentId.make("environment:linked-peer"),
        label: "Linked peer B",
        threadId: ThreadId.make("thread:linked-child-b"),
      };

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("send-now-wake:create"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:thread-stop"),
        title: "Send-now wake parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(parentThreadId, "parent work", "start_immediately");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

      // Spawn two remote delegated tasks in the same parent cohort.
      const taskAResult = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("send-now-wake:remote-a"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Remote task A",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild: remoteChildA,
        completionWake: "always",
      });
      const taskAEvent = taskAResult.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskAId =
        taskAEvent?.event.type === "subagent.updated" ? taskAEvent.event.payload.id : undefined;
      assert.isDefined(taskAId);

      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("send-now-wake:remote-b"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Remote task B",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild: remoteChildB,
        completionWake: "always",
      });

      // Settle parentRun so Task A's completion can wake the parent while Task B remains unsettled.
      const settledAt = yield* DateTime.now;
      const liveParentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:send-now-wake:parent-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: liveParentRun.id,
        occurredAt: settledAt,
        payload: { ...liveParentRun, status: "completed", completedAt: settledAt },
      });

      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("send-now-wake:remote-a-complete"),
        parentThreadId,
        taskId: taskAId!,
        status: "completed",
        result: "Task A result",
        stoppedThere: "ran-out",
      });
      const delivery = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRun.id,
      )?.delegatedCompletion?.delivery;
      assert.isNotNull(delivery);
      assert.isDefined(delivery);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send-now-wake:dispatch-wake"),
        threadId: parentThreadId,
        messageId: delivery!.messageId,
        text: "Delegated task A [completed]: Task A result",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: parentRun.id,
          generation: delivery!.generation,
          taskIds: delivery!.taskIds,
        },
      });

      // Sibling B initiates a follow-up BEFORE Send-now interrupts the wake.
      yield* TestClock.adjust("5 seconds");
      const followUpStartedAt = yield* DateTime.now;
      yield* TestClock.adjust("5 seconds");

      // Send-now invokes run.interrupt without holdQueue; the cohort stays open for sibling B.
      const wakeRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.userMessageId === delivery!.messageId,
      )!;
      assert.isDefined(wakeRun);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("send-now-wake:interrupt-wake"),
        threadId: parentThreadId,
        runId: wakeRun.id,
        reason: "Stopped to send a new message",
      });

      // Start the new run after the run-only interrupt.
      yield* send(parentThreadId, "user send-now message", "start_immediately");

      const afterSendNow = yield* orchestrator.getThreadProjection(parentThreadId);
      const originAfterSendNow = afterSendNow.runs.find((run) => run.id === parentRun.id)!;
      assert.equal(originAfterSendNow.delegatedCompletion?.disposition, "open");
      assert.isUndefined(originAfterSendNow.delegatedCompletion?.stopCommittedAt);
      const sendNowRun = afterSendNow.runs.at(-1)!;
      assert.equal(sendNowRun.status, "starting");

      // Sibling B's follow-up registers against the new run after Send-now; it must NOT be marked interrupted.
      const followUp = yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("send-now-wake:remote-b-followup"),
        parentThreadId,
        parentRunId: sendNowRun.id,
        parentNodeId: sendNowRun.rootNodeId!,
        task: "Sibling B follow-up",
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        remoteChild: remoteChildB,
        startedAt: followUpStartedAt,
        completionWake: "always",
      });
      const followUpEvent = followUp.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const followUpTask =
        followUpEvent?.event.type === "subagent.updated" ? followUpEvent.event.payload : undefined;
      assert.isDefined(followUpTask);
      assert.equal(followUpTask!.status, "running");
      assert.isNull(followUpTask!.completedAt);
      assert.isUndefined(followUpTask!.remoteChild?.stopCommittedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("later unrestricted Stop clears an earlier Stop's mode ceiling on an open cohort", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:later-unrestricted-stop-clears-ceiling");
    const remoteChild = {
      environmentId: EnvironmentId.make("environment:linked-peer"),
      label: "Linked peer",
      threadId: ThreadId.make("thread:linked-child-ceiling"),
    };
    const ceiling = {
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
    };

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("unrestricted-stop:create"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: "Unrestricted Stop ceiling parent",
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* send(parentThreadId, "parent work", "start_immediately");
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

    // Task 1 starts at t=0 and completes so parentRun has an open delegatedCompletion cohort.
    const task1Result = yield* orchestrator.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("unrestricted-stop:task-1"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Remote task 1",
      driver: ProviderDriverKind.make("remote"),
      modelSelection,
      remoteChild,
      completionWake: "always",
    });
    const task1Event = task1Result.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated",
    );
    const task1Id =
      task1Event?.event.type === "subagent.updated" ? task1Event.event.payload.id : undefined;
    assert.isDefined(task1Id);
    yield* orchestrator.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make("unrestricted-stop:task-1-complete"),
      parentThreadId,
      taskId: task1Id!,
      status: "completed",
      result: "Task 1 result",
      stoppedThere: "ran-out",
    });

    yield* TestClock.adjust("5 seconds");
    const stop1At = yield* DateTime.now;

    yield* TestClock.adjust("5 seconds");
    yield* orchestrator.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("unrestricted-stop:task-2"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Remote task 2",
      driver: ProviderDriverKind.make("remote"),
      modelSelection,
      remoteChild,
      completionWake: "always",
    });

    yield* TestClock.adjust("2 seconds");
    const preStop2FollowUpStartedAt = yield* DateTime.now;

    yield* TestClock.adjust("3 seconds");
    const stop2At = yield* DateTime.now;

    yield* TestClock.adjust("5 seconds");
    yield* orchestrator.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("unrestricted-stop:task-3"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Remote task 3 (post-stop2)",
      driver: ProviderDriverKind.make("remote"),
      modelSelection,
      remoteChild,
      completionWake: "always",
    });

    // Scoped Stop 1 (with mode ceiling) leaves the cohort open for task 2 and task 3.
    yield* orchestrator
      .dispatch({
        type: "thread.stop",
        commandId: CommandId.make("unrestricted-stop:stop-1"),
        threadId: parentThreadId,
      })
      .pipe(
        Effect.provideService(DelegatedStopScope, { stopCommittedAt: stop1At }),
        Effect.provideService(DispatchModeLimit, ceiling),
      );

    const afterStop1 = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (run) => run.id === parentRun.id,
    )!;
    assert.equal(afterStop1.delegatedCompletion?.disposition, "open");
    assert.equal(afterStop1.delegatedCompletion?.stopCommittedAt, DateTime.formatIso(stop1At));
    assert.deepEqual(afterStop1.delegatedCompletion?.stopModeLimit, ceiling);

    // Later scoped Stop 2 (unrestricted) leaves the cohort open for task 3 and must clear the old ceiling.
    yield* orchestrator
      .dispatch({
        type: "thread.stop",
        commandId: CommandId.make("unrestricted-stop:stop-2"),
        threadId: parentThreadId,
      })
      .pipe(Effect.provideService(DelegatedStopScope, { stopCommittedAt: stop2At }));

    const afterStop2 = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (run) => run.id === parentRun.id,
    )!;
    assert.equal(afterStop2.delegatedCompletion?.disposition, "open");
    assert.equal(afterStop2.delegatedCompletion?.stopCommittedAt, DateTime.formatIso(stop2At));
    assert.isUndefined(afterStop2.delegatedCompletion?.stopModeLimit);

    // Start a post-Stop-2 run, then register a delayed follow-up initiated between Stop 1 and Stop 2.
    // It must inherit Stop 2's unrestricted mode rather than Stop 1's stale ceiling.
    yield* TestClock.adjust("5 seconds");
    yield* send(parentThreadId, "post-stop2 parent work", "start_immediately");
    const postStop2Run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    const delayedFollowUp = yield* orchestrator.dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make("unrestricted-stop:delayed-followup"),
      parentThreadId,
      parentRunId: postStop2Run.id,
      parentNodeId: postStop2Run.rootNodeId!,
      task: "Delayed pre-stop2 follow-up",
      driver: ProviderDriverKind.make("remote"),
      modelSelection,
      remoteChild,
      startedAt: preStop2FollowUpStartedAt,
      completionWake: "always",
    });
    const delayedEvent = delayedFollowUp.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated",
    );
    const delayedTask =
      delayedEvent?.event.type === "subagent.updated" ? delayedEvent.event.payload : undefined;
    assert.isDefined(delayedTask);
    assert.equal(delayedTask!.status, "interrupted");
    assert.deepEqual(delayedTask!.remoteChild?.stopCommittedAt, stop2At);
    assert.isUndefined(delayedTask!.remoteChild?.stopModeLimit);
  }).pipe(Effect.provide(layerTest)),
);
