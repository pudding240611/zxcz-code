import type { RemoteBinding } from "./RemoteBinding.ts";

export interface RemoteStopResult {
  readonly attempted: boolean;
  readonly confirmed: boolean;
  readonly stoppedJobIds: ReadonlyArray<string>;
  readonly detail?: string;
}

export interface RemoteControlCallOptions {
  readonly allowSessionRebuild?: boolean | undefined;
  readonly rebuildBudget?: { remaining: number } | undefined;
}

export interface RemotePendingWorkState {
  readonly activeJobIds: ReadonlyArray<string>;
  readonly ownedJobIds?: ReadonlyArray<string> | undefined;
  readonly confirmedProjectJobIds?: ReadonlyArray<string> | undefined;
  readonly contradictedJobIds?: ReadonlyArray<string> | undefined;
  readonly uncertainExecute: boolean;
  readonly hasInFlightExecute?: boolean | undefined;
  readonly uncertainExecuteDeadlineMs?: number | undefined;
  readonly uncertainExecuteGraceRemainingMs?: number | undefined;
  readonly uncertainMutation?: boolean | undefined;
  readonly hasInFlightMutation?: boolean | undefined;
  readonly uncertainMutationDeadlineMs?: number | undefined;
  readonly uncertainMutationGraceRemainingMs?: number | undefined;
  readonly inFlightExecutes?: ReadonlyArray<Promise<void>> | undefined;
  readonly inFlightMutations?: ReadonlyArray<Promise<void>> | undefined;
}

interface RemoteJobTracker {
  readonly acquireWriteSlot: (
    kind: "mutation" | "execute",
    timeoutMs: number,
    signal?: AbortSignal,
    deadlineMs?: number,
  ) => Promise<
    | { readonly ok: true; readonly seq: number; readonly epoch: number }
    | { readonly ok: false; readonly reason: "uncertain_mutation" | "fenced" | "timeout" }
  >;
  readonly endExecute: (tokenSeq: number, transportFailed: boolean) => void;
  readonly endMutation: (tokenSeq: number, transportFailed: boolean) => void;
  readonly isFenced: () => boolean;
  readonly ingestExecuteOutput: (
    result: Readonly<Record<string, unknown>>,
    startedAtEpoch?: number,
  ) => {
    readonly ownedJobIds: ReadonlyArray<string>;
    readonly pagedJobIds: ReadonlyArray<string>;
  };
  readonly snapshotExecuteEpoch: () => number;
  readonly noteCorruptedJobControlCall: (
    requestedJobIds: ReadonlyArray<string>,
    toolName?: string,
  ) => void;
  readonly ingestJobControlOutput: (
    result: Readonly<Record<string, unknown>>,
    requestedJobIds: ReadonlyArray<string>,
    observedBeforeEpoch?: number,
    toolName?: string,
  ) => void;
  readonly exportPendingState: () => RemotePendingWorkState;
  readonly adoptPendingState: (state: RemotePendingWorkState) => void;
  readonly hasPendingStopWork: () => boolean;
  readonly hasVerifiedControlJob: (jobId: string) => boolean;
  readonly fence: () => void;
  readonly stopJobs: () => Promise<RemoteStopResult>;
  readonly reconcilePendingWork: () => Promise<RemoteStopResult>;
}

const MUTATION_DEADLINE_SYMBOL = Symbol("RemoteMutationDeadlineMs");
const EXECUTE_DEADLINE_SYMBOL = Symbol("RemoteExecuteDeadlineMs");
const TRANSIENT_CONTROL_TRANSPORT_SYMBOL = Symbol("RemoteTransientControlTransportError");
const SESSION_EXPIRED_CONTROL_SYMBOL = Symbol("RemoteSessionExpiredControlError");
const LIVE_DEADLINES = new WeakMap<
  RemotePendingWorkState,
  readonly [execGrace: boolean, execDl: number, mut: boolean, mutDl: number]
>();

export function markTransientControlTransportError(error: unknown): Error {
  const wrapped =
    error instanceof Error ? error : new Error("Remote workspace request denied or unavailable.");
  if (!isTransientControlTransportError(wrapped)) {
    Object.defineProperty(wrapped, TRANSIENT_CONTROL_TRANSPORT_SYMBOL, { value: true });
  }
  return wrapped;
}

export function isTransientControlTransportError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as Record<symbol, unknown>)[TRANSIENT_CONTROL_TRANSPORT_SYMBOL] === true,
  );
}

export function markSessionExpiredControlError(error: unknown): Error {
  const wrapped =
    error instanceof Error ? error : new Error("Remote workspace request denied or unavailable.");
  if (!isSessionExpiredControlError(wrapped)) {
    Object.defineProperty(wrapped, SESSION_EXPIRED_CONTROL_SYMBOL, { value: true });
  }
  return wrapped;
}

export function isSessionExpiredControlError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as Record<symbol, unknown>)[SESSION_EXPIRED_CONTROL_SYMBOL] === true,
  );
}

const JOB_ID_PATTERN = /\bwc_job_[A-Za-z0-9_-]{1,128}\b/g;
const SAFE_JOB_ID_PATTERN = /^wc_job_[A-Za-z0-9_-]{1,128}$/;
const TOP_STATUS_HEADER_PATTERN =
  /^(pending|running|queued|agent_queued|starting|in_progress|stopping|stop_requested|cancelling|canceling|completed|stopped|failed|cancelled|canceled|timed_out|timeout|exited|lost)(?:\s*;\s*exit_code:\s*-?\d+)?\s*$/i;
const STRUCTURED_HEADER_LINE_PATTERN =
  /^(?:job_id|observation_token|command_execution_state|error|is_error|isError|ok|success|next|status|state|exit_code|kind|elapsed_secs|project|suggested_call|stop_effect):/;
const EXECUTION_STATE_HEADER_PATTERN =
  /^(?:command_execution_state|status|state):\s*(running|pending|queued|agent_queued|starting|in_progress|stopping|stop_requested|cancelling|canceling|completed|stopped|failed|cancelled|canceled|timed_out|timeout|exited|lost)(?:\s*;\s*exit_code:\s*-?\d+)?\s*$/i;
// webcodex v0.5.1 (cli/direct surface) omits status headers on synchronous exit-0 `run_shell`
// responses (`OK\n`, `stdout:\n...`, `stderr:\n...`) and prefixes failed/timed-out exits with
// `ERROR: command failed\n<terminal>; exit_code: <n>`.
const CLI_DIRECT_OK_TEXT_PATTERN = /^OK(?:\r?\n)?$/;
const CLI_DIRECT_STREAM_TEXT_PATTERN = /^(?:stdout|stderr):\r?\n/;
const CLI_DIRECT_COMMAND_FAILED_HEADER = /^ERROR:\s+command failed$/;
const CLI_DIRECT_COMMAND_FAILED_EXIT =
  /^(?:completed|failed|exited|timeout|timed_out|stopped|cancelled|canceled);\s*exit_code:\s*-?\d+$/i;
const ACTIVE_STATES = new Set([
  "running",
  "pending",
  "queued",
  "agent_queued",
  "starting",
  "in_progress",
  "stopping",
  "stop_requested",
  "cancelling",
  "canceling",
]);
const TERMINAL_STATES = new Set([
  "completed",
  "stopped",
  "failed",
  "cancelled",
  "canceled",
  "timed_out",
  "timeout",
  "exited",
  "lost",
]);

const DEFAULT_STOP_TIMEOUT_MS = 8_000;
const OBSERVE_BATCH_SIZE = 1;
const MAX_STOP_TARGETS = 64;
const MAX_STOP_CONTROL_SESSION_REBUILDS = 2;
const MAX_TERMINAL_JOBS = 128;

function isValidRemoteJobId(jobId: string): boolean {
  return SAFE_JOB_ID_PATTERN.test(jobId) && !/__WS_/i.test(jobId) && !jobId.includes("\u27e6");
}

function asJsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isErrorFlag(record: Readonly<Record<string, unknown>>): boolean {
  return record.isError === true || record.is_error === true;
}

function hasExplicitFailureFlag(record: Readonly<Record<string, unknown>>): boolean {
  return record.success === false || record.ok === false || isErrorFlag(record);
}

function hasNonEmptyErrorField(record: Readonly<Record<string, unknown>>): boolean {
  return (
    record.error !== undefined &&
    record.error !== null &&
    record.error !== false &&
    record.error !== ""
  );
}

function isMcpResultFailure(record: Readonly<Record<string, unknown>>): boolean {
  return (
    hasExplicitFailureFlag(record) || (hasNonEmptyErrorField(record) && !hasFiniteExitCode(record))
  );
}

function isControlMcpResultFailure(
  record: Readonly<Record<string, unknown>>,
  options?: { readonly rejectNonZeroExit?: boolean | undefined },
): boolean {
  return (
    hasExplicitFailureFlag(record) ||
    hasNonEmptyErrorField(record) ||
    (options?.rejectNonZeroExit === true &&
      ((record.exit_code !== undefined && record.exit_code !== null && record.exit_code !== 0) ||
        (record.exitCode !== undefined && record.exitCode !== null && record.exitCode !== 0)))
  );
}

type GatewayJsonEnvelope = ReturnType<typeof parseGatewayJsonEnvelope>;

function parseGatewayJsonEnvelope(text: string):
  | {
      readonly ok: boolean;
      readonly data: Record<string, unknown>;
      readonly root: Record<string, unknown>;
      readonly textOutput?: string | undefined;
      readonly malformedOutput: boolean;
    }
  | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const root = asJsonRecord(parsed);
  if (!root) return undefined;
  const data = asJsonRecord(root.output) ?? root;
  const malformedOutput =
    (root.output !== undefined &&
      root.output !== null &&
      typeof root.output !== "string" &&
      asJsonRecord(root.output) === undefined) ||
    (data !== root &&
      data.output !== undefined &&
      data.output !== null &&
      typeof data.output !== "string");
  const ok = !(
    hasExplicitFailureFlag(root) ||
    hasExplicitFailureFlag(data) ||
    (hasNonEmptyErrorField(root) && (data !== root || !hasFiniteExitCode(root))) ||
    (data !== root && hasNonEmptyErrorField(data) && !hasFiniteExitCode(data))
  );
  return {
    ok,
    data,
    root,
    malformedOutput,
    ...(typeof root.output === "string"
      ? { textOutput: root.output }
      : data !== root && typeof data.output === "string"
        ? { textOutput: data.output }
        : {}),
  };
}

function hasFiniteExitCode(record: Record<string, unknown> | undefined): boolean {
  if (!record) return false;
  return (
    (typeof record.exit_code === "number" && Number.isFinite(record.exit_code)) ||
    (typeof record.exitCode === "number" && Number.isFinite(record.exitCode))
  );
}

function hasLeadingBlankLine(text: string): boolean {
  return text.trim().length === 0 || /^[^\S\r\n]*[\r\n]/.test(text);
}

function isWebCodexCliDirectTerminalExecuteText(text: string, isFailure: boolean): boolean {
  if (hasLeadingBlankLine(text)) return false;
  if (!isFailure) {
    return CLI_DIRECT_OK_TEXT_PATTERN.test(text) || CLI_DIRECT_STREAM_TEXT_PATTERN.test(text);
  }
  const lines = text.split(/\r?\n/);
  return (
    lines.length >= 2 &&
    CLI_DIRECT_COMMAND_FAILED_HEADER.test(lines[0]!.trim()) &&
    CLI_DIRECT_COMMAND_FAILED_EXIT.test(lines[1]!.trim())
  );
}

function hasHeaderExitCode(headerLines: ReadonlyArray<string>): boolean {
  return headerLines.some((line) => {
    const trimmed = line.trim();
    if (/^exit_code:\s*-?\d+\s*$/i.test(trimmed)) return true;
    const statusLine =
      EXECUTION_STATE_HEADER_PATTERN.exec(trimmed) ?? TOP_STATUS_HEADER_PATTERN.exec(trimmed);
    return statusLine !== null && /;\s*exit_code:\s*-?\d+\s*$/i.test(trimmed);
  });
}

function hasHeaderGatewayFailureLine(headerLines: ReadonlyArray<string>): boolean {
  return headerLines.some((line) => {
    const trimmed = line.trim();
    return (
      /^(?:is_error|isError):\s*true\s*$/i.test(trimmed) ||
      /^(?:ok|success):\s*false\s*$/i.test(trimmed)
    );
  });
}

function hasNonEmptyHeaderErrorLine(headerLines: ReadonlyArray<string>): boolean {
  if (hasHeaderGatewayFailureLine(headerLines)) return true;
  for (const line of headerLines) {
    const match = /^error:\s*(.*)$/i.exec(line.trim());
    if (!match) continue;
    const value = (match[1] ?? "").trim().toLowerCase();
    if (value.length > 0 && value !== "none" && value !== "null" && value !== "false") {
      return true;
    }
  }
  return false;
}

function extractHeaderLineKey(trimmed: string): string | undefined {
  const match = /^([A-Za-z_][A-Za-z0-9_]*):/.exec(trimmed);
  return match?.[1]?.toLowerCase();
}

function hasInvalidStateHeaderLine(headerLines: ReadonlyArray<string>): boolean {
  let seenActive = false;
  let seenTerminal = false;
  for (const line of headerLines) {
    const trimmed = line.trim();
    const jobIdMatch = /^job_id:\s*(.*)$/i.exec(trimmed);
    if (jobIdMatch && !isValidRemoteJobId((jobIdMatch[1] ?? "").trim())) {
      return true;
    }
    if (
      (/^(?:command_execution_state|status|state):/i.test(trimmed) &&
        !EXECUTION_STATE_HEADER_PATTERN.test(trimmed)) ||
      (/^(?:is_error|isError|ok|success):/i.test(trimmed) &&
        !/^(?:is_error|isError|ok|success):\s*(?:true|false)\s*$/i.test(trimmed)) ||
      (/^exit_code:/i.test(trimmed) && !/^exit_code:\s*-?\d+\s*$/i.test(trimmed))
    ) {
      return true;
    }
    const stateMatch =
      EXECUTION_STATE_HEADER_PATTERN.exec(trimmed) ?? TOP_STATUS_HEADER_PATTERN.exec(trimmed);
    if (stateMatch?.[1]) {
      const normalized = stateMatch[1].toLowerCase();
      if (ACTIVE_STATES.has(normalized)) seenActive = true;
      else if (TERMINAL_STATES.has(normalized)) seenTerminal = true;
    }
  }
  if (seenActive && (seenTerminal || hasHeaderExitCode(headerLines))) {
    return true;
  }
  return false;
}

function classifyRecordExplicitState(
  record: Record<string, unknown> | undefined,
): "active" | "terminal" | "invalid" | "none" {
  if (!record) return "none";
  const rawValues: unknown[] = [];
  for (const key of ["command_execution_state", "status", "state"] as const) {
    if (record[key] !== undefined && record[key] !== null) {
      rawValues.push(record[key]);
    }
  }
  if (rawValues.length === 0) return "none";
  let sawInvalid = false;
  let sawActive = false;
  let sawTerminal = false;
  for (const value of rawValues) {
    if (typeof value !== "string") {
      sawInvalid = true;
      continue;
    }
    const normalized = value.trim().toLowerCase();
    if (ACTIVE_STATES.has(normalized)) {
      sawActive = true;
    } else if (TERMINAL_STATES.has(normalized)) {
      sawTerminal = true;
    } else {
      sawInvalid = true;
    }
  }
  if (sawInvalid || (sawActive && (sawTerminal || hasFiniteExitCode(record)))) {
    return "invalid";
  }
  if (sawActive) return "active";
  return sawTerminal ? "terminal" : "none";
}

function recordHasActiveState(record: Record<string, unknown> | undefined): boolean {
  return classifyRecordExplicitState(record) === "active";
}

function classifySingleHeaderLineState(trimmed: string): "active" | "terminal" | undefined {
  const match =
    EXECUTION_STATE_HEADER_PATTERN.exec(trimmed) ?? TOP_STATUS_HEADER_PATTERN.exec(trimmed);
  if (!match?.[1]) return undefined;
  const normalized = match[1].toLowerCase();
  if (ACTIVE_STATES.has(normalized)) return "active";
  if (TERMINAL_STATES.has(normalized)) return "terminal";
  return undefined;
}

function hasInlineHeaderExitCode(trimmed: string): boolean {
  return (
    (TOP_STATUS_HEADER_PATTERN.test(trimmed) || EXECUTION_STATE_HEADER_PATTERN.test(trimmed)) &&
    /;\s*exit_code:\s*-?\d+\s*$/i.test(trimmed)
  );
}

function consumePlainTextHeaderBlock(
  lines: ReadonlyArray<string>,
  startIndex: number,
): ReadonlyArray<string> {
  const first = (lines[startIndex] ?? "").trim();
  const hasTopStatus = TOP_STATUS_HEADER_PATTERN.test(first);
  const block: string[] = [lines[startIndex]!];
  let seenJobId = /^job_id:\s*/i.test(first);
  let seenTopStatus = hasTopStatus;
  let topStatusClass = hasTopStatus ? classifySingleHeaderLineState(first) : undefined;
  const seenKeys = new Set<string>();
  const firstKey = extractHeaderLineKey(first);
  if (firstKey) seenKeys.add(firstKey);
  if (hasInlineHeaderExitCode(first)) {
    seenKeys.add("exit_code");
  }
  const blockIds = new Set(
    extractJobIdsFromHeaderLines([lines[startIndex]!], { allowNextHintFallback: false }),
  );
  for (let j = startIndex + 1; j < lines.length; j += 1) {
    const nextTrimmed = lines[j]!.trim();
    const nextIsTopStatus = TOP_STATUS_HEADER_PATTERN.test(nextTrimmed);
    if (
      !nextTrimmed ||
      (!STRUCTURED_HEADER_LINE_PATTERN.test(nextTrimmed) && !(nextIsTopStatus && !seenTopStatus))
    ) {
      break;
    }
    const nextHasInlineExit = hasInlineHeaderExitCode(nextTrimmed);
    if (nextHasInlineExit && seenKeys.has("exit_code")) break;
    const isJobId = /^job_id:\s*/i.test(nextTrimmed);
    if (
      isJobId &&
      (seenJobId ||
        block.length > 2 ||
        (block.length === 2 &&
          (seenKeys.has("exit_code") ||
            !block.every((line) => classifySingleHeaderLineState(line.trim()) === "active"))))
    ) {
      break;
    }
    const nextKey = extractHeaderLineKey(nextTrimmed);
    if (nextKey !== undefined) {
      if (
        (nextKey === "job_id" ||
          nextKey === "command_execution_state" ||
          nextKey === "status" ||
          nextKey === "state" ||
          nextKey === "exit_code") &&
        seenKeys.has(nextKey)
      ) {
        break;
      }
      if (
        seenTopStatus &&
        (nextKey === "status" || nextKey === "state") &&
        !(
          topStatusClass === "active" &&
          !seenKeys.has("exit_code") &&
          !nextHasInlineExit &&
          classifySingleHeaderLineState(nextTrimmed) === "active"
        )
      ) {
        break;
      }
    }
    const lineIds = extractJobIdsFromHeaderLines([lines[j]!], { allowNextHintFallback: false });
    if (blockIds.size > 0 && lineIds.some((id) => !blockIds.has(id))) break;
    if (nextKey !== undefined) seenKeys.add(nextKey);
    if (nextHasInlineExit) seenKeys.add("exit_code");
    if (isJobId) seenJobId = true;
    if (nextIsTopStatus) {
      seenTopStatus = true;
      topStatusClass ??= classifySingleHeaderLineState(nextTrimmed);
    }
    for (const id of lineIds) blockIds.add(id);
    block.push(lines[j]!);
  }
  return block;
}

function extractLeadingHeaderBlock(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  if (lines.length === 0) return [];
  const first = (lines[0] ?? "").trim();
  const hasTopStatus = TOP_STATUS_HEADER_PATTERN.test(first);
  const hasTopField = STRUCTURED_HEADER_LINE_PATTERN.test(first);
  if (!hasTopStatus && !hasTopField) return [];
  return consumePlainTextHeaderBlock(lines, 0);
}

function extractJobIdsFromHeaderLines(
  headerLines: ReadonlyArray<string>,
  options?: { readonly allowNextHintFallback?: boolean | undefined },
): ReadonlyArray<string> {
  const explicitIds: string[] = [];
  const explicitSeen = new Set<string>();
  const pushValid = (target: string[], targetSeen: Set<string>, candidate: string | undefined) => {
    if (candidate && isValidRemoteJobId(candidate) && !targetSeen.has(candidate)) {
      targetSeen.add(candidate);
      target.push(candidate);
    }
  };
  for (const line of headerLines) {
    const trimmed = line.trim();
    const jobIdMatch = /^job_id:\s*(wc_job_[A-Za-z0-9_-]+)\s*$/.exec(trimmed);
    if (jobIdMatch) {
      pushValid(explicitIds, explicitSeen, jobIdMatch[1]);
    }
  }
  if (explicitIds.length > 0 || !options?.allowNextHintFallback) {
    return explicitIds;
  }
  const hintIds: string[] = [];
  const hintSeen = new Set<string>();
  for (const line of headerLines) {
    const trimmed = line.trim();
    if (/^next:\s*observe_jobs\b/.test(trimmed)) {
      const itemsMatch = /\bitems=(\[[^\]]*\])/.exec(trimmed);
      if (itemsMatch?.[1]) {
        try {
          const parsedItems = JSON.parse(itemsMatch[1]) as unknown;
          if (Array.isArray(parsedItems)) {
            for (const entry of parsedItems) {
              const id = asJsonRecord(entry)?.job_id;
              if (typeof id === "string") pushValid(hintIds, hintSeen, id);
            }
            continue;
          }
        } catch {
          // Fall through to structured key match on this single `next:` line.
        }
      }
      for (const match of trimmed.match(JOB_ID_PATTERN) ?? []) {
        pushValid(hintIds, hintSeen, match);
      }
    }
  }
  return hintIds;
}

interface ParsedNextObserveJobsLine {
  readonly jobIds: ReadonlyArray<string>;
  readonly itemCount: number;
  readonly allPaged: boolean;
  readonly nonePaged: boolean;
}

const TRUNCATED_STREAM_FOOTER_PATTERN = /^(?:stdout|stderr)_truncated:\s*true$/i;

const OBSERVE_JOBS_FOOTER_ITEM_KEYS = new Set(["job_id", "after_observation_token", "page"]);
const TERMINAL_COMPLETED_EXIT_ZERO_PATTERN = /^completed;\s*exit_code:\s*0\s*$/i;

function parseStrictNextObserveJobsLine(
  line: string,
  options?: { readonly pagedFooterOnly?: boolean | undefined },
): ParsedNextObserveJobsLine | undefined {
  const trimmed = line.trim();
  const pattern = options?.pagedFooterOnly
    ? /^next:\s*observe_jobs\s+items=(\[[^\r\n]*\])(?:\s+tail_lines=\d+)?\s*$/
    : /^next:\s*observe_jobs\s+items=(\[[^\r\n]*\])((?:\s+(?:wait_secs=\d+|tail_lines=\d+|wake_on=(?:any|all_terminal)))*)\s*$/;
  const match = pattern.exec(trimmed);
  if (!match?.[1]) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  const jobIds: string[] = [];
  const seen = new Set<string>();
  let allPaged = true;
  let nonePaged = true;
  for (const entry of parsed) {
    const rec = asJsonRecord(entry);
    if (!rec) return undefined;
    for (const key of Object.keys(rec)) {
      if (!OBSERVE_JOBS_FOOTER_ITEM_KEYS.has(key)) return undefined;
    }
    const rawJobId = rec.job_id;
    const rawToken = rec.after_observation_token;
    if (
      typeof rawJobId !== "string" ||
      !isValidRemoteJobId(rawJobId) ||
      typeof rawToken !== "string" ||
      rawToken.length === 0 ||
      /[\s\u0000-\u001f\u007f]/.test(rawToken)
    ) {
      return undefined;
    }
    if (rec.page === true) {
      nonePaged = false;
    } else if (rec.page === undefined || rec.page === false) {
      allPaged = false;
    } else {
      return undefined;
    }
    if (seen.has(rawJobId)) return undefined;
    seen.add(rawJobId);
    jobIds.push(rawJobId);
  }
  return { jobIds, itemCount: parsed.length, allPaged, nonePaged };
}

function findTrailingNonEmptyLineIndices(lines: ReadonlyArray<string>): {
  readonly lastIdx: number;
  readonly prevIdx: number;
} {
  let lastIdx = -1;
  let prevIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim().length === 0) continue;
    if (lastIdx === -1) {
      lastIdx = i;
    } else {
      prevIdx = i;
      break;
    }
  }
  return { lastIdx, prevIdx };
}

function parseTrailingNextObserveJobs(text: string): ParsedNextObserveJobsLine | undefined {
  const lines = text.split(/\r?\n/);
  const { lastIdx } = findTrailingNonEmptyLineIndices(lines);
  if (lastIdx <= 0) return undefined;
  return parseStrictNextObserveJobsLine(lines[lastIdx]!);
}

function parseTerminalTruncatedPageFooter(text: string): ReadonlyArray<string> {
  const lines = text.split(/\r?\n/);
  const { lastIdx, prevIdx } = findTrailingNonEmptyLineIndices(lines);
  if (lastIdx <= 0 || prevIdx <= 0) return [];
  if (!TRUNCATED_STREAM_FOOTER_PATTERN.test(lines[prevIdx]!.trim())) return [];
  const parsed = parseStrictNextObserveJobsLine(lines[lastIdx]!, { pagedFooterOnly: true });
  if (!parsed || !parsed.allPaged || parsed.itemCount !== 1 || parsed.jobIds.length !== 1) {
    return [];
  }
  return parsed.jobIds;
}

function hasSingleCleanActiveNextObserveJobs(
  solePlainItem: string,
  leadingBlockLines: ReadonlyArray<string>,
  expectedJobId: string,
): boolean {
  const leadingNextLines = leadingBlockLines
    .map((line) => line.trim())
    .filter((trimmed) => /^next:/i.test(trimmed));
  if (leadingNextLines.length > 1) return false;
  if (leadingNextLines.length === 1) {
    const parsedLeading = parseStrictNextObserveJobsLine(leadingNextLines[0]!);
    return (
      parsedLeading !== undefined &&
      parsedLeading.nonePaged &&
      parsedLeading.itemCount === 1 &&
      parsedLeading.jobIds.length === 1 &&
      parsedLeading.jobIds[0] === expectedJobId
    );
  }
  const parsedTrailing = parseTrailingNextObserveJobs(solePlainItem);
  return (
    parsedTrailing !== undefined &&
    parsedTrailing.nonePaged &&
    parsedTrailing.itemCount === 1 &&
    parsedTrailing.jobIds.length === 1 &&
    parsedTrailing.jobIds[0] === expectedJobId
  );
}

function extractValidRecordId(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return undefined;
  const rawJobId = record.job_id;
  const rawId = record.id;
  const validJobId =
    typeof rawJobId === "string" && isValidRemoteJobId(rawJobId.trim())
      ? rawJobId.trim()
      : undefined;
  const validId =
    typeof rawId === "string" && isValidRemoteJobId(rawId.trim()) ? rawId.trim() : undefined;
  if (validJobId && validId && validJobId !== validId) return undefined;
  return validJobId ?? validId;
}

function hasInvalidRecordIdField(
  record: Record<string, unknown> | undefined,
  isWrapper: boolean,
): boolean {
  if (!record) return false;
  const rawJobId = record.job_id;
  const rawId = record.id;
  if (
    rawJobId !== undefined &&
    rawJobId !== null &&
    (typeof rawJobId !== "string" || !isValidRemoteJobId(rawJobId.trim()))
  ) {
    return true;
  }
  if (!isWrapper && rawId !== undefined && rawId !== null) {
    if (typeof rawId !== "string" || !isValidRemoteJobId(rawId.trim())) {
      return true;
    }
  }
  const validJobId =
    typeof rawJobId === "string" && isValidRemoteJobId(rawJobId.trim())
      ? rawJobId.trim()
      : undefined;
  const validId =
    typeof rawId === "string" && isValidRemoteJobId(rawId.trim()) ? rawId.trim() : undefined;
  return Boolean(validJobId && validId && validJobId !== validId);
}

function collectExecuteJobIdsFromText(
  text: string,
  explicitIds: string[],
  hintIds: string[],
  ownedIds: string[],
  allowOwned: boolean,
  depth = 0,
  preparsedEnvelope?: GatewayJsonEnvelope,
): void {
  if (!text || depth >= 4) return;
  const explicitSet = new Set(explicitIds);
  const hintSet = new Set(hintIds);
  const ownedSet = new Set(ownedIds);
  const pushValid = (target: string[], targetSet: Set<string>, candidate: unknown) => {
    if (typeof candidate !== "string") return;
    const trimmed = candidate.trim();
    if (isValidRemoteJobId(trimmed) && !targetSet.has(trimmed)) {
      targetSet.add(trimmed);
      target.push(trimmed);
    }
  };
  const envelope =
    preparsedEnvelope !== undefined ? preparsedEnvelope : parseGatewayJsonEnvelope(text);
  if (envelope) {
    if (hasLeadingBlankLine(text)) return;
    const rootJob = asJsonRecord(envelope.root.job);
    const dataJob = envelope.data !== envelope.root ? asJsonRecord(envelope.data.job) : undefined;
    const candidateRecords: Array<{
      readonly record: Record<string, unknown> | undefined;
      readonly isWrapper: boolean;
    }> = [
      { record: envelope.root, isWrapper: true },
      { record: rootJob, isWrapper: false },
      ...(envelope.data !== envelope.root ? [{ record: envelope.data, isWrapper: true }] : []),
      { record: dataJob, isWrapper: false },
    ];
    for (const rawList of [
      envelope.root.jobs,
      envelope.data !== envelope.root ? envelope.data.jobs : undefined,
    ]) {
      if (!Array.isArray(rawList)) continue;
      for (const entry of rawList) {
        candidateRecords.push({ record: asJsonRecord(entry), isWrapper: false });
      }
    }
    for (const { record, isWrapper } of candidateRecords) {
      if (!record) continue;
      const invalidId = hasInvalidRecordIdField(record, isWrapper);
      const validId = invalidId ? undefined : extractValidRecordId(record);
      if (validId !== undefined) {
        pushValid(explicitIds, explicitSet, validId);
        if (allowOwned) pushValid(ownedIds, ownedSet, validId);
      }
      if (
        !invalidId &&
        validId === undefined &&
        typeof record.output === "string" &&
        record.output.trim()
      ) {
        const subExplicit: string[] = [];
        const subHint: string[] = [];
        const subEnvelope = parseGatewayJsonEnvelope(record.output);
        collectExecuteJobIdsFromText(
          record.output,
          subExplicit,
          subHint,
          [],
          false,
          depth + 1,
          subEnvelope,
        );
        const subExplicitSet = new Set(subExplicit);
        const allSubIds = [...subExplicit, ...subHint.filter((id) => !subExplicitSet.has(id))];
        const subStates =
          allSubIds.length > 0
            ? evaluateObservedJobStates(
                record.output,
                allSubIds,
                { requireExplicitJobIdForTerminal: true },
                depth + 1,
                subEnvelope,
              )
            : undefined;
        for (const subId of allSubIds) {
          if (subStates?.get(subId) !== "terminal") {
            pushValid(hintIds, hintSet, subId);
          }
        }
      }
    }
    return;
  }
  const leadingBlocks = extractLeadingHeaderBlocks(text);
  if (leadingBlocks.length === 0) {
    for (const block of scanPlainTextHeaderBlocks(text)) {
      if (!block.leadingSection) continue;
      const blockState = classifyHeaderState(block.lines);
      const blockInvalid =
        hasInvalidStateHeaderLine(block.lines) ||
        hasHeaderGatewayFailureLine(block.lines) ||
        (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines));
      if (blockState === "active" || blockInvalid) {
        for (const id of extractJobIdsFromHeaderLines(block.lines, {
          allowNextHintFallback: true,
        })) {
          pushValid(hintIds, hintSet, id);
        }
      }
    }
    return;
  }
  leadingBlocks.forEach((block, blockIndex) => {
    const blockExplicit = extractJobIdsFromHeaderLines(block.lines, {
      allowNextHintFallback: false,
    });
    const blockExplicitSet = new Set(blockExplicit);
    const blockAll = extractJobIdsFromHeaderLines(block.lines, {
      allowNextHintFallback: true,
    });
    const blockState = classifyHeaderState(block.lines);
    const blockInvalid =
      hasInvalidStateHeaderLine(block.lines) ||
      hasHeaderGatewayFailureLine(block.lines) ||
      (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines));
    if (blockIndex === 0) {
      const canGrantPlainOwned =
        allowOwned && leadingBlocks.length === 1 && blockState === "active" && !blockInvalid;
      for (const id of blockExplicit) {
        pushValid(explicitIds, explicitSet, id);
        if (canGrantPlainOwned) pushValid(ownedIds, ownedSet, id);
      }
      for (const id of blockAll) {
        if (!blockExplicitSet.has(id)) {
          pushValid(hintIds, hintSet, id);
          if (canGrantPlainOwned && blockExplicit.length === 0) {
            pushValid(ownedIds, ownedSet, id);
          }
        }
      }
      if (
        leadingBlocks.length === 1 &&
        blockState === "active" &&
        !blockInvalid &&
        blockExplicit.length === 0 &&
        blockAll.length === 0
      ) {
        const trailingNext = parseTrailingNextObserveJobs(text);
        if (trailingNext?.nonePaged) {
          for (const id of trailingNext.jobIds) {
            pushValid(hintIds, hintSet, id);
            if (
              canGrantPlainOwned &&
              trailingNext.itemCount === 1 &&
              trailingNext.jobIds.length === 1
            ) {
              pushValid(ownedIds, ownedSet, id);
            }
          }
        }
      }
    } else {
      if (blockState === "active" || blockInvalid) {
        for (const id of blockAll) {
          pushValid(hintIds, hintSet, id);
        }
      }
    }
  });
}

function extractExecuteJobIdInfoFromText(
  text: string,
  depth = 0,
  preparsedEnvelope?: GatewayJsonEnvelope,
): {
  readonly ids: ReadonlyArray<string>;
  readonly explicitIds: ReadonlySet<string>;
  readonly ownedIds: ReadonlyArray<string>;
  readonly explicit: boolean;
} {
  const explicitList: string[] = [];
  const hintList: string[] = [];
  const ownedList: string[] = [];
  collectExecuteJobIdsFromText(
    text,
    explicitList,
    hintList,
    ownedList,
    depth === 0,
    depth,
    preparsedEnvelope,
  );
  const explicitSet = new Set(explicitList);
  const combined = [...explicitList, ...hintList.filter((id) => !explicitSet.has(id))];
  return {
    ids: combined,
    explicitIds: explicitSet,
    ownedIds: ownedList,
    explicit: explicitList.length > 0 && combined.length === explicitList.length,
  };
}

function classifyHeaderState(
  headerLines: ReadonlyArray<string>,
  options?: { readonly hasProvenExitCode?: boolean | undefined },
): "active" | "terminal" | undefined {
  if (
    hasInvalidStateHeaderLine(headerLines) ||
    hasHeaderGatewayFailureLine(headerLines) ||
    (hasNonEmptyHeaderErrorLine(headerLines) &&
      !options?.hasProvenExitCode &&
      !hasHeaderExitCode(headerLines))
  ) {
    return undefined;
  }
  let seenActive = false;
  let seenTerminal = false;
  for (const line of headerLines) {
    const trimmed = line.trim();
    const stateMatch =
      EXECUTION_STATE_HEADER_PATTERN.exec(trimmed) ?? TOP_STATUS_HEADER_PATTERN.exec(trimmed);
    if (stateMatch?.[1]) {
      const normalized = stateMatch[1].toLowerCase();
      if (ACTIVE_STATES.has(normalized)) seenActive = true;
      else if (TERMINAL_STATES.has(normalized)) seenTerminal = true;
    }
  }
  if (seenActive) return seenTerminal || hasHeaderExitCode(headerLines) ? undefined : "active";
  return seenTerminal ? "terminal" : undefined;
}

function classifyWrapperState(
  record: Record<string, unknown>,
): "active" | "terminal" | "invalid" | "none" {
  const isWrapperContainer =
    Array.isArray(record.jobs) || record.job !== undefined || record.output !== undefined;
  if (
    isWrapperContainer &&
    record.command_execution_state === undefined &&
    record.state === undefined &&
    typeof record.status === "string" &&
    /^(?:ok|success|succeeded)$/i.test(record.status.trim())
  ) {
    return "none";
  }
  return classifyRecordExplicitState(record);
}

type EvaluatedObservedJobState = "terminal" | "invalid" | "active";

function mergeEvaluatedJobState(
  states: Map<string, EvaluatedObservedJobState>,
  id: string,
  next: EvaluatedObservedJobState,
): void {
  if (next === "active") {
    states.set(id, "active");
    return;
  }
  if (next === "invalid") {
    if (states.get(id) !== "active") {
      states.set(id, "invalid");
    }
    return;
  }
  if (!states.has(id)) {
    states.set(id, "terminal");
  }
}

interface ScannedHeaderBlock {
  readonly lines: ReadonlyArray<string>;
  readonly leadingSection: boolean;
  readonly explicitIds: ReadonlyArray<string>;
  readonly startLine: number;
  readonly endLine: number;
}

const OBSERVE_FOOTER_EFFECTS_NOTICE =
  "Effects may be incomplete or unknown; inspect the retained Job and target state before retrying.";

function extractLeadingTopTerminalStatus(headerLines: ReadonlyArray<string>): string | undefined {
  const first = headerLines[0]?.trim();
  if (!first) return undefined;
  const match = TOP_STATUS_HEADER_PATTERN.exec(first);
  const status = match?.[1]?.toLowerCase();
  return status !== undefined && TERMINAL_STATES.has(status) ? status : undefined;
}

function isConsistentObserveFooterTerminalState(
  leadingStatus: string,
  footerState: string,
): boolean {
  switch (leadingStatus) {
    case "timeout":
    case "timed_out":
      return (
        footerState === "timed_out" ||
        footerState === "timeout" ||
        footerState === "outcome_unknown"
      );
    case "completed":
      return footerState === "completed";
    case "stopped":
      return (
        footerState === "stopped" ||
        footerState === "completed" ||
        footerState === "not_started" ||
        footerState === "outcome_unknown"
      );
    case "cancelled":
    case "canceled":
      return (
        footerState === "cancelled" ||
        footerState === "canceled" ||
        footerState === "stopped" ||
        footerState === "not_started" ||
        footerState === "outcome_unknown"
      );
    case "failed":
    case "exited":
      return (
        footerState === "failed" ||
        footerState === "exited" ||
        footerState === "completed" ||
        footerState === "not_started" ||
        footerState === "outcome_unknown"
      );
    case "lost":
      return footerState === "outcome_unknown" || footerState === "lost";
    default:
      return false;
  }
}

function isVerifiedTrailingObserveFooterBlock(
  lines: ReadonlyArray<string>,
  block: ScannedHeaderBlock,
  soleCandidateId: string,
  leadingTopStatus: string,
): boolean {
  if (
    block.leadingSection ||
    block.explicitIds.length !== 1 ||
    block.explicitIds[0] !== soleCandidateId
  ) {
    return false;
  }
  if (hasInvalidStateHeaderLine(block.lines) || hasHeaderGatewayFailureLine(block.lines)) {
    return false;
  }
  if ((block.lines[0]?.trim() ?? "") !== `job_id: ${soleCandidateId}`) return false;
  let hasObservationToken = false;
  let footerExecState: string | undefined;
  for (const line of block.lines) {
    const trimmed = line.trim();
    const tokenMatch = /^observation_token:\s*(\S+)\s*$/.exec(trimmed);
    if (tokenMatch?.[1]) {
      hasObservationToken = true;
      continue;
    }
    const execMatch = /^command_execution_state:\s*([A-Za-z_]+)\s*$/i.exec(trimmed);
    if (execMatch?.[1]) {
      footerExecState = execMatch[1].toLowerCase();
    }
  }
  if (
    !hasObservationToken ||
    footerExecState === undefined ||
    !TERMINAL_STATES.has(footerExecState) ||
    !isConsistentObserveFooterTerminalState(leadingTopStatus, footerExecState)
  ) {
    return false;
  }
  for (let i = block.endLine + 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (
      trimmed.length === 0 ||
      trimmed === OBSERVE_FOOTER_EFFECTS_NOTICE ||
      /^error:\s*\S/.test(trimmed) ||
      parseStrictNextObserveJobsLine(trimmed) !== undefined
    ) {
      continue;
    }
    return false;
  }
  return true;
}

function scanPlainTextHeaderBlocks(text: string): ReadonlyArray<ScannedHeaderBlock> {
  const blocks: ScannedHeaderBlock[] = [];
  const lines = text.split(/\r?\n/);
  let sawHeaderLine = false;
  let sawBlankLineAfterHeader = false;
  let sawNonHeaderLine = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) {
      if (sawHeaderLine) sawBlankLineAfterHeader = true;
      continue;
    }
    const isTopStatus = TOP_STATUS_HEADER_PATTERN.test(trimmed);
    if (!isTopStatus && !STRUCTURED_HEADER_LINE_PATTERN.test(trimmed)) {
      sawNonHeaderLine = true;
      continue;
    }
    sawHeaderLine = true;
    const startLine = i;
    const block = consumePlainTextHeaderBlock(lines, i);
    const endLine = startLine + block.length - 1;
    i = endLine;
    blocks.push({
      lines: block,
      leadingSection: !sawBlankLineAfterHeader && !sawNonHeaderLine,
      explicitIds: extractJobIdsFromHeaderLines(block, { allowNextHintFallback: false }),
      startLine,
      endLine,
    });
  }
  return blocks;
}

function extractLeadingHeaderBlocks(text: string): ReadonlyArray<ScannedHeaderBlock> {
  if (hasLeadingBlankLine(text)) return [];
  return scanPlainTextHeaderBlocks(text).filter((block) => block.leadingSection);
}

const SEEN_TERMINAL = 1;
const SEEN_INVALID = 2;
const SEEN_ACTIVE = 4;

interface EvaluateObservedJobStatesOptions {
  readonly requireExplicitJobIdForTerminal?: boolean | undefined;
  readonly requireExplicitJobIdForAllStates?: boolean | undefined;
  readonly allowTrailingObserveFooter?: boolean | undefined;
  readonly disallowTerminalConfirmation?: boolean | undefined;
  readonly candidateIdSet?: ReadonlySet<string> | undefined;
  readonly excludedCandidateIds?: ReadonlySet<string> | undefined;
}

interface InternalEvaluatedJobStates {
  readonly states: Map<string, EvaluatedObservedJobState>;
  readonly seenMasks: Map<string, number>;
  activeExcluded: Set<string> | undefined;
  invalidExcluded: Set<string> | undefined;
}

function mergeBroadcastExclusion(
  current: Set<string> | undefined,
  incomingExcluded: ReadonlySet<string>,
): Set<string> {
  if (current === undefined) {
    return new Set(incomingExcluded);
  }
  if (current.size === 0) {
    return current;
  }
  for (const id of Array.from(current)) {
    if (!incomingExcluded.has(id)) {
      current.delete(id);
    }
  }
  return current;
}

function evaluateObservedJobStatesInternal(
  text: string,
  candidateIds: ReadonlyArray<string>,
  options?: EvaluateObservedJobStatesOptions,
  depth = 0,
  preparsedEnvelope?: GatewayJsonEnvelope,
): InternalEvaluatedJobStates {
  const states = new Map<string, EvaluatedObservedJobState>();
  const seenMasks = new Map<string, number>();
  let activeExcluded: Set<string> | undefined;
  let invalidExcluded: Set<string> | undefined;
  if (candidateIds.length === 0) return { states, seenMasks, activeExcluded, invalidExcluded };
  const baseCandidateSet = options?.candidateIdSet ?? new Set(candidateIds);
  const excludedSet = options?.excludedCandidateIds;
  const currentExcludedSet: ReadonlySet<string> = excludedSet ?? new Set<string>();
  const hasCandidate = (id: string): boolean => !excludedSet?.has(id) && baseCandidateSet.has(id);
  let excludedPresentCount = 0;
  if (excludedSet) {
    for (const excludedId of excludedSet) {
      if (baseCandidateSet.has(excludedId)) excludedPresentCount += 1;
    }
  }
  const effectiveCandidateCount = baseCandidateSet.size - excludedPresentCount;
  if (effectiveCandidateCount <= 0) return { states, seenMasks, activeExcluded, invalidExcluded };
  const getSoleCandidateId = (): string => {
    for (const candidateId of baseCandidateSet) {
      if (!excludedSet?.has(candidateId)) return candidateId;
    }
    return candidateIds[0]!;
  };

  const recordCandidateState = (id: string, next: EvaluatedObservedJobState): void => {
    const bit = next === "active" ? SEEN_ACTIVE : next === "invalid" ? SEEN_INVALID : SEEN_TERMINAL;
    seenMasks.set(id, (seenMasks.get(id) ?? 0) | bit);
    mergeEvaluatedJobState(states, id, next);
  };

  const markAllCandidates = (state: "active" | "invalid") => {
    if (state === "active") {
      activeExcluded = mergeBroadcastExclusion(activeExcluded, currentExcludedSet);
    } else {
      invalidExcluded = mergeBroadcastExclusion(invalidExcluded, currentExcludedSet);
    }
  };

  const mergeNestedNonTerminal = (nested: InternalEvaluatedJobStates): void => {
    if (nested.activeExcluded !== undefined) {
      activeExcluded = mergeBroadcastExclusion(activeExcluded, nested.activeExcluded);
    }
    if (nested.invalidExcluded !== undefined) {
      invalidExcluded = mergeBroadcastExclusion(invalidExcluded, nested.invalidExcluded);
    }
    for (const [id, mask] of nested.seenMasks.entries()) {
      if (!hasCandidate(id)) continue;
      const sawNestedActive =
        (mask & SEEN_ACTIVE) !== 0 ||
        (nested.activeExcluded !== undefined && !nested.activeExcluded.has(id));
      if ((mask & SEEN_ACTIVE) !== 0) {
        recordCandidateState(id, "active");
      }
      if ((mask & SEEN_INVALID) !== 0 || (sawNestedActive && (mask & SEEN_TERMINAL) !== 0)) {
        recordCandidateState(id, "invalid");
      }
    }
  };

  if (depth >= 4) {
    markAllCandidates("invalid");
    return { states, seenMasks, activeExcluded, invalidExcluded };
  }

  const allowTerminalConfirmation =
    !hasLeadingBlankLine(text) && !options?.disallowTerminalConfirmation;
  const envelope =
    preparsedEnvelope !== undefined ? preparsedEnvelope : parseGatewayJsonEnvelope(text);
  if (envelope) {
    const rootJobRecord = asJsonRecord(envelope.root.job);
    const dataJobRecord =
      envelope.data !== envelope.root ? asJsonRecord(envelope.data.job) : undefined;
    const rootJobMalformed = envelope.root.job !== undefined && rootJobRecord === undefined;
    const dataJobMalformed =
      envelope.data !== envelope.root &&
      envelope.data.job !== undefined &&
      dataJobRecord === undefined;
    const rootJobsMalformed =
      envelope.root.jobs !== undefined && !Array.isArray(envelope.root.jobs);
    const dataJobsMalformed =
      envelope.data !== envelope.root &&
      envelope.data.jobs !== undefined &&
      !Array.isArray(envelope.data.jobs);

    if (
      !envelope.ok ||
      envelope.malformedOutput ||
      rootJobMalformed ||
      dataJobMalformed ||
      rootJobsMalformed ||
      dataJobsMalformed
    ) {
      markAllCandidates("invalid");
    }

    const rawRecords: Array<{
      readonly record: Record<string, unknown>;
      readonly isWrapper: boolean;
    }> = [];
    const seenRecords = new Set<Record<string, unknown>>();
    const pushRecord = (record: Record<string, unknown> | undefined, isWrapper: boolean) => {
      if (!record || seenRecords.has(record)) return;
      seenRecords.add(record);
      rawRecords.push({ record, isWrapper });
    };
    const pushJobsArray = (rawList: unknown) => {
      if (!Array.isArray(rawList)) return;
      for (const entry of rawList) {
        const record = asJsonRecord(entry);
        if (!record) {
          markAllCandidates("invalid");
          continue;
        }
        pushRecord(record, false);
      }
    };

    pushRecord(rootJobRecord, false);
    pushRecord(dataJobRecord, false);
    pushJobsArray(envelope.root.jobs);
    if (envelope.data !== envelope.root) {
      pushJobsArray(envelope.data.jobs);
    }
    pushRecord(envelope.root, true);
    if (envelope.data !== envelope.root) {
      pushRecord(envelope.data, true);
    }

    const allJsonExplicitIds = new Set<string>();
    for (const { record, isWrapper } of rawRecords) {
      if (!hasInvalidRecordIdField(record, isWrapper)) {
        const id = extractValidRecordId(record);
        if (id) allJsonExplicitIds.add(id);
      }
    }

    for (const { record, isWrapper } of rawRecords) {
      const invalidIdField = hasInvalidRecordIdField(record, isWrapper);
      const nonStringJobOutput =
        !isWrapper &&
        record.output !== undefined &&
        record.output !== null &&
        typeof record.output !== "string";
      if (invalidIdField || nonStringJobOutput) {
        markAllCandidates("invalid");
      }
      const explicitRecordId = invalidIdField ? undefined : extractValidRecordId(record);
      const recordFailed =
        !envelope.ok ||
        nonStringJobOutput ||
        (isWrapper && envelope.malformedOutput) ||
        hasExplicitFailureFlag(record) ||
        (hasNonEmptyErrorField(record) && !hasFiniteExitCode(record));
      const jobClass = isWrapper
        ? classifyWrapperState(record)
        : classifyRecordExplicitState(record);
      const recordOutput =
        typeof record.output === "string" && record.output.trim().length > 0
          ? record.output
          : undefined;
      const recordOutputEnvelope =
        recordOutput !== undefined ? parseGatewayJsonEnvelope(recordOutput) : undefined;

      if (!isWrapper && explicitRecordId === undefined) {
        if (jobClass === "active") {
          markAllCandidates("active");
        }
        if (invalidIdField || recordFailed || jobClass === "invalid") {
          markAllCandidates("invalid");
        }
        if (recordOutput !== undefined) {
          const nested = evaluateObservedJobStatesInternal(
            recordOutput,
            candidateIds,
            {
              requireExplicitJobIdForTerminal: true,
              candidateIdSet: baseCandidateSet,
              excludedCandidateIds: excludedSet,
            },
            depth + 1,
            recordOutputEnvelope,
          );
          mergeNestedNonTerminal(nested);
        }
        continue;
      }

      if (!isWrapper && explicitRecordId !== undefined) {
        if (hasCandidate(explicitRecordId)) {
          if (jobClass === "active") {
            recordCandidateState(explicitRecordId, "active");
          }
          if (recordFailed || jobClass === "invalid") {
            recordCandidateState(explicitRecordId, "invalid");
          } else if (
            jobClass !== "active" &&
            (jobClass === "terminal" || (jobClass === "none" && hasFiniteExitCode(record)))
          ) {
            if (allowTerminalConfirmation) {
              recordCandidateState(explicitRecordId, "terminal");
            } else if (depth === 0) {
              recordCandidateState(explicitRecordId, "invalid");
            }
          }
        }
        if (recordOutput !== undefined) {
          if (hasCandidate(explicitRecordId)) {
            const nestedOwn = evaluateObservedJobStatesDetailed(
              recordOutput,
              [explicitRecordId],
              {
                requireExplicitJobIdForTerminal: options?.requireExplicitJobIdForAllStates === true,
              },
              depth + 1,
              recordOutputEnvelope,
            );
            const nestedState = nestedOwn.states.get(explicitRecordId);
            if (nestedState === "active") {
              recordCandidateState(explicitRecordId, "active");
            }
            if (nestedState === "invalid" || nestedOwn.contradictedIds.has(explicitRecordId)) {
              recordCandidateState(explicitRecordId, "invalid");
            }
          }
          const otherCount = effectiveCandidateCount - (hasCandidate(explicitRecordId) ? 1 : 0);
          if (
            otherCount > 0 &&
            (recordOutputEnvelope !== undefined || /job_id:\s*wc_job_/i.test(recordOutput))
          ) {
            const nextExcluded = new Set(excludedSet);
            nextExcluded.add(explicitRecordId);
            const nestedOther = evaluateObservedJobStatesInternal(
              recordOutput,
              candidateIds,
              {
                requireExplicitJobIdForTerminal: true,
                requireExplicitJobIdForAllStates: true,
                candidateIdSet: baseCandidateSet,
                excludedCandidateIds: nextExcluded,
              },
              depth + 1,
              recordOutputEnvelope,
            );
            mergeNestedNonTerminal(nestedOther);
          }
        }
        continue;
      }

      if (isWrapper && explicitRecordId === undefined) {
        const envelopeHasJobsArray =
          Array.isArray(envelope.root.jobs) ||
          (envelope.data !== envelope.root && Array.isArray(envelope.data.jobs));
        const soleCandidateId = effectiveCandidateCount === 1 ? getSoleCandidateId() : undefined;
        if (jobClass === "active") {
          markAllCandidates("active");
        }
        if (recordFailed || jobClass === "invalid") {
          markAllCandidates("invalid");
        } else if (
          jobClass !== "active" &&
          jobClass === "terminal" &&
          !envelopeHasJobsArray &&
          !options?.requireExplicitJobIdForAllStates &&
          !options?.requireExplicitJobIdForTerminal &&
          soleCandidateId !== undefined &&
          allJsonExplicitIds.size === 1 &&
          allJsonExplicitIds.has(soleCandidateId)
        ) {
          if (allowTerminalConfirmation) {
            recordCandidateState(soleCandidateId, "terminal");
          } else if (depth === 0) {
            markAllCandidates("invalid");
          }
        }
        if (recordOutput !== undefined) {
          const singleMissingId =
            soleCandidateId !== undefined &&
            allJsonExplicitIds.size > 0 &&
            !allJsonExplicitIds.has(soleCandidateId);
          const nested = evaluateObservedJobStatesInternal(
            recordOutput,
            candidateIds,
            {
              requireExplicitJobIdForTerminal:
                options?.requireExplicitJobIdForTerminal === true ||
                effectiveCandidateCount > 1 ||
                singleMissingId,
              requireExplicitJobIdForAllStates: options?.requireExplicitJobIdForAllStates,
              candidateIdSet: baseCandidateSet,
              excludedCandidateIds: excludedSet,
            },
            depth + 1,
            recordOutputEnvelope,
          );
          mergeNestedNonTerminal(nested);
        }
        continue;
      }

      if (explicitRecordId !== undefined) {
        if (jobClass === "active") {
          if (hasCandidate(explicitRecordId)) {
            recordCandidateState(explicitRecordId, "active");
          }
          if (allJsonExplicitIds.size > 1) {
            markAllCandidates("active");
          }
        }
        if (recordFailed || jobClass === "invalid") {
          markAllCandidates("invalid");
        } else if (
          jobClass !== "active" &&
          (jobClass === "terminal" || (jobClass === "none" && hasFiniteExitCode(record))) &&
          hasCandidate(explicitRecordId)
        ) {
          if (allowTerminalConfirmation) {
            recordCandidateState(explicitRecordId, "terminal");
          } else if (depth === 0) {
            recordCandidateState(explicitRecordId, "invalid");
          }
        }
        if (recordOutput !== undefined) {
          if (hasCandidate(explicitRecordId)) {
            const nestedOwn = evaluateObservedJobStatesDetailed(
              recordOutput,
              [explicitRecordId],
              {
                requireExplicitJobIdForTerminal: options?.requireExplicitJobIdForAllStates === true,
              },
              depth + 1,
              recordOutputEnvelope,
            );
            const nestedState = nestedOwn.states.get(explicitRecordId);
            if (nestedState === "active") {
              recordCandidateState(explicitRecordId, "active");
            }
            if (nestedState === "invalid" || nestedOwn.contradictedIds.has(explicitRecordId)) {
              recordCandidateState(explicitRecordId, "invalid");
            }
          }
          const otherCount = effectiveCandidateCount - (hasCandidate(explicitRecordId) ? 1 : 0);
          const requireAllExplicitForOther =
            allJsonExplicitIds.size <= 1 || options?.requireExplicitJobIdForAllStates === true;
          if (
            otherCount > 0 &&
            (!requireAllExplicitForOther ||
              recordOutputEnvelope !== undefined ||
              /job_id:\s*wc_job_/i.test(recordOutput))
          ) {
            const nextExcluded = new Set(excludedSet);
            nextExcluded.add(explicitRecordId);
            const nestedOther = evaluateObservedJobStatesInternal(
              recordOutput,
              candidateIds,
              {
                requireExplicitJobIdForTerminal: true,
                requireExplicitJobIdForAllStates: requireAllExplicitForOther,
                candidateIdSet: baseCandidateSet,
                excludedCandidateIds: nextExcluded,
              },
              depth + 1,
              recordOutputEnvelope,
            );
            mergeNestedNonTerminal(nestedOther);
          }
        }
      }
    }
    return { states, seenMasks, activeExcluded, invalidExcluded };
  }

  const scannedBlocks = scanPlainTextHeaderBlocks(text);
  const hasExplicitHeaderIds = scannedBlocks.some((block) => block.explicitIds.length > 0);
  if (hasExplicitHeaderIds) {
    const leadingBlocks = scannedBlocks.filter((block) => block.leadingSection);
    const soleLeadingBlock =
      options?.allowTrailingObserveFooter === true &&
      depth === 0 &&
      allowTerminalConfirmation &&
      effectiveCandidateCount === 1 &&
      !options?.requireExplicitJobIdForAllStates &&
      leadingBlocks.length === 1 &&
      leadingBlocks[0]!.explicitIds.length === 0
        ? leadingBlocks[0]!
        : undefined;
    const leadingTopStatus =
      soleLeadingBlock !== undefined &&
      classifyHeaderState(soleLeadingBlock.lines) === "terminal" &&
      hasHeaderExitCode(soleLeadingBlock.lines) &&
      !hasInvalidStateHeaderLine(soleLeadingBlock.lines) &&
      !hasHeaderGatewayFailureLine(soleLeadingBlock.lines)
        ? extractLeadingTopTerminalStatus(soleLeadingBlock.lines)
        : undefined;
    const textLines = leadingTopStatus !== undefined ? text.split(/\r?\n/) : undefined;
    const soleCandidateId = leadingTopStatus !== undefined ? getSoleCandidateId() : undefined;
    let leadingIdx = -1;
    for (const block of scannedBlocks) {
      if (block.leadingSection) leadingIdx += 1;
      const classified = classifyHeaderState(block.lines);
      const blockInvalid =
        hasInvalidStateHeaderLine(block.lines) ||
        hasHeaderGatewayFailureLine(block.lines) ||
        (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines));
      if (block.leadingSection && block.explicitIds.length === 0) {
        if (classified === "active") {
          markAllCandidates("active");
        }
        if (blockInvalid) {
          markAllCandidates("invalid");
        }
        continue;
      }
      const relevantIds = block.explicitIds.filter((id) => hasCandidate(id));
      if (relevantIds.length === 0) continue;
      const trailingFooterTerminal =
        leadingTopStatus !== undefined &&
        soleCandidateId !== undefined &&
        textLines !== undefined &&
        isVerifiedTrailingObserveFooterBlock(textLines, block, soleCandidateId, leadingTopStatus);
      for (const jobId of relevantIds) {
        if (classified === "active") {
          recordCandidateState(jobId, "active");
        } else if (
          (allowTerminalConfirmation &&
            classified === "terminal" &&
            block.leadingSection &&
            leadingIdx === 0 &&
            !blockInvalid) ||
          trailingFooterTerminal
        ) {
          recordCandidateState(jobId, "terminal");
        } else {
          recordCandidateState(jobId, "invalid");
        }
      }
    }
    return { states, seenMasks, activeExcluded, invalidExcluded };
  }

  if (!options?.requireExplicitJobIdForAllStates) {
    const leadingBlocks = scannedBlocks.filter((block) => block.leadingSection);
    for (const block of leadingBlocks) {
      const hintHeaderIds = extractJobIdsFromHeaderLines(block.lines, {
        allowNextHintFallback: true,
      });
      const hintHeaderIdSet = new Set(hintHeaderIds);
      const classified = classifyHeaderState(block.lines);
      const headerInvalid =
        hasInvalidStateHeaderLine(block.lines) ||
        hasHeaderGatewayFailureLine(block.lines) ||
        (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines));
      if (classified === "active") {
        if (hintHeaderIdSet.size === 0) {
          markAllCandidates("active");
        } else {
          for (const jobId of hintHeaderIdSet) {
            if (hasCandidate(jobId)) {
              recordCandidateState(jobId, "active");
            }
          }
        }
      }
      if (headerInvalid || leadingBlocks.length > 1) {
        markAllCandidates("invalid");
      } else if (
        allowTerminalConfirmation &&
        classified !== "active" &&
        classified === "terminal" &&
        leadingBlocks.length === 1 &&
        effectiveCandidateCount === 1 &&
        !options?.requireExplicitJobIdForTerminal
      ) {
        const soleCandidateId = getSoleCandidateId();
        if (hintHeaderIdSet.has(soleCandidateId) || hintHeaderIdSet.size === 0) {
          recordCandidateState(soleCandidateId, "terminal");
        }
      }
    }
  }
  return { states, seenMasks, activeExcluded, invalidExcluded };
}

function evaluateObservedJobStatesDetailed(
  text: string,
  candidateIds: ReadonlyArray<string>,
  options?: EvaluateObservedJobStatesOptions,
  depth = 0,
  preparsedEnvelope?: GatewayJsonEnvelope,
): {
  readonly states: ReadonlyMap<string, EvaluatedObservedJobState>;
  readonly contradictedIds: ReadonlySet<string>;
} {
  const internal = evaluateObservedJobStatesInternal(
    text,
    candidateIds,
    options,
    depth,
    preparsedEnvelope,
  );
  if (internal.activeExcluded !== undefined || internal.invalidExcluded !== undefined) {
    const baseCandidateSet = options?.candidateIdSet ?? new Set(candidateIds);
    const excludedSet = options?.excludedCandidateIds;
    for (const candidateId of baseCandidateSet) {
      if (excludedSet?.has(candidateId)) continue;
      if (internal.activeExcluded !== undefined && !internal.activeExcluded.has(candidateId)) {
        internal.seenMasks.set(
          candidateId,
          (internal.seenMasks.get(candidateId) ?? 0) | SEEN_ACTIVE,
        );
        mergeEvaluatedJobState(internal.states, candidateId, "active");
      }
      if (internal.invalidExcluded !== undefined && !internal.invalidExcluded.has(candidateId)) {
        internal.seenMasks.set(
          candidateId,
          (internal.seenMasks.get(candidateId) ?? 0) | SEEN_INVALID,
        );
        mergeEvaluatedJobState(internal.states, candidateId, "invalid");
      }
    }
  }
  const contradictedIds = new Set<string>();
  for (const [id, mask] of internal.seenMasks.entries()) {
    if (
      (mask & SEEN_INVALID) !== 0 ||
      ((mask & SEEN_ACTIVE) !== 0 && (mask & SEEN_TERMINAL) !== 0)
    ) {
      contradictedIds.add(id);
    }
  }
  return { states: internal.states, contradictedIds };
}

function evaluateObservedJobStates(
  text: string,
  candidateIds: ReadonlyArray<string>,
  options?: EvaluateObservedJobStatesOptions,
  depth = 0,
  preparsedEnvelope?: GatewayJsonEnvelope,
): ReadonlyMap<string, EvaluatedObservedJobState> {
  return evaluateObservedJobStatesDetailed(text, candidateIds, options, depth, preparsedEnvelope)
    .states;
}

const MCP_RESULT_META_KEYS = new Set([
  "content",
  "structuredContent",
  "_meta",
  "isError",
  "is_error",
]);
const MCP_CONTENT_ITEM_META_KEYS = new Set(["type", "text", "annotations", "_meta"]);

interface McpResultRepresentations {
  readonly malformed: boolean;
  readonly textItems: ReadonlyArray<string>;
  readonly joinedText: string;
  readonly structuredJsonPayloads: ReadonlyArray<string>;
  readonly structuredContentJson?: string | undefined;
  readonly getEnvelope: (text: string) => GatewayJsonEnvelope;
}

function hasPlainTextControlErrorEnvelope(text: string, isJsonEnvelope?: boolean): boolean {
  if (isJsonEnvelope ?? parseGatewayJsonEnvelope(text) !== undefined) return false;
  return scanPlainTextHeaderBlocks(text).some(
    (block) =>
      block.leadingSection &&
      (hasHeaderGatewayFailureLine(block.lines) ||
        (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines))),
  );
}

function canCoalesceSplitPlainTextHeader(prev: string, curr: string): boolean {
  const prevTrimmed = prev.trim();
  const currTrimmed = curr.trim();
  if (
    prevTrimmed.length === 0 ||
    currTrimmed.length === 0 ||
    prevTrimmed.startsWith("{") ||
    prevTrimmed.startsWith("[") ||
    currTrimmed.startsWith("{") ||
    currTrimmed.startsWith("[") ||
    /^\s*\r?\n/.test(prev) ||
    /\r?\n\s*\r?\n\s*$/.test(prev) ||
    /^\s*\r?\n/.test(curr)
  ) {
    return false;
  }
  const prevLines = prev.replace(/\r?\n$/, "").split(/\r?\n/);
  if (
    prevLines.some((line) => line.trim().length === 0) ||
    extractLeadingHeaderBlock(prevLines).length !== prevLines.length
  ) {
    return false;
  }
  const currLines = curr.split(/\r?\n/);
  const currHeaderLines = extractLeadingHeaderBlock(currLines);
  if (currHeaderLines.length === 0) return false;
  if (
    hasHeaderGatewayFailureLine(prevLines) ||
    hasHeaderGatewayFailureLine(currHeaderLines) ||
    hasNonEmptyHeaderErrorLine(prevLines) ||
    hasNonEmptyHeaderErrorLine(currHeaderLines) ||
    hasInvalidStateHeaderLine(prevLines) ||
    hasInvalidStateHeaderLine(currHeaderLines) ||
    (classifyHeaderState(prevLines) !== undefined &&
      classifyHeaderState(currHeaderLines) !== undefined)
  ) {
    return false;
  }
  const combinedHeaderLines = [...prevLines, ...currHeaderLines];
  return (
    extractLeadingHeaderBlock(combinedHeaderLines).length === combinedHeaderLines.length &&
    !hasInvalidStateHeaderLine(combinedHeaderLines)
  );
}

function coalescePlainTextContentItems(rawItems: ReadonlyArray<string>): ReadonlyArray<string> {
  const coalesced: string[] = [];
  for (const item of rawItems) {
    const lastIdx = coalesced.length - 1;
    if (lastIdx >= 0 && canCoalesceSplitPlainTextHeader(coalesced[lastIdx]!, item)) {
      coalesced[lastIdx] = `${coalesced[lastIdx]!.replace(/\r?\n$/, "")}\n${item}`;
    } else {
      coalesced.push(item);
    }
  }
  return coalesced;
}

function inspectMcpResultRepresentations(
  result: Readonly<Record<string, unknown>>,
): McpResultRepresentations {
  let malformed = false;
  const rawTextItems: string[] = [];
  const structuredJsonPayloads: string[] = [];
  let structuredContentJson: string | undefined;
  const envelopeCache = new Map<string, GatewayJsonEnvelope>();
  const getEnvelope = (text: string): GatewayJsonEnvelope => {
    if (envelopeCache.has(text)) return envelopeCache.get(text);
    const parsed = parseGatewayJsonEnvelope(text);
    envelopeCache.set(text, parsed);
    return parsed;
  };
  if (!Array.isArray(result.content)) {
    malformed = true;
  } else {
    for (const entry of result.content) {
      const rec = asJsonRecord(entry);
      if (!rec) {
        malformed = true;
        continue;
      }
      if ((rec.type !== undefined && rec.type !== "text") || typeof rec.text !== "string") {
        malformed = true;
      }
      if (typeof rec.text === "string") {
        rawTextItems.push(rec.text);
        const trimmedItem = rec.text.trim();
        if (
          (trimmedItem.startsWith("{") || trimmedItem.startsWith("[")) &&
          getEnvelope(rec.text) === undefined
        ) {
          malformed = true;
        }
      }
      const extraItemFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (!MCP_CONTENT_ITEM_META_KEYS.has(k) && v !== undefined) {
          extraItemFields[k] = v;
        }
      }
      if (Object.keys(extraItemFields).length > 0) {
        structuredJsonPayloads.push(JSON.stringify(extraItemFields));
      }
    }
  }
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    const sc = asJsonRecord(result.structuredContent);
    if (!sc) {
      malformed = true;
    } else {
      structuredContentJson = JSON.stringify(sc);
      structuredJsonPayloads.push(structuredContentJson);
    }
  }
  const outerFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(result)) {
    if (!MCP_RESULT_META_KEYS.has(k) && v !== undefined) {
      outerFields[k] = v;
    }
  }
  if (Object.keys(outerFields).length > 0) {
    structuredJsonPayloads.push(JSON.stringify(outerFields));
  }
  const textItems = coalescePlainTextContentItems(rawTextItems);
  return {
    malformed,
    textItems,
    joinedText: textItems.join("\n"),
    structuredJsonPayloads,
    structuredContentJson,
    getEnvelope,
  };
}

function evaluateMcpResultObservedJobStatesDetailed(
  result: Readonly<Record<string, unknown>>,
  candidateIds: ReadonlyArray<string>,
  options?: EvaluateObservedJobStatesOptions,
  precomputedRepr?: McpResultRepresentations,
): {
  readonly states: ReadonlyMap<string, EvaluatedObservedJobState>;
  readonly contradictedIds: ReadonlySet<string>;
  readonly malformed: boolean;
  readonly hasEnvelopeFailure: boolean;
  readonly repr: McpResultRepresentations;
} {
  const repr = precomputedRepr ?? inspectMcpResultRepresentations(result);
  let hasEnvelopeFailure = false;
  for (const payloadText of [...repr.textItems, ...repr.structuredJsonPayloads]) {
    if (payloadText.trim().length === 0) continue;
    const env = repr.getEnvelope(payloadText);
    if (env !== undefined) {
      if (!env.ok || env.malformedOutput) {
        hasEnvelopeFailure = true;
      }
    } else if (hasPlainTextControlErrorEnvelope(payloadText, false)) {
      hasEnvelopeFailure = true;
    }
  }
  const states = new Map<string, EvaluatedObservedJobState>();
  const contradictedIds = new Set<string>();
  if (candidateIds.length === 0) {
    return {
      states,
      contradictedIds,
      malformed: repr.malformed,
      hasEnvelopeFailure,
      repr,
    };
  }
  const baseCandidateSet = options?.candidateIdSet ?? new Set(candidateIds);
  const excludedSet = options?.excludedCandidateIds;
  const inputsToEvaluate: Array<{
    readonly text: string;
    readonly disallowTerminalConfirmation: boolean;
  }> = [];
  for (let itemIndex = 0; itemIndex < repr.textItems.length; itemIndex += 1) {
    const itemText = repr.textItems[itemIndex]!;
    if (itemText.trim().length === 0) continue;
    inputsToEvaluate.push({
      text: itemText,
      disallowTerminalConfirmation: itemIndex !== 0 || hasLeadingBlankLine(itemText),
    });
  }
  for (const jsonStr of repr.structuredJsonPayloads) {
    inputsToEvaluate.push({ text: jsonStr, disallowTerminalConfirmation: false });
  }

  const seenMasks = new Map<string, number>();
  let activeExcluded: Set<string> | undefined;
  let invalidExcluded: Set<string> | undefined = repr.malformed ? new Set<string>() : undefined;
  for (const evalEntry of inputsToEvaluate) {
    const itemOptions = evalEntry.disallowTerminalConfirmation
      ? { ...options, disallowTerminalConfirmation: true }
      : options;
    const internal = evaluateObservedJobStatesInternal(
      evalEntry.text,
      candidateIds,
      itemOptions,
      0,
      repr.getEnvelope(evalEntry.text),
    );
    for (const [id, mask] of internal.seenMasks.entries()) {
      seenMasks.set(id, (seenMasks.get(id) ?? 0) | mask);
    }
    for (const [id, st] of internal.states.entries()) {
      mergeEvaluatedJobState(states, id, st);
    }
    if (internal.activeExcluded !== undefined) {
      activeExcluded = mergeBroadcastExclusion(activeExcluded, internal.activeExcluded);
    }
    if (internal.invalidExcluded !== undefined) {
      invalidExcluded = mergeBroadcastExclusion(invalidExcluded, internal.invalidExcluded);
    }
  }
  if (activeExcluded !== undefined || invalidExcluded !== undefined) {
    for (const candidateId of baseCandidateSet) {
      if (excludedSet?.has(candidateId)) continue;
      if (activeExcluded !== undefined && !activeExcluded.has(candidateId)) {
        seenMasks.set(candidateId, (seenMasks.get(candidateId) ?? 0) | SEEN_ACTIVE);
        mergeEvaluatedJobState(states, candidateId, "active");
      }
      if (invalidExcluded !== undefined && !invalidExcluded.has(candidateId)) {
        seenMasks.set(candidateId, (seenMasks.get(candidateId) ?? 0) | SEEN_INVALID);
        mergeEvaluatedJobState(states, candidateId, "invalid");
      }
    }
  }
  for (const [id, mask] of seenMasks.entries()) {
    if (
      (mask & SEEN_INVALID) !== 0 ||
      ((mask & SEEN_ACTIVE) !== 0 && (mask & SEEN_TERMINAL) !== 0)
    ) {
      contradictedIds.add(id);
    }
  }
  return {
    states,
    contradictedIds,
    malformed: repr.malformed,
    hasEnvelopeFailure,
    repr,
  };
}

const LIST_JOBS_ROW_PATTERN =
  /^(wc_job_[A-Za-z0-9_-]+)\s*\|\s*(running|pending|queued|agent_queued|started|starting|in_progress|stopping|stop_requested|cancelling|canceling|completed|stopped|failed|cancelled|canceled|timed_out|timeout|exited|lost)(?:\s*\||\s*$)/i;
const LIST_JOBS_METADATA_PATTERN =
  /^(elapsed_secs|kind|project|command_execution_state|session_id|ssh_resource|recovery_state|recovered_after_server_restart|reconciled_at|recovery_reason_code|recovery_reason|failure_kind|state_changed|activity|validation|build_artifacts|count|matched_count|matchedCount|truncated|continuation|cursor|next_cursor|nextCursor|next_page_token|nextPageToken|has_more|hasMore|status|exit_code|is_error|isError|ok|success):\s*(.*)$/i;
const LIST_JOBS_ROW_ONLY_KEYS = new Set([
  "command_execution_state",
  "session_id",
  "ssh_resource",
  "recovery_state",
  "recovered_after_server_restart",
  "reconciled_at",
  "recovery_reason_code",
  "recovery_reason",
  "failure_kind",
  "state_changed",
  "activity",
  "validation",
  "build_artifacts",
]);
const LIST_JOBS_NESTED_ROW_KEYS = new Set(["activity", "validation", "build_artifacts"]);
const LIST_JOBS_NESTED_LINE_PATTERN = /^ {2,}(?:\[\d+\]|\[\]|[A-Za-z_][A-Za-z0-9_]*:(?:\s.*)?)$/;
const LIST_CURSOR_KEYS = [
  "continuation",
  "cursor",
  "next_cursor",
  "nextCursor",
  "next_page_token",
  "nextPageToken",
] as const;
const matchedOf = (r: Readonly<Record<string, unknown>>) => r.matched_count ?? r.matchedCount;
const allowedStatusFilter = (v: string, runOnly: boolean) =>
  /^all$/i.test(v.trim()) || (runOnly && /^running$/i.test(v.trim()));

function isFailedListEnvelope(
  record: Readonly<Record<string, unknown>>,
  proj: string,
  runOnly = false,
): boolean {
  if (
    hasExplicitFailureFlag(record) ||
    (record.exit_code !== undefined && record.exit_code !== null && record.exit_code !== 0) ||
    (record.exitCode !== undefined && record.exitCode !== null && record.exitCode !== 0) ||
    hasNonEmptyErrorField(record)
  ) {
    return true;
  }
  if (
    record.project != null &&
    (typeof record.project !== "string" || record.project.trim() !== proj)
  ) {
    return true;
  }
  for (const key of ["status", "state", "command_execution_state"] as const) {
    const val = record[key];
    if (val === undefined || val === null) continue;
    if (typeof val !== "string" || !/^(?:ok|success|succeeded|completed)$/i.test(val.trim())) {
      return true;
    }
  }
  if (
    record.matched_count != null &&
    record.matchedCount != null &&
    String(record.matched_count).trim() !== String(record.matchedCount).trim()
  ) {
    return true;
  }
  for (const key of ["truncated", "has_more", "hasMore"] as const) {
    const val = record[key];
    if (val !== undefined && val !== null && typeof val !== "boolean") {
      return true;
    }
  }
  for (const key of LIST_CURSOR_KEYS) {
    const val = record[key];
    if (val !== undefined && val !== null && typeof val !== "string") {
      return true;
    }
  }
  for (const key of ["status_filter", "statusFilter"] as const) {
    const val = record[key];
    if (val != null && (typeof val !== "string" || !allowedStatusFilter(val, runOnly))) return true;
  }
  for (const key of ["filter", "filters"] as const) {
    const val = record[key];
    if (val == null) continue;
    if (typeof val === "string") {
      if (!allowedStatusFilter(val, runOnly)) return true;
      continue;
    }
    const filterRec = asJsonRecord(val);
    if (!filterRec) return true;
    for (const [fKey, fVal] of Object.entries(filterRec)) {
      if (fVal == null) continue;
      if (fKey === "project" && typeof fVal === "string" && fVal.trim() === proj) continue;
      if (
        (fKey === "status" || fKey === "state") &&
        typeof fVal === "string" &&
        allowedStatusFilter(fVal, runOnly)
      ) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function hasContradictoryMatchedCount(
  rawValue: unknown,
  rowCount: number,
  truncated: boolean,
): boolean {
  if (rawValue === undefined || rawValue === null) return false;
  let expected: number;
  if (typeof rawValue === "number") {
    if (!Number.isInteger(rawValue) || rawValue < 0) return true;
    expected = rawValue;
  } else if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!/^\d+$/.test(trimmed)) return true;
    expected = Number(trimmed);
  } else {
    return true;
  }
  return truncated ? expected < rowCount : expected !== rowCount;
}

function isTruncatedListEnvelope(record: Readonly<Record<string, unknown>>): boolean {
  return (
    record.truncated === true ||
    record.has_more === true ||
    record.hasMore === true ||
    LIST_CURSOR_KEYS.some((k) => record[k] != null && record[k] !== "")
  );
}

function parsePlainListJobsText(
  sourceText: string,
  proj: string,
  runOnly = false,
): {
  readonly available: true;
  readonly ok: boolean;
  readonly truncated: boolean;
  readonly ids: ReadonlyArray<string>;
  readonly totalRowCount: number;
} {
  const ids: string[] = [];
  const seenIds = new Set<string>();
  const seenTerminalIds = new Set<string>();
  let truncated = false;
  let sawRow = false;
  let totalRowCount = 0;
  let sawNoJobs = false;
  let countRaw: string | undefined;
  let matchedCountRaw: string | undefined;
  let lastRow:
    | {
        readonly status: string;
        readonly state: "active" | "terminal";
        sawExecState: boolean;
      }
    | undefined;
  let inNestedRowField = false;
  for (const rawLine of sourceText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      inNestedRowField = false;
      continue;
    }
    if (inNestedRowField && rawLine.startsWith("  ")) {
      if (!LIST_JOBS_NESTED_LINE_PATTERN.test(rawLine)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      }
      continue;
    }
    inNestedRowField = false;
    const rowMatch = LIST_JOBS_ROW_PATTERN.exec(trimmed);
    if (rowMatch?.[1] && rowMatch[2]) {
      const id = rowMatch[1];
      if (!isValidRemoteJobId(id)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      }
      sawRow = true;
      totalRowCount += 1;
      const state = rowMatch[2].toLowerCase();
      if (ACTIVE_STATES.has(state) || state === "started") {
        if (seenTerminalIds.has(id)) {
          return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
        if (!seenIds.has(id)) {
          seenIds.add(id);
          ids.push(id);
        }
        lastRow = { status: state, state: "active", sawExecState: false };
      } else if (TERMINAL_STATES.has(state)) {
        if (seenIds.has(id)) {
          return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
        seenTerminalIds.add(id);
        lastRow = { status: state, state: "terminal", sawExecState: false };
      } else {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      }
      continue;
    }
    if (/^no jobs\.?$/i.test(trimmed)) {
      sawNoJobs = true;
      lastRow = undefined;
      continue;
    }
    const metaMatch = LIST_JOBS_METADATA_PATTERN.exec(trimmed);
    if (metaMatch?.[1]) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2]?.trim() ?? "";
      if (LIST_JOBS_ROW_ONLY_KEYS.has(key)) {
        if (!lastRow) {
          return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
        if (key === "command_execution_state") {
          if (lastRow.sawExecState) {
            return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
          }
          lastRow.sawExecState = true;
          const normalized = val.toLowerCase();
          const valid =
            lastRow.state === "active"
              ? ACTIVE_STATES.has(normalized)
              : isConsistentObserveFooterTerminalState(lastRow.status, normalized);
          if (!valid) {
            return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
          }
        } else if (key === "recovery_state") {
          if (!val || (lastRow.state === "terminal" && /^recovering$/i.test(val))) {
            return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
          }
        } else if (key === "recovered_after_server_restart") {
          if (!/^(?:true|false)$/i.test(val)) {
            return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
          }
        } else if (LIST_JOBS_NESTED_ROW_KEYS.has(key) && val === "") {
          inNestedRowField = true;
        }
        continue;
      }
      if (key === "truncated" || key === "has_more" || key === "hasmore") {
        if (/^true$/i.test(val)) {
          truncated = true;
        } else if (!/^false$/i.test(val)) {
          return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
      } else if (
        LIST_CURSOR_KEYS.some((k) => k.toLowerCase() === key) &&
        val !== "" &&
        !/^(?:null|none)$/i.test(val)
      ) {
        truncated = true;
      } else if (
        key === "status" &&
        !/^(?:ok|success|succeeded|completed)$/i.test(val) &&
        !(runOnly && /^running$/i.test(val))
      ) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      } else if (key === "exit_code" && !/^0$/.test(val)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      } else if ((key === "is_error" || key === "iserror") && !/^false$/i.test(val)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      } else if ((key === "ok" || key === "success") && !/^true$/i.test(val)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      } else if (key === "project" && val !== proj) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      } else if (key === "count") {
        if (countRaw !== undefined && countRaw !== val) {
          return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
        countRaw = val;
      } else if (key === "matched_count" || key === "matchedcount") {
        if (matchedCountRaw !== undefined && matchedCountRaw !== val) {
          return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
        matchedCountRaw = val;
      }
      continue;
    }
    return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
  }
  if ((!sawRow && !sawNoJobs) || (sawRow && sawNoJobs)) {
    return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
  }
  if (
    (sawNoJobs &&
      (hasContradictoryMatchedCount(matchedCountRaw, 0, false) ||
        hasContradictoryMatchedCount(countRaw, 0, false))) ||
    (sawRow &&
      (hasContradictoryMatchedCount(matchedCountRaw, totalRowCount, truncated) ||
        hasContradictoryMatchedCount(countRaw, totalRowCount, false)))
  ) {
    return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
  }
  return { available: true, ok: true, truncated, ids, totalRowCount };
}

function parseJsonJobsArray(
  rawJobs: ReadonlyArray<unknown>,
  expectedProject: string,
): { readonly ok: true; readonly ids: ReadonlyArray<string> } | { readonly ok: false } {
  const ids: string[] = [];
  const seenIds = new Set<string>();
  const seenTerminalIds = new Set<string>();
  for (const rawJob of rawJobs) {
    const record = asJsonRecord(rawJob);
    const invalidId = hasInvalidRecordIdField(record, false);
    const id = invalidId ? undefined : extractValidRecordId(record);
    let jobState = classifyRecordExplicitState(record);
    if (
      jobState === "invalid" &&
      record &&
      typeof record.status === "string" &&
      typeof record.command_execution_state === "string" &&
      (record.state === undefined || record.state === null)
    ) {
      const normalizedStatus = record.status.trim().toLowerCase();
      const normalizedExec = record.command_execution_state.trim().toLowerCase();
      if (
        TERMINAL_STATES.has(normalizedStatus) &&
        isConsistentObserveFooterTerminalState(normalizedStatus, normalizedExec)
      ) {
        jobState = "terminal";
      }
    }
    if (
      jobState === "terminal" &&
      record &&
      typeof record.recovery_state === "string" &&
      /^recovering$/i.test(record.recovery_state.trim())
    ) {
      jobState = "invalid";
    }
    if (
      !record ||
      invalidId ||
      !id ||
      (record.project !== undefined &&
        record.project !== null &&
        (typeof record.project !== "string" || record.project.trim() !== expectedProject)) ||
      hasExplicitFailureFlag(record) ||
      (hasNonEmptyErrorField(record) && !hasFiniteExitCode(record)) ||
      (jobState !== "active" && jobState !== "terminal")
    ) {
      return { ok: false };
    }
    if (jobState === "active") {
      if (seenTerminalIds.has(id)) return { ok: false };
      if (!seenIds.has(id)) {
        seenIds.add(id);
        ids.push(id);
      }
    } else {
      if (seenIds.has(id)) return { ok: false };
      seenTerminalIds.add(id);
    }
  }
  return { ok: true, ids };
}

function parseSingleListJobsPayload(
  text: string,
  proj: string,
  runOnly = false,
): {
  readonly ok: boolean;
  readonly truncated: boolean;
  readonly ids: ReadonlyArray<string>;
  readonly totalRowCount: number;
} {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
    }
    const root = asJsonRecord(parsedJson);
    if (!root || isFailedListEnvelope(root, proj, runOnly) || root.job !== undefined) {
      return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
    }
    const outerTruncated = isTruncatedListEnvelope(root);
    if (typeof root.output === "string") {
      const inner = parsePlainListJobsText(root.output, proj, runOnly);
      const combinedTruncated = outerTruncated || inner.truncated;
      if (
        !inner.ok ||
        hasContradictoryMatchedCount(matchedOf(root), inner.totalRowCount, combinedTruncated)
      ) {
        return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
      }
      if (root.jobs !== undefined) {
        if (!Array.isArray(root.jobs)) {
          return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
        const parsedRootJobs = parseJsonJobsArray(root.jobs, proj);
        const innerIdSet = new Set(inner.ids);
        if (
          !parsedRootJobs.ok ||
          inner.totalRowCount !== root.jobs.length ||
          parsedRootJobs.ids.length !== inner.ids.length ||
          !parsedRootJobs.ids.every((id) => innerIdSet.has(id))
        ) {
          return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
      }
      return {
        ok: true,
        truncated: combinedTruncated,
        ids: inner.ids,
        totalRowCount: inner.totalRowCount,
      };
    }
    if (
      root.output !== undefined &&
      typeof root.output !== "string" &&
      asJsonRecord(root.output) === undefined
    ) {
      return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
    }
    const data = asJsonRecord(root.output) ?? root;
    if (
      (data !== root &&
        (isFailedListEnvelope(data, proj, runOnly) ||
          data.job !== undefined ||
          root.jobs !== undefined)) ||
      !Array.isArray(data.jobs)
    ) {
      return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
    }
    const finalTruncated = outerTruncated || isTruncatedListEnvelope(data);
    if (
      hasContradictoryMatchedCount(matchedOf(data), data.jobs.length, finalTruncated) ||
      (data !== root &&
        hasContradictoryMatchedCount(matchedOf(root), data.jobs.length, finalTruncated))
    ) {
      return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
    }
    const parsedJobs = parseJsonJobsArray(data.jobs, proj);
    if (!parsedJobs.ok) {
      return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
    }
    if (data !== root && data.output !== undefined) {
      if (typeof data.output !== "string") {
        return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
      }
      const nestedText = parsePlainListJobsText(data.output, proj, runOnly);
      const nestedIdSet = new Set(nestedText.ids);
      const combinedTruncated = finalTruncated || nestedText.truncated;
      if (
        !nestedText.ok ||
        hasContradictoryMatchedCount(matchedOf(data), data.jobs.length, combinedTruncated) ||
        hasContradictoryMatchedCount(matchedOf(root), data.jobs.length, combinedTruncated) ||
        nestedText.totalRowCount !== data.jobs.length ||
        parsedJobs.ids.length !== nestedText.ids.length ||
        !parsedJobs.ids.every((id) => nestedIdSet.has(id))
      ) {
        return { ok: false, truncated: false, ids: [], totalRowCount: 0 };
      }
      return {
        ok: true,
        truncated: combinedTruncated,
        ids: parsedJobs.ids,
        totalRowCount: data.jobs.length,
      };
    }
    return {
      ok: true,
      truncated: finalTruncated,
      ids: parsedJobs.ids,
      totalRowCount: data.jobs.length,
    };
  }

  const plain = parsePlainListJobsText(text, proj, runOnly);
  return {
    ok: plain.ok,
    truncated: plain.truncated,
    ids: plain.ids,
    totalRowCount: plain.totalRowCount,
  };
}

function parseListJobs(
  result: Readonly<Record<string, unknown>>,
  proj: string,
  runOnly = false,
): {
  readonly available: true;
  readonly ok: boolean;
  readonly truncated: boolean;
  readonly ids: ReadonlyArray<string>;
} {
  if (
    isControlMcpResultFailure(result, { rejectNonZeroExit: true }) ||
    isFailedListEnvelope(result, proj, runOnly) ||
    result.job !== undefined ||
    (result.output !== undefined && result.output !== null) ||
    !Array.isArray(result.content) ||
    result.content.length === 0
  ) {
    return { available: true, ok: false, truncated: false, ids: [] };
  }
  const contentTexts: string[] = [];
  for (const entry of result.content) {
    const rec = asJsonRecord(entry);
    if (!rec || (rec.type !== undefined && rec.type !== "text") || typeof rec.text !== "string") {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    for (const key of Object.keys(rec)) {
      if (!MCP_CONTENT_ITEM_META_KEYS.has(key) && rec[key] !== undefined) {
        return { available: true, ok: false, truncated: false, ids: [] };
      }
    }
    contentTexts.push(rec.text);
  }
  const nonEmptyTexts = contentTexts.filter((t) => t.trim().length > 0);
  if (nonEmptyTexts.length === 0) {
    return { available: true, ok: false, truncated: false, ids: [] };
  }

  const sources: Array<{
    readonly truncated: boolean;
    readonly ids: ReadonlyArray<string>;
    readonly totalRowCount: number;
  }> = [];

  if (
    nonEmptyTexts.length > 1 &&
    !nonEmptyTexts.some((t) => {
      const tr = t.trim();
      return tr.startsWith("{") || tr.startsWith("[");
    })
  ) {
    const parsed = parseSingleListJobsPayload(nonEmptyTexts.join("\n"), proj, runOnly);
    if (!parsed.ok) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    sources.push(parsed);
  } else {
    for (const itemText of nonEmptyTexts) {
      const parsed = parseSingleListJobsPayload(itemText, proj, runOnly);
      if (!parsed.ok) {
        return { available: true, ok: false, truncated: false, ids: [] };
      }
      sources.push(parsed);
    }
  }

  if (result.jobs !== undefined) {
    if (!Array.isArray(result.jobs)) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    const parsedOuterJobs = parseJsonJobsArray(result.jobs, proj);
    if (!parsedOuterJobs.ok) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    sources.push({
      truncated: false,
      ids: parsedOuterJobs.ids,
      totalRowCount: result.jobs.length,
    });
  }

  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    const sc = asJsonRecord(result.structuredContent);
    if (!sc) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    const scParsed = parseSingleListJobsPayload(JSON.stringify(sc), proj, runOnly);
    if (!scParsed.ok) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    sources.push(scParsed);
  }

  const primary = sources[0]!;
  const primaryIdSet = new Set(primary.ids);
  for (let i = 1; i < sources.length; i += 1) {
    const s = sources[i]!;
    if (
      s.totalRowCount !== primary.totalRowCount ||
      s.ids.length !== primary.ids.length ||
      !s.ids.every((id) => primaryIdSet.has(id))
    ) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
  }

  const finalTruncated = isTruncatedListEnvelope(result) || sources.some((s) => s.truncated);
  if (hasContradictoryMatchedCount(matchedOf(result), primary.totalRowCount, finalTruncated)) {
    return { available: true, ok: false, truncated: false, ids: [] };
  }
  return {
    available: true,
    ok: true,
    truncated: finalTruncated,
    ids: primary.ids,
  };
}

function isPureTransientControlError(
  text: string,
  envelope: GatewayJsonEnvelope | undefined,
  requestedIdSet?: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth >= 4) return false;
  if (!envelope) {
    const trimmed = text.trim();
    if (trimmed.length === 0) return false;
    if (
      trimmed.startsWith("{") ||
      trimmed.startsWith("[") ||
      /"(?:job_id|id|command_execution_state|status|state|exit_code|exitCode|jobs|job|ok|isError|is_error)"\s*:/i.test(
        text,
      )
    ) {
      return false;
    }
    const blocks = scanPlainTextHeaderBlocks(text);
    if (blocks.length === 0) return true;
    let sawNonEmptyErrorLine = false;
    for (const block of blocks) {
      const hasPlainStateLine = block.lines.some((line) => {
        const lineTrimmed = line.trim();
        return (
          TOP_STATUS_HEADER_PATTERN.test(lineTrimmed) ||
          /^(?:command_execution_state|status|state):/i.test(lineTrimmed)
        );
      });
      if (
        hasInvalidStateHeaderLine(block.lines) ||
        classifyHeaderState(block.lines) !== undefined ||
        hasPlainStateLine ||
        hasHeaderExitCode(block.lines)
      ) {
        return false;
      }
      if (hasNonEmptyHeaderErrorLine(block.lines)) {
        sawNonEmptyErrorLine = true;
      }
      if (requestedIdSet !== undefined) {
        for (const id of block.explicitIds) {
          if (!requestedIdSet.has(id)) return false;
        }
      }
    }
    return sawNonEmptyErrorLine;
  }
  if (envelope.ok || envelope.malformedOutput) return false;
  const records =
    envelope.data !== envelope.root ? [envelope.root, envelope.data] : [envelope.root];
  let sawErrorOrNested = false;
  for (const rec of records) {
    if (hasInvalidRecordIdField(rec, true)) return false;
    const explicitId = extractValidRecordId(rec);
    if (
      explicitId !== undefined &&
      requestedIdSet !== undefined &&
      !requestedIdSet.has(explicitId)
    ) {
      return false;
    }
    if (
      rec.job !== undefined ||
      rec.jobs !== undefined ||
      rec.command_execution_state !== undefined ||
      rec.status !== undefined ||
      rec.state !== undefined ||
      rec.exit_code !== undefined ||
      rec.exitCode !== undefined ||
      (rec.output !== undefined && rec.output !== null && typeof rec.output !== "string")
    ) {
      return false;
    }
    if (hasNonEmptyErrorField(rec)) {
      sawErrorOrNested = true;
    }
    if (typeof rec.output === "string" && rec.output.trim().length > 0) {
      const nestedEnv = parseGatewayJsonEnvelope(rec.output);
      if (!isPureTransientControlError(rec.output, nestedEnv, requestedIdSet, depth + 1)) {
        return false;
      }
      sawErrorOrNested = true;
    }
  }
  return sawErrorOrNested;
}

function hasDisqualifyingControlErrorResultFields(
  result: Readonly<Record<string, unknown>>,
  repr: McpResultRepresentations,
  requestedIdSet?: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(result.content)) return true;
  for (const item of result.content) {
    const rec = asJsonRecord(item);
    if (!rec) return true;
    if ((rec.type !== undefined && rec.type !== "text") || typeof rec.text !== "string") {
      return true;
    }
    for (const key of Object.keys(rec)) {
      if (!MCP_CONTENT_ITEM_META_KEYS.has(key) && rec[key] !== undefined) {
        return true;
      }
    }
  }
  const topRecord = result as Record<string, unknown>;
  if (hasInvalidRecordIdField(topRecord, true)) return true;
  const explicitId = extractValidRecordId(topRecord);
  if (explicitId !== undefined && requestedIdSet !== undefined && !requestedIdSet.has(explicitId)) {
    return true;
  }
  if (
    result.job !== undefined ||
    result.jobs !== undefined ||
    result.command_execution_state !== undefined ||
    result.status !== undefined ||
    result.state !== undefined ||
    result.exit_code !== undefined ||
    result.exitCode !== undefined ||
    (result.output !== undefined && result.output !== null)
  ) {
    return true;
  }
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    if (repr.structuredContentJson === undefined) return true;
    if (
      !isPureTransientControlError(
        repr.structuredContentJson,
        repr.getEnvelope(repr.structuredContentJson),
        requestedIdSet,
        1,
      )
    ) {
      return true;
    }
  }
  return false;
}

function isPureTransientControlResult(
  result: Readonly<Record<string, unknown>>,
  repr: McpResultRepresentations,
  requestedIdSet?: ReadonlySet<string>,
): boolean {
  if (repr.malformed || hasDisqualifyingControlErrorResultFields(result, repr, requestedIdSet)) {
    return false;
  }
  const nonEmptyItems = repr.textItems.filter((t) => t.trim().length > 0);
  const hasOuterError = isControlMcpResultFailure(result);
  const hasStructuredTransientError =
    result.structuredContent !== undefined && result.structuredContent !== null;
  if (nonEmptyItems.length === 0) {
    return hasOuterError || hasStructuredTransientError;
  }
  for (const itemText of nonEmptyItems) {
    const env = repr.getEnvelope(itemText);
    const hasErrorEnvelope =
      hasOuterError ||
      env?.ok === false ||
      hasPlainTextControlErrorEnvelope(itemText, env !== undefined);
    if (!hasErrorEnvelope || !isPureTransientControlError(itemText, env, requestedIdSet, 0)) {
      return false;
    }
  }
  return true;
}

export function createRemoteJobTracker(input: {
  readonly binding: RemoteBinding;
  readonly rawToolNames: ReadonlySet<string>;
  readonly canDiscoverJobs?: (() => boolean) | undefined;
  readonly sendControl: (
    method: string,
    params: unknown,
    timeoutMs: number,
    options?: RemoteControlCallOptions,
  ) => Promise<Record<string, unknown>>;
  readonly redactIrreversible: (text: string) => string;
  readonly stopTimeoutMs?: number | undefined;
  readonly mutationRecoveryGraceMs?: number | undefined;
  readonly executeRecoveryGraceMs?: number | undefined;
  readonly onStateChange?: (() => void) | undefined;
}): RemoteJobTracker {
  const notifyStateChange = () => {
    try {
      input.onStateChange?.();
    } catch {
      // Persistence listeners must not disrupt remote tool execution or job control.
    }
  };
  const jobs = new Map<string, "active" | "terminal">();
  const ownedJobIds = new Set<string>();
  const confirmedProjectJobIds = new Set<string>();
  const contradictedJobIds = new Set<string>();
  const isVerifiedControlJob = (jobId: string) =>
    ownedJobIds.has(jobId) || confirmedProjectJobIds.has(jobId);
  let currentExecuteEpoch = 0;
  let nextReconcileId = 0;
  let stopGeneration = 0;
  let inFlightReconcile: { readonly id: number; promise?: Promise<RemoteStopResult> } | undefined;
  const invalidateInFlightReconcile = (exceptId?: number) => {
    if (inFlightReconcile && (exceptId === undefined || inFlightReconcile.id !== exceptId)) {
      inFlightReconcile = undefined;
    }
  };
  const jobActiveEpoch = new Map<string, number>();
  const setJobActive = (id: string, ownerReconcileId?: number) => {
    invalidateInFlightReconcile(ownerReconcileId);
    const epoch = ++currentExecuteEpoch;
    jobs.delete(id);
    jobs.set(id, "active");
    jobActiveEpoch.set(id, epoch);
  };
  const pruneSettledTerminalJobs = () => {
    const canPruneControlOwnership = inFlightStop === undefined && inFlightReconcile === undefined;
    let terminalCount = 0;
    for (const [id, state] of jobs.entries()) {
      if (state === "terminal" && !contradictedJobIds.has(id)) {
        terminalCount += 1;
      }
    }
    if (terminalCount > MAX_TERMINAL_JOBS) {
      for (const [id, state] of jobs.entries()) {
        if (terminalCount <= MAX_TERMINAL_JOBS) break;
        if (state === "terminal" && !contradictedJobIds.has(id)) {
          if (!canPruneControlOwnership && isVerifiedControlJob(id)) continue;
          jobs.delete(id);
          jobActiveEpoch.delete(id);
          ownedJobIds.delete(id);
          confirmedProjectJobIds.delete(id);
          terminalCount -= 1;
        }
      }
    }
    if (canPruneControlOwnership) {
      for (const id of ownedJobIds) {
        if (!jobs.has(id) && !contradictedJobIds.has(id)) ownedJobIds.delete(id);
      }
      for (const id of confirmedProjectJobIds) {
        if (!jobs.has(id) && !contradictedJobIds.has(id)) confirmedProjectJobIds.delete(id);
      }
    }
  };
  const setJobTerminal = (id: string) => {
    contradictedJobIds.delete(id);
    jobs.delete(id);
    jobs.set(id, "terminal");
    pruneSettledTerminalJobs();
  };
  const markJobContradicted = (id: string, ownerReconcileId?: number) => {
    invalidateInFlightReconcile(ownerReconcileId);
    if (!isVerifiedControlJob(id)) {
      markUncertainExecute(ownerReconcileId);
      if (jobs.get(id) !== "terminal") {
        setJobActive(id, ownerReconcileId);
      }
      return;
    }
    contradictedJobIds.add(id);
    setJobActive(id, ownerReconcileId);
  };
  let nextExecuteSeq = 0;
  let lastConfirmedCleanSeq = 0;
  const activeExecutes = new Map<
    number,
    {
      readonly promise: Promise<void>;
      readonly resolve: () => void;
      readonly reject: (reason?: unknown) => void;
    }
  >();
  const inheritedExecutes = new Set<Promise<void>>();
  let nextMutationSeq = 0;
  const activeMutations = new Map<
    number,
    {
      readonly promise: Promise<void>;
      readonly resolve: () => void;
      readonly reject: (reason?: unknown) => void;
    }
  >();
  const inheritedMutations = new Set<Promise<void>>();
  let writeSlotBusy = false;
  let writeSlotWaiters = 0;
  let writeSlotQueue: Promise<void> = Promise.resolve();
  let fenced = false;
  let uncertainExecute = false;
  let uncertainExecuteGeneration = 0;
  let uncertainExecuteGracePending = false;
  let uncertainExecuteDeadlineMs = 0;
  const markUncertainExecute = (ownerReconcileId?: number) => {
    invalidateInFlightReconcile(ownerReconcileId);
    uncertainExecute = true;
    uncertainExecuteGeneration += 1;
  };
  const armExecuteGrace = (d: number) => {
    invalidateInFlightReconcile();
    uncertainExecuteDeadlineMs = uncertainExecuteGracePending
      ? Math.max(uncertainExecuteDeadlineMs, d)
      : d;
    uncertainExecuteGracePending = true;
  };
  let uncertainMutation = false;
  let uncertainMutationGeneration = 0;
  let uncertainMutationDeadlineMs = 0;
  const armMutationGrace = (d: number) => {
    invalidateInFlightReconcile();
    uncertainMutationDeadlineMs = uncertainMutation ? Math.max(uncertainMutationDeadlineMs, d) : d;
    uncertainMutation = true;
    uncertainMutationGeneration += 1;
  };
  let inFlightStop: Promise<RemoteStopResult> | undefined;

  const stopTimeoutMs = Math.max(1_000, input.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
  const mutationRecoveryGraceMs = Math.max(
    1,
    Math.floor(input.mutationRecoveryGraceMs ?? DEFAULT_STOP_TIMEOUT_MS),
  );
  const executeRecoveryGraceMs = Math.max(
    1,
    Math.floor(
      input.executeRecoveryGraceMs ?? input.mutationRecoveryGraceMs ?? DEFAULT_STOP_TIMEOUT_MS,
    ),
  );

  const withWriteSlotLock = <T>(fn: () => Promise<T>): Promise<T> => {
    writeSlotWaiters += 1;
    const enter = () => {
      writeSlotBusy = true;
      return fn().finally(() => {
        writeSlotBusy = false;
        writeSlotWaiters -= 1;
      });
    };
    const run = writeSlotQueue.then(enter, enter);
    writeSlotQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const allocateWriteSlot = (
    kind: "mutation" | "execute",
  ): { readonly ok: true; readonly seq: number; readonly epoch: number } => {
    invalidateInFlightReconcile();
    if (kind === "mutation") {
      const seq = ++nextMutationSeq;
      let resolve!: () => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.catch(() => undefined);
      activeMutations.set(seq, { promise, resolve, reject });
      notifyStateChange();
      return { ok: true, seq, epoch: currentExecuteEpoch };
    }
    const epoch = ++currentExecuteEpoch;
    const seq = ++nextExecuteSeq;
    let resolve!: () => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => undefined);
    activeExecutes.set(seq, { promise, resolve, reject });
    notifyStateChange();
    return { ok: true, seq, epoch };
  };

  const hasPendingExecuteGrace = () => uncertainExecuteGracePending;
  const hasUnsettledExecutes = () => activeExecutes.size > 0 || inheritedExecutes.size > 0;
  const hasUnsettledMutations = () => activeMutations.size > 0 || inheritedMutations.size > 0;
  const currentInFlightPromises = (): ReadonlyArray<Promise<void>> => [
    ...Array.from(activeExecutes.values(), (entry) => entry.promise),
    ...inheritedExecutes,
  ];
  const currentInFlightMutations = (): ReadonlyArray<Promise<void>> => [
    ...Array.from(activeMutations.values(), (entry) => entry.promise),
    ...inheritedMutations,
  ];

  const safeDetail = (text: string) => {
    try {
      return input.redactIrreversible(text);
    } catch {
      return "Remote runner did not confirm that running jobs stopped.";
    }
  };

  const hasPendingStopWork = () => {
    if (input.binding.access !== "write") return false;
    if (
      uncertainExecute ||
      hasPendingExecuteGrace() ||
      uncertainMutation ||
      contradictedJobIds.size > 0 ||
      hasUnsettledExecutes() ||
      hasUnsettledMutations()
    ) {
      return true;
    }
    for (const state of jobs.values()) {
      if (state === "active") return true;
    }
    return false;
  };

  interface ExecutePayloadAnalysis {
    readonly malformedStructure: boolean;
    readonly hasUnattributedJobItems: boolean;
    readonly hasActiveOrInvalidJson: boolean;
    readonly hasInvalidJsonState: boolean;
    readonly hasFailedEntry: boolean;
    readonly hasActiveOrInvalidNested: boolean;
    readonly hasInvalidNested: boolean;
    readonly hasUnprovenFailure: boolean;
    readonly hasUncertainNestedWork: boolean;
    readonly hasExitCode: boolean;
    readonly hasTerminalState: boolean;
    readonly hasErrorExitProof: boolean;
    readonly hasEnvelopeFailure: boolean;
    readonly sawAttributedRecord: boolean;
    readonly allAttributedActive: boolean;
    readonly attributedIds: ReadonlySet<string>;
    readonly hasUnattributedWrapperActive: boolean;
    readonly hasUnattributedNestedActive: boolean;
    readonly hasConflictingActiveWrapperOutput: boolean;
    readonly hasNestedTerminalOrForeignHeader: boolean;
    readonly hasAnyNestedJobId: boolean;
    readonly wrapperTextOutputs: ReadonlyArray<string>;
  }

  function analyzeExecutePayload(
    text: string,
    depth = 0,
    preparsedEnvelope?: GatewayJsonEnvelope,
  ): ExecutePayloadAnalysis | undefined {
    if (depth >= 4) {
      return {
        malformedStructure: true,
        hasUnattributedJobItems: false,
        hasActiveOrInvalidJson: false,
        hasInvalidJsonState: true,
        hasFailedEntry: false,
        hasActiveOrInvalidNested: true,
        hasInvalidNested: true,
        hasUnprovenFailure: true,
        hasUncertainNestedWork: true,
        hasExitCode: false,
        hasTerminalState: false,
        hasErrorExitProof: false,
        hasEnvelopeFailure: true,
        sawAttributedRecord: false,
        allAttributedActive: false,
        attributedIds: new Set(),
        hasUnattributedWrapperActive: false,
        hasUnattributedNestedActive: false,
        hasConflictingActiveWrapperOutput: false,
        hasNestedTerminalOrForeignHeader: false,
        hasAnyNestedJobId: false,
        wrapperTextOutputs: [],
      };
    }
    const envelope =
      preparsedEnvelope !== undefined ? preparsedEnvelope : parseGatewayJsonEnvelope(text);
    if (!envelope) return undefined;
    const leadingBlank = hasLeadingBlankLine(text);

    const rootJob = asJsonRecord(envelope.root.job);
    const dataJob = envelope.data !== envelope.root ? asJsonRecord(envelope.data.job) : undefined;
    const rootJobMalformed = envelope.root.job !== undefined && rootJob === undefined;
    const dataJobMalformed =
      envelope.data !== envelope.root && envelope.data.job !== undefined && dataJob === undefined;
    const rootJobsMalformed =
      envelope.root.jobs !== undefined && !Array.isArray(envelope.root.jobs);
    const dataJobsMalformed =
      envelope.data !== envelope.root &&
      envelope.data.jobs !== undefined &&
      !Array.isArray(envelope.data.jobs);
    const jobEntries: Array<Record<string, unknown>> = [];
    let malformedStructure =
      envelope.malformedOutput ||
      rootJobMalformed ||
      dataJobMalformed ||
      rootJobsMalformed ||
      dataJobsMalformed;
    for (const rawList of [
      envelope.root.jobs,
      envelope.data !== envelope.root ? envelope.data.jobs : undefined,
    ]) {
      if (!Array.isArray(rawList)) continue;
      for (const entry of rawList) {
        const rec = asJsonRecord(entry);
        if (!rec) {
          malformedStructure = true;
        } else {
          jobEntries.push(rec);
        }
      }
    }
    const typedRecords: Array<{
      readonly rec: Record<string, unknown>;
      readonly isWrapper: boolean;
      readonly isJobsItem: boolean;
    }> = [
      { rec: envelope.root, isWrapper: true, isJobsItem: false },
      ...(envelope.data !== envelope.root
        ? [{ rec: envelope.data, isWrapper: true, isJobsItem: false }]
        : []),
      ...(rootJob ? [{ rec: rootJob, isWrapper: false, isJobsItem: false }] : []),
      ...(dataJob ? [{ rec: dataJob, isWrapper: false, isJobsItem: false }] : []),
      ...jobEntries.map((rec) => ({ rec, isWrapper: false, isJobsItem: true })),
    ];

    let hasInvalidId = false;
    let hasUnattributedJobItems = false;
    let hasActiveOrInvalidJson = false;
    let hasInvalidJsonState = false;
    let hasUnattributedWrapperActive = false;
    let unattributedActiveWrapperCount = 0;
    let hasUnattributedWrapperTerminalOrFailure = false;
    let sawAttributedRecord = false;
    let allAttributedActive = true;
    const allAttributedIds = new Set<string>();
    let hasConflictingActiveWrapperOutput = false;
    let hasNestedTerminalOrForeignHeader = false;
    let hasAnyNestedJobId = false;
    const wrapperTextOutputs: string[] = [];

    for (const { rec, isWrapper, isJobsItem } of typedRecords) {
      if (hasInvalidRecordIdField(rec, isWrapper)) {
        hasInvalidId = true;
        malformedStructure = true;
      }
      if (
        !isWrapper &&
        rec.output !== undefined &&
        rec.output !== null &&
        typeof rec.output !== "string"
      ) {
        malformedStructure = true;
      }
      const validId = hasInvalidRecordIdField(rec, isWrapper)
        ? undefined
        : extractValidRecordId(rec);
      const recClass = isWrapper ? classifyWrapperState(rec) : classifyRecordExplicitState(rec);
      const recFailed =
        hasExplicitFailureFlag(rec) || (hasNonEmptyErrorField(rec) && !hasFiniteExitCode(rec));
      if (recClass === "active" || recClass === "invalid") {
        hasActiveOrInvalidJson = true;
      }
      if (recClass === "invalid") {
        hasInvalidJsonState = true;
      }
      if (validId !== undefined) {
        sawAttributedRecord = true;
        allAttributedIds.add(validId);
        if (recClass !== "active" || recFailed) {
          allAttributedActive = false;
        }
      } else {
        if (isJobsItem) {
          hasUnattributedJobItems = true;
        } else if (!isWrapper) {
          const innerOutput = typeof rec.output === "string" ? rec.output : undefined;
          const innerEnvelope =
            innerOutput !== undefined ? parseGatewayJsonEnvelope(innerOutput) : undefined;
          const innerIdInfo =
            innerOutput !== undefined
              ? extractExecuteJobIdInfoFromText(innerOutput, depth + 1, innerEnvelope)
              : undefined;
          const innerStates =
            innerIdInfo &&
            innerIdInfo.explicit &&
            innerIdInfo.ids.length > 0 &&
            innerOutput !== undefined
              ? evaluateObservedJobStates(
                  innerOutput,
                  innerIdInfo.ids,
                  undefined,
                  depth + 1,
                  innerEnvelope,
                )
              : undefined;
          if (
            !innerIdInfo ||
            !innerIdInfo.explicit ||
            innerIdInfo.ids.length === 0 ||
            !innerStates ||
            !innerIdInfo.ids.every((id) => innerStates.get(id) === "active") ||
            recClass === "terminal" ||
            recClass === "invalid" ||
            hasFiniteExitCode(rec) ||
            recFailed
          ) {
            hasUnattributedJobItems = true;
          }
        }
        if (!isJobsItem) {
          if (recClass === "active") {
            hasUnattributedWrapperActive = true;
            unattributedActiveWrapperCount += 1;
          }
          if (
            recClass === "terminal" ||
            recClass === "invalid" ||
            hasFiniteExitCode(rec) ||
            recFailed
          ) {
            hasUnattributedWrapperTerminalOrFailure = true;
          }
          if (typeof rec.output === "string" && rec.output.trim().length > 0) {
            wrapperTextOutputs.push(rec.output);
          }
        }
      }
    }
    if (!sawAttributedRecord) {
      allAttributedActive = false;
    }
    if (
      hasUnattributedWrapperActive &&
      (hasUnattributedWrapperTerminalOrFailure || unattributedActiveWrapperCount > 1)
    ) {
      hasConflictingActiveWrapperOutput = true;
    }

    const hasFailedEntry = [
      ...(rootJob ? [rootJob] : []),
      ...(dataJob ? [dataJob] : []),
      ...jobEntries,
    ].some(
      (rec) =>
        hasExplicitFailureFlag(rec) || (hasNonEmptyErrorField(rec) && !hasFiniteExitCode(rec)),
    );

    let hasActiveOrInvalidNested = false;
    let hasInvalidNested = false;
    let nestedHasUnprovenFailure = false;
    let hasUncertainNestedWork = false;
    let hasUnattributedNestedActive = false;
    let hasNestedTerminalHeader = false;
    let hasNestedExitHeader = false;
    let hasNestedHeaderErrorProof = false;

    const inspectNestedText = (
      nestedText: string,
      includeTopErrorProof: boolean,
      checkContainerConflicts: boolean,
      recIsUnattributedActive: boolean,
      recOwnId: string | undefined,
    ) => {
      const nestedEnvelope = parseGatewayJsonEnvelope(nestedText);
      if (nestedEnvelope) {
        const nested = analyzeExecutePayload(nestedText, depth + 1, nestedEnvelope);
        if (nested) {
          if (nested.attributedIds.size > 0 || nested.hasAnyNestedJobId) {
            hasAnyNestedJobId = true;
          }
          if (nested.malformedStructure) malformedStructure = true;
          if (nested.hasUnattributedJobItems) hasUnattributedJobItems = true;
          if (nested.hasActiveOrInvalidJson || nested.hasActiveOrInvalidNested) {
            hasActiveOrInvalidNested = true;
          }
          if (nested.hasInvalidJsonState || nested.hasInvalidNested) {
            hasInvalidNested = true;
          }
          if (nested.hasUnattributedWrapperActive || nested.hasUnattributedNestedActive) {
            hasUnattributedNestedActive = true;
          }
          const nestedFailureUnproven =
            nested.hasUnprovenFailure ||
            ((nested.hasEnvelopeFailure || nested.hasFailedEntry) && !nested.hasErrorExitProof);
          if (nestedFailureUnproven) {
            nestedHasUnprovenFailure = true;
            hasUncertainNestedWork = true;
            hasActiveOrInvalidNested = true;
            hasInvalidNested = true;
          }
          if (
            nested.malformedStructure ||
            nested.hasUnattributedJobItems ||
            nested.hasUncertainNestedWork ||
            nested.hasActiveOrInvalidJson ||
            nested.hasActiveOrInvalidNested ||
            nested.hasInvalidJsonState ||
            nested.hasInvalidNested
          ) {
            hasUncertainNestedWork = true;
          }
          if (nested.hasConflictingActiveWrapperOutput) {
            hasConflictingActiveWrapperOutput = true;
          }
          if (
            nested.hasNestedTerminalOrForeignHeader ||
            nested.hasTerminalState ||
            nested.hasExitCode
          ) {
            hasNestedTerminalOrForeignHeader = true;
          }
          if (
            (includeTopErrorProof || checkContainerConflicts) &&
            hasUnattributedWrapperActive &&
            (nested.hasTerminalState ||
              nested.hasExitCode ||
              nested.hasUnattributedWrapperActive ||
              nested.hasUnattributedJobItems ||
              nested.hasConflictingActiveWrapperOutput ||
              (recIsUnattributedActive &&
                !sawAttributedRecord &&
                nested.attributedIds.size === 0 &&
                !nested.hasAnyNestedJobId) ||
              (nested.sawAttributedRecord && !nested.allAttributedActive) ||
              (sawAttributedRecord &&
                (Array.from(nested.attributedIds).some((id) => !allAttributedIds.has(id)) ||
                  nested.hasNestedTerminalOrForeignHeader)))
          ) {
            hasConflictingActiveWrapperOutput = true;
          }
          const nestedCleanForTerminal =
            !nested.malformedStructure &&
            !nested.hasUnattributedJobItems &&
            !nested.hasActiveOrInvalidJson &&
            !nested.hasActiveOrInvalidNested &&
            !nested.hasInvalidJsonState &&
            !nested.hasInvalidNested &&
            !nestedFailureUnproven;
          if (
            includeTopErrorProof &&
            nestedCleanForTerminal &&
            (recOwnId !== undefined ||
              (nested.attributedIds.size === 0 && !nested.hasAnyNestedJobId))
          ) {
            if (nested.hasTerminalState) hasNestedTerminalHeader = true;
            if (nested.hasExitCode) hasNestedExitHeader = true;
            if (nested.hasErrorExitProof) hasNestedHeaderErrorProof = true;
          }
        }
        return;
      }

      const headerLines = extractLeadingHeaderBlock(nestedText.split(/\r?\n/));
      const headerState = classifyHeaderState(headerLines);
      const headerInvalid =
        hasInvalidStateHeaderLine(headerLines) ||
        hasHeaderGatewayFailureLine(headerLines) ||
        (hasNonEmptyHeaderErrorLine(headerLines) && !hasHeaderExitCode(headerLines));
      const scannedBlocks = scanPlainTextHeaderBlocks(nestedText);
      for (const block of scannedBlocks) {
        if (!block.leadingSection) continue;
        const blockState = classifyHeaderState(block.lines);
        const blockInvalid =
          hasInvalidStateHeaderLine(block.lines) ||
          hasHeaderGatewayFailureLine(block.lines) ||
          (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines));
        if (blockState === "active" || blockInvalid) {
          hasActiveOrInvalidNested = true;
          if (blockInvalid) {
            hasInvalidNested = true;
          }
          if (block.explicitIds.length === 0 && blockState === "active") {
            hasUnattributedNestedActive = true;
          }
          if (
            (recOwnId !== undefined && block.explicitIds.some((id) => id !== recOwnId)) ||
            (allAttributedIds.size > 0 && block.explicitIds.some((id) => !allAttributedIds.has(id)))
          ) {
            hasUncertainNestedWork = true;
          }
        }
      }
      if (headerState === "active" || headerInvalid) {
        hasActiveOrInvalidNested = true;
        if (headerInvalid) {
          hasInvalidNested = true;
        }
        if (
          extractJobIdsFromHeaderLines(headerLines, { allowNextHintFallback: false }).length ===
            0 &&
          headerState === "active"
        ) {
          hasUnattributedNestedActive = true;
        }
      }
      const leadingBlocks = extractLeadingHeaderBlocks(nestedText);
      if (leadingBlocks.length > 1) {
        hasUncertainNestedWork = true;
      }
      if (
        leadingBlocks.some(
          (block) =>
            extractJobIdsFromHeaderLines(block.lines, { allowNextHintFallback: true }).length > 0,
        )
      ) {
        hasAnyNestedJobId = true;
      }
      if (
        leadingBlocks.some(
          (block) =>
            classifyHeaderState(block.lines) === "terminal" ||
            hasHeaderExitCode(block.lines) ||
            extractJobIdsFromHeaderLines(block.lines, { allowNextHintFallback: true }).length > 0,
        )
      ) {
        hasNestedTerminalOrForeignHeader = true;
      }
      if (
        (includeTopErrorProof || checkContainerConflicts) &&
        hasUnattributedWrapperActive &&
        (leadingBlocks.length > 1 ||
          (recIsUnattributedActive && !sawAttributedRecord && leadingBlocks.length === 0) ||
          leadingBlocks.some(
            (block) =>
              classifyHeaderState(block.lines) !== "active" ||
              hasHeaderExitCode(block.lines) ||
              (sawAttributedRecord &&
                extractJobIdsFromHeaderLines(block.lines, { allowNextHintFallback: true }).some(
                  (id) => !allAttributedIds.has(id),
                )),
          ))
      ) {
        hasConflictingActiveWrapperOutput = true;
      }
      const leadingClean =
        leadingBlocks.length === 1 &&
        !leadingBlocks.some((block) => {
          const st = classifyHeaderState(block.lines);
          const inv =
            hasInvalidStateHeaderLine(block.lines) ||
            hasHeaderGatewayFailureLine(block.lines) ||
            (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines));
          return st === "active" || inv;
        });
      if (
        includeTopErrorProof &&
        !headerInvalid &&
        leadingClean &&
        (recOwnId !== undefined ||
          extractJobIdsFromHeaderLines(leadingBlocks[0]!.lines, { allowNextHintFallback: true })
            .length === 0)
      ) {
        if (
          leadingBlocks.every(
            (block) =>
              classifyHeaderState(block.lines) === "terminal" || hasHeaderExitCode(block.lines),
          )
        ) {
          hasNestedTerminalHeader = true;
        }
        if (leadingBlocks.every((block) => hasHeaderExitCode(block.lines))) {
          hasNestedExitHeader = true;
          hasNestedHeaderErrorProof = true;
        }
      }
    };

    const seenOutputs = new Set<string>();
    const rootIsUnattributedActive =
      !hasInvalidRecordIdField(envelope.root, true) &&
      extractValidRecordId(envelope.root) === undefined &&
      classifyWrapperState(envelope.root) === "active";
    for (const { rec, isWrapper, isJobsItem } of typedRecords) {
      if (typeof rec.output !== "string" || rec.output.trim().length === 0) continue;
      const isWrapperOutput = rec === envelope.root || rec === envelope.data;
      const recOwnId = hasInvalidRecordIdField(rec, isWrapper)
        ? undefined
        : extractValidRecordId(rec);
      const recClass = isWrapper ? classifyWrapperState(rec) : classifyRecordExplicitState(rec);
      const checkContainerConflicts = !isJobsItem && recOwnId === undefined;
      const inheritsRootUnattributedActive =
        rec === envelope.data && envelope.data !== envelope.root && rootIsUnattributedActive;
      const recIsUnattributedActive =
        checkContainerConflicts && (recClass === "active" || inheritsRootUnattributedActive);
      const dedupeKey = `${recOwnId ?? ""}\0${isWrapperOutput ? 1 : 0}\0${checkContainerConflicts ? 1 : 0}\0${recIsUnattributedActive ? 1 : 0}\0${rec.output}`;
      if (seenOutputs.has(dedupeKey)) continue;
      seenOutputs.add(dedupeKey);
      inspectNestedText(
        rec.output,
        isWrapperOutput,
        checkContainerConflicts,
        recIsUnattributedActive,
        recOwnId,
      );
    }

    const inspectedRecords = typedRecords.map(({ rec }) => rec);
    const rootClass = classifyWrapperState(envelope.root);
    const dataClass = classifyWrapperState(envelope.data);
    const hasExitCode =
      !leadingBlank &&
      (inspectedRecords.some((rec) => hasFiniteExitCode(rec)) || hasNestedExitHeader);
    const hasTerminalState =
      !leadingBlank &&
      (hasNestedTerminalHeader ||
        hasNestedExitHeader ||
        rootClass === "terminal" ||
        dataClass === "terminal" ||
        classifyRecordExplicitState(rootJob) === "terminal" ||
        classifyRecordExplicitState(dataJob) === "terminal");
    const hasErrorExitProof =
      !leadingBlank &&
      !hasActiveOrInvalidNested &&
      !hasInvalidJsonState &&
      !hasInvalidNested &&
      (hasExitCode || hasNestedHeaderErrorProof);
    const hasUnprovenFailure =
      ((!envelope.ok || hasFailedEntry) && !hasErrorExitProof) || nestedHasUnprovenFailure;

    return {
      malformedStructure: malformedStructure || hasInvalidId,
      hasUnattributedJobItems,
      hasActiveOrInvalidJson,
      hasInvalidJsonState,
      hasFailedEntry,
      hasActiveOrInvalidNested,
      hasInvalidNested,
      hasUnprovenFailure,
      hasUncertainNestedWork,
      hasExitCode,
      hasTerminalState,
      hasErrorExitProof,
      hasEnvelopeFailure: !envelope.ok,
      sawAttributedRecord,
      allAttributedActive,
      attributedIds: allAttributedIds,
      hasUnattributedWrapperActive,
      hasUnattributedNestedActive,
      hasConflictingActiveWrapperOutput,
      hasNestedTerminalOrForeignHeader,
      hasAnyNestedJobId,
      wrapperTextOutputs,
    };
  }

  const ingestExecuteOutput = (
    result: Readonly<Record<string, unknown>>,
    startedAtEpoch?: number,
  ): {
    readonly ownedJobIds: ReadonlyArray<string>;
    readonly pagedJobIds: ReadonlyArray<string>;
  } => {
    currentExecuteEpoch += 1;
    const repr = inspectMcpResultRepresentations(result);
    const collectedExplicitList: string[] = [];
    const collectedExplicitSet = new Set<string>();
    const collectedHintList: string[] = [];
    const collectedHintSet = new Set<string>();
    const collectedOwnedList: string[] = [];
    const collectedOwnedSet = new Set<string>();
    let hasNonAuthoritativeJsonTextItem = false;
    const collectFromInput = (textInput: string, allowAuthoritative: boolean) => {
      const partEnv = repr.getEnvelope(textInput);
      if (!allowAuthoritative) {
        if (partEnv !== undefined) {
          hasNonAuthoritativeJsonTextItem = true;
          return;
        }
        for (const block of scanPlainTextHeaderBlocks(textInput)) {
          if (!block.leadingSection) continue;
          for (const hid of extractJobIdsFromHeaderLines(block.lines, {
            allowNextHintFallback: true,
          })) {
            if (!collectedExplicitSet.has(hid) && !collectedHintSet.has(hid)) {
              collectedHintSet.add(hid);
              collectedHintList.push(hid);
            }
          }
        }
        return;
      }
      const partInfo = extractExecuteJobIdInfoFromText(textInput, 0, partEnv);
      for (const eid of partInfo.explicitIds) {
        if (!collectedExplicitSet.has(eid)) {
          collectedExplicitSet.add(eid);
          collectedExplicitList.push(eid);
        }
      }
      for (const cid of partInfo.ids) {
        if (!partInfo.explicitIds.has(cid) && !collectedHintSet.has(cid)) {
          collectedHintSet.add(cid);
          collectedHintList.push(cid);
        }
      }
      if (!repr.malformed) {
        for (const oid of partInfo.ownedIds) {
          if (!collectedOwnedSet.has(oid)) {
            collectedOwnedSet.add(oid);
            collectedOwnedList.push(oid);
          }
        }
      }
    };
    for (let itemIndex = 0; itemIndex < repr.textItems.length; itemIndex += 1) {
      const itemText = repr.textItems[itemIndex]!;
      if (!itemText.trim()) continue;
      collectFromInput(itemText, itemIndex === 0 && !hasLeadingBlankLine(itemText));
    }
    for (const structJson of repr.structuredJsonPayloads) {
      if (!structJson.trim()) continue;
      collectFromInput(structJson, true);
    }
    const ids = [
      ...collectedExplicitList,
      ...collectedHintList.filter((id) => !collectedExplicitSet.has(id)),
    ];
    const idInfo = {
      ids,
      explicitIds: collectedExplicitSet,
      ownedIds: collectedOwnedList,
      explicit: collectedExplicitList.length > 0 && ids.length === collectedExplicitList.length,
    };

    const jsonPayloads = [...repr.textItems, ...repr.structuredJsonPayloads];
    const payloadEnvelopes: Array<{
      readonly text: string;
      readonly envelope: NonNullable<GatewayJsonEnvelope>;
      readonly analysis: ExecutePayloadAnalysis;
    }> = [];
    const plainTextItems: string[] = [];
    for (const payloadText of jsonPayloads) {
      if (!payloadText.trim()) continue;
      const parsedEnv = repr.getEnvelope(payloadText);
      if (parsedEnv) {
        const analyzed = analyzeExecutePayload(payloadText, 0, parsedEnv);
        if (analyzed) {
          payloadEnvelopes.push({ text: payloadText, envelope: parsedEnv, analysis: analyzed });
        }
      } else {
        plainTextItems.push(payloadText);
      }
    }

    const firstItemIsPlainText =
      repr.textItems.length > 0 &&
      repr.textItems[0]!.trim().length > 0 &&
      repr.getEnvelope(repr.textItems[0]!) === undefined;
    const isHeaderBearingPlainItem = (item: string): boolean =>
      scanPlainTextHeaderBlocks(item).some((block) => block.leadingSection);

    if (ids.length === 0) {
      if (repr.malformed || hasNonAuthoritativeJsonTextItem) {
        markUncertainExecute();
      }
      for (const { analysis } of payloadEnvelopes) {
        if (
          analysis.malformedStructure ||
          analysis.hasInvalidJsonState ||
          analysis.hasInvalidNested ||
          analysis.hasUnprovenFailure ||
          analysis.hasActiveOrInvalidJson ||
          analysis.hasUnattributedJobItems ||
          analysis.hasUncertainNestedWork ||
          analysis.hasActiveOrInvalidNested
        ) {
          markUncertainExecute();
        } else if (
          (!analysis.hasExitCode && !analysis.hasTerminalState) ||
          ((analysis.hasEnvelopeFailure || isMcpResultFailure(result) || analysis.hasFailedEntry) &&
            !analysis.hasErrorExitProof)
        ) {
          markUncertainExecute();
        }
      }
      if (plainTextItems.length > 0) {
        const headerBearingItems = plainTextItems.filter(isHeaderBearingPlainItem);
        const soleCliDirectTerminal =
          !repr.malformed &&
          !hasNonAuthoritativeJsonTextItem &&
          payloadEnvelopes.length === 0 &&
          repr.textItems.length === 1 &&
          plainTextItems.length === 1 &&
          firstItemIsPlainText &&
          !hasPlainTextControlErrorEnvelope(plainTextItems[0]!, false) &&
          isWebCodexCliDirectTerminalExecuteText(plainTextItems[0]!, isMcpResultFailure(result));
        if (soleCliDirectTerminal) {
          return { ownedJobIds: [], pagedJobIds: [] };
        }
        if (
          !firstItemIsPlainText ||
          payloadEnvelopes.length > 0 ||
          headerBearingItems.length !== 1 ||
          !isHeaderBearingPlainItem(plainTextItems[0]!) ||
          plainTextItems.some((item) => hasPlainTextControlErrorEnvelope(item, false))
        ) {
          markUncertainExecute();
        } else {
          const solePlainItem = headerBearingItems[0]!;
          const leadingBlocks = extractLeadingHeaderBlocks(solePlainItem);
          const allLeadingBlocks = scanPlainTextHeaderBlocks(solePlainItem).filter(
            (block) => block.leadingSection,
          );
          if (
            leadingBlocks.length !== 1 ||
            allLeadingBlocks.length !== 1 ||
            leadingBlocks.some((block) => {
              const blockState = classifyHeaderState(block.lines);
              const blockInvalid =
                hasInvalidStateHeaderLine(block.lines) ||
                hasHeaderGatewayFailureLine(block.lines) ||
                (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines));
              return blockState === "active" || blockInvalid;
            }) ||
            (isMcpResultFailure(result)
              ? !leadingBlocks.every((block) => hasHeaderExitCode(block.lines))
              : !leadingBlocks.every(
                  (block) =>
                    classifyHeaderState(block.lines) === "terminal" ||
                    hasHeaderExitCode(block.lines),
                ))
          ) {
            markUncertainExecute();
          } else if (
            !repr.malformed &&
            !hasNonAuthoritativeJsonTextItem &&
            !isMcpResultFailure(result) &&
            repr.textItems.length === 1 &&
            plainTextItems.length === 1 &&
            leadingBlocks[0]!.lines.length === 1 &&
            TERMINAL_COMPLETED_EXIT_ZERO_PATTERN.test(leadingBlocks[0]!.lines[0]!.trim())
          ) {
            const pagedIds = parseTerminalTruncatedPageFooter(solePlainItem).filter(
              (id) => jobs.get(id) !== "active" && !contradictedJobIds.has(id),
            );
            if (pagedIds.length > 0) {
              return { ownedJobIds: [], pagedJobIds: pagedIds };
            }
          }
        }
      } else if (payloadEnvelopes.length === 0) {
        markUncertainExecute();
      }
      return { ownedJobIds: [], pagedJobIds: [] };
    }

    const evalRes = evaluateMcpResultObservedJobStatesDetailed(
      result,
      ids,
      { requireExplicitJobIdForTerminal: !idInfo.explicit },
      repr,
    );
    const evaluated = evalRes.states;
    const hasInvalidEvaluatedState =
      evalRes.malformed ||
      evalRes.hasEnvelopeFailure ||
      evalRes.contradictedIds.size > 0 ||
      ids.some((id) => evaluated.get(id) === "invalid");

    let plainTextUncertain = false;
    let plainTextUncertainOnlyActiveHint = false;
    if (plainTextItems.length > 0) {
      const headerBearingItems = plainTextItems.filter(isHeaderBearingPlainItem);
      if (
        !firstItemIsPlainText ||
        headerBearingItems.length !== 1 ||
        !isHeaderBearingPlainItem(plainTextItems[0]!) ||
        plainTextItems.some((item) => hasPlainTextControlErrorEnvelope(item, false))
      ) {
        plainTextUncertain = true;
      } else {
        const solePlainItem = headerBearingItems[0]!;
        const leadingBlocks = extractLeadingHeaderBlocks(solePlainItem);
        const allLeadingBlocks = scanPlainTextHeaderBlocks(solePlainItem).filter(
          (block) => block.leadingSection,
        );
        if (leadingBlocks.length !== 1 || allLeadingBlocks.length !== 1) {
          plainTextUncertain = true;
        } else {
          for (const block of leadingBlocks) {
            const blockState = classifyHeaderState(block.lines);
            const blockInvalid =
              hasInvalidStateHeaderLine(block.lines) ||
              hasHeaderGatewayFailureLine(block.lines) ||
              (hasNonEmptyHeaderErrorLine(block.lines) && !hasHeaderExitCode(block.lines));
            const canSkipActivePlainTextUncertain =
              repr.textItems.length === 1 &&
              plainTextItems.length === 1 &&
              payloadEnvelopes.length === 0 &&
              ids.length === 1 &&
              hasSingleCleanActiveNextObserveJobs(solePlainItem, block.lines, ids[0]!);
            if (blockInvalid) {
              plainTextUncertain = true;
              break;
            }
            if (
              block.explicitIds.length === 0 &&
              blockState === "active" &&
              !canSkipActivePlainTextUncertain
            ) {
              plainTextUncertain = true;
              plainTextUncertainOnlyActiveHint =
                repr.textItems.length === 1 &&
                plainTextItems.length === 1 &&
                payloadEnvelopes.length === 0;
              break;
            }
          }
        }
      }
    }

    let envelopeActive = false;
    let anyAnalysisUncertain = false;
    for (const { envelope, analysis } of payloadEnvelopes) {
      const rootJob = asJsonRecord(envelope.root.job);
      const dataJob = envelope.data !== envelope.root ? asJsonRecord(envelope.data.job) : undefined;
      if (
        classifyWrapperState(envelope.root) === "active" ||
        classifyWrapperState(envelope.data) === "active" ||
        (rootJob !== undefined &&
          extractValidRecordId(rootJob) === undefined &&
          recordHasActiveState(rootJob)) ||
        (dataJob !== undefined &&
          extractValidRecordId(dataJob) === undefined &&
          recordHasActiveState(dataJob))
      ) {
        envelopeActive = true;
      }
      const wrapperEvaluatedOutputs =
        !analysis.hasConflictingActiveWrapperOutput && !analysis.sawAttributedRecord
          ? analysis.wrapperTextOutputs.map((out) =>
              evaluateObservedJobStates(out, ids, undefined, 0, repr.getEnvelope(out)),
            )
          : [];
      const wrapperActiveMatchesExtracted = analysis.hasConflictingActiveWrapperOutput
        ? false
        : analysis.sawAttributedRecord
          ? analysis.allAttributedActive
          : wrapperEvaluatedOutputs.length > 0 &&
            wrapperEvaluatedOutputs.every((map) => ids.every((id) => map.get(id) === "active"));
      if (
        analysis.malformedStructure ||
        analysis.hasInvalidJsonState ||
        analysis.hasInvalidNested ||
        analysis.hasEnvelopeFailure ||
        analysis.hasFailedEntry ||
        analysis.hasUnattributedJobItems ||
        analysis.hasUncertainNestedWork ||
        analysis.hasUnattributedNestedActive ||
        (analysis.hasUnattributedWrapperActive && !wrapperActiveMatchesExtracted)
      ) {
        anyAnalysisUncertain = true;
      }
    }

    const isExecuteUncertain =
      evalRes.malformed ||
      isMcpResultFailure(result) ||
      hasInvalidEvaluatedState ||
      plainTextUncertain ||
      anyAnalysisUncertain ||
      hasNonAuthoritativeJsonTextItem;
    if (isExecuteUncertain) {
      markUncertainExecute();
    }
    const suppressNonExplicitOwned =
      evalRes.malformed ||
      isMcpResultFailure(result) ||
      hasInvalidEvaluatedState ||
      (plainTextUncertain && !plainTextUncertainOnlyActiveHint) ||
      anyAnalysisUncertain ||
      hasNonAuthoritativeJsonTextItem;
    const grantedOwnedIds = suppressNonExplicitOwned
      ? idInfo.ownedIds.filter((id) => idInfo.explicitIds.has(id))
      : idInfo.ownedIds;
    for (const ownedId of grantedOwnedIds) {
      ownedJobIds.add(ownedId);
    }
    for (const id of ids) {
      const evaluatedState = evaluated.get(id);
      const isContradicted = evalRes.contradictedIds.has(id) || evaluatedState === "invalid";
      const isAuthoritativeForId = collectedOwnedSet.has(id) || idInfo.explicitIds.has(id);
      const isAffirmativeActive =
        !isContradicted && (envelopeActive || evaluatedState === "active");
      const isAffirmativeTerminal =
        !isContradicted &&
        !plainTextUncertain &&
        !hasNonAuthoritativeJsonTextItem &&
        !evalRes.malformed &&
        !evalRes.hasEnvelopeFailure &&
        idInfo.explicitIds.has(id) &&
        !isAffirmativeActive &&
        evaluatedState === "terminal" &&
        !isMcpResultFailure(result);
      if (isContradicted) {
        markUncertainExecute();
        if (isVerifiedControlJob(id) && isAuthoritativeForId) {
          markJobContradicted(id);
        } else if (jobs.get(id) !== "terminal") {
          setJobActive(id);
        }
      } else if (isAffirmativeActive) {
        setJobActive(id);
      } else if (isAffirmativeTerminal) {
        if (
          jobs.get(id) !== "active" &&
          (startedAtEpoch === undefined || (jobActiveEpoch.get(id) ?? 0) <= startedAtEpoch)
        ) {
          setJobTerminal(id);
        }
      } else {
        markUncertainExecute();
        if (jobs.get(id) !== "terminal") {
          setJobActive(id);
        }
      }
    }
    return { ownedJobIds: grantedOwnedIds, pagedJobIds: [] };
  };

  const ingestJobControlOutput = (
    result: Readonly<Record<string, unknown>>,
    requestedJobIds: ReadonlyArray<string>,
    observedBeforeEpoch?: number,
    toolName?: string,
  ): void => {
    const targetIds = requestedJobIds.filter((id) => jobs.has(id));
    if (targetIds.length === 0) return;
    const targetIdSet = new Set(targetIds);
    const evalRes = evaluateMcpResultObservedJobStatesDetailed(result, targetIds, {
      requireExplicitJobIdForTerminal: true,
      allowTrailingObserveFooter: toolName === "observe_jobs",
    });
    const isErrorResult =
      evalRes.malformed || isControlMcpResultFailure(result) || evalRes.hasEnvelopeFailure;
    if (isErrorResult && isPureTransientControlResult(result, evalRes.repr, targetIdSet)) {
      return;
    }
    const hasAnyPayload =
      evalRes.repr.joinedText.trim().length > 0 || evalRes.repr.structuredJsonPayloads.length > 0;
    if (!evalRes.malformed && !hasAnyPayload && !isErrorResult && toolName !== "observe_jobs") {
      return;
    }
    const requireStateForAllTargets = toolName === "observe_jobs";
    let changed = false;
    for (const id of targetIds) {
      if (!jobs.has(id)) continue;
      const state = evalRes.states.get(id);
      if (
        evalRes.malformed ||
        evalRes.contradictedIds.has(id) ||
        isErrorResult ||
        (requireStateForAllTargets && state === undefined)
      ) {
        invalidateInFlightReconcile();
        markJobContradicted(id);
        changed = true;
      } else if (state === "active") {
        invalidateInFlightReconcile();
        setJobActive(id);
        changed = true;
      } else if (state === "terminal") {
        if (
          observedBeforeEpoch !== undefined &&
          (jobActiveEpoch.get(id) ?? 0) > observedBeforeEpoch
        ) {
          continue;
        }
        setJobTerminal(id);
        changed = true;
      }
    }
    if (changed) notifyStateChange();
  };

  const exportPendingState = (): RemotePendingWorkState => {
    const activeJobIds: string[] = [];
    const pendingJobIds = new Set<string>(contradictedJobIds);
    for (const [id, state] of jobs.entries()) {
      if (state === "active") {
        activeJobIds.push(id);
        pendingJobIds.add(id);
      }
    }
    const pendingOwnedJobIds = Array.from(ownedJobIds).filter((id) => pendingJobIds.has(id));
    const pendingConfirmedProjectJobIds = Array.from(confirmedProjectJobIds).filter((id) =>
      pendingJobIds.has(id),
    );
    const unsettledExecutes = currentInFlightPromises();
    const unsettledMutations = currentInFlightMutations();
    const now = performance.now();
    const exported: RemotePendingWorkState = {
      activeJobIds,
      ...(pendingOwnedJobIds.length > 0 ? { ownedJobIds: pendingOwnedJobIds } : {}),
      ...(pendingConfirmedProjectJobIds.length > 0
        ? { confirmedProjectJobIds: pendingConfirmedProjectJobIds }
        : {}),
      ...(contradictedJobIds.size > 0
        ? { contradictedJobIds: Array.from(contradictedJobIds) }
        : {}),
      uncertainExecute:
        uncertainExecute || unsettledExecutes.length > 0 || hasPendingExecuteGrace(),
      ...(unsettledExecutes.length > 0 ? { hasInFlightExecute: true } : {}),
      ...(hasPendingExecuteGrace()
        ? {
            uncertainExecuteDeadlineMs,
            uncertainExecuteGraceRemainingMs: Math.max(0, uncertainExecuteDeadlineMs - now),
          }
        : uncertainExecute && unsettledExecutes.length === 0
          ? { uncertainExecuteDeadlineMs: 0 }
          : {}),
      ...(uncertainMutation
        ? {
            uncertainMutation: true,
            uncertainMutationDeadlineMs,
            uncertainMutationGraceRemainingMs: Math.max(0, uncertainMutationDeadlineMs - now),
          }
        : {}),
      ...(unsettledMutations.length > 0 ? { hasInFlightMutation: true } : {}),
      ...(unsettledExecutes.length > 0 ? { inFlightExecutes: unsettledExecutes } : {}),
      ...(unsettledMutations.length > 0 ? { inFlightMutations: unsettledMutations } : {}),
    };
    LIVE_DEADLINES.set(exported, [
      uncertainExecuteGracePending,
      uncertainExecuteDeadlineMs,
      uncertainMutation,
      uncertainMutationDeadlineMs,
    ]);
    return exported;
  };

  const adoptPendingState = (state: RemotePendingWorkState): void => {
    invalidateInFlightReconcile();
    currentExecuteEpoch += 1;
    const adoptedPendingIds = new Set<string>();
    for (const id of state.activeJobIds) {
      if (isValidRemoteJobId(id) && jobs.get(id) !== "terminal") {
        setJobActive(id);
        adoptedPendingIds.add(id);
      }
    }
    for (const contradictedId of state.contradictedJobIds ?? []) {
      if (isValidRemoteJobId(contradictedId)) {
        adoptedPendingIds.add(contradictedId);
      }
    }
    const isPendingJob = (id: string) =>
      adoptedPendingIds.has(id) || jobs.get(id) === "active" || contradictedJobIds.has(id);
    for (const ownedId of state.ownedJobIds ?? []) {
      if (isValidRemoteJobId(ownedId) && isPendingJob(ownedId)) {
        ownedJobIds.add(ownedId);
      }
    }
    for (const confirmedId of state.confirmedProjectJobIds ?? []) {
      if (isValidRemoteJobId(confirmedId) && isPendingJob(confirmedId)) {
        confirmedProjectJobIds.add(confirmedId);
      }
    }
    for (const contradictedId of state.contradictedJobIds ?? []) {
      if (isValidRemoteJobId(contradictedId)) {
        markJobContradicted(contradictedId);
      }
    }
    const isLivePromise = (p: unknown): p is Promise<void> =>
      typeof (p as { then?: unknown } | null)?.then === "function";
    const liveInFlightExecutes = (state.inFlightExecutes ?? []).filter(isLivePromise);
    const liveInFlightMutations = (state.inFlightMutations ?? []).filter(isLivePromise);
    const live = LIVE_DEADLINES.get(state);
    const now = performance.now();
    const rebase = (rem: number | undefined, max: number) =>
      now +
      (typeof rem === "number" && Number.isFinite(rem) ? Math.min(Math.max(0, rem), max) : max);

    if (live) {
      if (live[0]) {
        markUncertainExecute();
        armExecuteGrace(live[1]);
      } else if (state.uncertainExecute) {
        markUncertainExecute();
      }
    } else if (
      typeof state.uncertainExecuteGraceRemainingMs === "number" ||
      (typeof state.uncertainExecuteDeadlineMs === "number" && state.uncertainExecuteDeadlineMs > 0)
    ) {
      // Persisted performance.now() deadlines belong to a previous process clock; rebase on restart.
      markUncertainExecute();
      armExecuteGrace(rebase(state.uncertainExecuteGraceRemainingMs, executeRecoveryGraceMs));
    } else if (state.uncertainExecute) {
      markUncertainExecute();
      if (state.uncertainExecuteDeadlineMs === undefined && liveInFlightExecutes.length === 0) {
        armExecuteGrace(now + executeRecoveryGraceMs);
      }
    }
    if (state.hasInFlightExecute && liveInFlightExecutes.length === 0) {
      markUncertainExecute();
      armExecuteGrace(now + executeRecoveryGraceMs);
    }
    if (live?.[2]) armMutationGrace(live[3]);
    else if (state.uncertainMutation) {
      armMutationGrace(rebase(state.uncertainMutationGraceRemainingMs, mutationRecoveryGraceMs));
    }
    if (state.hasInFlightMutation && liveInFlightMutations.length === 0) {
      armMutationGrace(now + mutationRecoveryGraceMs);
    }
    for (const rawPending of liveInFlightExecutes) {
      if (inheritedExecutes.has(rawPending)) continue;
      inheritedExecutes.add(rawPending);
      rawPending.then(
        () => {
          markUncertainExecute();
          inheritedExecutes.delete(rawPending);
          notifyStateChange();
        },
        (reason) => {
          const inheritedDeadline =
            reason &&
            typeof reason === "object" &&
            typeof (reason as Record<symbol, unknown>)[EXECUTE_DEADLINE_SYMBOL] === "number"
              ? ((reason as Record<symbol, number>)[EXECUTE_DEADLINE_SYMBOL] ?? 0)
              : 0;
          markUncertainExecute();
          armExecuteGrace(
            inheritedDeadline > 0 ? inheritedDeadline : performance.now() + executeRecoveryGraceMs,
          );
          inheritedExecutes.delete(rawPending);
          notifyStateChange();
        },
      );
    }
    for (const rawPending of liveInFlightMutations) {
      if (inheritedMutations.has(rawPending)) continue;
      inheritedMutations.add(rawPending);
      rawPending.then(
        () => {
          inheritedMutations.delete(rawPending);
          notifyStateChange();
        },
        (reason) => {
          const inheritedDeadline =
            reason &&
            typeof reason === "object" &&
            typeof (reason as Record<symbol, unknown>)[MUTATION_DEADLINE_SYMBOL] === "number"
              ? ((reason as Record<symbol, number>)[MUTATION_DEADLINE_SYMBOL] ?? 0)
              : 0;
          armMutationGrace(
            inheritedDeadline > 0 ? inheritedDeadline : performance.now() + mutationRecoveryGraceMs,
          );
          inheritedMutations.delete(rawPending);
          notifyStateChange();
        },
      );
    }
    notifyStateChange();
  };

  const canDiscoverJobs = () =>
    input.canDiscoverJobs ? input.canDiscoverJobs() : input.rawToolNames.has("call_runtime_tool");

  const listProjectJobs = async (
    timeoutMs: number,
    controlOptions?: RemoteControlCallOptions,
    runningOnly = false,
  ) => {
    if (!canDiscoverJobs()) {
      return {
        available: false as const,
        ok: false as const,
        truncated: false as const,
        ids: [] as ReadonlyArray<string>,
      };
    }
    try {
      const result = await input.sendControl(
        "tools/call",
        {
          name: "call_runtime_tool",
          arguments: {
            tool: "list_jobs",
            arguments: {
              project: input.binding.remoteProject,
              limit: 100,
              ...(runningOnly ? { status: "running" } : {}),
            },
          },
        },
        timeoutMs,
        controlOptions,
      );
      return parseListJobs(result, input.binding.remoteProject, runningOnly);
    } catch {
      return {
        available: true as const,
        ok: false as const,
        truncated: false as const,
        ids: [] as ReadonlyArray<string>,
      };
    }
  };

  const probeRunnerControl = async (
    maxProbeMs: number,
    controlOptions?: RemoteControlCallOptions,
  ): Promise<boolean> => {
    if (maxProbeMs <= 0) return false;
    try {
      const probe = await input.sendControl(
        "tools/list",
        {},
        Math.max(1, Math.floor(maxProbeMs)),
        controlOptions,
      );
      return (
        !hasExplicitFailureFlag(probe) &&
        !hasNonEmptyErrorField(probe) &&
        Array.isArray(probe.tools)
      );
    } catch {
      return false;
    }
  };

  const probeAndRecoverUncertainMutation = async (
    maxProbeMs: number,
    controlOptions?: RemoteControlCallOptions,
    isCancelled?: () => boolean,
  ): Promise<boolean> => {
    if (!uncertainMutation) return true;
    if (hasUnsettledMutations()) return false;
    if (performance.now() < uncertainMutationDeadlineMs) return false;
    const snapshotGeneration = uncertainMutationGeneration;
    const snapshotDeadlineMs = uncertainMutationDeadlineMs;
    if (!(await probeRunnerControl(maxProbeMs, controlOptions))) return false;
    if (isCancelled?.()) return false;
    if (
      uncertainMutationGeneration === snapshotGeneration &&
      uncertainMutationDeadlineMs === snapshotDeadlineMs &&
      !hasUnsettledMutations() &&
      performance.now() >= uncertainMutationDeadlineMs
    ) {
      uncertainMutation = false;
      uncertainMutationDeadlineMs = 0;
      notifyStateChange();
      return true;
    }
    return false;
  };

  const executeStop = async (
    observeOnly = false,
    reconcileId?: number,
  ): Promise<RemoteStopResult> => {
    const startStopGeneration = stopGeneration;
    const isSupersededReconcile = () => observeOnly && stopGeneration !== startStopGeneration;
    const supersededResult = (): RemoteStopResult => ({
      attempted: true,
      confirmed: false,
      stoppedJobIds: [],
      detail: "Remote workspace reconciliation was superseded.",
    });
    try {
      if (!hasPendingStopWork()) {
        return { attempted: false, confirmed: true, stoppedJobIds: [] };
      }

      const hadPendingMutation = hasUnsettledMutations() || uncertainMutation;
      const stopControlOptions: RemoteControlCallOptions = {
        allowSessionRebuild: true,
        rebuildBudget: { remaining: MAX_STOP_CONTROL_SESSION_REBUILDS },
      };
      const deadlineMs = performance.now() + stopTimeoutMs;
      const rawRemainingMs = () => Math.floor(deadlineMs - performance.now());
      const hasBudget = () => rawRemainingMs() > 0;
      const boundedTimeoutMs = (capMs: number) => Math.max(1, Math.min(capMs, rawRemainingMs()));

      const tryRecoverUncertainMutation = () =>
        hasBudget() && !isSupersededReconcile()
          ? probeAndRecoverUncertainMutation(
              boundedTimeoutMs(3_000),
              stopControlOptions,
              isSupersededReconcile,
            )
          : Promise.resolve(false);

      // Wait briefly for fenced executes and mutations to settle before discovery.
      if (!observeOnly && (hasUnsettledExecutes() || hasUnsettledMutations()) && hasBudget()) {
        const waitMs = Math.min(1_500, Math.max(100, Math.floor(rawRemainingMs() / 3)));
        await Promise.race([
          Promise.allSettled([...currentInFlightPromises(), ...currentInFlightMutations()]),
          new Promise<void>((resolve) => {
            AbortSignal.timeout(waitMs).addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
      }

      const stopSnapshotSeq = nextExecuteSeq;
      const hadUncertainExecute =
        uncertainExecute || hasUnsettledExecutes() || hasPendingExecuteGrace();
      const targets = new Set<string>();
      const unverifiedActiveIds = new Set<string>();
      for (const [id, state] of jobs.entries()) {
        if (state !== "active") continue;
        if (isVerifiedControlJob(id)) {
          targets.add(id);
        } else {
          unverifiedActiveIds.add(id);
        }
      }
      for (const id of contradictedJobIds) {
        targets.add(id);
      }

      const clearDisprovenUnverifiedIds = (cleanDiscoveryEpoch: number) => {
        if (unverifiedActiveIds.size === 0) return;
        for (const id of Array.from(unverifiedActiveIds)) {
          if (isVerifiedControlJob(id)) {
            unverifiedActiveIds.delete(id);
            continue;
          }
          if ((jobActiveEpoch.get(id) ?? 0) <= cleanDiscoveryEpoch) {
            contradictedJobIds.delete(id);
            jobs.delete(id);
            jobActiveEpoch.delete(id);
            unverifiedActiveIds.delete(id);
          }
        }
      };

      const listProjectJobsForStop = async (capMs: number) => {
        const primary = await listProjectJobs(boundedTimeoutMs(capMs), stopControlOptions);
        if (
          observeOnly ||
          !primary.available ||
          !primary.ok ||
          !primary.truncated ||
          !hasBudget()
        ) {
          return primary;
        }
        // Supplement truncated history pages in stop mode with a running-only query so Force Stop reaches hidden running jobs while keeping truncation unconfirmed.
        const running = await listProjectJobs(boundedTimeoutMs(3_000), stopControlOptions, true);
        if (!running.available || !running.ok || running.ids.length === 0) {
          return primary;
        }
        return { ...primary, ids: Array.from(new Set([...primary.ids, ...running.ids])) };
      };

      const needDiscovery = hadUncertainExecute || unverifiedActiveIds.size > 0;
      let discoveryFailed = false;
      let discoveryConfirmedAfterSettle = !needDiscovery;
      let lastCleanDiscoveryStartedAtMs = -Infinity;
      let lastCleanDiscoveryEpoch = 0;
      let scanUncertainGeneration = -1;
      if (needDiscovery) {
        if (!hasBudget() || (observeOnly && hasUnsettledExecutes())) {
          discoveryFailed = true;
          discoveryConfirmedAfterSettle = false;
        } else {
          const unsettledBeforeInitialDiscovery = hasUnsettledExecutes();
          const initialScanEpoch = currentExecuteEpoch;
          const initialScanStartedAtMs = performance.now();
          const initialScanGeneration = uncertainExecuteGeneration;
          const runningList = await listProjectJobsForStop(4_000);
          if (isSupersededReconcile()) return supersededResult();
          discoveryFailed = !runningList.available || !runningList.ok || runningList.truncated;
          if (discoveryFailed) {
            markUncertainExecute(reconcileId);
          }
          discoveryConfirmedAfterSettle =
            !discoveryFailed && !unsettledBeforeInitialDiscovery && !hasUnsettledExecutes();
          if (discoveryConfirmedAfterSettle) {
            lastCleanDiscoveryStartedAtMs = Math.max(
              lastCleanDiscoveryStartedAtMs,
              initialScanStartedAtMs,
            );
            lastCleanDiscoveryEpoch = Math.max(lastCleanDiscoveryEpoch, initialScanEpoch);
            scanUncertainGeneration = Math.max(scanUncertainGeneration, initialScanGeneration);
          }
          if (runningList.available && runningList.ok) {
            for (const id of runningList.ids) {
              confirmedProjectJobIds.add(id);
              unverifiedActiveIds.delete(id);
              targets.add(id);
              setJobActive(id, reconcileId);
            }
          }
          if (!observeOnly && unsettledBeforeInitialDiscovery && !hasUnsettledExecutes()) {
            if (!hasBudget()) {
              discoveryFailed = true;
              discoveryConfirmedAfterSettle = false;
            } else {
              // An in-flight execute settled during initial discovery; require a fresh scan afterward.
              const settledBeforeRescan = !hasUnsettledExecutes();
              const rescanEpoch = currentExecuteEpoch;
              const rescanStartedAtMs = performance.now();
              const rescanGeneration = uncertainExecuteGeneration;
              const postSettle = await listProjectJobsForStop(3_000);
              discoveryFailed = !postSettle.available || !postSettle.ok || postSettle.truncated;
              if (discoveryFailed) {
                markUncertainExecute(reconcileId);
              }
              discoveryConfirmedAfterSettle =
                !discoveryFailed && settledBeforeRescan && !hasUnsettledExecutes();
              if (discoveryConfirmedAfterSettle) {
                lastCleanDiscoveryStartedAtMs = Math.max(
                  lastCleanDiscoveryStartedAtMs,
                  rescanStartedAtMs,
                );
                lastCleanDiscoveryEpoch = Math.max(lastCleanDiscoveryEpoch, rescanEpoch);
                scanUncertainGeneration = Math.max(scanUncertainGeneration, rescanGeneration);
              }
              if (postSettle.available && postSettle.ok) {
                for (const id of postSettle.ids) {
                  confirmedProjectJobIds.add(id);
                  unverifiedActiveIds.delete(id);
                  targets.add(id);
                  setJobActive(id, reconcileId);
                }
              }
            }
          }
        }
      }

      const tryRecoverInterruptedExecuteGrace = async (): Promise<boolean> => {
        if (!hasPendingExecuteGrace()) return true;
        if (hasUnsettledExecutes()) return false;
        if (discoveryFailed || !discoveryConfirmedAfterSettle) return false;
        if (lastCleanDiscoveryStartedAtMs < uncertainExecuteDeadlineMs) return false;
        if (performance.now() < uncertainExecuteDeadlineMs) return false;
        if (!hasBudget()) return false;
        const snapshotDeadlineMs = uncertainExecuteDeadlineMs;
        const snapshotGeneration = uncertainExecuteGeneration;
        if (!(await probeRunnerControl(boundedTimeoutMs(3_000), stopControlOptions))) {
          return false;
        }
        if (isSupersededReconcile()) return false;
        if (
          hasUnsettledExecutes() ||
          uncertainExecuteDeadlineMs !== snapshotDeadlineMs ||
          uncertainExecuteGeneration !== snapshotGeneration ||
          lastCleanDiscoveryStartedAtMs < uncertainExecuteDeadlineMs ||
          performance.now() < uncertainExecuteDeadlineMs
        ) {
          return false;
        }
        uncertainExecuteGracePending = false;
        uncertainExecuteDeadlineMs = 0;
        return true;
      };

      const confirmedIds = new Set<string>();
      const unconfirmedIds = new Set<string>();
      const observedActiveIds = new Set<string>();
      let observeUnavailable = false;
      let totalStopCalls = 0;

      const stopAndVerifyTargets = async (
        batchIds: ReadonlyArray<string>,
      ): Promise<{
        readonly hasStopTool: boolean;
        readonly newlyDiscoveredIds: ReadonlyArray<string>;
      }> => {
        if (batchIds.length === 0) return { hasStopTool: true, newlyDiscoveredIds: [] };
        for (const id of batchIds) unconfirmedIds.add(id);
        if (!observeOnly && !input.rawToolNames.has("stop_job")) {
          return { hasStopTool: false, newlyDiscoveredIds: [] };
        }

        const allowance = observeOnly
          ? batchIds.length
          : Math.max(0, MAX_STOP_TARGETS - totalStopCalls);
        const actionableIds = batchIds.slice(0, allowance);
        if (!observeOnly) totalStopCalls += actionableIds.length;
        if (actionableIds.length === 0) {
          return { hasStopTool: true, newlyDiscoveredIds: [] };
        }
        const stopFailedIds = new Set<string>();
        for (const jobId of observeOnly ? [] : actionableIds) {
          if (!hasBudget()) {
            stopFailedIds.add(jobId);
            continue;
          }
          try {
            const stopRes = await input.sendControl(
              "tools/call",
              {
                name: "stop_job",
                arguments: {
                  project: input.binding.remoteProject,
                  job_id: jobId,
                },
              },
              boundedTimeoutMs(4_000),
              stopControlOptions,
            );
            if (
              isControlMcpResultFailure(stopRes) ||
              evaluateMcpResultObservedJobStatesDetailed(stopRes, []).hasEnvelopeFailure
            ) {
              stopFailedIds.add(jobId);
            }
          } catch {
            stopFailedIds.add(jobId);
            // Observe below decides which jobs are actually terminal.
          }
        }

        const absenceEligibleIds = new Set<string>();
        const cleanlyObservedActiveIds = new Set<string>();
        if (!input.rawToolNames.has("observe_jobs")) {
          observeUnavailable = true;
        } else {
          for (let offset = 0; offset < actionableIds.length; offset += OBSERVE_BATCH_SIZE) {
            const budget = rawRemainingMs();
            if (budget <= 0) break;
            const batch = actionableIds.slice(offset, offset + OBSERVE_BATCH_SIZE);
            const waitSecs = Math.max(1, Math.min(observeOnly ? 2 : 5, Math.ceil(budget / 1_000)));
            const observeEpoch = currentExecuteEpoch;
            try {
              const observed = await input.sendControl(
                "tools/call",
                {
                  name: "observe_jobs",
                  arguments: {
                    items: batch.map((jobId) => ({ job_id: jobId })),
                    wait_secs: waitSecs,
                    wake_on: "all_terminal",
                  },
                },
                Math.min(5_000, budget),
                stopControlOptions,
              );
              if (isSupersededReconcile()) {
                return { hasStopTool: true, newlyDiscoveredIds: [] };
              }
              const batchSet = new Set(batch);
              const evalRes = evaluateMcpResultObservedJobStatesDetailed(observed, batch, {
                requireExplicitJobIdForTerminal: true,
                allowTrailingObserveFooter: true,
              });
              const obsFailed =
                evalRes.malformed ||
                isControlMcpResultFailure(observed) ||
                evalRes.hasEnvelopeFailure;
              const obsPureTransientError =
                obsFailed && isPureTransientControlResult(observed, evalRes.repr, batchSet);
              if (obsPureTransientError) {
                if (!observeOnly) {
                  for (const jobId of batch) absenceEligibleIds.add(jobId);
                }
              } else {
                for (const jobId of batch) {
                  const evaluatedState = evalRes.states.get(jobId);
                  if (
                    !evalRes.malformed &&
                    !obsFailed &&
                    !evalRes.contradictedIds.has(jobId) &&
                    evaluatedState === "terminal"
                  ) {
                    if ((jobActiveEpoch.get(jobId) ?? 0) <= observeEpoch) {
                      setJobTerminal(jobId);
                      confirmedIds.add(jobId);
                      unconfirmedIds.delete(jobId);
                    }
                  } else if (
                    !evalRes.malformed &&
                    !obsFailed &&
                    !evalRes.contradictedIds.has(jobId) &&
                    evaluatedState === "active"
                  ) {
                    setJobActive(jobId, reconcileId);
                    cleanlyObservedActiveIds.add(jobId);
                    observedActiveIds.add(jobId);
                  } else {
                    markJobContradicted(jobId, reconcileId);
                  }
                }
              }
            } catch (err) {
              if (isSupersededReconcile()) {
                return { hasStopTool: true, newlyDiscoveredIds: [] };
              }
              if (isSessionExpiredControlError(err)) {
                // Session expiry/rebuild failure yields no observation evidence; preserve prior contradiction state.
              } else if (isTransientControlTransportError(err)) {
                if (!observeOnly) {
                  for (const jobId of batch) absenceEligibleIds.add(jobId);
                }
              } else {
                for (const jobId of batch) markJobContradicted(jobId, reconcileId);
              }
            }
          }
        }

        const canConfirmByAbsence = (id: string): boolean =>
          absenceEligibleIds.has(id) && !contradictedJobIds.has(id) && !stopFailedIds.has(id);
        const newlyDiscoveredIds: string[] = [];
        const newlyDiscoveredSet = new Set<string>();
        const actionableIdSet = new Set(actionableIds);
        const actionableStillUnconfirmed = actionableIds.filter((id) => unconfirmedIds.has(id));
        const needRecheck = actionableStillUnconfirmed.some(
          (id) => !cleanlyObservedActiveIds.has(id),
        );
        if (!observeOnly && needRecheck && canDiscoverJobs() && hasBudget()) {
          const recheckEpoch = currentExecuteEpoch;
          const unsettledBeforeRecheck = hasUnsettledExecutes();
          const recheckStartedAtMs = performance.now();
          const recheckGeneration = uncertainExecuteGeneration;
          const recheck = await listProjectJobsForStop(3_000);
          if (!recheck.available || !recheck.ok) {
            discoveryFailed = true;
            markUncertainExecute(reconcileId);
          } else {
            for (const id of recheck.ids) {
              confirmedProjectJobIds.add(id);
              unverifiedActiveIds.delete(id);
              setJobActive(id, reconcileId);
              const wasConfirmed = confirmedIds.delete(id);
              unconfirmedIds.add(id);
              if (!actionableIdSet.has(id) && !wasConfirmed && !newlyDiscoveredSet.has(id)) {
                newlyDiscoveredSet.add(id);
                newlyDiscoveredIds.push(id);
              }
            }
            if (recheck.truncated) {
              discoveryFailed = true;
              markUncertainExecute(reconcileId);
            } else {
              if (!unsettledBeforeRecheck && !hasUnsettledExecutes()) {
                lastCleanDiscoveryStartedAtMs = Math.max(
                  lastCleanDiscoveryStartedAtMs,
                  recheckStartedAtMs,
                );
                lastCleanDiscoveryEpoch = Math.max(lastCleanDiscoveryEpoch, recheckEpoch);
                if (needDiscovery && discoveryConfirmedAfterSettle && !discoveryFailed) {
                  scanUncertainGeneration = Math.max(scanUncertainGeneration, recheckGeneration);
                }
              }
              const stillRunning = new Set(recheck.ids);
              for (const jobId of actionableStillUnconfirmed) {
                if (
                  canConfirmByAbsence(jobId) &&
                  !stillRunning.has(jobId) &&
                  (jobActiveEpoch.get(jobId) ?? 0) <= recheckEpoch
                ) {
                  setJobTerminal(jobId);
                  confirmedIds.add(jobId);
                  unconfirmedIds.delete(jobId);
                }
              }
            }
          }
        }
        return { hasStopTool: true, newlyDiscoveredIds };
      };

      const isUncertaintyCoveredByCleanScan = () =>
        !uncertainExecute ||
        (needDiscovery &&
          discoveryConfirmedAfterSettle &&
          !discoveryFailed &&
          uncertainExecuteGeneration === scanUncertainGeneration);

      if (!observeOnly && targets.size === 0) {
        if (hasUnsettledExecutes()) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote command execution is still in flight; could not confirm workspace is idle.",
            ),
          };
        }
        if (hasUnsettledMutations()) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote file mutation is still in flight; could not confirm workspace is idle.",
            ),
          };
        }
        if (uncertainMutation) {
          await tryRecoverUncertainMutation();
          if (isSupersededReconcile()) return supersededResult();
        }
        if (hasUnsettledExecutes()) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote command execution is still in flight; could not confirm workspace is idle.",
            ),
          };
        }
        if (hasUnsettledMutations()) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote file mutation is still in flight; could not confirm workspace is idle.",
            ),
          };
        }
        if (uncertainMutation) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote file mutation did not confirm completion; could not confirm workspace is idle.",
            ),
          };
        }
        if (
          (needDiscovery && (discoveryFailed || !discoveryConfirmedAfterSettle)) ||
          !isUncertaintyCoveredByCleanScan()
        ) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote runner could not confirm whether the interrupted command left a running job.",
            ),
          };
        }
        if (hasPendingExecuteGrace()) {
          await tryRecoverInterruptedExecuteGrace();
          if (isSupersededReconcile()) return supersededResult();
        }
        if (hasUnsettledExecutes()) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote command execution is still in flight; could not confirm workspace is idle.",
            ),
          };
        }
        if (hasUnsettledMutations()) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote file mutation is still in flight; could not confirm workspace is idle.",
            ),
          };
        }
        if (uncertainMutation) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote file mutation did not confirm completion; could not confirm workspace is idle.",
            ),
          };
        }
        if (hasPendingExecuteGrace()) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote command execution was interrupted before confirmation; waiting for settlement grace window before releasing workspace.",
            ),
          };
        }
        if (
          (needDiscovery && (discoveryFailed || !discoveryConfirmedAfterSettle)) ||
          !isUncertaintyCoveredByCleanScan()
        ) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote runner could not confirm whether the interrupted command left a running job.",
            ),
          };
        }
        if (isSupersededReconcile()) return supersededResult();
        if (!needDiscovery || isUncertaintyCoveredByCleanScan()) {
          clearDisprovenUnverifiedIds(lastCleanDiscoveryEpoch);
        }
        if (unverifiedActiveIds.size > 0) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              `Remote runner did not confirm stop for ${unverifiedActiveIds.size} job(s): ${Array.from(unverifiedActiveIds).join(", ")}.`,
            ),
          };
        }
        const lateActiveIds = new Set<string>(contradictedJobIds);
        for (const [id, st] of jobs.entries()) {
          if (st === "active") lateActiveIds.add(id);
        }
        if (lateActiveIds.size > 0) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              `Remote runner did not confirm stop for ${lateActiveIds.size} job(s): ${Array.from(lateActiveIds).join(", ")}.`,
            ),
          };
        }
        if (hadUncertainExecute && isUncertaintyCoveredByCleanScan()) {
          uncertainExecute = false;
          lastConfirmedCleanSeq = Math.max(lastConfirmedCleanSeq, stopSnapshotSeq);
        }
        if (hasPendingStopWork()) {
          return {
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: safeDetail(
              "Remote runner could not confirm whether the interrupted command left a running job.",
            ),
          };
        }
        return {
          attempted: needDiscovery || hadPendingMutation,
          confirmed: true,
          stoppedJobIds: [],
        };
      }

      const runStopPasses = async (
        initialBatch: ReadonlyArray<string>,
      ): Promise<RemoteStopResult | undefined> => {
        let nextBatch = initialBatch;
        const maxPasses = observeOnly ? 1 : 3;
        for (let pass = 0; pass < maxPasses && nextBatch.length > 0; pass += 1) {
          if (pass > 0 && !hasBudget()) break;
          const result = await stopAndVerifyTargets(nextBatch);
          if (!result.hasStopTool) {
            return {
              attempted: true,
              confirmed: false,
              stoppedJobIds: Array.from(confirmedIds),
              detail: safeDetail(
                `Remote runner cannot stop ${nextBatch.length} job(s): stop_job is unavailable.`,
              ),
            };
          }
          nextBatch = result.newlyDiscoveredIds;
        }
        return undefined;
      };

      const initialAbort = await runStopPasses(Array.from(targets));
      if (isSupersededReconcile()) return supersededResult();
      if (initialAbort) return initialAbort;

      // If an uncertain execute settled while stopping known targets, scan once more post-settlement.
      if (
        !observeOnly &&
        unconfirmedIds.size === 0 &&
        !discoveryFailed &&
        !hasUnsettledExecutes() &&
        needDiscovery &&
        !discoveryConfirmedAfterSettle
      ) {
        if (!hasBudget()) {
          discoveryFailed = true;
          discoveryConfirmedAfterSettle = false;
        } else {
          // An in-flight execute settled while stopping known targets; require a fresh scan.
          const settledBeforeRescan = !hasUnsettledExecutes();
          const rescanEpoch = currentExecuteEpoch;
          const rescanStartedAtMs = performance.now();
          const rescanGeneration = uncertainExecuteGeneration;
          const postSettle = await listProjectJobsForStop(3_000);
          discoveryFailed = !postSettle.available || !postSettle.ok || postSettle.truncated;
          if (discoveryFailed) {
            markUncertainExecute(reconcileId);
          }
          discoveryConfirmedAfterSettle =
            !discoveryFailed && settledBeforeRescan && !hasUnsettledExecutes();
          if (discoveryConfirmedAfterSettle) {
            lastCleanDiscoveryStartedAtMs = Math.max(
              lastCleanDiscoveryStartedAtMs,
              rescanStartedAtMs,
            );
            lastCleanDiscoveryEpoch = Math.max(lastCleanDiscoveryEpoch, rescanEpoch);
            scanUncertainGeneration = Math.max(scanUncertainGeneration, rescanGeneration);
          }
          if (postSettle.available && postSettle.ok && postSettle.ids.length > 0) {
            for (const id of postSettle.ids) {
              confirmedProjectJobIds.add(id);
              unverifiedActiveIds.delete(id);
              setJobActive(id, reconcileId);
              confirmedIds.delete(id);
              unconfirmedIds.add(id);
            }
            if (hasBudget()) {
              const extraAbort = await runStopPasses(postSettle.ids);
              if (extraAbort) return extraAbort;
            }
          }
        }
      }

      if (uncertainMutation && !hasUnsettledMutations()) {
        await tryRecoverUncertainMutation();
        if (isSupersededReconcile()) return supersededResult();
      }
      if (
        hasPendingExecuteGrace() &&
        unconfirmedIds.size === 0 &&
        !discoveryFailed &&
        !hasUnsettledExecutes() &&
        discoveryConfirmedAfterSettle
      ) {
        await tryRecoverInterruptedExecuteGrace();
        if (isSupersededReconcile()) return supersededResult();
      }
      if (isSupersededReconcile()) return supersededResult();
      if (!hasPendingExecuteGrace() && (!needDiscovery || isUncertaintyCoveredByCleanScan())) {
        clearDisprovenUnverifiedIds(lastCleanDiscoveryEpoch);
      }

      for (const [id, state] of jobs.entries()) {
        if (state === "active" && !unconfirmedIds.has(id) && !unverifiedActiveIds.has(id)) {
          confirmedIds.delete(id);
          if (isVerifiedControlJob(id)) {
            unconfirmedIds.add(id);
            if (observeOnly) observedActiveIds.add(id);
          } else {
            unverifiedActiveIds.add(id);
          }
        }
      }
      for (const id of contradictedJobIds) {
        confirmedIds.delete(id);
        unconfirmedIds.add(id);
      }

      const stoppedJobIds = Array.from(confirmedIds);
      const allUncertainResolved = isUncertaintyCoveredByCleanScan();
      if (
        unconfirmedIds.size === 0 &&
        unverifiedActiveIds.size === 0 &&
        !discoveryFailed &&
        !hasUnsettledExecutes() &&
        !hasUnsettledMutations() &&
        !uncertainMutation &&
        !hasPendingExecuteGrace() &&
        allUncertainResolved
      ) {
        if (!observeOnly || hadUncertainExecute) {
          uncertainExecute = false;
          lastConfirmedCleanSeq = Math.max(lastConfirmedCleanSeq, stopSnapshotSeq);
        }
        if (!hasPendingStopWork()) {
          return {
            attempted: !observeOnly || targets.size > 0 || needDiscovery || hadPendingMutation,
            confirmed: true,
            stoppedJobIds,
          };
        }
      }

      const unresolvedIds = Array.from(new Set([...unconfirmedIds, ...unverifiedActiveIds]));
      const reason = hasUnsettledExecutes()
        ? "Remote command execution is still in flight; could not confirm workspace is idle."
        : hasUnsettledMutations()
          ? "Remote file mutation is still in flight; could not confirm workspace is idle."
          : uncertainMutation
            ? "Remote file mutation did not confirm completion; could not confirm workspace is idle."
            : observeOnly && observedActiveIds.size > 0
              ? `Remote workspace still has active remote job(s): ${Array.from(observedActiveIds).join(", ")}.`
              : hasPendingExecuteGrace()
                ? "Remote command execution was interrupted before confirmation; waiting for settlement grace window before releasing workspace."
                : discoveryFailed ||
                    !allUncertainResolved ||
                    (observeOnly && unverifiedActiveIds.size > 0)
                  ? "Remote runner could not confirm whether the interrupted command left a running job."
                  : observeUnavailable
                    ? `Remote runner cannot confirm terminal state for ${unresolvedIds.length} job(s): observe_jobs is unavailable.`
                    : `Remote runner did not confirm ${observeOnly ? "terminal state" : "stop"} for ${unresolvedIds.length} job(s): ${unresolvedIds.join(", ")}.`;
      return {
        attempted: true,
        confirmed: false,
        stoppedJobIds,
        detail: safeDetail(reason),
      };
    } finally {
      if (reconcileId !== undefined && inFlightReconcile?.id === reconcileId) {
        inFlightReconcile = undefined;
      }
    }
  };

  return {
    acquireWriteSlot: (kind, timeoutMs, signal, deadlineMs) => {
      const waitDeadline =
        deadlineMs !== undefined ? deadlineMs : performance.now() + Math.floor(timeoutMs);
      const remainingWaitMs = () => Math.floor(waitDeadline - performance.now());
      if (
        !writeSlotBusy &&
        writeSlotWaiters === 0 &&
        !hasUnsettledMutations() &&
        !uncertainMutation
      ) {
        if (fenced || signal?.aborted) {
          return Promise.resolve({ ok: false as const, reason: "fenced" as const });
        }
        if (!(remainingWaitMs() > 0)) {
          return Promise.resolve({ ok: false as const, reason: "timeout" as const });
        }
        invalidateInFlightReconcile();
        return Promise.resolve(allocateWriteSlot(kind));
      }
      return withWriteSlotLock(async () => {
        while (hasUnsettledMutations()) {
          if (fenced || signal?.aborted) {
            return { ok: false as const, reason: "fenced" as const };
          }
          const remaining = remainingWaitMs();
          if (!(remaining > 0)) {
            return { ok: false as const, reason: "timeout" as const };
          }
          const timerSignal = AbortSignal.timeout(remaining);
          let onTimerAbort: (() => void) | undefined;
          let onCallerAbort: (() => void) | undefined;
          try {
            await Promise.race([
              Promise.allSettled(currentInFlightMutations()),
              new Promise<void>((resolve) => {
                onTimerAbort = () => resolve();
                timerSignal.addEventListener("abort", onTimerAbort, { once: true });
                if (signal) {
                  if (signal.aborted) {
                    resolve();
                    return;
                  }
                  onCallerAbort = () => resolve();
                  signal.addEventListener("abort", onCallerAbort, { once: true });
                }
              }),
            ]);
          } finally {
            if (onTimerAbort) timerSignal.removeEventListener("abort", onTimerAbort);
            if (onCallerAbort && signal) signal.removeEventListener("abort", onCallerAbort);
          }
        }
        if (fenced || signal?.aborted || hasUnsettledMutations()) {
          return { ok: false as const, reason: "fenced" as const };
        }
        if (!(remainingWaitMs() > 0)) {
          return { ok: false as const, reason: "timeout" as const };
        }
        if (uncertainMutation) {
          const remaining = remainingWaitMs();
          if (remaining > 0 && performance.now() >= uncertainMutationDeadlineMs) {
            await probeAndRecoverUncertainMutation(Math.min(3_000, remaining));
          }
          if (uncertainMutation) {
            return { ok: false as const, reason: "uncertain_mutation" as const };
          }
          if (fenced || signal?.aborted || hasUnsettledMutations()) {
            return { ok: false as const, reason: "fenced" as const };
          }
          if (!(remainingWaitMs() > 0)) {
            return { ok: false as const, reason: "timeout" as const };
          }
        }
        invalidateInFlightReconcile();
        return allocateWriteSlot(kind);
      });
    },
    endExecute: (tokenSeq, transportFailed) => {
      const entry = activeExecutes.get(tokenSeq);
      if (!entry) return;
      invalidateInFlightReconcile();
      activeExecutes.delete(tokenSeq);
      if (transportFailed && tokenSeq > lastConfirmedCleanSeq) {
        const deadline = performance.now() + executeRecoveryGraceMs;
        markUncertainExecute();
        armExecuteGrace(deadline);
        notifyStateChange();
        const err = new Error("Remote command execution was interrupted or timed out.");
        Object.defineProperty(err, EXECUTE_DEADLINE_SYMBOL, { value: deadline });
        entry.reject(err);
      } else {
        notifyStateChange();
        entry.resolve();
      }
    },
    endMutation: (tokenSeq, transportFailed) => {
      const entry = activeMutations.get(tokenSeq);
      if (!entry) return;
      invalidateInFlightReconcile();
      activeMutations.delete(tokenSeq);
      if (transportFailed) {
        const deadline = performance.now() + mutationRecoveryGraceMs;
        armMutationGrace(deadline);
        notifyStateChange();
        const err = new Error("Remote file mutation failed or timed out.");
        Object.defineProperty(err, MUTATION_DEADLINE_SYMBOL, { value: deadline });
        entry.reject(err);
      } else {
        notifyStateChange();
        entry.resolve();
      }
    },
    isFenced: () => fenced,
    ingestExecuteOutput: (result, startedAtEpoch) => {
      invalidateInFlightReconcile();
      const output = ingestExecuteOutput(result, startedAtEpoch);
      notifyStateChange();
      return output;
    },
    snapshotExecuteEpoch: () => currentExecuteEpoch,
    noteCorruptedJobControlCall: (
      requestedJobIds: ReadonlyArray<string>,
      toolName?: string,
    ): void => {
      if (toolName !== "observe_jobs") return;
      invalidateInFlightReconcile();
      let changed = false;
      for (const id of requestedJobIds) {
        if (jobs.has(id)) {
          markJobContradicted(id);
          changed = true;
        }
      }
      if (changed) notifyStateChange();
    },
    ingestJobControlOutput,
    exportPendingState,
    adoptPendingState,
    hasPendingStopWork,
    hasVerifiedControlJob: isVerifiedControlJob,
    fence: () => {
      invalidateInFlightReconcile();
      fenced = true;
      if (hasUnsettledExecutes()) {
        markUncertainExecute();
      }
      notifyStateChange();
    },
    stopJobs: () => {
      if (!inFlightStop) {
        stopGeneration += 1;
        invalidateInFlightReconcile();
        inFlightStop = executeStop().finally(() => {
          inFlightStop = undefined;
          pruneSettledTerminalJobs();
          notifyStateChange();
        });
      }
      return inFlightStop;
    },
    reconcilePendingWork: () => {
      if (!hasPendingStopWork()) {
        return Promise.resolve({ attempted: false, confirmed: true, stoppedJobIds: [] });
      }
      if (inFlightReconcile?.promise) {
        return inFlightReconcile.promise;
      }
      const id = ++nextReconcileId;
      const slot: { readonly id: number; promise?: Promise<RemoteStopResult> } = { id };
      inFlightReconcile = slot;
      const promise = executeStop(true, id).finally(() => {
        if (inFlightReconcile?.id === id) {
          inFlightReconcile = undefined;
        }
        pruneSettledTerminalJobs();
        notifyStateChange();
      });
      if (inFlightReconcile === slot) {
        slot.promise = promise;
      }
      return promise;
    },
  };
}
