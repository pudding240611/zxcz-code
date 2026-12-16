import type { RemoteBinding } from "./RemoteBinding.ts";

export interface RemoteStopResult {
  readonly attempted: boolean;
  readonly confirmed: boolean;
  readonly stoppedJobIds: ReadonlyArray<string>;
  readonly detail?: string;
}

export interface RemotePendingWorkState {
  readonly activeJobIds: ReadonlyArray<string>;
  readonly uncertainExecute: boolean;
  readonly uncertainMutation?: boolean | undefined;
  readonly uncertainMutationDeadlineMs?: number | undefined;
  readonly inFlightExecutes?: ReadonlyArray<Promise<void>> | undefined;
  readonly inFlightMutations?: ReadonlyArray<Promise<void>> | undefined;
}

interface RemoteJobTracker {
  readonly acquireWriteSlot: (
    kind: "mutation" | "execute",
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<
    | { readonly ok: true; readonly seq: number }
    | { readonly ok: false; readonly reason: "uncertain_mutation" | "fenced_or_timeout" }
  >;
  readonly endExecute: (tokenSeq: number, transportFailed: boolean) => void;
  readonly endMutation: (tokenSeq: number, transportFailed: boolean) => void;
  readonly isFenced: () => boolean;
  readonly ingestExecuteOutput: (
    result: Readonly<Record<string, unknown>>,
  ) => ReadonlyArray<string>;
  readonly ingestJobControlOutput: (
    result: Readonly<Record<string, unknown>>,
    requestedJobIds: ReadonlyArray<string>,
  ) => void;
  readonly exportPendingState: () => RemotePendingWorkState;
  readonly adoptPendingState: (state: RemotePendingWorkState) => void;
  readonly hasPendingStopWork: () => boolean;
  readonly fence: () => void;
  readonly stopJobs: () => Promise<RemoteStopResult>;
}

const MUTATION_DEADLINE_SYMBOL = Symbol("RemoteMutationDeadlineMs");

const JOB_ID_PATTERN = /\bwc_job_[A-Za-z0-9_-]{1,128}\b/g;
const SAFE_JOB_ID_PATTERN = /^wc_job_[A-Za-z0-9_-]{1,128}$/;
const TOP_STATUS_HEADER_PATTERN =
  /^(pending|running|queued|starting|in_progress|stopping|cancelling|canceling|completed|stopped|failed|cancelled|canceled|timed_out|exited)(?:\s*;\s*exit_code:\s*-?\d+)?\s*$/i;
const STRUCTURED_HEADER_LINE_PATTERN =
  /^(?:job_id|observation_token|command_execution_state|error|next|status|state|exit_code|kind|elapsed_secs|project|suggested_call|stop_effect):/;
const EXECUTION_STATE_HEADER_PATTERN =
  /^(?:command_execution_state|status|state):\s*(running|pending|queued|starting|in_progress|stopping|cancelling|canceling|completed|stopped|failed|cancelled|canceled|timed_out|exited)(?:\s*;\s*exit_code:\s*-?\d+)?\s*$/i;
const ACTIVE_STATES = new Set([
  "running",
  "pending",
  "queued",
  "starting",
  "in_progress",
  "stopping",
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
  "exited",
]);

const DEFAULT_STOP_TIMEOUT_MS = 8_000;
const OBSERVE_BATCH_SIZE = 1;
const MAX_STOP_TARGETS = 64;

function isValidRemoteJobId(jobId: string): boolean {
  return SAFE_JOB_ID_PATTERN.test(jobId) && !/__WS_/i.test(jobId) && !jobId.includes("\u27e6");
}

function asJsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function hasExplicitFailureFlag(record: Readonly<Record<string, unknown>>): boolean {
  return record.success === false || record.ok === false || record.isError === true;
}

function hasNonEmptyErrorField(record: Readonly<Record<string, unknown>>): boolean {
  return (
    record.error !== undefined &&
    record.error !== null &&
    record.error !== false &&
    record.error !== ""
  );
}

function parseGatewayJsonEnvelope(text: string):
  | {
      readonly ok: boolean;
      readonly data: Record<string, unknown>;
      readonly root: Record<string, unknown>;
      readonly textOutput?: string | undefined;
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
    ...(typeof root.output === "string" ? { textOutput: root.output } : {}),
  };
}

function hasFiniteExitCode(record: Record<string, unknown> | undefined): boolean {
  if (!record) return false;
  return (
    (typeof record.exit_code === "number" && Number.isFinite(record.exit_code)) ||
    (typeof record.exitCode === "number" && Number.isFinite(record.exitCode))
  );
}

function hasHeaderExitCode(headerLines: ReadonlyArray<string>): boolean {
  return headerLines.some(
    (line) =>
      /^exit_code:\s*-?\d+\s*$/i.test(line.trim()) ||
      TOP_STATUS_HEADER_PATTERN.exec(line.trim())?.[0].includes("exit_code:") === true,
  );
}

function hasNonEmptyHeaderErrorLine(headerLines: ReadonlyArray<string>): boolean {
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

function hasInvalidStateHeaderLine(headerLines: ReadonlyArray<string>): boolean {
  for (const line of headerLines) {
    const trimmed = line.trim();
    if (
      (/^(?:command_execution_state|status|state):/i.test(trimmed) &&
        !EXECUTION_STATE_HEADER_PATTERN.test(trimmed)) ||
      (/^exit_code:/i.test(trimmed) && !/^exit_code:\s*-?\d+\s*$/i.test(trimmed))
    ) {
      return true;
    }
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
  let sawTerminal = false;
  for (const value of rawValues) {
    if (typeof value !== "string") {
      sawInvalid = true;
      continue;
    }
    const normalized = value.trim().toLowerCase();
    if (ACTIVE_STATES.has(normalized)) return "active";
    if (TERMINAL_STATES.has(normalized)) {
      sawTerminal = true;
    } else {
      sawInvalid = true;
    }
  }
  if (sawInvalid) return "invalid";
  return sawTerminal ? "terminal" : "none";
}

function recordHasActiveState(record: Record<string, unknown> | undefined): boolean {
  return classifyRecordExplicitState(record) === "active";
}

function extractRemoteJobText(result: Readonly<Record<string, unknown>>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function extractLeadingHeaderBlock(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  if (lines.length === 0) return [];
  const first = (lines[0] ?? "").trim();
  const hasTopStatus = TOP_STATUS_HEADER_PATTERN.test(first);
  const hasTopField = STRUCTURED_HEADER_LINE_PATTERN.test(first);
  if (!hasTopStatus && !hasTopField) return [];

  const header: string[] = [lines[0]!];
  let seenJobId = /^job_id:\s*/i.test(first);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) break;
    if (!STRUCTURED_HEADER_LINE_PATTERN.test(trimmed)) break;
    const isJobId = /^job_id:\s*/i.test(trimmed);
    if (isJobId && seenJobId) break;
    if (isJobId) seenJobId = true;
    header.push(line);
  }
  return header;
}

function extractJobIdsFromHeaderLines(
  headerLines: ReadonlyArray<string>,
  options?: { readonly allowNextHintFallback?: boolean | undefined },
): ReadonlyArray<string> {
  const explicitIds: string[] = [];
  const pushValid = (target: string[], candidate: string | undefined) => {
    if (candidate && isValidRemoteJobId(candidate) && !target.includes(candidate)) {
      target.push(candidate);
    }
  };
  for (const line of headerLines) {
    const trimmed = line.trim();
    const jobIdMatch = /^job_id:\s*(wc_job_[A-Za-z0-9_-]+)\s*$/.exec(trimmed);
    if (jobIdMatch) {
      pushValid(explicitIds, jobIdMatch[1]);
    }
  }
  if (explicitIds.length > 0 || !options?.allowNextHintFallback) {
    return explicitIds;
  }
  const hintIds: string[] = [];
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
              if (typeof id === "string") pushValid(hintIds, id);
            }
            continue;
          }
        } catch {
          // Fall through to structured key match on this single `next:` line.
        }
      }
      for (const match of trimmed.match(JOB_ID_PATTERN) ?? []) {
        pushValid(hintIds, match);
      }
    }
  }
  return hintIds;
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

function extractExecuteJobIdInfo(result: Readonly<Record<string, unknown>>): {
  readonly ids: ReadonlyArray<string>;
  readonly explicit: boolean;
} {
  const text = extractRemoteJobText(result);
  if (!text) return { ids: [], explicit: false };
  const pushValid = (target: string[], candidate: unknown) => {
    if (
      typeof candidate === "string" &&
      isValidRemoteJobId(candidate.trim()) &&
      !target.includes(candidate.trim())
    ) {
      target.push(candidate.trim());
    }
  };
  const explicitIds: string[] = [];
  const envelope = parseGatewayJsonEnvelope(text);
  const headerLines = envelope
    ? envelope.textOutput
      ? extractLeadingHeaderBlock(envelope.textOutput.split(/\r?\n/))
      : []
    : extractLeadingHeaderBlock(text.split(/\r?\n/));

  if (envelope) {
    pushValid(explicitIds, extractValidRecordId(envelope.root));
    pushValid(explicitIds, extractValidRecordId(asJsonRecord(envelope.root.job)));
    pushValid(explicitIds, extractValidRecordId(envelope.data));
    pushValid(explicitIds, extractValidRecordId(asJsonRecord(envelope.data.job)));
    for (const rawList of [envelope.root.jobs, envelope.data.jobs]) {
      if (!Array.isArray(rawList)) continue;
      for (const entry of rawList) {
        pushValid(explicitIds, extractValidRecordId(asJsonRecord(entry)));
      }
    }
  }
  for (const id of extractJobIdsFromHeaderLines(headerLines, { allowNextHintFallback: false })) {
    pushValid(explicitIds, id);
  }
  if (explicitIds.length > 0) {
    return { ids: explicitIds, explicit: true };
  }
  const hintIds: string[] = [];
  for (const id of extractJobIdsFromHeaderLines(headerLines, { allowNextHintFallback: true })) {
    pushValid(hintIds, id);
  }
  return { ids: hintIds, explicit: false };
}

function classifyHeaderState(
  headerLines: ReadonlyArray<string>,
): "active" | "terminal" | undefined {
  let seenTerminal = false;
  for (const line of headerLines) {
    const trimmed = line.trim();
    const stateMatch = EXECUTION_STATE_HEADER_PATTERN.exec(trimmed);
    if (stateMatch?.[1]) {
      const normalized = stateMatch[1].toLowerCase();
      if (ACTIVE_STATES.has(normalized)) return "active";
      if (TERMINAL_STATES.has(normalized)) seenTerminal = true;
    }
  }
  const firstLine = (headerLines[0] ?? "").trim();
  const topStatus = TOP_STATUS_HEADER_PATTERN.exec(firstLine);
  if (topStatus?.[1]) {
    const normalized = topStatus[1].toLowerCase();
    if (ACTIVE_STATES.has(normalized)) return "active";
    if (TERMINAL_STATES.has(normalized)) seenTerminal = true;
  }
  if (
    hasInvalidStateHeaderLine(headerLines) ||
    (hasNonEmptyHeaderErrorLine(headerLines) && !hasHeaderExitCode(headerLines))
  ) {
    return undefined;
  }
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
    if (!TOP_STATUS_HEADER_PATTERN.test(trimmed) && !STRUCTURED_HEADER_LINE_PATTERN.test(trimmed)) {
      sawNonHeaderLine = true;
      continue;
    }
    sawHeaderLine = true;
    const block: string[] = [lines[i]!];
    let seenJobId = /^job_id:\s*/i.test(trimmed);
    const blockIds = new Set(
      extractJobIdsFromHeaderLines([lines[i]!], { allowNextHintFallback: false }),
    );
    let j = i + 1;
    while (j < lines.length) {
      const nextTrimmed = lines[j]!.trim();
      if (!nextTrimmed || !STRUCTURED_HEADER_LINE_PATTERN.test(nextTrimmed)) break;
      const isJobId = /^job_id:\s*/i.test(nextTrimmed);
      if (isJobId && seenJobId) break;
      const lineIds = extractJobIdsFromHeaderLines([lines[j]!], { allowNextHintFallback: false });
      if (blockIds.size > 0 && lineIds.some((id) => !blockIds.has(id))) break;
      if (isJobId) seenJobId = true;
      for (const id of lineIds) blockIds.add(id);
      block.push(lines[j]!);
      j += 1;
    }
    i = j - 1;
    blocks.push({
      lines: block,
      leadingSection: !sawBlankLineAfterHeader && !sawNonHeaderLine,
      explicitIds: extractJobIdsFromHeaderLines(block, { allowNextHintFallback: false }),
    });
  }
  return blocks;
}

function evaluateObservedJobStates(
  text: string,
  candidateIds: ReadonlyArray<string>,
  options?: { readonly requireExplicitJobIdForTerminal?: boolean | undefined },
): ReadonlyMap<string, EvaluatedObservedJobState> {
  const states = new Map<string, EvaluatedObservedJobState>();
  if (candidateIds.length === 0) return states;

  const markAllCandidates = (state: EvaluatedObservedJobState) => {
    for (const candidateId of candidateIds) {
      mergeEvaluatedJobState(states, candidateId, state);
    }
  };

  const envelope = parseGatewayJsonEnvelope(text);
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

    const rootClass = classifyWrapperState(envelope.root);
    const dataClass =
      envelope.data === envelope.root ? rootClass : classifyWrapperState(envelope.data);
    const envelopeActive =
      rootClass === "active" ||
      dataClass === "active" ||
      recordHasActiveState(rootJobRecord) ||
      recordHasActiveState(dataJobRecord);
    const envelopeInvalid =
      !envelope.ok ||
      rootClass === "invalid" ||
      dataClass === "invalid" ||
      rootJobMalformed ||
      dataJobMalformed ||
      rootJobsMalformed ||
      dataJobsMalformed;
    const envelopeExplicitId =
      extractValidRecordId(dataJobRecord) ??
      extractValidRecordId(rootJobRecord) ??
      extractValidRecordId(envelope.data) ??
      extractValidRecordId(envelope.root);

    const markScope = (state: "active" | "invalid") => {
      if (envelopeExplicitId && candidateIds.includes(envelopeExplicitId)) {
        mergeEvaluatedJobState(states, envelopeExplicitId, state);
      } else if (envelopeExplicitId === undefined) {
        markAllCandidates(state);
      }
    };
    if (envelopeActive) markScope("active");
    if (envelopeInvalid) markScope("invalid");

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
      const explicitRecordId = invalidIdField ? undefined : extractValidRecordId(record);
      const recordFailed =
        !envelope.ok ||
        hasExplicitFailureFlag(record) ||
        (hasNonEmptyErrorField(record) && !hasFiniteExitCode(record));
      const jobClass = isWrapper
        ? classifyWrapperState(record)
        : classifyRecordExplicitState(record);

      if (!isWrapper && explicitRecordId === undefined) {
        if (invalidIdField || recordFailed || jobClass === "invalid") {
          markAllCandidates("invalid");
        } else if (jobClass === "active") {
          markAllCandidates("active");
        }
        if (typeof record.output === "string" && record.output.trim()) {
          const nested = evaluateObservedJobStates(record.output, candidateIds, {
            requireExplicitJobIdForTerminal: true,
          });
          for (const [id, nestedState] of nested.entries()) {
            if (nestedState === "active" || nestedState === "invalid") {
              mergeEvaluatedJobState(states, id, nestedState);
            }
          }
        }
        continue;
      }

      if (invalidIdField) {
        if (envelopeExplicitId && candidateIds.includes(envelopeExplicitId)) {
          mergeEvaluatedJobState(states, envelopeExplicitId, "invalid");
        } else {
          markAllCandidates("invalid");
        }
      }

      const targetId =
        explicitRecordId !== undefined
          ? candidateIds.includes(explicitRecordId)
            ? explicitRecordId
            : undefined
          : isWrapper && candidateIds.length === 1
            ? candidateIds[0]!
            : undefined;
      if (!targetId) continue;

      const wrapperHasOnlyOtherIds =
        isWrapper &&
        explicitRecordId === undefined &&
        allJsonExplicitIds.size > 0 &&
        !allJsonExplicitIds.has(targetId);
      const allowWrapperTerminal =
        !(isWrapper && explicitRecordId === undefined) ||
        (!wrapperHasOnlyOtherIds && options?.requireExplicitJobIdForTerminal !== true);

      if (jobClass === "active" || (envelopeActive && explicitRecordId === undefined)) {
        mergeEvaluatedJobState(states, targetId, "active");
      } else if (
        recordFailed ||
        jobClass === "invalid" ||
        (envelopeInvalid && explicitRecordId === undefined)
      ) {
        mergeEvaluatedJobState(states, targetId, "invalid");
      } else if (jobClass === "terminal" && allowWrapperTerminal) {
        mergeEvaluatedJobState(states, targetId, "terminal");
      }

      if (record !== envelope.root && typeof record.output === "string" && record.output.trim()) {
        const nestedRequireExplicitId =
          explicitRecordId === undefined
            ? options?.requireExplicitJobIdForTerminal === true || wrapperHasOnlyOtherIds
            : false;
        const nested = evaluateObservedJobStates(record.output, [targetId], {
          requireExplicitJobIdForTerminal: nestedRequireExplicitId,
        });
        const nestedState = nested.get(targetId);
        if (nestedState === "active") {
          mergeEvaluatedJobState(states, targetId, "active");
        } else if (nestedState === "invalid") {
          mergeEvaluatedJobState(states, targetId, "invalid");
        } else if (
          nestedState === "terminal" &&
          jobClass === "none" &&
          !envelopeActive &&
          !envelopeInvalid &&
          !recordFailed &&
          (!wrapperHasOnlyOtherIds || explicitRecordId !== undefined)
        ) {
          mergeEvaluatedJobState(states, targetId, "terminal");
        }
      }
    }

    if (envelope.textOutput) {
      const textTargets =
        envelopeExplicitId !== undefined
          ? candidateIds.includes(envelopeExplicitId)
            ? [envelopeExplicitId]
            : []
          : candidateIds;
      if (textTargets.length > 0) {
        const hasAnyOtherJsonId =
          envelopeExplicitId === undefined &&
          allJsonExplicitIds.size > 0 &&
          textTargets.some((id) => !allJsonExplicitIds.has(id));
        const textRequireId =
          envelopeExplicitId !== undefined
            ? false
            : options?.requireExplicitJobIdForTerminal === true || hasAnyOtherJsonId;
        const fromText = evaluateObservedJobStates(envelope.textOutput, textTargets, {
          requireExplicitJobIdForTerminal: textRequireId,
        });
        for (const [id, st] of fromText.entries()) {
          if (st === "active" || st === "invalid") {
            mergeEvaluatedJobState(states, id, st);
          } else if (st === "terminal" && !envelopeInvalid && !envelopeActive) {
            mergeEvaluatedJobState(states, id, "terminal");
          }
        }
      }
    }
    return states;
  }

  const scannedBlocks = scanPlainTextHeaderBlocks(text);
  const hasExplicitHeaderIds = scannedBlocks.some((block) => block.explicitIds.length > 0);
  if (hasExplicitHeaderIds) {
    for (const block of scannedBlocks) {
      const relevantIds = block.explicitIds.filter((id) => candidateIds.includes(id));
      if (relevantIds.length === 0) continue;
      const classified = classifyHeaderState(block.lines);
      for (const jobId of relevantIds) {
        if (classified === "active") {
          mergeEvaluatedJobState(states, jobId, "active");
        } else if (classified === "terminal" && block.leadingSection) {
          mergeEvaluatedJobState(states, jobId, "terminal");
        } else {
          mergeEvaluatedJobState(states, jobId, "invalid");
        }
      }
    }
    return states;
  }

  if (candidateIds.length === 1) {
    const jobId = candidateIds[0]!;
    const headerLines = extractLeadingHeaderBlock(text.split(/\r?\n/));
    if (headerLines.length > 0) {
      const hintHeaderIds = extractJobIdsFromHeaderLines(headerLines, {
        allowNextHintFallback: true,
      });
      const classified = classifyHeaderState(headerLines);
      if (
        classified === "active" &&
        (hintHeaderIds.includes(jobId) || hintHeaderIds.length === 0)
      ) {
        mergeEvaluatedJobState(states, jobId, "active");
      } else if (
        classified === "terminal" &&
        !options?.requireExplicitJobIdForTerminal &&
        (hintHeaderIds.includes(jobId) || hintHeaderIds.length === 0)
      ) {
        mergeEvaluatedJobState(states, jobId, "terminal");
      } else if (
        hasInvalidStateHeaderLine(headerLines) ||
        (hasNonEmptyHeaderErrorLine(headerLines) && !hasHeaderExitCode(headerLines))
      ) {
        mergeEvaluatedJobState(states, jobId, "invalid");
      }
    }
  }
  return states;
}

function parseObservedJobStates(
  text: string,
  candidateIds: ReadonlyArray<string>,
  options?: { readonly requireExplicitJobIdForTerminal?: boolean | undefined },
): ReadonlyMap<string, "active" | "terminal"> {
  const evaluated = evaluateObservedJobStates(text, candidateIds, options);
  const resolved = new Map<string, "active" | "terminal">();
  for (const [id, st] of evaluated.entries()) {
    if (st === "active" || st === "terminal") {
      resolved.set(id, st);
    }
  }
  return resolved;
}

const LIST_JOBS_ROW_PATTERN =
  /^(wc_job_[A-Za-z0-9_-]+)\s*\|\s*(running|pending|queued|starting|in_progress|stopping|cancelling|canceling|completed|stopped|failed|cancelled|canceled|timed_out|exited)(?:\s*\||\s*$)/i;
const LIST_JOBS_METADATA_PATTERN =
  /^(elapsed_secs|kind|project|matched_count|truncated|continuation|has_more|status|exit_code):\s*(.*)$/i;

function isFailedListEnvelope(record: Readonly<Record<string, unknown>>): boolean {
  if (
    hasExplicitFailureFlag(record) ||
    (record.exit_code !== undefined && record.exit_code !== null && record.exit_code !== 0) ||
    (record.exitCode !== undefined && record.exitCode !== null && record.exitCode !== 0) ||
    hasNonEmptyErrorField(record)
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
  for (const key of ["truncated", "has_more", "hasMore"] as const) {
    const val = record[key];
    if (val !== undefined && val !== null && typeof val !== "boolean") {
      return true;
    }
  }
  for (const key of ["continuation", "next_cursor"] as const) {
    const val = record[key];
    if (val !== undefined && val !== null && typeof val !== "string") {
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
    (record.continuation !== undefined &&
      record.continuation !== null &&
      record.continuation !== "") ||
    (record.next_cursor !== undefined && record.next_cursor !== null && record.next_cursor !== "")
  );
}

function parsePlainListJobsText(sourceText: string): {
  readonly available: true;
  readonly ok: boolean;
  readonly truncated: boolean;
  readonly ids: ReadonlyArray<string>;
  readonly totalRowCount: number;
} {
  const ids: string[] = [];
  let truncated = false;
  let sawRow = false;
  let totalRowCount = 0;
  let sawNoJobs = false;
  let matchedCountRaw: string | undefined;
  for (const rawLine of sourceText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const rowMatch = LIST_JOBS_ROW_PATTERN.exec(trimmed);
    if (rowMatch?.[1] && rowMatch[2]) {
      const id = rowMatch[1];
      if (!isValidRemoteJobId(id)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      }
      sawRow = true;
      totalRowCount += 1;
      const state = rowMatch[2].toLowerCase();
      if (ACTIVE_STATES.has(state) && !ids.includes(id)) {
        ids.push(id);
      } else if (!ACTIVE_STATES.has(state) && !TERMINAL_STATES.has(state)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      }
      continue;
    }
    if (/^no jobs\.?$/i.test(trimmed)) {
      sawNoJobs = true;
      continue;
    }
    const metaMatch = LIST_JOBS_METADATA_PATTERN.exec(trimmed);
    if (metaMatch?.[1]) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2]?.trim() ?? "";
      if (key === "truncated" || key === "has_more") {
        if (/^true$/i.test(val)) {
          truncated = true;
        } else if (!/^false$/i.test(val)) {
          return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
        }
      } else if (key === "continuation" && val !== "" && !/^(?:null|none)$/i.test(val)) {
        truncated = true;
      } else if (key === "status" && !/^(?:ok|success|succeeded|completed)$/i.test(val)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      } else if (key === "exit_code" && !/^0$/.test(val)) {
        return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
      } else if (key === "matched_count") {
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
    (sawNoJobs && hasContradictoryMatchedCount(matchedCountRaw, 0, false)) ||
    (sawRow && hasContradictoryMatchedCount(matchedCountRaw, totalRowCount, truncated))
  ) {
    return { available: true, ok: false, truncated: false, ids: [], totalRowCount: 0 };
  }
  return { available: true, ok: true, truncated, ids, totalRowCount };
}

function parseJsonJobsArray(
  rawJobs: ReadonlyArray<unknown>,
): { readonly ok: true; readonly ids: ReadonlyArray<string> } | { readonly ok: false } {
  const ids: string[] = [];
  for (const rawJob of rawJobs) {
    const record = asJsonRecord(rawJob);
    const id =
      typeof record?.job_id === "string"
        ? record.job_id
        : typeof record?.id === "string"
          ? record.id
          : undefined;
    const jobState = classifyRecordExplicitState(record);
    if (
      !record ||
      !id ||
      !isValidRemoteJobId(id) ||
      hasExplicitFailureFlag(record) ||
      (hasNonEmptyErrorField(record) && !hasFiniteExitCode(record)) ||
      (jobState !== "active" && jobState !== "terminal")
    ) {
      return { ok: false };
    }
    if (jobState === "active" && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return { ok: true, ids };
}

function parseListJobsRunning(result: Readonly<Record<string, unknown>>): {
  readonly available: true;
  readonly ok: boolean;
  readonly truncated: boolean;
  readonly ids: ReadonlyArray<string>;
} {
  if (result.isError === true || !Array.isArray(result.content)) {
    return { available: true, ok: false, truncated: false, ids: [] };
  }
  const text = extractRemoteJobText(result);
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    const root = asJsonRecord(parsedJson);
    if (!root || isFailedListEnvelope(root) || root.job !== undefined) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    const outerTruncated = isTruncatedListEnvelope(root);
    if (typeof root.output === "string") {
      const inner = parsePlainListJobsText(root.output);
      const combinedTruncated = outerTruncated || inner.truncated;
      if (
        !inner.ok ||
        hasContradictoryMatchedCount(root.matched_count, inner.totalRowCount, combinedTruncated)
      ) {
        return { available: true, ok: false, truncated: false, ids: [] };
      }
      if (root.jobs !== undefined) {
        if (!Array.isArray(root.jobs)) {
          return { available: true, ok: false, truncated: false, ids: [] };
        }
        const parsedRootJobs = parseJsonJobsArray(root.jobs);
        if (
          !parsedRootJobs.ok ||
          inner.totalRowCount !== root.jobs.length ||
          parsedRootJobs.ids.length !== inner.ids.length ||
          !parsedRootJobs.ids.every((id) => inner.ids.includes(id))
        ) {
          return { available: true, ok: false, truncated: false, ids: [] };
        }
      }
      return { available: true, ok: true, truncated: combinedTruncated, ids: inner.ids };
    }
    if (
      root.output !== undefined &&
      root.output !== null &&
      typeof root.output !== "string" &&
      asJsonRecord(root.output) === undefined
    ) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    const data = asJsonRecord(root.output) ?? root;
    if (
      (data !== root &&
        (isFailedListEnvelope(data) || data.job !== undefined || root.jobs !== undefined)) ||
      !Array.isArray(data.jobs)
    ) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    const finalTruncated = outerTruncated || isTruncatedListEnvelope(data);
    if (
      hasContradictoryMatchedCount(data.matched_count, data.jobs.length, finalTruncated) ||
      (data !== root &&
        hasContradictoryMatchedCount(root.matched_count, data.jobs.length, finalTruncated))
    ) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    const parsedJobs = parseJsonJobsArray(data.jobs);
    if (!parsedJobs.ok) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    if (data !== root && data.output !== undefined && data.output !== null) {
      if (typeof data.output !== "string") {
        return { available: true, ok: false, truncated: false, ids: [] };
      }
      const nestedText = parsePlainListJobsText(data.output);
      const combinedTruncated = finalTruncated || nestedText.truncated;
      if (
        !nestedText.ok ||
        hasContradictoryMatchedCount(data.matched_count, data.jobs.length, combinedTruncated) ||
        hasContradictoryMatchedCount(root.matched_count, data.jobs.length, combinedTruncated) ||
        nestedText.totalRowCount !== data.jobs.length ||
        parsedJobs.ids.length !== nestedText.ids.length ||
        !parsedJobs.ids.every((id) => nestedText.ids.includes(id))
      ) {
        return { available: true, ok: false, truncated: false, ids: [] };
      }
      return {
        available: true,
        ok: true,
        truncated: combinedTruncated,
        ids: parsedJobs.ids,
      };
    }
    return {
      available: true,
      ok: true,
      truncated: finalTruncated,
      ids: parsedJobs.ids,
    };
  }

  const plain = parsePlainListJobsText(text);
  return {
    available: plain.available,
    ok: plain.ok,
    truncated: plain.truncated,
    ids: plain.ids,
  };
}

export function createRemoteJobTracker(input: {
  readonly binding: RemoteBinding;
  readonly rawToolNames: ReadonlySet<string>;
  readonly sendControl: (
    method: string,
    params: unknown,
    timeoutMs: number,
  ) => Promise<Record<string, unknown>>;
  readonly redactIrreversible: (text: string) => string;
  readonly stopTimeoutMs?: number | undefined;
  readonly mutationRecoveryGraceMs?: number | undefined;
}): RemoteJobTracker {
  const jobs = new Map<string, "active" | "terminal">();
  let nextExecuteSeq = 0;
  let lastConfirmedCleanSeq = 0;
  const activeExecutes = new Map<
    number,
    { readonly promise: Promise<void>; readonly resolve: () => void }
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
  let uncertainMutation = false;
  let uncertainMutationDeadlineMs = 0;
  let inFlightStop: Promise<RemoteStopResult> | undefined;

  const stopTimeoutMs = Math.max(1_000, input.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
  const mutationRecoveryGraceMs = Math.max(
    1,
    Math.floor(input.mutationRecoveryGraceMs ?? DEFAULT_STOP_TIMEOUT_MS),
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
  ): { readonly ok: true; readonly seq: number } => {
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
      return { ok: true, seq };
    }
    const seq = ++nextExecuteSeq;
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    activeExecutes.set(seq, { promise, resolve });
    return { ok: true, seq };
  };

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
      uncertainMutation ||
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

  const ingestExecuteOutput = (
    result: Readonly<Record<string, unknown>>,
  ): ReadonlyArray<string> => {
    const idInfo = extractExecuteJobIdInfo(result);
    const ids = idInfo.ids;
    const text = extractRemoteJobText(result);
    const envelope = text ? parseGatewayJsonEnvelope(text) : undefined;
    if (ids.length === 0) {
      if (envelope) {
        const rootJob = asJsonRecord(envelope.root.job);
        const dataJob =
          envelope.data !== envelope.root ? asJsonRecord(envelope.data.job) : undefined;
        const rootJobMalformed = envelope.root.job !== undefined && rootJob === undefined;
        const dataJobMalformed =
          envelope.data !== envelope.root &&
          envelope.data.job !== undefined &&
          dataJob === undefined;
        const rootJobsMalformed =
          envelope.root.jobs !== undefined && !Array.isArray(envelope.root.jobs);
        const dataJobsMalformed =
          envelope.data !== envelope.root &&
          envelope.data.jobs !== undefined &&
          !Array.isArray(envelope.data.jobs);
        const jobEntries: Array<Record<string, unknown>> = [];
        let malformedJobEntry =
          rootJobMalformed || dataJobMalformed || rootJobsMalformed || dataJobsMalformed;
        for (const rawList of [
          envelope.root.jobs,
          envelope.data !== envelope.root ? envelope.data.jobs : undefined,
        ]) {
          if (!Array.isArray(rawList)) continue;
          for (const entry of rawList) {
            const rec = asJsonRecord(entry);
            if (!rec) {
              malformedJobEntry = true;
            } else {
              jobEntries.push(rec);
            }
          }
        }
        const inspectedRecords = [
          envelope.root,
          ...(envelope.data !== envelope.root ? [envelope.data] : []),
          ...(rootJob ? [rootJob] : []),
          ...(dataJob ? [dataJob] : []),
          ...jobEntries,
        ];
        const hasActiveOrInvalidJson = inspectedRecords.some((rec) => {
          const recClass = classifyRecordExplicitState(rec);
          return recClass === "active" || recClass === "invalid";
        });
        const hasFailedEntry = [
          ...(rootJob ? [rootJob] : []),
          ...(dataJob ? [dataJob] : []),
          ...jobEntries,
        ].some(
          (rec) =>
            hasExplicitFailureFlag(rec) || (hasNonEmptyErrorField(rec) && !hasFiniteExitCode(rec)),
        );
        const hasUnattributedJobItems = jobEntries.length > 0;
        const rootClass = classifyRecordExplicitState(envelope.root);
        const dataClass = classifyRecordExplicitState(envelope.data);
        const innerHeader = envelope.textOutput
          ? extractLeadingHeaderBlock(envelope.textOutput.split(/\r?\n/))
          : [];
        const innerHeaderState = classifyHeaderState(innerHeader);
        const innerInvalid =
          hasInvalidStateHeaderLine(innerHeader) ||
          (hasNonEmptyHeaderErrorLine(innerHeader) && !hasHeaderExitCode(innerHeader));
        const hasExitCode = inspectedRecords.some((rec) => hasFiniteExitCode(rec));
        const hasTerminalState =
          (!innerInvalid && (innerHeaderState === "terminal" || hasHeaderExitCode(innerHeader))) ||
          rootClass === "terminal" ||
          dataClass === "terminal" ||
          classifyRecordExplicitState(rootJob) === "terminal" ||
          classifyRecordExplicitState(dataJob) === "terminal";
        const hasErrorExitProof =
          !innerInvalid &&
          (hasExitCode || innerHeaderState === "terminal" || hasHeaderExitCode(innerHeader));
        if (
          malformedJobEntry ||
          hasActiveOrInvalidJson ||
          hasUnattributedJobItems ||
          innerHeaderState === "active" ||
          innerInvalid
        ) {
          uncertainExecute = true;
        } else if (
          (!hasExitCode && !hasTerminalState) ||
          ((!envelope.ok || result.isError === true || hasFailedEntry) && !hasErrorExitProof)
        ) {
          uncertainExecute = true;
        }
      } else if (text.trim().length > 0) {
        const headerLines = extractLeadingHeaderBlock(text.split(/\r?\n/));
        const headerState = classifyHeaderState(headerLines);
        const invalidHeaderState =
          hasInvalidStateHeaderLine(headerLines) ||
          (hasNonEmptyHeaderErrorLine(headerLines) && !hasHeaderExitCode(headerLines));
        const hasAffirmativeTerminalHeader =
          !invalidHeaderState && (headerState === "terminal" || hasHeaderExitCode(headerLines));
        if (headerState === "active" || invalidHeaderState || !hasAffirmativeTerminalHeader) {
          uncertainExecute = true;
        }
      } else {
        uncertainExecute = true;
      }
      return [];
    }
    const observed = parseObservedJobStates(text, ids, {
      requireExplicitJobIdForTerminal: !idInfo.explicit,
    });
    const rootJob = envelope ? asJsonRecord(envelope.root.job) : undefined;
    const dataJob =
      envelope && envelope.data !== envelope.root ? asJsonRecord(envelope.data.job) : undefined;
    const envelopeActive =
      envelope !== undefined &&
      (recordHasActiveState(envelope.root) ||
        recordHasActiveState(envelope.data) ||
        (rootJob !== undefined &&
          extractValidRecordId(rootJob) === undefined &&
          recordHasActiveState(rootJob)) ||
        (dataJob !== undefined &&
          extractValidRecordId(dataJob) === undefined &&
          recordHasActiveState(dataJob)));
    for (const id of ids) {
      const observedState = observed.get(id);
      let nextState: "active" | "terminal";
      if (envelopeActive) {
        nextState = "active";
      } else if (result.isError === true) {
        nextState =
          observedState === "terminal" && envelope?.ok !== false
            ? "terminal"
            : jobs.get(id) === "terminal"
              ? "terminal"
              : "active";
      } else {
        nextState = observedState ?? (jobs.get(id) === "terminal" ? "terminal" : "active");
      }
      jobs.set(id, nextState);
    }
    return ids;
  };

  const ingestJobControlOutput = (
    result: Readonly<Record<string, unknown>>,
    requestedJobIds: ReadonlyArray<string>,
  ): void => {
    const targetIds = requestedJobIds.filter((id) => jobs.has(id));
    if (targetIds.length === 0) return;
    const text = extractRemoteJobText(result);
    if (!text) return;
    const envelope = parseGatewayJsonEnvelope(text);
    const isErrorResult = result.isError === true || envelope?.ok === false;
    const observed = parseObservedJobStates(text, targetIds, {
      requireExplicitJobIdForTerminal: true,
    });
    for (const [id, state] of observed.entries()) {
      if (jobs.has(id) && !(isErrorResult && state === "terminal")) {
        jobs.set(id, state);
      }
    }
  };

  const exportPendingState = (): RemotePendingWorkState => {
    const activeJobIds: string[] = [];
    for (const [id, state] of jobs.entries()) {
      if (state === "active") activeJobIds.push(id);
    }
    const unsettledExecutes = currentInFlightPromises();
    const unsettledMutations = currentInFlightMutations();
    return {
      activeJobIds,
      uncertainExecute: uncertainExecute || unsettledExecutes.length > 0,
      ...(uncertainMutation ? { uncertainMutation: true, uncertainMutationDeadlineMs } : {}),
      ...(unsettledExecutes.length > 0 ? { inFlightExecutes: unsettledExecutes } : {}),
      ...(unsettledMutations.length > 0 ? { inFlightMutations: unsettledMutations } : {}),
    };
  };

  const adoptPendingState = (state: RemotePendingWorkState): void => {
    for (const id of state.activeJobIds) {
      if (isValidRemoteJobId(id) && jobs.get(id) !== "terminal") {
        jobs.set(id, "active");
      }
    }
    if (state.uncertainExecute) {
      uncertainExecute = true;
    }
    if (state.uncertainMutation) {
      uncertainMutation = true;
      uncertainMutationDeadlineMs = Math.max(
        uncertainMutationDeadlineMs,
        state.uncertainMutationDeadlineMs ?? performance.now() + mutationRecoveryGraceMs,
      );
    }
    for (const pending of state.inFlightExecutes ?? []) {
      let tracked!: Promise<void>;
      tracked = Promise.resolve(pending)
        .catch(() => undefined)
        .finally(() => {
          inheritedExecutes.delete(tracked);
          uncertainExecute = true;
        });
      inheritedExecutes.add(tracked);
    }
    for (const rawPending of state.inFlightMutations ?? []) {
      if (inheritedMutations.has(rawPending)) continue;
      inheritedMutations.add(rawPending);
      rawPending.then(
        () => {
          inheritedMutations.delete(rawPending);
        },
        (reason) => {
          const inheritedDeadline =
            reason &&
            typeof reason === "object" &&
            typeof (reason as Record<symbol, unknown>)[MUTATION_DEADLINE_SYMBOL] === "number"
              ? ((reason as Record<symbol, number>)[MUTATION_DEADLINE_SYMBOL] ?? 0)
              : 0;
          uncertainMutation = true;
          uncertainMutationDeadlineMs = Math.max(
            uncertainMutationDeadlineMs,
            inheritedDeadline > 0 ? inheritedDeadline : performance.now() + mutationRecoveryGraceMs,
          );
          inheritedMutations.delete(rawPending);
        },
      );
    }
  };

  const listRunningJobs = async (timeoutMs: number) => {
    if (!input.rawToolNames.has("call_runtime_tool")) {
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
              status: "running",
            },
          },
        },
        timeoutMs,
      );
      return parseListJobsRunning(result);
    } catch {
      return {
        available: true as const,
        ok: false as const,
        truncated: false as const,
        ids: [] as ReadonlyArray<string>,
      };
    }
  };

  const probeAndRecoverUncertainMutation = async (maxProbeMs: number): Promise<boolean> => {
    if (!uncertainMutation) return true;
    if (hasUnsettledMutations()) return false;
    if (performance.now() < uncertainMutationDeadlineMs) return false;
    if (maxProbeMs <= 0) return false;
    try {
      const probe = await input.sendControl("tools/list", {}, Math.max(1, Math.floor(maxProbeMs)));
      if (
        Array.isArray(probe.tools) &&
        !hasUnsettledMutations() &&
        performance.now() >= uncertainMutationDeadlineMs
      ) {
        uncertainMutation = false;
        uncertainMutationDeadlineMs = 0;
        return true;
      }
    } catch {
      // Keep uncertainMutation true when the runner cannot confirm liveness.
    }
    return false;
  };

  const executeStop = async (): Promise<RemoteStopResult> => {
    if (!hasPendingStopWork()) {
      return { attempted: false, confirmed: true, stoppedJobIds: [] };
    }

    const hadPendingMutation = hasUnsettledMutations() || uncertainMutation;
    const deadlineMs = performance.now() + stopTimeoutMs;
    const rawRemainingMs = () => Math.floor(deadlineMs - performance.now());
    const hasBudget = () => rawRemainingMs() > 0;
    const boundedTimeoutMs = (capMs: number) => Math.max(1, Math.min(capMs, rawRemainingMs()));

    const tryRecoverUncertainMutation = () =>
      hasBudget()
        ? probeAndRecoverUncertainMutation(boundedTimeoutMs(3_000))
        : Promise.resolve(false);

    // Wait briefly for fenced executes and mutations to settle before discovery.
    if ((hasUnsettledExecutes() || hasUnsettledMutations()) && hasBudget()) {
      const waitMs = Math.min(1_500, Math.max(100, Math.floor(rawRemainingMs() / 3)));
      await Promise.race([
        Promise.allSettled([...currentInFlightPromises(), ...currentInFlightMutations()]),
        new Promise<void>((resolve) => {
          AbortSignal.timeout(waitMs).addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    }

    const stopSnapshotSeq = nextExecuteSeq;
    const hadUncertainExecute = uncertainExecute || hasUnsettledExecutes();
    const targets = new Set<string>();
    for (const [id, state] of jobs.entries()) {
      if (state === "active") targets.add(id);
    }

    let discoveryFailed = false;
    let discoveryConfirmedAfterSettle = !hadUncertainExecute;
    if (hadUncertainExecute) {
      if (!hasBudget()) {
        discoveryFailed = true;
        discoveryConfirmedAfterSettle = false;
      } else {
        const unsettledBeforeInitialDiscovery = hasUnsettledExecutes();
        const runningList = await listRunningJobs(boundedTimeoutMs(4_000));
        discoveryFailed = !runningList.available || !runningList.ok || runningList.truncated;
        if (discoveryFailed) {
          uncertainExecute = true;
        }
        discoveryConfirmedAfterSettle =
          !discoveryFailed && !unsettledBeforeInitialDiscovery && !hasUnsettledExecutes();
        for (const id of runningList.ids) {
          targets.add(id);
          jobs.set(id, "active");
        }
        if (unsettledBeforeInitialDiscovery && !hasUnsettledExecutes()) {
          if (!hasBudget()) {
            discoveryFailed = true;
            discoveryConfirmedAfterSettle = false;
          } else {
            // An in-flight execute settled during initial discovery; require a fresh scan afterward.
            const settledBeforeRescan = !hasUnsettledExecutes();
            const postSettle = await listRunningJobs(boundedTimeoutMs(3_000));
            discoveryFailed = !postSettle.available || !postSettle.ok || postSettle.truncated;
            if (discoveryFailed) {
              uncertainExecute = true;
            }
            discoveryConfirmedAfterSettle =
              !discoveryFailed && settledBeforeRescan && !hasUnsettledExecutes();
            for (const id of postSettle.ids) {
              targets.add(id);
              jobs.set(id, "active");
            }
          }
        }
      }
    }

    const confirmedIds = new Set<string>();
    const unconfirmedIds = new Set<string>();
    let totalStopCalls = 0;

    const stopAndVerifyTargets = async (
      batchIds: ReadonlyArray<string>,
    ): Promise<{
      readonly hasStopTool: boolean;
      readonly newlyDiscoveredIds: ReadonlyArray<string>;
    }> => {
      if (batchIds.length === 0) return { hasStopTool: true, newlyDiscoveredIds: [] };
      for (const id of batchIds) unconfirmedIds.add(id);
      if (!input.rawToolNames.has("stop_job")) {
        return { hasStopTool: false, newlyDiscoveredIds: [] };
      }

      const allowance = Math.max(0, MAX_STOP_TARGETS - totalStopCalls);
      const actionableIds = batchIds.slice(0, allowance);
      totalStopCalls += actionableIds.length;
      if (actionableIds.length === 0) {
        return { hasStopTool: true, newlyDiscoveredIds: [] };
      }
      for (const jobId of actionableIds) {
        if (!hasBudget()) break;
        try {
          await input.sendControl(
            "tools/call",
            {
              name: "stop_job",
              arguments: {
                project: input.binding.remoteProject,
                job_id: jobId,
              },
            },
            boundedTimeoutMs(4_000),
          );
        } catch {
          // Observe below decides which jobs are actually terminal.
        }
      }

      const activelyObserved = new Set<string>();
      if (input.rawToolNames.has("observe_jobs")) {
        for (let offset = 0; offset < actionableIds.length; offset += OBSERVE_BATCH_SIZE) {
          const budget = rawRemainingMs();
          if (budget <= 0) break;
          const batch = actionableIds.slice(offset, offset + OBSERVE_BATCH_SIZE);
          const waitSecs = Math.max(1, Math.min(5, Math.ceil(budget / 1_000)));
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
            );
            if (observed.isError !== true) {
              const parsed = parseObservedJobStates(extractRemoteJobText(observed), batch, {
                requireExplicitJobIdForTerminal: true,
              });
              for (const jobId of batch) {
                const observedState = parsed.get(jobId);
                if (observedState === "terminal") {
                  jobs.set(jobId, "terminal");
                  confirmedIds.add(jobId);
                  unconfirmedIds.delete(jobId);
                } else if (observedState === "active") {
                  activelyObserved.add(jobId);
                }
              }
            }
          } catch {
            // Fall through to running-jobs verification.
          }
        }
      }

      const newlyDiscoveredIds: string[] = [];
      const actionableStillUnconfirmed = actionableIds.filter((id) => unconfirmedIds.has(id));
      const needRecheck = actionableStillUnconfirmed.some((id) => !activelyObserved.has(id));
      if (needRecheck && input.rawToolNames.has("call_runtime_tool") && hasBudget()) {
        const recheck = await listRunningJobs(boundedTimeoutMs(3_000));
        if (!recheck.available || !recheck.ok) {
          discoveryFailed = true;
          uncertainExecute = true;
        } else {
          for (const id of recheck.ids) {
            jobs.set(id, "active");
            const wasConfirmed = confirmedIds.delete(id);
            unconfirmedIds.add(id);
            if (!actionableIds.includes(id) && !wasConfirmed && !newlyDiscoveredIds.includes(id)) {
              newlyDiscoveredIds.push(id);
            }
          }
          if (recheck.truncated) {
            discoveryFailed = true;
            uncertainExecute = true;
          } else {
            const stillRunning = new Set(recheck.ids);
            for (const jobId of actionableStillUnconfirmed) {
              if (!activelyObserved.has(jobId) && !stillRunning.has(jobId)) {
                jobs.set(jobId, "terminal");
                confirmedIds.add(jobId);
                unconfirmedIds.delete(jobId);
              }
            }
          }
        }
      }
      return { hasStopTool: true, newlyDiscoveredIds };
    };

    if (targets.size === 0) {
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
      if (hadUncertainExecute && (discoveryFailed || !discoveryConfirmedAfterSettle)) {
        return {
          attempted: true,
          confirmed: false,
          stoppedJobIds: [],
          detail: safeDetail(
            "Remote runner could not confirm whether the interrupted command left a running job.",
          ),
        };
      }
      if (hadUncertainExecute) {
        uncertainExecute = false;
        lastConfirmedCleanSeq = Math.max(lastConfirmedCleanSeq, stopSnapshotSeq);
      }
      return {
        attempted: hadUncertainExecute || hadPendingMutation,
        confirmed: true,
        stoppedJobIds: [],
      };
    }

    const runStopPasses = async (
      initialBatch: ReadonlyArray<string>,
    ): Promise<RemoteStopResult | undefined> => {
      let nextBatch = initialBatch;
      for (let pass = 0; pass < 3 && nextBatch.length > 0; pass += 1) {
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
    if (initialAbort) return initialAbort;

    // If an uncertain execute settled while stopping known targets, scan once more post-settlement.
    if (
      unconfirmedIds.size === 0 &&
      !discoveryFailed &&
      !hasUnsettledExecutes() &&
      hadUncertainExecute &&
      !discoveryConfirmedAfterSettle
    ) {
      if (!hasBudget()) {
        discoveryFailed = true;
        discoveryConfirmedAfterSettle = false;
      } else {
        const settledBeforeRescan = !hasUnsettledExecutes();
        const postSettle = await listRunningJobs(boundedTimeoutMs(3_000));
        discoveryFailed = !postSettle.available || !postSettle.ok || postSettle.truncated;
        if (discoveryFailed) {
          uncertainExecute = true;
        }
        discoveryConfirmedAfterSettle =
          !discoveryFailed && settledBeforeRescan && !hasUnsettledExecutes();
        if (postSettle.available && postSettle.ok && postSettle.ids.length > 0) {
          for (const id of postSettle.ids) {
            jobs.set(id, "active");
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
    }

    const stoppedJobIds = Array.from(confirmedIds);
    const allUncertainResolved = !hadUncertainExecute || discoveryConfirmedAfterSettle;
    if (
      unconfirmedIds.size === 0 &&
      !discoveryFailed &&
      !hasUnsettledExecutes() &&
      !hasUnsettledMutations() &&
      !uncertainMutation &&
      allUncertainResolved
    ) {
      uncertainExecute = false;
      lastConfirmedCleanSeq = Math.max(lastConfirmedCleanSeq, stopSnapshotSeq);
      return {
        attempted: true,
        confirmed: true,
        stoppedJobIds,
      };
    }

    const reason = hasUnsettledExecutes()
      ? "Remote command execution is still in flight; could not confirm workspace is idle."
      : hasUnsettledMutations()
        ? "Remote file mutation is still in flight; could not confirm workspace is idle."
        : uncertainMutation
          ? "Remote file mutation did not confirm completion; could not confirm workspace is idle."
          : discoveryFailed || !allUncertainResolved
            ? "Remote runner could not confirm whether the interrupted command left a running job."
            : `Remote runner did not confirm stop for ${unconfirmedIds.size} job(s): ${Array.from(unconfirmedIds).join(", ")}.`;
    return {
      attempted: true,
      confirmed: false,
      stoppedJobIds,
      detail: safeDetail(reason),
    };
  };

  return {
    acquireWriteSlot: (kind, timeoutMs, signal) => {
      if (
        !writeSlotBusy &&
        writeSlotWaiters === 0 &&
        !hasUnsettledMutations() &&
        !uncertainMutation
      ) {
        if (fenced || signal?.aborted) {
          return Promise.resolve({ ok: false as const, reason: "fenced_or_timeout" as const });
        }
        return Promise.resolve(allocateWriteSlot(kind));
      }
      const waitDeadline = performance.now() + Math.max(1, Math.floor(timeoutMs));
      return withWriteSlotLock(async () => {
        while (hasUnsettledMutations()) {
          if (fenced || signal?.aborted) {
            return { ok: false as const, reason: "fenced_or_timeout" as const };
          }
          const remaining = Math.floor(waitDeadline - performance.now());
          if (remaining <= 0) {
            return { ok: false as const, reason: "fenced_or_timeout" as const };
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
          return { ok: false as const, reason: "fenced_or_timeout" as const };
        }
        if (uncertainMutation) {
          const remaining = Math.floor(waitDeadline - performance.now());
          if (remaining > 0 && performance.now() >= uncertainMutationDeadlineMs) {
            await probeAndRecoverUncertainMutation(Math.min(3_000, remaining));
          }
          if (uncertainMutation) {
            return { ok: false as const, reason: "uncertain_mutation" as const };
          }
          if (fenced || signal?.aborted || hasUnsettledMutations()) {
            return { ok: false as const, reason: "fenced_or_timeout" as const };
          }
        }
        return allocateWriteSlot(kind);
      });
    },
    endExecute: (tokenSeq, transportFailed) => {
      const entry = activeExecutes.get(tokenSeq);
      activeExecutes.delete(tokenSeq);
      if (transportFailed && tokenSeq > lastConfirmedCleanSeq) {
        uncertainExecute = true;
      }
      entry?.resolve();
    },
    endMutation: (tokenSeq, transportFailed) => {
      const entry = activeMutations.get(tokenSeq);
      activeMutations.delete(tokenSeq);
      if (transportFailed) {
        const deadline = performance.now() + mutationRecoveryGraceMs;
        uncertainMutation = true;
        uncertainMutationDeadlineMs = Math.max(uncertainMutationDeadlineMs, deadline);
        const err = new Error("Remote file mutation failed or timed out.");
        Object.defineProperty(err, MUTATION_DEADLINE_SYMBOL, { value: deadline });
        entry?.reject(err);
      } else {
        entry?.resolve();
      }
    },
    isFenced: () => fenced,
    ingestExecuteOutput,
    ingestJobControlOutput,
    exportPendingState,
    adoptPendingState,
    hasPendingStopWork,
    fence: () => {
      fenced = true;
      if (hasUnsettledExecutes()) {
        uncertainExecute = true;
      }
    },
    stopJobs: () => {
      if (!inFlightStop) {
        inFlightStop = executeStop().finally(() => {
          inFlightStop = undefined;
        });
      }
      return inFlightStop;
    },
  };
}
