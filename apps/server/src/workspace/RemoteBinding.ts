import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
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
import { type RemotePendingWorkState, type RemoteStopResult } from "./RemoteJobBridge.ts";
import {
  makeFileBackedRemoteRoutesOptions,
  type PersistedRemoteWorkspaceConnector,
  type PersistedUnsettledRemoteWorkspace,
  type RemoteRoutesOptions,
  type RemoteRoutesPersistence,
} from "./RemotePersistence.ts";
import { connectWorkspace, type RemoteWorkspaceProxy } from "./RemotePolicy.ts";

export { makeFileBackedRemoteRoutesOptions };

export const unavailable = () => ({ _tag: "RemoteWorkspaceUnavailable" as const });

const SAFE_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TOKEN = /^[\x21-\x7e]{1,2048}$/;
const MAX_TOKEN_FILE_BYTES = 4096;

const bindingSchema = Schema.Struct({
  workspaceKind: Schema.Literal("remote"),
  backend: Schema.Literal("mcp"),
  mcpEndpoint: Schema.Literal("http://127.0.0.1:18480/mcp"),
  remoteProject: Schema.String,
  runnerId: Schema.String,
  access: Schema.Literals(["write", "read-only"]),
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
  return kind === "agent" &&
    runner === value.runnerId &&
    project !== undefined &&
    isSafeSegment(project) &&
    rest.length === 0
    ? value
    : undefined;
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

export interface SelectBindingOptions {
  readonly delegated?: boolean | undefined;
  readonly parentMissing?: boolean | undefined;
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
  const projectRemote =
    binding !== undefined || Object.hasOwn(projects, projectId) || isRemotePlaceholderPath(cwd);
  if (options?.parentMissing && projectRemote) {
    throw new Error("Missing remote parent");
  }
  if (
    parentId !== null &&
    parentId !== projectId &&
    (projectRemote || Object.hasOwn(projects, parentId))
  )
    throw new Error("Remote target mismatch");
  if (!binding) {
    if (Object.hasOwn(projects, projectId) || isRemotePlaceholderPath(cwd))
      throw new Error("Missing remote binding");
    return undefined;
  }
  if (worktree || !isValidPlaceholderPath(cwd, projectId)) throw new Error("Invalid placeholder");
  const isChild = parentId !== null || options?.delegated === true;
  return isChild ? { ...binding, access: "read-only" as const } : binding;
}

type Proxy = RemoteWorkspaceProxy;
interface PersistedPendingWorkSnapshot {
  readonly activeJobIds: ReadonlyArray<string>;
  readonly ownedJobIds?: ReadonlyArray<string> | undefined;
  readonly contradictedJobIds?: ReadonlyArray<string> | undefined;
  readonly uncertainExecute: boolean;
  readonly uncertainMutation?: boolean | undefined;
  readonly uncertainMutationDeadlineMs?: number | undefined;
}

interface RouteEntry {
  readonly binding: RemoteBinding;
  readonly projectId: ProjectId | undefined;
  readonly cwd: string | undefined;
  readonly proxy: Proxy | undefined;
  persistedState: PersistedPendingWorkSnapshot | undefined;
  readonly lease: symbol;
  readonly ownerRunId: RunId | undefined;
  released: boolean;
  stopping: Promise<RemoteStopResult> | undefined;
  reconciling: Promise<RemoteStopResult> | undefined;
  unconfirmedStop: boolean;
  needsReconcile: boolean;
  unsubscribeStateChange: (() => void) | undefined;
}

interface RemoteBindMetadata {
  readonly projectId?: ProjectId | undefined;
  readonly cwd?: string | undefined;
}

interface RemoteReconcileSummary {
  readonly reconciled: number;
  readonly confirmed: number;
  readonly unconfirmed: number;
}

const DEFAULT_PERSISTED_MUTATION_GRACE_MS = 60_000;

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

const UNSETTLED_LOCK_ERROR =
  "Remote workspace busy: unsettled remote work from a previous run has not confirmed a terminal state.";
const CORRUPTED_STATE_LOCK_ERROR =
  "Remote workspace busy: persisted remote workspace state is unreadable.";

function persistedToPendingState(snapshot: PersistedPendingWorkSnapshot): RemotePendingWorkState {
  const hasSpecificWork =
    snapshot.activeJobIds.length > 0 ||
    (snapshot.contradictedJobIds?.length ?? 0) > 0 ||
    snapshot.uncertainMutation === true;
  return {
    activeJobIds: snapshot.activeJobIds,
    ...(snapshot.ownedJobIds && snapshot.ownedJobIds.length > 0
      ? { ownedJobIds: snapshot.ownedJobIds }
      : {}),
    ...(snapshot.contradictedJobIds && snapshot.contradictedJobIds.length > 0
      ? { contradictedJobIds: snapshot.contradictedJobIds }
      : {}),
    uncertainExecute: snapshot.uncertainExecute || !hasSpecificWork,
    ...(snapshot.uncertainMutation
      ? {
          uncertainMutation: true,
          uncertainMutationDeadlineMs: snapshot.uncertainMutationDeadlineMs ?? performance.now(),
        }
      : {}),
  };
}

function pendingStateToSnapshot(
  state: RemotePendingWorkState,
  fallbackUncertainExecute = false,
): PersistedPendingWorkSnapshot {
  const hasInFlightMutations = (state.inFlightMutations?.length ?? 0) > 0;
  const uncertainMutation = state.uncertainMutation === true || hasInFlightMutations;
  const uncertainMutationDeadlineMs =
    state.uncertainMutation && state.uncertainMutationDeadlineMs !== undefined
      ? state.uncertainMutationDeadlineMs
      : hasInFlightMutations
        ? performance.now() + DEFAULT_PERSISTED_MUTATION_GRACE_MS
        : undefined;
  return {
    activeJobIds: [...state.activeJobIds],
    ...(state.ownedJobIds && state.ownedJobIds.length > 0
      ? { ownedJobIds: [...state.ownedJobIds] }
      : {}),
    ...(state.contradictedJobIds && state.contradictedJobIds.length > 0
      ? { contradictedJobIds: [...state.contradictedJobIds] }
      : {}),
    uncertainExecute: state.uncertainExecute || fallbackUncertainExecute,
    ...(uncertainMutation ? { uncertainMutation: true } : {}),
    ...(uncertainMutation && uncertainMutationDeadlineMs !== undefined
      ? { uncertainMutationDeadlineMs }
      : {}),
  };
}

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

export function reconcileRemoteThreadEffect(
  routes: RemoteRoutes,
  thread: ThreadId,
): Effect.Effect<RemoteStopResult> {
  return Effect.tryPromise({
    try: () => routes.reconcileThread(thread),
    catch: () => UNCONFIRMED_STOP_RESULT,
  }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));
}

export function reconcileRemoteProjectEffect(
  routes: RemoteRoutes,
  remoteProject: string,
): Effect.Effect<RemoteStopResult> {
  return Effect.tryPromise({
    try: () => routes.reconcileProject(remoteProject),
    catch: () => UNCONFIRMED_STOP_RESULT,
  }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));
}

export function reconcilePersistedRemoteWorkspacesEffect(
  routes: RemoteRoutes,
): Effect.Effect<RemoteReconcileSummary> {
  return Effect.tryPromise({
    try: () => routes.reconcilePersisted(),
    catch: () => ({ reconciled: 0, confirmed: 0, unconfirmed: 0 }),
  }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));
}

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

export class RemoteRoutes {
  private readonly routes = new Map<ThreadId, RouteEntry | null>();
  private readonly pendingStopEntries = new Map<ThreadId, RouteEntry>();
  private readonly writers = new Map<string, symbol>();
  private readonly persistence: RemoteRoutesPersistence | undefined;
  private readonly connectPersisted: PersistedRemoteWorkspaceConnector | undefined;
  private corruptedPersistedState = false;

  constructor(options?: RemoteRoutesOptions) {
    this.persistence = options?.persistence;
    this.connectPersisted = options?.connectPersisted;
    this.loadPersistedState();
  }

  private loadPersistedState(): void {
    if (!this.persistence) return;
    let persistedEntries: ReadonlyArray<PersistedUnsettledRemoteWorkspace>;
    try {
      persistedEntries = this.persistence.load();
    } catch {
      this.corruptedPersistedState = true;
      return;
    }
    const seenThreads = new Set<ThreadId>();
    const seenProjects = new Set<string>();
    for (const persisted of persistedEntries) {
      const validBinding = normalizedBinding(persisted.binding);
      if (
        !validBinding ||
        validBinding.access !== "write" ||
        seenThreads.has(persisted.threadId) ||
        seenProjects.has(validBinding.remoteProject)
      ) {
        this.routes.clear();
        this.pendingStopEntries.clear();
        this.writers.clear();
        this.corruptedPersistedState = true;
        return;
      }
      seenThreads.add(persisted.threadId);
      seenProjects.add(validBinding.remoteProject);
      const hasSpecificWork =
        persisted.activeJobIds.length > 0 ||
        (persisted.contradictedJobIds?.length ?? 0) > 0 ||
        persisted.uncertainMutation === true;
      const lease = Symbol("remote-route-lease");
      const entry: RouteEntry = {
        binding: validBinding,
        projectId: persisted.projectId,
        cwd: persisted.cwd,
        proxy: undefined,
        persistedState: {
          activeJobIds: [...persisted.activeJobIds],
          ...(persisted.ownedJobIds && persisted.ownedJobIds.length > 0
            ? { ownedJobIds: [...persisted.ownedJobIds] }
            : {}),
          ...(persisted.contradictedJobIds && persisted.contradictedJobIds.length > 0
            ? { contradictedJobIds: [...persisted.contradictedJobIds] }
            : {}),
          uncertainExecute: persisted.uncertainExecute || !hasSpecificWork,
          ...(persisted.uncertainMutation
            ? {
                uncertainMutation: true,
                uncertainMutationDeadlineMs:
                  performance.now() + Math.max(0, persisted.uncertainMutationRemainingMs ?? 0),
              }
            : {}),
        },
        lease,
        ownerRunId: persisted.ownerRunId,
        released: true,
        stopping: undefined,
        reconciling: undefined,
        unconfirmedStop: persisted.unconfirmedStop,
        needsReconcile: true,
        unsubscribeStateChange: undefined,
      };
      this.routes.set(persisted.threadId, null);
      this.pendingStopEntries.set(persisted.threadId, entry);
      this.writers.set(validBinding.remoteProject, lease);
    }
  }

  private entryHasPendingWork(entry: RouteEntry): boolean {
    if (entry.proxy) {
      return Boolean(entry.proxy.hasPendingStopWork?.());
    }
    const persisted = entry.persistedState;
    if (!persisted || entry.binding.access !== "write") return false;
    return (
      persisted.activeJobIds.length > 0 ||
      (persisted.contradictedJobIds?.length ?? 0) > 0 ||
      persisted.uncertainExecute ||
      persisted.uncertainMutation === true
    );
  }

  private snapshotEntryPendingWork(entry: RouteEntry): PersistedPendingWorkSnapshot {
    if (entry.proxy) {
      const exported = entry.proxy.exportPendingState?.();
      if (exported) {
        return pendingStateToSnapshot(exported);
      }
      return {
        activeJobIds: [],
        uncertainExecute: Boolean(entry.proxy.hasPendingStopWork?.()),
      };
    }
    return (
      entry.persistedState ?? {
        activeJobIds: [],
        uncertainExecute: entry.unconfirmedStop || entry.needsReconcile,
      }
    );
  }

  private toPersistedRecord(
    threadId: ThreadId,
    entry: RouteEntry,
  ): PersistedUnsettledRemoteWorkspace {
    const snapshot = this.snapshotEntryPendingWork(entry);
    const remainingMs =
      snapshot.uncertainMutation && snapshot.uncertainMutationDeadlineMs !== undefined
        ? Math.max(0, Math.ceil(snapshot.uncertainMutationDeadlineMs - performance.now()))
        : undefined;
    return {
      threadId,
      binding: entry.binding,
      ...(entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      ...(entry.ownerRunId !== undefined ? { ownerRunId: entry.ownerRunId } : {}),
      activeJobIds: [...snapshot.activeJobIds],
      ...(snapshot.ownedJobIds && snapshot.ownedJobIds.length > 0
        ? { ownedJobIds: [...snapshot.ownedJobIds] }
        : {}),
      ...(snapshot.contradictedJobIds && snapshot.contradictedJobIds.length > 0
        ? { contradictedJobIds: [...snapshot.contradictedJobIds] }
        : {}),
      uncertainExecute: snapshot.uncertainExecute,
      ...(snapshot.uncertainMutation ? { uncertainMutation: true } : {}),
      ...(snapshot.uncertainMutation && remainingMs !== undefined
        ? { uncertainMutationRemainingMs: remainingMs }
        : {}),
      unconfirmedStop: entry.unconfirmedStop || entry.stopping !== undefined,
    };
  }

  private persistState(options?: { readonly throwOnFailure?: boolean }): void {
    if (this.corruptedPersistedState) {
      if (options?.throwOnFailure) {
        throw new Error(CORRUPTED_STATE_LOCK_ERROR);
      }
      return;
    }
    if (!this.persistence) return;
    const records: Array<PersistedUnsettledRemoteWorkspace> = [];
    const seenThreads = new Set<ThreadId>();
    const consider = (threadId: ThreadId, entry: RouteEntry) => {
      if (seenThreads.has(threadId) || entry.binding.access !== "write") return;
      seenThreads.add(threadId);
      const snapshot = this.snapshotEntryPendingWork(entry);
      const isUnsettled =
        entry.unconfirmedStop ||
        entry.needsReconcile ||
        entry.stopping !== undefined ||
        entry.reconciling !== undefined ||
        snapshot.activeJobIds.length > 0 ||
        (snapshot.contradictedJobIds?.length ?? 0) > 0 ||
        snapshot.uncertainExecute ||
        snapshot.uncertainMutation === true;
      if (!isUnsettled) return;
      records.push(this.toPersistedRecord(threadId, entry));
    };
    for (const [threadId, active] of this.routes.entries()) {
      if (active !== null) consider(threadId, active);
    }
    for (const [threadId, pending] of this.pendingStopEntries.entries()) {
      consider(threadId, pending);
    }
    if (options?.throwOnFailure) {
      this.persistence.save(records);
      return;
    }
    try {
      this.persistence.save(records);
    } catch {
      // Keep in-memory locks authoritative even if a post-dispatch disk flush fails transiently.
    }
  }

  private releaseSettledEntry(thread: ThreadId, entry: RouteEntry): void {
    entry.unsubscribeStateChange?.();
    entry.unsubscribeStateChange = undefined;
    if (this.pendingStopEntries.get(thread)?.lease === entry.lease) {
      this.pendingStopEntries.delete(thread);
    }
    if (
      entry.released &&
      entry.binding.access === "write" &&
      this.writers.get(entry.binding.remoteProject) === entry.lease
    ) {
      this.writers.delete(entry.binding.remoteProject);
    }
  }

  private findPendingWriterEntry(
    remoteProject: string,
  ): readonly [ThreadId, RouteEntry] | undefined {
    const writerLease = this.writers.get(remoteProject);
    if (writerLease === undefined) return undefined;
    for (const [thread, pending] of this.pendingStopEntries.entries()) {
      if (pending.binding.remoteProject === remoteProject && pending.lease === writerLease) {
        return [thread, pending] as const;
      }
    }
    return undefined;
  }

  get(thread: ThreadId): Proxy | null | undefined {
    const entry = this.routes.get(thread);
    return entry === undefined ? undefined : entry === null ? null : entry.proxy;
  }
  hasActiveRoute(thread: ThreadId): boolean {
    const entry = this.routes.get(thread);
    return entry !== undefined && entry !== null;
  }
  isKnownRemote(thread: ThreadId): boolean {
    return this.routes.has(thread);
  }
  needsReconcile(thread: ThreadId): boolean {
    this.pruneSettledPendingEntries();
    return this.pendingStopEntries.get(thread)?.needsReconcile === true;
  }
  hasUnreconciledWriter(remoteProject: string): boolean {
    this.pruneSettledPendingEntries();
    if (this.corruptedPersistedState) return true;
    const holder = this.findPendingWriterEntry(remoteProject);
    if (!holder) return false;
    const [, entry] = holder;
    return entry.needsReconcile || entry.unconfirmedStop || entry.proxy === undefined;
  }
  private pruneSettledPendingEntries(): void {
    let changed = false;
    for (const [thread, pending] of this.pendingStopEntries.entries()) {
      if (
        pending.released &&
        pending.stopping === undefined &&
        pending.reconciling === undefined &&
        !pending.unconfirmedStop &&
        !pending.needsReconcile &&
        !this.entryHasPendingWork(pending)
      ) {
        this.releaseSettledEntry(thread, pending);
        changed = true;
      }
    }
    if (changed) {
      this.persistState();
    }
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
    const active = this.routes.get(thread);
    const entry =
      (active !== undefined && active !== null ? active : undefined) ??
      this.pendingStopEntries.get(thread);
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
    if (active === undefined || active === null) return;
    if (
      active.stopping !== undefined ||
      active.reconciling !== undefined ||
      active.unconfirmedStop ||
      active.needsReconcile ||
      this.entryHasPendingWork(active)
    ) {
      return;
    }
    active.released = true;
    active.proxy?.fenceStop?.();
    active.proxy?.close();
    this.routes.set(thread, null);
    this.releaseSettledEntry(thread, active);
    this.persistState();
  }
  markRemote(thread: ThreadId): void {
    if (!this.routes.has(thread)) {
      this.routes.set(thread, null);
    }
  }
  private async runPersistedOperation(
    thread: ThreadId,
    entry: RouteEntry,
    mode: "reconcile" | "stop",
  ): Promise<RemoteStopResult> {
    if (!this.connectPersisted) {
      if (mode === "stop") entry.unconfirmedStop = true;
      entry.needsReconcile = true;
      this.persistState();
      return {
        attempted: true,
        confirmed: false,
        stoppedJobIds: [],
        detail:
          mode === "stop"
            ? "Remote runner reconciliation is unavailable; could not confirm that running jobs stopped."
            : "Remote runner reconciliation is unavailable; could not confirm workspace is idle.",
      };
    }
    const record = this.toPersistedRecord(thread, entry);
    let tempProxy: Proxy;
    try {
      tempProxy = await this.connectPersisted(record);
    } catch {
      if (mode === "stop") entry.unconfirmedStop = true;
      entry.needsReconcile = true;
      this.persistState();
      return {
        attempted: true,
        confirmed: false,
        stoppedJobIds: [],
        detail:
          mode === "stop"
            ? "Remote runner is unreachable; could not confirm that running jobs stopped."
            : "Remote runner is unreachable; could not reconcile unsettled remote workspace.",
      };
    }
    try {
      const snapshot = this.snapshotEntryPendingWork(entry);
      tempProxy.adoptPendingState?.(persistedToPendingState(snapshot));
      tempProxy.fenceStop?.();
      let result: RemoteStopResult;
      if (mode === "stop") {
        result = tempProxy.stopJobs ? await tempProxy.stopJobs() : NOOP_STOP_RESULT;
      } else {
        result = tempProxy.reconcilePendingWork
          ? await tempProxy.reconcilePendingWork()
          : tempProxy.stopJobs
            ? await tempProxy.stopJobs()
            : NOOP_STOP_RESULT;
        if (!result.confirmed && entry.unconfirmedStop && tempProxy.stopJobs) {
          result = await tempProxy.stopJobs();
        }
      }
      const exported = tempProxy.exportPendingState?.();
      if (exported) {
        entry.persistedState = pendingStateToSnapshot(exported);
      } else if (result.confirmed) {
        entry.persistedState = undefined;
      }
      const stillPending = this.entryHasPendingWork(entry);
      const confirmedClean = result.confirmed && !stillPending;
      if (confirmedClean) {
        entry.unconfirmedStop = false;
        entry.needsReconcile = false;
        entry.persistedState = undefined;
        this.releaseSettledEntry(thread, entry);
        this.persistState();
        return result;
      }
      if (mode === "stop") entry.unconfirmedStop = true;
      entry.needsReconcile = true;
      this.persistState();
      return {
        ...result,
        confirmed: false,
        detail: result.detail ?? "Remote workspace still has pending work.",
      };
    } catch {
      if (mode === "stop") entry.unconfirmedStop = true;
      entry.needsReconcile = true;
      this.persistState();
      return UNCONFIRMED_STOP_RESULT;
    } finally {
      tempProxy.close();
    }
  }
  private reconcileRouteEntry(thread: ThreadId, entry: RouteEntry): Promise<RemoteStopResult> {
    if (entry.stopping) return entry.stopping;
    if (entry.reconciling) return entry.reconciling;
    if (entry.proxy) {
      if (!entry.needsReconcile && !entry.unconfirmedStop && !this.entryHasPendingWork(entry)) {
        return Promise.resolve(NOOP_STOP_RESULT);
      }
      if (entry.unconfirmedStop) {
        return this.stopRouteEntry(thread, entry);
      }
      const proxy = entry.proxy;
      entry.reconciling = (
        proxy.reconcilePendingWork
          ? proxy.reconcilePendingWork()
          : proxy.stopJobs
            ? proxy.stopJobs()
            : Promise.resolve(NOOP_STOP_RESULT)
      )
        .catch(() => UNCONFIRMED_STOP_RESULT)
        .then((result) => {
          entry.reconciling = undefined;
          const stillPending = this.entryHasPendingWork(entry);
          const confirmedClean = result.confirmed && !stillPending;
          entry.needsReconcile = !confirmedClean;
          if (confirmedClean) {
            entry.unconfirmedStop = false;
            if (entry.released) {
              this.releaseSettledEntry(thread, entry);
            }
            this.persistState();
            return result;
          }
          this.persistState();
          return {
            ...result,
            confirmed: false,
            detail: result.detail ?? "Remote workspace still has pending work.",
          };
        })
        .finally(() => {
          entry.reconciling = undefined;
        });
      return entry.reconciling;
    }
    entry.reconciling = this.runPersistedOperation(thread, entry, "reconcile").finally(() => {
      entry.reconciling = undefined;
    });
    return entry.reconciling;
  }
  private stopRouteEntry(thread: ThreadId, entry: RouteEntry): Promise<RemoteStopResult> {
    entry.proxy?.fenceStop?.();
    if (!entry.stopping) {
      if (!entry.proxy) {
        const waitForReconcile = entry.reconciling;
        entry.stopping = (
          waitForReconcile
            ? waitForReconcile
                .catch(() => UNCONFIRMED_STOP_RESULT)
                .then((reconcileResult) =>
                  reconcileResult.confirmed &&
                  !entry.needsReconcile &&
                  !this.entryHasPendingWork(entry)
                    ? reconcileResult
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
      entry.stopping = (proxy.stopJobs ? proxy.stopJobs() : Promise.resolve(NOOP_STOP_RESULT))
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
          entry.needsReconcile = !confirmedClean;
          if (confirmedClean) {
            if (entry.released) {
              this.releaseSettledEntry(thread, entry);
            } else if (this.pendingStopEntries.get(thread)?.lease === entry.lease) {
              this.pendingStopEntries.delete(thread);
            }
            this.persistState();
            return result;
          }
          this.persistState();
          return {
            ...result,
            confirmed: false,
            detail: result.detail ?? "Remote workspace still has pending work.",
          };
        })
        .finally(() => {
          entry.stopping = undefined;
        });
      this.persistState();
    }
    return entry.stopping;
  }
  async reconcileThread(thread: ThreadId): Promise<RemoteStopResult> {
    this.pruneSettledPendingEntries();
    if (this.corruptedPersistedState) {
      return {
        attempted: true,
        confirmed: false,
        stoppedJobIds: [],
        detail: CORRUPTED_STATE_LOCK_ERROR,
      };
    }
    const pending = this.pendingStopEntries.get(thread);
    if (!pending) return NOOP_STOP_RESULT;
    return this.reconcileRouteEntry(thread, pending);
  }
  async reconcileProject(remoteProject: string): Promise<RemoteStopResult> {
    this.pruneSettledPendingEntries();
    if (this.corruptedPersistedState) {
      return {
        attempted: true,
        confirmed: false,
        stoppedJobIds: [],
        detail: CORRUPTED_STATE_LOCK_ERROR,
      };
    }
    const holder = this.findPendingWriterEntry(remoteProject);
    if (!holder) return NOOP_STOP_RESULT;
    const [thread, entry] = holder;
    if (!entry.needsReconcile && !entry.unconfirmedStop && entry.proxy !== undefined) {
      return NOOP_STOP_RESULT;
    }
    return this.reconcileRouteEntry(thread, entry);
  }
  async reconcilePersisted(): Promise<RemoteReconcileSummary> {
    this.pruneSettledPendingEntries();
    const candidates = Array.from(this.pendingStopEntries.entries()).filter(
      ([, entry]) => entry.needsReconcile || entry.unconfirmedStop || entry.proxy === undefined,
    );
    let confirmed = 0;
    let unconfirmed = 0;
    for (const [thread, entry] of candidates) {
      const result = await this.reconcileRouteEntry(thread, entry);
      if (result.confirmed) confirmed += 1;
      else unconfirmed += 1;
    }
    return { reconciled: candidates.length, confirmed, unconfirmed };
  }
  async prepareStop(thread: ThreadId): Promise<RemoteStopResult> {
    this.pruneSettledPendingEntries();
    const active = this.routes.get(thread);
    const entry =
      (active !== undefined && active !== null ? active : undefined) ??
      this.pendingStopEntries.get(thread);
    return entry ? this.stopRouteEntry(thread, entry) : NOOP_STOP_RESULT;
  }
  async prepareStopIfOwned(
    thread: ThreadId,
    predicate: (ownerRunId: RunId | undefined) => boolean,
  ): Promise<RemoteOwnedStopResult> {
    this.pruneSettledPendingEntries();
    const active = this.routes.get(thread);
    const entry =
      (active !== undefined && active !== null ? active : undefined) ??
      this.pendingStopEntries.get(thread);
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
    const active = this.routes.get(thread);
    const entry =
      (active !== undefined && active !== null ? active : undefined) ??
      this.pendingStopEntries.get(thread);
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
  bind(
    thread: ThreadId,
    binding: RemoteBinding,
    proxy: Proxy,
    ownerRunId?: RunId,
    metadata?: RemoteBindMetadata,
  ) {
    this.pruneSettledPendingEntries();
    const target = binding.remoteProject;
    if (this.corruptedPersistedState && binding.access === "write") {
      throw new Error(CORRUPTED_STATE_LOCK_ERROR);
    }
    const current = this.routes.get(thread);
    const priorPending = this.pendingStopEntries.get(thread);
    if (current !== undefined && current !== null) {
      throw new Error("Remote workspace busy");
    }
    if (
      priorPending !== undefined &&
      (priorPending.binding.remoteProject !== target ||
        priorPending.stopping !== undefined ||
        priorPending.reconciling !== undefined ||
        priorPending.unconfirmedStop ||
        priorPending.needsReconcile ||
        binding.access !== "write")
    ) {
      throw new Error(
        priorPending.needsReconcile || priorPending.proxy === undefined
          ? UNSETTLED_LOCK_ERROR
          : "Remote workspace busy",
      );
    }
    const writerLease = this.writers.get(target);
    const writerOwnedByPriorSameThread =
      priorPending !== undefined &&
      (writerLease === undefined || writerLease === priorPending.lease);
    if (binding.access === "write" && writerLease !== undefined && !writerOwnedByPriorSameThread) {
      const pendingHolder = this.findPendingWriterEntry(target)?.[1];
      throw new Error(
        pendingHolder && (pendingHolder.needsReconcile || pendingHolder.proxy === undefined)
          ? UNSETTLED_LOCK_ERROR
          : "Remote workspace busy",
      );
    }
    if (priorPending !== undefined) {
      priorPending.unsubscribeStateChange?.();
      priorPending.unsubscribeStateChange = undefined;
      const pendingState = priorPending.proxy?.exportPendingState?.();
      if (pendingState) {
        proxy.adoptPendingState?.(pendingState);
      }
      this.pendingStopEntries.delete(thread);
    }
    const lease = Symbol("remote-route-lease");
    if (binding.access === "write") {
      this.writers.set(target, lease);
    }
    const entry: RouteEntry = {
      binding,
      projectId: metadata?.projectId,
      cwd: metadata?.cwd,
      proxy,
      persistedState: undefined,
      lease,
      ownerRunId,
      released: false,
      stopping: undefined,
      reconciling: undefined,
      unconfirmedStop: false,
      needsReconcile: false,
      unsubscribeStateChange: undefined,
    };
    entry.unsubscribeStateChange = proxy.onStateChange?.((options) => {
      this.persistState({ throwOnFailure: options?.requireDurable === true });
    });
    this.routes.set(thread, entry);
    if (this.entryHasPendingWork(entry)) {
      try {
        this.persistState({ throwOnFailure: true });
      } catch (error) {
        entry.unsubscribeStateChange?.();
        entry.unsubscribeStateChange = undefined;
        this.routes.set(thread, null);
        if (priorPending !== undefined) {
          this.pendingStopEntries.set(thread, priorPending);
          if (priorPending.binding.access === "write") {
            this.writers.set(target, priorPending.lease);
          }
        } else if (binding.access === "write" && this.writers.get(target) === lease) {
          this.writers.delete(target);
        }
        throw error;
      }
    }
    return () => {
      if (entry.released) return;
      entry.released = true;
      proxy.fenceStop?.();
      proxy.close();
      // Only clear if this lease still owns the route/writer lock so stale attempts cannot evict newer ones.
      if (this.routes.get(thread)?.lease === lease) this.routes.set(thread, null);
      const hasPending = Boolean(proxy.hasPendingStopWork?.()) || entry.unconfirmedStop;
      if (hasPending || entry.stopping || entry.reconciling) {
        this.pendingStopEntries.set(thread, entry);
      } else {
        entry.unsubscribeStateChange?.();
        entry.unsubscribeStateChange = undefined;
      }
      // Keep the exclusive writer lock until active/unconfirmed remote work settles cleanly.
      if (
        !entry.stopping &&
        !entry.reconciling &&
        !hasPending &&
        entry.binding.access === "write" &&
        this.writers.get(target) === lease
      ) {
        this.writers.delete(target);
      }
      this.persistState();
    };
  }
}

export const readValidatedRemoteToken = Effect.fn("RemoteBinding.validateTarget")(function* (
  cwd: string,
  projectId?: ProjectId,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { secretsDir } = yield* ServerConfig;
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
  return yield* Effect.tryPromise({
    try: () => connectWorkspace(binding, token),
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
      readonly binding: RemoteBinding;
    };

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
  readonly homeDirectory?: string | undefined;
}

export const captureOptionalRemoteServices = (): Effect.Effect<CapturedRemoteServices> =>
  Effect.all({
    fileSystem: Effect.serviceOption(FileSystem.FileSystem),
    path: Effect.serviceOption(Path.Path),
    serverConfig: Effect.serviceOption(ServerConfig),
    projectStore: Effect.serviceOption(ProjectStore.ProjectStoreV2),
    homeDirectory: HostProcess.HomeDirectory,
  });

export const inspectRemoteWorkspaceCwd = Effect.fn("RemoteBinding.inspectCwd")(function* (
  rawInputCwd: string,
  captured?: CapturedRemoteServices | undefined,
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
  if (!isValidPlaceholderPath(normalizedCwd, resolvedProjectId) || normalizedCwd !== realCwd) {
    return {
      kind: "remote-invalid",
      detail: "Remote workspace root must be an unescaped .zxcz-remote placeholder directory.",
    };
  }
  if (
    matchedProject &&
    path.resolve(expandHomeIfPresent(matchedProject.workspaceRoot, effectiveHome)) !== normalizedCwd
  ) {
    return {
      kind: "remote-invalid",
      detail: "Remote workspace project root does not match its placeholder directory.",
    };
  }
  return {
    kind: "remote-valid",
    projectId: resolvedProjectId,
    cwd: normalizedCwd,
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
