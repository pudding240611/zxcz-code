import { useGT } from "gt-react-native";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { supportsPeerLinks } from "@t3tools/client-runtime/link-request";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { useFocusEffect } from "@react-navigation/native";
import { AuthAccessReadScope, type EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useCallback, useContext, useState } from "react";
import { AppState, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentServerConfig } from "../../state/entities";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

const UNLINK_COMMAND_LABEL = "unlink environment";

export function LinkedEnvironmentsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const config = useEnvironmentServerConfig(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthAccessReadScope);
  const canUnlink = useAtomValue(peerLinkEnvironment.unlink.permissionAtom(props.environmentId));
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, { label: UNLINK_COMMAND_LABEL });
  const [forgettingId, setForgettingId] = useState<EnvironmentId | null>(null);
  const supported = canRead && supportsPeerLinks(config);
  const listAtom = supported
    ? peerLinkEnvironment.list({ environmentId: props.environmentId, input: {} })
    : null;
  const links = useEnvironmentQuery(listAtom);
  const registry = useContext(RegistryContext);
  // Links change outside this client, and the shared list only revalidates when built, so
  // showing the screen and bringing the app back ask again.
  useFocusEffect(
    useCallback(() => {
      if (listAtom === null) return;
      const askAgain = () => {
        if (!registry.get(listAtom).waiting) registry.refresh(listAtom);
      };
      askAgain();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") askAgain();
      });
      return () => subscription.remove();
    }, [listAtom, registry]),
  );
  const [nowMs, setNowMs] = useState(Date.now);
  const hasLinks = supported && (links.data?.links.length ?? 0) > 0;
  useFocusEffect(
    useCallback(() => {
      if (!hasLinks) return;
      const updateNow = () => setNowMs(Date.now());
      updateNow();
      const timer = setInterval(updateNow, 60_000);
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") updateNow();
      });
      return () => {
        clearInterval(timer);
        subscription.remove();
      };
    }, [hasLinks]),
  );
  const handleForget = (link: PeerLinkSummary) => {
    Dialog.confirm({
      title: gt("Forget {title}", { title: link.label }),
      message: gt("Forget a linked environment"),
      confirmText: gt("Forget"),
      destructive: true,
      onConfirm: () => {
        setForgettingId(link.environmentId);
        void unlink({
          environmentId: props.environmentId,
          input: { environmentId: link.environmentId },
        }).finally(() => {
          setForgettingId((current) => (current === link.environmentId ? null : current));
        });
      },
    });
  };
  if (!supported || links.error || !links.data || links.data.links.length === 0) return null;
  const now = DateTime.makeUnsafe(nowMs);
  return (
    <View className="mt-5 gap-3">
      <SettingsSection
        title={gt("Linked from {environment}", { environment: props.environmentLabel })}
      >
        {links.data.links.map((link) => {
          const health = peerLinkHealth(link, now);
          const status =
            health.kind === "expired"
              ? gt("Expired. Link it again with a new pairing code.")
              : health.kind === "unreachable"
                ? (health.detail ?? gt("Not answering right now."))
                : health.kind === "failing"
                  ? health.detail
                  : health.expiresInDays !== null
                    ? gt(
                        "{count, plural, one {Expires in {count} day} other {Expires in {count} days}}",
                        { count: health.expiresInDays },
                      )
                    : gt("Reachable");
          return (
            <View
              key={link.environmentId}
              className="flex-row items-center justify-between gap-3 p-4"
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-base font-zxcz-bold text-foreground">{link.label}</Text>
                <Text
                  className={
                    health.kind === "reachable" && health.expiresInDays === null
                      ? "text-xs text-foreground-muted"
                      : "text-xs text-danger-foreground"
                  }
                  numberOfLines={2}
                >
                  {status}
                </Text>
              </View>
              {canUnlink ? (
                <Button
                  label={gt("Forget")}
                  accessibilityLabel={gt("Forget {title}", { title: link.label })}
                  tone="danger"
                  size="compact"
                  loading={forgettingId === link.environmentId}
                  disabled={forgettingId !== null}
                  onPress={() => handleForget(link)}
                />
              ) : null}
            </View>
          );
        })}
      </SettingsSection>
    </View>
  );
}
