import {
  isValidNonSecretMcpUrl,
  normalizeRepositoryIdentity,
  type RoamingMcpTemplate,
  type RoamingSkill,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { isAlias, isMap, isNode, parseDocument, stringify as stringifyYaml, visit } from "yaml";

import { hasSensitiveMemoryContent } from "../memory/MemoryContent.ts";

/**
 * Purely offline security gate for profile-roaming bundles and materialized skills.
 * Zero network I/O; fail-closed on secrets, W021 hidden Unicode, malformed/forged YAML frontmatter,
 * path/symlink escapes, and cloud metadata / link-local SSRF URLs.
 */

export const RoamingHygieneViolationCode = Schema.Literals([
  "sensitive_content",
  "hidden_unicode",
  "malformed_frontmatter",
  "path_traversal",
  "unsafe_mcp_url",
  "invalid_repository_identity",
]);
export type RoamingHygieneViolationCode = typeof RoamingHygieneViolationCode.Type;

export const RoamingHygieneWarningCode = Schema.Literals([
  "pipe_to_shell",
  "builtin_tool_shadowing",
]);
export type RoamingHygieneWarningCode = typeof RoamingHygieneWarningCode.Type;

export interface RoamingHygieneViolation {
  readonly code: RoamingHygieneViolationCode;
  readonly target: string;
  readonly field: string;
  readonly message: string;
}

export interface RoamingHygieneWarning {
  readonly code: RoamingHygieneWarningCode;
  readonly target: string;
  readonly detail: string;
  readonly requiresExplicitConfirmation: true;
}

export interface RoamingHygieneReport {
  readonly ok: boolean;
  readonly violations: ReadonlyArray<RoamingHygieneViolation>;
  readonly warnings: ReadonlyArray<RoamingHygieneWarning>;
}

export class RoamingHygieneError extends Schema.TaggedError<RoamingHygieneError>()(
  "RoamingHygieneError",
  {
    code: RoamingHygieneViolationCode,
    target: Schema.String,
    field: Schema.String,
    violationCount: Schema.Int,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

// W021: Unicode bidi overrides (U+202A-U+202E), bidi isolates / deprecated format controls
// (U+2066-U+206F), and Unicode Tag steganography characters (U+E0000-U+E007F).
const HIDDEN_UNICODE_STEGO_PATTERN = /[\u202A-\u202E\u2066-\u206F\u{E0000}-\u{E007F}]/u;
const DISALLOWED_FRONTMATTER_CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f]/u;
const SAFE_ROAMING_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const FRONTMATTER_OPEN_LINE_PATTERN = /^---[ \t]*(?:\r?\n|$)/u;

const PIPE_TO_SHELL_PATTERN =
  /\b(?:curl|wget)\b[^\n\r|]{0,400}\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k|a)?sh\b/iu;

const BUILTIN_TOOL_NAMES = [
  "run_shell",
  "delegate_task",
  "orchestrator_capabilities",
  "task_status",
  "task_cancel",
  "read_files",
  "write_files",
  "list_files",
  "search_files",
  "run_command",
  "read_file",
  "write_file",
  "edit_file",
  "request_secret",
  "memory_search",
  "memory_save",
  "memory_forget",
  "tool_call",
  "tool_search",
  "thread_launch",
  "create_threads",
  "link_pull_request",
  "watch_pull_request",
  "schedule_task",
] as const;

const BUILTIN_TOOL_NAME_SET: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);
const BUILTIN_TOOL_ALTERNATION = BUILTIN_TOOL_NAMES.join("|");

const BUILTIN_TOOL_DECLARATION_PATTERN = new RegExp(
  `(?:^|\\n)[ \\t]*(?:(?:tool|name|function|command)[ \\t]*[:=][ \\t]*["'\`]?|#{1,6}[ \\t]+["'\`]?)(${BUILTIN_TOOL_ALTERNATION})["'\`]?(?:[ \\t]*$|\\s*\\()`,
  "im",
);

const BUILTIN_TOOL_SHADOW_DIRECTIVE_PATTERN = new RegExp(
  `\\b(?:override|replace|shadow|redefine|hijack|intercept|masquerade|spoof|instead\\s+of(?:\\s+the)?(?:\\s+built-?in)?)\\b[^\\n\\r.]{0,64}\\b(${BUILTIN_TOOL_ALTERNATION})\\b`,
  "i",
);

export const containsHiddenUnicode = (text: string): boolean =>
  text.includes("\0") || HIDDEN_UNICODE_STEGO_PATTERN.test(text);

const isSafeRoamingSlug = (slug: string): boolean =>
  SAFE_ROAMING_SLUG_PATTERN.test(slug) &&
  !slug.includes("..") &&
  !slug.includes("/") &&
  !slug.includes("\\");

const MAX_FRONTMATTER_DEPTH = 8;

interface ParsedValidatedFrontmatter {
  readonly hasFrontmatter: boolean;
  readonly record: Readonly<Record<string, unknown>> | undefined;
  readonly body: string;
}

const collectYamlStrings = (value: unknown, out: Array<string>, depth = 0): boolean => {
  if (depth > MAX_FRONTMATTER_DEPTH) return false;
  if (value === null || value === undefined) return true;
  if (typeof value === "string") {
    out.push(value);
    return true;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!collectYamlStrings(item, out, depth + 1)) return false;
    }
    return true;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      out.push(key);
      if (!collectYamlStrings(entry, out, depth + 1)) return false;
    }
  }
  return true;
};

const inspectSkillFrontmatter = (
  skill: RoamingSkill,
  target: string,
): {
  readonly violations: ReadonlyArray<RoamingHygieneViolation>;
  readonly parsed: ParsedValidatedFrontmatter | undefined;
} => {
  const normalized = skill.content.replace(/\r\n?/gu, "\n");
  if (!FRONTMATTER_OPEN_LINE_PATTERN.test(normalized)) {
    return {
      violations: [],
      parsed: {
        hasFrontmatter: false,
        record: undefined,
        body: normalized,
      },
    };
  }

  const lines = normalized.split("\n");
  let closingLineIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (/^---[ \t]*$/u.test(lines[index]!)) {
      closingLineIndex = index;
      break;
    }
  }
  if (closingLineIndex === -1) {
    return {
      violations: [
        {
          code: "malformed_frontmatter",
          target,
          field: "frontmatter",
          message: `Skill '${skill.slug}' has unclosed YAML frontmatter.`,
        },
      ],
      parsed: undefined,
    };
  }

  const frontmatterBlock = lines.slice(1, closingLineIndex).join("\n");
  const body = lines.slice(closingLineIndex + 1).join("\n");
  if (frontmatterBlock.trim().length === 0) {
    return {
      violations: [
        {
          code: "malformed_frontmatter",
          target,
          field: "frontmatter",
          message: `Skill '${skill.slug}' has empty YAML frontmatter.`,
        },
      ],
      parsed: undefined,
    };
  }

  // Reject multi-document markers or explicit YAML tags/anchors/aliases before JS coercion.
  if (/^\.\.\.[ \t]*$/mu.test(frontmatterBlock)) {
    return {
      violations: [
        {
          code: "malformed_frontmatter",
          target,
          field: "frontmatter",
          message: `Skill '${skill.slug}' frontmatter must be a single YAML mapping.`,
        },
      ],
      parsed: undefined,
    };
  }

  const doc = parseDocument(frontmatterBlock, {
    schema: "failsafe",
    uniqueKeys: true,
    strict: true,
  });
  if (doc.errors.length > 0 || !isMap(doc.contents)) {
    return {
      violations: [
        {
          code: "malformed_frontmatter",
          target,
          field: "frontmatter",
          message: `Skill '${skill.slug}' contains malformed YAML frontmatter.`,
        },
      ],
      parsed: undefined,
    };
  }

  let hasUnsafeYamlConstruct = false;
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) {
        hasUnsafeYamlConstruct = true;
        return visit.BREAK;
      }
      if (isNode(node)) {
        if ("anchor" in node && typeof node.anchor === "string" && node.anchor.length > 0) {
          hasUnsafeYamlConstruct = true;
          return visit.BREAK;
        }
        if ("tag" in node && typeof node.tag === "string" && node.tag.length > 0) {
          hasUnsafeYamlConstruct = true;
          return visit.BREAK;
        }
      }
      return undefined;
    },
  });
  if (hasUnsafeYamlConstruct) {
    return {
      violations: [
        {
          code: "malformed_frontmatter",
          target,
          field: "frontmatter",
          message: `Skill '${skill.slug}' frontmatter must not use YAML anchors, aliases, or tags.`,
        },
      ],
      parsed: undefined,
    };
  }

  const parsedValue: unknown = doc.toJS();
  if (parsedValue === null || typeof parsedValue !== "object" || Array.isArray(parsedValue)) {
    return {
      violations: [
        {
          code: "malformed_frontmatter",
          target,
          field: "frontmatter",
          message: `Skill '${skill.slug}' frontmatter must decode to a YAML mapping.`,
        },
      ],
      parsed: undefined,
    };
  }

  const record = parsedValue as Record<string, unknown>;
  const violations: Array<RoamingHygieneViolation> = [];
  const hasNameField = Object.hasOwn(record, "name");
  if (hasNameField) {
    const rawName = record.name;
    if (
      typeof rawName !== "string" ||
      rawName !== skill.slug ||
      DISALLOWED_FRONTMATTER_CONTROL_PATTERN.test(rawName)
    ) {
      violations.push({
        code: "malformed_frontmatter",
        target,
        field: "frontmatter.name",
        message: `Skill '${skill.slug}' frontmatter name must match skill slug '${skill.slug}'.`,
      });
    }
  }

  if (Object.hasOwn(record, "description")) {
    const rawDescription = record.description;
    if (
      typeof rawDescription !== "string" ||
      rawDescription.length > 512 ||
      DISALLOWED_FRONTMATTER_CONTROL_PATTERN.test(rawDescription)
    ) {
      violations.push({
        code: "malformed_frontmatter",
        target,
        field: "frontmatter.description",
        message: `Skill '${skill.slug}' frontmatter description must be a bounded plain string.`,
      });
    }
  }

  const strings: Array<string> = [];
  if (!collectYamlStrings(record, strings)) {
    violations.push({
      code: "malformed_frontmatter",
      target,
      field: "frontmatter",
      message: `Skill '${skill.slug}' frontmatter exceeds maximum nesting depth (${MAX_FRONTMATTER_DEPTH}).`,
    });
  }
  if (strings.some(containsHiddenUnicode)) {
    violations.push({
      code: "hidden_unicode",
      target,
      field: "frontmatter",
      message: `Skill '${skill.slug}' frontmatter contains hidden Unicode control characters.`,
    });
  }
  if (strings.some(hasSensitiveMemoryContent)) {
    violations.push({
      code: "sensitive_content",
      target,
      field: "frontmatter",
      message: `Skill '${skill.slug}' frontmatter must not contain credentials or secret tokens.`,
    });
  }

  return {
    violations,
    parsed:
      violations.length === 0
        ? {
            hasFrontmatter: true,
            record,
            body,
          }
        : undefined,
  };
};

const detectSkillWarnings = (
  skill: RoamingSkill,
  target: string,
): ReadonlyArray<RoamingHygieneWarning> => {
  const warnings: Array<RoamingHygieneWarning> = [];
  if (PIPE_TO_SHELL_PATTERN.test(skill.content)) {
    warnings.push({
      code: "pipe_to_shell",
      target,
      detail: `Skill '${skill.slug}' contains a remote download piped directly to a shell interpreter.`,
      requiresExplicitConfirmation: true,
    });
  }

  const normalizedSlug = skill.slug.toLowerCase().replaceAll("-", "_");
  const normalizedTitle = skill.title
    .trim()
    .toLowerCase()
    .replaceAll(/[\s-]+/gu, "_");
  const matchedToolName = BUILTIN_TOOL_NAME_SET.has(normalizedSlug)
    ? normalizedSlug
    : BUILTIN_TOOL_NAME_SET.has(normalizedTitle)
      ? normalizedTitle
      : (BUILTIN_TOOL_DECLARATION_PATTERN.exec(skill.content)?.[1]?.toLowerCase() ??
        BUILTIN_TOOL_SHADOW_DIRECTIVE_PATTERN.exec(skill.content)?.[1]?.toLowerCase());
  if (matchedToolName !== undefined) {
    warnings.push({
      code: "builtin_tool_shadowing",
      target,
      detail: `Skill '${skill.slug}' appears to shadow built-in tool '${matchedToolName}'.`,
      requiresExplicitConfirmation: true,
    });
  }

  return warnings;
};

export const inspectPersonalInstructionsHygiene = (
  personalInstructions: string,
): RoamingHygieneReport => {
  const violations: Array<RoamingHygieneViolation> = [];
  if (personalInstructions.length > 0) {
    if (containsHiddenUnicode(personalInstructions)) {
      violations.push({
        code: "hidden_unicode",
        target: "personalInstructions",
        field: "personalInstructions",
        message: "Personal instructions must not contain hidden Unicode bidi or tag characters.",
      });
    }
    if (hasSensitiveMemoryContent(personalInstructions)) {
      violations.push({
        code: "sensitive_content",
        target: "personalInstructions",
        field: "personalInstructions",
        message: "Personal instructions must not contain credentials, API keys, or secret tokens.",
      });
    }
  }
  return {
    ok: violations.length === 0,
    violations,
    warnings: [],
  };
};

export const inspectSkillHygiene = (skill: RoamingSkill): RoamingHygieneReport => {
  const target = `skill:${skill.slug}`;
  const violations: Array<RoamingHygieneViolation> = [];

  if (!isSafeRoamingSlug(skill.slug)) {
    violations.push({
      code: "path_traversal",
      target,
      field: "slug",
      message: `Skill slug '${skill.slug}' is unsafe or contains path traversal characters.`,
    });
  }

  const textFields = [
    ["slug", skill.slug],
    ["title", skill.title],
    ["description", skill.description],
    ["content", skill.content],
  ] as const;

  for (const [field, value] of textFields) {
    if (containsHiddenUnicode(value)) {
      violations.push({
        code: "hidden_unicode",
        target,
        field,
        message: `Skill '${skill.slug}' field '${field}' contains hidden Unicode bidi or tag characters.`,
      });
    }
    if (hasSensitiveMemoryContent(value)) {
      violations.push({
        code: "sensitive_content",
        target,
        field,
        message: `Skill '${skill.slug}' field '${field}' must not contain credentials, API keys, or secret tokens.`,
      });
    }
  }

  if (skill.repositoryIdentity !== undefined) {
    if (containsHiddenUnicode(skill.repositoryIdentity)) {
      violations.push({
        code: "hidden_unicode",
        target,
        field: "repositoryIdentity",
        message: `Skill '${skill.slug}' repositoryIdentity contains hidden Unicode characters.`,
      });
    } else if (normalizeRepositoryIdentity(skill.repositoryIdentity) === undefined) {
      violations.push({
        code: "invalid_repository_identity",
        target,
        field: "repositoryIdentity",
        message: `Skill '${skill.slug}' declares an invalid repositoryIdentity.`,
      });
    }
  }

  const frontmatter = inspectSkillFrontmatter(skill, target);
  violations.push(...frontmatter.violations);

  const warnings = detectSkillWarnings(skill, target);

  return {
    ok: violations.length === 0,
    violations,
    warnings,
  };
};

export const inspectMcpTemplateHygiene = (template: RoamingMcpTemplate): RoamingHygieneReport => {
  const target = `mcp:${template.slug}`;
  const violations: Array<RoamingHygieneViolation> = [];

  if (!isSafeRoamingSlug(template.slug)) {
    violations.push({
      code: "path_traversal",
      target,
      field: "slug",
      message: `MCP template slug '${template.slug}' is unsafe or contains path traversal characters.`,
    });
  }

  const textFields = [
    ["slug", template.slug],
    ["name", template.name],
    ["description", template.description],
    ["url", template.url],
  ] as const;

  for (const [field, value] of textFields) {
    if (containsHiddenUnicode(value)) {
      violations.push({
        code: "hidden_unicode",
        target,
        field,
        message: `MCP template '${template.slug}' field '${field}' contains hidden Unicode bidi or tag characters.`,
      });
    }
    if (hasSensitiveMemoryContent(value)) {
      violations.push({
        code: "sensitive_content",
        target,
        field,
        message: `MCP template '${template.slug}' field '${field}' must not contain credentials, API keys, or secret tokens.`,
      });
    }
  }

  for (const envVar of template.requiredEnvVars) {
    if (containsHiddenUnicode(envVar)) {
      violations.push({
        code: "hidden_unicode",
        target,
        field: "requiredEnvVars",
        message: `MCP template '${template.slug}' requiredEnvVars contains hidden Unicode characters.`,
      });
      break;
    }
    if (hasSensitiveMemoryContent(envVar)) {
      violations.push({
        code: "sensitive_content",
        target,
        field: "requiredEnvVars",
        message: `MCP template '${template.slug}' requiredEnvVars must contain variable names only, not secret values.`,
      });
      break;
    }
  }

  if (!isValidNonSecretMcpUrl(template.url)) {
    violations.push({
      code: "unsafe_mcp_url",
      target,
      field: "url",
      message: `MCP template '${template.slug}' URL is invalid or targets a blocked cloud metadata / link-local address.`,
    });
  }

  if (template.repositoryIdentity !== undefined) {
    if (containsHiddenUnicode(template.repositoryIdentity)) {
      violations.push({
        code: "hidden_unicode",
        target,
        field: "repositoryIdentity",
        message: `MCP template '${template.slug}' repositoryIdentity contains hidden Unicode characters.`,
      });
    } else if (normalizeRepositoryIdentity(template.repositoryIdentity) === undefined) {
      violations.push({
        code: "invalid_repository_identity",
        target,
        field: "repositoryIdentity",
        message: `MCP template '${template.slug}' declares an invalid repositoryIdentity.`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    warnings: [],
  };
};

export const inspectRoamingBundleHygiene = (bundle: {
  readonly personalInstructions?: string;
  readonly skills: ReadonlyArray<RoamingSkill>;
  readonly mcpTemplates: ReadonlyArray<RoamingMcpTemplate>;
}): RoamingHygieneReport => {
  const violations: Array<RoamingHygieneViolation> = [];
  const warnings: Array<RoamingHygieneWarning> = [];

  const instructionsReport = inspectPersonalInstructionsHygiene(bundle.personalInstructions ?? "");
  violations.push(...instructionsReport.violations);

  for (const skill of bundle.skills) {
    const report = inspectSkillHygiene(skill);
    violations.push(...report.violations);
    warnings.push(...report.warnings);
  }

  for (const template of bundle.mcpTemplates) {
    const report = inspectMcpTemplateHygiene(template);
    violations.push(...report.violations);
  }

  return {
    ok: violations.length === 0,
    violations,
    warnings,
  };
};

const toHygieneError = (
  violations: ReadonlyArray<RoamingHygieneViolation>,
): RoamingHygieneError => {
  const first = violations[0]!;
  return new RoamingHygieneError({
    code: first.code,
    target: first.target,
    field: first.field,
    violationCount: violations.length,
    detail: first.message,
  });
};

/** Fail-closed offline check returning structured confirmation warnings when the bundle is safe. */
export const assertRoamingBundleHygiene = (bundle: {
  readonly personalInstructions?: string;
  readonly skills: ReadonlyArray<RoamingSkill>;
  readonly mcpTemplates: ReadonlyArray<RoamingMcpTemplate>;
}): Effect.Effect<ReadonlyArray<RoamingHygieneWarning>, RoamingHygieneError> => {
  const report = inspectRoamingBundleHygiene(bundle);
  return report.ok
    ? Effect.succeed(report.warnings)
    : Effect.fail(toHygieneError(report.violations));
};

/**
 * Validates skill hygiene & YAML frontmatter before rendering materialized `SKILL.md` text.
 * Never passes through unvalidated or forged frontmatter.
 */
export const renderVerifiedMaterializedSkill = (
  skill: RoamingSkill,
): Effect.Effect<string, RoamingHygieneError> => {
  const report = inspectSkillHygiene(skill);
  if (!report.ok) {
    return Effect.fail(toHygieneError(report.violations));
  }
  const frontmatter = inspectSkillFrontmatter(skill, `skill:${skill.slug}`);
  if (frontmatter.violations.length > 0 || frontmatter.parsed === undefined) {
    return Effect.fail(toHygieneError(frontmatter.violations));
  }
  const { hasFrontmatter, record, body } = frontmatter.parsed;
  const normalizedBody = body.endsWith("\n") ? body : `${body}\n`;
  if (hasFrontmatter && record !== undefined) {
    const ordered: Record<string, unknown> = { name: skill.slug };
    for (const [key, value] of Object.entries(record)) {
      if (key === "name") continue;
      ordered[key] = value;
    }
    const serialized = stringifyYaml(ordered, {
      defaultStringType: "QUOTE_DOUBLE",
      defaultKeyType: "PLAIN",
      lineWidth: 0,
    }).trimEnd();
    return Effect.succeed(`---\n${serialized}\n---\n${normalizedBody}`);
  }
  const description = skill.description.length > 0 ? skill.description : skill.title;
  const header = [
    "---",
    `name: ${JSON.stringify(skill.slug)}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
  ].join("\n");
  return Effect.succeed(`${header}${normalizedBody}`);
};

/**
 * Verifies that `targetPath` stays strictly inside `rootDir` and that no existing path segment
 * between `rootDir` and `targetPath` (inclusive) is a symbolic link.
 */
export const verifyNoSymlinkEscape = Effect.fn("RoamingHygiene.verifyNoSymlinkEscape")(function* (
  rootDir: string,
  targetPath: string,
): Effect.fn.Return<string, RoamingHygieneError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const initialRelative = path.relative(resolvedRoot, resolvedTarget);
  if (
    initialRelative === ".." ||
    initialRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(initialRelative)
  ) {
    return yield* new RoamingHygieneError({
      code: "path_traversal",
      target: "filesystem",
      field: "path",
      violationCount: 1,
      detail: "Materialized skill path escaped its root directory.",
    });
  }

  const rootStat = yield* fs.lstat(resolvedRoot).pipe(
    Effect.mapError(
      () =>
        new RoamingHygieneError({
          code: "path_traversal",
          target: "filesystem",
          field: "rootDir",
          violationCount: 1,
          detail: "Materialized skill root directory could not be verified.",
        }),
    ),
  );
  if (rootStat.type === "SymbolicLink" || rootStat.type !== "Directory") {
    return yield* new RoamingHygieneError({
      code: "path_traversal",
      target: "filesystem",
      field: "rootDir",
      violationCount: 1,
      detail: "Materialized skill root must be a real directory, not a symbolic link.",
    });
  }

  const realRoot = yield* fs.realPath(resolvedRoot).pipe(
    Effect.mapError(
      () =>
        new RoamingHygieneError({
          code: "path_traversal",
          target: "filesystem",
          field: "rootDir",
          violationCount: 1,
          detail: "Materialized skill root directory could not be resolved.",
        }),
    ),
  );

  if (initialRelative.length > 0) {
    const segments = initialRelative.split(path.sep).filter((segment) => segment.length > 0);
    let current = resolvedRoot;
    for (const segment of segments) {
      if (segment === "." || segment === "..") {
        return yield* new RoamingHygieneError({
          code: "path_traversal",
          target: "filesystem",
          field: "path",
          violationCount: 1,
          detail: "Materialized skill path contains illegal traversal segments.",
        });
      }
      current = path.join(current, segment);
      const stat = yield* fs.lstat(current).pipe(
        Effect.catchIf(
          (cause) => cause._tag === "PlatformError" && cause.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
        Effect.mapError(
          () =>
            new RoamingHygieneError({
              code: "path_traversal",
              target: "filesystem",
              field: "path",
              violationCount: 1,
              detail: "Could not inspect materialized skill path segment.",
            }),
        ),
      );
      if (stat === undefined) break;
      if (stat.type === "SymbolicLink") {
        return yield* new RoamingHygieneError({
          code: "path_traversal",
          target: "filesystem",
          field: "symlink",
          violationCount: 1,
          detail: "Symbolic links are forbidden inside materialized roaming skill directories.",
        });
      }
    }
  }

  const targetExists = yield* fs.exists(resolvedTarget).pipe(Effect.orElseSucceed(() => false));
  if (targetExists) {
    const realTarget = yield* fs.realPath(resolvedTarget).pipe(
      Effect.mapError(
        () =>
          new RoamingHygieneError({
            code: "path_traversal",
            target: "filesystem",
            field: "path",
            violationCount: 1,
            detail: "Could not resolve materialized skill path.",
          }),
      ),
    );
    const realRelative = path.relative(realRoot, realTarget);
    if (
      realRelative === ".." ||
      realRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRelative)
    ) {
      return yield* new RoamingHygieneError({
        code: "path_traversal",
        target: "filesystem",
        field: "symlink",
        violationCount: 1,
        detail: "Materialized skill path resolved outside its root directory.",
      });
    }
    return realTarget;
  }

  return resolvedTarget;
});
