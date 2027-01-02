import { assert, describe, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("arms a recently overdue wake and preserves its jittered time", () => {
    const thread = failedThread(HOUR_MS, 5 * 60_000);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
    if (arm?.type !== "thread.metadata.update" || !arm.limitRecovery) return;
    const wake = Date.parse(arm.limitRecovery.wakeAt ?? "");
    const reset = Date.parse(thread.usageLimitResetAt ?? "");
    assert.isAtLeast(wake, reset);
    assert.isAtMost(wake, reset + 60_000);
    const armed = { ...thread, limitRecovery: { ...arm.limitRecovery, autoResume: true } };
    assert.isNull(limitRecoveryCommand(armed, true, wake - 1));
    assert.equal(limitRecoveryCommand(armed, true, wake + 30 * 60_000)?.type, "message.dispatch");
    assert.isNull(limitRecoveryCommand(armed, true, wake + 30 * 60_000 + 1));
    assert.isNull(limitRecoveryCommand(armed, false, wake));
    const explicit = {
      ...armed,
      limitRecovery: { ...armed.limitRecovery, source: "explicit" as const },
    };
    assert.equal(limitRecoveryCommand(explicit, false, wake)?.type, "message.dispatch");
  });

  it("wakes when another route opens before the thread's own reset", () => {
    const thread = failedThread(5_000, -4 * HOUR_MS);
    const alternativeAtMs = nowMs + HOUR_MS;
    const arm = limitRecoveryCommand(thread, true, nowMs, true, undefined, alternativeAtMs);
    assert.equal(arm?.type, "thread.metadata.update");
    if (arm?.type !== "thread.metadata.update" || !arm.limitRecovery) return;
    const wake = Date.parse(arm.limitRecovery.wakeAt ?? "");
    assert.isAtLeast(wake, alternativeAtMs);
    assert.isAtMost(wake, alternativeAtMs + 60_000);
    assert.isFalse(arm.limitRecovery.snooze);
    const armed = { ...thread, limitRecovery: { ...arm.limitRecovery, autoResume: true } };
    assert.isNull(limitRecoveryCommand(armed, true, wake - 1));
    assert.equal(limitRecoveryCommand(armed, true, wake)?.type, "message.dispatch");
  });

  it("arms a distant reset when another route opens within the horizon", () => {
    const thread = failedThread(5_000, -48 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNotNull(limitRecoveryCommand(thread, true, nowMs, false, undefined, nowMs + HOUR_MS));
  });

  it("moves an inherited schedule as other routes open and close", () => {
    const limited = failedThread(5_000, -4 * HOUR_MS);
    const scheduled = (wakeAtMs: number, source: "inherited" | "explicit" = "inherited") => ({
      ...limited,
      limitRecovery: {
        runId: limited.latestRunId!,
        resetAt: limited.usageLimitResetAt!,
        wakeAt: DateTime.formatIso(DateTime.makeUnsafe(wakeAtMs)),
        source,
        autoResume: true,
      },
    });
    const wakeOf = (thread: typeof limited, alternativeAtMs: number | null | undefined) => {
      const command = limitRecoveryCommand(thread, true, nowMs, false, undefined, alternativeAtMs);
      return command?.type === "thread.metadata.update"
        ? Date.parse(command.limitRecovery?.wakeAt ?? "")
        : (command?.type ?? null);
    };
    const ownReset = nowMs + 4 * HOUR_MS;
    // A route that opened early pulls the wake forward, after failover had its chance.
    const pulled = wakeOf(scheduled(ownReset), nowMs);
    assert.isNumber(pulled);
    assert.isAtLeast(pulled as number, nowMs + 30_000);
    assert.isAtMost(pulled as number, nowMs + 90_001);
    assert.isNull(wakeOf(scheduled(ownReset), null));
    assert.isNull(wakeOf(scheduled(ownReset, "explicit"), nowMs));
    // A due wake spends an attempt only while its route is still open.
    assert.equal(wakeOf(scheduled(nowMs), nowMs), "message.dispatch");
    assert.equal(wakeOf(scheduled(nowMs), undefined), "message.dispatch");
    assert.isAtLeast(wakeOf(scheduled(nowMs), null) as number, ownReset);
    assert.isAtLeast(wakeOf(scheduled(nowMs), nowMs + HOUR_MS) as number, nowMs + HOUR_MS);

    // A second early route that closes again goes back to the same reset with a new command.
    const pushBackId = (requestId: string) => {
      const thread = scheduled(nowMs);
      return limitRecoveryCommand(
        {
          ...thread,
          limitRecovery: { ...thread.limitRecovery, requestId: CommandId.make(requestId) },
        },
        true,
        nowMs,
        false,
        undefined,
        null,
      )?.commandId;
    };
    assert.notEqual(pushBackId("first-pull"), pushBackId("second-pull"));
    assert.isBelow(pushBackId("pull".repeat(50))!.length, 100);
  });

  it("drops a wake pushed past the horizon and arms it again for the next route", () => {
    const limited = failedThread(5_000, -8 * HOUR_MS);
    const command = (autoResume: boolean, alternativeAtMs: number | null) => {
      const result = limitRecoveryCommand(
        {
          ...limited,
          limitRecovery: {
            runId: limited.latestRunId!,
            resetAt: limited.usageLimitResetAt!,
            wakeAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
            source: "inherited",
            autoResume,
          },
        },
        true,
        nowMs,
        false,
        undefined,
        alternativeAtMs,
      );
      return result?.type === "thread.metadata.update" ? result.limitRecovery : null;
    };
    assert.isFalse(command(true, null)?.autoResume);
    assert.isNull(command(false, null));
    assert.isTrue(command(false, nowMs + HOUR_MS)?.autoResume);
  });

  it("falls back to the thread's own reset when a snooze outlasts an early wake", () => {
    const wakeAfterSnooze = (resetAgoMs: number, earlyWakeAgoMs: number, autoResume = true) => {
      const limited = failedThread(4 * HOUR_MS, resetAgoMs);
      const command = limitRecoveryCommand(
        {
          ...limited,
          limitRecovery: {
            runId: limited.latestRunId!,
            resetAt: limited.usageLimitResetAt!,
            wakeAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - earlyWakeAgoMs)),
            source: "inherited",
            autoResume: true,
          },
        },
        autoResume,
        nowMs,
        false,
        undefined,
        resetAgoMs < 0 ? null : undefined,
      );
      return command?.type === "thread.metadata.update"
        ? Date.parse(command.limitRecovery?.wakeAt ?? "") - (nowMs - resetAgoMs)
        : null;
    };
    for (const resetAgoMs of [-HOUR_MS, 10 * 60_000]) {
      const afterReset = wakeAfterSnooze(resetAgoMs, 2 * HOUR_MS);
      assert.isNotNull(afterReset);
      assert.isAtLeast(afterReset!, 0);
      assert.isAtMost(afterReset!, 60_000);
    }
    assert.isNull(wakeAfterSnooze(HOUR_MS, 2 * HOUR_MS));
    assert.isNull(wakeAfterSnooze(-HOUR_MS, 2 * HOUR_MS, false));
  });

  it("does not arm distant resets or offline wakes outside the grace period", () => {
    assert.isNull(limitRecoveryCommand(failedThread(0, -6 * HOUR_MS - 1), true, nowMs));
    assert.isNull(limitRecoveryCommand(failedThread(HOUR_MS, 32 * 60_000), true, nowMs));
  });

  it("enforces the task cap across reset changes, excludes workflow turns and keeps cancellation", () => {
    const thread = failedThread(5_000, -10_000);
    assert.isNotNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand({ ...thread, workflowOwned: true }, true, nowMs));
    assert.isNull(
      limitRecoveryCommand(
        {
          ...thread,
          quotaContinuation: {
            rootRunId: RunId.make("original"),
            firstFailedAt: DateTime.formatIso(thread.updatedAt),
            attemptCount: 2,
          },
        },
        true,
        nowMs,
      ),
    );
    assert.isNull(
      limitRecoveryCommand(
        {
          ...thread,
          limitRecovery: {
            runId: thread.latestRunId!,
            resetAt: DateTime.formatIso(thread.updatedAt),
            autoResume: false,
            cancelled: true,
          },
        },
        true,
        nowMs,
      ),
    );
  });
});
