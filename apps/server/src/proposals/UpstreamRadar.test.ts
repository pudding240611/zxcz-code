import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { OptimizationProposalId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import UpstreamRadarCursorMigration from "../persistence/Migrations/129_UpstreamRadarCursors.ts";
import UpstreamRadarWindowMigration from "../persistence/Migrations/130_UpstreamRadarScanWindow.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as OptimizationProposals from "./OptimizationProposals.ts";
import { layerCollector, projectId } from "./OptimizationProposals.testkit.ts";
import * as UpstreamRadar from "./UpstreamRadar.ts";

const makeTestLayer = () =>
  UpstreamRadar.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(
        UpstreamRadarCursorMigration.pipe(Effect.andThen(UpstreamRadarWindowMigration)),
      ).pipe(Layer.provideMerge(layerCollector)),
    ),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(NodeServices.layer),
  );

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.use((vcs) =>
    vcs.run({
      operation: "UpstreamRadar.test.git",
      command: "git",
      args,
      cwd,
      timeoutMs: 15_000,
    }),
  );

const setupRepos = Effect.fn("upstreamRadar.test.setupRepos")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-upstream-radar-" });
  const upstreamBare = path.join(root, "upstream.git");
  const originBare = path.join(root, "origin.git");
  const upstreamWork = path.join(root, "upstream-work");
  const localRepo = path.join(root, "local");

  yield* fs.makeDirectory(upstreamBare, { recursive: true });
  yield* fs.makeDirectory(originBare, { recursive: true });
  yield* fs.makeDirectory(upstreamWork, { recursive: true });
  yield* git(upstreamBare, ["init", "--bare", "-q", "--initial-branch=main"]);
  yield* git(originBare, ["init", "--bare", "-q", "--initial-branch=main"]);

  yield* git(upstreamWork, ["init", "-q", "--initial-branch=main"]);
  yield* git(upstreamWork, ["config", "user.name", "Upstream Maintainer"]);
  yield* git(upstreamWork, ["config", "user.email", "upstream@example.test"]);
  yield* fs.writeFileString(path.join(upstreamWork, "README.md"), "# base\n");
  yield* git(upstreamWork, ["add", "."]);
  yield* git(upstreamWork, ["commit", "-q", "-m", "chore: initial repo"]);
  yield* git(upstreamWork, ["remote", "add", "origin", upstreamBare]);
  yield* git(upstreamWork, ["push", "-q", "-u", "origin", "main"]);

  yield* git(root, ["clone", "-q", upstreamBare, localRepo]);
  yield* git(localRepo, ["remote", "rename", "origin", "upstream"]);
  yield* git(localRepo, ["remote", "add", "origin", originBare]);
  return { root, upstreamBare, upstreamWork, localRepo, fs, path };
});

it.effect(
  "discovers non-origin remotes, previews dry-run, ingests redacted candidates idempotently, and tracks cursors",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const radar = yield* UpstreamRadar.UpstreamRadar;
      const proposals = yield* OptimizationProposals.OptimizationProposals;
      const { upstreamWork, localRepo, fs, path } = yield* setupRepos();

      yield* sql`
        UPDATE projection_projects SET workspace_root = ${localRepo} WHERE project_id = ${projectId}
      `;

      const initialSources = yield* radar.listSources({ projectId });
      assert.equal(initialSources.sources.length, 1);
      assert.equal(initialSources.sources[0]?.sourceKey, "upstream");
      assert.isNull(initialSources.sources[0]?.lastScannedSha);

      // Add high-signal commits plus noise and a commit subject with a secret lookalike.
      yield* fs.makeDirectory(path.join(upstreamWork, "apps/server/src/auth"), { recursive: true });
      yield* fs.writeFileString(
        path.join(upstreamWork, "apps/server/src/auth/tokenGuard.ts"),
        "export const safe = true;\n",
      );
      yield* git(upstreamWork, ["add", "."]);
      yield* git(upstreamWork, [
        "commit",
        "-q",
        "-m",
        "fix(auth): prevent token traversal via symlink",
      ]);

      yield* fs.makeDirectory(path.join(upstreamWork, "apps/server/src/orchestration-v2"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(upstreamWork, "apps/server/src/orchestration-v2/cache.ts"),
        "export const cached = 1;\n",
      );
      yield* git(upstreamWork, ["add", "."]);
      yield* git(upstreamWork, [
        "commit",
        "-q",
        "-m",
        "perf(orchestration): batch sqlite cache invalidation",
      ]);

      yield* fs.makeDirectory(path.join(upstreamWork, "apps/server/src/usage"), {
        recursive: true,
      });
      yield* fs.writeFileString(
        path.join(upstreamWork, "apps/server/src/usage/stale.ts"),
        "export const refresh = true;\n",
      );
      yield* git(upstreamWork, ["add", "."]);
      yield* git(upstreamWork, [
        "commit",
        "-q",
        "-m",
        "fix(usage): prevent stale token=real_secret_token_987654 leak",
      ]);

      yield* fs.writeFileString(path.join(upstreamWork, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
      yield* git(upstreamWork, ["add", "."]);
      yield* git(upstreamWork, ["commit", "-q", "-m", "chore: update lockfile"]);

      yield* fs.makeDirectory(path.join(upstreamWork, "bulk"), { recursive: true });
      for (let i = 0; i < 26; i++) {
        yield* fs.writeFileString(
          path.join(upstreamWork, `bulk/file-${i}.ts`),
          `export const n=${i};\n`,
        );
      }
      yield* git(upstreamWork, ["add", "."]);
      yield* git(upstreamWork, ["commit", "-q", "-m", "refactor: touch 26 files"]);
      yield* git(upstreamWork, ["push", "-q", "origin", "main"]);

      // 1. Dry-run fetches & previews scored candidates without submitting proposals or moving cursor.
      const preview = yield* radar.scan({ projectId, fetch: true, dryRun: true });
      assert.isTrue(preview.dryRun);
      assert.equal(preview.createdCount, 0);
      assert.equal(preview.duplicateCount, 0);
      assert.equal(preview.candidates.length, 5);
      assert.equal(preview.candidates.filter((c) => c.outcome === null).length, 3);
      assert.equal(preview.candidates.filter((c) => c.outcome === "skipped").length, 2);
      assert.equal(preview.candidates.find((c) => c.category === "security")?.score, 95);
      const afterPreviewSources = yield* radar.listSources({ projectId });
      assert.isNull(afterPreviewSources.sources[0]?.lastScannedSha);
      assert.equal((yield* proposals.list({ projectId })).proposals.length, 0);

      // 2. Non-dry-run ingests scored candidates, redacts credentials, and saves cursor.
      const applied = yield* radar.scan({ projectId, dryRun: false });
      assert.isFalse(applied.dryRun);
      assert.equal(applied.createdCount, 3);
      assert.equal(applied.duplicateCount, 0);
      assert.isNotNull(applied.scannedSources[0]?.lastScannedSha);

      const stored = yield* proposals.list({ projectId });
      assert.equal(stored.proposals.length, 3);
      for (const item of stored.proposals) {
        assert.notInclude(item.title, "real_secret_token_987654");
        const detail = yield* proposals.get({
          projectId,
          proposalId: OptimizationProposalId.make(item.id),
        });
        assert.notInclude(detail.body, "real_secret_token_987654");
      }

      // 3. Re-scanning without new commits is idempotent and scans 0 candidates.
      const rescan = yield* radar.scan({ projectId });
      assert.equal(rescan.createdCount, 0);
      assert.equal(rescan.candidates.length, 0);

      // 4. Pushing one new commit only scans that incremental commit.
      yield* fs.writeFileString(
        path.join(upstreamWork, "apps/server/src/usage/stale.ts"),
        "export const refresh = 2;\n",
      );
      yield* git(upstreamWork, ["add", "."]);
      yield* git(upstreamWork, [
        "commit",
        "-q",
        "-m",
        "fix(usage): guard concurrent stale refresh",
      ]);
      yield* git(upstreamWork, ["push", "-q", "origin", "main"]);

      const incremental = yield* radar.scan({ projectId, fetch: true });
      assert.equal(incremental.candidates.length, 1);
      assert.equal(incremental.createdCount, 1);

      // 5. Credential-bearing HTTPS remote URLs (including arbitrary query strings) are sanitized.
      yield* git(localRepo, [
        "remote",
        "add",
        "runner-upstream",
        "https://octocat:ghp_1234567890abcdefghijklmnop@example.com/org/runner-upstream.git?custom_secret=abc123#frag",
      ]);
      const sanitized = yield* radar.listSources({ projectId });
      const runnerUpstream = sanitized.sources.find(
        (source) => source.sourceKey === "runner-upstream",
      );
      assert.isDefined(runnerUpstream);
      assert.notInclude(runnerUpstream?.remoteUrl ?? "", "ghp_1234567890abcdefghijklmnop");
      assert.notInclude(runnerUpstream?.remoteUrl ?? "", "octocat");
      assert.notInclude(runnerUpstream?.remoteUrl ?? "", "custom_secret");
      assert.notInclude(runnerUpstream?.remoteUrl ?? "", "frag");

      // 6. Bounded maxCommits advances cursor oldest-first without dropping commits, and partial remote failure does not block healthy remotes.
      for (let i = 1; i <= 3; i++) {
        yield* fs.writeFileString(
          path.join(upstreamWork, `apps/server/src/usage/batch-${i}.ts`),
          `export const batch = ${i};\n`,
        );
        yield* git(upstreamWork, ["add", "."]);
        yield* git(upstreamWork, ["commit", "-q", "-m", `fix(usage): batch commit ${i}`]);
      }
      yield* git(upstreamWork, ["push", "-q", "origin", "main"]);
      yield* git(localRepo, ["fetch", "--no-tags", "-q", "upstream"]);

      const batch1 = yield* radar.scan({ projectId, maxCommits: 2 });
      assert.equal(batch1.createdCount, 2);
      assert.isTrue(batch1.truncated);
      assert.deepEqual(batch1.failedSources, ["runner-upstream"]);
      assert.equal(batch1.candidates[0]?.subject, "fix(usage): batch commit 1");
      assert.equal(batch1.candidates[1]?.subject, "fix(usage): batch commit 2");

      const batch2 = yield* radar.scan({ projectId, maxCommits: 2 });
      assert.equal(batch2.createdCount, 1);
      assert.isUndefined(batch2.truncated);
      assert.equal(batch2.candidates[0]?.subject, "fix(usage): batch commit 3");
      const batchProposal = yield* proposals.get({
        projectId,
        proposalId: OptimizationProposalId.make(batch2.candidates[0]!.proposalId!),
      });
      assert.isAtMost(batchProposal.priority ?? 0, 1);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("pages merged histories once and catches up when the upstream advances mid-scan", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const radar = yield* UpstreamRadar.UpstreamRadar;
    const { upstreamWork, localRepo, fs, path } = yield* setupRepos();
    yield* sql`UPDATE projection_projects SET workspace_root = ${localRepo} WHERE project_id = ${projectId}`;

    const commit = Effect.fnUntraced(function* (file: string, value: number) {
      yield* fs.writeFileString(path.join(upstreamWork, file), `${value}\n`);
      yield* git(upstreamWork, ["add", file]);
      yield* git(upstreamWork, ["commit", "-q", "-m", `fix: update ${file} to ${value}`]);
      return (yield* git(upstreamWork, ["rev-parse", "HEAD"])).stdout.trim();
    });
    yield* git(upstreamWork, ["branch", "topic"]);
    const expected: string[] = [];
    for (const branch of ["main", "topic"]) {
      yield* git(upstreamWork, ["checkout", "-q", branch]);
      for (let i = 1; i <= 3; i++) expected.push(yield* commit(`${branch}.txt`, i));
    }
    yield* git(upstreamWork, ["checkout", "-q", "main"]);
    yield* git(upstreamWork, ["merge", "-q", "--no-ff", "-m", "Merge topic", "topic"]);
    yield* git(upstreamWork, ["push", "-q", "origin", "main"]);

    const page = { projectId, maxCommits: 2 };
    const first = yield* radar.scan({ ...page, fetch: true });
    assert.isTrue(first.truncated);
    expected.push(yield* commit("next.txt", 1));
    yield* git(upstreamWork, ["push", "-q", "origin", "main"]);

    const preview = yield* radar.scan({ ...page, fetch: true, dryRun: true });
    const second = yield* radar.scan(page);
    assert.deepEqual(
      second.candidates.map((c) => c.sha),
      preview.candidates.map((c) => c.sha),
    );
    const third = yield* radar.scan(page);
    const fourth = yield* radar.scan(page);
    const seen = [first, second, third, fourth].flatMap((result) =>
      result.candidates.map((c) => c.sha),
    );
    assert.deepEqual(seen.toSorted(), expected.toSorted());
    assert.equal(fourth.scannedSources[0]?.lastScannedSha, expected.at(-1));
    assert.isUndefined(fourth.truncated);
    assert.isEmpty((yield* radar.scan(page)).candidates);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "scores security dep bumps and core protocol paths while skipping out-of-scope paths",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const radar = yield* UpstreamRadar.UpstreamRadar;
      const { upstreamWork, localRepo, fs, path } = yield* setupRepos();
      yield* sql`UPDATE projection_projects SET workspace_root = ${localRepo} WHERE project_id = ${projectId}`;

      const commitFile = Effect.fnUntraced(function* (relPath: string, message: string) {
        const fullPath = path.join(upstreamWork, relPath);
        yield* fs.makeDirectory(path.dirname(fullPath), { recursive: true });
        yield* fs.writeFileString(fullPath, `${message}\n`);
        yield* git(upstreamWork, ["add", relPath]);
        yield* git(upstreamWork, ["commit", "-q", "-m", message]);
      });

      yield* commitFile("package.json", "chore(deps): bump Node to 26.15.1 for its security fixes");
      yield* commitFile(
        "packages/provider-acp/src/server/adapter.ts",
        "fix(provider-acp): keep command output when raw output is empty",
      );
      yield* commitFile(
        "packages/effect-acp/src/client.ts",
        "fix(effect-acp): settle termination failure on interrupt",
      );
      yield* commitFile(
        "packages/provider-cursor/src/server/adapter.ts",
        "fix(cursor): handle sandbox command refusal",
      );
      yield* commitFile(
        "apps/web/src/components/files/office/worker-rpc.ts",
        "fix(web): preserve Word equations in preview",
      );
      yield* git(upstreamWork, ["push", "-q", "origin", "main"]);

      const preview = yield* radar.scan({ projectId, fetch: true, dryRun: true });
      const bySubject = (needle: string) =>
        preview.candidates.find((candidate) => candidate.subject.includes(needle));

      const nodeSecurity = bySubject("bump Node to 26.15.1");
      assert.equal(nodeSecurity?.category, "security");
      assert.isAtLeast(nodeSecurity?.score ?? 0, 70);
      assert.isNull(nodeSecurity?.outcome);

      const providerAcp = bySubject("provider-acp");
      assert.equal(providerAcp?.category, "bugfix");
      assert.equal(providerAcp?.score, 85);
      assert.isNull(providerAcp?.outcome);

      const effectAcp = bySubject("effect-acp");
      assert.equal(effectAcp?.category, "bugfix");
      assert.equal(effectAcp?.score, 85);
      assert.isNull(effectAcp?.outcome);

      const cursorFix = bySubject("cursor");
      assert.equal(cursorFix?.score, 0);
      assert.equal(cursorFix?.outcome, "skipped");

      const officeFix = bySubject("Word equations");
      assert.equal(officeFix?.score, 0);
      assert.equal(officeFix?.outcome, "skipped");
    }).pipe(Effect.provide(makeTestLayer())),
);
