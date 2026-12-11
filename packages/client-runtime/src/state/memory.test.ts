import { expect, it } from "@effect/vitest";
import {
  AuthMemoryReadScope,
  AuthMemoryWriteScope,
  AuthSettingsWriteScope,
  CommandId,
  EnvironmentAuthorizationError,
  authScopeRequiredResponse,
  EnvironmentId,
  MemoryId,
  MemoryRpcError,
  OrchestrationV2ThreadLaunchError,
  ProjectId,
  RpcScopeAuthorization,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type MemoryListInput,
  type MemoryRecallMode,
  type MemoryUpdateInput,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RpcClient, type RpcGroup, RpcTest } from "effect/rpc";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createMemoryEnvironmentAtoms, privateMemoryLaunchPreference } from "./memory.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);
const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(null));
const environmentId = EnvironmentId.make("connected");
const otherEnvironmentId = EnvironmentId.make("elsewhere");
const projectId = ProjectId.make("project");
const id = MemoryId.make("193193d6-88bc-4efd-82ce-6916fd17011d");
const timestamp = "2026-11-01T00:00:00.000Z";
const grant = (...scopes: AuthEnvironmentScope[]): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  permissions: scopes,
  scopes,
});

it.effect(
  "gates reads and writes, drops stale private results and refreshes after CAS conflicts",
  () =>
    Effect.gen(function* () {
      const config = {
        environment: { capabilities: { crossProjectMemory: true } },
      } as ServerConfig;
      const started = yield* Deferred.make<void>();
      const unblock = yield* Deferred.make<void>();
      let revision = 1;
      let recallMode: MemoryRecallMode = "project-only";
      let revokedOnHost = false;
      const client = {
        [WS_METHODS.memoryGetPolicy]: vi.fn(() =>
          Effect.succeed({
            effectiveRecallMode: recallMode,
            project: { projectId, recallMode, allowAgentWrites: false, revision: 1 },
            environment: { agentsEnabled: true, strictProjectIsolation: false, revision: 1 },
          }),
        ),
        [WS_METHODS.memoryList]: vi.fn((input: MemoryListInput) =>
          Effect.gen(function* () {
            if (revokedOnHost) {
              return yield* new EnvironmentAuthorizationError({
                message: "Permission revoked",
                ...authScopeRequiredResponse(AuthMemoryReadScope),
              });
            }
            if (input.topic === "slow") {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(unblock);
            }
            return {
              memories: [
                {
                  id,
                  ...input,
                  title: "Project note",
                  excerpt: "Note text",
                  kind: "lesson" as const,
                  topics: [],
                  confidence: "medium" as const,
                  status: "active" as const,
                  revision,
                  pinned: false,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
              ],
              nextCursor: null,
            };
          }),
        ),
        [WS_METHODS.memoryUpdate]: vi.fn((_input: MemoryUpdateInput) =>
          Effect.fail(new MemoryRpcError({ reason: "revision_conflict" })),
        ),
      };
      const testedMethods = new Set<string>(Object.keys(client));
      const memoryRpc = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"], keyof typeof client> =>
            !testedMethods.has(tag),
        ),
      );
      const memoryClient = yield* RpcTest.makeClient(memoryRpc).pipe(
        Effect.provide(
          Layer.merge(
            memoryRpc.toLayer(client),
            Layer.succeed(RpcScopeAuthorization)((effect) => effect),
          ),
        ),
      );
      const fallback = yield* RpcClient.makeNoSerialization(WsRpcGroup, {
        onFromClient: () => Effect.die(new Error("Unexpected RPC request")),
      });
      const entries = yield* SubscriptionRef.make<
        EnvironmentRegistry["Service"]["entries"]["value"]
      >(new Map());
      const networkStatus =
        yield* SubscriptionRef.make<EnvironmentRegistry["Service"]["networkStatus"]["value"]>(
          "online",
        );
      const supervisor = EnvironmentSupervisor.of({
        target: new BearerConnectionTarget({ environmentId, label: "Test", connectionId: "test" }),
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(
          Option.some<RpcSession>({
            client: { ...fallback.client, ...memoryClient },
            initialConfig: Effect.succeed(config),
            subscribeServerConfig: () => Stream.never,
            ready: Effect.void,
            probe: Effect.void,
            inboundFrames: Effect.succeed(0),
            awaitingReply: Effect.succeed(false),
            closed: Effect.never,
          }),
        ),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const runtime = Atom.runtime(
        Layer.mock(EnvironmentRegistry)({
          entries,
          networkStatus,
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor, supervisor),
        }),
      );

      const memory = createMemoryEnvironmentAtoms(runtime, configs);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      yield* AtomRegistry.mount(registry, sessions(environmentId));
      yield* AtomRegistry.mount(registry, sessions(otherEnvironmentId));
      yield* AtomRegistry.mount(registry, configs(environmentId));
      yield* AtomRegistry.mount(registry, configs(otherEnvironmentId));
      const target = { scope: "project" as const, projectId };
      const list = memory.list(environmentId, target);
      const slow = memory.list(environmentId, { ...target, topic: "slow" });
      const other = memory.list(otherEnvironmentId, target);
      yield* AtomRegistry.mount(registry, list);
      yield* AtomRegistry.mount(registry, other);
      const edit = { environmentId, input: { id, expectedRevision: 1, patch: { pinned: true } } };
      registry.set(
        sessions(environmentId),
        AsyncResult.success(grant(AuthMemoryReadScope, AuthMemoryWriteScope)),
      );
      expect(yield* Effect.flip(memory.update.run(registry, edit))).toMatchObject({
        environmentId,
      });
      expect(client[WS_METHODS.memoryUpdate]).not.toHaveBeenCalled();
      registry.set(sessions(environmentId), AsyncResult.success(grant(AuthMemoryReadScope)));
      expect(registry.get(list)._tag).toBe("Initial");
      expect(client[WS_METHODS.memoryList]).not.toHaveBeenCalled();
      registry.set(configs(environmentId), config);
      registry.set(configs(otherEnvironmentId), config);
      const settled = { suspendOnWaiting: true };
      expect((yield* AtomRegistry.getResult(registry, list, settled)).memories[0]?.revision).toBe(
        1,
      );
      expect(registry.get(other)._tag).toBe("Initial");
      expect(client[WS_METHODS.memoryList]).toHaveBeenCalledTimes(1);

      const policy = memory.policy(environmentId, target);
      yield* AtomRegistry.mount(registry, policy);
      expect((yield* AtomRegistry.getResult(registry, policy, settled)).effectiveRecallMode).toBe(
        "project-only",
      );
      const launchError = {
        commandId: CommandId.make("launch"),
        projectId,
        message: "Launch failed",
      };
      recallMode = "project-and-global";
      memory.refreshPolicyAfterLaunchFailure(
        registry,
        environmentId,
        projectId,
        new OrchestrationV2ThreadLaunchError(launchError),
      );
      expect(client[WS_METHODS.memoryGetPolicy]).toHaveBeenCalledTimes(1);
      memory.refreshPolicyAfterLaunchFailure(
        registry,
        environmentId,
        projectId,
        new OrchestrationV2ThreadLaunchError({ ...launchError, reason: "memory-policy-changed" }),
      );
      expect((yield* AtomRegistry.getResult(registry, policy, settled)).effectiveRecallMode).toBe(
        "project-and-global",
      );
      expect(client[WS_METHODS.memoryGetPolicy]).toHaveBeenCalledTimes(2);

      expect(yield* Effect.flip(memory.update.run(registry, edit))).toMatchObject({
        requiredPermission: AuthMemoryWriteScope,
      });
      expect(client[WS_METHODS.memoryUpdate]).not.toHaveBeenCalled();
      registry.set(
        sessions(environmentId),
        AsyncResult.success(grant(AuthMemoryReadScope, AuthMemoryWriteScope)),
      );
      expect(registry.get(memory.setPolicy.permissionAtom(environmentId))).toBe(false);
      registry.set(
        sessions(environmentId),
        AsyncResult.success(
          grant(AuthMemoryReadScope, AuthMemoryWriteScope, AuthSettingsWriteScope),
        ),
      );
      expect(registry.get(memory.setPolicy.permissionAtom(environmentId))).toBe(true);
      revision = 2;
      expect(yield* Effect.flip(memory.update.run(registry, edit))).toMatchObject({
        reason: "revision_conflict",
      });
      expect((yield* AtomRegistry.getResult(registry, list, settled)).memories[0]?.revision).toBe(
        2,
      );

      yield* AtomRegistry.mount(registry, slow);
      yield* Deferred.await(started);
      registry.set(sessions(environmentId), AsyncResult.success(grant()));
      expect(registry.get(list)._tag).toBe("Initial");
      expect(registry.get(slow)._tag).toBe("Initial");
      yield* Deferred.succeed(unblock, undefined);
      expect(registry.get(slow)._tag).toBe("Initial");
      revision = 3;
      registry.set(sessions(environmentId), AsyncResult.success(grant(AuthMemoryReadScope)));
      expect((yield* AtomRegistry.getResult(registry, list, settled)).memories[0]?.revision).toBe(
        3,
      );
      revision = 4;
      registry.set(configs(environmentId), {
        ...config,
        settings: { environmentProfile: { profile: "work" } },
      } as ServerConfig);
      expect((yield* AtomRegistry.getResult(registry, list, settled)).memories[0]?.revision).toBe(
        4,
      );
      expect(registry.get(other)._tag).toBe("Initial");
      revokedOnHost = true;
      registry.refresh(list);
      yield* AtomRegistry.toStream(registry, memory.canRead(environmentId)).pipe(
        Stream.filter((allowed) => !allowed),
        Stream.runHead,
      );
      expect(registry.get(list)._tag).toBe("Initial");
    }),
);

it("enables private memory only for explicit fresh top-level consent on an eligible project", () => {
  const eligible = {
    capabilities: { privateMemoryRecallScope: true as const },
    canRead: true,
    freshTopLevel: true,
    recallMode: "project-only" as const,
    optedIn: true,
  };
  expect(privateMemoryLaunchPreference(eligible)).toBe("project-only");
  expect(privateMemoryLaunchPreference({ ...eligible, recallMode: "project-and-global" })).toBe(
    "project-and-global",
  );
  for (const override of [
    { capabilities: {} },
    { canRead: false },
    { freshTopLevel: false },
    { recallMode: "off" as const },
    { recallMode: undefined },
    { optedIn: false },
  ]) {
    expect(privateMemoryLaunchPreference({ ...eligible, ...override })).toBeUndefined();
  }
});
