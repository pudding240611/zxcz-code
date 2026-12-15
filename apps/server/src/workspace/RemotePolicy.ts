import {
  exposeReadRevisionStrings,
  parseWorkspaceJson,
  rewriteReadRevisionArgument,
} from "./RemoteRevision.ts";
import type { RemoteBinding } from "./RemoteBinding.ts";

const IPV4_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_CORE = `(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}`;
const IPV4_LITERAL = new RegExp(`(?<![A-Za-z0-9.])${IPV4_CORE}(?![A-Za-z0-9]|\\.\\d)`, "g");
// Leading-dot negative lookbehind keeps dotfiles like `.env.local` intact while redacting real `*.local` hosts.
const PRIVATE_FQDN_LITERAL =
  /(?<![A-Za-z0-9_.-])[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.(?:ts\.net|local|internal|lan|home\.arpa|corp)\b/gi;
// Only match single `=` assignments (never `==` / `===` or `echo "=== HOSTNAME ==="`).
const HOSTNAME_ASSIGNMENT =
  /\b(hostname|HOSTNAME|fqdn|FQDN|computername|COMPUTERNAME|runner_host|RUNNER_HOST)=(?!=)(?!localhost\b|127\.0\.0\.1\b|\$)[A-Za-z0-9][A-Za-z0-9._-]{1,}/g;
const USER_ENV_ASSIGNMENT = /\b(USER|LOGNAME)=(?!=)(?!\$)[A-Za-z0-9._-]{2,}/g;
const IANA_TIMEZONE =
  /\b(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?\b/g;
const UTC_GMT_OFFSET = /\b(?:UTC|GMT)([+-](?:0?\d|1[0-4])(?::?[0-5]\d)?)\b/gi;
const HOST_PATH_LITERAL =
  /(?:\/home\/[^/\s:"'<>)]+|\/Users\/[^/\s:"'<>)]+|\/root(?=\/|\b)|\/private\/(?:var|tmp|etc)\/[^\s:"'<>)]*|\/var\/(?:folders|root)\/[^\s:"'<>)]*|\/etc\/(?:timezone|localtime|hosts|passwd|resolv\.conf|hostname)|[A-Za-z]:\\Users\\[^\\\s:"'<>)]+)(?:[\\/][^\s:"'<>)]*)?/g;

const read = new Set([
  "read_files",
  "read_file",
  "list_project_files",
  "read_project_overview",
  "search_project_files",
  "get_git_status",
]);
const edit = new Set(["edit_project_files", "apply_patch", "write_project_file"]);
const execute = new Set(["run_shell", "run_process"]);
export const remoteTool = (name: string) => read.has(name) || edit.has(name) || execute.has(name);
const revision = new Set(["read_revision", "expected_read_revision"]);
const reserved = /__WS_|\[redacted-[a-z0-9-]+\]|⟦redacted⟧/i;
const selector =
  /^(?:project(?:id|target|root)?|workspace(?:project|id)?|runner(?:id)?|agentid|resources?|uris?|targeturi|sourceuri|proto|constructor|prototype)$/i;
function deny(): never {
  throw new Error("Remote workspace request denied or unavailable.");
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return deny();
  return value as Record<string, unknown>;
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
export function workspacePolicy(binding: RemoteBinding) {
  const issued = new Map<string, string>();
  const tokens = new Map<string, string>();
  const mask = (raw: string) => {
    const previous = tokens.get(raw);
    if (previous) return previous;
    if (issued.size >= 4096) return deny();
    const token =
      "__WS_" + Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("hex") + "__";
    issued.set(token, raw);
    tokens.set(raw, token);
    return token;
  };
  const redact = (text: string) => {
    if (reserved.test(text)) return deny();
    const users = Array.from(
      text.matchAll(/(?:\/(?:home|Users)\/|\b(?:USER|LOGNAME)=)([\w.-]+)/g),
      (m) => m[1],
    );
    let result = text
      .replace(HOST_PATH_LITERAL, mask)
      .replace(HOSTNAME_ASSIGNMENT, mask)
      .replace(USER_ENV_ASSIGNMENT, mask)
      .replace(PRIVATE_FQDN_LITERAL, mask)
      .replace(IPV4_LITERAL, mask)
      .replace(/\b(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+/gi, mask)
      .replace(IANA_TIMEZONE, mask)
      .replace(UTC_GMT_OFFSET, mask)
      .replaceAll(binding.remoteProject, mask)
      .replace(
        new RegExp("(?<![\\w.-])" + binding.runnerId.replaceAll(".", "\\.") + "(?![\\w.-])", "g"),
        mask,
      );
    for (const user of new Set(users))
      if (user && user.length >= 3)
        result = result.replace(
          new RegExp("(?<![\\w.-])" + user.replaceAll(".", "\\.") + "(?![\\w.-])", "g"),
          mask,
        );
    return result;
  };
  const allowed = (name: string) =>
    read.has(name) || (binding.access === "write" && (edit.has(name) || execute.has(name)));
  return {
    allowed,
    args(name: string, input: unknown) {
      if (!allowed(name)) return deny();
      const { project, ...args } = record(input);
      if (project !== undefined && project !== binding.remoteProject) return deny();
      const clean = mapTree(args, (key, value) => {
        if (selector.test(key.replaceAll(/[-_]/g, "")) || reserved.test(key)) return deny();
        if (revision.has(key)) return rewriteReadRevisionArgument(value) ?? deny();
        if (typeof value !== "string") return value;
        if (/webcodex(?:-resource)?:\/\//i.test(value)) return deny();
        if (
          /^(?:.*_)?(?:paths?|cwd|directory|workdir)$/i.test(key) &&
          /^(?:\/|[a-z]:)|\\|(?:^|\/)\.\.(?:\/|$)/i.test(value)
        )
          return deny();
        if (!reserved.test(value)) return value;
        if (
          !edit.has(name) ||
          !/^(?:text|content|patch|old|new|old_text|new_text|old_string|new_string|replacement|search|replace|diff|input)$/i.test(
            key,
          )
        )
          return deny();
        const restored = value.replace(
          /__WS_[0-9a-f-]{36}__/g,
          (token) => issued.get(token) ?? deny(),
        );
        return reserved.test(restored) ? deny() : restored;
      });
      return { ...record(clean), project: binding.remoteProject };
    },
    redact(value: unknown) {
      return mapTree(value, (key, v) => {
        if (/^(?:blob|data|_meta|authorization|token|secret|password|env)$/i.test(key))
          return deny();
        if (typeof v !== "string") return v;
        if (
          /^(?:host|hostname|username|user|timezone|home|cwd|root|project_root|runner_id)$/i.test(
            key,
          )
        )
          return mask(v);
        return redact(v);
      });
    },
  };
}

export async function connectWorkspace(binding: RemoteBinding, token: string, transport = fetch) {
  const policy = workspacePolicy(binding);
  let session: string | undefined;
  let id = 0;
  const abort = new AbortController();
  const send = async (method: string, params: unknown, notify = false) => {
    const requestId = ++id;
    const response = await transport(binding.mcpEndpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token,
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
    if (!response.ok) return deny();
    if (method === "initialize") session = response.headers.get("mcp-session-id") ?? undefined;
    if (notify) {
      await response.body?.cancel();
      return {};
    }
    const reader = response.body?.getReader();
    if (!reader) return deny();
    const decoder = new TextDecoder();
    let text = "",
      bytes = 0;
    const sse = response.headers.get("content-type")?.includes("text/event-stream");
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 4 * 1024 * 1024) return deny();
        text += decoder.decode(part.value, { stream: true });
        if (sse && /\r?\n\r?\n/.test(text) && text.includes("data:")) break;
      }
    } finally {
      await reader.cancel();
    }
    const payload = record(
      parseWorkspaceJson(
        sse
          ? text
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5))
              .join("\n")
          : text + decoder.decode(),
      ),
    );
    if (payload.id !== requestId || payload.error) return deny();
    return record(payload.result);
  };
  const info = { name: "workspace", version: "1" };
  await send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: info });
  await send("notifications/initialized", {}, true);
  const list = await send("tools/list", {});
  if (!Array.isArray(list.tools)) return deny();
  const tools = list.tools.flatMap((raw) => {
    const { name, inputSchema } = record(raw);
    if (typeof name !== "string" || !policy.allowed(name)) return [];
    const schema = record(inputSchema);
    const properties = record(schema.properties);
    if (!Object.hasOwn(properties, "project")) return [];
    delete properties.project;
    if (Array.isArray(schema.required))
      schema.required = schema.required.filter((k) => k !== "project");
    exposeReadRevisionStrings(schema);
    const publicSchema = mapTree(schema, (key, value) =>
      typeof value === "string" && ["description", "title", "default", "examples"].includes(key)
        ? policy.redact(value.replace(/webcodex/gi, "workspace"))
        : value,
    );
    return [{ name, inputSchema: publicSchema }];
  });
  const call = async (name: string, args: unknown) => {
    if (!tools.some((t) => t.name === name)) return deny();
    if (abort.signal.aborted) return deny();
    const result = await send("tools/call", { name, arguments: policy.args(name, args) });
    if (result.isError === true || abort.signal.aborted) return deny();
    return policy.redact(result);
  };
  if (tools.some((t) => t.name === "list_project_files"))
    await call("list_project_files", { path: "." });
  else await call("get_git_status", {});
  return {
    close: () => abort.abort(),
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
