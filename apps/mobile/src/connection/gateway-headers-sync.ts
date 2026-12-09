import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  clearAllEnvironmentGatewayHeaders,
  setEnvironmentGatewayHeaders,
} from "../lib/environmentGatewayHeaders";
import { sweepGatewayAssetCache } from "../lib/gatewayCachedAsset";

export const layerGatewayHeadersSync = Layer.effectDiscard(
  Effect.gen(function* () {
    const layerScope = yield* Scope.Scope;
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const watchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();

    const syncEnvironment = (environmentId: EnvironmentId) =>
      registry
        .followStream(
          environmentId,
          Stream.unwrap(
            Effect.map(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) => {
              const publishCurrent = Effect.gen(function* () {
                const state = yield* SubscriptionRef.get(supervisor.state);
                const prepared = yield* SubscriptionRef.get(supervisor.prepared);
                if (
                  state.phase === "connected" &&
                  Option.isSome(prepared) &&
                  prepared.value.gatewayHeaders !== undefined &&
                  Object.keys(prepared.value.gatewayHeaders).length > 0
                ) {
                  setEnvironmentGatewayHeaders(environmentId, {
                    httpBaseUrl: prepared.value.httpBaseUrl,
                    gatewayHeaders: prepared.value.gatewayHeaders,
                  });
                } else {
                  setEnvironmentGatewayHeaders(environmentId, null);
                }
              });
              return Stream.merge(
                SubscriptionRef.changes(supervisor.state).pipe(Stream.as(undefined)),
                SubscriptionRef.changes(supervisor.prepared).pipe(Stream.as(undefined)),
              ).pipe(Stream.mapEffect(() => publishCurrent));
            }),
          ),
        )
        .pipe(
          Stream.runDrain,
          Effect.ensuring(
            Effect.sync(() => {
              setEnvironmentGatewayHeaders(environmentId, null);
            }),
          ),
          Effect.ignore,
        );

    const reconcile = Effect.fnUntraced(function* (environmentIds: ReadonlySet<EnvironmentId>) {
      for (const [environmentId, fiber] of watchers) {
        if (!environmentIds.has(environmentId)) {
          watchers.delete(environmentId);
          setEnvironmentGatewayHeaders(environmentId, null);
          yield* Fiber.interrupt(fiber);
        }
      }
      for (const environmentId of environmentIds) {
        if (!watchers.has(environmentId)) {
          const fiber = yield* Effect.forkIn(syncEnvironment(environmentId), layerScope);
          watchers.set(environmentId, fiber);
        }
      }
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        clearAllEnvironmentGatewayHeaders();
      }),
    );

    void sweepGatewayAssetCache();
    yield* reconcile(new Set((yield* SubscriptionRef.get(registry.entries)).keys()));
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) => reconcile(new Set(entries.keys()))),
      Effect.forkIn(layerScope),
    );
  }),
);
