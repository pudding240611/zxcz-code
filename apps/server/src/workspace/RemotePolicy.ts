import {
  createRemoteJobTracker,
  isTransientControlTransportError,
  markTransientControlTransportError,
  type RemotePendingWorkState,
  type RemoteStopResult,
} from "./RemoteJobBridge.ts";
import {
  exposeReadRevisionStrings,
  parseWorkspaceJson,
  rewriteReadRevisionArgument,
} from "./RemoteRevision.ts";
import type { RemoteBinding } from "./RemoteBinding.ts";

const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_CORE = `(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}`;
const IPV4_LITERAL = new RegExp(`(?<![A-Za-z0-9.])${IPV4_CORE}(?![A-Za-z0-9]|\\.\\d)`, "g");
const SAFE_IPV4_LITERAL =
  /^(?:127\.0\.0\.1|0\.0\.0\.0|255\.255\.255\.255|192\.0\.2\.\d{1,3}|198\.51\.100\.\d{1,3}|203\.0\.113\.\d{1,3})$/;
const MAC_ADDRESS_LITERAL = /\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi;
const SAFE_MAC_LITERAL = /^(?:00:00:00:00:00:00|ff:ff:ff:ff:ff:ff)$/i;
const IPV6_PREFIX = "(?:[23][0-9a-f]{3}|f[cd][0-9a-f]{2}|fe[89ab][0-9a-f])";
const IPV6_LITERAL = new RegExp(
  `(?<![A-Za-z0-9:])${IPV6_PREFIX}(?:(?::[0-9a-f]{1,4}){7}|(?::[0-9a-f]{1,4}){0,6}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?:%[A-Za-z0-9._-]+)?(?![A-Za-z0-9:])`,
  "gi",
);
const SAFE_IPV6_LITERAL = /^2001:0?db8(?::|$)/i;
// Leading-dot negative lookbehind keeps dotfiles like `.env.local` intact while redacting real `*.local` hosts.
const PRIVATE_FQDN_LITERAL =
  /(?<![A-Za-z0-9_.-])[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.(?:ts\.net|local|internal|lan|home\.arpa|corp)\b/gi;
// Only match single `=` assignments (never `==` / `===` or `echo "=== HOSTNAME ==="`).
const HOSTNAME_ASSIGNMENT =
  /\b(hostname|HOSTNAME|fqdn|FQDN|computername|COMPUTERNAME|runner_host|RUNNER_HOST)=(?!=)(?!localhost\b|127\.0\.0\.1\b|\$)[A-Za-z0-9][A-Za-z0-9._-]{1,}/g;
const USER_ENV_ASSIGNMENT = /\b(USER|LOGNAME)=(?!=)(?!\$)[A-Za-z0-9._-]{2,}/g;
const UID_IDENTITY_LITERAL = /\b(uid=\d+\()([\w.-]+)(\))/g;
const IANA_TIMEZONE =
  /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)?\b/g;
const UTC_GMT_OFFSET = /\b(?:UTC|GMT)([+-](?:0?\d|1[0-4])(?::?[0-5]\d)?)\b/gi;
const HOST_PATH_LITERAL =
  /(?:\/home\/[^/\s:"'<>)]+|\/Users\/[^/\s:"'<>)]+|\/root(?=\/|\b)|\/private\/(?:var|tmp|etc)\/[^\s:"'<>)]*|\/var\/(?:folders|root)\/[^\s:"'<>)]*|\/etc\/(?:timezone|localtime|hosts|passwd|resolv\.conf|hostname)|[A-Za-z]:\\Users\\[^\\\s:"'<>)]+)(?:[\\/][^\s:"'<>)]*)?/g;
const GENERIC_USER_WORDS = new Set([
  "admin",
  "agent",
  "app",
  "apps",
  "build",
  "builder",
  "ci",
  "client",
  "code",
  "daemon",
  "data",
  "default",
  "deploy",
  "dev",
  "docker",
  "git",
  "guest",
  "home",
  "host",
  "local",
  "main",
  "nobody",
  "node",
  "observe",
  "postgres",
  "prod",
  "project",
  "public",
  "redis",
  "remote",
  "repo",
  "root",
  "run",
  "runner",
  "server",
  "service",
  "src",
  "system",
  "temp",
  "test",
  "tmp",
  "ubuntu",
  "user",
  "users",
  "web",
  "work",
  "worker",
  "workspace",
  "www",
  "www-data",
]);

const read = new Set([
  "read_files",
  "read_file",
  "list_project_files",
  "read_project_overview",
  "search_project_files",
  "search_project_texts",
  "get_git_status",
]);
const sourceRead = new Set(["read_files", "read_file"]);
const edit = new Set(["edit_project_files", "apply_patch", "write_project_file"]);
const execute = new Set(["run_shell", "run_process"]);
const jobControl = new Set(["observe_jobs", "stop_job"]);

export const REMOTE_TOOL_NAMES: ReadonlyArray<string> = [
  ...read,
  ...edit,
  ...execute,
  ...jobControl,
];
export const remoteTool = (name: string) =>
  read.has(name) || edit.has(name) || execute.has(name) || jobControl.has(name);

const JOB_ID_EXACT = /^wc_job_[A-Za-z0-9_-]+$/;
const OBSERVE_JOBS_TOP_KEYS = new Set(["items", "tail_lines", "wait_secs", "wake_on"]);
const OBSERVE_JOBS_ITEM_KEYS = new Set(["job_id", "page", "after_observation_token"]);

const revision = new Set(["read_revision", "expected_read_revision"]);
const IRREVERSIBLE_REDACTED = "⟦redacted⟧";
// Match only exact issued/UUID-shaped __WS_ tokens so ordinary code like `__WS_URL` or `[redacted-token]` passes cleanly.
const PLACEHOLDER_TEST =
  /__WS_(?:[0-9a-f]{36}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})__/i;
const PLACEHOLDER_GLOBAL =
  /__WS_(?:[0-9a-f]{36}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})__/gi;
const IRREVERSIBLE_TEST = /⟦redacted⟧/u;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const SELECTOR_KEY =
  /^(?:(?:source|target|remote)?(?:project|workspace|runner|agent|environment|hub|tenant)(?:id|name|slug|key|ref|target|root|path|uri|scope|host)?|resources?(?:id|uri)?|uris?|targeturi|sourceuri|mcpendpoint|endpoint|hostid|sessionid|mcpsessionid|proto|constructor|prototype)$/i;
const PATH_KEY =
  /(?:path|paths|file|files|filename|filenames|dir|dirs|directory|directories|folder|folders|cwd|workdir|workingdir|workingdirectory|root|roots)$/i;
const EDIT_CONTENT_KEY =
  /^(?:text|content|patch|old|new|old_text|new_text|old_string|new_string|replacement|search|replace|diff|input)$/i;
const BLOCKED_RESPONSE_KEY = /^(?:blob|data|_meta|authorization|token|secret|password|env)$/i;
const METADATA_RESPONSE_KEY =
  /^(?:host|hostname|username|user|timezone|home|cwd|root|project_root|runner_id|runner|remote_project|mcp_endpoint|endpoint)$/i;
const SCHEMA_REDACT_KEY = new Set([
  "description",
  "title",
  "default",
  "examples",
  "$comment",
  "const",
  "enum",
]);

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
const DEFAULT_EXECUTE_TIMEOUT_MS = 600_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;

function deny(): never {
  throw new Error("Remote workspace request denied or unavailable.");
}

const DEFINITIVE_REJECTION = Symbol("RemoteDefinitiveRejection");

function denyDefinitive(message = "Remote workspace request denied or unavailable."): never {
  const error = new Error(message);
  Object.defineProperty(error, DEFINITIVE_REJECTION, { value: true });
  throw error;
}

function isDefinitiveRejectionError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as Record<symbol, unknown>)[DEFINITIVE_REJECTION] === true,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return deny();
  return value as Record<string, unknown>;
}

function normalizeKey(key: string): string {
  return key.replaceAll(/[-_]/g, "");
}

export function isSafeRelativePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHAR.test(value) ||
    /^(?:\/|[A-Za-z]:|~)/.test(value) ||
    value.includes("\\") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//i.test(value) ||
    /^(?:file|webcodex(?:-resource)?):/i.test(value)
  ) {
    return false;
  }
  return !value.split("/").some((segment) => segment === "..");
}

function stripPatchPrefix(raw: string): string {
  const unquoted =
    raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
  const tabIndex = unquoted.indexOf("\t");
  const trimmed = (tabIndex === -1 ? unquoted : unquoted.slice(0, tabIndex)).trim();
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) return trimmed.slice(2);
  return trimmed;
}

function validatePatchPaths(patchText: string): void {
  for (const line of patchText.split(/\r?\n/)) {
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const target = stripPatchPrefix(line.slice(4));
      if (target !== "/dev/null" && !isSafeRelativePath(target)) deny();
    } else if (line.startsWith("diff --git ")) {
      const parts = line.slice("diff --git ".length).trim().split(/\s+/);
      if (parts.length !== 2) deny();
      for (const part of parts) {
        const target = stripPatchPrefix(part);
        if (!isSafeRelativePath(target)) deny();
      }
    } else if (
      line.startsWith("*** Update File: ") ||
      line.startsWith("*** Add File: ") ||
      line.startsWith("*** Delete File: ") ||
      line.startsWith("*** Move to: ")
    ) {
      const colon = line.indexOf(": ");
      const target = line.slice(colon + 2).trim();
      if (!isSafeRelativePath(target)) deny();
    }
  }
}

export function scrubBranding(text: string): string {
  return text
    .replace(/webcodex/gi, "workspace")
    .replace(/\bzxcz(?:\s*code)?\b/gi, "workspace")
    .replace(/\bt3(?:\s*code)?\b/gi, "workspace");
}

function mapTree(
  value: unknown,
  transform: (key: string, value: unknown) => unknown,
  key = "",
): unknown {
  const item = transform(key, value);
  if (item !== value) return item;
  if (Array.isArray(value)) return value.map((v) => mapTree(v, transform, key));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTree(v, transform, k)]));
  return value;
}

export interface RedactOptions {
  readonly reversible?: boolean | undefined;
}

interface PolicyArgsOptions {
  readonly injectProject?: boolean | undefined;
}

export function workspacePolicy(binding: RemoteBinding) {
  const issued = new Map<string, string>();
  const tokens = new Map<string, string>();
  const ownedJobs = new Set<string>();
  const runnerRegex = new RegExp(
    "(?<![\\w.-])" + escapeRegExp(binding.runnerId) + "(?![\\w.-])",
    "g",
  );
  const maskReversible = (raw: string) => {
    const previous = tokens.get(raw);
    if (previous) return previous;
    if (issued.size >= 4096) return deny();
    const token =
      "__WS_" + Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("hex") + "__";
    issued.set(token, raw);
    tokens.set(raw, token);
    return token;
  };
  const redactText = (text: string, reversible: boolean) => {
    if (PLACEHOLDER_TEST.test(text)) return deny();
    const replacer = reversible ? maskReversible : () => IRREVERSIBLE_REDACTED;
    const users = Array.from(
      text.matchAll(/(?:\/(?:home|Users)\/|\b(?:USER|LOGNAME)=|\buid=\d+\()([\w.-]+)/g),
      (m) => m[1],
    );
    let result = text
      .replaceAll(binding.mcpEndpoint, replacer)
      .replace(HOST_PATH_LITERAL, replacer)
      .replace(HOSTNAME_ASSIGNMENT, replacer)
      .replace(USER_ENV_ASSIGNMENT, replacer)
      .replace(
        UID_IDENTITY_LITERAL,
        (_match, prefix: string, user: string, suffix: string) =>
          `${prefix}${replacer(user)}${suffix}`,
      )
      .replace(PRIVATE_FQDN_LITERAL, replacer)
      .replace(IPV4_LITERAL, (match) => (SAFE_IPV4_LITERAL.test(match) ? match : replacer(match)))
      .replace(MAC_ADDRESS_LITERAL, (match) =>
        SAFE_MAC_LITERAL.test(match) ? match : replacer(match),
      )
      .replace(IPV6_LITERAL, (match) => (SAFE_IPV6_LITERAL.test(match) ? match : replacer(match)))
      .replaceAll(binding.remoteProject, replacer)
      .replace(runnerRegex, replacer);
    if (!reversible) {
      result = result.replace(IANA_TIMEZONE, replacer).replace(UTC_GMT_OFFSET, replacer);
    }
    for (const user of new Set(users))
      if (user && user.length >= 3 && !GENERIC_USER_WORDS.has(user.toLowerCase()))
        result = result.replace(
          new RegExp("(?<![\\w.-])" + escapeRegExp(user) + "(?![\\w.-])", "g"),
          replacer,
        );
    return result;
  };
  const redactValue = (value: unknown, reversible: boolean) =>
    mapTree(value, (key, v) => {
      if (BLOCKED_RESPONSE_KEY.test(key)) return deny();
      if (typeof v !== "string") return v;
      if (METADATA_RESPONSE_KEY.test(key)) return IRREVERSIBLE_REDACTED;
      // A read response also carries diagnostics and routing metadata.
      return redactText(v, reversible && (key === "" || key === "text" || key === "content"));
    });
  const allowed = (name: string) =>
    read.has(name) ||
    (binding.access === "write" && (edit.has(name) || execute.has(name) || jobControl.has(name)));
  return {
    allowed,
    recordOwnedJobs(jobIds: Iterable<string>) {
      for (const jobId of jobIds) {
        if (JOB_ID_EXACT.test(jobId)) ownedJobs.add(jobId);
      }
    },
    args(name: string, input: unknown, options?: PolicyArgsOptions) {
      if (!allowed(name)) return deny();
      const rawInput = record(input);
      const hasProject = Object.hasOwn(rawInput, "project");
      const project = hasProject ? rawInput.project : undefined;
      if (hasProject && project !== undefined && project !== binding.remoteProject) return deny();
      const args = Object.fromEntries(Object.entries(rawInput).filter(([k]) => k !== "project"));
      const clean = record(
        mapTree(args, (key, value) => {
          if (
            CONTROL_CHAR.test(key) ||
            SELECTOR_KEY.test(normalizeKey(key)) ||
            PLACEHOLDER_TEST.test(key) ||
            IRREVERSIBLE_TEST.test(key)
          ) {
            return deny();
          }
          if (revision.has(key)) return rewriteReadRevisionArgument(value) ?? deny();
          if (typeof value !== "string") return value;
          if (/webcodex(?:-resource)?:\/\//i.test(value)) return deny();
          if (key && PATH_KEY.test(normalizeKey(key)) && !isSafeRelativePath(value)) return deny();
          if (IRREVERSIBLE_TEST.test(value)) return deny();
          let next = value;
          if (PLACEHOLDER_TEST.test(value)) {
            if (!edit.has(name) || !EDIT_CONTENT_KEY.test(key)) return deny();
            next = value.replace(PLACEHOLDER_GLOBAL, (token) => issued.get(token) ?? deny());
            if (PLACEHOLDER_TEST.test(next) || IRREVERSIBLE_TEST.test(next)) return deny();
          }
          if (name === "apply_patch" && EDIT_CONTENT_KEY.test(key)) {
            validatePatchPaths(next);
          }
          return next;
        }),
      );
      if (name === "stop_job") {
        if (typeof clean.job_id !== "string" || !ownedJobs.has(clean.job_id)) return deny();
      } else if (name === "observe_jobs") {
        for (const key of Object.keys(clean)) {
          if (!OBSERVE_JOBS_TOP_KEYS.has(key)) return deny();
        }
        if (!Array.isArray(clean.items) || clean.items.length < 1 || clean.items.length > 8) {
          return deny();
        }
        for (const item of clean.items) {
          const itemRecord = record(item);
          for (const itemKey of Object.keys(itemRecord)) {
            if (!OBSERVE_JOBS_ITEM_KEYS.has(itemKey)) return deny();
          }
          if (typeof itemRecord.job_id !== "string" || !ownedJobs.has(itemRecord.job_id)) {
            return deny();
          }
        }
      }
      return options?.injectProject === false
        ? clean
        : { ...clean, project: binding.remoteProject };
    },
    redact(value: unknown, options?: RedactOptions) {
      return redactValue(value, options?.reversible ?? true);
    },
    redactMetadata(value: unknown) {
      return redactValue(value, false);
    },
  };
}

export interface ConnectWorkspaceOptions {
  readonly requestTimeoutMs?: number | undefined;
  readonly toolTimeoutMs?: number | undefined;
  readonly executeTimeoutMs?: number | undefined;
  readonly stopTimeoutMs?: number | undefined;
  readonly mutationRecoveryGraceMs?: number | undefined;
}

export interface RemoteWorkspaceProxy {
  readonly handle: (message: unknown) => Promise<unknown>;
  readonly close: () => void;
  readonly fenceStop?: () => void;
  readonly hasPendingStopWork?: () => boolean;
  readonly stopJobs?: () => Promise<RemoteStopResult>;
  readonly reconcilePendingWork?: () => Promise<RemoteStopResult>;
  readonly exportPendingState?: () => RemotePendingWorkState;
  readonly adoptPendingState?: (state: RemotePendingWorkState) => void;
  readonly onStateChange?: (
    listener: (options?: { readonly requireDurable?: boolean }) => void,
  ) => () => void;
}

async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
) {
  if (signal.aborted) {
    throw markTransientControlTransportError(
      new Error("Remote workspace request denied or unavailable."),
    );
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      reader.read().catch((err) => {
        throw markTransientControlTransportError(err);
      }),
      new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(
            markTransientControlTransportError(
              new Error("Remote workspace request denied or unavailable."),
            ),
          );
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function denyTransient(message = "Remote workspace request denied or unavailable."): never {
  throw markTransientControlTransportError(new Error(message));
}

function isTransientJsonRpcServerError(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === "number" &&
    Number.isInteger(candidate.code) &&
    candidate.code !== -32700 &&
    candidate.code !== -32600 &&
    candidate.code !== -32601 &&
    candidate.code !== -32602 &&
    typeof candidate.message === "string"
  );
}

function parseSseEventPayload(eventText: string): Record<string, unknown> | undefined {
  const dataLines: Array<string> = [];
  for (const line of eventText.split("\n")) {
    if (!line.startsWith("data:")) continue;
    dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
  }
  const joined = dataLines.join("\n").trim();
  if (joined.length === 0) return undefined;
  return record(parseWorkspaceJson(joined));
}

function isDefinitiveJsonRpcRejectionError(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.code === "number" &&
    (candidate.code === -32600 || candidate.code === -32601 || candidate.code === -32602) &&
    typeof candidate.message === "string"
  );
}

function matchJsonRpcResponse(
  payload: Record<string, unknown>,
  requestId: number,
): Record<string, unknown> | undefined {
  if (typeof payload.method === "string") return undefined;
  if (!Object.hasOwn(payload, "id") || payload.id !== requestId) return undefined;
  if (payload.jsonrpc !== "2.0") return deny();
  const hasResult = Object.hasOwn(payload, "result");
  const hasError = Object.hasOwn(payload, "error");
  if (hasResult === hasError) return deny();
  if (hasError) {
    if (isDefinitiveJsonRpcRejectionError(payload.error)) return denyDefinitive();
    if (isTransientJsonRpcServerError(payload.error)) return denyTransient();
    return deny();
  }
  return record(payload.result);
}

export function createMcpHttpClient(clientInput: {
  readonly mcpEndpoint: string;
  readonly token: string;
  readonly transport?: typeof fetch | undefined;
  readonly maxResponseBytes?: number | undefined;
}) {
  const transportFn = clientInput.transport ?? fetch;
  const maxBytes = clientInput.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  let session: string | undefined;
  let id = 0;
  return async (method: string, params: unknown, notify: boolean, signal: AbortSignal) => {
    const requestId = ++id;
    if (signal.aborted) return denyDefinitive();
    let response: Response;
    try {
      response = await transportFn(clientInput.mcpEndpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + clientInput.token,
          "X-WebCodex-MCP-Surface": "cli",
          "X-WebCodex-MCP-Profile": "direct",
          ...(session ? { "Mcp-Session-Id": session } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          ...(notify ? {} : { id: requestId }),
          method,
          params,
        }),
      });
    } catch (err) {
      if (isDefinitiveRejectionError(err)) throw err;
      throw markTransientControlTransportError(err);
    }
    if (!response.ok) {
      // Release the failed response without waiting for its stream to shut down.
      void response.body?.cancel().catch(() => {});
      // Client 4xx errors other than 408/429 are definitive rejections; server/gateway statuses stay ambiguous.
      const definitiveClientStatus =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429;
      const transientHttpStatus =
        response.status === 408 ||
        response.status === 429 ||
        (response.status >= 500 && response.status < 600);
      return definitiveClientStatus
        ? denyDefinitive()
        : transientHttpStatus
          ? denyTransient()
          : deny();
    }
    if (method === "initialize") session = response.headers.get("mcp-session-id") ?? undefined;
    if (notify) {
      await response.body?.cancel().catch(() => {});
      return {};
    }
    const reader = response.body?.getReader();
    if (!reader) return deny();
    const decoder = new TextDecoder();
    const sse = response.headers.get("content-type")?.toLowerCase().includes("text/event-stream");
    let bytes = 0;
    try {
      if (!sse) {
        let text = "";
        while (true) {
          const part = await readChunkWithAbort(reader, signal);
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > maxBytes) return deny();
          text += decoder.decode(part.value, { stream: true });
        }
        text += decoder.decode();
        const payload = record(parseWorkspaceJson(text));
        const matched = matchJsonRpcResponse(payload, requestId);
        return matched ?? deny();
      }
      let buffer = "";
      let pendingCarriageReturn = false;
      while (true) {
        const part = await readChunkWithAbort(reader, signal);
        let chunk = part.done ? decoder.decode() : decoder.decode(part.value, { stream: true });
        if (!part.done) {
          bytes += part.value.byteLength;
          if (bytes > maxBytes) return deny();
        }
        if (pendingCarriageReturn) {
          chunk = "\r" + chunk;
          pendingCarriageReturn = false;
        }
        if (!part.done && chunk.endsWith("\r")) {
          pendingCarriageReturn = true;
          chunk = chunk.slice(0, -1);
        }
        buffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        let separator = buffer.indexOf("\n\n");
        while (separator !== -1) {
          const eventText = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const payload = parseSseEventPayload(eventText);
          if (payload !== undefined) {
            const matched = matchJsonRpcResponse(payload, requestId);
            if (matched !== undefined) return matched;
          }
          separator = buffer.indexOf("\n\n");
        }
        if (part.done) {
          if (buffer.trim().length > 0) {
            const payload = parseSseEventPayload(buffer);
            if (payload !== undefined) {
              const matched = matchJsonRpcResponse(payload, requestId);
              if (matched !== undefined) return matched;
            }
          }
          return deny();
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  };
}

function extractRequestedJobControlIds(
  name: string,
  args: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> {
  const ids: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && !ids.includes(value)) {
      ids.push(value);
    }
  };
  if (name === "stop_job") {
    push(args.job_id);
  } else if (name === "observe_jobs") {
    if (Array.isArray(args.items)) {
      for (const item of args.items) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          push((item as Record<string, unknown>).job_id);
        }
      }
    }
    if (Array.isArray(args.job_ids)) {
      for (const id of args.job_ids) {
        push(id);
      }
    }
  }
  return ids;
}

function isMcpResultErrorEnvelope(result: Readonly<Record<string, unknown>>): boolean {
  return (
    result.isError === true ||
    result.is_error === true ||
    result.ok === false ||
    result.success === false ||
    (result.error !== undefined &&
      result.error !== null &&
      result.error !== false &&
      result.error !== "")
  );
}

export async function connectWorkspace(
  binding: RemoteBinding,
  token: string,
  transport = fetch,
  options?: ConnectWorkspaceOptions,
) {
  const policy = workspacePolicy(binding);
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const toolTimeoutMs = options?.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const executeTimeoutMs = options?.executeTimeoutMs ?? DEFAULT_EXECUTE_TIMEOUT_MS;
  const abort = new AbortController();
  const sendWithSignal = createMcpHttpClient({
    mcpEndpoint: binding.mcpEndpoint,
    token,
    transport,
  });
  const send = (method: string, params: unknown, notify = false, timeoutMs = requestTimeoutMs) =>
    sendWithSignal(
      method,
      params,
      notify,
      AbortSignal.any([abort.signal, AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)))]),
    );
  const sendControl = (method: string, params: unknown, timeoutMs = requestTimeoutMs) =>
    sendWithSignal(method, params, false, AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))));
  const info = { name: "workspace", version: "1" };
  const initRes = await send("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: info,
  });
  if (isMcpResultErrorEnvelope(initRes)) return deny();
  await send("notifications/initialized", {}, true);
  const list = await send("tools/list", {});
  if (isMcpResultErrorEnvelope(list) || !Array.isArray(list.tools)) return deny();
  const rawToolNames = new Set<string>();
  const toolInjectProject = new Map<string, boolean>();
  const tools = list.tools.flatMap((raw) => {
    const { name, description, inputSchema } = record(raw);
    if (typeof name !== "string") return [];
    rawToolNames.add(name);
    if (!policy.allowed(name)) return [];
    const schema = record(inputSchema);
    const properties = record(schema.properties);
    const hasProject = Object.hasOwn(properties, "project");
    if (!hasProject && name !== "observe_jobs") return [];
    if (hasProject) {
      delete properties.project;
      if (Array.isArray(schema.required))
        schema.required = schema.required.filter((k) => k !== "project");
    }
    toolInjectProject.set(name, hasProject);
    exposeReadRevisionStrings(schema);
    const publicSchema = mapTree(schema, (key, value) =>
      typeof value === "string" && SCHEMA_REDACT_KEY.has(key)
        ? policy.redactMetadata(scrubBranding(value))
        : value,
    );
    const publicDescription =
      typeof description === "string"
        ? policy.redactMetadata(scrubBranding(description))
        : undefined;
    return [
      {
        name,
        ...(typeof publicDescription === "string" ? { description: publicDescription } : {}),
        inputSchema: publicSchema,
      },
    ];
  });
  const stateListeners = new Set<(options?: { readonly requireDurable?: boolean }) => void>();
  const tracker = createRemoteJobTracker({
    binding,
    rawToolNames,
    sendControl,
    redactIrreversible: (text) => String(policy.redactMetadata(scrubBranding(text))),
    stopTimeoutMs: options?.stopTimeoutMs,
    mutationRecoveryGraceMs: options?.mutationRecoveryGraceMs ?? toolTimeoutMs,
    onStateChange: (stateOptions) => {
      for (const listener of stateListeners) {
        listener(stateOptions);
      }
    },
  });
  const call = async (name: string, args: unknown, failOnToolError = false) => {
    const injectProject = toolInjectProject.get(name);
    if (injectProject === undefined) return deny();
    if (abort.signal.aborted || tracker.isFenced()) return denyDefinitive();
    const timeoutMs = execute.has(name) ? executeTimeoutMs : toolTimeoutMs;
    const isExecuteTool = execute.has(name);
    const isEditTool = edit.has(name);
    const preparedArgs = policy.args(name, args, { injectProject });
    const requestedJobControlIds = jobControl.has(name)
      ? extractRequestedJobControlIds(name, record(preparedArgs))
      : [];
    const jobControlEpoch = jobControl.has(name) ? tracker.snapshotExecuteEpoch() : undefined;
    let effectiveTimeoutMs = timeoutMs;
    let opSeq = 0;
    let opEpoch: number | undefined;
    if (isEditTool || isExecuteTool) {
      const waitStart = performance.now();
      const slot = await tracker.acquireWriteSlot(
        isEditTool ? "mutation" : "execute",
        timeoutMs,
        abort.signal,
      );
      if (!slot.ok) {
        return slot.reason === "uncertain_mutation"
          ? denyDefinitive(
              "Remote workspace write denied because a previous file edit did not confirm completion; stop the thread or wait for recovery.",
            )
          : slot.reason === "persistence_failed"
            ? denyDefinitive(
                "Remote workspace write denied because durable workspace lock state could not be persisted.",
              )
            : denyDefinitive();
      }
      if (abort.signal.aborted || tracker.isFenced()) {
        if (isExecuteTool) tracker.endExecute(slot.seq, false);
        else tracker.endMutation(slot.seq, false);
        return denyDefinitive();
      }
      opSeq = slot.seq;
      if (isExecuteTool) {
        opEpoch = slot.epoch;
      }
      effectiveTimeoutMs = Math.max(1, timeoutMs - Math.floor(performance.now() - waitStart));
    }
    let receivedResponse = false;
    let definitiveRejection = false;
    let executeFinished = false;
    let result: Record<string, unknown>;
    try {
      result = isEditTool
        ? await sendControl("tools/call", { name, arguments: preparedArgs }, effectiveTimeoutMs)
        : await send("tools/call", { name, arguments: preparedArgs }, false, effectiveTimeoutMs);
      receivedResponse = true;
      if (isExecuteTool) {
        executeFinished = true;
        policy.recordOwnedJobs(tracker.finishExecute(opSeq, result, opEpoch, abort.signal.aborted));
      }
    } catch (err) {
      definitiveRejection = isDefinitiveRejectionError(err);
      if (jobControl.has(name) && !isTransientControlTransportError(err) && !abort.signal.aborted) {
        tracker.noteCorruptedJobControlCall(requestedJobControlIds, name);
      }
      throw err;
    } finally {
      if (isExecuteTool && !executeFinished) {
        tracker.endExecute(
          opSeq,
          (!receivedResponse && !definitiveRejection) || abort.signal.aborted,
        );
      } else if (isEditTool) {
        tracker.endMutation(opSeq, !receivedResponse && !definitiveRejection);
      }
    }
    if (abort.signal.aborted) return deny();
    if (jobControl.has(name)) {
      tracker.ingestJobControlOutput(result, requestedJobControlIds, jobControlEpoch, name);
    }
    if (isMcpResultErrorEnvelope(result)) {
      if (failOnToolError) return deny();
      return policy.redact(result, { reversible: false });
    }
    return policy.redact(result, { reversible: sourceRead.has(name) });
  };
  if (tools.some((t) => t.name === "list_project_files"))
    await call("list_project_files", { path: "." }, true);
  else if (tools.some((t) => t.name === "get_git_status")) await call("get_git_status", {}, true);
  else if (tools.some((t) => t.name === "search_project_texts"))
    await call("search_project_texts", { queries: [{ pattern: "__zxcz_probe__" }] }, true);
  else return deny();
  return {
    close: () => abort.abort(),
    fenceStop: () => {
      tracker.fence();
      abort.abort();
    },
    hasPendingStopWork: () => tracker.hasPendingStopWork(),
    stopJobs: () => tracker.stopJobs(),
    reconcilePendingWork: () => tracker.reconcilePendingWork(),
    exportPendingState: () => tracker.exportPendingState(),
    adoptPendingState: (state: RemotePendingWorkState) => {
      tracker.adoptPendingState(state);
      policy.recordOwnedJobs(state.ownedJobIds ?? []);
    },
    onStateChange: (listener: (options?: { readonly requireDurable?: boolean }) => void) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    async handle(message: unknown) {
      const { method, params } = record(message);
      if (method === "initialize")
        return { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: info };
      if (method === "ping") return {};
      if (method === "tools/list") return { tools };
      if (method !== "tools/call") return deny();
      const request = record(params);
      if (typeof request.name !== "string") return deny();
      return call(request.name, request.arguments ?? {});
    },
  };
}
