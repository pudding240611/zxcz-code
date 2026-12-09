import {
  UpstreamRadarRpcError,
  WS_METHODS,
  type EnvironmentId,
  type ScopedProjectRef,
  type UpstreamRadarCandidate,
  type UpstreamRadarScanInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { projectKey } from "./entities.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

const isUpstreamRadarRpcError = Schema.is(UpstreamRadarRpcError);

export const upstreamRadarCopy = {
  title: msg("Upstream radar"),
  description: msg(
    "Scan configured upstream git remotes and ingest high-signal fixes as optimization proposals.",
  ),
  preview: msg("Preview scan"),
  fetchAndScan: msg("Fetch and scan"),
  scanLocal: msg("Scan cached refs"),
  refresh: msg("Refresh sources"),
  noSources: msg("No upstream remotes found for this local project."),
  neverScanned: msg("Never scanned"),
  dryRunSummary: msg("Preview: {candidates} candidate(s) found across {sources} source(s)."),
  appliedSummary: msg("Scanned {sources} source(s): {created} created, {duplicate} duplicate."),
  noCandidates: msg("No new upstream commits matched."),
  remoteUnsupported: msg("Upstream radar is only available for local workspace projects."),
  gitUnavailable: msg("Git remote history could not be inspected in this project."),
  failed: msg("Upstream radar scan could not be completed."),
  scoreLabel: msg("Score {score}"),
} as const;

export const upstreamRadarCategories = {
  bugfix: msg("Bug fix"),
  perf: msg("Performance", { $context: "upstream change category" }),
  security: msg("Security", { $context: "upstream change category" }),
  feature: msg("Feature", { $context: "upstream change category" }),
} satisfies Record<UpstreamRadarCandidate["category"], string>;

export const upstreamRadarOutcomes = {
  created: msg("Proposal created"),
  duplicate: msg("Duplicate proposal"),
  deduplicated: msg("Already seen"),
  skipped: msg("Skipped", { $context: "upstream scan outcome" }),
  preview: msg("Candidate", { $context: "upstream scan preview outcome" }),
} satisfies Record<NonNullable<UpstreamRadarCandidate["outcome"]> | "preview", string>;

export function upstreamRadarCandidateEntries(candidates: readonly UpstreamRadarCandidate[]) {
  return Array.from(
    new Map(
      candidates.map((candidate) => [
        JSON.stringify([candidate.sha, candidate.outcome, candidate.proposalId]),
        candidate,
      ]),
    ),
  );
}

export function upstreamRadarFailureMessage(error: unknown): string {
  if (isUpstreamRadarRpcError(error)) {
    if (error.reason === "remote_workspace_unsupported") return upstreamRadarCopy.remoteUnsupported;
    if (error.reason === "git_unavailable") return upstreamRadarCopy.gitUnavailable;
  }
  return upstreamRadarCopy.failed;
}

export function createUpstreamRadarEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const revision = Atom.family((_key: string) => Atom.make(0));
  const sourcesQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:upstream-radar:sources",
    tag: WS_METHODS.upstreamRadarListSources,
    refreshTrigger: ({ environmentId, input }) =>
      revision(projectKey({ environmentId, projectId: input.projectId })),
  });
  const scan = createEnvironmentRpcCommand(runtime, {
    scheduler,
    label: "environment-data:upstream-radar:scan",
    tag: WS_METHODS.upstreamRadarScan,
    concurrency: {
      mode: "serial" as const,
      key: ({
        environmentId,
        input,
      }: {
        readonly environmentId: EnvironmentId;
        readonly input: UpstreamRadarScanInput;
      }) => projectKey({ environmentId, projectId: input.projectId }),
    },
    onSettled: (
      {
        environmentId,
        input,
      }: {
        readonly environmentId: EnvironmentId;
        readonly input: UpstreamRadarScanInput;
      },
      registry: AtomRegistry.AtomRegistry,
    ) =>
      Effect.sync(() => {
        if (!input.dryRun) {
          registry.update(
            revision(projectKey({ environmentId, projectId: input.projectId })),
            (current) => current + 1,
          );
        }
      }),
  });

  return {
    sources: (project: ScopedProjectRef) =>
      sourcesQuery({
        environmentId: project.environmentId,
        input: { projectId: project.projectId },
      }),
    scan,
  };
}
