import {
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type ProviderInstanceId,
  type ProviderSessionId,
  type ProviderThreadId,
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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as QuotaRoutingService from "../usage/QuotaRoutingService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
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
  readonly stageReached: "hard_stopped" | "stalled_terminal";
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
  const stageReached: StallEpisodeRecord["stageReached"] =
    row.stage_reached === "hard_stopped" ? "hard_stopped" : "stalled_terminal";
  return {
    episodeId: row.episode_id,
    threadId: ThreadId.make(row.thread_id),
    runId: RunId.make(row.run_id),
    stallReason,
    stageReached,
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
        let hasPendingStop = false;
        if (remoteRoutes instanceof RemoteBinding.RemoteRoutes) {
          const hasActiveRoute = remoteRoutes.hasActiveRoute(input.threadId);
          hasPendingStop = remoteRoutes.hasPendingStop(input.threadId);
          const ownerRunId = remoteRoutes.getStopTargetOwnerRunId(input.threadId);
          const routeOwnedByThisRun =
            ownerRunId === undefined || ownerRunId === null || ownerRunId === input.runId;
          if ((hasActiveRoute || hasPendingStop) && routeOwnedByThisRun) {
            const liveProxy = remoteRoutes.get(input.threadId);
            if (
              liveProxy !== null &&
              liveProxy !== undefined &&
              typeof liveProxy.exportPendingState === "function"
            ) {
              const pendingStateResult = yield* Effect.try({
                try: () => liveProxy.exportPendingState!(),
                catch: () => "error" as const,
              }).pipe(Effect.orElseSucceed(() => "error" as const));
              if (pendingStateResult === "error") {
                return "unknown" as const;
              }
              if (
                pendingStateResult.activeJobIds.length > 0 ||
                (pendingStateResult.pendingExecutions?.length ?? 0) > 0 ||
                pendingStateResult.hasInFlightExecute === true ||
                pendingStateResult.hasInFlightMutation === true
              ) {
                return "active" as const;
              }
              if (
                pendingStateResult.uncertainExecute === true ||
                pendingStateResult.uncertainMutation === true ||
                (pendingStateResult.contradictedJobIds?.length ?? 0) > 0
              ) {
                return "unknown" as const;
              }
            }
          } else {
            hasPendingStop = false;
          }
        }
        const localActiveJob = yield* sql<{ readonly active_job: number }>`
          SELECT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_turn_items ti
            INNER JOIN orchestration_v2_projection_runs r
              ON r.run_id = ti.run_id
            LEFT JOIN orchestration_v2_projection_run_attempts a
              ON a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
            WHERE ti.run_id = ${input.runId}
              AND ti.type IN ('command_execution', 'dynamic_tool')
              AND ti.status IN ('pending', 'running')
              AND (
                a.attempt_id IS NULL
                OR (a.provider_turn_id IS NOT NULL AND ti.provider_turn_id = a.provider_turn_id)
                OR (
                  ti.provider_turn_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1
                    FROM orchestration_v2_projection_provider_turns turn
                    WHERE turn.thread_id = r.thread_id
                      AND turn.run_attempt_id = a.attempt_id
                      AND turn.provider_turn_id = ti.provider_turn_id
                  )
                )
                OR (
                  ti.provider_turn_id IS NULL
                  AND (
                    NOT json_valid(a.payload_json)
                    OR json_extract(a.payload_json, '$.startedAt') IS NULL
                    OR ti.updated_at >= json_extract(a.payload_json, '$.startedAt')
                  )
                )
              )
          ) AS active_job
        `.pipe(
          Effect.map((rows) => rows[0]?.active_job === 1),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.succeed(null),
          ),
          Effect.orElseSucceed(() => null),
        );
        if (localActiveJob === true) {
          return "active" as const;
        }
        if (localActiveJob === null || hasPendingStop) {
          return "unknown" as const;
        }
        return "inactive" as const;
      }),
    });
  }),
);

const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const SharedAccountKeyResolver = Context.Reference<
  (providerInstanceId: ProviderInstanceId) => Effect.Effect<ReadonlyArray<string>>
>("t3/orchestration-v2/LiveRunWatchdogService/SharedAccountKeyResolver", {
  defaultValue: () => () => Effect.succeed([]),
});

export const layerUpstreamHealthProbeFromSql = Layer.effect(
  UpstreamHealthProbe,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const usageLimitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
    return UpstreamHealthProbe.of({
      getPoolHealth: Effect.fn("LiveRunWatchdogService.getPoolHealth")(function* (input) {
        if (input.providerInstanceId === null) {
          return "healthy" as const;
        }
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const resolveSharedKeys = yield* SharedAccountKeyResolver;
        const resolvedKeySet = new Set<string>();
        const externalAccountKeys = yield* resolveSharedKeys(input.providerInstanceId).pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
        );
        for (const key of externalAccountKeys) {
          if (key.trim().length > 0) resolvedKeySet.add(key);
        }
        if (Option.isSome(providerRegistryOpt)) {
          const providers = yield* providerRegistryOpt.value.getProviders.pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<never>),
          );
          const provider = providers.find(
            (candidate) => candidate.instanceId === input.providerInstanceId,
          );
          if (provider !== undefined) {
            const sources = Option.isSome(usageLimitSourcesOpt)
              ? yield* usageLimitSourcesOpt.value.current.pipe(
                  Effect.orElseSucceed(() => [] as ReadonlyArray<never>),
                )
              : [];
            const identity = QuotaRoutingService.resolveProviderAccountIdentity(provider, sources);
            if (identity.kind === "single" && identity.key.trim().length > 0) {
              resolvedKeySet.add(identity.key);
            }
          }
        }
        const externalKeysJson = encodeStringArrayJson([...resolvedKeySet]);
        // Aggregate per distinct account_key on the target instance plus any externally resolved
        // shared account_keys (even when the target instance has 0 rows of its own).
        return yield* sql<{
          readonly total_accounts: number;
          readonly blocked_accounts: number;
        }>`
          SELECT
            COUNT(*) AS total_accounts,
            SUM(is_account_blocked) AS blocked_accounts
          FROM (
            SELECT
              target.account_key,
              MAX(
                CASE
                  WHEN (
                    h.scope = '*'
                    OR h.failed_models_json IS NULL
                    OR h.failed_models_json = ''
                    OR h.failed_models_json = '[]'
                  )
                  AND (
                    h.cooldown_until_ms > ${nowMs}
                    OR (
                      h.circuit_state = 'open'
                      AND (
                        (h.circuit_half_open_until_ms IS NOT NULL AND h.circuit_half_open_until_ms > ${nowMs})
                        OR (
                          h.circuit_half_open_until_ms IS NULL
                          AND h.circuit_opened_at_ms IS NOT NULL
                          AND h.circuit_opened_at_ms + 60000 > ${nowMs}
                        )
                      )
                    )
                    OR (
                      h.circuit_state = 'half_open'
                      AND h.circuit_half_open_until_ms IS NOT NULL
                      AND h.circuit_half_open_until_ms > ${nowMs}
                    )
                  )
                  THEN 1
                  ELSE 0
                END
              ) AS is_account_blocked
            FROM (
              SELECT DISTINCT account_key
              FROM quota_account_health
              WHERE instance_id = ${input.providerInstanceId}
              UNION
              SELECT DISTINCT value AS account_key
              FROM json_each(${externalKeysJson})
              WHERE EXISTS (
                SELECT 1 FROM quota_account_health qh
                WHERE qh.account_key = value
              )
            ) AS target
            INNER JOIN quota_account_health AS h
              ON (
                (target.account_key IS NOT NULL AND target.account_key != '' AND h.account_key = target.account_key)
                OR (h.instance_id = ${input.providerInstanceId} AND h.account_key IS target.account_key)
              )
            GROUP BY target.account_key
          )
        `.pipe(
          Effect.map((rows) => {
            const total = rows[0]?.total_accounts ?? 0;
            const blocked = rows[0]?.blocked_accounts ?? 0;
            return total > 0 && blocked >= total ? ("degraded_wl4" as const) : ("healthy" as const);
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
  const layerScope = yield* Scope.Scope;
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

  const hasPendingHumanWaitForRun = Effect.fn("LiveRunWatchdogService.hasPendingHumanWaitForRun")(
    function* (candidate: ProjectionStore.ProjectionLiveRunWatchdogCandidate) {
      const rows = yield* sql<{ readonly waiting: number }>`
        SELECT (
          EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_runtime_requests rr
            LEFT JOIN orchestration_v2_projection_nodes n
              ON n.node_id = rr.node_id
            WHERE rr.thread_id = ${candidate.threadId}
              AND rr.status = 'pending'
              AND (
                (${candidate.providerTurnId} IS NOT NULL AND rr.provider_turn_id = ${candidate.providerTurnId})
                OR (
                  ${candidate.activeAttemptId} IS NOT NULL
                  AND rr.provider_turn_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1
                    FROM orchestration_v2_projection_provider_turns turn
                    WHERE turn.thread_id = ${candidate.threadId}
                      AND turn.run_attempt_id = ${candidate.activeAttemptId}
                      AND turn.provider_turn_id = rr.provider_turn_id
                  )
                )
                OR (rr.provider_turn_id IS NULL AND n.run_id = ${candidate.runId})
              )
          )
          OR EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_turn_items secret_ti
            WHERE secret_ti.run_id = ${candidate.runId}
              AND secret_ti.type = 'secret_request'
              AND secret_ti.status IN ('pending', 'waiting')
              AND (
                NOT json_valid(secret_ti.payload_json)
                OR json_extract(secret_ti.payload_json, '$.secretStatus') IS NULL
                OR json_extract(secret_ti.payload_json, '$.secretStatus') = 'pending'
              )
              AND (
                secret_ti.provider_turn_id IS NULL
                OR (${candidate.providerTurnId} IS NOT NULL AND secret_ti.provider_turn_id = ${candidate.providerTurnId})
                OR (
                  ${candidate.activeAttemptId} IS NOT NULL
                  AND EXISTS (
                    SELECT 1
                    FROM orchestration_v2_projection_provider_turns turn
                    WHERE turn.thread_id = ${candidate.threadId}
                      AND turn.run_attempt_id = ${candidate.activeAttemptId}
                      AND turn.provider_turn_id = secret_ti.provider_turn_id
                  )
                )
                OR (
                  ${candidate.providerTurnId} IS NULL
                  AND (
                    ${candidate.activeAttemptId} IS NULL
                    OR NOT EXISTS (
                      SELECT 1
                      FROM orchestration_v2_projection_provider_turns turn
                      WHERE turn.thread_id = ${candidate.threadId}
                        AND turn.run_attempt_id = ${candidate.activeAttemptId}
                    )
                  )
                )
              )
          )
        ) AS waiting
      `.pipe(
        // Fail safe on SQL read errors: never treat a failed guard check as "not waiting".
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("orchestration-v2.watchdog.human-wait-check-failed", {
              threadId: candidate.threadId,
              runId: candidate.runId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as([{ waiting: 1 } as const])),
        ),
        Effect.orElseSucceed(() => [{ waiting: 1 } as const]),
      );
      return rows[0]?.waiting === 1;
    },
  );

  const countRecentStallEpisodes = Effect.fn("LiveRunWatchdogService.countRecentStallEpisodes")(
    function* (threadId: ThreadId, nowMs: number) {
      const cutoffMs = nowMs - thresholds.stallEpisodeWindowMs;
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_v2_stall_episodes
        WHERE thread_id = ${threadId}
          AND stage_reached IN ('hard_stopped', 'stalled_terminal')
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
      readonly stageReached: "hard_stop_pending" | "hard_stopped" | "stalled_terminal";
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
        ${input.stageReached},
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
  ): Effect.fn.Return<boolean> {
    if (
      Option.isNone(sessionsOpt) ||
      candidate.providerSessionId === null ||
      candidate.providerThreadId === null ||
      candidate.providerTurnId === null
    ) {
      return true;
    }
    if (yield* hasPendingHumanWaitForRun(candidate)) {
      return false;
    }
    const sessionOpt = yield* sessionsOpt.value
      .get(candidate.providerSessionId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(sessionOpt)) return true;

    const contextOpt = yield* projections
      .getProviderControlContext(candidate.threadId, {
        providerThreadId: candidate.providerThreadId,
        providerTurnId: candidate.providerTurnId,
      })
      .pipe(
        Effect.asSome,
        Effect.orElseSucceed(() => Option.none()),
      );
    if (Option.isNone(contextOpt)) return true;

    const { providerThread, providerTurn, run } = contextOpt.value;
    if (
      providerThread === undefined ||
      providerTurn === undefined ||
      providerTurn.status !== "running" ||
      run === undefined ||
      run.id !== candidate.runId ||
      run.activeAttemptId !== candidate.activeAttemptId
    ) {
      return false;
    }

    // Re-check immediately before dispatching steer to close post-scan approval race.
    if (yield* hasPendingHumanWaitForRun(candidate)) {
      return false;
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
    return true;
  });

  const executeHardStop = Effect.fn("LiveRunWatchdogService.executeHardStop")(function* (input: {
    readonly candidate: ProjectionStore.ProjectionLiveRunWatchdogCandidate;
    readonly stallReason: StallReason;
    readonly trackState: RunWatchdogTrackState;
    readonly recentStallEpisodesCount: number;
    readonly now: DateTime.Utc;
  }): Effect.fn.Return<boolean, LiveRunWatchdogError> {
    const { candidate, stallReason, trackState, recentStallEpisodesCount, now } = input;
    if (Option.isNone(turnControlOpt)) return true;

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
      (stallReason !== "max_runtime_exceeded" &&
        current.lastProgressAtMs > candidate.lastProgressAtMs)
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

    // Re-check remote active job immediately before Tier 2 hard-stop (bounded by maxHold/maxRuntime).
    if (stallReason !== "max_runtime_exceeded" && Option.isSome(remoteJobProbeOpt)) {
      const nowMs = DateTime.toEpochMillis(now);
      const runtimeCeilingMs =
        current.startedAtMs + trackState.pausedDurationMs + thresholds.maxRuntimeMs;
      const holdStartMs = trackState.remoteHoldStartedAtMs ?? nowMs;
      const maxHoldUntilMs = Math.min(
        holdStartMs + thresholds.remoteJobMaxHoldMs,
        runtimeCeilingMs,
      );
      if (nowMs < maxHoldUntilMs) {
        const remoteState = yield* remoteJobProbeOpt.value
          .getRemoteJobState({
            threadId: current.threadId,
            runId: current.runId,
          })
          .pipe(Effect.orElseSucceed(() => "unknown" as const));
        if (remoteState !== "inactive") {
          return false;
        }
      }
    }

    // Final async SQL guard right before dispatching hard stop.
    if (yield* hasPendingHumanWaitForRun(current)) {
      return false;
    }

    const turnControl = turnControlOpt.value;
    const shouldAbortStop = hasPendingHumanWaitForRun(current);
    let abortedByGuard = false;
    let remoteStopConfirmed: boolean | null = null;
    const tier2EpisodeId = `stall:${current.runId}`;
    const loopCircuitTripped =
      recentStallEpisodesCount + 1 >= thresholds.maxConsecutiveStallEpisodes;
    const clearPrewrittenTier2Episode = sql`
      DELETE FROM orchestration_v2_stall_episodes
      WHERE episode_id = ${tier2EpisodeId}
    `.pipe(Effect.ignore);

    // Pre-write a non-counting hard_stop_pending marker before issuing the interrupt so a crash
    // before interrupt never trips circuit breakers, while a crash after interrupt is promoted
    // to hard_stopped on recovery/reconciliation.
    yield* recordStallEpisode({
      threadId: current.threadId,
      runId: current.runId,
      stallReason,
      stageReached: "hard_stop_pending",
      remoteStopConfirmed: null,
      loopCircuitTripped,
      detail: stallReasonLabel(stallReason),
      now,
    });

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
          shouldAbort: shouldAbortStop,
          onAborted: () => {
            abortedByGuard = true;
          },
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
      if (abortedByGuard || (yield* shouldAbortStop)) {
        yield* clearPrewrittenTier2Episode;
        return false;
      }
      remoteStopConfirmed = confirmed;
      yield* Ref.update(remoteStopConfirmedByRunRef, (map) =>
        new Map(map).set(current.runId, confirmed),
      );
    } else if (turnControl.stopRemoteWorkspace !== undefined) {
      const remoteRoutes = Option.isSome(sessionsOpt) ? sessionsOpt.value.remoteRoutes : undefined;
      const explicitOwnerMatch =
        remoteRoutes instanceof RemoteBinding.RemoteRoutes &&
        remoteRoutes.getStopTargetOwnerRunId(current.threadId) === current.runId;
      if (explicitOwnerMatch) {
        let matchedOwner: boolean | null = null;
        const completed = yield* turnControl
          .stopRemoteWorkspace({
            threadId: current.threadId,
            targetRunId: current.runId,
            routeOwnerRunId: current.runId,
            warnRunId: current.runId,
            strictOwnerMatch: true,
            shouldAbort: shouldAbortStop,
            onAborted: () => {
              abortedByGuard = true;
            },
            onOutcome: (outcome) => {
              matchedOwner = outcome.matchedOwner;
            },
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
        if (abortedByGuard || (yield* shouldAbortStop)) {
          yield* clearPrewrittenTier2Episode;
          return false;
        }
        // Only record remoteStopConfirmed = true when the route owner actually matched.
        if (matchedOwner === true) {
          remoteStopConfirmed = completed;
          yield* Ref.update(remoteStopConfirmedByRunRef, (map) =>
            new Map(map).set(current.runId, completed),
          );
        }
      }
    }

    // Reconcile the pre-written hard_stop_pending marker: promote to hard_stopped if confirmed
    // terminal, delete if confirmed still active, and KEEP pending if getRun failed so the next
    // sweep/recovery reconciliation can promote it once DB reads recover.
    const postStopRunOpt = yield* projections
      .getRun(current.threadId, current.runId)
      .pipe(Effect.option);
    if (Option.isSome(postStopRunOpt)) {
      const postStopRun = postStopRunOpt.value;
      if (
        postStopRun !== undefined &&
        (postStopRun.status === "interrupted" || postStopRun.status === "failed")
      ) {
        const terminalMs = DateTime.toEpochMillis(postStopRun.completedAt ?? now);
        yield* sql`
          UPDATE orchestration_v2_stall_episodes
          SET
            stage_reached = 'hard_stopped',
            remote_stop_confirmed = ${remoteStopConfirmed === null ? null : remoteStopConfirmed ? 1 : 0},
            detected_at_ms = ${terminalMs}
          WHERE episode_id = ${tier2EpisodeId}
        `.pipe(Effect.ignore);
      } else {
        yield* clearPrewrittenTier2Episode;
      }
    }

    return true;
  });

  const releaseStalledProviderSession = Effect.fn(
    "LiveRunWatchdogService.releaseStalledProviderSession",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly providerSessionId: ProviderSessionId | null;
    readonly providerThreadId: ProviderThreadId | null;
    readonly throughRunOrdinal: number;
    readonly detail: string;
  }) {
    if (Option.isNone(sessionsOpt) || input.providerSessionId === null) {
      return;
    }
    const sessions = sessionsOpt.value;
    const providerSessionId = input.providerSessionId;
    const isLive = yield* sessions.isLive(providerSessionId).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () => Effect.succeed(false),
      ),
    );
    if (!isLive) {
      return;
    }

    const detachSession = () =>
      sessions
        .detach({
          providerSessionId,
          threadId: input.threadId,
          detail: input.detail,
        })
        .pipe(
          Effect.timeoutOption(EXTERNAL_ACTION_TIMEOUT),
          Effect.asVoid,
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("orchestration-v2.watchdog.session-detach-failed", {
                threadId: input.threadId,
                runId: input.runId,
                providerSessionId,
                cause: Cause.pretty(cause),
              }),
          ),
          Effect.orElseSucceed(() => undefined),
        );

    const others = yield* sessions
      .otherWorkingThreads({
        providerSessionId,
        threadId: input.threadId,
      })
      .pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("orchestration-v2.watchdog.other-working-threads-failed", {
              threadId: input.threadId,
              runId: input.runId,
              providerSessionId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as([input.threadId] as ReadonlyArray<ThreadId>)),
        ),
      );
    if (others.length > 0) {
      yield* detachSession();
      return;
    }

    const laterRunActive = projections.getThreadRecords(input.threadId, ["runs"]).pipe(
      Effect.map(({ runs }) =>
        runs.some(
          (run) =>
            run.ordinal > input.throughRunOrdinal &&
            (run.status === "preparing" ||
              run.status === "starting" ||
              run.status === "running" ||
              run.status === "waiting"),
        ),
      ),
      Effect.orElseSucceed(() => false),
    );

    const ownProviderThreadIds = input.providerThreadId === null ? [] : [input.providerThreadId];
    // Fork in layerScope so slow OS process-group teardown keeps running past the sweep bound.
    const releaseFiber = yield* sessions
      .releaseUnlessBusy({
        providerSessionId,
        ownProviderThreadIds,
        throughRunOrdinal: input.throughRunOrdinal,
        keepIf: laterRunActive,
        reason: "runtime_error",
        detail: input.detail,
      })
      .pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("orchestration-v2.watchdog.session-release-failed", {
              threadId: input.threadId,
              runId: input.runId,
              providerSessionId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
        ),
        Effect.orElseSucceed(() => false),
        Effect.forkIn(layerScope),
      );

    const releasedOpt = yield* Fiber.join(releaseFiber).pipe(
      Effect.timeoutOption(EXTERNAL_ACTION_TIMEOUT),
    );
    if (Option.isSome(releasedOpt) && !releasedOpt.value && !(yield* laterRunActive)) {
      yield* detachSession();
    }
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

      // Terminalize associated running attempt, root node, and provider turn so no dangling
      // running child records remain after Tier 3 fallback.
      const childRecords = yield* projections
        .getThreadRecords(input.candidate.threadId, ["attempts", "nodes", "providerTurns"], {
          runIds: [storedRun.id],
          ...(storedRun.activeAttemptId === null
            ? {}
            : { providerTurnAttemptIds: [storedRun.activeAttemptId] }),
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("orchestration-v2.watchdog.load-child-records-failed", {
              threadId: input.candidate.threadId,
              runId: storedRun.id,
              cause,
            }),
          ),
          Effect.orElseSucceed(() => null),
        );

      if (childRecords === null) {
        // Defer terminalization rather than committing a failed run with dangling running children.
        return false;
      }

      for (const attempt of childRecords.attempts) {
        if (
          attempt.runId === storedRun.id &&
          (attempt.status === "pending" || attempt.status === "running")
        ) {
          events.push({
            id: EventId.make(`event:watchdog-stalled-attempt:${attempt.id}:${nowMs}`),
            type: "run-attempt.updated",
            threadId: input.candidate.threadId,
            runId: storedRun.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: storedRun.providerInstanceId,
            occurredAt: input.now,
            payload: {
              ...attempt,
              status: "failed",
              completedAt: input.now,
            },
          });
        }
      }
      for (const node of childRecords.nodes) {
        if (
          node.runId === storedRun.id &&
          (node.id === storedRun.rootNodeId || node.rootNodeId === storedRun.rootNodeId) &&
          (node.status === "pending" || node.status === "running" || node.status === "waiting")
        ) {
          events.push({
            id: EventId.make(`event:watchdog-stalled-node:${node.id}:${nowMs}`),
            type: "node.updated",
            threadId: input.candidate.threadId,
            runId: storedRun.id,
            nodeId: node.id,
            providerInstanceId: storedRun.providerInstanceId,
            occurredAt: input.now,
            payload: {
              ...node,
              status: "failed",
              completedAt: input.now,
            },
          });
        }
      }
      for (const turn of childRecords.providerTurns) {
        if (
          turn.runAttemptId !== null &&
          turn.runAttemptId === storedRun.activeAttemptId &&
          (turn.status === "pending" || turn.status === "running")
        ) {
          events.push({
            id: EventId.make(`event:watchdog-stalled-turn:${turn.id}:${nowMs}`),
            type: "provider-turn.updated",
            threadId: input.candidate.threadId,
            runId: storedRun.id,
            nodeId: turn.nodeId,
            providerInstanceId: storedRun.providerInstanceId,
            occurredAt: input.now,
            payload: {
              ...turn,
              status: "failed",
              completedAt: input.now,
            },
          });
        }
      }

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

      // Use EventSink's own transaction boundary via `onlyIf` (never wrap EventSink in an outer
      // sql.withTransaction) so subscribers never observe phantom events on rollback.
      const guardStillCurrentAndNotWaiting = Effect.gen(function* () {
        const currentRun = yield* projections
          .getRun(input.candidate.threadId, storedRun.id)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (
          currentRun === undefined ||
          currentRun.status !== input.candidate.runStatus ||
          currentRun.activeAttemptId !== input.candidate.activeAttemptId
        ) {
          return false;
        }
        return !(yield* hasPendingHumanWaitForRun(input.candidate));
      });

      const committed = yield* eventSink
        .writeWithEffects({
          onlyIf: guardStillCurrentAndNotWaiting,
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

      if (!committed) {
        return false;
      }

      yield* recordStallEpisode({
        threadId: input.candidate.threadId,
        runId: input.candidate.runId,
        stallReason: input.stallReason,
        stageReached: "stalled_terminal",
        remoteStopConfirmed,
        loopCircuitTripped: input.loopCircuitTripped,
        detail,
        now: input.now,
      });

      yield* releaseStalledProviderSession({
        threadId: input.candidate.threadId,
        runId: storedRun.id,
        providerSessionId: input.candidate.providerSessionId,
        providerThreadId: storedRun.providerThreadId ?? input.candidate.providerThreadId,
        throughRunOrdinal: storedRun.ordinal,
        detail,
      });

      return true;
    },
  );

  // Reconcile any watchdog-terminalized failed run whose StallEpisode row was lost to a crash
  // between EventSink commit and recordStallEpisode, preserving the original terminal timestamp.
  const reconcileMissingStallEpisodes = Effect.fn(
    "LiveRunWatchdogService.reconcileMissingStallEpisodes",
  )(function* (now: DateTime.Utc) {
    // Two-phase Tier 2 reconciliation: promote hard_stop_pending episodes whose run actually
    // reached interrupted/failed, and clean up stale ones whose run completed or never stopped.
    yield* sql`
      UPDATE orchestration_v2_stall_episodes
      SET stage_reached = 'hard_stopped'
      WHERE stage_reached = 'hard_stop_pending'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.run_id = orchestration_v2_stall_episodes.run_id
            AND r.status IN ('interrupted', 'failed')
        )
    `.pipe(Effect.ignore);
    yield* sql`
      DELETE FROM orchestration_v2_stall_episodes
      WHERE stage_reached = 'hard_stop_pending'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs r
          WHERE r.run_id = orchestration_v2_stall_episodes.run_id
            AND r.status NOT IN ('interrupted', 'failed')
        )
    `.pipe(Effect.ignore);
    const fallbackNowMs = DateTime.toEpochMillis(now);
    const fallbackCreatedAt = DateTime.formatIso(now);
    const missing = yield* sql<{
      readonly thread_id: string;
      readonly run_id: string;
      readonly detail: string | null;
      readonly terminal_at: string | null;
    }>`
      SELECT ti.thread_id, ti.run_id,
        json_extract(ti.payload_json, '$.failure.message') AS detail,
        COALESCE(r.completed_at, ti.updated_at) AS terminal_at
      FROM orchestration_v2_projection_turn_items ti
      INNER JOIN orchestration_v2_projection_runs r
        ON r.run_id = ti.run_id AND r.status = 'failed'
      LEFT JOIN orchestration_v2_stall_episodes ep
        ON ep.run_id = ti.run_id
      WHERE ti.type = 'error'
        AND ti.status = 'failed'
        AND json_valid(ti.payload_json)
        AND json_extract(ti.payload_json, '$.failure.code') = 'stalled_terminal'
        AND ep.run_id IS NULL
      LIMIT 32
    `.pipe(
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly thread_id: string;
            readonly run_id: string;
            readonly detail: string | null;
            readonly terminal_at: string | null;
          }>,
      ),
    );
    for (const row of missing) {
      const threadId = ThreadId.make(row.thread_id);
      const runId = RunId.make(row.run_id);
      const parsedTerminalMs = row.terminal_at === null ? Number.NaN : Date.parse(row.terminal_at);
      const detectedAtMs = Number.isFinite(parsedTerminalMs) ? parsedTerminalMs : fallbackNowMs;
      const createdAt = Number.isFinite(parsedTerminalMs)
        ? DateTime.formatIso(DateTime.makeUnsafe(detectedAtMs))
        : fallbackCreatedAt;
      const recent = yield* countRecentStallEpisodes(threadId, detectedAtMs).pipe(
        Effect.orElseSucceed(() => 0),
      );
      yield* sql`
        INSERT OR IGNORE INTO orchestration_v2_stall_episodes (
          episode_id, thread_id, run_id, stall_reason, stage_reached,
          remote_stop_confirmed, loop_circuit_tripped, detail, detected_at_ms, created_at, resolved_at
        ) VALUES (
          ${`stall:${runId}`}, ${threadId}, ${runId}, 'idle_timeout', 'stalled_terminal',
          NULL, ${recent + 1 >= thresholds.maxConsecutiveStallEpisodes ? 1 : 0},
          ${row.detail ?? "Run stalled (reconciled)."}, ${detectedAtMs}, ${createdAt}, NULL
        )
      `.pipe(Effect.orElseSucceed(() => undefined));
    }
  });

  const sweep = Effect.fn("LiveRunWatchdogService.sweep", { attributes: routineSpan })(
    function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      yield* reconcileMissingStallEpisodes(now);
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
            attemptStartedAtMs: candidate.attemptStartedAtMs,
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
          case "soft_probe": {
            const sent = yield* sendSoftProbe(candidate);
            if (sent) {
              softProbesSent += 1;
            } else if (previousState !== undefined) {
              stateToPersist = previousState;
            }
            break;
          }
          case "hard_stop": {
            const stopped = yield* executeHardStop({
              candidate,
              stallReason: decision.action.stallReason,
              trackState: decision.nextState,
              recentStallEpisodesCount,
              now,
            });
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
