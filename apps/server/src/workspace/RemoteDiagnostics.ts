// @effect-diagnostics nodeBuiltinImport:off -- Async rotating JSONL writer runs at Promise boundaries with O_NOFOLLOW + fchmod file-descriptor guards.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { optionalZxczConfig } from "@t3tools/shared/zxczEnv";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerConfig } from "../config.ts";

export const REMOTE_DIAG_FILE_NAME = "remote-diag.jsonl";
const DEFAULT_REMOTE_DIAG_MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_REMOTE_DIAG_MAX_BACKUPS = 1;
const DEFAULT_REMOTE_DIAG_MAX_QUEUE_RECORDS = 512;
const DEFAULT_REMOTE_DIAG_MAX_QUEUE_BYTES = 2 * 1024 * 1024;

export type RemoteDiagEventName =
  | "remote.tool_call"
  | "remote.write_lease"
  | "remote.git_adapter"
  | "remote.job_bridge";

export type RemoteDiagPhase =
  | "agent_call"
  | "init_probe"
  | "route_lock_acquire"
  | "route_lock_handoff_acquire"
  | "route_lock_handoff_return"
  | "route_lock_release"
  | "route_lock_reject"
  | "operation_slot_acquire"
  | "operation_slot_reject"
  | "git_rpc"
  | "read_local_status"
  | "read_list_refs"
  | "read_branch_commits"
  | "read_diff_preview"
  | "read_file_contents"
  | "read_file_preview"
  | "stop_job"
  | "observe_jobs"
  | "fence_execution_requests"
  | "list_jobs"
  | "fence_verdict"
  | "stop_session"
  | "reconcile";

export type RemoteDiagToolName =
  | "read_files"
  | "list_project_files"
  | "read_project_overview"
  | "search_project_texts"
  | "get_git_status"
  | "edit_project_files"
  | "apply_patch"
  | "write_project_file"
  | "run_shell"
  | "run_process"
  | "observe_jobs"
  | "stop_job"
  | "list_jobs"
  | "fence_execution_requests"
  | "review_changes"
  | "read_workspace_changes"
  | "read_git_log"
  | "read_git_blob"
  | "read_git_refs"
  | "initialize"
  | "tools/list"
  | "unknown_tool";

export type RemoteDiagOutcome =
  | "ok"
  | "error"
  | "busy"
  | "denied"
  | "timeout"
  | "unconfirmed"
  | "cancelled";

export type RemoteDiagErrorKind =
  | "workspace_busy"
  | "unsettled_reconcile"
  | "state_corrupt"
  | "state_loading"
  | "uncertain_mutation"
  | "fenced"
  | "timeout"
  | "aborted"
  | "session_expired"
  | "http_4xx"
  | "http_429"
  | "http_5xx"
  | "transport_error"
  | "jsonrpc_rejected"
  | "jsonrpc_server_error"
  | "protocol_error"
  | "response_too_large"
  | "runner_recovering"
  | "tool_error"
  | "tool_unavailable"
  | "unconfirmed_stop"
  | "remote_error";

export type RemoteDiagLeaseKind = "route_lock" | "operation_slot";

export type RemoteDiagLeaseHolderKind =
  | "top_level"
  | "delegated_child"
  | "pending_reconcile"
  | "same_thread_pending"
  | "self"
  | "none";

export type RemoteDiagFenceVerdict =
  | "fenced_not_admitted"
  | "admitted_uncertain"
  | "evicted_unknown"
  | "job_assigned"
  | "completed_sync"
  | "rejected_pre_dispatch"
  | "unknown";

export interface McpWireMetrics {
  readonly method: string;
  readonly mcpRttMs: number;
  readonly requestBytes: number;
  readonly responseBytes?: number | undefined;
  readonly ok: boolean;
  readonly errorKind?: RemoteDiagErrorKind | undefined;
}

export interface RemoteDiagEventInput {
  readonly ts?: string | undefined;
  readonly event: RemoteDiagEventName;
  readonly phase: RemoteDiagPhase;
  readonly runnerId: string;
  readonly clientId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly surface?: "zxcz-v1" | undefined;
  readonly toolName?: string | undefined;
  readonly durationMs: number;
  readonly mcpRttMs?: number | undefined;
  readonly redactionMs?: number | undefined;
  readonly requestBytes?: number | undefined;
  readonly responseBytes?: number | undefined;
  readonly stdoutBytes?: number | undefined;
  readonly stderrBytes?: number | undefined;
  readonly outcome: RemoteDiagOutcome;
  readonly errorKind?: RemoteDiagErrorKind | undefined;
  readonly leaseKind?: RemoteDiagLeaseKind | undefined;
  readonly leaseWaitMs?: number | undefined;
  readonly leaseHolderKind?: RemoteDiagLeaseHolderKind | undefined;
  readonly fileCount?: number | undefined;
  readonly rpcCount?: number | undefined;
  readonly sessionReused?: boolean | undefined;
  readonly pollCount?: number | undefined;
  readonly fenceVerdict?: RemoteDiagFenceVerdict | undefined;
}

export interface RemoteDiagRecord {
  readonly ts: string;
  readonly event: RemoteDiagEventName;
  readonly phase: RemoteDiagPhase;
  readonly runnerId: string;
  readonly client_id?: string | undefined;
  readonly projectId?: string | undefined;
  readonly surface: "zxcz-v1";
  readonly toolName?: RemoteDiagToolName | undefined;
  readonly durationMs: number;
  readonly mcpRttMs?: number | undefined;
  readonly redactionMs?: number | undefined;
  readonly requestBytes?: number | undefined;
  readonly responseBytes?: number | undefined;
  readonly stdoutBytes?: number | undefined;
  readonly stderrBytes?: number | undefined;
  readonly outcome: RemoteDiagOutcome;
  readonly errorKind?: RemoteDiagErrorKind | undefined;
  readonly leaseKind?: RemoteDiagLeaseKind | undefined;
  readonly leaseWaitMs?: number | undefined;
  readonly leaseHolderKind?: RemoteDiagLeaseHolderKind | undefined;
  readonly fileCount?: number | undefined;
  readonly rpcCount?: number | undefined;
  readonly sessionReused?: boolean | undefined;
  readonly pollCount?: number | undefined;
  readonly fenceVerdict?: RemoteDiagFenceVerdict | undefined;
}

export interface RemoteDiagSink {
  readonly enabled: boolean;
  readonly emit: (input: RemoteDiagEventInput) => void;
  readonly flush: () => Promise<void>;
  readonly close: () => void;
}

export const DISABLED_REMOTE_DIAG_SINK: RemoteDiagSink = Object.freeze({
  enabled: false,
  emit: () => {},
  flush: () => Promise.resolve(),
  close: () => {},
});

const ALLOWED_EVENTS = new Set<RemoteDiagEventName>([
  "remote.tool_call",
  "remote.write_lease",
  "remote.git_adapter",
  "remote.job_bridge",
]);

const ALLOWED_PHASES = new Set<RemoteDiagPhase>([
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
  "read_list_refs",
  "read_branch_commits",
  "read_diff_preview",
  "read_file_contents",
  "read_file_preview",
  "stop_job",
  "observe_jobs",
  "fence_execution_requests",
  "list_jobs",
  "fence_verdict",
  "stop_session",
  "reconcile",
]);

const ALLOWED_TOOLS = new Set<RemoteDiagToolName>([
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
  "read_git_refs",
  "initialize",
  "tools/list",
  "unknown_tool",
]);

const ALLOWED_OUTCOMES = new Set<RemoteDiagOutcome>([
  "ok",
  "error",
  "busy",
  "denied",
  "timeout",
  "unconfirmed",
  "cancelled",
]);

const ALLOWED_ERROR_KINDS = new Set<RemoteDiagErrorKind>([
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

const ALLOWED_LEASE_KINDS = new Set<RemoteDiagLeaseKind>(["route_lock", "operation_slot"]);

const ALLOWED_LEASE_HOLDERS = new Set<RemoteDiagLeaseHolderKind>([
  "top_level",
  "delegated_child",
  "pending_reconcile",
  "same_thread_pending",
  "self",
  "none",
]);

const ALLOWED_FENCE_VERDICTS = new Set<RemoteDiagFenceVerdict>([
  "fenced_not_admitted",
  "admitted_uncertain",
  "evicted_unknown",
  "job_assigned",
  "completed_sync",
  "rejected_pre_dispatch",
  "unknown",
]);

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PRIVATE_HOST_SUFFIX = /\.(?:ts\.net|local|internal|lan|home\.arpa|corp)$/i;
const IPV4_EXACT = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function sanitizeOpaqueId(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (
    !SAFE_IDENTIFIER.test(trimmed) ||
    trimmed.includes("..") ||
    PRIVATE_HOST_SUFFIX.test(trimmed) ||
    IPV4_EXACT.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function normalizeRemoteDiagToolName(toolName: string | undefined): RemoteDiagToolName | undefined {
  if (toolName === undefined) return undefined;
  return ALLOWED_TOOLS.has(toolName as RemoteDiagToolName)
    ? (toolName as RemoteDiagToolName)
    : "unknown_tool";
}

function normalizeRemoteDiagErrorKind(
  errorKind: string | undefined,
): RemoteDiagErrorKind | undefined {
  if (errorKind === undefined) return undefined;
  return ALLOWED_ERROR_KINDS.has(errorKind as RemoteDiagErrorKind)
    ? (errorKind as RemoteDiagErrorKind)
    : "remote_error";
}

function roundMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.round(value * 10) / 10);
}

function nonNegativeInt(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.round(value));
}

export function sanitizeRemoteDiagRecord(
  input: RemoteDiagEventInput,
): RemoteDiagRecord | undefined {
  if (!ALLOWED_EVENTS.has(input.event) || !ALLOWED_PHASES.has(input.phase)) {
    return undefined;
  }
  if (!ALLOWED_OUTCOMES.has(input.outcome)) {
    return undefined;
  }
  const runnerId = sanitizeOpaqueId(input.runnerId) ?? "unknown";
  const clientId = sanitizeOpaqueId(input.clientId);
  const projectId = sanitizeOpaqueId(input.projectId);
  const toolName = normalizeRemoteDiagToolName(input.toolName);
  const errorKind = normalizeRemoteDiagErrorKind(input.errorKind);
  const durationMs = roundMs(input.durationMs) ?? 0;
  const mcpRttMs = roundMs(input.mcpRttMs);
  const redactionMs = roundMs(input.redactionMs);
  const requestBytes = nonNegativeInt(input.requestBytes);
  const responseBytes = nonNegativeInt(input.responseBytes);
  const stdoutBytes = nonNegativeInt(input.stdoutBytes);
  const stderrBytes = nonNegativeInt(input.stderrBytes);
  const leaseKind =
    input.leaseKind !== undefined && ALLOWED_LEASE_KINDS.has(input.leaseKind)
      ? input.leaseKind
      : undefined;
  const leaseWaitMs = roundMs(input.leaseWaitMs);
  const leaseHolderKind =
    input.leaseHolderKind !== undefined && ALLOWED_LEASE_HOLDERS.has(input.leaseHolderKind)
      ? input.leaseHolderKind
      : undefined;
  const fileCount = nonNegativeInt(input.fileCount);
  const rpcCount = nonNegativeInt(input.rpcCount);
  const pollCount = nonNegativeInt(input.pollCount);
  const fenceVerdict =
    input.fenceVerdict !== undefined && ALLOWED_FENCE_VERDICTS.has(input.fenceVerdict)
      ? input.fenceVerdict
      : undefined;

  const ts =
    typeof input.ts === "string" && !Number.isNaN(Date.parse(input.ts))
      ? input.ts
      : DateTime.formatIso(DateTime.nowUnsafe());

  return {
    ts,
    event: input.event,
    phase: input.phase,
    runnerId,
    ...(clientId !== undefined ? { client_id: clientId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    surface: "zxcz-v1",
    ...(toolName !== undefined ? { toolName } : {}),
    durationMs,
    ...(mcpRttMs !== undefined ? { mcpRttMs } : {}),
    ...(redactionMs !== undefined ? { redactionMs } : {}),
    ...(requestBytes !== undefined ? { requestBytes } : {}),
    ...(responseBytes !== undefined ? { responseBytes } : {}),
    ...(stdoutBytes !== undefined ? { stdoutBytes } : {}),
    ...(stderrBytes !== undefined ? { stderrBytes } : {}),
    outcome: input.outcome,
    ...(errorKind !== undefined ? { errorKind } : {}),
    ...(leaseKind !== undefined ? { leaseKind } : {}),
    ...(leaseWaitMs !== undefined ? { leaseWaitMs } : {}),
    ...(leaseHolderKind !== undefined ? { leaseHolderKind } : {}),
    ...(fileCount !== undefined ? { fileCount } : {}),
    ...(rpcCount !== undefined ? { rpcCount } : {}),
    ...(typeof input.sessionReused === "boolean" ? { sessionReused: input.sessionReused } : {}),
    ...(pollCount !== undefined ? { pollCount } : {}),
    ...(fenceVerdict !== undefined ? { fenceVerdict } : {}),
  };
}

export interface FileRemoteDiagSinkOptions {
  readonly filePath: string;
  readonly maxFileBytes?: number | undefined;
  readonly maxBackups?: number | undefined;
  readonly maxQueueRecords?: number | undefined;
  readonly maxQueueBytes?: number | undefined;
}

async function ensureSafeLogsDirectory(dirPath: string): Promise<boolean> {
  const resolved = NodePath.resolve(dirPath);
  try {
    const stat = await NodeFSP.lstat(resolved);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") return false;
  }
  try {
    await NodeFSP.mkdir(resolved, { recursive: true, mode: 0o700 });
    const stat = await NodeFSP.lstat(resolved);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

async function assertNotSymlinkIfPresent(targetPath: string): Promise<boolean> {
  try {
    const stat = await NodeFSP.lstat(targetPath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT";
  }
}

export function createFileRemoteDiagSink(options: FileRemoteDiagSinkOptions): RemoteDiagSink {
  const filePath = NodePath.resolve(options.filePath);
  const directory = NodePath.dirname(filePath);
  const maxFileBytes = Math.max(
    1024,
    Math.floor(options.maxFileBytes ?? DEFAULT_REMOTE_DIAG_MAX_FILE_BYTES),
  );
  const maxBackups = Math.max(0, Math.floor(options.maxBackups ?? DEFAULT_REMOTE_DIAG_MAX_BACKUPS));
  const maxQueueRecords = Math.max(
    1,
    Math.floor(options.maxQueueRecords ?? DEFAULT_REMOTE_DIAG_MAX_QUEUE_RECORDS),
  );
  const maxQueueBytes = Math.max(
    4096,
    Math.floor(options.maxQueueBytes ?? DEFAULT_REMOTE_DIAG_MAX_QUEUE_BYTES),
  );
  const openFlags =
    NodeFS.constants.O_WRONLY |
    NodeFS.constants.O_APPEND |
    NodeFS.constants.O_CREAT |
    (typeof NodeFS.constants.O_NOFOLLOW === "number" ? NodeFS.constants.O_NOFOLLOW : 0);

  const pendingLines: Array<{ readonly line: string; readonly bytes: number }> = [];
  let pendingBytes = 0;
  let closed = false;
  let drainPromise: Promise<void> | undefined;

  const basename = NodePath.basename(filePath);
  const pruneExcessBackupsLocked = async (): Promise<void> => {
    let entries: string[];
    try {
      entries = await NodeFSP.readdir(directory);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.startsWith(`${basename}.`)) continue;
      const suffixText = entry.slice(basename.length + 1);
      const suffix = Number(suffixText);
      if (!Number.isInteger(suffix) || String(suffix) !== suffixText || suffix <= maxBackups) {
        continue;
      }
      const target = NodePath.join(directory, entry);
      if (!(await assertNotSymlinkIfPresent(target))) continue;
      await NodeFSP.rm(target, { force: true }).catch(() => undefined);
    }
  };

  let prunedInitial = false;

  const rotateLocked = async (): Promise<boolean> => {
    await pruneExcessBackupsLocked();
    if (maxBackups === 0) {
      if (!(await assertNotSymlinkIfPresent(filePath))) return false;
      await NodeFSP.rm(filePath, { force: true });
      return true;
    }
    const oldest = `${filePath}.${maxBackups}`;
    if (!(await assertNotSymlinkIfPresent(oldest))) return false;
    await NodeFSP.rm(oldest, { force: true });
    for (let index = maxBackups - 1; index >= 1; index -= 1) {
      const source = `${filePath}.${index}`;
      const dest = `${filePath}.${index + 1}`;
      if (!(await assertNotSymlinkIfPresent(source)) || !(await assertNotSymlinkIfPresent(dest))) {
        return false;
      }
      try {
        await NodeFSP.rename(source, dest);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") return false;
      }
    }
    const firstBackup = `${filePath}.1`;
    if (
      !(await assertNotSymlinkIfPresent(filePath)) ||
      !(await assertNotSymlinkIfPresent(firstBackup))
    ) {
      return false;
    }
    try {
      await NodeFSP.rename(filePath, firstBackup);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") return false;
    }
    return true;
  };

  const writeBatchLocked = async (
    lines: ReadonlyArray<{ readonly line: string; readonly bytes: number }>,
  ) => {
    if (lines.length === 0) return;
    if (!(await ensureSafeLogsDirectory(directory))) return;
    if (!prunedInitial) {
      await pruneExcessBackupsLocked();
      prunedInitial = true;
    }

    let handle: NodeFSP.FileHandle | undefined;
    try {
      const openActive = async (): Promise<{
        readonly handle: NodeFSP.FileHandle;
        readonly size: number;
      } | null> => {
        const opened = await NodeFSP.open(filePath, openFlags, 0o600);
        try {
          const stat = await opened.stat();
          if (!stat.isFile()) {
            await opened.close();
            return null;
          }
          if ((stat.mode & 0o077) !== 0) {
            await opened.chmod(0o600);
          }
          return { handle: opened, size: stat.size };
        } catch {
          await opened.close().catch(() => undefined);
          return null;
        }
      };

      const opened = await openActive();
      if (!opened) return;
      handle = opened.handle;
      let currentSize = opened.size;

      for (const entry of lines) {
        if (currentSize > 0 && currentSize + entry.bytes > maxFileBytes) {
          await handle.close();
          handle = undefined;
          const rotated = await rotateLocked();
          if (!rotated) return;
          const reopened = await openActive();
          if (!reopened) return;
          handle = reopened.handle;
          currentSize = reopened.size;
        }
        await handle.writeFile(entry.line, "utf8");
        currentSize += entry.bytes;
      }
    } finally {
      await handle?.close().catch(() => undefined);
    }
  };

  const ensureDrain = () => {
    if (drainPromise !== undefined) return;
    drainPromise = (async () => {
      try {
        while (pendingLines.length > 0) {
          const batch = pendingLines.splice(0, pendingLines.length);
          pendingBytes = 0;
          await writeBatchLocked(batch).catch(() => undefined);
        }
      } finally {
        drainPromise = undefined;
        if (pendingLines.length > 0 && !closed) {
          ensureDrain();
        }
      }
    })();
  };

  return {
    enabled: true,
    emit(input: RemoteDiagEventInput) {
      if (closed) return;
      const record = sanitizeRemoteDiagRecord(input);
      if (!record) return;
      const line = `${JSON.stringify(record)}\n`;
      const bytes = Buffer.byteLength(line, "utf8");
      if (pendingLines.length >= maxQueueRecords || pendingBytes + bytes > maxQueueBytes) {
        return;
      }
      pendingLines.push({ line, bytes });
      pendingBytes += bytes;
      ensureDrain();
    },
    async flush() {
      for (;;) {
        if (drainPromise === undefined) {
          if (pendingLines.length === 0) break;
          ensureDrain();
        }
        await drainPromise;
      }
    },
    close() {
      closed = true;
    },
  };
}

function isRemoteDiagEnabledValue(raw: string | undefined): boolean {
  return raw?.trim() === "1";
}

const remoteDiagConfig = optionalZxczConfig("REMOTE_DIAG", Config.String);

export class RemoteDiagnostics extends Context.Service<RemoteDiagnostics, RemoteDiagSink>()(
  "t3/workspace/RemoteDiagnostics",
) {
  static readonly layer: Layer.Layer<RemoteDiagnostics, never, ServerConfig> = Layer.effect(
    RemoteDiagnostics,
    Effect.acquireRelease(
      Effect.gen(function* () {
        const raw = yield* Effect.orElseSucceed(remoteDiagConfig, () => Option.none<string>());
        if (!isRemoteDiagEnabledValue(Option.getOrUndefined(raw))) {
          return DISABLED_REMOTE_DIAG_SINK;
        }
        const config = yield* ServerConfig;
        return createFileRemoteDiagSink({
          filePath: NodePath.join(config.logsDir, REMOTE_DIAG_FILE_NAME),
        });
      }),
      (sink) =>
        sink.enabled
          ? Effect.promise(() => sink.flush()).pipe(
              Effect.interruptible,
              Effect.timeout("2 seconds"),
              Effect.ignore,
              Effect.ensuring(Effect.sync(() => sink.close())),
            )
          : Effect.void,
    ),
  );

  static readonly layerDisabled: Layer.Layer<RemoteDiagnostics> = Layer.succeed(
    RemoteDiagnostics,
    DISABLED_REMOTE_DIAG_SINK,
  );

  static readonly layerForTest = (sink: RemoteDiagSink): Layer.Layer<RemoteDiagnostics> =>
    Layer.succeed(RemoteDiagnostics, sink);
}
