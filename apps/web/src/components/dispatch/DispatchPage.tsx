import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  autonomousIterationInputOverrides,
  deriveDispatchSnapshot,
  dispatchCopy,
  isProposalRetryable,
} from "@t3tools/client-runtime/state/dispatch-console";
import {
  memoryCopy,
  memoryFailureMessage,
  memoryKinds,
} from "@t3tools/client-runtime/state/memory";
import {
  proposalCopy,
  proposalFailureMessage,
  proposalFilters,
  proposalHandoffModels,
  proposalIterationOutcomeLabels,
  proposalTriageInput,
  proposalWorkflowPermissionInput,
} from "@t3tools/client-runtime/state/optimization-proposals";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  upstreamRadarCandidateEntries,
  upstreamRadarCategories,
  upstreamRadarCopy,
  upstreamRadarFailureMessage,
  upstreamRadarOutcomes,
} from "@t3tools/client-runtime/state/upstream-radar";
import {
  AuthFilesystemReadScope,
  AuthMemoryReadScope,
  AuthMemoryWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type MemoryConsolidateResult,
  type OptimizationProposalSummary,
  type ProjectId,
  type ScopedProjectRef,
  type UpstreamRadarScanResult,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  ArrowUpRightIcon,
  LightbulbIcon,
  RadarIcon,
  ScrollTextIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { isElectron } from "~/env";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { useProjects, useServerConfigs } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { memoryEnvironment } from "../../state/memory";
import { optimizationProposals } from "../../state/optimizationProposals";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { upstreamRadar } from "../../state/upstreamRadar";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { projectOptimizationProposalsLocation } from "../settings/ProjectOptimizationProposalsSettings.logic";
import { useSettingsProjectGroups } from "../settings/useSettingsProjectGroups";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";

const commandOptions = { reportFailure: false, reportDefect: false } as const;
const autonomousIteration = "autonomous-iteration";

function DispatchSelect<Value extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: Value | null;
  choices: readonly { value: Value; label: string }[];
  onChange: (value: Value) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="sm" aria-label={label} disabled={choices.length === 0}>
        <SelectValue>
          {choices.find((choice) => choice.value === value)?.label ?? label}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function DispatchPage({
  initialEnvironment,
  initialProject,
}: {
  initialEnvironment?: string | undefined;
  initialProject?: string | undefined;
}) {
  const m = useMessages();
  const gt = useGT();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const connected = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );
  const available = projects.filter((project) => !project.isScratch && !project.archivedAt);
  const [selection, setSelection] = useState({ env: initialEnvironment, project: initialProject });
  const withProjects = connected.filter((environment) =>
    available.some((project) => project.environmentId === environment.environmentId),
  );
  const selectedEnvironment =
    selection.env === undefined
      ? (withProjects.find((environment) => environment.environmentId === primary) ??
        withProjects.find((environment) =>
          isDesktopLocalConnectionTarget(environment.entry.target),
        ) ??
        withProjects[0] ??
        connected[0])
      : connected.find((environment) => environment.environmentId === selection.env);
  const environmentId = selectedEnvironment?.environmentId;
  const choices = available.filter((project) => project.environmentId === environmentId);
  const project =
    selection.project === undefined
      ? choices[0]
      : choices.find((choice) => choice.id === selection.project);

  const away =
    selection.env === undefined
      ? null
      : (environments.find((environment) => environment.environmentId === selection.env)?.label ??
        selection.env);

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <h1 className="truncate text-sm font-medium">{m(dispatchCopy.title)}</h1>
      </WorkspacePageHeader>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid max-w-6xl gap-4 p-4 sm:gap-5 sm:p-6">
          {connected.length > 0 ? (
            <div className="grid gap-2 sm:max-w-xl sm:grid-cols-2">
              <DispatchSelect
                label={gt("Environment", { $context: "a zxcz Code server to pick" })}
                value={environmentId ?? null}
                choices={connected.map((environment) => ({
                  value: environment.environmentId,
                  label: environment.label,
                }))}
                onChange={(env) => setSelection({ env, project: undefined })}
              />
              {environmentId !== undefined ? (
                <DispatchSelect
                  label={m(dispatchCopy.selectProject)}
                  value={project?.id ?? null}
                  choices={choices.map((choice) => ({ value: choice.id, label: choice.title }))}
                  onChange={(projectId: ProjectId) =>
                    setSelection({ env: environmentId, project: projectId })
                  }
                />
              ) : null}
            </div>
          ) : null}
          {environmentId === undefined ? (
            <DispatchNote>
              {away === null
                ? m(dispatchCopy.noEnvironments)
                : gt("{name} is not connected", { name: away })}
            </DispatchNote>
          ) : project === undefined ? (
            <DispatchNote>
              {m(choices.length ? dispatchCopy.selectProject : dispatchCopy.noProjects)}
            </DispatchNote>
          ) : (
            <ProjectDispatch
              key={JSON.stringify([environmentId, project.id])}
              member={project}
              workflowsEnabled={
                selectedEnvironment?.serverConfig?.settings.workflowsEnabled === true
              }
            />
          )}
        </div>
      </div>
    </SidebarInset>
  );
}

function DispatchPanel({
  title,
  icon,
  actions,
  children,
}: {
  title: string;
  icon: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section aria-labelledby={heading} className="min-w-0 rounded-lg border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="text-muted-foreground [&>svg]:size-4">
            {icon}
          </span>
          <h2 id={heading} className="text-sm font-semibold">
            {title}
          </h2>
        </div>
        {actions}
      </div>
      <div className="grid gap-3 p-4 text-sm">{children}</div>
    </section>
  );
}

function DispatchNote({ children, failure = false }: { children: ReactNode; failure?: boolean }) {
  return failure ? (
    <p role="alert" className="text-sm text-destructive-foreground">
      {children}
    </p>
  ) : (
    <p className="text-sm text-muted-foreground">{children}</p>
  );
}

function ProjectDispatch({
  member,
  workflowsEnabled,
}: {
  member: EnvironmentProject;
  workflowsEnabled: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const { environmentId, id: projectId } = member;
  const project = { environmentId, projectId };
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const readDenied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canHandoff = useAtomValue(
    optimizationProposals.handoff.permissionAtom(environmentId, proposalWorkflowPermissionInput),
  );
  const groups = useSettingsProjectGroups();
  const serverConfig = useServerConfigs().get(environmentId);
  const providers = useEnvironmentProviders().get(environmentId);
  const group = groups.find((group) =>
    group.memberProjects.some(
      (checkout) => checkout.environmentId === environmentId && checkout.id === projectId,
    ),
  );
  const checkout = group?.memberProjects.find(
    (checkout) => checkout.environmentId === environmentId && checkout.id === projectId,
  );
  const pendingProposalsQuery = useEnvironmentQuery(
    canRead ? optimizationProposals.list(project, "new") : null,
    m,
  );
  const acceptedProposalsQuery = useEnvironmentQuery(
    canRead ? optimizationProposals.list(project, "accepted") : null,
    m,
  );
  const mergedProposalsMap = new Map<string, OptimizationProposalSummary>();
  for (const item of pendingProposalsQuery.data?.proposals ?? []) {
    mergedProposalsMap.set(item.id, item);
  }
  for (const item of acceptedProposalsQuery.data?.proposals ?? []) {
    mergedProposalsMap.set(item.id, item);
  }
  const mergedProposals = [...mergedProposalsMap.values()];
  const proposalsLoaded =
    pendingProposalsQuery.data !== null || acceptedProposalsQuery.data !== null;
  const proposalsError = pendingProposalsQuery.error ?? acceptedProposalsQuery.error;
  const proposalsPending = pendingProposalsQuery.isPending || acceptedProposalsQuery.isPending;
  const refreshPending = pendingProposalsQuery.refresh;
  const refreshAccepted = acceptedProposalsQuery.refresh;
  const refreshProposals = () => {
    refreshPending();
    refreshAccepted();
  };
  const runs = useEnvironmentQuery(
    canRead && workflowsEnabled
      ? serverEnvironment.workflowsLive({ environmentId, input: {} })
      : null,
    m,
  );
  const runSignature =
    runs.data?.runs.map((run) => `${run.runId}:${run.status}:${run.updatedAt}`).join("|") ?? null;
  const previousRunSignature = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh cached proposal queries when live workflow stream updates run status
  useEffect(() => {
    if (runSignature === null) return;
    if (previousRunSignature.current !== null && previousRunSignature.current !== runSignature) {
      refreshPending();
      refreshAccepted();
    }
    previousRunSignature.current = runSignature;
  }, [runSignature, refreshPending, refreshAccepted]);

  const snapshot = deriveDispatchSnapshot({
    proposals: mergedProposals,
    workflowRuns: runs.data?.runs ?? [],
    radarSources: [],
  });
  const { attentionRuns, runningRuns, activeIterationProposals } = snapshot;
  const projectRunIds = new Set(
    mergedProposals
      .map((proposal) => proposal.latestIteration?.runId)
      .filter((runId): runId is string => runId !== undefined),
  );
  const orderedRuns = [...attentionRuns, ...runningRuns].sort((left, right) => {
    const leftProject = projectRunIds.has(left.runId) ? 0 : 1;
    const rightProject = projectRunIds.has(right.runId) ? 0 : 1;
    return leftProject - rightProject;
  });
  const queue = [
    ...snapshot.retryableProposals,
    ...snapshot.pendingProposals,
    ...snapshot.acceptedReadyProposals,
  ];
  const hasAutonomousIteration =
    runs.data?.workflows.some((workflow) => workflow.name === autonomousIteration) === true;
  const autonomousOverrides = autonomousIterationInputOverrides(
    proposalHandoffModels(
      providers ?? [],
      serverConfig?.settings,
      projectId,
      serverConfig?.managedPolicy,
    ).map((entry) => ({
      ...entry.model,
      supportsPlanMode: entry.supportsPlanMode,
    })),
  );
  const activeRunIds = new Set(orderedRuns.map((run) => run.runId));
  const runStatusById = new Map((runs.data?.runs ?? []).map((run) => [run.runId, run.status]));

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <DispatchPanel
        title={m(dispatchCopy.sectionAttention)}
        icon={<ActivityIcon />}
        actions={
          <div className="flex items-center gap-2">
            <Badge variant="secondary">
              {gt("Environment", { $context: "a zxcz Code server to pick" })}
            </Badge>
            {canRead && workflowsEnabled ? (
              <Button
                size="sm"
                variant="ghost"
                render={<Link to="/workflows" search={{ env: environmentId }} />}
              >
                {m(dispatchCopy.openWorkflows)} <ArrowUpRightIcon />
              </Button>
            ) : null}
          </div>
        }
      >
        {readDenied ? <DispatchNote>{m(dispatchCopy.readDenied)}</DispatchNote> : null}
        {canRead && !workflowsEnabled ? (
          <DispatchNote>{m(dispatchCopy.workflowDisabled)}</DispatchNote>
        ) : null}
        {runs.error ? <DispatchNote failure>{runs.error}</DispatchNote> : null}
        {canRead && workflowsEnabled && runs.data === null && !runs.error ? (
          <DispatchNote>{m(dispatchCopy.loadingRuns)}</DispatchNote>
        ) : null}
        {runs.data !== null && !activeRunIds.size && activeIterationProposals.length === 0 ? (
          <DispatchNote>{m(dispatchCopy.emptyAttention)}</DispatchNote>
        ) : null}
        {activeRunIds.size || activeIterationProposals.length ? (
          <ul className="divide-y">
            {orderedRuns.map((run) => (
              <li
                key={run.runId}
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2"
              >
                <Link
                  className="min-w-0 break-words font-medium hover:underline"
                  to="/workflows"
                  search={{ env: environmentId, run: run.runId }}
                >
                  {run.title || run.workflow}
                </Link>
                <Badge variant={run.status === "running" ? "info" : "warning"}>
                  {m(
                    run.status === "running"
                      ? dispatchCopy.running
                      : run.status === "paused"
                        ? dispatchCopy.paused
                        : dispatchCopy.waiting,
                  )}
                </Badge>
                {run.detail ? (
                  <p className="w-full break-words text-xs text-muted-foreground">{run.detail}</p>
                ) : null}
              </li>
            ))}
            {activeIterationProposals.map((proposal) => {
              const runId = proposal.latestIteration?.runId;
              if (runId === undefined || activeRunIds.has(runId)) return null;
              return (
                <li
                  key={proposal.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <Link
                    className="min-w-0 break-words font-medium hover:underline"
                    to="/workflows"
                    search={{ env: environmentId, run: runId }}
                  >
                    {proposal.title}
                  </Link>
                  <Badge variant="info">{m(proposalIterationOutcomeLabels.claimed)}</Badge>
                </li>
              );
            })}
          </ul>
        ) : null}
      </DispatchPanel>

      <DispatchPanel
        title={m(dispatchCopy.sectionProposals)}
        icon={<LightbulbIcon />}
        actions={
          group && checkout && canRead ? (
            <Button
              size="sm"
              variant="ghost"
              render={
                <Link {...projectOptimizationProposalsLocation(group.projectKey, checkout)} />
              }
            >
              {m(dispatchCopy.openProposalsSettings)} <ArrowUpRightIcon />
            </Button>
          ) : null
        }
      >
        {readDenied ? <DispatchNote>{m(proposalCopy.denied)}</DispatchNote> : null}
        {proposalsError ? <DispatchNote failure>{proposalsError}</DispatchNote> : null}
        {!readDenied && !proposalsLoaded && !proposalsError ? (
          <DispatchNote>{m(proposalCopy.loading)}</DispatchNote>
        ) : null}
        {proposalsLoaded && queue.length === 0 ? (
          <DispatchNote>{m(dispatchCopy.emptyProposals)}</DispatchNote>
        ) : null}
        {canOperate &&
        canHandoff &&
        hasAutonomousIteration &&
        snapshot.acceptedReadyProposals.length > 0 &&
        autonomousOverrides === undefined ? (
          <DispatchNote>
            {gt("Autonomous iteration needs at least 3 eligible provider instances.")}
          </DispatchNote>
        ) : null}
        {queue.length ? (
          <ul className="divide-y">
            {queue.map((proposal) => (
              <ProposalRow
                key={proposal.id}
                environmentId={environmentId}
                proposal={proposal}
                canStartIteration={hasAutonomousIteration}
                autonomousOverrides={autonomousOverrides}
                runStatusById={runStatusById}
                refreshing={proposalsPending}
              />
            ))}
          </ul>
        ) : null}
      </DispatchPanel>

      <DispatchRadar project={project} onApplied={refreshProposals} />
      <DispatchMemory project={project} />
    </div>
  );
}

function ProposalRow({
  environmentId,
  proposal,
  canStartIteration,
  autonomousOverrides,
  runStatusById,
  refreshing,
}: {
  environmentId: EnvironmentId;
  proposal: OptimizationProposalSummary;
  canStartIteration: boolean;
  autonomousOverrides: ReturnType<typeof autonomousIterationInputOverrides>;
  runStatusById: ReadonlyMap<string, string>;
  refreshing: boolean;
}) {
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canTriage = useAtomValue(optimizationProposals.triage.permissionAtom(environmentId));
  const canHandoff = useAtomValue(
    optimizationProposals.handoff.permissionAtom(environmentId, proposalWorkflowPermissionInput),
  );
  const triage = useAtomCommand(optimizationProposals.triage, commandOptions);
  const handoff = useAtomCommand(optimizationProposals.handoff, commandOptions);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [dispatchedRun, setDispatchedRun] = useState<string | null>(null);
  const retryable = isProposalRetryable(proposal);
  const disabled = busy || refreshing;
  const dispatchedStatus = dispatchedRun ? runStatusById.get(dispatchedRun) : undefined;
  const dispatchedStillActive =
    dispatchedRun !== null &&
    (dispatchedStatus === undefined ||
      dispatchedStatus === "running" ||
      dispatchedStatus === "waiting" ||
      dispatchedStatus === "paused" ||
      proposal.latestIteration?.runId === dispatchedRun);

  async function act(action: "accepted" | "dismissed" | "retry" | "handoff") {
    if (disabled || !canOperate) return;
    setFailure(null);
    setBusy(true);
    if (action === "handoff") {
      if (autonomousOverrides === undefined) {
        setBusy(false);
        return;
      }
      const result = await handoff({
        environmentId,
        input: {
          projectId: proposal.projectId,
          proposalId: proposal.id,
          expectedRevision: proposal.revision,
          destination: {
            kind: "workflow",
            workflow: autonomousIteration,
            inputOverrides: autonomousOverrides,
          },
        },
      });
      if (result._tag === "Success") setDispatchedRun(result.value.targetReference);
      else setFailure(proposalFailureMessage(squashAtomCommandFailure(result)));
    } else {
      const result = await triage({
        environmentId,
        input: proposalTriageInput(
          proposal,
          action === "retry" ? "accepted" : action,
          undefined,
          action === "retry" && retryable,
        ),
      });
      if (result._tag !== "Success")
        setFailure(proposalFailureMessage(squashAtomCommandFailure(result)));
    }
    setBusy(false);
  }

  return (
    <li className="grid gap-2 py-2.5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 break-words font-medium">{proposal.title}</span>
        <Badge
          variant={retryable ? "warning" : proposal.disposition === "new" ? "info" : "success"}
        >
          {m(
            retryable && proposal.latestIteration
              ? proposalIterationOutcomeLabels[proposal.latestIteration.outcome]
              : proposalFilters[proposal.disposition],
          )}
        </Badge>
      </div>
      {canOperate ? (
        <div className="flex flex-wrap gap-2">
          {canTriage && proposal.disposition === "new" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void act("accepted")}
            >
              {m(proposalCopy.accept)}
            </Button>
          ) : null}
          {canTriage ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => void act("dismissed")}
            >
              {m(proposalCopy.dismiss)}
            </Button>
          ) : null}
          {canTriage && retryable ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void act("retry")}
            >
              {m(dispatchCopy.retryAction)}
            </Button>
          ) : null}
          {canHandoff &&
          canStartIteration &&
          !retryable &&
          proposal.disposition === "accepted" &&
          !dispatchedStillActive ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || autonomousOverrides === undefined}
              onClick={() => void act("handoff")}
            >
              {m(dispatchCopy.handoffWorkflowAction)}
            </Button>
          ) : null}
          {dispatchedRun ? (
            <Button
              size="sm"
              variant="ghost"
              render={<Link to="/workflows" search={{ env: environmentId, run: dispatchedRun }} />}
            >
              {m(proposalCopy.workflowLink)}
            </Button>
          ) : null}
        </div>
      ) : null}
      {failure ? <DispatchNote failure>{m(failure)}</DispatchNote> : null}
    </li>
  );
}

function DispatchRadar({
  project,
  onApplied,
}: {
  project: ScopedProjectRef;
  onApplied: () => void;
}) {
  const m = useMessages();
  const { environmentId, projectId } = project;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const filesDenied = useEnvironmentScopeDenied(environmentId, AuthFilesystemReadScope);
  const canListSources = canRead && canReadFiles;
  const listDenied = denied || filesDenied || !canListSources;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canScan = useAtomValue(upstreamRadar.scan.permissionAtom(environmentId));
  const scan = useAtomCommand(upstreamRadar.scan, commandOptions);
  const sources = useEnvironmentQuery(canListSources ? upstreamRadar.sources(project) : null, m);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [result, setResult] = useState<UpstreamRadarScanResult | null>(null);

  async function run(dryRun: boolean) {
    if (busy || !canScan) return;
    setBusy(true);
    setFailure(null);
    setResult(null);
    const response = await scan({
      environmentId,
      input: { projectId, dryRun, ...(dryRun ? {} : { fetch: true }) },
    });
    if (response._tag === "Success") {
      setResult(response.value);
    } else {
      setFailure(upstreamRadarFailureMessage(squashAtomCommandFailure(response)));
    }
    if (!dryRun) onApplied();
    setBusy(false);
  }

  return (
    <DispatchPanel title={m(dispatchCopy.sectionRadar)} icon={<RadarIcon />}>
      {listDenied ? <DispatchNote>{m(dispatchCopy.readDenied)}</DispatchNote> : null}
      {!listDenied && !sources.data && !sources.error ? (
        <DispatchNote>{m(dispatchCopy.loadingRadar)}</DispatchNote>
      ) : null}
      {sources.error ? (
        <DispatchNote failure>{m(upstreamRadarFailureMessage(sources.failure))}</DispatchNote>
      ) : null}
      {sources.data?.sources.length === 0 ? (
        <DispatchNote>{m(upstreamRadarCopy.noSources)}</DispatchNote>
      ) : null}
      {sources.data?.sources.length ? (
        <>
          <ul className="divide-y">
            {sources.data.sources.map((source) => (
              <li
                key={source.sourceKey}
                className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2"
              >
                <div className="min-w-0 break-words">
                  <span className="font-medium">{source.label}</span>
                  <span className="block text-xs text-muted-foreground">{source.branchRef}</span>
                </div>
                {source.lastScannedSha ? (
                  <code className="font-mono text-xs text-muted-foreground">
                    {source.lastScannedSha.slice(0, 10)}
                  </code>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {m(upstreamRadarCopy.neverScanned)}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {canReadFiles && canOperate && canScan ? (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(true)}>
                {m(upstreamRadarCopy.preview)}
              </Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(false)}>
                {m(upstreamRadarCopy.fetchAndScan)}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      {failure ? <DispatchNote failure>{m(failure)}</DispatchNote> : null}
      {canRead && result ? (
        <>
          <p role="status">
            {result.dryRun
              ? m(upstreamRadarCopy.dryRunSummary, {
                  candidates: result.candidates.length,
                  sources: result.scannedSources.length,
                })
              : m(upstreamRadarCopy.appliedSummary, {
                  sources: result.scannedSources.length,
                  created: result.createdCount,
                  duplicate: result.duplicateCount,
                })}
          </p>
          {result.candidates.length === 0 ? (
            <DispatchNote>{m(upstreamRadarCopy.noCandidates)}</DispatchNote>
          ) : (
            <ul className="max-h-80 divide-y overflow-y-auto">
              {upstreamRadarCandidateEntries(result.candidates).map(([key, candidate]) => (
                <li key={key} className="grid gap-1 py-2">
                  <span className="break-words font-medium">{candidate.subject}</span>
                  <div className="flex flex-wrap gap-1">
                    <Badge variant="secondary">
                      {m(upstreamRadarCategories[candidate.category])}
                    </Badge>
                    <Badge variant="secondary">
                      {m(upstreamRadarCopy.scoreLabel, { score: candidate.score })}
                    </Badge>
                    <Badge variant="secondary">
                      {m(upstreamRadarOutcomes[candidate.outcome ?? "preview"])}
                    </Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </DispatchPanel>
  );
}

function DispatchMemory({ project }: { project: ScopedProjectRef }) {
  const m = useMessages();
  const { environmentId, projectId } = project;
  const canRead = useEnvironmentScope(environmentId, AuthMemoryReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthMemoryWriteScope);
  const memoryAvailable = useAtomValue(memoryEnvironment.canRead(environmentId));
  const permitted = useAtomValue(memoryEnvironment.consolidate.permissionAtom(environmentId));
  const consolidate = useAtomCommand(memoryEnvironment.consolidate, commandOptions);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [preview, setPreview] = useState<MemoryConsolidateResult | null>(null);
  const [applied, setApplied] = useState<MemoryConsolidateResult | null>(null);
  const previewRequest = useRef(0);

  async function run(dryRun: boolean) {
    if (
      busy ||
      !canRead ||
      !memoryAvailable ||
      !canWrite ||
      !permitted ||
      (!dryRun && !preview?.clusters.length)
    )
      return;
    const request = ++previewRequest.current;
    const expectedSources = preview?.clusters.flatMap((cluster) => cluster.sourceRevisions) ?? [];
    setBusy(true);
    setFailure(null);
    setPreview(null);
    setApplied(null);
    const result = await consolidate({
      environmentId,
      input: { scope: "project", projectId, dryRun, ...(dryRun ? {} : { expectedSources }) },
    });
    if (previewRequest.current !== request) return;
    if (result._tag === "Success") {
      if (dryRun) setPreview(result.value);
      else setApplied(result.value);
    } else {
      setFailure(memoryFailureMessage(squashAtomCommandFailure(result)));
    }
    setBusy(false);
  }

  const result = memoryAvailable ? (preview ?? applied) : null;
  return (
    <DispatchPanel
      title={m(dispatchCopy.sectionMemory)}
      icon={<ScrollTextIcon />}
      actions={
        canRead ? (
          <Button
            size="sm"
            variant="ghost"
            render={<Link to="/settings/memory" search={{ machine: environmentId }} />}
          >
            {m(dispatchCopy.openMemorySettings)} <ArrowUpRightIcon />
          </Button>
        ) : null
      }
    >
      {!canRead ? <DispatchNote>{m(dispatchCopy.readDenied)}</DispatchNote> : null}
      {canRead && !memoryAvailable ? (
        <DispatchNote>{m(memoryCopy.unavailable)}</DispatchNote>
      ) : null}
      {canRead && memoryAvailable && (!canWrite || !permitted) ? (
        <DispatchNote>{m(dispatchCopy.memoryWriteDenied)}</DispatchNote>
      ) : null}
      {canRead && memoryAvailable && canWrite && permitted ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(true)}>
            {m(dispatchCopy.previewMemoryAction)}
          </Button>
          {preview?.clusters.length ? (
            <Button size="sm" disabled={busy} onClick={() => void run(false)}>
              {m(dispatchCopy.applyMemoryAction)}
            </Button>
          ) : null}
        </div>
      ) : null}
      {failure ? <DispatchNote failure>{m(failure)}</DispatchNote> : null}
      {canRead && result ? (
        <>
          <p role="status">
            {result.clusters.length === 0
              ? m(memoryCopy.consolidateEmpty)
              : m(memoryCopy.consolidateSummary, {
                  clusters: result.clusters.length,
                  archived: result.archivedCount,
                  created: result.createdCount,
                })}
          </p>
          {preview?.clusters.length ? (
            <ul className="grid list-disc gap-1 ps-4 text-xs text-muted-foreground">
              {preview.clusters.map((cluster) => (
                <li key={cluster.sourceIds.join(",")} className="break-words">
                  {m(memoryKinds[cluster.kind])} · {cluster.mergedTitle}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </DispatchPanel>
  );
}
