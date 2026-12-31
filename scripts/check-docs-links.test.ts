import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import { findBrokenDocsLinks } from "./check-docs-links.ts";

const makeTempRepo = Effect.fn("checkDocsLinksTest.makeTempRepo")(function* (
  files: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "docs-links-" });

  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relativePath);
    yield* fs.makeDirectory(path.dirname(fullPath), { recursive: true });
    yield* fs.writeFileString(fullPath, content);
  }

  return root;
});

it.layer(NodeServices.layer)("findBrokenDocsLinks", (it) => {
  it.effect(
    "accepts valid file, directory, angle-bracket, escaped, multi-line, fragment, and query links",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempRepo({
          "docs/internals/a.md": [
            "See [b](./b.md#section), [dir](../../src/pkg),",
            "[query](./b.md?raw=1#top \"a title with (parens) and 'apostrophes'\"),",
            "[escaped](./file\\(name\\).md), [spaced](<./file with spaces.md>),",
            "and [multi",
            "line](./b.md).",
          ].join("\n"),
          "docs/internals/b.md": "# B\n",
          "docs/internals/file(name).md": "# Escaped\n",
          "docs/internals/file with spaces.md": "# Spaced\n",
          "src/pkg/index.ts": "export {};\n",
        });

        const result = yield* findBrokenDocsLinks(root);
        expect(result.scannedFiles).toBe(4);
        expect(result.checkedLinks).toBe(6);
        expect(result.brokenLinks).toEqual([]);
      }),
  );

  it.effect("recursively scans nested subdirectories and reports missing targets", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* makeTempRepo({
        "docs/internals/guide.md": [
          "# Guide",
          "",
          "Valid [here](./present.md).",
          "Missing [source](../../src/missing.ts#L10) and [angle](<./nope.md>).",
        ].join("\n"),
        "docs/internals/present.md": "# Present\n",
        "docs/internals/nested/deep.md": "Nested [broken](./missing-nested.md).\n",
      });

      const result = yield* findBrokenDocsLinks(root);
      expect(result.scannedFiles).toBe(3);
      expect(result.checkedLinks).toBe(4);
      expect(result.brokenLinks).toEqual([
        {
          file: "docs/internals/guide.md",
          line: 4,
          target: "../../src/missing.ts#L10",
          resolvedPath: path.join(root, "src/missing.ts"),
        },
        {
          file: "docs/internals/guide.md",
          line: 4,
          target: "./nope.md",
          resolvedPath: path.join(root, "docs/internals/nope.md"),
        },
        {
          file: "docs/internals/nested/deep.md",
          line: 1,
          target: "./missing-nested.md",
          resolvedPath: path.join(root, "docs/internals/nested/missing-nested.md"),
        },
      ]);
    }),
  );

  it.effect(
    "ignores HTML comments, fenced blocks in comments/blockquotes, unmatched backticks, external schemes, and protocol-relative URLs",
    () =>
      Effect.gen(function* () {
        const root = yield* makeTempRepo({
          "docs/internals/ignore.md": [
            "External [http](http://example.com), [https](https://example.com/a), [mail](mailto:test@example.com), [tel](tel:+1234), [proto](//cdn.example.com/file), [anchor](#heading).",
            "Inline `[fake](./missing-inline.md)` should not count.",
            "<!-- Hidden [comment-link](./missing-comment.md) -->",
            "<!--",
            "```md",
            "-->",
            "After comment fence [after](./target.md).",
            "> ```md",
            "> [quoted-fence](./missing-quote.md)",
            "> ````",
            "Unmatched `backtick still checks [ok](./target.md).",
            "```md",
            "Example [fenced](./missing-fenced.md)",
            "```",
            "~~~md",
            "Example [tilde](./missing-tilde.md)",
            "~~~",
          ].join("\n"),
          "docs/internals/target.md": "# Target\n",
        });

        const result = yield* findBrokenDocsLinks(root);
        expect(result.scannedFiles).toBe(2);
        expect(result.checkedLinks).toBe(2);
        expect(result.brokenLinks).toEqual([]);
      }),
  );

  it.effect("skips directory symlinks and dangling symlinks during recursive scan", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeTempRepo({
        "docs/internals/ok.md": "Valid [self](./ok.md).\n",
        "outside/broken.md": "Broken [missing](./nope.md).\n",
      });

      yield* fs.symlink(path.join(root, "outside"), path.join(root, "docs/internals/linked-dir"));
      yield* fs.symlink(
        path.join(root, "does-not-exist.md"),
        path.join(root, "docs/internals/dangling.md"),
      );

      const result = yield* findBrokenDocsLinks(root);
      expect(result.scannedFiles).toBe(1);
      expect(result.checkedLinks).toBe(1);
      expect(result.brokenLinks).toEqual([]);
    }),
  );

  it.effect("fails with DocsDirNotFoundError when docsDir does not exist", () =>
    Effect.gen(function* () {
      const root = yield* makeTempRepo({});
      const error = yield* findBrokenDocsLinks(root, "docs/does-not-exist").pipe(Effect.flip);
      expect(error._tag).toBe("DocsDirNotFoundError");
      if (error._tag === "DocsDirNotFoundError") {
        expect(error.docsDir).toBe("docs/does-not-exist");
      }
    }),
  );

  it.effect("passes with zero broken links in the repository docs/internals", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const result = yield* findBrokenDocsLinks(repoRoot);
      expect(result.scannedFiles).toBeGreaterThan(0);
      expect(result.checkedLinks).toBeGreaterThan(0);
      expect(result.brokenLinks).toEqual([]);
    }),
  );
});
