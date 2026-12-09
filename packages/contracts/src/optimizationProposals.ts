import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelection } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

const shortText = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const projectId = ProjectId.check(Schema.isMaxLength(200));
const revision = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
export const OptimizationProposalPriority = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 3 }),
);
const timestamp = Schema.String.check(Schema.isMaxLength(40));
const countLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }));
const url = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2_048),
  Schema.isPattern(/^https?:\/\/[^\s]+$/iu),
);

export const OptimizationProposalId = shortText.pipe(Schema.brand("OptimizationProposalId"));
export type OptimizationProposalId = typeof OptimizationProposalId.Type;
export const OptimizationProposalDisposition = Schema.Literals(["new", "accepted", "dismissed"]);
export type OptimizationProposalDisposition = typeof OptimizationProposalDisposition.Type;
export const OptimizationProposalSourceKind = Schema.Literals([
  "muse-bot",
  "mcp",
  "rpc",
  "cli",
  "workflow",
]);
export type OptimizationProposalSourceKind = typeof OptimizationProposalSourceKind.Type;

export const OptimizationProposalEvidenceRef = Schema.Struct({
  kind: Schema.Literals(["url", "file", "thread", "note"]),
  reference: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  label: Schema.optionalKey(shortText),
});
export type OptimizationProposalEvidenceRef = typeof OptimizationProposalEvidenceRef.Type;
const evidence = Schema.Array(OptimizationProposalEvidenceRef).check(Schema.isMaxLength(8));

export const OptimizationProposalProvenance = Schema.Struct({
  sourceId: shortText,
  sourceKind: OptimizationProposalSourceKind,
  externalId: TrimmedNonEmptyString.check(Schema.isMaxLength(420)),
  firstObservedAt: timestamp,
  observedAt: timestamp,
  sourceUrl: Schema.optionalKey(url),
  sourceStatus: Schema.optionalKey(shortText),
  sourceLabel: Schema.optionalKey(shortText),
});
export type OptimizationProposalProvenance = typeof OptimizationProposalProvenance.Type;

export const OptimizationProposalHandoff = Schema.Struct({
  destination: Schema.Literals(["workflow", "agent"]),
  dispatchKey: shortText,
  targetReference: Schema.NullOr(shortText),
  revision,
  status: Schema.Literals(["pending", "dispatched", "failed"]),
  createdAt: timestamp,
});
export type OptimizationProposalHandoff = typeof OptimizationProposalHandoff.Type;

export const OptimizationProposalIterationOutcome = Schema.Literals([
  "claimed",
  "kept",
  "reverted",
  "needs_attention",
]);
export type OptimizationProposalIterationOutcome = typeof OptimizationProposalIterationOutcome.Type;

export const OptimizationProposalIterationSummary = Schema.Struct({
  proposalRevision: revision,
  runId: shortText,
  attemptCount: revision,
  outcome: OptimizationProposalIterationOutcome,
  finalHead: Schema.NullOr(shortText),
  updatedAt: timestamp,
});
export type OptimizationProposalIterationSummary = typeof OptimizationProposalIterationSummary.Type;

export const OptimizationProposalSummary = Schema.Struct({
  id: OptimizationProposalId,
  projectId,
  title: shortText,
  disposition: OptimizationProposalDisposition,
  priority: Schema.optionalKey(OptimizationProposalPriority),
  revision,
  createdAt: timestamp,
  updatedAt: timestamp,
  latestIteration: Schema.optionalKey(Schema.NullOr(OptimizationProposalIterationSummary)),
});
export type OptimizationProposalSummary = typeof OptimizationProposalSummary.Type;

const OptimizationProposalOverview = Schema.Struct({
  ...OptimizationProposalSummary.fields,
  latestSourceKind: Schema.optionalKey(Schema.NullOr(OptimizationProposalSourceKind)),
  provenanceCount: Schema.optionalKey(NonNegativeInt),
});

export const OptimizationProposalDetail = Schema.Struct({
  ...OptimizationProposalSummary.fields,
  body: Schema.String.check(Schema.isMaxLength(6_000)),
  evidence,
  provenance: Schema.Array(OptimizationProposalProvenance).check(Schema.isMaxLength(100)),
  handoffs: Schema.Array(OptimizationProposalHandoff).check(Schema.isMaxLength(100)),
  hasMoreProvenance: Schema.Boolean,
  hasMoreHandoffs: Schema.Boolean,
});
export type OptimizationProposalDetail = typeof OptimizationProposalDetail.Type;

export const OptimizationProposalSubmitInput = Schema.Struct({
  projectId,
  title: shortText,
  body: OptimizationProposalDetail.fields.body,
  priority: Schema.optionalKey(OptimizationProposalPriority),
  evidence: Schema.optionalKey(evidence),
  externalId: Schema.optionalKey(OptimizationProposalProvenance.fields.externalId),
  sourceUrl: Schema.optionalKey(url),
});
export type OptimizationProposalSubmitInput = typeof OptimizationProposalSubmitInput.Type;

export const OptimizationProposalSubmitResult = Schema.Struct({
  proposal: Schema.Struct({ id: OptimizationProposalId, projectId }),
  outcome: Schema.Literals(["created", "duplicate", "deduplicated"]),
});
export type OptimizationProposalSubmitResult = typeof OptimizationProposalSubmitResult.Type;

export const OptimizationProposalListInput = Schema.Struct({
  projectId,
  disposition: Schema.optionalKey(OptimizationProposalDisposition),
  limit: Schema.optionalKey(countLimit),
});
export type OptimizationProposalListInput = typeof OptimizationProposalListInput.Type;
export const OptimizationProposalListResult = Schema.Struct({
  proposals: Schema.Array(OptimizationProposalOverview).check(Schema.isMaxLength(100)),
});
export type OptimizationProposalListResult = typeof OptimizationProposalListResult.Type;

const proposalKey = { projectId, proposalId: OptimizationProposalId };
export const OptimizationProposalGetInput = Schema.Struct({
  ...proposalKey,
  provenanceOffset: Schema.optionalKey(NonNegativeInt),
  handoffOffset: Schema.optionalKey(NonNegativeInt),
});
export type OptimizationProposalGetInput = typeof OptimizationProposalGetInput.Type;

export const OptimizationProposalTriageInput = Schema.Struct({
  ...proposalKey,
  expectedRevision: revision,
  disposition: OptimizationProposalDisposition,
  priority: Schema.optionalKey(OptimizationProposalPriority),
  retryIteration: Schema.optionalKey(Schema.Boolean),
});
export type OptimizationProposalTriageInput = typeof OptimizationProposalTriageInput.Type;

const HandoffModelSelection = Schema.Struct({
  instanceId: ProviderInstanceId.check(Schema.isMaxLength(200)),
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  options: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: ProviderOptionSelection.fields.id.check(Schema.isMaxLength(120)),
        value: Schema.Union([shortText, Schema.Boolean]),
      }),
    ).check(Schema.isMaxLength(24)),
  ),
});

const workflowOverrides = Schema.Record(
  Schema.String.check(Schema.isMaxLength(200)),
  Schema.Json,
).check(Schema.makeFilter((value) => JSON.stringify(value).length <= 12_000));

export const OptimizationProposalHandoffInput = Schema.Struct({
  ...proposalKey,
  expectedRevision: revision,
  destination: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("workflow"),
      workflow: shortText,
      inputOverrides: Schema.optionalKey(workflowOverrides),
    }),
    Schema.Struct({
      kind: Schema.Literal("agent"),
      modelSelection: HandoffModelSelection,
      runtimeMode: Schema.optionalKey(RuntimeMode),
      interactionMode: Schema.optionalKey(ProviderInteractionMode),
      title: Schema.optionalKey(shortText),
    }),
  ]),
});
export type OptimizationProposalHandoffInput = typeof OptimizationProposalHandoffInput.Type;

export const OptimizationProposalMuseSource = Schema.Literals([
  "ideas",
  "goals",
  "feed",
  "history",
]);
export type OptimizationProposalMuseSource = typeof OptimizationProposalMuseSource.Type;

export const OptimizationProposalPullMuseInput = Schema.Struct({
  projectId,
  sources: Schema.NonEmptyArray(OptimizationProposalMuseSource).check(Schema.isMaxLength(4)),
  limit: Schema.optionalKey(countLimit),
  threadId: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isPattern(/^[a-z0-9][a-z0-9_.-]{0,199}$/iu)),
  ),
  binaryPath: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
  cookiesPath: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2_048))),
  vmId: Schema.optionalKey(shortText),
});
export type OptimizationProposalPullMuseInput = typeof OptimizationProposalPullMuseInput.Type;

const MuseSourceResult = Schema.Struct({
  inserted: NonNegativeInt,
  duplicate: NonNegativeInt,
  skipped: NonNegativeInt,
  failed: NonNegativeInt,
  error: Schema.optionalKey(
    Schema.Literals([
      "auth_required",
      "unavailable",
      "invalid_output",
      "thread_required",
      "storage_error",
    ]),
  ),
  historyGap: Schema.optionalKey(Schema.Boolean),
});

export const OptimizationProposalPullMuseResult = Schema.Struct({
  sources: Schema.Struct({
    ideas: Schema.optionalKey(MuseSourceResult),
    goals: Schema.optionalKey(MuseSourceResult),
    feed: Schema.optionalKey(MuseSourceResult),
    history: Schema.optionalKey(MuseSourceResult),
  }),
  authRequired: Schema.Boolean,
});
export type OptimizationProposalPullMuseResult = typeof OptimizationProposalPullMuseResult.Type;

const RpcErrorMessages = {
  not_found: "The proposal was not found in this project.",
  project_not_found: "The proposal project was not found.",
  revision_conflict: "The proposal changed. Refresh it and retry.",
  invalid_disposition: "Accept the proposal before handing it off.",
  invalid_input: "The proposal input is invalid.",
  source_not_enrolled: "This source is not enrolled for the proposal project.",
  destination_unavailable: "The proposal handoff destination is unavailable.",
  muse_auth_required: "The Muse account needs to be signed in.",
  muse_unavailable: "The Muse proposal source is unavailable.",
  storage_error: "The proposal could not be read or stored.",
} as const;

export class OptimizationProposalRpcError extends Schema.TaggedError<
  OptimizationProposalRpcError,
  { readonly brand: unique symbol }
>()("OptimizationProposalRpcError", {
  reason: Schema.Literals(Object.keys(RpcErrorMessages) as Array<keyof typeof RpcErrorMessages>),
}) {
  override get message(): string {
    return RpcErrorMessages[this.reason];
  }
}
