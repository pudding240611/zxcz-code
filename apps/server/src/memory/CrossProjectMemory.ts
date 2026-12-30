import {
  DEFAULT_ENVIRONMENT_PROFILE,
  type EnvironmentProfileId,
  MemoryId,
  MemoryRpcError,
  normalizeRepositoryIdentity,
  type ProviderDriverKind,
  readProjectProfileOverride,
  resolveProviderInstanceDriver,
  type ServerSettings as ServerSettingsContract,
  type MemoryArchiveInput,
  type MemoryConfidence,
  type MemoryConsolidateCluster,
  type MemoryConsolidateInput,
  type MemoryConsolidateResult,
  type MemoryDetail,
  type MemoryGetInput,
  type MemoryGetPolicyInput,
  type MemoryKind,
  type MemoryListInput,
  type MemoryListResult,
  type MemoryPolicy,
  type MemoryRecallMode,
  type MemoryRestoreInput,
  type MemorySaveInput,
  type MemorySaveResult,
  type MemorySearchInput,
  type MemorySearchResult,
  type MemorySetPolicyInput,
  type MemorySourceKind,
  type MemoryStatus,
  type MemorySummary,
  type MemoryTarget,
  type MemoryUpdateInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { AuthorizedMemoryRun, PrivateMemoryThreadError } from "./PrivateMemoryThreads.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import {
  hasSensitiveMemoryContent,
  indexMemoryTerms,
  memoryExcerpt,
  memoryQueryTerms,
  normalizeMemoryTopic,
  prepareMemoryContent,
  renderMemoryDigest,
  utf8,
} from "./MemoryContent.ts";

type RecallAuthority = {
  readonly projectId: ProjectId;
  readonly recallMode: Exclude<MemoryRecallMode, "off">;
  readonly profile?: EnvironmentProfileId;
  readonly repositoryIdentity?: string;
  readonly providerDriver?: ProviderDriverKind;
};

export interface MemoryProfileScopeOptions {
  readonly profile?: EnvironmentProfileId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly repositoryIdentity?: string | undefined;
  readonly providerDriver?: ProviderDriverKind | undefined;
}

export class MemoryError extends Schema.TaggedError<
  MemoryError,
  { readonly brand: unique symbol }
>()("MemoryError", {
  reason: MemoryRpcError.fields.reason,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.toRpcError().message;
  }

  toRpcError() {
    return new MemoryRpcError({ reason: this.reason });
  }
}

export class CrossProjectMemory extends Context.Service<
  CrossProjectMemory,
  {
    readonly save: (
      input: MemorySaveInput,
      source: Extract<MemorySourceKind, "user" | "cli">,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<MemorySaveResult, MemoryError>;
    readonly saveForAgent: (
      projectId: ProjectId,
      threadId: ThreadId,
      input: Pick<MemorySaveInput, "kind" | "title" | "content">,
      authorize: Effect.Effect<AuthorizedMemoryRun, PrivateMemoryThreadError>,
    ) => Effect.Effect<MemorySaveResult, MemoryError>;
    readonly saveWorkflowLesson: (
      projectId: ProjectId,
      input: {
        readonly runId: string;
        readonly observationId: string;
        readonly title: string;
        readonly content: string;
        readonly profile?: EnvironmentProfileId;
      },
    ) => Effect.Effect<MemoryId | null, MemoryError>;
    readonly selectLessonRefs: (
      projectId: ProjectId,
      query: string,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<
      {
        readonly memoryIds: ReadonlyArray<MemoryId>;
        readonly count: number;
        readonly effectiveRecallMode: MemoryRecallMode;
      },
      MemoryError
    >;
    readonly forgetForAgent: (
      projectId: ProjectId,
      threadId: ThreadId,
      input: MemoryArchiveInput,
      authorize: Effect.Effect<AuthorizedMemoryRun, PrivateMemoryThreadError>,
    ) => Effect.Effect<void, MemoryError>;
    readonly searchForAgent: (
      authority: RecallAuthority,
      query: string,
    ) => Effect.Effect<
      ReadonlyArray<
        Pick<MemorySummary, "id" | "scope" | "kind" | "title" | "excerpt" | "revision">
      >,
      MemoryError
    >;
    readonly list: (
      input: MemoryListInput,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<MemoryListResult, MemoryError>;
    readonly search: (
      input: MemorySearchInput,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<MemorySearchResult, MemoryError>;
    readonly get: (
      input: MemoryGetInput,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<MemoryDetail, MemoryError>;
    readonly update: (
      input: MemoryUpdateInput,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<MemoryDetail, MemoryError>;
    readonly archive: (
      input: MemoryArchiveInput,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<MemoryDetail, MemoryError>;
    readonly restore: (
      input: MemoryRestoreInput,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<MemoryDetail, MemoryError>;
    readonly consolidate: (
      input: MemoryConsolidateInput,
      actor: Extract<MemorySourceKind, "user" | "cli">,
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<MemoryConsolidateResult, MemoryError>;
    readonly getPolicy: (input: MemoryGetPolicyInput) => Effect.Effect<MemoryPolicy, MemoryError>;
    readonly setPolicy: (input: MemorySetPolicyInput) => Effect.Effect<MemoryPolicy, MemoryError>;
    readonly buildPromptDigest: (
      authority: RecallAuthority,
      input: { readonly query: string; readonly byteBudget: number },
    ) => Effect.Effect<{ readonly text: string; readonly bytes: number }, MemoryError>;
    readonly resolveProfile: (
      options?: MemoryProfileScopeOptions,
    ) => Effect.Effect<EnvironmentProfileId, MemoryError>;
    readonly resolveRepositoryIdentity?: (
      options?: Pick<MemoryProfileScopeOptions, "projectId" | "repositoryIdentity">,
    ) => Effect.Effect<string | undefined, MemoryError>;
    readonly resolveRepositoryTopicTag?: (
      options?: Pick<MemoryProfileScopeOptions, "projectId" | "repositoryIdentity">,
    ) => Effect.Effect<string | undefined, MemoryError>;
    readonly currentProfile: Effect.Effect<EnvironmentProfileId, MemoryError>;
  }
>()("t3/memory/CrossProjectMemory") {}

type MemoryRow = Omit<MemoryDetail, "scope" | "projectId" | "topics" | "pinned" | "source"> & {
  readonly projectId: ProjectId | null;
  readonly topicsJson: string;
  readonly pinned: 0 | 1;
  readonly approximate?: number;
  readonly sourceKind: MemorySourceKind;
  readonly sourceProjectId: ProjectId | null;
  readonly fingerprint: string;
};

const rowTarget = (projectId: ProjectId | null): MemoryTarget =>
  projectId === null ? { scope: "global" } : { scope: "project", projectId };
const scopeKey = (target: MemoryTarget) =>
  target.scope === "global" ? "G" : `P:${target.projectId}`;
const parseTopics = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const REPOSITORY_IDENTITY_TOPIC_PREFIX = "__zxcz_repo:";
const isInternalRepositoryTopic = (topic: string) =>
  topic.startsWith(REPOSITORY_IDENTITY_TOPIC_PREFIX);
const extractRepositoryTopic = (topicsJson: string): string | undefined =>
  parseTopics(topicsJson).find(isInternalRepositoryTopic);

const rowDetail = ({
  projectId,
  sourceKind,
  sourceProjectId,
  fingerprint: _fingerprint,
  approximate: _approximate,
  pinned,
  topicsJson,
  ...fields
}: MemoryRow): MemoryDetail => ({
  ...fields,
  ...rowTarget(projectId),
  pinned: pinned === 1,
  topics: parseTopics(topicsJson).filter((topic) => !isInternalRepositoryTopic(topic)),
  source: {
    kind: sourceKind,
    ...(sourceProjectId === null ? {} : { projectId: sourceProjectId }),
  },
});
function* digestRows(project: readonly MemoryRow[], global: readonly MemoryRow[]) {
  for (const row of [...project, ...global]) yield rowDetail(row);
}
const rowSummary = ({
  content,
  source: _source,
  lineageId: _lineageId,
  supersedesId: _supersedesId,
  ...fields
}: MemoryDetail): MemorySummary => ({ ...fields, excerpt: memoryExcerpt(content) });

const mapStorage = <A, R>(effect: Effect.Effect<A, MemoryError | SqlError.SqlError, R>) =>
  effect.pipe(
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(new MemoryError({ reason: "unavailable", cause })),
    }),
  );

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const candidateLimit = 256;
const emptyDigest = { text: "", bytes: 0 };

const takeCleanRows = <T extends { readonly title: string; readonly content: string }>(
  rows: Iterable<T>,
  limit: number,
): T[] => {
  const clean: T[] = [];
  for (const row of rows) {
    if (!hasSensitiveMemoryContent(row.title) && !hasSensitiveMemoryContent(row.content)) {
      clean.push(row);
      if (clean.length >= limit) break;
    }
  }
  return clean;
};

const cursorFields = Schema.Struct({
  id: MemoryId,
  pinned: Schema.Literals([0, 1]),
  updatedAt: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u)),
});
const cursorJson = Schema.fromJsonString(cursorFields);
const decodeCursor = Schema.decodeUnknownOption(cursorJson);
const encodeCursor = Schema.encodeEffect(cursorJson);
type CursorPosition = typeof cursorFields.Type;
type Filter = Pick<MemoryListInput, "status" | "kind" | "topic">;
const checkedTopic = Effect.fn("CrossProjectMemory.checkedTopic")(function* (value?: string) {
  if (value === undefined) return undefined;
  const topic = normalizeMemoryTopic(value);
  if (topic === undefined || isInternalRepositoryTopic(topic))
    return yield* new MemoryError({ reason: "invalid_input" });
  return topic;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);
  const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
  const signer = yield* PayloadSigner.fromSecret(yield* random.randomBytes(32));

  const resolveDisallowedProjectIdsForDriver = Effect.fn(
    "CrossProjectMemory.resolveDisallowedProjectIdsForDriver",
  )(function* (explicitDriver: ProviderDriverKind | undefined) {
    let currentSettings: ServerSettingsContract | undefined;
    const loadSettings = Effect.fnUntraced(function* () {
      if (currentSettings !== undefined) return currentSettings;
      if (
        Option.isSome(serverSettings) &&
        Object.hasOwn(serverSettings.value, "getSettings") &&
        serverSettings.value.getSettings !== undefined
      ) {
        currentSettings = yield* serverSettings.value.getSettings.pipe(
          Effect.mapError((cause) => new MemoryError({ reason: "unavailable", cause })),
        );
      }
      return currentSettings;
    });

    let effectiveDriver = explicitDriver;
    if (effectiveDriver === undefined) {
      const mcpScope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      if (Option.isSome(mcpScope) && mcpScope.value.thread !== undefined) {
        const loaded = yield* loadSettings();
        effectiveDriver = resolveProviderInstanceDriver(
          loaded,
          mcpScope.value.thread.providerInstanceId,
        );
      }
    }
    if (effectiveDriver === undefined) return new Set<ProjectId>() as ReadonlySet<ProjectId>;

    const disallowed = new Set<ProjectId>();
    const loaded = yield* loadSettings();
    if (loaded !== undefined) {
      for (const [projectId, override] of Object.entries(loaded.projectSettingsOverrides)) {
        if (override?.disallowedProviders?.includes(effectiveDriver)) {
          disallowed.add(projectId as ProjectId);
        }
      }
    }
    if (Option.isSome(serverConfig) && Option.isSome(fileSystem) && Option.isSome(pathService)) {
      const bindings = yield* RemoteBinding.loadBindings().pipe(
        Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
        Effect.provideService(FileSystem.FileSystem, fileSystem.value),
        Effect.provideService(Path.Path, pathService.value),
        Effect.mapError((cause) => new MemoryError({ reason: "unavailable", cause })),
      );
      for (const projectId of Object.keys(bindings)) {
        const pid = projectId as ProjectId;
        if (
          RemoteBinding.extractBindingDisallowedProviders(bindings, pid).includes(effectiveDriver)
        ) {
          disallowed.add(pid);
        }
      }
    }
    return disallowed as ReadonlySet<ProjectId>;
  });

  const isRowAllowedForDriver = (
    row: Pick<MemoryRow, "projectId" | "sourceProjectId">,
    disallowedProjects: ReadonlySet<ProjectId>,
  ): boolean => {
    if (disallowedProjects.size === 0) return true;
    if (row.projectId !== null && disallowedProjects.has(row.projectId)) return false;
    if (row.sourceProjectId !== null && disallowedProjects.has(row.sourceProjectId)) return false;
    return true;
  };

  const currentProfile: Effect.Effect<EnvironmentProfileId, MemoryError> = Option.isNone(
    serverSettings,
  )
    ? Effect.succeed(DEFAULT_ENVIRONMENT_PROFILE)
    : (Object.hasOwn(serverSettings.value, "getTrustedEnvironmentProfile") &&
      serverSettings.value.getTrustedEnvironmentProfile !== undefined
        ? serverSettings.value.getTrustedEnvironmentProfile
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.environmentProfile.profile),
          )
      ).pipe(Effect.mapError((cause) => new MemoryError({ reason: "unavailable", cause })));

  const resolveProfile = Effect.fn("CrossProjectMemory.resolveProfile")(function* (
    options?: MemoryProfileScopeOptions,
  ) {
    if (options?.profile !== undefined) return options.profile;
    if (
      options?.projectId !== undefined &&
      Option.isSome(serverSettings) &&
      Object.hasOwn(serverSettings.value, "getSettings") &&
      serverSettings.value.getSettings !== undefined
    ) {
      const currentSettings = yield* serverSettings.value.getSettings.pipe(
        Effect.mapError((cause) => new MemoryError({ reason: "unavailable", cause })),
      );
      const projectProfile = readProjectProfileOverride(
        currentSettings.projectSettingsOverrides?.[options.projectId],
      ).profileId;
      if (projectProfile !== undefined) return projectProfile;
    }
    return yield* currentProfile;
  });

  const repositoryTopicTag = Effect.fn("CrossProjectMemory.repositoryTopicTag")(function* (
    repositoryIdentity: string | undefined,
  ) {
    const normalized =
      repositoryIdentity === undefined
        ? undefined
        : normalizeRepositoryIdentity(repositoryIdentity);
    if (normalized === undefined) return undefined;
    const hashed = yield* digest
      .digest(Digest.sha256, utf8(normalized))
      .pipe(Effect.mapError((cause) => new MemoryError({ reason: "unavailable", cause })));
    return `${REPOSITORY_IDENTITY_TOPIC_PREFIX}${Hex.encode(hashed).slice(0, 16)}`;
  });

  const resolveRepositoryIdentity = Effect.fn("CrossProjectMemory.resolveRepositoryIdentity")(
    function* (options?: Pick<MemoryProfileScopeOptions, "projectId" | "repositoryIdentity">) {
      if (options?.repositoryIdentity !== undefined) {
        return normalizeRepositoryIdentity(options.repositoryIdentity);
      }
      if (options?.projectId !== undefined) {
        if (
          Option.isSome(serverSettings) &&
          Object.hasOwn(serverSettings.value, "getSettings") &&
          serverSettings.value.getSettings !== undefined
        ) {
          const currentSettings = yield* serverSettings.value.getSettings.pipe(
            Effect.mapError((cause) => new MemoryError({ reason: "unavailable", cause })),
          );
          const override = readProjectProfileOverride(
            currentSettings.projectSettingsOverrides?.[options.projectId],
          );
          if (override.repositoryIdentity !== undefined) {
            return override.repositoryIdentity;
          }
        }
        if (
          Option.isSome(projectService) &&
          Object.hasOwn(projectService.value, "getById") &&
          projectService.value.getById !== undefined
        ) {
          const projectRecord = yield* projectService.value
            .getById(options.projectId, { includeDeleted: true })
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(projectRecord)) {
            return normalizeRepositoryIdentity(
              projectRecord.value.repositoryIdentity?.canonicalKey,
            );
          }
        }
      }
      return undefined;
    },
  );

  const resolveRepositoryTag = Effect.fn("CrossProjectMemory.resolveRepositoryTag")(function* (
    options?: Pick<MemoryProfileScopeOptions, "projectId" | "repositoryIdentity">,
  ) {
    const resolved = yield* resolveRepositoryIdentity(options);
    return yield* repositoryTopicTag(resolved);
  });

  const assertRowRepositoryScope = Effect.fn("CrossProjectMemory.assertRowRepositoryScope")(
    function* (row: MemoryRow, expectedRepoTag: string | undefined) {
      if (row.projectId === null || expectedRepoTag === undefined) return;
      const rowRepoTag = extractRepositoryTopic(row.topicsJson);
      if (rowRepoTag !== undefined && rowRepoTag !== expectedRepoTag) {
        return yield* new MemoryError({ reason: "not_found" });
      }
    },
  );

  const repositoryScopeClause = (target: MemoryTarget, repoTag: string | undefined) =>
    target.scope !== "project" || repoTag === undefined
      ? sql``
      : sql`AND (
          NOT EXISTS (
            SELECT 1 FROM cross_project_memory_topics rt
            WHERE rt.memory_id = m.memory_id AND rt.topic LIKE '__zxcz_repo:%'
          )
          OR EXISTS (
            SELECT 1 FROM cross_project_memory_topics rt
            WHERE rt.memory_id = m.memory_id AND rt.topic = ${repoTag}
          )
        )`;

  const hashContent = Effect.fn("CrossProjectMemory.hashContent")(function* (content: string) {
    const bytes = utf8(content.replace(/\s+/gu, " "));
    const hashed = yield* digest
      .digest(Digest.sha256, bytes)
      .pipe(Effect.mapError((cause) => new MemoryError({ reason: "unavailable", cause })));
    return Hex.encode(hashed);
  });

  const cursorMessage = (position: string, binding: unknown) => JSON.stringify([position, binding]);
  const makeCursor = Effect.fn("CrossProjectMemory.makeCursor")(function* (
    row: MemoryRow,
    binding: unknown,
  ) {
    const json = yield* encodeCursor({
      id: row.id,
      pinned: row.pinned,
      updatedAt: row.updatedAt,
    }).pipe(Effect.mapError(() => new MemoryError({ reason: "unavailable" })));
    const position = Base64Url.encode(utf8(json));
    return `${position}.${yield* signer.sign(cursorMessage(position, binding))}`;
  });
  const readCursor = Effect.fn("CrossProjectMemory.readCursor")(function* (
    cursor: string | undefined,
    binding: unknown,
  ) {
    if (cursor === undefined) return undefined;
    const parts = /^([A-Za-z0-9_-]{1,300})\.([A-Za-z0-9_-]{43})$/u.exec(cursor);
    const position = parts?.[1];
    const tag = parts?.[2];
    if (
      position === undefined ||
      tag === undefined ||
      !(yield* signer.verify(cursorMessage(position, binding), tag))
    ) {
      return yield* new MemoryError({ reason: "invalid_input" });
    }
    const parsed = Option.flatMap(
      Option.getSuccess(Base64Url.decodeString(position)),
      decodeCursor,
    );
    if (Option.isNone(parsed)) return yield* new MemoryError({ reason: "invalid_input" });
    return parsed.value;
  });

  const targetClause = (target: MemoryTarget) =>
    target.scope === "global"
      ? sql`m.scope = 'global'`
      : sql`m.scope = 'project' AND m.project_id = ${target.projectId}`;
  const visible = sql`(m.scope = 'global' OR EXISTS (
    SELECT 1 FROM projection_projects p WHERE p.project_id = m.project_id AND p.deleted_at IS NULL
  ))`;
  const columns = (content: "full" | "excerpt", includeTopics = true) => sql`
    m.memory_id AS id, m.project_id AS projectId, m.kind, m.title, m.status, m.pinned,
    ${content === "full" ? sql`m.content` : sql`substr(m.content, 1, 160)`} AS content,
    m.confidence, m.revision, m.lineage_id AS lineageId, m.supersedes_id AS supersedesId,
    m.fingerprint, m.created_at AS createdAt, m.updated_at AS updatedAt, m.source_kind AS sourceKind,
    m.source_project_id AS sourceProjectId,
    ${
      includeTopics
        ? sql`(SELECT json_group_array(topic ORDER BY topic) FROM cross_project_memory_topics
      WHERE memory_id = m.memory_id)`
        : sql`'[]'`
    } AS topicsJson
  `;

  const checkProject = Effect.fn("CrossProjectMemory.checkProject")(function* (
    projectId: ProjectId,
  ) {
    const [row] = yield* sql<{ archivedAt: string | null }>`
      SELECT archived_at AS archivedAt FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL
    `;
    if (row === undefined) return yield* new MemoryError({ reason: "not_found" });
    return row;
  });

  const readRow = Effect.fn("CrossProjectMemory.readRow")(function* (
    id: MemoryId,
    profile: EnvironmentProfileId,
    target?: MemoryTarget,
  ) {
    const [row] = yield* sql<MemoryRow>`
      SELECT ${columns("full")} FROM cross_project_memories m
      WHERE m.memory_id = ${id} AND m.profile = ${profile} AND ${visible}
        ${target === undefined ? sql`` : sql`AND ${targetClause(target)}`}
    `;
    if (row === undefined) return yield* new MemoryError({ reason: "not_found" });
    return row;
  });

  const findActiveDuplicate = Effect.fn("CrossProjectMemory.findActiveDuplicate")(function* (
    target: MemoryTarget,
    profile: EnvironmentProfileId,
    fingerprint: string,
    excluding?: MemoryId,
    repoTag?: string,
  ) {
    const [row] = yield* sql<{ id: MemoryId }>`
      SELECT m.memory_id AS id FROM cross_project_memories m
      WHERE ${targetClause(target)} AND m.profile = ${profile} AND m.status = 'active' AND m.fingerprint = ${fingerprint}
        ${repositoryScopeClause(target, repoTag)}
        ${excluding === undefined ? sql`` : sql`AND m.memory_id <> ${excluding}`}
    `;
    return row;
  });

  const writeIndex = Effect.fn("CrossProjectMemory.writeIndex")(function* (
    id: MemoryId,
    target: MemoryTarget,
    input: { title: string; content: string; topics: readonly string[] },
    repoTag?: string,
  ) {
    const terms = [...indexMemoryTerms(input.title, input.content)].map(([term, hits]) => ({
      memory_id: id,
      term,
      scope_key: scopeKey(target),
      status: "active",
      ...hits,
    }));
    if (Arr.isArrayNonEmpty(terms))
      yield* sql`INSERT INTO cross_project_memory_terms ${sql.insert(terms)}`;
    const allTopics =
      target.scope === "project" && repoTag !== undefined
        ? [...input.topics, repoTag]
        : [...input.topics];
    if (Arr.isReadonlyArrayNonEmpty(allTopics)) {
      yield* sql`INSERT INTO cross_project_memory_topics ${sql.insert(
        Arr.map(allTopics, (topic) => ({ memory_id: id, topic })),
      )}`;
    }
  });

  const verifyRevision = (row: MemoryRow, expected: number) =>
    row.revision === expected
      ? Effect.void
      : Effect.fail(new MemoryError({ reason: "revision_conflict" }));

  const changeStatus = Effect.fn("CrossProjectMemory.changeStatus")(function* (
    row: MemoryRow,
    status: MemoryStatus,
    expectedRevision: number,
    at: string,
  ) {
    const updated = yield* sql`
      UPDATE cross_project_memories
      SET status = ${status}, revision = revision + 1, updated_at = ${at}
      WHERE memory_id = ${row.id} AND revision = ${expectedRevision}
      RETURNING memory_id
    `;
    if (updated.length === 0) return yield* new MemoryError({ reason: "revision_conflict" });
    yield* sql`UPDATE cross_project_memory_terms SET status = ${status} WHERE memory_id = ${row.id}`;
  });

  const saveInternal = Effect.fn("CrossProjectMemory.saveInternal")(function* (
    input: MemorySaveInput,
    source: MemorySourceKind,
    options?: {
      readonly authorThreadId?: ThreadId;
      readonly observation?: { readonly runId: string; readonly observationId: string };
      readonly profile?: EnvironmentProfileId;
      readonly repositoryIdentity?: string;
    },
  ) {
    const prepared = prepareMemoryContent({ ...input, topics: input.topics ?? [] });
    if ("error" in prepared) return yield* new MemoryError({ reason: prepared.error });
    if (prepared.topics.some(isInternalRepositoryTopic)) {
      return yield* new MemoryError({ reason: "invalid_input" });
    }
    const profile = yield* resolveProfile({
      projectId: input.scope === "project" ? input.projectId : undefined,
      profile: options?.profile,
    });
    const repoTag =
      input.scope === "project"
        ? yield* resolveRepositoryTag({
            projectId: input.projectId,
            repositoryIdentity: options?.repositoryIdentity,
          })
        : undefined;
    const fingerprint = yield* hashContent(prepared.content);
    if (input.scope === "project") yield* checkProject(input.projectId);
    const predecessor =
      input.supersedes === undefined
        ? undefined
        : yield* readRow(input.supersedes.id, profile, input);
    if (predecessor !== undefined && input.supersedes !== undefined) {
      yield* verifyRevision(predecessor, input.supersedes.expectedRevision);
      if (predecessor.status !== "active")
        return yield* new MemoryError({ reason: "replacement_active" });
    }
    const duplicate = yield* findActiveDuplicate(
      input,
      profile,
      fingerprint,
      predecessor?.id,
      repoTag,
    );
    if (duplicate !== undefined) {
      if (predecessor !== undefined)
        return yield* new MemoryError({ reason: "replacement_active" });
      return {
        memory: rowDetail(yield* readRow(duplicate.id, profile, input)),
        outcome: "duplicate",
      } as const;
    }

    const id = MemoryId.make(yield* random.uuidV4());
    const at = yield* now;
    const projectId = input.scope === "project" ? input.projectId : null;
    if (predecessor !== undefined && input.supersedes !== undefined) {
      yield* changeStatus(predecessor, "archived", input.supersedes.expectedRevision, at);
    }
    yield* sql`
      INSERT INTO cross_project_memories ${sql.insert({
        memory_id: id,
        profile,
        scope: input.scope,
        project_id: projectId,
        kind: input.kind,
        title: prepared.title,
        content: prepared.content,
        status: "active",
        pinned: Number(input.pinned ?? false),
        confidence: input.confidence ?? "medium",
        revision: 1,
        lineage_id: predecessor?.lineageId ?? id,
        supersedes_id: predecessor?.id ?? null,
        fingerprint,
        created_at: at,
        updated_at: at,
        source_kind: source,
        source_project_id: projectId,
        source_thread_id: options?.authorThreadId ?? null,
        author_thread_id: options?.authorThreadId ?? null,
        source_workflow_run_id: options?.observation?.runId ?? null,
        workflow_observation_id: options?.observation?.observationId ?? null,
        owner_edited: Number(input.pinned ?? false),
      })}
    `;
    yield* writeIndex(id, input, prepared, repoTag);
    return { memory: rowDetail(yield* readRow(id, profile, input)), outcome: "created" } as const;
  });

  const save: CrossProjectMemory["Service"]["save"] = Effect.fn("CrossProjectMemory.save")(
    function* (input, source, options) {
      return yield* saveInternal(input, source, {
        ...(options?.profile === undefined ? {} : { profile: options.profile }),
        ...(options?.repositoryIdentity === undefined
          ? {}
          : { repositoryIdentity: options.repositoryIdentity }),
      });
    },
    sql.withTransaction,
    mapStorage,
  );

  const saveForAgent: CrossProjectMemory["Service"]["saveForAgent"] = Effect.fn(
    "CrossProjectMemory.saveForAgent",
  )(
    function* (projectId, threadId, input, authorize) {
      const { profile, repositoryIdentity } = yield* authorize.pipe(
        Effect.mapError(() => new MemoryError({ reason: "denied" })),
      );
      return yield* saveInternal(
        { ...input, scope: "project", projectId, confidence: "low" },
        "mcp",
        {
          authorThreadId: threadId,
          profile,
          ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
        },
      );
    },
    sql.withTransaction,
    mapStorage,
  );

  const forgetForAgent: CrossProjectMemory["Service"]["forgetForAgent"] = Effect.fn(
    "CrossProjectMemory.forgetForAgent",
  )(
    function* (projectId, threadId, { id, expectedRevision }, authorize) {
      const { profile, repositoryIdentity } = yield* authorize.pipe(
        Effect.mapError(() => new MemoryError({ reason: "denied" })),
      );
      const [owned] = yield* sql`
      SELECT 1 FROM cross_project_memories
      WHERE memory_id = ${id} AND profile = ${profile} AND project_id = ${projectId}
        AND source_kind = 'mcp' AND author_thread_id = ${threadId}
        AND pinned = 0 AND owner_edited = 0 AND status = 'active'
    `;
      if (owned === undefined) return yield* new MemoryError({ reason: "not_found" });
      const row = yield* readRow(id, profile, { scope: "project", projectId });
      const repoTag = yield* resolveRepositoryTag({ projectId, repositoryIdentity });
      yield* assertRowRepositoryScope(row, repoTag);
      yield* verifyRevision(row, expectedRevision);
      yield* changeStatus(row, "archived", expectedRevision, yield* now);
    },
    sql.withTransaction,
    mapStorage,
  );

  const resolveProfileForRecordId = Effect.fn("CrossProjectMemory.resolveProfileForRecordId")(
    function* (
      id: MemoryId,
      explicitProfile?: EnvironmentProfileId,
      explicitProjectId?: ProjectId,
    ) {
      if (explicitProfile !== undefined || explicitProjectId !== undefined) {
        return yield* resolveProfile({
          projectId: explicitProjectId,
          profile: explicitProfile,
        });
      }
      // For legacy ID-only callers (web/mobile detail/edit/archive/restore), resolve the row's
      // owning project profile and require the stored row's profile to match it strictly.
      const [meta] = yield* sql<{
        readonly projectId: ProjectId | null;
        readonly profile: EnvironmentProfileId;
      }>`
        SELECT m.project_id AS projectId, m.profile AS profile
        FROM cross_project_memories m
        WHERE m.memory_id = ${id} AND ${visible}
      `;
      if (meta === undefined) return yield* currentProfile;
      return yield* resolveProfile({
        projectId: meta.projectId ?? undefined,
      });
    },
  );

  const get = Effect.fn("CrossProjectMemory.get")(
    function* (input: MemoryGetInput, options?: MemoryProfileScopeOptions) {
      const { id } = input;
      const profile = yield* resolveProfileForRecordId(id, options?.profile, options?.projectId);
      const row = yield* readRow(id, profile);
      if (row.projectId !== null) {
        const repoTag = yield* resolveRepositoryTag({
          projectId: options?.projectId ?? row.projectId,
          repositoryIdentity: options?.repositoryIdentity,
        });
        yield* assertRowRepositoryScope(row, repoTag);
      }
      const detail = rowDetail(row);
      const [fromRows, intoRows] = yield* Effect.all([
        sql<{ id: MemoryId }>`
          SELECT source_memory_id AS id
          FROM cross_project_memory_consolidations
          WHERE consolidated_memory_id = ${id}
          ORDER BY rowid ASC
          LIMIT 24
        `,
        sql<{ id: MemoryId }>`
          SELECT consolidated_memory_id AS id
          FROM cross_project_memory_consolidations
          WHERE source_memory_id = ${id}
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `,
      ]);
      const consolidatedFromIds = fromRows.map((row) => row.id);
      const consolidatedIntoId = intoRows[0]?.id;
      return {
        ...detail,
        ...(consolidatedFromIds.length > 0 ? { consolidatedFromIds } : {}),
        ...(consolidatedIntoId !== undefined ? { consolidatedIntoId } : {}),
      };
    },
    NodeSqliteClient.readOnly,
    mapStorage,
  );

  const update = Effect.fn("CrossProjectMemory.update")(
    function* (input: MemoryUpdateInput, options?: MemoryProfileScopeOptions) {
      const { id, expectedRevision, patch } = input;
      const profile = yield* resolveProfileForRecordId(id, options?.profile, options?.projectId);
      const row = yield* readRow(id, profile);
      if (row.projectId !== null) {
        const repoTag = yield* resolveRepositoryTag({
          projectId: options?.projectId ?? row.projectId,
          repositoryIdentity: options?.repositoryIdentity,
        });
        yield* assertRowRepositoryScope(row, repoTag);
      }
      yield* verifyRevision(row, expectedRevision);
      if (row.status !== "active" || Object.keys(patch).length === 0) {
        return yield* new MemoryError({ reason: "invalid_input" });
      }

      const detail = rowDetail(row);
      const existingRepoTag = extractRepositoryTopic(row.topicsJson);
      const prepared = prepareMemoryContent({
        title: patch.title ?? detail.title,
        content: patch.content ?? detail.content,
        topics: patch.topics ?? detail.topics,
      });
      if ("error" in prepared) return yield* new MemoryError({ reason: prepared.error });
      if (prepared.topics.some(isInternalRepositoryTopic)) {
        return yield* new MemoryError({ reason: "invalid_input" });
      }
      const fingerprint = yield* hashContent(prepared.content);
      if (yield* findActiveDuplicate(detail, profile, fingerprint, id, existingRepoTag)) {
        return yield* new MemoryError({ reason: "replacement_active" });
      }
      const at = yield* now;
      const updated = yield* sql`
      UPDATE cross_project_memories
      SET title = ${prepared.title}, content = ${prepared.content}, kind = ${patch.kind ?? row.kind},
        pinned = ${patch.pinned === undefined ? row.pinned : Number(patch.pinned)},
        confidence = ${patch.confidence ?? row.confidence}, fingerprint = ${fingerprint},
        revision = revision + 1, updated_at = ${at}, owner_edited = 1
      WHERE memory_id = ${id} AND revision = ${expectedRevision}
      RETURNING memory_id
    `;
      if (updated.length === 0) return yield* new MemoryError({ reason: "revision_conflict" });
      yield* sql`DELETE FROM cross_project_memory_terms WHERE memory_id = ${id}`;
      yield* sql`DELETE FROM cross_project_memory_topics WHERE memory_id = ${id}`;
      yield* writeIndex(id, detail, prepared, existingRepoTag);
      return rowDetail(yield* readRow(id, profile));
    },
    sql.withTransaction,
    mapStorage,
  );

  const archive = Effect.fn("CrossProjectMemory.archive")(
    function* (input: MemoryArchiveInput, options?: MemoryProfileScopeOptions) {
      const { id, expectedRevision } = input;
      const profile = yield* resolveProfileForRecordId(id, options?.profile, options?.projectId);
      const row = yield* readRow(id, profile);
      if (row.projectId !== null) {
        const repoTag = yield* resolveRepositoryTag({
          projectId: options?.projectId ?? row.projectId,
          repositoryIdentity: options?.repositoryIdentity,
        });
        yield* assertRowRepositoryScope(row, repoTag);
      }
      yield* verifyRevision(row, expectedRevision);
      if (row.status === "archived") return rowDetail(row);
      yield* changeStatus(row, "archived", expectedRevision, yield* now);
      return rowDetail(yield* readRow(id, profile));
    },
    sql.withTransaction,
    mapStorage,
  );

  const restore = Effect.fn("CrossProjectMemory.restore")(
    function* (input: MemoryRestoreInput, options?: MemoryProfileScopeOptions) {
      const { id, expectedRevision } = input;
      const profile = yield* resolveProfileForRecordId(id, options?.profile, options?.projectId);
      const row = yield* readRow(id, profile);
      if (row.projectId !== null) {
        const repoTag = yield* resolveRepositoryTag({
          projectId: options?.projectId ?? row.projectId,
          repositoryIdentity: options?.repositoryIdentity,
        });
        yield* assertRowRepositoryScope(row, repoTag);
      }
      yield* verifyRevision(row, expectedRevision);
      if (row.status === "active") return rowDetail(row);
      const [active] = yield* sql`
      SELECT 1 FROM cross_project_memories
      WHERE lineage_id = ${row.lineageId} AND profile = ${profile} AND status = 'active'
    `;
      if (
        active !== undefined ||
        (yield* findActiveDuplicate(
          rowTarget(row.projectId),
          profile,
          row.fingerprint,
          undefined,
          extractRepositoryTopic(row.topicsJson),
        ))
      ) {
        return yield* new MemoryError({ reason: "replacement_active" });
      }
      yield* changeStatus(row, "active", expectedRevision, yield* now);
      return rowDetail(yield* readRow(id, profile));
    },
    sql.withTransaction,
    mapStorage,
  );

  const confidenceRank: Readonly<Record<MemoryConfidence, number>> = {
    low: 1,
    medium: 2,
    high: 3,
  };

  const mergeClusterLines = (members: ReadonlyArray<MemoryRow>) => {
    const seen = new Set<string>();
    const kept: string[] = [];
    let current = "";
    for (const member of members) {
      for (const rawLine of member.content.split(/\n+/u)) {
        const line = rawLine.trim();
        if (line === "" || seen.has(line)) continue;
        seen.add(line);
        const next = current === "" ? line : `${current}\n${line}`;
        if (Array.from(next).length > 1_200 || utf8(next).length > 3_600) {
          return null;
        }
        current = next;
        kept.push(line);
      }
    }
    return kept.length > 0 ? kept.join("\n") : null;
  };

  const consolidate: CrossProjectMemory["Service"]["consolidate"] = Effect.fn(
    "CrossProjectMemory.consolidate",
  )(
    function* (input, actor, options) {
      const target: MemoryTarget =
        input.scope === "global"
          ? { scope: "global" }
          : { scope: "project", projectId: input.projectId };
      if (target.scope === "project") {
        const project = yield* checkProject(target.projectId);
        if (!input.dryRun && project.archivedAt !== null) {
          return yield* new MemoryError({ reason: "invalid_input" });
        }
      }
      const dryRun = input.dryRun === true;
      const profile = yield* resolveProfile({
        projectId: target.scope === "project" ? target.projectId : undefined,
        profile: options?.profile,
      });
      const repoTag =
        target.scope === "project"
          ? yield* resolveRepositoryTag({
              projectId: target.projectId,
              repositoryIdentity: options?.repositoryIdentity,
            })
          : undefined;
      const rows = yield* sql<MemoryRow>`
        SELECT m.memory_id AS id, m.project_id AS projectId, m.kind, m.title, m.content,
          m.status, m.pinned, m.confidence, m.revision, m.lineage_id AS lineageId,
          m.supersedes_id AS supersedesId, m.fingerprint, m.created_at AS createdAt,
          m.updated_at AS updatedAt, m.source_kind AS sourceKind,
          m.source_project_id AS sourceProjectId,
          (SELECT json_group_array(topic ORDER BY topic) FROM cross_project_memory_topics
            WHERE memory_id = m.memory_id) AS topicsJson
        FROM cross_project_memories m
        WHERE ${targetClause(target)} AND m.profile = ${profile} AND m.status = 'active'
          ${repositoryScopeClause(target, repoTag)}
          AND m.pinned = 0 AND m.owner_edited = 0
          ${input.kind === undefined ? sql`` : sql`AND m.kind = ${input.kind}`}
        ORDER BY m.updated_at DESC, m.memory_id ASC LIMIT 200
      `;
      const byKind = new Map<
        MemoryKind,
        Array<{
          readonly row: MemoryRow;
          readonly topics: ReadonlyArray<string>;
          readonly topicSet: ReadonlySet<string>;
          readonly tokens: ReadonlySet<string>;
        }>
      >();
      for (const row of rows) {
        if (hasSensitiveMemoryContent(row.title) || hasSensitiveMemoryContent(row.content))
          continue;
        const topics = parseTopics(row.topicsJson).filter(
          (topic) => !isInternalRepositoryTopic(topic),
        );
        const list = byKind.get(row.kind) ?? [];
        list.push({
          row,
          topics,
          topicSet: new Set(topics),
          tokens: new Set(indexMemoryTerms(row.title, row.content).keys()),
        });
        byKind.set(row.kind, list);
      }

      const rawClusters: Array<
        ReadonlyArray<{ readonly row: MemoryRow; readonly topics: ReadonlyArray<string> }>
      > = [];
      for (const items of byKind.values()) {
        const grouped: Array<{
          readonly seed: (typeof items)[number];
          readonly members: Array<(typeof items)[number]>;
        }> = [];
        for (const candidate of items) {
          const match = grouped.find(({ seed, members }) => {
            if (members.length >= 8) return false;
            for (const topic of candidate.topicSet) {
              if (topic !== "" && seed.topicSet.has(topic)) return true;
            }
            let overlap = 0;
            for (const token of candidate.tokens) {
              if (seed.tokens.has(token)) overlap++;
            }
            const union = candidate.tokens.size + seed.tokens.size - overlap;
            return overlap >= 2 && union > 0 && overlap / union >= 0.45;
          });
          if (match !== undefined) {
            match.members.push(candidate);
          } else {
            grouped.push({ seed: candidate, members: [candidate] });
          }
        }
        for (const { members } of grouped) {
          if (members.length >= 2) rawClusters.push(members);
        }
      }

      const preparedClusters: Array<{
        readonly kind: MemoryKind;
        readonly members: ReadonlyArray<MemoryRow>;
        readonly confidence: MemoryConfidence;
        readonly prepared: {
          readonly title: string;
          readonly content: string;
          readonly topics: ReadonlyArray<string>;
        };
        readonly fingerprint: string;
      }> = [];
      const seenFingerprints = new Set<string>();
      for (const group of rawClusters.slice(0, 25)) {
        const members = group.map((entry) => entry.row);
        const sortedForPrimary = [...members].sort(
          (a, b) => confidenceRank[b.confidence] - confidenceRank[a.confidence],
        );
        const primary = sortedForPrimary[0]!;
        const topics: string[] = [];
        const seenTopics = new Set<string>();
        for (const entry of group) {
          for (const topic of entry.topics) {
            if (seenTopics.has(topic)) continue;
            seenTopics.add(topic);
            topics.push(topic);
            if (topics.length >= 8) break;
          }
          if (topics.length >= 8) break;
        }
        const mergedContent = mergeClusterLines(members);
        if (mergedContent === null) continue;
        const prepared = prepareMemoryContent({
          title: primary.title,
          content: mergedContent,
          topics,
        });
        if ("error" in prepared) continue;
        const fingerprint = yield* hashContent(prepared.content);
        if (seenFingerprints.has(fingerprint)) continue;
        const duplicate = yield* findActiveDuplicate(target, profile, fingerprint);
        if (duplicate !== undefined && !members.some((member) => member.id === duplicate.id)) {
          continue;
        }
        seenFingerprints.add(fingerprint);
        preparedClusters.push({
          kind: primary.kind,
          members,
          confidence: primary.confidence,
          prepared,
          fingerprint,
        });
      }

      if (!dryRun && input.expectedSources !== undefined) {
        const expectedKeys = input.expectedSources
          .map((source) => `${source.id}:${source.revision}`)
          .sort();
        const actualKeys = preparedClusters
          .flatMap((cluster) => cluster.members.map((member) => `${member.id}:${member.revision}`))
          .sort();
        if (
          expectedKeys.length !== actualKeys.length ||
          expectedKeys.some((entry, idx) => entry !== actualKeys[idx])
        ) {
          return yield* new MemoryError({ reason: "revision_conflict" });
        }
      }

      if (dryRun) {
        return {
          dryRun: true,
          archivedCount: preparedClusters.reduce((sum, cluster) => sum + cluster.members.length, 0),
          createdCount: preparedClusters.length,
          clusters: preparedClusters.map(({ kind, members, prepared }) => ({
            kind,
            sourceIds: members.map((member) => member.id),
            sourceRevisions: members.map((member) => ({
              id: member.id,
              revision: member.revision,
            })),
            mergedTitle: prepared.title,
            mergedContent: prepared.content,
            topics: prepared.topics,
            consolidatedId: null,
          })),
        };
      }

      const at = yield* now;
      const scopeProjectId = target.scope === "project" ? target.projectId : null;
      let archivedCount = 0;
      let createdCount = 0;
      const results: MemoryConsolidateCluster[] = [];

      for (const cluster of preparedClusters) {
        for (const member of cluster.members) {
          yield* changeStatus(member, "archived", member.revision, at);
          archivedCount++;
        }
        const existingActive = yield* findActiveDuplicate(
          target,
          profile,
          cluster.fingerprint,
          undefined,
          repoTag,
        );
        let consolidatedId: MemoryId;
        if (existingActive !== undefined) {
          consolidatedId = existingActive.id;
        } else {
          consolidatedId = MemoryId.make(yield* random.uuidV4());
          yield* sql`
            INSERT INTO cross_project_memories ${sql.insert({
              memory_id: consolidatedId,
              profile,
              scope: target.scope,
              project_id: scopeProjectId,
              kind: cluster.kind,
              title: cluster.prepared.title,
              content: cluster.prepared.content,
              status: "active",
              pinned: 0,
              confidence: cluster.confidence,
              revision: 1,
              lineage_id: consolidatedId,
              supersedes_id: null,
              fingerprint: cluster.fingerprint,
              created_at: at,
              updated_at: at,
              source_kind: actor,
              source_project_id: scopeProjectId,
              source_thread_id: null,
              author_thread_id: null,
              source_workflow_run_id: null,
              workflow_observation_id: null,
              owner_edited: 0,
            })}
          `;
          yield* writeIndex(consolidatedId, target, cluster.prepared, repoTag);
          createdCount++;
        }
        for (const member of cluster.members) {
          yield* sql`
            INSERT INTO cross_project_memory_consolidations
              (consolidated_memory_id, source_memory_id, created_at)
            VALUES (${consolidatedId}, ${member.id}, ${at})
            ON CONFLICT DO NOTHING
          `;
        }
        results.push({
          kind: cluster.kind,
          sourceIds: cluster.members.map((member) => member.id),
          sourceRevisions: cluster.members.map((member) => ({
            id: member.id,
            revision: member.revision,
          })),
          mergedTitle: cluster.prepared.title,
          mergedContent: cluster.prepared.content,
          topics: cluster.prepared.topics,
          consolidatedId,
        });
      }
      return {
        dryRun: false,
        archivedCount,
        createdCount,
        clusters: results,
      };
    },
    sql.withTransaction,
    mapStorage,
  );

  const filterClause = (filter: Filter) => sql`
    AND m.status = ${filter.status ?? "active"}
    ${filter.kind === undefined ? sql`` : sql`AND m.kind = ${filter.kind}`}
    ${
      filter.topic === undefined
        ? sql``
        : sql`AND EXISTS (
      SELECT 1 FROM cross_project_memory_topics topic WHERE topic.memory_id = m.memory_id AND topic.topic = ${filter.topic}
    )`
    }
  `;

  const list = Effect.fn("CrossProjectMemory.list")(
    function* (input: MemoryListInput, options?: MemoryProfileScopeOptions) {
      if (input.scope === "project") yield* checkProject(input.projectId);
      const topic = yield* checkedTopic(input.topic);
      const filters = { ...input, ...(topic === undefined ? {} : { topic }) };
      const limit = input.limit ?? 20;
      const profile = yield* resolveProfile({
        projectId: input.scope === "project" ? input.projectId : undefined,
        profile: options?.profile,
      });
      const repoTag =
        input.scope === "project"
          ? yield* resolveRepositoryTag({
              projectId: input.projectId,
              repositoryIdentity: options?.repositoryIdentity,
            })
          : undefined;
      const binding = [
        "list",
        profile,
        repoTag,
        scopeKey(input),
        input.kind,
        input.status ?? "active",
        topic,
      ];
      const cursor: CursorPosition | undefined = yield* readCursor(input.cursor, binding);
      const rows = yield* sql<MemoryRow>`
        SELECT ${columns("excerpt")} FROM cross_project_memories m
        WHERE ${targetClause(input)} AND m.profile = ${profile} AND ${visible} ${repositoryScopeClause(input, repoTag)} ${filterClause(filters)}
        ${
          cursor === undefined
            ? sql``
            : sql`AND (
          m.pinned < ${cursor.pinned}
          OR (m.pinned = ${cursor.pinned} AND m.updated_at < ${cursor.updatedAt})
          OR (m.pinned = ${cursor.pinned} AND m.updated_at = ${cursor.updatedAt} AND m.memory_id > ${cursor.id})
        )`
        }
        ORDER BY m.pinned DESC, m.updated_at DESC, m.memory_id
        LIMIT ${limit + 1}
      `;
      const end = rows.length > limit ? rows[limit - 1] : undefined;
      return {
        memories: rows.slice(0, limit).map((row) => rowSummary(rowDetail(row))),
        nextCursor: end === undefined ? null : yield* makeCursor(end, binding),
      };
    },
    NodeSqliteClient.readOnly,
    mapStorage,
  );

  const matchRows = Effect.fn("CrossProjectMemory.matchRows")(function* (
    target: MemoryTarget,
    profile: EnvironmentProfileId,
    filter: Filter,
    terms: readonly string[],
    forRecall = false,
    includeTopics = true,
    repoTag?: string,
  ) {
    if (terms.length === 0) return [];
    return yield* sql<MemoryRow & { approximate: number }>`
      WITH candidate_window AS MATERIALIZED (
        SELECT m.memory_id, m.updated_at
        FROM cross_project_memory_terms t INDEXED BY cross_project_memory_term_lookup
        JOIN cross_project_memories m ON m.memory_id = t.memory_id
        WHERE t.scope_key = ${scopeKey(target)} AND t.status = ${filter.status ?? "active"}
          AND m.profile = ${profile}
          AND t.term IN ${sql.in(terms)} AND ${targetClause(target)} AND ${visible}
          ${repositoryScopeClause(target, repoTag)}
          ${filterClause(filter)}
          ${forRecall ? sql`AND m.confidence IN ('medium', 'high')` : sql``}
        GROUP BY m.memory_id
        ORDER BY m.updated_at DESC, m.memory_id
        LIMIT ${candidateLimit + 1}
      ), candidates AS (
        SELECT * FROM candidate_window ORDER BY updated_at DESC, memory_id LIMIT ${candidateLimit}
      ), ranked AS (
        SELECT c.memory_id, MAX(t.in_title) AS has_title, MAX(t.in_body) AS has_body, COUNT(*) AS matches
        FROM candidates c JOIN cross_project_memory_terms t ON t.memory_id = c.memory_id
        WHERE t.term IN ${sql.in(terms)}
        GROUP BY c.memory_id
      )
      SELECT ${columns(forRecall ? "full" : "excerpt", includeTopics)},
        (SELECT COUNT(*) > ${candidateLimit} FROM candidate_window) AS approximate
      FROM ranked r JOIN cross_project_memories m ON m.memory_id = r.memory_id
      ORDER BY
        ${forRecall ? sql`m.pinned DESC,` : sql``}
        r.has_title DESC, r.has_body DESC, m.pinned DESC, r.matches DESC, m.updated_at DESC, m.memory_id
    `;
  });

  const search = Effect.fn("CrossProjectMemory.search")(
    function* (input: MemorySearchInput, options?: MemoryProfileScopeOptions) {
      const terms = memoryQueryTerms(input.query);
      if (terms === undefined) return yield* new MemoryError({ reason: "invalid_input" });
      if (input.scope === "project") yield* checkProject(input.projectId);
      const topic = yield* checkedTopic(input.topic);
      const profile = yield* resolveProfile({
        projectId: input.scope === "project" ? input.projectId : undefined,
        profile: options?.profile,
      });
      const repoTag =
        input.scope === "project"
          ? yield* resolveRepositoryTag({
              projectId: input.projectId,
              repositoryIdentity: options?.repositoryIdentity,
            })
          : undefined;
      const rows = yield* matchRows(
        input,
        profile,
        { ...input, ...(topic === undefined ? {} : { topic }) },
        terms,
        false,
        true,
        repoTag,
      );
      const binding = [
        "search",
        profile,
        repoTag,
        scopeKey(input),
        input.kind,
        input.status ?? "active",
        topic,
        input.query,
        rows.map(({ id, revision }) => [id, revision]),
        rows[0]?.approximate ?? 0,
      ];
      const cursor = yield* readCursor(input.cursor, binding);
      const offset = cursor === undefined ? 0 : rows.findIndex((row) => row.id === cursor.id) + 1;
      if (cursor !== undefined && offset === 0)
        return yield* new MemoryError({ reason: "invalid_input" });
      const limit = input.limit ?? 20;
      const end = rows.length > offset + limit ? rows[offset + limit - 1] : undefined;
      return {
        memories: rows.slice(offset, offset + limit).map((row) => rowSummary(rowDetail(row))),
        nextCursor: end === undefined ? null : yield* makeCursor(end, binding),
        approximate: rows[0]?.approximate === 1,
      };
    },
    NodeSqliteClient.readOnly,
    mapStorage,
  );

  const readPolicy = Effect.fn("CrossProjectMemory.readPolicy")(function* (
    input: MemoryGetPolicyInput,
  ) {
    const [envRow] = yield* sql<{
      agentsEnabled: number;
      strictProjectIsolation: number;
      revision: number;
    }>`
      SELECT agents_enabled AS agentsEnabled, strict_project_isolation AS strictProjectIsolation, revision
      FROM cross_project_memory_environment_settings WHERE singleton = 1
    `;
    const environment = {
      agentsEnabled: envRow?.agentsEnabled === 1,
      strictProjectIsolation: envRow?.strictProjectIsolation !== 0,
      revision: envRow?.revision ?? 0,
    };
    if (input.scope === "environment")
      return { environment, project: null, effectiveRecallMode: "off" } as const;
    const { archivedAt } = yield* checkProject(input.projectId);
    const [projectRow] = yield* sql<{
      recallMode: NonNullable<MemoryPolicy["project"]>["recallMode"];
      allowAgentWrites: number;
      revision: number;
    }>`
      SELECT recall_mode AS recallMode, allow_agent_writes AS allowAgentWrites, revision
      FROM cross_project_memory_project_settings WHERE project_id = ${input.projectId}
    `;
    const project = {
      projectId: input.projectId,
      recallMode: projectRow?.recallMode ?? "off",
      allowAgentWrites: projectRow?.allowAgentWrites === 1,
      revision: projectRow?.revision ?? 0,
    } as const;
    const effectiveRecallMode =
      !environment.agentsEnabled || archivedAt !== null || project.recallMode === "off"
        ? "off"
        : environment.strictProjectIsolation
          ? "project-only"
          : project.recallMode;
    return { environment, project, effectiveRecallMode } satisfies MemoryPolicy;
  });

  const getPolicy = Effect.fn("CrossProjectMemory.getPolicy")(
    function* (input: MemoryGetPolicyInput) {
      return yield* readPolicy(input);
    },
    NodeSqliteClient.readOnly,
    mapStorage,
  );

  const setPolicy = Effect.fn("CrossProjectMemory.setPolicy")(
    function* (input: MemorySetPolicyInput) {
      if (Object.keys(input.patch).length === 0)
        return yield* new MemoryError({ reason: "invalid_input" });
      const current = yield* readPolicy(input);
      const { expectedRevision } = input;
      if (input.scope === "environment") {
        if (current.environment.revision !== expectedRevision)
          return yield* new MemoryError({ reason: "revision_conflict" });
        const next = { ...current.environment, ...input.patch };
        const changed = yield* sql`
        INSERT INTO cross_project_memory_environment_settings (singleton, agents_enabled, strict_project_isolation, revision)
        VALUES (1, ${Number(next.agentsEnabled)}, ${Number(next.strictProjectIsolation)}, 1)
        ON CONFLICT (singleton) DO UPDATE SET agents_enabled = excluded.agents_enabled,
          strict_project_isolation = excluded.strict_project_isolation, revision = revision + 1
        WHERE revision = ${expectedRevision} RETURNING revision
      `;
        if (changed.length === 0) return yield* new MemoryError({ reason: "revision_conflict" });
      } else {
        if (current.project?.revision !== expectedRevision)
          return yield* new MemoryError({ reason: "revision_conflict" });
        const next = { ...current.project, ...input.patch };
        const changed = yield* sql`
        INSERT INTO cross_project_memory_project_settings (project_id, recall_mode, allow_agent_writes, revision)
        VALUES (${next.projectId}, ${next.recallMode}, ${Number(next.allowAgentWrites)}, 1)
        ON CONFLICT (project_id) DO UPDATE SET recall_mode = excluded.recall_mode,
          allow_agent_writes = excluded.allow_agent_writes, revision = revision + 1
        WHERE revision = ${expectedRevision} RETURNING revision
      `;
        if (changed.length === 0) return yield* new MemoryError({ reason: "revision_conflict" });
      }
      return yield* readPolicy(input);
    },
    sql.withTransaction,
    mapStorage,
  );

  const searchForAgent: CrossProjectMemory["Service"]["searchForAgent"] = Effect.fn(
    "CrossProjectMemory.searchForAgent",
  )(
    function* (
      { projectId, recallMode, profile: explicitProfile, repositoryIdentity, providerDriver },
      query,
    ) {
      const terms = memoryQueryTerms(query);
      if (terms === undefined) return yield* new MemoryError({ reason: "invalid_input" });
      const disallowedProjects = yield* resolveDisallowedProjectIdsForDriver(providerDriver);
      const profile = yield* resolveProfile({ projectId, profile: explicitProfile });
      const repoTag = yield* resolveRepositoryTag({ projectId, repositoryIdentity });
      const project = disallowedProjects.has(projectId)
        ? []
        : yield* matchRows(
            { scope: "project", projectId },
            profile,
            {},
            terms,
            false,
            false,
            repoTag,
          );
      const global =
        recallMode === "project-and-global"
          ? yield* matchRows({ scope: "global" }, profile, {}, terms, false, false)
          : [];
      const permitted = [...project, ...global].filter((row) =>
        isRowAllowedForDriver(row, disallowedProjects),
      );
      return takeCleanRows(permitted, 5).map(
        ({ id, kind, title, content, revision, projectId }) => ({
          id,
          kind,
          title,
          excerpt: memoryExcerpt(content),
          revision,
          scope: projectId === null ? ("global" as const) : ("project" as const),
        }),
      );
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    mapStorage,
  );

  const pinnedReferences = Effect.fn("CrossProjectMemory.pinnedReferences")(function* (
    target: MemoryTarget,
    profile: EnvironmentProfileId,
    repoTag?: string,
  ) {
    return yield* sql<MemoryRow>`
      SELECT ${columns("full")} FROM cross_project_memories m
      WHERE ${targetClause(target)} AND m.profile = ${profile} AND ${visible} ${repositoryScopeClause(target, repoTag)} AND m.status = 'active' AND m.pinned = 1
        AND m.kind IN ('preference', 'convention') AND m.confidence IN ('medium', 'high')
      ORDER BY m.updated_at DESC, m.memory_id LIMIT 2
    `;
  });

  const saveWorkflowLesson: CrossProjectMemory["Service"]["saveWorkflowLesson"] = Effect.fn(
    "CrossProjectMemory.saveWorkflowLesson",
  )(
    function* (projectId, input) {
      const { project } = yield* readPolicy({ scope: "project", projectId });
      if (
        project?.allowAgentWrites !== true ||
        (yield* checkProject(projectId)).archivedAt !== null
      )
        return null;
      const profile = yield* resolveProfile({ projectId, profile: input.profile });
      const { memory } = yield* saveInternal(
        { scope: "project", projectId, kind: "lesson", title: input.title, content: input.content },
        "workflow",
        { observation: input, profile },
      );
      return memory.id;
    },
    sql.withTransaction,
    mapStorage,
  );

  const selectLessonRefs: CrossProjectMemory["Service"]["selectLessonRefs"] = Effect.fn(
    "CrossProjectMemory.selectLessonRefs",
  )(
    function* (projectId, query, options) {
      const target = { scope: "project", projectId } as const;
      const { effectiveRecallMode } = yield* readPolicy(target);
      if (effectiveRecallMode === "off") return { memoryIds: [], count: 0, effectiveRecallMode };
      const disallowedProjects = yield* resolveDisallowedProjectIdsForDriver(
        options?.providerDriver,
      );
      const profile = yield* resolveProfile({ projectId, profile: options?.profile });
      const repoTag = yield* resolveRepositoryTag({
        projectId,
        repositoryIdentity: options?.repositoryIdentity,
      });
      const terms = memoryQueryTerms(memoryExcerpt(query)) ?? [];
      const matches = disallowedProjects.has(projectId)
        ? []
        : yield* matchRows(target, profile, { kind: "lesson" }, terms, true, false, repoTag);
      const global =
        effectiveRecallMode === "project-and-global"
          ? yield* matchRows({ scope: "global" }, profile, { kind: "lesson" }, terms, true, false)
          : [];
      const permitted = [...matches, ...global].filter((row) =>
        isRowAllowedForDriver(row, disallowedProjects),
      );
      const memoryIds = takeCleanRows(permitted, 5).map((entry) => entry.id);
      return { memoryIds, count: memoryIds.length, effectiveRecallMode };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    mapStorage,
  );

  const buildPromptDigest = Effect.fn("CrossProjectMemory.buildPromptDigest")(
    function* (
      {
        projectId,
        recallMode,
        profile: explicitProfile,
        repositoryIdentity,
        providerDriver,
      }: RecallAuthority,
      { query, byteBudget }: { readonly query: string; readonly byteBudget: number },
    ) {
      if (!Number.isSafeInteger(byteBudget) || byteBudget <= 0) return emptyDigest;
      const target = { scope: "project", projectId } as const;
      const policy = yield* readPolicy(target).pipe(
        Effect.catchTags({
          MemoryError: (error) =>
            error.reason === "not_found" ? Effect.undefined : Effect.fail(error),
        }),
      );
      if (policy === undefined || policy.effectiveRecallMode === "off") return emptyDigest;
      const disallowedProjects = yield* resolveDisallowedProjectIdsForDriver(providerDriver);
      const profile = yield* resolveProfile({ projectId, profile: explicitProfile });
      const repoTag = yield* resolveRepositoryTag({ projectId, repositoryIdentity });
      const global = { scope: "global" } as const;
      const includeGlobal =
        recallMode === "project-and-global" && policy.effectiveRecallMode === "project-and-global";
      // The provider's prompt may be much longer than the explicit search API permits.
      const terms = memoryQueryTerms(memoryExcerpt(query)) ?? [];
      const projectMatches = disallowedProjects.has(projectId)
        ? []
        : (yield* matchRows(target, profile, {}, terms, true, true, repoTag)).filter((row) =>
            isRowAllowedForDriver(row, disallowedProjects),
          );
      const globalMatches = includeGlobal
        ? (yield* matchRows(global, profile, {}, terms, true)).filter((row) =>
            isRowAllowedForDriver(row, disallowedProjects),
          )
        : [];
      if (projectMatches.length + globalMatches.length > 0) {
        const matched = renderMemoryDigest(digestRows(projectMatches, globalMatches), byteBudget);
        if (matched.bytes > 0) return matched;
      }
      const projectPins = disallowedProjects.has(projectId)
        ? []
        : (yield* pinnedReferences(target, profile, repoTag)).filter((row) =>
            isRowAllowedForDriver(row, disallowedProjects),
          );
      const globalPins =
        includeGlobal && projectPins.length < 2
          ? (yield* pinnedReferences(global, profile)).filter((row) =>
              isRowAllowedForDriver(row, disallowedProjects),
            )
          : [];
      return renderMemoryDigest(
        [...projectPins, ...globalPins].slice(0, 2).map(rowDetail),
        byteBudget,
      );
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    mapStorage,
  );

  return CrossProjectMemory.of({
    save,
    saveForAgent,
    saveWorkflowLesson,
    selectLessonRefs,
    forgetForAgent,
    searchForAgent,
    list,
    search,
    get,
    update,
    archive,
    restore,
    consolidate,
    getPolicy,
    setPolicy,
    buildPromptDigest,
    resolveProfile,
    resolveRepositoryIdentity,
    resolveRepositoryTopicTag: resolveRepositoryTag,
    currentProfile,
  });
});

export const purgeProjectMemories = Effect.fn("CrossProjectMemory.purgeProjectMemories")(function* (
  projectId: ProjectId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      // Clear self-referential supersedes_id links before deleting so SQLite FK checks pass.
      yield* sql`
          UPDATE cross_project_memories
          SET supersedes_id = NULL
          WHERE project_id = ${projectId}
            OR supersedes_id IN (
              SELECT memory_id FROM cross_project_memories WHERE project_id = ${projectId}
            )
        `;
      yield* sql`
          DELETE FROM cross_project_memories
          WHERE project_id = ${projectId}
        `;
      yield* sql`
          DELETE FROM cross_project_memory_project_settings
          WHERE project_id = ${projectId}
        `;
    }),
  );
});

export const layer = Layer.effect(CrossProjectMemory, make);
