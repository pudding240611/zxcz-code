#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const DEFAULT_UPSTREAM_REMOTE = "upstream";
export const DEFAULT_UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";
export const DEFAULT_UPSTREAM_BRANCH = "main";
export const DEFAULT_BASE_REF = "HEAD";

export interface ForkCommit {
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
}

export interface UpstreamSyncReport {
  readonly remote: string;
  readonly remoteUrl: string;
  readonly remoteAdded: boolean;
  readonly fetched: boolean;
  readonly upstreamRef: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly upstreamSha: string;
  readonly mergeBaseSha: string;
  readonly behind: number;
  readonly ahead: number;
  readonly forkCommits: ReadonlyArray<ForkCommit>;
  readonly conflictFiles: ReadonlyArray<string>;
}

export class UpstreamSyncGitError extends Schema.TaggedError<
  UpstreamSyncGitError,
  { readonly brand: unique symbol }
>()("UpstreamSyncGitError", {
  args: Schema.Array(Schema.String),
  exitCode: Schema.Int,
  stderr: Schema.String,
}) {
  override get message(): string {
    const detail = this.stderr.trim();
    return `git ${this.args.join(" ")} exited with code ${this.exitCode}${detail ? `: ${detail}` : ""}`;
  }
}

export class UpstreamSyncParseError extends Schema.TaggedError<
  UpstreamSyncParseError,
  { readonly brand: unique symbol }
>()("UpstreamSyncParseError", {
  operation: Schema.String,
  output: Schema.String,
}) {
  override get message(): string {
    return `Unexpected output from ${this.operation}: ${this.output.trim()}`;
  }
}

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const collectText = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.mkString(Stream.decodeText(stream));

const runGitRaw = Effect.fn("forkUpstreamSync.runGitRaw")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], {
          cwd,
          env: { GIT_TERMINAL_PROMPT: "0" },
          extendEnv: true,
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectText(handle.stdout), collectText(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode: Number(exitCode) };
    }),
  );
});

const runGit = Effect.fn("forkUpstreamSync.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const result = yield* runGitRaw(cwd, args);
  if (result.exitCode !== 0) {
    return yield* new UpstreamSyncGitError({
      args: [...args],
      exitCode: result.exitCode,
      stderr: result.stderr,
    });
  }
  return result.stdout;
});

export function parseBehindAheadCounts(stdout: string): {
  readonly behind: number;
  readonly ahead: number;
} | null {
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(stdout);
  if (match === null) return null;
  return {
    behind: Number.parseInt(match[1] ?? "0", 10),
    ahead: Number.parseInt(match[2] ?? "0", 10),
  };
}

export function parseForkCommits(stdout: string): ReadonlyArray<ForkCommit> {
  const commits: Array<ForkCommit> = [];
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    const firstTab = line.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = line.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    commits.push({
      sha: line.slice(0, firstTab),
      shortSha: line.slice(firstTab + 1, secondTab),
      subject: line.slice(secondTab + 1),
    });
  }
  return commits;
}

/**
 * Parses `git merge-tree --write-tree --name-only --no-messages -z` output.
 * Entry 0 is the resulting tree OID; subsequent non-empty entries until the
 * section separator are conflicted file paths.
 */
export function parseMergeTreeConflictFiles(stdout: string): ReadonlyArray<string> {
  if (stdout.length === 0) return [];
  const parts = stdout.split("\0");
  const files = new Set<string>();
  for (const entry of parts.slice(1)) {
    if (entry.length === 0) break;
    files.add(entry);
  }
  return [...files].toSorted();
}

export const formatUpstreamSyncReport = (report: UpstreamSyncReport): string => {
  const lines: Array<string> = [
    `Upstream remote: ${report.remote} (${report.remoteUrl})${report.remoteAdded ? " [added]" : ""}`,
    `Comparing: ${report.baseRef} (${report.baseSha.slice(0, 10)}) vs ${report.upstreamRef} (${report.upstreamSha.slice(0, 10)})`,
    `Merge base: ${report.mergeBaseSha.slice(0, 10)}`,
    `Divergence: behind ${report.behind}, ahead ${report.ahead}`,
    "",
    `Fork commits not in ${report.upstreamRef} (${report.forkCommits.length}):`,
  ];

  if (report.forkCommits.length === 0) {
    lines.push("  (none)");
  } else {
    for (const commit of report.forkCommits) {
      lines.push(`  ${commit.shortSha} ${commit.subject}`);
    }
  }

  lines.push("");
  if (report.conflictFiles.length === 0) {
    lines.push(`Dry-run merge (${report.baseRef} + ${report.upstreamRef}): clean (0 conflicts)`);
  } else {
    lines.push(
      `Dry-run merge (${report.baseRef} + ${report.upstreamRef}): ${report.conflictFiles.length} conflicting file${report.conflictFiles.length === 1 ? "" : "s"}:`,
    );
    for (const file of report.conflictFiles) {
      lines.push(`  ${file}`);
    }
  }

  return lines.join("\n");
};

export interface InspectUpstreamSyncOptions {
  readonly cwd?: string;
  readonly remote?: string;
  readonly url?: string;
  readonly upstreamBranch?: string;
  readonly baseRef?: string;
  readonly fetch?: boolean;
}

export const inspectUpstreamSync = Effect.fn("forkUpstreamSync.inspect")(function* (
  options: InspectUpstreamSyncOptions = {},
) {
  const cwd = options.cwd ?? (yield* RepoRoot);
  const remote = options.remote ?? DEFAULT_UPSTREAM_REMOTE;
  const fallbackUrl = options.url ?? DEFAULT_UPSTREAM_URL;
  const upstreamBranch = options.upstreamBranch ?? DEFAULT_UPSTREAM_BRANCH;
  const baseRef = options.baseRef ?? DEFAULT_BASE_REF;
  const shouldFetch = options.fetch ?? true;

  const existingUrl = yield* runGitRaw(cwd, ["remote", "get-url", remote]);
  let remoteUrl: string;
  let remoteAdded = false;
  if (existingUrl.exitCode === 0) {
    remoteUrl = existingUrl.stdout.trim();
  } else {
    yield* runGit(cwd, ["remote", "add", remote, fallbackUrl]);
    remoteUrl = fallbackUrl;
    remoteAdded = true;
  }

  if (shouldFetch) {
    yield* runGit(cwd, ["fetch", "--no-tags", remote, upstreamBranch]);
  }

  const upstreamRef = `${remote}/${upstreamBranch}`;
  const baseSha = (yield* runGit(cwd, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
  const upstreamSha = (yield* runGit(cwd, [
    "rev-parse",
    "--verify",
    `${upstreamRef}^{commit}`,
  ])).trim();
  const mergeBaseSha = (yield* runGit(cwd, ["merge-base", baseSha, upstreamSha])).trim();

  const countsOutput = yield* runGit(cwd, [
    "rev-list",
    "--left-right",
    "--count",
    `${upstreamSha}...${baseSha}`,
  ]);
  const counts = parseBehindAheadCounts(countsOutput);
  if (counts === null) {
    return yield* new UpstreamSyncParseError({
      operation: "git rev-list --left-right --count",
      output: countsOutput,
    });
  }

  const commitsOutput = yield* runGit(cwd, [
    "log",
    "--format=%H%x09%h%x09%s",
    `${upstreamSha}..${baseSha}`,
  ]);
  const forkCommits = parseForkCommits(commitsOutput);

  const mergeTree = yield* runGitRaw(cwd, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    baseSha,
    upstreamSha,
  ]);
  if (mergeTree.exitCode !== 0 && mergeTree.exitCode !== 1) {
    return yield* new UpstreamSyncGitError({
      args: [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        baseSha,
        upstreamSha,
      ],
      exitCode: mergeTree.exitCode,
      stderr: mergeTree.stderr,
    });
  }
  const conflictFiles =
    mergeTree.exitCode === 0 ? [] : parseMergeTreeConflictFiles(mergeTree.stdout);

  return {
    remote,
    remoteUrl,
    remoteAdded,
    fetched: shouldFetch,
    upstreamRef,
    baseRef,
    baseSha,
    upstreamSha,
    mergeBaseSha,
    behind: counts.behind,
    ahead: counts.ahead,
    forkCommits,
    conflictFiles,
  } satisfies UpstreamSyncReport;
});

const command = Command.make(
  "fork-upstream-sync",
  {
    remote: Flag.String("remote").pipe(
      Flag.withDescription("Git remote name for upstream."),
      Flag.withDefault(DEFAULT_UPSTREAM_REMOTE),
    ),
    url: Flag.String("url").pipe(
      Flag.withDescription("Upstream git URL used if the remote is missing."),
      Flag.withDefault(DEFAULT_UPSTREAM_URL),
    ),
    upstreamBranch: Flag.String("upstream-branch").pipe(
      Flag.withDescription("Upstream branch name to compare against."),
      Flag.withDefault(DEFAULT_UPSTREAM_BRANCH),
    ),
    base: Flag.String("base").pipe(
      Flag.withDescription("Local commit or branch ref to compare."),
      Flag.withDefault(DEFAULT_BASE_REF),
    ),
    noFetch: Flag.Boolean("no-fetch").pipe(
      Flag.withDescription("Skip fetching the upstream remote."),
      Flag.withDefault(false),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Output the status report as JSON."),
      Flag.withDefault(false),
    ),
  },
  ({ remote, url, upstreamBranch, base, noFetch, json }) =>
    inspectUpstreamSync({
      remote,
      url,
      upstreamBranch,
      baseRef: base,
      fetch: !noFetch,
    }).pipe(
      Effect.flatMap((report) =>
        Console.log(json ? JSON.stringify(report, null, 2) : formatUpstreamSyncReport(report)),
      ),
    ),
).pipe(
  Command.withDescription(
    "Fetch upstream and report fork divergence and dry-run merge conflicts without modifying the working tree.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
