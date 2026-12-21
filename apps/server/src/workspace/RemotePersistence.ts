// @effect-diagnostics nodeBuiltinImport:off -- Synchronous atomic state persistence and symlink-safe lstat validation for RemoteRoutes.
import * as NodeFS from "node:fs";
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
  readonly load: () => ReadonlyArray<PersistedUnsettledRemoteWorkspace>;
  readonly save: (entries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>) => void;
}

export interface RemoteRoutesOptions {
  readonly persistence?: RemoteRoutesPersistence | undefined;
}

const isSafeSegment = (v: string) => SAFE_SEGMENT.test(v) && !v.includes("..");
const isValidJobId = (id: string) =>
  SAFE_JOB_ID.test(id) && !/__WS_/i.test(id) && !id.includes("\u27e6");
const isValidGraceMs = (v: number | undefined) => v === undefined || (Number.isFinite(v) && v >= 0);

function isValidPersistedBinding(binding: PersistedUnsettledRemoteWorkspace["binding"]): boolean {
  if (!isSafeSegment(binding.runnerId) || binding.access !== "write") return false;
  const [kind, runner, project, ...rest] = binding.remoteProject.split(":");
  return (
    kind === "agent" &&
    runner === binding.runnerId &&
    project !== undefined &&
    isSafeSegment(project) &&
    rest.length === 0
  );
}

function isValidPlaceholderPath(cwd: string, projectId: string): boolean {
  if (!SAFE_PROJECT_ID.test(projectId) || !cwd.startsWith("/") || /[\0\\]/.test(cwd)) return false;
  const segments = cwd.split("/");
  return (
    segments.length >= 3 &&
    segments.slice(1).every((s) => s.length > 0 && s !== "." && s !== "..") &&
    segments.at(-2) === ".zxcz-remote" &&
    segments.at(-1) === projectId
  );
}

function isValidPersistedEntry(entry: PersistedUnsettledRemoteWorkspace): boolean {
  if (!isValidPersistedBinding(entry.binding)) return false;
  if (entry.projectId !== undefined && !SAFE_PROJECT_ID.test(entry.projectId)) return false;
  if (
    entry.cwd !== undefined &&
    !isValidPlaceholderPath(entry.cwd, entry.projectId ?? NodePath.basename(entry.cwd))
  ) {
    return false;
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
    load: () => {
      let stat: NodeFS.Stats;
      try {
        stat = NodeFS.lstatSync(stateFilePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
        throw corrupt("read_failed", error);
      }
      if (!stat.isFile()) throw corrupt("invalid_file_type");
      let raw: string;
      try {
        raw = NodeFS.readFileSync(stateFilePath, "utf8");
      } catch (error) {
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
    save: (entries) => {
      if (entries.length === 0) {
        NodeFS.rmSync(stateFilePath, { force: true });
        return;
      }
      NodeFS.mkdirSync(input.stateDir, { recursive: true });
      const payload = encodePersistedFile({ version: 1, entries });
      const tempPath = `${stateFilePath}.${process.pid}.${++tempWriteSeq}.tmp`;
      let fd: number | undefined;
      try {
        fd = NodeFS.openSync(tempPath, "wx", 0o600);
        NodeFS.writeFileSync(fd, payload, "utf8");
        NodeFS.fsyncSync(fd);
        NodeFS.closeSync(fd);
        fd = undefined;
        NodeFS.renameSync(tempPath, stateFilePath);
      } catch (error) {
        if (fd !== undefined) {
          try {
            NodeFS.closeSync(fd);
          } catch {}
        }
        try {
          NodeFS.rmSync(tempPath, { force: true });
        } catch {}
        throw error;
      }
    },
  };
}
