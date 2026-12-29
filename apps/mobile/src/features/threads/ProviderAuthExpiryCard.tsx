import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type {
  EnvironmentId,
  ManagedPolicySummary,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import {
  canAuthenticateProviderInMobileApp,
  hasMobileProviderRecoveryAction,
  isProviderReauthRequired,
  providerAuthExpiryDetail,
  providerAuthFailureSignature,
} from "../settings/providerAuthExpiry";

const dismissedExpiryByScope = new Map<string, string>();
const dismissalListeners = new Set<() => void>();

function notifyDismissalListeners() {
  for (const listener of dismissalListeners) listener();
}

function subscribeDismissals(listener: () => void) {
  dismissalListeners.add(listener);
  return () => {
    dismissalListeners.delete(listener);
  };
}

function expiryDismissalScopeKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  providerInstanceId: ServerProvider["instanceId"],
): string {
  return `${environmentId}\u0000${threadId}\u0000${providerInstanceId}`;
}

export function resetProviderAuthExpiryDismissalsForTests(): void {
  dismissedExpiryByScope.clear();
  notifyDismissalListeners();
}

export function ProviderAuthExpiryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly provider: ServerProvider | null | undefined;
  readonly managedPolicy?: ManagedPolicySummary | null;
  readonly canManageProviders: boolean;
  readonly onOpenProviders: () => void;
}) {
  const gt = useGT();
  const provider = props.provider;
  const scopeKey = provider
    ? expiryDismissalScopeKey(props.environmentId, props.threadId, provider.instanceId)
    : null;
  const dismissedSignature = useSyncExternalStore(
    subscribeDismissals,
    () => (scopeKey === null ? undefined : dismissedExpiryByScope.get(scopeKey)),
    () => undefined,
  );
  const reauthRequired = Boolean(provider && isProviderReauthRequired(provider));
  if (!reauthRequired || !provider || scopeKey === null) {
    // Clearing stored dismissal on healthy recovery ensures a future expiration re-prompts.
    if (scopeKey !== null && dismissedExpiryByScope.delete(scopeKey)) {
      queueMicrotask(notifyDismissalListeners);
    }
    return null;
  }

  const failureSignature = providerAuthFailureSignature(provider);
  if (dismissedSignature === failureSignature) return null;

  const providerName =
    provider.displayName ?? providerClients.get(provider.driver)?.label ?? provider.driver;
  const detail =
    providerAuthExpiryDetail(provider) ??
    gt("Session expired or revoked. Sign in again to continue.");
  const canInAppReauth = canAuthenticateProviderInMobileApp(provider);
  const canOpenAccountRow =
    props.canManageProviders && hasMobileProviderRecoveryAction(provider, props.managedPolicy);
  const actionLabel = canInAppReauth ? gt("Re-authenticate") : gt("Open provider settings");

  return (
    <View
      accessibilityRole="alert"
      className="mx-3 mb-2 flex-row gap-2 rounded-xl border border-danger-foreground/25 bg-screen p-3"
    >
      <View className="pt-0.5">
        <SymbolView
          name="exclamationmark.triangle"
          size={16}
          tintColorClassName="accent-danger-foreground"
          type="monochrome"
        />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <Text className="text-sm font-t3-medium text-foreground">
          {gt("{provider} authentication expired", { provider: providerName })}
        </Text>
        <Text className="text-sm text-foreground-muted">{detail}</Text>
        {canOpenAccountRow ? (
          // The margins cancel the 44pt touch height so the link sits 8pt under the text.
          <View className="-mb-3 -mt-2 flex-row flex-wrap gap-x-4">
            <Pressable
              accessibilityRole="button"
              hitSlop={{ left: 8, right: 8 }}
              onPress={props.onOpenProviders}
              className="min-h-11 justify-center active:opacity-70"
            >
              <Text className="text-sm font-t3-medium text-primary">{actionLabel}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Dismiss")}
        hitSlop={8}
        onPress={() => {
          dismissedExpiryByScope.set(scopeKey, failureSignature);
          notifyDismissalListeners();
        }}
        className="-mr-1 -mt-1 h-8 w-8 items-center justify-center rounded-full active:opacity-70"
      >
        <SymbolView
          name="xmark"
          size={13}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}
