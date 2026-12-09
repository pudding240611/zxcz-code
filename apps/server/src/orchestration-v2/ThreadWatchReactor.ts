import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type RunId,
  type ThreadId,
  type ThreadWatchEntry,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MAX_EXCERPT_CHARS = 1_200;

const TERMINAL_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

const CONTINUATION_ELIGIBLE_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "interrupted",
  "failed",
  "cancelled",
]);

function notificationOutcomeForRun(
  status: OrchestrationV2Run["status"],
): "completed" | "failed" | "cancelled" | "updated" {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    default:
      return "updated";
  }
}

function truncateExcerpt(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_EXCERPT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_EXCERPT_CHARS - 1).trimEnd()}…`;
}

function runCompletionMillis(run: OrchestrationV2Run): number {
  return run.completedAt !== null
    ? DateTime.toEpochMillis(run.completedAt)
    : DateTime.toEpochMillis(run.requestedAt);
}

interface ContinuousWatchCriteria {
  readonly watchMs: number;
  readonly anchorRun: OrchestrationV2Run | undefined;
  readonly anchorTailRunId: RunId | undefined;
  readonly baselineMaxRunOrdinal: number | undefined;
  readonly baselineActiveRunIds: ReadonlySet<RunId>;
  readonly baselineRunRetryCounts: ReadonlyMap<string, number>;
  readonly lastNotifiedRun: OrchestrationV2Run | undefined;
  readonly lastNotifiedMs: number | undefined;
}

function makeContinuousWatchCriteria(
  watch: ThreadWatchEntry,
  allRuns: ReadonlyArray<OrchestrationV2Run>,
): ContinuousWatchCriteria {
  const lastNotifiedRun =
    watch.lastNotifiedRunId === undefined
      ? undefined
      : allRuns.find((candidate) => candidate.id === watch.lastNotifiedRunId);
  const anchorRun =
    watch.runId === undefined
      ? undefined
      : allRuns.find((candidate) => candidate.id === watch.runId);
  const anchorTailRunId =
    anchorRun === undefined ? undefined : resolveContinuationTail(allRuns, anchorRun).id;
  return {
    watchMs: DateTime.toEpochMillis(DateTime.makeUnsafe(watch.createdAt)),
    anchorRun,
    anchorTailRunId,
    baselineMaxRunOrdinal: watch.baselineMaxRunOrdinal,
    baselineActiveRunIds: new Set(watch.baselineActiveRunIds ?? []),
    baselineRunRetryCounts: new Map(Object.entries(watch.baselineRunRetryCounts ?? {})),
    lastNotifiedRun,
    lastNotifiedMs:
      lastNotifiedRun === undefined ? undefined : runCompletionMillis(lastNotifiedRun),
  };
}

function isContinuousRunWithinBaseline(
  criteria: ContinuousWatchCriteria,
  run: OrchestrationV2Run,
): boolean {
  if (
    criteria.anchorRun !== undefined &&
    (run.id === criteria.anchorRun.id || run.id === criteria.anchorTailRunId)
  ) {
    return true;
  }
  if (criteria.baselineMaxRunOrdinal !== undefined) {
    if (run.ordinal > criteria.baselineMaxRunOrdinal) return true;
    const runRetry = run.preparationRetryCount ?? 0;
    const baselineRetry = criteria.baselineRunRetryCounts.get(run.id) ?? 0;
    if (criteria.baselineActiveRunIds.has(run.id)) {
      return runRetry >= baselineRetry;
    }
    if (runRetry > baselineRetry) return true;
    // Legacy records without preparationRetryCount fall back to strict completion ordering.
    return run.preparationRetryCount === undefined && runCompletionMillis(run) > criteria.watchMs;
  }
  return runCompletionMillis(run) >= criteria.watchMs;
}

function wakeRunMessageId(
  watcherThreadId: ThreadId,
  targetThreadId: ThreadId,
  runId: RunId,
  watchCreatedAt: string,
): MessageId {
  return MessageId.make(
    `message:thread-watch-run:${watcherThreadId}:${targetThreadId}:${runId}:${watchCreatedAt}`,
  );
}

function resolveContinuationTail(
  runs: ReadonlyArray<OrchestrationV2Run>,
  startRun: OrchestrationV2Run,
): OrchestrationV2Run {
  let current = startRun;
  const seen = new Set<RunId>([current.id]);
  while (true) {
    const next = runs.find(
      (candidate) => candidate.restartContinuationOfRunId === current.id && !seen.has(candidate.id),
    );
    if (next === undefined) return current;
    seen.add(next.id);
    current = next;
  }
}

export class ThreadWatchReactor extends Context.Service<
  ThreadWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly reconcileAll: () => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadWatchReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  let reconcileSeq = 0;
  const reconciledWatches = new Map<
    string,
    {
      readonly signature: string;
      readonly cursor: string;
      readonly woken: boolean;
      readonly seq: number;
    }
  >();
  const watchMapKey = (watcherThreadId: ThreadId, targetThreadId: ThreadId) =>
    `${watcherThreadId}\0${targetThreadId}`;
  const watchSignature = (watch: ThreadWatchEntry) =>
    `${watch.createdAt}\0${watch.mode}\0${watch.runId ?? ""}`;
  const watchCursor = (watch: ThreadWatchEntry) =>
    `${watch.lastNotifiedRunId ?? ""}\0${watch.lastNotifiedRequestId ?? ""}`;
  const scheduleContinuationRef = yield* Ref.make<
    | ((
        watcherThreadId: ThreadId,
        watch: ThreadWatchEntry,
        run: OrchestrationV2Run,
      ) => Effect.Effect<void>)
    | null
  >(null);

  const readLatestAssistantExcerpt = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    runId: OrchestrationV2Run["id"],
  ) {
    const records = yield* projections
      .getThreadRecords(targetThreadId, ["messages", "turnItems"], {
        messageRoles: ["assistant"],
        messageRunIds: [runId],
        turnItemRunId: runId,
        turnItemTypes: ["error"],
        turnItemStatuses: ["failed"],
      })
      .pipe(Effect.option);
    if (records._tag === "None") return undefined;
    const assistantForRun = records.value.messages.findLast(
      (message) => message.role === "assistant" && message.runId === runId && message.text.trim(),
    );
    if (assistantForRun !== undefined) {
      return truncateExcerpt(assistantForRun.text);
    }
    const failureItem = records.value.turnItems.findLast(
      (item) => item.type === "error" && item.failure.message.trim().length > 0,
    );
    if (failureItem !== undefined && failureItem.type === "error") {
      return truncateExcerpt(failureItem.failure.message);
    }
    return undefined;
  });

  const wakeWatcherForRun = Effect.fnUntraced(function* (
    watcherThreadId: ThreadId,
    watch: ThreadWatchEntry,
    targetTitle: string,
    run: OrchestrationV2Run,
    preloaded?: {
      readonly allRuns: ReadonlyArray<OrchestrationV2Run>;
      readonly supersededRunIds: ReadonlySet<RunId>;
      readonly skipContinuousBaselineCheck?: boolean;
    },
  ) {
    if (watch.lastNotifiedRunId === run.id) return;
    const allRuns =
      preloaded?.allRuns ??
      (yield* projections.getThreadRecords(run.threadId, ["runs"]).pipe(
        Effect.option,
        Effect.map((records) => (records._tag === "Some" ? records.value.runs : [])),
      ));
    if (preloaded === undefined) {
      const currentRun = allRuns.find((candidate) => candidate.id === run.id);
      if (
        currentRun !== undefined &&
        (currentRun.preparationRetryCount ?? 0) > (run.preparationRetryCount ?? 0)
      ) {
        // Ignore a delayed terminal event superseded by a workspace-preparation retry.
        return;
      }
    }
    if (
      preloaded !== undefined
        ? preloaded.supersededRunIds.has(run.id)
        : allRuns.some((candidate) => candidate.restartContinuationOfRunId === run.id)
    ) {
      return;
    }
    if (watch.runId !== undefined && watch.mode === "once") {
      const watchedRun = allRuns.find((candidate) => candidate.id === watch.runId);
      if (watchedRun !== undefined) {
        const tail = resolveContinuationTail(allRuns, watchedRun);
        if (tail.id !== run.id) return;
      }
    } else if (
      watch.mode === "continuous" &&
      preloaded?.skipContinuousBaselineCheck !== true &&
      !isContinuousRunWithinBaseline(makeContinuousWatchCriteria(watch, allRuns), run)
    ) {
      return;
    }
    const excerpt = yield* readLatestAssistantExcerpt(run.threadId, run.id);
    const label = targetTitle.trim() || watch.targetTitle || run.threadId;
    const outcome = notificationOutcomeForRun(run.status);
    const watchNote =
      watch.mode === "continuous"
        ? "This thread watch stays active (`continuous`). Call `t3_thread_unwatch` when you no longer need updates."
        : "This one-shot thread watch has ended automatically.";
    const lines = [
      `Watched thread "${label}" (${run.threadId}) reached status \`${run.status}\` on run \`${run.id}\`.`,
      ...(excerpt !== undefined ? ["", "Latest output:", excerpt] : []),
      "",
      `Call \`t3_thread_read\` with threadId \`${run.threadId}\` if you need full details. ${watchNote}`,
    ];
    const key = `${watcherThreadId}:${run.threadId}:${run.id}:${watch.createdAt}`;
    yield* engine
      .dispatch({
        type: "thread.watch.wake",
        commandId: CommandId.make(`server:thread-watch-run:${key}`),
        threadId: watcherThreadId,
        targetThreadId: run.threadId,
        expectedWatchCreatedAt: watch.createdAt,
        ...(watch.runId !== undefined ? { expectedRunId: watch.runId } : {}),
        terminalRunId: run.id,
        messageId: wakeRunMessageId(watcherThreadId, run.threadId, run.id, watch.createdAt),
        text: lines.join("\n"),
        notification: {
          source: { kind: "thread_watch", targetThreadId: run.threadId },
          outcome,
          summary: `Watched thread "${label}" ${run.status}`,
        },
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to wake thread watch on terminal run", {
            watcherThreadId,
            targetThreadId: run.threadId,
            runId: run.id,
            cause,
          }),
        ),
      );
  });

  const wakeWatcherForRequest = Effect.fnUntraced(function* (
    watcherThreadId: ThreadId,
    targetThreadId: ThreadId,
    watch: ThreadWatchEntry,
    targetTitle: string,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (watch.lastNotifiedRequestId === request.id) return;
    const label = targetTitle.trim() || watch.targetTitle || targetThreadId;
    const key = `${watcherThreadId}:${targetThreadId}:${request.id}:${watch.createdAt}`;
    const kindLabel = request.kind === "user_input" ? "a question" : "an approval request";
    yield* engine
      .dispatch({
        type: "thread.watch.wake",
        commandId: CommandId.make(`server:thread-watch-request:${key}`),
        threadId: watcherThreadId,
        targetThreadId,
        expectedWatchCreatedAt: watch.createdAt,
        ...(watch.runId !== undefined ? { expectedRunId: watch.runId } : {}),
        requestId: request.id,
        messageId: MessageId.make(`message:thread-watch-request:${key}`),
        text: `Watched thread "${label}" (${targetThreadId}) is waiting on ${kindLabel} (requestId: ${request.id}). Inspect it with \`t3_thread_read\` or inform the user so it can proceed. The thread watch remains active.`,
        notification: {
          source: { kind: "thread_watch", targetThreadId },
          outcome: "updated",
          summary: `Watched thread "${label}" is waiting on ${kindLabel}`,
        },
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to wake thread watch on pending request", {
            watcherThreadId,
            targetThreadId,
            requestId: request.id,
            cause,
          }),
        ),
      );
  });

  const clearWatchOnTargetClosed = Effect.fnUntraced(function* (
    watcherThreadId: ThreadId,
    watch: ThreadWatchEntry,
    reasonKey: string,
  ) {
    reconciledWatches.delete(watchMapKey(watcherThreadId, watch.targetThreadId));
    yield* engine
      .dispatch({
        type: "thread.watch",
        commandId: CommandId.make(
          `server:thread-watch-cleanup:${watcherThreadId}:${watch.targetThreadId}:${reasonKey}`,
        ),
        threadId: watcherThreadId,
        targetThreadId: watch.targetThreadId,
        expectedWatchCreatedAt: watch.createdAt,
        watching: false,
      })
      .pipe(Effect.ignore);
  });

  const scheduleContinuationRecheck = Effect.fnUntraced(function* (
    watcherThreadId: ThreadId,
    watch: ThreadWatchEntry,
    run: OrchestrationV2Run,
  ) {
    const scheduler = yield* Ref.get(scheduleContinuationRef);
    if (scheduler !== null) {
      yield* scheduler(watcherThreadId, watch, run);
    }
  });

  const reconcileWatch = Effect.fnUntraced(function* (
    watcherThreadId: ThreadId,
    watch: ThreadWatchEntry,
  ) {
    const targetOption = yield* projections.getThread(watch.targetThreadId).pipe(Effect.option);
    if (
      targetOption._tag === "None" ||
      targetOption.value.deletedAt !== null ||
      targetOption.value.archivedAt !== null
    ) {
      yield* clearWatchOnTargetClosed(watcherThreadId, watch, `reconcile:${watch.createdAt}`);
      return;
    }
    const targetTitle = targetOption.value.title;
    const recordsOption = yield* projections
      .getThreadRecords(watch.targetThreadId, ["runs", "runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
      })
      .pipe(Effect.option);
    if (recordsOption._tag === "None") return;
    // Mark this watch registration reconciled before dispatching wakes so `thread.watch-updated`
    // cursor advances emitted by our own wakes do not trigger O(k^2) nested reconciliations.
    // Preserve any newer cursor/woken state already recorded by a concurrent live wake.
    const mapKey = watchMapKey(watcherThreadId, watch.targetThreadId);
    const sig = watchSignature(watch);
    const cur = watchCursor(watch);
    const existing = reconciledWatches.get(mapKey);
    const seq = ++reconcileSeq;
    if (existing === undefined || existing.signature !== sig) {
      reconciledWatches.set(mapKey, { signature: sig, cursor: cur, woken: false, seq });
    } else {
      reconciledWatches.set(mapKey, { ...existing, seq });
    }

    for (const request of recordsOption.value.runtimeRequests) {
      if (request.status === "pending" && request.responseCapability.type === "live") {
        yield* wakeWatcherForRequest(
          watcherThreadId,
          watch.targetThreadId,
          watch,
          targetTitle,
          request,
        );
      }
    }

    const runs = [...recordsOption.value.runs].sort((a, b) => a.ordinal - b.ordinal);
    const supersededRunIds = new Set<RunId>(
      runs.flatMap((run) =>
        run.restartContinuationOfRunId === undefined ? [] : [run.restartContinuationOfRunId],
      ),
    );

    if (watch.mode === "once") {
      if (watch.runId === undefined) return;
      const watchedRun = runs.find((run) => run.id === watch.runId);
      if (watchedRun === undefined) return;
      let currentRuns = runs;
      let currentSupersededRunIds = supersededRunIds;
      let effectiveRun = resolveContinuationTail(currentRuns, watchedRun);
      if (!TERMINAL_STATUSES.has(effectiveRun.status)) return;
      while (true) {
        const restartPending = yield* engine
          .restartContinuationPending(effectiveRun)
          .pipe(Effect.orElseSucceed(() => false));
        if (restartPending) {
          yield* scheduleContinuationRecheck(watcherThreadId, watch, effectiveRun);
          return;
        }
        if (!CONTINUATION_ELIGIBLE_STATUSES.has(effectiveRun.status)) {
          break;
        }
        // Re-read runs after checking the outbox so a continuation created between the initial
        // read and the outbox check suppresses the superseded source run instead of consuming
        // the one-shot watch.
        const freshRunsOption = yield* projections
          .getThreadRecords(watch.targetThreadId, ["runs"])
          .pipe(Effect.option);
        if (freshRunsOption._tag === "None") return;
        currentRuns = [...freshRunsOption.value.runs].sort((a, b) => a.ordinal - b.ordinal);
        currentSupersededRunIds = new Set<RunId>(
          currentRuns.flatMap((run) =>
            run.restartContinuationOfRunId === undefined ? [] : [run.restartContinuationOfRunId],
          ),
        );
        const freshWatchedRun = currentRuns.find((run) => run.id === watch.runId);
        if (freshWatchedRun === undefined) return;
        const freshEffectiveRun = resolveContinuationTail(currentRuns, freshWatchedRun);
        if (!TERMINAL_STATUSES.has(freshEffectiveRun.status)) return;
        if (
          freshEffectiveRun.id !== effectiveRun.id ||
          (freshEffectiveRun.preparationRetryCount ?? 0) > (effectiveRun.preparationRetryCount ?? 0)
        ) {
          effectiveRun = freshEffectiveRun;
          continue;
        }
        effectiveRun = freshEffectiveRun;
        // Re-check the outbox after refreshing runs: a failed continuation's retry is enqueued
        // asynchronously after run.updated, so it can enter the outbox while the run ID is unchanged.
        const retryPendingAfterRefresh = yield* engine
          .restartContinuationPending(effectiveRun)
          .pipe(Effect.orElseSucceed(() => false));
        if (retryPendingAfterRefresh) {
          yield* scheduleContinuationRecheck(watcherThreadId, watch, effectiveRun);
          return;
        }
        break;
      }
      reconciledWatches.set(mapKey, { signature: sig, cursor: cur, woken: true, seq });
      yield* wakeWatcherForRun(watcherThreadId, watch, targetTitle, effectiveRun, {
        allRuns: currentRuns,
        supersededRunIds: currentSupersededRunIds,
      });
      return;
    }

    // Continuous watch: recover every unnotified terminal run within baseline in completion order.
    // Check watcher messages by deterministic wake messageId so out-of-order live wakes never
    // mask earlier offline completions and already-notified runs skip excerpt reads.
    const criteria = makeContinuousWatchCriteria(watch, runs);
    const candidateRuns = runs
      .filter((run) => {
        if (!TERMINAL_STATUSES.has(run.status)) return false;
        if (supersededRunIds.has(run.id)) return false;
        if (watch.lastNotifiedRunId === run.id) return false;
        return isContinuousRunWithinBaseline(criteria, run);
      })
      .toSorted((a, b) => runCompletionMillis(a) - runCompletionMillis(b) || a.ordinal - b.ordinal);

    const notifiedMessageIds =
      candidateRuns.length === 0
        ? new Set<MessageId>()
        : yield* projections
            .getThreadRecords(watcherThreadId, ["messages"], {
              messageIds: candidateRuns.map((run) =>
                wakeRunMessageId(watcherThreadId, run.threadId, run.id, watch.createdAt),
              ),
            })
            .pipe(
              Effect.option,
              Effect.map((records) =>
                records._tag === "Some"
                  ? new Set(records.value.messages.map((message) => message.id))
                  : new Set<MessageId>(),
              ),
            );
    const missedRuns = candidateRuns.filter(
      (run) =>
        !notifiedMessageIds.has(
          wakeRunMessageId(watcherThreadId, run.threadId, run.id, watch.createdAt),
        ),
    );
    const readyRuns: Array<OrchestrationV2Run> = [];
    let pendingRun: OrchestrationV2Run | undefined;
    for (const run of missedRuns) {
      const restartPending = yield* engine
        .restartContinuationPending(run)
        .pipe(Effect.orElseSucceed(() => false));
      if (restartPending) {
        pendingRun = run;
        break;
      }
      readyRuns.push(run);
    }

    let wakeRuns = runs;
    let wakeSupersededRunIds = supersededRunIds;
    let freshRunsById: ReadonlyMap<RunId, OrchestrationV2Run> | undefined;
    if (readyRuns.some((run) => CONTINUATION_ELIGIBLE_STATUSES.has(run.status))) {
      // Single post-outbox run-history read for the catch-up batch so missed failures stay O(1)
      // in run queries while still suppressing superseded or retried runs.
      const freshRunsOption = yield* projections
        .getThreadRecords(watch.targetThreadId, ["runs"])
        .pipe(Effect.option);
      if (freshRunsOption._tag === "None") return;
      wakeRuns = [...freshRunsOption.value.runs].sort((a, b) => a.ordinal - b.ordinal);
      wakeSupersededRunIds = new Set<RunId>(
        wakeRuns.flatMap((candidate) =>
          candidate.restartContinuationOfRunId === undefined
            ? []
            : [candidate.restartContinuationOfRunId],
        ),
      );
      freshRunsById = new Map(wakeRuns.map((candidate) => [candidate.id, candidate]));
    }

    let wakesDispatched = 0;
    for (const run of readyRuns) {
      let wakeRun = run;
      if (freshRunsById !== undefined && CONTINUATION_ELIGIBLE_STATUSES.has(run.status)) {
        if (wakeSupersededRunIds.has(run.id)) continue;
        const freshRun = freshRunsById.get(run.id);
        if (
          freshRun !== undefined &&
          (!TERMINAL_STATUSES.has(freshRun.status) ||
            (freshRun.preparationRetryCount ?? 0) > (run.preparationRetryCount ?? 0))
        ) {
          continue;
        }
        wakeRun = freshRun ?? run;
        if (wakesDispatched > 0) {
          // Re-check this single run via O(1) primary-key lookup after earlier wakes so a run
          // reopened during an earlier wake dispatch is never sent as a stale failure.
          const latestRunOption = yield* projections.getRun(watch.targetThreadId, wakeRun.id).pipe(
            Effect.option,
            Effect.catchDefect(() => Effect.succeedNone),
          );
          if (latestRunOption._tag === "Some") {
            const latestRun = latestRunOption.value;
            if (
              latestRun === undefined ||
              !TERMINAL_STATUSES.has(latestRun.status) ||
              (latestRun.preparationRetryCount ?? 0) > (run.preparationRetryCount ?? 0)
            ) {
              continue;
            }
            wakeRun = latestRun;
          }
        }
        if (wakeRun.status === "failed" && wakeRun.restartContinuationOfRunId !== undefined) {
          const retryPendingAfterRefresh = yield* engine
            .restartContinuationPending(wakeRun)
            .pipe(Effect.orElseSucceed(() => false));
          if (retryPendingAfterRefresh) {
            yield* scheduleContinuationRecheck(watcherThreadId, watch, wakeRun);
            return;
          }
        }
      }
      reconciledWatches.set(mapKey, { signature: sig, cursor: cur, woken: true, seq });
      yield* wakeWatcherForRun(watcherThreadId, watch, targetTitle, wakeRun, {
        allRuns: wakeRuns,
        supersededRunIds: wakeSupersededRunIds,
        skipContinuousBaselineCheck: true,
      });
      wakesDispatched += 1;
    }
    if (pendingRun !== undefined) {
      yield* scheduleContinuationRecheck(watcherThreadId, watch, pendingRun);
    }
  });

  const reconcileAll: ThreadWatchReactor["Service"]["reconcileAll"] = Effect.fn(
    "ThreadWatchReactor.reconcileAll",
  )(function* () {
    const passStartSeq = reconcileSeq;
    const watchers = yield* projections
      .getThreadsWithThreadWatches()
      .pipe(Effect.orElseSucceed(() => []));
    for (const watcher of watchers) {
      for (const watch of watcher.threadWatches) {
        const key = watchMapKey(watcher.id, watch.targetThreadId);
        const existing = reconciledWatches.get(key);
        if (
          existing !== undefined &&
          existing.signature === watchSignature(watch) &&
          existing.seq > passStartSeq
        ) {
          continue;
        }
        yield* reconcileWatch(watcher.id, watch).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread watch reconcile failed", {
              watcherThreadId: watcher.id,
              targetThreadId: watch.targetThreadId,
              cause,
            }),
          ),
        );
      }
    }
  });

  const handle: ThreadWatchReactor["Service"]["handle"] = Effect.fn("ThreadWatchReactor.handle")(
    function* (event) {
      if (event.type === "thread.watch-updated") {
        const watches = event.payload.threadWatches ?? [];
        const activeTargetKeys = new Set(
          watches.map((watch) => watchMapKey(event.threadId, watch.targetThreadId)),
        );
        const watcherPrefix = `${event.threadId}\0`;
        for (const key of reconciledWatches.keys()) {
          if (key.startsWith(watcherPrefix) && !activeTargetKeys.has(key)) {
            reconciledWatches.delete(key);
          }
        }
        // Apply cursor tracking per watch so an unrelated cursor advance on watch A
        // can never suppress reconciliation of a newly registered or updated watch B.
        for (const watch of watches) {
          const key = watchMapKey(event.threadId, watch.targetThreadId);
          const prev = reconciledWatches.get(key);
          const sig = watchSignature(watch);
          const cur = watchCursor(watch);
          if (prev !== undefined && prev.signature === sig) {
            if (prev.cursor !== cur) {
              reconciledWatches.set(key, {
                signature: sig,
                cursor: cur,
                woken: true,
                seq: prev.seq,
              });
              continue;
            }
            if (watch.mode === "continuous" || prev.woken) continue;
          }
          yield* reconcileWatch(event.threadId, watch);
        }
        return;
      }

      if (event.type === "run.updated") {
        if (!TERMINAL_STATUSES.has(event.payload.status)) {
          return;
        }
        const watchers = yield* projections
          .getThreadsWithThreadWatches(event.threadId)
          .pipe(Effect.orElseSucceed(() => []));
        if (watchers.length === 0) {
          return;
        }
        const scheduleAllWatchers = Effect.forEach(watchers, (watcher) => {
          const watch = watcher.threadWatches.find(
            (entry) => entry.targetThreadId === event.threadId,
          );
          return watch === undefined
            ? Effect.void
            : scheduleContinuationRecheck(watcher.id, watch, event.payload);
        });
        const restartPending = yield* engine
          .restartContinuationPending(event.payload)
          .pipe(Effect.orElseSucceed(() => false));
        if (restartPending) {
          yield* scheduleAllWatchers;
          return;
        }
        const target = yield* projections.getThread(event.threadId).pipe(Effect.option);
        const targetTitle = target._tag === "Some" ? target.value.title : "";
        const runsOption = yield* projections
          .getThreadRecords(event.threadId, ["runs"])
          .pipe(Effect.option);
        const allRuns =
          runsOption._tag === "Some"
            ? [...runsOption.value.runs].sort((a, b) => a.ordinal - b.ordinal)
            : [];
        const currentRun = allRuns.find((candidate) => candidate.id === event.payload.id);
        if (
          currentRun !== undefined &&
          (currentRun.preparationRetryCount ?? 0) > (event.payload.preparationRetryCount ?? 0)
        ) {
          return;
        }
        const supersededRunIds = new Set<RunId>(
          allRuns.flatMap((candidate) =>
            candidate.restartContinuationOfRunId === undefined
              ? []
              : [candidate.restartContinuationOfRunId],
          ),
        );
        if (supersededRunIds.has(event.payload.id)) {
          return;
        }
        if (CONTINUATION_ELIGIBLE_STATUSES.has(event.payload.status)) {
          // Re-check the outbox after reading runs so a failed continuation's retry enqueued
          // during the run refresh suppresses the stale failure wake on the live path too.
          const retryPendingAfterRefresh = yield* engine
            .restartContinuationPending(event.payload)
            .pipe(Effect.orElseSucceed(() => false));
          if (retryPendingAfterRefresh) {
            yield* scheduleAllWatchers;
            return;
          }
        }
        for (const watcher of watchers) {
          const watch = watcher.threadWatches.find(
            (entry) => entry.targetThreadId === event.threadId,
          );
          if (watch === undefined) continue;
          yield* wakeWatcherForRun(watcher.id, watch, targetTitle, event.payload, {
            allRuns,
            supersededRunIds,
          });
        }
        return;
      }

      if (event.type === "runtime-request.updated") {
        if (
          event.payload.status !== "pending" ||
          event.payload.responseCapability.type !== "live"
        ) {
          return;
        }
        const watchers = yield* projections
          .getThreadsWithThreadWatches(event.threadId)
          .pipe(Effect.orElseSucceed(() => []));
        if (watchers.length === 0) return;
        const target = yield* projections.getThread(event.threadId).pipe(Effect.option);
        const targetTitle = target._tag === "Some" ? target.value.title : "";
        for (const watcher of watchers) {
          const watch = watcher.threadWatches.find(
            (entry) => entry.targetThreadId === event.threadId,
          );
          if (watch === undefined) continue;
          yield* wakeWatcherForRequest(
            watcher.id,
            event.threadId,
            watch,
            targetTitle,
            event.payload,
          );
        }
        return;
      }

      if (event.type === "thread.archived" || event.type === "thread.deleted") {
        const targetOption = yield* projections.getThread(event.threadId).pipe(Effect.option);
        if (
          targetOption._tag === "Some" &&
          targetOption.value.deletedAt === null &&
          targetOption.value.archivedAt === null
        ) {
          return;
        }
        const watchers = yield* projections
          .getThreadsWithThreadWatches(event.threadId)
          .pipe(Effect.orElseSucceed(() => []));
        const eventMs = DateTime.toEpochMillis(event.occurredAt);
        for (const watcher of watchers) {
          const watch = watcher.threadWatches.find(
            (entry) => entry.targetThreadId === event.threadId,
          );
          if (watch === undefined) continue;
          if (DateTime.toEpochMillis(DateTime.makeUnsafe(watch.createdAt)) > eventMs) {
            continue;
          }
          yield* clearWatchOnTargetClosed(watcher.id, watch, event.id);
        }
      }
    },
  );

  const start: ThreadWatchReactor["Service"]["start"] = Effect.fn("ThreadWatchReactor.start")(
    function* () {
      const targetLocks = yield* KeyedLock.makeRunner<ThreadId>();
      const continuationWaiters = yield* FiberSet.make();
      yield* Ref.set(scheduleContinuationRef, (watcherThreadId, watch, run) =>
        FiberSet.run(
          continuationWaiters,
          engine.awaitRestartContinuation(run).pipe(
            Effect.andThen(
              targetLocks.run(watch.targetThreadId, reconcileWatch(watcherThreadId, watch)),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("thread watch continuation recheck failed", {
                watcherThreadId,
                targetThreadId: watch.targetThreadId,
                runId: run.id,
                cause,
              }),
            ),
          ),
        ).pipe(Effect.asVoid),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) => {
          if (
            event.type !== "thread.watch-updated" &&
            event.type !== "run.updated" &&
            event.type !== "runtime-request.updated" &&
            event.type !== "thread.archived" &&
            event.type !== "thread.deleted"
          ) {
            return Effect.void;
          }
          return targetLocks.run(event.threadId, handle(event)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("thread watch reaction failed", {
                threadId: event.threadId,
                eventType: event.type,
                cause,
              }),
            ),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread watch event stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        reconcileAll().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread watch startup reconcile failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle, reconcileAll } satisfies ThreadWatchReactor["Service"];
});

export const layer = Layer.effect(ThreadWatchReactor, make);
