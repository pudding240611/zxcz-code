import {
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import {
  DEFAULT_RUN_WATCHDOG_THRESHOLDS,
  evaluateRunWatchdog,
  type RemoteJobProbeState,
  type RunWatchdogThresholds,
  type RunWatchdogTrackState,
  type StallReason,
  type UpstreamPoolHealth,
} from "./RunWatchdogPolicy.ts";

export interface StallEpisodeRecord {
  readonly episodeId: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly stallReason: StallReason;
  readonly stageReached: "stalled_terminal";
  readonly remoteStopConfirmed: boolean | null;
  readonly loopCircuitTripped: boolean;
  readonly detail: string | null;
  readonly detectedAtMs: number;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface LiveRunWatchdogSweepSummary {
  readonly scannedRuns: number;
  readonly extendedRemoteHolds: number;
  readonly softProbesSent: number;
  readonly hardStopsSent: number;
  readonly stalledTerminalized: number;
  readonly pausedByAwaitingHuman: number;
  readonly pausedByUpstreamWl4: number;
}

export class LiveRunWatchdogError extends Schema.TaggedError<LiveRunWatchdogError>()(
  "LiveRunWatchdogError",
  {
    operation: Schema.Literals([
      "sweep",
      "record-stall-episode",
      "list-stall-episodes",
      "resolve-stall-episode",
    ]),
    threadId: Schema.optional(ThreadId),
    runId: Schema.optional(RunId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Live run watchdog failed during ${this.operation}.`;
  }
}

const isLiveRunWatchdogError = Schema.is(LiveRunWatchdogError);

export class RemoteActiveJobProbe extends Context.Service<
  RemoteActiveJobProbe,
  {
    readonly getRemoteJobState: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<RemoteJobProbeState>;
  }
>()("t3/orchestration-v2/LiveRunWatchdogService/RemoteActiveJobProbe") {}

export class UpstreamHealthProbe extends Context.Service<
  UpstreamHealthProbe,
  {
    readonly getPoolHealth: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly providerInstanceId: ProviderInstanceId | null;
    }) => Effect.Effect<UpstreamPoolHealth>;
  }
>()("t3/orchestration-v2/LiveRunWatchdogService/UpstreamHealthProbe") {}

export class LiveRunWatchdogService extends Context.Service<
  LiveRunWatchdogService,
  {
    readonly sweep: Effect.Effect<LiveRunWatchdogSweepSummary, LiveRunWatchdogError>;
    readonly listStallEpisodes: (
      threadId: ThreadId,
      options?: { readonly unresolvedOnly?: boolean },
    ) => Effect.Effect<ReadonlyArray<StallEpisodeRecord>, LiveRunWatchdogError>;
    readonly isLoopCircuitTripped: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, LiveRunWatchdogError>;
    readonly resolveStallEpisode: (episodeId: string) => Effect.Effect<void, LiveRunWatchdogError>;
  }
>()("t3/orchestration-v2/LiveRunWatchdogService") {}

interface StallEpisodeRow {
  readonly episode_id: string;
  readonly thread_id: string;
  readonly run_id: string;
  readonly stall_reason: string;
  readonly stage_reached: string;
  readonly remote_stop_confirmed: number | null;
  readonly loop_circuit_tripped: number;
  readonly detail: string | null;
  readonly detected_at_ms: number;
  readonly created_at: string;
  readonly resolved_at: string | null;
}

const SOFT_PROBE_PROMPT =
  "[Watchdog] No progress has been observed on this run. Please report current status, finish any pending step, or wrap up cleanly.";
const EXTERNAL_ACTION_TIMEOUT = "15 seconds";

function stallReasonLabel(reason: StallReason): string {
  switch (reason) {
    case "startup_timeout":
      return "Run timed out waiting for the first provider event.";
    case "idle_timeout":
      return "Run became idle without progress and did not respond to recovery.";
    case "max_runtime_exceeded":
      return "Run exceeded its maximum active runtime budget.";
  }
}

function rowToStallEpisode(row: StallEpisodeRow): StallEpisodeRecord {
  const stallReason: StallReason =
    row.stall_reason === "startup_timeout" ||
    row.stall_reason === "idle_timeout" ||
    row.stall_reason === "max_runtime_exceeded"
      ? row.stall_reason
      : "idle_timeout";
  return {
    episodeId: row.episode_id,
    threadId: ThreadId.make(row.thread_id),
    runId: RunId.make(row.run_id),
    stallReason,
    stageReached: "stalled_terminal",
    remoteStopConfirmed:
      row.remote_stop_confirmed === null ? null : row.remote_stop_confirmed === 1,
    loopCircuitTripped: row.loop_circuit_tripped === 1,
    detail: row.detail,
    detectedAtMs: row.detected_at_ms,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

export const layerRemoteActiveJobProbeFromSessions = Layer.effect(
  RemoteActiveJobProbe,
  Effect.gen(function* () {
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const sql = yield* SqlClient.SqlClient;
    return RemoteActiveJobProbe.of({
      getRemoteJobState: Effect.fn("RemoteActiveJobProbe.getRemoteJobState")(function* (input) {
        const remoteRoutes = sessions.remoteRoutes;
        if (!(remoteRoutes instanceof RemoteBinding.RemoteRoutes)) {
          return "inactive" as const;
        }
        const hasRemoteBinding =
          remoteRoutes.hasActiveRoute(input.threadId) ||
          remoteRoutes.hasPendingStop(input.threadId);
        if (!hasRemoteBinding) {
          return "inactive" as const;
        }
        const ownerRunId = remoteRoutes.getStopTargetOwnerRunId(input.threadId);
        if (ownerRunId !== undefined && ownerRunId !== null && ownerRunId !== input.runId) {
          return "inactive" as const;
        }
        return yield* sql<{ readonly active_job: number }>`
          SELECT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_turn_items ti
            WHERE ti.run_id = ${input.runId}
              AND ti.type IN ('command_execution', 'dynamic_tool')
              AND ti.status IN ('pending', 'running')
          ) AS active_job
        `.pipe(
          Effect.map((rows) =>
            rows[0]?.active_job === 1 ? ("active" as const) : ("inactive" as const),
          ),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.succeed("unknown" as const),
          ),
          Effect.orElseSucceed(() => "unknown" as const),
        );
      }),
    });
  }),
);

export const layerUpstreamHealthProbeFromSql = Layer.effect(
  UpstreamHealthProbe,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return UpstreamHealthProbe.of({
      getPoolHealth: Effect.fn("LiveRunWatchdogService.getPoolHealth")(function* (input) {
        if (input.providerInstanceId === null) {
          return "healthy" as const;
        }
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        return yield* sql<{ readonly total: number; readonly degraded: number }>`
          SELECT
            COUNT(*) AS total,
            SUM(
              CASE
                WHEN cooldown_until_ms > ${nowMs}
                  OR (
                    circuit_state = 'open'
                    AND (circuit_half_open_until_ms IS NULL OR circuit_half_open_until_ms > ${nowMs})
                  )
                THEN 1
                ELSE 0
              END
            ) AS degraded
          FROM quota_account_health
          WHERE instance_id = ${input.providerInstanceId}
        `.pipe(
          Effect.map((rows) => {
            const total = rows[0]?.total ?? 0;
            const degraded = rows[0]?.degraded ?? 0;
            return total > 0 && degraded >= total
              ? ("degraded_wl4" as const)
              : ("healthy" as const);
          }),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("orchestration-v2.watchdog.upstream-health-probe-failed", {
                threadId: input.threadId,
                runId: input.runId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as("unknown" as const)),
          ),
          Effect.orElseSucceed(() => "unknown" as const),
        );
      }),
    });
  }),
);

const makeLiveRunWatchdog = Effect.fn("LiveRunWatchdogService.make")(function* (
  thresholds: RunWatchdogThresholds = DEFAULT_RUN_WATCHDOG_THRESHOLDS,
) {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const turnControlOpt = yield* Effect.serviceOption(
    ProviderTurnControlService.ProviderTurnControlServiceV2,
  );
  const sessionsOpt = yield* Effect.serviceOption(ProviderSessionManager.ProviderSessionManagerV2);
  const remoteJobProbeOpt = yield* Effect.serviceOption(RemoteActiveJobProbe);
  const upstreamHealthProbeOpt = yield* Effect.serviceOption(UpstreamHealthProbe);

  const sweepSemaphore = yield* Semaphore.make(1);
  const trackStatesRef = yield* Ref.make(new Map<RunId, RunWatchdogTrackState>());
  const remoteStopConfirmedByRunRef = yield* Ref.make(new Map<RunId, boolean>());

  const countRecentStallEpisodes = Effect.fn("LiveRunWatchdogService.countRecentStallEpisodes")(
    function* (threadId: ThreadId, nowMs: number) {
      const cutoffMs = nowMs - thresholds.stallEpisodeWindowMs;
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_stall_episodes
        WHERE thread_id = ${threadId}
          AND detected_at_ms >= ${cutoffMs}
      `;
      return rows[0]?.count ?? 0;
    },
  );

  const recordStallEpisode = Effect.fn("LiveRunWatchdogService.recordStallEpisode")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly stallReason: StallReason;
      readonly remoteStopConfirmed: boolean | null;
      readonly loopCircuitTripped: boolean;
      readonly detail: string;
      readonly now: DateTime.Utc;
    }) {
      const episodeId = `stall:${input.runId}`;
      const detectedAtMs = DateTime.toEpochMillis(input.now);
      const createdAt = DateTime.formatIso(input.now);
      yield* sql`
      INSERT OR IGNORE INTO orchestration_v2_stall_episodes (
        episode_id,
        thread_id,
        run_id,
        stall_reason,
        stage_reached,
        remote_stop_confirmed,
        loop_circuit_tripped,
        detail,
        detected_at_ms,
        created_at,
        resolved_at
      ) VALUES (
        ${episodeId},
        ${input.threadId},
        ${input.runId},
        ${input.stallReason},
        ${"stalled_terminal"},
        ${input.remoteStopConfirmed === null ? null : input.remoteStopConfirmed ? 1 : 0},
        ${input.loopCircuitTripped ? 1 : 0},
        ${input.detail},
        ${detectedAtMs},
        ${createdAt},
        NULL
      )
    `.pipe(
        Effect.mapError(
          (cause) =>
            new LiveRunWatchdogError({
              operation: "record-stall-episode",
              threadId: input.threadId,
              runId: input.runId,
              cause,
            }),
        ),
      );
    },
  );

  // In-place steer only: never falls back to restarting or opening a new turn.
  const sendSoftProbe = Effect.fn("LiveRunWatchdogService.sendSoftProbe")(function* (
    candidate: ProjectionStore.ProjectionLiveRunWatchdogCandidate,
  ): Effect.fn.Return<void> {
    if (
      Option.isNone(sessionsOpt) ||
      candidate.providerSessionId === null ||
      candidate.providerThreadId === null ||
      candidate.providerTurnId === null
    ) {
      return;
    }
    const sessionOpt = yield* sessionsOpt.value
      .get(candidate.providerSessionId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(sessionOpt)) return;

    const contextOpt = yield* projections
      .getProviderControlContext(candidate.threadId, {
        providerThreadId: candidate.providerThreadId,
        providerTurnId: candidate.providerTurnId,
      })
      .pipe(
        Effect.asSome,
        Effect.orElseSucceed(() => Option.none()),
      );
    if (Option.isNone(contextOpt)) return;

    const { providerThread, providerTurn, run } = contextOpt.value;
    if (
      providerThread === undefined ||
      providerTurn === undefined ||
      providerTurn.status !== "running" ||
      run === undefined ||
      run.id !== candidate.runId ||
      run.activeAttemptId !== candidate.activeAttemptId
    ) {
      return;
    }

    yield* sessionOpt.value
      .steerTurn({
        threadId: candidate.threadId,
        runId: candidate.runId,
        providerThread,
        providerTurnId: providerTurn.id,
        message: {
          messageId: MessageId.make(`watchdog-soft-probe:${candidate.runId}`),
          text: SOFT_PROBE_PROMPT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
        },
      })
      .pipe(
        Effect.timeoutOption(EXTERNAL_ACTION_TIMEOUT),
        Effect.asVoid,
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("orchestration-v2.watchdog.soft-probe-declined-or-failed", {
              threadId: candidate.threadId,
              runId: candidate.runId,
              cause: Cause.pretty(cause),
            }),
        ),
        Effect.orElseSucceed(() => undefined),
      );
  });

  const executeHardStop = Effect.fn("LiveRunWatchdogService.executeHardStop")(function* (
    candidate: ProjectionStore.ProjectionLiveRunWatchdogCandidate,
  ): Effect.fn.Return<boolean> {
    if (Option.isNone(turnControlOpt)) return true;

    // Re-verify run/attempt identity, progress, human wait, and WL4 immediately before stopping.
    const refreshedCandidates =
      projections.listLiveRunWatchdogCandidates === undefined
        ? []
        : yield* projections
            .listLiveRunWatchdogCandidates()
            .pipe(
              Effect.orElseSucceed(
                () => [] as ReadonlyArray<ProjectionStore.ProjectionLiveRunWatchdogCandidate>,
              ),
            );
    const current = refreshedCandidates.find((entry) => entry.runId === candidate.runId);
    if (
      current === undefined ||
      current.activeAttemptId !== candidate.activeAttemptId ||
      current.awaitingHuman ||
      current.lastProgressAtMs > candidate.lastProgressAtMs
    ) {
      return false;
    }

    if (Option.isSome(upstreamHealthProbeOpt)) {
      const currentHealth = yield* upstreamHealthProbeOpt.value
        .getPoolHealth({
          threadId: current.threadId,
          runId: current.runId,
          providerInstanceId: current.providerInstanceId,
        })
        .pipe(Effect.orElseSucceed(() => "unknown" as const));
      if (currentHealth !== "healthy") {
        return false;
      }
    }

    const turnControl = turnControlOpt.value;

    if (
      current.providerSessionId !== null &&
      current.providerThreadId !== null &&
      current.providerTurnId !== null &&
      current.activeAttemptId !== null
    ) {
      const confirmed = yield* turnControl
        .interruptAndAwaitTerminal({
          threadId: current.threadId,
          providerSessionId: current.providerSessionId,
          providerThreadId: current.providerThreadId,
          providerTurnId: current.providerTurnId,
          interruptedAttemptId: current.activeAttemptId,
          routeOwnerRunId: current.runId,
        })
        .pipe(
          Effect.timeoutOption(EXTERNAL_ACTION_TIMEOUT),
          Effect.map(Option.isSome),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("orchestration-v2.watchdog.interrupt-failed", {
                threadId: current.threadId,
                runId: current.runId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false)),
          ),
          Effect.orElseSucceed(() => false),
        );
      yield* Ref.update(remoteStopConfirmedByRunRef, (map) =>
        new Map(map).set(current.runId, confirmed),
      );
    } else if (turnControl.stopRemoteWorkspace !== undefined) {
      const confirmed = yield* turnControl
        .stopRemoteWorkspace({
          threadId: current.threadId,
          targetRunId: current.runId,
          routeOwnerRunId: current.runId,
          warnRunId: current.runId,
        })
        .pipe(
          Effect.timeoutOption(EXTERNAL_ACTION_TIMEOUT),
          Effect.map(Option.isSome),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("orchestration-v2.watchdog.remote-stop-unconfirmed", {
                threadId: current.threadId,
                runId: current.runId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(false)),
          ),
          Effect.orElseSucceed(() => false),
        );
      yield* Ref.update(remoteStopConfirmedByRunRef, (map) =>
        new Map(map).set(current.runId, confirmed),
      );
    }

    return true;
  });

  const terminalizeStalledRun = Effect.fn("LiveRunWatchdogService.terminalizeStalledRun")(
    function* (input: {
      readonly candidate: ProjectionStore.ProjectionLiveRunWatchdogCandidate;
      readonly stallReason: StallReason;
      readonly loopCircuitTripped: boolean;
      readonly now: DateTime.Utc;
    }): Effect.fn.Return<boolean, LiveRunWatchdogError> {
      const remoteStopMap = yield* Ref.get(remoteStopConfirmedByRunRef);
      const remoteStopConfirmed = remoteStopMap.get(input.candidate.runId) ?? null;
      const detail = input.loopCircuitTripped
        ? `${stallReasonLabel(input.stallReason)} Repeated stall circuit breaker tripped.`
        : stallReasonLabel(input.stallReason);

      const storedRun = yield* projections
        .getRun(input.candidate.threadId, input.candidate.runId)
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("orchestration-v2.watchdog.load-run-failed", {
              threadId: input.candidate.threadId,
              runId: input.candidate.runId,
              cause,
            }),
          ),
          Effect.orElseSucceed(() => undefined),
        );

      if (
        storedRun === undefined ||
        storedRun.status !== input.candidate.runStatus ||
        storedRun.activeAttemptId !== input.candidate.activeAttemptId
      ) {
        return false;
      }

      const nowMs = DateTime.toEpochMillis(input.now);
      const events: Array<OrchestrationV2DomainEvent> = [];

      const itemId = IdAllocator.derive.runSignalTurnItem({
        runId: storedRun.id,
        signal: "watchdog-stalled-terminal",
      });
      const nextOrdinal = yield* projections
        .getNextTurnItemOrdinal(input.candidate.threadId)
        .pipe(Effect.orElseSucceed(() => 1));

      events.push({
        id: EventId.make(`event:watchdog-stalled-item:${storedRun.id}:${nowMs}`),
        type: "turn-item.updated",
        threadId: input.candidate.threadId,
        runId: storedRun.id,
        ...(storedRun.rootNodeId === null ? {} : { nodeId: storedRun.rootNodeId }),
        providerInstanceId: storedRun.providerInstanceId,
        occurredAt: input.now,
        payload: {
          id: itemId,
          threadId: input.candidate.threadId,
          runId: storedRun.id,
          nodeId: storedRun.rootNodeId,
          providerThreadId: storedRun.providerThreadId ?? input.candidate.providerThreadId,
          providerTurnId: input.candidate.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: nextOrdinal,
          status: "failed",
          startedAt: input.now,
          completedAt: input.now,
          updatedAt: input.now,
          type: "error",
          title: "Run stalled (watchdog terminalized)",
          failure: makeProviderFailure({
            class: "provider_error",
            code: "stalled_terminal",
            message: detail,
          }),
        },
      });

      events.push({
        id: EventId.make(`event:watchdog-stalled-run:${storedRun.id}:${nowMs}`),
        type: "run.updated",
        threadId: input.candidate.threadId,
        runId: storedRun.id,
        providerInstanceId: storedRun.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...storedRun,
          status: "failed",
          completedAt: input.now,
        },
      });

      // Re-verify human wait and attempt identity right before committing terminal state.
      const refreshedCandidates =
        projections.listLiveRunWatchdogCandidates === undefined
          ? []
          : yield* projections
              .listLiveRunWatchdogCandidates()
              .pipe(
                Effect.orElseSucceed(
                  () => [] as ReadonlyArray<ProjectionStore.ProjectionLiveRunWatchdogCandidate>,
                ),
              );
      const liveMatch = refreshedCandidates.find((entry) => entry.runId === input.candidate.runId);
      if (
        liveMatch === undefined ||
        liveMatch.awaitingHuman ||
        liveMatch.activeAttemptId !== input.candidate.activeAttemptId ||
        liveMatch.runStatus !== input.candidate.runStatus
      ) {
        return false;
      }

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            let committed = false;
            if (input.candidate.activeAttemptId !== null) {
              const writeResult = yield* eventSink
                .writeIfRunCurrent({
                  threadId: input.candidate.threadId,
                  runId: storedRun.id,
                  activeAttemptId: input.candidate.activeAttemptId,
                  expectedStatus: input.candidate.runStatus,
                  events,
                })
                .pipe(
                  Effect.map((res) => res.committed),
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    (cause) =>
                      Effect.logWarning("orchestration-v2.watchdog.terminalize-write-failed", {
                        threadId: input.candidate.threadId,
                        runId: storedRun.id,
                        cause: Cause.pretty(cause),
                      }).pipe(Effect.as(false)),
                  ),
                  Effect.orElseSucceed(() => false),
                );
              committed = writeResult;
            } else {
              const writeResult = yield* eventSink
                .writeWithEffects({
                  onlyIf: projections.getRun(input.candidate.threadId, storedRun.id).pipe(
                    Effect.map(
                      (currentRun) =>
                        currentRun !== undefined &&
                        currentRun.status === input.candidate.runStatus &&
                        currentRun.activeAttemptId === null,
                    ),
                    Effect.orElseSucceed(() => false),
                  ),
                  events,
                  effects: [],
                })
                .pipe(
                  Effect.map((storedEvents) => storedEvents.length > 0),
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    (cause) =>
                      Effect.logWarning("orchestration-v2.watchdog.terminalize-write-failed", {
                        threadId: input.candidate.threadId,
                        runId: storedRun.id,
                        cause: Cause.pretty(cause),
                      }).pipe(Effect.as(false)),
                  ),
                  Effect.orElseSucceed(() => false),
                );
              committed = writeResult;
            }

            if (!committed) {
              return false;
            }

            yield* recordStallEpisode({
              threadId: input.candidate.threadId,
              runId: input.candidate.runId,
              stallReason: input.stallReason,
              remoteStopConfirmed,
              loopCircuitTripped: input.loopCircuitTripped,
              detail,
              now: input.now,
            });

            return true;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isLiveRunWatchdogError(cause)
              ? cause
              : new LiveRunWatchdogError({
                  operation: "record-stall-episode",
                  threadId: input.candidate.threadId,
                  runId: input.candidate.runId,
                  cause,
                }),
          ),
        );
    },
  );

  const sweep = Effect.fn("LiveRunWatchdogService.sweep", { attributes: routineSpan })(
    function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const candidates =
        projections.listLiveRunWatchdogCandidates === undefined
          ? []
          : yield* projections
              .listLiveRunWatchdogCandidates()
              .pipe(
                Effect.mapError((cause) => new LiveRunWatchdogError({ operation: "sweep", cause })),
              );

      const activeRunIds = new Set(candidates.map((candidate) => candidate.runId));
      const previousStates = yield* Ref.get(trackStatesRef);
      const nextStates = new Map<RunId, RunWatchdogTrackState>();

      let extendedRemoteHolds = 0;
      let softProbesSent = 0;
      let hardStopsSent = 0;
      let stalledTerminalized = 0;
      let pausedByAwaitingHuman = 0;
      let pausedByUpstreamWl4 = 0;

      for (const candidate of candidates) {
        const remoteActiveJobState: RemoteJobProbeState = Option.isSome(remoteJobProbeOpt)
          ? yield* remoteJobProbeOpt.value
              .getRemoteJobState({
                threadId: candidate.threadId,
                runId: candidate.runId,
              })
              .pipe(Effect.orElseSucceed(() => "unknown" as const))
          : "inactive";

        const upstreamPoolHealth: UpstreamPoolHealth = Option.isSome(upstreamHealthProbeOpt)
          ? yield* upstreamHealthProbeOpt.value
              .getPoolHealth({
                threadId: candidate.threadId,
                runId: candidate.runId,
                providerInstanceId: candidate.providerInstanceId,
              })
              .pipe(Effect.orElseSucceed(() => "unknown" as const))
          : "healthy";

        const recentStallEpisodesCount = yield* countRecentStallEpisodes(
          candidate.threadId,
          nowMs,
        ).pipe(Effect.orElseSucceed(() => 0));

        const previousState = previousStates.get(candidate.runId);
        const decision = evaluateRunWatchdog({
          snapshot: {
            threadId: candidate.threadId,
            runId: candidate.runId,
            activeAttemptId: candidate.activeAttemptId,
            runStatus: candidate.runStatus,
            startedAtMs: candidate.startedAtMs,
            hasFirstProgressEvent: candidate.hasFirstProgressEvent,
            lastProgressAtMs: candidate.lastProgressAtMs,
            awaitingHuman: candidate.awaitingHuman,
            remoteActiveJobState,
            upstreamPoolHealth,
          },
          trackState: previousState,
          nowMs,
          recentStallEpisodesCount,
          thresholds,
        });

        let stateToPersist = decision.nextState;

        switch (decision.action.type) {
          case "noop":
            if (decision.action.reason === "awaiting_human_paused") {
              pausedByAwaitingHuman += 1;
            } else if (decision.action.reason === "upstream_wl4_degraded") {
              pausedByUpstreamWl4 += 1;
            }
            break;
          case "extend_remote_hold":
            extendedRemoteHolds += 1;
            break;
          case "soft_probe":
            softProbesSent += 1;
            yield* sendSoftProbe(candidate);
            break;
          case "hard_stop": {
            const stopped = yield* executeHardStop(candidate);
            if (stopped) {
              hardStopsSent += 1;
            } else if (previousState !== undefined) {
              stateToPersist = previousState;
            }
            break;
          }
          case "mark_stalled_terminal": {
            const committed = yield* terminalizeStalledRun({
              candidate,
              stallReason: decision.action.stallReason,
              loopCircuitTripped: decision.action.loopCircuitTripped,
              now,
            });
            if (committed) {
              stalledTerminalized += 1;
            } else if (previousState !== undefined) {
              stateToPersist = previousState;
            }
            break;
          }
        }

        nextStates.set(candidate.runId, stateToPersist);
      }

      yield* Ref.set(trackStatesRef, nextStates);
      yield* Ref.update(remoteStopConfirmedByRunRef, (current) => {
        const pruned = new Map<RunId, boolean>();
        for (const [runId, confirmed] of current) {
          if (activeRunIds.has(runId)) pruned.set(runId, confirmed);
        }
        return pruned;
      });

      return {
        scannedRuns: candidates.length,
        extendedRemoteHolds,
        softProbesSent,
        hardStopsSent,
        stalledTerminalized,
        pausedByAwaitingHuman,
        pausedByUpstreamWl4,
      } satisfies LiveRunWatchdogSweepSummary;
    },
  );

  const listStallEpisodes = Effect.fn("LiveRunWatchdogService.listStallEpisodes")(
    function* (threadId: ThreadId, options?: { readonly unresolvedOnly?: boolean }) {
      const rows = options?.unresolvedOnly
        ? yield* sql<StallEpisodeRow>`
            SELECT *
            FROM orchestration_v2_stall_episodes
            WHERE thread_id = ${threadId} AND resolved_at IS NULL
            ORDER BY detected_at_ms DESC
          `
        : yield* sql<StallEpisodeRow>`
            SELECT *
            FROM orchestration_v2_stall_episodes
            WHERE thread_id = ${threadId}
            ORDER BY detected_at_ms DESC
          `;
      return rows.map(rowToStallEpisode);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new LiveRunWatchdogError({
              operation: "list-stall-episodes",
              threadId,
              cause,
            }),
        ),
      ),
  );

  const isLoopCircuitTripped = Effect.fn("LiveRunWatchdogService.isLoopCircuitTripped")(
    function* (threadId: ThreadId) {
      const now = yield* DateTime.now;
      const count = yield* countRecentStallEpisodes(threadId, DateTime.toEpochMillis(now));
      return count >= thresholds.maxConsecutiveStallEpisodes;
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new LiveRunWatchdogError({
              operation: "list-stall-episodes",
              threadId,
              cause,
            }),
        ),
      ),
  );

  const resolveStallEpisode = Effect.fn("LiveRunWatchdogService.resolveStallEpisode")(
    function* (episodeId: string) {
      const now = yield* DateTime.now;
      yield* sql`
        UPDATE orchestration_v2_stall_episodes
        SET resolved_at = ${DateTime.formatIso(now)}
        WHERE episode_id = ${episodeId} AND resolved_at IS NULL
      `;
    },
    (effect) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new LiveRunWatchdogError({
              operation: "resolve-stall-episode",
              cause,
            }),
        ),
      ),
  );

  return LiveRunWatchdogService.of({
    sweep: sweepSemaphore.withPermits(1)(sweep()),
    listStallEpisodes,
    isLoopCircuitTripped,
    resolveStallEpisode,
  });
});

export const layer = Layer.effect(LiveRunWatchdogService, makeLiveRunWatchdog());

export const layerWithThresholds = (thresholds: RunWatchdogThresholds) =>
  Layer.effect(LiveRunWatchdogService, makeLiveRunWatchdog(thresholds));

export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const watchdog = yield* LiveRunWatchdogService;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("live-run-watchdog", watchdog.sweep.pipe(Effect.asVoid));
  }),
);
