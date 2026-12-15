import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerConfig } from "../config.ts";
import { connectWorkspace } from "./RemotePolicy.ts";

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
  Schema.fromJsonString(Schema.Struct({ projects: Schema.Record(Schema.String, Schema.Unknown) })),
);

function isSafeSegment(value: string): boolean {
  return SAFE_SEGMENT.test(value) && !value.includes("..");
}

export function isRemotePlaceholderPath(cwd: string | null | undefined): boolean {
  return typeof cwd === "string" && cwd.split(/[\\/]/).includes(".zxcz-remote");
}

export function isValidPlaceholderPath(cwd: string | undefined, projectId: string): boolean {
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
  return raw === undefined ? ({} as Record<string, unknown>) : (yield* decode(raw)).projects;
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

type Proxy = Awaited<ReturnType<typeof connectWorkspace>>;
interface RouteEntry {
  readonly proxy: Proxy;
  readonly lease: symbol;
}

export class RemoteRoutes {
  private readonly routes = new Map<ThreadId, RouteEntry | null>();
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
  markRemote(thread: ThreadId): void {
    if (!this.routes.has(thread)) {
      this.routes.set(thread, null);
    }
  }
  bind(thread: ThreadId, binding: RemoteBinding, proxy: Proxy) {
    const target = binding.remoteProject;
    const current = this.routes.get(thread);
    if (
      (current !== undefined && current !== null) ||
      (binding.access === "write" && this.writers.has(target))
    )
      throw new Error("Remote workspace busy");
    const lease = Symbol("remote-route-lease");
    if (binding.access === "write") this.writers.set(target, lease);
    this.routes.set(thread, { proxy, lease });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      proxy.close();
      // Only clear if this lease still owns the route/writer lock so stale attempts cannot evict newer ones.
      if (this.routes.get(thread)?.lease === lease) this.routes.set(thread, null);
      if (binding.access === "write" && this.writers.get(target) === lease) {
        this.writers.delete(target);
      }
    };
  }
}

export const prepareRemote = Effect.fn("RemoteBinding.prepare")(function* (
  binding: RemoteBinding,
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
  return yield* Effect.tryPromise({
    try: () => connectWorkspace(binding, token),
    catch: unavailable,
  });
});
