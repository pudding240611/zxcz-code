import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";

import {
  makeIsServerInternalPath,
  remoteWorkspaceBindingFile,
  remoteWorkspaceStateFile,
} from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStart from "../orchestration-v2/ProviderTurnStartService.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "../orchestration-v2/RunExecutionService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import { ThreadWorktreeRestore } from "./restoreMissingWorktree.ts";
import {
  makeFileBackedRemoteRoutesOptions,
  RemoteRoutes,
  type RemoteBinding,
} from "./RemoteBinding.ts";
import type { PersistedUnsettledRemoteWorkspace } from "./RemotePersistence.ts";
import { connectWorkspace } from "./RemotePolicy.ts";

const PROJECT_ID = ProjectId.make("proj-remote-restart");
const REMOTE_BINDING: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:restart-repo",
  runnerId: "seattle",
  access: "write",
};

const setupRemoteFixture = Effect.fn("RemoteRestartReconciliation.setupFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rawBaseDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-remote-restart-" });
  const baseDir = yield* fs.realPath(rawBaseDir);
  const resolvedConfig = yield* Effect.service(ServerConfig.ServerConfig).pipe(
    Effect.provide(
      ServerConfig.layerTest(baseDir, { prefix: "remote-restart-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
  const configLayer = ServerConfig.layer(resolvedConfig).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const { stateDir, secretsDir } = resolvedConfig;
  const placeholderRoot = path.join(baseDir, ".zxcz-remote");
  const placeholder = path.join(placeholderRoot, PROJECT_ID);

  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(placeholder, { recursive: true });
  yield* fs.writeFileString(
    path.join(stateDir, remoteWorkspaceBindingFile),
    JSON.stringify({ projects: { [PROJECT_ID]: REMOTE_BINDING } }),
  );
  const tokenPath = path.join(secretsDir, `workspace-${PROJECT_ID}.token`);
  yield* fs.writeFileString(tokenPath, "test-remote-token-value\n");
  yield* fs.chmod(tokenPath, 0o600);
  yield* fs.chmod(placeholder, 0o555);
  yield* Effect.addFinalizer(() => fs.chmod(placeholder, 0o755).pipe(Effect.ignore));

  return { baseDir, stateDir, secretsDir, placeholder, configLayer };
});

interface RunnerController {
  jobState: "running" | "completed" | "stopped";
  stopTransitionsToStopped: boolean;
  observeMode: "normal" | "http_503" | "transient_envelope";
  exposeObserveJobs: boolean;
  listJobsEmpty: boolean;
  readonly dispatchedTools: string[];
  readonly observedJobIds: string[];
  readonly stoppedJobIds: string[];
  onToolCall?: ((name: string) => void) | undefined;
  readonly transport: typeof fetch;
}

function makeMockRunner(jobId: string, initialState: "running" | "completed" = "running") {
  const controller: RunnerController = {
    jobState: initialState,
    stopTransitionsToStopped: false,
    observeMode: "normal",
    exposeObserveJobs: true,
    listJobsEmpty: false,
    dispatchedTools: [],
    observedJobIds: [],
    stoppedJobIds: [],
    transport: (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (req.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26" } },
          { headers: { "mcp-session-id": "runner-session-1" } },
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
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "write_project_file",
                inputSchema: {
                  type: "object",
                  properties: {
                    project: { type: "string" },
                    path: { type: "string" },
                    content: { type: "string" },
                  },
                },
              },
              {
                name: "run_shell",
                inputSchema: {
                  type: "object",
                  properties: { project: { type: "string" }, command: { type: "string" } },
                },
              },
              ...(controller.exposeObserveJobs
                ? [
                    {
                      name: "observe_jobs",
                      inputSchema: {
                        type: "object",
                        properties: { items: { type: "array" } },
                      },
                    },
                  ]
                : []),
              {
                name: "stop_job",
                inputSchema: {
                  type: "object",
                  properties: { project: { type: "string" }, job_id: { type: "string" } },
                },
              },
              {
                name: "call_runtime_tool",
                inputSchema: {
                  type: "object",
                  properties: { tool: { type: "string" }, arguments: { type: "object" } },
                },
              },
            ],
          },
        });
      }
      if (req.method === "tools/call") {
        const name = req.params?.name;
        const args = req.params?.arguments ?? {};
        if (typeof name === "string") {
          controller.dispatchedTools.push(name);
          controller.onToolCall?.(name);
        }
        if (name === "list_project_files") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "README.md\n" }] },
          });
        }
        if (name === "write_project_file") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "written\n" }] },
          });
        }
        if (name === "run_shell") {
          if (args.command === "echo done") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                content: [{ type: "text", text: "completed; exit_code: 0\ndone\n" }],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `running\njob_id: ${jobId}\nnext: observe_jobs items=[{"job_id":"${jobId}"}]\n`,
                },
              ],
            },
          });
        }
        if (name === "stop_job") {
          const targetId = String(args.job_id ?? "");
          controller.stoppedJobIds.push(targetId);
          if (controller.stopTransitionsToStopped && targetId === jobId) {
            controller.jobState = "stopped";
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                { type: "text", text: `job_id: ${targetId}\nstatus: ${controller.jobState}\n` },
              ],
            },
          });
        }
        if (name === "observe_jobs") {
          const items = Array.isArray(args.items) ? (args.items as Array<{ job_id?: string }>) : [];
          const observedIds = items
            .map((item) => item.job_id)
            .filter((id): id is string => typeof id === "string");
          controller.observedJobIds.push(...observedIds);
          if (controller.observeMode === "http_503") {
            return new Response("Service Unavailable", { status: 503 });
          }
          if (controller.observeMode === "transient_envelope") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                isError: true,
                content: [{ type: "text", text: "temporarily unavailable; retry" }],
              },
            });
          }
          const id = observedIds[0] ?? jobId;
          const text =
            controller.jobState === "running"
              ? `running\njob_id: ${id}\n`
              : `${controller.jobState}; exit_code: 0\njob_id: ${id}\n`;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text }] },
          });
        }
        if (name === "call_runtime_tool" && args.tool === "list_jobs") {
          const text =
            controller.listJobsEmpty || controller.jobState !== "running"
              ? "No jobs.\n"
              : `running\njob_id: ${jobId}\n`;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text }] },
          });
        }
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: "method not found" },
      });
    }) as typeof fetch,
  };
  return controller;
}

effectIt.layer(NodeServices.layer)("Remote workspace restart reconciliation", (it) => {
  it.effect(
    "holds the writer lock across restart and requires observe_jobs confirmation before granting bind",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir, secretsDir, placeholder } = yield* setupRemoteFixture();
        const runner = makeMockRunner("wc_job_restart_1", "running");
        const options = makeFileBackedRemoteRoutesOptions({
          stateDir,
          secretsDir,
          transport: runner.transport,
          connectOptions: { stopTimeoutMs: 1_500 },
        });

        const thread1 = ThreadId.make("thread-restart-1");
        const thread2 = ThreadId.make("thread-restart-2");
        const run1 = RunId.make("run-restart-1");
        const run2 = RunId.make("run-restart-2");

        const routesBeforeRestart = new RemoteRoutes(options);
        const proxy1 = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport, {
            stopTimeoutMs: 1_500,
          }),
        );
        routesBeforeRestart.bind(thread1, REMOTE_BINDING, proxy1, run1, {
          projectId: PROJECT_ID,
          cwd: placeholder,
        });
        yield* Effect.promise(() =>
          proxy1.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep 60" } },
          }),
        );

        const stateFile = path.join(stateDir, remoteWorkspaceStateFile);
        const persistedRaw = yield* fs.readFileString(stateFile);
        expect(persistedRaw).toContain("wc_job_restart_1");
        expect(persistedRaw).toContain(run1);

        // Simulate workbench restart with a brand new RemoteRoutes instance reading the same stateDir.
        const routesAfterRestart = new RemoteRoutes(options);
        expect(routesAfterRestart.isKnownRemote(thread1)).toBe(true);
        expect(routesAfterRestart.hasPendingStop(thread1)).toBe(true);
        expect(routesAfterRestart.needsReconcile(thread1)).toBe(true);
        expect(routesAfterRestart.getStopTargetOwnerRunId(thread1)).toBe(run1);

        const proxy2 = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport, {
            stopTimeoutMs: 1_500,
          }),
        );

        // Before observe_jobs confirms terminal, neither another thread nor the same thread can bind.
        expect(() => routesAfterRestart.bind(thread2, REMOTE_BINDING, proxy2, run2)).toThrow(
          /Remote workspace busy: unsettled remote work/,
        );
        expect(() => routesAfterRestart.bind(thread1, REMOTE_BINDING, proxy2, run2)).toThrow(
          /Remote workspace busy: unsettled remote work/,
        );

        // Startup reconciliation asks observe_jobs and keeps the lock while the job is still running.
        const startupSummary = yield* Effect.promise(() => routesAfterRestart.reconcilePersisted());
        const inspectDetail = yield* Effect.promise(() =>
          routesAfterRestart.reconcileProject(REMOTE_BINDING.remoteProject),
        );
        expect(startupSummary).toEqual({ reconciled: 1, confirmed: 0, unconfirmed: 1 });
        expect(inspectDetail.detail).toContain("wc_job_restart_1");
        expect(runner.observedJobIds).toContain("wc_job_restart_1");

        // prepareStop after restart asks the runner rather than returning confirmed=true blindly.
        const unconfirmedStop = yield* Effect.promise(() =>
          routesAfterRestart.prepareStop(thread1),
        );
        expect(unconfirmedStop.attempted).toBe(true);
        expect(unconfirmedStop.confirmed).toBe(false);
        expect(runner.stoppedJobIds).toContain("wc_job_restart_1");
        expect(() => routesAfterRestart.bind(thread2, REMOTE_BINDING, proxy2, run2)).toThrow(
          /Remote workspace busy: unsettled remote work/,
        );

        // Once observe_jobs confirms a terminal state, reconciliation clears the lock and state file.
        runner.jobState = "completed";
        const confirmed = yield* Effect.promise(() =>
          routesAfterRestart.reconcileProject(REMOTE_BINDING.remoteProject),
        );
        expect(confirmed.confirmed).toBe(true);
        expect(confirmed.stoppedJobIds).toContain("wc_job_restart_1");
        expect(routesAfterRestart.hasPendingStop(thread1)).toBe(false);
        expect(yield* fs.exists(stateFile)).toBe(false);

        // Now another thread can acquire the writer lock cleanly.
        const release2 = routesAfterRestart.bind(thread2, REMOTE_BINDING, proxy2, run2, {
          projectId: PROJECT_ID,
          cwd: placeholder,
        });
        expect(routesAfterRestart.hasActiveRoute(thread2)).toBe(true);
        release2();
        proxy1.close();
      }),
  );

  it.effect(
    "fails the next turn start bind with a visible reason until observe_jobs confirms terminal",
    () =>
      Effect.gen(function* () {
        const { stateDir, secretsDir, placeholder, configLayer } = yield* setupRemoteFixture();
        const runner = makeMockRunner("wc_job_turn_1", "running");
        const options = makeFileBackedRemoteRoutesOptions({
          stateDir,
          secretsDir,
          transport: runner.transport,
          connectOptions: { stopTimeoutMs: 1_500 },
        });

        const thread1 = ThreadId.make("thread-turn-1");
        const thread2 = ThreadId.make("thread-turn-2");
        const run1 = RunId.make("run-turn-1");
        const run2 = RunId.make("run-turn-2");
        const run3 = RunId.make("run-turn-3");

        const routesBeforeRestart = new RemoteRoutes(options);
        const proxy1 = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport, {
            stopTimeoutMs: 1_500,
          }),
        );
        routesBeforeRestart.bind(thread1, REMOTE_BINDING, proxy1, run1, {
          projectId: PROJECT_ID,
          cwd: placeholder,
        });
        yield* Effect.promise(() =>
          proxy1.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep 60" } },
          }),
        );
        proxy1.close();

        // Simulate restart with fresh RemoteRoutes loaded from disk.
        const routesAfterRestart = new RemoteRoutes(options);

        vi.stubGlobal("fetch", runner.transport);
        try {
          const now = DateTime.makeUnsafe("2026-12-16T22:00:00.000Z");
          const sessionId = ProviderSessionId.make("session-turn-2");
          const providerThreadId = ProviderThreadId.make("provider-thread-2");
          const providerInstanceId = ProviderInstanceId.make("codex-default");
          const failures = new Map<RunId, OrchestrationV2TurnItem>();
          let openCalls = 0;
          let routeActiveDuringOpen = false;

          const makeProjection = (runId: RunId): OrchestrationV2ThreadProjection => {
            const attemptId = RunAttemptId.make(`attempt-${runId}`);
            const rootNodeId = NodeId.make(`node-${runId}`);
            const messageId = MessageId.make(`msg-${runId}`);
            const checkpointScopeId = CheckpointScopeId.make(`scope-${runId}`);
            const driver = ProviderDriverKind.make("codex");
            return {
              thread: {
                id: thread2,
                projectId: PROJECT_ID,
                title: "Second writer thread",
                providerInstanceId,
                modelSelection: {
                  instanceId: providerInstanceId,
                  model: "gpt-5.3-codex",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThreadId,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: thread2,
                },
                forkedFrom: null,
                delegatedFrom: null,
                createdAt: now,
                updatedAt: now,
              } as unknown as OrchestrationV2ThreadProjection["thread"],
              runs: [
                {
                  id: runId,
                  threadId: thread2,
                  ordinal: 1,
                  status: "starting",
                  userMessageId: messageId,
                  providerInstanceId,
                  providerThreadId,
                  activeAttemptId: attemptId,
                  rootNodeId,
                  modelSelection: {
                    instanceId: providerInstanceId,
                    model: "gpt-5.3-codex",
                  },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  checkpointId: null,
                  createdAt: now,
                  startedAt: null,
                  completedAt: null,
                } as unknown as OrchestrationV2ThreadProjection["runs"][number],
              ],
              attempts: [
                {
                  id: attemptId,
                  runId,
                  threadId: thread2,
                  attemptOrdinal: 1,
                  reason: "initial",
                  status: "starting",
                  providerThreadId,
                  providerTurnId: null,
                  createdAt: now,
                  startedAt: null,
                  completedAt: null,
                } as unknown as OrchestrationV2ThreadProjection["attempts"][number],
              ],
              nodes: [
                {
                  id: rootNodeId,
                  runId,
                  threadId: thread2,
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
                } as unknown as OrchestrationV2ThreadProjection["nodes"][number],
              ],
              messages: [
                {
                  id: messageId,
                  threadId: thread2,
                  role: "user",
                  text: "hello",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "user",
                  createdAt: now,
                } as unknown as OrchestrationV2ThreadProjection["messages"][number],
              ],
              providerThreads: [
                {
                  id: providerThreadId,
                  driver,
                  providerInstanceId,
                  providerSessionId: sessionId,
                  appThreadId: thread2,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-turn-2", strength: "strong" },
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
                } as unknown as OrchestrationV2ThreadProjection["providerThreads"][number],
              ],
              providerSessions: [],
              providerTurns: [],
              checkpointScopes: [
                {
                  id: checkpointScopeId,
                  threadId: thread2,
                  name: "root",
                  cwd: placeholder,
                  createdAt: now,
                },
              ],
              checkpoints: [],
              contextHandoffs: [],
              contextTransfers: [],
              turnItems: [],
              runtimeRequests: [],
              subagents: [],
            } as unknown as OrchestrationV2ThreadProjection;
          };

          let activeRunId: RunId = run2;
          let currentStatus: "starting" | "running" = "starting";
          const startLayer = ProviderTurnStart.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                configLayer,
                ServerSettings.layerTest(),
                IdAllocator.layer,
                Layer.mock(GitWorkflow.GitWorkflowService)({}),
                Layer.mock(ProviderUsageAnalytics.ProviderTurnAnalytics)({
                  runStarted: () => Effect.void,
                  runSettled: () => Effect.void,
                }),
                Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
                Layer.mock(EventSink.EventSinkV2)({
                  write: () => Effect.succeed({ storedEvents: [] } as never),
                  writeWithEffects: () =>
                    Effect.succeed({ storedEvents: [], storedEffects: [] } as never),
                  writeIfRunCurrent: (input) =>
                    Effect.sync(() => {
                      if (input.expectedStatus === "starting") currentStatus = "running";
                      for (const event of input.events) {
                        if (event.type === "turn-item.updated" && event.payload.type === "error") {
                          failures.set(activeRunId, event.payload);
                        }
                      }
                      return { written: true, storedEvents: [] } as never;
                    }),
                }),
                Layer.mock(ProjectService.ProjectService)({
                  getById: () =>
                    Effect.succeedSome({
                      id: PROJECT_ID,
                      workspaceRoot: placeholder,
                    } as never),
                }),
                Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
                Layer.mock(ProviderAuthService.ProviderAuthService)({}),
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getThreadProjection: () => Effect.succeed(makeProjection(activeRunId)),
                  getTurnStartContext: () =>
                    Effect.succeed({
                      ...makeProjection(activeRunId),
                      hasConversation: false,
                    } as never),
                  getInheritedBackgroundTurnItems: () => Effect.succeed([]),
                  getRun: () =>
                    Effect.succeed({
                      ...makeProjection(activeRunId).runs[0]!,
                      status: currentStatus,
                    }),
                  getThreadRecords: () => Effect.succeed(makeProjection(activeRunId) as never),
                  findThread: () => Effect.succeed(null),
                  getTurnItem: () => Effect.succeed(null),
                  getTurnStartHistory: () => Effect.succeed([]),
                  getForkSourceRunIds: () => Effect.succeed([]),
                  hasUnpairedRunInterruptRequest: () => Effect.succeed(false),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  remoteRoutes: routesAfterRestart,
                  remoteSupported: () => Effect.succeed(true),
                  isLive: () => Effect.succeed(false),
                  open: () =>
                    Effect.sync(() => {
                      openCalls += 1;
                      routeActiveDuringOpen = routesAfterRestart.hasActiveRoute(thread2);
                      const providerThread = makeProjection(activeRunId).providerThreads[0]!;
                      return {
                        id: sessionId,
                        driver: ProviderDriverKind.make("codex"),
                        providerInstanceId,
                        providerSession: {
                          id: sessionId,
                          driver: ProviderDriverKind.make("codex"),
                          providerInstanceId,
                          status: "ready",
                          cwd: placeholder,
                          model: "gpt-5.3-codex",
                          capabilities: CodexProviderCapabilitiesV2,
                          createdAt: now,
                          updatedAt: now,
                          lastError: null,
                        },
                        events: Stream.empty,
                        subscribeEvents: Effect.succeed({
                          events: Stream.empty,
                          close: Effect.void,
                        }),
                        ensureThread: () => Effect.succeed(providerThread),
                        resumeThread: () => Effect.succeed(providerThread),
                        forkThread: () => Effect.succeed(providerThread),
                        rollbackThread: () => Effect.die("unexpected rollback"),
                        startTurn: () =>
                          Effect.succeed({
                            providerTurnId: "pt-1" as never,
                            nativeTurnRef: null,
                            providerThread,
                          } as never),
                        steerTurn: () => Effect.void,
                        interruptTurn: () => Effect.void,
                        respondToRuntimeRequest: () => Effect.void,
                        readThreadSnapshot: () => Effect.die("unexpected readThreadSnapshot"),
                      } as never;
                    }),
                }),
                Layer.mock(RunExecutionService.RunExecutionServiceV2)({
                  startRootRun: () => Effect.void,
                }),
                Layer.mock(RuntimePolicy.RuntimePolicyV2)({
                  resolve: () =>
                    Effect.succeed({
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      cwd: placeholder,
                    }),
                }),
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

            // Attempt 1: job is still running -> start fails with visible reason and does not bind.
            activeRunId = run2;
            currentStatus = "starting";
            yield* turnStart.start({ threadId: thread2, runId: run2 });
            expect(openCalls).toBe(0);
            expect(routesAfterRestart.hasActiveRoute(thread2)).toBe(false);
            const failure = failures.get(run2);
            expect(failure).toMatchObject({
              title: "Provider turn recovery failed",
              status: "failed",
              failure: {
                message: expect.stringContaining("wc_job_turn_1"),
              },
            });

            // Attempt 2: observe_jobs confirms terminal -> lock clears and turn binds/opens cleanly.
            runner.jobState = "completed";
            activeRunId = run3;
            currentStatus = "starting";
            yield* turnStart.start({ threadId: thread2, runId: run3 });
            expect(openCalls).toBe(1);
            expect(routeActiveDuringOpen).toBe(true);
            expect(routesAfterRestart.hasPendingStop(thread1)).toBe(false);
          }).pipe(Effect.provide(startLayer));
        } finally {
          vi.unstubAllGlobals();
        }
      }),
  );

  it.effect(
    "replays a pending remote-workspace.stop effect on startup recovery instead of cancelling it",
    () =>
      Effect.gen(function* () {
        const { stateDir, secretsDir, placeholder } = yield* setupRemoteFixture();
        const runner = makeMockRunner("wc_job_stop_replay_1", "running");
        const options = makeFileBackedRemoteRoutesOptions({
          stateDir,
          secretsDir,
          transport: runner.transport,
          connectOptions: { stopTimeoutMs: 1_500 },
        });

        const thread1 = ThreadId.make("thread-stop-replay-1");
        const thread2 = ThreadId.make("thread-stop-replay-2");
        const run1 = RunId.make("run-stop-replay-1");
        const run2 = RunId.make("run-stop-replay-2");
        const stopCommandId = CommandId.make("cmd:stop:replay:1");
        const stopEffectId = `effect:${stopCommandId}:remote-workspace.stop`;

        // Persist an active remote job before restart.
        const routesBeforeRestart = new RemoteRoutes(options);
        const proxy1 = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport, {
            stopTimeoutMs: 1_500,
          }),
        );
        routesBeforeRestart.bind(thread1, REMOTE_BINDING, proxy1, run1, {
          projectId: PROJECT_ID,
          cwd: placeholder,
        });
        yield* Effect.promise(() =>
          proxy1.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep 60" } },
          }),
        );
        proxy1.close();

        // Simulate restart with fresh RemoteRoutes and real SQLite EffectOutbox.
        const routesAfterRestart = new RemoteRoutes(options);
        const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
        const recoveryLayer = Layer.mergeAll(
          outboxLayer,
          ProviderRuntimeRecovery.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                outboxLayer,
                ServerSettings.layerTest(),
                IdAllocator.layer,
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getRecoveryThreadIds: () => Effect.succeed([]),
                }),
                Layer.mock(EventSink.EventSinkV2)({}),
                Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
                  runRecoveryOnce: Effect.succeed(false),
                }),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  remoteRoutes: routesAfterRestart,
                }),
              ),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

          // Enqueue and claim a remote-workspace.stop effect to simulate in-flight Stop before crash.
          yield* outbox.enqueue([
            {
              id: stopEffectId,
              commandId: stopCommandId,
              threadId: thread1,
              request: {
                type: "remote-workspace.stop",
                targetRunId: run1,
                routeOwnerRunId: run1,
                warnRunId: run1,
              },
            },
          ]);
          const claimedBeforeCrash = yield* outbox.claimNext({ workerId: "crashed-worker" });
          expect(Option.isSome(claimedBeforeCrash)).toBe(true);

          // Startup recovery runs: must requeue remote-workspace.stop (not cancel) and reconcile runner.
          const summary = yield* recovery.recover;
          expect(summary.requeuedEffects).toBe(1);
          expect(summary.retiredEffects).toBe(0);
          expect(runner.observedJobIds).toContain("wc_job_stop_replay_1");

          const recoveredEffect = Option.getOrUndefined(yield* outbox.get(stopEffectId));
          expect(recoveredEffect?.status).toBe("pending");
          expect(routesAfterRestart.hasPendingStop(thread1)).toBe(true);

          // Now replay the recovered remote-workspace.stop effect with runner confirming stop.
          runner.stopTransitionsToStopped = true;
          const replayed = yield* outbox.claimNext({ workerId: "recovered-worker" });
          expect(Option.isSome(replayed)).toBe(true);
          if (Option.isSome(replayed) && replayed.value.request.type === "remote-workspace.stop") {
            yield* ProviderTurnControlService.executeCommittedRemoteWorkspaceStop({
              remoteRoutes: routesAfterRestart,
              projections: {
                getThreadRecords: () => Effect.succeed({ runs: [], turnItems: [] }),
              } as unknown as ProjectionStore.ProjectionStoreV2["Service"],
              eventSink: {} as EventSink.EventSinkV2["Service"],
              threadId: replayed.value.threadId,
              targetRunId: replayed.value.request.targetRunId,
              routeOwnerRunId: replayed.value.request.routeOwnerRunId,
              warnRunId: replayed.value.request.warnRunId,
            });
            yield* outbox.succeed({
              effectId: replayed.value.id,
              workerId: "recovered-worker",
            });
          }

          expect(runner.stoppedJobIds).toContain("wc_job_stop_replay_1");
          expect(routesAfterRestart.hasPendingStop(thread1)).toBe(false);
          expect(Option.getOrUndefined(yield* outbox.get(stopEffectId))?.status).toBe("succeeded");

          // Another thread can now bind the writer lock cleanly.
          const proxy2 = yield* Effect.promise(() =>
            connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport),
          );
          const release2 = routesAfterRestart.bind(thread2, REMOTE_BINDING, proxy2, run2, {
            projectId: PROJECT_ID,
            cwd: placeholder,
          });
          expect(routesAfterRestart.hasActiveRoute(thread2)).toBe(true);
          release2();
        }).pipe(Effect.provide(recoveryLayer));
      }),
  );

  it.effect(
    "clears persisted state on clean release, fails closed on corrupted state, and hides state file from internal paths",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir, secretsDir, placeholder, configLayer } = yield* setupRemoteFixture();
        const runner = makeMockRunner("wc_job_clean_1", "completed");
        const options = makeFileBackedRemoteRoutesOptions({
          stateDir,
          secretsDir,
          transport: runner.transport,
        });
        const stateFile = path.join(stateDir, remoteWorkspaceStateFile);

        // Clean execute settles and leaves no persisted unsettled file after release.
        const routesClean = new RemoteRoutes(options);
        const proxyClean = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport),
        );
        const releaseClean = routesClean.bind(
          ThreadId.make("thread-clean"),
          REMOTE_BINDING,
          proxyClean,
          RunId.make("run-clean"),
          { projectId: PROJECT_ID, cwd: placeholder },
        );
        yield* Effect.promise(() =>
          proxyClean.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "echo done" } },
          }),
        );
        releaseClean();
        expect(yield* fs.exists(stateFile)).toBe(false);

        // Corrupted persisted state file fails closed for write binds.
        yield* fs.writeFileString(stateFile, "{corrupted-json");
        const routesCorrupt = new RemoteRoutes(options);
        const proxy2 = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport),
        );
        expect(() =>
          routesCorrupt.bind(ThreadId.make("thread-corrupt"), REMOTE_BINDING, proxy2),
        ).toThrow(/persisted remote workspace state is unreadable/);
        proxy2.close();

        // State file and temp files are protected as server-internal paths.
        const isInternal = yield* makeIsServerInternalPath.pipe(Effect.provide(configLayer));
        expect(yield* isInternal(stateFile)).toBe(true);
        expect(yield* isInternal(`${stateFile}.123.1.tmp`)).toBe(true);
      }),
  );

  it.effect(
    "persists the transition from in-flight execute to tracked job atomically without an empty intermediate snapshot",
    () =>
      Effect.gen(function* () {
        const { stateDir, secretsDir, placeholder } = yield* setupRemoteFixture();
        const runner = makeMockRunner("wc_job_atomic_1", "running");
        const baseOptions = makeFileBackedRemoteRoutesOptions({
          stateDir,
          secretsDir,
          transport: runner.transport,
        });
        const savedSnapshots: Array<ReadonlyArray<PersistedUnsettledRemoteWorkspace>> = [];
        let snapshotsAtDispatch = -1;
        runner.onToolCall = (name) => {
          if (name === "run_shell") {
            snapshotsAtDispatch = savedSnapshots.length;
          }
        };

        const routes = new RemoteRoutes({
          ...baseOptions,
          persistence: {
            load: () => baseOptions.persistence!.load(),
            save: (entries) => {
              savedSnapshots.push(entries.map((entry) => ({ ...entry })));
              baseOptions.persistence!.save(entries);
            },
          },
        });
        const thread1 = ThreadId.make("thread-atomic-1");
        const run1 = RunId.make("run-atomic-1");
        const proxy = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport),
        );
        routes.bind(thread1, REMOTE_BINDING, proxy, run1, {
          projectId: PROJECT_ID,
          cwd: placeholder,
        });

        yield* Effect.promise(() =>
          proxy.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep 60" } },
          }),
        );

        // Reservation was saved before dispatching run_shell, and transition to wc_job_atomic_1 had no empty snapshot.
        expect(snapshotsAtDispatch).toBe(1);
        expect(savedSnapshots.length).toBe(2);
        expect(savedSnapshots.every((snapshot) => snapshot.length === 1)).toBe(true);
        expect(savedSnapshots[0]![0]).toMatchObject({
          threadId: thread1,
          ownerRunId: run1,
          uncertainExecute: true,
          activeJobIds: [],
        });
        expect(savedSnapshots[1]![0]).toMatchObject({
          threadId: thread1,
          ownerRunId: run1,
          uncertainExecute: false,
          activeJobIds: ["wc_job_atomic_1"],
        });
        proxy.close();
      }),
  );

  it.effect("refuses to dispatch remote writes when durable reservation persistence fails", () =>
    Effect.gen(function* () {
      const { placeholder } = yield* setupRemoteFixture();
      const runner = makeMockRunner("wc_job_nondurable_1", "running");
      const routes = new RemoteRoutes({
        persistence: {
          load: () => [],
          save: () => {
            throw new Error("ENOSPC: no space left on device");
          },
        },
      });
      const thread1 = ThreadId.make("thread-nondurable-1");
      const run1 = RunId.make("run-nondurable-1");
      const proxy = yield* Effect.promise(() =>
        connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport),
      );
      const release = routes.bind(thread1, REMOTE_BINDING, proxy, run1, {
        projectId: PROJECT_ID,
        cwd: placeholder,
      });

      runner.dispatchedTools.length = 0;

      yield* Effect.promise(() =>
        expect(
          proxy.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep 60" } },
          }),
        ).rejects.toThrow(/durable workspace lock state could not be persisted/),
      );

      yield* Effect.promise(() =>
        expect(
          proxy.handle({
            method: "tools/call",
            params: {
              name: "write_project_file",
              arguments: { path: "note.txt", content: "hello" },
            },
          }),
        ).rejects.toThrow(/durable workspace lock state could not be persisted/),
      );

      // Neither execute nor file mutation reached the remote runner, and no phantom slot remains.
      expect(runner.dispatchedTools).toEqual([]);
      expect(routes.hasPendingStop(thread1)).toBe(false);
      release();
    }),
  );

  it.effect(
    "keeps known persisted job IDs locked when observe_jobs transiently fails or is unavailable even if list_jobs(running) is empty",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir, secretsDir, placeholder } = yield* setupRemoteFixture();
        const runner = makeMockRunner("wc_job_queued_1", "running");
        const options = makeFileBackedRemoteRoutesOptions({
          stateDir,
          secretsDir,
          transport: runner.transport,
          connectOptions: { stopTimeoutMs: 1_500 },
        });
        const stateFile = path.join(stateDir, remoteWorkspaceStateFile);

        const thread1 = ThreadId.make("thread-transient-1");
        const thread2 = ThreadId.make("thread-transient-2");
        const run1 = RunId.make("run-transient-1");
        const run2 = RunId.make("run-transient-2");

        const routesBeforeRestart = new RemoteRoutes(options);
        const proxy1 = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport),
        );
        routesBeforeRestart.bind(thread1, REMOTE_BINDING, proxy1, run1, {
          projectId: PROJECT_ID,
          cwd: placeholder,
        });
        yield* Effect.promise(() =>
          proxy1.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep 60" } },
          }),
        );
        proxy1.close();

        // Simulate restart where the job is queued (absent from running-only list_jobs) and observe_jobs transiently fails.
        const routesAfterRestart = new RemoteRoutes(options);
        runner.listJobsEmpty = true;
        runner.observeMode = "http_503";

        const proxy2 = yield* Effect.promise(() =>
          connectWorkspace(REMOTE_BINDING, "test-remote-token-value", runner.transport),
        );

        const http503Result = yield* Effect.promise(() =>
          routesAfterRestart.reconcileProject(REMOTE_BINDING.remoteProject),
        );
        expect(http503Result.confirmed).toBe(false);
        expect(routesAfterRestart.hasPendingStop(thread1)).toBe(true);
        expect(yield* fs.exists(stateFile)).toBe(true);
        expect(() => routesAfterRestart.bind(thread2, REMOTE_BINDING, proxy2, run2)).toThrow(
          /Remote workspace busy: unsettled remote work/,
        );

        // Pure transient observe_jobs error envelope + empty running list must also keep the lock.
        runner.observeMode = "transient_envelope";
        const transientEnvResult = yield* Effect.promise(() =>
          routesAfterRestart.reconcileProject(REMOTE_BINDING.remoteProject),
        );
        expect(transientEnvResult.confirmed).toBe(false);
        expect(routesAfterRestart.hasPendingStop(thread1)).toBe(true);
        expect(() => routesAfterRestart.bind(thread2, REMOTE_BINDING, proxy2, run2)).toThrow(
          /Remote workspace busy: unsettled remote work/,
        );

        // Missing observe_jobs + empty running list must also keep the lock.
        runner.exposeObserveJobs = false;
        const missingObserveResult = yield* Effect.promise(() =>
          routesAfterRestart.reconcileProject(REMOTE_BINDING.remoteProject),
        );
        expect(missingObserveResult.confirmed).toBe(false);
        expect(missingObserveResult.detail).toContain("observe_jobs is unavailable");
        expect(routesAfterRestart.hasPendingStop(thread1)).toBe(true);
        expect(() => routesAfterRestart.bind(thread2, REMOTE_BINDING, proxy2, run2)).toThrow(
          /Remote workspace busy: unsettled remote work/,
        );

        // Only explicit terminal confirmation from observe_jobs releases the writer lock.
        runner.exposeObserveJobs = true;
        runner.observeMode = "normal";
        runner.jobState = "completed";
        const confirmed = yield* Effect.promise(() =>
          routesAfterRestart.reconcileProject(REMOTE_BINDING.remoteProject),
        );
        expect(confirmed.confirmed).toBe(true);
        expect(routesAfterRestart.hasPendingStop(thread1)).toBe(false);
        expect(yield* fs.exists(stateFile)).toBe(false);

        const release2 = routesAfterRestart.bind(thread2, REMOTE_BINDING, proxy2, run2, {
          projectId: PROJECT_ID,
          cwd: placeholder,
        });
        expect(routesAfterRestart.hasActiveRoute(thread2)).toBe(true);
        release2();
      }),
  );
});
