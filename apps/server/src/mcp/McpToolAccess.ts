import {
  type EnvironmentId,
  type OrchestrationV2LinkOrigin,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInteractionMode,
  resolveProviderInstanceDriver,
  type RuntimeMode,
  type ServerSettings as ServerSettingsContract,
  type ThreadId,
} from "@t3tools/contracts";
import { withUpdateAdmission } from "../cloud/updateAdmission.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Struct from "effect/Struct";
import type * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { McpSchema } from "effect/ai";
import type { Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../config.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";
import {
  assertFullAccessNamingLink,
  assertNotLinked,
  assertSameLink,
  callerLinkOrigin,
} from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { resolveInteractionMode, resolveRuntimeMode } from "./delegatedTaskModes.ts";
import {
  assertBroadestAccess,
  assertFullAccess,
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  hasProjectScopedReads,
  readCaller,
  unavailable,
} from "./threadAccess.ts";

/** Private constructors only enforce types; the token also blocks runtime construction. */
const builtHere: unique symbol = Symbol("t3/mcp/McpToolAccess/builtHere");

const refuseOutsideConstruction = (token: symbol) => {
  if (token !== builtHere) {
    throw new TypeError("Only McpToolAccess builds MCP tool declarations and handler layers.");
  }
};

let declare: <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remote: RemoteCheck<P> | undefined,
  forwarded?: Forwarded<P, A, E, R>,
) => Declaration<(params: P) => Effect.Effect<A, E, R>>;

/**
 * What a call bound for a linked environment checks here before it goes: the
 * caller, not the thread or project it names, which live there and are
 * checked there. `undefined` for tools that act as the calling thread itself.
 */
type RemoteCheck<P> = (
  params: P,
  target: EnvironmentId,
) => Effect.Effect<unknown, OrchestratorMcpFailure, Effect.Services<typeof writingCaller>>;
let remoteCheckOf: <Handler>(declaration: Declaration<Handler>) => RemoteCheck<never> | undefined;

/** Wraps a forwarded call to a linked environment so local coordination brackets both sides. */
type Forwarded<P, A, E, R> = (
  params: P,
  environmentId: EnvironmentId,
  forward: () => Effect.Effect<A, E>,
) => Effect.Effect<A, E, R>;
let forwardedOf: <Handler>(
  declaration: Declaration<Handler>,
) => Forwarded<never, unknown, unknown, unknown> | undefined;

type CheckedHandlerOf<D> = D extends Declaration<infer Handler> ? Handler : never;

interface CheckedHandler extends Struct.Lambda {
  <Handler>(declaration: Declaration<Handler>): Handler;
  readonly "~lambda.out": CheckedHandlerOf<this["~lambda.in"]>;
}
let checkedHandler: CheckedHandler;

let handlersLayer: <Tools extends Record<string, Tool.Any>, EX, RX>(
  layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
) => HandlersLayer<Tools, EX, RX>;

/** t3code/no-raw-mcp-registration confines Effect's unchecked registration API to McpHttpServer. */
export class Declaration<out Handler> {
  readonly #handle: Handler;
  readonly #remote: RemoteCheck<never> | undefined;
  readonly #forwarded: Forwarded<never, unknown, unknown, unknown> | undefined;
  private constructor(
    token: typeof builtHere,
    handle: Handler,
    remote: RemoteCheck<never> | undefined,
    forwarded: Forwarded<never, unknown, unknown, unknown> | undefined,
  ) {
    refuseOutsideConstruction(token);
    this.#handle = handle;
    this.#remote = remote;
    this.#forwarded = forwarded;
  }
  static {
    declare = (handle, remote, forwarded) =>
      new Declaration(
        builtHere,
        handle,
        remote,
        forwarded as Forwarded<never, unknown, unknown, unknown> | undefined,
      );
    checkedHandler = Struct.lambda<CheckedHandler>((declaration) => declaration.#handle);
    remoteCheckOf = (declaration) => declaration.#remote;
    forwardedOf = (declaration) => declaration.#forwarded;
  }
}

const refuseReadOnlyClient = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    scope.client?.access === "read-only"
      ? Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This tool changes the environment, and this MCP client was approved for read-only access.",
          }),
        )
      : Effect.void,
  ),
);

const writingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(loadCaller()),
  Effect.tap(assertLiveCaller),
);

const orchestratingCaller = refuseReadOnlyClient.pipe(
  Effect.andThen(readCaller()),
  Effect.tap(assertLiveCaller),
);

const requireThreadCaller = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) =>
    McpInvocationContext.requireThreadScope(
      scope.client === undefined ? scope : { ...scope, thread: undefined },
      "This tool",
    ),
  ),
);

export const reads = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) => handle(params),
    () => Effect.void,
  );

export const readsWithinProject = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  remoteThreadId?: (params: P) => ThreadId | undefined,
) =>
  declare(handle, (params, target) =>
    loadCaller().pipe(
      Effect.flatMap(({ scope, caller }) => {
        if (!hasProjectScopedReads(scope, caller)) return Effect.void;
        const parent = caller.delegatedFrom;
        if (parent?.environmentId === target && remoteThreadId?.(params) === parent.threadId) {
          return Effect.void;
        }
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Delegated threads can only read their parent thread in another environment.",
          }),
        );
      }),
    ),
  );

export const readsAsCaller = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare((params: P) => requireThreadCaller.pipe(Effect.flatMap(() => handle(params))), undefined);

export const actsAsCaller = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  changesSharedState?: string,
) =>
  declare(
    (params: P) =>
      requireThreadCaller.pipe(
        Effect.andThen(writingCaller),
        Effect.tap((caller) =>
          changesSharedState === undefined
            ? Effect.void
            : assertNotLinked(caller, changesSharedState),
        ),
        Effect.flatMap(() => withUpdateAdmission(handle(params))),
      ),
    undefined,
  );

/**
 * Changes something that belongs to no thread, such as a pending upload or a
 * scheduled task. Work a linked environment started may not: none of it
 * carries the link's origin, so none of it is that link's.
 */
export const writes = <P, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
  options?: {
    /** Whether a linked caller may make it, as for uploads its own sends need. */
    readonly linkedCallers?: "allowed";
  },
) =>
  declare(
    (params: P) =>
      orchestratingCaller.pipe(
        Effect.tap((caller) =>
          options?.linkedCallers === "allowed"
            ? Effect.void
            : assertNotLinked(caller, "change this environment's scheduled tasks"),
        ),
        Effect.flatMap(() => withUpdateAdmission(handle(params))),
      ),
    () => orchestratingCaller,
  );

/** Writes project-scoped data for a thread or an approved client. The handler resolves the project. */
export const writesForCaller = <P, A, E, R>(
  what: string,
  handle: (caller: Caller, params: P) => Effect.Effect<A, E, R>,
) => {
  const check = orchestratingCaller.pipe(Effect.tap((caller) => assertNotLinked(caller, what)));
  return declare(
    (params: P) =>
      check.pipe(Effect.flatMap((caller) => withUpdateAdmission(handle(caller, params)))),
    () => check,
  );
};

/**
 * Drives work that runs for this environment's owner in modes its definition picks, such as a
 * workflow run. `what` names it in a refusal, after "can" or "cannot".
 */
export const writesOwnerWork = <P, A, E, R>(
  what: string,
  handle: (params: P) => Effect.Effect<A, E, R>,
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap((caller) => assertNotLinked(caller, what)),
    Effect.tap((caller) => assertBroadestAccess(caller, what)),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => withUpdateAdmission(handle(params)))),
    () => check,
  );
};

/** Requires handler capability checks, not thread control; linked work is refused the same way. */
export const writesWithCapability = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  declare(
    (params: P) =>
      writingCaller.pipe(
        Effect.tap((caller) => assertNotLinked(caller, "start work here that is not its link's")),
        Effect.flatMap(() => withUpdateAdmission(handle(params))),
      ),
    () => writingCaller,
  );

export const writesThreads = <P, A, E, R>(
  threads: (params: P) => ReadonlyArray<ThreadId | undefined>,
  handle: (params: P) => Effect.Effect<A, E, R>,
) =>
  declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        for (const threadId of threads(params)) {
          if (threadId === undefined || threadId === caller.scope.thread?.threadId) continue;
          const target = yield* caller.threads
            .getThreadShell(threadId)
            .pipe(Effect.mapError(unavailable));
          if (target !== null && target.deletedAt === null) {
            if (
              caller.scope.thread?.remoteWorkspace === true &&
              (caller.caller === undefined || target.projectId !== caller.caller.projectId)
            ) {
              const allowedCrossProjectChild =
                caller.caller !== undefined &&
                (yield* caller.threads
                  .listAppOwnedChildThreadIds(caller.caller.id)
                  .pipe(Effect.mapError(unavailable))).includes(target.id);
              if (!allowedCrossProjectChild) {
                return yield* new OrchestratorMcpFailure({
                  code: "thread_not_found",
                  message: "The thread is not available to this remote workspace thread.",
                });
              }
            }
            yield* assertTargetWithinLimits(caller.limits, target);
            yield* assertSameLink(caller, target);
          }
        }
        // Modes can rise after this check; the orchestrator rechecks under lock and records refusal before handlers wrap errors.
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        return yield* withUpdateAdmission(handle(params)).pipe(
          Effect.provideService(DispatchModeLimit, { ...caller.limits, refused }),
          Effect.catch((error) =>
            Effect.flatMap(Ref.get(refused), (refusal) =>
              Effect.fail<E | OrchestratorMcpFailure>(
                refusal === undefined ? error : escalationDenied(refusal),
              ),
            ),
          ),
        );
      }),
    () => writingCaller,
  );

const escalationDenied = (refusal: DispatchModeRefusal) =>
  new OrchestratorMcpFailure({
    code:
      refusal.mode === "runtime"
        ? "runtime_mode_escalation_denied"
        : "interaction_mode_escalation_denied",
    message: `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this caller's. Its user changed it while this call ran.`,
  });

export interface StartedModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** The linked environment the caller acts for. The thread must carry it. */
  readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
}

/**
 * Starts threads with the modes `modes` requests, which may not be broader
 * than the caller's. `linked` says what a linked caller gets: threads stamped
 * with its `linkOrigin`, or a refusal where the tool cannot carry one.
 */
export const startsThreads = <P, A, E, R>(
  modes: (params: P) => {
    readonly runtimeMode?: RuntimeMode | undefined;
    readonly interactionMode?: ProviderInteractionMode | undefined;
  },
  handle: (params: P, modes: StartedModes) => Effect.Effect<A, E, R>,
  linked: "stamped" | { readonly refused: string },
) => {
  const started = Effect.fn("McpToolAccess.started")(function* (caller: Caller, params: P) {
    const requested = modes(params);
    return {
      runtimeMode: yield* resolveRuntimeMode(caller.limits.runtimeMode, requested.runtimeMode),
      interactionMode: yield* resolveInteractionMode(
        caller.limits.interactionMode,
        requested.interactionMode,
      ),
      linkOrigin: callerLinkOrigin(caller),
    } satisfies StartedModes;
  });
  return declare(
    (params: P) =>
      Effect.gen(function* () {
        const caller = yield* writingCaller;
        if (linked !== "stamped") yield* assertNotLinked(caller, linked.refused);
        return yield* withUpdateAdmission(handle(params, yield* started(caller, params)));
      }),
    (params: P) => Effect.flatMap(writingCaller, (caller) => started(caller, params)),
  );
};

/** One tool with two access rules, picked per call, such as create versus update. */
export const either = <P, A, E, R, A2, E2, R2>(
  useFirst: (params: P) => boolean,
  first: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  second: Declaration<(params: P) => Effect.Effect<A2, E2, R2>>,
) => {
  const remotes = [remoteCheckOf(first), remoteCheckOf(second)] as ReadonlyArray<
    RemoteCheck<P> | undefined
  >;
  return declare(
    (params: P): Effect.Effect<A | A2, E | E2, R | R2> =>
      useFirst(params) ? checkedHandler(first)(params) : checkedHandler(second)(params),
    (params, target) =>
      remotes[useFirst(params) ? 0 : 1]?.(params, target) ??
      Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This action acts as the calling thread, which is here. Omit environmentId.",
        }),
      ),
  );
};

/**
 * `declaration`, whose forwarded call to a linked environment runs inside
 * `forwarded` here so this environment can bracket both sending and recording.
 */
export const aroundForwarding = <P, A, E, R, E2, R2>(
  declaration: Declaration<(params: P) => Effect.Effect<A, E, R>>,
  forwarded: (
    params: P,
    environmentId: EnvironmentId,
    forward: () => Effect.Effect<A, E | OrchestratorMcpFailure>,
  ) => Effect.Effect<A, E | E2 | OrchestratorMcpFailure, R2>,
) =>
  declare(
    checkedHandler(declaration) as (
      params: P,
    ) => Effect.Effect<A, E | E2 | OrchestratorMcpFailure, R | R2>,
    remoteCheckOf(declaration) as RemoteCheck<P> | undefined,
    forwarded as Forwarded<P, A, E | E2 | OrchestratorMcpFailure, R | R2>,
  );

const fullAccessRequired =
  "Changing projects or environment settings needs a live full-access/default calling thread or a full-access client.";
const changesEnvironment = "change projects or environment settings";

/** Recheck after waits before writing; caller modes may have changed. */
export const writesEnvironment = <P, A, E, R>(
  handle: (
    params: P,
    check: Effect.Effect<Caller, OrchestratorMcpFailure, CheckServices>,
  ) => Effect.Effect<A, E, R>,
  options?: {
    /**
     * Whether a linked caller may make it, as for adding a project: it leaves
     * everything already here as it was.
     */
    readonly linkedCallers?: "allowed";
  },
) => {
  const check = orchestratingCaller.pipe(
    Effect.tap((caller) =>
      options?.linkedCallers === "allowed"
        ? Effect.void
        : assertNotLinked(caller, changesEnvironment),
    ),
    Effect.tap((caller) =>
      assertFullAccessNamingLink(caller, fullAccessRequired, changesEnvironment),
    ),
  );
  return declare(
    (params: P) => check.pipe(Effect.flatMap(() => handle(params, check))),
    // Linked work never reaches a link at all; that is checked as the call goes.
    () =>
      orchestratingCaller.pipe(
        Effect.tap((caller) => assertFullAccess(caller, fullAccessRequired)),
      ),
  );
};

type CheckServices = Effect.Services<typeof orchestratingCaller>;

type Declarations<Handlers> = {
  readonly [Name in keyof Handlers]: Declaration<Handlers[Name]> & NotCallable;
};

type NotCallable = { readonly call?: never } & { readonly apply?: never };

export type Handlers<Tools extends Record<string, Tool.Any>> = Declarations<
  Toolkit.HandlersFrom<Tools>
>;

export class HandlersLayer<Tools extends Record<string, Tool.Any>, EX = never, RX = never> {
  readonly #layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>;
  private constructor(
    token: typeof builtHere,
    layer: Layer.Layer<Tool.HandlersFor<Tools>, EX, RX>,
  ) {
    refuseOutsideConstruction(token);
    this.#layer = layer;
  }
  static {
    handlersLayer = (layer) => new HandlersLayer(builtHere, layer);
  }
  static layer<Tools extends Record<string, Tool.Any>, EX, RX>(
    handlers: HandlersLayer<Tools, EX, RX>,
  ) {
    return handlers.#layer;
  }
}

const checkedHandlers = <Handlers>(declarations: Declarations<Handlers>): Handlers =>
  Struct.map(declarations, checkedHandler);

/**
 * A tool runs in a linked environment when its parameters take this target
 * as `environmentId`. Other tools may name an environment for their own
 * reasons, such as the one to link or to move a thread to.
 */
const takesLinkedEnvironment = (tool: Tool.Any) => {
  const parameters: unknown = tool.parametersSchema;
  return (
    Predicate.hasProperty(parameters, "fields") &&
    Predicate.hasProperty(parameters.fields, "environmentId") &&
    parameters.fields.environmentId === OrchestratorMcpEnvironmentTarget
  );
};

const linksUnavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "This environment cannot reach linked environments.",
});

const THREAD_ONLY = new Set<unknown>([
  McpInvocationContext.hiddenFromOutsideClients,
  McpInvocationContext.visibleToTopLevelThreads,
  McpInvocationContext.hiddenWithoutPreview,
  McpInvocationContext.hiddenWithoutBackgroundWait,
]);

const PROJECT_COLLECTION_KEYS = new Set([
  "projects",
  "threads",
  "items",
  "results",
  "tasks",
  "matches",
  "entries",
  "worktrees",
  "schedules",
  "runs",
]);

function collectDisallowedProjectIdsForDriver(
  settings: Pick<ServerSettingsContract, "projectSettingsOverrides"> | undefined,
  bindings: Readonly<Record<string, unknown>> | undefined,
  driver: ProviderDriverKind,
): ReadonlySet<ProjectId> {
  const disallowed = new Set<ProjectId>();
  if (settings !== undefined) {
    for (const [projectId, override] of Object.entries(settings.projectSettingsOverrides)) {
      if (override?.disallowedProviders?.includes(driver)) {
        disallowed.add(projectId as ProjectId);
      }
    }
  }
  if (bindings !== undefined) {
    for (const projectId of Object.keys(bindings)) {
      const pid = projectId as ProjectId;
      if (RemoteBinding.extractBindingDisallowedProviders(bindings, pid).includes(driver)) {
        disallowed.add(pid);
      }
    }
  }
  return disallowed;
}

function extractParamStringIds(
  params: unknown,
  keys: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return [];
  const record = params as Record<string, unknown>;
  const found: Array<string> = [];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      found.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.length > 0) found.push(item);
      }
    }
  }
  const nestedTarget = record.target;
  if (nestedTarget !== null && typeof nestedTarget === "object" && !Array.isArray(nestedTarget)) {
    const targetRecord = nestedTarget as Record<string, unknown>;
    for (const key of keys) {
      const value = targetRecord[key];
      if (typeof value === "string" && value.length > 0) found.push(value);
    }
  }
  return found;
}

function filterOutputForDisallowedProjects(
  output: unknown,
  disallowedProjectIds: ReadonlySet<ProjectId>,
): { readonly denied: true } | { readonly denied: false; readonly value: unknown } {
  if (output === null || typeof output !== "object") {
    return { denied: false, value: output };
  }
  if (Array.isArray(output)) {
    return {
      denied: false,
      value: output.filter((item) => {
        if (item === null || typeof item !== "object" || Array.isArray(item)) return true;
        const pid = (item as Record<string, unknown>).projectId;
        return typeof pid !== "string" || !disallowedProjectIds.has(pid as ProjectId);
      }),
    };
  }
  const record = output as Record<string, unknown>;
  if (
    typeof record.projectId === "string" &&
    disallowedProjectIds.has(record.projectId as ProjectId)
  ) {
    return { denied: true };
  }
  if (
    record.project !== null &&
    typeof record.project === "object" &&
    !Array.isArray(record.project)
  ) {
    const nestedId = (record.project as Record<string, unknown>).id;
    if (typeof nestedId === "string" && disallowedProjectIds.has(nestedId as ProjectId)) {
      return { denied: true };
    }
  }
  if (
    record.thread !== null &&
    typeof record.thread === "object" &&
    !Array.isArray(record.thread)
  ) {
    const nestedProjectId = (record.thread as Record<string, unknown>).projectId;
    if (
      typeof nestedProjectId === "string" &&
      disallowedProjectIds.has(nestedProjectId as ProjectId)
    ) {
      return { denied: true };
    }
  }
  let changed = false;
  let next: Record<string, unknown> | undefined;
  for (const key of PROJECT_COLLECTION_KEYS) {
    const value = record[key];
    if (!Array.isArray(value)) continue;
    const filtered = value.filter((item) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return true;
      const itemRecord = item as Record<string, unknown>;
      const pid = itemRecord.projectId;
      if (typeof pid === "string" && disallowedProjectIds.has(pid as ProjectId)) return false;
      if (
        key === "projects" &&
        typeof itemRecord.id === "string" &&
        disallowedProjectIds.has(itemRecord.id as ProjectId)
      ) {
        return false;
      }
      return true;
    });
    if (filtered.length !== value.length) {
      changed = true;
      next ??= { ...record };
      next[key] = filtered;
    }
  }
  return { denied: false, value: changed && next !== undefined ? next : output };
}

interface CapturedIsolationServices {
  readonly settings: Option.Option<ServerSettings.ServerSettingsService["Service"]>;
  readonly serverConfig: Option.Option<ServerConfig.ServerConfig["Service"]>;
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly path: Option.Option<Path.Path>;
  readonly threads: Option.Option<ThreadManagement.ThreadManagementService["Service"]>;
}

const withProjectProviderIsolation =
  <P, A, E>(
    invoke: (params: P) => Effect.Effect<A, E>,
    captured: CapturedIsolationServices,
  ): ((params: P) => Effect.Effect<A, E | OrchestratorMcpFailure>) =>
  (params: P) =>
    Effect.gen(function* () {
      const scopeOpt = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
      if (Option.isNone(scopeOpt) || scopeOpt.value.thread === undefined) {
        return yield* invoke(params);
      }
      const threadScope = scopeOpt.value.thread;
      const settingsOpt = Option.isSome(captured.settings)
        ? captured.settings
        : yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const serverConfigOpt = Option.isSome(captured.serverConfig)
        ? captured.serverConfig
        : yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const fsOpt = Option.isSome(captured.fileSystem)
        ? captured.fileSystem
        : yield* Effect.serviceOption(FileSystem.FileSystem);
      const pathOpt = Option.isSome(captured.path)
        ? captured.path
        : yield* Effect.serviceOption(Path.Path);
      const threadsOpt = Option.isSome(captured.threads)
        ? captured.threads
        : yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);

      let currentSettings: ServerSettingsContract | undefined;
      if (
        Option.isSome(settingsOpt) &&
        Object.hasOwn(settingsOpt.value, "getSettings") &&
        settingsOpt.value.getSettings !== undefined
      ) {
        const loadedSettings = yield* settingsOpt.value.getSettings.pipe(Effect.result);
        if (loadedSettings._tag === "Failure") {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to verify project provider permissions.",
          });
        }
        currentSettings = loadedSettings.success;
      }
      let bindings: Readonly<Record<string, unknown>> | undefined;
      if (Option.isSome(serverConfigOpt) && Option.isSome(fsOpt) && Option.isSome(pathOpt)) {
        const loadedBindings = yield* RemoteBinding.loadBindings().pipe(
          Effect.provideService(ServerConfig.ServerConfig, serverConfigOpt.value),
          Effect.provideService(FileSystem.FileSystem, fsOpt.value),
          Effect.provideService(Path.Path, pathOpt.value),
          Effect.result,
        );
        if (loadedBindings._tag === "Failure") {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to verify project workspace bindings.",
          });
        }
        bindings = loadedBindings.success;
      }
      const callerDriver = resolveProviderInstanceDriver(
        currentSettings,
        threadScope.providerInstanceId,
      );
      if (callerDriver === undefined) {
        return yield* invoke(params);
      }
      const disallowedProjectIds = collectDisallowedProjectIdsForDriver(
        currentSettings,
        bindings,
        callerDriver,
      );
      if (disallowedProjectIds.size === 0) {
        return yield* invoke(params);
      }
      if (Option.isSome(threadsOpt)) {
        const callerShell = yield* threadsOpt.value
          .getThreadShell(threadScope.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (callerShell !== null && disallowedProjectIds.has(callerShell.projectId)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This project is not accessible to the current provider.",
          });
        }
      }
      const requestedProjectIds = extractParamStringIds(params, [
        "projectId",
        "targetProjectId",
        "projectIds",
      ]);
      for (const projectId of requestedProjectIds) {
        if (disallowedProjectIds.has(projectId as ProjectId)) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This project is not accessible to the current provider.",
          });
        }
      }
      if (Option.isSome(threadsOpt)) {
        const requestedThreadIds = extractParamStringIds(params, [
          "threadId",
          "threadIds",
          "childThreadId",
        ]);
        for (const threadId of requestedThreadIds) {
          const shell = yield* threadsOpt.value
            .getThreadShell(threadId as ThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell !== null && disallowedProjectIds.has(shell.projectId)) {
            return yield* new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The requested thread is not available.",
            });
          }
        }
      }
      const result = yield* invoke(params);
      const filtered = filterOutputForDisallowedProjects(result, disallowedProjectIds);
      if (filtered.denied) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This project is not accessible to the current provider.",
        });
      }
      return filtered.value as A;
    });

/**
 * Every tool that takes a linked environment runs there the same way: its
 * declaration checks the caller here, and the same call goes to the other
 * environment, which checks the rest. The handler here never sees
 * `environmentId`, so it cannot leak into what it writes.
 */
const routed = Effect.fn("McpToolAccess.routed")(function* <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
  declarations: Handlers<Tools>,
  checked: Toolkit.HandlersFrom<Tools>,
) {
  // Optional so toolkits that never leave this environment build without it.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const capturedIsolation: CapturedIsolationServices = {
    settings: yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    serverConfig: yield* Effect.serviceOption(ServerConfig.ServerConfig),
    fileSystem: yield* Effect.serviceOption(FileSystem.FileSystem),
    path: yield* Effect.serviceOption(Path.Path),
    threads: yield* Effect.serviceOption(ThreadManagement.ThreadManagementService),
  };
  const handlers: Record<string, unknown> = { ...checked };
  for (const [name, declaration] of Object.entries<Declaration<unknown>>(declarations)) {
    const tool = toolkit.tools[name];
    if (tool === undefined) continue;
    const remote = remoteCheckOf(declaration);
    if (
      remote === undefined &&
      !THREAD_ONLY.has(Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen))
    )
      return yield* Effect.die(
        `${name} acts as its calling thread, so outside clients must not be offered it.`,
      );
    const baseHandler = handlers[name] as (
      params: object,
    ) => Effect.Effect<unknown, Tool.Failure<Tools[keyof Tools]>>;
    const here = withProjectProviderIsolation(baseHandler, capturedIsolation);
    if (!takesLinkedEnvironment(tool)) {
      handlers[name] = here;
      continue;
    }
    const forwarded = forwardedOf(declaration) as
      | Forwarded<object, unknown, Tool.Failure<Tools[keyof Tools]> | OrchestratorMcpFailure, never>
      | undefined;
    if (remote === undefined)
      return yield* Effect.die(
        `${name} takes a linked environment, but it acts as its calling thread, which is here.`,
      );
    handlers[name] = ({ environmentId, ...params }: { readonly environmentId?: EnvironmentId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const target = PeerForwarding.remoteTarget(scope, environmentId);
        if (target === undefined) return yield* here(params);
        if (scope.thread?.remoteWorkspace === true) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Remote workspace threads cannot forward tool calls to linked environments.",
          });
        }
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        yield* (remote as RemoteCheck<typeof params>)(params, target);
        if (Option.isNone(forwarding)) return yield* linksUnavailable;
        const forward = () =>
          forwarding.value.call(scope, tool, target, {
            ...params,
            environmentId,
          });
        return forwarded === undefined
          ? yield* forward()
          : yield* forwarded(params, target, forward);
      });
  }
  return handlers as Toolkit.HandlersFrom<Tools>;
});

export const toLayer = <Tools extends Record<string, Tool.Any>, EX = never, RX = never>(
  toolkit: Toolkit.Toolkit<Tools>,
  build: Handlers<Tools> | Effect.Effect<Handlers<Tools>, EX, RX>,
): HandlersLayer<Tools, EX, Exclude<RX, Scope.Scope>> => {
  // Checked as soon as they are given, so a forged declaration fails here.
  const withDeclarations = (declarations: Handlers<Tools>) =>
    routed(toolkit, declarations, checkedHandlers(declarations));
  return handlersLayer(
    toolkit.toLayer(
      Effect.isEffect(build) ? Effect.flatMap(build, withDeclarations) : withDeclarations(build),
    ),
  );
};
