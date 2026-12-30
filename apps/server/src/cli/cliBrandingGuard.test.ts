import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vitest";

const CLI_DIR = NodePath.resolve(import.meta.dirname);

const FORBIDDEN_USER_FACING_PATTERNS: ReadonlyArray<{
  readonly label: string;
  readonly pattern: RegExp;
}> = [
  { label: "Run t3 CLI hint", pattern: /Run t3\b/ },
  { label: "t3 is uninstalled message", pattern: /t3 is uninstalled/ },
  { label: "t3@version message", pattern: /t3@\$\{/ },
  {
    label: "backticked t3 subcommand hint",
    pattern: /`t3 (?:service|update|up|pair|app|theme|status|connect|environment|thread)\b/,
  },
  { label: "legacy WebCodex brand", pattern: /\bWebCodex\b/i },
];

describe("CLI branding regression guard", () => {
  it("prevents reintroducing legacy t3 CLI hints or WebCodex branding in apps/server/src/cli", () => {
    const violations: Array<string> = [];
    const entries = NodeFS.readdirSync(CLI_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
        continue;
      }
      const filePath = NodePath.join(CLI_DIR, entry.name);
      const lines = NodeFS.readFileSync(filePath, "utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
          continue;
        }
        for (const { label, pattern } of FORBIDDEN_USER_FACING_PATTERNS) {
          if (pattern.test(line)) {
            violations.push(`${entry.name}:${index + 1} (${label}): ${trimmed}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
