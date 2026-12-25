import {
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderBillingKind,
  UsageLimitSourceId,
  type EnvironmentId,
  type ServerProvider,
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
import { DraftInput } from "../ui/draft-input";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const CLI_PROXY_NAME = "CLI Proxy";
const NO_TARGET_INSTANCE = "__none__";
const CPA_DRIVERS = [
  { id: ProviderDriverKind.make("codex"), label: "Codex" },
  { id: ProviderDriverKind.make("claudeAgent"), label: "Claude" },
  { id: ProviderDriverKind.make("grok"), label: "Grok" },
];

export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  providerInstances,
  providers,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly providerInstances?: UnifiedSettings["providerInstances"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders);
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);
  const entries = Object.entries(sources);
  const instanceOptions = Object.entries(providerInstances ?? {}).map(([rawId, cfg]) => {
    const id = ProviderInstanceId.make(rawId);
    const live = providers?.find((entry) => entry.instanceId === id);
    return {
      id,
      label: live?.displayName?.trim() || cfg.displayName?.trim() || rawId,
      billingKind: resolveProviderBillingKind(cfg, cfg.driver),
    };
  });

  const commitLowBalanceThreshold = (
    id: UsageLimitSourceId,
    current: number | undefined,
    raw: string,
  ) => {
    const trimmed = raw.trim();
    if (trimmed === "") {
      if (current !== undefined) {
        updateSettings({
          usageLimitSources: { [id]: { operation: "setPolicy", lowBalanceThresholdUsd: null } },
        });
      }
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      toastManager.add({
        type: "error",
        title: gt("Invalid low balance threshold"),
        description: gt("Enter a non-negative number."),
      });
      return;
    }
    if (parsed !== current) {
      updateSettings({
        usageLimitSources: { [id]: { operation: "setPolicy", lowBalanceThresholdUsd: parsed } },
      });
    }
  };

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
            const kindLabel =
              source.kind === "http"
                ? source.httpProtocol === "openai_billing"
                  ? gt("OpenAI-compatible billing")
                  : gt("HTTP quota source")
                : CLI_PROXY_NAME;
            const label = source.label?.trim() || source.url;
            const allowed = source.allowedProviders ?? CPA_DRIVERS.map(({ id }) => id);
            const codexAllowed = allowed.includes(ProviderDriverKind.make("codex"));
            const selectedTarget =
              source.targetInstanceId !== undefined
                ? instanceOptions.find((option) => option.id === source.targetInstanceId)
                : undefined;
            const nonRelayTarget =
              source.kind === "http" &&
              selectedTarget !== undefined &&
              selectedTarget.billingKind !== "balance_relay";
            return (
              <SettingsRow
                key={id}
                title={label}
                description={
                  <span className="flex flex-col gap-0.5 break-all">
                    <span>
                      {source.enabled ? kindLabel : gt("{name} · Disabled", { name: kindLabel })}
                      {label !== source.url ? ` · ${source.url}` : ""}
                    </span>
                    {nonRelayTarget ? (
                      <span className="break-normal text-xs text-muted-foreground">
                        <T>
                          Target instance is not marked as a balance relay. Set Billing kind to
                          Balance relay for failover routing.
                        </T>
                      </span>
                    ) : null}
                  </span>
                }
                control={
                  !readOnly ? (
                    <div className="flex flex-wrap items-center justify-end gap-2">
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
                        <>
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
                          {codexAllowed ? (
                            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                              <Switch
                                size="sm"
                                aria-label={gt("Auto-redeem Codex credits for {source}", {
                                  source: label,
                                })}
                                checked={source.autoRedeemResetCredits === true}
                                onCheckedChange={(autoRedeemResetCredits) =>
                                  updateSettings({
                                    usageLimitSources: {
                                      [id]: { operation: "setPolicy", autoRedeemResetCredits },
                                    },
                                  })
                                }
                              />
                              <T>Auto-redeem Codex credits</T>
                            </label>
                          ) : null}
                        </>
                      ) : (
                        <>
                          {instanceOptions.length > 0 || source.targetInstanceId !== undefined ? (
                            <Select
                              value={source.targetInstanceId ?? NO_TARGET_INSTANCE}
                              onValueChange={(value) => {
                                if (value === null) return;
                                updateSettings({
                                  usageLimitSources: {
                                    [id]: {
                                      operation: "setPolicy",
                                      targetInstanceId:
                                        value === NO_TARGET_INSTANCE
                                          ? null
                                          : ProviderInstanceId.make(value),
                                    },
                                  },
                                });
                              }}
                            >
                              <SelectTrigger
                                size="sm"
                                aria-label={gt("Target provider instance for {source}", {
                                  source: label,
                                })}
                              >
                                <SelectValue>
                                  {selectedTarget
                                    ? selectedTarget.label
                                    : source.targetInstanceId !== undefined
                                      ? source.targetInstanceId
                                      : gt("No target")}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectPopup>
                                <SelectItem value={NO_TARGET_INSTANCE}>
                                  {gt("No target")}
                                </SelectItem>
                                {instanceOptions.map((option) => (
                                  <SelectItem key={option.id} value={option.id}>
                                    {option.label}
                                  </SelectItem>
                                ))}
                              </SelectPopup>
                            </Select>
                          ) : null}
                          <DraftInput
                            size="sm"
                            className="w-24"
                            inputMode="decimal"
                            aria-label={gt("Low balance threshold for {source}", { source: label })}
                            placeholder={gt("Min $")}
                            value={
                              source.lowBalanceThresholdUsd === undefined
                                ? ""
                                : String(source.lowBalanceThresholdUsd)
                            }
                            onCommit={(raw) =>
                              commitLowBalanceThreshold(id, source.lowBalanceThresholdUsd, raw)
                            }
                          />
                        </>
                      )}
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
          {...(providerInstances !== undefined ? { providerInstances } : {})}
          {...(providers !== undefined ? { providers } : {})}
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
