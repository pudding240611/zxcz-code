import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type ServerProvider,
  type ServerSettings as ServerSettingsContract,
} from "@t3tools/contracts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as QuotaRoutingService from "../usage/QuotaRoutingService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderSwitchService from "./ProviderSwitchService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadForkService from "./ThreadForkService.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const NOW_ISO = "2026-12-30T10:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const RESET_ISO = "2026-12-30T15:00:00.000Z";

const handoffCapabilities = CodexProviderCapabilitiesV2;

function makeAdapter(
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
): ProviderAdapter.ProviderAdapterV2["Service"] {
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(handoffCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("Not used in dispatch-only test"),
  } as ProviderAdapter.ProviderAdapterV2["Service"];
}

function makeProvider(input: {
  readonly id: string;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly email: string;
  readonly usedPercent: number;
  readonly enabled?: boolean;
  readonly windowId?: string;
}): ServerProvider {
  const windowId =
    input.windowId ??
    (input.driver === "codex" ? "primary" : input.driver === "claudeAgent" ? "five_hour" : "3p-5h");
  return {
    instanceId: ProviderInstanceId.make(input.id),
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: input.email },
    checkedAt: NOW_ISO,
    models: [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: NOW_ISO,
      windows: [
        {
          id: windowId,
          kind: "session",
          label: "5h",
          usedPercent: input.usedPercent,
          resetsAt: RESET_ISO,
        },
      ],
    },
  };
}

function makeHarness(input: {
  readonly providersRef: Ref.Ref<ReadonlyArray<ServerProvider>>;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly settings: Partial<ServerSettingsContract>;
}) {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(input.settings);
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(input.adapters);
  const layerProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Ref.get(input.providersRef),
  });
  const layerSources = Layer.mock(UsageLimitSources.UsageLimitSources)({
    current: Effect.succeed([]),
  });
  const layerQuota = QuotaRoutingService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerProviders, layerSources, layerSettings, layerAdapters, layerDb),
    ),
  );
  const layerEffectOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    layerEffectOutbox,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(layerDb));
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDb, ThreadViewers.layer)),
  );
  const layerTaskFolderStore = TaskFolderStore.layer.pipe(Layer.provide(layerDb));
  const layerCheckpoint = Layer.mock(CheckpointService.CheckpointServiceV2)({
    prepareRootRunScope: (scopeInput) =>
      Effect.succeed({
        id: CheckpointScopeId.make(`scope:${scopeInput.runId}`),
        threadId: scopeInput.threadId,
        runId: scopeInput.runId,
        nodeId: scopeInput.rootNodeId,
        parentScopeId: null,
        providerThreadId: scopeInput.providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: scopeInput.cwd,
        createdAt: scopeInput.createdAt,
      }),
  });
  const layerContextHandoff = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));
  const layerSwitch = ProviderSwitchService.layer.pipe(Layer.provide(layerAdapters));
  const layerRuntimePolicy = Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
    resolve: () =>
      Effect.succeed({
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        cwd: "/tmp/test-workspace",
      }),
  });
  const layerSessions = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({});
  const layerOrchestrator = Orchestrator.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerCheckpoint,
        CommandPolicy.layer,
        layerContextHandoff,
        layerStores,
        layerEventSink,
        IdAllocator.layer,
        layerAdapters,
        ProviderContinuationRequests.layer,
        layerRuntimePolicy,
        layerSessions,
        layerSwitch,
        layerSettings,
        layerTaskFolderStore,
        ThreadForkService.layer,
        layerQuota,
      ),
    ),
  );
  return Layer.mergeAll(layerOrchestrator, layerStores, layerQuota, layerEventSink).pipe(
    Layer.provide(NodeServices.layer),
  );
}

describe("Orchestrator pre-turn quota auto-switch", () => {
  it.effect(
    "switches an existing thread before starting the next turn when bound account is exhausted across Codex, Claude, and Antigravity",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const cases = [
          {
            label: "codex",
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-6.2-sol",
            primaryId: "codex",
            aliasId: "codex_alias",
            healthyId: "codex_2",
          },
          {
            label: "claude",
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-5-5",
            primaryId: "claudeAgent",
            aliasId: "claudeAgent_alias",
            healthyId: "claudeAgent_2",
          },
          {
            label: "antigravity",
            driver: ProviderDriverKind.make("antigravity"),
            model: "claude-opus-5-5",
            primaryId: "antigravity",
            aliasId: "antigravity_a2",
            healthyId: "antigravity_agy3",
          },
        ] as const;

        for (const tc of cases) {
          const primaryInst = ProviderInstanceId.make(tc.primaryId);
          const aliasInst = ProviderInstanceId.make(tc.aliasId);
          const healthyInst = ProviderInstanceId.make(tc.healthyId);
          const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
            makeProvider({
              id: tc.primaryId,
              driver: tc.driver,
              model: tc.model,
              email: `owner-a-${tc.label}@example.com`,
              usedPercent: 30,
            }),
            // Alias shares the same email identity and must be skipped.
            makeProvider({
              id: tc.aliasId,
              driver: tc.driver,
              model: tc.model,
              email: `owner-a-${tc.label}@example.com`,
              usedPercent: 10,
            }),
            makeProvider({
              id: tc.healthyId,
              driver: tc.driver,
              model: tc.model,
              email: `owner-b-${tc.label}@example.com`,
              usedPercent: 15,
            }),
          ]);

          const layer = makeHarness({
            providersRef,
            adapters: [
              makeAdapter(primaryInst, tc.driver),
              makeAdapter(aliasInst, tc.driver),
              makeAdapter(healthyInst, tc.driver),
            ],
            settings: {
              autoResumeLimitedThreads: false,
              modelOrchestration: {
                enabled: false,
                autoAdaptEffort: false,
                primaryOrchestrator: null,
                roleBindings: {},
              },
              providerInstances: {
                [primaryInst]: { driver: tc.driver, enabled: true },
                [aliasInst]: { driver: tc.driver, enabled: true },
                [healthyInst]: { driver: tc.driver, enabled: true },
              },
            },
          });

          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            const eventSink = yield* EventSink.EventSinkV2;
            const threadId = ThreadId.make(`thread:preturn:${tc.label}`);
            const projectId = ProjectId.make(`project:preturn:${tc.label}`);

            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${tc.label}`),
              threadId,
              projectId,
              title: `Existing ${tc.label} thread`,
              modelSelection: { instanceId: primaryInst, model: tc.model },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });

            // Turn 1 starts while primary account is healthy (30% used): stays sticky on primaryInst.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`msg1:${tc.label}`),
              messageId: MessageId.make(`msg1:${tc.label}`),
              threadId,
              text: "Turn 1 on primary account",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });

            const afterTurn1 = yield* projections.getThreadRecords(threadId, [
              "runs",
              "providerThreads",
            ]);
            const run1 = afterTurn1.runs[0]!;
            assert.equal(run1.providerInstanceId, primaryInst);

            // Mark Run 1 completed so the thread is idle for Turn 2.
            const completedAt = DateTime.makeUnsafe(NOW_MS + 1_000);
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`evt:complete:${tc.label}`),
                  type: "run.updated",
                  threadId,
                  runId: run1.id,
                  providerInstanceId: primaryInst,
                  occurredAt: completedAt,
                  payload: { ...run1, status: "completed", startedAt: completedAt, completedAt },
                },
              ],
            });

            // Primary account becomes exhausted (100% used).
            yield* Ref.update(providersRef, (list) =>
              list.map((p) =>
                p.instanceId === primaryInst
                  ? makeProvider({
                      id: tc.primaryId,
                      driver: tc.driver,
                      model: tc.model,
                      email: `owner-a-${tc.label}@example.com`,
                      usedPercent: 100,
                    })
                  : p,
              ),
            );

            // Turn 2 on the existing thread must switch BEFORE calling the exhausted primary account,
            // skip the same-email alias, and prepare a context handoff to healthyInst.
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`msg2:${tc.label}`),
              messageId: MessageId.make(`msg2:${tc.label}`),
              threadId,
              text: "Turn 2 after primary exhausted",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });

            const afterTurn2 = yield* projections.getThreadRecords(threadId, [
              "runs",
              "turnItems",
              "contextHandoffs",
            ]);
            const run2 = afterTurn2.runs.find((r) => r.ordinal === 2)!;
            assert.equal(run2.providerInstanceId, healthyInst);
            assert.equal(afterTurn2.thread.providerInstanceId, healthyInst);
            assert.equal(afterTurn2.thread.modelSelection.instanceId, healthyInst);
            assert.equal(afterTurn2.thread.modelSelection.model, tc.model);
            assert.isNotNull(run2.contextHandoffId);
            assert.isAtLeast(afterTurn2.contextHandoffs.length, 1);
            assert.isTrue(
              afterTurn2.turnItems.some(
                (item) =>
                  item.type === "handoff" &&
                  item.runId === run2.id &&
                  item.toProviderInstanceId === healthyInst,
              ),
            );
          }).pipe(Effect.provide(layer));
        }
      }),
  );

  it.effect(
    "keeps existing thread sticky while healthy and respects project disallowedProviders",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const codexDriver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const codex1 = ProviderInstanceId.make("codex");
        const codex2 = ProviderInstanceId.make("codex_2");
        const claude1 = ProviderInstanceId.make("claudeAgent");
        const projectId = ProjectId.make("project:sticky-and-disallowed");
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider({
            id: "codex",
            driver: codexDriver,
            model: "gpt-6.2-sol",
            email: "a@example.com",
            usedPercent: 55,
          }),
          makeProvider({
            id: "codex_2",
            driver: codexDriver,
            model: "gpt-6.2-sol",
            email: "b@example.com",
            usedPercent: 5,
          }),
          makeProvider({
            id: "claudeAgent",
            driver: claudeDriver,
            model: "gpt-6.2-sol",
            email: "c@example.com",
            usedPercent: 0,
          }),
        ]);

        const layer = makeHarness({
          providersRef,
          adapters: [
            makeAdapter(codex1, codexDriver),
            makeAdapter(codex2, codexDriver),
            makeAdapter(claude1, claudeDriver),
          ],
          settings: {
            providerInstances: {
              [codex1]: { driver: codexDriver, enabled: true },
              [codex2]: { driver: codexDriver, enabled: true },
              [claude1]: { driver: claudeDriver, enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: {
                disallowedProviders: [claudeDriver],
              },
            },
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const quotaRouting = yield* QuotaRoutingService.QuotaRoutingService;
          const threadId = ThreadId.make("thread:sticky");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:sticky"),
            threadId,
            projectId,
            title: "Sticky thread",
            modelSelection: { instanceId: codex1, model: "gpt-6.2-sol" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });

          // Turn 1 while healthy at 55% stays on codex1 (Prompt Cache stickiness).
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg1:sticky"),
            messageId: MessageId.make("msg1:sticky"),
            threadId,
            text: "First turn",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const p1 = yield* projections.getThreadRecords(threadId, ["runs"]);
          assert.equal(p1.runs[0]!.providerInstanceId, codex1);
          const completedAt = DateTime.makeUnsafe(NOW_MS + 1_000);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("evt:complete:sticky"),
                type: "run.updated",
                threadId,
                runId: p1.runs[0]!.id,
                providerInstanceId: codex1,
                occurredAt: completedAt,
                payload: {
                  ...p1.runs[0]!,
                  status: "completed",
                  startedAt: completedAt,
                  completedAt,
                },
              },
            ],
          });

          // Record cooldown on BOTH codex1 and codex2 -> claudeAgent is disallowed by project,
          // so Turn 2 must NOT switch to disallowed claudeAgent.
          yield* quotaRouting.recordFailure({
            instanceId: codex1,
            model: "gpt-6.2-sol",
            failedAtMs: NOW_MS + 1_500,
          });
          yield* quotaRouting.recordFailure({
            instanceId: codex2,
            model: "gpt-6.2-sol",
            failedAtMs: NOW_MS + 1_500,
          });

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg2:sticky"),
            messageId: MessageId.make("msg2:sticky"),
            threadId,
            text: "Second turn with all allowed instances cooling down",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const p2 = yield* projections.getThreadRecords(threadId, ["runs"]);
          const run2 = p2.runs.find((r) => r.ordinal === 2)!;
          assert.notEqual(run2.providerInstanceId, claude1);
          assert.equal(run2.providerInstanceId, codex1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "proactively hands off at >=90% used with >=20% headroom gain and records visible reason without leaking credentials",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const claude1 = ProviderInstanceId.make("claudeAgent");
        const claude2 = ProviderInstanceId.make("claudeAgent_2");
        const projectId = ProjectId.make("project:proactive-handoff");
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          makeProvider({
            id: "claudeAgent",
            driver: claudeDriver,
            model: "claude-opus-5-5",
            email: "secret-primary@example.com",
            usedPercent: 80,
          }),
          makeProvider({
            id: "claudeAgent_2",
            driver: claudeDriver,
            model: "claude-opus-5-5",
            email: "secret-backup@example.com",
            usedPercent: 20,
          }),
        ]);

        const layer = makeHarness({
          providersRef,
          adapters: [makeAdapter(claude1, claudeDriver), makeAdapter(claude2, claudeDriver)],
          settings: {
            providerInstances: {
              [claude1]: { driver: claudeDriver, enabled: true },
              [claude2]: { driver: claudeDriver, enabled: true },
            },
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("thread:proactive-handoff");

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:proactive"),
            threadId,
            projectId,
            title: "Proactive handoff thread",
            modelSelection: { instanceId: claude1, model: "claude-opus-5-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });

          // Turn 1 at 80% used -> stays sticky on claude1.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg1:proactive"),
            messageId: MessageId.make("msg1:proactive"),
            threadId,
            text: "First turn at 80%",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const p1 = yield* projections.getThreadRecords(threadId, ["runs"]);
          assert.equal(p1.runs[0]!.providerInstanceId, claude1);
          const t1 = DateTime.makeUnsafe(NOW_MS + 1_000);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("evt:complete:proactive:1"),
                type: "run.updated",
                threadId,
                runId: p1.runs[0]!.id,
                providerInstanceId: claude1,
                occurredAt: t1,
                payload: { ...p1.runs[0]!, status: "completed", startedAt: t1, completedAt: t1 },
              },
            ],
          });

          // Primary reaches 92% used (8% left) while backup is at 20% used (80% left, +72% >= 20%).
          yield* Ref.update(providersRef, (list) =>
            list.map((p) =>
              p.instanceId === claude1
                ? {
                    ...p,
                    usageLimits: {
                      checkedAt: NOW_ISO,
                      windows: [
                        {
                          id: "five_hour",
                          kind: "session",
                          label: "5h",
                          usedPercent: 92,
                          resetsAt: RESET_ISO,
                        },
                      ],
                    },
                  }
                : p,
            ),
          );

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg2:proactive"),
            messageId: MessageId.make("msg2:proactive"),
            threadId,
            text: "Second turn at 92%",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });

          const p2 = yield* projections.getThreadRecords(threadId, [
            "runs",
            "contextHandoffs",
            "turnItems",
          ]);
          const run2 = p2.runs.find((r) => r.ordinal === 2)!;
          assert.equal(run2.providerInstanceId, claude2);
          assert.isNotNull(run2.contextHandoffId);
          const handoffItem = p2.turnItems.find(
            (item) => item.type === "handoff" && item.runId === run2.id,
          );
          assert.isDefined(handoffItem);
          assert.include(handoffItem!.title ?? "", "proactive_near_limit_handoff");
          assert.notInclude(handoffItem!.title ?? "", "secret-primary@example.com");
          assert.notInclude(handoffItem!.title ?? "", "secret-backup@example.com");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("starts the next turn on another configured model when every account is limited", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const codexDriver = ProviderDriverKind.make("codex");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const codex1 = ProviderInstanceId.make("codex");
      const codex2 = ProviderInstanceId.make("codex_2");
      const claude = ProviderInstanceId.make("claudeAgent");
      const codexProvider = (id: string) =>
        makeProvider({
          id,
          driver: codexDriver,
          model: "gpt-6.1-terra",
          email: `${id}@example.com`,
          usedPercent: 100,
        });
      for (const enabled of [true, false]) {
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          codexProvider("codex"),
          codexProvider("codex_2"),
          makeProvider({
            id: "claudeAgent",
            driver: claudeDriver,
            model: "claude-opus-5-5",
            email: "claude@example.com",
            usedPercent: 20,
          }),
        ]);
        const layer = makeHarness({
          providersRef,
          adapters: [
            makeAdapter(codex1, codexDriver),
            makeAdapter(codex2, codexDriver),
            makeAdapter(claude, claudeDriver),
          ],
          settings: {
            providerInstances: {
              [codex1]: { driver: codexDriver, enabled: true },
              [codex2]: { driver: codexDriver, enabled: true },
              [claude]: { driver: claudeDriver, enabled: true },
            },
            modelOrchestration: {
              enabled,
              autoAdaptEffort: true,
              primaryOrchestrator: { instanceId: claude, model: "claude-opus-5-5" },
              primaryOrchestratorFallbacks: [{ instanceId: codex1, model: "gpt-6.1-terra" }],
              roleBindings: {},
            },
          },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const threadId = ThreadId.make(`thread:stranded:${enabled}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:stranded"),
            threadId,
            projectId: ProjectId.make("project:stranded"),
            title: "Stranded thread",
            modelSelection: { instanceId: codex1, model: "gpt-6.1-terra" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("msg:stranded"),
            messageId: MessageId.make("msg:stranded"),
            threadId,
            text: "Keep going",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
          assert.deepEqual(
            runs.map((run) => run.modelSelection.model),
            [enabled ? "claude-opus-5-5" : "gpt-6.1-terra"],
          );
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("starts a message queued while every account is limited once quota returns", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const driver = ProviderDriverKind.make("codex");
      const codex = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("thread:queue-retry");
      const providerAt = (usedPercent: number) => [
        makeProvider({
          id: "codex",
          driver,
          model: "gpt-6.2-sol",
          email: "a@example.com",
          usedPercent,
        }),
      ];
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(providerAt(10));
      const layer = makeHarness({
        providersRef,
        adapters: [makeAdapter(codex, driver)],
        settings: { providerInstances: { [codex]: { driver, enabled: true } } },
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const readRuns = projections
          .getThreadRecords(threadId, ["runs"])
          .pipe(Effect.map(({ runs }) => runs.toSorted((a, b) => a.ordinal - b.ordinal)));
        const send = (id: string, type: "start_immediately" | "queue_after_active") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            messageId: MessageId.make(id),
            threadId,
            text: id,
            attachments: [],
            dispatchMode: { type },
            createdBy: "user",
            creationSource: "web",
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:queue-retry"),
          threadId,
          projectId: ProjectId.make("project:queue-retry"),
          title: "Queue retry",
          modelSelection: { instanceId: codex, model: "gpt-6.2-sol" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* send("first", "start_immediately");
        yield* send("second", "queue_after_active");
        yield* Ref.set(providersRef, providerAt(100));
        const first = (yield* readRuns)[0]!;
        const completedAt = DateTime.makeUnsafe(NOW_MS + 1_000);
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("evt:complete:first"),
              type: "run.updated",
              threadId,
              runId: first.id,
              providerInstanceId: codex,
              occurredAt: completedAt,
              payload: { ...first, status: "completed", startedAt: completedAt, completedAt },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        assert.equal((yield* readRuns)[1]!.status, "queued");

        yield* Ref.set(providersRef, providerAt(10));
        const started = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.type === "run.updated" && event.payload.ordinal === 2),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("15 minutes");
        yield* Fiber.join(started);
        assert.notEqual((yield* readRuns)[1]!.status, "queued");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["continued", "queued"] as const)(
    "moves %s review work down the review list within one limited account",
    (kind) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const driver = ProviderDriverKind.make("antigravity");
        const agy = ProviderInstanceId.make("antigravity");
        const threadId = ThreadId.make("thread:review-bucket");
        const opus = { instanceId: agy, model: "claude-opus-5-5" };
        const neon = { instanceId: agy, model: "gemini-4-neon" };
        const agyAt = (opusUsedPercent: number): ReadonlyArray<ServerProvider> => {
          const base = makeProvider({
            id: "antigravity",
            driver,
            model: opus.model,
            email: "agy@example.com",
            usedPercent: opusUsedPercent,
          });
          return [
            {
              ...base,
              models: [opus.model, neon.model, "gemini-helium"].map((slug) => ({
                slug,
                name: slug,
                isCustom: false,
                capabilities: null,
              })),
              usageLimits: {
                checkedAt: NOW_ISO,
                windows: [
                  ...base.usageLimits!.windows,
                  {
                    id: "gemini-5h",
                    kind: "session",
                    label: "Gemini",
                    usedPercent: 10,
                    resetsAt: RESET_ISO,
                  },
                ],
              },
            },
          ];
        };
        const providersRef = yield* Ref.make(agyAt(10));
        const layer = makeHarness({
          providersRef,
          adapters: [makeAdapter(agy, driver)],
          settings: {
            providerInstances: { [agy]: { driver, enabled: true } },
            modelOrchestration: {
              enabled: true,
              autoAdaptEffort: true,
              primaryOrchestrator: { instanceId: agy, model: "gemini-helium" },
              primaryOrchestratorFallbacks: [opus],
              roleBindings: { review: { primary: opus, fallbacks: [neon] } },
            },
          },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const readRuns = projections
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.map(({ runs }) => runs.toSorted((a, b) => a.ordinal - b.ordinal)));
          const message = (id: string) => ({
            type: "message.dispatch" as const,
            commandId: CommandId.make(id),
            messageId: MessageId.make(id),
            threadId,
            text: id,
            attachments: [],
            createdBy: "user" as const,
            creationSource: "web" as const,
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:review-bucket"),
            threadId,
            projectId: ProjectId.make("project:review-bucket"),
            title: "Review",
            modelSelection: opus,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            ...message("review"),
            taskRole: "review",
            dispatchMode: { type: "start_immediately" },
          });
          if (kind === "queued") {
            yield* orchestrator.dispatch({
              ...message("next"),
              taskRole: "review",
              dispatchMode: { type: "queue_after_active" },
            });
          }
          const first = (yield* readRuns)[0]!;
          yield* Ref.set(providersRef, agyAt(100));
          const endedAt = DateTime.makeUnsafe(NOW_MS + 1_000);
          const secondRun = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter((event) => event.type === "run.updated" && event.payload.ordinal === 2),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          const event = {
            threadId,
            runId: first.id,
            providerInstanceId: agy,
            occurredAt: endedAt,
          };
          yield* eventSink.write({
            events: [
              ...(kind === "queued"
                ? [
                    {
                      ...event,
                      id: EventId.make("evt:limit:review"),
                      type: "turn-item.updated" as const,
                      nodeId: first.rootNodeId!,
                      payload: {
                        id: TurnItemId.make("item:limit:review"),
                        type: "error" as const,
                        threadId,
                        runId: first.id,
                        nodeId: first.rootNodeId,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 50,
                        status: "failed" as const,
                        title: "Limit reached",
                        failure: {
                          class: "usage_limit" as const,
                          message: "Limit reached",
                          code: "usage_limit",
                          retryable: null,
                          resetAt: RESET_ISO,
                        },
                        startedAt: endedAt,
                        completedAt: endedAt,
                        updatedAt: endedAt,
                      },
                    },
                  ]
                : []),
              {
                ...event,
                id: EventId.make("evt:end:review"),
                type: "run.updated",
                payload: {
                  ...first,
                  status: kind === "queued" ? "failed" : "interrupted",
                  startedAt: endedAt,
                  completedAt: endedAt,
                },
              },
            ],
          });
          if (kind === "queued") {
            yield* Fiber.join(secondRun);
          } else {
            // The continuation names no role, so it must inherit the review's own list.
            yield* orchestrator.dispatch({
              ...message("continue"),
              manualContinuationOfRunId: first.id,
              dispatchMode: { type: "start_immediately" },
            });
          }
          const second = (yield* readRuns)[1]!;
          assert.equal(second.taskRole, "review");
          assert.notEqual(second.queueHeld, true);
          assert.equal(second.modelSelection.model, neon.model);
        }).pipe(Effect.provide(layer));
      }),
  );

  describe("behind a limited turn", () => {
    const agyDriver = ProviderDriverKind.make("antigravity");
    const agy = ProviderInstanceId.make("antigravity");
    const otherAgy = ProviderInstanceId.make("antigravity_2");
    const opus = { instanceId: agy, model: "claude-opus-5-5" };
    const neon = { instanceId: agy, model: "gemini-4-neon" };
    const threadId = ThreadId.make("thread:one-account");
    const agyAt = (opusUsed: number, neonUsed: number): ReadonlyArray<ServerProvider> => {
      const base = makeProvider({
        id: "antigravity",
        driver: agyDriver,
        model: opus.model,
        email: "agy@example.com",
        usedPercent: opusUsed,
      });
      const [window] = base.usageLimits!.windows;
      return [
        {
          ...base,
          models: [opus.model, neon.model].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          })),
          usageLimits: {
            checkedAt: NOW_ISO,
            windows: [window!, { ...window!, id: "gemini-5h", usedPercent: neonUsed }],
          },
        },
      ];
    };
    const setup = Effect.fn(function* (
      autoResumeLimitedThreads = true,
      driver = agyDriver,
      fallback?: typeof opus,
    ) {
      yield* TestClock.setTime(NOW_MS);
      const providersRef = yield* Ref.make(agyAt(10, 10));
      const layer = makeHarness({
        providersRef,
        adapters: [makeAdapter(agy, driver), makeAdapter(otherAgy, driver)],
        settings: {
          autoResumeLimitedThreads,
          providerInstances: {
            [agy]: { driver, enabled: true },
            [otherAgy]: { driver, enabled: true },
          },
          ...(fallback === undefined
            ? {}
            : {
                modelOrchestration: {
                  enabled: true,
                  autoAdaptEffort: true,
                  primaryOrchestrator: opus,
                  primaryOrchestratorFallbacks: [fallback],
                  roleBindings: {},
                },
              }),
        },
      });
      return { providersRef, layer };
    });
    const readRuns = Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      return runs.toSorted((a, b) => a.ordinal - b.ordinal);
    });
    const send = (
      id: string,
      type: "start_immediately" | "queue_after_active",
      modelSelection?: typeof opus,
    ) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          threadId,
          ...(modelSelection === undefined ? {} : { modelSelection }),
          text: id,
          attachments: [],
          dispatchMode: { type },
          createdBy: "user",
          creationSource: "web",
        }),
      );
    const start = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:one-account"),
        threadId,
        projectId: ProjectId.make("project:one-account"),
        title: "One account",
        modelSelection: opus,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send("first", "start_immediately");
    });
    const endFirst = (status: "completed" | "failed") =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const first = (yield* readRuns)[0]!;
        const endedAt = DateTime.makeUnsafe(NOW_MS + 1_000);
        const event = {
          threadId,
          runId: first.id,
          providerInstanceId: agy,
          occurredAt: endedAt,
        };
        yield* eventSink.write({
          events: [
            ...(status === "completed"
              ? []
              : [
                  {
                    ...event,
                    id: EventId.make("evt:limit:one-account"),
                    type: "turn-item.updated" as const,
                    nodeId: first.rootNodeId!,
                    payload: {
                      id: TurnItemId.make("item:limit:one-account"),
                      type: "error" as const,
                      threadId,
                      runId: first.id,
                      nodeId: first.rootNodeId,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 50,
                      status: "failed" as const,
                      title: "Limit reached",
                      failure: {
                        class: "usage_limit" as const,
                        message: "Limit reached",
                        code: "usage_limit",
                        retryable: null,
                        resetAt: RESET_ISO,
                      },
                      startedAt: endedAt,
                      completedAt: endedAt,
                      updatedAt: endedAt,
                    },
                  },
                ]),
            {
              ...event,
              id: EventId.make("evt:end:one-account"),
              type: "run.updated",
              payload: { ...first, status, startedAt: endedAt, completedAt: endedAt },
            },
          ],
        });
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        // Waits for the thread lock, so the run-end reaction has run or this call did its work.
        yield* orchestrator.resumeQueuedRuns;
        return first;
      });
    const awaitSecondStart = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const second = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter((event) => event.type === "run.updated" && event.payload.ordinal === 2),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.setTime(Date.parse(RESET_ISO));
      yield* TestClock.adjust("15 minutes");
      yield* Fiber.join(second);
      const run = (yield* readRuns)[1]!;
      assert.notEqual(run.status, "queued");
      assert.notEqual(run.queueHeld, true);
    });

    it.effect("starts a queued message behind a limited turn once the limit resets", () =>
      Effect.gen(function* () {
        const { providersRef, layer } = yield* setup();
        yield* Effect.gen(function* () {
          yield* start;
          yield* send("second", "queue_after_active");
          yield* Ref.set(providersRef, agyAt(100, 100));
          yield* endFirst("failed");
          assert.equal((yield* readRuns)[1]!.status, "queued");
          yield* Ref.set(providersRef, agyAt(10, 10));
          // A reading that looks free before the reset must not spend the message.
          yield* TestClock.adjust("1 hour");
          assert.equal((yield* readRuns)[1]!.status, "queued");
          yield* awaitSecondStart;
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("leaves that queue to the user while resuming after limits is off", () =>
      Effect.gen(function* () {
        const { providersRef, layer } = yield* setup(false);
        yield* Effect.gen(function* () {
          yield* start;
          yield* send("second", "queue_after_active");
          yield* Ref.set(providersRef, agyAt(100, 100));
          yield* endFirst("failed");
          yield* Ref.set(providersRef, agyAt(10, 10));
          yield* TestClock.adjust("6 hours");
          assert.equal((yield* readRuns)[1]!.status, "queued");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("starts a queued message whose model has its own quota on that account", () =>
      Effect.gen(function* () {
        const { providersRef, layer } = yield* setup(false);
        yield* Effect.gen(function* () {
          yield* start;
          yield* send("second", "queue_after_active", neon);
          yield* Ref.set(providersRef, agyAt(100, 10));
          yield* endFirst("failed");
          const second = (yield* readRuns)[1]!;
          assert.notEqual(second.status, "queued");
          assert.equal(second.modelSelection.model, neon.model);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("keeps a message off the same Claude account while its usage is unknown", () =>
      Effect.gen(function* () {
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const fable = { instanceId: agy, model: "claude-fable-5-2" };
        const { providersRef, layer } = yield* setup(true, claudeDriver, fable);
        const [{ usageLimits: _usageLimits, ...account }] = agyAt(0, 0) as [ServerProvider];
        yield* Ref.set(providersRef, [
          {
            ...account,
            driver: claudeDriver,
            models: [opus.model, fable.model].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
          },
        ]);
        yield* Effect.gen(function* () {
          const quotaRouting = yield* QuotaRoutingService.QuotaRoutingService;
          yield* start;
          yield* send("second", "queue_after_active");
          yield* quotaRouting.recordFailure({
            instanceId: agy,
            model: opus.model,
            resetAt: RESET_ISO,
          });
          yield* endFirst("failed");
          assert.equal((yield* readRuns)[1]!.status, "queued");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect.each([
      ["is taken first", 100, false],
      ["is gone and the limited account looks free", 10, false],
      ["is open and the limited account looks free", 10, true],
    ] as const)("handles an early wake when its route %s", ([, usedPercent, otherOpen]) =>
      Effect.gen(function* () {
        const { providersRef, layer } = yield* setup();
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* start;
          yield* Ref.set(providersRef, agyAt(100, 100));
          const first = yield* endFirst("failed");
          yield* orchestrator.autoArmLimitRecovery({
            commandId: CommandId.make("arm:early"),
            threadId,
            limitRecovery: {
              runId: first.id,
              resetAt: RESET_ISO,
              wakeAt: DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + 60_000)),
              source: "inherited",
              autoResume: true,
              snooze: false,
            },
          });
          yield* TestClock.adjust("2 minutes");
          const [account] = agyAt(usedPercent, usedPercent);
          const auth = { status: "authenticated" as const, email: "other@example.com" };
          yield* Ref.set(providersRef, [
            account!,
            ...(otherOpen ? [{ ...account!, instanceId: otherAgy, auth }] : []),
          ]);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("resume:early"),
            messageId: MessageId.make("resume:early"),
            threadId,
            usageLimitContinuationOfRunId: first.id,
            usageLimitRecoveryRequestId: CommandId.make("arm:early"),
            text: "Continue",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          });
          assert.deepEqual(
            (yield* readRuns).slice(1).map((run) => run.providerInstanceId),
            otherOpen ? [otherAgy] : [],
          );
          if (otherOpen) return;
          const { limitRecovery } = yield* projections.getThread(threadId);
          assert.isTrue(limitRecovery?.autoResume);
          assert.isAtLeast(Date.parse(limitRecovery?.wakeAt ?? ""), Date.parse(RESET_ISO));
        }).pipe(Effect.provide(layer));
      }),
    );
  });
});
