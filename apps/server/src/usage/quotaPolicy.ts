import {
  ProviderDriverKind,
  type ProviderInstanceId,
  resolveProviderInstanceEnabled,
  resolveProviderQuotaMode,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerSettings,
  type UsageLimitSourceConfig,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { canonicalQuotaEndpoint, matchingQuotaSourceIds } from "@t3tools/shared/usageLimits";

export function resolveQuotaPolicy(
  instance: Pick<ProviderInstanceConfig, "driver" | "quotaMode">,
  enabled: boolean,
  endpoint?: string,
) {
  const mode = resolveProviderQuotaMode(instance.driver, instance.quotaMode, endpoint);
  return {
    mode,
    readNative: enabled && mode === "provider_reported",
    readLinked: enabled && instance.driver !== "antigravity" && mode === "linked_source",
  };
}

function canReadLinkedQuota(
  settings: ServerSettings,
  driver: ProviderDriverKind,
  endpoint: string,
  instanceId?: ProviderInstanceId,
): boolean {
  const instance = instanceId === undefined ? undefined : settings.providerInstances[instanceId];
  if (instanceId !== undefined && instance === undefined && String(instanceId) !== driver)
    return false;
  const config = instance ?? { driver };
  return (
    config.driver === driver &&
    resolveQuotaPolicy(config, resolveProviderInstanceEnabled(config), endpoint).readLinked
  );
}

export function canReadCpaQuota(
  source: { readonly allowedProviders?: UsageLimitSourceConfig["allowedProviders"] },
  driver: ProviderDriverKind,
  hasHubQuota = false,
): boolean {
  if (driver === "antigravity") {
    return hasHubQuota && source.allowedProviders?.includes(driver) === true;
  }
  return (
    ["codex", "claudeAgent", "grok"].includes(driver) &&
    (source.allowedProviders === undefined || source.allowedProviders.includes(driver))
  );
}

export function quotaLinkRouteChanged(
  instance: ProviderInstanceConfig,
  auth: ServerProvider["auth"],
): boolean {
  if (auth.status !== "authenticated") return false;
  const route = auth.endpoint && canonicalQuotaEndpoint(auth.endpoint);
  const account = instance.linkedUsageSourceAccount;
  return (
    (instance.linkedUsageSourceEndpoint !== undefined &&
      instance.linkedUsageSourceEndpoint !== route) ||
    (account !== undefined &&
      (["email", "profileId", "workspaceId"] as const).some(
        (field) =>
          account[field] !== undefined &&
          auth[field] !== undefined &&
          account[field] !== auth[field],
      ))
  );
}

export function resolveLinkedQuotaSourceId(
  settings: ServerSettings,
  driver: ProviderDriverKind,
  endpoint: string,
  instanceId?: ProviderInstanceId,
  auth?: ServerProvider["auth"],
): UsageLimitSourceId | undefined {
  if (!canReadLinkedQuota(settings, driver, endpoint, instanceId)) return undefined;
  const instance = instanceId === undefined ? undefined : settings.providerInstances[instanceId];
  if (instance?.linkedUsageSourceInvalidated !== undefined) return undefined;
  if (instance && auth && quotaLinkRouteChanged(instance, auth)) return undefined;
  if (
    instance?.linkedUsageSourceEndpoint !== undefined &&
    instance.linkedUsageSourceEndpoint !== canonicalQuotaEndpoint(endpoint)
  )
    return undefined;
  const matches =
    instance?.linkedUsageSourceId === undefined
      ? matchingQuotaSourceIds(endpoint, settings.usageLimitSources)
      : [instance.linkedUsageSourceId];
  const [id] = matches;
  if (id === undefined || matches.length !== 1) return undefined;
  const source = settings.usageLimitSources[id];
  return source?.kind === "cliproxy" && source.enabled ? id : undefined;
}
