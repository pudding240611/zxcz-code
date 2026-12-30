import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type {
  EnvironmentId,
  ScopedThreadRef,
  UsageLimitsReport,
  UsageModelPriceOverride,
} from "@t3tools/contracts";
import { localUsageEstimateTitle, quotaLinkIssueLabel } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { AccountLimits, ResetCredits } from "../usage/UsageLimitsSection";
import { LocalUsageEstimate } from "../usage/LocalUsageEstimate";
import type { ProviderQuotaSummary } from "../usage/providerQuotaSummary";
import { MobileThreadTelemetryFromThread } from "./ThreadTelemetryCard";

export function ComposerUsageLimits({
  report,
  environmentId,
  threadRef = null,
  activeModel = null,
  priceOverrides,
  quotaSummary = null,
  maxHeight,
  onClose,
}: {
  readonly report: UsageLimitsReport;
  readonly environmentId: EnvironmentId;
  readonly threadRef?: ScopedThreadRef | null;
  readonly activeModel?: string | null;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>>;
  readonly quotaSummary?: ProviderQuotaSummary | null;
  readonly maxHeight: number;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(report.createdAt);
  const close = (
    <Pressable
      accessibilityLabel={gt("Dismiss usage limits")}
      accessibilityRole="button"
      hitSlop={12}
      onPress={onClose}
      className="-me-1 p-1 active:opacity-60"
    >
      <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" type="monochrome" />
    </Pressable>
  );
  return (
    <View className="overflow-hidden rounded-[20px] border-continuous bg-card">
      <ScrollView bounces={false} showsVerticalScrollIndicator={false} style={{ maxHeight }}>
        {threadRef ? (
          <View className="px-4 pt-3 pb-1">
            <MobileThreadTelemetryFromThread
              threadRef={threadRef}
              activeModel={activeModel}
              priceOverrides={priceOverrides}
            />
          </View>
        ) : null}
        {report.accounts.map((account, index) => {
          const resetCreditInput =
            account.resetCreditInput ??
            (account.instanceId ? { instanceId: account.instanceId } : undefined);
          const driverLabel = providerClients.get(account.driver)?.label ?? account.driver;
          return (
            <AccountLimits
              key={account.id}
              dense
              first={index === 0}
              driver={account.driver}
              accentColor={account.accentColor}
              label={driverLabel}
              instanceLabel={
                account.instanceId
                  ? account.displayName?.trim() ||
                    (String(account.instanceId) !== String(account.driver)
                      ? account.instanceId
                      : driverLabel)
                  : account.label
              }
              detail={account.plan}
              limits={account.limits}
              now={now}
              trailing={index === 0 ? close : undefined}
              footer={
                resetCreditInput && account.limits.resetCredits ? (
                  <ResetCredits
                    dense
                    environmentId={environmentId}
                    input={resetCreditInput}
                    credits={account.limits.resetCredits}
                    now={now}
                  />
                ) : undefined
              }
            />
          );
        })}
        {report.accounts.length === 0 ? (
          <View className="flex-row items-center gap-3 px-4 pt-3">
            <Text className="min-w-0 flex-1 text-base text-foreground">
              {report.usageEstimate ? localUsageEstimateTitle(m) : <T>Usage limits</T>}
            </Text>
            {close}
          </View>
        ) : null}
        {report.usageEstimate ? (
          <View className="px-4 pt-2 pb-3">
            <LocalUsageEstimate estimate={report.usageEstimate} now={now} showTitle={false} />
          </View>
        ) : null}
        {quotaSummary &&
        (quotaSummary.balanceText !== null ||
          quotaSummary.failoverText !== null ||
          quotaSummary.autoRedeemEnabled) ? (
          <View className="gap-1 border-t border-border-subtle px-4 py-2.5">
            {quotaSummary.balanceText !== null ? (
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-xs text-foreground-muted">{quotaSummary.billingLabel}</Text>
                <Text className="text-xs font-zxcz-medium text-foreground">
                  {quotaSummary.balanceText}
                </Text>
              </View>
            ) : null}
            {quotaSummary.failoverText !== null ? (
              <Text className="text-xs text-foreground-muted">{quotaSummary.failoverText}</Text>
            ) : null}
            {quotaSummary.autoRedeemEnabled ? (
              <Text className="text-xs text-foreground-muted">
                <T>Automatic reset-credit redemption enabled</T>
              </Text>
            ) : null}
          </View>
        ) : null}
        {report.linkIssue ? (
          <Text className="px-4 py-3 text-xs text-foreground-muted">
            {quotaLinkIssueLabel(report.linkIssue, m)}
          </Text>
        ) : report.incomplete ? (
          <Text className="px-4 py-3 text-xs text-foreground-muted">
            <T>Some accounts that may serve this model have unread quotas.</T>
          </Text>
        ) : null}
        {report.notices.map((notice) => (
          <Text
            key={notice}
            className={
              report.accounts.length === 0
                ? "px-4 py-3 text-xs text-foreground-muted"
                : "border-t border-border-subtle px-4 py-3 text-xs text-foreground-muted"
            }
          >
            {notice}
          </Text>
        ))}
      </ScrollView>
    </View>
  );
}
