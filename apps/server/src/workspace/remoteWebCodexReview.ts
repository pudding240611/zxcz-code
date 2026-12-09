// @effect-diagnostics-next-line nodeBuiltinImport:off -- synchronous SHA-256 diffHash for in-memory review diff.
import * as NodeCrypto from "node:crypto";

import type {
  ReviewDiffChangeType,
  ReviewDiffFileStat,
  ReviewDiffPreviewResult,
  ReviewDiffPreviewSource,
  VcsStatusLocalResult,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const normalizeRelPath = (raw: string): string | undefined => {
  if (/[\r\n\0]/.test(raw)) return undefined;
  let clean = raw.trim().replaceAll("\\", "/");
  if (clean.startsWith("/workspace/")) clean = clean.slice("/workspace/".length);
  if (clean.startsWith("./")) clean = clean.slice(2);
  if (clean.endsWith("/")) clean = clean.slice(0, -1);
  if (
    clean.length === 0 ||
    clean.startsWith("/") ||
    clean
      .split("/")
      .some(
        (segment) => segment === "" || segment === "." || segment === ".." || segment === ".git",
      )
  ) {
    return undefined;
  }
  return clean;
};

const isWithinTrusted = (
  entryPath: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): boolean => {
  if (trustedSubpaths === undefined || trustedSubpaths.length === 0) return true;
  return trustedSubpaths.some((sub) => entryPath === sub || entryPath.startsWith(`${sub}/`));
};

const toNonNegativeInt = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;

const mapChangeType = (
  rawStatus: unknown,
  previousPath: string | null,
  additions: number,
  deletions: number,
): ReviewDiffChangeType => {
  const status = typeof rawStatus === "string" ? rawStatus.toLowerCase() : "";
  if (status === "deleted" || status === "removed") return "deleted";
  if (status === "added" || status === "untracked" || status === "new") return "new";
  if (status === "renamed" || previousPath !== null) {
    return additions === 0 && deletions === 0 ? "rename-pure" : "rename-changed";
  }
  return "change";
};

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const EMBEDDED_FILE_HEADER_RE = /^(?:---\s+(?:a\/|\/dev\/null)|\+\+\+\s+(?:b\/|\/dev\/null))/;

const sanitizeHunkDiff = (rawDiff: string): string | undefined => {
  const trimmed = rawDiff.endsWith("\n") ? rawDiff.slice(0, -1) : rawDiff;
  if (trimmed.length === 0) return undefined;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length === 0 || !HUNK_HEADER_RE.test(lines[0]!)) {
    return undefined;
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (HUNK_HEADER_RE.test(line)) continue;
    if (EMBEDDED_FILE_HEADER_RE.test(line)) return undefined;
    if (
      line.startsWith(" ") ||
      line.startsWith("+") ||
      line.startsWith("-") ||
      line.startsWith("\\")
    ) {
      continue;
    }
    return undefined;
  }
  return lines.join("\n");
};

const buildUnifiedDiffFromFiles = (
  diffFiles: ReadonlyArray<unknown>,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): { readonly unifiedDiff: string; readonly hasAnyTruncatedHunk: boolean } | null => {
  const sections: string[] = [];
  let hasAnyTruncatedHunk = false;

  for (const rawFile of diffFiles) {
    if (!isJsonRecord(rawFile) || typeof rawFile.path !== "string") return null;
    const newPath = normalizeRelPath(rawFile.path);
    if (newPath === undefined) return null;

    const status = typeof rawFile.status === "string" ? rawFile.status.toLowerCase() : "modified";
    const hasExplicitOldPath =
      typeof rawFile.old_path === "string" && rawFile.old_path.trim().length > 0;
    let oldPath = newPath;
    if (hasExplicitOldPath || status === "renamed") {
      if (!hasExplicitOldPath) return null;
      const normalizedOld = normalizeRelPath(rawFile.old_path as string);
      if (normalizedOld === undefined) return null;
      if (!isWithinTrusted(normalizedOld, trustedSubpaths)) continue;
      oldPath = normalizedOld;
    }
    if (!isWithinTrusted(newPath, trustedSubpaths)) continue;
    const hunks = Array.isArray(rawFile.hunks) ? rawFile.hunks : [];
    const hunkTexts: string[] = [];
    for (const rawHunk of hunks) {
      if (!isJsonRecord(rawHunk)) continue;
      if (rawHunk.truncated === true) hasAnyTruncatedHunk = true;
      if (typeof rawHunk.diff === "string" && rawHunk.diff.length > 0) {
        const sanitizedHunk = sanitizeHunkDiff(rawHunk.diff);
        if (sanitizedHunk !== undefined) {
          hunkTexts.push(sanitizedHunk);
        }
      }
    }
    if (hunkTexts.length === 0) continue;

    const isAdded = status === "added" || status === "untracked" || status === "new";
    const isDeleted = status === "deleted" || status === "removed";
    const headerLines = [`diff --git a/${oldPath} b/${newPath}`];
    if (isAdded) {
      headerLines.push("new file mode 100644", "--- /dev/null", `+++ b/${newPath}`);
    } else if (isDeleted) {
      headerLines.push("deleted file mode 100644", `--- a/${oldPath}`, "+++ /dev/null");
    } else {
      if (oldPath !== newPath) {
        headerLines.push(`rename from ${oldPath}`, `rename to ${newPath}`);
      }
      headerLines.push(`--- a/${oldPath}`, `+++ b/${newPath}`);
    }
    sections.push([...headerLines, ...hunkTexts].join("\n"));
  }

  return {
    unifiedDiff: sections.length > 0 ? `${sections.join("\n")}\n` : "",
    hasAnyTruncatedHunk,
  };
};

export interface ParsedRemoteReviewChanges {
  readonly branch: string | null;
  readonly headCommit: string | null;
  readonly files: ReadonlyArray<ReviewDiffFileStat>;
  readonly unifiedDiff: string;
  readonly truncated: boolean;
}

export const parseRemoteReviewChanges = (
  output: unknown,
  trustedSubpaths?: ReadonlyArray<string>,
): ParsedRemoteReviewChanges | null => {
  const obj = isJsonRecord(output) ? output : undefined;
  if (obj === undefined) return null;
  const diffObj = isJsonRecord(obj.diff) ? obj.diff : undefined;
  const hasFilesArray = Array.isArray(obj.files);
  const hasDiffFilesArray = Array.isArray(diffObj?.files);
  if (!hasFilesArray && !hasDiffFilesArray) {
    return null;
  }
  const summary = isJsonRecord(obj.summary) ? obj.summary : undefined;
  const snapshot = isJsonRecord(obj.snapshot) ? obj.snapshot : undefined;
  const snapshotSource = isJsonRecord(snapshot?.source) ? snapshot.source : undefined;
  const summaryHead = isJsonRecord(summary?.head) ? summary.head : undefined;

  const hasRestrictedSubpaths = trustedSubpaths !== undefined && trustedSubpaths.length > 0;
  const rawBranch = typeof summary?.branch === "string" ? summary.branch.trim() : "";
  const branch = hasRestrictedSubpaths
    ? null
    : rawBranch.length > 0 && rawBranch !== "HEAD" && !/\s/.test(rawBranch)
      ? rawBranch
      : null;
  const rawHeadCommit =
    typeof summaryHead?.commit === "string"
      ? summaryHead.commit.trim()
      : typeof snapshotSource?.head_commit === "string"
        ? snapshotSource.head_commit.trim()
        : "";
  const headCommit = hasRestrictedSubpaths ? null : rawHeadCommit.length > 0 ? rawHeadCommit : null;

  const rawFiles: ReadonlyArray<unknown> = Array.isArray(obj.files) ? obj.files : [];
  const files: ReviewDiffFileStat[] = [];
  for (const rawFile of rawFiles) {
    if (!isJsonRecord(rawFile) || typeof rawFile.path !== "string") {
      return null;
    }
    const path = normalizeRelPath(rawFile.path);
    if (path === undefined) return null;
    const statusLower = typeof rawFile.status === "string" ? rawFile.status.toLowerCase() : "";
    const hasExplicitOld =
      typeof rawFile.old_path === "string" && rawFile.old_path.trim().length > 0;
    let previousPath: string | null = null;
    if (hasExplicitOld || statusLower === "renamed") {
      if (!hasExplicitOld) return null;
      const normalizedOld = normalizeRelPath(rawFile.old_path as string);
      if (normalizedOld === undefined) return null;
      if (!isWithinTrusted(normalizedOld, trustedSubpaths)) continue;
      if (normalizedOld !== path) previousPath = normalizedOld;
    }
    if (!isWithinTrusted(path, trustedSubpaths)) continue;
    const additions = toNonNegativeInt(rawFile.additions);
    const deletions = toNonNegativeInt(rawFile.deletions);
    const changeType = mapChangeType(rawFile.status, previousPath, additions, deletions);
    files.push({ path, previousPath, changeType, additions, deletions });
  }

  const diffFiles: ReadonlyArray<unknown> = Array.isArray(diffObj?.files) ? diffObj.files : [];
  const diffBuilt = buildUnifiedDiffFromFiles(diffFiles, trustedSubpaths);
  if (diffBuilt === null) return null;
  const { unifiedDiff, hasAnyTruncatedHunk } = diffBuilt;
  if (!hasFilesArray && diffFiles.length > 0 && unifiedDiff.length === 0) {
    // A diff-only payload whose entries produced no usable hunks must fail closed rather than
    // appearing as a clean workspace.
    return null;
  }
  const truncated =
    hasAnyTruncatedHunk ||
    obj.has_more === true ||
    diffObj?.truncated === true ||
    typeof obj.continuation === "string" ||
    isJsonRecord(obj.next_call);

  return {
    branch,
    headCommit,
    files,
    unifiedDiff,
    truncated,
  };
};

export const toRemoteReviewDiffPreviewResult = (input: {
  readonly cwd: string;
  readonly generatedAt: DateTime.Utc;
  readonly output: unknown;
  readonly trustedSubpaths?: ReadonlyArray<string>;
  readonly sourceKind?: "working-tree" | "branch-range";
  readonly requestedFilePath?: string;
}): ReviewDiffPreviewResult | null => {
  const parsed = parseRemoteReviewChanges(input.output, input.trustedSubpaths);
  if (parsed === null) return null;
  const hasChanges = parsed.files.length > 0 || parsed.unifiedDiff.length > 0;
  if (input.sourceKind === "branch-range" || (!hasChanges && !parsed.truncated)) {
    return {
      cwd: input.cwd,
      generatedAt: input.generatedAt,
      sources: [],
    };
  }
  const diffHash = NodeCrypto.createHash("sha256")
    .update(
      `${parsed.branch ?? ""}\n${parsed.headCommit ?? ""}\n${parsed.unifiedDiff}\n${JSON.stringify(parsed.files)}`,
    )
    .digest("hex");

  const source: ReviewDiffPreviewSource = {
    id:
      input.requestedFilePath !== undefined
        ? `remote-working-tree:${input.requestedFilePath}`
        : "remote-working-tree",
    kind: "working-tree",
    title: "Working Tree",
    baseRef: parsed.branch,
    headRef: parsed.branch,
    diff: parsed.unifiedDiff,
    diffHash,
    truncated: parsed.truncated,
    patchesDeferred: false,
    // An empty partial page has no authoritative file list or totals.
    ...(hasChanges ? { files: [...parsed.files] } : {}),
  };

  return {
    cwd: input.cwd,
    generatedAt: input.generatedAt,
    sources: [source],
  };
};

export const toRemoteVcsLocalStatus = (input: {
  readonly output: unknown;
  readonly trustedSubpaths?: ReadonlyArray<string>;
}): VcsStatusLocalResult | null => {
  const parsed = parseRemoteReviewChanges(input.output, input.trustedSubpaths);
  if (parsed === null) return null;
  const files = parsed.files.map((file) => ({
    path: file.path,
    insertions: file.additions,
    deletions: file.deletions,
  }));
  const insertions = files.reduce((sum, file) => sum + file.insertions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const hasTrusted = input.trustedSubpaths !== undefined && input.trustedSubpaths.length > 0;

  return {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: parsed.branch === "main" || parsed.branch === "master",
    // Under trustedSubpaths, avoid surfacing repo-wide branch metadata if unavailable.
    refName: hasTrusted ? null : parsed.branch,
    hasWorkingTreeChanges: files.length > 0 || parsed.unifiedDiff.length > 0,
    workingTree: {
      files,
      insertions,
      deletions,
    },
  };
};
