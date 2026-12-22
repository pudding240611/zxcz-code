import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type * as EffectOutbox from "./EffectOutbox.ts";

export interface LeaseReleaseSchedulerOptions {
  readonly maxAttempts?: number;
  readonly maxDurationMs?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxConcurrency?: number;
  readonly maxPending?: number;
}

interface ScheduleLeaseReleaseInput {
  readonly effectId: string;
  readonly attemptCount?: number;
  readonly effectType?: EffectOutbox.OrchestrationEffectRequestV2["type"];
  readonly operation: string;
  readonly release: Effect.Effect<boolean, EffectOutbox.EffectOutboxError>;
}

const clampInt = (value: number | undefined, min: number, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback;

export const makeLeaseReleaseScheduler = Effect.fn("EffectLeaseRecovery.makeLeaseReleaseScheduler")(
  function* (options: LeaseReleaseSchedulerOptions = {}) {
    const scope = yield* Effect.scope;
    const maxAttempts = clampInt(options.maxAttempts, 1, 5);
    const maxDurationMs = clampInt(options.maxDurationMs, 1, 15_000);
    const initialDelayMs = clampInt(options.initialDelayMs, 0, 200);
    const maxDelayMs = clampInt(options.maxDelayMs, 0, 3_000);
    const maxConcurrency = clampInt(options.maxConcurrency, 1, 4);
    const maxPending = clampInt(options.maxPending, 1, Math.max(maxConcurrency * 16, 64));
    const semaphore = yield* Semaphore.make(maxConcurrency);
    const inFlight = new Set<string>();
    yield* Effect.addFinalizer(() => Effect.sync(() => inFlight.clear()));

    const runBoundedRelease = Effect.fn("EffectLeaseRecovery.runBoundedRelease")(
      function* (input: ScheduleLeaseReleaseInput) {
        const deadlineAt = (yield* Clock.currentTimeMillis) + maxDurationMs;
        let attempts = 0;
        let lastCause: Cause.Cause<EffectOutbox.EffectOutboxError> | undefined;
        let exhaustedBy: "attempts" | "deadline" = "attempts";

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const delayMs =
            initialDelayMs <= 0 ? 0 : Math.min(maxDelayMs, initialDelayMs * 2 ** (attempt - 1));
          const remaining = deadlineAt - (yield* Clock.currentTimeMillis);
          if (remaining <= 0 || (delayMs > 0 && remaining <= delayMs)) {
            exhaustedBy = "deadline";
            break;
          }
          if (delayMs > 0) yield* Effect.sleep(Duration.millis(delayMs));
          const remainingForAttempt = deadlineAt - (yield* Clock.currentTimeMillis);
          if (remainingForAttempt <= 0) {
            exhaustedBy = "deadline";
            break;
          }
          const outcome = yield* semaphore
            .withPermits(1)(
              Effect.sync(() => {
                attempts += 1;
              }).pipe(Effect.andThen(Effect.exit(input.release))),
            )
            .pipe(Effect.timeoutOption(Duration.millis(remainingForAttempt)));
          if (Option.isNone(outcome)) {
            exhaustedBy = "deadline";
            break;
          }
          if (Exit.isSuccess(outcome.value) || Cause.hasInterruptsOnly(outcome.value.cause)) return;
          lastCause = outcome.value.cause;
        }

        yield* Effect.logWarning(
          `Background ${input.operation} lease release exhausted retries; handing recovery off to durable lease expiry`,
          {
            effectId: input.effectId,
            ...(input.attemptCount === undefined ? {} : { attemptCount: input.attemptCount }),
            ...(input.effectType === undefined ? {} : { effectType: input.effectType }),
            operation: input.operation,
            attempts,
            maxAttempts,
            maxDurationMs,
            exhaustedBy,
            ...(lastCause === undefined ? {} : { error: Cause.pretty(lastCause) }),
          },
        );
      },
      (effect, input) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logError(
                  `Unexpected failure in background ${input.operation} lease release`,
                  {
                    effectId: input.effectId,
                    ...(input.attemptCount === undefined
                      ? {}
                      : { attemptCount: input.attemptCount }),
                    ...(input.effectType === undefined ? {} : { effectType: input.effectType }),
                    operation: input.operation,
                    error: Cause.pretty(cause),
                  },
                ),
          ),
        ),
    );

    const schedule = (input: ScheduleLeaseReleaseInput): Effect.Effect<void> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          const dedupeKey =
            input.attemptCount === undefined
              ? input.effectId
              : `${input.effectId}:${input.attemptCount}`;
          if (inFlight.has(dedupeKey)) return Effect.void;
          if (inFlight.size >= maxPending) {
            return Effect.logWarning(
              `Background ${input.operation} lease release queue full; handing recovery off to durable lease expiry`,
              {
                effectId: input.effectId,
                ...(input.attemptCount === undefined ? {} : { attemptCount: input.attemptCount }),
                ...(input.effectType === undefined ? {} : { effectType: input.effectType }),
                operation: input.operation,
                inFlightCount: inFlight.size,
                maxPending,
              },
            );
          }
          inFlight.add(dedupeKey);
          const clear = Effect.sync(() => {
            inFlight.delete(dedupeKey);
          });
          return Effect.forkIn(
            restore(runBoundedRelease(input)).pipe(Effect.ensuring(clear)),
            scope,
          ).pipe(
            Effect.onInterrupt(() => clear),
            Effect.asVoid,
          );
        }),
      );

    return { schedule };
  },
);

export const withLeaseRenewal = <A, E, R>(input: {
  readonly renew: Effect.Effect<boolean, EffectOutbox.EffectOutboxError>;
  readonly effectId: string;
  readonly leaseDurationMs: number;
  readonly run: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E, R> => {
  const intervalMs = Math.max(1, Math.floor(input.leaseDurationMs / 3));
  const heartbeat = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(Duration.millis(intervalMs));
      const renewed = yield* input.renew.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to renew orchestration effect lease", {
            effectId: input.effectId,
            cause,
          }).pipe(Effect.as(true)),
        ),
      );
      if (!renewed) return;
    }
  });
  return Effect.scoped(Effect.forkScoped(heartbeat).pipe(Effect.andThen(input.run)));
};
