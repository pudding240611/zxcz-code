import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_ENVIRONMENT_PROFILE_SETTINGS,
  type EnvironmentId,
  type EnvironmentProfileId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

export function EnvironmentProfileSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const current = config?.settings?.environmentProfile ?? DEFAULT_ENVIRONMENT_PROFILE_SETTINGS;
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
    reportDefect: false,
  });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const saveProfile = async (profile: EnvironmentProfileId) => {
    if (!canUpdate || busy || current.profile === profile) return;
    setBusy(true);
    setFailed(false);
    const result = await updateSettings({
      environmentId,
      input: { patch: { environmentProfile: { profile } } },
    });
    setBusy(false);
    if (result._tag === "Failure") setFailed(true);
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
      </View>
    </SettingsSection>
  );
}
