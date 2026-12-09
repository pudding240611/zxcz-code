// No T3 imports inside the string; resolve Pi and typebox from the user's Pi install.
import { T3_CODE_ORCHESTRATION_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

export const PI_T3_MCP_EXTENSION_FILENAME = "pi-t3-mcp-extension.ts";

export const T3_MCP_URL_ENV = "T3_MCP_URL";
export const T3_WEBCODEX_MCP_URL_ENV = "T3_WEBCODEX_MCP_URL";
export const T3_MCP_BEARER_ENV = "T3_MCP_BEARER_TOKEN";
export const T3_PI_RUNTIME_MODE_ENV = "T3_PI_RUNTIME_MODE";
export const T3_PI_MCP_EXTENSION_PATH_ENV = "T3_PI_MCP_EXTENSION_PATH";
export const T3_PI_WORKSPACE_INSTRUCTIONS_PATH_ENV = "T3_PI_WORKSPACE_INSTRUCTIONS_PATH";
export const PI_T3_SERVICE_TIER_COMMAND = "t3-service-tier";

// These tools trigger file-change approvals, bypassed by Auto-accept edits.
export const PI_FILE_CHANGE_TOOLS = ["edit", "write"] as const;

export const PI_T3_MCP_EXTENSION_SOURCE = `\
import { stripFrontmatter, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { Type } from "typebox";

const URL_ENV = ${JSON.stringify(T3_MCP_URL_ENV)};
const WEBCODEX_URL_ENV = ${JSON.stringify(T3_WEBCODEX_MCP_URL_ENV)};
const TOKEN_ENV = ${JSON.stringify(T3_MCP_BEARER_ENV)};
const RUNTIME_MODE_ENV = ${JSON.stringify(T3_PI_RUNTIME_MODE_ENV)};
const EXTENSION_PATH_ENV = ${JSON.stringify(T3_PI_MCP_EXTENSION_PATH_ENV)};
const WORKSPACE_INSTRUCTIONS_PATH_ENV = ${JSON.stringify(T3_PI_WORKSPACE_INSTRUCTIONS_PATH_ENV)};
const ORCHESTRATION_INSTRUCTIONS = ${JSON.stringify(T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim())};
const PULL_REQUEST_LINKING_INSTRUCTIONS = ${JSON.stringify(PULL_REQUEST_LINKING_INSTRUCTIONS)};
const SERVICE_TIER_COMMAND = ${JSON.stringify(PI_T3_SERVICE_TIER_COMMAND)};
const PROTOCOL = "2025-06-18";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const FILE_CHANGE_TOOLS = new Set(${JSON.stringify(PI_FILE_CHANGE_TOOLS)});

type RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonRpcResponse = {
  readonly id?: number | string;
  readonly result?: JsonValue;
  readonly error?: { readonly message?: string };
};

type McpTool = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: { readonly readOnlyHint?: boolean };
  readonly outputSchema?: Record<string, unknown>;
};

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function runtimeMode(): RuntimeMode {
  const value = env(RUNTIME_MODE_ENV);
  return value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
    ? value
    : "full-access";
}

// T3 keys "Always allow this session" on this text, so a cut summary ends with the
// full input's hash: calls that differ only past the cut get separate grants.
function toolInputSummary(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= 4_000) return text;
  const hash = NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
  return text.slice(0, 4_000) + "\\n... " + (text.length - 4_000) +
    " more characters not shown (sha256 " + hash + ")";
}

function parseSseOrJson(body: string, contentType: string): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\\n")) {
      const trimmed = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (trimmed.length === 0) continue;
      const parsed = JSON.parse(trimmed) as JsonRpcResponse;
      if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
        return parsed;
      }
    }
    throw new Error("MCP SSE response had no JSON-RPC payload.");
  }
  return JSON.parse(body) as JsonRpcResponse;
}

function jsonSchemaToTypebox(schema: Record<string, unknown> | undefined) {
  const unsafe = (Type as { Unsafe?: (value: unknown) => unknown }).Unsafe;
  if (typeof unsafe === "function" && schema !== undefined) {
    // Zero-argument MCP tools may omit "properties", which some OpenAI-compatible
    // servers reject. Declare it, as Pi does for its own MCP tools.
    return unsafe({
      ...schema,
      type: schema.type ?? "object",
      ...(schema.properties === undefined ? { properties: {} } : {}),
    });
  }
  return Type.Object({}, { additionalProperties: true });
}

type ModelContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function mcpModelContent(result: unknown): ModelContent[] {
  if (result === null || result === undefined) return [];
  if (typeof result !== "object") return [{ type: "text", text: String(result) }];
  const record = result as {
    readonly content?: ReadonlyArray<{
      readonly type?: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    readonly structuredContent?: unknown;
  };
  const content: ModelContent[] = [];
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
        content.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  // Structured output belongs to scripts. Only use it as model text when
  // the server supplied no model-facing blocks, matching Pi's native MCP tools.
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(record.structuredContent ?? result) });
  }
  return content;
}

function mcpScriptResult(result: JsonValue | undefined) {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const { _meta: _ignored, ...scriptResult } = result;
  return scriptResult;
}

function mcpOutputSchema(tool: McpTool) {
  return jsonSchemaToTypebox({
    type: "object",
    properties: {
      content: { type: "array", items: { type: "object" } },
      ...(tool.outputSchema === undefined ? {} : { structuredContent: tool.outputSchema }),
      isError: { type: "boolean" },
      _meta: { type: "object" },
    },
    required: ["content"],
  });
}

function isMcpToolError(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "isError" in result &&
    result.isError === true
  );
}

function createMcpClient(endpoint: string, token: string, onSessionReset?: () => void) {
  let nextId = 1;
  let sessionId: string | undefined;
  let reconnecting: Promise<void> | undefined;
  let needsReconnect = false;
  let closed = false;

  const authHeader = token.startsWith("Bearer ") ? token : \`Bearer \${token}\`;

  const headers = (includeSession = true): Record<string, string> => {
    const next: Record<string, string> = {
      accept: "application/json, text/event-stream",
      authorization: authHeader,
      "content-type": "application/json",
      // Effect's HTTP MCP rejects post-initialize requests without this
      // (400). The worktree client in McpHttpServer tests sends the same
      // header; initialize itself does not require it.
      "mcp-protocol-version": PROTOCOL,
    };
    if (includeSession && sessionId !== undefined) next["mcp-session-id"] = sessionId;
    return next;
  };

  const deleteSession = async (targetSessionId: string) => {
    await fetch(endpoint, {
      method: "DELETE",
      headers: {
        Authorization: authHeader,
        "MCP-Session-Id": targetSessionId,
      },
      signal: AbortSignal.timeout(2_000),
    }).catch(() => undefined);
  };

  const waitWithSignal = async <T>(promise: Promise<T>, waitSignal?: AbortSignal): Promise<T> => {
    if (waitSignal === undefined) return promise;
    if (waitSignal.aborted) {
      void promise.catch(() => undefined);
      throw waitSignal.reason ?? new Error("Aborted");
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(waitSignal.reason ?? new Error("Aborted"));
      waitSignal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          waitSignal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          waitSignal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };

  const resetSession = async (cleanupSignal?: AbortSignal) => {
    const activeSession = sessionId;
    if (activeSession === undefined) return;
    sessionId = undefined;
    if (!closed) needsReconnect = true;
    const cleanup = deleteSession(activeSession);
    if (cleanupSignal?.aborted) {
      void cleanup;
      return;
    }
    await waitWithSignal(cleanup, cleanupSignal).catch(() => undefined);
  };

  const notify = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const sentSessionId = sessionId;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal,
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) {
      if (closed) {
        if (nextSession !== sentSessionId) {
          await deleteSession(nextSession);
        }
      } else if (sessionId === sentSessionId || sessionId === undefined) {
        sessionId = nextSession;
      }
    }
    if (!response.ok) {
      throw new Error(\`MCP \${method} failed (\${response.status})\`);
    }
  };

  const startReconnect = (signal?: AbortSignal): Promise<void> => {
    if (reconnecting !== undefined) return reconnecting;
    if (signal?.aborted) {
      needsReconnect = true;
      if (!closed) onSessionReset?.();
      return Promise.reject(signal.reason ?? new Error("Aborted"));
    }
    const reconnectSignal =
      signal !== undefined
        ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000);
    const attempt = connectSession(reconnectSignal)
      .then(() => {
        if (!closed) needsReconnect = false;
      })
      .catch((error) => {
        needsReconnect = true;
        if (!closed) onSessionReset?.();
        throw error;
      })
      .finally(() => {
        if (reconnecting === attempt) reconnecting = undefined;
      });
    void attempt.catch(() => undefined);
    reconnecting = attempt;
    return attempt;
  };

  const sendRequest = async (
    method: string,
    params: unknown,
    signal: AbortSignal | undefined,
    allowSessionRetry: boolean,
  ): Promise<unknown> => {
    const isInit = method === "initialize";
    if (!isInit) {
      if (reconnecting !== undefined) {
        await waitWithSignal(reconnecting, signal);
        if (closed) {
          throw new Error(\`MCP \${method} aborted because client closed\`);
        }
      }
      if (needsReconnect && !closed) {
        const attempt = startReconnect(signal);
        await waitWithSignal(attempt, signal);
        if (closed) {
          throw new Error(\`MCP \${method} aborted because client closed\`);
        }
      }
    }
    const id = nextId++;
    const sentSessionId = isInit ? undefined : sessionId;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(!isInit),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    const nextSession = response.headers.get("mcp-session-id");
    // Handle expired-session 404 before reading the body so an abort during body read
    // cannot leave the expired session cached or skip onSessionReset.
    if (
      response.status === 404 &&
      !isInit &&
      sentSessionId !== undefined &&
      !closed
    ) {
      void response.body?.cancel().catch(() => undefined);
      if (!allowSessionRetry) {
        if (sessionId === sentSessionId) {
          sessionId = undefined;
          needsReconnect = true;
          onSessionReset?.();
        }
        throw new Error(\`MCP \${method} failed (404)\`);
      }
      if (reconnecting !== undefined) {
        await waitWithSignal(reconnecting, signal);
        if (closed) {
          throw new Error(\`MCP \${method} aborted because client closed\`);
        }
        return sendRequest(method, params, signal, false);
      }
      if (sessionId !== undefined && sessionId !== sentSessionId) {
        return sendRequest(method, params, signal, false);
      }
      if (sessionId === sentSessionId) sessionId = undefined;
      needsReconnect = true;
      if (signal?.aborted) {
        if (!closed) onSessionReset?.();
        signal.throwIfAborted();
      }
      const attempt = startReconnect(signal);
      await waitWithSignal(attempt, signal);
      if (closed) {
        throw new Error(\`MCP \${method} aborted because client closed\`);
      }
      return sendRequest(method, params, signal, false);
    }
    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      if (nextSession && (isInit || nextSession !== sentSessionId)) {
        void deleteSession(nextSession);
      }
      throw error;
    }
    if (!response.ok) {
      if (nextSession && (isInit || nextSession !== sentSessionId)) {
        void deleteSession(nextSession);
      }
      throw new Error(\`MCP \${method} failed (\${response.status}): \${body.slice(0, 400)}\`);
    }
    const parsed =
      body.length === 0
        ? undefined
        : parseSseOrJson(body, response.headers.get("content-type") ?? "");
    if (parsed?.error) {
      if (nextSession && (isInit || nextSession !== sentSessionId)) {
        void deleteSession(nextSession);
      }
      throw new Error(parsed.error.message ?? \`MCP \${method} returned an error\`);
    }
    if (nextSession) {
      if (closed) {
        if (isInit || nextSession !== sentSessionId) {
          await deleteSession(nextSession);
        }
      } else if (isInit || sessionId === sentSessionId || sessionId === undefined) {
        sessionId = nextSession;
      }
    }
    return parsed?.result;
  };

  const request = (method: string, params?: unknown, signal?: AbortSignal) =>
    sendRequest(method, params, signal, true);

  const connectSession = async (signal?: AbortSignal) => {
    if (closed) return;
    await sendRequest(
      "initialize",
      {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: "t3-pi-mcp", version: "1.0.0" },
      },
      signal,
      false,
    );
    if (closed) return;
    try {
      await notify("notifications/initialized", {}, signal);
    } catch (error) {
      await resetSession(signal);
      throw error;
    }
    if (!closed) needsReconnect = false;
  };

  return {
    connect: connectSession,
    async listTools(signal?: AbortSignal) {
      const tools: McpTool[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = (await request(
          "tools/list",
          cursor === undefined ? {} : { cursor },
          signal,
        )) as { tools?: McpTool[]; nextCursor?: string } | undefined;
        if (!Array.isArray(result?.tools)) throw new Error("Invalid MCP tool catalog");
        tools.push(...result.tools);
        cursor = result?.nextCursor;
        if (cursor) {
          if (seen.has(cursor) || seen.size >= 63) throw new Error("MCP tool catalog exceeded page limit");
          seen.add(cursor);
        }
      } while (cursor);
      return tools;
    },
    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
    resetSession,
    async close() {
      closed = true;
      if (reconnecting !== undefined) {
        await reconnecting.catch(() => undefined);
      }
      const activeSession = sessionId;
      if (activeSession === undefined) return;
      sessionId = undefined;
      await deleteSession(activeSession);
    },
  };
}

export default async function t3McpExtension(pi: ExtensionAPI) {
  // RPC has no trust prompt, so Pi skips an untrusted folder's protected resources. Session
  // replacement reruns this factory without project_trust, and T3 drops notices outside a turn,
  // so check each session's first turn. An explicit --no-approve is deliberate and stays quiet.
  let projectTrustChecked = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (projectTrustChecked) return;
    projectTrustChecked = true;
    if (ctx.isProjectTrusted() || process.argv.some((arg) => arg === "--no-approve" || arg === "-na")) return;
    ctx.ui.notify(
      \`Pi did not load project settings, extensions, skills, prompts, MCP servers or system prompt files for \${ctx.cwd} because the folder is not trusted. To load them, run the configured Pi binary there with the same PI_CODING_AGENT_DIR (if set), trust the folder or its parent with /trust, then start a new thread in that same worktree. To trust every project, add --approve to Pi's launch arguments in zxcz Code settings; to keep them off without this notice, add --no-approve.\`,
      "warning",
    );
  });

  // Keep skill chips in the request. Pi expands only one leading /skill:
  // command, so use its own frontmatter loader for every selected chip here.
  pi.on("input", async (event, ctx) => {
    if (!event.text.includes("$")) return;
    const commands = pi.getCommands().filter((command) => command.source === "skill");
    const nativeSkill = /^\\/skill:([^ ]+)(?: |$)/.exec(event.text)?.[1];
    const seen = new Set<string>(nativeSkill === undefined ? [] : [nativeSkill]);
    const blocks: string[] = [];
    for (const match of event.text.matchAll(/(^|\\s)\\$([^\\s]+)(?=\\s|$)/g)) {
      const name = match[2];
      if (name === undefined || seen.has(name)) continue;
      const command = commands.find((candidate) => candidate.name === "skill:" + name);
      if (command === undefined) continue;
      seen.add(name);
      const path = command.sourceInfo.path;
      try {
        const body = stripFrontmatter(await NodeFSP.readFile(path, "utf8")).trim();
        blocks.push(
          \`<skill name="\${name}" location="\${path}">\\nReferences are relative to \${NodePath.dirname(path)}.\\n\\n\${body}\\n</skill>\`,
        );
      } catch {
        ctx.ui.notify(\`Could not load skill \${name} from \${path}.\`, "error");
      }
    }
    if (blocks.length === 0) return;
    return {
      action: "transform",
      text: event.text + "\\n\\n" + blocks.join("\\n\\n"),
      images: event.images,
    };
  });

  // Pi has no service tier setting, so T3 sets one through this command before each turn.
  // Only a tier the active model advertises is sent; Standard sends none.
  let serviceTier: string | undefined;
  pi.registerCommand(SERVICE_TIER_COMMAND, {
    description: "Set the service tier zxcz Code sends with provider requests",
    handler: async (args) => {
      serviceTier = args.trim() || undefined;
    },
  });

  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
    const replacement = { ...payload } as Record<string, unknown>;
    let changed = false;
    // Workaround for an upstream Pi context-budgeting bug: pi-ai reuses the
    // previous response's usage even when a fork's instructions/tools differ,
    // then reserves almost all remaining context for output. OpenRouter can
    // reject even a short conversation. Remove this cap when Pi accounts for
    // the current request prefix reliably (api/simple-options + utils/estimate).
    if (ctx.model?.provider === "openrouter") {
      for (const key of ["max_tokens", "max_completion_tokens"]) {
        const limit = replacement[key];
        if (typeof limit === "number" && Number.isFinite(limit) && limit > 32_768) {
          replacement[key] = 32_768;
          changed = true;
        }
      }
    }
    const tiers = (ctx.model as { serviceTiers?: unknown } | undefined)?.serviceTiers;
    if (
      serviceTier !== undefined &&
      Array.isArray(tiers) &&
      tiers.some((tier) => tier?.id === serviceTier)
    ) {
      replacement.service_tier = serviceTier;
      changed = true;
    }
    if (changed) return replacement;
  });

  // Pi deliberately leaves permission policy to extensions. T3's injected
  // bridge uses Pi's public blocking tool hook so the shared runtime modes
  // keep their normal meaning without replacing or shadowing Pi's runtime.
  // Only Pi's own search is known to be read-only. An extension that replaces
  // it keeps the name, and cannot discover deferred tools either.
  // OmO reports Pi's builtin search with angle brackets around the same path.
  const BUILTIN_TOOL_SEARCH_PATHS = new Set(["builtin:tool-search", "<builtin:tool-search>"]);
  const hasBuiltinToolSearch = () =>
    typeof pi.getAllTools === "function" &&
    pi.getAllTools().some((tool) => tool.name === "tool_search" && BUILTIN_TOOL_SEARCH_PATHS.has(tool.sourceInfo?.path ?? ""));

  const readOnlyMcpTools = new Set<string>();
  const remoteEditTools = new Set<string>();
  const isBridgeTool = (name: string) => {
    const extensionPath = env(EXTENSION_PATH_ENV);
    if (extensionPath === undefined || typeof pi.getAllTools !== "function") return false;
    // A user extension may own the same name. Only our registered HTTP bridge
    // may inherit the canonical zxcz Code server's read-only annotation.
    return pi.getAllTools().some((tool) => tool.name === name &&
      typeof tool.sourceInfo?.path === "string" &&
      NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath));
  };

  pi.on("tool_call", async (event, ctx) => {
    const mode = runtimeMode();
    if (mode === "full-access") return;
    if ((event.toolName === "tool_search" ? hasBuiltinToolSearch() : READ_ONLY_TOOLS.has(event.toolName)) ||
        (readOnlyMcpTools.has(event.toolName) && isBridgeTool(event.toolName))) {
      return;
    }
    if (mode === "auto-accept-edits" && (FILE_CHANGE_TOOLS.has(event.toolName) ||
        (remoteEditTools.has(event.toolName) && isBridgeTool(event.toolName)))) {
      return;
    }
    const approved = await ctx.ui.confirm(
      \`Allow \${event.toolName}?\`,
      toolInputSummary(event.input),
      { signal: ctx.signal },
    );
    if (!approved) {
      return { block: true, reason: \`\${event.toolName} was declined in zxcz Code.\` };
    }
  });

  const endpoint = env(URL_ENV);
  const webcodexEndpoint = env(WEBCODEX_URL_ENV);
  const token = env(TOKEN_ENV);
  const workspaceInstructionsPath = env(WORKSPACE_INSTRUCTIONS_PATH_ENV);
  let refreshCatalog:
    | (() => Promise<{ readonly orchestration: boolean; readonly workspace: boolean }>)
    | undefined;
  let reconcileDiscovery: ((ctx: Pick<ExtensionContext, "model">) => void) | undefined;
  if (workspaceInstructionsPath !== undefined || (endpoint !== undefined && token !== undefined)) {
    // Keep guidance in the system prompt so leading slash commands still expand.
    pi.on("before_agent_start", async (event, ctx) => {
      const availability = (await refreshCatalog?.()) ?? {
        orchestration: false,
        workspace: false,
      };
      reconcileDiscovery?.(ctx);
      const orchestrationInstructions = availability.orchestration
        ? ORCHESTRATION_INSTRUCTIONS + "\\n\\n" + PULL_REQUEST_LINKING_INSTRUCTIONS
        : "";
      const workspace = workspaceInstructionsPath === undefined
        ? undefined
        : JSON.parse(await NodeFSP.readFile(workspaceInstructionsPath, "utf8")) as {
            available: string;
            unavailable: string;
          };
      const exampleRemoteTool =
        webcodexEndpoint !== undefined
          ? "mcp__webcodex__read_files"
          : "mcp__t3-code__remote_read_files";
      const workspaceInstructions = [
        (availability.workspace ? workspace?.available : workspace?.unavailable) ?? "",
        availability.workspace &&
        workspace?.available !== workspace?.unavailable &&
        hasBuiltinToolSearch()
          ? "Use Pi's tool_search with the registered name, such as " +
            exampleRemoteTool +
            ", to load a remote tool."
          : "",
      ].filter(Boolean).join("\\n\\n");
      const sections = event.systemPromptOptions?.sections;
      if (sections && typeof sections === "object" && event.systemPromptOptions?.forceSystemPrompt === undefined) {
        // A full prompt override bypasses Pi's later section rendering.
        if (orchestrationInstructions !== "") sections.t3_code_orchestration = orchestrationInstructions;
        else delete sections.t3_code_orchestration;
        if (workspaceInstructions === "") delete sections.t3_code_workspace;
        else sections.t3_code_workspace = workspaceInstructions;
        return undefined;
      }
      const instructions = [orchestrationInstructions, workspaceInstructions].filter(Boolean).join("\\n\\n");
      return instructions === "" ? undefined : { systemPrompt: event.systemPrompt + "\\n\\n" + instructions };
    });
  }
  if (endpoint === undefined || token === undefined) {
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.notify(
        "t3-code MCP unavailable: T3_MCP_URL or T3_MCP_BEARER_TOKEN is missing.",
        "warning",
      );
    });
    return;
  }

  // Tool exposure arrived with registerMcpServer in Pi 0.99. Keep the HTTP
  // bridge as the credential owner: mcp.json overrides native registrations.
  const supportsExposure = "registerMcpServer" in pi && typeof pi.registerMcpServer === "function";
  const ALIAS_PREFIX = "mcp__t3_code__";
  let deferOptionalTools = supportsExposure;
  const inactive = new Set<string>();
  const restoreActive = new Set<string>();

  type McpMount = {
    readonly serverName: string;
    readonly publicPrefix: string;
    readonly aliasPrefix: string | undefined;
    readonly getCatalog: () => ReadonlyMap<string, McpTool>;
    readonly followsPublicTool: (
      name: string,
      registered: ReadonlySet<string>,
      active: ReadonlyArray<string>,
    ) => boolean;
    readonly registerAll: () => void;
    readonly ensureStarted: (timeoutMs?: number) => Promise<void>;
    readonly refresh: () => Promise<boolean>;
    readonly close: () => Promise<void>;
  };

  const createMount = (config: {
    readonly serverName: string;
    readonly endpoint: string;
    readonly publicPrefix: string;
    readonly aliasPrefix?: string;
    readonly directTools: ReadonlySet<string>;
  }): McpMount => {
    let started: Promise<void> | undefined;
    const client = createMcpClient(config.endpoint, token, () => {
      started = undefined;
    });
    let catalog = new Map<string, McpTool>();
    const isDeferred = (name: string) => deferOptionalTools && !config.directTools.has(name);
    // An alias follows its public tool: gone when --exclude-tools removed it,
    // off while a direct one is off.
    const followsPublicTool = (
      name: string,
      registered: ReadonlySet<string>,
      active: ReadonlyArray<string>,
    ) =>
      registered.has(config.publicPrefix + name) &&
      (isDeferred(name) || active.includes(config.publicPrefix + name));

    const registerTools = (tools: Iterable<McpTool>, hidden = false) => {
      // Preserve public names for saved loadouts and tool selectors. The alias,
      // Pi's own MCP name for T3, reserves it against Pi's configured MCP servers.
      // model-only keeps it out of codemode; it hides its own declaration.
      const prefixes =
        config.aliasPrefix !== undefined
          ? [config.publicPrefix, config.aliasPrefix]
          : [config.publicPrefix];
      for (const tool of tools) {
        const name = tool.name;
        for (const prefix of prefixes) {
          const toolName = \`\${prefix}\${name}\`;
          if (!hidden && tool.annotations?.readOnlyHint === true) readOnlyMcpTools.add(toolName);
          else readOnlyMcpTools.delete(toolName);
          if (!hidden && config.serverName === "t3-code" && name === "remote_edit_files") {
            remoteEditTools.add(toolName);
          } else {
            remoteEditTools.delete(toolName);
          }
          if (hidden) inactive.add(toolName);
          else inactive.delete(toolName);
          const isAlias = config.aliasPrefix !== undefined && prefix === config.aliasPrefix;
          const exposure = hidden
            ? "hidden"
            : isAlias
              ? "model-only"
              : isDeferred(name)
                ? "deferred"
                : "direct";
          if (hidden && !supportsExposure) continue;
          pi.registerTool({
            name: toolName,
            label: name,
            // Pi records active declarations in the transcript even when hidden, and
            // estimates context from them. The model sees only the public schema;
            // T3's server still validates the arguments.
            description: isAlias
              ? "Same as " + config.publicPrefix + name + "."
              : (tool.description ?? name),
            parameters: jsonSchemaToTypebox(isAlias ? { type: "object" } : tool.inputSchema),
            ...(supportsExposure ? { outputSchema: mcpOutputSchema(tool) } : {}),
            ...(supportsExposure ? { exposure } : {}),
            ...(isAlias ? { prepareLoadout: () => ({ hiddenDeclarations: [toolName] }) } : {}),
            async execute(_toolCallId, params, signal) {
              // Another extension may switch the public tool off after reconciliation.
              if (
                !catalog.has(name) ||
                (isAlias &&
                  !followsPublicTool(
                    name,
                    new Set(pi.getAllTools().map((entry) => entry.name)),
                    pi.getActiveTools(),
                  ))
              ) {
                return {
                  content: [{ type: "text", text: \`Tool \${toolName} not found\` }],
                  details: {},
                  isError: true,
                };
              }
              const result = await client.callTool(
                name,
                (params ?? {}) as Record<string, unknown>,
                signal,
              );
              const content = mcpModelContent(result);
              if (
                isMcpToolError(result) &&
                !content.some((part) => part.type === "text" && part.text.length > 0)
              ) {
                content.push({
                  type: "text",
                  text: "MCP tool " + config.serverName + "/" + name + " returned an error",
                });
              }
              return {
                content,
                structuredContent: mcpScriptResult(result),
                details: { server: config.serverName, tool: name },
                ...(isMcpToolError(result) ? { isError: true } : {}),
              };
            },
          });
        }
      }
    };

    const applyCatalog = (tools: McpTool[]) => {
      const previous = catalog;
      catalog = new Map(tools.map((tool) => [tool.name, tool]));
      registerTools([...previous.values()].filter((tool) => !catalog.has(tool.name)), true);
      registerTools(
        tools.filter((tool) => JSON.stringify(previous.get(tool.name)) !== JSON.stringify(tool)),
      );
    };

    const ensureStarted = (timeoutMs = 10_000) => {
      if (started !== undefined) return started;
      const attempt = (async () => {
        const signal = AbortSignal.timeout(timeoutMs);
        try {
          await client.connect(signal);
          applyCatalog(await client.listTools(signal));
        } catch (error) {
          await client.resetSession(signal);
          throw error;
        }
      })();
      started = attempt;
      void attempt.catch(() => {
        if (started === attempt) started = undefined;
      });
      return attempt;
    };

    const refresh = async () => {
      const initialized = started !== undefined;
      try {
        await ensureStarted();
      } catch {
        return false;
      }
      if (initialized) {
        try {
          applyCatalog(await client.listTools(AbortSignal.timeout(10_000)));
        } catch {
          // An incomplete list must not replace the last usable catalog.
        }
      }
      return true;
    };

    return {
      serverName: config.serverName,
      publicPrefix: config.publicPrefix,
      aliasPrefix: config.aliasPrefix,
      getCatalog: () => catalog,
      followsPublicTool,
      registerAll: () => registerTools(catalog.values()),
      ensureStarted,
      refresh,
      close: () => client.close(),
    };
  };

  const t3Mount = createMount({
    serverName: "t3-code",
    endpoint,
    publicPrefix: "mcp__t3-code__",
    ...(supportsExposure ? { aliasPrefix: ALIAS_PREFIX } : {}),
    directTools: new Set(["orchestrator_capabilities", "delegate_task", "task_status"]),
  });
  const webcodexMount =
    webcodexEndpoint === undefined
      ? undefined
      : createMount({
          serverName: "webcodex",
          endpoint: webcodexEndpoint,
          publicPrefix: "mcp__webcodex__",
          directTools: new Set(),
        });
  const mounts = webcodexMount === undefined ? [t3Mount] : [t3Mount, webcodexMount];

  // CLI extensions load before builtins, and Pi keeps the first registration
  // of a tool name. Register now so the bridge owns the T3/WebCodex namespaces
  // even when mcp.json configures them. Bound initial startup below Pi's 15s
  // get_state RPC timeout and defer retrying failed mounts until after startup.
  const initialFailures = new Map<McpMount, unknown>();
  await Promise.all(
    mounts.map((mount) =>
      mount.ensureStarted(5_000).catch((error) => {
        initialFailures.set(mount, error);
      }),
    ),
  );

  refreshCatalog = async () => {
    const [orchestration, webcodexAvailable] = await Promise.all([
      t3Mount.refresh().then((ok) => {
        if (ok) initialFailures.delete(t3Mount);
        return ok;
      }),
      webcodexMount === undefined
        ? Promise.resolve(false)
        : webcodexMount.refresh().then((ok) => {
            if (ok) initialFailures.delete(webcodexMount);
            return ok;
          }),
    ]);
    return {
      orchestration,
      workspace: webcodexMount === undefined ? orchestration : webcodexAvailable,
    };
  };

  reconcileDiscovery = (ctx: Pick<ExtensionContext, "model">) => {
    const active = pi.getActiveTools();
    for (const name of active) if (inactive.has(name)) restoreActive.add(name);
    const restored = [...restoreActive].filter((name) => !inactive.has(name));
    for (const name of restored) restoreActive.delete(name);
    const keptActive = active.filter((name) => !inactive.has(name));
    if (keptActive.length !== active.length || restored.length > 0) {
      pi.setActiveTools([...new Set([...keptActive, ...restored])]);
    }
    if (!supportsExposure) return;
    // A disabled or replaced search builtin cannot discover deferred tools.
    const hasToolSearch = hasBuiltinToolSearch();
    const exposureChanged = deferOptionalTools !== hasToolSearch;
    deferOptionalTools = hasToolSearch;
    if (exposureChanged) {
      for (const mount of mounts) mount.registerAll();
    }
    // Completion gateways can silently drop calls to undeclared tools named
    // in history or guidance. Eagerly load T3/WebCodex schemas, including after
    // tree restores, while retaining deferred exposure for Pi's allowlist rules.
    // Pi still applies --tools/--exclude-tools to this active loadout.
    const required = [
      ...(hasToolSearch ? ["tool_search"] : []),
      ...(ctx.model?.api === "openai-completions"
        ? mounts.flatMap((mount) =>
            [...mount.getCatalog().keys()].map((name) => mount.publicPrefix + name),
          )
        : []),
    ];
    const current = pi.getActiveTools();
    const missing = required.filter((name) => !current.includes(name));
    if (missing.length > 0) pi.setActiveTools([...current, ...missing]);
    // An alias is callable only while active, and Pi records every active
    // declaration in the transcript, hidden or not. Calls to the alias of an
    // active public tool are renamed at message_end instead.
    const registered = new Set(pi.getAllTools().map((tool) => tool.name));
    const loaded = pi.getActiveTools();
    const aliases = [...t3Mount.getCatalog().values()]
      .filter(
        (tool) =>
          registered.has(ALIAS_PREFIX + tool.name) &&
          t3Mount.followsPublicTool(tool.name, registered, loaded) &&
          !loaded.includes("mcp__t3-code__" + tool.name),
      )
      .map((tool) => ALIAS_PREFIX + tool.name);
    const kept = loaded.filter((name) => !name.startsWith(ALIAS_PREFIX) || aliases.includes(name));
    const added = aliases.filter((name) => !loaded.includes(name));
    if (added.length > 0 || kept.length !== loaded.length) pi.setActiveTools([...kept, ...added]);
  };

  // Pi runs a message's tool calls after message_end handlers replace it.
  pi.on("message_end", (event) => {
    const message = event.message;
    if (!supportsExposure || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
    const active = pi.getActiveTools();
    let renamed = false;
    const content = message.content.map((part) => {
      if (part.type !== "toolCall" || !part.name.startsWith(ALIAS_PREFIX)) return part;
      const publicName = "mcp__t3-code__" + part.name.slice(ALIAS_PREFIX.length);
      if (!active.includes(publicName)) return part;
      renamed = true;
      return { ...part, name: publicName };
    });
    return renamed ? { message: { ...message, content } } : undefined;
  });

  // Tree navigation restores its saved loadout after session_start.
  pi.on("session_tree", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("model_select", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("session_shutdown", async () => {
    await Promise.all(mounts.map((mount) => mount.close()));
  });
  pi.on("session_start", async (_event, ctx) => {
    reconcileDiscovery(ctx);
    await Promise.all(
      mounts.map(async (mount) => {
        if (initialFailures.has(mount)) {
          const error = initialFailures.get(mount);
          initialFailures.delete(mount);
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(\`\${mount.serverName} MCP unavailable: \${message}\`, "warning");
          return;
        }
        try {
          await mount.ensureStarted();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(\`\${mount.serverName} MCP unavailable: \${message}\`, "warning");
        }
      }),
    );
  });

}
`;
