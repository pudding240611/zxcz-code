import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildCrossModelAuditPrompt, parseAuditCommand } from "./crossModelAudit.ts";

describe("parseAuditCommand", () => {
  it("parses standalone /audit and /audit with focus text", () => {
    expect(parseAuditCommand("/audit")).toEqual({ focus: "" });
    expect(parseAuditCommand("  /AUDIT   security and auth bypasses  ")).toEqual({
      focus: "security and auth bypasses",
    });
  });

  it("ignores non-audit messages and similar prefixes", () => {
    expect(parseAuditCommand("please /audit this")).toBeNull();
    expect(parseAuditCommand("/auditor check")).toBeNull();
    expect(parseAuditCommand("")).toBeNull();
  });
});

describe("buildCrossModelAuditPrompt", () => {
  const current: ModelSelection = {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-3.1-pro",
  };
  const codexReviewer: ModelSelection = {
    instanceId: ProviderInstanceId.make("phi-cpa-codex"),
    model: "gpt-6.2-sol",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const claudeReviewer: ModelSelection = {
    instanceId: ProviderInstanceId.make("claude-code"),
    model: "claude-opus-4-6",
  };

  it("uses configured reviewers and excludes the active thread model", () => {
    const prompt = buildCrossModelAuditPrompt({
      scopeDescription: "branch changes vs main",
      focus: "redaction edge cases",
      currentModel: current,
      configuredReviewers: [current, codexReviewer, claudeReviewer],
    });

    expect(prompt).toContain("branch changes vs main");
    expect(prompt).toContain("Additional audit focus: redaction edge cases");
    expect(prompt).toContain("`phi-cpa-codex` / `gpt-6.2-sol` (reasoningEffort=high)");
    expect(prompt).toContain("`claude-code` / `claude-opus-4-6`");
    expect(prompt).not.toContain("gemini-3.1-pro");
  });

  it("falls back to orchestrator_capabilities discovery when no other reviewers are configured", () => {
    const prompt = buildCrossModelAuditPrompt({
      currentModel: current,
      configuredReviewers: [current],
    });

    expect(prompt).toContain("Call `orchestrator_capabilities`");
    expect(prompt).toContain("the current repository changes (`git diff`)");
  });
});
