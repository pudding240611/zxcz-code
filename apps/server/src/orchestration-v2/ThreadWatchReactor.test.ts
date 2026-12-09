import { it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type ThreadWatchEntry,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadWatchReactor from "./ThreadWatchReactor.ts";

const PROJECT_ID = ProjectId.make("project-1");
const WATCHER_THREAD_ID = ThreadId.make("thread-watcher");
const TARGET_THREAD_ID = ThreadId.make("thread-target");
const PROVIDER_ID = ProviderInstanceId.make("antigravity");
const NOW = DateTime.makeUnsafe("2026-12-05T06:00:00.000Z");

const makeRun = (
  id: string,
  status: OrchestrationV2Run["status"],
  ordinal = 1,
  restartContinuationOfRunId?: RunId,
): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId: TARGET_THREAD_ID,
  ordinal,
  providerInstanceId: PROVIDER_ID,
  modelSelection: { instanceId: PROVIDER_ID, model: "gemini-3.1-pro" },
  providerThreadId: null,
  rootNodeId: NodeId.make(`node:${id}`),
  userMessageId: MessageId.make(`msg:${id}`),
  checkpointId: null,
  contextHandoffId: null,
  ...(restartContinuationOfRunId === undefined ? {} : { restartContinuationOfRunId }),
  status,
  requestedAt: NOW,
  startedAt: NOW,
  completedAt: NOW,
  activeAttemptId: null,
});

describe("ThreadWatchReactor", () => {
  it.effect("wakes watchers on terminal runs with latest excerpt and guards archive cleanup", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
      const archivedRef = yield* Ref.make<DateTime.Utc | null>(null);
      const watches: ReadonlyArray<ThreadWatchEntry> = [
        {
          targetThreadId: TARGET_THREAD_ID,
          targetTitle: "Seattle Remote Build",
          mode: "once",
          runId: RunId.make("run-2"),
          createdAt: "2026-12-05T06:00:00.000Z",
        },
      ];

      const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
        Effect.provide(
          ThreadWatchReactor.layer.pipe(
            Layer.provide(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.empty,
                restartContinuationPending: () => Effect.succeed(false),
                awaitRestartContinuation: () => Effect.void,
                dispatch: (command) =>
                  Ref.update(dispatched, (items) => [...items, command]).pipe(
                    Effect.as({
                      sequence: 1,
                      events: [],
                    } as never),
                  ),
              }),
            ),
            Layer.provide(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadsWithThreadWatches: (targetThreadId) =>
                  Effect.succeed(
                    targetThreadId === undefined || targetThreadId === TARGET_THREAD_ID
                      ? [{ id: WATCHER_THREAD_ID, projectId: PROJECT_ID, threadWatches: watches }]
                      : [],
                  ),
                getThread: () =>
                  Ref.get(archivedRef).pipe(
                    Effect.map(
                      (archivedAt) =>
                        ({
                          id: TARGET_THREAD_ID,
                          title: "Seattle Remote Build",
                          archivedAt,
                          deletedAt: null,
                        }) as OrchestrationV2AppThread,
                    ),
                  ),
                getThreadRecords: (_threadId, fields) => {
                  const requested: ReadonlyArray<string> = fields;
                  if (requested.includes("runs")) {
                    return Effect.succeed({
                      runs: [makeRun("run-2", "queued", 2)],
                      runtimeRequests: [],
                    } as never);
                  }
                  return Effect.succeed({
                    messages: [
                      {
                        id: MessageId.make("msg-assistant-2"),
                        threadId: TARGET_THREAD_ID,
                        runId: RunId.make("run-2"),
                        role: "assistant",
                        text: "Phase 2 build and 22 Vitest tests passed.",
                        createdAt: NOW,
                        updatedAt: NOW,
                        attachments: [],
                      },
                    ],
                    turnItems: [],
                  } as never);
                },
              }),
            ),
          ),
        ),
      );

      // 1. Non-terminal run update is ignored.
      yield* reactor.handle({
        id: EventId.make("evt-1"),
        threadId: TARGET_THREAD_ID,
        occurredAt: NOW,
        type: "run.updated",
        payload: makeRun("run-2", "running", 2),
      } satisfies OrchestrationV2DomainEvent);
      expect(yield* Ref.get(dispatched)).toHaveLength(0);

      // 2. Earlier run finishing while watched run-2 is still queued does not wake prematurely.
      yield* reactor.handle({
        id: EventId.make("evt-1b"),
        threadId: TARGET_THREAD_ID,
        occurredAt: NOW,
        type: "run.updated",
        payload: makeRun("run-1", "completed", 1),
      } satisfies OrchestrationV2DomainEvent);
      expect(yield* Ref.get(dispatched)).toHaveLength(0);

      // 3. Terminal watched run dispatches thread.watch.wake with assistant excerpt and watch identity guards.
      yield* reactor.handle({
        id: EventId.make("evt-2"),
        threadId: TARGET_THREAD_ID,
        occurredAt: NOW,
        type: "run.updated",
        payload: makeRun("run-2", "completed", 2),
      } satisfies OrchestrationV2DomainEvent);
      const afterRun = yield* Ref.get(dispatched);
      expect(afterRun).toHaveLength(1);
      expect(afterRun[0]).toMatchObject({
        type: "thread.watch.wake",
        threadId: WATCHER_THREAD_ID,
        targetThreadId: TARGET_THREAD_ID,
        expectedWatchCreatedAt: "2026-12-05T06:00:00.000Z",
        expectedRunId: RunId.make("run-2"),
        terminalRunId: RunId.make("run-2"),
        notification: {
          source: { kind: "thread_watch", targetThreadId: TARGET_THREAD_ID },
          outcome: "completed",
        },
      });
      if (afterRun[0]?.type === "thread.watch.wake") {
        expect(afterRun[0].text).toContain("Phase 2 build and 22 Vitest tests passed.");
      }

      // 4. Pending live user_input runtime request wakes watcher without clearing watch.
      const pendingRequest = {
        id: RuntimeRequestId.make("req-1"),
        runId: RunId.make("run-2"),
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "live" },
      } as unknown as OrchestrationV2RuntimeRequest;
      yield* reactor.handle({
        id: EventId.make("evt-3"),
        threadId: TARGET_THREAD_ID,
        occurredAt: NOW,
        type: "runtime-request.updated",
        payload: pendingRequest,
      } satisfies OrchestrationV2DomainEvent);
      expect(yield* Ref.get(dispatched)).toHaveLength(2);

      // 5. Delayed archive event after target was already unarchived is ignored.
      yield* reactor.handle({
        id: EventId.make("evt-stale-archive"),
        threadId: TARGET_THREAD_ID,
        occurredAt: NOW,
        type: "thread.archived",
        payload: { id: TARGET_THREAD_ID } as OrchestrationV2AppThread,
      } satisfies OrchestrationV2DomainEvent);
      expect(yield* Ref.get(dispatched)).toHaveLength(2);

      // 6. Live archive clears watch with generation guard and event-scoped commandId.
      yield* Ref.set(archivedRef, NOW);
      yield* reactor.handle({
        id: EventId.make("evt-4"),
        threadId: TARGET_THREAD_ID,
        occurredAt: NOW,
        type: "thread.archived",
        payload: { id: TARGET_THREAD_ID } as OrchestrationV2AppThread,
      } satisfies OrchestrationV2DomainEvent);
      yield* reactor.handle({
        id: EventId.make("evt-5"),
        threadId: TARGET_THREAD_ID,
        occurredAt: NOW,
        type: "thread.archived",
        payload: { id: TARGET_THREAD_ID } as OrchestrationV2AppThread,
      } satisfies OrchestrationV2DomainEvent);
      const afterArchive = yield* Ref.get(dispatched);
      expect(afterArchive).toHaveLength(4);
      expect(afterArchive[2]).toMatchObject({
        type: "thread.watch",
        watching: false,
        expectedWatchCreatedAt: "2026-12-05T06:00:00.000Z",
      });
      expect(afterArchive[2]?.commandId).not.toBe(afterArchive[3]?.commandId);
    }),
  );

  it.effect(
    "follows restartContinuationOfRunId for one-shot watches and recovers all missed continuous runs",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const onceWatch: ThreadWatchEntry = {
          targetThreadId: TARGET_THREAD_ID,
          targetTitle: "Continuation Target",
          mode: "once",
          runId: RunId.make("run-1"),
          createdAt: "2026-12-05T06:00:01.000Z",
        };
        const continuousWatch: ThreadWatchEntry = {
          targetThreadId: TARGET_THREAD_ID,
          targetTitle: "Continuous Target",
          mode: "continuous",
          runId: RunId.make("run-1"),
          lastNotifiedRunId: RunId.make("run-1"),
          createdAt: "2026-12-05T06:00:01.000Z",
        };
        const runsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([
          makeRun("run-1", "interrupted", 1),
          makeRun("run-2", "running", 2, RunId.make("run-1")),
        ]);

        const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  streamDomainEvents: Stream.empty,
                  restartContinuationPending: () => Effect.succeed(false),
                  awaitRestartContinuation: () => Effect.void,
                  dispatch: (command) =>
                    Ref.update(dispatched, (items) => [...items, command]).pipe(
                      Effect.as({ sequence: 1, events: [] } as never),
                    ),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [continuousWatch],
                      },
                    ]),
                  getThread: () =>
                    Effect.succeed({
                      id: TARGET_THREAD_ID,
                      title: "Continuation Target",
                      archivedAt: null,
                      deletedAt: null,
                    } as OrchestrationV2AppThread),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.get(runsRef).pipe(
                        Effect.map((runs) => ({ runs, runtimeRequests: [] }) as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );

        // One-shot watch must NOT wake on interrupted run-1 while its continuation run-2 is still running.
        yield* reactor.handle({
          id: EventId.make("evt-watch-reg"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: NOW,
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [onceWatch],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(dispatched)).toHaveLength(0);

        // Once continuation run-2 finishes, reconcile wakes with run-2 (not run-1).
        yield* Ref.set(runsRef, [
          makeRun("run-1", "interrupted", 1),
          makeRun("run-2", "completed", 2, RunId.make("run-1")),
          {
            ...makeRun("run-3", "completed", 3),
            completedAt: DateTime.makeUnsafe("2026-12-05T06:00:02.000Z"),
          },
        ]);
        yield* reactor.handle({
          id: EventId.make("evt-watch-reg-2"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: NOW,
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [onceWatch],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        const afterOnce = yield* Ref.get(dispatched);
        expect(afterOnce).toHaveLength(1);
        expect(afterOnce[0]).toMatchObject({
          type: "thread.watch.wake",
          terminalRunId: RunId.make("run-2"),
        });

        // Continuous watch startup recovery recovers BOTH missed terminal runs (run-2 and run-3) in order.
        yield* reactor.reconcileAll();
        const afterContinuous = yield* Ref.get(dispatched);
        expect(afterContinuous).toHaveLength(3);
        expect(afterContinuous[1]).toMatchObject({ terminalRunId: RunId.make("run-2") });
        expect(afterContinuous[2]).toMatchObject({ terminalRunId: RunId.make("run-3") });
      }),
  );

  it.effect(
    "does not wake an implicit continuous watch on an already-completed run while keeping inclusive anchored wakes",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const completedAtNow = makeRun("run-1", "completed", 1);
        const completedLater: OrchestrationV2Run = {
          ...makeRun("run-2", "completed", 2),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:01.000Z"),
        };
        const runsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([completedAtNow]);
        const implicitWatch: ThreadWatchEntry = {
          targetThreadId: TARGET_THREAD_ID,
          targetTitle: "Idle Target",
          mode: "continuous",
          baselineMaxRunOrdinal: 1,
          baselineActiveRunIds: [],
          createdAt: "2026-12-05T06:00:00.000Z",
        };
        const anchoredWatch: ThreadWatchEntry = {
          targetThreadId: TARGET_THREAD_ID,
          targetTitle: "Idle Target",
          mode: "continuous",
          runId: RunId.make("run-1"),
          createdAt: "2026-12-05T06:00:00.000Z",
        };

        const reactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  streamDomainEvents: Stream.empty,
                  restartContinuationPending: () => Effect.succeed(false),
                  awaitRestartContinuation: () => Effect.void,
                  dispatch: (command) =>
                    Ref.update(dispatched, (items) => [...items, command]).pipe(
                      Effect.as({ sequence: 1, events: [] } as never),
                    ),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [implicitWatch],
                      },
                    ]),
                  getThread: () =>
                    Effect.succeed({
                      id: TARGET_THREAD_ID,
                      title: "Idle Target",
                      archivedAt: null,
                      deletedAt: null,
                    } as OrchestrationV2AppThread),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.get(runsRef).pipe(
                        Effect.map((runs) => ({ runs, runtimeRequests: [] }) as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );

        // Registering an implicit continuous watch at NOW must not wake on run-1 completed at NOW.
        yield* reactor.handle({
          id: EventId.make("evt-implicit-watch"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: NOW,
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [implicitWatch],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(dispatched)).toHaveLength(0);

        // A live run.updated event for run-1 completed at NOW must also be ignored by the implicit watch.
        yield* reactor.handle({
          id: EventId.make("evt-stale-live-run"),
          threadId: TARGET_THREAD_ID,
          occurredAt: NOW,
          type: "run.updated",
          payload: completedAtNow,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(dispatched)).toHaveLength(0);

        // A live run.updated event for run-2 completing after createdAt wakes the implicit watch.
        yield* Ref.set(runsRef, [completedAtNow, completedLater]);
        yield* reactor.handle({
          id: EventId.make("evt-later-live-run"),
          threadId: TARGET_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:01.000Z"),
          type: "run.updated",
          payload: completedLater,
        } satisfies OrchestrationV2DomainEvent);
        const afterLiveLater = yield* Ref.get(dispatched);
        expect(afterLiveLater).toHaveLength(1);
        expect(afterLiveLater[0]).toMatchObject({ terminalRunId: RunId.make("run-2") });

        // A run completing after createdAt is still recovered on reconcile.
        yield* Ref.set(dispatched, []);
        yield* reactor.reconcileAll();
        const afterLater = yield* Ref.get(dispatched);
        expect(afterLater).toHaveLength(1);
        expect(afterLater[0]).toMatchObject({ terminalRunId: RunId.make("run-2") });

        // An explicit/live anchor still wakes inclusively on the anchored run.
        yield* Ref.set(dispatched, []);
        yield* Ref.set(runsRef, [completedAtNow]);
        yield* reactor.handle({
          id: EventId.make("evt-anchored-watch"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: NOW,
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [anchoredWatch],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        const afterAnchored = yield* Ref.get(dispatched);
        expect(afterAnchored).toHaveLength(1);
        expect(afterAnchored[0]).toMatchObject({ terminalRunId: RunId.make("run-1") });

        // Out-of-order cancellation: canceling queued run-2 at t+1s must NOT suppress active run-1
        // completing later at t+2s, and a queued run-2 canceled BEFORE watch creation (t-1s) must
        // never wake on reconcile even after run-1 wakes at t+2s.
        const activeFinishedLate: OrchestrationV2Run = {
          ...makeRun("run-1", "completed", 1),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:02.000Z"),
        };
        const queuedCancelledAfterWatch: OrchestrationV2Run = {
          ...makeRun("run-2", "cancelled", 2),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:01.000Z"),
        };
        const watchAfterCancelledRun2: ThreadWatchEntry = {
          ...implicitWatch,
          lastNotifiedRunId: RunId.make("run-2"),
        };
        yield* Ref.set(dispatched, []);
        yield* Ref.set(runsRef, [activeFinishedLate, queuedCancelledAfterWatch]);
        yield* reactor.handle({
          id: EventId.make("evt-ooo-reconcile"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:02.000Z"),
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [watchAfterCancelledRun2],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        const afterOoo = yield* Ref.get(dispatched);
        expect(afterOoo).toHaveLength(1);
        expect(afterOoo[0]).toMatchObject({ terminalRunId: RunId.make("run-1") });

        const queuedCancelledBeforeWatch: OrchestrationV2Run = {
          ...makeRun("run-2", "cancelled", 2),
          completedAt: DateTime.makeUnsafe("2026-12-05T05:59:59.000Z"),
        };
        const watchAfterRun1: ThreadWatchEntry = {
          ...implicitWatch,
          lastNotifiedRunId: RunId.make("run-1"),
        };
        yield* Ref.set(dispatched, []);
        yield* Ref.set(runsRef, [activeFinishedLate, queuedCancelledBeforeWatch]);
        yield* reactor.handle({
          id: EventId.make("evt-prewatch-cancel-reconcile"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:03.000Z"),
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [watchAfterRun1],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(dispatched)).toHaveLength(0);

        // Blocker 2: Same-ms startup reconciliation must NOT miss active run-1 (ordinal 1)
        // when lastNotifiedRunId is queued cancelled run-2 (ordinal 2) at the exact same ms.
        const sameMsTime = DateTime.makeUnsafe("2026-12-05T06:00:05.000Z");
        const activeRunSameMs: OrchestrationV2Run = {
          ...makeRun("run-1", "completed", 1),
          completedAt: sameMsTime,
        };
        const cancelledRunSameMs: OrchestrationV2Run = {
          ...makeRun("run-2", "cancelled", 2),
          completedAt: sameMsTime,
        };
        const watchSameMs: ThreadWatchEntry = {
          ...implicitWatch,
          lastNotifiedRunId: RunId.make("run-2"),
        };
        const sameMsDispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const sameMsReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(sameMsDispatched, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      { id: WATCHER_THREAD_ID, threadWatches: [watchSameMs] } as never,
                    ]),
                  getThread: () =>
                    Effect.succeed({
                      id: TARGET_THREAD_ID,
                      title: "Target",
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Effect.succeed({
                        runs: [activeRunSameMs, cancelledRunSameMs],
                        runtimeRequests: [],
                      } as never);
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* sameMsReactor.reconcileAll();
        const sameMsWakes = yield* Ref.get(sameMsDispatched);
        expect(sameMsWakes).toHaveLength(1);
        expect(sameMsWakes[0]).toMatchObject({ terminalRunId: RunId.make("run-1") });

        // Blocker 3: Anchored continuous watch on active run-1 must NOT replay queued run-2
        // that was cancelled before watch.createdAt.
        const activeRun1: OrchestrationV2Run = makeRun("run-1", "running", 1);
        yield* Ref.set(dispatched, []);
        yield* Ref.set(runsRef, [activeRun1, queuedCancelledBeforeWatch]);
        yield* reactor.handle({
          id: EventId.make("evt-anchored-prewatch-cancel"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:06.000Z"),
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [
              {
                ...anchoredWatch,
                createdAt: "2026-12-05T06:00:00.000Z",
                runId: RunId.make("run-1"),
              },
            ],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(dispatched)).toHaveLength(0);

        // Reconciling 8 missed runs alongside a quiet sibling watch reads each target's history once
        // and scopes every excerpt query with `messageRunIds: [runId]`.
        const QUIET_TARGET_THREAD_ID = ThreadId.make("thread:quiet-target");
        const quietWatch: ThreadWatchEntry = {
          ...implicitWatch,
          targetThreadId: QUIET_TARGET_THREAD_ID,
          targetTitle: "Quiet",
        };
        const missedBatch = Array.from({ length: 8 }, (_, idx) => ({
          ...makeRun(`run-batch-${idx + 1}`, "completed", idx + 1),
          completedAt: DateTime.makeUnsafe(
            `2026-12-05T06:00:${String(10 + idx).padStart(2, "0")}.000Z`,
          ),
        }));
        let busyHistoryReads = 0;
        let quietHistoryReads = 0;
        let excerptReads = 0;
        const excerptRunFilters: Array<ReadonlyArray<RunId> | undefined> = [];
        const batchWakes = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        let batchReactorRef: ThreadWatchReactor.ThreadWatchReactor["Service"] | undefined;
        const batchReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Effect.gen(function* () {
                      yield* Ref.update(batchWakes, (list) => [...list, command]);
                      if (command.type === "thread.watch.wake" && batchReactorRef !== undefined) {
                        yield* batchReactorRef.handle({
                          id: EventId.make(`evt-wake-${command.terminalRunId ?? "req"}`),
                          threadId: WATCHER_THREAD_ID,
                          occurredAt: NOW,
                          type: "thread.watch-updated",
                          payload: {
                            id: WATCHER_THREAD_ID,
                            threadWatches: [
                              { ...implicitWatch, lastNotifiedRunId: command.terminalRunId },
                              quietWatch,
                            ],
                          } as unknown as OrchestrationV2AppThread,
                        } satisfies OrchestrationV2DomainEvent);
                      }
                      return {} as never;
                    }),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        threadWatches: [implicitWatch, quietWatch],
                      } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id === QUIET_TARGET_THREAD_ID ? "Quiet" : "Target",
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (threadId, fields, filter) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      if (threadId === QUIET_TARGET_THREAD_ID) {
                        quietHistoryReads += 1;
                        return Effect.succeed({ runs: [], runtimeRequests: [] } as never);
                      }
                      busyHistoryReads += 1;
                      return Effect.succeed({ runs: missedBatch, runtimeRequests: [] } as never);
                    }
                    if (threadId === TARGET_THREAD_ID) {
                      excerptReads += 1;
                      excerptRunFilters.push(filter?.messageRunIds);
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        batchReactorRef = batchReactor;
        yield* batchReactor.reconcileAll();
        expect(yield* Ref.get(batchWakes)).toHaveLength(8);
        expect(busyHistoryReads).toBe(1);
        expect(quietHistoryReads).toBe(1);
        expect(excerptReads).toBe(8);
        expect(excerptRunFilters.every((ids) => ids !== undefined && ids.length === 1)).toBe(true);

        // Anchored watch on running A wakes on queued B cancelled at the exact same ms as registration,
        // and recovers offline cancellation B even if later run A woke first via live stream.
        const queuedCancelledSameMs: OrchestrationV2Run = {
          ...makeRun("run-2", "cancelled", 2),
          completedAt: NOW,
        };
        const offlineB: OrchestrationV2Run = {
          ...makeRun("run-offline-b", "cancelled", 2),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:01.000Z"),
        };
        const liveA: OrchestrationV2Run = {
          ...makeRun("run-live-a", "completed", 1),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:05.000Z"),
        };
        const watchAfterLiveA: ThreadWatchEntry = {
          ...implicitWatch,
          lastNotifiedRunId: liveA.id,
        };
        const recoveryWakes = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const recoveryRunsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([
          activeRun1,
          queuedCancelledSameMs,
        ]);
        const recoveryReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(recoveryWakes, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      { id: WATCHER_THREAD_ID, threadWatches: [watchAfterLiveA] } as never,
                    ]),
                  getThread: () =>
                    Effect.succeed({
                      id: TARGET_THREAD_ID,
                      title: "Target",
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.get(recoveryRunsRef).pipe(
                        Effect.map((runs) => ({ runs, runtimeRequests: [] }) as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* recoveryReactor.handle({
          id: EventId.make("evt-anchored-same-ms"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: NOW,
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [anchoredWatch],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(recoveryWakes)).toMatchObject([
          { terminalRunId: RunId.make("run-2") },
        ]);

        yield* Ref.set(recoveryWakes, []);
        yield* Ref.set(recoveryRunsRef, [liveA, offlineB]);
        yield* recoveryReactor.reconcileAll();
        expect(yield* Ref.get(recoveryWakes)).toMatchObject([{ terminalRunId: offlineB.id }]);

        // Persisted baseline ordering separates same-millisecond pre-registration cancellations
        // from post-registration completions even when watch.createdAt === run.completedAt.
        const baselineSameMsWakes = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const baselineSameMsRunsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([
          activeRun1,
          queuedCancelledSameMs,
        ]);
        const baselineSameMsReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(baselineSameMsWakes, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        threadWatches: [
                          {
                            ...implicitWatch,
                            baselineMaxRunOrdinal: 1,
                            baselineActiveRunIds: [],
                          },
                        ],
                      } as never,
                    ]),
                  getThread: () =>
                    Effect.succeed({
                      id: TARGET_THREAD_ID,
                      title: "Target",
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.get(baselineSameMsRunsRef).pipe(
                        Effect.map((runs) => ({ runs, runtimeRequests: [] }) as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        // Anchored to running A (ordinal 1) after B (ordinal 2) was already cancelled in the same ms:
        // baselineMaxRunOrdinal=2, baselineActiveRunIds=[A] -> B must NOT wake.
        const anchoredAfterSameMsCancel: ThreadWatchEntry = {
          ...anchoredWatch,
          baselineMaxRunOrdinal: 2,
          baselineActiveRunIds: [activeRun1.id],
        };
        yield* baselineSameMsReactor.handle({
          id: EventId.make("evt-baseline-cancel"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: NOW,
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [anchoredAfterSameMsCancel],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(baselineSameMsWakes)).toEqual([]);

        // Idle watch with baselineMaxRunOrdinal=1 followed by run-2 completing in the exact same ms:
        // both live run.updated and reconciliation wake for run-2.
        const sameMsNewRun: OrchestrationV2Run = {
          ...makeRun("run-same-ms-new", "completed", 2),
          completedAt: NOW,
        };
        yield* Ref.set(baselineSameMsRunsRef, [makeRun("run-1", "completed", 1), sameMsNewRun]);
        yield* baselineSameMsReactor.handle({
          id: EventId.make("evt-same-ms-live"),
          threadId: TARGET_THREAD_ID,
          occurredAt: NOW,
          type: "run.updated",
          payload: sameMsNewRun,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(baselineSameMsWakes)).toMatchObject([
          { terminalRunId: sameMsNewRun.id },
        ]);

        yield* Ref.set(baselineSameMsWakes, []);
        yield* baselineSameMsReactor.reconcileAll();
        expect(yield* Ref.get(baselineSameMsWakes)).toMatchObject([
          { terminalRunId: sameMsNewRun.id },
        ]);

        // Idle continuous watch wakes when an older failed run (ordinal <= baselineMaxRunOrdinal)
        // is reopened by a workspace-preparation retry and later finishes after watch.createdAt.
        const retriedRun: OrchestrationV2Run = {
          ...makeRun("run-1", "completed", 1),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:05.000Z"),
        };
        yield* Ref.set(baselineSameMsRunsRef, [retriedRun]);
        yield* Ref.set(baselineSameMsWakes, []);
        yield* baselineSameMsReactor.handle({
          id: EventId.make("evt-retried-run-live"),
          threadId: TARGET_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:05.000Z"),
          type: "run.updated",
          payload: retriedRun,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(baselineSameMsWakes)).toMatchObject([
          { terminalRunId: retriedRun.id },
        ]);

        yield* Ref.set(baselineSameMsWakes, []);
        yield* baselineSameMsReactor.reconcileAll();
        expect(yield* Ref.get(baselineSameMsWakes)).toMatchObject([
          { terminalRunId: retriedRun.id },
        ]);

        // Persisted preparationRetryCount distinguishes a retry that finished BEFORE registration
        // from a subsequent retry even when prep, completion, and watch registration share a millisecond,
        // and blocks a delayed earlier failure when the watch registered during an active retry.
        const sameMsRetryDone: OrchestrationV2Run = {
          ...makeRun("run-prewatch-retry", "completed", 1),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:08.000Z"),
          preparationRetryCount: 1,
        };
        const sameMsWatchAfterRetry: ThreadWatchEntry = {
          targetThreadId: TARGET_THREAD_ID,
          mode: "continuous",
          createdAt: "2026-12-05T06:00:08.000Z",
          baselineMaxRunOrdinal: 1,
          baselineRunRetryCounts: { [sameMsRetryDone.id]: 1 },
        };
        const sameMsRetryWakes = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const sameMsRetryRunsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([
          sameMsRetryDone,
        ]);
        const sameMsRetryWatchRef = yield* Ref.make<ThreadWatchEntry>(sameMsWatchAfterRetry);
        const sameMsRetryReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(sameMsRetryWakes, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Ref.get(sameMsRetryWatchRef).pipe(
                      Effect.map((watch) => [
                        { id: WATCHER_THREAD_ID, threadWatches: [watch] } as never,
                      ]),
                    ),
                  getThread: () =>
                    Effect.succeed({
                      id: TARGET_THREAD_ID,
                      title: "Target",
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.get(sameMsRetryRunsRef).pipe(
                        Effect.map((runs) => ({ runs, runtimeRequests: [] }) as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        // Same-millisecond completion at retry=1 before watch registered at baseline retry=1 -> 0 wakes.
        yield* sameMsRetryReactor.handle({
          id: EventId.make("evt-same-ms-retry-done"),
          threadId: TARGET_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:08.000Z"),
          type: "run.updated",
          payload: sameMsRetryDone,
        } satisfies OrchestrationV2DomainEvent);
        yield* sameMsRetryReactor.handle({
          id: EventId.make("evt-same-ms-watch-after-retry"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:08.000Z"),
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [sameMsWatchAfterRetry],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(sameMsRetryWakes)).toEqual([]);

        // A later retry (preparationRetryCount=2) finishing in the same millisecond DOES wake.
        const secondRetryDone: OrchestrationV2Run = {
          ...sameMsRetryDone,
          preparationRetryCount: 2,
        };
        yield* Ref.set(sameMsRetryRunsRef, [secondRetryDone]);
        yield* sameMsRetryReactor.handle({
          id: EventId.make("evt-same-ms-retry-2-done"),
          threadId: TARGET_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:08.000Z"),
          type: "run.updated",
          payload: secondRetryDone,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(sameMsRetryWakes)).toMatchObject([
          { terminalRunId: sameMsRetryDone.id },
        ]);

        // Delayed earlier failure (06:00:08, retry=0) must NOT wake a watch registered at 06:00:10
        // while the run is actively retrying (status=preparing, retry=1).
        const staleFailure: OrchestrationV2Run = {
          ...makeRun("run-prewatch-retry", "failed", 1),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:08.000Z"),
          preparationRetryCount: 0,
        };
        const activeRetry: OrchestrationV2Run = {
          ...makeRun("run-prewatch-retry", "preparing", 1),
          completedAt: null,
          preparationRetryCount: 1,
        };
        const watchDuringRetry: ThreadWatchEntry = {
          targetThreadId: TARGET_THREAD_ID,
          mode: "continuous",
          createdAt: "2026-12-05T06:00:10.000Z",
          baselineMaxRunOrdinal: 1,
          baselineActiveRunIds: [activeRetry.id],
          baselineRunRetryCounts: { [activeRetry.id]: 1 },
        };
        yield* Ref.set(sameMsRetryWatchRef, watchDuringRetry);
        yield* Ref.set(sameMsRetryRunsRef, [activeRetry]);
        yield* Ref.set(sameMsRetryWakes, []);
        yield* sameMsRetryReactor.handle({
          id: EventId.make("evt-delayed-stale-failure"),
          threadId: TARGET_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:08.000Z"),
          type: "run.updated",
          payload: staleFailure,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(sameMsRetryWakes)).toEqual([]);

        // Replacing a continuous watch in the same ms bumps createdAt by +1ms; an active sibling
        // run in baselineActiveRunIds finishing at the original clock ms must still wake.
        const bumpedActiveRun: OrchestrationV2Run = {
          ...makeRun("run-active-bumped", "completed", 2),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:10.000Z"),
        };
        const bumpedWatch: ThreadWatchEntry = {
          targetThreadId: TARGET_THREAD_ID,
          mode: "continuous",
          runId: RunId.make("run-anchor-1"),
          createdAt: "2026-12-05T06:00:10.001Z",
          baselineMaxRunOrdinal: 2,
          baselineActiveRunIds: [RunId.make("run-anchor-1"), bumpedActiveRun.id],
        };
        yield* Ref.set(sameMsRetryWatchRef, bumpedWatch);
        yield* Ref.set(sameMsRetryRunsRef, [
          makeRun("run-anchor-1", "running", 1),
          bumpedActiveRun,
        ]);
        yield* Ref.set(sameMsRetryWakes, []);
        yield* sameMsRetryReactor.handle({
          id: EventId.make("evt-bumped-active-run-done"),
          threadId: TARGET_THREAD_ID,
          occurredAt: DateTime.makeUnsafe("2026-12-05T06:00:10.000Z"),
          type: "run.updated",
          payload: bumpedActiveRun,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(sameMsRetryWakes)).toMatchObject([
          { terminalRunId: bumpedActiveRun.id },
        ]);

        // Stale cursor advance on watch A must not suppress newly registered watch B.
        const targetA = ThreadId.make("thread-cursor-a");
        const targetB = ThreadId.make("thread-cursor-b");
        const runA = { ...makeRun("run-a", "completed", 1), threadId: targetA };
        const runB = { ...makeRun("run-b", "completed", 1), threadId: targetB };
        const watchAInitial: ThreadWatchEntry = {
          targetThreadId: targetA,
          mode: "continuous",
          runId: runA.id,
          createdAt: "2026-12-05T06:00:00.000Z",
        };
        const watchAAdvanced: ThreadWatchEntry = {
          ...watchAInitial,
          lastNotifiedRunId: runA.id,
        };
        const watchBNew: ThreadWatchEntry = {
          targetThreadId: targetB,
          mode: "once",
          runId: runB.id,
          createdAt: "2026-12-05T06:00:01.000Z",
        };
        const cursorWakes = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const cursorReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(cursorWakes, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      { id: WATCHER_THREAD_ID, threadWatches: [watchAInitial] } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id,
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      const runs =
                        threadId === targetA ? [runA] : threadId === targetB ? [runB] : [];
                      return Effect.succeed({ runs, runtimeRequests: [] } as never);
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        // Reconcile A with stale cursor, then register B alongside A's advanced cursor.
        yield* cursorReactor.reconcileAll();
        yield* Ref.set(cursorWakes, []);
        yield* cursorReactor.handle({
          id: EventId.make("evt-register-b-with-a-cursor"),
          threadId: WATCHER_THREAD_ID,
          occurredAt: NOW,
          type: "thread.watch-updated",
          payload: {
            id: WATCHER_THREAD_ID,
            threadWatches: [watchAAdvanced, watchBNew],
          } as unknown as OrchestrationV2AppThread,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(cursorWakes)).toMatchObject([
          { targetThreadId: targetB, terminalRunId: runB.id },
        ]);
      }),
  );

  it.effect(
    "preserves legacy continuous watch eligibility for earlier-ordinal and same-ms completions and suppresses stale one-shot wakes when a continuation lands before outbox check",
    () =>
      Effect.gen(function* () {
        // 1. Anchored legacy continuous watch (no baselineMaxRunOrdinal) anchored to queued run-2
        //    must still deliver run-1 completing after registration, and unanchored legacy watch
        //    must still deliver a same-ms completion.
        const legacyAnchoredWatch: ThreadWatchEntry = {
          targetThreadId: TARGET_THREAD_ID,
          targetTitle: "Legacy Target",
          mode: "continuous",
          runId: RunId.make("run-legacy-2"),
          createdAt: "2026-12-05T06:00:05.000Z",
        };
        const legacyUnanchoredWatch: ThreadWatchEntry = {
          targetThreadId: ThreadId.make("thread-target-legacy-unanchored"),
          targetTitle: "Legacy Unanchored",
          mode: "continuous",
          createdAt: "2026-12-05T06:00:05.000Z",
        };
        const legacyRun1: OrchestrationV2Run = {
          ...makeRun("run-legacy-1", "completed", 1),
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:06.000Z"),
        };
        const legacyRun2 = makeRun("run-legacy-2", "queued", 2);
        const sameMsRun: OrchestrationV2Run = {
          ...makeRun("run-same-ms", "completed", 1),
          threadId: legacyUnanchoredWatch.targetThreadId,
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:05.000Z"),
        };

        const legacyDispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const legacyReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(legacyDispatched, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [legacyAnchoredWatch, legacyUnanchoredWatch],
                      } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id,
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      const runs =
                        threadId === TARGET_THREAD_ID
                          ? [legacyRun1, legacyRun2]
                          : threadId === legacyUnanchoredWatch.targetThreadId
                            ? [sameMsRun]
                            : [];
                      return Effect.succeed({ runs, runtimeRequests: [] } as never);
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* legacyReactor.reconcileAll();
        expect(yield* Ref.get(legacyDispatched)).toMatchObject([
          { targetThreadId: TARGET_THREAD_ID, terminalRunId: legacyRun1.id },
          {
            targetThreadId: legacyUnanchoredWatch.targetThreadId,
            terminalRunId: sameMsRun.id,
          },
        ]);

        // 2. One-shot reconciliation: if continuation run-cont is created between the initial run
        //    list read and restartContinuationPending returning false, revalidation suppresses the
        //    stale wake on interrupted run-src instead of consuming the one-shot watch.
        const onceTarget = ThreadId.make("thread-once-cont-race");
        const runSrc = {
          ...makeRun("run-src", "interrupted", 1),
          threadId: onceTarget,
        };
        const runCont = {
          ...makeRun("run-cont", "running", 2, runSrc.id),
          threadId: onceTarget,
        };
        const onceRaceWatch: ThreadWatchEntry = {
          targetThreadId: onceTarget,
          targetTitle: "Once Cont Race",
          mode: "once",
          runId: runSrc.id,
          createdAt: "2026-12-05T06:00:01.000Z",
        };
        const raceRunsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([runSrc]);
        const raceDispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const raceReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(raceDispatched, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () =>
                    // Continuation lands right as outbox settles and returns false.
                    Ref.set(raceRunsRef, [runSrc, runCont]).pipe(Effect.as(false)),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [onceRaceWatch],
                      } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id,
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.get(raceRunsRef).pipe(
                        Effect.map((runs) => ({ runs, runtimeRequests: [] }) as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* raceReactor.reconcileAll();
        expect(yield* Ref.get(raceDispatched)).toHaveLength(0);
      }),
  );

  it.effect(
    "suppresses one-shot wakes for cancelled continuations and late-enqueued continuation retries, and bounds run queries on continuous failure catch-up",
    () =>
      Effect.gen(function* () {
        // 1. Cancelled source gaining a running continuation during outbox check must not wake.
        const cancelledTarget = ThreadId.make("thread-cancelled-cont-race");
        const cancelledSrc = {
          ...makeRun("run-cancelled-src", "cancelled", 1),
          threadId: cancelledTarget,
        };
        const cancelledCont = {
          ...makeRun("run-cancelled-cont", "running", 2, cancelledSrc.id),
          threadId: cancelledTarget,
        };
        const cancelledWatch: ThreadWatchEntry = {
          targetThreadId: cancelledTarget,
          targetTitle: "Cancelled Cont Race",
          mode: "once",
          runId: cancelledSrc.id,
          createdAt: "2026-12-05T06:00:01.000Z",
        };
        const cancelledRunsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([cancelledSrc]);
        const cancelledDispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const cancelledReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(cancelledDispatched, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () =>
                    Ref.set(cancelledRunsRef, [cancelledSrc, cancelledCont]).pipe(Effect.as(false)),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [cancelledWatch],
                      } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id,
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.get(cancelledRunsRef).pipe(
                        Effect.map((runs) => ({ runs, runtimeRequests: [] }) as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* cancelledReactor.reconcileAll();
        expect(yield* Ref.get(cancelledDispatched)).toHaveLength(0);

        // 2. Failed continuation whose retry enters the outbox after the first outbox check while
        //    the runs refresh still sees the same failed run ID must not consume the one-shot watch.
        const retryTarget = ThreadId.make("thread-failed-cont-retry-race");
        const retrySrc = {
          ...makeRun("run-retry-src", "interrupted", 1),
          threadId: retryTarget,
        };
        const failedCont = {
          ...makeRun("run-failed-cont", "failed", 2, retrySrc.id),
          threadId: retryTarget,
        };
        const retryWatch: ThreadWatchEntry = {
          targetThreadId: retryTarget,
          targetTitle: "Failed Cont Retry Race",
          mode: "once",
          runId: retrySrc.id,
          createdAt: "2026-12-05T06:00:01.000Z",
        };
        const outboxCalls = yield* Ref.make(0);
        const retryDispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const retryReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(retryDispatched, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () =>
                    Ref.updateAndGet(outboxCalls, (n) => n + 1).pipe(Effect.map((n) => n >= 2)),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [retryWatch],
                      } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id,
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Effect.succeed({
                        runs: [retrySrc, failedCont],
                        runtimeRequests: [],
                      } as never);
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* retryReactor.reconcileAll();
        expect(yield* Ref.get(outboxCalls)).toBe(2);
        expect(yield* Ref.get(retryDispatched)).toHaveLength(0);

        // 3. Continuous catch-up over 500 missed failed runs must issue O(1) run-history queries
        //    (initial read + single post-outbox revalidation), not N+1.
        const bulkTarget = ThreadId.make("thread-bulk-failed-catchup");
        const bulkRuns = Array.from({ length: 500 }, (_, index) => ({
          ...makeRun(`run-bulk-fail-${index + 1}`, "failed", index + 1),
          threadId: bulkTarget,
          completedAt: DateTime.add(DateTime.makeUnsafe("2026-12-05T06:00:05.000Z"), {
            seconds: index,
          }),
        }));
        const bulkWatch: ThreadWatchEntry = {
          targetThreadId: bulkTarget,
          targetTitle: "Bulk Failed Catch-up",
          mode: "continuous",
          createdAt: "2026-12-05T06:00:00.000Z",
          baselineMaxRunOrdinal: 0,
        };
        const runQueryCount = yield* Ref.make(0);
        const bulkDispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const bulkReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(bulkDispatched, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [bulkWatch],
                      } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id,
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.update(runQueryCount, (n) => n + 1).pipe(
                        Effect.as({ runs: bulkRuns, runtimeRequests: [] } as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* bulkReactor.reconcileAll();
        expect(yield* Ref.get(bulkDispatched)).toHaveLength(500);
        expect(yield* Ref.get(runQueryCount)).toBe(2);

        // 4. Live run.updated path: if a failed continuation's retry enters the outbox during the
        //    runs refresh, the live handler must suppress the failure wake and keep the one-shot watch.
        const liveTarget = ThreadId.make("thread-live-failed-cont-retry");
        const liveSrc = {
          ...makeRun("run-live-src", "interrupted", 1),
          threadId: liveTarget,
        };
        const liveFailedCont = {
          ...makeRun("run-live-failed-cont", "failed", 2, liveSrc.id),
          threadId: liveTarget,
        };
        const liveOnceWatch: ThreadWatchEntry = {
          targetThreadId: liveTarget,
          targetTitle: "Live Failed Cont Retry",
          mode: "once",
          runId: liveSrc.id,
          createdAt: "2026-12-05T06:00:01.000Z",
        };
        const liveOutboxCalls = yield* Ref.make(0);
        const liveDispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const liveReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(liveDispatched, (list) => [...list, command]).pipe(
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () =>
                    Ref.updateAndGet(liveOutboxCalls, (n) => n + 1).pipe(Effect.map((n) => n >= 2)),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [liveOnceWatch],
                      } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id,
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Effect.succeed({
                        runs: [liveSrc, liveFailedCont],
                        runtimeRequests: [],
                      } as never);
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* liveReactor.handle({
          id: EventId.make("evt-live-failed-cont"),
          threadId: liveTarget,
          occurredAt: NOW,
          type: "run.updated",
          payload: liveFailedCont,
        } satisfies OrchestrationV2DomainEvent);
        expect(yield* Ref.get(liveOutboxCalls)).toBe(2);
        expect(yield* Ref.get(liveDispatched)).toHaveLength(0);

        // 5. Continuous catch-up: if a second missed failure reopens while the first wake is being
        //    dispatched, the batch must skip the stale failure instead of waking on it.
        const reopenTarget = ThreadId.make("thread-reopen-during-catchup");
        const fail1 = {
          ...makeRun("run-reopen-1", "failed", 1),
          threadId: reopenTarget,
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:05.000Z"),
        };
        const fail2 = {
          ...makeRun("run-reopen-2", "failed", 2),
          threadId: reopenTarget,
          completedAt: DateTime.makeUnsafe("2026-12-05T06:00:06.000Z"),
        };
        const fail2Reopened: OrchestrationV2Run = {
          ...fail2,
          status: "preparing",
          completedAt: null,
          preparationRetryCount: 1,
        };
        const reopenWatch: ThreadWatchEntry = {
          targetThreadId: reopenTarget,
          targetTitle: "Reopen Catch-up",
          mode: "continuous",
          createdAt: "2026-12-05T06:00:00.000Z",
          baselineMaxRunOrdinal: 0,
        };
        const reopenRunsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([fail1, fail2]);
        const reopenDispatched = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const reopenReactor = yield* ThreadWatchReactor.ThreadWatchReactor.pipe(
          Effect.provide(
            ThreadWatchReactor.layer.pipe(
              Layer.provide(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  dispatch: (command) =>
                    Ref.update(reopenDispatched, (list) => [...list, command]).pipe(
                      Effect.andThen(
                        command.type === "thread.watch.wake" && command.terminalRunId === fail1.id
                          ? Ref.set(reopenRunsRef, [fail1, fail2Reopened])
                          : Effect.void,
                      ),
                      Effect.as({} as never),
                    ),
                  restartContinuationPending: () => Effect.succeed(false),
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadsWithThreadWatches: () =>
                    Effect.succeed([
                      {
                        id: WATCHER_THREAD_ID,
                        projectId: PROJECT_ID,
                        threadWatches: [reopenWatch],
                      } as never,
                    ]),
                  getThread: (id) =>
                    Effect.succeed({
                      id,
                      title: id,
                      deletedAt: null,
                      archivedAt: null,
                    } as never),
                  getRun: (_threadId, runId) =>
                    Ref.get(reopenRunsRef).pipe(
                      Effect.map((runs) => runs.find((candidate) => candidate.id === runId)),
                    ),
                  getThreadRecords: (_threadId, fields) => {
                    const requested: ReadonlyArray<string> = fields;
                    if (requested.includes("runs")) {
                      return Ref.get(reopenRunsRef).pipe(
                        Effect.map((runs) => ({ runs, runtimeRequests: [] }) as never),
                      );
                    }
                    return Effect.succeed({ messages: [], turnItems: [] } as never);
                  },
                }),
              ),
            ),
          ),
        );
        yield* reopenReactor.reconcileAll();
        expect(yield* Ref.get(reopenDispatched)).toMatchObject([{ terminalRunId: fail1.id }]);
      }),
  );
});
