import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoResetCreditService from "../usage/AutoResetCreditService.ts";
import * as QuotaRoutingService from "../usage/QuotaRoutingService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as QuotaFailoverWorker from "./QuotaFailoverWorker.ts";

const now = DateTime.makeUnsafe("2026-12-24T12:00:00.000Z");
const threadId = ThreadId.make("thread:failover");
const projectId = ProjectId.make("project:failover");
const rootRunId = RunId.make("run:root");
const hop1RunId = RunId.make("run:hop1");
const aPro = ProviderInstanceId.make("antigravity");
const aUltra = ProviderInstanceId.make("antigravity_a2");

const makeRun = (overrides: Partial<OrchestrationV2Run>): OrchestrationV2Run => ({
  id: rootRunId,
  threadId,
  ordinal: 1,
  rootNodeId: NodeId.make("node:root"),
  providerInstanceId: aPro,
  providerThreadId: null,
  modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
  userMessageId: MessageId.make("msg:root"),
  activeAttemptId: null,
  status: "failed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeThread = (overrides: Partial<OrchestrationV2AppThread> = {}): OrchestrationV2AppThread =>
  ({
    id: threadId,
    projectId,
    title: "Failover test",
    providerInstanceId: aPro,
    modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    limitRecovery: null,
    workflowRun: undefined,
    lineage: { parentThreadId: null, relationshipToParent: "root" },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }) as unknown as OrchestrationV2AppThread;

const usageLimitFailure: OrchestrationV2ProviderFailure = {
  class: "usage_limit",
  message: "5-hour usage limit reached",
  code: "usage_limit",
  retryable: null,
};

const startedRun = { sequence: 1, storedEvents: [{ event: { type: "run.created" } }] } as never;

describe("QuotaFailoverWorker helpers", () => {
  it("tracks failover hops and tried instances without incrementing delayed auto-resume attemptCount", () => {
    const r0 = makeRun({ id: rootRunId, providerInstanceId: aPro, ordinal: 1 });
    const r1 = makeRun({
      id: hop1RunId,
      providerInstanceId: aUltra,
      ordinal: 2,
      quotaFailoverOfRunId: rootRunId,
    });
    const lineage = QuotaFailoverWorker.computeFailoverLineage(r1, [r0, r1]);
    assert.equal(lineage.failoverHops, 1);
    assert.deepEqual([...lineage.triedInstanceIds].toSorted(), ["antigravity", "antigravity_a2"]);

    const r2 = makeRun({
      id: RunId.make("run:hop2"),
      providerInstanceId: ProviderInstanceId.make("antigravity_a3"),
      ordinal: 3,
      quotaFailoverOfRunId: hop1RunId,
    });
    const r3 = makeRun({
      id: RunId.make("run:hop3"),
      providerInstanceId: ProviderInstanceId.make("antigravity_a4"),
      ordinal: 4,
      quotaFailoverOfRunId: r2.id,
    });
    assert.equal(
      QuotaFailoverWorker.computeFailoverLineage(r3, [r0, r1, r2, r3]).failoverHops,
      QuotaFailoverWorker.MAX_HOT_FAILOVER_HOPS,
    );
  });

  it("gates automatic failover on consent, cancelled recovery, and empty queue", () => {
    const run = makeRun({});
    const thread = makeThread();
    assert.isTrue(
      QuotaFailoverWorker.shouldAttemptQuotaFailover({
        failedRun: run,
        failure: usageLimitFailure,
        runs: [run],
        thread,
        isBalanceRelay: false,
        autoFailoverEnabled: true,
      }),
    );
    assert.isFalse(
      QuotaFailoverWorker.shouldAttemptQuotaFailover({
        failedRun: run,
        failure: usageLimitFailure,
        runs: [run],
        thread,
        isBalanceRelay: false,
        autoFailoverEnabled: false,
      }),
    );
    assert.isTrue(
      QuotaFailoverWorker.shouldAttemptQuotaFailover({
        failedRun: run,
        failure: usageLimitFailure,
        runs: [run],
        thread,
        isBalanceRelay: false,
        autoFailoverEnabled: false,
        sameModelAccountFailover: true,
      }),
    );
    assert.isFalse(
      QuotaFailoverWorker.shouldAttemptQuotaFailover({
        failedRun: run,
        failure: usageLimitFailure,
        runs: [run],
        thread: makeThread({
          limitRecovery: {
            runId: rootRunId,
            resetAt: DateTime.formatIso(now),
            autoResume: false,
            cancelled: true,
          },
        }),
        isBalanceRelay: false,
        autoFailoverEnabled: true,
      }),
    );
    assert.isFalse(
      QuotaFailoverWorker.shouldAttemptQuotaFailover({
        failedRun: run,
        failure: usageLimitFailure,
        runs: [run, makeRun({ id: RunId.make("run:queued"), status: "queued", ordinal: 2 })],
        thread,
        isBalanceRelay: false,
        autoFailoverEnabled: true,
      }),
    );
  });
});

describe("QuotaFailoverWorker reactive flow", () => {
  it.effect(
    "resumes on the same instance after clean reset credit redemption, else hot-switches to next instance",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<unknown>();
        const dispatched =
          yield* Queue.unbounded<
            Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
              ? C
              : never
          >();
        const recorded = yield* Ref.make(0);
        const redeemResult = yield* Ref.make({ redeemed: true, quotaCleared: true });
        const failedRun = makeRun({});

        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: makeThread(),
                    runs: [failedRun],
                    runtimeRequests: [],
                    providerThreads: [],
                    turnItems: [
                      {
                        type: "error",
                        status: "failed",
                        runId: rootRunId,
                        nodeId: failedRun.rootNodeId,
                        ordinal: 1,
                        updatedAt: now,
                        id: "item:err",
                        failure: usageLimitFailure,
                      },
                    ],
                  } as never),
              }),
              ServerSettings.layerTest({
                autoResumeLimitedThreads: true,
                modelOrchestration: {
                  enabled: true,
                  autoAdaptEffort: true,
                  primaryOrchestrator: null,
                  roleBindings: {},
                },
              }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                recordFailure: () => Ref.update(recorded, (n) => n + 1),
                selectForModel: () =>
                  Effect.succeedSome({
                    modelSelection: { instanceId: aUltra, model: "claude-opus-5-5" },
                    provider: {} as never,
                    tier: 2,
                    accountIdentity: { key: "antigravity:email:ultra", kind: "single" },
                    reason: "failover",
                  }),
              }),
              Layer.mock(AutoResetCreditService.AutoResetCreditService)({
                tryRedeemForFailure: () => Ref.get(redeemResult),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          yield* Queue.offer(events, {
            type: "run.updated",
            threadId,
            payload: failedRun,
          });
          const first = yield* Queue.take(dispatched);
          assert.equal(first.type, "message.dispatch");
          if (first.type === "message.dispatch") {
            assert.equal(first.quotaFailoverOfRunId, rootRunId);
            assert.equal(first.modelSelection?.instanceId, aPro);
            assert.equal(first.creationSource, "server");
            assert.equal(
              first.commandId,
              CommandId.make(`limit-failover:${threadId}:${rootRunId}:${aPro}:redeem`),
            );
          }

          yield* Ref.set(redeemResult, { redeemed: false, quotaCleared: false });
          yield* Queue.offer(events, {
            type: "run.updated",
            threadId,
            payload: failedRun,
          });
          yield* TestClock.adjust("4 seconds");
          const second = yield* Queue.take(dispatched);
          assert.equal(second.type, "message.dispatch");
          if (second.type === "message.dispatch") {
            assert.equal(second.quotaFailoverOfRunId, rootRunId);
            assert.equal(second.modelSelection?.instanceId, aUltra);
            assert.include(second.text, "Structured Handoff Checkpoint:");
          }
          assert.equal(yield* Ref.get(recorded), 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("stops dispatching once MAX_HOT_FAILOVER_HOPS is reached", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<unknown>();
      const dispatched = yield* Ref.make(0);
      const selectCalls = yield* Ref.make(0);
      const doneRecording = yield* Deferred.make<void>();
      const r0 = makeRun({ id: rootRunId, providerInstanceId: aPro, ordinal: 1 });
      const r1 = makeRun({
        id: hop1RunId,
        providerInstanceId: aUltra,
        ordinal: 2,
        quotaFailoverOfRunId: rootRunId,
      });
      const r2 = makeRun({
        id: RunId.make("run:hop2"),
        providerInstanceId: ProviderInstanceId.make("antigravity_a3"),
        ordinal: 3,
        quotaFailoverOfRunId: hop1RunId,
      });
      const r3 = makeRun({
        id: RunId.make("run:hop3"),
        providerInstanceId: ProviderInstanceId.make("antigravity_a4"),
        ordinal: 4,
        quotaFailoverOfRunId: r2.id,
      });

      const layer = QuotaFailoverWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
              dispatch: () => Ref.update(dispatched, (n) => n + 1).pipe(Effect.as(startedRun)),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: () =>
                Effect.succeed({
                  thread: makeThread({ providerInstanceId: r3.providerInstanceId }),
                  runs: [r0, r1, r2, r3],
                  runtimeRequests: [],
                  providerThreads: [],
                  turnItems: [
                    {
                      type: "error",
                      status: "failed",
                      runId: r3.id,
                      nodeId: r3.rootNodeId,
                      ordinal: 1,
                      updatedAt: now,
                      id: "item:err-hop3",
                      failure: usageLimitFailure,
                    },
                  ],
                } as never),
            }),
            ServerSettings.layerTest({
              modelOrchestration: {
                enabled: true,
                autoAdaptEffort: true,
                primaryOrchestrator: null,
                roleBindings: {},
              },
            }),
            Layer.mock(QuotaRoutingService.QuotaRoutingService)({
              recordFailure: () => Deferred.succeed(doneRecording, undefined).pipe(Effect.asVoid),
              selectForModel: () =>
                Ref.update(selectCalls, (n) => n + 1).pipe(Effect.as(Option.none())),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        yield* Queue.offer(events, { type: "run.updated", threadId, payload: r3 });
        yield* Deferred.await(doneRecording);
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(selectCalls), 0);
        assert.equal(yield* Ref.get(dispatched), 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "excludes remote-unsupported providers like OpenCode when failing over a remote workspace thread",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<unknown>();
        const dispatched =
          yield* Queue.unbounded<
            Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
              ? C
              : never
          >();
        const openCodeId = ProviderInstanceId.make("opencode");
        const opencodeDriver = ProviderDriverKind.make("opencode");
        const agyDriver = ProviderDriverKind.make("antigravity");
        const nowIso = DateTime.formatIso(now);
        const resetIso = DateTime.formatIso(DateTime.add(now, { hours: 5 }));
        const providers: ReadonlyArray<ServerProvider> = [
          {
            instanceId: aPro,
            driver: agyDriver,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", email: "pro@example.com" },
            checkedAt: nowIso,
            models: [
              { slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: nowIso,
              windows: [
                {
                  id: "3p-5h",
                  kind: "session",
                  label: "3P",
                  usedPercent: 100,
                  resetsAt: resetIso,
                },
              ],
            },
          },
          {
            instanceId: openCodeId,
            driver: opencodeDriver,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: nowIso,
            models: [
              { slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: nowIso,
              windows: [
                {
                  id: "session",
                  kind: "session",
                  label: "Session",
                  usedPercent: 0,
                  resetsAt: resetIso,
                },
              ],
            },
          },
          {
            instanceId: aUltra,
            driver: agyDriver,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", email: "ultra@example.com" },
            checkedAt: nowIso,
            models: [
              { slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: nowIso,
              windows: [
                {
                  id: "3p-5h",
                  kind: "session",
                  label: "3P",
                  usedPercent: 40,
                  resetsAt: resetIso,
                },
              ],
            },
          },
        ];
        const failedRun = makeRun({
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
        });
        const baseDeps = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Effect.succeed([]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([aPro, openCodeId, aUltra]),
          }),
          ServerSettings.layerTest({
            modelOrchestration: {
              enabled: true,
              autoAdaptEffort: true,
              primaryOrchestrator: null,
              roleBindings: {},
            },
            providerInstances: {
              [aPro]: { driver: agyDriver, enabled: true },
              [openCodeId]: { driver: opencodeDriver, enabled: true },
              [aUltra]: { driver: agyDriver, enabled: true },
            },
          }),
        );
        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: makeThread({ worktreePath: "/tmp/.zxcz-remote/project:failover" }),
                    runs: [failedRun],
                    runtimeRequests: [],
                    providerThreads: [],
                    turnItems: [
                      {
                        type: "error",
                        status: "failed",
                        runId: rootRunId,
                        nodeId: failedRun.rootNodeId,
                        ordinal: 1,
                        updatedAt: now,
                        id: "item:err-remote",
                        failure: usageLimitFailure,
                      },
                    ],
                  } as never),
              }),
              QuotaRoutingService.layer.pipe(Layer.provide(baseDeps)),
              baseDeps,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: failedRun });
          yield* TestClock.adjust("4 seconds");
          const cmd = yield* Queue.take(dispatched);
          assert.equal(cmd.type, "message.dispatch");
          if (cmd.type === "message.dispatch") {
            assert.equal(cmd.modelSelection?.instanceId, aUltra);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "falls back across models on the same Antigravity instance (3p -> gemini) when no same-model route remains",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<unknown>();
        const dispatched =
          yield* Queue.unbounded<
            Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
              ? C
              : never
          >();
        const agyDriver = ProviderDriverKind.make("antigravity");
        const nowIso = DateTime.formatIso(now);
        const resetIso = DateTime.formatIso(DateTime.add(now, { hours: 5 }));
        const providers: ReadonlyArray<ServerProvider> = [
          {
            instanceId: aPro,
            driver: agyDriver,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", email: "pro@example.com" },
            checkedAt: nowIso,
            models: [
              { slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null },
              { slug: "gemini-4-neon", name: "Gemini", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: nowIso,
              windows: [
                {
                  id: "3p-5h",
                  kind: "session",
                  label: "3P",
                  usedPercent: 100,
                  resetsAt: resetIso,
                },
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini",
                  usedPercent: 15,
                  resetsAt: resetIso,
                },
              ],
            },
          },
        ];
        const failedRun = makeRun({
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
        });
        const baseDeps = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Effect.succeed([]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([aPro]),
          }),
          ServerSettings.layerTest({
            autoResumeLimitedThreads: true,
            modelOrchestration: {
              enabled: true,
              autoAdaptEffort: true,
              primaryOrchestrator: { instanceId: aPro, model: "claude-opus-5-5" },
              primaryOrchestratorFallbacks: [{ instanceId: aPro, model: "gemini-4-neon" }],
              roleBindings: {},
            },
            providerInstances: {
              [aPro]: { driver: agyDriver, enabled: true },
            },
          }),
        );
        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: makeThread({ providerInstanceId: aPro }),
                    runs: [failedRun],
                    runtimeRequests: [],
                    providerThreads: [],
                    turnItems: [
                      {
                        type: "error",
                        status: "failed",
                        runId: rootRunId,
                        nodeId: failedRun.rootNodeId,
                        ordinal: 1,
                        updatedAt: now,
                        id: "item:err-3p",
                        failure: usageLimitFailure,
                      },
                    ],
                  } as never),
              }),
              QuotaRoutingService.layer.pipe(Layer.provide(baseDeps)),
              baseDeps,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: failedRun });
          yield* TestClock.adjust("4 seconds");
          const cmd = yield* Queue.take(dispatched);
          assert.equal(cmd.type, "message.dispatch");
          if (cmd.type === "message.dispatch") {
            assert.equal(cmd.modelSelection?.instanceId, aPro);
            assert.equal(cmd.modelSelection?.model, "gemini-4-neon");
            assert.equal(
              cmd.commandId,
              CommandId.make(`limit-failover:${threadId}:${rootRunId}:${aPro}:gemini-4-neon`),
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  const runCodexFailover = (input: {
    readonly failedModel: string;
    readonly usedPercent: Readonly<Record<string, number>>;
    readonly fallbacks: ReadonlyArray<string>;
    readonly orchestrationEnabled?: boolean;
    readonly busyTurns?: number;
    readonly failedModelListed?: boolean;
    readonly rejectDispatch?: boolean;
    readonly supersedeDispatch?: boolean;
  }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(now));
      const events = yield* Queue.unbounded<unknown>();
      const dispatched =
        yield* Queue.unbounded<Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]>();
      const codexDriver = ProviderDriverKind.make("codex");
      const resetsAt = DateTime.formatIso(DateTime.add(now, { hours: 5 }));
      const instanceFor = (model: string) =>
        ProviderInstanceId.make(`codex_${model.replace(/[^a-z0-9]/g, "_")}`);
      const provider = (instanceId: ProviderInstanceId, model: string): ServerProvider => ({
        instanceId,
        driver: codexDriver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", email: `${instanceId}@example.com` },
        checkedAt: DateTime.formatIso(now),
        models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: DateTime.formatIso(now),
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "5h",
              usedPercent: input.usedPercent[model] ?? 100,
              resetsAt,
            },
          ],
        },
      });
      const failedInstance = ProviderInstanceId.make("codex");
      const providers = [
        {
          ...provider(failedInstance, input.failedModel),
          usageLimits: {
            checkedAt: DateTime.formatIso(now),
            windows: [
              { id: "primary", kind: "session" as const, label: "5h", usedPercent: 100, resetsAt },
            ],
          },
        },
        ...input.fallbacks.map((model) => provider(instanceFor(model), model)),
      ];
      const [top, ...rest] = input.fallbacks;
      const failedRun = makeRun({
        providerInstanceId: failedInstance,
        modelSelection: { instanceId: failedInstance, model: input.failedModel },
      });
      const baseDeps = Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed(providers.map(({ instanceId }) => instanceId)),
        }),
        ServerSettings.layerTest({
          modelOrchestration: {
            enabled: input.orchestrationEnabled ?? true,
            autoAdaptEffort: true,
            primaryOrchestrator: { instanceId: instanceFor(top!), model: top! },
            // The failed model ranks last, so every other entry sits above it.
            primaryOrchestratorFallbacks: [
              ...rest.map((model) => ({ instanceId: instanceFor(model), model })),
              ...(input.failedModelListed === false
                ? []
                : [{ instanceId: failedInstance, model: input.failedModel }]),
            ],
            roleBindings: {},
          },
          providerInstances: Object.fromEntries(
            providers.map(({ instanceId }) => [instanceId, { driver: codexDriver, enabled: true }]),
          ),
        }),
      );
      const layer = QuotaFailoverWorker.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
              dispatch: (command) =>
                Queue.offer(dispatched, command).pipe(
                  Effect.andThen(
                    input.rejectDispatch === true
                      ? Effect.fail(
                          new Orchestrator.OrchestratorDispatchError({
                            commandId: command.commandId,
                            commandType: command.type,
                            cause: "rejected",
                          }),
                        )
                      : Effect.succeed(
                          input.supersedeDispatch === true
                            ? { sequence: 1, storedEvents: [] }
                            : startedRun,
                        ),
                  ),
                ),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: () =>
                Effect.succeed({
                  thread: makeThread({
                    providerInstanceId: failedInstance,
                    modelSelection: failedRun.modelSelection,
                  }),
                  runs: [failedRun],
                  runtimeRequests: [],
                  providerThreads: [],
                  turnItems: [
                    {
                      type: "error",
                      status: "failed",
                      runId: rootRunId,
                      nodeId: failedRun.rootNodeId,
                      ordinal: 1,
                      updatedAt: now,
                      id: "item:err-codex",
                      failure: usageLimitFailure,
                    },
                  ],
                } as never),
            }),
            QuotaRoutingService.layer.pipe(Layer.provide(baseDeps)),
            baseDeps,
          ),
        ),
      );
      return yield* Effect.gen(function* () {
        const quotaRouting = yield* QuotaRoutingService.QuotaRoutingService;
        for (let turn = 0; turn < (input.busyTurns ?? 0); turn += 1) {
          yield* quotaRouting.registerActiveTurn({
            instanceId: instanceFor(top!),
            runId: RunId.make(`busy:${turn}`),
          });
        }
        yield* Queue.offer(events, { type: "run.updated", threadId, payload: failedRun });
        yield* TestClock.adjust("10 seconds");
        if (input.rejectDispatch === true || input.supersedeDispatch === true) {
          const freeSlot = yield* quotaRouting.selectForModel({
            model: top!,
            projectId,
            maxConcurrentTurnsPerAccount: 1,
          });
          assert.isTrue(Option.isSome(freeSlot));
        }
        return (yield* Queue.clear(dispatched)).flatMap((command) =>
          command.type === "message.dispatch" ? [command.modelSelection?.model] : [],
        );
      }).pipe(Effect.provide(layer));
    });

  it.effect(
    "moves up to a better model that has quota instead of waiting for the limited one",
    () =>
      Effect.gen(function* () {
        assert.deepEqual(
          yield* runCodexFailover({
            failedModel: "gpt-6.1-terra",
            fallbacks: ["gpt-6.2-sol"],
            usedPercent: { "gpt-6.2-sol": 20 },
          }),
          ["gpt-6.2-sol"],
        );
      }),
  );

  it.effect("keeps the chosen model while model orchestration is off", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* runCodexFailover({
          failedModel: "gpt-6.1-terra",
          fallbacks: ["gpt-6.2-sol"],
          usedPercent: { "gpt-6.2-sol": 20 },
          orchestrationEnabled: false,
        }),
        [],
      );
    }),
  );

  it.effect("adds one turn to a busy account with quota when no idle route is left", () =>
    Effect.gen(function* () {
      const input = {
        failedModel: "gpt-6.1-terra",
        fallbacks: ["gpt-6.2-sol"],
        usedPercent: { "gpt-6.2-sol": 20 },
      };
      assert.deepEqual(yield* runCodexFailover({ ...input, busyTurns: 2 }), ["gpt-6.2-sol"]);
      assert.deepEqual(yield* runCodexFailover({ ...input, busyTurns: 3 }), []);
    }),
  );

  it.effect("keeps a model that is not in the fallback list", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* runCodexFailover({
          failedModel: "gpt-6.1-terra",
          fallbacks: ["gpt-6.2-sol"],
          usedPercent: { "gpt-6.2-sol": 20 },
          failedModelListed: false,
        }),
        [],
      );
    }),
  );

  it.effect.each([
    ["is rejected", { rejectDispatch: true }],
    ["loses to a Stop or a newer message", { supersedeDispatch: true }],
  ] as const)("frees the reserved slot when a switch %s", ([, outcome]) =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* runCodexFailover({
          failedModel: "gpt-6.1-terra",
          fallbacks: ["gpt-6.2-sol"],
          usedPercent: { "gpt-6.2-sol": 20 },
          ...outcome,
        }),
        ["gpt-6.2-sol"],
      );
    }),
  );

  it.effect("retries next candidate when orchestrator.dispatch rejects a candidate", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<unknown>();
      const attempts = yield* Ref.make<ReadonlyArray<string>>([]);
      const succeeded = yield* Deferred.make<void>();
      const agyDriver = ProviderDriverKind.make("antigravity");
      const nowIso = DateTime.formatIso(now);
      const resetIso = DateTime.formatIso(DateTime.add(now, { hours: 5 }));
      const aThird = ProviderInstanceId.make("antigravity_a3");
      const providers: ReadonlyArray<ServerProvider> = [aPro, aUltra, aThird].map((instanceId) => ({
        instanceId,
        driver: agyDriver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", email: `${instanceId}@example.com` },
        checkedAt: nowIso,
        models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: nowIso,
          windows: [
            {
              id: "3p-5h",
              kind: "session",
              label: "3P",
              usedPercent: instanceId === aPro ? 100 : 10,
              resetsAt: resetIso,
            },
          ],
        },
      }));
      const failedRun = makeRun({
        providerInstanceId: aPro,
        modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
      });
      const baseDeps = Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers),
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([aPro, aUltra, aThird]),
        }),
        ServerSettings.layerTest({
          modelOrchestration: {
            enabled: true,
            autoAdaptEffort: true,
            primaryOrchestrator: null,
            roleBindings: {},
          },
          providerInstances: {
            [aPro]: { driver: agyDriver, enabled: true },
            [aUltra]: { driver: agyDriver, enabled: true },
            [aThird]: { driver: agyDriver, enabled: true },
          },
        }),
      );
      const layer = QuotaFailoverWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type !== "message.dispatch" || !command.modelSelection) {
                    return startedRun;
                  }
                  const id = command.modelSelection.instanceId;
                  yield* Ref.update(attempts, (list) => [...list, id]);
                  if (id === aUltra) {
                    return yield* Effect.fail(
                      new Error("wrapped ProviderSwitchPlanError") as never,
                    );
                  }
                  yield* Deferred.succeed(succeeded, undefined);
                  return startedRun;
                }),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: () =>
                Effect.succeed({
                  thread: makeThread({ providerInstanceId: aPro }),
                  runs: [failedRun],
                  runtimeRequests: [],
                  providerThreads: [],
                  turnItems: [
                    {
                      type: "error",
                      status: "failed",
                      runId: rootRunId,
                      nodeId: failedRun.rootNodeId,
                      ordinal: 1,
                      updatedAt: now,
                      id: "item:err-retry",
                      failure: usageLimitFailure,
                    },
                  ],
                } as never),
            }),
            QuotaRoutingService.layer.pipe(Layer.provide(baseDeps)),
            baseDeps,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* Queue.offer(events, { type: "run.updated", threadId, payload: failedRun });
        yield* TestClock.adjust("4 seconds");
        yield* Deferred.await(succeeded);
        assert.deepEqual(yield* Ref.get(attempts), [aUltra, aThird]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "still attempts opted-in reset-credit redemption on usage_limit when auto-failover is disabled without dispatching a resume turn",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<unknown>();
        const dispatched = yield* Ref.make(0);
        const redeemedCalled = yield* Deferred.make<ProviderInstanceId>();
        const failedRun = makeRun({ id: rootRunId, providerInstanceId: aPro, ordinal: 1 });
        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: () => Ref.update(dispatched, (n) => n + 1).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: makeThread(),
                    runs: [failedRun],
                    runtimeRequests: [],
                    providerThreads: [],
                    turnItems: [
                      {
                        type: "error",
                        status: "failed",
                        runId: rootRunId,
                        nodeId: failedRun.rootNodeId,
                        ordinal: 1,
                        updatedAt: now,
                        id: "item:err-auto-off",
                        failure: usageLimitFailure,
                      },
                    ],
                  } as never),
              }),
              ServerSettings.layerTest({
                modelOrchestration: {
                  enabled: false,
                  autoAdaptEffort: false,
                  primaryOrchestrator: null,
                  roleBindings: {},
                },
              }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                recordFailure: () => Effect.void,
              }),
              Layer.mock(AutoResetCreditService.AutoResetCreditService)({
                tryRedeemForFailure: (input) =>
                  Deferred.succeed(redeemedCalled, input.instanceId).pipe(
                    Effect.as({ redeemed: true, outcome: "reset" as const, quotaCleared: true }),
                  ),
              }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: failedRun });
          const calledInstance = yield* Deferred.await(redeemedCalled);
          assert.equal(calledInstance, aPro);
          yield* Effect.yieldNow;
          assert.equal(yield* Ref.get(dispatched), 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "switches 429 failures to another healthy same-model account, skips shared single-account identity, and stops at MAX_HOT_FAILOVER_HOPS",
    () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const codex1 = ProviderInstanceId.make("codex");
        const codex1Alias = ProviderInstanceId.make("codex-alias");
        const codex2 = ProviderInstanceId.make("codex-2");
        const codex3 = ProviderInstanceId.make("codex-3");
        const model = "gpt-6.2-sol";
        const options = [{ id: "reasoningEffort", value: "high" }] as const;
        const makeCodexProvider = (instanceId: ProviderInstanceId, email: string): ServerProvider =>
          ({
            instanceId,
            displayName: instanceId,
            driver: codexDriver,
            installed: true,
            enabled: true,
            status: "ready",
            auth: { status: "authenticated", email },
            models: [
              {
                slug: model,
                name: "Sol",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Effort",
                      type: "select",
                      options: [{ id: "high", label: "High" }],
                    },
                  ],
                },
              },
            ],
            usageLimits: {
              checkedAt: "2026-12-24T11:59:00.000Z",
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "5h",
                  usedPercent: 20,
                  resetsAt: "2026-12-24T16:00:00.000Z",
                },
              ],
            },
          }) as unknown as ServerProvider;

        const baseDeps = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              makeCodexProvider(codex1, "same-owner@example.com"),
              makeCodexProvider(codex1Alias, "same-owner@example.com"),
              makeCodexProvider(codex2, "other-owner@example.com"),
              makeCodexProvider(codex3, "third-owner@example.com"),
            ]),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
          ServerSettings.layerTest({
            providerInstances: {
              [codex1]: { driver: codexDriver, enabled: true },
              [codex1Alias]: { driver: codexDriver, enabled: true },
              [codex2]: { driver: codexDriver, enabled: true },
              [codex3]: { driver: codexDriver, enabled: true },
            },
            modelOrchestration: {
              enabled: true,
              autoAdaptEffort: false,
              primaryOrchestrator: { instanceId: codex1, model },
              roleBindings: {},
            },
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([codex1, codex1Alias, codex2, codex3]),
          }),
        );

        const events = yield* Queue.unbounded<unknown>();
        const dispatchedSelections = yield* Ref.make<Array<OrchestrationV2Run["modelSelection"]>>(
          [],
        );
        const firstSwitchDone = yield* Deferred.make<void>();
        const hopCapHandled = yield* Deferred.make<void>();
        const failedRun1 = makeRun({
          id: rootRunId,
          providerInstanceId: codex1,
          ordinal: 1,
          modelSelection: { instanceId: codex1, model, options },
        });
        const hop2Id = RunId.make("run:hop2");
        const hop3Run = makeRun({
          id: RunId.make("run:hop3"),
          providerInstanceId: codex2,
          ordinal: 4,
          quotaFailoverOfRunId: hop2Id,
          modelSelection: { instanceId: codex2, model, options },
        });
        const hopChainRuns = [
          failedRun1,
          makeRun({
            id: hop1RunId,
            providerInstanceId: codex1Alias,
            ordinal: 2,
            quotaFailoverOfRunId: rootRunId,
            modelSelection: { instanceId: codex1Alias, model, options },
          }),
          makeRun({
            id: hop2Id,
            providerInstanceId: codex2,
            ordinal: 3,
            quotaFailoverOfRunId: hop1RunId,
            modelSelection: { instanceId: codex2, model, options },
          }),
          hop3Run,
        ];
        const activeStateRef = yield* Ref.make<{
          readonly runs: ReadonlyArray<OrchestrationV2Run>;
          readonly errRun: OrchestrationV2Run;
        }>({ runs: [failedRun1], errRun: failedRun1 });

        const sentinelThreadId = ThreadId.make("thread:sentinel");
        const sentinelRun = makeRun({ id: RunId.make("run:sentinel"), threadId: sentinelThreadId });

        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) =>
                  Effect.gen(function* () {
                    if (command.type === "message.dispatch" && command.modelSelection) {
                      yield* Ref.update(dispatchedSelections, (list) => [
                        ...list,
                        command.modelSelection!,
                      ]);
                      yield* Deferred.succeed(firstSwitchDone, undefined);
                    }
                    return startedRun;
                  }),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: (reqThreadId) =>
                  Effect.gen(function* () {
                    if (reqThreadId === sentinelThreadId) {
                      yield* Deferred.succeed(hopCapHandled, undefined);
                      return yield* Effect.fail(new Error("sentinel") as never);
                    }
                    const { runs, errRun } = yield* Ref.get(activeStateRef);
                    return {
                      thread: makeThread({
                        providerInstanceId: errRun.providerInstanceId,
                        modelSelection: errRun.modelSelection,
                      }),
                      runs,
                      runtimeRequests: [],
                      providerThreads: [],
                      turnItems: [
                        {
                          type: "error",
                          status: "failed",
                          runId: errRun.id,
                          nodeId: errRun.rootNodeId,
                          ordinal: 1,
                          updatedAt: now,
                          id: `item:err-${errRun.id}`,
                          failure: usageLimitFailure,
                        },
                      ],
                    } as never;
                  }),
              }),
              QuotaRoutingService.layer.pipe(Layer.provide(baseDeps)),
              baseDeps,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          // 1. 429 on codex1 skips codex1Alias (same email identity) and dispatches a healthy other-owner account with same model & options.
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: failedRun1 });
          yield* TestClock.adjust("4 seconds");
          yield* Deferred.await(firstSwitchDone);
          const firstPick = (yield* Ref.get(dispatchedSelections))[0];
          assert.isTrue(firstPick?.instanceId === codex2 || firstPick?.instanceId === codex3);
          assert.equal(firstPick?.model, model);
          assert.deepEqual(firstPick?.options, options);

          // 2. Once MAX_HOT_FAILOVER_HOPS (3) is reached, wait for sequential sentinel event after hop3Run finishes and verify no failover dispatch occurred even with untried healthy codex3.
          yield* Ref.set(activeStateRef, { runs: hopChainRuns, errRun: hop3Run });
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: hop3Run });
          yield* Queue.offer(events, {
            type: "run.updated",
            threadId: sentinelThreadId,
            payload: sentinelRun,
          });
          yield* TestClock.adjust("4 seconds");
          yield* Deferred.await(hopCapHandled);
          assert.equal((yield* Ref.get(dispatchedSelections)).length, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "holds burst 429 (<=60s) on the same account to preserve Prompt Cache without blocking other threads",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const events = yield* Queue.unbounded<unknown>();
        const dispatched =
          yield* Queue.unbounded<
            Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
              ? C
              : never
          >();
        const threadA = ThreadId.make("thread:burst-a");
        const threadB = ThreadId.make("thread:hard-b");
        const runA = makeRun({
          id: RunId.make("run:burst-a"),
          threadId: threadA,
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
        });
        const runB = makeRun({
          id: RunId.make("run:hard-b"),
          threadId: threadB,
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
        });
        const burstFailure: OrchestrationV2ProviderFailure = {
          class: "usage_limit",
          code: "rate_limit_exceeded",
          message: "HTTP 429 Too Many Requests; Retry-After: 15s",
          retryable: true,
        };
        const recordFailureCalls = yield* Ref.make(0);
        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: (reqThreadId) =>
                  Effect.succeed(
                    reqThreadId === threadA
                      ? {
                          thread: makeThread({ id: threadA, providerInstanceId: aPro }),
                          runs: [runA],
                          runtimeRequests: [],
                          providerThreads: [],
                          turnItems: [
                            {
                              type: "error",
                              status: "failed",
                              runId: runA.id,
                              nodeId: runA.rootNodeId,
                              ordinal: 1,
                              updatedAt: now,
                              id: "item:burst-a",
                              failure: burstFailure,
                            },
                          ],
                        }
                      : {
                          thread: makeThread({ id: threadB, providerInstanceId: aPro }),
                          runs: [runB],
                          runtimeRequests: [],
                          providerThreads: [],
                          turnItems: [
                            {
                              type: "error",
                              status: "failed",
                              runId: runB.id,
                              nodeId: runB.rootNodeId,
                              ordinal: 1,
                              updatedAt: now,
                              id: "item:hard-b",
                              failure: usageLimitFailure,
                            },
                          ],
                        },
                  ) as never,
              }),
              ServerSettings.layerTest({
                autoResumeLimitedThreads: true,
                modelOrchestration: {
                  enabled: true,
                  autoAdaptEffort: true,
                  primaryOrchestrator: null,
                  roleBindings: {},
                },
              }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                recordFailure: () => Ref.update(recordFailureCalls, (n) => n + 1),
                selectForModel: () =>
                  Effect.succeedSome({
                    modelSelection: { instanceId: aUltra, model: "claude-opus-5-5" },
                    provider: {} as never,
                    tier: 2,
                    accountIdentity: { key: "antigravity:email:ultra", kind: "single" },
                    reason: "failover",
                  }),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          // Thread A hits burst 429 (15s wait); Thread B hits hard 5h limit (1-3s jitter).
          yield* Queue.offer(events, { type: "run.updated", threadId: threadA, payload: runA });
          yield* Queue.offer(events, { type: "run.updated", threadId: threadB, payload: runB });

          // After 4s, Thread B fails over to aUltra while Thread A is still waiting in place!
          yield* TestClock.adjust("4 seconds");
          const first = yield* Queue.take(dispatched);
          assert.equal(first.type, "message.dispatch");
          if (first.type === "message.dispatch") {
            assert.equal(first.threadId, threadB);
            assert.equal(first.modelSelection?.instanceId, aUltra);
            assert.include(first.text, "Structured Handoff Checkpoint:");
          }

          // After another 15s, Thread A retries on the SAME account (aPro) after recording a short 429 cooldown.
          yield* TestClock.adjust("15 seconds");
          const second = yield* Queue.take(dispatched);
          assert.equal(second.type, "message.dispatch");
          if (second.type === "message.dispatch") {
            assert.equal(second.threadId, threadA);
            assert.equal(second.modelSelection?.instanceId, aPro);
            assert.include(second.text, "Rate limit lifted");
          }
          assert.equal(yield* Ref.get(recordFailureCalls), 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "switches to a plentiful native account at turn completion boundary when 5h usage reaches >=90% soft threshold",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const events = yield* Queue.unbounded<unknown>();
        const dispatched =
          yield* Queue.unbounded<
            Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
              ? C
              : never
          >();
        const refreshedInstances = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
        const agyDriver = ProviderDriverKind.make("antigravity");
        const nowIso = DateTime.formatIso(now);
        const resetIso = DateTime.formatIso(DateTime.add(now, { hours: 4 }));
        const providers: ReadonlyArray<ServerProvider> = [
          {
            instanceId: aPro,
            driver: agyDriver,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", email: "pro@example.com" },
            checkedAt: nowIso,
            models: [
              { slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: nowIso,
              windows: [
                { id: "3p-5h", kind: "session", label: "3P", usedPercent: 92, resetsAt: resetIso },
              ],
            },
          },
          {
            instanceId: aUltra,
            driver: agyDriver,
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", email: "ultra@example.com" },
            checkedAt: nowIso,
            models: [
              { slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
            usageLimits: {
              checkedAt: nowIso,
              windows: [
                { id: "3p-5h", kind: "session", label: "3P", usedPercent: 20, resetsAt: resetIso },
              ],
            },
          },
        ];
        const completedRun = makeRun({
          id: RunId.make("run:warm-boundary"),
          status: "completed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
        });
        const baseDeps = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
            refreshUsageLimits: (id) =>
              id === undefined
                ? Effect.void
                : Ref.update(refreshedInstances, (list) => [...list, id]),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([aPro, aUltra]),
          }),
          ServerSettings.layerTest({
            autoResumeLimitedThreads: true,
            providerInstances: {
              [aPro]: { driver: agyDriver, enabled: true },
              [aUltra]: { driver: agyDriver, enabled: true },
            },
          }),
        );
        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: makeThread({
                      providerInstanceId: aPro,
                      modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
                    }),
                    runs: [completedRun],
                    runtimeRequests: [],
                    providerThreads: [],
                    turnItems: [],
                  } as never),
              }),
              QuotaRoutingService.layer.pipe(Layer.provide(baseDeps)),
              baseDeps,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: completedRun });
          const cmd = yield* Queue.take(dispatched);
          assert.equal(cmd.type, "thread.model-selection.set");
          if (cmd.type === "thread.model-selection.set") {
            assert.equal(cmd.modelSelection.instanceId, aUltra);
            assert.equal(cmd.modelSelection.model, "claude-opus-5-5");
          }
          assert.deepEqual(yield* Ref.get(refreshedInstances), [aPro]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "does not let in-place burst retries consume MAX_HOT_FAILOVER_HOPS when a hard 5h limit follows",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const events = yield* Queue.unbounded<unknown>();
        const dispatched =
          yield* Queue.unbounded<
            Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
              ? C
              : never
          >();
        const aThird = ProviderInstanceId.make("antigravity_c");
        const aFourth = ProviderInstanceId.make("antigravity_d");
        const runRoot = makeRun({
          id: RunId.make("run:root"),
          ordinal: 1,
          status: "failed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
          userMessageId: MessageId.make("msg:root"),
        });
        const burstRetry1 = makeRun({
          id: RunId.make("run:burst1"),
          ordinal: 2,
          status: "failed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
          userMessageId: MessageId.make("burst-retry:run:root"),
          quotaFailoverOfRunId: runRoot.id,
        });
        const burstRetry2 = makeRun({
          id: RunId.make("run:burst2"),
          ordinal: 3,
          status: "failed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
          userMessageId: MessageId.make("burst-retry:run:burst1"),
          quotaFailoverOfRunId: burstRetry1.id,
        });
        const crossHop1 = makeRun({
          id: RunId.make("run:hop1"),
          ordinal: 4,
          status: "failed",
          providerInstanceId: aUltra,
          modelSelection: { instanceId: aUltra, model: "claude-opus-5-5" },
          userMessageId: MessageId.make("msg:hop1"),
          quotaFailoverOfRunId: burstRetry2.id,
        });
        const crossHop2 = makeRun({
          id: RunId.make("run:hop2"),
          ordinal: 5,
          status: "failed",
          providerInstanceId: aThird,
          modelSelection: { instanceId: aThird, model: "claude-opus-5-5" },
          userMessageId: MessageId.make("msg:hop2"),
          quotaFailoverOfRunId: crossHop1.id,
        });

        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: makeThread({
                      providerInstanceId: aThird,
                      modelSelection: { instanceId: aThird, model: "claude-opus-5-5" },
                    }),
                    runs: [runRoot, burstRetry1, burstRetry2, crossHop1, crossHop2],
                    runtimeRequests: [],
                    providerThreads: [],
                    turnItems: [
                      {
                        type: "error",
                        status: "failed",
                        runId: crossHop2.id,
                        nodeId: crossHop2.rootNodeId,
                        ordinal: 1,
                        updatedAt: now,
                        id: "item:hop2",
                        failure: {
                          class: "usage_limit",
                          code: "usage_limit",
                          message: "5-hour usage limit reached",
                          retryable: false,
                          resetAt: DateTime.formatIso(DateTime.add(now, { hours: 4 })),
                        },
                      },
                    ],
                  } as never),
              }),
              ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                recordFailure: () => Effect.void,
                selectForModel: () =>
                  Effect.succeedSome({
                    modelSelection: { instanceId: aFourth, model: "claude-opus-5-5" },
                    provider: {} as never,
                    tier: 2,
                    accountIdentity: { key: "antigravity:email:d", kind: "single" },
                    reason: "failover",
                  }),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          // 2 in-place burst retries + 2 cross-account hops = only 2 cross hops so far (< MAX_HOT_FAILOVER_HOPS = 3).
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: crossHop2 });
          yield* TestClock.adjust("4 seconds");
          const cmd = yield* Queue.take(dispatched);
          assert.equal(cmd.type, "message.dispatch");
          if (cmd.type === "message.dispatch") {
            assert.equal(cmd.modelSelection?.instanceId, aFourth);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "warm turn-boundary switch skips a 94% candidate to pick a 20% candidate and respects manual user model changes",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const events = yield* Queue.unbounded<unknown>();
        const dispatched =
          yield* Queue.unbounded<
            Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
              ? C
              : never
          >();
        const aBusy = ProviderInstanceId.make("antigravity_busy");
        const agyDriver = ProviderDriverKind.make("antigravity");
        const nowIso = DateTime.formatIso(now);
        const resetIso = DateTime.formatIso(DateTime.add(now, { hours: 4 }));
        const makeAgyProvider = (
          instanceId: ProviderInstanceId,
          email: string,
          usedPercent: number,
        ): ServerProvider => ({
          instanceId,
          driver: agyDriver,
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", email },
          checkedAt: nowIso,
          models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: nowIso,
            windows: [
              { id: "3p-5h", kind: "session", label: "3P", usedPercent, resetsAt: resetIso },
            ],
          },
        });
        const providers: ReadonlyArray<ServerProvider> = [
          makeAgyProvider(aPro, "pro@example.com", 92),
          makeAgyProvider(aBusy, "busy@example.com", 94),
          makeAgyProvider(aUltra, "ultra@example.com", 20),
        ];
        const currentSelectionRef = yield* Ref.make({
          instanceId: aPro,
          model: "claude-opus-5-5",
        });
        const simulateManualSwitchRef = yield* Ref.make(false);
        const completedRun1 = makeRun({
          id: RunId.make("run:warm-skip-busy"),
          ordinal: 1,
          status: "completed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
        });
        const completedRun2 = makeRun({
          id: RunId.make("run:warm-user-override"),
          ordinal: 2,
          status: "completed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
        });
        const runsRef = yield* Ref.make([completedRun1]);
        const baseDeps = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
            refreshUsageLimits: () =>
              Effect.gen(function* () {
                if (yield* Ref.get(simulateManualSwitchRef)) {
                  yield* Ref.set(currentSelectionRef, {
                    instanceId: aBusy,
                    model: "claude-opus-5-5",
                  });
                }
              }),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([aPro, aBusy, aUltra]),
          }),
          ServerSettings.layerTest({
            autoResumeLimitedThreads: true,
            providerInstances: {
              [aPro]: { driver: agyDriver, enabled: true, routingPriority: 1 },
              // Give aBusy higher routingPriority so selectForModel returns it first (94% used),
              // proving warm switch iterates past it to pick aUltra (20% used).
              [aBusy]: { driver: agyDriver, enabled: true, routingPriority: 10 },
              [aUltra]: { driver: agyDriver, enabled: true, routingPriority: 2 },
            },
          }),
        );
        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.gen(function* () {
                    const sel = yield* Ref.get(currentSelectionRef);
                    const runs = yield* Ref.get(runsRef);
                    return {
                      thread: makeThread({
                        providerInstanceId: sel.instanceId,
                        modelSelection: sel,
                      }),
                      runs,
                      runtimeRequests: [],
                      providerThreads: [],
                      turnItems: [],
                    } as never;
                  }),
              }),
              QuotaRoutingService.layer.pipe(Layer.provide(baseDeps)),
              baseDeps,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          // Case 1: aBusy is ranked first (priority 10, 94% used) -> skipped -> picks aUltra (20% used).
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: completedRun1 });
          const cmd = yield* Queue.take(dispatched);
          assert.equal(cmd.type, "thread.model-selection.set");
          if (cmd.type === "thread.model-selection.set") {
            assert.equal(cmd.modelSelection.instanceId, aUltra);
          }

          // Case 2: user manually switches modelSelection during passive refresh -> warm switch must NOT overwrite.
          yield* Ref.set(runsRef, [completedRun1, completedRun2]);
          yield* Ref.set(simulateManualSwitchRef, true);
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: completedRun2 });
          yield* TestClock.adjust("1 second");
          assert.equal(yield* Queue.size(dispatched), 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "settles half-open probe lock through worker events when a failed run has no root error item",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const events = yield* Queue.unbounded<unknown>();
        const releasedProbes = yield* Queue.unbounded<{
          readonly instanceId: ProviderInstanceId;
          readonly runId?: string | undefined;
        }>();
        const probeRun = makeRun({
          id: RunId.make("run:probe-no-error"),
          ordinal: 1,
          status: "failed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
        });
        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: () => Effect.succeed(startedRun),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: makeThread({ providerInstanceId: aPro }),
                    runs: [probeRun],
                    runtimeRequests: [],
                    providerThreads: [],
                    // Intentionally empty turnItems -> handleFailedRun returns early on failure === null!
                    turnItems: [],
                  } as never),
              }),
              ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                releaseActiveTurn: () => Effect.void,
                releaseHalfOpenProbe: (input) =>
                  Queue.offer(releasedProbes, input).pipe(Effect.asVoid),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: probeRun });
          const released = yield* Queue.take(releasedProbes);
          assert.equal(released.instanceId, aPro);
          assert.equal(released.runId, probeRun.id);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "caps consecutive non-usage_limit burst 429 in-place retries strictly at 2 and stops on the 3rd failure",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const events = yield* Queue.unbounded<unknown>();
        const dispatched =
          yield* Queue.unbounded<
            Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
              ? C
              : never
          >();
        const burstTransportFailure: OrchestrationV2ProviderFailure = {
          class: "transport_error",
          code: "http_429",
          message: "HTTP 429 Too Many Requests; Retry-After: 5s",
          retryable: true,
        };
        const run0 = makeRun({
          id: RunId.make("run:burst-t0"),
          ordinal: 1,
          status: "failed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
          userMessageId: MessageId.make("msg:user-root"),
        });
        const run1 = makeRun({
          id: RunId.make("run:burst-t1"),
          ordinal: 2,
          status: "failed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
          // Non-usage_limit burst retry omits quotaFailoverOfRunId; lineage links via burst-retry userMessageId!
          userMessageId: MessageId.make(`burst-retry:${threadId}:${run0.id}:1`),
        });
        const run2 = makeRun({
          id: RunId.make("run:burst-t2"),
          ordinal: 3,
          status: "failed",
          providerInstanceId: aPro,
          modelSelection: { instanceId: aPro, model: "claude-opus-5-5" },
          userMessageId: MessageId.make(`burst-retry:${threadId}:${run1.id}:2`),
        });
        const makeBurstErr = (run: OrchestrationV2Run) => ({
          type: "error",
          status: "failed",
          runId: run.id,
          nodeId: run.rootNodeId,
          ordinal: 1,
          updatedAt: now,
          id: `item:err:${run.id}`,
          failure: burstTransportFailure,
        });
        const runsRef = yield* Ref.make<ReadonlyArray<OrchestrationV2Run>>([run0]);
        const itemsRef = yield* Ref.make<ReadonlyArray<unknown>>([makeBurstErr(run0)]);
        const layer = QuotaFailoverWorker.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () =>
                  Effect.gen(function* () {
                    return {
                      thread: makeThread({ providerInstanceId: aPro }),
                      runs: yield* Ref.get(runsRef),
                      runtimeRequests: [],
                      providerThreads: [],
                      turnItems: yield* Ref.get(itemsRef),
                    } as never;
                  }),
              }),
              ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
              Layer.mock(QuotaRoutingService.QuotaRoutingService)({
                releaseActiveTurn: () => Effect.void,
                releaseHalfOpenProbe: () => Effect.void,
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          // 1st failure -> retries in place (attempt 1).
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: run0 });
          yield* TestClock.adjust("7 seconds");
          const retry1 = yield* Queue.take(dispatched);
          assert.equal(retry1.type, "message.dispatch");

          // 2nd failure -> retries in place (attempt 2).
          yield* Ref.set(runsRef, [run0, run1]);
          yield* Ref.set(itemsRef, [makeBurstErr(run0), makeBurstErr(run1)]);
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: run1 });
          yield* TestClock.adjust("7 seconds");
          const retry2 = yield* Queue.take(dispatched);
          assert.equal(retry2.type, "message.dispatch");

          // 3rd failure -> strictly capped at 2 retries, must NOT dispatch a 3rd retry!
          yield* Ref.set(runsRef, [run0, run1, run2]);
          yield* Ref.set(itemsRef, [makeBurstErr(run0), makeBurstErr(run1), makeBurstErr(run2)]);
          yield* Queue.offer(events, { type: "run.updated", threadId, payload: run2 });
          yield* TestClock.adjust("10 seconds");
          assert.equal(yield* Queue.size(dispatched), 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "hot-switches healthy same-model accounts by default across Codex, Claude, and Antigravity even when autoResumeLimitedThreads and modelOrchestration are both disabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const nowIso = DateTime.formatIso(now);
        const resetIso = DateTime.formatIso(DateTime.add(now, { hours: 5 }));

        const cases = [
          {
            driver: ProviderDriverKind.make("codex"),
            fromId: ProviderInstanceId.make("codex"),
            toId: ProviderInstanceId.make("codex_2"),
            model: "gpt-6.2-sol",
            windowId: "primary",
          },
          {
            driver: ProviderDriverKind.make("claudeAgent"),
            fromId: ProviderInstanceId.make("claudeAgent"),
            toId: ProviderInstanceId.make("claudeAgent_2"),
            model: "claude-opus-5-5",
            windowId: "five_hour",
          },
          {
            driver: ProviderDriverKind.make("antigravity"),
            fromId: ProviderInstanceId.make("antigravity"),
            toId: ProviderInstanceId.make("antigravity_agy3"),
            model: "claude-opus-5-5",
            windowId: "3p-5h",
          },
        ] as const;

        for (const testCase of cases) {
          const events = yield* Queue.unbounded<unknown>();
          const dispatched =
            yield* Queue.unbounded<
              Orchestrator.OrchestratorV2["Service"]["dispatch"] extends (c: infer C) => unknown
                ? C
                : never
            >();
          const providers: ReadonlyArray<ServerProvider> = [
            {
              instanceId: testCase.fromId,
              driver: testCase.driver,
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated", email: `${testCase.fromId}@example.com` },
              checkedAt: nowIso,
              models: [
                { slug: testCase.model, name: testCase.model, isCustom: false, capabilities: null },
              ],
              slashCommands: [],
              skills: [],
              usageLimits: {
                checkedAt: nowIso,
                windows: [
                  {
                    id: testCase.windowId,
                    kind: "session",
                    label: "5h",
                    usedPercent: 100,
                    resetsAt: resetIso,
                  },
                ],
              },
            },
            {
              instanceId: testCase.toId,
              driver: testCase.driver,
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated", email: `${testCase.toId}@example.com` },
              checkedAt: nowIso,
              models: [
                { slug: testCase.model, name: testCase.model, isCustom: false, capabilities: null },
              ],
              slashCommands: [],
              skills: [],
              usageLimits: {
                checkedAt: nowIso,
                windows: [
                  {
                    id: testCase.windowId,
                    kind: "session",
                    label: "5h",
                    usedPercent: 15,
                    resetsAt: resetIso,
                  },
                ],
              },
            },
          ];
          const failedRun = makeRun({
            id: RunId.make(`run:default-hot:${testCase.driver}`),
            providerInstanceId: testCase.fromId,
            modelSelection: { instanceId: testCase.fromId, model: testCase.model },
          });
          const baseDeps = Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            }),
            Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([testCase.fromId, testCase.toId]),
            }),
            ServerSettings.layerTest({
              autoResumeLimitedThreads: false,
              modelOrchestration: {
                enabled: false,
                autoAdaptEffort: false,
                primaryOrchestrator: null,
                roleBindings: {},
              },
              providerInstances: {
                [testCase.fromId]: { driver: testCase.driver, enabled: true },
                [testCase.toId]: { driver: testCase.driver, enabled: true },
              },
            }),
          );
          const layer = QuotaFailoverWorker.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(Orchestrator.OrchestratorV2)({
                  streamDomainEvents: Stream.fromQueue(events) as Stream.Stream<never>,
                  dispatch: (command) =>
                    Queue.offer(dispatched, command).pipe(Effect.as(startedRun)),
                }),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadRecords: () =>
                    Effect.succeed({
                      thread: makeThread({
                        providerInstanceId: testCase.fromId,
                        modelSelection: { instanceId: testCase.fromId, model: testCase.model },
                      }),
                      runs: [failedRun],
                      runtimeRequests: [],
                      providerThreads: [],
                      turnItems: [
                        {
                          type: "error",
                          status: "failed",
                          runId: failedRun.id,
                          nodeId: failedRun.rootNodeId,
                          ordinal: 1,
                          updatedAt: now,
                          id: `item:err:${testCase.driver}`,
                          failure: usageLimitFailure,
                        },
                      ],
                    } as never),
                }),
                QuotaRoutingService.layer.pipe(Layer.provide(baseDeps)),
                baseDeps,
              ),
            ),
          );
          yield* Effect.gen(function* () {
            yield* Queue.offer(events, { type: "run.updated", threadId, payload: failedRun });
            yield* TestClock.adjust("4 seconds");
            const cmd = yield* Queue.take(dispatched);
            assert.equal(cmd.type, "message.dispatch");
            if (cmd.type === "message.dispatch") {
              assert.equal(cmd.modelSelection?.instanceId, testCase.toId);
              assert.equal(cmd.modelSelection?.model, testCase.model);
            }
          }).pipe(Effect.provide(layer));
        }
      }),
  );
});
