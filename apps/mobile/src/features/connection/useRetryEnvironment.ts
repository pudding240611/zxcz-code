import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";

import {
  environmentCatalog,
  retryBackoffNow,
  retryProviderDeepLinkNow,
} from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";

export function useRetryEnvironment() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const setEnabled = useAtomCommand(environmentCatalog.setEnabled, "environment toggle");

  return (environmentId: EnvironmentId) =>
    // A retry does nothing while the environment is switched off.
    catalog.entries.get(environmentId)?.enabled === false
      ? setEnabled({ environmentId, enabled: true })
      : retryNow(environmentId);
}

/** Retries an environment only if its live supervisor state at execution time is still recoverable (not connecting/connected/offline/awaiting approval). */
export function useGuardedRetryEnvironment() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const retryBackoff = useAtomCommand(retryBackoffNow, "environment retry");
  const setEnabled = useAtomCommand(environmentCatalog.setEnabled, "environment toggle");

  return (environmentId: EnvironmentId) =>
    catalog.entries.get(environmentId)?.enabled === false
      ? setEnabled({ environmentId, enabled: true })
      : retryBackoff(environmentId);
}

/** Reconnects a deep-linked provider environment while re-checking live supervisor state at command execution time. */
export function useProviderDeepLinkRetryEnvironment() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const retryDeepLink = useAtomCommand(retryProviderDeepLinkNow, "environment retry");
  const setEnabled = useAtomCommand(environmentCatalog.setEnabled, "environment toggle");

  return (environmentId: EnvironmentId) =>
    catalog.entries.get(environmentId)?.enabled === false
      ? setEnabled({ environmentId, enabled: true })
      : retryDeepLink(environmentId);
}
