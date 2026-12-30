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
  type ServerProvider,
  type ServerSettings as ServerSettingsContract,
} from "@t3tools/contracts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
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
});
