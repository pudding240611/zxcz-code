import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { Atom, AtomRegistry } from "effect/reactivity";

import { isProviderAuthHealthy } from "../settings/providerAuthExpiry";

// Outer key: `${environmentId}\u0000${providerInstanceId}`; inner map: threadId -> failureSignature.
const dismissedByProvider = new Map<string, Map<ThreadId, string>>();
const dismissalListeners = new Set<() => void>();

function providerScopeKey(
  environmentId: EnvironmentId,
  providerInstanceId: ProviderInstanceId,
): string {
  return `${environmentId}\u0000${providerInstanceId}`;
}

function notifyDismissalListeners(): void {
  for (const listener of dismissalListeners) listener();
}

export function subscribeProviderAuthExpiryDismissals(listener: () => void): () => void {
  dismissalListeners.add(listener);
  return () => {
    dismissalListeners.delete(listener);
  };
}

export function getDismissedProviderAuthExpirySignature(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
): string | undefined {
  return dismissedByProvider
    .get(providerScopeKey(environmentId, providerInstanceId))
    ?.get(threadId);
}

export function dismissProviderAuthExpiry(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  failureSignature: string,
): void {
  const key = providerScopeKey(environmentId, providerInstanceId);
  let byThread = dismissedByProvider.get(key);
  if (!byThread) {
    byThread = new Map();
    dismissedByProvider.set(key, byThread);
  }
  if (byThread.get(threadId) === failureSignature) return;
  byThread.set(threadId, failureSignature);
  notifyDismissalListeners();
}

/** Clears historical dismissals across all threads once a provider instance returns to healthy auth. */
export function syncProviderAuthExpiryDismissals(
  providersByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>,
): void {
  let changed = false;
  for (const [environmentId, providers] of providersByEnvironment) {
    for (const provider of providers) {
      if (!isProviderAuthHealthy(provider)) continue;
      if (dismissedByProvider.delete(providerScopeKey(environmentId, provider.instanceId))) {
        changed = true;
      }
    }
  }
  if (changed) notifyDismissalListeners();
}

export function subscribeProviderAuthExpiryDismissalSync(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly providersByEnvironmentAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>
  >;
}): () => void {
  return input.registry.subscribe(
    input.providersByEnvironmentAtom,
    syncProviderAuthExpiryDismissals,
    { immediate: true },
  );
}

export function resetProviderAuthExpiryDismissalsForTests(): void {
  dismissedByProvider.clear();
  notifyDismissalListeners();
}
