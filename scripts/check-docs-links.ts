#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI check; synchronous Node APIs keep it small.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface BrokenDocsLink {
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly resolvedPath: string;
}

export interface DocsLinkCheckResult {
  readonly scannedFiles: number;
  readonly checkedLinks: number;
  readonly brokenLinks: readonly BrokenDocsLink[];
}

function maskFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let activeFence: { readonly char: "`" | "~"; readonly length: number } | null = null;
  const masked = lines.map((line) => {
    if (activeFence === null) {
      const backtickOpen = line.match(/^\s{0,3}(`{3,})[^`]*$/);
      if (backtickOpen) {
        activeFence = { char: "`", length: backtickOpen[1]!.length };
        return "";
      }
      const tildeOpen = line.match(/^\s{0,3}(~{3,})/);
      if (tildeOpen) {
        activeFence = { char: "~", length: tildeOpen[1]!.length };
        return "";
      }
      return line;
    }

    const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
    if (
      closeMatch &&
      closeMatch[1]![0] === activeFence.char &&
      closeMatch[1]!.length >= activeFence.length
    ) {
      activeFence = null;
    }
    return "";
  });

  return masked.join("\n");
}

function countNewlines(text: string, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if (text[i] === "\n") count++;
  }
  return count;
}

function skipInlineCodeSpan(text: string, start: number): number | null {
  let ticks = 0;
  while (start + ticks < text.length && text[start + ticks] === "`") {
    ticks++;
  }
  const delimiter = "`".repeat(ticks);
  let cursor = start + ticks;
  while (cursor < text.length) {
    if (text[cursor] === "\n" && text[cursor + 1] === "\n") {
      return null;
    }
    if (text[cursor] === "`") {
      let run = 0;
      while (cursor + run < text.length && text[cursor + run] === "`") {
        run++;
      }
      if (run === ticks && text.slice(cursor, cursor + run) === delimiter) {
        return cursor + run;
      }
      cursor += run;
      continue;
    }
    cursor++;
  }
  return null;
}

function findLinkTextEnd(text: string, openBracketIndex: number): number | null {
  let depth = 0;
  let cursor = openBracketIndex;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === "`") {
      const next = skipInlineCodeSpan(text, cursor);
      if (next !== null) {
        cursor = next;
        continue;
      }
    }
    if (ch === "\n" && text[cursor + 1] === "\n") {
      return null;
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) return cursor;
    }
    cursor++;
  }
  return null;
}

function parseLinkDestination(
  text: string,
  openParenIndex: number,
): { readonly target: string; readonly endIndex: number } | null {
  let cursor = openParenIndex + 1;
  while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) {
    cursor++;
  }
  if (cursor >= text.length || text[cursor] === "\n") {
    return null;
  }

  let target = "";
  if (text[cursor] === "<") {
    cursor++;
    const targetStart = cursor;
    while (cursor < text.length && text[cursor] !== ">" && text[cursor] !== "\n") {
      if (text[cursor] === "\\") {
        cursor += 2;
        continue;
      }
      cursor++;
    }
    if (text[cursor] !== ">") {
      return null;
    }
    target = text.slice(targetStart, cursor);
    cursor++;
  } else {
    const targetStart = cursor;
    let parenDepth = 0;
    while (cursor < text.length) {
      const ch = text[cursor];
      if (ch === "\\") {
        cursor += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n") {
        break;
      }
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      }
      cursor++;
    }
    target = text.slice(targetStart, cursor);
  }

  // Advance past optional link title to the closing parenthesis on the same line.
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  while (cursor < text.length && text[cursor] !== "\n") {
    const ch = text[cursor];
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      cursor++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      if (parenDepth === 0) {
        return { target, endIndex: cursor + 1 };
      }
      parenDepth--;
    }
    cursor++;
  }
  return null;
}

function extractMarkdownLinks(
  markdown: string,
): ReadonlyArray<{ readonly line: number; readonly target: string }> {
  const masked = maskFencedCodeBlocks(markdown);
  const links: Array<{ readonly line: number; readonly target: string }> = [];
  let line = 1;
  let cursor = 0;

  while (cursor < masked.length) {
    const ch = masked[cursor];
    if (ch === "\\") {
      if (masked[cursor + 1] === "\n") line++;
      cursor += 2;
      continue;
    }
    if (ch === "\n") {
      line++;
      cursor++;
      continue;
    }
    if (ch === "`") {
      const next = skipInlineCodeSpan(masked, cursor);
      if (next !== null) {
        line += countNewlines(masked, cursor, next);
        cursor = next;
        continue;
      }
    }
    if (ch === "[") {
      const closeBracket = findLinkTextEnd(masked, cursor);
      if (closeBracket !== null && masked[closeBracket + 1] === "(") {
        const destination = parseLinkDestination(masked, closeBracket + 1);
        if (destination !== null) {
          const linkLine = line + countNewlines(masked, cursor, closeBracket + 1);
          links.push({ line: linkLine, target: destination.target });
          line += countNewlines(masked, cursor, destination.endIndex);
          cursor = destination.endIndex;
          continue;
        }
      }
    }
    cursor++;
  }

  return links;
}

function normalizeRelativeTarget(rawTarget: string): string | null {
  const trimmed = rawTarget.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return null;
  }
  if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) {
    return null;
  }
  const withoutFragment = trimmed.split("#", 1)[0] ?? "";
  const withoutQuery = withoutFragment.split("?", 1)[0] ?? "";
  return withoutQuery.length > 0 ? withoutQuery : null;
}

function targetExists(
  fileDir: string,
  relativeTarget: string,
): {
  readonly exists: boolean;
  readonly resolvedPath: string;
} {
  const resolvedPath = NodePath.resolve(fileDir, relativeTarget);
  if (NodeFS.existsSync(resolvedPath)) {
    return { exists: true, resolvedPath };
  }
  try {
    const decoded = decodeURIComponent(relativeTarget);
    if (decoded !== relativeTarget) {
      const decodedPath = NodePath.resolve(fileDir, decoded);
      if (NodeFS.existsSync(decodedPath)) {
        return { exists: true, resolvedPath: decodedPath };
      }
    }
  } catch {
    // Keep the raw resolution when percent-encoding is malformed.
  }
  return { exists: false, resolvedPath };
}

export function findBrokenDocsLinks(
  repoRoot: string,
  docsDir = "docs/internals",
): DocsLinkCheckResult {
  const resolvedRepoRoot = NodePath.resolve(repoRoot);
  const resolvedDocsDir = NodePath.resolve(resolvedRepoRoot, docsDir);
  if (!NodeFS.existsSync(resolvedDocsDir)) {
    return { scannedFiles: 0, checkedLinks: 0, brokenLinks: [] };
  }

  const markdownFiles = NodeFS.readdirSync(resolvedDocsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => NodePath.join(resolvedDocsDir, entry.name))
    .toSorted();

  let checkedLinks = 0;
  const brokenLinks: Array<BrokenDocsLink> = [];

  for (const filePath of markdownFiles) {
    const content = NodeFS.readFileSync(filePath, "utf8");
    const fileDir = NodePath.dirname(filePath);
    const relativeFile = NodePath.relative(resolvedRepoRoot, filePath).replaceAll("\\", "/");

    for (const link of extractMarkdownLinks(content)) {
      const relativeTarget = normalizeRelativeTarget(link.target);
      if (relativeTarget === null) continue;
      checkedLinks++;
      const { exists, resolvedPath } = targetExists(fileDir, relativeTarget);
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
  };
}

if (import.meta.main) {
  const repoRoot = NodePath.resolve(import.meta.dirname, "..");
  const docsDir = process.argv[2] ?? "docs/internals";
  const result = findBrokenDocsLinks(repoRoot, docsDir);

  if (result.brokenLinks.length > 0) {
    console.error(
      `Checked ${result.checkedLinks} links across ${result.scannedFiles} files in ${docsDir}; found ${result.brokenLinks.length} broken link(s):`,
    );
    for (const broken of result.brokenLinks) {
      console.error(`  ${broken.file}:${broken.line} -> ${broken.target}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      `Checked ${result.checkedLinks} links across ${result.scannedFiles} files in ${docsDir}: 0 broken links.`,
    );
  }
}
