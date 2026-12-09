import {
  OptimizationProposalId,
  OptimizationProposalPriority,
  OptimizationProposalSourceKind,
  ProjectId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { GitRevision, IterationVerification } from "../workflows/verificationRecord.ts";

const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const IterationProposal = Schema.Struct({ id: OptimizationProposalId, revision });
export const ClaimRequest = Schema.Struct({
  projectId: ProjectId,
  proposal: Schema.optionalKey(IterationProposal),
});
export const ClaimKey = Schema.Struct({ projectId: ProjectId, proposal: IterationProposal });
export const ClaimResult = Schema.Struct({
  proposalId: OptimizationProposalId,
  revision,
  priority: OptimizationProposalPriority,
  title: Schema.String.check(Schema.isMaxLength(200)),
  summary: Schema.String.check(Schema.isMaxLength(500)),
  kind: Schema.Literal("optimization"),
  sourceKind: OptimizationProposalSourceKind,
  attemptCount: revision,
  baseRevision: GitRevision,
});
export type ClaimResult = typeof ClaimResult.Type;

export const TerminalOutcome = Schema.Literals(["kept", "reverted", "needs_attention"]);
export const FinishRequest = Schema.Struct({
  ...ClaimKey.fields,
  outcome: TerminalOutcome,
  candidateHead: Schema.optionalKey(GitRevision),
  finalHead: Schema.optionalKey(GitRevision),
  verificationRecord: Schema.optionalKey(IterationVerification),
});

export const OwnedIteration = Schema.Struct({
  ...IterationProposal.fields,
  baseRevision: GitRevision,
  outcome: Schema.Union([Schema.Literal("claimed"), TerminalOutcome]),
});

export interface ClaimOwner {
  readonly runId: string;
  readonly workflow: string;
  readonly version: number;
}
