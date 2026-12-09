import type {
  MemoryConsolidateResult,
  OptimizationProposalSummary,
  UpstreamRadarScanResult,
  UpstreamRadarSource,
  WorkflowRun,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";

export const dispatchCopy = {
  title: msg("Dispatch console"),
  navLabel: msg("Dispatch"),
  openCommand: msg("Open dispatch console"),
  subtitle: msg(
    "Triage optimization proposals, inspect active iterations, scan upstream remotes, and maintain memory hygiene.",
  ),
  noEnvironments: msg("Connect an environment to open the dispatch console."),
  readDenied: msg("This connection cannot view this section."),
  loadingRuns: msg("Loading workflow runs…"),
  loadingRadar: msg("Loading upstream sources…"),
  workflowDisabled: msg("Workflows are off for this environment."),
  waiting: msg("Waiting", { $context: "workflow run status" }),
  paused: msg("Paused", { $context: "workflow run status" }),
  running: msg("Running", { $context: "workflow run status" }),
  memoryWriteDenied: msg("This connection cannot consolidate memory."),
  selectProject: msg("Choose a project"),
  noProjects: msg("Add a local project to use the dispatch console."),
  sectionAttention: msg("Needs attention and active runs"),
  sectionProposals: msg("Optimization proposal queue"),
  sectionRadar: msg("Upstream radar"),
  sectionMemory: msg("Memory hygiene"),
  openWorkflows: msg("Open workflows"),
  openProposalsSettings: msg("Open proposals settings"),
  openMemorySettings: msg("Open memory settings"),
  emptyAttention: msg("No active workflow runs or iterations need attention."),
  emptyProposals: msg("No pending or retryable proposals in this project."),
  acceptAction: msg("Accept"),
  dismissAction: msg("Dismiss"),
  retryAction: msg("Retry iteration"),
  handoffWorkflowAction: msg("Start autonomous iteration"),
  previewMemoryAction: msg("Preview consolidation"),
  applyMemoryAction: msg("Consolidate now"),
  waitingLabel: msg("{count} waiting"),
  runningLabel: msg("{count} running"),
  retryableLabel: msg("{count} retryable"),
  pendingLabel: msg("{count} new"),
  readyLabel: msg("{count} ready"),
} as const;

export function isProposalRetryable(
  proposal: Pick<OptimizationProposalSummary, "disposition" | "revision" | "latestIteration">,
): boolean {
  return (
    proposal.disposition === "accepted" &&
    proposal.latestIteration !== null &&
    proposal.latestIteration !== undefined &&
    proposal.latestIteration.proposalRevision === proposal.revision &&
    (proposal.latestIteration.outcome === "reverted" ||
      proposal.latestIteration.outcome === "needs_attention")
  );
}

export function isProposalActivelyIterating(
  proposal: Pick<OptimizationProposalSummary, "revision" | "latestIteration">,
): boolean {
  return (
    proposal.latestIteration !== null &&
    proposal.latestIteration !== undefined &&
    proposal.latestIteration.proposalRevision === proposal.revision &&
    proposal.latestIteration.outcome === "claimed"
  );
}

const byPriorityThenRecent = (a: OptimizationProposalSummary, b: OptimizationProposalSummary) =>
  (b.priority ?? 0) - (a.priority ?? 0) || b.updatedAt.localeCompare(a.updatedAt);

const byRecentRun = (a: WorkflowRun, b: WorkflowRun) => b.updatedAt.localeCompare(a.updatedAt);

export interface DispatchSnapshotInput {
  readonly proposals: ReadonlyArray<OptimizationProposalSummary>;
  readonly workflowRuns: ReadonlyArray<WorkflowRun>;
  readonly radarSources: ReadonlyArray<UpstreamRadarSource>;
  readonly lastRadarScan?: UpstreamRadarScanResult | null;
  readonly memoryPreview?: MemoryConsolidateResult | null;
}

export interface DispatchSnapshot {
  readonly attentionRuns: ReadonlyArray<WorkflowRun>;
  readonly runningRuns: ReadonlyArray<WorkflowRun>;
  readonly retryableProposals: ReadonlyArray<OptimizationProposalSummary>;
  readonly pendingProposals: ReadonlyArray<OptimizationProposalSummary>;
  readonly acceptedReadyProposals: ReadonlyArray<OptimizationProposalSummary>;
  readonly activeIterationProposals: ReadonlyArray<OptimizationProposalSummary>;
  readonly radarSources: ReadonlyArray<UpstreamRadarSource>;
  readonly counts: {
    readonly attentionRuns: number;
    readonly runningRuns: number;
    readonly retryableProposals: number;
    readonly pendingProposals: number;
    readonly acceptedReadyProposals: number;
    readonly activeIterations: number;
    readonly radarSources: number;
    readonly radarCandidates: number;
    readonly memoryClusters: number;
  };
}

export interface AutonomousIterationModelCandidate {
  readonly instanceId: string;
  readonly model: string;
  readonly supportsPlanMode?: boolean;
}

export interface AutonomousIterationModelSelection {
  readonly instanceId: string;
  readonly model: string;
}

const AUTONOMOUS_ITERATION_MIN_INSTANCES = 3;
const AUTONOMOUS_ITERATION_MIN_PLAN_INSTANCES = 2;
const AUTONOMOUS_ITERATION_MAX_CANDIDATES = 8;

const toSelection = (
  entry: AutonomousIterationModelCandidate,
): AutonomousIterationModelSelection => ({
  instanceId: entry.instanceId,
  model: entry.model,
});

const orderDistinctInstancesFirst = (
  entries: ReadonlyArray<AutonomousIterationModelCandidate>,
): {
  readonly firstPerInstance: ReadonlyArray<AutonomousIterationModelSelection>;
  readonly candidates: ReadonlyArray<AutonomousIterationModelSelection>;
} => {
  const firstPerInstance: AutonomousIterationModelSelection[] = [];
  const remaining: AutonomousIterationModelSelection[] = [];
  const seenInstances = new Set<string>();
  for (const entry of entries) {
    const selection = toSelection(entry);
    if (!seenInstances.has(entry.instanceId)) {
      seenInstances.add(entry.instanceId);
      firstPerInstance.push(selection);
    } else {
      remaining.push(selection);
    }
  }
  return {
    firstPerInstance,
    candidates: [...firstPerInstance, ...remaining].slice(0, AUTONOMOUS_ITERATION_MAX_CANDIDATES),
  };
};

export function autonomousIterationInputOverrides(
  models: ReadonlyArray<AutonomousIterationModelCandidate>,
):
  | {
      readonly planner: ReadonlyArray<AutonomousIterationModelSelection>;
      readonly writer: ReadonlyArray<AutonomousIterationModelSelection>;
      readonly auditor: ReadonlyArray<AutonomousIterationModelSelection>;
    }
  | undefined {
  const unique: AutonomousIterationModelCandidate[] = [];
  const seenPairs = new Set<string>();
  for (const entry of models) {
    const key = `${entry.instanceId}\0${entry.model}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    unique.push(entry);
  }
  const allOrdered = orderDistinctInstancesFirst(unique);
  if (allOrdered.firstPerInstance.length < AUTONOMOUS_ITERATION_MIN_INSTANCES) return undefined;

  const planEntries = unique.filter((entry) => entry.supportsPlanMode !== false);
  const planOrdered = orderDistinctInstancesFirst(planEntries);
  if (planOrdered.firstPerInstance.length < AUTONOMOUS_ITERATION_MIN_PLAN_INSTANCES) {
    return undefined;
  }

  const planner = planOrdered.candidates;
  const firstPlannerInstanceId = planner[0]?.instanceId;
  const auditor = [
    ...planner.filter((candidate) => candidate.instanceId !== firstPlannerInstanceId),
    ...planner.filter((candidate) => candidate.instanceId === firstPlannerInstanceId),
  ];
  // When only two providers enforce Plan mode, prefer non-Plan providers for writer so
  // planner and auditor retain two distinct Plan-capable providers.
  const writerEntries =
    planOrdered.firstPerInstance.length === AUTONOMOUS_ITERATION_MIN_PLAN_INSTANCES
      ? [...unique.filter((entry) => entry.supportsPlanMode === false), ...planEntries]
      : unique;
  const writer = orderDistinctInstancesFirst(writerEntries).candidates;
  return {
    planner,
    writer,
    auditor,
  };
}

export function deriveDispatchSnapshot(input: DispatchSnapshotInput): DispatchSnapshot {
  const attentionRuns = input.workflowRuns
    .filter((run) => run.status === "waiting" || run.status === "paused")
    .sort(byRecentRun);
  const runningRuns = input.workflowRuns
    .filter((run) => run.status === "running")
    .sort(byRecentRun);
  const retryableProposals = input.proposals.filter(isProposalRetryable).sort(byPriorityThenRecent);
  const pendingProposals = input.proposals
    .filter((proposal) => proposal.disposition === "new")
    .sort(byPriorityThenRecent);
  const activeIterationProposals = input.proposals
    .filter(isProposalActivelyIterating)
    .sort(byPriorityThenRecent);
  const acceptedReadyProposals = input.proposals
    .filter(
      (proposal) =>
        proposal.disposition === "accepted" &&
        !isProposalRetryable(proposal) &&
        !isProposalActivelyIterating(proposal) &&
        proposal.latestIteration?.proposalRevision !== proposal.revision,
    )
    .sort(byPriorityThenRecent);

  return {
    attentionRuns,
    runningRuns,
    retryableProposals,
    pendingProposals,
    acceptedReadyProposals,
    activeIterationProposals,
    radarSources: input.radarSources,
    counts: {
      attentionRuns: attentionRuns.length,
      runningRuns: runningRuns.length,
      retryableProposals: retryableProposals.length,
      pendingProposals: pendingProposals.length,
      acceptedReadyProposals: acceptedReadyProposals.length,
      activeIterations: activeIterationProposals.length,
      radarSources: input.radarSources.length,
      radarCandidates:
        input.lastRadarScan?.candidates.filter((candidate) => candidate.outcome !== "skipped")
          .length ?? 0,
      memoryClusters: input.memoryPreview?.clusters.length ?? 0,
    },
  };
}
