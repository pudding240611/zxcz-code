import { useAtomValue } from "@effect/atom-react";
import { linkQuotaSourceInput } from "@t3tools/client-runtime/state/usage";
import {
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceConfig,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { quotaSourceChoices, resolveInstanceQuotaSource } from "@t3tools/shared/usageLimits";
import { quotaLinkIssueLabel } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { SettingsRow } from "./settingsLayout";

export function ProviderQuotaSourceSettings({
  environmentId,
  instanceId,
  instance,
  provider,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly provider: ServerProvider | undefined;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders);
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const [dialog, setDialog] = useState<"pick" | "create" | null>(null);
  const [picked, setPicked] = useState<UsageLimitSourceId | null>(null);
  const [busy, setBusy] = useState(false);
  const sources = config?.settings.usageLimitSources ?? {};
  const linkedId = instance.linkedUsageSourceId;
  const linked = linkedId === undefined ? undefined : sources[linkedId];
  const endpoint = provider?.auth.endpoint;
  const choices = quotaSourceChoices(endpoint, sources);
  const selected =
    choices.find(({ id }) => id === picked) ??
    (picked === null ? choices.find(({ suggested }) => suggested) : undefined);
  const snapshots = config?.usageLimitSources ?? [];
  const resolved = resolveInstanceQuotaSource(
    {
      auth: provider?.auth ?? { status: "unknown" },
      quotaMode: "linked_source",
      ...(linkedId === undefined ? {} : { linkedUsageSourceId: linkedId }),
      ...(provider?.linkedUsageSourceInvalidated === undefined
        ? {}
        : {
            linkedUsageSourceInvalidated: provider.linkedUsageSourceInvalidated,
          }),
      ...(instance.linkedUsageSourceInvalidated === undefined
        ? {}
        : {
            linkedUsageSourceInvalidated: instance.linkedUsageSourceInvalidated,
          }),
    },
    snapshots,
  );
  const issue = resolved.issue;
  const refreshInput = (sourceId: UsageLimitSourceId) => ({
    environmentId,
    input: { limitsOnly: true, sourceId },
  });
  async function save(id: UsageLimitSourceId | null, source?: UsageLimitSourceConfig) {
    if (disabled || busy) return false;
    setBusy(true);
    const result = await mutate({
      environmentId,
      input: linkQuotaSourceInput(instanceId, instance.driver, id, source),
    });
    setBusy(false);
    if (result._tag !== "Success") return false;
    setDialog(null);
    return true;
  }
  async function setPaused(id: UsageLimitSourceId, enabled: boolean) {
    setBusy(true);
    const result = await mutate({
      environmentId,
      input: { patch: { usageLimitSources: { [id]: { operation: "setPolicy", enabled } } } },
    });
    setBusy(false);
    if (enabled && canRefresh && result._tag === "Success") void refresh(refreshInput(id));
  }
  async function refreshSource(id: UsageLimitSourceId) {
    setBusy(true);
    await refresh(refreshInput(id));
    setBusy(false);
  }
  if (!config?.environment.capabilities.linkedQuotaSources) return null;
  return (
    <>
      <SettingsRow
        title={gt("Linked quota source")}
        description={resolved.source?.error ?? (issue ? quotaLinkIssueLabel(issue, m) : undefined)}
        control={
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {linkedId !== undefined && (linked || resolved.source) ? (
              <Badge variant="secondary">
                {resolved.source?.label ?? linked?.label ?? linkedId}
              </Badge>
            ) : null}
            {linkedId !== undefined && linked && issue !== "changed" && issue !== "missing" ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={disabled || busy || !linked.enabled || !canRefresh}
                  onClick={() => void refreshSource(linkedId)}
                >
                  <T>Refresh</T>
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={disabled || busy}
                  onClick={() => void setPaused(linkedId, !linked.enabled)}
                >
                  {linked.enabled ? <T>Pause sync</T> : <T>Resume sync</T>}
                </Button>
              </>
            ) : null}
            {linkedId !== undefined ? (
              <Button
                size="xs"
                variant="outline"
                disabled={disabled || busy}
                onClick={() => void save(null)}
              >
                <T>Unlink</T>
              </Button>
            ) : null}
            {(linkedId === undefined || issue === "changed" || issue === "missing") && endpoint ? (
              <Button
                size="xs"
                variant="outline"
                disabled={disabled || busy}
                onClick={() => {
                  setPicked(null);
                  setDialog("pick");
                }}
              >
                <T>Link quota source</T>
              </Button>
            ) : null}
          </div>
        }
      />
      <Dialog
        open={dialog === "pick"}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Link quota source</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Choose a CLIProxyAPI hub for the model route <Var>{endpoint}</Var>.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {choices.length > 0 ? (
              <Select
                value={selected?.id ?? null}
                onValueChange={setPicked}
                disabled={disabled || busy}
              >
                <SelectTrigger aria-label={gt("Linked quota source")}>
                  <SelectValue>{selected?.label ?? gt("Choose a quota source")}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {choices.map((choice) => (
                    <SelectItem key={choice.id} value={choice.id}>
                      {choice.enabled
                        ? choice.label
                        : gt("{source} · Paused", { source: choice.label })}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button
              variant="outline"
              disabled={disabled || busy}
              onClick={() => setDialog("create")}
            >
              <T>Add hub</T>
            </Button>
            {selected ? (
              <Button disabled={disabled || busy} onClick={() => void save(selected.id)}>
                {gt("Link {source}", { source: selected.label })}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      {dialog === "create" && endpoint ? (
        <AddUsageLimitSourceDialog
          open
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
          environmentId={environmentId}
          environmentLabel={config?.environment.label ?? environmentId}
          sources={sources}
          link={{ endpoint, driver: instance.driver, save }}
        />
      ) : null}
    </>
  );
}
