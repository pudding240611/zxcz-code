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
}

interface RemoteJobTracker {
  readonly beginExecute: () => number;
  readonly endExecute: (tokenSeq: number, transportFailed: boolean) => void;
  readonly ingestExecuteOutput: (
    result: Readonly<Record<string, unknown>>,
  ) => ReadonlyArray<string>;
  readonly ingestJobControlOutput: (result: Readonly<Record<string, unknown>>) => void;
  readonly exportPendingState: () => RemotePendingWorkState;
  readonly adoptPendingState: (state: RemotePendingWorkState) => void;
  readonly hasPendingStopWork: () => boolean;
  readonly fence: () => void;
  readonly stopJobs: () => Promise<RemoteStopResult>;
}

const JOB_ID_PATTERN = /\bwc_job_[A-Za-z0-9_-]{1,128}\b/g;
const SINGLE_JOB_ID_PATTERN = /\bwc_job_[A-Za-z0-9_-]{1,128}\b/;
const SAFE_JOB_ID_PATTERN = /^wc_job_[A-Za-z0-9_-]{1,128}$/;
const TOP_STATUS_HEADER_PATTERN =
  /^(pending|running|queued|starting|completed|stopped|failed|cancelled|canceled|timed_out|exited)(?:\s*;\s*exit_code:\s*-?\d+|\s*$)/i;
const STRUCTURED_HEADER_LINE_PATTERN =
  /^(?:job_id|observation_token|command_execution_state|error|next|status|exit_code|kind|elapsed_secs|project|suggested_call|stop_effect):/;
const EXECUTION_STATE_HEADER_PATTERN =
  /^command_execution_state:\s*(running|pending|queued|starting|completed|stopped|failed|cancelled|canceled|timed_out|exited)\b/im;
const ACTIVE_STATES = new Set(["running", "pending", "queued", "starting"]);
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
const OBSERVE_BATCH_SIZE = 8;

function isValidRemoteJobId(jobId: string): boolean {
  return SAFE_JOB_ID_PATTERN.test(jobId) && !/__WS_/i.test(jobId) && !jobId.includes("\u27e6");
}

function asJsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseGatewayJsonEnvelope(
  text: string,
):
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false }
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
  if (root.success === false || (root.error !== undefined && root.error !== null)) {
    return { ok: false };
  }
  return { ok: true, data: asJsonRecord(root.output) ?? root };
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
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) break;
    if (!STRUCTURED_HEADER_LINE_PATTERN.test(trimmed)) break;
    header.push(line);
  }
  return header;
}

function extractJobIdsFromHeaderLines(headerLines: ReadonlyArray<string>): ReadonlyArray<string> {
  const ids: string[] = [];
  const pushValid = (candidate: string | undefined) => {
    if (candidate && isValidRemoteJobId(candidate) && !ids.includes(candidate)) {
      ids.push(candidate);
    }
  };
  for (const line of headerLines) {
    const trimmed = line.trim();
    const jobIdMatch = /^job_id:\s*(wc_job_[A-Za-z0-9_-]+)\s*$/.exec(trimmed);
    if (jobIdMatch) {
      pushValid(jobIdMatch[1]);
      continue;
    }
    if (/^next:\s*observe_jobs\b/.test(trimmed)) {
      const itemsMatch = /\bitems=(\[[^\]]*\])/.exec(trimmed);
      if (itemsMatch?.[1]) {
        try {
          const parsedItems = JSON.parse(itemsMatch[1]) as unknown;
          if (Array.isArray(parsedItems)) {
            for (const entry of parsedItems) {
              const id = asJsonRecord(entry)?.job_id;
              if (typeof id === "string") pushValid(id);
            }
            continue;
          }
        } catch {
          // Fall through to structured key match on this single `next:` line.
        }
      }
      for (const match of trimmed.match(JOB_ID_PATTERN) ?? []) {
        pushValid(match);
      }
    }
  }
  return ids;
}

function extractAuthoritativeExecuteJobIds(
  result: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> {
  const text = extractRemoteJobText(result);
  if (!text) return [];
  const envelope = parseGatewayJsonEnvelope(text);
  if (envelope) {
    if (!envelope.ok) return [];
    const candidates = [envelope.data.job_id, asJsonRecord(envelope.data.job)?.job_id];
    return candidates.filter((v): v is string => typeof v === "string" && isValidRemoteJobId(v));
  }
  const headerLines = extractLeadingHeaderBlock(text.split(/\r?\n/));
  return extractJobIdsFromHeaderLines(headerLines);
}

function classifyHeaderState(
  headerLines: ReadonlyArray<string>,
): "active" | "terminal" | undefined {
  const joined = headerLines.join("\n");
  const execStateMatch = EXECUTION_STATE_HEADER_PATTERN.exec(joined);
  if (execStateMatch?.[1]) {
    const normalized = execStateMatch[1].toLowerCase();
    if (ACTIVE_STATES.has(normalized)) return "active";
    if (TERMINAL_STATES.has(normalized)) return "terminal";
  }
  const firstLine = (headerLines[0] ?? "").trim();
  const topStatus = TOP_STATUS_HEADER_PATTERN.exec(firstLine);
  if (topStatus?.[1]) {
    const normalized = topStatus[1].toLowerCase();
    if (ACTIVE_STATES.has(normalized)) return "active";
    if (TERMINAL_STATES.has(normalized)) return "terminal";
  }
  return undefined;
}

function parseObservedJobStates(
  text: string,
  candidateIds: ReadonlyArray<string>,
): ReadonlyMap<string, "active" | "terminal"> {
  const states = new Map<string, "active" | "terminal">();
  if (candidateIds.length === 0) return states;

  const envelope = parseGatewayJsonEnvelope(text);
  if (envelope) {
    if (!envelope.ok) return states;
    const rawJobs = Array.isArray(envelope.data.jobs) ? envelope.data.jobs : [envelope.data];
    for (const rawJob of rawJobs) {
      const record = asJsonRecord(rawJob);
      if (!record) continue;
      const id =
        typeof record.job_id === "string"
          ? record.job_id
          : typeof record.id === "string"
            ? record.id
            : undefined;
      if (!id || !candidateIds.includes(id)) continue;
      const stateVal = String(
        record.command_execution_state ?? record.status ?? record.state ?? "",
      ).toLowerCase();
      if (ACTIVE_STATES.has(stateVal) || stateVal === "pending") {
        states.set(id, "active");
      } else if (TERMINAL_STATES.has(stateVal) && states.get(id) !== "active") {
        states.set(id, "terminal");
      }
    }
    return states;
  }

  if (candidateIds.length === 1) {
    const jobId = candidateIds[0]!;
    const headerLines = extractLeadingHeaderBlock(text.split(/\r?\n/));
    if (headerLines.length > 0) {
      const classified = classifyHeaderState(headerLines);
      if (classified) {
        states.set(jobId, classified);
      }
    }
    return states;
  }

  const headerBlocks = collectMultiJobHeaderBlocks(text, candidateIds);
  for (const jobId of candidateIds) {
    for (const headerLines of headerBlocks.get(jobId) ?? []) {
      const classified = classifyHeaderState(headerLines);
      if (classified === "active") {
        states.set(jobId, "active");
        break;
      }
      if (classified === "terminal" && !states.has(jobId)) {
        states.set(jobId, "terminal");
      }
    }
  }
  return states;
}

function collectMultiJobHeaderBlocks(
  text: string,
  jobIds: ReadonlyArray<string>,
): Map<string, Array<ReadonlyArray<string>>> {
  const blocks = new Map<string, Array<ReadonlyArray<string>>>();
  const pushBlock = (jobId: string, headerLines: ReadonlyArray<string>) => {
    const existing = blocks.get(jobId);
    if (existing) {
      existing.push(headerLines);
    } else {
      blocks.set(jobId, [headerLines]);
    }
  };
  const paragraphs = text.split(/\r?\n\s*\r?\n/);
  for (const paragraph of paragraphs) {
    const headerLines = extractLeadingHeaderBlock(paragraph.split(/\r?\n/));
    if (headerLines.length === 0) continue;
    const idsInParagraph = extractJobIdsFromHeaderLines(headerLines).filter((id) =>
      jobIds.includes(id),
    );
    if (idsInParagraph.length === 1) {
      pushBlock(idsInParagraph[0]!, headerLines);
    }
  }
  if (blocks.size === jobIds.length) {
    return blocks;
  }
  const lines = text.split(/\r?\n/);
  const anchors: Array<{ readonly index: number; readonly jobId: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!/^(?:job_id:\s*|next:\s*observe_jobs\b)/.test(trimmed)) {
      continue;
    }
    const match = trimmed.match(SINGLE_JOB_ID_PATTERN);
    if (match && jobIds.includes(match[0])) {
      const prevAnchored = anchors.at(-1)?.index ?? -1;
      const prevLine = i > 0 ? (lines[i - 1] ?? "").trim() : "";
      const start =
        i > 0 && i - 1 > prevAnchored && TOP_STATUS_HEADER_PATTERN.test(prevLine) ? i - 1 : i;
      anchors.push({ index: start, jobId: match[0] });
    }
  }
  for (let i = 0; i < anchors.length; i += 1) {
    const current = anchors[i]!;
    if (blocks.has(current.jobId)) continue;
    const end = anchors[i + 1]?.index ?? lines.length;
    const headerLines = extractLeadingHeaderBlock(lines.slice(current.index, end));
    if (headerLines.length > 0) {
      pushBlock(current.jobId, headerLines);
    }
  }
  return blocks;
}

const LIST_JOBS_ROW_PATTERN =
  /^(wc_job_[A-Za-z0-9_-]+)\s*\|\s*(running|pending|queued|starting|completed|stopped|failed|cancelled|canceled|timed_out|exited)(?:\s*\||\s*$)/i;
const LIST_JOBS_METADATA_PATTERN =
  /^(?:no jobs\.?|(?:elapsed_secs|kind|project|matched_count|truncated|continuation|has_more|status|exit_code):\s*.*)$/i;

function parsePlainListJobsText(sourceText: string): {
  readonly available: true;
  readonly ok: boolean;
  readonly truncated: boolean;
  readonly ids: ReadonlyArray<string>;
} {
  const ids: string[] = [];
  let truncated = false;
  for (const rawLine of sourceText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const rowMatch = LIST_JOBS_ROW_PATTERN.exec(trimmed);
    if (rowMatch?.[1] && rowMatch[2]) {
      const id = rowMatch[1];
      if (!isValidRemoteJobId(id)) {
        return { available: true, ok: false, truncated: false, ids: [] };
      }
      const state = rowMatch[2].toLowerCase();
      if (ACTIVE_STATES.has(state) && !ids.includes(id)) {
        ids.push(id);
      } else if (!ACTIVE_STATES.has(state) && !TERMINAL_STATES.has(state)) {
        return { available: true, ok: false, truncated: false, ids: [] };
      }
      continue;
    }
    if (LIST_JOBS_METADATA_PATTERN.test(trimmed)) {
      if (/^truncated:\s*true$/i.test(trimmed)) {
        truncated = true;
      }
      continue;
    }
    return { available: true, ok: false, truncated: false, ids: [] };
  }
  return { available: true, ok: true, truncated, ids };
}

function parseListJobsRunning(result: Readonly<Record<string, unknown>>): {
  readonly available: true;
  readonly ok: boolean;
  readonly truncated: boolean;
  readonly ids: ReadonlyArray<string>;
} {
  if (result.isError === true) {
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
    if (!root || root.success === false || (root.error !== undefined && root.error !== null)) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    if (typeof root.output === "string") {
      return parsePlainListJobsText(root.output);
    }
    const data = asJsonRecord(root.output) ?? root;
    if (!Array.isArray(data.jobs)) {
      return { available: true, ok: false, truncated: false, ids: [] };
    }
    const ids: string[] = [];
    for (const rawJob of data.jobs) {
      const record = asJsonRecord(rawJob);
      const id =
        typeof record?.job_id === "string"
          ? record.job_id
          : typeof record?.id === "string"
            ? record.id
            : undefined;
      const stateVal = String(
        record?.command_execution_state ?? record?.status ?? record?.state ?? "",
      ).toLowerCase();
      if (
        !id ||
        !isValidRemoteJobId(id) ||
        (!ACTIVE_STATES.has(stateVal) && !TERMINAL_STATES.has(stateVal))
      ) {
        return { available: true, ok: false, truncated: false, ids: [] };
      }
      if (ACTIVE_STATES.has(stateVal) && !ids.includes(id)) {
        ids.push(id);
      }
    }
    return {
      available: true,
      ok: true,
      truncated: data.truncated === true,
      ids,
    };
  }

  return parsePlainListJobsText(text);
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
}): RemoteJobTracker {
  const jobs = new Map<string, "active" | "terminal">();
  let nextExecuteSeq = 0;
  let lastConfirmedCleanSeq = 0;
  const activeExecuteSeqs = new Set<number>();
  let uncertainExecute = false;
  let inFlightStop: Promise<RemoteStopResult> | undefined;

  const stopTimeoutMs = Math.max(1_000, input.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);

  const safeDetail = (text: string) => {
    try {
      return input.redactIrreversible(text);
    } catch {
      return "Remote runner did not confirm that running jobs stopped.";
    }
  };

  const hasPendingStopWork = () => {
    if (input.binding.access !== "write") return false;
    if (uncertainExecute || activeExecuteSeqs.size > 0) return true;
    for (const state of jobs.values()) {
      if (state === "active") return true;
    }
    return false;
  };

  const ingestExecuteOutput = (
    result: Readonly<Record<string, unknown>>,
  ): ReadonlyArray<string> => {
    const ids = extractAuthoritativeExecuteJobIds(result);
    if (ids.length === 0) return [];
    const text = extractRemoteJobText(result);
    const observed = parseObservedJobStates(text, ids);
    for (const id of ids) {
      const nextState = observed.get(id) ?? (jobs.get(id) === "terminal" ? "terminal" : "active");
      jobs.set(id, nextState);
    }
    return ids;
  };

  const ingestJobControlOutput = (result: Readonly<Record<string, unknown>>): void => {
    const knownIds = Array.from(jobs.keys());
    if (knownIds.length === 0) return;
    const text = extractRemoteJobText(result);
    if (!text) return;
    const observed = parseObservedJobStates(text, knownIds);
    for (const [id, state] of observed.entries()) {
      if (jobs.has(id)) {
        jobs.set(id, state);
      }
    }
  };

  const exportPendingState = (): RemotePendingWorkState => {
    const activeJobIds: string[] = [];
    for (const [id, state] of jobs.entries()) {
      if (state === "active") activeJobIds.push(id);
    }
    return {
      activeJobIds,
      uncertainExecute: uncertainExecute || activeExecuteSeqs.size > 0,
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

  const executeStop = async (): Promise<RemoteStopResult> => {
    if (!hasPendingStopWork()) {
      return { attempted: false, confirmed: true, stoppedJobIds: [] };
    }

    const stopSnapshotSeq = nextExecuteSeq;
    const deadlineMs = performance.now() + stopTimeoutMs;
    const remainingMs = () => Math.max(250, Math.floor(deadlineMs - performance.now()));
    const hadUncertainExecute = uncertainExecute || activeExecuteSeqs.size > 0;
    const targets = new Set<string>();
    for (const [id, state] of jobs.entries()) {
      if (state === "active") targets.add(id);
    }

    let discoveryFailed = false;
    if (hadUncertainExecute) {
      const runningList = await listRunningJobs(Math.min(4_000, remainingMs()));
      discoveryFailed = !runningList.available || !runningList.ok || runningList.truncated;
      for (const id of runningList.ids) {
        targets.add(id);
        if (jobs.get(id) !== "terminal") {
          jobs.set(id, "active");
        }
      }
    }

    if (targets.size === 0) {
      if (hadUncertainExecute && discoveryFailed) {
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
      return { attempted: hadUncertainExecute, confirmed: true, stoppedJobIds: [] };
    }

    const targetIds = Array.from(targets);
    if (!input.rawToolNames.has("stop_job")) {
      return {
        attempted: true,
        confirmed: false,
        stoppedJobIds: [],
        detail: safeDetail(
          `Remote runner cannot stop ${targetIds.length} job(s): stop_job is unavailable.`,
        ),
      };
    }

    for (const jobId of targetIds) {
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
          Math.min(4_000, remainingMs()),
        );
      } catch {
        // Observe below decides which jobs are actually terminal.
      }
    }

    const confirmedIds = new Set<string>();
    const unconfirmedIds = new Set<string>(targetIds);
    const activelyObserved = new Set<string>();

    if (input.rawToolNames.has("observe_jobs")) {
      for (let offset = 0; offset < targetIds.length; offset += OBSERVE_BATCH_SIZE) {
        const batch = targetIds.slice(offset, offset + OBSERVE_BATCH_SIZE);
        const budget = remainingMs();
        const waitSecs = Math.max(1, Math.min(5, Math.floor(budget / 1_000)));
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
            Math.max(1_000, budget),
          );
          if (observed.isError !== true) {
            const parsed = parseObservedJobStates(extractRemoteJobText(observed), batch);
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

    if (unconfirmedIds.size > 0 && input.rawToolNames.has("call_runtime_tool")) {
      const recheck = await listRunningJobs(Math.min(3_000, remainingMs()));
      if (recheck.ok && !recheck.truncated) {
        const stillRunning = new Set(recheck.ids);
        for (const jobId of Array.from(unconfirmedIds)) {
          if (!activelyObserved.has(jobId) && !stillRunning.has(jobId)) {
            jobs.set(jobId, "terminal");
            confirmedIds.add(jobId);
            unconfirmedIds.delete(jobId);
          }
        }
      }
    }

    const stoppedJobIds = Array.from(confirmedIds);
    if (unconfirmedIds.size === 0 && !discoveryFailed) {
      uncertainExecute = false;
      lastConfirmedCleanSeq = Math.max(lastConfirmedCleanSeq, stopSnapshotSeq);
      return {
        attempted: true,
        confirmed: true,
        stoppedJobIds,
      };
    }

    const reason = discoveryFailed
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
    beginExecute: () => {
      const seq = ++nextExecuteSeq;
      activeExecuteSeqs.add(seq);
      return seq;
    },
    endExecute: (tokenSeq, transportFailed) => {
      activeExecuteSeqs.delete(tokenSeq);
      if (transportFailed && tokenSeq > lastConfirmedCleanSeq) {
        uncertainExecute = true;
      }
    },
    ingestExecuteOutput,
    ingestJobControlOutput,
    exportPendingState,
    adoptPendingState,
    hasPendingStopWork,
    fence: () => {
      if (activeExecuteSeqs.size > 0) {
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
