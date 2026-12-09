// @effect-diagnostics nodeBuiltinImport:off -- Executes the shipped Pi extension at its native JavaScript boundary.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { PI_T3_MCP_EXTENSION_SOURCE } from "./mcpExtensionSource.ts";

interface RegisteredTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
  readonly outputSchema?: unknown;
  readonly exposure?: string;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: ReadonlyArray<string>;
  readonly prepareLoadout?: (loadout: {
    readonly declared: ReadonlyArray<RegisteredTool>;
    readonly callable: ReadonlyArray<RegisteredTool>;
    readonly registered: ReadonlyArray<RegisteredTool>;
    readonly getExposure: (name: string) => string;
  }) => { readonly hiddenDeclarations?: ReadonlyArray<string> } | undefined;
  readonly execute: (
    id: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{
    readonly content: ReadonlyArray<{
      readonly type: string;
      readonly text?: string;
      readonly data?: string;
      readonly mimeType?: string;
    }>;
    readonly structuredContent?: unknown;
    readonly isError?: boolean;
  }>;
}

type AgentStartHook = (
  event: {
    systemPrompt: string;
    systemPromptOptions?: { sections?: Record<string, string> | null; forceSystemPrompt?: string };
  },
  ctx: {
    model?: { api: string };
    ui: { notify: (message: string, severity: string) => void };
  },
) => Promise<{ systemPrompt: string } | undefined>;

function activatesOnRegistration(tool: RegisteredTool) {
  return (
    tool.exposure === undefined || tool.exposure === "direct" || tool.exposure === "model-only"
  );
}

export async function loadMcpBridge(
  options: {
    readonly modern?: boolean;
    readonly result?: unknown;
    readonly toolSearchAvailable?: boolean;
    readonly toolSearchDisabled?: boolean;
    // Pi activates direct and model-only tools when they are registered.
    readonly activatesOnRegistration?: boolean;
    readonly allowsTool?: (name: string) => boolean;
    readonly runtimeMode?: string;
    readonly workspaceInstructionsPath?: string;
    readonly readWorkspaceInstructions?: () => Promise<string>;
    readonly mcpAvailable?: boolean;
    readonly inputSchema?: Record<string, unknown>;
    readonly extraCatalogPage?: () => unknown[] | undefined;
    readonly webcodexEndpoint?: string;
    readonly webcodexCatalog?: ReadonlyArray<{
      readonly name: string;
      readonly description?: string;
      readonly annotations?: { readonly readOnlyHint?: boolean };
    }>;
    readonly webcodexResult?: unknown;
    readonly webcodexFail?: boolean;
    readonly webcodexFailListAfterInit?: boolean;
    readonly webcodexExpireSessionOnce?: boolean;
    readonly webcodexFetch?: (
      request: { readonly id: number; readonly method: string; readonly params?: unknown },
      transport: {
        readonly method?: string;
        readonly headers: Record<string, string>;
        readonly signal?: AbortSignal;
      },
    ) => Promise<Response | undefined>;
  } = {},
) {
  let webcodexInitCount = 0;
  let webcodexExpiredOnce = false;
  const handlers = new Map<string, AgentStartHook>();
  const tools: RegisteredTool[] = [];
  const requests: Array<{ readonly method: string; readonly params?: unknown }> = [];
  const deletes: Array<{ readonly url: string; readonly sessionId: string | undefined }> = [];
  let activeTools = ["read"];
  let bridgeSourcePath = "/fixture/pi-t3-extension.ts";
  const transports: Array<{
    readonly url: string;
    readonly authorization: string;
    readonly signal: AbortSignal | undefined;
  }> = [];
  const servers: Array<{ readonly name: string; readonly config: Record<string, unknown> }> = [];
  const catalog = [
    {
      name: "orchestrator_capabilities",
      description: "Discover available providers and models.",
      annotations: { readOnlyHint: true },
    },
    { name: "delegate_task", description: "Delegate work to another agent." },
    {
      name: "task_status",
      description: "Check delegated work.",
      annotations: { readOnlyHint: false },
    },
    { name: "preview_snapshot", description: "Inspect the collaborative browser." },
  ].map((tool) => ({
    ...tool,
    inputSchema: options.inputSchema ?? { type: "object", properties: {} },
    outputSchema: { type: "object", properties: { count: { type: "number" } } },
  }));
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: {
      env: {
        T3_MCP_URL: options.mcpAvailable === false ? undefined : "http://fixture.invalid/mcp",
        T3_WEBCODEX_MCP_URL: options.webcodexEndpoint,
        T3_MCP_BEARER_TOKEN: options.mcpAvailable === false ? undefined : "fixture-token",
        T3_PI_MCP_EXTENSION_PATH: "/fixture/pi-t3-extension.ts",
        T3_PI_RUNTIME_MODE: options.runtimeMode,
        T3_PI_WORKSPACE_INSTRUCTIONS_PATH: options.workspaceInstructionsPath,
      },
    },
    AbortSignal,
    NodeCrypto,
    NodePath,
    NodeFSP: { readFile: options.readWorkspaceInstructions },
    Type: { Unsafe: (schema: unknown) => schema },
    fetch: async (
      url: string,
      transport: {
        method?: string;
        body?: string;
        headers: Record<string, string>;
        signal?: AbortSignal;
      },
    ) => {
      transport.signal?.throwIfAborted();
      const auth = transport.headers.authorization ?? transport.headers.Authorization ?? "";
      transports.push({
        url,
        authorization: auth,
        signal: transport.signal,
      });
      if (transport.method === "DELETE") {
        deletes.push({
          url,
          sessionId: transport.headers["MCP-Session-Id"] ?? transport.headers["mcp-session-id"],
        });
        return new Response(null, { status: 204 });
      }
      const request = JSON.parse(transport.body ?? "{}") as {
        id: number;
        method: string;
        params?: unknown;
      };
      requests.push(request);
      if (options.webcodexEndpoint !== undefined && url === options.webcodexEndpoint) {
        if (options.webcodexFetch !== undefined) {
          const custom = await options.webcodexFetch(request, transport);
          if (custom !== undefined) return custom;
        }
        if (options.webcodexFail) {
          return new Response("webcodex offline", { status: 503 });
        }
        if (options.webcodexFailListAfterInit && request.method === "tools/list") {
          return new Response("catalog unavailable", { status: 503 });
        }
        if (
          options.webcodexExpireSessionOnce &&
          !webcodexExpiredOnce &&
          request.method === "tools/call" &&
          transport.headers["mcp-session-id"] === "wc-sess-1"
        ) {
          webcodexExpiredOnce = true;
          return new Response("session superseded", { status: 404 });
        }
        if (request.method === "initialize") {
          webcodexInitCount += 1;
        }
        const wcTools = (
          options.webcodexCatalog ?? [
            {
              name: "read_files",
              description: "Read remote project files.",
              annotations: { readOnlyHint: true },
            },
            { name: "run_shell", description: "Run shell commands on remote runner." },
          ]
        ).map((tool) => ({
          ...tool,
          inputSchema: options.inputSchema ?? { type: "object", properties: {} },
          outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
        }));
        const result =
          request.method === "tools/list"
            ? { tools: wcTools }
            : request.method === "tools/call"
              ? (options.webcodexResult ?? {
                  content: [{ type: "text", text: "remote file text" }],
                })
              : {};
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
          headers: {
            "content-type": "application/json",
            ...(request.method === "initialize"
              ? { "mcp-session-id": `wc-sess-${webcodexInitCount}` }
              : {}),
          },
        });
      }
      const extra = request.method === "tools/list" ? options.extraCatalogPage?.() : undefined;
      const result =
        request.method === "tools/list"
          ? request.params && "cursor" in (request.params as object)
            ? { tools: extra }
            : { tools: catalog, ...(extra === undefined ? {} : { nextCursor: "extra" }) }
          : request.method === "tools/call"
            ? (options.result ?? { content: [{ type: "text", text: "browser snapshot" }] })
            : {};
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
        headers: { "content-type": "application/json" },
      });
    },
    pi: {
      on: (name: string, handler: AgentStartHook) => handlers.set(name, handler),
      registerCommand: () => {},
      registerTool: (tool: RegisteredTool) => {
        if (options.allowsTool && !options.allowsTool(tool.name)) return;
        const index = tools.findIndex((current) => current.name === tool.name);
        const previous = index === -1 ? undefined : tools[index];
        if (index === -1) tools.push(tool);
        else tools[index] = tool;
        if (
          options.activatesOnRegistration &&
          activatesOnRegistration(tool) &&
          (previous === undefined || !activatesOnRegistration(previous)) &&
          !activeTools.includes(tool.name)
        ) {
          activeTools = [...activeTools, tool.name];
        }
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        activeTools = names.filter((name) => options.allowsTool?.(name) ?? true);
      },
      getAllTools: () => [
        ...tools.map((tool) => ({ name: tool.name, sourceInfo: { path: bridgeSourcePath } })),
        ...(options.toolSearchAvailable &&
        !options.toolSearchDisabled &&
        (options.allowsTool?.("tool_search") ?? true)
          ? [{ name: "tool_search", sourceInfo: { path: "builtin:tool-search" } }]
          : []),
      ],
      ...(options.modern
        ? {
            registerMcpServer: (name: string, config: Record<string, unknown>) =>
              servers.push({ name, config }),
            unregisterMcpServer: () => servers.splice(0),
          }
        : {}),
    },
  });
  const exposureOf = (name: string) =>
    tools.find((tool) => tool.name === name)?.exposure ?? "direct";
  // Pi resolves model tool calls against the active, non-hidden tools only.
  const modelTools = () =>
    tools.filter((tool) => activeTools.includes(tool.name) && exposureOf(tool.name) !== "hidden");
  // Pi's ctx.executeTool() catalog, which codemode scripts search and list.
  const callableTools = () =>
    tools.filter(
      (tool) =>
        ["codemode", "deferred"].includes(exposureOf(tool.name)) ||
        (exposureOf(tool.name) === "direct" && activeTools.includes(tool.name)),
    );
  const declaredTools = () => {
    const active = modelTools();
    const loadout = {
      declared: active,
      callable: callableTools(),
      registered: tools,
      getExposure: exposureOf,
    };
    const hidden = new Set(
      active.flatMap((tool) => tool.prepareLoadout?.(loadout)?.hiddenDeclarations ?? []),
    );
    return active.map((tool) => tool.name).filter((name) => !hidden.has(name));
  };
  return {
    handlers,
    tools,
    declaredTools,
    callableTools: () => callableTools().map((tool) => tool.name),
    callModelTool: async (requestedName: string, args: Record<string, unknown>) => {
      // Pi executes the tool calls of the message its message_end handlers return.
      const message = { role: "assistant", content: [{ type: "toolCall", name: requestedName }] };
      const messageEnd = handlers.get("message_end") as unknown as
        | ((event: { message: typeof message }) => { message?: typeof message } | undefined)
        | undefined;
      const name = messageEnd?.({ message })?.message?.content[0]?.name ?? message.content[0]!.name;
      const tool = modelTools().find((candidate) => candidate.name === name);
      if (tool === undefined) {
        return { content: [{ type: "text", text: `Tool ${name} not found` }], isError: true };
      }
      return tool.execute("model-call", args);
    },
    setBridgeSourcePath: (path: string) => {
      bridgeSourcePath = path;
    },
    requests,
    deletes,
    servers,
    transports,
    getActiveTools: () => activeTools,
    restoreActiveTools: (names: string[]) => {
      activeTools = names;
    },
  };
}
