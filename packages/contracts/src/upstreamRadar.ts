import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { OptimizationProposalId } from "./optimizationProposals.ts";

const shortText = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const projectId = ProjectId.check(Schema.isMaxLength(200));
const timestamp = Schema.String.check(Schema.isMaxLength(40));
const countLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }));
const sha = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[0-9a-f]{7,64}$/iu),
);

export const UpstreamRadarCategory = Schema.Literals(["bugfix", "perf", "security", "feature"]);
export type UpstreamRadarCategory = typeof UpstreamRadarCategory.Type;

export const UpstreamRadarSource = Schema.Struct({
  sourceKey: shortText,
  label: shortText,
  remoteName: shortText,
  remoteUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
  branchRef: shortText,
  lastScannedSha: Schema.NullOr(sha),
  scannedAt: Schema.NullOr(timestamp),
});
export type UpstreamRadarSource = typeof UpstreamRadarSource.Type;

export const UpstreamRadarListSourcesInput = Schema.Struct({
  projectId,
});
export type UpstreamRadarListSourcesInput = typeof UpstreamRadarListSourcesInput.Type;

export const UpstreamRadarListSourcesResult = Schema.Struct({
  sources: Schema.Array(UpstreamRadarSource).check(Schema.isMaxLength(24)),
});
export type UpstreamRadarListSourcesResult = typeof UpstreamRadarListSourcesResult.Type;

export const UpstreamRadarCandidateOutcome = Schema.Literals([
  "created",
  "duplicate",
  "deduplicated",
  "skipped",
]);
export type UpstreamRadarCandidateOutcome = typeof UpstreamRadarCandidateOutcome.Type;

export const UpstreamRadarCandidate = Schema.Struct({
  sha,
  subject: shortText,
  category: UpstreamRadarCategory,
  score: NonNegativeInt,
  filesChanged: NonNegativeInt,
  proposalId: Schema.NullOr(OptimizationProposalId),
  outcome: Schema.NullOr(UpstreamRadarCandidateOutcome),
});
export type UpstreamRadarCandidate = typeof UpstreamRadarCandidate.Type;

export const UpstreamRadarScanInput = Schema.Struct({
  projectId,
  sourceKey: Schema.optionalKey(shortText),
  fetch: Schema.optionalKey(Schema.Boolean),
  dryRun: Schema.optionalKey(Schema.Boolean),
  maxCommits: Schema.optionalKey(countLimit),
});
export type UpstreamRadarScanInput = typeof UpstreamRadarScanInput.Type;

export const UpstreamRadarScanResult = Schema.Struct({
  dryRun: Schema.Boolean,
  scannedSources: Schema.Array(UpstreamRadarSource).check(Schema.isMaxLength(24)),
  failedSources: Schema.optionalKey(Schema.Array(shortText).check(Schema.isMaxLength(24))),
  truncated: Schema.optionalKey(Schema.Boolean),
  candidates: Schema.Array(UpstreamRadarCandidate).check(Schema.isMaxLength(200)),
  createdCount: NonNegativeInt,
  duplicateCount: NonNegativeInt,
});
export type UpstreamRadarScanResult = typeof UpstreamRadarScanResult.Type;

const RpcErrorMessages = {
  project_not_found: "The project was not found.",
  remote_workspace_unsupported: "Upstream radar is only supported for local workspace projects.",
  git_unavailable: "Git remote history could not be inspected in this project.",
  invalid_input: "The upstream radar request is invalid.",
  storage_error: "The upstream radar cursor or proposals could not be saved.",
} as const;

export class UpstreamRadarRpcError extends Schema.TaggedError<
  UpstreamRadarRpcError,
  { readonly brand: unique symbol }
>()("UpstreamRadarRpcError", {
  reason: Schema.Literals(Object.keys(RpcErrorMessages) as Array<keyof typeof RpcErrorMessages>),
}) {
  override get message(): string {
    return RpcErrorMessages[this.reason];
  }
}
