import * as Hash from "effect/Hash";
import type {
  OrchestrationV2LimitRecovery,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { modelSelectionsEqual } from "@t3tools/shared/model";

export const QUOTA_MAX_HORIZON_MS = 6 * 60 * 60_000;
export const QUOTA_OFFLINE_GRACE_MS = 30 * 60_000;
export const QUOTA_MAX_ATTEMPTS = 2;

export function quotaWakeMs(threadId: string, runId: string, reset: number, attempt: number) {
  const jitter = Hash.string(`${threadId}/${runId}/${attempt}`) >>> 0;
  return reset + (jitter % 60_001);
}

export function quotaLineage(run: OrchestrationV2Run) {
  return (
    run.quotaContinuation ?? {
      rootRunId: run.id,
      firstFailedAt: DateTime.formatIso(run.completedAt ?? run.requestedAt),
      attemptCount: 0,
    }
  );
}

/** A later wake would be refused, so it must not be shown as scheduled. */
export function quotaWakeWithinHorizon(
  wakeMs: number,
  lineage: Pick<ReturnType<typeof quotaLineage>, "firstFailedAt">,
) {
  return wakeMs <= Date.parse(lineage.firstFailedAt) + QUOTA_MAX_HORIZON_MS;
}

export function quotaScheduleDue(
  recovery: OrchestrationV2LimitRecovery,
  inheritedEnabled: boolean,
  lineage: ReturnType<typeof quotaLineage>,
  now: number,
) {
  if (!recovery.autoResume || recovery.cancelled) return false;
  const wake = Date.parse(recovery.wakeAt ?? recovery.resetAt);
  if (!Number.isFinite(wake) || wake > now) return false;
  return (
    recovery.source !== "inherited" ||
    (inheritedEnabled &&
      lineage.attemptCount < QUOTA_MAX_ATTEMPTS &&
      now - wake <= QUOTA_OFFLINE_GRACE_MS &&
      now <= Date.parse(lineage.firstFailedAt) + QUOTA_MAX_HORIZON_MS)
  );
}

export function quotaThreadClosed(
  thread: Pick<OrchestrationV2AppThread, "deletedAt" | "archivedAt" | "settledOverride">,
) {
  return (
    thread.deletedAt !== null || thread.archivedAt !== null || thread.settledOverride === "settled"
  );
}

export function quotaThreadBlocked(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
  source: OrchestrationV2Run,
  now: number,
  delivery?: OrchestrationV2Run,
) {
  const { thread } = projection;
  // A delivery may have moved the thread to another account or model with quota.
  const expected = delivery ?? source;
  return (
    quotaThreadClosed(thread) ||
    thread.providerInstanceId !== expected.providerInstanceId ||
    !modelSelectionsEqual(thread.modelSelection, expected.modelSelection) ||
    source.workflowOwner !== undefined ||
    (thread.workflowRun !== undefined &&
      source.workflowOwner === undefined &&
      source.ordinal === 1) ||
    projection.runtimeRequests.some(({ status }) => status === "pending") ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > now) ||
    projection.runs.some(
      (run) =>
        run.id !== delivery?.id &&
        (run.status === "running" ||
          run.status === "starting" ||
          run.status === "preparing" ||
          run.status === "waiting"),
    )
  );
}
