// @effect-diagnostics nodeBuiltinImport:off - guarded reads need the no-follow and nonblocking open flags.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import {
  canonicalizeTrustedSubpaths,
  DEFAULT_REMOTE_WORKSPACE_CAPABILITIES,
  normalizeRemoteWorkspaceCapabilities,
  normalizeRemoteWorkspacePrivateTerms,
  ProjectId,
  RemoteWorkspaceCapabilities,
  RemoteWorkspaceMode,
  RemoteWorkspacePrivateTerms,
  RemoteWorkspaceRpcError,
  RemoteWorkspaceTarget,
  RemoteWorkspaceTrustedSubpath,
  trustedSubpathsEqual,
  type ProviderInstanceId,
  type RemoteWorkspaceConfigureInput,
  type RemoteWorkspaceListProjectJobsInput,
  type RemoteWorkspaceProjectJobs,
  type RemoteWorkspaceSetProjectBindingInput,
  type RemoteWorkspaceStatus,
  type RunAttemptId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { directRequestInitForOrigin } from "../outboundHttp.ts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  isPrivateEnvironmentKey,
  normalizedKey,
  redactSecretAndOrigin,
  redactWebCodexText,
} from "./WebCodexRedaction.ts";

const Config = Schema.Struct({
  url: Schema.String,
  projects: Schema.Record(ProjectId, RemoteWorkspaceTarget),
  trustedSubpaths: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.Array(RemoteWorkspaceTrustedSubpath)),
  ),
  modes: Schema.optionalKey(Schema.Record(ProjectId, RemoteWorkspaceMode)),
  capabilities: Schema.optionalKey(Schema.Record(ProjectId, RemoteWorkspaceCapabilities)),
  privateTerms: Schema.optionalKey(Schema.Record(ProjectId, RemoteWorkspacePrivateTerms)),
});
const ToolResult = Schema.Struct({
  success: Schema.Boolean,
  output: Schema.Json,
  error: Schema.optionalKey(Schema.String),
});
const decodeConfig = Schema.decodeEffect(
  Schema.fromJsonString(
    Config.mapFields((fields) => ({ ...fields, url: Schema.optionalKey(Schema.Unknown) })),
  ),
);
const encodeConfig = Schema.encodeEffect(Schema.fromJsonString(Config));
const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);
const decodeResponseBody = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const BoundPat = Schema.fromJsonString(
  Schema.Struct({ origin: Schema.String, token: Schema.String }),
);
const decodeBoundPat = Schema.decodeEffect(BoundPat);
const encodeBoundPat = Schema.encodeEffect(BoundPat);
type ToolResult = typeof ToolResult.Type;
type JsonObject = { readonly [key: string]: Schema.Json };

const toolNames = {
  read_files: "remote_read_files",
  search_project_texts: "remote_search",
  edit_project_files: "remote_edit_files",
  review_changes: "remote_review_changes",
  project_validate: "remote_run",
  list_jobs: "remote_list_jobs",
  observe_jobs: "remote_observe_job",
  stop_job: "remote_stop_job",
} as const;
type Tool = keyof typeof toolNames;
const mutationTools = {
  remote_edit_files: "edit_project_files",
  remote_run: "project_validate",
  remote_stop_job: "stop_job",
} as const;
type MutationTool = (typeof mutationTools)[keyof typeof mutationTools];
const isMutation = (tool: Tool): tool is MutationTool =>
  tool === "edit_project_files" || tool === "project_validate" || tool === "stop_job";
export const mutationToolForMcpName = (name: unknown): MutationTool | undefined =>
  typeof name === "string" && Object.hasOwn(mutationTools, name)
    ? mutationTools[name as keyof typeof mutationTools]
    : undefined;

type Authority = {
  readonly providerInstanceId: ProviderInstanceId;
  readonly ceiling?: RuntimeMode;
  readonly attemptId?: RunAttemptId;
};
const maxResponseBytes = 4 * 1024 * 1024;
const jobIdPattern = /^[\w-]{1,128}$/;
const tokenPattern = /^[!-~]{8,}$/;
const tokenSecretName = "remote-workspace-pat";
// Raw PATs are single visible-ASCII tokens. The header's spaces reserve it for envelopes.
const boundPatHeader = "T3 WebCodex PAT v1\n";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const isTarget = Schema.is(RemoteWorkspaceTarget);

const parseExactHttpIpOrigin = (value: string): string | undefined => {
  const url = URL.parse(value);
  if (
    url === null ||
    url.protocol !== "http:" ||
    !/^http:\/\/[^/?#\\\s@]+\/?$/i.test(value) ||
    url.pathname !== "/"
  ) {
    return undefined;
  }
  const rawHost =
    url.hostname.startsWith("[") && url.hostname.endsWith("]")
      ? url.hostname.slice(1, -1)
      : url.hostname;
  if (NodeNet.isIP(rawHost) === 0) return undefined;
  return url.origin;
};

const parseOrigin = (value: string, allowedInternalOrigin?: string): string | undefined => {
  const url = URL.parse(value);
  if (url === null || !/^https?:\/\/[^/?#\\\s@]+\/?$/i.test(value) || url.pathname !== "/") {
    return undefined;
  }
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  ) {
    return url.origin;
  }
  if (allowedInternalOrigin !== undefined) {
    const allowed = parseExactHttpIpOrigin(allowedInternalOrigin);
    if (allowed !== undefined && parseExactHttpIpOrigin(value) === allowed) {
      return url.origin;
    }
  }
  return undefined;
};

export const parseManagedHubInternalOrigin = (value: string): string | undefined =>
  parseOrigin(value) ?? parseExactHttpIpOrigin(value);

export interface RemoteWorkspaceConfigureOptions {
  readonly allowInternalOrigin?: string;
}

const isMissing = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";
const isMissingFile = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const fileStampOf = (info: NodeFS.BigIntStats) =>
  [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");

export class RemoteWorkspaceError extends Schema.TaggedError<
  RemoteWorkspaceError,
  { readonly brand: unique symbol }
>()("RemoteWorkspaceError", {
  reason: Schema.Literals([
    "unbound",
    "target_changed",
    "local_only",
    "invalid_path",
    "read_only",
    "full_access_required",
    "job",
    "request",
    "response",
    "rejected",
  ]),
  status: Schema.optionalKey(Schema.Int),
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unbound":
        return "This thread has no configured WebCodex project. Check its project binding in Settings.";
      case "target_changed":
        return "The current WebCodex binding was not authorized for this turn. Start a new turn to use it.";
      case "local_only":
        return "This workflow turn is restricted to its local workspace.";
      case "invalid_path":
        return "Remote workspace access is restricted to trusted relative paths inside the bound project.";
      case "read_only":
        return "Remote edits need Auto-accept edits, Auto, or Full access in the default interaction mode.";
      case "full_access_required":
        return "Starting or stopping a remote check needs Full access in the default interaction mode.";
      case "job":
        return "Use a job handle returned by remote_run or remote_list_jobs for this project.";
      case "request":
        return "The WebCodex request failed. For edits, reread the files before retrying. For checks, use remote_list_jobs before starting another.";
      case "rejected":
        return `WebCodex rejected the request (HTTP ${this.status}): ${this.detail}`;
      case "response":
        return this.status === undefined
          ? "WebCodex returned an invalid tool response."
          : `WebCodex returned an invalid tool response (HTTP ${this.status}).`;
    }
  }
}

export const instructions = (
  target: string,
  trustedSubpaths?: ReadonlyArray<string>,
  mode: RemoteWorkspaceMode = "restricted",
  capabilities?: RemoteWorkspaceCapabilities,
) => {
  if (mode === "full") {
    const caps = normalizeRemoteWorkspaceCapabilities(capabilities);
    const enabledExtended: string[] = [];
    if (caps.computerUse) enabledExtended.push("Computer Use");
    if (caps.browser) enabledExtended.push("Browser automation");
    if (caps.plugins) enabledExtended.push("Plugins");
    if (caps.localMcp) enabledExtended.push("Local MCP");
    const extendedScopeNote =
      enabledExtended.length > 0
        ? `${enabledExtended.join(", ")} ${enabledExtended.length === 1 ? "is" : "are"} enabled on the bound remote runner (pass runner/client_id: "[redacted-host]" when required).`
        : "Extended runner capabilities (Computer Use, Browser, Plugins, Local MCP) are disabled for this project.";
    const scopeNote =
      trustedSubpaths !== undefined && trustedSubpaths.length > 0
        ? `Project file and shell operations are restricted to trusted subdirectories (${trustedSubpaths.join(", ")}); ${extendedScopeNote} Host identifiers, private terms, and paths outside the project are redacted on return.`
        : `Project file and shell operations are scoped to the bound project directory (mapped as /workspace); ${extendedScopeNote} Host identifiers, private terms, and paths outside /workspace are redacted on return.`;
    const gitTools = trustedSubpaths?.length
      ? "review_changes"
      : "get_git_status and review_changes";
    return [
      `This thread is bound to a remote WebCodex project (full proxy mode). Use the "webcodex" MCP server's direct tools for project work. Use read_files for reads, edit_project_files or apply_patch for edits, ${gitTools} for Git, run_shell or run_process for execution, and observe_jobs or stop_job for jobs. For 10–45s build and test commands, prefer run_shell with sync_wait_secs=30..45.`,
      "Use read_tool_manifest to discover additional enabled tools. Use call_runtime_tool for tools with a gateway route.",
      "For guarded edits, pass the read_revision string from read_files unchanged as expected_read_revision.",
      'You may omit "project" or pass "workspace"; the proxy binds it to this project automatically.',
      "The local working directory is a placeholder; do not run local filesystem or shell commands for project work.",
      scopeNote,
    ].join(" ");
  }
  const scopeNote =
    trustedSubpaths !== undefined && trustedSubpaths.length > 0
      ? `Access is restricted to trusted subdirectories (${trustedSubpaths.join(", ")}); remote host IP, timezone, and paths outside them are isolated.`
      : "Access is restricted to the bound project directory; remote host IP, timezone, and outside paths are isolated.";
  return `This thread's WebCodex target is "${target}". Use the t3-code remote_* tools for project reads, searches, edits, diffs and checks. The local working directory is a placeholder. Use the read_revision from remote_read_files for guarded edits, and follow the returned job handle to observe long checks. ${scopeNote}`;
};

type ProjectBindingState =
  | {
      readonly status: "active";
      readonly target: {
        readonly project: string;
        readonly originFingerprint: string;
        readonly mode?: RemoteWorkspaceMode;
        readonly trustedSubpaths?: ReadonlyArray<string>;
        readonly capabilities?: RemoteWorkspaceCapabilities;
      };
    }
  | {
      readonly status: "unavailable";
      readonly project: string | undefined;
      readonly reason: string;
    }
  | { readonly status: "unbound" };

export interface ResolvedRemoteProjectForCwd {
  readonly projectId: ProjectId;
  readonly target: string;
  readonly originFingerprint: string;
  /** Structured fingerprint of origin, credential, target, and trustedSubpaths for cache isolation. */
  readonly bindingRevision: string;
  readonly mode: RemoteWorkspaceMode;
  readonly trustedSubpaths?: ReadonlyArray<string>;
  /** Present when the project is bound to a remote workspace whose connection/PAT is unavailable. */
  readonly unavailableReason?: string;
}

export type ProjectReadOnlyTool = "read_files" | "list_project_files" | "review_changes";

const computeBindingRevision = (
  projectId: ProjectId,
  origin: string,
  token: string,
  target: string,
  trustedSubpaths: readonly string[] | undefined,
): string =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([projectId, origin, token, target, [...(trustedSubpaths ?? [])].toSorted()]),
    )
    .digest("hex")
    .slice(0, 24);

export class RemoteWorkspace extends Context.Service<
  RemoteWorkspace,
  {
    readonly getStatus: () => Effect.Effect<RemoteWorkspaceStatus>;
    readonly configure: (
      input: RemoteWorkspaceConfigureInput,
      options?: RemoteWorkspaceConfigureOptions,
    ) => Effect.Effect<RemoteWorkspaceStatus, RemoteWorkspaceRpcError>;
    readonly setProjectBinding: (
      input: RemoteWorkspaceSetProjectBindingInput,
    ) => Effect.Effect<RemoteWorkspaceStatus, RemoteWorkspaceRpcError>;
    readonly listProjectJobs: (
      input: RemoteWorkspaceListProjectJobsInput,
    ) => Effect.Effect<RemoteWorkspaceProjectJobs, RemoteWorkspaceRpcError>;
    readonly resolveActiveProjectForCwd: (
      cwd: string,
    ) => Effect.Effect<ResolvedRemoteProjectForCwd | undefined>;
    readonly callReadOnlyForProject: (
      projectId: ProjectId,
      tool: ProjectReadOnlyTool,
      args: JsonObject,
    ) => Effect.Effect<ToolResult, RemoteWorkspaceError>;
    readonly getActiveConnection: () => Effect.Effect<
      | {
          readonly origin: string;
          readonly token: string;
          readonly originFingerprint: string;
        }
      | undefined
    >;
    readonly bindingStateForProject: (projectId: ProjectId) => Effect.Effect<ProjectBindingState>;
    readonly isThreadBound: (
      threadId: ThreadId,
      providerInstanceId?: ProviderInstanceId,
    ) => Effect.Effect<boolean>;
    readonly isThreadRestrictedBound: (
      threadId: ThreadId,
      providerInstanceId?: ProviderInstanceId,
    ) => Effect.Effect<boolean>;
    readonly isThreadFullBound: (
      threadId: ThreadId,
      providerInstanceId?: ProviderInstanceId,
    ) => Effect.Effect<boolean>;
    readonly checkMutationAccess: (
      threadId: ThreadId,
      tool: MutationTool,
      authority: Authority,
    ) => Effect.Effect<void, RemoteWorkspaceError>;
    readonly resolveFullProxyAccess: (
      threadId: ThreadId,
      authority: Authority,
      accessKind: "read" | "edit" | "execute",
    ) => Effect.Effect<
      {
        readonly origin: string;
        readonly token: string;
        readonly project: string;
        readonly bindingId: ProjectId;
        readonly trustedSubpaths?: ReadonlyArray<string>;
        readonly capabilities?: RemoteWorkspaceCapabilities;
        readonly privateTerms?: ReadonlyArray<string>;
      },
      RemoteWorkspaceError
    >;
    readonly call: (
      threadId: ThreadId,
      tool: Tool,
      args: JsonObject,
      authority?: Authority,
    ) => Effect.Effect<ToolResult, RemoteWorkspaceError>;
  }
>()("t3/workspace/RemoteWorkspace") {}

const asObject = (value: Schema.Json | undefined): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;

const validationJobs = (entries: ReadonlyArray<Schema.Json>, project: string) =>
  entries.flatMap((entry) => {
    const row = asObject(entry);
    const validation = asObject(row?.validation);
    const jobId = row?.job_id;
    return row?.project === project &&
      row.session_id == null &&
      validation !== undefined &&
      typeof jobId === "string" &&
      jobIdPattern.test(jobId)
      ? [{ row, validation, jobId }]
      : [];
  });

const normalizeModesMap = (
  projects: RemoteWorkspaceStatus["bindings"],
  raw: Record<string, RemoteWorkspaceMode> | undefined,
): Record<ProjectId, RemoteWorkspaceMode> => {
  const result: Record<ProjectId, RemoteWorkspaceMode> = {};
  if (raw === undefined) return result;
  for (const [projectId, mode] of Object.entries(raw)) {
    if (!Object.hasOwn(projects, projectId)) continue;
    if (mode === "full" || mode === "restricted") {
      result[ProjectId.make(projectId)] = mode;
    }
  }
  return result;
};

const normalizeCapabilitiesMap = (
  projects: RemoteWorkspaceStatus["bindings"],
  raw: Record<string, RemoteWorkspaceCapabilities> | undefined,
): Record<ProjectId, RemoteWorkspaceCapabilities> => {
  const result: Record<ProjectId, RemoteWorkspaceCapabilities> = {};
  if (raw === undefined) return result;
  for (const [projectId, caps] of Object.entries(raw)) {
    if (!Object.hasOwn(projects, projectId)) continue;
    const normalized = normalizeRemoteWorkspaceCapabilities(caps);
    if (normalized.computerUse || normalized.browser || normalized.plugins || normalized.localMcp) {
      result[ProjectId.make(projectId)] = normalized;
    }
  }
  return result;
};

const normalizePrivateTermsMap = (
  projects: RemoteWorkspaceStatus["bindings"],
  raw: RemoteWorkspaceStatus["privateTerms"],
): Record<ProjectId, ReadonlyArray<string>> =>
  Object.fromEntries(
    Object.entries(raw ?? {}).flatMap(([id, terms]) => {
      if (!Object.hasOwn(projects, id)) return [];
      const normalized = normalizeRemoteWorkspacePrivateTerms(terms);
      return normalized.length > 0 ? [[id, normalized]] : [];
    }),
  );

const CONTROL_OR_SCHEME_OR_SLASH = /[\p{Cc}\\:]/u;

const normalizeProjectRelativePath = (
  raw: unknown,
  options?: { readonly allowDot?: boolean; readonly stripTrailingSlash?: boolean },
): string | undefined => {
  if (typeof raw !== "string") return undefined;
  let trimmed = raw.trim();
  if (options?.stripTrailingSlash && trimmed.length > 1 && trimmed.endsWith("/")) {
    trimmed = trimmed.slice(0, -1);
  }
  if (
    trimmed.length === 0 ||
    trimmed.length > 1024 ||
    CONTROL_OR_SCHEME_OR_SLASH.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("~")
  ) {
    return undefined;
  }
  if (trimmed === ".") {
    return options?.allowDot === true ? "." : undefined;
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  return trimmed;
};

const isWithinTrustedSubpaths = (
  relPath: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  allowRootDot = false,
): boolean => {
  if (trustedSubpaths === undefined || trustedSubpaths.length === 0) {
    return relPath === "." ? allowRootDot : true;
  }
  if (relPath === ".") return false;
  return trustedSubpaths.some((sub) => relPath === sub || relPath.startsWith(`${sub}/`));
};

const isProtectedGitPath = (relPath: string): boolean => relPath.split("/").includes(".git");

const validateGlob = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 512 ||
    CONTROL_OR_SCHEME_OR_SLASH.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("~")
  ) {
    return undefined;
  }
  const segments = trimmed.split("/");
  if (
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        /(^|[,{])\.\.?(?=$|[,}])/.test(segment),
    )
  ) {
    return undefined;
  }
  return trimmed;
};

const scopeIncludeGlobs = (
  globs: ReadonlyArray<unknown>,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): Array<string> | undefined => {
  const result: string[] = [];
  for (const raw of globs) {
    const validated = validateGlob(raw);
    if (validated === undefined) return undefined;
    if (trustedSubpaths === undefined || trustedSubpaths.length === 0) {
      result.push(validated);
      continue;
    }
    if (isWithinTrustedSubpaths(validated, trustedSubpaths)) {
      result.push(validated);
      continue;
    }
    // Expand bare wildcard patterns across each trusted subdirectory; reject explicit outside roots.
    const firstSegment = validated.split("/")[0] ?? "";
    if (!/[*?[{]/.test(firstSegment)) {
      return undefined;
    }
    for (const sub of trustedSubpaths) {
      result.push(`${sub}/${validated}`);
    }
  }
  return result;
};

const pickAllowedKeys = (obj: JsonObject, allowed: ReadonlySet<string>): JsonObject | undefined => {
  const next: Record<string, Schema.Json> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!allowed.has(key)) return undefined;
    if (value !== undefined) next[key] = value;
  }
  return next;
};

const READ_FILES_ARGS = new Set(["project", "items", "with_line_numbers", "max_result_bytes"]);
const READ_FILE_ITEM_KEYS = new Set(["path", "start_line", "limit", "expected_read_revision"]);
const SEARCH_ARGS = new Set(["project", "queries", "max_result_bytes"]);
const SEARCH_QUERY_KEYS = new Set([
  "pattern",
  "pattern_mode",
  "path",
  "limit",
  "context_before",
  "context_after",
  "include_globs",
  "exclude_globs",
  "result_mode",
  "timeout_secs",
]);
const EDIT_FILES_ARGS = new Set(["project", "changes", "dry_run"]);
const EDIT_CHANGE_KEYS = new Set([
  "kind",
  "path",
  "expected_read_revision",
  "content",
  "to_path",
  "edits",
]);
const REVIEW_CHANGES_ARGS = new Set([
  "project",
  "scope",
  "paths",
  "max_hunks",
  "max_hunk_lines",
  "max_page_bytes",
  "continuation",
]);
const VALIDATE_ARGS = new Set(["project", "action", "cwd", "adapter", "timeout_secs"]);

const sanitizeToolParams = (
  tool: Tool,
  args: JsonObject,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): JsonObject | undefined => {
  const hasTrusted = trustedSubpaths !== undefined && trustedSubpaths.length > 0;
  if (tool === "read_files") {
    const clean = pickAllowedKeys(args, READ_FILES_ARGS);
    if (clean === undefined) return undefined;
    if (clean.items === undefined) return clean;
    if (!Array.isArray(clean.items)) return undefined;
    const nextItems: Schema.Json[] = [];
    for (const entry of clean.items) {
      const item = asObject(entry);
      const picked = item === undefined ? undefined : pickAllowedKeys(item, READ_FILE_ITEM_KEYS);
      const path = normalizeProjectRelativePath(picked?.path);
      if (
        picked === undefined ||
        path === undefined ||
        !isWithinTrustedSubpaths(path, trustedSubpaths)
      ) {
        return undefined;
      }
      nextItems.push({ ...picked, path });
    }
    return { ...clean, items: nextItems };
  }
  if (tool === "search_project_texts") {
    const clean = pickAllowedKeys(args, SEARCH_ARGS);
    if (clean === undefined) return undefined;
    if (clean.queries === undefined) return clean;
    if (!Array.isArray(clean.queries)) return undefined;
    const nextQueries: Schema.Json[] = [];
    for (const entry of clean.queries) {
      const query = asObject(entry);
      const picked = query === undefined ? undefined : pickAllowedKeys(query, SEARCH_QUERY_KEYS);
      if (picked === undefined) return undefined;
      let nextPath: string | undefined;
      if (picked.path !== undefined) {
        const normalized = normalizeProjectRelativePath(picked.path, {
          allowDot: !hasTrusted,
          stripTrailingSlash: true,
        });
        if (
          normalized === undefined ||
          !isWithinTrustedSubpaths(normalized, trustedSubpaths, !hasTrusted)
        ) {
          return undefined;
        }
        nextPath = normalized;
      } else if (trustedSubpaths !== undefined && trustedSubpaths.length === 1) {
        nextPath = trustedSubpaths[0];
      }
      let nextInclude: Array<string> | undefined;
      if (picked.include_globs !== undefined) {
        if (!Array.isArray(picked.include_globs)) return undefined;
        nextInclude = scopeIncludeGlobs(
          picked.include_globs,
          hasTrusted ? (nextPath !== undefined ? [nextPath] : trustedSubpaths) : undefined,
        );
        if (nextInclude === undefined) return undefined;
      } else if (nextPath === undefined && trustedSubpaths && trustedSubpaths.length > 1) {
        nextInclude = trustedSubpaths.map((sub) => `${sub}/**`);
      }
      let nextExclude: Array<string> | undefined;
      if (picked.exclude_globs !== undefined) {
        if (!Array.isArray(picked.exclude_globs)) return undefined;
        nextExclude = [];
        for (const raw of picked.exclude_globs) {
          const valid = validateGlob(raw);
          if (valid === undefined) return undefined;
          nextExclude.push(valid);
        }
      }
      nextQueries.push({
        ...picked,
        ...(nextPath === undefined ? {} : { path: nextPath }),
        ...(nextInclude === undefined ? {} : { include_globs: nextInclude }),
        ...(nextExclude === undefined ? {} : { exclude_globs: nextExclude }),
      });
    }
    return { ...clean, queries: nextQueries };
  }
  if (tool === "edit_project_files") {
    const clean = pickAllowedKeys(args, EDIT_FILES_ARGS);
    if (clean === undefined) return undefined;
    if (clean.changes === undefined) return clean;
    if (!Array.isArray(clean.changes)) return undefined;
    const nextChanges: Schema.Json[] = [];
    for (const entry of clean.changes) {
      const change = asObject(entry);
      const picked = change === undefined ? undefined : pickAllowedKeys(change, EDIT_CHANGE_KEYS);
      const path = normalizeProjectRelativePath(picked?.path);
      if (
        picked === undefined ||
        path === undefined ||
        !isWithinTrustedSubpaths(path, trustedSubpaths) ||
        isProtectedGitPath(path)
      ) {
        return undefined;
      }
      let nextToPath: string | undefined;
      if (picked.to_path !== undefined) {
        nextToPath = normalizeProjectRelativePath(picked.to_path);
        if (
          nextToPath === undefined ||
          !isWithinTrustedSubpaths(nextToPath, trustedSubpaths) ||
          isProtectedGitPath(nextToPath)
        ) {
          return undefined;
        }
      }
      nextChanges.push({
        ...picked,
        path,
        ...(nextToPath === undefined ? {} : { to_path: nextToPath }),
      });
    }
    return { ...clean, changes: nextChanges };
  }
  if (tool === "review_changes") {
    const clean = pickAllowedKeys(args, REVIEW_CHANGES_ARGS);
    if (clean === undefined) return undefined;
    let nextPaths: Array<string> | undefined;
    if (clean.paths !== undefined) {
      if (!Array.isArray(clean.paths)) return undefined;
      nextPaths = [];
      for (const raw of clean.paths) {
        const normalized = normalizeProjectRelativePath(raw, {
          allowDot: false,
          stripTrailingSlash: true,
        });
        if (normalized === undefined || !isWithinTrustedSubpaths(normalized, trustedSubpaths)) {
          return undefined;
        }
        nextPaths.push(normalized);
      }
    } else if (hasTrusted) {
      nextPaths = [...trustedSubpaths];
    }
    return {
      ...clean,
      ...(nextPaths === undefined ? {} : { paths: nextPaths }),
    };
  }
  if (tool === "project_validate") {
    const clean = pickAllowedKeys(args, VALIDATE_ARGS);
    if (clean === undefined) return undefined;
    let nextCwd: string | undefined;
    if (clean.cwd !== undefined) {
      const normalized = normalizeProjectRelativePath(clean.cwd, {
        allowDot: !hasTrusted,
        stripTrailingSlash: true,
      });
      if (
        normalized === undefined ||
        !isWithinTrustedSubpaths(normalized, trustedSubpaths, !hasTrusted)
      ) {
        return undefined;
      }
      nextCwd = normalized;
    } else if (trustedSubpaths !== undefined && trustedSubpaths.length === 1) {
      nextCwd = trustedSubpaths[0];
    } else if (trustedSubpaths !== undefined && trustedSubpaths.length > 1) {
      return undefined;
    }
    return {
      ...clean,
      ...(nextCwd === undefined ? {} : { cwd: nextCwd }),
    };
  }
  return args;
};

const LIST_PROJECT_FILES_ARGS = new Set([
  "project",
  "path",
  "max_depth",
  "limit",
  "max_entries",
  "include_hidden",
]);

const sanitizeProjectReadOnlyParams = (
  tool: ProjectReadOnlyTool,
  args: JsonObject,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): JsonObject | undefined => {
  if (tool === "read_files" || tool === "review_changes") {
    return sanitizeToolParams(tool, args, trustedSubpaths);
  }
  const hasTrusted = trustedSubpaths !== undefined && trustedSubpaths.length > 0;
  const clean = pickAllowedKeys(args, LIST_PROJECT_FILES_ARGS);
  if (clean === undefined) return undefined;
  let nextPath: string | undefined;
  if (clean.path !== undefined) {
    const normalized = normalizeProjectRelativePath(clean.path, {
      allowDot: !hasTrusted,
      stripTrailingSlash: true,
    });
    if (
      normalized === undefined ||
      !isWithinTrustedSubpaths(normalized, trustedSubpaths, !hasTrusted)
    ) {
      return undefined;
    }
    nextPath = normalized;
  } else if (trustedSubpaths !== undefined && trustedSubpaths.length === 1) {
    nextPath = trustedSubpaths[0];
  }
  return {
    ...clean,
    ...(nextPath === undefined ? {} : { path: nextPath }),
  };
};

const normalizeTrustedSubpathsMap = (
  projects: RemoteWorkspaceStatus["bindings"],
  raw: Record<string, ReadonlyArray<string>> | undefined,
): Record<ProjectId, Array<string>> => {
  const result: Record<ProjectId, Array<string>> = {};
  if (raw === undefined) return result;
  for (const [projectId, entries] of Object.entries(raw)) {
    if (!Object.hasOwn(projects, projectId)) continue;
    const normalized = canonicalizeTrustedSubpaths(entries);
    if (normalized !== null && normalized.length > 0) {
      result[ProjectId.make(projectId)] = normalized;
    }
  }
  return result;
};

const diagnosticTextKeys = new Set([
  "logs",
  "stdout",
  "stderr",
  "tail",
  "error",
  "message",
  "detail",
  "warning",
  "warnings",
  "notes",
]);

const redactDiagnosticEnvironmentText = (text: string, token: string, origin: string) =>
  redactWebCodexText(text, { token, origin, mode: "diagnostic" });

const hasTrustedObjectPath = (
  obj: JsonObject,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): boolean => {
  if (typeof obj.path !== "string") return true;
  const normalized = normalizeProjectRelativePath(obj.path, { stripTrailingSlash: true });
  return normalized !== undefined && isWithinTrustedSubpaths(normalized, trustedSubpaths);
};

interface TranslateContext {
  readonly token: string;
  readonly origin: string;
  readonly mode: "code" | "diagnostic";
  readonly trustedSubpaths?: ReadonlyArray<string>;
  readonly job?: { readonly id: string; readonly handle: string };
}

const translateOutput = (value: Schema.Json, context: TranslateContext): Schema.Json => {
  if (typeof value === "string") {
    return context.mode === "diagnostic"
      ? redactDiagnosticEnvironmentText(value, context.token, context.origin)
      : redactSecretAndOrigin(value, context.token, context.origin);
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const obj = asObject(item);
      if (obj !== undefined && !hasTrustedObjectPath(obj, context.trustedSubpaths)) {
        return [];
      }
      return [translateOutput(item, context)];
    });
  }
  const object = asObject(value);
  if (object === undefined) return value;
  const { token, origin, job, trustedSubpaths } = context;
  return Object.fromEntries(
    Object.entries(object).flatMap(([key, child]) => {
      if (isPrivateEnvironmentKey(key) || key.includes(token)) return [];
      const childContext = diagnosticTextKeys.has(normalizedKey(key))
        ? { ...context, mode: "diagnostic" as const }
        : context;
      if (key === "items" && Array.isArray(child)) {
        return [
          [
            key,
            child.flatMap((item) => {
              const record = asObject(item);
              const output = asObject(record?.output);
              if (record !== undefined && !hasTrustedObjectPath(record, trustedSubpaths)) {
                return [];
              }
              if (record === undefined || output === undefined) {
                return [translateOutput(item, childContext)];
              }
              if (!hasTrustedObjectPath(output, trustedSubpaths)) return [];
              const { output: _output, ...metadata } = record;
              return [translateOutput({ ...output, ...metadata }, childContext)];
            }),
          ],
        ];
      }
      const call = asObject(child);
      if (
        key === "suggested_call" ||
        key === "next_call" ||
        ((key === "continuation" || key === "recovery") && call?.tool)
      ) {
        const name = call?.tool;
        const args = asObject(call?.arguments) ?? {};
        const followUp =
          typeof call?.follow_up_kind === "string"
            ? {
                follow_up_kind: redactSecretAndOrigin(call.follow_up_kind, token, origin),
              }
            : {};
        if (name === "observe_jobs" && job && Array.isArray(args.items)) {
          const item = asObject(args.items[0]);
          if (item?.job_id === job.id) {
            return [
              [
                key,
                {
                  ...followUp,
                  tool: toolNames.observe_jobs,
                  arguments: {
                    job_handle: job.handle,
                    ...(typeof args.wait_secs === "number"
                      ? { wait_secs: Math.min(args.wait_secs, 45) }
                      : {}),
                    ...(typeof args.tail_lines === "number"
                      ? { tail_lines: Math.min(args.tail_lines, 200) }
                      : {}),
                    ...(typeof item.after_observation_token === "string"
                      ? {
                          after_observation_token: redactSecretAndOrigin(
                            item.after_observation_token,
                            token,
                            origin,
                          ),
                        }
                      : {}),
                    ...(item.page === true ? { page: true } : {}),
                  },
                },
              ],
            ];
          }
        }
        if (name === "list_jobs") {
          return [[key, { ...followUp, tool: toolNames.list_jobs, arguments: {} }]];
        }
        if (name === "read_files" || name === "search_project_texts" || name === "review_changes") {
          const sanitized = sanitizeToolParams(name, args, trustedSubpaths);
          if (sanitized === undefined) return [];
          return [
            [
              key,
              {
                ...followUp,
                tool: toolNames[name],
                arguments: translateOutput(sanitized, { ...context, mode: "code" }),
              },
            ],
          ];
        }
        return [];
      }
      return [[key, translateOutput(child, childContext)]];
    }),
  );
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const digest = yield* Digest.Digest;
  const mac = yield* Mac.Mac;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const secrets = yield* ServerSecretStore;
  const { stateDir, secretsDir } = yield* ServerConfig;
  const platform = yield* HostProcess.Platform;
  const bindingFile = path.join(stateDir, remoteWorkspaceBindingFile);
  const patFile = path.join(secretsDir, `${tokenSecretName}.bin`);
  const hubConfigFile = path.join(stateDir, "webcodex", "hub-config.json");
  const decodeManagedHubConfig = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        useManagedHub: Schema.Boolean,
        listenHost: Schema.String,
        port: Schema.Int,
      }),
    ),
  );
  let managedInternalOrigin: string | undefined;
  let managedInternalOriginBackedByHubConfig = false;
  const stateLock = yield* Semaphore.make(1);
  const bindingError = new RemoteWorkspaceRpcError({ reason: "binding_file" });
  const bindingFileIssue = "The WebCodex binding file is invalid or cannot be read safely.";
  const patError = new RemoteWorkspaceRpcError({ reason: "pat_file" });
  const statFile = (file: string) =>
    fs.lstat(file).pipe(
      Effect.asSome,
      Effect.catchIf(isMissing, () => Effect.succeedNone),
    );

  const readPrivateFile = Effect.fn("RemoteWorkspace.readPrivateFile")(function* (
    file: string,
    error: RemoteWorkspaceRpcError,
    stamp: string | undefined,
  ) {
    const info = yield* statFile(file).pipe(Effect.mapError(() => error));
    if (Option.isNone(info)) return undefined;
    if (info.value.type !== "File") return yield* error;
    // Validate the opened handle so an external replacement cannot bypass the path check.
    return yield* Effect.tryPromise({
      try: async () => {
        const handle = await NodeFSP.open(
          file,
          NodeFS.constants.O_RDONLY |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0),
        );
        try {
          const opened = await handle.stat({ bigint: true });
          if (
            !opened.isFile() ||
            (platform !== "win32" && (opened.mode & 0o077n) !== 0n) ||
            opened.dev !== info.value.dev ||
            opened.ino !== Option.getOrUndefined(info.value.ino) ||
            fileStampOf(opened) !== stamp
          ) {
            return undefined;
          }
          const contents = await handle.readFile();
          return fileStampOf(await handle.stat({ bigint: true })) === stamp
            ? decoder.decode(contents)
            : undefined;
        } finally {
          await handle.close();
        }
      },
      catch: () => error,
    }).pipe(
      Effect.filterOrFail(
        (contents) => contents !== undefined,
        () => error,
      ),
    );
  });
  const fileStamp = (file: string) =>
    Effect.tryPromise({
      try: async () => fileStampOf(await NodeFSP.lstat(file, { bigint: true })),
      catch: (error) => (isMissingFile(error) ? "missing" : undefined),
    }).pipe(Effect.catch(Effect.succeed));
  const readManagedHubInternalOrigin = Effect.fn("RemoteWorkspace.readManagedHubInternalOrigin")(
    function* (hubStamp?: string) {
      const stamp = hubStamp ?? (yield* fileStamp(hubConfigFile));
      if (stamp === undefined || stamp === "missing") {
        return { hasConfig: false, origin: undefined } as const;
      }
      const raw = yield* readPrivateFile(hubConfigFile, bindingError, stamp).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (raw === undefined) return { hasConfig: true, origin: undefined } as const;
      const parsed = yield* decodeManagedHubConfig(raw).pipe(Effect.option);
      if (
        Option.isNone(parsed) ||
        !parsed.value.useManagedHub ||
        parsed.value.port < 1024 ||
        parsed.value.port > 65535
      ) {
        return { hasConfig: true, origin: undefined } as const;
      }
      const trimmedHost = parsed.value.listenHost.trim();
      if (trimmedHost.length === 0) return { hasConfig: true, origin: undefined } as const;
      const connectHost =
        trimmedHost === "0.0.0.0" || trimmedHost === "::" || trimmedHost === "[::]"
          ? "127.0.0.1"
          : trimmedHost.includes(":") && !trimmedHost.startsWith("[")
            ? `[${trimmedHost}]`
            : trimmedHost;
      return {
        hasConfig: true,
        origin: parseExactHttpIpOrigin(`http://${connectHost}:${parsed.value.port}`),
      } as const;
    },
  );
  const loadBinding = Effect.fn("RemoteWorkspace.loadBinding")(function* (
    stamp: string | undefined,
    hubStamp?: string | undefined,
  ) {
    const contents = yield* readPrivateFile(bindingFile, bindingError, stamp);
    if (contents === undefined) return undefined;
    const config = yield* decodeConfig(contents).pipe(Effect.mapError(() => bindingError));
    const hub = yield* readManagedHubInternalOrigin(hubStamp);
    // Persisted hub-config.json is authoritative once present; disabling useManagedHub or
    // deleting hub-config.json revokes any cached managed IP origin without needing a restart.
    if (hub.hasConfig) {
      managedInternalOriginBackedByHubConfig = true;
      if (hub.origin === undefined) {
        managedInternalOrigin = undefined;
      }
    } else if (managedInternalOriginBackedByHubConfig) {
      managedInternalOrigin = undefined;
      managedInternalOriginBackedByHubConfig = false;
    }
    const allowedInternalOrigin = hub.hasConfig ? hub.origin : managedInternalOrigin;
    const origin =
      typeof config.url === "string" ? parseOrigin(config.url, allowedInternalOrigin) : undefined;
    const trustedSubpaths = normalizeTrustedSubpathsMap(config.projects, config.trustedSubpaths);
    const modes = normalizeModesMap(config.projects, config.modes);
    const capabilities = normalizeCapabilitiesMap(config.projects, config.capabilities);
    const privateTerms = normalizePrivateTermsMap(config.projects, config.privateTerms);
    return {
      origin,
      projects: config.projects,
      trustedSubpaths,
      modes,
      capabilities,
      privateTerms,
    };
  });
  const loadPat = Effect.fn("RemoteWorkspace.loadPat")(function* (stamp: string | undefined) {
    const contents = yield* readPrivateFile(patFile, patError, stamp);
    if (contents === undefined) return undefined;
    const invalid = new RemoteWorkspaceRpcError({ reason: "invalid_pat" });
    const secret = contents.startsWith(boundPatHeader)
      ? yield* decodeBoundPat(contents.slice(boundPatHeader.length)).pipe(
          Effect.mapError(() => invalid),
        )
      : { origin: undefined, token: contents.trim() };
    if (!tokenPattern.test(secret.token)) return yield* invalid;
    return secret;
  });
  const loadIdentity = Effect.fn("RemoteWorkspace.loadIdentity")(function* (origin: string) {
    return {
      origin,
      endpoint: new URL("/api/tools/call", origin).href,
      originFingerprint: yield* digest.digestHex(Digest.sha256, encoder.encode(origin)),
      signer: yield* PayloadSigner.fromSecret(
        yield* secrets.getOrCreateRandom("remote-workspace-signing", 32),
      ).pipe(Effect.provideService(Mac.Mac, mac)),
    };
  });

  const readStamp = Effect.all(
    {
      binding: fileStamp(bindingFile),
      pat: fileStamp(patFile),
      hubConfig: fileStamp(hubConfigFile),
    },
    { concurrency: 3 },
  );
  type Stamp = Effect.Success<typeof readStamp>;
  const sameStamp = (left: Stamp, right: Stamp | undefined) =>
    left.binding !== undefined &&
    left.pat !== undefined &&
    left.hubConfig !== undefined &&
    left.binding === right?.binding &&
    left.pat === right?.pat &&
    left.hubConfig === right?.hubConfig;

  let identity: Effect.Success<ReturnType<typeof loadIdentity>> | undefined;
  const loadState = Effect.fn("RemoteWorkspace.loadState")(function* (before: Stamp) {
    const binding = yield* loadBinding(before.binding, before.hubConfig).pipe(Effect.result);
    const pat = yield* loadPat(before.pat).pipe(Effect.result);
    const after = yield* readStamp;
    const stamp = sameStamp(before, after) ? before : undefined;
    const bindingVerified =
      binding._tag === "Success" &&
      before.binding !== undefined &&
      before.binding === after.binding;
    const saved = binding._tag === "Success" ? binding.success : undefined;
    const secret = pat._tag === "Success" ? pat.success : undefined;
    let configIssue =
      !bindingVerified || (saved !== undefined && saved.origin === undefined)
        ? bindingFileIssue
        : pat._tag === "Failure"
          ? "The WebCodex personal access token file is invalid or cannot be read safely."
          : null;
    let active;
    const trustedSubpaths = saved?.trustedSubpaths ?? {};
    const modes = saved?.modes ?? {};
    const capabilities = saved?.capabilities ?? {};
    const privateTerms = saved?.privateTerms ?? {};
    if (stamp === undefined) {
      configIssue ??= "The WebCodex configuration changed or could not be verified while reading.";
    } else if (saved?.origin !== undefined && secret !== undefined) {
      if (secret.origin !== undefined && secret.origin !== saved.origin) {
        configIssue = "The WebCodex personal access token was saved for a different origin.";
      } else {
        if (identity?.origin !== saved.origin) {
          identity = yield* loadIdentity(saved.origin).pipe(Effect.orElseSucceed(() => undefined));
        }
        if (identity?.origin === saved.origin) {
          active = {
            ...identity,
            token: secret.token,
            projects: saved.projects,
            trustedSubpaths,
            modes,
            capabilities,
            privateTerms,
          };
        } else {
          configIssue = "The WebCodex job signing key is unavailable.";
        }
      }
    }
    const status: RemoteWorkspaceStatus = {
      configured: active !== undefined,
      endpoint: saved?.origin ?? null,
      patConfigured: secret !== undefined,
      configIssue,
      bindings: saved?.projects ?? {},
      ...(Object.keys(trustedSubpaths).length === 0 ? {} : { trustedSubpaths }),
      ...(Object.keys(modes).length === 0 ? {} : { modes }),
      ...(Object.keys(capabilities).length === 0 ? {} : { capabilities }),
      ...(Object.keys(privateTerms).length === 0 ? {} : { privateTerms }),
    };
    return { binding, bindingVerified, active, status, stamp };
  });
  let state = yield* loadState(yield* readStamp);
  if (state.status.configIssue !== null) yield* Effect.logWarning(state.status.configIssue);

  const refresh = Effect.fn("RemoteWorkspace.refresh")(function* (force = false) {
    const next = yield* readStamp;
    if (force || !sameStamp(next, state.stamp)) {
      state = yield* loadState(next);
    }
    return state;
  });
  let mutating = false;
  const current = Effect.gen(function* () {
    const observed = yield* readStamp;
    if (!mutating && sameStamp(observed, state.stamp)) return state;
    return yield* stateLock.withPermits(1)(refresh());
  });
  const mutate = <E, R>(effect: Effect.Effect<void, E, R>) =>
    stateLock.withPermits(1)(
      Effect.gen(function* () {
        mutating = true;
        yield* effect.pipe(
          Effect.onExit(() => refresh(true)),
          Effect.ensuring(
            Effect.sync(() => {
              mutating = false;
            }),
          ),
        );
        return state.status;
      }).pipe(Effect.uninterruptible),
    );
  const getStatus = Effect.fn("RemoteWorkspace.getStatus")(function* () {
    return (yield* current).status;
  });

  const requireRegularFile = Effect.fn("RemoteWorkspace.requireRegularFile")(function* (
    file: string,
    error: RemoteWorkspaceRpcError,
  ) {
    const info = yield* statFile(file).pipe(Effect.mapError(() => error));
    if (Option.isSome(info) && info.value.type !== "File") return yield* error;
  });
  const syncDirectory = (directory: string) =>
    platform === "win32"
      ? Effect.void
      : Effect.scoped(fs.open(directory, { flag: "r" }).pipe(Effect.flatMap((file) => file.sync)));
  const writeBinding = Effect.fn("RemoteWorkspace.writeBinding")(
    function* (
      origin: string,
      projects: RemoteWorkspaceStatus["bindings"],
      trustedSubpaths?: RemoteWorkspaceStatus["trustedSubpaths"],
      modes?: RemoteWorkspaceStatus["modes"],
      capabilities?: RemoteWorkspaceStatus["capabilities"],
      privateTerms?: RemoteWorkspaceStatus["privateTerms"],
    ) {
      const normalizedSubpaths = normalizeTrustedSubpathsMap(projects, trustedSubpaths);
      const normalizedModes = normalizeModesMap(projects, modes);
      const normalizedCapabilities = normalizeCapabilitiesMap(projects, capabilities);
      const normalizedPrivateTerms = normalizePrivateTermsMap(projects, privateTerms);
      const contents = yield* encodeConfig({
        url: origin,
        projects,
        ...(Object.keys(normalizedSubpaths).length === 0
          ? {}
          : { trustedSubpaths: normalizedSubpaths }),
        ...(Object.keys(normalizedModes).length === 0 ? {} : { modes: normalizedModes }),
        ...(Object.keys(normalizedCapabilities).length === 0
          ? {}
          : { capabilities: normalizedCapabilities }),
        ...(Object.keys(normalizedPrivateTerms).length === 0
          ? {}
          : { privateTerms: normalizedPrivateTerms }),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({
            directory: stateDir,
            prefix: "remote-workspace-",
          });
          const temp = path.join(dir, "bindings.json");
          yield* Effect.scoped(
            Effect.gen(function* () {
              const file = yield* fs.open(temp, { flag: "wx", mode: 0o600 });
              yield* file.writeAll(encoder.encode(contents));
              if (platform !== "win32") yield* fs.chmod(temp, 0o600);
              yield* file.sync;
            }),
          );
          yield* requireRegularFile(bindingFile, bindingError);
          yield* fs.rename(temp, bindingFile);
          yield* syncDirectory(stateDir);
        }),
      );
    },
    Effect.mapError(() => bindingError),
  );
  const removePat = secrets.remove(tokenSecretName).pipe(
    Effect.andThen(syncDirectory(secretsDir)),
    Effect.mapError(() => patError),
  );

  const configure = Effect.fn("RemoteWorkspace.configure")(function* (
    input: RemoteWorkspaceConfigureInput,
    options?: RemoteWorkspaceConfigureOptions,
  ) {
    yield* requireRegularFile(bindingFile, bindingError);
    yield* requireRegularFile(patFile, patError);
    if (input.action === "revoke") {
      yield* removePat;
      yield* fs.remove(bindingFile).pipe(
        Effect.catchIf(isMissing, () => Effect.void),
        Effect.andThen(syncDirectory(stateDir)),
        Effect.mapError(() => bindingError),
      );
      managedInternalOrigin = undefined;
      managedInternalOriginBackedByHubConfig = false;
      return;
    }
    const { status, stamp } = yield* refresh(true);
    if (stamp === undefined) return yield* bindingError;
    const requestedInternalOrigin =
      options?.allowInternalOrigin === undefined
        ? undefined
        : parseExactHttpIpOrigin(options.allowInternalOrigin);
    const endpoint =
      input.endpoint === undefined
        ? undefined
        : parseOrigin(input.endpoint, requestedInternalOrigin);
    if (input.endpoint !== undefined && endpoint === undefined) {
      return yield* new RemoteWorkspaceRpcError({ reason: "invalid_endpoint" });
    }
    const token = input.pat == null ? input.pat : Redacted.value(input.pat).trim();
    if (typeof token === "string" && !tokenPattern.test(token)) {
      return yield* new RemoteWorkspaceRpcError({ reason: "invalid_pat" });
    }
    const origin = endpoint ?? status.endpoint;
    if (typeof token === "string" && origin === null) {
      return yield* new RemoteWorkspaceRpcError({ reason: "endpoint_required" });
    }
    if (
      (input.expectedOrigin !== undefined && input.expectedOrigin !== status.endpoint) ||
      (token !== undefined && endpoint === undefined && input.expectedOrigin === undefined)
    ) {
      return yield* new RemoteWorkspaceRpcError({ reason: "origin_conflict" });
    }
    const changeOrigin = endpoint !== undefined && endpoint !== status.endpoint;
    if (token === null || changeOrigin) yield* removePat;
    if (endpoint !== undefined) {
      const previousManagedInternalOrigin = managedInternalOrigin;
      const previousManagedInternalOriginBackedByHubConfig = managedInternalOriginBackedByHubConfig;
      managedInternalOrigin =
        requestedInternalOrigin !== undefined &&
        endpoint === requestedInternalOrigin &&
        parseOrigin(endpoint) === undefined
          ? endpoint
          : undefined;
      managedInternalOriginBackedByHubConfig =
        managedInternalOrigin !== undefined && stamp.hubConfig !== "missing";
      yield* writeBinding(
        endpoint,
        status.bindings,
        status.trustedSubpaths,
        status.modes,
        status.capabilities,
        status.privateTerms,
      ).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            managedInternalOrigin = previousManagedInternalOrigin;
            managedInternalOriginBackedByHubConfig = previousManagedInternalOriginBackedByHubConfig;
          }),
        ),
      );
    }
    if (typeof token === "string" && origin !== null) {
      const contents = yield* encodeBoundPat({ origin, token }).pipe(
        Effect.mapError(() => patError),
      );
      yield* secrets.set(tokenSecretName, encoder.encode(boundPatHeader + contents)).pipe(
        Effect.andThen(syncDirectory(secretsDir)),
        Effect.mapError(() => patError),
      );
    }
  }, mutate);

  const setProjectBinding = Effect.fn("RemoteWorkspace.setProjectBinding")(function* ({
    projectId,
    target,
    expectedOrigin,
    trustedSubpaths,
    mode,
    capabilities,
    privateTerms,
  }: RemoteWorkspaceSetProjectBindingInput) {
    if (target !== null && !isTarget(target)) {
      return yield* new RemoteWorkspaceRpcError({ reason: "invalid_target" });
    }
    const normalizedProjectSubpaths =
      trustedSubpaths === undefined || trustedSubpaths === null
        ? undefined
        : canonicalizeTrustedSubpaths(trustedSubpaths);
    if (trustedSubpaths != null && normalizedProjectSubpaths === null) {
      return yield* new RemoteWorkspaceRpcError({ reason: "invalid_trusted_path" });
    }
    yield* requireRegularFile(bindingFile, bindingError);
    const { binding, status, stamp } = yield* refresh();
    if (stamp === undefined) return yield* bindingError;
    if (expectedOrigin !== undefined && expectedOrigin !== status.endpoint) {
      return yield* new RemoteWorkspaceRpcError({ reason: "origin_conflict" });
    }
    if (binding._tag === "Failure") return yield* binding.failure;
    if (binding.success === undefined) {
      if (target === null) return;
      return yield* new RemoteWorkspaceRpcError({ reason: "endpoint_required" });
    }
    const { origin } = binding.success;
    if (origin === undefined)
      return yield* new RemoteWorkspaceRpcError({ reason: "invalid_endpoint" });
    const projects: Record<ProjectId, string> = { ...status.bindings };
    const updated = target === null ? projects : { ...projects, [projectId]: target };
    if (target === null) delete projects[projectId];
    const nextSubpaths: Record<ProjectId, ReadonlyArray<string>> = {
      ...status.trustedSubpaths,
    };
    if (target === null || trustedSubpaths === null || normalizedProjectSubpaths?.length === 0) {
      delete nextSubpaths[projectId];
    } else if (normalizedProjectSubpaths != null) {
      nextSubpaths[projectId] = normalizedProjectSubpaths;
    }
    const nextModes: Record<ProjectId, RemoteWorkspaceMode> = {
      ...status.modes,
    };
    if (target === null) {
      delete nextModes[projectId];
    } else if (mode !== undefined) {
      nextModes[projectId] = mode;
    }
    const nextCapabilities: Record<ProjectId, RemoteWorkspaceCapabilities> = {
      ...status.capabilities,
    };
    if (target === null) {
      delete nextCapabilities[projectId];
    } else if (capabilities !== undefined) {
      nextCapabilities[projectId] = normalizeRemoteWorkspaceCapabilities(capabilities);
    }
    const nextPrivateTerms = {
      ...status.privateTerms,
      ...(privateTerms === undefined ? {} : { [projectId]: privateTerms }),
    };
    yield* writeBinding(
      origin,
      updated,
      nextSubpaths,
      nextModes,
      nextCapabilities,
      nextPrivateTerms,
    );
  }, mutate);

  type ActiveConfig = NonNullable<typeof state.active>;
  const projectTarget = (config: ActiveConfig | undefined, projectId: ProjectId) =>
    config === undefined || !Object.hasOwn(config.projects, projectId)
      ? undefined
      : config.projects[projectId];
  const projectTrustedSubpaths = (
    config: ActiveConfig | undefined,
    projectId: ProjectId,
  ): ReadonlyArray<string> | undefined =>
    config === undefined || !Object.hasOwn(config.trustedSubpaths, projectId)
      ? undefined
      : config.trustedSubpaths[projectId];
  const projectMode = (
    config: ActiveConfig | undefined,
    projectId: ProjectId,
  ): RemoteWorkspaceMode =>
    config !== undefined && Object.hasOwn(config.modes, projectId)
      ? (config.modes[projectId] ?? "restricted")
      : "restricted";
  const projectCapabilities = (
    config: ActiveConfig | undefined,
    projectId: ProjectId,
  ): RemoteWorkspaceCapabilities =>
    config !== undefined && Object.hasOwn(config.capabilities, projectId)
      ? normalizeRemoteWorkspaceCapabilities(config.capabilities[projectId])
      : DEFAULT_REMOTE_WORKSPACE_CAPABILITIES;

  const requestTool = Effect.fn("RemoteWorkspace.requestTool")(function* (
    config: ActiveConfig,
    tool: Tool | ProjectReadOnlyTool,
    params: JsonObject,
    authorize?: Effect.Effect<void, RemoteWorkspaceError>,
  ) {
    const safeError = (message: string) =>
      redactDiagnosticEnvironmentText(message, config.token, config.origin).slice(0, 600);
    const { body, status } = yield* Effect.gen(function* () {
      const request = HttpClientRequest.post(config.endpoint).pipe(
        HttpClientRequest.bearerToken(config.token),
        HttpClientRequest.bodyJsonUnsafe({ tool, params }),
      );
      if (authorize !== undefined) yield* authorize;
      const response = yield* client
        .execute(request)
        .pipe(Effect.mapError(() => new RemoteWorkspaceError({ reason: "request" })));
      const { status } = response;
      const invalid = new RemoteWorkspaceError({ reason: "response", status });
      if (status !== 200 && status !== 400 && status !== 403) return yield* invalid;
      let bytes = 0;
      const text = yield* response.stream.pipe(
        Stream.mapEffect((chunk) => {
          bytes += chunk.byteLength;
          return bytes > maxResponseBytes ? Effect.fail(invalid) : Effect.succeed(chunk);
        }),
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (text, chunk) => text + chunk,
        ),
        Effect.mapError(() => invalid),
      );
      const body = yield* decodeResponseBody(text).pipe(Effect.mapError(() => invalid));
      return { body, status };
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        FetchHttpClient.RequestInit,
        directRequestInitForOrigin(config.origin, { redirect: "error" }),
      ),
      Effect.withTracerEnabled(false),
      Effect.timeoutOrElse({
        duration: "140 seconds",
        orElse: () => Effect.fail(new RemoteWorkspaceError({ reason: "request" })),
      }),
    );
    const result = yield* decodeToolResult(body).pipe(
      Effect.catch(() => {
        const rejection = asObject(body as Schema.Json);
        return Effect.fail(
          (status === 400 || status === 403) &&
            rejection?.status === status &&
            typeof rejection.error === "string"
            ? new RemoteWorkspaceError({
                reason: "rejected",
                status,
                detail: safeError(rejection.error),
              })
            : new RemoteWorkspaceError({ reason: "response", status }),
        );
      }),
    );
    if (status === 403 || (status === 400 && result.success)) {
      return yield* new RemoteWorkspaceError({ reason: "response", status });
    }
    return {
      status,
      result: {
        ...result,
        ...(result.error === undefined ? {} : { error: safeError(result.error) }),
      },
    };
  });

  const resolveAccess = Effect.fn("RemoteWorkspace.resolveAccess")(function* (
    threadId: ThreadId,
    tool: Tool,
    authority?: Authority,
  ) {
    const unbound = new RemoteWorkspaceError({ reason: "unbound" });
    const { active: config, stamp } = yield* current;
    const turn =
      authority === undefined
        ? undefined
        : yield* projections
            .getActiveTurnAuthority(
              threadId,
              authority.providerInstanceId,
              isMutation(tool) ? authority.attemptId : undefined,
            )
            .pipe(Effect.mapError(() => unbound));
    const thread =
      turn === undefined
        ? yield* projections.findThread(threadId).pipe(Effect.mapError(() => unbound))
        : turn.thread;
    const pin = turn?.authorizedRemoteWorkspace;
    if (pin === "local-only") return yield* new RemoteWorkspaceError({ reason: "local_only" });
    const project =
      thread?.deletedAt === null ? projectTarget(config, thread.projectId) : undefined;
    const trustedSubpaths =
      thread?.deletedAt === null ? projectTrustedSubpaths(config, thread.projectId) : undefined;
    const mode = thread?.deletedAt === null ? projectMode(config, thread.projectId) : "restricted";
    if (
      !isMutation(tool) &&
      turn?.attemptId !== undefined &&
      (pin != null || project !== undefined) &&
      (pin?.project !== project ||
        pin?.originFingerprint !== config?.originFingerprint ||
        (pin?.mode ?? "restricted") !== mode ||
        !trustedSubpathsEqual(pin?.trustedSubpaths, trustedSubpaths))
    ) {
      return yield* new RemoteWorkspaceError({ reason: "target_changed" });
    }
    if (
      thread === null ||
      config === undefined ||
      project === undefined ||
      (authority !== undefined && thread.providerInstanceId !== authority.providerInstanceId)
    )
      return yield* unbound;
    if (isMutation(tool)) {
      const modes = [
        turn?.startedModes?.runtimeMode,
        thread.runtimeMode,
        authority?.ceiling ?? "full-access",
      ];
      const edit = tool === "edit_project_files";
      if (
        authority?.attemptId === undefined ||
        turn?.attemptId !== authority.attemptId ||
        turn?.startedModes?.interactionMode !== "default" ||
        thread.interactionMode !== "default" ||
        (edit ? modes.includes("approval-required") : modes.some((mode) => mode !== "full-access"))
      ) {
        return yield* new RemoteWorkspaceError({
          reason: edit ? "read_only" : "full_access_required",
        });
      }
      if (
        pin?.project !== project ||
        pin.originFingerprint !== config.originFingerprint ||
        !trustedSubpathsEqual(pin.trustedSubpaths, trustedSubpaths)
      ) {
        return yield* new RemoteWorkspaceError({ reason: "target_changed" });
      }
    }
    return { thread, config, project, trustedSubpaths, stamp };
  });

  const call = Effect.fn("RemoteWorkspace.call")(function* (
    threadId: ThreadId,
    tool: Tool,
    args: JsonObject,
    authority?: Authority,
  ) {
    const { thread, config, project, trustedSubpaths } = yield* resolveAccess(
      threadId,
      tool,
      authority,
    );

    // WebCodex observes by job ID alone. Bind signed IDs to this configured project.
    const jobScope = (jobId: string) =>
      JSON.stringify(["t3-remote-job-v2", config.endpoint, thread.projectId, project, jobId]);
    const handleFor = (id: string) =>
      config.signer.sign(jobScope(id)).pipe(Effect.map((signature) => `${id}.${signature}`));
    let params: JsonObject;
    let job: { id: string; handle: string } | undefined;
    if (tool === "list_jobs") {
      params = { project, ...(args.limit === undefined ? {} : { limit: args.limit }) };
    } else if (tool === "observe_jobs" || tool === "stop_job") {
      const handle = typeof args.job_handle === "string" ? args.job_handle : "";
      const [id, signature] = handle.split(".");
      if (
        id === undefined ||
        !jobIdPattern.test(id) ||
        signature?.length !== 43 ||
        !/^[\w-]+$/.test(signature) ||
        handle !== `${id}.${signature}` ||
        !(yield* config.signer.verify(jobScope(id), signature))
      ) {
        return yield* new RemoteWorkspaceError({ reason: "job" });
      }
      job = { id, handle };
      params =
        tool === "stop_job"
          ? { project, job_id: id, confirm: true }
          : {
              items: [
                {
                  job_id: id,
                  ...(args.after_observation_token === undefined
                    ? {}
                    : { after_observation_token: args.after_observation_token }),
                  ...(args.page === undefined ? {} : { page: args.page }),
                },
              ],
              ...(args.wait_secs === undefined ? {} : { wait_secs: args.wait_secs }),
              ...(args.tail_lines === undefined ? {} : { tail_lines: args.tail_lines }),
            };
    } else {
      const sanitizedArgs = sanitizeToolParams(tool, args, trustedSubpaths);
      if (sanitizedArgs === undefined) {
        return yield* new RemoteWorkspaceError({ reason: "invalid_path" });
      }
      params = { ...sanitizedArgs, project };
    }
    const authorize =
      authority !== undefined
        ? Effect.gen(function* () {
            const checked = yield* resolveAccess(threadId, tool, authority);
            const changed = new RemoteWorkspaceError({ reason: "target_changed" });
            if (
              checked.config.origin !== config.origin ||
              checked.config.token !== config.token ||
              checked.thread.projectId !== thread.projectId ||
              checked.project !== project ||
              !trustedSubpathsEqual(checked.trustedSubpaths, trustedSubpaths) ||
              mutating
            ) {
              return yield* changed;
            }
            // After the live attempt check, verify the binding without another async boundary.
            yield* Effect.try({
              try: () => {
                const binding = fileStampOf(NodeFS.lstatSync(bindingFile, { bigint: true }));
                const pat = fileStampOf(NodeFS.lstatSync(patFile, { bigint: true }));
                let hubConfig: string;
                try {
                  hubConfig = fileStampOf(NodeFS.lstatSync(hubConfigFile, { bigint: true }));
                } catch (error) {
                  if (isMissingFile(error)) {
                    hubConfig = "missing";
                  } else {
                    throw error;
                  }
                }
                return { binding, pat, hubConfig };
              },
              catch: () => changed,
            }).pipe(
              Effect.filterOrFail(
                (stamp) => sameStamp(stamp, checked.stamp),
                () => changed,
              ),
            );
          })
        : undefined;
    const { result, status } = yield* requestTool(config, tool, params, authorize);
    const payload = asObject(result.output);
    if (tool === "project_validate" && payload) {
      const continuation = asObject(payload.continuation);
      const items = asObject(continuation?.arguments)?.items;
      // The REST model projection keeps only the server-generated observation call for a handoff.
      // A successful reply to this project-bound dispatch supplies its scope.
      const jobId =
        payload.execution_state === "pending" &&
        result.success &&
        continuation?.tool === "observe_jobs" &&
        Array.isArray(items) &&
        items.length === 1
          ? asObject(items[0])?.job_id
          : payload.execution_state !== "pending" &&
              payload.project === project &&
              (payload.terminal === false || payload.promoted_to_job === true)
            ? payload.job_id
            : undefined;
      if (
        payload.execution_state === "pending" &&
        (typeof jobId !== "string" ||
          !jobIdPattern.test(jobId) ||
          jobId.includes(config.token) ||
          (payload.project !== undefined && payload.project !== project))
      ) {
        return yield* new RemoteWorkspaceError({ reason: "response", status });
      }
      if (typeof jobId === "string" && jobIdPattern.test(jobId) && !jobId.includes(config.token)) {
        job = { id: jobId, handle: yield* handleFor(jobId) };
      }
    }
    let output: Schema.Json;
    if (tool === "list_jobs" && result.success) {
      if (!Array.isArray(payload?.jobs)) {
        return yield* new RemoteWorkspaceError({ reason: "response", status });
      }
      const translateContext: TranslateContext = {
        token: config.token,
        origin: config.origin,
        mode: "diagnostic",
        ...(trustedSubpaths === undefined ? {} : { trustedSubpaths }),
      };
      const jobs = yield* Effect.forEach(
        validationJobs(payload.jobs, project).filter(({ jobId }) => !jobId.includes(config.token)),
        ({ row, validation, jobId }) =>
          handleFor(jobId).pipe(
            Effect.map((job_handle) => ({
              ...(typeof row.status === "string"
                ? { status: translateOutput(row.status, translateContext) }
                : {}),
              ...(typeof row.created_at === "number" ? { created_at: row.created_at } : {}),
              ...(typeof row.started_at === "number" ? { started_at: row.started_at } : {}),
              ...(typeof row.ended_at === "number" ? { ended_at: row.ended_at } : {}),
              validation: translateOutput(validation, translateContext),
              job_handle,
            })),
          ),
      );
      output = { jobs, truncated: payload.truncated === true };
    } else {
      const diagnosticTool =
        tool === "project_validate" || tool === "observe_jobs" || tool === "stop_job";
      output = translateOutput(result.output, {
        token: config.token,
        origin: config.origin,
        mode: diagnosticTool ? "diagnostic" : "code",
        ...(trustedSubpaths === undefined ? {} : { trustedSubpaths }),
        ...(job === undefined ? {} : { job }),
      });
      if (tool === "project_validate" && job !== undefined) {
        output = { ...asObject(output), job_handle: job.handle };
      }
    }
    return {
      success: result.success,
      output,
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  });

  const listProjectJobs = Effect.fn("RemoteWorkspace.listProjectJobs")(function* ({
    projectId,
    expectedTarget,
  }: RemoteWorkspaceListProjectJobsInput) {
    const { active } = yield* current;
    const project = projectTarget(active, projectId);
    if (active === undefined || project === undefined) {
      return yield* new RemoteWorkspaceRpcError({ reason: "unbound" });
    }
    const unavailable = new RemoteWorkspaceRpcError({ reason: "jobs_unavailable" });
    if (expectedTarget !== undefined && expectedTarget !== project) return yield* unavailable;
    const { result } = yield* requestTool(active, "list_jobs", { project }).pipe(
      Effect.mapError(() => unavailable),
    );
    const payload = asObject(result.output);
    if (!result.success || !Array.isArray(payload?.jobs)) return yield* unavailable;
    const snapshot = yield* current;
    if (
      snapshot.active?.origin !== active.origin ||
      snapshot.active.token !== active.token ||
      projectTarget(snapshot.active, projectId) !== project
    ) {
      return yield* unavailable;
    }
    const safeLabel = (value: Schema.Json | undefined) =>
      typeof value === "string" && jobIdPattern.test(value) && !value.includes(active.token)
        ? value
        : null;
    const timestamp = (value: Schema.Json | undefined) =>
      typeof value === "number" && Number.isSafeInteger(value) ? value : null;
    const jobs = validationJobs(payload.jobs, project).flatMap(({ row, validation, jobId }) => {
      const status = safeLabel(row.status);
      if (jobId.includes(active.token) || status === null) return [];
      return [
        {
          jobId,
          status,
          action: safeLabel(validation.action ?? validation.tool ?? validation.kind),
          createdAt: timestamp(row.created_at),
          startedAt: timestamp(row.started_at),
          endedAt: timestamp(row.ended_at),
        },
      ];
    });
    return { jobs, truncated: payload.truncated === true };
  });

  const resolveFullProxyAccess = Effect.fn("RemoteWorkspace.resolveFullProxyAccess")(function* (
    threadId: ThreadId,
    authority: Authority,
    accessKind: "read" | "edit" | "execute",
  ) {
    const unbound = new RemoteWorkspaceError({ reason: "unbound" });
    const { active: config } = yield* current;
    const isMutating = accessKind !== "read";
    const turn = yield* projections
      .getActiveTurnAuthority(
        threadId,
        authority.providerInstanceId,
        isMutating ? authority.attemptId : undefined,
      )
      .pipe(Effect.mapError(() => unbound));
    const thread = turn.thread;
    const pin = turn.authorizedRemoteWorkspace;
    if (pin === "local-only") return yield* new RemoteWorkspaceError({ reason: "local_only" });
    const project =
      thread?.deletedAt === null ? projectTarget(config, thread.projectId) : undefined;
    const trustedSubpaths =
      thread?.deletedAt === null ? projectTrustedSubpaths(config, thread.projectId) : undefined;
    const mode = thread?.deletedAt === null ? projectMode(config, thread.projectId) : "restricted";
    if (
      !isMutating &&
      turn.attemptId !== undefined &&
      (pin != null || project !== undefined) &&
      (pin?.project !== project ||
        pin?.originFingerprint !== config?.originFingerprint ||
        (pin?.mode ?? "restricted") !== mode ||
        !trustedSubpathsEqual(pin?.trustedSubpaths, trustedSubpaths))
    ) {
      return yield* new RemoteWorkspaceError({ reason: "target_changed" });
    }
    if (
      thread === null ||
      config === undefined ||
      project === undefined ||
      mode !== "full" ||
      thread.providerInstanceId !== authority.providerInstanceId
    ) {
      return yield* unbound;
    }
    if (isMutating) {
      const modes = [
        turn.startedModes?.runtimeMode,
        thread.runtimeMode,
        authority.ceiling ?? "full-access",
      ];
      const edit = accessKind === "edit";
      if (
        authority.attemptId === undefined ||
        turn.attemptId !== authority.attemptId ||
        turn.startedModes?.interactionMode !== "default" ||
        thread.interactionMode !== "default" ||
        (edit ? modes.includes("approval-required") : modes.some((m) => m !== "full-access"))
      ) {
        return yield* new RemoteWorkspaceError({
          reason: edit ? "read_only" : "full_access_required",
        });
      }
      if (
        pin?.project !== project ||
        pin.originFingerprint !== config.originFingerprint ||
        (pin.mode ?? "restricted") !== "full" ||
        !trustedSubpathsEqual(pin.trustedSubpaths, trustedSubpaths)
      ) {
        return yield* new RemoteWorkspaceError({ reason: "target_changed" });
      }
    }
    const capabilities =
      thread?.deletedAt === null
        ? projectCapabilities(config, thread.projectId)
        : DEFAULT_REMOTE_WORKSPACE_CAPABILITIES;
    const privateTerms = Object.hasOwn(config.privateTerms, thread.projectId)
      ? config.privateTerms[thread.projectId]
      : undefined;
    return {
      origin: config.origin,
      token: config.token,
      project,
      bindingId: thread.projectId,
      ...(trustedSubpaths === undefined ? {} : { trustedSubpaths }),
      capabilities,
      ...(privateTerms === undefined ? {} : { privateTerms }),
    };
  });

  const canonicalizeCwdForLookup = (value: string) => {
    const resolved = path.resolve(value);
    return fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  };

  const resolveActiveProjectForCwd = Effect.fn("RemoteWorkspace.resolveActiveProjectForCwd")(
    function* (cwd: string): Effect.fn.Return<ResolvedRemoteProjectForCwd | undefined> {
      if (Option.isNone(projectStore)) return undefined;
      const { active, bindingVerified, status } = yield* current;
      const hasSavedBindings = Object.keys(status.bindings).length > 0;
      if (
        bindingVerified &&
        !hasSavedBindings &&
        (active === undefined || Object.keys(active.projects).length === 0)
      ) {
        return undefined;
      }

      const store = projectStore.value;
      const toResolved = (projectId: ProjectId): ResolvedRemoteProjectForCwd | undefined => {
        if (!bindingVerified) {
          return {
            projectId,
            target: "",
            originFingerprint: "unavailable",
            bindingRevision: computeBindingRevision(projectId, "unavailable", "", "", undefined),
            mode: "restricted",
            unavailableReason: bindingFileIssue,
          };
        }
        const savedTarget = Object.hasOwn(status.bindings, projectId)
          ? status.bindings[projectId]
          : undefined;
        const activeTarget = active === undefined ? undefined : projectTarget(active, projectId);
        const target = activeTarget ?? savedTarget;
        if (target === undefined) return undefined;
        if (active === undefined) {
          const savedSubpaths = Object.hasOwn(status.trustedSubpaths ?? {}, projectId)
            ? status.trustedSubpaths?.[projectId]
            : undefined;
          return {
            projectId,
            target,
            originFingerprint: "unavailable",
            bindingRevision: computeBindingRevision(
              projectId,
              status.endpoint ?? "unavailable",
              "",
              target,
              savedSubpaths,
            ),
            mode:
              Object.hasOwn(status.modes ?? {}, projectId) &&
              status.modes?.[projectId] !== undefined
                ? status.modes[projectId]
                : "restricted",
            ...(savedSubpaths !== undefined && savedSubpaths.length > 0
              ? { trustedSubpaths: savedSubpaths }
              : {}),
            unavailableReason:
              status.configIssue ?? "The WebCodex personal access token is missing.",
          };
        }
        const trustedSubpaths = projectTrustedSubpaths(active, projectId);
        const bindingRevision = computeBindingRevision(
          projectId,
          active.origin,
          active.token,
          target,
          trustedSubpaths,
        );
        return {
          projectId,
          target,
          originFingerprint: active.originFingerprint,
          bindingRevision,
          mode: projectMode(active, projectId),
          ...(trustedSubpaths === undefined ? {} : { trustedSubpaths }),
        };
      };

      const direct = yield* store
        .findActiveByWorkspaceRoot(cwd)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(direct)) {
        const resolved = toResolved(direct.value.projectId);
        if (resolved !== undefined) return resolved;
      }

      const canonicalInput = yield* canonicalizeCwdForLookup(cwd);
      if (canonicalInput !== cwd) {
        const byCanonical = yield* store
          .findActiveByWorkspaceRoot(canonicalInput)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(byCanonical)) {
          const resolved = toResolved(byCanonical.value.projectId);
          if (resolved !== undefined) return resolved;
        }
      }

      const shells = yield* store.listShells().pipe(Effect.orElseSucceed(() => []));
      for (const shell of shells) {
        const resolved = toResolved(shell.id);
        if (resolved === undefined) continue;
        const canonicalRoot = yield* canonicalizeCwdForLookup(shell.workspaceRoot);
        if (canonicalRoot === canonicalInput) {
          return resolved;
        }
      }

      // Thread review and VCS callers may pass a thread's worktreePath rather than the project root.
      const worktrees = yield* projections
        .getThreadWorktreePaths({ includeArchived: true })
        .pipe(Effect.orElseSucceed(() => []));
      for (const entry of worktrees) {
        if (
          entry.worktreePath !== cwd &&
          (yield* canonicalizeCwdForLookup(entry.worktreePath)) !== canonicalInput
        ) {
          continue;
        }
        const thread = yield* projections
          .findThread(entry.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (thread !== null) {
          const resolved = toResolved(thread.projectId);
          if (resolved !== undefined) {
            return resolved;
          }
        }
      }
      return undefined;
    },
  );

  const callReadOnlyForProject = Effect.fn("RemoteWorkspace.callReadOnlyForProject")(function* (
    projectId: ProjectId,
    tool: ProjectReadOnlyTool,
    args: JsonObject,
  ): Effect.fn.Return<ToolResult, RemoteWorkspaceError> {
    const { active } = yield* current;
    const project = projectTarget(active, projectId);
    if (active === undefined || project === undefined) {
      return yield* new RemoteWorkspaceError({ reason: "unbound" });
    }
    const trustedSubpaths = projectTrustedSubpaths(active, projectId);
    const sanitized = sanitizeProjectReadOnlyParams(tool, args, trustedSubpaths);
    if (sanitized === undefined) {
      return yield* new RemoteWorkspaceError({ reason: "invalid_path" });
    }
    const { result } = yield* requestTool(active, tool, {
      ...sanitized,
      project,
    });
    const snapshot = yield* current;
    const currentTrusted =
      snapshot.active === undefined
        ? undefined
        : projectTrustedSubpaths(snapshot.active, projectId);
    const currentTrustedSorted = [...(currentTrusted ?? [])].toSorted();
    const expectedTrustedSorted = [...(trustedSubpaths ?? [])].toSorted();
    const trustedSubpathsChanged =
      currentTrustedSorted.length !== expectedTrustedSorted.length ||
      currentTrustedSorted.some((entry, index) => entry !== expectedTrustedSorted[index]);
    if (
      snapshot.active?.origin !== active.origin ||
      snapshot.active.token !== active.token ||
      projectTarget(snapshot.active, projectId) !== project ||
      trustedSubpathsChanged
    ) {
      return yield* new RemoteWorkspaceError({ reason: "target_changed" });
    }
    const output = translateOutput(result.output, {
      token: active.token,
      origin: active.origin,
      mode: "code",
      ...(trustedSubpaths === undefined ? {} : { trustedSubpaths }),
    });
    return {
      success: result.success,
      output,
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  });

  return RemoteWorkspace.of({
    getStatus,
    configure,
    setProjectBinding,
    listProjectJobs,
    resolveActiveProjectForCwd,
    callReadOnlyForProject,
    getActiveConnection: Effect.fn("RemoteWorkspace.getActiveConnection")(function* () {
      const { active } = yield* current;
      return active === undefined
        ? undefined
        : {
            origin: active.origin,
            token: active.token,
            originFingerprint: active.originFingerprint,
          };
    }),
    bindingStateForProject: Effect.fn("RemoteWorkspace.bindingStateForProject")(
      function* (projectId): Effect.fn.Return<ProjectBindingState> {
        const { active, bindingVerified, status } = yield* current;
        if (!bindingVerified) {
          return { status: "unavailable", project: undefined, reason: bindingFileIssue };
        }
        const project = Object.hasOwn(status.bindings, projectId)
          ? status.bindings[projectId]
          : undefined;
        if (project === undefined) return { status: "unbound" };
        if (active === undefined) {
          return {
            status: "unavailable",
            project,
            reason: status.configIssue ?? "The WebCodex personal access token is missing.",
          };
        }
        const subpaths = Object.hasOwn(status.trustedSubpaths ?? {}, projectId)
          ? status.trustedSubpaths?.[projectId]
          : undefined;
        const mode = projectMode(active, projectId);
        const capabilities = projectCapabilities(active, projectId);
        return {
          status: "active",
          target: {
            project,
            originFingerprint: active.originFingerprint,
            mode,
            capabilities,
            ...(subpaths && subpaths.length > 0 ? { trustedSubpaths: subpaths } : {}),
          },
        };
      },
    ),
    isThreadBound: Effect.fn("RemoteWorkspace.isThreadBound")((threadId, providerInstanceId) =>
      resolveAccess(
        threadId,
        "read_files",
        providerInstanceId === undefined ? undefined : { providerInstanceId },
      ).pipe(Effect.isSuccess),
    ),
    isThreadRestrictedBound: Effect.fn("RemoteWorkspace.isThreadRestrictedBound")(
      (threadId, providerInstanceId) =>
        resolveAccess(
          threadId,
          "read_files",
          providerInstanceId === undefined ? undefined : { providerInstanceId },
        ).pipe(
          Effect.map(
            ({ config, thread }) => projectMode(config, thread.projectId) === "restricted",
          ),
          Effect.orElseSucceed(() => false),
        ),
    ),
    isThreadFullBound: Effect.fn("RemoteWorkspace.isThreadFullBound")(
      (threadId, providerInstanceId) =>
        resolveAccess(
          threadId,
          "read_files",
          providerInstanceId === undefined ? undefined : { providerInstanceId },
        ).pipe(
          Effect.map(({ config, thread }) => projectMode(config, thread.projectId) === "full"),
          Effect.orElseSucceed(() => false),
        ),
    ),
    checkMutationAccess: Effect.fn("RemoteWorkspace.checkMutationAccess")(
      (threadId, tool, authority) => resolveAccess(threadId, tool, authority).pipe(Effect.asVoid),
    ),
    resolveFullProxyAccess,
    call,
  });
});

export const layer = Layer.effect(RemoteWorkspace, make);
