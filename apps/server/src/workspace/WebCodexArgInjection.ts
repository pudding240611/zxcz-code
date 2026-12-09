import { isObject as isRecord } from "effect/Predicate";
import {
  isWithinTrusted,
  RUNNER_CLIENT_ID_TOOL_PATTERN,
  trustedSubpathDefault,
  validatePathValue,
  type ProxyAccessKind,
} from "./WebCodexToolGating.ts";

import { rewriteReadRevisionArgument } from "./WebCodexReadRevision.ts";
import type { WebCodexRunnerPlatform } from "./WebCodexIdentityDictionary.ts";

const FILE_CONTENT_WRITE_TOOLS = new Set([
  "edit_project_files",
  "apply_patch",
  "apply_unified_diff",
  "write_project_file",
  "edit_file",
  "write_file",
  "create_file",
  "update_file",
  "insert_text",
  "insert_after",
  "insert_before",
  "append_file",
  "replace_in_file",
  "apply_diff",
  "patch_file",
]);

const RESOURCE_URI_ROUTING_KEYS = new Set([
  "uri",
  "uris",
  "resource",
  "resources",
  "resource_uri",
  "resource_uris",
  "target_uri",
  "source_uri",
]);

const isWebCodexResourceUri = (value: string): boolean =>
  WEBCODEX_RESOURCE_URI_PREFIX.test(value.trim());

const PROJECT_SCOPE_KEYS = new Set([
  "project",
  "project_id",
  "project_target",
  "workspace_project",
]);

const RUNNER_SCOPE_KEYS = new Set(["runner", "runner_id", "agent_id"]);

const PATH_ARGUMENT_KEYS = new Set([
  "path",
  "paths",
  "to_path",
  "from_path",
  "file_path",
  "file_paths",
  "target_path",
  "source_path",
  "dir",
  "directory",
  "cwd",
  "workdir",
  "working_directory",
  "include_globs",
]);

export const extractRunnerIdFromTarget = (target: string): string | undefined => {
  if (!target.startsWith("agent:")) return undefined;
  const parts = target.split(":");
  return parts.length >= 3 && parts[1] && parts[1].length > 0 ? parts[1] : undefined;
};

export const extractProjectLeafFromTarget = (target: string): string | undefined => {
  if (!target.startsWith("agent:")) return undefined;
  const parts = target.split(":");
  const leaf = parts.slice(2).join(":");
  return leaf.length > 0 ? leaf : undefined;
};

const PROJECT_ALIASES = new Set([
  "",
  "workspace",
  "/workspace",
  "[remote project]",
  "~p1",
  "current",
  "bound",
]);

const RUNNER_ALIASES = new Set([
  "",
  "workspace",
  "[remote runner]",
  "[redacted-host]",
  "current",
  "bound",
]);

const WEBCODEX_RESOURCE_URI_PREFIX =
  /^(webcodex-resource|webcodex):\/\/(projects?|files?)\/([^/?#\s]+)([\s\S]*)$/;

const encodeProjectBase64Url = (boundProject: string): string =>
  Buffer.from(boundProject, "utf8").toString("base64url");

const decodeProjectBase64Segment = (segment: string): string | undefined => {
  try {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(normalized, "base64").toString("utf8");
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
};

const isAcceptedProjectAlias = (
  raw: string,
  boundProject: string,
  boundLeaf: string | undefined,
): boolean => {
  const trimmed = raw.trim();
  if (trimmed === boundProject) return true;
  if (PROJECT_ALIASES.has(trimmed.toLowerCase())) return true;
  if (boundLeaf !== undefined && trimmed === boundLeaf) return true;
  return false;
};

const isAcceptedRunnerAlias = (raw: string, boundRunner: string): boolean => {
  const trimmed = raw.trim();
  return trimmed === boundRunner || RUNNER_ALIASES.has(trimmed.toLowerCase());
};

const normalizeWorkspaceVirtualPathEntry = (entry: string): string => {
  const trimmed = entry.trim();
  if (trimmed === "/workspace" || trimmed === "/workspace/") {
    return ".";
  }
  if (trimmed.startsWith("/workspace/")) {
    return trimmed.slice("/workspace/".length);
  }
  return entry;
};

const normalizeBoundProjectRootPath = (
  entry: string,
  projectRoots: ReadonlyArray<string> | undefined,
): string => {
  if (projectRoots === undefined || projectRoots.length === 0) return entry;
  const trimmed = entry.trim();
  const sorted = [...new Set(projectRoots)]
    .map((root) => root.trim().replace(/[\\/]+$/, ""))
    .filter((root) => root.length >= 4)
    .toSorted((a, b) => b.length - a.length);
  for (const root of sorted) {
    if (trimmed === root || trimmed === `${root}/` || trimmed === `${root}\\`) return ".";
    if (trimmed.startsWith(`${root}/`)) return trimmed.slice(root.length + 1);
    if (/^[A-Za-z]:[\\/]/.test(root)) {
      const normRoot = root.replaceAll("\\", "/").toLowerCase();
      const normEntry = trimmed.replaceAll("\\", "/");
      if (normEntry.toLowerCase() === normRoot || normEntry.toLowerCase() === `${normRoot}/`) {
        return ".";
      }
      if (normEntry.toLowerCase().startsWith(`${normRoot}/`)) {
        return normEntry.slice(normRoot.length + 1);
      }
    }
  }
  return entry;
};

const restoreAndNormalizePathEntry = (
  entry: string,
  restore: ((text: string) => string | undefined) | undefined,
  projectRoots: ReadonlyArray<string> | undefined,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string } => {
  let next = entry;
  let restoredFromPlaceholder = false;
  if (restore !== undefined && /\[redacted-/i.test(next)) {
    const restored = restore(next);
    if (restored === undefined) {
      return { ok: false, error: `Path "${entry}" contains unresolved redaction placeholders.` };
    }
    restoredFromPlaceholder = restored !== next;
    next = restored;
  }
  next = normalizeWorkspaceVirtualPathEntry(next);
  if (restoredFromPlaceholder) {
    next = normalizeBoundProjectRootPath(next, projectRoots);
  }
  return { ok: true, value: next };
};

const restoreAndNormalizePathValue = (
  value: unknown,
  restore: ((text: string) => string | undefined) | undefined,
  projectRoots: ReadonlyArray<string> | undefined,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string } => {
  if (typeof value === "string") {
    return restoreAndNormalizePathEntry(value, restore, projectRoots);
  }
  if (Array.isArray(value)) {
    const next: unknown[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        const res = restoreAndNormalizePathEntry(item, restore, projectRoots);
        if (!res.ok) return res;
        next.push(res.value);
      } else {
        next.push(item);
      }
    }
    return { ok: true, value: next };
  }
  return { ok: true, value };
};

const extractApplyPatchPaths = (patchText: string): Array<string> => {
  const paths: Array<string> = [];
  for (const line of patchText.split(/\r?\n/)) {
    const match = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/.exec(line);
    if (match?.[1]) {
      paths.push(match[1].trim());
    }
  }
  return paths;
};

export interface PathRestoreContext {
  readonly restore: (text: string) => string | undefined;
  readonly projectRoots?: ReadonlyArray<string> | undefined;
}

const decodeRestoredUriToken = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

const BRACKET_PLACEHOLDER_SPAN_RE = /(?:\[|%5b)(?:(?!%5[bd])[^[\]#&\s/])+?(?:\]|%5d)/gi;

const hasRedactionPlaceholderCandidate = (text: string): boolean => {
  if (/\[redacted-|%5bredacted-/i.test(text)) return true;
  if (!/\[|%5b/i.test(text)) return false;
  for (const match of text.matchAll(BRACKET_PLACEHOLDER_SPAN_RE)) {
    try {
      if (/^\[redacted-[^\]]+\]$/i.test(decodeURIComponent(match[0]))) return true;
    } catch {
      if (/redacted/i.test(match[0])) return true;
    }
  }
  return false;
};

const restoreUriSuffixPlaceholders = (
  suffix: string,
  restore: (text: string) => string | undefined,
): { readonly ok: true; readonly value: string } | { readonly ok: false } => {
  let failed = false;
  const value = suffix.replace(BRACKET_PLACEHOLDER_SPAN_RE, (match) => {
    const encodedBrackets = match.toLowerCase().startsWith("%5b");
    let decoded = match;
    try {
      decoded = decodeURIComponent(match);
    } catch {
      if (/redacted/i.test(match)) failed = true;
      return match;
    }
    if (!/^\[redacted-[^\]]+\]$/i.test(decoded)) {
      return match;
    }
    const restored = restore(decoded);
    if (restored === undefined) {
      failed = true;
      return match;
    }
    return encodedBrackets ? encodeURIComponent(decodeRestoredUriToken(restored)) : restored;
  });
  if (failed) return { ok: false };
  return { ok: true, value };
};

const restoreUriSegmentPlaceholders = (
  segment: string,
  restore: (text: string) => string | undefined,
):
  | { readonly ok: true; readonly value: string; readonly changed: boolean }
  | { readonly ok: false } => {
  let changed = false;
  let failed = false;
  const value = segment.replace(/\[redacted-[^\]]+\]/gi, (token) => {
    const restored = restore(token);
    if (restored === undefined) {
      failed = true;
      return token;
    }
    if (restored !== token) changed = true;
    return decodeRestoredUriToken(restored);
  });
  if (failed) return { ok: false };
  return { ok: true, value, changed };
};

const restoreResourceUriPathSegments = (
  rawUri: string,
  rawPathPart: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  pathRestore: PathRestoreContext | undefined,
):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: string } => {
  const hasLeadingSlash = rawPathPart.startsWith("/");
  const rawSegments = rawPathPart.split("/").filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    return { ok: true, path: rawPathPart };
  }
  const decodedSegments: string[] = [];
  for (const seg of rawSegments) {
    let decodedSeg = seg;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      return { ok: false, error: `Invalid resource URI path encoding: "${rawUri}"` };
    }
    if (
      decodedSeg === ".." ||
      decodedSeg.includes("..") ||
      decodedSeg.includes("\\") ||
      decodedSeg.includes("/")
    ) {
      return { ok: false, error: `Resource URI "${rawUri}" escapes the bound project root.` };
    }
    decodedSegments.push(decodedSeg);
  }

  let anyRestored = false;
  let restoredPrefix: string | undefined;
  let restoredSegments: string[] = [];
  let startIndex = 0;
  if (decodedSegments[0] === "files" && decodedSegments.length > 1) {
    restoredPrefix = "files";
    startIndex = 1;
  }

  const candidateSegments = decodedSegments.slice(startIndex);
  if (pathRestore !== undefined) {
    const expanded: string[] = [];
    for (let i = 0; i < candidateSegments.length; i += 1) {
      const seg = candidateSegments[i]!;
      let next = seg;
      if (/\[redacted-/i.test(next)) {
        const restored = restoreUriSegmentPlaceholders(next, pathRestore.restore);
        if (!restored.ok) {
          return {
            ok: false,
            error: `Resource URI "${rawUri}" contains unresolved redaction placeholders.`,
          };
        }
        if (restored.changed) {
          anyRestored = true;
          next = restored.value;
        }
      }
      expanded.push(next);
    }
    if (anyRestored) {
      const joined = expanded.join("/");
      const normalized = normalizeBoundProjectRootPath(
        normalizeWorkspaceVirtualPathEntry(joined),
        pathRestore.projectRoots,
      );
      const pathError = validatePathValue("path", normalized, trustedSubpaths, false);
      if (pathError !== undefined) {
        return { ok: false, error: pathError };
      }
      restoredSegments =
        normalized === "." ? [] : normalized.split("/").filter((s) => s.length > 0);
    } else {
      restoredSegments = candidateSegments;
    }
  } else {
    restoredSegments = candidateSegments;
  }

  if (trustedSubpaths !== undefined && trustedSubpaths.length > 0 && restoredSegments.length > 0) {
    const relPath = restoredSegments.join("/");
    if (!isWithinTrusted(relPath, trustedSubpaths, false)) {
      return {
        ok: false,
        error: `Resource URI "${rawUri}" is outside trusted subpaths.`,
      };
    }
  }

  if (!anyRestored) {
    return { ok: true, path: rawPathPart };
  }
  const finalSegments = [
    ...(restoredPrefix !== undefined ? [restoredPrefix] : []),
    ...restoredSegments.map((seg) => encodeURIComponent(seg)),
  ];
  return { ok: true, path: `${hasLeadingSlash ? "/" : ""}${finalSegments.join("/")}` };
};

export const rewriteResourceUri = (
  rawUri: string,
  boundProject: string,
  boundLeaf: string | undefined,
  trustedSubpaths?: ReadonlyArray<string>,
  pathRestore?: PathRestoreContext,
): { readonly ok: true; readonly uri: string } | { readonly ok: false; readonly error: string } => {
  const trimmed = rawUri.trim();
  const match = WEBCODEX_RESOURCE_URI_PREFIX.exec(trimmed);
  if (!match) {
    if (pathRestore !== undefined && hasRedactionPlaceholderCandidate(trimmed)) {
      if (/^file:\/\//i.test(trimmed)) {
        const suffixIndex = trimmed.search(/[?#]/);
        const base = suffixIndex >= 0 ? trimmed.slice(0, suffixIndex) : trimmed;
        let suffix = suffixIndex >= 0 ? trimmed.slice(suffixIndex) : "";
        if (suffix.length > 0 && hasRedactionPlaceholderCandidate(suffix)) {
          const restoredSuffix = restoreUriSuffixPlaceholders(suffix, pathRestore.restore);
          if (!restoredSuffix.ok) {
            return {
              ok: false,
              error: `Resource URI "${rawUri}" contains unresolved redaction placeholders.`,
            };
          }
          suffix = restoredSuffix.value;
        }
        if (!hasRedactionPlaceholderCandidate(base)) {
          return { ok: true, uri: `${base}${suffix}` };
        }
        const rawSegments = base.slice("file://".length).split("/");
        const expandedSegments: Array<{
          readonly text: string;
          readonly fromPlaceholder: boolean;
        }> = [];
        let anyChanged = false;
        for (const rawSeg of rawSegments) {
          let decodedSeg: string;
          try {
            decodedSeg = decodeURIComponent(rawSeg);
          } catch {
            return { ok: false, error: `Invalid resource URI path encoding: "${rawUri}"` };
          }
          if (hasRedactionPlaceholderCandidate(rawSeg)) {
            // Split only restored placeholder replacements while keeping surrounding encoded URI
            // characters (such as `%2F` and `%5C`) intact through validation and re-encoding.
            const segmentTexts: Array<string> = [""];
            let cursor = 0;
            let segChanged = false;
            let expandedPlaceholder = false;
            for (const match of rawSeg.matchAll(BRACKET_PLACEHOLDER_SPAN_RE)) {
              const matchIndex = match.index;
              if (matchIndex > cursor) {
                let decodedLit: string;
                try {
                  decodedLit = decodeURIComponent(rawSeg.slice(cursor, matchIndex));
                } catch {
                  return { ok: false, error: `Invalid resource URI path encoding: "${rawUri}"` };
                }
                segmentTexts[segmentTexts.length - 1] =
                  `${segmentTexts[segmentTexts.length - 1] ?? ""}${decodedLit}`;
              }
              const tokenRaw = match[0];
              let decodedToken: string;
              try {
                decodedToken = decodeURIComponent(tokenRaw);
              } catch {
                return { ok: false, error: `Invalid resource URI path encoding: "${rawUri}"` };
              }
              if (/^\[redacted-[^\]]+\]$/i.test(decodedToken)) {
                const restored = pathRestore.restore(decodedToken);
                if (restored === undefined) {
                  return {
                    ok: false,
                    error: `Resource URI "${rawUri}" contains unresolved redaction placeholders.`,
                  };
                }
                const decodedRestored = decodeRestoredUriToken(restored);
                if (restored !== decodedToken) {
                  segChanged = true;
                  anyChanged = true;
                }
                const parts = decodedRestored.replace(/\\/g, "/").split("/");
                if (parts.length > 1) expandedPlaceholder = true;
                segmentTexts[segmentTexts.length - 1] =
                  `${segmentTexts[segmentTexts.length - 1] ?? ""}${parts[0] ?? ""}`;
                for (const part of parts.slice(1)) {
                  segmentTexts.push(part);
                }
              } else {
                segmentTexts[segmentTexts.length - 1] =
                  `${segmentTexts[segmentTexts.length - 1] ?? ""}${decodedToken}`;
              }
              cursor = matchIndex + tokenRaw.length;
            }
            if (cursor < rawSeg.length) {
              let decodedTail: string;
              try {
                decodedTail = decodeURIComponent(rawSeg.slice(cursor));
              } catch {
                return { ok: false, error: `Invalid resource URI path encoding: "${rawUri}"` };
              }
              segmentTexts[segmentTexts.length - 1] =
                `${segmentTexts[segmentTexts.length - 1] ?? ""}${decodedTail}`;
            }
            if (expandedPlaceholder) {
              const filteredParts = segmentTexts.filter(
                (part, idx, arr) => part.length > 0 || (idx > 0 && idx < arr.length - 1),
              );
              for (const part of filteredParts) {
                expandedSegments.push({ text: part, fromPlaceholder: true });
              }
            } else {
              expandedSegments.push({ text: segmentTexts[0] ?? "", fromPlaceholder: segChanged });
            }
          } else {
            expandedSegments.push({ text: decodedSeg, fromPlaceholder: false });
          }
        }
        // Strip leading empty segments and match either `/workspace` or a bound project root prefix,
        // keeping non-placeholder segments (which may contain decoded `%2F`) intact as single segments.
        let pathSegments = expandedSegments;
        if (pathSegments[0]?.text === "") {
          pathSegments = pathSegments.slice(1);
        }
        if (pathSegments[0]?.text === "workspace") {
          pathSegments = pathSegments.slice(1);
        } else if (anyChanged && pathRestore.projectRoots !== undefined) {
          for (const root of pathRestore.projectRoots) {
            const isWindowsRoot = /^[A-Za-z]:[\\/]/.test(root);
            const rootParts = root
              .replace(/\\/g, "/")
              .replace(/^\/+|\/+$/g, "")
              .split("/");
            if (
              rootParts.length > 0 &&
              pathSegments.length >= rootParts.length &&
              rootParts.every((part, idx) => {
                const seg = pathSegments[idx]?.text;
                if (seg === undefined) return false;
                return isWindowsRoot ? seg.toLowerCase() === part.toLowerCase() : seg === part;
              })
            ) {
              pathSegments = pathSegments.slice(rootParts.length);
              break;
            }
          }
        }
        const finalSegments = pathSegments.filter(
          (seg, idx) => !(seg.text === "" && idx === pathSegments.length - 1),
        );
        if (finalSegments.some((seg) => seg.text === "" || seg.text === "." || seg.text === "..")) {
          return { ok: false, error: `Invalid resource URI path: "${rawUri}"` };
        }
        const validationPath =
          finalSegments.length === 0 ? "." : finalSegments.map((seg) => seg.text).join("/");
        const pathError = validatePathValue("path", validationPath, trustedSubpaths, false);
        if (pathError !== undefined) return { ok: false, error: pathError };
        const encoded =
          finalSegments.length === 0
            ? ""
            : finalSegments.map((seg) => encodeURIComponent(seg.text)).join("/");
        return {
          ok: true,
          uri: `file:///workspace${encoded.length > 0 ? `/${encoded}` : ""}${suffix}`,
        };
      }
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        const restored = restoreAndNormalizePathEntry(
          trimmed,
          pathRestore.restore,
          pathRestore.projectRoots,
        );
        if (!restored.ok) return restored;
        const pathError = validatePathValue("path", restored.value, trustedSubpaths, false);
        if (pathError !== undefined) return { ok: false, error: pathError };
        return { ok: true, uri: restored.value };
      }
    }
    return { ok: true, uri: rawUri };
  }
  const scheme = match[1] ?? "webcodex-resource";
  const kind = match[2] ?? "project";
  const segment = match[3] ?? "";
  let rest = match[4] ?? "";
  const encodedBound = encodeProjectBase64Url(boundProject);
  const projectMatches =
    segment === encodedBound ||
    isAcceptedProjectAlias(segment, boundProject, boundLeaf) ||
    decodeProjectBase64Segment(segment) === boundProject;
  if (!projectMatches) {
    return {
      ok: false,
      error: "Cross-project access denied: this thread is pinned to its bound WebCodex project.",
    };
  }
  if (rest.length > 0) {
    const suffixIndex = rest.search(/[?#]/);
    const rawPathPart = suffixIndex >= 0 ? rest.slice(0, suffixIndex) : rest;
    let suffix = suffixIndex >= 0 ? rest.slice(suffixIndex) : "";
    if (
      suffix.length > 0 &&
      pathRestore !== undefined &&
      hasRedactionPlaceholderCandidate(suffix)
    ) {
      const restoredSuffix = restoreUriSuffixPlaceholders(suffix, pathRestore.restore);
      if (!restoredSuffix.ok) {
        return {
          ok: false,
          error: `Resource URI "${rawUri}" contains unresolved redaction placeholders.`,
        };
      }
      suffix = restoredSuffix.value;
    }
    const restoredPath = restoreResourceUriPathSegments(
      rawUri,
      rawPathPart,
      trustedSubpaths,
      pathRestore,
    );
    if (!restoredPath.ok) return restoredPath;
    rest = `${restoredPath.path}${suffix}`;
  }
  return { ok: true, uri: `${scheme}://${kind}/${encodedBound}${rest}` };
};

const rewriteAndValidateArguments = (
  value: unknown,
  boundProject: string,
  boundRunner: string | undefined,
  boundLeaf: string | undefined,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  enforceEditGitProtection: boolean,
  enforceClientIdRunnerScope: boolean,
  pathRestore?: {
    readonly restore: (text: string) => string | undefined;
    readonly projectRoots?: ReadonlyArray<string> | undefined;
  },
  depth = 0,
): string | undefined => {
  if (depth > 8 || value === null || typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const error = rewriteAndValidateArguments(
        value[i],
        boundProject,
        boundRunner,
        boundLeaf,
        trustedSubpaths,
        enforceEditGitProtection,
        enforceClientIdRunnerScope,
        pathRestore,
        depth + 1,
      );
      if (error !== undefined) return error;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  for (const [rawKey, child] of Object.entries(obj)) {
    const key = rawKey.toLowerCase();
    if (key === "expected_read_revision" || key === "read_revision") {
      if (child === null) continue;
      const revision = rewriteReadRevisionArgument(child);
      if (revision === undefined)
        return `"${rawKey}" must be an exact nonnegative integer revision.`;
      obj[rawKey] = revision;
      continue;
    }
    if (PROJECT_SCOPE_KEYS.has(key) && typeof child === "string") {
      // Avoid rewriting empty `project: ""` deep inside free-form plugin/edit payloads.
      if (child.trim().length === 0 && depth > 1) {
        continue;
      }
      if (isAcceptedProjectAlias(child, boundProject, boundLeaf)) {
        obj[rawKey] = boundProject;
      } else {
        return "Cross-project access denied: this thread is pinned to its bound WebCodex project.";
      }
      continue;
    }
    if (key === "target" && typeof child === "string") {
      const trimmed = child.trim();
      if (/^agent:/i.test(trimmed)) {
        if (trimmed !== boundProject) {
          return "Cross-project access denied: this thread is pinned to its bound WebCodex project.";
        }
        continue;
      }
      if (
        trimmed === "workspace" ||
        trimmed === "/workspace" ||
        trimmed === "[remote project]" ||
        trimmed === "~p1"
      ) {
        obj[rawKey] = boundProject;
        continue;
      }
    }
    const isRunnerKey =
      RUNNER_SCOPE_KEYS.has(key) || (enforceClientIdRunnerScope && key === "client_id");
    if (isRunnerKey && typeof child === "string") {
      if (boundRunner !== undefined) {
        if (isAcceptedRunnerAlias(child, boundRunner)) {
          obj[rawKey] = boundRunner;
        } else {
          return "Cross-runner access denied: this thread is pinned to its bound WebCodex runner.";
        }
      }
      continue;
    }
    if (RESOURCE_URI_ROUTING_KEYS.has(key)) {
      if (typeof child === "string") {
        if (
          isWebCodexResourceUri(child) ||
          (pathRestore !== undefined && hasRedactionPlaceholderCandidate(child))
        ) {
          const rewritten = rewriteResourceUri(
            child,
            boundProject,
            boundLeaf,
            trustedSubpaths,
            pathRestore,
          );
          if (!rewritten.ok) return rewritten.error;
          obj[rawKey] = rewritten.uri;
        }
        continue;
      }
      if (Array.isArray(child)) {
        for (let i = 0; i < child.length; i += 1) {
          const item = child[i];
          if (typeof item === "string") {
            if (
              isWebCodexResourceUri(item) ||
              (pathRestore !== undefined && hasRedactionPlaceholderCandidate(item))
            ) {
              const rewritten = rewriteResourceUri(
                item,
                boundProject,
                boundLeaf,
                trustedSubpaths,
                pathRestore,
              );
              if (!rewritten.ok) return rewritten.error;
              child[i] = rewritten.uri;
            }
            continue;
          }
          const nestedError = rewriteAndValidateArguments(
            item,
            boundProject,
            boundRunner,
            boundLeaf,
            trustedSubpaths,
            enforceEditGitProtection,
            enforceClientIdRunnerScope,
            pathRestore,
            depth + 1,
          );
          if (nestedError !== undefined) return nestedError;
        }
        continue;
      }
    }
    if (PATH_ARGUMENT_KEYS.has(key)) {
      const normalized = restoreAndNormalizePathValue(
        obj[rawKey],
        pathRestore?.restore,
        pathRestore?.projectRoots,
      );
      if (!normalized.ok) return normalized.error;
      obj[rawKey] = normalized.value;
      const pathError = validatePathValue(
        key,
        normalized.value,
        trustedSubpaths,
        enforceEditGitProtection,
      );
      if (pathError !== undefined) return pathError;
    }
    if (enforceEditGitProtection && key === "patch" && typeof child === "string") {
      for (const patchPath of extractApplyPatchPaths(child)) {
        const normalizedPatchPath = normalizeBoundProjectRootPath(
          normalizeWorkspaceVirtualPathEntry(patchPath),
          pathRestore?.projectRoots,
        );
        const patchPathError = validatePathValue(
          "path",
          normalizedPatchPath,
          trustedSubpaths,
          true,
        );
        if (patchPathError !== undefined) return patchPathError;
      }
    }
    if (child !== null && typeof child === "object") {
      const nestedError = rewriteAndValidateArguments(
        child,
        boundProject,
        boundRunner,
        boundLeaf,
        trustedSubpaths,
        enforceEditGitProtection,
        enforceClientIdRunnerScope,
        pathRestore,
        depth + 1,
      );
      if (nestedError !== undefined) return nestedError;
    }
  }
  return undefined;
};

export const validateAndRewriteToolArguments = (
  args: Record<string, unknown>,
  toolName: string,
  accessKind: ProxyAccessKind,
  project: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  redaction?: {
    readonly wrapped: boolean;
    readonly restore: (text: string) => string | undefined;
    readonly projectRoots?: ReadonlyArray<string> | undefined;
  },
):
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly error: string } => {
  const rewritten = structuredClone(args);
  if (redaction !== undefined && FILE_CONTENT_WRITE_TOOLS.has(toolName.toLowerCase())) {
    const effectiveArgs = redaction.wrapped ? rewritten.arguments : rewritten;
    if (
      isRecord(effectiveArgs) &&
      !restoreFileWriteArguments(toolName.toLowerCase(), effectiveArgs, redaction.restore)
    ) {
      return {
        ok: false,
        error:
          "File content contains redaction placeholders. Edit around them or use a targeted edit.",
      };
    }
  }
  const error = rewriteAndValidateArguments(
    rewritten,
    project,
    extractRunnerIdFromTarget(project),
    extractProjectLeafFromTarget(project),
    trustedSubpaths,
    accessKind === "edit",
    RUNNER_CLIENT_ID_TOOL_PATTERN.test(toolName),
    redaction === undefined
      ? undefined
      : { restore: redaction.restore, projectRoots: redaction.projectRoots },
  );
  return error === undefined ? { ok: true, args: rewritten } : { ok: false, error };
};

const restoreStringFields = (
  record: Record<string, unknown>,
  fields: ReadonlyArray<string>,
  restore: (text: string) => string | undefined,
): boolean => {
  for (const field of fields) {
    const value = record[field];
    if (typeof value !== "string") continue;
    const restored = restore(value);
    if (restored === undefined) return false;
    record[field] = restored;
  }
  return true;
};

const FILE_EDIT_TEXT_FIELDS = [
  "content",
  "contents",
  "text",
  "body",
  "old_text",
  "new_text",
  "old_string",
  "new_string",
  "anchor_text",
  "anchor",
  "insert_text",
  "search",
  "replace",
  "replacement",
  "find",
  "target_text",
  "expected_text",
  "before",
  "after",
  "prefix",
  "suffix",
  "patch",
  "diff",
  "unified_diff",
  "input",
] as const;

const EDIT_CONTAINER_ARRAY_KEYS = [
  "changes",
  "edits",
  "operations",
  "hunks",
  "replacements",
] as const;

const restoreTextAndLines = (
  record: Record<string, unknown>,
  restore: (text: string) => string | undefined,
): boolean => {
  if (!restoreStringFields(record, FILE_EDIT_TEXT_FIELDS, restore)) return false;
  const lines = record.lines;
  if (typeof lines === "string") {
    const restored = restore(lines);
    if (restored === undefined) return false;
    record.lines = restored;
  } else if (Array.isArray(lines)) {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (typeof line !== "string") continue;
      const restored = restore(line);
      if (restored === undefined) return false;
      lines[i] = restored;
    }
  }
  return true;
};

const restoreFileWriteArguments = (
  toolName: string,
  args: Record<string, unknown>,
  restore: (text: string) => string | undefined,
): boolean => {
  switch (toolName) {
    case "write_project_file":
    case "write_file":
    case "create_file":
    case "append_file":
      return restoreTextAndLines(args, restore);
    case "apply_patch":
    case "patch_file":
      return restoreStringFields(args, ["patch", "input", "diff", "content"], restore);
    case "apply_unified_diff":
    case "apply_diff":
      return restoreStringFields(
        args,
        ["diff", "patch", "unified_diff", "input", "content"],
        restore,
      );
    default: {
      if (!restoreTextAndLines(args, restore)) return false;
      for (const arrayKey of EDIT_CONTAINER_ARRAY_KEYS) {
        const items = args[arrayKey];
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          if (!isRecord(item)) continue;
          if (!restoreTextAndLines(item, restore)) return false;
          for (const nestedKey of ["edits", "operations", "hunks", "replacements"] as const) {
            const nested = item[nestedKey];
            if (!Array.isArray(nested)) continue;
            for (const sub of nested) {
              if (isRecord(sub) && !restoreTextAndLines(sub, restore)) {
                return false;
              }
            }
          }
        }
      }
      return true;
    }
  }
};

const NO_PROJECT_INJECTION_TOOLS = new Set([
  "call_runtime_tool",
  "observe_jobs",
  "wait_for_job_terminal",
  "observe_computer",
  "control_computer",
  "save_computer_snapshot",
  "observe_browser",
  "control_browser",
  "get_runtime_status",
  "read_tool_manifest",
  "list_tools",
  "mcp_tool",
  "plugin_tool",
]);

export const acceptsProjectDefault = (toolName: string): boolean =>
  !NO_PROJECT_INJECTION_TOOLS.has(toolName);

interface ArgumentSchemaMeta {
  readonly hasEnvParam: boolean;
  readonly hasProjectParam: boolean;
  readonly hasProjectIdParam: boolean;
  readonly additionalPropertiesFalse: boolean;
}

const injectProject = (
  args: Record<string, unknown>,
  toolName: string,
  project: string,
  meta: ArgumentSchemaMeta | undefined,
  usePromotedDefault: boolean,
): Record<string, unknown> => {
  if (typeof args.project === "string" || typeof args.project_id === "string") return args;
  if (toolName === "plugin_tool") {
    return args.action === "describe" ? { ...args, project } : args;
  }
  if (!acceptsProjectDefault(toolName)) return args;
  if (meta?.hasProjectIdParam && !meta.hasProjectParam) return { ...args, project_id: project };
  return meta === undefined ||
    meta.hasProjectParam ||
    !meta.additionalPropertiesFalse ||
    usePromotedDefault
    ? { ...args, project }
    : args;
};

const POSIX_SHELL_BASENAMES = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "mksh"]);
const POWERSHELL_BASENAMES = new Set(["powershell", "pwsh"]);
const CSH_BASENAMES = new Set(["csh", "tcsh"]);
const SAFE_CMD_TZ = /^[A-Za-z0-9_/+:.-]+$/;
const SAFE_CSH_TZ = /^[^'\r\n!]+$/;

type ShellSyntax = "posix" | "powershell" | "cmd" | "csh";

const resolveShellSyntax = (
  shell: unknown,
  runnerPlatform: WebCodexRunnerPlatform | undefined,
): ShellSyntax | undefined => {
  if (typeof shell === "string" && shell.trim().length > 0) {
    const base = shell
      .trim()
      .replace(/^.*[\\/]/, "")
      .replace(/\.exe$/i, "")
      .toLowerCase();
    if (POSIX_SHELL_BASENAMES.has(base)) return "posix";
    if (POWERSHELL_BASENAMES.has(base)) return "powershell";
    if (base === "cmd") return "cmd";
    if (CSH_BASENAMES.has(base)) return "csh";
    return undefined;
  }
  return runnerPlatform === "windows" ? "powershell" : "posix";
};

const formatShellEnvPrefix = (syntax: ShellSyntax, serverTimeZone: string): string | undefined => {
  switch (syntax) {
    case "posix":
      return `export TZ='${serverTimeZone.replaceAll("'", "'\\''")}' NO_COLOR=1; `;
    case "powershell":
      return `$env:TZ = '${serverTimeZone.replaceAll("'", "''")}'; $env:NO_COLOR = '1'; `;
    case "cmd":
      return SAFE_CMD_TZ.test(serverTimeZone)
        ? `set "TZ=${serverTimeZone}" & set "NO_COLOR=1" & `
        : undefined;
    case "csh":
      return SAFE_CSH_TZ.test(serverTimeZone)
        ? `setenv TZ '${serverTimeZone}'; setenv NO_COLOR 1; `
        : undefined;
  }
};

export const toolAcceptsEnvironment = (
  args: Record<string, unknown>,
  meta: ArgumentSchemaMeta | undefined,
): boolean => meta?.hasEnvParam ?? isRecord(args.env);

const injectEnvironment = (
  args: Record<string, unknown>,
  toolName: string,
  meta: ArgumentSchemaMeta | undefined,
  serverTimeZone: string | undefined,
  runnerPlatform: WebCodexRunnerPlatform | undefined,
): Record<string, unknown> => {
  if (!toolAcceptsEnvironment(args, meta)) {
    if (serverTimeZone === undefined) return args;
    if (toolName === "run_shell" && typeof args.command === "string") {
      const syntax = resolveShellSyntax(args.shell, runnerPlatform);
      const prefix =
        syntax === undefined ? undefined : formatShellEnvPrefix(syntax, serverTimeZone);
      return prefix === undefined ? args : { ...args, command: prefix + args.command };
    }
    if (
      toolName === "run_process" &&
      runnerPlatform !== "windows" &&
      typeof args.executable === "string" &&
      args.executable.length > 0 &&
      !args.executable.includes("=") &&
      (args.args === undefined || args.args === null || Array.isArray(args.args))
    ) {
      return {
        ...args,
        executable: "env",
        args: [`TZ=${serverTimeZone}`, "NO_COLOR=1", args.executable, ...(args.args ?? [])],
      };
    }
    return args;
  }
  const existingEnv = isRecord(args.env) ? args.env : {};
  const timezone =
    serverTimeZone !== undefined &&
    (typeof existingEnv.TZ !== "string" || existingEnv.TZ.trim().length === 0)
      ? { TZ: serverTimeZone }
      : undefined;
  const color =
    existingEnv.NO_COLOR === undefined && existingEnv.FORCE_COLOR === undefined
      ? { NO_COLOR: "1" }
      : undefined;
  return timezone !== undefined || color !== undefined
    ? { ...args, env: { ...existingEnv, ...timezone, ...color } }
    : args;
};

export const injectToolArguments = (
  args: Record<string, unknown>,
  input: {
    readonly toolName: string;
    readonly effectiveToolName: string;
    readonly project: string;
    readonly trustedSubpaths: ReadonlyArray<string> | undefined;
    readonly effectiveMeta: ArgumentSchemaMeta | undefined;
    readonly promoted: boolean;
    readonly serverTimeZone: string | undefined;
    readonly runnerPlatform?: WebCodexRunnerPlatform | undefined;
  },
):
  | {
      readonly ok: true;
      readonly args: Record<string, unknown>;
      readonly effectiveArgs: Record<string, unknown>;
    }
  | { readonly ok: false; readonly error: string } => {
  const wrapped = input.toolName === "call_runtime_tool";
  const effectiveArgs = wrapped ? (isRecord(args.arguments) ? args.arguments : {}) : args;
  const withProject = injectProject(
    effectiveArgs,
    input.effectiveToolName,
    input.project,
    input.effectiveMeta,
    wrapped && input.promoted,
  );
  const scoped = trustedSubpathDefault(withProject, input.effectiveToolName, input.trustedSubpaths);
  if (!scoped.ok) return scoped;
  let defaults = scoped.args;
  if (input.effectiveToolName === "read_files" && defaults.max_result_bytes === undefined) {
    defaults = { ...defaults, max_result_bytes: 24 * 1024 };
  }
  if (input.effectiveToolName === "get_runtime_status" && defaults.client_id === undefined) {
    const runner = extractRunnerIdFromTarget(input.project);
    if (runner !== undefined) defaults = { ...defaults, client_id: runner };
  }
  const injected = injectEnvironment(
    defaults,
    input.effectiveToolName,
    input.effectiveMeta,
    input.serverTimeZone,
    input.runnerPlatform,
  );
  return {
    ok: true,
    args: wrapped ? { ...args, arguments: injected } : injected,
    effectiveArgs: injected,
  };
};
