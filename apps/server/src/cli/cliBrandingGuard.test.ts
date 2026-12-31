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
  // Track 1 exclusive directories and quota/failover/handoff files
  "apps/server/src/usage/",
  "apps/server/src/persistence/Migrations/",
  "apps/server/src/orchestration-v2/Orchestrator.ts",
  "apps/server/src/orchestration-v2/QuotaFailoverWorker",
  "apps/server/src/orchestration-v2/ContextHandoff",
  "apps/server/src/orchestration-v2/PreTurnQuotaSwitch",
  // Explicit backwards-compatibility shims and retirement cleanup/redaction guards
  "apps/server/src/workspace/RetiredWebCodexGuard.ts",
  "apps/server/src/workspace/RetiredLegacyRunnerGuard.ts",
  "packages/shared/src/secretScrubber.ts",
  "packages/shared/src/t3McpToolPresentation.ts",
];

// Exact allowed phrases are stripped from the line before running FORBIDDEN_PATTERNS,
// so any other forbidden phrase on the same line is still caught.
const ALLOWED_PHRASE_PATTERNS: ReadonlyArray<{
  readonly pathPrefix: string;
  readonly pattern: RegExp;
}> = [
  // Attribution / fork provenance phrases in user docs
  { pathPrefix: "docs/user/", pattern: /\bfork of T3 Code\b|\bupstream T3 Code\b/gi },
  // Legacy workflow runtime alias kept for already-copied server workflows and evals
  { pathPrefix: "apps/server/src/workflows/WorkflowAgents.ts", pattern: /\bisWebCodexBound\b/g },
  { pathPrefix: "apps/server/src/workflows/stepServices.ts", pattern: /\bisWebCodexBound\b/g },
  // Legacy peer client display name prefix kept for backwards-compatible peer pairing
  { pathPrefix: "apps/server/src/peer/PeerClientPairing.ts", pattern: /"T3 Code · "/g },
  // Security isolation and redaction rules that must still match retired webcodex paths/schemes
  { pathPrefix: "apps/server/src/auth/serverInternalPaths.ts", pattern: /"webcodex"/g },
  { pathPrefix: "apps/server/src/workspace/RemotePolicy.ts", pattern: /\bwebcodex\b/gi },
  {
    pathPrefix: "apps/server/src/workspace/RemoteProcessSandbox.ts",
    pattern: /\.webcodex-server/g,
  },
  // Explicit retirement notice for removed WebCodex remote workspaces
  {
    pathPrefix: "apps/server/src/orchestration-v2/ProviderTurnStartService.ts",
    pattern: /"retired-webcodex-project"|"WebCodex remote workspace was removed"/g,
  },
  // Model-facing triage prompt (covered by evals; keep stable unless evals are updated)
  { pathPrefix: "apps/server/src/triage/triagePrompt.ts", pattern: /\bt3 (?:triage|serve)\b/g },
  // AppArmor profile header comment kept stable for existing browser setups
  {
    pathPrefix: "apps/server/src/preview/PreviewBrowserHost.ts",
    pattern: /Written by \\`t3 browser setup\\`/g,
  },
  // Pairing protocol mismatch hint explicitly names `t3 pair` for older/bundled servers
  {
    pathPrefix: "apps/server/src/cli/pair.ts",
    pattern: /or \\`t3 pair\\` for older\/bundled servers/g,
  },
  // Older bundled desktop shim fallback in ConnectReachability 1016 fix hint
  {
    pathPrefix: "apps/server/src/cloud/ConnectReachability.ts",
    pattern: /\(or `t3 connect link` on older bundled desktop installs\)/g,
  },
  // Historical/compat relay and updater hints still asserted by existing tests
  {
    pathPrefix: "apps/server/src/cloud/relayResponse.ts",
    pattern: /`t3 connect(?: [a-z-]+)*`/g,
  },
  { pathPrefix: "apps/server/src/cloud/CliTokenManager.ts", pattern: /\bt3 connect login\b/g },
  { pathPrefix: "apps/server/src/cloud/CloudLink.ts", pattern: /`t3 connect link`/g },
  {
    pathPrefix: "apps/server/src/cloud/selfUpdate.ts",
    pattern: /t3@\$\{[^}]+\}|`t3 service install`/g,
  },
  {
    pathPrefix: "apps/server/src/serverOwnership.ts",
    pattern: /\\?`t3 (?:update|service(?: [a-z-]+)*)\\?`/g,
  },
  { pathPrefix: "apps/server/src/serviceLauncher.ts", pattern: /t3@\$\{version\}/g },
];

const FEEDBACK_REPORT_PATH = "apps/server/src/feedback/FeedbackReport.ts";
const FEEDBACK_LEGACY_CLIENT_LABEL_LINE =
  /^export const FEEDBACK_CLI_CLIENT_LABEL = "t3 feedback cli";\s*$/;
const FEEDBACK_LEGACY_COMMANDS_START = /^export const T3_CLI_COMMANDS: ReadonlyArray<string> = \[/;
const FEEDBACK_LEGACY_COMMAND_ENTRY = /^\s*"t3(?: [a-z-]+)*",\s*$/;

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
      /(?:^|[\s`("'])t3 (?:help|serve|app|pair|auth|environment|browser|project|thread|feedback|workflow|up|status|service|update|install|memory|proposals|radar|uninstall|theme|trace|doctor|policy|triage|connect|--help|-h|--version)\b/,
  },
  { label: "legacy t3 CLI reference", pattern: /`?t3`? CLI\b/ },
  { label: "legacy WebCodex brand", pattern: /\bWebCodex\b/i },
  { label: "legacy T3 Code brand", pattern: /\bT3 Code\b/i },
];

function scanLines(relPath: string, lines: ReadonlyArray<string>): Array<string> {
  const violations: Array<string> = [];
  const isMarkdown = relPath.endsWith(".md");
  const isFeedbackReport = relPath === FEEDBACK_REPORT_PATH;
  let inFeedbackLegacyCommandsBlock = false;

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (
      !isMarkdown &&
      (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*"))
    ) {
      continue;
    }

    if (isFeedbackReport) {
      if (FEEDBACK_LEGACY_CLIENT_LABEL_LINE.test(trimmed)) {
        continue;
      }
      if (FEEDBACK_LEGACY_COMMANDS_START.test(trimmed)) {
        inFeedbackLegacyCommandsBlock = true;
        continue;
      }
      if (inFeedbackLegacyCommandsBlock) {
        if (trimmed === "];") {
          inFeedbackLegacyCommandsBlock = false;
          continue;
        }
        if (FEEDBACK_LEGACY_COMMAND_ENTRY.test(line)) {
          continue;
        }
      }
    }

    let sanitizedLine = line;
    for (const rule of ALLOWED_PHRASE_PATTERNS) {
      if (relPath.startsWith(rule.pathPrefix)) {
        sanitizedLine = sanitizedLine.replace(rule.pattern, "");
      }
    }

    for (const { label, pattern } of FORBIDDEN_PATTERNS) {
      if (pattern.test(sanitizedLine)) {
        violations.push(`${relPath}:${index + 1} (${label}): ${trimmed}`);
      }
    }
  }
  return violations;
}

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
  it("flags case-insensitive T3 Code, markdown bullet items, t3 flags/subcommands, and mixed allowed/forbidden lines", () => {
    const sampleViolations = scanLines("docs/user/sample.md", [
      "Welcome to T3 CODE on T3 Connect.",
      "* Run `t3 triage` to inspect issues.",
      "Use the t3 CLI to inspect threads.",
      "Run `t3 serve` or `t3 doctor` or `t3 --help` or `t3 -h` or `t3 --version`.",
      "An unofficial fork of T3 Code. Run `t3 auth session issue` to mint a token.",
    ]);
    expect(sampleViolations).toEqual([
      "docs/user/sample.md:1 (legacy T3 Code brand): Welcome to T3 CODE on T3 Connect.",
      "docs/user/sample.md:2 (Run t3 CLI hint): * Run `t3 triage` to inspect issues.",
      "docs/user/sample.md:2 (legacy t3 CLI subcommand hint): * Run `t3 triage` to inspect issues.",
      "docs/user/sample.md:3 (legacy t3 CLI reference): Use the t3 CLI to inspect threads.",
      "docs/user/sample.md:4 (Run t3 CLI hint): Run `t3 serve` or `t3 doctor` or `t3 --help` or `t3 -h` or `t3 --version`.",
      "docs/user/sample.md:4 (legacy t3 CLI subcommand hint): Run `t3 serve` or `t3 doctor` or `t3 --help` or `t3 -h` or `t3 --version`.",
      "docs/user/sample.md:5 (Run t3 CLI hint): An unofficial fork of T3 Code. Run `t3 auth session issue` to mint a token.",
      "docs/user/sample.md:5 (legacy t3 CLI subcommand hint): An unofficial fork of T3 Code. Run `t3 auth session issue` to mint a token.",
    ]);

    const feedbackViolations = scanLines(FEEDBACK_REPORT_PATH, [
      `export const T3_CLI_COMMANDS: ReadonlyArray<string> = [`,
      `  "t3 triage",`,
      `];`,
      `const stray = "t3 triage --open";`,
    ]);
    expect(feedbackViolations).toEqual([
      `${FEEDBACK_REPORT_PATH}:4 (legacy t3 CLI subcommand hint): const stray = "t3 triage --open";`,
    ]);
  });

  it("prevents reintroducing legacy T3 Code, WebCodex, or t3 CLI hints across server, packages, and user docs", () => {
    const violations: Array<string> = [];
    for (const { root, extensions } of SCAN_ROOTS) {
      const files: Array<string> = [];
      collectFiles(NodePath.join(REPO_ROOT, root), extensions, files);
      for (const filePath of files) {
        const relPath = NodePath.relative(REPO_ROOT, filePath).replaceAll("\\", "/");
        if (SKIP_PREFIXES.some((prefix) => relPath.startsWith(prefix))) continue;
        const lines = NodeFS.readFileSync(filePath, "utf8").split("\n");
        violations.push(...scanLines(relPath, lines));
      }
    }
    expect(violations).toEqual([]);
  });
});
