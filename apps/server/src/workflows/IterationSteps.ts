import { optionalEnvStringWithAlias } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  ClaimKey,
  ClaimRequest,
  type ClaimResult,
  FinishRequest,
  type ClaimOwner,
} from "../proposals/iterationClaim.ts";
import * as OptimizationProposals from "../proposals/OptimizationProposals.ts";
import {
  IterationCandidate,
  IterationWorkspace,
  IterationWorkspaceError,
} from "./IterationWorkspace.ts";
import {
  RevisionVerification,
  isExpectedRevision,
  isSameRevision,
} from "./RevisionVerification.ts";
import { RecordLesson, WorkflowLessons } from "./WorkflowLessons.ts";
import { VerificationRecipe, VerificationRecord } from "./verificationRecord.ts";

const Query = Schema.Struct({
  projectId: ProjectId,
  query: Schema.String.check(Schema.isMaxLength(500)),
});
const Verify = Schema.Struct({
  ...ClaimKey.fields,
  recipe: VerificationRecipe,
  attempt: VerificationRecord.fields.attempt,
  candidate: IterationCandidate,
});
const Keep = Schema.Struct({
  ...ClaimKey.fields,
  candidate: IterationCandidate,
  verification: VerificationRecord,
});

const DecodeEnrollments = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Array(Schema.String))),
);

export class IterationStepError extends Schema.TaggedError<IterationStepError>()(
  "IterationStepError",
  {
    reason: Schema.Literals(["unavailable", "not_enrolled", "invalid_input", "claim_unavailable"]),
  },
) {}

type Calls = {
  readonly claimNextAccepted: (
    input: typeof ClaimRequest.Encoded,
  ) => Effect.Effect<
    ClaimResult | null,
    IterationStepError | IterationWorkspaceError | OptimizationProposals.OptimizationProposalError
  >;
  readonly getClaim: (input: typeof ClaimKey.Encoded) => ReturnType<Calls["claimNextAccepted"]>;
  readonly ownedClaim: (
    projectId: string,
  ) => Effect.Effect<
    Effect.Success<
      ReturnType<OptimizationProposals.OptimizationProposals["Service"]["ownedIteration"]>
    >,
    IterationStepError | OptimizationProposals.OptimizationProposalError
  >;
  readonly finishClaim: (
    input: typeof FinishRequest.Encoded,
  ) => Effect.Effect<
    void,
    IterationStepError | IterationWorkspaceError | OptimizationProposals.OptimizationProposalError
  >;
  readonly selectLessonRefs: (
    input: typeof Query.Encoded,
  ) => Effect.Effect<
    Effect.Success<ReturnType<WorkflowLessons["Service"]["selectLessonRefs"]>>,
    IterationStepError
  >;
  readonly recordLesson: (
    input: typeof RecordLesson.Encoded,
  ) => Effect.Effect<
    Effect.Success<ReturnType<WorkflowLessons["Service"]["recordLesson"]>>,
    IterationStepError
  >;
  readonly prepare: (
    input: typeof ClaimKey.Encoded,
  ) => Effect.Effect<
    Effect.Success<ReturnType<IterationWorkspace["Service"]["prepare"]>>,
    IterationStepError | IterationWorkspaceError
  >;
  readonly stage: (
    input: typeof ClaimKey.Encoded,
    recipe?: typeof VerificationRecipe.Type,
  ) => Effect.Effect<typeof IterationCandidate.Type, IterationStepError | IterationWorkspaceError>;
  readonly inspect: Calls["stage"];
  readonly verify: (
    input: typeof Verify.Encoded,
  ) => Effect.Effect<VerificationRecord, IterationStepError | IterationWorkspaceError>;
  readonly finalize: (input: typeof Keep.Encoded) => ReturnType<Calls["stage"]>;
  readonly rollback: (
    input: typeof ClaimKey.Encoded,
    keep?: Pick<typeof Keep.Encoded, "candidate" | "verification">,
  ) => Effect.Effect<void, IterationStepError | IterationWorkspaceError>;
};

export class IterationSteps extends Context.Service<
  IterationSteps,
  {
    readonly forRun: (owner: ClaimOwner) => Calls;
    readonly authorizeAgent: (
      owner: ClaimOwner,
      projectId: ProjectId,
      path: string,
      branch: string | undefined,
    ) => Effect.Effect<void, IterationStepError>;
  }
>()("t3/workflows/IterationSteps") {}

export class StepIteration extends Context.Service<StepIteration, Calls>()(
  "t3/workflows/IterationSteps/StepIteration",
) {}

const invalid = new IterationStepError({ reason: "invalid_input" });
const unavailable = new IterationStepError({ reason: "unavailable" });
const noClaim = new IterationStepError({ reason: "claim_unavailable" });

const decode = <S extends Schema.Decoder<unknown>>(schema: S, input: unknown) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError(() => invalid));

export const iterationCall =
  <Args extends ReadonlyArray<unknown>, A, E>(
    select: (steps: Calls) => (...args: Args) => Effect.Effect<A, E>,
  ) =>
  (...args: Args) =>
    Effect.flatMap(StepIteration, (steps) => select(steps)(...args));

export const unavailableIteration: Calls = {
  claimNextAccepted: () => Effect.fail(unavailable),
  getClaim: () => Effect.fail(unavailable),
  ownedClaim: () => Effect.fail(unavailable),
  finishClaim: () => Effect.fail(unavailable),
  selectLessonRefs: () => Effect.fail(unavailable),
  recordLesson: () => Effect.fail(unavailable),
  prepare: () => Effect.fail(unavailable),
  stage: () => Effect.fail(unavailable),
  inspect: () => Effect.fail(unavailable),
  verify: () => Effect.fail(unavailable),
  finalize: () => Effect.fail(unavailable),
  rollback: () => Effect.fail(unavailable),
};

export const layer = Layer.effect(
  IterationSteps,
  Effect.gen(function* () {
    const proposals = yield* OptimizationProposals.OptimizationProposals;
    const lessons = yield* WorkflowLessons;
    const workspace = yield* IterationWorkspace;
    const verification = yield* RevisionVerification;
    const { getEnvironmentId } = yield* ServerEnvironment;
    const configured = yield* optionalEnvStringWithAlias(
      "ZXCZ_WORKFLOW_PROJECTS",
      "T3CODE_WORKFLOW_PROJECTS",
    );
    const enrollment = Option.flatMap(configured, DecodeEnrollments);

    const enrolled = (owner: ClaimOwner, projectId: ProjectId) => {
      const key = `${owner.workflow}@${owner.version}`;
      return Option.isSome(enrollment) &&
        Object.hasOwn(enrollment.value, key) &&
        enrollment.value[key]?.includes(projectId)
        ? Effect.void
        : Effect.fail(new IterationStepError({ reason: "not_enrolled" }));
    };
    const authorizeAgent: IterationSteps["Service"]["authorizeAgent"] = Effect.fn(
      "IterationSteps.authorizeAgent",
    )(
      function* (owner, projectId, path, branch) {
        yield* enrolled(owner, projectId);
        const receipt = yield* proposals.ownedIteration(projectId, owner);
        if (receipt?.outcome !== "claimed") return yield* noClaim;
        const claim = yield* proposals.getClaim({ projectId, proposal: receipt }, owner);
        if (claim === null) return yield* noClaim;
        const target = yield* workspace.target({
          projectId,
          runId: owner.runId,
          baseRevision: claim.baseRevision,
        });
        if (target.path !== path || (branch !== undefined && target.branch !== branch))
          return yield* noClaim;
      },
      Effect.mapError(() => noClaim),
    );
    return IterationSteps.of({
      authorizeAgent,
      forRun: (owner) => {
        const errorAsUnavailable = () => unavailable;
        const boundProof = (proof: VerificationRecord, input: typeof ClaimKey.Type, base: string) =>
          proof.runId === owner.runId &&
          proof.projectId === input.projectId &&
          proof.proposalId === input.proposal.id &&
          proof.proposalRevision === input.proposal.revision &&
          proof.baseRevision === base;

        const active = Effect.fn("IterationSteps.active")(function* (input: typeof ClaimKey.Type) {
          yield* enrolled(owner, input.projectId);
          const result = yield* proposals
            .getClaim(input, owner)
            .pipe(Effect.mapError(errorAsUnavailable));
          if (result === null) return yield* noClaim;
          return {
            projectId: input.projectId,
            runId: owner.runId,
            baseRevision: result.baseRevision,
          };
        });
        const owned = Effect.fn("IterationSteps.owned")(function* (input: typeof ClaimKey.Type) {
          const receipt = yield* proposals
            .ownedIteration(input.projectId, owner)
            .pipe(Effect.mapError(errorAsUnavailable));
          if (
            receipt === null ||
            receipt.id !== input.proposal.id ||
            receipt.revision !== input.proposal.revision
          )
            return yield* noClaim;
          return {
            projectId: input.projectId,
            runId: owner.runId,
            baseRevision: receipt.baseRevision,
          };
        });
        return {
          claimNextAccepted: Effect.fn("IterationSteps.claimNextAccepted")(function* (raw) {
            const input = yield* decode(ClaimRequest, raw);
            yield* enrolled(owner, input.projectId);
            const baseRevision = yield* workspace.base(input.projectId);
            return yield* proposals.claimNextAccepted({ ...input, baseRevision }, owner);
          }),
          getClaim: Effect.fn("IterationSteps.getClaim")(function* (raw) {
            const input = yield* decode(ClaimKey, raw);
            yield* enrolled(owner, input.projectId);
            yield* workspace.base(input.projectId);
            return yield* proposals.getClaim(input, owner);
          }),
          ownedClaim: Effect.fn("IterationSteps.ownedClaim")(function* (raw) {
            return yield* proposals.ownedIteration(yield* decode(ProjectId, raw), owner);
          }),
          finishClaim: Effect.fn("IterationSteps.finishClaim")(function* (raw) {
            const input = yield* decode(FinishRequest, raw);
            if (input.outcome === "kept") {
              const receipt = yield* proposals.ownedIteration(input.projectId, owner);
              if (receipt?.outcome === "kept") return yield* proposals.finishClaim(input, owner);
              const key = yield* active(input);
              const proof = input.verificationRecord;
              const current = yield* workspace.inspect(key, proof?.final?.recipe);
              if (
                proof?.candidate.outcome !== "passed" ||
                proof.final?.outcome !== "passed" ||
                proof.audit !== "approve" ||
                input.finalHead !== current.revision.head ||
                input.candidateHead !== proof.candidate.before?.head ||
                !boundProof(proof.candidate, input, key.baseRevision) ||
                !boundProof(proof.final, input, key.baseRevision) ||
                proof.candidate.tree !== current.tree ||
                proof.final.tree !== current.tree ||
                proof.candidate.recipe !== proof.final.recipe ||
                proof.candidate.after?.checkInputsFingerprint !==
                  proof.final.after?.checkInputsFingerprint ||
                proof.candidate.environmentId !== proof.final.environmentId ||
                proof.final.environmentId !== (yield* getEnvironmentId) ||
                !isSameRevision(proof.final.after, current.revision)
              )
                return yield* noClaim;
            }
            yield* proposals.finishClaim(input, owner);
          }),
          selectLessonRefs: Effect.fn("IterationSteps.selectLessonRefs")(function* (raw) {
            const input = yield* decode(Query, raw);
            yield* enrolled(owner, input.projectId);
            return yield* lessons
              .selectLessonRefs(input.projectId, input.query)
              .pipe(Effect.mapError(errorAsUnavailable));
          }),
          recordLesson: Effect.fn("IterationSteps.recordLesson")(function* (raw) {
            const input = yield* decode(RecordLesson, raw);
            yield* enrolled(owner, input.projectId);
            return yield* lessons
              .recordLesson(input, owner)
              .pipe(Effect.mapError(errorAsUnavailable));
          }),
          prepare: Effect.fn("IterationSteps.prepare")(function* (raw) {
            return yield* workspace.prepare(yield* active(yield* decode(ClaimKey, raw)));
          }),
          stage: Effect.fn("IterationSteps.stage")(function* (raw, recipe) {
            return yield* workspace.stage(yield* active(yield* decode(ClaimKey, raw)), recipe);
          }),
          inspect: Effect.fn("IterationSteps.inspect")(function* (raw, recipe) {
            return yield* workspace.inspect(yield* active(yield* decode(ClaimKey, raw)), recipe);
          }),
          verify: Effect.fn("IterationSteps.verify")(function* (raw) {
            const input = yield* decode(Verify, raw);
            const key = yield* active(input);
            const current = yield* workspace.inspect(key);
            const place = yield* workspace.target(key);
            return yield* verification
              .verify({
                cwd: place.path,
                recipe: input.recipe,
                runId: owner.runId,
                environmentId: yield* getEnvironmentId,
                projectId: input.projectId,
                proposalId: input.proposal.id,
                proposalRevision: input.proposal.revision,
                tree: input.candidate.tree,
                baseRevision: key.baseRevision,
                attempt: input.attempt,
                expected: input.candidate.revision,
              })
              .pipe(
                Effect.mapError(errorAsUnavailable),
                Effect.map((result) =>
                  current.tree === input.candidate.tree
                    ? result
                    : { ...result, outcome: "stale" as const },
                ),
              );
          }),
          finalize: Effect.fn("IterationSteps.finalize")(function* (raw) {
            const input = yield* decode(Keep, raw);
            const key = yield* active(input);
            const verified = input.verification.after;
            if (
              !boundProof(input.verification, input, key.baseRevision) ||
              input.verification.outcome !== "passed" ||
              input.verification.environmentId !== (yield* getEnvironmentId) ||
              input.verification.tree !== input.candidate.tree ||
              verified === null ||
              !isExpectedRevision(input.candidate.revision, verified)
            )
              return yield* noClaim;
            return yield* workspace.finalize(
              {
                ...key,
                candidate: { ...input.candidate, revision: verified },
                verificationId: input.verification.id,
              },
              input.verification.recipe,
            );
          }),
          rollback: Effect.fn("IterationSteps.rollback")(function* (raw, keep) {
            const key = yield* owned(yield* decode(ClaimKey, raw));
            if (keep === undefined) return yield* workspace.rollback(key);
            const { candidate, verification } = yield* decode(Keep, { ...raw, ...keep });
            yield* workspace.rollback({ ...key, candidate, verificationId: verification.id });
          }),
        } satisfies Calls;
      },
    });
  }),
);
