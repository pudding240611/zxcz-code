import type * as Schema from "effect/Schema";
import { isObject as isRecord } from "effect/Predicate";

const MAX_TRACKED_TERMINAL_JOBS = 200;
const WEBCODEX_JOB_ID_PATTERN = /^wc_job_[A-Za-z0-9_-]+$/;
const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "failed",
  "stopped",
  "cancelled",
  "canceled",
  "timed_out",
  "timeout",
  "exited",
  "error",
]);
export const CODE_CONTENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read_files",
  "read_file",
  "get_file",
  "read_file_outline",
  "read_symbol",
  "search_project_texts",
  "review_changes",
]);

const PLACEHOLDER_CONTENT_TEXT =
  /^(?:(?:webcodex|\[redacted-[a-z-]+(?:-\d+)?\]) tool completed(?:\s+successfully)?\.?|ok|success|done\.?)$/i;

const LARGE_BINARY_FIELD_KEYS = new Set([
  "data",
  "blob",
  "screenshot",
  "image",
  "image_base64",
  "png_base64",
  "jpeg_base64",
]);

const compactStructuredForTextSummary = (value: unknown, depth = 0): unknown => {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => compactStructuredForTextSummary(item, depth + 1));
  }
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (
      typeof child === "string" &&
      child.length > 4096 &&
      LARGE_BINARY_FIELD_KEYS.has(key.toLowerCase())
    ) {
      next[key] = `[binary omitted: ${child.length} chars]`;
      continue;
    }
    next[key] = compactStructuredForTextSummary(child, depth + 1);
  }
  return next;
};

const isRedundantStructuredTextBlock = (
  text: string,
  structured: unknown,
  serializedStructured: string,
): boolean => {
  const trimmed = text.trim();
  if (trimmed.length === 0 || PLACEHOLDER_CONTENT_TEXT.test(trimmed)) return true;
  if (trimmed === serializedStructured) return true;
  if (!isRecord(structured)) return false;

  // Avoid duplicating WebCodex JSON summaries ONLY when every key in the parsed JSON block
  // matches an identical value already present in structuredContent (or structuredContent.output).
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const entries = Object.entries(parsed);
        const structuredOut = isRecord(structured.output) ? structured.output : undefined;
        const isSubsetOf = (target: Record<string, unknown> | undefined): boolean =>
          target !== undefined &&
          entries.length > 0 &&
          entries.every(
            ([k, v]) => Object.hasOwn(target, k) && JSON.stringify(target[k]) === JSON.stringify(v),
          );
        if (isSubsetOf(structured) || isSubsetOf(structuredOut)) {
          return true;
        }
      }
    } catch {
      // Fall through to substring checks for non-JSON text blocks.
    }
  }

  const errorText = typeof structured.error === "string" ? structured.error.trim() : "";
  if (errorText.length > 0 && trimmed === errorText) {
    return true;
  }
  const outputObj = isRecord(structured.output) ? structured.output : undefined;
  const stdoutTail = typeof outputObj?.stdout_tail === "string" ? outputObj.stdout_tail.trim() : "";
  const stderrTail = typeof outputObj?.stderr_tail === "string" ? outputObj.stderr_tail.trim() : "";
  if (stdoutTail.length > 0 && trimmed === stdoutTail) {
    return true;
  }
  if (stderrTail.length > 0 && trimmed === stderrTail) {
    return true;
  }
  // WebCodex formats non-zero command failures as `<error>\n\nstderr_tail:\n<stderr_tail>`
  // (and/or `stdout_tail:\n<stdout_tail>`). Drop the summary ONLY when every section matches its
  // exact corresponding structured field, preserving stream attribution and repeated lines.
  const normalizeBlock = (value: string): string => value.replace(/\r\n/g, "\n").trim();
  const normError = normalizeBlock(errorText);
  const normStdout = normalizeBlock(stdoutTail);
  const normStderr = normalizeBlock(stderrTail);
  if (normError.length > 0 || normStdout.length > 0 || normStderr.length > 0) {
    const headerPattern = /^(stdout_tail|stderr_tail|stdout|stderr|error):$/i;
    const rawLines = normalizeBlock(trimmed).split("\n");
    const sections: Array<{ readonly kind: string; readonly lines: Array<string> }> = [];
    let currentKind = "preamble";
    let currentLines: Array<string> = [];
    let sawSectionHeader = false;
    for (const line of rawLines) {
      const headerMatch = headerPattern.exec(line.trim());
      if (headerMatch?.[1] !== undefined) {
        if (currentKind !== "preamble" || currentLines.some((entry) => entry.trim().length > 0)) {
          sections.push({ kind: currentKind, lines: currentLines });
        }
        sawSectionHeader = true;
        currentKind = headerMatch[1].toLowerCase();
        currentLines = [];
      } else {
        currentLines.push(line);
      }
    }
    if (currentKind !== "preamble" || currentLines.some((entry) => entry.trim().length > 0)) {
      sections.push({ kind: currentKind, lines: currentLines });
    }
    if (sawSectionHeader && sections.length > 0) {
      const seenSlots = new Set<"error" | "stdout" | "stderr">();
      const matchesUniqueSlot = (kind: string, body: string): boolean => {
        if (kind === "preamble" || kind === "error") {
          if (seenSlots.has("error") || normError.length === 0 || body !== normError) return false;
          seenSlots.add("error");
          return true;
        }
        if (kind === "stdout_tail" || kind === "stdout") {
          if (seenSlots.has("stdout") || normStdout.length === 0 || body !== normStdout) {
            return false;
          }
          seenSlots.add("stdout");
          return true;
        }
        if (kind === "stderr_tail" || kind === "stderr") {
          if (seenSlots.has("stderr") || normStderr.length === 0 || body !== normStderr) {
            return false;
          }
          seenSlots.add("stderr");
          return true;
        }
        return false;
      };
      if (
        sections.every((section) =>
          matchesUniqueSlot(section.kind, section.lines.join("\n").trim()),
        )
      ) {
        return true;
      }
    }
  }
  return false;
};

/**
 * WebCodex MCP returns the real tool payload in `result.structuredContent` and puts only a
 * placeholder string in `result.content[0].text`. Clients that only read `content[]` (such as
 * Antigravity/ACP) otherwise see nothing. Materialize redacted `structuredContent` into `content[]`
 * while preserving `structuredContent` for hosts that support it natively.
 */
export const ensureTextContentForStructuredResult = (payload: Schema.Json): Schema.Json => {
  if (!isRecord(payload) || !isRecord(payload.result)) return payload;
  const result = payload.result;
  const structured = result.structuredContent;
  if (structured === undefined || structured === null) return payload;

  const serializedStructured = JSON.stringify(compactStructuredForTextSummary(structured));
  const existingContent = Array.isArray(result.content) ? result.content : [];

  const textBlocks = existingContent.filter(
    (entry): entry is Record<string, unknown> & { readonly text: string } =>
      isRecord(entry) && entry.type === "text" && typeof entry.text === "string",
  );
  const alreadyContainsStructured = textBlocks.some(
    (block) => block.text.trim() === serializedStructured,
  );
  if (alreadyContainsStructured) {
    const deduped = (existingContent as Schema.Json[]).filter(
      (entry) =>
        !(
          isRecord(entry) &&
          entry.type === "text" &&
          typeof entry.text === "string" &&
          entry.text.trim() !== serializedStructured &&
          isRedundantStructuredTextBlock(entry.text, structured, serializedStructured)
        ),
    );
    if (deduped.length === existingContent.length) return payload;
    return {
      ...(payload as Record<string, Schema.Json>),
      result: {
        ...(result as Record<string, Schema.Json>),
        content: deduped,
      },
    };
  }

  const nonRedundantBlocks = (existingContent as Schema.Json[]).filter(
    (entry) =>
      !(
        isRecord(entry) &&
        entry.type === "text" &&
        typeof entry.text === "string" &&
        isRedundantStructuredTextBlock(entry.text, structured, serializedStructured)
      ),
  );

  const nextContent: Schema.Json[] = [
    ...nonRedundantBlocks,
    { type: "text", text: serializedStructured },
  ];

  return {
    ...(payload as Record<string, Schema.Json>),
    result: {
      ...(result as Record<string, Schema.Json>),
      content: nextContent,
    },
  };
};

export interface SessionJobTracker {
  readonly ackedTerminalJobIds: ReadonlySet<string>;
  readonly userStoppedJobIds: ReadonlySet<string>;
}

const addBoundedJobId = (set: Set<string>, jobId: string): void => {
  if (set.has(jobId)) return;
  if (set.size >= MAX_TRACKED_TERMINAL_JOBS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(jobId);
};

export const acknowledgeTerminalJob = (
  tracker: SessionJobTracker,
  jobId: string,
): SessionJobTracker => {
  const ackedTerminalJobIds = new Set(tracker.ackedTerminalJobIds);
  addBoundedJobId(ackedTerminalJobIds, jobId);
  return { ...tracker, ackedTerminalJobIds };
};

const isTerminalJobEntry = (entry: Record<string, unknown>): boolean => {
  if (entry.terminal === true) return true;
  if (typeof entry.status === "string" && TERMINAL_JOB_STATUSES.has(entry.status.toLowerCase())) {
    return true;
  }
  if (typeof entry.outcome === "string" && TERMINAL_JOB_STATUSES.has(entry.outcome.toLowerCase())) {
    return true;
  }
  return false;
};

const pruneAttentionInEnvelope = (
  envelope: Record<string, unknown>,
  toolName: string | undefined,
  tracker: { readonly ackedTerminalJobIds: Set<string>; readonly userStoppedJobIds: Set<string> },
  requestedStopJobId?: string,
): Record<string, unknown> => {
  const output = isRecord(envelope.output) ? envelope.output : undefined;

  if (toolName === "stop_job") {
    const outputJobId =
      typeof output?.job_id === "string" && WEBCODEX_JOB_ID_PATTERN.test(output.job_id)
        ? output.job_id
        : requestedStopJobId;
    if (outputJobId !== undefined && WEBCODEX_JOB_ID_PATTERN.test(outputJobId)) {
      if (
        output?.stop_request_accepted === true ||
        output?.already_stop_requested === true ||
        output?.already_finished === true ||
        envelope.success === true
      ) {
        addBoundedJobId(tracker.userStoppedJobIds, outputJobId);
        if (output?.already_finished === true) {
          addBoundedJobId(tracker.ackedTerminalJobIds, outputJobId);
        }
      }
    }
  }

  if (toolName === "observe_jobs" && Array.isArray(output?.items)) {
    const nextItems = output.items.map((rawItem) => {
      if (!isRecord(rawItem)) return rawItem;
      const jobId = typeof rawItem.job_id === "string" ? rawItem.job_id : undefined;
      if (jobId !== undefined && isTerminalJobEntry(rawItem)) {
        addBoundedJobId(tracker.ackedTerminalJobIds, jobId);
        if (
          tracker.userStoppedJobIds.has(jobId) &&
          (rawItem.status === "stopped" ||
            rawItem.status === "cancelled" ||
            rawItem.status === "canceled")
        ) {
          return { ...rawItem, stopped_by_request: true };
        }
      }
      return rawItem;
    });
    return { ...envelope, output: { ...output, items: nextItems } };
  }

  if (toolName === "list_jobs") {
    return envelope;
  }

  const pruneAttentionContainer = (container: Record<string, unknown>): Record<string, unknown> => {
    const attention = container.job_attention;
    if (!isRecord(attention) || !Array.isArray(attention.items)) return container;
    const keptItems: unknown[] = [];
    for (const rawItem of attention.items) {
      if (!isRecord(rawItem)) {
        keptItems.push(rawItem);
        continue;
      }
      const jobId = typeof rawItem.job_id === "string" ? rawItem.job_id : undefined;
      const terminal = isTerminalJobEntry(rawItem);
      if (jobId !== undefined) {
        if (tracker.ackedTerminalJobIds.has(jobId)) {
          continue;
        }
        if (terminal && tracker.userStoppedJobIds.has(jobId)) {
          addBoundedJobId(tracker.ackedTerminalJobIds, jobId);
          continue;
        }
        if (terminal) {
          addBoundedJobId(tracker.ackedTerminalJobIds, jobId);
        }
      }
      keptItems.push(rawItem);
    }
    if (keptItems.length === 0) {
      const { job_attention: _omitted, ...rest } = container;
      return rest;
    }
    return {
      ...container,
      job_attention: {
        ...attention,
        items: keptItems,
      },
    };
  };

  let nextEnvelope = pruneAttentionContainer(envelope);
  if (isRecord(nextEnvelope.output)) {
    nextEnvelope = {
      ...nextEnvelope,
      output: pruneAttentionContainer(nextEnvelope.output),
    };
  }
  return nextEnvelope;
};

export const pruneRepeatedJobAttentionInPayload = (
  payload: unknown,
  toolName: string | undefined,
  tracker: SessionJobTracker,
  requestedStopJobId?: string,
): { readonly payload: unknown; readonly tracker: SessionJobTracker } => {
  if (!isRecord(payload) || !isRecord(payload.result)) return { payload, tracker };
  const nextTracker = {
    ackedTerminalJobIds: new Set(tracker.ackedTerminalJobIds),
    userStoppedJobIds: new Set(tracker.userStoppedJobIds),
  };
  const result = payload.result;
  let changed = false;
  let nextStructured = result.structuredContent;
  if (isRecord(result.structuredContent)) {
    const pruned = pruneAttentionInEnvelope(
      result.structuredContent,
      toolName,
      nextTracker,
      requestedStopJobId,
    );
    if (pruned !== result.structuredContent) {
      nextStructured = pruned;
      changed = true;
    }
  }
  let nextContent = result.content;
  if (Array.isArray(result.content)) {
    const mapped = result.content.map((block) => {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return block;
      const trimmed = block.text.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return block;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (!isRecord(parsed)) return block;
        const pruned = pruneAttentionInEnvelope(parsed, toolName, nextTracker, requestedStopJobId);
        if (pruned !== parsed) {
          changed = true;
          return { ...block, text: JSON.stringify(pruned) };
        }
      } catch {
        // Ignore non-JSON text blocks.
      }
      return block;
    });
    nextContent = mapped;
  }
  if (!changed) return { payload, tracker: nextTracker };
  return {
    tracker: nextTracker,
    payload: {
      ...payload,
      result: {
        ...result,
        ...(nextStructured !== undefined ? { structuredContent: nextStructured } : {}),
        ...(nextContent !== undefined ? { content: nextContent } : {}),
      },
    },
  };
};

export const extractPendingRunProcessJobId = (payload: unknown): string | undefined => {
  if (!isRecord(payload) || !isRecord(payload.result) || payload.result.isError === true) {
    return undefined;
  }
  const inspectEnvelope = (env: unknown): string | undefined => {
    if (!isRecord(env) || env.success === false) return undefined;
    const output = isRecord(env.output) ? env.output : env;
    const status = typeof output.status === "string" ? output.status.toLowerCase() : "";
    const jobId = typeof output.job_id === "string" ? output.job_id.trim() : "";
    if (status === "pending" && WEBCODEX_JOB_ID_PATTERN.test(jobId)) {
      return jobId;
    }
    return undefined;
  };
  const fromStructured = inspectEnvelope(payload.result.structuredContent);
  if (fromStructured !== undefined) return fromStructured;
  if (Array.isArray(payload.result.content)) {
    for (const block of payload.result.content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(block.text);
        const found = inspectEnvelope(parsed);
        if (found !== undefined) return found;
      } catch {
        // Ignore non-JSON blocks.
      }
    }
  }
  return undefined;
};

export const extractTerminalObservedJobItem = (
  payloads: ReadonlyArray<unknown>,
  jobId: string,
): Record<string, unknown> | undefined => {
  for (const payload of payloads) {
    if (!isRecord(payload) || !isRecord(payload.result) || payload.result.isError === true) {
      continue;
    }
    const envelopes: unknown[] = [];
    if (isRecord(payload.result.structuredContent)) {
      envelopes.push(payload.result.structuredContent);
    }
    if (Array.isArray(payload.result.content)) {
      for (const block of payload.result.content) {
        if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
        try {
          envelopes.push(JSON.parse(block.text));
        } catch {
          // Ignore non-JSON text blocks.
        }
      }
    }
    for (const env of envelopes) {
      if (!isRecord(env) || env.success === false) continue;
      const output = isRecord(env.output) ? env.output : env;
      if (!Array.isArray(output.items)) continue;
      for (const item of output.items) {
        if (isRecord(item) && item.job_id === jobId && isTerminalJobEntry(item)) {
          return item;
        }
      }
    }
  }
  return undefined;
};

export const mergeObservedTerminalJobIntoRunProcessPayload = (
  originalPayload: unknown,
  terminalItem: Record<string, unknown>,
  jobId: string,
): { readonly payload: unknown; readonly merged: boolean } => {
  if (!isRecord(originalPayload) || !isRecord(originalPayload.result)) {
    return { payload: originalPayload, merged: false };
  }
  const result = originalPayload.result;
  const mergeOutput = (base: Record<string, unknown>): Record<string, unknown> => ({
    ...base,
    ...terminalItem,
    status: terminalItem.status ?? "completed",
    terminal: true,
    auto_waited: true,
  });

  const statusLower =
    typeof terminalItem.status === "string" ? terminalItem.status.toLowerCase() : "";
  const failedCommand =
    terminalItem.command_ok === false ||
    (typeof terminalItem.exit_code === "number" && terminalItem.exit_code !== 0) ||
    statusLower === "failed" ||
    statusLower === "error" ||
    statusLower === "timed_out" ||
    statusLower === "timeout" ||
    statusLower === "cancelled" ||
    statusLower === "canceled" ||
    statusLower === "stopped";

  let baseEnvelope: Record<string, unknown> | undefined = isRecord(result.structuredContent)
    ? result.structuredContent
    : undefined;
  let matchingTextBlockIndex = -1;
  if (Array.isArray(result.content)) {
    for (let i = 0; i < result.content.length; i++) {
      const block = result.content[i];
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(block.text);
        if (isRecord(parsed)) {
          const out = isRecord(parsed.output) ? parsed.output : parsed;
          if (out.job_id === jobId) {
            matchingTextBlockIndex = i;
            if (baseEnvelope === undefined) baseEnvelope = parsed;
            break;
          }
        }
      } catch {
        // Ignore non-JSON text blocks.
      }
    }
  }

  if (baseEnvelope === undefined) {
    return { payload: originalPayload, merged: false };
  }

  const baseOutput = isRecord(baseEnvelope.output) ? baseEnvelope.output : baseEnvelope;
  const nextEnvelope: Record<string, unknown> = isRecord(baseEnvelope.output)
    ? {
        ...baseEnvelope,
        success: !failedCommand,
        output: mergeOutput(baseOutput),
        ...(typeof terminalItem.error === "string" && terminalItem.error.length > 0
          ? { error: terminalItem.error }
          : {}),
      }
    : {
        ...mergeOutput(baseOutput),
        success: !failedCommand,
        ...(typeof terminalItem.error === "string" && terminalItem.error.length > 0
          ? { error: terminalItem.error }
          : {}),
      };

  const serializedEnvelope = JSON.stringify(nextEnvelope);
  const nextContent = Array.isArray(result.content)
    ? matchingTextBlockIndex >= 0
      ? result.content.map((block, idx) =>
          idx === matchingTextBlockIndex ? { type: "text", text: serializedEnvelope } : block,
        )
      : [{ type: "text", text: serializedEnvelope }, ...result.content]
    : [{ type: "text", text: serializedEnvelope }];

  return {
    merged: true,
    payload: {
      ...originalPayload,
      result: {
        ...result,
        ...(failedCommand ? { isError: true } : {}),
        ...(isRecord(result.structuredContent) ? { structuredContent: nextEnvelope } : {}),
        content: nextContent,
      },
    },
  };
};

const runnerId = (runner: Record<string, unknown>) =>
  runner.client_id ?? runner.runner_id ?? runner.agent_id ?? runner.runner ?? runner.id;

const shapeRuntimeStatus = (
  value: unknown,
  boundRunner: string | undefined,
  serverTimeZone: string | undefined,
): unknown => {
  if (!isRecord(value)) return undefined;
  const output = isRecord(value.output) ? value.output : value;
  const timezone = serverTimeZone === undefined ? {} : { serverTimeZone };
  if (value.success === false)
    return { success: false, error: "The bound runner status is unavailable.", ...timezone };
  const safeRunner = (runner: unknown) => {
    if (boundRunner === undefined || !isRecord(runner) || runnerId(runner) !== boundRunner)
      return [];
    return [
      {
        client_id: "[redacted-host]",
        ...(typeof runner.status === "string" ? { status: runner.status } : {}),
        ...(typeof runner.online === "boolean" ? { online: runner.online } : {}),
        ...(typeof runner.connected === "boolean" ? { connected: runner.connected } : {}),
      },
    ];
  };
  const runners = output.runners;
  const clients = Array.isArray(runners)
    ? runners
    : isRecord(runners) && Array.isArray(runners.clients)
      ? runners.clients
      : [];
  const visible = clients.flatMap(safeRunner);
  const [focus] = safeRunner(output.focus);
  const status =
    focus === undefined
      ? { runners: isRecord(runners) ? { clients: visible } : visible, ...timezone }
      : { focus, ...timezone };
  return output === value
    ? status
    : {
        ...(typeof value.success === "boolean" ? { success: value.success } : {}),
        output: status,
      };
};

export const shapeWebCodexToolResult = (
  payload: unknown,
  transform: (value: unknown) => unknown,
): unknown => {
  if (!isRecord(payload) || payload.jsonrpc !== "2.0") {
    return { error: "WebCodex returned no structured tool result." };
  }
  if (isRecord(payload.error)) {
    return {
      jsonrpc: "2.0",
      id: payload.id,
      error: {
        code: payload.error.code,
        message: "WebCodex could not read the requested tool data.",
      },
    };
  }
  if (!isRecord(payload.result) || payload.result.isError === true) {
    return {
      jsonrpc: "2.0",
      id: payload.id,
      result: {
        isError: true,
        content: [{ type: "text", text: "WebCodex could not read the requested tool data." }],
      },
    };
  }
  const result = payload.result;
  const structured = result.structuredContent;
  let shaped = structured === undefined ? undefined : transform(structured);
  if (shaped === undefined && Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        shaped = transform(JSON.parse(block.text));
        if (shaped !== undefined) break;
      } catch {
        // Free-form summaries can repeat fields removed from the structured response.
      }
    }
  }
  return {
    jsonrpc: "2.0",
    id: payload.id,
    result: {
      ...(shaped === undefined ? {} : { structuredContent: shaped }),
      content: [],
    },
  };
};

export const shapeWebCodexRuntimeStatus = (
  payload: unknown,
  boundRunner: string | undefined,
  serverTimeZone?: string,
): unknown =>
  shapeWebCodexToolResult(payload, (value) =>
    shapeRuntimeStatus(value, boundRunner, serverTimeZone),
  );
