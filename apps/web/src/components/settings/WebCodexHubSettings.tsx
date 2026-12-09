import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  WebCodexHubRpcError,
  type EnvironmentId,
  type WebCodexHubState,
  type WebCodexHubStatus,
  type WebCodexPairingResult,
  type WebCodexRunnerInfo,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useEffect, useId, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { remoteWorkspaceEnvironment } from "../../state/remoteWorkspace";
import { useEnvironmentScope } from "../../state/session";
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
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { parseWebCodexHubPort } from "./WebCodexHubSettings.logic";

const isWebCodexHubRpcError = Schema.is(WebCodexHubRpcError);

function stateBadgeVariant(
  state: WebCodexHubState,
): "success" | "warning" | "error" | "info" | "secondary" {
  switch (state) {
    case "running":
      return "success";
    case "starting":
    case "stopping":
      return "info";
    case "error":
      return "error";
    case "stopped":
      return "warning";
    case "not_installed":
      return "secondary";
  }
}

function formatRemainingSeconds(expiresAt: string | null, nowMs: number): number {
  if (expiresAt === null) return 0;
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, Math.floor((parsed - nowMs) / 1000));
}

export function WebCodexHubSettings({
  environmentId,
  hubStatus,
  refreshing,
  onHubStatusRefresh,
}: {
  environmentId: EnvironmentId;
  hubStatus: WebCodexHubStatus;
  refreshing: boolean;
  onHubStatusRefresh: () => void;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canEdit = useAtomValue(
    remoteWorkspaceEnvironment.hubConfigure.permissionAtom(environmentId),
  );

  const configureHub = useAtomCommand(remoteWorkspaceEnvironment.hubConfigure, {
    reportFailure: false,
    reportDefect: false,
  });
  const startHub = useAtomCommand(remoteWorkspaceEnvironment.hubStart, {
    reportFailure: false,
    reportDefect: false,
  });
  const stopHub = useAtomCommand(remoteWorkspaceEnvironment.hubStop, {
    reportFailure: false,
    reportDefect: false,
  });
  const restartHub = useAtomCommand(remoteWorkspaceEnvironment.hubRestart, {
    reportFailure: false,
    reportDefect: false,
  });
  const installHub = useAtomCommand(remoteWorkspaceEnvironment.hubInstallOrUpgrade, {
    reportFailure: false,
    reportDefect: false,
  });
  const createPairing = useAtomCommand(remoteWorkspaceEnvironment.hubCreatePairingCode, {
    reportFailure: false,
    reportDefect: false,
  });
  const revokeRunner = useAtomCommand(remoteWorkspaceEnvironment.hubRevokeRunner, {
    reportFailure: false,
    reportDefect: false,
  });

  const runnersQuery = useEnvironmentQuery(
    canRead && (hubStatus.state === "running" || !hubStatus.useManagedHub)
      ? remoteWorkspaceEnvironment.hubRunnersAndProjects(environmentId)
      : null,
  );

  const hostId = useId();
  const portId = useId();
  const advertiseUrlId = useId();
  const autoStartId = useId();
  const managedSwitchId = useId();

  const [hostDraft, setHostDraft] = useState<string | null>(null);
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [advertiseDraft, setAdvertiseDraft] = useState<string | null>(null);
  const [autoStartDraft, setAutoStartDraft] = useState<boolean | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pairing, setPairing] = useState<WebCodexPairingResult | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [runnerToRevoke, setRunnerToRevoke] = useState<WebCodexRunnerInfo | null>(null);

  const hasActivePairing = pairing !== null && formatRemainingSeconds(pairing.expiresAt, nowMs) > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 1s interval timer synced with pairing code expiry countdown
  useEffect(() => {
    if (!hasActivePairing) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActivePairing]);

  const busy = busyAction !== null;
  const canRun = canEdit && !busy && !refreshing;

  const listenHost = hostDraft ?? hubStatus.listenHost;
  const listenPortText = portDraft ?? String(hubStatus.port);
  const advertiseUrl = advertiseDraft ?? hubStatus.runnerAdvertiseUrl ?? "";
  const autoStart = autoStartDraft ?? hubStatus.enabled;

  const parsedPort = parseWebCodexHubPort(listenPortText);
  const portValid = parsedPort !== null;
  const configDirty =
    listenHost.trim() !== hubStatus.listenHost ||
    (parsedPort !== null && parsedPort !== hubStatus.port) ||
    (advertiseUrl.trim() || null) !== (hubStatus.runnerAdvertiseUrl ?? null) ||
    autoStart !== hubStatus.enabled;

  function stateLabel(state: WebCodexHubState): string {
    switch (state) {
      case "running":
        return gt("Running");
      case "starting":
        return gt("Starting");
      case "stopping":
        return gt("Stopping");
      case "stopped":
        return gt("Stopped");
      case "error":
        return gt("Error");
      case "not_installed":
        return gt("Not installed");
    }
  }

  function extractError(
    result: Parameters<typeof squashAtomCommandFailure>[0],
    fallback: string,
  ): string {
    const error = squashAtomCommandFailure(result);
    return isWebCodexHubRpcError(error) ? error.message : fallback;
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toastManager.add({ type: "success", title: label });
    } catch {
      toastManager.add({ type: "error", title: gt("Could not copy to clipboard.") });
    }
  }

  async function handleToggleManaged(nextManaged: boolean) {
    if (!canRun) return;
    setBusyAction("toggle");
    setErrorMessage(null);
    const result = await configureHub({
      environmentId,
      input: { useManagedHub: nextManaged },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      setErrorMessage(extractError(result, gt("Could not update WebCodex Hub mode.")));
    }
  }

  async function handleSaveHubConfig() {
    if (!canRun || parsedPort === null) return;
    setBusyAction("configure");
    setErrorMessage(null);
    const result = await configureHub({
      environmentId,
      input: {
        listenHost: listenHost.trim(),
        port: parsedPort,
        runnerAdvertiseUrl: advertiseUrl.trim() === "" ? null : advertiseUrl.trim(),
        enabled: autoStart,
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      setHostDraft(null);
      setPortDraft(null);
      setAdvertiseDraft(null);
      setAutoStartDraft(null);
    } else {
      setErrorMessage(extractError(result, gt("Could not save WebCodex Hub settings.")));
    }
  }

  async function handleLifecycle(action: "install" | "start" | "stop" | "restart") {
    if (!canRun) return;
    setBusyAction(action);
    setErrorMessage(null);
    const result =
      action === "install"
        ? await installHub({ environmentId, input: {} })
        : action === "start"
          ? await startHub({ environmentId, input: {} })
          : action === "stop"
            ? await stopHub({ environmentId, input: {} })
            : await restartHub({ environmentId, input: {} });
    setBusyAction(null);
    if (result._tag === "Failure") {
      setErrorMessage(extractError(result, gt("WebCodex Hub operation failed.")));
    }
  }

  async function handleGeneratePairing() {
    if (!canRun) return;
    setBusyAction("pair");
    setErrorMessage(null);
    const result = await createPairing({
      environmentId,
      input: { ttlSecs: 300 },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      setPairing(result.value);
      setNowMs(Date.now());
    } else {
      setErrorMessage(extractError(result, gt("Could not generate a WebCodex pairing code.")));
    }
  }

  async function handleRevokeRunner(runner: WebCodexRunnerInfo) {
    if (!canRun) return;
    setBusyAction("revoke");
    setErrorMessage(null);
    const result = await revokeRunner({
      environmentId,
      input: { runnerId: runner.runnerId },
    });
    setBusyAction(null);
    setRunnerToRevoke(null);
    if (result._tag === "Failure") {
      setErrorMessage(extractError(result, gt("Could not revoke the WebCodex runner.")));
    }
  }

  const pairingRemainingSecs = pairing ? formatRemainingSeconds(pairing.expiresAt, nowMs) : 0;
  const runners = runnersQuery.data?.runners ?? [];

  return (
    <div className="space-y-4 border-t border-border/60 pt-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">
              <T>Managed WebCodex Hub</T>
            </h3>
            <Badge variant={stateBadgeVariant(hubStatus.state)} size="sm">
              {stateLabel(hubStatus.state)}
            </Badge>
            {hubStatus.installedVersion ? (
              <Badge variant="outline" size="sm">
                v{hubStatus.installedVersion}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              Host webcodex-server directly inside zxcz Code for one-click runner pairing and
              automatic internal authentication.
            </T>
          </p>
        </div>
        {canEdit ? (
          <div className="flex items-center gap-2">
            <label htmlFor={managedSwitchId} className="text-xs font-medium text-muted-foreground">
              <T>Use built-in Hub</T>
            </label>
            <Switch
              id={managedSwitchId}
              size="sm"
              checked={hubStatus.useManagedHub}
              disabled={!canRun}
              onCheckedChange={(checked) => void handleToggleManaged(checked)}
            />
          </div>
        ) : null}
      </div>

      {hubStatus.lastError ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {hubStatus.lastError}
        </p>
      ) : null}

      {hubStatus.useManagedHub ? (
        <div className="space-y-4 rounded-lg border border-border/60 bg-muted/20 p-3">
          <div className="flex flex-wrap items-center gap-2">
            {canEdit ? (
              <>
                <Button
                  size="xs"
                  variant={hubStatus.installedVersion === null ? "default" : "outline"}
                  disabled={!canRun}
                  onClick={() => void handleLifecycle("install")}
                >
                  {busyAction === "install"
                    ? gt("Installing…")
                    : hubStatus.installedVersion === null
                      ? gt("Install WebCodex")
                      : gt("Check / Upgrade")}
                </Button>
                {hubStatus.state === "running" ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canRun}
                      onClick={() => void handleLifecycle("restart")}
                    >
                      {busyAction === "restart" ? gt("Restarting…") : gt("Restart")}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canRun}
                      onClick={() => void handleLifecycle("stop")}
                    >
                      {busyAction === "stop" ? gt("Stopping…") : gt("Stop")}
                    </Button>
                  </>
                ) : (
                  <Button
                    size="xs"
                    disabled={!canRun || hubStatus.installedVersion === null}
                    onClick={() => void handleLifecycle("start")}
                  >
                    {busyAction === "start" ? gt("Starting…") : gt("Start Hub")}
                  </Button>
                )}
              </>
            ) : null}
            <Button size="xs" variant="ghost" disabled={busy} onClick={onHubStatusRefresh}>
              <T>Refresh</T>
            </Button>
            {hubStatus.recentLogs.length > 0 ? (
              <Button size="xs" variant="ghost" onClick={() => setShowLogs((prev) => !prev)}>
                {showLogs ? gt("Hide logs") : gt("Show logs")}
              </Button>
            ) : null}
          </div>

          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted-foreground">
              <T>Local endpoint</T>
            </dt>
            <dd className="break-all font-mono">{hubStatus.loopbackEndpoint}</dd>
            {hubStatus.pid !== null ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Process ID</T>
                </dt>
                <dd className="font-mono">{hubStatus.pid}</dd>
              </>
            ) : null}
            {hubStatus.latestVersion && hubStatus.latestVersion !== hubStatus.installedVersion ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Latest upstream</T>
                </dt>
                <dd className="font-mono">v{hubStatus.latestVersion}</dd>
              </>
            ) : null}
          </dl>

          {canEdit ? (
            <form
              className="space-y-3 border-t border-border/50 pt-3"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSaveHubConfig();
              }}
            >
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="space-y-1">
                  <label htmlFor={hostId} className="block text-xs font-medium">
                    <T>Listen host</T>
                  </label>
                  <Input
                    id={hostId}
                    size="sm"
                    value={listenHost}
                    disabled={!canRun}
                    onChange={(event) => setHostDraft(event.currentTarget.value)}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor={portId} className="block text-xs font-medium">
                    <T>Listen port</T>
                  </label>
                  <Input
                    id={portId}
                    size="sm"
                    inputMode="numeric"
                    value={listenPortText}
                    aria-invalid={!portValid}
                    disabled={!canRun}
                    onChange={(event) => setPortDraft(event.currentTarget.value)}
                  />
                </div>
                <div className="space-y-1 sm:col-span-1">
                  <label htmlFor={advertiseUrlId} className="block text-xs font-medium">
                    <T>Runner advertise URL</T>
                  </label>
                  <Input
                    id={advertiseUrlId}
                    size="sm"
                    inputMode="url"
                    placeholder="https://hub.example.ts.net"
                    value={advertiseUrl}
                    disabled={!canRun}
                    onChange={(event) => setAdvertiseDraft(event.currentTarget.value)}
                  />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Keep listen host on 127.0.0.1 and expose via HTTPS or Tailscale Serve for remote
                  Mac/VPS runners; set that public/Tailscale URL as Runner advertise URL.
                </T>
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Switch
                    id={autoStartId}
                    size="sm"
                    checked={autoStart}
                    disabled={!canRun}
                    onCheckedChange={(checked) => setAutoStartDraft(checked)}
                  />
                  <label htmlFor={autoStartId} className="text-xs text-muted-foreground">
                    <T>Auto-start Hub with zxcz Code server</T>
                  </label>
                </div>
                <Button size="xs" type="submit" disabled={!canRun || !portValid || !configDirty}>
                  {busyAction === "configure" ? gt("Saving…") : gt("Save Hub settings")}
                </Button>
              </div>
            </form>
          ) : null}

          {showLogs && hubStatus.recentLogs.length > 0 ? (
            <pre className="max-h-48 overflow-auto rounded-md border border-border/60 bg-background/80 p-2 font-mono text-2xs leading-relaxed text-muted-foreground">
              {hubStatus.recentLogs.join("\n")}
            </pre>
          ) : null}

          {hubStatus.state === "running" && canEdit ? (
            <div className="space-y-2 border-t border-border/50 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-semibold">
                    <T>Pair a remote runner</T>
                  </h4>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Generate a short-lived pairing code to connect your Mac or VPS runner
                      (timezone and host privacy are normalized on the zxcz Code server).
                    </T>
                  </p>
                </div>
                <Button size="xs" disabled={!canRun} onClick={() => void handleGeneratePairing()}>
                  {busyAction === "pair" ? gt("Generating…") : gt("Generate pairing code")}
                </Button>
              </div>

              {pairing ? (
                <div className="space-y-2 rounded-md border border-border/60 bg-background/80 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <code className="rounded bg-muted px-2 py-0.5 font-mono text-xs font-semibold">
                        {pairing.pairingCode}
                      </code>
                      <Badge variant={pairingRemainingSecs > 0 ? "info" : "warning"} size="sm">
                        {pairingRemainingSecs > 0
                          ? gt("Expires in {seconds}s", { seconds: pairingRemainingSecs })
                          : gt("Expired")}
                      </Badge>
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void copyText(pairing.pairingCode, gt("Pairing code copied"))}
                    >
                      <T>Copy code</T>
                    </Button>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-muted-foreground">
                        <T>macOS runner enroll</T>
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          void copyText(pairing.macCommand, gt("macOS command copied"))
                        }
                      >
                        <T>Copy</T>
                      </Button>
                    </div>
                    <pre className="overflow-x-auto rounded bg-muted/60 p-2 font-mono text-2xs">
                      {pairing.macCommand}
                    </pre>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-muted-foreground">
                        <T>Linux VPS runner enroll</T>
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          void copyText(pairing.linuxCommand, gt("Linux command copied"))
                        }
                      >
                        <T>Copy</T>
                      </Button>
                    </div>
                    <pre className="overflow-x-auto rounded bg-muted/60 p-2 font-mono text-2xs">
                      {pairing.linuxCommand}
                    </pre>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {hubStatus.state === "running" || !hubStatus.useManagedHub ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-semibold">
              <T>Connected runners &amp; registered projects</T>
            </h4>
            <Button
              size="xs"
              variant="ghost"
              disabled={runnersQuery.isPending}
              onClick={runnersQuery.refresh}
            >
              <T>Refresh runners</T>
            </Button>
          </div>
          {runnersQuery.data === null ? (
            <p className="text-xs text-muted-foreground">
              {runnersQuery.isPending
                ? gt("Loading connected runners…")
                : gt("No runner inventory available yet.")}
            </p>
          ) : runners.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No WebCodex runners connected yet. Pair a runner to register remote projects.</T>
            </p>
          ) : (
            <div className="space-y-2">
              {runners.map((runner) => (
                <div
                  key={runner.runnerId}
                  className="space-y-1.5 rounded-md border border-border/60 bg-background/60 p-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{runner.runnerId}</span>
                      <Badge variant={runner.online ? "success" : "secondary"} size="sm">
                        {runner.online ? gt("Online") : gt("Offline")}
                      </Badge>
                      {runner.platform ? (
                        <span className="text-muted-foreground">{runner.platform}</span>
                      ) : null}
                      {runner.version ? (
                        <span className="font-mono text-muted-foreground">v{runner.version}</span>
                      ) : null}
                    </div>
                    {canEdit && hubStatus.useManagedHub ? (
                      <Button
                        size="xs"
                        variant="destructive-outline"
                        disabled={!canRun}
                        onClick={() => setRunnerToRevoke(runner)}
                      >
                        <T>Revoke</T>
                      </Button>
                    ) : null}
                  </div>
                  {runner.projects.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {runner.projects.map((proj) => (
                        <code
                          key={proj.target}
                          className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs"
                        >
                          {proj.target}
                        </code>
                      ))}
                    </div>
                  ) : (
                    <p className="text-muted-foreground">
                      <T>No projects registered on this runner yet.</T>
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {errorMessage ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {errorMessage}
        </p>
      ) : null}

      <AlertDialog
        open={runnerToRevoke !== null}
        onOpenChange={(open) => {
          if (!open) setRunnerToRevoke(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Revoke WebCodex runner?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This immediately disconnects the runner and revokes its access token. You can pair
                it again later with a new pairing code.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={!canRun || runnerToRevoke === null}
              onClick={() => {
                if (runnerToRevoke !== null) void handleRevokeRunner(runnerToRevoke);
              }}
            >
              <T>Revoke runner</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
