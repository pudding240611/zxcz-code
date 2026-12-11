import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_ENVIRONMENT_PROFILE_SETTINGS,
  EnvironmentProfileId,
  type EnvironmentId,
  type EnvironmentProfileId as EnvironmentProfileIdType,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsSection } from "./settingsLayout";

const commandOptions = { reportFailure: false, reportDefect: false } as const;
const isProfileId = Schema.is(EnvironmentProfileId);

export function EnvironmentProfileSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const current = config?.settings?.environmentProfile ?? DEFAULT_ENVIRONMENT_PROFILE_SETTINGS;
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, commandOptions);

  const [customProfile, setCustomProfile] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const saveProfile = async (profile: EnvironmentProfileIdType) => {
    if (!canUpdateSettings || busy) return;
    setBusy(true);
    setError(null);
    const result = await updateSettings({
      environmentId,
      input: { patch: { environmentProfile: { profile } } },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(gt("Could not update environment profile."));
      return;
    }
    setCustomProfile("");
  };

  const trimmedCustom = customProfile.trim().toLowerCase();
  const customValid = trimmedCustom.length > 0 && isProfileId(trimmedCustom);

  return (
    <SettingsSection id="environment-profile" title={gt("Environment profile")}>
      <div className="grid gap-4 p-4">
        <p className="text-sm text-muted-foreground">
          {gt(
            "Memory storage, search, and private recall stay isolated to the active profile. Switching profiles hides memories from other profiles without deleting them.",
          )}
        </p>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">
            <T>Active profile</T>
          </span>
          <Badge variant="outline">{current.profile}</Badge>
          {(
            [
              { value: "personal", label: gt("Personal") },
              { value: "work", label: gt("Work") },
            ] as const
          ).map((choice) => (
            <Button
              key={choice.value}
              size="sm"
              variant={current.profile === choice.value ? "default" : "outline"}
              disabled={!canUpdateSettings || busy || current.profile === choice.value}
              onClick={() => void saveProfile(choice.value)}
            >
              {choice.label}
            </Button>
          ))}
        </div>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!customValid) return;
            void saveProfile(trimmedCustom);
          }}
        >
          <Input
            size="sm"
            className="max-w-xs"
            value={customProfile}
            disabled={!canUpdateSettings || busy}
            onChange={(event) => setCustomProfile(event.target.value)}
            placeholder={gt("Custom profile slug (e.g. client-a)")}
            aria-label={gt("Custom profile slug")}
          />
          <Button
            size="sm"
            variant="outline"
            type="submit"
            disabled={!canUpdateSettings || busy || !customValid}
          >
            <T>Switch profile</T>
          </Button>
        </form>
      </div>
    </SettingsSection>
  );
}
