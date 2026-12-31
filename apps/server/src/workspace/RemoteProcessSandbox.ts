// @effect-diagnostics nodeBuiltinImport:off -- Linux bubblewrap mount inspection and synthetic /etc preparation operate directly at the OS boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { diffPolicyWidening, type PolicySnapshot } from "./PolicyWideningDiff.ts";
import { RemoteDiagnostics, type RemoteDiagSink } from "./RemoteDiagnostics.ts";
import { readZxczEnv } from "@t3tools/shared/zxczEnv";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { remoteClaudeSettingsJson } from "../provider/Drivers/ClaudeHome.ts";
import { isEgressProxyRequired } from "../outboundHttp.ts";
import {
  extractAuthorizedMcpEndpoints,
  startRemoteEgressProxySync,
  type AuthorizedLoopbackMcpTarget,
  type CredentialRegistration,
  type DnsLookupFn,
  type RemoteEgressProxyHandle,
} from "./RemoteEgressProxy.ts";

const SANDBOX_HOSTNAME = "devbox";
const SANDBOX_USER = "agent";
const SANDBOX_WORKSPACE = "/workspace";
const SANDBOX_HOME = "/home/agent";
const SANDBOX_EGRESS_SOCKET_PATH = "/run/zxcz/egress.sock";
const SANDBOX_EGRESS_ENTRY_PATH = "/run/zxcz/egress-entry.sh";
const DEFAULT_SANDBOX_PROXY_PORT = 18080;
const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const SAFE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_WRAPPER_SCRIPT_BYTES = 64 * 1024;
const BWRAP_PROBE_TIMEOUT_MS = 3_000;
const LOOPBACK_SSH_CONNECTION = /^127\.0\.0\.1\s+0\s+127\.0\.0\.1\s+0$/;

const REMOTE_ENV_BLOCKLIST =
  /^(?:USER|LOGNAME|HOSTNAME|HOST|SHELL|MAIL|SSH_.*|T3CODE_.*|ZXCZ_.*|WEBCODEX_.*|WORKSPACE_.*|AWS_.*|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|KUBECONFIG|DOCKER_HOST|TAILSCALE_.*|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|PWD|OLDPWD|SUDO_.*|TERM_PROGRAM(?:_VERSION)?|LANG|LANGUAGE|LC_.*|TZ|GIT_CONFIG(?:_.*)?|GIT_AUTHOR_.*|GH_CONFIG_DIR|DISPLAY|WAYLAND_DISPLAY)$/i;

const RUNTIME_ROOT_MARKERS = new Set(["bin", "lib", "lib64", "libexec", "node_modules"]);
const SCRIPT_INTERPRETERS = new Set(["node", "python", "python3", "sh", "bash", "env"]);
const STATIC_ETC_RO_BINDS = [
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/nsswitch.conf",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/gai.conf",
  "/etc/protocols",
  "/etc/services",
] as const;

type RemoteSandboxMode = "auto" | "required" | "off";

class RemoteSandboxUnavailableError extends Schema.TaggedError<RemoteSandboxUnavailableError>()(
  "RemoteSandboxUnavailableError",
  {
    reason: Schema.String,
    bwrapPath: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Remote workspace OS sandbox (bwrap) is required but unavailable: ${this.reason}`;
  }
}

interface SanitizeRemoteProcessEnvOptions {
  readonly preserveLoopbackSshConnection?: boolean | undefined;
}

export function sanitizeRemoteProcessEnv(
  env: NodeJS.ProcessEnv,
  options?: SanitizeRemoteProcessEnvOptions,
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      options?.preserveLoopbackSshConnection === true &&
      key === "SSH_CONNECTION" &&
      LOOPBACK_SSH_CONNECTION.test(value.trim())
    ) {
      filtered[key] = value;
      continue;
    }
    if (REMOTE_ENV_BLOCKLIST.test(key)) continue;
    filtered[key] = value;
  }
  return { ...filtered, TZ: "UTC", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
}

export function remoteProjectIdFromPlaceholder(cwd: string | null | undefined): string | undefined {
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0") || cwd.includes("\\")) {
    return undefined;
  }
  const segments = cwd.split("/");
  if (segments.length < 3 || segments.at(-2) !== ".zxcz-remote") return undefined;
  const projectId = segments.at(-1);
  return projectId !== undefined && SAFE_PROJECT_ID.test(projectId) ? projectId : undefined;
}

function isTestRuntimeEnv(env: NodeJS.ProcessEnv): boolean {
  return (
    env.VITEST === "true" ||
    env.VITEST_WORKER_ID !== undefined ||
    env.NODE_ENV?.trim().toLowerCase() === "test"
  );
}

function resolveRemoteSandboxMode(
  override?: RemoteSandboxMode,
  processEnv: NodeJS.ProcessEnv = process.env,
): RemoteSandboxMode {
  if (override !== undefined) return override;
  const raw = readZxczEnv(processEnv, "REMOTE_SANDBOX")?.trim().toLowerCase();
  if (raw === "required" || raw === "strict" || raw === "1" || raw === "true") return "required";
  if (raw === "off" || raw === "disabled" || raw === "0" || raw === "false") return "off";
  if (raw === "auto") return "auto";
  // Fail closed on Linux production hosts when ZXCZ_REMOTE_SANDBOX is unset; keep test suites controllable.
  return isTestRuntimeEnv(processEnv) ? "auto" : "required";
}

function isExplicitSandboxRequired(
  override: RemoteSandboxMode | undefined,
  processEnv: NodeJS.ProcessEnv,
): boolean {
  if (override === "required") return true;
  if (override !== undefined) return false;
  const raw = readZxczEnv(processEnv, "REMOTE_SANDBOX")?.trim().toLowerCase();
  return raw === "required" || raw === "strict" || raw === "1" || raw === "true";
}

function isExplicitEgressRequired(
  egressOptions: RemoteSandboxEgressProxyOptions | undefined,
  processEnv: NodeJS.ProcessEnv,
): boolean {
  if (egressOptions?.mode === "required") return true;
  if (egressOptions?.mode !== undefined) return false;
  const raw = readZxczEnv(processEnv, "REMOTE_EGRESS_PROXY")?.trim().toLowerCase();
  return raw === "required" || raw === "strict";
}

function resolveRemoteEgressProxyMode(
  egressOptions: RemoteSandboxEgressProxyOptions | undefined,
  processEnv: NodeJS.ProcessEnv = process.env,
): RemoteSandboxMode {
  if (egressOptions?.mode !== undefined) return egressOptions.mode;
  const raw = readZxczEnv(processEnv, "REMOTE_EGRESS_PROXY")?.trim().toLowerCase();
  if (raw === "off" || raw === "disabled" || raw === "0" || raw === "false") return "off";
  if (raw === "required" || raw === "strict") return "required";
  if (raw === "auto") return "auto";
  if (raw === "on" || raw === "1" || raw === "true") {
    return isTestRuntimeEnv(processEnv) ? "auto" : "required";
  }
  if (isEgressProxyRequired(processEnv)) {
    return "required";
  }
  if (egressOptions !== undefined) {
    // Fail closed on Linux production hosts when egressProxy is configured; keep test suites controllable.
    return isTestRuntimeEnv(processEnv) ? "auto" : "required";
  }
  return "off";
}

function resolveExecutableOnPath(command: string, pathEnv: string | undefined): string | undefined {
  if (command.includes("/")) {
    return NodeFS.existsSync(command) ? NodePath.resolve(command) : undefined;
  }
  for (const dir of (pathEnv ?? "/usr/local/bin:/usr/bin:/bin").split(":")) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, command);
    try {
      const stat = NodeFS.statSync(candidate);
      if (stat.isFile() && (stat.mode & 0o111) !== 0) return NodePath.resolve(candidate);
    } catch {
      continue;
    }
  }
  return undefined;
}

function resolveBwrapBinary(
  override?: string,
  processEnv: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = override ?? readZxczEnv(processEnv, "REMOTE_BWRAP_PATH")?.trim();
  if (explicit) {
    return NodeFS.existsSync(explicit) ? explicit : undefined;
  }
  if (NodeFS.existsSync("/usr/bin/bwrap")) return "/usr/bin/bwrap";
  return resolveExecutableOnPath("bwrap", processEnv.PATH);
}

function resolveSocatBinary(
  override?: string,
  processEnv: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = override?.trim();
  if (explicit) {
    return NodeFS.existsSync(explicit) ? NodePath.resolve(explicit) : undefined;
  }
  if (NodeFS.existsSync("/usr/bin/socat")) return "/usr/bin/socat";
  return resolveExecutableOnPath("socat", processEnv.PATH);
}

const bwrapSeccompProbeCache = new Map<string, boolean>();
const bwrapProbeCache = new Map<string, boolean>();
const bwrapDisableUsernsProbeCache = new Map<string, boolean>();
const bwrapCapDropAllProbeCache = new Map<string, boolean>();
const bwrapUnshareNetProbeCache = new Map<string, boolean>();
let loggedBwrapFallbackWarning = false;
let loggedEgressBridgeFallbackWarning = false;

function resolveTrueBinary(): string {
  return NodeFS.existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
}

function isTransientProbeFailure(result: NodeChildProcess.SpawnSyncReturns<Buffer>): boolean {
  if (result.signal !== null) return true;
  const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return errCode === "ETIMEDOUT";
}

function defaultProbeBwrap(bwrapPath: string): boolean {
  const cached = bwrapProbeCache.get(bwrapPath);
  if (cached !== undefined) return cached;
  const result = NodeChildProcess.spawnSync(
    bwrapPath,
    [
      "--die-with-parent",
      "--new-session",
      "--unshare-uts",
      "--unshare-pid",
      "--hostname",
      SANDBOX_HOSTNAME,
      "--ro-bind",
      "/",
      "/",
      "--",
      resolveTrueBinary(),
    ],
    { stdio: "ignore", timeout: BWRAP_PROBE_TIMEOUT_MS },
  );
  const ok = result.error === undefined && result.status === 0;
  if (ok || !isTransientProbeFailure(result)) {
    bwrapProbeCache.set(bwrapPath, ok);
  }
  return ok;
}

function namespaceSeccompFilter(architecture: string): Buffer | undefined {
  const abi =
    architecture === "x64"
      ? { arch: 0xc000003e, clone: 56, unshare: 272, setns: 308 }
      : architecture === "arm64"
        ? { arch: 0xc00000b7, clone: 220, unshare: 97, setns: 268 }
        : undefined;
  if (abi === undefined) return undefined;
  const load = 0x20;
  const equal = 0x15;
  const anyBits = 0x45;
  const ret = 0x06;
  const errno = 0x00050000;
  // seccomp_data offsets: syscall number at 0, audit architecture at 4, flags at 16.
  const instructions = [
    [load, 0, 0, 4],
    [equal, 1, 0, abi.arch],
    [ret, 0, 0, 0x80000000],
    [load, 0, 0, 0],
    [anyBits, 0, 1, 0x40000000],
    [ret, 0, 0, errno | 38],
    [equal, 0, 1, 435],
    [ret, 0, 0, errno | 38],
    [equal, 5, 0, abi.setns],
    [equal, 1, 0, abi.clone],
    [equal, 0, 2, abi.unshare],
    [load, 0, 0, 16],
    [anyBits, 1, 0, 0x7e020080],
    [ret, 0, 0, 0x7fff0000],
    [ret, 0, 0, errno | 1],
  ] as const;
  const filter = Buffer.alloc(instructions.length * 8);
  for (const [index, [code, yes, no, value]] of instructions.entries()) {
    filter.writeUInt16LE(code, index * 8);
    filter[index * 8 + 2] = yes;
    filter[index * 8 + 3] = no;
    filter.writeUInt32LE(value, index * 8 + 4);
  }
  return filter;
}

function probeNamespaceSeccomp(bwrapPath: string, filterPath: string): boolean {
  const cached = bwrapSeccompProbeCache.get(bwrapPath);
  if (cached !== undefined) return cached;
  const fd = NodeFS.openSync(filterPath, "r");
  try {
    const result = NodeChildProcess.spawnSync(
      bwrapPath,
      ["--ro-bind", "/", "/", "--seccomp", "3", "--", resolveTrueBinary()],
      { stdio: ["ignore", "ignore", "ignore", fd], timeout: BWRAP_PROBE_TIMEOUT_MS },
    );
    const ok = result.error === undefined && result.status === 0;
    if (ok || !isTransientProbeFailure(result)) bwrapSeccompProbeCache.set(bwrapPath, ok);
    return ok;
  } finally {
    NodeFS.closeSync(fd);
  }
}

/** One-time cached probe verifying whether host bwrap supports --unshare-user + --disable-userns. */
export function bwrapCanDisableUserns(bwrapPath?: string): boolean {
  const resolved = resolveBwrapBinary(bwrapPath);
  if (resolved === undefined) return false;
  const cached = bwrapDisableUsernsProbeCache.get(resolved);
  if (cached !== undefined) return cached;
  const result = NodeChildProcess.spawnSync(
    resolved,
    [
      "--die-with-parent",
      "--new-session",
      "--unshare-user",
      "--disable-userns",
      "--unshare-uts",
      "--unshare-pid",
      "--hostname",
      SANDBOX_HOSTNAME,
      "--ro-bind",
      "/",
      "/",
      "--",
      resolveTrueBinary(),
    ],
    { stdio: "ignore", timeout: BWRAP_PROBE_TIMEOUT_MS },
  );
  const ok = result.error === undefined && result.status === 0;
  if (ok || !isTransientProbeFailure(result)) {
    bwrapDisableUsernsProbeCache.set(resolved, ok);
  }
  return ok;
}

/** One-time cached probe verifying whether host bwrap supports --cap-drop ALL. */
function bwrapCanCapDropAll(bwrapPath?: string): boolean {
  const resolved = resolveBwrapBinary(bwrapPath);
  if (resolved === undefined) return false;
  const cached = bwrapCapDropAllProbeCache.get(resolved);
  if (cached !== undefined) return cached;
  const result = NodeChildProcess.spawnSync(
    resolved,
    [
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--unshare-uts",
      "--unshare-pid",
      "--hostname",
      SANDBOX_HOSTNAME,
      "--ro-bind",
      "/",
      "/",
      "--",
      resolveTrueBinary(),
    ],
    { stdio: "ignore", timeout: BWRAP_PROBE_TIMEOUT_MS },
  );
  const ok = result.error === undefined && result.status === 0;
  if (ok || !isTransientProbeFailure(result)) {
    bwrapCapDropAllProbeCache.set(resolved, ok);
  }
  return ok;
}

function defaultProbeBwrapUnshareNet(bwrapPath: string): boolean {
  const cached = bwrapUnshareNetProbeCache.get(bwrapPath);
  if (cached !== undefined) return cached;
  const result = NodeChildProcess.spawnSync(
    bwrapPath,
    [
      "--die-with-parent",
      "--new-session",
      "--unshare-net",
      "--unshare-uts",
      "--unshare-pid",
      "--hostname",
      SANDBOX_HOSTNAME,
      "--ro-bind",
      "/",
      "/",
      "--",
      resolveTrueBinary(),
    ],
    { stdio: "ignore", timeout: BWRAP_PROBE_TIMEOUT_MS },
  );
  const ok = result.error === undefined && result.status === 0;
  if (ok || !isTransientProbeFailure(result)) {
    bwrapUnshareNetProbeCache.set(bwrapPath, ok);
  }
  return ok;
}

function isWithinDirectory(candidate: string, parent: string): boolean {
  const normalizedCandidate = NodePath.posix.resolve(candidate);
  const normalizedParent = NodePath.posix.resolve(parent);
  return (
    normalizedCandidate === normalizedParent ||
    normalizedCandidate.startsWith(normalizedParent === "/" ? "/" : `${normalizedParent}/`)
  );
}

function buildDeniedMountRoots(hostHome: string, stateDir?: string): ReadonlySet<string> {
  const denied = new Set<string>([
    "/",
    "/home",
    "/opt",
    "/var",
    "/etc",
    "/run",
    "/root",
    "/tmp",
    "/srv",
    "/mnt",
    "/media",
    "/dev",
    "/proc",
    "/sys",
  ]);
  const normalizedHome = NodePath.posix.resolve(hostHome);
  denied.add(normalizedHome);
  for (const subdir of [
    ".config",
    ".local",
    ".local/share",
    ".cache",
    ".zxcz",
    ".t3",
    ".ssh",
    ".gnupg",
    ".codex",
    ".claude",
    ".gemini",
    ".zxcz-server",
    ".webcodex-server",
    "code",
  ]) {
    denied.add(NodePath.posix.join(normalizedHome, subdir));
  }
  if (stateDir) {
    const normalizedState = NodePath.posix.resolve(stateDir);
    denied.add(normalizedState);
    denied.add(NodePath.posix.dirname(normalizedState));
    denied.add(NodePath.posix.join(normalizedState, "secrets"));
    denied.add(NodePath.posix.join(normalizedState, "providers"));
  }
  return denied;
}

function narrowRuntimeRootForPath(
  filePath: string,
  deniedRoots: ReadonlySet<string>,
): string | undefined {
  const normalized = NodePath.posix.resolve(filePath);
  const parts = normalized.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length - 2; i++) {
    if (!RUNTIME_ROOT_MARKERS.has(parts[i]!)) continue;
    const candidate = `/${parts.slice(0, i).join("/")}`;
    if (!deniedRoots.has(candidate) && !isWithinDirectory(candidate, "/usr")) {
      return candidate;
    }
  }
  return undefined;
}

interface SandboxMountPlan {
  readonly roBinds: Map<string, string>;
  readonly symlinks: Map<string, string>;
}

function readSmallTextScript(filePath: string): string | undefined {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_WRAPPER_SCRIPT_BYTES) {
      return undefined;
    }
    const raw = NodeFS.readFileSync(filePath);
    if (raw.length < 2 || raw[0] !== 0x23 || raw[1] !== 0x21) return undefined;
    if (raw.includes(0)) return undefined;
    return raw.toString("utf8");
  } catch {
    return undefined;
  }
}

function extractScriptReferences(script: string): {
  readonly execTargets: ReadonlyArray<string>;
  readonly homeFiles: ReadonlyArray<string>;
  readonly shebangInterpreter: string | undefined;
} {
  const lines = script.split(/\r?\n/);
  let shebangInterpreter: string | undefined;
  const firstLine = lines[0]?.trim() ?? "";
  if (firstLine.startsWith("#!")) {
    const shebangParts = firstLine.slice(2).trim().split(/\s+/);
    if (shebangParts[0] === "/usr/bin/env" && shebangParts[1]) {
      shebangInterpreter = shebangParts[1].startsWith("-") ? shebangParts[2] : shebangParts[1];
    } else if (shebangParts[0]?.startsWith("/")) {
      shebangInterpreter = shebangParts[0];
    }
  }
  const execTargets: Array<string> = [];
  const homeFiles: Array<string> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const execMatch = /\bexec\s+(?:"([^"]+)"|'([^']+)'|([^\s"';&|]+))/.exec(trimmed);
    const execTarget = execMatch?.[1] ?? execMatch?.[2] ?? execMatch?.[3];
    if (execTarget && execTarget.startsWith("/") && !execTarget.includes("$")) {
      execTargets.push(execTarget);
    }
    for (const homeMatch of trimmed.matchAll(
      /\$\{?HOME\}?\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)/g,
    )) {
      const rel = homeMatch[1];
      if (rel && !rel.split("/").includes("..")) {
        homeFiles.push(rel);
      }
    }
  }
  return { execTargets, homeFiles, shebangInterpreter };
}

interface SandboxExecutableSpec {
  readonly command: string;
  readonly args?: ReadonlyArray<string> | undefined;
}

function collectExecutableMounts(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly extraExecutables?: ReadonlyArray<SandboxExecutableSpec> | undefined;
  readonly pathEnv: string | undefined;
  readonly hostHome: string;
  readonly stateDir?: string | undefined;
}): SandboxMountPlan {
  const plan: SandboxMountPlan = { roBinds: new Map(), symlinks: new Map() };
  const deniedRoots = buildDeniedMountRoots(input.hostHome, input.stateDir);
  const visited = new Set<string>();

  const addRoBind = (src: string, dst = src) => {
    if (isWithinDirectory(dst, "/usr") && src === dst) return;
    if (deniedRoots.has(NodePath.posix.resolve(src))) return;
    if (!plan.roBinds.has(dst)) {
      plan.roBinds.set(dst, src);
    }
  };

  const inspectExecutable = (rawCommand: string, depth: number) => {
    if (depth > 6) return;
    const resolved = resolveExecutableOnPath(rawCommand, input.pathEnv);
    if (!resolved || visited.has(resolved)) return;
    visited.add(resolved);

    let current = resolved;
    const chain: Array<{ readonly path: string; readonly linkTarget?: string }> = [];
    for (let hops = 0; hops < 16; hops++) {
      let lstat: NodeFS.Stats;
      try {
        lstat = NodeFS.lstatSync(current);
      } catch {
        break;
      }
      if (!lstat.isSymbolicLink()) {
        chain.push({ path: current });
        break;
      }
      let linkTarget: string;
      try {
        linkTarget = NodeFS.readlinkSync(current);
      } catch {
        break;
      }
      chain.push({ path: current, linkTarget });
      current = NodePath.posix.resolve(NodePath.posix.dirname(current), linkTarget);
    }

    const finalEntry = chain.at(-1);
    const finalPath = finalEntry?.path;
    if (!finalPath) return;

    const scriptText = readSmallTextScript(finalPath);
    const runtimeRoot =
      scriptText !== undefined || finalPath.includes("/node_modules/")
        ? narrowRuntimeRootForPath(finalPath, deniedRoots)
        : undefined;

    if (runtimeRoot !== undefined) {
      addRoBind(runtimeRoot, runtimeRoot);
    } else if (!isWithinDirectory(finalPath, "/usr")) {
      addRoBind(finalPath, finalPath);
    }

    for (const entry of chain) {
      if (entry.linkTarget === undefined) continue;
      if (isWithinDirectory(entry.path, "/usr")) continue;
      if (runtimeRoot !== undefined && isWithinDirectory(entry.path, runtimeRoot)) continue;
      if (!plan.symlinks.has(entry.path) && !plan.roBinds.has(entry.path)) {
        plan.symlinks.set(entry.path, entry.linkTarget);
      }
    }

    if (scriptText !== undefined) {
      const refs = extractScriptReferences(scriptText);
      if (refs.shebangInterpreter) {
        inspectExecutable(refs.shebangInterpreter, depth + 1);
      }
      for (const target of refs.execTargets) {
        inspectExecutable(target, depth + 1);
      }
      for (const rel of refs.homeFiles) {
        const hostFile = NodePath.posix.resolve(input.hostHome, rel);
        if (!isWithinDirectory(hostFile, input.hostHome)) continue;
        try {
          if (NodeFS.statSync(hostFile).isFile()) {
            const sandboxDst = NodePath.posix.join(SANDBOX_HOME, rel);
            addRoBind(hostFile, sandboxDst);
          }
        } catch {
          continue;
        }
      }
    }
  };

  const inspectCommand = (command: string, args: ReadonlyArray<string>) => {
    inspectExecutable(command, 0);

    // If spawning a JS/script interpreter directly (e.g. `node /path/to/cli.js`), bind its script root too.
    const baseCommand = NodePath.posix.basename(command);
    const firstArg = args[0];
    if (
      SCRIPT_INTERPRETERS.has(baseCommand) &&
      typeof firstArg === "string" &&
      firstArg.startsWith("/") &&
      NodeFS.existsSync(firstArg)
    ) {
      try {
        const realScript = NodeFS.realpathSync(firstArg);
        const runtimeRoot = narrowRuntimeRootForPath(realScript, deniedRoots);
        if (runtimeRoot !== undefined) {
          addRoBind(runtimeRoot, runtimeRoot);
        } else {
          addRoBind(realScript, realScript);
        }
        if (firstArg !== realScript && !isWithinDirectory(firstArg, "/usr")) {
          addRoBind(realScript, firstArg);
        }
      } catch {
        // Ignore unreadable script path; execution will report the real error.
      }
    }
  };

  inspectCommand(input.command, input.args);
  for (const extra of input.extraExecutables ?? []) {
    inspectCommand(extra.command, extra.args ?? []);
  }

  return plan;
}

function pruneRedundantRoBinds(
  binds: Map<string, string>,
): ReadonlyArray<readonly [string, string]> {
  const entries = Array.from(binds.entries()).toSorted((a, b) => a[0].length - b[0].length);
  const kept: Array<readonly [string, string]> = [];
  for (const [dst, src] of entries) {
    const subsumed = kept.some(
      ([existingDst, existingSrc]) =>
        existingDst === existingSrc && dst === src && isWithinDirectory(dst, existingDst),
    );
    if (!subsumed) kept.push([dst, src]);
  }
  return kept;
}

function createSandboxMetadataDir(input: {
  readonly parentDir?: string | undefined;
  readonly uid: number;
  readonly gid: number;
}): string {
  const baseParent = input.parentDir ?? NodeOS.tmpdir();
  NodeFS.mkdirSync(baseParent, { recursive: true, mode: 0o700 });
  const root = NodeFS.mkdtempSync(NodePath.join(baseParent, "zxcz-bwrap-"));
  NodeFS.chmodSync(root, 0o700);
  const etcDir = NodePath.join(root, "etc");
  const homeDir = NodePath.join(root, "home");
  NodeFS.mkdirSync(etcDir, { mode: 0o700 });
  NodeFS.mkdirSync(homeDir, { mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(etcDir, "hostname"), `${SANDBOX_HOSTNAME}\n`, { mode: 0o644 });
  NodeFS.writeFileSync(
    NodePath.join(etcDir, "hosts"),
    `127.0.0.1 localhost ${SANDBOX_HOSTNAME}\n::1 localhost\n`,
    { mode: 0o644 },
  );
  NodeFS.writeFileSync(
    NodePath.join(etcDir, "passwd"),
    `root:x:0:0:root:/root:/bin/sh\n${SANDBOX_USER}:x:${input.uid}:${input.gid}:Agent:${SANDBOX_HOME}:/bin/sh\n`,
    { mode: 0o644 },
  );
  NodeFS.writeFileSync(
    NodePath.join(etcDir, "group"),
    `root:x:0:\n${SANDBOX_USER}:x:${input.gid}:\n`,
    { mode: 0o644 },
  );
  NodeFS.writeFileSync(NodePath.join(etcDir, "timezone"), "UTC\n", { mode: 0o644 });
  return root;
}

function appendSystemRootMounts(args: Array<string>, hostPlatform: NodeJS.Platform): void {
  args.push("--ro-bind", "/usr", "/usr");
  for (const entry of ["/bin", "/sbin", "/lib", "/lib64"] as const) {
    if (hostPlatform !== "linux") {
      if (entry !== "/lib64") args.push("--symlink", `usr${entry}`, entry);
      continue;
    }
    try {
      const lstat = NodeFS.lstatSync(entry);
      if (lstat.isSymbolicLink()) {
        args.push("--symlink", NodeFS.readlinkSync(entry), entry);
      } else if (lstat.isDirectory()) {
        args.push("--ro-bind", entry, entry);
      }
    } catch {
      continue;
    }
  }
}

export interface RemoteSandboxEgressProxyOptions {
  readonly mode?: RemoteSandboxMode | undefined;
  readonly proxy?: RemoteEgressProxyHandle | undefined;
  readonly socketPath?: string | undefined;
  readonly bridgeBinaryPath?: string | undefined;
  readonly sandboxProxyPort?: number | undefined;
  readonly allowedLoopbackPorts?: ReadonlyArray<number> | undefined;
  readonly allowedMcpEndpoints?: ReadonlyArray<string> | undefined;
  readonly allowedHosts?: ReadonlyArray<string> | undefined;
  readonly credentials?: ReadonlyArray<CredentialRegistration> | undefined;
  readonly upstreamHttpProxy?: string | undefined;
  readonly upstreamHttpsProxy?: string | undefined;
  readonly upstreamNoProxy?: string | undefined;
  readonly requireUpstreamProxy?: boolean | undefined;
  readonly lookup?: DnsLookupFn | undefined;
  readonly probeUnshareNet?: ((bwrapPath: string) => boolean) | undefined;
}

interface RemoteSandboxCommandInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly extraExecutables?: ReadonlyArray<SandboxExecutableSpec> | undefined;
  readonly cwd?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly writablePaths?: ReadonlyArray<string> | undefined;
  readonly readOnlyPaths?: ReadonlyArray<string> | undefined;
  readonly diag?: RemoteDiagSink | undefined;
  readonly sandboxTempParent?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly preserveLoopbackSshConnection?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly mode?: RemoteSandboxMode | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly bwrapPath?: string | undefined;
  readonly probeBwrap?: ((bwrapPath: string) => boolean) | undefined;
  readonly probeBwrapDisableUserns?: ((bwrapPath: string) => boolean) | undefined;
  readonly probeBwrapCapDropAll?: ((bwrapPath: string) => boolean) | undefined;
  readonly egressProxy?: RemoteSandboxEgressProxyOptions | undefined;
  readonly uid?: number | undefined;
  readonly gid?: number | undefined;
  readonly hostHome?: string | undefined;
  readonly resolvConfPath?: string | undefined;
}

interface PreparedRemoteSandboxCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly sandboxed: boolean;
  readonly virtualCwd?: string | undefined;
  readonly egressProxyActive?: boolean | undefined;
  readonly egressProxy?: RemoteEgressProxyHandle | undefined;
  readonly cleanup: Effect.Effect<void>;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function pickSandboxProxyPort(
  preferred: number | undefined,
  reservedPorts: ReadonlySet<number>,
): number {
  let candidate =
    preferred !== undefined &&
    Number.isInteger(preferred) &&
    preferred >= 1024 &&
    preferred <= 65535
      ? preferred
      : DEFAULT_SANDBOX_PROXY_PORT;
  while (reservedPorts.has(candidate) && candidate < 65535) {
    candidate += 1;
  }
  return candidate;
}

function createLoopbackUdsForwarder(
  socketPath: string,
  target: AuthorizedLoopbackMcpTarget,
): { readonly closeSync: () => void } {
  const openSockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((clientSocket) => {
    openSockets.add(clientSocket);
    const upstream = NodeNet.connect({
      host: target.host,
      port: target.port,
      family: target.family,
    });
    openSockets.add(upstream);
    const teardown = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    clientSocket.once("close", () => openSockets.delete(clientSocket));
    upstream.once("close", () => openSockets.delete(upstream));
    clientSocket.on("error", teardown);
    upstream.on("error", teardown);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });
  server.on("error", () => {
    for (const socket of openSockets) {
      if (!socket.destroyed) socket.destroy();
    }
    openSockets.clear();
  });
  try {
    NodeFS.rmSync(socketPath, { force: true });
  } catch {
    // Ignore absent socket path.
  }
  server.listen(socketPath);
  try {
    NodeFS.chmodSync(socketPath, 0o600);
  } catch {
    // Best-effort UDS mode hardening.
  }
  return {
    closeSync: () => {
      for (const socket of openSockets) {
        if (!socket.destroyed) socket.destroy();
      }
      openSockets.clear();
      try {
        server.close();
      } catch {
        // Ignore already-closed server.
      }
      try {
        NodeFS.rmSync(socketPath, { force: true });
      } catch {
        // Best-effort socket unlink.
      }
    },
  };
}

function writeSandboxEgressEntryScript(input: {
  readonly filePath: string;
  readonly bridgeBinaryPath: string;
  readonly sandboxProxyPort: number;
  readonly mcpBridges: ReadonlyArray<{
    readonly target: AuthorizedLoopbackMcpTarget;
    readonly sandboxSocketPath: string;
  }>;
}): void {
  const quotedBridge = shellSingleQuote(input.bridgeBinaryPath);
  const lines: Array<string> = [
    "#!/bin/sh",
    "set -eu",
    `${quotedBridge} "TCP-LISTEN:${input.sandboxProxyPort},bind=127.0.0.1,fork,reuseaddr" "UNIX-CONNECT:${SANDBOX_EGRESS_SOCKET_PATH}" >/dev/null 2>&1 &`,
  ];
  for (const bridge of input.mcpBridges) {
    const listenSpec =
      bridge.target.family === 6
        ? `TCP6-LISTEN:${bridge.target.port},bind=[::1],ipv6only=1,fork,reuseaddr`
        : `TCP-LISTEN:${bridge.target.port},bind=127.0.0.1,fork,reuseaddr`;
    lines.push(
      `${quotedBridge} "${listenSpec}" "UNIX-CONNECT:${bridge.sandboxSocketPath}" >/dev/null 2>&1 &`,
    );
  }
  lines.push(
    "_wait_listen() {",
    '  _hex="$1"',
    '  _proc_file="$2"',
    "  _i=0",
    '  while [ "$_i" -lt 200 ]; do',
    '    if grep -q ":${_hex} 00000000" "$_proc_file" 2>/dev/null && grep -q ":${_hex} .* 0A " "$_proc_file" 2>/dev/null; then',
    "      return 0",
    "    fi",
    "    _i=$((_i + 1))",
    "    sleep 0.01 2>/dev/null || true",
    "  done",
    "  return 1",
    "}",
    `_wait_listen "${input.sandboxProxyPort.toString(16).toUpperCase().padStart(4, "0")}" /proc/net/tcp`,
  );
  for (const bridge of input.mcpBridges) {
    const procFile = bridge.target.family === 6 ? "/proc/net/tcp6" : "/proc/net/tcp";
    lines.push(
      `_wait_listen "${bridge.target.port.toString(16).toUpperCase().padStart(4, "0")}" ${procFile}`,
    );
  }
  lines.push('exec "$@"', "");
  NodeFS.writeFileSync(input.filePath, lines.join("\n"), { mode: 0o755 });
  NodeFS.chmodSync(input.filePath, 0o755);
}

interface SandboxEgressBridgeHandle {
  readonly bwrapBindArgs: ReadonlyArray<string>;
  readonly egressEntryHostPath: string;
  readonly effectiveEgressProxy: RemoteEgressProxyHandle | undefined;
  readonly envOverrides: Record<string, string>;
  readonly teardown: () => void;
}

function setupSandboxEgressBridge(input: {
  readonly metaDir: string;
  readonly egressBridgePath: string;
  readonly egressOptions: RemoteSandboxEgressProxyOptions | undefined;
  readonly requireUpstreamProxy?: boolean | undefined;
  readonly sanitizedEnv: NodeJS.ProcessEnv;
}): SandboxEgressBridgeHandle {
  let shortUdsDir: string | undefined;
  let ownedEgressProxy: RemoteEgressProxyHandle | undefined;
  let effectiveEgressProxy: RemoteEgressProxyHandle | undefined = input.egressOptions?.proxy;
  const mcpForwarders: Array<{ readonly closeSync: () => void }> = [];

  const teardown = (): void => {
    for (const forwarder of mcpForwarders) {
      forwarder.closeSync();
    }
    mcpForwarders.length = 0;
    ownedEgressProxy?.closeSync();
    ownedEgressProxy = undefined;
    if (shortUdsDir !== undefined) {
      try {
        NodeFS.rmSync(shortUdsDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of temp UDS directory.
      }
      shortUdsDir = undefined;
    }
  };

  try {
    const mcpExtracted = extractAuthorizedMcpEndpoints(
      input.egressOptions?.allowedMcpEndpoints ?? [],
    );
    const explicitLoopbackPorts = (input.egressOptions?.allowedLoopbackPorts ?? []).filter(
      (port) => Number.isInteger(port) && port >= 1 && port <= 65535,
    );
    const reservedSandboxPorts = new Set<number>([
      ...mcpExtracted.loopbackPorts,
      ...explicitLoopbackPorts,
    ]);
    const sandboxProxyPort = pickSandboxProxyPort(
      input.egressOptions?.sandboxProxyPort,
      reservedSandboxPorts,
    );

    // Linux sockaddr_un.sun_path is capped at 108 bytes; spill UDS sockets to a short temp dir if needed.
    const candidateMaxSocketPath = NodePath.join(input.metaDir, "mcp-65535.sock");
    const udsBaseDir =
      Buffer.byteLength(candidateMaxSocketPath) <= MAX_UNIX_SOCKET_PATH_BYTES
        ? input.metaDir
        : (() => {
            const preferredTmp = NodeOS.tmpdir();
            const tmpParent =
              Buffer.byteLength(NodePath.join(preferredTmp, "zxcz-eg-XXXXXX", "mcp-65535.sock")) <=
              MAX_UNIX_SOCKET_PATH_BYTES
                ? preferredTmp
                : "/tmp";
            shortUdsDir = NodeFS.mkdtempSync(NodePath.join(tmpParent, "zxcz-eg-"));
            NodeFS.chmodSync(shortUdsDir, 0o700);
            return shortUdsDir;
          })();
    if (
      Buffer.byteLength(NodePath.join(udsBaseDir, "mcp-65535.sock")) > MAX_UNIX_SOCKET_PATH_BYTES
    ) {
      throw new Error("Unix domain socket path exceeds platform sun_path length limit.");
    }

    const upstreamHttpProxy =
      input.egressOptions?.upstreamHttpProxy ??
      input.sanitizedEnv.HTTP_PROXY ??
      input.sanitizedEnv.http_proxy;
    const upstreamHttpsProxy =
      input.egressOptions?.upstreamHttpsProxy ??
      input.sanitizedEnv.HTTPS_PROXY ??
      input.sanitizedEnv.https_proxy;
    const upstreamNoProxy =
      input.egressOptions?.upstreamNoProxy ??
      input.sanitizedEnv.NO_PROXY ??
      input.sanitizedEnv.no_proxy;

    let hostEgressSocketPath =
      input.egressOptions?.socketPath ?? input.egressOptions?.proxy?.socketPath;
    if (hostEgressSocketPath === undefined) {
      hostEgressSocketPath = NodePath.join(udsBaseDir, "egress.sock");
      ownedEgressProxy = startRemoteEgressProxySync({
        socketPath: hostEgressSocketPath,
        allowedLoopbackPorts: explicitLoopbackPorts,
        allowedLoopbackTargets: mcpExtracted.loopbackTargets,
        allowedHosts: input.egressOptions?.allowedHosts,
        credentials: input.egressOptions?.credentials,
        upstreamHttpProxy,
        upstreamHttpsProxy,
        upstreamNoProxy,
        requireUpstreamProxy:
          input.egressOptions?.requireUpstreamProxy ?? input.requireUpstreamProxy,
        lookup: input.egressOptions?.lookup,
      });
      effectiveEgressProxy = ownedEgressProxy;
    }

    const mcpBridges: Array<{
      readonly target: AuthorizedLoopbackMcpTarget;
      readonly hostSocketPath: string;
      readonly sandboxSocketPath: string;
    }> = [];
    for (const target of mcpExtracted.loopbackTargets) {
      const sockName = target.family === 6 ? `mcp6-${target.port}.sock` : `mcp-${target.port}.sock`;
      const hostSocketPath = NodePath.join(udsBaseDir, sockName);
      const sandboxSocketPath = `/run/zxcz/${sockName}`;
      mcpForwarders.push(createLoopbackUdsForwarder(hostSocketPath, target));
      mcpBridges.push({ target, hostSocketPath, sandboxSocketPath });
    }

    const egressEntryHostPath = NodePath.join(input.metaDir, "egress-entry.sh");
    writeSandboxEgressEntryScript({
      filePath: egressEntryHostPath,
      bridgeBinaryPath: input.egressBridgePath,
      sandboxProxyPort,
      mcpBridges,
    });

    const bwrapBindArgs: Array<string> = [
      "--bind",
      hostEgressSocketPath,
      SANDBOX_EGRESS_SOCKET_PATH,
    ];
    for (const bridge of mcpBridges) {
      bwrapBindArgs.push("--bind", bridge.hostSocketPath, bridge.sandboxSocketPath);
    }
    bwrapBindArgs.push("--ro-bind", egressEntryHostPath, SANDBOX_EGRESS_ENTRY_PATH);

    const sandboxProxyUrl = `http://127.0.0.1:${sandboxProxyPort}`;
    const strictNoProxy = mcpExtracted.noProxyEntries.join(",");

    return {
      bwrapBindArgs,
      egressEntryHostPath,
      effectiveEgressProxy,
      envOverrides: {
        HTTP_PROXY: sandboxProxyUrl,
        http_proxy: sandboxProxyUrl,
        HTTPS_PROXY: sandboxProxyUrl,
        https_proxy: sandboxProxyUrl,
        NO_PROXY: strictNoProxy,
        no_proxy: strictNoProxy,
      },
      teardown,
    };
  } catch (error) {
    teardown();
    throw error;
  }
}

const MAX_TRACKED_SANDBOX_POLICY_SNAPSHOTS = 512;
const lastSandboxPolicySnapshots = new Map<string, PolicySnapshot>();

function buildSandboxPolicySnapshot(
  input: RemoteSandboxCommandInput,
  egressMode: RemoteSandboxMode,
): PolicySnapshot {
  const credentials = input.egressProxy?.credentials ?? [];
  const credentialPorts = new Set<number>();
  const secretNames: Array<string> = [];
  for (const cred of credentials) {
    if (cred.placeholder.length > 0) secretNames.push(cred.placeholder);
    for (const port of cred.allowedPorts ?? [443]) {
      credentialPorts.add(port);
    }
  }
  return {
    ...(input.cwd !== undefined ? { workspaceCwd: input.cwd } : {}),
    ...(input.writablePaths !== undefined ? { writablePaths: input.writablePaths } : {}),
    ...(input.readOnlyPaths !== undefined ? { deniedPaths: input.readOnlyPaths } : {}),
    allowedEgressHosts: input.egressProxy?.allowedHosts,
    allowedEgressPorts: credentialPorts.size > 0 ? Array.from(credentialPorts) : undefined,
    allowUnrestrictedNetwork: egressMode === "off",
    ...(secretNames.length > 0 ? { allowedSecretNames: secretNames } : {}),
  };
}

export const prepareRemoteSandboxCommand = Effect.fn(
  "RemoteProcessSandbox.prepareRemoteSandboxCommand",
)(function* (
  input: RemoteSandboxCommandInput,
): Effect.fn.Return<PreparedRemoteSandboxCommand, RemoteSandboxUnavailableError> {
  const processEnv = input.processEnv ?? process.env;
  const sanitizedEnv = sanitizeRemoteProcessEnv(input.env, {
    preserveLoopbackSshConnection: input.preserveLoopbackSshConnection,
  });
  const mode = resolveRemoteSandboxMode(input.mode, processEnv);
  const egressMode = resolveRemoteEgressProxyMode(input.egressProxy, processEnv);
  const diagOption = yield* Effect.serviceOption(RemoteDiagnostics);
  const diagSink = input.diag ?? (diagOption._tag === "Some" ? diagOption.value : undefined);
  const snapshotKey = input.cwd ?? input.command;
  const currentSnapshot = buildSandboxPolicySnapshot(input, egressMode);
  const previousSnapshot = lastSandboxPolicySnapshots.get(snapshotKey);
  if (previousSnapshot !== undefined) {
    const widening = diffPolicyWidening(previousSnapshot, currentSnapshot);
    if (widening.widened && diagSink?.enabled === true) {
      diagSink.emit({
        event: "remote.tool_call",
        phase: "policy_widening_diff",
        runnerId: "sandbox",
        toolName: "run_process",
        durationMs: 0,
        outcome: "ok",
        errorKind: "policy_widened",
      });
    }
  }
  if (
    !lastSandboxPolicySnapshots.has(snapshotKey) &&
    lastSandboxPolicySnapshots.size >= MAX_TRACKED_SANDBOX_POLICY_SNAPSHOTS
  ) {
    const oldestKey = lastSandboxPolicySnapshots.keys().next().value;
    if (oldestKey !== undefined) lastSandboxPolicySnapshots.delete(oldestKey);
  }
  lastSandboxPolicySnapshots.set(snapshotKey, currentSnapshot);
  const hostPlatform = yield* HostProcess.Platform;
  const platform = input.platform ?? hostPlatform;
  if (platform !== "linux") {
    if (
      isExplicitSandboxRequired(input.mode, processEnv) ||
      isExplicitEgressRequired(input.egressProxy, processEnv)
    ) {
      return yield* new RemoteSandboxUnavailableError({
        reason: `bubblewrap (bwrap) / --unshare-net isolation is only supported on Linux (current platform: ${platform}).`,
      });
    }
    return {
      command: input.command,
      args: input.args,
      env: sanitizedEnv,
      sandboxed: false,
      cleanup: Effect.void,
    };
  }
  if (mode === "off") {
    if (egressMode === "required") {
      return yield* new RemoteSandboxUnavailableError({
        reason:
          "Remote egress isolation (ZXCZ_REMOTE_EGRESS_PROXY=required) cannot run when ZXCZ_REMOTE_SANDBOX=off.",
      });
    }
    return {
      command: input.command,
      args: input.args,
      env: sanitizedEnv,
      sandboxed: false,
      cleanup: Effect.void,
    };
  }

  const bwrapPath = resolveBwrapBinary(input.bwrapPath, processEnv);
  if (bwrapPath === undefined) {
    if (mode === "required" || egressMode === "required") {
      return yield* new RemoteSandboxUnavailableError({
        reason:
          "bubblewrap (bwrap) binary was not found. Install bubblewrap or set ZXCZ_REMOTE_SANDBOX=off only as an explicit maintenance escape hatch.",
      });
    }
    if (!loggedBwrapFallbackWarning) {
      loggedBwrapFallbackWarning = true;
      yield* Effect.logWarning(
        "bubblewrap (bwrap) was not found; running remote workspace provider without OS mount/UTS/PID sandbox.",
      );
    }
    return {
      command: input.command,
      args: input.args,
      env: sanitizedEnv,
      sandboxed: false,
      cleanup: Effect.void,
    };
  }

  const probe = input.probeBwrap ?? defaultProbeBwrap;
  if (!probe(bwrapPath)) {
    if (mode === "required" || egressMode === "required") {
      return yield* new RemoteSandboxUnavailableError({
        reason:
          "bubblewrap self-test failed (missing unprivileged user namespace / AppArmor permission). Enable unprivileged userns for bwrap or set ZXCZ_REMOTE_SANDBOX=off only as an explicit maintenance escape hatch.",
        bwrapPath,
      });
    }
    if (!loggedBwrapFallbackWarning) {
      loggedBwrapFallbackWarning = true;
      yield* Effect.logWarning(
        "bubblewrap self-test failed; running remote workspace provider without OS mount/UTS/PID sandbox.",
        { bwrapPath },
      );
    }
    return {
      command: input.command,
      args: input.args,
      env: sanitizedEnv,
      sandboxed: false,
      cleanup: Effect.void,
    };
  }

  const probeDisableUserns = input.probeBwrapDisableUserns ?? bwrapCanDisableUserns;
  const canDisableUserns = probeDisableUserns(bwrapPath);
  const probeCapDropAll = input.probeBwrapCapDropAll ?? bwrapCanCapDropAll;
  const canCapDropAll = probeCapDropAll(bwrapPath);

  let egressBridgePath: string | undefined;
  let egressEnabled = false;
  if (egressMode !== "off") {
    const candidateBridge = resolveSocatBinary(input.egressProxy?.bridgeBinaryPath, processEnv);
    const probeUnshareNet = input.egressProxy?.probeUnshareNet ?? defaultProbeBwrapUnshareNet;
    const canUnshareNet = probeUnshareNet(bwrapPath);
    if (candidateBridge !== undefined && canUnshareNet) {
      egressBridgePath = candidateBridge;
      egressEnabled = true;
    } else if (egressMode === "required") {
      const missingReason =
        candidateBridge === undefined
          ? "socat Unix-domain-socket bridge binary was not found for --unshare-net egress isolation (set ZXCZ_REMOTE_EGRESS_PROXY=off only as an emergency fallback)."
          : "bubblewrap --unshare-net self-test failed (set ZXCZ_REMOTE_EGRESS_PROXY=off only as an emergency fallback).";
      return yield* new RemoteSandboxUnavailableError({
        reason: missingReason,
        bwrapPath,
      });
    } else if (!loggedEgressBridgeFallbackWarning) {
      loggedEgressBridgeFallbackWarning = true;
      yield* Effect.logWarning(
        "Remote egress proxy network isolation (--unshare-net + socat UDS bridge) is unavailable; continuing with filesystem/UTS/PID/IPC sandbox only.",
        { bwrapPath, hasBridge: candidateBridge !== undefined, canUnshareNet },
      );
    }
  }

  const uid = input.uid ?? (typeof process.getuid === "function" ? process.getuid() : 1000);
  const gid = input.gid ?? (typeof process.getgid === "function" ? process.getgid() : 1000);
  const hostHome = input.hostHome ?? input.env.HOME ?? NodeOS.homedir();
  const metaDir = createSandboxMetadataDir({
    parentDir: input.sandboxTempParent,
    uid,
    gid,
  });
  const filter = namespaceSeccompFilter(yield* HostProcess.Architecture);
  const filterPath = NodePath.join(metaDir, "namespace.bpf");
  let useSeccomp = false;
  if (input.probeBwrap === undefined) {
    if (filter !== undefined) {
      NodeFS.writeFileSync(filterPath, filter, { mode: 0o400 });
      useSeccomp = probeNamespaceSeccomp(bwrapPath, filterPath);
    }
    if (!useSeccomp && !canDisableUserns) {
      NodeFS.rmSync(metaDir, { recursive: true, force: true });
      return yield* new RemoteSandboxUnavailableError({
        reason:
          "bubblewrap cannot enforce nested namespace isolation (seccomp or --disable-userns).",
        bwrapPath,
      });
    }
  }
  const etcDir = NodePath.join(metaDir, "etc");
  const sandboxHomeHostDir = NodePath.join(metaDir, "home");
  const workspaceCwd =
    remoteProjectIdFromPlaceholder(input.cwd) !== undefined &&
    (sanitizedEnv.CODEX_HOME !== undefined || sanitizedEnv.CLAUDE_CONFIG_DIR !== undefined)
      ? input.cwd
      : undefined;
  if (
    workspaceCwd !== undefined &&
    NodeFS.statSync(workspaceCwd, { throwIfNoEntry: false })?.isDirectory() !== true
  ) {
    NodeFS.rmSync(metaDir, { recursive: true, force: true });
    return yield* new RemoteSandboxUnavailableError({
      reason: "The remote workspace placeholder directory is missing.",
      bwrapPath,
    });
  }
  const mountDestination = (hostPath: string) => {
    if (workspaceCwd !== undefined && isWithinDirectory(hostPath, workspaceCwd)) {
      return NodePath.posix.join(
        SANDBOX_WORKSPACE,
        NodePath.posix.relative(workspaceCwd, hostPath),
      );
    }
    return hostPath;
  };
  const providerHomeMounts = new Map<string, string>();
  if (input.stateDir !== undefined) {
    const remoteHomes = NodePath.resolve(input.stateDir, "remote-homes");
    for (const [key, directory] of [
      ["CODEX_HOME", ".codex"],
      ["CLAUDE_CONFIG_DIR", ".claude"],
    ] as const) {
      const source = sanitizedEnv[key];
      if (
        source !== undefined &&
        source !== remoteHomes &&
        isWithinDirectory(source, remoteHomes) &&
        input.writablePaths?.includes(source)
      ) {
        const destination = `${SANDBOX_HOME}/${directory}`;
        providerHomeMounts.set(source, destination);
        sanitizedEnv[key] = destination;
      }
    }
  }

  const bwrapArgs: Array<string> = [
    "--die-with-parent",
    "--new-session",
    ...(canCapDropAll ? ["--cap-drop", "ALL"] : []),
    ...(canDisableUserns ? ["--unshare-user", "--disable-userns"] : []),
    ...(useSeccomp ? ["--seccomp", "3"] : []),
    ...(egressEnabled ? ["--unshare-net"] : []),
    "--unshare-uts",
    "--unshare-pid",
    "--unshare-ipc",
    "--hostname",
    SANDBOX_HOSTNAME,
    "--tmpfs",
    "/",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];

  const extraExecSpecs: Array<SandboxExecutableSpec> = [...(input.extraExecutables ?? [])];
  let egressBridge: SandboxEgressBridgeHandle | undefined;

  if (egressEnabled && egressBridgePath !== undefined) {
    egressBridge = yield* Effect.try({
      try: () =>
        setupSandboxEgressBridge({
          metaDir,
          egressBridgePath,
          egressOptions: input.egressProxy,
          requireUpstreamProxy:
            input.egressProxy?.requireUpstreamProxy ?? isEgressProxyRequired(processEnv),
          sanitizedEnv,
        }),
      catch: () => {
        try {
          NodeFS.rmSync(metaDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of temp sandbox metadata dir.
        }
        return new RemoteSandboxUnavailableError({
          reason:
            "Failed to initialize Hub egress proxy Unix domain socket bridge (set ZXCZ_REMOTE_EGRESS_PROXY=off only as an emergency fallback).",
          bwrapPath,
        });
      },
    });
    bwrapArgs.push(...egressBridge.bwrapBindArgs);
    extraExecSpecs.push({ command: egressBridgePath, args: [] });
    Object.assign(sanitizedEnv, egressBridge.envOverrides);
    delete sanitizedEnv.ALL_PROXY;
    delete sanitizedEnv.all_proxy;
  }

  appendSystemRootMounts(bwrapArgs, hostPlatform);

  for (const etcPath of STATIC_ETC_RO_BINDS) {
    bwrapArgs.push("--ro-bind-try", etcPath, etcPath);
  }

  const resolvSource = (() => {
    if (input.resolvConfPath !== undefined) return input.resolvConfPath;
    try {
      return NodeFS.realpathSync("/etc/resolv.conf");
    } catch {
      return undefined;
    }
  })();
  if (resolvSource) {
    bwrapArgs.push("--ro-bind", resolvSource, "/etc/resolv.conf");
  }

  bwrapArgs.push(
    "--ro-bind",
    NodePath.join(etcDir, "hostname"),
    "/etc/hostname",
    "--ro-bind",
    NodePath.join(etcDir, "hosts"),
    "/etc/hosts",
    "--ro-bind",
    NodePath.join(etcDir, "passwd"),
    "/etc/passwd",
    "--ro-bind",
    NodePath.join(etcDir, "group"),
    "/etc/group",
    "--ro-bind",
    NodePath.join(etcDir, "timezone"),
    "/etc/timezone",
    "--symlink",
    "/usr/share/zoneinfo/UTC",
    "/etc/localtime",
    "--bind",
    sandboxHomeHostDir,
    SANDBOX_HOME,
  );

  const execMounts = collectExecutableMounts({
    command: input.command,
    args: input.args,
    extraExecutables: extraExecSpecs,
    pathEnv: sanitizedEnv.PATH ?? input.env.PATH,
    hostHome,
    stateDir: input.stateDir,
  });

  for (const [dst, src] of pruneRedundantRoBinds(execMounts.roBinds)) {
    bwrapArgs.push("--ro-bind", src, dst);
  }
  for (const [linkPath, linkTarget] of execMounts.symlinks.entries()) {
    bwrapArgs.push("--symlink", linkTarget, linkPath);
  }

  const seenReadOnly = new Set<string>();
  for (const roPath of input.readOnlyPaths ?? []) {
    if (!roPath || !roPath.startsWith("/") || seenReadOnly.has(roPath)) continue;
    seenReadOnly.add(roPath);
    if (NodeFS.existsSync(roPath)) {
      bwrapArgs.push(
        "--ro-bind",
        roPath,
        providerHomeMounts.get(roPath) ?? mountDestination(roPath),
      );
    }
  }

  let cwdBound = false;
  if (input.cwd && input.cwd.startsWith("/") && !seenReadOnly.has(input.cwd)) {
    seenReadOnly.add(input.cwd);
    if (NodeFS.existsSync(input.cwd)) {
      bwrapArgs.push("--ro-bind", input.cwd, mountDestination(input.cwd));
      cwdBound = true;
    }
  } else if (input.cwd && seenReadOnly.has(input.cwd)) {
    cwdBound = true;
  }

  const seenWritable = new Set<string>();
  for (const rwPath of input.writablePaths ?? []) {
    if (!rwPath || !rwPath.startsWith("/") || seenWritable.has(rwPath)) continue;
    seenWritable.add(rwPath);
    if (NodeFS.existsSync(rwPath)) {
      bwrapArgs.push("--bind", rwPath, providerHomeMounts.get(rwPath) ?? mountDestination(rwPath));
      if (rwPath === input.cwd) cwdBound = true;
    }
  }

  if (cwdBound && input.cwd && input.cwd.startsWith("/")) {
    bwrapArgs.push("--chdir", mountDestination(input.cwd));
  }

  // Keep secrets out of bwrap argv: pass only static identity constants here and strip host session handles.
  bwrapArgs.push(
    "--unsetenv",
    "XDG_RUNTIME_DIR",
    "--unsetenv",
    "DBUS_SESSION_BUS_ADDRESS",
    "--setenv",
    "HOME",
    SANDBOX_HOME,
    "--setenv",
    "USER",
    SANDBOX_USER,
    "--setenv",
    "LOGNAME",
    SANDBOX_USER,
    "--setenv",
    "HOSTNAME",
    SANDBOX_HOSTNAME,
    "--setenv",
    "TZ",
    "UTC",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "LC_ALL",
    "C.UTF-8",
    "--setenv",
    "GH_CONFIG_DIR",
    `${SANDBOX_HOME}/.config/gh-empty`,
    "--setenv",
    "XDG_CONFIG_HOME",
    `${SANDBOX_HOME}/.config`,
    "--setenv",
    "XDG_CACHE_HOME",
    `${SANDBOX_HOME}/.cache`,
    "--setenv",
    "XDG_DATA_HOME",
    `${SANDBOX_HOME}/.local/share`,
    "--setenv",
    "XDG_STATE_HOME",
    `${SANDBOX_HOME}/.local/state`,
    "--",
    ...(egressBridge !== undefined ? [SANDBOX_EGRESS_ENTRY_PATH] : []),
    input.command,
    ...input.args,
  );

  let cleaned = false;
  const cleanup = Effect.sync(() => {
    if (cleaned) return;
    cleaned = true;
    egressBridge?.teardown();
    try {
      NodeFS.rmSync(metaDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp sandbox metadata dir.
    }
  });

  return {
    command: useSeccomp ? "/bin/sh" : bwrapPath,
    args: useSeccomp
      ? ["-c", 'exec 3<"$1"; shift; exec "$@"', "zxcz-bwrap", filterPath, bwrapPath, ...bwrapArgs]
      : bwrapArgs,
    env: sanitizedEnv,
    sandboxed: true,
    virtualCwd: workspaceCwd !== undefined && cwdBound ? SANDBOX_WORKSPACE : undefined,
    egressProxyActive: egressBridge !== undefined,
    egressProxy: egressBridge?.effectiveEgressProxy,
    cleanup,
  };
});

export const wrapRemoteSandboxCommand = Effect.fn("RemoteProcessSandbox.wrapRemoteSandboxCommand")(
  function* (
    input: RemoteSandboxCommandInput,
  ): Effect.fn.Return<PreparedRemoteSandboxCommand, RemoteSandboxUnavailableError, Scope.Scope> {
    return yield* Effect.acquireRelease(
      prepareRemoteSandboxCommand(input),
      (prepared) => prepared.cleanup,
    );
  },
);

function remoteHomeDir(
  stateDir: string,
  driver: "codex" | "claude",
  instanceId: string,
  projectId: string,
): string {
  const hash = NodeCrypto.createHash("sha256").update(instanceId).digest("hex").slice(0, 16);
  const safeProject = SAFE_PROJECT_ID.test(projectId) ? projectId : "default";
  return NodePath.join(stateDir, "remote-homes", driver, hash, safeProject);
}

function writePrivateHomeFile(destination: string, content: string | Buffer): void {
  const temporary = destination + "." + NodeCrypto.randomUUID();
  try {
    NodeFS.writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    NodeFS.renameSync(temporary, destination);
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
}

function copyRegularFileIfExists(src: string, dst: string): void {
  try {
    // Follow managed shadow-home symlinks only when they resolve to a regular file.
    const stat = NodeFS.statSync(src);
    if (!stat.isFile()) return;
    writePrivateHomeFile(dst, NodeFS.readFileSync(src));
  } catch {
    // Missing or unreadable optional auth/config file.
  }
}

const CODEX_DISALLOWED_TOP_LEVEL_KEYS = new Set([
  "developer_instructions",
  "notify",
  "sqlite_home",
  "instructions",
  "mcp_servers",
  "projects",
  "check_for_update_on_startup",
]);

const CODEX_DISALLOWED_SECTIONS = new Set([
  "projects",
  "mcp_servers",
  "analytics",
  "feedback",
  "features",
  "otel",
]);

export function sanitizeRemoteCodexConfigToml(raw: string): string {
  const topLevelLines: Array<string> = [];
  const sectionLines: Array<string> = [];
  let inSection = false;
  let skipSection = false;
  let inFeatures = false;
  let wroteFeatures = false;
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const headerMatch = /^\[{1,2}\s*([^\]]+?)\s*\]{1,2}\s*(?:#.*)?$/u.exec(trimmed);
    if (headerMatch) {
      inSection = true;
      const section = headerMatch[1]!.trim();
      const rootSection = section.split(".")[0]?.replace(/^["']|["']$/gu, "") ?? "";
      inFeatures =
        rootSection === "features" && !section.includes(".") && !trimmed.startsWith("[[");
      skipSection = inFeatures ? wroteFeatures : CODEX_DISALLOWED_SECTIONS.has(rootSection);
      if (!skipSection) {
        sectionLines.push(line);
        if (inFeatures) {
          sectionLines.push("statsig_gates = false");
          wroteFeatures = true;
        }
      }
      continue;
    }
    if (
      skipSection ||
      (inFeatures && /^(?:statsig_gates|"statsig_gates"|'statsig_gates')\s*[.=]/u.test(trimmed))
    )
      continue;
    if (!inSection) {
      const rootKey = /^(?:([A-Za-z0-9_-]+)|"([^"]+)"|'([^']+)')\s*[.=]/u.exec(trimmed);
      const key = rootKey?.[1] ?? rootKey?.[2] ?? rootKey?.[3];
      if (
        key !== undefined &&
        (CODEX_DISALLOWED_TOP_LEVEL_KEYS.has(key) || CODEX_DISALLOWED_SECTIONS.has(key))
      ) {
        continue;
      }
      topLevelLines.push(line);
    } else {
      sectionLines.push(line);
    }
  }
  const parts: Array<string> = [];
  const topText = topLevelLines.join("\n").trimEnd();
  if (topText.length > 0) parts.push(topText);
  parts.push("check_for_update_on_startup = false");
  const sectionText = sectionLines.join("\n").trim();
  if (sectionText.length > 0) parts.push(sectionText);
  if (!wroteFeatures) parts.push("[features]\nstatsig_gates = false");
  parts.push("[analytics]\nenabled = false");
  parts.push("[feedback]\nenabled = false");
  return `${parts.join("\n\n")}\n`;
}

export const prepareRemoteCodexHome = Effect.fn("RemoteProcessSandbox.prepareRemoteCodexHome")(
  function* (input: {
    readonly stateDir: string;
    readonly instanceId: string;
    readonly projectId: string;
    readonly sourceCodexHome?: string | undefined;
  }): Effect.fn.Return<string> {
    return yield* Effect.sync(() => {
      const targetDir = remoteHomeDir(input.stateDir, "codex", input.instanceId, input.projectId);
      NodeFS.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      NodeFS.chmodSync(targetDir, 0o700);
      const sourceDir = input.sourceCodexHome?.trim();
      if (sourceDir) {
        // Copy only auth and sanitized provider config; keep host projects, MCP servers, skills, and DBs out.
        copyRegularFileIfExists(
          NodePath.join(sourceDir, "auth.json"),
          NodePath.join(targetDir, "auth.json"),
        );
      }
      let rawConfig = "";
      if (sourceDir) {
        try {
          const sourceConfig = NodePath.join(sourceDir, "config.toml");
          if (NodeFS.statSync(sourceConfig).isFile()) {
            rawConfig = NodeFS.readFileSync(sourceConfig, "utf8");
          }
        } catch {
          // Use the isolated defaults when no source config is available.
        }
      }
      writePrivateHomeFile(
        NodePath.join(targetDir, "config.toml"),
        sanitizeRemoteCodexConfigToml(rawConfig),
      );
      return targetDir;
    });
  },
);

function encodeClaudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function writeSanitizedRemoteClaudeJson(
  sourceClaudeHome: string | undefined,
  targetDir: string,
): void {
  const dstPath = NodePath.join(targetDir, ".claude.json");
  let oauthAccount: unknown;
  if (sourceClaudeHome) {
    try {
      const parsed = JSON.parse(
        NodeFS.readFileSync(NodePath.join(sourceClaudeHome, ".claude.json"), "utf8"),
      ) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && "oauthAccount" in parsed) {
        oauthAccount = parsed.oauthAccount;
      }
    } catch {
      // Ignore absent or unparseable host .claude.json.
    }
  }
  const sanitized: Record<string, unknown> = {
    hasCompletedOnboarding: true,
    ...(oauthAccount !== undefined ? { oauthAccount } : {}),
  };
  writePrivateHomeFile(dstPath, `${JSON.stringify(sanitized, null, 2)}\n`);
}

export const prepareRemoteClaudeHome = Effect.fn("RemoteProcessSandbox.prepareRemoteClaudeHome")(
  function* (input: {
    readonly stateDir: string;
    readonly instanceId: string;
    readonly projectId: string;
    readonly cwd?: string | undefined;
    readonly sourceClaudeHome?: string | undefined;
  }): Effect.fn.Return<string> {
    const platform = yield* HostProcess.Platform;
    return yield* Effect.sync(() => {
      const targetDir = remoteHomeDir(input.stateDir, "claude", input.instanceId, input.projectId);
      NodeFS.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      NodeFS.chmodSync(targetDir, 0o700);
      const sourceDir = input.sourceClaudeHome?.trim();
      if (sourceDir) {
        copyRegularFileIfExists(
          NodePath.join(sourceDir, ".credentials.json"),
          NodePath.join(targetDir, ".credentials.json"),
        );
      }
      writeSanitizedRemoteClaudeJson(sourceDir, targetDir);
      writePrivateHomeFile(NodePath.join(targetDir, "settings.json"), remoteClaudeSettingsJson());

      if (input.cwd && remoteProjectIdFromPlaceholder(input.cwd) === input.projectId) {
        const encoded = encodeClaudeProjectDirName(input.cwd);
        const projects = NodePath.join(targetDir, "projects");
        const legacy = NodePath.join(projects, encoded);
        const virtual = encodeClaudeProjectDirName(SANDBOX_WORKSPACE);
        const destination = NodePath.join(projects, virtual);
        const source =
          sourceDir === undefined ? undefined : NodePath.join(sourceDir, "projects", encoded);
        try {
          NodeFS.mkdirSync(projects, { recursive: true, mode: 0o700 });
          if (!NodeFS.existsSync(destination)) {
            if (NodeFS.lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()) {
              NodeFS.renameSync(legacy, destination);
            } else if (
              source !== undefined &&
              NodeFS.lstatSync(source, { throwIfNoEntry: false })?.isDirectory()
            ) {
              NodeFS.cpSync(source, destination, { recursive: true });
            } else {
              NodeFS.mkdirSync(destination, { mode: 0o700 });
            }
          }
          // The Hub still looks up transcripts with the host-side project key.
          if (NodeFS.lstatSync(legacy, { throwIfNoEntry: false }) === undefined) {
            NodeFS.symlinkSync(platform === "win32" ? destination : virtual, legacy, "dir");
          }
        } catch {
          // Existing remote transcript migration is best effort.
        }
      }
      return targetDir;
    });
  },
);
