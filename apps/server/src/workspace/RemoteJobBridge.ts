import type { RemoteBinding } from "./RemoteBinding.ts";
import {
  DISABLED_REMOTE_DIAG_SINK,
  type McpWireMetrics,
  type RemoteDiagErrorKind,
  type RemoteDiagFenceVerdict,
  type RemoteDiagSink,
} from "./RemoteDiagnostics.ts";

export interface RemoteStopResult {
  readonly attempted: boolean;
  readonly confirmed: boolean;
  readonly stoppedJobIds: ReadonlyArray<string>;
  readonly detail?: string;
}

export interface RemoteControlCallOptions {
  readonly allowSessionRebuild?: boolean | undefined;
  readonly rebuildBudget?: { remaining: number } | undefined;
  readonly onWireMetrics?: ((metrics: McpWireMetrics) => void) | undefined;
}

export interface RemotePendingExecution {
  readonly clientRequestId: string;
  readonly sentAfterSeq: number;
}

export interface RemotePendingWorkState {
  readonly activeJobIds: ReadonlyArray<string>;
  readonly ownedJobIds?: ReadonlyArray<string> | undefined;
  readonly confirmedProjectJobIds?: ReadonlyArray<string> | undefined;
  readonly contradictedJobIds?: ReadonlyArray<string> | undefined;
  readonly pendingExecutions?: ReadonlyArray<RemotePendingExecution> | undefined;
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

export interface ZxczStructuredContent {
  readonly success: boolean;
  readonly output: Record<string, unknown>;
  readonly error: string | null;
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
  readonly beginExecuteAttempt: (
    tokenSeq: number,
    clientRequestId: string,
    sentAfterSeq: number,
  ) => void;
  readonly endExecute: (tokenSeq: number, transportFailed: boolean, clearPending?: boolean) => void;
  readonly endMutation: (tokenSeq: number, transportFailed: boolean) => void;
  readonly isFenced: () => boolean;
  readonly ingestExecuteOutput: (
    result: Readonly<Record<string, unknown>>,
    startedAtEpoch?: number,
    tokenSeq?: number,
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
  readonly [
    execGrace: boolean,
    execDl: number,
    mut: boolean,
    mutDl: number,
    nonFenceUncertain: boolean,
  ]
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

const SAFE_JOB_ID_PATTERN = /^wc_job_[A-Za-z0-9_-]{1,128}$/;
const SAFE_CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const ACTIVE_LIFECYCLES = new Set([
  "queued",
  "agent_queued",
  "started",
  "running",
  "stop_requested",
]);
const TERMINAL_LIFECYCLES = new Set([
  "completed",
  "failed",
  "stopped",
  "timeout",
  "timed_out",
  "lost",
  "cancelled",
]);

const SETTLED_FENCE_STATUSES = new Set([
  "fenced_not_admitted",
  "completed_sync",
  "rejected_pre_dispatch",
]);

const DEFAULT_STOP_TIMEOUT_MS = 8_000;
const OBSERVE_BATCH_SIZE = 8;
const MAX_STOP_TARGETS = 64;
const MAX_FENCE_BATCH_SIZE = 32;
const MAX_STOP_CONTROL_SESSION_REBUILDS = 2;
const MAX_TERMINAL_JOBS = 128;

function isValidRemoteJobId(jobId: string): boolean {
  return SAFE_JOB_ID_PATTERN.test(jobId) && !/__WS_/i.test(jobId) && !jobId.includes("\u27e6");
}

function isValidClientRequestId(id: string): boolean {
  return SAFE_CLIENT_REQUEST_ID_PATTERN.test(id);
}

function isValidSentAfterSeq(seq: unknown): seq is number {
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0;
}

function asJsonRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function extractZxczStructuredContent(
  result: Readonly<Record<string, unknown>>,
): ZxczStructuredContent | undefined {
  const sc = asJsonRecord(result.structuredContent);
  if (!sc || typeof sc.success !== "boolean") return undefined;
  if (sc.error !== null && sc.error !== undefined && typeof sc.error !== "string") {
    return undefined;
  }
  const output = asJsonRecord(sc.output);
  if (!output) {
    return {
      success: sc.success,
      output: sc.output === undefined || sc.output === null ? {} : { value: sc.output },
      error: sc.error ?? null,
    };
  }
  return {
    success: sc.success,
    output,
    error: sc.error ?? null,
  };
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

function isControlMcpResultFailure(record: Readonly<Record<string, unknown>>): boolean {
  return hasExplicitFailureFlag(record) || hasNonEmptyErrorField(record);
}

function classifyOrthogonalJobState(
  record: Readonly<Record<string, unknown>>,
): "active" | "terminal" | "invalid" {
  const recovery = record.server_recovery_state;
  const terminal = record.terminal;
  const lifecycle = record.lifecycle;
  if (recovery !== "none" && recovery !== "recovering") return "invalid";
  if (recovery === "recovering") {
    if (terminal === true) return "invalid";
    if (
      lifecycle !== undefined &&
      lifecycle !== null &&
      (typeof lifecycle !== "string" ||
        (!ACTIVE_LIFECYCLES.has(lifecycle) && !TERMINAL_LIFECYCLES.has(lifecycle)))
    ) {
      return "invalid";
    }
    return "active";
  }
  if (typeof terminal !== "boolean") return "invalid";
  if (terminal) {
    return typeof lifecycle === "string" && TERMINAL_LIFECYCLES.has(lifecycle)
      ? "terminal"
      : "invalid";
  }
  if (
    lifecycle === undefined ||
    lifecycle === null ||
    (typeof lifecycle === "string" && ACTIVE_LIFECYCLES.has(lifecycle))
  ) {
    return "active";
  }
  return "invalid";
}

function classifyStopJobState(
  output: Readonly<Record<string, unknown>>,
): "active" | "terminal" | "invalid" {
  const statusAfter = output.status_after;
  const terminal = output.terminal;
  const recovery = output.server_recovery_state;
  if (recovery === "recovering" || statusAfter === "recovering") {
    return terminal === true ? "invalid" : "active";
  }
  if (typeof terminal !== "boolean" || typeof statusAfter !== "string") {
    return "invalid";
  }
  if (terminal) {
    return TERMINAL_LIFECYCLES.has(statusAfter) ? "terminal" : "invalid";
  }
  return ACTIVE_LIFECYCLES.has(statusAfter) ? "active" : "invalid";
}

function isContinuationPaged(output: Readonly<Record<string, unknown>>): boolean {
  const continuation = asJsonRecord(output.continuation);
  if (!continuation) return false;
  const args = asJsonRecord(continuation.arguments);
  if (!args || !Array.isArray(args.items)) return false;
  return args.items.some((entry) => asJsonRecord(entry)?.page === true);
}

function isPureTransientControlFailure(
  sc: ZxczStructuredContent | undefined,
  result: Readonly<Record<string, unknown>>,
): boolean {
  const errorKind =
    (typeof sc?.output.error_kind === "string" ? sc.output.error_kind : undefined) ??
    (typeof sc?.output.failure_kind === "string" ? sc.output.failure_kind : undefined);
  if (
    errorKind === "runner_unavailable_recovering" ||
    errorKind === "runner_unavailable" ||
    errorKind === "runner_offline"
  ) {
    return true;
  }
  if (sc && !sc.success && sc.error) {
    return /\b(?:runner_unavailable_recovering|temporarily unavailable|runner offline)\b/i.test(
      sc.error,
    );
  }
  const content = result.content;
  if (Array.isArray(content) && content.length === 1) {
    const text = asJsonRecord(content[0])?.text;
    if (
      typeof text === "string" &&
      /\b(?:runner_unavailable_recovering|temporarily unavailable|runner offline)\b/i.test(text)
    ) {
      return true;
    }
  }
  return false;
}

export function createRemoteJobTracker(input: {
  readonly binding: RemoteBinding;
  readonly projectId?: string | undefined;
  readonly diag?: RemoteDiagSink | undefined;
  readonly rawToolNames: ReadonlySet<string>;
  readonly canDiscoverJobs?: (() => boolean) | undefined;
  readonly canFenceExecutions?: (() => boolean) | undefined;
  readonly onAdmissionSeq?: ((seq: number) => void) | undefined;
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
  const diag = input.diag ?? DISABLED_REMOTE_DIAG_SINK;
  const notifyStateChange = () => {
    try {
      input.onStateChange?.();
    } catch {
      // Persistence listeners must not disrupt remote tool execution or job control.
    }
  };
  const recordAdmissionSeq = (seq: unknown) => {
    if (isValidSentAfterSeq(seq)) {
      input.onAdmissionSeq?.(seq);
    }
  };

  const jobs = new Map<string, "active" | "terminal">();
  const ownedJobIds = new Set<string>();
  const confirmedProjectJobIds = new Set<string>();
  const contradictedJobIds = new Set<string>();
  const recoveringJobIds = new Set<string>();
  const pendingExecutions = new Map<string, RemotePendingExecution>();
  const attemptClientRequestIds = new Map<number, string>();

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
          recoveringJobIds.delete(id);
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
    recoveringJobIds.delete(id);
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
  let nonFenceUncertainExecute = false;
  let uncertainExecuteGeneration = 0;
  let uncertainExecuteGracePending = false;
  let uncertainExecuteDeadlineMs = 0;

  const markUncertainExecute = (ownerReconcileId?: number, fenceOnly = false) => {
    invalidateInFlightReconcile(ownerReconcileId);
    uncertainExecute = true;
    if (!fenceOnly) nonFenceUncertainExecute = true;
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
      recoveringJobIds.size > 0 ||
      pendingExecutions.size > 0 ||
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

  const clearAttemptPendingExecution = (tokenSeq: number | undefined) => {
    if (tokenSeq === undefined) return;
    const requestId = attemptClientRequestIds.get(tokenSeq);
    if (requestId !== undefined) {
      pendingExecutions.delete(requestId);
      attemptClientRequestIds.delete(tokenSeq);
    }
  };

  const ingestExecuteOutput = (
    result: Readonly<Record<string, unknown>>,
    startedAtEpoch?: number,
    tokenSeq?: number,
  ): {
    readonly ownedJobIds: ReadonlyArray<string>;
    readonly pagedJobIds: ReadonlyArray<string>;
  } => {
    const sc = extractZxczStructuredContent(result);
    if (!sc) {
      if (tokenSeq !== undefined) attemptClientRequestIds.delete(tokenSeq);
      markUncertainExecute();
      return { ownedJobIds: [], pagedJobIds: [] };
    }
    const output = sc.output;
    recordAdmissionSeq(output.current_admission_seq);

    const rawJobId = typeof output.job_id === "string" ? output.job_id.trim() : undefined;
    const hasJobIdField = rawJobId !== undefined && rawJobId.length > 0;
    const validJobId = hasJobIdField && isValidRemoteJobId(rawJobId) ? rawJobId : undefined;

    if (output.execution_state === "not_started" && output.command_started === false) {
      if (validJobId !== undefined) {
        ownedJobIds.add(validJobId);
        const st = classifyOrthogonalJobState(output);
        if (st === "terminal") {
          setJobTerminal(validJobId);
          clearAttemptPendingExecution(tokenSeq);
          return { ownedJobIds: [], pagedJobIds: [] };
        }
        if (output.server_recovery_state === "recovering") recoveringJobIds.add(validJobId);
        else if (output.server_recovery_state === "none") recoveringJobIds.delete(validJobId);
        setJobActive(validJobId);
        clearAttemptPendingExecution(tokenSeq);
        return { ownedJobIds: [validJobId], pagedJobIds: [] };
      }
      if (hasJobIdField || output.admission_state === "admitted_uncertain") {
        if (tokenSeq !== undefined) attemptClientRequestIds.delete(tokenSeq);
        markUncertainExecute();
        return { ownedJobIds: [], pagedJobIds: [] };
      }
      clearAttemptPendingExecution(tokenSeq);
      return { ownedJobIds: [], pagedJobIds: [] };
    }

    if (output.promoted_to_job === true || hasJobIdField) {
      if (validJobId === undefined) {
        if (tokenSeq !== undefined) attemptClientRequestIds.delete(tokenSeq);
        markUncertainExecute();
        return { ownedJobIds: [], pagedJobIds: [] };
      }
      const state = classifyOrthogonalJobState(output);
      if (state === "active") {
        ownedJobIds.add(validJobId);
        if (output.server_recovery_state === "recovering") {
          recoveringJobIds.add(validJobId);
        } else if (output.server_recovery_state === "none") {
          recoveringJobIds.delete(validJobId);
        }
        setJobActive(validJobId);
        clearAttemptPendingExecution(tokenSeq);
        return { ownedJobIds: [validJobId], pagedJobIds: [] };
      }
      if (state === "terminal") {
        if (
          jobs.get(validJobId) !== "active" &&
          (startedAtEpoch === undefined || (jobActiveEpoch.get(validJobId) ?? 0) <= startedAtEpoch)
        ) {
          setJobTerminal(validJobId);
        }
        const paged =
          output.stdout_truncated === true ||
          output.stderr_truncated === true ||
          isContinuationPaged(output)
            ? [validJobId]
            : [];
        clearAttemptPendingExecution(tokenSeq);
        return { ownedJobIds: [], pagedJobIds: paged };
      }
      ownedJobIds.add(validJobId);
      markUncertainExecute();
      markJobContradicted(validJobId);
      clearAttemptPendingExecution(tokenSeq);
      return { ownedJobIds: [validJobId], pagedJobIds: [] };
    }

    const lifecycle = typeof output.lifecycle === "string" ? output.lifecycle : undefined;
    const isSyncTerminal =
      output.server_recovery_state === "none" &&
      output.terminal !== false &&
      (output.execution_state === "completed" ||
        output.execution_state === "timed_out" ||
        (lifecycle !== undefined && TERMINAL_LIFECYCLES.has(lifecycle)));
    if (isSyncTerminal) {
      clearAttemptPendingExecution(tokenSeq);
      return { ownedJobIds: [], pagedJobIds: [] };
    }

    if (tokenSeq !== undefined) attemptClientRequestIds.delete(tokenSeq);
    markUncertainExecute();
    return { ownedJobIds: [], pagedJobIds: [] };
  };

  const ingestJobControlOutput = (
    result: Readonly<Record<string, unknown>>,
    requestedJobIds: ReadonlyArray<string>,
    observedBeforeEpoch?: number,
    toolName?: string,
  ): void => {
    const targetIds = requestedJobIds.filter((id) => jobs.has(id));
    if (targetIds.length === 0) return;

    const sc = extractZxczStructuredContent(result);
    if (!sc) {
      invalidateInFlightReconcile();
      for (const id of targetIds) markJobContradicted(id);
      notifyStateChange();
      return;
    }

    if (toolName === "stop_job") {
      if (!sc.success || isControlMcpResultFailure(result)) {
        if (isPureTransientControlFailure(sc, result)) {
          if (sc.output.error_kind === "runner_unavailable_recovering") {
            for (const id of targetIds) {
              recoveringJobIds.add(id);
              setJobActive(id);
            }
            notifyStateChange();
          }
          return;
        }
        invalidateInFlightReconcile();
        for (const id of targetIds) markJobContradicted(id);
        notifyStateChange();
        return;
      }
      const state = classifyStopJobState(sc.output);
      const outputJobId = typeof sc.output.job_id === "string" ? sc.output.job_id : undefined;
      let changed = false;
      for (const id of targetIds) {
        if (outputJobId !== undefined && outputJobId !== id) {
          markJobContradicted(id);
          changed = true;
          continue;
        }
        if (state === "terminal") {
          if (
            observedBeforeEpoch === undefined ||
            (jobActiveEpoch.get(id) ?? 0) <= observedBeforeEpoch
          ) {
            setJobTerminal(id);
            changed = true;
          }
        } else if (state === "active") {
          if (
            sc.output.status_after === "recovering" ||
            sc.output.server_recovery_state === "recovering"
          ) {
            recoveringJobIds.add(id);
          } else {
            recoveringJobIds.delete(id);
          }
          setJobActive(id);
          changed = true;
        } else {
          markJobContradicted(id);
          changed = true;
        }
      }
      if (changed) notifyStateChange();
      return;
    }

    if (!sc.success || isControlMcpResultFailure(result)) {
      if (isPureTransientControlFailure(sc, result)) return;
      invalidateInFlightReconcile();
      for (const id of targetIds) markJobContradicted(id);
      notifyStateChange();
      return;
    }

    const items = Array.isArray(sc.output.items) ? sc.output.items : undefined;
    if (!items) {
      invalidateInFlightReconcile();
      for (const id of targetIds) markJobContradicted(id);
      notifyStateChange();
      return;
    }

    const itemByJobId = new Map<string, Record<string, unknown>>();
    for (const raw of items) {
      const rec = asJsonRecord(raw);
      const id = typeof rec?.job_id === "string" ? rec.job_id : undefined;
      if (!rec || !id) continue;
      itemByJobId.set(id, rec);
    }

    let changed = false;
    for (const id of targetIds) {
      const entry = itemByJobId.get(id);
      if (!entry || entry.success !== true) {
        markJobContradicted(id);
        changed = true;
        continue;
      }
      const entryOutput = asJsonRecord(entry.output);
      if (!entryOutput) {
        markJobContradicted(id);
        changed = true;
        continue;
      }
      const state = classifyOrthogonalJobState(entryOutput);
      if (state === "terminal") {
        if (
          observedBeforeEpoch === undefined ||
          (jobActiveEpoch.get(id) ?? 0) <= observedBeforeEpoch
        ) {
          setJobTerminal(id);
          changed = true;
        }
      } else if (state === "active") {
        if (entryOutput.server_recovery_state === "recovering") {
          recoveringJobIds.add(id);
        } else {
          recoveringJobIds.delete(id);
        }
        setJobActive(id);
        changed = true;
      } else {
        markJobContradicted(id);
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
    for (const id of recoveringJobIds) {
      pendingJobIds.add(id);
      if (!activeJobIds.includes(id)) activeJobIds.push(id);
    }
    const pendingOwnedJobIds = Array.from(ownedJobIds).filter((id) => pendingJobIds.has(id));
    const pendingConfirmedProjectJobIds = Array.from(confirmedProjectJobIds).filter((id) =>
      pendingJobIds.has(id),
    );
    const exportedPendingExecutions = Array.from(pendingExecutions.values(), (entry) => ({
      clientRequestId: entry.clientRequestId,
      sentAfterSeq: entry.sentAfterSeq,
    }));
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
      ...(exportedPendingExecutions.length > 0
        ? { pendingExecutions: exportedPendingExecutions }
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
      nonFenceUncertainExecute,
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
    let adoptedValidPendingExecutions = 0;
    for (const entry of state.pendingExecutions ?? []) {
      if (
        isValidClientRequestId(entry.clientRequestId) &&
        isValidSentAfterSeq(entry.sentAfterSeq)
      ) {
        pendingExecutions.set(entry.clientRequestId, {
          clientRequestId: entry.clientRequestId,
          sentAfterSeq: entry.sentAfterSeq,
        });
        adoptedValidPendingExecutions += 1;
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
        markUncertainExecute(undefined, !live[4]);
      }
    } else if (
      typeof state.uncertainExecuteGraceRemainingMs === "number" ||
      (typeof state.uncertainExecuteDeadlineMs === "number" && state.uncertainExecuteDeadlineMs > 0)
    ) {
      markUncertainExecute();
      armExecuteGrace(rebase(state.uncertainExecuteGraceRemainingMs, executeRecoveryGraceMs));
    } else if (state.uncertainExecute) {
      const fenceOnly = adoptedValidPendingExecutions > 0;
      markUncertainExecute(undefined, fenceOnly);
      if (
        !fenceOnly &&
        state.uncertainExecuteDeadlineMs === undefined &&
        liveInFlightExecutes.length === 0
      ) {
        armExecuteGrace(now + executeRecoveryGraceMs);
      }
    }
    if (state.hasInFlightExecute && liveInFlightExecutes.length === 0) {
      const fenceOnly = adoptedValidPendingExecutions > 0;
      markUncertainExecute(undefined, fenceOnly);
      if (!fenceOnly) {
        armExecuteGrace(now + executeRecoveryGraceMs);
      }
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
          if (pendingExecutions.size === 0) {
            armExecuteGrace(
              inheritedDeadline > 0
                ? inheritedDeadline
                : performance.now() + executeRecoveryGraceMs,
            );
          }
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
    input.canDiscoverJobs ? input.canDiscoverJobs() : input.rawToolNames.has("list_jobs");

  const canFenceExecutions = () =>
    input.canFenceExecutions
      ? input.canFenceExecutions()
      : input.rawToolNames.has("fence_execution_requests");

  const emitControlRpcDiag = (
    phase: "list_jobs" | "stop_job" | "observe_jobs" | "fence_execution_requests",
    durationMs: number,
    wire: McpWireMetrics | undefined,
    outcome: "ok" | "error" | "timeout",
    errorKind?: RemoteDiagErrorKind,
  ) => {
    if (!diag.enabled) return;
    diag.emit({
      event: "remote.job_bridge",
      phase,
      runnerId: input.binding.runnerId,
      projectId: input.projectId,
      toolName: phase,
      durationMs,
      mcpRttMs: wire?.mcpRttMs,
      requestBytes: wire?.requestBytes,
      responseBytes: wire?.responseBytes,
      outcome,
      errorKind: errorKind ?? (outcome === "ok" ? undefined : (wire?.errorKind ?? "remote_error")),
    });
  };

  const emitFenceVerdictDiag = (
    verdict: RemoteDiagFenceVerdict,
    outcome: "ok" | "unconfirmed" | "error",
  ) => {
    if (!diag.enabled) return;
    diag.emit({
      event: "remote.job_bridge",
      phase: "fence_verdict",
      runnerId: input.binding.runnerId,
      projectId: input.projectId,
      toolName: "fence_execution_requests",
      durationMs: 0,
      outcome,
      fenceVerdict: verdict,
    });
  };

  const callControlMeasured = async (
    phase: "list_jobs" | "stop_job" | "observe_jobs" | "fence_execution_requests",
    params: unknown,
    timeoutMs: number,
    controlOptions?: RemoteControlCallOptions,
  ): Promise<{
    readonly result: Record<string, unknown>;
    readonly startedAt: number;
    readonly wire: McpWireMetrics | undefined;
  }> => {
    const startedAt = diag.enabled ? performance.now() : 0;
    let wire: McpWireMetrics | undefined;
    const nextOptions: RemoteControlCallOptions | undefined = diag.enabled
      ? {
          ...controlOptions,
          onWireMetrics: (metrics) => {
            wire = metrics;
          },
        }
      : controlOptions;
    try {
      const result = await input.sendControl("tools/call", params, timeoutMs, nextOptions);
      return { result, startedAt, wire };
    } catch (err) {
      if (diag.enabled) {
        const errorKind: RemoteDiagErrorKind =
          wire?.errorKind ??
          (isSessionExpiredControlError(err)
            ? "session_expired"
            : isTransientControlTransportError(err)
              ? "transport_error"
              : "remote_error");
        emitControlRpcDiag(
          phase,
          Math.max(0, performance.now() - startedAt),
          wire,
          errorKind === "timeout" ? "timeout" : "error",
          errorKind,
        );
      }
      throw err;
    }
  };

  const listActiveProjectJobs = async (
    timeoutMs: number,
    controlOptions?: RemoteControlCallOptions,
  ): Promise<{
    readonly available: boolean;
    readonly ok: boolean;
    readonly truncated: boolean;
    readonly ids: ReadonlyArray<string>;
    readonly recoveringIds: ReadonlyArray<string>;
  }> => {
    if (!canDiscoverJobs()) {
      return { available: false, ok: false, truncated: false, ids: [], recoveringIds: [] };
    }
    try {
      const { result, startedAt, wire } = await callControlMeasured(
        "list_jobs",
        {
          name: "list_jobs",
          arguments: {
            project: input.binding.remoteProject,
            status: "active",
            limit: 100,
          },
        },
        timeoutMs,
        controlOptions,
      );
      if (isControlMcpResultFailure(result)) {
        emitControlRpcDiag(
          "list_jobs",
          diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
          wire,
          "error",
          "tool_error",
        );
        return { available: true, ok: false, truncated: false, ids: [], recoveringIds: [] };
      }
      const sc = extractZxczStructuredContent(result);
      if (
        !sc ||
        !sc.success ||
        !Array.isArray(sc.output.jobs) ||
        typeof sc.output.truncated !== "boolean"
      ) {
        emitControlRpcDiag(
          "list_jobs",
          diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
          wire,
          "error",
          "protocol_error",
        );
        return { available: true, ok: false, truncated: false, ids: [], recoveringIds: [] };
      }
      const ids: string[] = [];
      const recoveringIds: string[] = [];
      for (const rawJob of sc.output.jobs) {
        const job = asJsonRecord(rawJob);
        const id = typeof job?.job_id === "string" ? job.job_id : undefined;
        if (!job || !id || !isValidRemoteJobId(id)) {
          emitControlRpcDiag(
            "list_jobs",
            diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
            wire,
            "error",
            "protocol_error",
          );
          return { available: true, ok: false, truncated: false, ids: [], recoveringIds: [] };
        }
        if (job.project !== undefined && job.project !== input.binding.remoteProject) {
          emitControlRpcDiag(
            "list_jobs",
            diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
            wire,
            "error",
            "protocol_error",
          );
          return { available: true, ok: false, truncated: false, ids: [], recoveringIds: [] };
        }
        const state = classifyOrthogonalJobState(job);
        if (state === "invalid") {
          emitControlRpcDiag(
            "list_jobs",
            diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
            wire,
            "error",
            "protocol_error",
          );
          return { available: true, ok: false, truncated: false, ids: [], recoveringIds: [] };
        }
        if (state === "active") {
          if (!ids.includes(id)) ids.push(id);
          if (job.server_recovery_state === "recovering" && !recoveringIds.includes(id)) {
            recoveringIds.push(id);
          }
        }
      }
      emitControlRpcDiag(
        "list_jobs",
        diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
        wire,
        "ok",
      );
      return {
        available: true,
        ok: true,
        truncated: sc.output.truncated,
        ids,
        recoveringIds,
      };
    } catch {
      return { available: true, ok: false, truncated: false, ids: [], recoveringIds: [] };
    }
  };

  const fencePendingExecutionRequests = async (
    budgetFn: () => number,
    controlOptions: RemoteControlCallOptions,
    reconcileId?: number,
    isSuperseded?: () => boolean,
  ): Promise<{
    readonly ok: boolean;
    readonly unresolvedCount: number;
    readonly discoveredJobIds: ReadonlyArray<string>;
    readonly detail?: string;
  }> => {
    if (pendingExecutions.size === 0) {
      return { ok: true, unresolvedCount: 0, discoveredJobIds: [] };
    }
    if (!canFenceExecutions()) {
      return {
        ok: false,
        unresolvedCount: pendingExecutions.size,
        discoveredJobIds: [],
        detail: "Remote runner does not expose fence_execution_requests.",
      };
    }
    const snapshot = Array.from(pendingExecutions.values());
    const discoveredJobIds: string[] = [];
    let unresolvedCount = 0;
    let failureDetail: string | undefined;

    for (let offset = 0; offset < snapshot.length; offset += MAX_FENCE_BATCH_SIZE) {
      if (isSuperseded?.()) {
        return {
          ok: false,
          unresolvedCount: pendingExecutions.size,
          discoveredJobIds,
        };
      }
      const remaining = budgetFn();
      if (remaining <= 0) {
        unresolvedCount += snapshot.length - offset;
        break;
      }
      const batch = snapshot.slice(offset, offset + MAX_FENCE_BATCH_SIZE);
      try {
        const { result, startedAt, wire } = await callControlMeasured(
          "fence_execution_requests",
          {
            name: "fence_execution_requests",
            arguments: {
              project: input.binding.remoteProject,
              items: batch.map((entry) => ({
                client_request_id: entry.clientRequestId,
                sent_after_seq: entry.sentAfterSeq,
              })),
            },
          },
          Math.max(1, Math.min(4_000, remaining)),
          controlOptions,
        );
        if (isSuperseded?.()) {
          emitControlRpcDiag(
            "fence_execution_requests",
            diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
            wire,
            "ok",
          );
          return { ok: false, unresolvedCount: pendingExecutions.size, discoveredJobIds };
        }
        const sc = extractZxczStructuredContent(result);
        if (
          isControlMcpResultFailure(result) ||
          !sc ||
          !sc.success ||
          !Array.isArray(sc.output.items)
        ) {
          emitControlRpcDiag(
            "fence_execution_requests",
            diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
            wire,
            "error",
            "tool_error",
          );
          unresolvedCount += batch.length;
          failureDetail ??= "fence_execution_requests returned an invalid response.";
          continue;
        }
        recordAdmissionSeq(sc.output.current_admission_seq);
        const minRetainedSeq = isValidSentAfterSeq(sc.output.min_retained_seq)
          ? sc.output.min_retained_seq
          : undefined;
        const outcomeById = new Map<string, Record<string, unknown>>();
        let duplicate = false;
        for (const rawItem of sc.output.items) {
          const item = asJsonRecord(rawItem);
          const id =
            typeof item?.client_request_id === "string" ? item.client_request_id : undefined;
          if (!item || !id || outcomeById.has(id)) {
            duplicate = true;
            break;
          }
          outcomeById.set(id, item);
        }
        if (duplicate) {
          emitControlRpcDiag(
            "fence_execution_requests",
            diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
            wire,
            "error",
            "protocol_error",
          );
          unresolvedCount += batch.length;
          failureDetail ??= "fence_execution_requests returned duplicate or malformed items.";
          continue;
        }
        emitControlRpcDiag(
          "fence_execution_requests",
          diag.enabled ? Math.max(0, performance.now() - startedAt) : 0,
          wire,
          "ok",
        );
        for (const requested of batch) {
          const outcome = outcomeById.get(requested.clientRequestId);
          const status = typeof outcome?.status === "string" ? outcome.status : undefined;
          const rawJobId = outcome?.job_id;
          const jobId =
            typeof rawJobId === "string" && isValidRemoteJobId(rawJobId) ? rawJobId : undefined;
          const isSettledStatus =
            status !== undefined &&
            (SETTLED_FENCE_STATUSES.has(status) ||
              (status === "fenced_cancelled" &&
                minRetainedSeq !== undefined &&
                requested.sentAfterSeq >= minRetainedSeq));
          if (status === "job_assigned") {
            if (!jobId) {
              emitFenceVerdictDiag("job_assigned", "error");
              unresolvedCount += 1;
              failureDetail ??= "fence_execution_requests returned job_assigned without a job_id.";
              continue;
            }
            emitFenceVerdictDiag("job_assigned", "ok");
            confirmedProjectJobIds.add(jobId);
            setJobActive(jobId, reconcileId);
            if (!discoveredJobIds.includes(jobId)) discoveredJobIds.push(jobId);
            pendingExecutions.delete(requested.clientRequestId);
          } else if (isSettledStatus) {
            const verdict: RemoteDiagFenceVerdict =
              status === "completed_sync"
                ? "completed_sync"
                : status === "rejected_pre_dispatch"
                  ? "rejected_pre_dispatch"
                  : "fenced_not_admitted";
            if (rawJobId !== undefined && rawJobId !== null) {
              if (!jobId) {
                emitFenceVerdictDiag(verdict, "error");
                unresolvedCount += 1;
                failureDetail ??= "fence_execution_requests returned an invalid job_id.";
                continue;
              }
              confirmedProjectJobIds.add(jobId);
              setJobActive(jobId, reconcileId);
              if (!discoveredJobIds.includes(jobId)) discoveredJobIds.push(jobId);
            }
            emitFenceVerdictDiag(verdict, "ok");
            pendingExecutions.delete(requested.clientRequestId);
          } else {
            unresolvedCount += 1;
            if (
              status === "admitted_uncertain" ||
              status === "evicted_unknown" ||
              status === "fenced_cancelled"
            ) {
              const effectiveStatus = status === "fenced_cancelled" ? "evicted_unknown" : status;
              emitFenceVerdictDiag(effectiveStatus, "unconfirmed");
              failureDetail ??= `Interrupted execution is ${effectiveStatus}; holding writer lock fail-closed.`;
            } else {
              emitFenceVerdictDiag("unknown", "error");
              failureDetail ??=
                "fence_execution_requests returned an unrecognized admission state.";
            }
          }
        }
      } catch {
        unresolvedCount += batch.length;
        failureDetail ??= "fence_execution_requests failed or timed out.";
      }
    }
    return {
      ok: unresolvedCount === 0,
      unresolvedCount,
      discoveredJobIds,
      ...(failureDetail ? { detail: failureDetail } : {}),
    };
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
    const stopSessionStartedAt = diag.enabled ? performance.now() : 0;
    let observePollCount = 0;
    const emitStopSummary = (result: RemoteStopResult, superseded = false): RemoteStopResult => {
      if (diag.enabled && (result.attempted || !result.confirmed || observePollCount > 0)) {
        diag.emit({
          event: "remote.job_bridge",
          phase: observeOnly ? "reconcile" : "stop_session",
          runnerId: input.binding.runnerId,
          projectId: input.projectId,
          durationMs: Math.max(0, performance.now() - stopSessionStartedAt),
          pollCount: observePollCount,
          outcome: result.confirmed ? "ok" : superseded ? "cancelled" : "unconfirmed",
          errorKind: result.confirmed || superseded ? undefined : "unconfirmed_stop",
        });
      }
      return result;
    };
    const supersededResult = (): RemoteStopResult =>
      emitStopSummary(
        {
          attempted: true,
          confirmed: false,
          stoppedJobIds: [],
          detail: "Remote workspace reconciliation was superseded.",
        },
        true,
      );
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
      const hadPendingExecutionsBeforeFence = pendingExecutions.size > 0;
      const targets = new Set<string>();
      const unverifiedActiveIds = new Set<string>();
      for (const [id, state] of jobs.entries()) {
        if (state !== "active") continue;
        if (isVerifiedControlJob(id)) targets.add(id);
        else unverifiedActiveIds.add(id);
      }
      for (const id of contradictedJobIds) targets.add(id);
      for (const id of recoveringJobIds) {
        if (isVerifiedControlJob(id)) targets.add(id);
      }

      let fencingUnresolved = false;
      let fencingDetail: string | undefined;
      if (pendingExecutions.size > 0) {
        if (hasUnsettledExecutes() || !hasBudget()) {
          fencingUnresolved = true;
        } else {
          const fencedOutcome = await fencePendingExecutionRequests(
            rawRemainingMs,
            stopControlOptions,
            reconcileId,
            isSupersededReconcile,
          );
          if (isSupersededReconcile()) return supersededResult();
          for (const id of fencedOutcome.discoveredJobIds) {
            unverifiedActiveIds.delete(id);
            targets.add(id);
          }
          if (!fencedOutcome.ok) {
            fencingUnresolved = true;
            fencingDetail = fencedOutcome.detail;
          } else if (
            pendingExecutions.size === 0 &&
            !hasUnsettledExecutes() &&
            !hasPendingExecuteGrace() &&
            !nonFenceUncertainExecute
          ) {
            uncertainExecute = false;
          }
        }
      }

      const hadUncertainExecute =
        uncertainExecute ||
        pendingExecutions.size > 0 ||
        hasUnsettledExecutes() ||
        hasPendingExecuteGrace();

      const clearDisprovenUnverifiedIds = (cleanDiscoveryEpoch: number) => {
        if (unverifiedActiveIds.size === 0) return;
        for (const id of Array.from(unverifiedActiveIds)) {
          if (isVerifiedControlJob(id)) {
            unverifiedActiveIds.delete(id);
            continue;
          }
          if ((jobActiveEpoch.get(id) ?? 0) <= cleanDiscoveryEpoch) {
            contradictedJobIds.delete(id);
            recoveringJobIds.delete(id);
            jobs.delete(id);
            jobActiveEpoch.delete(id);
            unverifiedActiveIds.delete(id);
          }
        }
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
          const unsettledBeforeScan = hasUnsettledExecutes();
          const scanEpoch = currentExecuteEpoch;
          const scanStartedAtMs = performance.now();
          const scanGeneration = uncertainExecuteGeneration;
          const activeList = await listActiveProjectJobs(
            boundedTimeoutMs(4_000),
            stopControlOptions,
          );
          if (isSupersededReconcile()) return supersededResult();
          discoveryFailed = !activeList.available || !activeList.ok || activeList.truncated;
          if (discoveryFailed) {
            markUncertainExecute(reconcileId);
          }
          discoveryConfirmedAfterSettle =
            !discoveryFailed && !unsettledBeforeScan && !hasUnsettledExecutes();
          if (discoveryConfirmedAfterSettle) {
            lastCleanDiscoveryStartedAtMs = Math.max(
              lastCleanDiscoveryStartedAtMs,
              scanStartedAtMs,
            );
            lastCleanDiscoveryEpoch = Math.max(lastCleanDiscoveryEpoch, scanEpoch);
            scanUncertainGeneration = Math.max(scanUncertainGeneration, scanGeneration);
          }
          if (activeList.available && activeList.ok) {
            const recoveringSet = new Set(activeList.recoveringIds);
            for (const id of activeList.ids) {
              confirmedProjectJobIds.add(id);
              unverifiedActiveIds.delete(id);
              targets.add(id);
              setJobActive(id, reconcileId);
              if (recoveringSet.has(id)) {
                recoveringJobIds.add(id);
              } else {
                recoveringJobIds.delete(id);
              }
            }
            for (const id of activeList.recoveringIds) {
              recoveringJobIds.add(id);
            }
          }
        }
      }

      const tryRecoverInterruptedExecuteGrace = async (): Promise<boolean> => {
        if (!hasPendingExecuteGrace()) return true;
        if (hasUnsettledExecutes() || pendingExecutions.size > 0 || fencingUnresolved) return false;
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
      const recoveringThisRun = new Set<string>();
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

        const stopConfirmedIds = new Set<string>();
        const stopFailedIds = new Set<string>();
        for (const jobId of observeOnly ? [] : actionableIds) {
          if (recoveringThisRun.has(jobId)) {
            stopFailedIds.add(jobId);
            continue;
          }
          if (!hasBudget()) {
            stopFailedIds.add(jobId);
            continue;
          }
          const stopEpoch = currentExecuteEpoch;
          try {
            const {
              result: stopRes,
              startedAt: stopCallStartedAt,
              wire: stopWire,
            } = await callControlMeasured(
              "stop_job",
              {
                name: "stop_job",
                arguments: {
                  project: input.binding.remoteProject,
                  job_id: jobId,
                  confirm: true,
                },
              },
              boundedTimeoutMs(4_000),
              stopControlOptions,
            );
            const sc = extractZxczStructuredContent(stopRes);
            if (!sc || !sc.success || isControlMcpResultFailure(stopRes)) {
              const recovering = sc?.output.error_kind === "runner_unavailable_recovering";
              emitControlRpcDiag(
                "stop_job",
                diag.enabled ? Math.max(0, performance.now() - stopCallStartedAt) : 0,
                stopWire,
                "error",
                recovering ? "runner_recovering" : "tool_error",
              );
              if (recovering) {
                recoveringJobIds.add(jobId);
                recoveringThisRun.add(jobId);
                setJobActive(jobId, reconcileId);
              }
              stopFailedIds.add(jobId);
            } else {
              emitControlRpcDiag(
                "stop_job",
                diag.enabled ? Math.max(0, performance.now() - stopCallStartedAt) : 0,
                stopWire,
                "ok",
              );
              const st = classifyStopJobState(sc.output);
              if (st === "terminal" && (jobActiveEpoch.get(jobId) ?? 0) <= stopEpoch) {
                setJobTerminal(jobId);
                stopConfirmedIds.add(jobId);
                confirmedIds.add(jobId);
                unconfirmedIds.delete(jobId);
              } else if (
                sc.output.status_after === "recovering" ||
                sc.output.server_recovery_state === "recovering"
              ) {
                recoveringJobIds.add(jobId);
                recoveringThisRun.add(jobId);
                stopFailedIds.add(jobId);
              } else if (st === "active") {
                recoveringJobIds.delete(jobId);
              }
            }
          } catch {
            stopFailedIds.add(jobId);
          }
        }

        const pendingObserveIds = actionableIds.filter((id) => !stopConfirmedIds.has(id));
        if (pendingObserveIds.length > 0 && !input.rawToolNames.has("observe_jobs")) {
          observeUnavailable = true;
        } else {
          const OBSERVE_RPC_HEADROOM_MS = 1_500;
          const observeBatchOnce = async (
            batch: ReadonlyArray<string>,
            probeMode: "nonblocking" | "wait",
          ): Promise<
            | {
                readonly kind: "ok";
                readonly omittedIds: ReadonlyArray<string>;
                readonly activeIds: ReadonlyArray<string>;
              }
            | { readonly kind: "superseded" | "transient" | "failed" }
          > => {
            const budget = rawRemainingMs();
            if (budget <= 0) return { kind: "transient" };
            const rpcTimeoutMs = Math.min(5_000, budget);
            // Leave at least 1500ms headroom below the client RPC timeout so network/serialization
            // latency never causes the client to time out before the runner returns terminal peers.
            const maxSafeWaitSecs = Math.max(
              0,
              Math.floor((rpcTimeoutMs - OBSERVE_RPC_HEADROOM_MS) / 1_000),
            );
            const waitSecs =
              probeMode === "nonblocking" ? 0 : Math.min(observeOnly ? 2 : 3, maxSafeWaitSecs);
            // Runner ObserveJobsWakeOn accepts "change" | "meaningful_change" | "terminal" | "all_terminal";
            // "terminal" wakes as soon as any observed job reaches a terminal state.
            const wakeOn = batch.length > 1 ? "terminal" : "all_terminal";
            const observeEpoch = currentExecuteEpoch;
            observePollCount += 1;
            try {
              const {
                result: observed,
                startedAt: observeStartedAt,
                wire: observeWire,
              } = await callControlMeasured(
                "observe_jobs",
                {
                  name: "observe_jobs",
                  arguments: {
                    items: batch.map((jobId) => ({ job_id: jobId })),
                    wait_secs: waitSecs,
                    wake_on: wakeOn,
                  },
                },
                rpcTimeoutMs,
                stopControlOptions,
              );
              if (isSupersededReconcile()) {
                emitControlRpcDiag(
                  "observe_jobs",
                  diag.enabled ? Math.max(0, performance.now() - observeStartedAt) : 0,
                  observeWire,
                  "ok",
                );
                return { kind: "superseded" };
              }
              const sc = extractZxczStructuredContent(observed);
              const items =
                sc?.success && Array.isArray(sc.output.items) ? sc.output.items : undefined;
              if (!sc || !sc.success || isControlMcpResultFailure(observed) || !items) {
                const isTransient = isPureTransientControlFailure(sc, observed);
                emitControlRpcDiag(
                  "observe_jobs",
                  diag.enabled ? Math.max(0, performance.now() - observeStartedAt) : 0,
                  observeWire,
                  "error",
                  isTransient ? "runner_recovering" : "tool_error",
                );
                return { kind: isTransient ? "transient" : "failed" };
              }
              emitControlRpcDiag(
                "observe_jobs",
                diag.enabled ? Math.max(0, performance.now() - observeStartedAt) : 0,
                observeWire,
                "ok",
              );
              const outputTruncated = sc.output.output_truncated === true;
              const itemByJobId = new Map<string, Record<string, unknown>>();
              for (const rawItem of items) {
                const rec = asJsonRecord(rawItem);
                const id = typeof rec?.job_id === "string" ? rec.job_id : undefined;
                if (rec && id) itemByJobId.set(id, rec);
              }
              const omittedIds: string[] = [];
              const activeIds: string[] = [];
              for (const jobId of batch) {
                const item = itemByJobId.get(jobId);
                if (!item && outputTruncated) {
                  omittedIds.push(jobId);
                  continue;
                }
                const out = item?.success === true ? asJsonRecord(item.output) : undefined;
                if (!out) {
                  markJobContradicted(jobId, reconcileId);
                  continue;
                }
                const evaluatedState = classifyOrthogonalJobState(out);
                if (evaluatedState === "terminal") {
                  if ((jobActiveEpoch.get(jobId) ?? 0) <= observeEpoch) {
                    setJobTerminal(jobId);
                    confirmedIds.add(jobId);
                    unconfirmedIds.delete(jobId);
                  }
                } else if (evaluatedState === "active") {
                  if (out.server_recovery_state === "recovering") {
                    recoveringJobIds.add(jobId);
                  } else {
                    recoveringJobIds.delete(jobId);
                  }
                  setJobActive(jobId, reconcileId);
                  observedActiveIds.add(jobId);
                  activeIds.push(jobId);
                } else {
                  markJobContradicted(jobId, reconcileId);
                }
              }
              return { kind: "ok", omittedIds, activeIds };
            } catch (err) {
              if (isSupersededReconcile()) {
                return { kind: "superseded" };
              }
              if (isSessionExpiredControlError(err) || isTransientControlTransportError(err)) {
                return { kind: "transient" };
              }
              return { kind: "failed" };
            }
          };

          const queue: Array<{
            readonly ids: ReadonlyArray<string>;
            readonly mode: "nonblocking" | "wait";
          }> = [];
          for (let offset = 0; offset < pendingObserveIds.length; offset += OBSERVE_BATCH_SIZE) {
            const ids = pendingObserveIds.slice(offset, offset + OBSERVE_BATCH_SIZE);
            // Multi-item batches harvest already-terminal peers with wait_secs=0 first so one
            // long-running job never delays or times out sibling confirmations.
            queue.push({ ids, mode: ids.length > 1 ? "nonblocking" : "wait" });
          }
          for (let qIndex = 0; qIndex < queue.length; qIndex += 1) {
            if (rawRemainingMs() <= 0) break;
            const { ids: batch, mode } = queue[qIndex]!;
            const batchOutcome = await observeBatchOnce(batch, mode);
            if (batchOutcome.kind === "superseded") {
              return { hasStopTool: true, newlyDiscoveredIds: [] };
            }
            if (batchOutcome.kind === "ok") {
              if (batchOutcome.omittedIds.length > 0) {
                // Runner truncated batch output due to response byte budget: re-probe omitted jobs
                // without poisoning healthy peers, leaving them unconfirmed if time budget runs out.
                if (batchOutcome.omittedIds.length < batch.length) {
                  queue.push({ ids: batchOutcome.omittedIds, mode });
                } else {
                  for (const jobId of batchOutcome.omittedIds) {
                    if (rawRemainingMs() <= 0) break;
                    const singleOutcome = await observeBatchOnce([jobId], "wait");
                    if (singleOutcome.kind === "superseded") {
                      return { hasStopTool: true, newlyDiscoveredIds: [] };
                    }
                    if (singleOutcome.kind === "failed") {
                      markJobContradicted(jobId, reconcileId);
                    }
                  }
                }
              }
              if (
                mode === "nonblocking" &&
                batchOutcome.activeIds.length > 0 &&
                rawRemainingMs() > OBSERVE_RPC_HEADROOM_MS
              ) {
                queue.push({ ids: batchOutcome.activeIds, mode: "wait" });
              }
              continue;
            }
            if (batchOutcome.kind === "failed") {
              if (batch.length > 1) {
                // Degrade a failed multi-item observe batch to per-job nonblocking probes first so
                // already-terminal peers settle immediately before waiting on any remaining active job.
                const activeAfterDegrade: string[] = [];
                for (const jobId of batch) {
                  if (rawRemainingMs() <= 0) break;
                  const singleOutcome = await observeBatchOnce([jobId], "nonblocking");
                  if (singleOutcome.kind === "superseded") {
                    return { hasStopTool: true, newlyDiscoveredIds: [] };
                  }
                  if (singleOutcome.kind === "failed") {
                    markJobContradicted(jobId, reconcileId);
                  } else if (singleOutcome.kind === "ok" && singleOutcome.activeIds.length > 0) {
                    activeAfterDegrade.push(jobId);
                  }
                }
                for (const jobId of activeAfterDegrade) {
                  if (rawRemainingMs() <= OBSERVE_RPC_HEADROOM_MS) break;
                  const waitOutcome = await observeBatchOnce([jobId], "wait");
                  if (waitOutcome.kind === "superseded") {
                    return { hasStopTool: true, newlyDiscoveredIds: [] };
                  }
                  if (waitOutcome.kind === "failed") {
                    markJobContradicted(jobId, reconcileId);
                  }
                }
              } else if (batch[0] !== undefined) {
                markJobContradicted(batch[0], reconcileId);
              }
            }
          }
        }

        const newlyDiscoveredIds: string[] = [];
        const actionableStillUnconfirmed = actionableIds.filter(
          (id) => unconfirmedIds.has(id) && !stopFailedIds.has(id) && !observedActiveIds.has(id),
        );
        if (
          !observeOnly &&
          actionableStillUnconfirmed.length > 0 &&
          canDiscoverJobs() &&
          hasBudget()
        ) {
          const recheck = await listActiveProjectJobs(boundedTimeoutMs(3_000), stopControlOptions);
          if (!recheck.available || !recheck.ok || recheck.truncated) {
            discoveryFailed = true;
            markUncertainExecute(reconcileId);
          } else {
            const recoveringSet = new Set(recheck.recoveringIds);
            for (const id of recheck.ids) {
              confirmedProjectJobIds.add(id);
              unverifiedActiveIds.delete(id);
              setJobActive(id, reconcileId);
              if (recoveringSet.has(id)) {
                recoveringJobIds.add(id);
              } else {
                recoveringJobIds.delete(id);
              }
              confirmedIds.delete(id);
              unconfirmedIds.add(id);
              if (!actionableIds.includes(id) && !newlyDiscoveredIds.includes(id)) {
                newlyDiscoveredIds.push(id);
              }
            }
            for (const id of recheck.recoveringIds) recoveringJobIds.add(id);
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

      if (targets.size > 0) {
        const abortResult = await runStopPasses(Array.from(targets));
        if (isSupersededReconcile()) return supersededResult();
        if (abortResult) return emitStopSummary(abortResult);
      }

      if (uncertainMutation && !hasUnsettledMutations()) {
        await tryRecoverUncertainMutation();
        if (isSupersededReconcile()) return supersededResult();
      }
      if (
        hasPendingExecuteGrace() &&
        unconfirmedIds.size === 0 &&
        !fencingUnresolved &&
        !discoveryFailed &&
        !hasUnsettledExecutes() &&
        discoveryConfirmedAfterSettle
      ) {
        await tryRecoverInterruptedExecuteGrace();
        if (isSupersededReconcile()) return supersededResult();
      }
      if (isSupersededReconcile()) return supersededResult();
      if (
        !hasPendingExecuteGrace() &&
        !fencingUnresolved &&
        (!needDiscovery || isUncertaintyCoveredByCleanScan())
      ) {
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
      for (const id of recoveringJobIds) {
        confirmedIds.delete(id);
        unconfirmedIds.add(id);
      }

      const stoppedJobIds = Array.from(confirmedIds);
      const allUncertainResolved = isUncertaintyCoveredByCleanScan();
      if (
        unconfirmedIds.size === 0 &&
        unverifiedActiveIds.size === 0 &&
        recoveringJobIds.size === 0 &&
        pendingExecutions.size === 0 &&
        !fencingUnresolved &&
        !discoveryFailed &&
        !hasUnsettledExecutes() &&
        !hasUnsettledMutations() &&
        !uncertainMutation &&
        !hasPendingExecuteGrace() &&
        allUncertainResolved
      ) {
        if (!observeOnly || hadUncertainExecute || hadPendingExecutionsBeforeFence) {
          uncertainExecute = false;
          nonFenceUncertainExecute = false;
          lastConfirmedCleanSeq = Math.max(lastConfirmedCleanSeq, stopSnapshotSeq);
        }
        if (!hasPendingStopWork()) {
          return emitStopSummary({
            attempted:
              !observeOnly ||
              targets.size > 0 ||
              needDiscovery ||
              hadPendingExecutionsBeforeFence ||
              hadPendingMutation,
            confirmed: true,
            stoppedJobIds,
          });
        }
      }

      const unresolvedIds = Array.from(
        new Set([...unconfirmedIds, ...unverifiedActiveIds, ...recoveringJobIds]),
      );
      const reason = hasUnsettledExecutes()
        ? "Remote command execution is still in flight; could not confirm workspace is idle."
        : hasUnsettledMutations()
          ? "Remote file mutation is still in flight; could not confirm workspace is idle."
          : uncertainMutation
            ? "Remote file mutation did not confirm completion; could not confirm workspace is idle."
            : fencingUnresolved
              ? (fencingDetail ??
                "Remote runner could not fence interrupted execution requests; holding writer lock fail-closed.")
              : recoveringJobIds.size > 0
                ? `Remote runner is recovering ${recoveringJobIds.size} job(s): ${Array.from(recoveringJobIds).join(", ")}.`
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
      return emitStopSummary({
        attempted: true,
        confirmed: false,
        stoppedJobIds,
        detail: safeDetail(reason),
      });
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
    beginExecuteAttempt: (tokenSeq, clientRequestId, sentAfterSeq) => {
      if (!isValidClientRequestId(clientRequestId) || !isValidSentAfterSeq(sentAfterSeq)) return;
      attemptClientRequestIds.set(tokenSeq, clientRequestId);
      pendingExecutions.set(clientRequestId, { clientRequestId, sentAfterSeq });
      notifyStateChange();
    },
    endExecute: (tokenSeq, transportFailed, clearPending = false) => {
      const entry = activeExecutes.get(tokenSeq);
      if (!entry) return;
      invalidateInFlightReconcile();
      activeExecutes.delete(tokenSeq);
      const requestId = attemptClientRequestIds.get(tokenSeq);
      if (clearPending || transportFailed) {
        attemptClientRequestIds.delete(tokenSeq);
      }
      if (clearPending && requestId !== undefined) {
        pendingExecutions.delete(requestId);
      }
      if (transportFailed && tokenSeq > lastConfirmedCleanSeq) {
        const deadline = performance.now() + executeRecoveryGraceMs;
        const fenceOnly = requestId !== undefined && canFenceExecutions();
        markUncertainExecute(undefined, fenceOnly);
        if (!fenceOnly) {
          armExecuteGrace(deadline);
        }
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
    ingestExecuteOutput: (result, startedAtEpoch, tokenSeq) => {
      invalidateInFlightReconcile();
      const output = ingestExecuteOutput(result, startedAtEpoch, tokenSeq);
      notifyStateChange();
      return output;
    },
    snapshotExecuteEpoch: () => currentExecuteEpoch,
    noteCorruptedJobControlCall: (requestedJobIds, toolName) => {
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
        const allExecutesFencable =
          canFenceExecutions() &&
          inheritedExecutes.size === 0 &&
          Array.from(activeExecutes.keys()).every((seq) => attemptClientRequestIds.has(seq));
        markUncertainExecute(undefined, allExecutesFencable);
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
