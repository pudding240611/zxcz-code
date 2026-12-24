import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

const layerOutbox = EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const pendingEffect = (
  id: string,
  threadId: ThreadId,
  request: EffectOutbox.OrchestrationEffectRequestV2,
): EffectOutbox.PendingOrchestrationEffectV2 => ({
  id,
  commandId: CommandId.make(`cmd:${id}`),
  threadId,
  request,
});

it.effect("stamps, renews, and clears lease_expires_at across outbox lease transitions", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:outbox-lease-lifecycle");
    yield* outbox.enqueue([
      pendingEffect("effect:lease:1", threadId, { type: "terminal.cleanup" }),
      pendingEffect("effect:lease:2", threadId, { type: "preview.cleanup" }),
    ]);

    const t0 = yield* DateTime.now;
    const claimed = Option.getOrThrow(
      yield* outbox.claimNext({ workerId: "worker-a", leaseDurationMs: 1_000 }),
    );
    assert.strictEqual(claimed.id, "effect:lease:1");
    assert.strictEqual(
      claimed.leaseExpiresAt,
      DateTime.formatIso(DateTime.add(t0, { milliseconds: 1_000 })),
    );
    assert.strictEqual(
      DateTime.toEpochMillis(Option.getOrThrow(yield* outbox.nextLeaseExpiryAt)),
      DateTime.toEpochMillis(t0) + 1_000,
    );

    yield* TestClock.adjust(Duration.millis(400));
    assert.isFalse(
      yield* outbox.renewLease({
        effectId: "effect:lease:1",
        workerId: "wrong",
        leaseDurationMs: 1_000,
      }),
    );
    assert.isTrue(
      yield* outbox.renewLease({
        effectId: "effect:lease:1",
        workerId: "worker-a",
        leaseDurationMs: 1_000,
      }),
    );
    assert.strictEqual(
      Option.getOrThrow(yield* outbox.get("effect:lease:1")).leaseExpiresAt,
      DateTime.formatIso(DateTime.add(t0, { milliseconds: 1_400 })),
    );

    assert.isTrue(yield* outbox.succeed({ effectId: "effect:lease:1", workerId: "worker-a" }));
    assert.isNull(Option.getOrThrow(yield* outbox.get("effect:lease:1")).leaseExpiresAt);
    assert.isTrue(Option.isNone(yield* outbox.nextLeaseExpiryAt));
    assert.isFalse(
      yield* outbox.renewLease({
        effectId: "effect:lease:1",
        workerId: "worker-a",
        leaseDurationMs: 1_000,
      }),
    );

    const second = Option.getOrThrow(
      yield* outbox.claimById({
        effectId: "effect:lease:2",
        workerId: "inline",
        leaseDurationMs: 500,
      }),
    );
    assert.strictEqual(
      second.leaseExpiresAt,
      DateTime.formatIso(DateTime.add(t0, { milliseconds: 900 })),
    );
    assert.isTrue(
      yield* outbox.retry({
        effectId: "effect:lease:2",
        workerId: "inline",
        error: "r",
        delayMs: 0,
      }),
    );
    assert.isNull(Option.getOrThrow(yield* outbox.get("effect:lease:2")).leaseExpiresAt);
  }).pipe(Effect.provide(layerOutbox)),
);

it.effect(
  "reclaimExpiredLeases requeues replay-safe rows, cancels process-bound rows, and skips legacy NULL leases",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const processThread = ThreadId.make("thread:outbox-reclaim:process");
      yield* outbox.enqueue([
        pendingEffect("effect:reclaim:replay", ThreadId.make("thread:outbox-reclaim:replay"), {
          type: "terminal.cleanup",
        }),
        pendingEffect("effect:reclaim:process", processThread, {
          type: "provider-turn.start",
          runId: RunId.make("run:reclaim"),
        }),
        pendingEffect("effect:reclaim:follow-up", processThread, { type: "preview.cleanup" }),
        pendingEffect("effect:reclaim:legacy", ThreadId.make("thread:outbox-reclaim:legacy"), {
          type: "terminal.cleanup",
        }),
      ]);

      for (const effectId of [
        "effect:reclaim:replay",
        "effect:reclaim:process",
        "effect:reclaim:legacy",
      ]) {
        assert.isTrue(
          Option.isSome(
            yield* outbox.claimById({ effectId, workerId: "abandoned", leaseDurationMs: 1_000 }),
          ),
        );
      }
      yield* sql`UPDATE orchestration_v2_effect_outbox SET lease_expires_at = NULL WHERE effect_id = 'effect:reclaim:legacy'`;

      const notRunning = yield* outbox
        .awaitNotRunning("effect:reclaim:replay")
        .pipe(Effect.forkChild);
      const settled = yield* outbox.awaitSettled("effect:reclaim:process").pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      yield* TestClock.adjust(Duration.millis(999));
      assert.deepEqual(yield* outbox.reclaimExpiredLeases, {
        requeued: 0,
        cancelled: 0,
        failed: 0,
      });
      yield* TestClock.adjust(Duration.millis(1));
      assert.deepEqual(yield* outbox.reclaimExpiredLeases, {
        requeued: 1,
        cancelled: 1,
        failed: 0,
      });
      yield* Fiber.join(notRunning);
      yield* Fiber.join(settled);

      assert.strictEqual(
        Option.getOrThrow(yield* outbox.get("effect:reclaim:replay")).status,
        "pending",
      );
      assert.strictEqual(
        Option.getOrThrow(yield* outbox.get("effect:reclaim:process")).status,
        "cancelled",
      );
      assert.strictEqual(
        Option.getOrThrow(yield* outbox.get("effect:reclaim:legacy")).status,
        "running",
      );
      const claimed = [
        Option.getOrUndefined(yield* outbox.claimNext({ workerId: "recovery" }))?.id,
        Option.getOrUndefined(yield* outbox.claimNext({ workerId: "recovery" }))?.id,
      ];
      assert.sameMembers(claimed, ["effect:reclaim:replay", "effect:reclaim:follow-up"]);
    }).pipe(Effect.provide(layerOutbox)),
);

it.effect(
  "fences renewLease, succeed, retry, and fail by attemptCount when the same workerId reclaims an expired lease",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const effectId = "effect:fence:same-worker";
      yield* outbox.enqueue([
        pendingEffect(effectId, ThreadId.make("thread:outbox-fence"), {
          type: "terminal.cleanup",
        }),
      ]);

      const attempt1 = Option.getOrThrow(
        yield* outbox.claimNext({ workerId: "same-worker", leaseDurationMs: 1_000 }),
      );
      assert.strictEqual(attempt1.attemptCount, 1);

      yield* TestClock.adjust(Duration.millis(1_000));
      const attempt2 = Option.getOrThrow(
        yield* outbox.claimNext({ workerId: "same-worker", leaseDurationMs: 5_000 }),
      );
      assert.strictEqual(attempt2.attemptCount, 2);
      const attempt2Expiry = attempt2.leaseExpiresAt;

      assert.isFalse(
        yield* outbox.renewLease({
          effectId,
          workerId: "same-worker",
          attemptCount: attempt1.attemptCount,
          leaseDurationMs: 1_000,
        }),
      );
      assert.strictEqual(
        Option.getOrThrow(yield* outbox.get(effectId)).leaseExpiresAt,
        attempt2Expiry,
      );

      assert.isFalse(
        yield* outbox.succeed({
          effectId,
          workerId: "same-worker",
          attemptCount: attempt1.attemptCount,
        }),
      );
      assert.isFalse(
        yield* outbox.retry({
          effectId,
          workerId: "same-worker",
          attemptCount: attempt1.attemptCount,
          error: "stale retry",
          delayMs: 0,
        }),
      );
      assert.isFalse(
        yield* outbox.fail({
          effectId,
          workerId: "same-worker",
          attemptCount: attempt1.attemptCount,
          error: "stale fail",
        }),
      );

      const stillAttempt2 = Option.getOrThrow(yield* outbox.get(effectId));
      assert.strictEqual(stillAttempt2.status, "running");
      assert.strictEqual(stillAttempt2.attemptCount, 2);
      assert.strictEqual(stillAttempt2.leaseOwner, "same-worker");
      assert.strictEqual(stillAttempt2.leaseExpiresAt, attempt2Expiry);

      assert.isTrue(
        yield* outbox.renewLease({
          effectId,
          workerId: "same-worker",
          attemptCount: attempt2.attemptCount,
          leaseDurationMs: 5_000,
        }),
      );
      assert.isTrue(
        yield* outbox.succeed({
          effectId,
          workerId: "same-worker",
          attemptCount: attempt2.attemptCount,
        }),
      );
      assert.strictEqual(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");
    }).pipe(Effect.provide(layerOutbox)),
);

it.effect(
  "reclaimExpiredLeases rolls back atomically on partial SQL failure so waiters never hang",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      yield* outbox.enqueue([
        pendingEffect("effect:atomic:process", ThreadId.make("thread:atomic:process"), {
          type: "provider-turn.start",
          runId: RunId.make("run:atomic"),
        }),
        pendingEffect("effect:atomic:replay", ThreadId.make("thread:atomic:replay"), {
          type: "terminal.cleanup",
        }),
      ]);

      for (const effectId of ["effect:atomic:process", "effect:atomic:replay"]) {
        assert.isTrue(
          Option.isSome(
            yield* outbox.claimById({ effectId, workerId: "abandoned", leaseDurationMs: 1_000 }),
          ),
        );
      }

      const cancelledWaiter = yield* outbox
        .awaitCancellation("effect:atomic:process")
        .pipe(Effect.forkChild);
      const settledWaiter = yield* outbox
        .awaitSettled("effect:atomic:process")
        .pipe(Effect.forkChild);
      const processNotRunning = yield* outbox
        .awaitNotRunning("effect:atomic:process")
        .pipe(Effect.forkChild);
      const replayNotRunning = yield* outbox
        .awaitNotRunning("effect:atomic:replay")
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      yield* TestClock.adjust(Duration.millis(1_000));
      yield* sql`
        CREATE TRIGGER test_fail_reclaim_second_update
        BEFORE UPDATE OF status ON orchestration_v2_effect_outbox
        WHEN OLD.status = 'running' AND NEW.status = 'pending'
        BEGIN
          SELECT RAISE(ABORT, 'injected second-update failure');
        END
      `;

      const failedReclaim = yield* Effect.exit(outbox.reclaimExpiredLeases);
      assert.isTrue(Exit.isFailure(failedReclaim));
      // Both rows must remain running after the failed transaction rolls back.
      assert.strictEqual(
        Option.getOrThrow(yield* outbox.get("effect:atomic:process")).status,
        "running",
      );
      assert.strictEqual(
        Option.getOrThrow(yield* outbox.get("effect:atomic:replay")).status,
        "running",
      );

      yield* sql`DROP TRIGGER test_fail_reclaim_second_update`;
      assert.deepEqual(yield* outbox.reclaimExpiredLeases, {
        requeued: 1,
        cancelled: 1,
        failed: 0,
      });

      yield* Fiber.join(cancelledWaiter);
      yield* Fiber.join(settledWaiter);
      yield* Fiber.join(processNotRunning);
      yield* Fiber.join(replayNotRunning);
    }).pipe(Effect.provide(layerOutbox)),
);

it.effect(
  "reclaimExpiredLeases fails expired running rows with unknown effect_type, resolves waiters, and clears nextLeaseExpiryAt",
  () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:outbox-unknown-expired");
      const unknownId = "effect:unknown:expired";
      const followUpId = "effect:unknown:follow-up";
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const expiresIso = DateTime.formatIso(DateTime.add(now, { milliseconds: 1_000 }));

      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id,
          command_id,
          thread_id,
          effect_type,
          payload_json,
          status,
          attempt_count,
          available_at,
          lease_owner,
          lease_expires_at,
          created_at,
          updated_at
        )
        VALUES (
          ${unknownId},
          'cmd:unknown:expired',
          ${threadId},
          'future-build.unknown-effect',
          '{"type":"future-build.unknown-effect"}',
          'running',
          1,
          ${nowIso},
          'future-worker',
          ${expiresIso},
          ${nowIso},
          ${nowIso}
        )
      `;
      yield* outbox.enqueue([pendingEffect(followUpId, threadId, { type: "preview.cleanup" })]);

      const settledWaiter = yield* outbox.awaitSettled(unknownId).pipe(Effect.forkChild);
      const notRunningWaiter = yield* outbox.awaitNotRunning(unknownId).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      assert.strictEqual(
        DateTime.toEpochMillis(Option.getOrThrow(yield* outbox.nextLeaseExpiryAt)),
        DateTime.toEpochMillis(now) + 1_000,
      );

      yield* TestClock.adjust(Duration.millis(1_000));
      assert.deepEqual(yield* outbox.reclaimExpiredLeases, {
        requeued: 0,
        cancelled: 0,
        failed: 1,
      });
      yield* Fiber.join(settledWaiter);
      yield* Fiber.join(notRunningWaiter);

      const rows = yield* sql<{
        readonly status: string;
        readonly lease_owner: string | null;
        readonly lease_expires_at: string | null;
        readonly completed_at: string | null;
        readonly last_error: string | null;
      }>`
        SELECT status, lease_owner, lease_expires_at, completed_at, last_error
        FROM orchestration_v2_effect_outbox
        WHERE effect_id = ${unknownId}
      `;
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]!.status, "failed");
      assert.isNull(rows[0]!.lease_owner);
      assert.isNull(rows[0]!.lease_expires_at);
      assert.isNotNull(rows[0]!.completed_at);
      assert.isNotNull(rows[0]!.last_error);

      assert.isTrue(Option.isNone(yield* outbox.nextLeaseExpiryAt));
      assert.strictEqual(
        Option.getOrThrow(yield* outbox.claimNext({ workerId: "recovery" })).id,
        followUpId,
      );
    }).pipe(Effect.provide(layerOutbox)),
);

it.effect("waits until pending restart continuations for the thread settle", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:await-restart-continuations");
    const effectId = "effect:restart-continuation:source";
    yield* outbox.enqueue([
      pendingEffect(effectId, threadId, {
        type: "provider-runtime.continue",
        sourceRunId: RunId.make("run:source"),
      }),
    ]);

    const waiter = yield* outbox.awaitRestartContinuations(threadId).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    assert.isUndefined(waiter.pollUnsafe());

    const claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId: "worker" }));
    assert.strictEqual(claimed.id, effectId);
    yield* outbox.succeed({ effectId: claimed.id, workerId: "worker" });
    yield* Fiber.join(waiter);
    yield* outbox.awaitRestartContinuations(threadId);
  }).pipe(Effect.provide(layerOutbox)),
);
