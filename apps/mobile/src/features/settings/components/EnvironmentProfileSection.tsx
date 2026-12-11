import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  AuthAccessReadScope,
  DEFAULT_ENVIRONMENT_PROFILE_SETTINGS,
  type EnvironmentId,
  type EnvironmentProfileId,
  type ProfileRoamingPushResult,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { peerLinkEnvironment } from "../../../state/peerLinks";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

const commandOptions = { reportFailure: false, reportDefect: false } as const;

export function EnvironmentProfileSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const current = config?.settings?.environmentProfile ?? DEFAULT_ENVIRONMENT_PROFILE_SETTINGS;
  const supportsRoaming = config?.environment.capabilities.profileRoaming === true;
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const canClearRoaming = useAtomValue(
    peerLinkEnvironment.clearProfileRoaming.permissionAtom(environmentId),
  );
  const canPushRoaming = useAtomValue(
    peerLinkEnvironment.pushProfileRoaming.permissionAtom(environmentId),
  );
  const canReadAccess = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const offersLinks = canReadAccess && offersLinkedEnvironments(config);

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, commandOptions);
  const clearRoaming = useAtomCommand(peerLinkEnvironment.clearProfileRoaming, commandOptions);
  const pushRoaming = useAtomCommand(peerLinkEnvironment.pushProfileRoaming, commandOptions);

  const roamingQuery = useEnvironmentQuery(
    supportsRoaming ? peerLinkEnvironment.profileRoamingState({ environmentId, input: {} }) : null,
  );
  const linksQuery = useEnvironmentQuery(
    supportsRoaming && offersLinks ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );

  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [roamingBusy, setRoamingBusy] = useState(false);
  const [pushingTargetId, setPushingTargetId] = useState<EnvironmentId | null>(null);
  const [roamingStatus, setRoamingStatus] = useState<{
    readonly error: boolean;
    readonly text: string;
  } | null>(null);

  const bundle = roamingQuery.data?.bundle ?? null;
  const peerLinks = linksQuery.data?.links ?? [];

  const saveProfile = async (profile: EnvironmentProfileId) => {
    if (!canUpdate || busy || current.profile === profile) return;
    setBusy(true);
    setFailed(false);
    const result = await updateSettings({
      environmentId,
      input: { patch: { environmentProfile: { profile } } },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailed(true);
      return;
    }
    setRoamingStatus(null);
    if (supportsRoaming) roamingQuery.refresh();
  };

  const formatPushFailure = (outcome: ProfileRoamingPushResult, peerLabel: string): string => {
    switch (outcome.reason) {
      case "profile_mismatch":
        return gt("{label} is on a different environment profile.", { label: peerLabel });
      case "insufficient_access":
        return gt("Pushing roaming bundles requires a full-access link to {label}.", {
          label: peerLabel,
        });
      case "incompatible":
        return gt("{label} needs an update before it can receive profile roaming bundles.", {
          label: peerLabel,
        });
      case "mode_limit_exceeded":
        return gt("Managed policy blocks roaming pushes to {label}.", { label: peerLabel });
      case "disabled":
        return gt("Linked environments must be enabled on both machines.");
      case "unreachable":
        return gt("Could not reach {label}.", { label: peerLabel });
      default:
        return (
          outcome.message ?? gt("Could not push roaming bundle to {label}.", { label: peerLabel })
        );
    }
  };

  const handleClear = async () => {
    if (!canClearRoaming || roamingBusy) return;
    setRoamingBusy(true);
    setRoamingStatus(null);
    const result = await clearRoaming({ environmentId, input: {} });
    setRoamingBusy(false);
    if (result._tag === "Failure") {
      setRoamingStatus({
        error: true,
        text: gt("Could not clear roaming bundle for this profile."),
      });
      return;
    }
    setRoamingStatus({
      error: false,
      text: gt("Cleared roaming bundle for profile '{profile}'.", { profile: current.profile }),
    });
  };

  const handlePush = async (targetEnvironmentId: EnvironmentId, peerLabel: string) => {
    if (!canPushRoaming || pushingTargetId !== null) return;
    setPushingTargetId(targetEnvironmentId);
    setRoamingStatus(null);
    const result = await pushRoaming({
      environmentId,
      input: { environmentId: targetEnvironmentId },
    });
    setPushingTargetId(null);
    if (result._tag === "Failure") {
      setRoamingStatus({
        error: true,
        text: gt("Could not push roaming bundle to {label}.", { label: peerLabel }),
      });
      return;
    }
    const outcome = result.value;
    if (!outcome.ok) {
      setRoamingStatus({ error: true, text: formatPushFailure(outcome, peerLabel) });
      return;
    }
    setRoamingStatus({
      error: false,
      text: gt("Pushed profile '{profile}' (rev {revision}) to {label}.", {
        profile: outcome.profile,
        revision: String(outcome.revision),
        label: peerLabel,
      }),
    });
  };

  return (
    <SettingsSection
      title={gt("Environment profile")}
      footer={gt(
        "Memory storage, search, and private recall stay isolated to the active profile. Switching profiles hides memories from other profiles without deleting them.",
      )}
    >
      <View className="gap-3 p-4">
        <Text className="text-xs text-foreground-muted">
          {gt("Active profile: {profile}", { profile: current.profile })}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          {(
            [
              { value: "personal", label: gt("Personal") },
              { value: "work", label: gt("Work") },
            ] as const
          ).map((choice) => (
            <Button
              key={choice.value}
              size="compact"
              tone={current.profile === choice.value ? "primary" : "secondary"}
              label={choice.label}
              disabled={!canUpdate || busy || current.profile === choice.value}
              onPress={() => void saveProfile(choice.value)}
            />
          ))}
        </View>
        {failed ? (
          <Text className="text-xs text-danger-foreground">
            {gt("Could not update environment profile.")}
          </Text>
        ) : null}

        {supportsRoaming && bundle ? (
          <View className="gap-2 border-t border-border pt-3">
            <Text className="font-t3-medium text-xs text-foreground">
              {gt("Roaming bundle (rev {revision})", { revision: String(bundle.revision) })}
            </Text>
            <Text className="text-xs text-foreground-secondary">
              {gt("{skills} approved skills · {templates} MCP templates", {
                skills: String(bundle.skills.length),
                templates: String(bundle.mcpTemplates.length),
              })}
            </Text>
            {bundle.source ? (
              <Text className="text-xs text-foreground-muted">
                {gt("Synced from {label}", { label: bundle.source.label })}
              </Text>
            ) : null}
            {canClearRoaming && (bundle.skills.length > 0 || bundle.mcpTemplates.length > 0) ? (
              <View className="self-start">
                <Button
                  size="compact"
                  tone="secondary"
                  label={gt("Clear bundle")}
                  loading={roamingBusy}
                  disabled={roamingBusy}
                  onPress={() => void handleClear()}
                />
              </View>
            ) : null}
            {offersLinks && peerLinks.length > 0 ? (
              <View className="gap-2 pt-1">
                <Text className="text-xs text-foreground-muted">
                  {gt("Push active profile to linked environment")}
                </Text>
                {peerLinks.map((peer) => {
                  const eligible = peer.access === "full-access" && canPushRoaming;
                  return (
                    <View
                      key={peer.environmentId}
                      className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-subtle px-3 py-2"
                    >
                      <View className="min-w-0 flex-1">
                        <Text className="text-xs font-t3-medium text-foreground">{peer.label}</Text>
                        <Text className="text-xs text-foreground-muted">
                          {peer.access === "full-access"
                            ? peer.access
                            : gt("Requires full-access link")}
                        </Text>
                      </View>
                      <Button
                        size="compact"
                        tone="secondary"
                        label={gt("Push bundle")}
                        loading={pushingTargetId === peer.environmentId}
                        disabled={!eligible || pushingTargetId !== null}
                        onPress={() => void handlePush(peer.environmentId, peer.label)}
                      />
                    </View>
                  );
                })}
              </View>
            ) : null}
            {roamingStatus ? (
              <Text
                className={
                  roamingStatus.error
                    ? "text-xs text-danger-foreground"
                    : "text-xs text-foreground-secondary"
                }
              >
                {roamingStatus.text}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}
