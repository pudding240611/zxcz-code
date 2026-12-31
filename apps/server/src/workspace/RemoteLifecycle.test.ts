import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import {
  claudeMcpQueryOverrides,
  claudeQueryEnvironment,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import {
  buildCodexTurnStartParams,
  CodexProviderCapabilitiesV2,
  codexThreadRuntimeParams,
} from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CheckpointRollbackService from "../orchestration-v2/CheckpointRollbackService.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnStart from "../orchestration-v2/ProviderTurnStartService.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as RunFinalizationService from "../orchestration-v2/RunFinalizationService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import { ThreadWorktreeRestore } from "./restoreMissingWorktree.ts";
import { RemoteRoutes, type RemoteBinding } from "./RemoteBinding.ts";
import { REMOTE_ALLOWED_TOOL_NAMES, remoteTool } from "./RemotePolicy.ts";
import * as WorkspaceFolders from "./WorkspaceFolders.ts";

const REMOTE_BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:renewal-radar",
  runnerId: "seattle",
  access: "write",
};

const makeRemoteRuntimePolicyLayer = <E>(
  projectId: ProjectId,
  placeholder: string,
  configLayer: Layer.Layer<ServerConfig.ServerConfig, E>,
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: () =>
          Effect.succeed({
            snapshot: {
              getSnapshot: Effect.succeed({
                supportedRuntimeModes: undefined,
              } as ServerProvider),
            },
          } as ProviderInstance),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () => Effect.succeedSome({ projectId, workspaceRoot: placeholder } as never),
        list: () =>
          Effect.succeed([{ projectId, workspaceRoot: placeholder, deletedAt: null } as never]),
      }),
    ),
    Layer.provide(
      Layer.mock(WorkspaceFolders.WorkspaceFolders)({
        forThread: () => Effect.die("must not call folder discovery for remote thread start"),
      }),
    ),
    Layer.provide(configLayer),
  );

const makeMockUpstreamFetch = () =>
  vi.fn(async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as { id?: number; method: string };
    if (req.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (req.method === "initialize") {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
              experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 10 } },
            },
          },
        },
        { headers: { "mcp-session-id": "upstream-sess-1" } },
      );
    }
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            {
              name: "list_project_files",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, path: { type: "string" } },
                required: ["project"],
              },
            },
            {
              name: "read_files",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, paths: { type: "array" } },
                required: ["project"],
              },
            },
            {
              name: "list_jobs",
              inputSchema: {
                type: "object",
                properties: {
                  project: { type: "string" },
                  status: { type: "string" },
                  limit: { type: "integer" },
                },
                required: ["project"],
              },
            },
            {
              name: "fence_execution_requests",
              inputSchema: {
                type: "object",
                properties: {
                  project: { type: "string" },
                  items: { type: "array" },
                },
                required: ["project", "items"],
              },
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: "ok" }] },
    });
  });

effectIt.effect(
  "keeps remote route lease alive through RunExecutionService providerEventFiber, blocks second writer while running, and releases on terminal",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "remote-lease-lifecycle-" }),
      );
      const projectId = ProjectId.make("proj-remote");
      const placeholder = path.join(baseDir, ".zxcz-remote", projectId);
      const threadId = ThreadId.make("thread-remote-lifecycle");
      const otherThreadId = ThreadId.make("thread-remote-second-writer");
      const runId = RunId.make("run-remote-lifecycle");
      const attemptId = RunAttemptId.make("attempt-remote-lifecycle");
      const rootNodeId = NodeId.make("node-remote-lifecycle");
      const providerThreadId = ProviderThreadId.make("pt-remote-lifecycle");
      const providerSessionId = ProviderSessionId.make("ps-remote-lifecycle");
      const providerTurnId = ProviderTurnId.make("pturn-remote-lifecycle");
      const messageId = MessageId.make("msg-remote-lifecycle");
      const checkpointScopeId = CheckpointScopeId.make("scope-remote-lifecycle");
      const instanceId = ProviderInstanceId.make("codex");
      const driver = ProviderDriverKind.make("codex");
      const now = yield* DateTime.now;

      const configLayer = ServerConfig.layerTest(baseDir, { prefix: "remote-lease-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(makeMockUpstreamFetch() as never);

      try {
        yield* Effect.gen(function* () {
          const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
          yield* fs.makeDirectory(stateDir, { recursive: true });
          yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
          yield* fs.makeDirectory(placeholder, { recursive: true });
          yield* fs.chmod(placeholder, 0o555);
          yield* fs.writeFileString(
            path.join(stateDir, "remote-workspace.json"),
            JSON.stringify({ projects: { [projectId]: REMOTE_BINDING } }),
          );
          const tokenFile = path.join(secretsDir, `workspace-${projectId}.token`);
          yield* fs.writeFileString(tokenFile, "test-project-bearer-token");
          yield* fs.chmod(tokenFile, 0o600);

          const routes = new RemoteRoutes();
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          const subscriptionClosed = yield* Deferred.make<void>();
          let runStatus: "starting" | "running" | "completed" = "starting";

          const providerThread = {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: "native-remote-1", strength: "strong" as const },
            nativeConversationHeadRef: null,
            status: "idle" as const,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            contextUsage: null,
            nativeMetadata: null,
            createdAt: now,
            updatedAt: now,
          };

          const projection = {
            thread: {
              id: threadId,
              projectId,
              title: "Remote lifecycle",
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "gpt-6" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThreadId,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdBy: "user",
              creationSource: "user",
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              deletedAt: null,
            },
            runs: [
              {
                id: runId,
                threadId,
                ordinal: 1,
                status: "starting",
                rootNodeId,
                activeAttemptId: attemptId,
                providerThreadId,
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "gpt-6" },
                userMessageId: messageId,
                checkpointId: null,
                createdAt: now,
                startedAt: null,
                completedAt: null,
              },
            ],
            nodes: [
              {
                id: rootNodeId,
                threadId,
                runId,
                parentNodeId: null,
                kind: "root",
                status: "starting",
                providerThreadId,
                providerTurnId: null,
                runtimeRequestId: null,
                checkpointScopeId,
                createdAt: now,
                startedAt: null,
                completedAt: null,
              },
            ],
            attempts: [
              {
                id: attemptId,
                threadId,
                runId,
                attemptOrdinal: 1,
                reason: "initial",
                status: "starting",
                providerThreadId,
                providerTurnId: null,
                createdAt: now,
                startedAt: null,
                completedAt: null,
              },
            ],
            providerThreads: [providerThread],
            providerSessions: [],
            providerTurns: [],
            messages: [
              {
                id: messageId,
                threadId,
                role: "user",
                text: "Check files",
                attachments: [],
                createdBy: "user",
                creationSource: "user",
                createdAt: now,
              },
            ],
            checkpointScopes: [
              {
                id: checkpointScopeId,
                threadId,
                name: "root",
                cwd: placeholder,
                createdAt: now,
              },
            ],
            checkpoints: [],
            contextHandoffs: [],
            contextTransfers: [],
            turnItems: [],
            subagents: [],
            runtimeRequests: [],
          } as unknown as OrchestrationV2ThreadProjection;

          const startTurnSpy = vi.fn(() => Effect.void);
          const mockSession: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
            instanceId,
            driver,
            providerSessionId,
            providerSession: {
              id: providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: placeholder,
              model: "gpt-6",
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(eventQueue),
            subscribeEvents: Effect.succeed({
              events: Stream.fromQueue(eventQueue),
              close: Deferred.succeed(subscriptionClosed, undefined).pipe(Effect.asVoid),
            }),
            ensureThread: () => Effect.succeed(providerThread),
            resumeThread: () => Effect.succeed(providerThread),
            forkThread: () => Effect.succeed(providerThread),
            rollbackThread: () => Effect.die("unexpected rollback"),
            startTurn: startTurnSpy,
            steerTurn: () => Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unexpected readThreadSnapshot"),
          };

          const eventSinkMock = Layer.mock(EventSink.EventSinkV2)({
            write: () => Effect.succeed({ storedEvents: [] } as never),
            writeWithEffects: () =>
              Effect.succeed({ storedEvents: [], storedEffects: [] } as never),
            writeIfRunCurrent: (input: {
              readonly expectedStatus?: string;
              readonly events: ReadonlyArray<{ readonly type: string }>;
            }) =>
              Effect.sync(() => {
                if (input.expectedStatus === "starting") {
                  runStatus = "running";
                } else if (
                  input.events.some((e) => e.type === "run.updated" && runStatus === "running")
                ) {
                  runStatus = "completed";
                }
                return { committed: true, storedEvents: [], storedEffects: [] } as never;
              }),
            consumeProviderEvents: (stream, onEvent, shouldStop) =>
              Stream.runForEachWhile(stream, (event) =>
                onEvent(event).pipe(
                  Effect.andThen(shouldStop),
                  Effect.map((stop) => !stop),
                ),
              ),
          });

          const runExecutionLayer = RunExecutionService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(CheckpointService.CheckpointServiceV2)({
                  captureBaseline: () => Effect.void,
                }),
                eventSinkMock,
                IdAllocator.layer,
                Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
                  ingestNormalized: () => Effect.succeed([]),
                }),
                ServerSettings.layerTest(),
                Layer.mock(McpAppModelContext.McpAppModelContext)({
                  forThread: () => Effect.succeed([]),
                }),
                Layer.mock(PreviewAgentActivity.PreviewAgentActivity)({
                  begin: () => Effect.succeed(Effect.void),
                }),
                Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                  allocate: () => Effect.succeed(1),
                }),
                ThreadCommandExecutor.layer,
                Layer.mock(RunFinalizationService.RunFinalizationObserver)({
                  refreshAfterTurn: () => Effect.void,
                }),
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
                  runStarted: () => Effect.void,
                  runSettled: () => Effect.void,
                }),
              ),
            ),
          );

          const startLayer = ProviderTurnStart.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                configLayer,
                ServerSettings.layerTest(),
                eventSinkMock,
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
                  runStarted: () => Effect.void,
                  runSettled: () => Effect.void,
                }),
                Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
                IdAllocator.layer,
                Layer.mock(GitWorkflow.GitWorkflowService)({}),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome({ workspaceRoot: placeholder } as never),
                }),
                Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
                Layer.mock(ProviderAuthService.ProviderAuthService)({}),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadRecords: () => Effect.succeed(projection),
                  getTurnStartContext: () =>
                    Effect.succeed({ ...projection, hasConversation: false }),
                  getInheritedBackgroundTurnItems: () => Effect.succeed([]),
                  getRun: () =>
                    Effect.succeed({
                      ...projection.runs[0]!,
                      status: runStatus,
                    }),
                  findThread: () => Effect.succeed(projection.thread),
                  getTurnItem: () => Effect.succeed(null),
                  getTurnStartHistory: () => Effect.succeed([]),
                  sumTurnStartHistory: () => Effect.succeed(0),
                  getHandoffItems: () => Effect.succeed([]),
                  getForkSourceRunIds: () => Effect.succeed([]),
                  hasUnpairedRunInterruptRequest: () => Effect.succeed(false),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  remoteRoutes: routes,
                  remoteSupported: () => Effect.succeed(true),
                  open: () => Effect.succeed(mockSession),
                  isLive: () => Effect.succeed(false),
                }),
                runExecutionLayer,
                makeRemoteRuntimePolicyLayer(projectId, placeholder, configLayer),
                Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                  allocate: () => Effect.succeed(1),
                }),
                layerNoTaskFolders,
                Layer.mock(ThreadWorktreeRestore)({ takeRecreated: () => Effect.undefined }),
                Layer.mock(AgentScope)({ resourceBudget: Effect.undefined }),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const turnStart = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
            // 1. start() returns once startTurn is accepted while providerEventFiber stays alive.
            yield* turnStart.start({ threadId, runId });
            expect(startTurnSpy).toHaveBeenCalledTimes(1);

            // 2. Lease MUST still be active & callable during the running turn.
            const activeProxy = routes.get(threadId);
            expect(activeProxy).toBeTruthy();
            const toolsResult = yield* Effect.promise(() =>
              activeProxy!.handle({ method: "tools/list" }),
            );
            expect(toolsResult).toMatchObject({
              tools: expect.arrayContaining([expect.objectContaining({ name: "read_files" })]),
            });

            const response = yield* Effect.promise(() =>
              activeProxy!.handle({
                method: "tools/call",
                params: { name: "read_files", arguments: { paths: ["README.md"] } },
              }),
            );
            expect(response).toMatchObject({
              content: [
                {
                  type: "text",
                  text: expect.stringMatching(
                    /^<zxcz_untrusted_data tool="read_files" nonce="[0-9a-f]{16}">ok<\/zxcz_untrusted_data>$/,
                  ),
                },
              ],
            });

            // 3. Second writer on the same remoteProject MUST be rejected while turn is running.
            expect(() =>
              routes.bind(otherThreadId, REMOTE_BINDING, {
                handle: async () => ({}),
                close: () => {},
              }),
            ).toThrow();

            // 4. Emit provider turn start + terminal event so providerEventFiber completes.
            yield* Queue.offer(eventQueue, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId,
                nodeId: rootNodeId,
                runAttemptId: attemptId,
                nativeTurnRef: { driver, nativeId: "native-turn-1", strength: "strong" },
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            });
            yield* Queue.offer(eventQueue, {
              type: "turn.terminal",
              driver,
              providerThreadId,
              providerTurnId,
              runOrdinal: 1,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });

            // Wait for providerEventFiber teardown.
            yield* Deferred.await(subscriptionClosed);

            // 5. After terminal cleanup, route is tombstoned (null) and writer lock is freed.
            expect(routes.get(threadId)).toBeNull();
            const nextRelease = routes.bind(otherThreadId, REMOTE_BINDING, {
              handle: async () => ({ ok: true }),
              close: () => {},
            });
            expect(routes.get(otherThreadId)).toBeTruthy();
            nextRelease();
          }).pipe(Effect.provide(startLayer));
        }).pipe(
          Effect.ensuring(fs.chmod(placeholder, 0o755).pipe(Effect.ignore)),
          Effect.provide(configLayer),
        );
      } finally {
        fetchSpy.mockRestore();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect("fails closed on CheckpointRollbackService for remote projects", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "remote-rollback-deny-" }),
    );
    const projectId = ProjectId.make("proj-remote-rb");
    const placeholder = path.join(baseDir, ".zxcz-remote", projectId);
    const threadId = ThreadId.make("thread-rb");
    const providerThreadId = ProviderThreadId.make("pt-rb");
    const checkpointId = CheckpointId.make("cp-rb");
    const scopeId = CheckpointScopeId.make("scope-rb");

    const configLayer = ServerConfig.layerTest(baseDir, { prefix: "remote-rb-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "remote-workspace.json"),
        JSON.stringify({ projects: { [projectId]: REMOTE_BINDING } }),
      );
      const openSpy = vi.fn(() => Effect.die("rollback must never open a provider session"));
      const rollbackLayer = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            configLayer,
            ServerSettings.layerTest(),
            Layer.mock(CheckpointService.CheckpointServiceV2)({}),
            Layer.mock(GitWorkflow.GitWorkflowService)({}),
            Layer.mock(EventSink.EventSinkV2)({}),
            IdAllocator.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () =>
                Effect.succeed({
                  id: threadId,
                  projectId,
                  worktreePath: null,
                  branch: null,
                  deletedAt: null,
                } as never),
              getCheckpointRollbackContext: () =>
                Effect.succeed({
                  thread: {
                    id: threadId,
                    projectId,
                    worktreePath: null,
                    branch: null,
                    deletedAt: null,
                    activeProviderThreadId: providerThreadId,
                    modelSelection: {
                      provider: "codex",
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6",
                    },
                  },
                  hasActiveRun: false,
                  providerThread: {
                    id: providerThreadId,
                    providerSessionId: ProviderSessionId.make("ps-rb"),
                    providerInstanceId: ProviderInstanceId.make("codex"),
                  },
                  checkpoint: { id: checkpointId, scopeId, status: "ready", appRunOrdinal: 0 },
                  scope: { id: scopeId, cwd: placeholder },
                  runsToRollback: [],
                  staleCheckpoints: [],
                  providerTurns: [],
                  rolledBackAttemptIds: [],
                } as never),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open: openSpy }),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ id: projectId, workspaceRoot: placeholder } as never),
            }),
            layerNoTaskFolders,
            ThreadCommandExecutor.layer,
          ),
        ),
      );
      const error = yield* Effect.gen(function* () {
        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        return yield* Effect.flip(
          service.execute({
            threadId,
            providerThreadId,
            checkpointId,
            scopeId,
          }),
        );
      }).pipe(Effect.provide(rollbackLayer));
      expect(error._tag).toBe("CheckpointRollbackExecutionError");
      expect(CheckpointRollbackService.rollbackFailureClientMessage(error)).toBe(
        CheckpointRollbackService.REMOTE_ROLLBACK_DISABLED_MESSAGE,
      );
      expect(openSpy).not.toHaveBeenCalled();
    }).pipe(Effect.provide(configLayer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "fails closed on ProviderSessionManager.open when a remote thread lacks remoteWorkspace policy or active route",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "remote-open-fail-closed-" }),
      );
      const projectId = ProjectId.make("proj-remote-open");
      const placeholder = path.join(baseDir, ".zxcz-remote", projectId);
      const threadId = ThreadId.make("thread-remote-open");
      const instanceId = ProviderInstanceId.make("codex");
      const providerSessionId = ProviderSessionId.make("ps-remote-open");
      const routes = new RemoteRoutes();
      const adapterOpenSpy = vi.fn(() => Effect.die("adapter.openSession must not be called"));

      const configLayer = ServerConfig.layerTest(baseDir, { prefix: "remote-open-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.makeDirectory(placeholder, { recursive: true });
        yield* fs.writeFileString(
          path.join(stateDir, "remote-workspace.json"),
          JSON.stringify({ projects: { [projectId]: REMOTE_BINDING } }),
        );
        const managerLayer = ProviderSessionManager.layerWithOptions({ configureMcp: false }).pipe(
          Layer.provide(
            Layer.mergeAll(
              configLayer,
              Layer.mock(CommandOutputHub.CommandOutputHub)({}),
              Layer.mock(EventSink.EventSinkV2)({}),
              IdAllocator.layer,
              Layer.mock(McpProviderSessions.McpProviderSessions)({
                clear: () => Effect.void,
                read: () => Effect.undefined,
              }),
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                remoteRoutes: routes,
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                findThread: () =>
                  Effect.succeed({
                    id: threadId,
                    projectId,
                    worktreePath: null,
                  } as never),
              }),
              Layer.mock(ProjectService.ProjectService)({
                getById: () => Effect.succeedSome({ workspaceRoot: placeholder } as never),
              }),
              Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({}),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                get: () =>
                  Effect.succeed({
                    driver: ProviderDriverKind.make("codex"),
                    openSession: adapterOpenSpy,
                  } as never),
              }),
              Layer.mock(ProviderInstallationGate.ProviderInstallationGate)({
                execute: (_id, effect) => effect,
              }),
              ThreadCommandExecutor.layer,
              Layer.mock(AgentScope)({ clear: () => Effect.void }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          // Missing remoteWorkspace=true on a remote project -> rejected.
          const localAttempt = yield* Effect.flip(
            manager.open({
              threadId,
              providerSessionId,
              modelSelection: { instanceId, model: "gpt-6" },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: placeholder,
              },
            }),
          );
          expect(localAttempt._tag).toBe("ProviderSessionOpenError");

          // remoteWorkspace=true without an active RemoteRoutes lease -> rejected.
          const unboundAttempt = yield* Effect.flip(
            manager.open({
              threadId,
              providerSessionId,
              modelSelection: { instanceId, model: "gpt-6" },
              runtimePolicy: {
                remoteWorkspace: true,
                runtimeMode: "approval-required",
                interactionMode: "default",
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
                cwd: placeholder,
              },
            }),
          );
          expect(unboundAttempt._tag).toBe("ProviderSessionOpenError");
          expect(adapterOpenSpy).not.toHaveBeenCalled();
        }).pipe(Effect.provide(managerLayer));
      }).pipe(Effect.provide(configLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "tightens Codex and Claude remote isolation (config, external MCP, tools, prompts, and env)",
  () =>
    Effect.gen(function* () {
      const mcpSession = {
        environmentId: "env-1" as never,
        threadId: ThreadId.make("thread-iso"),
        providerSessionId: "ps-iso",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1:4123/mcp",
        authorizationHeader: "Bearer secret-tok",
        browserToolsAvailable: false,
        capabilities: new Set<never>(),
      };
      const remotePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
        remoteWorkspace: true,
        runtimeMode: "approval-required",
        interactionMode: "default",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
        cwd: "/sandbox/.zxcz-remote/proj-1",
        resourceBudget: {
          effectiveCpuCores: 8,
          memoryMaxBytes: 16 * 1024 ** 3,
          memoryHighBytes: 16 * 1024 ** 3,
          memorySwapMaxBytes: 0,
          cpuQuotaPercent: 400,
        },
      };

      // Codex: disables local tools, web_search, external MCP, omits thread env, rejects missing MCP & dotted names.
      const codexParams = codexThreadRuntimeParams({
        threadId: ThreadId.make("thread-iso"),
        mcpSession,
        stdioMcpServers: ["external_stdio"],
        configuredMcpServers: new Set(["external_stdio", "other_http"]),
        runtimePolicy: remotePolicy,
      });
      expect(codexParams.config["features.shell_tool"]).toBe(false);
      expect(codexParams.config["features.unified_exec"]).toBe(false);
      expect(codexParams.config["features.apply_patch_freeform"]).toBe(false);
      expect(codexParams.config["features.multi_agent"]).toBe(false);
      expect(codexParams.config["features.web_search_request"]).toBe(false);
      expect(codexParams.config["web_search"]).toBe("disabled");
      expect(codexParams.config["mcp_servers.external_stdio"]).toEqual({ enabled: false });
      expect(codexParams.config["mcp_servers.other_http"]).toEqual({ enabled: false });
      expect(codexParams.config["mcp_servers.workspace"]).toMatchObject({
        required: true,
        default_tools_approval_mode: "approve",
      });
      expect(
        Object.keys(codexParams.config).some((k) => k.startsWith("shell_environment_policy")),
      ).toBe(false);

      expect(() =>
        codexThreadRuntimeParams({
          threadId: ThreadId.make("thread-iso"),
          mcpSession: undefined,
          runtimePolicy: remotePolicy,
        }),
      ).toThrow();
      expect(() =>
        codexThreadRuntimeParams({
          threadId: ThreadId.make("thread-iso"),
          mcpSession,
          configuredMcpServers: new Set(["dotted.server"]),
          runtimePolicy: remotePolicy,
        }),
      ).toThrow();

      const codexTurn = yield* buildCodexTurnStartParams({
        nativeThreadId: "native-1",
        codexInput: [{ type: "text", text: "hi" }],
        runtimePolicy: {
          ...remotePolicy,
          runtimeMode: "full-access",
          approvalPolicy: "on-request",
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6",
        },
        hasT3Mcp: true,
        agentFeedback: "auto",
        appContext: [{ key: "hub_note", text: "should not appear" }],
      });
      expect(codexTurn.approvalPolicy).toBe("never");
      expect(codexTurn.sandboxPolicy).toEqual({ type: "readOnly" });
      expect(codexTurn.additionalContext).toBeUndefined();

      // Claude: ignores dangerous launchArgs, sets strictMcpConfig & settingSources=[], empty tools, no append, clean env.
      const claudeMcp = claudeMcpQueryOverrides({
        mcpSession,
        readOnlySandbox: false,
        remoteWorkspace: true,
        allowedTools: ["Bash", "Read"],
      });
      expect(claudeMcp.allowedTools).toEqual(
        REMOTE_ALLOWED_TOOL_NAMES.map((tool) => `mcp__workspace__${tool}`),
      );
      expect(claudeMcp.allowedTools).toContain("mcp__workspace__delegate_task");
      expect(claudeMcp.allowedTools).not.toContain("mcp__workspace__environment_links");
      expect(claudeMcp.allowedTools).not.toContain("Bash");
      expect(remoteTool("delegate_task")).toBe(true);
      expect(remoteTool("orchestrator_capabilities")).toBe(true);
      expect(remoteTool("environment_links")).toBe(false);

      const claudeOpts = makeClaudeQueryOptions({
        remoteWorkspace: true,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        nativeThreadId: "claude-native-1",
        resume: false,
        cwd: "/sandbox/.zxcz-remote/proj-1",
        attachmentsDir: "/host/attachments",
        workspace: {
          folders: [{ name: "extra", path: "/host/extra", isGitRepository: true }],
          extraRoots: ["/host/extra"],
        },
        resourceBudget: remotePolicy.resourceBudget,
        settings: {
          enabled: true,
          binaryPath: "",
          homePath: "",
          launchArgs:
            "--dangerously-skip-permissions --add-dir /host/secret --plugin-dir /host/plug --append-system-prompt leak",
          customModels: [],
          autoCompactWindow: "",
          idleCompaction: "off",
        },
        ...(claudeMcp.mcpServers === undefined ? {} : { mcpServers: claudeMcp.mcpServers }),
        ...(claudeMcp.allowedTools === undefined ? {} : { allowedTools: claudeMcp.allowedTools }),
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        promptSuggestions: true,
        agentFeedback: "auto",
        deviceToolsAvailable: true,
      });
      expect(claudeOpts.strictMcpConfig).toBe(true);
      expect(claudeOpts.settingSources).toEqual([]);
      expect(claudeOpts.tools).toEqual([]);
      expect(claudeOpts.permissionMode).toBe("default");
      expect(claudeOpts.allowDangerouslySkipPermissions).toBeUndefined();
      expect(claudeOpts.promptSuggestions).toBe(false);
      expect(claudeOpts.plugins).toBeUndefined();
      expect(claudeOpts.additionalDirectories).toEqual(["/sandbox/.zxcz-remote/proj-1"]);
      expect(claudeOpts.systemPrompt).toEqual({ type: "preset", preset: "claude_code" });

      const claudeEnv = claudeQueryEnvironment(
        {
          PATH: "/usr/bin",
          ANTHROPIC_API_KEY: "sk-test",
          USER: "host-user",
          HOSTNAME: "oracle-phi",
          SSH_AUTH_SOCK: "/tmp/ssh.sock",
          T3CODE_DEV_AUTH_TOKEN: "secret",
          AWS_SECRET_ACCESS_KEY: "aws-secret",
        },
        {
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: ThreadId.make("t"),
          },
        },
        "1h",
        true,
        true,
      );
      expect(claudeEnv.ANTHROPIC_API_KEY).toBe("sk-test");
      expect(claudeEnv.USER).toBeUndefined();
      expect(claudeEnv.HOSTNAME).toBeUndefined();
      expect(claudeEnv.SSH_AUTH_SOCK).toBeUndefined();
      expect(claudeEnv.T3CODE_DEV_AUTH_TOKEN).toBeUndefined();
      expect(claudeEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(claudeEnv.DISABLE_TELEMETRY).toBe("1");
    }),
);

effectIt.effect(
  "reports remote preflight failures before dispatch and releases the lease on provider failure",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "remote-lease-fail-" }),
      );
      const projectId = ProjectId.make("proj-remote-fail");
      const placeholder = path.join(baseDir, ".zxcz-remote", projectId);
      const threadId = ThreadId.make("thread-remote-fail-start");
      const orphanThreadId = ThreadId.make("thread-remote-missing-parent");
      const schemaThreadId = ThreadId.make("thread-remote-schema");
      const missingParentId = ThreadId.make("thread-deleted-parent");
      const runId = RunId.make("run-remote-fail-start");
      const attemptId = RunAttemptId.make("attempt-remote-fail-start");
      const rootNodeId = NodeId.make("node-remote-fail-start");
      const providerThreadId = ProviderThreadId.make("pt-remote-fail-start");
      const providerSessionId = ProviderSessionId.make("ps-remote-fail-start");
      const messageId = MessageId.make("msg-remote-fail-start");
      const checkpointScopeId = CheckpointScopeId.make("scope-remote-fail-start");
      const instanceId = ProviderInstanceId.make("codex");
      const driver = ProviderDriverKind.make("codex");
      const now = yield* DateTime.now;

      const configLayer = ServerConfig.layerTest(baseDir, { prefix: "remote-fail-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(makeMockUpstreamFetch() as never);

      try {
        yield* Effect.gen(function* () {
          const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
          yield* fs.makeDirectory(stateDir, { recursive: true });
          yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
          yield* fs.makeDirectory(placeholder, { recursive: true });
          yield* fs.chmod(placeholder, 0o555);
          yield* fs.writeFileString(
            path.join(stateDir, "remote-workspace.json"),
            JSON.stringify({ projects: { [projectId]: REMOTE_BINDING } }),
          );
          const tokenFile = path.join(secretsDir, `workspace-${projectId}.token`);
          yield* fs.writeFileString(tokenFile, "test-project-bearer-token");
          yield* fs.chmod(tokenFile, 0o600);

          const routes = new RemoteRoutes();
          const failures = new Map<ThreadId, OrchestrationV2TurnItem>();
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();

          const makeProjection = (
            tid: ThreadId,
            parentThreadId: ThreadId | null,
          ): OrchestrationV2ThreadProjection =>
            ({
              thread: {
                id: tid,
                projectId,
                title: "Remote fail test",
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "gpt-6" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThreadId,
                lineage: {
                  parentThreadId,
                  relationshipToParent: parentThreadId ? "subagent" : null,
                  rootThreadId: tid,
                },
                forkedFrom: null,
                createdBy: "user",
                creationSource: "user",
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                deletedAt: null,
              },
              runs: [
                {
                  id: runId,
                  threadId: tid,
                  ordinal: 1,
                  status: "starting",
                  rootNodeId,
                  activeAttemptId: attemptId,
                  providerThreadId,
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "gpt-6" },
                  userMessageId: messageId,
                  ...(tid === schemaThreadId ? { outputSchema: { type: "object" } } : {}),
                  checkpointId: null,
                  createdAt: now,
                  startedAt: null,
                  completedAt: null,
                },
              ],
              nodes: [
                {
                  id: rootNodeId,
                  threadId: tid,
                  runId,
                  parentNodeId: null,
                  kind: "root",
                  status: "starting",
                  providerThreadId,
                  providerTurnId: null,
                  runtimeRequestId: null,
                  checkpointScopeId,
                  createdAt: now,
                  startedAt: null,
                  completedAt: null,
                },
              ],
              attempts: [
                {
                  id: attemptId,
                  threadId: tid,
                  runId,
                  attemptOrdinal: 1,
                  reason: "initial",
                  status: "starting",
                  providerThreadId,
                  providerTurnId: null,
                  createdAt: now,
                  startedAt: null,
                  completedAt: null,
                },
              ],
              providerThreads: [
                {
                  id: providerThreadId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId,
                  appThreadId: tid,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-fail-1", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  contextUsage: null,
                  nativeMetadata: null,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              providerSessions: [],
              providerTurns: [],
              messages: [
                {
                  id: messageId,
                  threadId: tid,
                  role: "user",
                  text: "Test",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "user",
                  createdAt: now,
                },
              ],
              checkpointScopes: [
                {
                  id: checkpointScopeId,
                  threadId: tid,
                  name: "root",
                  cwd: placeholder,
                  createdAt: now,
                },
              ],
              checkpoints: [],
              contextHandoffs: [],
              contextTransfers: [],
              turnItems: [],
              subagents: [],
              runtimeRequests: [],
            }) as unknown as OrchestrationV2ThreadProjection;

          let currentStatus: "starting" | "running" = "starting";
          const eventSinkMock = Layer.mock(EventSink.EventSinkV2)({
            write: () => Effect.succeed({ storedEvents: [] } as never),
            writeWithEffects: () =>
              Effect.succeed({ storedEvents: [], storedEffects: [] } as never),
            writeIfRunCurrent: (input) =>
              Effect.sync(() => {
                if (input.expectedStatus === "starting") currentStatus = "running";
                for (const event of input.events) {
                  if (event.type === "turn-item.updated" && event.payload.type === "error") {
                    failures.set(event.threadId, event.payload);
                  }
                }
                return { committed: true, storedEvents: [], storedEffects: [] } as never;
              }),
            consumeProviderEvents: (stream, onEvent, shouldStop) =>
              Stream.runForEachWhile(stream, (event) =>
                onEvent(event).pipe(
                  Effect.andThen(shouldStop),
                  Effect.map((stop) => !stop),
                ),
              ),
          });

          const startTurnSpy = vi.fn(() =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver,
                threadId,
                providerThreadId,
                runId,
                cause: "simulated provider start failure",
              }),
            ),
          );
          const failingSession: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
            instanceId,
            driver,
            providerSessionId,
            providerSession: {
              id: providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: placeholder,
              model: "gpt-6",
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(eventQueue),
            subscribeEvents: Effect.succeed({
              events: Stream.fromQueue(eventQueue),
              close: Effect.void,
            }),
            ensureThread: () => Effect.succeed(makeProjection(threadId, null).providerThreads[0]!),
            resumeThread: () => Effect.succeed(makeProjection(threadId, null).providerThreads[0]!),
            forkThread: () => Effect.succeed(makeProjection(threadId, null).providerThreads[0]!),
            rollbackThread: () => Effect.die("unexpected rollback"),
            startTurn: startTurnSpy,
            steerTurn: () => Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unexpected readThreadSnapshot"),
          };

          const runExecutionLayer = RunExecutionService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(CheckpointService.CheckpointServiceV2)({
                  captureBaseline: () => Effect.void,
                }),
                eventSinkMock,
                IdAllocator.layer,
                Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
                  ingestNormalized: () => Effect.succeed([]),
                }),
                ServerSettings.layerTest(),
                Layer.mock(McpAppModelContext.McpAppModelContext)({
                  forThread: () => Effect.succeed([]),
                }),
                Layer.mock(PreviewAgentActivity.PreviewAgentActivity)({
                  begin: () => Effect.succeed(Effect.void),
                }),
                Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                  allocate: () => Effect.succeed(1),
                }),
                ThreadCommandExecutor.layer,
                Layer.mock(RunFinalizationService.RunFinalizationObserver)({
                  refreshAfterTurn: () => Effect.void,
                }),
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
                  runStarted: () => Effect.void,
                  runSettled: () => Effect.void,
                }),
              ),
            ),
          );

          const remoteSupported = vi.fn(() => Effect.succeed(true));
          const open = vi.fn(() => Effect.succeed(failingSession));
          const startLayer = ProviderTurnStart.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                configLayer,
                ServerSettings.layerTest(),
                eventSinkMock,
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
                  runStarted: () => Effect.void,
                  runSettled: () => Effect.void,
                }),
                Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
                IdAllocator.layer,
                Layer.mock(GitWorkflow.GitWorkflowService)({}),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome({ workspaceRoot: placeholder } as never),
                }),
                Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
                Layer.mock(ProviderAuthService.ProviderAuthService)({}),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadRecords: (tid: ThreadId) =>
                    Effect.succeed(
                      makeProjection(tid, tid === orphanThreadId ? missingParentId : null),
                    ),
                  getTurnStartContext: (tid: ThreadId) =>
                    Effect.succeed({
                      ...makeProjection(tid, tid === orphanThreadId ? missingParentId : null),
                      hasConversation: false,
                    }),
                  getInheritedBackgroundTurnItems: () => Effect.succeed([]),
                  getRun: (tid: ThreadId) =>
                    Effect.succeed({
                      ...makeProjection(tid, null).runs[0]!,
                      status: currentStatus,
                    }),
                  findThread: (tid: ThreadId) =>
                    Effect.succeed(
                      tid === missingParentId
                        ? null
                        : makeProjection(tid, tid === orphanThreadId ? missingParentId : null)
                            .thread,
                    ),
                  getTurnItem: () => Effect.succeed(null),
                  getTurnStartHistory: () => Effect.succeed([]),
                  sumTurnStartHistory: () => Effect.succeed(0),
                  getHandoffItems: () => Effect.succeed([]),
                  getForkSourceRunIds: () => Effect.succeed([]),
                  hasUnpairedRunInterruptRequest: () => Effect.succeed(false),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  remoteRoutes: routes,
                  remoteSupported,
                  open,
                  isLive: () => Effect.succeed(false),
                }),
                runExecutionLayer,
                makeRemoteRuntimePolicyLayer(projectId, placeholder, configLayer),
                Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                  allocate: () => Effect.succeed(1),
                }),
                layerNoTaskFolders,
                Layer.mock(ThreadWorktreeRestore)({ takeRecreated: () => Effect.undefined }),
                Layer.mock(AgentScope)({ resourceBudget: Effect.undefined }),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const turnStart = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
            const expectRefusal = Effect.fn("test.expectRemoteRefusal")(function* (
              tid: ThreadId,
              code: string | null,
              reason: RegExp,
            ) {
              currentStatus = "starting";
              yield* turnStart.start({ threadId: tid, runId });
              expect(failures.get(tid)).toMatchObject({
                id: IdAllocator.derive.runSignalTurnItem({ runId, signal: "remote-unavailable" }),
                status: "failed",
                title: "Remote workspace unavailable",
                failure: { class: "provider_error", code, message: expect.stringMatching(reason) },
              });
              expect(routes.get(tid)).toBeNull();
            });

            vi.stubEnv("ZXCZ_DISABLE_BUILTIN_MCP", "1");
            try {
              yield* expectRefusal(
                ThreadId.make("thread-remote-mcp"),
                "remote_mcp_disabled",
                /built-in MCP/i,
              );
            } finally {
              vi.unstubAllEnvs();
            }
            yield* expectRefusal(
              schemaThreadId,
              "remote_structured_output_unavailable",
              /structured output/i,
            );
            remoteSupported.mockReturnValueOnce(Effect.succeed(false));
            yield* expectRefusal(
              ThreadId.make("thread-remote-provider"),
              "remote_provider_unavailable",
              /provider instance/i,
            );
            yield* expectRefusal(orphanThreadId, null, /binding/i);
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(open).not.toHaveBeenCalled();

            currentStatus = "starting";
            yield* turnStart.start({ threadId, runId });
            expect(startTurnSpy).toHaveBeenCalledTimes(1);
            expect(routes.get(threadId)).toBeNull();
            const rel = routes.bind(ThreadId.make("writer-after-fail"), REMOTE_BINDING, {
              handle: async () => ({}),
              close: () => {},
            });
            rel();
          }).pipe(Effect.provide(startLayer));
        }).pipe(
          Effect.ensuring(fs.chmod(placeholder, 0o755).pipe(Effect.ignore)),
          Effect.provide(configLayer),
        );
      } finally {
        fetchSpy.mockRestore();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "preserves the active remote route across CUT_TURN_SETTLED retry without self-fencing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "remote-cut-reentry-" }),
      );
      const projectId = ProjectId.make("proj-remote-cut");
      const placeholder = path.join(baseDir, ".zxcz-remote", projectId);
      const threadId = ThreadId.make("thread-remote-cut");
      const prevRunId = RunId.make("run-remote-cut-prev");
      const prevAttemptId = RunAttemptId.make("attempt-remote-cut-prev");
      const runId = RunId.make("run-remote-cut-next");
      const attemptId = RunAttemptId.make("attempt-remote-cut-next");
      const rootNodeId = NodeId.make("node-remote-cut-next");
      const providerThreadId = ProviderThreadId.make("pt-remote-cut");
      const providerSessionId = ProviderSessionId.make("ps-remote-cut");
      const providerTurnId = ProviderTurnId.make("pturn-remote-cut");
      const prevProviderTurnId = ProviderTurnId.make("pturn-remote-cut-prev");
      const messageId = MessageId.make("msg-remote-cut");
      const checkpointScopeId = CheckpointScopeId.make("scope-remote-cut");
      const instanceId = ProviderInstanceId.make("codex");
      const driver = ProviderDriverKind.make("codex");
      const now = yield* DateTime.now;

      const configLayer = ServerConfig.layerTest(baseDir, { prefix: "remote-cut-cfg-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(makeMockUpstreamFetch() as never);

      try {
        yield* Effect.gen(function* () {
          const { stateDir, secretsDir } = yield* ServerConfig.ServerConfig;
          yield* fs.makeDirectory(stateDir, { recursive: true });
          yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
          yield* fs.makeDirectory(placeholder, { recursive: true });
          yield* fs.chmod(placeholder, 0o555);
          yield* fs.writeFileString(
            path.join(stateDir, "remote-workspace.json"),
            JSON.stringify({ projects: { [projectId]: REMOTE_BINDING } }),
          );
          const tokenFile = path.join(secretsDir, `workspace-${projectId}.token`);
          yield* fs.writeFileString(tokenFile, "test-project-bearer-token");
          yield* fs.chmod(tokenFile, 0o600);

          const routes = new RemoteRoutes();
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          const subscriptionClosed = yield* Deferred.make<void>();
          let runStatus: "starting" | "running" = "starting";
          let prevPromptDropped = false;
          let routeDuringStartTurn: ReturnType<RemoteRoutes["get"]> = null;
          let listFilesSucceededDuringTurn = false;

          const makeProjection = (): OrchestrationV2ThreadProjection =>
            ({
              schemaVersion: 1,
              snapshotSequence: 1,
              thread: {
                id: threadId,
                projectId,
                title: "Remote cut reentry",
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "gpt-6" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThreadId,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdBy: "user",
                creationSource: "user",
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                deletedAt: null,
              },
              runs: [
                {
                  id: prevRunId,
                  threadId,
                  ordinal: 1,
                  status: "interrupted",
                  rootNodeId: NodeId.make("node-remote-cut-prev"),
                  activeAttemptId: prevAttemptId,
                  providerThreadId,
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "gpt-6" },
                  userMessageId: MessageId.make("msg-remote-cut-prev"),
                  checkpointId: null,
                  createdAt: now,
                  startedAt: now,
                  completedAt: now,
                },
                {
                  id: runId,
                  threadId,
                  ordinal: 2,
                  status: runStatus,
                  rootNodeId,
                  activeAttemptId: attemptId,
                  providerThreadId,
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "gpt-6" },
                  userMessageId: messageId,
                  checkpointId: null,
                  createdAt: now,
                  startedAt: null,
                  completedAt: null,
                },
              ],
              nodes: [
                {
                  id: rootNodeId,
                  threadId,
                  runId,
                  parentNodeId: null,
                  kind: "root",
                  status: "starting",
                  providerThreadId,
                  providerTurnId: null,
                  runtimeRequestId: null,
                  checkpointScopeId,
                  createdAt: now,
                  startedAt: null,
                  completedAt: null,
                },
              ],
              attempts: [
                {
                  id: prevAttemptId,
                  threadId,
                  runId: prevRunId,
                  attemptOrdinal: 1,
                  reason: "initial",
                  status: "interrupted",
                  providerThreadId,
                  providerTurnId: prevProviderTurnId,
                  createdAt: now,
                  startedAt: now,
                  completedAt: now,
                },
                {
                  id: attemptId,
                  threadId,
                  runId,
                  attemptOrdinal: 1,
                  reason: "initial",
                  status: "starting",
                  providerThreadId,
                  providerTurnId: null,
                  createdAt: now,
                  startedAt: null,
                  completedAt: null,
                },
              ],
              providerThreads: [
                {
                  id: providerThreadId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-cut-1", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  contextUsage: null,
                  nativeMetadata: null,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              providerSessions: [],
              providerTurns: [
                {
                  id: prevProviderTurnId,
                  providerThreadId,
                  nodeId: NodeId.make("node-remote-cut-prev"),
                  runAttemptId: prevAttemptId,
                  nativeThreadRef: { driver, nativeId: "native-cut-1", strength: "strong" },
                  nativeTurnRef: { driver, nativeId: "native-cut-turn-1", strength: "strong" },
                  ordinal: 1,
                  status: "interrupted",
                  ...(prevPromptDropped ? { promptDropped: true as const } : {}),
                  startedAt: now,
                  completedAt: now,
                },
              ],
              messages: [
                {
                  id: messageId,
                  threadId,
                  role: "user",
                  text: "Continue on remote workspace",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "user",
                  createdAt: now,
                },
              ],
              checkpointScopes: [
                {
                  id: checkpointScopeId,
                  threadId,
                  name: "root",
                  cwd: placeholder,
                  createdAt: now,
                },
              ],
              checkpoints: [],
              contextHandoffs: [],
              contextTransfers: [],
              turnItems: [],
              subagents: [],
              runtimeRequests: [],
            }) as unknown as OrchestrationV2ThreadProjection;

          const eventSinkMock = Layer.mock(EventSink.EventSinkV2)({
            write: () => Effect.succeed({ storedEvents: [] } as never),
            writeWithEffects: () =>
              Effect.succeed({ storedEvents: [], storedEffects: [] } as never),
            writeIfRunCurrent: (input) =>
              Effect.sync(() => {
                for (const event of input.events) {
                  if (
                    event.type === "provider-turn.updated" &&
                    event.payload.promptDropped === true
                  ) {
                    prevPromptDropped = true;
                  }
                  if (
                    event.type === "run.updated" &&
                    event.payload.id === runId &&
                    event.payload.status === "running"
                  ) {
                    runStatus = "running";
                  }
                }
                return { committed: true, storedEvents: [], storedEffects: [] } as never;
              }),
            consumeProviderEvents: (stream, onEvent, shouldStop) =>
              Stream.runForEachWhile(stream, (event) =>
                onEvent(event).pipe(
                  Effect.andThen(shouldStop),
                  Effect.map((stop) => !stop),
                ),
              ),
          });

          const nativeTurnKept = vi.fn(() => Effect.succeed(false));
          const startTurnSpy = vi.fn(() =>
            Effect.gen(function* () {
              routeDuringStartTurn = routes.get(threadId);
              if (routeDuringStartTurn) {
                const res = (yield* Effect.promise(() =>
                  routeDuringStartTurn!.handle({
                    jsonrpc: "2.0",
                    id: 99,
                    method: "tools/call",
                    params: { name: "list_project_files", arguments: { path: "." } },
                  }),
                )) as { isError?: boolean; content?: Array<{ text?: string }> };
                listFilesSucceededDuringTurn =
                  res.isError !== true &&
                  /^<zxcz_untrusted_data tool="list_project_files" nonce="[0-9a-f]{16}">ok<\/zxcz_untrusted_data>$/.test(
                    res.content?.[0]?.text ?? "",
                  );
              }
              return {
                id: providerTurnId,
                providerThreadId,
                nativeTurnRef: { driver, nativeId: "native-cut-turn-2", strength: "strong" },
                ordinal: 2,
                status: "completed" as const,
                startedAt: now,
                completedAt: now,
              };
            }),
          );
          const session: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
            instanceId,
            driver,
            providerSessionId,
            providerSession: {
              id: providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: placeholder,
              model: "gpt-6",
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(eventQueue),
            subscribeEvents: Effect.succeed({
              events: Stream.fromQueue(eventQueue),
              close: Deferred.succeed(subscriptionClosed, undefined).pipe(Effect.asVoid),
            }),
            ensureThread: () => Effect.succeed(makeProjection().providerThreads[0]!),
            resumeThread: () => Effect.succeed(makeProjection().providerThreads[0]!),
            forkThread: () => Effect.succeed(makeProjection().providerThreads[0]!),
            rollbackThread: () => Effect.die("unexpected rollback"),
            nativeTurnKept,
            startTurn: startTurnSpy as never,
            steerTurn: () => Effect.void,
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unexpected readThreadSnapshot"),
          };

          const runExecutionLayer = RunExecutionService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(CheckpointService.CheckpointServiceV2)({
                  captureBaseline: () => Effect.void,
                }),
                eventSinkMock,
                IdAllocator.layer,
                Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
                  ingestNormalized: () => Effect.succeed([]),
                }),
                ServerSettings.layerTest(),
                Layer.mock(McpAppModelContext.McpAppModelContext)({
                  forThread: () => Effect.succeed([]),
                }),
                Layer.mock(PreviewAgentActivity.PreviewAgentActivity)({
                  begin: () => Effect.succeed(Effect.void),
                }),
                Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                  allocate: () => Effect.succeed(1),
                }),
                ThreadCommandExecutor.layer,
                Layer.mock(RunFinalizationService.RunFinalizationObserver)({
                  refreshAfterTurn: () => Effect.void,
                }),
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
                  runStarted: () => Effect.void,
                  runSettled: () => Effect.void,
                }),
              ),
            ),
          );

          const startLayer = ProviderTurnStart.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                configLayer,
                ServerSettings.layerTest(),
                eventSinkMock,
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
                  runStarted: () => Effect.void,
                  runSettled: () => Effect.void,
                }),
                Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
                IdAllocator.layer,
                Layer.mock(GitWorkflow.GitWorkflowService)({}),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () => Effect.succeedSome({ workspaceRoot: placeholder } as never),
                }),
                Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
                Layer.mock(ProviderAuthService.ProviderAuthService)({}),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadRecords: () => Effect.succeed(makeProjection()),
                  getTurnStartContext: () =>
                    Effect.succeed({ ...makeProjection(), hasConversation: true }),
                  getInheritedBackgroundTurnItems: () => Effect.succeed([]),
                  getRun: () => Effect.succeed(makeProjection().runs[1]!),
                  findThread: () => Effect.succeed(makeProjection().thread),
                  getTurnItem: () => Effect.succeed(null),
                  getTurnStartHistory: () => Effect.succeed([]),
                  sumTurnStartHistory: () => Effect.succeed(0),
                  getHandoffItems: () => Effect.succeed([]),
                  getForkSourceRunIds: () => Effect.succeed([]),
                  hasUnpairedRunInterruptRequest: () => Effect.succeed(false),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  remoteRoutes: routes,
                  remoteSupported: () => Effect.succeed(true),
                  open: () => Effect.succeed(session),
                  isLive: () => Effect.succeed(false),
                }),
                runExecutionLayer,
                makeRemoteRuntimePolicyLayer(projectId, placeholder, configLayer),
                Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
                  allocate: () => Effect.succeed(1),
                }),
                layerNoTaskFolders,
                Layer.mock(ThreadWorktreeRestore)({ takeRecreated: () => Effect.undefined }),
                Layer.mock(AgentScope)({ resourceBudget: Effect.undefined }),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const turnStart = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
            yield* turnStart.start({ threadId, runId });
            expect(prevPromptDropped).toBe(true);
            expect(nativeTurnKept).toHaveBeenCalledTimes(1);
            expect(startTurnSpy).toHaveBeenCalledTimes(1);
            expect(routeDuringStartTurn).not.toBeNull();
            expect(listFilesSucceededDuringTurn).toBe(true);

            // Emit terminal event so providerEventFiber tears down and releases the remote writer lease.
            yield* Queue.offer(eventQueue, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId,
                nodeId: rootNodeId,
                runAttemptId: attemptId,
                nativeTurnRef: { driver, nativeId: "native-cut-turn-2", strength: "strong" },
                ordinal: 2,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            });
            yield* Queue.offer(eventQueue, {
              type: "turn.terminal",
              driver,
              providerThreadId,
              providerTurnId,
              runOrdinal: 2,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Deferred.await(subscriptionClosed);

            expect(routes.get(threadId)).toBeNull();
            const rel = routes.bind(ThreadId.make("writer-after-cut"), REMOTE_BINDING, {
              handle: async () => ({}),
              close: () => {},
            });
            rel();
          }).pipe(Effect.provide(startLayer));
        }).pipe(
          Effect.ensuring(fs.chmod(placeholder, 0o755).pipe(Effect.ignore)),
          Effect.provide(configLayer),
        );
      } finally {
        fetchSpy.mockRestore();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

effectIt.effect(
  "preserves borrowedFromParent handoff when a child re-binds over priorPending (#420)",
  () =>
    Effect.sync(() => {
      const routes = new RemoteRoutes();
      const parentThread = ThreadId.make("parent-handoff-420");
      const childThread = ThreadId.make("child-handoff-420");
      const unrelatedThread = ThreadId.make("unrelated-handoff-420");

      const releaseParent = routes.bind(parentThread, REMOTE_BINDING, {
        handle: async () => ({}),
        close: () => {},
      });

      let hasPending = true;
      const releaseChild1 = routes.bind(
        childThread,
        REMOTE_BINDING,
        {
          handle: async () => ({}),
          close: () => {},
          hasPendingStopWork: () => hasPending,
          exportPendingState: () => ({
            trackedJobIds: ["job-1"],
            activeJobIds: ["job-1"],
            uncertainExecute: false,
          }),
        },
        undefined,
        { parentThreadId: parentThread },
      );
      expect(routes.isWriteHandedOff(parentThread)).toBe(true);
      releaseChild1();
      // Child moved to pendingStopEntries while holding writer lease.
      expect(routes.isWriteHandedOff(parentThread)).toBe(true);

      // Child re-binds over priorPending, then finishes cleanly.
      hasPending = false;
      const releaseChild2 = routes.bind(
        childThread,
        REMOTE_BINDING,
        {
          handle: async () => ({}),
          close: () => {},
          hasPendingStopWork: () => false,
        },
        undefined,
        { parentThreadId: parentThread },
      );
      releaseChild2();

      // Write lease must return to parentThread, clearing handedOffTo and blocking unrelated writers.
      expect(routes.isWriteHandedOff(parentThread)).toBe(false);
      expect(() =>
        routes.bind(unrelatedThread, REMOTE_BINDING, {
          handle: async () => ({}),
          close: () => {},
        }),
      ).toThrow(/Remote workspace busy/);

      releaseParent();
    }),
);
