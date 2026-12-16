// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 matching GitVcsDriverCore review diff hashing.
import * as NodeCrypto from "node:crypto";

import {
  GitCommandError,
  type ReviewBranchCommitsInput,
  type ReviewBranchCommitsResult,
  type ReviewDiffChangeType,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ServerConfig } from "../config.ts";
import {
  type CapturedRemoteServices,
  inspectRemoteWorkspaceCwd,
  normalizedBinding,
  readValidatedRemoteToken,
  type RemoteBinding,
} from "./RemoteBinding.ts";
import {
  createMcpHttpClient,
  isSafeRelativePath,
  scrubBranding,
  workspacePolicy,
} from "./RemotePolicy.ts";

const HEX_COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const STAT_SENTINEL_PATH = "__zxcz_stat_only__";
const MAX_REVIEW_PAGES = 4;
const MAX_REVIEW_PATCH_BYTES = 512 * 1024;
const READONLY_TIMEOUT_MS = 20_000;
const MAX_EXPAND_FILE_BYTES = 262_144;

interface RemoteGitTransportOptions {
  readonly transport?: typeof fetch | undefined;
  readonly capturedServices?: CapturedRemoteServices | undefined;
}

interface ParsedLogCommit {
  readonly sha: string;
  readonly subject: string;
  readonly committedAt: string;
  readonly refs: ReadonlyArray<string>;
}

interface ParsedLogOutput {
  readonly commits: ReadonlyArray<ParsedLogCommit>;
  readonly truncated: boolean;
}

interface ParsedReviewHunk {
  readonly diff: string;
  readonly header: string;
  readonly truncated: boolean;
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

interface ParsedReviewChanges {
  readonly continuation: string | null;
  readonly hasMore: boolean;
  readonly diffTruncated: boolean;
  readonly diffFiles: ReadonlyArray<ParsedReviewDiffFile>;
  readonly files: ReadonlyArray<ParsedReviewFileStat>;
  readonly branch: string | null;
  readonly nonGitProject: boolean;
  readonly headCommit: string | null;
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

function extractTextContent(result: Record<string, unknown>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (entry && typeof entry === "object" && "text" in entry && typeof entry.text === "string") {
      parts.push(entry.text);
    }
  }
  return parts.join("\n");
}

function stripOptionalNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" || trimmed === "null" ? null : trimmed;
}

function stripLeadingKey(line: string, keyPrefix: string): string | undefined {
  return line.startsWith(keyPrefix) ? line.slice(keyPrefix.length) : undefined;
}

function asJsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function unwrapGatewayJson(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const root = asJsonRecord(parsed);
  if (!root) return undefined;
  if (root.success === false || (root.error !== undefined && root.error !== null)) {
    const detail = typeof root.error === "string" ? root.error : asJsonRecord(root.error)?.message;
    throw new Error(
      typeof detail === "string" && detail.trim()
        ? detail
        : "Remote workspace tool returned an error.",
    );
  }
  return asJsonRecord(root.output) ?? root;
}

function parseHunkCounts(header: string): { oldRemaining: number; newRemaining: number } | null {
  const match = HUNK_HEADER_PATTERN.exec(header);
  if (!match) return null;
  return {
    oldRemaining: match[2] === undefined ? 1 : Number(match[2]),
    newRemaining: match[4] === undefined ? 1 : Number(match[4]),
  };
}

export function parseReadGitLogOutput(text: string): ParsedLogOutput {
  const jsonOutput = unwrapGatewayJson(text);
  if (jsonOutput) {
    const rawCommits = Array.isArray(jsonOutput.commits) ? jsonOutput.commits : [];
    const commits: ParsedLogCommit[] = [];
    for (const rawCommit of rawCommits) {
      const entry = asJsonRecord(rawCommit);
      const sha = typeof entry?.hash === "string" ? entry.hash.trim() : "";
      if (!HEX_COMMIT_PATTERN.test(sha)) continue;
      const refs = Array.isArray(entry?.refs)
        ? entry.refs.filter((r): r is string => typeof r === "string")
        : [];
      commits.push({
        sha,
        subject: typeof entry?.subject === "string" ? entry.subject : "",
        committedAt: typeof entry?.author_date === "string" ? entry.author_date.trim() : "",
        refs,
      });
    }
    return { commits, truncated: jsonOutput.truncated === true };
  }

  const lines = text.split(/\r?\n/);
  const commits: ParsedLogCommit[] = [];
  let truncated = false;
  let inCommits = false;
  let current:
    | {
        sha: string;
        subject: string;
        committedAt: string;
        refs: string[];
        inRefs: boolean;
      }
    | undefined;

  const flush = () => {
    if (current && HEX_COMMIT_PATTERN.test(current.sha)) {
      commits.push({
        sha: current.sha,
        subject: current.subject,
        committedAt: current.committedAt,
        refs: current.refs,
      });
    }
    current = undefined;
  };

  for (const line of lines) {
    if (line === "commits:") {
      inCommits = true;
      continue;
    }
    if (inCommits && /^[^\s]/.test(line)) {
      flush();
      inCommits = false;
    }
    if (!inCommits) {
      if (line.startsWith("truncated: ")) {
        truncated = line.slice("truncated: ".length).trim() === "true";
      }
      continue;
    }
    if (/^  \[\d+\]$/.test(line)) {
      flush();
      current = { sha: "", subject: "", committedAt: "", refs: [], inRefs: false };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("    ") && !line.startsWith("      ")) {
      const trimmed = line.slice(4);
      if (trimmed === "refs:") {
        current.inRefs = true;
        continue;
      }
      current.inRefs = false;
      if (trimmed.startsWith("hash: ")) current.sha = trimmed.slice("hash: ".length).trim();
      else if (trimmed.startsWith("author_date: "))
        current.committedAt = trimmed.slice("author_date: ".length).trim();
      else if (trimmed.startsWith("subject: ")) current.subject = trimmed.slice("subject: ".length);
      continue;
    }
    if (current.inRefs && line.startsWith("        ")) {
      current.refs.push(line.slice(8).trim());
    }
  }
  flush();
  return { commits, truncated };
}

export function parseReadWorkspaceChangesOutput(text: string): {
  readonly branch: string | null;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly insertions: number;
    readonly deletions: number;
  }>;
  readonly insertions: number;
  readonly deletions: number;
} {
  let sourceText = text;
  const trimmedText = text.trim();
  if (trimmedText.startsWith("{")) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmedText);
    } catch {
      parsedJson = undefined;
    }
    const root = asJsonRecord(parsedJson);
    if (root) {
      if (root.success === false || (root.error !== undefined && root.error !== null)) {
        throw new Error("Remote workspace changes query returned an error.");
      }
      if (typeof root.output === "string") {
        sourceText = root.output;
      }
    }
  }
  const lines = sourceText.split(/\r?\n/);
  let branch: string | null = null;
  const stats = new Map<string, { insertions: number; deletions: number }>();
  const statusPaths: string[] = [];

  for (const line of lines) {
    if (line.startsWith("## ")) {
      const header = line.slice(3).trim();
      const trackingSplit = header.split("...")[0]?.trim() ?? header;
      if (trackingSplit.startsWith("No commits yet on ")) {
        branch = trackingSplit.slice("No commits yet on ".length).trim() || null;
      } else if (!trackingSplit.startsWith("HEAD")) {
        branch = trackingSplit || null;
      }
      continue;
    }
    const binaryStatMatch = /^ (.+?)\s+\|\s+Bin\s+\d+\s+->\s+\d+\s+bytes(?:\s.*)?$/i.exec(line);
    if (binaryStatMatch) {
      const filePath = binaryStatMatch[1]!.trim();
      if (isSafeRelativePath(filePath)) {
        stats.set(filePath, { insertions: 0, deletions: 0 });
      }
      continue;
    }
    const statMatch = /^ (.+?)\s+\|\s+(\d+)\s*([+-]*)$/.exec(line);
    if (statMatch) {
      const filePath = statMatch[1]!.trim();
      if (!isSafeRelativePath(filePath)) continue;
      const total = Number(statMatch[2]);
      const plus = (statMatch[3]!.match(/\+/g) ?? []).length;
      const minus = (statMatch[3]!.match(/-/g) ?? []).length;
      if (plus + minus === total) {
        stats.set(filePath, { insertions: plus, deletions: minus });
      } else if (plus + minus > 0) {
        const insertions = Math.round((total * plus) / (plus + minus));
        stats.set(filePath, { insertions, deletions: total - insertions });
      } else {
        stats.set(filePath, { insertions: 0, deletions: 0 });
      }
      continue;
    }
    const statusMatch =
      /^(?:(?:\?\?|!!|[MARCUDT][ MARCUDT?]|[ MARCUDT?][MARCUDT])|[MARCUDT]) (.+)$/.exec(line);
    if (statusMatch) {
      let filePath = statusMatch[1]!.trim();
      const renameIndex = filePath.indexOf(" -> ");
      if (renameIndex !== -1) {
        filePath = filePath.slice(renameIndex + 4).trim();
      }
      if (filePath.startsWith('"') && filePath.endsWith('"') && filePath.length >= 2) {
        filePath = filePath.slice(1, -1);
      }
      if (filePath && isSafeRelativePath(filePath) && !statusPaths.includes(filePath)) {
        statusPaths.push(filePath);
      }
      continue;
    }
  }

  const allPaths = Array.from(new Set([...stats.keys(), ...statusPaths])).filter((filePath) =>
    isSafeRelativePath(filePath),
  );
  let totalInsertions = 0;
  let totalDeletions = 0;
  const files = allPaths.map((filePath) => {
    const entry = stats.get(filePath) ?? { insertions: 0, deletions: 0 };
    totalInsertions += entry.insertions;
    totalDeletions += entry.deletions;
    return { path: filePath, insertions: entry.insertions, deletions: entry.deletions };
  });
  return { branch, files, insertions: totalInsertions, deletions: totalDeletions };
}

export function parseReviewChangesOutput(text: string): ParsedReviewChanges {
  const jsonOutput = unwrapGatewayJson(text);
  if (jsonOutput) {
    const diffObj = asJsonRecord(jsonOutput.diff);
    const diffFiles: ParsedReviewDiffFile[] = [];
    if (Array.isArray(diffObj?.files)) {
      for (const rawFile of diffObj.files) {
        const df = asJsonRecord(rawFile);
        const filePath = typeof df?.path === "string" ? df.path.trim() : "";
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
            typeof df?.old_path === "string"
              ? stripOptionalNull(df.old_path)
              : typeof df?.previous_path === "string"
                ? stripOptionalNull(df.previous_path)
                : null,
          status:
            typeof df?.status === "string" && df.status.trim() ? df.status.trim() : "modified",
          hunks,
        });
      }
    }
    const files: ParsedReviewFileStat[] = [];
    if (Array.isArray(jsonOutput.files)) {
      for (const rawStat of jsonOutput.files) {
        const stat = asJsonRecord(rawStat);
        const filePath = typeof stat?.path === "string" ? stat.path.trim() : "";
        if (!filePath) continue;
        files.push({
          path: filePath,
          oldPath:
            typeof stat?.previous_path === "string"
              ? stripOptionalNull(stat.previous_path)
              : typeof stat?.old_path === "string"
                ? stripOptionalNull(stat.old_path)
                : null,
          status:
            typeof stat?.status === "string" && stat.status.trim()
              ? stat.status.trim()
              : "modified",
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
    const summaryObj = asJsonRecord(jsonOutput.summary);
    const headObj = asJsonRecord(summaryObj?.head);
    const rawHead = typeof headObj?.commit === "string" ? stripOptionalNull(headObj.commit) : null;
    return {
      continuation:
        typeof jsonOutput.continuation === "string"
          ? stripOptionalNull(jsonOutput.continuation)
          : null,
      hasMore: diffObj?.has_more === true,
      diffTruncated: diffObj?.truncated === true,
      diffFiles,
      files,
      branch: typeof summaryObj?.branch === "string" ? stripOptionalNull(summaryObj.branch) : null,
      nonGitProject: summaryObj?.non_git_project === true,
      headCommit: rawHead && HEX_COMMIT_PATTERN.test(rawHead) ? rawHead : null,
    };
  }

  const lines = text.split(/\r?\n/);
  let continuation: string | null = null;
  let hasMore = false;
  let diffTruncated = false;
  let branch: string | null = null;
  let nonGitProject = false;
  let headCommit: string | null = null;

  const diffFiles: ParsedReviewDiffFile[] = [];
  const files: ParsedReviewFileStat[] = [];

  type Section = "root" | "diff" | "files" | "summary";
  let section: Section = "root";
  let inDiffFiles = false;
  let inSummaryHead = false;

  let currentDiffFile:
    | {
        path: string;
        oldPath: string | null;
        status: string;
        hunks: ParsedReviewHunk[];
        inHunks: boolean;
      }
    | undefined;
  let currentHunk:
    | {
        header: string;
        diffLines: string[];
        truncated: boolean;
        readingDiff: boolean;
        oldRemaining: number;
        newRemaining: number;
      }
    | undefined;
  let currentFileStat:
    | {
        path: string;
        oldPath: string | null;
        status: string;
        kind: string;
        additions: number;
        deletions: number;
      }
    | undefined;

  const flushHunk = () => {
    if (currentDiffFile && currentHunk) {
      currentDiffFile.hunks.push({
        diff: currentHunk.diffLines.join("\n"),
        header: currentHunk.header,
        truncated: currentHunk.truncated,
      });
    }
    currentHunk = undefined;
  };

  const flushDiffFile = () => {
    flushHunk();
    if (currentDiffFile && currentDiffFile.path) {
      diffFiles.push({
        path: currentDiffFile.path,
        oldPath: currentDiffFile.oldPath,
        status: currentDiffFile.status || "modified",
        hunks: currentDiffFile.hunks,
      });
    }
    currentDiffFile = undefined;
  };

  const flushFileStat = () => {
    if (currentFileStat && currentFileStat.path) {
      files.push(currentFileStat);
    }
    currentFileStat = undefined;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (currentHunk?.readingDiff) {
      const lookaheadLineCount = /^ {8}line_count:\s*\d+$/.test(lines[i + 1] ?? "");
      const lookaheadHeaderAfterTrunc = line.startsWith("        header: @@") && lookaheadLineCount;
      const countsDone = currentHunk.oldRemaining <= 0 && currentHunk.newRemaining <= 0;
      const metaAfterDone =
        countsDone &&
        /^ {8}(?:header|line_count|new_lines|new_start|old_lines|old_start|truncated):/.test(line);
      if (metaAfterDone || lookaheadHeaderAfterTrunc) {
        currentHunk.readingDiff = false;
      } else {
        if (line.startsWith("-")) {
          currentHunk.oldRemaining -= 1;
          currentHunk.diffLines.push(line);
        } else if (line.startsWith("+")) {
          currentHunk.newRemaining -= 1;
          currentHunk.diffLines.push(line);
        } else if (line.startsWith("\\")) {
          currentHunk.diffLines.push(line);
        } else if (line.startsWith(" ") || line === "") {
          currentHunk.oldRemaining -= 1;
          currentHunk.newRemaining -= 1;
          currentHunk.diffLines.push(line === "" ? " " : line);
        } else {
          // Unexpected section line terminates malformed/truncated hunk safely.
          currentHunk.readingDiff = false;
        }
        if (currentHunk.readingDiff) continue;
      }
    }

    if (/^[^\s]/.test(line)) {
      flushDiffFile();
      flushFileStat();
      inDiffFiles = false;
      inSummaryHead = false;
      if (line.startsWith("continuation: ")) {
        continuation = stripOptionalNull(line.slice("continuation: ".length));
        section = "root";
      } else if (line === "diff:") {
        section = "diff";
      } else if (line === "files:") {
        section = "files";
      } else if (line === "summary:") {
        section = "summary";
      } else {
        section = "root";
      }
      continue;
    }

    if (section === "diff") {
      if (line === "  files:") {
        inDiffFiles = true;
        continue;
      }
      if (line.startsWith("  ") && !line.startsWith("    ")) {
        flushDiffFile();
        inDiffFiles = false;
        const body = line.slice(2);
        if (body.startsWith("has_more: ")) {
          hasMore = body.slice("has_more: ".length).trim() === "true";
        } else if (body.startsWith("truncated: ")) {
          diffTruncated = body.slice("truncated: ".length).trim() === "true";
        }
        continue;
      }
      if (!inDiffFiles) continue;
      if (/^    \[\d+\]$/.test(line)) {
        flushDiffFile();
        currentDiffFile = { path: "", oldPath: null, status: "", hunks: [], inHunks: false };
        continue;
      }
      if (!currentDiffFile) continue;
      if (line === "      hunks:") {
        currentDiffFile.inHunks = true;
        continue;
      }
      if (line.startsWith("      ") && !line.startsWith("        ")) {
        flushHunk();
        currentDiffFile.inHunks = false;
        const body = line.slice(6);
        if (body.startsWith("path: ")) currentDiffFile.path = body.slice("path: ".length).trim();
        else if (body.startsWith("old_path: "))
          currentDiffFile.oldPath = stripOptionalNull(body.slice("old_path: ".length));
        else if (body.startsWith("status: "))
          currentDiffFile.status = body.slice("status: ".length).trim();
        continue;
      }
      if (!currentDiffFile.inHunks) continue;
      if (/^        \[\d+\]$/.test(line)) {
        flushHunk();
        currentHunk = {
          header: "",
          diffLines: [],
          truncated: false,
          readingDiff: false,
          oldRemaining: 0,
          newRemaining: 0,
        };
        continue;
      }
      if (!currentHunk) continue;
      const diffStart = stripLeadingKey(line, "        diff: ");
      if (diffStart !== undefined) {
        const counts = parseHunkCounts(diffStart);
        currentHunk.diffLines.push(diffStart);
        currentHunk.header ||= diffStart;
        currentHunk.readingDiff = counts !== null;
        currentHunk.oldRemaining = counts?.oldRemaining ?? 0;
        currentHunk.newRemaining = counts?.newRemaining ?? 0;
        continue;
      }
      const headerVal = stripLeadingKey(line, "        header: ");
      if (headerVal !== undefined) {
        currentHunk.header = headerVal.trim();
        continue;
      }
      const truncVal = stripLeadingKey(line, "        truncated: ");
      if (truncVal !== undefined) {
        currentHunk.truncated = truncVal.trim() === "true";
      }
      continue;
    }

    if (section === "files") {
      if (/^  \[\d+\]$/.test(line)) {
        flushFileStat();
        currentFileStat = {
          path: "",
          oldPath: null,
          status: "modified",
          kind: "tracked",
          additions: 0,
          deletions: 0,
        };
        continue;
      }
      if (!currentFileStat) continue;
      if (line.startsWith("    ") && !line.startsWith("      ")) {
        const body = line.slice(4);
        if (body.startsWith("additions: "))
          currentFileStat.additions = Number(body.slice("additions: ".length).trim()) || 0;
        else if (body.startsWith("deletions: "))
          currentFileStat.deletions = Number(body.slice("deletions: ".length).trim()) || 0;
        else if (body.startsWith("kind: "))
          currentFileStat.kind = body.slice("kind: ".length).trim();
        else if (body.startsWith("path: "))
          currentFileStat.path = body.slice("path: ".length).trim();
        else if (body.startsWith("old_path: "))
          currentFileStat.oldPath = stripOptionalNull(body.slice("old_path: ".length));
        else if (body.startsWith("previous_path: "))
          currentFileStat.oldPath = stripOptionalNull(body.slice("previous_path: ".length));
        else if (body.startsWith("status: "))
          currentFileStat.status = body.slice("status: ".length).trim();
      }
      continue;
    }

    if (section === "summary") {
      if (line === "  head:") {
        inSummaryHead = true;
        continue;
      }
      if (line.startsWith("  ") && !line.startsWith("    ")) {
        inSummaryHead = false;
        const body = line.slice(2);
        if (body.startsWith("branch: ")) branch = stripOptionalNull(body.slice("branch: ".length));
        else if (body.startsWith("non_git_project: "))
          nonGitProject = body.slice("non_git_project: ".length).trim() === "true";
        continue;
      }
      if (inSummaryHead && line.startsWith("    ") && !line.startsWith("      ")) {
        const body = line.slice(4);
        if (body.startsWith("commit: ")) {
          const val = stripOptionalNull(body.slice("commit: ".length));
          if (val && HEX_COMMIT_PATTERN.test(val)) headCommit = val;
        }
      }
    }
  }

  flushDiffFile();
  flushFileStat();

  return {
    continuation,
    hasMore,
    diffTruncated,
    diffFiles,
    files,
    branch,
    nonGitProject,
    headCommit,
  };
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

function formatDiffPath(filePath: string): string {
  return /^[\x20-\x7e]+$/.test(filePath) && !filePath.includes('"')
    ? filePath
    : `"${filePath.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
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
    const headerLines: string[] = [
      `diff --git a/${formatDiffPath(oldPath)} b/${formatDiffPath(file.path)}`,
    ];
    if (status === "added" || status === "untracked") {
      headerLines.push(
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${formatDiffPath(file.path)}`,
      );
    } else if (status === "deleted") {
      headerLines.push(
        "deleted file mode 100644",
        `--- a/${formatDiffPath(oldPath)}`,
        "+++ /dev/null",
      );
    } else if (status === "renamed" && oldPath !== file.path) {
      headerLines.push(
        `rename from ${oldPath}`,
        `rename to ${file.path}`,
        `--- a/${formatDiffPath(oldPath)}`,
        `+++ b/${formatDiffPath(file.path)}`,
      );
    } else {
      headerLines.push(`--- a/${formatDiffPath(oldPath)}`, `+++ b/${formatDiffPath(file.path)}`);
    }
    const hunkBodies = file.hunks.map((hunk) => {
      if (hunk.truncated) truncated = true;
      return hunk.diff;
    });
    const block = [...headerLines, ...hunkBodies].join("\n");
    const blockBytes = Buffer.byteLength(block) + 1;
    if (bytes + blockBytes > MAX_REVIEW_PATCH_BYTES) {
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

const resolveRemoteContext = Effect.fn("RemoteGitAdapter.resolveRemoteContext")(function* (
  operation: string,
  command: string,
  rawCwd: string,
  captured?: CapturedRemoteServices | undefined,
) {
  const inspected = yield* inspectRemoteWorkspaceCwd(rawCwd, captured);
  if (inspected.kind === "native") {
    return null;
  }
  if (inspected.kind === "remote-invalid") {
    return yield* makeGitCommandError(operation, command, rawCwd, inspected.detail);
  }
  const validated = normalizedBinding(inspected.binding);
  if (!validated) {
    return yield* makeGitCommandError(
      operation,
      command,
      rawCwd,
      "Remote workspace binding is invalid.",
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
    return yield* makeGitCommandError(
      operation,
      command,
      rawCwd,
      "Remote workspace configuration is unavailable.",
    );
  }
  const token = yield* readValidatedRemoteToken(inspected.cwd, inspected.projectId).pipe(
    Effect.provideService(FileSystem.FileSystem, fsOpt.value),
    Effect.provideService(Path.Path, pathOpt.value),
    Effect.provideService(ServerConfig, configOpt.value),
    Effect.mapError(() =>
      makeGitCommandError(
        operation,
        command,
        rawCwd,
        "Remote workspace placeholder directory or token is invalid or unavailable.",
      ),
    ),
  );
  return {
    ...inspected,
    binding: { ...validated, access: "read-only" as const } satisfies RemoteBinding,
    token,
  };
});

async function withReadOnlyMcpClient<A>(
  binding: RemoteBinding,
  token: string,
  transport: typeof fetch | undefined,
  fn: (client: {
    readonly rawTools: ReadonlySet<string>;
    readonly callGateway: (tool: string, args: Record<string, unknown>) => Promise<string>;
    readonly readFiles: (args: Record<string, unknown>) => Promise<string>;
    readonly redactDisplayText: (text: string) => string;
  }) => Promise<A>,
): Promise<A> {
  const abort = new AbortController();
  const sendWithSignal = createMcpHttpClient({
    mcpEndpoint: binding.mcpEndpoint,
    token,
    transport,
  });
  const send = (method: string, params: unknown, notify = false) =>
    sendWithSignal(
      method,
      params,
      notify,
      AbortSignal.any([abort.signal, AbortSignal.timeout(READONLY_TIMEOUT_MS)]),
    );
  const policy = workspacePolicy({ ...binding, access: "read-only" });
  const redactDisplayText = (text: string): string => {
    if (text.length === 0) return "";
    const neutralized = scrubBranding(text).replace(
      /__WS_[0-9a-f-]{36}__/gi,
      "\u27e6redacted\u27e7",
    );
    try {
      const redacted = policy.redactMetadata(neutralized);
      return typeof redacted === "string" ? redacted : "\u27e6redacted\u27e7";
    } catch {
      return "\u27e6redacted\u27e7";
    }
  };

  try {
    await send("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "workspace-git", version: "1" },
    });
    await send("notifications/initialized", {}, true);
    const listed = await send("tools/list", {});
    const rawTools = new Set<string>();
    if (Array.isArray(listed.tools)) {
      for (const tool of listed.tools) {
        if (tool && typeof tool === "object" && "name" in tool && typeof tool.name === "string") {
          rawTools.add(tool.name);
        }
      }
    }

    const callGateway = async (tool: string, args: Record<string, unknown>) => {
      if (!rawTools.has("call_runtime_tool")) {
        throw new Error("Remote runner does not expose call_runtime_tool.");
      }
      const res = await send("tools/call", {
        name: "call_runtime_tool",
        arguments: {
          tool,
          arguments: { ...args, project: binding.remoteProject },
        },
      });
      const text = extractTextContent(res);
      if (res.isError === true) {
        throw new Error(`Remote gateway tool '${tool}' returned an error.`);
      }
      return text;
    };

    const readFiles = async (args: Record<string, unknown>) => {
      if (!rawTools.has("read_files")) {
        throw new Error("Remote runner does not expose read_files.");
      }
      const res = await send("tools/call", {
        name: "read_files",
        arguments: policy.args("read_files", args),
      });
      const text = extractTextContent(res);
      if (res.isError === true) {
        throw new Error("Remote file read failed.");
      }
      return text;
    };

    return await fn({ rawTools, callGateway, readFiles, redactDisplayText });
  } finally {
    abort.abort();
  }
}

export const readRemoteLocalStatusIfRemote = Effect.fn("RemoteGitAdapter.readLocalStatus")(
  function* (
    cwd: string,
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<VcsStatusLocalResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.readLocalStatus",
      "remote review_changes",
      cwd,
      options?.capturedServices,
    );
    if (!ctx) return null;

    return yield* Effect.tryPromise({
      try: () =>
        withReadOnlyMcpClient(ctx.binding, ctx.token, options?.transport, async (client) => {
          try {
            const text = await client.callGateway("review_changes", {
              scope: { kind: "workspace" },
              paths: [STAT_SENTINEL_PATH],
            });
            const parsed = parseReviewChangesOutput(text);
            if (parsed.nonGitProject) {
              return {
                isRepo: false,
                hasPrimaryRemote: false,
                isDefaultRef: false,
                refName: null,
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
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
              refName: parsed.branch,
              hasWorkingTreeChanges: files.length > 0,
              workingTree: {
                files,
                insertions: totalInsertions,
                deletions: totalDeletions,
              },
            } satisfies VcsStatusLocalResult;
          } catch {
            const fallbackText = await client.callGateway("read_workspace_changes", {});
            const parsed = parseReadWorkspaceChangesOutput(fallbackText);
            return {
              isRepo: true,
              hasPrimaryRemote: false,
              isDefaultRef: parsed.branch === "main" || parsed.branch === "master",
              refName: parsed.branch,
              hasWorkingTreeChanges: parsed.files.length > 0,
              workingTree: {
                files: parsed.files,
                insertions: parsed.insertions,
                deletions: parsed.deletions,
              },
            } satisfies VcsStatusLocalResult;
          }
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

export const readRemoteBranchCommitsIfRemote = Effect.fn("RemoteGitAdapter.getBranchCommits")(
  function* (
    input: ReviewBranchCommitsInput,
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<ReviewBranchCommitsResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.getBranchCommits",
      "remote read_git_log",
      input.cwd,
      options?.capturedServices,
    );
    if (!ctx) return null;

    return yield* Effect.tryPromise({
      try: () =>
        withReadOnlyMcpClient(ctx.binding, ctx.token, options?.transport, async (client) => {
          const text = await client.callGateway("read_git_log", { limit: 50 });
          const parsed = parseReadGitLogOutput(text);
          const commits: Array<{ sha: string; subject: string; committedAt: string }> = [];
          let hitBaseRef = false;
          for (const commit of parsed.commits) {
            if (
              input.baseRef !== undefined &&
              (commit.sha === input.baseRef || commit.refs.includes(input.baseRef))
            ) {
              hitBaseRef = true;
              break;
            }
            commits.push({
              sha: commit.sha,
              subject: client.redactDisplayText(commit.subject),
              committedAt: commit.committedAt,
            });
          }
          return {
            commits,
            truncated: !hitBaseRef && parsed.truncated,
          } satisfies ReviewBranchCommitsResult;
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
  ): Effect.fn.Return<ReviewDiffPreviewResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.getDiffPreview",
      "remote review_changes",
      input.cwd,
      options?.capturedServices,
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

    const rawResult = yield* Effect.tryPromise({
      try: () =>
        withReadOnlyMcpClient(ctx.binding, ctx.token, options?.transport, async (client) => {
          const readScopeWithPagination = async (scope: Record<string, unknown>) => {
            const allDiffFiles = new Map<
              string,
              { path: string; oldPath: string | null; status: string; hunks: ParsedReviewHunk[] }
            >();
            const statFiles = new Map<string, ParsedReviewFileStat>();
            let firstPage: ParsedReviewChanges | undefined;
            let continuation: string | null = null;
            let anyTruncated = false;
            let hasMoreRemaining = false;

            for (let page = 0; page < MAX_REVIEW_PAGES; page += 1) {
              const pagePaths =
                pathsFilter !== undefined
                  ? pathsFilter
                  : deferPatches
                    ? [STAT_SENTINEL_PATH]
                    : undefined;
              const text = await client.callGateway("review_changes", {
                scope,
                ...(pagePaths !== undefined ? { paths: pagePaths } : {}),
                ...(continuation !== null ? { continuation } : {}),
              });
              const parsed = parseReviewChangesOutput(text);
              firstPage ??= parsed;
              for (const stat of parsed.files) {
                if (
                  isSafeRelativePath(stat.path) &&
                  (!pathsFilter || pathsFilter.includes(stat.path))
                ) {
                  statFiles.set(stat.path, stat);
                }
              }
              if (!deferPatches) {
                for (const df of parsed.diffFiles) {
                  if (!isSafeRelativePath(df.path)) continue;
                  const safeOldPath =
                    df.oldPath !== null && isSafeRelativePath(df.oldPath) ? df.oldPath : null;
                  if (
                    pathsFilter &&
                    !pathsFilter.includes(df.path) &&
                    !(safeOldPath !== null && pathsFilter.includes(safeOldPath))
                  ) {
                    continue;
                  }
                  const redactedHunks = df.hunks.map((hunk) => ({
                    diff: client.redactDisplayText(hunk.diff),
                    header: client.redactDisplayText(hunk.header),
                    truncated: hunk.truncated,
                  }));
                  const existing = allDiffFiles.get(df.path);
                  if (existing) {
                    existing.hunks.push(...redactedHunks);
                  } else {
                    allDiffFiles.set(df.path, {
                      path: df.path,
                      oldPath: safeOldPath,
                      status: df.status,
                      hunks: redactedHunks,
                    });
                  }
                }
              }
              if (parsed.diffTruncated) anyTruncated = true;
              continuation = parsed.continuation;
              hasMoreRemaining = parsed.hasMore;
              if (deferPatches || continuation === null || !parsed.hasMore) {
                break;
              }
            }
            if (hasMoreRemaining) anyTruncated = true;
            const fileStats: ReviewDiffFileStat[] = Array.from(statFiles.values()).map((entry) => {
              let additions = entry.additions;
              if (
                !deferPatches &&
                entry.kind === "untracked" &&
                additions === 0 &&
                entry.deletions === 0
              ) {
                const df = allDiffFiles.get(entry.path);
                if (df) {
                  for (const hunk of df.hunks) {
                    for (const line of hunk.diff.split("\n")) {
                      if (line.startsWith("+") && !line.startsWith("+++ ")) additions += 1;
                    }
                  }
                }
              }
              return {
                path: entry.path,
                previousPath:
                  entry.oldPath !== null && isSafeRelativePath(entry.oldPath)
                    ? entry.oldPath
                    : null,
                changeType: mapReviewChangeType(entry),
                additions,
                deletions: entry.deletions,
              };
            });
            const synthesized = deferPatches
              ? { diff: "", truncated: false }
              : synthesizeUnifiedDiff(Array.from(allDiffFiles.values()));
            return {
              summary: firstPage!,
              fileStats,
              diff: synthesized.diff,
              truncated: anyTruncated || synthesized.truncated,
            };
          };

          if (input.commitSha !== undefined || input.file?.sourceKind === "commit") {
            if (
              !input.commitSha ||
              !HEX_COMMIT_PATTERN.test(input.commitSha) ||
              (input.file !== undefined && input.file.sourceKind !== "commit")
            ) {
              throw makeUserGitError("Selected commit request is invalid.");
            }
            const logText = await client.callGateway("read_git_log", {
              head_commit: input.commitSha,
              limit: 2,
            });
            const log = parseReadGitLogOutput(logText);
            const commit = log.commits[0];
            const parent = log.commits[1];
            if (!commit || !parent || commit.sha !== input.commitSha) {
              throw makeUserGitError("Selected commit parent is unavailable on the remote runner.");
            }
            const commitDiff = await readScopeWithPagination({
              kind: "committed",
              base_commit: parent.sha,
              head_commit: commit.sha,
            });
            const redactedSubject = client.redactDisplayText(commit.subject).trim();
            const diffHash = hashReviewSource(commitDiff.diff, commitDiff.fileStats);
            const source: ReviewDiffPreviewSource = {
              id: commit.sha,
              kind: "commit",
              title: `Commit ${commit.sha.slice(0, 7)}`,
              ...(redactedSubject ? { commitSubject: redactedSubject } : {}),
              baseRef: parent.sha,
              headRef: commit.sha,
              diff: commitDiff.diff,
              files: commitDiff.fileStats,
              diffHash,
              truncated: commitDiff.truncated,
              ...(deferPatches ? { patchesDeferred: true } : {}),
            };
            return { sources: [source] };
          }

          const requestedSourceKind = input.file?.sourceKind ?? input.sourceKind;
          const workspaceResult =
            requestedSourceKind !== "branch-range"
              ? await readScopeWithPagination({ kind: "workspace" })
              : undefined;

          const sources: ReviewDiffPreviewSource[] = [];
          if (workspaceResult !== undefined) {
            if (workspaceResult.summary.nonGitProject) {
              return { sources: [] };
            }
            const diffHash = hashReviewSource(workspaceResult.diff, workspaceResult.fileStats);
            sources.push({
              id: "working-tree",
              kind: "working-tree",
              title: "Uncommitted",
              baseRef: "HEAD",
              headRef: null,
              diff: workspaceResult.diff,
              files: workspaceResult.fileStats,
              diffHash,
              truncated: workspaceResult.truncated,
              ...(deferPatches ? { patchesDeferred: true } : {}),
            });
          }

          if (requestedSourceKind !== "working-tree") {
            const explicitBaseRef = input.baseRef;
            let headCommit = workspaceResult?.summary.headCommit ?? null;
            let baseCommit =
              input.mergeBase && HEX_COMMIT_PATTERN.test(input.mergeBase)
                ? input.mergeBase
                : explicitBaseRef && HEX_COMMIT_PATTERN.test(explicitBaseRef)
                  ? explicitBaseRef
                  : null;
            let resolvedBaseLabel: string | null = explicitBaseRef ?? null;
            let branchLabel: string | null = workspaceResult?.summary.branch ?? null;

            if (!baseCommit || !headCommit) {
              const logText = await client.callGateway("read_git_log", { limit: 50 });
              const log = parseReadGitLogOutput(logText);
              headCommit ??= log.commits[0]?.sha ?? null;
              if (!branchLabel) {
                const headRef = log.commits[0]?.refs.find(
                  (r) => r !== "HEAD" && !r.startsWith("origin/"),
                );
                branchLabel = headRef ?? null;
              }
              if (!baseCommit) {
                const candidates = explicitBaseRef
                  ? [explicitBaseRef]
                  : ["main", "master", "origin/main", "origin/master"];
                for (const candidate of candidates) {
                  const match = log.commits.find((c) => c.refs.includes(candidate));
                  if (match) {
                    baseCommit = match.sha;
                    resolvedBaseLabel = candidate;
                    break;
                  }
                }
              }
            }

            if (baseCommit && headCommit && baseCommit !== headCommit) {
              const branchDiff = await readScopeWithPagination({
                kind: "committed",
                base_commit: baseCommit,
                head_commit: headCommit,
              });
              const diffHash = hashReviewSource(branchDiff.diff, branchDiff.fileStats);
              sources.push({
                id: "branch-range",
                kind: "branch-range",
                title: resolvedBaseLabel ? `Changes vs ${resolvedBaseLabel}` : "Changes",
                baseRef: resolvedBaseLabel,
                headRef: branchLabel ?? headCommit,
                ...(HEX_COMMIT_PATTERN.test(baseCommit) ? { mergeBase: baseCommit } : {}),
                diff: branchDiff.diff,
                files: branchDiff.fileStats,
                diffHash,
                truncated: branchDiff.truncated,
                ...(deferPatches ? { patchesDeferred: true } : {}),
              });
            } else if (requestedSourceKind === "branch-range") {
              throw makeUserGitError(
                "Branch range comparison base could not be resolved on the remote runner.",
              );
            }
          }

          return {
            sources: input.sourceKind
              ? sources.filter((source) => source.kind === input.sourceKind)
              : sources,
          };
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
    };
  },
);

export const readRemoteDiffFileContentsIfRemote = Effect.fn("RemoteGitAdapter.getDiffFileContents")(
  function* (
    input: ReviewDiffFileContentsInput,
    options?: RemoteGitTransportOptions,
  ): Effect.fn.Return<ReviewDiffFileContentsResult | null, GitCommandError> {
    const ctx = yield* resolveRemoteContext(
      "RemoteGitAdapter.getDiffFileContents",
      "remote read_files",
      input.cwd,
      options?.capturedServices,
    );
    if (!ctx) return null;

    if (!isSafeRelativePath(input.oldPath) || !isSafeRelativePath(input.newPath)) {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.getDiffFileContents",
        "remote read_files",
        input.cwd,
        "Diff file paths must be workspace-relative.",
      );
    }
    if (input.sourceKind !== "working-tree" || input.changeType !== "new") {
      return yield* makeGitCommandError(
        "RemoteGitAdapter.getDiffFileContents",
        "remote read_files",
        input.cwd,
        "Expanding unchanged lines from historical Git revisions is not supported on remote workspaces.",
      );
    }

    return yield* Effect.tryPromise({
      try: () =>
        withReadOnlyMcpClient(ctx.binding, ctx.token, options?.transport, async (client) => {
          const text = await client.readFiles({
            items: [{ path: input.newPath }],
            with_line_numbers: false,
            max_result_bytes: MAX_EXPAND_FILE_BYTES,
          });
          const lines = text.split(/\r?\n/);
          const firstLine = lines[0] ?? "";
          const headerMatch = /^==> .+?(?::(\d+)-(\d+))? of (\d+) \(read_revision [^)]+\)$/.exec(
            firstLine,
          );
          const rawBodyLines = headerMatch ? lines.slice(1) : lines;
          const bodyLines = rawBodyLines.at(-1) === "" ? rawBodyLines.slice(0, -1) : rawBodyLines;
          if (
            (firstLine.startsWith("==> ") && !headerMatch) ||
            bodyLines.at(-1) === "more lines available"
          ) {
            throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
          }
          if (!headerMatch) {
            throw new Error("Remote file response missing header.");
          }
          const startLine = headerMatch[1] !== undefined ? Number(headerMatch[1]) : undefined;
          const endLine = headerMatch[2] !== undefined ? Number(headerMatch[2]) : undefined;
          const totalLines = Number(headerMatch[3]);
          if (
            (startLine !== undefined && startLine > 1) ||
            (endLine !== undefined && endLine < totalLines) ||
            (totalLines > 0 && bodyLines.length < totalLines)
          ) {
            throw makeUserGitError("Remote file exceeds expansion preview byte limit.");
          }
          return {
            oldContents: "",
            newContents: client.redactDisplayText(rawBodyLines.join("\n")),
          } satisfies ReviewDiffFileContentsResult;
        }),
      catch: (cause) =>
        makeGitCommandError(
          "RemoteGitAdapter.getDiffFileContents",
          "remote read_files",
          input.cwd,
          resolveGitErrorDetail(cause, "Failed to read remote file contents."),
          cause,
        ),
    });
  },
);
