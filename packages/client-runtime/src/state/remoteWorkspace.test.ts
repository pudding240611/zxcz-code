import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  ProjectId,
  RpcScopeAuthorization,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type RemoteWorkspaceStatus,
  RemoteWorkspaceRpcError,
  type RemoteWorkspaceConfigureInput,
  type RemoteWorkspaceListProjectJobsInput,
  type RemoteWorkspaceSetProjectBindingInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Redacted from "effect/Redacted";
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
import {
  createRemoteWorkspaceEnvironmentAtoms,
  formatRemoteWorkspaceTarget,
  formatTrustedSubpathsInput,
  parseRemoteWorkspaceTarget,
  parseTrustedSubpathsInput,
} from "@t3tools/client-runtime/state/remote-workspace";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);
const environmentId = EnvironmentId.make("test");
const projectId = ProjectId.make("workspace");
const target = "agent:runner-1:example.project";

const grant = (...permissions: AuthEnvironmentScope[]): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  permissions,
  scopes: permissions,
});

describe("remote workspace state", () => {
  it("parses and formats a runner and project name", () => {
    expect(parseRemoteWorkspaceTarget(target)).toEqual({
      runner: "runner-1",
      project: "example.project",
    });
    expect(formatRemoteWorkspaceTarget(target)).toBe("runner-1 / example.project");
    expect(parseRemoteWorkspaceTarget("agent:runner:../workspace")).toBeNull();
    expect(formatRemoteWorkspaceTarget("agent:runner:")).toBeNull();
  });

  it("parses and formats trusted subpaths and rejects escaping paths", () => {
    expect(parseTrustedSubpathsInput(" , \n ")).toEqual([]);
    expect(parseTrustedSubpathsInput("packages/app, src, packages/app/sub")).toEqual([
      "packages/app",
      "src",
    ]);
    expect(formatTrustedSubpathsInput(["packages/app", "src"])).toBe("packages/app, src");
    for (const invalid of [
      "/etc",
      "../foo",
      "a/../b",
      "~/bar",
      String.raw`C:\foo`,
      "packages/app/",
    ]) {
      expect(parseTrustedSubpathsInput(invalid)).toBeNull();
    }
  });

  it.effect("guards both writes and refreshes status, bindings, and jobs after mutations", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      let status: RemoteWorkspaceStatus = {
        configured: false,
        endpoint: null,
        patConfigured: false,
        configIssue: null,
        bindings: {},
      };
      const client = {
        [WS_METHODS.remoteWorkspaceGetStatus]: () => Effect.sync(() => status),
        [WS_METHODS.remoteWorkspaceListProjectJobs]: (input: RemoteWorkspaceListProjectJobsInput) =>
          Effect.gen(function* () {
            const jobId = status.bindings[input.projectId];
            if (jobId !== undefined && input.expectedTarget !== jobId) {
              return yield* new RemoteWorkspaceRpcError({ reason: "jobs_unavailable" });
            }
            return {
              jobs:
                jobId === undefined
                  ? []
                  : [
                      {
                        jobId,
                        status: "running",
                        action: "test",
                        createdAt: 1,
                        startedAt: null,
                        endedAt: null,
                      },
                    ],
              truncated: false,
            };
          }),
        [WS_METHODS.remoteWorkspaceConfigure]: vi.fn((input: RemoteWorkspaceConfigureInput) =>
          Effect.gen(function* () {
            if (
              input.action === "update" &&
              input.expectedOrigin !== undefined &&
              input.expectedOrigin !== status.endpoint
            )
              return yield* new RemoteWorkspaceRpcError({ reason: "origin_conflict" });
            status = {
              ...status,
              configured: true,
              endpoint: "https://example.test",
              patConfigured: true,
            };
            return status;
          }),
        ),
        [WS_METHODS.remoteWorkspaceSetProjectBinding]: vi.fn(
          (input: RemoteWorkspaceSetProjectBindingInput) =>
            Effect.sync(() => {
              const nextSubpaths =
                input.target === null ||
                input.trustedSubpaths === null ||
                input.trustedSubpaths?.length === 0
                  ? undefined
                  : input.trustedSubpaths;
              status = {
                ...status,
                bindings: input.target === null ? {} : { [input.projectId]: input.target },
                ...(nextSubpaths ? { trustedSubpaths: { [input.projectId]: nextSubpaths } } : {}),
              };
              if (!nextSubpaths) delete (status as { trustedSubpaths?: unknown }).trustedSubpaths;
              return status;
            }),
        ),
      };
      const testedMethods = new Set<string>(Object.keys(client));
      const workspaceRpc = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"], keyof typeof client> =>
            !testedMethods.has(tag),
        ),
      );
      const workspaceClient = yield* RpcTest.makeClient(workspaceRpc).pipe(
        Effect.provide(
          Layer.merge(
            workspaceRpc.toLayer(client),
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
            client: { ...fallback.client, ...workspaceClient },
            initialConfig: Effect.never,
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
      const foreground = Atom.make(true);
      const atoms = createRemoteWorkspaceEnvironmentAtoms(runtime, foreground);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      const statusAtom = atoms.status(environmentId);
      const projectTarget = atoms.projectTarget({ environmentId, projectId });
      const jobsAtom = atoms.projectJobs(environmentId, projectId, target);
      yield* AtomRegistry.mount(registry, statusAtom);
      yield* AtomRegistry.mount(registry, jobsAtom);
      yield* AtomRegistry.mount(registry, sessions(environmentId));
      registry.set(sessions(environmentId), AsyncResult.success(grant(AuthOrchestrationReadScope)));
      const configure = atoms.configure;
      const bind = atoms.setProjectBinding;
      const update = { environmentId, input: { action: "update" as const } };
      const change = { environmentId, input: { projectId, target } };
      const settled = { suspendOnWaiting: true };
      expect((yield* AtomRegistry.getResult(registry, statusAtom, settled)).configured).toBe(false);
      expect((yield* AtomRegistry.getResult(registry, jobsAtom, settled)).jobs).toEqual([]);
      const localTarget = registry.get(projectTarget);
      expect(localTarget).toEqual({ kind: "local" });
      status = { ...status };
      registry.refresh(statusAtom);
      yield* AtomRegistry.getResult(registry, statusAtom, settled);
      expect(registry.get(projectTarget)).toBe(localTarget);
      expect(registry.get(configure.permissionAtom(environmentId))).toBe(false);
      expect(registry.get(bind.permissionAtom(environmentId))).toBe(false);
      for (const command of [configure.run(registry, update), bind.run(registry, change)]) {
        expect(yield* Effect.flip(command)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthSettingsWriteScope,
        });
      }
      expect(client[WS_METHODS.remoteWorkspaceConfigure]).not.toHaveBeenCalled();
      expect(client[WS_METHODS.remoteWorkspaceSetProjectBinding]).not.toHaveBeenCalled();

      registry.set(
        sessions(environmentId),
        AsyncResult.success(grant(AuthOrchestrationReadScope, AuthSettingsWriteScope)),
      );
      expect(registry.get(configure.permissionAtom(environmentId))).toBe(true);
      expect(registry.get(bind.permissionAtom(environmentId))).toBe(true);
      yield* configure.run(registry, update);
      expect((yield* AtomRegistry.getResult(registry, statusAtom, settled)).configured).toBe(true);
      yield* bind.run(registry, change);
      expect(
        (yield* AtomRegistry.getResult(registry, statusAtom, settled)).bindings[projectId],
      ).toBe(target);
      const firstWebTarget = registry.get(projectTarget);
      expect(firstWebTarget).toEqual({ kind: "webcodex", target, mode: "restricted" });
      status = { ...status };
      registry.refresh(statusAtom);
      yield* AtomRegistry.getResult(registry, statusAtom, settled);
      expect(registry.get(projectTarget)).toBe(firstWebTarget);
      expect((yield* AtomRegistry.getResult(registry, jobsAtom, settled)).jobs).toHaveLength(1);
      const otherDevice = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      yield* AtomRegistry.mount(otherDevice, statusAtom);
      expect((yield* AtomRegistry.getResult(otherDevice, statusAtom, settled)).endpoint).toBe(
        "https://example.test",
      );
      yield* AtomRegistry.mount(otherDevice, jobsAtom);
      expect((yield* AtomRegistry.getResult(otherDevice, jobsAtom, settled)).jobs[0]?.jobId).toBe(
        target,
      );
      const nextTarget = "agent:runner-1:other.project";
      yield* bind.run(registry, {
        environmentId,
        input: { projectId, target: nextTarget, trustedSubpaths: ["packages/app"] },
      });
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      expect(
        (yield* AtomRegistry.getResult(registry, statusAtom, settled)).trustedSubpaths,
      ).toEqual({ [projectId]: ["packages/app"] });
      expect(registry.get(projectTarget)).toEqual({
        kind: "webcodex",
        target: nextTarget,
        mode: "restricted",
        trustedSubpaths: ["packages/app"],
      });
      expect(
        (yield* AtomRegistry.getResult(otherDevice, statusAtom, settled)).bindings[projectId],
      ).toBe(nextTarget);
      const nextJobsAtom = atoms.projectJobs(environmentId, projectId, nextTarget);
      expect(nextJobsAtom).not.toBe(jobsAtom);
      expect(
        AsyncResult.getOrElse(otherDevice.get(nextJobsAtom), () => undefined)?.jobs[0]?.jobId,
      ).not.toBe(target);
      expect(
        (yield* AtomRegistry.getResult(otherDevice, nextJobsAtom, settled)).jobs[0]?.jobId,
      ).toBe(nextTarget);
      status = {
        ...status,
        endpoint: "https://changed.test",
        configured: false,
        patConfigured: false,
      };
      const stale = yield* Effect.flip(
        configure.run(registry, {
          environmentId,
          input: {
            action: "update",
            expectedOrigin: "https://example.test",
            pat: Redacted.make("fixture"),
          },
        }),
      );
      expect(stale).toMatchObject({ reason: "origin_conflict" });
      otherDevice.set(foreground, false);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(60_000));
      expect((yield* AtomRegistry.getResult(otherDevice, statusAtom, settled)).endpoint).toBe(
        "https://example.test",
      );
      otherDevice.set(foreground, true);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      expect(yield* AtomRegistry.getResult(otherDevice, statusAtom, settled)).toMatchObject({
        endpoint: "https://changed.test",
        configured: false,
        patConfigured: false,
      });
      yield* bind.run(registry, { environmentId, input: { projectId, target: null } });
      expect((yield* AtomRegistry.getResult(registry, statusAtom, settled)).bindings).toEqual({});
      expect(registry.get(projectTarget)).toEqual({ kind: "local" });
      expect((yield* AtomRegistry.getResult(registry, jobsAtom, settled)).jobs).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
