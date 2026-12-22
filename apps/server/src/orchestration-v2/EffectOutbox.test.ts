import { assert, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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
      assert.deepEqual(yield* outbox.reclaimExpiredLeases, { requeued: 0, cancelled: 0 });
      yield* TestClock.adjust(Duration.millis(1));
      assert.deepEqual(yield* outbox.reclaimExpiredLeases, { requeued: 1, cancelled: 1 });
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
