import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  filterLimitPresentations,
  hasUsageLimitSources,
  nextQuotaSourceRefill,
  quotaSourceOptions,
  quotaSourceSummary,
  paceRemainingPercent,
  remainingPercent,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNoticeRows,
  collectLocalUsageEstimates,
  cursorUsageWindowDetails,
  formatDuration,
  formatQuotaBalancePair,
  isUnlimitedHttpBalanceWindow,
  latestAntigravityQuotaCheck,
  linkedQuotaSourceLabels,
  linkedQuotaSourceTitle,
  providerReportedQuotaTitle,
  quotaCheckedLabel,
  quotaWindowLabel,
  quotaLinkIssueLabel,
} from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { Fragment, useState } from "react";
import { Pressable, View } from "react-native";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { environmentPresentations } from "../../state/presentation";
import { LocalUsageEstimate } from "./LocalUsageEstimate";
import {
  AccountLimits,
  refillLabel,
  ResetCredits,
  resetLabels,
  UsageVerificationLink,
} from "./UsageLimitsSection";
import { formatMessageTimestamp } from "../threads/messageTimestamp";

const PACE_LABEL = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
} as const;

function accountTitle(account: LimitAccount) {
  return (
    account.displayName ??
    account.email ??
    providerClients.get(account.driver)?.label ??
    account.driver
  );
}

function emailInitials(email: string) {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

function accountHue(email: string) {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

// Same hashed hue as the web account chip, so an account keeps its color across clients.
function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  return (
    <View
      className="size-5 items-center justify-center rounded-full"
      style={{ backgroundColor: `hsl(${hue}, 45%, 82%)` }}
    >
      <Text className="text-[9px] font-zxcz-bold" style={{ color: `hsl(${hue}, 45%, 28%)` }}>
        {emailInitials(email)}
      </Text>
    </View>
  );
}

function quotaLevelClasses(remaining: number): {
  readonly text: string;
  readonly fill: string;
} {
  if (remaining <= 15) {
    return { text: "text-red-500", fill: "bg-red-500" };
  }
  if (remaining <= 35) {
    return { text: "text-amber-500", fill: "bg-amber-500" };
  }
  return { text: "text-emerald-500", fill: "bg-emerald-500" };
}

function AccountWindowRow({
  account,
  window,
  poolWindow,
  label,
  description,
  now,
  environmentIds,
  sourceFilter,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly poolWindow: LimitPoolWindow;
  readonly label: string;
  readonly description?: string;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly sourceFilter?: string;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [barWidth, setBarWidth] = useState(0);
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const level = quotaLevelClasses(remaining);
  const reset = resetLabels(window, now, m);
  const tickX =
    timeLeft === null || barWidth < 6
      ? null
      : Math.min(Math.max((barWidth * timeLeft) / 100, 3), barWidth - 3);
  const accessibilityLabel = [
    accountTitle(account),
    label,
    gt("{remaining}% left", { remaining }),
    reset?.full,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={gt("Show account details")}
      onPress={() =>
        navigation.navigate("SettingsUsageAccount", {
          accountKey: account.key,
          windowId: poolWindow.id,
          windowKind: poolWindow.kind,
          environmentIds,
          ...(sourceFilter === undefined ? {} : { sourceFilter }),
        })
      }
      className="min-h-[44px] justify-center gap-1.5 rounded-xl py-1 active:opacity-60"
    >
      <View className="flex-row items-baseline justify-between gap-2">
        <Text numberOfLines={1} className="min-w-0 flex-1 text-xs font-zxcz-medium text-foreground">
          {label}
        </Text>
        <Text className={`shrink-0 text-xs font-zxcz-bold tabular-nums ${level.text}`}>
          {gt("{remaining}% left", { remaining })}
        </Text>
      </View>
      <View
        className="relative h-1.5 w-full overflow-hidden rounded-full bg-subtle"
        onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
      >
        <View className={`h-full rounded-full ${level.fill}`} style={{ width: `${remaining}%` }} />
        {tickX !== null ? (
          <View
            pointerEvents="none"
            className="absolute top-0 bottom-0 w-0.5 rounded-full bg-foreground"
            style={{ left: tickX - 1 }}
          />
        ) : null}
      </View>
      {reset?.compact || description ? (
        <View className="flex-row items-center justify-between gap-2">
          <Text numberOfLines={1} className="min-w-0 flex-1 text-3xs text-foreground-muted">
            {description ?? ""}
          </Text>
          {reset?.compact ? (
            <View className="shrink-0 flex-row items-center gap-1">
              <SymbolView
                name="arrow.clockwise"
                size={10}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="text-3xs tabular-nums text-foreground-muted">{reset.compact}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}

function AccountLimitCard({
  account,
  pool,
  windows,
  now,
  environmentIds,
  sourceFilter,
  wide,
}: {
  readonly account: LimitAccount;
  readonly pool: LimitPool;
  readonly windows: readonly LimitPoolWindow[];
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly sourceFilter?: string;
  readonly wide: boolean;
}) {
  const m = useMessages();
  const title = accountTitle(account);
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const credits = account.limits.resetCredits?.availableCount ?? 0;

  return (
    <View
      className={
        wide
          ? "min-w-[260px] flex-1 basis-[280px] gap-3 rounded-[20px] border border-border-subtle bg-grouped-card p-3.5"
          : "gap-3 rounded-[20px] border border-border-subtle bg-grouped-card p-3.5"
      }
    >
      <View className="flex-row items-start justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          {account.email ? (
            <AccountChip email={account.email} />
          ) : (
            <ProviderIcon provider={account.driver} size={18} />
          )}
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="text-sm font-zxcz-medium text-foreground">
              {title}
            </Text>
            {where && where !== title ? (
              <Text numberOfLines={1} className="text-3xs text-foreground-muted">
                {where}
              </Text>
            ) : null}
          </View>
        </View>
        {account.plan || credits > 0 ? (
          <View className="shrink-0 flex-row items-center gap-1">
            {account.plan ? (
              <View className="rounded-full bg-subtle px-2 py-0.5">
                <Text className="text-3xs font-zxcz-medium text-foreground-muted">
                  {account.plan}
                </Text>
              </View>
            ) : null}
            {credits > 0 ? (
              <View className="flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5">
                <SymbolView name="ticket" size={11} tintColorClassName="accent-icon" />
                <Text className="text-3xs font-zxcz-medium tabular-nums text-foreground">
                  {credits}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      <View className="gap-2">
        {windows.map((poolWindow) => {
          const column = poolWindow.columns.find((entry) => entry.account.key === account.key);
          if (!column?.window) return null;
          const details =
            pool.driver === "cursor" ? cursorUsageWindowDetails(poolWindow.id, pool, m) : undefined;
          const windowLabel = details?.label ?? quotaWindowLabel(pool.driver, poolWindow, m);
          return (
            <AccountWindowRow
              key={`${poolWindow.kind}:${poolWindow.id}`}
              account={account}
              window={column.window}
              poolWindow={poolWindow}
              label={windowLabel}
              description={details?.description}
              now={now}
              environmentIds={environmentIds}
              sourceFilter={sourceFilter}
            />
          );
        })}
      </View>
    </View>
  );
}

function QuotaSourceDetails({
  option,
  pools,
  now,
}: {
  readonly option: ReturnType<typeof quotaSourceOptions>[number];
  readonly pools: readonly LimitPool[];
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const { source, environmentId, label } = option;
  const summary = quotaSourceSummary(source);
  const nextRefill = summary.incomplete ? undefined : nextQuotaSourceRefill(pools, now);
  return (
    <View className="gap-2 rounded-[24px] bg-grouped-card p-4">
      <Text className="text-base font-zxcz-medium text-foreground">{label}</Text>
      {!source.paused && !source.pending ? (
        <Text className="text-xs text-foreground-muted">
          {gt("Last checked {time}", { time: formatMessageTimestamp(source.checkedAt, now) })}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {summary.routableAccountCount === undefined
          ? gt("Routable account count unknown")
          : gt(
              "{count, plural, one {{count} routable account} other {{count} routable accounts}}",
              { count: summary.routableAccountCount },
            )}
      </Text>
      {nextRefill !== undefined ? (
        <Text className="text-xs text-foreground-muted">
          {gt("Next eligible refill in {time}", { time: formatDuration(nextRefill - now, m) })}
        </Text>
      ) : null}
      {source.paused || source.pending ? (
        <Text className="text-xs text-foreground-muted">
          {quotaLinkIssueLabel(source.paused ? "paused" : "unavailable", m)}
        </Text>
      ) : summary.incomplete ? (
        <Text className="text-xs text-foreground-muted">
          <T>
            Quota coverage is incomplete. Some seats are disabled, excluded, or could not be
            checked.
          </T>
        </Text>
      ) : null}
      {summary.accounts.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          className="min-h-11 flex-row items-center justify-between active:opacity-60"
        >
          <Text className="text-sm font-zxcz-medium text-foreground">
            <T>Account readings</T>
          </Text>
          <SymbolView
            name={expanded ? "chevron.up" : "chevron.down"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
        </Pressable>
      ) : null}
      {expanded
        ? summary.accounts.map(({ account, name, limits, stale }) => {
            const creditId = account.usageLimits.resetCredits?.nextCreditId;
            const driver = providerClients.get(account.driver)?.label ?? account.driver;
            return (
              <AccountLimits
                key={JSON.stringify([account.driver, account.id])}
                driver={account.driver}
                label={driver}
                instanceLabel={name}
                detail={account.plan}
                limits={limits}
                now={now}
                first={false}
                dense
                footer={
                  stale ? (
                    <Text className="text-xs text-foreground-muted">
                      {gt("Last known reading · {age} ago", {
                        age: formatDuration(now - Date.parse(limits.checkedAt), m),
                      })}
                    </Text>
                  ) : creditId && limits.resetCredits ? (
                    <ResetCredits
                      dense
                      environmentId={environmentId}
                      input={{ sourceId: source.id, accountId: account.id, creditId }}
                      credits={limits.resetCredits}
                      now={now}
                    />
                  ) : undefined
                }
              />
            );
          })
        : null}
    </View>
  );
}

export function UsageLimitsSection({
  now,
  failedLabels,
  selectedEnvironmentIds,
  wide = false,
}: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly wide?: boolean;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const [filter, setFilter] = useState("all");
  const options = quotaSourceOptions(selected);
  const option = options.find(({ key }) => key === filter);
  const active = option?.key ?? (filter === "native" ? "native" : "all");
  const filtered = filterLimitPresentations(selected, active);
  const pools = collectLimitPools(collectLimitAccounts(filtered), now);
  const quotaSources = collectHttpQuotaSources(filtered);
  const m = useMessages();
  const locale = useLocale();
  const notices = collectLimitNoticeRows(filtered, m);
  const externalLinks = collectExternalUsageLinks(filtered, m);
  const estimates = collectLocalUsageEstimates(filtered);
  const gt = useGT();
  const filters = [
    { id: "all", title: gt("All sources") },
    { id: "native", title: gt("Native providers") },
    ...options.map(({ key, label }) => ({ id: key, title: label })),
  ];
  return (
    <View className="gap-6">
      {active === "native" || hasUsageLimitSources(selected) ? (
        <View className="self-start">
          <Menu
            actions={filters.map((entry) => ({
              ...entry,
              state: entry.id === active ? "on" : "off",
            }))}
            onPressAction={({ nativeEvent }) => setFilter(nativeEvent.event)}
          >
            <ControlPill
              icon="line.3.horizontal.decrease"
              variant="pill"
              label={
                option?.label ?? (active === "native" ? gt("Native providers") : gt("All sources"))
              }
              accessibilityLabel={gt("Quota source filter")}
            />
          </Menu>
        </View>
      ) : null}
      {option ? (
        <QuotaSourceDetails key={option.key} option={option} pools={pools} now={now} />
      ) : null}
      {!option &&
      pools.length === 0 &&
      notices.length === 0 &&
      failedLabels.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 &&
      estimates.length === 0 ? (
        <Text className="py-12 text-center text-base text-foreground-muted">
          {selected.size === 0
            ? gt("Select an environment to see limits.")
            : gt("No provider on the selected environments reports subscription limits.")}
        </Text>
      ) : null}
      {estimates.map(({ key, estimate, environmentLabel, instanceLabel }) => (
        <View
          key={key}
          className="gap-2 rounded-[24px] border border-dashed border-border-subtle p-4"
        >
          <LocalUsageEstimate estimate={estimate} now={now} />
          <Text className="text-xs text-foreground-muted">
            {instanceLabel.toLowerCase() === "antigravity"
              ? environmentLabel
              : `${instanceLabel} · ${environmentLabel}`}
          </Text>
        </View>
      ))}
      {quotaSources.map((source) => (
        <View key={source.key} className="gap-3 rounded-[24px] bg-grouped-card p-4">
          <Text className="text-base font-zxcz-medium text-foreground">{source.label}</Text>
          {source.quotaAccounts?.map((account) => {
            const balance = formatQuotaBalancePair(account, locale);
            return (
              <View key={account.id} className="gap-1">
                <View className="flex-row items-baseline justify-between gap-3">
                  <Text className="shrink text-sm font-zxcz-medium text-foreground">
                    {account.label}
                  </Text>
                  {balance !== null ? (
                    <Text className="text-sm font-zxcz-medium text-foreground">{balance}</Text>
                  ) : null}
                </View>
                {account.windows.map((window) => {
                  const reset = resetLabels(window, now, m);
                  const unlimited = isUnlimitedHttpBalanceWindow(account, window);
                  return (
                    <View key={window.id} className="flex-row justify-between gap-3">
                      <Text className="shrink text-sm text-foreground-muted">{window.label}</Text>
                      <Text className="text-sm text-foreground-muted">
                        {unlimited
                          ? gt("Unlimited")
                          : gt("{remaining}% left", { remaining: remainingPercent(window) })}
                        {reset ? ` · ${reset.compact}` : ""}
                      </Text>
                    </View>
                  );
                })}
              </View>
            );
          })}
        </View>
      ))}
      {pools.map((pool) => {
        const windows = displayLimitWindows(pool);
        const label = providerClients.get(pool.driver)?.label ?? pool.driver;
        const latestCheck = latestAntigravityQuotaCheck(pool);
        const linkedSources =
          active === "all" ? linkedQuotaSourceLabels(selected, options, pool.driver) : [];
        const native = pool.accounts.filter(({ environments }) => environments.length > 0);
        const showReported =
          (pool.driver === "antigravity" || pool.driver === "codex") && native.length > 0;
        const reportedTitle = showReported ? providerReportedQuotaTitle(label, m) : null;
        const entirelyNative = native.length === pool.accounts.length && linkedSources.length === 0;
        const visibleAccounts = pool.accounts.filter((account) =>
          windows.some((window) =>
            window.columns.some(
              (column) => column.account.key === account.key && column.window !== undefined,
            ),
          ),
        );
        const cardAccounts = visibleAccounts.length > 0 ? visibleAccounts : pool.accounts;
        const environmentIds = selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds];
        return (
          <Fragment key={pool.driver}>
            <View className="gap-3">
              <View className="flex-row items-center gap-2 px-1">
                <ProviderIcon provider={pool.driver} size={18} />
                <Text className="text-base font-zxcz-medium text-foreground">
                  {entirelyNative ? (reportedTitle ?? label) : label}
                </Text>
              </View>
              {latestCheck ? (
                <Text className="px-1 text-xs text-foreground-muted">
                  {quotaCheckedLabel(
                    latestCheck,
                    (value) => formatMessageTimestamp(value, now),
                    m,
                    pool.accounts.length > 1,
                  )}
                </Text>
              ) : null}
              {!entirelyNative && (reportedTitle || linkedSources.length > 0) ? (
                <View className="flex-row flex-wrap gap-x-4 gap-y-1 px-1">
                  {reportedTitle ? (
                    <Text className="text-xs text-foreground-muted">{reportedTitle}</Text>
                  ) : null}
                  {linkedSources.map((source) => (
                    <Text key={source} className="text-xs text-foreground-muted">
                      {linkedQuotaSourceTitle(source, m)}
                    </Text>
                  ))}
                </View>
              ) : null}
              {pool.accounts.length > 1 && windows.length > 0 ? (
                <View className="flex-row flex-wrap gap-2 px-1">
                  {windows.map((window) => {
                    const details =
                      pool.driver === "cursor"
                        ? cursorUsageWindowDetails(window.id, pool, m)
                        : undefined;
                    const windowLabel = details?.label ?? quotaWindowLabel(pool.driver, window, m);
                    const nextRefill = window.resets.find(
                      (reset) => reset.at > now && reset.restoresPercent > 0,
                    );
                    return (
                      <View
                        key={`${window.kind}:${window.id}`}
                        className="flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-xl bg-grouped-card px-2.5 py-1.5"
                      >
                        <Text className="text-xs text-foreground-muted">{windowLabel}</Text>
                        <Text className="text-xs font-zxcz-bold tabular-nums text-foreground">
                          {gt("{remaining}% left", { remaining: window.remainingPercent })}
                        </Text>
                        {window.pace ? (
                          <Text className="text-3xs text-foreground-tertiary">
                            {m(PACE_LABEL[window.pace])}
                          </Text>
                        ) : null}
                        {nextRefill ? (
                          <Text className="text-3xs tabular-nums text-foreground-muted">
                            {refillLabel(
                              nextRefill.member.window,
                              now,
                              nextRefill.restoresPercent,
                              m,
                            )}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : null}
              <View className={wide ? "flex-row flex-wrap gap-3" : "gap-3"}>
                {cardAccounts.map((account) => (
                  <AccountLimitCard
                    key={account.key}
                    account={account}
                    pool={pool}
                    windows={windows}
                    now={now}
                    environmentIds={environmentIds}
                    sourceFilter={active}
                    wide={wide}
                  />
                ))}
              </View>
            </View>
          </Fragment>
        );
      })}
      {externalLinks.map((link) => (
        <View key={link.url} className="gap-3 rounded-xl border border-border-subtle p-4">
          <Text className="text-base font-zxcz-medium text-foreground">{link.label}</Text>
          <Text className="text-xs text-foreground-muted">{link.accounts.join(", ")}</Text>
          {link.message ? (
            <Text className="text-sm text-foreground-muted">{link.message}</Text>
          ) : null}
          <Pressable
            accessibilityRole="link"
            className="min-h-11 justify-center"
            onPress={() => void tryOpenExternalUrl(link.url)}
          >
            <Text className="text-sm font-zxcz-medium text-primary">
              <T>Manage usage</T>
            </Text>
          </Pressable>
        </View>
      ))}
      {notices.length > 0 || failedLabels.length > 0 ? (
        <View className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning px-3.5 py-3">
          <SymbolView
            name="exclamationmark.triangle"
            size={16}
            tintColorClassName="accent-warning-foreground"
          />
          <View className="min-w-0 flex-1 gap-0.5">
            {notices.map(({ key, message, actionUrl }) => (
              <View key={key}>
                <Text
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  className="text-sm font-zxcz-medium text-warning-foreground"
                >
                  {message}
                </Text>
                {actionUrl ? <UsageVerificationLink url={actionUrl} /> : null}
              </View>
            ))}
            {failedLabels.length > 0 ? (
              <Text
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
                className="text-sm font-zxcz-medium text-warning-foreground"
              >
                <T>
                  <Var>{failedLabels.join(", ")}</Var> could not refresh limits. Showing the last
                  known values.
                </T>
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  windowId: string;
  windowKind: LimitPoolWindow["kind"];
  environmentIds: readonly string[] | null;
  sourceFilter?: string;
}>;

export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const insets = useSafeAreaInsets();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { accountKey, windowId, windowKind, environmentIds, sourceFilter = "all" } = route.params;
  const now = useNowMinuteMs();
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const accounts = collectLimitAccounts(filterLimitPresentations(selected, sourceFilter));
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const pool = collectLimitPools(accounts, now)
    .find((candidate) => candidate.driver === account?.driver)
    ?.windows.find((candidate) => candidate.id === windowId && candidate.kind === windowKind);
  const window = pool?.members.find((member) => member.account.key === accountKey)?.window;
  const evenPace = window ? paceRemainingPercent(window, now) : null;
  const reset = pool?.resets.find((candidate) => candidate.member.account.key === accountKey);
  const [revealed, setRevealed] = useState(false);
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsScreen title={gt("Account", { $context: "screen title" })}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {!account || !window ? (
          <Text className="text-base text-foreground-muted">
            <T>This account is no longer reporting limits on the selected environments.</T>
          </Text>
        ) : (
          <>
            <View className="gap-2">
              <View className="flex-row items-center gap-2">
                <ProviderIcon provider={account.driver} size={24} />
                <Text className="flex-1 text-xl font-zxcz-bold text-foreground">
                  {account.displayName ??
                    providerClients.get(account.driver)?.label ??
                    account.driver}
                </Text>
              </View>
              {account.email ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    revealed ? gt("Hide account email") : gt("Reveal account email")
                  }
                  onPress={() => setRevealed((value) => !value)}
                  className="min-h-[44px] justify-center"
                >
                  <Text className="text-sm text-foreground-muted">
                    {revealed ? account.email : "••••••@••••••"}
                  </Text>
                </Pressable>
              ) : null}
              {account.plan ? (
                <Text selectable className="text-sm text-foreground-muted">
                  {account.plan}
                </Text>
              ) : null}
              {account.driver === "antigravity" ? (
                <Text className="text-xs text-foreground-muted">
                  {quotaCheckedLabel(
                    account.limits.checkedAt,
                    (value) => formatMessageTimestamp(value, now),
                    m,
                  )}
                </Text>
              ) : null}
            </View>
            <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-zxcz-medium text-foreground">
                {quotaWindowLabel(account.driver, window, m)}
              </Text>
              <Text className="text-3xl font-zxcz-bold tabular-nums text-foreground">
                <T>
                  <Var>{remainingPercent(window)}</Var>% left
                </T>
              </Text>
              {window.resetsAt ? (
                <Text selectable className="text-sm text-foreground-muted">
                  <T>
                    Resets{" "}
                    <Var>
                      {new Date(window.resetsAt).toLocaleString(undefined, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </Var>
                  </T>
                </Text>
              ) : null}
              {evenPace !== null ? (
                <Text className="text-sm text-foreground-muted">
                  <T>
                    Even pace: <Var>{evenPace}</Var>% left by now
                  </T>
                </Text>
              ) : null}
              {reset && reset.restoresPercent > 0 ? (
                <Text className="text-sm text-foreground-muted">
                  <T>
                    Restores <Var>{reset.restoresPercent}</Var>% of the pool
                  </T>
                </Text>
              ) : null}
            </View>
            <View className="gap-2 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-zxcz-medium text-foreground">
                {account.environments.length
                  ? gt("Signed in", {
                      $context: "heading for environments signed in to the account",
                    })
                  : gt("Source", { $context: "heading for where account limits come from" })}
              </Text>
              {account.environments.length ? (
                account.environments.map((environment) => (
                  <Text key={environment.environmentId} className="text-sm text-foreground-muted">
                    {environment.label}
                  </Text>
                ))
              ) : (
                <Text className="text-sm text-foreground-muted">{account.sourceLabel}</Text>
              )}
            </View>
            {account.redeem && account.limits.resetCredits ? (
              <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-zxcz-medium text-foreground">
                  <T>Reset credits</T>
                </Text>
                <ResetCredits
                  key={account.key}
                  environmentId={account.redeem.environmentId}
                  input={account.redeem.input}
                  credits={account.limits.resetCredits}
                  now={now}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
