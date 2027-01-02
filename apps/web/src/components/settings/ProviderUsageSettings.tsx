import { useAtomValue } from "@effect/atom-react";
import {
  ProviderBillingKind,
  ProviderDriverKind,
  providerQuotaModes,
  ProviderRoutingPriority,
  providerSupportsUsageHistory,
  resolveProviderBillingKind,
  resolveProviderQuotaMode,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderQuotaMode,
  type ProviderUsageAccess,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  antigravityQuotaModeDescription,
  limitsNotice,
  localUsageEstimate,
  providerBillingKindLabel,
  providerReportedQuotaTitle,
  quotaModeLabel,
} from "@t3tools/shared/usageLimitsCopy";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { LocalUsageEstimate } from "../usage/LocalUsageEstimate";
import { ProviderReportedCheck } from "../usage/ProviderReportedCheck";
import { LimitWindows } from "../usage/UsageLimits";
import { UsageVerificationActions } from "../usage/UsageVerificationActions";
import { ProviderQuotaSourceSettings } from "./ProviderQuotaSourceSettings";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

const CORE_ROUTABLE_DRIVERS = new Set(["codex", "claudeAgent", "antigravity"]);
const BILLING_KINDS: ReadonlyArray<ProviderBillingKind> = ["subscription", "balance_relay"];
const decodeRoutingPriority = Schema.decodeUnknownOption(ProviderRoutingPriority);

export function ProviderUsageSettings({
  environmentId,
  instanceId,
  instance,
  endpoint,
  provider,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly endpoint: string | undefined;
  readonly provider: ServerProvider | undefined;
  readonly readOnly: boolean | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [saving, setSaving] = useState(false);
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const input = {
    patch: {},
    providerInstanceMutation: {
      operation: "usagePolicy" as const,
      instanceId,
      driver: instance.driver,
    },
  };
  const canEdit = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId, input),
  );
  const modes = providerQuotaModes(instance.driver);
  const history = providerSupportsUsageHistory(instance.driver);
  const isCoreRoutableDriver = CORE_ROUTABLE_DRIVERS.has(instance.driver);
  const supportsAutoRedeem = instance.driver === "codex" || instance.driver === "claudeAgent";
  const mode = resolveProviderQuotaMode(instance.driver, instance.quotaMode, endpoint);
  const effectiveBillingKind = resolveProviderBillingKind(instance, instance.driver);
  const antigravity = instance.driver === "antigravity";
  const estimate = mode === "local_estimate" ? localUsageEstimate(provider) : undefined;
  const reported =
    antigravity && mode === "provider_reported" && provider?.enabled
      ? provider.usageLimits
      : undefined;
  if (!history && modes.length < 2 && !isCoreRoutableDriver) return null;
  const disabled = readOnly || !canEdit || saving;

  const autoRedeemEligible =
    supportsAutoRedeem && effectiveBillingKind !== "balance_relay" && mode === "provider_reported";
  const autoRedeemDescription =
    effectiveBillingKind === "balance_relay"
      ? gt("Not used for balance-relay accounts.")
      : mode === "linked_source"
        ? gt("Controlled by the linked CLIProxyAPI hub.")
        : mode === "off"
          ? gt("Enable provider-reported quota to allow automatic reset-credit redemption.")
          : gt(
              "Automatically redeem a reset credit when this account approaches or hits its quota limit.",
            );

  async function update(change: {
    readonly usageAccess?: ProviderUsageAccess;
    readonly billingKind?: ProviderBillingKind | null;
    readonly autoRedeemResetCredits?: boolean | null;
    readonly routingPriority?: ProviderRoutingPriority | null;
    readonly quotaMode?: ProviderQuotaMode;
  }) {
    setSaving(true);
    await mutate({
      environmentId,
      input: {
        ...input,
        providerInstanceMutation: { ...input.providerInstanceMutation, ...change },
      },
    });
    setSaving(false);
  }

  function commitRoutingPriority(raw: string) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      if (instance.routingPriority !== undefined) {
        void update({ routingPriority: null });
      }
      return;
    }
    const parsed = Number(trimmed);
    const decoded = decodeRoutingPriority(parsed);
    if (Option.isNone(decoded)) {
      toastManager.add({
        type: "error",
        title: gt("Invalid routing priority"),
        description: gt("Enter a whole number between -100 and 100."),
      });
      return;
    }
    if (decoded.value !== instance.routingPriority) {
      void update({ routingPriority: decoded.value });
    }
  }

  return (
    <SettingsSection title={gt("Usage and quota")}>
      {history ? (
        <SettingsRow
          title={gt("Usage history access")}
          description={gt("Allow this environment to read this provider’s usage history.")}
          control={
            <Switch
              aria-label={gt("Usage history access")}
              checked={instance.usageAccess === "allow"}
              disabled={disabled}
              onCheckedChange={(checked) =>
                void update({ usageAccess: checked ? "allow" : "deny" })
              }
            />
          }
        />
      ) : null}
      {isCoreRoutableDriver ? (
        <>
          <SettingsRow
            title={gt("Billing kind")}
            description={
              instance.billingKind === undefined
                ? gt("Auto-detected from authentication settings.")
                : gt("Overrides automatic subscription or balance-relay classification.")
            }
            resetAction={
              instance.billingKind !== undefined ? (
                <SettingResetButton
                  ariaLabel={gt("Reset billing kind to automatic")}
                  onClick={() => void update({ billingKind: null })}
                />
              ) : null
            }
            control={
              <Select
                value={effectiveBillingKind}
                disabled={disabled}
                onValueChange={(value) => {
                  if (value !== null) void update({ billingKind: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt("Billing kind")}>
                  <SelectValue>
                    {providerBillingKindLabel(effectiveBillingKind, resolve)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {BILLING_KINDS.map((value) => (
                    <SelectItem key={value} value={value}>
                      {providerBillingKindLabel(value, resolve)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            title={gt("Routing priority")}
            description={gt(
              "Tie-breaker within the same quota tier (-100 to 100). Higher values are preferred.",
            )}
            resetAction={
              instance.routingPriority !== undefined ? (
                <SettingResetButton
                  ariaLabel={gt("Reset routing priority to default")}
                  onClick={() => void update({ routingPriority: null })}
                />
              ) : null
            }
            control={
              <DraftInput
                size="sm"
                className="w-24"
                inputMode="numeric"
                aria-label={gt("Routing priority")}
                placeholder="0"
                disabled={disabled}
                value={
                  instance.routingPriority === undefined ? "" : String(instance.routingPriority)
                }
                onCommit={commitRoutingPriority}
              />
            }
          />
        </>
      ) : null}
      {supportsAutoRedeem ? (
        <SettingsRow
          title={gt("Auto-redeem reset credits")}
          description={autoRedeemDescription}
          resetAction={
            instance.autoRedeemResetCredits !== undefined ? (
              <SettingResetButton
                ariaLabel={gt("Reset auto-redeem reset credits to default")}
                onClick={() => void update({ autoRedeemResetCredits: null })}
              />
            ) : null
          }
          control={
            <Switch
              aria-label={gt("Auto-redeem reset credits")}
              checked={autoRedeemEligible && instance.autoRedeemResetCredits === true}
              disabled={disabled || !autoRedeemEligible}
              onCheckedChange={(checked) => void update({ autoRedeemResetCredits: checked })}
            />
          }
        />
      ) : null}
      {modes.length > 1 ? (
        <SettingsRow
          title={gt("Quota mode")}
          description={antigravity ? antigravityQuotaModeDescription(mode, resolve) : undefined}
          control={
            <Select
              value={mode}
              disabled={disabled}
              onValueChange={(value) => {
                if (value !== null) void update({ quotaMode: value });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Quota mode")}>
                <SelectValue>{quotaModeLabel(mode, resolve)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {modes.map((value) => (
                  <SelectItem key={value} value={value}>
                    {quotaModeLabel(value, resolve)}
                    {antigravity ? (
                      <span className="block max-w-56 whitespace-normal text-xs text-muted-foreground">
                        {antigravityQuotaModeDescription(value, resolve)}
                      </span>
                    ) : null}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
      {estimate ? (
        <div className="rounded-lg border border-dashed p-3">
          <LocalUsageEstimate estimate={estimate} />
        </div>
      ) : null}
      {reported ? <AntigravityReportedQuota limits={reported} /> : null}
      {modes.includes("linked_source") &&
      (endpoint || instance.linkedUsageSourceId !== undefined) ? (
        <ProviderQuotaSourceSettings
          environmentId={environmentId}
          instanceId={instanceId}
          instance={instance}
          provider={provider}
          disabled={disabled}
        />
      ) : null}
    </SettingsSection>
  );
}

function AntigravityReportedQuota({
  limits,
}: {
  readonly limits: NonNullable<ServerProvider["usageLimits"]>;
}) {
  const m = useMessages();
  const nowMinute = useNowMinute();
  const notice = limitsNotice(limits, m);
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3">
      <p className="text-xs font-medium">{providerReportedQuotaTitle("Antigravity", m)}</p>
      {notice ? (
        <div>
          <p className="text-xs text-muted-foreground">{notice}</p>
          {limits.unavailable?.actionUrl ? (
            <UsageVerificationActions url={limits.unavailable.actionUrl} />
          ) : null}
        </div>
      ) : (
        <>
          <ProviderReportedCheck checkedAt={limits.checkedAt} />
          <LimitWindows
            driver={ProviderDriverKind.make("antigravity")}
            windows={limits.windows}
            now={Date.parse(`${nowMinute}:00Z`)}
            compact
          />
        </>
      )}
    </div>
  );
}
