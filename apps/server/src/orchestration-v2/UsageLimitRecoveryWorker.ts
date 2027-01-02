import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type ServerSettings as ServerSettingsContract,
} from "@t3tools/contracts";
import { buildQuotaContinuationPrompt } from "@t3tools/provider-core/server/handoffBudget";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as QuotaRoutingService from "../usage/QuotaRoutingService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import { resolveProjectAutoResumeLimitedThreads } from "@t3tools/shared/projectSettings";
import {
  quotaWakeMs,
  quotaWakeWithinHorizon,
  quotaScheduleDue,
  QUOTA_MAX_HORIZON_MS,
  QUOTA_OFFLINE_GRACE_MS,
  QUOTA_MAX_ATTEMPTS,
} from "./usageLimitRecovery.ts";
import { makeWorkspaceRoutingContext } from "./workspaceRoutingContext.ts";
import { routineSpan } from "@t3tools/shared/observability";

/** Failover switches at once when it can. Wait for it before treating a free route as missed. */
const HOT_FAILOVER_GRACE_MS = 30_000;
/** How often to look for quota that returned before a schedule expected it. */
const SCHEDULED_RECHECK_MS = 5 * 60_000;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  continuationText?: string,
  /** When another route has quota: null for never, undefined when nothing looked. */
  alternativeAtMs?: number | null,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    thread.workflowOwned === true
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  // The same schedule can come back after another route opened and closed, so ids name the one they
  // replace. Hashed, because that id would otherwise contain every id before it.
  const replaces = Hash.string(recovery?.requestId ?? "none") >>> 0;
  const failedAt = DateTime.formatIso(thread.latestRunCompletedAt ?? thread.updatedAt);
  const lineage = thread.quotaContinuation ?? {
    rootRunId: thread.latestRunId,
    firstFailedAt: failedAt,
    attemptCount: 0,
  };
  if (recovery?.runId === thread.latestRunId && recovery.cancelled) return null;
  const matches =
    recovery?.runId === thread.latestRunId && recovery.resetAt === thread.usageLimitResetAt;
  const alternativeWakeMs = quotaWakeMs(
    thread.id,
    thread.latestRunId,
    Math.min(
      resetMs,
      alternativeAtMs == null ? resetMs : Math.max(alternativeAtMs, nowMs + HOT_FAILOVER_GRACE_MS),
    ),
    lineage.attemptCount + 1,
  );
  if (!matches || (recovery.source === "inherited" && !recovery.autoResume && autoResume)) {
    const wakeMs = alternativeWakeMs;
    const automatic =
      autoResume &&
      lineage.attemptCount < QUOTA_MAX_ATTEMPTS &&
      quotaWakeWithinHorizon(wakeMs, lineage) &&
      nowMs <= Date.parse(lineage.firstFailedAt) + QUOTA_MAX_HORIZON_MS &&
      nowMs - wakeMs <= QUOTA_OFFLINE_GRACE_MS;
    // A snooze lasts until the thread's own reset and would hold back an earlier wake.
    const shouldSnooze = snooze && resetMs > nowMs && !(automatic && wakeMs < resetMs);
    if (!automatic && (!shouldSnooze || matches)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}:${automatic}:${replaces}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        ...(automatic ? { wakeAt: DateTime.formatIso(DateTime.makeUnsafe(wakeMs)) } : {}),
        source: "inherited",
        autoResume: automatic,
        snooze: shouldSnooze,
      },
    };
  }
  const due = quotaScheduleDue(recovery, autoResume, lineage, nowMs);
  const scheduledMs = Date.parse(recovery.wakeAt ?? recovery.resetAt);
  const ownWakeMs = quotaWakeMs(thread.id, thread.latestRunId, resetMs, lineage.attemptCount + 1);
  // A snooze can outlast an early wake; the thread's own reset still counts then.
  const missedEarlyWake =
    autoResume &&
    scheduledMs < ownWakeMs &&
    nowMs - scheduledMs > QUOTA_OFFLINE_GRACE_MS &&
    nowMs - ownWakeMs <= QUOTA_OFFLINE_GRACE_MS;
  // Before the thread's own reset, a wake is only as good as the route it was armed for.
  if (
    recovery.source === "inherited" &&
    recovery.autoResume &&
    (missedEarlyWake ||
      (alternativeAtMs !== undefined &&
        nowMs < resetMs &&
        (due
          ? alternativeAtMs === null || alternativeAtMs > nowMs
          : alternativeWakeMs < scheduledMs)))
  ) {
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-rearm:${identity}:${alternativeWakeMs}:${replaces}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        wakeAt: DateTime.formatIso(DateTime.makeUnsafe(alternativeWakeMs)),
        source: "inherited",
        // When off, the next route that opens arms it again.
        autoResume: quotaWakeWithinHorizon(alternativeWakeMs, lineage),
        snooze: false,
      },
    };
  }
  if (!due || (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs))
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: continuationText ?? "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "message.updated" ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const quotaRoutingOption = yield* Effect.serviceOption(QuotaRoutingService.QuotaRoutingService);
  const resolveWorkspaceRoutingContext = yield* makeWorkspaceRoutingContext;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  const alternativeRouteAtMs = Effect.fn("UsageLimitRecoveryWorker.alternativeRouteAtMs")(
    function* (
      candidate: ProjectionStore.ProjectionLimitRecoveryCandidate,
      modelOrchestration: ServerSettingsContract["modelOrchestration"],
    ) {
      if (Option.isNone(quotaRoutingOption)) return undefined;
      const { thread, runs } = yield* projections.getThreadRecords(candidate.id, ["runs"]);
      const { model, instanceId } = thread.modelSelection;
      const role = runs.find((run) => run.id === candidate.latestRunId)?.taskRole ?? "primary";
      const atMs = yield* quotaRoutingOption.value.nextRouteAtMs({
        excludeInstanceId: instanceId,
        model,
        fallbackModels: QuotaRoutingService.resolveFallbackModelChain(
          modelOrchestration,
          role,
          model,
        ).map((entry) => entry.model),
        projectId: thread.projectId,
        runtimeMode: thread.runtimeMode,
        allowBalanceRelay: modelOrchestration.enabled,
        ...(yield* resolveWorkspaceRoutingContext(thread.id, thread)),
      });
      return atMs;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestration-v2.limit-recovery.alternative-route-failed", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  let scheduledCheckedAtMs = Number.NEGATIVE_INFINITY;
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const includeScheduled = nowMs - scheduledCheckedAtMs >= SCHEDULED_RECHECK_MS;
    if (includeScheduled) scheduledCheckedAtMs = nowMs;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume:
        preferences.autoResumeLimitedThreads ||
        Object.values(preferences.projectSettingsOverrides ?? {}).some(
          (entry) => entry.autoResumeLimitedThreads === "enabled",
        ),
      snooze: preferences.snoozeLimitedThreads,
      includeScheduled,
    });
    let acted = false;
    for (const thread of candidates) {
      const autoResume =
        thread.projectId === undefined
          ? preferences.autoResumeLimitedThreads
          : resolveProjectAutoResumeLimitedThreads(
              preferences,
              thread.projectId,
              settings.managedPolicy,
            );
      const command = limitRecoveryCommand(
        thread,
        autoResume,
        nowMs,
        preferences.snoozeLimitedThreads,
        undefined,
        autoResume &&
          Date.parse(thread.usageLimitResetAt ?? "") > nowMs &&
          (thread.limitRecovery?.runId !== thread.latestRunId ||
            thread.limitRecovery.source === "inherited")
          ? yield* alternativeRouteAtMs(thread, preferences.modelOrchestration)
          : undefined,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          let dispatchCommand = command;
          if (command.type === "message.dispatch") {
            const record = yield* projections
              .getThreadRecords(thread.id, ["runs", "turnItems"])
              .pipe(Effect.orElseSucceed(() => null));
            if (record !== null) {
              const boundedItems = turnItemsSinceContextBoundary({
                runs: record.runs,
                turnItems: record.turnItems,
              }).turnItems;
              if (boundedItems.length > 0) {
                dispatchCommand = {
                  ...command,
                  text: buildQuotaContinuationPrompt({
                    items: boundedItems,
                    reason: "Usage limit reset window elapsed; resuming thread.",
                  }),
                };
              }
            }
          }
          yield* threads.dispatch(dispatchCommand);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(
      readVersion,
      wakeAt === null ? Infinity : Math.min(wakeAt, scheduledCheckedAtMs + SCHEDULED_RECHECK_MS),
      nowMs,
    );
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
