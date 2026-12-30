import { useAtomValue } from "@effect/atom-react";
import {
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
  proposalIterationOutcomeLabels,
  proposalTriageInput,
} from "@t3tools/client-runtime/state/optimization-proposals";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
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
  type MemoryConsolidateResult,
  type OptimizationProposalSummary,
  type ScopedProjectRef,
  type UpstreamRadarScanResult,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { useProjects } from "../../state/entities";
import { memoryEnvironment } from "../../state/memory";
import { optimizationProposals } from "../../state/optimizationProposals";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { upstreamRadar } from "../../state/upstreamRadar";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

const commandOptions = { reportFailure: false, reportDefect: false } as const;

export function SettingsDispatchRouteScreen({
  route,
}: {
  route?: { readonly params?: { readonly projectKey?: string } };
} = {}) {
  const m = useMessages();
  const menu = useSettingsEnvironmentMenu();
  const { selectedTargets, selectedProjectKey, selectableProjectGroups } =
    useSettingsEnvironmentFilter();
  const projects = useProjects();
  const [key, setKey] = useState<string | undefined>(route?.params?.projectKey);
  const group = selectableProjectGroups.find((item) => item.key === selectedProjectKey);
  const choices = selectedTargets.flatMap((target) =>
    projects.flatMap((project) => {
      if (project.environmentId !== target.environmentId || project.isScratch || project.archivedAt)
        return [];
      if (
        selectedProjectKey !== null &&
        !group?.members.some(
          (member) =>
            member.project.environmentId === project.environmentId &&
            member.project.id === project.id,
        )
      )
        return [];
      return [
        {
          project,
          key: scopedProjectKey(project.environmentId, project.id),
          title:
            selectedTargets.length === 1
              ? project.title
              : [project.title, target.label].join(" · "),
        },
      ];
    }),
  );
  const selected = choices.find((choice) => choice.key === key) ?? choices[0];

  return (
    <SettingsScreen title={m(dispatchCopy.title)} menus={[menu]}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-5 px-5 py-4"
      >
        {selected === undefined ? (
          <AppText className="text-foreground-muted">
            {m(
              selectedTargets.length === 0 ? dispatchCopy.noEnvironments : dispatchCopy.noProjects,
            )}
          </AppText>
        ) : (
          <>
            <Menu
              title={m(dispatchCopy.selectProject)}
              accessibilityRole="button"
              accessibilityLabel={m(dispatchCopy.selectProject)}
              shouldOpenOnLongPress={false}
              actions={choices.map((choice) => ({
                id: choice.key,
                title: choice.title,
                state: choice.key === selected.key ? "on" : "off",
              }))}
              onPressAction={(event) => setKey(event.nativeEvent.event)}
            >
              <View className="min-h-11 justify-center rounded-xl bg-secondary px-3 py-2">
                <AppText className="font-zxcz-medium text-secondary-foreground">
                  {selected.title}
                </AppText>
              </View>
            </Menu>
            <ProjectDispatch
              key={selected.key}
              project={{
                environmentId: selected.project.environmentId,
                projectId: selected.project.id,
              }}
            />
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function ProjectDispatch({ project }: { project: ScopedProjectRef }) {
  const { environmentId } = project;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const serverConfig = useAtomValue(environmentServerConfigsAtom).get(environmentId);
  const workflowsEnabled = serverConfig?.settings.workflowsEnabled === true;
  const pendingProposals = useEnvironmentQuery(
    canRead ? optimizationProposals.list(project, "new") : null,
  );
  const acceptedProposals = useEnvironmentQuery(
    canRead ? optimizationProposals.list(project, "accepted") : null,
  );
  const runs = useEnvironmentQuery(
    canRead && workflowsEnabled
      ? serverEnvironment.workflowsLive({ environmentId, input: {} })
      : null,
  );
  const mergedMap = new Map<string, OptimizationProposalSummary>();
  for (const item of pendingProposals.data?.proposals ?? []) mergedMap.set(item.id, item);
  for (const item of acceptedProposals.data?.proposals ?? []) mergedMap.set(item.id, item);
  const mergedProposals = [...mergedMap.values()];
  const refreshPending = pendingProposals.refresh;
  const refreshAccepted = acceptedProposals.refresh;
  const refreshProposals = () => {
    refreshPending();
    refreshAccepted();
  };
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

  return (
    <>
      <DispatchAttention
        environmentId={environmentId}
        workflowsEnabled={workflowsEnabled}
        runsError={runs.error}
        runsLoaded={runs.data !== null}
        attentionRuns={snapshot.attentionRuns}
        runningRuns={snapshot.runningRuns}
        activeIterationProposals={snapshot.activeIterationProposals}
      />
      <DispatchProposals
        project={project}
        proposalsLoaded={pendingProposals.data !== null || acceptedProposals.data !== null}
        proposalsError={pendingProposals.error ?? acceptedProposals.error}
        isPending={pendingProposals.isPending || acceptedProposals.isPending}
        queue={[
          ...snapshot.retryableProposals,
          ...snapshot.pendingProposals,
          ...snapshot.acceptedReadyProposals,
        ]}
      />
      <DispatchRadar project={project} onApplied={refreshProposals} />
      <DispatchMemory project={project} />
    </>
  );
}

function DispatchAttention({
  environmentId,
  workflowsEnabled,
  runsError,
  runsLoaded,
  attentionRuns,
  runningRuns,
  activeIterationProposals,
}: {
  environmentId: ScopedProjectRef["environmentId"];
  workflowsEnabled: boolean;
  runsError: string | null;
  runsLoaded: boolean;
  attentionRuns: ReturnType<typeof deriveDispatchSnapshot>["attentionRuns"];
  runningRuns: ReturnType<typeof deriveDispatchSnapshot>["runningRuns"];
  activeIterationProposals: ReturnType<typeof deriveDispatchSnapshot>["activeIterationProposals"];
}) {
  const m = useMessages();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const activeRunIds = new Set([...attentionRuns, ...runningRuns].map((run) => run.runId));

  return (
    <SettingsSection title={m(dispatchCopy.sectionAttention)}>
      <View className="gap-3 px-4 py-3">
        {denied ? <AppText>{m(dispatchCopy.readDenied)}</AppText> : null}
        {canRead && !workflowsEnabled ? (
          <AppText className="text-foreground-muted">{m(dispatchCopy.workflowDisabled)}</AppText>
        ) : null}
        {runsError ? <AppText accessibilityRole="alert">{runsError}</AppText> : null}
        {canRead && workflowsEnabled && !runsLoaded && !runsError ? (
          <AppText className="text-foreground-muted">{m(dispatchCopy.loadingRuns)}</AppText>
        ) : null}
        {runsLoaded && activeRunIds.size === 0 && activeIterationProposals.length === 0 ? (
          <AppText className="text-foreground-muted">{m(dispatchCopy.emptyAttention)}</AppText>
        ) : null}
        {[...attentionRuns, ...runningRuns].map((run) => (
          <View key={run.runId} className="gap-1">
            <AppText className="font-zxcz-semibold">{run.title || run.workflow}</AppText>
            <AppText className="text-foreground-muted">
              {m(
                run.status === "running"
                  ? dispatchCopy.running
                  : run.status === "paused"
                    ? dispatchCopy.paused
                    : dispatchCopy.waiting,
              )}
              {run.detail ? ` · ${run.detail}` : ""}
            </AppText>
          </View>
        ))}
        {activeIterationProposals.map((proposal) => {
          const runId = proposal.latestIteration?.runId;
          if (runId === undefined || activeRunIds.has(runId)) return null;
          return (
            <View key={proposal.id} className="gap-1">
              <AppText className="font-zxcz-semibold">{proposal.title}</AppText>
              <AppText className="text-foreground-muted">
                {m(proposalIterationOutcomeLabels.claimed)}
              </AppText>
            </View>
          );
        })}
      </View>
    </SettingsSection>
  );
}

function DispatchProposals({
  project,
  proposalsLoaded,
  proposalsError,
  isPending,
  queue,
}: {
  project: ScopedProjectRef;
  proposalsLoaded: boolean;
  proposalsError: string | null;
  isPending: boolean;
  queue: ReadonlyArray<OptimizationProposalSummary>;
}) {
  const m = useMessages();
  const { environmentId } = project;
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canTriage = useAtomValue(optimizationProposals.triage.permissionAtom(environmentId));
  const triage = useAtomCommand(optimizationProposals.triage, commandOptions);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function update(
    proposal: OptimizationProposalSummary,
    action: "accepted" | "dismissed" | "retry",
  ) {
    if (pending || isPending || !canTriage || !canOperate) return;
    setPending(true);
    setFailure(null);
    const result = await triage({
      environmentId,
      input: proposalTriageInput(
        proposal,
        action === "retry" ? "accepted" : action,
        undefined,
        action === "retry" && isProposalRetryable(proposal),
      ),
    });
    if (result._tag !== "Success")
      setFailure(proposalFailureMessage(squashAtomCommandFailure(result)));
    setPending(false);
  }

  return (
    <SettingsSection title={m(dispatchCopy.sectionProposals)}>
      <View className="gap-3 px-4 py-3">
        {denied ? <AppText>{m(proposalCopy.denied)}</AppText> : null}
        {proposalsError ? <AppText accessibilityRole="alert">{proposalsError}</AppText> : null}
        {!denied && !proposalsError && !proposalsLoaded ? (
          <AppText>{m(proposalCopy.loading)}</AppText>
        ) : null}
        {proposalsLoaded && queue.length === 0 ? (
          <AppText>{m(dispatchCopy.emptyProposals)}</AppText>
        ) : null}
        {queue.map((proposal) => {
          const retryable = isProposalRetryable(proposal);
          return (
            <View key={proposal.id} className="gap-2">
              <AppText className="font-zxcz-semibold">{proposal.title}</AppText>
              <AppText className="text-foreground-muted">
                {m(
                  retryable && proposal.latestIteration
                    ? proposalIterationOutcomeLabels[proposal.latestIteration.outcome]
                    : proposalFilters[proposal.disposition],
                )}
              </AppText>
              {canOperate && canTriage ? (
                <View className="flex-row flex-wrap gap-2">
                  {proposal.disposition === "new" ? (
                    <Button
                      size="compact"
                      label={m(proposalCopy.accept)}
                      disabled={pending || isPending}
                      onPress={() => void update(proposal, "accepted")}
                    />
                  ) : null}
                  <Button
                    size="compact"
                    tone="text"
                    label={m(proposalCopy.dismiss)}
                    disabled={pending || isPending}
                    onPress={() => void update(proposal, "dismissed")}
                  />
                  {retryable ? (
                    <Button
                      size="compact"
                      label={m(dispatchCopy.retryAction)}
                      disabled={pending || isPending}
                      onPress={() => void update(proposal, "retry")}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        })}
        {failure ? <AppText accessibilityRole="alert">{m(failure)}</AppText> : null}
      </View>
    </SettingsSection>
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
  const sources = useEnvironmentQuery(canListSources ? upstreamRadar.sources(project) : null);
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
    <SettingsSection title={m(dispatchCopy.sectionRadar)}>
      <View className="gap-3 px-4 py-3">
        {listDenied ? <AppText>{m(dispatchCopy.readDenied)}</AppText> : null}
        {!listDenied && !sources.data && !sources.error ? (
          <AppText>{m(dispatchCopy.loadingRadar)}</AppText>
        ) : null}
        {sources.error ? (
          <AppText accessibilityRole="alert">
            {m(upstreamRadarFailureMessage(sources.failure))}
          </AppText>
        ) : null}
        {sources.data?.sources.length === 0 ? (
          <AppText>{m(upstreamRadarCopy.noSources)}</AppText>
        ) : null}
        {sources.data?.sources.map((source) => (
          <View key={source.sourceKey} className="gap-1">
            <AppText className="font-zxcz-semibold">{source.label}</AppText>
            <AppText className="text-foreground-muted">
              {[
                source.branchRef,
                source.lastScannedSha?.slice(0, 12) ?? m(upstreamRadarCopy.neverScanned),
              ].join(" · ")}
            </AppText>
          </View>
        ))}
        {sources.data?.sources.length && canReadFiles && canOperate && canScan ? (
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              label={m(upstreamRadarCopy.preview)}
              disabled={busy}
              onPress={() => void run(true)}
            />
            <Button
              size="compact"
              label={m(upstreamRadarCopy.fetchAndScan)}
              disabled={busy}
              onPress={() => void run(false)}
            />
          </View>
        ) : null}
        {failure ? <AppText accessibilityRole="alert">{m(failure)}</AppText> : null}
        {canRead && result ? (
          <>
            <AppText accessibilityLiveRegion="polite">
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
            </AppText>
            {result.candidates.length === 0 ? (
              <AppText>{m(upstreamRadarCopy.noCandidates)}</AppText>
            ) : null}
            {upstreamRadarCandidateEntries(result.candidates).map(([key, candidate]) => (
              <View key={key} className="gap-1">
                <AppText className="font-zxcz-semibold">{candidate.subject}</AppText>
                <AppText className="text-foreground-muted">
                  {[
                    m(upstreamRadarCategories[candidate.category]),
                    m(upstreamRadarCopy.scoreLabel, { score: candidate.score }),
                    m(upstreamRadarOutcomes[candidate.outcome ?? "preview"]),
                  ].join(" · ")}
                </AppText>
              </View>
            ))}
          </>
        ) : null}
      </View>
    </SettingsSection>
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
    <SettingsSection title={m(dispatchCopy.sectionMemory)}>
      <View className="gap-3 px-4 py-3">
        {!canRead ? <AppText>{m(dispatchCopy.readDenied)}</AppText> : null}
        {canRead && !memoryAvailable ? <AppText>{m(memoryCopy.unavailable)}</AppText> : null}
        {canRead && memoryAvailable && (!canWrite || !permitted) ? (
          <AppText>{m(dispatchCopy.memoryWriteDenied)}</AppText>
        ) : null}
        {canRead && memoryAvailable && canWrite && permitted ? (
          <View className="flex-row flex-wrap gap-2">
            <Button
              size="compact"
              label={m(dispatchCopy.previewMemoryAction)}
              disabled={busy}
              onPress={() => void run(true)}
            />
            {preview?.clusters.length ? (
              <Button
                size="compact"
                tone="primary"
                label={m(dispatchCopy.applyMemoryAction)}
                disabled={busy}
                onPress={() => void run(false)}
              />
            ) : null}
          </View>
        ) : null}
        {failure ? <AppText accessibilityRole="alert">{m(failure)}</AppText> : null}
        {canRead && result ? (
          <AppText accessibilityLiveRegion="polite">
            {result.clusters.length === 0
              ? m(memoryCopy.consolidateEmpty)
              : m(memoryCopy.consolidateSummary, {
                  clusters: result.clusters.length,
                  archived: result.archivedCount,
                  created: result.createdCount,
                })}
          </AppText>
        ) : null}
        {canRead &&
          preview?.clusters.map((cluster) => (
            <AppText key={cluster.sourceIds.join(",")} className="text-foreground-muted">
              {[m(memoryKinds[cluster.kind]), cluster.mergedTitle].join(" · ")}
            </AppText>
          ))}
      </View>
    </SettingsSection>
  );
}
