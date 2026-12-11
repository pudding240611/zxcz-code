import {
  type EnvironmentId,
  DEFAULT_ENVIRONMENT_PROFILE,
  type EnvironmentProfileId,
  EnvironmentAuthorizationError,
  AuthMemoryReadScope,
  MemoryRpcError,
  OrchestrationV2ThreadLaunchError,
  WS_METHODS,
  type ExecutionEnvironmentCapabilities,
  type MemoryGetInput,
  type MemoryGetPolicyInput,
  type MemoryListInput,
  type MemoryRecallMode,
  type MemoryRecallScope,
  type MemorySearchInput,
  type ProjectId,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { msg } from "gt-i18n";

import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  currentSession,
  EnvironmentRpcUnavailableError,
  requestInSession,
  type EnvironmentRpcFailure,
  type EnvironmentRpcInput,
  type EnvironmentRpcSuccess,
} from "../rpc/client.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  environmentConnectionAtom,
  requestEnvironmentQueryInSession,
} from "./runtime.ts";

const isMemoryError = Schema.is(MemoryRpcError);
const isThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isReadDenial = (error: unknown) =>
  isAuthorizationError(error) &&
  (error.requiredPermission === AuthMemoryReadScope || error.requiredScope === AuthMemoryReadScope);

const errors = {
  invalid_input: msg("Check the memory text, topics, and search filters."),
  sensitive_content: msg("Remove the credential value and try again."),
  denied: msg("This connection cannot perform that memory operation."),
  not_found: msg("The memory or project is no longer available."),
  revision_conflict: msg(
    "This changed on another client. Review the latest version and try again.",
  ),
  replacement_active: msg("This scope already has an active replacement or duplicate."),
  unavailable: msg("Could not read or change memory."),
} satisfies Record<MemoryRpcError["reason"], string>;

export function memoryFailureMessage(failure: unknown): string {
  return isMemoryError(failure) ? errors[failure.reason] : errors.unavailable;
}

export function isMemoryRevisionConflict(failure: unknown): boolean {
  return isMemoryError(failure) && failure.reason === "revision_conflict";
}

export function isInvalidMemoryCursor(failure: unknown): boolean {
  return isMemoryError(failure) && failure.reason === "invalid_input";
}

export function privateMemoryLaunchPreference(input: {
  readonly capabilities:
    | Pick<ExecutionEnvironmentCapabilities, "privateMemoryRecallScope">
    | undefined;
  readonly canRead: boolean;
  readonly freshTopLevel: boolean;
  readonly recallMode: MemoryRecallMode | undefined;
  readonly optedIn: boolean;
}): MemoryRecallScope | undefined {
  return input.capabilities?.privateMemoryRecallScope === true &&
    input.canRead &&
    input.freshTopLevel &&
    input.recallMode !== undefined &&
    input.recallMode !== "off" &&
    input.optedIn
    ? input.recallMode
    : undefined;
}

type ReadMethod =
  | typeof WS_METHODS.memoryList
  | typeof WS_METHODS.memorySearch
  | typeof WS_METHODS.memoryGet
  | typeof WS_METHODS.memoryGetPolicy;
type WriteMethod =
  | typeof WS_METHODS.memorySave
  | typeof WS_METHODS.memoryUpdate
  | typeof WS_METHODS.memoryArchive
  | typeof WS_METHODS.memoryRestore
  | typeof WS_METHODS.memoryConsolidate
  | typeof WS_METHODS.memorySetPolicy;

export function createMemoryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configAtom: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  const permissions = createCommandPermissions(runtime, WS_METHODS.memoryList);
  const sessions = createEnvironmentSessionAtoms(runtime);
  const refreshTrigger = Atom.family((_id: EnvironmentId) => Atom.make(0));
  const deniedSession = Atom.family((_id: EnvironmentId) => Atom.make<RpcSession | null>(null));
  const denySession =
    (registry: AtomRegistry.AtomRegistry, id: EnvironmentId, session: RpcSession) =>
    (error: unknown) =>
      isReadDenial(error)
        ? Effect.sync(() => registry.set(deniedSession(id), session))
        : Effect.void;
  const access = Atom.family((id: EnvironmentId | null) =>
    Atom.make((get) => {
      if (id === null) return null;
      const config = get(configAtom(id));
      const connection = AsyncResult.getOrElse(
        get(environmentConnectionAtom(runtime, id)),
        () => null,
      );
      if (
        config?.environment.capabilities.crossProjectMemory !== true ||
        !get(permissions.permissionAtom(id)) ||
        get(sessions.sessionStateAtom(id)).waiting ||
        connection?.[0].phase !== "connected"
      )
        return null;
      const session = Option.getOrNull(connection[1]);
      return session === get(deniedSession(id)) ? null : session;
    }),
  );
  const canRead = Atom.family((id: EnvironmentId | null) =>
    Atom.make((get) => get(access(id)) !== null),
  );
  const activeProfile = Atom.family((id: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(configAtom(id))?.settings?.environmentProfile?.profile ?? DEFAULT_ENVIRONMENT_PROFILE,
    ),
  );
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { environmentId: EnvironmentId }) => environmentId,
  };
  const refresh = (id: EnvironmentId, registry: AtomRegistry.AtomRegistry) =>
    registry.update(refreshTrigger(id), (value) => value + 1);

  const read = <Tag extends ReadMethod>(tag: Tag) => {
    type QueryInput = {
      id: EnvironmentId;
      profile: EnvironmentProfileId;
      input: EnvironmentRpcInput<Tag>;
      epoch: number;
    };
    const query = createEnvironmentQueryAtomFamily<
      R,
      E,
      QueryInput,
      EnvironmentRpcSuccess<Tag>,
      | EnvironmentRpcFailure<Tag>
      | EnvironmentAuthorizationError
      | EnvironmentRpcUnavailableError
      | MemoryRpcError
    >(runtime, {
      label: tag,
      idleTtlMs: 0,
      includeInputInLabel: false,
      refreshTrigger: ({ environmentId }) => refreshTrigger(environmentId),
      execute: Effect.fn("Memory.read")(function* ({ id, input }: QueryInput) {
        const registry = yield* Effect.service(AtomRegistry.AtomRegistry);
        const session = registry.get(access(id));
        if (session === null || (yield* currentSession()) !== session)
          return yield* Effect.interrupt;
        const config = yield* session.initialConfig.pipe(
          Effect.mapError(() => new MemoryRpcError({ reason: "unavailable" })),
        );
        if (config.environment.capabilities.crossProjectMemory !== true) {
          return yield* new MemoryRpcError({ reason: "unavailable" });
        }
        const result = yield* requestEnvironmentQueryInSession(
          session,
          tag,
          input,
          () => registry.get(access(id)) === session,
        ).pipe(Effect.tapError(denySession(registry, id, session)));
        if (registry.get(access(id)) !== session || (yield* currentSession()) !== session) {
          return yield* Effect.interrupt;
        }
        return result;
      }),
    });
    const family = Atom.family((key: string) => {
      const [id, input] = JSON.parse(key) as [EnvironmentId, EnvironmentRpcInput<Tag>];
      let nextEpoch = 0;
      // A new access period or active profile switch starts with an empty cache.
      const mountedQuery = Atom.make((get) => {
        if (get(access(id)) === null) return null;
        const profile = get(activeProfile(id));
        return query({ environmentId: id, input: { id, profile, input, epoch: nextEpoch++ } });
      });
      return Atom.readable(
        (get) => {
          const mounted = get(mountedQuery);
          return mounted === null ? AsyncResult.initial(false) : get(mounted);
        },
        (refresh) => refresh(mountedQuery),
      ).pipe(Atom.setIdleTTL(0));
    });
    return (id: EnvironmentId, input: EnvironmentRpcInput<Tag>) =>
      family(JSON.stringify([id, input]));
  };
  const unavailable = (id: EnvironmentId) =>
    new EnvironmentRpcUnavailableError({
      environmentId: id,
      message: "Memory is unavailable on this connection.",
    });
  const write = <Tag extends WriteMethod>(tag: Tag) =>
    createEnvironmentRpcCommand(runtime, {
      label: tag,
      tag,
      scheduler,
      concurrency,
      execute: Effect.fn("Memory.write")(function* (
        input: EnvironmentRpcInput<Tag>,
        registry: AtomRegistry.AtomRegistry,
        id: EnvironmentId,
      ) {
        const session = registry.get(access(id));
        if (session === null || (yield* currentSession()) !== session) {
          return yield* unavailable(id);
        }
        const config = yield* session.initialConfig.pipe(Effect.mapError(() => unavailable(id)));
        if (config.environment.capabilities.crossProjectMemory !== true) {
          return yield* unavailable(id);
        }
        const value = yield* requestInSession(session, tag, input).pipe(
          Effect.tapError(denySession(registry, id, session)),
        );
        if (registry.get(access(id)) !== session || (yield* currentSession()) !== session) {
          return yield* Effect.interrupt;
        }
        return value;
      }),
      onSettled: ({ environmentId }, registry, exit) =>
        Effect.sync(() => {
          if (
            Exit.isSuccess(exit) ||
            Option.exists(Cause.findErrorOption(exit.cause), isMemoryRevisionConflict)
          ) {
            refresh(environmentId, registry);
          }
        }),
    });

  const list = read(WS_METHODS.memoryList);
  const search = read(WS_METHODS.memorySearch);
  const detail = read(WS_METHODS.memoryGet);
  const policy = read(WS_METHODS.memoryGetPolicy);
  return {
    canRead,
    list: (id: EnvironmentId, input: MemoryListInput) => list(id, input),
    search: (id: EnvironmentId, input: MemorySearchInput) => search(id, input),
    detail: (id: EnvironmentId, input: MemoryGetInput) => detail(id, input),
    policy: (id: EnvironmentId, input: MemoryGetPolicyInput) => policy(id, input),
    refreshPolicyAfterLaunchFailure: (
      registry: AtomRegistry.AtomRegistry,
      id: EnvironmentId,
      projectId: ProjectId,
      error: unknown,
    ) => {
      if (isThreadLaunchError(error) && error.reason === "memory-policy-changed") {
        registry.refresh(policy(id, { scope: "project", projectId }));
      }
    },
    save: write(WS_METHODS.memorySave),
    update: write(WS_METHODS.memoryUpdate),
    archive: write(WS_METHODS.memoryArchive),
    restore: write(WS_METHODS.memoryRestore),
    consolidate: write(WS_METHODS.memoryConsolidate),
    setPolicy: write(WS_METHODS.memorySetPolicy),
  };
}

export const memoryCopy = {
  title: msg("Memory", { $context: "cross-project memory settings" }),
  environment: msg("Environment memory"),
  project: msg("Project memory"),
  global: msg("Global"),
  projectScope: msg("Project"),
  chooseScope: msg("Choose memory scope"),
  status: msg("Memory status"),
  active: msg("Active"),
  archived: msg("Archived"),
  kind: msg("Memory kind"),
  allKinds: msg("All kinds"),
  topic: msg("Filter by topic"),
  search: msg("Search memory"),
  empty: msg("No memories match these filters."),
  refine: msg("Refine your search to narrow the results."),
  add: msg("Add memory"),
  edit: msg("Edit memory"),
  noteTitle: msg("Memory title"),
  content: msg("Memory text"),
  topics: msg("Topics (comma separated)"),
  confidence: msg("Confidence"),
  pinned: msg("Pinned"),
  agentsEnabled: msg("Allow agent recall"),
  strictIsolation: msg("Keep agent recall within each project"),
  recallMode: msg("Agent recall"),
  agentWrites: msg("Allow agents to save project memories"),
  effective: msg("Effective recall: {mode}"),
  unavailable: msg("Memory is unavailable on this connection."),
  privateMemory: msg("Use private memory"),
  privateScope: msg("This chat can recall {scope}. Your provider may retain recalled text."),
  projectOnly: msg("project memories"),
  projectAndGlobal: msg("project and global memories"),
  consolidatePreview: msg("Preview consolidation"),
  consolidateApply: msg("Consolidate duplicates"),
  consolidateEmpty: msg("No duplicate memories to consolidate."),
  consolidateSummary: msg(
    "{clusters, plural, one {{clusters} cluster} other {{clusters} clusters}} ({archived} archived, {created} merged)",
  ),
};

export const memoryKinds = {
  preference: msg("Preference"),
  lesson: msg("Lesson"),
  decision: msg("Decision"),
  convention: msg("Convention"),
  pattern: msg("Pattern"),
};

export const memoryConfidence = {
  low: msg("Low"),
  medium: msg("Medium"),
  high: msg("High"),
};

export const memoryRecallModes = {
  off: msg("Off"),
  "project-only": msg("Project only"),
  "project-and-global": msg("Project and global"),
} satisfies Record<MemoryRecallMode, string>;

export function memoryFilter(target: MemoryListInput, query: string) {
  const normalized = query.trim();
  return normalized.length === 0
    ? { list: target, search: null }
    : { list: null, search: { ...target, query: normalized } };
}

export function memoryTopics(value: string) {
  return value
    .split(",")
    .map((topic) => topic.trim())
    .filter(Boolean);
}
