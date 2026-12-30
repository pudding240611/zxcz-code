// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 matching GitVcsDriverCore review diff hashing.
import * as NodeCrypto from "node:crypto";

import {
  GitCommandError,
  GitRefName,
  ProjectReadFileError,
  type ProjectFileFailure,
  type ProjectFileOperation,
  type ProjectReadFileInput,
  type ProjectReadFileResult,
  type ReviewBranchCommitsInput,
  type ReviewBranchCommitsResult,
  type ReviewDiffChangeType,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type VcsBranchStatus,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsRef,
  type VcsStatusLocalResult,
  type VcsSubRepositorySummary,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { REDACTED_SECRET } from "@t3tools/shared/secretScrubber";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../config.ts";
import {
  type CapturedRemoteServices,
  inspectRemoteWorkspaceCwd,
  normalizedBinding,
  readValidatedRemoteToken,
  type RemoteBinding,
  validateRemoteSubRepoPath,
} from "./RemoteBinding.ts";
import {
  DISABLED_REMOTE_DIAG_SINK,
  RemoteDiagnostics,
  type McpWireMetrics,
  type RemoteDiagErrorKind,
  type RemoteDiagSink,
} from "./RemoteDiagnostics.ts";
import {
  encodeCacheNullableString,
  encodeCacheOptionalBoolean,
  encodeCacheOptionalString,
  getRememberedRemoteReviewSnapshot,
  invalidateRemoteGitCacheForProject,
  isDefaultRemoteTransport,
  rememberRemoteReviewSnapshot,
  runCachedRemoteGitRead,
} from "./RemoteGitCache.ts";
import {
  isSessionExpiredControlError,
  isTransientControlTransportError,
} from "./RemoteJobBridge.ts";
import {
  createMcpHttpClient,
  extractZxczStructuredContent,
  isSafeRelativePath,
  parseZxczV1InitCapabilities,
  redactHostFingerprintText,
  type RemoteRedactionMode,
  scrubBranding,
  scrubGatewayCredentialsLinear,
  workspacePolicy,
  type ZxczV1InitCapabilities,
} from "./RemotePolicy.ts";

const HEX_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA1_COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_COMMIT_PATTERN = /^[0-9a-f]{64}$/;

function scrubGatewayErrorText(value: string, redact: (text: string) => string): string {
  return scrubGatewayCredentialsLinear(
    redact(scrubGatewayCredentialsLinear(value, { includeCredentialJsonKeys: true })),
    { includeCredentialJsonKeys: true },
  );
}
const ALLOWED_REMOTE_GIT_ERROR_CODES = new Set([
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
const EMPTY_GIT_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const STAT_SENTINEL_PATH = "__zxcz_stat_only__";
// Safety guards against unbounded memory or looping continuations; normal multi-page diffs hydrate fully.
const MAX_REVIEW_PAGINATION_SAFETY_PAGES = 64;
const MAX_REVIEW_PATCH_MEMORY_GUARD_BYTES = 8 * 1024 * 1024;
const READONLY_TIMEOUT_MS = 20_000;
// Stay below half of RemotePolicy's 4 MiB MCP HTTP response cap so dual content+structuredContent envelopes never trip transport framing.
const MAX_EXPAND_FILE_MEMORY_GUARD_BYTES = 1536 * 1024;
const EXPAND_FILE_CHUNK_LINES = 400;
const MAX_EXPAND_FILE_CHUNKS = 64;
export const MAX_REMOTE_FILE_PREVIEW_BYTES = 256 * 1024;
const MAX_REMOTE_SUB_REPOS = 32;
const isGitRefName = Schema.is(GitRefName);

const INVALID_GIT_REF_PATTERN = /[\x20\x09-\x0d~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\//;

function sanitizeRemoteBranch(raw: unknown): string | null {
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

function sanitizeOptionalBoundedString(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
}

function sanitizeNonNegativeInt(raw: unknown): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

function sanitizeRemoteSubRepos(raw: unknown): ReadonlyArray<VcsSubRepositorySummary> {
  if (!Array.isArray(raw)) return [];
  const results: Array<VcsSubRepositorySummary> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (results.length >= MAX_REMOTE_SUB_REPOS) break;
    const rec = asJsonRecord(item);
    if (!rec) continue;
    const validPath = typeof rec.path === "string" ? validateRemoteSubRepoPath(rec.path) : null;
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

function parseDiffFilesArray(rawFiles: unknown): ReadonlyArray<ParsedReviewDiffFile> {
  if (!Array.isArray(rawFiles)) return [];
  const diffFiles: ParsedReviewDiffFile[] = [];
  for (const rawFile of rawFiles) {
    const df = asJsonRecord(rawFile);
    const filePath = typeof df?.path === "string" ? df.path : "";
    if (!filePath) continue;
    const hunks: ParsedReviewHunk[] = [];
    if (Array.isArray(df?.hunks)) {
      for (const rawHunk of df.hunks) {
        const hunk = asJsonRecord(rawHunk);
        if (typeof hunk?.diff !== "string") continue;
        hunks.push({
          diff: hunk.diff,
          header:
            typeof hunk.header === "string" ? hunk.header : (hunk.diff.split("\n", 1)[0] ?? ""),
          truncated: hunk.truncated === true,
        });
      }
    }
    diffFiles.push({
      path: filePath,
      oldPath:
        typeof df?.old_path === "string" && df.old_path.trim().length > 0
          ? df.old_path.trim()
          : null,
      status: typeof df?.status === "string" ? df.status : "modified",
      hunks,
    });
  }
  return diffFiles;
}

function parseGitSnapshotRecord(
  record: Readonly<Record<string, unknown>>,
  redact?: (text: string) => string,
): {
  readonly isRepo: boolean;
  readonly refName: string | null;
  readonly subRepos: ReadonlyArray<VcsSubRepositorySummary>;
  readonly subReposTruncated: boolean;
} {
  if (hasGatewayErrorRecord(record)) {
    throw makeUserGitError(extractGatewayErrorDetail(record, redact));
  }
  if (typeof record.is_git_repo !== "boolean") {
    throw new Error("Unrecognized remote git snapshot response.");
  }
  if (!record.is_git_repo) {
    return {
      isRepo: false,
      refName: null,
      subRepos: sanitizeRemoteSubRepos(record.sub_repos),
      subReposTruncated: record.sub_repos_truncated === true,
    };
  }
  return {
    isRepo: true,
    refName: sanitizeRemoteBranch(record.branch),
    subRepos: [],
    subReposTruncated: false,
  };
}

export interface RemoteCommitParentPolicy {
  readonly policy: "first_parent" | "exact";
  readonly parentCommit?: string | undefined;
}

export interface RemoteGitTransportOptions {
  readonly transport?: typeof fetch | undefined;
  readonly capturedServices?: CapturedRemoteServices | undefined;
  readonly commitParentPolicy?: RemoteCommitParentPolicy | undefined;
  readonly enableSessionPool?: boolean | undefined;
  readonly diag?: RemoteDiagSink | undefined;
  readonly enableReadCache?: boolean | undefined;
  readonly readCacheTtlMs?: number | undefined;
}

export interface RemoteWorkspaceCapabilitySnapshot {
  readonly capabilities: ZxczV1InitCapabilities;
  readonly usedSupportedToolsFastPath: boolean;
}

interface ParsedLogCommit {
  readonly sha: string;
  readonly parents: ReadonlyArray<string>;
  readonly subject: string;
  readonly committedAt: string;
  readonly refs: ReadonlyArray<string>;
}

interface ParsedLogOutput {
  readonly headCommit?: string | null;
  readonly commits: ReadonlyArray<ParsedLogCommit>;
  readonly truncated: boolean;
  readonly continuation?: string | undefined;
}

interface ParsedReviewHunk {
  readonly diff: string;
  readonly header: string;
  readonly truncated: boolean;
  readonly continued?: boolean | undefined;
}

interface ParsedReviewDiffFile {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: string;
  readonly hunks: ReadonlyArray<ParsedReviewHunk>;
}

interface ParsedReviewFileStat {
  readonly path: string;
  readonly oldPath: string | null;
  readonly status: string;
  readonly kind: string;
  readonly additions: number;
  readonly deletions: number;
}

interface ParsedReviewSnapshotSource {
  readonly kind: string;
  readonly requestedBase: string | null;
  readonly requestedHead: string | null;
  readonly mergeBase: string | null;
  readonly headCommit: string | null;
  readonly frozenTree: string | null;
  readonly statusFingerprint: string | null;
}

interface ParsedReviewChanges {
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

const userDetailByError = new WeakMap<object, string>();

function makeUserGitError(userDetail: string): Error {
  const err = new Error(userDetail);
  userDetailByError.set(err, userDetail);
  return err;
}

function resolveGitErrorDetail(cause: unknown, fallback: string): string {
  return cause instanceof Error ? (userDetailByError.get(cause) ?? fallback) : fallback;
}

function makeGitCommandError(
  operation: string,
  command: string,
  cwd: string,
  detail: string,
  _cause?: unknown,
) {
  return new GitCommandError({
    operation,
    command,
    cwd,
    detail,
  });
}

function stripOptionalNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" || trimmed === "null" ? null : trimmed;
}

function asJsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasGatewayErrorRecord(record: Readonly<Record<string, unknown>>): boolean {
  const nonGitExitCodeAllowed = record.non_git_project === true || record.is_git_repo === false;
  const exitCode = record.exit_code ?? record.exitCode;
  const hasUnexpectedExitCode =
    exitCode !== undefined &&
    exitCode !== null &&
    exitCode !== 0 &&
    !(nonGitExitCodeAllowed && exitCode === 128);
  if (
    record.success === false ||
    record.ok === false ||
    record.isError === true ||
    record.is_error === true ||
    hasUnexpectedExitCode ||
    (record.error !== undefined &&
      record.error !== null &&
      record.error !== false &&
      record.error !== "")
  ) {
    return true;
  }
  for (const key of ["status", "state", "command_execution_state"] as const) {
    const val = record[key];
    if (val === undefined || val === null) continue;
    if (
      typeof val !== "string" ||
      !/^(?:ok|success|succeeded|completed|clean)$/i.test(val.trim())
    ) {
      return true;
    }
  }
  return false;
}

function extractGatewayErrorDetail(
  record: Readonly<Record<string, unknown>>,
  redact?: (text: string) => string,
): string {
  const detail =
    typeof record.error === "string"
      ? record.error
      : (asJsonRecord(record.error)?.message ??
        (typeof record.output === "string" ? record.output : undefined));
  if (typeof detail !== "string" || !detail.trim()) {
    return "Remote workspace tool returned an error.";
  }
  return redact
    ? redact(detail)
    : redactHostFingerprintText(scrubBranding(detail), { mode: "strict" });
}

function unwrapStructuredJson(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Malformed JSON response from remote workspace tool.");
  }
  const root = asJsonRecord(parsed);
  if (!root) {
    throw new Error("Unexpected JSON payload from remote workspace tool.");
  }
  if (hasGatewayErrorRecord(root)) {
    throw new Error(extractGatewayErrorDetail(root));
  }
  const inner = asJsonRecord(root.output);
  if (inner && hasGatewayErrorRecord(inner)) {
    throw new Error(extractGatewayErrorDetail(inner));
  }
  return inner ?? root;
}

function parseReadGitLogRecord(record: Readonly<Record<string, unknown>>): ParsedLogOutput {
  if (hasGatewayErrorRecord(record)) {
    throw new Error(extractGatewayErrorDetail(record));
  }
  if (!Array.isArray(record.commits)) {
    throw new Error("Unrecognized remote git log response.");
  }
  const commits: ParsedLogCommit[] = [];
  for (const rawCommit of record.commits) {
    const entry = asJsonRecord(rawCommit);
    const sha = typeof entry?.hash === "string" ? entry.hash.trim() : "";
    if (!HEX_COMMIT_PATTERN.test(sha)) continue;
    const refs = Array.isArray(entry?.refs)
      ? entry.refs.filter((r): r is string => typeof r === "string")
      : [];
    const parents = Array.isArray(entry?.parents)
      ? entry.parents
          .map((p) => (typeof p === "string" ? p.trim().toLowerCase() : ""))
          .filter((p) => HEX_COMMIT_PATTERN.test(p))
      : [];
    commits.push({
      sha: sha.toLowerCase(),
      parents,
      subject: typeof entry?.subject === "string" ? entry.subject : "",
      committedAt: typeof entry?.author_date === "string" ? entry.author_date.trim() : "",
      refs,
    });
  }
  const suggestedCall = asJsonRecord(record.suggested_call);
  const suggestedArgs =
    suggestedCall?.tool === undefined || suggestedCall.tool === "read_git_log"
      ? asJsonRecord(suggestedCall?.arguments)
      : undefined;
  const continuation =
    typeof suggestedArgs?.continuation === "string"
      ? stripOptionalNull(suggestedArgs.continuation)
      : null;
  const head = record.head_commit;
  return {
    commits,
    truncated: record.truncated === true,
    ...(continuation !== null ? { continuation } : {}),
    ...("head_commit" in record
      ? {
          headCommit:
            typeof head === "string" && HEX_COMMIT_PATTERN.test(head.trim())
              ? head.trim().toLowerCase()
              : null,
        }
      : {}),
  };
}

export function parseReadGitLogOutput(text: string): ParsedLogOutput {
  return parseReadGitLogRecord(unwrapStructuredJson(text));
}

export function parseReadWorkspaceChangesRecord(record: Readonly<Record<string, unknown>>): {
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
} {
  const summaryObj = asJsonRecord(record.summary);
  if (
    hasGatewayErrorRecord(record) ||
    (summaryObj !== undefined && hasGatewayErrorRecord(summaryObj))
  ) {
    throw new Error("Remote workspace changes query returned an error.");
  }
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
    const file = asJsonRecord(rawFile);
    const filePath = typeof file?.path === "string" ? file.path : "";
    if (!filePath || !isSafeRelativePath(filePath)) continue;
    const rawIns =
      typeof file?.additions === "number" && Number.isFinite(file.additions)
        ? file.additions
        : typeof file?.insertions === "number" && Number.isFinite(file.insertions)
          ? file.insertions
          : undefined;
    const rawDel =
      typeof file?.deletions === "number" && Number.isFinite(file.deletions)
        ? file.deletions
        : undefined;
    if (rawIns === undefined || rawDel === undefined) {
      hasLineStats = false;
    }
    const insertions = sanitizeNonNegativeInt(rawIns);
    const deletions = sanitizeNonNegativeInt(rawDel);
    totalInsertions += insertions;
    totalDeletions += deletions;
    files.push({ path: filePath, insertions, deletions });
    fileStats.push({
      path: filePath,
      oldPath:
        typeof file?.old_path === "string" && file.old_path.trim().length > 0
          ? file.old_path.trim()
          : null,
      status: typeof file?.status === "string" ? file.status : "modified",
      kind: typeof file?.kind === "string" ? file.kind : "text",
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
  const headObj = asJsonRecord(record.head) ?? asJsonRecord(summaryObj?.head);
  const headRaw = typeof headObj?.commit === "string" ? headObj.commit.trim().toLowerCase() : "";
  const headCommit = HEX_COMMIT_PATTERN.test(headRaw) ? headRaw : null;
  const diffObj = asJsonRecord(record.diff);
  const diffFiles = parseDiffFilesArray(
    Array.isArray(record.hunks) ? record.hunks : diffObj?.files,
  );
  return {
    branch: sanitizeRemoteBranch(branchRaw),
    headCommit,
    clean: record.clean === true || summaryObj?.clean === true,
    nonGitProject: false,
    filesTruncated: record.files_truncated === true || summaryObj?.files_truncated === true,
    hasLineStats,
    files,
    fileStats,
    diffFiles,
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

export function parseReadWorkspaceChangesOutput(text: string) {
  return parseReadWorkspaceChangesRecord(unwrapStructuredJson(text));
}

function parseReviewChangesRecord(record: Readonly<Record<string, unknown>>): ParsedReviewChanges {
  if (hasGatewayErrorRecord(record)) {
    throw new Error(extractGatewayErrorDetail(record));
  }
  const diffObj = asJsonRecord(record.diff);
  const summaryObj = asJsonRecord(record.summary);
  if (diffObj === undefined && !Array.isArray(record.files) && summaryObj === undefined) {
    throw new Error("Unrecognized remote review_changes response.");
  }
  if (
    (diffObj && hasGatewayErrorRecord(diffObj)) ||
    (summaryObj && hasGatewayErrorRecord(summaryObj))
  ) {
    throw new Error("Remote review_changes query returned an error.");
  }
  const diffFiles: ParsedReviewDiffFile[] = [];
  if (Array.isArray(diffObj?.files)) {
    for (const rawFile of diffObj.files) {
      const df = asJsonRecord(rawFile);
      const filePath = typeof df?.path === "string" ? df.path : "";
      if (!filePath) continue;
      const hunks: ParsedReviewHunk[] = [];
      if (Array.isArray(df?.hunks)) {
        for (const rawHunk of df.hunks) {
          const hunk = asJsonRecord(rawHunk);
          if (typeof hunk?.diff !== "string") continue;
          hunks.push({
            diff: hunk.diff,
            header:
              typeof hunk.header === "string" ? hunk.header : (hunk.diff.split("\n", 1)[0] ?? ""),
            truncated: hunk.truncated === true,
            ...(hunk.continued === true ? { continued: true } : {}),
          });
        }
      }
      diffFiles.push({
        path: filePath,
        oldPath:
          typeof df?.old_path === "string"
            ? df.old_path || null
            : typeof df?.previous_path === "string"
              ? df.previous_path || null
              : null,
        status: typeof df?.status === "string" && df.status.trim() ? df.status.trim() : "modified",
        hunks,
      });
    }
  }
  const files: ParsedReviewFileStat[] = [];
  if (Array.isArray(record.files)) {
    for (const rawStat of record.files) {
      const stat = asJsonRecord(rawStat);
      const filePath = typeof stat?.path === "string" ? stat.path : "";
      if (!filePath) continue;
      files.push({
        path: filePath,
        oldPath:
          typeof stat?.previous_path === "string"
            ? stat.previous_path || null
            : typeof stat?.old_path === "string"
              ? stat.old_path || null
              : null,
        status:
          typeof stat?.status === "string" && stat.status.trim() ? stat.status.trim() : "modified",
        kind: typeof stat?.kind === "string" && stat.kind.trim() ? stat.kind.trim() : "tracked",
        additions:
          typeof stat?.additions === "number" && Number.isFinite(stat.additions)
            ? stat.additions
            : 0,
        deletions:
          typeof stat?.deletions === "number" && Number.isFinite(stat.deletions)
            ? stat.deletions
            : 0,
      });
    }
  }
  const snapshotObj = asJsonRecord(record.snapshot);
  const snapshotId =
    sanitizeOptionalBoundedString(snapshotObj?.snapshot_id, 128) ??
    sanitizeOptionalBoundedString(snapshotObj?.id, 128) ??
    sanitizeOptionalBoundedString(record.snapshot_id, 128) ??
    undefined;
  const sourceObj = asJsonRecord(snapshotObj?.source);
  const normalizeHex = (value: unknown): string | null =>
    typeof value === "string" && HEX_COMMIT_PATTERN.test(value.trim())
      ? value.trim().toLowerCase()
      : null;
  const snapshotSource: ParsedReviewSnapshotSource | undefined =
    sourceObj && typeof sourceObj.kind === "string"
      ? {
          kind: sourceObj.kind,
          requestedBase: normalizeHex(sourceObj.requested_base),
          requestedHead: normalizeHex(sourceObj.requested_head),
          mergeBase: normalizeHex(sourceObj.merge_base),
          headCommit: normalizeHex(sourceObj.head_commit),
          frozenTree: sanitizeOptionalBoundedString(sourceObj.frozen_tree, 128),
          statusFingerprint: sanitizeOptionalBoundedString(sourceObj.status_fingerprint, 256),
        }
      : undefined;
  const headObj = asJsonRecord(summaryObj?.head);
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
    headCommit: rawHead && HEX_COMMIT_PATTERN.test(rawHead) ? rawHead.toLowerCase() : null,
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    ...(snapshotSource ? { snapshotSource } : {}),
  };
}

export function parseReviewChangesOutput(text: string): ParsedReviewChanges {
  return parseReviewChangesRecord(unwrapStructuredJson(text));
}

function mapReviewChangeType(file: ParsedReviewFileStat): ReviewDiffChangeType {
  switch (file.status) {
    case "added":
    case "untracked":
      return "new";
    case "deleted":
      return "deleted";
    case "renamed":
    case "copied":
      return file.additions > 0 || file.deletions > 0 ? "rename-changed" : "rename-pure";
    default:
      return "change";
  }
}

function redactDiffFiles(
  files: ReadonlyArray<ParsedReviewDiffFile>,
  redact: (text: string) => string,
): ReadonlyArray<ParsedReviewDiffFile> {
  return files.map((file) => ({
    ...file,
    hunks: file.hunks.map((hunk) => ({
      diff: redact(hunk.diff),
      header: redact(hunk.header),
      truncated: hunk.truncated,
    })),
  }));
}

function countHunkDiffChanges(hunks: ReadonlyArray<ParsedReviewHunk>): {
  readonly additions: number;
  readonly deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    const lines = hunk.diff.split("\n");
    const body = lines[0]?.startsWith("@@ ") ? lines.slice(1) : lines;
    for (const line of body) {
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }
  }
  return { additions, deletions };
}

function synthesizeUnifiedDiff(diffFiles: ReadonlyArray<ParsedReviewDiffFile>): {
  readonly diff: string;
  readonly truncated: boolean;
} {
  const blocks: string[] = [];
  let bytes = 0;
  let truncated = false;

  for (const file of diffFiles) {
    if (!isSafeRelativePath(file.path)) continue;
    const oldPath = file.oldPath && isSafeRelativePath(file.oldPath) ? file.oldPath : file.path;
    const status = file.status;
    const oldSide = quoteGitPatchPath(`a/${oldPath}`);
    const newSide = quoteGitPatchPath(`b/${file.path}`);
    const headerLines: string[] = [`diff --git ${oldSide} ${newSide}`];
    if (status === "added" || status === "untracked") {
      headerLines.push("new file mode 100644", "--- /dev/null", `+++ ${newSide}`);
    } else if (status === "deleted") {
      headerLines.push("deleted file mode 100644", `--- ${oldSide}`, "+++ /dev/null");
    } else if ((status === "renamed" || status === "copied") && oldPath !== file.path) {
      const action = status === "copied" ? "copy" : "rename";
      headerLines.push(
        // Pierre needs a similarity index line to preserve rename/copy metadata.
        `similarity index ${file.hunks.length > 0 ? 0 : 100}%`,
        `${action} from ${quoteGitPatchPath(oldPath)}`,
        `${action} to ${quoteGitPatchPath(file.path)}`,
        `--- ${oldSide}`,
        `+++ ${newSide}`,
      );
    } else {
      headerLines.push(`--- ${oldSide}`, `+++ ${newSide}`);
    }
    const hunkBodies = file.hunks.map((hunk) => {
      if (hunk.truncated) truncated = true;
      return hunk.diff;
    });
    const block = [...headerLines, ...hunkBodies].join("\n");
    const blockBytes = Buffer.byteLength(block) + 1;
    if (bytes + blockBytes > MAX_REVIEW_PATCH_MEMORY_GUARD_BYTES) {
      truncated = true;
      break;
    }
    bytes += blockBytes;
    blocks.push(block);
  }

  return {
    diff: blocks.length === 0 ? "" : `${blocks.join("\n")}\n`,
    truncated,
  };
}

function hashReviewSource(diff: string, files: ReadonlyArray<ReviewDiffFileStat>): string {
  return NodeCrypto.createHash("sha256")
    .update(JSON.stringify([diff, files]))
    .digest("hex");
}

interface ParsedHunkLine {
  readonly op: " " | "-" | "+";
  readonly text: string;
  readonly noNewline?: boolean | undefined;
}

interface HunkContentLine {
  readonly text: string;
  readonly noNewline?: boolean | undefined;
}

interface ParsedReviewHunkBlock {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly suffix: string;
  readonly lines: ReadonlyArray<ParsedHunkLine>;
  readonly truncated: boolean;
}

function parseReviewHunkBlock(hunk: ParsedReviewHunk): ParsedReviewHunkBlock | null {
  const rawLines = hunk.diff.split(/\r?\n/);
  const firstLine = rawLines[0] ?? hunk.header;
  const match = HUNK_HEADER_PATTERN.exec(firstLine);
  if (!match) return null;
  const oldStart = Number(match[1]);
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newStart = Number(match[3]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  const endMarker = firstLine.indexOf(" @@", 3);
  const suffix = endMarker >= 0 ? firstLine.slice(endMarker + 3) : "";
  const lines: ParsedHunkLine[] = [];
  for (let i = 1; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (line.length === 0) continue;
    if (line.startsWith("\\ No newline at end of file")) {
      const prev = lines.at(-1);
      if (prev) {
        lines[lines.length - 1] = { ...prev, noNewline: true };
      }
      continue;
    }
    const prefix = line[0];
    if (prefix === " " || prefix === "-" || prefix === "+") {
      lines.push({ op: prefix, text: line.slice(1) });
    }
  }
  return {
    oldStart,
    oldCount,
    newStart,
    newCount,
    suffix,
    lines,
    truncated: hunk.truncated,
  };
}

function formatHunkHeaderLine(
  oldStart: number,
  oldCount: number,
  newStart: number,
  newCount: number,
  suffix = "",
): string {
  const oldPart = oldCount === 1 ? `${oldStart}` : `${oldStart},${oldCount}`;
  const newPart = newCount === 1 ? `${newStart}` : `${newStart},${newCount}`;
  return `@@ -${oldPart} +${newPart} @@${suffix}`;
}

function formatReviewHunkBlock(block: ParsedReviewHunkBlock): ParsedReviewHunk {
  const header = formatHunkHeaderLine(
    block.oldStart,
    block.oldCount,
    block.newStart,
    block.newCount,
    block.suffix,
  );
  const body: string[] = [];
  for (const line of block.lines) {
    body.push(`${line.op}${line.text}`);
    if (line.noNewline) {
      body.push("\\ No newline at end of file");
    }
  }
  return {
    header,
    diff: [header, ...body].join("\n"),
    truncated: block.truncated,
  };
}

function computeLineOps(
  aLines: ReadonlyArray<HunkContentLine>,
  dLines: ReadonlyArray<HunkContentLine>,
  normalizeLine?: (line: string) => string,
): ReadonlyArray<ParsedHunkLine> {
  const toKey = (entry: HunkContentLine): string => {
    const base = normalizeLine ? normalizeLine(entry.text) : entry.text;
    return entry.noNewline ? `${base}\0noeol` : base;
  };
  const toOp = (op: " " | "-" | "+", entry: HunkContentLine): ParsedHunkLine =>
    entry.noNewline ? { op, text: entry.text, noNewline: true } : { op, text: entry.text };
  const aKeys = aLines.map(toKey);
  const dKeys = dLines.map(toKey);
  let prefix = 0;
  while (prefix < aLines.length && prefix < dLines.length && aKeys[prefix] === dKeys[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < aLines.length - prefix &&
    suffix < dLines.length - prefix &&
    aKeys[aLines.length - 1 - suffix] === dKeys[dLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const aMid = aLines.slice(prefix, aLines.length - suffix);
  const dMid = dLines.slice(prefix, dLines.length - suffix);
  const aKeyMid = aKeys.slice(prefix, aLines.length - suffix);
  const dKeyMid = dKeys.slice(prefix, dLines.length - suffix);
  const ops: ParsedHunkLine[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push(toOp(" ", dLines[i]!));
  }
  const m = aMid.length;
  const n = dMid.length;
  if (m > 2_500 || n > 2_500 || m * n > 1_000_000) {
    let i = 0;
    let j = 0;
    const lookahead = 64;
    while (i < m && j < n) {
      if (aKeyMid[i] === dKeyMid[j]) {
        ops.push(toOp(" ", dMid[j]!));
        i += 1;
        j += 1;
        continue;
      }
      let bestDist = Infinity;
      let matchAi = -1;
      let matchDj = -1;
      const maxAi = Math.min(m, i + lookahead);
      const maxDj = Math.min(n, j + lookahead);
      for (let di = i; di < maxAi; di += 1) {
        if (di - i >= bestDist) break;
        const aKey = aKeyMid[di]!;
        for (let dj = j; dj < maxDj; dj += 1) {
          const dist = di - i + (dj - j);
          if (dist >= bestDist) break;
          if (aKey === dKeyMid[dj]) {
            bestDist = dist;
            matchAi = di;
            matchDj = dj;
            break;
          }
        }
      }
      if (matchAi !== -1) {
        while (i < matchAi) {
          ops.push(toOp("-", aMid[i]!));
          i += 1;
        }
        while (j < matchDj) {
          ops.push(toOp("+", dMid[j]!));
          j += 1;
        }
        ops.push(toOp(" ", dMid[j]!));
        i += 1;
        j += 1;
      } else {
        ops.push(toOp("-", aMid[i]!));
        ops.push(toOp("+", dMid[j]!));
        i += 1;
        j += 1;
      }
    }
    while (i < m) {
      ops.push(toOp("-", aMid[i]!));
      i += 1;
    }
    while (j < n) {
      ops.push(toOp("+", dMid[j]!));
      j += 1;
    }
  } else {
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      const aKey = aKeyMid[i]!;
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[rowOffset + j] =
          aKey === dKeyMid[j]
            ? dp[nextRowOffset + j + 1]! + 1
            : Math.max(dp[nextRowOffset + j]!, dp[rowOffset + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aKeyMid[i] === dKeyMid[j]) {
        ops.push(toOp(" ", dMid[j]!));
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push(toOp("-", aMid[i]!));
        i += 1;
      } else {
        ops.push(toOp("+", dMid[j]!));
        j += 1;
      }
    }
    while (i < m) {
      ops.push(toOp("-", aMid[i]!));
      i += 1;
    }
    while (j < n) {
      ops.push(toOp("+", dMid[j]!));
      j += 1;
    }
  }
  for (let i = dLines.length - suffix; i < dLines.length; i += 1) {
    ops.push(toOp(" ", dLines[i]!));
  }
  return ops;
}

function buildHunksFromOps(
  ops: ReadonlyArray<ParsedHunkLine>,
  clusterOldStart: number,
  clusterNewStart: number,
  truncated: boolean,
): ReadonlyArray<ParsedReviewHunk> {
  if (!ops.some((line) => line.op !== " ")) return [];
  const hunks: ParsedReviewHunk[] = [];
  const contextLines = 3;
  let index = 0;
  let aLine = clusterOldStart;
  let dLine = clusterNewStart;
  while (index < ops.length) {
    while (index < ops.length && ops[index]!.op === " ") {
      aLine += 1;
      dLine += 1;
      index += 1;
    }
    if (index >= ops.length) break;
    const preStart = Math.max(0, index - contextLines);
    const lines: ParsedHunkLine[] = [];
    let preA = 0;
    let preD = 0;
    for (let k = preStart; k < index; k += 1) {
      lines.push(ops[k]!);
      preA += 1;
      preD += 1;
    }
    const oldStart = aLine - preA;
    const newStart = dLine - preD;
    let oldCount = preA;
    let newCount = preD;
    while (index < ops.length) {
      const op = ops[index]!;
      if (op.op === " ") {
        let nextChange = index;
        while (nextChange < ops.length && ops[nextChange]!.op === " ") {
          nextChange += 1;
        }
        if (nextChange >= ops.length || nextChange - index > contextLines * 2) {
          const keep = Math.min(contextLines, ops.length - index);
          for (let k = 0; k < keep; k += 1) {
            lines.push(ops[index + k]!);
            oldCount += 1;
            newCount += 1;
          }
          aLine += keep;
          dLine += keep;
          index += keep;
          break;
        }
        lines.push(op);
        oldCount += 1;
        newCount += 1;
        aLine += 1;
        dLine += 1;
        index += 1;
      } else {
        lines.push(op);
        if (op.op === "-") {
          oldCount += 1;
          aLine += 1;
        } else {
          newCount += 1;
          dLine += 1;
        }
        index += 1;
      }
    }
    const adjustedOldStart = oldCount === 0 ? Math.max(0, oldStart - 1) : oldStart;
    const adjustedNewStart = newCount === 0 ? Math.max(0, newStart - 1) : newStart;
    hunks.push(
      formatReviewHunkBlock({
        oldStart: adjustedOldStart,
        oldCount,
        newStart: adjustedNewStart,
        newCount,
        suffix: "",
        lines,
        truncated,
      }),
    );
  }
  return hunks;
}

function stripAllWhitespace(line: string): string {
  return line.replace(/[ \t\r\n]+/g, "");
}

function applyIgnoreWhitespaceToReviewFiles(
  fileStats: ReadonlyArray<ReviewDiffFileStat>,
  diffFiles: ReadonlyArray<ParsedReviewDiffFile>,
  anyTruncated: boolean,
): {
  readonly fileStats: ReviewDiffFileStat[];
  readonly diffFiles: ParsedReviewDiffFile[];
} {
  const diffByPath = new Map<string, ParsedReviewDiffFile>();
  for (const df of diffFiles) {
    diffByPath.set(df.path, df);
  }
  const filteredDiffByPath = new Map<
    string,
    {
      readonly file: ParsedReviewDiffFile;
      readonly unfilteredHunk: boolean;
      readonly additions: number;
      readonly deletions: number;
    }
  >();
  for (const df of diffFiles) {
    const nextHunks: ParsedReviewHunk[] = [];
    let unfilteredHunk = false;
    for (const hunk of df.hunks) {
      const block = parseReviewHunkBlock(hunk);
      if (!block || hunk.truncated) {
        unfilteredHunk = true;
        nextHunks.push(hunk);
        continue;
      }
      const aLines: HunkContentLine[] = [];
      const dLines: HunkContentLine[] = [];
      for (const line of block.lines) {
        const entry: HunkContentLine = line.noNewline
          ? { text: line.text, noNewline: true }
          : { text: line.text };
        if (line.op === " ") {
          aLines.push(entry);
          dLines.push(entry);
        } else if (line.op === "-") {
          aLines.push(entry);
        } else {
          dLines.push(entry);
        }
      }
      const ops = computeLineOps(aLines, dLines, stripAllWhitespace);
      const startOld = block.oldCount === 0 ? block.oldStart + 1 : block.oldStart;
      const startNew = block.newCount === 0 ? block.newStart + 1 : block.newStart;
      nextHunks.push(...buildHunksFromOps(ops, startOld, startNew, block.truncated));
    }
    const counts = countHunkDiffChanges(nextHunks);
    filteredDiffByPath.set(df.path, {
      file: { ...df, hunks: nextHunks },
      unfilteredHunk,
      additions: counts.additions,
      deletions: counts.deletions,
    });
  }

  const outStats: ReviewDiffFileStat[] = [];
  for (const stat of fileStats) {
    const filtered = filteredDiffByPath.get(stat.path);
    if (!filtered) {
      outStats.push(stat);
      continue;
    }
    const origDf = diffByPath.get(stat.path);
    const origCounts = origDf ? countHunkDiffChanges(origDf.hunks) : { additions: 0, deletions: 0 };
    const patchComplete =
      !anyTruncated &&
      !filtered.unfilteredHunk &&
      origCounts.additions >= stat.additions &&
      origCounts.deletions >= stat.deletions;
    const isPureInPlaceModify =
      (stat.changeType === "change" || stat.changeType === undefined) &&
      (stat.previousPath === null || stat.previousPath === stat.path) &&
      origDf?.status !== "added" &&
      origDf?.status !== "untracked" &&
      origDf?.status !== "deleted";
    if (
      patchComplete &&
      (origDf?.hunks.length ?? 0) > 0 &&
      filtered.file.hunks.length === 0 &&
      isPureInPlaceModify
    ) {
      filteredDiffByPath.delete(stat.path);
      continue;
    }
    const eliminatedAdd = Math.max(0, origCounts.additions - filtered.additions);
    const eliminatedDel = Math.max(0, origCounts.deletions - filtered.deletions);
    const nextAdditions = patchComplete
      ? filtered.additions
      : Math.max(0, stat.additions - eliminatedAdd);
    const nextDeletions = patchComplete
      ? filtered.deletions
      : Math.max(0, stat.deletions - eliminatedDel);
    const nextChangeType =
      (stat.changeType === "rename-changed" || stat.changeType === "rename-pure") && patchComplete
        ? nextAdditions > 0 || nextDeletions > 0
          ? ("rename-changed" as const)
          : ("rename-pure" as const)
        : stat.changeType;
    outStats.push({
      ...stat,
      ...(nextChangeType === undefined ? {} : { changeType: nextChangeType }),
      additions: nextAdditions,
      deletions: nextDeletions,
    });
  }

  const keptPaths = new Set(outStats.map((s) => s.path));
  const statPaths = new Set(fileStats.map((s) => s.path));
  const outDiffFiles: ParsedReviewDiffFile[] = [];
  for (const df of diffFiles) {
    const filtered = filteredDiffByPath.get(df.path);
    if (!filtered) continue;
    if (statPaths.has(df.path)) {
      if (!keptPaths.has(df.path)) continue;
      outDiffFiles.push(filtered.file);
      continue;
    }
    if (
      !anyTruncated &&
      df.hunks.length > 0 &&
      filtered.file.hunks.length === 0 &&
      !filtered.unfilteredHunk &&
      df.status !== "added" &&
      df.status !== "untracked" &&
      df.status !== "deleted" &&
      (df.oldPath === null || df.oldPath === df.path)
    ) {
      continue;
    }
    outDiffFiles.push(filtered.file);
  }
  return { fileStats: outStats, diffFiles: outDiffFiles };
}

function composeOverlappingDiffFiles(
  committedFile: ParsedReviewDiffFile | undefined,
  workspaceFile: ParsedReviewDiffFile | undefined,
  finalOldPath: string,
  finalNewPath: string,
  finalStatus: string,
): {
  readonly file: ParsedReviewDiffFile;
  readonly additions: number;
  readonly deletions: number;
} {
  const cBlocks = (committedFile?.hunks ?? []).map(parseReviewHunkBlock);
  const wBlocks = (workspaceFile?.hunks ?? []).map(parseReviewHunkBlock);
  if (cBlocks.some((b) => b === null) || wBlocks.some((b) => b === null)) {
    const mergedHunks = [...(committedFile?.hunks ?? []), ...(workspaceFile?.hunks ?? [])];
    const { additions, deletions } = countHunkDiffChanges(mergedHunks);
    return {
      file: { path: finalNewPath, oldPath: finalOldPath, status: finalStatus, hunks: mergedHunks },
      additions,
      deletions,
    };
  }

  type TaggedHunk =
    | {
        readonly side: "C";
        readonly minCoord: number;
        readonly maxCoord: number;
        readonly emptyAfter: boolean;
        readonly block: ParsedReviewHunkBlock;
      }
    | {
        readonly side: "W";
        readonly minCoord: number;
        readonly maxCoord: number;
        readonly emptyAfter: boolean;
        readonly block: ParsedReviewHunkBlock;
      };

  const tagged: TaggedHunk[] = [];
  for (const block of cBlocks as ParsedReviewHunkBlock[]) {
    if (block.newCount > 0) {
      tagged.push({
        side: "C",
        minCoord: 2 * block.newStart,
        maxCoord: 2 * (block.newStart + block.newCount - 1),
        emptyAfter: false,
        block,
      });
    } else {
      const point = 2 * block.newStart + 1;
      tagged.push({
        side: "C",
        minCoord: point,
        maxCoord: point,
        emptyAfter: true,
        block,
      });
    }
  }
  for (const block of wBlocks as ParsedReviewHunkBlock[]) {
    if (block.oldCount > 0) {
      tagged.push({
        side: "W",
        minCoord: 2 * block.oldStart,
        maxCoord: 2 * (block.oldStart + block.oldCount - 1),
        emptyAfter: false,
        block,
      });
    } else {
      const point = 2 * block.oldStart + 1;
      tagged.push({
        side: "W",
        minCoord: point,
        maxCoord: point,
        emptyAfter: true,
        block,
      });
    }
  }
  tagged.sort(
    (a, b) => a.minCoord - b.minCoord || (a.side === b.side ? 0 : a.side === "C" ? -1 : 1),
  );

  const clusters: Array<Array<TaggedHunk>> = [];
  for (const item of tagged) {
    const prev = clusters.at(-1);
    if (!prev) {
      clusters.push([item]);
      continue;
    }
    const prevMaxCoord = Math.max(...prev.map((p) => p.maxCoord));
    if (item.minCoord <= prevMaxCoord) {
      prev.push(item);
    } else {
      clusters.push([item]);
    }
  }

  const outHunks: ParsedReviewHunk[] = [];
  let deltaC = 0;
  let deltaW = 0;

  for (const cluster of clusters) {
    const clusterCs = cluster
      .filter((t): t is Extract<TaggedHunk, { side: "C" }> => t.side === "C")
      .sort((a, b) => a.block.newStart - b.block.newStart);
    const clusterWs = cluster
      .filter((t): t is Extract<TaggedHunk, { side: "W" }> => t.side === "W")
      .sort((a, b) => a.block.oldStart - b.block.oldStart);

    const clusterDeltaC = clusterCs.reduce(
      (sum, item) => sum + (item.block.newCount - item.block.oldCount),
      0,
    );
    const clusterDeltaW = clusterWs.reduce(
      (sum, item) => sum + (item.block.newCount - item.block.oldCount),
      0,
    );

    if (clusterWs.length === 0) {
      for (const item of clusterCs) {
        outHunks.push(
          formatReviewHunkBlock({ ...item.block, newStart: item.block.newStart + deltaW }),
        );
      }
    } else if (clusterCs.length === 0) {
      for (const item of clusterWs) {
        const adjOldStart = item.block.oldStart - deltaC;
        outHunks.push(formatReviewHunkBlock({ ...item.block, oldStart: adjOldStart }));
      }
    } else {
      const bLineEntry = new Map<number, HunkContentLine>();
      const setBLine = (lineNo: number, line: ParsedHunkLine) => {
        const prev = bLineEntry.get(lineNo);
        const noNewline = Boolean(prev?.noNewline || line.noNewline);
        bLineEntry.set(
          lineNo,
          noNewline ? { text: line.text, noNewline: true } : { text: line.text },
        );
      };
      const toContentLine = (line: ParsedHunkLine): HunkContentLine =>
        line.noNewline ? { text: line.text, noNewline: true } : { text: line.text };
      const cInsertedB = new Set<number>();
      const cDeletionsAfter = new Map<number, HunkContentLine[]>();
      for (const item of clusterCs) {
        let curB = item.block.newStart;
        let gapAnchor = item.block.newCount === 0 ? item.block.newStart : item.block.newStart - 1;
        for (const line of item.block.lines) {
          if (line.op === " ") {
            setBLine(curB, line);
            gapAnchor = curB;
            curB += 1;
          } else if (line.op === "+") {
            setBLine(curB, line);
            cInsertedB.add(curB);
            gapAnchor = curB;
            curB += 1;
          } else {
            const list = cDeletionsAfter.get(gapAnchor) ?? [];
            list.push(toContentLine(line));
            cDeletionsAfter.set(gapAnchor, list);
          }
        }
      }

      const wDeletedB = new Set<number>();
      const wInsertionsAfter = new Map<number, HunkContentLine[]>();
      for (const item of clusterWs) {
        let curB = item.block.oldStart;
        let gapAnchor = item.block.oldCount === 0 ? item.block.oldStart : item.block.oldStart - 1;
        for (const line of item.block.lines) {
          if (line.op === " ") {
            setBLine(curB, line);
            gapAnchor = curB;
            curB += 1;
          } else if (line.op === "-") {
            setBLine(curB, line);
            wDeletedB.add(curB);
            gapAnchor = curB;
            curB += 1;
          } else {
            const list = wInsertionsAfter.get(gapAnchor) ?? [];
            list.push(toContentLine(line));
            wInsertionsAfter.set(gapAnchor, list);
          }
        }
      }

      const allAnchors = Array.from(
        new Set([...bLineEntry.keys(), ...cDeletionsAfter.keys(), ...wInsertionsAfter.keys()]),
      ).toSorted((a, b) => a - b);
      const bNumbers = Array.from(bLineEntry.keys()).toSorted((a, b) => a - b);
      const minB = bNumbers[0] ?? 1;
      const minAnchor = allAnchors[0] ?? 0;
      const maxAnchor = allAnchors.at(-1) ?? 0;
      const aLines: HunkContentLine[] = [];
      const dLines: HunkContentLine[] = [];
      const appendCDel = (anchor: number) => {
        for (const entry of cDeletionsAfter.get(anchor) ?? []) aLines.push(entry);
      };
      const appendWIns = (anchor: number) => {
        for (const entry of wInsertionsAfter.get(anchor) ?? []) dLines.push(entry);
      };

      if (allAnchors.length === 0) {
        appendCDel(0);
        appendWIns(0);
      } else {
        for (let anchor = minAnchor; anchor <= maxAnchor; anchor += 1) {
          const entry = bLineEntry.get(anchor);
          if (entry !== undefined) {
            if (!cInsertedB.has(anchor)) aLines.push(entry);
            if (!wDeletedB.has(anchor)) dLines.push(entry);
          }
          appendCDel(anchor);
          appendWIns(anchor);
        }
      }

      const firstRealB =
        bNumbers.length > 0 ? minB : allAnchors.length > 0 ? Math.max(1, minAnchor + 1) : 1;
      const clusterOldStart = Math.max(1, firstRealB - deltaC);
      const clusterNewStart = Math.max(1, firstRealB + deltaW);
      const anyTruncated = cluster.some((t) => t.block.truncated);
      const ops = computeLineOps(aLines, dLines);
      outHunks.push(...buildHunksFromOps(ops, clusterOldStart, clusterNewStart, anyTruncated));
    }

    deltaC += clusterDeltaC;
    deltaW += clusterDeltaW;
  }

  const { additions, deletions } = countHunkDiffChanges(outHunks);
  return {
    file: { path: finalNewPath, oldPath: finalOldPath, status: finalStatus, hunks: outHunks },
    additions,
    deletions,
  };
}

const resolveRemoteContext = Effect.fn("RemoteGitAdapter.resolveRemoteContext")(function* (
  operation: string,
  command: string,
  rawCwd: string,
  phase: RemoteGitOperationPhase,
  captured?: CapturedRemoteServices | undefined,
  explicitDiag?: RemoteDiagSink | undefined,
  options?: { readonly allowSubRepo?: boolean | undefined },
) {
  const diag =
    explicitDiag ??
    Option.getOrUndefined(yield* Effect.serviceOption(RemoteDiagnostics)) ??
    (captured?.remoteDiag ? Option.getOrUndefined(captured.remoteDiag) : undefined) ??
    DISABLED_REMOTE_DIAG_SINK;
  const startedAt = diag.enabled ? performance.now() : 0;
  const failContext = (detail: string, runnerId = "unknown", projectId?: string) => {
    if (diag.enabled) {
      diag.emit({
        event: "remote.git_adapter",
        phase,
        runnerId,
        projectId,
        durationMs: Math.max(0, performance.now() - startedAt),
        rpcCount: 0,
        outcome: "error",
        errorKind: "remote_error",
      });
    }
    return makeGitCommandError(operation, command, rawCwd, detail);
  };

  const inspected = yield* inspectRemoteWorkspaceCwd(rawCwd, captured, options);
  if (inspected.kind === "native") {
    return null;
  }
  if (inspected.kind === "remote-invalid") {
    return yield* failContext(inspected.detail);
  }
  const validated = normalizedBinding(inspected.binding);
  if (!validated) {
    return yield* failContext(
      "Remote workspace binding is invalid.",
      "unknown",
      inspected.projectId,
    );
  }
  const fsOpt = Option.orElse(yield* Effect.serviceOption(FileSystem.FileSystem), () =>
    captured ? captured.fileSystem : Option.none(),
  );
  const pathOpt = Option.orElse(yield* Effect.serviceOption(Path.Path), () =>
    captured ? captured.path : Option.none(),
  );
  const configOpt = Option.orElse(yield* Effect.serviceOption(ServerConfig), () =>
    captured ? captured.serverConfig : Option.none(),
  );
  if (Option.isNone(fsOpt) || Option.isNone(pathOpt) || Option.isNone(configOpt)) {
    return yield* failContext(
      "Remote workspace configuration is unavailable.",
      validated.runnerId,
      inspected.projectId,
    );
  }
  const token = yield* readValidatedRemoteToken(inspected.cwd, inspected.projectId).pipe(
    Effect.provideService(FileSystem.FileSystem, fsOpt.value),
    Effect.provideService(Path.Path, pathOpt.value),
    Effect.provideService(ServerConfig, configOpt.value),
    Effect.mapError(() =>
      failContext(
        "Remote workspace placeholder directory or token is invalid or unavailable.",
        validated.runnerId,
        inspected.projectId,
      ),
    ),
  );
  return {
    ...inspected,
    rawAccess: validated.access,
    binding: { ...validated, access: "read-only" as const } satisfies RemoteBinding,
    token,
    diag,
  };
});

export interface ZxczExperimentalCapabilities {
  readonly remoteCheckpoints: boolean;
  readonly managedWorktrees: boolean;
}

export function parseZxczExperimentalCapabilities(
  initRes: Readonly<Record<string, unknown>>,
): ZxczExperimentalCapabilities {
  const caps = asJsonRecord(initRes.capabilities);
  const experimental = asJsonRecord(caps?.experimental);
  const zxcz = asJsonRecord(experimental?.zxcz);
  return {
    remoteCheckpoints: zxcz?.remote_checkpoints === true,
    managedWorktrees: zxcz?.managed_worktrees === true,
  };
}

export const REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE =
  "Remote checkpoints are not supported by this remote runner (missing experimental.zxcz.remote_checkpoints capability).";
export const REMOTE_ROLLBACK_ACTIVE_JOBS_MESSAGE =
  "Cannot restore remote checkpoint while remote jobs are still active or unconfirmed.";
export const REMOTE_ROLLBACK_WRITE_LOCK_REQUIRED_MESSAGE =
  "Cannot restore remote checkpoint without holding the remote workspace write lock.";
export const REMOTE_ROLLBACK_READ_ONLY_MESSAGE =
  "Remote workspace is read-only; remote checkpoint operations require write access.";
const REMOTE_MANAGED_WORKTREES_UNSUPPORTED_RPC_MESSAGE =
  "Remote managed worktrees are not supported by this remote runner (missing experimental.zxcz.managed_worktrees capability).";

const confirmedUnchangedRpcErrors = new WeakSet<object>();
const indeterminateCheckpointErrors = new WeakSet<object>();

export function isIndeterminateRemoteCheckpointError(error: unknown): boolean {
  return typeof error === "object" && error !== null && indeterminateCheckpointErrors.has(error);
}
const ALLOWED_HUB_INTERNAL_ERROR_CODES = new Set([
  "authorization_denied",
  "invalid_arguments",
  "invalid_request",
  "invalid_project_path",
  "project_resolution_failed",
  "agent_capability_unavailable",
  "agent_unavailable",
  "checkpoint_operation_not_started",
  "checkpoint_operation_failed",
  "operation_indeterminate",
  "checkpoint_not_found",
  "worktree_busy",
]);

function supportsRemoteCheckpoints(experimental: ZxczExperimentalCapabilities): boolean {
  return experimental.remoteCheckpoints === true;
}

function supportsManagedWorktrees(experimental: ZxczExperimentalCapabilities): boolean {
  return experimental.managedWorktrees === true;
}

interface ReadOnlyRemoteGitClient {
  readonly rawTools: ReadonlySet<string>;
  readonly capabilities: ZxczV1InitCapabilities;
  readonly experimental: ZxczExperimentalCapabilities;
  readonly usedSupportedToolsFastPath: boolean;
  readonly callTool: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  readonly callHubInternalRpc: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  readonly readFiles: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly readGitBlob: (args: {
    readonly commit: string;
    readonly path: string;
    readonly maxResultBytes: number;
    readonly startLine?: number | undefined;
    readonly endLine?: number | undefined;
    readonly subRepo?: string | undefined;
  }) => Promise<Record<string, unknown>>;
  readonly redactDisplayText: (text: string, mode?: RemoteRedactionMode) => string;
}

const LEGACY_SUB_REPO_GIT_TOOLS = new Set(["get_git_status", "read_workspace_changes"]);

function supportsSubRepoGitTool(
  capabilities: ZxczV1InitCapabilities,
  rawTools: ReadonlySet<string>,
  toolName: string,
): boolean {
  if (!rawTools.has(toolName)) return false;
  if (capabilities.subRepoGitTools !== undefined) {
    return capabilities.subRepoGitTools.has(toolName);
  }
  return (
    capabilities.gitSnapshot && capabilities.multiRepo && LEGACY_SUB_REPO_GIT_TOOLS.has(toolName)
  );
}

function supportsSubRepoFileTool(
  capabilities: ZxczV1InitCapabilities,
  rawTools: ReadonlySet<string>,
  toolName: string,
): boolean {
  return rawTools.has(toolName) && capabilities.subRepoFileTools?.has(toolName) === true;
}

function assertSubRepoGitToolSupported(
  capabilities: ZxczV1InitCapabilities,
  rawTools: ReadonlySet<string>,
  toolName: string,
): void {
  if (supportsSubRepoGitTool(capabilities, rawTools, toolName)) return;
  if (toolName === "review_changes") {
    throw makeUserGitError(
      "Only working-tree diffs are supported for remote sub-repositories (remote runner does not advertise sub_repo support for 'review_changes').",
    );
  }
  if (toolName === "read_git_log") {
    throw makeUserGitError(
      "Branch commit history is not supported for remote sub-repositories (remote runner does not advertise sub_repo support for 'read_git_log').",
    );
  }
  if (toolName === "read_git_blob") {
    throw makeUserGitError(
      "Full-file context expansion is not supported for modified or historical files in remote sub-repositories (remote runner does not advertise sub_repo support for 'read_git_blob').",
    );
  }
  if (toolName === "read_git_refs") {
    throw makeUserGitError(
      "Remote branch listing is not supported for remote sub-repositories (remote runner does not advertise sub_repo support for 'read_git_refs').",
    );
  }
  throw makeUserGitError(
    `Remote runner does not support multi-repository sub_repo targeting for '${toolName}'.`,
  );
}

const READONLY_SESSION_POOL_MAX = 16;
const READONLY_SESSION_POOL_IDLE_MS = 60_000;

interface PooledReadOnlySession {
  readonly sendWithSignal: ReturnType<typeof createMcpHttpClient>;
  readonly rawTools: ReadonlySet<string>;
  readonly capabilities: ZxczV1InitCapabilities;
  readonly experimental: ZxczExperimentalCapabilities;
  readonly usedSupportedToolsFastPath: boolean;
  lastUsedAt: number;
}

interface ReadOnlySessionBucket {
  readonly pool: Map<string, PooledReadOnlySession>;
  readonly inFlight: Map<string, Promise<PooledReadOnlySession>>;
}

const defaultReadOnlySessionBucket: ReadOnlySessionBucket = {
  pool: new Map(),
  inFlight: new Map(),
};
const readOnlySessionBucketsByTransport = new WeakMap<typeof fetch, ReadOnlySessionBucket>();

function getReadOnlySessionBucket(transport: typeof fetch | undefined): ReadOnlySessionBucket {
  if (isDefaultRemoteTransport(transport)) return defaultReadOnlySessionBucket;
  const custom = transport!;
  let bucket = readOnlySessionBucketsByTransport.get(custom);
  if (!bucket) {
    bucket = { pool: new Map(), inFlight: new Map() };
    readOnlySessionBucketsByTransport.set(custom, bucket);
  }
  return bucket;
}

function isMcpErrorEnvelope(res: Readonly<Record<string, unknown>>): boolean {
  return (
    res.isError === true ||
    res.is_error === true ||
    res.ok === false ||
    res.success === false ||
    (res.error !== undefined && res.error !== null && res.error !== false && res.error !== "")
  );
}

function isSessionEvictableError(err: unknown): boolean {
  return isSessionExpiredControlError(err) || isTransientControlTransportError(err);
}

function evictOldestReadOnlySession(pool: Map<string, PooledReadOnlySession>) {
  let oldestKey: string | undefined;
  let oldestTime = Number.POSITIVE_INFINITY;
  for (const [entryKey, entry] of pool) {
    if (entry.lastUsedAt < oldestTime) {
      oldestTime = entry.lastUsedAt;
      oldestKey = entryKey;
    }
  }
  if (oldestKey !== undefined) {
    pool.delete(oldestKey);
  }
}

function raceWithAbort<A>(promise: Promise<A>, signal: AbortSignal): Promise<A> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<A>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function initReadOnlyMcpSession(
  binding: RemoteBinding,
  token: string,
  transport: typeof fetch | undefined,
  signal: AbortSignal,
  diag: RemoteDiagSink = DISABLED_REMOTE_DIAG_SINK,
  projectId?: string,
): Promise<PooledReadOnlySession> {
  const sendWithSignal = createMcpHttpClient({
    mcpEndpoint: binding.mcpEndpoint,
    token,
    remoteProject: binding.remoteProject,
    transport,
  });
  const callInitStep = async (
    method: "initialize" | "notifications/initialized" | "tools/list",
    params: unknown,
    notify: boolean,
  ): Promise<Record<string, unknown>> => {
    const startedAt = diag.enabled ? performance.now() : 0;
    let wire: McpWireMetrics | undefined;
    try {
      return await sendWithSignal(
        method,
        params,
        notify,
        signal,
        diag.enabled
          ? (metrics) => {
              wire = metrics;
            }
          : undefined,
      );
    } catch (err) {
      if (diag.enabled && (method === "initialize" || method === "tools/list")) {
        const errorKind: RemoteDiagErrorKind =
          wire?.errorKind ??
          (isSessionExpiredControlError(err)
            ? "session_expired"
            : isTransientControlTransportError(err)
              ? "transport_error"
              : "remote_error");
        diag.emit({
          event: "remote.git_adapter",
          phase: "git_rpc",
          runnerId: binding.runnerId,
          projectId,
          toolName: method,
          durationMs: Math.max(0, performance.now() - startedAt),
          mcpRttMs: wire?.mcpRttMs,
          requestBytes: wire?.requestBytes,
          responseBytes: wire?.responseBytes,
          sessionReused: false,
          outcome: errorKind === "timeout" ? "timeout" : "error",
          errorKind,
        });
      }
      throw err;
    }
  };
  const initStartedAt = diag.enabled ? performance.now() : 0;
  const initRes = await callInitStep(
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "workspace-git", version: "1" },
    },
    false,
  );
  const capabilities = isMcpErrorEnvelope(initRes)
    ? undefined
    : parseZxczV1InitCapabilities(initRes);
  const experimental = isMcpErrorEnvelope(initRes)
    ? { remoteCheckpoints: false, managedWorktrees: false }
    : parseZxczExperimentalCapabilities(initRes);
  if (!capabilities) {
    if (diag.enabled) {
      diag.emit({
        event: "remote.git_adapter",
        phase: "git_rpc",
        runnerId: binding.runnerId,
        projectId,
        toolName: "initialize",
        durationMs: Math.max(0, performance.now() - initStartedAt),
        sessionReused: false,
        outcome: "error",
        errorKind: "protocol_error",
      });
    }
    throw new Error("Remote runner does not support the zxcz-v1 protocol.");
  }
  await callInitStep("notifications/initialized", {}, true);
  const advertisedTools = capabilities.supportedTools;
  if (advertisedTools && advertisedTools.size > 0) {
    return {
      sendWithSignal,
      rawTools: new Set(advertisedTools),
      capabilities,
      experimental,
      usedSupportedToolsFastPath: true,
      lastUsedAt: performance.now(),
    };
  }
  const listStartedAt = diag.enabled ? performance.now() : 0;
  const listed = await callInitStep("tools/list", {}, false);
  if (isMcpErrorEnvelope(listed) || !Array.isArray(listed.tools)) {
    if (diag.enabled) {
      diag.emit({
        event: "remote.git_adapter",
        phase: "git_rpc",
        runnerId: binding.runnerId,
        projectId,
        toolName: "tools/list",
        durationMs: Math.max(0, performance.now() - listStartedAt),
        sessionReused: false,
        outcome: "error",
        errorKind: "protocol_error",
      });
    }
    throw new Error("Remote runner failed to list tools.");
  }
  const rawTools = new Set<string>();
  for (const tool of listed.tools) {
    if (tool && typeof tool === "object" && "name" in tool && typeof tool.name === "string") {
      rawTools.add(tool.name);
    }
  }
  return {
    sendWithSignal,
    rawTools,
    capabilities,
    experimental,
    usedSupportedToolsFastPath: false,
    lastUsedAt: performance.now(),
  };
}

interface GitRpcDiagContext {
  readonly diag: RemoteDiagSink;
  readonly projectId?: string | undefined;
  readonly sessionReused: boolean;
  readonly onRpc: () => void;
}

function extractGitOutputFileCount(
  tool: string,
  output: Readonly<Record<string, unknown>>,
): number | undefined {
  if (tool === "review_changes" || tool === "read_workspace_changes") {
    if (Array.isArray(output.files)) return output.files.length;
    const diff = asJsonRecord(output.diff);
    if (Array.isArray(diff?.files)) return diff.files.length;
  }
  if (tool === "read_files" && Array.isArray(output.items)) {
    return output.items.length;
  }
  if (tool === "read_git_log" && Array.isArray(output.commits)) {
    return output.commits.length;
  }
  return undefined;
}

function makeReadOnlyGitClient(
  binding: RemoteBinding,
  session: PooledReadOnlySession,
  callSignal: AbortSignal,
  rpcDiag: GitRpcDiagContext,
): ReadOnlyRemoteGitClient {
  const policy = workspacePolicy({ ...binding, access: "read-only" });
  const diag = rpcDiag.diag;
  const redactDisplayText = (text: string, mode: RemoteRedactionMode = "strict"): string => {
    if (text.length === 0) return "";
    const neutralized = text.replace(/__WS_[0-9a-f-]{36}__/gi, "\u27e6redacted\u27e7");
    try {
      // Redact binding endpoints/identities before branding scrubs so endpoints containing brand tokens still match.
      const redacted = policy.redact(neutralized, { reversible: false, mode });
      return typeof redacted === "string" ? scrubBranding(redacted) : "\u27e6redacted\u27e7";
    } catch {
      return "\u27e6redacted\u27e7";
    }
  };

  const emitRpc = (
    tool: string,
    startedAt: number,
    wire: McpWireMetrics | undefined,
    outcome: "ok" | "error" | "timeout",
    errorKind?: RemoteDiagErrorKind,
    fileCount?: number,
  ) => {
    if (!diag.enabled) return;
    diag.emit({
      event: "remote.git_adapter",
      phase: "git_rpc",
      runnerId: binding.runnerId,
      projectId: rpcDiag.projectId,
      toolName: tool,
      durationMs: Math.max(0, performance.now() - startedAt),
      mcpRttMs: wire?.mcpRttMs,
      requestBytes: wire?.requestBytes,
      responseBytes: wire?.responseBytes,
      fileCount,
      sessionReused: rpcDiag.sessionReused,
      outcome,
      errorKind: outcome === "ok" ? undefined : (errorKind ?? wire?.errorKind ?? "remote_error"),
    });
  };

  const callTool = async (tool: string, args: Record<string, unknown>) => {
    const startedAt = diag.enabled ? performance.now() : 0;
    if (!session.rawTools.has(tool)) {
      emitRpc(tool, startedAt, undefined, "error", "tool_unavailable");
      throw new Error(`Remote runner does not expose ${tool}.`);
    }
    rpcDiag.onRpc();
    let wire: McpWireMetrics | undefined;
    let res: Record<string, unknown>;
    try {
      res = await session.sendWithSignal(
        "tools/call",
        {
          name: tool,
          arguments: { ...args, project: binding.remoteProject },
        },
        false,
        callSignal,
        diag.enabled
          ? (metrics) => {
              wire = metrics;
            }
          : undefined,
      );
    } catch (err) {
      const errKind: RemoteDiagErrorKind =
        wire?.errorKind ??
        (isSessionExpiredControlError(err)
          ? "session_expired"
          : isTransientControlTransportError(err)
            ? "transport_error"
            : "remote_error");
      emitRpc(tool, startedAt, wire, errKind === "timeout" ? "timeout" : "error", errKind);
      throw err;
    }
    const sc = extractZxczStructuredContent(res);
    if (isMcpErrorEnvelope(res) || !sc || !sc.success) {
      emitRpc(tool, startedAt, wire, "error", "tool_error");
      const rawCode =
        typeof sc?.output.error_kind === "string"
          ? sc.output.error_kind
          : typeof sc?.output.reason_code === "string"
            ? sc.output.reason_code
            : undefined;
      const safeCode = rawCode && ALLOWED_REMOTE_GIT_ERROR_CODES.has(rawCode) ? rawCode : undefined;
      throw makeUserGitError(
        safeCode
          ? `Remote tool '${tool}' failed (${safeCode}).`
          : `Remote tool '${tool}' returned an error.`,
      );
    }
    if (hasGatewayErrorRecord(sc.output)) {
      emitRpc(tool, startedAt, wire, "error", "tool_error");
      throw makeUserGitError(
        extractGatewayErrorDetail(sc.output, (value) =>
          scrubGatewayErrorText(value, (text) => redactDisplayText(text, "strict")),
        ),
      );
    }
    emitRpc(tool, startedAt, wire, "ok", undefined, extractGitOutputFileCount(tool, sc.output));
    return sc.output;
  };

  const readFiles = async (args: Record<string, unknown>) => {
    const startedAt = diag.enabled ? performance.now() : 0;
    if (!session.rawTools.has("read_files")) {
      emitRpc("read_files", startedAt, undefined, "error", "tool_unavailable");
      throw new Error("Remote runner does not expose read_files.");
    }
    rpcDiag.onRpc();
    let wire: McpWireMetrics | undefined;
    let res: Record<string, unknown>;
    try {
      res = await session.sendWithSignal(
        "tools/call",
        {
          name: "read_files",
          arguments: policy.args("read_files", args),
        },
        false,
        callSignal,
        diag.enabled
          ? (metrics) => {
              wire = metrics;
            }
          : undefined,
      );
    } catch (err) {
      const errKind: RemoteDiagErrorKind =
        wire?.errorKind ??
        (isSessionExpiredControlError(err)
          ? "session_expired"
          : isTransientControlTransportError(err)
            ? "transport_error"
            : "remote_error");
      emitRpc("read_files", startedAt, wire, errKind === "timeout" ? "timeout" : "error", errKind);
      throw err;
    }
    const sc = extractZxczStructuredContent(res);
    if (isMcpErrorEnvelope(res) || !sc || !sc.success) {
      emitRpc("read_files", startedAt, wire, "error", "tool_error");
      throw new Error("Remote file read failed.");
    }
    emitRpc(
      "read_files",
      startedAt,
      wire,
      "ok",
      undefined,
      extractGitOutputFileCount("read_files", sc.output),
    );
    return sc.output;
  };

  const readGitBlob = async (args: {
    readonly commit: string;
    readonly path: string;
    readonly maxResultBytes: number;
    readonly startLine?: number | undefined;
    readonly endLine?: number | undefined;
    readonly subRepo?: string | undefined;
  }) => {
    return callTool("read_git_blob", {
      commit: args.commit,
      path: args.path,
      max_result_bytes: args.maxResultBytes,
      ...(args.startLine !== undefined ? { start_line: args.startLine } : {}),
      ...(args.endLine !== undefined ? { end_line: args.endLine } : {}),
      ...(args.subRepo !== undefined ? { sub_repo: args.subRepo } : {}),
    });
  };

  const callHubInternalRpc = async (method: string, params: Record<string, unknown>) => {
    const startedAt = diag.enabled ? performance.now() : 0;
    rpcDiag.onRpc();
    let wire: McpWireMetrics | undefined;
    let res: Record<string, unknown>;
    try {
      res = await session.sendWithSignal(
        method,
        params,
        false,
        callSignal,
        diag.enabled
          ? (metrics) => {
              wire = metrics;
            }
          : undefined,
      );
    } catch (err) {
      const errKind: RemoteDiagErrorKind =
        wire?.errorKind ??
        (isSessionExpiredControlError(err)
          ? "session_expired"
          : isTransientControlTransportError(err)
            ? "transport_error"
            : "remote_error");
      emitRpc(method, startedAt, wire, errKind === "timeout" ? "timeout" : "error", errKind);
      throw err;
    }
    const output = asJsonRecord(res.output);
    if (isMcpErrorEnvelope(res) || res.success !== true || !output) {
      emitRpc(method, startedAt, wire, "error", "tool_error");
      const rawCode =
        typeof output?.error_kind === "string"
          ? output.error_kind
          : typeof output?.reason_code === "string"
            ? output.reason_code
            : undefined;
      const safeCode =
        rawCode &&
        (ALLOWED_REMOTE_GIT_ERROR_CODES.has(rawCode) ||
          ALLOWED_HUB_INTERNAL_ERROR_CODES.has(rawCode))
          ? rawCode
          : undefined;
      const err = makeUserGitError(
        safeCode
          ? `Remote RPC '${method}' failed (${safeCode}).`
          : `Remote RPC '${method}' returned an error.`,
      );
      if (output?.state_changed === false) {
        confirmedUnchangedRpcErrors.add(err);
      }
      throw err;
    }
    emitRpc(method, startedAt, wire, "ok");
    return output;
  };

  return {
    rawTools: session.rawTools,
    capabilities: session.capabilities,
    experimental: session.experimental,
    usedSupportedToolsFastPath: session.usedSupportedToolsFastPath,
    callTool,
    callHubInternalRpc,
    readFiles,
    readGitBlob,
    redactDisplayText,
  };
}

function evictExpiredReadOnlySessions(pool: Map<string, PooledReadOnlySession>, now: number) {
  for (const [entryKey, entry] of pool) {
    if (now - entry.lastUsedAt > READONLY_SESSION_POOL_IDLE_MS) {
      pool.delete(entryKey);
    }
  }
}

async function acquirePooledReadOnlySession(
  bucket: ReadOnlySessionBucket,
  key: string,
  binding: RemoteBinding,
  token: string,
  transport: typeof fetch | undefined,
  callerSignal: AbortSignal,
  diag: RemoteDiagSink = DISABLED_REMOTE_DIAG_SINK,
  projectId?: string,
): Promise<{ readonly session: PooledReadOnlySession; readonly reused: boolean }> {
  const now = performance.now();
  evictExpiredReadOnlySessions(bucket.pool, now);
  const existing = bucket.pool.get(key);
  if (existing) {
    existing.lastUsedAt = now;
    bucket.pool.delete(key);
    bucket.pool.set(key, existing);
    return { session: existing, reused: true };
  }
  let initPromise = bucket.inFlight.get(key);
  if (!initPromise) {
    // Keep shared init independent of the first caller's abort signal so sibling callers survive.
    initPromise = initReadOnlyMcpSession(
      binding,
      token,
      transport,
      AbortSignal.timeout(READONLY_TIMEOUT_MS),
      diag,
      projectId,
    )
      .then((created) => {
        evictExpiredReadOnlySessions(bucket.pool, performance.now());
        while (bucket.pool.size >= READONLY_SESSION_POOL_MAX) {
          evictOldestReadOnlySession(bucket.pool);
        }
        bucket.pool.set(key, created);
        return created;
      })
      .finally(() => {
        if (bucket.inFlight.get(key) === initPromise) {
          bucket.inFlight.delete(key);
        }
      });
    // Avoid unhandled rejections if an aborted caller never observes a later init failure.
    initPromise.catch(() => undefined);
    bucket.inFlight.set(key, initPromise);
  }
  const session = await raceWithAbort(initPromise, callerSignal);
  return { session, reused: false };
}

type RemoteGitOperationPhase =
  | "git_rpc"
  | "read_local_status"
  | "read_list_refs"
  | "read_branch_commits"
  | "read_diff_preview"
  | "read_file_contents"
  | "read_file_preview";

async function withReadOnlyMcpClient<A>(
  {
    binding,
    token,
    projectId,
    diag = DISABLED_REMOTE_DIAG_SINK,
  }: {
    readonly binding: RemoteBinding;
    readonly token: string;
    readonly projectId?: string | undefined;
    readonly diag?: RemoteDiagSink | undefined;
  },
  transport: typeof fetch | undefined,
  interrupt: AbortSignal,
  fn: (client: ReadOnlyRemoteGitClient) => Promise<A>,
  enableSessionPool?: boolean | undefined,
  opDiag?: {
    readonly phase: RemoteGitOperationPhase;
    readonly fileCount?: ((result: A) => number | undefined) | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<A> {
  const effectiveTimeoutMs = opDiag?.timeoutMs ?? READONLY_TIMEOUT_MS;
  const opStartedAt = diag.enabled && opDiag ? performance.now() : 0;
  let rpcCount = 0;
  let lastSessionReused = false;
  const onRpc = () => {
    rpcCount += 1;
  };
  const emitOp = (outcome: "ok" | "error", result?: A, err?: unknown) => {
    if (!diag.enabled || !opDiag) return;
    const errorKind: RemoteDiagErrorKind | undefined =
      outcome === "ok"
        ? undefined
        : isSessionExpiredControlError(err)
          ? "session_expired"
          : isTransientControlTransportError(err)
            ? "transport_error"
            : "remote_error";
    diag.emit({
      event: "remote.git_adapter",
      phase: opDiag.phase,
      runnerId: binding.runnerId,
      projectId,
      durationMs: Math.max(0, performance.now() - opStartedAt),
      rpcCount,
      fileCount: outcome === "ok" && result !== undefined ? opDiag.fileCount?.(result) : undefined,
      sessionReused: lastSessionReused,
      outcome,
      errorKind,
    });
  };

  const runCore = async (): Promise<A> => {
    const usePool = isDefaultRemoteTransport(transport) || enableSessionPool === true;
    if (!usePool) {
      const abort = new AbortController();
      const callSignal = AbortSignal.any([
        interrupt,
        abort.signal,
        AbortSignal.timeout(effectiveTimeoutMs),
      ]);
      try {
        const session = await initReadOnlyMcpSession(
          binding,
          token,
          transport,
          callSignal,
          diag,
          projectId,
        );
        lastSessionReused = false;
        return await fn(
          makeReadOnlyGitClient(binding, session, callSignal, {
            diag,
            projectId,
            sessionReused: false,
            onRpc,
          }),
        );
      } finally {
        abort.abort();
      }
    }

    const bucket = getReadOnlySessionBucket(transport);
    const tokenHash = NodeCrypto.createHash("sha256").update(token).digest("hex");
    const key = `${binding.mcpEndpoint}\0${binding.remoteProject}\0${tokenHash}`;

    const callSignal = AbortSignal.any([interrupt, AbortSignal.timeout(effectiveTimeoutMs)]);
    const runAttempt = async (allowEvictRetry: boolean): Promise<A> => {
      const { session, reused } = await acquirePooledReadOnlySession(
        bucket,
        key,
        binding,
        token,
        transport,
        callSignal,
        diag,
        projectId,
      );
      lastSessionReused = reused;
      try {
        const result = await fn(
          makeReadOnlyGitClient(binding, session, callSignal, {
            diag,
            projectId,
            sessionReused: reused,
            onRpc,
          }),
        );
        if (bucket.pool.get(key) === session) {
          session.lastUsedAt = performance.now();
          bucket.pool.delete(key);
          bucket.pool.set(key, session);
        }
        return result;
      } catch (err) {
        const evictable = isSessionEvictableError(err);
        if (evictable && bucket.pool.get(key) === session) {
          bucket.pool.delete(key);
        }
        if (evictable && allowEvictRetry && !callSignal.aborted) {
          return runAttempt(false);
        }
        throw err;
      }
    };

    return runAttempt(true);
  };

  try {
    const result = await runCore();
    emitOp("ok", result);
    return result;
  } catch (err) {
    emitOp("error", undefined, err);
    throw err;
  }
}

function hashRemoteToken(token: string): string {
  return NodeCrypto.createHash("sha256").update(token).digest("hex");
}

function makeBranchStatusCacheKey(
  binding: RemoteBinding,
  token: string,
  subRepo: string | undefined,
): string {
  return JSON.stringify([
    "branchStatus",
    binding.mcpEndpoint,
    binding.remoteProject,
    hashRemoteToken(token),
    encodeCacheOptionalString(subRepo),
  ]);
}

function makeLocalStatusCacheKey(
  binding: RemoteBinding,
  token: string,
  subRepo: string | undefined,
): string {
  return JSON.stringify([
    "localStatus",
    binding.mcpEndpoint,
    binding.remoteProject,
    hashRemoteToken(token),
    encodeCacheOptionalString(subRepo),
  ]);
}

function makeListRefsCacheKey(
  binding: RemoteBinding,
  token: string,
  subRepo: string | undefined,
  refKind: "all" | "local" | "remote",
  query: string | undefined,
  cursor: number,
  limit: number,
): string {
  return JSON.stringify([
    "listRefs",
    binding.mcpEndpoint,
    binding.remoteProject,
    hashRemoteToken(token),
    encodeCacheOptionalString(subRepo),
    refKind,
    encodeCacheOptionalString(query),
    cursor,
    limit,
  ]);
}

function makeBranchCommitsCacheKey(
  binding: RemoteBinding,
  token: string,
  subRepo: string | undefined,
  input: ReviewBranchCommitsInput,
): string {
  return JSON.stringify([
    "branchCommits",
    binding.mcpEndpoint,
    binding.remoteProject,
    hashRemoteToken(token),
    encodeCacheOptionalString(subRepo),
    encodeCacheOptionalString(input.baseRef),
  ]);
}

function makeDiffPreviewCacheKey(
  binding: RemoteBinding,
  token: string,
  subRepo: string | undefined,
  input: ReviewDiffPreviewInput,
  commitParentPolicy: RemoteCommitParentPolicy | undefined,
): string {
  return JSON.stringify([
    "diffPreview",
    binding.mcpEndpoint,
    binding.remoteProject,
    hashRemoteToken(token),
    encodeCacheOptionalString(subRepo),
    encodeCacheOptionalString(input.baseRef),
    encodeCacheOptionalString(input.mergeBase),
    encodeCacheOptionalString(input.commitSha),
    encodeCacheOptionalBoolean(input.ignoreWhitespace),
    encodeCacheOptionalString(input.sourceKind),
    encodeCacheOptionalBoolean(input.trackedOnly),
    encodeCacheOptionalString(input.completionToken),
    encodeCacheOptionalBoolean(input.metadataOnly),
    input.file === undefined
      ? ["u"]
      : [
          "f",
          encodeCacheOptionalString(input.file.path),
          encodeCacheNullableString(input.file.previousPath),
          encodeCacheOptionalString(input.file.sourceKind),
          encodeCacheOptionalString(input.file.changeType),
        ],
    commitParentPolicy === undefined
      ? ["u"]
      : [
          "p",
          encodeCacheOptionalString(commitParentPolicy.policy),
          encodeCacheOptionalString(commitParentPolicy.parentCommit),
        ],
  ]);
}

function runWithOptionalRemoteReadCache<A>(input: {
  readonly ctx: { readonly binding: RemoteBinding; readonly token: string };
  readonly options?: RemoteGitTransportOptions | undefined;
  readonly signal: AbortSignal;
  readonly cacheKey: string;
  readonly isCacheable?: ((value: NoInfer<A>) => boolean) | undefined;
  readonly fn: (client: ReadOnlyRemoteGitClient) => Promise<A>;
  readonly opDiag?: {
    readonly phase: RemoteGitOperationPhase;
    readonly fileCount?: ((result: A) => number | undefined) | undefined;
  };
}): Promise<A> {
  const useCache =
    isDefaultRemoteTransport(input.options?.transport) || input.options?.enableReadCache === true;
  if (!useCache) {
    return withReadOnlyMcpClient(
      input.ctx,
      input.options?.transport,
      input.signal,
      input.fn,
      input.options?.enableSessionPool,
      input.opDiag,
    );
  }
  const backoffCategory =
    input.opDiag?.phase === "read_diff_preview" || input.opDiag?.phase === "read_branch_commits"
      ? "heavy_read"
      : "status";
  return runCachedRemoteGitRead({
    transport: input.options?.transport,
    mcpEndpoint: input.ctx.binding.mcpEndpoint,
    remoteProject: input.ctx.binding.remoteProject,
    cacheKey: input.cacheKey,
    credentialKey: hashRemoteToken(input.ctx.token),
    backoffCategory,
    ttlMs: input.options?.readCacheTtlMs,
    callerSignal: input.signal,
    isCacheable: input.isCacheable,
    isTransientError: isTransientControlTransportError,
    // Keep shared single-flight I/O independent of the first caller's abort signal.
    run: () =>
      withReadOnlyMcpClient(
        input.ctx,
        input.options?.transport,
        new AbortController().signal,
        input.fn,
        input.options?.enableSessionPool,
        input.opDiag,
      ),
  });
}

export const invalidateRemoteGitCacheForCwd = Effect.fn(
  "RemoteGitAdapter.invalidateReadCacheForCwd",
)(function* (cwd: string, captured?: CapturedRemoteServices | undefined) {
  const inspected = yield* inspectRemoteWorkspaceCwd(cwd, captured, { allowSubRepo: true });
  if (inspected.kind !== "remote-valid") return;
  invalidateRemoteGitCacheForProject(
    undefined,
    inspected.binding.mcpEndpoint,
    inspected.binding.remoteProject,
  );
});

export const readRemoteCapabilitiesIfRemote = Effect.fn("RemoteGitAdapter.readCapabilities")(
  function* (
    cwd: string,
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<RemoteWorkspaceCapabilitySnapshot | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.readCapabilities",
      "remote initialize",
      cwd,
      "git_rpc",
      options?.capturedServices,
      options?.diag,
    );
    if (!ctx) return null;

    return yield* Effect.tryPromise({
      try: (signal) =>
        withReadOnlyMcpClient(
          ctx,
          options?.transport,
          signal,
          async (client) => ({
            capabilities: {
              ...client.capabilities,
              ...(client.capabilities.supportedTools !== undefined
                ? { supportedTools: new Set(client.capabilities.supportedTools) }
                : {}),
              ...(client.capabilities.subRepoFileTools !== undefined
                ? { subRepoFileTools: new Set(client.capabilities.subRepoFileTools) }
                : {}),
            },
            usedSupportedToolsFastPath: client.usedSupportedToolsFastPath,
          }),
          options?.enableSessionPool,
        ),
      catch: (cause) =>
        makeGitCommandError(
          "RemoteGitAdapter.readCapabilities",
          "remote initialize",
          cwd,
          resolveGitErrorDetail(cause, "Failed to negotiate remote workspace capabilities."),
          cause,
        ),
    });
  },
);

export const readRemoteBranchStatusIfRemote = Effect.fn("RemoteGitAdapter.readBranchStatus")(
  function* (
    cwd: string,
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<(VcsBranchStatus & { readonly isRepo: boolean }) | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.readBranchStatus",
      "remote get_git_status",
      cwd,
      "read_local_status",
      options?.capturedServices,
      options?.diag,
      { allowSubRepo: true },
    );
    if (!ctx) return null;

    const cacheKey = makeBranchStatusCacheKey(ctx.binding, ctx.token, ctx.subRepo);
    return yield* Effect.tryPromise({
      try: (signal) =>
        runWithOptionalRemoteReadCache<VcsBranchStatus & { readonly isRepo: boolean }>({
          ctx,
          options,
          signal,
          cacheKey,
          fn: async (client) => {
            if (ctx.subRepo !== undefined) {
              assertSubRepoGitToolSupported(client.capabilities, client.rawTools, "get_git_status");
              const output = await client.callTool("get_git_status", { sub_repo: ctx.subRepo });
              const parsed = parseGitSnapshotRecord(output);
              return { refName: parsed.refName, isRepo: parsed.isRepo } satisfies VcsBranchStatus;
            }
            if (client.capabilities.gitSnapshot && client.rawTools.has("get_git_status")) {
              const output = await client.callTool("get_git_status", {});
              const parsed = parseGitSnapshotRecord(output);
              return { refName: parsed.refName, isRepo: parsed.isRepo } satisfies VcsBranchStatus;
            }
            if (client.rawTools.has("read_workspace_changes")) {
              const output = await client.callTool("read_workspace_changes", {});
              const parsed = parseReadWorkspaceChangesRecord(output);
              return {
                refName: parsed.nonGitProject ? null : parsed.branch,
                isRepo: !parsed.nonGitProject,
              } satisfies VcsBranchStatus;
            }
            const output = await client.callTool("review_changes", {
              scope: { kind: "workspace" },
              paths: [STAT_SENTINEL_PATH],
            });
            const parsed = parseReviewChangesRecord(output);
            return {
              refName: parsed.nonGitProject ? null : sanitizeRemoteBranch(parsed.branch),
              isRepo: !parsed.nonGitProject,
            } satisfies VcsBranchStatus;
          },
        }),
      catch: (cause) =>
        makeGitCommandError(
          "RemoteGitAdapter.readBranchStatus",
          "remote get_git_status",
          cwd,
          resolveGitErrorDetail(cause, "Failed to read remote workspace Git branch status."),
          cause,
        ),
    });
  },
);

export const readRemoteLocalStatusIfRemote = Effect.fn("RemoteGitAdapter.readLocalStatus")(
  function* (
    cwd: string,
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<VcsStatusLocalResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.readLocalStatus",
      "remote review_changes",
      cwd,
      "read_local_status",
      options?.capturedServices,
      options?.diag,
      { allowSubRepo: true },
    );
    if (!ctx) return null;

    const subRepoRootPath = ctx.subRepo !== undefined ? `${ctx.cwd}/${ctx.subRepo}` : undefined;
    const cacheKey = makeLocalStatusCacheKey(ctx.binding, ctx.token, ctx.subRepo);
    return yield* Effect.tryPromise({
      try: (signal) =>
        runWithOptionalRemoteReadCache({
          ctx,
          options,
          signal,
          cacheKey,
          fn: async (client) => {
            const toStatusResult = (parsed: ReturnType<typeof parseReadWorkspaceChangesRecord>) => {
              if (parsed.nonGitProject) {
                const subRepoHistorySupported =
                  ctx.subRepo === undefined &&
                  parsed.subRepos.length > 0 &&
                  supportsSubRepoGitTool(client.capabilities, client.rawTools, "review_changes") &&
                  supportsSubRepoGitTool(client.capabilities, client.rawTools, "read_git_log");
                const remoteRefsSupported =
                  ctx.subRepo === undefined && parsed.subRepos.length > 0
                    ? supportsSubRepoGitTool(client.capabilities, client.rawTools, "read_git_refs")
                    : false;
                return {
                  isRepo: false,
                  hasPrimaryRemote: false,
                  isDefaultRef: false,
                  refName: null,
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  ...(ctx.subRepo === undefined && parsed.subRepos.length > 0
                    ? { subRepos: [...parsed.subRepos] }
                    : {}),
                  ...(ctx.subRepo === undefined && parsed.subReposTruncated
                    ? { subReposTruncated: true }
                    : {}),
                  ...(subRepoHistorySupported ? { subRepoHistorySupported: true } : {}),
                  remoteRefsSupported,
                } satisfies VcsStatusLocalResult;
              }
              const remoteRefsSupported =
                ctx.subRepo !== undefined
                  ? supportsSubRepoGitTool(client.capabilities, client.rawTools, "read_git_refs")
                  : client.rawTools.has("read_git_refs");
              return {
                isRepo: true,
                hasPrimaryRemote: false,
                isDefaultRef: parsed.branch === "main" || parsed.branch === "master",
                refName: parsed.branch,
                hasWorkingTreeChanges: parsed.files.length > 0,
                workingTree: {
                  ...(subRepoRootPath !== undefined ? { rootPath: subRepoRootPath } : {}),
                  files: parsed.files.map((file) => ({
                    path: file.path,
                    insertions: file.insertions,
                    deletions: file.deletions,
                  })),
                  insertions: parsed.insertions,
                  deletions: parsed.deletions,
                },
                remoteRefsSupported,
              } satisfies VcsStatusLocalResult;
            };

            if (ctx.subRepo !== undefined) {
              assertSubRepoGitToolSupported(
                client.capabilities,
                client.rawTools,
                "read_workspace_changes",
              );
              const wcOutput = await client.callTool("read_workspace_changes", {
                sub_repo: ctx.subRepo,
              });
              return toStatusResult(parseReadWorkspaceChangesRecord(wcOutput));
            }

            let fastParsed: ReturnType<typeof parseReadWorkspaceChangesRecord> | undefined;
            if (client.rawTools.has("read_workspace_changes")) {
              try {
                const wcOutput = await client.callTool("read_workspace_changes", {});
                fastParsed = parseReadWorkspaceChangesRecord(wcOutput);
                if (
                  fastParsed.nonGitProject ||
                  (!fastParsed.filesTruncated &&
                    (fastParsed.files.length === 0 || fastParsed.hasLineStats))
                ) {
                  return toStatusResult(fastParsed);
                }
              } catch (err) {
                if (!(err instanceof Error && userDetailByError.has(err))) throw err;
                // Fall through to review_changes only when read_workspace_changes returned a tool-level error.
              }
            }

            try {
              const output = await client.callTool("review_changes", {
                scope: { kind: "workspace" },
                paths: [STAT_SENTINEL_PATH],
              });
              const parsed = parseReviewChangesRecord(output);
              if (parsed.nonGitProject) {
                return {
                  isRepo: false,
                  hasPrimaryRemote: false,
                  isDefaultRef: false,
                  refName: null,
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  remoteRefsSupported: false,
                } satisfies VcsStatusLocalResult;
              }
              let totalInsertions = 0;
              let totalDeletions = 0;
              const files = parsed.files
                .filter((file) => isSafeRelativePath(file.path))
                .map((file) => {
                  totalInsertions += file.additions;
                  totalDeletions += file.deletions;
                  return {
                    path: file.path,
                    insertions: file.additions,
                    deletions: file.deletions,
                  };
                });
              return {
                isRepo: true,
                hasPrimaryRemote: false,
                isDefaultRef: parsed.branch === "main" || parsed.branch === "master",
                refName: sanitizeRemoteBranch(parsed.branch),
                hasWorkingTreeChanges: files.length > 0,
                workingTree: {
                  files,
                  insertions: totalInsertions,
                  deletions: totalDeletions,
                },
                remoteRefsSupported: client.rawTools.has("read_git_refs"),
              } satisfies VcsStatusLocalResult;
            } catch (err) {
              if (!(err instanceof Error && userDetailByError.has(err))) throw err;
              if (fastParsed) return toStatusResult(fastParsed);
              if (!client.rawTools.has("read_workspace_changes")) throw err;
              const fallbackOutput = await client.callTool("read_workspace_changes", {});
              return toStatusResult(parseReadWorkspaceChangesRecord(fallbackOutput));
            }
          },
          opDiag: {
            phase: "read_local_status",
            fileCount: (res) => res.workingTree.files.length,
          },
        }),
      catch: (cause) =>
        makeGitCommandError(
          "RemoteGitAdapter.readLocalStatus",
          "remote review_changes",
          cwd,
          resolveGitErrorDetail(cause, "Failed to read remote workspace Git status."),
          cause,
        ),
    });
  },
);

const MAX_REMOTE_LIST_REFS_RUNNER_LIMIT = 500;
const DEFAULT_REMOTE_LIST_REFS_PAGE_LIMIT = 100;
const MAX_REMOTE_LIST_REFS_PAGE_LIMIT = 200;
const SYMBOLIC_REF_HEADROOM = 2;

interface ParsedRemoteGitRefs {
  readonly refs: ReadonlyArray<VcsRef>;
  readonly commitByName: ReadonlyMap<string, string>;
  readonly hasPrimaryRemote: boolean;
  readonly truncated: boolean;
}

const FULL_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

function parseReadGitRefsRecord(
  output: Readonly<Record<string, unknown>>,
  kind: "local" | "remote",
  expectedSubRepo?: string | undefined,
): ParsedRemoteGitRefs {
  if (output.ref_kind !== undefined && output.ref_kind !== kind) {
    throw makeUserGitError("Remote tool 'read_git_refs' returned a mismatched ref_kind.");
  }
  const returnedSubRepo = output.sub_repo ?? undefined;
  if (
    expectedSubRepo !== undefined
      ? returnedSubRepo !== expectedSubRepo
      : returnedSubRepo !== undefined
  ) {
    throw makeUserGitError("Remote tool 'read_git_refs' returned a mismatched sub_repo.");
  }
  if (!Array.isArray(output.refs)) {
    throw makeUserGitError("Remote tool 'read_git_refs' returned a malformed ref list.");
  }
  const expectedPrefix = kind === "local" ? "refs/heads/" : "refs/remotes/";
  const refs: VcsRef[] = [];
  const commitByName = new Map<string, string>();
  const seen = new Set<string>();
  let hasPrimaryRemote = false;

  for (const rawItem of output.refs) {
    const rec = asJsonRecord(rawItem);
    if (!rec) continue;
    const name = sanitizeRemoteBranch(rec.name);
    if (name === null) continue;
    if (typeof rec.full_ref !== "string" || rec.full_ref !== `${expectedPrefix}${name}`) {
      continue;
    }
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
      if (rec.is_symbolic === true) continue;
      if (seen.has(name)) continue;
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
      if (rec.is_symbolic === true) continue;
      if (seen.has(name)) continue;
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

async function resolveRemoteBaseRefCommit(input: {
  readonly client: ReadOnlyRemoteGitClient;
  readonly subRepo?: string | undefined;
  readonly explicitBaseRef: string;
}): Promise<string | null> {
  const canReadRefs =
    input.subRepo !== undefined
      ? supportsSubRepoGitTool(input.client.capabilities, input.client.rawTools, "read_git_refs")
      : input.client.rawTools.has("read_git_refs");
  if (!canReadRefs) return null;
  const sanitized = sanitizeRemoteBranch(input.explicitBaseRef);
  if (sanitized === null || sanitized.startsWith("-")) return null;

  const lookup = async (kind: "local" | "remote"): Promise<string | null> => {
    try {
      const output = await input.client.callTool("read_git_refs", {
        ref_kind: kind,
        prefix: sanitized,
        limit: 10,
        ...(input.subRepo !== undefined ? { sub_repo: input.subRepo } : {}),
      });
      const parsed = parseReadGitRefsRecord(output, kind, input.subRepo);
      return parsed.commitByName.get(sanitized) ?? null;
    } catch {
      return null;
    }
  };

  if (sanitized.includes("/")) {
    const [localSha, remoteSha] = await Promise.all([lookup("local"), lookup("remote")]);
    return localSha ?? remoteSha;
  }
  return lookup("local");
}

export const readRemoteListRefsIfRemote = Effect.fn("RemoteGitAdapter.readListRefs")(function* (
  input: VcsListRefsInput,
  options?: RemoteGitTransportOptions,
): Effect.fn.Return<VcsListRefsResult | null, GitCommandError> {
  const ctx = yield* resolveRemoteContext(
    "RemoteGitAdapter.readListRefs",
    "remote read_git_refs",
    input.cwd,
    "read_list_refs",
    options?.capturedServices,
    options?.diag,
    { allowSubRepo: true },
  );
  if (!ctx) return null;

  const requestedKind = input.refKind ?? "all";
  const cursor = Math.max(0, Math.floor(input.cursor ?? 0));
  const pageLimit = Math.min(
    MAX_REMOTE_LIST_REFS_PAGE_LIMIT,
    Math.max(1, Math.floor(input.limit ?? DEFAULT_REMOTE_LIST_REFS_PAGE_LIMIT)),
  );
  const trimmedQuery = input.query?.trim();
  const normalizedQuery =
    trimmedQuery !== undefined && trimmedQuery.length > 0 ? trimmedQuery : undefined;
  const runnerLimit = Math.min(
    MAX_REMOTE_LIST_REFS_RUNNER_LIMIT,
    Math.max(1, cursor + pageLimit + 1 + SYMBOLIC_REF_HEADROOM),
  );
  const cacheKey = makeListRefsCacheKey(
    ctx.binding,
    ctx.token,
    ctx.subRepo,
    requestedKind,
    normalizedQuery,
    cursor,
    pageLimit,
  );

  const runFetch = async (client: ReadOnlyRemoteGitClient): Promise<VcsListRefsResult> => {
    if (ctx.subRepo !== undefined) {
      assertSubRepoGitToolSupported(client.capabilities, client.rawTools, "read_git_refs");
    } else if (!client.rawTools.has("read_git_refs")) {
      throw makeUserGitError(
        "Remote branch listing is not supported by this remote runner (missing 'read_git_refs').",
      );
    }

    const callKind = async (kind: "local" | "remote"): Promise<ParsedRemoteGitRefs> => {
      const output = await client.callTool("read_git_refs", {
        ref_kind: kind,
        limit: runnerLimit,
        ...(ctx.subRepo !== undefined ? { sub_repo: ctx.subRepo } : {}),
        ...(normalizedQuery !== undefined ? { query: normalizedQuery } : {}),
      });
      return parseReadGitRefsRecord(output, kind, ctx.subRepo);
    };

    let allRefs: ReadonlyArray<VcsRef>;
    let hasPrimaryRemote = false;
    let runnerTruncated = false;

    if (requestedKind === "local") {
      const local = await callKind("local");
      allRefs = local.refs;
      runnerTruncated = local.truncated;
    } else if (requestedKind === "remote") {
      const remote = await callKind("remote");
      allRefs = remote.refs;
      hasPrimaryRemote = remote.hasPrimaryRemote;
      runnerTruncated = remote.truncated;
    } else {
      const [local, remote] = await Promise.all([callKind("local"), callKind("remote")]);
      allRefs = [...local.refs, ...remote.refs];
      hasPrimaryRemote = remote.hasPrimaryRemote;
      runnerTruncated = local.truncated || remote.truncated;
    }

    const pageRefs = allRefs.slice(cursor, cursor + pageLimit);
    const maxCursorCap =
      requestedKind === "all"
        ? MAX_REMOTE_LIST_REFS_RUNNER_LIMIT * 2
        : MAX_REMOTE_LIST_REFS_RUNNER_LIMIT;
    const hasMoreWithinFetched = cursor + pageLimit < allRefs.length;
    const canFetchMoreAfterFilter =
      runnerTruncated && runnerLimit < MAX_REMOTE_LIST_REFS_RUNNER_LIMIT;
    const nextCursor =
      cursor + pageLimit < maxCursorCap && (hasMoreWithinFetched || canFetchMoreAfterFilter)
        ? cursor + pageLimit
        : null;

    return {
      isAtRepositoryRoot: true,
      refs: pageRefs,
      isRepo: true,
      hasPrimaryRemote,
      nextCursor,
      totalCount: allRefs.length,
    } satisfies VcsListRefsResult;
  };

  return yield* Effect.tryPromise({
    try: (signal) =>
      input.refresh === true
        ? withReadOnlyMcpClient(
            ctx,
            options?.transport,
            signal,
            runFetch,
            options?.enableSessionPool,
            { phase: "read_list_refs", fileCount: (res) => res.refs.length },
          )
        : runWithOptionalRemoteReadCache({
            ctx,
            options,
            signal,
            cacheKey,
            fn: runFetch,
            opDiag: {
              phase: "read_list_refs",
              fileCount: (res) => res.refs.length,
            },
          }),
    catch: (cause) =>
      makeGitCommandError(
        "RemoteGitAdapter.readListRefs",
        "remote read_git_refs",
        input.cwd,
        resolveGitErrorDetail(cause, "Failed to list remote workspace Git refs."),
        cause,
      ),
  });
});

const MAX_BRANCH_LOG_COMMITS = 100;

async function scanRemoteGitLogForBase(input: {
  readonly client: Pick<ReadOnlyRemoteGitClient, "callTool" | "capabilities" | "rawTools">;
  readonly subRepo?: string | undefined;
  readonly explicitBaseRef?: string | undefined;
  readonly initialBaseCommit?: string | null | undefined;
  readonly initialHeadCommit?: string | null | undefined;
  readonly initialBranchLabel?: string | null | undefined;
  readonly collectCommits?: boolean | undefined;
  readonly firstParent?: boolean | undefined;
  readonly preloadedFirstPage?: ParsedLogOutput | undefined;
}): Promise<{
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly branchLabel: string | null;
  readonly resolvedBaseLabel: string | null;
  readonly hitBaseRef: boolean;
  readonly logExhausted: boolean;
  readonly logTruncatedWithoutBase: boolean;
  readonly resultIncomplete: boolean;
  readonly commits: ReadonlyArray<ParsedLogCommit>;
  readonly commitsCapped: boolean;
}> {
  let baseCommit = input.initialBaseCommit ?? null;
  let headCommit = input.initialHeadCommit ?? null;
  let branchLabel = input.initialBranchLabel ?? null;
  let resolvedBaseLabel: string | null = input.explicitBaseRef ?? null;
  let hitBaseRef = baseCommit !== null;
  let logExhausted = false;
  let logTruncatedWithoutBase = false;
  let resultIncomplete = false;
  const collected: ParsedLogCommit[] = [];
  let commitsCapped = false;

  const seenPageFirstShas = new Set<string>();
  const defaultCandidates = ["main", "master", "origin/main", "origin/master"];
  let continuation: string | undefined;

  for (let page = 0; page < 10; page += 1) {
    let log: ParsedLogOutput;
    if (page === 0 && input.preloadedFirstPage !== undefined) {
      log = input.preloadedFirstPage;
    } else {
      if (input.subRepo !== undefined) {
        assertSubRepoGitToolSupported(
          input.client.capabilities,
          input.client.rawTools,
          "read_git_log",
        );
      }
      let logOutput: Record<string, unknown>;
      try {
        logOutput = await input.client.callTool("read_git_log", {
          limit: MAX_BRANCH_LOG_COMMITS,
          ...(input.subRepo !== undefined ? { sub_repo: input.subRepo } : {}),
          ...(page > 0 ? { skip: page * MAX_BRANCH_LOG_COMMITS } : {}),
          ...(page > 0 && continuation !== undefined ? { continuation } : {}),
          ...(headCommit ? { head_commit: headCommit } : {}),
          ...(input.firstParent ? { first_parent: true } : {}),
        });
      } catch (err) {
        if (page === 0 || !(err instanceof Error && userDetailByError.has(err))) throw err;
        resultIncomplete = true;
        break;
      }
      log = parseReadGitLogRecord(logOutput);
    }
    continuation = log.continuation;
    const firstSha = log.commits[0]?.sha;
    const pageHead = headCommit ?? log.headCommit;
    if (
      (headCommit !== null && log.headCommit !== undefined && log.headCommit !== headCommit) ||
      (page === 0 && pageHead != null && firstSha !== pageHead)
    ) {
      resultIncomplete = true;
      break;
    }
    if (page > 0 && firstSha && seenPageFirstShas.has(firstSha)) {
      break;
    }
    if (firstSha) seenPageFirstShas.add(firstSha);
    headCommit ??= log.headCommit ?? firstSha ?? null;
    if (page === 0 && !branchLabel) {
      const refs = log.commits[0]?.refs ?? [];
      const pointedHead = refs.find((r) => r.startsWith("HEAD -> "));
      const headRef =
        pointedHead !== undefined
          ? pointedHead.slice("HEAD -> ".length).trim()
          : refs.find((r) => r !== "HEAD" && !r.startsWith("origin/"));
      branchLabel = headRef || null;
    }

    const commitHasRef = (c: ParsedLogCommit, targetRef: string) =>
      c.refs.some(
        (r) =>
          r === targetRef ||
          (r.startsWith("HEAD -> ") && r.slice("HEAD -> ".length).trim() === targetRef),
      );
    let matchedIndex = -1;
    if (!baseCommit) {
      if (input.explicitBaseRef) {
        matchedIndex = log.commits.findIndex(
          (c) => c.sha === input.explicitBaseRef || commitHasRef(c, input.explicitBaseRef!),
        );
        if (matchedIndex !== -1) {
          baseCommit = log.commits[matchedIndex]!.sha;
          resolvedBaseLabel = input.explicitBaseRef;
          hitBaseRef = true;
        }
      } else {
        const dynamicCandidates =
          branchLabel === "main" || branchLabel === "master"
            ? [`origin/${branchLabel}`, "origin/main", "origin/master"]
            : defaultCandidates;
        for (const candidate of dynamicCandidates) {
          const idx = log.commits.findIndex((c) => commitHasRef(c, candidate));
          if (idx !== -1) {
            matchedIndex = idx;
            if (candidate === branchLabel) {
              resolvedBaseLabel = null;
              baseCommit = headCommit;
            } else {
              baseCommit = log.commits[idx]!.sha;
              resolvedBaseLabel = candidate;
            }
            hitBaseRef = true;
            break;
          }
        }
      }
    }

    if (input.collectCommits) {
      const sliceEnd = matchedIndex === -1 ? log.commits.length : matchedIndex;
      for (let i = 0; i < sliceEnd; i += 1) {
        if (collected.length < MAX_BRANCH_LOG_COMMITS) {
          collected.push(log.commits[i]!);
        } else {
          commitsCapped = true;
        }
      }
    }

    if (hitBaseRef || baseCommit) break;
    if (!log.truncated || log.commits.length === 0) {
      logExhausted = true;
      break;
    }
  }

  if (!input.explicitBaseRef && !baseCommit && headCommit) {
    if (logExhausted && (branchLabel === "main" || branchLabel === "master")) {
      resolvedBaseLabel = null;
      baseCommit = headCommit;
    } else {
      logTruncatedWithoutBase = true;
      resultIncomplete = true;
    }
  }

  return {
    baseCommit,
    headCommit,
    branchLabel,
    resolvedBaseLabel,
    hitBaseRef,
    logExhausted,
    logTruncatedWithoutBase,
    resultIncomplete,
    commits: collected,
    commitsCapped,
  };
}

export const readRemoteBranchCommitsIfRemote = Effect.fn("RemoteGitAdapter.getBranchCommits")(
  function* (
    input: ReviewBranchCommitsInput,
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<ReviewBranchCommitsResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.getBranchCommits",
      "remote read_git_log",
      input.cwd,
      "read_branch_commits",
      options?.capturedServices,
      options?.diag,
      { allowSubRepo: true },
    );
    if (!ctx) return null;

    const cacheKey = makeBranchCommitsCacheKey(ctx.binding, ctx.token, ctx.subRepo, input);
    return yield* Effect.tryPromise({
      try: (signal) =>
        runWithOptionalRemoteReadCache<ReviewBranchCommitsResult>({
          ctx,
          options,
          signal,
          cacheKey,
          isCacheable: (result) => !result.truncated,
          fn: async (client) => {
            const subRepo = ctx.subRepo;
            if (subRepo !== undefined) {
              assertSubRepoGitToolSupported(client.capabilities, client.rawTools, "read_git_log");
            }
            const subRepoArg = subRepo !== undefined ? { sub_repo: subRepo } : {};
            const canUseWorkspaceChanges =
              subRepo === undefined
                ? client.rawTools.has("read_workspace_changes")
                : supportsSubRepoGitTool(
                    client.capabilities,
                    client.rawTools,
                    "read_workspace_changes",
                  );
            const canUseReviewChanges =
              subRepo === undefined
                ? client.rawTools.has("review_changes")
                : supportsSubRepoGitTool(client.capabilities, client.rawTools, "review_changes");
            let initialBranchLabel: string | null = null;
            let initialHeadCommit: string | null = null;
            let preloadedFirstPage: ParsedLogOutput | undefined;
            if (input.baseRef === undefined) {
              if (canUseWorkspaceChanges) {
                let logEvictableErr: unknown;
                let logOtherErr: unknown;
                const logPromise = client
                  .callTool("read_git_log", {
                    ...subRepoArg,
                    limit: MAX_BRANCH_LOG_COMMITS,
                    first_parent: true,
                  })
                  .then((out) => parseReadGitLogRecord(out))
                  .catch((err: unknown) => {
                    if (isSessionEvictableError(err)) {
                      logEvictableErr = err;
                    } else if (!(err instanceof Error && userDetailByError.has(err))) {
                      logOtherErr = err;
                    }
                    return undefined;
                  });
                let wcTransportErr: unknown;
                const wcPromise = client
                  .callTool("read_workspace_changes", { ...subRepoArg })
                  .then((out) => parseReadWorkspaceChangesRecord(out))
                  .catch((err: unknown) => {
                    if (!(err instanceof Error && userDetailByError.has(err))) {
                      wcTransportErr = err;
                    }
                    return undefined;
                  });
                const [wcParsed, page0] = await Promise.all([wcPromise, logPromise]);
                if (wcTransportErr !== undefined) throw wcTransportErr;
                if (logEvictableErr !== undefined) throw logEvictableErr;
                if (wcParsed?.nonGitProject) {
                  return { commits: [], truncated: false } satisfies ReviewBranchCommitsResult;
                }
                if (logOtherErr !== undefined) throw logOtherErr;
                if (wcParsed) {
                  initialBranchLabel = wcParsed.branch;
                  initialHeadCommit = wcParsed.headCommit;
                  const page0Head = page0?.headCommit ?? page0?.commits[0]?.sha ?? null;
                  if (
                    page0 !== undefined &&
                    (initialHeadCommit === null || page0Head === initialHeadCommit)
                  ) {
                    preloadedFirstPage = page0;
                  }
                } else if (canUseReviewChanges) {
                  try {
                    const wsOutput = await client.callTool("review_changes", {
                      ...subRepoArg,
                      scope: { kind: "workspace" },
                      paths: [STAT_SENTINEL_PATH],
                    });
                    const parsed = parseReviewChangesRecord(wsOutput);
                    if (parsed.nonGitProject) {
                      return { commits: [], truncated: false } satisfies ReviewBranchCommitsResult;
                    }
                    initialBranchLabel = parsed.branch;
                    initialHeadCommit = parsed.headCommit;
                  } catch (err) {
                    if (!(err instanceof Error && userDetailByError.has(err))) throw err;
                    // Fall back to read_git_log ref inspection when workspace status tools return a tool error.
                  }
                }
              } else if (canUseReviewChanges) {
                try {
                  const wsOutput = await client.callTool("review_changes", {
                    ...subRepoArg,
                    scope: { kind: "workspace" },
                    paths: [STAT_SENTINEL_PATH],
                  });
                  const parsed = parseReviewChangesRecord(wsOutput);
                  if (parsed.nonGitProject) {
                    return { commits: [], truncated: false } satisfies ReviewBranchCommitsResult;
                  }
                  initialBranchLabel = parsed.branch;
                  initialHeadCommit = parsed.headCommit;
                } catch (err) {
                  if (!(err instanceof Error && userDetailByError.has(err))) throw err;
                  // Fall back to read_git_log ref inspection when workspace status tools return a tool error.
                }
              }
            }
            const scan = await scanRemoteGitLogForBase({
              client,
              ...(subRepo !== undefined ? { subRepo } : {}),
              ...(input.baseRef !== undefined ? { explicitBaseRef: input.baseRef } : {}),
              initialBranchLabel,
              initialHeadCommit,
              collectCommits: true,
              firstParent: true,
              ...(preloadedFirstPage !== undefined ? { preloadedFirstPage } : {}),
            });
            if (input.baseRef !== undefined && !scan.hitBaseRef) {
              throw makeUserGitError(
                "Branch range comparison base could not be resolved on the remote runner.",
              );
            }
            if (
              input.baseRef === undefined &&
              !scan.hitBaseRef &&
              scan.logExhausted &&
              (scan.branchLabel === "main" || scan.branchLabel === "master")
            ) {
              return { commits: [], truncated: false } satisfies ReviewBranchCommitsResult;
            }
            return {
              commits: scan.commits.map((commit) => ({
                sha: commit.sha,
                subject: client.redactDisplayText(commit.subject),
                committedAt: commit.committedAt,
              })),
              truncated:
                scan.commitsCapped || scan.logTruncatedWithoutBase || scan.resultIncomplete,
            } satisfies ReviewBranchCommitsResult;
          },
          opDiag: {
            phase: "read_branch_commits",
            fileCount: (res) => res.commits.length,
          },
        }),
      catch: (cause) =>
        makeGitCommandError(
          "RemoteGitAdapter.getBranchCommits",
          "remote read_git_log",
          input.cwd,
          resolveGitErrorDetail(cause, "Failed to read remote commit log."),
          cause,
        ),
    });
  },
);

export const readRemoteDiffPreviewIfRemote = Effect.fn("RemoteGitAdapter.getDiffPreview")(
  function* (
    input: ReviewDiffPreviewInput,
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<
    ReviewDiffPreviewResult | null,
    GitCommandError | VcsUnsupportedOperationError
  > {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.getDiffPreview",
      "remote review_changes",
      input.cwd,
      "read_diff_preview",
      options?.capturedServices,
      options?.diag,
      { allowSubRepo: true },
    );
    if (!ctx) return null;

    if (
      input.sourceKind !== undefined &&
      input.file !== undefined &&
      input.file.sourceKind !== input.sourceKind
    ) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.getDiffPreview",
        "remote review_changes",
        input.cwd,
        "Review source selectors must agree.",
      );
    }
    if (input.file !== undefined && !isSafeRelativePath(input.file.path)) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.getDiffPreview",
        "remote review_changes",
        input.cwd,
        "Review file path must be workspace-relative.",
      );
    }
    if (input.file?.previousPath && !isSafeRelativePath(input.file.previousPath)) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.getDiffPreview",
        "remote review_changes",
        input.cwd,
        "Review previous file path must be workspace-relative.",
      );
    }

    const pathsFilter = input.file
      ? Array.from(
          new Set([input.file.path, ...(input.file.previousPath ? [input.file.previousPath] : [])]),
        )
      : undefined;
    const deferPatches = input.metadataOnly === true && input.file === undefined;
    const ignoreWhitespace = input.ignoreWhitespace === true;

    const requestedSourceKind = input.file?.sourceKind ?? input.sourceKind;
    const SNAPSHOT_HASH_MARKER = "@snap:";
    const encodeDiffHashWithSnapshot = (
      baseHash: string,
      snapshotToken: string | undefined,
      includeSnapshot = deferPatches,
    ): string => {
      if (!includeSnapshot || snapshotToken === undefined) return baseHash;
      return `${baseHash}${SNAPSHOT_HASH_MARKER}${Buffer.from(snapshotToken, "utf8").toString("base64url")}`;
    };
    const decodeSnapshotTokenFromCompletionToken = (
      completionToken: string | undefined,
    ): string | undefined => {
      if (completionToken === undefined) return undefined;
      const idx = completionToken.indexOf(SNAPSHOT_HASH_MARKER);
      if (idx === -1) return undefined;
      const encoded = completionToken.slice(idx + SNAPSHOT_HASH_MARKER.length);
      if (encoded.length === 0) return undefined;
      try {
        return Buffer.from(encoded, "base64url").toString("utf8");
      } catch {
        return undefined;
      }
    };
    const clientSnapshotToken =
      input.file !== undefined
        ? decodeSnapshotTokenFromCompletionToken(input.completionToken)
        : undefined;
    if (
      input.file !== undefined &&
      input.completionToken !== undefined &&
      clientSnapshotToken === undefined
    ) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.getDiffPreview",
        "remote review_changes",
        input.cwd,
        "Remote workspace changed since the diff list was loaded. Refresh the diff to view the latest changes.",
      );
    }

    const readSubRepoWorkingTreeSnapshot = async (
      client: ReadOnlyRemoteGitClient,
      subRepo: string,
    ): Promise<{ readonly sources: ReviewDiffPreviewSource[] }> => {
      assertSubRepoGitToolSupported(client.capabilities, client.rawTools, "read_workspace_changes");
      const wcOutput = await client.callTool("read_workspace_changes", {
        sub_repo: subRepo,
        include_diff: true,
        max_hunks: 100,
        max_hunk_lines: 240,
      });
      const parsed = parseReadWorkspaceChangesRecord(wcOutput);
      if (parsed.nonGitProject) {
        return { sources: [] };
      }
      // Compute full-subrepo snapshot fingerprint before path filtering so Phase 2 per-file reads
      // reject drift even when a truncated Phase 1 list triggers lazy per-file fetches.
      const subRepoSnapshotFingerprint = JSON.stringify([
        "subrepo",
        subRepo,
        parsed.headCommit,
        parsed.branch,
        parsed.filesTruncated,
        parsed.diffTruncated,
        parsed.fileStats
          .map((f) => [f.path, f.oldPath, f.status, f.additions, f.deletions])
          .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
      ]);
      if (input.file !== undefined) {
        if (
          clientSnapshotToken === undefined ||
          clientSnapshotToken !== subRepoSnapshotFingerprint
        ) {
          throw makeUserGitError(
            "Remote workspace changed since the diff list was loaded. Refresh the diff to view the latest changes.",
          );
        }
      }
      const allowedPaths = pathsFilter ? new Set(pathsFilter) : undefined;
      const matchesPaths = (path: string, oldPath: string | null) =>
        allowedPaths === undefined ||
        allowedPaths.has(path) ||
        (oldPath !== null && allowedPaths.has(oldPath));
      const rawStats: ReviewDiffFileStat[] = parsed.fileStats
        .filter((file) => isSafeRelativePath(file.path) && matchesPaths(file.path, file.oldPath))
        .map((file) => ({
          path: file.path,
          previousPath:
            file.oldPath && file.oldPath !== file.path && isSafeRelativePath(file.oldPath)
              ? file.oldPath
              : null,
          changeType: mapReviewChangeType(file),
          additions: file.additions,
          deletions: file.deletions,
        }));
      const rawDiffFiles = parsed.diffFiles.filter(
        (file) => isSafeRelativePath(file.path) && matchesPaths(file.path, file.oldPath),
      );
      const anyTruncated = parsed.filesTruncated || parsed.diffTruncated;
      const wsAdjusted = ignoreWhitespace
        ? applyIgnoreWhitespaceToReviewFiles(rawStats, rawDiffFiles, anyTruncated)
        : { fileStats: rawStats, diffFiles: rawDiffFiles };
      const redactedDiffFiles = redactDiffFiles(wsAdjusted.diffFiles, (text) =>
        client.redactDisplayText(text, "source"),
      );
      const synth = synthesizeUnifiedDiff(redactedDiffFiles);
      const truncated = anyTruncated || synth.truncated;
      const diffHash = encodeDiffHashWithSnapshot(
        hashReviewSource(synth.diff, wsAdjusted.fileStats),
        subRepoSnapshotFingerprint,
        deferPatches || truncated,
      );
      return {
        sources: [
          {
            id: "working-tree",
            kind: "working-tree" as const,
            title: "Uncommitted",
            baseRef: "HEAD",
            headRef: null,
            diff: synth.diff,
            files: wsAdjusted.fileStats,
            diffHash,
            truncated,
          } satisfies ReviewDiffPreviewSource,
        ],
      };
    };

    const parseCombinedSnapshotToken = (
      rawToken: string | undefined,
    ): { readonly workspace?: string | undefined; readonly branch?: string | undefined } => {
      if (rawToken === undefined) return {};
      try {
        const parsed = JSON.parse(rawToken) as unknown;
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          ("ws" in parsed || "br" in parsed)
        ) {
          const rec = parsed as { ws?: unknown; br?: unknown };
          return {
            workspace: typeof rec.ws === "string" ? rec.ws : undefined,
            branch: typeof rec.br === "string" ? rec.br : undefined,
          };
        }
      } catch {
        // Plain single-scope fingerprint string.
      }
      return { workspace: rawToken };
    };

    const readScopeWithPagination = async (
      client: ReadOnlyRemoteGitClient,
      scope: Record<string, unknown>,
      overridePathsFilter?: ReadonlyArray<string>,
      forcePatches = false,
      expectedSnapshotToken?: string,
    ) => {
      if (ctx.subRepo !== undefined) {
        assertSubRepoGitToolSupported(client.capabilities, client.rawTools, "review_changes");
      }
      const effectiveFilter = overridePathsFilter ?? pathsFilter;
      const effectiveDeferPatches = forcePatches || ignoreWhitespace ? false : deferPatches;
      const allDiffFiles = new Map<
        string,
        { path: string; oldPath: string | null; status: string; hunks: ParsedReviewHunk[] }
      >();
      const statFiles = new Map<string, ParsedReviewFileStat>();
      let firstPage: ParsedReviewChanges | undefined;
      let firstSourceFingerprint: string | undefined;
      let firstPageSourceCore: string | undefined;
      let continuation: string | null = null;
      const seenContinuations = new Set<string>();
      let accumulatedHunkBytes = 0;
      let anyTruncated = false;
      let hasMoreRemaining = false;
      const buildSnapshotSourceCore = (parsed: ParsedReviewChanges): string | undefined => {
        const src = parsed.snapshotSource;
        if (src === undefined) return undefined;
        return JSON.stringify([
          src.kind,
          src.requestedBase,
          src.requestedHead,
          src.mergeBase,
          src.headCommit,
          src.frozenTree,
          src.statusFingerprint,
        ]);
      };
      const buildSnapshotSourceFingerprint = (parsed: ParsedReviewChanges): string | undefined => {
        const src = parsed.snapshotSource;
        if (src === undefined && parsed.headCommit === null && parsed.branch === null) {
          return undefined;
        }
        // Projection-independent workspace source identity (including working-tree frozen_tree &
        // status_fingerprint): differs whenever repo/HEAD/working-tree changes, never because
        // stage 1 vs stage 2 passed different `paths` or `max_hunk_lines`.
        return JSON.stringify([
          src?.kind ?? null,
          src?.requestedBase ?? null,
          src?.requestedHead ?? null,
          src?.mergeBase ?? null,
          src?.headCommit ?? parsed.headCommit,
          src?.frozenTree ?? null,
          src?.statusFingerprint ?? null,
          parsed.branch,
        ]);
      };

      const snapshotTargetKey = JSON.stringify([ctx.subRepo ?? "", scope]);
      const stage1Baseline =
        !effectiveDeferPatches &&
        effectiveFilter !== undefined &&
        expectedSnapshotToken === undefined
          ? getRememberedRemoteReviewSnapshot({
              transport: options?.transport,
              mcpEndpoint: ctx.binding.mcpEndpoint,
              remoteProject: ctx.binding.remoteProject,
              targetKey: snapshotTargetKey,
            })
          : ({ kind: "never_recorded" } as const);
      if (
        expectedSnapshotToken === undefined &&
        (stage1Baseline.kind === "invalidated_by_write" || stage1Baseline.kind === "expired")
      ) {
        throw makeUserGitError(
          "Remote workspace changed since the diff list was loaded. Refresh the diff to view the latest changes.",
        );
      }
      let pinnedPageSnapshotId: string | undefined;

      for (let page = 0; page < MAX_REVIEW_PAGINATION_SAFETY_PAGES; page += 1) {
        const pagePaths =
          effectiveFilter !== undefined
            ? effectiveFilter
            : effectiveDeferPatches
              ? [STAT_SENTINEL_PATH]
              : undefined;
        const output = await client.callTool("review_changes", {
          scope,
          ...(ctx.subRepo !== undefined ? { sub_repo: ctx.subRepo } : {}),
          ...(pagePaths !== undefined ? { paths: pagePaths } : {}),
          ...(!effectiveDeferPatches ? { max_hunk_lines: 400 } : {}),
          ...(continuation !== null ? { continuation } : {}),
        });
        const parsed = parseReviewChangesRecord(output);
        const sourceFingerprint = buildSnapshotSourceFingerprint(parsed);
        const sourceCore = buildSnapshotSourceCore(parsed);
        if (page === 0) {
          firstSourceFingerprint = sourceFingerprint;
          firstPageSourceCore = sourceCore;
        }
        if (effectiveDeferPatches) {
          if (page === 0 && sourceFingerprint !== undefined) {
            rememberRemoteReviewSnapshot({
              transport: options?.transport,
              mcpEndpoint: ctx.binding.mcpEndpoint,
              remoteProject: ctx.binding.remoteProject,
              targetKey: snapshotTargetKey,
              fingerprint: sourceFingerprint,
            });
          }
        } else {
          if (page === 0) {
            if (expectedSnapshotToken !== undefined) {
              if (sourceFingerprint === undefined || sourceFingerprint !== expectedSnapshotToken) {
                throw makeUserGitError(
                  "Remote workspace changed since the diff list was loaded. Refresh the diff to view the latest changes.",
                );
              }
            } else if (
              input.file !== undefined &&
              scope.kind !== "commit" &&
              sourceFingerprint !== undefined
            ) {
              // Fail closed when a mutable Phase 2 patch request omits a valid client snapshot token.
              throw makeUserGitError(
                "Remote workspace changed since the diff list was loaded. Refresh the diff to view the latest changes.",
              );
            } else if (
              stage1Baseline.kind === "valid" &&
              sourceFingerprint !== undefined &&
              sourceFingerprint !== stage1Baseline.fingerprint
            ) {
              throw makeUserGitError(
                "Remote workspace changed since the diff list was loaded. Refresh the diff to view the latest changes.",
              );
            }
          } else {
            // Continuation pages omit `summary.branch`; fail closed if snapshot_id or snapshot.source
            // is missing or drifted relative to page 0.
            if (expectedSnapshotToken !== undefined) {
              if (
                pinnedPageSnapshotId === undefined ||
                parsed.snapshotId !== pinnedPageSnapshotId ||
                firstPageSourceCore === undefined ||
                sourceCore === undefined ||
                sourceCore !== firstPageSourceCore
              ) {
                throw makeUserGitError(
                  "Remote workspace changed while loading diff pages. Refresh the diff to view the latest changes.",
                );
              }
            } else {
              if (
                pinnedPageSnapshotId !== undefined &&
                parsed.snapshotId !== pinnedPageSnapshotId
              ) {
                throw makeUserGitError(
                  "Remote workspace changed while loading diff pages. Refresh the diff to view the latest changes.",
                );
              }
              if (
                firstPageSourceCore !== undefined &&
                sourceCore !== undefined &&
                sourceCore !== firstPageSourceCore
              ) {
                throw makeUserGitError(
                  "Remote workspace changed while loading diff pages. Refresh the diff to view the latest changes.",
                );
              }
            }
          }
          if (page === 0) {
            pinnedPageSnapshotId = parsed.snapshotId;
          }
        }
        firstPage ??= parsed;
        for (const stat of parsed.files) {
          const safeStatOldPath =
            stat.oldPath !== null && isSafeRelativePath(stat.oldPath) ? stat.oldPath : null;
          if (
            isSafeRelativePath(stat.path) &&
            (!effectiveFilter ||
              effectiveFilter.includes(stat.path) ||
              (safeStatOldPath !== null && effectiveFilter.includes(safeStatOldPath)))
          ) {
            statFiles.set(stat.path, stat);
          }
        }
        let memoryGuardTripped = false;
        let duplicatePageDetected = false;
        if (!effectiveDeferPatches) {
          let pageNewHunks = 0;
          let pageTotalHunks = 0;
          for (const df of parsed.diffFiles) {
            if (!isSafeRelativePath(df.path)) continue;
            const safeOldPath =
              df.oldPath !== null && isSafeRelativePath(df.oldPath) ? df.oldPath : null;
            if (
              effectiveFilter &&
              !effectiveFilter.includes(df.path) &&
              !(safeOldPath !== null && effectiveFilter.includes(safeOldPath))
            ) {
              continue;
            }
            const existing = allDiffFiles.get(df.path);
            const existingKeys = existing
              ? new Set(existing.hunks.map((h) => `${h.header}\0${h.diff}`))
              : undefined;
            const freshHunks: ParsedReviewHunk[] = [];
            for (const hunk of df.hunks) {
              pageTotalHunks += 1;
              if (hunk.continued === true && existing && existing.hunks.length > 0) {
                const prevIdx = existing.hunks.length - 1;
                const prev = existing.hunks[prevIdx]!;
                const mergedDiff = prev.diff.endsWith("\n")
                  ? `${prev.diff}${hunk.diff}`
                  : `${prev.diff}\n${hunk.diff}`;
                existing.hunks[prevIdx] = {
                  diff: mergedDiff,
                  header: prev.header,
                  truncated: hunk.truncated,
                };
                pageNewHunks += 1;
                accumulatedHunkBytes += Buffer.byteLength(hunk.diff, "utf8");
                continue;
              }
              const key = `${hunk.header}\0${hunk.diff}`;
              if (existingKeys?.has(key)) continue;
              existingKeys?.add(key);
              freshHunks.push(hunk);
              pageNewHunks += 1;
              accumulatedHunkBytes += Buffer.byteLength(hunk.diff, "utf8");
            }
            if (existing) {
              existing.hunks.push(...freshHunks);
            } else {
              allDiffFiles.set(df.path, {
                path: df.path,
                oldPath: safeOldPath,
                status: df.status,
                hunks: freshHunks,
              });
            }
            if (accumulatedHunkBytes > MAX_REVIEW_PATCH_MEMORY_GUARD_BYTES) {
              memoryGuardTripped = true;
              anyTruncated = true;
              break;
            }
          }
          if (page > 0 && pageTotalHunks > 0 && pageNewHunks === 0 && parsed.hasMore) {
            duplicatePageDetected = true;
            anyTruncated = true;
          }
        }
        // Only treat page-level diffTruncated as final truncation when no continuation follows;
        // normal paginated pages set diff.truncated=true for page_hunk_limit/page_byte_budget.
        if (parsed.diffTruncated && (!parsed.hasMore || parsed.continuation === null)) {
          anyTruncated = true;
        }
        continuation = parsed.continuation;
        hasMoreRemaining = parsed.hasMore;
        if (
          memoryGuardTripped ||
          duplicatePageDetected ||
          effectiveDeferPatches ||
          continuation === null ||
          !parsed.hasMore
        ) {
          break;
        }
        if (seenContinuations.has(continuation)) {
          anyTruncated = true;
          break;
        }
        seenContinuations.add(continuation);
      }
      if (hasMoreRemaining) anyTruncated = true;
      for (const df of allDiffFiles.values()) {
        if (df.hunks.some((h) => h.truncated)) {
          anyTruncated = true;
          break;
        }
      }
      const rawStatFiles: ParsedReviewFileStat[] = Array.from(statFiles.values()).map((entry) => {
        let additions = entry.additions;
        if (
          !effectiveDeferPatches &&
          entry.kind === "untracked" &&
          additions === 0 &&
          entry.deletions === 0
        ) {
          const df = allDiffFiles.get(entry.path);
          if (df) {
            additions = countHunkDiffChanges(df.hunks).additions;
          }
        }
        return { ...entry, additions };
      });
      const baseFileStats: ReviewDiffFileStat[] = rawStatFiles.map((entry) => ({
        path: entry.path,
        previousPath:
          entry.oldPath !== null && isSafeRelativePath(entry.oldPath) ? entry.oldPath : null,
        changeType: mapReviewChangeType(entry),
        additions: entry.additions,
        deletions: entry.deletions,
      }));
      const rawDiffFiles = Array.from(allDiffFiles.values());
      const wsAdjusted = ignoreWhitespace
        ? applyIgnoreWhitespaceToReviewFiles(baseFileStats, rawDiffFiles, anyTruncated)
        : { fileStats: baseFileStats, diffFiles: rawDiffFiles };
      const redactedDiffFiles = redactDiffFiles(wsAdjusted.diffFiles, (text) =>
        client.redactDisplayText(text, "source"),
      );
      const shouldOmitReturnedDiff = !forcePatches && deferPatches;
      const synthesized = shouldOmitReturnedDiff
        ? { diff: "", truncated: false }
        : synthesizeUnifiedDiff(redactedDiffFiles);
      return {
        summary: firstPage!,
        rawStatFiles,
        rawDiffFiles,
        fileStats: wsAdjusted.fileStats,
        diff: synthesized.diff,
        truncated: anyTruncated || synthesized.truncated,
        snapshotToken: firstSourceFingerprint,
      };
    };

    if (input.commitSha !== undefined || input.file?.sourceKind === "commit") {
      if (
        typeof input.commitSha === "string" &&
        SHA256_COMMIT_PATTERN.test(input.commitSha.toLowerCase())
      ) {
        return yield* makeGitCommandError(
          "RemoteGitAdapter.getDiffPreview",
          "remote review_changes",
          input.cwd,
          "SHA-256 Git commit IDs are not supported by this remote runner.",
        );
      }
      const normalizedCommit =
        input.commitSha === "HEAD"
          ? "HEAD"
          : typeof input.commitSha === "string" &&
              SHA1_COMMIT_PATTERN.test(input.commitSha.toLowerCase())
            ? input.commitSha.toLowerCase()
            : undefined;
      if (!normalizedCommit || (input.file !== undefined && input.file.sourceKind !== "commit")) {
        return yield* makeGitCommandError(
          "RemoteGitAdapter.getDiffPreview",
          "remote review_changes",
          input.cwd,
          "Selected commit request is invalid.",
        );
      }
      const policy = options?.commitParentPolicy;
      if (policy?.policy === "exact") {
        if (
          typeof policy.parentCommit === "string" &&
          SHA256_COMMIT_PATTERN.test(policy.parentCommit.toLowerCase())
        ) {
          return yield* makeGitCommandError(
            "RemoteGitAdapter.getDiffPreview",
            "remote review_changes",
            input.cwd,
            "SHA-256 Git commit IDs are not supported by this remote runner.",
          );
        }
        if (!policy.parentCommit || !SHA1_COMMIT_PATTERN.test(policy.parentCommit.toLowerCase())) {
          return yield* makeGitCommandError(
            "RemoteGitAdapter.getDiffPreview",
            "remote review_changes",
            input.cwd,
            "Exact parent policy requires a valid parent commit SHA.",
          );
        }
      }
      const scope: Record<string, unknown> = {
        kind: "commit",
        commit: normalizedCommit,
        ...(policy !== undefined ? { parent_policy: policy.policy } : {}),
        ...(policy?.policy === "exact" && policy.parentCommit
          ? { parent_commit: policy.parentCommit.toLowerCase() }
          : {}),
      };
      const cacheKey = makeDiffPreviewCacheKey(ctx.binding, ctx.token, ctx.subRepo, input, policy);
      const rawCommitResult = yield* Effect.tryPromise({
        try: (signal) =>
          runWithOptionalRemoteReadCache({
            ctx,
            options,
            signal,
            cacheKey,
            fn: async (client) => {
              if (ctx.subRepo !== undefined) {
                assertSubRepoGitToolSupported(
                  client.capabilities,
                  client.rawTools,
                  "review_changes",
                );
              }
              const canReadCommitLog =
                ctx.subRepo === undefined
                  ? client.rawTools.has("read_git_log")
                  : supportsSubRepoGitTool(client.capabilities, client.rawTools, "read_git_log");
              let logTransportErr: unknown;
              const logPromise = canReadCommitLog
                ? client
                    .callTool("read_git_log", {
                      limit: 1,
                      ...(ctx.subRepo !== undefined ? { sub_repo: ctx.subRepo } : {}),
                      ...(normalizedCommit === "HEAD" ? {} : { head_commit: normalizedCommit }),
                    })
                    .then((out) => parseReadGitLogRecord(out))
                    .catch((err: unknown) => {
                      if (!(err instanceof Error && userDetailByError.has(err))) {
                        logTransportErr = err;
                      }
                      return undefined;
                    })
                : Promise.resolve(undefined);
              const [commitReview, logResult] = await Promise.all([
                readScopeWithPagination(client, scope, undefined, false, clientSnapshotToken),
                logPromise,
              ]);
              if (logTransportErr !== undefined) throw logTransportErr;
              const source = commitReview.summary.snapshotSource;
              const headCommit =
                source?.requestedHead ??
                (normalizedCommit === "HEAD"
                  ? (commitReview.summary.headCommit ?? null)
                  : normalizedCommit);
              const baseCommit = source?.mergeBase ?? source?.requestedBase ?? null;
              if (!headCommit) {
                throw makeUserGitError(
                  "Selected commit could not be resolved on the remote runner.",
                );
              }
              const matchedLog = logResult?.commits.find((c) => c.sha === headCommit);
              const subject = matchedLog ? client.redactDisplayText(matchedLog.subject).trim() : "";
              const diffHash = hashReviewSource(commitReview.diff, commitReview.fileStats);
              return {
                sources: [
                  {
                    id: headCommit,
                    kind: "commit" as const,
                    title: `Commit ${headCommit.slice(0, 7)}`,
                    ...(subject ? { commitSubject: subject } : {}),
                    baseRef: baseCommit,
                    headRef: headCommit,
                    diff: commitReview.diff,
                    files: commitReview.fileStats,
                    diffHash: encodeDiffHashWithSnapshot(
                      diffHash,
                      commitReview.snapshotToken,
                      deferPatches || commitReview.truncated,
                    ),
                    truncated: commitReview.truncated,
                    ...(deferPatches ? { patchesDeferred: true } : {}),
                  } satisfies ReviewDiffPreviewSource,
                ],
              };
            },
            opDiag: {
              phase: "read_diff_preview",
              fileCount: (res) =>
                res.sources.reduce((sum, src) => sum + (src.files?.length ?? 0), 0),
            },
          }),
        catch: (cause) =>
          makeGitCommandError(
            "RemoteGitAdapter.getDiffPreview",
            "remote review_changes",
            input.cwd,
            resolveGitErrorDetail(cause, "Failed to read remote commit diff preview."),
            cause,
          ),
      });
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: rawCommitResult.sources,
      };
    }

    const diffCacheKey = makeDiffPreviewCacheKey(
      ctx.binding,
      ctx.token,
      ctx.subRepo,
      input,
      options?.commitParentPolicy,
    );
    const rawResult = yield* Effect.tryPromise({
      try: (signal) =>
        runWithOptionalRemoteReadCache<{
          readonly sources: ReviewDiffPreviewSource[];
          readonly incomplete: boolean;
        }>({
          ctx,
          options,
          signal,
          cacheKey: diffCacheKey,
          isCacheable: (result) => !result.incomplete,
          fn: async (client) => {
            if (ctx.subRepo !== undefined) {
              const subRepo = ctx.subRepo;
              const canReviewSubRepo = supportsSubRepoGitTool(
                client.capabilities,
                client.rawTools,
                "review_changes",
              );
              if (requestedSourceKind === "working-tree") {
                if (
                  supportsSubRepoGitTool(
                    client.capabilities,
                    client.rawTools,
                    "read_workspace_changes",
                  )
                ) {
                  const snapshot = await readSubRepoWorkingTreeSnapshot(client, subRepo);
                  return { sources: snapshot.sources, incomplete: false };
                }
                if (!canReviewSubRepo) {
                  assertSubRepoGitToolSupported(
                    client.capabilities,
                    client.rawTools,
                    "read_workspace_changes",
                  );
                }
              } else if (!canReviewSubRepo) {
                if (
                  requestedSourceKind === "branch-range" ||
                  input.baseRef !== undefined ||
                  input.mergeBase !== undefined
                ) {
                  assertSubRepoGitToolSupported(
                    client.capabilities,
                    client.rawTools,
                    "review_changes",
                  );
                }
                const snapshot = await readSubRepoWorkingTreeSnapshot(client, subRepo);
                return { sources: snapshot.sources, incomplete: false };
              }
            }
            const explicitBaseIsHex =
              (input.mergeBase !== undefined && HEX_COMMIT_PATTERN.test(input.mergeBase)) ||
              (input.baseRef !== undefined && HEX_COMMIT_PATTERN.test(input.baseRef));
            const canUseGitLog =
              ctx.subRepo === undefined
                ? client.rawTools.has("read_git_log")
                : supportsSubRepoGitTool(client.capabilities, client.rawTools, "read_git_log");
            const shouldPrefetchGitLog =
              requestedSourceKind !== "working-tree" && !explicitBaseIsHex && canUseGitLog;

            const expectedTokens = parseCombinedSnapshotToken(clientSnapshotToken);
            let workspaceResult: Awaited<ReturnType<typeof readScopeWithPagination>>;
            let prefetchedLogPage: ParsedLogOutput | undefined;
            let prefetchedLogOtherError: unknown;
            if (shouldPrefetchGitLog) {
              const workspacePromise = readScopeWithPagination(
                client,
                { kind: "workspace" },
                undefined,
                false,
                expectedTokens.workspace,
              );
              const logPromise = client
                .callTool("read_git_log", {
                  limit: MAX_BRANCH_LOG_COMMITS,
                  first_parent: true,
                  ...(ctx.subRepo !== undefined ? { sub_repo: ctx.subRepo } : {}),
                })
                .then((out) => ({
                  value: parseReadGitLogRecord(out) as ParsedLogOutput | undefined,
                  evictableError: undefined as unknown,
                  otherError: undefined as unknown,
                }))
                .catch((err: unknown) => ({
                  value: undefined as ParsedLogOutput | undefined,
                  evictableError: isSessionEvictableError(err) ? err : undefined,
                  otherError:
                    !isSessionEvictableError(err) &&
                    !(err instanceof Error && userDetailByError.has(err))
                      ? err
                      : undefined,
                }));
              const [workspaceSettled, logSettled] = await Promise.allSettled([
                workspacePromise,
                logPromise,
              ]);
              if (workspaceSettled.status === "rejected") {
                throw workspaceSettled.reason;
              }
              if (logSettled.status === "rejected") {
                throw logSettled.reason;
              }
              if (logSettled.value.evictableError !== undefined) {
                throw logSettled.value.evictableError;
              }
              workspaceResult = workspaceSettled.value;
              prefetchedLogPage = logSettled.value.value;
              prefetchedLogOtherError = logSettled.value.otherError;
            } else {
              workspaceResult = await readScopeWithPagination(
                client,
                { kind: "workspace" },
                undefined,
                false,
                expectedTokens.workspace,
              );
            }
            if (workspaceResult.summary.nonGitProject) {
              return { sources: [], incomplete: false };
            }
            if (prefetchedLogOtherError !== undefined) {
              throw prefetchedLogOtherError;
            }

            let resultIncomplete = false;
            const sources: ReviewDiffPreviewSource[] = [];
            if (requestedSourceKind !== "branch-range") {
              const diffHash = hashReviewSource(workspaceResult.diff, workspaceResult.fileStats);
              sources.push({
                id: "working-tree",
                kind: "working-tree",
                title: "Uncommitted",
                baseRef: "HEAD",
                headRef: null,
                diff: workspaceResult.diff,
                files: workspaceResult.fileStats,
                diffHash: encodeDiffHashWithSnapshot(
                  diffHash,
                  workspaceResult.snapshotToken,
                  deferPatches || workspaceResult.truncated,
                ),
                truncated: workspaceResult.truncated,
                ...(deferPatches ? { patchesDeferred: true } : {}),
              });
            }

            if (requestedSourceKind !== "working-tree") {
              const explicitBaseRef = input.baseRef;
              let headCommit = workspaceResult.summary.headCommit ?? null;
              let baseCommit =
                input.mergeBase && HEX_COMMIT_PATTERN.test(input.mergeBase)
                  ? input.mergeBase
                  : explicitBaseRef && HEX_COMMIT_PATTERN.test(explicitBaseRef)
                    ? explicitBaseRef
                    : null;
              let resolvedBaseLabel: string | null = explicitBaseRef ?? null;
              let branchLabel: string | null = workspaceResult.summary.branch ?? null;
              let logTruncatedWithoutBase = false;

              if (!baseCommit || !headCommit) {
                const prefetchedHead =
                  prefetchedLogPage?.headCommit ?? prefetchedLogPage?.commits[0]?.sha ?? null;
                const matchingPrefetch =
                  prefetchedLogPage !== undefined &&
                  (headCommit === null || prefetchedHead === headCommit)
                    ? prefetchedLogPage
                    : undefined;
                const scan = await scanRemoteGitLogForBase({
                  client,
                  ...(ctx.subRepo !== undefined ? { subRepo: ctx.subRepo } : {}),
                  ...(explicitBaseRef !== undefined ? { explicitBaseRef } : {}),
                  initialBaseCommit: baseCommit,
                  initialHeadCommit: headCommit,
                  initialBranchLabel: branchLabel,
                  firstParent: true,
                  ...(matchingPrefetch !== undefined
                    ? { preloadedFirstPage: matchingPrefetch }
                    : {}),
                });
                baseCommit = scan.baseCommit;
                headCommit = scan.headCommit;
                branchLabel = scan.branchLabel;
                resolvedBaseLabel = scan.resolvedBaseLabel;
                logTruncatedWithoutBase = scan.logTruncatedWithoutBase;
                if (scan.resultIncomplete) resultIncomplete = true;
              }

              if (explicitBaseRef && !baseCommit) {
                baseCommit = await resolveRemoteBaseRefCommit({
                  client,
                  ...(ctx.subRepo !== undefined ? { subRepo: ctx.subRepo } : {}),
                  explicitBaseRef,
                });
                if (baseCommit) {
                  resolvedBaseLabel = explicitBaseRef;
                }
              }

              if (explicitBaseRef && !baseCommit) {
                throw makeUserGitError(
                  "Branch range comparison base could not be resolved on the remote runner.",
                );
              }

              if (!baseCommit || !headCommit || baseCommit === headCommit) {
                const diffHash = hashReviewSource(workspaceResult.diff, workspaceResult.fileStats);
                sources.push({
                  id: "branch-range",
                  kind: "branch-range",
                  title: resolvedBaseLabel ? `Changes vs ${resolvedBaseLabel}` : "Changes",
                  baseRef: resolvedBaseLabel,
                  headRef: branchLabel ?? headCommit ?? "HEAD",
                  ...(baseCommit && HEX_COMMIT_PATTERN.test(baseCommit)
                    ? { mergeBase: baseCommit }
                    : {}),
                  diff: workspaceResult.diff,
                  files: workspaceResult.fileStats,
                  diffHash: encodeDiffHashWithSnapshot(
                    diffHash,
                    workspaceResult.snapshotToken,
                    deferPatches || workspaceResult.truncated || logTruncatedWithoutBase,
                  ),
                  truncated: workspaceResult.truncated || logTruncatedWithoutBase,
                  ...(deferPatches ? { patchesDeferred: true } : {}),
                });
              } else {
                const workspaceOldPaths =
                  pathsFilter !== undefined
                    ? workspaceResult.rawStatFiles.flatMap((wStat) =>
                        wStat.oldPath && isSafeRelativePath(wStat.oldPath) ? [wStat.oldPath] : [],
                      )
                    : [];
                const committedPathsFilter =
                  pathsFilter !== undefined
                    ? Array.from(new Set([...pathsFilter, ...workspaceOldPaths]))
                    : undefined;
                const branchDiff = await readScopeWithPagination(
                  client,
                  {
                    kind: "committed",
                    base_commit: baseCommit,
                    head_commit: headCommit,
                  },
                  committedPathsFilter,
                  false,
                  expectedTokens.branch,
                );
                let branchWorkspaceStats = [...workspaceResult.rawStatFiles];
                let branchWorkspaceDiffs = [...workspaceResult.rawDiffFiles];
                let branchWorkspaceTruncated = workspaceResult.truncated;
                if (pathsFilter !== undefined) {
                  const extraWorkspacePaths = Array.from(
                    new Set(
                      branchDiff.rawStatFiles
                        .map((cStat) => cStat.path)
                        .filter(
                          (candidatePath) =>
                            isSafeRelativePath(candidatePath) &&
                            !pathsFilter.includes(candidatePath),
                        ),
                    ),
                  );
                  if (extraWorkspacePaths.length > 0) {
                    const extraWorkspace = await readScopeWithPagination(
                      client,
                      { kind: "workspace" },
                      extraWorkspacePaths,
                      true,
                      expectedTokens.workspace,
                    );
                    if (extraWorkspace.truncated) {
                      branchWorkspaceTruncated = true;
                    }
                    const seenStatKeys = new Set(
                      branchWorkspaceStats.map(
                        (stat) =>
                          `${stat.path}\0${stat.oldPath ?? ""}\0${stat.status}\0${stat.kind}`,
                      ),
                    );
                    for (const stat of extraWorkspace.rawStatFiles) {
                      const key = `${stat.path}\0${stat.oldPath ?? ""}\0${stat.status}\0${stat.kind}`;
                      if (!seenStatKeys.has(key)) {
                        seenStatKeys.add(key);
                        branchWorkspaceStats.push(stat);
                      }
                    }
                    const seenDiffKeys = new Set(
                      branchWorkspaceDiffs.map((df) => `${df.path}\0${df.oldPath ?? ""}`),
                    );
                    for (const df of extraWorkspace.rawDiffFiles) {
                      const key = `${df.path}\0${df.oldPath ?? ""}`;
                      if (!seenDiffKeys.has(key)) {
                        seenDiffKeys.add(key);
                        branchWorkspaceDiffs.push(df);
                      }
                    }
                  }
                }
                const cStatByHead = new Map<string, ParsedReviewFileStat>();
                for (const cStat of branchDiff.rawStatFiles) {
                  cStatByHead.set(cStat.path, cStat);
                }
                const renamedSourcePaths = new Set<string>();
                for (const wStat of branchWorkspaceStats) {
                  if (wStat.status === "renamed" && wStat.oldPath) {
                    renamedSourcePaths.add(wStat.oldPath);
                  }
                }
                const wStatByHead = new Map<string, ParsedReviewFileStat>();
                const recreatedAtOriginStats: ParsedReviewFileStat[] = [];
                for (const wStat of branchWorkspaceStats) {
                  if (wStat.oldPath === null && renamedSourcePaths.has(wStat.path)) {
                    recreatedAtOriginStats.push(wStat);
                  } else {
                    wStatByHead.set(wStat.oldPath ?? wStat.path, wStat);
                  }
                }
                const cDiffByHead = new Map<string, ParsedReviewDiffFile>();
                for (const cDf of branchDiff.rawDiffFiles) {
                  cDiffByHead.set(cDf.path, cDf);
                }
                const wDiffByHead = new Map<string, ParsedReviewDiffFile>();
                const recreatedAtOriginDiffs = new Map<string, ParsedReviewDiffFile>();
                for (const wDf of branchWorkspaceDiffs) {
                  if (wDf.oldPath === null && renamedSourcePaths.has(wDf.path)) {
                    recreatedAtOriginDiffs.set(wDf.path, wDf);
                  } else {
                    wDiffByHead.set(wDf.oldPath ?? wDf.path, wDf);
                  }
                }

                const overlappingHeadPaths = Array.from(cStatByHead.keys()).filter((headPath) =>
                  wStatByHead.has(headPath),
                );
                let overlapCommittedDiffs = cDiffByHead;
                let overlapWorkspaceDiffs = wDiffByHead;
                let overlapTruncated = false;
                if (deferPatches && !ignoreWhitespace && overlappingHeadPaths.length > 0) {
                  const maxOverlapPaths = 256;
                  const overlapChunkSize = 64;
                  if (overlappingHeadPaths.length > maxOverlapPaths) {
                    overlapTruncated = true;
                    resultIncomplete = true;
                  }
                  const targetOverlapPaths = overlappingHeadPaths.slice(0, maxOverlapPaths);
                  overlapCommittedDiffs = new Map<string, ParsedReviewDiffFile>();
                  overlapWorkspaceDiffs = new Map<string, ParsedReviewDiffFile>();
                  for (
                    let offset = 0;
                    offset < targetOverlapPaths.length;
                    offset += overlapChunkSize
                  ) {
                    const chunk = targetOverlapPaths.slice(offset, offset + overlapChunkSize);
                    const cOverlapPaths = Array.from(
                      new Set(
                        chunk.flatMap((p) => {
                          const c = cStatByHead.get(p)!;
                          return c.oldPath ? [c.path, c.oldPath] : [c.path];
                        }),
                      ),
                    );
                    const wOverlapPaths = Array.from(
                      new Set(
                        chunk.flatMap((p) => {
                          const w = wStatByHead.get(p)!;
                          return w.oldPath ? [w.path, w.oldPath] : [w.path];
                        }),
                      ),
                    );
                    const [cOverlap, wOverlap] = await Promise.all([
                      readScopeWithPagination(
                        client,
                        { kind: "committed", base_commit: baseCommit, head_commit: headCommit },
                        cOverlapPaths,
                        true,
                      ),
                      readScopeWithPagination(client, { kind: "workspace" }, wOverlapPaths, true),
                    ]);
                    if (cOverlap.truncated || wOverlap.truncated) {
                      overlapTruncated = true;
                      resultIncomplete = true;
                    }
                    for (const df of cOverlap.rawDiffFiles) {
                      overlapCommittedDiffs.set(df.path, df);
                    }
                    for (const df of wOverlap.rawDiffFiles) {
                      if (df.oldPath === null && renamedSourcePaths.has(df.path)) {
                        recreatedAtOriginDiffs.set(df.path, df);
                      } else {
                        overlapWorkspaceDiffs.set(df.oldPath ?? df.path, df);
                      }
                    }
                  }
                }

                const orderedHeadKeys = [
                  ...cStatByHead.keys(),
                  ...Array.from(wStatByHead.keys()).filter(
                    (headPath) => !cStatByHead.has(headPath),
                  ),
                ];
                const combinedFileStats: ReviewDiffFileStat[] = [];
                const combinedDiffFiles: ParsedReviewDiffFile[] = [];

                for (const headPath of orderedHeadKeys) {
                  const cStat = cStatByHead.get(headPath);
                  const wStat = wStatByHead.get(headPath);
                  if (cStat && !wStat) {
                    combinedFileStats.push({
                      path: cStat.path,
                      previousPath:
                        cStat.oldPath !== null && isSafeRelativePath(cStat.oldPath)
                          ? cStat.oldPath
                          : null,
                      changeType: mapReviewChangeType(cStat),
                      additions: cStat.additions,
                      deletions: cStat.deletions,
                    });
                    const cDf = cDiffByHead.get(headPath);
                    if (cDf) combinedDiffFiles.push(cDf);
                    continue;
                  }
                  if (!cStat && wStat) {
                    combinedFileStats.push({
                      path: wStat.path,
                      previousPath:
                        wStat.oldPath !== null && isSafeRelativePath(wStat.oldPath)
                          ? wStat.oldPath
                          : null,
                      changeType: mapReviewChangeType(wStat),
                      additions: wStat.additions,
                      deletions: wStat.deletions,
                    });
                    const wDf = wDiffByHead.get(headPath);
                    if (wDf) combinedDiffFiles.push(wDf);
                    continue;
                  }
                  if (cStat && wStat) {
                    const existedInBase = cStat.status !== "added" && cStat.kind !== "untracked";
                    if (!existedInBase && wStat.status === "deleted") {
                      continue;
                    }
                    const finalOldPath = !existedInBase
                      ? wStat.path
                      : (cStat.oldPath ?? cStat.path);
                    const finalNewPath =
                      existedInBase && wStat.status === "deleted" ? finalOldPath : wStat.path;
                    const finalStatus = !existedInBase
                      ? "added"
                      : wStat.status === "deleted"
                        ? "deleted"
                        : finalOldPath !== finalNewPath
                          ? "renamed"
                          : "modified";
                    const cDf = overlapCommittedDiffs.get(headPath);
                    const wDf = overlapWorkspaceDiffs.get(headPath);
                    const cStatAdditions = cStat.status === "deleted" ? 0 : cStat.additions;
                    const cStatDeletions =
                      cStat.status === "added" || cStat.kind === "untracked" ? 0 : cStat.deletions;
                    const wStatAdditions = wStat.status === "deleted" ? 0 : wStat.additions;
                    const wStatDeletions =
                      wStat.status === "added" || wStat.kind === "untracked" ? 0 : wStat.deletions;
                    if (cDf || wDf) {
                      const cRawCounts = cDf
                        ? countHunkDiffChanges(cDf.hunks)
                        : { additions: 0, deletions: 0 };
                      const wRawCounts = wDf
                        ? countHunkDiffChanges(wDf.hunks)
                        : { additions: 0, deletions: 0 };
                      const cPatchComplete =
                        cDf !== undefined &&
                        !cDf.hunks.some((h) => h.truncated) &&
                        cRawCounts.additions >= cStatAdditions &&
                        cRawCounts.deletions >= cStatDeletions &&
                        (cStat.status !== "modified" || cDf.hunks.length > 0);
                      const wPatchComplete =
                        wDf !== undefined &&
                        !wDf.hunks.some((h) => h.truncated) &&
                        wRawCounts.additions >= wStatAdditions &&
                        wRawCounts.deletions >= wStatDeletions &&
                        (wStat.status !== "modified" || wDf.hunks.length > 0);
                      if (!cPatchComplete || !wPatchComplete) {
                        overlapTruncated = true;
                        resultIncomplete = true;
                      }
                      let outFile: ParsedReviewDiffFile;
                      let totalAdditions: number;
                      let totalDeletions: number;
                      if ((!cPatchComplete || !wPatchComplete) && finalStatus === "deleted") {
                        outFile = {
                          path: finalNewPath,
                          oldPath: finalOldPath,
                          status: finalStatus,
                          hunks: [],
                        };
                        totalAdditions = 0;
                        totalDeletions = Math.max(
                          0,
                          wStatDeletions + cStatDeletions - cStatAdditions,
                        );
                      } else if ((!cPatchComplete || !wPatchComplete) && finalStatus === "added") {
                        outFile = {
                          path: finalNewPath,
                          oldPath: finalOldPath,
                          status: finalStatus,
                          hunks: [],
                        };
                        totalAdditions = Math.max(
                          0,
                          cStatAdditions + wStatAdditions - wStatDeletions,
                        );
                        totalDeletions = 0;
                      } else {
                        const unseenAdditions =
                          Math.max(0, cStatAdditions - cRawCounts.additions) +
                          Math.max(0, wStatAdditions - wRawCounts.additions);
                        const unseenDeletions =
                          Math.max(0, cStatDeletions - cRawCounts.deletions) +
                          Math.max(0, wStatDeletions - wRawCounts.deletions);
                        const composed = composeOverlappingDiffFiles(
                          cDf,
                          wDf,
                          finalOldPath,
                          finalNewPath,
                          finalStatus,
                        );
                        outFile = composed.file;
                        totalAdditions = composed.additions + unseenAdditions;
                        totalDeletions = composed.deletions + unseenDeletions;
                        if (
                          cPatchComplete &&
                          wPatchComplete &&
                          ((cDf?.hunks.length ?? 0) > 0 || (wDf?.hunks.length ?? 0) > 0) &&
                          finalStatus === "modified" &&
                          outFile.hunks.length === 0 &&
                          finalOldPath === finalNewPath &&
                          totalAdditions === 0 &&
                          totalDeletions === 0
                        ) {
                          continue;
                        }
                      }
                      const statEntry: ParsedReviewFileStat = {
                        path: finalNewPath,
                        oldPath: finalOldPath !== finalNewPath ? finalOldPath : null,
                        status: finalStatus,
                        kind: cStat.kind,
                        additions: totalAdditions,
                        deletions: totalDeletions,
                      };
                      combinedFileStats.push({
                        path: finalNewPath,
                        previousPath: statEntry.oldPath,
                        changeType: mapReviewChangeType(statEntry),
                        additions: totalAdditions,
                        deletions: totalDeletions,
                      });
                      if (!deferPatches || ignoreWhitespace) {
                        combinedDiffFiles.push(outFile);
                      }
                    } else {
                      overlapTruncated = true;
                      resultIncomplete = true;
                      const totalAdditions =
                        finalStatus === "deleted"
                          ? 0
                          : finalStatus === "added"
                            ? Math.max(0, cStatAdditions + wStatAdditions - wStatDeletions)
                            : cStatAdditions + wStatAdditions;
                      const totalDeletions =
                        finalStatus === "added"
                          ? 0
                          : finalStatus === "deleted"
                            ? Math.max(0, wStatDeletions + cStatDeletions - cStatAdditions)
                            : cStatDeletions + wStatDeletions;
                      const statEntry: ParsedReviewFileStat = {
                        path: finalNewPath,
                        oldPath: finalOldPath !== finalNewPath ? finalOldPath : null,
                        status: finalStatus,
                        kind: cStat.kind,
                        additions: totalAdditions,
                        deletions: totalDeletions,
                      };
                      combinedFileStats.push({
                        path: finalNewPath,
                        previousPath: statEntry.oldPath,
                        changeType: mapReviewChangeType(statEntry),
                        additions: statEntry.additions,
                        deletions: statEntry.deletions,
                      });
                    }
                  }
                }

                for (const rStat of recreatedAtOriginStats) {
                  combinedFileStats.push({
                    path: rStat.path,
                    previousPath: null,
                    changeType: mapReviewChangeType(rStat),
                    additions: rStat.additions,
                    deletions: rStat.deletions,
                  });
                  const rDf = recreatedAtOriginDiffs.get(rStat.path);
                  if (rDf && (!deferPatches || ignoreWhitespace)) combinedDiffFiles.push(rDf);
                }

                const filteredFileStats =
                  pathsFilter !== undefined
                    ? combinedFileStats.filter(
                        (stat) =>
                          pathsFilter.includes(stat.path) ||
                          (stat.previousPath !== null && pathsFilter.includes(stat.previousPath)),
                      )
                    : combinedFileStats;
                const filteredDiffFiles =
                  pathsFilter !== undefined
                    ? combinedDiffFiles.filter(
                        (df) =>
                          pathsFilter.includes(df.path) ||
                          (df.oldPath !== null && pathsFilter.includes(df.oldPath)),
                      )
                    : combinedDiffFiles;

                const branchAnyTruncated =
                  branchDiff.truncated || branchWorkspaceTruncated || overlapTruncated;
                const finalBranchView = ignoreWhitespace
                  ? applyIgnoreWhitespaceToReviewFiles(
                      filteredFileStats,
                      filteredDiffFiles,
                      branchAnyTruncated,
                    )
                  : { fileStats: filteredFileStats, diffFiles: filteredDiffFiles };
                const redactedCombinedDiffs = redactDiffFiles(finalBranchView.diffFiles, (text) =>
                  client.redactDisplayText(text, "source"),
                );
                const synthesized = deferPatches
                  ? { diff: "", truncated: false }
                  : synthesizeUnifiedDiff(redactedCombinedDiffs);
                const diffHash = hashReviewSource(synthesized.diff, finalBranchView.fileStats);
                sources.push({
                  id: "branch-range",
                  kind: "branch-range",
                  title: resolvedBaseLabel ? `Changes vs ${resolvedBaseLabel}` : "Changes",
                  baseRef: resolvedBaseLabel,
                  headRef: branchLabel ?? headCommit,
                  ...(HEX_COMMIT_PATTERN.test(baseCommit) ? { mergeBase: baseCommit } : {}),
                  diff: synthesized.diff,
                  files: finalBranchView.fileStats,
                  diffHash: encodeDiffHashWithSnapshot(
                    diffHash,
                    workspaceResult.snapshotToken || branchDiff.snapshotToken
                      ? JSON.stringify({
                          ws: workspaceResult.snapshotToken ?? null,
                          br: branchDiff.snapshotToken ?? null,
                        })
                      : undefined,
                    deferPatches ||
                      branchDiff.truncated ||
                      branchWorkspaceTruncated ||
                      synthesized.truncated ||
                      overlapTruncated,
                  ),
                  truncated:
                    branchDiff.truncated ||
                    branchWorkspaceTruncated ||
                    synthesized.truncated ||
                    overlapTruncated,
                  ...(deferPatches ? { patchesDeferred: true } : {}),
                });
              }
            }

            return {
              sources: input.sourceKind
                ? sources.filter((source) => source.kind === input.sourceKind)
                : sources,
              incomplete: resultIncomplete,
            };
          },
          opDiag: {
            phase: "read_diff_preview",
            fileCount: (res) => res.sources.reduce((sum, src) => sum + (src.files?.length ?? 0), 0),
          },
        }),
      catch: (cause) =>
        makeGitCommandError(
          "RemoteGitAdapter.getDiffPreview",
          "remote review_changes",
          input.cwd,
          resolveGitErrorDetail(cause, "Failed to read remote review diff preview."),
          cause,
        ),
    });

    return {
      cwd: input.cwd,
      generatedAt: yield* DateTime.now,
      sources: rawResult.sources,
      ...(rawResult.incomplete ? { incomplete: true } : {}),
    };
  },
);

export const readRemoteDiffFileContentsIfRemote = Effect.fn("RemoteGitAdapter.getDiffFileContents")(
  function* (
    input: ReviewDiffFileContentsInput,
    options?: RemoteGitTransportOptions & {
      readonly lineRange?: { readonly startLine: number; readonly endLine: number } | undefined;
    },
  ): Effect.fn.Return<ReviewDiffFileContentsResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.getDiffFileContents",
      "remote read_git_blob",
      input.cwd,
      "read_file_contents",
      options?.capturedServices,
      options?.diag,
      { allowSubRepo: true },
    );
    if (!ctx) return null;

    if (!isSafeRelativePath(input.oldPath) || !isSafeRelativePath(input.newPath)) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.getDiffFileContents",
        "remote read_git_blob",
        input.cwd,
        "Diff file paths must be workspace-relative.",
      );
    }

    return yield* Effect.tryPromise({
      try: (signal) =>
        withReadOnlyMcpClient(
          ctx,
          options?.transport,
          signal,
          async (client) => {
            const subRepo = ctx.subRepo;
            if (
              subRepo !== undefined &&
              (input.sourceKind === "commit" || input.changeType !== "new")
            ) {
              assertSubRepoGitToolSupported(client.capabilities, client.rawTools, "read_git_blob");
            }
            const RUNNER_MAX_BLOB_BYTES = 180 * 1024;
            const requestedLineRange =
              options?.lineRange !== undefined &&
              options.lineRange.startLine >= 1 &&
              options.lineRange.endLine >= options.lineRange.startLine
                ? options.lineRange
                : undefined;

            const sliceLinesIfRequested = (text: string): string => {
              if (!requestedLineRange) return text;
              const lines = text === "" ? [] : text.split(/(?<=\n)/);
              return lines
                .slice(requestedLineRange.startLine - 1, requestedLineRange.endLine)
                .join("");
            };

            const countTextLines = (text: string): number => {
              if (text.length === 0) return 0;
              let count = 0;
              for (let i = 0; i < text.length; i += 1) {
                if (text.charCodeAt(i) === 10) count += 1;
              }
              return text.endsWith("\n") ? count : count + 1;
            };

            const extractResolvedBlobCommit = (
              record: Readonly<Record<string, unknown>>,
            ): string | null => {
              if (typeof record.commit !== "string") return null;
              const normalized = record.commit.trim().toLowerCase();
              return HEX_COMMIT_PATTERN.test(normalized) ? normalized : null;
            };

            const extractOptionalNonNegativeInt = (value: unknown): number | null =>
              typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

            const readBlobRangeChunked = async (
              commit: string,
              filePath: string,
              rangeStart: number,
              rangeEnd?: number,
              initialPinnedCommit?: string | null,
              initialExpectedByteLength?: number | null,
            ): Promise<string> => {
              const chunks: string[] = [];
              let totalBytes = 0;
              let cursor = rangeStart;
              let pinnedCommit: string | null =
                initialPinnedCommit ??
                (HEX_COMMIT_PATTERN.test(commit.toLowerCase()) ? commit.toLowerCase() : null);
              let expectedFileByteLength: number | null = initialExpectedByteLength ?? null;
              const isWholeFileRead = rangeStart === 1 && rangeEnd === undefined;

              for (let step = 0; step < MAX_EXPAND_FILE_CHUNKS; step += 1) {
                const endLine =
                  rangeEnd !== undefined
                    ? Math.min(rangeEnd, cursor + EXPAND_FILE_CHUNK_LINES - 1)
                    : cursor + EXPAND_FILE_CHUNK_LINES - 1;
                const chunkOut = await client.readGitBlob({
                  commit: pinnedCommit ?? commit,
                  path: filePath,
                  startLine: cursor,
                  endLine,
                  maxResultBytes: RUNNER_MAX_BLOB_BYTES,
                  ...(subRepo !== undefined ? { subRepo } : {}),
                });
                if (typeof chunkOut.text !== "string") {
                  throw new Error("Remote git blob response missing text.");
                }
                const responseCommit = extractResolvedBlobCommit(chunkOut);
                if (responseCommit !== null) {
                  if (pinnedCommit !== null && responseCommit !== pinnedCommit) {
                    throw makeUserGitError(
                      "Remote git commit changed while reading file contents. Refresh and try again.",
                    );
                  }
                  pinnedCommit = responseCommit;
                }
                const responseByteLength = extractOptionalNonNegativeInt(chunkOut.byte_length);
                if (responseByteLength !== null) {
                  if (
                    expectedFileByteLength !== null &&
                    responseByteLength !== expectedFileByteLength
                  ) {
                    throw makeUserGitError(
                      "Remote git commit changed while reading file contents. Refresh and try again.",
                    );
                  }
                  expectedFileByteLength = responseByteLength;
                }
                const returnedStart = extractOptionalNonNegativeInt(chunkOut.start_line);
                const returnedEnd = extractOptionalNonNegativeInt(chunkOut.end_line);
                const totalLines = extractOptionalNonNegativeInt(chunkOut.total_lines);
                // Legacy runners/mocks that omit range metadata and report truncated=true cannot be chunked safely.
                if (returnedStart === null && returnedEnd === null) {
                  if (chunkOut.truncated === true) {
                    throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                  }
                  if (
                    Buffer.byteLength(chunkOut.text, "utf8") > MAX_EXPAND_FILE_MEMORY_GUARD_BYTES
                  ) {
                    throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                  }
                  return sliceLinesIfRequested(chunkOut.text);
                }
                if (returnedStart !== null && returnedStart > 0 && returnedStart !== cursor) {
                  throw makeUserGitError(
                    "Remote file chunk offset mismatch while reading file contents.",
                  );
                }
                if (
                  chunkOut.text.length > 0 &&
                  pinnedCommit !== null &&
                  responseCommit === null &&
                  initialPinnedCommit !== undefined
                ) {
                  throw makeUserGitError(
                    "Remote git commit changed while reading file contents. Refresh and try again.",
                  );
                }
                if (chunkOut.text.length > 0 && (returnedStart === null || returnedStart === 0)) {
                  throw makeUserGitError(
                    "Remote file chunk offset mismatch while reading file contents.",
                  );
                }
                const chunkBytes = Buffer.byteLength(chunkOut.text, "utf8");
                // Detect mid-line byte truncation regardless of runner byte ceiling (80 KiB hex fallback or 180 KiB cap):
                // a non-final single-line chunk that does not end with '\n' was cut mid-line by the runner.
                if (
                  returnedStart !== null &&
                  returnedEnd !== null &&
                  returnedStart === returnedEnd &&
                  chunkOut.truncated === true &&
                  !chunkOut.text.endsWith("\n") &&
                  (totalLines === null || returnedEnd < totalLines)
                ) {
                  throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                }
                totalBytes += chunkBytes;
                if (totalBytes > MAX_EXPAND_FILE_MEMORY_GUARD_BYTES) {
                  throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                }
                // Runner's read_git_blob preserves each line's original newline, so concatenate verbatim.
                chunks.push(chunkOut.text);
                const effectiveGoal =
                  rangeEnd !== undefined
                    ? totalLines !== null
                      ? Math.min(rangeEnd, totalLines)
                      : rangeEnd
                    : totalLines;
                const finishChunked = (): string => {
                  if (
                    isWholeFileRead &&
                    expectedFileByteLength !== null &&
                    totalBytes !== expectedFileByteLength
                  ) {
                    throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                  }
                  return chunks.join("");
                };
                if (returnedEnd === null || returnedEnd === 0) {
                  if (
                    chunkOut.truncated === true &&
                    effectiveGoal !== null &&
                    cursor <= effectiveGoal
                  ) {
                    throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                  }
                  return finishChunked();
                }
                if (returnedEnd < cursor) {
                  throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                }
                if (effectiveGoal !== null && returnedEnd >= effectiveGoal) {
                  return finishChunked();
                }
                if (
                  effectiveGoal === null &&
                  chunkOut.truncated !== true &&
                  returnedEnd < endLine
                ) {
                  return finishChunked();
                }
                cursor = returnedEnd + 1;
              }
              throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
            };

            const readBlobChecked = async (commit: string, filePath: string): Promise<string> => {
              if (subRepo !== undefined) {
                assertSubRepoGitToolSupported(
                  client.capabilities,
                  client.rawTools,
                  "read_git_blob",
                );
              }
              if (requestedLineRange !== undefined) {
                const rangedText = await readBlobRangeChunked(
                  commit,
                  filePath,
                  requestedLineRange.startLine,
                  requestedLineRange.endLine,
                );
                return client.redactDisplayText(rangedText, "source");
              }

              const firstBlob = await client.readGitBlob({
                commit,
                path: filePath,
                maxResultBytes: RUNNER_MAX_BLOB_BYTES,
                ...(subRepo !== undefined ? { subRepo } : {}),
              });
              if (typeof firstBlob.text !== "string") {
                throw new Error("Remote git blob response missing text.");
              }
              const firstByteLength = extractOptionalNonNegativeInt(firstBlob.byte_length);
              if (firstBlob.truncated !== true) {
                const actualBytes = Buffer.byteLength(firstBlob.text, "utf8");
                if (
                  actualBytes > MAX_EXPAND_FILE_MEMORY_GUARD_BYTES ||
                  (firstByteLength !== null && actualBytes !== firstByteLength)
                ) {
                  throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                }
                return client.redactDisplayText(firstBlob.text, "source");
              }

              // Runner clamped full blob (80 KiB hex fallback or 180 KiB cap): pin the resolved immutable
              // commit SHA from the probe response so subsequent chunks never mix two commits.
              const pinnedCommit = extractResolvedBlobCommit(firstBlob);
              const fullText = await readBlobRangeChunked(
                pinnedCommit ?? commit,
                filePath,
                1,
                undefined,
                pinnedCommit,
                firstByteLength,
              );
              return client.redactDisplayText(fullText, "source");
            };

            const readWorkingTreeChecked = async (filePath: string): Promise<string> => {
              const useSubRepoFileConfinement =
                subRepo !== undefined &&
                supportsSubRepoFileTool(client.capabilities, client.rawTools, "read_files");
              const targetPath =
                subRepo !== undefined && !useSubRepoFileConfinement
                  ? `${subRepo}/${filePath}`
                  : filePath;
              if (subRepo !== undefined) {
                if (!isSafeRelativePath(targetPath)) {
                  throw makeUserGitError("Diff file paths must be workspace-relative.");
                }
                if (
                  !useSubRepoFileConfinement &&
                  !supportsSubRepoGitTool(client.capabilities, client.rawTools, "read_git_blob") &&
                  !supportsSubRepoGitTool(
                    client.capabilities,
                    client.rawTools,
                    "read_workspace_changes",
                  ) &&
                  !supportsSubRepoGitTool(client.capabilities, client.rawTools, "review_changes")
                ) {
                  assertSubRepoGitToolSupported(
                    client.capabilities,
                    client.rawTools,
                    "read_git_blob",
                  );
                }
              }

              const readFileChunk = async (
                startLine?: number,
                limit?: number,
                expectedReadRevision?: number,
              ): Promise<{
                readonly text: string;
                readonly hasMore: boolean;
                readonly nextStartLine: number | null;
                readonly readRevision: number | null;
              }> => {
                // Runner ReadFilesItem uses deny_unknown_fields: only path, start_line, limit, expected_read_revision.
                const itemReq: Record<string, unknown> = {
                  path: targetPath,
                  ...(startLine !== undefined ? { start_line: startLine } : {}),
                  ...(limit !== undefined ? { limit } : {}),
                  ...(expectedReadRevision !== undefined
                    ? { expected_read_revision: expectedReadRevision }
                    : {}),
                };
                const filesOutput = await client.readFiles({
                  ...(useSubRepoFileConfinement ? { sub_repo: subRepo } : {}),
                  items: [itemReq],
                  with_line_numbers: false,
                });
                const items = Array.isArray(filesOutput.items) ? filesOutput.items : undefined;
                const first = items ? asJsonRecord(items[0]) : undefined;
                const itemOut = first?.success === true ? asJsonRecord(first.output) : undefined;
                if (!itemOut || typeof itemOut.text !== "string") {
                  throw new Error("Remote file response missing text.");
                }
                const explicitNext =
                  typeof itemOut.next_start_line === "number" &&
                  Number.isSafeInteger(itemOut.next_start_line) &&
                  itemOut.next_start_line >= 1
                    ? itemOut.next_start_line
                    : typeof itemOut.end_line === "number" &&
                        Number.isSafeInteger(itemOut.end_line) &&
                        itemOut.end_line >= 1
                      ? itemOut.end_line + 1
                      : null;
                const readRevision =
                  typeof itemOut.read_revision === "number" &&
                  Number.isSafeInteger(itemOut.read_revision) &&
                  itemOut.read_revision >= 1
                    ? itemOut.read_revision
                    : null;
                return {
                  text: itemOut.text,
                  hasMore: itemOut.has_more === true,
                  nextStartLine: explicitNext,
                  readRevision,
                };
              };

              if (requestedLineRange !== undefined) {
                const rangeCount = requestedLineRange.endLine - requestedLineRange.startLine + 1;
                const chunk = await readFileChunk(requestedLineRange.startLine, rangeCount);
                if (Buffer.byteLength(chunk.text, "utf8") > MAX_EXPAND_FILE_MEMORY_GUARD_BYTES) {
                  throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                }
                return client.redactDisplayText(chunk.text, "source");
              }

              const firstChunk = await readFileChunk(1, EXPAND_FILE_CHUNK_LINES);
              let totalBytes = Buffer.byteLength(firstChunk.text, "utf8");
              if (totalBytes > MAX_EXPAND_FILE_MEMORY_GUARD_BYTES) {
                throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
              }
              if (!firstChunk.hasMore) {
                return client.redactDisplayText(firstChunk.text, "source");
              }

              const chunks: string[] = [firstChunk.text];
              const pinnedRevision = firstChunk.readRevision ?? undefined;
              let nextLine =
                firstChunk.nextStartLine ?? Math.max(1, countTextLines(firstChunk.text) + 1);
              let previousChunkText = firstChunk.text;
              let remaining = true;
              for (let step = 1; step < MAX_EXPAND_FILE_CHUNKS && remaining; step += 1) {
                const nextChunk = await readFileChunk(
                  nextLine,
                  EXPAND_FILE_CHUNK_LINES,
                  pinnedRevision,
                );
                const chunkBytes = Buffer.byteLength(nextChunk.text, "utf8");
                const hasCursorProgress =
                  nextChunk.nextStartLine !== null && nextChunk.nextStartLine > nextLine;
                if (
                  (chunkBytes === 0 && !hasCursorProgress && nextChunk.hasMore) ||
                  (nextChunk.hasMore &&
                    nextChunk.text === previousChunkText &&
                    nextChunk.nextStartLine === null)
                ) {
                  throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                }
                totalBytes += chunkBytes;
                if (totalBytes > MAX_EXPAND_FILE_MEMORY_GUARD_BYTES) {
                  throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                }
                chunks.push(nextChunk.text);
                previousChunkText = nextChunk.text;
                remaining = nextChunk.hasMore;
                if (remaining) {
                  const advancedLine =
                    nextChunk.nextStartLine ??
                    nextLine + Math.max(1, countTextLines(nextChunk.text));
                  if (advancedLine <= nextLine) {
                    throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
                  }
                  nextLine = advancedLine;
                }
              }
              if (remaining) {
                throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
              }
              // Runner read_files joins lines within each chunk with '\n', so trailing '\n' in a chunk
              // represents a trailing blank line; always join chunks with '\n' to preserve blank lines.
              return client.redactDisplayText(chunks.join("\n"), "source");
            };

            const normalizeRevision = (ref: string | null): string | undefined => {
              if (!ref) return undefined;
              if (ref === "HEAD") return "HEAD";
              const lower = ref.toLowerCase();
              if (SHA256_COMMIT_PATTERN.test(lower)) {
                throw makeUserGitError(
                  "SHA-256 Git commit IDs are not supported by this remote runner.",
                );
              }
              return SHA1_COMMIT_PATTERN.test(lower) ? lower : undefined;
            };

            if (input.sourceKind === "commit") {
              const headRevision = normalizeRevision(input.headRef);
              const baseRevision = normalizeRevision(input.baseRef);
              if (input.changeType !== "deleted" && !headRevision) {
                throw makeUserGitError("Selected commit is invalid or no longer available.");
              }
              if (input.changeType !== "new" && !baseRevision) {
                throw makeUserGitError("Selected commit parent is invalid or unavailable.");
              }
              const [oldContents, newContents] = await Promise.all([
                input.changeType === "new" || !baseRevision || baseRevision === EMPTY_GIT_TREE_SHA1
                  ? Promise.resolve("")
                  : readBlobChecked(baseRevision, input.oldPath),
                input.changeType === "deleted" || !headRevision
                  ? Promise.resolve("")
                  : readBlobChecked(headRevision, input.newPath),
              ]);
              return { oldContents, newContents } satisfies ReviewDiffFileContentsResult;
            }

            let oldRevision: string | undefined;
            if (input.changeType !== "new") {
              if (input.sourceKind === "working-tree") {
                oldRevision = normalizeRevision(input.baseRef ?? "HEAD");
                if (!oldRevision) {
                  throw makeUserGitError("Working-tree base revision is invalid.");
                }
              } else {
                oldRevision = normalizeRevision(input.baseRef);
                if (!oldRevision) {
                  const scan = await scanRemoteGitLogForBase({
                    client,
                    ...(subRepo !== undefined ? { subRepo } : {}),
                    ...(input.baseRef ? { explicitBaseRef: input.baseRef } : {}),
                    firstParent: true,
                  });
                  oldRevision = scan.baseCommit ?? undefined;
                  if (!oldRevision) {
                    throw makeUserGitError(
                      "Branch range comparison base could not be resolved on the remote runner.",
                    );
                  }
                }
              }
            }

            const [oldContents, newContents] = await Promise.all([
              input.changeType === "new" || !oldRevision
                ? Promise.resolve("")
                : readBlobChecked(oldRevision, input.oldPath),
              input.changeType === "deleted"
                ? Promise.resolve("")
                : readWorkingTreeChecked(input.newPath),
            ]);
            return { oldContents, newContents } satisfies ReviewDiffFileContentsResult;
          },
          options?.enableSessionPool,
          {
            phase: "read_file_contents",
          },
        ),
      catch: (cause) =>
        makeGitCommandError(
          "RemoteGitAdapter.getDiffFileContents",
          "remote read_git_blob",
          input.cwd,
          resolveGitErrorDetail(cause, "Failed to read remote file contents."),
          cause,
        ),
    });
  },
);

export interface CaptureRemoteCheckpointResult {
  readonly checkpointId: string;
  readonly turnId: string;
  readonly treeOid: string;
  readonly commitOid: string | null;
  readonly refName: string | null;
}

export interface RestoreRemoteCheckpointResult {
  readonly checkpointId: string;
  readonly turnId: string;
  readonly restored: true;
}

export interface DeleteRemoteCheckpointsResult {
  readonly deletedCount: number;
  readonly keptCount: number | null;
}

export interface PrepareRemoteManagedWorktreeResult {
  readonly remoteProjectId: string;
  readonly path: string | null;
}

export interface RemoveRemoteManagedWorktreeResult {
  readonly removed: true;
}

const SAFE_CHECKPOINT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_RUNNER_TURN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_WORKTREE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Exceeds Runner's 60s CHECKPOINT_OP_WAIT_SECS so hub HTTP calls do not time out prematurely.
const HUB_INTERNAL_RPC_TIMEOUT_MS = 70_000;

export function toRemoteCheckpointTurnId(checkpointId: string): string {
  const trimmed = checkpointId.trim();
  if (
    SAFE_RUNNER_TURN_ID_PATTERN.test(trimmed) &&
    !trimmed.endsWith(".") &&
    !trimmed.endsWith(".lock") &&
    !trimmed.includes("..")
  ) {
    return trimmed;
  }
  const digest = NodeCrypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 40);
  return `cp-${digest}`;
}

function normalizeManagedWorktreeProjectId(rawId: unknown, runnerId: string): string | null {
  if (typeof rawId !== "string") return null;
  const trimmed = rawId.trim();
  if (trimmed.length === 0 || trimmed.includes("..")) return null;
  const prefix = `agent:${runnerId}:`;
  if (trimmed.startsWith(prefix)) {
    const segment = trimmed.slice(prefix.length);
    return SAFE_WORKTREE_SEGMENT_PATTERN.test(segment) && !segment.includes("..") ? trimmed : null;
  }
  if (SAFE_WORKTREE_SEGMENT_PATTERN.test(trimmed)) {
    return `${prefix}${trimmed}`;
  }
  return null;
}

export const probeRemoteCheckpointsSupportedIfRemote = Effect.fn(
  "RemoteGitAdapter.probeRemoteCheckpointsSupported",
)(function* (
  cwd: string,
  options?: RemoteGitTransportOptions,
): Effect.fn.Return<boolean | null, GitCommandError> {
  const ctx = yield* resolveRemoteContext(
    "RemoteGitAdapter.probeRemoteCheckpointsSupported",
    "remote initialize",
    cwd,
    "git_rpc",
    options?.capturedServices,
    options?.diag,
    { allowSubRepo: true },
  );
  if (!ctx) return null;
  if (ctx.rawAccess !== "write") {
    return yield* makeGitCommandError(
      "RemoteGitAdapter.probeRemoteCheckpointsSupported",
      "remote initialize",
      cwd,
      REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
    );
  }
  return yield* Effect.tryPromise({
    try: (signal) =>
      withReadOnlyMcpClient(
        ctx,
        options?.transport,
        signal,
        async (client) => supportsRemoteCheckpoints(client.experimental),
        options?.enableSessionPool,
        { phase: "git_rpc" },
      ),
    catch: (cause) =>
      makeGitCommandError(
        "RemoteGitAdapter.probeRemoteCheckpointsSupported",
        "remote initialize",
        cwd,
        resolveGitErrorDetail(cause, REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE),
        cause,
      ),
  });
});

export const probeRemoteManagedWorktreesSupportedIfRemote = Effect.fn(
  "RemoteGitAdapter.probeRemoteManagedWorktreesSupported",
)(function* (
  cwd: string,
  options?: RemoteGitTransportOptions,
): Effect.fn.Return<boolean | null, GitCommandError> {
  const ctx = yield* resolveRemoteContext(
    "RemoteGitAdapter.probeRemoteManagedWorktreesSupported",
    "remote initialize",
    cwd,
    "git_rpc",
    options?.capturedServices,
    options?.diag,
    { allowSubRepo: true },
  );
  if (!ctx) return null;
  if (ctx.rawAccess !== "write") {
    return yield* makeGitCommandError(
      "RemoteGitAdapter.probeRemoteManagedWorktreesSupported",
      "remote initialize",
      cwd,
      REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
    );
  }
  return yield* Effect.tryPromise({
    try: (signal) =>
      withReadOnlyMcpClient(
        ctx,
        options?.transport,
        signal,
        async (client) => supportsManagedWorktrees(client.experimental),
        options?.enableSessionPool,
        { phase: "git_rpc" },
      ),
    catch: (cause) =>
      makeGitCommandError(
        "RemoteGitAdapter.probeRemoteManagedWorktreesSupported",
        "remote initialize",
        cwd,
        resolveGitErrorDetail(cause, REMOTE_MANAGED_WORKTREES_UNSUPPORTED_RPC_MESSAGE),
        cause,
      ),
  });
});

export const captureRemoteCheckpointIfRemote = Effect.fn("RemoteGitAdapter.captureCheckpoint")(
  function* (
    input: {
      readonly cwd: string;
      readonly threadId: string;
      readonly checkpointId: string;
      readonly maxNewFileSizeBytes?: number | undefined;
    },
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<CaptureRemoteCheckpointResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.captureCheckpoint",
      "remote zxcz/capture_checkpoint",
      input.cwd,
      "git_rpc",
      options?.capturedServices,
      options?.diag,
      { allowSubRepo: true },
    );
    if (!ctx) return null;
    if (ctx.rawAccess !== "write") {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.captureCheckpoint",
        "remote zxcz/capture_checkpoint",
        input.cwd,
        REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
      );
    }
    if (!SAFE_CHECKPOINT_ID_PATTERN.test(input.checkpointId)) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.captureCheckpoint",
        "remote zxcz/capture_checkpoint",
        input.cwd,
        "Invalid remote checkpoint identifier.",
      );
    }
    const turnId = toRemoteCheckpointTurnId(input.checkpointId);
    return yield* Effect.tryPromise({
      try: (signal) =>
        withReadOnlyMcpClient(
          ctx,
          options?.transport,
          signal,
          async (client) => {
            if (!supportsRemoteCheckpoints(client.experimental)) {
              throw makeUserGitError(REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE);
            }
            const output = await client.callHubInternalRpc("zxcz/capture_checkpoint", {
              project: ctx.binding.remoteProject,
              turn_id: turnId,
              ...(input.maxNewFileSizeBytes !== undefined
                ? { max_new_file_size_bytes: input.maxNewFileSizeBytes }
                : {}),
            });
            if (typeof output.turn_id !== "string" || output.turn_id !== turnId) {
              throw makeUserGitError("Remote checkpoint capture target mismatch.");
            }
            const rawTreeOid = typeof output.tree_oid === "string" ? output.tree_oid : undefined;
            const treeOid =
              rawTreeOid !== undefined && HEX_COMMIT_PATTERN.test(rawTreeOid.trim().toLowerCase())
                ? rawTreeOid.trim().toLowerCase()
                : null;
            if (treeOid === null) {
              throw new Error("Remote zxcz/capture_checkpoint response missing valid tree_oid.");
            }
            const rawCommitOid =
              typeof output.commit_oid === "string" ? output.commit_oid : undefined;
            const commitOid =
              rawCommitOid !== undefined &&
              HEX_COMMIT_PATTERN.test(rawCommitOid.trim().toLowerCase())
                ? rawCommitOid.trim().toLowerCase()
                : null;
            const refName = sanitizeOptionalBoundedString(output.ref_name, 256);
            return {
              checkpointId: input.checkpointId,
              turnId,
              treeOid,
              commitOid,
              refName,
            } satisfies CaptureRemoteCheckpointResult;
          },
          options?.enableSessionPool,
          { phase: "git_rpc", timeoutMs: HUB_INTERNAL_RPC_TIMEOUT_MS },
        ),
      catch: (cause) =>
        makeGitCommandError(
          "RemoteGitAdapter.captureCheckpoint",
          "remote zxcz/capture_checkpoint",
          input.cwd,
          resolveGitErrorDetail(cause, "Failed to capture remote checkpoint."),
          cause,
        ),
    });
  },
);

export const restoreRemoteCheckpointIfRemote = Effect.fn("RemoteGitAdapter.restoreCheckpoint")(
  function* (
    input: {
      readonly cwd: string;
      readonly threadId: string;
      readonly checkpointId: string;
      readonly hasActiveRemoteJobs: boolean;
      readonly holdsWriteLock: boolean;
    },
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<RestoreRemoteCheckpointResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.restoreCheckpoint",
      "remote zxcz/restore_checkpoint",
      input.cwd,
      "git_rpc",
      options?.capturedServices,
      options?.diag,
      { allowSubRepo: true },
    );
    if (!ctx) return null;
    if (ctx.rawAccess !== "write") {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.restoreCheckpoint",
        "remote zxcz/restore_checkpoint",
        input.cwd,
        REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
      );
    }
    if (input.hasActiveRemoteJobs) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.restoreCheckpoint",
        "remote zxcz/restore_checkpoint",
        input.cwd,
        REMOTE_ROLLBACK_ACTIVE_JOBS_MESSAGE,
      );
    }
    if (!input.holdsWriteLock) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.restoreCheckpoint",
        "remote zxcz/restore_checkpoint",
        input.cwd,
        REMOTE_ROLLBACK_WRITE_LOCK_REQUIRED_MESSAGE,
      );
    }
    if (!SAFE_CHECKPOINT_ID_PATTERN.test(input.checkpointId)) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.restoreCheckpoint",
        "remote zxcz/restore_checkpoint",
        input.cwd,
        "Invalid remote checkpoint identifier.",
      );
    }
    const turnId = toRemoteCheckpointTurnId(input.checkpointId);
    let restoreRpcDispatched = false;
    return yield* Effect.tryPromise({
      try: (signal) =>
        withReadOnlyMcpClient(
          ctx,
          options?.transport,
          signal,
          async (client) => {
            if (!supportsRemoteCheckpoints(client.experimental)) {
              throw makeUserGitError(REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE);
            }
            restoreRpcDispatched = true;
            const output = await client.callHubInternalRpc("zxcz/restore_checkpoint", {
              project: ctx.binding.remoteProject,
              turn_id: turnId,
            });
            if (output.restored !== true) {
              throw makeUserGitError("Remote runner did not confirm checkpoint restore.");
            }
            if (typeof output.turn_id !== "string" || output.turn_id !== turnId) {
              throw makeUserGitError("Remote checkpoint restore target mismatch.");
            }
            invalidateRemoteGitCacheForProject(
              options?.transport,
              ctx.binding.mcpEndpoint,
              ctx.binding.remoteProject,
            );
            return {
              checkpointId: input.checkpointId,
              turnId,
              restored: true,
            } satisfies RestoreRemoteCheckpointResult;
          },
          options?.enableSessionPool,
          { phase: "git_rpc", timeoutMs: HUB_INTERNAL_RPC_TIMEOUT_MS },
        ),
      catch: (cause) => {
        const gitErr = makeGitCommandError(
          "RemoteGitAdapter.restoreCheckpoint",
          "remote zxcz/restore_checkpoint",
          input.cwd,
          resolveGitErrorDetail(cause, "Failed to restore remote checkpoint."),
          cause,
        );
        const confirmedUnchanged =
          typeof cause === "object" && cause !== null && confirmedUnchangedRpcErrors.has(cause);
        if (restoreRpcDispatched && !confirmedUnchanged) {
          indeterminateCheckpointErrors.add(gitErr);
        }
        return gitErr;
      },
    });
  },
);

export const deleteRemoteCheckpointsOlderThanIfRemote = Effect.fn(
  "RemoteGitAdapter.deleteCheckpointsOlderThan",
)(function* (
  input: {
    readonly cwd: string;
    readonly keepNewerThanUnix: number;
  },
  options?: RemoteGitTransportOptions,
): Effect.fn.Return<DeleteRemoteCheckpointsResult | null, GitCommandError> {
  const ctx = yield* resolveRemoteContext(
    "RemoteGitAdapter.deleteCheckpointsOlderThan",
    "remote zxcz/delete_checkpoints",
    input.cwd,
    "git_rpc",
    options?.capturedServices,
    options?.diag,
    { allowSubRepo: true },
  );
  if (!ctx) return null;
  if (ctx.rawAccess !== "write") {
    return yield* makeGitCommandError(
      "RemoteGitAdapter.deleteCheckpointsOlderThan",
      "remote zxcz/delete_checkpoints",
      input.cwd,
      REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
    );
  }
  if (!Number.isSafeInteger(input.keepNewerThanUnix) || input.keepNewerThanUnix < 0) {
    return yield* makeGitCommandError(
      "RemoteGitAdapter.deleteCheckpointsOlderThan",
      "remote zxcz/delete_checkpoints",
      input.cwd,
      "keepNewerThanUnix must be a non-negative integer Unix timestamp.",
    );
  }
  return yield* Effect.tryPromise({
    try: (signal) =>
      withReadOnlyMcpClient(
        ctx,
        options?.transport,
        signal,
        async (client) => {
          if (!supportsRemoteCheckpoints(client.experimental)) {
            throw makeUserGitError(REMOTE_CHECKPOINTS_UNSUPPORTED_MESSAGE);
          }
          const output = await client.callHubInternalRpc("zxcz/delete_checkpoints", {
            project: ctx.binding.remoteProject,
            keep_newer_than: input.keepNewerThanUnix,
          });
          const deletedCount =
            typeof output.deleted_count === "number" &&
            Number.isSafeInteger(output.deleted_count) &&
            output.deleted_count >= 0
              ? output.deleted_count
              : 0;
          const keptCount =
            typeof output.kept_count === "number" &&
            Number.isSafeInteger(output.kept_count) &&
            output.kept_count >= 0
              ? output.kept_count
              : null;
          return { deletedCount, keptCount } satisfies DeleteRemoteCheckpointsResult;
        },
        options?.enableSessionPool,
        { phase: "git_rpc", timeoutMs: HUB_INTERNAL_RPC_TIMEOUT_MS },
      ),
    catch: (cause) =>
      makeGitCommandError(
        "RemoteGitAdapter.deleteCheckpointsOlderThan",
        "remote zxcz/delete_checkpoints",
        input.cwd,
        resolveGitErrorDetail(cause, "Failed to prune remote checkpoints."),
        cause,
      ),
  });
});

export const prepareRemoteManagedWorktreeIfRemote = Effect.fn(
  "RemoteGitAdapter.prepareManagedWorktree",
)(function* (
  input: {
    readonly cwd: string;
    readonly sourcePath?: string | undefined;
    readonly baseRef?: string | undefined;
    readonly operationId?: string | undefined;
    readonly resumeProjectId?: string | undefined;
    readonly expectedSourceProjectId?: string | undefined;
    readonly expectedSourceRootFingerprint?: string | undefined;
  },
  options?: RemoteGitTransportOptions,
): Effect.fn.Return<PrepareRemoteManagedWorktreeResult | null, GitCommandError> {
  const ctx = yield* resolveRemoteContext(
    "RemoteGitAdapter.prepareManagedWorktree",
    "remote zxcz/prepare_managed_worktree",
    input.cwd,
    "git_rpc",
    options?.capturedServices,
    options?.diag,
    { allowSubRepo: true },
  );
  if (!ctx) return null;
  if (ctx.rawAccess !== "write") {
    return yield* makeGitCommandError(
      "RemoteGitAdapter.prepareManagedWorktree",
      "remote zxcz/prepare_managed_worktree",
      input.cwd,
      REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
    );
  }
  return yield* Effect.tryPromise({
    try: (signal) =>
      withReadOnlyMcpClient(
        ctx,
        options?.transport,
        signal,
        async (client) => {
          if (!supportsManagedWorktrees(client.experimental)) {
            throw makeUserGitError(REMOTE_MANAGED_WORKTREES_UNSUPPORTED_RPC_MESSAGE);
          }
          const output = await client.callHubInternalRpc("zxcz/prepare_managed_worktree", {
            client_id: ctx.binding.runnerId,
            project: ctx.binding.remoteProject,
            ...(input.sourcePath !== undefined ? { path: input.sourcePath } : {}),
            ...(input.baseRef !== undefined ? { base_ref: input.baseRef } : {}),
            ...(input.operationId !== undefined ? { operation_id: input.operationId } : {}),
            ...(input.resumeProjectId !== undefined
              ? { resume_project_id: input.resumeProjectId }
              : {}),
            ...(input.expectedSourceProjectId !== undefined &&
            input.expectedSourceRootFingerprint !== undefined
              ? {
                  expected_source_project_id: input.expectedSourceProjectId,
                  expected_source_root_fingerprint: input.expectedSourceRootFingerprint,
                }
              : {}),
          });
          const remoteProjectId = normalizeManagedWorktreeProjectId(
            output.id ??
              (typeof output.agent_project_id === "string" ? output.agent_project_id : undefined),
            ctx.binding.runnerId,
          );
          if (remoteProjectId === null) {
            throw makeUserGitError(
              "Remote zxcz/prepare_managed_worktree response missing valid project id.",
            );
          }
          const path = sanitizeOptionalBoundedString(output.path, 1024);
          return { remoteProjectId, path } satisfies PrepareRemoteManagedWorktreeResult;
        },
        options?.enableSessionPool,
        { phase: "git_rpc", timeoutMs: HUB_INTERNAL_RPC_TIMEOUT_MS },
      ),
    catch: (cause) =>
      makeGitCommandError(
        "RemoteGitAdapter.prepareManagedWorktree",
        "remote zxcz/prepare_managed_worktree",
        input.cwd,
        resolveGitErrorDetail(cause, "Failed to prepare remote managed worktree."),
        cause,
      ),
  });
});

export const removeRemoteManagedWorktreeIfRemote = Effect.fn(
  "RemoteGitAdapter.removeManagedWorktree",
)(function* (
  input: {
    readonly cwd: string;
    readonly worktreeProjectId: string;
    readonly force?: boolean | undefined;
  },
  options?: RemoteGitTransportOptions,
): Effect.fn.Return<RemoveRemoteManagedWorktreeResult | null, GitCommandError> {
  const ctx = yield* resolveRemoteContext(
    "RemoteGitAdapter.removeManagedWorktree",
    "remote zxcz/remove_managed_worktree",
    input.cwd,
    "git_rpc",
    options?.capturedServices,
    options?.diag,
    { allowSubRepo: true },
  );
  if (!ctx) return null;
  if (ctx.rawAccess !== "write") {
    return yield* makeGitCommandError(
      "RemoteGitAdapter.removeManagedWorktree",
      "remote zxcz/remove_managed_worktree",
      input.cwd,
      REMOTE_ROLLBACK_READ_ONLY_MESSAGE,
    );
  }
  const normalizedWorktreeProject = normalizeManagedWorktreeProjectId(
    input.worktreeProjectId,
    ctx.binding.runnerId,
  );
  if (normalizedWorktreeProject === null) {
    return yield* makeGitCommandError(
      "RemoteGitAdapter.removeManagedWorktree",
      "remote zxcz/remove_managed_worktree",
      input.cwd,
      "Invalid remote managed worktree project identifier.",
    );
  }
  return yield* Effect.tryPromise({
    try: (signal) =>
      withReadOnlyMcpClient(
        ctx,
        options?.transport,
        signal,
        async (client) => {
          if (!supportsManagedWorktrees(client.experimental)) {
            throw makeUserGitError(REMOTE_MANAGED_WORKTREES_UNSUPPORTED_RPC_MESSAGE);
          }
          await client.callHubInternalRpc("zxcz/remove_managed_worktree", {
            project: normalizedWorktreeProject,
            ...(input.force !== undefined ? { force: input.force } : {}),
          });
          invalidateRemoteGitCacheForProject(
            options?.transport,
            ctx.binding.mcpEndpoint,
            normalizedWorktreeProject,
          );
          return { removed: true } satisfies RemoveRemoteManagedWorktreeResult;
        },
        options?.enableSessionPool,
        { phase: "git_rpc", timeoutMs: HUB_INTERNAL_RPC_TIMEOUT_MS },
      ),
    catch: (cause) =>
      makeGitCommandError(
        "RemoteGitAdapter.removeManagedWorktree",
        "remote zxcz/remove_managed_worktree",
        input.cwd,
        resolveGitErrorDetail(cause, "Failed to remove remote managed worktree."),
        cause,
      ),
  });
});

const BINARY_PREVIEW_EXTENSIONS = new Set(
  ".png .jpg .jpeg .gif .webp .avif .ico .bmp .tif .tiff .heic .heif .pdf .zip .tar .gz .tgz .bz2 .xz .7z .rar .wasm .exe .dll .so .dylib .bin .o .a .class .jar .pyc .pyo .mp3 .wav .flac .ogg .m4a .mp4 .mov .webm .mkv .avi .ttf .otf .woff .woff2 .eot .sqlite .sqlite3 .db .docx .xlsx .pptx .odt .ods .odp .epub .p12 .pfx .der .jks .keystore".split(
    " ",
  ),
);
const SENSITIVE_KEY_FILE_EXTENSIONS = new Set(".pem .key .p8 .jwk .secret .secrets".split(" "));
const SENSITIVE_KEY_FILE_NAMES = new Set(
  "id_rsa id_ed25519 id_ecdsa id_dsa .netrc .pgpass .htpasswd".split(" "),
);
const SAFE_DOTENV_TEMPLATE_SUFFIXES = new Set("example sample template dist schema".split(" "));
const SENSITIVE_CONFIG_FILE_NAMES = new Set(
  ".npmrc .yarnrc .yarnrc.yml .pypirc .dockercfg secrets.json secrets.yml secrets.yaml credentials.json".split(
    " ",
  ),
);
const SENSITIVE_CONFIG_PLACEHOLDER_VALUE =
  /^(?:""|''|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|true|false|null|none|changeme|example|placeholder|your[_-][a-z0-9_-]*|\[redacted-secret\]|⟦redacted⟧)$/i;
const ENV_ASSIGNMENT_LINE_RE = /^(\s*(?:export\s+)?[A-Za-z0-9_./:@-]+\s*=\s*)(.+?)(\s*)$/;
const YAML_OR_JSON_SECRET_VALUE_RE = /^(\s*"?[A-Za-z_][A-Za-z0-9_.-]*"?\s*:\s*)(.+?)(\s*,?\s*)$/;
const INI_SECTION_HEADER_RE = /^\[[^\]\r\n]+\]$/;

const previewFailureByError = new WeakMap<
  Error,
  {
    readonly failure: ProjectFileFailure;
    readonly message: string;
    readonly operation?: ProjectFileOperation | undefined;
  }
>();

function makePreviewFailure(
  failure: ProjectFileFailure,
  message: string,
  operation?: ProjectFileOperation,
): Error {
  const err = new Error(message);
  previewFailureByError.set(err, { failure, message, operation });
  return err;
}

const isGitMetadataSegment = (segment: string) => {
  const name = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return name === ".GIT" || name === "GIT~1";
};

function normalizeRemotePreviewRelativePath(
  rawPath: string,
):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly failure: ProjectFileFailure; readonly message: string } {
  const fail = (failure: ProjectFileFailure, message: string) =>
    ({ ok: false, failure, message }) as const;
  if (rawPath === "." || rawPath === "./" || rawPath.endsWith("/")) {
    return fail("path_not_file", "Remote path is a directory or not a regular file.");
  }
  if (!isSafeRelativePath(rawPath)) {
    return fail(
      "workspace_path_outside_root",
      "Remote file preview requires a safe workspace-relative path.",
    );
  }
  let normalized = rawPath;
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (normalized.length === 0 || normalized === ".") {
    return fail("path_not_file", "Remote path is a directory or not a regular file.");
  }
  for (const segment of normalized.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return fail(
        "workspace_path_outside_root",
        "Remote file preview requires a safe workspace-relative path.",
      );
    }
    if (isGitMetadataSegment(segment)) {
      return fail(
        "workspace_path_outside_root",
        "Git metadata files cannot be previewed in remote workspaces.",
      );
    }
  }
  return isSafeRelativePath(normalized)
    ? { ok: true, path: normalized }
    : fail(
        "workspace_path_outside_root",
        "Remote file preview requires a safe workspace-relative path.",
      );
}

const pathBasenameLower = (p: string) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();
const pathExtensionLower = (p: string) => {
  const base = pathBasenameLower(p);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
};
const isBinaryItemFlag = (itemOut: Readonly<Record<string, unknown>>) =>
  itemOut.is_binary === true ||
  itemOut.binary === true ||
  (typeof itemOut.encoding === "string" && itemOut.encoding.toLowerCase() === "base64");

function isBinaryPreviewContent(text: string): boolean {
  if (text.includes("\u0000")) return true;
  const sampleLen = Math.min(text.length, 8192);
  let controlCount = 0;
  let replacementCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) replacementCount += 1;
    else if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      controlCount += 1;
    }
  }
  return (
    (controlCount >= 4 && controlCount / sampleLen > 0.02) ||
    (replacementCount >= 8 && replacementCount / sampleLen > 0.1)
  );
}

function truncateUtf8ToMaxBytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  // Back off any trailing incomplete multi-byte UTF-8 sequence so decoding never emits U+FFFD.
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  if (end > 0) {
    const lead = encoded[end - 1]!;
    const expectedLen =
      (lead & 0xf8) === 0xf0 ? 4 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xe0) === 0xc0 ? 2 : 1;
    if (end - 1 + expectedLen > maxBytes) end -= 1;
  }
  return { text: encoded.subarray(0, Math.max(0, end)).toString("utf8"), truncated: true };
}

function isSensitiveConfigFile(relativePath: string): boolean {
  const lowerPath = relativePath.toLowerCase();
  const base = pathBasenameLower(relativePath);
  if (lowerPath === ".aws/credentials" || lowerPath.endsWith("/.aws/credentials")) return true;
  if (SENSITIVE_CONFIG_FILE_NAMES.has(base) || base === ".env") return true;
  if (base.startsWith(".env.")) {
    const lastPart = base.slice(".env.".length).split(".").at(-1) ?? "";
    return !SAFE_DOTENV_TEMPLATE_SUFFIXES.has(lastPart);
  }
  return false;
}

function isRedactionPlaceholderValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0 || SENSITIVE_CONFIG_PLACEHOLDER_VALUE.test(trimmed)) return true;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const inner = trimmed.slice(1, -1).trim();
    return inner.length === 0 || SENSITIVE_CONFIG_PLACEHOLDER_VALUE.test(inner);
  }
  return false;
}

function redactJsonSecretTree(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJsonSecretTree);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        redactJsonSecretTree(v),
      ]),
    );
  }
  if (typeof value === "string")
    return isRedactionPlaceholderValue(value) ? value : REDACTED_SECRET;
  if (typeof value === "number") return REDACTED_SECRET;
  return value;
}

const maskAllNonCommentLines = (text: string) =>
  text
    .split("\n")
    .map((line) =>
      line.trim().length === 0 || line.trim().startsWith("#") ? line : REDACTED_SECRET,
    )
    .join("\n");

function redactSensitiveConfigLines(text: string, relativePath: string): string {
  const base = pathBasenameLower(relativePath);
  const trimmedAll = text.trim();
  if (base.endsWith(".json") || base === ".dockercfg" || /^[{[]/.test(trimmedAll)) {
    try {
      return JSON.stringify(redactJsonSecretTree(JSON.parse(text)), null, 2);
    } catch {
      return maskAllNonCommentLines(text);
    }
  }
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || /^[#;]/.test(trimmed) || INI_SECTION_HEADER_RE.test(trimmed)) return line;
      const envMatch = ENV_ASSIGNMENT_LINE_RE.exec(line);
      if (envMatch) {
        const [, prefix, value, suffix] = envMatch;
        return value === undefined || isRedactionPlaceholderValue(value)
          ? line
          : `${prefix}${REDACTED_SECRET}${suffix ?? ""}`;
      }
      const kvMatch = YAML_OR_JSON_SECRET_VALUE_RE.exec(line);
      if (kvMatch) {
        const [, prefix, value, suffix] = kvMatch;
        const tv = value?.trim() ?? "";
        if (!tv || tv.endsWith("{") || tv.endsWith("[") || isRedactionPlaceholderValue(tv)) {
          return line;
        }
        const masked =
          tv.startsWith('"') && tv.endsWith('"') ? `"${REDACTED_SECRET}"` : REDACTED_SECRET;
        return `${prefix}${masked}${suffix ?? ""}`;
      }
      return REDACTED_SECRET;
    })
    .join("\n");
}

function redactSensitiveRemotePreviewContent(
  text: string,
  relativePath: string,
  redactDisplayText: (value: string) => string,
): string {
  const sanitized = scrubGatewayCredentialsLinear(redactDisplayText(text), {
    includeCredentialJsonKeys: false,
  });
  const base = pathBasenameLower(relativePath);
  if (
    SENSITIVE_KEY_FILE_NAMES.has(base) ||
    SENSITIVE_KEY_FILE_EXTENSIONS.has(pathExtensionLower(relativePath))
  ) {
    return maskAllNonCommentLines(sanitized);
  }
  return isSensitiveConfigFile(relativePath)
    ? redactSensitiveConfigLines(sanitized, relativePath)
    : sanitized;
}

const REMOTE_READ_FAILURE_RULES: ReadonlyArray<
  readonly [
    "not_found" | "path_not_file" | "binary_file" | "resolved_path_outside_root",
    ReadonlySet<string>,
    RegExp,
  ]
> = [
  [
    "not_found",
    new Set(["not_found", "enoent", "file_not_found"]),
    /\b(?:not_found|enoent|file_not_found|no such file|does not exist|missing)\b/,
  ],
  [
    "path_not_file",
    new Set(["not_file", "is_dir", "is_directory", "eisdir", "not_regular_file"]),
    /\b(?:not_file|is_dir|is_directory|eisdir|not_a_file|not_regular_file|directory)\b/,
  ],
  [
    "binary_file",
    new Set(["binary", "binary_file", "non_utf8", "invalid_utf8"]),
    /\b(?:binary|binary_file|non_utf8|invalid_utf8|not_utf8|not_text)\b/,
  ],
  [
    "resolved_path_outside_root",
    new Set(["outside_project", "outside_root", "path_escape", "symlink_escape"]),
    /\b(?:outside_project|outside_root|path_escape|symlink_escape|traversal|escapes? (?:workspace|project))\b/,
  ],
];

function classifyRemoteReadFileFailure(
  item: Readonly<Record<string, unknown>> | undefined,
):
  | "not_found"
  | "path_not_file"
  | "binary_file"
  | "resolved_path_outside_root"
  | "operation_failed" {
  const itemOut = asJsonRecord(item?.output);
  const errObj = asJsonRecord(item?.error);
  const reasonCodes = [itemOut?.reason_code, item?.reason_code, item?.error_kind, errObj?.code]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase());
  if (reasonCodes.some((code) => code === "sensitive_path" || code === "range_too_large")) {
    return "operation_failed";
  }
  for (const code of reasonCodes) {
    for (const [kind, codes] of REMOTE_READ_FAILURE_RULES) {
      if (codes.has(code)) return kind;
    }
  }
  const hints = [
    itemOut?.error_kind,
    item?.code,
    typeof item?.error === "string" ? item.error : undefined,
    errObj?.error_kind,
    errObj?.message,
  ]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ")
    .toLowerCase();
  if (/\b(?:sensitive_path|range_too_large)\b/.test(hints)) {
    return "operation_failed";
  }
  for (const [kind, , pattern] of REMOTE_READ_FAILURE_RULES) {
    if (pattern.test(hints)) return kind;
  }
  return "operation_failed";
}

function extractReportedFileBytes(itemOut: Readonly<Record<string, unknown>>): number {
  for (const key of ["total_bytes", "byte_length", "size_bytes", "file_size"] as const) {
    const value = itemOut[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  }
  return 0;
}

export const readRemoteFilePreviewIfRemote = Effect.fn("RemoteGitAdapter.readFilePreview")(
  function* (
    input: ProjectReadFileInput,
    options?: {
      readonly transport?: typeof fetch | undefined;
      readonly capturedServices?: CapturedRemoteServices | undefined;
      readonly enableSessionPool?: boolean | undefined;
      readonly maxBytes?: number | undefined;
    },
  ): Effect.fn.Return<ProjectReadFileResult | null, ProjectReadFileError> {
    const previewError = (
      failure: ProjectFileFailure,
      message: string,
      operation?: ProjectFileOperation,
      cause?: unknown,
    ) =>
      new ProjectReadFileError({
        cwd: input.cwd,
        relativePath: input.relativePath,
        failure,
        ...(operation ? { operation } : {}),
        message,
        ...(cause !== undefined ? { cause } : {}),
      });

    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.readFilePreview",
      "remote read_files",
      input.cwd,
      "read_file_preview",
      options?.capturedServices,
      undefined,
      { allowSubRepo: true },
    ).pipe(
      Effect.mapError((cause) => previewError("operation_failed", cause.detail, "open", cause)),
    );
    if (!ctx) return null;

    const normalized = normalizeRemotePreviewRelativePath(input.relativePath);
    if (!normalized.ok) return yield* previewError(normalized.failure, normalized.message);
    const relativePath = normalized.path;
    if (BINARY_PREVIEW_EXTENSIONS.has(pathExtensionLower(relativePath))) {
      return yield* previewError(
        "binary_file",
        "Remote file is binary and cannot be previewed as text.",
      );
    }

    const requestedMaxBytes =
      typeof options?.maxBytes === "number" &&
      Number.isSafeInteger(options.maxBytes) &&
      options.maxBytes > 0
        ? Math.min(options.maxBytes, MAX_REMOTE_FILE_PREVIEW_BYTES)
        : MAX_REMOTE_FILE_PREVIEW_BYTES;

    return yield* Effect.tryPromise({
      try: (signal) =>
        withReadOnlyMcpClient(
          ctx,
          options?.transport,
          signal,
          async (client) => {
            if (
              ctx.subRepo !== undefined &&
              !supportsSubRepoFileTool(client.capabilities, client.rawTools, "read_files")
            ) {
              throw makePreviewFailure(
                "operation_failed",
                "Remote runner does not advertise sub_repo confinement support for 'read_files'.",
                "open",
              );
            }
            const filesOutput = await client.readFiles({
              ...(ctx.subRepo !== undefined ? { sub_repo: ctx.subRepo } : {}),
              items: [{ path: relativePath }],
              with_line_numbers: false,
            });
            const first = Array.isArray(filesOutput.items)
              ? asJsonRecord(filesOutput.items[0])
              : undefined;
            if (!first || first.success !== true) {
              const kind = classifyRemoteReadFileFailure(first);
              if (kind === "not_found" && input.allowMissing === true) {
                return {
                  relativePath,
                  contents: "",
                  byteLength: 0,
                  truncated: false,
                  exists: false,
                  readOnly: true,
                } satisfies ProjectReadFileResult;
              }
              const failureMap = {
                not_found: ["operation_failed", "Remote file was not found.", "open"],
                path_not_file: [
                  "path_not_file",
                  "Remote path is a directory or not a regular file.",
                ],
                binary_file: [
                  "binary_file",
                  "Remote file is binary and cannot be previewed as text.",
                ],
                resolved_path_outside_root: [
                  "resolved_path_outside_root",
                  "Remote path resolves outside the workspace.",
                ],
                operation_failed: [
                  "operation_failed",
                  "Failed to read remote workspace file.",
                  "read",
                ],
              } as const;
              const [failure, message, operation] = failureMap[kind];
              throw makePreviewFailure(failure, message, operation);
            }

            const itemOut = asJsonRecord(first.output);
            if (!itemOut) {
              throw makePreviewFailure(
                "operation_failed",
                "Remote file response missing output.",
                "read",
              );
            }
            if (isBinaryItemFlag(itemOut)) {
              throw makePreviewFailure(
                "binary_file",
                "Remote file is binary and cannot be previewed as text.",
              );
            }
            if (typeof itemOut.text !== "string") {
              throw makePreviewFailure(
                "operation_failed",
                "Remote file response missing text.",
                "read",
              );
            }
            if (isBinaryPreviewContent(itemOut.text)) {
              throw makePreviewFailure(
                "binary_file",
                "Remote file is binary and cannot be previewed as text.",
              );
            }

            const rawBytes = Buffer.byteLength(itemOut.text, "utf8");
            const reportedBytes = extractReportedFileBytes(itemOut);
            // Redact the full received bounded response before truncating so multi-line PEM blocks
            // or long tokens straddling the preview byte cap cannot leak a prefix.
            const redacted = redactSensitiveRemotePreviewContent(
              itemOut.text,
              relativePath,
              (value) => client.redactDisplayText(value, "source"),
            );
            const final = truncateUtf8ToMaxBytes(redacted, requestedMaxBytes);
            const finalBytes = Buffer.byteLength(final.text, "utf8");

            return {
              relativePath,
              contents: final.text,
              byteLength: Math.max(reportedBytes, rawBytes, finalBytes),
              truncated:
                itemOut.has_more === true ||
                itemOut.truncated === true ||
                rawBytes > requestedMaxBytes ||
                final.truncated,
              exists: true,
              readOnly: true,
            } satisfies ProjectReadFileResult;
          },
          options?.enableSessionPool,
          { phase: "read_file_preview", fileCount: () => 1 },
        ),
      catch: (cause) => {
        const mapped = cause instanceof Error ? previewFailureByError.get(cause) : undefined;
        return mapped
          ? previewError(mapped.failure, mapped.message, mapped.operation, cause)
          : previewError(
              "operation_failed",
              resolveGitErrorDetail(cause, "Failed to read remote workspace file."),
              "read",
              cause,
            );
      },
    });
  },
);
