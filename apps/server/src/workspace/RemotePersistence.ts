// @effect-diagnostics nodeBuiltinImport:off -- Synchronous atomic state persistence and symlink-safe lstat validation for RemoteRoutes.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { remoteWorkspaceStateFile } from "../auth/serverInternalPaths.ts";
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

const persistedBindingSchema = Schema.Struct({
  workspaceKind: Schema.Literal("remote"),
  backend: Schema.Literal("mcp"),
  mcpEndpoint: Schema.Literal("http://127.0.0.1:18480/mcp"),
  remoteProject: Schema.String,
  runnerId: Schema.String,
  access: Schema.Literals(["write", "read-only"]),
});

const persistedUnsettledWorkspaceSchema = Schema.Struct({
  threadId: ThreadId,
  binding: persistedBindingSchema,
  projectId: Schema.optional(ProjectId),
  cwd: Schema.optional(Schema.String),
  ownerRunId: Schema.optional(RunId),
  activeJobIds: Schema.Array(Schema.String),
  ownedJobIds: Schema.optional(Schema.Array(Schema.String)),
  contradictedJobIds: Schema.optional(Schema.Array(Schema.String)),
  uncertainExecute: Schema.Boolean,
  uncertainMutation: Schema.optional(Schema.Boolean),
  uncertainMutationRemainingMs: Schema.optional(Schema.Number),
  unconfirmedStop: Schema.Boolean,
});

export type PersistedUnsettledRemoteWorkspace = typeof persistedUnsettledWorkspaceSchema.Type;

const persistedRemoteRoutesFileSchema = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Array(persistedUnsettledWorkspaceSchema),
});

const persistedFileJsonSchema = Schema.fromJsonString(persistedRemoteRoutesFileSchema);
const decodePersistedFile = Schema.decodeUnknownSync(persistedFileJsonSchema);
const encodePersistedFile = Schema.encodeSync(persistedFileJsonSchema);

export interface RemoteRoutesPersistence {
  readonly load: () => ReadonlyArray<PersistedUnsettledRemoteWorkspace>;
  readonly save: (entries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>) => void;
}

export type PersistedRemoteWorkspaceConnector = (
  entry: PersistedUnsettledRemoteWorkspace,
) => Promise<RemoteWorkspaceProxy>;

export interface RemoteRoutesOptions {
  readonly persistence?: RemoteRoutesPersistence | undefined;
  readonly connectPersisted?: PersistedRemoteWorkspaceConnector | undefined;
}

function isSafeSegment(value: string): boolean {
  return SAFE_SEGMENT.test(value) && !value.includes("..");
}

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

function isValidPlaceholderPath(cwd: string | undefined, projectId: string): boolean {
  if (
    typeof cwd !== "string" ||
    !SAFE_PROJECT_ID.test(projectId) ||
    !cwd.startsWith("/") ||
    cwd.includes("\0") ||
    cwd.includes("\\")
  ) {
    return false;
  }
  const segments = cwd.split("/");
  if (segments.length < 3) return false;
  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i];
    if (!segment || segment === "." || segment === "..") return false;
  }
  return segments.at(-2) === ".zxcz-remote" && segments.at(-1) === projectId;
}

function isValidPersistedJobId(jobId: string): boolean {
  return SAFE_JOB_ID.test(jobId) && !/__WS_/i.test(jobId) && !jobId.includes("\u27e6");
}

function validatePersistedEntry(entry: PersistedUnsettledRemoteWorkspace): void {
  if (!isValidPersistedBinding(entry.binding)) {
    throw new Error("Invalid persisted remote workspace binding.");
  }
  for (const jobId of entry.activeJobIds) {
    if (!isValidPersistedJobId(jobId)) {
      throw new Error("Invalid persisted remote active job id.");
    }
  }
  for (const jobId of entry.ownedJobIds ?? []) {
    if (!isValidPersistedJobId(jobId)) {
      throw new Error("Invalid persisted remote owned job id.");
    }
  }
  for (const jobId of entry.contradictedJobIds ?? []) {
    if (!isValidPersistedJobId(jobId)) {
      throw new Error("Invalid persisted remote contradicted job id.");
    }
  }
  if (
    entry.uncertainMutationRemainingMs !== undefined &&
    (!Number.isFinite(entry.uncertainMutationRemainingMs) || entry.uncertainMutationRemainingMs < 0)
  ) {
    throw new Error("Invalid persisted remote mutation recovery window.");
  }
}

async function readValidatedRemoteTokenNode(
  secretsDir: string,
  cwd: string,
  projectId?: ProjectId,
): Promise<string> {
  const resolvedProjectId = projectId ?? NodePath.basename(cwd);
  if (!isValidPlaceholderPath(cwd, resolvedProjectId)) {
    throw new Error("Remote workspace placeholder path is invalid.");
  }
  const dirStat = await NodeFSP.lstat(cwd);
  const parentStat = await NodeFSP.lstat(NodePath.dirname(cwd));
  if (
    !dirStat.isDirectory() ||
    !parentStat.isDirectory() ||
    (dirStat.mode & 0o222) !== 0 ||
    (await NodeFSP.realpath(cwd)) !== cwd ||
    (await NodeFSP.readdir(cwd)).length > 0
  ) {
    throw new Error("Remote workspace placeholder directory validation failed.");
  }
  const tokenFileName = `workspace-${resolvedProjectId}.token`;
  const file = NodePath.join(secretsDir, tokenFileName);
  const tokenStat = await NodeFSP.lstat(file);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (
    !tokenStat.isFile() ||
    (tokenStat.mode & 0o077) !== 0 ||
    tokenStat.size <= 0 ||
    tokenStat.size > MAX_TOKEN_FILE_BYTES ||
    (currentUid !== undefined && tokenStat.uid !== currentUid)
  ) {
    throw new Error("Remote workspace token file validation failed.");
  }
  const [realSecretsDir, realTokenPath] = await Promise.all([
    NodeFSP.realpath(secretsDir),
    NodeFSP.realpath(file),
  ]);
  if (realTokenPath !== NodePath.join(realSecretsDir, tokenFileName)) {
    throw new Error("Remote workspace token file path escaped secrets directory.");
  }
  const token = (await NodeFSP.readFile(file, "utf8")).trim();
  if (!SAFE_TOKEN.test(token)) {
    throw new Error("Remote workspace token format is invalid.");
  }
  return token;
}

let tempWriteSeq = 0;

export function makeFileBackedRemoteRoutesOptions(input: {
  readonly stateDir: string;
  readonly secretsDir: string;
  readonly transport?: typeof fetch | undefined;
  readonly connectOptions?: ConnectWorkspaceOptions | undefined;
}): RemoteRoutesOptions {
  const stateFilePath = NodePath.join(input.stateDir, remoteWorkspaceStateFile);
  const persistence: RemoteRoutesPersistence = {
    load: () => {
      let raw: string;
      try {
        raw = NodeFS.readFileSync(stateFilePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          return [];
        }
        throw error;
      }
      const decoded = decodePersistedFile(raw);
      for (const entry of decoded.entries) {
        validatePersistedEntry(entry);
      }
      return decoded.entries;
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
          } catch {
            // Preserve the original write error.
          }
        }
        try {
          NodeFS.rmSync(tempPath, { force: true });
        } catch {
          // Best-effort cleanup of the unpublished temp file.
        }
        throw error;
      }
    },
  };

  const connectPersisted: PersistedRemoteWorkspaceConnector = async (entry) => {
    if (!entry.cwd) {
      throw new Error("Persisted remote workspace is missing its placeholder directory.");
    }
    const token = await readValidatedRemoteTokenNode(input.secretsDir, entry.cwd, entry.projectId);
    return connectWorkspace(entry.binding, token, input.transport, {
      requestTimeoutMs: DEFAULT_PERSISTED_CONNECT_TIMEOUT_MS,
      ...input.connectOptions,
    });
  };

  return { persistence, connectPersisted };
}
