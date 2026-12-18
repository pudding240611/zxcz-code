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
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import { quoteGitPatchPath, unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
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
  readonly headCommit?: string | null;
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

function findQuotedTokenEnd(text: string, start = 0): number {
  for (let at = start + 1; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (char === "\\") {
      at += 1;
      continue;
    }
    if (char === '"') return at;
  }
  return -1;
}

function unquoteIfGitQuoted(token: string): string {
  if (
    token.length >= 2 &&
    token.startsWith('"') &&
    token.endsWith('"') &&
    findQuotedTokenEnd(token) === token.length - 1
  ) {
    return unquoteGitPatchPath(token);
  }
  return token;
}

function normalizeRemoteGitPath(raw: string): string {
  if (raw.trim() === "") return "";
  return unquoteIfGitQuoted(raw);
}

function normalizeOptionalRemoteGitPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null") return null;
  return unquoteIfGitQuoted(raw);
}

function joinBraceRenameParts(prefix: string, middle: string, suffix: string): string {
  if (middle.length === 0) {
    if (prefix.endsWith("/") && suffix.startsWith("/")) {
      return `${prefix}${suffix.slice(1)}`;
    }
    if (prefix.length === 0 && suffix.startsWith("/")) {
      return suffix.slice(1);
    }
  }
  return `${prefix}${middle}${suffix}`;
}

function parsePorcelainShortStatusPath(
  statusCode: string,
  rawPathField: string,
): { readonly path: string; readonly oldPath: string | null } {
  const isRenameOrCopy = statusCode.includes("R") || statusCode.includes("C");
  if (!isRenameOrCopy) {
    return { path: unquoteIfGitQuoted(rawPathField), oldPath: null };
  }
  if (rawPathField.startsWith('"')) {
    const end = findQuotedTokenEnd(rawPathField);
    if (end !== -1 && rawPathField.slice(end + 1).startsWith(" -> ")) {
      return {
        oldPath: unquoteGitPatchPath(rawPathField.slice(0, end + 1)),
        path: unquoteIfGitQuoted(rawPathField.slice(end + 5)),
      };
    }
  }
  const arrowIndex = rawPathField.indexOf(" -> ");
  if (arrowIndex !== -1) {
    return {
      oldPath: unquoteIfGitQuoted(rawPathField.slice(0, arrowIndex)),
      path: unquoteIfGitQuoted(rawPathField.slice(arrowIndex + 4)),
    };
  }
  return { path: unquoteIfGitQuoted(rawPathField), oldPath: null };
}

function findAllArrowPositions(text: string, arrow: string): number[] {
  const positions: number[] = [];
  for (let at = text.indexOf(arrow); at !== -1; at = text.indexOf(arrow, at + 1)) {
    positions.push(at);
  }
  return positions;
}

function renderGitRenameStat(oldPath: string, newPath: string): string {
  let prefixEnd = 0;
  const minLen = Math.min(oldPath.length, newPath.length);
  for (let i = 0; i < minLen && oldPath.charCodeAt(i) === newPath.charCodeAt(i); i += 1) {
    if (oldPath.charAt(i) === "/") {
      prefixEnd = i + 1;
    }
  }
  let suffixLen = 0;
  const maxSuffix = minLen - Math.max(0, prefixEnd - 1);
  for (let i = 1; i <= maxSuffix; i += 1) {
    const oldCh = oldPath.charAt(oldPath.length - i);
    const newCh = newPath.charAt(newPath.length - i);
    if (oldCh !== newCh) break;
    if (oldCh === "/") {
      suffixLen = i;
    }
  }
  if (prefixEnd === 0 && suffixLen === 0) {
    return `${oldPath} => ${newPath}`;
  }
  const prefix = oldPath.slice(0, prefixEnd);
  const suffix = suffixLen > 0 ? oldPath.slice(oldPath.length - suffixLen) : "";
  const oldMidEnd = Math.max(prefixEnd, oldPath.length - suffixLen);
  const newMidEnd = Math.max(prefixEnd, newPath.length - suffixLen);
  const oldMid = oldPath.slice(prefixEnd, oldMidEnd);
  const newMid = newPath.slice(prefixEnd, newMidEnd);
  return `${prefix}{${oldMid} => ${newMid}}${suffix}`;
}

const GIT_QUOTE_ESCAPES_BY_BYTE: Readonly<Record<number, string>> = {
  0x07: "\\a",
  0x08: "\\b",
  0x09: "\\t",
  0x0a: "\\n",
  0x0b: "\\v",
  0x0c: "\\f",
  0x0d: "\\r",
  0x22: '\\"',
  0x5c: "\\\\",
};

function quoteGitDiffStatPath(path: string): string {
  const bytes = Buffer.from(path, "utf8");
  let needsQuote = false;
  for (const byte of bytes) {
    if (byte < 0x20 || byte === 0x22 || byte === 0x5c || byte >= 0x7f) {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) return path;
  let body = "";
  for (const byte of bytes) {
    const named = GIT_QUOTE_ESCAPES_BY_BYTE[byte];
    if (named !== undefined) {
      body += named;
    } else if (byte < 0x20 || byte >= 0x7f) {
      body += `\\${byte.toString(8).padStart(3, "0")}`;
    } else {
      body += String.fromCharCode(byte);
    }
  }
  return `"${body}"`;
}

function renderGitRenameStatForQuoteMode(
  oldPath: string,
  newPath: string,
  quoteNonAscii: boolean,
): string {
  const quotedOld = quoteNonAscii ? quoteGitDiffStatPath(oldPath) : quoteGitPatchPath(oldPath);
  const quotedNew = quoteNonAscii ? quoteGitDiffStatPath(newPath) : quoteGitPatchPath(newPath);
  // Git's pprint_rename skips brace compression whenever either side requires C-quoting.
  if (quotedOld !== oldPath || quotedNew !== newPath) {
    return `${quotedOld} => ${quotedNew}`;
  }
  return renderGitRenameStat(oldPath, newPath);
}

interface KnownTrackedRename {
  readonly oldPath: string;
  readonly newPath: string;
  readonly worktreeDeleted: boolean;
}

function compareGitPathsUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function matchesAbbreviatedLabel(rendered: string, field: string, rawSuffix: string): boolean {
  return rendered.length > field.length && rendered.endsWith(rawSuffix);
}

function matchAbbreviatedStatPath(
  field: string,
  knownStatusPaths: ReadonlySet<string>,
  knownRenames: ReadonlyArray<{ readonly oldPath: string; readonly newPath: string }>,
  excludedPaths: ReadonlySet<string>,
): string | null {
  const rawSuffix = field.slice(3);
  if (rawSuffix.length === 0) return null;
  const matches = new Set<string>();
  for (const statusPath of knownStatusPaths) {
    if (excludedPaths.has(statusPath)) continue;
    if (
      matchesAbbreviatedLabel(statusPath, field, rawSuffix) ||
      matchesAbbreviatedLabel(quoteGitPatchPath(statusPath), field, rawSuffix) ||
      matchesAbbreviatedLabel(quoteGitDiffStatPath(statusPath), field, rawSuffix)
    ) {
      matches.add(statusPath);
    }
  }
  for (const rename of knownRenames) {
    if (excludedPaths.has(rename.newPath)) continue;
    if (
      matchesAbbreviatedLabel(
        renderGitRenameStatForQuoteMode(rename.oldPath, rename.newPath, false),
        field,
        rawSuffix,
      ) ||
      matchesAbbreviatedLabel(
        renderGitRenameStatForQuoteMode(rename.oldPath, rename.newPath, true),
        field,
        rawSuffix,
      )
    ) {
      matches.add(rename.newPath);
    }
  }
  return matches.size === 1 ? (matches.values().next().value ?? null) : null;
}

function findBraceRenameSpans(
  field: string,
): Array<{ readonly open: number; readonly close: number }> {
  const spans: Array<{ readonly open: number; readonly close: number }> = [];
  for (let open = field.indexOf("{"); open !== -1; open = field.indexOf("{", open + 1)) {
    let depth = 0;
    for (let i = open; i < field.length; i += 1) {
      const ch = field.charAt(i);
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          if (field.slice(open + 1, i).includes(" => ")) {
            spans.push({ open, close: i });
          }
          break;
        }
      }
    }
  }
  return spans;
}

function extractDiffStatRenameCandidates(field: string): {
  readonly quotedCandidates: ReadonlyArray<{ readonly oldPath: string; readonly newPath: string }>;
  readonly braceCandidates: ReadonlyArray<{ readonly oldPath: string; readonly newPath: string }>;
  readonly topCandidates: ReadonlyArray<{ readonly oldPath: string; readonly newPath: string }>;
} {
  const quotedCandidates: Array<{ readonly oldPath: string; readonly newPath: string }> = [];
  if (field.startsWith('"')) {
    const end = findQuotedTokenEnd(field);
    if (end !== -1 && field.slice(end + 1).startsWith(" => ")) {
      quotedCandidates.push({
        oldPath: unquoteGitPatchPath(field.slice(0, end + 1)),
        newPath: unquoteIfGitQuoted(field.slice(end + 5)),
      });
    }
  } else if (field.endsWith('"')) {
    for (const pos of findAllArrowPositions(field, " => ")) {
      const rightRaw = field.slice(pos + 4);
      if (rightRaw.startsWith('"') && findQuotedTokenEnd(rightRaw) === rightRaw.length - 1) {
        quotedCandidates.push({
          oldPath: field.slice(0, pos),
          newPath: unquoteGitPatchPath(rightRaw),
        });
      }
    }
  }
  const braceCandidates: Array<{ readonly oldPath: string; readonly newPath: string }> = [];
  for (const span of findBraceRenameSpans(field)) {
    const prefix = field.slice(0, span.open);
    const inner = field.slice(span.open + 1, span.close);
    const suffix = field.slice(span.close + 1);
    for (const pos of findAllArrowPositions(inner, " => ")) {
      braceCandidates.push({
        oldPath: unquoteIfGitQuoted(
          joinBraceRenameParts(prefix, unquoteIfGitQuoted(inner.slice(0, pos)), suffix),
        ),
        newPath: unquoteIfGitQuoted(
          joinBraceRenameParts(prefix, unquoteIfGitQuoted(inner.slice(pos + 4)), suffix),
        ),
      });
    }
  }
  const topCandidates: Array<{ readonly oldPath: string; readonly newPath: string }> = [];
  for (const pos of findAllArrowPositions(field, " => ")) {
    topCandidates.push({
      oldPath: unquoteIfGitQuoted(field.slice(0, pos)),
      newPath: unquoteIfGitQuoted(field.slice(pos + 4)),
    });
  }
  return { quotedCandidates, braceCandidates, topCandidates };
}

function findMatchingTrackedDiffStatPaths(
  field: string,
  knownDiffStatPaths: ReadonlySet<string>,
  knownRenames: ReadonlyArray<KnownTrackedRename>,
  rawStatLabels: ReadonlySet<string>,
): {
  readonly livePaths: ReadonlyArray<string>;
  readonly allPaths: ReadonlyArray<string>;
} {
  if (
    field.length >= 2 &&
    field.startsWith('"') &&
    field.endsWith('"') &&
    findQuotedTokenEnd(field) === field.length - 1
  ) {
    const unquoted = unquoteGitPatchPath(field);
    const matched = knownDiffStatPaths.has(unquoted) ? [unquoted] : [];
    return { livePaths: matched, allPaths: matched };
  }
  const liveSet = new Set<string>();
  const allSet = new Set<string>();
  if (knownDiffStatPaths.has(field)) {
    liveSet.add(field);
    allSet.add(field);
  }
  if (knownRenames.length > 0) {
    const { quotedCandidates, braceCandidates } = extractDiffStatRenameCandidates(field);
    const structuredCandidates = [...quotedCandidates, ...braceCandidates];
    for (const rename of knownRenames) {
      const rendered = renderGitRenameStat(rename.oldPath, rename.newPath);
      const matches =
        rendered === field ||
        structuredCandidates.some(
          (cand) => cand.oldPath === rename.oldPath && cand.newPath === rename.newPath,
        ) ||
        (`${rename.oldPath} => ${rename.newPath}` === field && !rawStatLabels.has(rendered));
      if (matches) {
        allSet.add(rename.newPath);
        if (!rename.worktreeDeleted) {
          liveSet.add(rename.newPath);
        }
      }
    }
  }
  return {
    livePaths: Array.from(liveSet).sort(compareGitPathsUtf8),
    allPaths: Array.from(allSet).sort(compareGitPathsUtf8),
  };
}

function parseFallbackDiffStatPath(
  rawField: string,
  knownDiffStatPaths: ReadonlySet<string>,
  knownRenames: ReadonlyArray<{ readonly oldPath: string; readonly newPath: string }>,
  rejectedUnsafeStatusPaths: ReadonlySet<string>,
): string | null {
  // Leading spaces after the single diffstat indent belong to the filename and must survive validation.
  const field = rawField;
  if (
    field.length >= 2 &&
    field.startsWith('"') &&
    field.endsWith('"') &&
    findQuotedTokenEnd(field) === field.length - 1
  ) {
    return unquoteGitPatchPath(field);
  }
  if (rejectedUnsafeStatusPaths.has(field)) {
    return null;
  }
  const { quotedCandidates, braceCandidates, topCandidates } =
    extractDiffStatRenameCandidates(field);
  if (quotedCandidates.length > 0) {
    return quotedCandidates[0]!.newPath;
  }
  const allCandidates = [...braceCandidates, ...topCandidates];
  if (allCandidates.length === 0) {
    return field;
  }
  if (knownRenames.length > 0) {
    const matchedRename = allCandidates.find((candidate) =>
      knownRenames.some(
        (rename) => rename.oldPath === candidate.oldPath && rename.newPath === candidate.newPath,
      ),
    );
    if (matchedRename) return matchedRename.newPath;
  }
  if (knownDiffStatPaths.size > 0) {
    const matchedStatus = allCandidates.find((candidate) =>
      knownDiffStatPaths.has(candidate.newPath),
    );
    if (matchedStatus) return matchedStatus.newPath;
  }
  return allCandidates[0]!.newPath;
}

function stripLeadingKey(line: string, keyPrefix: string): string | undefined {
  return line.startsWith(keyPrefix) ? line.slice(keyPrefix.length) : undefined;
}

function asJsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasGatewayErrorRecord(record: Readonly<Record<string, unknown>>): boolean {
  if (
    record.success === false ||
    record.ok === false ||
    record.isError === true ||
    record.is_error === true ||
    (record.exit_code !== undefined && record.exit_code !== null && record.exit_code !== 0) ||
    (record.exitCode !== undefined && record.exitCode !== null && record.exitCode !== 0) ||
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

function hasPlainTextGatewayErrorLine(trimmedLine: string): boolean {
  const errorMatch = /^(?:error|fatal):\s*(.*)$/i.exec(trimmedLine);
  if (errorMatch) {
    const value = (errorMatch[1] ?? "").trim().toLowerCase();
    return value.length === 0 || (value !== "none" && value !== "null" && value !== "false");
  }
  const flagMatch = /^(?:success|ok|is_error|isError):\s*(.*)$/i.exec(trimmedLine);
  if (flagMatch) {
    const key = trimmedLine.slice(0, trimmedLine.indexOf(":")).trim().toLowerCase();
    const value = (flagMatch[1] ?? "").trim().toLowerCase();
    return key === "success" || key === "ok" ? value !== "true" : value !== "false";
  }
  const exitMatch = /^(?:exit_code|exitCode):\s*(.*)$/i.exec(trimmedLine);
  if (exitMatch) {
    return (exitMatch[1] ?? "").trim() !== "0";
  }
  const stateMatch = /^(?:status|state|command_execution_state):\s*(.*)$/i.exec(trimmedLine);
  if (stateMatch) {
    return !/^(?:ok|success|succeeded|completed|clean)$/i.test((stateMatch[1] ?? "").trim());
  }
  return false;
}

function extractGatewayErrorDetail(record: Readonly<Record<string, unknown>>): string {
  const detail =
    typeof record.error === "string"
      ? record.error
      : (asJsonRecord(record.error)?.message ??
        (typeof record.output === "string" ? record.output : undefined));
  return typeof detail === "string" && detail.trim()
    ? detail
    : "Remote workspace tool returned an error.";
}

function unwrapGatewayJson(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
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
  const inner = asJsonRecord(root.output);
  if (hasGatewayErrorRecord(root)) {
    throw new Error(extractGatewayErrorDetail(root));
  }
  if (inner && hasGatewayErrorRecord(inner)) {
    throw new Error(extractGatewayErrorDetail(inner));
  }
  return inner ?? root;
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
  let plainText = text;
  if (jsonOutput) {
    if (Array.isArray(jsonOutput.commits)) {
      const commits: ParsedLogCommit[] = [];
      for (const rawCommit of jsonOutput.commits) {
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
      const head = jsonOutput.head_commit;
      return {
        commits,
        truncated: jsonOutput.truncated === true,
        ...("head_commit" in jsonOutput
          ? { headCommit: typeof head === "string" && HEX_COMMIT_PATTERN.test(head) ? head : null }
          : {}),
      };
    }
    if (typeof jsonOutput.output === "string") {
      plainText = jsonOutput.output;
    } else {
      throw new Error("Unrecognized remote git log response.");
    }
  }

  const lines = plainText.split(/\r?\n/);
  const commits: ParsedLogCommit[] = [];
  let truncated = false;
  let headCommit: string | null | undefined;
  let inCommits = false;
  let sawCommitsSection = false;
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
      sawCommitsSection = true;
      continue;
    }
    if (inCommits && /^[^\s]/.test(line)) {
      flush();
      inCommits = false;
    }
    if (!inCommits) {
      if (hasPlainTextGatewayErrorLine(line.trim())) {
        throw new Error("Remote git log query returned an error.");
      }
      if (line.startsWith("head_commit: ")) {
        const head = line.slice("head_commit: ".length).trim();
        headCommit = HEX_COMMIT_PATTERN.test(head) ? head : null;
      }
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
    if (hasPlainTextGatewayErrorLine(line.trim())) {
      throw new Error("Remote git log query returned an error.");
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
  if (!sawCommitsSection) {
    throw new Error("Unrecognized remote git log response.");
  }
  return { commits, truncated, ...(headCommit === undefined ? {} : { headCommit }) };
}

export function parseReadWorkspaceChangesOutput(text: string): {
  readonly branch: string | null;
  readonly nonGitProject: boolean;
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
  if (trimmedText.startsWith("{") || trimmedText.startsWith("[")) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmedText);
    } catch {
      throw new Error("Malformed JSON response from remote workspace changes query.");
    }
    const root = asJsonRecord(parsedJson);
    if (!root) {
      throw new Error("Unrecognized remote workspace changes response.");
    }
    const inner = asJsonRecord(root.output);
    const summaryObj = asJsonRecord(root.summary) ?? asJsonRecord(inner?.summary);
    if (
      hasGatewayErrorRecord(root) ||
      (inner !== undefined && hasGatewayErrorRecord(inner)) ||
      (summaryObj !== undefined && hasGatewayErrorRecord(summaryObj))
    ) {
      throw new Error("Remote workspace changes query returned an error.");
    }
    if (
      root.non_git_project === true ||
      inner?.non_git_project === true ||
      summaryObj?.non_git_project === true
    ) {
      return { branch: null, nonGitProject: true, files: [], insertions: 0, deletions: 0 };
    }
    if (typeof root.output !== "string") {
      throw new Error("Unrecognized remote workspace changes response.");
    }
    sourceText = root.output;
  }
  const lines = sourceText.split(/\r?\n/);
  let branch: string | null = null;
  let sawBranchHeader = false;
  let nonGitProject = false;
  const rawStats: Array<{
    readonly rawPath: string;
    readonly insertions: number;
    readonly deletions: number;
  }> = [];
  const statusPaths: string[] = [];
  const seenStatusPaths = new Set<string>();
  const knownDiffStatPaths = new Set<string>();
  const rejectedUnsafeStatusPaths = new Set<string>();
  const rejectedRightTrimmedPaths = new Set<string>();
  const rejectedRightTrimmedRenameLabels = new Set<string>();
  const knownRenames: KnownTrackedRename[] = [];

  for (const line of lines) {
    if (line.startsWith("## ")) {
      sawBranchHeader = true;
      const header = line.slice(3).trim();
      const trackingSplit = header.split("...")[0]?.trim() ?? header;
      if (trackingSplit.startsWith("No commits yet on ")) {
        branch = trackingSplit.slice("No commits yet on ".length).trim() || null;
      } else if (!trackingSplit.startsWith("HEAD")) {
        branch = trackingSplit || null;
      }
      continue;
    }
    if (/^\s*non_git_project:\s*true\s*$/.test(line)) {
      nonGitProject = true;
      continue;
    }
    const binaryStatMatch = /^ (.+?)\s+\|\s+Bin\s+\d+\s+->\s+\d+\s+bytes(?:\s.*)?$/i.exec(line);
    if (binaryStatMatch) {
      rawStats.push({ rawPath: binaryStatMatch[1]!, insertions: 0, deletions: 0 });
      continue;
    }
    const statMatch = /^ (.+?)\s+\|\s+(\d+)\s*([+-]*)$/.exec(line);
    if (statMatch) {
      const total = Number(statMatch[2]);
      const plus = (statMatch[3]!.match(/\+/g) ?? []).length;
      const minus = (statMatch[3]!.match(/-/g) ?? []).length;
      if (plus + minus === total) {
        rawStats.push({ rawPath: statMatch[1]!, insertions: plus, deletions: minus });
      } else if (plus + minus > 0) {
        const insertions = Math.round((total * plus) / (plus + minus));
        rawStats.push({
          rawPath: statMatch[1]!,
          insertions,
          deletions: total - insertions,
        });
      } else {
        rawStats.push({ rawPath: statMatch[1]!, insertions: 0, deletions: 0 });
      }
      continue;
    }
    const statusMatch = /^(\?\?|!!|[MARCUDT][ MARCUDT?]|[ MARCUDT?][MARCUDT]|[MARCUDT]) (.+)$/.exec(
      line,
    );
    if (statusMatch) {
      const statusCode = statusMatch[1]!;
      const parsedStatus = parsePorcelainShortStatusPath(statusCode, statusMatch[2]!);
      if (parsedStatus.path && isSafeRelativePath(parsedStatus.path)) {
        if (!seenStatusPaths.has(parsedStatus.path)) {
          seenStatusPaths.add(parsedStatus.path);
          statusPaths.push(parsedStatus.path);
        }
        // Git diffstat covers tracked entries only; untracked/ignored filenames like `a => b` must not steal rename stats.
        if (statusCode !== "??" && statusCode !== "!!") {
          knownDiffStatPaths.add(parsedStatus.path);
          if (parsedStatus.oldPath) {
            knownRenames.push({
              oldPath: parsedStatus.oldPath,
              newPath: parsedStatus.path,
              worktreeDeleted: statusCode.endsWith("D"),
            });
          }
        }
      } else if (parsedStatus.path && statusCode !== "??" && statusCode !== "!!") {
        rejectedUnsafeStatusPaths.add(parsedStatus.path);
        const rightTrimmed = parsedStatus.path.trimEnd();
        if (rightTrimmed !== parsedStatus.path) {
          rejectedUnsafeStatusPaths.add(rightTrimmed);
          rejectedRightTrimmedPaths.add(rightTrimmed);
          if (parsedStatus.oldPath) {
            rejectedRightTrimmedRenameLabels.add(
              renderGitRenameStat(parsedStatus.oldPath, rightTrimmed),
            );
            rejectedRightTrimmedRenameLabels.add(
              renderGitRenameStatForQuoteMode(parsedStatus.oldPath, rightTrimmed, false),
            );
            rejectedRightTrimmedRenameLabels.add(
              renderGitRenameStatForQuoteMode(parsedStatus.oldPath, rightTrimmed, true),
            );
            rejectedRightTrimmedRenameLabels.add(`${parsedStatus.oldPath} => ${rightTrimmed}`);
          }
        }
      }
      continue;
    }
    if (hasPlainTextGatewayErrorLine(line.trim())) {
      throw new Error("Remote workspace changes query returned an error.");
    }
  }

  if (nonGitProject) {
    return { branch: null, nonGitProject: true, files: [], insertions: 0, deletions: 0 };
  }

  const rawStatCounts = new Map<string, number>();
  for (const entry of rawStats) {
    rawStatCounts.set(entry.rawPath, (rawStatCounts.get(entry.rawPath) ?? 0) + 1);
  }
  const rawStatLabels = new Set(rawStatCounts.keys());
  const exactResultsByLabel = new Map<
    string,
    { readonly livePaths: ReadonlyArray<string>; readonly allPaths: ReadonlyArray<string> }
  >();
  const exactMatchedPaths = new Set<string>();
  for (const rawPath of rawStatLabels) {
    const exact = findMatchingTrackedDiffStatPaths(
      rawPath,
      knownDiffStatPaths,
      knownRenames,
      rawStatLabels,
    );
    exactResultsByLabel.set(rawPath, exact);
    for (const matchedPath of exact.allPaths) {
      exactMatchedPaths.add(matchedPath);
    }
  }

  const hasKnownStatusContext =
    knownDiffStatPaths.size > 0 || knownRenames.length > 0 || rejectedUnsafeStatusPaths.size > 0;
  const resolvedTargetsByLabel = new Map<string, ReadonlyArray<string | null>>();
  for (const [rawPath, rowCount] of rawStatCounts) {
    const { livePaths, allPaths } = exactResultsByLabel.get(rawPath)!;
    if (allPaths.length >= 1) {
      // Git sorts diffstat rows by destination path in UTF-8 byte order, matching sorted tracked targets.
      if (rawPath.startsWith("...") && rowCount === livePaths.length + 1) {
        const abbrev = matchAbbreviatedStatPath(
          rawPath,
          knownDiffStatPaths,
          knownRenames,
          exactMatchedPaths,
        );
        resolvedTargetsByLabel.set(
          rawPath,
          abbrev !== null
            ? [...livePaths, abbrev].sort(compareGitPathsUtf8)
            : Array.from({ length: rowCount }, () => null),
        );
      } else if (allPaths.length === 1 && !rawPath.startsWith("...")) {
        const singleTarget =
          rowCount > 1 &&
          (rejectedUnsafeStatusPaths.has(rawPath) || rejectedRightTrimmedRenameLabels.has(rawPath))
            ? null
            : allPaths[0]!;
        resolvedTargetsByLabel.set(
          rawPath,
          Array.from({ length: rowCount }, () => singleTarget),
        );
      } else {
        const aligned =
          rowCount === livePaths.length
            ? livePaths
            : rowCount === allPaths.length
              ? allPaths
              : Array.from({ length: rowCount }, () => null);
        resolvedTargetsByLabel.set(rawPath, aligned);
      }
    } else if (rawPath.startsWith("...") && hasKnownStatusContext) {
      const matched =
        rowCount === 1
          ? matchAbbreviatedStatPath(rawPath, knownDiffStatPaths, knownRenames, exactMatchedPaths)
          : null;
      resolvedTargetsByLabel.set(
        rawPath,
        Array.from({ length: rowCount }, () => matched),
      );
    } else {
      const fallback = parseFallbackDiffStatPath(
        rawPath,
        knownDiffStatPaths,
        knownRenames,
        rejectedUnsafeStatusPaths,
      );
      resolvedTargetsByLabel.set(
        rawPath,
        Array.from({ length: rowCount }, () => fallback),
      );
    }
  }

  const stats = new Map<string, { insertions: number; deletions: number }>();
  const nextRowIndexByLabel = new Map<string, number>();
  for (const entry of rawStats) {
    const rowIndex = nextRowIndexByLabel.get(entry.rawPath) ?? 0;
    nextRowIndexByLabel.set(entry.rawPath, rowIndex + 1);
    const filePath = resolvedTargetsByLabel.get(entry.rawPath)?.[rowIndex] ?? null;
    if (
      filePath !== null &&
      isSafeRelativePath(filePath) &&
      (!rejectedRightTrimmedPaths.has(filePath) || knownDiffStatPaths.has(filePath))
    ) {
      stats.set(filePath, { insertions: entry.insertions, deletions: entry.deletions });
    }
  }

  if (!sawBranchHeader && stats.size === 0 && statusPaths.length === 0) {
    throw new Error("Unrecognized remote workspace changes response.");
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
  return {
    branch,
    nonGitProject: false,
    files,
    insertions: totalInsertions,
    deletions: totalDeletions,
  };
}

export function parseReviewChangesOutput(text: string): ParsedReviewChanges {
  const jsonOutput = unwrapGatewayJson(text);
  let plainText = text;
  if (jsonOutput) {
    const hasStructuredFields =
      asJsonRecord(jsonOutput.diff) !== undefined ||
      Array.isArray(jsonOutput.files) ||
      asJsonRecord(jsonOutput.summary) !== undefined;
    if (hasStructuredFields) {
      const diffObj = asJsonRecord(jsonOutput.diff);
      const summaryObj = asJsonRecord(jsonOutput.summary);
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
          const filePath = typeof df?.path === "string" ? normalizeRemoteGitPath(df.path) : "";
          if (!filePath) continue;
          const hunks: ParsedReviewHunk[] = [];
          if (Array.isArray(df?.hunks)) {
            for (const rawHunk of df.hunks) {
              const hunk = asJsonRecord(rawHunk);
              if (typeof hunk?.diff !== "string") continue;
              hunks.push({
                diff: hunk.diff,
                header:
                  typeof hunk.header === "string"
                    ? hunk.header
                    : (hunk.diff.split("\n", 1)[0] ?? ""),
                truncated: hunk.truncated === true,
              });
            }
          }
          diffFiles.push({
            path: filePath,
            oldPath:
              typeof df?.old_path === "string"
                ? normalizeOptionalRemoteGitPath(df.old_path)
                : typeof df?.previous_path === "string"
                  ? normalizeOptionalRemoteGitPath(df.previous_path)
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
          const filePath = typeof stat?.path === "string" ? normalizeRemoteGitPath(stat.path) : "";
          if (!filePath) continue;
          files.push({
            path: filePath,
            oldPath:
              typeof stat?.previous_path === "string"
                ? normalizeOptionalRemoteGitPath(stat.previous_path)
                : typeof stat?.old_path === "string"
                  ? normalizeOptionalRemoteGitPath(stat.old_path)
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
      const headObj = asJsonRecord(summaryObj?.head);
      const rawHead =
        typeof headObj?.commit === "string" ? stripOptionalNull(headObj.commit) : null;
      return {
        continuation:
          typeof jsonOutput.continuation === "string"
            ? stripOptionalNull(jsonOutput.continuation)
            : null,
        hasMore: diffObj?.has_more === true,
        diffTruncated: diffObj?.truncated === true,
        diffFiles,
        files,
        branch:
          typeof summaryObj?.branch === "string" ? stripOptionalNull(summaryObj.branch) : null,
        nonGitProject: summaryObj?.non_git_project === true,
        headCommit: rawHead && HEX_COMMIT_PATTERN.test(rawHead) ? rawHead : null,
      };
    }
    if (typeof jsonOutput.output === "string") {
      plainText = jsonOutput.output;
    } else {
      throw new Error("Unrecognized remote review_changes response.");
    }
  }

  const lines = plainText.split(/\r?\n/);
  let sawKnownSection = false;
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
      if (hasPlainTextGatewayErrorLine(line.trim())) {
        throw new Error("Remote review_changes returned an error.");
      }
      if (line.startsWith("continuation: ")) {
        continuation = stripOptionalNull(line.slice("continuation: ".length));
        section = "root";
      } else if (line === "diff:") {
        section = "diff";
        sawKnownSection = true;
      } else if (line === "files:") {
        section = "files";
        sawKnownSection = true;
      } else if (line === "summary:") {
        section = "summary";
        sawKnownSection = true;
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
        if (hasPlainTextGatewayErrorLine(body.trim())) {
          throw new Error("Remote review_changes diff returned an error.");
        }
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
        if (body.startsWith("path: "))
          currentDiffFile.path = normalizeRemoteGitPath(body.slice("path: ".length));
        else if (body.startsWith("old_path: "))
          currentDiffFile.oldPath = normalizeOptionalRemoteGitPath(body.slice("old_path: ".length));
        else if (body.startsWith("previous_path: "))
          currentDiffFile.oldPath = normalizeOptionalRemoteGitPath(
            body.slice("previous_path: ".length),
          );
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
      if (line.startsWith("  ") && !line.startsWith("    ") && !/^  \[\d+\]$/.test(line)) {
        if (hasPlainTextGatewayErrorLine(line.slice(2).trim())) {
          throw new Error("Remote review_changes files returned an error.");
        }
      }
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
          currentFileStat.path = normalizeRemoteGitPath(body.slice("path: ".length));
        else if (body.startsWith("old_path: "))
          currentFileStat.oldPath = normalizeOptionalRemoteGitPath(body.slice("old_path: ".length));
        else if (body.startsWith("previous_path: "))
          currentFileStat.oldPath = normalizeOptionalRemoteGitPath(
            body.slice("previous_path: ".length),
          );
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
        if (hasPlainTextGatewayErrorLine(body.trim())) {
          throw new Error("Remote review_changes summary returned an error.");
        }
        if (body.startsWith("branch: ")) branch = stripOptionalNull(body.slice("branch: ".length));
        else if (body.startsWith("non_git_project: "))
          nonGitProject = body.slice("non_git_project: ".length).trim() === "true";
        continue;
      }
      if (inSummaryHead && line.startsWith("    ") && !line.startsWith("      ")) {
        const body = line.slice(4);
        if (hasPlainTextGatewayErrorLine(body.trim())) {
          throw new Error("Remote review_changes summary returned an error.");
        }
        if (body.startsWith("commit: ")) {
          const val = stripOptionalNull(body.slice("commit: ".length));
          if (val && HEX_COMMIT_PATTERN.test(val)) headCommit = val;
        }
      }
    }
  }

  flushDiffFile();
  flushFileStat();

  if (!sawKnownSection) {
    throw new Error("Unrecognized remote review_changes response.");
  }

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
  { binding, token }: { readonly binding: RemoteBinding; readonly token: string },
  transport: typeof fetch | undefined,
  interrupt: AbortSignal,
  fn: (client: {
    readonly rawTools: ReadonlySet<string>;
    readonly callGateway: (tool: string, args: Record<string, unknown>) => Promise<string>;
    readonly readFiles: (args: Record<string, unknown>) => Promise<string>;
    readonly redactDisplayText: (text: string) => string;
  }) => Promise<A>,
): Promise<A> {
  const abort = new AbortController();
  // The handshake and all pages share the caller's cancellation and one deadline.
  const signal = AbortSignal.any([
    interrupt,
    abort.signal,
    AbortSignal.timeout(READONLY_TIMEOUT_MS),
  ]);
  const sendWithSignal = createMcpHttpClient({
    mcpEndpoint: binding.mcpEndpoint,
    token,
    transport,
  });
  const send = (method: string, params: unknown, notify = false) =>
    sendWithSignal(method, params, notify, signal);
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
    const isMcpErrorResult = (res: Readonly<Record<string, unknown>>) =>
      res.isError === true ||
      res.is_error === true ||
      res.ok === false ||
      res.success === false ||
      (res.error !== undefined && res.error !== null && res.error !== false && res.error !== "");
    const initRes = await send("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "workspace-git", version: "1" },
    });
    if (isMcpErrorResult(initRes)) {
      throw new Error("Remote runner rejected workspace initialization.");
    }
    await send("notifications/initialized", {}, true);
    const listed = await send("tools/list", {});
    if (isMcpErrorResult(listed) || !Array.isArray(listed.tools)) {
      throw new Error("Remote runner failed to list tools.");
    }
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
      if (isMcpErrorResult(res)) {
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
      if (isMcpErrorResult(res)) {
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
      try: (signal) =>
        withReadOnlyMcpClient(ctx, options?.transport, signal, async (client) => {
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

const MAX_BRANCH_LOG_COMMITS = 100;

async function scanRemoteGitLogForBase(input: {
  readonly client: {
    readonly callGateway: (tool: string, args: Record<string, unknown>) => Promise<string>;
  };
  readonly explicitBaseRef?: string | undefined;
  readonly initialBaseCommit?: string | null | undefined;
  readonly initialHeadCommit?: string | null | undefined;
  readonly initialBranchLabel?: string | null | undefined;
  readonly collectCommits?: boolean | undefined;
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

  for (let page = 0; page < 10; page += 1) {
    let logText: string;
    try {
      logText = await input.client.callGateway("read_git_log", {
        limit: MAX_BRANCH_LOG_COMMITS,
        ...(page > 0 ? { skip: page * MAX_BRANCH_LOG_COMMITS } : {}),
        ...(headCommit ? { head_commit: headCommit } : {}),
      });
    } catch (err) {
      if (page === 0) throw err;
      break;
    }
    const log = parseReadGitLogOutput(logText);
    const firstSha = log.commits[0]?.sha;
    const pageHead = headCommit ?? log.headCommit;
    // The first row must identify the snapshot. On later pages, only the reported HEAD
    // identifies it: the first row changes because the log request skips earlier commits.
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
      options?.capturedServices,
    );
    if (!ctx) return null;

    return yield* Effect.tryPromise({
      try: (signal) =>
        withReadOnlyMcpClient(ctx, options?.transport, signal, async (client) => {
          let initialBranchLabel: string | null = null;
          let initialHeadCommit: string | null = null;
          if (input.baseRef === undefined) {
            try {
              const wsText = await client.callGateway("review_changes", {
                scope: { kind: "workspace" },
                paths: [STAT_SENTINEL_PATH],
              });
              const parsed = parseReviewChangesOutput(wsText);
              if (parsed.nonGitProject) {
                return { commits: [], truncated: false } satisfies ReviewBranchCommitsResult;
              }
              initialBranchLabel = parsed.branch;
              initialHeadCommit = parsed.headCommit;
            } catch {
              try {
                const wcText = await client.callGateway("read_workspace_changes", {});
                const wcParsed = parseReadWorkspaceChangesOutput(wcText);
                if (wcParsed.nonGitProject) {
                  return { commits: [], truncated: false } satisfies ReviewBranchCommitsResult;
                }
                initialBranchLabel = wcParsed.branch;
              } catch {
                // Fall back to read_git_log ref inspection when workspace status tools are absent.
              }
            }
          }
          const scan = await scanRemoteGitLogForBase({
            client,
            ...(input.baseRef !== undefined ? { explicitBaseRef: input.baseRef } : {}),
            initialBranchLabel,
            initialHeadCommit,
            collectCommits: true,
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
            truncated: scan.commitsCapped || scan.logTruncatedWithoutBase || scan.resultIncomplete,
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
  ): Effect.fn.Return<
    ReviewDiffPreviewResult | null,
    GitCommandError | VcsUnsupportedOperationError
  > {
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
    if (input.commitSha !== undefined || input.file?.sourceKind === "commit") {
      if (
        !input.commitSha ||
        !HEX_COMMIT_PATTERN.test(input.commitSha.toLowerCase()) ||
        (input.file !== undefined && input.file.sourceKind !== "commit")
      ) {
        return yield* makeGitCommandError(
          "RemoteGitAdapter.getDiffPreview",
          "remote review_changes",
          input.cwd,
          "Selected commit request is invalid.",
        );
      }
      // webcodex v0.5.1 omits commit parents / --first-parent from read_git_log and cannot diff
      // root commits, so diffing against read_git_log[1] can silently produce the wrong diff.
      return yield* new VcsUnsupportedOperationError({
        operation: "RemoteGitAdapter.getDiffPreview",
        kind: "git",
        detail: "Selected commit diffs are not supported by this remote runner.",
      });
    }

    const pathsFilter = input.file
      ? Array.from(
          new Set([input.file.path, ...(input.file.previousPath ? [input.file.previousPath] : [])]),
        )
      : undefined;
    const deferPatches = input.metadataOnly === true && input.file === undefined;
    const ignoreWhitespace = input.ignoreWhitespace === true;

    const rawResult = yield* Effect.tryPromise({
      try: (signal) =>
        withReadOnlyMcpClient(ctx, options?.transport, signal, async (client) => {
          const readScopeWithPagination = async (
            scope: Record<string, unknown>,
            overridePathsFilter?: ReadonlyArray<string>,
            forcePatches = false,
          ) => {
            const effectiveFilter = overridePathsFilter ?? pathsFilter;
            const effectiveDeferPatches = forcePatches || ignoreWhitespace ? false : deferPatches;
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
                effectiveFilter !== undefined
                  ? effectiveFilter
                  : effectiveDeferPatches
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
              if (!effectiveDeferPatches) {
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
                  if (existing) {
                    existing.hunks.push(...df.hunks);
                  } else {
                    allDiffFiles.set(df.path, {
                      path: df.path,
                      oldPath: safeOldPath,
                      status: df.status,
                      hunks: [...df.hunks],
                    });
                  }
                }
              }
              if (parsed.diffTruncated) anyTruncated = true;
              continuation = parsed.continuation;
              hasMoreRemaining = parsed.hasMore;
              if (effectiveDeferPatches || continuation === null || !parsed.hasMore) {
                break;
              }
            }
            if (hasMoreRemaining) anyTruncated = true;
            const rawStatFiles: ParsedReviewFileStat[] = Array.from(statFiles.values()).map(
              (entry) => {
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
              },
            );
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
              client.redactDisplayText(text),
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
            };
          };

          const requestedSourceKind = input.file?.sourceKind ?? input.sourceKind;
          const workspaceResult = await readScopeWithPagination({ kind: "workspace" });
          if (workspaceResult.summary.nonGitProject) {
            return { sources: [] };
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
              diffHash,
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
              const scan = await scanRemoteGitLogForBase({
                client,
                ...(explicitBaseRef !== undefined ? { explicitBaseRef } : {}),
                initialBaseCommit: baseCommit,
                initialHeadCommit: headCommit,
                initialBranchLabel: branchLabel,
              });
              baseCommit = scan.baseCommit;
              headCommit = scan.headCommit;
              branchLabel = scan.branchLabel;
              resolvedBaseLabel = scan.resolvedBaseLabel;
              logTruncatedWithoutBase = scan.logTruncatedWithoutBase;
              if (scan.resultIncomplete) resultIncomplete = true;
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
                diffHash,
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
                {
                  kind: "committed",
                  base_commit: baseCommit,
                  head_commit: headCommit,
                },
                committedPathsFilter,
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
                          isSafeRelativePath(candidatePath) && !pathsFilter.includes(candidatePath),
                      ),
                  ),
                );
                if (extraWorkspacePaths.length > 0) {
                  const extraWorkspace = await readScopeWithPagination(
                    { kind: "workspace" },
                    extraWorkspacePaths,
                    true,
                  );
                  if (extraWorkspace.truncated) {
                    branchWorkspaceTruncated = true;
                  }
                  const seenStatKeys = new Set(
                    branchWorkspaceStats.map(
                      (stat) => `${stat.path}\0${stat.oldPath ?? ""}\0${stat.status}\0${stat.kind}`,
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
                      { kind: "committed", base_commit: baseCommit, head_commit: headCommit },
                      cOverlapPaths,
                      true,
                    ),
                    readScopeWithPagination({ kind: "workspace" }, wOverlapPaths, true),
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
                ...Array.from(wStatByHead.keys()).filter((headPath) => !cStatByHead.has(headPath)),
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
                  const finalOldPath = !existedInBase ? wStat.path : (cStat.oldPath ?? cStat.path);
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
                client.redactDisplayText(text),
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
                diffHash,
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
      try: (signal) =>
        withReadOnlyMcpClient(ctx, options?.transport, signal, async (client) => {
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
