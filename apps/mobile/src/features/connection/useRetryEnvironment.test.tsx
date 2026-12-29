import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentRegistry,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AtomRegistry } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  environment: undefined as
    | Pick<
        EnvironmentRegistry.EnvironmentRegistry["Service"],
        "entries" | "retryNow" | "setEnabled" | "state"
      >
    | undefined,
}));

vi.mock("../../connection/runtime", async () => {
  const { Atom } = await import("effect/reactivity");
  const Layer = await import("effect/Layer");
  const { EnvironmentRegistry } = await import("@t3tools/client-runtime/connection");
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.suspend(() =>
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          fixture.environment as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
        ),
      ),
    ),
  };
});

import {
  useGuardedRetryEnvironment,
  useProviderDeepLinkRetryEnvironment,
  useRetryEnvironment,
} from "./useRetryEnvironment";

const environmentId = EnvironmentId.make("retry-environment");

describe("useRetryEnvironment", () => {
  it.effect.each([
    { enabled: false, retries: 0 },
    { enabled: true, retries: 1 },
  ])("Retry now with the environment enabled: $enabled", ({ enabled, retries }) =>
    Effect.gen(function* () {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const target = new PrimaryConnectionTarget({
        environmentId,
        label: "Retry",
        httpBaseUrl: "https://retry.test",
        wsBaseUrl: "wss://retry.test",
      });
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map([[environmentId, { target, profile: Option.none(), enabled }]]));
      let retryCount = 0;
      fixture.environment = {
        entries,
        state: () =>
          Effect.succeed({
            phase: "backoff",
            attempt: 1,
            retryAtMs: 1_000_000,
          } as unknown as SupervisorConnectionState),
        retryNow: () =>
          Effect.sync(() => {
            retryCount += 1;
          }),
        setEnabled: (id, next) =>
          SubscriptionRef.update(entries, (current) =>
            new Map(current).set(id, { ...current.get(id)!, enabled: next }),
          ),
      };

      const registry = AtomRegistry.make();
      const root = createRoot(document.createElement("div"));
      using _mounted = {
        [Symbol.dispose]() {
          act(() => root.unmount());
          registry.dispose();
        },
      };
      let retryEnvironment!: ReturnType<typeof useRetryEnvironment>;
      function Probe() {
        const value = useRetryEnvironment();
        useLayoutEffect(() => {
          retryEnvironment = value;
        });
        return null;
      }
      yield* Effect.promise(async () => {
        await act(async () =>
          root.render(
            <RegistryContext value={registry}>
              <Probe />
            </RegistryContext>,
          ),
        );
        await act(async () => {
          await retryEnvironment(environmentId);
        });
      });

      const entry = (yield* SubscriptionRef.get(entries)).get(environmentId);
      expect({ enabled: entry?.enabled, retries: retryCount }).toEqual({ enabled: true, retries });
    }),
  );

  it.effect(
    "skips retryNow at execution time when supervisor transitions to connecting while the command is queued",
    () =>
      Effect.gen(function* () {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        const target = new PrimaryConnectionTarget({
          environmentId,
          label: "Retry",
          httpBaseUrl: "https://retry.example.test",
          wsBaseUrl: "wss://retry.example.test",
        });
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map([[environmentId, { target, profile: Option.none(), enabled: true }]]));
        const firstRetryStarted = yield* Deferred.make<void>();
        const releaseFirstRetry = yield* Deferred.make<void>();
        let liveState = {
          phase: "backoff",
          attempt: 1,
          retryAtMs: 1_000_000,
          lastFailure: { reason: "timeout" },
        } as unknown as SupervisorConnectionState;
        let retryCount = 0;

        fixture.environment = {
          entries,
          state: () => Effect.sync(() => liveState),
          retryNow: () =>
            Effect.gen(function* () {
              retryCount += 1;
              if (retryCount === 1) {
                yield* Deferred.succeed(firstRetryStarted, undefined);
                yield* Deferred.await(releaseFirstRetry);
              }
            }),
          setEnabled: (id, next) =>
            SubscriptionRef.update(entries, (current) =>
              new Map(current).set(id, { ...current.get(id)!, enabled: next }),
            ),
        };

        const registry = AtomRegistry.make();
        const root = createRoot(document.createElement("div"));
        using _mounted = {
          [Symbol.dispose]() {
            act(() => root.unmount());
            registry.dispose();
          },
        };
        let guardedRetry!: ReturnType<typeof useGuardedRetryEnvironment>;
        function Probe() {
          const value = useGuardedRetryEnvironment();
          useLayoutEffect(() => {
            guardedRetry = value;
          });
          return null;
        }

        yield* Effect.promise(async () => {
          await act(async () =>
            root.render(
              <RegistryContext value={registry}>
                <Probe />
              </RegistryContext>,
            ),
          );
        });

        // Start first retry while in backoff; it blocks in the serial scheduler.
        const firstPromise = guardedRetry(environmentId);
        yield* Deferred.await(firstRetryStarted);

        // Queue a second retry while the first is in flight, then transition live state to connecting.
        const secondPromise = guardedRetry(environmentId);
        liveState = { phase: "connecting", attempt: 2 } as unknown as SupervisorConnectionState;
        yield* Deferred.succeed(releaseFirstRetry, undefined);

        yield* Effect.promise(() => Promise.all([firstPromise, secondPromise]));
        expect(retryCount).toBe(1);

        // Also verify approval-pending and connected skip retryNow at execution time.
        liveState = {
          phase: "backoff",
          attempt: 2,
          retryAtMs: 1_000_000,
          lastFailure: { reason: "approval-pending" },
        } as unknown as SupervisorConnectionState;
        yield* Effect.promise(() => guardedRetry(environmentId));
        expect(retryCount).toBe(1);

        liveState = { phase: "connected" } as unknown as SupervisorConnectionState;
        yield* Effect.promise(() => guardedRetry(environmentId));
        expect(retryCount).toBe(1);
      }),
  );

  it.effect(
    "re-checks live supervisor state inside retryProviderDeepLinkNow so queued retries skip in-flight handshakes while allowing offline retries",
    () =>
      Effect.gen(function* () {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        const target = new PrimaryConnectionTarget({
          environmentId,
          label: "Deep Link Retry",
          httpBaseUrl: "https://retry.example.test",
          wsBaseUrl: "wss://retry.example.test",
        });
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map([[environmentId, { target, profile: Option.none(), enabled: true }]]));
        const firstRetryStarted = yield* Deferred.make<void>();
        const releaseFirstRetry = yield* Deferred.make<void>();
        let liveState = { phase: "offline" } as unknown as SupervisorConnectionState;
        let retryCount = 0;

        fixture.environment = {
          entries,
          state: () => Effect.sync(() => liveState),
          retryNow: () =>
            Effect.gen(function* () {
              retryCount += 1;
              if (retryCount === 1) {
                yield* Deferred.succeed(firstRetryStarted, undefined);
                yield* Deferred.await(releaseFirstRetry);
              }
            }),
          setEnabled: (id, next) =>
            SubscriptionRef.update(entries, (current) =>
              new Map(current).set(id, { ...current.get(id)!, enabled: next }),
            ),
        };

        const registry = AtomRegistry.make();
        const root = createRoot(document.createElement("div"));
        using _mounted = {
          [Symbol.dispose]() {
            act(() => root.unmount());
            registry.dispose();
          },
        };
        let deepLinkRetry!: ReturnType<typeof useProviderDeepLinkRetryEnvironment>;
        function Probe() {
          const value = useProviderDeepLinkRetryEnvironment();
          useLayoutEffect(() => {
            deepLinkRetry = value;
          });
          return null;
        }

        yield* Effect.promise(async () => {
          await act(async () =>
            root.render(
              <RegistryContext value={registry}>
                <Probe />
              </RegistryContext>,
            ),
          );
        });

        // First retry executes when offline; second queued retry sees liveState become connecting and skips.
        const firstPromise = deepLinkRetry(environmentId);
        yield* Deferred.await(firstRetryStarted);

        const secondPromise = deepLinkRetry(environmentId);
        liveState = { phase: "connecting", attempt: 2 } as unknown as SupervisorConnectionState;
        yield* Deferred.succeed(releaseFirstRetry, undefined);

        yield* Effect.promise(() => Promise.all([firstPromise, secondPromise]));
        expect(retryCount).toBe(1);

        // Connected, approval-pending, and unsupported also skip at command execution time.
        for (const blockedState of [
          { phase: "connected" },
          { phase: "backoff", lastFailure: { reason: "approval-pending" } },
          { phase: "blocked", lastFailure: { reason: "unsupported" } },
        ]) {
          liveState = blockedState as unknown as SupervisorConnectionState;
          yield* Effect.promise(() => deepLinkRetry(environmentId));
        }
        expect(retryCount).toBe(1);
      }),
  );
});
