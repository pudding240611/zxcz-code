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
  /** Serializes the spawn step. Keep SDK initialization and other I/O outside this effect. */
  readonly withGate: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    restore?: (wait: Effect.Effect<void>) => Effect.Effect<void>,
  ) => Effect.Effect<A, E, R>;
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

  const waitForSlot = Effect.gen(function* () {
    const lastLaunchAt = yield* Ref.get(lastLaunchAtRef);
    if (lastLaunchAt === undefined) return;
    let remaining = lastLaunchAt + graceMs - (yield* clock.nowMillis);
    while (remaining > 0) {
      yield* clock.sleep(Math.ceil(remaining));
      remaining = lastLaunchAt + graceMs - (yield* clock.nowMillis);
    }
  });

  const withGate: ClaudeLaunchGate["withGate"] = (launch, restore) =>
    semaphore.withPermit(
      (restore?.(waitForSlot) ?? waitForSlot).pipe(
        Effect.andThen(
          launch.pipe(
            Effect.ensuring(
              clock.nowMillis.pipe(Effect.flatMap((now) => Ref.set(lastLaunchAtRef, now))),
            ),
          ),
        ),
      ),
    );

  return { acquire: withGate(Effect.void), withGate };
});

/** Process-wide shared gate so concurrent launches across multiple Claude accounts stagger cleanly. */
export const sharedClaudeLaunchGate: ClaudeLaunchGate = Effect.runSync(makeClaudeLaunchGate());
