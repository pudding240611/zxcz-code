import {
  GoogleAccountVerificationUrl,
  type NodeId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";

import * as IdAllocator from "./IdAllocator.ts";
import type { ProviderAdapterFailureReason } from "./ProviderAdapter.ts";
import * as Schema from "effect/Schema";

export class ContextHandoffBudgetError extends Schema.TaggedError<ContextHandoffBudgetError>()(
  "ContextHandoffBudgetError",
  {},
) {
  override get message() {
    return "The request leaves too little context for a provider handoff. Shorten the request or use a larger-context model; the current request has not been truncated.";
  }
}

export class ContextHandoffBackgroundWorkError extends Schema.TaggedError<ContextHandoffBackgroundWorkError>()(
  "ContextHandoffBackgroundWorkError",
  {},
) {
  override get message() {
    return "The target provider still has background work running. Wait for it to finish or stop it before retrying the handoff.";
  }
}

export const MAX_PROVIDER_FAILURE_MESSAGE_LENGTH = 4_096;
const MAX_PROVIDER_FAILURE_CODE_LENGTH = 128;

const DEFAULT_PROVIDER_FAILURE_MESSAGE = "Provider turn failed.";

// Gateways answer an oversized body with a 413 page; resending the same history fails identically.
const REQUEST_TOO_LARGE_STATUS = /^\s*(?:(?:API Error|Error|HTTP|status)(?:\s*:)?\s*)?413\b/iu;
const REQUEST_TOO_LARGE_REASON = /\b(?:Request Entity|Payload|Content) Too Large\b/u;
const REQUEST_TOO_LARGE_MESSAGE =
  "This thread's request is too large for the provider (HTTP 413), so retrying fails the same way. Start a fresh session with /clear, or continue in a new thread.";

const PROVIDER_FAILURE_CATEGORIES: Partial<
  Record<string, { readonly summary: string; readonly guidance: string }>
> = {
  ProviderAdapterTurnStartError: {
    summary: "The provider could not start this turn",
    guidance: "Retry the turn; if it keeps failing, check the provider setup and server logs.",
  },
  ProviderAdapterEventStreamError: {
    summary: "The provider event stream closed unexpectedly",
    guidance: "Retry the turn; if it keeps failing, check the provider and server logs.",
  },
  ProviderAdapterOpenSessionError: {
    summary: "The provider session could not be opened",
    guidance: "Check that the provider is installed and signed in, then retry the turn.",
  },
  ProviderAdapterResumeThreadError: {
    summary: "The provider conversation could not be resumed",
    guidance: "Retry the turn; if it keeps failing, check the provider and server logs.",
  },
};

// macOS privacy protection (TCC) refuses a CLI the project folder with EPERM.
const PERMISSION_DENIED_OUTPUT = /\bEPERM\b|Operation not permitted/u;

/**
 * What to do after a provider CLI exits on its own. Only recognises the
 * output; the output itself stays out of the message. `reason` is what the CLI
 * said through its protocol, if anything.
 */
export function providerProcessExitGuidance(output: unknown, reason?: string): string {
  return typeof output === "string" && PERMISSION_DENIED_OUTPUT.test(output)
    ? "It was denied access to a file or folder (EPERM). On macOS, allow zxcz Code under System Settings > Privacy & Security > Files and Folders, or move the project out of Desktop, Documents, or Downloads, then retry the turn."
    : (reason ?? "Check the server logs for the provider's output, then retry the turn.");
}

// codex_protocol::protocol::validate_thread_goal_objective
const CODEX_GOAL_VALIDATION_MESSAGE =
  /^goal objective must (?:not be empty|be at most \d{1,6} characters)$/u;

// OpenCode's /goal command rejecting an objective longer than it accepts.
const OPENCODE_GOAL_LENGTH_REJECTION =
  /^A goal objective is limited to \d{1,6} characters \(got \d{1,9}\)\.$/u;

// codex_config::ConstraintError::InvalidValue for a managed requirements.toml or cloud policy.
const CODEX_ACCESS_REQUIREMENT_REJECTION =
  /invalid value for `(approval_policy|sandbox_mode)`: `([A-Za-z]{1,32})` is not in the allowed set /u;

// ACP has no error code for an agent that refuses client MCP servers, only its wording:
// "mcpServers declarations are not supported", "does not support per-session MCP servers".
const ACP_MCP_SERVERS_REFUSAL =
  /\bmcp ?servers(?: \w+){0,3} (?:is|are) not supported\b|\bnot support(?: [\w-]+){0,3} mcp ?servers\b/iu;

// Transport-specific rejections ("does not support HTTP MCP servers", "SSE MCP servers are not supported")
// mean a particular server transport failed, not that the agent refuses client MCP servers altogether.
const ACP_MCP_TRANSPORT_MODIFIER =
  /(?:\b(?:https?|sse|stdio|remote|local|streamable[- ]?http|web ?sockets?|ws)(?:\/(?:https?|sse|stdio|remote|local|streamable[- ]?http|web ?sockets?|ws))*\s+mcp ?servers?\b|\bmcp ?servers?\s+(?:over|via|using)\s+(?:https?|sse|stdio|remote|local|streamable[- ]?http|web ?sockets?|ws)\b)/iu;

function isAcpMcpServersRefusal(text: string): boolean {
  return ACP_MCP_SERVERS_REFUSAL.test(text) && !ACP_MCP_TRANSPORT_MODIFIER.test(text);
}

const PROVIDER_FAILURE_REASONS: Record<ProviderAdapterFailureReason, string> = {
  previous_turn_active: "the previous turn is still running",
  attachment_unreadable: "an attachment could not be read",
};

/**
 * Walks a cause chain for curated text without reading arbitrary provider
 * defect text. `known` is the message of a domain error T3 raised itself;
 * `category` is the generic message of the innermost provider wrapper seen.
 */
function curatedCauseMessages(cause: unknown): {
  readonly known: string | undefined;
  readonly category: string | undefined;
} {
  const seen = new Set<unknown>();
  let category: (typeof PROVIDER_FAILURE_CATEGORIES)[string];
  let reason: string | undefined;
  const categoryMessage = () => {
    if (category === undefined) return undefined;
    return reason
      ? `${category.summary}: ${reason}. ${category.guidance}`
      : `${category.summary}. ${category.guidance}`;
  };
  for (let depth = 0; depth < 16 && cause != null && !seen.has(cause); depth++) {
    seen.add(cause);
    try {
      if (Cause.isCause(cause)) {
        cause = Cause.squash(cause);
        continue;
      }
      if (typeof cause !== "object") break;
      const tag = (cause as Record<string, unknown>)._tag;
      switch (tag) {
        case "ContextHandoffBudgetError":
          return { known: new ContextHandoffBudgetError().message, category: categoryMessage() };
        case "ContextHandoffBackgroundWorkError":
          return {
            known: new ContextHandoffBackgroundWorkError().message,
            category: categoryMessage(),
          };
        case "AcpModelSelectionError":
        case "ClaudeBackgroundWorkBlocksQueryReplacementError":
        case "ClaudeAppendSystemPromptFileError":
        case "ClaudeAppendSystemPromptMissingValueError":
        case "ClaudeSettingsLaunchArgError":
        case "ClaudeMcpRegistrationTimeoutError":
        case "ClaudeCodeRootRefusalError":
        case "ClaudeCodeStartupExitError":
        case "ClaudeConversationNotFoundError":
        case "CursorModelUnavailableError":
        case "CodexGoalObjectiveTooLongError":
        case "CodexAppServerUnresponsiveError":
        case "CodexAppServerRetiredError":
        case "ProviderSetupError":
        case "ProviderAdapterThreadInUseError":
        case "ProviderCompactionUnsupportedError":
          return { known: stringField(cause, "message"), category: categoryMessage() };
        case "CodexAppServerRequestError": {
          // Only Codex's fixed-shape goal validation and managed-requirements
          // text is actionable and safe to show; other request error text stays hidden.
          const rejection = stringField(cause, "message");
          if (
            (cause as Record<string, unknown>).method === "thread/goal/set" &&
            rejection !== undefined &&
            CODEX_GOAL_VALIDATION_MESSAGE.test(rejection)
          ) {
            return { known: `Codex rejected the goal: ${rejection}.`, category: categoryMessage() };
          }
          const access =
            rejection === undefined ? null : CODEX_ACCESS_REQUIREMENT_REJECTION.exec(rejection);
          if (access !== null) {
            return {
              known: `Codex's managed requirements do not allow \`${access[1]}\` \`${access[2]}\`, which this thread's access mode uses. Switch the thread to an access mode the policy allows.`,
              category: categoryMessage(),
            };
          }
          break;
        }
        case "CommandExecutionError": {
          // Only OpenCode's fixed-shape goal text is shown; other command output stays hidden.
          const rejection = stringField(cause, "message");
          if ((cause as Record<string, unknown>).command !== "goal" || rejection === undefined) {
            break;
          }
          if (OPENCODE_GOAL_LENGTH_REJECTION.test(rejection)) {
            return {
              known: `OpenCode rejected the goal: ${rejection} Shorten it and send /goal again.`,
              category: categoryMessage(),
            };
          }
          if (rejection === "No paused goal to resume.") {
            return { known: "OpenCode has no paused goal to resume.", category: categoryMessage() };
          }
          break;
        }
        case "AcpProcessExitedError":
        case "CodexAppServerProcessExitedError": {
          const exit = `provider process exited${processExitStatus(cause)}`;
          const stage = category === undefined ? `The ${exit}` : `${category.summary}: the ${exit}`;
          const guidance = providerProcessExitGuidance((cause as Record<string, unknown>).stderr);
          return {
            known: `${stage}. ${guidance}`,
            category: categoryMessage(),
          };
        }
        // ACP reserves -32000 for auth_required; the agent's own text is not shown.
        case "AcpRequestError": {
          const request = cause as Record<string, unknown>;
          if (
            (request.code === -32602 || request.code === -32603) &&
            (request.method === "session/new" ||
              request.method === "session/load" ||
              request.method === "session/resume" ||
              request.method === "session/fork")
          ) {
            // The server name and diagnostic can contain private configuration.
            // Recognize the failure without echoing either into the thread.
            const details = stringField(request.data, "details");
            if (request.code === -32603 && details && /^MCP .+ initialize failed:/u.test(details)) {
              return {
                known:
                  "The agent could not initialize an MCP server. Check the agent's MCP server settings and reconnect.",
                category: categoryMessage(),
              };
            }
            if (
              [stringField(cause, "errorMessage"), details].some(
                (text) => text !== undefined && isAcpMcpServersRefusal(text),
              )
            ) {
              return {
                known:
                  "This agent does not accept the MCP servers zxcz Code sends, so zxcz Code cannot open a session with it. The agent has to add support for them.",
                category: categoryMessage(),
              };
            }
          }
          if (request.code !== -32000) break;
          return {
            known:
              "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then retry the turn.",
            category: categoryMessage(),
          };
        }
        case "ContextHandoffDeliveryUncertainError":
          return {
            known:
              "zxcz Code could not confirm whether conversation history reached the provider. Retry the turn to recover the session.",
            category: categoryMessage(),
          };
        case "ProviderAdapterProtocolError": {
          const typedReason = (cause as Record<string, unknown>).reason;
          if (
            category !== undefined &&
            typeof typedReason === "string" &&
            Object.hasOwn(PROVIDER_FAILURE_REASONS, typedReason)
          ) {
            reason ??= PROVIDER_FAILURE_REASONS[typedReason as ProviderAdapterFailureReason];
          }
          break;
        }
      }
      if (typeof tag === "string" && Object.hasOwn(PROVIDER_FAILURE_CATEGORIES, tag)) {
        category = PROVIDER_FAILURE_CATEGORIES[tag];
        reason = undefined;
      }
      cause = (cause as Record<string, unknown>).cause;
    } catch {
      break;
    }
  }
  return { known: undefined, category: categoryMessage() };
}

// Only the structured status; stderr and the spawner cause can carry provider output.
function processExitStatus(exited: object): string {
  const { signal, code } = exited as Record<string, unknown>;
  if (typeof signal === "string" && /^SIG[A-Z0-9]{1,16}$/u.test(signal)) {
    return ` after signal ${signal}`;
  }
  return typeof code === "number" && Number.isSafeInteger(code) ? ` with code ${code}` : "";
}

/**
 * The curated message of a domain error in a failure's cause chain, if any.
 * Callers that pass their own `message` to `makeProviderFailure` check it
 * first, so a known reason is not hidden behind a wrapper's text.
 */
export function knownProviderFailureMessage(cause: unknown): string | undefined {
  return curatedCauseMessages(cause).known;
}

function stringField(
  value: unknown,
  key: "message" | "errorMessage" | "code" | "details",
): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const candidate = (value as Record<string, unknown>)[key];
    return typeof candidate === "string" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function redactUrl(match: string): string {
  const trailing = /[),.;!?]+$/u.exec(match)?.[0] ?? "";
  const candidate = trailing.length === 0 ? match : match.slice(0, -trailing.length);
  try {
    const url = new URL(candidate);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return `${url.toString()}${trailing}`;
  } catch {
    return "[REDACTED_URL]";
  }
}

function replaceUnsafeControlCharacters(value: string): string {
  const sanitized: Array<string> = [];
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    sanitized.push(
      codePoint <= 0x08 ||
        (codePoint >= 0x0b && codePoint <= 0x0c) ||
        (codePoint >= 0x0e && codePoint <= 0x1f) ||
        codePoint === 0x7f
        ? " "
        : character,
    );
  }
  return sanitized.join("");
}

function redactProviderFailureText(value: string): string {
  return replaceUnsafeControlCharacters(value)
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, redactUrl)
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/giu, "$1 [REDACTED]")
    .replace(
      /(["'][\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)["']\s*:\s*["'])[^"']*(["'])/giu,
      "$1[REDACTED]$2",
    )
    .replace(
      /((?<![\w-])[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1[REDACTED]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/gu, "[REDACTED]")
    .trim();
}

function boundedText(value: string, maxLength: number): string {
  const redacted = redactProviderFailureText(value);
  if (redacted.length <= maxLength) return redacted;
  let end = Math.max(0, maxLength - 1);
  const finalCodeUnit = redacted.charCodeAt(end - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return `${redacted.slice(0, end)}…`;
}

const decodeVerificationUrl = Schema.decodeUnknownOption(GoogleAccountVerificationUrl);

export function makeProviderFailure(input: {
  readonly cause?: unknown;
  readonly message?: string | undefined;
  /** Names the CLI that wrote `message`, so its words don't read as zxcz Code's. */
  readonly quotedFrom?: string | undefined;
  readonly code?: string | null | undefined;
  readonly class?: OrchestrationV2ProviderFailureClass;
  readonly retryable?: boolean | null;
  readonly resetAt?: string | null;
  readonly verificationUrl?: unknown;
}): OrchestrationV2ProviderFailure {
  const curated = curatedCauseMessages(input.cause);
  const requestTooLarge =
    input.message !== undefined &&
    (REQUEST_TOO_LARGE_STATUS.test(input.message) || REQUEST_TOO_LARGE_REASON.test(input.message));
  const quoted =
    input.quotedFrom !== undefined && input.message?.trim()
      ? `${input.quotedFrom}: ${input.message.trim()}`
      : input.message;
  const rawMessage = requestTooLarge
    ? REQUEST_TOO_LARGE_MESSAGE
    : (quoted ?? curated.known ?? curated.category ?? DEFAULT_PROVIDER_FAILURE_MESSAGE);
  const message = boundedText(rawMessage, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
  const rawCode = input.code ?? stringField(input.cause, "code") ?? null;
  const code =
    rawCode === null ? null : boundedText(rawCode, MAX_PROVIDER_FAILURE_CODE_LENGTH) || null;
  const verificationUrl = Option.getOrUndefined(decodeVerificationUrl(input.verificationUrl));

  return {
    class: input.class ?? "unknown",
    message: message || DEFAULT_PROVIDER_FAILURE_MESSAGE,
    code,
    retryable: requestTooLarge ? false : (input.retryable ?? null),
    ...(input.class === "usage_limit" &&
    input.resetAt != null &&
    Number.isFinite(Date.parse(input.resetAt))
      ? { resetAt: DateTime.formatIso(DateTime.makeUnsafe(input.resetAt)) }
      : {}),
    ...(verificationUrl === undefined ? {} : { verificationUrl }),
  };
}

export function makeProviderFailureTurnItem(input: {
  // Defaults to the turn's single failure row.
  readonly id?: TurnItemId;
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry?: OrchestrationV2ProviderRetry;
  readonly retryStartedAt?: DateTime.Utc;
  readonly occurredAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  return {
    id:
      input.id ??
      IdAllocator.derive.turnItemFromProviderItem({
        driver: input.driver,
        nativeItemId: `terminal-failure:${input.providerTurnId}`,
      }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: "failed",
    title: input.failure.class === "usage_limit" ? "Usage limit reached" : "Provider error",
    startedAt: input.retryStartedAt ?? input.occurredAt,
    completedAt: input.occurredAt,
    updatedAt: input.occurredAt,
    type: "error",
    failure: input.failure,
    ...(input.retry === undefined ? {} : { retry: input.retry }),
  };
}

/**
 * Longest a provider retry may run before the adapter fails the turn. Codex counts
 * the whole retry window; Claude counts silence since the latest attempt, since a
 * hung request can take minutes per attempt and its CLI bounds quick failures.
 */
export const PROVIDER_RETRY_BUDGET_MS = 10 * 60 * 1000;

export function makeProviderRetryTurnItem(input: {
  readonly id?: TurnItemId;
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly nodeId: NodeId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemOrdinal: number;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly status: Extract<
    OrchestrationV2TurnItem["status"],
    "running" | "completed" | "failed" | "interrupted" | "cancelled"
  >;
  readonly startedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  const completed = input.status !== "running";
  let title = "Provider retry";
  if (input.status === "completed") {
    title = "Provider recovered";
  } else if (input.status === "failed") {
    title = input.failure.class === "usage_limit" ? "Usage limit reached" : "Provider error";
  } else if (input.status === "interrupted" || input.status === "cancelled") {
    title = "Provider retry stopped";
  }
  return {
    id:
      input.id ??
      IdAllocator.derive.turnItemFromProviderItem({
        driver: input.driver,
        nativeItemId: `terminal-failure:${input.providerTurnId}`,
      }),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.itemOrdinal,
    status: input.status,
    title,
    startedAt: input.startedAt,
    completedAt: completed ? input.updatedAt : null,
    updatedAt: input.updatedAt,
    type: "error",
    failure: input.failure,
    retry: input.retry,
  };
}

const BURST_RATE_LIMIT_MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_BURST_RATE_LIMIT_DELAY_MS = 5_000;

export type ProviderRoutingFailureClassification =
  | {
      readonly kind: "burst_rate_limit";
      readonly retryAfterMs: number;
      readonly preserveSameAccount: true;
    }
  | {
      readonly kind: "auth_revoked";
      readonly coversAllModels: true;
    }
  | {
      readonly kind: "hard_quota_limit";
      readonly resetAt: string | null;
      readonly accountWide: boolean;
    }
  | {
      readonly kind: "transient_server_error";
      readonly retryable: true;
    }
  | {
      readonly kind: "non_routable";
    };

const HARD_PERIODIC_WINDOW_PATTERN =
  /\b(?:5[- ]?h(?:our)?|five[- _]hour|7[- ]?d(?:ay)?|seven[- _]day|weekly|monthly|daily\s+(?:usage\s+)?(?:limit|quota)|plan\s+(?:limit|quota)|out\s+of\s+(?:credits|quota)|insufficient[_ ](?:balance|funds|quota|credit)|billing[_ ]hard[_ ]limit|credit\s+balance)\b/iu;

const HARD_QUOTA_WINDOW_PATTERN =
  /\b(?:5[- ]?h(?:our)?|five[- _]hour|7[- ]?d(?:ay)?|seven[- _]day|weekly|monthly|daily\s+(?:usage\s+)?(?:limit|quota)|usage\s+limit|quota\s+(?:exhausted|exceeded|limit)|plan\s+(?:limit|quota)|out\s+of\s+(?:credits|quota)|insufficient[_ ](?:balance|funds|quota|credit)|billing[_ ]hard[_ ]limit|credit\s+balance)\b/iu;

const BURST_RATE_LIMIT_PATTERN =
  /\b(?:429|too\s+many\s+requests|rate[_ -]?limit(?:ed|_exceeded)?|resource[_ ]exhausted|tokens?\s+per\s+min(?:ute)?|requests?\s+per\s+min(?:ute)?|\btpm\b|\brpm\b|burst\s+limit|concurrency\s+limit)\b/iu;

const AUTH_REVOKED_PATTERN =
  /\b(?:401\b|unauthorized|invalid[_ ]grant|token\s+(?:expired|revoked)|authentication\s+(?:expired|revoked|failed)|re-?authenticate|invalid[_ ]api[_ ]key|api[_ ]key\s+(?:revoked|expired|invalid)|account\s+(?:suspended|disabled|banned)|oauth\s+error)\b/iu;

const AUTH_FORBIDDEN_CREDENTIAL_PATTERN =
  /\b403\b.*(?:forbidden|revoked|suspended|disabled|account|credential|auth|token|permission|access\s+denied)/iu;

const TRANSIENT_SERVER_ERROR_PATTERN =
  /\b(?:500|502|503|504|529)\b|\b(?:overloaded|service\s+unavailable|bad\s+gateway|gateway\s+timeout|internal\s+server\s+error|upstream\s+(?:timeout|error|unavailable)|etimedout|econnreset|econnrefused|socket\s+hang\s+up|stream\s+closed\s+unexpectedly|timed?\s*out)\b/iu;

const RETRY_AFTER_DURATION_PATTERN =
  /\b(?:retry[- ]?after|try\s+again\s+in|wait(?:\s+for)?|reset(?:s)?\s+in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?)?\b/iu;

function parseRetryAfterMs(
  failure: Pick<OrchestrationV2ProviderFailure, "message" | "resetAt">,
  nowMs?: number | undefined,
): number | null {
  if (failure.resetAt != null && nowMs !== undefined) {
    const resetMs = Date.parse(failure.resetAt);
    if (Number.isFinite(resetMs)) {
      const delta = resetMs - nowMs;
      if (delta > 0) return Math.round(delta);
    }
  }
  const match = RETRY_AFTER_DURATION_PATTERN.exec(failure.message);
  if (!match?.[1]) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = (match[2] ?? "s").toLowerCase();
  if (unit.startsWith("ms") || unit.startsWith("milli")) {
    return Math.round(amount);
  }
  if (unit === "m" || unit.startsWith("min")) {
    return Math.round(amount * 60_000);
  }
  return Math.round(amount * 1_000);
}

/** Classifies provider failures into burst-429, hard-quota, auth-revoked, transient-5xx, or non-routable. */
export function classifyProviderFailureForRouting(
  failure: Pick<
    OrchestrationV2ProviderFailure,
    "class" | "code" | "message" | "retryable" | "resetAt"
  >,
  options?: {
    readonly nowMs?: number | undefined;
    readonly isBalanceRelay?: boolean | undefined;
    readonly retryAfterMs?: number | undefined;
  },
): ProviderRoutingFailureClassification {
  const nowMs = options?.nowMs;
  const combined = `${failure.code ?? ""} ${failure.message}`;
  const isPeriodicHardWindow = HARD_PERIODIC_WINDOW_PATTERN.test(combined);
  const isHardWindow = HARD_QUOTA_WINDOW_PATTERN.test(combined);
  const retryAfterMs =
    options?.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)
      ? Math.round(options.retryAfterMs)
      : parseRetryAfterMs(failure, nowMs);

  // Explicit 413 payload-too-large or validation errors are never routable.
  if (
    failure.class === "validation_error" ||
    REQUEST_TOO_LARGE_STATUS.test(failure.message) ||
    REQUEST_TOO_LARGE_REASON.test(failure.message)
  ) {
    return { kind: "non_routable" };
  }

  // Burst 429: explicit short Retry-After / resetAt (<= 60s) without a 5h/7d/daily/billing window
  // stays on the same account to preserve Prompt Cache, even on generic RESOURCE_EXHAUSTED / usage_limit.
  if (
    !isPeriodicHardWindow &&
    retryAfterMs !== null &&
    retryAfterMs > 0 &&
    retryAfterMs <= BURST_RATE_LIMIT_MAX_RETRY_AFTER_MS &&
    (failure.class === "usage_limit" || BURST_RATE_LIMIT_PATTERN.test(combined))
  ) {
    return {
      kind: "burst_rate_limit",
      retryAfterMs: Math.max(1_000, retryAfterMs),
      preserveSameAccount: true,
    };
  }

  // Burst 429 without explicit retryAfterMs (e.g. RPM/TPM burst on non-usage_limit error).
  if (!isHardWindow && BURST_RATE_LIMIT_PATTERN.test(combined)) {
    if (retryAfterMs !== null) {
      return {
        kind: "hard_quota_limit",
        resetAt: failure.resetAt ?? null,
        accountWide: false,
      };
    }
    if (failure.class !== "usage_limit") {
      return {
        kind: "burst_rate_limit",
        retryAfterMs: DEFAULT_BURST_RATE_LIMIT_DELAY_MS,
        preserveSameAccount: true,
      };
    }
  }

  // Hard 5h/7d usage limit or exhausted balance relay.
  if (
    failure.class === "usage_limit" ||
    (options?.isBalanceRelay === true &&
      (/\b402\b|insufficient[_ ](?:balance|funds|quota|credit)/iu.test(combined) || isHardWindow))
  ) {
    return {
      kind: "hard_quota_limit",
      resetAt: failure.resetAt ?? null,
      accountWide: options?.isBalanceRelay === true && failure.class !== "usage_limit",
    };
  }

  // Revoked or expired credentials cover all models on the account.
  if (AUTH_REVOKED_PATTERN.test(combined) || AUTH_FORBIDDEN_CREDENTIAL_PATTERN.test(combined)) {
    return { kind: "auth_revoked", coversAllModels: true };
  }

  // Transient 5xx / 529 / timeouts feed the half-open circuit breaker.
  if (
    failure.class === "transport_error" ||
    TRANSIENT_SERVER_ERROR_PATTERN.test(combined) ||
    failure.retryable === true
  ) {
    return { kind: "transient_server_error", retryable: true };
  }

  return { kind: "non_routable" };
}
