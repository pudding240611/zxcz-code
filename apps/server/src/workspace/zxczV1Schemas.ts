import { GitRefName, type VcsRef, type VcsSubRepositorySummary } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { validateRemoteSubRepoPath } from "./RemoteBinding.ts";
import { isSafeRelativePath } from "./RemotePolicy.ts";

export const HEX_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FULL_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const INVALID_GIT_REF_PATTERN = /[\x20\x09-\x0d~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\//;
const MAX_REMOTE_SUB_REPOS = 32;
const isGitRefName = Schema.is(GitRefName);

export const ALLOWED_REMOTE_GIT_ERROR_CODES = new Set([
  "merge_commit_parent_policy_required",
  "not_a_git_repo",
  "not_a_git_repository",
  "read_file_failed",
  "outside_project",
  "path_outside_project",
  "range_too_large",
  "invalid_utf8",
  "not_found",
  "invalid_argument",
  "invalid_revision",
  "invalid_ref",
  "invalid_path",
  "ambiguous_ref",
  "binary_file",
  "file_too_large",
  "output_too_large",
  "timeout",
  "cancelled",
  "permission_denied",
  "conflict",
  "unsupported",
  "rate_limited",
  "busy",
  "internal_error",
]);

export const ACTIVE_JOB_LIFECYCLES = new Set([
  "queued",
  "agent_queued",
  "started",
  "running",
  "stop_requested",
]);

export const TERMINAL_JOB_LIFECYCLES = new Set([
  "completed",
  "failed",
  "stopped",
  "timeout",
  "timed_out",
  "lost",
  "cancelled",
]);

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeJsonRecordOpt = Schema.decodeUnknownOption(JsonRecordSchema);

export function asZxczJsonRecord(value: unknown): Record<string, unknown> | undefined {
  const decoded = decodeJsonRecordOpt(value);
  return Option.isSome(decoded) ? decoded.value : undefined;
}

export function sanitizeRemoteBranch(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/^[\x20\x09-\x0d]+|[\x20\x09-\x0d]+$/g, "");
  const cleaned = trimmed === "" || trimmed === "null" ? null : trimmed;
  if (
    cleaned === null ||
    !isGitRefName(cleaned) ||
    INVALID_GIT_REF_PATTERN.test(cleaned) ||
    cleaned.startsWith("/") ||
    cleaned.endsWith("/") ||
    cleaned.startsWith(".") ||
    cleaned.endsWith(".")
  ) {
    return null;
  }
  return cleaned;
}

export function sanitizeOptionalBoundedString(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
}

function sanitizeNonNegativeInt(raw: unknown): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

function stripOptionalNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" || trimmed === "null" ? null : trimmed;
}

function normalizeHexCommit(value: unknown, normalizeCaseFirst = false): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const candidate = normalizeCaseFirst ? trimmed.toLowerCase() : trimmed;
  return HEX_COMMIT_PATTERN.test(candidate) ? candidate.toLowerCase() : null;
}

export interface ZxczStructuredContentEnvelope {
  readonly success: boolean;
  readonly output: Record<string, unknown>;
  readonly error: string | null;
}

const StructuredContentSchema = Schema.Struct({
  success: Schema.Boolean,
  output: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeStructuredContentOpt = Schema.decodeUnknownOption(StructuredContentSchema);

export function decodeZxczStructuredContent(
  result: Readonly<Record<string, unknown>>,
): ZxczStructuredContentEnvelope | undefined {
  const parsed = decodeStructuredContentOpt(result.structuredContent);
  if (Option.isNone(parsed)) return undefined;
  const sc = parsed.value;
  const outputRecord = asZxczJsonRecord(sc.output);
  return {
    success: sc.success,
    output:
      outputRecord ?? (sc.output === undefined || sc.output === null ? {} : { value: sc.output }),
    error: sc.error ?? null,
  };
}

const OrthogonalJobStateSchema = Schema.Struct({
  server_recovery_state: Schema.Literals(["none", "recovering"]),
  terminal: Schema.optional(Schema.Unknown),
  lifecycle: Schema.optional(Schema.Unknown),
});
const decodeOrthogonalJobStateOpt = Schema.decodeUnknownOption(OrthogonalJobStateSchema);

export function decodeOrthogonalJobState(
  record: Readonly<Record<string, unknown>>,
): "active" | "terminal" | "invalid" {
  const parsed = decodeOrthogonalJobStateOpt(record);
  if (Option.isNone(parsed)) return "invalid";
  const { server_recovery_state: recovery, terminal, lifecycle } = parsed.value;
  if (recovery === "recovering") {
    if (terminal === true) return "invalid";
    if (
      lifecycle !== undefined &&
      lifecycle !== null &&
      (typeof lifecycle !== "string" ||
        (!ACTIVE_JOB_LIFECYCLES.has(lifecycle) && !TERMINAL_JOB_LIFECYCLES.has(lifecycle)))
    ) {
      return "invalid";
    }
    return "active";
  }
  if (typeof terminal !== "boolean") return "invalid";
  if (terminal) {
    return typeof lifecycle === "string" && TERMINAL_JOB_LIFECYCLES.has(lifecycle)
      ? "terminal"
      : "invalid";
  }
  if (
    lifecycle === undefined ||
    lifecycle === null ||
    (typeof lifecycle === "string" && ACTIVE_JOB_LIFECYCLES.has(lifecycle))
  ) {
    return "active";
  }
  return "invalid";
}

const StopJobOutputSchema = Schema.Struct({
  status_after: Schema.optional(Schema.Unknown),
  terminal: Schema.optional(Schema.Unknown),
  server_recovery_state: Schema.optional(Schema.Unknown),
});
const decodeStopJobOutputOpt = Schema.decodeUnknownOption(StopJobOutputSchema);

export function decodeStopJobState(
  output: Readonly<Record<string, unknown>>,
): "active" | "terminal" | "invalid" {
  const parsed = decodeStopJobOutputOpt(output);
  if (Option.isNone(parsed)) return "invalid";
  const { status_after: statusAfter, terminal, server_recovery_state: recovery } = parsed.value;
  if (recovery === "recovering" || statusAfter === "recovering") {
    return terminal === true ? "invalid" : "active";
  }
  if (typeof terminal !== "boolean" || typeof statusAfter !== "string") {
    return "invalid";
  }
  if (terminal) {
    return TERMINAL_JOB_LIFECYCLES.has(statusAfter) ? "terminal" : "invalid";
  }
  return ACTIVE_JOB_LIFECYCLES.has(statusAfter) ? "active" : "invalid";
}

export interface ParsedLogCommit {
  readonly sha: string;
  readonly parents: ReadonlyArray<string>;
  readonly subject: string;
  readonly committedAt: string;
  readonly refs: ReadonlyArray<string>;
}

export interface ParsedLogOutput {
  readonly headCommit?: string | null;
  readonly commits: ReadonlyArray<ParsedLogCommit>;
  readonly truncated: boolean;
  readonly continuation?: string | undefined;
}

export interface ParsedReviewHunk {
  readonly diff: string;
  readonly header: string;
  readonly truncated: boolean;
  readonly continued?: boolean | undefined;
}

export interface ParsedReviewDiffFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: string;
  readonly hunks: ReadonlyArray<ParsedReviewHunk>;
}

export interface ParsedReviewFileStat {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: string;
  readonly kind: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface ParsedReviewSnapshotSource {
  readonly kind: string;
  readonly requestedBase: string | null;
  readonly requestedHead: string | null;
  readonly mergeBase: string | null;
  readonly headCommit: string | null;
  readonly frozenTree: string | null;
  readonly statusFingerprint: string | null;
}

export interface ParsedReviewChanges {
  readonly continuation: string | null;
  readonly hasMore: boolean;
  readonly diffTruncated: boolean;
  readonly diffFiles: ReadonlyArray<ParsedReviewDiffFile>;
  readonly files: ReadonlyArray<ParsedReviewFileStat>;
  readonly branch: string | null;
  readonly nonGitProject: boolean;
  readonly headCommit: string | null;
  readonly snapshotId?: string | undefined;
  readonly snapshotSource?: ParsedReviewSnapshotSource | undefined;
}

export interface ParsedWorkspaceChanges {
  readonly branch: string | null;
  readonly headCommit: string | null;
  readonly clean: boolean;
  readonly nonGitProject: boolean;
  readonly filesTruncated: boolean;
  readonly hasLineStats: boolean;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly insertions: number;
    readonly deletions: number;
  }>;
  readonly fileStats: ReadonlyArray<ParsedReviewFileStat>;
  readonly diffFiles: ReadonlyArray<ParsedReviewDiffFile>;
  readonly diffTruncated: boolean;
  readonly subRepos: ReadonlyArray<VcsSubRepositorySummary>;
  readonly subReposTruncated: boolean;
  readonly insertions: number;
  readonly deletions: number;
}

export interface ParsedRemoteGitRefs {
  readonly refs: ReadonlyArray<VcsRef>;
  readonly commitByName: ReadonlyMap<string, string>;
  readonly hasPrimaryRemote: boolean;
  readonly truncated: boolean;
}

const SubRepoEntrySchema = Schema.Struct({
  path: Schema.String,
  branch: Schema.optional(Schema.Unknown),
  head: Schema.optional(Schema.Unknown),
  upstream: Schema.optional(Schema.Unknown),
  ahead: Schema.optional(Schema.Unknown),
  behind: Schema.optional(Schema.Unknown),
  clean: Schema.optional(Schema.Unknown),
  dirty_count: Schema.optional(Schema.Unknown),
});
const decodeSubRepoEntryOpt = Schema.decodeUnknownOption(SubRepoEntrySchema);

export function sanitizeRemoteSubRepos(raw: unknown): ReadonlyArray<VcsSubRepositorySummary> {
  if (!Array.isArray(raw)) return [];
  const results: Array<VcsSubRepositorySummary> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (results.length >= MAX_REMOTE_SUB_REPOS) break;
    const decoded = decodeSubRepoEntryOpt(item);
    if (Option.isNone(decoded)) continue;
    const rec = decoded.value;
    const validPath = validateRemoteSubRepoPath(rec.path);
    if (!validPath || seen.has(validPath)) continue;
    seen.add(validPath);
    const head = sanitizeOptionalBoundedString(rec.head, 64);
    const upstream = sanitizeOptionalBoundedString(rec.upstream, 256);
    results.push({
      path: validPath,
      branch: sanitizeRemoteBranch(rec.branch),
      ...(head !== null ? { head } : {}),
      ...(upstream !== null ? { upstream } : {}),
      aheadCount: sanitizeNonNegativeInt(rec.ahead),
      behindCount: sanitizeNonNegativeInt(rec.behind),
      clean: rec.clean === true,
      dirtyCount: sanitizeNonNegativeInt(rec.dirty_count),
    });
  }
  return results;
}

const RawDiffHunkSchema = Schema.Struct({
  diff: Schema.String,
  header: Schema.optional(Schema.Unknown),
  truncated: Schema.optional(Schema.Unknown),
  continued: Schema.optional(Schema.Unknown),
});
const decodeRawDiffHunkOpt = Schema.decodeUnknownOption(RawDiffHunkSchema);

const RawDiffFileSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  old_path: Schema.optional(Schema.Unknown),
  previous_path: Schema.optional(Schema.Unknown),
  status: Schema.optional(Schema.Unknown),
  hunks: Schema.optional(Schema.Unknown),
});
const decodeRawDiffFileOpt = Schema.decodeUnknownOption(RawDiffFileSchema);

export function decodeDiffFilesArray(
  rawFiles: unknown,
  mode: "workspace" | "review" = "workspace",
): ReadonlyArray<ParsedReviewDiffFile> {
  if (!Array.isArray(rawFiles)) return [];
  const diffFiles: ParsedReviewDiffFile[] = [];
  for (const rawFile of rawFiles) {
    const decodedFile = decodeRawDiffFileOpt(rawFile);
    if (Option.isNone(decodedFile)) continue;
    const df = decodedFile.value;
    const hunks: ParsedReviewHunk[] = [];
    if (Array.isArray(df.hunks)) {
      for (const rawHunk of df.hunks) {
        const decodedHunk = decodeRawDiffHunkOpt(rawHunk);
        if (Option.isNone(decodedHunk)) continue;
        const hunk = decodedHunk.value;
        hunks.push({
          diff: hunk.diff,
          header:
            typeof hunk.header === "string" ? hunk.header : (hunk.diff.split("\n", 1)[0] ?? ""),
          truncated: hunk.truncated === true,
          ...(hunk.continued === true ? { continued: true } : {}),
        });
      }
    }
    const oldPath =
      mode === "review"
        ? typeof df.old_path === "string"
          ? df.old_path || null
          : typeof df.previous_path === "string"
            ? df.previous_path || null
            : null
        : typeof df.old_path === "string" && df.old_path.trim().length > 0
          ? df.old_path.trim()
          : null;
    const status =
      mode === "review"
        ? typeof df.status === "string" && df.status.trim()
          ? df.status.trim()
          : "modified"
        : typeof df.status === "string"
          ? df.status
          : "modified";
    diffFiles.push({
      path: df.path,
      oldPath,
      status,
      hunks,
    });
  }
  return diffFiles;
}

const GitSnapshotSchema = Schema.Struct({
  is_git_repo: Schema.Boolean,
  branch: Schema.optional(Schema.Unknown),
  sub_repos: Schema.optional(Schema.Unknown),
  sub_repos_truncated: Schema.optional(Schema.Unknown),
});
const decodeGitSnapshotOpt = Schema.decodeUnknownOption(GitSnapshotSchema);

export function decodeGitSnapshotRecord(record: Readonly<Record<string, unknown>>): {
  readonly isRepo: boolean;
  readonly refName: string | null;
  readonly subRepos: ReadonlyArray<VcsSubRepositorySummary>;
  readonly subReposTruncated: boolean;
} {
  const decoded = decodeGitSnapshotOpt(record);
  if (Option.isNone(decoded)) {
    throw new Error("Unrecognized remote git snapshot response.");
  }
  const snap = decoded.value;
  if (!snap.is_git_repo) {
    return {
      isRepo: false,
      refName: null,
      subRepos: sanitizeRemoteSubRepos(snap.sub_repos),
      subReposTruncated: snap.sub_repos_truncated === true,
    };
  }
  return {
    isRepo: true,
    refName: sanitizeRemoteBranch(snap.branch),
    subRepos: [],
    subReposTruncated: false,
  };
}

const RawGitLogCommitSchema = Schema.Struct({
  hash: Schema.String,
  parents: Schema.optional(Schema.Unknown),
  subject: Schema.optional(Schema.Unknown),
  author_date: Schema.optional(Schema.Unknown),
  refs: Schema.optional(Schema.Unknown),
});
const decodeRawGitLogCommitOpt = Schema.decodeUnknownOption(RawGitLogCommitSchema);

const ReadGitLogSchema = Schema.Struct({
  commits: Schema.Array(Schema.Unknown),
  truncated: Schema.optional(Schema.Unknown),
  head_commit: Schema.optional(Schema.Unknown),
  suggested_call: Schema.optional(Schema.Unknown),
});
const decodeReadGitLogOpt = Schema.decodeUnknownOption(ReadGitLogSchema);

export function decodeReadGitLogRecord(record: Readonly<Record<string, unknown>>): ParsedLogOutput {
  const decoded = decodeReadGitLogOpt(record);
  if (Option.isNone(decoded)) {
    throw new Error("Unrecognized remote git log response.");
  }
  const raw = decoded.value;
  const commits: ParsedLogCommit[] = [];
  for (const rawCommit of raw.commits) {
    const entry = decodeRawGitLogCommitOpt(rawCommit);
    if (Option.isNone(entry)) continue;
    const sha = normalizeHexCommit(entry.value.hash);
    if (sha === null) continue;
    const refs = Array.isArray(entry.value.refs)
      ? entry.value.refs.filter((r): r is string => typeof r === "string")
      : [];
    const parents = Array.isArray(entry.value.parents)
      ? entry.value.parents
          .map((p) => normalizeHexCommit(p, true))
          .filter((p): p is string => p !== null)
      : [];
    commits.push({
      sha,
      parents,
      subject: typeof entry.value.subject === "string" ? entry.value.subject : "",
      committedAt:
        typeof entry.value.author_date === "string" ? entry.value.author_date.trim() : "",
      refs,
    });
  }
  const suggestedCall = asZxczJsonRecord(raw.suggested_call);
  const suggestedArgs =
    suggestedCall?.tool === undefined || suggestedCall.tool === "read_git_log"
      ? asZxczJsonRecord(suggestedCall?.arguments)
      : undefined;
  const continuation =
    typeof suggestedArgs?.continuation === "string"
      ? stripOptionalNull(suggestedArgs.continuation)
      : null;
  return {
    commits,
    truncated: raw.truncated === true,
    ...(continuation !== null ? { continuation } : {}),
    ...("head_commit" in record ? { headCommit: normalizeHexCommit(record.head_commit) } : {}),
  };
}

const RawWorkspaceFileStatSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  old_path: Schema.optional(Schema.Unknown),
  previous_path: Schema.optional(Schema.Unknown),
  status: Schema.optional(Schema.Unknown),
  kind: Schema.optional(Schema.Unknown),
  additions: Schema.optional(Schema.Unknown),
  insertions: Schema.optional(Schema.Unknown),
  deletions: Schema.optional(Schema.Unknown),
});
const decodeRawWorkspaceFileStatOpt = Schema.decodeUnknownOption(RawWorkspaceFileStatSchema);

export function decodeReadWorkspaceChangesRecord(
  record: Readonly<Record<string, unknown>>,
): ParsedWorkspaceChanges {
  const summaryObj = asZxczJsonRecord(record.summary);
  if (record.non_git_project === true || summaryObj?.non_git_project === true) {
    return {
      branch: null,
      headCommit: null,
      clean: true,
      nonGitProject: true,
      filesTruncated: false,
      hasLineStats: true,
      files: [],
      fileStats: [],
      diffFiles: [],
      diffTruncated: false,
      subRepos: sanitizeRemoteSubRepos(record.sub_repos ?? summaryObj?.sub_repos),
      subReposTruncated:
        record.sub_repos_truncated === true || summaryObj?.sub_repos_truncated === true,
      insertions: 0,
      deletions: 0,
    };
  }
  const rawFiles = Array.isArray(record.files) ? record.files : undefined;
  if (!rawFiles) {
    throw new Error("Unrecognized remote workspace changes response.");
  }
  let totalInsertions = 0;
  let totalDeletions = 0;
  let hasLineStats = true;
  const files: Array<{
    readonly path: string;
    readonly insertions: number;
    readonly deletions: number;
  }> = [];
  const fileStats: Array<ParsedReviewFileStat> = [];
  for (const rawFile of rawFiles) {
    const decoded = decodeRawWorkspaceFileStatOpt(rawFile);
    if (Option.isNone(decoded)) continue;
    const file = decoded.value;
    if (!isSafeRelativePath(file.path)) continue;
    const rawIns =
      typeof file.additions === "number" && Number.isFinite(file.additions)
        ? file.additions
        : typeof file.insertions === "number" && Number.isFinite(file.insertions)
          ? file.insertions
          : undefined;
    const rawDel =
      typeof file.deletions === "number" && Number.isFinite(file.deletions)
        ? file.deletions
        : undefined;
    if (rawIns === undefined || rawDel === undefined) {
      hasLineStats = false;
    }
    const insertions = sanitizeNonNegativeInt(rawIns);
    const deletions = sanitizeNonNegativeInt(rawDel);
    totalInsertions += insertions;
    totalDeletions += deletions;
    files.push({ path: file.path, insertions, deletions });
    fileStats.push({
      path: file.path,
      oldPath:
        typeof file.old_path === "string" && file.old_path.trim().length > 0
          ? file.old_path.trim()
          : null,
      status: typeof file.status === "string" ? file.status : "modified",
      kind: typeof file.kind === "string" ? file.kind : "text",
      additions: insertions,
      deletions,
    });
  }
  const branchRaw =
    typeof record.branch === "string"
      ? record.branch
      : typeof summaryObj?.branch === "string"
        ? summaryObj.branch
        : null;
  const headObj = asZxczJsonRecord(record.head) ?? asZxczJsonRecord(summaryObj?.head);
  const diffObj = asZxczJsonRecord(record.diff);
  return {
    branch: sanitizeRemoteBranch(branchRaw),
    headCommit: normalizeHexCommit(headObj?.commit, true),
    clean: record.clean === true || summaryObj?.clean === true,
    nonGitProject: false,
    filesTruncated: record.files_truncated === true || summaryObj?.files_truncated === true,
    hasLineStats,
    files,
    fileStats,
    diffFiles: decodeDiffFilesArray(
      Array.isArray(record.hunks) ? record.hunks : diffObj?.files,
      "workspace",
    ),
    diffTruncated:
      record.hunks_truncated === true ||
      record.output_truncated === true ||
      record.truncated === true ||
      diffObj?.truncated === true,
    subRepos: [],
    subReposTruncated: false,
    insertions: totalInsertions,
    deletions: totalDeletions,
  };
}

const RawSnapshotSourceSchema = Schema.Struct({
  kind: Schema.String,
  requested_base: Schema.optional(Schema.Unknown),
  requested_head: Schema.optional(Schema.Unknown),
  merge_base: Schema.optional(Schema.Unknown),
  head_commit: Schema.optional(Schema.Unknown),
  frozen_tree: Schema.optional(Schema.Unknown),
  status_fingerprint: Schema.optional(Schema.Unknown),
});
const decodeRawSnapshotSourceOpt = Schema.decodeUnknownOption(RawSnapshotSourceSchema);

export function decodeReviewChangesRecord(
  record: Readonly<Record<string, unknown>>,
): ParsedReviewChanges {
  const diffObj = asZxczJsonRecord(record.diff);
  const summaryObj = asZxczJsonRecord(record.summary);
  if (diffObj === undefined && !Array.isArray(record.files) && summaryObj === undefined) {
    throw new Error("Unrecognized remote review_changes response.");
  }
  const diffFiles = decodeDiffFilesArray(diffObj?.files, "review");
  const files: ParsedReviewFileStat[] = [];
  if (Array.isArray(record.files)) {
    for (const rawStat of record.files) {
      const decoded = decodeRawWorkspaceFileStatOpt(rawStat);
      if (Option.isNone(decoded)) continue;
      const stat = decoded.value;
      files.push({
        path: stat.path,
        oldPath:
          typeof stat.previous_path === "string"
            ? stat.previous_path || null
            : typeof stat.old_path === "string"
              ? stat.old_path || null
              : null,
        status:
          typeof stat.status === "string" && stat.status.trim() ? stat.status.trim() : "modified",
        kind: typeof stat.kind === "string" && stat.kind.trim() ? stat.kind.trim() : "tracked",
        additions:
          typeof stat.additions === "number" && Number.isFinite(stat.additions)
            ? stat.additions
            : 0,
        deletions:
          typeof stat.deletions === "number" && Number.isFinite(stat.deletions)
            ? stat.deletions
            : 0,
      });
    }
  }
  const snapshotObj = asZxczJsonRecord(record.snapshot);
  const snapshotId =
    sanitizeOptionalBoundedString(snapshotObj?.snapshot_id, 128) ??
    sanitizeOptionalBoundedString(snapshotObj?.id, 128) ??
    sanitizeOptionalBoundedString(record.snapshot_id, 128) ??
    undefined;
  const decodedSource = decodeRawSnapshotSourceOpt(snapshotObj?.source);
  const snapshotSource: ParsedReviewSnapshotSource | undefined = Option.isSome(decodedSource)
    ? {
        kind: decodedSource.value.kind,
        requestedBase: normalizeHexCommit(decodedSource.value.requested_base),
        requestedHead: normalizeHexCommit(decodedSource.value.requested_head),
        mergeBase: normalizeHexCommit(decodedSource.value.merge_base),
        headCommit: normalizeHexCommit(decodedSource.value.head_commit),
        frozenTree: sanitizeOptionalBoundedString(decodedSource.value.frozen_tree, 128),
        statusFingerprint: sanitizeOptionalBoundedString(
          decodedSource.value.status_fingerprint,
          256,
        ),
      }
    : undefined;
  const headObj = asZxczJsonRecord(summaryObj?.head);
  const rawHead =
    (typeof headObj?.commit === "string" ? stripOptionalNull(headObj.commit) : null) ??
    snapshotSource?.headCommit ??
    snapshotSource?.requestedHead ??
    null;
  return {
    continuation:
      typeof record.continuation === "string" ? stripOptionalNull(record.continuation) : null,
    hasMore: diffObj?.has_more === true,
    diffTruncated: diffObj?.truncated === true,
    diffFiles,
    files,
    branch: typeof summaryObj?.branch === "string" ? stripOptionalNull(summaryObj.branch) : null,
    nonGitProject: summaryObj?.non_git_project === true,
    headCommit: rawHead !== null ? normalizeHexCommit(rawHead) : null,
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    ...(snapshotSource ? { snapshotSource } : {}),
  };
}

const RawGitRefItemSchema = Schema.Struct({
  name: Schema.String,
  full_ref: Schema.String,
  commit: Schema.optional(Schema.Unknown),
  is_symbolic: Schema.optional(Schema.Unknown),
  is_head: Schema.optional(Schema.Unknown),
});
const decodeRawGitRefItemOpt = Schema.decodeUnknownOption(RawGitRefItemSchema);

export function decodeReadGitRefsRecord(
  output: Readonly<Record<string, unknown>>,
  kind: "local" | "remote",
  expectedSubRepo: string | undefined,
  makeError: (detail: string) => Error,
): ParsedRemoteGitRefs {
  if (output.ref_kind !== undefined && output.ref_kind !== kind) {
    throw makeError("Remote tool 'read_git_refs' returned a mismatched ref_kind.");
  }
  const returnedSubRepo = output.sub_repo ?? undefined;
  if (
    expectedSubRepo !== undefined
      ? returnedSubRepo !== expectedSubRepo
      : returnedSubRepo !== undefined
  ) {
    throw makeError("Remote tool 'read_git_refs' returned a mismatched sub_repo.");
  }
  if (!Array.isArray(output.refs)) {
    throw makeError("Remote tool 'read_git_refs' returned a malformed ref list.");
  }
  const expectedPrefix = kind === "local" ? "refs/heads/" : "refs/remotes/";
  const refs: VcsRef[] = [];
  const commitByName = new Map<string, string>();
  const seen = new Set<string>();
  let hasPrimaryRemote = false;

  for (const rawItem of output.refs) {
    const decoded = decodeRawGitRefItemOpt(rawItem);
    if (Option.isNone(decoded)) continue;
    const rec = decoded.value;
    const name = sanitizeRemoteBranch(rec.name);
    if (name === null) continue;
    if (rec.full_ref !== `${expectedPrefix}${name}`) continue;
    const commitSha =
      typeof rec.commit === "string" && FULL_COMMIT_SHA_PATTERN.test(rec.commit.trim())
        ? rec.commit.trim().toLowerCase()
        : undefined;

    if (kind === "remote") {
      const slashIdx = name.indexOf("/");
      if (slashIdx <= 0 || slashIdx >= name.length - 1) continue;
      const remoteName = sanitizeRemoteBranch(name.slice(0, slashIdx));
      if (remoteName === null) continue;
      hasPrimaryRemote = true;
      if (rec.is_symbolic === true || seen.has(name)) continue;
      seen.add(name);
      if (commitSha !== undefined) commitByName.set(name, commitSha);
      refs.push({
        name,
        isRemote: true,
        remoteName,
        current: false,
        isDefault: false,
        worktreePath: null,
      });
    } else {
      if (rec.is_symbolic === true || seen.has(name)) continue;
      seen.add(name);
      if (commitSha !== undefined) commitByName.set(name, commitSha);
      refs.push({
        name,
        current: rec.is_head === true,
        isDefault: name === "main" || name === "master",
        worktreePath: null,
      });
    }
  }

  return {
    refs,
    commitByName,
    hasPrimaryRemote,
    truncated: output.truncated === true,
  };
}
