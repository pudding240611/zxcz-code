import { describe, expect, it } from "vite-plus/test";
import {
  collectMissingPromotedToolsFromPayload,
  shapeToolCatalog,
  shapeWebCodexManifest,
} from "./WebCodexToolCatalog.ts";

describe("WebCodex tool catalog", () => {
  it("remembers native tools while filtering the visible catalog and inspecting upstream env", () => {
    const catalog = shapeToolCatalog({
      result: {
        tools: [
          { name: "list_runners" },
          { name: "observe_browser" },
          {
            name: "new_command",
            inputSchema: {
              properties: { project: { type: "string" }, env: { type: ["null", "object"] } },
              required: ["project"],
            },
          },
        ],
      },
    });
    expect(catalog?.nativeNames).toEqual(
      new Set(["list_runners", "observe_browser", "new_command"]),
    );
    expect(catalog?.payload).toMatchObject({ result: { tools: [{ name: "new_command" }] } });
    expect(catalog?.payload).not.toHaveProperty("result.tools.0.inputSchema.required");
    expect(catalog?.meta.get("new_command")).toMatchObject({
      hasProjectParam: true,
      hasEnvParam: true,
    });
  });

  it("discovers promoted tools through the runtime gateway within trusted subpaths", () => {
    expect(
      collectMissingPromotedToolsFromPayload(
        {
          result: {
            tools: [
              { name: "call_runtime_tool" },
              { name: "read_tool_manifest" },
              { name: "stop_job" },
            ],
          },
        },
        ["src"],
      ),
    ).toEqual(["edit_project_files", "apply_patch"]);
  });
});

describe("WebCodex manifest", () => {
  it("describes direct tools, keeps gateway-only tools, and removes hidden tools and flows", () => {
    const schema = {
      type: "object",
      required: ["project", "patch", "_wc"],
      properties: {
        project: { type: "string" },
        patch: { type: "string" },
        _wc: { type: "object" },
      },
    };
    const gateway = { primary: { mode: "gateway", tool: "call_runtime_tool" }, fallback: null };
    const result = shapeWebCodexManifest(
      {
        output: {
          tools: [
            ...["apply_patch", "get_git_status", "stop_job"].map((name) => ({
              name,
              route: gateway,
              input_schema: schema,
            })),
            { name: "run_shell", route: gateway, input_schema: schema },
            { name: "run_process", route: gateway, input_schema: schema },
            { name: "extra_tool", route: gateway },
            ...["list_runners", "plugin_tool", "observe_browser", "control_computer"].map(
              (name) => ({
                name,
                route: { primary: { mode: "direct", tool: name }, fallback: null },
              }),
            ),
          ],
          recommended_flows: [
            { tools: ["list_runners", "run_process"] },
            { steps: [{ tool_name: "observe_browser" }] },
            "Use control_computer to open the settings",
            { name: "coding", steps: [{ tool_name: "run_shell" }, { tool_name: "apply_patch" }] },
          ],
        },
      },
      {
        capabilities: undefined,
        trustedSubpaths: undefined,
        nativeNames: new Set(["run_shell", "run_process", "call_runtime_tool"]),
        getDirectSchema: () => undefined,
      },
    );
    expect(result).toMatchObject({
      output: {
        tools: [
          ...["apply_patch", "get_git_status", "stop_job"].map((name) => ({
            name,
            route: { primary: { mode: "direct", tool: name }, fallback: null },
            input_schema: { required: ["patch"] },
          })),
          ...["run_shell", "run_process"].map((name) => ({
            name,
            route: { primary: { mode: "direct", tool: name } },
            input_schema: { properties: { cwd: { type: "string" } } },
          })),
          { name: "extra_tool", route: gateway },
        ],
        recommended_flows: [{ name: "coding" }],
      },
    });
  });

  it("uses the advertised direct schema and respects trusted subdirectories and capabilities", () => {
    const directSchema = { type: "object", properties: { cwd: { type: "string" } } };
    const options = {
      capabilities: { computerUse: false, browser: true, plugins: false, localMcp: false },
      trustedSubpaths: ["src"],
      nativeNames: new Set(["observe_browser", "run_shell"]),
      getDirectSchema: (name: string) => (name === "run_shell" ? directSchema : undefined),
    };
    expect(
      shapeWebCodexManifest(
        {
          tool_name: "run_shell",
          route: { primary: { mode: "gateway" } },
          input_schema: { type: "object" },
        },
        options,
      ),
    ).toMatchObject({
      input_schema: directSchema,
      route: { primary: { mode: "direct", tool: "run_shell" } },
    });
    expect(
      shapeWebCodexManifest(
        {
          tools: ["get_git_status", "observe_browser", "list_runners", "plugin_tool"],
          recommended_flows: { browser: ["observe_browser"], repo: ["get_git_status"] },
        },
        options,
      ),
    ).toEqual({
      tools: ["observe_browser"],
      recommended_flows: { browser: ["observe_browser"] },
    });
    expect(shapeWebCodexManifest({ tool_name: "plugin_tool" }, options)).toMatchObject({
      success: false,
    });
  });
});
