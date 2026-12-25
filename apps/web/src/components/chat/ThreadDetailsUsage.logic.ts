import {
  EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageEstimate,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubHasUnreadRoutes,
  hubRoutes,
  instanceHubs,
  resolveInstanceQuotaSource,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  isUnlimitedHttpBalanceWindow,
  limitsNotice,
  localUsageEstimate,
} from "@t3tools/shared/usageLimitsCopy";

export type ThreadDetailsLimits =
  | {
      readonly kind: "linkIssue";
      readonly issue: NonNullable<ReturnType<typeof resolveInstanceQuotaSource>["issue"]>;
    }
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "estimate"; readonly estimate: ServerProviderUsageEstimate }
  | {
      readonly kind: "pool";
      readonly windows: readonly LimitPoolWindow[];
      readonly incomplete?: true;
    };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider || provider.quotaMode === "off") return null;
  if (provider.driver === "antigravity") {
    if (!provider.enabled) return null;
    const estimate = localUsageEstimate(provider);
    if (estimate) return { kind: "estimate", estimate };
    return provider.quotaMode === "provider_reported" && provider.usageLimits
      ? { kind: "instance", limits: provider.usageLimits }
      : null;
  }
  if (provider.quotaMode === "local_estimate") return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  if (report?.linkIssue) return { kind: "linkIssue", issue: report.linkIssue };
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    provider.usageLimits;
  const hubs = instanceHubs(provider, sources);
  if (hubs.length > 0 && (!own || limitsNotice(own) !== null)) {
    const pool = hubPool(provider.driver, model, providers, hubs, now);
    if (pool) return pool;
    if (provider.quotaMode === "linked_source") return { kind: "linkIssue", issue: "unavailable" };
  }
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return own ? { kind: "instance", limits: own } : null;
}

export interface ThreadHttpQuota {
  readonly key: string;
  readonly accountLabel: string;
  readonly window: ServerProviderUsageWindow;
  readonly remainingBalanceUsd?: number;
  readonly totalBalanceUsd?: number;
  readonly unlimited?: boolean;
}

export function resolveThreadHttpQuotas(
  providerOrInstanceId: ServerProvider | ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
): ReadonlyArray<ThreadHttpQuota> {
  if (providerOrInstanceId === null) return [];
  if (typeof providerOrInstanceId !== "string" && providerOrInstanceId.driver === "antigravity") {
    return [];
  }
  const providerInstanceId =
    typeof providerOrInstanceId === "string"
      ? providerOrInstanceId
      : providerOrInstanceId.instanceId;
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
                ...(account.remainingBalanceUsd !== undefined
                  ? { remainingBalanceUsd: account.remainingBalanceUsd }
                  : {}),
                ...(account.totalBalanceUsd !== undefined
                  ? { totalBalanceUsd: account.totalBalanceUsd }
                  : {}),
                ...(isUnlimitedHttpBalanceWindow(account, window) ? { unlimited: true } : {}),
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const incomplete =
    sources.some((source) => hubHasUnreadRoutes(source, model)) ||
    routed.some((source) =>
      source.accounts.some((account) => limitsNotice(account.usageLimits) !== null),
    );
  return pools.length > 0
    ? {
        kind: "pool",
        windows: pools.flatMap(displayLimitWindows),
        ...(incomplete ? { incomplete: true } : {}),
      }
    : null;
}

export function poolSources(window: LimitPoolWindow) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
