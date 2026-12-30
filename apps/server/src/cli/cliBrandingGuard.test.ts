// @effect-diagnostics-next-line nodeBuiltinImport:off - static source file scanner test.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - static source file scanner test.
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../../..");

const SCAN_ROOTS: ReadonlyArray<{
  readonly root: string;
  readonly extensions: ReadonlyArray<string>;
}> = [
  { root: "apps/server/src", extensions: [".ts"] },
  { root: "packages/shared/src", extensions: [".ts"] },
  { root: "packages/contracts/src", extensions: [".ts"] },
  { root: "packages/provider-core/src", extensions: [".ts"] },
  { root: "packages/provider-acp/src", extensions: [".ts"] },
  { root: "docs/user", extensions: [".md"] },
];

const SKIP_PREFIXES: ReadonlyArray<string> = [
  // Track 1 exclusive directories
  "apps/server/src/usage/",
  "apps/server/src/orchestration-v2/",
  "apps/server/src/persistence/Migrations/",
  // Explicit backwards-compatibility shims and retirement cleanup/redaction guards
  "apps/server/src/workspace/RetiredWebCodexGuard.ts",
  "apps/server/src/workspace/RetiredLegacyRunnerGuard.ts",
  "apps/server/src/feedback/FeedbackReport.ts",
  "packages/shared/src/secretScrubber.ts",
  "packages/shared/src/t3McpToolPresentation.ts",
];

const ALLOWED_LINE_PATTERNS: ReadonlyArray<{
  readonly pathPrefix: string;
  readonly pattern: RegExp;
}> = [
  // Attribution / fork provenance lines in user docs
  { pathPrefix: "docs/user/", pattern: /fork of T3 Code|upstream T3 Code|T3 Connect/i },
  // Legacy workflow runtime alias kept for already-copied server workflows
  { pathPrefix: "apps/server/src/workflows/stepServices.ts", pattern: /isWebCodexBound/ },
  // Legacy peer client display name prefix kept for backwards-compatible peer pairing
  { pathPrefix: "apps/server/src/peer/PeerClientPairing.ts", pattern: /"T3 Code · "/ },
  // Security isolation and redaction rules that must still match retired webcodex paths/schemes
  { pathPrefix: "apps/server/src/auth/serverInternalPaths.ts", pattern: /"webcodex"/ },
  { pathPrefix: "apps/server/src/workspace/RemotePolicy.ts", pattern: /webcodex/i },
  { pathPrefix: "apps/server/src/workspace/RemoteProcessSandbox.ts", pattern: /\.webcodex-server/ },
  // Model-facing triage prompt (covered by evals; keep stable unless evals are updated)
  { pathPrefix: "apps/server/src/triage/triagePrompt.ts", pattern: /t3 triage/ },
  // Historical/compat relay and updater hints still asserted by existing tests
  { pathPrefix: "apps/server/src/cloud/relayResponse.ts", pattern: /`t3 connect/ },
  { pathPrefix: "apps/server/src/cloud/CliTokenManager.ts", pattern: /t3 connect login/ },
  { pathPrefix: "apps/server/src/cloud/CloudLink.ts", pattern: /`t3 connect link`/ },
  { pathPrefix: "apps/server/src/cloud/ConnectReachability.ts", pattern: /`t3 connect link`/ },
  { pathPrefix: "apps/server/src/cloud/selfUpdate.ts", pattern: /t3@\$\{|`t3 service install`/ },
  { pathPrefix: "apps/server/src/serverOwnership.ts", pattern: /`t3 (?:update|service)/ },
  { pathPrefix: "apps/server/src/serviceLauncher.ts", pattern: /t3@\$\{version\}/ },
];

const FORBIDDEN_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  { label: "Run t3 CLI hint", pattern: /Run `?t3\b/ },
  { label: "t3 is uninstalled message", pattern: /t3 is uninstalled/ },
  { label: "t3@version message", pattern: /t3@\$\{/ },
  {
    label: "legacy t3 CLI subcommand hint",
    pattern:
      /`t3 (?:service|update|up|pair|app|theme|status|connect|environment|thread|triage|feedback|workflow|radar)\b/,
  },
  { label: "legacy WebCodex brand", pattern: /\bWebCodex\b/i },
  { label: "legacy T3 Code brand", pattern: /\bT3 Code\b/ },
];

function collectFiles(absDir: string, extensions: ReadonlyArray<string>, out: Array<string>): void {
  if (!NodeFS.existsSync(absDir)) return;
  for (const entry of NodeFS.readdirSync(absDir, { withFileTypes: true })) {
    const absPath = NodePath.join(absDir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(absPath, extensions, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".testkit.ts")) continue;
    if (!extensions.some((ext) => entry.name.endsWith(ext))) continue;
    out.push(absPath);
  }
}

describe("CLI and server branding regression guard", () => {
  it("prevents reintroducing legacy T3 Code, WebCodex, or t3 CLI hints across server, packages, and user docs", () => {
    const violations: Array<string> = [];
    for (const { root, extensions } of SCAN_ROOTS) {
      const files: Array<string> = [];
      collectFiles(NodePath.join(REPO_ROOT, root), extensions, files);
      for (const filePath of files) {
        const relPath = NodePath.relative(REPO_ROOT, filePath).replaceAll("\\", "/");
        if (SKIP_PREFIXES.some((prefix) => relPath.startsWith(prefix))) continue;
        const lines = NodeFS.readFileSync(filePath, "utf8").split("\n");
        for (const [index, line] of lines.entries()) {
          const trimmed = line.trim();
          if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
            continue;
          }
          const isAllowed = ALLOWED_LINE_PATTERNS.some(
            (rule) => relPath.startsWith(rule.pathPrefix) && rule.pattern.test(line),
          );
          if (isAllowed) continue;
          for (const { label, pattern } of FORBIDDEN_PATTERNS) {
            if (pattern.test(line)) {
              violations.push(`${relPath}:${index + 1} (${label}): ${trimmed}`);
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
