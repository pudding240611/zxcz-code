// @effect-diagnostics nodeBuiltinImport:off - manages long-lived webcodex-server child process and private file modes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import {
  RemoteWorkspaceTarget,
  WebCodexHubRpcError,
  type WebCodexHubConfigureInput,
  type WebCodexHubCreatePairingCodeInput,
  type WebCodexHubInstallInput,
  type WebCodexHubRevokeRunnerInput,
  type WebCodexHubRevokeRunnerResult,
  type WebCodexHubState,
  type WebCodexHubStatus,
  type WebCodexPairingResult,
  type WebCodexRunnerInfo,
  type WebCodexRunnerProjectInfo,
  type WebCodexRunnersAndProjects,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseChecksums } from "@t3tools/shared/cliRelease";
import { WEBCODEX_PAIR_TOKEN_RE, WEBCODEX_PAT_TOKEN_RE } from "@t3tools/shared/secretScrubber";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

class HubSubprocessError extends Schema.TaggedError<
  HubSubprocessError,
  { readonly brand: unique symbol }
>()("HubSubprocessError", {
  message: Schema.String,
}) {}

const isWebCodexHubRpcError = Schema.is(WebCodexHubRpcError);

import { ServerConfig } from "../config.ts";
import { directRequestInitForOrigin } from "../outboundHttp.ts";
import * as RemoteWorkspace from "./RemoteWorkspace.ts";

const WEBCODEX_GITHUB_REPO = "yyjeqhc/webcodex";
const DEFAULT_HUB_PORT = 18420;
const DEFAULT_LISTEN_HOST = "127.0.0.1";
const DEFAULT_USERNAME = "t3code";
const DEFAULT_PAIRING_TTL_SECS = 600;
const BASELINE_PAT_SCOPES = [
  "runtime:read",
  "runner:manage",
  "session:collaborate",
  "project:read",
  "project:write",
  "job:run",
] as const;

const MANAGED_PAT_SCOPES = [
  ...BASELINE_PAT_SCOPES,
  "memory:read",
  "memory:manage",
  "job:detach",
  "browser:read",
  "browser:control",
  "browser:launch",
  "computer:read",
  "computer:control",
  "computer:launch",
  "computer:display_read",
  "computer:pointer_control",
  "computer:clipboard_read",
  "computer:clipboard_write",
  "plugin:inspect",
  "plugin:invoke",
  "plugin:manage",
  "mcp:local",
] as const;
const MANAGED_PAT_SCOPES_SIGNATURE = MANAGED_PAT_SCOPES.join(",");
const MAX_RECENT_LOGS = 100;
const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 200;
const STOP_GRACE_MS = 5_000;
const HEALTHY_RESET_MS = 60_000;
const BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

const VALID_LISTEN_HOST = /^[a-zA-Z0-9._:[\]-]{1,128}$/;
const VALID_USERNAME = /^[a-zA-Z0-9._-]{1,64}$/;
const VALID_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const VALID_RUNNER_ID = /^[\w.-]{1,128}$/;
const isRemoteTarget = Schema.is(RemoteWorkspaceTarget);

const PersistedHubConfig = Schema.Struct({
  enabled: Schema.Boolean,
  useManagedHub: Schema.Boolean,
  listenHost: Schema.String,
  port: Schema.Int,
  runnerAdvertiseUrl: Schema.NullOr(Schema.String),
  username: Schema.String,
  patScopesSignature: Schema.optional(Schema.String),
  managedPatTokenId: Schema.optional(Schema.String),
});
type PersistedHubConfig = typeof PersistedHubConfig.Type;

const InstalledMetadata = Schema.Struct({
  version: Schema.String,
  installedAt: Schema.String,
  platformKey: Schema.String,
});
type InstalledMetadata = typeof InstalledMetadata.Type;

const HubPidRecord = Schema.Struct({
  pid: Schema.Int,
  cwd: Schema.String,
  exe: Schema.String,
  startedAt: Schema.String,
  procStartTime: Schema.optional(Schema.String),
});
const decodeHubPidRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(HubPidRecord));
const encodeHubPidRecord = Schema.encodeEffect(Schema.fromJsonString(HubPidRecord));

const decodeHubConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(PersistedHubConfig));
const encodeHubConfig = Schema.encodeEffect(Schema.fromJsonString(PersistedHubConfig));
const decodeInstalledMeta = Schema.decodeUnknownEffect(Schema.fromJsonString(InstalledMetadata));
const encodeInstalledMeta = Schema.encodeEffect(Schema.fromJsonString(InstalledMetadata));

const GitHubReleasePayload = Schema.Struct({
  tag_name: Schema.String,
  assets: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      browser_download_url: Schema.String,
    }),
  ),
});
const decodeGitHubRelease = Schema.decodeUnknownEffect(GitHubReleasePayload);

const DEFAULT_HUB_CONFIG: PersistedHubConfig = {
  enabled: false,
  useManagedHub: false,
  listenHost: DEFAULT_LISTEN_HOST,
  port: DEFAULT_HUB_PORT,
  runnerAdvertiseUrl: null,
  username: DEFAULT_USERNAME,
};

export interface WebCodexHubOptions {
  readonly releasesApiBaseUrl?: string | undefined;
  readonly readyTimeoutMs?: number | undefined;
  readonly readyPollMs?: number | undefined;
  readonly stopGraceMs?: number | undefined;
  readonly autoStartOnBoot?: boolean | undefined;
  readonly healthyResetMs?: number | undefined;
  readonly backoffStepsMs?: ReadonlyArray<number> | undefined;
}

export class WebCodexHub extends Context.Service<
  WebCodexHub,
  {
    readonly getStatus: () => Effect.Effect<WebCodexHubStatus>;
    readonly configure: (
      input: WebCodexHubConfigureInput,
    ) => Effect.Effect<WebCodexHubStatus, WebCodexHubRpcError>;
    readonly start: () => Effect.Effect<WebCodexHubStatus, WebCodexHubRpcError>;
    readonly stop: () => Effect.Effect<WebCodexHubStatus, WebCodexHubRpcError>;
    readonly restart: () => Effect.Effect<WebCodexHubStatus, WebCodexHubRpcError>;
    readonly installOrUpgrade: (
      input?: WebCodexHubInstallInput,
    ) => Effect.Effect<WebCodexHubStatus, WebCodexHubRpcError>;
    readonly createPairingCode: (
      input?: WebCodexHubCreatePairingCodeInput,
    ) => Effect.Effect<WebCodexPairingResult, WebCodexHubRpcError>;
    readonly listRunnersAndProjects: () => Effect.Effect<
      WebCodexRunnersAndProjects,
      WebCodexHubRpcError
    >;
    readonly revokeRunner: (
      input: WebCodexHubRevokeRunnerInput,
    ) => Effect.Effect<WebCodexHubRevokeRunnerResult, WebCodexHubRpcError>;
  }
>()("t3/workspace/WebCodexHub") {}

export function webCodexPlatformKey(platform: NodeJS.Platform, arch: string): string | undefined {
  const key = `${platform}-${arch}`;
  switch (key) {
    case "darwin-arm64":
    case "darwin-x64":
    case "linux-arm64":
    case "linux-x64":
    case "win32-arm64":
    case "win32-x64":
      return key;
    default:
      return undefined;
  }
}

function redactLogLine(line: string): string {
  return line
    .replace(/\b(?:wc_pat|wc_pair|wc_agent)_[A-Za-z0-9._-]+\b/g, "[redacted-token]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+\b/gi, "Bearer [redacted-token]")
    .replace(/\bWEBCODEX_TOKEN\s*=\s*\S+/g, "WEBCODEX_TOKEN=[redacted]");
}

function formatHostForAddr(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function internalConnectHost(listenHost: string): string {
  const trimmed = listenHost.trim();
  if (trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]") {
    return "127.0.0.1";
  }
  return formatHostForAddr(trimmed);
}

function detectTailscaleOrLanHost(): string | null {
  try {
    const interfaces = NodeOS.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      for (const entry of entries ?? []) {
        if (
          entry.family === "IPv4" &&
          !entry.internal &&
          /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(entry.address)
        ) {
          return entry.address;
        }
      }
    }
  } catch {
    // Ignore interface lookup failures on restricted environments.
  }
  return null;
}

function resolveRunnerEndpoint(config: PersistedHubConfig): string {
  if (config.runnerAdvertiseUrl && config.runnerAdvertiseUrl.trim().length > 0) {
    return config.runnerAdvertiseUrl.trim().replace(/\/+$/, "");
  }
  const host = config.listenHost.trim();
  if (host === "0.0.0.0" || host === "::" || host === "[::]") {
    const tailscaleIp = detectTailscaleOrLanHost();
    return `http://${tailscaleIp ?? "127.0.0.1"}:${config.port}`;
  }
  return `http://${formatHostForAddr(host)}:${config.port}`;
}

function buildRunnerEnrollCommands(
  runnerEndpoint: string,
  pairingCode: string,
): {
  readonly macCommand: string;
  readonly linuxCommand: string;
} {
  const quotedUrl = JSON.stringify(runnerEndpoint);
  const quotedCode = JSON.stringify(pairingCode);
  return {
    macCommand: [
      "# Install WebCodex CLI on macOS (Node.js 18+ required)",
      "npm install -g @yyjeqhc/webcodex",
      "# Enroll Runner (timezone and host privacy are normalized on the zxcz Code server)",
      `webcodex login ${quotedUrl} --code ${quotedCode} --project /path/to/your/repo`,
      "webcodex runner start",
    ].join("\n"),
    linuxCommand: [
      "# Install WebCodex CLI on Linux VPS (Node.js 18+ required)",
      "npm install -g @yyjeqhc/webcodex",
      "# Enroll Runner (timezone and host privacy are normalized on the zxcz Code server)",
      `webcodex login ${quotedUrl} --code ${quotedCode} --project /path/to/your/repo`,
      "webcodex runner install && webcodex runner start",
    ].join("\n"),
  };
}

function cleanLoopbackEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  delete next.HTTP_PROXY;
  delete next.HTTPS_PROXY;
  delete next.ALL_PROXY;
  delete next.http_proxy;
  delete next.https_proxy;
  delete next.all_proxy;
  next.NO_PROXY = "127.0.0.1,localhost,::1";
  next.no_proxy = "127.0.0.1,localhost,::1";
  return next;
}

function parseEnvValue(envText: string, key: string): string | undefined {
  for (const rawLine of envText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    if (k !== key) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJsonSafe(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some CLI commands print leading diagnostic text before JSON.
    const start = trimmed.indexOf("{");
    const arrStart = trimmed.indexOf("[");
    const first =
      start >= 0 && arrStart >= 0 ? Math.min(start, arrStart) : start >= 0 ? start : arrStart;
    if (first >= 0) {
      try {
        return JSON.parse(trimmed.slice(first));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function parseRunnersAndProjectsPayload(
  runnersPayload: unknown,
  projectsPayload: unknown,
): WebCodexRunnersAndProjects {
  const projectsByTarget = new Map<string, WebCodexRunnerProjectInfo>();
  const runnersById = new Map<
    string,
    {
      runnerId: string;
      online: boolean;
      version: string | null;
      platform: string | null;
      lastSeenAt: string | null;
    }
  >();

  const registerRunner = (entry: Record<string, unknown>) => {
    const idRaw = entry.runner_id ?? entry.client_id ?? entry.agent_id ?? entry.id ?? entry.runner;
    if (typeof idRaw !== "string" || !VALID_RUNNER_ID.test(idRaw)) return;
    const statusStr = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
    const online =
      entry.online === true ||
      entry.connected === true ||
      statusStr === "online" ||
      statusStr === "connected" ||
      statusStr === "ready";
    const version =
      typeof entry.version === "string"
        ? entry.version
        : typeof entry.build_version === "string"
          ? entry.build_version
          : null;
    const platformStr =
      typeof entry.platform === "string"
        ? entry.platform
        : typeof entry.os === "string"
          ? entry.os
          : null;
    const lastSeenAt =
      typeof entry.last_seen_at === "string"
        ? entry.last_seen_at
        : typeof entry.lastSeenAt === "string"
          ? entry.lastSeenAt
          : null;
    runnersById.set(idRaw, {
      runnerId: idRaw,
      online,
      version,
      platform: platformStr,
      lastSeenAt,
    });
  };

  const registerProject = (entry: Record<string, unknown>) => {
    const rawTarget = entry.target ?? entry.project ?? entry.project_id ?? entry.id;
    let target: string | undefined;
    let runnerId: string | undefined;
    let projectId: string | undefined;
    if (typeof rawTarget === "string" && isRemoteTarget(rawTarget)) {
      target = rawTarget;
      const parts = rawTarget.split(":");
      runnerId = parts[1];
      projectId = parts[2];
    } else if (
      typeof entry.runner_id === "string" &&
      typeof (entry.project_id ?? entry.id) === "string"
    ) {
      runnerId = entry.runner_id;
      projectId = String(entry.project_id ?? entry.id);
      const candidate = `agent:${runnerId}:${projectId}`;
      if (isRemoteTarget(candidate)) target = candidate;
    } else if (
      typeof entry.client_id === "string" &&
      typeof (entry.project_id ?? entry.id) === "string"
    ) {
      runnerId = entry.client_id;
      projectId = String(entry.project_id ?? entry.id);
      const candidate = `agent:${runnerId}:${projectId}`;
      if (isRemoteTarget(candidate)) target = candidate;
    }
    if (!target || !runnerId || !projectId) return;
    const runnerOnline = runnersById.get(runnerId)?.online ?? false;
    const statusStr = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
    const online =
      entry.online === true ||
      entry.ready === true ||
      entry.connected === true ||
      statusStr === "online" ||
      statusStr === "ready" ||
      runnerOnline;
    const name =
      typeof entry.name === "string" && entry.name.trim().length > 0
        ? entry.name.trim()
        : typeof entry.label === "string" && entry.label.trim().length > 0
          ? entry.label.trim()
          : projectId;
    projectsByTarget.set(target, {
      target,
      runnerId,
      projectId,
      name,
      online,
    });
    if (!runnersById.has(runnerId)) {
      runnersById.set(runnerId, {
        runnerId,
        online,
        version: null,
        platform: null,
        lastSeenAt: null,
      });
    }
  };

  const extractList = (
    payload: unknown,
    keys: ReadonlyArray<string>,
  ): Array<Record<string, unknown>> => {
    if (Array.isArray(payload)) {
      return payload.flatMap((item) => {
        const rec = asRecord(item);
        return rec ? [rec] : [];
      });
    }
    const obj = asRecord(payload);
    if (!obj) return [];
    for (const key of keys) {
      const candidate = obj[key];
      if (Array.isArray(candidate)) {
        return candidate.flatMap((item) => {
          const rec = asRecord(item);
          return rec ? [rec] : [];
        });
      }
      const nested = asRecord(candidate);
      if (nested) {
        for (const innerKey of keys) {
          if (Array.isArray(nested[innerKey])) {
            return (nested[innerKey] as unknown[]).flatMap((item) => {
              const rec = asRecord(item);
              return rec ? [rec] : [];
            });
          }
        }
      }
    }
    return [];
  };

  for (const runner of extractList(runnersPayload, [
    "runners",
    "agents",
    "clients",
    "data",
    "items",
  ])) {
    registerRunner(runner);
  }
  for (const proj of extractList(projectsPayload, ["projects", "output", "data", "items"])) {
    registerProject(proj);
  }
  // Also pick up embedded projects on runner entries when present.
  for (const runner of extractList(runnersPayload, [
    "runners",
    "agents",
    "clients",
    "data",
    "items",
  ])) {
    const runnerId =
      typeof runner.runner_id === "string"
        ? runner.runner_id
        : typeof runner.client_id === "string"
          ? runner.client_id
          : typeof runner.id === "string"
            ? runner.id
            : undefined;
    if (runnerId && Array.isArray(runner.projects)) {
      for (const proj of runner.projects) {
        if (typeof proj === "string") {
          const target = isRemoteTarget(proj) ? proj : `agent:${runnerId}:${proj}`;
          if (isRemoteTarget(target)) {
            registerProject({ target, runner_id: runnerId, project_id: proj.split(":").at(-1) });
          }
        } else {
          const rec = asRecord(proj);
          if (rec) registerProject({ runner_id: runnerId, ...rec });
        }
      }
    }
  }

  const projects = [...projectsByTarget.values()].sort((a, b) => a.target.localeCompare(b.target));
  const runners: WebCodexRunnerInfo[] = [...runnersById.values()]
    .map((runner) => ({
      ...runner,
      projects: projects.filter((project) => project.runnerId === runner.runnerId),
    }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.runnerId.localeCompare(b.runnerId));

  return { runners, projects };
}

function runSubprocess(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly cwd?: string;
    readonly timeoutMs?: number;
  },
): Effect.Effect<
  { readonly code: number; readonly stdout: string; readonly stderr: string },
  HubSubprocessError
> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return Effect.callback<
    { readonly code: number; readonly stdout: string; readonly stderr: string },
    HubSubprocessError
  >((resume) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const maxBytes = 1024 * 1024;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBytes) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBytes) stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      resume(Effect.fail(new HubSubprocessError({ message: err.message })));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed({ code: code ?? 1, stdout, stderr }));
    });
    return Effect.sync(() => {
      if (!settled && child.exitCode === null) {
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () =>
        Effect.fail(new HubSubprocessError({ message: `Command timed out after ${timeoutMs}ms` })),
    }),
  );
}

export const make = Effect.fn("WebCodexHub.make")(function* (options: WebCodexHubOptions = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const hostEnv = yield* HostProcess.Environment;
  const { baseDir, stateDir } = yield* ServerConfig;
  const remoteWorkspace = yield* Effect.serviceOption(RemoteWorkspace.RemoteWorkspace);
  const serviceScope = yield* Effect.scope;
  const restartQueue = yield* Queue.unbounded<{
    readonly reason: string;
    readonly readyAtMs?: number;
  }>();

  const toolsDir = path.join(baseDir, "tools", "webcodex");
  const versionsDir = path.join(toolsDir, "versions");
  const currentMetaPath = path.join(toolsDir, "current.json");
  const hubRootDir = path.join(stateDir, "webcodex");
  const dataDir = path.join(hubRootDir, "data");
  const envFilePath = path.join(hubRootDir, "webcodex.env");
  const configFilePath = path.join(hubRootDir, "hub-config.json");
  const pidFilePath = path.join(hubRootDir, "hub.pid");

  const releasesApiBase = (
    options.releasesApiBaseUrl ?? `https://api.github.com/repos/${WEBCODEX_GITHUB_REPO}/releases`
  ).replace(/\/+$/, "");
  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const readyPollMs = options.readyPollMs ?? READY_POLL_MS;
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  const healthyResetMs = options.healthyResetMs ?? HEALTHY_RESET_MS;
  const backoffStepsMs =
    options.backoffStepsMs && options.backoffStepsMs.length > 0
      ? options.backoffStepsMs
      : BACKOFF_STEPS_MS;

  const lifecycleLock = yield* Semaphore.make(1);
  const exeSuffix = platform === "win32" ? ".exe" : "";

  let hubConfig: PersistedHubConfig = { ...DEFAULT_HUB_CONFIG };
  let installedMeta: InstalledMetadata | null = null;
  let latestKnownVersion: string | null = null;
  let hubState: WebCodexHubState = "not_installed";
  let childProcess: NodeChildProcess.ChildProcess | null = null;
  let startedAt: string | null = null;
  let lastError: string | null = null;
  let patProvisioned = false;
  let desiredRunning = false;
  let restartAttempts = 0;
  let restartFiber: Fiber.Fiber<void, never> | null = null;
  const recentLogs: string[] = [];

  const appendLog = (source: "stdout" | "stderr" | "hub", raw: string) => {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      recentLogs.push(`[${source}] ${redactLogLine(trimmed).slice(0, 400)}`);
      if (recentLogs.length > MAX_RECENT_LOGS) {
        recentLogs.splice(0, recentLogs.length - MAX_RECENT_LOGS);
      }
    }
  };

  const ensurePrivateDir = Effect.fn("WebCodexHub.ensurePrivateDir")(function* (dir: string) {
    yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WebCodexHubRpcError({
            reason: "init_failed",
            detail: cause.message,
          }),
      ),
    );
    if (platform !== "win32") {
      yield* fs.chmod(dir, 0o700).pipe(Effect.ignore);
    }
  });

  const writePrivateFile = Effect.fn("WebCodexHub.writePrivateFile")(function* (
    filePath: string,
    content: string,
  ) {
    const stamp = yield* Clock.currentTimeMillis;
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
        const tempPath = `${filePath}.tmp-${process.pid}-${stamp}`;
        await NodeFSP.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
        if (platform !== "win32") {
          await NodeFSP.chmod(tempPath, 0o600);
        }
        await NodeFSP.rename(tempPath, filePath);
      },
      catch: (cause) =>
        new WebCodexHubRpcError({
          reason: "invalid_config",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  const resolveInstalledBinaries = Effect.fn("WebCodexHub.resolveInstalledBinaries")(function* () {
    const metaRaw = yield* fs.readFileString(currentMetaPath).pipe(Effect.option);
    if (Option.isNone(metaRaw)) {
      installedMeta = null;
      return null;
    }
    const parsed = yield* decodeInstalledMeta(metaRaw.value).pipe(Effect.option);
    if (Option.isNone(parsed)) {
      installedMeta = null;
      return null;
    }
    const versionDir = path.join(versionsDir, parsed.value.version);
    const cliBin = path.join(versionDir, `webcodex${exeSuffix}`);
    const serverBin = path.join(versionDir, `webcodex-server${exeSuffix}`);
    const cliExists = yield* fs.exists(cliBin).pipe(Effect.orElseSucceed(() => false));
    const serverExists = yield* fs.exists(serverBin).pipe(Effect.orElseSucceed(() => false));
    if (!cliExists) {
      installedMeta = null;
      return null;
    }
    installedMeta = parsed.value;
    return {
      version: parsed.value.version,
      versionDir,
      cliBin,
      serverBin: serverExists ? serverBin : null,
    };
  });

  const loadPersistedConfig = Effect.fn("WebCodexHub.loadPersistedConfig")(function* () {
    const raw = yield* fs.readFileString(configFilePath).pipe(Effect.option);
    if (Option.isSome(raw)) {
      const decoded = yield* decodeHubConfig(raw.value).pipe(Effect.option);
      if (Option.isSome(decoded)) {
        hubConfig = decoded.value;
      }
    }
    const bins = yield* resolveInstalledBinaries();
    hubState = bins === null ? "not_installed" : "stopped";
  });

  const loopbackEndpointOf = () =>
    `http://${internalConnectHost(hubConfig.listenHost)}:${hubConfig.port}`;
  const listenAddressOf = () => `${formatHostForAddr(hubConfig.listenHost)}:${hubConfig.port}`;

  const buildStatus = Effect.fn("WebCodexHub.buildStatus")(
    function* (): Effect.fn.Return<WebCodexHubStatus> {
      const bins = yield* resolveInstalledBinaries();
      const installed = bins !== null;
      const effectiveState: WebCodexHubState =
        !installed && hubState === "stopped" ? "not_installed" : hubState;
      return {
        state: effectiveState,
        enabled: hubConfig.enabled,
        useManagedHub: hubConfig.useManagedHub,
        installed,
        installedVersion: installedMeta?.version ?? null,
        latestVersion: latestKnownVersion,
        binaryPath: bins?.cliBin ?? null,
        listenHost: hubConfig.listenHost,
        port: hubConfig.port,
        listenAddress: listenAddressOf(),
        loopbackEndpoint: loopbackEndpointOf(),
        runnerEndpoint: resolveRunnerEndpoint(hubConfig),
        runnerAdvertiseUrl: hubConfig.runnerAdvertiseUrl,
        username: hubConfig.username,
        pid: childProcess?.pid ?? null,
        startedAt,
        lastError,
        recentLogs: [...recentLogs],
        patProvisioned,
      };
    },
  );

  const probeHealthy = Effect.fn("WebCodexHub.probeHealthy")(function* (endpoint: string) {
    // Credential-free health probe with redirects disabled so an unknown listener on the port
    // never receives our admin WEBCODEX_TOKEN.
    for (const route of ["/healthz", "/health"]) {
      const req = HttpClientRequest.get(`${endpoint}${route}`);
      const ok = yield* Effect.scoped(
        httpClient
          .execute(req)
          .pipe(Effect.map((response) => response.status >= 200 && response.status < 300)),
      ).pipe(
        Effect.provideService(
          FetchHttpClient.RequestInit,
          directRequestInitForOrigin(endpoint, { redirect: "error" }),
        ),
        Effect.timeoutOption("2 seconds"),
        Effect.map((opt) => Option.getOrElse(opt, () => false)),
        Effect.orElseSucceed(() => false),
      );
      if (ok) return true;
    }
    return false;
  });

  const removePidFile = fs.remove(pidFilePath).pipe(Effect.ignore);

  const isProcessAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const readLinuxProcStartTime = async (pid: number): Promise<string | undefined> => {
    try {
      const stat = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return undefined;
      const fields = stat.slice(closeParen + 2).split(" ");
      // Field 22 (starttime in clock ticks since boot) is index 19 after comm + space.
      const startTicks = fields[19]?.trim();
      return startTicks && /^\d+$/.test(startTicks) ? startTicks : undefined;
    } catch {
      return undefined;
    }
  };

  const isLinuxPidListeningOnPort = async (pid: number, port: number): Promise<boolean> => {
    try {
      const listeningInodes = new Set<string>();
      for (const procNetFile of ["/proc/net/tcp", "/proc/net/tcp6"]) {
        const content = await NodeFSP.readFile(procNetFile, "utf8").catch(() => "");
        if (content.length === 0) continue;
        for (const line of content.split("\n").slice(1)) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 10) continue;
          const localAddr = cols[1];
          const state = cols[3];
          const inode = cols[9];
          if (state !== "0A" || localAddr === undefined || inode === undefined) continue;
          const colonIdx = localAddr.lastIndexOf(":");
          if (colonIdx < 0) continue;
          const localPort = Number.parseInt(localAddr.slice(colonIdx + 1), 16);
          if (localPort === port) {
            listeningInodes.add(inode);
          }
        }
      }
      if (listeningInodes.size === 0) return false;
      const fds = await NodeFSP.readdir(`/proc/${pid}/fd`);
      for (const fd of fds) {
        const target = await NodeFSP.readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
        if (!target.startsWith("socket:[") || !target.endsWith("]")) continue;
        const inode = target.slice("socket:[".length, -1);
        if (listeningInodes.has(inode)) return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const verifyRecordedHubProcess = Effect.fn("WebCodexHub.verifyRecordedHubProcess")(function* (
    record: typeof HubPidRecord.Type,
    options?: { readonly requireListeningPort?: number },
  ) {
    if (record.pid <= 1 || record.pid === process.pid || !isProcessAlive(record.pid)) {
      return false;
    }
    if (record.cwd !== hubRootDir) return false;
    // Fail closed on non-Linux hosts where /proc verification is unavailable so a recycled PID
    // from a stale hub.pid is never signalled.
    if (platform !== "linux") {
      return false;
    }
    return yield* Effect.tryPromise({
      try: async () => {
        const [
          procCwd,
          procExe,
          procCmdline,
          procStartTime,
          expectedCwd,
          expectedVersionsDir,
          expectedExe,
        ] = await Promise.all([
          NodeFSP.readlink(`/proc/${record.pid}/cwd`),
          NodeFSP.readlink(`/proc/${record.pid}/exe`),
          NodeFSP.readFile(`/proc/${record.pid}/cmdline`, "utf8").catch(() => ""),
          readLinuxProcStartTime(record.pid),
          NodeFSP.realpath(hubRootDir).catch(() => hubRootDir),
          NodeFSP.realpath(versionsDir).catch(() => versionsDir),
          NodeFSP.realpath(record.exe).catch(() => record.exe),
        ]);
        if (procCwd !== expectedCwd) return false;
        if (record.procStartTime !== undefined && procStartTime !== record.procStartTime) {
          return false;
        }
        const cleanExe = procExe.replace(/ \(deleted\)$/, "");
        const exeMatches =
          cleanExe === expectedExe || cleanExe.startsWith(`${expectedVersionsDir}/`);
        const cmdArgs = procCmdline.split("\0").filter((entry) => entry.length > 0);
        const scriptArg = cmdArgs[1];
        const scriptMatches =
          scriptArg !== undefined &&
          (scriptArg === record.exe ||
            scriptArg === expectedExe ||
            scriptArg.startsWith(`${versionsDir}/`) ||
            scriptArg.startsWith(`${expectedVersionsDir}/`));
        if (!exeMatches && !scriptMatches) return false;
        if (options?.requireListeningPort !== undefined) {
          return await isLinuxPidListeningOnPort(record.pid, options.requireListeningPort);
        }
        return true;
      },
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
  });

  const reclaimStaleRecordedHub = Effect.fn("WebCodexHub.reclaimStaleRecordedHub")(function* (
    endpoint: string,
  ) {
    const raw = yield* fs.readFileString(pidFilePath).pipe(Effect.option);
    if (Option.isNone(raw)) return false;
    const decoded = yield* decodeHubPidRecord(raw.value).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      yield* removePidFile;
      return false;
    }
    const record = decoded.value;
    const verified = yield* verifyRecordedHubProcess(record, {
      requireListeningPort: hubConfig.port,
    });
    if (!verified) {
      if (!isProcessAlive(record.pid)) {
        yield* removePidFile;
      }
      return false;
    }
    appendLog("hub", `reclaiming previous managed webcodex-server (pid ${record.pid})`);
    yield* Effect.sync(() => {
      try {
        process.kill(record.pid, "SIGTERM");
      } catch {
        // ignore if already exited
      }
    });
    const waitDeadline = (yield* Clock.currentTimeMillis) + stopGraceMs;
    while ((yield* Clock.currentTimeMillis) < waitDeadline) {
      if (!isProcessAlive(record.pid) && !(yield* probeHealthy(endpoint))) {
        yield* removePidFile;
        return true;
      }
      yield* Effect.sleep(Duration.millis(100));
    }
    // Re-verify process identity (cwd, exe, procStartTime) before escalating to SIGKILL
    // so a recycled PID is never terminated.
    if (yield* verifyRecordedHubProcess(record)) {
      yield* Effect.sync(() => {
        try {
          process.kill(record.pid, "SIGKILL");
        } catch {
          // ignore
        }
      });
      yield* Effect.sleep(Duration.millis(150));
    }
    yield* removePidFile;
    return !(yield* probeHealthy(endpoint));
  });

  const adminCommandEnv = Effect.fn("WebCodexHub.adminCommandEnv")(function* () {
    const envRaw = yield* fs.readFileString(envFilePath).pipe(Effect.orElseSucceed(() => ""));
    const adminToken = parseEnvValue(envRaw, "WEBCODEX_TOKEN");
    const env = cleanLoopbackEnv(hostEnv);
    if (adminToken) {
      env.WEBCODEX_TOKEN = adminToken;
    }
    return env;
  });

  const ensureEnvInitialized = Effect.fn("WebCodexHub.ensureEnvInitialized")(function* (
    cliBin: string,
  ) {
    yield* ensurePrivateDir(hubRootDir);
    yield* ensurePrivateDir(dataDir);
    const envExists = yield* fs.exists(envFilePath).pipe(Effect.orElseSucceed(() => false));
    const listenAddr = listenAddressOf();
    let needsInit = !envExists;
    if (envExists) {
      const currentEnv = yield* fs.readFileString(envFilePath).pipe(Effect.orElseSucceed(() => ""));
      const currentAddr = parseEnvValue(currentEnv, "WEBCODEX_ADDR");
      if (currentAddr !== listenAddr) {
        needsInit = true;
      }
    }
    if (!needsInit) {
      if (platform !== "win32") {
        yield* fs.chmod(envFilePath, 0o600).pipe(Effect.ignore);
      }
      return;
    }
    const initArgs = [
      "server",
      "init",
      "--listen",
      listenAddr,
      "--data-dir",
      dataDir,
      "--env-file",
      envFilePath,
      ...(envExists ? ["--overwrite"] : []),
    ];
    const res = yield* runSubprocess(cliBin, initArgs, {
      env: cleanLoopbackEnv(hostEnv),
      cwd: hubRootDir,
      timeoutMs: 30_000,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new WebCodexHubRpcError({
            reason: "init_failed",
            detail: cause.message,
          }),
      ),
    );
    if (res.code !== 0) {
      const detail = redactLogLine((res.stderr || res.stdout).trim()).slice(0, 300);
      appendLog("hub", `server init failed (exit ${res.code}): ${detail}`);
      return yield* new WebCodexHubRpcError({
        reason: "init_failed",
        detail: detail || `exit code ${res.code}`,
      });
    }
    if (platform !== "win32") {
      yield* fs.chmod(envFilePath, 0o600).pipe(Effect.ignore);
      yield* fs.chmod(dataDir, 0o700).pipe(Effect.ignore);
    }
    appendLog("hub", `initialized webcodex server env at ${listenAddr}`);
  });

  const provisionInternalPat = Effect.fn("WebCodexHub.provisionInternalPat")(function* (
    cliBin: string,
  ) {
    if (!hubConfig.useManagedHub || Option.isNone(remoteWorkspace)) return;
    const rawEndpoint = loopbackEndpointOf();
    const endpoint = RemoteWorkspace.parseManagedHubInternalOrigin(rawEndpoint);
    if (endpoint === undefined) {
      return yield* new WebCodexHubRpcError({
        reason: "pat_provision_failed",
        detail: `Managed WebCodex Hub internal endpoint '${rawEndpoint}' is not a supported loopback or IP HTTP origin.`,
      });
    }
    const expectedSignature = `${endpoint}::${hubConfig.username}::${MANAGED_PAT_SCOPES_SIGNATURE}`;
    const currentStatus = yield* remoteWorkspace.value.getStatus();
    if (
      currentStatus.endpoint === endpoint &&
      currentStatus.patConfigured &&
      hubConfig.patScopesSignature === expectedSignature
    ) {
      patProvisioned = true;
      return;
    }
    const env = yield* adminCommandEnv();
    const revokeManagedToken = (tokenId: string) =>
      runSubprocess(
        cliBin,
        [
          "tokens",
          "revoke",
          "--server-url",
          endpoint,
          "--username",
          hubConfig.username,
          "--token-id",
          tokenId,
        ],
        { env, cwd: hubRootDir, timeoutMs: 10_000 },
      ).pipe(Effect.ignore);
    // Best-effort ensure user exists (idempotent when already created).
    yield* runSubprocess(
      cliBin,
      ["users", "create", "--server-url", endpoint, "--username", hubConfig.username],
      { env, cwd: hubRootDir, timeoutMs: 15_000 },
    ).pipe(Effect.ignore);

    const mintWithScopes = (scopes: ReadonlyArray<string>) =>
      runSubprocess(
        cliBin,
        [
          "tokens",
          "create",
          "--server-url",
          endpoint,
          "--username",
          hubConfig.username,
          "--name",
          "t3code-managed-hub",
          ...scopes.flatMap((scope) => ["--scope", scope]),
        ],
        { env, cwd: hubRootDir, timeoutMs: 15_000 },
      );

    let grantedScopesSignature = expectedSignature;
    let tokenRes = yield* mintWithScopes(MANAGED_PAT_SCOPES).pipe(
      Effect.mapError(
        (cause) =>
          new WebCodexHubRpcError({
            reason: "pat_provision_failed",
            detail: cause.message,
          }),
      ),
    );
    // Older webcodex-server versions (<0.5.1) may reject extended scopes; fall back to baseline scopes.
    if (tokenRes.code !== 0) {
      const fullDetail = redactLogLine((tokenRes.stderr || tokenRes.stdout).trim()).slice(0, 300);
      appendLog(
        "hub",
        `extended PAT scopes rejected (${fullDetail || `exit ${tokenRes.code}`}); retrying with baseline scopes`,
      );
      const fallbackRes = yield* mintWithScopes(BASELINE_PAT_SCOPES).pipe(
        Effect.mapError(
          (cause) =>
            new WebCodexHubRpcError({
              reason: "pat_provision_failed",
              detail: cause.message,
            }),
        ),
      );
      if (fallbackRes.code === 0) {
        tokenRes = fallbackRes;
        grantedScopesSignature = `${endpoint}::${hubConfig.username}::${BASELINE_PAT_SCOPES.join(",")}`;
      } else if (currentStatus.endpoint === endpoint && currentStatus.patConfigured) {
        // Keep working existing PAT rather than turning a running Hub into an error state.
        appendLog(
          "hub",
          `PAT upgrade failed while an existing PAT is configured; keeping current credential`,
        );
        patProvisioned = true;
        return;
      } else {
        const detail = redactLogLine((fallbackRes.stderr || fallbackRes.stdout).trim()).slice(
          0,
          300,
        );
        return yield* new WebCodexHubRpcError({
          reason: "pat_provision_failed",
          detail: detail || `exit code ${fallbackRes.code}`,
        });
      }
    }
    const parsed = asRecord(parseJsonSafe(tokenRes.stdout));
    const extractedPat =
      (typeof parsed?.token === "string" ? parsed.token.trim() : undefined) ??
      (typeof parsed?.pat === "string" ? parsed.pat.trim() : undefined) ??
      WEBCODEX_PAT_TOKEN_RE.exec(tokenRes.stdout)?.[0];
    const nextTokenIdRaw =
      typeof parsed?.token_id === "string"
        ? parsed.token_id
        : typeof parsed?.id === "string"
          ? parsed.id
          : undefined;
    const nextTokenId =
      nextTokenIdRaw !== undefined && nextTokenIdRaw.trim().length > 0
        ? nextTokenIdRaw.trim()
        : undefined;
    if (!extractedPat) {
      if (nextTokenId !== undefined) {
        yield* revokeManagedToken(nextTokenId);
      }
      return yield* new WebCodexHubRpcError({
        reason: "pat_provision_failed",
        detail: "WebCodex did not return a valid wc_pat_ token.",
      });
    }
    const previousTokenId = hubConfig.managedPatTokenId;
    const bindResult = yield* remoteWorkspace.value
      .configure(
        {
          action: "update",
          endpoint,
          pat: Redacted.make(extractedPat),
        },
        { allowInternalOrigin: endpoint },
      )
      .pipe(Effect.result);
    if (bindResult._tag === "Failure") {
      if (nextTokenId !== undefined) {
        yield* revokeManagedToken(nextTokenId);
      }
      return yield* new WebCodexHubRpcError({
        reason: "pat_provision_failed",
        detail: bindResult.failure.message,
      });
    }
    // Best-effort revoke superseded managed token so upgrades do not accumulate active credentials.
    if (previousTokenId !== undefined && previousTokenId !== nextTokenId) {
      yield* revokeManagedToken(previousTokenId);
    }
    const nextConfig: PersistedHubConfig = {
      ...hubConfig,
      patScopesSignature: grantedScopesSignature,
      ...(nextTokenId === undefined ? {} : { managedPatTokenId: nextTokenId }),
    };
    hubConfig = nextConfig;
    const encodedConfig = yield* encodeHubConfig(nextConfig).pipe(Effect.option);
    if (Option.isSome(encodedConfig)) {
      const writeResult = yield* writePrivateFile(configFilePath, encodedConfig.value).pipe(
        Effect.result,
      );
      if (writeResult._tag === "Failure") {
        appendLog(
          "hub",
          `warning: failed to persist hub PAT signature: ${writeResult.failure.detail}`,
        );
      }
    }
    patProvisioned = true;
    appendLog("hub", `provisioned managed PAT and bound RemoteWorkspace to ${endpoint}`);
  });

  const provisionInternalPatBestEffort = Effect.fn("WebCodexHub.provisionInternalPatBestEffort")(
    function* (cliBin: string) {
      if (!hubConfig.useManagedHub || Option.isNone(remoteWorkspace)) return;
      const res = yield* provisionInternalPat(cliBin).pipe(Effect.result);
      if (res._tag === "Success") {
        lastError = null;
      } else {
        patProvisioned = false;
        lastError = res.failure.message;
        appendLog("hub", `PAT provisioning warning: ${res.failure.message}`);
      }
    },
  );

  const cancelPendingRestart = Effect.gen(function* () {
    if (restartFiber !== null) {
      const fiber = restartFiber;
      restartFiber = null;
      yield* Fiber.interrupt(fiber);
    }
  });

  const terminateChild = Effect.fn("WebCodexHub.terminateChild")(function* () {
    const child = childProcess;
    childProcess = null;
    if (child === null) return;
    if (child.exitCode === null && !child.killed) {
      const waitExit = Effect.callback<void>((resume) => {
        if (child.exitCode !== null) {
          resume(Effect.void);
          return;
        }
        const onExit = () => resume(Effect.void);
        child.once("exit", onExit);
        try {
          child.kill("SIGTERM");
        } catch {
          child.off("exit", onExit);
          resume(Effect.void);
          return;
        }
        return Effect.sync(() => {
          child.off("exit", onExit);
        });
      });
      const exited = yield* waitExit.pipe(Effect.timeoutOption(Duration.millis(stopGraceMs)));
      if (Option.isNone(exited) && child.exitCode === null) {
        yield* Effect.sync(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        });
      }
    }
    yield* removePidFile;
  });

  const scheduleCrashRestart = (reason: string, readyAtMs?: number) => {
    if (!desiredRunning) return;
    Queue.offerUnsafe(restartQueue, readyAtMs === undefined ? { reason } : { reason, readyAtMs });
  };

  const startLocked = Effect.fn("WebCodexHub.startLocked")(function* (startOptions?: {
    readonly resetBackoff?: boolean;
  }) {
    const resetBackoff = startOptions?.resetBackoff ?? true;
    yield* cancelPendingRestart;
    const bins = yield* resolveInstalledBinaries();
    if (bins === null) {
      desiredRunning = false;
      hubState = "not_installed";
      return yield* new WebCodexHubRpcError({ reason: "not_installed" });
    }
    if (childProcess !== null && childProcess.exitCode === null && hubState === "running") {
      if (resetBackoff) {
        restartAttempts = 0;
      }
      yield* provisionInternalPatBestEffort(bins.cliBin);
      return yield* buildStatus();
    }
    yield* terminateChild();
    if (resetBackoff) {
      restartAttempts = 0;
    }
    hubState = "starting";
    lastError = null;
    desiredRunning = true;

    yield* ensureEnvInitialized(bins.cliBin);

    const endpoint = loopbackEndpointOf();
    if (yield* probeHealthy(endpoint)) {
      const reclaimed = yield* reclaimStaleRecordedHub(endpoint);
      if (!reclaimed && (yield* probeHealthy(endpoint))) {
        if (resetBackoff) {
          desiredRunning = false;
        }
        hubState = "error";
        const detail = `Port ${hubConfig.port} is already in use by another process at ${endpoint}. Stop that process or configure a different WebCodex Hub port.`;
        lastError = detail;
        appendLog("hub", `start failed: ${detail}`);
        return yield* new WebCodexHubRpcError({ reason: "start_failed", detail });
      }
    }

    const envRaw = yield* fs.readFileString(envFilePath).pipe(Effect.orElseSucceed(() => ""));
    const spawnEnv: NodeJS.ProcessEnv = {
      ...cleanLoopbackEnv(hostEnv),
      WEBCODEX_ENV_FILE: envFilePath,
      WEBCODEX_ADDR: listenAddressOf(),
      WEBCODEX_DATA: dataDir,
    };
    const fileToken = parseEnvValue(envRaw, "WEBCODEX_TOKEN");
    if (fileToken) spawnEnv.WEBCODEX_TOKEN = fileToken;

    const command = bins.serverBin ?? bins.cliBin;
    const args = bins.serverBin ? [] : ["server", "run", "--env-file", envFilePath];

    let spawnExitCode: number | null = null;
    let spawnSignal: NodeJS.Signals | null = null;
    let spawnFailure: string | null = null;
    let childReadyAtMs: number | undefined;
    const launchedAtMs = yield* Clock.currentTimeMillis;
    const launchedAtIso = DateTime.formatIso(yield* DateTime.now);
    const child = NodeChildProcess.spawn(command, args, {
      cwd: hubRootDir,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    childProcess = child;
    // Attach listeners synchronously before any async yields so fast exits are never missed.
    child.stdout?.on("data", (chunk: Buffer) => appendLog("stdout", chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => appendLog("stderr", chunk.toString("utf8")));
    child.once("error", (err) => {
      spawnFailure = err.message;
      appendLog("hub", `spawn error: ${err.message}`);
    });
    child.once("exit", (code, signal) => {
      spawnExitCode = code;
      spawnSignal = signal;
      if (childProcess === child) {
        childProcess = null;
        startedAt = null;
        if (desiredRunning && hubState === "running") {
          scheduleCrashRestart(
            `webcodex-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "none"})`,
            childReadyAtMs ?? launchedAtMs,
          );
        } else if (!desiredRunning) {
          hubState = "stopped";
        }
      }
    });

    const deadline = (yield* Clock.currentTimeMillis) + readyTimeoutMs;
    let ready = false;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      if (spawnFailure !== null || spawnExitCode !== null || spawnSignal !== null) {
        break;
      }
      const childOwnsPort =
        platform !== "linux" ||
        (typeof child.pid === "number" &&
          (yield* Effect.tryPromise({
            try: () => isLinuxPidListeningOnPort(child.pid!, hubConfig.port),
            catch: () => false,
          }).pipe(Effect.orElseSucceed(() => false))));
      if (childOwnsPort && (yield* probeHealthy(endpoint))) {
        if (platform === "linux") {
          if (spawnFailure === null && spawnExitCode === null && spawnSignal === null) {
            ready = true;
          }
          break;
        }
        // On non-Linux hosts where socket-to-PID verification is unavailable, confirm the child
        // stays alive across a second poll before marking ready so EADDRINUSE exits are caught.
        yield* Effect.sleep(Duration.millis(50));
        if (
          spawnFailure === null &&
          spawnExitCode === null &&
          spawnSignal === null &&
          (yield* probeHealthy(endpoint))
        ) {
          ready = true;
          break;
        }
      }
      yield* Effect.sleep(Duration.millis(readyPollMs));
    }

    if (!ready) {
      // Snapshot failure reason before terminateChild() triggers SIGTERM -> exit code 0.
      const earlySpawnFailure = spawnFailure;
      const earlyExitCode = spawnExitCode;
      const earlySignal = spawnSignal;
      yield* terminateChild();
      yield* removePidFile;
      hubState = "error";
      const detail =
        earlySpawnFailure ??
        (earlyExitCode !== null
          ? `exited with code ${earlyExitCode}`
          : earlySignal !== null
            ? `terminated by signal ${earlySignal}`
            : `health probe timed out at ${endpoint}/healthz`);
      lastError = detail;
      appendLog("hub", `start failed: ${detail}`);
      return yield* new WebCodexHubRpcError({ reason: "start_failed", detail });
    }

    // Persist hub.pid only after our spawned child is verified listening and healthy.
    if (typeof child.pid === "number" && child.pid > 0) {
      const procStartTime =
        platform === "linux"
          ? yield* Effect.tryPromise({
              try: () => readLinuxProcStartTime(child.pid!),
              catch: () => undefined,
            }).pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      const encodedPid = yield* encodeHubPidRecord({
        pid: child.pid,
        cwd: hubRootDir,
        exe: command,
        startedAt: launchedAtIso,
        ...(procStartTime === undefined ? {} : { procStartTime }),
      }).pipe(Effect.option);
      if (Option.isSome(encodedPid)) {
        yield* writePrivateFile(pidFilePath, encodedPid.value).pipe(Effect.ignore);
      }
    }

    if (
      childProcess !== child ||
      spawnFailure !== null ||
      spawnExitCode !== null ||
      spawnSignal !== null
    ) {
      yield* removePidFile;
      hubState = "error";
      const detail =
        spawnFailure ??
        (spawnExitCode !== null
          ? `exited with code ${spawnExitCode}`
          : spawnSignal !== null
            ? `terminated by signal ${spawnSignal}`
            : "webcodex-server exited before startup completed");
      lastError = detail;
      appendLog("hub", `start failed: ${detail}`);
      return yield* new WebCodexHubRpcError({ reason: "start_failed", detail });
    }

    childReadyAtMs = yield* Clock.currentTimeMillis;
    hubState = "running";
    startedAt = DateTime.formatIso(yield* DateTime.now);
    lastError = null;
    appendLog("hub", `webcodex-server running on ${listenAddressOf()} (pid ${child.pid ?? "?"})`);

    yield* provisionInternalPatBestEffort(bins.cliBin);
    return yield* buildStatus();
  });

  const stopLocked = Effect.fn("WebCodexHub.stopLocked")(function* () {
    desiredRunning = false;
    restartAttempts = 0;
    yield* cancelPendingRestart;
    hubState = "stopping";
    yield* terminateChild();
    startedAt = null;
    const bins = yield* resolveInstalledBinaries();
    hubState = bins === null ? "not_installed" : "stopped";
    appendLog("hub", "webcodex-server stopped");
    return yield* buildStatus();
  });

  const installOrUpgradeLocked = Effect.fn("WebCodexHub.installOrUpgradeLocked")(function* (
    input?: WebCodexHubInstallInput,
  ) {
    const platformKey = webCodexPlatformKey(platform, arch);
    if (platformKey === undefined) {
      return yield* new WebCodexHubRpcError({
        reason: "unsupported_platform",
        detail: `${platform}-${arch}`,
      });
    }
    const requested = input?.version?.trim().replace(/^v/, "");
    if (requested !== undefined && requested.length > 0 && !VALID_VERSION.test(requested)) {
      return yield* new WebCodexHubRpcError({
        reason: "install_failed",
        detail: `Invalid version '${requested}'`,
      });
    }
    const releaseUrl = requested
      ? `${releasesApiBase}/tags/v${encodeURIComponent(requested)}`
      : `${releasesApiBase}/latest`;
    const releaseReq = HttpClientRequest.get(releaseUrl).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const releaseRes = yield* Effect.scoped(
      Effect.gen(function* () {
        const res = yield* httpClient.execute(releaseReq);
        if (res.status < 200 || res.status >= 300) {
          return yield* new HubSubprocessError({
            message: `GitHub releases HTTP ${res.status}`,
          });
        }
        const json = yield* res.json;
        return yield* decodeGitHubRelease(json);
      }),
    ).pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError(
        (cause) =>
          new WebCodexHubRpcError({
            reason: "install_failed",
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      ),
    );
    const version = releaseRes.tag_name.replace(/^v/, "");
    if (!VALID_VERSION.test(version)) {
      return yield* new WebCodexHubRpcError({
        reason: "install_failed",
        detail: `Unexpected release tag '${releaseRes.tag_name}'`,
      });
    }
    latestKnownVersion = version;
    const archiveName = `webcodex-v${version}-${platformKey}.tar.gz`;
    const archiveAsset = releaseRes.assets.find((asset) => asset.name === archiveName);
    const checksumAsset = releaseRes.assets.find((asset) => asset.name === "SHA256SUMS");
    if (!archiveAsset) {
      return yield* new WebCodexHubRpcError({
        reason: "install_failed",
        detail: `Release v${version} has no asset '${archiveName}'`,
      });
    }
    if (!checksumAsset) {
      return yield* new WebCodexHubRpcError({
        reason: "install_failed",
        detail: `Release v${version} is missing required SHA256SUMS asset`,
      });
    }

    yield* fs
      .makeDirectory(versionsDir, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) => new WebCodexHubRpcError({ reason: "install_failed", detail: cause.message }),
        ),
      );
    const installStamp = yield* Clock.currentTimeMillis;
    const stagingDir = path.join(toolsDir, `.install-${process.pid}-${installStamp}`);
    const archivePath = path.join(stagingDir, archiveName);
    const extractDir = path.join(stagingDir, "unpacked");
    const targetDir = path.join(versionsDir, version);

    const wasRunning = desiredRunning || hubState === "running";
    const cleanupStaging = fs.remove(stagingDir, { recursive: true }).pipe(Effect.ignore);

    return yield* Effect.gen(function* () {
      yield* fs.makeDirectory(extractDir, { recursive: true });
      const archiveBytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const res = yield* httpClient.execute(
            HttpClientRequest.get(archiveAsset.browser_download_url),
          );
          if (res.status < 200 || res.status >= 300) {
            return yield* new HubSubprocessError({ message: `Download HTTP ${res.status}` });
          }
          const buf = yield* res.arrayBuffer;
          return new Uint8Array(buf);
        }),
      ).pipe(Effect.timeout("5 minutes"));

      const checksumText = yield* Effect.scoped(
        Effect.gen(function* () {
          const res = yield* httpClient.execute(
            HttpClientRequest.get(checksumAsset.browser_download_url),
          );
          if (res.status < 200 || res.status >= 300) {
            return yield* new HubSubprocessError({
              message: `SHA256SUMS HTTP ${res.status}`,
            });
          }
          return yield* res.text;
        }),
      ).pipe(Effect.timeout("30 seconds"));
      const checksums = parseChecksums(checksumText);
      const expectedHash = checksums.get(archiveName);
      if (expectedHash === undefined) {
        return yield* new HubSubprocessError({
          message: `SHA256SUMS has no entry for ${archiveName}`,
        });
      }
      const actualHash = yield* digest.digestHex(Digest.sha256, archiveBytes);
      if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
        return yield* new HubSubprocessError({
          message: `SHA256 mismatch for ${archiveName}: expected ${expectedHash}, got ${actualHash}`,
        });
      }

      yield* Effect.tryPromise({
        try: () => NodeFSP.writeFile(archivePath, archiveBytes, { mode: 0o600 }),
        catch: (cause) =>
          new HubSubprocessError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });

      const tarRes = yield* runSubprocess("tar", ["-xzf", archivePath, "-C", extractDir], {
        env: hostEnv,
        timeoutMs: 60_000,
      });
      if (tarRes.code !== 0) {
        return yield* new HubSubprocessError({
          message: `tar extraction failed: ${tarRes.stderr.trim()}`,
        });
      }

      // Flatten single nested folder if archive wrapped binaries inside a directory.
      const entries = yield* fs.readDirectory(extractDir);
      let sourceRoot = extractDir;
      if (entries.length === 1) {
        const only = path.join(extractDir, entries[0]!);
        const stat = yield* fs.stat(only);
        if (stat.type === "Directory") {
          sourceRoot = only;
        }
      }

      const extractedCli = path.join(sourceRoot, `webcodex${exeSuffix}`);
      if (!(yield* fs.exists(extractedCli))) {
        return yield* new HubSubprocessError({
          message: `Extracted archive does not contain webcodex${exeSuffix}`,
        });
      }
      if (platform !== "win32") {
        for (const binName of ["webcodex", "webcodex-server", "webcodex-runner"]) {
          const binPath = path.join(sourceRoot, binName);
          if (yield* fs.exists(binPath)) {
            yield* fs.chmod(binPath, 0o755).pipe(Effect.ignore);
          }
        }
      }

      if (wasRunning) {
        yield* stopLocked();
      }
      if (yield* fs.exists(targetDir)) {
        yield* fs.remove(targetDir, { recursive: true });
      }
      yield* fs.rename(sourceRoot, targetDir);

      const meta: InstalledMetadata = {
        version,
        installedAt: DateTime.formatIso(yield* DateTime.now),
        platformKey,
      };
      const metaJson = yield* encodeInstalledMeta(meta);
      yield* writePrivateFile(currentMetaPath, metaJson);
      installedMeta = meta;
      appendLog("hub", `installed WebCodex v${version} (${platformKey})`);

      // Keep current + 1 newest prior version by semver order for rollback safety.
      const existingVersions = yield* fs
        .readDirectory(versionsDir)
        .pipe(Effect.orElseSucceed(() => []));
      const others = existingVersions
        .filter((entry) => entry !== version)
        .toSorted((a, b) => compareSemverVersions(b, a) || b.localeCompare(a));
      for (const stale of others.slice(1)) {
        yield* fs.remove(path.join(versionsDir, stale), { recursive: true }).pipe(Effect.ignore);
      }

      if (wasRunning || hubConfig.enabled) {
        return yield* startLocked();
      }
      hubState = "stopped";
      return yield* buildStatus();
    }).pipe(
      Effect.ensuring(cleanupStaging),
      Effect.mapError((cause) =>
        isWebCodexHubRpcError(cause)
          ? cause
          : new WebCodexHubRpcError({
              reason: "install_failed",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
      ),
    );
  });

  yield* loadPersistedConfig();

  const formatBackoffDelay = (delayMs: number): string =>
    delayMs >= 1_000 && delayMs % 1_000 === 0 ? `${delayMs / 1_000}s` : `${delayMs}ms`;

  yield* Effect.forkIn(
    Effect.forever(
      Effect.gen(function* () {
        const { reason, readyAtMs } = yield* Queue.take(restartQueue);
        if (!desiredRunning) return;
        yield* cancelPendingRestart;
        const nowMs = yield* Clock.currentTimeMillis;
        if (readyAtMs !== undefined && readyAtMs > 0 && nowMs - readyAtMs >= healthyResetMs) {
          restartAttempts = 0;
        }
        const delayMs =
          backoffStepsMs[Math.min(restartAttempts, backoffStepsMs.length - 1)] ??
          backoffStepsMs[backoffStepsMs.length - 1] ??
          30_000;
        restartAttempts += 1;
        lastError = reason;
        hubState = "error";
        appendLog("hub", `${lastError}; restarting in ${formatBackoffDelay(delayMs)}`);
        const fiber = yield* Effect.forkIn(
          Effect.gen(function* () {
            yield* Effect.sleep(Duration.millis(delayMs));
            restartFiber = null;
            if (!desiredRunning) return;
            yield* lifecycleLock
              .withPermits(1)(
                Effect.gen(function* () {
                  if (!desiredRunning) return;
                  yield* startLocked({ resetBackoff: false });
                }),
              )
              .pipe(
                Effect.catch((err) =>
                  Effect.sync(() => {
                    lastError = err.message;
                    hubState = "error";
                    if (desiredRunning) {
                      scheduleCrashRestart(err.message);
                    }
                  }),
                ),
              );
          }),
          serviceScope,
        );
        restartFiber = fiber;
      }),
    ),
    serviceScope,
  );

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      desiredRunning = false;
      yield* cancelPendingRestart;
      yield* terminateChild();
    }),
  );

  if (options.autoStartOnBoot !== false && hubConfig.enabled && installedMeta !== null) {
    yield* Effect.forkIn(
      lifecycleLock
        .withPermits(1)(startLocked({ resetBackoff: false }))
        .pipe(
          Effect.catch((err) =>
            Effect.sync(() => {
              lastError = err.message;
              hubState = "error";
              if (desiredRunning) {
                scheduleCrashRestart(err.message);
              }
            }),
          ),
        ),
      serviceScope,
    );
  }

  return WebCodexHub.of({
    getStatus: Effect.fn("WebCodexHub.getStatus")(() => buildStatus()),

    configure: Effect.fn("WebCodexHub.configure")(function* (input: WebCodexHubConfigureInput) {
      return yield* lifecycleLock.withPermits(1)(
        Effect.gen(function* () {
          const nextHost =
            input.listenHost !== undefined ? input.listenHost.trim() : hubConfig.listenHost;
          if (!VALID_LISTEN_HOST.test(nextHost)) {
            return yield* new WebCodexHubRpcError({
              reason: "invalid_config",
              detail: "Listen host must be a valid IP address or hostname.",
            });
          }
          const nextPort = input.port ?? hubConfig.port;
          if (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535) {
            return yield* new WebCodexHubRpcError({
              reason: "invalid_config",
              detail: "Port must be between 1024 and 65535.",
            });
          }
          const nextUsername =
            input.username !== undefined ? input.username.trim() : hubConfig.username;
          if (!VALID_USERNAME.test(nextUsername)) {
            return yield* new WebCodexHubRpcError({
              reason: "invalid_config",
              detail: "Username must be 1–64 letters, numbers, '.', '_', or '-'.",
            });
          }
          let nextAdvertiseUrl = hubConfig.runnerAdvertiseUrl;
          if (input.runnerAdvertiseUrl !== undefined) {
            if (input.runnerAdvertiseUrl === null || input.runnerAdvertiseUrl.trim() === "") {
              nextAdvertiseUrl = null;
            } else {
              const parsed = URL.parse(input.runnerAdvertiseUrl.trim());
              if (
                parsed === null ||
                (parsed.protocol !== "http:" && parsed.protocol !== "https:")
              ) {
                return yield* new WebCodexHubRpcError({
                  reason: "invalid_config",
                  detail: "Runner advertise URL must be a valid http:// or https:// URL.",
                });
              }
              nextAdvertiseUrl = parsed.origin;
            }
          }

          const prevListen = listenAddressOf();
          const nextConfig: PersistedHubConfig = {
            enabled: input.enabled ?? hubConfig.enabled,
            useManagedHub: input.useManagedHub ?? hubConfig.useManagedHub,
            listenHost: nextHost,
            port: nextPort,
            runnerAdvertiseUrl: nextAdvertiseUrl,
            username: nextUsername,
            ...(hubConfig.patScopesSignature === undefined
              ? {}
              : { patScopesSignature: hubConfig.patScopesSignature }),
            ...(hubConfig.managedPatTokenId === undefined
              ? {}
              : { managedPatTokenId: hubConfig.managedPatTokenId }),
          };
          const encoded = yield* encodeHubConfig(nextConfig).pipe(
            Effect.mapError(
              () =>
                new WebCodexHubRpcError({
                  reason: "invalid_config",
                  detail: "Could not encode Hub configuration.",
                }),
            ),
          );
          yield* writePrivateFile(configFilePath, encoded);
          hubConfig = nextConfig;
          const listenChanged = prevListen !== listenAddressOf();

          const bins = yield* resolveInstalledBinaries();
          if (!hubConfig.enabled) {
            if (
              hubState === "running" ||
              hubState === "starting" ||
              desiredRunning ||
              restartFiber !== null
            ) {
              return yield* stopLocked();
            }
            return yield* buildStatus();
          }
          if (bins !== null) {
            if (hubState === "running" && listenChanged) {
              yield* stopLocked();
              return yield* startLocked();
            }
            if (hubState !== "running") {
              return yield* startLocked();
            }
            if (hubConfig.useManagedHub) {
              yield* provisionInternalPatBestEffort(bins.cliBin);
            }
          }
          return yield* buildStatus();
        }),
      );
    }),

    start: Effect.fn("WebCodexHub.start")(() => lifecycleLock.withPermits(1)(startLocked())),
    stop: Effect.fn("WebCodexHub.stop")(() => lifecycleLock.withPermits(1)(stopLocked())),
    restart: Effect.fn("WebCodexHub.restart")(() =>
      lifecycleLock.withPermits(1)(
        Effect.gen(function* () {
          yield* stopLocked();
          return yield* startLocked();
        }),
      ),
    ),

    installOrUpgrade: Effect.fn("WebCodexHub.installOrUpgrade")((input) =>
      lifecycleLock.withPermits(1)(installOrUpgradeLocked(input)),
    ),

    createPairingCode: Effect.fn("WebCodexHub.createPairingCode")(function* (
      input?: WebCodexHubCreatePairingCodeInput,
    ) {
      const bins = yield* resolveInstalledBinaries();
      if (bins === null) {
        return yield* new WebCodexHubRpcError({ reason: "not_installed" });
      }
      if (hubState !== "running") {
        return yield* new WebCodexHubRpcError({ reason: "not_running" });
      }
      const username = (input?.username ?? hubConfig.username).trim();
      if (!VALID_USERNAME.test(username)) {
        return yield* new WebCodexHubRpcError({
          reason: "invalid_config",
          detail: "Invalid username for pairing code.",
        });
      }
      const ttlSecs = Math.max(60, Math.min(3600, input?.ttlSecs ?? DEFAULT_PAIRING_TTL_SECS));
      const res = yield* runSubprocess(
        bins.cliBin,
        [
          "pairing",
          "create",
          "--server-url",
          loopbackEndpointOf(),
          "--env-file",
          envFilePath,
          "--username",
          username,
          "--ttl-secs",
          String(ttlSecs),
          "--json",
        ],
        { env: cleanLoopbackEnv(hostEnv), cwd: hubRootDir, timeoutMs: 20_000 },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new WebCodexHubRpcError({
              reason: "pairing_failed",
              detail: cause.message,
            }),
        ),
      );
      if (res.code !== 0) {
        const detail = redactLogLine((res.stderr || res.stdout).trim()).slice(0, 300);
        return yield* new WebCodexHubRpcError({
          reason: "pairing_failed",
          detail: detail || `exit code ${res.code}`,
        });
      }
      const parsed = asRecord(parseJsonSafe(res.stdout));
      const pairingCode =
        (typeof parsed?.pairing_code === "string" ? parsed.pairing_code.trim() : undefined) ??
        WEBCODEX_PAIR_TOKEN_RE.exec(res.stdout)?.[0];
      if (!pairingCode) {
        return yield* new WebCodexHubRpcError({
          reason: "pairing_failed",
          detail: "WebCodex did not return a pairing code.",
        });
      }
      const nowUtc = yield* DateTime.now;
      const expiresAt =
        typeof parsed?.expires_at === "string"
          ? parsed.expires_at
          : DateTime.formatIso(DateTime.add(nowUtc, { seconds: ttlSecs }));
      const runnerEndpoint = resolveRunnerEndpoint(hubConfig);
      const { macCommand, linuxCommand } = buildRunnerEnrollCommands(runnerEndpoint, pairingCode);
      return {
        pairingCode,
        expiresAt,
        ttlSecs,
        username,
        runnerEndpoint,
        macCommand,
        linuxCommand,
      };
    }),

    listRunnersAndProjects: Effect.fn("WebCodexHub.listRunnersAndProjects")(function* () {
      const bins = yield* resolveInstalledBinaries();
      // Prefer managed Hub CLI ops queries when the built-in Hub is running.
      if (bins !== null && hubState === "running") {
        const endpoint = loopbackEndpointOf();
        const env = cleanLoopbackEnv(hostEnv);
        const [runnersRes, projectsRes] = yield* Effect.all(
          [
            runSubprocess(
              bins.cliBin,
              ["ops", "runners", "--server-url", endpoint, "--env-file", envFilePath, "--json"],
              { env, cwd: hubRootDir, timeoutMs: 15_000 },
            ).pipe(Effect.option),
            runSubprocess(
              bins.cliBin,
              ["ops", "projects", "--server-url", endpoint, "--env-file", envFilePath, "--json"],
              { env, cwd: hubRootDir, timeoutMs: 15_000 },
            ).pipe(Effect.option),
          ],
          { concurrency: 2 },
        );
        const runnersJson =
          Option.isSome(runnersRes) && runnersRes.value.code === 0
            ? parseJsonSafe(runnersRes.value.stdout)
            : undefined;
        const projectsJson =
          Option.isSome(projectsRes) && projectsRes.value.code === 0
            ? parseJsonSafe(projectsRes.value.stdout)
            : undefined;
        if (runnersJson !== undefined || projectsJson !== undefined) {
          return parseRunnersAndProjectsPayload(runnersJson, projectsJson);
        }
      }
      // Fallback: query configured RemoteWorkspace HTTP API directly (works for external servers too).
      if (Option.isSome(remoteWorkspace)) {
        const active = yield* remoteWorkspace.value.getActiveConnection();
        if (active !== undefined) {
          const [statusJson, projectsJson] = yield* Effect.all(
            [
              Effect.scoped(
                httpClient
                  .execute(
                    HttpClientRequest.post(`${active.origin}/api/runtime/status`).pipe(
                      HttpClientRequest.bearerToken(active.token),
                      HttpClientRequest.bodyJsonUnsafe({}),
                    ),
                  )
                  .pipe(
                    Effect.flatMap((res) =>
                      res.status >= 200 && res.status < 300 ? res.json : Effect.undefined,
                    ),
                  ),
              ).pipe(
                Effect.provideService(
                  FetchHttpClient.RequestInit,
                  directRequestInitForOrigin(active.origin, { redirect: "error" }),
                ),
                Effect.timeoutOption("10 seconds"),
                Effect.map((opt) => Option.getOrUndefined(opt)),
                Effect.orElseSucceed(() => undefined),
              ),
              Effect.scoped(
                httpClient
                  .execute(
                    HttpClientRequest.post(`${active.origin}/api/tools/call`).pipe(
                      HttpClientRequest.bearerToken(active.token),
                      HttpClientRequest.bodyJsonUnsafe({ tool: "list_projects", params: {} }),
                    ),
                  )
                  .pipe(
                    Effect.flatMap((res) =>
                      res.status >= 200 && res.status < 300 ? res.json : Effect.undefined,
                    ),
                  ),
              ).pipe(
                Effect.provideService(
                  FetchHttpClient.RequestInit,
                  directRequestInitForOrigin(active.origin, { redirect: "error" }),
                ),
                Effect.timeoutOption("10 seconds"),
                Effect.map((opt) => Option.getOrUndefined(opt)),
                Effect.orElseSucceed(() => undefined),
              ),
            ],
            { concurrency: 2 },
          );
          if (statusJson !== undefined || projectsJson !== undefined) {
            return parseRunnersAndProjectsPayload(statusJson, projectsJson);
          }
        }
      }
      return { runners: [], projects: [] };
    }),

    revokeRunner: Effect.fn("WebCodexHub.revokeRunner")(function* (
      input: WebCodexHubRevokeRunnerInput,
    ) {
      const runnerId = input.runnerId.trim();
      if (!VALID_RUNNER_ID.test(runnerId)) {
        return yield* new WebCodexHubRpcError({
          reason: "revoke_failed",
          detail: "Invalid runner ID.",
        });
      }
      const bins = yield* resolveInstalledBinaries();
      if (bins === null) {
        return yield* new WebCodexHubRpcError({ reason: "not_installed" });
      }
      if (hubState !== "running") {
        return yield* new WebCodexHubRpcError({ reason: "not_running" });
      }
      const endpoint = loopbackEndpointOf();
      const env = yield* adminCommandEnv();
      const listRes = yield* runSubprocess(
        bins.cliBin,
        ["runner-tokens", "list", "--server-url", endpoint, "--username", hubConfig.username],
        { env, cwd: hubRootDir, timeoutMs: 15_000 },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new WebCodexHubRpcError({
              reason: "revoke_failed",
              detail: cause.message,
            }),
        ),
      );
      if (listRes.code !== 0) {
        const detail = redactLogLine((listRes.stderr || listRes.stdout).trim()).slice(0, 300);
        return yield* new WebCodexHubRpcError({
          reason: "revoke_failed",
          detail: detail || `exit code ${listRes.code}`,
        });
      }
      const parsed = parseJsonSafe(listRes.stdout);
      const rows = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.tokens)
          ? (asRecord(parsed)?.tokens as unknown[])
          : [];
      const matchingTokenIds: string[] = [];
      for (const row of rows) {
        const rec = asRecord(row);
        if (!rec) continue;
        const clientId = rec.client_id ?? rec.runner_id ?? rec.agent_id;
        const tokenId = rec.token_id ?? rec.id;
        if (clientId === runnerId && typeof tokenId === "string" && tokenId.length > 0) {
          matchingTokenIds.push(tokenId);
        }
      }
      let revokedCount = 0;
      for (const tokenId of matchingTokenIds) {
        const revokeRes = yield* runSubprocess(
          bins.cliBin,
          [
            "runner-tokens",
            "revoke",
            "--server-url",
            endpoint,
            "--username",
            hubConfig.username,
            "--token-id",
            tokenId,
          ],
          { env, cwd: hubRootDir, timeoutMs: 15_000 },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new WebCodexHubRpcError({
                reason: "revoke_failed",
                detail: cause.message,
              }),
          ),
        );
        if (revokeRes.code === 0) {
          revokedCount += 1;
        }
      }
      appendLog("hub", `revoked ${revokedCount} runner token(s) for ${runnerId}`);
      return { revokedCount };
    }),
  });
});

export const layer = Layer.effect(WebCodexHub, make()).pipe(Layer.provide(FetchHttpClient.layer));
