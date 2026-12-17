import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  OptimizationProposalId,
  ProjectId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { assertIsolatedTestDbPath } from "../testUtils/assertIsolatedTestDbPath.ts";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as CrossProjectMemory from "../memory/CrossProjectMemory.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as OptimizationProposals from "../proposals/OptimizationProposals.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as IterationSteps from "./IterationSteps.ts";
import * as IterationWorkspace from "./IterationWorkspace.ts";
import * as RevisionVerification from "./RevisionVerification.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowLessons from "./WorkflowLessons.ts";
import * as WorkflowQuota from "./WorkflowQuota.ts";
import { loadDefinitions } from "./WorkflowRuntime.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import * as Workflows from "./Workflows.ts";

const projectId = ProjectId.make("iteration-test");
const testHome = ServerConfig.layerTest(process.cwd(), { prefix: "t3-autonomous-iteration-" });
const dependencies = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const data = Layer.mergeAll(
  OptimizationProposals.layer,
  CrossProjectMemory.layer,
  ProjectStore.layer,
).pipe(Layer.provideMerge(Sqlite.layerMemory), Layer.provide(dependencies));
const gitLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(testHome),
  Layer.provide(dependencies),
);
const bank = WorkflowLessons.layer.pipe(Layer.provideMerge(data));
const source = { kind: "workflow", identity: "test" } as const;

it.effect.each(["primary", "blank primary", "empty primary", "invalid primary"] as const)(
  "selects workflow project enrollment with a %s value",
  (mode) => {
    const enrolled = JSON.stringify({ "autonomous-iteration@1": [projectId] });
    const primary = {
      primary: enrolled,
      "blank primary": "  ",
      "empty primary": "{}",
      "invalid primary": "invalid JSON",
    }[mode];
    const steps = IterationSteps.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(OptimizationProposals.OptimizationProposals)({
            claimNextAccepted: () => Effect.succeed(null),
          }),
          Layer.mock(WorkflowLessons.WorkflowLessons)({}),
          Layer.mock(IterationWorkspace.IterationWorkspace)({
            base: () => Effect.succeed("a".repeat(40)),
          }),
          Layer.mock(RevisionVerification.RevisionVerification)({}),
          Layer.mock(ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("test")),
          }),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                ZXCZ_WORKFLOW_PROJECTS: primary,
                T3CODE_WORKFLOW_PROJECTS: mode === "primary" ? "{}" : enrolled,
              },
            }),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* IterationSteps.IterationSteps;
      const owner = { runId: "test", workflow: "autonomous-iteration", version: 1 };
      const claim = service.forRun(owner).claimNextAccepted({ projectId });
      if (mode === "primary" || mode === "blank primary") {
        assert.isNull(yield* claim);
      } else {
        const refused = yield* Effect.flip(claim);
        assert.equal(refused.reason, "not_enrolled");
      }
    }).pipe(Effect.provide(steps));
  },
);

const accepted = Effect.fn("AutonomousIterationTest.accepted")(function* (
  title: string,
  priority = 0,
) {
  const proposals = yield* OptimizationProposals.OptimizationProposals;
  const { proposal } = yield* proposals.submit(
    {
      projectId,
      title,
      body: `Add a regression check for ${title}.`,
      priority,
    },
    source,
  );
  const { revision } = yield* proposals.triage({
    projectId,
    proposalId: proposal.id,
    expectedRevision: 1,
    disposition: "accepted",
  });
  return { id: proposal.id, revision };
});

const seed = Effect.fn("AutonomousIterationTest.seed")(function* (cwd: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Iteration', ${cwd}, '[]', '', '')
  `;
  const memory = yield* CrossProjectMemory.CrossProjectMemory;
  yield* memory.setPolicy({
    scope: "project",
    projectId,
    expectedRevision: 0,
    patch: { allowAgentWrites: true, recallMode: "project-only" },
  });
});
const owner = (runId: string, version = 1) => ({
  runId,
  workflow: "autonomous-iteration",
  version,
});
const beginAt = "0123456789012345678901234567890123456789";

it.effect("claims accepted proposals by priority and fences competing runs across versions", () =>
  Effect.gen(function* () {
    yield* seed("/fixture/repo");
    const proposals = yield* OptimizationProposals.OptimizationProposals;
    const low = yield* accepted("lower", 1);
    const high = yield* accepted("highest", 3);
    const next = yield* proposals.claimNextAccepted(
      { projectId, baseRevision: beginAt },
      owner("run-1"),
    );
    assert.equal(next?.proposalId, high.id);
    const replay = yield* proposals.claimNextAccepted(
      { projectId, baseRevision: beginAt },
      owner("run-1"),
    );
    assert.deepEqual(replay, next);
    const explicit = { projectId, proposal: low, baseRevision: beginAt };
    const [a, b] = yield* Effect.all(
      [
        proposals.claimNextAccepted(explicit, owner("run-2")),
        proposals.claimNextAccepted(explicit, owner("run-3", 2)),
      ],
      { concurrency: "unbounded" },
    );
    assert.lengthOf(
      [a, b].filter((claim) => claim !== null),
      1,
    );
    assert.isNull(yield* proposals.getClaim({ projectId, proposal: high }, owner("run-1", 2)));
    const finished = { projectId, proposal: high, outcome: "reverted" } as const;
    yield* proposals.finishClaim(finished, owner("run-1"));
    yield* proposals.finishClaim(finished, owner("run-1"));
    assert.isNull(
      yield* proposals.claimNextAccepted({ ...finished, baseRevision: beginAt }, owner("run-4", 2)),
    );
    assert.isTrue(yield* Effect.isFailure(proposals.finishClaim(finished, owner("run-4", 2))));
  }).pipe(Effect.provide(data)),
);

it.effect("serializes the first keep with cancellation and permits terminal receipt replay", () =>
  Effect.gen(function* () {
    yield* seed("/fixture/repo");
    const proposals = yield* OptimizationProposals.OptimizationProposals;
    const store = yield* WorkflowStore.WorkflowStore;
    for (const first of ["cancel", "keep"] as const) {
      const run = owner(`race-${first}`);
      const proposal = yield* accepted(first);
      const key = { projectId, proposal };
      yield* store.runStarted({
        ...run,
        idempotencyKey: run.runId,
        engineTag: run.workflow,
        input: {},
      });
      assert.isNotNull(yield* proposals.claimNextAccepted({ ...key, baseRevision: beginAt }, run));
      const fingerprint = "a".repeat(64);
      const proof = {
        id: fingerprint,
        runId: run.runId,
        environmentId: "test",
        projectId,
        proposalId: proposal.id,
        proposalRevision: proposal.revision,
        tree: beginAt,
        recipe: "git-diff-check",
        recipeVersion: 1,
        argvHash: fingerprint,
        attempt: 1,
        baseRevision: beginAt,
        before: null,
        after: null,
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:00.000Z",
        exitCode: 0,
        signal: null,
        outcome: "passed",
      } as const;
      const finish = {
        ...key,
        outcome: "kept",
        candidateHead: beginAt,
        finalHead: beginAt,
        verificationRecord: { candidate: proof, final: proof, audit: "approve" },
      } as const;
      const keep = proposals.finishClaim(finish, run);
      const cancel = store.runEnded(run.runId, "cancelled", null, null);
      const recorded = yield* Deferred.make<void>();
      const [kept, cancelled] = yield* Effect.all(
        [
          (first === "keep"
            ? keep.pipe(Effect.ensuring(Deferred.succeed(recorded, undefined)))
            : Deferred.await(recorded).pipe(Effect.andThen(keep))
          ).pipe(Effect.result),
          first === "cancel"
            ? cancel.pipe(Effect.tap(() => Deferred.succeed(recorded, undefined)))
            : Deferred.await(recorded).pipe(Effect.andThen(cancel)),
        ],
        { concurrency: 2 },
      );
      assert.isTrue(cancelled);
      if (first === "cancel") {
        assert.equal(kept._tag === "Failure" ? kept.failure.reason : "kept", "revision_conflict");
        yield* proposals.finishClaim({ ...key, outcome: "reverted" }, run);
        assert.equal((yield* proposals.ownedIteration(projectId, run))?.outcome, "reverted");
      } else {
        assert.equal(kept._tag, "Success");
        yield* keep;
        assert.equal((yield* proposals.ownedIteration(projectId, run))?.outcome, "kept");
      }
    }
  }).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provideMerge(data)))),
);

it.effect("promotes exactly one project lesson after three distinct UTC days", () =>
  Effect.gen(function* () {
    yield* seed("/fixture/repo");
    const proposals = yield* OptimizationProposals.OptimizationProposals;
    const lessons = yield* WorkflowLessons.WorkflowLessons;
    const observe = Effect.fnUntraced(function* (sequence: number, operational = false) {
      const proposal = yield* accepted(`candidate ${sequence}`);
      const run = owner(`lesson-run-${sequence}`);
      const request = { projectId, proposal };
      yield* proposals.claimNextAccepted({ ...request, baseRevision: beginAt }, run);
      yield* proposals.finishClaim({ ...request, outcome: "reverted" }, run);
      const input = {
        ...request,
        category: operational ? "operational" : "audit-rejected",
      } as const;
      const result = yield* lessons.recordLesson(input, run);
      assert.deepEqual(yield* lessons.recordLesson(input, run), result);
      return result;
    });
    for (const sequence of [1, 2, 3])
      assert.deepEqual(yield* observe(sequence), { distinctDays: 1, promotedProposalId: null });
    yield* TestClock.adjust("1 day");
    assert.deepEqual(yield* observe(4), { distinctDays: 2, promotedProposalId: null });
    yield* TestClock.adjust("1 day");
    assert.isNull(yield* observe(5, true));
    yield* TestClock.adjust("1 day");
    const thirdDay = yield* observe(6);
    assert.equal(thirdDay?.distinctDays, 3);
    assert.isString(thirdDay?.promotedProposalId);
    assert.deepEqual(yield* observe(7), thirdDay);
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(
      yield* sql`
      SELECT external_id FROM optimization_proposal_provenance
      WHERE external_id LIKE 'lesson-promotion/v1/%'
    `,
      [{ external_id: "lesson-promotion/v1/audit-rejected" }],
    );
    assert.deepEqual(yield* sql`SELECT count(*) AS count FROM workflow_lesson_observations`, [
      { count: 6 },
    ]);
  }).pipe(Effect.provide(bank)),
);

it.effect(
  "reuses active memory per classKey, redacts secrets in detail, and re-promotes after dismissal",
  () =>
    Effect.gen(function* () {
      yield* seed("/fixture/repo");
      const proposals = yield* OptimizationProposals.OptimizationProposals;
      const lessons = yield* WorkflowLessons.WorkflowLessons;
      const sql = yield* SqlClient.SqlClient;
      const observe = Effect.fnUntraced(function* (sequence: number, detail?: string) {
        const proposal = yield* accepted(`check-failure ${sequence}`);
        const run = owner(`dedup-run-${sequence}`);
        const request = { projectId, proposal };
        yield* proposals.claimNextAccepted({ ...request, baseRevision: beginAt }, run);
        yield* proposals.finishClaim({ ...request, outcome: "reverted" }, run);
        return yield* lessons.recordLesson(
          {
            ...request,
            category: "verification-failed",
            failedCheckKey: "Targeted Tests!",
            ...(detail === undefined ? {} : { detail }),
          },
          run,
        );
      });

      const day1a = yield* observe(
        1,
        "AssertionError: expected x\nAuthorization: Bearer secret_leak_987",
      );
      const day1b = yield* observe(2, "second run same day");
      assert.deepEqual(day1a, { distinctDays: 1, promotedProposalId: null });
      assert.deepEqual(day1b, { distinctDays: 1, promotedProposalId: null });

      const memories = yield* sql<{ title: string; content: string }>`
        SELECT title, content FROM cross_project_memories WHERE project_id = ${projectId}
      `;
      assert.lengthOf(memories, 1);
      assert.include(memories[0]?.title ?? "", "(targeted-tests)");
      assert.include(memories[0]?.content ?? "", "AssertionError: expected x");
      assert.notInclude(memories[0]?.content ?? "", "secret_leak_987");

      yield* TestClock.adjust("1 day");
      assert.deepEqual(yield* observe(3), { distinctDays: 2, promotedProposalId: null });
      yield* TestClock.adjust("1 day");
      const cycle1 = yield* observe(4);
      assert.equal(cycle1?.distinctDays, 3);
      assert.isString(cycle1?.promotedProposalId);
      const firstId = OptimizationProposalId.make(cycle1!.promotedProposalId!);

      yield* proposals.triage({
        projectId,
        proposalId: firstId,
        expectedRevision: 1,
        disposition: "dismissed",
      });

      yield* TestClock.adjust("1 day");
      assert.deepEqual(yield* observe(5), { distinctDays: 1, promotedProposalId: null });
      yield* TestClock.adjust("1 day");
      assert.deepEqual(yield* observe(6), { distinctDays: 2, promotedProposalId: null });
      yield* TestClock.adjust("1 day");
      const cycle2 = yield* observe(7);
      assert.equal(cycle2?.distinctDays, 3);
      assert.isString(cycle2?.promotedProposalId);
      assert.notEqual(cycle2?.promotedProposalId, firstId);
      const secondProposal = yield* proposals.get({
        projectId,
        proposalId: OptimizationProposalId.make(cycle2!.promotedProposalId!),
      });
      assert.equal(secondProposal.disposition, "new");
      assert.lengthOf(
        yield* sql`SELECT 1 FROM cross_project_memories WHERE project_id = ${projectId}`,
        1,
      );
      assert.lengthOf(
        yield* sql`SELECT external_id FROM optimization_proposal_provenance WHERE external_id LIKE 'lesson-promotion/v1/verification-failed:targeted-tests%'`,
        2,
      );

      // Same-millisecond observation after dismissal and later priority edits on dismissed
      // proposals still count toward cycle 3, and 80-char failedCheckKey stays <= 120 chars.
      const secondId = OptimizationProposalId.make(cycle2!.promotedProposalId!);
      yield* proposals.triage({
        projectId,
        proposalId: secondId,
        expectedRevision: 1,
        disposition: "dismissed",
      });
      assert.deepEqual(yield* observe(8), { distinctDays: 1, promotedProposalId: null });
      yield* TestClock.adjust("1 day");
      yield* proposals.triage({
        projectId,
        proposalId: secondId,
        expectedRevision: 2,
        disposition: "dismissed",
        priority: 2,
      });
      assert.deepEqual(yield* observe(9), { distinctDays: 2, promotedProposalId: null });
      yield* TestClock.adjust("1 day");
      const cycle3 = yield* observe(10);
      assert.equal(cycle3?.distinctDays, 3);
      assert.isString(cycle3?.promotedProposalId);
      assert.notEqual(cycle3?.promotedProposalId, secondId);

      const longKeyRun = owner("iter-run-long-key");
      const propLong = yield* proposals.submit(
        { projectId, title: "Long key prop", body: "Check title limit." },
        { kind: "workflow", identity: "lesson-long-key-test" },
      );
      yield* proposals.triage({
        projectId,
        proposalId: propLong.proposal.id,
        expectedRevision: 1,
        disposition: "accepted",
      });
      yield* proposals.claimNextAccepted(
        { projectId, proposal: { id: propLong.proposal.id, revision: 2 }, baseRevision: beginAt },
        longKeyRun,
      );
      yield* proposals.finishClaim(
        {
          projectId,
          proposal: { id: propLong.proposal.id, revision: 2 },
          outcome: "reverted",
        },
        longKeyRun,
      );
      const longRes = yield* lessons.recordLesson(
        {
          projectId,
          proposal: { id: propLong.proposal.id, revision: 2 },
          category: "verification-failed",
          failedCheckKey: "k".repeat(80),
        },
        longKeyRun,
      );
      assert.equal(longRes?.distinctDays, 1);
      const longMem = yield* sql<{ title: string }>`
        SELECT m.title FROM workflow_lesson_observations o
        JOIN cross_project_memories m ON m.memory_id = o.memory_id
        WHERE o.project_id = ${projectId} AND o.class_key = ${`verification-failed:${"k".repeat(80)}`}
      `;
      assert.lengthOf(longMem, 1);
      assert.isAtMost((longMem[0]?.title ?? "").length, 120);
    }).pipe(Effect.provide(bank)),
);

const fixture = Effect.fn("AutonomousIterationTest.fixture")(function* (
  behavior: "approve" | "reject" | "drift" | "red" | "repair-verify" | "hold" | "quota",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const { baseDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const cwd = path.join(baseDir, "registered");
  yield* fs.makeDirectory(cwd);
  const git = (args: ReadonlyArray<string>, checkout = cwd) =>
    vcs
      .run({
        operation: "AutonomousIterationTest.git",
        command: "git",
        args,
        cwd: checkout,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim()));
  yield* git(["init", "-q", "-b", "main"]);
  yield* git(["config", "user.name", "Workflow Test"]);
  yield* git(["config", "user.email", "workflow@example.test"]);
  yield* fs.writeFileString(path.join(cwd, "code.txt"), "base\n");
  yield* git(["add", "code.txt"]);
  yield* git(["commit", "-qm", "initial"]);
  const base = yield* git(["rev-parse", "HEAD"]);
  const rootBranch = yield* git(["symbolic-ref", "HEAD"]);
  yield* seed(cwd);
  const proposal = yield* accepted("Fix the behavior");
  const input = {
    projectId,
    proposal,
    planner: [{ instanceId: "planner", model: "model" }],
    writer: [{ instanceId: "writer", model: "model" }],
    auditor: [{ instanceId: "auditor", model: "model" }],
    recipe: "git-diff-check",
  };
  const launches: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
  const held = yield* Deferred.make<void>();
  const continueHeld = yield* Deferred.make<void>();
  let holdWriter = behavior === "hold";
  let overQuota = behavior === "quota";
  const agents = Layer.succeed(WorkflowAgents, {
    isWebCodexBound: () => Effect.succeed(false),
    isSettled: () => Effect.succeed(!holdWriter),
    interrupt: () => Effect.succeed("stopped"),
    start: (request) =>
      Effect.gen(function* () {
        launches.push(request);
        assert.isTrue(request.localWorkspaceOnly);
        const workspace = request.launch?.workspace;
        assert.equal(workspace?.type, "existing_worktree");
        if (workspace?.type !== "existing_worktree")
          return yield* Effect.die("Expected existing worktree.");
        const worktreeFile = path.join(workspace.worktreePath, "code.txt");
        assert.notEqual(workspace.worktreePath, cwd);
        if (request.origin.step.startsWith("write")) {
          const writeInvalid =
            behavior === "red" ||
            (behavior === "repair-verify" && request.origin.step === "write-1");
          if (behavior === "repair-verify" && request.origin.step === "write-2") {
            assert.include(request.prompt, "whitespace");
          }
          yield* fs
            .writeFileString(worktreeFile, writeInvalid ? "candidate \n" : "candidate\n")
            .pipe(Effect.orDie);
        }
        if (behavior === "drift" && request.origin.step.startsWith("audit")) {
          yield* fs.writeFileString(worktreeFile, "changed during audit\n").pipe(Effect.orDie);
        }
        return { threadId: request.key, turnId: request.key };
      }),
    result: ({ turnId }) =>
      Effect.gen(function* () {
        const name = turnId.split("/").at(-2);
        if (name === "write-1" && holdWriter) {
          yield* Deferred.succeed(held, undefined);
          yield* Deferred.await(continueHeld);
        }
        return {
          ending: "completed",
          reply: "",
          detail: "",
          output:
            name === "plan"
              ? { steps: "Improve code", acceptance: "Candidate is clean" }
              : name?.startsWith("audit")
                ? { verdict: behavior === "reject" ? "revise" : "approve", findings: "Reviewed" }
                : { summary: "Updated code" },
        };
      }),
  });
  const quota = Layer.succeed(WorkflowQuota.WorkflowQuota, {
    eligible: (_project, candidates) => Effect.succeed(candidates),
    read: (options) =>
      Effect.map(DateTime.now, (now) =>
        (options?.instanceIds ?? []).map((instanceId) => ({
          instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "known" as const,
          checkedAt: DateTime.formatIso(now),
          windows: [{ id: "session", kind: "session" as const, usedPercent: overQuota ? 100 : 10 }],
        })),
      ),
  });
  const scoped = Layer.succeedContext(
    yield* Effect.context<
      | SqlClient.SqlClient
      | OptimizationProposals.OptimizationProposals
      | CrossProjectMemory.CrossProjectMemory
      | WorkflowLessons.WorkflowLessons
      | ProjectStore.ProjectStoreV2
      | VcsProcess.VcsProcess
      | GitVcsDriver.GitVcsDriver
      | ServerConfig.ServerConfig
    >(),
  );
  const workspace = IterationWorkspace.layer.pipe(
    Layer.provide(RevisionVerification.layer),
    Layer.provide(scoped),
  );
  const steps = IterationSteps.layer.pipe(
    Layer.provide(workspace),
    Layer.provide(RevisionVerification.layer),
    Layer.provide(
      Layer.mergeAll(
        scoped,
        Layer.mock(ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("test")),
        }),
      ),
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { T3CODE_WORKFLOW_PROJECTS: '{"autonomous-iteration@1":["iteration-test"]}' },
        }),
      ),
    ),
  );
  const definitions = yield* loadDefinitions(
    path.resolve(import.meta.dirname, "../../examples/workflows/autonomous-iteration.ts"),
  );
  const engine = WorkflowEngine.layer(definitions).pipe(
    Layer.provide(Layer.mergeAll(agents, quota, steps, scoped, NodeCrypto.layer)),
  );
  const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
    Effect.scoped(Effect.provide(use, engine));
  const start = Workflows.Workflows.use((workflows) =>
    workflows.start("autonomous-iteration", input, { idempotencyKey: "test" }),
  );
  const ended = (runId: string) =>
    Workflows.Workflows.use((workflows) =>
      workflows.waitFor(runId, ({ status }) =>
        ["completed", "stopped", "paused", "cancelled"].includes(status),
      ),
    );
  const sql = yield* SqlClient.SqlClient;
  const receipt = sql<{
    outcome: string;
    candidateHead: string | null;
    finalHead: string | null;
    record: string | null;
  }>`
    SELECT outcome, candidate_head AS candidateHead, final_head AS finalHead,
      verification_record_json AS record FROM optimization_proposal_iteration_receipts
    WHERE project_id = ${projectId} AND proposal_id = ${proposal.id}
  `;
  const unchanged = Effect.gen(function* () {
    assert.equal(yield* git(["rev-parse", "HEAD"]), base);
    assert.equal(yield* git(["symbolic-ref", "HEAD"]), rootBranch);
    assert.equal(yield* git(["status", "--porcelain"]), "");
    assert.equal(yield* fs.readFileString(path.join(cwd, "code.txt")), "base\n");
  });
  return {
    boot,
    start,
    ended,
    receipt,
    launches,
    unchanged,
    git,
    worktreesDir,
    base,
    held,
    workspace,
    recoverQuota: Effect.sync(() => {
      overQuota = false;
    }),
    allowWriterToSettle: Effect.sync(() => {
      holdWriter = false;
    }),
    interruptAndObserveCleanup: (runId: string) =>
      Workflows.Workflows.use((workflows) =>
        workflows
          .cancel(runId)
          .pipe(Effect.andThen(workflows.waitFor(runId, ({ status }) => status === "cancelled"))),
      ),
  };
});
const onDiskDatabase = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.promise(() =>
      assertIsolatedTestDbPath(config.dbPath, { fixtureRoot: config.baseDir }),
    );
    return Sqlite.layerFromPath(config.dbPath);
  }),
);
const integrationData = WorkflowLessons.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(OptimizationProposals.layer, CrossProjectMemory.layer, ProjectStore.layer),
  ),
  Layer.provideMerge(onDiskDatabase),
);
const integration = integrationData.pipe(
  Layer.provideMerge(gitLayer),
  Layer.provideMerge(dependencies),
);
const exercise = (
  behavior: "approve" | "reject" | "drift" | "red" | "repair-verify",
  outcome: "kept" | "reverted",
) =>
  Effect.gen(function* () {
    const test = yield* fixture(behavior);
    const run = yield* test.boot(Effect.flatMap(test.start, ({ runId }) => test.ended(runId)));
    assert.equal(run.status, outcome === "kept" ? "completed" : "stopped", run.detail ?? "");
    const [receipt] = yield* test.receipt;
    assert.equal(receipt?.outcome, outcome);
    assert.equal(receipt?.candidateHead, test.base);
    const models = test.launches.map(({ model }) => model?.instanceId);
    assert.deepEqual(
      models.slice(0, 3),
      behavior === "red" || behavior === "repair-verify"
        ? ["planner", "writer", "writer"]
        : ["planner", "writer", "auditor"],
    );
    if (behavior === "repair-verify") {
      assert.deepEqual(models, ["planner", "writer", "writer", "auditor"]);
    }
    if (behavior === "approve") {
      assert.deepEqual(
        test.launches.map(({ role }) => role),
        ["design", "implementation", "review"],
      );
    }
    yield* test.unchanged;
    const sql = yield* SqlClient.SqlClient;
    if (outcome === "reverted") {
      assert.equal(
        yield* test.git(["for-each-ref", "--format=%(refname)", "refs/heads/t3/iteration"]),
        "",
      );
      assert.lengthOf(yield* sql`SELECT 1 FROM workflow_lesson_observations`, 1);
      return;
    }
    assert.isString(receipt?.finalHead);
    assert.match(receipt?.record ?? "", /"audit":"approve"/u);
    assert.match(receipt?.record ?? "", /"final":\{/u);
    const tree = yield* test.git(["show", "-s", "--format=%T", receipt?.finalHead ?? "HEAD"]);
    assert.include(receipt?.record ?? "", `"tree":"${tree}"`);
    assert.equal(
      yield* test.git(["rev-list", "--count", `${test.base}..${receipt?.finalHead}`]),
      "1",
    );
    assert.equal(yield* test.git(["show", `${receipt?.finalHead}:code.txt`]), "candidate");
    assert.include(
      yield* test.git(["show", "-s", "--format=%B", receipt?.finalHead ?? "HEAD"]),
      "Verification record: ",
    );
  }).pipe(Effect.provide(integration));

it.live("keeps the exact independently audited tree in a single local commit", () =>
  exercise("approve", "kept"),
);
it.live("rolls back after a rejected audit and its single revision pass", () =>
  exercise("reject", "reverted"),
);
it.live("rolls back when the checkout changes during audit", () => exercise("drift", "reverted"));
it.live("rolls back a real failed verification and records the lesson", () =>
  exercise("red", "reverted"),
);
it.live(
  "repairs an initial verification failure with the failureExcerpt on attempt 2 and keeps it",
  () => exercise("repair-verify", "kept"),
);

it.live("serializes concurrent stage calls on the same iteration checkout", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const test = yield* fixture("approve");
    yield* Effect.gen(function* () {
      const workspace = yield* IterationWorkspace.IterationWorkspace;
      const key = { projectId, runId: "concurrent-stage", baseRevision: test.base };
      const checkout = yield* workspace.prepare(key);
      yield* fs.writeFileString(path.join(checkout.path, "code.txt"), "candidate\n");
      const [first, second] = yield* Effect.all([workspace.stage(key), workspace.stage(key)], {
        concurrency: 2,
      });
      assert.equal(first.tree, second.tree);
      yield* workspace.rollback(key);
    }).pipe(Effect.provide(test.workspace));
  }).pipe(Effect.provide(integration)),
);

it.live("rejects a symbolic iteration ref without deleting its target", () =>
  Effect.gen(function* () {
    const test = yield* fixture("approve");
    yield* Effect.gen(function* () {
      const workspace = yield* IterationWorkspace.IterationWorkspace;
      const key = { projectId, runId: "symbolic-iteration", baseRevision: test.base };
      const checkout = yield* workspace.prepare(key);
      yield* test.git(["worktree", "remove", checkout.path]);
      yield* test.git(["symbolic-ref", `refs/heads/${checkout.branch}`, "refs/heads/main"]);
      const rolledBack = yield* Effect.result(workspace.rollback(key));
      assert.equal(
        rolledBack._tag === "Failure" ? rolledBack.failure.reason : "removed",
        "ownership_uncertain",
      );
      assert.equal(yield* test.git(["rev-parse", "refs/heads/main"]), test.base);
      assert.equal(
        yield* test.git(["symbolic-ref", `refs/heads/${checkout.branch}`]),
        "refs/heads/main",
      );
    }).pipe(Effect.provide(test.workspace));
  }).pipe(Effect.provide(integration)),
);

it.live("requires the verified check inputs when finalizing a staged tree", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const test = yield* fixture("approve");
    yield* Effect.gen(function* () {
      const workspace = yield* IterationWorkspace.IterationWorkspace;
      const key = { projectId, runId: "ignored-commit-inputs", baseRevision: test.base };
      const checkout = yield* workspace.prepare(key);
      const env = path.join(checkout.path, ".env.local");
      yield* fs.writeFileString(path.join(checkout.path, ".gitignore"), ".env*\n");
      yield* fs.writeFileString(env, "IGNORED=1\n");
      const candidate = yield* workspace.stage(key, "check-changed");
      const keep = { ...key, candidate, verificationId: "a".repeat(64) };
      yield* fs.writeFileString(env, "IGNORED=2\n");
      const before = yield* Effect.flip(workspace.finalize(keep, "check-changed"));
      assert.equal(before.reason, "revision_changed");
      assert.equal(yield* test.git(["rev-parse", "HEAD"], checkout.path), test.base);

      yield* fs.writeFileString(env, "IGNORED=1\n");
      const hooks = yield* fs.makeTempDirectoryScoped({ prefix: "t3-iteration-hooks-" });
      const hook = path.join(hooks, "post-commit");
      yield* fs.writeFileString(hook, "#!/bin/sh\nprintf 'IGNORED=3\\n' > .env.local\n");
      yield* fs.chmod(hook, 0o700);
      yield* test.git(["config", "core.hooksPath", hooks]);
      const after = yield* Effect.flip(workspace.finalize(keep, "check-changed"));
      assert.equal(after.reason, "revision_changed");
      assert.notEqual(yield* test.git(["rev-parse", "HEAD"], checkout.path), test.base);
      yield* workspace.rollback(keep);
      assert.isFalse(yield* fs.exists(checkout.path));
    }).pipe(Effect.provide(test.workspace));
  }).pipe(Effect.provide(integration)),
);

it.live.each(["initial publication", "identity publication", "cancellation"] as const)(
  "recovers a reservation interrupted before %s",
  (crash) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const test = yield* fixture("approve");
      yield* Effect.gen(function* () {
        const workspace = yield* IterationWorkspace.IterationWorkspace;
        const key = { projectId, runId: "interrupted-reservation", baseRevision: test.base };
        const checkout = yield* workspace.prepare(key);
        const marker = path.join(path.dirname(checkout.path), "owner.json");
        const complete = yield* fs.readFileString(marker);
        const pending = JSON.stringify({
          root: yield* test.git(["rev-parse", "--show-toplevel"]),
          common: yield* test.git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
          base: test.base,
        });
        if (crash === "initial publication") {
          yield* test.git(["worktree", "remove", checkout.path]);
          yield* test.git(["branch", "-D", checkout.branch]);
          yield* fs.remove(marker);
        } else {
          yield* fs.writeFileString(marker, pending);
        }
        yield* fs.writeFileString(
          `${marker}.next`,
          crash === "initial publication" ? pending : complete,
        );
        if (crash !== "cancellation") assert.deepEqual(yield* workspace.prepare(key), checkout);
        yield* workspace.rollback(key);
        assert.isFalse(yield* fs.exists(checkout.path));
        assert.equal(
          yield* test.git(["for-each-ref", "--format=%(refname)", "refs/heads/t3/iteration"]),
          "",
        );
      }).pipe(Effect.provide(test.workspace));
    }).pipe(Effect.provide(integration)),
);

it.live.each(["no project change", "archive", "tracked folders"])(
  "cleans up a cancelled workflow after restoring its SQLite journal with %s",
  (change) =>
    Effect.gen(function* () {
      const test = yield* fixture("hold");
      const runId = yield* test.boot(
        Effect.gen(function* () {
          const { runId } = yield* test.start;
          yield* Deferred.await(test.held);
          return runId;
        }),
      );
      assert.equal((yield* test.receipt)[0]?.outcome, "claimed");
      const sql = yield* SqlClient.SqlClient;
      if (change === "archive") {
        yield* sql`UPDATE projection_projects SET archived_at = '2026-01-01' WHERE project_id = ${projectId}`;
      } else if (change === "tracked folders") {
        yield* sql`UPDATE projection_projects SET tracked_folders_json = '[{"path":"/fixture/src","name":"src"}]' WHERE project_id = ${projectId}`;
      }
      yield* test.allowWriterToSettle;
      yield* test.boot(test.interruptAndObserveCleanup(runId));
      assert.equal((yield* test.receipt)[0]?.outcome, "reverted");
      assert.equal(
        yield* test.git(["for-each-ref", "--format=%(refname)", "refs/heads/t3/iteration"]),
        "",
      );
      assert.isEmpty(yield* sql`SELECT 1 FROM workflow_lesson_observations`);
      yield* test.unchanged;
    }).pipe(Effect.provide(integration)),
);

it.live("preserves the checkout when it cannot establish that a cancelled writer stopped", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const test = yield* fixture("hold");
    yield* test.boot(
      Effect.gen(function* () {
        const { runId } = yield* test.start;
        yield* Deferred.await(test.held);
        yield* test.interruptAndObserveCleanup(runId);
      }),
    );
    assert.equal((yield* test.receipt)[0]?.outcome, "needs_attention");
    assert.lengthOf(yield* fs.readDirectory(test.worktreesDir), 1);
    yield* test.unchanged;
  }).pipe(Effect.provide(integration)),
);

it.live("parks quota durably before reserving a worktree and resumes with the same claim", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const test = yield* fixture("quota");
    const parked = yield* test.boot(
      Effect.gen(function* () {
        const { runId } = yield* test.start;
        const workflows = yield* Workflows.Workflows;
        return yield* workflows.waitFor(
          runId,
          ({ waitReason, status }) =>
            waitReason !== undefined || status === "stopped" || status === "paused",
        );
      }),
    );
    assert.equal(parked.status, "waiting", parked.detail ?? "");
    assert.isDefined(parked.waitReason);
    assert.isEmpty(yield* fs.readDirectory(test.worktreesDir));
    assert.isEmpty(test.launches);
    assert.equal((yield* test.receipt)[0]?.outcome, "claimed");
    yield* test.recoverQuota;
    const final = yield* test.boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const restored = yield* workflows.get(parked.runId);
        assert.deepEqual(restored.run.waitReason, parked.waitReason);
        yield* workflows.resume(parked.runId, parked.waitReason?.generation);
        return yield* test.ended(parked.runId);
      }),
    );
    assert.equal(final.status, "completed", final.detail ?? "");
    assert.equal((yield* test.receipt)[0]?.outcome, "kept");
    yield* test.unchanged;
  }).pipe(Effect.provide(integration)),
);
