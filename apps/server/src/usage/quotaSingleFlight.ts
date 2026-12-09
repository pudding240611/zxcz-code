import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

export const makeQuotaSingleFlight = Effect.fn("QuotaSingleFlight.make")(function* <Key>() {
  const scope = yield* Scope.Scope;
  const pending = new Map<Key, Deferred.Deferred<void>>();
  return Effect.fn("QuotaSingleFlight.run")(function* (key: Key, refresh: Effect.Effect<void>) {
    const completion = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const existing = pending.get(key);
        if (existing) return existing;
        const next = Deferred.makeUnsafe<void>();
        pending.set(key, next);
        yield* restore(refresh).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => pending.delete(key)).pipe(Effect.andThen(Deferred.done(next, exit))),
          ),
          Effect.forkIn(scope),
        );
        return next;
      }),
    );
    yield* Deferred.await(completion);
  });
});
