import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ThreadProjection,
  ThreadTokenUsageSnapshot,
  OrchestrationV2ContextHandoff,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
  TurnItemId,
} from "@t3tools/contracts";
import { withMessageSenderNote } from "@t3tools/contracts";
import { zxczConfigWithDefault } from "@t3tools/shared/zxczEnv";

import * as Config from "effect/Config";

export const DEFAULT_HANDOFF_TOKEN_CAP = 16_000;
const HANDOFF_BYTE_CAP = 64_000;
export const handoffTokenCapConfig = zxczConfigWithDefault(
  "CONTEXT_HANDOFF_TOKEN_CAP",
  Config.Int,
  DEFAULT_HANDOFF_TOKEN_CAP,
).pipe(Config.map((value) => Math.max(1_024, Math.min(HANDOFF_BYTE_CAP, value))));

// Only accepted roots with matching native identity count; row reuse must not revive old usage.
export function latestNativeContextUsage(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts" | "runs">,
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return undefined;
  const attempts = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  let latest:
    | {
        usage: ThreadTokenUsageSnapshot;
        modelSelection: ModelSelection;
        reportedAt: string;
      }
    | undefined;
  for (const turn of projection.providerTurns) {
    if (
      turn.providerThreadId !== providerThread.id ||
      turn.runAttemptId === null ||
      !turn.tokenUsage
    )
      continue;
    const attempt = attempts.get(turn.runAttemptId);
    if (
      attempt?.nativeThreadId !== nativeId ||
      attempt.providerThreadId !== providerThread.id ||
      attempt.rootNodeId !== turn.nodeId
    )
      continue;
    const run = runs.get(attempt.runId);
    if (!run || (latest && latest.reportedAt >= turn.tokenUsage.updatedAt)) continue;
    latest = {
      usage: {
        usedTokens: turn.tokenUsage.usedTokens,
        ...(turn.tokenUsage.maxTokens != null && turn.tokenUsage.maxTokens > 0
          ? { maxTokens: turn.tokenUsage.maxTokens }
          : {}),
      },
      modelSelection: run.modelSelection,
      reportedAt: turn.tokenUsage.updatedAt,
    };
  }
  return latest;
}

/** Native occupancy survives selection changes; the previous model window and compaction threshold do not. */
export function contextUsageForHandoff(input: {
  readonly sameNativeThread: boolean;
  readonly sameSelection: boolean;
  readonly reuseTelemetry: boolean;
  readonly previousUsage: ThreadTokenUsageSnapshot | null | undefined;
  readonly knownModelWindow?: number | undefined;
}): ThreadTokenUsageSnapshot | null {
  if (!input.sameNativeThread || input.previousUsage == null) return null;
  if (input.sameSelection) return input.previousUsage;
  const reportedMax =
    input.previousUsage.maxTokens != null && input.previousUsage.maxTokens > 0
      ? input.previousUsage.maxTokens
      : undefined;
  const maxTokens = input.reuseTelemetry ? reportedMax : (input.knownModelWindow ?? reportedMax);
  return {
    usedTokens: input.previousUsage.usedTokens,
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

export function attachmentTokenAllowance(attachments: ReadonlyArray<ChatAttachment>): number {
  // Without image metadata, estimate 8k tokens; original-resolution/custom models may exceed this.
  // https://developers.openai.com/api/docs/guides/image-cost-calculator
  // https://platform.claude.com/docs/en/build-with-claude/vision
  return attachments.reduce(
    (sum, attachment) => sum + (attachment.type === "image" ? 8_192 : 4_096),
    0,
  );
}

// Stored history is mostly prose and tool output, about four UTF-8 bytes per token.
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

export function handoffByteCap(tokenCap: number): number {
  return Math.min(HANDOFF_BYTE_CAP, tokenCap * 4);
}

// One UTF-8 byte per remaining token keeps the native context window reservation pessimistic.
export function handoffBudget(input: {
  readonly tokenCap: number;
  readonly userText: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeContextEstimate: number;
  readonly modelContextWindow?: number | undefined;
}): number {
  const usage = input.providerThread.contextUsage;
  const window = Math.min(
    input.modelContextWindow ?? usage?.maxTokens ?? 128_000,
    usage?.maxTokens ?? Infinity,
    usage?.autoCompactThreshold ?? Infinity,
  );
  const native = usage?.usedTokens ?? input.nativeContextEstimate;
  const current =
    Buffer.byteLength(JSON.stringify(input.userText)) + attachmentTokenAllowance(input.attachments);
  // A measured native session keeps compacting on its own, so it needs room for one turn, not a
  // quarter of its window. Small windows would otherwise reserve all of themselves for work.
  const workReserve = Math.min(
    Math.max(16_000, usage == null ? Math.ceil(window / 4) : 0),
    Math.ceil(window / 2),
  );
  return Math.max(
    0,
    Math.min(handoffByteCap(input.tokenCap), window - native - current - workReserve),
  );
}

const REFERENCE_COMMAND_INLINE_CHARS = 400;
const REFERENCE_COMMAND_INLINE_LINES = 8;
const REFERENCE_FENCE_INLINE_CHARS = 700;
const REFERENCE_FENCE_INLINE_LINES = 18;
const REFERENCE_DIFF_INLINE_CHARS = 400;
const REFERENCE_DIFF_INLINE_LINES = 12;
const REFERENCE_DUPLICATE_BLOCK_MIN_CHARS = 240;
const REFERENCE_DUPLICATE_BLOCK_MIN_LINES = 6;
const REFERENCE_COMMAND_INPUT_MAX_CHARS = 240;
const REFERENCE_ERROR_TAIL_CHARS = 260;

const ERROR_LINE_PATTERN =
  /\b(?:error|failed|failure|exception|traceback|assertionerror|typeerror|referenceerror|syntaxerror|fatal|panic|ts\d{4}|err_[a-z0-9_]+|exit\s+code\s+[1-9]\d*|enoent|eacces|econnrefused)\b|^\s*(?:FAIL|ERROR|✖|×)\b/iu;
const DIAGNOSTIC_ERROR_PATTERN =
  /\b(?:assertionerror|typeerror|referenceerror|syntaxerror|rangeerror|exception|traceback|ts\d{4}|err_[a-z0-9_]+|enoent|eacces|econnrefused|fatal|panic)\b|\berror\s*:/iu;
const STACK_NODE_MODULES_PATTERN = /^\s*at\s+.*node_modules/u;
const FILE_PATH_TOKEN_PATTERN =
  /^(?:\.{1,2}\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?$/u;
const DIFF_FILE_HEADER_PATTERN = /^(?:diff --git a\/.+ b\/(.+)|\+\+\+ b\/(.+)|--- a\/(.+))$/gmu;
const PR_REF_PATTERN = /\bPR\s*#(\d{1,7})\b|\/pull\/(\d{1,7})\b|\(#(\d{1,7})\)/giu;
const COMMIT_SHA_PATTERN =
  /\b(?:commit|HEAD(?:\s+at|\s*->)?)\s+([0-9a-f]{7,40})\b|\[[A-Za-z0-9._/-]+\s+([0-9a-f]{7,12})\]/giu;
const BRANCH_REF_PATTERN =
  /\b((?:origin|upstream|feat|fix|chore|refactor|docs|test|ci|hotfix|release)\/[A-Za-z0-9._/-]+)\b|\b(?:on\s+branch|git\s+checkout(?:\s+-b)?|git\s+switch(?:\s+-c)?)\s+['"`]?([A-Za-z0-9._/-]{2,80})['"`]?|\bbranch\s+['"`]([A-Za-z0-9._/-]{2,80})['"`]/giu;
const BRANCH_STOP_WORDS = new Set([
  "is",
  "was",
  "to",
  "for",
  "the",
  "with",
  "name",
  "from",
  "into",
  "that",
  "this",
]);

const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)(?!\[REDACTED\])[^\s"',;)}\]]+/giu, "$1[REDACTED]"],
  [
    /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu,
    "[REDACTED]",
  ],
  [
    /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret|password|passwd|token)['"]?\s*[:=]\s*['"]?)(?!\[REDACTED\])[^\s'",;)}\]]{6,}/giu,
    "$1[REDACTED]",
  ],
  [
    /([?&](?:token|access_token|api_key|apikey|key|secret|password|sig|signature|auth)=)(?!\[REDACTED\])[^&#\s"']+/giu,
    "$1[REDACTED]",
  ],
];

const isSchemeChar = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 43 ||
  code === 45 ||
  code === 46;

const isAsciiLetter = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

const isAuthorityStopChar = (code: number): boolean =>
  code <= 32 ||
  code === 47 ||
  code === 63 ||
  code === 35 ||
  code === 34 ||
  code === 39 ||
  code === 60 ||
  code === 62;

/** Scans each URL authority once, including HTTP URLs that use a token as the username. */
function scrubUrlCredentials(text: string): string {
  if (!text.includes("://")) return text;
  let out = "";
  let copied = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const sep = text.indexOf("://", cursor);
    if (sep === -1) break;
    // Validate scheme immediately preceding "://".
    let schemeStart = sep;
    while (schemeStart > copied && isSchemeChar(text.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    const authorityStart = sep + 3;
    if (schemeStart < sep && isAsciiLetter(text.charCodeAt(schemeStart))) {
      const isHttp = /^https?$/iu.test(text.slice(schemeStart, sep));
      let i = authorityStart;
      let colonPos = -1;
      let atPos = -1;
      while (i < text.length) {
        const code = text.charCodeAt(i);
        if (isAuthorityStopChar(code) || (isHttp && code === 92)) break;
        if (code === 64) atPos = i;
        if (code === 58 && colonPos === -1) colonPos = i;
        i += 1;
      }
      if (atPos > authorityStart && (isHttp || (colonPos >= authorityStart && colonPos < atPos))) {
        out += text.slice(copied, authorityStart);
        out += "[REDACTED]";
        copied = atPos;
        cursor = atPos + 1;
        continue;
      }
    }
    cursor = authorityStart;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

function sanitizeHandoffText(text: string): string {
  let cleaned = scrubUrlCredentials(stripCrossAccountReasoningMetadata(text));
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned;
}

function appendAll<T>(target: Array<T>, items: ReadonlyArray<T>): void {
  for (let i = 0; i < items.length; i += 1) {
    target.push(items[i]!);
  }
}

function formatRecoveryPointer(threadId: string | undefined, itemId: string): string {
  return threadId
    ? `thread_read(threadId="${threadId}", itemId="${itemId}", view="activity")`
    : `thread_read(itemId="${itemId}", view="activity")`;
}

function isClosingFence(line: string, fenceChar: string, minLength: number): boolean {
  const trimmed = line.trimStart();
  let count = 0;
  while (count < trimmed.length && trimmed[count] === fenceChar) {
    count += 1;
  }
  return count >= minLength && trimmed.slice(count).trim().length === 0;
}

interface FencedBlockSpan {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly lang: string;
}

function scanFencedBlocks(rawLines: ReadonlyArray<string>): ReadonlyArray<FencedBlockSpan> {
  const blocks: Array<FencedBlockSpan> = [];
  let open: {
    readonly startIndex: number;
    readonly fenceChar: string;
    readonly fenceLength: number;
    readonly lang: string;
  } | null = null;
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (open === null) {
      const trimmed = line.trimStart();
      const firstChar = trimmed[0];
      if (firstChar !== "`" && firstChar !== "~") continue;
      let count = 0;
      while (count < trimmed.length && trimmed[count] === firstChar) count += 1;
      if (count < 3) continue;
      const rest = trimmed.slice(count);
      if (firstChar === "`" && rest.includes("`")) continue;
      const lang = rest.trim().split(/\s+/u)[0] ?? "";
      open = { startIndex: i, fenceChar: firstChar, fenceLength: count, lang };
    } else if (isClosingFence(line, open.fenceChar, open.fenceLength)) {
      blocks.push({ startIndex: open.startIndex, endIndex: i, lang: open.lang });
      open = null;
    }
  }
  return blocks;
}

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function safeSliceHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = Math.max(0, maxChars - 1);
  const codeUnit = text.charCodeAt(end - 1);
  if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function safeSliceTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(-maxChars).replace(/^[\uDC00-\uDFFF]/u, "");
}

function extractFilePaths(text: string, limit = 8): ReadonlyArray<string> {
  const cleaned = sanitizeHandoffText(text);
  const found: Array<string> = [];
  const seen = new Set<string>();
  const pushPath = (raw: string | undefined) => {
    if (raw === undefined) return;
    const path = raw
      .trim()
      .replace(/^['"`]|['"`]$/gu, "")
      .replace(/:\d+(?::\d+)?$/u, "");
    if (
      path.length === 0 ||
      path.length > 260 ||
      path === "/dev/null" ||
      path.startsWith("http://") ||
      path.startsWith("https://") ||
      path.includes("[REDACTED]") ||
      seen.has(path)
    ) {
      return;
    }
    seen.add(path);
    found.push(path);
  };

  DIFF_FILE_HEADER_PATTERN.lastIndex = 0;
  for (const match of cleaned.matchAll(DIFF_FILE_HEADER_PATTERN)) {
    pushPath(match[1] ?? match[2] ?? match[3]);
    if (found.length >= limit) return found;
  }

  for (const token of cleaned.split(/[\s"'`(,=;!?[\]{}<>]+/u)) {
    if (token.length < 4 || token.length > 260 || !token.includes("/") || token.includes("://")) {
      continue;
    }
    const candidate = token.replace(/[.,;:!?)]+$/u, "");
    if (!FILE_PATH_TOKEN_PATTERN.test(candidate)) continue;
    const bare = candidate.replace(/:\d+(?::\d+)?$/u, "");
    // Skip git diff `a/...` and `b/...` prefixes once the bare repo path is already extracted.
    const unprefixed = bare.startsWith("a/") || bare.startsWith("b/") ? bare.slice(2) : undefined;
    if (unprefixed !== undefined && seen.has(unprefixed)) continue;
    pushPath(bare);
    if (found.length >= limit) return found;
  }
  return found;
}

function extractGitAndPrRefs(text: string, limit = 6): ReadonlyArray<string> {
  const cleaned = sanitizeHandoffText(text);
  const found: Array<string> = [];
  const seen = new Set<string>();
  const pushRef = (ref: string) => {
    if (!ref || ref.includes("[REDACTED]") || seen.has(ref)) return;
    seen.add(ref);
    found.push(ref);
  };

  PR_REF_PATTERN.lastIndex = 0;
  for (const match of cleaned.matchAll(PR_REF_PATTERN)) {
    const num = match[1] ?? match[2] ?? match[3];
    if (num) pushRef(`PR #${num}`);
    if (found.length >= limit) return found;
  }

  COMMIT_SHA_PATTERN.lastIndex = 0;
  for (const match of cleaned.matchAll(COMMIT_SHA_PATTERN)) {
    const sha = match[1] ?? match[2];
    if (sha && /[0-9]/u.test(sha)) pushRef(`commit ${sha.slice(0, 10)}`);
    if (found.length >= limit) return found;
  }

  BRANCH_REF_PATTERN.lastIndex = 0;
  for (const match of cleaned.matchAll(BRANCH_REF_PATTERN)) {
    const branch = (match[1] ?? match[2] ?? match[3])?.replace(/[.,;:!?)]+$/u, "");
    if (
      branch &&
      branch !== "--" &&
      !branch.startsWith("-") &&
      !branch.includes("://") &&
      !branch.includes("[REDACTED]") &&
      !BRANCH_STOP_WORDS.has(branch.toLowerCase()) &&
      !/^\d+$/u.test(branch)
    ) {
      pushRef(`branch ${branch}`);
    }
    if (found.length >= limit) return found;
  }

  return found;
}

function extractErrorSummaryLines(text: string, limit = 3): ReadonlyArray<string> {
  const cleaned = sanitizeHandoffText(text);
  const diagnostics: Array<string> = [];
  const general: Array<string> = [];
  const fallback: Array<string> = [];
  for (const rawLine of cleaned.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length < 4) continue;
    if (!ERROR_LINE_PATTERN.test(line)) continue;
    const compact = compactCheckpointLine(line, 160);
    if (STACK_NODE_MODULES_PATTERN.test(line)) {
      fallback.push(compact);
    } else if (DIAGNOSTIC_ERROR_PATTERN.test(line)) {
      diagnostics.push(compact);
    } else {
      general.push(compact);
    }
  }
  const source = diagnostics.length > 0 ? diagnostics : general.length > 0 ? general : fallback;
  if (source.length <= limit) return dedupeCapped(source, limit);
  // Keep the earliest root error plus the newest terminal verdicts.
  const first = source[0]!;
  const tail = source.slice(-(limit - 1));
  return dedupeCapped([first, ...tail], limit);
}

function summarizeDiffLines(
  lines: ReadonlyArray<string>,
  threadId: string | undefined,
  itemId: string,
): { readonly summary: string; readonly chars: number } {
  const body = sanitizeHandoffText(lines.join("\n"));
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  const files = extractFilePaths(body, 6);
  const refs = extractGitAndPrRefs(body, 4);
  const parts = [
    `Diff omitted (${lines.length} lines, ${body.length} chars; +${additions}/-${deletions})`,
    ...(files.length > 0 ? [`files=${files.join(", ")}`] : []),
    ...(refs.length > 0 ? [`refs=${refs.join(", ")}`] : []),
    `recover via ${formatRecoveryPointer(threadId, itemId)}`,
  ];
  return { summary: sanitizeHandoffText(`[${parts.join("; ")}]`), chars: body.length };
}

function looksLikeUnifiedDiff(lines: ReadonlyArray<string>, lang: string): boolean {
  const lowerLang = lang.toLowerCase();
  if (lowerLang === "diff" || lowerLang === "patch") return true;
  let hasDiffHeader = false;
  let hasHunk = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ") || line.startsWith("+++ ") || line.startsWith("--- ")) {
      hasDiffHeader = true;
    } else if (line.startsWith("@@ ")) {
      hasHunk = true;
    }
    if (hasDiffHeader && hasHunk) return true;
  }
  return false;
}

function normalizeBlockKey(body: string): string {
  return body.trim().replace(/\r\n/gu, "\n");
}

const COMMAND_COMPACTED = Symbol("handoffCommandCompacted");

export function prepareHandoffCommandItem(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
) {
  // Sanitize thinking blocks and credentials BEFORE any extraction or tail truncation.
  const sanitizedInput = sanitizeHandoffText(item.input);
  const sanitizedOutput = sanitizeHandoffText(item.output ?? "");
  const lines = lineCount(sanitizedOutput);
  if (
    sanitizedOutput.length <= REFERENCE_COMMAND_INLINE_CHARS &&
    lines <= REFERENCE_COMMAND_INLINE_LINES
  ) {
    return {
      ...item,
      input: safeSliceHead(sanitizedInput, REFERENCE_COMMAND_INPUT_MAX_CHARS),
      ...(item.output === undefined ? {} : { output: sanitizedOutput }),
      [COMMAND_COMPACTED]: sanitizedInput.length > REFERENCE_COMMAND_INPUT_MAX_CHARS,
    };
  }
  const failed =
    (item.exitCode !== undefined && item.exitCode !== 0) ||
    item.outputIndicatesFailure === true ||
    item.status === "failed";
  const combined = `${sanitizedInput}\n${sanitizedOutput}`;
  const files = extractFilePaths(combined, 6);
  const refs = extractGitAndPrRefs(combined, 4);
  const errors = failed ? extractErrorSummaryLines(sanitizedOutput, 3) : [];
  const compactTail =
    failed && errors.length === 0
      ? compactCheckpointLine(
          safeSliceTail(sanitizedOutput.trim(), REFERENCE_ERROR_TAIL_CHARS),
          260,
        )
      : "";
  const parts = [
    `[Output omitted: ${sanitizedOutput.length} chars, ${lines} lines; recover via ${formatRecoveryPointer(item.threadId, item.id)}]`,
    ...(errors.length > 0 ? [`Errors: ${errors.join(" | ")}`] : []),
    ...(compactTail.length > 0 ? [`Tail: ${compactTail}`] : []),
    ...(files.length > 0 ? [`Files: ${files.join(", ")}`] : []),
    ...(refs.length > 0 ? [`Refs: ${refs.join(", ")}`] : []),
  ];
  return {
    ...item,
    input: safeSliceHead(
      sanitizedInput.replace(/\s+/gu, " ").trim(),
      REFERENCE_COMMAND_INPUT_MAX_CHARS,
    ),
    output: sanitizeHandoffText(parts.join("\n")),
    [COMMAND_COMPACTED]: true,
  };
}

function compactUnfencedDiffs(
  lines: ReadonlyArray<string>,
  threadId: string | undefined,
  itemId: string,
): { readonly lines: ReadonlyArray<string>; readonly compacted: boolean } {
  const out: Array<string> = [];
  let compacted = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const startsGitDiff = line.startsWith("diff --git ");
    const startsUnifiedHeader =
      line.startsWith("--- ") && i + 1 < lines.length && lines[i + 1]!.startsWith("+++ ");
    if (!startsGitDiff && !startsUnifiedHeader) {
      out.push(line);
      i += 1;
      continue;
    }
    let j = i + 1;
    let hasHunk = false;
    while (j < lines.length) {
      const candidate = lines[j]!;
      if (candidate.startsWith("@@ ")) {
        hasHunk = true;
        j += 1;
        continue;
      }
      if (
        candidate.startsWith("diff --git ") ||
        candidate.startsWith("index ") ||
        candidate.startsWith("--- ") ||
        candidate.startsWith("+++ ") ||
        candidate.startsWith("+") ||
        candidate.startsWith("-") ||
        candidate.startsWith(" ") ||
        candidate.startsWith("\\ No newline") ||
        candidate.startsWith("new file mode") ||
        candidate.startsWith("deleted file mode") ||
        candidate.startsWith("rename ") ||
        candidate.startsWith("similarity index") ||
        candidate === ""
      ) {
        j += 1;
        continue;
      }
      break;
    }
    const block = lines.slice(i, j);
    const charLen = block.reduce((sum, entry) => sum + entry.length + 1, 0);
    if (
      hasHunk &&
      (block.length > REFERENCE_DIFF_INLINE_LINES || charLen > REFERENCE_DIFF_INLINE_CHARS)
    ) {
      out.push(summarizeDiffLines(block, threadId, itemId).summary);
      compacted = true;
    } else {
      appendAll(out, block);
    }
    i = j;
  }
  return { lines: out, compacted };
}

function compactVerboseMessageContent(
  text: string,
  threadId: string | undefined,
  itemId: string,
  latestOccurrenceByDigest: ReadonlyMap<string, string>,
): { readonly text: string; readonly compacted: boolean } {
  const sanitizedText = sanitizeHandoffText(text);
  const rawLines = sanitizedText.split(/\r?\n/u);
  const fencedSpans = scanFencedBlocks(rawLines);
  const out: Array<string> = [];
  let compacted = false;

  const pushPlainRange = (start: number, end: number) => {
    if (start >= end) return;
    const processed = compactUnfencedDiffs(rawLines.slice(start, end), threadId, itemId);
    if (processed.compacted) compacted = true;
    appendAll(out, processed.lines);
  };

  let cursor = 0;
  for (const span of fencedSpans) {
    pushPlainRange(cursor, span.startIndex);
    const blockLines = rawLines.slice(span.startIndex + 1, span.endIndex);
    const body = blockLines.join("\n");
    const key = normalizeBlockKey(body);
    const latestOwner =
      body.length >= REFERENCE_DUPLICATE_BLOCK_MIN_CHARS &&
      blockLines.length >= REFERENCE_DUPLICATE_BLOCK_MIN_LINES
        ? latestOccurrenceByDigest.get(key)
        : undefined;
    if (latestOwner !== undefined && latestOwner !== itemId) {
      const label = span.lang || "code/content";
      out.push(
        `[Duplicate ${label} block omitted (${blockLines.length} lines, ${body.length} chars); latest in item=${latestOwner}; recover via ${formatRecoveryPointer(threadId, itemId)}]`,
      );
      compacted = true;
    } else if (
      looksLikeUnifiedDiff(blockLines, span.lang) &&
      (blockLines.length > REFERENCE_DIFF_INLINE_LINES || body.length > REFERENCE_DIFF_INLINE_CHARS)
    ) {
      out.push(summarizeDiffLines(blockLines, threadId, itemId).summary);
      compacted = true;
    } else if (
      blockLines.length > REFERENCE_FENCE_INLINE_LINES ||
      body.length > REFERENCE_FENCE_INLINE_CHARS
    ) {
      const files = extractFilePaths(body, 6);
      const refs = extractGitAndPrRefs(body, 4);
      const errors = extractErrorSummaryLines(body, 2);
      const label = span.lang || "code/log";
      const parts = [
        `${label} block omitted (${blockLines.length} lines, ${body.length} chars)`,
        ...(files.length > 0 ? [`files=${files.join(", ")}`] : []),
        ...(errors.length > 0 ? [`errors=${errors.join(" | ")}`] : []),
        ...(refs.length > 0 ? [`refs=${refs.join(", ")}`] : []),
        `recover via ${formatRecoveryPointer(threadId, itemId)}`,
      ];
      out.push(sanitizeHandoffText(`[${parts.join("; ")}]`));
      compacted = true;
    } else {
      appendAll(out, rawLines.slice(span.startIndex, span.endIndex + 1));
    }
    cursor = span.endIndex + 1;
  }
  pushPlainRange(cursor, rawLines.length);

  return compacted
    ? { text: sanitizeHandoffText(out.join("\n")), compacted: true }
    : { text: sanitizedText, compacted: false };
}

function collectLatestFencedBlockOwners(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyMap<string, string> {
  const owners = new Map<string, string>();
  for (const item of items) {
    const text =
      item.type === "assistant_message" || item.type === "user_message"
        ? item.text
        : item.type === "proposed_plan"
          ? item.markdown
          : undefined;
    if (text === undefined || (!text.includes("```") && !text.includes("~~~"))) continue;
    const rawLines = sanitizeHandoffText(text).split(/\r?\n/u);
    for (const span of scanFencedBlocks(rawLines)) {
      const blockLines = rawLines.slice(span.startIndex + 1, span.endIndex);
      const body = blockLines.join("\n");
      if (
        body.length >= REFERENCE_DUPLICATE_BLOCK_MIN_CHARS &&
        blockLines.length >= REFERENCE_DUPLICATE_BLOCK_MIN_LINES
      ) {
        owners.set(normalizeBlockKey(body), item.id);
      }
    }
  }
  return owners;
}

function fileChangePaths(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>,
): ReadonlyArray<string> {
  if (item.changes && item.changes.length > 0) {
    return item.changes.map((change) => change.path);
  }
  return [item.fileName];
}

interface ReferenceFirstHistoryResult {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly supersededItemIds: ReadonlyArray<TurnItemId>;
  readonly compactedCount: number;
}

/**
 * Converts sanitized turn items into reference-first historical messages:
 * - replaces bulky command output, unified diffs, and oversized/duplicate fenced blocks with
 *   compact summaries retaining file paths, commit/PR/branch refs, error summaries, and item IDs;
 * - coalesces earlier duplicate `file_change` entries whose paths are covered by a later change.
 */
export function prepareReferenceFirstHistory(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  options?: {
    readonly runStatuses?: ReadonlyMap<string, OrchestrationV2HistoricalMessage["runStatus"]>;
    readonly fallbackThreadId?: string | undefined;
  },
): ReferenceFirstHistoryResult {
  const latestBlockOwners = collectLatestFencedBlockOwners(items);
  // Key by (threadId, path) so cross-thread provenance is never collapsed, and never let a
  // failed/incomplete later attempt erase evidence of an earlier completed file change.
  const laterCompletedKeys = new Set<string>();
  const laterAnyKeys = new Set<string>();
  const supersededFileChangeIndices = new Set<number>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.type !== "file_change") continue;
    const paths = fileChangePaths(item);
    const threadKey = item.threadId ?? options?.fallbackThreadId ?? "";
    const keys = paths.map((path) => `${threadKey}\0${path}`);
    const isCompleted = item.status === "completed";
    if (
      keys.length > 0 &&
      keys.every((key) => (isCompleted ? laterCompletedKeys.has(key) : laterAnyKeys.has(key)))
    ) {
      supersededFileChangeIndices.add(index);
    }
    for (const key of keys) {
      laterAnyKeys.add(key);
      if (isCompleted) laterCompletedKeys.add(key);
    }
  }

  const messages: Array<OrchestrationV2HistoricalMessage> = [];
  const supersededItemIds: Array<TurnItemId> = [];
  let compactedCount = 0;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (supersededFileChangeIndices.has(index)) {
      supersededItemIds.push(item.id);
      compactedCount += 1;
      continue;
    }

    let message: OrchestrationV2HistoricalMessage | null;
    if (item.type === "command_execution") {
      const command = COMMAND_COMPACTED in item ? item : prepareHandoffCommandItem(item);
      if (command[COMMAND_COMPACTED] === true) compactedCount += 1;
      message = historicalMessage(command);
    } else {
      message = historicalMessage(item);
      if (
        message !== null &&
        (item.type === "assistant_message" ||
          item.type === "user_message" ||
          item.type === "proposed_plan")
      ) {
        const compact = compactVerboseMessageContent(
          message.text,
          item.threadId,
          item.id,
          latestBlockOwners,
        );
        if (compact.compacted || compact.text !== message.text) {
          if (compact.compacted) compactedCount += 1;
          message = { ...message, text: compact.text };
        }
      }
    }

    if (message === null) continue;
    const runStatus = item.runId === null ? undefined : options?.runStatuses?.get(item.runId);
    messages.push(runStatus === undefined ? message : { ...message, runStatus });
  }

  return { messages, supersededItemIds, compactedCount };
}

export function historicalMessage(
  item: OrchestrationV2TurnItem,
): OrchestrationV2HistoricalMessage | null {
  let text: string;
  switch (item.type) {
    case "user_message":
      text = withMessageSenderNote(item, item.text);
      break;
    case "assistant_message":
      text = item.text;
      break;
    case "command_execution":
      text = [
        `Command: ${item.input}`,
        `Exit code: ${item.exitCode ?? "unknown"}`,
        item.output ?? "",
      ].join("\n");
      break;
    case "dynamic_tool":
      // Handoff reads strip tool arguments and results; the item ID lets the next provider read them.
      text = `Tool call: ${item.toolName ?? "unknown"} (arguments and result not included)`;
      break;
    case "web_search": {
      const refs = new Set([
        ...(item.patterns ?? []),
        ...(item.results ?? []).flatMap((result) => result.url ?? []),
      ]);
      const listed = [...refs]
        .slice(0, 5)
        .map((ref) => ref.slice(0, 300).replace(/[\uD800-\uDBFF]$/u, ""));
      text = `Web search: ${listed.join(", ") || item.title} (results not included)`;
      break;
    }
    case "error":
      text = sanitizeHandoffText(item.failure.message);
      break;
    case "run_interrupt_result":
      text = sanitizeHandoffText(item.message);
      break;
    case "file_change":
      text = `File change: ${item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName}`;
      break;
    case "proposed_plan":
      text = item.markdown;
      break;
    default:
      return null;
  }
  return {
    role: item.type === "user_message" ? "user" : "assistant",
    text,
    threadId: item.threadId,
    runId: item.runId,
    itemId: item.id,
    providerThreadId: item.providerThreadId,
    status: item.status,
    kind: item.type,
  };
}

function renderHistoricalMessage(
  message: OrchestrationV2HistoricalMessage,
  previous?: OrchestrationV2HistoricalMessage,
): string {
  const sameRun =
    message.runId !== null &&
    previous?.runId === message.runId &&
    previous.threadId === message.threadId &&
    previous.providerThreadId === message.providerThreadId;
  const source = sameRun
    ? "same thread and run"
    : `thread=${message.threadId}; run=${message.runId ?? "imported"}; provider-thread=${message.providerThreadId ?? "none"}`;
  return `[Historical ${message.role}; ${message.kind}; ${source}; item=${message.itemId}; status=${message.status}${message.runStatus === undefined ? "" : `; run-status=${message.runStatus}`}]\n${message.text}`;
}

export function historyResponseItems(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
) {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: context }] },
    ...messages.map((message, index) => ({
      type: "message",
      role: message.role,
      content: [
        {
          type: message.role === "user" ? "input_text" : "output_text",
          text: renderHistoricalMessage(message, messages[index - 1]),
        },
      ],
    })),
  ];
}

export function renderHistory(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): string {
  return [
    context,
    ...messages.map((message, index) => renderHistoricalMessage(message, messages[index - 1])),
  ].join("\n\n");
}

const jsonByteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function historyCost(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): number {
  return (
    Math.max(
      jsonByteLength(historyResponseItems(messages, context)),
      jsonByteLength(renderHistory(messages, context)),
    ) + 256
  );
}

const MAX_LISTED_OMITTED_ITEMS = 20;
// These carry only a name and an item ID, so they never stand in for the newest outcome.
const REFERENCE_KINDS = new Set(["dynamic_tool", "web_search"]);

export function selectHistory(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly coverage: string;
  readonly omittedItems?: number;
  readonly omittedItemIds?: ReadonlyArray<string>;
  readonly itemThreads?: ReadonlyMap<string, string>;
  readonly budget: number;
}) {
  const messages = input.messages;
  const selected = new Set<number>();
  const priorOmittedIds = input.omittedItemIds ?? [];
  const itemLabel = (id: string) => {
    const thread = input.itemThreads?.get(id);
    return thread === undefined ? id : `${id} (thread ${thread})`;
  };
  const omittedList = (ids: ReadonlyArray<string>, total: number) =>
    ids.length === 0
      ? ""
      : ` Omitted item IDs, newest last: ${ids.join(", ")}.${total > ids.length ? ` ${total - ids.length} older omitted items are not listed.` : ""}`;
  const maxOmitted = (input.omittedItems ?? 0) + messages.length;
  // Reserve room for the widest IDs so the final list cannot exceed it; cap it at an eighth of the budget.
  const widestIds = [...priorOmittedIds, ...messages.map((message) => message.itemId)]
    .map((id) => {
      const label = itemLabel(id);
      return { label, bytes: jsonByteLength(label) };
    })
    .toSorted((a, b) => b.bytes - a.bytes)
    .slice(0, MAX_LISTED_OMITTED_ITEMS)
    .map(({ label }) => label);
  while (
    widestIds.length > 0 &&
    jsonByteLength(omittedList(widestIds, maxOmitted)) > input.budget / 8
  )
    widestIds.pop();
  const contextFor = (count: number, omitted: number, omittedIds: ReadonlyArray<string>) =>
    `${input.coverage}\nSelected ${count} intact items; omitted ${omitted} items.${omittedList(widestIds.length === 0 ? [] : omittedIds.slice(-widestIds.length), omitted)} Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.`;
  let remaining =
    input.budget -
    // Reserve both counters and the ID list at maximum width so the final context cannot exceed the budget.
    historyCost([], contextFor(messages.length, maxOmitted, widestIds));
  const tryAdd = (index: number) => {
    const message = messages[index];
    if (message === undefined || selected.has(index) || message.text.length > remaining) return;
    // Selection visits items out of order. Reserve full IDs until we know which items are adjacent.
    const cost = Math.max(
      Buffer.byteLength(JSON.stringify(historyResponseItems([message], "")[1])) + 1,
      Buffer.byteLength(JSON.stringify(renderHistoricalMessage(message))) + 4,
    );
    if (cost > remaining) return;
    selected.add(index);
    remaining -= cost;
  };
  // Tool items also carry role "assistant", so priority goes by kind. Conversation fills before
  // tool activity, except the latest activity item (the newest outcome) and the latest file change.
  const isTurn = (message: OrchestrationV2HistoricalMessage) =>
    message.kind === "user_message" || message.kind === "assistant_message";
  tryAdd(messages.findLastIndex((message) => message.kind === "user_message"));
  tryAdd(messages.findLastIndex((message) => message.kind === "assistant_message"));
  tryAdd(messages.findIndex((message) => message.kind === "user_message"));
  tryAdd(
    messages.findLastIndex((message) => !isTurn(message) && !REFERENCE_KINDS.has(message.kind)),
  );
  tryAdd(messages.findLastIndex((message) => message.kind === "file_change"));
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isTurn(messages[index]!)) tryAdd(index);
  }
  for (let index = messages.length - 1; index >= 0; index--) tryAdd(index);
  const omittedItemIds = messages
    .filter((_, index) => !selected.has(index))
    .map((message) => message.itemId);
  const omittedItems = maxOmitted - selected.size;
  return {
    messages: messages.filter((_, index) => selected.has(index)),
    omittedItemIds,
    context: contextFor(
      selected.size,
      omittedItems,
      [...priorOmittedIds, ...omittedItemIds].slice(-MAX_LISTED_OMITTED_ITEMS).map(itemLabel),
    ),
    omittedItems,
  };
}

export function handoffCoverage(input: {
  readonly threadId: string;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const multipleSources = input.items.some((item) => item.threadId !== input.threadId);
  const source = multipleSources ? "<item's source threadId>" : input.threadId;
  return [
    `Provider context handoff. Thread: ${input.threadId}. Covered app runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}.`,
    `Source item range: ${input.items.at(0)?.id ?? "none"} through ${input.items.at(-1)?.id ?? "none"}.`,
    `Recover an omitted item only when the request needs it, with thread_read({threadId:"${source}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Items included below need no read. Run/item IDs identify historical activity; no foreign tool calls are replayed.`,
  ].join("\n");
}

const THINKING_BLOCK_PATTERN =
  /<(\/?)(thinking|thought|antthinking|redacted_thinking)(?=[\s/>]|$)/giu;
const CONSTRAINT_LINE_PATTERN =
  /\b(?:must|never|do\s+not|don't|only|avoid|keep|without|strictly|forbidden|no\s+longer)\b|(?:必须|严禁|不要|禁止|仅允许|不得|避免)/iu;
const DECISION_LINE_PATTERN =
  /\b(?:decided|decision|chose|choosing|switched\s+to|using|root\s+cause|fixed\s+by|because)\b|(?:决定|采用|改用|根因|修复)/iu;

const ORPHAN_TOOL_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "dynamic_tool",
  "command_execution",
  "file_search",
  "web_search",
  "subagent",
]);

const INCOMPLETE_ITEM_STATUSES = new Set<OrchestrationV2TurnItem["status"]>(["pending", "running"]);

function stripCrossAccountReasoningMetadata(text: string): string {
  const tags = new RegExp(THINKING_BLOCK_PATTERN);
  const open: Array<string> = [];
  const kept: Array<string> = [];
  let copied = 0;
  let removed = false;
  for (let match = tags.exec(text); match !== null; match = tags.exec(text)) {
    const name = match[2]!.toLowerCase();
    const closing = match[1] === "/";
    if (closing && open.at(-1) !== name) continue;
    const end = text.indexOf(">", tags.lastIndex);
    if (open.length === 0) {
      kept.push(text.slice(copied, match.index));
      removed = true;
    }
    if (end === -1)
      return kept
        .join("")
        .replace(/\n{3,}/gu, "\n\n")
        .trim();
    if (closing) open.pop();
    else if (text[end - 1] !== "/") open.push(name);
    tags.lastIndex = end + 1;
    copied = tags.lastIndex;
  }
  if (!removed) return text;
  if (open.length === 0) kept.push(text.slice(copied));
  return kept
    .join("")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/**
 * Removes items that cannot safely cross account or provider boundaries:
 * - native reasoning items and inline `<thinking>` / `<thought>` blocks;
 * - orphan incomplete tool calls left pending/running when a turn was interrupted.
 */
export function sanitizeItemsForCrossAccountHandoff(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const sanitized: Array<OrchestrationV2TurnItem> = [];
  for (const item of items) {
    if (item.type === "reasoning") continue;
    if (ORPHAN_TOOL_ITEM_TYPES.has(item.type) && INCOMPLETE_ITEM_STATUSES.has(item.status)) {
      continue;
    }
    if (item.type === "assistant_message") {
      const cleaned = stripCrossAccountReasoningMetadata(item.text);
      if (cleaned.length === 0) continue;
      sanitized.push(cleaned === item.text ? item : { ...item, text: cleaned });
      continue;
    }
    sanitized.push(item);
  }
  return sanitized;
}

function compactCheckpointLine(text: string, maxChars = 180): string {
  const singleLine = sanitizeHandoffText(text).replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  let end = Math.max(0, maxChars - 1);
  const codeUnit = singleLine.charCodeAt(end - 1);
  if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) end -= 1;
  return `${singleLine.slice(0, end)}…`;
}

function dedupeCapped(lines: ReadonlyArray<string>, limit: number): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

const DEFAULT_CHECKPOINT_MAX_BYTES = 2_200;

/**
 * Builds a deterministic 6-section structured handoff checkpoint from event-store turn items:
 * Goal / Constraints / Progress (Done, In Progress, Blocked) / Modified Files / Key Decisions & Errors / Next Steps.
 */
function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis);
  if (maxBytes <= ellipsisBytes) return "";
  const limit = maxBytes - ellipsisBytes;
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch);
    if (bytes + chBytes > limit) break;
    out += ch;
    bytes += chBytes;
  }
  return `${out}${ellipsis}`;
}

export function buildStructuredHandoffCheckpoint(input: {
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly reason?: string | undefined;
  readonly maxBytes?: number | undefined;
}): string {
  const maxBytes = Math.max(0, Math.floor(input.maxBytes ?? DEFAULT_CHECKPOINT_MAX_BYTES));
  if (maxBytes === 0) return "";
  // Always sanitize before extracting checkpoint signals so orphan/reasoning/secret items cannot leak.
  const safeItems = sanitizeItemsForCrossAccountHandoff(input.items);
  const userMessages = safeItems.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      item.type === "user_message" && sanitizeHandoffText(item.text).trim().length > 0,
  );
  const assistantMessages = safeItems.filter(
    (item): item is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
      item.type === "assistant_message" && sanitizeHandoffText(item.text).length > 0,
  );

  // 1. Goal
  const firstUser = userMessages[0];
  const latestUser = userMessages.at(-1);
  const goals = dedupeCapped(
    [
      ...(firstUser ? [compactCheckpointLine(firstUser.text, 200)] : []),
      ...(latestUser && latestUser !== firstUser
        ? [`Latest request: ${compactCheckpointLine(latestUser.text, 180)}`]
        : []),
    ],
    2,
  );

  // 2. Constraints (strip multiline <thinking> and credentials BEFORE splitting lines)
  const constraintCandidates: Array<string> = [];
  for (const msg of userMessages) {
    for (const rawLine of sanitizeHandoffText(msg.text).split(/\r?\n/u)) {
      const cleaned = rawLine.replace(/^[-*•\d.)\s]+/u, "").trim();
      if (cleaned.length >= 8 && CONSTRAINT_LINE_PATTERN.test(cleaned)) {
        constraintCandidates.push(compactCheckpointLine(cleaned, 160));
      }
    }
  }
  const constraints = dedupeCapped(constraintCandidates, 4);

  // 3. Progress (Done, In Progress, Blocked)
  const doneCandidates: Array<string> = [];
  const inProgressCandidates: Array<string> = [];
  const blockedCandidates: Array<string> = [];
  let latestUnfinishedTodoSteps: ReadonlyArray<string> = [];
  for (const item of safeItems) {
    if (item.type === "command_execution") {
      if (item.status === "completed" && item.exitCode === 0) {
        doneCandidates.push(`Ran \`${compactCheckpointLine(item.input, 90)}\` (exit 0)`);
      } else if (INCOMPLETE_ITEM_STATUSES.has(item.status)) {
        inProgressCandidates.push(
          `Interrupted command: \`${compactCheckpointLine(item.input, 90)}\``,
        );
      }
    } else if (item.type === "dynamic_tool" && INCOMPLETE_ITEM_STATUSES.has(item.status)) {
      inProgressCandidates.push(`Interrupted tool call: ${item.toolName ?? "unknown"}`);
    } else if (item.type === "error") {
      blockedCandidates.push(compactCheckpointLine(item.failure.message, 160));
    } else if (item.type === "proposed_plan") {
      doneCandidates.push(`Plan drafted: ${compactCheckpointLine(item.markdown, 140)}`);
    } else if (item.type === "todo_list") {
      const unfinished = item.steps
        .filter((step) => step.status !== "completed")
        .map(
          (step) =>
            `${step.status === "running" ? "In progress" : "Pending"}: ${compactCheckpointLine(step.text, 120)}`,
        );
      latestUnfinishedTodoSteps = unfinished;
    }
  }
  for (const step of latestUnfinishedTodoSteps) {
    inProgressCandidates.push(step);
  }
  const latestCompletedAssistant = assistantMessages.findLast(
    (item) => item.status === "completed",
  );
  if (latestCompletedAssistant) {
    doneCandidates.push(compactCheckpointLine(latestCompletedAssistant.text, 180));
  }
  const latestIncompleteAssistant = assistantMessages.findLast((item) =>
    INCOMPLETE_ITEM_STATUSES.has(item.status),
  );
  if (latestIncompleteAssistant) {
    inProgressCandidates.push(compactCheckpointLine(latestIncompleteAssistant.text, 160));
  }
  if (input.reason) {
    blockedCandidates.push(compactCheckpointLine(input.reason, 160));
  }
  const done = dedupeCapped(doneCandidates.toReversed(), 3);
  const inProgress = dedupeCapped(inProgressCandidates.toReversed(), 3);
  const blocked = dedupeCapped(blockedCandidates.toReversed(), 2);

  // 4. Modified Files
  const modifiedFileCandidates: Array<string> = [];
  for (const item of safeItems.toReversed()) {
    if (item.type === "file_change") {
      if (item.changes && item.changes.length > 0) {
        for (const change of item.changes) modifiedFileCandidates.push(change.path);
      } else if (item.fileName) {
        modifiedFileCandidates.push(item.fileName);
      }
      if (item.diffStr) {
        modifiedFileCandidates.push(...extractFilePaths(item.diffStr, 6));
      }
    } else if (item.type === "checkpoint") {
      for (const file of item.files) {
        if (typeof file.path === "string") modifiedFileCandidates.push(file.path);
      }
    } else if (item.type === "assistant_message" || item.type === "user_message") {
      if (item.text.includes("diff --git ") || item.text.includes("+++ b/")) {
        modifiedFileCandidates.push(...extractFilePaths(item.text, 6));
      }
    }
  }
  const modifiedFiles = dedupeCapped(modifiedFileCandidates, 12);

  // 5. Key Decisions, Refs & Errors
  const decisionCandidates: Array<string> = [];
  const refCandidates: Array<string> = [];
  for (const item of safeItems.toReversed()) {
    if (item.type === "command_execution") {
      const sanitizedCmd = sanitizeHandoffText(`${item.input}\n${item.output ?? ""}`);
      refCandidates.push(...extractGitAndPrRefs(sanitizedCmd, 4));
      if (
        (item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0) ||
        item.outputIndicatesFailure === true
      ) {
        const sanitizedOut = sanitizeHandoffText(item.output ?? "");
        const errorDetail = sanitizedOut ? extractErrorSummaryLines(sanitizedOut, 1)[0] : undefined;
        decisionCandidates.push(
          errorDetail
            ? `Command failed (exit ${item.exitCode ?? "unknown"}): \`${compactCheckpointLine(item.input, 70)}\`: ${errorDetail}`
            : `Command failed (exit ${item.exitCode ?? "unknown"}): \`${compactCheckpointLine(item.input, 90)}\``,
        );
      }
    } else if (item.type === "error") {
      decisionCandidates.push(`Error: ${compactCheckpointLine(item.failure.message, 150)}`);
    } else if (item.type === "assistant_message" || item.type === "user_message") {
      const cleaned = sanitizeHandoffText(item.text);
      refCandidates.push(...extractGitAndPrRefs(cleaned, 4));
      if (item.type === "assistant_message") {
        for (const rawLine of cleaned.split(/\r?\n/u)) {
          const line = rawLine.replace(/^[-*•\d.)\s]+/u, "").trim();
          if (line.length >= 12 && DECISION_LINE_PATTERN.test(line)) {
            decisionCandidates.push(compactCheckpointLine(line, 160));
          }
        }
      }
    }
  }
  const keyRefs = dedupeCapped(refCandidates, 5);
  if (keyRefs.length > 0) {
    decisionCandidates.unshift(`Refs: ${keyRefs.join(", ")}`);
  }
  const decisionsAndErrors = dedupeCapped(decisionCandidates, 5);

  // 6. Next Steps
  const nextSteps = dedupeCapped(
    [
      ...(latestUnfinishedTodoSteps.length > 0
        ? [`Finish open tasks (${latestUnfinishedTodoSteps.slice(0, 2).join("; ")}).`]
        : []),
      ...(inProgress.length > 0 && latestUnfinishedTodoSteps.length === 0
        ? [
            `Resume interrupted work (${inProgress[0]}), verifying state before repeating mutations.`,
          ]
        : []),
      ...(latestUser
        ? [`Continue fulfilling the latest request: ${compactCheckpointLine(latestUser.text, 160)}`]
        : ["Verify current workspace state and continue the active task."]),
    ],
    2,
  );

  const header = "Structured Handoff Checkpoint:";
  const rawSections = [
    {
      prefix: "## Goal: ",
      body: goals.length > 0 ? goals.join(" | ") : "Continue the current thread task.",
      weight: 2.5,
      minBytes: 24,
    },
    {
      prefix: "## Constraints: ",
      body: constraints.length > 0 ? constraints.join("; ") : "None explicitly stated.",
      weight: 1.0,
      minBytes: 12,
    },
    {
      prefix: "## Progress: ",
      body: `Done: ${done.length > 0 ? done.join("; ") : "None recorded yet."} | In Progress: ${inProgress.length > 0 ? inProgress.join("; ") : "Active task."} | Blocked: ${blocked.length > 0 ? blocked.join("; ") : "None."}`,
      weight: 2.0,
      minBytes: 16,
    },
    {
      prefix: "## Modified Files: ",
      body: modifiedFiles.length > 0 ? modifiedFiles.join(", ") : "None recorded.",
      weight: 1.5,
      minBytes: 12,
    },
    {
      prefix: "## Key Decisions & Errors: ",
      body: decisionsAndErrors.length > 0 ? decisionsAndErrors.join("; ") : "None recorded.",
      weight: 1.5,
      minBytes: 12,
    },
    {
      prefix: "## Next Steps: ",
      body: nextSteps.join(" "),
      weight: 2.5,
      minBytes: 24,
    },
  ] as const;

  const fullRendered = sanitizeHandoffText(
    [header, ...rawSections.map((s) => `${s.prefix}${s.body}`)].join("\n"),
  );
  if (Buffer.byteLength(fullRendered) <= maxBytes) {
    return fullRendered;
  }

  // Reserve exact UTF-8 bytes for header, all 6 section prefixes, and newline separators first
  // so no heading or Next Steps section is ever cut off even under tight multi-byte UTF-8 budgets.
  const framingBytes =
    Buffer.byteLength(header) +
    rawSections.reduce((sum, s) => sum + 1 + Buffer.byteLength(s.prefix), 0);
  const bodyBudget = Math.max(0, maxBytes - framingBytes);
  const bodySizes = rawSections.map((s) => Buffer.byteLength(s.body));
  const allocations = rawSections.map(() => 0);

  // First guarantee floor bytes (prioritizing Goal and Next Steps).
  let remaining = bodyBudget;
  for (const idx of [0, 5, 2, 3, 4, 1] as const) {
    const floor = Math.min(bodySizes[idx]!, rawSections[idx]!.minBytes, remaining);
    allocations[idx] = floor;
    remaining -= floor;
  }
  // Distribute remaining bytes across sections that still need room, proportional to weight.
  for (let round = 0; round < 3 && remaining > 0; round += 1) {
    let totalWeight = 0;
    for (let i = 0; i < rawSections.length; i += 1) {
      if (allocations[i]! < bodySizes[i]!) totalWeight += rawSections[i]!.weight;
    }
    if (totalWeight <= 0) break;
    let distributed = 0;
    for (let i = 0; i < rawSections.length; i += 1) {
      const need = bodySizes[i]! - allocations[i]!;
      if (need <= 0) continue;
      const share = Math.min(need, Math.floor((remaining * rawSections[i]!.weight) / totalWeight));
      allocations[i] = allocations[i]! + share;
      distributed += share;
    }
    if (distributed === 0) break;
    remaining -= distributed;
  }

  const rendered = sanitizeHandoffText(
    [
      header,
      ...rawSections.map(
        (s, idx) => `${s.prefix}${truncateUtf8ToBytes(s.body, allocations[idx]!)}`,
      ),
    ].join("\n"),
  );
  // Strictly honor any positive maxBytes even when framing alone exceeds an ultra-tight budget.
  return Buffer.byteLength(rendered) <= maxBytes
    ? rendered
    : truncateUtf8ToBytes(rendered, maxBytes);
}

export function buildQuotaContinuationPrompt(input: {
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly reason?: string | undefined;
  readonly maxBytes?: number | undefined;
}): string {
  const checkpoint = buildStructuredHandoffCheckpoint({
    items: input.items,
    reason: input.reason,
    maxBytes: input.maxBytes ?? 2_000,
  });
  return `Resume the task from this structured handoff checkpoint. Verify workspace state before repeating any state-changing command.\n\n${checkpoint}`;
}
