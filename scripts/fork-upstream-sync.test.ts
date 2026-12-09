import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  formatUpstreamSyncReport,
  inspectUpstreamSync,
  parseBehindAheadCounts,
  parseForkCommits,
  parseMergeTreeConflictFiles,
} from "./fork-upstream-sync.ts";

it.effect("parses behind/ahead counts, fork commits, and merge-tree conflict output", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(parseBehindAheadCounts("12\t36\n"), { behind: 12, ahead: 36 });
    assert.equal(parseBehindAheadCounts("not-a-count"), null);

    assert.deepStrictEqual(
      parseForkCommits(
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\taaaaaaa\tfeat: first commit\n" +
          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\tbbbbbbb\tfix: second commit\n",
      ),
      [
        {
          sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          shortSha: "aaaaaaa",
          subject: "feat: first commit",
        },
        {
          sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          shortSha: "bbbbbbb",
          subject: "fix: second commit",
        },
      ],
    );

    assert.deepStrictEqual(
      parseMergeTreeConflictFiles("0123456789abcdef\0apps/server/src/ws.ts\0README.md\0\0ignored"),
      ["README.md", "apps/server/src/ws.ts"],
    );
    assert.deepStrictEqual(parseMergeTreeConflictFiles("0123456789abcdef\0"), []);
  }),
);

it.effect(
  "adds missing upstream remote, reports divergence and dry-run conflicts without touching the working tree",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

        const runGit = (cwd: string, args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner.spawn(
                ChildProcess.make("git", args, {
                  cwd,
                  env: {
                    GIT_AUTHOR_NAME: "Test",
                    GIT_AUTHOR_EMAIL: "test@example.com",
                    GIT_COMMITTER_NAME: "Test",
                    GIT_COMMITTER_EMAIL: "test@example.com",
                  },
                  extendEnv: true,
                }),
              );
              const code = Number(yield* handle.exitCode);
              assert.equal(code, 0, `git ${args.join(" ")} failed`);
            }),
          );

        const root = yield* fs.makeTempDirectoryScoped({ prefix: "fork-upstream-sync-" });
        const upstreamDir = path.join(root, "upstream");
        const forkDir = path.join(root, "fork");
        yield* fs.makeDirectory(upstreamDir);

        yield* runGit(upstreamDir, ["init", "-b", "main"]);
        yield* fs.writeFileString(path.join(upstreamDir, "shared.txt"), "base\n");
        yield* runGit(upstreamDir, ["add", "shared.txt"]);
        yield* runGit(upstreamDir, ["commit", "-m", "base commit"]);

        yield* runGit(root, ["clone", "--origin", "origin", upstreamDir, forkDir]);

        // Advance upstream on the same file to create a conflict.
        yield* fs.writeFileString(path.join(upstreamDir, "shared.txt"), "upstream change\n");
        yield* runGit(upstreamDir, ["commit", "-am", "upstream change"]);

        // Advance fork with a conflicting edit plus an uncommitted dirty file.
        yield* fs.writeFileString(path.join(forkDir, "shared.txt"), "fork change\n");
        yield* runGit(forkDir, ["commit", "-am", "fork change"]);
        yield* fs.writeFileString(path.join(forkDir, "dirty.txt"), "uncommitted\n");

        const report = yield* inspectUpstreamSync({
          cwd: forkDir,
          url: upstreamDir,
        });

        assert.equal(report.remote, "upstream");
        assert.equal(report.remoteAdded, true);
        assert.equal(report.fetched, true);
        assert.equal(report.behind, 1);
        assert.equal(report.ahead, 1);
        assert.equal(report.forkCommits.length, 1);
        assert.equal(report.forkCommits[0]?.subject, "fork change");
        assert.deepStrictEqual(report.conflictFiles, ["shared.txt"]);

        // Working tree remains untouched.
        assert.equal(yield* fs.readFileString(path.join(forkDir, "shared.txt")), "fork change\n");
        assert.equal(yield* fs.readFileString(path.join(forkDir, "dirty.txt")), "uncommitted\n");

        const formatted = formatUpstreamSyncReport(report);
        assert.include(formatted, "behind 1, ahead 1");
        assert.include(formatted, "shared.txt");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
