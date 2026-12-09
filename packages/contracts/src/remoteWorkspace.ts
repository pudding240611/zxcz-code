import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";

const TRUSTED_SUBPATH_CONTROL = /[\p{Cc}\\:]/u;

function normalizeTrustedSubpath(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    TRUSTED_SUBPATH_CONTROL.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.startsWith("~")
  ) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return trimmed;
}

export function canonicalizeTrustedSubpaths(entries: ReadonlyArray<string>): string[] | null {
  const normalized: string[] = [];
  for (const entry of entries) {
    const next = normalizeTrustedSubpath(entry);
    if (next === null) return null;
    normalized.push(next);
  }
  normalized.sort();
  const result: string[] = [];
  for (const item of normalized) {
    if (result.some((prefix) => item === prefix || item.startsWith(`${prefix}/`))) {
      continue;
    }
    result.push(item);
  }
  return result;
}

export function trustedSubpathsEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export const RemoteWorkspaceTrustedSubpath = Schema.String.check(
  Schema.makeFilter((value) => normalizeTrustedSubpath(value) === value, {
    expected: "a relative path inside the bound project without '..' or leading '/'",
  }),
);

export const RemoteWorkspaceTarget = Schema.String.check(
  Schema.isPattern(/^agent:[\w.-]+:[\w.-]+$/),
);

export const RemoteWorkspaceMode = Schema.Literals(["full", "restricted"]);
export type RemoteWorkspaceMode = typeof RemoteWorkspaceMode.Type;

export const RemoteWorkspaceCapabilities = Schema.Struct({
  computerUse: Schema.Boolean,
  browser: Schema.Boolean,
  plugins: Schema.Boolean,
  localMcp: Schema.Boolean,
});
export type RemoteWorkspaceCapabilities = typeof RemoteWorkspaceCapabilities.Type;

export const DEFAULT_REMOTE_WORKSPACE_CAPABILITIES: RemoteWorkspaceCapabilities = {
  computerUse: false,
  browser: false,
  plugins: false,
  localMcp: false,
};

export function normalizeRemoteWorkspaceCapabilities(
  value?: Partial<RemoteWorkspaceCapabilities> | null,
): RemoteWorkspaceCapabilities {
  return {
    computerUse: value?.computerUse === true,
    browser: value?.browser === true,
    plugins: value?.plugins === true,
    localMcp: value?.localMcp === true,
  };
}

export function remoteWorkspaceCapabilitiesEqual(
  left: RemoteWorkspaceCapabilities | undefined,
  right: RemoteWorkspaceCapabilities | undefined,
): boolean {
  const a = normalizeRemoteWorkspaceCapabilities(left);
  const b = normalizeRemoteWorkspaceCapabilities(right);
  return (
    a.computerUse === b.computerUse &&
    a.browser === b.browser &&
    a.plugins === b.plugins &&
    a.localMcp === b.localMcp
  );
}

export const REMOTE_WORKSPACE_PRIVATE_TERMS_MAX_LENGTH = 4096;

export const RemoteWorkspacePrivateTerms = Schema.Array(Schema.String).check(
  Schema.makeFilter(
    (terms) => terms.join("\n").length <= REMOTE_WORKSPACE_PRIVATE_TERMS_MAX_LENGTH,
    {
      expected: "private terms totaling at most 4096 characters",
    },
  ),
);

export const normalizeRemoteWorkspacePrivateTerms = (terms: ReadonlyArray<string>): string[] => [
  ...new Set(terms.map((term) => term.trim()).filter(Boolean)),
];

export const RemoteWorkspaceStatus = Schema.Struct({
  configured: Schema.Boolean,
  endpoint: Schema.NullOr(Schema.String),
  patConfigured: Schema.Boolean,
  configIssue: Schema.NullOr(Schema.String),
  bindings: Schema.Record(ProjectId, RemoteWorkspaceTarget),
  trustedSubpaths: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.Array(RemoteWorkspaceTrustedSubpath)),
  ),
  modes: Schema.optionalKey(Schema.Record(ProjectId, RemoteWorkspaceMode)),
  capabilities: Schema.optionalKey(Schema.Record(ProjectId, RemoteWorkspaceCapabilities)),
  privateTerms: Schema.optionalKey(Schema.Record(ProjectId, RemoteWorkspacePrivateTerms)),
});
export type RemoteWorkspaceStatus = typeof RemoteWorkspaceStatus.Type;

export const RemoteWorkspaceConfigureInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("update"),
    endpoint: Schema.optionalKey(Schema.String),
    expectedOrigin: Schema.optionalKey(Schema.NullOr(Schema.String)),
    pat: Schema.optionalKey(Schema.NullOr(Schema.RedactedFromValue(Schema.String))),
  }),
  Schema.Struct({ action: Schema.Literal("revoke") }),
]);
export type RemoteWorkspaceConfigureInput = typeof RemoteWorkspaceConfigureInput.Type;

export const RemoteWorkspaceSetProjectBindingInput = Schema.Struct({
  projectId: ProjectId,
  target: Schema.NullOr(RemoteWorkspaceTarget),
  expectedOrigin: Schema.optionalKey(Schema.NullOr(Schema.String)),
  trustedSubpaths: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  mode: Schema.optionalKey(RemoteWorkspaceMode),
  capabilities: Schema.optionalKey(RemoteWorkspaceCapabilities),
  privateTerms: Schema.optionalKey(RemoteWorkspacePrivateTerms),
});
export type RemoteWorkspaceSetProjectBindingInput =
  typeof RemoteWorkspaceSetProjectBindingInput.Type;

export const RemoteWorkspaceListProjectJobsInput = Schema.Struct({
  projectId: ProjectId,
  expectedTarget: Schema.optionalKey(RemoteWorkspaceTarget),
});
export type RemoteWorkspaceListProjectJobsInput = typeof RemoteWorkspaceListProjectJobsInput.Type;

export const RemoteWorkspaceProjectJobs = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      jobId: Schema.String,
      status: Schema.String,
      action: Schema.NullOr(Schema.String),
      createdAt: Schema.NullOr(Schema.Int),
      startedAt: Schema.NullOr(Schema.Int),
      endedAt: Schema.NullOr(Schema.Int),
    }),
  ),
  truncated: Schema.Boolean,
});
export type RemoteWorkspaceProjectJobs = typeof RemoteWorkspaceProjectJobs.Type;

export class RemoteWorkspaceRpcError extends Schema.TaggedError<
  RemoteWorkspaceRpcError,
  { readonly brand: unique symbol }
>()("RemoteWorkspaceRpcError", {
  reason: Schema.Literals([
    "invalid_endpoint",
    "invalid_pat",
    "invalid_target",
    "invalid_trusted_path",
    "endpoint_required",
    "origin_conflict",
    "binding_file",
    "pat_file",
    "unbound",
    "jobs_unavailable",
  ]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid_endpoint":
        return "Enter an HTTPS origin or a loopback HTTP origin.";
      case "invalid_pat":
        return "Enter a valid WebCodex personal access token.";
      case "invalid_target":
        return "Enter a WebCodex target in the form agent:<runner>:<project>.";
      case "invalid_trusted_path":
        return "Enter relative subdirectories inside the bound project, without '..' or leading '/'.";
      case "endpoint_required":
        return "Configure the WebCodex endpoint first.";
      case "origin_conflict":
        return "The WebCodex origin changed. Review the current endpoint and try again.";
      case "binding_file":
        return "The WebCodex binding file could not be saved safely.";
      case "pat_file":
        return "The WebCodex personal access token could not be saved or removed safely.";
      case "unbound":
        return "This project has no active WebCodex binding.";
      case "jobs_unavailable":
        return "WebCodex could not list validation jobs for this project.";
    }
  }
}

export const WebCodexHubState = Schema.Literals([
  "not_installed",
  "stopped",
  "starting",
  "running",
  "stopping",
  "error",
]);
export type WebCodexHubState = typeof WebCodexHubState.Type;

export const WebCodexHubStatus = Schema.Struct({
  state: WebCodexHubState,
  enabled: Schema.Boolean,
  useManagedHub: Schema.Boolean,
  installed: Schema.Boolean,
  installedVersion: Schema.NullOr(Schema.String),
  latestVersion: Schema.NullOr(Schema.String),
  binaryPath: Schema.NullOr(Schema.String),
  listenHost: Schema.String,
  port: Schema.Int,
  listenAddress: Schema.String,
  loopbackEndpoint: Schema.String,
  runnerEndpoint: Schema.String,
  runnerAdvertiseUrl: Schema.NullOr(Schema.String),
  username: Schema.String,
  pid: Schema.NullOr(Schema.Int),
  startedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  recentLogs: Schema.Array(Schema.String),
  patProvisioned: Schema.Boolean,
});
export type WebCodexHubStatus = typeof WebCodexHubStatus.Type;

export const WebCodexHubConfigureInput = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  useManagedHub: Schema.optionalKey(Schema.Boolean),
  listenHost: Schema.optionalKey(Schema.String),
  port: Schema.optionalKey(Schema.Int),
  runnerAdvertiseUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  username: Schema.optionalKey(Schema.String),
});
export type WebCodexHubConfigureInput = typeof WebCodexHubConfigureInput.Type;

export const WebCodexHubInstallInput = Schema.Struct({
  version: Schema.optionalKey(Schema.String),
});
export type WebCodexHubInstallInput = typeof WebCodexHubInstallInput.Type;

export const WebCodexHubCreatePairingCodeInput = Schema.Struct({
  username: Schema.optionalKey(Schema.String),
  ttlSecs: Schema.optionalKey(Schema.Int),
});
export type WebCodexHubCreatePairingCodeInput = typeof WebCodexHubCreatePairingCodeInput.Type;

export const WebCodexPairingResult = Schema.Struct({
  pairingCode: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  ttlSecs: Schema.Int,
  username: Schema.String,
  runnerEndpoint: Schema.String,
  macCommand: Schema.String,
  linuxCommand: Schema.String,
});
export type WebCodexPairingResult = typeof WebCodexPairingResult.Type;

export const WebCodexRunnerProjectInfo = Schema.Struct({
  target: RemoteWorkspaceTarget,
  runnerId: Schema.String,
  projectId: Schema.String,
  name: Schema.String,
  online: Schema.Boolean,
});
export type WebCodexRunnerProjectInfo = typeof WebCodexRunnerProjectInfo.Type;

export const WebCodexRunnerInfo = Schema.Struct({
  runnerId: Schema.String,
  online: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  platform: Schema.NullOr(Schema.String),
  lastSeenAt: Schema.NullOr(Schema.String),
  projects: Schema.Array(WebCodexRunnerProjectInfo),
});
export type WebCodexRunnerInfo = typeof WebCodexRunnerInfo.Type;

export const WebCodexRunnersAndProjects = Schema.Struct({
  runners: Schema.Array(WebCodexRunnerInfo),
  projects: Schema.Array(WebCodexRunnerProjectInfo),
});
export type WebCodexRunnersAndProjects = typeof WebCodexRunnersAndProjects.Type;

export const WebCodexHubRevokeRunnerInput = Schema.Struct({
  runnerId: Schema.String,
});
export type WebCodexHubRevokeRunnerInput = typeof WebCodexHubRevokeRunnerInput.Type;

export const WebCodexHubRevokeRunnerResult = Schema.Struct({
  revokedCount: Schema.Int,
});
export type WebCodexHubRevokeRunnerResult = typeof WebCodexHubRevokeRunnerResult.Type;

export class WebCodexHubRpcError extends Schema.TaggedError<
  WebCodexHubRpcError,
  { readonly brand: unique symbol }
>()("WebCodexHubRpcError", {
  reason: Schema.Literals([
    "not_installed",
    "install_failed",
    "init_failed",
    "start_failed",
    "not_running",
    "pairing_failed",
    "ops_failed",
    "revoke_failed",
    "invalid_config",
    "pat_provision_failed",
    "unsupported_platform",
  ]),
  detail: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    const suffix = this.detail ? `: ${this.detail}` : "";
    switch (this.reason) {
      case "not_installed":
        return `WebCodex binaries are not installed yet${suffix}`;
      case "install_failed":
        return `Failed to install or upgrade WebCodex${suffix}`;
      case "init_failed":
        return `Failed to initialize WebCodex Server${suffix}`;
      case "start_failed":
        return `Failed to start WebCodex Server${suffix}`;
      case "not_running":
        return `WebCodex Server is not running${suffix}`;
      case "pairing_failed":
        return `Failed to create WebCodex pairing code${suffix}`;
      case "ops_failed":
        return `Failed to query WebCodex runners and projects${suffix}`;
      case "revoke_failed":
        return `Failed to revoke WebCodex runner${suffix}`;
      case "invalid_config":
        return `Invalid WebCodex Hub configuration${suffix}`;
      case "pat_provision_failed":
        return `Failed to provision internal WebCodex access token${suffix}`;
      case "unsupported_platform":
        return `This platform is not supported by upstream WebCodex releases${suffix}`;
    }
  }
}
