import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { isNetworkPath } from "@t3tools/shared/path";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerConfig } from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { type RemoteStopResult } from "./RemoteJobBridge.ts";
import { connectWorkspace, type RemoteWorkspaceProxy } from "./RemotePolicy.ts";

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
interface RouteEntry {
  readonly binding: RemoteBinding;
  readonly proxy: Proxy;
  readonly lease: symbol;
  readonly ownerRunId: RunId | undefined;
  released: boolean;
  stopping: Promise<RemoteStopResult> | undefined;
  unconfirmedStop: boolean;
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

export function prepareRemoteStopEffect(
  routes: RemoteRoutes,
  thread: ThreadId,
): Effect.Effect<RemoteStopResult> {
  return Effect.tryPromise({
    try: () => routes.prepareStop(thread),
    catch: () => UNCONFIRMED_STOP_RESULT,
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
  private pruneSettledPendingEntries(): void {
    for (const [thread, pending] of this.pendingStopEntries.entries()) {
      if (
        pending.released &&
        pending.stopping === undefined &&
        !pending.unconfirmedStop &&
        !pending.proxy.hasPendingStopWork?.()
      ) {
        this.pendingStopEntries.delete(thread);
        if (
          pending.binding.access === "write" &&
          this.writers.get(pending.binding.remoteProject) === pending.lease
        ) {
          this.writers.delete(pending.binding.remoteProject);
        }
      }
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
      ? Boolean(entry.proxy.hasPendingStopWork?.()) ||
          entry.unconfirmedStop ||
          entry.stopping !== undefined
      : false;
  }
  retireConfirmedRoute(thread: ThreadId): void {
    const active = this.routes.get(thread);
    if (active === undefined || active === null) return;
    if (
      active.stopping !== undefined ||
      active.unconfirmedStop ||
      Boolean(active.proxy.hasPendingStopWork?.())
    ) {
      return;
    }
    active.released = true;
    active.proxy.fenceStop?.();
    active.proxy.close();
    this.routes.set(thread, null);
    if (this.pendingStopEntries.get(thread)?.lease === active.lease) {
      this.pendingStopEntries.delete(thread);
    }
    if (
      active.binding.access === "write" &&
      this.writers.get(active.binding.remoteProject) === active.lease
    ) {
      this.writers.delete(active.binding.remoteProject);
    }
  }
  markRemote(thread: ThreadId): void {
    if (!this.routes.has(thread)) {
      this.routes.set(thread, null);
    }
  }
  private stopRouteEntry(thread: ThreadId, entry: RouteEntry): Promise<RemoteStopResult> {
    entry.proxy.fenceStop?.();
    if (!entry.stopping) {
      entry.stopping = (
        entry.proxy.stopJobs ? entry.proxy.stopJobs() : Promise.resolve(NOOP_STOP_RESULT)
      )
        .catch((): RemoteStopResult => ({
          attempted: true,
          confirmed: false,
          stoppedJobIds: [],
          detail: "Remote runner did not confirm that running jobs stopped.",
        }))
        .then((result) => {
          entry.stopping = undefined;
          const stillPending = Boolean(entry.proxy.hasPendingStopWork?.());
          const confirmedClean = result.confirmed && !stillPending;
          entry.unconfirmedStop = !confirmedClean;
          if (confirmedClean) {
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
            return result;
          }
          return {
            ...result,
            confirmed: false,
            detail: result.detail ?? "Remote workspace still has pending work.",
          };
        })
        .finally(() => {
          entry.stopping = undefined;
        });
    }
    return entry.stopping;
  }
  async prepareStop(thread: ThreadId): Promise<RemoteStopResult> {
    this.pruneSettledPendingEntries();
    const active = this.routes.get(thread);
    const entry =
      (active !== undefined && active !== null ? active : undefined) ??
      this.pendingStopEntries.get(thread);
    return entry ? this.stopRouteEntry(thread, entry) : NOOP_STOP_RESULT;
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
      Boolean(pending.proxy.hasPendingStopWork?.()) ||
      pending.unconfirmedStop ||
      pending.stopping !== undefined
    );
  }
  prepareIdleStop(thread: ThreadId, expectedRunId?: RunId): Promise<RemoteStopResult> | undefined {
    if (!this.hasIdleStopTarget(thread, expectedRunId)) return undefined;
    const pending = this.pendingStopEntries.get(thread);
    return pending ? this.stopRouteEntry(thread, pending) : undefined;
  }
  bind(thread: ThreadId, binding: RemoteBinding, proxy: Proxy, ownerRunId?: RunId) {
    this.pruneSettledPendingEntries();
    const target = binding.remoteProject;
    const current = this.routes.get(thread);
    const priorPending = this.pendingStopEntries.get(thread);
    if (current !== undefined && current !== null) {
      throw new Error("Remote workspace busy");
    }
    if (
      priorPending !== undefined &&
      (priorPending.binding.remoteProject !== target ||
        priorPending.stopping !== undefined ||
        priorPending.unconfirmedStop ||
        binding.access !== "write")
    ) {
      throw new Error("Remote workspace busy");
    }
    const writerLease = this.writers.get(target);
    const writerOwnedByPriorSameThread =
      priorPending !== undefined &&
      (writerLease === undefined || writerLease === priorPending.lease);
    if (binding.access === "write" && writerLease !== undefined && !writerOwnedByPriorSameThread) {
      throw new Error("Remote workspace busy");
    }
    if (priorPending !== undefined) {
      const pendingState = priorPending.proxy.exportPendingState?.();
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
      proxy,
      lease,
      ownerRunId,
      released: false,
      stopping: undefined,
      unconfirmedStop: false,
    };
    this.routes.set(thread, entry);
    return () => {
      if (entry.released) return;
      entry.released = true;
      proxy.fenceStop?.();
      proxy.close();
      // Only clear if this lease still owns the route/writer lock so stale attempts cannot evict newer ones.
      if (this.routes.get(thread)?.lease === lease) this.routes.set(thread, null);
      const hasPending = Boolean(proxy.hasPendingStopWork?.()) || entry.unconfirmedStop;
      if (hasPending || entry.stopping) {
        this.pendingStopEntries.set(thread, entry);
      }
      // Keep the exclusive writer lock until active/unconfirmed remote work settles cleanly.
      if (
        !entry.stopping &&
        !hasPending &&
        entry.binding.access === "write" &&
        this.writers.get(target) === lease
      ) {
        this.writers.delete(target);
      }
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

const resolveDanglingPlaceholderTarget = Effect.fn(
  "RemoteBinding.resolveDanglingPlaceholderTarget",
)(function* (fs: FileSystem.FileSystem, path: Path.Path, targetPath: string) {
  let candidate = targetPath;
  const visited = new Set<string>([path.resolve(targetPath)]);
  let traversedSymlink = false;
  for (let hop = 0; hop < 40; hop += 1) {
    if (isRemotePlaceholderPath(candidate)) {
      return { kind: "placeholder", resolvedPath: candidate } as const;
    }
    const real = yield* fs.realPath(candidate).pipe(Effect.option);
    if (Option.isSome(real)) {
      return isRemotePlaceholderPath(real.value)
        ? ({ kind: "placeholder", resolvedPath: real.value } as const)
        : ({ kind: "none" } as const);
    }
    const rawLink = yield* fs.readLink(candidate).pipe(Effect.option);
    if (Option.isSome(rawLink)) {
      traversedSymlink = true;
      const linkDir = path.dirname(candidate);
      const baseDir = path.isAbsolute(rawLink.value)
        ? linkDir
        : Option.getOrElse(yield* fs.realPath(linkDir).pipe(Effect.option), () => linkDir);
      const next = path.resolve(baseDir, rawLink.value);
      if (isRemotePlaceholderPath(rawLink.value) || isRemotePlaceholderPath(next)) {
        return { kind: "placeholder", resolvedPath: next } as const;
      }
      if (visited.has(next)) {
        return { kind: "symlink-exhausted" } as const;
      }
      visited.add(next);
      candidate = next;
      continue;
    }
    let anc = path.dirname(candidate);
    const trailing = [path.basename(candidate)];
    let advanced = false;
    for (let depth = 0; depth < 64; depth += 1) {
      const realAnc = yield* fs.realPath(anc).pipe(Effect.option);
      if (Option.isSome(realAnc)) {
        const reconstructed = path.join(realAnc.value, ...trailing.toReversed());
        return isRemotePlaceholderPath(reconstructed)
          ? ({ kind: "placeholder", resolvedPath: reconstructed } as const)
          : ({ kind: "none" } as const);
      }
      const ancLink = yield* fs.readLink(anc).pipe(Effect.option);
      if (Option.isSome(ancLink)) {
        traversedSymlink = true;
        const ancDir = path.dirname(anc);
        const ancBaseDir = path.isAbsolute(ancLink.value)
          ? ancDir
          : Option.getOrElse(yield* fs.realPath(ancDir).pipe(Effect.option), () => ancDir);
        const resolvedAnc = path.resolve(ancBaseDir, ancLink.value);
        const reconstructed = path.join(resolvedAnc, ...trailing.toReversed());
        if (
          isRemotePlaceholderPath(ancLink.value) ||
          isRemotePlaceholderPath(resolvedAnc) ||
          isRemotePlaceholderPath(reconstructed)
        ) {
          return { kind: "placeholder", resolvedPath: reconstructed } as const;
        }
        if (visited.has(reconstructed)) {
          return { kind: "symlink-exhausted" } as const;
        }
        visited.add(reconstructed);
        candidate = reconstructed;
        advanced = true;
        break;
      }
      const parent = path.dirname(anc);
      if (parent === anc) {
        return traversedSymlink
          ? ({ kind: "symlink-exhausted" } as const)
          : ({ kind: "none" } as const);
      }
      trailing.push(path.basename(anc));
      anc = parent;
    }
    if (!advanced) {
      return traversedSymlink
        ? ({ kind: "symlink-exhausted" } as const)
        : ({ kind: "none" } as const);
    }
  }
  return traversedSymlink ? ({ kind: "symlink-exhausted" } as const) : ({ kind: "none" } as const);
});

const resolveRealPathOrNearestAncestor = Effect.fn("RemoteBinding.resolveRealPath")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  targetPath: string,
) {
  let current = targetPath;
  const trailingSegments: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    const resolved = yield* fs.realPath(current).pipe(Effect.option);
    if (Option.isSome(resolved)) {
      return {
        resolvedPath:
          trailingSegments.length === 0
            ? resolved.value
            : path.join(resolved.value, ...trailingSegments.toReversed()),
        exhausted: false,
        symlinkExhausted: false,
      } as const;
    }
    const placeholderTarget = yield* resolveDanglingPlaceholderTarget(fs, path, current);
    if (placeholderTarget.kind === "placeholder") {
      return {
        resolvedPath:
          trailingSegments.length === 0
            ? placeholderTarget.resolvedPath
            : path.join(placeholderTarget.resolvedPath, ...trailingSegments.toReversed()),
        exhausted: false,
        symlinkExhausted: false,
      } as const;
    }
    if (placeholderTarget.kind === "symlink-exhausted") {
      return { resolvedPath: targetPath, exhausted: true, symlinkExhausted: true } as const;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return { resolvedPath: targetPath, exhausted: false, symlinkExhausted: false } as const;
    }
    trailingSegments.push(path.basename(current));
    current = parent;
  }
  return { resolvedPath: targetPath, exhausted: true, symlinkExhausted: false } as const;
});

const hasRemotePlaceholderPrefix = Effect.fn("RemoteBinding.hasPlaceholderPrefix")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  normalizedCwd: string,
) {
  if (normalizedCwd.length > 4_096) return true;
  const parsed = path.parse(normalizedCwd);
  const segments = normalizedCwd.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root || path.sep;
  let deepestReal: string | undefined;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const resolved = yield* fs.realPath(cursor).pipe(Effect.option);
    if (Option.isNone(resolved)) {
      const placeholderTarget = yield* resolveDanglingPlaceholderTarget(fs, path, cursor);
      if (placeholderTarget.kind !== "none") {
        return true;
      }
      return (
        deepestReal !== undefined &&
        (isRemotePlaceholderPath(deepestReal) ||
          isRemotePlaceholderPath(path.join(deepestReal, segment)))
      );
    }
    deepestReal = resolved.value;
    if (isRemotePlaceholderPath(deepestReal)) return true;
  }
  return false;
});

export interface CapturedRemoteServices {
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly path: Option.Option<Path.Path>;
  readonly serverConfig: Option.Option<ServerConfig["Service"]>;
  readonly projectStore: Option.Option<ProjectStore.ProjectStoreV2["Service"]>;
}

export const captureOptionalRemoteServices = (): Effect.Effect<CapturedRemoteServices> =>
  Effect.all({
    fileSystem: Effect.serviceOption(FileSystem.FileSystem),
    path: Effect.serviceOption(Path.Path),
    serverConfig: Effect.serviceOption(ServerConfig),
    projectStore: Effect.serviceOption(ProjectStore.ProjectStoreV2),
  });

export const inspectRemoteWorkspaceCwd = Effect.fn("RemoteBinding.inspectCwd")(function* (
  rawCwd: string,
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

  if (Option.isNone(fsOpt) || Option.isNone(pathOpt) || Option.isNone(configOpt)) {
    return isRemotePlaceholderPath(rawCwd)
      ? { kind: "remote-invalid", detail: "Remote workspace configuration is unavailable." }
      : { kind: "native" };
  }

  const fs = fsOpt.value;
  const path = pathOpt.value;
  const networkPath = isNetworkPath(rawCwd);
  const normalizedCwd = networkPath ? rawCwd : path.resolve(rawCwd);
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
  if (!networkPath && path.isAbsolute(normalizedCwd)) {
    const resolvedCwd = yield* resolveRealPathOrNearestAncestor(fs, path, normalizedCwd);
    if (resolvedCwd.exhausted) {
      if (
        !resolvedCwd.symlinkExhausted &&
        !hasBindings &&
        !isRemotePlaceholderPath(rawCwd) &&
        !isRemotePlaceholderPath(normalizedCwd) &&
        !(yield* hasRemotePlaceholderPrefix(fs, path, normalizedCwd))
      ) {
        return { kind: "native" };
      }
      return {
        kind: "remote-invalid",
        detail: "Workspace path exceeds maximum unresolved directory depth.",
      };
    }
    realCwd = resolvedCwd.resolvedPath;
  }
  const placeholderDetected =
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
        const root = path.resolve(row.workspaceRoot);
        const resolvedRoot =
          path.isAbsolute(root) && !isNetworkPath(root)
            ? (yield* resolveRealPathOrNearestAncestor(fs, path, root)).resolvedPath
            : root;
        boundRealRoots.set(row.projectId, resolvedRoot);
      }
    }
    const rowMatches = (row: ProjectStore.ProjectRow) => {
      const root = path.resolve(row.workspaceRoot);
      const realRoot = boundRealRoots.get(row.projectId) ?? root;
      return (
        row.workspaceRoot === rawCwd ||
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
  if (matchedProject && path.resolve(matchedProject.workspaceRoot) !== normalizedCwd) {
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
    return isRemoteProjectOrPlaceholder(
      bindingsResult.success,
      input.thread.projectId,
      projectRoot,
      input.thread.worktreePath,
    );
  },
);
