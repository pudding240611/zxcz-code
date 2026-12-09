import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthProposalsSubmitScope,
  AuthTerminalOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OptimizationProposalId,
  OptimizationProposalRpcError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RpcScopeAuthorization,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type OptimizationProposalDetail,
  type OptimizationProposalGetInput,
  type OptimizationProposalHandoffInput,
  type OptimizationProposalListInput,
  type OptimizationProposalSubmitInput,
  type OptimizationProposalTriageInput,
  type ServerProvider,
} from "@t3tools/contracts";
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
import {
  createOptimizationProposalEnvironmentAtoms,
  proposalHandoffModels,
  proposalSubmission,
  proposalWorkflowDestination,
} from "./optimizationProposals.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);
const environmentId = EnvironmentId.make("connected");
const otherEnvironmentId = EnvironmentId.make("elsewhere");
const projectId = ProjectId.make("project");
const proposalId = OptimizationProposalId.make("proposal");
const project = { environmentId, projectId };
const key = { projectId, proposalId };
const submitInput = { projectId, title: "Reuse build outputs", body: "Cache the artifacts." };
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
  "loads detail only on demand, gates each mutation and invalidates only the edited project",
  () =>
    Effect.gen(function* () {
      type Summary = Pick<
        OptimizationProposalDetail,
        "id" | "projectId" | "title" | "revision" | "disposition" | "createdAt" | "updatedAt"
      >;
      let summary: Summary = {
        id: proposalId,
        projectId,
        title: submitInput.title,
        revision: 1,
        disposition: "new",
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      let provenanceCount = 1;
      const client = {
        [WS_METHODS.optimizationProposalsList]: vi.fn(
          ({ projectId, disposition }: OptimizationProposalListInput) =>
            Effect.sync(() => ({
              proposals:
                projectId === summary.projectId &&
                (!disposition || disposition === summary.disposition)
                  ? [{ ...summary, provenanceCount, latestSourceKind: "rpc" as const }]
                  : [],
            })),
        ),
        [WS_METHODS.optimizationProposalsGet]: vi.fn((_input: OptimizationProposalGetInput) =>
          Effect.sync(() => ({
            ...summary,
            body: submitInput.body,
            evidence: [],
            provenance: [],
            handoffs: [],
            hasMoreProvenance: false,
            hasMoreHandoffs: false,
          })),
        ),
        [WS_METHODS.optimizationProposalsSubmit]: vi.fn((_input: OptimizationProposalSubmitInput) =>
          Effect.sync(() => {
            provenanceCount += 1;
            return { proposal: { id: proposalId, projectId }, outcome: "deduplicated" as const };
          }),
        ),
        [WS_METHODS.optimizationProposalsTriage]: vi.fn((input: OptimizationProposalTriageInput) =>
          Effect.gen(function* () {
            if (input.expectedRevision !== summary.revision) {
              return yield* new OptimizationProposalRpcError({ reason: "revision_conflict" });
            }
            summary = {
              ...summary,
              disposition: input.disposition,
              revision: summary.revision + 1,
            };
            return summary;
          }),
        ),
        [WS_METHODS.optimizationProposalsHandoff]: vi.fn(
          (input: OptimizationProposalHandoffInput) =>
            Effect.succeed({
              destination: input.destination.kind,
              dispatchKey: "key",
              targetReference: "target",
              revision: input.expectedRevision,
              status: "dispatched" as const,
              createdAt: timestamp,
            }),
        ),
        [WS_METHODS.optimizationProposalsPullMuse]: vi.fn(() =>
          Effect.succeed({ sources: {}, authRequired: true }),
        ),
      };
      const testedMethods = new Set<string>(Object.keys(client));
      const proposalsRpc = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"], keyof typeof client> =>
            !testedMethods.has(tag),
        ),
      );
      const proposalsClient = yield* RpcTest.makeClient(proposalsRpc).pipe(
        Effect.provide(
          Layer.merge(
            proposalsRpc.toLayer(client),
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
            client: { ...fallback.client, ...proposalsClient },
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
      const atoms = createOptimizationProposalEnvironmentAtoms(runtime);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
        Effect.sync(() => value.dispose()),
      );
      const list = atoms.list(project);
      const accepted = atoms.list(project, "accepted");
      const otherProject = atoms.list({ environmentId, projectId: ProjectId.make("other") });
      const otherEnvironment = atoms.list({ environmentId: otherEnvironmentId, projectId });
      const detail = atoms.detail(environmentId, key);
      const submit = { environmentId, input: submitInput };
      const triage = {
        environmentId,
        input: { ...key, disposition: "accepted" as const, expectedRevision: 1 },
      };
      const workflow = {
        environmentId,
        input: {
          ...key,
          expectedRevision: 2,
          destination: { kind: "workflow" as const, workflow: "personal-development" },
        },
      };
      const muse = { environmentId, input: { projectId, sources: ["ideas"] as const } };
      const settled = { suspendOnWaiting: true };
      yield* AtomRegistry.mount(registry, sessions(environmentId));
      registry.set(sessions(environmentId), AsyncResult.success(grant(AuthOrchestrationReadScope)));

      for (const atom of [list, accepted, otherProject, otherEnvironment]) {
        yield* AtomRegistry.mount(registry, atom);
        yield* AtomRegistry.getResult(registry, atom, settled);
      }
      expect(client[WS_METHODS.optimizationProposalsGet]).not.toHaveBeenCalled();
      expect(registry.get(atoms.submit.permissionAtom(environmentId))).toBe(false);
      expect(registry.get(atoms.triage.permissionAtom(environmentId))).toBe(false);
      expect(registry.get(atoms.pullMuse.permissionAtom(environmentId))).toBe(false);
      expect(yield* Effect.flip(atoms.submit.run(registry, submit))).toMatchObject({
        requiredPermission: AuthProposalsSubmitScope,
      });
      expect(yield* Effect.flip(atoms.triage.run(registry, triage))).toMatchObject({
        requiredPermission: AuthOrchestrationOperateScope,
      });
      expect(yield* Effect.flip(atoms.pullMuse.run(registry, muse))).toMatchObject({
        requiredPermission: AuthTerminalOperateScope,
      });

      registry.set(
        sessions(environmentId),
        AsyncResult.success(
          grant(
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthProposalsSubmitScope,
          ),
        ),
      );
      expect(registry.get(atoms.handoff.permissionAtom(environmentId))).toBe(true);
      expect(registry.get(atoms.handoff.permissionAtom(environmentId, workflow.input))).toBe(false);
      expect(yield* Effect.flip(atoms.handoff.run(registry, workflow))).toMatchObject({
        requiredPermission: AuthTerminalOperateScope,
      });
      expect(client[WS_METHODS.optimizationProposalsHandoff]).not.toHaveBeenCalled();

      yield* AtomRegistry.mount(registry, detail);
      expect((yield* AtomRegistry.getResult(registry, detail, settled)).body).toBe(
        submitInput.body,
      );
      const beforeWrite = client[WS_METHODS.optimizationProposalsList].mock.calls.length;
      yield* atoms.submit.run(registry, submit);
      expect(
        (yield* AtomRegistry.getResult(registry, list, settled)).proposals[0]?.provenanceCount,
      ).toBe(2);
      expect((yield* AtomRegistry.getResult(registry, accepted, settled)).proposals).toEqual([]);
      expect(
        client[WS_METHODS.optimizationProposalsList].mock.calls
          .slice(beforeWrite)
          .map(([input]) => input),
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ projectId, disposition: "accepted" })]),
      );
      expect(
        client[WS_METHODS.optimizationProposalsList].mock.calls.slice(beforeWrite),
      ).toHaveLength(2);

      yield* atoms.triage.run(registry, triage);
      expect(
        (yield* AtomRegistry.getResult(registry, accepted, settled)).proposals[0]?.revision,
      ).toBe(2);
      expect((yield* AtomRegistry.getResult(registry, detail, settled)).disposition).toBe(
        "accepted",
      );
      summary = { ...summary, revision: 3, disposition: "dismissed" };
      expect(yield* Effect.flip(atoms.triage.run(registry, triage))).toMatchObject({
        reason: "revision_conflict",
      });
      expect((yield* AtomRegistry.getResult(registry, detail, settled)).disposition).toBe(
        "dismissed",
      );

      registry.set(
        sessions(environmentId),
        AsyncResult.success(
          grant(
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthTerminalOperateScope,
          ),
        ),
      );
      expect(registry.get(atoms.handoff.permissionAtom(environmentId, workflow.input))).toBe(true);
      expect(yield* atoms.handoff.run(registry, workflow)).toMatchObject({ status: "dispatched" });
      expect(yield* atoms.pullMuse.run(registry, muse)).toMatchObject({ authRequired: true });
    }).pipe(Effect.scoped),
);

it("validates the submitted draft and treats unsupported URL schemes as notes", () => {
  expect(proposalSubmission(projectId, { title: " ", body: "Test", evidence: "" })).toBeNull();
  expect(proposalSubmission(projectId, { title: " Test ", body: " Body ", evidence: " " })).toEqual(
    { projectId, title: "Test", body: "Body" },
  );
  expect(
    proposalSubmission(projectId, {
      title: "Test",
      body: "Body",
      evidence: " https://example.org/a ",
    })?.evidence,
  ).toEqual([{ kind: "url", reference: "https://example.org/a" }]);
  expect(
    proposalSubmission(projectId, { title: "Test", body: "Body", evidence: "javascript:alert(1)" })
      ?.evidence,
  ).toEqual([{ kind: "note", reference: "javascript:alert(1)" }]);
});

it("prepares the personal-development payload with distinct provider instances", () => {
  const lead = { instanceId: ProviderInstanceId.make("codex"), model: "first" };
  const reviewer = { instanceId: ProviderInstanceId.make("opencode"), model: "second" };
  expect(
    proposalWorkflowDestination("personal-development", lead, { ...lead, model: "other" }),
  ).toBeNull();
  expect(proposalWorkflowDestination("personal-development", lead, reviewer)).toEqual({
    kind: "workflow",
    workflow: "personal-development",
    inputOverrides: { lead, reviewers: [reviewer] },
  });
  expect(proposalWorkflowDestination("proposal-review")).toEqual({
    kind: "workflow",
    workflow: "proposal-review",
  });
});

it("offers enabled models from the selected project across provider drivers", () => {
  function provider(driver: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
    return {
      driver: ProviderDriverKind.make(driver),
      instanceId: ProviderInstanceId.make(driver),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      checkedAt: timestamp,
      auth: { status: "unknown" },
      models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      ...overrides,
    };
  }
  const codex = provider("codex");
  const muse = provider("muse");
  const opencode = provider("opencode");
  const antigravity = provider("antigravity", { auth: { status: "unauthenticated" } });
  const errored = provider("claudeAgent", { status: "error" });
  const disabled = provider("pi", { status: "disabled" });
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [muse.instanceId]: { driver: muse.driver, enabled: true },
      [opencode.instanceId]: { driver: opencode.driver, enabled: true },
      [antigravity.instanceId]: { driver: antigravity.driver, enabled: true },
      [errored.instanceId]: { driver: errored.driver, enabled: true },
      [disabled.instanceId]: { driver: disabled.driver, enabled: true },
    },
    projectSettingsOverrides: {
      [projectId]: { providerInstances: { [opencode.instanceId]: { enabled: false } } },
    },
  };
  expect(
    proposalHandoffModels(
      [codex, muse, opencode, antigravity, errored, disabled],
      settings,
      projectId,
    ).map(({ model }) => model),
  ).toEqual([
    { instanceId: codex.instanceId, model: "default" },
    { instanceId: muse.instanceId, model: "default" },
  ]);
});
