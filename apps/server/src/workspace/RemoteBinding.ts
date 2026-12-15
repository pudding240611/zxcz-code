import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerConfig } from "../config.ts";
import { connectWorkspace } from "./RemotePolicy.ts";

export const unavailable = () => ({ _tag: "RemoteWorkspaceUnavailable" as const });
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
export function normalizedBinding(value: unknown): RemoteBinding | undefined {
  if (!Schema.is(bindingSchema)(value) || !/^[\w.-]+$/.test(value.runnerId)) return undefined;
  const [kind, runner, project, ...rest] = value.remoteProject.split(":");
  return kind === "agent" &&
    runner === value.runnerId &&
    project &&
    /^[\w.-]+$/.test(project) &&
    !rest.length
    ? value
    : undefined;
}
export const loadBindings = Effect.fn("RemoteBinding.load")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  const file = path.join(stateDir, remoteWorkspaceBindingFile);
  const raw = yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      (e) => e.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  return raw === undefined ? ({} as Record<string, unknown>) : (yield* decode(raw)).projects;
});
export function selectBinding(
  projects: Readonly<Record<string, unknown>>,
  projectId: ProjectId,
  parentId: ProjectId | null,
  cwd: string | undefined,
  worktree: boolean,
) {
  const binding = normalizedBinding(projects[projectId]);
  if (parentId !== null && parentId !== projectId && (binding || Object.hasOwn(projects, parentId)))
    throw new Error("Remote target mismatch");
  if (!binding) {
    if (Object.hasOwn(projects, projectId) || cwd?.split("/").includes(".zxcz-remote"))
      throw new Error("Missing remote binding");
    return undefined;
  }
  if (worktree || !cwd?.endsWith("/.zxcz-remote/" + projectId) || !/^[\w-]+$/.test(projectId))
    throw new Error("Invalid placeholder");
  return parentId === null ? binding : { ...binding, access: "read-only" as const };
}

type Proxy = Awaited<ReturnType<typeof connectWorkspace>>;
export class RemoteRoutes {
  private readonly routes = new Map<ThreadId, Proxy | null>();
  private readonly writers = new Set<string>();
  get(thread: ThreadId) {
    return this.routes.get(thread);
  }
  bind(thread: ThreadId, binding: RemoteBinding, proxy: Proxy) {
    const target = binding.remoteProject;
    if (this.routes.get(thread) || (binding.access === "write" && this.writers.has(target)))
      throw new Error("Remote workspace busy");
    if (binding.access === "write") this.writers.add(target);
    this.routes.set(thread, proxy);
    return () => {
      proxy.close();
      // Idle provider credentials must never acquire the local toolkit between turns.
      this.routes.set(thread, null);
      if (binding.access === "write") this.writers.delete(target);
    };
  }
}
export const prepareRemote = Effect.fn("RemoteBinding.prepare")(function* (
  binding: RemoteBinding,
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { secretsDir } = yield* ServerConfig;
  const stat = yield* fs.stat(cwd);
  if (
    stat.type !== "Directory" ||
    (stat.mode & 0o222) !== 0 ||
    (yield* fs.realPath(cwd)) !== cwd ||
    (yield* fs.readDirectory(cwd)).length > 0
  )
    return yield* Effect.fail(unavailable());
  const file = path.join(secretsDir, "workspace-" + path.basename(cwd) + ".token");
  const token = (yield* fs.readFileString(file)).trim();
  if (!token || ((yield* fs.stat(file)).mode & 0o077) !== 0)
    return yield* Effect.fail(unavailable());
  return yield* Effect.tryPromise({
    try: () => connectWorkspace(binding, token),
    catch: unavailable,
  });
});
