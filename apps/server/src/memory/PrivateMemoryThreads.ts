import {
  AuthMemoryReadScope,
  AuthMemoryWriteScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type AuthSessionId,
  type EnvironmentProfileId,
  type MemoryRecallMode,
  type MemoryRecallScope,
  type ProjectId,
  type ProviderDriverKind,
  type RunAttemptId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as CrossProjectMemory from "./CrossProjectMemory.ts";

export const PrivateThreadAudience = Context.Reference("t3/memory/PrivateThreadAudience", {
  defaultValue: () => true,
});

export const PrivateThreadIntake = Context.Reference<
  | {
      readonly sessionId: AuthSessionId;
      readonly optIn?: true;
      readonly recallScope?: MemoryRecallScope;
    }
  | undefined
>("t3/memory/PrivateThreadIntake", { defaultValue: () => undefined });

export const canReadPrivateThreads = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  scopes.includes(AuthMemoryReadScope) && scopes.includes(AuthOrchestrationReadScope);

export const visibleThread = (
  sql: SqlClient.SqlClient,
  column: `${string}.${string}`,
  allowed: boolean,
) => {
  if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/iu.test(column)) {
    throw new Error("Private thread visibility requires a qualified outer column.");
  }
  return allowed
    ? sql`1`
    : sql`NOT EXISTS (
        SELECT 1 FROM cross_project_memory_private_threads memory_fence
        WHERE memory_fence.thread_id = ${sql(column)}
      )`;
};

export class PrivateMemoryThreadError extends Schema.TaggedError<
  PrivateMemoryThreadError,
  { readonly brand: unique symbol }
>()("PrivateMemoryThreadError", {
  reason: Schema.Literals(["denied", "policy-changed", "policy-tightened", "unavailable"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    switch (this.reason) {
      case "denied":
        return "Private memory thread access was denied.";
      case "policy-changed":
        return "Memory policy changed. Review the current recall scope before sending.";
      case "policy-tightened":
        return "Memory policy changed. Start a fresh thread to continue.";
      case "unavailable":
        return "Private memory thread authorization is unavailable.";
    }
  }
}

export interface MemoryRun {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
}

export interface AuthorizedMemoryRun {
  readonly recallMode: Exclude<MemoryRecallMode, "off">;
  readonly profile: EnvironmentProfileId;
  readonly repositoryIdentity?: string;
}

export class PrivateMemoryThreads extends Context.Service<
  PrivateMemoryThreads,
  {
    readonly isPrivate: (threadId: ThreadId) => Effect.Effect<boolean, PrivateMemoryThreadError>;
    readonly isPrivateNativeThread: (
      driver: ProviderDriverKind,
      nativeId: string,
    ) => Effect.Effect<boolean, PrivateMemoryThreadError>;
    readonly recordNativeThread: (
      threadId: ThreadId,
      driver: ProviderDriverKind,
      nativeId: string,
    ) => Effect.Effect<void, PrivateMemoryThreadError>;
    readonly isPrivateAttachment: (
      attachmentId: string,
      exceptThreadId?: ThreadId,
    ) => Effect.Effect<boolean, PrivateMemoryThreadError>;
    readonly filterVisible: (
      threadIds: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlySet<ThreadId>, PrivateMemoryThreadError>;
    readonly createFence: (
      threadId: ThreadId,
      projectId: ProjectId,
      sessionId: AuthSessionId,
      at: DateTime.Utc,
      recallScope?: MemoryRecallScope,
    ) => Effect.Effect<void, PrivateMemoryThreadError>;
    readonly inheritFence: (
      threadId: ThreadId,
      parentId: ThreadId,
      projectId: ProjectId,
      at: DateTime.Utc,
    ) => Effect.Effect<void, PrivateMemoryThreadError>;
    readonly checkContinuation: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, PrivateMemoryThreadError>;
    readonly recordRun: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly sessionId: AuthSessionId;
      readonly at: DateTime.Utc;
    }) => Effect.Effect<void, PrivateMemoryThreadError>;
    readonly clearRun: (runId: RunId) => Effect.Effect<void, PrivateMemoryThreadError>;
    readonly hasRunGrant: (runId: RunId) => Effect.Effect<boolean, PrivateMemoryThreadError>;
    readonly authorizeRun: (
      run: MemoryRun,
      write?: boolean,
    ) => Effect.Effect<AuthorizedMemoryRun, PrivateMemoryThreadError>;
    readonly admitRecall: (
      run: MemoryRun,
      mode: Exclude<MemoryRecallMode, "off">,
      write?: boolean,
    ) => Effect.Effect<void, PrivateMemoryThreadError>;
  }
>()("t3/memory/PrivateMemoryThreads") {}

const denied = () => new PrivateMemoryThreadError({ reason: "denied" });

const storage = <A, R>(effect: Effect.Effect<A, SqlError.SqlError | PrivateMemoryThreadError, R>) =>
  effect.pipe(
    Effect.catchTags({
      SqlError: (cause) =>
        Effect.fail(new PrivateMemoryThreadError({ reason: "unavailable", cause })),
    }),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memory = yield* CrossProjectMemory.CrossProjectMemory;
  const sessions = yield* SessionStore.SessionStore;

  yield* sql`
    CREATE TABLE IF NOT EXISTS cross_project_memory_private_thread_scopes (
      thread_id TEXT NOT NULL PRIMARY KEY REFERENCES cross_project_memory_private_threads (thread_id) ON DELETE CASCADE,
      repository_identity TEXT
    )
  `.pipe(Effect.ignore);

  const fence = Effect.fn("PrivateMemoryThreads.fence")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{
      projectId: ProjectId;
      combined: number;
      profile: EnvironmentProfileId;
      hasRepoScope: number;
      repositoryIdentity: string | null;
    }>`
      SELECT f.project_id AS projectId, f.admitted_combined AS combined, f.profile,
        CASE WHEN s.thread_id IS NOT NULL THEN 1 ELSE 0 END AS hasRepoScope,
        s.repository_identity AS repositoryIdentity
      FROM cross_project_memory_private_threads f
      LEFT JOIN cross_project_memory_private_thread_scopes s ON s.thread_id = f.thread_id
      WHERE f.thread_id = ${threadId}
    `;
    return row;
  }, storage);

  const isPrivate = Effect.fn("PrivateMemoryThreads.isPrivate")(
    (threadId: ThreadId) => fence(threadId).pipe(Effect.map((row) => row !== undefined)),
    NodeSqliteClient.readOnly,
  );

  const isPrivateNativeThread = Effect.fn("PrivateMemoryThreads.isPrivateNativeThread")(
    function* (driver: ProviderDriverKind, nativeId: string) {
      const rows = yield* sql`
        SELECT 1 FROM cross_project_memory_private_native_threads
        WHERE driver = ${driver} AND native_id = ${nativeId}
      `;
      return rows.length !== 0;
    },
    NodeSqliteClient.readOnly,
    storage,
  );

  const recordNativeThread = Effect.fn("PrivateMemoryThreads.recordNativeThread")(function* (
    threadId: ThreadId,
    driver: ProviderDriverKind,
    nativeId: string,
  ) {
    yield* sql`
        INSERT INTO cross_project_memory_private_native_threads (driver, native_id)
        SELECT ${driver}, ${nativeId} FROM cross_project_memory_private_threads
        WHERE thread_id = ${threadId} ON CONFLICT DO NOTHING
      `;
  }, storage);

  const isPrivateAttachment = Effect.fn("PrivateMemoryThreads.isPrivateAttachment")(
    function* (attachmentId: string, exceptThreadId?: ThreadId) {
      const segment = parseThreadSegmentFromAttachmentId(attachmentId);
      if (segment === null) return false;
      const rows = yield* sql`
      SELECT 1 FROM cross_project_memory_private_threads
      WHERE attachment_segment = ${segment}
        ${exceptThreadId === undefined ? sql`` : sql`AND thread_id <> ${exceptThreadId}`}
      LIMIT 1
    `;
      return rows.length !== 0;
    },
    NodeSqliteClient.readOnly,
    storage,
  );

  const filterVisible = Effect.fn("PrivateMemoryThreads.filterVisible")(
    function* (threadIds: ReadonlyArray<ThreadId>) {
      if (threadIds.length === 0) return new Set<ThreadId>();
      const hidden = new Set(
        (yield* sql<{ thread_id: ThreadId }>`
      SELECT thread_id FROM cross_project_memory_private_threads
      WHERE thread_id IN ${sql.in(threadIds)}
    `).map((row) => row.thread_id),
      );
      return new Set(threadIds.filter((id) => !hidden.has(id)));
    },
    NodeSqliteClient.readOnly,
    storage,
  );

  const policy = Effect.fn("PrivateMemoryThreads.policy")((projectId: ProjectId) =>
    memory
      .getPolicy({ scope: "project", projectId })
      .pipe(
        Effect.mapError((cause) => new PrivateMemoryThreadError({ reason: "unavailable", cause })),
      ),
  );

  const profileForProject = Effect.fn("PrivateMemoryThreads.profileForProject")(
    (projectId: ProjectId) =>
      (Object.hasOwn(memory, "resolveProfile") && memory.resolveProfile !== undefined
        ? memory.resolveProfile({ projectId })
        : memory.currentProfile
      ).pipe(
        Effect.mapError((cause) => new PrivateMemoryThreadError({ reason: "unavailable", cause })),
      ),
  );

  const repositoryIdentityForProject = Effect.fn(
    "PrivateMemoryThreads.repositoryIdentityForProject",
  )((projectId: ProjectId) =>
    (Object.hasOwn(memory, "resolveRepositoryIdentity") &&
    memory.resolveRepositoryIdentity !== undefined
      ? memory.resolveRepositoryIdentity({ projectId })
      : Effect.succeed<string | undefined>(undefined)
    ).pipe(
      Effect.mapError((cause) => new PrivateMemoryThreadError({ reason: "unavailable", cause })),
    ),
  );

  const repositoryScopeMatches = (
    hasRepoScope: number,
    pinnedRepositoryIdentity: string | null,
    activeRepositoryIdentity: string | undefined,
  ): boolean =>
    hasRepoScope === 0 ? true : pinnedRepositoryIdentity === (activeRepositoryIdentity ?? null);

  const scopes = Effect.fn("PrivateMemoryThreads.scopes")((sessionId: AuthSessionId) =>
    sessions
      .firstPartyScopes(sessionId)
      .pipe(
        Effect.mapError((cause) => new PrivateMemoryThreadError({ reason: "unavailable", cause })),
      ),
  );

  const createFence: PrivateMemoryThreads["Service"]["createFence"] = Effect.fn(
    "PrivateMemoryThreads.createFence",
  )(function* (threadId, projectId, sessionId, at, recallScope) {
    if (!canReadPrivateThreads(yield* scopes(sessionId))) return yield* denied();
    const effective = (yield* policy(projectId)).effectiveRecallMode;
    if (
      effective === "off" ||
      (effective === "project-and-global" && recallScope === "project-only")
    ) {
      return yield* new PrivateMemoryThreadError({ reason: "policy-changed" });
    }
    const profile = yield* profileForProject(projectId);
    const repositoryIdentity = yield* repositoryIdentityForProject(projectId);
    yield* sql`
      INSERT INTO cross_project_memory_private_threads (thread_id, project_id, profile, created_at, attachment_segment)
      VALUES (${threadId}, ${projectId}, ${profile}, ${DateTime.formatIso(at)}, ${toSafeThreadAttachmentSegment(threadId)})
    `;
    yield* sql`
      INSERT INTO cross_project_memory_private_thread_scopes (thread_id, repository_identity)
      VALUES (${threadId}, ${repositoryIdentity ?? null})
      ON CONFLICT(thread_id) DO UPDATE SET repository_identity = excluded.repository_identity
    `;
  }, storage);

  const inheritFence = Effect.fn("PrivateMemoryThreads.inheritFence")(function* (
    threadId: ThreadId,
    parentId: ThreadId,
    projectId: ProjectId,
    at: DateTime.Utc,
  ) {
    yield* sql`
      INSERT INTO cross_project_memory_private_threads
        (thread_id, project_id, admitted_combined, profile, created_at, attachment_segment)
      SELECT ${threadId}, ${projectId}, admitted_combined, profile, ${DateTime.formatIso(at)}, ${toSafeThreadAttachmentSegment(threadId)}
      FROM cross_project_memory_private_threads WHERE thread_id = ${parentId}
      ON CONFLICT(thread_id) DO NOTHING
    `;
    yield* sql`
      INSERT INTO cross_project_memory_private_thread_scopes (thread_id, repository_identity)
      SELECT ${threadId}, repository_identity
      FROM cross_project_memory_private_thread_scopes WHERE thread_id = ${parentId}
      ON CONFLICT(thread_id) DO NOTHING
    `;
  }, storage);

  const checkContinuation = Effect.fn("PrivateMemoryThreads.checkContinuation")(function* (
    threadId: ThreadId,
  ) {
    const row = yield* fence(threadId);
    if (row === undefined) return false;
    const activeProfile = yield* profileForProject(row.projectId);
    const activeRepo = yield* repositoryIdentityForProject(row.projectId);
    if (
      row.profile !== activeProfile ||
      !repositoryScopeMatches(row.hasRepoScope, row.repositoryIdentity, activeRepo) ||
      (row.combined === 1 &&
        (yield* policy(row.projectId)).effectiveRecallMode !== "project-and-global")
    ) {
      return yield* new PrivateMemoryThreadError({ reason: "policy-tightened" });
    }
    return true;
  }, NodeSqliteClient.readOnly);

  const recordRun: PrivateMemoryThreads["Service"]["recordRun"] = Effect.fn(
    "PrivateMemoryThreads.recordRun",
  )(function* ({ threadId, runId, sessionId, at }) {
    const row = yield* fence(threadId);
    if (row === undefined || !canReadPrivateThreads(yield* scopes(sessionId))) return;
    const activeProfile = yield* profileForProject(row.projectId);
    const activeRepo = yield* repositoryIdentityForProject(row.projectId);
    if (
      row.profile !== activeProfile ||
      !repositoryScopeMatches(row.hasRepoScope, row.repositoryIdentity, activeRepo)
    ) {
      return;
    }
    if ((yield* policy(row.projectId)).effectiveRecallMode === "off") return;
    yield* sql`
      INSERT INTO cross_project_memory_run_grants (run_id, thread_id, project_id, session_id, created_at)
      VALUES (${runId}, ${threadId}, ${row.projectId}, ${sessionId}, ${DateTime.formatIso(at)})
    `;
  }, storage);

  const clearRun = Effect.fn("PrivateMemoryThreads.clearRun")(
    (runId: RunId) =>
      sql`DELETE FROM cross_project_memory_run_grants WHERE run_id = ${runId}`.pipe(Effect.asVoid),
    storage,
  );

  const hasRunGrant = Effect.fn("PrivateMemoryThreads.hasRunGrant")(
    function* (runId: RunId) {
      const rows =
        yield* sql`SELECT 1 FROM cross_project_memory_run_grants WHERE run_id = ${runId}`;
      return rows.length !== 0;
    },
    NodeSqliteClient.readOnly,
    storage,
  );

  const authorizeRun = Effect.fn("PrivateMemoryThreads.authorizeRun")(function* (
    run: MemoryRun,
    write = false,
  ) {
    const [grant] = yield* sql<{
      sessionId: AuthSessionId;
      interaction: string | null;
      runtime: string | null;
      combined: number;
      profile: EnvironmentProfileId;
      hasRepoScope: number;
      repositoryIdentity: string | null;
      initialRecallScope: MemoryRecallScope | null;
    }>`
      SELECT g.session_id AS sessionId, f.admitted_combined AS combined, f.profile AS profile,
        CASE WHEN s.thread_id IS NOT NULL THEN 1 ELSE 0 END AS hasRepoScope,
        s.repository_identity AS repositoryIdentity,
        t.interaction_mode AS interaction, t.runtime_mode AS runtime,
        CASE WHEN r.ordinal = 1 THEN json_extract(t.payload_json, '$.initialMemoryRecallScope') END AS initialRecallScope
      FROM cross_project_memory_run_grants g
      JOIN cross_project_memory_private_threads f ON f.thread_id = g.thread_id AND f.project_id = g.project_id
      LEFT JOIN cross_project_memory_private_thread_scopes s ON s.thread_id = f.thread_id
      JOIN orchestration_v2_projection_threads t ON t.thread_id = g.thread_id AND t.project_id = g.project_id
      JOIN orchestration_v2_projection_runs r ON r.run_id = g.run_id AND r.thread_id = t.thread_id
      JOIN orchestration_v2_projection_run_attempts a
        ON a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
      WHERE g.run_id = ${run.runId} AND g.thread_id = ${run.threadId} AND g.project_id = ${run.projectId}
        AND a.attempt_id = ${run.attemptId} AND a.status = 'running' AND r.status = 'running'
        AND a.run_id = r.run_id AND a.thread_id = t.thread_id
        AND json_extract(a.payload_json, '$.reason') IS NOT 'steering_restart'
        AND json_type(a.payload_json, '$.authorizedRemoteWorkspace') IS NOT 'object'
        AND json_extract(a.payload_json, '$.remoteWorkspaceTarget') IS NULL
        AND t.deleted_at IS NULL AND t.archived_at IS NULL
    `;
    if (grant === undefined) return yield* denied();
    const activeProfile = yield* profileForProject(run.projectId);
    const activeRepo = yield* repositoryIdentityForProject(run.projectId);
    if (
      grant.profile !== activeProfile ||
      !repositoryScopeMatches(grant.hasRepoScope, grant.repositoryIdentity, activeRepo)
    ) {
      return yield* denied();
    }
    const current = yield* policy(run.projectId);
    if (
      current.effectiveRecallMode === "off" ||
      (grant.combined === 1 && current.effectiveRecallMode !== "project-and-global") ||
      (write &&
        (!current.project?.allowAgentWrites ||
          grant.interaction !== "default" ||
          grant.runtime === "approval-required"))
    )
      return yield* denied();
    const live = yield* scopes(grant.sessionId);
    if (!canReadPrivateThreads(live) || (write && !live.includes(AuthMemoryWriteScope))) {
      return yield* denied();
    }
    return {
      recallMode:
        grant.initialRecallScope === "project-only" ? "project-only" : current.effectiveRecallMode,
      profile: grant.profile,
      ...(activeRepo === undefined ? {} : { repositoryIdentity: activeRepo }),
    };
  }, storage);

  const admitRecall = Effect.fn("PrivateMemoryThreads.admitRecall")(
    function* (run: MemoryRun, mode: Exclude<MemoryRecallMode, "off">, write = false) {
      const current = yield* authorizeRun(run, write);
      if (current.recallMode !== mode) return yield* denied();
      if (current.recallMode === "project-and-global") {
        yield* sql`
        UPDATE cross_project_memory_private_threads SET admitted_combined = 1
        WHERE thread_id = ${run.threadId} AND project_id = ${run.projectId} AND admitted_combined = 0
      `;
      }
    },
    sql.withTransaction,
    storage,
  );

  return PrivateMemoryThreads.of({
    isPrivate,
    isPrivateAttachment,
    isPrivateNativeThread,
    recordNativeThread,
    filterVisible,
    createFence,
    inheritFence,
    checkContinuation,
    recordRun,
    clearRun,
    hasRunGrant,
    authorizeRun,
    admitRecall,
  });
});

export const layer = Layer.effect(PrivateMemoryThreads, make);
