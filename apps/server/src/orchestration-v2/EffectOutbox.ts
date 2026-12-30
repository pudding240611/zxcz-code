import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  IsoDateTime,
  MessageId,
  ModelSelection,
  NodeId,
  NonNegativeInt,
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  RunAttemptId,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeMode,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";

export const OrchestrationEffectRequestV2 = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("provider-runtime.continue"),
    sourceRunId: RunId,
    /** Queued runs only a restart paused, including those from earlier restarts of the same turn. */
    unheldQueuedRunIds: Schema.optional(Schema.Array(RunId)),
    processLossCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Set when the provider process exited under a live server; absent means a server restart. */
    cause: Schema.optional(Schema.Literal("provider_exit")),
    /** Set when resuming a session after a durable HITL approval/input decision across restart. */
    resumedRequestId: Schema.optional(RuntimeRequestId),
    approvalDecisionSummary: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    revokeMcpCredential: Schema.optional(Schema.Boolean),
    handoffProviderThread: Schema.optional(Schema.toCodecJson(OrchestrationV2ProviderThread)),
    handoffRunId: Schema.optional(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-model-selection"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-thread-title"),
    title: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.start"),
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    runId: Schema.optional(RunId),
    routeOwnerRunId: Schema.optional(RunId),
    remoteStopAccepted: Schema.optional(Schema.Boolean),
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.steer"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
    projectCommandsRestricted: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-thread.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.capture"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("scheduled-tasks.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
    skipReferenced: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-content.purge"),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated-tasks.stop"),
    reason: Schema.optional(Schema.String),
    modeLimit: Schema.optional(
      Schema.Struct({
        runtimeMode: RuntimeMode,
        interactionMode: ProviderInteractionMode,
      }),
    ),
    targetSubagentIds: Schema.optional(Schema.Array(NodeId)),
    stopCommittedAt: Schema.optional(IsoDateTime),
    excludedStopThreadIds: Schema.optional(Schema.Array(ThreadId)),
    settledSubtreeThreadIds: Schema.optional(Schema.Array(ThreadId)),
    modeRefusal: Schema.optional(
      Schema.Struct({
        threadId: ThreadId,
        mode: Schema.Literals(["runtime", "interaction"]),
        runtimeMode: RuntimeMode,
        interactionMode: ProviderInteractionMode,
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("remote-workspace.stop"),
    targetRunId: Schema.optional(RunId),
    routeOwnerRunId: Schema.optional(RunId),
    warnRunId: Schema.optional(RunId),
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = [
  "provider-runtime.continue",
  "provider-session.detach",
  "provider-thread.rollback",
  "checkpoint.capture",
  "scheduled-tasks.cleanup",
  "terminal.cleanup",
  "preview.cleanup",
  "attachment.cleanup",
  "thread-content.purge",
  "thread-title.generate",
  "delegated-tasks.stop",
  "remote-workspace.stop",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const PROCESS_BOUND_EFFECT_TYPES = [
  "provider-session.apply-model-selection",
  "provider-session.apply-thread-title",
  "provider-turn.start",
  "provider-turn.interrupt",
  "provider-turn.steer",
  "provider-turn.restart",
  "runtime-request.respond",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

const KNOWN_EFFECT_TYPES = [
  ...PROCESS_BOUND_EFFECT_TYPES,
  ...REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS,
] as const;

type AssertNever<T extends never> = T;
const resolveLeaseDurationMs = (
  leaseDurationMs?: number,
  _exhaustive?: AssertNever<
    Exclude<
      OrchestrationEffectRequestV2["type"],
      | (typeof REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)[number]
      | (typeof PROCESS_BOUND_EFFECT_TYPES)[number]
    >
  >,
) =>
  leaseDurationMs !== undefined && Number.isFinite(leaseDurationMs)
    ? Math.max(1, Math.floor(leaseDurationMs))
    : DEFAULT_EFFECT_LEASE_DURATION_MS;

export const DEFAULT_EFFECT_LEASE_DURATION_MS = 120_000;

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

/** Receipts deduplicate retries, and restart re-enqueues need far less than a week. Retain failed rows to keep deleted-thread worktrees. */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
}

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
}

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export interface EffectOutboxV2Shape {
  readonly awaitAvailable: Effect.Effect<void>;
  readonly notifyAvailable: (count?: number) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  readonly hasPendingSessionDetach: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  /** A message's first steer effect: it records which runs were queued before the message. */
  readonly firstSteer: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  /** True if any steer effect recorded for `messageId` carried `projectCommandsRestricted`. */
  readonly hasRestrictedSteer: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly cancelUnsettled: (input: {
    readonly threadId: ThreadId;
    readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
    readonly reason: string;
  }) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly signalCancellations: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string, attemptCount?: number) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string, attemptCount?: number) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  /** Resolves once the thread's interrupted turns have been resumed or declined. */
  readonly awaitRestartContinuations: (
    threadId: ThreadId,
  ) => Effect.Effect<void, EffectOutboxError>;
  /** Resolves once the effect is no longer running (including after retry requeues it to pending). */
  readonly awaitNotRunning: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  readonly reconcileAfterProcessLoss: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number },
    EffectOutboxError
  >;
  readonly reclaimExpiredLeases: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number; readonly failed: number },
    EffectOutboxError
  >;
  readonly claimNext: (input: {
    readonly workerId: string;
    readonly excludeRestartContinuations?: boolean;
    readonly maxRunningTitleGenerations?: number;
    readonly leaseDurationMs?: number;
  }) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  /** Claims a specific pending or failed effect by id so an inline caller can settle it without racing the worker. */
  readonly claimById: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly leaseDurationMs?: number;
  }) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly renewLease: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly attemptCount?: number;
    readonly leaseDurationMs?: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly nextClaimableAt: (input?: {
    readonly maxRunningTitleGenerations?: number;
  }) => Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly nextLeaseExpiryAt: Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly succeed: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly attemptCount?: number;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly retry: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly attemptCount?: number;
    readonly error: string;
    readonly delayMs: number;
    readonly request?: OrchestrationEffectRequestV2;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (input: {
    readonly effectId: string;
    readonly workerId: string;
    readonly attemptCount?: number;
    readonly error: string;
    readonly request?: OrchestrationEffectRequestV2;
  }) => Effect.Effect<boolean, EffectOutboxError>;
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
};

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const rowToEffect = (row: EffectRow) =>
  decodeRequest(row.payload_json).pipe(
    Effect.map((request): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      request,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      leaseExpiresAt: row.lease_expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
    })),
  );

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const available = yield* Queue.dropping<void>(64);
    const cancellationSignals = new Map<string, Map<number | undefined, Deferred.Deferred<void>>>();
    const settledSignals = new Map<string, Deferred.Deferred<void>>();
    const notRunningSignals = new Map<string, Deferred.Deferred<void>>();
    const signalNotRunning = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          const signal = notRunningSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          notRunningSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      );
    const signalSettled = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          const signal = settledSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      ).pipe(Effect.andThen(signalNotRunning(effectIds)));
    const notifyAvailable = (count = 1) =>
      Queue.offerAll(
        available,
        Array.from({ length: Math.min(64, Math.max(0, Math.floor(count))) }, () => undefined),
      ).pipe(Effect.asVoid);
    // Retry backoff must block later effects so turns cannot race a pending rollback.
    const claimableCandidatePredicate = (
      availableBefore?: string,
      excludeRestartContinuations = false,
      maxRunningTitleGenerations?: number,
    ) =>
      sql`
        ${
          availableBefore === undefined
            ? sql`1 = 1`
            : sql`candidate.available_at <= ${availableBefore}`
        }
        AND candidate.status = 'pending'
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                AND active.rowid < candidate.rowid
                AND ${
                  excludeRestartContinuations
                    ? sql`active.effect_type != 'provider-runtime.continue'`
                    : sql`1 = 1`
                }
              )
            )
            AND (
              (
                candidate.effect_type = 'thread-title.generate'
                AND active.effect_type = 'thread-title.generate'
              )
              OR
              (
                candidate.effect_type != 'thread-title.generate'
                AND active.effect_type != 'thread-title.generate'
              )
            )
        )
        AND ${
          maxRunningTitleGenerations === undefined
            ? sql`1 = 1`
            : sql`(
                candidate.effect_type != 'thread-title.generate'
                OR (
                  SELECT COUNT(*)
                  FROM orchestration_v2_effect_outbox AS running_title
                  WHERE running_title.status = 'running'
                    AND running_title.effect_type = 'thread-title.generate'
                ) < ${maxRunningTitleGenerations}
              )`
        }
      `;

    const registerCancellationSignal = (effectId: string, attemptCount?: number) => {
      let byAttempt = cancellationSignals.get(effectId);
      if (byAttempt === undefined) {
        byAttempt = new Map();
        cancellationSignals.set(effectId, byAttempt);
      }
      const created = Deferred.makeUnsafe<void>();
      byAttempt.set(attemptCount, created);
      return created;
    };

    const cancellationSignal = (effectId: string, attemptCount?: number) => {
      let byAttempt = cancellationSignals.get(effectId);
      if (byAttempt === undefined) {
        byAttempt = new Map();
        cancellationSignals.set(effectId, byAttempt);
      }
      const existing = byAttempt.get(attemptCount);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      byAttempt.set(attemptCount, created);
      return created;
    };

    const deleteCancellationSignal = (effectId: string, attemptCount?: number) => {
      const byAttempt = cancellationSignals.get(effectId);
      if (byAttempt === undefined) return;
      byAttempt.delete(attemptCount);
      if (byAttempt.size === 0) cancellationSignals.delete(effectId);
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );
    const attemptCountPredicate = (attemptCount?: number) =>
      attemptCount === undefined ? sql`1 = 1` : sql`attempt_count = ${attemptCount}`;
    const getStatus = (operation: string, effectId: string) =>
      sql<{ readonly status: string }>`
        SELECT status
        FROM orchestration_v2_effect_outbox
        WHERE effect_id = ${effectId}
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => Option.fromNullishOr(rows[0]?.status)),
        Effect.mapError((cause) => new EffectOutboxError({ operation, effectId, cause })),
      );

    const service: EffectOutboxV2Shape = {
      enqueue: Effect.fn("EffectOutbox.enqueue")(
        function* (effects) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          yield* Effect.forEach(
            effects,
            (effect) => sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at
              )
              VALUES (
                ${effect.id},
                ${effect.commandId},
                ${effect.threadId},
                ${effect.request.type},
                ${encodeRequest(effect.request)},
                'pending',
                0,
                ${DateTime.formatIso(effect.availableAt ?? now)},
                ${nowIso},
                ${nowIso}
              )
              ON CONFLICT(effect_id) DO NOTHING
            `,
            { concurrency: 1, discard: true },
          );
          // EventSink owns the corresponding post-commit notification.
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
      ),
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.succeedNone : rowToEffect(row).pipe(Effect.asSome);
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      awaitAvailable: Queue.take(available),
      notifyAvailable,
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      hasPendingSessionDetach: Effect.fn("EffectOutbox.hasPendingSessionDetach")(
        function* (threadId) {
          const rows = yield* sql`
            SELECT 1 FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-session.detach'
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly);
          return rows.length > 0;
        },
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "check-session-detach", cause }),
        ),
      ),
      firstSteer: (threadId, messageId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND effect_type = 'provider-turn.steer'
            AND json_extract(payload_json, '$.messageId') = ${messageId}
          ORDER BY rowid ASC
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("first-steer", rows)),
          Effect.map((effects) => Option.fromNullishOr(effects[0])),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "first-steer", cause }),
          ),
        ),
      hasRestrictedSteer: (threadId, messageId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND effect_type = 'provider-turn.steer'
            AND json_extract(payload_json, '$.messageId') = ${messageId}
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("has-restricted-steer", rows)),
          Effect.map((effects) =>
            effects.some(
              (effect) =>
                effect.request.type === "provider-turn.steer" &&
                effect.request.projectCommandsRestricted === true,
            ),
          ),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "has-restricted-steer", cause }),
          ),
        ),
      cancelUnsettled: Effect.fn("EffectOutbox.cancelUnsettled")(
        function* ({ threadId, effectTypes, reason }) {
          if (effectTypes.length === 0) return [];
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              lease_expires_at = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${reason}
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type IN ${sql.in(effectTypes)}
            RETURNING effect_id
          `;
          return rows.map(({ effect_id }) => effect_id);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause })),
      ),
      signalCancellations: Effect.fn("EffectOutbox.signalCancellations")(function* (effectIds) {
        yield* Effect.forEach(
          effectIds,
          (effectId) => {
            const byAttempt = cancellationSignals.get(effectId);
            if (byAttempt === undefined) return Effect.void;
            return Effect.forEach(
              byAttempt.values(),
              (signal) => Deferred.succeed(signal, undefined),
              { discard: true },
            );
          },
          { discard: true },
        );
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(effectIds.length);
      }),
      awaitCancellation: (effectId, attemptCount) =>
        Deferred.await(cancellationSignal(effectId, attemptCount)),
      clearCancellation: (effectId, attemptCount) =>
        Effect.sync(() => {
          deleteCancellationSignal(effectId, attemptCount);
        }),
      awaitSettled: Effect.fn("EffectOutbox.awaitSettled")(function* (effectId) {
        // Registered before the read, so a settle right after it still resolves.
        const signal = settledSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
        settledSignals.set(effectId, signal);
        const status = yield* getStatus("await-settled", effectId);
        if (Option.exists(status, (value) => value === "pending" || value === "running")) {
          return yield* Deferred.await(signal);
        }
        yield* signalSettled([effectId]);
      }),
      awaitRestartContinuations: Effect.fn("EffectOutbox.awaitRestartContinuations")(
        function* (threadId) {
          const rows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-runtime.continue'
          `.pipe(NodeSqliteClient.readOnly);
          yield* Effect.forEach(rows, ({ effect_id }) => service.awaitSettled(effect_id), {
            discard: true,
          });
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "await-restart-continuations", cause }),
        ),
      ),
      awaitNotRunning: Effect.fn("EffectOutbox.awaitNotRunning")(function* (effectId) {
        // Registered before the read, so a retry or settle right after it still resolves.
        const signal = notRunningSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
        notRunningSignals.set(effectId, signal);
        const status = yield* getStatus("await-not-running", effectId);
        if (Option.exists(status, (value) => value === "running")) {
          return yield* Deferred.await(signal);
        }
        yield* signalNotRunning([effectId]);
      }),
      reconcileAfterProcessLoss: Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const cancelledRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'cancelled',
            lease_owner = NULL,
            lease_expires_at = NULL,
            completed_at = ${now},
            updated_at = ${now},
            last_error = 'Cancelled because the server process ended before the effect completed.'
          WHERE status IN ('pending', 'running')
            AND effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}
          RETURNING effect_id
        `;
        const requeuedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            lease_owner = NULL,
            lease_expires_at = NULL,
            available_at = ${now},
            updated_at = ${now},
            last_error = 'Requeued after the previous server process ended.'
          WHERE status = 'running'
            AND effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)}
          RETURNING effect_id
        `;
        const expeditedStopRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            available_at = ${now},
            updated_at = ${now}
          WHERE status = 'pending'
            AND effect_type = 'remote-workspace.stop'
            AND available_at > ${now}
          RETURNING effect_id
        `;
        const readyCount = requeuedRows.length + expeditedStopRows.length;
        if (readyCount > 0) yield* notifyAvailable(readyCount);
        return { requeued: requeuedRows.length, cancelled: cancelledRows.length };
      }).pipe(
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      reclaimExpiredLeases: Effect.gen(function* () {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const expired = yield* sql<{ readonly effect_id: string }>`
          SELECT effect_id
          FROM orchestration_v2_effect_outbox
          WHERE status = 'running'
            AND lease_expires_at IS NOT NULL
            AND lease_expires_at <= ${nowIso}
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
        if (expired.length === 0) return { requeued: 0, cancelled: 0, failed: 0 };

        const { cancelledRows, requeuedRows, failedRows } = yield* sql.withTransaction(
          Effect.gen(function* () {
            const cancelledRows = yield* sql<{
              readonly effect_id: string;
              readonly attempt_count: number;
            }>`
              UPDATE orchestration_v2_effect_outbox
              SET
                status = 'cancelled',
                lease_owner = NULL,
                lease_expires_at = NULL,
                completed_at = ${nowIso},
                updated_at = ${nowIso},
                last_error = 'Cancelled because the effect lease expired before settlement.'
              WHERE status = 'running'
                AND lease_expires_at IS NOT NULL
                AND lease_expires_at <= ${nowIso}
                AND effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)}
              RETURNING effect_id, attempt_count
            `;
            const requeuedRows = yield* sql<{
              readonly effect_id: string;
              readonly attempt_count: number;
            }>`
              UPDATE orchestration_v2_effect_outbox
              SET
                status = 'pending',
                lease_owner = NULL,
                lease_expires_at = NULL,
                available_at = ${nowIso},
                updated_at = ${nowIso},
                last_error = 'Requeued because the effect lease expired before settlement.'
              WHERE status = 'running'
                AND lease_expires_at IS NOT NULL
                AND lease_expires_at <= ${nowIso}
                AND effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)}
              RETURNING effect_id, attempt_count
            `;
            const failedRows = yield* sql<{
              readonly effect_id: string;
              readonly attempt_count: number;
            }>`
              UPDATE orchestration_v2_effect_outbox
              SET
                status = 'failed',
                lease_owner = NULL,
                lease_expires_at = NULL,
                completed_at = ${nowIso},
                updated_at = ${nowIso},
                last_error = 'Failed because the effect lease expired and this server build does not recognize its effect type.'
              WHERE status = 'running'
                AND lease_expires_at IS NOT NULL
                AND lease_expires_at <= ${nowIso}
                AND effect_type NOT IN ${sql.in(KNOWN_EFFECT_TYPES)}
              RETURNING effect_id, attempt_count
            `;
            return {
              cancelledRows,
              requeuedRows,
              failedRows,
            };
          }),
        );

        const terminatedRows = [...cancelledRows, ...failedRows];
        const terminatedIds = terminatedRows.map(({ effect_id }) => effect_id);
        const requeuedIds = requeuedRows.map(({ effect_id }) => effect_id);
        if (terminatedRows.length > 0) {
          yield* service.signalCancellations(terminatedIds);
          for (const row of terminatedRows) {
            deleteCancellationSignal(row.effect_id, row.attempt_count);
            deleteCancellationSignal(row.effect_id, undefined);
          }
        }
        if (requeuedRows.length > 0) {
          for (const row of requeuedRows) {
            deleteCancellationSignal(row.effect_id, row.attempt_count);
          }
          yield* signalNotRunning(requeuedIds);
          yield* notifyAvailable(requeuedIds.length);
        }
        if (cancelledRows.length > 0 || requeuedRows.length > 0 || failedRows.length > 0) {
          yield* Effect.logWarning("Reclaimed expired orchestration effect leases", {
            requeued: requeuedRows.length,
            cancelled: cancelledRows.length,
            failed: failedRows.length,
          });
        }
        return {
          requeued: requeuedRows.length,
          cancelled: cancelledRows.length,
          failed: failedRows.length,
        };
      }).pipe(
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reclaim-expired-leases", cause }),
        ),
      ),
      // The worker polls for the next effect even when there is no work to claim.
      claimNext: Effect.fnUntraced(
        function* ({
          workerId,
          excludeRestartContinuations = false,
          maxRunningTitleGenerations,
          leaseDurationMs,
        }) {
          yield* service.reclaimExpiredLeases;
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const leaseExpiresAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: resolveLeaseDurationMs(leaseDurationMs) }),
          );
          // Idle claims return empty; tracing their full SQL on every poll overwhelms useful traces.
          const claimStatement = sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ${workerId},
              lease_expires_at = ${leaseExpiresAt},
              updated_at = ${nowIso},
              last_error = NULL
            WHERE effect_id = (
              SELECT candidate.effect_id
              FROM orchestration_v2_effect_outbox AS candidate
              WHERE ${claimableCandidatePredicate(
                nowIso,
                excludeRestartContinuations,
                maxRunningTitleGenerations,
              )}
                AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
              ORDER BY candidate.available_at ASC, candidate.created_at ASC, candidate.effect_id ASC
              LIMIT 1
            )
            RETURNING *
          `;
          while (true) {
            const rows = yield* claimStatement.pipe(Effect.withTracerEnabled(false));
            const row = rows[0];
            if (row === undefined) return Option.none();
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              registerCancellationSignal(row.effect_id, row.attempt_count);
              return Option.some(decoded.success);
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            yield* service.fail({
              effectId: row.effect_id,
              workerId,
              attemptCount: row.attempt_count,
              error: `This server build cannot decode the ${row.effect_type} effect.`,
            });
          }
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause) ? cause : new EffectOutboxError({ operation: "claim", cause }),
        ),
      ),
      claimById: Effect.fn("EffectOutbox.claimById")(
        function* ({ effectId, workerId, leaseDurationMs }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const leaseExpiresAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: resolveLeaseDurationMs(leaseDurationMs) }),
          );
          const rows = yield* sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ${workerId},
              lease_expires_at = ${leaseExpiresAt},
              updated_at = ${nowIso}
            WHERE effect_id = ${effectId}
              AND (
                status IN ('pending', 'failed')
                OR (status = 'cancelled' AND effect_type = 'remote-workspace.stop')
              )
            RETURNING *
          `;
          const row = rows[0];
          if (row === undefined) return Option.none();
          const effect = yield* rowToEffect(row);
          registerCancellationSignal(effectId, row.attempt_count);
          return Option.some(effect);
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isEffectOutboxError(cause)
                ? cause
                : new EffectOutboxError({ operation: "claim-by-id", effectId, cause }),
            ),
          ),
      ),
      // Lease renewal runs periodically for active effects; tracing every heartbeat adds noise.
      renewLease: Effect.fnUntraced(
        function* ({ effectId, workerId, attemptCount, leaseDurationMs }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const leaseExpiresAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: resolveLeaseDurationMs(leaseDurationMs) }),
          );
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              lease_expires_at = ${leaseExpiresAt},
              updated_at = ${nowIso}
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND ${attemptCountPredicate(attemptCount)}
            RETURNING effect_id
          `.pipe(Effect.withTracerEnabled(false));
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "renew-lease", effectId, cause }),
            ),
          ),
      ),
      nextClaimableAt: Effect.fnUntraced(
        function* ({
          maxRunningTitleGenerations,
        }: { readonly maxRunningTitleGenerations?: number } = {}) {
          const rows = yield* sql<{ readonly available_at: string | null }>`
            SELECT MIN(candidate.available_at) AS available_at
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(undefined, false, maxRunningTitleGenerations)}
          `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
          const availableAt = rows[0]?.available_at;
          if (availableAt === undefined || availableAt === null) return Option.none();
          const parsed = DateTime.make(availableAt);
          if (Option.isNone(parsed)) {
            return yield* new EffectOutboxError({
              operation: "next-claimable",
              cause: `Invalid available_at timestamp: ${availableAt}`,
            });
          }
          return parsed;
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
      nextLeaseExpiryAt: Effect.gen(function* () {
        const rows = yield* sql<{ readonly lease_expires_at: string | null }>`
          SELECT MIN(lease_expires_at) AS lease_expires_at
          FROM orchestration_v2_effect_outbox
          WHERE status = 'running'
            AND lease_expires_at IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
        const leaseExpiresAt = rows[0]?.lease_expires_at;
        if (leaseExpiresAt === undefined || leaseExpiresAt === null) return Option.none();
        const parsed = DateTime.make(leaseExpiresAt);
        if (Option.isNone(parsed)) {
          return yield* new EffectOutboxError({
            operation: "next-lease-expiry",
            cause: `Invalid lease_expires_at timestamp: ${leaseExpiresAt}`,
          });
        }
        return parsed;
      }).pipe(
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-lease-expiry", cause }),
        ),
      ),
      succeed: Effect.fn("EffectOutbox.succeed")(
        function* ({ effectId, workerId, attemptCount }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<{
            readonly effect_id: string;
            readonly attempt_count: number;
          }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'succeeded',
              lease_owner = NULL,
              lease_expires_at = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = NULL
            WHERE effect_id = ${effectId}
              AND status = 'running'
              AND lease_owner = ${workerId}
              AND ${attemptCountPredicate(attemptCount)}
            RETURNING effect_id, attempt_count
          `;
          if (rows.length === 1) {
            deleteCancellationSignal(effectId, rows[0]!.attempt_count);
            yield* signalSettled([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "succeed", effectId, cause }),
            ),
          ),
      ),
      retry: Effect.fn("EffectOutbox.retry")(
        function* ({ effectId, workerId, attemptCount, error, delayMs, request }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const rows =
            request === undefined
              ? yield* sql<{
                  readonly effect_id: string;
                  readonly attempt_count: number;
                }>`
                  UPDATE orchestration_v2_effect_outbox
                  SET
                    status = 'pending',
                    available_at = ${availableAt},
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    updated_at = ${nowIso},
                    last_error = ${error}
                  WHERE effect_id = ${effectId}
                    AND status = 'running'
                    AND lease_owner = ${workerId}
                    AND ${attemptCountPredicate(attemptCount)}
                  RETURNING effect_id, attempt_count
                `
              : yield* sql<{
                  readonly effect_id: string;
                  readonly attempt_count: number;
                }>`
                  UPDATE orchestration_v2_effect_outbox
                  SET
                    status = 'pending',
                    available_at = ${availableAt},
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    updated_at = ${nowIso},
                    last_error = ${error},
                    payload_json = ${encodeRequest(request)}
                  WHERE effect_id = ${effectId}
                    AND status = 'running'
                    AND lease_owner = ${workerId}
                    AND ${attemptCountPredicate(attemptCount)}
                  RETURNING effect_id, attempt_count
                `;
          if (rows.length === 1) {
            deleteCancellationSignal(effectId, rows[0]!.attempt_count);
            yield* signalNotRunning([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
            ),
          ),
      ),
      fail: Effect.fn("EffectOutbox.fail")(
        function* ({ effectId, workerId, attemptCount, error, request }) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows =
            request === undefined
              ? yield* sql<{
                  readonly effect_id: string;
                  readonly attempt_count: number;
                }>`
                  UPDATE orchestration_v2_effect_outbox
                  SET
                    status = 'failed',
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    completed_at = ${now},
                    updated_at = ${now},
                    last_error = ${error}
                  WHERE effect_id = ${effectId}
                    AND status = 'running'
                    AND lease_owner = ${workerId}
                    AND ${attemptCountPredicate(attemptCount)}
                  RETURNING effect_id, attempt_count
                `
              : yield* sql<{
                  readonly effect_id: string;
                  readonly attempt_count: number;
                }>`
                  UPDATE orchestration_v2_effect_outbox
                  SET
                    status = 'failed',
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    completed_at = ${now},
                    updated_at = ${now},
                    last_error = ${error},
                    payload_json = ${encodeRequest(request)}
                  WHERE effect_id = ${effectId}
                    AND status = 'running'
                    AND lease_owner = ${workerId}
                    AND ${attemptCountPredicate(attemptCount)}
                  RETURNING effect_id, attempt_count
                `;
          if (rows.length === 1) {
            deleteCancellationSignal(effectId, rows[0]!.attempt_count);
            yield* signalSettled([effectId]);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "fail", effectId, cause }),
            ),
          ),
      ),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        // Live continuations retain their preceding intent's cumulative crash budget.
        // Separate batch statements release the write lock between batches.
        const deleteBatch = sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('succeeded', 'cancelled')
              AND completed_at < ${cutoff}
              AND NOT (
                effect_type = 'provider-runtime.continue'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS recovery_run
                  WHERE recovery_run.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND recovery_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND json_extract(recovery_run.payload_json, '$.restartContinuationOfRunId') =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                )
              )
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `;
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) return pruned;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParked(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
