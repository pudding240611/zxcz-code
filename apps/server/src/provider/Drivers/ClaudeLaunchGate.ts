import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

const DEFAULT_CLAUDE_LAUNCH_STAGGER_MS = 250;

export interface ClaudeLaunchGateClock {
  readonly nowMillis: Effect.Effect<number>;
  readonly sleep: (ms: number) => Effect.Effect<void>;
}

export interface ClaudeLaunchGate {
  /** Acquires the launch slot, sleeping if needed to enforce the minimum stagger window. */
  readonly acquire: Effect.Effect<void>;
  /** Acquires the launch slot before running `effect`. */
  readonly withGate: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

interface MakeClaudeLaunchGateOptions {
  readonly graceMs?: number;
  readonly clock?: ClaudeLaunchGateClock;
}

const realWallClock: ClaudeLaunchGateClock = {
  nowMillis: Effect.sync(() => performance.now()),
  sleep: (ms) =>
    Effect.callback<void>((resume) => {
      // @effect-diagnostics-next-line globalTimersInEffect:off -- intentional wall-clock timer so TestClock in unrelated it.effect tests never deadlocks.
      const timer = setTimeout(() => resume(Effect.void), ms);
      return Effect.sync(() => {
        clearTimeout(timer);
      });
    }),
};

/**
 * Lightweight in-memory serial stagger gate for native Claude CLI launches.
 * Uses real wall-clock timers by default so `TestClock` in unrelated `it.effect` tests
 * never deadlocks; tests can inject a deterministic fake `clock` with zero real sleep.
 */
export const makeClaudeLaunchGate = Effect.fn("ClaudeLaunchGate.make")(function* (
  options?: MakeClaudeLaunchGateOptions,
): Effect.fn.Return<ClaudeLaunchGate> {
  const graceMs = Math.max(0, options?.graceMs ?? DEFAULT_CLAUDE_LAUNCH_STAGGER_MS);
  const clock = options?.clock ?? realWallClock;
  const semaphore = yield* Semaphore.make(1);
  const lastLaunchAtRef = yield* Ref.make<number | undefined>(undefined);

  const acquire = semaphore.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* clock.nowMillis;
      const lastLaunchAt = yield* Ref.get(lastLaunchAtRef);
      if (lastLaunchAt !== undefined && graceMs > 0) {
        const elapsed = now - lastLaunchAt;
        if (elapsed >= 0 && elapsed < graceMs) {
          yield* clock.sleep(graceMs - elapsed);
        }
      }
      const launchAt = yield* clock.nowMillis;
      yield* Ref.set(lastLaunchAtRef, launchAt);
    }),
  );

  const withGate: ClaudeLaunchGate["withGate"] = (effect) => acquire.pipe(Effect.andThen(effect));

  return { acquire, withGate };
});

/** Process-wide shared gate so concurrent launches across multiple Claude accounts stagger cleanly. */
export const sharedClaudeLaunchGate: ClaudeLaunchGate = Effect.runSync(makeClaudeLaunchGate());
