// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { findBrokenDocsLinks } from "./check-docs-links.ts";

function makeTempRepo(files: Readonly<Record<string, string>>) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "docs-links-")),
  );
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = NodePath.join(root, relativePath);
    NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
    NodeFS.writeFileSync(fullPath, content);
  }
  return {
    root,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("findBrokenDocsLinks", () => {
  it("accepts valid file, directory, angle-bracket, fragment, and query links", () => {
    using repo = makeTempRepo({
      "docs/internals/a.md": [
        "See [b](./b.md#section), [dir](../../src/pkg),",
        "[query](./b.md?raw=1#top), and [spaced](<./file with spaces.md>).",
      ].join("\n"),
      "docs/internals/b.md": "# B\n",
      "docs/internals/file with spaces.md": "# Spaced\n",
      "src/pkg/index.ts": "export {};\n",
    });

    const result = findBrokenDocsLinks(repo.root);
    expect(result.scannedFiles).toBe(3);
    expect(result.checkedLinks).toBe(4);
    expect(result.brokenLinks).toEqual([]);
  });

  it("reports missing targets with repo-relative path and 1-based line number", () => {
    using repo = makeTempRepo({
      "docs/internals/guide.md": [
        "# Guide",
        "",
        "Valid [here](./present.md).",
        "Missing [source](../../src/missing.ts#L10) and [angle](<./nope.md>).",
      ].join("\n"),
      "docs/internals/present.md": "# Present\n",
    });

    const result = findBrokenDocsLinks(repo.root);
    expect(result.scannedFiles).toBe(2);
    expect(result.checkedLinks).toBe(3);
    expect(result.brokenLinks).toEqual([
      {
        file: "docs/internals/guide.md",
        line: 4,
        target: "../../src/missing.ts#L10",
        resolvedPath: NodePath.join(repo.root, "src/missing.ts"),
      },
      {
        file: "docs/internals/guide.md",
        line: 4,
        target: "./nope.md",
        resolvedPath: NodePath.join(repo.root, "docs/internals/nope.md"),
      },
    ]);
  });

  it("ignores fenced code blocks, inline code spans, external URLs, mailto, and anchors", () => {
    using repo = makeTempRepo({
      "docs/internals/ignore.md": [
        "External [http](http://example.com), [https](https://example.com/a), [mail](mailto:test@example.com), [anchor](#heading).",
        "Inline `[fake](./missing-inline.md)` should not count.",
        "```md",
        "Example [fenced](./missing-fenced.md)",
        "```",
        "~~~md",
        "Example [tilde](./missing-tilde.md)",
        "~~~",
        "Real [ok](./target.md).",
      ].join("\n"),
      "docs/internals/target.md": "# Target\n",
    });

    const result = findBrokenDocsLinks(repo.root);
    expect(result.scannedFiles).toBe(2);
    expect(result.checkedLinks).toBe(1);
    expect(result.brokenLinks).toEqual([]);
  });

  it("passes with zero broken links in the repository docs/internals", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "..");
    const result = findBrokenDocsLinks(repoRoot);
    expect(result.scannedFiles).toBeGreaterThan(0);
    expect(result.checkedLinks).toBeGreaterThan(0);
    expect(result.brokenLinks).toEqual([]);
  });
});
