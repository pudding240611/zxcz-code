import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { createEnvironmentCatalogAtoms } from "@t3tools/client-runtime/state/connections";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { canTriggerProviderDeepLinkReconnect } from "../features/settings/providerAuthExpiry";
import { canManualRetrySupervisorState } from "../features/threads/floating-working-status";
import { connectionAtomRuntime } from "./runtime";

export const environmentCatalog = createEnvironmentCatalogAtoms(connectionAtomRuntime);

const guardedRetryScheduler = createAtomCommandScheduler();

/** Reads live supervisor state at command execution time so queued retries never interrupt an active handshake. */
export const retryBackoffNow = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile-connection:retry-backoff-now",
  scheduler: guardedRetryScheduler,
  concurrency: { mode: "serial", key: (environmentId: EnvironmentId) => environmentId },
  execute: Effect.fn("mobileConnection.retryBackoffNow")(function* (environmentId: EnvironmentId) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const liveState = yield* Effect.option(registry.state(environmentId));
    if (Option.isNone(liveState) || !canManualRetrySupervisorState(liveState.value)) {
      return;
    }
    yield* registry.retryNow(environmentId);
  }),
});

/** Re-checks live supervisor state inside the command body so queued deep-link reconnects never interrupt an active handshake. */
export const retryProviderDeepLinkNow = createRuntimeCommand(connectionAtomRuntime, {
  label: "mobile-connection:retry-provider-deep-link-now",
  scheduler: guardedRetryScheduler,
  concurrency: { mode: "serial", key: (environmentId: EnvironmentId) => environmentId },
  execute: Effect.fn("mobileConnection.retryProviderDeepLinkNow")(function* (
    environmentId: EnvironmentId,
  ) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const liveState = yield* Effect.option(registry.state(environmentId));
    if (Option.isNone(liveState) || !canTriggerProviderDeepLinkReconnect(liveState.value)) {
      return;
    }
    yield* registry.retryNow(environmentId);
  }),
});
