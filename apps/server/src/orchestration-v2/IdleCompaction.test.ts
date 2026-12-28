import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

import {
  idleCompactionWindow,
  isPromptCacheWarm,
  isStaleReturnCompaction,
  type IdleCompactionRecords,
} from "./IdleCompaction.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

describe("idleCompactionWindow", () => {
  it("skips small contexts, unknown expiry, other providers, switched threads, compactions, and side chats", () => {
    const cache = { cacheExpiresInMs: 60 * MINUTE_MS };
    expect(idleCompactionWindow(records({ ...cache, usedTokens: 199_999 }), NOW_MS)).toBeNull();
    expect(idleCompactionWindow(records(), NOW_MS)).toBeNull();
    const codex = records(cache);
    codex.providerThreads = [
      { ...codex.providerThreads[0]!, driver: ProviderDriverKind.make("codex") },
    ];
    expect(idleCompactionWindow(codex, NOW_MS)).toBeNull();
    const switched = records(cache);
    switched.thread = { ...switched.thread, providerInstanceId: ProviderInstanceId.make("codex") };
    expect(idleCompactionWindow(switched, NOW_MS)).toBeNull();
    const compacted = records(cache);
    compacted.messages = [{ ...compacted.messages[0]!, text: "/compact" }];
    expect(idleCompactionWindow(compacted, NOW_MS)).toBeNull();
    const steered = records(cache);
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("run-2"),
        ordinal: 2,
        userMessageId: MessageId.make("message-2"),
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(idleCompactionWindow(steered, NOW_MS)?.runId).toBe(runId);
    // A turn Claude itself reported as cancelled did run, so it stays the latest.
    steered.runs = steered.runs.map((run) => ({ ...run, startedAt: at(-MINUTE_MS) }));
    expect(idleCompactionWindow(steered, NOW_MS)).toBeNull();
    const archived = records(cache);
    archived.thread = { ...archived.thread, archivedAt: at() };
    expect(idleCompactionWindow(archived, NOW_MS)).toBeNull();
    const sideChat = records(cache);
    expect(idleCompactionWindow(sideChat, NOW_MS)).not.toBeNull();
    sideChat.thread = {
      ...sideChat.thread,
      lineage: { ...sideChat.thread.lineage, relationshipToParent: "fork", sideChat: true },
    };
    expect(idleCompactionWindow(sideChat, NOW_MS)).toBeNull();
  });

  it("still compacts while a delegated child thread runs on its own", () => {
    const delegating = records({ cacheExpiresInMs: 60 * MINUTE_MS });
    delegating.turnItems = [
      {
        id: TurnItemId.make("delegate-item"),
        threadId,
        runId,
        nodeId: NodeId.make("delegate-node"),
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Implement the feature",
        startedAt: at(-MINUTE_MS),
        completedAt: null,
        updatedAt: at(-MINUTE_MS),
        type: "subagent",
        subagentId: NodeId.make("delegate-node"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: ThreadId.make("delegate-child"),
        prompt: "Implement the feature",
        result: null,
      },
    ];
    expect(idleCompactionWindow(delegating, NOW_MS)?.runId).toBe(runId);
  });
});

describe("IdleCompactionService", () => {
  it.effect.each([
    { mode: "onReturn", reads: 0 },
    { mode: "off", reads: 0 },
    { mode: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", override: "off", reads: 0 },
    { mode: "onReturn", override: "beforeCacheExpires", reads: 1 },
    { mode: "beforeCacheExpires", projectDisabled: true, reads: 0 },
    { mode: "beforeCacheExpires", enabled: false, reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "codex", instance: "custom-codex", reads: 0 },
    { mode: "beforeCacheExpires", driver: "claudeAgent", instance: "custom-claude", reads: 1 },
    { mode: "beforeCacheExpires", unconfigured: true, reads: 1 },
  ] as const)(
    "loads history only for eligible idle compaction: $mode/$override/$enabled/$projectDisabled/$instance/$unconfigured",
    (scenario) => {
      const test = {
        override: "default",
        enabled: true,
        projectDisabled: false,
        ...scenario,
      } as const;
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const selectedInstance = ProviderInstanceId.make(
          "instance" in test ? test.instance : "claudeAgent",
        );
        const driver = ProviderDriverKind.make("driver" in test ? test.driver : "claudeAgent");
        const base = records({ cacheExpiresInMs: 2 * MINUTE_MS });
        const data: OrchestrationV2ThreadProjection = {
          ...base,
          thread: {
            ...base.thread,
            providerInstanceId: selectedInstance,
            modelSelection: { ...base.thread.modelSelection, instanceId: selectedInstance },
          },
          runs: base.runs.map((run) => ({
            ...run,
            providerInstanceId: selectedInstance,
            modelSelection: { ...run.modelSelection, instanceId: selectedInstance },
          })),
          providerThreads: base.providerThreads.map((thread) => ({
            ...thread,
            driver,
            providerInstanceId: selectedInstance,
          })),
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };
        let historyReads = 0;
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue")
                Deferred.doneUnsafe(done, Effect.void);
            };
            return span;
          },
        });
        const dependencies = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("idle-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () =>
              Effect.sync(() => {
                historyReads++;
                return data;
              }),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              idleCompaction: test.mode,
              providerInstances:
                "unconfigured" in test
                  ? {}
                  : {
                      [selectedInstance]: {
                        driver,
                        enabled: test.enabled,
                        config: { idleCompaction: test.override },
                      },
                    },
              projectSettingsOverrides: test.projectDisabled
                ? {
                    [data.thread.projectId]: {
                      providerInstances: { [selectedInstance]: { enabled: false } },
                    },
                  }
                : {},
            }),
          }),
        );
        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
        expect(historyReads).toBe(test.reads);
        expect(dispatches).toBe(test.reads);
      });
    },
  );

  it.effect("keeps the latest run's compaction when an earlier run reports completed again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const base = records({ cacheExpiresInMs: 10 * MINUTE_MS });
      const laterRunId = RunId.make("run-2");
      const laterMessageId = MessageId.make("message-2");
      const earlierRun = base.runs[0]!;
      const laterRun = {
        ...earlierRun,
        id: laterRunId,
        ordinal: 2,
        userMessageId: laterMessageId,
      };
      const cancelledRun = {
        ...earlierRun,
        id: RunId.make("run-3"),
        ordinal: 3,
        userMessageId: MessageId.make("message-3"),
        status: "cancelled" as const,
        startedAt: null,
      };
      const data: OrchestrationV2ThreadProjection = {
        ...base,
        runs: [earlierRun, laterRun, cancelledRun],
        messages: [
          ...base.messages,
          { ...base.messages[0]!, id: laterMessageId, runId: laterRunId, text: "Keep going" },
        ],
        providerThreads: [{ ...base.providerThreads[0]!, lastRunOrdinal: 2 }],
        attempts: [],
        nodes: [],
        subagents: [],
        providerSessions: [],
        plans: [],
        checkpointScopes: [],
        checkpoints: [],
        contextHandoffs: [],
        visibleTurnItems: [],
        updatedAt: at(),
      };
      const completed = (run: typeof earlierRun) => ({
        id: EventId.make(`completed-${run.id}`),
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      });
      const dispatched: Array<string> = [];
      const streamDone = yield* Deferred.make<void>();
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          // A delegated completion on the earlier run lands after the later run completed.
          streamDomainEvents: Stream.make(completed(laterRun), completed(earlierRun)).pipe(
            Stream.ensuring(Deferred.succeed(streamDone, undefined)),
          ),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.commandId);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(data.thread),
          getThreadRecords: (_threadId, _keys, options) =>
            Effect.succeed({
              ...data,
              messages: data.messages.filter(
                (message) =>
                  options?.messageRunIds === undefined ||
                  (message.runId !== null && options.messageRunIds.includes(message.runId)),
              ),
            }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
          }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(streamDone);
        yield* TestClock.adjust(9 * MINUTE_MS);
      }).pipe(Effect.provide(dependencies));
      expect(dispatched).toEqual(["server:idle-compact:idle-thread:run-2"]);
    }),
  );

  it("reports whether the prompt cache is still warm", () => {
    const warm = records({ cacheExpiresInMs: 5 * MINUTE_MS });
    expect(isPromptCacheWarm(warm.providerTurns, providerThreadId, NOW_MS)).toBe(true);
    expect(isPromptCacheWarm(warm.providerTurns, providerThreadId, NOW_MS + 5 * MINUTE_MS)).toBe(
      false,
    );
    const unknown = records();
    const turnsWithoutExpiry = [
      {
        ...unknown.providerTurns[0]!,
        tokenUsage: { usedTokens: 250_000, updatedAt: DateTime.formatIso(at()) },
      },
    ];
    expect(isPromptCacheWarm(turnsWithoutExpiry, providerThreadId, NOW_MS)).toBe(false);
  });

  // The client offers this /compact from its own copy of the thread, which is behind while it
  // syncs. A /compact that failed reports no usage, so the conversation is still large and cold.
  it.effect.each([
    { label: "another device kept the cache warm", usage: {}, compacts: false },
    { label: "a run is under way", usage: { idleMs: 80 * MINUTE_MS }, busy: true, compacts: false },
    {
      label: "another device already compacted",
      usage: { idleMs: 80 * MINUTE_MS, usedTokens: 40_000 },
      text: "/compact",
      compacts: false,
    },
    {
      label: "the last /compact failed",
      usage: { idleMs: 80 * MINUTE_MS },
      text: "/compact",
      compacts: true,
    },
    { label: "the cache expired", usage: { idleMs: 80 * MINUTE_MS }, compacts: true },
    { label: "the last run reported no usage", usage: null, compacts: true },
  ] as const)("on return, when $label, compacting is $compacts", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const settings = { idleCompaction: "onReturn" } as const;
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("no provider session expected"),
      };
      const databaseLayer = SqlitePersistence.layerMemory;
      const runtimeLayer = Layer.mergeAll(
        databaseLayer,
        ProjectionStore.layer.pipe(Layer.provide(databaseLayer)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "return-compaction-stale" },
          ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
            typeof ProviderAdapterRegistry.layerFromAdapters
          >[0]),
          { databaseLayer, runEffectWorker: false },
        ),
        ServerSettings.layerTest(settings),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const data = records();
        const attemptId = RunAttemptId.make("attempt-1");
        const idleMs = test.usage?.idleMs ?? MINUTE_MS;
        const run = {
          ...data.runs[0]!,
          activeAttemptId: attemptId,
          completedAt: "busy" in test ? null : at(-idleMs),
          status: "busy" in test ? ("running" as const) : ("completed" as const),
        };
        const turn = { ...data.providerTurns[0]!, runAttemptId: attemptId };
        const message = {
          ...data.messages[0]!,
          text: "text" in test ? test.text : "Explain",
        };
        const providerTurn =
          test.usage === null
            ? { ...turn, tokenUsage: undefined }
            : {
                ...turn,
                tokenUsage: {
                  usedTokens: "usedTokens" in test.usage ? test.usage.usedTokens : 250_000,
                  updatedAt: DateTime.formatIso(at(-idleMs)),
                },
              };
        const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("return:thread"),
            type: "thread.created",
            threadId,
            occurredAt: at(-idleMs),
            payload: data.thread,
          },
          {
            id: EventId.make("return:provider-thread"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: at(-idleMs),
            payload: data.providerThreads[0]!,
          },
          {
            id: EventId.make("return:run"),
            type: "run.created",
            threadId,
            runId,
            occurredAt: at(-idleMs),
            payload: run,
          },
          {
            id: EventId.make("return:message"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: at(-idleMs),
            payload: message,
          },
          {
            id: EventId.make("return:attempt"),
            type: "run-attempt.created",
            threadId,
            runId,
            occurredAt: at(-idleMs),
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: turn.nodeId,
              providerInstanceId: instanceId,
              providerThreadId,
              providerTurnId: turn.id,
              reason: "initial",
              status: "busy" in test ? "running" : "completed",
              startedAt: at(-idleMs),
              completedAt: "busy" in test ? null : at(-idleMs),
            },
          },
          {
            id: EventId.make("return:turn"),
            type: "provider-turn.updated",
            threadId,
            runId,
            occurredAt: at(-idleMs),
            payload: providerTurn,
          },
        ];
        yield* sink.write({ events: seedEvents });
        const stored = yield* projections.getThreadProjection(threadId);
        expect(isStaleReturnCompaction(stored, NOW_MS)).toBe(!test.compacts);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("return-compact"),
          messageId: MessageId.make("return-compact"),
          threadId,
          text: "/compact",
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          idleCompaction: "onReturn",
          dispatchMode: { type: "queue_after_active" },
        });
        const after = yield* projections.getThreadProjection(threadId);
        expect(after.runs).toHaveLength(test.compacts ? 2 : 1);
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );

  it.effect("does not drop a restarted onReturn /compact when a queued run is waiting", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const settings = { idleCompaction: "onReturn" } as const;
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("no provider session expected"),
      };
      const databaseLayer = SqlitePersistence.layerMemory;
      const runtimeLayer = Layer.mergeAll(
        databaseLayer,
        ProjectionStore.layer.pipe(Layer.provide(databaseLayer)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "return-compaction-restart" },
          ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
            typeof ProviderAdapterRegistry.layerFromAdapters
          >[0]),
          { databaseLayer, runEffectWorker: false },
        ),
        ServerSettings.layerTest(settings),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const data = records();
        const attemptId = RunAttemptId.make("attempt-compact");
        const queuedRunId = RunId.make("run-queued");
        const cancelledCompactRun = {
          ...data.runs[0]!,
          activeAttemptId: attemptId,
          status: "cancelled" as const,
          completedAt: at(-MINUTE_MS),
        };
        const queuedRun = {
          ...data.runs[0]!,
          id: queuedRunId,
          ordinal: 2,
          userMessageId: MessageId.make("message-queued"),
          rootNodeId: NodeId.make("node-queued"),
          activeAttemptId: null,
          status: "queued" as const,
          queueHeld: true,
          startedAt: null,
          completedAt: null,
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make("restart-return:thread"),
              type: "thread.created",
              threadId,
              occurredAt: at(-MINUTE_MS),
              payload: data.thread,
            },
            {
              id: EventId.make("restart-return:provider-thread"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: at(-MINUTE_MS),
              payload: data.providerThreads[0]!,
            },
            {
              id: EventId.make("restart-return:run-compact"),
              type: "run.created",
              threadId,
              runId,
              occurredAt: at(-MINUTE_MS),
              payload: cancelledCompactRun,
            },
            {
              id: EventId.make("restart-return:run-queued"),
              type: "run.created",
              threadId,
              runId: queuedRunId,
              occurredAt: at(-MINUTE_MS),
              payload: queuedRun,
            },
            {
              id: EventId.make("restart-return:turn"),
              type: "provider-turn.updated",
              threadId,
              runId,
              occurredAt: at(-MINUTE_MS),
              payload: {
                ...data.providerTurns[0]!,
                runAttemptId: attemptId,
                status: "cancelled",
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("restart-return-compact"),
          messageId: MessageId.make("restart-return-compact"),
          threadId,
          text: "/compact",
          attachments: [],
          createdBy: "user",
          creationSource: "server",
          idleCompaction: "onReturn",
          restartContinuationOfRunId: runId,
          dispatchMode: { type: "start_immediately" },
        });
        const after = yield* projections.getThreadProjection(threadId);
        expect(after.runs).toHaveLength(3);
      }).pipe(Effect.provide(runtimeLayer));
    }),
  );

  it.effect(
    "releases restart-held queued runs on startup recovery if a retried /compact completed before a crash",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const adapter = {
          instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("no provider session expected"),
        };
        const databaseLayer = SqlitePersistence.layerMemory;
        const runtimeLayer = Layer.mergeAll(
          databaseLayer,
          ProjectionStore.layer.pipe(Layer.provide(databaseLayer)),
          EffectOutbox.layer.pipe(Layer.provide(databaseLayer)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "return-compaction-crash-recovery" },
            ProviderAdapterRegistry.layerFromAdapters([adapter] as unknown as Parameters<
              typeof ProviderAdapterRegistry.layerFromAdapters
            >[0]),
            { databaseLayer, runEffectWorker: false },
          ),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        );
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const data = records();
          const originalCompactRunId = RunId.make("run-compact-original");
          const retriedCompactRunId = RunId.make("run-compact-retried");
          const restartHeldRunId = RunId.make("run-queued-restart-held");
          const userPausedRunId = RunId.make("run-queued-user-paused");
          const retriedCompactMessageId = MessageId.make("msg-compact-retried");
          const restartHeldMessageId = MessageId.make("msg-queued-restart-held");
          const userPausedMessageId = MessageId.make("msg-queued-user-paused");

          // Seed persisted state as if the retried /compact committed `completed`, then the server
          // crashed before the async handleRunUpdate stream released `restartHeldRunId`.
          yield* outbox.enqueue([
            {
              id: `effect:restart-continuation:${originalCompactRunId}`,
              commandId: CommandId.make(`command:restart-prepare:${originalCompactRunId}`),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: originalCompactRunId,
                unheldQueuedRunIds: [restartHeldRunId],
              },
            },
          ]);
          yield* sink.write({
            events: [
              {
                id: EventId.make("crash-rec:thread"),
                type: "thread.created",
                threadId,
                occurredAt: at(-2 * MINUTE_MS),
                payload: data.thread,
              },
              {
                id: EventId.make("crash-rec:provider-thread"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: at(-2 * MINUTE_MS),
                payload: data.providerThreads[0]!,
              },
              {
                id: EventId.make("crash-rec:run-original"),
                type: "run.created",
                threadId,
                runId: originalCompactRunId,
                occurredAt: at(-2 * MINUTE_MS),
                payload: {
                  ...data.runs[0]!,
                  id: originalCompactRunId,
                  ordinal: 1,
                  status: "cancelled",
                  completedAt: at(-2 * MINUTE_MS),
                },
              },
              {
                id: EventId.make("crash-rec:run-retried"),
                type: "run.created",
                threadId,
                runId: retriedCompactRunId,
                occurredAt: at(-MINUTE_MS),
                payload: {
                  ...data.runs[0]!,
                  id: retriedCompactRunId,
                  ordinal: 2,
                  userMessageId: retriedCompactMessageId,
                  restartContinuationOfRunId: originalCompactRunId,
                  status: "completed",
                  completedAt: at(-MINUTE_MS),
                },
              },
              {
                id: EventId.make("crash-rec:msg-retried"),
                type: "message.updated",
                threadId,
                runId: retriedCompactRunId,
                occurredAt: at(-MINUTE_MS),
                payload: {
                  ...data.messages[0]!,
                  id: retriedCompactMessageId,
                  runId: retriedCompactRunId,
                  text: "/compact",
                },
              },
              {
                id: EventId.make("crash-rec:run-restart-held"),
                type: "run.created",
                threadId,
                runId: restartHeldRunId,
                occurredAt: at(-2 * MINUTE_MS),
                payload: {
                  ...data.runs[0]!,
                  id: restartHeldRunId,
                  ordinal: 3,
                  userMessageId: restartHeldMessageId,
                  rootNodeId: NodeId.make("node-restart-held"),
                  activeAttemptId: RunAttemptId.make("attempt-restart-held"),
                  status: "queued",
                  queueHeld: true,
                  startedAt: null,
                  completedAt: null,
                },
              },
              {
                id: EventId.make("crash-rec:node-restart-held"),
                type: "node.updated",
                threadId,
                runId: restartHeldRunId,
                nodeId: NodeId.make("node-restart-held"),
                occurredAt: at(-2 * MINUTE_MS),
                payload: {
                  id: NodeId.make("node-restart-held"),
                  threadId,
                  runId: restartHeldRunId,
                  parentNodeId: null,
                  rootNodeId: NodeId.make("node-restart-held"),
                  kind: "root_turn",
                  status: "pending",
                  countsForRun: true,
                  providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: null,
                  completedAt: null,
                },
              },
              {
                id: EventId.make("crash-rec:attempt-restart-held"),
                type: "run-attempt.created",
                threadId,
                runId: restartHeldRunId,
                occurredAt: at(-2 * MINUTE_MS),
                payload: {
                  id: RunAttemptId.make("attempt-restart-held"),
                  runId: restartHeldRunId,
                  attemptOrdinal: 1,
                  rootNodeId: NodeId.make("node-restart-held"),
                  providerInstanceId: instanceId,
                  providerThreadId,
                  providerTurnId: null,
                  reason: "initial",
                  status: "pending",
                  startedAt: null,
                  completedAt: null,
                },
              },
              {
                id: EventId.make("crash-rec:msg-restart-held"),
                type: "message.updated",
                threadId,
                runId: restartHeldRunId,
                occurredAt: at(-2 * MINUTE_MS),
                payload: {
                  ...data.messages[0]!,
                  id: restartHeldMessageId,
                  runId: restartHeldRunId,
                  text: "Continue after compact",
                },
              },
              {
                id: EventId.make("crash-rec:run-user-paused"),
                type: "run.created",
                threadId,
                runId: userPausedRunId,
                occurredAt: at(-2 * MINUTE_MS),
                payload: {
                  ...data.runs[0]!,
                  id: userPausedRunId,
                  ordinal: 4,
                  userMessageId: userPausedMessageId,
                  rootNodeId: NodeId.make("node-user-paused"),
                  activeAttemptId: null,
                  status: "queued",
                  queueHeld: true,
                  startedAt: null,
                  completedAt: null,
                },
              },
              {
                id: EventId.make("crash-rec:msg-user-paused"),
                type: "message.updated",
                threadId,
                runId: userPausedRunId,
                occurredAt: at(-2 * MINUTE_MS),
                payload: {
                  ...data.messages[0]!,
                  id: userPausedMessageId,
                  runId: userPausedRunId,
                  text: "Keep me paused",
                },
              },
            ],
          });

          // Simulate next server startup running recovery after historical terminal events were skipped.
          yield* orchestrator.recoverDelegatedTasks;

          const after = yield* projections.getThreadProjection(threadId);
          const restartHeld = after.runs.find((run) => run.id === restartHeldRunId);
          const userPaused = after.runs.find((run) => run.id === userPausedRunId);
          expect(restartHeld?.queueHeld).toBe(false);
          expect(restartHeld?.status).toBe("starting");
          expect(userPaused?.queueHeld).toBe(true);
          expect(userPaused?.status).toBe("queued");
        }).pipe(Effect.provide(runtimeLayer));
      }),
  );
});
