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
import {
  dismissProviderAuthExpiry,
  getDismissedProviderAuthExpirySignature,
  subscribeProviderAuthExpiryDismissals,
} from "./providerAuthExpiryDismissals";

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
  const providerInstanceId = provider?.instanceId ?? null;
  const dismissedSignature = useSyncExternalStore(
    subscribeProviderAuthExpiryDismissals,
    () =>
      providerInstanceId === null
        ? undefined
        : getDismissedProviderAuthExpirySignature(
            props.environmentId,
            props.threadId,
            providerInstanceId,
          ),
    () => undefined,
  );
  if (!provider || !isProviderReauthRequired(provider)) return null;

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
        <Text className="text-sm font-zxcz-medium text-foreground">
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
              <Text className="text-sm font-zxcz-medium text-primary">{actionLabel}</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Dismiss")}
        hitSlop={8}
        onPress={() =>
          dismissProviderAuthExpiry(
            props.environmentId,
            props.threadId,
            provider.instanceId,
            failureSignature,
          )
        }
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
