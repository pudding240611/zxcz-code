import {
  AuthAccessWriteScope,
  AuthMemoryReadScope,
  AuthMemoryWriteScope,
  AuthStandardClientScopes,
  type AuthGrantScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as Clipboard from "expo-clipboard";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope, useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";

const memoryScopes = AUTH_SCOPE_OPTIONS.filter(
  ({ scope }) => scope === AuthMemoryReadScope || scope === AuthMemoryWriteScope,
);

export function MemoryAccessSection({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const canDelegate = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canRead = useEnvironmentScope(environmentId, AuthMemoryReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthMemoryWriteScope);
  const create = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
    reportDefect: false,
  });
  const [read, setRead] = useState(false);
  const [write, setWrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if ((!canDelegate || !canRead) && (read || write)) {
    setRead(false);
    setWrite(false);
  } else if (!canWrite && write) {
    setWrite(false);
  }

  async function createCode() {
    if (
      busy ||
      !read ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !readEnvironmentScope(environmentId, AuthMemoryReadScope) ||
      (write && !readEnvironmentScope(environmentId, AuthMemoryWriteScope))
    )
      return;
    const scopes: AuthGrantScope[] = [
      ...AuthStandardClientScopes.filter((scope) => readEnvironmentScope(environmentId, scope)),
      AuthMemoryReadScope,
      ...(write ? [AuthMemoryWriteScope] : []),
    ];
    setBusy(true);
    setFailed(false);
    const result = await create({ environmentId, input: { scopes } });
    setBusy(false);
    if (result._tag === "Failure") {
      setFailed(true);
      return;
    }
    setRead(false);
    setWrite(false);
    Dialog.alert(
      gt("Pairing code"),
      gt("Enter this code with the environment address on the device you want to pair."),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Copy code"),
          onPress: () => void Clipboard.setStringAsync(result.value.credential),
        },
      ],
    );
  }

  if (!canDelegate || !canRead) return null;
  return (
    <SettingsSection title={gt("Sharing & access")}>
      {memoryScopes
        .filter(({ scope }) => scope === AuthMemoryReadScope || canWrite)
        .map(({ scope, title, description }) => (
          <ListToggleRow
            key={scope}
            label={m(title)}
            description={m(description)}
            disabled={busy || (scope === AuthMemoryWriteScope && !read)}
            value={scope === AuthMemoryReadScope ? read : write}
            onValueChange={
              scope === AuthMemoryReadScope
                ? (checked) => {
                    setRead(checked);
                    if (!checked) setWrite(false);
                  }
                : setWrite
            }
          />
        ))}
      <ListActionRow
        label={gt("Create pairing code")}
        description={gt(
          "Includes the standard device permissions you hold and the memory permissions selected above.",
        )}
        loading={busy}
        disabled={!read}
        onPress={() => void createCode()}
      />
      {failed ? (
        <Text accessibilityRole="alert" className="px-4 py-2 text-danger-foreground">
          {gt("Could not create pairing code.")}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
