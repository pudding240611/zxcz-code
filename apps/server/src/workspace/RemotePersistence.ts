// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Async atomic persistence and its Promise backoff run at the filesystem boundary, outside an Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { remoteWorkspaceStateFile } from "../auth/serverInternalPaths.ts";
import type { RemoteDiagSink } from "./RemoteDiagnostics.ts";
import {
  connectWorkspace,
  type ConnectWorkspaceOptions,
  type RemoteWorkspaceProxy,
} from "./RemotePolicy.ts";

const SAFE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TOKEN = /^[\x21-\x7e]{1,2048}$/;
const SAFE_JOB_ID = /^wc_job_[A-Za-z0-9_-]{1,128}$/;
const MAX_TOKEN_FILE_BYTES = 4096;
const DEFAULT_PERSISTED_CONNECT_TIMEOUT_MS = 5_000;

export class RemoteWorkspaceStateCorruptError extends Schema.TaggedError<RemoteWorkspaceStateCorruptError>()(
  "RemoteWorkspaceStateCorruptError",
  {
    path: Schema.String,
    reason: Schema.Literals([
      "read_failed",
      "invalid_file_type",
      "invalid_schema",
      "invalid_entry",
      "duplicate_entry",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Persisted remote workspace state at ${this.path} is unreadable (${this.reason}).`;
  }
}

const LOOPBACK_MCP_ENDPOINT_PATTERN =
  /^http:\/\/127\.0\.0\.1:(?:[1-9]\d{0,3}|[1-5]\d{4}|6(?:[0-4]\d{3}|5(?:[0-4]\d{2}|5(?:[0-2]\d|3[0-5]))))\/mcp$/;

const SAFE_CLIENT_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const pendingExecutionSchema = Schema.Struct({
  clientRequestId: Schema.String.check(Schema.isPattern(SAFE_CLIENT_REQUEST_ID)),
  sentAfterSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const persistedUnsettledWorkspaceSchema = Schema.Struct({
  threadId: ThreadId,
  binding: Schema.Struct({
    workspaceKind: Schema.Literal("remote"),
    backend: Schema.Literal("mcp"),
    mcpEndpoint: Schema.String.check(Schema.isPattern(LOOPBACK_MCP_ENDPOINT_PATTERN)),
    remoteProject: Schema.String,
    runnerId: Schema.String,
    access: Schema.Literals(["write", "read-only"]),
  }),
  projectId: Schema.optional(ProjectId),
  cwd: Schema.optional(Schema.String),
  worktreeId: Schema.optional(Schema.String),
  worktreeProjectId: Schema.optional(Schema.String),
  worktreeRemotePath: Schema.optional(Schema.String),
  pendingWorktreeCleanup: Schema.optional(Schema.Boolean),
  ownerRunId: Schema.optional(RunId),
  activeJobIds: Schema.Array(Schema.String),
  ownedJobIds: Schema.optional(Schema.Array(Schema.String)),
  confirmedProjectJobIds: Schema.optional(Schema.Array(Schema.String)),
  contradictedJobIds: Schema.optional(Schema.Array(Schema.String)),
  pendingExecutions: Schema.optional(Schema.Array(pendingExecutionSchema)),
  uncertainExecute: Schema.Boolean,
  hasInFlightExecute: Schema.optional(Schema.Boolean),
  uncertainExecuteGraceRemainingMs: Schema.optional(Schema.Number),
  uncertainMutation: Schema.optional(Schema.Boolean),
  hasInFlightMutation: Schema.optional(Schema.Boolean),
  uncertainMutationGraceRemainingMs: Schema.optional(Schema.Number),
  unconfirmedStop: Schema.Boolean,
});

export type PersistedUnsettledRemoteWorkspace = typeof persistedUnsettledWorkspaceSchema.Type;

const persistedFileJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    entries: Schema.Array(persistedUnsettledWorkspaceSchema),
  }),
);
const decodePersistedFile = Schema.decodeUnknownSync(persistedFileJsonSchema);
const encodePersistedFile = Schema.encodeSync(persistedFileJsonSchema);

export interface RemoteRoutesPersistence {
  readonly load: () => Promise<ReadonlyArray<PersistedUnsettledRemoteWorkspace>>;
  readonly save: (entries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>) => Promise<void>;
}

export type PersistedRemoteWorkspaceConnector = (
  entry: PersistedUnsettledRemoteWorkspace,
) => Promise<RemoteWorkspaceProxy>;

export interface RemoteRoutesOptions {
  readonly persistence?: RemoteRoutesPersistence | undefined;
  readonly connectPersisted?: PersistedRemoteWorkspaceConnector | undefined;
  readonly onPersistenceError?: ((operation: "load" | "save", error: unknown) => void) | undefined;
  readonly onManagedWorktreeCleanup?:
    | ((entry: PersistedUnsettledRemoteWorkspace) => void | Promise<void>)
    | undefined;
  readonly maxConfirmedStops?: number | undefined;
  readonly maxWriteLockQueueSize?: number | undefined;
  readonly diag?: RemoteDiagSink | undefined;
}

export interface RemoteRoutesPersistenceWriter {
  readonly seedLoaded: (entries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>) => void;
  readonly enqueue: (
    entries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>,
    released?: ThreadId,
  ) => void;
  readonly flush: () => Promise<void>;
  readonly close: () => void;
}

const isSafeSegment = (v: string) => SAFE_SEGMENT.test(v) && !v.includes("..");
const isValidJobId = (id: string) =>
  SAFE_JOB_ID.test(id) && !/__WS_/i.test(id) && !id.includes("\u27e6");
const isValidGraceMs = (v: number | undefined) => v === undefined || (Number.isFinite(v) && v >= 0);

function isValidPlaceholderPath(cwd: string | undefined, projectId: string): boolean {
  if (
    typeof cwd !== "string" ||
    !SAFE_PROJECT_ID.test(projectId) ||
    !cwd.startsWith("/") ||
    /[\0\\]/.test(cwd)
  ) {
    return false;
  }
  const segs = cwd.split("/");
  return (
    segs.length >= 3 &&
    segs.slice(1).every((s) => s.length > 0 && s !== "." && s !== "..") &&
    segs.at(-2) === ".zxcz-remote" &&
    segs.at(-1) === projectId
  );
}

function isValidPersistedEntry(entry: PersistedUnsettledRemoteWorkspace): boolean {
  const { binding } = entry;
  const [kind, runner, project, ...rest] = binding.remoteProject.split(":");
  if (
    binding.access !== "write" ||
    !isSafeSegment(binding.runnerId) ||
    kind !== "agent" ||
    runner !== binding.runnerId ||
    project === undefined ||
    !isSafeSegment(project) ||
    rest.length > 0
  ) {
    return false;
  }
  if (entry.projectId !== undefined && !SAFE_PROJECT_ID.test(entry.projectId)) return false;
  if (entry.worktreeId !== undefined && !isSafeSegment(entry.worktreeId)) return false;
  if (entry.worktreeProjectId !== undefined) {
    const [wtKind, wtRunner, wtProject, ...wtRest] = entry.worktreeProjectId.split(":");
    if (
      wtKind !== "agent" ||
      wtRunner !== binding.runnerId ||
      wtProject === undefined ||
      !isSafeSegment(wtProject) ||
      wtRest.length > 0
    ) {
      return false;
    }
  }
  if (entry.cwd !== undefined) {
    const pid = entry.projectId ?? NodePath.basename(entry.cwd);
    if (!isValidPlaceholderPath(entry.cwd, pid)) {
      return false;
    }
  }
  const jobIds = [
    ...entry.activeJobIds,
    ...(entry.ownedJobIds ?? []),
    ...(entry.confirmedProjectJobIds ?? []),
    ...(entry.contradictedJobIds ?? []),
  ];
  const pendingExecutionsValid =
    entry.pendingExecutions === undefined ||
    (entry.pendingExecutions.every(
      (item) =>
        SAFE_CLIENT_REQUEST_ID.test(item.clientRequestId) &&
        Number.isSafeInteger(item.sentAfterSeq) &&
        item.sentAfterSeq >= 0,
    ) &&
      new Set(entry.pendingExecutions.map((item) => item.clientRequestId)).size ===
        entry.pendingExecutions.length);
  return (
    jobIds.every(isValidJobId) &&
    pendingExecutionsValid &&
    isValidGraceMs(entry.uncertainExecuteGraceRemainingMs) &&
    isValidGraceMs(entry.uncertainMutationGraceRemainingMs)
  );
}

const isCorruptError = Schema.is(RemoteWorkspaceStateCorruptError);

export function defaultLogPersistenceError(operation: "load" | "save", error: unknown): void {
  const detail = isCorruptError(error)
    ? error.reason
    : typeof (error as NodeJS.ErrnoException | undefined)?.code === "string"
      ? (error as NodeJS.ErrnoException).code
      : "unknown";
  process.stderr.write(`Remote workspace state persistence ${operation} failed (${detail}).\n`);
}

export function createRemoteRoutesPersistenceWriter(
  persistence: RemoteRoutesPersistence,
  onError: (operation: "load" | "save", error: unknown) => void = defaultLogPersistenceError,
): RemoteRoutesPersistenceWriter {
  let prior: Map<ThreadId, PersistedUnsettledRemoteWorkspace> | undefined;
  const releases = new Set<ThreadId>();
  let pending: ReadonlyArray<PersistedUnsettledRemoteWorkspace> | undefined;
  let running: Promise<void> | undefined;
  let closed = false;
  let wakeRetry: (() => void) | undefined;

  const close = () => {
    closed = true;
    pending = undefined;
    releases.clear();
    wakeRetry?.();
  };

  const drain = async () => {
    try {
      // Coalesce synchronous tracker changes before starting filesystem work.
      await new Promise<void>((resolve) => setImmediate(resolve));
      let retryMs = 100;
      while (pending !== undefined) {
        try {
          if (!prior) {
            prior = new Map((await persistence.load()).map((entry) => [entry.threadId, entry]));
            if (closed) return;
          }
          const snapshot = pending;
          for (const thread of releases) prior.delete(thread);
          releases.clear();
          const remaining = new Map(prior);
          for (const entry of snapshot) remaining.delete(entry.threadId);
          await persistence.save([...remaining.values(), ...snapshot]);
          prior = remaining;
          if (pending === snapshot && releases.size === 0) pending = undefined;
          retryMs = 100;
        } catch (error) {
          onError(prior ? "save" : "load", error);
          if (closed || (isCorruptError(error) && error.reason !== "read_failed")) return close();
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, retryMs);
            wakeRetry = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wakeRetry = undefined;
          retryMs = Math.min(30_000, retryMs * 2);
        }
      }
    } finally {
      running = undefined;
    }
  };

  return {
    seedLoaded: (entries) => {
      if (closed || prior !== undefined) return;
      prior = new Map(entries.map((entry) => [entry.threadId, entry]));
    },
    enqueue: (entries, released) => {
      if (closed) return;
      if (released !== undefined) releases.add(released);
      pending = entries;
      running ??= drain();
    },
    flush: () => {
      wakeRetry?.();
      return running ?? Promise.resolve();
    },
    close,
  };
}

let tempWriteSeq = 0;

export function makeFileBackedRemoteRoutesPersistence(input: {
  readonly stateDir: string;
}): RemoteRoutesPersistence {
  const stateFilePath = NodePath.join(input.stateDir, remoteWorkspaceStateFile);
  const corrupt = (reason: RemoteWorkspaceStateCorruptError["reason"], cause?: unknown) =>
    new RemoteWorkspaceStateCorruptError({
      path: stateFilePath,
      reason,
      ...(cause !== undefined ? { cause } : {}),
    });

  const readValidatedState: RemoteRoutesPersistence["load"] = async () => {
    let raw: string;
    try {
      const stat = await NodeFSP.lstat(stateFilePath);
      if (!stat.isFile()) throw corrupt("invalid_file_type");
      raw = await NodeFSP.readFile(stateFilePath, "utf8");
    } catch (error) {
      if (isCorruptError(error)) throw error;
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
      throw corrupt("read_failed", error);
    }
    let entries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>;
    try {
      entries = decodePersistedFile(raw).entries;
    } catch (error) {
      throw corrupt("invalid_schema", error);
    }
    const seenThreads = new Set<ThreadId>();
    const seenLockKeys = new Set<string>();
    for (const entry of entries) {
      if (!isValidPersistedEntry(entry)) throw corrupt("invalid_entry");
      const lockKey =
        entry.worktreeProjectId !== undefined
          ? entry.worktreeProjectId
          : entry.worktreeId !== undefined
            ? `${entry.binding.remoteProject}#worktree:${entry.worktreeId}`
            : entry.binding.remoteProject;
      if (seenThreads.has(entry.threadId) || seenLockKeys.has(lockKey)) {
        throw corrupt("duplicate_entry");
      }
      seenThreads.add(entry.threadId);
      seenLockKeys.add(lockKey);
    }
    return entries;
  };

  return {
    load: readValidatedState,
    save: async (entries) => {
      if (entries.length === 0) {
        await readValidatedState();
        await NodeFSP.rm(stateFilePath, { force: true });
        return;
      }
      await NodeFSP.mkdir(input.stateDir, { recursive: true });
      const payload = encodePersistedFile({ version: 1, entries });
      const tempPath = `${stateFilePath}.${process.pid}.${++tempWriteSeq}.tmp`;
      let handle: NodeFSP.FileHandle | undefined;
      try {
        handle = await NodeFSP.open(tempPath, "wx", 0o600);
        await handle.writeFile(payload, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
        await readValidatedState();
        await NodeFSP.rename(tempPath, stateFilePath);
      } catch (error) {
        await handle?.close().catch(() => undefined);
        await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
      }
    },
  };
}

async function readValidatedRemoteTokenFile(
  secretsDir: string,
  cwd: string,
  projectId?: ProjectId,
): Promise<string> {
  const pid = projectId ?? NodePath.basename(cwd);
  if (!isValidPlaceholderPath(cwd, pid)) throw new Error("Invalid remote placeholder path.");
  const [dirStat, parentStat] = await Promise.all([
    NodeFSP.lstat(cwd),
    NodeFSP.lstat(NodePath.dirname(cwd)),
  ]);
  if (
    !dirStat.isDirectory() ||
    !parentStat.isDirectory() ||
    (dirStat.mode & 0o222) !== 0 ||
    (await NodeFSP.realpath(cwd)) !== cwd ||
    (await NodeFSP.readdir(cwd)).length > 0
  ) {
    throw new Error("Remote placeholder validation failed.");
  }
  const tokenName = `workspace-${pid}.token`;
  const file = NodePath.join(secretsDir, tokenName);
  const stat = await NodeFSP.lstat(file);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (
    !stat.isFile() ||
    (stat.mode & 0o077) !== 0 ||
    stat.size <= 0 ||
    stat.size > MAX_TOKEN_FILE_BYTES ||
    (uid !== undefined && stat.uid !== uid)
  ) {
    throw new Error("Remote token validation failed.");
  }
  const [realSecrets, realToken] = await Promise.all([
    NodeFSP.realpath(secretsDir),
    NodeFSP.realpath(file),
  ]);
  if (realToken !== NodePath.join(realSecrets, tokenName)) throw new Error("Token path escaped.");
  const token = (await NodeFSP.readFile(file, "utf8")).trim();
  if (!SAFE_TOKEN.test(token)) throw new Error("Invalid remote token.");
  return token;
}

async function removePersistedManagedWorktree(input: {
  readonly entry: PersistedUnsettledRemoteWorkspace;
  readonly secretsDir: string;
  readonly transport?: typeof fetch | undefined;
}): Promise<void> {
  const targetProject = input.entry.worktreeProjectId ?? input.entry.binding.remoteProject;
  if (!input.entry.cwd) {
    throw new Error("Persisted managed worktree entry is missing placeholder cwd.");
  }
  const token = await readValidatedRemoteTokenFile(
    input.secretsDir,
    input.entry.cwd,
    input.entry.projectId,
  );
  const doFetch = input.transport ?? fetch;
  let sessionId: string | undefined;
  let reqId = 1;
  const sendRpc = async (method: string, params: Record<string, unknown>, notify = false) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "X-Zxcz-MCP-Surface": "zxcz-v1",
      "X-Zxcz-MCP-Profile": "direct",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };
    const body = notify
      ? JSON.stringify({ jsonrpc: "2.0", method, params })
      : JSON.stringify({ jsonrpc: "2.0", id: reqId++, method, params });
    const resp = await doFetch(input.entry.binding.mcpEndpoint, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(70_000),
    });
    const nextSession = resp.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    if (notify) return undefined;
    if (!resp.ok) {
      throw new Error(`Managed worktree cleanup HTTP ${resp.status}.`);
    }
    const parsed = (await resp.json()) as {
      result?: { success?: boolean; output?: Record<string, unknown>; error?: string | null };
      error?: unknown;
    };
    if (parsed.error) {
      throw new Error("Managed worktree cleanup JSON-RPC error.");
    }
    return parsed.result;
  };
  await sendRpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "workspace-worktree-cleanup", version: "1" },
  });
  await sendRpc("notifications/initialized", {}, true);
  const res = await sendRpc("zxcz/remove_managed_worktree", {
    project: targetProject,
  });
  if (res?.success === true) return;
  const errorKind =
    typeof res?.output?.error_kind === "string"
      ? res.output.error_kind
      : typeof res?.output?.error_code === "string"
        ? res.output.error_code
        : undefined;
  if (
    errorKind === "project_resolution_failed" ||
    errorKind === "not_found" ||
    errorKind === "not_managed_worktree"
  ) {
    return;
  }
  throw new Error(res?.error ?? "Managed worktree removal failed.");
}

export function makeFileBackedRemoteRoutesOptions(input: {
  readonly stateDir: string;
  readonly secretsDir: string;
  readonly transport?: typeof fetch | undefined;
  readonly connectOptions?: ConnectWorkspaceOptions | undefined;
  readonly onPersistenceError?: ((operation: "load" | "save", error: unknown) => void) | undefined;
  readonly diag?: RemoteDiagSink | undefined;
}): RemoteRoutesOptions {
  return {
    persistence: makeFileBackedRemoteRoutesPersistence({ stateDir: input.stateDir }),
    onManagedWorktreeCleanup: (entry) =>
      removePersistedManagedWorktree({
        entry,
        secretsDir: input.secretsDir,
        transport: input.transport,
      }),
    connectPersisted: async (entry) => {
      if (!entry.cwd) throw new Error("Persisted remote workspace is missing placeholder cwd.");
      const token = await readValidatedRemoteTokenFile(
        input.secretsDir,
        entry.cwd,
        entry.projectId,
      );
      return connectWorkspace(entry.binding, token, input.transport, {
        requestTimeoutMs: DEFAULT_PERSISTED_CONNECT_TIMEOUT_MS,
        ...input.connectOptions,
        ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
        ...(input.diag !== undefined ? { diag: input.diag } : {}),
      });
    },
    ...(input.onPersistenceError ? { onPersistenceError: input.onPersistenceError } : {}),
    ...(input.diag ? { diag: input.diag } : {}),
  };
}
