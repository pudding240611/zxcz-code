import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

export const DEFAULT_CLAUDE_LAUNCH_STAGGER_MS = 250;

export interface ClaudeLaunchGate {
  /** Acquires the launch slot, sleeping if needed to enforce the minimum stagger window. */
  readonly acquire: Effect.Effect<void>;
  /** Acquires the launch slot before running `effect`. */
  readonly withGate: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export interface MakeClaudeLaunchGateOptions {
  readonly graceMs?: number;
  readonly nowMillis?: Effect.Effect<number>;
  readonly sleep?: (duration: Duration.Input) => Effect.Effect<void>;
}

/**
 * Lightweight in-memory serial stagger gate for native Claude CLI launches.
 * Ensures consecutive launches are spaced by at least `graceMs` to avoid concurrent
 * credential lock contention, and releases its semaphore cleanly on fiber interruption.
 */
export const makeClaudeLaunchGate = Effect.fn("ClaudeLaunchGate.make")(function* (
  options?: MakeClaudeLaunchGateOptions,
): Effect.fn.Return<ClaudeLaunchGate> {
  const graceMs = Math.max(0, options?.graceMs ?? DEFAULT_CLAUDE_LAUNCH_STAGGER_MS);
  const nowMillis = options?.nowMillis ?? Clock.currentTimeMillis;
  const sleep = options?.sleep ?? Effect.sleep;
  const semaphore = yield* Semaphore.make(1);
  const lastLaunchAtRef = yield* Ref.make<number | undefined>(undefined);

  const acquire = semaphore.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* nowMillis;
      const lastLaunchAt = yield* Ref.get(lastLaunchAtRef);
      if (lastLaunchAt !== undefined && graceMs > 0) {
        const elapsed = now - lastLaunchAt;
        if (elapsed >= 0 && elapsed < graceMs) {
          yield* sleep(Duration.millis(graceMs - elapsed));
        }
      }
      const launchAt = yield* nowMillis;
      yield* Ref.set(lastLaunchAtRef, launchAt);
    }),
  );

  const withGate: ClaudeLaunchGate["withGate"] = (effect) => acquire.pipe(Effect.andThen(effect));

  return { acquire, withGate };
});
