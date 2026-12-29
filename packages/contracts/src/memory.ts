import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, RunId, ThreadId } from "./baseSchemas.ts";
import { EnvironmentProfileId } from "./environmentProfile.ts";

export const MemoryId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u),
).pipe(Schema.brand("MemoryId"));
export type MemoryId = typeof MemoryId.Type;

export const MemoryScope = Schema.Literals(["global", "project"]);
export type MemoryScope = typeof MemoryScope.Type;
export const MemoryKind = Schema.Literals([
  "preference",
  "lesson",
  "decision",
  "convention",
  "pattern",
]);
export type MemoryKind = typeof MemoryKind.Type;
export const MemoryStatus = Schema.Literals(["active", "archived"]);
export type MemoryStatus = typeof MemoryStatus.Type;
export const MemoryConfidence = Schema.Literals(["low", "medium", "high"]);
export type MemoryConfidence = typeof MemoryConfidence.Type;
export const MemorySourceKind = Schema.Literals(["user", "cli", "mcp", "workflow"]);
export type MemorySourceKind = typeof MemorySourceKind.Type;
export const MemoryRecallMode = Schema.Literals(["off", "project-only", "project-and-global"]);
export type MemoryRecallMode = typeof MemoryRecallMode.Type;
export const MemoryRecallScope = MemoryRecallMode.pick(["project-only", "project-and-global"]);
export type MemoryRecallScope = typeof MemoryRecallScope.Type;

const projectId = ProjectId.check(Schema.isMaxLength(200));
const globalTarget = Schema.Struct({
  scope: Schema.Literal("global"),
  projectId: Schema.optionalKey(Schema.Never),
});
const projectTarget = Schema.Struct({ scope: Schema.Literal("project"), projectId });
const MemoryTarget = Schema.Union([globalTarget, projectTarget]);
export type MemoryTarget = typeof MemoryTarget.Type;

const boundedText = (scalars: number, bytes: number, minimum = 1) =>
  Schema.String.check(
    Schema.makeFilter(
      (text) => {
        const length = Array.from(text).length;
        return (
          !/[\uD800-\uDFFF]/u.test(text) &&
          length >= minimum &&
          length <= scalars &&
          new TextEncoder().encode(text).length <= bytes
        );
      },
      { expected: "bounded Unicode text" },
    ),
  );
const title = boundedText(120, 360);
const content = boundedText(1_200, 3_600);
const topics = Schema.Array(boundedText(32, 96)).check(Schema.isMaxLength(8));
const wireText = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const inputTitle = wireText(720);
const inputContent = wireText(7_200);
const inputTopic = wireText(192);
const inputTopics = Schema.Array(inputTopic).check(Schema.isMaxLength(8));
const revision = NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const recordRevision = revision.check(Schema.isGreaterThan(0));
const timestamp = Schema.String.check(Schema.isMaxLength(40));
const source = Schema.Struct({
  kind: MemorySourceKind,
  projectId: Schema.optionalKey(projectId),
  threadId: Schema.optionalKey(ThreadId.check(Schema.isMaxLength(200))),
  workflowRunId: Schema.optionalKey(RunId.check(Schema.isMaxLength(200))),
});

const summaryFields = {
  id: MemoryId,
  title,
  kind: MemoryKind,
  topics,
  status: MemoryStatus,
  pinned: Schema.Boolean,
  confidence: MemoryConfidence,
  revision: recordRevision,
  createdAt: timestamp,
  updatedAt: timestamp,
};

const summary = Schema.Struct({ ...summaryFields, excerpt: boundedText(160, 480, 0) });
export const MemorySummary = Schema.Union([
  Schema.Struct({ ...globalTarget.fields, ...summary.fields }),
  Schema.Struct({ ...projectTarget.fields, ...summary.fields }),
]);
export type MemorySummary = typeof MemorySummary.Type;

const detail = Schema.Struct({
  ...summaryFields,
  content,
  source,
  lineageId: MemoryId,
  supersedesId: Schema.NullOr(MemoryId),
  consolidatedFromIds: Schema.optionalKey(Schema.Array(MemoryId).check(Schema.isMaxLength(24))),
  consolidatedIntoId: Schema.optionalKey(Schema.NullOr(MemoryId)),
});
export const MemoryDetail = Schema.Union([
  Schema.Struct({ ...globalTarget.fields, ...detail.fields }),
  Schema.Struct({ ...projectTarget.fields, ...detail.fields }),
]);
export type MemoryDetail = typeof MemoryDetail.Type;

const filters = Schema.Struct({
  kind: Schema.optionalKey(MemoryKind),
  status: Schema.optionalKey(MemoryStatus),
  topic: Schema.optionalKey(inputTopic),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  cursor: Schema.optionalKey(wireText(512)),
  profile: Schema.optionalKey(EnvironmentProfileId),
});
export const MemoryListInput = Schema.Union([
  Schema.Struct({ ...globalTarget.fields, ...filters.fields }),
  Schema.Struct({ ...projectTarget.fields, ...filters.fields }),
]);
export type MemoryListInput = typeof MemoryListInput.Type;

const search = filters.mapFields((fields) => ({ ...fields, query: wireText(960) }));
export const MemorySearchInput = Schema.Union([
  Schema.Struct({ ...globalTarget.fields, ...search.fields }),
  Schema.Struct({ ...projectTarget.fields, ...search.fields }),
]);
export type MemorySearchInput = typeof MemorySearchInput.Type;

export const MemoryListResult = Schema.Struct({
  memories: Schema.Array(MemorySummary).check(Schema.isMaxLength(50)),
  nextCursor: Schema.NullOr(wireText(512)),
});
export type MemoryListResult = typeof MemoryListResult.Type;
export const MemorySearchResult = MemoryListResult.mapFields((fields) => ({
  ...fields,
  approximate: Schema.Boolean,
}));
export type MemorySearchResult = typeof MemorySearchResult.Type;

export const MemoryGetInput = Schema.Struct({
  id: MemoryId,
  profile: Schema.optionalKey(EnvironmentProfileId),
});
export type MemoryGetInput = typeof MemoryGetInput.Type;
const versionedId = MemoryGetInput.mapFields((fields) => ({
  ...fields,
  expectedRevision: recordRevision,
}));
export const MemoryArchiveInput = versionedId;
export type MemoryArchiveInput = typeof MemoryArchiveInput.Type;
export const MemoryRestoreInput = versionedId;
export type MemoryRestoreInput = typeof MemoryRestoreInput.Type;

const saveFields = Schema.Struct({
  title: inputTitle,
  content: inputContent,
  kind: MemoryKind,
  topics: Schema.optionalKey(inputTopics),
  pinned: Schema.optionalKey(Schema.Boolean),
  confidence: Schema.optionalKey(MemoryConfidence),
  supersedes: Schema.optionalKey(versionedId),
  profile: Schema.optionalKey(EnvironmentProfileId),
});
export const MemorySaveInput = Schema.Union([
  Schema.Struct({ ...globalTarget.fields, ...saveFields.fields }),
  Schema.Struct({ ...projectTarget.fields, ...saveFields.fields }),
]);
export type MemorySaveInput = typeof MemorySaveInput.Type;
export const MemorySaveResult = Schema.Struct({
  memory: MemoryDetail,
  outcome: Schema.Literals(["created", "duplicate"]),
});
export type MemorySaveResult = typeof MemorySaveResult.Type;

export const MemoryUpdateInput = versionedId.mapFields((fields) => ({
  ...fields,
  patch: Schema.Struct({
    title: Schema.optionalKey(inputTitle),
    content: Schema.optionalKey(inputContent),
    kind: Schema.optionalKey(MemoryKind),
    topics: Schema.optionalKey(inputTopics),
    pinned: Schema.optionalKey(Schema.Boolean),
    confidence: Schema.optionalKey(MemoryConfidence),
  }),
}));
export type MemoryUpdateInput = typeof MemoryUpdateInput.Type;

const memoryRevisionRef = Schema.Struct({
  id: MemoryId,
  revision: recordRevision,
});

export const MemoryConsolidateCluster = Schema.Struct({
  kind: MemoryKind,
  sourceIds: Schema.Array(MemoryId).check(Schema.isMaxLength(20)),
  sourceRevisions: Schema.Array(memoryRevisionRef).check(Schema.isMaxLength(20)),
  mergedTitle: title,
  mergedContent: content,
  topics,
  consolidatedId: Schema.NullOr(MemoryId),
});
export type MemoryConsolidateCluster = typeof MemoryConsolidateCluster.Type;

export const MemoryConsolidateInput = Schema.Union([
  Schema.Struct({
    ...globalTarget.fields,
    dryRun: Schema.optionalKey(Schema.Boolean),
    kind: Schema.optionalKey(MemoryKind),
    expectedSources: Schema.optionalKey(
      Schema.Array(memoryRevisionRef).check(Schema.isMaxLength(200)),
    ),
    profile: Schema.optionalKey(EnvironmentProfileId),
  }),
  Schema.Struct({
    ...projectTarget.fields,
    dryRun: Schema.optionalKey(Schema.Boolean),
    kind: Schema.optionalKey(MemoryKind),
    expectedSources: Schema.optionalKey(
      Schema.Array(memoryRevisionRef).check(Schema.isMaxLength(200)),
    ),
    profile: Schema.optionalKey(EnvironmentProfileId),
  }),
]);
export type MemoryConsolidateInput = typeof MemoryConsolidateInput.Type;

export const MemoryConsolidateResult = Schema.Struct({
  dryRun: Schema.Boolean,
  archivedCount: NonNegativeInt,
  createdCount: NonNegativeInt,
  clusters: Schema.Array(MemoryConsolidateCluster).check(Schema.isMaxLength(50)),
});
export type MemoryConsolidateResult = typeof MemoryConsolidateResult.Type;

const environmentPolicyFields = {
  agentsEnabled: Schema.Boolean,
  strictProjectIsolation: Schema.Boolean,
};
const projectPolicyFields = { recallMode: MemoryRecallMode, allowAgentWrites: Schema.Boolean };
export const MemoryPolicy = Schema.Struct({
  environment: Schema.Struct({ ...environmentPolicyFields, revision }),
  project: Schema.NullOr(Schema.Struct({ projectId, ...projectPolicyFields, revision })),
  effectiveRecallMode: MemoryRecallMode,
});
export type MemoryPolicy = typeof MemoryPolicy.Type;

const environmentPolicyTarget = Schema.Struct({
  scope: Schema.Literal("environment"),
  projectId: Schema.optionalKey(Schema.Never),
});
export const MemoryGetPolicyInput = Schema.Union([environmentPolicyTarget, projectTarget]);
export type MemoryGetPolicyInput = typeof MemoryGetPolicyInput.Type;
export const MemorySetPolicyInput = Schema.Union([
  Schema.Struct({
    ...environmentPolicyTarget.fields,
    expectedRevision: revision,
    patch: Schema.Struct({
      agentsEnabled: Schema.optionalKey(Schema.Boolean),
      strictProjectIsolation: Schema.optionalKey(Schema.Boolean),
    }),
  }),
  Schema.Struct({
    ...projectTarget.fields,
    expectedRevision: revision,
    patch: Schema.Struct({
      recallMode: Schema.optionalKey(MemoryRecallMode),
      allowAgentWrites: Schema.optionalKey(Schema.Boolean),
    }),
  }),
]);
export type MemorySetPolicyInput = typeof MemorySetPolicyInput.Type;

const messages = {
  invalid_input: "The memory request is invalid.",
  sensitive_content: "Remove the credential value and retry.",
  denied: "This caller cannot perform that memory operation.",
  not_found: "The memory or project was not found.",
  revision_conflict: "The memory or policy changed. Refresh and retry.",
  replacement_active: "This scope already has an active replacement or duplicate.",
  unavailable: "The memory bank could not be read or changed.",
} as const;

export class MemoryRpcError extends Schema.TaggedError<
  MemoryRpcError,
  { readonly brand: unique symbol }
>()("MemoryRpcError", {
  reason: Schema.Literals(Object.keys(messages) as Array<keyof typeof messages>),
}) {
  override get message(): string {
    return messages[this.reason];
  }
}
