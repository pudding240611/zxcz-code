// @effect-diagnostics nodeBuiltinImport:off -- Async atomic state persistence (O_EXCL + fsync + rename) and symlink-safe lstat validation for RemoteRoutes.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { remoteWorkspaceStateFile } from "../auth/serverInternalPaths.ts";

const SAFE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_JOB_ID = /^wc_job_[A-Za-z0-9_-]{1,128}$/;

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

const persistedUnsettledWorkspaceSchema = Schema.Struct({
  threadId: ThreadId,
  binding: Schema.Struct({
    workspaceKind: Schema.Literal("remote"),
    backend: Schema.Literal("mcp"),
    mcpEndpoint: Schema.Literal("http://127.0.0.1:18480/mcp"),
    remoteProject: Schema.String,
    runnerId: Schema.String,
    access: Schema.Literals(["write", "read-only"]),
  }),
  projectId: Schema.optional(ProjectId),
  cwd: Schema.optional(Schema.String),
  ownerRunId: Schema.optional(RunId),
  activeJobIds: Schema.Array(Schema.String),
  ownedJobIds: Schema.optional(Schema.Array(Schema.String)),
  confirmedProjectJobIds: Schema.optional(Schema.Array(Schema.String)),
  contradictedJobIds: Schema.optional(Schema.Array(Schema.String)),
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

export interface RemoteRoutesOptions {
  readonly persistence?: RemoteRoutesPersistence | undefined;
  readonly onPersistenceError?: ((operation: "load" | "save", error: unknown) => void) | undefined;
}

export interface RemoteRoutesPersistenceWriter {
  readonly enqueue: (entries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>) => void;
  readonly flush: () => Promise<void>;
}

const isSafeSegment = (v: string) => SAFE_SEGMENT.test(v) && !v.includes("..");
const isValidJobId = (id: string) =>
  SAFE_JOB_ID.test(id) && !/__WS_/i.test(id) && !id.includes("\u27e6");
const isValidGraceMs = (v: number | undefined) => v === undefined || (Number.isFinite(v) && v >= 0);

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
  if (entry.cwd !== undefined) {
    const pid = entry.projectId ?? NodePath.basename(entry.cwd);
    const segs = entry.cwd.split("/");
    if (
      !SAFE_PROJECT_ID.test(pid) ||
      !entry.cwd.startsWith("/") ||
      /[\0\\]/.test(entry.cwd) ||
      segs.length < 3 ||
      !segs.slice(1).every((s) => s.length > 0 && s !== "." && s !== "..") ||
      segs.at(-2) !== ".zxcz-remote" ||
      segs.at(-1) !== pid
    ) {
      return false;
    }
  }
  const jobIds = [
    ...entry.activeJobIds,
    ...(entry.ownedJobIds ?? []),
    ...(entry.confirmedProjectJobIds ?? []),
    ...(entry.contradictedJobIds ?? []),
  ];
  return (
    jobIds.every(isValidJobId) &&
    isValidGraceMs(entry.uncertainExecuteGraceRemainingMs) &&
    isValidGraceMs(entry.uncertainMutationGraceRemainingMs)
  );
}

const unionOpt = (a?: ReadonlyArray<string>, b?: ReadonlyArray<string>) => {
  const merged = [...new Set([...(a ?? []), ...(b ?? [])])];
  return merged.length > 0 ? merged : undefined;
};
const maxOpt = (a?: number, b?: number) =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);

function mergeWithPriorEntries(
  priorEntries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>,
  currentEntries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>,
): ReadonlyArray<PersistedUnsettledRemoteWorkspace> {
  if (priorEntries.length === 0) return currentEntries;
  const byThread = new Map(currentEntries.map((entry) => [entry.threadId, entry] as const));
  const currentProjects = new Set(currentEntries.map((entry) => entry.binding.remoteProject));
  const carried: Array<PersistedUnsettledRemoteWorkspace> = [];
  for (const prior of priorEntries) {
    const curr = byThread.get(prior.threadId);
    if (curr !== undefined) {
      if (curr.binding.remoteProject === prior.binding.remoteProject) {
        const owned = unionOpt(prior.ownedJobIds, curr.ownedJobIds);
        const confirmed = unionOpt(prior.confirmedProjectJobIds, curr.confirmedProjectJobIds);
        const contradicted = unionOpt(prior.contradictedJobIds, curr.contradictedJobIds);
        const execGrace = maxOpt(
          prior.uncertainExecuteGraceRemainingMs,
          curr.uncertainExecuteGraceRemainingMs,
        );
        const mutGrace = maxOpt(
          prior.uncertainMutationGraceRemainingMs,
          curr.uncertainMutationGraceRemainingMs,
        );
        byThread.set(prior.threadId, {
          ...prior,
          ...curr,
          activeJobIds: [...new Set([...prior.activeJobIds, ...curr.activeJobIds])],
          ...(owned ? { ownedJobIds: owned } : {}),
          ...(confirmed ? { confirmedProjectJobIds: confirmed } : {}),
          ...(contradicted ? { contradictedJobIds: contradicted } : {}),
          uncertainExecute: prior.uncertainExecute || curr.uncertainExecute,
          ...(execGrace !== undefined ? { uncertainExecuteGraceRemainingMs: execGrace } : {}),
          ...(mutGrace !== undefined ? { uncertainMutationGraceRemainingMs: mutGrace } : {}),
          unconfirmedStop: prior.unconfirmedStop || curr.unconfirmedStop,
        });
      }
      continue;
    }
    if (!currentProjects.has(prior.binding.remoteProject)) carried.push(prior);
  }
  return [...carried, ...byThread.values()];
}

const isCorruptError = Schema.is(RemoteWorkspaceStateCorruptError);

function defaultLogPersistenceError(operation: "load" | "save", error: unknown): void {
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
  let priorEntries: ReadonlyArray<PersistedUnsettledRemoteWorkspace> | undefined;
  let pending: ReadonlyArray<PersistedUnsettledRemoteWorkspace> | undefined;
  let hasPending = false;
  let hasEnqueuedNonEmpty = false;
  let dirtyOnDisk = false;
  let running = false;
  const idleWaiters: Array<() => void> = [];

  const scheduleDrain = () => {
    running = true;
    // Defer off the current microtask turn so slot acquisition and tool dispatch stay off I/O.
    setImmediate(() => {
      void drain();
    });
  };

  const drain = async () => {
    try {
      while (hasPending) {
        const snapshot = pending!;
        pending = undefined;
        hasPending = false;
        if (snapshot.length === 0 && !dirtyOnDisk) {
          hasEnqueuedNonEmpty = false;
          continue;
        }
        if (priorEntries === undefined) {
          try {
            priorEntries = await persistence.load();
          } catch (error) {
            onError("load", error);
            continue;
          }
        }
        if (snapshot.length > 0) dirtyOnDisk = true;
        try {
          await persistence.save(mergeWithPriorEntries(priorEntries, snapshot));
          if (snapshot.length === 0) {
            dirtyOnDisk = false;
            hasEnqueuedNonEmpty = false;
          }
        } catch (error) {
          onError("save", error);
        }
      }
    } finally {
      running = false;
      if (hasPending) scheduleDrain();
      else for (const resolve of idleWaiters.splice(0)) resolve();
    }
  };

  return {
    enqueue: (entries) => {
      if (entries.length === 0 && !hasEnqueuedNonEmpty) return;
      if (entries.length > 0) hasEnqueuedNonEmpty = true;
      pending = entries;
      hasPending = true;
      if (!running) scheduleDrain();
    },
    flush: () =>
      !running && !hasPending
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            idleWaiters.push(resolve);
          }),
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

  return {
    load: async () => {
      let stat: NodeFS.Stats;
      let raw: string;
      try {
        stat = await NodeFSP.lstat(stateFilePath);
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
      const seenProjects = new Set<string>();
      for (const entry of entries) {
        if (!isValidPersistedEntry(entry)) throw corrupt("invalid_entry");
        if (seenThreads.has(entry.threadId) || seenProjects.has(entry.binding.remoteProject)) {
          throw corrupt("duplicate_entry");
        }
        seenThreads.add(entry.threadId);
        seenProjects.add(entry.binding.remoteProject);
      }
      return entries;
    },
    save: async (entries) => {
      if (entries.length === 0) {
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
        await NodeFSP.rename(tempPath, stateFilePath);
      } catch (error) {
        await handle?.close().catch(() => undefined);
        await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
      }
    },
  };
}
