#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { optionalZxczConfig } from "@t3tools/shared/zxczEnv";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";

const MAX_LINE_CHARS = 65_536;
const MAX_LATENCY_SAMPLES = 4_096;
const SLOWEST_GIT_LIMIT = 10;

export interface LatencySummary {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface ToolStatsSummary {
  readonly count: number;
  readonly errorCount: number;
  readonly duration: LatencySummary;
  readonly mcpRtt: LatencySummary | null;
  readonly totalResponseBytes: number;
  readonly avgResponseBytes: number | null;
  readonly totalStdoutBytes: number;
  readonly totalStderrBytes: number;
}

export interface GitOperationSummary {
  readonly count: number;
  readonly errorCount: number;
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
  readonly byClientId: Record<
    string,
    { readonly count: number; readonly duration: LatencySummary }
  >;
}

export interface RemoteDiagReport {
  readonly scannedFiles: ReadonlyArray<string>;
  readonly totalRecords: number;
  readonly parseErrors: number;
  readonly runners: Record<string, RunnerDiagReport>;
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
  readonly duration: BoundedLatencyTracker;
  readonly mcpRtt: BoundedLatencyTracker;
  totalResponseBytes: number;
  responseBytesCount: number;
  totalStdoutBytes: number;
  totalStderrBytes: number;
}

interface MutableGitOpBucket {
  count: number;
  errorCount: number;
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
  readonly waitDuration: BoundedLatencyTracker;
  readonly handoffDuration: BoundedLatencyTracker;
  readonly byHolderKind: Map<string, number>;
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
  readonly byClientId: Map<string, BoundedLatencyTracker>;
}

const makeToolBucket = (): MutableToolBucket => ({
  count: 0,
  errorCount: 0,
  duration: new BoundedLatencyTracker(),
  mcpRtt: new BoundedLatencyTracker(),
  totalResponseBytes: 0,
  responseBytesCount: 0,
  totalStdoutBytes: 0,
  totalStderrBytes: 0,
});

const makeLeaseBucket = (): MutableLeaseBucket => ({
  acquireCount: 0,
  handoffAcquireCount: 0,
  handoffReturnCount: 0,
  busyCount: 0,
  deniedCount: 0,
  waitDuration: new BoundedLatencyTracker(),
  handoffDuration: new BoundedLatencyTracker(),
  byHolderKind: new Map(),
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

function bumpMap(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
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

export function createRemoteDiagAggregator(runnerFilter?: string) {
  let totalRecords = 0;
  let parseErrors = 0;
  const runners = new Map<string, MutableRunnerState>();

  const getRunner = (runnerId: string): MutableRunnerState => {
    let state = runners.get(runnerId);
    if (!state) {
      state = makeRunnerState();
      runners.set(runnerId, state);
    }
    return state;
  };

  const addToolMetric = (
    map: Map<string, MutableToolBucket>,
    toolName: string,
    record: Record<string, unknown>,
    durationMs: number,
    outcome: string,
  ) => {
    let bucket = map.get(toolName);
    if (!bucket) {
      bucket = makeToolBucket();
      map.set(toolName, bucket);
    }
    bucket.count += 1;
    if (outcome !== "ok") bucket.errorCount += 1;
    bucket.duration.add(durationMs);
    const mcpRtt = asFiniteNumber(record.mcpRttMs);
    if (mcpRtt !== undefined) bucket.mcpRtt.add(mcpRtt);
    const responseBytes = asFiniteNumber(record.responseBytes);
    if (responseBytes !== undefined) {
      bucket.totalResponseBytes += responseBytes;
      bucket.responseBytesCount += 1;
    }
    const stdoutBytes = asFiniteNumber(record.stdoutBytes);
    if (stdoutBytes !== undefined) bucket.totalStdoutBytes += stdoutBytes;
    const stderrBytes = asFiniteNumber(record.stderrBytes);
    if (stderrBytes !== undefined) bucket.totalStderrBytes += stderrBytes;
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
    const event = asNonEmptyString(record?.event);
    const phase = asNonEmptyString(record?.phase);
    const runnerId = asNonEmptyString(record?.runnerId);
    const outcome = asNonEmptyString(record?.outcome);
    const durationMs = asFiniteNumber(record?.durationMs);
    if (!record || !event || !phase || !runnerId || !outcome || durationMs === undefined) {
      parseErrors += 1;
      return;
    }
    if (runnerFilter && runnerId !== runnerFilter) return;

    totalRecords += 1;
    const state = getRunner(runnerId);
    state.recordCount += 1;

    const clientId = asNonEmptyString(record.client_id);
    if (clientId) {
      let tracker = state.byClientId.get(clientId);
      if (!tracker) {
        tracker = new BoundedLatencyTracker();
        state.byClientId.set(clientId, tracker);
      }
      tracker.add(durationMs);
    }

    const errorKind = asNonEmptyString(record.errorKind);
    if (errorKind && outcome !== "ok") {
      bumpMap(state.errorKinds, errorKind);
    }

    const toolName = asNonEmptyString(record.toolName);
    if (event === "remote.tool_call") {
      addToolMetric(state.toolCalls, toolName ?? "unknown_tool", record, durationMs, outcome);
      return;
    }

    if (event === "remote.git_adapter") {
      if (phase === "git_rpc") {
        addToolMetric(state.gitRpcs, toolName ?? "unknown_tool", record, durationMs, outcome);
      } else {
        let op = state.gitOperations.get(phase);
        if (!op) {
          op = {
            count: 0,
            errorCount: 0,
            duration: new BoundedLatencyTracker(),
            totalRpcCount: 0,
            rpcCountSamples: 0,
          };
          state.gitOperations.set(phase, op);
        }
        op.count += 1;
        if (outcome !== "ok") op.errorCount += 1;
        op.duration.add(durationMs);
        const rpcCount = asFiniteNumber(record.rpcCount);
        if (rpcCount !== undefined) {
          op.totalRpcCount += rpcCount;
          op.rpcCountSamples += 1;
        }
      }
      insertSlowGitCall(state.slowestGitCalls, {
        ts: asNonEmptyString(record.ts) ?? "",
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
      const holder = asNonEmptyString(record.leaseHolderKind);
      if (holder) bumpMap(bucket.byHolderKind, holder);
      if (phase === "route_lock_acquire" || phase === "operation_slot_acquire") {
        bucket.acquireCount += 1;
        bucket.waitDuration.add(asFiniteNumber(record.leaseWaitMs) ?? durationMs);
      } else if (phase === "route_lock_handoff_acquire") {
        bucket.handoffAcquireCount += 1;
        bucket.waitDuration.add(durationMs);
      } else if (phase === "route_lock_handoff_return") {
        bucket.handoffReturnCount += 1;
        bucket.handoffDuration.add(durationMs);
      } else if (phase === "route_lock_reject" || phase === "operation_slot_reject") {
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
        const verdict = asNonEmptyString(record.fenceVerdict) ?? "unknown";
        bumpMap(state.fenceVerdicts, verdict);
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
      const rpcKey = toolName ?? phase;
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

  const finalize = (scannedFiles: ReadonlyArray<string>): RemoteDiagReport => {
    const finalizeToolMap = (
      map: Map<string, MutableToolBucket>,
    ): Record<string, ToolStatsSummary> => {
      const out: Record<string, ToolStatsSummary> = {};
      for (const [key, bucket] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        out[key] = {
          count: bucket.count,
          errorCount: bucket.errorCount,
          duration: bucket.duration.summarize(),
          mcpRtt: bucket.mcpRtt.size > 0 ? bucket.mcpRtt.summarize() : null,
          totalResponseBytes: Math.round(bucket.totalResponseBytes),
          avgResponseBytes:
            bucket.responseBytesCount > 0
              ? Math.round(bucket.totalResponseBytes / bucket.responseBytesCount)
              : null,
          totalStdoutBytes: Math.round(bucket.totalStdoutBytes),
          totalStderrBytes: Math.round(bucket.totalStderrBytes),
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
      waitDuration: bucket.waitDuration.size > 0 ? bucket.waitDuration.summarize() : null,
      handoffDuration: bucket.handoffDuration.size > 0 ? bucket.handoffDuration.summarize() : null,
      byHolderKind: Object.fromEntries(
        [...bucket.byHolderKind.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
    });

    const outRunners: Record<string, RunnerDiagReport> = {};
    for (const [runnerId, state] of [...runners.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const gitOperations: Record<string, GitOperationSummary> = {};
      for (const [phase, op] of [...state.gitOperations.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        gitOperations[phase] = {
          count: op.count,
          errorCount: op.errorCount,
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
      const byClientId: Record<
        string,
        { readonly count: number; readonly duration: LatencySummary }
      > = {};
      for (const [clientId, tracker] of [...state.byClientId.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        byClientId[clientId] = { count: tracker.size, duration: tracker.summarize() };
      }
      outRunners[runnerId] = {
        runnerId,
        recordCount: state.recordCount,
        toolCalls: finalizeToolMap(state.toolCalls),
        gitRpcs: finalizeToolMap(state.gitRpcs),
        gitOperations,
        slowestGitCalls: [...state.slowestGitCalls],
        writeLease: {
          routeLock: finalizeLease(state.routeLock),
          operationSlot: finalizeLease(state.operationSlot),
        },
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
    }

    return {
      scannedFiles: [...scannedFiles],
      totalRecords,
      parseErrors,
      runners: outRunners,
    };
  };

  return { feedLine, noteParseError, finalize };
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

export const discoverRotatedDiagFiles = Effect.fn("remoteDiagReport.discoverFiles")(function* (
  activeFilePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(activeFilePath);
  const directory = path.dirname(resolved);
  const basename = path.basename(resolved);
  const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  const backups: Array<{ readonly index: number; readonly filePath: string }> = [];
  for (const entry of entries) {
    if (!entry.startsWith(`${basename}.`)) continue;
    const suffixText = entry.slice(basename.length + 1);
    const suffix = Number(suffixText);
    if (!Number.isInteger(suffix) || suffix < 1 || String(suffix) !== suffixText) continue;
    backups.push({ index: suffix, filePath: path.join(directory, entry) });
  }
  backups.sort((a, b) => b.index - a.index);
  const ordered = backups.map((entry) => entry.filePath);
  if (yield* fs.exists(resolved).pipe(Effect.orElseSucceed(() => false))) {
    ordered.push(resolved);
  }
  return ordered;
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

export const buildRemoteDiagReport = Effect.fn("remoteDiagReport.build")(function* (input: {
  readonly filePath: string;
  readonly runnerFilter?: string | undefined;
}) {
  const files = yield* discoverRotatedDiagFiles(input.filePath);
  const aggregator = createRemoteDiagAggregator(input.runnerFilter);
  for (const file of files) {
    yield* streamFileIntoAggregator(file, aggregator).pipe(
      Effect.catch(() => Effect.sync(() => aggregator.noteParseError())),
    );
  }
  return aggregator.finalize(files);
});

export function formatRemoteDiagReportMarkdown(report: RemoteDiagReport): string {
  const lines: string[] = [
    "# Remote Diagnostics Report",
    "",
    `- Files scanned: ${report.scannedFiles.length}`,
    `- Records parsed: ${report.totalRecords}`,
    `- Parse errors: ${report.parseErrors}`,
  ];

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
      "| Tool | Calls | Errors | P50 ms | P95 ms | Max ms | Avg Resp B | Total Resp B |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const [tool, item] of entries) {
      lines.push(
        `| ${tool} | ${item.count} | ${item.errorCount} | ${item.duration.p50Ms} | ${item.duration.p95Ms} | ${item.duration.maxMs} | ${item.avgResponseBytes ?? "-"} | ${item.totalResponseBytes} |`,
      );
    }
  };

  for (const runner of runnerList) {
    lines.push("", `## Runner: \`${runner.runnerId}\` (${runner.recordCount} records)`);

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
          `| ${phase} | ${op.count} | ${op.errorCount} | ${op.avgRpcCount ?? "-"} | ${op.duration.p50Ms} | ${op.duration.p95Ms} | ${op.duration.maxMs} |`,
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
          `| ${item.phase} | ${item.toolName ?? "-"} | ${item.durationMs} | ${item.fileCount ?? "-"} | ${item.responseBytes ?? "-"} | ${item.outcome} |`,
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
        lines.push(`- Route lock holders: ${holders.map(([k, v]) => `${k}=${v}`).join(", ")}`);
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
        lines.push(`- Fence verdicts: ${verdicts.map(([k, v]) => `${k}=${v}`).join(", ")}`);
      }
    }

    if (runner.topErrorKinds.length > 0) {
      lines.push(
        "",
        "### Top Error Kinds",
        ...runner.topErrorKinds.map((entry) => `- \`${entry.errorKind}\`: ${entry.count}`),
      );
    }

    const clientIds = Object.entries(runner.byClientId);
    if (clientIds.length > 0) {
      lines.push(
        "",
        "### By Client ID",
        ...clientIds.map(
          ([clientId, entry]) =>
            `- \`${clientId}\`: count=${entry.count}, P50=${entry.duration.p50Ms}ms, P95=${entry.duration.p95Ms}ms`,
        ),
      );
    }
  }

  return lines.join("\n");
}

export function formatRemoteDiagReportJson(report: RemoteDiagReport): string {
  return JSON.stringify(report, null, 2);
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
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON instead of Markdown."),
      Flag.withDefault(false),
    ),
  },
  (args) =>
    Effect.gen(function* () {
      const explicitFile = Option.getOrUndefined(args.file)?.trim();
      const filePath =
        explicitFile && explicitFile.length > 0
          ? explicitFile
          : yield* resolveDefaultDiagFilePath();
      const report = yield* buildRemoteDiagReport({
        filePath,
        runnerFilter: Option.getOrUndefined(args.runner)?.trim() || undefined,
      });
      if (args.json) {
        yield* Console.log(formatRemoteDiagReportJson(report));
      } else {
        yield* Console.log(formatRemoteDiagReportMarkdown(report));
      }
    }),
).pipe(
  Command.withDescription(
    "Summarize ZXCZ_REMOTE_DIAG structured JSONL diagnostics across rotated files.",
  ),
);

if (import.meta.main) {
  Command.run(remoteDiagReportCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
