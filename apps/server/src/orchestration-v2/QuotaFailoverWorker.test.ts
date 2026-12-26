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
                dispatch: (command) =>
                  Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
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
          const second = yield* Queue.take(dispatched);
          assert.equal(second.type, "message.dispatch");
          if (second.type === "message.dispatch") {
            assert.equal(second.quotaFailoverOfRunId, rootRunId);
            assert.equal(second.modelSelection?.instanceId, aUltra);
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
              dispatch: () => Ref.update(dispatched, (n) => n + 1).pipe(Effect.as({} as never)),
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
                dispatch: (command) =>
                  Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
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
                dispatch: (command) =>
                  Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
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
                    return {} as never;
                  }
                  const id = command.modelSelection.instanceId;
                  yield* Ref.update(attempts, (list) => [...list, id]);
                  if (id === aUltra) {
                    return yield* Effect.fail(
                      new Error("wrapped ProviderSwitchPlanError") as never,
                    );
                  }
                  yield* Deferred.succeed(succeeded, undefined);
                  return {} as never;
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
                dispatch: () => Ref.update(dispatched, (n) => n + 1).pipe(Effect.as({} as never)),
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
});
