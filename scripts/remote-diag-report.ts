#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { optionalZxczConfig } from "@t3tools/shared/zxczEnv";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";

const MAX_LINE_CHARS = 65_536;
const MAX_LATENCY_SAMPLES = 4_096;
const SLOWEST_GIT_LIMIT = 10;
const DEFAULT_DIGEST_WINDOW_DAYS = 7;
const MIN_SINCE_DAYS = 1;
const MAX_SINCE_DAYS = 365;
const DEFAULT_PAYLOAD_BLOAT_BYTES = 32 * 1024;
const MIN_PAYLOAD_BLOAT_BYTES = 1024;
const MAX_PAYLOAD_BLOAT_BYTES = 10 * 1024 * 1024;
const MAX_ROTATED_FILES = 32;
const MAX_RUNNERS = 32;
const MAX_CLIENTS_PER_RUNNER = 64;
const MAX_TOOLS_PER_RUNNER = 64;
const MAX_ERROR_KINDS_PER_RUNNER = 64;
const MAX_CLIENT_OP_BUCKETS = 256;
const MAX_METRICS_BYTES = 512 * 1024;
const MAX_METRICS_LINES = 4_096;
const MAX_METRICS_SERIES = 256;
const MAX_SAFE_COUNTER_BYTES = Number.MAX_SAFE_INTEGER;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const OVERFLOW_BUCKET = "__other__";

const SAFE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROM_METRIC_LINE_PATTERN =
  /^((?:webcodex_runner|zxcz_runner)_[a-z0-9_]{1,80})(?:\{client_id="([A-Za-z0-9][A-Za-z0-9._-]{0,63})"\})?[ \t]+([0-9]+(?:\.[0-9]+)?)$/;

const ALLOWED_EVENTS = new Set([
  "remote.tool_call",
  "remote.write_lease",
  "remote.git_adapter",
  "remote.job_bridge",
]);

const ALLOWED_PHASES = new Set([
  "agent_call",
  "init_probe",
  "route_lock_acquire",
  "route_lock_handoff_acquire",
  "route_lock_handoff_return",
  "route_lock_release",
  "route_lock_reject",
  "operation_slot_acquire",
  "operation_slot_reject",
  "git_rpc",
  "read_local_status",
  "read_branch_commits",
  "read_diff_preview",
  "read_file_contents",
  "stop_job",
  "observe_jobs",
  "fence_execution_requests",
  "list_jobs",
  "fence_verdict",
  "stop_session",
  "reconcile",
]);

const ALLOWED_TOOLS = new Set([
  "read_files",
  "list_project_files",
  "read_project_overview",
  "search_project_texts",
  "get_git_status",
  "edit_project_files",
  "apply_patch",
  "write_project_file",
  "run_shell",
  "run_process",
  "observe_jobs",
  "stop_job",
  "list_jobs",
  "fence_execution_requests",
  "review_changes",
  "read_workspace_changes",
  "read_git_log",
  "read_git_blob",
  "initialize",
  "tools/list",
  "unknown_tool",
]);

const ALLOWED_OUTCOMES = new Set([
  "ok",
  "error",
  "busy",
  "denied",
  "timeout",
  "unconfirmed",
  "cancelled",
]);

const ALLOWED_ERROR_KINDS = new Set([
  "workspace_busy",
  "unsettled_reconcile",
  "state_corrupt",
  "state_loading",
  "uncertain_mutation",
  "fenced",
  "timeout",
  "aborted",
  "session_expired",
  "http_4xx",
  "http_429",
  "http_5xx",
  "transport_error",
  "jsonrpc_rejected",
  "jsonrpc_server_error",
  "protocol_error",
  "response_too_large",
  "runner_recovering",
  "tool_error",
  "tool_unavailable",
  "unconfirmed_stop",
  "remote_error",
]);

const ALLOWED_HOLDER_KINDS = new Set([
  "top_level",
  "delegated_child",
  "pending_reconcile",
  "same_thread_pending",
  "self",
  "none",
]);

const ALLOWED_FENCE_VERDICTS = new Set([
  "fenced_not_admitted",
  "admitted_uncertain",
  "evicted_unknown",
  "job_assigned",
  "completed_sync",
  "rejected_pre_dispatch",
  "unknown",
]);

export class RemoteDiagReportInputError extends Schema.TaggedError<RemoteDiagReportInputError>()(
  "RemoteDiagReportInputError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface LatencySummary {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface ToolStatsSummary {
  readonly count: number;
  readonly errorCount: number;
  readonly totalDurationMs: number;
  readonly duration: LatencySummary;
  readonly mcpRtt: LatencySummary | null;
  readonly totalResponseBytes: number;
  readonly avgResponseBytes: number | null;
  readonly maxResponseBytes: number;
  readonly totalStdoutBytes: number;
  readonly maxStdoutBytes: number;
  readonly totalStderrBytes: number;
  readonly maxStderrBytes: number;
  readonly totalPayloadBytes: number;
  readonly maxPayloadBytes: number;
  readonly oversizedCount: number;
  readonly estimatedTokens: number;
}

export interface GitOperationSummary {
  readonly count: number;
  readonly errorCount: number;
  readonly totalDurationMs: number;
  readonly duration: LatencySummary;
  readonly avgRpcCount: number | null;
}

export interface SlowGitCallSummary {
  readonly ts: string;
  readonly phase: string;
  readonly toolName: string | null;
  readonly durationMs: number;
  readonly fileCount: number | null;
  readonly responseBytes: number | null;
  readonly outcome: string;
}

export interface WriteLeaseBucketSummary {
  readonly acquireCount: number;
  readonly handoffAcquireCount: number;
  readonly handoffReturnCount: number;
  readonly busyCount: number;
  readonly deniedCount: number;
  readonly totalWaitMs: number;
  readonly waitDuration: LatencySummary | null;
  readonly handoffDuration: LatencySummary | null;
  readonly byHolderKind: Record<string, number>;
}

export interface JobBridgeSummary {
  readonly rpcs: Record<string, LatencySummary>;
  readonly stopSessionCount: number;
  readonly reconcileCount: number;
  readonly unconfirmedCount: number;
  readonly totalObservePolls: number;
  readonly avgObservePolls: number | null;
  readonly recoveryDuration: LatencySummary | null;
  readonly fenceVerdicts: Record<string, number>;
}

export interface ClientIdSummary {
  readonly count: number;
  readonly errorCount: number;
  readonly oversizedCount: number;
  readonly totalDurationMs: number;
  readonly totalPayloadBytes: number;
  readonly duration: LatencySummary;
}

export interface RunnerDiagReport {
  readonly runnerId: string;
  readonly recordCount: number;
  readonly toolCalls: Record<string, ToolStatsSummary>;
  readonly gitRpcs: Record<string, ToolStatsSummary>;
  readonly gitOperations: Record<string, GitOperationSummary>;
  readonly slowestGitCalls: ReadonlyArray<SlowGitCallSummary>;
  readonly writeLease: {
    readonly routeLock: WriteLeaseBucketSummary;
    readonly operationSlot: WriteLeaseBucketSummary;
  };
  readonly jobBridge: JobBridgeSummary;
  readonly topErrorKinds: ReadonlyArray<{ readonly errorKind: string; readonly count: number }>;
  readonly byClientId: Record<string, ClientIdSummary>;
}

export interface DigestSlowOperation {
  readonly runnerId: string;
  readonly clientId: string | null;
  readonly scope: "tool_call" | "git_rpc" | "git_operation";
  readonly target: string;
  readonly count: number;
  readonly p95Ms: number;
  readonly totalDurationMs: number;
}

export interface DigestErrorHotspot {
  readonly runnerId: string;
  readonly kind: string;
  readonly count: number;
}

export interface DigestPayloadOffender {
  readonly runnerId: string;
  readonly scope: "tool_call" | "git_rpc";
  readonly toolName: string;
  readonly calls: number;
  readonly oversizedCalls: number;
  readonly maxPayloadBytes: number;
  readonly totalPayloadBytes: number;
  readonly totalResponseBytes: number;
  readonly totalStdoutBytes: number;
  readonly totalStderrBytes: number;
  readonly estimatedTokens: number;
}

export type DigestCandidateCategory =
  | "slow_tool"
  | "slow_git_op"
  | "lease_contention"
  | "unconfirmed_stop"
  | "error_hotspot"
  | "payload_bloat";

export interface DigestOptimizationCandidate {
  readonly rank: number;
  readonly category: DigestCandidateCategory;
  readonly runnerId: string;
  readonly target: string;
  readonly impactScoreMs: number;
  readonly evidence: string;
  readonly recommendation: string;
}

export interface RunnerMetricsSeries {
  readonly metric: string;
  readonly clientId: string | null;
  readonly value: number;
}

export interface RunnerMetricsSnapshot {
  readonly series: ReadonlyArray<RunnerMetricsSeries>;
  readonly skippedLines: number;
  readonly truncated: boolean;
}

export interface RemoteFrictionDigest {
  readonly windowDays: number | null;
  readonly windowStartIso: string | null;
  readonly payloadBloatThresholdBytes: number;
  readonly totalRecords: number;
  readonly skippedByTimeWindow: number;
  readonly invalidTimestamps: number;
  readonly parseErrors: number;
  readonly topSlowOperations: ReadonlyArray<DigestSlowOperation>;
  readonly errorHotspots: ReadonlyArray<DigestErrorHotspot>;
  readonly topPayloadOffenders: ReadonlyArray<DigestPayloadOffender>;
  readonly topOptimizationCandidates: ReadonlyArray<DigestOptimizationCandidate>;
  readonly runnerMetrics: RunnerMetricsSnapshot | null;
}

export interface RemoteDiagReport {
  readonly scannedFiles: ReadonlyArray<string>;
  readonly skippedFilesCount: number;
  readonly totalRecords: number;
  readonly skippedByTimeWindow: number;
  readonly invalidTimestamps: number;
  readonly parseErrors: number;
  readonly windowDays: number | null;
  readonly windowStartIso: string | null;
  readonly payloadBloatThresholdBytes: number;
  readonly runners: Record<string, RunnerDiagReport>;
  readonly frictionDigest: RemoteFrictionDigest;
}

class BoundedLatencyTracker {
  private readonly samples: number[] = [];
  private count = 0;
  private max = 0;

  add(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.count += 1;
    if (ms > this.max) this.max = ms;
    if (this.samples.length < MAX_LATENCY_SAMPLES) {
      this.samples.push(ms);
      return;
    }
    // Deterministic stride replacement keeps memory O(1) without RNG drift.
    const index = (this.count - 1) % MAX_LATENCY_SAMPLES;
    this.samples[index] = ms;
  }

  get size(): number {
    return this.count;
  }

  summarize(): LatencySummary {
    if (this.count === 0) {
      return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
    }
    const sorted = [...this.samples].sort((a, b) => a - b);
    const pick = (p: number) => {
      const idx = Math.min(
        sorted.length - 1,
        Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
      );
      return Math.round((sorted[idx] ?? 0) * 10) / 10;
    };
    return {
      count: this.count,
      p50Ms: pick(50),
      p95Ms: pick(95),
      maxMs: Math.round(this.max * 10) / 10,
    };
  }
}

interface MutableToolBucket {
  count: number;
  errorCount: number;
  totalDurationMs: number;
  readonly duration: BoundedLatencyTracker;
  readonly mcpRtt: BoundedLatencyTracker;
  totalResponseBytes: number;
  responseBytesCount: number;
  maxResponseBytes: number;
  totalStdoutBytes: number;
  maxStdoutBytes: number;
  totalStderrBytes: number;
  maxStderrBytes: number;
  totalPayloadBytes: number;
  maxPayloadBytes: number;
  oversizedCount: number;
  totalOversizedBytes: number;
}

interface MutableGitOpBucket {
  count: number;
  errorCount: number;
  totalDurationMs: number;
  readonly duration: BoundedLatencyTracker;
  totalRpcCount: number;
  rpcCountSamples: number;
}

interface MutableLeaseBucket {
  acquireCount: number;
  handoffAcquireCount: number;
  handoffReturnCount: number;
  busyCount: number;
  deniedCount: number;
  totalWaitMs: number;
  readonly waitDuration: BoundedLatencyTracker;
  readonly handoffDuration: BoundedLatencyTracker;
  readonly byHolderKind: Map<string, number>;
}

interface MutableClientBucket {
  count: number;
  errorCount: number;
  oversizedCount: number;
  totalDurationMs: number;
  totalPayloadBytes: number;
  readonly duration: BoundedLatencyTracker;
}

interface MutableSlowOpBucket {
  readonly runnerId: string;
  readonly clientId: string | null;
  readonly scope: "tool_call" | "git_rpc" | "git_operation";
  readonly target: string;
  count: number;
  totalDurationMs: number;
  readonly duration: BoundedLatencyTracker;
}

interface MutableRunnerState {
  recordCount: number;
  readonly toolCalls: Map<string, MutableToolBucket>;
  readonly gitRpcs: Map<string, MutableToolBucket>;
  readonly gitOperations: Map<string, MutableGitOpBucket>;
  readonly slowestGitCalls: SlowGitCallSummary[];
  readonly routeLock: MutableLeaseBucket;
  readonly operationSlot: MutableLeaseBucket;
  readonly jobRpcs: Map<string, BoundedLatencyTracker>;
  stopSessionCount: number;
  reconcileCount: number;
  unconfirmedCount: number;
  totalObservePolls: number;
  observePollRuns: number;
  readonly recoveryDuration: BoundedLatencyTracker;
  readonly fenceVerdicts: Map<string, number>;
  readonly errorKinds: Map<string, number>;
  readonly byClientId: Map<string, MutableClientBucket>;
}

const makeToolBucket = (): MutableToolBucket => ({
  count: 0,
  errorCount: 0,
  totalDurationMs: 0,
  duration: new BoundedLatencyTracker(),
  mcpRtt: new BoundedLatencyTracker(),
  totalResponseBytes: 0,
  responseBytesCount: 0,
  maxResponseBytes: 0,
  totalStdoutBytes: 0,
  maxStdoutBytes: 0,
  totalStderrBytes: 0,
  maxStderrBytes: 0,
  totalPayloadBytes: 0,
  maxPayloadBytes: 0,
  oversizedCount: 0,
  totalOversizedBytes: 0,
});

const makeLeaseBucket = (): MutableLeaseBucket => ({
  acquireCount: 0,
  handoffAcquireCount: 0,
  handoffReturnCount: 0,
  busyCount: 0,
  deniedCount: 0,
  totalWaitMs: 0,
  waitDuration: new BoundedLatencyTracker(),
  handoffDuration: new BoundedLatencyTracker(),
  byHolderKind: new Map(),
});

const makeClientBucket = (): MutableClientBucket => ({
  count: 0,
  errorCount: 0,
  oversizedCount: 0,
  totalDurationMs: 0,
  totalPayloadBytes: 0,
  duration: new BoundedLatencyTracker(),
});

const makeRunnerState = (): MutableRunnerState => ({
  recordCount: 0,
  toolCalls: new Map(),
  gitRpcs: new Map(),
  gitOperations: new Map(),
  slowestGitCalls: [],
  routeLock: makeLeaseBucket(),
  operationSlot: makeLeaseBucket(),
  jobRpcs: new Map(),
  stopSessionCount: 0,
  reconcileCount: 0,
  unconfirmedCount: 0,
  totalObservePolls: 0,
  observePollRuns: 0,
  recoveryDuration: new BoundedLatencyTracker(),
  fenceVerdicts: new Map(),
  errorKinds: new Map(),
  byClientId: new Map(),
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function addBoundedBytes(current: number, delta: number): number {
  const next = current + delta;
  return Number.isSafeInteger(next) && next <= MAX_SAFE_COUNTER_BYTES
    ? next
    : MAX_SAFE_COUNTER_BYTES;
}

function sanitizeSafeLabel(value: unknown): string | undefined {
  const text = asNonEmptyString(value);
  return text && SAFE_LABEL_PATTERN.test(text) ? text : undefined;
}

function sanitizeAllowed(value: unknown, allowed: ReadonlySet<string>, fallback: string): string {
  const text = asNonEmptyString(value);
  return text && allowed.has(text) ? text : fallback;
}

function resolveBoundedKey<V>(map: Map<string, V>, rawKey: string, limit: number): string {
  if (map.has(rawKey)) return rawKey;
  const maxRealKeys = Math.max(1, limit - 1);
  const existingRealKeys = map.has(OVERFLOW_BUCKET) ? map.size - 1 : map.size;
  return existingRealKeys < maxRealKeys ? rawKey : OVERFLOW_BUCKET;
}

function bumpBoundedMap(map: Map<string, number>, rawKey: string, limit: number): void {
  const key = resolveBoundedKey(map, rawKey, limit);
  map.set(key, (map.get(key) ?? 0) + 1);
}

function escapeMarkdownCell(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`")
    .replace(/[\r\n]+/g, " ");
}

function insertSlowGitCall(list: SlowGitCallSummary[], item: SlowGitCallSummary): void {
  if (list.length >= SLOWEST_GIT_LIMIT && item.durationMs <= list[list.length - 1]!.durationMs) {
    return;
  }
  list.push(item);
  list.sort((a, b) => b.durationMs - a.durationMs);
  if (list.length > SLOWEST_GIT_LIMIT) {
    list.length = SLOWEST_GIT_LIMIT;
  }
}

export interface RemoteDiagAggregatorOptions {
  readonly runnerFilter?: string | undefined;
  readonly sinceDays?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly payloadBloatThresholdBytes?: number | undefined;
}

export function validateReportOptions(input: {
  readonly sinceDays?: number | undefined;
  readonly payloadBloatThresholdBytes?: number | undefined;
}): Effect.Effect<
  {
    readonly sinceDays: number | undefined;
    readonly payloadBloatThresholdBytes: number;
  },
  RemoteDiagReportInputError
> {
  if (input.sinceDays !== undefined) {
    if (
      !Number.isInteger(input.sinceDays) ||
      input.sinceDays < MIN_SINCE_DAYS ||
      input.sinceDays > MAX_SINCE_DAYS
    ) {
      return Effect.fail(
        new RemoteDiagReportInputError({
          detail: `--since-days must be an integer between ${MIN_SINCE_DAYS} and ${MAX_SINCE_DAYS}.`,
        }),
      );
    }
  }
  const threshold = input.payloadBloatThresholdBytes ?? DEFAULT_PAYLOAD_BLOAT_BYTES;
  if (
    !Number.isInteger(threshold) ||
    threshold < MIN_PAYLOAD_BLOAT_BYTES ||
    threshold > MAX_PAYLOAD_BLOAT_BYTES
  ) {
    return Effect.fail(
      new RemoteDiagReportInputError({
        detail: `--bloat-bytes must be an integer between ${MIN_PAYLOAD_BLOAT_BYTES} and ${MAX_PAYLOAD_BLOAT_BYTES}.`,
      }),
    );
  }
  return Effect.succeed({
    sinceDays: input.sinceDays,
    payloadBloatThresholdBytes: threshold,
  });
}

export function createRemoteDiagAggregator(
  runnerFilterOrOptions?: string | RemoteDiagAggregatorOptions,
) {
  const options: RemoteDiagAggregatorOptions =
    typeof runnerFilterOrOptions === "string"
      ? { runnerFilter: runnerFilterOrOptions }
      : (runnerFilterOrOptions ?? {});
  const runnerFilter = options.runnerFilter ? sanitizeSafeLabel(options.runnerFilter) : undefined;
  const sinceDays = options.sinceDays;
  const nowMs = options.nowMs;
  const windowStartMs =
    sinceDays !== undefined && nowMs !== undefined ? nowMs - sinceDays * DAY_MS : undefined;
  const windowStartIso =
    windowStartMs !== undefined ? DateTime.formatIso(DateTime.makeUnsafe(windowStartMs)) : null;
  const payloadBloatThresholdBytes =
    options.payloadBloatThresholdBytes ?? DEFAULT_PAYLOAD_BLOAT_BYTES;

  let totalRecords = 0;
  let skippedByTimeWindow = 0;
  let invalidTimestamps = 0;
  let parseErrors = 0;
  const runners = new Map<string, MutableRunnerState>();
  const slowOpBuckets = new Map<string, MutableSlowOpBucket>();

  const getRunner = (
    rawRunnerId: string,
  ): { readonly runnerId: string; readonly state: MutableRunnerState } => {
    const key = resolveBoundedKey(runners, rawRunnerId, MAX_RUNNERS);
    let state = runners.get(key);
    if (!state) {
      state = makeRunnerState();
      runners.set(key, state);
    }
    return { runnerId: key, state };
  };

  const trackSlowOp = (
    runnerId: string,
    clientId: string | null,
    scope: "tool_call" | "git_rpc" | "git_operation",
    target: string,
    durationMs: number,
  ) => {
    const rawKey = `${runnerId}\0${clientId ?? ""}\0${scope}\0${target}`;
    const key = resolveBoundedKey(slowOpBuckets, rawKey, MAX_CLIENT_OP_BUCKETS);
    let bucket = slowOpBuckets.get(key);
    if (!bucket) {
      bucket =
        key === OVERFLOW_BUCKET
          ? {
              runnerId: OVERFLOW_BUCKET,
              clientId: null,
              scope,
              target: OVERFLOW_BUCKET,
              count: 0,
              totalDurationMs: 0,
              duration: new BoundedLatencyTracker(),
            }
          : {
              runnerId,
              clientId,
              scope,
              target,
              count: 0,
              totalDurationMs: 0,
              duration: new BoundedLatencyTracker(),
            };
      slowOpBuckets.set(key, bucket);
    }
    bucket.count += 1;
    bucket.totalDurationMs += durationMs;
    bucket.duration.add(durationMs);
  };

  const addToolMetric = (
    map: Map<string, MutableToolBucket>,
    rawToolName: string,
    record: Record<string, unknown>,
    durationMs: number,
    outcome: string,
  ): { readonly payloadBytes: number; readonly oversized: boolean } => {
    const toolName = resolveBoundedKey(map, rawToolName, MAX_TOOLS_PER_RUNNER);
    let bucket = map.get(toolName);
    if (!bucket) {
      bucket = makeToolBucket();
      map.set(toolName, bucket);
    }
    bucket.count += 1;
    bucket.totalDurationMs += durationMs;
    if (outcome !== "ok") bucket.errorCount += 1;
    bucket.duration.add(durationMs);
    const mcpRtt = asFiniteNumber(record.mcpRttMs);
    if (mcpRtt !== undefined) bucket.mcpRtt.add(mcpRtt);

    const responseBytes = asFiniteNumber(record.responseBytes);
    if (responseBytes !== undefined) {
      bucket.totalResponseBytes = addBoundedBytes(
        bucket.totalResponseBytes,
        Math.round(responseBytes),
      );
      bucket.responseBytesCount += 1;
      if (responseBytes > bucket.maxResponseBytes)
        bucket.maxResponseBytes = Math.round(responseBytes);
    }
    const stdoutBytes = asFiniteNumber(record.stdoutBytes);
    if (stdoutBytes !== undefined) {
      bucket.totalStdoutBytes = addBoundedBytes(bucket.totalStdoutBytes, Math.round(stdoutBytes));
      if (stdoutBytes > bucket.maxStdoutBytes) bucket.maxStdoutBytes = Math.round(stdoutBytes);
    }
    const stderrBytes = asFiniteNumber(record.stderrBytes);
    if (stderrBytes !== undefined) {
      bucket.totalStderrBytes = addBoundedBytes(bucket.totalStderrBytes, Math.round(stderrBytes));
      if (stderrBytes > bucket.maxStderrBytes) bucket.maxStderrBytes = Math.round(stderrBytes);
    }
    const combinedStreamBytes = addBoundedBytes(
      Math.round(stdoutBytes ?? 0),
      Math.round(stderrBytes ?? 0),
    );
    const payloadBytes = Math.max(Math.round(responseBytes ?? 0), combinedStreamBytes);
    bucket.totalPayloadBytes = addBoundedBytes(bucket.totalPayloadBytes, payloadBytes);
    if (payloadBytes > bucket.maxPayloadBytes) bucket.maxPayloadBytes = payloadBytes;
    const oversized = payloadBytes > payloadBloatThresholdBytes;
    if (oversized) {
      bucket.oversizedCount += 1;
      bucket.totalOversizedBytes = addBoundedBytes(bucket.totalOversizedBytes, payloadBytes);
    }
    return { payloadBytes, oversized };
  };

  const feedLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parseErrors += 1;
      return;
    }
    const record = asRecord(parsed);
    const rawEvent = asNonEmptyString(record?.event);
    const rawPhase = asNonEmptyString(record?.phase);
    const rawRunnerId = asNonEmptyString(record?.runnerId);
    const rawOutcome = asNonEmptyString(record?.outcome);
    const durationMs = asFiniteNumber(record?.durationMs);
    if (
      !record ||
      !rawEvent ||
      !rawPhase ||
      !rawRunnerId ||
      !rawOutcome ||
      durationMs === undefined
    ) {
      parseErrors += 1;
      return;
    }
    if (!ALLOWED_EVENTS.has(rawEvent)) {
      parseErrors += 1;
      return;
    }

    const rawTs = asNonEmptyString(record.ts);
    const parsedTsMs = rawTs !== undefined ? Date.parse(rawTs) : Number.NaN;
    if (windowStartMs !== undefined) {
      if (!Number.isFinite(parsedTsMs)) {
        invalidTimestamps += 1;
        parseErrors += 1;
        return;
      }
      if (
        parsedTsMs < windowStartMs ||
        (nowMs !== undefined && parsedTsMs > nowMs + MAX_FUTURE_SKEW_MS)
      ) {
        skippedByTimeWindow += 1;
        return;
      }
    }

    const safeRunnerId = sanitizeSafeLabel(rawRunnerId) ?? "unknown_runner";
    if (runnerFilter && safeRunnerId !== runnerFilter) return;

    const event = rawEvent;
    const phase = sanitizeAllowed(rawPhase, ALLOWED_PHASES, "unknown");
    const outcome = sanitizeAllowed(rawOutcome, ALLOWED_OUTCOMES, "error");
    const normalizedTs = Number.isFinite(parsedTsMs)
      ? DateTime.formatIso(DateTime.makeUnsafe(parsedTsMs))
      : "";

    totalRecords += 1;
    const { runnerId, state } = getRunner(safeRunnerId);
    state.recordCount += 1;

    const safeClientId = sanitizeSafeLabel(record.client_id);
    let clientBucket: MutableClientBucket | undefined;
    if (safeClientId) {
      const clientKey = resolveBoundedKey(state.byClientId, safeClientId, MAX_CLIENTS_PER_RUNNER);
      clientBucket = state.byClientId.get(clientKey);
      if (!clientBucket) {
        clientBucket = makeClientBucket();
        state.byClientId.set(clientKey, clientBucket);
      }
      clientBucket.count += 1;
      if (outcome !== "ok") clientBucket.errorCount += 1;
      clientBucket.totalDurationMs += durationMs;
      clientBucket.duration.add(durationMs);
    }

    if (outcome !== "ok" && record.errorKind !== undefined) {
      const errorKind = sanitizeAllowed(record.errorKind, ALLOWED_ERROR_KINDS, "remote_error");
      bumpBoundedMap(state.errorKinds, errorKind, MAX_ERROR_KINDS_PER_RUNNER);
    }

    const toolName =
      record.toolName !== undefined
        ? sanitizeAllowed(record.toolName, ALLOWED_TOOLS, "unknown_tool")
        : undefined;

    if (event === "remote.tool_call") {
      const effectiveTool = toolName ?? "unknown_tool";
      const { payloadBytes, oversized } = addToolMetric(
        state.toolCalls,
        effectiveTool,
        record,
        durationMs,
        outcome,
      );
      if (clientBucket) {
        clientBucket.totalPayloadBytes = addBoundedBytes(
          clientBucket.totalPayloadBytes,
          payloadBytes,
        );
        if (oversized) clientBucket.oversizedCount += 1;
      }
      trackSlowOp(runnerId, safeClientId ?? null, "tool_call", effectiveTool, durationMs);
      return;
    }

    if (event === "remote.git_adapter") {
      if (phase === "git_rpc") {
        const effectiveTool = toolName ?? "unknown_tool";
        const { payloadBytes, oversized } = addToolMetric(
          state.gitRpcs,
          effectiveTool,
          record,
          durationMs,
          outcome,
        );
        if (clientBucket) {
          clientBucket.totalPayloadBytes = addBoundedBytes(
            clientBucket.totalPayloadBytes,
            payloadBytes,
          );
          if (oversized) clientBucket.oversizedCount += 1;
        }
        trackSlowOp(runnerId, safeClientId ?? null, "git_rpc", effectiveTool, durationMs);
      } else {
        const opKey = resolveBoundedKey(state.gitOperations, phase, MAX_TOOLS_PER_RUNNER);
        let op = state.gitOperations.get(opKey);
        if (!op) {
          op = {
            count: 0,
            errorCount: 0,
            totalDurationMs: 0,
            duration: new BoundedLatencyTracker(),
            totalRpcCount: 0,
            rpcCountSamples: 0,
          };
          state.gitOperations.set(opKey, op);
        }
        op.count += 1;
        op.totalDurationMs += durationMs;
        if (outcome !== "ok") op.errorCount += 1;
        op.duration.add(durationMs);
        const rpcCount = asFiniteNumber(record.rpcCount);
        if (rpcCount !== undefined) {
          op.totalRpcCount += rpcCount;
          op.rpcCountSamples += 1;
        }
        trackSlowOp(runnerId, safeClientId ?? null, "git_operation", opKey, durationMs);
      }
      insertSlowGitCall(state.slowestGitCalls, {
        ts: normalizedTs,
        phase,
        toolName: toolName ?? null,
        durationMs: Math.round(durationMs * 10) / 10,
        fileCount: asFiniteNumber(record.fileCount) ?? null,
        responseBytes: asFiniteNumber(record.responseBytes) ?? null,
        outcome,
      });
      return;
    }

    if (event === "remote.write_lease") {
      const leaseKind = asNonEmptyString(record.leaseKind);
      const bucket = leaseKind === "operation_slot" ? state.operationSlot : state.routeLock;
      if (record.leaseHolderKind !== undefined) {
        const holder = sanitizeAllowed(record.leaseHolderKind, ALLOWED_HOLDER_KINDS, "none");
        bumpBoundedMap(bucket.byHolderKind, holder, 16);
      }
      if (phase === "route_lock_acquire" || phase === "operation_slot_acquire") {
        const waitMs = asFiniteNumber(record.leaseWaitMs) ?? durationMs;
        bucket.acquireCount += 1;
        bucket.totalWaitMs += waitMs;
        bucket.waitDuration.add(waitMs);
      } else if (phase === "route_lock_handoff_acquire") {
        bucket.handoffAcquireCount += 1;
        bucket.totalWaitMs += durationMs;
        bucket.waitDuration.add(durationMs);
      } else if (phase === "route_lock_handoff_return") {
        bucket.handoffReturnCount += 1;
        bucket.handoffDuration.add(durationMs);
      } else if (phase === "route_lock_reject" || phase === "operation_slot_reject") {
        const errorKind =
          record.errorKind !== undefined
            ? sanitizeAllowed(record.errorKind, ALLOWED_ERROR_KINDS, "remote_error")
            : undefined;
        if (outcome === "busy" || errorKind === "workspace_busy") {
          bucket.busyCount += 1;
        } else {
          bucket.deniedCount += 1;
        }
      }
      return;
    }

    if (event === "remote.job_bridge") {
      if (phase === "fence_verdict") {
        const verdict = sanitizeAllowed(record.fenceVerdict, ALLOWED_FENCE_VERDICTS, "unknown");
        bumpBoundedMap(state.fenceVerdicts, verdict, 16);
        return;
      }
      if (phase === "stop_session" || phase === "reconcile") {
        if (phase === "stop_session") state.stopSessionCount += 1;
        else state.reconcileCount += 1;
        if (outcome === "unconfirmed") state.unconfirmedCount += 1;
        state.recoveryDuration.add(durationMs);
        const polls = asFiniteNumber(record.pollCount);
        if (polls !== undefined) {
          state.totalObservePolls += polls;
          state.observePollRuns += 1;
        }
        return;
      }
      const rpcKey = resolveBoundedKey(state.jobRpcs, toolName ?? phase, MAX_TOOLS_PER_RUNNER);
      let tracker = state.jobRpcs.get(rpcKey);
      if (!tracker) {
        tracker = new BoundedLatencyTracker();
        state.jobRpcs.set(rpcKey, tracker);
      }
      tracker.add(durationMs);
    }
  };

  const noteParseError = () => {
    parseErrors += 1;
  };

  const finalize = (
    scannedFiles: ReadonlyArray<string>,
    meta?: {
      readonly skippedFilesCount?: number | undefined;
      readonly runnerMetrics?: RunnerMetricsSnapshot | null | undefined;
    },
  ): RemoteDiagReport => {
    const finalizeToolMap = (
      map: Map<string, MutableToolBucket>,
    ): Record<string, ToolStatsSummary> => {
      const out: Record<string, ToolStatsSummary> = {};
      for (const [key, bucket] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        out[key] = {
          count: bucket.count,
          errorCount: bucket.errorCount,
          totalDurationMs: Math.round(bucket.totalDurationMs * 10) / 10,
          duration: bucket.duration.summarize(),
          mcpRtt: bucket.mcpRtt.size > 0 ? bucket.mcpRtt.summarize() : null,
          totalResponseBytes: Math.round(bucket.totalResponseBytes),
          avgResponseBytes:
            bucket.responseBytesCount > 0
              ? Math.round(bucket.totalResponseBytes / bucket.responseBytesCount)
              : null,
          maxResponseBytes: bucket.maxResponseBytes,
          totalStdoutBytes: Math.round(bucket.totalStdoutBytes),
          maxStdoutBytes: bucket.maxStdoutBytes,
          totalStderrBytes: Math.round(bucket.totalStderrBytes),
          maxStderrBytes: bucket.maxStderrBytes,
          totalPayloadBytes: Math.round(bucket.totalPayloadBytes),
          maxPayloadBytes: bucket.maxPayloadBytes,
          oversizedCount: bucket.oversizedCount,
          estimatedTokens: Math.round(bucket.totalPayloadBytes / 4),
        };
      }
      return out;
    };

    const finalizeLease = (bucket: MutableLeaseBucket): WriteLeaseBucketSummary => ({
      acquireCount: bucket.acquireCount,
      handoffAcquireCount: bucket.handoffAcquireCount,
      handoffReturnCount: bucket.handoffReturnCount,
      busyCount: bucket.busyCount,
      deniedCount: bucket.deniedCount,
      totalWaitMs: Math.round(bucket.totalWaitMs * 10) / 10,
      waitDuration: bucket.waitDuration.size > 0 ? bucket.waitDuration.summarize() : null,
      handoffDuration: bucket.handoffDuration.size > 0 ? bucket.handoffDuration.summarize() : null,
      byHolderKind: Object.fromEntries(
        [...bucket.byHolderKind.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
    });

    const outRunners: Record<string, RunnerDiagReport> = {};
    const errorHotspots: DigestErrorHotspot[] = [];
    const payloadOffenders: DigestPayloadOffender[] = [];
    const candidates: Array<Omit<DigestOptimizationCandidate, "rank">> = [];

    for (const [runnerId, state] of [...runners.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const toolCalls = finalizeToolMap(state.toolCalls);
      const gitRpcs = finalizeToolMap(state.gitRpcs);
      const gitOperations: Record<string, GitOperationSummary> = {};
      for (const [phase, op] of [...state.gitOperations.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        gitOperations[phase] = {
          count: op.count,
          errorCount: op.errorCount,
          totalDurationMs: Math.round(op.totalDurationMs * 10) / 10,
          duration: op.duration.summarize(),
          avgRpcCount:
            op.rpcCountSamples > 0
              ? Math.round((op.totalRpcCount / op.rpcCountSamples) * 100) / 100
              : null,
        };
      }
      const jobRpcs: Record<string, LatencySummary> = {};
      for (const [rpc, tracker] of [...state.jobRpcs.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        jobRpcs[rpc] = tracker.summarize();
      }
      const byClientId: Record<string, ClientIdSummary> = {};
      for (const [clientId, bucket] of [...state.byClientId.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        byClientId[clientId] = {
          count: bucket.count,
          errorCount: bucket.errorCount,
          oversizedCount: bucket.oversizedCount,
          totalDurationMs: Math.round(bucket.totalDurationMs * 10) / 10,
          totalPayloadBytes: Math.round(bucket.totalPayloadBytes),
          duration: bucket.duration.summarize(),
        };
      }

      const routeLock = finalizeLease(state.routeLock);
      const operationSlot = finalizeLease(state.operationSlot);

      outRunners[runnerId] = {
        runnerId,
        recordCount: state.recordCount,
        toolCalls,
        gitRpcs,
        gitOperations,
        slowestGitCalls: [...state.slowestGitCalls],
        writeLease: { routeLock, operationSlot },
        jobBridge: {
          rpcs: jobRpcs,
          stopSessionCount: state.stopSessionCount,
          reconcileCount: state.reconcileCount,
          unconfirmedCount: state.unconfirmedCount,
          totalObservePolls: state.totalObservePolls,
          avgObservePolls:
            state.observePollRuns > 0
              ? Math.round((state.totalObservePolls / state.observePollRuns) * 100) / 100
              : null,
          recoveryDuration:
            state.recoveryDuration.size > 0 ? state.recoveryDuration.summarize() : null,
          fenceVerdicts: Object.fromEntries(
            [...state.fenceVerdicts.entries()].sort(([a], [b]) => a.localeCompare(b)),
          ),
        },
        topErrorKinds: [...state.errorKinds.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 10)
          .map(([errorKind, count]) => ({ errorKind, count })),
        byClientId,
      };

      // Collect payload offenders & optimization candidates per runner.
      for (const [scope, map, mutableMap] of [
        ["tool_call" as const, toolCalls, state.toolCalls],
        ["git_rpc" as const, gitRpcs, state.gitRpcs],
      ] as const) {
        for (const [toolName, stats] of Object.entries(map)) {
          if (stats.totalPayloadBytes > 0) {
            payloadOffenders.push({
              runnerId,
              scope,
              toolName,
              calls: stats.count,
              oversizedCalls: stats.oversizedCount,
              maxPayloadBytes: stats.maxPayloadBytes,
              totalPayloadBytes: stats.totalPayloadBytes,
              totalResponseBytes: stats.totalResponseBytes,
              totalStdoutBytes: stats.totalStdoutBytes,
              totalStderrBytes: stats.totalStderrBytes,
              estimatedTokens: stats.estimatedTokens,
            });
          }
          const mutable = mutableMap.get(toolName);
          if (stats.oversizedCount > 0 && mutable) {
            const impactScoreMs = Math.round(
              stats.oversizedCount * 1500 + Math.floor(mutable.totalOversizedBytes / 4096) * 10,
            );
            candidates.push({
              category: "payload_bloat",
              runnerId,
              target: `${scope}:${toolName}`,
              impactScoreMs,
              evidence: `${stats.oversizedCount}/${stats.count} calls > ${payloadBloatThresholdBytes}B (max=${stats.maxPayloadBytes}B, ~${stats.estimatedTokens} tokens)`,
              recommendation:
                "Tighten output limits, head/tail truncation, or path/line filtering for this tool.",
            });
          }
          if (scope === "tool_call" && stats.totalDurationMs > 0) {
            candidates.push({
              category: "slow_tool",
              runnerId,
              target: toolName,
              impactScoreMs: Math.round(stats.totalDurationMs),
              evidence: `${stats.count} calls, cumulative=${stats.totalDurationMs}ms, P95=${stats.duration.p95Ms}ms`,
              recommendation:
                "Reduce round trips or batch/narrow remote calls for high-cumulative-wait tools.",
            });
          }
        }
      }

      for (const [phase, op] of Object.entries(gitOperations)) {
        if (op.totalDurationMs > 0) {
          candidates.push({
            category: "slow_git_op",
            runnerId,
            target: phase,
            impactScoreMs: Math.round(op.totalDurationMs),
            evidence: `${op.count} ops, cumulative=${op.totalDurationMs}ms, P95=${op.duration.p95Ms}ms, avgRpcs=${op.avgRpcCount ?? "-"}`,
            recommendation:
              "Use 1-RTT capability fast paths and short-TTL read caching to cut Git adapter wait.",
          });
        }
      }

      const leaseConflicts =
        routeLock.busyCount +
        routeLock.deniedCount +
        operationSlot.busyCount +
        operationSlot.deniedCount;
      const leaseWaitMs = routeLock.totalWaitMs + operationSlot.totalWaitMs;
      if (leaseConflicts > 0) {
        errorHotspots.push({ runnerId, kind: "lease_conflict", count: leaseConflicts });
      }
      if (leaseConflicts > 0 || leaseWaitMs > 0) {
        candidates.push({
          category: "lease_contention",
          runnerId,
          target: "write_lease",
          impactScoreMs: Math.round(leaseWaitMs + leaseConflicts * 1000),
          evidence: `conflicts=${leaseConflicts}, wait=${Math.round(leaseWaitMs)}ms`,
          recommendation:
            "Reduce overlapping writers on the same remote workspace or keep write slots shorter.",
        });
      }

      if (state.unconfirmedCount > 0) {
        errorHotspots.push({
          runnerId,
          kind: "unconfirmed_stop",
          count: state.unconfirmedCount,
        });
        candidates.push({
          category: "unconfirmed_stop",
          runnerId,
          target: "stop_session",
          impactScoreMs: state.unconfirmedCount * 5000,
          evidence: `unconfirmed=${state.unconfirmedCount}/${state.stopSessionCount + state.reconcileCount}`,
          recommendation:
            "Inspect runner reconnect stability and stop_job convergence so writer locks release cleanly.",
        });
      }

      for (const [errorKind, count] of state.errorKinds.entries()) {
        errorHotspots.push({ runnerId, kind: errorKind, count });
        candidates.push({
          category: "error_hotspot",
          runnerId,
          target: errorKind,
          impactScoreMs: count * 2000,
          evidence: `${count} failed remote events (${errorKind})`,
          recommendation:
            "Address the root error cause on the runner or transport boundary to eliminate failed turns.",
        });
      }
    }

    const topSlowOperations: DigestSlowOperation[] = [...slowOpBuckets.values()]
      .map((bucket) => ({
        runnerId: bucket.runnerId,
        clientId: bucket.clientId,
        scope: bucket.scope,
        target: bucket.target,
        count: bucket.count,
        p95Ms: bucket.duration.summarize().p95Ms,
        totalDurationMs: Math.round(bucket.totalDurationMs * 10) / 10,
      }))
      .sort(
        (a, b) =>
          b.totalDurationMs - a.totalDurationMs ||
          b.p95Ms - a.p95Ms ||
          a.runnerId.localeCompare(b.runnerId) ||
          a.target.localeCompare(b.target),
      )
      .slice(0, 5);

    const sortedErrorHotspots = errorHotspots
      .sort(
        (a, b) =>
          b.count - a.count || a.runnerId.localeCompare(b.runnerId) || a.kind.localeCompare(b.kind),
      )
      .slice(0, 10);

    const topPayloadOffenders = payloadOffenders
      .filter((item) => item.oversizedCalls > 0 || item.totalPayloadBytes > 0)
      .sort(
        (a, b) =>
          b.oversizedCalls - a.oversizedCalls ||
          b.totalPayloadBytes - a.totalPayloadBytes ||
          b.maxPayloadBytes - a.maxPayloadBytes ||
          a.runnerId.localeCompare(b.runnerId) ||
          a.toolName.localeCompare(b.toolName),
      )
      .slice(0, 5);

    const seenCandidates = new Set<string>();
    const topOptimizationCandidates: DigestOptimizationCandidate[] = candidates
      .sort(
        (a, b) =>
          b.impactScoreMs - a.impactScoreMs ||
          a.runnerId.localeCompare(b.runnerId) ||
          a.category.localeCompare(b.category) ||
          a.target.localeCompare(b.target),
      )
      .filter((candidate) => {
        const key = `${candidate.category}\0${candidate.runnerId}\0${candidate.target}`;
        if (seenCandidates.has(key)) return false;
        seenCandidates.add(key);
        return true;
      })
      .slice(0, 3)
      .map((candidate, index) => ({ rank: index + 1, ...candidate }));

    const frictionDigest: RemoteFrictionDigest = {
      windowDays: sinceDays ?? null,
      windowStartIso,
      payloadBloatThresholdBytes,
      totalRecords,
      skippedByTimeWindow,
      invalidTimestamps,
      parseErrors,
      topSlowOperations,
      errorHotspots: sortedErrorHotspots,
      topPayloadOffenders,
      topOptimizationCandidates,
      runnerMetrics: meta?.runnerMetrics ?? null,
    };

    return {
      scannedFiles: [...scannedFiles],
      skippedFilesCount: meta?.skippedFilesCount ?? 0,
      totalRecords,
      skippedByTimeWindow,
      invalidTimestamps,
      parseErrors,
      windowDays: sinceDays ?? null,
      windowStartIso,
      payloadBloatThresholdBytes,
      runners: outRunners,
      frictionDigest,
    };
  };

  return { feedLine, noteParseError, finalize };
}

export function parseRunnerMetricsSnapshot(rawText: string): RunnerMetricsSnapshot {
  const seriesByKey = new Map<string, RunnerMetricsSeries>();
  let skippedLines = 0;
  let truncated = false;
  let cursor = 0;
  let linesProcessed = 0;
  let bytesProcessed = 0;

  while (cursor <= rawText.length) {
    if (linesProcessed >= MAX_METRICS_LINES || bytesProcessed >= MAX_METRICS_BYTES) {
      if (cursor < rawText.length) truncated = true;
      break;
    }
    const newlineIndex = rawText.indexOf("\n", cursor);
    const end = newlineIndex === -1 ? rawText.length : newlineIndex;
    const rawLine = rawText.slice(cursor, end);
    const lineBytes = Buffer.byteLength(rawLine, "utf8") + (newlineIndex === -1 ? 0 : 1);
    if (bytesProcessed + lineBytes > MAX_METRICS_BYTES) {
      truncated = true;
      break;
    }
    bytesProcessed += lineBytes;
    linesProcessed += 1;
    cursor = newlineIndex === -1 ? rawText.length + 1 : newlineIndex + 1;

    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = PROM_METRIC_LINE_PATTERN.exec(line);
    if (!match) {
      skippedLines += 1;
      continue;
    }
    const metric = match[1]!;
    const clientId = match[2] ?? null;
    const value = Number(match[3]);
    if (!Number.isFinite(value) || value < 0) {
      skippedLines += 1;
      continue;
    }
    const key = `${metric}\0${clientId ?? ""}`;
    if (!seriesByKey.has(key) && seriesByKey.size >= MAX_METRICS_SERIES) {
      truncated = true;
      skippedLines += 1;
      continue;
    }
    seriesByKey.set(key, { metric, clientId, value });
  }

  return {
    series: [...seriesByKey.values()].sort(
      (a, b) =>
        a.metric.localeCompare(b.metric) || (a.clientId ?? "").localeCompare(b.clientId ?? ""),
    ),
    skippedLines,
    truncated,
  };
}

export const resolveDefaultDiagFilePath = Effect.fn("remoteDiagReport.resolveDefaultPath")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configuredHome = yield* Effect.orElseSucceed(
      optionalZxczConfig("HOME", Config.String),
      () => Option.none<string>(),
    );
    const home = yield* HostProcess.HomeDirectory;
    let baseDir: string;
    const raw = Option.getOrUndefined(configuredHome)?.trim();
    if (raw && raw.length > 0) {
      baseDir =
        raw === "~"
          ? home
          : raw.startsWith("~/") || raw.startsWith("~\\")
            ? path.join(home, raw.slice(2))
            : path.resolve(raw);
    } else {
      const zxczDir = path.join(home, ".zxcz");
      const legacyDir = path.join(home, ".t3");
      const zxczExists = yield* fs.exists(zxczDir).pipe(Effect.orElseSucceed(() => false));
      const legacyExists =
        !zxczExists && (yield* fs.exists(legacyDir).pipe(Effect.orElseSucceed(() => false)));
      baseDir = legacyExists ? legacyDir : zxczDir;
    }
    return path.join(baseDir, "userdata", "logs", "remote-diag.jsonl");
  },
);

const discoverBoundedRotatedDiagFiles = Effect.fn("remoteDiagReport.discoverBoundedFiles")(
  function* (activeFilePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolved = path.resolve(activeFilePath);
    const directory = path.dirname(resolved);
    const basename = path.basename(resolved);
    const hasActive = yield* fs.exists(resolved).pipe(Effect.orElseSucceed(() => false));
    const maxBackupsToKeep = Math.max(0, MAX_ROTATED_FILES - (hasActive ? 1 : 0));
    const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    // Keep only the smallest-index (newest) backups bounded to MAX_ROTATED_FILES total.
    const newestBackups: Array<{ readonly index: number; readonly filePath: string }> = [];
    let skippedFilesCount = 0;
    for (const entry of entries) {
      if (!entry.startsWith(`${basename}.`)) continue;
      const suffixText = entry.slice(basename.length + 1);
      const suffix = Number(suffixText);
      if (!Number.isInteger(suffix) || suffix < 1 || String(suffix) !== suffixText) continue;
      if (maxBackupsToKeep === 0) {
        skippedFilesCount += 1;
        continue;
      }
      if (newestBackups.length < maxBackupsToKeep) {
        newestBackups.push({ index: suffix, filePath: path.join(directory, entry) });
        newestBackups.sort((a, b) => b.index - a.index);
      } else if (suffix < newestBackups[0]!.index) {
        newestBackups[0] = { index: suffix, filePath: path.join(directory, entry) };
        newestBackups.sort((a, b) => b.index - a.index);
        skippedFilesCount += 1;
      } else {
        skippedFilesCount += 1;
      }
    }
    // Chronological order: oldest retained backup (.N) -> newest backup (.1) -> active file.
    const ordered = newestBackups.map((entry) => entry.filePath);
    if (hasActive) {
      ordered.push(resolved);
    }
    return { files: ordered, skippedFilesCount };
  },
);

export const discoverRotatedDiagFiles = Effect.fn("remoteDiagReport.discoverFiles")(function* (
  activeFilePath: string,
) {
  return (yield* discoverBoundedRotatedDiagFiles(activeFilePath)).files;
});

const streamFileIntoAggregator = Effect.fn("remoteDiagReport.streamFile")(function* (
  filePath: string,
  aggregator: ReturnType<typeof createRemoteDiagAggregator>,
) {
  const fs = yield* FileSystem.FileSystem;
  let buffer = "";
  let droppingOversized = false;

  const processChunk = (chunk: string) => {
    let cursor = 0;
    while (cursor < chunk.length) {
      const newlineIndex = chunk.indexOf("\n", cursor);
      if (newlineIndex === -1) {
        const piece = chunk.slice(cursor);
        if (!droppingOversized) {
          if (buffer.length + piece.length > MAX_LINE_CHARS) {
            buffer = "";
            droppingOversized = true;
            aggregator.noteParseError();
          } else {
            buffer += piece;
          }
        }
        break;
      }
      const piece = chunk.slice(cursor, newlineIndex);
      if (droppingOversized) {
        droppingOversized = false;
      } else if (buffer.length + piece.length > MAX_LINE_CHARS) {
        buffer = "";
        aggregator.noteParseError();
      } else {
        aggregator.feedLine(buffer + piece);
        buffer = "";
      }
      cursor = newlineIndex + 1;
    }
  };

  yield* fs.stream(filePath).pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => Effect.sync(() => processChunk(chunk))),
  );
  if (!droppingOversized && buffer.length > 0) {
    aggregator.feedLine(buffer);
  }
});

const readBoundedMetricsSnapshot = Effect.fn("remoteDiagReport.readMetrics")(function* (
  metricsFilePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  yield* fs.stream(metricsFilePath).pipe(
    Stream.takeUntil(() => totalBytes >= MAX_METRICS_BYTES),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        const remaining = MAX_METRICS_BYTES - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        if (chunk.byteLength > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
          truncated = true;
        } else {
          chunks.push(chunk);
          totalBytes += chunk.byteLength;
        }
      }),
    ),
  );
  const text = Buffer.concat(chunks).toString("utf8");
  const parsed = parseRunnerMetricsSnapshot(text);
  return {
    ...parsed,
    truncated: parsed.truncated || truncated,
  } satisfies RunnerMetricsSnapshot;
});

export const buildRemoteDiagReport = Effect.fn("remoteDiagReport.build")(function* (input: {
  readonly filePath: string;
  readonly runnerFilter?: string | undefined;
  readonly sinceDays?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly payloadBloatThresholdBytes?: number | undefined;
  readonly metricsFilePath?: string | undefined;
}) {
  const validated = yield* validateReportOptions({
    sinceDays: input.sinceDays,
    payloadBloatThresholdBytes: input.payloadBloatThresholdBytes,
  });
  const { files, skippedFilesCount } = yield* discoverBoundedRotatedDiagFiles(input.filePath);
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
  const aggregator = createRemoteDiagAggregator({
    runnerFilter: input.runnerFilter,
    sinceDays: validated.sinceDays,
    nowMs,
    payloadBloatThresholdBytes: validated.payloadBloatThresholdBytes,
  });
  for (const file of files) {
    yield* streamFileIntoAggregator(file, aggregator).pipe(
      Effect.catch(() => Effect.sync(() => aggregator.noteParseError())),
    );
  }
  const runnerMetrics = input.metricsFilePath
    ? yield* readBoundedMetricsSnapshot(input.metricsFilePath).pipe(
        Effect.orElseSucceed((): RunnerMetricsSnapshot => ({
          series: [],
          skippedLines: 1,
          truncated: false,
        })),
      )
    : null;
  return aggregator.finalize(files, { skippedFilesCount, runnerMetrics });
});

export function formatRemoteDiagReportMarkdown(report: RemoteDiagReport): string {
  const lines: string[] = [
    "# Remote Diagnostics Report",
    "",
    `- Files scanned: ${report.scannedFiles.length}${report.skippedFilesCount > 0 ? ` (${report.skippedFilesCount} oldest backups skipped)` : ""}`,
    `- Records parsed: ${report.totalRecords}`,
    `- Parse errors: ${report.parseErrors}`,
  ];
  if (report.windowDays !== null) {
    lines.push(
      `- Time window: last ${report.windowDays} day(s) (skipped=${report.skippedByTimeWindow}, invalidTs=${report.invalidTimestamps})`,
    );
  }

  const runnerList = Object.values(report.runners);
  if (runnerList.length === 0) {
    lines.push("", "No remote diagnostic records found.");
    return lines.join("\n");
  }

  const formatToolTable = (title: string, stats: Record<string, ToolStatsSummary>) => {
    const entries = Object.entries(stats);
    if (entries.length === 0) return;
    lines.push(
      "",
      `### ${title}`,
      "| Tool | Calls | Errors | P50 ms | P95 ms | Max ms | Avg Resp B | Total Resp B | >Bloat |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [tool, item] of entries) {
      lines.push(
        `| ${escapeMarkdownCell(tool)} | ${item.count} | ${item.errorCount} | ${item.duration.p50Ms} | ${item.duration.p95Ms} | ${item.duration.maxMs} | ${item.avgResponseBytes ?? "-"} | ${item.totalResponseBytes} | ${item.oversizedCount} |`,
      );
    }
  };

  for (const runner of runnerList) {
    lines.push(
      "",
      `## Runner: \`${escapeMarkdownCell(runner.runnerId)}\` (${runner.recordCount} records)`,
    );

    formatToolTable("Agent Tool Calls", runner.toolCalls);
    formatToolTable("Git Adapter RPCs", runner.gitRpcs);

    const gitOps = Object.entries(runner.gitOperations);
    if (gitOps.length > 0) {
      lines.push(
        "",
        "### Git Adapter Operations",
        "| Operation | Calls | Errors | Avg RPCs | P50 ms | P95 ms | Max ms |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
      );
      for (const [phase, op] of gitOps) {
        lines.push(
          `| ${escapeMarkdownCell(phase)} | ${op.count} | ${op.errorCount} | ${op.avgRpcCount ?? "-"} | ${op.duration.p50Ms} | ${op.duration.p95Ms} | ${op.duration.maxMs} |`,
        );
      }
    }

    if (runner.slowestGitCalls.length > 0) {
      lines.push(
        "",
        "### Slowest Git Adapter Calls",
        "| Phase | Tool | Duration ms | Files | Resp B | Outcome |",
        "| --- | --- | ---: | ---: | ---: | --- |",
      );
      for (const item of runner.slowestGitCalls) {
        lines.push(
          `| ${escapeMarkdownCell(item.phase)} | ${escapeMarkdownCell(item.toolName ?? "-")} | ${item.durationMs} | ${item.fileCount ?? "-"} | ${item.responseBytes ?? "-"} | ${escapeMarkdownCell(item.outcome)} |`,
        );
      }
    }

    const { routeLock, operationSlot } = runner.writeLease;
    if (
      routeLock.acquireCount +
        routeLock.handoffAcquireCount +
        routeLock.busyCount +
        routeLock.deniedCount +
        operationSlot.acquireCount +
        operationSlot.busyCount +
        operationSlot.deniedCount >
      0
    ) {
      lines.push(
        "",
        "### Write Leases",
        `- Route lock: acquires=${routeLock.acquireCount}, handoffs=${routeLock.handoffAcquireCount}/${routeLock.handoffReturnCount}, busy=${routeLock.busyCount}, denied=${routeLock.deniedCount}`,
        `- Operation slot: acquires=${operationSlot.acquireCount}, denied=${operationSlot.deniedCount}, waitP95=${operationSlot.waitDuration?.p95Ms ?? "-"}ms`,
      );
      const holders = Object.entries(routeLock.byHolderKind);
      if (holders.length > 0) {
        lines.push(
          `- Route lock holders: ${holders.map(([k, v]) => `${escapeMarkdownCell(k)}=${v}`).join(", ")}`,
        );
      }
    }

    const jb = runner.jobBridge;
    if (
      jb.stopSessionCount +
        jb.reconcileCount +
        Object.keys(jb.rpcs).length +
        Object.keys(jb.fenceVerdicts).length >
      0
    ) {
      lines.push(
        "",
        "### Job Bridge",
        `- Sessions: stop=${jb.stopSessionCount}, reconcile=${jb.reconcileCount}, unconfirmed=${jb.unconfirmedCount}, observePolls=${jb.totalObservePolls} (avg=${jb.avgObservePolls ?? "-"})`,
      );
      if (jb.recoveryDuration) {
        lines.push(
          `- Recovery latency: P50=${jb.recoveryDuration.p50Ms}ms, P95=${jb.recoveryDuration.p95Ms}ms, Max=${jb.recoveryDuration.maxMs}ms`,
        );
      }
      const verdicts = Object.entries(jb.fenceVerdicts);
      if (verdicts.length > 0) {
        lines.push(
          `- Fence verdicts: ${verdicts.map(([k, v]) => `${escapeMarkdownCell(k)}=${v}`).join(", ")}`,
        );
      }
    }

    if (runner.topErrorKinds.length > 0) {
      lines.push(
        "",
        "### Top Error Kinds",
        ...runner.topErrorKinds.map(
          (entry) => `- \`${escapeMarkdownCell(entry.errorKind)}\`: ${entry.count}`,
        ),
      );
    }

    const clientIds = Object.entries(runner.byClientId);
    if (clientIds.length > 0) {
      lines.push(
        "",
        "### By Client ID",
        ...clientIds.map(
          ([clientId, entry]) =>
            `- \`${escapeMarkdownCell(clientId)}\`: count=${entry.count}, errors=${entry.errorCount}, oversized=${entry.oversizedCount}, totalWait=${entry.totalDurationMs}ms, P50=${entry.duration.p50Ms}ms, P95=${entry.duration.p95Ms}ms`,
        ),
      );
    }
  }

  return lines.join("\n");
}

export function formatRemoteDiagDigestMarkdown(report: RemoteDiagReport): string {
  const digest = report.frictionDigest;
  const lines: string[] = [
    "# Weekly Remote Friction & Payload Audit Digest",
    "",
    `- Window: ${digest.windowDays !== null ? `last ${digest.windowDays} day(s) (since ${digest.windowStartIso ?? "-"})` : "all available records"}`,
    `- Files scanned: ${report.scannedFiles.length} | Records included: ${digest.totalRecords} | Outside window: ${digest.skippedByTimeWindow} | Invalid ts: ${digest.invalidTimestamps} | Parse errors: ${digest.parseErrors}`,
    `- Payload bloat threshold: ${digest.payloadBloatThresholdBytes} bytes (P95 uses deterministic bounded sampling N<=${MAX_LATENCY_SAMPLES}; est. tokens = payloadBytes/4)`,
  ];

  if (digest.totalRecords === 0) {
    lines.push("", "No remote diagnostic records found in the selected window.");
    return lines.join("\n");
  }

  lines.push("", "## Top 3 Optimization Candidates");
  if (digest.topOptimizationCandidates.length === 0) {
    lines.push("No friction hotspots detected.");
  } else {
    for (const item of digest.topOptimizationCandidates) {
      lines.push(
        `${item.rank}. **${escapeMarkdownCell(item.category)}** (\`${escapeMarkdownCell(item.runnerId)}\` / \`${escapeMarkdownCell(item.target)}\`, impact=${item.impactScoreMs}ms) — ${escapeMarkdownCell(item.evidence)}. ${escapeMarkdownCell(item.recommendation)}`,
      );
    }
  }

  lines.push("", "## Top 5 Tool Payload Bloat Offenders");
  if (digest.topPayloadOffenders.length === 0) {
    lines.push("No tool payload bytes recorded.");
  } else {
    lines.push(
      "| Runner | Scope | Tool | Calls | >Threshold | Max B | Total B | Stdout B | Stderr B | Est. Tokens |",
      "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const item of digest.topPayloadOffenders) {
      lines.push(
        `| ${escapeMarkdownCell(item.runnerId)} | ${escapeMarkdownCell(item.scope)} | ${escapeMarkdownCell(item.toolName)} | ${item.calls} | ${item.oversizedCalls} | ${item.maxPayloadBytes} | ${item.totalPayloadBytes} | ${item.totalStdoutBytes} | ${item.totalStderrBytes} | ${item.estimatedTokens} |`,
      );
    }
  }

  lines.push("", "## Top Slow Operations (by Cumulative Wait & P95)");
  if (digest.topSlowOperations.length === 0) {
    lines.push("No slow tool or Git operations recorded.");
  } else {
    lines.push(
      "| Runner | Client ID | Scope | Tool/Phase | Calls | P95 ms | Total Wait ms |",
      "| --- | --- | --- | --- | ---: | ---: | ---: |",
    );
    for (const op of digest.topSlowOperations) {
      lines.push(
        `| ${escapeMarkdownCell(op.runnerId)} | ${escapeMarkdownCell(op.clientId ?? "-")} | ${escapeMarkdownCell(op.scope)} | ${escapeMarkdownCell(op.target)} | ${op.count} | ${op.p95Ms} | ${op.totalDurationMs} |`,
      );
    }
  }

  lines.push("", "## Error & Friction Hotspots");
  if (digest.errorHotspots.length === 0) {
    lines.push("No error, lease-conflict, or unconfirmed-stop hotspots recorded.");
  } else {
    for (const hotspot of digest.errorHotspots) {
      lines.push(
        `- \`${escapeMarkdownCell(hotspot.runnerId)}\` / \`${escapeMarkdownCell(hotspot.kind)}\`: ${hotspot.count}`,
      );
    }
  }

  if (digest.runnerMetrics && digest.runnerMetrics.series.length > 0) {
    lines.push("", "## Runner Metrics Snapshot");
    for (const s of digest.runnerMetrics.series.slice(0, 20)) {
      const label = s.clientId ? `{client_id="${escapeMarkdownCell(s.clientId)}"}` : "";
      lines.push(`- \`${escapeMarkdownCell(s.metric)}${label}\`: ${s.value}`);
    }
    if (digest.runnerMetrics.truncated) {
      lines.push("- _(Metrics snapshot truncated to safety limits.)_");
    }
  }

  return lines.join("\n");
}

function sanitizeFileBasename(filePath: string): string {
  const segments = filePath.split(/[\\/]/);
  return segments[segments.length - 1] || "remote-diag.jsonl";
}

export function formatRemoteDiagReportJson(report: RemoteDiagReport): string {
  return JSON.stringify(
    {
      ...report,
      scannedFiles: report.scannedFiles.map(sanitizeFileBasename),
    },
    null,
    2,
  );
}

export function formatRemoteDiagDigestJson(report: RemoteDiagReport): string {
  return JSON.stringify(report.frictionDigest, null, 2);
}

function parseStrictCliInteger(
  raw: string | undefined,
  flagName: string,
): Effect.Effect<number | undefined, RemoteDiagReportInputError> {
  if (raw === undefined) return Effect.undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return Effect.fail(
      new RemoteDiagReportInputError({
        detail: `${flagName} must be an integer.`,
      }),
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return Effect.fail(
      new RemoteDiagReportInputError({
        detail: `${flagName} is out of range.`,
      }),
    );
  }
  return Effect.succeed(value);
}

const remoteDiagReportCommand = Command.make(
  "remote-diag-report",
  {
    file: Flag.String("file").pipe(
      Flag.withDescription(
        "Path to remote-diag.jsonl (defaults to <ZXCZ_HOME|T3CODE_HOME|~/.zxcz|~/.t3>/userdata/logs/remote-diag.jsonl).",
      ),
      Flag.optional,
    ),
    runner: Flag.String("runner").pipe(
      Flag.withDescription("Optional runnerId filter."),
      Flag.optional,
    ),
    digest: Flag.Boolean("digest").pipe(
      Flag.withDescription(
        "Emit a concise weekly friction & payload bloat digest (defaults to --since-days 7).",
      ),
      Flag.withDefault(false),
    ),
    sinceDays: Flag.String("since-days").pipe(
      Flag.withDescription("Only include records from the last N days (1-365)."),
      Flag.optional,
    ),
    bloatBytes: Flag.String("bloat-bytes").pipe(
      Flag.withDescription(
        "Payload bloat threshold in bytes (default 32768; range 1024-10485760).",
      ),
      Flag.optional,
    ),
    metricsFile: Flag.String("metrics-file").pipe(
      Flag.withDescription("Optional path to a runner Prometheus /metrics text snapshot."),
      Flag.optional,
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON instead of Markdown."),
      Flag.withDefault(false),
    ),
  },
  (args) =>
    Effect.gen(function* () {
      const explicitSinceDays = yield* parseStrictCliInteger(
        Option.getOrUndefined(args.sinceDays),
        "--since-days",
      );
      const effectiveSinceDays =
        explicitSinceDays ?? (args.digest ? DEFAULT_DIGEST_WINDOW_DAYS : undefined);
      const payloadBloatThresholdBytes = yield* parseStrictCliInteger(
        Option.getOrUndefined(args.bloatBytes),
        "--bloat-bytes",
      );
      // Validate CLI bounds before touching any files.
      yield* validateReportOptions({
        sinceDays: effectiveSinceDays,
        payloadBloatThresholdBytes,
      });

      const explicitFile = Option.getOrUndefined(args.file)?.trim();
      const filePath =
        explicitFile && explicitFile.length > 0
          ? explicitFile
          : yield* resolveDefaultDiagFilePath();
      const metricsFilePath = Option.getOrUndefined(args.metricsFile)?.trim() || undefined;
      const report = yield* buildRemoteDiagReport({
        filePath,
        runnerFilter: Option.getOrUndefined(args.runner)?.trim() || undefined,
        sinceDays: effectiveSinceDays,
        payloadBloatThresholdBytes,
        metricsFilePath,
      });
      if (args.json) {
        yield* Console.log(
          args.digest ? formatRemoteDiagDigestJson(report) : formatRemoteDiagReportJson(report),
        );
      } else if (args.digest) {
        yield* Console.log(formatRemoteDiagDigestMarkdown(report));
      } else {
        yield* Console.log(formatRemoteDiagReportMarkdown(report));
      }
    }),
).pipe(
  Command.withDescription(
    "Summarize ZXCZ_REMOTE_DIAG structured JSONL diagnostics and weekly friction digests across rotated files.",
  ),
);

if (import.meta.main) {
  Command.run(remoteDiagReportCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
