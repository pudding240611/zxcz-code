import {
  type OptimizationProposalEvidenceRef,
  type ProjectId,
  UpstreamRadarCandidate,
  type UpstreamRadarCandidateOutcome,
  type UpstreamRadarCategory,
  UpstreamRadarListSourcesInput,
  type UpstreamRadarListSourcesResult,
  UpstreamRadarRpcError,
  UpstreamRadarScanInput,
  type UpstreamRadarScanResult,
  type UpstreamRadarSource,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { hasSensitiveMemoryContent, redactSensitiveExcerpt } from "../memory/MemoryContent.ts";
import * as OptimizationProposals from "./OptimizationProposals.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

export class UpstreamRadarError extends Schema.TaggedError<
  UpstreamRadarError,
  { readonly brand: unique symbol }
>()("UpstreamRadarError", {
  ...UpstreamRadarRpcError.fields,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return this.toRpcError().message;
  }

  toRpcError(): UpstreamRadarRpcError {
    return new UpstreamRadarRpcError({ reason: this.reason });
  }
}

export class UpstreamRadar extends Context.Service<
  UpstreamRadar,
  {
    readonly listSources: (
      input: UpstreamRadarListSourcesInput,
    ) => Effect.Effect<UpstreamRadarListSourcesResult, UpstreamRadarError>;
    readonly scan: (
      input: UpstreamRadarScanInput,
    ) => Effect.Effect<UpstreamRadarScanResult, UpstreamRadarError>;
  }
>()("t3/proposals/UpstreamRadar") {}

interface CursorRow {
  readonly sourceKey: string;
  readonly remoteUrl: string;
  readonly branchRef: string;
  readonly lastScannedSha: string;
  readonly scannedAt: string;
  readonly scanWindowJson: string | null;
}

interface DiscoveredRemote {
  readonly sourceKey: string;
  readonly remoteName: string;
  readonly remoteUrl: string;
}

interface ParsedCommit {
  readonly sha: string;
  readonly subject: string;
  readonly paths: ReadonlyArray<string>;
}

const MAX_SOURCES = 24;
const MAX_CANDIDATES = 200;
const MIN_CANDIDATE_SCORE = 50;
const MAX_FILES_CHANGED = 25;
const GIT_TIMEOUT_MS = 20_000;

const LOCKFILE_OR_DOC_NOISE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|bun\.lockb?|yarn\.lock|CHANGELOG\.md)$/iu;
const MARKETING_OR_ASSET_PATH =
  /(?:^apps\/marketing\/|\.(?:png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot)$)/iu;
const RELEASE_NOISE_SUBJECT =
  /^(?:chore\((?:release|deps?)\)|release:|bump version|merge pull request\b)/iu;
const BRANDING_ONLY_SUBJECT = /\b(?:rebrand|trademark|favicon|t3 logo|brand mark)\b/iu;

const SECURITY_PATTERN =
  /\b(?:security|auth|csrf|xss|ssrf|token|secret|permission|scope|sanitize|redact|traversal|symlink|injection|cve)\b/iu;
const PERF_PATTERN =
  /\b(?:perf|performance|cache|index|sqlite|virtualiz\w*|memo\w*|latency|faster|debounce|throttle|oom|memory leak|stream|batch)\b/iu;
const BUGFIX_PATTERN =
  /\b(?:fix|bug|race|crash|leak|stale|hang|deadlock|regression|retry|reconnect|prevent|guard|cleanup|drain)\b/iu;
const CORE_RUNTIME_PATH =
  /^(?:apps\/server\/src|packages\/(?:client-runtime|shared|contracts|provider-core|provider-acp|effect-acp|effect-codex-app-server)\/src)\//u;
const HIGH_VALUE_PATH =
  /(?:orchestration|Adapters\/|provider-acp\/|effect-acp\/|effect-codex-app-server\/|provider\/acp\/|Remote(?:Binding|Policy|GitAdapter|JobBridge|ProcessSandbox)|Sqlite|ws\.ts|auth\/|usage\/|workflows\/|projection|memory\/|proposals\/)/iu;
const OUT_OF_SCOPE_FORK_PATH =
  /^(?:packages\/provider-(?:cursor|fx|grok|kiro|muse|opencode|pi|acp-registry)\/|packages\/source-control-(?:azure-devops|bitbucket|cursor-origin|forgejo|gitcafe|gitlab|tanstack-source)\/|apps\/web\/src\/components\/files\/(?:office\/|epub\/|OfficeViewer|EpubViewer))/u;
const TEST_FILE_PATH = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const decodeListSources = Schema.decodeUnknownEffect(UpstreamRadarListSourcesInput);
const decodeScan = Schema.decodeUnknownEffect(UpstreamRadarScanInput);
const commitSha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu));
const scanWindowJson = Schema.fromJsonString(
  Schema.Struct({
    tip: commitSha,
    exclusions: Schema.Array(commitSha).check(Schema.isMaxLength(2)),
  }),
);
const decodeScanWindow = Schema.decodeUnknownEffect(scanWindowJson);
const encodeScanWindow = Schema.encodeEffect(scanWindowJson);

const clampText = (value: string, maxLength: number) => {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return trimmed
    .slice(0, maxLength)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
};

const sanitizeRemoteUrl = (rawUrl: string): string => {
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      const safe = parsed.toString();
      const redacted = redactSensitiveExcerpt(safe, Math.max(safe.length + 16, 2_048));
      return clampText(redacted || "[REDACTED REMOTE]", 2_048);
    } catch {
      // Fall through to excerpt redaction.
    }
  }
  const stripped = trimmed.replace(/[?#].*$/u, "");
  const redacted = redactSensitiveExcerpt(stripped, Math.max(stripped.length + 16, 2_048));
  return clampText(redacted || "[REDACTED REMOTE]", 2_048);
};

const shortBranchLabel = (branchRef: string) => {
  const parts = branchRef.split("/");
  return parts.at(-1) || branchRef;
};

const remoteSortWeight = (remote: DiscoveredRemote) => {
  const lowerKey = remote.sourceKey.toLowerCase();
  const combined = `${lowerKey} ${remote.remoteUrl}`.toLowerCase();
  if (lowerKey === "upstream") return 0;
  if (combined.includes("t3code")) return 1;
  if (combined.includes("upstream")) return 2;
  return 3;
};

const parseGitRemotes = (stdout: string): ReadonlyArray<DiscoveredRemote> => {
  const byKey = new Map<string, { name: string; url: string; isFetch: boolean }>();
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^(\S+)\s+(\S+)(?:\s+\((fetch|push)\))?$/u.exec(line.trim());
    if (!match) continue;
    const [, remoteName, rawUrl, kind] = match;
    if (!remoteName || !rawUrl) continue;
    const sourceKey = clampText(remoteName.trim(), 200);
    if (!sourceKey) continue;
    const existing = byKey.get(sourceKey);
    if (existing !== undefined && existing.isFetch) continue;
    byKey.set(sourceKey, {
      name: sourceKey,
      url: sanitizeRemoteUrl(rawUrl),
      isFetch: kind === "fetch" || kind === undefined,
    });
  }
  return [...byKey.entries()]
    .map(([sourceKey, entry]) => ({
      sourceKey,
      remoteName: entry.name,
      remoteUrl: entry.url,
    }))
    .sort(
      (left, right) =>
        remoteSortWeight(left) - remoteSortWeight(right) ||
        left.sourceKey.localeCompare(right.sourceKey),
    );
};

const parseGitLogNumstat = (stdout: string): ReadonlyArray<ParsedCommit> => {
  const commits: ParsedCommit[] = [];
  for (const record of stdout.split("\x1e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const lines = trimmed.split(/\r?\n/u);
    const header = lines[0] ?? "";
    const firstSep = header.indexOf("\x1f");
    if (firstSep < 0) continue;
    const sha = header.slice(0, firstSep).trim();
    const secondSep = header.indexOf("\x1f", firstSep + 1);
    const subject = (
      secondSep < 0 ? header.slice(firstSep + 1) : header.slice(firstSep + 1, secondSep)
    ).trim();
    if (!/^[0-9a-f]{7,64}$/iu.test(sha) || !subject) continue;
    const paths: string[] = [];
    for (const line of lines.slice(1)) {
      const cols = line.split("\t");
      if (cols.length < 3) continue;
      const path = cols.slice(2).join("\t").trim();
      if (path) paths.push(path);
    }
    commits.push({ sha, subject, paths });
  }
  return commits;
};

const evaluateCommit = (
  subject: string,
  paths: ReadonlyArray<string>,
): { readonly category: UpstreamRadarCategory; readonly score: number } => {
  const lowerSubject = subject.toLowerCase();
  const category: UpstreamRadarCategory = SECURITY_PATTERN.test(lowerSubject)
    ? "security"
    : PERF_PATTERN.test(lowerSubject)
      ? "perf"
      : BUGFIX_PATTERN.test(lowerSubject)
        ? "bugfix"
        : "feature";

  if (paths.length === 0 || paths.length > MAX_FILES_CHANGED) {
    return { category, score: 0 };
  }
  if (RELEASE_NOISE_SUBJECT.test(subject) && category !== "security") {
    return { category, score: 0 };
  }
  const meaningfulPaths = paths.filter((path) => !LOCKFILE_OR_DOC_NOISE.test(path));
  if (meaningfulPaths.length === 0) {
    return { category, score: 0 };
  }
  if (
    category !== "security" &&
    meaningfulPaths.every((path) => OUT_OF_SCOPE_FORK_PATH.test(path))
  ) {
    return { category, score: 0 };
  }
  const marketingOnly = meaningfulPaths.every((path) => MARKETING_OR_ASSET_PATH.test(path));
  if (
    marketingOnly ||
    (BRANDING_ONLY_SUBJECT.test(subject) && !meaningfulPaths.some((p) => CORE_RUNTIME_PATH.test(p)))
  ) {
    return { category, score: 0 };
  }

  let score =
    category === "security" ? 70 : category === "perf" ? 65 : category === "bugfix" ? 60 : 45;
  if (meaningfulPaths.some((path) => CORE_RUNTIME_PATH.test(path))) score += 15;
  if (meaningfulPaths.some((path) => HIGH_VALUE_PATH.test(path))) score += 10;
  if (meaningfulPaths.some((path) => TEST_FILE_PATH.test(path))) score += 5;
  if (meaningfulPaths.some((path) => MARKETING_OR_ASSET_PATH.test(path))) score -= 15;
  return { category, score: Math.max(0, Math.min(100, score)) };
};

// Cap radar-ingested priority at 1 so external commit text cannot outrank operator-elevated proposals.
const priorityForScore = (score: number) => (score >= 70 ? 1 : 0);

const sanitizeSubject = (subject: string): string => {
  const fullRedacted = redactSensitiveExcerpt(subject, Math.max(subject.length + 16, 400));
  return clampText(fullRedacted, 200).trim();
};

const isSafeEvidencePath = (path: string): boolean => {
  const trimmed = path.trim();
  if (!trimmed || hasSensitiveMemoryContent(trimmed)) return false;
  return redactSensitiveExcerpt(trimmed, Math.max(trimmed.length + 16, 400)) === trimmed;
};

const mapStorageError = (cause: unknown) =>
  new UpstreamRadarError({ reason: "storage_error", cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const proposals = yield* OptimizationProposals.OptimizationProposals;
  const vcs = yield* VcsProcess.VcsProcess;
  const fs = yield* FileSystem.FileSystem;
  const scanLock = yield* KeyedLock.make<string>();

  const runGit = Effect.fn("UpstreamRadar.runGit")(function* (
    cwd: string,
    operation: string,
    args: ReadonlyArray<string>,
    timeoutMs = GIT_TIMEOUT_MS,
  ) {
    return yield* vcs
      .run({
        operation,
        command: "git",
        args,
        cwd,
        allowNonZeroExit: true,
        timeoutMs,
      })
      .pipe(
        Effect.mapError((cause) => new UpstreamRadarError({ reason: "git_unavailable", cause })),
      );
  });

  const requireLocalProject = Effect.fn("UpstreamRadar.requireLocalProject")(function* (
    projectId: ProjectId,
  ) {
    const [project] = yield* sql<{ readonly workspaceRoot: string; readonly title: string }>`
      SELECT workspace_root AS workspaceRoot, title
      FROM projection_projects
      WHERE project_id = ${projectId}
        AND deleted_at IS NULL
        AND archived_at IS NULL
      LIMIT 1
    `.pipe(Effect.mapError(mapStorageError));
    if (project === undefined) {
      return yield* new UpstreamRadarError({ reason: "project_not_found" });
    }
    const stat = yield* Effect.result(fs.stat(project.workspaceRoot));
    if (stat._tag === "Failure" || stat.success.type !== "Directory") {
      return yield* new UpstreamRadarError({ reason: "git_unavailable" });
    }
    return project;
  });

  const loadCursors = Effect.fn("UpstreamRadar.loadCursors")(function* (projectId: ProjectId) {
    const rows = yield* sql<CursorRow>`
      SELECT
        source_key AS sourceKey,
        remote_url AS remoteUrl,
        branch_ref AS branchRef,
        last_scanned_sha AS lastScannedSha,
        scanned_at AS scannedAt,
        scan_window_json AS scanWindowJson
      FROM upstream_radar_cursors
      WHERE project_id = ${projectId}
    `.pipe(Effect.mapError(mapStorageError));
    return new Map(rows.map((row) => [row.sourceKey, row]));
  });

  const discoverRemotes = Effect.fn("UpstreamRadar.discoverRemotes")(function* (
    workspaceRoot: string,
    requestedSourceKey?: string,
  ) {
    const checkRepo = yield* runGit(workspaceRoot, "UpstreamRadar.checkRepo", [
      "rev-parse",
      "--git-dir",
    ]);
    if (checkRepo.exitCode !== 0) {
      return yield* new UpstreamRadarError({ reason: "git_unavailable" });
    }
    const result = yield* runGit(workspaceRoot, "UpstreamRadar.listRemotes", ["remote", "-v"]);
    if (result.exitCode !== 0 || result.stdoutTruncated || result.stdoutInvalidUtf8) {
      return yield* new UpstreamRadarError({ reason: "git_unavailable" });
    }
    const all = parseGitRemotes(result.stdout);
    if (requestedSourceKey !== undefined) {
      const requested = requestedSourceKey.trim();
      const exact = all.filter((remote) => remote.sourceKey === requested);
      const matched =
        exact.length > 0
          ? exact
          : all.filter((remote) => remote.sourceKey.toLowerCase() === requested.toLowerCase());
      if (matched.length === 0) {
        return yield* new UpstreamRadarError({ reason: "invalid_input" });
      }
      return matched.slice(0, MAX_SOURCES);
    }
    const nonOrigin = all.filter((remote) => remote.sourceKey.toLowerCase() !== "origin");
    return (nonOrigin.length > 0 ? nonOrigin : all).slice(0, MAX_SOURCES);
  });

  const resolveBranchRef = Effect.fn("UpstreamRadar.resolveBranchRef")(function* (
    workspaceRoot: string,
    remoteName: string,
  ) {
    const sym = yield* runGit(workspaceRoot, "UpstreamRadar.resolveHeadRef", [
      "symbolic-ref",
      "--quiet",
      `refs/remotes/${remoteName}/HEAD`,
    ]);
    if (sym.exitCode === 0) {
      const ref = sym.stdout.trim();
      if (ref) return clampText(ref, 200);
    }
    for (const candidate of [
      `refs/remotes/${remoteName}/main`,
      `refs/remotes/${remoteName}/master`,
    ]) {
      const verified = yield* runGit(workspaceRoot, "UpstreamRadar.verifyBranchRef", [
        "show-ref",
        "--verify",
        "--quiet",
        candidate,
      ]);
      if (verified.exitCode === 0) return clampText(candidate, 200);
    }
    const firstRef = yield* runGit(workspaceRoot, "UpstreamRadar.firstRemoteRef", [
      "for-each-ref",
      "--count=4",
      "--format=%(refname)",
      `refs/remotes/${remoteName}`,
    ]);
    if (firstRef.exitCode === 0) {
      const candidate = firstRef.stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.length > 0 && !line.endsWith("/HEAD"));
      if (candidate) return clampText(candidate, 200);
    }
    return undefined;
  });

  const toSourceDto = (
    remote: DiscoveredRemote,
    branchRef: string,
    cursor: Pick<CursorRow, "lastScannedSha" | "scannedAt"> | undefined,
  ): UpstreamRadarSource => ({
    sourceKey: remote.sourceKey,
    label: clampText(`${remote.remoteName} (${shortBranchLabel(branchRef)})`, 200),
    remoteName: remote.remoteName,
    remoteUrl: remote.remoteUrl,
    branchRef: clampText(branchRef, 200),
    lastScannedSha: cursor?.lastScannedSha ?? null,
    scannedAt: cursor?.scannedAt ?? null,
  });

  const listSources = Effect.fn("UpstreamRadar.listSources")(function* (
    input: UpstreamRadarListSourcesInput,
  ) {
    const checked = yield* decodeListSources(input).pipe(
      Effect.mapError((cause) => new UpstreamRadarError({ reason: "invalid_input", cause })),
    );
    const project = yield* requireLocalProject(checked.projectId);
    const [remotes, cursors] = yield* Effect.all([
      discoverRemotes(project.workspaceRoot),
      loadCursors(checked.projectId),
    ]);
    const sources = yield* Effect.forEach(remotes, (remote) =>
      Effect.gen(function* () {
        const cursor = cursors.get(remote.sourceKey);
        const branchRef =
          (yield* resolveBranchRef(project.workspaceRoot, remote.remoteName)) ??
          cursor?.branchRef ??
          `refs/remotes/${remote.remoteName}/main`;
        return toSourceDto(remote, branchRef, cursor);
      }),
    );
    return { sources } satisfies UpstreamRadarListSourcesResult;
  });

  const scan = Effect.fn("UpstreamRadar.scan")(function* (input: UpstreamRadarScanInput) {
    const checked = yield* decodeScan(input).pipe(
      Effect.mapError((cause) => new UpstreamRadarError({ reason: "invalid_input", cause })),
    );
    return yield* scanLock.withLock(
      checked.projectId,
      Effect.gen(function* () {
        const dryRun = checked.dryRun ?? false;
        const maxCommits = checked.maxCommits ?? 30;
        const project = yield* requireLocalProject(checked.projectId);
        const [remotes, cursors] = yield* Effect.all([
          discoverRemotes(project.workspaceRoot, checked.sourceKey),
          loadCursors(checked.projectId),
        ]);
        if (remotes.length === 0) {
          return {
            dryRun,
            scannedSources: [],
            candidates: [],
            createdCount: 0,
            duplicateCount: 0,
          } satisfies UpstreamRadarScanResult;
        }

        const headCheck = yield* runGit(project.workspaceRoot, "UpstreamRadar.checkHead", [
          "rev-parse",
          "--verify",
          "--quiet",
          "HEAD",
        ]);
        const headSha = headCheck.stdout.trim();
        const pinnedHeadSha =
          headCheck.exitCode === 0 && /^[0-9a-f]{7,64}$/iu.test(headSha) ? headSha : undefined;

        const scannedSources: UpstreamRadarSource[] = [];
        const failedSources: string[] = [];
        const candidates: UpstreamRadarCandidate[] = [];
        let createdCount = 0;
        let duplicateCount = 0;
        let truncated = false;

        for (const remote of remotes) {
          if (checked.fetch === true) {
            const fetched = yield* runGit(
              project.workspaceRoot,
              "UpstreamRadar.fetchRemote",
              ["fetch", "--no-tags", "--quiet", "--", remote.remoteName],
              30_000,
            );
            if (fetched.exitCode !== 0) {
              failedSources.push(remote.sourceKey);
              continue;
            }
          }

          const branchRef = yield* resolveBranchRef(project.workspaceRoot, remote.remoteName);
          if (branchRef === undefined) {
            failedSources.push(remote.sourceKey);
            continue;
          }
          const tipResult = yield* runGit(project.workspaceRoot, "UpstreamRadar.revParseTip", [
            "rev-parse",
            "--verify",
            branchRef,
          ]);
          const tipSha = tipResult.stdout.trim();
          if (tipResult.exitCode !== 0 || !/^[0-9a-f]{7,64}$/iu.test(tipSha)) {
            failedSources.push(remote.sourceKey);
            continue;
          }

          const saved = cursors.get(remote.sourceKey);
          const cursor =
            saved?.remoteUrl === remote.remoteUrl && saved.branchRef === branchRef
              ? saved
              : undefined;
          if (cursor?.lastScannedSha === tipSha && cursor.scanWindowJson === null) {
            scannedSources.push(toSourceDto(remote, branchRef, cursor));
            continue;
          }

          const isAncestor = (sha: string) =>
            runGit(project.workspaceRoot, "UpstreamRadar.isAncestor", [
              "merge-base",
              "--is-ancestor",
              sha,
              tipSha,
            ]).pipe(Effect.map((result) => result.exitCode === 0));
          const previousWindow =
            cursor?.scanWindowJson == null
              ? undefined
              : yield* decodeScanWindow(cursor.scanWindowJson).pipe(
                  Effect.mapError(mapStorageError),
                );
          // Pin both ends: excluding just the last visited commit would reintroduce sibling branches.
          const resumeWindow =
            previousWindow !== undefined &&
            (previousWindow.tip === tipSha || (yield* isAncestor(previousWindow.tip)))
              ? previousWindow
              : undefined;
          const window = resumeWindow ?? {
            tip: tipSha,
            exclusions: [
              ...(pinnedHeadSha === undefined ? [] : [pinnedHeadSha]),
              ...(cursor !== undefined && (yield* isAncestor(cursor.lastScannedSha))
                ? [cursor.lastScannedSha]
                : []),
            ],
          };

          const revListResult = yield* runGit(project.workspaceRoot, "UpstreamRadar.revList", [
            "rev-list",
            "--no-merges",
            "--topo-order",
            "--reverse",
            window.tip,
            ...(window.exclusions.length === 0 ? [] : ["--not", ...window.exclusions]),
          ]);
          if (
            revListResult.exitCode !== 0 ||
            revListResult.stdoutInvalidUtf8 ||
            revListResult.stdoutTruncated
          ) {
            failedSources.push(remote.sourceKey);
            continue;
          }

          const allShas = revListResult.stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => /^[0-9a-f]{7,64}$/iu.test(line));
          const remainingBudget = Math.min(maxCommits, MAX_CANDIDATES - candidates.length);
          const start =
            resumeWindow !== undefined && cursor !== undefined
              ? allShas.indexOf(cursor.lastScannedSha) + 1
              : 0;
          if (start < allShas.length && remainingBudget <= 0) {
            truncated = true;
            scannedSources.push(toSourceDto(remote, branchRef, cursor));
            continue;
          }

          const batchShas = allShas.slice(start, start + remainingBudget);
          let commits: ReadonlyArray<ParsedCommit> = [];
          if (batchShas.length > 0) {
            const logResult = yield* runGit(project.workspaceRoot, "UpstreamRadar.logCommits", [
              "log",
              "--no-walk=unsorted",
              "--no-renames",
              "--numstat",
              "--format=%x1e%H%x1f%s%x1f",
              ...batchShas,
            ]);
            if (
              logResult.exitCode !== 0 ||
              logResult.stdoutInvalidUtf8 ||
              logResult.stdoutTruncated
            ) {
              failedSources.push(remote.sourceKey);
              continue;
            }
            commits = parseGitLogNumstat(logResult.stdout);
          }

          for (const commit of commits) {
            if (candidates.length >= MAX_CANDIDATES) break;
            const safeSubject = sanitizeSubject(commit.subject);
            if (!safeSubject || hasSensitiveMemoryContent(safeSubject)) continue;

            const evaluated = evaluateCommit(safeSubject, commit.paths);
            const filesChanged = commit.paths.length;
            if (evaluated.score < MIN_CANDIDATE_SCORE) {
              candidates.push({
                sha: commit.sha,
                subject: safeSubject,
                category: evaluated.category,
                score: evaluated.score,
                filesChanged,
                proposalId: null,
                outcome: "skipped",
              });
              continue;
            }

            if (dryRun) {
              candidates.push({
                sha: commit.sha,
                subject: safeSubject,
                category: evaluated.category,
                score: evaluated.score,
                filesChanged,
                proposalId: null,
                outcome: null,
              });
              continue;
            }

            const listedPaths = commit.paths.slice(0, 12).map((path) => `- ${path}`);
            const rawBody = [
              `Upstream candidate from ${remote.remoteName} (${shortBranchLabel(branchRef)})`,
              `Commit: ${commit.sha}`,
              `Category: ${evaluated.category} · Score: ${evaluated.score}/100 · Files changed: ${filesChanged}`,
              "",
              ...listedPaths,
              ...(commit.paths.length > listedPaths.length
                ? [`- ...and ${commit.paths.length - listedPaths.length} more files`]
                : []),
            ].join("\n");
            const safeBody = redactSensitiveExcerpt(rawBody, 6_000);
            if (!safeBody || hasSensitiveMemoryContent(safeBody)) {
              candidates.push({
                sha: commit.sha,
                subject: safeSubject,
                category: evaluated.category,
                score: 0,
                filesChanged,
                proposalId: null,
                outcome: "skipped",
              });
              continue;
            }

            const evidence: Array<OptimizationProposalEvidenceRef> = [
              {
                kind: "note",
                reference: clampText(`${remote.remoteName}:${commit.sha}`, 320),
                label: evaluated.category,
              },
              ...commit.paths
                .filter(isSafeEvidencePath)
                .slice(0, 4)
                .map((path) => ({
                  kind: "file" as const,
                  reference: clampText(path, 320),
                })),
            ];
            const submitted = yield* proposals
              .submit(
                {
                  projectId: checked.projectId,
                  title: safeSubject,
                  body: safeBody,
                  priority: priorityForScore(evaluated.score),
                  evidence,
                  externalId: clampText(`upstream-radar/v1/${remote.sourceKey}/${commit.sha}`, 420),
                },
                {
                  kind: "rpc",
                  identity: `upstream-radar:${remote.sourceKey}`,
                  label: clampText(`Upstream Radar (${remote.remoteName})`, 200),
                },
              )
              .pipe(Effect.mapError(mapStorageError));

            const outcome: UpstreamRadarCandidateOutcome = submitted.outcome;
            if (outcome === "created") createdCount += 1;
            else duplicateCount += 1;
            candidates.push({
              sha: commit.sha,
              subject: safeSubject,
              category: evaluated.category,
              score: evaluated.score,
              filesChanged,
              proposalId: submitted.proposal.id,
              outcome,
            });
          }

          const reachedTip = start + batchShas.length === allShas.length;
          if (!reachedTip || window.tip !== tipSha) truncated = true;
          const nextCursorSha = reachedTip ? window.tip : batchShas[batchShas.length - 1];

          if (dryRun || nextCursorSha === undefined) {
            scannedSources.push(toSourceDto(remote, branchRef, cursor));
          } else {
            const scannedAt = DateTime.formatIso(yield* DateTime.now);
            const savedWindow = reachedTip
              ? null
              : yield* encodeScanWindow(window).pipe(Effect.mapError(mapStorageError));
            yield* sql`
              INSERT INTO upstream_radar_cursors (
                project_id, source_key, remote_url, branch_ref, last_scanned_sha, scanned_at, scan_window_json
              )
              VALUES (
                ${checked.projectId},
                ${remote.sourceKey},
                ${remote.remoteUrl},
                ${branchRef},
                ${nextCursorSha},
                ${scannedAt},
                ${savedWindow}
              )
              ON CONFLICT (project_id, source_key) DO UPDATE SET
                remote_url = excluded.remote_url,
                branch_ref = excluded.branch_ref,
                last_scanned_sha = excluded.last_scanned_sha,
                scanned_at = excluded.scanned_at,
                scan_window_json = excluded.scan_window_json
            `.pipe(Effect.mapError(mapStorageError));
            scannedSources.push(
              toSourceDto(remote, branchRef, {
                lastScannedSha: nextCursorSha,
                scannedAt,
              }),
            );
          }
        }

        if (scannedSources.length === 0 && failedSources.length > 0) {
          return yield* new UpstreamRadarError({ reason: "git_unavailable" });
        }

        return {
          dryRun,
          scannedSources,
          ...(failedSources.length > 0 ? { failedSources } : {}),
          ...(truncated ? { truncated: true } : {}),
          candidates,
          createdCount,
          duplicateCount,
        } satisfies UpstreamRadarScanResult;
      }),
    );
  });

  return UpstreamRadar.of({ listSources, scan });
});

export const layer = Layer.effect(UpstreamRadar, make);
