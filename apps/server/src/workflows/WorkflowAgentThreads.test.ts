import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as QuotaRoutingService from "../usage/QuotaRoutingService.ts";
import * as WorkflowAgents from "./WorkflowAgents.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import * as WorkflowForge from "./WorkflowForge.ts";

it.effect(
  "keeps workflow review steps pinned to the review binding without leaking primary or general fallbacks",
  () =>
    Effect.gen(function* () {
      const codexDriver = ProviderDriverKind.make("codex");
      const projectId = ProjectId.make("project:wf-review");
      const defaultId = ProviderInstanceId.make("codex_default");
      const strongId = ProviderInstanceId.make("codex_strong");
      const weakId = ProviderInstanceId.make("codex_weak");
      const defaultSelection: ModelSelection = { instanceId: defaultId, model: "gpt-5.4" };
      const strongSelection: ModelSelection = { instanceId: strongId, model: "gpt-6.2-sol" };
      const weakSelection: ModelSelection = { instanceId: weakId, model: "gpt-5.4-mini" };
      const now = DateTime.formatIso(yield* DateTime.now);
      const makeProvider = (instanceId: ProviderInstanceId, slug: string): ServerProvider => ({
        instanceId,
        driver: codexDriver,
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: now,
        models: [{ slug, name: slug, isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      });
      const capturedChains = yield* Ref.make<ReadonlyArray<ReadonlyArray<ModelSelection>>>([]);
      const launchedSelections = yield* Ref.make<ReadonlyArray<ModelSelection>>([]);

      const layer = WorkflowAgentThreads.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env:local")),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getById: () =>
                Effect.succeedSome({
                  id: projectId,
                  workspaceRoot: "/repo",
                  settings: {},
                } as never),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                makeProvider(defaultId, defaultSelection.model),
                makeProvider(strongId, strongSelection.model),
                makeProvider(weakId, weakSelection.model),
              ]),
            }),
            ServerSettings.layerTest({
              defaultModelSelection: defaultSelection,
              modelOrchestration: {
                enabled: true,
                autoAdaptEffort: true,
                primaryOrchestrator: defaultSelection,
                primaryOrchestratorFallbacks: [weakSelection],
                roleBindings: {
                  general: { primary: strongSelection, fallbacks: [weakSelection] },
                },
              },
              providerInstances: {
                [defaultId]: { driver: codexDriver, enabled: true },
                [strongId]: { driver: codexDriver, enabled: true },
                [weakId]: { driver: codexDriver, enabled: true },
              },
            }),
            Layer.mock(QuotaRoutingService.QuotaRoutingService)({
              selectForChain: ({ chain }) =>
                Ref.update(capturedChains, (chains) => [...chains, chain]).pipe(
                  Effect.as(Option.none()),
                ),
            }),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: (input) =>
                Ref.update(launchedSelections, (list) => [...list, input.modelSelection]).pipe(
                  Effect.as({
                    threadId: input.threadId,
                    projection: {
                      runs: [
                        {
                          id: RunId.make("run:wf-review"),
                          userMessageId: input.initialMessage!.messageId,
                        },
                      ],
                    },
                  } as never),
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
            Layer.mock(EffectOutbox.EffectOutboxV2)({}),
            Layer.mock(ThreadIssueService.ThreadIssueService)({}),
            Layer.mock(PeerMcpClient.PeerMcpClient)({}),
            Layer.mock(PeerLinks.PeerLinks)({}),
            Layer.mock(WorkflowForge.WorkflowForge)({
              issues: {} as never,
              pullRequests: {} as never,
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const agents = yield* WorkflowAgents.WorkflowAgents;
        yield* agents.start({
          key: "review-step-1",
          origin: { workflow: "test", runId: "run-1", step: "review" },
          title: "Review step",
          prompt: "Audit the diff.",
          project: projectId,
          role: "review",
          outputSchema: undefined,
          model: undefined,
          environment: undefined,
          thread: undefined,
        });
        assert.deepEqual(yield* Ref.get(capturedChains), [[strongSelection]]);
        assert.deepEqual(yield* Ref.get(launchedSelections), [strongSelection]);
      }).pipe(Effect.provide(layer));
    }),
);
