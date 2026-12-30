// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous SHA-256 for durable cross-project delegate target digest.
import * as NodeCrypto from "node:crypto";
import {
  DEFAULT_ENVIRONMENT_PROFILE,
  EnvironmentProfileId,
  isProviderDriverKind,
  normalizeRepositoryIdentity,
  ProviderDriverKind,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { isNetworkPath, isUncPath } from "@t3tools/shared/path";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerConfig } from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  DISABLED_REMOTE_DIAG_SINK,
  RemoteDiagnostics,
  type RemoteDiagErrorKind,
  type RemoteDiagLeaseHolderKind,
  type RemoteDiagSink,
} from "./RemoteDiagnostics.ts";
import { type RemotePendingWorkState, type RemoteStopResult } from "./RemoteJobBridge.ts";
import {
  createRemoteRoutesPersistenceWriter,
  defaultLogPersistenceError,
  RemoteWorkspaceStateCorruptError,
  type PersistedRemoteWorkspaceConnector,
  type PersistedUnsettledRemoteWorkspace,
  type RemoteRoutesOptions,
  type RemoteRoutesPersistence,
  type RemoteRoutesPersistenceWriter,
} from "./RemotePersistence.ts";
import { connectWorkspace, type RemoteWorkspaceProxy } from "./RemotePolicy.ts";

export const unavailable = () => ({ _tag: "RemoteWorkspaceUnavailable" as const });

const SAFE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TOKEN = /^[\x21-\x7e]{1,2048}$/;
const MAX_TOKEN_FILE_BYTES = 4096;
const MAX_ALLOWED_DELEGATE_PROJECTS = 64;

const LOOPBACK_MCP_ENDPOINT_PATTERN =
  /^http:\/\/127\.0\.0\.1:(?:[1-9]\d{0,3}|[1-5]\d{4}|6(?:[0-4]\d{3}|5(?:[0-4]\d{2}|5(?:[0-2]\d|3[0-5]))))\/mcp$/;

const bindingSchema = Schema.Struct({
  workspaceKind: Schema.Literal("remote"),
  backend: Schema.Literal("mcp"),
  mcpEndpoint: Schema.String.check(Schema.isPattern(LOOPBACK_MCP_ENDPOINT_PATTERN)),
  remoteProject: Schema.String,
  runnerId: Schema.String,
  access: Schema.Literals(["write", "read-only"]),
  allowedDelegateProjects: Schema.optional(Schema.Array(Schema.String)),
  /** Optional explicit profile binding (e.g. "work" | "personal"); absent inherits Hub global profile. */
  profileId: Schema.optional(EnvironmentProfileId),
  /** Optional repository fingerprint (normalized to `host/owner/repo`) for repo-scoped roaming. */
  repositoryIdentity: Schema.optional(Schema.String),
  /** Optional provider drivers blocked from accessing or running against this project. */
  disallowedProviders: Schema.optional(Schema.Array(ProviderDriverKind)),
});
export type RemoteBinding = typeof bindingSchema.Type;

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      projects: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

function isSafeSegment(value: string): boolean {
  return SAFE_SEGMENT.test(value) && !value.includes("..");
}

export function isRemotePlaceholderPath(cwd: string | null | undefined): boolean {
  return typeof cwd === "string" && cwd.split(/[\\/]/).includes(".zxcz-remote");
}

const MAX_REMOTE_SUB_REPO_PATH_BYTES = 256;
const MAX_REMOTE_SUB_REPO_DEPTH = 8;

export function validateRemoteSubRepoPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (
    trimmed.length === 0 ||
    Buffer.byteLength(trimmed, "utf8") > MAX_REMOTE_SUB_REPO_PATH_BYTES ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split("/");
  if (segments.length === 0 || segments.length > MAX_REMOTE_SUB_REPO_DEPTH) return null;
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.toLowerCase() === ".git"
    ) {
      return null;
    }
  }
  return segments.join("/");
}

function splitPlaceholderSubRepoPath(
  rawInput: string,
  normalizedCwd: string,
  projectId: string,
  sep: string,
): { readonly placeholderRoot: string; readonly subRepo: string } | null {
  if (
    !SAFE_PROJECT_ID.test(projectId) ||
    !normalizedCwd.startsWith("/") ||
    normalizedCwd.includes("\0") ||
    normalizedCwd.includes("\\") ||
    rawInput.includes("\0") ||
    (sep !== "\\" && rawInput.includes("\\"))
  ) {
    return null;
  }
  // Inspect raw input segments before path.resolve collapses `..` or `.` across project boundaries.
  const rawSegments = rawInput.split(sep === "\\" ? /[\\/]/ : "/");
  for (const segment of rawSegments) {
    if (segment === "." || segment === ".." || segment.toLowerCase() === ".git") {
      return null;
    }
  }
  const segments = normalizedCwd.split("/");
  let markerIdx = -1;
  for (let i = 1; i < segments.length - 2; i++) {
    if (segments[i] === ".zxcz-remote" && segments[i + 1] === projectId) {
      markerIdx = i;
    }
  }
  if (markerIdx === -1) return null;
  const placeholderRoot = segments.slice(0, markerIdx + 2).join("/");
  if (!isValidPlaceholderPath(placeholderRoot, projectId)) return null;
  const subRepo = validateRemoteSubRepoPath(segments.slice(markerIdx + 2).join("/"));
  if (!subRepo) return null;
  return { placeholderRoot, subRepo };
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

export function isRemoteProjectOrPlaceholder(
  projects: Readonly<Record<string, unknown>>,
  projectId: ProjectId,
  cwd: string | null | undefined,
  worktreePath?: string | null | undefined,
): boolean {
  return (
    Object.hasOwn(projects, projectId) ||
    isRemotePlaceholderPath(cwd) ||
    isRemotePlaceholderPath(worktreePath)
  );
}

export function normalizedBinding(value: unknown): RemoteBinding | undefined {
  if (!Schema.is(bindingSchema)(value) || !isSafeSegment(value.runnerId)) return undefined;
  const [kind, runner, project, ...rest] = value.remoteProject.split(":");
  if (
    kind !== "agent" ||
    runner !== value.runnerId ||
    project === undefined ||
    !isSafeSegment(project) ||
    rest.length !== 0
  ) {
    return undefined;
  }
  if (value.allowedDelegateProjects !== undefined) {
    if (
      value.allowedDelegateProjects.length > MAX_ALLOWED_DELEGATE_PROJECTS ||
      !value.allowedDelegateProjects.every((id) => SAFE_PROJECT_ID.test(id))
    ) {
      return undefined;
    }
  }
  if (value.repositoryIdentity !== undefined) {
    const normalizedRepo = normalizeRepositoryIdentity(value.repositoryIdentity);
    if (normalizedRepo === undefined) return undefined;
    return {
      ...value,
      repositoryIdentity: normalizedRepo,
    };
  }
  return value;
}

export function resolveBindingProfileId(
  binding: Pick<RemoteBinding, "profileId"> | undefined,
  fallbackProfile?: EnvironmentProfileId,
): EnvironmentProfileId {
  return binding?.profileId ?? fallbackProfile ?? DEFAULT_ENVIRONMENT_PROFILE;
}

export function resolveBindingRepositoryIdentity(
  binding: Pick<RemoteBinding, "repositoryIdentity"> | undefined,
  fallbackRepositoryIdentity?: string | null,
): string | undefined {
  return (
    normalizeRepositoryIdentity(binding?.repositoryIdentity) ??
    normalizeRepositoryIdentity(fallbackRepositoryIdentity)
  );
}

/**
 * Extracts disallowed provider drivers declared on a project's remote binding entry.
 * Reads normalized bindings first, and falls back to raw array entries so a malformed
 * sibling field cannot silently weaken provider isolation.
 */
export function extractBindingDisallowedProviders(
  projects: Readonly<Record<string, unknown>> | undefined,
  projectId: ProjectId | null | undefined,
): ReadonlyArray<ProviderDriverKind> {
  if (projects === undefined || projectId === null || projectId === undefined) return [];
  if (!Object.hasOwn(projects, projectId)) return [];
  const rawEntry = projects[projectId];
  const binding = normalizedBinding(rawEntry);
  if (binding?.disallowedProviders !== undefined) {
    return binding.disallowedProviders;
  }
  if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    return [];
  }
  const rawList = (rawEntry as { readonly disallowedProviders?: unknown }).disallowedProviders;
  if (!Array.isArray(rawList)) return [];
  const result: Array<ProviderDriverKind> = [];
  for (const item of rawList) {
    if (typeof item === "string" && isProviderDriverKind(item)) {
      result.push(ProviderDriverKind.make(item));
    }
  }
  return result;
}

export function delegateTargetDigest(
  binding: Pick<RemoteBinding, "runnerId" | "mcpEndpoint" | "remoteProject">,
): string {
  return NodeCrypto.createHash("sha256")
    .update(`${binding.runnerId}\0${binding.mcpEndpoint}\0${binding.remoteProject}`)
    .digest("hex");
}

export function isAllowedDelegateProject(
  projects: Readonly<Record<string, unknown>>,
  parentProjectId: ProjectId,
  targetProjectId: ProjectId,
  activeParentBinding?: RemoteBinding | undefined,
): boolean {
  if (parentProjectId === targetProjectId) return false;
  const parentBinding = normalizedBinding(projects[parentProjectId]);
  if (
    !parentBinding?.allowedDelegateProjects ||
    !parentBinding.allowedDelegateProjects.includes(targetProjectId)
  ) {
    return false;
  }
  if (
    activeParentBinding !== undefined &&
    (activeParentBinding.runnerId !== parentBinding.runnerId ||
      activeParentBinding.mcpEndpoint !== parentBinding.mcpEndpoint ||
      activeParentBinding.remoteProject !== parentBinding.remoteProject)
  ) {
    return false;
  }
  const targetBinding = normalizedBinding(projects[targetProjectId]);
  if (!targetBinding) return false;
  const effectiveParent = activeParentBinding ?? parentBinding;
  return (
    targetBinding.runnerId === effectiveParent.runnerId &&
    targetBinding.mcpEndpoint === effectiveParent.mcpEndpoint &&
    targetBinding.remoteProject !== effectiveParent.remoteProject
  );
}

export const loadBindings = Effect.fn("RemoteBinding.load")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  if (typeof stateDir !== "string") return {} as Record<string, unknown>;
  const file = path.join(stateDir, remoteWorkspaceBindingFile);
  const raw = yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      (e) => e.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  return raw === undefined
    ? ({} as Record<string, unknown>)
    : ((yield* decode(raw)).projects ?? {});
});

export const DEFAULT_WRITE_LOCK_QUEUE_LIMIT = 4;
const MAX_WRITE_LOCK_QUEUE_LIMIT = 16;
const DEFAULT_WRITE_LOCK_WAIT_TIMEOUT_MS = 30_000;

export type RemoteWorktreeIsolation = "shared" | "remote_worktree";

export const REMOTE_MANAGED_WORKTREES_UNSUPPORTED_MESSAGE =
  "Remote managed worktrees are not supported by this remote runner (missing experimental.zxcz.managed_worktrees capability).";
export const REMOTE_WRITE_LOCK_QUEUE_FULL_MESSAGE =
  "Remote workspace write lock wait queue is full.";
export const REMOTE_WRITE_LOCK_TIMEOUT_MESSAGE =
  "Timed out waiting for the remote workspace write lock.";
export const REMOTE_WRITE_LOCK_CANCELLED_MESSAGE =
  "Cancelled while waiting for the remote workspace write lock.";

export function supportsManagedRemoteWorktrees(
  capabilities: { readonly managedWorktrees?: boolean | undefined } | undefined,
): boolean {
  return capabilities?.managedWorktrees === true;
}

function validateRemoteWorktreeId(value: string): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return isSafeSegment(trimmed) ? trimmed : null;
}

function validateRemoteWorktreeProjectId(value: string, runnerId: string): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const [kind, runner, project, ...rest] = trimmed.split(":");
  if (
    kind !== "agent" ||
    runner !== runnerId ||
    project === undefined ||
    !isSafeSegment(project) ||
    rest.length > 0
  ) {
    return null;
  }
  return trimmed;
}

function resolveWriterLockKey(
  remoteProject: string,
  worktreeProjectId?: string | undefined,
  worktreeId?: string | undefined,
): string {
  if (worktreeProjectId !== undefined) return worktreeProjectId;
  return worktreeId !== undefined ? `${remoteProject}#worktree:${worktreeId}` : remoteProject;
}

export interface SelectBindingOptions {
  readonly delegated?: boolean | undefined;
  readonly parentMissing?: boolean | undefined;
  readonly allowChildWriteHandoff?: boolean | undefined;
  readonly allowCrossProjectDelegate?: boolean | undefined;
  readonly activeParentBinding?: RemoteBinding | undefined;
  readonly expectedDelegateTargetDigest?: string | undefined;
  readonly requireRemote?: boolean | undefined;
  readonly isolation?: RemoteWorktreeIsolation | undefined;
  readonly managedWorktreesSupported?: boolean | undefined;
}

export function selectBinding(
  projects: Readonly<Record<string, unknown>>,
  projectId: ProjectId,
  parentId: ProjectId | null,
  cwd: string | undefined,
  worktree: boolean,
  options?: SelectBindingOptions,
) {
  const binding = normalizedBinding(projects[projectId]);
  const requireRemote = options?.requireRemote === true;
  const projectRemote =
    requireRemote ||
    binding !== undefined ||
    Object.hasOwn(projects, projectId) ||
    isRemotePlaceholderPath(cwd);
  if (options?.parentMissing && projectRemote) {
    throw new Error("Missing remote parent");
  }
  const isCrossHubDelegated = options?.delegated === true;
  const isAllowedCrossProject =
    parentId !== null &&
    parentId !== projectId &&
    !isCrossHubDelegated &&
    options?.allowCrossProjectDelegate === true &&
    options?.expectedDelegateTargetDigest !== undefined &&
    isAllowedDelegateProject(projects, parentId, projectId, options?.activeParentBinding);
  if (
    parentId !== null &&
    parentId !== projectId &&
    (projectRemote || Object.hasOwn(projects, parentId)) &&
    !isAllowedCrossProject
  ) {
    throw new Error("Remote target mismatch");
  }
  if (!binding) {
    if (projectRemote) throw new Error("Missing remote binding");
    return undefined;
  }
  if (
    options?.expectedDelegateTargetDigest !== undefined &&
    delegateTargetDigest(binding) !== options.expectedDelegateTargetDigest
  ) {
    throw new Error("Remote target binding changed since delegation");
  }
  const isChild = parentId !== null || isCrossHubDelegated;
  const wantsRemoteWorktree = options?.isolation === "remote_worktree";
  if (wantsRemoteWorktree && options?.managedWorktreesSupported !== true) {
    throw new Error(REMOTE_MANAGED_WORKTREES_UNSUPPORTED_MESSAGE);
  }
  if ((worktree && !wantsRemoteWorktree) || !isValidPlaceholderPath(cwd, projectId)) {
    throw new Error("Invalid placeholder");
  }
  const canKeepWrite =
    !isCrossHubDelegated &&
    (!isChild ||
      (options?.allowChildWriteHandoff === true && parentId === projectId) ||
      (wantsRemoteWorktree &&
        options?.managedWorktreesSupported === true &&
        parentId === projectId) ||
      isAllowedCrossProject);
  return canKeepWrite ? binding : { ...binding, access: "read-only" as const };
}

type Proxy = RemoteWorkspaceProxy;
interface RouteEntry {
  readonly binding: RemoteBinding;
  readonly lockKey: string;
  readonly worktreeId: string | undefined;
  readonly worktreeProjectId: string | undefined;
  readonly worktreeRemotePath: string | undefined;
  readonly projectId: ProjectId | undefined;
  readonly cwd: string | undefined;
  readonly proxy: Proxy | undefined;
  persistedState:
    | { readonly record: PersistedUnsettledRemoteWorkspace; readonly capturedAtMs: number }
    | undefined;
  readonly lease: symbol;
  readonly ownerRunId: RunId | undefined;
  released: boolean;
  fenced: boolean;
  rollbackPinCount: number;
  capturePinCount: number;
  capturePinTimer: ReturnType<typeof setTimeout> | undefined;
  pendingWorktreeCleanup: boolean;
  stopping: Promise<RemoteStopResult> | undefined;
  reconciling: Promise<RemoteStopResult> | undefined;
  unconfirmedStop: boolean;
  needsReconcile: boolean;
  unsubscribeStateChange: (() => void) | undefined;
  handedOffTo: { readonly childThreadId: ThreadId; readonly childLease: symbol } | undefined;
  readonly borrowedFromParent:
    | {
        readonly parentThreadId: ThreadId;
        readonly parentLease: symbol;
        handedOffAtMs: number;
      }
    | undefined;
}

export interface RemoteBindMetadata {
  readonly projectId?: ProjectId | undefined;
  readonly cwd?: string | undefined;
  readonly parentThreadId?: ThreadId | undefined;
  readonly isolation?: RemoteWorktreeIsolation | undefined;
  readonly managedWorktreesSupported?: boolean | undefined;
  /** Runner-registered managed worktree project id (`agent:<runnerId>:<id>`). */
  readonly worktreeProjectId?: string | undefined;
  /** Runner-returned remote filesystem path for the managed worktree. */
  readonly worktreeRemotePath?: string | undefined;
  readonly worktreeId?: string | undefined;
  readonly onWorktreeCleanup?: ((worktreeProjectOrId: string) => void | Promise<void>) | undefined;
}

export interface RemoteWriteLockQueueOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface WriteLockWaiter {
  readonly reservationToken: symbol;
  readonly lockKey: string;
  readonly thread: ThreadId;
  settled: boolean;
  readonly wake: () => void;
  readonly cancel: (error: Error) => void;
}

const CORRUPTED_STATE_LOCK_ERROR =
  "Persisted remote workspace state is corrupted or unreadable; cannot grant writer lock.";
const LOADING_STATE_LOCK_ERROR =
  "Persisted remote workspace state is still loading; cannot grant writer lock.";
const UNSETTLED_LOCK_ERROR =
  "Remote workspace has unsettled remote work that must be reconciled before granting a writer lock.";

const unconfirmedResult = (detail: string): RemoteStopResult => ({
  attempted: true,
  confirmed: false,
  stoppedJobIds: [],
  detail,
});

function persistedToPendingState(
  p: PersistedUnsettledRemoteWorkspace,
  elapsedMs = 0,
): RemotePendingWorkState {
  const hasSpecific =
    p.activeJobIds.length > 0 ||
    (p.contradictedJobIds?.length ?? 0) > 0 ||
    (p.pendingExecutions?.length ?? 0) > 0 ||
    p.uncertainMutation === true ||
    p.hasInFlightMutation === true;
  const uncertainExecute = p.uncertainExecute || !hasSpecific;
  const sub = (v: number | undefined) => (v === undefined ? undefined : Math.max(0, v - elapsedMs));
  const execGrace = sub(p.uncertainExecuteGraceRemainingMs);
  const mutGrace = sub(p.uncertainMutationGraceRemainingMs);
  return {
    activeJobIds: [...p.activeJobIds],
    ownedJobIds: p.ownedJobIds ? [...p.ownedJobIds] : undefined,
    confirmedProjectJobIds: p.confirmedProjectJobIds ? [...p.confirmedProjectJobIds] : undefined,
    contradictedJobIds: p.contradictedJobIds ? [...p.contradictedJobIds] : undefined,
    ...(p.pendingExecutions?.length
      ? { pendingExecutions: p.pendingExecutions.map((item) => ({ ...item })) }
      : {}),
    uncertainExecute,
    hasInFlightExecute: p.hasInFlightExecute,
    uncertainExecuteGraceRemainingMs: execGrace,
    uncertainExecuteDeadlineMs:
      execGrace === undefined && uncertainExecute && !p.hasInFlightExecute ? 0 : undefined,
    uncertainMutation: p.uncertainMutation || p.hasInFlightMutation || undefined,
    hasInFlightMutation: p.hasInFlightMutation,
    uncertainMutationGraceRemainingMs:
      mutGrace ?? (p.uncertainMutation && !p.hasInFlightMutation ? 0 : undefined),
  };
}

interface RemoteReconcileSummary {
  readonly reconciled: number;
  readonly confirmed: number;
  readonly unconfirmed: number;
  readonly corrupt?: boolean | undefined;
}

const NOOP_STOP_RESULT: RemoteStopResult = {
  attempted: false,
  confirmed: true,
  stoppedJobIds: [],
};

const UNCONFIRMED_STOP_RESULT: RemoteStopResult = {
  attempted: true,
  confirmed: false,
  stoppedJobIds: [],
  detail: "Remote runner did not confirm that running jobs stopped.",
};

export function awaitRemoteStopEffect(
  stopPromise: Promise<RemoteStopResult>,
): Effect.Effect<RemoteStopResult> {
  return Effect.tryPromise({
    try: () => stopPromise,
    catch: () => UNCONFIRMED_STOP_RESULT,
  }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));
}

export interface RemoteOwnedStopResult extends RemoteStopResult {
  readonly matchedOwner: boolean;
}

export function prepareRemoteStopEffect(
  routes: RemoteRoutes,
  thread: ThreadId,
): Effect.Effect<RemoteStopResult> {
  return Effect.tryPromise({
    try: () => routes.prepareStop(thread),
    catch: () => UNCONFIRMED_STOP_RESULT,
  }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));
}

const tryRemoteStop = (fn: () => Promise<RemoteStopResult>) =>
  Effect.tryPromise({ try: fn, catch: () => UNCONFIRMED_STOP_RESULT }).pipe(
    Effect.catch((fallback) => Effect.succeed(fallback)),
  );

export const reconcileRemoteThreadEffect = (routes: RemoteRoutes, thread: ThreadId) =>
  tryRemoteStop(() => routes.reconcileThread(thread));

export const reconcileRemoteProjectEffect = (routes: RemoteRoutes, remoteProject: string) =>
  tryRemoteStop(() => routes.reconcileProject(remoteProject));

export const reconcilePersistedRemoteWorkspacesEffect = (routes: RemoteRoutes) =>
  Effect.tryPromise({
    try: () => routes.reconcilePersisted(),
    catch: (): RemoteReconcileSummary => ({ reconciled: 0, confirmed: 0, unconfirmed: 0 }),
  }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));

export function prepareRemoteStopIfOwnedEffect(
  routes: RemoteRoutes,
  thread: ThreadId,
  predicate: (ownerRunId: RunId | undefined) => boolean,
): Effect.Effect<RemoteOwnedStopResult> {
  return Effect.tryPromise({
    try: () => routes.prepareStopIfOwned(thread, predicate),
    catch: () => ({ ...UNCONFIRMED_STOP_RESULT, matchedOwner: true }),
  }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));
}

export function prepareIdleRemoteStopEffect(
  routes: RemoteRoutes,
  thread: ThreadId,
  expectedRunId?: RunId,
): Effect.Effect<RemoteStopResult | undefined> {
  return Effect.suspend(() => {
    const stopPromise = routes.prepareIdleStop(thread, expectedRunId);
    return stopPromise === undefined ? Effect.undefined : awaitRemoteStopEffect(stopPromise);
  });
}

const DEFAULT_MAX_CONFIRMED_STOPS = 256;

export class RemoteRoutes {
  private readonly routes = new Map<ThreadId, RouteEntry>();
  private readonly knownRemoteThreads = new Set<ThreadId>();
  private readonly pendingStopEntries = new Map<ThreadId, RouteEntry>();
  private readonly confirmedStops = new Map<ThreadId, { readonly ownerRunId: RunId | undefined }>();
  private readonly writers = new Map<
    string,
    { readonly lease: symbol; readonly threadId: ThreadId }
  >();
  private readonly writeLockQueues = new Map<string, Array<WriteLockWaiter>>();
  private readonly reservedWaiters = new Map<string, WriteLockWaiter>();
  private readonly cleaningWorktrees = new Set<string>();
  private readonly worktreeCleanups = new Map<
    string,
    {
      readonly targetId: string;
      readonly cleanup: (worktreeProjectOrId: string) => void | Promise<void>;
    }
  >();
  private readonly maxConfirmedStops: number;
  private readonly maxWriteLockQueueSize: number;
  private readonly diag: RemoteDiagSink;
  private readonly persistenceWriter: RemoteRoutesPersistenceWriter | undefined;
  private readonly connectPersisted: PersistedRemoteWorkspaceConnector | undefined;
  private readonly onPersistenceError:
    | ((operation: "load" | "save", error: unknown) => void)
    | undefined;
  private readonly onManagedWorktreeCleanup:
    | ((entry: PersistedUnsettledRemoteWorkspace) => void | Promise<void>)
    | undefined;
  private loadState: "loaded" | "loading" | "corrupt" = "loaded";
  private loadPromise: Promise<void> | undefined;
  private checkpointCaptureServiceActive = false;

  constructor(options?: RemoteRoutesOptions) {
    const rawMaxConfirmed = options?.maxConfirmedStops;
    this.maxConfirmedStops = Math.max(
      1,
      Math.floor(
        rawMaxConfirmed !== undefined && Number.isFinite(rawMaxConfirmed)
          ? rawMaxConfirmed
          : DEFAULT_MAX_CONFIRMED_STOPS,
      ),
    );
    const rawMaxQueue = options?.maxWriteLockQueueSize;
    this.maxWriteLockQueueSize = Math.max(
      0,
      Math.min(
        MAX_WRITE_LOCK_QUEUE_LIMIT,
        Math.floor(
          rawMaxQueue !== undefined && Number.isFinite(rawMaxQueue)
            ? rawMaxQueue
            : DEFAULT_WRITE_LOCK_QUEUE_LIMIT,
        ),
      ),
    );
    this.diag = options?.diag ?? DISABLED_REMOTE_DIAG_SINK;
    this.connectPersisted = options?.connectPersisted;
    this.onPersistenceError = options?.onPersistenceError;
    this.onManagedWorktreeCleanup = options?.onManagedWorktreeCleanup;
    if (options?.persistence) {
      this.persistenceWriter = createRemoteRoutesPersistenceWriter(
        options.persistence,
        options.onPersistenceError,
      );
      this.loadState = "loading";
      this.loadPromise = this.performStartupLoad(options.persistence);
    }
  }

  private recordConfirmedStop(thread: ThreadId, ownerRunId: RunId | undefined): void {
    this.confirmedStops.delete(thread);
    this.confirmedStops.set(thread, { ownerRunId });
    while (this.confirmedStops.size > this.maxConfirmedStops) {
      const oldest = this.confirmedStops.keys().next().value;
      if (oldest === undefined) break;
      this.confirmedStops.delete(oldest);
    }
  }

  get activeRouteCount(): number {
    return this.routes.size;
  }

  loadPersistedState(): Promise<void> {
    return this.loadPromise ?? Promise.resolve();
  }

  private rejectAllWriteWaiters(error: Error): void {
    for (const queue of this.writeLockQueues.values()) {
      while (queue.length > 0) {
        queue[0]!.cancel(error);
      }
    }
    this.writeLockQueues.clear();
    this.reservedWaiters.clear();
  }

  private markCorrupt(error: unknown): void {
    this.loadState = "corrupt";
    this.rejectAllWriteWaiters(new Error(CORRUPTED_STATE_LOCK_ERROR));
    this.persistenceWriter?.close();
    (this.onPersistenceError ?? defaultLogPersistenceError)("load", error);
  }

  private async performStartupLoad(persistence: RemoteRoutesPersistence): Promise<void> {
    let entries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>;
    try {
      entries = await persistence.load();
    } catch (error) {
      return this.markCorrupt(error);
    }
    const seenThreads = new Set<ThreadId>();
    const seenLockKeys = new Set<string>();
    const now = performance.now();
    for (const p of entries) {
      const binding = normalizedBinding(p.binding);
      const validWorktreeId =
        p.worktreeId === undefined ? undefined : (validateRemoteWorktreeId(p.worktreeId) ?? null);
      const validWorktreeProjectId =
        p.worktreeProjectId === undefined
          ? undefined
          : binding
            ? (validateRemoteWorktreeProjectId(p.worktreeProjectId, binding.runnerId) ?? null)
            : null;
      const lockKey =
        binding && validWorktreeId !== null && validWorktreeProjectId !== null
          ? resolveWriterLockKey(binding.remoteProject, validWorktreeProjectId, validWorktreeId)
          : undefined;
      const dup =
        seenThreads.has(p.threadId) || (lockKey !== undefined && seenLockKeys.has(lockKey));
      if (
        !binding ||
        binding.access !== "write" ||
        validWorktreeId === null ||
        validWorktreeProjectId === null ||
        lockKey === undefined ||
        dup
      ) {
        this.routes.clear();
        this.knownRemoteThreads.clear();
        this.pendingStopEntries.clear();
        this.writers.clear();
        this.worktreeCleanups.clear();
        return this.markCorrupt(
          new RemoteWorkspaceStateCorruptError({
            path: "remote-workspace-state.json",
            reason: dup ? "duplicate_entry" : "invalid_entry",
          }),
        );
      }
      seenThreads.add(p.threadId);
      seenLockKeys.add(lockKey);
      const lease = Symbol("remote-route-lease");
      const entry: RouteEntry = {
        binding,
        lockKey,
        worktreeId: validWorktreeId,
        worktreeProjectId: validWorktreeProjectId,
        worktreeRemotePath: p.worktreeRemotePath,
        projectId: p.projectId,
        cwd: p.cwd,
        proxy: undefined,
        persistedState: { record: p, capturedAtMs: now },
        lease,
        ownerRunId: p.ownerRunId,
        released: true,
        fenced: true,
        rollbackPinCount: 0,
        capturePinCount: 0,
        capturePinTimer: undefined,
        pendingWorktreeCleanup: p.pendingWorktreeCleanup === true,
        stopping: undefined,
        reconciling: undefined,
        unconfirmedStop: p.unconfirmedStop,
        needsReconcile: true,
        unsubscribeStateChange: undefined,
        handedOffTo: undefined,
        borrowedFromParent: undefined,
      };
      if (
        (validWorktreeProjectId !== undefined || validWorktreeId !== undefined) &&
        this.onManagedWorktreeCleanup !== undefined
      ) {
        const cleanupFn = this.onManagedWorktreeCleanup;
        this.worktreeCleanups.set(lockKey, {
          targetId: validWorktreeProjectId ?? validWorktreeId!,
          cleanup: () => cleanupFn(p),
        });
      }
      this.knownRemoteThreads.add(p.threadId);
      this.pendingStopEntries.set(p.threadId, entry);
      this.writers.set(lockKey, { lease, threadId: p.threadId });
    }
    this.persistenceWriter?.seedLoaded(entries);
    this.loadState = "loaded";
  }

  async flushPersistence(): Promise<void> {
    await this.loadPromise;
    await this.persistenceWriter?.flush();
  }

  closePersistence(): void {
    this.persistenceWriter?.close();
  }

  private entryHasPendingWork(entry: RouteEntry): boolean {
    if (entry.proxy) return Boolean(entry.proxy.hasPendingStopWork?.());
    const p = entry.persistedState?.record;
    return (
      p !== undefined &&
      (p.activeJobIds.length > 0 ||
        (p.contradictedJobIds?.length ?? 0) > 0 ||
        (p.pendingExecutions?.length ?? 0) > 0 ||
        p.uncertainExecute ||
        p.uncertainMutation === true ||
        p.hasInFlightExecute === true ||
        p.hasInFlightMutation === true)
    );
  }

  private toPersistedRecord(
    threadId: ThreadId,
    entry: RouteEntry,
    overrideExp?: RemotePendingWorkState,
  ): PersistedUnsettledRemoteWorkspace | undefined {
    if (entry.binding.access !== "write") return undefined;
    const exp =
      overrideExp ??
      (entry.proxy
        ? entry.proxy.exportPendingState?.()
        : entry.persistedState
          ? persistedToPendingState(
              entry.persistedState.record,
              Math.max(0, performance.now() - entry.persistedState.capturedAtMs),
            )
          : undefined);
    const pendingWork = overrideExp ? false : this.entryHasPendingWork(entry);
    const inFlightExec =
      exp?.hasInFlightExecute === true || (exp?.inFlightExecutes?.length ?? 0) > 0;
    const inFlightMut =
      exp?.hasInFlightMutation === true || (exp?.inFlightMutations?.length ?? 0) > 0;
    const uncertainExecute = exp ? exp.uncertainExecute || inFlightExec : pendingWork;
    const uncertainMutation = exp?.uncertainMutation === true || inFlightMut;
    const activeJobIds = exp ? [...exp.activeJobIds] : [];
    const contradictedJobIds = exp?.contradictedJobIds?.length
      ? [...exp.contradictedJobIds]
      : undefined;
    const pendingExecutions = exp?.pendingExecutions?.length
      ? exp.pendingExecutions.map((item) => ({ ...item }))
      : undefined;
    const unconfirmedStop = entry.unconfirmedStop || entry.stopping !== undefined;
    if (
      !unconfirmedStop &&
      !entry.needsReconcile &&
      !entry.pendingWorktreeCleanup &&
      !pendingWork &&
      activeJobIds.length === 0 &&
      !contradictedJobIds &&
      !pendingExecutions &&
      !uncertainExecute &&
      !uncertainMutation
    ) {
      return undefined;
    }
    const graceMs = (rem?: number, deadline?: number) =>
      rem !== undefined && Number.isFinite(rem)
        ? Math.max(0, Math.ceil(rem))
        : deadline !== undefined && deadline > 0
          ? Math.max(0, Math.ceil(deadline - performance.now()))
          : undefined;
    const execGrace = uncertainExecute
      ? graceMs(exp?.uncertainExecuteGraceRemainingMs, exp?.uncertainExecuteDeadlineMs)
      : undefined;
    const mutGrace = uncertainMutation
      ? graceMs(
          exp?.uncertainMutationGraceRemainingMs,
          exp?.uncertainMutation ? exp.uncertainMutationDeadlineMs : undefined,
        )
      : undefined;
    return {
      threadId,
      binding: {
        workspaceKind: entry.binding.workspaceKind,
        backend: entry.binding.backend,
        mcpEndpoint: entry.binding.mcpEndpoint,
        remoteProject: entry.binding.remoteProject,
        runnerId: entry.binding.runnerId,
        access: entry.binding.access,
      },
      ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      ...(entry.worktreeId !== undefined ? { worktreeId: entry.worktreeId } : {}),
      ...(entry.worktreeProjectId !== undefined
        ? { worktreeProjectId: entry.worktreeProjectId }
        : {}),
      ...(entry.worktreeRemotePath !== undefined
        ? { worktreeRemotePath: entry.worktreeRemotePath }
        : {}),
      ...(entry.pendingWorktreeCleanup ? { pendingWorktreeCleanup: true } : {}),
      ...(entry.ownerRunId !== undefined ? { ownerRunId: entry.ownerRunId } : {}),
      activeJobIds,
      ...(exp?.ownedJobIds?.length ? { ownedJobIds: [...exp.ownedJobIds] } : {}),
      ...(exp?.confirmedProjectJobIds?.length
        ? { confirmedProjectJobIds: [...exp.confirmedProjectJobIds] }
        : {}),
      ...(contradictedJobIds ? { contradictedJobIds } : {}),
      ...(pendingExecutions ? { pendingExecutions } : {}),
      uncertainExecute,
      ...(inFlightExec ? { hasInFlightExecute: true } : {}),
      ...(execGrace !== undefined ? { uncertainExecuteGraceRemainingMs: execGrace } : {}),
      ...(uncertainMutation ? { uncertainMutation: true } : {}),
      ...(inFlightMut ? { hasInFlightMutation: true } : {}),
      ...(mutGrace !== undefined ? { uncertainMutationGraceRemainingMs: mutGrace } : {}),
      unconfirmedStop,
    };
  }

  private persistState(released?: ThreadId): void {
    if (!this.persistenceWriter || this.loadState !== "loaded") return;
    const records: Array<PersistedUnsettledRemoteWorkspace> = [];
    const seen = new Set<ThreadId>();
    const consider = (threadId: ThreadId, entry: RouteEntry) => {
      if (seen.has(threadId)) return;
      seen.add(threadId);
      const record = this.toPersistedRecord(threadId, entry);
      if (record) records.push(record);
    };
    for (const [id, active] of this.routes) consider(id, active);
    for (const [id, pending] of this.pendingStopEntries) consider(id, pending);
    this.persistenceWriter.enqueue(records, released);
  }

  private detachStateListener(entry: RouteEntry): void {
    entry.unsubscribeStateChange?.();
    entry.unsubscribeStateChange = undefined;
  }
  private findPendingWriterEntry(lockKey: string) {
    const writer = this.writers.get(lockKey);
    const pending = writer ? this.pendingStopEntries.get(writer.threadId) : undefined;
    return writer && pending?.lockKey === lockKey && pending.lease === writer.lease
      ? ([writer.threadId, pending] as const)
      : undefined;
  }
  private hasLiveOrPendingHolderForLockKey(lockKey: string): boolean {
    if (this.writers.has(lockKey)) return true;
    for (const active of this.routes.values()) {
      if (active.lockKey === lockKey && !active.released) return true;
    }
    for (const pending of this.pendingStopEntries.values()) {
      if (pending.lockKey === lockKey) return true;
    }
    return false;
  }

  private triggerWorktreeCleanup(entry: RouteEntry, notifyAfter: boolean, thread?: ThreadId): void {
    const finishSuccess = () => {
      entry.pendingWorktreeCleanup = false;
      this.cleaningWorktrees.delete(entry.lockKey);
      if (thread !== undefined && this.pendingStopEntries.get(thread) === entry) {
        this.pendingStopEntries.delete(thread);
      }
      if (entry.binding.access === "write") {
        this.persistState(thread);
      }
      if (notifyAfter) {
        this.notifyNextWriteWaiter(entry.lockKey);
      }
    };
    const finishFailure = (registered: {
      readonly targetId: string;
      readonly cleanup: (worktreeProjectOrId: string) => void | Promise<void>;
    }) => {
      // Retain pending cleanup obligation so reconciliation or restart can retry removal.
      entry.pendingWorktreeCleanup = true;
      entry.needsReconcile = true;
      this.worktreeCleanups.set(entry.lockKey, registered);
      if (thread !== undefined) {
        this.pendingStopEntries.set(thread, entry);
      }
      this.cleaningWorktrees.delete(entry.lockKey);
      if (entry.binding.access === "write") {
        this.persistState();
      }
      if (notifyAfter) {
        this.notifyNextWriteWaiter(entry.lockKey);
      }
    };
    if (this.hasLiveOrPendingHolderForLockKey(entry.lockKey)) {
      return;
    }
    const registered = this.worktreeCleanups.get(entry.lockKey);
    if (!registered) {
      if (notifyAfter) {
        this.notifyNextWriteWaiter(entry.lockKey);
      }
      return;
    }
    this.worktreeCleanups.delete(entry.lockKey);
    entry.pendingWorktreeCleanup = true;
    if (thread !== undefined) {
      this.pendingStopEntries.set(thread, entry);
    }
    if (entry.binding.access === "write") {
      this.persistState();
    }
    // Seal this worktree lockKey until async cleanup settles so no new writer overlaps with removal.
    this.cleaningWorktrees.add(entry.lockKey);
    try {
      const maybePromise = registered.cleanup(registered.targetId);
      if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
        void (maybePromise as Promise<void>).then(
          () => finishSuccess(),
          () => finishFailure(registered),
        );
        return;
      }
    } catch {
      finishFailure(registered);
      return;
    }
    finishSuccess();
  }
  private notifyNextWriteWaiter(lockKey: string): void {
    if (this.writers.has(lockKey) || this.cleaningWorktrees.has(lockKey)) return;
    if (this.reservedWaiters.has(lockKey)) return;
    const queue = this.writeLockQueues.get(lockKey);
    if (!queue || queue.length === 0) return;
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (!next.settled) {
        if (queue.length === 0) this.writeLockQueues.delete(lockKey);
        // Reserve the lockKey atomically for the FIFO head so concurrent callers cannot jump the line.
        this.reservedWaiters.set(lockKey, next);
        next.wake();
        return;
      }
    }
    this.writeLockQueues.delete(lockKey);
  }
  private releaseWriterLock(entry: RouteEntry, thread?: ThreadId): void {
    const target = entry.lockKey;
    if (entry.binding.access !== "write" || this.writers.get(target)?.lease !== entry.lease) {
      this.triggerWorktreeCleanup(entry, false, thread);
      return;
    }
    const borrowed = entry.borrowedFromParent;
    if (borrowed !== undefined) {
      const parentEntry = this.routes.get(borrowed.parentThreadId);
      const handoffDurationMs = Math.max(0, performance.now() - borrowed.handedOffAtMs);
      if (
        parentEntry !== undefined &&
        !parentEntry.released &&
        parentEntry.lease === borrowed.parentLease &&
        parentEntry.handedOffTo?.childLease === entry.lease
      ) {
        parentEntry.handedOffTo = undefined;
        this.writers.set(target, { lease: parentEntry.lease, threadId: borrowed.parentThreadId });
        if (this.diag.enabled) {
          this.diag.emit({
            event: "remote.write_lease",
            phase: "route_lock_handoff_return",
            runnerId: entry.binding.runnerId,
            projectId: entry.projectId,
            durationMs: handoffDurationMs,
            outcome: "ok",
            leaseKind: "route_lock",
            leaseHolderKind: "delegated_child",
          });
        }
        return;
      }
      this.writers.delete(target);
      if (this.diag.enabled) {
        this.diag.emit({
          event: "remote.write_lease",
          phase: "route_lock_release",
          runnerId: entry.binding.runnerId,
          projectId: entry.projectId,
          durationMs: handoffDurationMs,
          outcome: "ok",
          leaseKind: "route_lock",
          leaseHolderKind: "delegated_child",
        });
      }
      this.triggerWorktreeCleanup(entry, true, thread);
      return;
    }
    this.writers.delete(target);
    if (this.diag.enabled) {
      this.diag.emit({
        event: "remote.write_lease",
        phase: "route_lock_release",
        runnerId: entry.binding.runnerId,
        projectId: entry.projectId,
        durationMs: 0,
        outcome: "ok",
        leaseKind: "route_lock",
        leaseHolderKind: "top_level",
      });
    }
    this.triggerWorktreeCleanup(entry, true, thread);
  }
  isWriteHandedOff(thread: ThreadId): boolean {
    this.pruneSettledPendingEntries();
    return this.routes.get(thread)?.handedOffTo !== undefined;
  }
  holdsWriteLock(thread: ThreadId): boolean {
    this.pruneSettledPendingEntries();
    const entry = this.routes.get(thread);
    if (!entry || entry.released || entry.fenced || entry.binding.access !== "write") {
      return false;
    }
    return this.writers.get(entry.lockKey)?.lease === entry.lease;
  }
  hasActiveOrUnconfirmedJobs(thread: ThreadId): boolean {
    this.pruneSettledPendingEntries();
    const active = this.routes.get(thread);
    if (
      active &&
      (this.entryHasPendingWork(active) ||
        active.unconfirmedStop ||
        active.needsReconcile ||
        active.stopping !== undefined ||
        active.reconciling !== undefined ||
        active.handedOffTo !== undefined)
    ) {
      return true;
    }
    const pending = this.pendingStopEntries.get(thread);
    if (
      pending &&
      (this.entryHasPendingWork(pending) ||
        pending.unconfirmedStop ||
        pending.needsReconcile ||
        pending.stopping !== undefined ||
        pending.reconciling !== undefined)
    ) {
      return true;
    }
    return false;
  }
  hasActiveOrUnconfirmedJobsForProject(thread: ThreadId, remoteProject: string): boolean {
    if (this.hasActiveOrUnconfirmedJobs(thread)) return true;
    const check = (entry: RouteEntry) =>
      entry.lockKey === remoteProject &&
      (this.entryHasPendingWork(entry) ||
        entry.unconfirmedStop ||
        entry.needsReconcile ||
        entry.stopping !== undefined ||
        entry.reconciling !== undefined ||
        entry.handedOffTo !== undefined);
    for (const active of this.routes.values()) {
      if (check(active)) return true;
    }
    for (const pending of this.pendingStopEntries.values()) {
      if (check(pending)) return true;
    }
    return false;
  }
  acquireRollbackWriteLock(
    thread: ThreadId,
    binding: RemoteBinding,
    worktreeProjectId?: string,
  ): () => void {
    this.pruneSettledPendingEntries();
    if (this.loadState !== "loaded") {
      throw new Error(
        this.loadState === "corrupt" ? CORRUPTED_STATE_LOCK_ERROR : LOADING_STATE_LOCK_ERROR,
      );
    }
    const lockKey = resolveWriterLockKey(binding.remoteProject, worktreeProjectId);
    if (this.hasActiveOrUnconfirmedJobsForProject(thread, lockKey)) {
      throw new Error(
        "Cannot restore remote checkpoint while remote jobs are still active or unconfirmed.",
      );
    }
    if (this.cleaningWorktrees.has(lockKey) || this.reservedWaiters.has(lockKey)) {
      throw new Error(
        "Cannot restore remote checkpoint without holding the remote workspace write lock.",
      );
    }
    const existingWriter = this.writers.get(lockKey);
    if (existingWriter !== undefined) {
      if (existingWriter.threadId === thread) {
        const entry = this.routes.get(thread);
        if (
          entry !== undefined &&
          !entry.released &&
          !entry.fenced &&
          entry.lockKey === lockKey &&
          entry.lease === existingWriter.lease &&
          entry.binding.access === "write"
        ) {
          entry.rollbackPinCount += 1;
          let pinReleased = false;
          return () => {
            if (pinReleased) return;
            pinReleased = true;
            entry.rollbackPinCount = Math.max(0, entry.rollbackPinCount - 1);
            if (
              entry.rollbackPinCount === 0 &&
              entry.released &&
              entry.stopping === undefined &&
              entry.reconciling === undefined &&
              !entry.unconfirmedStop &&
              !entry.needsReconcile &&
              !this.entryHasPendingWork(entry)
            ) {
              if (this.pendingStopEntries.get(thread) === entry) {
                this.pendingStopEntries.delete(thread);
              }
              this.detachStateListener(entry);
              this.releaseWriterLock(entry, thread);
              this.persistState(thread);
            }
          };
        }
      }
      throw new Error(
        "Cannot restore remote checkpoint without holding the remote workspace write lock.",
      );
    }
    const rollbackLease = Symbol("remote-rollback-lease");
    this.writers.set(lockKey, { lease: rollbackLease, threadId: thread });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.writers.get(lockKey)?.lease === rollbackLease) {
        this.writers.delete(lockKey);
        this.notifyNextWriteWaiter(lockKey);
      }
    };
  }
  markRollbackIndeterminate(
    thread: ThreadId,
    binding: RemoteBinding,
    worktreeProjectId?: string,
  ): void {
    const lockKey = resolveWriterLockKey(binding.remoteProject, worktreeProjectId);
    const active = this.routes.get(thread);
    if (active && active.lockKey === lockKey) {
      active.unconfirmedStop = true;
      active.needsReconcile = true;
      this.pendingStopEntries.set(thread, active);
      this.persistState();
      return;
    }
    const existingPending = this.pendingStopEntries.get(thread);
    if (existingPending && existingPending.lockKey === lockKey) {
      existingPending.unconfirmedStop = true;
      existingPending.needsReconcile = true;
      this.persistState();
      return;
    }
    const lease = Symbol("remote-rollback-indeterminate-lease");
    const indeterminateEntry: RouteEntry = {
      binding,
      lockKey,
      worktreeId: undefined,
      worktreeProjectId,
      worktreeRemotePath: undefined,
      projectId: undefined,
      cwd: undefined,
      proxy: undefined,
      persistedState: undefined,
      lease,
      ownerRunId: undefined,
      released: true,
      fenced: true,
      rollbackPinCount: 0,
      capturePinCount: 0,
      capturePinTimer: undefined,
      pendingWorktreeCleanup: false,
      stopping: undefined,
      reconciling: undefined,
      unconfirmedStop: true,
      needsReconcile: true,
      unsubscribeStateChange: undefined,
      handedOffTo: undefined,
      borrowedFromParent: undefined,
    };
    this.knownRemoteThreads.add(thread);
    this.pendingStopEntries.set(thread, indeterminateEntry);
    this.writers.set(lockKey, { lease, threadId: thread });
    this.persistState();
  }
  markCheckpointCaptureServiceActive(): void {
    this.checkpointCaptureServiceActive = true;
  }
  /**
   * Pins the active write route during post-settlement remote checkpoint capture so queued
   * writers cannot mutate the checkout before capture completes. Automatically releases after
   * `ttlMs` to prevent deadlocks if capture never executes.
   */
  pinForCheckpointCapture(
    thread: ThreadId,
    ttlMs = 15_000,
    options?: { readonly onlyIfCaptureServiceActive?: boolean | undefined },
  ): () => void {
    if (options?.onlyIfCaptureServiceActive === true && !this.checkpointCaptureServiceActive) {
      return () => {};
    }
    const entry = this.routes.get(thread) ?? this.pendingStopEntries.get(thread);
    if (!entry || entry.binding.access !== "write") return () => {};
    entry.capturePinCount += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (entry.capturePinTimer !== undefined) {
        clearTimeout(entry.capturePinTimer);
        entry.capturePinTimer = undefined;
      }
      entry.capturePinCount = Math.max(0, entry.capturePinCount - 1);
      if (
        entry.capturePinCount === 0 &&
        entry.rollbackPinCount === 0 &&
        entry.released &&
        entry.stopping === undefined &&
        entry.reconciling === undefined &&
        !entry.unconfirmedStop &&
        !entry.needsReconcile &&
        !this.entryHasPendingWork(entry)
      ) {
        if (this.pendingStopEntries.get(thread) === entry) {
          this.pendingStopEntries.delete(thread);
        }
        this.detachStateListener(entry);
        this.releaseWriterLock(entry, thread);
        this.persistState(thread);
      }
    };
    if (entry.capturePinTimer !== undefined) clearTimeout(entry.capturePinTimer);
    // @effect-diagnostics-next-line globalTimers:off -- Bounded safety fallback outside Effect runtime.
    entry.capturePinTimer = setTimeout(release, Math.max(50, Math.floor(ttlMs)));
    return release;
  }
  releaseCheckpointCapturePin(thread: ThreadId): void {
    const entry = this.routes.get(thread) ?? this.pendingStopEntries.get(thread);
    if (!entry || entry.capturePinCount === 0) return;
    if (entry.capturePinTimer !== undefined) {
      clearTimeout(entry.capturePinTimer);
      entry.capturePinTimer = undefined;
    }
    entry.capturePinCount = 0;
    if (
      entry.rollbackPinCount === 0 &&
      entry.released &&
      entry.stopping === undefined &&
      entry.reconciling === undefined &&
      !entry.unconfirmedStop &&
      !entry.needsReconcile &&
      !this.entryHasPendingWork(entry)
    ) {
      if (this.pendingStopEntries.get(thread) === entry) {
        this.pendingStopEntries.delete(thread);
      }
      this.detachStateListener(entry);
      this.releaseWriterLock(entry, thread);
      this.persistState(thread);
    }
  }
  /**
   * Registers & persists a managed worktree cleanup obligation immediately after
   * `zxcz/prepare_managed_worktree` succeeds (before proxy bind), so failures during bind
   * or process restarts still clean up the remote worktree.
   */
  registerPendingWorktreeCleanup(
    thread: ThreadId,
    binding: RemoteBinding,
    worktreeProjectId: string,
    metadata: {
      readonly projectId?: ProjectId | undefined;
      readonly cwd?: string | undefined;
      readonly worktreeRemotePath?: string | undefined;
      readonly onWorktreeCleanup: (worktreeProjectId: string) => void | Promise<void>;
    },
  ): () => Promise<void> {
    const validProjectId = validateRemoteWorktreeProjectId(worktreeProjectId, binding.runnerId);
    if (validProjectId === null) {
      throw new Error("Remote managed worktree isolation requires a valid worktreeProjectId.");
    }
    const effectiveBinding: RemoteBinding = { ...binding, remoteProject: validProjectId };
    this.worktreeCleanups.set(validProjectId, {
      targetId: validProjectId,
      cleanup: metadata.onWorktreeCleanup,
    });
    const lease = Symbol("remote-worktree-cleanup-lease");
    const entry: RouteEntry = {
      binding: effectiveBinding,
      lockKey: validProjectId,
      worktreeId: undefined,
      worktreeProjectId: validProjectId,
      worktreeRemotePath: metadata.worktreeRemotePath,
      projectId: metadata.projectId,
      cwd: metadata.cwd,
      proxy: undefined,
      persistedState: undefined,
      lease,
      ownerRunId: undefined,
      released: true,
      fenced: true,
      rollbackPinCount: 0,
      capturePinCount: 0,
      capturePinTimer: undefined,
      pendingWorktreeCleanup: true,
      stopping: undefined,
      reconciling: undefined,
      unconfirmedStop: false,
      needsReconcile: true,
      unsubscribeStateChange: undefined,
      handedOffTo: undefined,
      borrowedFromParent: undefined,
    };
    this.pendingStopEntries.set(thread, entry);
    this.persistState();
    return async () => {
      if (this.pendingStopEntries.get(thread)?.lease !== lease) return;
      try {
        await metadata.onWorktreeCleanup(validProjectId);
        entry.pendingWorktreeCleanup = false;
        entry.needsReconcile = false;
        this.worktreeCleanups.delete(validProjectId);
        if (this.pendingStopEntries.get(thread)?.lease === lease) {
          this.pendingStopEntries.delete(thread);
        }
        this.persistState(thread);
      } catch {
        // Keep pendingWorktreeCleanup persisted for reconcile / restart retry.
        this.persistState();
      }
    };
  }
  activeWorktreeRemotePath(thread: ThreadId): string | undefined {
    return this.routes.get(thread)?.worktreeRemotePath;
  }
  writeLockQueueDepth(remoteProject: string, worktreeProjectOrId?: string): number {
    const lockKey =
      worktreeProjectOrId !== undefined && worktreeProjectOrId.startsWith("agent:")
        ? worktreeProjectOrId
        : resolveWriterLockKey(remoteProject, undefined, worktreeProjectOrId);
    const queue = this.writeLockQueues.get(lockKey);
    if (!queue) return 0;
    return queue.filter((waiter) => !waiter.settled).length;
  }
  get(thread: ThreadId): Proxy | null | undefined {
    const entry = this.routes.get(thread);
    if (entry !== undefined) return entry.fenced || entry.proxy === undefined ? null : entry.proxy;
    return this.knownRemoteThreads.has(thread) || this.pendingStopEntries.has(thread)
      ? null
      : undefined;
  }
  private fenceEntry(entry: RouteEntry): void {
    if (entry.fenced) return;
    entry.fenced = true;
    entry.proxy?.fenceStop?.();
  }
  fenceIfOwned(thread: ThreadId, predicate: (ownerRunId: RunId | undefined) => boolean): boolean {
    this.pruneSettledPendingEntries();
    const entry = this.routes.get(thread) ?? this.pendingStopEntries.get(thread);
    if (!entry || !predicate(entry.ownerRunId)) {
      return false;
    }
    this.fenceEntry(entry);
    return true;
  }
  hasActiveRoute(thread: ThreadId): boolean {
    return this.routes.has(thread);
  }
  activeBinding(thread: ThreadId): RemoteBinding | undefined {
    const entry = this.routes.get(thread);
    if (entry === undefined || entry.released) return undefined;
    return entry.binding;
  }
  isKnownRemote(thread: ThreadId): boolean {
    return (
      this.knownRemoteThreads.has(thread) ||
      this.routes.has(thread) ||
      this.pendingStopEntries.has(thread)
    );
  }
  needsReconcile(thread: ThreadId): boolean {
    this.pruneSettledPendingEntries();
    return this.pendingStopEntries.get(thread)?.needsReconcile === true;
  }
  private isEntryReconcilable(entry: RouteEntry): boolean {
    return (
      entry.needsReconcile ||
      entry.unconfirmedStop ||
      entry.proxy === undefined ||
      (entry.released && this.entryHasPendingWork(entry))
    );
  }
  hasUnreconciledWriter(remoteProject: string, forThreadId?: ThreadId): boolean {
    this.pruneSettledPendingEntries();
    if (this.loadState !== "loaded") return true;
    const holder = this.findPendingWriterEntry(remoteProject);
    if (holder === undefined) return false;
    const [holderThreadId, entry] = holder;
    if (entry.needsReconcile || entry.unconfirmedStop || entry.proxy === undefined) {
      return true;
    }
    return (
      entry.released &&
      this.entryHasPendingWork(entry) &&
      (forThreadId === undefined || holderThreadId !== forThreadId)
    );
  }
  private pruneSettledPendingEntries(): void {
    for (const [thread, pending] of this.pendingStopEntries.entries()) {
      if (
        pending.released &&
        pending.rollbackPinCount === 0 &&
        pending.capturePinCount === 0 &&
        !pending.pendingWorktreeCleanup &&
        pending.stopping === undefined &&
        pending.reconciling === undefined &&
        !pending.unconfirmedStop &&
        !pending.needsReconcile &&
        pending.proxy !== undefined &&
        !this.entryHasPendingWork(pending)
      ) {
        this.detachStateListener(pending);
        this.pendingStopEntries.delete(thread);
        if (!this.hasActiveRoute(thread)) {
          this.recordConfirmedStop(thread, pending.ownerRunId);
        }
        this.releaseWriterLock(pending, thread);
        if (pending.binding.access === "write") this.persistState(thread);
      }
    }
  }
  getWriterLockHolder(thread: ThreadId): ThreadId | null {
    this.pruneSettledPendingEntries();
    const entry = this.routes.get(thread) ?? this.pendingStopEntries.get(thread);
    if (!entry) return null;
    return this.writers.get(entry.lockKey)?.threadId ?? null;
  }
  hasConfirmedStop(
    thread: ThreadId,
    predicate?: (ownerRunId: RunId | undefined) => boolean,
  ): boolean {
    const confirmed = this.confirmedStops.get(thread);
    if (confirmed === undefined) return false;
    return predicate === undefined ? true : predicate(confirmed.ownerRunId);
  }
  hasUnconfirmedStop(thread: ThreadId): boolean {
    this.pruneSettledPendingEntries();
    return (
      this.routes.get(thread)?.unconfirmedStop === true ||
      this.pendingStopEntries.get(thread)?.unconfirmedStop === true
    );
  }
  hasPendingStop(thread: ThreadId): boolean {
    this.pruneSettledPendingEntries();
    const entry = this.routes.get(thread) ?? this.pendingStopEntries.get(thread);
    return entry !== undefined
      ? this.entryHasPendingWork(entry) ||
          entry.unconfirmedStop ||
          entry.needsReconcile ||
          entry.stopping !== undefined ||
          entry.reconciling !== undefined
      : false;
  }
  retireConfirmedRoute(thread: ThreadId): void {
    const active = this.routes.get(thread);
    if (active === undefined) return;
    if (
      active.rollbackPinCount > 0 ||
      active.capturePinCount > 0 ||
      active.pendingWorktreeCleanup ||
      active.stopping !== undefined ||
      active.reconciling !== undefined ||
      active.unconfirmedStop ||
      active.needsReconcile ||
      this.entryHasPendingWork(active)
    ) {
      return;
    }
    active.released = true;
    this.detachStateListener(active);
    this.fenceEntry(active);
    active.proxy?.close();
    this.knownRemoteThreads.add(thread);
    this.routes.delete(thread);
    if (this.pendingStopEntries.get(thread)?.lease === active.lease) {
      this.pendingStopEntries.delete(thread);
    }
    this.releaseWriterLock(active, thread);
    if (active.binding.access === "write") this.persistState(thread);
  }
  markRemote(thread: ThreadId): void {
    this.knownRemoteThreads.add(thread);
  }
  private async runPersistedOperation(
    thread: ThreadId,
    entry: RouteEntry,
    mode: "reconcile" | "stop",
  ): Promise<RemoteStopResult> {
    const isStop = mode === "stop";
    const fail = (detail: string, base?: RemoteStopResult): RemoteStopResult => {
      if (isStop) entry.unconfirmedStop = true;
      entry.needsReconcile = true;
      this.confirmedStops.delete(thread);
      this.persistState();
      return {
        ...(base ?? unconfirmedResult(detail)),
        confirmed: false,
        detail: base?.detail ?? detail,
      };
    };
    const record = this.connectPersisted ? this.toPersistedRecord(thread, entry) : undefined;
    if (!this.connectPersisted || !record) {
      return fail(
        "Remote runner reconciliation is unavailable; could not confirm remote workspace is settled.",
      );
    }
    let tempProxy: Proxy;
    try {
      tempProxy = await this.connectPersisted(record);
    } catch {
      return fail("Remote runner is unreachable; could not reconcile unsettled remote workspace.");
    }
    try {
      const elapsed = Math.max(0, performance.now() - (entry.persistedState?.capturedAtMs ?? 0));
      tempProxy.adoptPendingState?.(
        entry.persistedState
          ? persistedToPendingState(entry.persistedState.record, elapsed)
          : { activeJobIds: [], uncertainExecute: true, uncertainExecuteDeadlineMs: 0 },
      );
      tempProxy.fenceStop?.();
      const op = isStop
        ? tempProxy.stopJobs
        : (tempProxy.reconcilePendingWork ?? tempProxy.stopJobs);
      let result = op ? await op() : NOOP_STOP_RESULT;
      if (!isStop && !result.confirmed && entry.unconfirmedStop && tempProxy.stopJobs) {
        result = await tempProxy.stopJobs();
      }
      const exported = tempProxy.exportPendingState?.();
      const nextRec = exported ? this.toPersistedRecord(thread, entry, exported) : undefined;
      if (exported || result.confirmed) {
        entry.persistedState = nextRec
          ? { record: nextRec, capturedAtMs: performance.now() }
          : undefined;
      }
      if (result.confirmed && !this.entryHasPendingWork(entry)) {
        entry.unconfirmedStop = false;
        entry.needsReconcile = false;
        entry.persistedState = undefined;
        this.recordConfirmedStop(thread, entry.ownerRunId);
        if (this.pendingStopEntries.get(thread)?.lease === entry.lease)
          this.pendingStopEntries.delete(thread);
        this.releaseWriterLock(entry);
        this.persistState(thread);
        return result;
      }
      return fail("Remote workspace still has pending work.", result);
    } catch {
      return fail(UNCONFIRMED_STOP_RESULT.detail!);
    } finally {
      tempProxy.close();
    }
  }
  private async retryPendingWorktreeCleanup(
    thread: ThreadId,
    entry: RouteEntry,
  ): Promise<RemoteStopResult> {
    const registered = this.worktreeCleanups.get(entry.lockKey);
    if (!registered) {
      return unconfirmedResult("Managed worktree cleanup handler is unavailable.");
    }
    this.cleaningWorktrees.add(entry.lockKey);
    try {
      await registered.cleanup(registered.targetId);
      entry.pendingWorktreeCleanup = false;
      entry.needsReconcile = false;
      this.worktreeCleanups.delete(entry.lockKey);
      this.cleaningWorktrees.delete(entry.lockKey);
      if (this.pendingStopEntries.get(thread)?.lease === entry.lease) {
        this.pendingStopEntries.delete(thread);
      }
      this.releaseWriterLock(entry, thread);
      if (entry.binding.access === "write") this.persistState(thread);
      return { attempted: true, confirmed: true, stoppedJobIds: [] };
    } catch {
      this.cleaningWorktrees.delete(entry.lockKey);
      entry.pendingWorktreeCleanup = true;
      entry.needsReconcile = true;
      if (entry.binding.access === "write") this.persistState();
      return unconfirmedResult("Managed worktree removal failed; retained for retry.");
    }
  }
  private reconcileRouteEntry(thread: ThreadId, entry: RouteEntry): Promise<RemoteStopResult> {
    if (entry.stopping) return entry.stopping;
    if (entry.reconciling) return entry.reconciling;
    if (
      entry.pendingWorktreeCleanup &&
      !this.entryHasPendingWork(entry) &&
      !entry.unconfirmedStop
    ) {
      entry.reconciling = this.retryPendingWorktreeCleanup(thread, entry).finally(() => {
        entry.reconciling = undefined;
      });
      return entry.reconciling;
    }
    if (entry.proxy) {
      if (entry.unconfirmedStop) {
        return this.stopRouteEntry(thread, entry);
      }
      if (!entry.released || !this.entryHasPendingWork(entry)) {
        return Promise.resolve(NOOP_STOP_RESULT);
      }
      const proxy = entry.proxy;
      if (!proxy.reconcilePendingWork) {
        if (!this.connectPersisted) {
          return Promise.resolve({
            attempted: false,
            confirmed: false,
            stoppedJobIds: [],
            detail: "Remote workspace still has pending work.",
          });
        }
        entry.reconciling = this.runPersistedOperation(thread, entry, "reconcile").finally(() => {
          entry.reconciling = undefined;
        });
        return entry.reconciling;
      }
      const op: Promise<RemoteStopResult> = proxy
        .reconcilePendingWork()
        .catch((): RemoteStopResult => ({
          attempted: true,
          confirmed: false,
          stoppedJobIds: [],
          detail: "Remote runner did not confirm that pending work settled.",
        }))
        .then((result) => {
          if (entry.reconciling === op) entry.reconciling = undefined;
          const stillPending = this.entryHasPendingWork(entry);
          const confirmedClean = result.confirmed && !stillPending && !entry.unconfirmedStop;
          if (confirmedClean) {
            entry.needsReconcile = false;
            if (!this.hasActiveRoute(thread)) {
              this.recordConfirmedStop(thread, entry.ownerRunId);
            }
            if (this.pendingStopEntries.get(thread)?.lease === entry.lease) {
              this.pendingStopEntries.delete(thread);
            }
            if (entry.released) {
              this.detachStateListener(entry);
              this.releaseWriterLock(entry);
            }
            if (entry.binding.access === "write") this.persistState(thread);
            return result;
          }
          if (entry.binding.access === "write") this.persistState();
          return {
            ...result,
            confirmed: false,
            detail: result.detail ?? "Remote workspace still has pending work.",
          };
        })
        .finally(() => {
          if (entry.reconciling === op) entry.reconciling = undefined;
        });
      entry.reconciling = op;
      return op;
    }
    entry.reconciling = this.runPersistedOperation(thread, entry, "reconcile").finally(() => {
      entry.reconciling = undefined;
    });
    return entry.reconciling;
  }
  private stopRouteEntry(thread: ThreadId, entry: RouteEntry): Promise<RemoteStopResult> {
    this.fenceEntry(entry);
    if (!entry.stopping) {
      if (!entry.proxy) {
        const wait = entry.reconciling;
        entry.stopping = (
          wait
            ? wait
                .catch(() => UNCONFIRMED_STOP_RESULT)
                .then((prev) =>
                  prev.confirmed &&
                  !entry.needsReconcile &&
                  !this.entryHasPendingWork(entry) &&
                  this.pendingStopEntries.get(thread)?.lease !== entry.lease
                    ? prev
                    : this.runPersistedOperation(thread, entry, "stop"),
                )
            : this.runPersistedOperation(thread, entry, "stop")
        ).finally(() => {
          entry.stopping = undefined;
        });
        this.persistState();
        return entry.stopping;
      }
      const proxy = entry.proxy;
      const wait = entry.reconciling;
      const hadPendingBeforeStop = entry.unconfirmedStop || Boolean(proxy.hasPendingStopWork?.());
      const runStop = (): Promise<RemoteStopResult> =>
        (proxy.stopJobs ? proxy.stopJobs() : Promise.resolve(NOOP_STOP_RESULT))
          .catch((): RemoteStopResult => ({
            attempted: true,
            confirmed: false,
            stoppedJobIds: [],
            detail: "Remote runner did not confirm that running jobs stopped.",
          }))
          .then((result) => {
            entry.stopping = undefined;
            const stillPending = Boolean(proxy.hasPendingStopWork?.());
            const confirmedClean = result.confirmed && !stillPending;
            entry.unconfirmedStop = !confirmedClean;
            if (confirmedClean) {
              this.recordConfirmedStop(thread, entry.ownerRunId);
              if (this.pendingStopEntries.get(thread)?.lease === entry.lease) {
                this.pendingStopEntries.delete(thread);
              }
              if (entry.released) {
                this.detachStateListener(entry);
                this.releaseWriterLock(entry);
              }
              if (entry.binding.access === "write") this.persistState(thread);
              return result;
            }
            this.confirmedStops.delete(thread);
            this.persistState();
            return {
              ...result,
              confirmed: false,
              detail: result.detail ?? "Remote workspace still has pending work.",
            };
          });
      entry.stopping = (
        wait
          ? wait
              .catch(() => UNCONFIRMED_STOP_RESULT)
              .then((prev) =>
                prev.confirmed &&
                !entry.unconfirmedStop &&
                !entry.needsReconcile &&
                !this.entryHasPendingWork(entry) &&
                this.pendingStopEntries.get(thread)?.lease !== entry.lease
                  ? prev
                  : runStop(),
              )
          : runStop()
      ).finally(() => {
        entry.stopping = undefined;
      });
      if (hadPendingBeforeStop) {
        this.persistState();
      }
    }
    return entry.stopping;
  }
  private async ensureReady(): Promise<boolean> {
    await this.loadPromise;
    this.pruneSettledPendingEntries();
    return this.loadState !== "corrupt";
  }
  async reconcileThread(thread: ThreadId): Promise<RemoteStopResult> {
    if (!(await this.ensureReady())) return unconfirmedResult(CORRUPTED_STATE_LOCK_ERROR);
    const pending = this.pendingStopEntries.get(thread);
    return pending ? this.reconcileRouteEntry(thread, pending) : NOOP_STOP_RESULT;
  }
  async reconcileProject(remoteProject: string): Promise<RemoteStopResult> {
    if (!(await this.ensureReady())) return unconfirmedResult(CORRUPTED_STATE_LOCK_ERROR);
    const holder = this.findPendingWriterEntry(remoteProject);
    if (!holder || !this.isEntryReconcilable(holder[1])) {
      return NOOP_STOP_RESULT;
    }
    return this.reconcileRouteEntry(holder[0], holder[1]);
  }
  async reconcilePersisted(): Promise<RemoteReconcileSummary> {
    if (!(await this.ensureReady()))
      return { reconciled: 0, confirmed: 0, unconfirmed: 1, corrupt: true };
    const candidates = Array.from(this.pendingStopEntries.entries()).filter(
      ([, e]) => e.needsReconcile || e.unconfirmedStop || e.proxy === undefined,
    );
    let confirmed = 0;
    for (const [thread, entry] of candidates) {
      if ((await this.reconcileRouteEntry(thread, entry)).confirmed) confirmed += 1;
    }
    return { reconciled: candidates.length, confirmed, unconfirmed: candidates.length - confirmed };
  }
  async prepareStop(thread: ThreadId): Promise<RemoteStopResult> {
    if (!(await this.ensureReady())) return unconfirmedResult(CORRUPTED_STATE_LOCK_ERROR);
    const entry = this.routes.get(thread) ?? this.pendingStopEntries.get(thread);
    return entry ? this.stopRouteEntry(thread, entry) : NOOP_STOP_RESULT;
  }
  async prepareStopIfOwned(
    thread: ThreadId,
    predicate: (ownerRunId: RunId | undefined) => boolean,
  ): Promise<RemoteOwnedStopResult> {
    if (!(await this.ensureReady())) {
      return { ...unconfirmedResult(CORRUPTED_STATE_LOCK_ERROR), matchedOwner: true };
    }
    const entry = this.routes.get(thread) ?? this.pendingStopEntries.get(thread);
    if (!entry || !predicate(entry.ownerRunId)) {
      return { ...NOOP_STOP_RESULT, matchedOwner: false };
    }
    const result = await this.stopRouteEntry(thread, entry);
    return { ...result, matchedOwner: true };
  }
  getIdleStopOwnerRunId(thread: ThreadId): RunId | null | undefined {
    this.pruneSettledPendingEntries();
    if (this.hasActiveRoute(thread)) return undefined;
    const pending = this.pendingStopEntries.get(thread);
    if (!pending) return undefined;
    return pending.ownerRunId ?? null;
  }
  getStopTargetOwnerRunId(thread: ThreadId): RunId | null | undefined {
    this.pruneSettledPendingEntries();
    const entry = this.routes.get(thread) ?? this.pendingStopEntries.get(thread);
    if (!entry) return undefined;
    return entry.ownerRunId ?? null;
  }
  hasIdleStopTarget(thread: ThreadId, expectedRunId?: RunId): boolean {
    this.pruneSettledPendingEntries();
    if (this.hasActiveRoute(thread)) return false;
    const pending = this.pendingStopEntries.get(thread);
    if (!pending) return false;
    if (
      expectedRunId !== undefined &&
      pending.ownerRunId !== undefined &&
      pending.ownerRunId !== expectedRunId
    ) {
      return false;
    }
    return (
      this.entryHasPendingWork(pending) ||
      pending.unconfirmedStop ||
      pending.needsReconcile ||
      pending.stopping !== undefined ||
      pending.reconciling !== undefined
    );
  }
  prepareIdleStop(thread: ThreadId, expectedRunId?: RunId): Promise<RemoteStopResult> | undefined {
    if (!this.hasIdleStopTarget(thread, expectedRunId)) return undefined;
    const pending = this.pendingStopEntries.get(thread);
    return pending ? this.stopRouteEntry(thread, pending) : undefined;
  }
  private describeHolderKind(target: string): RemoteDiagLeaseHolderKind {
    const writer = this.writers.get(target);
    if (!writer) return "none";
    const active = this.routes.get(writer.threadId);
    if (active && active.lease === writer.lease) {
      return active.borrowedFromParent !== undefined ? "delegated_child" : "top_level";
    }
    const pending = this.pendingStopEntries.get(writer.threadId);
    if (pending && pending.lease === writer.lease) {
      return pending.needsReconcile || pending.proxy === undefined
        ? "pending_reconcile"
        : pending.borrowedFromParent !== undefined
          ? "delegated_child"
          : "top_level";
    }
    return "top_level";
  }

  private emitRouteLockReject(
    binding: RemoteBinding,
    projectId: ProjectId | undefined,
    errorKind: RemoteDiagErrorKind,
    leaseHolderKind: RemoteDiagLeaseHolderKind,
    durationMs: number,
  ): void {
    if (!this.diag.enabled) return;
    this.diag.emit({
      event: "remote.write_lease",
      phase: "route_lock_reject",
      runnerId: binding.runnerId,
      projectId,
      durationMs,
      outcome: errorKind === "workspace_busy" ? "busy" : "denied",
      errorKind,
      leaseKind: "route_lock",
      leaseHolderKind,
    });
  }

  bind(
    thread: ThreadId,
    binding: RemoteBinding,
    proxy: Proxy,
    ownerRunId?: RunId,
    metadata?: RemoteBindMetadata,
  ) {
    return this.bindInternal(thread, binding, proxy, ownerRunId, metadata, undefined);
  }

  private bindInternal(
    thread: ThreadId,
    binding: RemoteBinding,
    proxy: Proxy,
    ownerRunId: RunId | undefined,
    metadata: RemoteBindMetadata | undefined,
    reservationToken: symbol | undefined,
  ) {
    const bindStartedAt = this.diag.enabled ? performance.now() : 0;
    this.pruneSettledPendingEntries();
    if (binding.access === "write" && this.loadState !== "loaded") {
      const errorKind: RemoteDiagErrorKind =
        this.loadState === "corrupt" ? "state_corrupt" : "state_loading";
      this.emitRouteLockReject(
        binding,
        metadata?.projectId,
        errorKind,
        "none",
        this.diag.enabled ? performance.now() - bindStartedAt : 0,
      );
      throw new Error(
        this.loadState === "corrupt" ? CORRUPTED_STATE_LOCK_ERROR : LOADING_STATE_LOCK_ERROR,
      );
    }
    let worktreeProjectId: string | undefined;
    let worktreeId: string | undefined;
    if (metadata?.isolation === "remote_worktree") {
      if (metadata.managedWorktreesSupported !== true) {
        throw new Error(REMOTE_MANAGED_WORKTREES_UNSUPPORTED_MESSAGE);
      }
      if (metadata.worktreeProjectId !== undefined) {
        const validProjectId = validateRemoteWorktreeProjectId(
          metadata.worktreeProjectId,
          binding.runnerId,
        );
        if (validProjectId === null) {
          throw new Error("Remote managed worktree isolation requires a valid worktreeProjectId.");
        }
        worktreeProjectId = validProjectId;
      } else if (metadata.worktreeId !== undefined) {
        const validWorktreeId = validateRemoteWorktreeId(metadata.worktreeId);
        if (validWorktreeId === null) {
          throw new Error("Remote managed worktree isolation requires a valid worktreeId.");
        }
        worktreeId = validWorktreeId;
      } else {
        throw new Error(
          "Remote managed worktree isolation requires a registered worktreeProjectId.",
        );
      }
    }
    const effectiveBinding: RemoteBinding =
      worktreeProjectId !== undefined ? { ...binding, remoteProject: worktreeProjectId } : binding;
    const target = resolveWriterLockKey(
      effectiveBinding.remoteProject,
      worktreeProjectId,
      worktreeId,
    );
    const current = this.routes.get(thread);
    const priorPending = this.pendingStopEntries.get(thread);
    if (current !== undefined) {
      this.emitRouteLockReject(
        effectiveBinding,
        metadata?.projectId,
        "workspace_busy",
        current.borrowedFromParent !== undefined ? "delegated_child" : "self",
        this.diag.enabled ? performance.now() - bindStartedAt : 0,
      );
      throw new Error("Remote workspace busy");
    }
    if (
      priorPending !== undefined &&
      !(
        priorPending.pendingWorktreeCleanup &&
        priorPending.lockKey === target &&
        priorPending.proxy === undefined &&
        !priorPending.unconfirmedStop &&
        !this.entryHasPendingWork(priorPending)
      ) &&
      (priorPending.lockKey !== target ||
        priorPending.rollbackPinCount > 0 ||
        priorPending.capturePinCount > 0 ||
        priorPending.stopping !== undefined ||
        priorPending.reconciling !== undefined ||
        priorPending.unconfirmedStop ||
        priorPending.needsReconcile ||
        priorPending.proxy === undefined ||
        effectiveBinding.access !== "write")
    ) {
      const needsReconcile = priorPending.needsReconcile || priorPending.proxy === undefined;
      this.emitRouteLockReject(
        effectiveBinding,
        metadata?.projectId,
        needsReconcile ? "unsettled_reconcile" : "workspace_busy",
        needsReconcile ? "pending_reconcile" : "same_thread_pending",
        this.diag.enabled ? performance.now() - bindStartedAt : 0,
      );
      throw new Error(needsReconcile ? UNSETTLED_LOCK_ERROR : "Remote workspace busy");
    }
    const writer = this.writers.get(target);
    const writerLease = writer?.lease;
    const writerOwnedByPriorSameThread =
      priorPending !== undefined &&
      (writerLease === undefined || writerLease === priorPending.lease);
    const parentThreadId = metadata?.parentThreadId;
    const handoffParent =
      effectiveBinding.access === "write" &&
      !writerOwnedByPriorSameThread &&
      parentThreadId !== undefined &&
      parentThreadId !== thread &&
      writer !== undefined &&
      writer.threadId === parentThreadId
        ? this.routes.get(parentThreadId)
        : undefined;
    const canHandoffFromParent =
      handoffParent !== undefined &&
      !handoffParent.released &&
      !handoffParent.fenced &&
      handoffParent.lease === writerLease &&
      handoffParent.lockKey === target &&
      handoffParent.binding.access === "write" &&
      handoffParent.borrowedFromParent === undefined &&
      handoffParent.handedOffTo === undefined &&
      handoffParent.rollbackPinCount === 0 &&
      handoffParent.capturePinCount === 0 &&
      handoffParent.stopping === undefined &&
      handoffParent.reconciling === undefined &&
      !handoffParent.unconfirmedStop &&
      !handoffParent.needsReconcile &&
      !this.entryHasPendingWork(handoffParent);
    if (effectiveBinding.access === "write" && this.cleaningWorktrees.has(target)) {
      this.emitRouteLockReject(
        effectiveBinding,
        metadata?.projectId,
        "workspace_busy",
        "none",
        this.diag.enabled ? performance.now() - bindStartedAt : 0,
      );
      throw new Error("Remote workspace busy");
    }
    const reserved = this.reservedWaiters.get(target);
    const reservationMatches =
      reserved !== undefined &&
      reservationToken !== undefined &&
      reserved.reservationToken === reservationToken &&
      reserved.thread === thread;
    if (
      effectiveBinding.access === "write" &&
      reserved !== undefined &&
      !reservationMatches &&
      !canHandoffFromParent
    ) {
      this.emitRouteLockReject(
        effectiveBinding,
        metadata?.projectId,
        "workspace_busy",
        this.describeHolderKind(target),
        this.diag.enabled ? performance.now() - bindStartedAt : 0,
      );
      throw new Error("Remote workspace busy");
    }
    if (
      effectiveBinding.access === "write" &&
      writerLease !== undefined &&
      !writerOwnedByPriorSameThread &&
      !canHandoffFromParent
    ) {
      const holder = this.findPendingWriterEntry(target)?.[1];
      const needsReconcile = Boolean(
        holder && (holder.needsReconcile || holder.proxy === undefined),
      );
      this.emitRouteLockReject(
        effectiveBinding,
        metadata?.projectId,
        needsReconcile ? "unsettled_reconcile" : "workspace_busy",
        this.describeHolderKind(target),
        this.diag.enabled ? performance.now() - bindStartedAt : 0,
      );
      throw new Error(needsReconcile ? UNSETTLED_LOCK_ERROR : "Remote workspace busy");
    }
    const inheritedBorrowedFromParent = writerOwnedByPriorSameThread
      ? priorPending?.borrowedFromParent
      : undefined;
    const inheritedParentEntry =
      inheritedBorrowedFromParent !== undefined
        ? this.routes.get(inheritedBorrowedFromParent.parentThreadId)
        : undefined;
    if (priorPending !== undefined) {
      this.detachStateListener(priorPending);
      const pendingState = priorPending.proxy?.exportPendingState?.();
      if (pendingState) {
        proxy.adoptPendingState?.(pendingState);
      }
      this.pendingStopEntries.delete(thread);
    }
    const lease = Symbol("remote-route-lease");
    const borrowedFromParent =
      canHandoffFromParent && handoffParent !== undefined && parentThreadId !== undefined
        ? { parentThreadId, parentLease: handoffParent.lease, handedOffAtMs: performance.now() }
        : inheritedBorrowedFromParent;
    if (effectiveBinding.access === "write") {
      if (handoffParent !== undefined && borrowedFromParent !== undefined) {
        handoffParent.handedOffTo = { childThreadId: thread, childLease: lease };
      } else if (
        priorPending !== undefined &&
        inheritedBorrowedFromParent !== undefined &&
        inheritedParentEntry !== undefined &&
        !inheritedParentEntry.released &&
        inheritedParentEntry.lease === inheritedBorrowedFromParent.parentLease &&
        inheritedParentEntry.handedOffTo?.childLease === priorPending.lease
      ) {
        inheritedParentEntry.handedOffTo = { childThreadId: thread, childLease: lease };
      }
      if (reservationMatches) {
        this.reservedWaiters.delete(target);
      }
      this.writers.set(target, { lease, threadId: thread });
      if (this.diag.enabled) {
        this.diag.emit({
          event: "remote.write_lease",
          phase:
            borrowedFromParent !== undefined ? "route_lock_handoff_acquire" : "route_lock_acquire",
          runnerId: effectiveBinding.runnerId,
          projectId: metadata?.projectId,
          durationMs: Math.max(0, performance.now() - bindStartedAt),
          outcome: "ok",
          leaseKind: "route_lock",
          leaseHolderKind: borrowedFromParent !== undefined ? "delegated_child" : "top_level",
        });
      }
    }
    if (
      (worktreeProjectId !== undefined || worktreeId !== undefined) &&
      metadata?.onWorktreeCleanup !== undefined &&
      !this.worktreeCleanups.has(target)
    ) {
      this.worktreeCleanups.set(target, {
        targetId: worktreeProjectId ?? worktreeId!,
        cleanup: metadata.onWorktreeCleanup,
      });
    }
    const entry: RouteEntry = {
      binding: effectiveBinding,
      lockKey: target,
      worktreeId,
      worktreeProjectId,
      worktreeRemotePath: metadata?.worktreeRemotePath,
      projectId: metadata?.projectId,
      cwd: metadata?.cwd,
      proxy,
      persistedState: undefined,
      lease,
      ownerRunId,
      released: false,
      fenced: false,
      rollbackPinCount: 0,
      capturePinCount: 0,
      capturePinTimer: undefined,
      pendingWorktreeCleanup: false,
      stopping: undefined,
      reconciling: undefined,
      unconfirmedStop: false,
      needsReconcile: false,
      unsubscribeStateChange: undefined,
      handedOffTo: undefined,
      borrowedFromParent,
    };
    if (effectiveBinding.access === "write") {
      entry.unsubscribeStateChange = proxy.onStateChange?.(() => {
        if (entry.released) this.pruneSettledPendingEntries();
        if (!entry.released || this.pendingStopEntries.get(thread) === entry) this.persistState();
      });
    }
    this.knownRemoteThreads.add(thread);
    this.confirmedStops.delete(thread);
    this.routes.set(thread, entry);
    if (effectiveBinding.access === "write") this.persistState();
    return () => {
      if (entry.released) return;
      entry.released = true;
      this.fenceEntry(entry);
      proxy.close();
      // Only clear if this lease still owns the route/writer lock so stale attempts cannot evict newer ones.
      if (this.routes.get(thread)?.lease === lease) this.routes.delete(thread);
      const hasPending =
        Boolean(proxy.hasPendingStopWork?.()) ||
        entry.unconfirmedStop ||
        entry.rollbackPinCount > 0 ||
        entry.capturePinCount > 0;
      if (hasPending || entry.stopping) {
        this.pendingStopEntries.set(thread, entry);
      } else {
        this.detachStateListener(entry);
      }
      // Keep the exclusive writer lock until active/unconfirmed remote work settles cleanly.
      if (!entry.stopping && !hasPending) {
        if (!this.hasActiveRoute(thread)) {
          this.recordConfirmedStop(thread, entry.ownerRunId);
        }
        this.releaseWriterLock(entry, thread);
      }
      if (effectiveBinding.access === "write")
        this.persistState(
          hasPending || entry.stopping || entry.pendingWorktreeCleanup ? undefined : thread,
        );
    };
  }

  /**
   * Acquires a remote route with a bounded FIFO wait queue for write locks.
   * Parent-to-child Write-Lease Handoff and same-thread re-entry always bypass the FIFO queue.
   */
  async bindWithQueue(
    thread: ThreadId,
    binding: RemoteBinding,
    proxy: Proxy,
    ownerRunId?: RunId,
    metadata?: RemoteBindMetadata,
    queueOptions?: RemoteWriteLockQueueOptions,
  ): Promise<() => void> {
    if (queueOptions?.signal?.aborted) {
      throw new Error(REMOTE_WRITE_LOCK_CANCELLED_MESSAGE);
    }
    const worktreeProjectId =
      metadata?.isolation === "remote_worktree" && metadata.worktreeProjectId !== undefined
        ? (validateRemoteWorktreeProjectId(metadata.worktreeProjectId, binding.runnerId) ??
          undefined)
        : undefined;
    const worktreeId =
      metadata?.isolation === "remote_worktree" &&
      worktreeProjectId === undefined &&
      metadata.worktreeId !== undefined
        ? (validateRemoteWorktreeId(metadata.worktreeId) ?? undefined)
        : undefined;
    const lockKey = resolveWriterLockKey(binding.remoteProject, worktreeProjectId, worktreeId);

    const tryImmediate = (reservationToken?: symbol): (() => void) | null => {
      try {
        return this.bindInternal(thread, binding, proxy, ownerRunId, metadata, reservationToken);
      } catch (err) {
        if (
          binding.access === "write" &&
          err instanceof Error &&
          err.message === "Remote workspace busy" &&
          this.routes.get(thread) === undefined &&
          this.pendingStopEntries.get(thread) === undefined
        ) {
          return null;
        }
        throw err;
      }
    };

    const immediate = tryImmediate();
    if (immediate !== null) return immediate;

    if (this.maxWriteLockQueueSize <= 0) {
      throw new Error(REMOTE_WRITE_LOCK_QUEUE_FULL_MESSAGE);
    }

    const rawTimeout = queueOptions?.timeoutMs;
    const timeoutMs = Math.max(
      1,
      Math.floor(
        rawTimeout !== undefined && Number.isFinite(rawTimeout)
          ? rawTimeout
          : DEFAULT_WRITE_LOCK_WAIT_TIMEOUT_MS,
      ),
    );
    const deadlineAt = performance.now() + timeoutMs;

    let activeToken: symbol | undefined;

    const releaseReservationIfOwned = () => {
      if (
        activeToken !== undefined &&
        this.reservedWaiters.get(lockKey)?.reservationToken === activeToken
      ) {
        this.reservedWaiters.delete(lockKey);
        this.notifyNextWriteWaiter(lockKey);
      }
    };

    const enqueue = (front: boolean): Promise<symbol> => {
      const remainingMs = deadlineAt - performance.now();
      if (remainingMs <= 0) {
        return Promise.reject(new Error(REMOTE_WRITE_LOCK_TIMEOUT_MESSAGE));
      }
      if (queueOptions?.signal?.aborted) {
        return Promise.reject(new Error(REMOTE_WRITE_LOCK_CANCELLED_MESSAGE));
      }
      let queue = this.writeLockQueues.get(lockKey);
      if (!queue) {
        queue = [];
        this.writeLockQueues.set(lockKey, queue);
      }
      const activeCount = queue.filter((w) => !w.settled).length;
      if (!front && activeCount >= this.maxWriteLockQueueSize) {
        this.emitRouteLockReject(
          binding,
          metadata?.projectId,
          "workspace_busy",
          this.describeHolderKind(lockKey),
          0,
        );
        return Promise.reject(new Error(REMOTE_WRITE_LOCK_QUEUE_FULL_MESSAGE));
      }

      return new Promise<symbol>((resolve, reject) => {
        const reservationToken = Symbol("write-lock-waiter");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          waiter.cancel(new Error(REMOTE_WRITE_LOCK_CANCELLED_MESSAGE));
        };
        const cleanupWaiter = () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          queueOptions?.signal?.removeEventListener("abort", onAbort);
          const q = this.writeLockQueues.get(lockKey);
          if (q) {
            const idx = q.indexOf(waiter);
            if (idx !== -1) q.splice(idx, 1);
            if (q.length === 0) this.writeLockQueues.delete(lockKey);
          }
        };
        const waiter: WriteLockWaiter = {
          reservationToken,
          lockKey,
          thread,
          settled: false,
          wake: () => {
            if (waiter.settled) return;
            waiter.settled = true;
            cleanupWaiter();
            resolve(reservationToken);
          },
          cancel: (error: Error) => {
            if (waiter.settled) return;
            waiter.settled = true;
            cleanupWaiter();
            if (this.reservedWaiters.get(lockKey) === waiter) {
              this.reservedWaiters.delete(lockKey);
              this.notifyNextWriteWaiter(lockKey);
            }
            reject(error);
          },
        };
        if (front) {
          queue.unshift(waiter);
        } else {
          queue.push(waiter);
        }
        // @effect-diagnostics-next-line globalTimers:off -- Promise-based write-lock waiter timeout outside Effect runtime.
        timer = setTimeout(() => {
          waiter.cancel(new Error(REMOTE_WRITE_LOCK_TIMEOUT_MESSAGE));
        }, remainingMs);
        queueOptions?.signal?.addEventListener("abort", onAbort, { once: true });
      });
    };

    activeToken = await enqueue(false);
    try {
      for (;;) {
        if (queueOptions?.signal?.aborted) {
          releaseReservationIfOwned();
          throw new Error(REMOTE_WRITE_LOCK_CANCELLED_MESSAGE);
        }
        if (performance.now() > deadlineAt) {
          releaseReservationIfOwned();
          throw new Error(REMOTE_WRITE_LOCK_TIMEOUT_MESSAGE);
        }
        const acquired = tryImmediate(activeToken);
        if (acquired !== null) return acquired;
        // Preserve FIFO head position if a higher-priority parent-child handoff took the lock first.
        releaseReservationIfOwned();
        activeToken = await enqueue(true);
      }
    } catch (err) {
      releaseReservationIfOwned();
      throw err;
    }
  }
}

export const validateRemotePlaceholderDirectory = Effect.fn("RemoteBinding.validatePlaceholderDir")(
  function* (cwd: string, projectId?: ProjectId) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolvedProjectId = projectId ?? path.basename(cwd);
    if (!isValidPlaceholderPath(cwd, resolvedProjectId)) {
      return yield* Effect.fail(unavailable());
    }
    const dirStat = yield* fs.lstat(cwd).pipe(Effect.mapError(unavailable));
    const parentStat = yield* fs.lstat(path.dirname(cwd)).pipe(Effect.mapError(unavailable));
    if (
      dirStat.type !== "Directory" ||
      parentStat.type !== "Directory" ||
      (dirStat.mode & 0o222) !== 0 ||
      (yield* fs.realPath(cwd).pipe(Effect.mapError(unavailable))) !== cwd ||
      (yield* fs.readDirectory(cwd).pipe(Effect.mapError(unavailable))).length > 0
    ) {
      return yield* Effect.fail(unavailable());
    }
    return resolvedProjectId;
  },
);

export const readValidatedRemoteToken = Effect.fn("RemoteBinding.validateTarget")(function* (
  cwd: string,
  projectId?: ProjectId,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { secretsDir } = yield* ServerConfig;
  const resolvedProjectId = yield* validateRemotePlaceholderDirectory(cwd, projectId);
  const tokenFileName = `workspace-${resolvedProjectId}.token`;
  const file = path.join(secretsDir, tokenFileName);
  const tokenStat = yield* fs.lstat(file).pipe(Effect.mapError(unavailable));
  const size = Number(tokenStat.size);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const fileUid = Option.getOrUndefined(tokenStat.uid);
  if (
    tokenStat.type !== "File" ||
    (tokenStat.mode & 0o077) !== 0 ||
    size <= 0 ||
    size > MAX_TOKEN_FILE_BYTES ||
    (currentUid !== undefined && fileUid !== undefined && fileUid !== currentUid)
  ) {
    return yield* Effect.fail(unavailable());
  }
  const [realSecretsDir, realTokenPath] = yield* Effect.all([
    fs.realPath(secretsDir),
    fs.realPath(file),
  ]).pipe(Effect.mapError(unavailable));
  if (realTokenPath !== path.join(realSecretsDir, tokenFileName)) {
    return yield* Effect.fail(unavailable());
  }
  const token = (yield* fs.readFileString(file).pipe(Effect.mapError(unavailable))).trim();
  if (!SAFE_TOKEN.test(token)) {
    return yield* Effect.fail(unavailable());
  }
  return token;
});

export const prepareRemote = Effect.fn("RemoteBinding.prepare")(function* (
  binding: RemoteBinding,
  cwd: string,
  projectId?: ProjectId,
) {
  const token = yield* readValidatedRemoteToken(cwd, projectId);
  const diag = Option.getOrUndefined(yield* Effect.serviceOption(RemoteDiagnostics));
  return yield* Effect.tryPromise({
    try: () =>
      connectWorkspace(binding, token, undefined, {
        ...(projectId !== undefined ? { projectId } : {}),
        ...(diag !== undefined ? { diag } : {}),
      }),
    catch: unavailable,
  });
});

type RemoteWorkspaceInspection =
  | { readonly kind: "native" }
  | { readonly kind: "remote-invalid"; readonly detail: string }
  | {
      readonly kind: "remote-valid";
      readonly projectId: ProjectId;
      readonly cwd: string;
      readonly subRepo?: string | undefined;
      readonly binding: RemoteBinding;
    };

interface InspectRemoteWorkspaceCwdOptions {
  readonly allowSubRepo?: boolean | undefined;
}

function isSameOrInsidePath(path: Path.Path, root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function extractPlaceholderProjectId(candidate: string): ProjectId | undefined {
  const match = /(?:^|[\\/])\.zxcz-remote[\\/]([^\\/]+)/.exec(candidate);
  const projectId = match?.[1];
  return projectId && projectId !== "." && projectId !== ".."
    ? (projectId as ProjectId)
    : undefined;
}

export function isWindowsNetworkPath(value: string, path: Path.Path): boolean {
  return isUncPath(value) || (path.sep === "\\" && isNetworkPath(value));
}

function splitPathSegments(path: Path.Path, raw: string): string[] {
  return (path.sep === "\\" ? raw.split(/[\\/]+/) : raw.split(/\/+/)).filter(
    (segment) => segment.length > 0 && segment !== ".",
  );
}

function expandHomeIfPresent(value: string, homeDirectory: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homeDirectory;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const trimmedBase =
      homeDirectory !== "/" &&
      !/^[a-zA-Z]:[\\/]$/.test(homeDirectory) &&
      (homeDirectory.endsWith("/") || homeDirectory.endsWith("\\"))
        ? homeDirectory.slice(0, -1)
        : homeDirectory;
    const needsSep = !trimmedBase.endsWith("/") && !trimmedBase.endsWith("\\");
    return needsSep
      ? `${trimmedBase}${trimmed[1]!}${trimmed.slice(2)}`
      : `${trimmedBase}${trimmed.slice(2)}`;
  }
  return value;
}

type SafeReadLinkResult =
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "not-found" }
  | { readonly kind: "other" };

const safeReadLink = (
  fs: FileSystem.FileSystem,
  target: string,
): Effect.Effect<SafeReadLinkResult> =>
  typeof fs.readLink === "function"
    ? Effect.suspend(() => fs.readLink(target)).pipe(
        Effect.result,
        Effect.map((res): SafeReadLinkResult => {
          if (res._tag === "Success") return { kind: "link", target: res.success };
          const reasonTag = (res.failure as { readonly reason?: { readonly _tag?: string } })
            ?.reason?._tag;
          return reasonTag === "NotFound" ? { kind: "not-found" } : { kind: "other" };
        }),
        Effect.catchDefect(() => Effect.succeed<SafeReadLinkResult>({ kind: "other" })),
      )
    : Effect.succeed<SafeReadLinkResult>({ kind: "other" });

const safeRealPath = (fs: FileSystem.FileSystem, target: string) =>
  typeof fs.realPath === "function"
    ? Effect.suspend(() => fs.realPath(target)).pipe(
        Effect.option,
        Effect.catchDefect(() => Effect.succeed(Option.none<string>())),
      )
    : typeof fs.exists === "function"
      ? Effect.suspend(() => fs.exists(target)).pipe(
          Effect.map((exists) => (exists ? Option.some(target) : Option.none<string>())),
          Effect.orElseSucceed(() => Option.none<string>()),
          Effect.catchDefect(() => Effect.succeed(Option.none<string>())),
        )
      : Effect.succeed(Option.none<string>());

const MAX_SYMLINK_HOPS = 40;
const MAX_RESOLVE_STEPS = 4_096;

const resolveRealPathOrNearestAncestor = Effect.fn("RemoteBinding.resolveRealPath")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rawTargetPath: string,
) {
  if (rawTargetPath.length > MAX_RESOLVE_STEPS) {
    return {
      resolvedPath: rawTargetPath,
      exhausted: true,
      symlinkExhausted: false,
      hitNetworkPath: false,
    } as const;
  }
  const parsed = path.parse(rawTargetPath);
  let current = parsed.root || path.sep;
  const queue = splitPathSegments(path, rawTargetPath.slice(parsed.root.length));
  let hops = 0;
  let steps = 0;
  while (queue.length > 0) {
    steps += 1;
    if (steps > MAX_RESOLVE_STEPS) {
      return {
        resolvedPath: rawTargetPath,
        exhausted: true,
        symlinkExhausted: hops > 0,
        hitNetworkPath: false,
      } as const;
    }
    const segment = queue.shift()!;
    if (segment === "..") {
      current = path.dirname(current);
      continue;
    }
    const nextPath = path.join(current, segment);
    const linkRes = yield* safeReadLink(fs, nextPath);
    if (linkRes.kind === "link") {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        return {
          resolvedPath: rawTargetPath,
          exhausted: true,
          symlinkExhausted: true,
          hitNetworkPath: false,
        } as const;
      }
      const linkTarget = linkRes.target;
      if (isWindowsNetworkPath(linkTarget, path)) {
        return {
          resolvedPath: rawTargetPath,
          exhausted: false,
          symlinkExhausted: false,
          hitNetworkPath: true,
        } as const;
      }
      if (path.isAbsolute(linkTarget)) {
        const parsedLink = path.parse(linkTarget);
        if (isWindowsNetworkPath(parsedLink.root, path)) {
          return {
            resolvedPath: rawTargetPath,
            exhausted: false,
            symlinkExhausted: false,
            hitNetworkPath: true,
          } as const;
        }
        current =
          parsedLink.root === path.sep && path.sep === "\\"
            ? path.parse(current).root || parsedLink.root
            : parsedLink.root || path.sep;
        queue.unshift(...splitPathSegments(path, linkTarget.slice(parsedLink.root.length)));
      } else {
        queue.unshift(...splitPathSegments(path, linkTarget));
      }
      continue;
    }
    if (linkRes.kind === "not-found") {
      current = nextPath;
      continue;
    }
    const realNext = yield* safeRealPath(fs, nextPath);
    current = Option.isSome(realNext) ? realNext.value : nextPath;
  }
  return {
    resolvedPath: current,
    exhausted: false,
    symlinkExhausted: false,
    hitNetworkPath: false,
  } as const;
});

const hasRemotePlaceholderPrefix = Effect.fn("RemoteBinding.hasPlaceholderPrefix")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  rawTargetPath: string,
) {
  if (rawTargetPath.length > MAX_RESOLVE_STEPS) return true;
  const resolved = yield* resolveRealPathOrNearestAncestor(fs, path, rawTargetPath);
  return (
    resolved.symlinkExhausted ||
    resolved.hitNetworkPath ||
    isRemotePlaceholderPath(resolved.resolvedPath)
  );
});

export interface CapturedRemoteServices {
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly path: Option.Option<Path.Path>;
  readonly serverConfig: Option.Option<ServerConfig["Service"]>;
  readonly projectStore: Option.Option<ProjectStore.ProjectStoreV2["Service"]>;
  readonly remoteDiag?: Option.Option<RemoteDiagSink> | undefined;
  readonly homeDirectory?: string | undefined;
}

export const captureOptionalRemoteServices = (): Effect.Effect<CapturedRemoteServices> =>
  Effect.all({
    fileSystem: Effect.serviceOption(FileSystem.FileSystem),
    path: Effect.serviceOption(Path.Path),
    serverConfig: Effect.serviceOption(ServerConfig),
    projectStore: Effect.serviceOption(ProjectStore.ProjectStoreV2),
    remoteDiag: Effect.serviceOption(RemoteDiagnostics),
    homeDirectory: HostProcess.HomeDirectory,
  });

export const inspectRemoteWorkspaceCwd = Effect.fn("RemoteBinding.inspectCwd")(function* (
  rawInputCwd: string,
  captured?: CapturedRemoteServices | undefined,
  options?: InspectRemoteWorkspaceCwdOptions | undefined,
): Effect.fn.Return<RemoteWorkspaceInspection> {
  const fsOpt = Option.orElse(yield* Effect.serviceOption(FileSystem.FileSystem), () =>
    captured ? captured.fileSystem : Option.none(),
  );
  const pathOpt = Option.orElse(yield* Effect.serviceOption(Path.Path), () =>
    captured ? captured.path : Option.none(),
  );
  const configOpt = Option.orElse(yield* Effect.serviceOption(ServerConfig), () =>
    captured ? captured.serverConfig : Option.none(),
  );
  const projectsOpt = Option.orElse(yield* Effect.serviceOption(ProjectStore.ProjectStoreV2), () =>
    captured ? captured.projectStore : Option.none(),
  );

  const callHome = yield* HostProcess.HomeDirectory;
  const defaultHome = HostProcess.HomeDirectory.defaultValue();
  const effectiveHome = callHome !== defaultHome ? callHome : (captured?.homeDirectory ?? callHome);
  const rawCwd = expandHomeIfPresent(rawInputCwd, effectiveHome);

  if (Option.isNone(fsOpt) || Option.isNone(pathOpt) || Option.isNone(configOpt)) {
    return isRemotePlaceholderPath(rawInputCwd) || isRemotePlaceholderPath(rawCwd)
      ? { kind: "remote-invalid", detail: "Remote workspace configuration is unavailable." }
      : { kind: "native" };
  }

  const fs = fsOpt.value;
  const path = pathOpt.value;
  const networkPath = isWindowsNetworkPath(rawCwd, path);
  const normalizedCwd = networkPath ? rawCwd : path.resolve(rawCwd);
  const uncollapsedCwd = networkPath
    ? rawCwd
    : path.isAbsolute(rawCwd)
      ? rawCwd
      : `${path.resolve(".")}${path.sep}${rawCwd}`;
  const bindingsResult = yield* loadBindings().pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ServerConfig, configOpt.value),
    Effect.result,
  );
  if (bindingsResult._tag === "Failure") {
    return {
      kind: "remote-invalid",
      detail: "Remote workspace configuration is unreadable or invalid.",
    };
  }
  const bindings = bindingsResult.success;
  const hasBindings = Object.keys(bindings).length > 0;
  let realCwd = normalizedCwd;
  if (!networkPath && path.isAbsolute(uncollapsedCwd)) {
    const resolvedCwd = yield* resolveRealPathOrNearestAncestor(fs, path, uncollapsedCwd);
    if (resolvedCwd.hitNetworkPath) {
      return {
        kind: "remote-invalid",
        detail: "Workspace symlink targets an unsupported network path.",
      };
    }
    if (resolvedCwd.exhausted) {
      if (
        !resolvedCwd.symlinkExhausted &&
        !hasBindings &&
        !isRemotePlaceholderPath(rawInputCwd) &&
        !isRemotePlaceholderPath(rawCwd) &&
        !isRemotePlaceholderPath(normalizedCwd) &&
        !(yield* hasRemotePlaceholderPrefix(fs, path, uncollapsedCwd))
      ) {
        return { kind: "native" };
      }
      return {
        kind: "remote-invalid",
        detail: resolvedCwd.symlinkExhausted
          ? "Workspace path exceeds maximum symlink resolution depth."
          : "Workspace path exceeds maximum unresolved directory depth.",
      };
    }
    realCwd = resolvedCwd.resolvedPath;
  }
  const placeholderDetected =
    isRemotePlaceholderPath(rawInputCwd) ||
    isRemotePlaceholderPath(rawCwd) ||
    isRemotePlaceholderPath(normalizedCwd) ||
    isRemotePlaceholderPath(realCwd);
  if (!placeholderDetected && !hasBindings) {
    return { kind: "native" };
  }

  let matchedProject: ProjectStore.ProjectRow | undefined;
  if (Option.isSome(projectsOpt)) {
    const listResult = yield* projectsOpt.value.list({ includeDeleted: true }).pipe(Effect.result);
    if (listResult._tag === "Failure") {
      return {
        kind: "remote-invalid",
        detail: "Remote workspace project store is unavailable.",
      };
    }
    const allRows = listResult.success;
    const boundRealRoots = new Map<ProjectId, string>();
    for (const row of allRows) {
      if (Object.hasOwn(bindings, row.projectId) && !boundRealRoots.has(row.projectId)) {
        const expandedRowRoot = expandHomeIfPresent(row.workspaceRoot, effectiveHome);
        const root = isWindowsNetworkPath(expandedRowRoot, path)
          ? expandedRowRoot
          : path.resolve(expandedRowRoot);
        const uncollapsedRowRoot = isWindowsNetworkPath(expandedRowRoot, path)
          ? expandedRowRoot
          : path.isAbsolute(expandedRowRoot)
            ? expandedRowRoot
            : `${path.resolve(".")}${path.sep}${expandedRowRoot}`;
        const resolvedRoot =
          path.isAbsolute(root) && !isWindowsNetworkPath(expandedRowRoot, path)
            ? (yield* resolveRealPathOrNearestAncestor(fs, path, uncollapsedRowRoot)).resolvedPath
            : root;
        boundRealRoots.set(row.projectId, resolvedRoot);
      }
    }
    const rowMatches = (row: ProjectStore.ProjectRow) => {
      const root = path.resolve(expandHomeIfPresent(row.workspaceRoot, effectiveHome));
      const realRoot = boundRealRoots.get(row.projectId) ?? root;
      return (
        row.workspaceRoot === rawCwd ||
        row.workspaceRoot === rawInputCwd ||
        root === normalizedCwd ||
        root === realCwd ||
        realRoot === normalizedCwd ||
        realRoot === realCwd ||
        (Object.hasOwn(bindings, row.projectId) &&
          (isSameOrInsidePath(path, root, normalizedCwd) ||
            isSameOrInsidePath(path, root, realCwd) ||
            isSameOrInsidePath(path, realRoot, normalizedCwd) ||
            isSameOrInsidePath(path, realRoot, realCwd)))
      );
    };
    matchedProject =
      allRows.find(
        (row) =>
          row.deletedAt === null && Object.hasOwn(bindings, row.projectId) && rowMatches(row),
      ) ??
      allRows.find((row) => Object.hasOwn(bindings, row.projectId) && rowMatches(row)) ??
      allRows.find((row) => row.deletedAt === null && rowMatches(row)) ??
      allRows.find(rowMatches);
  }

  const resolvedProjectId =
    matchedProject?.projectId ??
    extractPlaceholderProjectId(realCwd) ??
    extractPlaceholderProjectId(normalizedCwd) ??
    extractPlaceholderProjectId(rawCwd);

  const boundInConfig =
    resolvedProjectId !== undefined && Object.hasOwn(bindings, resolvedProjectId);
  if (!placeholderDetected && !boundInConfig) {
    return { kind: "native" };
  }

  if (resolvedProjectId === undefined) {
    return { kind: "remote-invalid", detail: "Remote workspace placeholder path is invalid." };
  }
  const binding = normalizedBinding(bindings[resolvedProjectId]);
  if (!binding) {
    return {
      kind: "remote-invalid",
      detail: "Remote workspace binding is missing, retired, or invalid.",
    };
  }
  if (normalizedCwd !== realCwd) {
    return {
      kind: "remote-invalid",
      detail: "Remote workspace root must be an unescaped .zxcz-remote placeholder directory.",
    };
  }
  let placeholderRoot = normalizedCwd;
  let subRepo: string | undefined;
  if (!isValidPlaceholderPath(normalizedCwd, resolvedProjectId)) {
    const split =
      options?.allowSubRepo === true
        ? splitPlaceholderSubRepoPath(rawCwd, normalizedCwd, resolvedProjectId, path.sep)
        : null;
    if (!split) {
      return {
        kind: "remote-invalid",
        detail: "Remote workspace root must be an unescaped .zxcz-remote placeholder directory.",
      };
    }
    placeholderRoot = split.placeholderRoot;
    subRepo = split.subRepo;
  }
  if (
    matchedProject &&
    path.resolve(expandHomeIfPresent(matchedProject.workspaceRoot, effectiveHome)) !==
      placeholderRoot
  ) {
    return {
      kind: "remote-invalid",
      detail: "Remote workspace project root does not match its placeholder directory.",
    };
  }
  return {
    kind: "remote-valid",
    projectId: resolvedProjectId,
    cwd: placeholderRoot,
    ...(subRepo !== undefined ? { subRepo } : {}),
    binding,
  };
});

export const isRemoteThreadOrCwdTarget = Effect.fn("RemoteBinding.isRemoteThreadOrCwdTarget")(
  function* (input: {
    readonly thread?:
      | { readonly projectId: ProjectId; readonly worktreePath: string | null }
      | null
      | undefined;
    readonly cwd?: string | undefined;
    readonly worktreePath?: string | null | undefined;
    readonly captured?: CapturedRemoteServices | undefined;
  }) {
    if (isRemotePlaceholderPath(input.cwd) || isRemotePlaceholderPath(input.worktreePath)) {
      return true;
    }
    if (input.cwd !== undefined) {
      const inspected = yield* inspectRemoteWorkspaceCwd(input.cwd, input.captured);
      if (inspected.kind !== "native") return true;
    }
    if (typeof input.worktreePath === "string") {
      const inspected = yield* inspectRemoteWorkspaceCwd(input.worktreePath, input.captured);
      if (inspected.kind !== "native") return true;
    }
    if (!input.thread) return false;
    if (isRemotePlaceholderPath(input.thread.worktreePath)) return true;
    const fsOpt = Option.orElse(yield* Effect.serviceOption(FileSystem.FileSystem), () =>
      input.captured ? input.captured.fileSystem : Option.none(),
    );
    const pathOpt = Option.orElse(yield* Effect.serviceOption(Path.Path), () =>
      input.captured ? input.captured.path : Option.none(),
    );
    const configOpt = Option.orElse(yield* Effect.serviceOption(ServerConfig), () =>
      input.captured ? input.captured.serverConfig : Option.none(),
    );
    const projectsOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
      () => (input.captured ? input.captured.projectStore : Option.none()),
    );
    let projectRoot: string | undefined;
    if (Option.isSome(projectsOpt)) {
      const projectRow = yield* projectsOpt.value
        .get(input.thread.projectId, { includeDeleted: true })
        .pipe(Effect.result);
      if (projectRow._tag === "Failure") return true;
      projectRoot = Option.getOrUndefined(projectRow.success)?.workspaceRoot;
    }
    if (isRemotePlaceholderPath(projectRoot)) return true;
    if (Option.isNone(configOpt) || Option.isNone(fsOpt) || Option.isNone(pathOpt)) {
      return false;
    }
    const bindingsResult = yield* loadBindings().pipe(
      Effect.provideService(ServerConfig, configOpt.value),
      Effect.provideService(FileSystem.FileSystem, fsOpt.value),
      Effect.provideService(Path.Path, pathOpt.value),
      Effect.result,
    );
    if (bindingsResult._tag === "Failure") return true;
    if (
      isRemoteProjectOrPlaceholder(
        bindingsResult.success,
        input.thread.projectId,
        projectRoot,
        input.thread.worktreePath,
      )
    ) {
      return true;
    }
    if (typeof projectRoot === "string") {
      const rootInspected = yield* inspectRemoteWorkspaceCwd(projectRoot, input.captured);
      if (rootInspected.kind !== "native") return true;
    }
    return false;
  },
);
