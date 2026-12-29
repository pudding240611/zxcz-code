import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { linkQuotaSourceInput } from "@t3tools/client-runtime/state/usage";
import { T, useGT, useMessages, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  ProviderDriverKind,
  ProviderRoutingPriority,
  isManagedDriverAllowed,
  providerQuotaModes,
  providerSupportsUsageHistory,
  resolveProviderBillingKind,
  resolveProviderQuotaMode,
  type EnvironmentId,
  type ProviderAuthResponse,
  type ProviderBillingKind,
  type ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { quotaSourceChoices, resolveInstanceQuotaSource } from "@t3tools/shared/usageLimits";
import {
  antigravityQuotaModeDescription,
  localUsageEstimate,
  providerBillingKindLabel,
  quotaLinkIssueLabel,
  quotaModeLabel,
} from "@t3tools/shared/usageLimitsCopy";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useNowMinuteMs } from "../../lib/clock";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m } from "../../i18n/messages";

import type { MenuAction } from "@react-native-menu/menu";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { LocalUsageEstimate } from "../usage/LocalUsageEstimate";
import { AccountLimits } from "../usage/UsageLimitsSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts";
import { CLAUDE_DRIVER } from "./claude-accounts";
import {
  canAuthenticateProviderInMobileApp,
  canTriggerProviderDeepLinkReconnect,
  isProviderAuthExpiryPendingRefresh,
  isProviderReauthRequired,
  providerAuthEvidenceSignature,
  providerAuthExpiryDetail,
  requiresProviderSignInConfirmation,
  resolveProviderDeepLinkTargetStatus,
  type StartedReauthFlow,
} from "./providerAuthExpiry";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const CORE_ROUTABLE_DRIVERS = new Set(["codex", "claudeAgent", "antigravity"]);
const EMPTY_SUPERVISOR_STATE_ATOM = Atom.make<
  AsyncResult.AsyncResult<SupervisorConnectionState, never>
>(AsyncResult.initial());
const REAUTH_REFRESH_SUPPRESSION_MS = 5_000;
const ROUTING_PRIORITY_PRESETS: ReadonlyArray<{ readonly id: string; readonly value: number }> = [
  { id: "priority:50", value: 50 },
  { id: "priority:0", value: 0 },
  { id: "priority:-50", value: -50 },
];

export function SettingsProviderAccountsRouteScreen({
  route,
}: {
  route?: {
    readonly params?: {
      readonly environmentId?: EnvironmentId;
      readonly instanceId?: ProviderInstanceId;
      readonly focusNonce?: number;
    };
  };
} = {}) {
  const gt = useGT();
  const resolve = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { availableTargets, selectedTargets, filterChangeVersion } = useSettingsEnvironmentFilter();
  const { environments: allEnvironments } = useEnvironments();
  const connections = useRemoteConnections();
  const routeFocusKey = route?.params?.environmentId
    ? `${route.params.environmentId}:${route.params.instanceId ?? ""}:${route.params.focusNonce ?? ""}`
    : null;
  const [focusState, setFocusState] = useState<{
    readonly routeKey: string | null;
    readonly filterVersion: number;
  }>({ routeKey: routeFocusKey, filterVersion: filterChangeVersion });
  if (focusState.routeKey !== routeFocusKey) {
    setFocusState({ routeKey: routeFocusKey, filterVersion: filterChangeVersion });
  }
  const effectiveFilterVersion =
    focusState.routeKey === routeFocusKey ? focusState.filterVersion : filterChangeVersion;
  const focusLocked = routeFocusKey !== null && filterChangeVersion === effectiveFilterVersion;
  const focusedEnvironmentId = focusLocked ? route?.params?.environmentId : undefined;
  const focusedInstanceId = focusLocked ? route?.params?.instanceId : undefined;
  const focusedTarget =
    focusedEnvironmentId === undefined
      ? undefined
      : availableTargets.find((entry) => entry.environmentId === focusedEnvironmentId);
  const focusedUnreadyEnvironment =
    focusedEnvironmentId !== undefined && focusedTarget === undefined
      ? (allEnvironments.find((entry) => entry.environmentId === focusedEnvironmentId) ?? null)
      : undefined;
  // Never silently fall back to other hosts when deep-linking to an unready environment.
  const showingUnreadyDeepLinkTarget =
    focusedEnvironmentId !== undefined && focusedTarget === undefined;
  const displayedTargets = showingUnreadyDeepLinkTarget
    ? []
    : focusedTarget
      ? [
          focusedTarget,
          ...selectedTargets.filter((entry) => entry.environmentId !== focusedTarget.environmentId),
        ]
      : selectedTargets;
  const permittedEnvironments = useEnvironmentsWithScope(
    displayedTargets,
    AuthProvidersManageScope,
  );
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const focusedSupervisorState = useAtomValue(
    focusedEnvironmentId !== undefined
      ? environmentCatalog.stateAtom(focusedEnvironmentId)
      : EMPTY_SUPERVISOR_STATE_ATOM,
    (result) => (result._tag === "Success" ? result.value : null),
  );
  const insets = useSafeAreaInsets();
  const unreadyEnvironmentLabel = focusedUnreadyEnvironment?.label ?? gt("Target environment");
  const unreadyTargetStatus = showingUnreadyDeepLinkTarget
    ? resolveProviderDeepLinkTargetStatus(
        focusedUnreadyEnvironment ?? null,
        resolve,
        focusedSupervisorState,
      )
    : null;
  const handleReconnectUnreadyTarget = () => {
    if (focusedEnvironmentId === undefined) return;
    if (focusedUnreadyEnvironment?.entry.enabled !== false) {
      const liveResult = appAtomRegistry.get(environmentCatalog.stateAtom(focusedEnvironmentId));
      const liveState = liveResult._tag === "Success" ? liveResult.value : null;
      if (!canTriggerProviderDeepLinkReconnect(liveState)) return;
    }
    connections.onReconnectEnvironment(focusedEnvironmentId);
  };
  return (
    <SettingsScreen title={gt("Providers")} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {unreadyTargetStatus !== null ? (
          <SettingsSection title={unreadyEnvironmentLabel}>
            <View className="gap-1 p-4">
              <View className="flex-row items-center gap-2">
                {unreadyTargetStatus.loading ? <AppActivityIndicator size="small" /> : null}
                <Text className="flex-1 text-base text-foreground">
                  {unreadyTargetStatus.title}
                </Text>
              </View>
              {unreadyTargetStatus.detail !== null ? (
                <Text className="text-sm text-foreground-muted">{unreadyTargetStatus.detail}</Text>
              ) : null}
            </View>
            {unreadyTargetStatus.canReconnect && focusedEnvironmentId !== undefined ? (
              <SettingsActionRow
                icon="arrow.clockwise"
                label={gt("Reconnect")}
                onPress={handleReconnectUnreadyTarget}
              />
            ) : null}
          </SettingsSection>
        ) : displayedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          displayedTargets.map((environment) => (
            <SettingsSection key={environment.environmentId} title={environment.label}>
              {!permittedEnvironments.has(environment.environmentId) ? (
                <View className="gap-1 p-4">
                  <Text className="text-base text-foreground">
                    <T>Limited permissions</T>
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt(
                      "This session can view {environment}''s providers but can't change their settings.",
                      { environment: environment.label },
                    )}
                  </Text>
                </View>
              ) : (
                <EnvironmentProviders
                  environment={environment}
                  providers={managedProviders(environment, providersByEnvironment)}
                  focusedInstanceId={
                    environment.environmentId === focusedEnvironmentId
                      ? focusedInstanceId
                      : undefined
                  }
                />
              )}
            </SettingsSection>
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentProviders({
  environment,
  providers,
  focusedInstanceId,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly focusedInstanceId?: ProviderInstanceId | undefined;
}) {
  const prioritizeFocused = (list: ReadonlyArray<ServerProvider>) =>
    focusedInstanceId === undefined
      ? list
      : [
          ...list.filter((provider) => provider.instanceId === focusedInstanceId),
          ...list.filter((provider) => provider.instanceId !== focusedInstanceId),
        ];
  const accounts = prioritizeFocused(providers.filter(canManageProvider));
  // Claude has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = prioritizeFocused(
    providers.filter(
      (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
    ),
  );
  const canAddClaude = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    CLAUDE_DRIVER,
  );
  return (
    <>
      {accounts.map((provider, index) => (
        <ProviderAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={index > 0}
          highlighted={provider.instanceId === focusedInstanceId}
        />
      ))}
      {accounts.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          <T>Configure a provider with in-app sign-in in web or desktop Settings.</T>
        </Text>
      ) : null}
      {claudeAccounts.map((provider) => (
        <ClaudeAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          highlighted={provider.instanceId === focusedInstanceId}
        />
      ))}
      {canAddClaude ? <AddClaudeAccount environment={environment} /> : null}
      {providers
        .filter(
          ({ driver }) =>
            providerSupportsUsageHistory(driver) ||
            providerQuotaModes(driver).length > 1 ||
            CORE_ROUTABLE_DRIVERS.has(driver),
        )
        .map((provider) => (
          <ProviderUsageSettings
            key={provider.instanceId}
            environment={environment}
            provider={provider}
          />
        ))}
    </>
  );
}

function ProviderUsageSettings({
  environment,
  provider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [saving, setSaving] = useState(false);
  const { environmentId } = environment;
  const { instanceId, driver } = provider;
  const instance = environment.serverConfig.settings.providerInstances[instanceId] ?? { driver };
  const modes = providerQuotaModes(driver);
  const isCoreRoutableDriver = CORE_ROUTABLE_DRIVERS.has(driver);
  const supportsAutoRedeem = driver === "codex" || driver === "claudeAgent";
  const mode = resolveProviderQuotaMode(driver, instance.quotaMode, provider.auth.endpoint);
  const effectiveBillingKind = resolveProviderBillingKind(instance, driver);
  const autoRedeemEligible =
    supportsAutoRedeem && effectiveBillingKind !== "balance_relay" && mode === "provider_reported";
  const antigravity = driver === "antigravity";
  const estimate = mode === "local_estimate" ? localUsageEstimate(provider) : undefined;
  const reported =
    antigravity && mode === "provider_reported" && provider.enabled
      ? provider.usageLimits
      : undefined;
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders);
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const mutation = { operation: "usagePolicy" as const, instanceId, driver };
  const canEdit = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId, {
      patch: {},
      providerInstanceMutation: mutation,
    }),
  );
  const uneditable = saving || !canEdit;
  const name = provider.displayName ?? providerClients.get(driver)?.label ?? driver;
  const allow = instance.usageAccess === "allow";
  const sources = environment.serverConfig.settings.usageLimitSources;
  const linkedId = instance.linkedUsageSourceId;
  const linked = linkedId === undefined ? undefined : sources[linkedId];
  const endpoint = provider.auth.endpoint;
  const resolved = resolveInstanceQuotaSource(
    {
      ...provider,
      quotaMode: "linked_source",
      ...(linkedId === undefined ? {} : { linkedUsageSourceId: linkedId }),
      ...(instance.linkedUsageSourceInvalidated === undefined
        ? {}
        : {
            linkedUsageSourceInvalidated: instance.linkedUsageSourceInvalidated,
          }),
    },
    environment.serverConfig.usageLimitSources ?? [],
  );
  const canRelink = resolved.issue === "missing" || resolved.issue === "changed";
  const choices =
    environment.serverConfig.environment.capabilities.linkedQuotaSources &&
    modes.includes("linked_source") &&
    endpoint
      ? quotaSourceChoices(endpoint, sources).sort(
          (a, b) => Number(b.suggested) - Number(a.suggested),
        )
      : [];
  const refreshSource = (sourceId: UsageLimitSourceId) =>
    refresh({ environmentId, input: { limitsOnly: true, sourceId } });
  const actions: MenuAction[] = [
    ...(providerSupportsUsageHistory(driver)
      ? [
          {
            id: "history",
            title: allow ? gt("Deny usage history access") : gt("Allow usage history access"),
            attributes: { disabled: uneditable },
          },
        ]
      : []),
    ...(isCoreRoutableDriver
      ? [
          {
            id: "billing",
            title: gt("Billing kind"),
            subactions: [
              {
                id: "billing:auto",
                title: gt("Automatic"),
                state: instance.billingKind === undefined ? ("on" as const) : ("off" as const),
                attributes: { disabled: uneditable },
              },
              ...(["subscription", "balance_relay"] as const).map((kind: ProviderBillingKind) => ({
                id: `billing:${kind}`,
                title: providerBillingKindLabel(kind, resolve),
                state: instance.billingKind === kind ? ("on" as const) : ("off" as const),
                attributes: { disabled: uneditable },
              })),
            ],
          },
          {
            id: "priority",
            title: gt("Routing priority"),
            subactions: [
              ...ROUTING_PRIORITY_PRESETS.map((preset) => ({
                id: preset.id,
                title: preset.value > 0 ? `+${preset.value}` : String(preset.value),
                state:
                  instance.routingPriority === preset.value ? ("on" as const) : ("off" as const),
                attributes: { disabled: uneditable },
              })),
              {
                id: "priority:auto",
                title: gt("Default (0)"),
                state: instance.routingPriority === undefined ? ("on" as const) : ("off" as const),
                attributes: { disabled: uneditable },
              },
            ],
          },
        ]
      : []),
    ...(supportsAutoRedeem
      ? [
          {
            id: "auto-redeem",
            title:
              autoRedeemEligible && instance.autoRedeemResetCredits === true
                ? gt("Disable auto-redeem reset credits")
                : gt("Enable auto-redeem reset credits"),
            subtitle:
              effectiveBillingKind === "balance_relay"
                ? gt("Not used for balance-relay accounts.")
                : mode === "linked_source"
                  ? gt("Controlled by the linked CLIProxyAPI hub.")
                  : mode === "off"
                    ? gt(
                        "Enable provider-reported quota to allow automatic reset-credit redemption.",
                      )
                    : undefined,
            attributes: { disabled: uneditable || !autoRedeemEligible },
          },
          ...(instance.autoRedeemResetCredits !== undefined
            ? [
                {
                  id: "auto-redeem:reset",
                  title: gt("Reset auto-redeem to default"),
                  attributes: { disabled: uneditable },
                },
              ]
            : []),
        ]
      : []),
    ...(modes.length > 1
      ? [
          {
            id: "quota",
            title: gt("Quota mode"),
            subactions: modes.map((item) => ({
              id: item,
              title: quotaModeLabel(item, resolve),
              subtitle: antigravity ? antigravityQuotaModeDescription(item, resolve) : undefined,
              state: item === mode ? ("on" as const) : ("off" as const),
              attributes: { disabled: uneditable },
            })),
          },
        ]
      : []),
    ...(choices.length > 0 && (linkedId === undefined || canRelink)
      ? [
          {
            id: "link",
            title: gt("Link quota source"),
            subactions: choices.map((choice) => ({
              id: `source:${choice.id}`,
              title: choice.enabled
                ? choice.label
                : gt("{source} · Paused", { source: choice.label }),
            })),
          },
        ]
      : []),
    ...(linkedId !== undefined
      ? [
          ...(linked && !canRelink
            ? [
                {
                  id: "refresh-link",
                  title: gt("Refresh"),
                  attributes: { disabled: !canRefresh || !linked.enabled },
                },
                { id: "pause-link", title: linked.enabled ? gt("Pause sync") : gt("Resume sync") },
              ]
            : []),
          { id: "unlink", title: gt("Unlink") },
        ]
      : []),
  ];
  async function change(event: string) {
    if (uneditable) return;
    if (event === "refresh-link" && linkedId !== undefined && linked?.enabled && canRefresh) {
      setSaving(true);
      await refreshSource(linkedId);
      setSaving(false);
      return;
    }
    if (event === "pause-link" && linkedId !== undefined && linked) {
      setSaving(true);
      const result = await mutate({
        environmentId,
        input: {
          patch: {
            usageLimitSources: { [linkedId]: { operation: "setPolicy", enabled: !linked.enabled } },
          },
        },
      });
      setSaving(false);
      if (!linked.enabled && canRefresh && result._tag === "Success") void refreshSource(linkedId);
      return;
    }
    if (
      event === "billing:auto" ||
      event === "billing:subscription" ||
      event === "billing:balance_relay"
    ) {
      setSaving(true);
      await mutate({
        environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            ...mutation,
            billingKind:
              event === "billing:auto"
                ? null
                : event === "billing:subscription"
                  ? "subscription"
                  : "balance_relay",
          },
        },
      });
      setSaving(false);
      return;
    }
    const priorityPreset = ROUTING_PRIORITY_PRESETS.find((preset) => preset.id === event);
    if (event === "priority:auto" || priorityPreset) {
      setSaving(true);
      await mutate({
        environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            ...mutation,
            routingPriority:
              event === "priority:auto"
                ? null
                : ProviderRoutingPriority.make(priorityPreset!.value),
          },
        },
      });
      setSaving(false);
      return;
    }
    if (event === "auto-redeem" && autoRedeemEligible) {
      setSaving(true);
      await mutate({
        environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            ...mutation,
            autoRedeemResetCredits: !(instance.autoRedeemResetCredits === true),
          },
        },
      });
      setSaving(false);
      return;
    }
    if (event === "auto-redeem:reset") {
      setSaving(true);
      await mutate({
        environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            ...mutation,
            autoRedeemResetCredits: null,
          },
        },
      });
      setSaving(false);
      return;
    }
    const choice = choices.find(({ id }) => event === `source:${id}`);
    const selected = modes.find((item) => item === event);
    if (event !== "history" && selected === undefined && event !== "unlink" && !choice) return;
    const next =
      selected === undefined
        ? { ...mutation, usageAccess: allow ? ("deny" as const) : ("allow" as const) }
        : { ...mutation, quotaMode: selected };
    setSaving(true);
    await mutate({
      environmentId,
      input:
        event === "unlink" || choice
          ? linkQuotaSourceInput(instanceId, driver, choice?.id ?? null)
          : {
              patch: {},
              providerInstanceMutation: next,
            },
    });
    setSaving(false);
  }
  return (
    <>
      <View className="flex-row items-center bg-grouped-card pe-3">
        <View className="min-w-0 flex-1">
          <ListRowLayout
            label={gt("{provider} usage and quota", { provider: name })}
            description={gt("History {history} · {mode}", {
              history: allow
                ? gt("allowed", { $context: "history access" })
                : gt("blocked", { $context: "history access" }),
              mode:
                mode === "linked_source" && linkedId !== undefined
                  ? (resolved.source?.label ?? linked?.label ?? linkedId)
                  : quotaModeLabel(mode, resolve),
            })}
            meta={
              modes.includes("linked_source") &&
              (endpoint || linkedId !== undefined) &&
              resolved.issue ? (
                <Text className="text-xs text-foreground-muted">
                  {resolved.source?.error ?? quotaLinkIssueLabel(resolved.issue, resolve)}
                </Text>
              ) : antigravity ? (
                <Text className="text-xs text-foreground-muted">
                  {antigravityQuotaModeDescription(mode, resolve)}
                </Text>
              ) : undefined
            }
          />
        </View>
        <Menu actions={actions} onPressAction={({ nativeEvent }) => void change(nativeEvent.event)}>
          <ControlPill
            icon="ellipsis"
            disabled={uneditable}
            accessibilityLabel={gt("{provider} usage and quota", { provider: name })}
          />
        </Menu>
      </View>
      {estimate || reported ? (
        <AntigravityQuotaReading
          estimate={estimate}
          reported={reported}
          accentColor={provider.accentColor}
        />
      ) : null}
    </>
  );
}

function AntigravityQuotaReading({
  estimate,
  reported,
  accentColor,
}: {
  readonly estimate: ServerProvider["usageEstimate"];
  readonly reported: ServerProvider["usageLimits"];
  readonly accentColor: string | undefined;
}) {
  const now = useNowMinuteMs();
  return estimate ? (
    <View className="mx-4 my-2 rounded-xl border border-dashed border-border-subtle p-3">
      <LocalUsageEstimate estimate={estimate} now={now} />
    </View>
  ) : (
    <AccountLimits
      first
      dense
      driver={ProviderDriverKind.make("antigravity")}
      label="Antigravity"
      instanceLabel="Antigravity"
      detail={undefined}
      limits={reported}
      now={now}
      accentColor={accentColor}
    />
  );
}

/** Providers the environment's managed policy allows; the rest cannot run or sign in. */
function managedProviders(
  environment: SettingsTarget,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
) {
  return (providersByEnvironment.get(environment.environmentId) ?? []).filter((provider) =>
    isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver),
  );
}

function canManageProvider(provider: ServerProvider) {
  return (
    canAuthenticateProviderInMobileApp(provider) ||
    (provider.driver === "acpRegistry" && provider.installed)
  );
}

function ProviderAccount({
  environment,
  provider,
  divider,
  highlighted = false,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
  readonly highlighted?: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [startedReauthFlow, setStartedReauthFlow] = useState<StartedReauthFlow | null>(null);
  const [suppressionTimedOutFlowId, setSuppressionTimedOutFlowId] = useState<string | null>(null);
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const currentEvidenceSignature = providerAuthEvidenceSignature(provider);
  const pendingRefreshAfterReauth = isProviderAuthExpiryPendingRefresh({
    authPhase: state?.phase,
    authFlowId: state?.flowId,
    startedFlow: startedReauthFlow,
    timedOutFlowId: suppressionTimedOutFlowId,
    currentEvidenceSignature,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bounds the temporary post-reauth refresh suppression window with a timer so stale snapshots cannot mask expiry indefinitely
  useEffect(() => {
    if (!pendingRefreshAfterReauth || startedReauthFlow === null) return;
    const flowId = startedReauthFlow.flowId;
    const timer = setTimeout(() => {
      setSuppressionTimedOutFlowId(flowId);
    }, REAUTH_REFRESH_SUPPRESSION_MS);
    return () => clearTimeout(timer);
  }, [pendingRefreshAfterReauth, startedReauthFlow]);
  const reauthRequired = !pendingRefreshAfterReauth && isProviderReauthRequired(provider);
  const expiryDetail = providerAuthExpiryDetail(provider);
  const signedIn =
    provider.auth.status === "authenticated" ||
    pendingRefreshAfterReauth ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const effectiveSignedIn = !reauthRequired && signedIn;
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    provider.setup?.canAuthenticate !== false &&
    !active &&
    !signedIn &&
    !auth.error &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const callbackPort = (() => {
    if (!url || provider.driver !== "codex") return "1455";
    const parsed = URL.parse(url);
    const redirectUri = parsed?.searchParams.get("redirect_uri");
    const redirect = redirectUri ? URL.parse(redirectUri) : null;
    return redirect?.port || "1455";
  })();
  const disabled = pending || auth.error !== null || isDiscovering;
  async function runResult<A>(
    command: () => Promise<AtomCommandResult<A, unknown>>,
  ): Promise<{ readonly ok: true; readonly value: A } | { readonly ok: false }> {
    if (pendingRef.current) return { ok: false };
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return { ok: true, value: result.value };
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt("Could not update provider sign-in."),
      );
    }
    return { ok: false };
  }
  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    return (await runResult(command)).ok;
  }
  function send(response: ProviderAuthResponse) {
    if (!state?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: state.flowId!, interactionId: interaction.id, response },
      }),
    );
  }
  function field(name: string, label: string, secret: boolean) {
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={label}
        secureTextEntry={secret}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }
  const name = provider.displayName ?? provider.driver;
  const email =
    !active && provider.enabled && (signedIn || reauthRequired)
      ? provider.auth.email?.trim()
      : undefined;
  const methods = state?.methods ?? [];
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const canSignOut =
    !active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const showingReauthState =
    reauthRequired && !active && state?.phase !== "failed" && state?.phase !== "cancelled";
  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? gt("Turned off")
        : reauthRequired
          ? gt("Re-authentication required")
          : signedIn
            ? gt("Signed in")
            : isDiscovering
              ? gt("Discovering sign-in methods…")
              : needsExternalSetup
                ? gt("No in-app sign-in advertised. Follow the provider's docs to finish setup.")
                : !provider.installed
                  ? gt("Not installed")
                  : usesCredentials
                    ? gt("Connect to load models")
                    : gt("Not signed in");
  // A provider with several sign-in methods picks one from a menu on the same control.
  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const removableMethods = methods.filter((method) => method.canRemove);
  const removeActions: MenuAction[] = removableMethods.length
    ? [
        {
          id: "remove",
          title: gt("Remove incomplete connection"),
          attributes: { disabled: disabled || active || !canRemoveMethod },
          subactions: removableMethods.map((method) => ({
            id: `remove:${method.id}`,
            title: method.name,
            attributes: { destructive: true, disabled: disabled || active || !canRemoveMethod },
          })),
        },
      ]
    : [];
  function startSignIn(methodId?: string) {
    const begin = () => {
      const evidenceAtStart = providerAuthEvidenceSignature(provider);
      void runResult(() =>
        start(methodId ? { environmentId, input: { instanceId, methodId } } : target),
      ).then((outcome) => {
        if (outcome.ok && outcome.value.flowId) {
          setSuppressionTimedOutFlowId(null);
          setStartedReauthFlow({
            flowId: outcome.value.flowId,
            evidenceSignature: evidenceAtStart,
          });
        }
      });
    };
    if (requiresProviderSignInConfirmation(provider, { signedIn, reauthRequired })) {
      Dialog.alert(
        provider.driver === "codex"
          ? gt("Change Codex account?")
          : gt("Re-authenticate {provider}?", { provider: name }),
        provider.driver === "codex"
          ? gt(
              "Starting Codex CLI sign-in on {environment} clears the current login even if you cancel.",
              { environment: environment.label },
            )
          : gt(
              "Starting a new {provider} sign-in on {environment} may interrupt running threads sharing this login.",
              { provider: name, environment: environment.label },
            ),
        [
          { text: gt("Cancel"), style: "cancel" },
          { text: gt("Continue"), onPress: begin },
        ],
      );
      return;
    }
    begin();
  }
  function signOut() {
    Dialog.alert(
      gt("Sign out?"),
      gt(
        "Running threads sharing this sign-in on {environment} will stop. Thread history is kept.",
        { environment: environment.label },
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Sign out"),
          style: "destructive",
          onPress: () => {
            void run(() => logout(target));
          },
        },
      ],
    );
  }
  function onMenuAction(id: string) {
    if (id === "signOut") signOut();
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(canSignIn
      ? [
          {
            id: "change",
            title: gt("Change account"),
            image: "person.crop.circle",
            attributes: { disabled: signInDisabled },
            ...(methodActions.length > 1
              ? {
                  subactions: methodActions.map((action) => ({
                    ...action,
                    attributes: { disabled: signInDisabled },
                  })),
                }
              : {}),
          },
        ]
      : []),
    ...(canSignOut
      ? [
          {
            id: "signOut",
            title: gt("Sign out"),
            image: "rectangle.portrait.and.arrow.right",
            attributes: { destructive: true, disabled: disabled || state === null },
          },
        ]
      : []),
  ];
  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : needsExternalSetup && provider.setup?.documentationUrl ? (
    <ControlPill
      variant="pill"
      label={gt("Docs")}
      onPress={() => {
        void tryOpenExternalUrl(provider.setup!.documentationUrl!).then((opened) => {
          if (!opened) setError(gt("Could not open the provider docs."));
        });
      }}
    />
  ) : active && state?.flowId ? (
    <ControlPill
      variant="pill"
      label={gt("Cancel")}
      accessibilityLabel={gt("Cancel {provider} sign-in", { provider: name })}
      disabled={disabled}
      onPress={() => {
        void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
      }}
    />
  ) : effectiveSignedIn && !active && accountActions.length > 0 ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt("{provider} account options", { provider: name })}
      title={name}
      actions={accountActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        icon="ellipsis"
        accessibilityLabel={gt("{provider} account options", { provider: name })}
      />
    </Menu>
  ) : canSignIn && !effectiveSignedIn && methodActions.length > 1 && !signInDisabled ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={
        reauthRequired
          ? gt("Re-authenticate {provider}", { provider: name })
          : gt("Sign in to {provider}", { provider: name })
      }
      title={gt("Sign in with")}
      actions={[...methodActions, ...removeActions]}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill
        variant="primary"
        label={reauthRequired ? gt("Re-authenticate") : gt("Sign in")}
        accessibilityLabel={
          reauthRequired
            ? gt("Re-authenticate {provider}", { provider: name })
            : gt("Sign in to {provider}", { provider: name })
        }
      />
    </Menu>
  ) : canSignIn && !effectiveSignedIn ? (
    <ControlPill
      variant="primary"
      label={
        reauthRequired ? gt("Re-authenticate") : usesCredentials ? gt("Connect") : gt("Sign in")
      }
      accessibilityLabel={
        reauthRequired
          ? gt("Re-authenticate {provider}", { provider: name })
          : usesCredentials
            ? gt("Connect to {provider}", { provider: name })
            : gt("Sign in to {provider}", { provider: name })
      }
      disabled={signInDisabled}
      onPress={() => startSignIn()}
    />
  ) : null;
  return (
    <View
      className={cn(
        divider && "border-t border-border-subtle",
        highlighted && "bg-danger-foreground/5",
      )}
    >
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <ProviderAccountSummary
          key={email}
          name={name}
          status={status}
          email={email}
          tone={showingReauthState ? "danger" : "default"}
          detail={
            showingReauthState
              ? (expiryDetail ?? gt("Session expired or revoked. Sign in again."))
              : null
          }
        />
        {trailing}
      </View>
      {url ? (
        <SettingsActionRow
          icon="globe"
          label={gt("Open sign-in page")}
          disabled={disabled}
          onPress={() => {
            void (async () => {
              if (
                interaction?.type === "browser" &&
                interaction.requiresConsent &&
                !(await send({ type: "browser", action: "accept" }))
              )
                return;
              if (!(await tryOpenExternalUrl(url, "provider-auth")))
                setError(gt("Could not open the sign-in page."));
            })().catch(() => setError(gt("Could not open the sign-in page.")));
          }}
        />
      ) : null}
      {interaction?.type === "deviceCode" ||
      interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      showCallback ||
      error ||
      auth.error ? (
        <View className="gap-2 px-4 pb-3">
          {interaction?.type === "deviceCode" ? (
            <Text selectable className="text-foreground">
              <T>
                Enter code <Var>{interaction.userCode}</Var> on the sign-in page.
              </T>
            </Text>
          ) : null}
          {interaction?.type === "terminal" ? (
            <>
              <ScrollView className="max-h-64" nestedScrollEnabled>
                <Text selectable className="font-mono text-sm text-foreground">
                  {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
                </Text>
              </ScrollView>
              {field("input", gt("Terminal response"), true)}
              <SettingsActionRow
                icon="arrow.up"
                label={gt("Send response")}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {interaction?.type === "credentials" ? (
            <>
              {interaction.fields.map((entry) => (
                <View key={entry.name}>{field(entry.name, entry.label, entry.secret)}</View>
              ))}
              <SettingsActionRow
                icon="person.crop.circle"
                label={gt("Connect")}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "credentials", values }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {showCallback ? (
            <>
              {field(
                "callback",
                provider.driver === "codex"
                  ? gt("Paste http://localhost:{port}/auth/callback?... URL", {
                      port: callbackPort,
                    })
                  : gt("Final localhost URL"),
                false,
              )}
              <SettingsActionRow
                icon="arrow.right"
                label={gt("Continue")}
                disabled={disabled || !values.callback?.trim()}
                onPress={() => {
                  if (!state?.flowId) return;
                  void run(() =>
                    complete({
                      environmentId,
                      input: { instanceId, flowId: state.flowId!, callbackUrl: values.callback! },
                    }),
                  ).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {error || auth.error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error ?? auth.error}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ProviderAccountSummary({
  name,
  status,
  email,
  tone = "default",
  detail,
}: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
  readonly tone?: "default" | "danger";
  readonly detail?: string | null;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <>
      <Text textRole="body" className="text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Text
        accessibilityLiveRegion="polite"
        textRole="footnote"
        className={tone === "danger" ? "text-danger-foreground" : "text-foreground-muted"}
      >
        {email ? `${status} · ${revealed ? email : "••••••@••••••"}` : status}
      </Text>
      {detail ? (
        <Text textRole="footnote" className="text-foreground-muted" numberOfLines={3}>
          {detail}
        </Text>
      ) : null}
    </>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, status, detail].filter(Boolean).join(", ")}
        className="min-w-0 shrink grow gap-0.5"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, status, revealed ? email : null, detail]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={revealed ? gt("Hides the account email") : gt("Reveals the account email")}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow gap-0.5"
    >
      {content}
    </Pressable>
  );
}
