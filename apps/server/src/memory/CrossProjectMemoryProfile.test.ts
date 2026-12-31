import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthMemoryReadScope,
  AuthMemoryWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  DEFAULT_ENVIRONMENT_PROFILE,
  DEFAULT_SERVER_SETTINGS,
  OptimizationProposalId,
  ProjectId,
  RunAttemptId,
  RunId,
  ServerSettingsError,
  ThreadId,
  type EnvironmentProfileId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as OptimizationProposals from "../proposals/OptimizationProposals.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowLessons from "../workflows/WorkflowLessons.ts";
import * as CrossProjectMemory from "./CrossProjectMemory.ts";
import * as PrivateMemoryThreads from "./PrivateMemoryThreads.ts";

const projectId = ProjectId.make("profile-memory-project");
const threadId = ThreadId.make("profile-memory-thread");
const childThreadId = ThreadId.make("profile-memory-child-thread");
const runId = RunId.make("profile-memory-run");
const attemptId = RunAttemptId.make("profile-memory-attempt");
const sessionId = AuthSessionId.make("profile-memory-owner");

const withProfileMemory = <A, E, R>(
  program: (controls: {
    readonly setProfile: (profile: EnvironmentProfileId) => Effect.Effect<void>;
    readonly setProjectProfileOverride: (
      override: EnvironmentProfileId | undefined,
    ) => Effect.Effect<void>;
    readonly setProjectRepositoryIdentity: (repo: string | undefined) => Effect.Effect<void>;
    readonly setSettingsError: (fail: boolean) => Effect.Effect<void>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const profileRef = yield* Ref.make<EnvironmentProfileId>(DEFAULT_ENVIRONMENT_PROFILE);
    const projectProfileRef = yield* Ref.make<EnvironmentProfileId | undefined>(undefined);
    const projectRepoRef = yield* Ref.make<string | undefined>(undefined);
    const failRef = yield* Ref.make(false);
    const setProfile = (profile: EnvironmentProfileId) => Ref.set(profileRef, profile);
    const setProjectProfileOverride = (override: EnvironmentProfileId | undefined) =>
      Ref.set(projectProfileRef, override);
    const setProjectRepositoryIdentity = (repo: string | undefined) =>
      Ref.set(projectRepoRef, repo);
    const setSettingsError = (fail: boolean) => Ref.set(failRef, fail);

    const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.gen(function* () {
        if (yield* Ref.get(failRef)) {
          return yield* new ServerSettingsError({
            settingsPath: "<memory>",
            operation: "read-file",
            cause: new Error("settings unreadable"),
          });
        }
        const profile = yield* Ref.get(profileRef);
        const projectProfile = yield* Ref.get(projectProfileRef);
        const projectRepo = yield* Ref.get(projectRepoRef);
        return {
          ...DEFAULT_SERVER_SETTINGS,
          environmentProfile: { profile },
          ...(projectProfile === undefined && projectRepo === undefined
            ? {}
            : {
                projectSettingsOverrides: {
                  [projectId]: {
                    ...(projectProfile === undefined ? {} : { profileId: projectProfile }),
                    ...(projectRepo === undefined ? {} : { repositoryIdentity: projectRepo }),
                  } as (typeof DEFAULT_SERVER_SETTINGS)["projectSettingsOverrides"][ProjectId],
                },
              }),
        };
      }),
    });

    const database = Layer.effectDiscard(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* runMigrations();
        yield* sql`
          INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Demo', '/repo', '[]', '', '')
        `;
      }),
    ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

    const memoryLayer = CrossProjectMemory.layer.pipe(
      Layer.provideMerge(database),
      Layer.provideMerge(settingsLayer),
      Layer.provide(NodeCrypto.layer),
    );
    const sessionsLayer = Layer.mock(SessionStore.SessionStore)({
      cookieName: "profile-memory-test",
      legacyCookieName: undefined,
      firstPartyScopes: () =>
        Effect.succeed([AuthOrchestrationReadScope, AuthMemoryReadScope, AuthMemoryWriteScope]),
    });
    const privateThreadsLayer = PrivateMemoryThreads.layer.pipe(
      Layer.provideMerge(memoryLayer),
      Layer.provide(sessionsLayer),
    );
    const proposalsLayer = OptimizationProposals.layer.pipe(
      Layer.provideMerge(memoryLayer),
      Layer.provide(NodeCrypto.layer),
    );
    const lessonsLayer = WorkflowLessons.layer.pipe(
      Layer.provideMerge(proposalsLayer),
      Layer.provideMerge(memoryLayer),
    );

    return yield* program({
      setProfile,
      setProjectProfileOverride,
      setProjectRepositoryIdentity,
      setSettingsError,
    }).pipe(Effect.provide(Layer.mergeAll(privateThreadsLayer, lessonsLayer)));
  });

describe("CrossProjectMemory environment profile isolation", () => {
  it.effect(
    "isolates global and project memories, deduplication, cursors, and recall across profiles",
    () =>
      withProfileMemory(({ setProfile }) =>
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;

          // Enable recall on the environment and project so prompt digests work.
          const envPolicy = yield* bank.getPolicy({ scope: "environment" });
          yield* bank.setPolicy({
            scope: "environment",
            expectedRevision: envPolicy.environment.revision,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-and-global", allowAgentWrites: true },
          });

          const personalGlobal = yield* bank.save(
            {
              scope: "global",
              kind: "convention",
              title: "Personal convention",
              content: "Use incremental builds with local cache.",
              pinned: true,
            },
            "user",
          );
          const personalProject = yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Personal deploy note",
              content: "Always check staging health before switching traffic.",
            },
            "user",
          );

          // Switch to `work`: personal memories vanish and identical content does not collide.
          yield* setProfile("work");
          assert.equal((yield* bank.list({ scope: "global" })).memories.length, 0);
          assert.equal((yield* bank.list({ scope: "project", projectId })).memories.length, 0);

          const hiddenGet = yield* bank.get({ id: personalGlobal.memory.id }).pipe(Effect.result);
          assert.isTrue(Result.isFailure(hiddenGet));
          if (Result.isFailure(hiddenGet)) {
            assert.equal(hiddenGet.failure.reason, "not_found");
          }

          const workGlobal = yield* bank.save(
            {
              scope: "global",
              kind: "convention",
              title: "Work convention",
              content: "Use incremental builds with local cache.",
              pinned: true,
            },
            "user",
          );
          assert.equal(workGlobal.outcome, "created");
          assert.notEqual(workGlobal.memory.id, personalGlobal.memory.id);

          // Recall & agent search under `work` only return `work` memories.
          const workSearch = yield* bank.searchForAgent(
            { projectId, recallMode: "project-and-global" },
            "incremental staging",
          );
          assert.deepEqual(
            workSearch.map((entry) => entry.id),
            [workGlobal.memory.id],
          );

          const workDigest = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-and-global" },
            { query: "staging incremental", byteBudget: 4000 },
          );
          assert.include(workDigest.text, "Work convention");
          assert.notInclude(workDigest.text, "Personal convention");
          assert.notInclude(workDigest.text, "Personal deploy note");

          // Cursor created in `personal` cannot be replayed in `work`.
          yield* setProfile("personal");
          yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Second personal note",
              content: "Verify migrations on staging before release.",
            },
            "user",
          );
          const page1 = yield* bank.list({ scope: "project", projectId, limit: 1 });
          assert.isNotNull(page1.nextCursor);
          const searchPage1 = yield* bank.search({
            scope: "project",
            projectId,
            query: "staging",
            limit: 1,
          });
          assert.isNotNull(searchPage1.nextCursor);

          yield* setProfile("work");
          const crossList = yield* bank
            .list({ scope: "project", projectId, limit: 1, cursor: page1.nextCursor! })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(crossList));
          if (Result.isFailure(crossList)) {
            assert.equal(crossList.failure.reason, "invalid_input");
          }
          const crossSearch = yield* bank
            .search({
              scope: "project",
              projectId,
              query: "staging",
              limit: 1,
              cursor: searchPage1.nextCursor!,
            })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(crossSearch));
          if (Result.isFailure(crossSearch)) {
            assert.equal(crossSearch.failure.reason, "invalid_input");
          }

          // Switching back to `personal` reveals original records untouched.
          yield* setProfile("personal");
          const personalDetail = yield* bank.get({ id: personalProject.memory.id });
          assert.equal(personalDetail.title, "Personal deploy note");
        }),
      ),
  );

  it.effect(
    "pins private memory thread fences to their creation profile and denies recall after switching",
    () =>
      withProfileMemory(({ setProfile }) =>
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const privateThreads = yield* PrivateMemoryThreads.PrivateMemoryThreads;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.makeUnsafe("2026-12-10T00:00:00Z");

          const envPolicy = yield* bank.getPolicy({ scope: "environment" });
          yield* bank.setPolicy({
            scope: "environment",
            expectedRevision: envPolicy.environment.revision,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-and-global", allowAgentWrites: true },
          });

          yield* privateThreads.createFence(threadId, projectId, sessionId, now);
          yield* privateThreads.inheritFence(childThreadId, threadId, projectId, now);

          // Seed a running thread, run, and attempt so authorizeRun can evaluate the grant.
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES
              (${threadId}, ${projectId}, 'Private thread', 'codex', 'full-access', 'default', '', '', '{}')
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES
              (${runId}, ${threadId}, 1, 'codex', 'running', '', json_object('activeAttemptId', ${attemptId}))
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_run_attempts
              (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
            VALUES
              (${attemptId}, ${threadId}, ${runId}, 1, 'root', 'codex', 'provider-thread', 'running', '{}')
          `;

          yield* privateThreads.recordRun({ threadId, runId, sessionId, at: now });
          assert.isTrue(yield* privateThreads.checkContinuation(threadId));
          assert.isTrue(yield* privateThreads.checkContinuation(childThreadId));
          assert.deepEqual(
            yield* privateThreads.authorizeRun({ threadId, projectId, runId, attemptId }),
            { recallMode: "project-and-global", profile: "personal" },
          );

          // Switching to `work` blocks continuation and revokes active-run recall authorization.
          yield* setProfile("work");
          const contParent = yield* privateThreads.checkContinuation(threadId).pipe(Effect.result);
          assert.isTrue(Result.isFailure(contParent));
          if (Result.isFailure(contParent)) {
            assert.equal(contParent.failure.reason, "policy-tightened");
          }
          const contChild = yield* privateThreads
            .checkContinuation(childThreadId)
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(contChild));
          if (Result.isFailure(contChild)) {
            assert.equal(contChild.failure.reason, "policy-tightened");
          }
          const authAfterSwitch = yield* privateThreads
            .authorizeRun({ threadId, projectId, runId, attemptId })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(authAfterSwitch));
          if (Result.isFailure(authAfterSwitch)) {
            assert.equal(authAfterSwitch.failure.reason, "denied");
          }

          // New runs recorded while on a different profile do not receive a grant.
          const crossRunId = RunId.make("profile-memory-cross-run");
          yield* privateThreads.recordRun({ threadId, runId: crossRunId, sessionId, at: now });
          assert.isFalse(yield* privateThreads.hasRunGrant(crossRunId));

          // Switching back to `personal` restores access.
          yield* setProfile("personal");
          assert.isTrue(yield* privateThreads.checkContinuation(threadId));
          assert.deepEqual(
            yield* privateThreads.authorizeRun({ threadId, projectId, runId, attemptId }),
            { recallMode: "project-and-global", profile: "personal" },
          );
        }),
      ),
  );

  it.effect(
    "does not reuse another profile's memory when recording workflow lesson observations",
    () =>
      withProfileMemory(({ setProfile }) =>
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const proposals = yield* OptimizationProposals.OptimizationProposals;
          const lessons = yield* WorkflowLessons.WorkflowLessons;
          const sql = yield* SqlClient.SqlClient;

          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-only", allowAgentWrites: true },
          });

          const baseRevision = "0123456789012345678901234567890123456789";
          const owner1 = { runId: "wf-run-1", workflow: "autonomous-iteration", version: 1 };
          const submitted = yield* proposals.submit(
            { projectId, title: "Stabilize check", body: "Fix flaky verification." },
            { kind: "workflow", identity: "test" },
          );
          const triaged1 = yield* proposals.triage({
            projectId,
            proposalId: submitted.proposal.id,
            expectedRevision: 1,
            disposition: "accepted",
          });
          const prop1 = { id: submitted.proposal.id, revision: triaged1.revision };
          yield* proposals.claimNextAccepted({ projectId, proposal: prop1, baseRevision }, owner1);
          yield* proposals.finishClaim({ projectId, proposal: prop1, outcome: "reverted" }, owner1);

          yield* lessons.recordLesson(
            {
              projectId,
              proposal: prop1,
              category: "verification-failed",
              failedCheckKey: "typecheck",
            },
            owner1,
          );
          const personalList = yield* bank.list({ scope: "project", projectId });
          assert.equal(personalList.memories.length, 1);

          // Switch to `work` and record a second reverted run for the same failure class.
          yield* setProfile("work");
          const owner2 = { runId: "wf-run-2", workflow: "autonomous-iteration", version: 1 };
          const submitted2 = yield* proposals.submit(
            { projectId, title: "Stabilize check 2", body: "Fix flaky verification again." },
            { kind: "workflow", identity: "test" },
          );
          const triaged2 = yield* proposals.triage({
            projectId,
            proposalId: submitted2.proposal.id,
            expectedRevision: 1,
            disposition: "accepted",
          });
          const prop2 = { id: submitted2.proposal.id, revision: triaged2.revision };
          yield* proposals.claimNextAccepted({ projectId, proposal: prop2, baseRevision }, owner2);
          yield* proposals.finishClaim({ projectId, proposal: prop2, outcome: "reverted" }, owner2);

          yield* lessons.recordLesson(
            {
              projectId,
              proposal: prop2,
              category: "verification-failed",
              failedCheckKey: "typecheck",
            },
            owner2,
          );

          const workList = yield* bank.list({ scope: "project", projectId });
          assert.equal(workList.memories.length, 1);
          assert.notEqual(workList.memories[0]!.id, personalList.memories[0]!.id);

          const obsRows = yield* sql<{ runId: string; memoryId: string }>`
            SELECT run_id AS runId, memory_id AS memoryId
            FROM workflow_lesson_observations
            WHERE project_id = ${projectId}
            ORDER BY run_id ASC
          `;
          assert.equal(obsRows.length, 2);
          assert.equal(obsRows[0]!.memoryId, personalList.memories[0]!.id);
          assert.equal(obsRows[1]!.memoryId, workList.memories[0]!.id);
        }),
      ),
  );

  it.effect(
    "fails closed across memory, private threads, and workflow lessons when settings cannot be read",
    () =>
      withProfileMemory(({ setProfile, setSettingsError }) =>
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const privateThreads = yield* PrivateMemoryThreads.PrivateMemoryThreads;
          const proposals = yield* OptimizationProposals.OptimizationProposals;
          const lessons = yield* WorkflowLessons.WorkflowLessons;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.makeUnsafe("2026-12-10T00:00:00Z");

          const envPolicy = yield* bank.getPolicy({ scope: "environment" });
          yield* bank.setPolicy({
            scope: "environment",
            expectedRevision: envPolicy.environment.revision,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-and-global", allowAgentWrites: true },
          });

          yield* bank.save(
            {
              scope: "global",
              kind: "convention",
              title: "Personal secret note",
              content: "Personal-only convention that must never leak on settings error.",
              pinned: true,
            },
            "user",
          );
          yield* privateThreads.createFence(threadId, projectId, sessionId, now);
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES
              (${threadId}, ${projectId}, 'Private thread', 'codex', 'full-access', 'default', '', '', '{}')
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES
              (${runId}, ${threadId}, 1, 'codex', 'running', '', json_object('activeAttemptId', ${attemptId}))
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_run_attempts
              (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
            VALUES
              (${attemptId}, ${threadId}, ${runId}, 1, 'root', 'codex', 'provider-thread', 'running', '{}')
          `;
          yield* privateThreads.recordRun({ threadId, runId, sessionId, at: now });

          // Switch to `work`, then break settings reads: nothing may silently fall back to `personal`.
          yield* setProfile("work");
          yield* setSettingsError(true);

          assert.equal((yield* Effect.flip(bank.currentProfile)).reason, "unavailable");
          assert.equal((yield* Effect.flip(bank.list({ scope: "global" }))).reason, "unavailable");
          assert.equal(
            (yield* Effect.flip(
              bank.save(
                {
                  scope: "global",
                  kind: "convention",
                  title: "Blocked save",
                  content: "Should not write under personal fallback.",
                },
                "user",
              ),
            )).reason,
            "unavailable",
          );
          assert.equal(
            (yield* Effect.flip(
              bank.buildPromptDigest(
                { projectId, recallMode: "project-and-global" },
                { query: "convention", byteBudget: 4000 },
              ),
            )).reason,
            "unavailable",
          );
          assert.equal(
            (yield* Effect.flip(privateThreads.checkContinuation(threadId))).reason,
            "unavailable",
          );
          assert.equal(
            (yield* Effect.flip(
              privateThreads.authorizeRun({ threadId, projectId, runId, attemptId }),
            )).reason,
            "unavailable",
          );

          const owner = { runId: "wf-settings-err", workflow: "autonomous-iteration", version: 1 };
          const baseRevision = "0123456789012345678901234567890123456789";
          const submitted = yield* proposals.submit(
            { projectId, title: "Settings error check", body: "Check fail closed." },
            { kind: "workflow", identity: "test" },
          );
          const triaged = yield* proposals.triage({
            projectId,
            proposalId: submitted.proposal.id,
            expectedRevision: 1,
            disposition: "accepted",
          });
          const prop = { id: submitted.proposal.id, revision: triaged.revision };
          yield* proposals.claimNextAccepted({ projectId, proposal: prop, baseRevision }, owner);
          yield* proposals.finishClaim({ projectId, proposal: prop, outcome: "reverted" }, owner);

          assert.equal(
            (yield* Effect.flip(
              lessons.recordLesson(
                {
                  projectId,
                  proposal: prop,
                  category: "verification-failed",
                  failedCheckKey: "typecheck",
                },
                owner,
              ),
            )).reason,
            "storage_error",
          );
        }),
      ),
  );

  it.effect(
    "threads authorized profile snapshots through agent recall and mutations without cross-profile TOCTOU",
    () =>
      withProfileMemory(({ setProfile }) =>
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const privateThreads = yield* PrivateMemoryThreads.PrivateMemoryThreads;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.makeUnsafe("2026-12-10T00:00:00Z");

          const envPolicy = yield* bank.getPolicy({ scope: "environment" });
          yield* bank.setPolicy({
            scope: "environment",
            expectedRevision: envPolicy.environment.revision,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-and-global", allowAgentWrites: true },
          });

          yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "convention",
              title: "Personal cache rule",
              content: "Personal cache note.",
              pinned: true,
            },
            "user",
          );
          yield* setProfile("work");
          yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "convention",
              title: "Work cache rule",
              content: "Work secret cache note.",
              pinned: true,
            },
            "user",
          );

          // Authorize a `personal` run, then switch to `work` before reading/writing with the grant.
          yield* setProfile("personal");
          yield* privateThreads.createFence(threadId, projectId, sessionId, now);
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES
              (${threadId}, ${projectId}, 'Private thread', 'codex', 'full-access', 'default', '', '', '{}')
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES
              (${runId}, ${threadId}, 1, 'codex', 'running', '', json_object('activeAttemptId', ${attemptId}))
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_run_attempts
              (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
            VALUES
              (${attemptId}, ${threadId}, ${runId}, 1, 'root', 'codex', 'provider-thread', 'running', '{}')
          `;
          yield* privateThreads.recordRun({ threadId, runId, sessionId, at: now });

          const memoryRun = { threadId, projectId, runId, attemptId };
          const grant = yield* privateThreads.authorizeRun(memoryRun);
          assert.deepEqual(grant, { recallMode: "project-and-global", profile: "personal" });

          // Even if the active profile flips to `work` right after authorization, pinned-profile
          // recall can never read `work` memories.
          yield* setProfile("work");
          const digest = yield* bank.buildPromptDigest(
            { projectId, recallMode: grant.recallMode, profile: grant.profile },
            { query: "cache", byteBudget: 4000 },
          );
          assert.include(digest.text, "Personal cache rule");
          assert.notInclude(digest.text, "Work cache rule");

          const matches = yield* bank.searchForAgent(
            { projectId, recallMode: grant.recallMode, profile: grant.profile },
            "cache",
          );
          assert.isTrue(matches.every((entry) => entry.title !== "Work cache rule"));

          // If profile switches right after `authorize` inside saveForAgent/forgetForAgent, the
          // write still targets `personal` (the authorized profile), never `work`.
          yield* setProfile("personal");
          const saved = yield* bank.saveForAgent(
            projectId,
            threadId,
            { kind: "lesson", title: "Agent personal note", content: "Scoped to personal." },
            privateThreads.authorizeRun(memoryRun, true).pipe(Effect.tap(() => setProfile("work"))),
          );
          const workAfterSave = yield* bank.list({ scope: "project", projectId });
          assert.isFalse(workAfterSave.memories.some((m) => m.id === saved.memory.id));

          yield* setProfile("personal");
          const personalAfterSave = yield* bank.list({ scope: "project", projectId });
          assert.isTrue(personalAfterSave.memories.some((m) => m.id === saved.memory.id));

          yield* bank.forgetForAgent(
            projectId,
            threadId,
            { id: saved.memory.id, expectedRevision: saved.memory.revision },
            privateThreads.authorizeRun(memoryRun, true).pipe(Effect.tap(() => setProfile("work"))),
          );
          yield* setProfile("personal");
          assert.equal((yield* bank.get({ id: saved.memory.id })).status, "archived");
        }),
      ),
  );

  it.effect(
    "isolates workflow lesson day counts, evidence refs, promotions, and dismissals across profiles",
    () =>
      withProfileMemory(({ setProfile }) =>
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const proposals = yield* OptimizationProposals.OptimizationProposals;
          const lessons = yield* WorkflowLessons.WorkflowLessons;
          const sql = yield* SqlClient.SqlClient;

          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-only", allowAgentWrites: true },
          });

          const baseRevision = "0123456789012345678901234567890123456789";
          const recordFailureDay = (tag: string, dayOffsetHours: number) =>
            Effect.gen(function* () {
              if (dayOffsetHours > 0) yield* TestClock.adjust(`${dayOffsetHours} hours`);
              const owner = { runId: tag, workflow: "autonomous-iteration", version: 1 };
              const submitted = yield* proposals.submit(
                { projectId, title: `Proposal ${tag}`, body: `Body ${tag}` },
                { kind: "workflow", identity: "test" },
              );
              const triaged = yield* proposals.triage({
                projectId,
                proposalId: submitted.proposal.id,
                expectedRevision: 1,
                disposition: "accepted",
              });
              const prop = { id: submitted.proposal.id, revision: triaged.revision };
              yield* proposals.claimNextAccepted(
                { projectId, proposal: prop, baseRevision },
                owner,
              );
              yield* proposals.finishClaim(
                { projectId, proposal: prop, outcome: "reverted" },
                owner,
              );
              return {
                prop,
                owner,
                result: yield* lessons.recordLesson(
                  {
                    projectId,
                    proposal: prop,
                    category: "verification-failed",
                    failedCheckKey: "typecheck",
                  },
                  owner,
                ),
              };
            });

          // Day 1 & Day 2 in `personal`, Day 3 in `work`: neither profile reaches 3 distinct days.
          yield* setProfile("personal");
          const pDay1 = yield* recordFailureDay("p-day-1", 0);
          assert.deepEqual(pDay1.result, { distinctDays: 1, promotedProposalId: null });
          const pDay2 = yield* recordFailureDay("p-day-2", 24);
          assert.deepEqual(pDay2.result, { distinctDays: 2, promotedProposalId: null });

          yield* setProfile("work");
          const wDay1 = yield* recordFailureDay("w-day-1", 24);
          assert.deepEqual(wDay1.result, { distinctDays: 1, promotedProposalId: null });

          // Replaying a `personal` observation while on `work` fails closed.
          assert.equal(
            (yield* Effect.flip(
              lessons.recordLesson(
                {
                  projectId,
                  proposal: pDay1.prop,
                  category: "verification-failed",
                  failedCheckKey: "typecheck",
                },
                pDay1.owner,
              ),
            )).reason,
            "invalid_observation",
          );

          // Day 4 in `personal` promotes ONLY `personal` and never leaks `work` evidence or stamps `work` rows.
          yield* setProfile("personal");
          const pDay3 = yield* recordFailureDay("p-day-3", 24);
          assert.equal(pDay3.result?.distinctDays, 3);
          assert.isNotNull(pDay3.result?.promotedProposalId);
          const personalPromoId = pDay3.result!.promotedProposalId!;

          const [personalPromo] = yield* sql<{ evidence_json: string }>`
            SELECT evidence_json FROM optimization_proposals
            WHERE project_id = ${projectId} AND proposal_id = ${personalPromoId}
          `;
          assert.include(personalPromo!.evidence_json, "p-day-1");
          assert.notInclude(personalPromo!.evidence_json, "w-day-1");

          const [workObsAfterPersonalPromo] = yield* sql<{ promoted: string | null }>`
            SELECT promoted_proposal_id AS promoted FROM workflow_lesson_observations
            WHERE project_id = ${projectId} AND run_id = 'w-day-1'
          `;
          assert.isNull(workObsAfterPersonalPromo!.promoted);

          // Dismissing `personal`'s promotion must NOT mark `work`'s unpromoted observation as promoted.
          yield* proposals.triage({
            projectId,
            proposalId: OptimizationProposalId.make(personalPromoId),
            expectedRevision: 1,
            disposition: "dismissed",
          });
          const [workObsAfterDismiss] = yield* sql<{ promoted: string | null }>`
            SELECT promoted_proposal_id AS promoted FROM workflow_lesson_observations
            WHERE project_id = ${projectId} AND run_id = 'w-day-1'
          `;
          assert.isNull(workObsAfterDismiss!.promoted);

          // Recording 2 more days in `work` promotes a distinct `work` proposal with only `work` evidence.
          yield* setProfile("work");
          const wDay2 = yield* recordFailureDay("w-day-2", 24);
          assert.deepEqual(wDay2.result, { distinctDays: 2, promotedProposalId: null });
          const wDay3 = yield* recordFailureDay("w-day-3", 24);
          assert.equal(wDay3.result?.distinctDays, 3);
          assert.isNotNull(wDay3.result?.promotedProposalId);
          const workPromoId = wDay3.result!.promotedProposalId!;
          assert.notEqual(workPromoId, personalPromoId);

          const [workPromo] = yield* sql<{ evidence_json: string }>`
            SELECT evidence_json FROM optimization_proposals
            WHERE project_id = ${projectId} AND proposal_id = ${workPromoId}
          `;
          assert.include(workPromo!.evidence_json, "w-day-1");
          assert.notInclude(workPromo!.evidence_json, "p-day-1");
        }),
      ),
  );

  it.effect(
    "fails closed through the real production ServerSettings loader when settings.json fails to decode",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const bank = yield* CrossProjectMemory.CrossProjectMemory;

        // Write invalid JSON to settings.json before reading: the production loader falls back
        // to safe defaults in getSettings, but CrossProjectMemory must NOT fall back to `personal`.
        yield* fs.writeFileString(config.settingsPath, "{not valid json");

        assert.equal((yield* Effect.flip(bank.currentProfile)).reason, "unavailable");
        assert.equal((yield* Effect.flip(bank.list({ scope: "global" }))).reason, "unavailable");
        assert.equal(
          (yield* Effect.flip(
            bank.save(
              {
                scope: "global",
                kind: "convention",
                title: "Corrupt settings write",
                content: "Must be rejected when settings.json cannot be decoded.",
              },
              "user",
            ),
          )).reason,
          "unavailable",
        );
      }).pipe(
        Effect.provide(
          CrossProjectMemory.layer.pipe(
            Layer.provideMerge(
              ServerSettings.layer.pipe(
                Layer.provide(ServerSecretStore.layer),
                Layer.provide(ManagedPolicy.layerTest()),
              ),
            ),
            Layer.provideMerge(
              Layer.effectDiscard(
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql`PRAGMA foreign_keys = ON`;
                  yield* runMigrations();
                }),
              ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
            ),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3code-profile-corrupt-settings-",
              }),
            ),
            Layer.provide(NodeCrypto.layer),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect(
    "does not let legacy mixed-profile promotions leak dismissals or state into work observations",
    () =>
      withProfileMemory(({ setProfile }) =>
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const proposals = yield* OptimizationProposals.OptimizationProposals;
          const lessons = yield* WorkflowLessons.WorkflowLessons;
          const sql = yield* SqlClient.SqlClient;

          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-only", allowAgentWrites: true },
          });

          const baseRevision = "0123456789012345678901234567890123456789";
          const recordFailureDay = (tag: string, dayOffsetHours: number) =>
            Effect.gen(function* () {
              if (dayOffsetHours > 0) yield* TestClock.adjust(`${dayOffsetHours} hours`);
              const owner = { runId: tag, workflow: "autonomous-iteration", version: 1 };
              const submitted = yield* proposals.submit(
                { projectId, title: `Legacy ${tag}`, body: `Body ${tag}` },
                { kind: "workflow", identity: "test" },
              );
              const triaged = yield* proposals.triage({
                projectId,
                proposalId: submitted.proposal.id,
                expectedRevision: 1,
                disposition: "accepted",
              });
              const prop = { id: submitted.proposal.id, revision: triaged.revision };
              yield* proposals.claimNextAccepted(
                { projectId, proposal: prop, baseRevision },
                owner,
              );
              yield* proposals.finishClaim(
                { projectId, proposal: prop, outcome: "reverted" },
                owner,
              );
              return yield* lessons.recordLesson(
                {
                  projectId,
                  proposal: prop,
                  category: "verification-failed",
                  failedCheckKey: "typecheck",
                },
                owner,
              );
            });

          // Create a legacy `personal` promotion (3 days), then simulate pre-upgrade DB state where
          // an older `work` observation was also stamped with that same legacy proposal ID, plus
          // a newer pending `work` observation.
          yield* setProfile("personal");
          yield* recordFailureDay("legacy-p-1", 0);
          yield* recordFailureDay("legacy-p-2", 24);
          const legacyPromo = yield* recordFailureDay("legacy-p-3", 24);
          const legacyPromoId = legacyPromo!.promotedProposalId!;

          yield* setProfile("work");
          yield* recordFailureDay("legacy-w-mixed", 24);
          yield* sql`
            UPDATE workflow_lesson_observations
            SET promoted_proposal_id = ${legacyPromoId}
            WHERE project_id = ${projectId} AND run_id = 'legacy-w-mixed'
          `;
          const wPending1 = yield* recordFailureDay("legacy-w-pending-1", 24);
          assert.deepEqual(wPending1, { distinctDays: 1, promotedProposalId: null });

          // Dismissing the legacy mixed proposal must NOT stamp `legacy-w-pending-1`.
          yield* proposals.triage({
            projectId,
            proposalId: OptimizationProposalId.make(legacyPromoId),
            expectedRevision: 1,
            disposition: "dismissed",
          });
          const [pendingAfterDismiss] = yield* sql<{ promoted: string | null }>`
            SELECT promoted_proposal_id AS promoted FROM workflow_lesson_observations
            WHERE project_id = ${projectId} AND run_id = 'legacy-w-pending-1'
          `;
          assert.isNull(pendingAfterDismiss!.promoted);

          // Two more `work` days promote a brand-new `work`-scoped proposal independent of legacyPromoId.
          const wPending2 = yield* recordFailureDay("legacy-w-pending-2", 24);
          assert.deepEqual(wPending2, { distinctDays: 2, promotedProposalId: null });
          const wPending3 = yield* recordFailureDay("legacy-w-pending-3", 24);
          assert.equal(wPending3?.distinctDays, 3);
          assert.isNotNull(wPending3?.promotedProposalId);
          assert.notEqual(wPending3?.promotedProposalId, legacyPromoId);

          // Reverse direction: a legacy unscoped proposal created from `work` observations with a
          // legacy `personal` observation also linked to it must NOT capture subsequent `personal`
          // reports, stamp pending `personal` reports on dismissal, or be reused on promotion.
          const recordAuditFailureDay = (tag: string) =>
            Effect.gen(function* () {
              yield* TestClock.adjust("24 hours");
              const owner = { runId: tag, workflow: "autonomous-iteration", version: 1 };
              const submitted = yield* proposals.submit(
                { projectId, title: `Audit ${tag}`, body: `Body ${tag}` },
                { kind: "workflow", identity: "test" },
              );
              const triaged = yield* proposals.triage({
                projectId,
                proposalId: submitted.proposal.id,
                expectedRevision: 1,
                disposition: "accepted",
              });
              const prop = { id: submitted.proposal.id, revision: triaged.revision };
              yield* proposals.claimNextAccepted(
                { projectId, proposal: prop, baseRevision },
                owner,
              );
              yield* proposals.finishClaim(
                { projectId, proposal: prop, outcome: "reverted" },
                owner,
              );
              return {
                prop,
                owner,
                result: yield* lessons.recordLesson(
                  { projectId, proposal: prop, category: "audit-rejected" },
                  owner,
                ),
              };
            });

          yield* setProfile("work");
          yield* recordAuditFailureDay("legacy-work-audit-1");
          yield* recordAuditFailureDay("legacy-work-audit-2");
          const legacyWorkPromo = yield* proposals.submit(
            {
              projectId,
              title: "Resolve independent audit blockers before committing a candidate.",
              body: "This workflow lesson was observed on three distinct UTC reporting days.\nClass: audit-rejected",
              externalId: "lesson-promotion/v1/audit-rejected",
              evidence: [{ kind: "note", reference: "workflow-run/legacy-work-only" }],
            },
            { kind: "workflow", identity: "lesson-promotion/v1" },
          );
          const legacyWorkPromoId = legacyWorkPromo.proposal.id;
          yield* sql`
            UPDATE workflow_lesson_observations
            SET promoted_proposal_id = ${legacyWorkPromoId}
            WHERE project_id = ${projectId}
              AND run_id IN ('legacy-work-audit-1', 'legacy-work-audit-2')
          `;

          // Simulate pre-upgrade `personal` report that attached to that legacy `work` promotion,
          // verify replaying it before fresh reports returns `null` (never invalid distinctDays: 0),
          // then record a new pending `personal` report after upgrade.
          yield* setProfile("personal");
          const legacyPersonalAttached = yield* recordAuditFailureDay("legacy-personal-attached");
          yield* sql`
            UPDATE workflow_lesson_observations
            SET promoted_proposal_id = ${legacyWorkPromoId}
            WHERE project_id = ${projectId} AND run_id = 'legacy-personal-attached'
          `;
          assert.isNull(
            yield* lessons.recordLesson(
              {
                projectId,
                proposal: legacyPersonalAttached.prop,
                category: "audit-rejected",
              },
              legacyPersonalAttached.owner,
            ),
          );
          assert.deepEqual((yield* recordAuditFailureDay("personal-audit-1")).result, {
            distinctDays: 1,
            promotedProposalId: null,
          });

          // Dismissing the legacy mixed proposal must NOT stamp pending `personal-audit-1`.
          yield* proposals.triage({
            projectId,
            proposalId: legacyWorkPromoId,
            expectedRevision: 1,
            disposition: "dismissed",
          });
          const [personalPendingAfterDismiss] = yield* sql<{ promoted: string | null }>`
            SELECT promoted_proposal_id AS promoted FROM workflow_lesson_observations
            WHERE project_id = ${projectId} AND run_id = 'personal-audit-1'
          `;
          assert.isNull(personalPendingAfterDismiss!.promoted);

          assert.deepEqual((yield* recordAuditFailureDay("personal-audit-2")).result, {
            distinctDays: 2,
            promotedProposalId: null,
          });
          const personalAuditPromo = (yield* recordAuditFailureDay("personal-audit-3")).result;
          assert.equal(personalAuditPromo?.distinctDays, 3);
          assert.isNotNull(personalAuditPromo?.promotedProposalId);
          assert.notEqual(personalAuditPromo?.promotedProposalId, legacyWorkPromoId);

          const [personalAuditRow] = yield* sql<{
            evidence_json: string;
            disposition: string;
          }>`
            SELECT evidence_json, disposition FROM optimization_proposals
            WHERE project_id = ${projectId} AND proposal_id = ${personalAuditPromo!.promotedProposalId!}
          `;
          assert.equal(personalAuditRow!.disposition, "new");
          assert.include(personalAuditRow!.evidence_json, "personal-audit-1");
          assert.notInclude(personalAuditRow!.evidence_json, "legacy-work-only");
        }),
      ),
  );

  it.effect(
    "scopes private thread fences, MCP save/search, and workflow lessons to project profileId even when global profile is personal",
    () =>
      withProfileMemory(({ setProfile, setProjectProfileOverride }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const privateThreads = yield* PrivateMemoryThreads.PrivateMemoryThreads;
          const proposals = yield* OptimizationProposals.OptimizationProposals;
          const lessons = yield* WorkflowLessons.WorkflowLessons;

          yield* setProfile("personal");
          yield* setProjectProfileOverride("work");

          const envPolicy = yield* bank.getPolicy({ scope: "environment" });
          yield* bank.setPolicy({
            scope: "environment",
            expectedRevision: envPolicy.environment.revision,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-and-global", allowAgentWrites: true },
          });

          const now = DateTime.makeUnsafe("2026-12-10T00:00:00Z");
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES
              (${threadId}, ${projectId}, 'Work Private', 'codex', 'full-access', 'default', '', '', '{}')
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES
              (${runId}, ${threadId}, 1, 'codex', 'running', '', json_object('activeAttemptId', ${attemptId}))
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_run_attempts
              (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
            VALUES
              (${attemptId}, ${threadId}, ${runId}, 1, 'root', 'codex', 'provider-thread', 'running', '{}')
          `;

          // 1. Fence creation & run authorization bind to project's "work" profile, not global "personal".
          yield* privateThreads.createFence(threadId, projectId, sessionId, now);
          yield* privateThreads.recordRun({ threadId, runId, sessionId, at: now });
          const run = { threadId, projectId, runId, attemptId };
          const auth = yield* privateThreads.authorizeRun(run, true);
          assert.equal(auth.profile, "work");

          // 2. Agent MCP save/search land 100% in "work" and never appear under "personal".
          const saved = yield* bank.saveForAgent(
            projectId,
            threadId,
            {
              kind: "decision",
              title: "Work MCP decision",
              content: "Use work-only deployment approval pipeline.",
            },
            privateThreads.authorizeRun(run, true),
          );
          assert.equal(saved.outcome, "created");

          const workHits = yield* bank.searchForAgent(
            { projectId, recallMode: "project-and-global", profile: auth.profile },
            "deployment approval",
          );
          assert.equal(workHits.length, 1);
          const personalHits = yield* bank.searchForAgent(
            { projectId, recallMode: "project-and-global", profile: "personal" },
            "deployment approval",
          );
          assert.isEmpty(personalHits);

          // 3. Workflow lesson extraction writes into project's "work" profile, not global "personal".
          const submitted = yield* proposals.submit(
            {
              projectId,
              title: "Verify work candidate",
              body: "Proposal body",
              evidence: [{ kind: "note", reference: "work-obs-1" }],
            },
            { kind: "workflow", identity: "owner" },
          );
          const triaged = yield* proposals.triage({
            projectId,
            proposalId: submitted.proposal.id,
            expectedRevision: 1,
            disposition: "accepted",
          });
          const prop = { id: submitted.proposal.id, revision: triaged.revision };
          const owner = {
            runId: "work-lesson-run-1",
            workflow: "autonomous-iteration",
            version: 1,
          };
          yield* proposals.claimNextAccepted(
            {
              projectId,
              proposal: prop,
              baseRevision: "0123456789abcdef0123456789abcdef01234567",
            },
            owner,
          );
          yield* proposals.finishClaim({ projectId, proposal: prop, outcome: "reverted" }, owner);
          const obs = yield* lessons.recordLesson(
            { projectId, proposal: prop, category: "verification-failed", failedCheckKey: "lint" },
            owner,
          );
          assert.deepEqual(obs, { distinctDays: 1, promotedProposalId: null });
          const workLessons = yield* bank.list(
            { scope: "project", projectId, kind: "lesson" },
            { profile: "work" },
          );
          assert.equal(workLessons.memories.length, 1);
          const personalLessons = yield* bank.list(
            { scope: "project", projectId, kind: "lesson" },
            { profile: "personal" },
          );
          assert.isEmpty(personalLessons.memories);

          // 4. Fail-closed when the project's effective profile drifts away from the thread's fence.
          yield* setProjectProfileOverride("personal");
          const contDrift = yield* privateThreads.checkContinuation(threadId).pipe(Effect.result);
          assert.isTrue(Result.isFailure(contDrift));
          if (Result.isFailure(contDrift)) {
            assert.equal(contDrift.failure.reason, "policy-tightened");
          }
          const authDrift = yield* privateThreads.authorizeRun(run, false).pipe(Effect.result);
          assert.isTrue(Result.isFailure(authDrift));
          if (Result.isFailure(authDrift)) {
            assert.equal(authDrift.failure.reason, "denied");
          }
        }),
      ),
  );

  it.effect(
    "fails closed on private thread continuation/authorization and isolates workflow lessons when repositoryIdentity changes under the same work profile",
    () =>
      withProfileMemory(({ setProfile, setProjectProfileOverride, setProjectRepositoryIdentity }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const privateThreads = yield* PrivateMemoryThreads.PrivateMemoryThreads;
          const proposals = yield* OptimizationProposals.OptimizationProposals;
          const lessons = yield* WorkflowLessons.WorkflowLessons;

          yield* setProfile("personal");
          yield* setProjectProfileOverride("work");
          yield* setProjectRepositoryIdentity("github.com/acme/payments");

          const envPolicy = yield* bank.getPolicy({ scope: "environment" });
          yield* bank.setPolicy({
            scope: "environment",
            expectedRevision: envPolicy.environment.revision,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          const projPolicy = yield* bank.getPolicy({ scope: "project", projectId });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: projPolicy.project!.revision,
            patch: { recallMode: "project-and-global", allowAgentWrites: true },
          });

          const now = DateTime.makeUnsafe("2026-12-10T00:00:00Z");
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
            VALUES
              (${threadId}, ${projectId}, 'Work Repo Fence', 'codex', 'full-access', 'default', '', '', '{}')
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs
              (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
            VALUES
              (${runId}, ${threadId}, 1, 'codex', 'running', '', json_object('activeAttemptId', ${attemptId}))
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_run_attempts
              (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
            VALUES
              (${attemptId}, ${threadId}, ${runId}, 1, 'root', 'codex', 'provider-thread', 'running', '{}')
          `;

          yield* privateThreads.createFence(threadId, projectId, sessionId, now);
          yield* privateThreads.recordRun({ threadId, runId, sessionId, at: now });
          const run = { threadId, projectId, runId, attemptId };
          const initialAuth = yield* privateThreads.authorizeRun(run, true);
          assert.equal(initialAuth.profile, "work");
          assert.equal(initialAuth.repositoryIdentity, "github.com/acme/payments");

          // Record a workflow lesson under payments.
          const recordLessonForRun = (tag: string) =>
            Effect.gen(function* () {
              const submitted = yield* proposals.submit(
                { projectId, title: `Verify ${tag}`, body: `Body ${tag}` },
                { kind: "workflow", identity: "owner" },
              );
              const triaged = yield* proposals.triage({
                projectId,
                proposalId: submitted.proposal.id,
                expectedRevision: 1,
                disposition: "accepted",
              });
              const prop = { id: submitted.proposal.id, revision: triaged.revision };
              const owner = { runId: tag, workflow: "autonomous-iteration", version: 1 };
              yield* proposals.claimNextAccepted(
                {
                  projectId,
                  proposal: prop,
                  baseRevision: "0123456789abcdef0123456789abcdef01234567",
                },
                owner,
              );
              yield* proposals.finishClaim(
                { projectId, proposal: prop, outcome: "reverted" },
                owner,
              );
              return yield* lessons.recordLesson(
                {
                  projectId,
                  proposal: prop,
                  category: "verification-failed",
                  failedCheckKey: "lint",
                },
                owner,
              );
            });

          yield* recordLessonForRun("payments-run-1");
          const paymentsLessons = yield* bank.list({ scope: "project", projectId, kind: "lesson" });
          assert.equal(paymentsLessons.memories.length, 1);

          // Rebind the SAME project (still profileId: "work") to a different repositoryIdentity.
          yield* setProjectRepositoryIdentity("github.com/acme/billing");

          // Private thread fence bound to payments must fail-closed on continuation and authorizeRun.
          const repoContDrift = yield* privateThreads
            .checkContinuation(threadId)
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(repoContDrift));
          if (Result.isFailure(repoContDrift)) {
            assert.equal(repoContDrift.failure.reason, "policy-tightened");
          }
          const repoAuthDrift = yield* privateThreads.authorizeRun(run, false).pipe(Effect.result);
          assert.isTrue(Result.isFailure(repoAuthDrift));
          if (Result.isFailure(repoAuthDrift)) {
            assert.equal(repoAuthDrift.failure.reason, "denied");
          }

          // Workflow lesson under billing must NOT reuse payments's active lesson memory.
          yield* recordLessonForRun("billing-run-1");
          const billingLessons = yield* bank.list({ scope: "project", projectId, kind: "lesson" });
          assert.equal(billingLessons.memories.length, 1);
          assert.notEqual(billingLessons.memories[0]!.id, paymentsLessons.memories[0]!.id);
        }),
      ),
  );
});
