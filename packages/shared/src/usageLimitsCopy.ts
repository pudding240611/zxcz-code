import type {
  HttpQuotaAccount,
  ProviderBillingKind,
  ProviderQuotaMode,
  ProviderConsumeResetCreditInput,
  ServerProvider,
  ServerProviderResetCredits,
  ServerProviderUsageEstimate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitsReport,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { formatUsd } from "./usageFormat.ts";
import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  instanceHubs,
  type LimitPool,
  type LimitPresentations,
  providersWithLimits,
  type quotaSourceOptions,
  type ResetCreditChoice,
  resetCountdown,
  unshownFailedHubAccounts,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function providerBillingKindLabel(
  billingKind: ProviderBillingKind,
  resolve: MFunctionType = mFallback,
): string {
  switch (billingKind) {
    case "subscription":
      return resolve(msg("Subscription"));
    case "balance_relay":
      return resolve(msg("Balance relay"));
  }
}

/** @public */
export function formatQuotaBalancePair(
  account: Pick<typeof HttpQuotaAccount.Type, "remainingBalanceUsd" | "totalBalanceUsd">,
  locale?: string,
): string | null {
  if (account.remainingBalanceUsd === undefined) return null;
  const remaining = formatUsd(account.remainingBalanceUsd, locale);
  return account.totalBalanceUsd !== undefined
    ? `${remaining} / ${formatUsd(account.totalBalanceUsd, locale)}`
    : remaining;
}

/** @public */
export function isUnlimitedHttpBalanceWindow(
  account: Pick<typeof HttpQuotaAccount.Type, "remainingBalanceUsd" | "totalBalanceUsd">,
  window: Pick<ServerProviderUsageWindow, "id" | "usedPercent">,
): boolean {
  return (
    account.remainingBalanceUsd === undefined &&
    account.totalBalanceUsd === undefined &&
    window.id === "balance" &&
    window.usedPercent === 0
  );
}

export function quotaModeLabel(
  mode: ProviderQuotaMode,
  resolve: MFunctionType = mFallback,
): string {
  switch (mode) {
    case "off":
      return resolve(msg("Off", { $context: "disabled quota mode" }));
    case "local_estimate":
      return resolve(msg("Local estimate"));
    case "provider_reported":
      return resolve(msg("Provider-reported quota"));
    case "linked_source":
      return resolve(msg("Linked quota source"));
  }
}

export function antigravityQuotaModeDescription(
  mode: ProviderQuotaMode,
  resolve: MFunctionType = mFallback,
) {
  switch (mode) {
    case "off":
      return resolve(msg("Quota checks are off."));
    case "local_estimate":
      return resolve(msg("Estimates usage from this environment with zero quota requests."));
    case "provider_reported":
      return resolve(
        msg("Checks your Google quota with the official {command} command.", {
          command: "agy usage --json",
        }),
      );
    case "linked_source":
      return undefined;
  }
}

export function providerReportedQuotaTitle(provider: string, resolve: MFunctionType = mFallback) {
  return resolve(msg("{provider} · Provider-reported", { provider }));
}

export function quotaWindowLabel(
  driver: ServerProvider["driver"] | undefined,
  window: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
  resolve: MFunctionType = mFallback,
) {
  if (driver !== "antigravity" || !/^(?:gemini|3p)-/.test(window.id)) return window.label;
  const group = window.label.replace(/ · (?:5-hour|Weekly)$/, "");
  if (!group || group === window.label) return window.label;
  if (window.kind === "session") return resolve(msg("{group} · 5-hour", { group }));
  if (window.kind === "weekly") return resolve(msg("{group} · Weekly", { group }));
  return window.label;
}

export function linkedQuotaSourceTitle(source: string, resolve: MFunctionType = mFallback) {
  return resolve(msg("{source} · Linked source", { source }));
}

export function latestAntigravityQuotaCheck({ driver, accounts }: LimitPool) {
  if (driver !== "antigravity") return undefined;
  let latest = accounts[0]?.limits.checkedAt;
  for (const { limits } of accounts) {
    if (latest !== undefined && Date.parse(limits.checkedAt) > Date.parse(latest)) {
      latest = limits.checkedAt;
    }
  }
  return latest;
}

export function linkedQuotaSourceLabels(
  presentations: LimitPresentations,
  options: ReturnType<typeof quotaSourceOptions>,
  driver: ServerProvider["driver"],
) {
  return [
    ...new Set(
      options.flatMap(({ environmentId, source, label }) => {
        const config = presentations.get(environmentId)?.serverConfig;
        if (!config) return [];
        const linked = config.providers.some(
          (provider) =>
            provider.enabled &&
            provider.driver === driver &&
            instanceHubs(provider, config.usageLimitSources ?? []).some(
              (hub) => hub.id === source.id,
            ),
        );
        return linked ? [label] : [];
      }),
    ),
  ];
}

export function localUsageEstimateTitle(resolve: MFunctionType = mFallback) {
  return resolve(msg("{provider} · Local estimate", { provider: "Antigravity" }));
}

export function localUsageEstimate(provider: ServerProvider | undefined) {
  return provider?.driver === "antigravity" &&
    provider.enabled &&
    provider.quotaMode === "local_estimate" &&
    provider.usageEstimate?.scope === "environment_local"
    ? provider.usageEstimate
    : undefined;
}

export function collectLocalUsageEstimates(presentations: LimitPresentations) {
  return [...presentations].flatMap(([environmentId, { entry, serverConfig }]) =>
    (serverConfig?.providers ?? []).flatMap((provider) => {
      const estimate = localUsageEstimate(provider);
      return estimate
        ? [
            {
              key: JSON.stringify([environmentId, provider.instanceId]),
              environmentLabel: entry.target.label,
              instanceLabel:
                !provider.displayName || provider.displayName.includes("@")
                  ? String(provider.instanceId)
                  : provider.displayName,
              estimate,
            },
          ]
        : [];
    }),
  );
}

export function localUsageEstimateDetails(
  estimate: ServerProviderUsageEstimate,
  formatTimestamp: (value: string) => string,
  resolve: MFunctionType = mFallback,
) {
  const percent = estimate.usedPercent === undefined ? undefined : Math.round(estimate.usedPercent);
  const summary =
    percent === undefined
      ? resolve(msg("Calibrating · this environment only"))
      : resolve(msg("≈{used}% used · this environment only", { used: percent }));
  const range =
    estimate.minPercent === undefined || estimate.maxPercent === undefined
      ? undefined
      : resolve(
          msg("Estimated range {min}–{max}%", {
            min: Math.floor(estimate.minPercent),
            max: Math.ceil(estimate.maxPercent),
          }),
        );
  const observation =
    estimate.state === "exhausted" ? resolve(msg("Quota exhaustion observed")) : undefined;
  const reset =
    estimate.reset.kind === "direct"
      ? resolve(msg("Retry after {time}", { time: formatTimestamp(estimate.reset.retryAfterAt) }))
      : estimate.reset.kind === "estimated"
        ? resolve(
            msg("Estimated reset around {time}", {
              time: formatTimestamp(estimate.reset.estimatedResetAt),
            }),
          )
        : resolve(msg("Reset unknown"));
  const counters =
    estimate.state === "calibrating" || percent === undefined
      ? resolve(
          msg(
            "{calls, plural, one {{calls} local call} other {{calls} local calls}} · {tokens, plural, one {{tokens} token} other {{tokens} tokens}}",
            {
              calls: estimate.localCalls,
              tokens: estimate.localTokens,
            },
          ),
        )
      : undefined;
  return { percent, summary, range, observation, reset, counters };
}

export function quotaCheckedLabel(
  checkedAt: string,
  formatTimestamp: (value: string) => string,
  resolve: MFunctionType = mFallback,
  multiple = false,
) {
  const time = formatTimestamp(checkedAt);
  return multiple
    ? resolve(msg("Latest check {time}", { time }))
    : resolve(msg("Last checked {time}", { time }));
}

export function quotaLinkIssueLabel(
  issue: NonNullable<UsageLimitsReport["linkIssue"]>,
  resolve: MFunctionType = mFallback,
) {
  switch (issue) {
    case "missing":
      return resolve(msg("Linked quota source is missing."));
    case "paused":
      return resolve(msg("Quota sync is paused."));
    case "unavailable":
      return resolve(msg("Linked quota source is unavailable."));
    case "ambiguous":
      return resolve(msg("Multiple hubs match this route. Choose a quota source."));
    case "changed":
      return resolve(msg("The provider route or account changed. Link the quota source again."));
  }
}

const CURSOR_USAGE_WINDOW_COPY: Readonly<
  Record<string, { readonly label: string; readonly description: string }>
> = {
  totalPercentUsed: {
    label: msg("Overall", { $context: "usage limit covering the whole plan" }),
    description: msg("All usage on your plan this billing cycle."),
  },
  autoPercentUsed: {
    label: msg("Cursor Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  apiPercentUsed: {
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
};

/** @public */
export function cursorUsageWindowDetails(
  id: string,
  pool: LimitPool,
  resolve: MFunctionType = mFallback,
) {
  const details = cursorUsageWindowDetailsBase(id, pool);
  const copy = CURSOR_USAGE_WINDOW_COPY[id];
  if (!details || !copy) return details;
  return {
    ...details,
    label: details.label === null ? null : resolve(copy.label),
    description: details.description === undefined ? undefined : resolve(copy.description),
  };
}

/** @public */
export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  resolve: MFunctionType = mFallback,
) {
  return collectExternalUsageLinksWith(presentations, (provider, environment) =>
    resolve(msg("{provider} on {environment}", { provider, environment })),
  );
}

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: MFunctionType = mFallback,
): string | null {
  switch (limits.unavailable?.diagnosticCode) {
    case "antigravity_cli_missing":
      return resolve(msg("Install the Antigravity CLI in provider settings to see limits."));
    case "antigravity_cli_unsupported":
      return resolve(
        msg("Update Antigravity to {version} or newer to see limits.", { version: "1.5.22" }),
      );
    case "antigravity_sign_in_required":
      return resolve(msg("Sign in with Google to see Antigravity limits."));
    case "antigravity_oauth_required":
      return resolve(msg("Antigravity limits require Google sign-in."));
    case "antigravity_account_verification_required":
      return resolve(
        msg(
          "Google requires account verification for Antigravity. Verify your account in your browser, then refresh limits.",
        ),
      );
    case "antigravity_usage_failed":
      return resolve(msg("Could not read Antigravity limits. Refresh limits to try again."));
  }
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? resolve(msg("This account has no subscription limits."));
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? resolve(msg("Could not read limits."));
  }
  return limits.windows.length === 0 ? resolve(msg("No limits reported.")) : null;
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: MFunctionType = mFallback,
): readonly string[] {
  return [...new Set(collectLimitNoticeRows(presentations, resolve).map(({ message }) => message))];
}

export function collectLimitNoticeRows(
  presentations: LimitPresentations,
  resolve: MFunctionType = mFallback,
) {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const notices = new Map<string, { key: string; message: string; actionUrl?: string }>();
  const addNotice = (message: string, action?: { key: string; url: string }) => {
    const key = action ? action.key : JSON.stringify([message]);
    notices.set(key, { key, message, ...(action ? { actionUrl: action.url } : {}) });
  };
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  for (const [environmentId, presentation] of presentations) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const limits = provider.usageLimits;
      const actionUrl = limits?.unavailable?.actionUrl;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        !actionUrl &&
        ((!limits.unavailable.message && !limits.unavailable.diagnosticCode) ||
          limits.externalUsage)
      ) {
        continue;
      }
      const notice = limits ? limitsNotice(limits, resolve) : null;
      const name = provider.displayName?.trim() || String(provider.driver);
      const verificationRequired =
        limits?.unavailable?.diagnosticCode === "antigravity_account_verification_required";
      const subject =
        (verificationRequired || actionUrl) && name !== provider.instanceId
          ? `${name} [${provider.instanceId}]`
          : name;
      if (notice) {
        addNotice(
          `${label(environmentLabel, subject)}: ${notice}`,
          actionUrl
            ? { key: JSON.stringify([environmentId, provider.instanceId]), url: actionUrl }
            : undefined,
        );
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        addNotice(`${label(environmentLabel, source.label)}: ${source.error}`);
      } else if (source.paused || source.pending) {
        continue;
      } else if (source.unreadProviders?.length) {
        addNotice(
          resolve(
            msg("{source}: Quotas are unread for {providers} accounts.", {
              source: label(environmentLabel, source.label),
              providers: source.unreadProviders.join(", "),
            }),
          ),
        );
      } else if (
        (source.kind === "http" ? (source.quotaAccounts?.length ?? 0) : source.accounts.length) ===
        0
      ) {
        addNotice(
          resolve(
            msg("{source}: No accounts reported.", {
              source: label(environmentLabel, source.label),
            }),
          ),
        );
      }
      for (const account of source.accounts) {
        const name = failedAccounts.get(account);
        if (name === undefined) continue;
        const notice = limitsNotice(account.usageLimits, resolve);
        const actionUrl = account.usageLimits.unavailable?.actionUrl;
        addNotice(
          `${label(environmentLabel, source.label)} · ${name}: ${notice}`,
          actionUrl
            ? { key: JSON.stringify([environmentId, source.id, account.id]), url: actionUrl }
            : undefined,
        );
      }
    }
  }
  return [...notices.values()];
}

/** @public */
export function formatDuration(ms: number, resolve: MFunctionType = mFallback): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg("{days}d {hours}h", { days, hours }));
  if (hours > 0) return resolve(msg("{hours}h {minutes}m", { hours, minutes }));
  return resolve(msg("{minutes}m", { minutes }));
}

/** @public */
export function resetCreditChoices(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: MFunctionType = mFallback,
): ReadonlyArray<ResetCreditChoice> {
  const expiresIn = (at: string | undefined) =>
    at ? formatDuration(Date.parse(at) - now, resolve) : null;
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expires = expiresIn(option.expiresAt);
      const values = { label: option.label, count: option.availableCount };
      return {
        key: option.creditId,
        summary: expires
          ? resolve(msg("{label} · {count} left · expires in {expires}", { ...values, expires }))
          : resolve(msg("{label} · {count} left", values)),
        actionLabel: resolve(msg("Use", { $context: "button that redeems a reset credit" })),
        confirmDescription: resolve(
          msg("{label}: {description} This cannot be undone.", {
            label: option.label,
            description: option.description,
          }),
        ),
        availableCount: option.availableCount,
        input: { ...input, creditId: option.creditId },
      };
    });
  }
  const count = credits.availableCount;
  const expires = expiresIn(credits.nextExpiresAt);
  return [
    {
      key: "next",
      summary:
        count === 0
          ? resolve(msg("No reset credits banked"))
          : compact
            ? expires
              ? resolve(msg("{count} banked · expires in {expires}", { count, expires }))
              : resolve(msg("{count} banked", { count }))
            : expires
              ? resolve(
                  msg(
                    "{count, plural, one {{count} reset credit banked · next expires in {expires}} other {{count} reset credits banked · next expires in {expires}}}",
                    { count, expires },
                  ),
                )
              : resolve(
                  msg(
                    "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
                    { count },
                  ),
                ),
      actionLabel: resolve(msg("Use reset")),
      confirmDescription: resolve(
        msg(
          "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
        ),
      ),
      availableCount: count,
      input,
    },
  ];
}

/**
 * `full` reads "resets in 2h 5m", `in` reads "in 2h 5m", `refill` reads "↻ 2h 5m".
 * @public
 */
export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: MFunctionType = mFallback,
  style: "full" | "in" | "refill" = "full",
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return resolve(msg("resets now"));
  if (countdown.kind === "momentarily") return resolve(msg("Resets momentarily"));
  const duration = formatDuration(countdown.ms, resolve);
  if (style === "in") {
    return resolve(
      msg("in {duration}", { duration, $context: "time until a usage window resets" }),
    );
  }
  if (style === "refill") return resolve(msg("↻ {duration}", { duration }));
  return resolve(msg("resets in {duration}", { duration }));
}
