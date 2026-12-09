import {
  ProviderDriverKind,
  UsageLimitSourceId,
  type EnvironmentId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const CLI_PROXY_NAME = "CLI Proxy";
const CPA_DRIVERS = [
  { id: ProviderDriverKind.make("codex"), label: "Codex" },
  { id: ProviderDriverKind.make("claudeAgent"), label: "Claude" },
  { id: ProviderDriverKind.make("grok"), label: "Grok" },
];

export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders);
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);
  const entries = Object.entries(sources);

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        headerAction={
          !readOnly ? (
            <div className="flex gap-2">
              <Button size="xs" variant="outline" onClick={() => setAdding("cliproxy")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add hub</T>
              </Button>
              <Button size="xs" variant="outline" onClick={() => setAdding("http")}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add HTTP source</T>
              </Button>
            </div>
          ) : null
        }
      >
        {entries.length === 0 ? (
          <SettingsRow title={gt("No usage sources configured.")} />
        ) : (
          entries.map(([rawId, source]) => {
            const id = UsageLimitSourceId.make(rawId);
            const kindLabel = source.kind === "http" ? gt("HTTP quota source") : CLI_PROXY_NAME;
            const label = source.label?.trim() || source.url;
            const allowed = source.allowedProviders ?? CPA_DRIVERS.map(({ id }) => id);
            return (
              <SettingsRow
                key={id}
                title={label}
                description={
                  <span className="break-all">
                    {source.enabled ? kindLabel : gt("{name} · Disabled", { name: kindLabel })}
                    {label !== source.url ? ` · ${source.url}` : ""}
                  </span>
                }
                control={
                  !readOnly ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Switch
                        size="sm"
                        aria-label={gt("Enable usage source {source}", { source: label })}
                        checked={source.enabled}
                        onCheckedChange={(enabled) =>
                          updateSettings({
                            usageLimitSources: { [id]: { operation: "setPolicy", enabled } },
                          })
                        }
                      />
                      {source.kind === "cliproxy" ? (
                        <Menu>
                          <MenuTrigger render={<Button size="xs" variant="outline" />}>
                            <T>Allowed providers</T>
                          </MenuTrigger>
                          <MenuPopup>
                            {CPA_DRIVERS.map(({ id: driver, label }) => (
                              <MenuCheckboxItem
                                key={driver}
                                checked={allowed.includes(driver)}
                                onCheckedChange={(checked) => {
                                  const allowedProviders = checked
                                    ? [...allowed, driver]
                                    : allowed.filter((value) => value !== driver);
                                  updateSettings({
                                    usageLimitSources: {
                                      [id]: { operation: "setPolicy", allowedProviders },
                                    },
                                  });
                                }}
                              >
                                {label}
                              </MenuCheckboxItem>
                            ))}
                          </MenuPopup>
                        </Menu>
                      ) : null}
                      {source.enabled && canRefresh ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() =>
                            void refresh({
                              environmentId,
                              input: { limitsOnly: true, sourceId: id },
                            })
                          }
                        >
                          <T>Refresh limits</T>
                        </Button>
                      ) : null}
                      <RemoveUsageProviderButton
                        label={label}
                        onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                      />
                    </div>
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>
      {adding && !readOnly ? (
        <AddUsageLimitSourceDialog
          open
          kind={adding}
          onOpenChange={(open) => {
            if (!open) setAdding(null);
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </>
  );
}

function RemoveUsageProviderButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The saved connection and its credentials are removed from this environment.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
