import type {
  ProviderBillingKind,
  ProviderRoutingPriority,
  ServerConfig,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { resolveProviderBillingKind } from "@t3tools/contracts";
import { resolveInstanceQuotaSource } from "@t3tools/shared/usageLimits";
import {
  formatQuotaBalancePair,
  isUnlimitedHttpBalanceWindow,
  providerBillingKindLabel,
} from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export type ProviderQuotaTone = "normal" | "warning" | "critical";

export interface ProviderQuotaSummary {
  readonly hasData: boolean;
  readonly headline: string | null;
  readonly tone: ProviderQuotaTone;
  readonly billingKind: ProviderBillingKind;
  readonly billingLabel: string;
  readonly balanceText: string | null;
  readonly remainingPercent: number | null;
  readonly routingPriority: ProviderRoutingPriority | null;
  readonly autoRedeemEnabled: boolean;
  readonly peerAccountCount: number;
  readonly fallbackModelCount: number;
  readonly failoverText: string | null;
}

function tightestWindowRemainingPercent(
  windows: ReadonlyArray<Pick<ServerProviderUsageWindow, "usedPercent">>,
): number | null {
  if (windows.length === 0) return null;
  let maxUsed = -1;
  for (const window of windows) {
    if (Number.isFinite(window.usedPercent) && window.usedPercent > maxUsed) {
      maxUsed = window.usedPercent;
    }
  }
  if (maxUsed < 0) return null;
  return Math.max(0, Math.min(100, Math.round(100 - maxUsed)));
}

function toneForRemainingPercent(remainingPercent: number | null): ProviderQuotaTone {
  if (remainingPercent === null) return "normal";
  if (remainingPercent <= 5) return "critical";
  if (remainingPercent <= 20) return "warning";
  return "normal";
}

export function resolveProviderQuotaSummary(input: {
  readonly provider: ServerProvider | null | undefined;
  readonly serverConfig: ServerConfig | null | undefined;
  readonly locale?: string | undefined;
  readonly resolve?: MessageResolver | undefined;
}): ProviderQuotaSummary | null {
  const { provider, serverConfig, locale } = input;
  if (!provider || !serverConfig) return null;
  const resolve = input.resolve ?? m;
  const instanceSettings = serverConfig.settings.providerInstances[provider.instanceId];
  const billingKind = resolveProviderBillingKind(instanceSettings, provider.driver);
  const billingLabel = providerBillingKindLabel(billingKind, resolve);
  const routingPriority = instanceSettings?.routingPriority ?? null;
  const autoRedeemEnabled =
    provider.driver === "codex" &&
    billingKind === "subscription" &&
    instanceSettings?.autoRedeemResetCredits === true;

  const sources = serverConfig.usageLimitSources ?? [];
  let balanceText: string | null = null;
  let httpRemainingPercent: number | null = null;

  if (provider.driver !== "antigravity") {
    for (const source of sources) {
      if (source.kind !== "http") continue;
      for (const account of source.quotaAccounts ?? []) {
        if (account.providerInstanceId !== provider.instanceId) continue;
        const pair = formatQuotaBalancePair(account, locale);
        if (pair !== null) {
          balanceText = pair;
          if (
            account.remainingBalanceUsd !== undefined &&
            account.totalBalanceUsd !== undefined &&
            account.totalBalanceUsd > 0
          ) {
            httpRemainingPercent = Math.max(
              0,
              Math.min(
                100,
                Math.round((account.remainingBalanceUsd / account.totalBalanceUsd) * 100),
              ),
            );
          } else if (
            account.remainingBalanceUsd !== undefined &&
            account.remainingBalanceUsd <= 0
          ) {
            httpRemainingPercent = 0;
          }
          break;
        }
        const unlimitedWindow = account.windows.find((window) =>
          isUnlimitedHttpBalanceWindow(account, window),
        );
        if (unlimitedWindow) {
          balanceText = resolve(msg("Unlimited"));
          httpRemainingPercent = 100;
          break;
        }
        const pct = tightestWindowRemainingPercent(account.windows);
        if (pct !== null && httpRemainingPercent === null) {
          httpRemainingPercent = pct;
        }
      }
      if (balanceText !== null) break;
    }
  }

  let quotaRemainingPercent: number | null = null;
  if (provider.usageLimits && !provider.usageLimits.unavailable) {
    quotaRemainingPercent = tightestWindowRemainingPercent(provider.usageLimits.windows);
  } else {
    const linked = resolveInstanceQuotaSource(provider, sources);
    if (linked.source) {
      const linkedWindows = linked.source.accounts.flatMap((account) =>
        account.usageLimits.unavailable ? [] : account.usageLimits.windows,
      );
      quotaRemainingPercent = tightestWindowRemainingPercent(linkedWindows);
    }
  }

  const remainingPercent =
    balanceText !== null ? httpRemainingPercent : (quotaRemainingPercent ?? httpRemainingPercent);

  const peerAccountCount = Math.max(
    0,
    serverConfig.providers.filter(
      (candidate) =>
        candidate.enabled &&
        candidate.driver === provider.driver &&
        candidate.instanceId !== provider.instanceId,
    ).length,
  );
  const fallbackModelCount =
    serverConfig.settings.modelOrchestration.primaryOrchestratorFallbacks?.length ?? 0;

  let failoverText: string | null = null;
  if (peerAccountCount > 0 && fallbackModelCount > 0) {
    failoverText = resolve(
      msg("Auto-failover · {accounts} backup accounts · {models} fallback models", {
        accounts: peerAccountCount,
        models: fallbackModelCount,
      }),
    );
  } else if (peerAccountCount > 0) {
    failoverText = resolve(
      msg(
        "Auto-failover · {count, plural, one {{count} backup account} other {{count} backup accounts}}",
        { count: peerAccountCount },
      ),
    );
  } else if (fallbackModelCount > 0) {
    failoverText = resolve(
      msg("{count, plural, one {{count} fallback model} other {{count} fallback models}}", {
        count: fallbackModelCount,
      }),
    );
  }

  const headline =
    balanceText !== null
      ? balanceText
      : remainingPercent !== null
        ? remainingPercent === 0
          ? resolve(msg("Quota exhausted"))
          : resolve(msg("{percent}% left", { percent: remainingPercent }))
        : failoverText !== null
          ? resolve(msg("Auto-failover"))
          : null;

  const tone = toneForRemainingPercent(remainingPercent);
  const hasData =
    headline !== null || failoverText !== null || autoRedeemEnabled || routingPriority !== null;

  return {
    hasData,
    headline,
    tone,
    billingKind,
    billingLabel,
    balanceText,
    remainingPercent,
    routingPriority,
    autoRedeemEnabled,
    peerAccountCount,
    fallbackModelCount,
    failoverText,
  };
}
