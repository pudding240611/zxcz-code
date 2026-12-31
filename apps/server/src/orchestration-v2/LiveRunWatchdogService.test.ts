import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as EventSink from "./EventSink.ts";
import * as LiveRunWatchdogService from "./LiveRunWatchdogService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import {
  DEFAULT_RUN_WATCHDOG_THRESHOLDS,
  type RemoteJobProbeState,
  type RunWatchdogThresholds,
  type UpstreamPoolHealth,
} from "./RunWatchdogPolicy.ts";

const TEST_THRESHOLDS: RunWatchdogThresholds = {
  ...DEFAULT_RUN_WATCHDOG_THRESHOLDS,
  startupTimeoutMs: 60_000,
  idleTimeoutMs: 120_000,
  maxRuntimeMs: 600_000,
  softProbeGraceMs: 30_000,
  hardStopGraceMs: 15_000,
  remoteJobLeaseStepMs: 60_000,
  remoteJobMaxHoldMs: 120_000,
  maxConsecutiveStallEpisodes: 3,
  stallEpisodeWindowMs: 600_000,
};

const BASE_TIME_ISO = "2026-10-05T12:00:00.000Z";

function seedRunningThread(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly startedAtIso: string;
  readonly withFirstProgress?: boolean;
  readonly pendingRuntimeRequestId?: RuntimeRequestId;
  readonly omitAttemptProviderTurnId?: boolean;
}) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const nodeId = NodeId.make(`node:${input.runId}`);
    const providerInstanceId = ProviderInstanceId.make("codex");
    const threadPayload = JSON.stringify({
      id: input.threadId,
      projectId: "project-watchdog",
      createdBy: "user",
      creationSource: "web",
      title: "Watchdog test thread",
      providerInstanceId,
      modelSelection: {
        provider: "codex",
        providerInstanceId,
        model: "gpt-6.2-sol",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: input.providerThreadId,
      forkedFrom: null,
      createdAt: input.startedAtIso,
      updatedAt: input.startedAtIso,
      archivedAt: null,
      deletedAt: null,
      lineage: {
        parentThreadId: null,
        rootThreadId: input.threadId,
        relationshipToParent: null,
      },
    });
    const runPayload = JSON.stringify({
      id: input.runId,
      threadId: input.threadId,
      ordinal: 1,
      status: "running",
      providerInstanceId,
      modelSelection: {
        provider: "codex",
        providerInstanceId,
        model: "gpt-6.2-sol",
      },
      rootNodeId: nodeId,
      userMessageId: `msg:${input.runId}`,
      providerThreadId: input.providerThreadId,
      activeAttemptId: input.attemptId,
      requestedAt: input.startedAtIso,
      startedAt: input.startedAtIso,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    });
    const storedAttemptProviderTurnId =
      input.omitAttemptProviderTurnId === true ? null : input.providerTurnId;
    const attemptPayload = JSON.stringify({
      id: input.attemptId,
      runId: input.runId,
      attemptOrdinal: 1,
      rootNodeId: nodeId,
      providerInstanceId,
      providerThreadId: input.providerThreadId,
      providerTurnId: storedAttemptProviderTurnId,
      reason: "initial",
      status: "running",
      startedAt: input.startedAtIso,
      completedAt: null,
    });
    const providerThreadPayload = JSON.stringify({
      id: input.providerThreadId,
      appThreadId: input.threadId,
      ownerNodeId: nodeId,
      driver: "codex",
      providerInstanceId,
      providerSessionId: input.providerSessionId,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: input.startedAtIso,
      updatedAt: input.startedAtIso,
    });

    yield* sql`
      INSERT OR REPLACE INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${input.threadId}, 'project-watchdog', 'Watchdog test thread', 'codex', 'full-access', 'default',
        ${input.providerThreadId}, ${input.startedAtIso}, ${input.startedAtIso}, NULL, NULL, ${threadPayload}
      )
    `;
    yield* sql`
      INSERT OR REPLACE INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
      ) VALUES (
        ${input.runId}, ${input.threadId}, 1, 'codex', ${input.providerThreadId}, 'running',
        ${input.startedAtIso}, NULL, ${runPayload}
      )
    `;
    yield* sql`
      INSERT OR REPLACE INTO orchestration_v2_projection_run_attempts (
        attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
        provider_thread_id, provider_turn_id, status, payload_json
      ) VALUES (
        ${input.attemptId}, ${input.threadId}, ${input.runId}, 1, ${nodeId}, 'codex',
        ${input.providerThreadId}, ${storedAttemptProviderTurnId}, 'running', ${attemptPayload}
      )
    `;
    yield* sql`
      INSERT OR REPLACE INTO orchestration_v2_projection_nodes (
        node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status,
        provider_thread_id, provider_turn_id, runtime_request_id, checkpoint_scope_id,
        started_at, completed_at, payload_json
      ) VALUES (
        ${nodeId}, ${input.threadId}, ${input.runId}, NULL, ${nodeId}, 'root_turn', 'running',
        ${input.providerThreadId}, ${input.providerTurnId}, NULL, NULL,
        ${input.startedAtIso}, NULL,
        ${JSON.stringify({
          id: nodeId,
          threadId: input.threadId,
          runId: input.runId,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: true,
          providerThreadId: input.providerThreadId,
          providerTurnId: input.providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: input.startedAtIso,
          completedAt: null,
        })}
      )
    `;
    yield* sql`
      INSERT OR REPLACE INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, owner_node_id, provider, provider_session_id,
        status, first_run_ordinal, last_run_ordinal, updated_at, payload_json
      ) VALUES (
        ${input.providerThreadId}, ${input.threadId}, ${nodeId}, 'codex', ${input.providerSessionId},
        'active', 1, 1, ${input.startedAtIso}, ${providerThreadPayload}
      )
    `;

    if (input.withFirstProgress !== false) {
      const turnPayload = JSON.stringify({
        id: input.providerTurnId,
        providerThreadId: input.providerThreadId,
        nodeId,
        runAttemptId: input.attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: input.startedAtIso,
        completedAt: null,
      });
      yield* sql`
        INSERT OR REPLACE INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id,
          ordinal, status, started_at, completed_at, payload_json
        ) VALUES (
          ${input.providerTurnId}, ${input.threadId}, ${input.providerThreadId}, ${nodeId}, ${input.attemptId},
          1, 'running', ${input.startedAtIso}, NULL, ${turnPayload}
        )
      `;
    }

    if (input.pendingRuntimeRequestId !== undefined) {
      yield* sql`
        INSERT OR REPLACE INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
          created_at, resolved_at, payload_json
        ) VALUES (
          ${input.pendingRuntimeRequestId}, ${input.threadId}, ${nodeId}, ${input.providerTurnId},
          'approval', 'pending', ${input.startedAtIso}, NULL, '{}'
        )
      `;
    }
  });
}

describe("LiveRunWatchdogService", () => {
  it.effect(
    "escalates stalled run through in-place soft_probe -> hard_stop -> stalled_terminal using TestClock",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();

        const threadId = ThreadId.make("thread-wd-1");
        const runId = RunId.make("run-wd-1");
        const attemptId = RunAttemptId.make("attempt-wd-1");
        const providerSessionId = ProviderSessionId.make("ps-wd-1");
        const providerThreadId = ProviderThreadId.make("pt-wd-1");
        const providerTurnId = ProviderTurnId.make("pturn-wd-1");

        yield* seedRunningThread({
          threadId,
          runId,
          attemptId,
          providerSessionId,
          providerThreadId,
          providerTurnId,
          startedAtIso: BASE_TIME_ISO,
        });

        const steeredMessages = yield* Ref.make<Array<string>>([]);
        const hardStops = yield* Ref.make<
          Array<{ readonly turnId: string; readonly ownerRunId: string }>
        >([]);
        const writtenEventTypes = yield* Ref.make<Array<string>>([]);

        const watchdogLayer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: (input) =>
                Effect.gen(function* () {
                  const allowed = input.onlyIf === undefined ? true : yield* input.onlyIf;
                  if (!allowed) return [];
                  yield* Ref.update(writtenEventTypes, (curr) => [
                    ...curr,
                    ...input.events.map((event) => event.type),
                  ]);
                  return input.events.map((event) => ({ sequence: 1, event })) as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: (sessionId) =>
                sessionId === providerSessionId
                  ? Effect.succeedSome({
                      steerTurn: (input: { readonly message: { readonly messageId: string } }) =>
                        Ref.update(steeredMessages, (curr) => [
                          ...curr,
                          String(input.message.messageId),
                        ]),
                    } as never)
                  : Effect.succeedNone,
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: (input) =>
                Ref.update(hardStops, (curr) => [
                  ...curr,
                  {
                    turnId: String(input.providerTurnId),
                    ownerRunId: String(input.routeOwnerRunId ?? ""),
                  },
                ]),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;

          yield* TestClock.adjust("60 seconds");
          const s0 = yield* watchdog.sweep;
          assert.strictEqual(s0.scannedRuns, 1);
          assert.strictEqual(s0.softProbesSent, 0);

          // At 120s: in-place steer soft_probe dispatched without opening a new turn.
          yield* TestClock.adjust("60 seconds");
          const s1 = yield* watchdog.sweep;
          assert.strictEqual(s1.softProbesSent, 1);
          assert.deepStrictEqual(yield* Ref.get(steeredMessages), [`watchdog-soft-probe:${runId}`]);

          // At 150s (+30s softProbeGraceMs): hard_stop with routeOwnerRunId.
          yield* TestClock.adjust("30 seconds");
          const s2 = yield* watchdog.sweep;
          assert.strictEqual(s2.hardStopsSent, 1);
          assert.deepStrictEqual(yield* Ref.get(hardStops), [
            { turnId: providerTurnId, ownerRunId: runId },
          ]);

          // At 165s (+15s hardStopGraceMs): stalled_terminal recorded and child records closed.
          yield* TestClock.adjust("15 seconds");
          const s3 = yield* watchdog.sweep;
          assert.strictEqual(s3.stalledTerminalized, 1);
          assert.deepStrictEqual(yield* Ref.get(writtenEventTypes), [
            "turn-item.updated",
            "run-attempt.updated",
            "node.updated",
            "provider-turn.updated",
            "run.updated",
          ]);

          const episodes = yield* watchdog.listStallEpisodes(threadId, { unresolvedOnly: true });
          assert.strictEqual(episodes.length, 1);
          assert.strictEqual(episodes[0]?.runId, runId);
          assert.strictEqual(episodes[0]?.stallReason, "idle_timeout");
          assert.strictEqual(episodes[0]?.remoteStopConfirmed, true);
          assert.strictEqual(episodes[0]?.loopCircuitTripped, false);

          yield* watchdog.resolveStallEpisode(episodes[0]!.episodeId);
          const unresolvedAfter = yield* watchdog.listStallEpisodes(threadId, {
            unresolvedOnly: true,
          });
          assert.strictEqual(unresolvedAfter.length, 0);
        }).pipe(Effect.provide(watchdogLayer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "does not record StallEpisode or mark stalled_terminal when conditional event write is rejected",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();

        const threadId = ThreadId.make("thread-wd-race");
        const runId = RunId.make("run-wd-race");
        yield* seedRunningThread({
          threadId,
          runId,
          attemptId: RunAttemptId.make("attempt-wd-race"),
          providerSessionId: ProviderSessionId.make("ps-wd-race"),
          providerThreadId: ProviderThreadId.make("pt-wd-race"),
          providerTurnId: ProviderTurnId.make("pturn-wd-race"),
          startedAtIso: BASE_TIME_ISO,
        });

        const watchdogLayer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: () => Effect.void,
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("120 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("30 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("15 seconds");
          const s3 = yield* watchdog.sweep;
          assert.strictEqual(s3.stalledTerminalized, 0);
          assert.strictEqual((yield* watchdog.listStallEpisodes(threadId)).length, 0);
        }).pipe(Effect.provide(watchdogLayer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "pauses timers on awaiting_human, extends bounded remote lease, and pauses hard_stop on WL4",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();

        const sql = yield* SqlClient.SqlClient;
        const threadHuman = ThreadId.make("thread-wd-human");
        const runHuman = RunId.make("run-wd-human");
        const threadRemote = ThreadId.make("thread-wd-remote");
        const runRemote = RunId.make("run-wd-remote");

        yield* seedRunningThread({
          threadId: threadHuman,
          runId: runHuman,
          attemptId: RunAttemptId.make("attempt-wd-human"),
          providerSessionId: ProviderSessionId.make("ps-wd-human"),
          providerThreadId: ProviderThreadId.make("pt-wd-human"),
          providerTurnId: ProviderTurnId.make("pturn-wd-human"),
          startedAtIso: BASE_TIME_ISO,
          pendingRuntimeRequestId: RuntimeRequestId.make("req-wd-human"),
        });

        yield* seedRunningThread({
          threadId: threadRemote,
          runId: runRemote,
          attemptId: RunAttemptId.make("attempt-wd-remote"),
          providerSessionId: ProviderSessionId.make("ps-wd-remote"),
          providerThreadId: ProviderThreadId.make("pt-wd-remote"),
          providerTurnId: ProviderTurnId.make("pturn-wd-remote"),
          startedAtIso: BASE_TIME_ISO,
        });

        const remoteStateRef = yield* Ref.make<RemoteJobProbeState>("active");
        const upstreamHealthRef = yield* Ref.make<UpstreamPoolHealth>("degraded_wl4");
        const hardStops = yield* Ref.make(0);

        const watchdogLayer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: (input) =>
                Effect.succeed(input.events.map((event) => ({ sequence: 1, event })) as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: () => Ref.update(hardStops, (n) => n + 1),
            }),
          ),
          Layer.provide(
            Layer.succeed(LiveRunWatchdogService.RemoteActiveJobProbe, {
              getRemoteJobState: ({ threadId }) =>
                threadId === threadRemote ? Ref.get(remoteStateRef) : Effect.succeed("inactive"),
            }),
          ),
          Layer.provide(
            Layer.succeed(LiveRunWatchdogService.UpstreamHealthProbe, {
              getPoolHealth: () => Ref.get(upstreamHealthRef),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;

          yield* TestClock.adjust("120 seconds");
          const s1 = yield* watchdog.sweep;
          assert.strictEqual(s1.pausedByAwaitingHuman, 1);
          assert.strictEqual(s1.extendedRemoteHolds, 1);
          assert.strictEqual(s1.softProbesSent, 0);

          yield* Ref.set(remoteStateRef, "inactive");
          yield* TestClock.adjust("60 seconds");
          const s2 = yield* watchdog.sweep;
          assert.strictEqual(s2.pausedByAwaitingHuman, 1);
          assert.strictEqual(s2.softProbesSent, 1);

          yield* TestClock.adjust("30 seconds");
          const s3 = yield* watchdog.sweep;
          assert.strictEqual(s3.pausedByUpstreamWl4, 1);
          assert.strictEqual(s3.hardStopsSent, 0);
          assert.strictEqual(yield* Ref.get(hardStops), 0);

          yield* Ref.set(upstreamHealthRef, "healthy");
          const s4 = yield* watchdog.sweep;
          assert.strictEqual(s4.hardStopsSent, 1);
          assert.strictEqual(yield* Ref.get(hardStops), 1);

          assert.strictEqual((yield* watchdog.listStallEpisodes(threadHuman)).length, 0);

          yield* sql`
            UPDATE orchestration_v2_projection_runtime_requests
            SET status = 'resolved'
            WHERE thread_id = ${threadHuman}
          `;
          const s5 = yield* watchdog.sweep;
          assert.strictEqual(s5.pausedByAwaitingHuman, 0);
          assert.strictEqual(s5.softProbesSent, 0);
        }).pipe(Effect.provide(watchdogLayer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("persists StallEpisodes across service restarts and trips loop circuit breaker", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
      yield* runMigrations();

      const threadId = ThreadId.make("thread-wd-loop");
      const baseLayer = Layer.mergeAll(
        ProjectionStore.layer,
        Layer.mock(EventSink.EventSinkV2)({
          writeWithEffects: (input) =>
            Effect.succeed(input.events.map((event) => ({ sequence: 1, event })) as never),
        }),
        Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
          interruptAndAwaitTerminal: () => Effect.void,
        }),
      );

      for (let i = 1; i <= 3; i += 1) {
        const now = yield* DateTime.now;
        const startedIso = DateTime.formatIso(now);
        const runId = RunId.make(`run-wd-loop-${i}`);
        yield* seedRunningThread({
          threadId,
          runId,
          attemptId: RunAttemptId.make(`attempt-wd-loop-${i}`),
          providerSessionId: ProviderSessionId.make(`ps-wd-loop-${i}`),
          providerThreadId: ProviderThreadId.make(`pt-wd-loop-${i}`),
          providerTurnId: ProviderTurnId.make(`pturn-wd-loop-${i}`),
          startedAtIso: startedIso,
        });

        const freshWatchdogLayer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(baseLayer),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("120 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("30 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("15 seconds");
          const finalSweep = yield* watchdog.sweep;
          assert.strictEqual(finalSweep.stalledTerminalized, 1);
          assert.strictEqual(yield* watchdog.isLoopCircuitTripped(threadId), i >= 3);
        }).pipe(Effect.provide(freshWatchdogLayer));
      }

      const verifyLayer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
        Layer.provide(baseLayer),
      );
      yield* Effect.gen(function* () {
        const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
        const episodes = yield* watchdog.listStallEpisodes(threadId);
        assert.strictEqual(episodes.length, 3);
        assert.strictEqual(episodes[0]?.loopCircuitTripped, true);
        assert.strictEqual(yield* watchdog.isLoopCircuitTripped(threadId), true);
      }).pipe(Effect.provide(verifyLayer));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "SQL upstream health probe aggregates per account_key even with expired model rows present",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse(BASE_TIME_ISO);
        yield* TestClock.setTime(nowMs);
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        // Account-level open circuit under scope='*' with non-empty failed_models_json +
        // expired model-level row on the same account_key.
        yield* sql`
          INSERT INTO quota_account_health (
            entity_key, scope, instance_id, account_key, account_kind, failed_models_json,
            failed_at_ms, cooldown_until_ms, consecutive_failures, failure_kind,
            circuit_state, circuit_failure_count, circuit_opened_at_ms, circuit_half_open_until_ms, updated_at_ms
          ) VALUES (
            'acct-1:account', '*', 'codex', 'acct-1', 'oauth', '["gpt-6.2-sol"]',
            ${nowMs}, ${nowMs + 60_000}, 3, 'quota',
            'open', 3, ${nowMs}, ${nowMs + 60_000}, ${nowMs}
          )
        `;
        yield* sql`
          INSERT INTO quota_account_health (
            entity_key, scope, instance_id, account_key, account_kind, failed_models_json,
            failed_at_ms, cooldown_until_ms, consecutive_failures, failure_kind,
            circuit_state, circuit_failure_count, updated_at_ms
          ) VALUES (
            'acct-1:model', 'default', 'codex', 'acct-1', 'oauth', '["gpt-6.2-sol"]',
            ${nowMs - 120_000}, ${nowMs - 60_000}, 1, 'quota',
            'closed', 0, ${nowMs - 60_000}
          )
        `;

        const health = yield* Effect.gen(function* () {
          const probe = yield* LiveRunWatchdogService.UpstreamHealthProbe;
          return yield* probe.getPoolHealth({
            threadId: ThreadId.make("thread-wl4"),
            runId: RunId.make("run-wl4"),
            providerInstanceId: ProviderInstanceId.make("codex"),
          });
        }).pipe(Effect.provide(LiveRunWatchdogService.layerUpstreamHealthProbeFromSql));

        assert.strictEqual(health, "degraded_wl4");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "records StallEpisode when Tier 2 hard_stop successfully interrupts a stalled run and aborts Tier 3 if approval arrives before commit",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const threadId = ThreadId.make("thread-wd-tier2-ep");
        const runId = RunId.make("run-wd-tier2-ep");
        yield* seedRunningThread({
          threadId,
          runId,
          attemptId: RunAttemptId.make("attempt-wd-tier2-ep"),
          providerSessionId: ProviderSessionId.make("ps-wd-tier2-ep"),
          providerThreadId: ProviderThreadId.make("pt-wd-tier2-ep"),
          providerTurnId: ProviderTurnId.make("pturn-wd-tier2-ep"),
          startedAtIso: BASE_TIME_ISO,
        });

        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: () =>
                sql`
                  UPDATE orchestration_v2_projection_runs
                  SET status = 'interrupted',
                      payload_json = json_set(payload_json, '$.status', 'interrupted')
                  WHERE run_id = ${runId}
                `.pipe(Effect.orDie, Effect.asVoid),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("120 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("30 seconds");
          const s2 = yield* watchdog.sweep;
          assert.strictEqual(s2.hardStopsSent, 1);

          const episodes = yield* watchdog.listStallEpisodes(threadId);
          assert.strictEqual(episodes.length, 1);
          assert.strictEqual(episodes[0]?.stageReached, "hard_stopped");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "aborts Tier 3 commit via EventSink onlyIf guard when approval arrives concurrently",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const threadId = ThreadId.make("thread-wd-late-approval");
        const runId = RunId.make("run-wd-late-approval");
        const providerTurnId = ProviderTurnId.make("pturn-wd-late-approval");
        yield* seedRunningThread({
          threadId,
          runId,
          attemptId: RunAttemptId.make("attempt-wd-late-approval"),
          providerSessionId: ProviderSessionId.make("ps-wd-late-approval"),
          providerThreadId: ProviderThreadId.make("pt-wd-late-approval"),
          providerTurnId,
          startedAtIso: BASE_TIME_ISO,
        });

        const publishedCount = yield* Ref.make(0);
        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: (input) =>
                Effect.gen(function* () {
                  // Inject a late-arriving approval right before EventSink evaluates onlyIf.
                  yield* sql`
                  INSERT OR REPLACE INTO orchestration_v2_projection_runtime_requests (
                    runtime_request_id, thread_id, node_id, provider_turn_id, kind, status,
                    created_at, resolved_at, payload_json
                  ) VALUES (
                    'req-late-1', ${threadId}, ${NodeId.make(`node:${runId}`)}, ${providerTurnId},
                    'command_execution', 'pending', ${BASE_TIME_ISO}, NULL, '{}'
                  )
                `.pipe(Effect.orDie);
                  const allowed = input.onlyIf === undefined ? true : yield* input.onlyIf;
                  if (!allowed) return [];
                  yield* Ref.update(publishedCount, (n) => n + input.events.length);
                  return input.events.map((event) => ({ sequence: 1, event })) as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: () => Effect.void,
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("120 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("30 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("15 seconds");
          const s3 = yield* watchdog.sweep;
          assert.strictEqual(s3.stalledTerminalized, 0);
          assert.strictEqual(yield* Ref.get(publishedCount), 0);
          assert.strictEqual((yield* watchdog.listStallEpisodes(threadId)).length, 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "treats half_open probe lease as WL4 degraded and skips Tier 2 when onAborted fires",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse(BASE_TIME_ISO);
        yield* TestClock.setTime(nowMs);
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        yield* sql`
          INSERT INTO quota_account_health (
            entity_key, scope, instance_id, account_key, account_kind, failed_models_json,
            failed_at_ms, cooldown_until_ms, consecutive_failures, failure_kind,
            circuit_state, circuit_failure_count, circuit_opened_at_ms, circuit_half_open_until_ms, updated_at_ms
          ) VALUES (
            'acct-ho:account', '*', 'codex', 'acct-ho', 'oauth', NULL,
            ${nowMs - 60_000}, ${nowMs - 1_000}, 2, 'quota',
            'half_open', 2, ${nowMs - 60_000}, ${nowMs + 30_000}, ${nowMs}
          )
        `;

        const halfOpenHealth = yield* Effect.gen(function* () {
          const probe = yield* LiveRunWatchdogService.UpstreamHealthProbe;
          return yield* probe.getPoolHealth({
            threadId: ThreadId.make("thread-ho"),
            runId: RunId.make("run-ho"),
            providerInstanceId: ProviderInstanceId.make("codex"),
          });
        }).pipe(Effect.provide(LiveRunWatchdogService.layerUpstreamHealthProbeFromSql));
        assert.strictEqual(halfOpenHealth, "degraded_wl4");

        // Cross-instance shared account_key with ZERO rows for codex-b in quota_account_health,
        // resolved through production ProviderRegistry -> QuotaRoutingService.resolveProviderAccountIdentity.
        yield* sql`
          INSERT INTO quota_account_health (
            entity_key, scope, instance_id, account_key, account_kind, failed_models_json,
            failed_at_ms, cooldown_until_ms, consecutive_failures, failure_kind,
            circuit_state, circuit_failure_count, circuit_opened_at_ms, circuit_half_open_until_ms, updated_at_ms
          ) VALUES (
            'codex:email:shared@example.com::account', '*', 'codex', 'codex:email:shared@example.com:', 'oauth', NULL,
            ${nowMs - 60_000}, ${nowMs - 1_000}, 2, 'quota',
            'half_open', 2, ${nowMs - 60_000}, ${nowMs + 30_000}, ${nowMs}
          )
        `;
        const sharedAccountHealth = yield* Effect.gen(function* () {
          const probe = yield* LiveRunWatchdogService.UpstreamHealthProbe;
          return yield* probe.getPoolHealth({
            threadId: ThreadId.make("thread-ho-shared"),
            runId: RunId.make("run-ho-shared"),
            providerInstanceId: ProviderInstanceId.make("codex-b"),
          });
        }).pipe(
          Effect.provide(
            LiveRunWatchdogService.layerUpstreamHealthProbeFromSql.pipe(
              Layer.provide(
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Effect.succeed([
                    {
                      instanceId: ProviderInstanceId.make("codex-b"),
                      driver: "codex",
                      quotaMode: "account",
                      auth: { email: "shared@example.com" },
                    } as never,
                  ]),
                }),
              ),
            ),
          ),
        );
        assert.strictEqual(sharedAccountHealth, "degraded_wl4");

        // Verify Tier 2 onAborted skips hard stop and does not advance to Tier 3.
        const threadId = ThreadId.make("thread-wd-tier2-abort");
        const runId = RunId.make("run-wd-tier2-abort");
        yield* seedRunningThread({
          threadId,
          runId,
          attemptId: RunAttemptId.make("attempt-wd-tier2-abort"),
          providerSessionId: ProviderSessionId.make("ps-wd-tier2-abort"),
          providerThreadId: ProviderThreadId.make("pt-wd-tier2-abort"),
          providerTurnId: ProviderTurnId.make("pturn-wd-tier2-abort"),
          startedAtIso: BASE_TIME_ISO,
        });

        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: (input) =>
                Effect.sync(() => {
                  input.onAborted?.();
                }),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("120 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("30 seconds");
          const s2 = yield* watchdog.sweep;
          assert.strictEqual(s2.hardStopsSent, 0);
          yield* TestClock.adjust("15 seconds");
          const s3 = yield* watchdog.sweep;
          assert.strictEqual(s3.stalledTerminalized, 0);
          assert.strictEqual((yield* watchdog.listStallEpisodes(threadId)).length, 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "executes Tier 2 hard stop cleanly when async shouldAbort yields (simulating async SQLite worker)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();
        const threadId = ThreadId.make("thread-wd-async-abort");
        const runId = RunId.make("run-wd-async-abort");
        yield* seedRunningThread({
          threadId,
          runId,
          attemptId: RunAttemptId.make("attempt-wd-async-abort"),
          providerSessionId: ProviderSessionId.make("ps-wd-async-abort"),
          providerThreadId: ProviderThreadId.make("pt-wd-async-abort"),
          providerTurnId: ProviderTurnId.make("pturn-wd-async-abort"),
          startedAtIso: BASE_TIME_ISO,
        });

        const abortedRef = yield* Ref.make(false);
        const interruptedRef = yield* Ref.make(false);
        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: (input) =>
                Effect.gen(function* () {
                  // Simulate async SQLite worker yield inside shouldAbort.
                  const aborted = yield* Effect.yieldNow.pipe(
                    Effect.andThen(input.shouldAbort ?? Effect.succeed(false)),
                  );
                  if (aborted) {
                    yield* Ref.set(abortedRef, true);
                    input.onAborted?.();
                    return;
                  }
                  yield* Ref.set(interruptedRef, true);
                }),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("120 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("30 seconds");
          const s2 = yield* watchdog.sweep;
          assert.strictEqual(s2.hardStopsSent, 1);
          assert.isFalse(yield* Ref.get(abortedRef));
          assert.isTrue(yield* Ref.get(interruptedRef));
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "reconciles two-phase hard_stop_pending episodes (promotes interrupted, cleans up non-interrupted) and tracks sync human waits",
    () =>
      Effect.gen(function* () {
        const nowMs = Date.parse(BASE_TIME_ISO);
        yield* TestClock.setTime(nowMs);
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const tInterrupted = ThreadId.make("thread-wd-2phase-int");
        const rInterrupted = RunId.make("run-wd-2phase-int");
        const tCompleted = ThreadId.make("thread-wd-2phase-done");
        const rCompleted = RunId.make("run-wd-2phase-done");
        yield* seedRunningThread({
          threadId: tInterrupted,
          runId: rInterrupted,
          attemptId: RunAttemptId.make("att-2phase-int"),
          providerSessionId: ProviderSessionId.make("ps-2phase-int"),
          providerThreadId: ProviderThreadId.make("pt-2phase-int"),
          providerTurnId: ProviderTurnId.make("pturn-2phase-int"),
          startedAtIso: BASE_TIME_ISO,
        });
        yield* seedRunningThread({
          threadId: tCompleted,
          runId: rCompleted,
          attemptId: RunAttemptId.make("att-2phase-done"),
          providerSessionId: ProviderSessionId.make("ps-2phase-done"),
          providerThreadId: ProviderThreadId.make("pt-2phase-done"),
          providerTurnId: ProviderTurnId.make("pturn-2phase-done"),
          startedAtIso: BASE_TIME_ISO,
        });
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted' WHERE run_id = ${rInterrupted}`;
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = ${rCompleted}`;
        yield* sql`
          INSERT INTO orchestration_v2_stall_episodes (
            episode_id, thread_id, run_id, stall_reason, stage_reached,
            remote_stop_confirmed, loop_circuit_tripped, detail, detected_at_ms, created_at, resolved_at
          ) VALUES
            ('stall:run-wd-2phase-int', ${tInterrupted}, ${rInterrupted}, 'idle_timeout', 'hard_stop_pending', NULL, 0, 'pending', ${nowMs}, ${BASE_TIME_ISO}, NULL),
            ('stall:run-wd-2phase-done', ${tCompleted}, ${rCompleted}, 'idle_timeout', 'hard_stop_pending', NULL, 0, 'pending', ${nowMs}, ${BASE_TIME_ISO}, NULL)
        `;

        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: () => Effect.succeed([]),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* watchdog.sweep;
          const intEpisodes = yield* watchdog.listStallEpisodes(tInterrupted);
          const doneEpisodes = yield* watchdog.listStallEpisodes(tCompleted);
          assert.strictEqual(intEpisodes.length, 1);
          assert.strictEqual(intEpisodes[0]?.stageReached, "hard_stopped");
          assert.strictEqual(doneEpisodes.length, 0);
        }).pipe(Effect.provide(layer));

        // Zero-I/O sync human-wait tracker toggles synchronously without SQLite worker calls.
        const syncThreadId = ThreadId.make("thread-wd-sync-wait");
        assert.isFalse(ProjectionStore.hasLiveHumanWaitSync(syncThreadId));
        ProjectionStore.markLiveHumanWaitSync(syncThreadId, "rr:sync-1");
        assert.isTrue(ProjectionStore.hasLiveHumanWaitSync(syncThreadId));
        ProjectionStore.clearLiveHumanWaitSync(syncThreadId, "rr:sync-1");
        assert.isFalse(ProjectionStore.hasLiveHumanWaitSync(syncThreadId));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "releases a dedicated stalled provider session on Tier 3 terminalization and falls back to detach if shared",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();

        const threadDedicated = ThreadId.make("thread-wd-release-dedicated");
        const runDedicated = RunId.make("run-wd-release-dedicated");
        const sessionDedicated = ProviderSessionId.make("ps-wd-release-dedicated");
        const pThreadDedicated = ProviderThreadId.make("pt-wd-release-dedicated");

        const threadShared = ThreadId.make("thread-wd-release-shared");
        const runShared = RunId.make("run-wd-release-shared");
        const sessionShared = ProviderSessionId.make("ps-wd-release-shared");
        const pThreadShared = ProviderThreadId.make("pt-wd-release-shared");

        const threadBusyFallback = ThreadId.make("thread-wd-release-busy");
        const runBusyFallback = RunId.make("run-wd-release-busy");
        const sessionBusyFallback = ProviderSessionId.make("ps-wd-release-busy");
        const pThreadBusyFallback = ProviderThreadId.make("pt-wd-release-busy");

        yield* seedRunningThread({
          threadId: threadDedicated,
          runId: runDedicated,
          attemptId: RunAttemptId.make("att-wd-release-dedicated"),
          providerSessionId: sessionDedicated,
          providerThreadId: pThreadDedicated,
          providerTurnId: ProviderTurnId.make("pturn-wd-release-dedicated"),
          startedAtIso: BASE_TIME_ISO,
        });
        yield* seedRunningThread({
          threadId: threadShared,
          runId: runShared,
          attemptId: RunAttemptId.make("att-wd-release-shared"),
          providerSessionId: sessionShared,
          providerThreadId: pThreadShared,
          providerTurnId: ProviderTurnId.make("pturn-wd-release-shared"),
          startedAtIso: BASE_TIME_ISO,
        });
        yield* seedRunningThread({
          threadId: threadBusyFallback,
          runId: runBusyFallback,
          attemptId: RunAttemptId.make("att-wd-release-busy"),
          providerSessionId: sessionBusyFallback,
          providerThreadId: pThreadBusyFallback,
          providerTurnId: ProviderTurnId.make("pturn-wd-release-busy"),
          startedAtIso: BASE_TIME_ISO,
        });

        const releasedCalls = yield* Ref.make<
          Array<{
            readonly providerSessionId: ProviderSessionId;
            readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
            readonly throughRunOrdinal: number;
            readonly reason: string;
          }>
        >([]);
        const detachedCalls = yield* Ref.make<
          Array<{
            readonly providerSessionId: ProviderSessionId;
            readonly threadId: ThreadId;
          }>
        >([]);

        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: (input) =>
                Effect.gen(function* () {
                  const allowed = input.onlyIf === undefined ? true : yield* input.onlyIf;
                  if (!allowed) return [];
                  return input.events.map((event) => ({ sequence: 1, event })) as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () => Effect.succeedNone,
              isLive: () => Effect.succeed(true),
              otherWorkingThreads: ({ providerSessionId }) =>
                providerSessionId === sessionShared
                  ? Effect.succeed([ThreadId.make("thread-wd-sibling")])
                  : Effect.succeed([]),
              releaseUnlessBusy: (input) =>
                Ref.update(releasedCalls, (curr) => [
                  ...curr,
                  {
                    providerSessionId: input.providerSessionId,
                    ownProviderThreadIds: input.ownProviderThreadIds,
                    throughRunOrdinal: input.throughRunOrdinal,
                    reason: input.reason,
                  },
                ]).pipe(Effect.as(input.providerSessionId !== sessionBusyFallback)),
              detach: (input) =>
                Ref.update(detachedCalls, (curr) => [
                  ...curr,
                  {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                  },
                ]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: () => Effect.void,
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("120 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("30 seconds");
          yield* watchdog.sweep;
          yield* TestClock.adjust("15 seconds");
          const s3 = yield* watchdog.sweep;
          assert.strictEqual(s3.stalledTerminalized, 3);

          const releases = (yield* Ref.get(releasedCalls)).toSorted((a, b) =>
            a.providerSessionId.localeCompare(b.providerSessionId),
          );
          const detaches = (yield* Ref.get(detachedCalls)).toSorted((a, b) =>
            a.providerSessionId.localeCompare(b.providerSessionId),
          );

          assert.deepStrictEqual(releases, [
            {
              providerSessionId: sessionBusyFallback,
              ownProviderThreadIds: [pThreadBusyFallback],
              throughRunOrdinal: 1,
              reason: "runtime_error",
            },
            {
              providerSessionId: sessionDedicated,
              ownProviderThreadIds: [pThreadDedicated],
              throughRunOrdinal: 1,
              reason: "runtime_error",
            },
          ]);
          assert.deepStrictEqual(detaches, [
            {
              providerSessionId: sessionBusyFallback,
              threadId: threadBusyFallback,
            },
            {
              providerSessionId: sessionShared,
              threadId: threadShared,
            },
          ]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "tracks turn-item progress and resolves providerTurnId via provider_turns when run_attempt.provider_turn_id is null",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const threadId = ThreadId.make("thread-wd-null-attempt-turn");
        const runId = RunId.make("run-wd-null-attempt-turn");
        const attemptId = RunAttemptId.make("attempt-wd-null-attempt-turn");
        const providerSessionId = ProviderSessionId.make("ps-wd-null-attempt-turn");
        const providerThreadId = ProviderThreadId.make("pt-wd-null-attempt-turn");
        const providerTurnId = ProviderTurnId.make("pturn-wd-null-attempt-turn");
        const nodeId = NodeId.make(`node:${runId}`);

        yield* seedRunningThread({
          threadId,
          runId,
          attemptId,
          providerSessionId,
          providerThreadId,
          providerTurnId,
          startedAtIso: BASE_TIME_ISO,
          omitAttemptProviderTurnId: true,
        });

        const steerCalls = yield* Ref.make<Array<ProviderTurnId>>([]);
        const interruptCalls = yield* Ref.make<Array<ProviderTurnId>>([]);
        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: (input) =>
                Effect.succeed(input.events.map((event) => ({ sequence: 1, event })) as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                Effect.succeedSome({
                  steerTurn: (req: { readonly providerTurnId: ProviderTurnId }) =>
                    Ref.update(steerCalls, (prev) => [...prev, req.providerTurnId]),
                } as never),
              isLive: () => Effect.succeed(false),
              otherWorkingThreads: () => Effect.succeed([]),
              releaseUnlessBusy: () => Effect.succeed(false),
              detach: () => Effect.void,
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
              interruptAndAwaitTerminal: (req) =>
                Ref.update(interruptCalls, (prev) => [...prev, req.providerTurnId]),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;

          yield* TestClock.adjust("90 seconds");
          const item1At = "2026-10-05T12:01:30.000Z";
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
              parent_item_id, ordinal, type, status, updated_at, payload_json
            ) VALUES (
              'ti-null-attempt-1', ${threadId}, ${runId}, ${nodeId}, ${providerThreadId}, ${providerTurnId},
              NULL, 1, 'command_execution', 'completed', ${item1At}, '{}'
            )
          `;
          const s1 = yield* watchdog.sweep;
          assert.strictEqual(s1.softProbesSent, 0);
          assert.strictEqual(s1.hardStopsSent, 0);
          assert.strictEqual(s1.stalledTerminalized, 0);

          yield* TestClock.adjust("90 seconds");
          const item2At = "2026-10-05T12:03:00.000Z";
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
              parent_item_id, ordinal, type, status, updated_at, payload_json
            ) VALUES (
              'ti-null-attempt-2', ${threadId}, ${runId}, ${nodeId}, ${providerThreadId}, ${providerTurnId},
              NULL, 2, 'reasoning', 'completed', ${item2At}, '{}'
            )
          `;
          const s2 = yield* watchdog.sweep;
          assert.strictEqual(s2.softProbesSent, 0);
          assert.strictEqual(s2.hardStopsSent, 0);
          assert.strictEqual(s2.stalledTerminalized, 0);

          yield* TestClock.adjust("120 seconds");
          const s3 = yield* watchdog.sweep;
          assert.strictEqual(s3.softProbesSent, 1);
          assert.deepStrictEqual(yield* Ref.get(steerCalls), [providerTurnId]);

          yield* TestClock.adjust("30 seconds");
          const s4 = yield* watchdog.sweep;
          assert.strictEqual(s4.hardStopsSent, 1);
          assert.deepStrictEqual(yield* Ref.get(interruptCalls), [providerTurnId]);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "pauses watchdog for pending runtime approval when run_attempt.provider_turn_id is null",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();

        const threadId = ThreadId.make("thread-wd-null-attempt-approval");
        const runId = RunId.make("run-wd-null-attempt-approval");
        const providerTurnId = ProviderTurnId.make("pturn-wd-null-attempt-approval");
        yield* seedRunningThread({
          threadId,
          runId,
          attemptId: RunAttemptId.make("attempt-wd-null-attempt-approval"),
          providerSessionId: ProviderSessionId.make("ps-wd-null-attempt-approval"),
          providerThreadId: ProviderThreadId.make("pt-wd-null-attempt-approval"),
          providerTurnId,
          startedAtIso: BASE_TIME_ISO,
          omitAttemptProviderTurnId: true,
          pendingRuntimeRequestId: RuntimeRequestId.make("req-null-attempt-1"),
        });

        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: () => Effect.succeed([]),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("300 seconds");
          const summary = yield* watchdog.sweep;
          assert.strictEqual(summary.pausedByAwaitingHuman, 1);
          assert.strictEqual(summary.softProbesSent, 0);
          assert.strictEqual(summary.hardStopsSent, 0);
          assert.strictEqual(summary.stalledTerminalized, 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "holds local run with an active running command_execution item via layerRemoteActiveJobProbeFromSessions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(BASE_TIME_ISO));
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const threadId = ThreadId.make("thread-wd-local-active-cmd");
        const runId = RunId.make("run-wd-local-active-cmd");
        const attemptId = RunAttemptId.make("attempt-wd-local-active-cmd");
        const providerThreadId = ProviderThreadId.make("pt-wd-local-active-cmd");
        const providerTurnId = ProviderTurnId.make("pturn-wd-local-active-cmd");
        const nodeId = NodeId.make(`node:${runId}`);

        yield* seedRunningThread({
          threadId,
          runId,
          attemptId,
          providerSessionId: ProviderSessionId.make("ps-wd-local-active-cmd"),
          providerThreadId,
          providerTurnId,
          startedAtIso: BASE_TIME_ISO,
          omitAttemptProviderTurnId: true,
        });

        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            'ti-local-running-cmd', ${threadId}, ${runId}, ${nodeId}, ${providerThreadId}, ${providerTurnId},
            NULL, 1, 'command_execution', 'running', ${BASE_TIME_ISO}, '{}'
          )
        `;

        const sessionLayer = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          remoteRoutes: undefined,
        } as never);
        const probeLayer = LiveRunWatchdogService.layerRemoteActiveJobProbeFromSessions.pipe(
          Layer.provide(sessionLayer),
        );
        const layer = LiveRunWatchdogService.layerWithThresholds(TEST_THRESHOLDS).pipe(
          Layer.provide(ProjectionStore.layer),
          Layer.provide(probeLayer),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              writeWithEffects: () => Effect.succeed([]),
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const watchdog = yield* LiveRunWatchdogService.LiveRunWatchdogService;
          yield* TestClock.adjust("120 seconds");
          const summary = yield* watchdog.sweep;
          assert.strictEqual(summary.extendedRemoteHolds, 1);
          assert.strictEqual(summary.softProbesSent, 0);
          assert.strictEqual(summary.hardStopsSent, 0);
          assert.strictEqual(summary.stalledTerminalized, 0);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
