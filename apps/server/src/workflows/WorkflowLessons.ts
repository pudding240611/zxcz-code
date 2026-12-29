import {
  DEFAULT_ENVIRONMENT_PROFILE,
  type EnvironmentProfileId,
  MemoryId,
  MemoryRecallMode,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as CrossProjectMemory from "../memory/CrossProjectMemory.ts";
import { hasSensitiveMemoryContent, redactSensitiveExcerpt } from "../memory/MemoryContent.ts";
import { ClaimKey, type ClaimOwner } from "../proposals/iterationClaim.ts";
import * as OptimizationProposals from "../proposals/OptimizationProposals.ts";

export const LessonRefs = Schema.Struct({
  memoryIds: Schema.Array(MemoryId).check(Schema.isMaxLength(5)),
  count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  effectiveRecallMode: MemoryRecallMode,
});

const rules = {
  "verification-failed": "Require passing revision-bound checks before keeping a candidate.",
  "revision-drift": "Recheck the candidate revision after verification and independent audit.",
  "audit-rejected": "Resolve independent audit blockers before committing a candidate.",
} as const;

export const RecordLesson = Schema.Struct({
  ...ClaimKey.fields,
  category: Schema.Literals([
    "verification-failed",
    "revision-drift",
    "audit-rejected",
    "operational",
  ]),
  failedCheckKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1600))),
});
export const LessonObservation = Schema.NullOr(
  Schema.Struct({
    distinctDays: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    promotedProposalId: Schema.NullOr(Schema.String),
  }),
);

export class WorkflowLessonError extends Schema.TaggedError<WorkflowLessonError>()(
  "WorkflowLessonError",
  { reason: Schema.Literals(["invalid_observation", "storage_error"]) },
) {}

const isWorkflowLessonError = Schema.is(WorkflowLessonError);

export class WorkflowLessons extends Context.Service<
  WorkflowLessons,
  {
    readonly selectLessonRefs: (
      projectId: ProjectId,
      query: string,
    ) => Effect.Effect<typeof LessonRefs.Type, CrossProjectMemory.MemoryError>;
    readonly recordLesson: (
      input: typeof RecordLesson.Type,
      owner: ClaimOwner,
    ) => Effect.Effect<typeof LessonObservation.Type, WorkflowLessonError>;
  }
>()("t3/workflows/WorkflowLessons") {}

export const layer = Layer.effect(
  WorkflowLessons,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const memory = yield* CrossProjectMemory.CrossProjectMemory;
    const proposals = yield* OptimizationProposals.OptimizationProposals;

    const recordLesson: WorkflowLessons["Service"]["recordLesson"] = Effect.fn(
      "WorkflowLessons.recordLesson",
    )(
      function* ({ projectId, proposal, category, failedCheckKey, detail }, owner) {
        if (category === "operational") return null;
        const owned = yield* proposals.ownedIteration(projectId, owner);
        if (
          owned === null ||
          owned.id !== proposal.id ||
          owned.revision !== proposal.revision ||
          (owned.outcome !== "reverted" && owned.outcome !== "needs_attention")
        ) {
          return yield* new WorkflowLessonError({ reason: "invalid_observation" });
        }

        const normalizedCheck = failedCheckKey
          ?.trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/gu, "-")
          .replace(/^-+|-+$/gu, "")
          .slice(0, 80);
        const classKey = normalizedCheck ? `${category}:${normalizedCheck}` : category;
        const at = DateTime.formatIso(yield* DateTime.now);
        const reportingDay = at.slice(0, 10);
        const observationId = owner.runId;
        const ruleSummary = rules[category];
        const lessonTitle = normalizedCheck
          ? `${ruleSummary} (${normalizedCheck.slice(0, Math.max(1, 120 - ruleSummary.length - 3))})`
          : ruleSummary;
        const evidenceRef = `workflow-run/${encodeURIComponent(owner.runId)}`;
        const profile = yield* Object.hasOwn(memory, "resolveProfile") &&
        memory.resolveProfile !== undefined
          ? memory.resolveProfile({ projectId })
          : memory.currentProfile;
        const repoTag = yield* Object.hasOwn(memory, "resolveRepositoryTopicTag") &&
        memory.resolveRepositoryTopicTag !== undefined
          ? memory.resolveRepositoryTopicTag({ projectId })
          : Effect.succeed<string | undefined>(undefined);
        const matchesRepoScope = (memAlias: "m" | "m2" | "cross_project_memories") =>
          repoTag === undefined
            ? sql`1`
            : sql`(
                NOT EXISTS (
                  SELECT 1 FROM cross_project_memory_topics rt
                  WHERE rt.memory_id = ${sql(`${memAlias}.memory_id`)} AND rt.topic LIKE '__zxcz_repo:%'
                )
                OR EXISTS (
                  SELECT 1 FROM cross_project_memory_topics rt
                  WHERE rt.memory_id = ${sql(`${memAlias}.memory_id`)} AND rt.topic = ${repoTag}
                )
              )`;
        const [existing] = yield* sql<{
          classKey: string;
          profile: EnvironmentProfileId | null;
          repoTag: string | null;
        }>`
          SELECT o.class_key AS classKey, m.profile AS profile,
            (SELECT rt.topic FROM cross_project_memory_topics rt
             WHERE rt.memory_id = m.memory_id AND rt.topic LIKE '__zxcz_repo:%' LIMIT 1) AS repoTag
          FROM workflow_lesson_observations o
          LEFT JOIN cross_project_memories m ON m.memory_id = o.memory_id
          WHERE o.project_id = ${projectId} AND o.observation_id = ${observationId}
        `;
        if (existing === undefined) {
          const policy = yield* memory.getPolicy({ scope: "project", projectId });
          if (policy.project?.allowAgentWrites !== true) return null;
          const [projectRow] = yield* sql<{ archivedAt: string | null }>`
            SELECT archived_at AS archivedAt FROM projection_projects
            WHERE project_id = ${projectId} AND deleted_at IS NULL
          `;
          if (projectRow === undefined || projectRow.archivedAt !== null) return null;

          const [activeMemory] = yield* sql<{ memoryId: MemoryId }>`
            SELECT o.memory_id AS memoryId
            FROM workflow_lesson_observations o
            JOIN cross_project_memories m ON m.memory_id = o.memory_id
            WHERE o.project_id = ${projectId} AND o.class_key = ${classKey}
              AND m.profile = ${profile} AND m.status = 'active'
              AND ${matchesRepoScope("m")}
            ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1
          `;
          let memoryId: MemoryId | null = activeMemory?.memoryId ?? null;
          if (memoryId === null) {
            const redactedDetail =
              detail === undefined ? "" : redactSensitiveExcerpt(detail, 400).trim();
            const safeDetail =
              redactedDetail !== "" && !hasSensitiveMemoryContent(redactedDetail)
                ? redactedDetail
                : "";
            const content = [
              ruleSummary,
              normalizedCheck ? `Check: ${normalizedCheck}` : undefined,
              safeDetail ? `Detail: ${safeDetail}` : undefined,
              `Observation: ${evidenceRef}`,
            ]
              .filter((part): part is string => part !== undefined)
              .join("\n");
            memoryId = yield* memory.saveWorkflowLesson(projectId, {
              runId: owner.runId,
              observationId,
              title: lessonTitle,
              content,
              profile,
            });
            if (memoryId === null) return null;
          }
          yield* sql`
          INSERT INTO workflow_lesson_observations
            (project_id, class_key, observation_id, reporting_day, memory_id, run_id,
             proposal_id, proposal_revision, outcome, rule_summary, evidence_ref, created_at)
          VALUES (${projectId}, ${classKey}, ${observationId}, ${reportingDay}, ${memoryId},
                  ${owner.runId}, ${proposal.id}, ${proposal.revision}, ${owned.outcome},
                  ${lessonTitle}, ${evidenceRef}, ${at})
        `;
        } else if (
          existing.classKey !== classKey ||
          existing.profile !== profile ||
          (repoTag !== undefined && existing.repoTag !== null && existing.repoTag !== repoTag)
        ) {
          return yield* new WorkflowLessonError({ reason: "invalid_observation" });
        }

        const legacyExternalId = `lesson-promotion/v1/${classKey}`;
        const legacyCyclePrefix = `${legacyExternalId}/cycle-`;
        const repoSegment =
          repoTag === undefined ? undefined : repoTag.slice("__zxcz_repo:".length);
        const scopedExternalId =
          repoSegment === undefined
            ? `lesson-promotion/v1/${profile}/${classKey}`
            : `lesson-promotion/v1/${profile}/${repoSegment}/${classKey}`;
        const scopedCyclePrefix = `${scopedExternalId}/cycle-`;
        const legacyOccupiedByOther =
          profile === DEFAULT_ENVIRONMENT_PROFILE &&
          repoSegment === undefined &&
          (yield* sql`
            SELECT 1
            FROM optimization_proposal_provenance prov
            WHERE prov.project_id = ${projectId}
              AND prov.source_kind = 'workflow'
              AND (
                prov.external_id = ${legacyExternalId}
                OR substr(prov.external_id, 1, ${legacyCyclePrefix.length}) = ${legacyCyclePrefix}
              )
              AND (
                EXISTS (
                  SELECT 1
                  FROM workflow_lesson_observations o
                  JOIN cross_project_memories m ON m.memory_id = o.memory_id
                  WHERE o.project_id = prov.project_id
                    AND o.promoted_proposal_id = prov.proposal_id
                    AND m.profile <> ${DEFAULT_ENVIRONMENT_PROFILE}
                )
                OR NOT EXISTS (
                  SELECT 1
                  FROM workflow_lesson_observations o
                  JOIN cross_project_memories m ON m.memory_id = o.memory_id
                  WHERE o.project_id = prov.project_id
                    AND o.promoted_proposal_id = prov.proposal_id
                    AND m.profile = ${DEFAULT_ENVIRONMENT_PROFILE}
                )
              )
            LIMIT 1
          `).length > 0;
        const submitExternalId =
          profile === DEFAULT_ENVIRONMENT_PROFILE &&
          repoSegment === undefined &&
          !legacyOccupiedByOther
            ? legacyExternalId
            : scopedExternalId;
        const profileLine =
          profile === DEFAULT_ENVIRONMENT_PROFILE &&
          repoSegment === undefined &&
          !legacyOccupiedByOther
            ? ""
            : `\nProfile: ${profile}`;
        const matchesPromotion = (provAlias: "prov" | "prov2") =>
          profile === DEFAULT_ENVIRONMENT_PROFILE && repoSegment === undefined
            ? sql`(
                ${sql(`${provAlias}.external_id`)} = ${scopedExternalId}
                OR substr(${sql(`${provAlias}.external_id`)}, 1, ${scopedCyclePrefix.length}) = ${scopedCyclePrefix}
                OR (
                  (
                    ${sql(`${provAlias}.external_id`)} = ${legacyExternalId}
                    OR substr(${sql(`${provAlias}.external_id`)}, 1, ${legacyCyclePrefix.length}) = ${legacyCyclePrefix}
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM workflow_lesson_observations foreign_obs
                    JOIN cross_project_memories foreign_mem
                      ON foreign_mem.memory_id = foreign_obs.memory_id
                    WHERE foreign_obs.project_id = ${sql(`${provAlias}.project_id`)}
                      AND foreign_obs.promoted_proposal_id = ${sql(`${provAlias}.proposal_id`)}
                      AND foreign_mem.profile <> ${DEFAULT_ENVIRONMENT_PROFILE}
                  )
                )
              )`
            : sql`(
                ${sql(`${provAlias}.external_id`)} = ${scopedExternalId}
                OR substr(${sql(`${provAlias}.external_id`)}, 1, ${scopedCyclePrefix.length}) = ${scopedCyclePrefix}
              )`;

        const [latestPromoted] = yield* sql<{
          proposalId: string;
          disposition: string | null;
          updatedAt: string | null;
          cycleCount: number;
        }>`
          SELECT o.promoted_proposal_id AS proposalId, p.disposition AS disposition, p.updated_at AS updatedAt,
            (SELECT COUNT(DISTINCT o2.promoted_proposal_id)
             FROM workflow_lesson_observations o2
             JOIN cross_project_memories m2 ON m2.memory_id = o2.memory_id
             WHERE o2.project_id = ${projectId} AND o2.class_key = ${classKey}
               AND m2.profile = ${profile}
               AND ${matchesRepoScope("m2")}
               AND o2.promoted_proposal_id IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM optimization_proposal_provenance prov2
                 WHERE prov2.project_id = o2.project_id
                   AND prov2.proposal_id = o2.promoted_proposal_id
                   AND prov2.source_kind = 'workflow'
                   AND ${matchesPromotion("prov2")}
               )) AS cycleCount
          FROM workflow_lesson_observations o
          JOIN cross_project_memories m ON m.memory_id = o.memory_id
          LEFT JOIN optimization_proposals p
            ON p.project_id = o.project_id AND p.proposal_id = o.promoted_proposal_id
          WHERE o.project_id = ${projectId} AND o.class_key = ${classKey}
            AND m.profile = ${profile}
            AND ${matchesRepoScope("m")}
            AND o.promoted_proposal_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM optimization_proposal_provenance prov
              WHERE prov.project_id = o.project_id
                AND prov.proposal_id = o.promoted_proposal_id
                AND prov.source_kind = 'workflow'
                AND ${matchesPromotion("prov")}
            )
          ORDER BY o.created_at DESC, o.rowid DESC LIMIT 1
        `;
        if (latestPromoted === undefined) {
          const [history] = yield* sql<{ distinctDays: number }>`
            SELECT COUNT(DISTINCT o.reporting_day) AS distinctDays
            FROM workflow_lesson_observations o
            JOIN cross_project_memories m ON m.memory_id = o.memory_id
            WHERE o.project_id = ${projectId} AND o.class_key = ${classKey}
              AND m.profile = ${profile}
              AND ${matchesRepoScope("m")}
              AND o.promoted_proposal_id IS NULL
          `;
          if (history === undefined)
            return yield* new WorkflowLessonError({ reason: "storage_error" });
          if (history.distinctDays === 0) return null;
          let promotedProposalId: string | null = null;
          if (history.distinctDays >= 3) {
            const refs = yield* sql<{ ref: string }>`
              SELECT MIN(o.evidence_ref) AS ref
              FROM workflow_lesson_observations o
              JOIN cross_project_memories m ON m.memory_id = o.memory_id
              WHERE o.project_id = ${projectId} AND o.class_key = ${classKey}
                AND m.profile = ${profile}
                AND ${matchesRepoScope("m")}
                AND o.promoted_proposal_id IS NULL
              GROUP BY o.reporting_day ORDER BY o.reporting_day LIMIT 3
            `;
            const promoted = yield* proposals.submit(
              {
                projectId,
                title: lessonTitle,
                body: `This workflow lesson was observed on three distinct UTC reporting days.\nClass: ${classKey}${profileLine}`,
                externalId: submitExternalId,
                evidence: refs.map(({ ref }) => ({ kind: "note" as const, reference: ref })),
              },
              { kind: "workflow", identity: "lesson-promotion/v1" },
            );
            promotedProposalId = promoted.proposal.id;
            yield* sql`
              UPDATE workflow_lesson_observations SET promoted_proposal_id = ${promotedProposalId}
              WHERE project_id = ${projectId} AND class_key = ${classKey} AND promoted_proposal_id IS NULL
                AND memory_id IN (
                  SELECT m.memory_id FROM cross_project_memories m
                  WHERE m.profile = ${profile} AND ${matchesRepoScope("m")}
                )
            `;
          }
          return { distinctDays: history.distinctDays, promotedProposalId };
        }

        if (latestPromoted.disposition !== "dismissed") {
          yield* sql`
            UPDATE workflow_lesson_observations SET promoted_proposal_id = ${latestPromoted.proposalId}
            WHERE project_id = ${projectId} AND class_key = ${classKey} AND promoted_proposal_id IS NULL
              AND memory_id IN (
                SELECT m.memory_id FROM cross_project_memories m
                WHERE m.profile = ${profile} AND ${matchesRepoScope("m")}
              )
          `;
          const [cycleHistory] = yield* sql<{ distinctDays: number }>`
            SELECT COUNT(DISTINCT o.reporting_day) AS distinctDays
            FROM workflow_lesson_observations o
            JOIN cross_project_memories m ON m.memory_id = o.memory_id
            WHERE o.project_id = ${projectId} AND o.class_key = ${classKey}
              AND m.profile = ${profile}
              AND ${matchesRepoScope("m")}
              AND o.promoted_proposal_id = ${latestPromoted.proposalId}
          `;
          return {
            distinctDays: Math.max(1, cycleHistory?.distinctDays ?? 1),
            promotedProposalId: latestPromoted.proposalId,
          };
        }

        const [post] = yield* sql<{ distinctDays: number }>`
          SELECT COUNT(DISTINCT o.reporting_day) AS distinctDays
          FROM workflow_lesson_observations o
          JOIN cross_project_memories m ON m.memory_id = o.memory_id
          WHERE o.project_id = ${projectId} AND o.class_key = ${classKey}
            AND m.profile = ${profile}
            AND ${matchesRepoScope("m")}
            AND o.promoted_proposal_id IS NULL
        `;
        const postDays = post?.distinctDays ?? 0;
        if (postDays === 0) {
          const [prior] = yield* sql<{ distinctDays: number }>`
            SELECT COUNT(DISTINCT o.reporting_day) AS distinctDays
            FROM workflow_lesson_observations o
            JOIN cross_project_memories m ON m.memory_id = o.memory_id
            WHERE o.project_id = ${projectId} AND o.class_key = ${classKey}
              AND m.profile = ${profile}
              AND ${matchesRepoScope("m")}
              AND o.promoted_proposal_id = ${latestPromoted.proposalId}
          `;
          return {
            distinctDays: Math.max(1, prior?.distinctDays ?? 1),
            promotedProposalId: latestPromoted.proposalId,
          };
        }
        if (postDays < 3) {
          return { distinctDays: postDays, promotedProposalId: null };
        }
        const cycle = latestPromoted.cycleCount + 1;
        const refs = yield* sql<{ ref: string }>`
          SELECT MIN(o.evidence_ref) AS ref
          FROM workflow_lesson_observations o
          JOIN cross_project_memories m ON m.memory_id = o.memory_id
          WHERE o.project_id = ${projectId} AND o.class_key = ${classKey}
            AND m.profile = ${profile}
            AND ${matchesRepoScope("m")}
            AND o.promoted_proposal_id IS NULL
          GROUP BY o.reporting_day ORDER BY o.reporting_day LIMIT 3
        `;
        const promoted = yield* proposals.submit(
          {
            projectId,
            title: lessonTitle,
            body: `This workflow lesson recurred on three distinct UTC reporting days after a prior promotion was dismissed (cycle ${cycle}).\nClass: ${classKey}${profileLine}`,
            externalId: `${submitExternalId}/cycle-${cycle}`,
            evidence: refs.map(({ ref }) => ({ kind: "note" as const, reference: ref })),
          },
          { kind: "workflow", identity: "lesson-promotion/v1" },
        );
        yield* sql`
          UPDATE workflow_lesson_observations SET promoted_proposal_id = ${promoted.proposal.id}
          WHERE project_id = ${projectId} AND class_key = ${classKey}
            AND promoted_proposal_id IS NULL
            AND memory_id IN (
              SELECT m.memory_id FROM cross_project_memories m
              WHERE m.profile = ${profile} AND ${matchesRepoScope("m")}
            )
        `;
        return { distinctDays: postDays, promotedProposalId: promoted.proposal.id };
      },
      sql.withTransaction,
      Effect.mapError((error) =>
        isWorkflowLessonError(error) ? error : new WorkflowLessonError({ reason: "storage_error" }),
      ),
    );

    return WorkflowLessons.of({ selectLessonRefs: memory.selectLessonRefs, recordLesson });
  }),
);
