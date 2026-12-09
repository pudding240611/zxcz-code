// @effect-diagnostics nodeBuiltinImport:off -- Pi extensions run outside Effect; these tests exercise their native filesystem boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

import { PI_T3_MCP_EXTENSION_SOURCE, PI_T3_SERVICE_TIER_COMMAND } from "./mcpExtensionSource.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";

type RequestHook = (
  event: { payload: unknown },
  ctx: { model: { provider: string; serviceTiers?: ReadonlyArray<{ id: string }> } },
) => Record<string, unknown> | undefined;

type CommandHandler = (args: string) => Promise<void>;

interface SkillCommand {
  readonly name: string;
  readonly source: string;
  readonly sourceInfo: { readonly path: string };
}

type InputHook = (
  event: { text: string; images?: ReadonlyArray<unknown> },
  ctx: { ui: { notify: (message: string, level: string) => void } },
) => Promise<{ action: string; text: string; images?: ReadonlyArray<unknown> } | undefined>;

async function loadHooks(
  commands: ReadonlyArray<SkillCommand> = [],
  argv: ReadonlyArray<string> = [],
) {
  const handlers = new Map<string, unknown>();
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env: {}, argv },
    NodeFSP,
    NodePath,
    stripFrontmatter: (content: string) => content,
    pi: {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      registerCommand: () => {},
      getCommands: () => commands,
    },
  });
  return handlers;
}

describe("Pi orchestration prompt section", () => {
  it("uses only the current workspace guidance across turns and extension reloads", async () => {
    let guidance = "";
    let unavailable = "";
    const options = {
      workspaceInstructionsPath: "/fixture/workspace-instructions",
      readWorkspaceInstructions: async () => JSON.stringify({ available: guidance, unavailable }),
    };
    const makeHook = async (mcpAvailable: boolean) =>
      (await loadMcpBridge({ ...options, mcpAvailable })).handlers.get("before_agent_start")!;
    let hook = await makeHook(true);
    let sections: Record<string, string> = {};
    const ctx = { ui: { notify: assert.fail } };
    for (const [next, fallback, mcpAvailable] of [
      ["", "", true],
      ["Use remote target A", "Remote tools unavailable for A", true],
      ["Target changed to B", "Target changed to B. Remote tools unavailable.", true],
      ["Use B on the new server", "Use B on the new server. Remote tools unavailable.", false],
      [
        "Remote binding removed. Use the local workspace.",
        "Remote binding removed. Use the local workspace.",
        false,
      ],
      ["", "", false],
    ] as const) {
      guidance = next;
      unavailable = fallback;
      if (!mcpAvailable && next === "Use B on the new server") {
        hook = await makeHook(false);
        sections = {};
      }
      await hook({ systemPrompt: "base", systemPromptOptions: { sections } }, ctx);
      const expectedWorkspace = mcpAvailable ? next : fallback;
      assert.equal(sections.t3_code_workspace, expectedWorkspace || undefined);
      const plain = await hook({ systemPrompt: "base" }, ctx);
      const expected = [sections.t3_code_orchestration, expectedWorkspace]
        .filter(Boolean)
        .join("\n\n");
      assert.equal(plain?.systemPrompt, expected === "" ? undefined : `base\n\n${expected}`);
    }
  });

  it("uses unavailable guidance when Pi cannot load its first catalog", async () => {
    const bridge = await loadMcpBridge({
      workspaceInstructionsPath: "/fixture/workspace-instructions",
      readWorkspaceInstructions: async () =>
        JSON.stringify({
          available: "Remote tools are available",
          unavailable: "Remote tools are unavailable",
        }),
      extraCatalogPage: () => {
        throw new Error("MCP unavailable");
      },
    });
    const result = await bridge.handlers.get("before_agent_start")!(
      { systemPrompt: "base" },
      { ui: { notify: assert.fail } },
    );
    assert.equal(result?.systemPrompt, "base\n\nRemote tools are unavailable");
  });

  it.each([
    { modern: true, toolSearchAvailable: true },
    { modern: true, toolSearchAvailable: true, toolSearchDisabled: true },
    { modern: false },
  ])(
    "refreshes a reused Pi session across bind, schema changes and unbind (%j)",
    async (options) => {
      let page: unknown[] | undefined;
      let fail = false;
      const bridge = await loadMcpBridge({
        ...options,
        activatesOnRegistration: true,
        extraCatalogPage: () => {
          if (fail) throw new Error("MCP unavailable");
          return page;
        },
      });
      const start = () =>
        bridge.handlers.get("before_agent_start")!(
          { systemPrompt: "base" },
          { ui: { notify: assert.fail } },
        );
      const edit = "mcp__t3-code__remote_edit_files";
      const alias = "mcp__t3_code__remote_edit_files";
      await start();
      assert.notInclude(bridge.callableTools(), edit);
      page = [
        {
          name: "remote_edit_files",
          inputSchema: { type: "object", properties: { fixture: { type: "string" } } },
        },
      ];
      await start();
      assert.include(bridge.callableTools(), edit);
      assert.equal(
        bridge.tools.find(({ name }) => name === edit)?.exposure,
        options.modern ? ("toolSearchDisabled" in options ? "direct" : "deferred") : undefined,
      );
      const old = bridge.tools.find(({ name }) => name === edit)!;
      page = [
        {
          name: "remote_edit_files",
          inputSchema: { type: "object", properties: { replacement: { type: "string" } } },
        },
      ];
      await start();
      assert.deepEqual(
        JSON.parse(JSON.stringify(bridge.tools.find(({ name }) => name === edit)?.parameters))
          .properties,
        { replacement: { type: "string" } },
      );
      fail = true;
      await start();
      assert.include(bridge.callableTools(), edit);
      fail = false;
      page = undefined;
      await start();
      assert.notInclude(bridge.getActiveTools(), edit);
      assert.notInclude(bridge.getActiveTools(), alias);
      assert.notInclude(bridge.callableTools(), edit);
      if (options.modern) {
        assert.equal(bridge.tools.find(({ name }) => name === edit)?.exposure, "hidden");
        assert.equal(bridge.tools.find(({ name }) => name === alias)?.exposure, "hidden");
      }
      assert.isTrue((await old.execute("stale", {})).isError);
      assert.isFalse(bridge.requests.some(({ method }) => method === "tools/call"));
      assert.equal(bridge.requests.filter(({ method }) => method === "initialize").length, 1);
      assert.equal(bridge.requests.filter(({ method }) => method === "tools/list").length, 8);
    },
  );

  it.each([
    {
      name: "on Pi builds without prompt sections",
      events: [
        { systemPrompt: "base" },
        { systemPrompt: "base", systemPromptOptions: {} },
        { systemPrompt: "base", systemPromptOptions: { sections: null } },
      ],
    },
    {
      name: "when an earlier extension forces the system prompt",
      events: [
        {
          systemPrompt: "forced",
          systemPromptOptions: { sections: {}, forceSystemPrompt: "forced" },
        },
      ],
    },
  ])("appends guidance $name", async ({ events }) => {
    const bridge = await loadMcpBridge();
    const hook = bridge.handlers.get("before_agent_start")!;
    for (const event of events) {
      const result = await hook(event, { ui: { notify: assert.fail } });
      assert.isDefined(result);
      assert.isTrue(result!.systemPrompt.startsWith(`${event.systemPrompt}\n\n`));
      assert.include(result!.systemPrompt, "orchestrator_capabilities");
      assert.include(result!.systemPrompt, PULL_REQUEST_LINKING_INSTRUCTIONS);
    }
  });

  it("sets the guidance section on Pi builds with prompt sections", async () => {
    const bridge = await loadMcpBridge();
    const sections: Record<string, string> = {};
    const result = await bridge.handlers.get("before_agent_start")!(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { ui: { notify: assert.fail } },
    );
    assert.isUndefined(result);
    assert.include(sections.t3_code_orchestration, "orchestrator_capabilities");
    assert.include(sections.t3_code_orchestration, PULL_REQUEST_LINKING_INSTRUCTIONS);
  });
});

describe("Pi project trust", () => {
  it.each([
    { name: "a trusted folder", trusted: true, argv: [], notices: 0 },
    { name: "an untrusted folder", trusted: false, argv: [], notices: 1 },
    { name: "--no-approve", trusted: false, argv: ["--approve", "-na"], notices: 0 },
  ])("sends $notices trust notice per session for $name", async ({ trusted, argv, notices }) => {
    const sent: string[] = [];
    const ctx = {
      cwd: "/repo",
      isProjectTrusted: () => trusted,
      ui: { notify: (message: string) => sent.push(message) },
    };
    // Pi reruns extension factories on session replacement without asking about trust again.
    for (const _session of [1, 2]) {
      const handlers = (await loadHooks([], ["node", "pi", ...argv])) as Map<
        string,
        (event: unknown, ctx: unknown) => unknown
      >;
      for (const _turn of [1, 2]) await handlers.get("before_agent_start")!({}, ctx);
    }
    assert.equal(sent.length, notices * 2);
    for (const message of sent)
      assert.include(message, "for /repo because the folder is not trusted");
  });
});

describe("Pi MCP tool results", () => {
  it("returns mixed screenshot blocks and typed script output without repeating structured text", async () => {
    const content = [
      { type: "text", text: "Browser screenshot" },
      { type: "image", data: "AAAA", mimeType: "image/png", _meta: { private: true } },
      { type: "text", text: "Screenshot captured" },
    ] as const;
    const result = { content, structuredContent: { count: 2 }, _meta: { private: true } };
    const bridge = await loadMcpBridge({ modern: true, result });
    const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!;
    const output = await tool.execute("snapshot", {});
    assert.deepEqual(output.content, [
      content[0],
      { type: "image", data: "AAAA", mimeType: "image/png" },
      content[2],
    ]);
    assert.deepEqual(output.structuredContent, { content, structuredContent: { count: 2 } });
    assert.deepEqual(tool.outputSchema, {
      type: "object",
      properties: {
        content: { type: "array", items: { type: "object" } },
        structuredContent: { type: "object", properties: { count: { type: "number" } } },
        isError: { type: "boolean" },
        _meta: { type: "object" },
      },
      required: ["content"],
    });
  });

  it.each([false, true])(
    "preserves image-only results and error status, isError=%s",
    async (isError) => {
      const image = { type: "image", data: "AAAA", mimeType: "image/png" };
      const result = { content: [image], isError };
      const bridge = await loadMcpBridge({ result });
      const output = await bridge.tools[0]!.execute("image", {});
      assert.deepEqual(output.content[0], image);
      assert.equal(output.content.length, isError ? 2 : 1);
      if (isError) assert.include(output.content[1]?.text ?? "", "returned an error");
      assert.equal(output.isError, isError ? true : undefined);
      assert.deepEqual(output.structuredContent, result);
    },
  );

  it("uses structured output as model text when content is empty", async () => {
    const result = { content: [], structuredContent: { count: 2 } };
    const bridge = await loadMcpBridge({ result });
    const output = await bridge.tools[0]!.execute("structured", {});
    assert.deepEqual(output.content, [{ type: "text", text: '{"count":2}' }]);
    assert.deepEqual(output.structuredContent, result);
  });
});

describe("Pi MCP tool exposure", () => {
  const discoveryContext = {
    model: { api: "anthropic-messages" },
    ui: { notify: () => undefined },
  };

  it("keeps orchestration direct and optional bridge tools discoverable on modern Pi", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
    });
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
    const start = bridge.handlers.get("before_agent_start");
    assert.isDefined(start);
    const prompt = await start!({ systemPrompt: "Pi system prompt" }, discoveryContext);
    assert.include(prompt?.systemPrompt ?? "", "orchestrator_capabilities");
    assert.equal(bridge.servers.length, 0);
    assert.equal(bridge.tools.length, 8);
    const aliases = [
      "mcp__t3_code__orchestrator_capabilities",
      "mcp__t3_code__delegate_task",
      "mcp__t3_code__task_status",
      "mcp__t3_code__preview_snapshot",
    ];
    const publicDirect = [
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__task_status",
    ];
    assert.sameMembers(bridge.getActiveTools(), [
      "read",
      "tool_search",
      ...publicDirect,
      "mcp__t3_code__preview_snapshot",
    ]);
    assert.deepEqual(bridge.declaredTools(), publicDirect);
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.name.startsWith("mcp__t3-code__"))
        .map((tool) => [tool.name, tool.exposure]),
      [
        ["mcp__t3-code__orchestrator_capabilities", "direct"],
        ["mcp__t3-code__delegate_task", "direct"],
        ["mcp__t3-code__task_status", "direct"],
        ["mcp__t3-code__preview_snapshot", "deferred"],
      ],
    );
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.name.startsWith("mcp__t3_code__"))
        .map((tool) => [tool.name, tool.exposure]),
      aliases.map((name) => [name, "model-only"]),
    );
    const result = await bridge.tools
      .find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!
      .execute("call-1", { depth: 2 });
    assert.equal(result.content[0]?.text, "browser snapshot");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");
  });

  it("restores gateway declarations after model switches and older tree loadouts without excluded tools", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      allowsTool: (name) => name !== "mcp__t3-code__delegate_task",
      activatesOnRegistration: true,
    });
    const event = { systemPrompt: "" };
    await bridge.handlers.get("session_start")!(event, discoveryContext);
    assert.notInclude(bridge.getActiveTools(), "mcp__t3_code__delegate_task");
    const gatewayContext = { model: { api: "openai-completions" }, ui: { notify: assert.fail } };
    await bridge.handlers.get("model_select")!(event, gatewayContext);
    bridge.restoreActiveTools(["read", "mcp__t3-code__task_status"]);
    await bridge.handlers.get("session_tree")!(event, gatewayContext);
    assert.deepEqual(bridge.getActiveTools(), [
      "read",
      "mcp__t3-code__task_status",
      "tool_search",
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__preview_snapshot",
    ]);
    await bridge.handlers.get("model_select")!(event, discoveryContext);
    assert.equal(
      bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")?.exposure,
      "deferred",
    );
    assert.include(bridge.getActiveTools(), "mcp__t3-code__preview_snapshot");
  });

  it("keeps Pi's canonical MCP tool names callable by the model without declaring them twice", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
    });
    const canonicalNames = [
      "mcp__t3_code__orchestrator_capabilities",
      "mcp__t3_code__delegate_task",
      "mcp__t3_code__task_status",
      "mcp__t3_code__preview_snapshot",
    ];
    const unreachableCanonicalNames = async () => {
      const unreachable: string[] = [];
      for (const name of canonicalNames) {
        const result = await bridge.callModelTool(name, {});
        if (result.isError === true) unreachable.push(name);
      }
      return unreachable;
    };
    const declaredCanonicalNames = () =>
      bridge.declaredTools().filter((name) => name.startsWith("mcp__t3_code__"));
    const event = { systemPrompt: "" };

    await bridge.handlers.get("session_start")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      [],
      "model calls to these names fail with Tool not found after session start",
    );
    assert.deepEqual(declaredCanonicalNames(), [], "declared twice after session start");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");

    bridge.restoreActiveTools([
      "read",
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__task_status",
    ]);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      [],
      "model calls to these names fail with Tool not found after an older tree loadout",
    );
    assert.deepEqual(declaredCanonicalNames(), [], "declared twice after an older tree loadout");
    assert.isFalse(
      bridge.callableTools().some((name) => name.startsWith("mcp__t3_code__")),
      "aliases duplicate the codemode catalog",
    );

    const requestCount = bridge.requests.length;
    bridge.restoreActiveTools(
      bridge.getActiveTools().filter((name) => name !== "mcp__t3-code__delegate_task"),
    );
    const late = await bridge.callModelTool("mcp__t3_code__delegate_task", {});
    assert.isTrue(late.isError, "an alias runs after its public tool was switched off");
    assert.equal(bridge.requests.length, requestCount);

    bridge.restoreActiveTools(["read", "mcp__t3-code__task_status"]);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      ["mcp__t3_code__orchestrator_capabilities", "mcp__t3_code__delegate_task"],
      "an alias stays callable while its direct public tool is off",
    );
  });

  it.each(["legacy Pi", "disabled tool search"])(
    "keeps tool execution available with %s",
    async (mode) => {
      const bridge = await loadMcpBridge({
        modern: mode !== "legacy Pi",
        toolSearchAvailable: mode === "disabled tool search",
        toolSearchDisabled: mode === "disabled tool search",
      });
      if (mode !== "legacy Pi") {
        const start = bridge.handlers.get("session_start");
        await start!({ systemPrompt: "Pi system prompt" }, discoveryContext);
      }
      const publicTools = bridge.tools.filter((tool) => tool.name.startsWith("mcp__t3-code__"));
      assert.equal(publicTools.length, 4);
      assert.isTrue(
        publicTools.every((tool) => tool.exposure === undefined || tool.exposure === "direct"),
      );
      assert.deepEqual(
        bridge.tools
          .filter((tool) => tool.name.startsWith("mcp__t3_code__"))
          .map((tool) => tool.exposure),
        mode === "legacy Pi" ? [] : ["model-only", "model-only", "model-only", "model-only"],
      );
      const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot");
      assert.isDefined(tool);
      const controller = new AbortController();
      const result = await tool!.execute("call-1", { depth: 2 }, controller.signal);
      assert.equal(result.content[0]?.text, "browser snapshot");
      assert.strictEqual(bridge.transports.at(-1)?.signal, controller.signal);
      assert.equal(bridge.transports.at(-1)?.url, "http://fixture.invalid/mcp");
      assert.equal(bridge.transports.at(-1)?.authorization, "Bearer fixture-token");
      assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))), {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "preview_snapshot", arguments: { depth: 2 } },
      });
      assert.isUndefined(tool?.promptSnippet);
      assert.isUndefined(tool?.promptGuidelines);
    },
  );
});

describe("Pi MCP tool schemas", () => {
  it.each([{ type: "object" }, {}])(
    "declares empty properties on object schemas that omit them: %j",
    async (inputSchema) => {
      const bridge = await loadMcpBridge({ inputSchema });
      assert.isAbove(bridge.tools.length, 0);
      for (const tool of bridge.tools) {
        assert.deepEqual(tool.parameters, { type: "object", properties: {} });
      }
    },
  );

  it("keeps declared properties and other schema keywords", async () => {
    const inputSchema = {
      type: "object",
      properties: { depth: { type: "number" } },
      required: ["depth"],
      additionalProperties: false,
    };
    const bridge = await loadMcpBridge({ inputSchema });
    for (const tool of bridge.tools) {
      assert.deepEqual(tool.parameters, inputSchema);
    }
  });

  it("records each T3 schema once on Pi, which keeps hidden alias declarations in the transcript", async () => {
    const inputSchema = {
      type: "object",
      properties: { depth: { type: "number", description: "Snapshot depth" } },
      required: ["depth"],
    };
    const bridge = await loadMcpBridge({
      modern: true,
      inputSchema,
      activatesOnRegistration: true,
    });
    await bridge.handlers.get("session_start")!(
      { systemPrompt: "" },
      { model: { api: "openai-completions" }, ui: { notify: assert.fail } },
    );
    const aliases = bridge.tools.filter((tool) => tool.name.startsWith("mcp__t3_code__"));
    assert.isAbove(aliases.length, 0);
    for (const alias of aliases) {
      const label = alias.name.slice("mcp__t3_code__".length);
      const publicTool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__" + label)!;
      assert.deepEqual(publicTool.parameters, inputSchema);
      assert.deepEqual(alias.parameters, { type: "object", properties: {} });
      assert.equal(alias.description, "Same as mcp__t3-code__" + label + ".");
    }
    await bridge.callModelTool("mcp__t3_code__preview_snapshot", { depth: 2 });
    assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))).params, {
      name: "preview_snapshot",
      arguments: { depth: 2 },
    });
  });
});

describe("Pi tool discovery permissions", () => {
  it.each(["approval-required", "auto-accept-edits", "auto"])(
    "allows annotated zxcz Code reads in %s while gating mutations and replacements",
    async (runtimeMode) => {
      const bridge = await loadMcpBridge({
        modern: true,
        runtimeMode,
        extraCatalogPage: () => [{ name: "remote_edit_files", inputSchema: { type: "object" } }],
      });
      const hook = bridge.handlers.get("tool_call") as unknown as (
        event: { toolName: string; input: unknown },
        ctx: { ui: { confirm: (title: string) => Promise<boolean> } },
      ) => Promise<{ block: true; reason: string } | undefined>;
      const confirmations: string[] = [];
      const ctx = {
        ui: {
          confirm: async (title: string) => {
            confirmations.push(title);
            return false;
          },
        },
      };
      for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
        assert.isUndefined(
          await hook({ toolName: prefix + "orchestrator_capabilities", input: {} }, ctx),
        );
        assert.equal(
          (await hook({ toolName: prefix + "delegate_task", input: {} }, ctx))?.block,
          true,
        );
        assert.equal(
          (await hook({ toolName: prefix + "task_status", input: {} }, ctx))?.block,
          true,
        );
      }
      assert.equal(confirmations.length, 4);
      assert.equal(
        (await hook({ toolName: "mcp__t3-code__remote_edit_files", input: {} }, ctx))?.block,
        runtimeMode === "auto-accept-edits" ? undefined : true,
      );
      bridge.setBridgeSourcePath("/user/extensions/replacement.ts");
      assert.isTrue(
        (await hook({ toolName: "mcp__t3-code__remote_edit_files", input: {} }, ctx))?.block,
      );
      assert.equal(
        (await hook({ toolName: "mcp__t3-code__orchestrator_capabilities", input: {} }, ctx))
          ?.block,
        true,
      );
      assert.equal(
        (await hook({ toolName: "mcp__other__orchestrator_capabilities", input: {} }, ctx))?.block,
        true,
      );
      assert.equal(confirmations.length, runtimeMode === "auto-accept-edits" ? 7 : 8);
    },
  );

  it("allows discovery without confirmation and still gates the discovered tool", async () => {
    type ToolCallHook = (
      event: { toolName: string; input: unknown },
      ctx: {
        signal: AbortSignal;
        ui: {
          confirm: (
            title: string,
            detail: string,
            options: { signal: AbortSignal },
          ) => Promise<boolean>;
        };
      },
    ) => Promise<{ block: true; reason: string } | undefined>;
    let toolCall: ToolCallHook | undefined;
    let searchPath = "builtin:tool-search";
    const source = NodeModule.stripTypeScriptTypes(
      PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default async function",
        "async function",
      ),
    );
    await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
      process: { env: { T3_PI_RUNTIME_MODE: "approval-required" } },
      pi: {
        on: (name: string, handler: ToolCallHook) => {
          if (name === "tool_call") toolCall = handler;
        },
        registerCommand: () => {},
        getAllTools: () => [{ name: "tool_search", sourceInfo: { path: searchPath } }],
      },
    });
    assert.isDefined(toolCall);
    const confirmations: string[] = [];
    const controller = new AbortController();
    const ctx = {
      signal: controller.signal,
      ui: {
        confirm: async (title: string, _detail: string, options: { signal: AbortSignal }) => {
          assert.strictEqual(options.signal, controller.signal);
          confirmations.push(title);
          return false;
        },
      },
    };
    for (const builtinPath of ["builtin:tool-search", "<builtin:tool-search>"]) {
      searchPath = builtinPath;
      assert.isUndefined(
        await toolCall!({ toolName: "tool_search", input: { query: "preview_snapshot" } }, ctx),
      );
    }
    assert.equal(confirmations.length, 0);
    const result = await toolCall!({ toolName: "mcp__t3-code__preview_snapshot", input: {} }, ctx);
    assert.equal(result?.block, true);
    assert.deepEqual(confirmations, ["Allow mcp__t3-code__preview_snapshot?"]);

    searchPath = "/extensions/custom-search.ts";
    const replaced = await toolCall!({ toolName: "tool_search", input: {} }, ctx);
    assert.equal(replaced?.block, true);
    assert.equal(confirmations.at(-1), "Allow tool_search?");
  });

  it("gives long inputs that differ past the shown text different confirmation details", async () => {
    const bridge = await loadMcpBridge({ runtimeMode: "approval-required" });
    const hook = bridge.handlers.get("tool_call") as unknown as (
      event: { toolName: string; input: unknown },
      ctx: { ui: { confirm: (title: string, detail: string) => Promise<boolean> } },
    ) => Promise<{ block: true; reason: string } | undefined>;
    const details: string[] = [];
    const ctx = {
      ui: {
        confirm: async (_title: string, detail: string) => {
          details.push(detail);
          return true;
        },
      },
    };
    const filler = "a".repeat(4_100);
    await hook({ toolName: "bash", input: { command: filler + "\necho one" } }, ctx);
    await hook({ toolName: "bash", input: { command: filler + "\necho two" } }, ctx);
    await hook({ toolName: "bash", input: { command: "ls" } }, ctx);
    const [first, second, short] = details;
    assert.equal(first!.slice(0, 4_000), second!.slice(0, 4_000));
    assert.notEqual(first, second);
    assert.match(first!, /\n\.\.\. \d+ more characters not shown \(sha256 [0-9a-f]{64}\)$/);
    assert.equal(short, JSON.stringify({ command: "ls" }, null, 2));
  });
});

async function loadRequestHook() {
  const handlers = new Map<string, RequestHook>();
  const commands = new Map<string, CommandHandler>();
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env: {} },
    pi: {
      on: (name: string, handler: RequestHook) => handlers.set(name, handler),
      registerCommand: (name: string, options: { handler: CommandHandler }) =>
        commands.set(name, options.handler),
    },
  });
  const hook = handlers.get("before_provider_request");
  const setServiceTier = commands.get(PI_T3_SERVICE_TIER_COMMAND);
  assert.isDefined(hook);
  assert.isDefined(setServiceTier);
  return Object.assign(hook!, { setServiceTier: setServiceTier! });
}

describe("Pi service tier", () => {
  it("sends only a tier the active model advertises, until Standard clears it", async () => {
    const hook = await loadRequestHook();
    const sol = {
      provider: "columbia-codex",
      serviceTiers: [{ id: "priority" }, { id: "ultrafast" }],
    };
    const payload = { model: "gpt-6.1-sol", reasoning: { effort: "high" } };
    assert.isUndefined(hook({ payload }, { model: sol }));

    await hook.setServiceTier("priority");
    assert.deepEqual(hook({ payload }, { model: sol }), { ...payload, service_tier: "priority" });

    await hook.setServiceTier("ultrafast");
    assert.equal(hook({ payload }, { model: sol })?.service_tier, "ultrafast");
    const fastOnly = { provider: "columbia-codex", serviceTiers: [{ id: "priority" }] };
    assert.isUndefined(hook({ payload }, { model: fastOnly }));
    assert.isUndefined(hook({ payload }, { model: { provider: "anthropic" } }));

    await hook.setServiceTier("");
    assert.isUndefined(hook({ payload }, { model: sol }));
  });
});

describe("Pi upstream output-budget workaround", () => {
  it.each(["max_tokens", "max_completion_tokens"])(
    "caps %s without changing the conversation or tools",
    async (key) => {
      const hook = await loadRequestHook();
      const payload = {
        model: "moonshotai/kimi-k2.6",
        messages: [{ role: "user", content: "hello" }],
        tools: [{ type: "function", function: { name: "read" } }],
        [key]: 231_969,
      };
      const result = hook({ payload }, { model: { provider: "openrouter" } });
      assert.equal(result?.[key], 32_768);
      assert.strictEqual(result?.messages, payload.messages);
      assert.strictEqual(result?.tools, payload.tools);
      assert.equal(result?.model, payload.model);
      assert.equal(payload[key], 231_969);
    },
  );

  it("preserves smaller budgets and other providers' payloads", async () => {
    const hook = await loadRequestHook();
    for (const payload of [{ max_tokens: 8192 }, { max_completion_tokens: 32_768 }, {}, null]) {
      assert.isUndefined(hook({ payload }, { model: { provider: "openrouter" } }));
    }
    assert.isUndefined(
      hook({ payload: { max_tokens: 231_969 } }, { model: { provider: "anthropic" } }),
    );
  });
});

async function loadInputHook(commands: ReadonlyArray<SkillCommand>) {
  const handlers = await loadHooks(commands);
  const hook = handlers.get("input");
  assert.isDefined(hook);
  return hook as InputHook;
}

describe("Pi skill references", () => {
  it("loads every selected skill once while preserving inline prose, whitespace, and images", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const alpha = NodePath.join(directory, "alpha.md");
      const beta = NodePath.join(directory, "beta.md");
      await NodeFSP.writeFile(alpha, "ALPHA_INSTRUCTIONS");
      await NodeFSP.writeFile(beta, "BETA_INSTRUCTIONS");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: alpha } },
        { name: "skill:beta", source: "skill", sourceInfo: { path: beta } },
      ]);
      const text =
        "Please use the $alpha philosophy, then $beta and $alpha\n```ts\n  const x = 1;\n```";
      const images = [{ type: "image", data: "fixture" }];
      const result = await hook({ text, images }, { ui: { notify: assert.fail } });
      assert.equal(result?.action, "transform");
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.equal(result?.text.split("ALPHA_INSTRUCTIONS").length, 2);
      assert.equal(result?.text.split("BETA_INSTRUCTIONS").length, 2);
      assert.include(result?.text ?? "", `References are relative to ${directory}.`);
      assert.strictEqual(result?.images, images);
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("leaves unknown references and native skill commands for Pi", async () => {
    const hook = await loadInputHook([
      { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
    ]);
    for (const text of [
      "Explain $HOME",
      "/skill:alpha use $alpha",
      "Hello",
      "$missing",
      "Use $alpha, then continue",
      "Use ($alpha)",
    ]) {
      assert.isUndefined(await hook({ text }, { ui: { notify: assert.fail } }));
    }
  });

  it("loads additional chips without duplicating a leading native skill", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const path = NodePath.join(directory, "beta.md");
      await NodeFSP.writeFile(path, "BETA_INSTRUCTIONS");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
        { name: "skill:beta", source: "skill", sourceInfo: { path } },
      ]);
      const text = "/skill:alpha use $alpha and $beta";
      const result = await hook({ text }, { ui: { notify: assert.fail } });
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.notInclude(result?.text ?? "", '<skill name="alpha"');
      assert.include(result?.text ?? "", "BETA_INSTRUCTIONS");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("reports an unreadable skill without deleting its reference or other selected instructions", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const path = NodePath.join(directory, "readable.md");
      await NodeFSP.writeFile(path, "READABLE_INSTRUCTIONS");
      const hook = await loadInputHook([
        {
          name: "skill:missing",
          source: "skill",
          sourceInfo: { path: NodePath.join(directory, "missing.md") },
        },
        { name: "skill:readable", source: "skill", sourceInfo: { path } },
      ]);
      const notices: string[] = [];
      const text = "Use $missing and $readable";
      const result = await hook(
        { text },
        {
          ui: {
            notify: (message) => {
              notices.push(message);
            },
          },
        },
      );
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.include(result?.text ?? "", "READABLE_INSTRUCTIONS");
      assert.equal(notices.length, 1);
      assert.include(notices[0] ?? "", "Could not load skill missing");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });
});

describe("Pi WebCodex full-proxy MCP mount", () => {
  it("mounts mcpSession.webcodexEndpoint under the webcodex namespace with the shared thread credential", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
      runtimeMode: "approval-required",
      webcodexEndpoint,
      workspaceInstructionsPath: "/fixture/workspace-instructions",
      readWorkspaceInstructions: async () =>
        JSON.stringify({
          available: "Use webcodex tools for the remote project.",
          unavailable: "Remote workspace tools unavailable.",
        }),
    });

    const toolNames = bridge.tools.map((tool) => tool.name);
    assert.include(toolNames, "mcp__t3-code__delegate_task");
    assert.include(toolNames, "mcp__webcodex__read_files");
    assert.include(toolNames, "mcp__webcodex__run_shell");

    const readFiles = bridge.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    assert.equal(readFiles.exposure, "deferred");
    const callResult = (await readFiles.execute("call-1", { paths: ["src/index.ts"] })) as {
      content: ReadonlyArray<{ type: string; text?: string }>;
      details?: { server?: string; tool?: string };
    };
    assert.equal(callResult.content[0]?.text, "remote file text");
    assert.deepEqual(callResult.details, { server: "webcodex", tool: "read_files" });

    const webcodexTransports = bridge.transports.filter((entry) => entry.url === webcodexEndpoint);
    assert.isAbove(webcodexTransports.length, 0);
    assert.isTrue(
      webcodexTransports.every((entry) => entry.authorization === "Bearer fixture-token"),
    );

    // Read-only WebCodex tools bypass approval prompts while mutating WebCodex tools still prompt.
    const toolCallHook = bridge.handlers.get("tool_call") as unknown as (
      event: { toolName: string; input: unknown },
      ctx: { ui: { confirm: (title: string, body: string) => Promise<boolean> } },
    ) => Promise<{ block?: boolean } | undefined>;
    let confirms = 0;
    const ctx = {
      ui: {
        confirm: async () => {
          confirms += 1;
          return false;
        },
      },
    };
    assert.isUndefined(
      await toolCallHook({ toolName: "mcp__webcodex__read_files", input: {} }, ctx),
    );
    assert.equal(confirms, 0);
    const blocked = await toolCallHook({ toolName: "mcp__webcodex__run_shell", input: {} }, ctx);
    assert.equal(confirms, 1);
    assert.equal(blocked?.block, true);

    // Completion gateways eagerly load WebCodex tools alongside t3-code tools.
    const beforeStart = bridge.handlers.get("before_agent_start")!;
    const sections: Record<string, string> = {};
    await beforeStart(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { model: { api: "openai-completions" }, ui: { notify: assert.fail } },
    );
    assert.include(bridge.getActiveTools(), "mcp__webcodex__read_files");
    assert.include(bridge.getActiveTools(), "mcp__webcodex__run_shell");
    assert.include(sections.t3_code_workspace ?? "", "mcp__webcodex__read_files");

    // Session shutdown sends DELETE with MCP-Session-Id to clean up the upstream WebCodex session.
    const shutdown = bridge.handlers.get("session_shutdown") as unknown as
      | (() => Promise<void>)
      | undefined;
    assert.isDefined(shutdown);
    await shutdown!();
    assert.deepEqual(bridge.deletes, [{ url: webcodexEndpoint, sessionId: "wc-sess-1" }]);
  });

  it("does not register a broken shutdown handler when MCP credentials are missing", async () => {
    const bridge = await loadMcpBridge({ mcpAvailable: false });
    assert.isUndefined(bridge.handlers.get("session_shutdown"));
  });

  it("closes the initialized WebCodex session when tools/list fails during handshake", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFailListAfterInit: true,
    });
    assert.deepEqual(bridge.deletes, [{ url: webcodexEndpoint, sessionId: "wc-sess-1" }]);
  });

  it("keeps t3-code tools available when the webcodex endpoint fails", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFail: true,
      workspaceInstructionsPath: "/fixture/workspace-instructions",
      readWorkspaceInstructions: async () =>
        JSON.stringify({
          available: "Use webcodex tools.",
          unavailable: "Remote workspace tools unavailable.",
        }),
    });

    const toolNames = bridge.tools.map((tool) => tool.name);
    assert.include(toolNames, "mcp__t3-code__delegate_task");
    assert.notInclude(toolNames, "mcp__webcodex__read_files");

    // Initial session_start reports the startup failure without issuing a second blocking handshake
    // before Pi can answer its first get_state RPC; subsequent turns retry in before_agent_start.
    const webcodexAttemptsAfterLoad = bridge.transports.filter(
      (entry) => entry.url === webcodexEndpoint,
    ).length;
    assert.equal(webcodexAttemptsAfterLoad, 1);

    const notices: string[] = [];
    const sessionStart = bridge.handlers.get("session_start") as unknown as (
      event: unknown,
      ctx: { ui: { notify: (message: string, severity: string) => void } },
    ) => Promise<void>;
    await sessionStart(
      {},
      {
        ui: {
          notify: (message) => {
            notices.push(message);
          },
        },
      },
    );
    assert.equal(notices.length, 1);
    assert.include(notices[0] ?? "", "webcodex MCP unavailable:");
    assert.equal(
      bridge.transports.filter((entry) => entry.url === webcodexEndpoint).length,
      webcodexAttemptsAfterLoad,
    );

    const sections: Record<string, string> = {};
    const beforeStart = bridge.handlers.get("before_agent_start")!;
    await beforeStart(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { ui: { notify: assert.fail } },
    );
    assert.isAbove((sections.t3_code_orchestration ?? "").length, 0);
    assert.equal(sections.t3_code_workspace, "Remote workspace tools unavailable.");
    assert.equal(
      bridge.transports.filter((entry) => entry.url === webcodexEndpoint).length,
      webcodexAttemptsAfterLoad + 1,
    );
  });

  it("reinitializes a WebCodex mount after a 404 expired-session response and deletes the renewed session on shutdown", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexExpireSessionOnce: true,
    });
    const readFiles = bridge.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    const callResult = (await readFiles.execute("call-1", { paths: ["src/index.ts"] })) as {
      content: ReadonlyArray<{ type: string; text?: string }>;
    };
    assert.equal(callResult.content[0]?.text, "remote file text");
    const shutdown = bridge.handlers.get("session_shutdown") as unknown as () => Promise<void>;
    await shutdown();
    assert.deepEqual(bridge.deletes, [{ url: webcodexEndpoint, sessionId: "wc-sess-2" }]);
  });

  it("retries a late 404 on the already-renewed session without re-initializing again", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    let initCalls = 0;
    const initSessionHeaders: Array<string | undefined> = [];
    const callSessions: Array<{ readonly path: string; readonly session: string | undefined }> = [];
    let releaseLateCall404!: () => void;
    const lateCall404Gate = new Promise<void>((resolve) => {
      releaseLateCall404 = resolve;
    });
    let lateCallStarted!: () => void;
    const lateCallStartedPromise = new Promise<void>((resolve) => {
      lateCallStarted = resolve;
    });

    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        if (request.method === "initialize") {
          initCalls += 1;
          initSessionHeaders.push(transport.headers["mcp-session-id"]);
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `wc-sess-${initCalls}`,
            },
          });
        }
        if (request.method === "tools/call") {
          const args = (request.params as { arguments?: { paths?: string[] } } | undefined)
            ?.arguments;
          const path = args?.paths?.[0] ?? "";
          const session = transport.headers["mcp-session-id"];
          callSessions.push({ path, session });
          if (session === "wc-sess-1") {
            if (path === "late.ts") {
              lateCallStarted();
              await lateCall404Gate;
            }
            return new Response("session expired", { status: 404 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result: { content: [{ type: "text", text: `ok:${path}:${session}` }] },
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        return undefined;
      },
    });

    const readFiles = bridge.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    // Start call B on wc-sess-1 and hold its 404 while call A reconnects wc-sess-1 -> wc-sess-2.
    const lateCallPromise = readFiles.execute("call-late", { paths: ["late.ts"] });
    await lateCallStartedPromise;
    const fastCallResult = await readFiles.execute("call-fast", { paths: ["fast.ts"] });
    assert.equal(fastCallResult.content[0]?.text, "ok:fast.ts:wc-sess-2");
    assert.equal(initCalls, 2);

    // Release call B's late 404: it must retry directly on wc-sess-2 without a 3rd initialize.
    releaseLateCall404();
    const lateCallResult = await lateCallPromise;
    assert.equal(lateCallResult.content[0]?.text, "ok:late.ts:wc-sess-2");
    assert.equal(initCalls, 2);
    assert.deepEqual(initSessionHeaders, [undefined, undefined]);
    assert.deepEqual(callSessions, [
      { path: "late.ts", session: "wc-sess-1" },
      { path: "fast.ts", session: "wc-sess-1" },
      { path: "fast.ts", session: "wc-sess-2" },
      { path: "late.ts", session: "wc-sess-2" },
    ]);

    const shutdown = bridge.handlers.get("session_shutdown") as unknown as () => Promise<void>;
    await shutdown();
    assert.deepEqual(bridge.deletes, [{ url: webcodexEndpoint, sessionId: "wc-sess-2" }]);
  });

  it("awaits an in-flight reconnect during session_shutdown and deletes the newly established session", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    let initCalls = 0;
    let reconnectInitStarted!: () => void;
    const reconnectInitStartedPromise = new Promise<void>((resolve) => {
      reconnectInitStarted = resolve;
    });
    let releaseReconnectInit!: () => void;
    const reconnectInitGate = new Promise<void>((resolve) => {
      releaseReconnectInit = resolve;
    });

    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        if (request.method === "initialize") {
          initCalls += 1;
          if (initCalls === 2) {
            reconnectInitStarted();
            await reconnectInitGate;
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `wc-sess-${initCalls}`,
            },
          });
        }
        if (
          request.method === "tools/call" &&
          transport.headers["mcp-session-id"] === "wc-sess-1"
        ) {
          return new Response("session expired", { status: 404 });
        }
        return undefined;
      },
    });

    const readFiles = bridge.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    const callPromise = readFiles.execute("call-during-close", { paths: ["src/a.ts"] });
    await reconnectInitStartedPromise;

    const shutdown = bridge.handlers.get("session_shutdown") as unknown as () => Promise<void>;
    let shutdownResolved = false;
    const shutdownPromise = shutdown().then(() => {
      shutdownResolved = true;
    });
    await Promise.resolve();
    assert.isFalse(shutdownResolved);

    releaseReconnectInit();
    await shutdownPromise;
    let callError: unknown;
    try {
      await callPromise;
    } catch (error) {
      callError = error;
    }
    assert.include(String(callError), "aborted because client closed");
    assert.deepEqual(bridge.deletes, [{ url: webcodexEndpoint, sessionId: "wc-sess-2" }]);
  });

  it("retries WebCodex startup cleanly with initialize on the next turn after an initial 503", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    let failStartup = true;
    let initCalls = 0;
    const listSessionHeaders: Array<string | undefined> = [];

    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        if (failStartup) {
          return new Response("temporarily unavailable", { status: 503 });
        }
        if (request.method === "initialize") {
          initCalls += 1;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `wc-recovered-${initCalls}`,
            },
          });
        }
        if (request.method === "tools/list") {
          listSessionHeaders.push(transport.headers["mcp-session-id"]);
        }
        return undefined;
      },
    });

    assert.equal(initCalls, 0);
    assert.notInclude(
      bridge.tools.map((tool) => tool.name),
      "mcp__webcodex__read_files",
    );

    failStartup = false;
    const beforeStart = bridge.handlers.get("before_agent_start")!;
    await beforeStart({ systemPrompt: "base" }, { ui: { notify: assert.fail } });

    assert.equal(initCalls, 1);
    assert.deepEqual(listSessionHeaders, ["wc-recovered-1"]);
    assert.include(
      bridge.tools.map((tool) => tool.name),
      "mcp__webcodex__read_files",
    );
  });

  it("awaits notifications/initialized before retrying a late 404 on the replacement session", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    let initCalls = 0;
    let initializedAcked = false;
    let late404Started!: () => void;
    const late404StartedPromise = new Promise<void>((resolve) => {
      late404Started = resolve;
    });
    let releaseLate404!: () => void;
    const late404Gate = new Promise<void>((resolve) => {
      releaseLate404 = resolve;
    });
    let late404ResponseBuilt!: () => void;
    const late404ResponseBuiltPromise = new Promise<void>((resolve) => {
      late404ResponseBuilt = resolve;
    });
    let ackStarted!: () => void;
    const ackStartedPromise = new Promise<void>((resolve) => {
      ackStarted = resolve;
    });
    let releaseAck!: () => void;
    const ackGate = new Promise<void>((resolve) => {
      releaseAck = resolve;
    });
    const retriedBeforeAck: boolean[] = [];

    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        if (request.method === "initialize") {
          initCalls += 1;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `wc-sess-${initCalls}`,
            },
          });
        }
        if (request.method === "notifications/initialized" && initCalls === 2) {
          ackStarted();
          await ackGate;
          initializedAcked = true;
          return new Response(null, { status: 202 });
        }
        if (request.method === "tools/call") {
          const args = (request.params as { arguments?: { paths?: string[] } } | undefined)
            ?.arguments;
          const path = args?.paths?.[0] ?? "";
          const session = transport.headers["mcp-session-id"];
          if (session === "wc-sess-1") {
            if (path === "late.ts") {
              late404Started();
              await late404Gate;
              late404ResponseBuilt();
            }
            return new Response("session expired", { status: 404 });
          }
          if (session === "wc-sess-2") {
            retriedBeforeAck.push(!initializedAcked);
            if (!initializedAcked) {
              return new Response("session not initialized", { status: 400 });
            }
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                result: { content: [{ type: "text", text: `ok:${path}` }] },
              }),
              { headers: { "content-type": "application/json" } },
            );
          }
        }
        return undefined;
      },
    });

    const readFiles = bridge.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    const latePromise = readFiles.execute("call-late", { paths: ["late.ts"] });
    await late404StartedPromise;
    const fastPromise = readFiles.execute("call-fast", { paths: ["fast.ts"] });
    await ackStartedPromise;

    // Release the late 404 WHILE notifications/initialized for wc-sess-2 is still pending,
    // and drain microtasks after the 404 response is returned so the client has processed it.
    releaseLate404();
    await late404ResponseBuiltPromise;
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
    assert.deepEqual(retriedBeforeAck, []);

    releaseAck();
    const [fastRes, lateRes] = await Promise.all([fastPromise, latePromise]);
    assert.equal(fastRes.content[0]?.text, "ok:fast.ts");
    assert.equal(lateRes.content[0]?.text, "ok:late.ts");
    assert.deepEqual(retriedBeforeAck, [false, false]);
  });

  it("aborts 404 recovery when notifications/initialized returns 503 instead of retrying tools", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    let initCalls = 0;
    const toolCallSessions: Array<string | undefined> = [];

    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        if (request.method === "initialize") {
          initCalls += 1;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `wc-sess-${initCalls}`,
            },
          });
        }
        if (request.method === "notifications/initialized" && initCalls === 2) {
          return new Response("ack unavailable", { status: 503 });
        }
        if (request.method === "tools/call") {
          toolCallSessions.push(transport.headers["mcp-session-id"]);
          if (transport.headers["mcp-session-id"] === "wc-sess-1") {
            return new Response("session expired", { status: 404 });
          }
        }
        return undefined;
      },
    });

    const readFiles = bridge.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    let callError: unknown;
    try {
      await readFiles.execute("call-ack-fail", { paths: ["src/a.ts"] });
    } catch (error) {
      callError = error;
    }
    assert.include(String(callError), "notifications/initialized failed (503)");
    assert.deepEqual(toolCallSessions, ["wc-sess-1"]);
    assert.deepEqual(bridge.deletes, [{ url: webcodexEndpoint, sessionId: "wc-sess-2" }]);
  });

  it("bounds startup tools/list 404 recovery by the startup signal deadline", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    let initCalls = 0;
    let reconnectSignalAborted = false;

    const bridge = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        if (request.method === "initialize") {
          initCalls += 1;
          if (initCalls === 2) {
            return await new Promise<Response>((_resolve, reject) => {
              transport.signal?.addEventListener(
                "abort",
                () => {
                  reconnectSignalAborted = true;
                  reject(transport.signal?.reason ?? new Error("aborted"));
                },
                { once: true },
              );
            });
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `wc-sess-${initCalls}`,
            },
          });
        }
        if (request.method === "tools/list") {
          return new Response("session expired", { status: 404 });
        }
        return undefined;
      },
    });

    assert.isTrue(reconnectSignalAborted);
    assert.notInclude(
      bridge.tools.map((tool) => tool.name),
      "mcp__webcodex__read_files",
    );
  });

  it("handles cancellation coinciding with a 404 response without unhandled rejections and re-initializes on the next turn", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    let nextSessionNum = 0;
    const seenMethods: Array<{ readonly method: string; readonly sid: string | undefined }> = [];
    process.on("unhandledRejection", onUnhandled);
    try {
      const bridge = await loadMcpBridge({
        modern: true,
        activatesOnRegistration: true,
        webcodexEndpoint,
        webcodexFetch: async (request, transport) => {
          const sid = transport.headers["mcp-session-id"];
          seenMethods.push({ method: request.method, sid });
          if (request.method === "initialize") {
            nextSessionNum += 1;
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
              headers: {
                "content-type": "application/json",
                "mcp-session-id": `wc-sess-${nextSessionNum}`,
              },
            });
          }
          if (request.method === "notifications/initialized") {
            if (!sid) return new Response("missing session", { status: 400 });
            return new Response(null, { status: 202 });
          }
          if (!sid) {
            return new Response("missing session", { status: 400 });
          }
          if (request.method === "tools/call" && sid === "wc-sess-1") {
            controller.abort(new Error("caller cancelled"));
            return new Response("session expired", { status: 404 });
          }
          return undefined;
        },
      });
      const readFiles = bridge.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
      let callError: unknown;
      try {
        await readFiles.execute("call-cancel-404", { paths: ["src/a.ts"] }, controller.signal);
      } catch (error) {
        callError = error;
      }
      assert.include(String(callError), "caller cancelled");
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      assert.deepEqual(unhandled, []);

      // On the next turn, the mount must re-initialize a fresh session instead of sending
      // sessionless tools/list or tools/call requests to a stateful server.
      const beforeStart = bridge.handlers.get("before_agent_start")!;
      await beforeStart({ systemPrompt: "base" }, { ui: { notify: assert.fail } });
      const nextResult = await readFiles.execute("call-next-turn", { paths: ["src/a.ts"] });
      assert.isDefined(nextResult);
      assert.isAtLeast(nextSessionNum, 2);
      const afterCancel = seenMethods.slice(
        seenMethods.findIndex(
          (entry) => entry.method === "tools/call" && entry.sid === "wc-sess-1",
        ) + 1,
      );
      assert.isTrue(
        afterCancel.some((entry) => entry.method === "initialize"),
        "expected next turn to re-initialize after cancel-on-404",
      );
      assert.isFalse(
        afterCancel.some(
          (entry) =>
            (entry.method === "tools/list" || entry.method === "tools/call") &&
            entry.sid === undefined,
        ),
        "must not send sessionless tools/list or tools/call after cancel-on-404",
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("resets expired session when abort rejects 404 body read and re-initializes before same-turn tool call after JSON-RPC initialize error", async () => {
    const webcodexEndpoint = "http://fixture.invalid/mcp/webcodex";

    // 1. Abort triggers right after 404 headers arrive (before body read finishes):
    //    expired session must still be cleared and mount reset so the next call re-initializes.
    let sessionNum1 = 0;
    const seen1: Array<{ readonly method: string; readonly sid: string | undefined }> = [];
    const controller1 = new AbortController();
    const bridge1 = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        const sid = transport.headers["mcp-session-id"];
        seen1.push({ method: request.method, sid });
        if (request.method === "initialize") {
          sessionNum1 += 1;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `r14-abort-${sessionNum1}`,
            },
          });
        }
        if (request.method === "notifications/initialized") {
          return sid
            ? new Response(null, { status: 202 })
            : new Response("no sid", { status: 400 });
        }
        if (request.method === "tools/call" && sid === "r14-abort-1") {
          const res = new Response(
            new ReadableStream({
              start(ctrl) {
                controller1.abort(new Error("aborted after 404 headers"));
                ctrl.error(new Error("body stream aborted"));
              },
            }),
            { status: 404 },
          );
          return res;
        }
        return undefined;
      },
    });
    const readFiles1 = bridge1.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    let err1: unknown;
    try {
      await readFiles1.execute("call-abort-body", { paths: ["a.ts"] }, controller1.signal);
    } catch (error) {
      err1 = error;
    }
    assert.include(String(err1), "aborted after 404 headers");
    const recovered1 = await readFiles1.execute("call-after-abort-body", { paths: ["a.ts"] });
    assert.isDefined(recovered1);
    assert.isAtLeast(sessionNum1, 2);
    const afterAbort1 = seen1.slice(
      seen1.findIndex((e) => e.method === "tools/call" && e.sid === "r14-abort-1") + 1,
    );
    assert.isTrue(afterAbort1.some((e) => e.method === "initialize"));
    assert.isFalse(
      afterAbort1.some(
        (e) => e.method === "tools/call" && (e.sid === undefined || e.sid === "r14-abort-1"),
      ),
    );

    // 2. HTTP 200 JSON-RPC initialize error during 404 recovery must NOT leave the next tool call
    //    in the same turn sending a headerless POST.
    let sessionNum2 = 0;
    let initCalls2 = 0;
    const seen2: Array<{ readonly method: string; readonly sid: string | undefined }> = [];
    const bridge2 = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        const sid = transport.headers["mcp-session-id"];
        seen2.push({ method: request.method, sid });
        if (request.method === "initialize") {
          initCalls2 += 1;
          if (initCalls2 === 2) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                error: { code: -32000, message: "init rejected" },
              }),
              {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  "mcp-session-id": "r14-bad-init",
                },
              },
            );
          }
          sessionNum2 += 1;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `r14-initerr-${sessionNum2}`,
            },
          });
        }
        if (request.method === "notifications/initialized") {
          return sid
            ? new Response(null, { status: 202 })
            : new Response("no sid", { status: 400 });
        }
        if (!sid) {
          return new Response("missing session", { status: 400 });
        }
        if (request.method === "tools/call" && sid === "r14-initerr-1") {
          return new Response("session expired", { status: 404 });
        }
        return undefined;
      },
    });
    const readFiles2 = bridge2.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    let err2: unknown;
    try {
      await readFiles2.execute("call-init-jsonrpc-err", { paths: ["a.ts"] });
    } catch (error) {
      err2 = error;
    }
    assert.include(String(err2), "init rejected");
    // Same-turn follow-up tool call (no before_agent_start in between) must re-initialize first!
    const sameTurnResult = await readFiles2.execute("call-same-turn-after-init-err", {
      paths: ["a.ts"],
    });
    assert.isDefined(sameTurnResult);
    assert.isAtLeast(sessionNum2, 2);
    const afterInitErr = seen2.slice(
      seen2.findIndex((e) => e.method === "tools/call" && e.sid === "r14-initerr-1") + 1,
    );
    assert.isFalse(
      afterInitErr.some((e) => e.method === "tools/call" && e.sid === undefined),
      "must not send headerless tools/call in same turn after initialize JSON-RPC error",
    );
    assert.isFalse(
      afterInitErr.some((e) => e.method === "tools/call" && e.sid === "r14-bad-init"),
      "must not adopt session ID from a JSON-RPC error initialize response",
    );

    // 3. After onSessionReset clears started, next turn's refresh runs ensureStarted: connect()
    //    succeeds, tools/list then fails (triggering resetSession), and a same-turn follow-up
    //    tools/call must re-initialize instead of sending a headerless POST.
    let sessionNum3 = 0;
    let listCalls3 = 0;
    const controller3 = new AbortController();
    const seen3: Array<{ readonly method: string; readonly sid: string | undefined }> = [];
    const bridge3 = await loadMcpBridge({
      modern: true,
      activatesOnRegistration: true,
      webcodexEndpoint,
      webcodexFetch: async (request, transport) => {
        const sid = transport.headers["mcp-session-id"];
        seen3.push({ method: request.method, sid });
        if (request.method === "initialize") {
          sessionNum3 += 1;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
            headers: {
              "content-type": "application/json",
              "mcp-session-id": `r15-reset-${sessionNum3}`,
            },
          });
        }
        if (request.method === "notifications/initialized") {
          return sid
            ? new Response(null, { status: 202 })
            : new Response("no sid", { status: 400 });
        }
        if (!sid) {
          return new Response("missing session", { status: 400 });
        }
        if (request.method === "tools/call" && sid === "r15-reset-1") {
          controller3.abort(new Error("cancel to clear started"));
          return new Response("session expired", { status: 404 });
        }
        if (request.method === "tools/list") {
          listCalls3 += 1;
          if (listCalls3 === 2) {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }), {
              headers: { "content-type": "application/json" },
            });
          }
        }
        return undefined;
      },
    });
    const readFiles3 = bridge3.tools.find((tool) => tool.name === "mcp__webcodex__read_files")!;
    // Step 1: cancel-on-404 triggers onSessionReset -> mount clears `started`.
    let err3: unknown;
    try {
      await readFiles3.execute("call-clear-started", { paths: ["a.ts"] }, controller3.signal);
    } catch (error) {
      err3 = error;
    }
    assert.include(String(err3), "cancel to clear started");
    // Step 2: next turn's refresh runs ensureStarted: connect() succeeds (r15-reset-2), then
    //         tools/list fails -> catch calls client.resetSession().
    const beforeStart3 = bridge3.handlers.get("before_agent_start")!;
    await beforeStart3({ systemPrompt: "base" }, { ui: { notify: () => undefined } });
    assert.equal(sessionNum3, 2);
    const countAfterRefresh = seen3.length;
    // Step 3: same-turn follow-up tools/call must re-initialize (r15-reset-3), not POST headerless.
    const afterResetResult = await readFiles3.execute("call-after-list-reset", { paths: ["a.ts"] });
    assert.isDefined(afterResetResult);
    assert.equal(sessionNum3, 3);
    const afterRefresh = seen3.slice(countAfterRefresh);
    assert.isTrue(afterRefresh.some((e) => e.method === "initialize"));
    assert.isFalse(
      afterRefresh.some((e) => e.method === "tools/call" && e.sid === undefined),
      "must not send headerless tools/call after resetSession from failed tools/list",
    );
  });
});
