import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

export class UpdateAdmission extends Context.Reference<
  ReturnType<typeof makeUpdateAdmission> | undefined
>("t3/cloud/UpdateAdmission", { defaultValue: () => undefined }) {}

export function makeUpdateAdmission() {
  let inFlight = 0;
  let fence: Deferred.Deferred<void> | undefined;

  const admit = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let closed = fence;
        while (closed !== undefined) {
          yield* restore(Deferred.await(closed));
          closed = fence;
        }
        inFlight += 1;
        return yield* restore(work).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlight -= 1;
            }),
          ),
        );
      }),
    );

  const tryHandoff = Effect.fn("UpdateAdmission.tryHandoff")(function* <A, E, R>(
    handoff: Effect.Effect<Option.Option<A>, E, R>,
  ) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (fence !== undefined || inFlight !== 0) return Option.none<A>();
        const closed = Deferred.makeUnsafe<void>();
        fence = closed;
        return yield* restore(handoff).pipe(
          Effect.onExit((exit) =>
            exit._tag === "Success" && Option.isSome(exit.value)
              ? Effect.void
              : Effect.sync(() => {
                  fence = undefined;
                  Deferred.doneUnsafe(closed, Exit.void);
                }),
          ),
        );
      }),
    );
  });

  return { admit, tryHandoff };
}

export const withUpdateAdmission = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.flatMap(UpdateAdmission, (admission) => admission?.admit(work) ?? work);
