import * as Schema from "effect/Schema";

export const GitRevision = Schema.String.check(
  Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),
);
export const Fingerprint = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const VerificationRecipe = Schema.Literals([
  "git-diff-check",
  "typecheck",
  "targeted-tests",
  "check-changed",
]);
export const WorkspaceRevision = Schema.Struct({
  head: GitRevision,
  fingerprint: Fingerprint,
  identity: Fingerprint,
  checkInputsFingerprint: Schema.optionalKey(Fingerprint),
});
export type WorkspaceRevision = typeof WorkspaceRevision.Type;

const UtcTimestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u),
);

export const VerificationRecord = Schema.Struct({
  id: Fingerprint,
  runId: Schema.String.check(Schema.isPattern(/^[\w-]{1,200}$/u)),
  environmentId: Schema.String.check(Schema.isMaxLength(200)),
  projectId: Schema.String.check(Schema.isMaxLength(200)),
  proposalId: Schema.String.check(Schema.isMaxLength(200)),
  proposalRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  tree: GitRevision,
  recipe: VerificationRecipe,
  recipeVersion: Schema.Literal(1),
  argvHash: Fingerprint,
  attempt: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 })),
  baseRevision: GitRevision,
  before: Schema.NullOr(WorkspaceRevision),
  after: Schema.NullOr(WorkspaceRevision),
  startedAt: UtcTimestamp,
  endedAt: UtcTimestamp,
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String.check(Schema.isPattern(/^SIG[A-Z0-9]+$/u))),
  failureExcerpt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1600))),
  outcome: Schema.Literals(["passed", "failed", "stale"]),
});
export type VerificationRecord = typeof VerificationRecord.Type;

export const IterationVerification = Schema.Struct({
  candidate: VerificationRecord,
  final: Schema.optionalKey(VerificationRecord),
  audit: Schema.optionalKey(Schema.Literals(["approve", "revise"])),
});
export type IterationVerification = typeof IterationVerification.Type;
