import { isObject as isRecord } from "effect/Predicate";
import {
  normalizeRemoteWorkspaceCapabilities,
  type RemoteWorkspaceCapabilities,
} from "@t3tools/contracts";

const CONTROL_OR_SCHEME_OR_BACKSLASH = /[\p{Cc}\\:]/u;
const REPO_WIDE_TOOLS_BLOCKED_WITH_TRUSTED_SUBPATHS = new Set<string>([
  "get_git_status",
  "work_on_project",
]);
// Tools whose optional path/cwd defaults to the repo root when omitted; under trustedSubpaths they
// must be scoped to a trusted subpath (auto-defaulted when only one exists, or explicitly required).
const TRUSTED_SUBPATH_DEFAULT_FIELD_BY_TOOL = new Map<string, "path" | "cwd">([
  ["read_project_overview", "path"],
  ["list_project_files", "path"],
  ["project_validate", "cwd"],
  ["project_build", "cwd"],
  ["run_process", "cwd"],
  ["run_shell", "cwd"],
  ["persistent_shell", "cwd"],
]);

const BLOCKED_ADMIN_TOOL_PATTERN =
  /^(?:register_project|unregister_project|remove_project|delete_project|create_project|update_project|list_projects|list_runners|ops_.*|admin_.*|pairing_.*|create_pairing.*|revoke_.*|create_token|delete_token|list_tokens|create_user|delete_user|manage_users|runner_tokens.*)$/i;

const READ_ONLY_TOOL_PATTERN =
  /^(?:read_|get_|list_|search_|find_|grep_|glob_|stat_|cat_|head_|tail_|view_|inspect_|review_|diff$|git_status|git_diff|git_log|git_show|git_branch$|observe_|wait_for_job_terminal$|job_status|project_info|list_files|file_tree|tree$|load_skill)/i;

export const RUNNER_CLIENT_ID_TOOL_PATTERN =
  /^(?:observe_computer|control_computer|save_computer_snapshot|observe_browser|control_browser|plugin_tool|get_runtime_status)$/i;

const FILE_EDIT_TOOL_PATTERN =
  /^(?:edit_|write_|create_file|patch_|apply_patch|apply_diff|replace_|rename_|move_|delete_file|mkdir|update_file|insert_|append_file)/i;

export type ProxyAccessKind = "read" | "edit" | "execute";

const COMPUTER_TOOL_PATTERN = /^(?:observe_computer|control_computer|save_computer_snapshot)$/i;
const BROWSER_TOOL_PATTERN = /^(?:observe_browser|control_browser)$/i;
const PLUGIN_TOOL_PATTERN = /^plugin_tool$/i;
const LOCAL_MCP_TOOL_PATTERN = /^mcp_tool$/i;

type ExtendedCapabilityKey = keyof RemoteWorkspaceCapabilities;

const requiredExtendedCapabilityForTool = (toolName: string): ExtendedCapabilityKey | undefined => {
  const trimmed = toolName.trim();
  if (COMPUTER_TOOL_PATTERN.test(trimmed)) return "computerUse";
  if (BROWSER_TOOL_PATTERN.test(trimmed)) return "browser";
  if (PLUGIN_TOOL_PATTERN.test(trimmed)) return "plugins";
  if (LOCAL_MCP_TOOL_PATTERN.test(trimmed)) return "localMcp";
  return undefined;
};

const disabledCapabilityMessage = (capability: ExtendedCapabilityKey): string => {
  switch (capability) {
    case "computerUse":
      return 'Computer Use is disabled for this WebCodex project. Enable "Computer Use" in Project Settings → WebCodex remote workspace.';
    case "browser":
      return 'Browser automation is disabled for this WebCodex project. Enable "Browser automation" in Project Settings → WebCodex remote workspace.';
    case "plugins":
      return 'WebCodex Plugins are disabled for this project. Enable "Plugins" in Project Settings → WebCodex remote workspace.';
    case "localMcp":
      return 'Runner Local MCP is disabled for this project. Enable "Local MCP" in Project Settings → WebCodex remote workspace.';
  }
};

export const isBlockedAdminTool = (toolName: string): boolean =>
  BLOCKED_ADMIN_TOOL_PATTERN.test(toolName.trim());

const normalizeProxyRelativePath = (raw: string, allowDot: boolean): string | undefined => {
  let trimmed = raw.trim();
  if (trimmed.length > 1 && trimmed.endsWith("/")) {
    trimmed = trimmed.slice(0, -1);
  }
  if (
    trimmed.length === 0 ||
    trimmed.length > 1024 ||
    CONTROL_OR_SCHEME_OR_BACKSLASH.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~")
  ) {
    return undefined;
  }
  if (trimmed === ".") {
    return allowDot ? "." : undefined;
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return undefined;
  }
  return trimmed;
};

export const isWithinTrusted = (
  relPath: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  allowDot: boolean,
): boolean => {
  if (trustedSubpaths === undefined || trustedSubpaths.length === 0) {
    return relPath === "." ? allowDot : true;
  }
  if (relPath === ".") return false;
  return trustedSubpaths.some((sub) => relPath === sub || relPath.startsWith(`${sub}/`));
};

export const validatePathValue = (
  key: string,
  value: unknown,
  trustedSubpaths: ReadonlyArray<string> | undefined,
  enforceEditGitProtection: boolean,
): string | undefined => {
  const hasTrusted = trustedSubpaths !== undefined && trustedSubpaths.length > 0;
  const allowDot =
    !hasTrusted &&
    (key === "cwd" ||
      key === "workdir" ||
      key === "working_directory" ||
      key === "dir" ||
      key === "directory" ||
      key === "path");

  const checkSingle = (entry: unknown): string | undefined => {
    if (typeof entry !== "string") return undefined;
    const trimmed = entry.trim();
    if (trimmed.length === 0) return undefined;
    if (key === "include_globs") {
      if (
        CONTROL_OR_SCHEME_OR_BACKSLASH.test(trimmed) ||
        trimmed.startsWith("/") ||
        trimmed.startsWith("~") ||
        trimmed
          .split("/")
          .some((segment) => segment === ".." || /(^|[,{])\.\.(?=$|[,}])/.test(segment))
      ) {
        return `Invalid glob outside bound project: "${trimmed}"`;
      }
      if (hasTrusted && !isWithinTrusted(trimmed, trustedSubpaths, false)) {
        const firstSegment = trimmed.split("/")[0] ?? "";
        if (!/[*?[{]/.test(firstSegment)) {
          return `Glob "${trimmed}" is outside trusted subpaths.`;
        }
      }
      return undefined;
    }
    const normalized = normalizeProxyRelativePath(trimmed, allowDot);
    if (normalized === undefined) {
      return `Path "${trimmed}" escapes the bound project root.`;
    }
    if (!isWithinTrusted(normalized, trustedSubpaths, allowDot)) {
      return `Path "${trimmed}" is outside trusted subpaths.`;
    }
    if (enforceEditGitProtection && normalized.split("/").includes(".git")) {
      return `Direct edits to ".git" are not permitted.`;
    }
    return undefined;
  };

  if (Array.isArray(value)) {
    for (const item of value) {
      const error = checkSingle(item);
      if (error !== undefined) return error;
    }
    return undefined;
  }
  return checkSingle(value);
};

export const classifyToolAccess = (
  toolName: string,
  meta: { readonly readOnlyHint: boolean } | undefined,
): ProxyAccessKind => {
  // Keep file-edit tools pinned to "edit" regardless of upstream readOnlyHint metadata
  // so .git protection and apply_patch path checks always run.
  if (FILE_EDIT_TOOL_PATTERN.test(toolName)) return "edit";
  if (meta?.readOnlyHint === true) return "read";
  if (READ_ONLY_TOOL_PATTERN.test(toolName)) return "read";
  return "execute";
};

export const toolBlockedByTrustedSubpaths = (
  name: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
): boolean =>
  trustedSubpaths !== undefined &&
  trustedSubpaths.length > 0 &&
  REPO_WIDE_TOOLS_BLOCKED_WITH_TRUSTED_SUBPATHS.has(name.toLowerCase());

export const toolCapabilityError = (
  toolName: string,
  effectiveToolName: string,
  capabilities: RemoteWorkspaceCapabilities | undefined,
): string | undefined => {
  const required =
    requiredExtendedCapabilityForTool(toolName) ??
    requiredExtendedCapabilityForTool(effectiveToolName);
  return required !== undefined && !normalizeRemoteWorkspaceCapabilities(capabilities)[required]
    ? disabledCapabilityMessage(required)
    : undefined;
};

export const trustedSubpathDefault = (
  args: Record<string, unknown>,
  toolName: string,
  trustedSubpaths: ReadonlyArray<string> | undefined,
):
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly error: string } => {
  if (trustedSubpaths === undefined || trustedSubpaths.length === 0) return { ok: true, args };
  const field = TRUSTED_SUBPATH_DEFAULT_FIELD_BY_TOOL.get(toolName.toLowerCase());
  if (field === undefined) return { ok: true, args };
  const value = args[field];
  if (typeof value === "string" && value.trim().length > 0) return { ok: true, args };
  if (trustedSubpaths.length === 1) {
    return { ok: true, args: { ...args, [field]: trustedSubpaths[0] } };
  }
  return {
    ok: false,
    error: `Tool "${toolName}" requires an explicit "${field}" within trusted subpaths.`,
  };
};

export const validateToolCall = (
  toolName: string,
  args: Record<string, unknown>,
):
  | { readonly ok: true; readonly effectiveToolName: string }
  | { readonly ok: false; readonly error: string } => {
  const wrapped = toolName === "call_runtime_tool";
  const runtimeToolName = wrapped
    ? [args.tool, args.name, args.tool_name]
        .find((candidate): candidate is string => typeof candidate === "string")
        ?.trim()
    : undefined;
  const effectiveToolName = runtimeToolName || toolName;
  if (isBlockedAdminTool(toolName) || isBlockedAdminTool(effectiveToolName)) {
    return {
      ok: false,
      error: `Tool "${effectiveToolName}" is blocked by workspace isolation.`,
    };
  }
  if (wrapped && args.arguments !== undefined && !isRecord(args.arguments)) {
    return { ok: false, error: 'call_runtime_tool "arguments" must be a JSON object.' };
  }
  if (
    Object.hasOwn(args, "_wc") ||
    (wrapped && isRecord(args.arguments) && Object.hasOwn(args.arguments, "_wc"))
  ) {
    return {
      ok: false,
      error: 'The "_wc" control sidecar is not supported through the remote workspace proxy.',
    };
  }
  return { ok: true, effectiveToolName };
};
