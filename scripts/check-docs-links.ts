#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";
import type { Nodes, Root } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

export interface BrokenDocsLink {
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly resolvedPath: string;
}

export interface DocsLinkCheckResult {
  readonly scannedFiles: number;
  readonly checkedLinks: number;
  readonly brokenLinks: ReadonlyArray<BrokenDocsLink>;
}

export class DocsDirNotFoundError extends Schema.TaggedError<DocsDirNotFoundError>()(
  "DocsDirNotFoundError",
  {
    docsDir: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message() {
    return `Documentation directory not found: ${this.docsDir} (${this.resolvedPath})`;
  }
}

const markdownParser = unified().use(remarkParse);
const EXTERNAL_URI_SCHEME = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

function extractMarkdownLinks(
  markdown: string,
): ReadonlyArray<{ readonly line: number; readonly target: string }> {
  const tree: Root = markdownParser.parse(markdown);
  const links: Array<{ readonly line: number; readonly target: string }> = [];

  const visit = (node: Nodes): void => {
    if (node.type === "link" || node.type === "image" || node.type === "definition") {
      links.push({
        line: node.position?.start.line ?? 1,
        target: node.url,
      });
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };

  visit(tree);
  return links;
}

function normalizeRelativeTarget(rawTarget: string): string | null {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("//")) {
    return null;
  }
  if (EXTERNAL_URI_SCHEME.test(trimmed)) {
    return null;
  }
  const withoutFragment = trimmed.split("#", 1)[0] ?? "";
  const withoutQuery = withoutFragment.split("?", 1)[0] ?? "";
  return withoutQuery.length > 0 ? withoutQuery : null;
}

function decodePercentPath(relativeTarget: string): string | null {
  try {
    const decoded = decodeURIComponent(relativeTarget);
    return decoded !== relativeTarget ? decoded : null;
  } catch {
    return null;
  }
}

const collectMarkdownFiles = Effect.fn("checkDocsLinks.collectMarkdownFiles")(function* (
  dir: string,
): Effect.fn.Return<
  ReadonlyArray<string>,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = (yield* fs.readDirectory(dir)).toSorted();
  const files: Array<string> = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry);
    const info = yield* fs.lstat(fullPath);
    if (info.type === "Directory") {
      const nested = yield* collectMarkdownFiles(fullPath);
      files.push(...nested);
    } else if (info.type === "File" && entry.endsWith(".md")) {
      files.push(fullPath);
    }
  }

  return files;
});

const targetExists = Effect.fn("checkDocsLinks.targetExists")(function* (
  fileDir: string,
  relativeTarget: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedPath = path.resolve(fileDir, relativeTarget);
  if (yield* fs.exists(resolvedPath)) {
    return { exists: true, resolvedPath } as const;
  }
  const decoded = decodePercentPath(relativeTarget);
  if (decoded !== null) {
    const decodedPath = path.resolve(fileDir, decoded);
    if (yield* fs.exists(decodedPath)) {
      return { exists: true, resolvedPath: decodedPath } as const;
    }
  }
  return { exists: false, resolvedPath } as const;
});

export const findBrokenDocsLinks = Effect.fn("checkDocsLinks.findBrokenDocsLinks")(function* (
  repoRoot: string,
  docsDir = "docs/internals",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedRepoRoot = path.resolve(repoRoot);
  const resolvedDocsDir = path.resolve(resolvedRepoRoot, docsDir);

  const dirInfo = yield* Effect.option(fs.stat(resolvedDocsDir));
  if (Option.isNone(dirInfo) || dirInfo.value.type !== "Directory") {
    return yield* new DocsDirNotFoundError({ docsDir, resolvedPath: resolvedDocsDir });
  }

  const markdownFiles = yield* collectMarkdownFiles(resolvedDocsDir);
  let checkedLinks = 0;
  const brokenLinks: Array<BrokenDocsLink> = [];

  for (const filePath of markdownFiles) {
    const content = yield* fs.readFileString(filePath);
    const fileDir = path.dirname(filePath);
    const relativeFile = path.relative(resolvedRepoRoot, filePath).replaceAll("\\", "/");

    for (const link of extractMarkdownLinks(content)) {
      const relativeTarget = normalizeRelativeTarget(link.target);
      if (relativeTarget === null) continue;
      checkedLinks++;
      const { exists, resolvedPath } = yield* targetExists(fileDir, relativeTarget);
      if (!exists) {
        brokenLinks.push({
          file: relativeFile,
          line: link.line,
          target: link.target.trim(),
          resolvedPath,
        });
      }
    }
  }

  return {
    scannedFiles: markdownFiles.length,
    checkedLinks,
    brokenLinks,
  } satisfies DocsLinkCheckResult;
});

export const checkDocsLinksCommand = Command.make(
  "check-docs-links",
  {
    docsDir: Argument.String("docs-dir").pipe(
      Argument.withDescription("Documentation directory to scan (defaults to docs/internals)."),
      Argument.optional,
    ),
  },
  ({ docsDir }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const targetDir = Option.getOrElse(docsDir, () => "docs/internals");
      const result = yield* findBrokenDocsLinks(repoRoot, targetDir);

      if (result.brokenLinks.length > 0) {
        yield* Console.error(
          `Checked ${result.checkedLinks} links across ${result.scannedFiles} files in ${targetDir}; found ${result.brokenLinks.length} broken link(s):`,
        );
        for (const broken of result.brokenLinks) {
          yield* Console.error(`  ${broken.file}:${broken.line} -> ${broken.target}`);
        }
        yield* Effect.sync(() => {
          process.exitCode = 1;
        });
        return;
      }

      yield* Console.log(
        `Checked ${result.checkedLinks} links across ${result.scannedFiles} files in ${targetDir}: 0 broken links.`,
      );
    }),
).pipe(Command.withDescription("Verify relative links in docs/internals resolve on disk."));

if (import.meta.main) {
  Command.run(checkDocsLinksCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
