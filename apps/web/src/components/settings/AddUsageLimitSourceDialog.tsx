import {
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderBillingKind,
  type EnvironmentId,
  type HttpQuotaProtocol,
  type SecretReference,
  type ServerProvider,
  type UnifiedSettings,
  UsageLimitSourceId,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { sourceIdFromUrl } from "./AddUsageLimitSourceDialog.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const NO_TARGET_INSTANCE = "__none__";

/** Send the management key once to server secret storage; settings retain only a redaction marker. */
export function AddUsageLimitSourceDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
  providerInstances,
  providers,
  kind = "cliproxy",
  link,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly kind?: "cliproxy" | "http";
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly providerInstances?: UnifiedSettings["providerInstances"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly link?: {
    readonly endpoint: string;
    readonly driver: ProviderDriverKind;
    readonly save: (id: UsageLimitSourceId, source: UsageLimitSourceConfig) => Promise<boolean>;
  };
}) {
  const gt = useGT();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState(link?.endpoint ?? "");
  const [httpProtocol, setHttpProtocol] = useState<HttpQuotaProtocol>("zxcz_http_v1");
  const [targetInstanceId, setTargetInstanceId] = useState(NO_TARGET_INSTANCE);
  const [lowBalanceThreshold, setLowBalanceThreshold] = useState("");
  const [saving, setSaving] = useState(false);
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>("");
  const [keyValid, setKeyValid] = useState(true);
  const managementKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  const trimmedUrl = url.trim();
  const http = kind === "http";
  const isOpenAiBilling = http && httpProtocol === "openai_billing";
  const endpoint = URL.parse(trimmedUrl);
  const httpUrlError =
    http && trimmedUrl.length > 0
      ? endpoint === null ||
        !/^https?:$/.test(endpoint.protocol) ||
        Boolean(endpoint.username) ||
        Boolean(endpoint.password)
        ? gt("Enter a valid http(s) URL without embedded credentials.")
        : endpoint.hash
          ? gt("URL fragments (#...) are not allowed.")
          : isOpenAiBilling && endpoint.search
            ? gt("Query strings (?...) are not allowed for OpenAI-compatible billing.")
            : null
      : null;
  const trimmedThreshold = lowBalanceThreshold.trim();
  const parsedThreshold = trimmedThreshold === "" ? undefined : Number(trimmedThreshold);
  const thresholdValid =
    parsedThreshold === undefined || (Number.isFinite(parsedThreshold) && parsedThreshold >= 0);

  const instanceOptions = Object.entries(providerInstances ?? {}).map(([rawId, cfg]) => {
    const id = ProviderInstanceId.make(rawId);
    const live = providers?.find((entry) => entry.instanceId === id);
    return {
      id,
      label: live?.displayName?.trim() || cfg.displayName?.trim() || rawId,
      billingKind: resolveProviderBillingKind(cfg, cfg.driver),
    };
  });
  const selectedTarget =
    targetInstanceId !== NO_TARGET_INSTANCE
      ? instanceOptions.find((entry) => entry.id === targetInstanceId)
      : undefined;
  const showNonRelayWarning =
    selectedTarget !== undefined && selectedTarget.billingKind !== "balance_relay";

  const canSave =
    keyValid &&
    thresholdValid &&
    (http
      ? endpoint !== null &&
        /^https?:$/.test(endpoint.protocol) &&
        !endpoint.username &&
        !endpoint.password &&
        !endpoint.hash &&
        (!isOpenAiBilling || (!endpoint.search && managementKey !== ""))
      : trimmedUrl.length > 0 && managementKey !== "");

  const protocolLabel = (protocol: HttpQuotaProtocol) =>
    protocol === "openai_billing" ? gt("OpenAI-compatible billing") : gt("zxcz HTTP v1");

  const reset = () => {
    setLabel("");
    setUrl(link?.endpoint ?? "");
    setHttpProtocol("zxcz_http_v1");
    setTargetInstanceId(NO_TARGET_INSTANCE);
    setLowBalanceThreshold("");
    setKeyDraft("");
    setKeyValid(true);
  };

  const save = async () => {
    if (!canSave || saving) return;
    const baseId = sourceIdFromUrl(trimmedUrl, sources, kind);
    const id = link ? UsageLimitSourceId.make(`${baseId}-${randomUUID()}`) : baseId;
    const source: UsageLimitSourceConfig = {
      kind,
      ...(isOpenAiBilling ? { httpProtocol: "openai_billing" as const } : {}),
      ...(http && targetInstanceId !== NO_TARGET_INSTANCE
        ? { targetInstanceId: ProviderInstanceId.make(targetInstanceId) }
        : {}),
      ...(http && parsedThreshold !== undefined ? { lowBalanceThresholdUsd: parsedThreshold } : {}),
      ...(label.trim() ? { label: label.trim() } : {}),
      url: trimmedUrl,
      managementKey,
      enabled: true,
      ...(kind === "cliproxy"
        ? { allowedProviders: [link?.driver ?? ProviderDriverKind.make("codex")] }
        : {}),
    };
    if (link) {
      setSaving(true);
      const saved = await link.save(id, source);
      setSaving(false);
      if (!saved) return;
    } else {
      updateSettings({ usageLimitSources: { [id]: source } });
    }
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {http ? <T>Add an HTTP quota source</T> : <T>Add a CLIProxyAPI hub</T>}
          </DialogTitle>
          <DialogDescription>
            {http ? (
              <T>
                Read quotas from an endpoint on <Var>{environmentLabel}</Var>.
              </T>
            ) : (
              <T>
                Show the quota of every Codex, Claude, and Grok account the hub pools, next to the
                providers on <Var>{environmentLabel}</Var>. The key stays on that server.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            {http ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-protocol">
                  <T>Protocol</T>
                </Label>
                <Select
                  value={httpProtocol}
                  onValueChange={(value) => {
                    if (value !== null) setHttpProtocol(value);
                  }}
                >
                  <SelectTrigger id="usage-source-protocol" aria-label={gt("Protocol")}>
                    <SelectValue>{protocolLabel(httpProtocol)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="zxcz_http_v1">{protocolLabel("zxcz_http_v1")}</SelectItem>
                    <SelectItem value="openai_billing">
                      {protocolLabel("openai_billing")}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-url">
                {http ? <T>Endpoint URL</T> : link ? <T>Management address</T> : <T>Hub URL</T>}
              </Label>
              <Input
                id="usage-source-url"
                placeholder={
                  isOpenAiBilling ? "https://relay.example.com" : "https://hub.example.ts.net:8318"
                }
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                autoFocus
              />
              {httpUrlError ? <p className="text-xs text-destructive">{httpUrlError}</p> : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-key">
                {isOpenAiBilling ? (
                  <T>API key</T>
                ) : http ? (
                  <T>Bearer token (optional)</T>
                ) : (
                  <T>Management key</T>
                )}
              </Label>
              <SecretSourceInput
                id="usage-source-key"
                aria-label={
                  isOpenAiBilling
                    ? gt("API key")
                    : http
                      ? gt("Bearer token (optional)")
                      : gt("Management key")
                }
                value={keyDraft}
                sources={secretSources}
                environmentId={environmentId}
                onChange={(event) => setKeyDraft(event.target.value)}
                onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                onValidityChange={setKeyValid}
              />
            </div>
            {http && instanceOptions.length > 0 ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-target-instance">
                  <T>Target provider instance (optional)</T>
                </Label>
                <Select
                  value={targetInstanceId}
                  onValueChange={(value) => {
                    if (value !== null) setTargetInstanceId(value);
                  }}
                >
                  <SelectTrigger
                    id="usage-source-target-instance"
                    aria-label={gt("Target provider instance")}
                  >
                    <SelectValue>{selectedTarget ? selectedTarget.label : gt("None")}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={NO_TARGET_INSTANCE}>{gt("None")}</SelectItem>
                    {instanceOptions.map((option) => (
                      <SelectItem key={option.id} value={option.id}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {showNonRelayWarning ? (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      This instance is not marked as a balance relay. Set Billing kind to Balance
                      relay in its provider settings for failover routing.
                    </T>
                  </p>
                ) : null}
              </div>
            ) : null}
            {http ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-low-balance">
                  <T>Low balance threshold (USD, optional)</T>
                </Label>
                <Input
                  id="usage-source-low-balance"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={lowBalanceThreshold}
                  onChange={(event) => setLowBalanceThreshold(event.target.value)}
                />
                {!thresholdValid ? (
                  <p className="text-xs text-destructive">
                    <T>Enter a non-negative number.</T>
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">
                <T>Label (optional)</T>
              </Label>
              <Input
                id="usage-source-label"
                placeholder={gt("Defaults to the hub's host name")}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave || saving}>
            {http ? <T>Add source</T> : link ? <T>Connect and sync</T> : <T>Add hub</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
