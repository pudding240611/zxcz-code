import { DEFAULT_REMOTE_WORKSPACE_CAPABILITIES } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  classifyToolAccess,
  toolBlockedByTrustedSubpaths,
  toolCapabilityError,
  validatePathValue,
  validateToolCall,
} from "./WebCodexToolGating.ts";

describe("WebCodex tool gating", () => {
  it("classifies edits ahead of upstream read-only hints", () => {
    expect(classifyToolAccess("apply_patch", { readOnlyHint: true })).toBe("edit");
    expect(classifyToolAccess("read_files", undefined)).toBe("read");
    expect(classifyToolAccess("unknown_tool", { readOnlyHint: true })).toBe("read");
    expect(classifyToolAccess("unknown_tool", undefined)).toBe("execute");
  });

  it("applies admin, sidecar, and capability checks to wrapped tools", () => {
    expect(validateToolCall("call_runtime_tool", { tool: " ADMIN_reset " })).toMatchObject({
      ok: false,
      error: expect.stringContaining("workspace isolation"),
    });
    expect(
      validateToolCall("call_runtime_tool", { tool: "read_files", arguments: { _wc: {} } }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("_wc"),
    });
    expect(toolCapabilityError("call_runtime_tool", "control_browser", undefined)).toContain(
      "disabled",
    );
    expect(
      toolCapabilityError("call_runtime_tool", "control_browser", {
        ...DEFAULT_REMOTE_WORKSPACE_CAPABILITIES,
        browser: true,
      }),
    ).toBeUndefined();
    expect(toolBlockedByTrustedSubpaths("GET_GIT_STATUS", ["src"])).toBe(true);
  });

  it("validates path components and edit-only git protection", () => {
    expect(validatePathValue("path", "src/../secret", ["src"], false)).toContain("escapes");
    expect(validatePathValue("path", "src-other/main.ts", ["src"], false)).toContain(
      "outside trusted",
    );
    expect(validatePathValue("path", "src/.git/index", ["src"], true)).toContain(".git");
    expect(validatePathValue("path", "src/.git/index", ["src"], false)).toBeUndefined();
  });
});
