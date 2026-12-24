import {
  CommandId,
  CheckpointScopeId,
  MessageId,
  type ModelSelection,
  NodeId,
  NonNegativeInt,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { it as effectIt } from "@effect/vitest";
import { expect, it, vi } from "vite-plus/test";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CheckpointService from "../orchestration-v2/CheckpointService.ts";
import * as CommandPolicy from "../orchestration-v2/CommandPolicy.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ContextHandoffService from "../orchestration-v2/ContextHandoffService.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderSwitchService from "../orchestration-v2/ProviderSwitchService.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadForkService from "../orchestration-v2/ThreadForkService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { prepareRemoteStopEffect, RemoteRoutes, type RemoteBinding } from "./RemoteBinding.ts";
import { connectWorkspace } from "./RemotePolicy.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";

const binding: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18480/mcp",
  remoteProject: "agent:seattle:renewal-radar",
  runnerId: "seattle",
  access: "write",
};

const ALL_TOOLS = [
  {
    name: "search_project_texts",
    inputSchema: { type: "object", properties: { project: { type: "string" } } },
  },
  {
    name: "run_shell",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string" }, command: { type: "string" } },
    },
  },
  {
    name: "stop_job",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string" }, job_id: { type: "string" } },
    },
  },
  {
    name: "observe_jobs",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        items: { type: "array" },
        wait_secs: { type: "integer" },
        wake_on: { type: "string" },
      },
    },
  },
  {
    name: "call_runtime_tool",
    inputSchema: {
      type: "object",
      properties: { tool: { type: "string" }, arguments: { type: "object" } },
    },
  },
];

it("stops tracked active jobs via stop_job + observe_jobs and holds writer lock until confirmed", async () => {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  let releaseObserve!: () => void;
  const observeBarrier = new Promise<void>((resolve) => {
    releaseObserve = resolve;
  });

  const proxy = await connectWorkspace(binding, "tok", async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (req.method === "initialize") {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        },
        { headers: { "mcp-session-id": "s1" } },
      );
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list")
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
    const toolName = req.params?.name ?? "";
    const toolArgs = req.params?.arguments ?? {};
    calls.push({ name: toolName, arguments: toolArgs });
    if (toolName === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [
            {
              type: "text",
              text: 'pending\nnext: observe_jobs items=[{"after_observation_token":"tok1","job_id":"wc_job_run1"}] wait_secs=55',
            },
          ],
          isError: false,
        },
      });
    }
    if (toolName === "call_runtime_tool" && toolArgs.tool === "list_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [
            {
              type: "text",
              text: "wc_job_run1 | running | sleep 20\nproject: agent:seattle:renewal-radar",
            },
          ],
        },
      });
    }
    if (toolName === "stop_job") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [
            { type: "text", text: `job_id: ${String(toolArgs.job_id)}\nstop_effect: requested` },
          ],
        },
      });
    }
    if (toolName === "observe_jobs") {
      await observeBarrier;
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [
            {
              type: "text",
              text: "stopped; exit_code: -1\njob_id: wc_job_run1\ncommand_execution_state: completed\nerror: job stopped by request\n",
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: "==> query 0\n" }] },
    });
  });

  const routes = new RemoteRoutes();
  const threadA = ThreadId.make("thread-a");
  const threadB = ThreadId.make("thread-b");
  const release = routes.bind(threadA, binding, proxy);

  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 20" } },
  });

  // Trigger stop before release, then simulate turn cleanup releasing route while observe_jobs is still awaiting.
  const stopPromise = routes.prepareStop(threadA);
  await Promise.resolve();
  release();

  // Writer lock stays held until observe_jobs resolves.
  expect(() => routes.bind(threadB, binding, proxy)).toThrow(/busy/i);

  releaseObserve();
  const stopResult = await stopPromise;
  expect(stopResult).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_run1"],
  });

  // Writer lock is now released.
  const releaseB = routes.bind(threadB, binding, proxy);
  releaseB();

  expect(calls.some((c) => c.name === "stop_job" && c.arguments.job_id === "wc_job_run1")).toBe(
    true,
  );
  expect(calls.some((c) => c.name === "observe_jobs")).toBe(true);
});

it("discovers in-flight run_shell jobs via list_jobs when Stop aborts the synchronous call", async () => {
  let rejectInFlight!: (err: unknown) => void;
  const stoppedJobs: string[] = [];
  let virtualNow = 10_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    const proxy = await connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": "s2" } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        const name = req.params?.name ?? "";
        const args = req.params?.arguments ?? {};
        if (name === "run_shell") {
          return await new Promise<Response>((_resolve, reject) => {
            rejectInFlight = reject;
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        }
        if (name === "call_runtime_tool" && args.tool === "list_jobs") {
          const text =
            stoppedJobs.length === 0 ? "wc_job_midflight | running | sleep 25" : "No jobs.\n";
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text }] },
          });
        }
        if (name === "stop_job") {
          stoppedJobs.push(String(args.job_id));
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                { type: "text", text: `job_id: ${String(args.job_id)}\nstop_effect: requested` },
              ],
            },
          });
        }
        if (name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: "stopped; exit_code: -1\njob_id: wc_job_midflight\ncommand_execution_state: completed\n",
                },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
    );

    const routes = new RemoteRoutes();
    const threadId = ThreadId.make("thread-midflight");
    const release = routes.bind(threadId, binding, proxy);

    const pendingRunShell = proxy
      .handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "sleep 25" } },
      })
      .catch((err) => err as Error);
    await Promise.resolve();
    await Promise.resolve();

    const stopResult = await routes.prepareStop(threadId);
    release();
    await pendingRunShell.catch(() => rejectInFlight?.(new Error("done")));

    expect(stopResult.attempted).toBe(true);
    expect(stopResult.confirmed).toBe(false);
    expect(stopResult.stoppedJobIds).toEqual(["wc_job_midflight"]);

    virtualNow += 2_500;
    expect(await routes.prepareStop(threadId)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
  } finally {
    nowSpy.mockRestore();
  }
});

effectIt.effect(
  "emits redacted warning item, holds writer lease while stop is unconfirmed, and self-heals on retry",
  () =>
    Effect.gen(function* () {
      let jobStopped = false;
      const proxy = yield* Effect.promise(() =>
        connectWorkspace(
          binding,
          "tok",
          async (_url, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method: string;
              params?: { name?: string; arguments?: Record<string, unknown> };
            };
            if (req.method === "initialize") {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                },
                { headers: { "mcp-session-id": "s3" } },
              );
            }
            if (req.method === "notifications/initialized")
              return new Response(null, { status: 202 });
            if (req.method === "tools/list")
              return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
            const name = req.params?.name ?? "";
            const args = req.params?.arguments ?? {};
            if (name === "run_shell") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: "pending\njob_id: wc_job_stubborn\ncommand_execution_state: running",
                    },
                  ],
                },
              });
            }
            if (name === "stop_job") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: "stop_effect: requested" }] },
              });
            }
            if (name === "observe_jobs") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: jobStopped
                        ? "stopped; exit_code: -1\njob_id: wc_job_stubborn\ncommand_execution_state: completed\n"
                        : "running\njob_id: wc_job_stubborn\ncommand_execution_state: running\n",
                    },
                  ],
                },
              });
            }
            if (name === "call_runtime_tool" && args.tool === "list_jobs") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: jobStopped ? "No jobs.\n" : "wc_job_stubborn | running | yes",
                    },
                  ],
                },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: "==> query 0\n" }] },
            });
          },
          { stopTimeoutMs: 1_000 },
        ),
      );

      const routes = new RemoteRoutes();
      const threadId = ThreadId.make("thread-stubborn");
      const runId = RunId.make("run:stubborn");
      const attemptId = RunAttemptId.make("attempt:stubborn");
      const providerThreadId = ProviderThreadId.make("pt:stubborn");
      const providerTurnId = ProviderTurnId.make("turn:stubborn");
      const providerSessionId = ProviderSessionId.make("ps:stubborn");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const now = DateTime.makeUnsafe("2026-12-15T20:00:00Z");

      const release = routes.bind(threadId, binding, proxy);
      yield* Effect.promise(() =>
        proxy.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "sleep 999" } },
        }),
      );

      const writtenEvents: OrchestrationV2DomainEvent[] = [];
      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: providerInstanceId,
        driver: ProviderDriverKind.make("codex"),
        providerSessionId,
        providerSession: {
          id: providerSessionId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          status: "running",
          cwd: "/tmp/.zxcz-remote/p1",
          model: "gpt-5.4",
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.empty,
        ensureThread: () => Effect.die("unused"),
        resumeThread: () => Effect.die("unused"),
        startTurn: () => Effect.die("unused"),
        steerTurn: () => Effect.die("unused"),
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.die("unused"),
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      };

      const controlLayer = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getProviderControlContext: () =>
                Effect.succeed({
                  providerThread: {
                    id: providerThreadId,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    providerInstanceId,
                    providerSessionId,
                    driver: ProviderDriverKind.make("codex"),
                    nativeThreadRef: {
                      driver: ProviderDriverKind.make("codex"),
                      nativeId: "n1",
                      strength: "strong",
                    },
                    nativeConversationHeadRef: null,
                    status: "active" as const,
                    firstRunOrdinal: 1,
                    lastRunOrdinal: 1,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  },
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId,
                    nodeId: NodeId.make("node:stubborn"),
                    runAttemptId: attemptId,
                    nativeTurnRef: {
                      driver: ProviderDriverKind.make("codex"),
                      nativeId: "t1",
                      strength: "strong",
                    },
                    ordinal: 1,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                  attempt: undefined,
                  message: undefined,
                  run: undefined,
                }),
              getThreadRecords: (() =>
                Effect.succeed({
                  thread: {
                    createdBy: "user",
                    creationSource: "web",
                    id: threadId,
                    projectId: ProjectId.make("p1"),
                    title: "t",
                    providerInstanceId,
                    modelSelection: {
                      instanceId: providerInstanceId,
                      model: "gpt-5.4",
                    } satisfies ModelSelection,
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
                    createdAt: now,
                    updatedAt: now,
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    lastVisitedAt: null,
                    deletedAt: null,
                  },
                  runs: [
                    {
                      id: runId,
                      threadId,
                      ordinal: 1,
                      activeAttemptId: attemptId,
                      providerInstanceId,
                      providerThreadId,
                      status: "running",
                      requestedAt: now,
                      startedAt: now,
                      completedAt: null,
                      checkpointId: null,
                      delegatedCompletion: null,
                    },
                  ],
                  turnItems: [],
                })) as never,
            }),
            Layer.mock(EventSink.EventSinkV2)({
              write: ({ events }) => {
                writtenEvents.push(...events);
                return Effect.succeed([]);
              },
              latestSequence: () => Effect.succeed(0),
              stream: () => Stream.empty,
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              remoteRoutes: routes,
              get: () => Effect.succeedSome(runtime),
            }),
            McpAppModelContext.layerEmpty,
          ),
        ),
      );

      const exit = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        return yield* Effect.exit(
          control.interrupt({
            threadId,
            providerSessionId,
            providerThreadId,
            providerTurnId,
          }),
        );
      }).pipe(Effect.provide(controlLayer));

      release();
      expect(Exit.isFailure(exit)).toBe(true);
      expect(writtenEvents).toHaveLength(2);
      const statusEvent = writtenEvents.find(
        (event) => event.type === "thread.remote-stop-updated",
      );
      expect(statusEvent?.type).toBe("thread.remote-stop-updated");
      if (statusEvent?.type === "thread.remote-stop-updated") {
        expect(statusEvent.payload?.state).toBe("remote_state_unknown");
        expect(statusEvent.payload?.needsAttention).toBe(true);
        expect(statusEvent.payload?.writerLockHolderThreadId).toBe(threadId);
      }
      const turnItemEvent = writtenEvents.find((event) => event.type === "turn-item.updated");
      expect(turnItemEvent).toBeDefined();
      expect((turnItemEvent?.payload as { title?: string } | undefined)?.title).toBe(
        "Remote job stop unconfirmed",
      );

      // Writer lock stays held across release() while stop remains unconfirmed.
      expect(routes.hasUnconfirmedStop(threadId)).toBe(true);
      expect(() => routes.bind(ThreadId.make("next-writer"), binding, proxy)).toThrow(/busy/i);

      // Once the remote job finishes and a retry prepareStop confirms, lock is freed.
      jobStopped = true;
      const retry = yield* Effect.promise(() => routes.prepareStop(threadId));
      expect(retry.confirmed).toBe(true);
      expect(routes.hasUnconfirmedStop(threadId)).toBe(false);
      const nextRel = routes.bind(ThreadId.make("next-writer"), binding, proxy);
      nextRel();
    }),
);

it("treats read-only bindings and unbound native threads as immediate 0-RPC no-op stops", async () => {
  let toolCalls = 0;
  const readOnlyProxy = await connectWorkspace(
    { ...binding, access: "read-only" },
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s4" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      toolCalls += 1;
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
  );
  const routes = new RemoteRoutes();
  const nativeThread = ThreadId.make("native");
  expect(await routes.prepareStop(nativeThread)).toEqual({
    attempted: false,
    confirmed: true,
    stoppedJobIds: [],
  });
  const roThread = ThreadId.make("ro");
  const callsBeforeStop = toolCalls;
  const rel = routes.bind(roThread, { ...binding, access: "read-only" }, readOnlyProxy);
  expect(await routes.prepareStop(roThread)).toEqual({
    attempted: false,
    confirmed: true,
    stoppedJobIds: [],
  });
  expect(toolCalls).toBe(callsBeforeStop);
  rel();
});

it("does not let stdout log lines mask command_execution_state running during execute or observe", async () => {
  let completed = false;
  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-log-state" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      const name = req.params?.name ?? "";
      if (name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "pending\njob_id: wc_job_noisy1\ncommand_execution_state: running\n\nFailed to connect, retrying\ncompleted step 1/2",
              },
            ],
          },
        });
      }
      if (name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: completed
                  ? "stopped\njob_id: wc_job_noisy1\ncommand_execution_state: completed\n"
                  : "running\njob_id: wc_job_noisy1\ncommand_execution_state: running\n\nFailed to connect, retrying\n",
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000 },
  );
  const routes = new RemoteRoutes();
  const thread = ThreadId.make("thread-noisy");
  const rel = routes.bind(thread, binding, proxy);
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "long-task" } },
  });
  expect(proxy.hasPendingStopWork?.()).toBe(true);
  const unconfirmed = await routes.prepareStop(thread);
  expect(unconfirmed.confirmed).toBe(false);
  completed = true;
  const confirmed = await routes.prepareStop(thread);
  expect(confirmed.confirmed).toBe(true);
  rel();
});

it("carries pending job state across same-thread turns and refuses premature writer theft", async () => {
  let stopRequested = false;
  const makeProxy = async (sessionId: string) =>
    connectWorkspace(binding, "tok", async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": sessionId } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      const name = req.params?.name ?? "";
      if (name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "pending\njob_id: wc_job_carry1\ncommand_execution_state: running",
              },
            ],
          },
        });
      }
      if (name === "stop_job") {
        stopRequested = true;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: stopRequested
                  ? "stopped\njob_id: wc_job_carry1\ncommand_execution_state: completed\n"
                  : "running\njob_id: wc_job_carry1\ncommand_execution_state: running\n",
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    });

  const routes = new RemoteRoutes();
  const thread1 = ThreadId.make("thread-carry");
  const otherThread = ThreadId.make("thread-other");
  const proxy1 = await makeProxy("s-carry-1");
  const rel1 = routes.bind(thread1, binding, proxy1);
  await proxy1.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "bg-dev" } },
  });
  // Release turn 1 without stopping: writer lock stays held by pending work.
  rel1();
  const proxyOther = await makeProxy("s-other");
  expect(() => routes.bind(otherThread, binding, proxyOther)).toThrow(/busy/i);
  proxyOther.close();

  // Same thread can re-bind a fresh write proxy and inherits wc_job_carry1 tracking + ownership.
  const proxy2 = await makeProxy("s-carry-2");
  const rel2 = routes.bind(thread1, binding, proxy2);
  expect(proxy2.hasPendingStopWork?.()).toBe(true);
  await expect(
    proxy2.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_carry1" }] } },
    }),
  ).resolves.toBeDefined();

  // Simulated abandoned-turn recovery before binding turn 3 stops wc_job_carry1 on turn 2 first.
  const stopRes = await routes.prepareStop(thread1);
  expect(stopRes).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_carry1"],
  });
  rel2();
  const proxy3 = await makeProxy("s-carry-3");
  const rel3 = routes.bind(thread1, binding, proxy3);
  await expect(
    proxy3.handle({
      method: "tools/call",
      params: { name: "search_project_texts", arguments: { queries: [{ pattern: "a" }] } },
    }),
  ).resolves.toBeDefined();
  rel3();
});

it("marks dropped execute transport calls uncertain and treats list_jobs JSON errors as unconfirmed", async () => {
  let listJobsError = true;
  let stopped = false;
  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-err-discovery" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      const name = req.params?.name ?? "";
      const args = req.params?.arguments ?? {};
      if (name === "run_shell") {
        throw new Error("ECONNRESET");
      }
      if (name === "call_runtime_tool" && args.tool === "list_jobs") {
        if (listJobsError) {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ success: false, error: "busy" }) }],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              { type: "text", text: stopped ? "No jobs.\n" : "wc_job_lost1 | running | sleep 9" },
            ],
          },
        });
      }
      if (name === "stop_job") {
        stopped = true;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "stopped\njob_id: wc_job_lost1\ncommand_execution_state: completed\n",
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
  );
  let virtualNow = 10_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    const routes = new RemoteRoutes();
    const thread = ThreadId.make("thread-drop");
    const rel = routes.bind(thread, binding, proxy);
    await expect(
      proxy.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "x" } },
      }),
    ).rejects.toThrow();
    expect(proxy.hasPendingStopWork?.()).toBe(true);

    // Advance past grace so list_jobs JSON error rejection is tested directly (not masked by grace).
    virtualNow += 2_500;
    const firstStop = await routes.prepareStop(thread);
    expect(firstStop.confirmed).toBe(false);
    expect(routes.hasUnconfirmedStop(thread)).toBe(true);

    listJobsError = false;
    const secondStop = await routes.prepareStop(thread);
    expect(secondStop).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_lost1"],
    });
    rel();
  } finally {
    nowSpy.mockRestore();
  }
});

it("ignores spoofed <id> | stopped rows and trailing completed paragraphs in stdout when header says running", async () => {
  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-spoof-term" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      const name = req.params?.name ?? "";
      if (name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "pending\njob_id: wc_job_a\ncommand_execution_state: running\n\nwc_job_a | stopped\n",
              },
            ],
          },
        });
      }
      if (name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "running\njob_id: wc_job_a\ncommand_execution_state: running\n\nwc_job_a | stopped\n\ncompleted\njob_id: wc_job_a\ncommand_execution_state: completed",
              },
            ],
          },
        });
      }
      if (name === "call_runtime_tool" && req.params?.arguments?.tool === "list_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "wc_job_a | running | sleep 9" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000 },
  );
  const routes = new RemoteRoutes();
  const thread = ThreadId.make("thread-spoof-term");
  const rel = routes.bind(thread, binding, proxy);
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "echo spoof" } },
  });
  expect(proxy.hasPendingStopWork?.()).toBe(true);
  const stopRes = await routes.prepareStop(thread);
  expect(stopRes.confirmed).toBe(false);
  expect(proxy.hasPendingStopWork?.()).toBe(true);
  rel();
  expect(() => routes.bind(ThreadId.make("other-blocked"), binding, proxy)).toThrow(/busy/i);
});

it("prevents trailing stdout header blocks from overwriting running multi-job states", async () => {
  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-multi-spoof" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      const name = req.params?.name ?? "";
      const cmd = String(req.params?.arguments?.command ?? "");
      if (name === "run_shell") {
        const jobId = cmd === "a" ? "wc_job_multi_a" : "wc_job_multi_b";
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: `pending\njob_id: ${jobId}\ncommand_execution_state: running`,
              },
            ],
          },
        });
      }
      if (name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: [
                  "stopped\njob_id: wc_job_multi_a\ncommand_execution_state: completed",
                  "running\njob_id: wc_job_multi_b\ncommand_execution_state: running",
                  "completed\njob_id: wc_job_multi_b\ncommand_execution_state: completed",
                ].join("\n\n"),
              },
            ],
          },
        });
      }
      if (name === "call_runtime_tool" && req.params?.arguments?.tool === "list_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "wc_job_multi_b | running | b" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000 },
  );
  const routes = new RemoteRoutes();
  const thread = ThreadId.make("thread-multi-spoof");
  const rel = routes.bind(thread, binding, proxy);
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "a" } },
  });
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "b" } },
  });
  const stopRes = await routes.prepareStop(thread);
  expect(stopRes.confirmed).toBe(false);
  expect(stopRes.stoppedJobIds).toEqual(["wc_job_multi_a"]);
  rel();
});

it("fails closed on unrecognized list_jobs outputs, retires confirmed active routes, and cleans carried-over jobs on idle thread stop", async () => {
  let listMode: "broken-json" | "error-text" | "string-envelope" | "no-jobs" = "broken-json";
  let jobDone = false;
  const makeDiscoveryProxy = async (sessionId: string) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        const name = req.params?.name ?? "";
        const args = req.params?.arguments ?? {};
        if (name === "run_shell") {
          if (args.command === "drop") throw new Error("ECONNRESET");
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: "pending\njob_id: wc_job_idle1\ncommand_execution_state: running",
                },
              ],
            },
          });
        }
        if (name === "call_runtime_tool" && args.tool === "list_jobs") {
          const text =
            listMode === "broken-json"
              ? '{"jobs": '
              : listMode === "error-text"
                ? "error: runner restarting"
                : listMode === "string-envelope"
                  ? JSON.stringify({
                      error: null,
                      success: true,
                      output: jobDone ? "No jobs.\n" : "wc_job_hidden1 | running | sleep 9\n",
                    })
                  : "No jobs.\n";
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text }] },
          });
        }
        if (name === "stop_job") {
          jobDone = true;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        }
        if (name === "observe_jobs") {
          const jobId = String((args.items as Array<{ job_id: string }>)[0]?.job_id ?? "");
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `stopped\njob_id: ${jobId}\ncommand_execution_state: completed\n`,
                },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
    );

  let virtualNow = 10_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    const routes = new RemoteRoutes();
    const tDrop = ThreadId.make("thread-list-fail");
    const pDrop = await makeDiscoveryProxy("s-ldrop");
    const rDrop = routes.bind(tDrop, binding, pDrop);
    await expect(
      pDrop.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "drop" } },
      }),
    ).rejects.toThrow();

    // Advance past grace so unrecognized list_jobs payloads are rejected by parsing, not by grace.
    virtualNow += 2_500;
    for (const mode of ["broken-json", "error-text"] as const) {
      listMode = mode;
      expect((await routes.prepareStop(tDrop)).confirmed).toBe(false);
    }
    listMode = "string-envelope";
    expect(await routes.prepareStop(tDrop)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_hidden1"],
    });
    // Retire lingering active route (e.g. abandoned turn) without calling rDrop() first.
    routes.retireConfirmedRoute(tDrop);
    expect(routes.hasActiveRoute(tDrop)).toBe(false);
    rDrop();

    // Accept webcodex v0.5.1 "No jobs.\n" and clean carried-over job on prepareStop.
    listMode = "no-jobs";
    const pRebind = await makeDiscoveryProxy("s-rebind");
    const rRebind = routes.bind(tDrop, binding, pRebind);
    await expect(
      pRebind.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "bg" } },
      }),
    ).resolves.toBeDefined();
    rRebind();
    expect(routes.hasPendingStop(tDrop)).toBe(true);
    const stopIdle = await routes.prepareStop(tDrop);
    expect(stopIdle).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_idle1"],
    });
    expect(routes.hasPendingStop(tDrop)).toBe(false);
  } finally {
    nowSpy.mockRestore();
  }
});

effectIt.effect("prepareRemoteStopEffect cleans carried-over jobs on idle thread stop", () =>
  Effect.gen(function* () {
    const proxy = yield* Effect.promise(() =>
      connectWorkspace(binding, "tok", async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": "s-effect-idle" } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        const name = req.params?.name ?? "";
        if (name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: "pending\njob_id: wc_job_effect_idle\ncommand_execution_state: running",
                },
              ],
            },
          });
        }
        if (name === "stop_job") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        }
        if (name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: "stopped\njob_id: wc_job_effect_idle\ncommand_execution_state: completed\n",
                },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      }),
    );
    const routes = new RemoteRoutes();
    const thread = ThreadId.make("thread-effect-idle");
    const rel = routes.bind(thread, binding, proxy);
    yield* Effect.promise(() =>
      proxy.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "bg" } },
      }),
    );
    rel();
    expect(routes.hasPendingStop(thread)).toBe(true);
    const stopped = yield* prepareRemoteStopEffect(routes, thread);
    expect(stopped).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_effect_idle"],
    });
    expect(routes.hasPendingStop(thread)).toBe(false);
  }),
);

it("scopes observe_jobs updates to requested IDs and ignores trailing stdout after adjacent multi-job headers", async () => {
  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-adjacent-scope" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      const name = req.params?.name ?? "";
      const args = req.params?.arguments ?? {};
      if (name === "run_shell") {
        const jobId = args.command === "job-a" ? "wc_job_adj_a" : "wc_job_adj_b";
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              { type: "text", text: `pending\njob_id: ${jobId}\ncommand_execution_state: running` },
            ],
          },
        });
      }
      if (name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (name === "observe_jobs") {
        const items = (args.items as Array<{ job_id: string }>) ?? [];
        if (items.length === 1 && items[0]?.job_id === "wc_job_adj_a") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: [
                    "stopped\njob_id: wc_job_adj_a\ncommand_execution_state: completed",
                    "completed\njob_id: wc_job_adj_b\ncommand_execution_state: completed",
                  ].join("\n\n"),
                },
              ],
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
                text: [
                  "stopped",
                  "job_id: wc_job_adj_a",
                  "command_execution_state: completed",
                  "running",
                  "job_id: wc_job_adj_b",
                  "command_execution_state: running",
                  "",
                  "completed",
                  "job_id: wc_job_adj_b",
                  "command_execution_state: completed",
                ].join("\n"),
              },
            ],
          },
        });
      }
      if (name === "call_runtime_tool" && args.tool === "list_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "wc_job_adj_b | running | sleep 5" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000 },
  );

  const routes = new RemoteRoutes();
  const thread = ThreadId.make("thread-adjacent-scope");
  const rel = routes.bind(thread, binding, proxy);
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "job-a" } },
  });
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "job-b" } },
  });

  // Observing only A must not mark B terminal even if stdout contains a completed B block.
  await proxy.handle({
    method: "tools/call",
    params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_adj_a" }] } },
  });
  expect(proxy.hasPendingStopWork?.()).toBe(true);

  // Stop now targets only B, and adjacent stopped-A/running-B before spoofed completed-B keeps B active.
  const stopRes = await routes.prepareStop(thread);
  expect(stopRes.confirmed).toBe(false);
  expect(stopRes.stoppedJobIds).toEqual([]);
  rel();
});

it("fails closed on empty/incomplete list_jobs and while an unresolved execute remains in flight", async () => {
  let listPayload: string = "";
  let resolveHangingExecute: (() => void) | undefined;

  const makeProxy = async (sessionId: string) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        const name = req.params?.name ?? "";
        const args = req.params?.arguments ?? {};
        if (name === "run_shell") {
          if (args.command === "hang") {
            return await new Promise<Response>((_resolve, reject) => {
              resolveHangingExecute = () => reject(new Error("late transport drop"));
            });
          }
          throw new Error("ECONNRESET");
        }
        if (name === "call_runtime_tool" && args.tool === "list_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: listPayload }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
    );

  let virtualNow = 10_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  const routes = new RemoteRoutes();
  const threadEmpty = ThreadId.make("thread-incomplete-list");
  const proxyEmpty = await makeProxy("s-incomplete-list");
  const relEmpty = routes.bind(threadEmpty, binding, proxyEmpty);
  try {
    await expect(
      proxyEmpty.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "drop" } },
      }),
    ).rejects.toThrow();

    listPayload = "No jobs.\n";
    expect((await routes.prepareStop(threadEmpty)).confirmed).toBe(false);

    // Advance past grace with a healthy probe before checking invalid/incomplete list_jobs payloads.
    virtualNow += 2_500;
    for (const payload of [
      "",
      "{}",
      JSON.stringify({ status: "error", jobs: [] }),
      JSON.stringify({ has_more: true, jobs: [] }),
      JSON.stringify({ truncated: true, output: "No jobs.\n" }),
      "matched_count: 0\n",
    ]) {
      listPayload = payload;
      expect((await routes.prepareStop(threadEmpty)).confirmed).toBe(false);
    }
    listPayload = "No jobs.\n";
    expect((await routes.prepareStop(threadEmpty)).confirmed).toBe(true);
    routes.retireConfirmedRoute(threadEmpty);
    relEmpty();

    // An execute that ignores abort stays unconfirmed until settled and re-verified clean after grace.
    const threadHang = ThreadId.make("thread-hang-exec");
    const proxyHang = await makeProxy("s-hang-exec");
    const relHang = routes.bind(threadHang, binding, proxyHang);
    const pendingHang = proxyHang
      .handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "hang" } },
      })
      .catch((err) => err as Error);
    await Promise.resolve();
    await Promise.resolve();

    const stopWhileInFlight = await routes.prepareStop(threadHang);
    expect(stopWhileInFlight.confirmed).toBe(false);
    relHang();
    expect(() => routes.bind(ThreadId.make("other-writer"), binding, proxyEmpty)).toThrow(/busy/i);

    resolveHangingExecute?.();
    await pendingHang;
    expect(routes.hasPendingStop(threadHang)).toBe(true);
    expect((await routes.prepareStop(threadHang)).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make("other-writer"), binding, proxyEmpty)).toThrow(/busy/i);
    virtualNow += 2_500;
    const stopAfterSettle = await routes.prepareStop(threadHang);
    expect(stopAfterSettle.confirmed).toBe(true);
    expect(routes.hasPendingStop(threadHang)).toBe(false);
    const relOther = routes.bind(ThreadId.make("other-writer"), binding, proxyEmpty);
    relOther();
  } finally {
    nowSpy.mockRestore();
  }
});

effectIt.effect(
  "guards stale historical and replayed interrupts while failing closed on unconfirmed idle remote stops",
  () =>
    Effect.gen(function* () {
      let allowCleanStop = false;
      const makeProxy = (sessionId: string) =>
        Effect.promise(() =>
          connectWorkspace(
            binding,
            "tok",
            async (_url, init) => {
              const req = JSON.parse(String(init?.body ?? "{}")) as {
                id?: number;
                method: string;
                params?: { name?: string; arguments?: Record<string, unknown> };
              };
              if (req.method === "initialize") {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: req.id,
                    result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                  },
                  { headers: { "mcp-session-id": sessionId } },
                );
              }
              if (req.method === "notifications/initialized") {
                return new Response(null, { status: 202 });
              }
              if (req.method === "tools/list") {
                return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
              }
              const name = req.params?.name ?? "";
              if (name === "run_shell") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: "pending\njob_id: wc_job_run_guard\ncommand_execution_state: running",
                      },
                    ],
                  },
                });
              }
              if (name === "stop_job") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { content: [{ type: "text", text: "stop_effect: requested" }] },
                });
              }
              if (name === "observe_jobs") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: allowCleanStop
                          ? "stopped\njob_id: wc_job_run_guard\ncommand_execution_state: completed\n"
                          : "running\njob_id: wc_job_run_guard\ncommand_execution_state: running\n",
                      },
                    ],
                  },
                });
              }
              if (name === "call_runtime_tool" && req.params?.arguments?.tool === "list_jobs") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: allowCleanStop
                          ? "No jobs.\n"
                          : "wc_job_run_guard | running | sleep 5",
                      },
                    ],
                  },
                });
              }
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: "==> query 0\n" }] },
              });
            },
            { stopTimeoutMs: 1_000 },
          ),
        );

      const routes = new RemoteRoutes();
      const projectId = ProjectId.make("p-interrupt-guard");
      const threadId = ThreadId.make("thread-interrupt-guard");
      const oldRunId = RunId.make("run:old");
      const newRunId = RunId.make("run:new");
      const thirdRunId = RunId.make("run:third");
      const replayedCommandId = CommandId.make("cmd:replayed");
      const freshStopCommandId = CommandId.make("cmd:fresh-idle-stop-2");
      let runs: ReadonlyArray<{ id: RunId; ordinal: number; status: "completed" | "running" }> = [
        { id: oldRunId, ordinal: 1, status: "completed" },
        { id: newRunId, ordinal: 2, status: "running" },
      ];
      const persistedReceipts = new Set<CommandId>([replayedCommandId]);
      let onReceiptLookup: ((commandId: CommandId) => Promise<void> | void) | undefined;

      const receiptStoreLayer = Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
        getByCommandId: (commandId) =>
          Effect.gen(function* () {
            if (onReceiptLookup) {
              yield* Effect.promise(() => Promise.resolve(onReceiptLookup?.(commandId)));
            }
            return persistedReceipts.has(commandId)
              ? Option.some({
                  commandId,
                  threadId,
                  commandType: "run.interrupt",
                  acceptedAt: DateTime.makeUnsafe("2026-12-15T20:00:00Z"),
                  resultSequence: NonNegativeInt.make(1),
                  status: "accepted" as const,
                  error: null,
                })
              : Option.none();
          }),
        getProjectByCommandId: () => Effect.succeedNone,
        insertIfAbsent: (receipt) =>
          Effect.sync(() => {
            if (persistedReceipts.has(receipt.commandId)) return false;
            persistedReceipts.add(receipt.commandId);
            return true;
          }),
        upsert: (receipt) =>
          Effect.sync(() => {
            persistedReceipts.add(receipt.commandId);
          }),
      });

      const threadManagementLayer = ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            remoteRoutes: routes,
          }),
        ),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: () =>
              Effect.succeed({
                thread: { id: threadId, projectId, deletedAt: null },
                runs,
                providerThreads: [],
                providerTurns: [],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(receiptStoreLayer),
      );

      yield* Effect.gen(function* () {
        const tm = yield* ThreadManagementService.ThreadManagementService;
        const proxy1 = yield* makeProxy("s-run-guard-1");
        const rel1 = routes.bind(threadId, binding, proxy1, newRunId);
        yield* Effect.promise(() =>
          proxy1.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep" } },
          }),
        );

        // Stale historical runId must not stop newer run's active remote job.
        const staleRes = yield* tm.interruptThread({
          projectId,
          commandId: CommandId.make("cmd:stale-history"),
          threadId,
          runId: oldRunId,
        });
        expect(staleRes.type).toBe("already_terminal");
        expect(routes.hasActiveRoute(threadId)).toBe(true);
        expect(routes.hasPendingStop(threadId)).toBe(true);

        // Release run 2 cleanly into pendingStopEntries (still idle on thread).
        rel1();
        runs = [
          { id: oldRunId, ordinal: 1, status: "completed" },
          { id: newRunId, ordinal: 2, status: "completed" },
        ];

        // Replayed commandId must remain a no-op even when carried-over stop work is pending.
        const replayRes = yield* tm.interruptThread({
          projectId,
          commandId: replayedCommandId,
          threadId,
        });
        expect(replayRes.type).toBe("no_active_run");
        expect(routes.hasPendingStop(threadId)).toBe(true);

        // Unconfirmed idle stop must fail closed with OrchestratorDispatchError instead of returning no_active_run.
        const unconfirmedErr = yield* Effect.flip(
          tm.interruptThread({
            projectId,
            commandId: CommandId.make("cmd:fresh-idle-stop"),
            threadId,
          }),
        );
        expect(unconfirmedErr._tag).toBe("OrchestratorDispatchError");

        // Once the runner confirms clean, interruptThread succeeds cleanly, releases pending state,
        // and persists the command receipt so future replays cannot disturb a newer run.
        allowCleanStop = true;
        const confirmedRes = yield* tm.interruptThread({
          projectId,
          commandId: freshStopCommandId,
          threadId,
        });
        expect(confirmedRes.type).toBe("no_active_run");
        expect(routes.hasPendingStop(threadId)).toBe(false);
        expect(persistedReceipts.has(freshStopCommandId)).toBe(true);

        // Start run 3 with active remote job, then release into idle pendingStopEntries.
        allowCleanStop = false;
        const proxy2 = yield* makeProxy("s-run-guard-2");
        const rel2 = routes.bind(threadId, binding, proxy2, thirdRunId);
        yield* Effect.promise(() =>
          proxy2.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep-3" } },
          }),
        );
        rel2();
        runs = [
          { id: oldRunId, ordinal: 1, status: "completed" },
          { id: newRunId, ordinal: 2, status: "completed" },
          { id: thirdRunId, ordinal: 3, status: "completed" },
        ];

        // Replaying freshStopCommandId must NOT stop run 3's carried-over job.
        const replayedSecond = yield* tm.interruptThread({
          projectId,
          commandId: freshStopCommandId,
          threadId,
        });
        expect(replayedSecond.type).toBe("no_active_run");
        expect(routes.hasPendingStop(threadId)).toBe(true);

        // If a new active route is bound while receipt lookup is in flight, pinned idle stop refuses to touch it.
        const proxyActiveRace = yield* makeProxy("s-run-guard-race");
        let relRace: (() => void) | undefined;
        onReceiptLookup = () => {
          relRace = routes.bind(threadId, binding, proxyActiveRace, RunId.make("run:fourth"));
          onReceiptLookup = undefined;
        };
        const raceRes = yield* tm.interruptThread({
          projectId,
          commandId: CommandId.make("cmd:race-check"),
          threadId,
          runId: thirdRunId,
        });
        expect(raceRes.type).toBe("already_terminal");
        expect(routes.hasActiveRoute(threadId)).toBe(true);
        relRace?.();
      }).pipe(Effect.provide(threadManagementLayer));
    }),
);

it("requires fresh post-settlement discovery when execute finishes during list_jobs, and preserves unresolved execute tracking across same-thread handoff", async () => {
  // Part A: execute ignoring abort settles while initial list_jobs is returning stale "No jobs."
  let markExecStarted!: () => void;
  const execStartedPromise = new Promise<void>((res) => {
    markExecStarted = res;
  });
  let listCount = 0;
  let rejectInFlight!: (err: unknown) => void;
  let lateJobStopped = false;

  const proxyA = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-settle-during-list" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      const name = req.params?.name ?? "";
      if (name === "run_shell") {
        // Ignores abort signal completely until manually rejected during list_jobs.
        await new Promise((_res, rej) => {
          rejectInFlight = rej;
          markExecStarted();
        });
        return Response.json({ jsonrpc: "2.0", id: req.id, result: {} });
      }
      if (name === "call_runtime_tool" && req.params?.arguments?.tool === "list_jobs") {
        listCount += 1;
        if (listCount === 1) {
          // Capture stale "No jobs." BEFORE settling the ignoring execute, then reject execute right before returning.
          const staleResponse = Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
          rejectInFlight(new Error("ECONNRESET"));
          await Promise.resolve();
          return staleResponse;
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: lateJobStopped ? "No jobs.\n" : "wc_job_late_settle | running | sleep 9",
              },
            ],
          },
        });
      }
      if (name === "stop_job") {
        lateJobStopped = true;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "stopped\njob_id: wc_job_late_settle\ncommand_execution_state: completed\n",
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
  );

  let virtualNowA = 10_000;
  const nowSpyA = vi.spyOn(performance, "now").mockImplementation(() => virtualNowA);
  try {
    const routesA = new RemoteRoutes();
    const threadA = ThreadId.make("thread-settle-during-list");
    const relA = routesA.bind(threadA, binding, proxyA);
    const execPromiseA = proxyA.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "hang-past-wait" } },
    });
    await execStartedPromise;
    const stopResA = await routesA.prepareStop(threadA);
    await expect(execPromiseA).rejects.toThrow();
    expect(listCount).toBe(2);
    expect(stopResA.attempted).toBe(true);
    expect(stopResA.confirmed).toBe(false);
    expect(stopResA.stoppedJobIds).toEqual(["wc_job_late_settle"]);
    virtualNowA += 2_500;
    expect(await routesA.prepareStop(threadA)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    relA();
  } finally {
    nowSpyA.mockRestore();
  }

  // Part B: Same-thread handoff preserves unresolved execute promise and blocks other threads until settlement.
  let resolveHandoffExec!: () => void;
  let markHandoffStarted!: () => void;
  const handoffStartedPromise = new Promise<void>((res) => {
    markHandoffStarted = res;
  });
  const makeHandoffProxy = (sessionId: string) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        const name = req.params?.name ?? "";
        if (name === "run_shell") {
          await new Promise<void>((res) => {
            resolveHandoffExec = res;
            markHandoffStarted();
          });
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "ok\n" }] },
          });
        }
        if (name === "call_runtime_tool" && req.params?.arguments?.tool === "list_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
    );

  let virtualNowB = 10_000;
  const nowSpyB = vi.spyOn(performance, "now").mockImplementation(() => virtualNowB);
  try {
    const routesB = new RemoteRoutes();
    const thread1 = ThreadId.make("thread-handoff-1");
    const thread2 = ThreadId.make("thread-handoff-2");
    const hProxy1 = await makeHandoffProxy("s-handoff-1");
    const hProxy2 = await makeHandoffProxy("s-handoff-2");
    const hRel1 = routesB.bind(thread1, binding, hProxy1);
    const unresolvedCall = hProxy1.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "unresolved" } },
    });
    await handoffStartedPromise;
    // Release run 1 cleanly BEFORE its execute settles, then bind run 2 on the same thread.
    hRel1();
    const hRel2 = routesB.bind(thread1, binding, hProxy2);
    expect(routesB.hasPendingStop(thread1)).toBe(true);
    const midStop = await routesB.prepareStop(thread1);
    expect(midStop.confirmed).toBe(false);
    hRel2();
    expect(() => routesB.bind(thread2, binding, hProxy2)).toThrow(/busy/i);

    // Settle execute from run 1: empty list_jobs stays unconfirmed until grace elapses, then unlocks thread2.
    resolveHandoffExec();
    await expect(unresolvedCall).rejects.toThrow();
    expect((await routesB.prepareStop(thread1)).confirmed).toBe(false);
    expect(() => routesB.bind(thread2, binding, hProxy2)).toThrow(/busy/i);
    virtualNowB += 2_500;
    const finalStop = await routesB.prepareStop(thread1);
    expect(finalStop).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    const relOther = routesB.bind(thread2, binding, hProxy2);
    relOther();
  } finally {
    nowSpyB.mockRestore();
  }
});

it("rejects post-blank-line multi-job stdout spoofing and contradictory list_jobs metadata", async () => {
  let listText = "No jobs.\nexit_code: 1";
  let listCallIdx = 0;

  const makeSpoofMetaProxy = (sessionId: string) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        const name = req.params?.name ?? "";
        const args = req.params?.arguments ?? {};
        if (name === "run_shell") {
          const cmd = String(args.command ?? "");
          if (cmd === "drop") throw new Error("ECONNRESET");
          const jobId = cmd === "a" ? "wc_job_ms_a" : "wc_job_ms_b";
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `pending\njob_id: ${jobId}\ncommand_execution_state: running`,
                },
              ],
            },
          });
        }
        if (name === "observe_jobs") {
          const items = (args.items as Array<{ job_id: string }>) ?? [];
          if (items.length === 2) {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: [
                      "stopped",
                      "job_id: wc_job_ms_a",
                      "command_execution_state: completed",
                      "",
                      "completed",
                      "job_id: wc_job_ms_b",
                      "command_execution_state: completed",
                    ].join("\n"),
                  },
                ],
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
                  text: "stopped\njob_id: wc_job_ms_b\ncommand_execution_state: completed",
                },
              ],
            },
          });
        }
        if (name === "stop_job") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        }
        if (name === "call_runtime_tool" && args.tool === "list_jobs") {
          listCallIdx += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: listText }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
    );

  const proxy = await makeSpoofMetaProxy("s-spoof-meta-1");
  const routes = new RemoteRoutes();
  const tMulti = ThreadId.make("thread-ms-spoof");
  const relMulti = routes.bind(tMulti, binding, proxy);
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "a" } },
  });
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "b" } },
  });
  // Post-blank-line completed-B stdout after completed-A header must leave B pending.
  await proxy.handle({
    method: "tools/call",
    params: {
      name: "observe_jobs",
      arguments: { items: [{ job_id: "wc_job_ms_a" }, { job_id: "wc_job_ms_b" }] },
    },
  });
  expect(proxy.hasPendingStopWork?.()).toBe(true);
  const stopMulti = await routes.prepareStop(tMulti);
  expect(stopMulti).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_ms_b"],
  });
  relMulti();

  let virtualNowMeta = 10_000;
  const nowSpyMeta = vi.spyOn(performance, "now").mockImplementation(() => virtualNowMeta);
  try {
    const proxyMeta = await makeSpoofMetaProxy("s-spoof-meta-2");
    const tMeta = ThreadId.make("thread-contradictory-list");
    const relMeta = routes.bind(tMeta, binding, proxyMeta);
    await expect(
      proxyMeta.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "drop" } },
      }),
    ).rejects.toThrow();
    listText = "No jobs.\nmatched_count: 0\nexit_code: 0";
    expect((await routes.prepareStop(tMeta)).confirmed).toBe(false);
    // Advance past grace with a healthy probe so contradictory list_jobs payloads are tested directly.
    virtualNowMeta += 2_500;
    listCallIdx = 0;
    for (const payload of [
      "No jobs.\nexit_code: 1",
      "No jobs.\nmatched_count: 1",
      JSON.stringify({ matched_count: 1, jobs: [] }),
    ]) {
      listText = payload;
      expect((await routes.prepareStop(tMeta)).confirmed).toBe(false);
    }
    expect(listCallIdx).toBe(3);
    listText = "No jobs.\nmatched_count: 0\nexit_code: 0";
    expect((await routes.prepareStop(tMeta)).confirmed).toBe(true);
    relMeta();
  } finally {
    nowSpyMeta.mockRestore();
  }
});

effectIt.effect(
  "records unconfirmed remote stop error item even when provider interruptTurn times out",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-timeout-unconfirmed");
      const runId = RunId.make("run:timeout-unconfirmed");
      const attemptId = RunAttemptId.make("attempt:timeout-unconfirmed");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const providerSessionId = ProviderSessionId.make("ps:timeout-unconfirmed");
      const providerThreadId = ProviderThreadId.make("pt:timeout-unconfirmed");
      const providerTurnId = ProviderTurnId.make("pturn:timeout-unconfirmed");
      const routes = new RemoteRoutes();
      const writtenEvents: Array<OrchestrationV2DomainEvent> = [];

      const proxy = yield* Effect.promise(() =>
        connectWorkspace(
          binding,
          "tok",
          async (_url, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method: string;
              params?: { name?: string };
            };
            if (req.method === "initialize") {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                },
                { headers: { "mcp-session-id": "s-timeout-unconfirmed" } },
              );
            }
            if (req.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            if (req.method === "tools/list") {
              return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
            }
            if (req.params?.name === "run_shell") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: "pending\njob_id: wc_job_timeout1\ncommand_execution_state: running",
                    },
                  ],
                },
              });
            }
            if (req.params?.name === "observe_jobs" || req.params?.name === "call_runtime_tool") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: "running\njob_id: wc_job_timeout1\ncommand_execution_state: running\nwc_job_timeout1 | running | sleep 9",
                    },
                  ],
                },
              });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: "==> query 0\n" }] },
            });
          },
          { stopTimeoutMs: 1_000 },
        ),
      );
      const release = routes.bind(threadId, binding, proxy);
      yield* Effect.promise(() =>
        proxy.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "sleep 9" } },
        }),
      );

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: providerInstanceId,
        driver: ProviderDriverKind.make("codex"),
        providerSessionId,
        providerSession: {
          id: providerSessionId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          status: "running",
          cwd: "/tmp/.zxcz-remote/p1",
          model: "gpt-5.4",
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.empty,
        ensureThread: () => Effect.die("unused"),
        resumeThread: () => Effect.die("unused"),
        startTurn: () => Effect.die("unused"),
        steerTurn: () => Effect.die("unused"),
        interruptTurn: () =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: ProviderDriverKind.make("codex"),
              providerThreadId,
              providerTurnId,
              timeoutMs: 1_000,
            }),
          ),
        respondToRuntimeRequest: () => Effect.die("unused"),
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      };

      const controlLayer = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getProviderControlContext: () =>
                Effect.succeed({
                  providerThread: {
                    id: providerThreadId,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    providerInstanceId,
                    providerSessionId,
                    driver: ProviderDriverKind.make("codex"),
                    nativeThreadRef: {
                      driver: ProviderDriverKind.make("codex"),
                      nativeId: "n-to",
                      strength: "strong",
                    },
                    nativeConversationHeadRef: null,
                    status: "active" as const,
                    firstRunOrdinal: 1,
                    lastRunOrdinal: 1,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  },
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId,
                    nodeId: NodeId.make("node:timeout"),
                    runAttemptId: attemptId,
                    nativeTurnRef: {
                      driver: ProviderDriverKind.make("codex"),
                      nativeId: "t-to",
                      strength: "strong",
                    },
                    ordinal: 1,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                  attempt: undefined,
                  message: undefined,
                  run: undefined,
                }),
              getThreadRecords: (() =>
                Effect.succeed({
                  thread: {
                    createdBy: "user",
                    creationSource: "web",
                    id: threadId,
                    projectId: ProjectId.make("p1"),
                    title: "t",
                    providerInstanceId,
                    modelSelection: {
                      instanceId: providerInstanceId,
                      model: "gpt-5.4",
                    } satisfies ModelSelection,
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
                    createdAt: now,
                    updatedAt: now,
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    lastVisitedAt: null,
                    deletedAt: null,
                  },
                  runs: [
                    {
                      id: runId,
                      threadId,
                      ordinal: 1,
                      activeAttemptId: attemptId,
                      providerInstanceId,
                      providerThreadId,
                      status: "running",
                      requestedAt: now,
                      startedAt: now,
                      completedAt: null,
                      checkpointId: null,
                      delegatedCompletion: null,
                    },
                  ],
                  turnItems: [],
                })) as never,
            }),
            Layer.mock(EventSink.EventSinkV2)({
              write: ({ events }) => {
                writtenEvents.push(...events);
                return Effect.succeed([]);
              },
              latestSequence: () => Effect.succeed(0),
              stream: () => Stream.empty,
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              remoteRoutes: routes,
              get: () => Effect.succeedSome(runtime),
            }),
            McpAppModelContext.layerEmpty,
          ),
        ),
      );

      const exit = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        return yield* Effect.exit(
          control.interrupt({
            threadId,
            providerSessionId,
            providerThreadId,
            providerTurnId,
          }),
        );
      }).pipe(Effect.provide(controlLayer));

      release();
      expect(Exit.isFailure(exit)).toBe(true);
      expect(writtenEvents).toHaveLength(2);
      const statusEvent = writtenEvents.find(
        (event) => event.type === "thread.remote-stop-updated",
      );
      expect(statusEvent?.type).toBe("thread.remote-stop-updated");
      if (statusEvent?.type === "thread.remote-stop-updated") {
        expect(statusEvent.payload?.state).toBe("remote_state_unknown");
        expect(statusEvent.payload?.needsAttention).toBe(true);
        expect(statusEvent.payload?.writerLockHolderThreadId).toBe(threadId);
      }
      const turnItemEvent = writtenEvents.find((event) => event.type === "turn-item.updated");
      expect((turnItemEvent?.payload as { title?: string } | undefined)?.title).toBe(
        "Remote job stop unconfirmed",
      );
    }),
);

it("incorporates newly discovered running jobs during recheck, tracks in-flight mutations, flags unidentifiable active executes, and bounds stop duration", async () => {
  const routes = new RemoteRoutes();
  const editTools = [
    ...ALL_TOOLS,
    {
      name: "edit_project_files",
      inputSchema: { type: "object", properties: { project: { type: "string" } } },
    },
  ];

  // 1. Verification list_jobs returning a newly discovered active job B does not confirm clean while B runs, then stops B cleanly.
  let bStopped = false;
  let listPhase: "initial-a" | "recheck-b" | "done" = "initial-a";
  const stopTargetsCalled: string[] = [];
  const proxyRecheck = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-recheck-b" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: editTools } });
      const name = req.params?.name ?? "";
      const args = req.params?.arguments ?? {};
      if (name === "run_shell") {
        if (args.command === "no-id-active") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: "pending\ncommand_execution_state: running\n" }],
            },
          });
        }
        throw new Error("ECONNRESET");
      }
      if (name === "call_runtime_tool" && args.tool === "list_jobs") {
        const text =
          listPhase === "initial-a"
            ? ((listPhase = "recheck-b"), "wc_job_disc_a | running | sleep 5")
            : bStopped
              ? "No jobs.\n"
              : "wc_job_disc_b | running | sleep 9";
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text }] },
        });
      }
      if (name === "stop_job") {
        const jid = String(args.job_id ?? "");
        stopTargetsCalled.push(jid);
        if (jid === "wc_job_disc_b") bStopped = true;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (name === "observe_jobs") {
        const item = (args.items as Array<{ job_id: string }>)[0]?.job_id ?? "";
        if (item === "wc_job_disc_a") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { isError: true, content: [{ type: "text", text: "temporary error" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: bStopped
                  ? `stopped\njob_id: ${item}\ncommand_execution_state: completed\n`
                  : `running\njob_id: ${item}\ncommand_execution_state: running\n`,
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
  );

  let virtualNowDisc = 10_000;
  const nowSpyDisc = vi.spyOn(performance, "now").mockImplementation(() => virtualNowDisc);
  try {
    const tDisc = ThreadId.make("thread-recheck-disc");
    const relDisc = routes.bind(tDisc, binding, proxyRecheck);
    await expect(
      proxyRecheck.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "drop" } },
      }),
    ).rejects.toThrow();
    virtualNowDisc += 2_500;
    const resDisc = await routes.prepareStop(tDisc);
    expect(resDisc.confirmed).toBe(true);
    expect(stopTargetsCalled).toEqual(["wc_job_disc_a", "wc_job_disc_b"]);
    expect(resDisc.stoppedJobIds).toEqual(["wc_job_disc_a", "wc_job_disc_b"]);
    relDisc();
  } finally {
    nowSpyDisc.mockRestore();
  }

  // 2. Active execute output without a recognized wc_job_* ID still marks tracker uncertain.
  const proxyNoId = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-no-id" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: editTools } });
      if (req.params?.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "pending\ncommand_execution_state: running\n" }],
          },
        });
      }
      if (req.params?.name === "call_runtime_tool" && req.params?.arguments?.tool === "list_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "wc_job_hidden_noid | running | sleep 9" }] },
        });
      }
      if (req.params?.name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (req.params?.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "stopped\njob_id: wc_job_hidden_noid\ncommand_execution_state: completed\n",
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000 },
  );
  const tNoId = ThreadId.make("thread-no-id-active");
  const relNoId = routes.bind(tNoId, binding, proxyNoId);
  await proxyNoId.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "no-id-active" } },
  });
  expect(proxyNoId.hasPendingStopWork?.()).toBe(true);
  const stopNoId = await routes.prepareStop(tNoId);
  expect(stopNoId).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_hidden_noid"],
  });
  relNoId();

  // 3. Delayed edit_project_files survives fenceStop/close (real abort-aware transport), holds exclusion until settled, then auto-prunes; timed-out edit fails closed via uncertainMutation.
  let editStarted!: () => void;
  const editStartedPromise = new Promise<void>((res) => {
    editStarted = res;
  });
  let resolveDelayedEdit!: () => void;
  const makeEditProxy = (sessionId: string, options?: { readonly failEditTransport?: boolean }) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: editTools } });
        if (req.params?.name === "edit_project_files") {
          await new Promise<void>((res, rej) => {
            if (init?.signal?.aborted) {
              rej(new DOMException("Aborted", "AbortError"));
              return;
            }
            const onAbort = () => rej(new DOMException("Aborted", "AbortError"));
            init?.signal?.addEventListener("abort", onAbort, { once: true });
            resolveDelayedEdit = () => {
              init?.signal?.removeEventListener("abort", onAbort);
              res();
            };
            editStarted();
          });
          if (options?.failEditTransport) {
            throw new Error("Simulated edit transport timeout");
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "applied" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000 },
    );

  // 3a. Release during delayed edit, let it settle cleanly without Stop -> auto-prunes and frees writer lock.
  const tOther = ThreadId.make("thread-edit-blocked");
  const tAutoPrune = ThreadId.make("thread-edit-autoprune");
  const autoProxy1 = await makeEditProxy("s-edit-auto-1");
  const autoProxy2 = await makeEditProxy("s-edit-auto-2");
  const relAuto1 = routes.bind(tAutoPrune, binding, autoProxy1);
  const autoEditCall = autoProxy1.handle({
    method: "tools/call",
    params: { name: "edit_project_files", arguments: { edits: [] } },
  });
  await editStartedPromise;
  relAuto1();
  expect(() => routes.bind(tOther, binding, autoProxy2)).toThrow(/busy/i);
  resolveDelayedEdit();
  await expect(autoEditCall).rejects.toThrow();
  expect(routes.hasPendingStop(tAutoPrune)).toBe(false);
  expect(routes.prepareIdleStop(tAutoPrune)).toBeUndefined();
  const relOtherAfterAuto = routes.bind(tOther, binding, autoProxy2);
  relOtherAfterAuto();

  // 3b. Delayed edit_project_files survives fenceStop/close across handoff and explicit Stop retries.
  const editStartedPromise2 = new Promise<void>((res) => {
    editStarted = res;
  });
  const tEdit = ThreadId.make("thread-edit-inflight");
  const editProxy1 = await makeEditProxy("s-edit-1");
  const editProxy2 = await makeEditProxy("s-edit-2");
  const relEdit1 = routes.bind(tEdit, binding, editProxy1);
  const inFlightEdit = editProxy1.handle({
    method: "tools/call",
    params: { name: "edit_project_files", arguments: { edits: [] } },
  });
  await editStartedPromise2;
  // Releasing fires fenceStop()+close(), which must NOT abort in-flight edit nor drop writer lock.
  relEdit1();
  expect(() => routes.bind(tOther, binding, editProxy2)).toThrow(/busy/i);
  const relEdit2 = routes.bind(tEdit, binding, editProxy2);
  const stopWhileEditing = await routes.prepareStop(tEdit);
  expect(stopWhileEditing.confirmed).toBe(false);
  relEdit2();
  expect(() => routes.bind(tOther, binding, editProxy2)).toThrow(/busy/i);
  resolveDelayedEdit();
  await expect(inFlightEdit).rejects.toThrow();
  const stopAfterEdit = await routes.prepareStop(tEdit);
  expect(stopAfterEdit.confirmed).toBe(true);
  expect(routes.hasPendingStop(tEdit)).toBe(false);
  const relOther = routes.bind(tOther, binding, editProxy2);
  relOther();

  // 3c. Definitive JSON-RPC and HTTP 400/500 edit rejections do not set sticky uncertainMutation.
  const tDefinitiveEdit = ThreadId.make("thread-edit-definitive");
  const makeDefinitiveEditProxy = async (sessionId: string, mode: "jsonrpc" | "http400") =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: editTools } });
        if (req.params?.name === "edit_project_files") {
          if (mode === "http400") {
            return new Response("Bad Request", { status: 400 });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32602, message: "Invalid edit arguments" },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 2_000 },
    );
  for (const mode of ["jsonrpc", "http400"] as const) {
    const defProxy = await makeDefinitiveEditProxy(`s-edit-def-${mode}`, mode);
    const relDef = routes.bind(tDefinitiveEdit, binding, defProxy);
    await expect(
      defProxy.handle({
        method: "tools/call",
        params: { name: "edit_project_files", arguments: { edits: [] } },
      }),
    ).rejects.toThrow();
    expect(defProxy.hasPendingStopWork?.()).toBe(false);
    const stopAfterDef = await routes.prepareStop(tDefinitiveEdit);
    expect(stopAfterDef.confirmed).toBe(true);
    relDef();
    const otherAfterDef = routes.bind(
      tOther,
      binding,
      await makeDefinitiveEditProxy(`s-other-${mode}`, "jsonrpc"),
    );
    otherAfterDef();
  }

  // 3d. Multi-hop same-thread handoff preserves in-flight edit rejection and serializes follow-up edits;
  // ambiguous edit recovers via Stop once mutationRecoveryGraceMs elapses and tools/list answers.
  let virtualNow = 10_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    let hopEditStarted!: () => void;
    const hopEditStartedPromise = new Promise<void>((res) => {
      hopEditStarted = res;
    });
    let resolveHopEdit!: (mode: "succeed" | "drop") => void;
    let toolsListShouldFail = false;
    const editOrder: string[] = [];
    const makeHopProxy = async (sessionId: string, label: string) =>
      connectWorkspace(
        binding,
        "tok",
        async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method: string;
            params?: { name?: string; arguments?: { tag?: string } };
          };
          if (req.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
              },
              { headers: { "mcp-session-id": sessionId } },
            );
          }
          if (req.method === "notifications/initialized")
            return new Response(null, { status: 202 });
          if (req.method === "tools/list") {
            if (toolsListShouldFail) {
              throw new Error("tools/list unavailable");
            }
            return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: editTools } });
          }
          if (req.params?.name === "edit_project_files") {
            if (label === "A") {
              const mode = await new Promise<"succeed" | "drop">((res) => {
                resolveHopEdit = res;
                editOrder.push("A-start");
                hopEditStarted();
              });
              editOrder.push(`A-${mode}`);
              if (mode === "drop") throw new Error("socket closed");
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: "ok-A" }] },
              });
            }
            editOrder.push(`${label}-start`);
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: `ok-${label}` }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "==> query 0\n" }] },
          });
        },
        { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 2_000 },
      );

    // Multi-hop drop: A -> B -> C loses zero uncertainty when A's transport drops after B->C handoff.
    const tMultiHop = ThreadId.make("thread-edit-multihop");
    const proxyA = await makeHopProxy("s-hop-a", "A");
    const proxyB = await makeHopProxy("s-hop-b", "B");
    const proxyC = await makeHopProxy("s-hop-c", "C");
    const relA = routes.bind(tMultiHop, binding, proxyA);
    const callA = proxyA.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: {} },
    });
    await hopEditStartedPromise;
    relA();
    const relB = routes.bind(tMultiHop, binding, proxyB);
    relB();
    const relC = routes.bind(tMultiHop, binding, proxyC);
    resolveHopEdit("drop");
    await expect(callA).rejects.toThrow();
    await Promise.resolve();
    expect(proxyC.hasPendingStopWork?.()).toBe(true);
    // Before grace window elapses, Stop remains unconfirmed.
    const stopEarly = await routes.prepareStop(tMultiHop);
    expect(stopEarly.confirmed).toBe(false);
    // After grace window elapses, Stop still requires tools/list probe to succeed before confirming.
    virtualNow += 2_500;
    toolsListShouldFail = true;
    const stopProbeFail = await routes.prepareStop(tMultiHop);
    expect(stopProbeFail.confirmed).toBe(false);
    toolsListShouldFail = false;
    const stopRecovered = await routes.prepareStop(tMultiHop);
    expect(stopRecovered.confirmed).toBe(true);
    expect(stopRecovered.attempted).toBe(true);
    relC();
    const relAfterRecover = routes.bind(tOther, binding, await makeHopProxy("s-other-after", "O"));
    relAfterRecover();

    // Same-thread serialization: after A -> B handoff, B's edit waits for A's in-flight edit to settle.
    editOrder.length = 0;
    const hopEditStartedPromise2 = new Promise<void>((res) => {
      hopEditStarted = res;
    });
    const tSerialEdit = ThreadId.make("thread-edit-serial");
    const serA = await makeHopProxy("s-ser-a", "A");
    const serB = await makeHopProxy("s-ser-b", "B");
    const relSerA = routes.bind(tSerialEdit, binding, serA);
    const serCallA = serA.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: {} },
    });
    await hopEditStartedPromise2;
    relSerA();
    const relSerB = routes.bind(tSerialEdit, binding, serB);
    const serCallB = serB.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: {} },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(editOrder).toEqual(["A-start"]);
    resolveHopEdit("succeed");
    await expect(serCallA).rejects.toThrow();
    await expect(serCallB).resolves.toBeDefined();
    expect(editOrder).toEqual(["A-start", "A-succeed", "B-start"]);
    relSerB();

    // Concurrent edits on the same proxy and post-settlement waking edits execute strictly serially (1 at a time),
    // and inherited uncertainMutation across A(20s grace) -> B(0.5s) -> C(0.5s) blocks run_shell until A's deadline + probe.
    let activeEditCalls = 0;
    let maxConcurrentEdits = 0;
    let unblockSeedEdit!: () => void;
    let seedEditStarted!: () => void;
    const seedEditStartedPromise = new Promise<void>((res) => {
      seedEditStarted = res;
    });
    const concurrentEvents: string[] = [];
    const makeSerialProxy = (sessionId: string, graceMs: number, dropEdit = false) =>
      connectWorkspace(
        binding,
        "tok",
        async (_url, init) => {
          const req = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method: string;
            params?: { name?: string; arguments?: { tag?: string } };
          };
          if (req.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: req.id,
                result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
              },
              { headers: { "mcp-session-id": sessionId } },
            );
          }
          if (req.method === "notifications/initialized")
            return new Response(null, { status: 202 });
          if (req.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { tools: [...editTools, ...ALL_TOOLS] },
            });
          }
          if (req.params?.name === "edit_project_files") {
            const tag = String(req.params.arguments?.tag ?? "edit");
            activeEditCalls += 1;
            maxConcurrentEdits = Math.max(maxConcurrentEdits, activeEditCalls);
            concurrentEvents.push(`${tag}:start`);
            try {
              if (tag === "seed") {
                await new Promise<void>((res) => {
                  unblockSeedEdit = res;
                  seedEditStarted();
                });
                if (dropEdit) throw new Error("seed dropped");
              } else {
                await Promise.resolve();
                await Promise.resolve();
              }
              concurrentEvents.push(`${tag}:end`);
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: `ok-${tag}` }] },
              });
            } finally {
              activeEditCalls -= 1;
            }
          }
          if (req.params?.name === "run_shell") {
            concurrentEvents.push("shell:run");
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                content: [{ type: "text", text: "stopped\ncommand_execution_state: completed\n" }],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "==> query 0\n" }] },
          });
        },
        { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: graceMs },
      );

    // Same-proxy concurrent edits + post-settlement waking edits stay strictly serialized.
    const tConcurrentEdits = ThreadId.make("thread-edit-strict-serial");
    const concProxy = await makeSerialProxy("s-conc-edits", 2_000);
    const relConcEdits = routes.bind(tConcurrentEdits, binding, concProxy);
    const cSeed = concProxy.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: { tag: "seed" } },
    });
    await seedEditStartedPromise;
    const cWait1 = concProxy.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: { tag: "w1" } },
    });
    const cWait2 = concProxy.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: { tag: "w2" } },
    });
    unblockSeedEdit();
    await Promise.all([cSeed, cWait1, cWait2]);
    expect(maxConcurrentEdits).toBe(1);
    expect(concurrentEvents).toEqual([
      "seed:start",
      "seed:end",
      "w1:start",
      "w1:end",
      "w2:start",
      "w2:end",
    ]);
    relConcEdits();

    // Idle parallel edits serialize cleanly too.
    concurrentEvents.length = 0;
    const idleProxy = await makeSerialProxy("s-idle-parallel", 2_000);
    const relIdlePar = routes.bind(tConcurrentEdits, binding, idleProxy);
    await Promise.all([
      idleProxy.handle({
        method: "tools/call",
        params: { name: "edit_project_files", arguments: { tag: "p1" } },
      }),
      idleProxy.handle({
        method: "tools/call",
        params: { name: "edit_project_files", arguments: { tag: "p2" } },
      }),
    ]);
    expect(concurrentEvents).toEqual(["p1:start", "p1:end", "p2:start", "p2:end"]);
    relIdlePar();

    // Multi-hop A(20s grace) -> B(0.5s) -> C(0.5s): C's run_shell waits, fails with descriptive error on drop,
    // preserves 20s deadline across trackers (fails at +1s), and recovers via acquireWriteSlot probe after +20.5s.
    concurrentEvents.length = 0;
    const seedStartedPromise3 = new Promise<void>((res) => {
      seedEditStarted = res;
    });
    const tHopShell = ThreadId.make("thread-hop-shell");
    const hopShellA = await makeSerialProxy("s-hs-a", 20_000, true);
    const hopShellB = await makeSerialProxy("s-hs-b", 500);
    const hopShellC = await makeSerialProxy("s-hs-c", 500);
    const relHsA = routes.bind(tHopShell, binding, hopShellA);
    const hsCallA = hopShellA.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: { tag: "seed" } },
    });
    await seedStartedPromise3;
    relHsA();
    const relHsB = routes.bind(tHopShell, binding, hopShellB);
    relHsB();
    const relHsC = routes.bind(tHopShell, binding, hopShellC);
    const hsShellWaiting = hopShellC.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "echo hi" } },
    });
    await Promise.resolve();
    expect(concurrentEvents).toEqual(["seed:start"]);
    unblockSeedEdit();
    await expect(hsCallA).rejects.toThrow();
    await expect(hsShellWaiting).rejects.toThrow(/previous file edit did not confirm completion/i);
    expect(concurrentEvents).toEqual(["seed:start"]);
    virtualNow += 1_000;
    expect((await routes.prepareStop(tHopShell)).confirmed).toBe(false);
    virtualNow += 20_000;
    expect((await routes.prepareStop(tHopShell)).confirmed).toBe(true);
    relHsC();

    // Direct acquireWriteSlot recovery after grace deadline without an explicit prepareStop:
    const seedStartedPromise4 = new Promise<void>((res) => {
      seedEditStarted = res;
    });
    const tHopRecoverSlot = ThreadId.make("thread-hop-recover-slot");
    const recA = await makeSerialProxy("s-hr-a", 20_000, true);
    const recB = await makeSerialProxy("s-hr-b", 500);
    const relRecA = routes.bind(tHopRecoverSlot, binding, recA);
    const recCallA = recA.handle({
      method: "tools/call",
      params: { name: "edit_project_files", arguments: { tag: "seed" } },
    });
    await seedStartedPromise4;
    relRecA();
    const relRecB = routes.bind(tHopRecoverSlot, binding, recB);
    unblockSeedEdit();
    await expect(recCallA).rejects.toThrow();
    await expect(
      recB.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "echo early" } },
      }),
    ).rejects.toThrow(/previous file edit did not confirm completion/i);
    virtualNow += 20_500;
    await expect(
      recB.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "echo recovered" } },
      }),
    ).resolves.toBeDefined();
    relRecB();

    // HTTP 503 and HTTP 200 mismatched JSON-RPC ID are ambiguous (preserve uncertainty), never definitive.
    for (const ambMode of ["http503", "mismatch200"] as const) {
      const tAmb = ThreadId.make(`thread-amb-${ambMode}`);
      const makeAmbProxy = (sessionId: string) =>
        connectWorkspace(
          binding,
          "tok",
          async (_url, init) => {
            const req = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method: string;
              params?: { name?: string };
            };
            if (req.method === "initialize") {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                },
                { headers: { "mcp-session-id": sessionId } },
              );
            }
            if (req.method === "notifications/initialized")
              return new Response(null, { status: 202 });
            if (req.method === "tools/list") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { tools: [...editTools, ...ALL_TOOLS] },
              });
            }
            if (req.params?.name === "edit_project_files") {
              return ambMode === "http503"
                ? new Response("Service Unavailable", { status: 503 })
                : Response.json({ jsonrpc: "2.0", id: 999_999, result: {} });
            }
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: "==> query 0\n" }] },
            });
          },
          { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 60_000 },
        );
      const ambProxy = await makeAmbProxy(`s-amb-${ambMode}`);
      const relAmb = routes.bind(tAmb, binding, ambProxy);
      await expect(
        ambProxy.handle({
          method: "tools/call",
          params: { name: "edit_project_files", arguments: {} },
        }),
      ).rejects.toThrow();
      expect(ambProxy.hasPendingStopWork?.()).toBe(true);
      expect((await routes.prepareStop(tAmb)).confirmed).toBe(false);
      relAmb();
      expect(() => routes.bind(tOther, binding, ambProxy)).toThrow(/busy/i);
      virtualNow += 61_000;
      expect((await routes.prepareStop(tAmb)).confirmed).toBe(true);
      const relOtherAmb = routes.bind(tOther, binding, await makeAmbProxy(`s-amb-ok-${ambMode}`));
      relOtherAmb();
    }
  } finally {
    nowSpy.mockRestore();
  }

  // Timed-out/failed edit transport sets sticky uncertainMutation across handoff and Stop fails closed.
  let timedOutStarted!: () => void;
  const timedOutStartedPromise = new Promise<void>((res) => {
    timedOutStarted = res;
  });
  let resolveFailedEdit!: () => void;
  const tFailEdit = ThreadId.make("thread-edit-timeout");
  const makeTimeoutEditProxy = async (sessionId: string) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: editTools } });
        if (req.params?.name === "edit_project_files") {
          await new Promise<void>((res) => {
            resolveFailedEdit = res;
            timedOutStarted();
          });
          throw new Error("socket closed");
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000 },
    );
  const failEditProxy1 = await makeTimeoutEditProxy("s-edit-fail-1");
  const failEditProxy2 = await makeTimeoutEditProxy("s-edit-fail-2");
  const relFailEdit1 = routes.bind(tFailEdit, binding, failEditProxy1);
  const failedEditCall = failEditProxy1.handle({
    method: "tools/call",
    params: { name: "edit_project_files", arguments: { edits: [] } },
  });
  await timedOutStartedPromise;
  relFailEdit1();
  const relFailEdit2 = routes.bind(tFailEdit, binding, failEditProxy2);
  resolveFailedEdit();
  await expect(failedEditCall).rejects.toThrow();
  const stopFailedEdit = await routes.prepareStop(tFailEdit);
  expect(stopFailedEdit.confirmed).toBe(false);
  expect(stopFailedEdit.detail).toContain("Remote file mutation did not confirm completion");
  relFailEdit2();
  expect(() => routes.bind(tOther, binding, editProxy2)).toThrow(/busy/i);
});

effectIt.effect(
  "enforces DispatchModeLimit, persists idle no-op receipts even under fiber interruption, and fails closed on receipt storage errors",
  () =>
    Effect.gen(function* () {
      let allowCleanStop = true;
      let releaseObserve!: () => void;
      let observeBarrier: Promise<void> | undefined;
      let observeStarted!: () => void;
      const observeStartedPromise = new Promise<void>((res) => {
        observeStarted = res;
      });
      const makeProxy = (sessionId: string) =>
        Effect.promise(() =>
          connectWorkspace(
            binding,
            "tok",
            async (_url, init) => {
              const req = JSON.parse(String(init?.body ?? "{}")) as {
                id?: number;
                method: string;
                params?: { name?: string };
              };
              if (req.method === "initialize") {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: req.id,
                    result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                  },
                  { headers: { "mcp-session-id": sessionId } },
                );
              }
              if (req.method === "notifications/initialized")
                return new Response(null, { status: 202 });
              if (req.method === "tools/list")
                return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
              if (req.params?.name === "run_shell") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: "pending\njob_id: wc_job_idle_sec\ncommand_execution_state: running",
                      },
                    ],
                  },
                });
              }
              if (req.params?.name === "stop_job") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { content: [{ type: "text", text: "stop_effect: requested" }] },
                });
              }
              if (req.params?.name === "observe_jobs") {
                if (observeBarrier) {
                  observeStarted();
                  await observeBarrier;
                }
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: allowCleanStop
                          ? "stopped\njob_id: wc_job_idle_sec\ncommand_execution_state: completed\n"
                          : "running\njob_id: wc_job_idle_sec\ncommand_execution_state: running\n",
                      },
                    ],
                  },
                });
              }
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: "==> query 0\n" }] },
              });
            },
            { stopTimeoutMs: 1_000 },
          ),
        );

      const routes = new RemoteRoutes();
      const projectId = ProjectId.make("p-idle-sec");
      const threadId = ThreadId.make("thread-idle-sec");
      const persisted = new Map<CommandId, CommandReceiptStore.CommandReceiptV2>();
      let failReceipts = false;

      const receiptStoreLayer = Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
        getByCommandId: (commandId) =>
          failReceipts
            ? Effect.fail(
                new CommandReceiptStore.CommandReceiptStoreReadError({
                  commandId,
                  cause: new Error("db down"),
                }),
              )
            : Effect.succeed(Option.fromUndefinedOr(persisted.get(commandId))),
        getProjectByCommandId: () => Effect.succeedNone,
        insertIfAbsent: (receipt) =>
          failReceipts
            ? Effect.fail(
                new CommandReceiptStore.CommandReceiptStoreWriteError({
                  commandId: receipt.commandId as CommandId,
                  cause: new Error("db down"),
                }),
              )
            : Effect.sync(() => {
                if (persisted.has(receipt.commandId)) return false;
                persisted.set(receipt.commandId, receipt as CommandReceiptStore.CommandReceiptV2);
                return true;
              }),
        upsert: (receipt) =>
          failReceipts
            ? Effect.fail(
                new CommandReceiptStore.CommandReceiptStoreWriteError({
                  commandId: receipt.commandId as CommandId,
                  cause: new Error("db down"),
                }),
              )
            : Effect.sync(() => {
                persisted.set(receipt.commandId, receipt as CommandReceiptStore.CommandReceiptV2);
              }),
      });

      const threadManagementLayer = ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ remoteRoutes: routes }),
        ),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId,
                  deletedAt: null,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
                runs: [],
                providerThreads: [],
                providerTurns: [],
              } as unknown as OrchestrationV2ThreadProjection),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(receiptStoreLayer),
      );

      yield* Effect.gen(function* () {
        const tm = yield* ThreadManagementService.ThreadManagementService;

        // 1. No-op idle interrupt persists a receipt so replaying it later never stops a newer job.
        const noopCmdId = CommandId.make("cmd:idle-noop");
        const noopRes = yield* tm.interruptThread({ projectId, commandId: noopCmdId, threadId });
        expect(noopRes.type).toBe("no_active_run");
        expect(persisted.has(noopCmdId)).toBe(true);

        const p1 = yield* makeProxy("s-idle-sec-1");
        const rel1 = routes.bind(threadId, binding, p1);
        yield* Effect.promise(() =>
          p1.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "sleep" } },
          }),
        );
        rel1();

        const replayNoop = yield* tm.interruptThread({ projectId, commandId: noopCmdId, threadId });
        expect(replayNoop.type).toBe("no_active_run");
        expect(routes.hasPendingStop(threadId)).toBe(true);

        // 2. DispatchModeLimit escalation is refused under lock BEFORE stopping the pending remote job.
        const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
        const escalatedErr = yield* Effect.flip(
          tm
            .interruptThread({
              projectId,
              commandId: CommandId.make("cmd:mode-escalated"),
              threadId,
            })
            .pipe(
              Effect.provideService(DispatchModeLimit, {
                runtimeMode: "approval-required",
                interactionMode: "default",
                refused,
              }),
            ),
        );
        expect(escalatedErr._tag).toBe("OrchestratorThreadAboveModeLimitError");
        expect(yield* Ref.get(refused)).toEqual({
          threadId,
          mode: "runtime",
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        expect(routes.hasPendingStop(threadId)).toBe(true);

        // 3. Interrupting the fiber while remote stop is pending still finishes stop and records receipt uninterruptibly.
        const cancelCmdId = CommandId.make("cmd:uninterruptible-stop");
        observeBarrier = new Promise<void>((res) => {
          releaseObserve = res;
        });
        const fiber = yield* tm
          .interruptThread({ projectId, commandId: cancelCmdId, threadId })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => observeStartedPromise);
        const interruptFiber = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
        releaseObserve();
        yield* Fiber.await(interruptFiber);
        observeBarrier = undefined;
        expect(routes.hasPendingStop(threadId)).toBe(false);
        expect(persisted.has(cancelCmdId)).toBe(true);

        // 4. Receipt-store failures fail closed instead of silently proceeding.
        failReceipts = true;
        const dbErr = yield* Effect.flip(
          tm.interruptThread({ projectId, commandId: CommandId.make("cmd:db-fail"), threadId }),
        );
        expect(dbErr._tag).toBe("OrchestratorDispatchError");
        failReceipts = false;
      }).pipe(Effect.provide(threadManagementLayer));
    }),
);

it("bounds stop execution duration past the shared deadline", async () => {
  let observeCalls = 0;
  let stopCalls = 0;
  let fakeNowMs = 0;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNowMs);
  try {
    const proxy = await connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": "s-deadline-cap" } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        if (req.params?.name === "run_shell") {
          const jobId = String(req.params?.arguments?.command ?? "wc_job_cap_0");
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `pending\njob_id: ${jobId}\ncommand_execution_state: running`,
                },
              ],
            },
          });
        }
        if (req.params?.name === "stop_job") {
          stopCalls += 1;
          fakeNowMs += 450;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        }
        if (req.params?.name === "observe_jobs") {
          observeCalls += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: "running\ncommand_execution_state: running\n" }],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "running\n" }] },
        });
      },
      { stopTimeoutMs: 1_000 },
    );

    const routes = new RemoteRoutes();
    const thread = ThreadId.make("thread-deadline-cap");
    const rel = routes.bind(thread, binding, proxy);
    for (let i = 0; i < 6; i += 1) {
      await proxy.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: `wc_job_cap_${i}` } },
      });
    }
    const stopRes = await routes.prepareStop(thread);
    expect(stopRes.confirmed).toBe(false);
    expect(stopCalls).toBe(3);
    expect(observeCalls).toBe(0);

    // At exactly 1ms remaining budget, observe_jobs is clamped to 1ms (not forced up to 50ms).
    fakeNowMs = 999;
    let clampedObserveMs = false;
    const clampProxy = await connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": "s-clamp" } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        if (req.params?.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: "pending\njob_id: wc_job_clamp\ncommand_execution_state: running\n",
                },
              ],
            },
          });
        }
        if (req.params?.name === "observe_jobs") {
          await new Promise<void>((_, rej) => {
            if (init?.signal?.aborted) {
              clampedObserveMs = true;
              rej(new DOMException("Timed out", "TimeoutError"));
              return;
            }
            init?.signal?.addEventListener(
              "abort",
              () => {
                clampedObserveMs = true;
                rej(new DOMException("Timed out", "TimeoutError"));
              },
              { once: true },
            );
          });
        }
        if (req.params?.name === "stop_job") {
          fakeNowMs = 999;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000 },
    );
    fakeNowMs = 0;
    await clampProxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "c" } },
    });
    const stopClamped = await clampProxy.stopJobs();
    expect(stopClamped.confirmed).toBe(false);
    expect(clampedObserveMs).toBe(true);
    clampProxy.close();
    rel();
  } finally {
    nowSpy.mockRestore();
  }
});

it("ingests isError:true execute payloads accurately, persists truncated list_jobs uncertainty across retries, rejects contradictory rechecks, and caps global stop calls", async () => {
  // 1. isError:true with wc_job_* ID and active/nested-error states vs normal exit_code:1 failure.
  let executePayload: { text: string; isError: boolean } = {
    text: '{"success":false,"error":"exit","exit_code":1}',
    isError: true,
  };
  let listCalls = 0;
  const stoppedIds: string[] = [];
  const errProxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: {
          name?: string;
          arguments?: {
            command?: string;
            tool?: string;
            job_id?: string;
            items?: Array<{ job_id: string }>;
          };
        };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-iserror" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      if (req.params?.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            isError: executePayload.isError,
            content: [{ type: "text", text: executePayload.text }],
          },
        });
      }
      if (req.params?.name === "stop_job") {
        stoppedIds.push(String(req.params.arguments?.job_id ?? ""));
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (req.params?.name === "observe_jobs") {
        const id = req.params.arguments?.items?.[0]?.job_id ?? "";
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              { type: "text", text: `stopped\njob_id: ${id}\ncommand_execution_state: stopped\n` },
            ],
          },
        });
      }
      if (req.params?.name === "call_runtime_tool" && req.params.arguments?.tool === "list_jobs") {
        listCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "No jobs.\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000 },
  );
  await errProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "false" } },
  });
  expect(errProxy.hasPendingStopWork()).toBe(false);

  executePayload = {
    text: '{"output":{"job":{"status":"running"}}}',
    isError: true,
  };
  await errProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "wait" } },
  });
  expect(errProxy.hasPendingStopWork()).toBe(true);
  const stopNested = await errProxy.stopJobs();
  expect(stopNested.confirmed).toBe(true);
  expect(listCalls).toBe(1);

  executePayload = {
    text: "pending\njob_id: wc_job_err_1\ncommand_execution_state: running\n",
    isError: true,
  };
  await errProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "bg" } },
  });
  expect(errProxy.hasPendingStopWork()).toBe(true);
  const stopErrJob = await errProxy.stopJobs();
  expect(stopErrJob).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_err_1"],
  });
  expect(stoppedIds).toContain("wc_job_err_1");
  errProxy.close();

  // 2. Truncated list_jobs persists uncertainty across Stop retries; contradictory recheck unconfirms A.
  let round = 0;
  let mode: "truncated-retry" | "contradictory-recheck" = "truncated-retry";
  const retryProxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: {
          name?: string;
          arguments?: {
            command?: string;
            tool?: string;
            job_id?: string;
            items?: Array<{ job_id: string }>;
          };
        };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-retry-trunc" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      if (req.params?.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "pending\njob_id: wc_job_a\ncommand_execution_state: running\n",
              },
            ],
          },
        });
      }
      if (req.params?.name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (req.params?.name === "observe_jobs") {
        const id = req.params.arguments?.items?.[0]?.job_id ?? "";
        if (mode === "truncated-retry") {
          if (round === 1 && id === "wc_job_a") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: "" }], isError: true },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `stopped\njob_id: ${id}\ncommand_execution_state: stopped\n`,
                },
              ],
            },
          });
        }
        if (id === "wc_job_a") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: "stopped\njob_id: wc_job_a\ncommand_execution_state: stopped\n",
                },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "" }], isError: true },
        });
      }
      if (req.params?.name === "call_runtime_tool" && req.params.arguments?.tool === "list_jobs") {
        if (mode === "truncated-retry") {
          if (round === 1) {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                content: [{ type: "text", text: "wc_job_a | running\ntruncated: true\n" }],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                { type: "text", text: round === 2 ? "wc_job_b | running\n" : "No jobs.\n" },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "wc_job_a | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000 },
  );
  await retryProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "a" } },
  });
  round = 1;
  const s1 = await retryProxy.stopJobs();
  expect(s1.confirmed).toBe(false);
  round = 2;
  const s2 = await retryProxy.stopJobs();
  expect(s2.confirmed).toBe(true);
  expect(s2.stoppedJobIds).toContain("wc_job_b");
  retryProxy.close();

  // Contradictory recheck: observe_jobs marked A stopped, list_jobs still says A running -> confirmed must be false.
  mode = "contradictory-recheck";
  const contraProxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: {
          name?: string;
          arguments?: {
            command?: string;
            tool?: string;
            job_id?: string;
            items?: Array<{ job_id: string }>;
          };
        };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-contra" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      if (req.params?.name === "run_shell") {
        const jobId = String(req.params.arguments?.command ?? "wc_job_a");
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: `pending\njob_id: ${jobId}\ncommand_execution_state: running\n`,
              },
            ],
          },
        });
      }
      if (req.params?.name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (req.params?.name === "observe_jobs") {
        const id = req.params.arguments?.items?.[0]?.job_id ?? "";
        if (id === "wc_job_a") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: "stopped\njob_id: wc_job_a\ncommand_execution_state: stopped\n",
                },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "" }], isError: true },
        });
      }
      if (req.params?.name === "call_runtime_tool" && req.params.arguments?.tool === "list_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "wc_job_a | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_000 },
  );
  await contraProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "wc_job_a" } },
  });
  await contraProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "wc_job_b" } },
  });
  const contraStop = await contraProxy.stopJobs();
  expect(contraStop.confirmed).toBe(false);
  expect(contraStop.stoppedJobIds).not.toContain("wc_job_a");
  contraProxy.close();

  // 3. Global MAX_STOP_TARGETS caps total stop_job calls across discovery passes at 64.
  let globalStopCalls = 0;
  let injectedExtra = false;
  const cap64Proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: {
          name?: string;
          arguments?: {
            command?: string;
            tool?: string;
            job_id?: string;
            items?: Array<{ job_id: string }>;
          };
        };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-cap-64" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      if (req.params?.name === "run_shell") {
        const jobId = String(req.params.arguments?.command ?? "wc_job_g_0");
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: `pending\njob_id: ${jobId}\ncommand_execution_state: running\n`,
              },
            ],
          },
        });
      }
      if (req.params?.name === "stop_job") {
        globalStopCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (req.params?.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "" }], isError: true },
        });
      }
      if (req.params?.name === "call_runtime_tool" && req.params.arguments?.tool === "list_jobs") {
        if (!injectedExtra) {
          injectedExtra = true;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "wc_job_g_extra | running\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "No jobs.\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 5_000 },
  );
  for (let i = 0; i < 64; i += 1) {
    await cap64Proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: `wc_job_g_${i}` } },
    });
  }
  const stop64 = await cap64Proxy.stopJobs();
  expect(stop64.confirmed).toBe(false);
  expect(globalStopCalls).toBe(64);
  cap64Proxy.close();

  // Truncated postSettle scan removes contradicted IDs from stoppedJobIds, preserves both in activeJobIds, and stays unconfirmed.
  let psExecStarted!: () => void;
  const psExecStartedPromise = new Promise<void>((res) => {
    psExecStarted = res;
  });
  let resolvePsExec!: () => void;
  let psListCount = 0;
  let psLate: Promise<unknown> | undefined;
  const psProxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          },
          { headers: { "mcp-session-id": "s-postsettle-trunc" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list")
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      if (req.params?.name === "run_shell") {
        const cmd = String(req.params.arguments?.command ?? "");
        if (cmd === "wc_job_ps_late") {
          await new Promise<void>((res) => {
            resolvePsExec = res;
            psExecStarted();
          });
          throw new Error("late execute aborted");
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "pending\njob_id: wc_job_ps_a\ncommand_execution_state: running\n",
              },
            ],
          },
        });
      }
      if (req.params?.name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      if (req.params?.name === "observe_jobs") {
        resolvePsExec?.();
        await psLate?.catch(() => undefined);
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: "stopped\njob_id: wc_job_ps_a\ncommand_execution_state: stopped\n",
              },
            ],
          },
        });
      }
      if (req.params?.name === "call_runtime_tool" && req.params.arguments?.tool === "list_jobs") {
        psListCount += 1;
        if (psListCount === 1) {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  jobs: [
                    { job_id: "wc_job_ps_a", status: "running" },
                    { job_id: "wc_job_ps_b", status: "running" },
                  ],
                  truncated: true,
                }),
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "==> query 0\n" }] },
      });
    },
    { stopTimeoutMs: 1_200 },
  );
  await psProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "wc_job_ps_a" } },
  });
  psLate = psProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "wc_job_ps_late" } },
  });
  await psExecStartedPromise;
  psProxy.fenceStop();
  const stopPs = await psProxy.stopJobs();
  await expect(psLate).rejects.toThrow();
  expect(stopPs.confirmed).toBe(false);
  expect(stopPs.stoppedJobIds).not.toContain("wc_job_ps_a");
  expect(psProxy.exportPendingState().activeJobIds).toEqual(
    expect.arrayContaining(["wc_job_ps_a", "wc_job_ps_b"]),
  );
  psProxy.close();
});

effectIt.effect(
  "prevents replay of under-lock idle->active race, write-failed receipt, and concurrent cross-thread commandId reuse",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("p-cmd-lock");
      const t1 = ThreadId.make("thread-cmd-1");
      const t2 = ThreadId.make("thread-cmd-2");
      const t3 = ThreadId.make("thread-cmd-queued");
      const activeRunB = RunId.make("run-active-b");
      const routes = new RemoteRoutes();
      const persisted = new Map<CommandId, CommandReceiptStore.CommandReceiptV2>();
      const persistedProjects = new Map<CommandId, CommandReceiptStore.ProjectCommandReceiptV2>();
      const interruptedRuns: RunId[] = [];
      const cancelledQueuedRuns: RunId[] = [];
      const stoppedProjects: string[] = [];
      let failWriteOnly = false;
      let failUpsertOnly = false;
      let t1Runs: Array<{
        id: RunId;
        ordinal: number;
        status: "running" | "completed" | "queued";
      }> = [];
      let t3Runs: Array<{
        id: RunId;
        ordinal: number;
        status: "running" | "completed" | "queued";
      }> = [];
      let injectRaceOnSecondRead = false;
      let t1ReadCount = 0;

      const makeRemoteStopProxy = (sessionId: string) =>
        Effect.promise(() =>
          connectWorkspace(
            binding,
            "tok",
            async (_url, init) => {
              const req = JSON.parse(String(init?.body ?? "{}")) as {
                id?: number;
                method: string;
                params?: { name?: string; arguments?: Record<string, unknown> };
              };
              if (req.method === "initialize") {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: req.id,
                    result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                  },
                  { headers: { "mcp-session-id": sessionId } },
                );
              }
              if (req.method === "notifications/initialized")
                return new Response(null, { status: 202 });
              if (req.method === "tools/list")
                return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
              if (req.params?.name === "run_shell") {
                const jobId = String(req.params.arguments?.command ?? "wc_job_t");
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: `pending\njob_id: ${jobId}\ncommand_execution_state: running\n`,
                      },
                    ],
                  },
                });
              }
              if (req.params?.name === "stop_job") {
                stoppedProjects.push(String(req.params.arguments?.job_id ?? ""));
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { content: [{ type: "text", text: "stop_effect: requested" }] },
                });
              }
              if (req.params?.name === "observe_jobs") {
                const jobId = String(
                  (req.params.arguments?.items as Array<{ job_id: string }> | undefined)?.[0]
                    ?.job_id ?? "",
                );
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: `stopped\njob_id: ${jobId}\ncommand_execution_state: stopped\n`,
                      },
                    ],
                  },
                });
              }
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: "==> query 0\n" }] },
              });
            },
            { stopTimeoutMs: 1_000 },
          ),
        );

      const receiptLayer = Layer.mock(CommandReceiptStore.CommandReceiptStoreV2)({
        getByCommandId: (commandId) =>
          Effect.succeed(Option.fromUndefinedOr(persisted.get(commandId))),
        getProjectByCommandId: (commandId) =>
          Effect.succeed(Option.fromUndefinedOr(persistedProjects.get(commandId))),
        insertIfAbsent: (receipt) =>
          failWriteOnly
            ? Effect.fail(
                new CommandReceiptStore.CommandReceiptStoreWriteError({
                  commandId: receipt.commandId as CommandId,
                  cause: new Error("write down"),
                }),
              )
            : Effect.sync(() => {
                if (persisted.has(receipt.commandId) || persistedProjects.has(receipt.commandId)) {
                  return false;
                }
                persisted.set(receipt.commandId, receipt as CommandReceiptStore.CommandReceiptV2);
                return true;
              }),
        upsert: (receipt) =>
          failUpsertOnly
            ? Effect.fail(
                new CommandReceiptStore.CommandReceiptStoreWriteError({
                  commandId: receipt.commandId as CommandId,
                  cause: new Error("upsert down"),
                }),
              )
            : Effect.sync(() => {
                persisted.set(receipt.commandId, receipt as CommandReceiptStore.CommandReceiptV2);
              }),
      });

      const tmLayer = ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ remoteRoutes: routes }),
        ),
        Layer.provide(
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: (threadId) =>
              Effect.sync(() => {
                if (threadId === t1) {
                  t1ReadCount += 1;
                  if (injectRaceOnSecondRead && t1ReadCount === 2) {
                    t1Runs = [{ id: activeRunB, ordinal: 2, status: "running" }];
                  }
                }
                const runs = threadId === t1 ? t1Runs : threadId === t3 ? t3Runs : [];
                return {
                  thread: {
                    id: threadId,
                    projectId,
                    deletedAt: null,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  },
                  runs,
                  providerThreads: [],
                  providerTurns: [],
                } as unknown as OrchestrationV2ThreadProjection;
              }),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "queued-run.cancel") {
                  cancelledQueuedRuns.push(command.runId);
                  persisted.set(command.commandId, {
                    commandId: command.commandId,
                    threadId: command.threadId,
                    commandType: "queued-run.cancel",
                    acceptedAt: DateTime.makeUnsafe("2026-12-16T00:00:00Z"),
                    resultSequence: NonNegativeInt.make(1),
                    status: "accepted",
                    error: null,
                  });
                } else if (command.type === "run.interrupt") {
                  interruptedRuns.push(command.runId);
                }
                return { sequence: NonNegativeInt.make(1), storedEvents: [] };
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(receiptLayer),
      );

      yield* Effect.gen(function* () {
        const tm = yield* ThreadManagementService.ThreadManagementService;

        // 1. Under-lock idle->active race records receipt so replay skips run.interrupt on run B.
        const cmdRace = CommandId.make("cmd:race-noop");
        injectRaceOnSecondRead = true;
        t1ReadCount = 0;
        const raceRes = yield* tm.interruptThread({ projectId, commandId: cmdRace, threadId: t1 });
        injectRaceOnSecondRead = false;
        expect(raceRes.type).toBe("no_active_run");
        expect(persisted.has(cmdRace)).toBe(true);
        const replayAfterRace = yield* tm.interruptThread({
          projectId,
          commandId: cmdRace,
          threadId: t1,
        });
        expect(replayAfterRace.type).toBe("no_active_run");
        expect(interruptedRuns).toEqual([]);
        t1Runs = [];

        // 2a. Pre-stop reservation failure rejects BEFORE issuing remote stop, allowing clean retry once recovered.
        const pWrite = yield* makeRemoteStopProxy("s-write-fail");
        const relWrite = routes.bind(t1, binding, pWrite);
        yield* Effect.promise(() =>
          pWrite.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_wfail" } },
          }),
        );
        relWrite();
        stoppedProjects.length = 0;
        const cmdWriteFail = CommandId.make("cmd:write-fail");
        failWriteOnly = true;
        const writeErr = yield* Effect.flip(
          tm.interruptThread({ projectId, commandId: cmdWriteFail, threadId: t1 }),
        );
        expect(writeErr._tag).toBe("OrchestratorDispatchError");
        expect(stoppedProjects).toEqual([]);
        expect(routes.hasPendingStop(t1)).toBe(true);
        failWriteOnly = false;
        const healedAfterReserveFail = yield* tm.interruptThread({
          projectId,
          commandId: cmdWriteFail,
          threadId: t1,
        });
        expect(healedAfterReserveFail.type).toBe("no_active_run");
        expect(stoppedProjects).toEqual(["wc_job_wfail"]);
        expect(routes.hasPendingStop(t1)).toBe(false);
        expect(persisted.get(cmdWriteFail)?.status).toBe("accepted");

        // 2b. Failed post-stop upsert still leaves durable pending reservation so even a reconstructed service blocks replay onto run B.
        const pUpsertFail = yield* makeRemoteStopProxy("s-upsert-fail");
        const relUpsertFail = routes.bind(t1, binding, pUpsertFail);
        yield* Effect.promise(() =>
          pUpsertFail.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_ufail" } },
          }),
        );
        relUpsertFail();
        const cmdUpsertFail = CommandId.make("cmd:upsert-fail");
        failUpsertOnly = true;
        const upsertErr = yield* Effect.flip(
          tm.interruptThread({ projectId, commandId: cmdUpsertFail, threadId: t1 }),
        );
        expect(upsertErr._tag).toBe("OrchestratorDispatchError");
        expect(routes.hasPendingStop(t1)).toBe(false);
        expect(persisted.get(cmdUpsertFail)?.status).toBe("rejected");
        failUpsertOnly = false;

        t1Runs = [{ id: activeRunB, ordinal: 3, status: "running" }];
        const sameInstanceReplay = yield* tm.interruptThread({
          projectId,
          commandId: cmdUpsertFail,
          threadId: t1,
        });
        expect(sameInstanceReplay.type).toBe("no_active_run");
        expect(interruptedRuns).toEqual([]);
        expect(persisted.get(cmdUpsertFail)?.status).toBe("accepted");

        // Now verify service reconstruction directly from durable pending reservation row (no in-memory map).
        t1Runs = [];
        const pCrashSim = yield* makeRemoteStopProxy("s-crash-sim");
        const relCrashSim = routes.bind(t1, binding, pCrashSim);
        yield* Effect.promise(() =>
          pCrashSim.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_crash_sim" } },
          }),
        );
        relCrashSim();
        const cmdCrashReplay = CommandId.make("cmd:crash-replay");
        failUpsertOnly = true;
        const crashErr = yield* Effect.flip(
          tm.interruptThread({ projectId, commandId: cmdCrashReplay, threadId: t1 }),
        );
        expect(crashErr._tag).toBe("OrchestratorDispatchError");
        // Keep upsert down until the simulated restart so write-back does not finalize cmdCrashReplay pre-crash.
        for (let i = 0; i < 4_105; i += 1) {
          yield* tm.interruptThread({
            projectId,
            commandId: CommandId.make(`cmd:evict-${i}`),
            threadId: t2,
          });
        }
        failUpsertOnly = false;
        t1Runs = [{ id: activeRunB, ordinal: 3, status: "running" }];
        const freshPreRunLayer = Layer.fresh(
          Layer.fresh(ThreadManagementService.layer).pipe(
            Layer.provide(
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                remoteRoutes: new RemoteRoutes(),
              }),
            ),
            Layer.provide(
              Layer.mock(Orchestrator.OrchestratorV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: {
                      id: t1,
                      projectId,
                      deletedAt: null,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                    runs: [{ id: activeRunB, ordinal: 3, status: "running" }],
                    providerThreads: [],
                    providerTurns: [],
                  } as unknown as OrchestrationV2ThreadProjection),
                dispatch: (command) =>
                  Effect.sync(() => {
                    if (command.type === "run.interrupt") interruptedRuns.push(command.runId);
                    return { sequence: NonNegativeInt.make(1), storedEvents: [] };
                  }),
              }),
            ),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(receiptLayer),
          ),
        );
        yield* Effect.gen(function* () {
          const restartedTm = yield* ThreadManagementService.ThreadManagementService;
          const postCrashReplayErr = yield* Effect.flip(
            restartedTm.interruptThread({
              projectId,
              commandId: cmdCrashReplay,
              threadId: t1,
            }),
          );
          expect(postCrashReplayErr._tag).toBe("OrchestratorDispatchError");
          expect(interruptedRuns).toEqual([]);
          expect(persisted.get(cmdCrashReplay)?.status).toBe("rejected");
        }).pipe(Effect.provide(freshPreRunLayer));
        t1Runs = [];

        // 3. Concurrent cross-thread reuse stops at most one thread and rejects the second with ConflictError.
        const pConc1 = yield* makeRemoteStopProxy("s-conc-1");
        const relC1 = routes.bind(t1, binding, pConc1);
        yield* Effect.promise(() =>
          pConc1.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_c1" } },
          }),
        );
        relC1();
        const binding2: RemoteBinding = {
          ...binding,
          remoteProject: "agent:seattle:second-project",
        };
        const pConc2 = yield* makeRemoteStopProxy("s-conc-2");
        const relC2 = routes.bind(t2, binding2, pConc2);
        yield* Effect.promise(() =>
          pConc2.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_c2" } },
          }),
        );
        relC2();
        stoppedProjects.length = 0;
        const cmdShared = CommandId.make("cmd:shared-cross-thread");
        const results = yield* Effect.all(
          [
            tm
              .interruptThread({ projectId, commandId: cmdShared, threadId: t1 })
              .pipe(Effect.result),
            tm
              .interruptThread({ projectId, commandId: cmdShared, threadId: t2 })
              .pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        expect(stoppedProjects).toHaveLength(1);
        const failures = results.filter((r) => r._tag === "Failure");
        expect(failures).toHaveLength(1);
        expect((failures[0] as { failure: { _tag: string } }).failure._tag).toBe(
          "OrchestratorCommandIdConflictError",
        );

        // 4. Unconfirmed idle stop cannot be replayed to interrupt/cancel newly queued/active runs or reused across threads.
        let unconfirmedStopRelease!: () => void;
        const pUnconfirmed = yield* Effect.promise(() =>
          connectWorkspace(
            binding,
            "tok",
            async (_url, init) => {
              const req = JSON.parse(String(init?.body ?? "{}")) as {
                id?: number;
                method: string;
                params?: { name?: string };
              };
              if (req.method === "initialize") {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: req.id,
                    result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                  },
                  { headers: { "mcp-session-id": "s-pending-stop" } },
                );
              }
              if (req.method === "notifications/initialized")
                return new Response(null, { status: 202 });
              if (req.method === "tools/list")
                return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
              if (req.params?.name === "run_shell") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: "pending\njob_id: wc_job_unconf\ncommand_execution_state: running\n",
                      },
                    ],
                  },
                });
              }
              if (req.params?.name === "stop_job") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { content: [{ type: "text", text: "stop_effect: requested" }] },
                });
              }
              if (req.params?.name === "observe_jobs") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: "running\njob_id: wc_job_unconf\ncommand_execution_state: running\n",
                      },
                    ],
                  },
                });
              }
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: "==> query 0\n" }] },
              });
            },
            { stopTimeoutMs: 1_000 },
          ),
        );
        unconfirmedStopRelease = routes.bind(t1, binding, pUnconfirmed);
        yield* Effect.promise(() =>
          pUnconfirmed.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_unconf" } },
          }),
        );
        unconfirmedStopRelease();
        const cmdPendingReplay = CommandId.make("cmd:pending-stop-replay");
        const firstUnconf = yield* Effect.flip(
          tm.interruptThread({ projectId, commandId: cmdPendingReplay, threadId: t1 }),
        );
        expect(firstUnconf._tag).toBe("OrchestratorDispatchError");
        expect(persisted.get(cmdPendingReplay)?.status).toBe("rejected");
        // Cross-thread reuse of the unconfirmed commandId fails with ConflictError.
        const crossThreadPending = yield* Effect.flip(
          tm.interruptThread({ projectId, commandId: cmdPendingReplay, threadId: t2 }),
        );
        expect(crossThreadPending._tag).toBe("OrchestratorCommandIdConflictError");
        // Replaying against a newer active run or queued-run.cancel fails cleanly with the durable rejected receipt.
        t1Runs = [{ id: activeRunB, ordinal: 4, status: "running" }];
        const replayOntoNewRun = yield* Effect.flip(
          tm.interruptThread({
            projectId,
            commandId: cmdPendingReplay,
            threadId: t1,
          }),
        );
        expect(replayOntoNewRun._tag).toBe("OrchestratorDispatchError");
        expect(interruptedRuns).toEqual([]);
        const dispatchCancelReuse = yield* Effect.flip(
          tm.dispatch({
            type: "queued-run.cancel",
            commandId: cmdPendingReplay,
            threadId: t1,
            runId: activeRunB,
          }),
        );
        expect(dispatchCancelReuse._tag).toBe("OrchestratorDispatchError");

        // Even after rebuilding a fresh ThreadManagementService instance (no in-memory map), durable rejected receipt blocks replay.
        const freshTmLayer = Layer.fresh(
          Layer.fresh(ThreadManagementService.layer).pipe(
            Layer.provide(
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                remoteRoutes: new RemoteRoutes(),
              }),
            ),
            Layer.provide(
              Layer.mock(Orchestrator.OrchestratorV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: {
                      id: t1,
                      projectId,
                      deletedAt: null,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                    runs: [{ id: activeRunB, ordinal: 4, status: "running" }],
                    providerThreads: [],
                    providerTurns: [],
                  } as unknown as OrchestrationV2ThreadProjection),
                dispatch: (command) =>
                  Effect.sync(() => {
                    if (command.type === "run.interrupt") interruptedRuns.push(command.runId);
                    return { sequence: NonNegativeInt.make(1), storedEvents: [] };
                  }),
              }),
            ),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(receiptLayer),
          ),
        );
        yield* Effect.gen(function* () {
          const restartedTm = yield* ThreadManagementService.ThreadManagementService;
          const postRestartReplay = yield* Effect.flip(
            restartedTm.interruptThread({
              projectId,
              commandId: cmdPendingReplay,
              threadId: t1,
            }),
          );
          expect(postRestartReplay._tag).toBe("OrchestratorDispatchError");
          expect(interruptedRuns).toEqual([]);
        }).pipe(Effect.provide(freshTmLayer));

        t1Runs = [];
        expect(routes.hasPendingStop(t1)).toBe(true);

        // 5. Concurrent queued-run.cancel and interruptThread sharing one commandId serialize under withCommandIdLock.
        const queuedRun = RunId.make("run-queued-1");
        const activeRunT3 = RunId.make("run-active-t3");
        t3Runs = [
          { id: activeRunT3, ordinal: 1, status: "running" },
          { id: queuedRun, ordinal: 2, status: "queued" },
        ];
        const cmdQueuedConcurrent = CommandId.make("cmd:queued-concurrent");
        const queuedConcurrentResults = yield* Effect.all(
          [
            tm
              .interruptThread({
                projectId,
                commandId: cmdQueuedConcurrent,
                threadId: t3,
                runId: queuedRun,
              })
              .pipe(Effect.result),
            tm
              .interruptThread({ projectId, commandId: cmdQueuedConcurrent, threadId: t3 })
              .pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        expect(cancelledQueuedRuns).toEqual([queuedRun]);
        expect(interruptedRuns).toEqual([]);
        const queuedOk = queuedConcurrentResults.filter((r) => r._tag === "Success");
        const queuedErr = queuedConcurrentResults.filter((r) => r._tag === "Failure");
        expect(queuedOk).toHaveLength(1);
        expect(queuedErr).toHaveLength(1);
        expect((queuedErr[0] as { failure: { _tag: string } }).failure._tag).toBe(
          "OrchestratorDispatchError",
        );

        // 6. Existing project-scoped receipt blocks idle remote stop before issuing any remote stop call.
        const t4 = ThreadId.make("thread-cmd-proj-collision");
        const pProj = yield* makeRemoteStopProxy("s-proj-col");
        const relProj = routes.bind(
          t4,
          { ...binding, remoteProject: "agent:seattle:proj-collision" },
          pProj,
        );
        yield* Effect.promise(() =>
          pProj.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_proj_col" } },
          }),
        );
        relProj();
        const cmdProjCollision = CommandId.make("cmd:project-collision");
        persistedProjects.set(cmdProjCollision, {
          commandId: cmdProjCollision,
          projectId,
          commandType: "project.create",
          acceptedAt: DateTime.makeUnsafe("2026-12-16T00:00:00Z"),
          resultSequence: NonNegativeInt.make(1),
          status: "accepted",
          error: null,
        });
        stoppedProjects.length = 0;
        const projColErr = yield* Effect.flip(
          tm.interruptThread({ projectId, commandId: cmdProjCollision, threadId: t4 }),
        );
        expect(projColErr._tag).toBe("OrchestratorDispatchError");
        expect(stoppedProjects).toEqual([]);
        expect(routes.hasPendingStop(t4)).toBe(true);
      }).pipe(Effect.provide(tmLayer));
    }),
);

it("treats malformed JSON-RPC error envelopes and empty execute results as ambiguous uncertain work", async () => {
  const routes = new RemoteRoutes();
  const thread1 = ThreadId.make("thread-malformed-rpc-1");
  const thread2 = ThreadId.make("thread-malformed-rpc-2");
  let listJobsCalls = 0;
  let mode:
    | "error-null-with-result"
    | "error-null"
    | "error-empty-object"
    | "empty-execute-result"
    | "empty-json-execute-result" = "error-null-with-result";

  const makeProxy = async (sessionId: string) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              tools: [
                ...ALL_TOOLS,
                {
                  name: "edit_project_files",
                  inputSchema: { type: "object", properties: { project: { type: "string" } } },
                },
              ],
            },
          });
        }
        if (req.params?.name === "run_shell") {
          if (mode === "error-null-with-result") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: "pending\njob_id: wc_job_ambig\ncommand_execution_state: running\n",
                  },
                ],
              },
              error: null,
            });
          }
          if (mode === "empty-execute-result") {
            return Response.json({ jsonrpc: "2.0", id: req.id, result: {} });
          }
          if (mode === "empty-json-execute-result") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: { content: [{ type: "text", text: "{}" }] },
            });
          }
        }
        if (req.params?.name === "edit_project_files") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            error: mode === "error-empty-object" ? {} : null,
          });
        }
        if (
          req.params?.name === "call_runtime_tool" &&
          req.params.arguments?.tool === "list_jobs"
        ) {
          listJobsCalls += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 2_000 },
    );

  // 1. Contradictory { result, error: null } must reject ambiguously AND keep uncertainExecute true until grace + probe.
  let virtualNow = 10_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    const proxy1 = await makeProxy("s-ambig-1");
    await expect(
      proxy1.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "x" } },
      }),
    ).rejects.toThrow(/denied or unavailable/i);
    expect(proxy1.hasPendingStopWork()).toBe(true);
    listJobsCalls = 0;
    expect((await proxy1.stopJobs()).confirmed).toBe(false);
    expect(listJobsCalls).toBe(1);
    virtualNow += 2_500;
    expect((await proxy1.stopJobs()).confirmed).toBe(true);
    expect(listJobsCalls).toBe(2);

    // 2. Empty `result: {}` and `"{}"` execute envelopes preserve uncertainExecute until `list_jobs`.
    mode = "empty-execute-result";
    await proxy1.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "empty-obj" } },
    });
    expect(proxy1.hasPendingStopWork()).toBe(true);
    expect((await proxy1.stopJobs()).confirmed).toBe(true);
    expect(listJobsCalls).toBe(3);

    mode = "empty-json-execute-result";
    await proxy1.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "empty-json" } },
    });
    expect(proxy1.hasPendingStopWork()).toBe(true);
    expect((await proxy1.stopJobs()).confirmed).toBe(true);
    expect(listJobsCalls).toBe(4);
    proxy1.close();

    // 3. `error: null` and `error: {}` on edit_project_files keep writer exclusion locked until grace + recovery.
    for (const editMode of ["error-null", "error-empty-object"] as const) {
      mode = editMode;
      const editProxy = await makeProxy(`s-${editMode}`);
      const rel = routes.bind(thread1, binding, editProxy);
      await expect(
        editProxy.handle({
          method: "tools/call",
          params: { name: "edit_project_files", arguments: {} },
        }),
      ).rejects.toThrow(/denied or unavailable/i);
      expect(editProxy.hasPendingStopWork()).toBe(true);
      rel();
      expect(() => routes.bind(thread2, binding, editProxy)).toThrow(/busy/i);
      const stopDuringGrace = await routes.prepareStop(thread1);
      expect(stopDuringGrace.confirmed).toBe(false);
      virtualNow += 5_000;
      const stopRes = await routes.prepareStop(thread1);
      expect(stopRes.confirmed).toBe(true);
      expect(editProxy.hasPendingStopWork()).toBe(false);
      editProxy.close();
    }
  } finally {
    nowSpy.mockRestore();
  }
});

it("retains writer exclusion on ambiguous/leading-newline/truncated execute outputs, strict jsonrpc 2.0 violations, and queued FIFO order", async () => {
  const routes = new RemoteRoutes();
  const thread1 = ThreadId.make("thread-ambig-exec-1");
  const thread2 = ThreadId.make("thread-ambig-exec-2");
  const editOrder: string[] = [];
  const stoppedIds: string[] = [];
  let releaseFirstEdit!: () => void;
  let firstEditEntered!: () => void;
  const firstEditEnteredPromise = new Promise<void>((res) => {
    firstEditEntered = res;
  });
  let mode:
    | "leading-newline-running"
    | "truncated-json"
    | "missing-jsonrpc"
    | "jsonrpc-1"
    | "error-false"
    | "error-float-code"
    | "fifo-edits" = "leading-newline-running";

  const makeProxy = async (sessionId: string) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              tools: [
                ...ALL_TOOLS,
                {
                  name: "edit_project_files",
                  inputSchema: {
                    type: "object",
                    properties: { project: { type: "string" }, content: { type: "string" } },
                  },
                },
              ],
            },
          });
        }
        if (req.params?.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text:
                    mode === "leading-newline-running"
                      ? "\npending\njob_id: wc_job_bg\ncommand_execution_state: running\n"
                      : '{"status":"running",',
                },
              ],
            },
          });
        }
        if (req.params?.name === "edit_project_files") {
          if (mode === "missing-jsonrpc") {
            return Response.json({
              id: req.id,
              result: { content: [{ type: "text", text: "ok" }] },
            });
          }
          if (mode === "jsonrpc-1") {
            return Response.json({
              jsonrpc: "1.0",
              id: req.id,
              result: { content: [{ type: "text", text: "ok" }] },
            });
          }
          if (mode === "error-false") {
            return Response.json({ jsonrpc: "2.0", id: req.id, error: false });
          }
          if (mode === "error-float-code") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              error: { code: 1.5, message: "bad code" },
            });
          }
          const tag = String(req.params.arguments?.content ?? "");
          editOrder.push(tag);
          if (tag === "M0") {
            firstEditEntered();
            await new Promise<void>((res) => {
              releaseFirstEdit = res;
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: `edited ${tag}` }] },
          });
        }
        if (
          req.params?.name === "call_runtime_tool" &&
          req.params.arguments?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: stoppedIds.includes("wc_job_bg")
                    ? "No jobs.\n"
                    : "wc_job_bg | running | sleep 30\nproject: agent:seattle:renewal-radar",
                },
              ],
            },
          });
        }
        if (req.params?.name === "stop_job") {
          const id = String(req.params.arguments?.job_id ?? "");
          stoppedIds.push(id);
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        }
        if (req.params?.name === "observe_jobs") {
          const id = String(
            (req.params.arguments?.items as Array<{ job_id: string }> | undefined)?.[0]?.job_id ??
              "",
          );
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `stopped\njob_id: ${id}\ncommand_execution_state: stopped\n`,
                },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "==> query 0\n" }] },
        });
      },
      { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 2_000 },
    );

  // 1. Leading newline / truncated JSON execute outputs keep exclusion until stopped via list_jobs.
  for (const execMode of ["leading-newline-running", "truncated-json"] as const) {
    mode = execMode;
    stoppedIds.length = 0;
    const pExec = await makeProxy(`s-${execMode}`);
    const rel = routes.bind(thread1, binding, pExec);
    await pExec.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: execMode } },
    });
    expect(pExec.hasPendingStopWork()).toBe(true);
    rel();
    expect(() => routes.bind(thread2, binding, pExec)).toThrow(/busy/i);
    const stopRes = await routes.prepareStop(thread1);
    expect(stopRes.confirmed).toBe(true);
    if (execMode === "leading-newline-running") {
      expect(stoppedIds).toContain("wc_job_bg");
    }
    pExec.close();
  }

  // 2. Missing jsonrpc, jsonrpc: "1.0", error: false, and non-integer error code keep exclusion.
  let virtualNow = 20_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    for (const badRpcMode of [
      "missing-jsonrpc",
      "jsonrpc-1",
      "error-false",
      "error-float-code",
    ] as const) {
      mode = badRpcMode;
      const badProxy = await makeProxy(`s-${badRpcMode}`);
      const rel = routes.bind(thread1, binding, badProxy);
      await expect(
        badProxy.handle({
          method: "tools/call",
          params: { name: "edit_project_files", arguments: { content: "x" } },
        }),
      ).rejects.toThrow(/denied or unavailable/i);
      expect(badProxy.hasPendingStopWork()).toBe(true);
      rel();
      expect(() => routes.bind(thread2, binding, badProxy)).toThrow(/busy/i);
      expect((await routes.prepareStop(thread1)).confirmed).toBe(false);
      virtualNow += 5_000;
      expect((await routes.prepareStop(thread1)).confirmed).toBe(true);
      badProxy.close();
    }
  } finally {
    nowSpy.mockRestore();
  }

  // 3. Queued waiter B acquires write slot ahead of newcomer C arriving when M0 resolves.
  mode = "fifo-edits";
  const fifoProxy = await makeProxy("s-fifo");
  const editM0 = fifoProxy.handle({
    method: "tools/call",
    params: { name: "edit_project_files", arguments: { content: "M0" } },
  });
  await firstEditEnteredPromise;
  const editB = fifoProxy.handle({
    method: "tools/call",
    params: { name: "edit_project_files", arguments: { content: "B" } },
  });
  await Promise.resolve();
  releaseFirstEdit();
  const editC = fifoProxy.handle({
    method: "tools/call",
    params: { name: "edit_project_files", arguments: { content: "C" } },
  });
  await Promise.all([editM0, editB, editC]);
  expect(editOrder).toEqual(["M0", "B", "C"]);
  fifoProxy.close();
});

effectIt.live(
  "enforces target run ownership on SQLite idle interrupt recovery and pre-admission reservation for thread.stop",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("p-sqlite-stop");
      const stoppedJobs: string[] = [];

      const makeJobProxy = (jobId: string, sessionId: string) =>
        Effect.promise(() =>
          connectWorkspace(
            binding,
            "tok",
            async (_url, init) => {
              const req = JSON.parse(String(init?.body ?? "{}")) as {
                id?: number;
                method: string;
                params?: { name?: string; arguments?: Record<string, unknown> };
              };
              if (req.method === "initialize") {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: req.id,
                    result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                  },
                  { headers: { "mcp-session-id": sessionId } },
                );
              }
              if (req.method === "notifications/initialized") {
                return new Response(null, { status: 202 });
              }
              if (req.method === "tools/list") {
                return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
              }
              if (req.params?.name === "run_shell") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: `pending\njob_id: ${jobId}\ncommand_execution_state: running\n`,
                      },
                    ],
                  },
                });
              }
              if (req.params?.name === "stop_job") {
                stoppedJobs.push(String(req.params.arguments?.job_id ?? ""));
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { content: [{ type: "text", text: "stop_effect: requested" }] },
                });
              }
              if (req.params?.name === "observe_jobs") {
                const observedId = String(
                  (req.params.arguments?.items as Array<{ job_id: string }> | undefined)?.[0]
                    ?.job_id ?? "",
                );
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: `stopped\njob_id: ${observedId}\ncommand_execution_state: stopped\n`,
                      },
                    ],
                  },
                });
              }
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: "==> query 0\n" }] },
              });
            },
            { stopTimeoutMs: 1_000 },
          ),
        );

      // 1. Real SQLite idle interrupt recovery: after Run A's reservation upsert fails and Run B completes with wc_job_B,
      //    retrying A's commandId (without runId) after reconstructing ThreadManagementService refuses to stop wc_job_B.
      const dbIdle = SqlitePersistence.layerMemory;
      const sharedIdleLayer = Layer.fresh(
        CommandReceiptStore.layer.pipe(Layer.provideMerge(dbIdle)),
      );
      const tIdle = ThreadId.make("thread-idle-target-run");
      const runA = RunId.make("run-idle-a");
      const runB = RunId.make("run-idle-b");
      let currentIdleRuns: Array<{
        id: RunId;
        ordinal: number;
        status: "running" | "completed" | "queued" | "cancelled";
        startedAt?: unknown;
      }> = [{ id: runA, ordinal: 1, status: "completed", startedAt: "2026-12-16T00:00:00Z" }];
      const routes1 = new RemoteRoutes();
      const routes2 = new RemoteRoutes();

      const makeIdleTmLayer = (
        routes: RemoteRoutes,
        receiptsService: CommandReceiptStore.CommandReceiptStoreV2["Service"],
      ) =>
        Layer.fresh(
          Layer.fresh(ThreadManagementService.layer).pipe(
            Layer.provide(
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ remoteRoutes: routes }),
            ),
            Layer.provide(
              Layer.mock(Orchestrator.OrchestratorV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: {
                      id: tIdle,
                      projectId,
                      deletedAt: null,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                    runs: currentIdleRuns,
                    providerThreads: [],
                    providerTurns: [],
                  } as unknown as OrchestrationV2ThreadProjection),
                dispatch: () =>
                  Effect.succeed({ sequence: NonNegativeInt.make(1), storedEvents: [] }),
              }),
            ),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(
              Layer.succeed(CommandReceiptStore.CommandReceiptStoreV2, receiptsService),
            ),
          ),
        );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sharedReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const pA = yield* makeJobProxy("wc_job_A", "s-idle-a");
        const relA = routes1.bind(tIdle, binding, pA, runA);
        yield* Effect.promise(() =>
          pA.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_A" } },
          }),
        );
        relA();

        yield* sql`
          CREATE TEMP TRIGGER reject_idle_receipt_update
          BEFORE UPDATE ON orchestration_command_receipts
          BEGIN
            SELECT RAISE(ABORT, 'upsert blocked');
          END;
        `;
        const cmdIdleA = CommandId.make("cmd:idle-run-a");
        yield* Effect.gen(function* () {
          const tm1 = yield* ThreadManagementService.ThreadManagementService;
          const err = yield* Effect.flip(
            tm1.interruptThread({ projectId, commandId: cmdIdleA, threadId: tIdle }),
          );
          expect(err._tag).toBe("OrchestratorDispatchError");
        }).pipe(Effect.provide(makeIdleTmLayer(routes1, sharedReceipts)));
        expect(stoppedJobs).toEqual(["wc_job_A"]);

        yield* sql`DROP TRIGGER reject_idle_receipt_update;`;

        currentIdleRuns = [
          { id: runA, ordinal: 1, status: "completed" },
          { id: runB, ordinal: 2, status: "completed" },
        ];
        const pB = yield* makeJobProxy("wc_job_B", "s-idle-b");
        const relB = routes2.bind(tIdle, binding, pB, runB);
        yield* Effect.promise(() =>
          pB.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_B" } },
          }),
        );
        relB();

        yield* Effect.gen(function* () {
          const tm2 = yield* ThreadManagementService.ThreadManagementService;
          const errReplay = yield* Effect.flip(
            tm2.interruptThread({ projectId, commandId: cmdIdleA, threadId: tIdle }),
          );
          expect(errReplay._tag).toBe("OrchestratorDispatchError");
        }).pipe(Effect.provide(makeIdleTmLayer(routes2, sharedReceipts)));
        expect(stoppedJobs).toEqual(["wc_job_A"]);
        pB.close();

        // 1b. Same-instance mismatched idle retry after blocked SQLite update must not overwrite runA's reservation,
        //     and forceStopThread targeting completed runA after unstarted cancelled runB still stops runA.
        stoppedJobs.length = 0;
        const tIdleSame = ThreadId.make("thread-idle-same-instance");
        const runSameA = RunId.make("run-same-a");
        const runSameB = RunId.make("run-same-b");
        currentIdleRuns = [
          { id: runSameA, ordinal: 1, status: "completed", startedAt: "2026-12-16T00:00:00Z" },
        ];
        const routesSame = new RemoteRoutes();
        const pSameA = yield* makeJobProxy("wc_job_same_A", "s-same-a");
        const relSameA = routesSame.bind(tIdleSame, binding, pSameA, runSameA);
        yield* Effect.promise(() =>
          pSameA.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_same_A" } },
          }),
        );
        relSameA();

        const sameTmLayer = makeIdleTmLayer(routesSame, sharedReceipts);
        yield* sql`
          CREATE TEMP TRIGGER reject_same_idle_update
          BEFORE UPDATE ON orchestration_command_receipts
          BEGIN
            SELECT RAISE(ABORT, 'same upsert blocked');
          END;
        `;
        const cmdSameA = CommandId.make("cmd:idle-same-a");
        yield* Effect.gen(function* () {
          const tm = yield* ThreadManagementService.ThreadManagementService;
          const firstErr = yield* Effect.flip(
            tm.interruptThread({
              projectId,
              commandId: cmdSameA,
              threadId: tIdleSame,
              runId: runSameA,
            }),
          );
          expect(firstErr._tag).toBe("OrchestratorDispatchError");
          yield* sql`DROP TRIGGER reject_same_idle_update;`;

          currentIdleRuns = [
            { id: runSameA, ordinal: 1, status: "completed", startedAt: "2026-12-16T00:00:00Z" },
            { id: runSameB, ordinal: 2, status: "cancelled", startedAt: null },
          ];

          const wrongIntErr = yield* Effect.flip(
            tm.interruptThread({
              projectId,
              commandId: cmdSameA,
              threadId: tIdleSame,
              runId: runSameB,
            }),
          );
          expect(wrongIntErr._tag).toBe("OrchestratorDispatchError");

          const wrongDispErr = yield* Effect.flip(
            tm.dispatch({
              type: "run.interrupt",
              commandId: cmdSameA,
              threadId: tIdleSame,
              runId: runSameB,
            }),
          );
          expect(wrongDispErr._tag).toBe("OrchestratorDispatchError");

          const pendingBeforeSameRetry = yield* sharedReceipts.getByCommandId(cmdSameA);
          expect(Option.isSome(pendingBeforeSameRetry)).toBe(true);
          if (Option.isSome(pendingBeforeSameRetry)) {
            expect(
              CommandReceiptStore.isIdlePendingRemoteStopError(pendingBeforeSameRetry.value.error),
            ).toBe(true);
          }

          const legitRetry = yield* tm.interruptThread({
            projectId,
            commandId: cmdSameA,
            threadId: tIdleSame,
            runId: runSameA,
          });
          expect(legitRetry.type).toBe("already_terminal");
          if (legitRetry.type === "already_terminal") {
            expect(legitRetry.run.id).toBe(runSameA);
          }
        }).pipe(Effect.provide(sameTmLayer));
        expect(stoppedJobs).toEqual(["wc_job_same_A"]);

        // 1c. forceStopThread targeting completed runSameA after unstarted cancelled runSameB stops wc_job_fs_A.
        stoppedJobs.length = 0;
        const pFsA = yield* makeJobProxy("wc_job_fs_A", "s-fs-a");
        const relFsA = routesSame.bind(tIdleSame, binding, pFsA, runSameA);
        yield* Effect.promise(() =>
          pFsA.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_fs_A" } },
          }),
        );
        relFsA();
        yield* Effect.gen(function* () {
          const tm = yield* ThreadManagementService.ThreadManagementService;
          yield* tm.forceStopThread({ threadId: tIdleSame, runId: runSameA });
        }).pipe(Effect.provide(makeIdleTmLayer(routesSame, sharedReceipts)));
        expect(stoppedJobs).toEqual(["wc_job_fs_A"]);
        pSameA.close();
        pFsA.close();
      }).pipe(Effect.provide(sharedIdleLayer));

      // 1d. Same-instance interruptThread replay preserves targetRunId and historical explicit target run.
      stoppedJobs.length = 0;
      const tHist = ThreadId.make("thread-idle-hist");
      const runHistA = RunId.make("run-hist-a");
      const runHistB = RunId.make("run-hist-b");
      let histRuns: Array<{
        id: RunId;
        ordinal: number;
        status: "completed" | "running" | "cancelled";
        startedAt?: string | null;
      }> = [
        { id: runHistA, ordinal: 1, status: "completed", startedAt: "2026-12-16T00:00:00Z" },
        { id: runHistB, ordinal: 2, status: "completed", startedAt: "2026-12-16T00:01:00Z" },
      ];
      const histRoutes = new RemoteRoutes();
      const pHistB = yield* makeJobProxy("wc_job_hist_B", "s-hist-b");
      const relHistB = histRoutes.bind(tHist, binding, pHistB, runHistB);
      yield* Effect.promise(() =>
        pHistB.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "wc_job_hist_B" } },
        }),
      );
      relHistB();

      const histDbLayer = Layer.fresh(SqlitePersistence.layerMemory);
      const histReceiptsLayer = CommandReceiptStore.layer.pipe(Layer.provide(histDbLayer));
      const histLayer = Layer.fresh(
        ThreadManagementService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest(),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                remoteRoutes: histRoutes,
                get: () => Effect.succeedNone,
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                getThreadRecords: () =>
                  Effect.succeed({
                    thread: {
                      id: tHist,
                      projectId,
                      deletedAt: null,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    },
                    runs: histRuns,
                    providerThreads: [],
                    providerTurns: [],
                  } as unknown as OrchestrationV2ThreadProjection),
                dispatch: () =>
                  Effect.succeed({ sequence: NonNegativeInt.make(1), storedEvents: [] }),
              }),
            ),
          ),
          Layer.provideMerge(histReceiptsLayer),
          Layer.provideMerge(histDbLayer),
        ),
      );
      yield* Effect.gen(function* () {
        const tm = yield* ThreadManagementService.ThreadManagementService;
        const cmdHistA = CommandId.make("cmd:idle-hist-a");
        const firstHistA = yield* tm.interruptThread({
          projectId,
          commandId: cmdHistA,
          threadId: tHist,
          runId: runHistA,
        });
        expect(firstHistA.type).toBe("already_terminal");
        expect(stoppedJobs).toEqual([]);

        const replayHistA = yield* tm.interruptThread({
          projectId,
          commandId: cmdHistA,
          threadId: tHist,
          runId: runHistA,
        });
        expect(replayHistA.type).toBe("already_terminal");
        if (replayHistA.type === "already_terminal") {
          expect(replayHistA.run.id).toBe(runHistA);
        }

        const conflictHistB = yield* Effect.flip(
          tm.interruptThread({
            projectId,
            commandId: cmdHistA,
            threadId: tHist,
            runId: runHistB,
          }),
        );
        expect(conflictHistB._tag).toBe("OrchestratorDispatchError");

        const cmdHistB = CommandId.make("cmd:idle-hist-b");
        const firstHistB = yield* tm.interruptThread({
          projectId,
          commandId: cmdHistB,
          threadId: tHist,
          runId: runHistB,
        });
        expect(firstHistB.type).toBe("already_terminal");
        expect(stoppedJobs).toEqual(["wc_job_hist_B"]);

        const wrongBeforeReplayA = yield* Effect.flip(
          tm.interruptThread({
            projectId,
            commandId: cmdHistB,
            threadId: tHist,
            runId: runHistA,
          }),
        );
        expect(wrongBeforeReplayA._tag).toBe("OrchestratorDispatchError");

        const replayHistB = yield* tm.interruptThread({
          projectId,
          commandId: cmdHistB,
          threadId: tHist,
          runId: runHistB,
        });
        expect(replayHistB.type).toBe("already_terminal");

        const wrongAfterReplayA = yield* Effect.flip(
          tm.interruptThread({
            projectId,
            commandId: cmdHistB,
            threadId: tHist,
            runId: runHistA,
          }),
        );
        expect(wrongAfterReplayA._tag).toBe("OrchestratorDispatchError");

        const dispWrongAfterReplayA = yield* Effect.flip(
          tm.dispatch({
            type: "run.interrupt",
            commandId: cmdHistB,
            threadId: tHist,
            runId: runHistA,
          }),
        );
        expect(dispWrongAfterReplayA._tag).toBe("OrchestratorDispatchError");
      }).pipe(Effect.provide(histLayer));
      pHistB.close();

      // 2. Real Orchestrator + SqlitePersistence.layerMemory: post-commit outbox & zero pre-commit I/O.
      stoppedJobs.length = 0;
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.1-codex" };
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("Runs here never reach a provider"),
      } as ProviderAdapter.ProviderAdapterV2["Service"];
      const orchRoutes = new RemoteRoutes();
      const orchDbLayer = SqlitePersistence.layerMemory;
      const orchStoresLayer = Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer,
        ProjectStore.layer,
        CommandReceiptStore.layer,
        EffectOutbox.layer,
        TurnItemPositionStore.layer,
      ).pipe(Layer.provide(orchDbLayer));
      const orchEventSinkLayer = EventSink.layerFromStores.pipe(
        Layer.provide(Layer.mergeAll(orchStoresLayer, orchDbLayer, ThreadViewers.layer)),
      );
      const orchSessionsLayer = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        remoteRoutes: orchRoutes,
        get: () => Effect.succeedNone,
      });
      const orchSettingsLayer = ServerSettings.layerTest();
      const orchLayer = Orchestrator.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            CommandPolicy.layer,
            orchStoresLayer,
            orchEventSinkLayer,
            IdAllocator.layer,
            ProviderAdapterRegistry.layerFromAdapters([adapter]).pipe(
              Layer.provide(McpProviderSessions.layer),
            ),
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              prepareRootRunScope: (input) =>
                Effect.succeed({
                  id: CheckpointScopeId.make(`scope:${input.runId}`),
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: input.rootNodeId,
                  parentScopeId: null,
                  providerThreadId: input.providerThreadId,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd: input.cwd,
                  createdAt: input.createdAt,
                }),
            }),
            Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
            orchSessionsLayer,
            Layer.mock(ProviderSwitchService.ProviderSwitchServiceV2)({}),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              resolve: (input) =>
                Effect.succeed({
                  runtimeMode: input.thread.runtimeMode,
                  interactionMode: input.thread.interactionMode,
                  cwd: input.thread.worktreePath ?? "/tmp/remote-orch-test",
                }),
            }),
            orchSettingsLayer,
            Layer.mock(TaskFolderStore.TaskFolderStore)({}),
            Layer.mock(ThreadForkService.ThreadForkServiceV2)({}),
          ),
        ),
      );
      const orchTmLayer = ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(orchLayer, orchSessionsLayer, orchSettingsLayer, orchStoresLayer),
        ),
      );
      const orchTestLayer = Layer.fresh(
        Layer.mergeAll(orchDbLayer, orchStoresLayer, orchEventSinkLayer, orchLayer, orchTmLayer),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const tm = yield* ThreadManagementService.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const tOrch = ThreadId.make("thread-orch-stop-reserve");
        const tCol = ThreadId.make("thread-orch-stop-collision");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:orch-stop"),
          threadId: tOrch,
          projectId,
          title: "Orch stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:orch-a"),
          threadId: tOrch,
          messageId: MessageId.make("msg:orch-a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runOrchA = (yield* orchestrator.getThreadProjection(tOrch)).runs.at(-1)!;
        const pOrchA = yield* makeJobProxy("wc_job_orch_A", "s-orch-a");
        const relOrchA = orchRoutes.bind(tOrch, binding, pOrchA, runOrchA.id);
        yield* Effect.promise(() =>
          pOrchA.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_orch_A" } },
          }),
        );
        relOrchA();

        // 2a. Receipt INSERT or outbox INSERT failure rejects in commitCommand BEFORE issuing stop_job.
        yield* sql`
          CREATE TEMP TRIGGER reject_orch_receipt_insert
          BEFORE INSERT ON orchestration_command_receipts
          BEGIN
            SELECT RAISE(ABORT, 'insert blocked');
          END;
        `;
        const cmdStopFailInsert = CommandId.make("cmd:orch-stop-insert-fail");
        const insertErr = yield* Effect.flip(
          orchestrator.dispatch({
            type: "thread.stop",
            commandId: cmdStopFailInsert,
            threadId: tOrch,
          }),
        );
        expect(insertErr._tag).toBe("OrchestratorDispatchError");
        expect(stoppedJobs).toEqual([]);
        yield* sql`DROP TRIGGER reject_orch_receipt_insert;`;

        yield* sql`
          CREATE TEMP TRIGGER reject_orch_outbox_insert
          BEFORE INSERT ON orchestration_v2_effect_outbox
          BEGIN
            SELECT RAISE(ABORT, 'outbox insert blocked');
          END;
        `;
        const cmdStopOutboxInsertFail = CommandId.make("cmd:orch-stop-outbox-insert-fail");
        const outboxInsertErr = yield* Effect.flip(
          orchestrator.dispatch({
            type: "thread.stop",
            commandId: cmdStopOutboxInsertFail,
            threadId: tOrch,
          }),
        );
        expect(outboxInsertErr._tag).toBe("OrchestratorDispatchError");
        expect(stoppedJobs).toEqual([]);
        yield* sql`DROP TRIGGER reject_orch_outbox_insert;`;

        // 2b. Post-commit outbox succeed failure preserves pending remote-workspace.stop for runOrchA;
        //     after Run B starts, retrying the same thread.stop settles cleanly without stopping wc_job_orch_B.
        yield* sql`
          CREATE TEMP TRIGGER reject_orch_outbox_succeed
          BEFORE UPDATE ON orchestration_v2_effect_outbox
          WHEN NEW.status = 'succeeded'
          BEGIN
            SELECT RAISE(ABORT, 'outbox succeed blocked');
          END;
        `;
        const cmdStopFailUpdate = CommandId.make("cmd:orch-stop-update-fail");
        const updateErr = yield* Effect.flip(
          orchestrator.dispatch({
            type: "thread.stop",
            commandId: cmdStopFailUpdate,
            threadId: tOrch,
          }),
        );
        expect(updateErr._tag).toBe("OrchestratorDispatchError");
        expect(stoppedJobs).toEqual(["wc_job_orch_A"]);
        yield* sql`DROP TRIGGER reject_orch_outbox_succeed;`;
        const pendingOrchEffect = yield* outbox.get(
          `effect:${cmdStopFailUpdate}:remote-workspace.stop`,
        );
        expect(Option.isSome(pendingOrchEffect)).toBe(true);
        if (Option.isSome(pendingOrchEffect)) {
          expect(pendingOrchEffect.value.status).toBe("pending");
        }

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:orch-b"),
          threadId: tOrch,
          messageId: MessageId.make("msg:orch-b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runOrchB = (yield* orchestrator.getThreadProjection(tOrch)).runs.at(-1)!;
        const pOrchB = yield* makeJobProxy("wc_job_orch_B", "s-orch-b");
        const relOrchB = orchRoutes.bind(tOrch, binding, pOrchB, runOrchB.id);
        yield* Effect.promise(() =>
          pOrchB.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_orch_B" } },
          }),
        );
        relOrchB();

        const replaySupersededStop = yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: cmdStopFailUpdate,
          threadId: tOrch,
        });
        expect(replaySupersededStop.replayed).toBe(true);
        expect(stoppedJobs).toEqual(["wc_job_orch_A"]);
        const settledOrchEffect = yield* outbox.get(
          `effect:${cmdStopFailUpdate}:remote-workspace.stop`,
        );
        expect(Option.isSome(settledOrchEffect)).toBe(true);
        if (Option.isSome(settledOrchEffect)) {
          expect(settledOrchEffect.value.status).toBe("succeeded");
        }

        // 2c. Project receipt collision on thread.stop fails BEFORE stopping remote jobs.
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:orch-col"),
          threadId: tCol,
          projectId,
          title: "Orch collision",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:orch-col"),
          threadId: tCol,
          messageId: MessageId.make("msg:orch-col"),
          text: "run col",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runCol = (yield* orchestrator.getThreadProjection(tCol)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd:orch-settle-col"),
          threadId: tCol,
        });
        const pCol = yield* makeJobProxy("wc_job_orch_col", "s-orch-col");
        const relCol = orchRoutes.bind(
          tCol,
          { ...binding, remoteProject: "agent:seattle:orch-col" },
          pCol,
          runCol.id,
        );
        yield* Effect.promise(() =>
          pCol.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "wc_job_orch_col" } },
          }),
        );
        relCol();

        const cmdOrchProjCol = CommandId.make("cmd:orch-proj-col");
        yield* receipts.insertIfAbsent({
          commandId: cmdOrchProjCol,
          projectId,
          commandType: "project.create",
          acceptedAt: DateTime.makeUnsafe("2026-12-16T00:00:00Z"),
          resultSequence: NonNegativeInt.make(1),
          status: "accepted",
          error: null,
        });
        const colErr = yield* Effect.flip(
          orchestrator.dispatch({
            type: "thread.stop",
            commandId: cmdOrchProjCol,
            threadId: tCol,
          }),
        );
        expect(colErr._tag).toBe("OrchestratorDispatchError");
        expect(stoppedJobs).toEqual(["wc_job_orch_A"]);

        const cmdOrchCleanCol = CommandId.make("cmd:orch-clean-col");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: cmdOrchCleanCol,
          threadId: tCol,
        });
        expect(stoppedJobs).toEqual(["wc_job_orch_A", "wc_job_orch_col"]);
        const cleanColReceipt = yield* receipts.getByCommandId(cmdOrchCleanCol);
        expect(Option.isSome(cleanColReceipt)).toBe(true);
        if (Option.isSome(cleanColReceipt)) {
          expect(cleanColReceipt.value.status).toBe("accepted");
          expect(cleanColReceipt.value.error).toBeNull();
        }

        // 2d. Project-receipt collision when EventSink handles commit without pending remote work returns typed OrchestratorDispatchError (not Effect.die).
        const cmdProjAfterClear = CommandId.make("cmd:orch-proj-after-clear");
        yield* receipts.insertIfAbsent({
          commandId: cmdProjAfterClear,
          projectId,
          commandType: "project.create",
          acceptedAt: DateTime.makeUnsafe("2026-12-16T00:00:00Z"),
          resultSequence: NonNegativeInt.make(1),
          status: "accepted",
          error: null,
        });
        const postClearProjErr = yield* Effect.flip(
          orchestrator.dispatch({
            type: "thread.stop",
            commandId: cmdProjAfterClear,
            threadId: tCol,
          }),
        );
        expect(postClearProjErr._tag).toBe("OrchestratorDispatchError");

        // 2e. Public ThreadManagementService.dispatch & interruptThread recover same-run Orchestrator pending stop receipts
        //     and permanently finalize superseded-run receipts instead of trapping on raw pending sentinels.
        stoppedJobs.length = 0;
        const tPubDisp = ThreadId.make("thread-pub-disp-recover");
        const tPubInt = ThreadId.make("thread-pub-int-recover");
        const tPubSup = ThreadId.make("thread-pub-int-superseded");
        for (const [idx, tid] of [tPubDisp, tPubInt, tPubSup].entries()) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:pub:${idx}`),
            threadId: tid,
            projectId,
            title: `Public ${idx}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:pub:${idx}:a`),
            threadId: tid,
            messageId: MessageId.make(`msg:pub:${idx}:a`),
            text: "run A",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        }
        const runPubDispA = (yield* orchestrator.getThreadProjection(tPubDisp)).runs.at(-1)!;
        const runPubIntA = (yield* orchestrator.getThreadProjection(tPubInt)).runs.at(-1)!;
        const runPubSupA = (yield* orchestrator.getThreadProjection(tPubSup)).runs.at(-1)!;

        const bindAndRun = (
          tid: ThreadId,
          runId: RunId,
          jobId: string,
          sessionId: string,
          remoteProj: string,
        ) =>
          Effect.gen(function* () {
            const px = yield* makeJobProxy(jobId, sessionId);
            const rel = orchRoutes.bind(tid, { ...binding, remoteProject: remoteProj }, px, runId);
            yield* Effect.promise(() =>
              px.handle({
                method: "tools/call",
                params: { name: "run_shell", arguments: { command: jobId } },
              }),
            );
            rel();
            return px;
          });

        const pxDisp = yield* bindAndRun(
          tPubDisp,
          runPubDispA.id,
          "wc_job_pub_disp",
          "s-pub-disp",
          "agent:seattle:pub-disp",
        );
        const pxInt = yield* bindAndRun(
          tPubInt,
          runPubIntA.id,
          "wc_job_pub_int",
          "s-pub-int",
          "agent:seattle:pub-int",
        );
        const pxSupA = yield* bindAndRun(
          tPubSup,
          runPubSupA.id,
          "wc_job_pub_sup_a",
          "s-pub-sup-a",
          "agent:seattle:pub-sup-a",
        );

        yield* sql`
          CREATE TEMP TRIGGER reject_pub_outbox_succeed
          BEFORE UPDATE ON orchestration_v2_effect_outbox
          WHEN NEW.status = 'succeeded'
          BEGIN
            SELECT RAISE(ABORT, 'pub outbox succeed blocked');
          END;
        `;
        const cmdPubDisp = CommandId.make("cmd:pub-disp-recover");
        const dispFail = yield* Effect.flip(
          tm.dispatch({
            type: "run.interrupt",
            commandId: cmdPubDisp,
            threadId: tPubDisp,
            runId: runPubDispA.id,
          }),
        );
        expect(dispFail._tag).toBe("OrchestratorDispatchError");

        const cmdPubInt = CommandId.make("cmd:pub-int-recover");
        const intFail = yield* Effect.flip(
          tm.interruptThread({
            projectId,
            commandId: cmdPubInt,
            threadId: tPubInt,
            runId: runPubIntA.id,
          }),
        );
        expect(intFail._tag).toBe("OrchestratorDispatchError");

        const cmdPubSup = CommandId.make("cmd:pub-sup-recover");
        const supFail = yield* Effect.flip(
          tm.interruptThread({
            projectId,
            commandId: cmdPubSup,
            threadId: tPubSup,
            runId: runPubSupA.id,
          }),
        );
        expect(supFail._tag).toBe("OrchestratorDispatchError");
        expect(stoppedJobs).toEqual(["wc_job_pub_disp", "wc_job_pub_int", "wc_job_pub_sup_a"]);
        yield* sql`DROP TRIGGER reject_pub_outbox_succeed;`;

        // Retry through ThreadManagementService.dispatch recovers and settles outbox row.
        yield* tm.dispatch({
          type: "run.interrupt",
          commandId: cmdPubDisp,
          threadId: tPubDisp,
          runId: runPubDispA.id,
        });
        expect((yield* orchestrator.getThreadProjection(tPubDisp)).runs.at(-1)?.status).toBe(
          "interrupted",
        );
        expect(
          Option.getOrUndefined(yield* outbox.get(`effect:${cmdPubDisp}:remote-workspace.stop`))
            ?.status,
        ).toBe("succeeded");

        // Retry through ThreadManagementService.interruptThread (with runId omitted) settles outbox row.
        const intRecovered = yield* tm.interruptThread({
          projectId,
          commandId: cmdPubInt,
          threadId: tPubInt,
        });
        expect(["already_terminal", "no_active_run"]).toContain(intRecovered.type);
        expect((yield* orchestrator.getThreadProjection(tPubInt)).runs.at(-1)?.status).toBe(
          "interrupted",
        );
        expect(
          Option.getOrUndefined(yield* outbox.get(`effect:${cmdPubInt}:remote-workspace.stop`))
            ?.status,
        ).toBe("succeeded");

        // Start Run B with wc_job_pub_sup_b, then retry cmdPubSup via interruptThread (explicit wrong & omitted runId).
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:pub:sup:b"),
          threadId: tPubSup,
          messageId: MessageId.make("msg:pub:sup:b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runPubSupB = (yield* orchestrator.getThreadProjection(tPubSup)).runs.at(-1)!;
        const pxSupB = yield* bindAndRun(
          tPubSup,
          runPubSupB.id,
          "wc_job_pub_sup_b",
          "s-pub-sup-b",
          "agent:seattle:pub-sup-b",
        );
        const supRetryErr = yield* Effect.flip(
          tm.interruptThread({
            projectId,
            commandId: cmdPubSup,
            threadId: tPubSup,
          }),
        );
        expect(supRetryErr._tag).toBe("OrchestratorDispatchError");
        expect(stoppedJobs).toEqual(["wc_job_pub_disp", "wc_job_pub_int", "wc_job_pub_sup_a"]);
        expect(
          Option.getOrUndefined(yield* outbox.get(`effect:${cmdPubSup}:remote-workspace.stop`))
            ?.status,
        ).toBe("succeeded");
        expect((yield* orchestrator.getThreadProjection(tPubSup)).runs.at(-1)?.status).toBe(
          "starting",
        );

        // 2f. Cancelling a queued follow-up run does not break pending remote-workspace.stop recovery,
        //     and a colliding thread.stop does not overwrite or settle the run.interrupt outbox row.
        for (const [tag, withRunId] of [
          ["disp", true],
          ["int-with-id", true],
          ["int-no-id", false],
        ] as const) {
          const tCancelFollow = ThreadId.make(`thread-cancel-followup-${tag}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:cf:${tag}`),
            threadId: tCancelFollow,
            projectId,
            title: `Cancel Followup ${tag}`,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:cf:${tag}:a`),
            threadId: tCancelFollow,
            messageId: MessageId.make(`msg:cf:${tag}:a`),
            text: "run A",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const runCfA = (yield* orchestrator.getThreadProjection(tCancelFollow)).runs.at(-1)!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:cf:${tag}:b`),
            threadId: tCancelFollow,
            messageId: MessageId.make(`msg:cf:${tag}:b`),
            text: "queued run B",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const runCfB = (yield* orchestrator.getThreadProjection(tCancelFollow)).runs.find(
            (r) => r.status === "queued",
          )!;
          const pxCfA = yield* bindAndRun(
            tCancelFollow,
            runCfA.id,
            `wc_job_cf_${tag}`,
            `s-cf-${tag}`,
            `agent:seattle:cf-${tag}`,
          );
          yield* sql`
            CREATE TEMP TRIGGER reject_cf_outbox_succeed
            BEFORE UPDATE ON orchestration_v2_effect_outbox
            WHEN NEW.status = 'succeeded'
            BEGIN
              SELECT RAISE(ABORT, 'cf outbox succeed blocked');
            END;
          `;
          const cmdCfInt = CommandId.make(`cmd:cf-int:${tag}`);
          const cfFirstErr = yield* Effect.flip(
            tm.interruptThread({
              projectId,
              commandId: cmdCfInt,
              threadId: tCancelFollow,
              runId: runCfA.id,
            }),
          );
          expect(cfFirstErr._tag).toBe("OrchestratorDispatchError");
          yield* sql`DROP TRIGGER reject_cf_outbox_succeed;`;

          // Cancel queued follow-up Run B before it ever starts.
          yield* orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`cancel:cf:${tag}:b`),
            threadId: tCancelFollow,
            runId: runCfB.id,
          });

          // Colliding thread.stop with cmdCfInt fails without settling Run A's outbox row.
          const collideStopErr = yield* Effect.flip(
            orchestrator.dispatch({
              type: "thread.stop",
              commandId: cmdCfInt,
              threadId: tCancelFollow,
            }),
          );
          expect(collideStopErr._tag).toBe("OrchestratorDispatchError");
          const outboxBeforeRetry = yield* outbox.get(`effect:${cmdCfInt}:remote-workspace.stop`);
          expect(Option.isSome(outboxBeforeRetry)).toBe(true);
          if (Option.isSome(outboxBeforeRetry)) {
            expect(outboxBeforeRetry.value.status).toBe("pending");
          }

          if (tag === "disp") {
            yield* tm.dispatch({
              type: "run.interrupt",
              commandId: cmdCfInt,
              threadId: tCancelFollow,
              runId: runCfA.id,
            });
          } else {
            const recovered = yield* tm.interruptThread({
              projectId,
              commandId: cmdCfInt,
              threadId: tCancelFollow,
              ...(withRunId ? { runId: runCfA.id } : {}),
            });
            expect(["already_terminal", "no_active_run"]).toContain(recovered.type);
          }
          expect(
            Option.getOrUndefined(yield* outbox.get(`effect:${cmdCfInt}:remote-workspace.stop`))
              ?.status,
          ).toBe("succeeded");
          expect(
            (yield* orchestrator.getThreadProjection(tCancelFollow)).runs.find(
              (r) => r.id === runCfA.id,
            )?.status,
          ).toBe("interrupted");
          pxCfA.close();
        }

        // 2g. queued-message.promote-to-steer pending remote-workspace.stop outbox recovers cleanly on retry.
        const tMsgRecover = ThreadId.make("thread-msg-dispatch-recover");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:msg-rec"),
          threadId: tMsgRecover,
          projectId,
          title: "Promote steer recover",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:msg-rec:a"),
          threadId: tMsgRecover,
          messageId: MessageId.make("msg:msg-rec:a"),
          text: "/compact",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runMsgA = (yield* orchestrator.getThreadProjection(tMsgRecover)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:msg-rec:b"),
          threadId: tMsgRecover,
          messageId: MessageId.make("msg:msg-rec:b"),
          text: "follow up",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const runMsgB = (yield* orchestrator.getThreadProjection(tMsgRecover)).runs.find(
          (r) => r.status === "queued",
        )!;
        const pxMsgA = yield* bindAndRun(
          tMsgRecover,
          runMsgA.id,
          "wc_job_msg_rec",
          "s-msg-rec",
          "agent:seattle:msg-rec",
        );
        yield* sql`
          CREATE TEMP TRIGGER reject_msg_outbox_succeed
          BEFORE UPDATE ON orchestration_v2_effect_outbox
          WHEN NEW.status = 'succeeded'
          BEGIN
            SELECT RAISE(ABORT, 'msg outbox succeed blocked');
          END;
        `;
        const cmdMsgRec = CommandId.make("cmd:msg-rec-steer");
        const msgFailErr = yield* Effect.flip(
          tm.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: cmdMsgRec,
            threadId: tMsgRecover,
            queuedRunId: runMsgB.id,
            targetRunId: runMsgA.id,
          }),
        );
        expect(msgFailErr._tag).toBe("OrchestratorDispatchError");
        yield* sql`DROP TRIGGER reject_msg_outbox_succeed;`;

        const msgRecOutboxPending = yield* outbox.get(`effect:${cmdMsgRec}:remote-workspace.stop`);
        expect(Option.isSome(msgRecOutboxPending)).toBe(true);
        if (Option.isSome(msgRecOutboxPending)) {
          expect(msgRecOutboxPending.value.status).toBe("pending");
        }

        const wrongTargetErr = yield* Effect.flip(
          tm.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: cmdMsgRec,
            threadId: tMsgRecover,
            queuedRunId: runMsgB.id,
            targetRunId: runMsgB.id,
          }),
        );
        expect(wrongTargetErr._tag).toBe("OrchestratorDispatchError");
        expect(
          Option.getOrUndefined(yield* outbox.get(`effect:${cmdMsgRec}:remote-workspace.stop`))
            ?.status,
        ).toBe("pending");

        yield* tm.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: cmdMsgRec,
          threadId: tMsgRecover,
          queuedRunId: runMsgB.id,
          targetRunId: runMsgA.id,
        });
        expect(
          Option.getOrUndefined(yield* outbox.get(`effect:${cmdMsgRec}:remote-workspace.stop`))
            ?.status,
        ).toBe("succeeded");
        expect(
          (yield* orchestrator.getThreadProjection(tMsgRecover)).runs.find(
            (r) => r.id === runMsgA.id,
          )?.status,
        ).toBe("interrupted");
        pxMsgA.close();

        // 2h. Direct post-commit remote-workspace.stop worker execution stops owned runs and skips superseded runs.
        const tWorker = ThreadId.make("thread-worker-stop");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:worker"),
          threadId: tWorker,
          projectId,
          title: "Worker stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:worker:a"),
          threadId: tWorker,
          messageId: MessageId.make("msg:worker:a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runWorkerA = (yield* orchestrator.getThreadProjection(tWorker)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:worker:b"),
          threadId: tWorker,
          messageId: MessageId.make("msg:worker:b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const runWorkerB = (yield* orchestrator.getThreadProjection(tWorker)).runs.at(-1)!;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        // Superseded targetRunId does not touch runWorkerB's job after binding runWorkerB.
        const pxWorkerB = yield* bindAndRun(
          tWorker,
          runWorkerB.id,
          "wc_job_worker_b",
          "s-worker-b",
          "agent:seattle:worker-b",
        );
        stoppedJobs.length = 0;
        yield* ProviderTurnControlService.executeCommittedRemoteWorkspaceStop({
          remoteRoutes: orchRoutes,
          projections,
          eventSink,
          threadId: tWorker,
          targetRunId: runWorkerA.id,
          warnRunId: runWorkerA.id,
        });
        expect(stoppedJobs).toEqual([]);
        // Matching targetRunId stops wc_job_worker_b cleanly.
        yield* ProviderTurnControlService.executeCommittedRemoteWorkspaceStop({
          remoteRoutes: orchRoutes,
          projections,
          eventSink,
          threadId: tWorker,
          targetRunId: runWorkerB.id,
          warnRunId: runWorkerB.id,
        });
        expect(stoppedJobs).toEqual(["wc_job_worker_b"]);
        pxWorkerB.close();

        // 2i. Stopping a newly starting Run B stops legacy Run A's pending remote route when B has not bound yet.
        const tStartupRace = ThreadId.make("thread-startup-route-owner");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:startup-owner"),
          threadId: tStartupRace,
          projectId,
          title: "Startup Owner",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:startup-a"),
          threadId: tStartupRace,
          messageId: MessageId.make("msg:startup-a"),
          text: "run A",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runStartupA = (yield* orchestrator.getThreadProjection(tStartupRace)).runs.at(-1)!;
        const pxStartupA = yield* bindAndRun(
          tStartupRace,
          runStartupA.id,
          "wc_job_startup_a",
          "s-startup-a",
          "agent:seattle:startup-owner",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:startup-b"),
          threadId: tStartupRace,
          messageId: MessageId.make("msg:startup-b"),
          text: "run B",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        stoppedJobs.length = 0;
        const cmdStartupStop = CommandId.make("cmd:startup-stop");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: cmdStartupStop,
          threadId: tStartupRace,
        });
        expect(stoppedJobs).toEqual(["wc_job_startup_a"]);
        expect(
          Option.getOrUndefined(yield* outbox.get(`effect:${cmdStartupStop}:remote-workspace.stop`))
            ?.status,
        ).toBe("succeeded");
        expect(
          (yield* Effect.promise(() => orchRoutes.prepareStopIfOwned(tStartupRace, () => true)))
            .matchedOwner,
        ).toBe(false);
        const pxOwnRace = yield* bindAndRun(
          tStartupRace,
          runStartupA.id,
          "wc_job_own_race",
          "s-own-race",
          "agent:seattle:startup-owner",
        );
        stoppedJobs.length = 0;
        const mismatchOwn = yield* Effect.promise(() =>
          orchRoutes.prepareStopIfOwned(
            tStartupRace,
            (owner) => owner === RunId.make("run-other-owner"),
          ),
        );
        expect(mismatchOwn.matchedOwner).toBe(false);
        expect(stoppedJobs).toEqual([]);
        const matchedOwn = yield* Effect.promise(() =>
          orchRoutes.prepareStopIfOwned(tStartupRace, (owner) => owner === runStartupA.id),
        );
        expect(matchedOwn.matchedOwner).toBe(true);
        expect(matchedOwn.confirmed).toBe(true);
        expect(stoppedJobs).toEqual(["wc_job_own_race"]);
        pxOwnRace.close();
        pxStartupA.close();

        // 2j. Fiber interruption during claimed inline remote-workspace.stop requeues outbox row (never strands 'running').
        let releaseGate!: () => void;
        let signalEntered!: () => void;
        const enteredStop = new Promise<void>((resolve) => {
          signalEntered = resolve;
        });
        const gateStop = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        const pxInterruptible = yield* Effect.promise(() =>
          connectWorkspace(
            { ...binding, remoteProject: "agent:seattle:interrupt-mask" },
            "tok",
            async (_url, init) => {
              const req = JSON.parse(String(init?.body ?? "{}")) as {
                id?: number;
                method: string;
                params?: { name?: string };
              };
              if (req.method === "initialize") {
                return Response.json(
                  {
                    jsonrpc: "2.0",
                    id: req.id,
                    result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
                  },
                  { headers: { "mcp-session-id": "s-int-mask" } },
                );
              }
              if (req.method === "notifications/initialized") {
                return new Response(null, { status: 202 });
              }
              if (req.method === "tools/list") {
                return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
              }
              if (req.params?.name === "run_shell") {
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: "pending\njob_id: wc_job_int_mask\ncommand_execution_state: running\n",
                      },
                    ],
                  },
                });
              }
              if (req.params?.name === "stop_job") {
                signalEntered();
                await gateStop;
                return Response.json({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: {
                    content: [
                      {
                        type: "text",
                        text: "stopped\njob_id: wc_job_int_mask\ncommand_execution_state: stopped\n",
                      },
                    ],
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
                      text: "stopped\njob_id: wc_job_int_mask\ncommand_execution_state: stopped\n",
                    },
                  ],
                },
              });
            },
            { stopTimeoutMs: 5_000 },
          ),
        );
        const tMask = ThreadId.make("thread-inline-mask");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:mask"),
          threadId: tMask,
          projectId,
          title: "Inline Mask",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:mask:a"),
          threadId: tMask,
          messageId: MessageId.make("msg:mask:a"),
          text: "run mask",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const runMaskA = (yield* orchestrator.getThreadProjection(tMask)).runs.at(-1)!;
        const relMask = orchRoutes.bind(
          tMask,
          { ...binding, remoteProject: "agent:seattle:interrupt-mask" },
          pxInterruptible,
          runMaskA.id,
        );
        yield* Effect.promise(() =>
          pxInterruptible.handle({
            method: "tools/call",
            params: { name: "run_shell", arguments: { command: "mask" } },
          }),
        );
        relMask();
        const cmdMaskStop = CommandId.make("cmd:mask-stop");
        const stopFiber = yield* Effect.forkChild(
          orchestrator.dispatch({
            type: "thread.stop",
            commandId: cmdMaskStop,
            threadId: tMask,
          }),
        );
        yield* Effect.promise(() => enteredStop);
        yield* Fiber.interrupt(stopFiber);
        const interruptedExit = yield* Fiber.await(stopFiber);
        expect(
          Exit.isFailure(interruptedExit) && Cause.hasInterruptsOnly(interruptedExit.cause),
        ).toBe(true);
        const requeuedEffect = yield* outbox.get(`effect:${cmdMaskStop}:remote-workspace.stop`);
        expect(Option.isSome(requeuedEffect)).toBe(true);
        if (Option.isSome(requeuedEffect)) {
          expect(requeuedEffect.value.status).toBe("pending");
        }
        releaseGate();
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: cmdMaskStop,
          threadId: tMask,
        });
        expect(
          Option.getOrUndefined(yield* outbox.get(`effect:${cmdMaskStop}:remote-workspace.stop`))
            ?.status,
        ).toBe("succeeded");
        pxInterruptible.close();

        // 2k. Finalized idle receipts preserve targetRunId durably across SQLite service reconstruction.
        const cmdReconstNoRun = CommandId.make("cmd:reconst-no-run");
        const cmdReconstRunA = CommandId.make("cmd:reconst-run-a");
        const tReconst = ThreadId.make("thread-idle-reconst");
        const runReconstB = RunId.make("run-reconst-b");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:reconst"),
          threadId: tReconst,
          projectId,
          title: "Idle Reconst",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:reconst-a"),
          threadId: tReconst,
          messageId: MessageId.make("msg:reconst-a"),
          text: "reconst a",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const actualRunReconstA = (yield* orchestrator.getThreadProjection(tReconst)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("int:reconst-setup"),
          threadId: tReconst,
          runId: actualRunReconstA.id,
        });
        const makeReconstTmLayer = () =>
          Layer.fresh(
            ThreadManagementService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
                  orchSessionsLayer,
                  orchSettingsLayer,
                  Layer.succeed(CommandReceiptStore.CommandReceiptStoreV2, receipts),
                ),
              ),
            ),
          );
        const cmdReconstZeroRun = CommandId.make("cmd:reconst-zero-run");
        const tReconstEmpty = ThreadId.make("thread-idle-reconst-empty");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:reconst-empty"),
          threadId: tReconstEmpty,
          projectId,
          title: "Idle Reconst Empty",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* Effect.gen(function* () {
          const tm1 = yield* ThreadManagementService.ThreadManagementService;
          const rEmpty = yield* tm1.interruptThread({
            projectId,
            commandId: cmdReconstZeroRun,
            threadId: tReconstEmpty,
          });
          expect(rEmpty.type).toBe("no_active_run");
          const r1 = yield* tm1.interruptThread({
            projectId,
            commandId: cmdReconstNoRun,
            threadId: tReconst,
          });
          expect(r1.type).toBe("no_active_run");
          const r2 = yield* tm1.interruptThread({
            projectId,
            commandId: cmdReconstRunA,
            threadId: tReconst,
            runId: actualRunReconstA.id,
          });
          expect(r2.type).toBe("already_terminal");
        }).pipe(Effect.provide(makeReconstTmLayer()));

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:reconst-b"),
          threadId: tReconst,
          messageId: MessageId.make("msg:reconst-b"),
          text: "reconst b",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const actualRunReconstB = (yield* orchestrator.getThreadProjection(tReconst)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("int:reconst-setup-b"),
          threadId: tReconst,
          runId: actualRunReconstB.id,
        });

        yield* Effect.gen(function* () {
          const tm2 = yield* ThreadManagementService.ThreadManagementService;
          const errEmptyConflict = yield* Effect.flip(
            tm2.interruptThread({
              projectId,
              commandId: cmdReconstZeroRun,
              threadId: tReconstEmpty,
              runId: runReconstB,
            }),
          );
          expect(errEmptyConflict._tag).toBe("OrchestratorDispatchError");
          expect(
            (yield* tm2.interruptThread({
              projectId,
              commandId: cmdReconstZeroRun,
              threadId: tReconstEmpty,
            })).type,
          ).toBe("no_active_run");

          const errNoRunConflict = yield* Effect.flip(
            tm2.interruptThread({
              projectId,
              commandId: cmdReconstNoRun,
              threadId: tReconst,
              runId: actualRunReconstB.id,
            }),
          );
          expect(errNoRunConflict._tag).toBe("OrchestratorDispatchError");
          expect(
            (yield* tm2.interruptThread({
              projectId,
              commandId: cmdReconstNoRun,
              threadId: tReconst,
            })).type,
          ).toBe("no_active_run");
          const errRunAConflict = yield* Effect.flip(
            tm2.interruptThread({
              projectId,
              commandId: cmdReconstRunA,
              threadId: tReconst,
              runId: actualRunReconstB.id,
            }),
          );
          expect(errRunAConflict._tag).toBe("OrchestratorDispatchError");
          expect(
            (yield* tm2.interruptThread({
              projectId,
              commandId: cmdReconstRunA,
              threadId: tReconst,
              runId: actualRunReconstA.id,
            })).type,
          ).toBe("already_terminal");
        }).pipe(Effect.provide(makeReconstTmLayer()));

        pxDisp.close();
        pxInt.close();
        pxSupA.close();
        pxSupB.close();
        pOrchB.close();
        pCol.close();
      }).pipe(Effect.provide(orchTestLayer));
    }),
);

it("keeps writer exclusion on unanchored status errors, isError terminal frames, and active-JSON + terminal-output contradictions", async () => {
  const threadExec = ThreadId.make("thread-ambig-exec");
  const threadObsStatus = ThreadId.make("thread-ambig-obs-status");
  const threadObsContradict = ThreadId.make("thread-ambig-obs-contradict");
  const threadObsErr = ThreadId.make("thread-ambig-obs-error");
  const threadControl = ThreadId.make("thread-ambig-control");

  const makeMockProxy = (
    handler: (
      method: string,
      params: Record<string, unknown>,
      id: unknown,
    ) => Response | Promise<Response>,
  ) =>
    connectWorkspace(
      binding,
      "test-token",
      async (_input, init) => {
        const req = JSON.parse(String(init?.body ?? "{}"));
        if (req.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { capabilities: {} },
          });
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: ALL_TOOLS },
          });
        }
        return handler(String(req.method), req.params ?? {}, req.id);
      },
      { stopTimeoutMs: 1_000 },
    );

  // 1. Plain-text execute with invalid trailing words after status + exit_code: 0 keeps uncertainty.
  const routesExec = new RemoteRoutes();
  const pxExec = await makeMockProxy((_method, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            { type: "text", text: "status: failed to retrieve process state\nexit_code: 0" },
          ],
        },
      });
    }
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  routesExec.bind(threadExec, binding, pxExec);
  await pxExec.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "echo test" } },
  });
  expect(routesExec.hasPendingStop(threadExec)).toBe(true);
  pxExec.close();

  // 2. Observe returning `status: failed to get job status` does not mark active job terminal.
  const routesObsStatus = new RemoteRoutes();
  const pxObsStatus = await makeMockProxy((_method, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "pending\njob_id: wc_job_obs_invalid\ncommand_execution_state: running",
            },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "status: failed to get job status\njob_id: wc_job_obs_invalid\nexit_code: 0",
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const relObsStatus = routesObsStatus.bind(threadObsStatus, binding, pxObsStatus);
  await pxObsStatus.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 10" } },
  });
  await pxObsStatus.handle({
    method: "tools/call",
    params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs_invalid" }] } },
  });
  const stopObsStatus = await routesObsStatus.prepareStop(threadObsStatus)!;
  expect(stopObsStatus.confirmed).toBe(false);
  expect(routesObsStatus.hasPendingStop(threadObsStatus)).toBe(true);
  expect(() =>
    routesObsStatus.bind(ThreadId.make("second-obs-status"), binding, pxObsStatus),
  ).toThrow("Remote workspace busy");
  relObsStatus();
  pxObsStatus.close();

  // 3. Explicit structured status:"running" wins over nested terminal output string on both execute and observe.
  const routesContradict = new RemoteRoutes();
  const pxContradict = await makeMockProxy((_method, params, id) => {
    if (params.name === "run_shell" || params.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                job_id: "wc_job_contradict",
                status: "running",
                output: "completed\njob_id: wc_job_contradict\ncommand_execution_state: completed",
              }),
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const relContradict = routesContradict.bind(threadObsContradict, binding, pxContradict);
  await pxContradict.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 10" } },
  });
  const stopContradict = await routesContradict.prepareStop(threadObsContradict)!;
  expect(stopContradict.confirmed).toBe(false);
  expect(routesContradict.hasPendingStop(threadObsContradict)).toBe(true);
  relContradict();
  pxContradict.close();

  // 4. `isError: true` observe frame cannot mark an active job terminal.
  const routesErrObs = new RemoteRoutes();
  const pxErrObs = await makeMockProxy((_method, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "pending\njob_id: wc_job_obs_iserr\ncommand_execution_state: running",
            },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "completed\njob_id: wc_job_obs_iserr\ncommand_execution_state: completed",
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const relErrObs = routesErrObs.bind(threadObsErr, binding, pxErrObs);
  await pxErrObs.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 10" } },
  });
  await pxErrObs.handle({
    method: "tools/call",
    params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs_iserr" }] } },
  });
  expect(routesErrObs.hasPendingStop(threadObsErr)).toBe(true);
  relErrObs();
  pxErrObs.close();

  // 5. Affirmative terminal control succeeds and releases lock.
  const routesControl = new RemoteRoutes();
  const pxControl = await makeMockProxy((_method, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            { type: "text", text: "completed\ncommand_execution_state: completed\nexit_code: 0" },
          ],
        },
      });
    }
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  routesControl.bind(threadControl, binding, pxControl);
  await pxControl.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "true" } },
  });
  expect(routesControl.hasPendingStop(threadControl)).toBe(false);
  pxControl.close();
});

it("keeps writer exclusion on trailing exit_code header junk, contradictory list_jobs/observe_jobs envelopes, and mismatched job_ids", async () => {
  const makeMockProxy = (
    handler: (
      method: string,
      params: Record<string, unknown>,
      id: unknown,
    ) => Response | Promise<Response>,
  ) =>
    connectWorkspace(
      binding,
      "test-token",
      async (_input, init) => {
        const req = JSON.parse(String(init?.body ?? "{}"));
        if (req.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { capabilities: {} } });
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: ALL_TOOLS },
          });
        }
        return handler(String(req.method), req.params ?? {}, req.id);
      },
      { stopTimeoutMs: 1_000 },
    );

  // 1. Trailing contradictory text after exit_code: 0 keeps uncertainty and blocks terminal confirmation.
  const tTrailExec = ThreadId.make("thread-trail-exec");
  const rTrailExec = new RemoteRoutes();
  const pxTrailExec = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "status: failed; exit_code: 0 (still running)" }],
        },
      });
    }
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  rTrailExec.bind(tTrailExec, binding, pxTrailExec);
  await pxTrailExec.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "test" } },
  });
  expect(rTrailExec.hasPendingStop(tTrailExec)).toBe(true);
  pxTrailExec.close();

  const tTrailObs = ThreadId.make("thread-trail-obs");
  const rTrailObs = new RemoteRoutes();
  const pxTrailObs = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "pending\njob_id: wc_job_trail_obs\ncommand_execution_state: running",
            },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "status: completed; exit_code: 0; state: running\njob_id: wc_job_trail_obs",
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const relTrailObs = rTrailObs.bind(tTrailObs, binding, pxTrailObs);
  await pxTrailObs.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 5" } },
  });
  expect((await rTrailObs.prepareStop(tTrailObs)!).confirmed).toBe(false);
  expect(() => rTrailObs.bind(ThreadId.make("b-trail-obs"), binding, pxTrailObs)).toThrow(
    "Remote workspace busy",
  );
  relTrailObs();
  pxTrailObs.close();

  // 2. list_jobs HTTP status:500 or contradictory row states keep writer exclusion locked.
  for (const [label, listResp] of [
    ["status-500", JSON.stringify({ status: 500, jobs: [] })],
    [
      "contradict-row",
      JSON.stringify({
        jobs: [
          { job_id: "wc_job_list_500", command_execution_state: "completed", status: "running" },
        ],
      }),
    ],
  ] as const) {
    const tid = ThreadId.make(`thread-list-${label}`);
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return new Response(null, { status: 502 });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: listResp }] },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "running\njob_id: wc_job_list_500" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const rel = routes.bind(tid, binding, px);
    await expect(
      px.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "x" } },
      }),
    ).rejects.toThrow();
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make(`other-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    rel();
    px.close();
  }

  // 3. observe_jobs nested failure envelope or mismatched job_id cannot confirm wc_job_x stopped.
  for (const [label, obsPayload] of [
    [
      "nested-fail",
      JSON.stringify({
        output: {
          success: false,
          job_id: "wc_job_obs_x",
          status: "failed",
          error: "cannot fetch status",
        },
      }),
    ],
    [
      "mismatch-id",
      JSON.stringify({
        job_id: "wc_job_obs_y",
        output: "completed; exit_code: 0",
      }),
    ],
  ] as const) {
    const tid = ThreadId.make(`thread-obs-${label}`);
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: "pending\njob_id: wc_job_obs_x\ncommand_execution_state: running",
              },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: obsPayload }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 5" } },
    });
    await px.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs_x" }] } },
    });
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make(`other-obs-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    rel();
    px.close();
  }

  // 4. Observation with mismatched job_id + next hint cannot confirm wc_job_x, duplicate contradictory
  //    records stay rejected regardless of order, and malformed list_jobs pagination keeps uncertainty.
  const tHintObs = ThreadId.make("thread-obs-next-hint");
  const rHintObs = new RemoteRoutes();
  const pxHintObs = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            { type: "text", text: "pending\njob_id: wc_job_A\ncommand_execution_state: running" },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: 'completed\njob_id: wc_job_B\nnext: observe_jobs items=[{"job_id":"wc_job_A"}]',
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const relHintObs = rHintObs.bind(tHintObs, binding, pxHintObs);
  await pxHintObs.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 5" } },
  });
  await pxHintObs.handle({
    method: "tools/call",
    params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_A" }] } },
  });
  expect((await rHintObs.prepareStop(tHintObs)!).confirmed).toBe(false);
  expect(() => rHintObs.bind(ThreadId.make("other-hint"), binding, pxHintObs)).toThrow(
    "Remote workspace busy",
  );
  relHintObs();
  pxHintObs.close();

  for (const [label, rows] of [
    [
      "terminal-then-fail",
      [
        { job_id: "wc_job_A", status: "completed" },
        { job_id: "wc_job_A", success: false, status: "failed", error: "cannot fetch status" },
      ],
    ],
    [
      "terminal-then-bogus",
      [
        { job_id: "wc_job_A", status: "completed" },
        { job_id: "wc_job_A", status: "bogus" },
      ],
    ],
    [
      "fail-then-terminal",
      [
        { job_id: "wc_job_A", success: false, status: "failed", error: "cannot fetch status" },
        { job_id: "wc_job_A", status: "completed" },
      ],
    ],
  ] as const) {
    const tid = ThreadId.make(`thread-dup-${label}`);
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "text", text: "pending\njob_id: wc_job_A\ncommand_execution_state: running" },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify({ jobs: rows }) }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 5" } },
    });
    await px.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_A" }] } },
    });
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make(`other-dup-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    rel();
    px.close();
  }

  for (const [label, listResp] of [
    ["str-truncated", JSON.stringify({ jobs: [], truncated: "true" })],
    ["num-has-more", JSON.stringify({ jobs: [], has_more: 1 })],
    ["yes-truncated", "no jobs\ntruncated: yes"],
  ] as const) {
    const tid = ThreadId.make(`thread-pag-${label}`);
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return new Response(null, { status: 502 });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: listResp }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
    });
    const rel = routes.bind(tid, binding, px);
    await expect(
      px.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "x" } },
      }),
    ).rejects.toThrow();
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make(`other-pag-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    rel();
    px.close();
  }
});

it("blocks JSON execute hint ownership hijacking, hint-only active downgrade, contradictory job/jobs[] and header errors, and dual list_jobs contradictions", async () => {
  const makeMockProxy = (
    handler: (
      method: string,
      params: Record<string, unknown>,
      id: unknown,
    ) => Response | Promise<Response>,
  ) =>
    connectWorkspace(
      binding,
      "test-token",
      async (_input, init) => {
        const req = JSON.parse(String(init?.body ?? "{}"));
        if (req.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { capabilities: {} } });
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: ALL_TOOLS },
          });
        }
        return handler(String(req.method), req.params ?? {}, req.id);
      },
      { stopTimeoutMs: 1_000 },
    );

  // 1. JSON execute with explicit `wc_job_A` + hint referencing `wc_job_B` does not grant ownership of `wc_job_B`.
  const stopCalls: string[] = [];
  const pxHintHijack = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                job_id: "wc_job_A",
                status: "running",
                output: 'next: observe_jobs items=[{"job_id":"wc_job_B"}]',
              }),
            },
          ],
        },
      });
    }
    if (params.name === "stop_job") {
      stopCalls.push(String((params.arguments as { job_id?: string })?.job_id ?? ""));
    }
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  await pxHintHijack.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 5" } },
  });
  await expect(
    pxHintHijack.handle({
      method: "tools/call",
      params: { name: "stop_job", arguments: { job_id: "wc_job_B" } },
    }),
  ).rejects.toThrow();
  expect(stopCalls).toEqual([]);
  pxHintHijack.close();

  // 2. Hint-only `completed; exit_code: 0` cannot downgrade an already tracked active job.
  const routesHintDowngrade = new RemoteRoutes();
  let hintPhase = 0;
  const pxHintDowngrade = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      hintPhase += 1;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text:
                hintPhase === 1
                  ? "running\njob_id: wc_job_A\ncommand_execution_state: running"
                  : 'completed; exit_code: 0\nnext: observe_jobs items=[{"job_id":"wc_job_A"}]',
            },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "running\njob_id: wc_job_A" }],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const tHintDowngrade = ThreadId.make("thread-hint-downgrade");
  const relHintDowngrade = routesHintDowngrade.bind(tHintDowngrade, binding, pxHintDowngrade);
  await pxHintDowngrade.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "one" } },
  });
  await pxHintDowngrade.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "two" } },
  });
  expect(pxHintDowngrade.hasPendingStopWork()).toBe(true);
  expect((await routesHintDowngrade.prepareStop(tHintDowngrade)!).confirmed).toBe(false);
  relHintDowngrade();
  pxHintDowngrade.close();

  // 3. Contradictory `observe_jobs` (`job` running + `jobs[]` completed), plain-text `status: failed` + `error:`
  //    without `exit_code`, consecutive `job_id:` bleed, and duplicate plain-text invalid block all hold exclusion.
  for (const [label, obsText] of [
    [
      "job-vs-jobs",
      JSON.stringify({
        job: { job_id: "wc_job_A", status: "running" },
        jobs: [{ job_id: "wc_job_A", status: "completed" }],
      }),
    ],
    ["plain-failed-no-exit", "status: failed\njob_id: wc_job_A\nerror: cannot fetch status"],
    [
      "consecutive-jobid-bleed",
      "job_id: wc_job_other\nstatus: completed\njob_id: wc_job_A\nelapsed_secs: 5",
    ],
    ["dup-plain-invalid", "job_id: wc_job_A\nstatus: completed\njob_id: wc_job_A\nstatus: bogus"],
  ] as const) {
    const tid = ThreadId.make(`thread-r15-obs-${label}`);
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "text", text: "pending\njob_id: wc_job_A\ncommand_execution_state: running" },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: obsText }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 5" } },
    });
    await px.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_A" }] } },
    });
    expect(px.hasPendingStopWork()).toBe(true);
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make(`other-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    rel();
    px.close();
  }

  // 4. Dual-field list_jobs containing running `jobs[]` alongside `output: "no jobs"` stays uncertain.
  const tDualList = ThreadId.make("thread-dual-list");
  const rDualList = new RemoteRoutes();
  const pxDualList = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      return new Response(null, { status: 502 });
    }
    if (
      params.name === "call_runtime_tool" &&
      (params.arguments as { tool?: string })?.tool === "list_jobs"
    ) {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                jobs: [{ job_id: "wc_job_dual", status: "running" }],
                output: "no jobs",
              }),
            },
          ],
        },
      });
    }
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  const relDualList = rDualList.bind(tDualList, binding, pxDualList);
  await expect(
    pxDualList.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "x" } },
    }),
  ).rejects.toThrow();
  expect((await rDualList.prepareStop(tDualList)!).confirmed).toBe(false);
  expect(() => rDualList.bind(ThreadId.make("other-dual-list"), binding, pxDualList)).toThrow(
    "Remote workspace busy",
  );
  relDualList();
  pxDualList.close();

  // 5. Unattributed JSON wrappers, foreign nested ids, execute jobs[] active entries, and nested list_jobs contradictions.
  const unattributedObservePayloads = [
    ["unattr-status", JSON.stringify({ status: "completed" })],
    ["unattr-nested-status", JSON.stringify({ output: { status: "completed" } })],
    ["unattr-nested-output", JSON.stringify({ output: { output: "completed" } })],
    [
      "foreign-nested-id",
      JSON.stringify({
        status: "completed",
        job: { job_id: "wc_job_other", status: "completed" },
      }),
    ],
    [
      "unattr-job-unknown",
      JSON.stringify({
        job: { status: "unknown_state" },
        jobs: [{ job_id: "wc_job_target", status: "completed" }],
      }),
    ],
    [
      "unattr-job-error",
      JSON.stringify({
        job: { error: "timeout" },
        jobs: [{ job_id: "wc_job_target", status: "completed" }],
      }),
    ],
    [
      "unattr-jobs-running-sibling",
      JSON.stringify({
        jobs: [{ job_id: "wc_job_target", status: "completed" }, { status: "running" }],
      }),
    ],
  ] as const;

  for (const [label, obsPayload] of unattributedObservePayloads) {
    const tid = ThreadId.make(`thread-json-failclosed-${label}`);
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: "pending\njob_id: wc_job_target\ncommand_execution_state: running\n",
              },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: obsPayload }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ output: { jobs: [], output: "wc_job_target | running\n" } }),
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 1" } },
    });
    const stopRes = await routes.prepareStop(tid)!;
    expect(stopRes.confirmed).toBe(false);
    expect(px.hasPendingStopWork()).toBe(true);
    expect(() => routes.bind(ThreadId.make(`other-obs-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    rel();
    px.close();
  }

  // Execute edge cases: hint-only JSON, running jobs[], and unattributed root.job running must hold writer lock.
  const executeFailPayloads = [
    [
      "hint-json-wrapper",
      JSON.stringify({
        status: "completed",
        output: 'completed\nnext: observe_jobs items=[{"job_id":"wc_job_hint_exec"}]',
      }),
    ],
    [
      "exec-jobs-running",
      JSON.stringify({
        status: "completed",
        jobs: [{ job_id: "wc_job_exec_arr", status: "running" }],
      }),
    ],
    [
      "exec-root-job-running",
      JSON.stringify({
        status: "completed",
        job: { status: "running" },
        output: { status: "completed" },
      }),
    ],
    [
      "exec-jobs-mixed-running",
      JSON.stringify({
        jobs: [{ job_id: "wc_job_exec_mix", status: "completed" }, { status: "running" }],
      }),
    ],
  ] as const;

  for (const [label, execPayload] of executeFailPayloads) {
    const tid = ThreadId.make(`thread-exec-json-${label}`);
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: execPayload }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return new Response(null, { status: 503 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "status: running" }] },
      });
    });
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "x" } },
    });
    expect(px.hasPendingStopWork()).toBe(true);
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make(`other-exec-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    rel();
    px.close();
  }
});

it("retains uncertainty for mixed/nested execute replies, multi-target foreign wrappers, snake_case is_error, and none RunId encoding", async () => {
  const makeMockProxy = (
    handler: (
      method: string,
      params: Record<string, unknown>,
      id: unknown,
    ) => Response | Promise<Response>,
  ) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": "s-r17" } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { tools: ALL_TOOLS },
          });
        }
        return handler(String(req.method), req.params ?? {}, req.id);
      },
      { stopTimeoutMs: 1_000 },
    );

  // 1. Mixed attributed + unattributed jobs[] still triggers list_jobs even after named job confirms terminal.
  for (const [label, secondEntry] of [
    ["unattr", { status: "running" }],
    ["invalid-id", { job_id: "bad id", status: "running" }],
  ] as const) {
    let listCalls = 0;
    let listRunning = true;
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  jobs: [{ job_id: "wc_job_a", status: "completed", exit_code: 0 }, secondEntry],
                }),
              },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        const obsId = (params.arguments as { items?: Array<{ job_id?: string }> })?.items?.[0]
          ?.job_id;
        const obsCompleted = obsId === "wc_job_a" || !listRunning;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: obsCompleted
                  ? `completed\njob_id: ${obsId}\ncommand_execution_state: completed`
                  : `running\njob_id: ${obsId}\ncommand_execution_state: running`,
              },
            ],
          },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        listCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: listRunning ? "wc_job_b | running | sleep 5" : "No jobs.",
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const tid = ThreadId.make(`thread-r17-mix-${label}`);
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "mix" } },
    });
    expect(px.hasPendingStopWork()).toBe(true);
    const firstStop = await routes.prepareStop(tid)!;
    expect(listCalls).toBeGreaterThanOrEqual(1);
    expect(firstStop.confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make(`other-r17-mix-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    listRunning = false;
    expect((await routes.prepareStop(tid)!).confirmed).toBe(true);
    rel();
    px.close();
  }

  // 2. Nested execute payloads, conflicting id/job_id, and non-record root.output keep writer exclusion.
  const nestedExecPayloads = [
    [
      "nested-data-output-1",
      JSON.stringify({
        ok: true,
        output: { exit_code: 0, output: "job_id: wc_job_nested_1\nrunning" },
      }),
    ],
    [
      "nested-data-output-2",
      JSON.stringify({
        ok: true,
        output: { status: "completed", output: "job_id: wc_job_nested_2\nstatus: running" },
      }),
    ],
    [
      "nested-job-output-4",
      JSON.stringify({
        ok: true,
        job: { status: "completed", output: "job_id: wc_job_nested_4\nrunning" },
      }),
    ],
    [
      "nested-data-anon-running",
      JSON.stringify({
        ok: true,
        output: { exit_code: 0, output: "status: running" },
      }),
    ],
    [
      "conflict-job-id",
      JSON.stringify({
        job_id: "wc_job_a",
        id: "wc_job_b",
        status: "completed",
        exit_code: 0,
      }),
    ],
    [
      "array-root-output",
      JSON.stringify({
        status: "completed",
        exit_code: 0,
        output: [{ job_id: "wc_job_arr", status: "running" }],
      }),
    ],
  ] as const;

  for (const [label, payload] of nestedExecPayloads) {
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: payload }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return new Response(null, { status: 503 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "status: running" }] },
      });
    });
    const tid = ThreadId.make(`thread-r17-nested-${label}`);
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    expect(px.hasPendingStopWork()).toBe(true);
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make(`other-r17-nested-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    rel();
    px.close();
  }

  // 3. 1-target & 2-target observe_jobs payloads with foreign wrapper IDs or nested unattributed running fail closed.
  const obsCases = [
    {
      label: "1target-foreign-wrapper-text",
      twoJobs: false,
      payload: JSON.stringify({
        job_id: "wc_job_other",
        jobs: [{ job_id: "wc_job_1", status: "completed" }],
        output: "job_id: wc_job_1\nrunning",
      }),
    },
    {
      label: "2target-foreign-job-nested-running",
      twoJobs: true,
      payload: JSON.stringify({
        job: { job_id: "wc_job_other", status: "completed" },
        output: { status: "running", jobs: [{ job_id: "wc_job_1", status: "completed" }] },
      }),
    },
    {
      label: "2target-bogus-root-foreign-job",
      twoJobs: true,
      payload: JSON.stringify({
        status: "bogus_invalid",
        job: { job_id: "wc_job_other", status: "completed" },
        jobs: [{ job_id: "wc_job_1", status: "completed" }],
      }),
    },
    {
      label: "2target-nested-data-output-running",
      twoJobs: true,
      payload: JSON.stringify({
        output: { output: "running" },
        jobs: [{ job_id: "wc_job_1", status: "completed" }],
      }),
    },
  ] as const;

  for (const item of obsCases) {
    const routes = new RemoteRoutes();
    let seq = 0;
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        seq += 1;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `pending\njob_id: wc_job_${seq}\ncommand_execution_state: running`,
              },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: item.payload }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_1 | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const tid = ThreadId.make(`thread-r17-obs-${item.label}`);
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "one" } },
    });
    if (item.twoJobs) {
      await px.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "two" } },
      });
    }
    await px.handle({
      method: "tools/call",
      params: {
        name: "observe_jobs",
        arguments: {
          items: item.twoJobs
            ? [{ job_id: "wc_job_1" }, { job_id: "wc_job_2" }]
            : [{ job_id: "wc_job_1" }],
        },
      },
    });
    expect(px.hasPendingStopWork()).toBe(true);
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    rel();
    px.close();
  }

  // 4. Snake-case is_error:true (on observe_jobs & list_jobs) and list_jobs output:null fail closed.
  for (const listMode of ["is_error_result", "is_error_json", "output_null"] as const) {
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "pending\ncommand_execution_state: running\n" }],
          },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        if (listMode === "is_error_result") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { is_error: true, content: [{ type: "text", text: "No jobs." }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text:
                  listMode === "is_error_json"
                    ? JSON.stringify({ jobs: [], is_error: true })
                    : JSON.stringify({ jobs: [], output: null }),
              },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            is_error: true,
            content: [{ type: "text", text: "completed\njob_id: wc_job_1" }],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    });
    const tid = ThreadId.make(`thread-r17-list-${listMode}`);
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: listMode } },
    });
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    rel();
    px.close();
  }

  const routesObsErr = new RemoteRoutes();
  const pxObsErr = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            { type: "text", text: "pending\njob_id: wc_job_snk\ncommand_execution_state: running" },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          is_error: true,
          content: [
            {
              type: "text",
              text: "completed\njob_id: wc_job_snk\ncommand_execution_state: completed",
            },
          ],
        },
      });
    }
    if (
      params.name === "call_runtime_tool" &&
      (params.arguments as { tool?: string })?.tool === "list_jobs"
    ) {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "wc_job_snk | running\n" }] },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const tidObsErr = ThreadId.make("thread-r17-obs-snake-is-error");
  const relObsErr = routesObsErr.bind(tidObsErr, binding, pxObsErr);
  await pxObsErr.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "snk" } },
  });
  await pxObsErr.handle({
    method: "tools/call",
    params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_snk" }] } },
  });
  expect(pxObsErr.hasPendingStopWork()).toBe(true);
  expect((await routesObsErr.prepareStop(tidObsErr)!).confirmed).toBe(false);
  relObsErr();
  pxObsErr.close();

  // 5. CommandReceiptStore literal "none" RunId round-trips without colliding with null.
  const noneRunId = RunId.make("none");
  const encodedFinalizedNone = CommandReceiptStore.encodeIdleFinalizedTarget(noneRunId, null);
  expect(CommandReceiptStore.parseIdleFinalizedTarget(encodedFinalizedNone)).toEqual({
    hasTarget: true,
    targetRunId: noneRunId,
    error: null,
  });
  expect(
    CommandReceiptStore.parseIdleFinalizedTarget(
      CommandReceiptStore.encodeIdleFinalizedTarget(null, "err"),
    ),
  ).toEqual({
    hasTarget: true,
    targetRunId: null,
    error: "err",
  });
  expect(
    CommandReceiptStore.parseIdlePendingRemoteStopTarget(
      CommandReceiptStore.encodeIdlePendingRemoteStopTarget(noneRunId),
    ),
  ).toBe("none");
  expect(
    CommandReceiptStore.parseIdlePendingRemoteStopTarget(
      CommandReceiptStore.encodeIdlePendingRemoteStopTarget(null),
    ),
  ).toBeNull();

  // 6. Plain-text mixed execute with invalid job_id and reused completed job_id receiving bogus_invalid stay uncertain.
  let plainMixListCalls = 0;
  const routesPlainMix = new RemoteRoutes();
  const pxPlainMix = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "completed; exit_code: 0\njob_id: wc_job_a\nrunning\njob_id: bad id",
            },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "completed\njob_id: wc_job_a\ncommand_execution_state: completed",
            },
          ],
        },
      });
    }
    if (
      params.name === "call_runtime_tool" &&
      (params.arguments as { tool?: string })?.tool === "list_jobs"
    ) {
      plainMixListCalls += 1;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "wc_job_b | running\n" }] },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const tidPlainMix = ThreadId.make("thread-r17-plain-mix");
  const relPlainMix = routesPlainMix.bind(tidPlainMix, binding, pxPlainMix);
  await pxPlainMix.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "plain-mix" } },
  });
  expect(pxPlainMix.hasPendingStopWork()).toBe(true);
  expect((await routesPlainMix.prepareStop(tidPlainMix)!).confirmed).toBe(false);
  expect(plainMixListCalls).toBeGreaterThanOrEqual(1);
  relPlainMix();
  pxPlainMix.close();

  let reuseStep = 0;
  const routesReuseInvalid = new RemoteRoutes();
  const pxReuseInvalid = await makeMockProxy((_m, params, id) => {
    if (params.name === "run_shell") {
      reuseStep += 1;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                reuseStep === 1
                  ? { job_id: "wc_job_done", status: "completed", exit_code: 0 }
                  : { job_id: "wc_job_done", status: "bogus_invalid" },
              ),
            },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const relReuseInvalid = routesReuseInvalid.bind(
    ThreadId.make("thread-r17-reuse-invalid"),
    binding,
    pxReuseInvalid,
  );
  await pxReuseInvalid.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "first" } },
  });
  expect(pxReuseInvalid.hasPendingStopWork()).toBe(false);
  await pxReuseInvalid.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "second" } },
  });
  expect(pxReuseInvalid.hasPendingStopWork()).toBe(true);
  relReuseInvalid();
  pxReuseInvalid.close();
});

it("blocks nested stdout ID cancellation, reused/delayed ID races, cross-job terminal spoofing, adjacent multi-block executes, and is_error probes", async () => {
  const makeMockProxy = (
    handler: (
      method: string,
      params: Record<string, unknown>,
      id: unknown,
    ) => Response | Promise<Response>,
  ) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": "s-r18" } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list") {
          return handler(String(req.method), req.params ?? {}, req.id);
        }
        return handler(String(req.method), req.params ?? {}, req.id);
      },
      { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 10 },
    );

  // 1. Opus P1: id-less active wrapper/job with terminal stdout job_id must trigger list_jobs.
  for (const [label, execText] of [
    [
      "root-running-completed-stdout",
      JSON.stringify({ status: "running", output: "job_id: wc_job_old\nstatus: completed" }),
    ],
    [
      "data-running-completed-stdout",
      JSON.stringify({
        ok: true,
        output: { status: "running", output: "job_id: wc_job_old\ncompleted" },
      }),
    ],
    [
      "job-running-completed-stdout",
      JSON.stringify({ job: { status: "running", output: "job_id: wc_job_old\ncompleted" } }),
    ],
  ] as const) {
    let listCalls = 0;
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((method, params, id) => {
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } });
      }
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: execText }] },
        });
      }
      if (params.name === "observe_jobs") {
        const obsId = (params.arguments as { items?: Array<{ job_id?: string }> })?.items?.[0]
          ?.job_id;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text:
                  obsId === "wc_job_old"
                    ? "completed\njob_id: wc_job_old\ncommand_execution_state: completed"
                    : `running\njob_id: ${obsId}\ncommand_execution_state: running`,
              },
            ],
          },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        listCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_real | running | sleep 5" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const tid = ThreadId.make(`thread-r18-opus-${label}`);
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    expect(px.hasPendingStopWork()).toBe(true);
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    expect(listCalls).toBeGreaterThanOrEqual(1);
    rel();
    px.close();
  }

  // 2. Opus P2 + Neon P1-1 + Astra P1-3: reused completed job_id retains exclusion on hint-only, status-less, or is_error replies.
  for (const [label, secondResult] of [
    [
      "statusless-json",
      { content: [{ type: "text", text: JSON.stringify({ job_id: "wc_job_done" }) }] },
    ],
    [
      "hint-only-plain",
      {
        content: [
          {
            type: "text",
            text: 'completed\nnext: observe_jobs items=[{"job_id":"wc_job_done"}]',
          },
        ],
      },
    ],
    [
      "snake-is-error-json",
      {
        is_error: true,
        content: [
          { type: "text", text: JSON.stringify({ job_id: "wc_job_done", output: "timeout" }) },
        ],
      },
    ],
    [
      "snake-is-error-active-plain",
      {
        is_error: true,
        content: [{ type: "text", text: "running\njob_id: wc_job_done" }],
      },
    ],
  ] as const) {
    let execCount = 0;
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((method, params, id) => {
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } });
      }
      if (params.name === "run_shell") {
        execCount += 1;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result:
            execCount === 1
              ? {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        job_id: "wc_job_done",
                        status: "completed",
                        exit_code: 0,
                      }),
                    },
                  ],
                }
              : secondResult,
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_done | running | sleep 9" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "running\njob_id: wc_job_done" }] },
      });
    });
    const tid = ThreadId.make(`thread-r18-reuse-${label}`);
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "1" } },
    });
    expect(px.hasPendingStopWork()).toBe(false);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "2" } },
    });
    expect(px.hasPendingStopWork()).toBe(true);
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    rel();
    px.close();
  }

  // 3. Neon P1-2: wrapper with explicit job_id and jobClass "none" cannot confirm a different running job terminal via output.
  const routesCrossSpoof = new RemoteRoutes();
  let spoofExecStep = 0;
  const pxCrossSpoof = await makeMockProxy((method, params, id) => {
    if (method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } });
    }
    if (params.name === "run_shell") {
      spoofExecStep += 1;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text:
                spoofExecStep === 1
                  ? "running\njob_id: wc_job_bg\ncommand_execution_state: running"
                  : JSON.stringify({
                      job_id: "wc_job_echo",
                      exit_code: 0,
                      output: "job_id: wc_job_bg\nstatus: completed\n",
                    }),
            },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      const obsId = (params.arguments as { items?: Array<{ job_id?: string }> })?.items?.[0]
        ?.job_id;
      if (obsId === "wc_job_echo") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  job_id: "wc_job_other",
                  output: "job_id: wc_job_bg\nstatus: completed\n",
                }),
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            { type: "text", text: `running\njob_id: ${obsId}\ncommand_execution_state: running` },
          ],
        },
      });
    }
    if (
      params.name === "call_runtime_tool" &&
      (params.arguments as { tool?: string })?.tool === "list_jobs"
    ) {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "wc_job_bg | running" }] },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const tidCrossSpoof = ThreadId.make("thread-r18-cross-spoof");
  const relCrossSpoof = routesCrossSpoof.bind(tidCrossSpoof, binding, pxCrossSpoof);
  await pxCrossSpoof.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "bg" } },
  });
  await pxCrossSpoof.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "echo" } },
  });
  await pxCrossSpoof.handle({
    method: "tools/call",
    params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_echo" }] } },
  });
  expect(pxCrossSpoof.hasPendingStopWork()).toBe(true);
  expect((await routesCrossSpoof.prepareStop(tidCrossSpoof)!).confirmed).toBe(false);
  relCrossSpoof();
  pxCrossSpoof.close();

  // 4. Neon P1-3 + Astra P1-2 + Astra P1-6 + Astra P1-1 + Astra P1-5:
  // envelope failure / invalid wrapper / nested is_error failure / adjacent multi-block executes keep list_jobs discovery active.
  for (const [label, payloadText] of [
    [
      "envelope-is-error-with-running-job",
      JSON.stringify({
        is_error: true,
        error: "partial",
        jobs: [{ job_id: "wc_job_a", status: "running" }],
      }),
    ],
    [
      "invalid-wrapper-with-running-job",
      JSON.stringify({
        status: "bogus_invalid",
        jobs: [{ job_id: "wc_job_a", status: "running" }],
      }),
    ],
    [
      "mixed-running-job-bad-nested-id",
      JSON.stringify({
        job: { job_id: "wc_job_a", status: "running" },
        output: "running\njob_id: bad id",
      }),
    ],
    [
      "nested-json-is-error-failed",
      JSON.stringify({ output: JSON.stringify({ is_error: true, status: "failed" }) }),
    ],
    [
      "plain-adjacent-second-running",
      "completed; exit_code: 0\njob_id: wc_job_a\nrunning\njob_id: wc_job_b",
    ],
    ["plain-adjacent-bad-id", "completed; exit_code: 0\nrunning\njob_id: bad id"],
    [
      "obs-fallback-contradictory-adjacent",
      JSON.stringify({
        jobs: [{ job_id: "wc_job_a", status: "completed" }],
        output: { output: "completed; exit_code: 0\nrunning\njob_id: bad id" },
      }),
    ],
  ] as const) {
    let listCalls = 0;
    const routes = new RemoteRoutes();
    const px = await makeMockProxy((method, params, id) => {
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } });
      }
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: payloadText }] },
        });
      }
      if (params.name === "observe_jobs") {
        const obsId = (params.arguments as { items?: Array<{ job_id?: string }> })?.items?.[0]
          ?.job_id;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text:
                  obsId === "wc_job_a"
                    ? "completed\njob_id: wc_job_a\ncommand_execution_state: completed"
                    : "running\njob_id: wc_job_b\ncommand_execution_state: running",
              },
            ],
          },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        listCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_b | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const tid = ThreadId.make(`thread-r18-uncert-${label}`);
    const rel = routes.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    expect(px.hasPendingStopWork()).toBe(true);
    expect((await routes.prepareStop(tid)!).confirmed).toBe(false);
    if (label !== "plain-adjacent-second-running") {
      expect(listCalls).toBeGreaterThanOrEqual(1);
    }
    rel();
    px.close();
  }

  // 5. Astra P1-4: delayed observation completion from generation 1 must not clear generation 2 of reused job_id.
  let resolveSlowObserve!: () => void;
  let observeSeq = 0;
  let epochExecSeq = 0;
  const routesEpoch = new RemoteRoutes();
  const pxEpoch = await makeMockProxy(async (method, params, id) => {
    if (method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } });
    }
    if (params.name === "run_shell") {
      epochExecSeq += 1;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: "running\njob_id: wc_job_epoch\ncommand_execution_state: running",
            },
          ],
        },
      });
    }
    if (params.name === "observe_jobs") {
      observeSeq += 1;
      if (observeSeq === 1) {
        await new Promise<void>((res) => {
          resolveSlowObserve = res;
        });
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: "completed\njob_id: wc_job_epoch\ncommand_execution_state: completed",
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text:
                observeSeq === 2
                  ? "completed\njob_id: wc_job_epoch\ncommand_execution_state: completed"
                  : "running\njob_id: wc_job_epoch\ncommand_execution_state: running",
            },
          ],
        },
      });
    }
    if (
      params.name === "call_runtime_tool" &&
      (params.arguments as { tool?: string })?.tool === "list_jobs"
    ) {
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "wc_job_epoch | running\n" }] },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stop_effect: requested" }] },
    });
  });
  const tidEpoch = ThreadId.make("thread-r18-epoch");
  const relEpoch = routesEpoch.bind(tidEpoch, binding, pxEpoch);
  await pxEpoch.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "gen1" } },
  });
  const slowObsPromise = pxEpoch.handle({
    method: "tools/call",
    params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_epoch" }] } },
  });
  await pxEpoch.handle({
    method: "tools/call",
    params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_epoch" }] } },
  });
  expect(pxEpoch.hasPendingStopWork()).toBe(false);
  await pxEpoch.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "gen2" } },
  });
  expect(pxEpoch.hasPendingStopWork()).toBe(true);
  resolveSlowObserve();
  await slowObsPromise;
  expect(pxEpoch.hasPendingStopWork()).toBe(true);
  expect((await routesEpoch.prepareStop(tidEpoch)!).confirmed).toBe(false);
  relEpoch();
  pxEpoch.close();

  // 6. P2-7 & P2-8: list_jobs conflicting job_id/id, tools/list { is_error: true, tools: [] } recovery probe, and startup probe { is_error: true }.
  const routesConflictList = new RemoteRoutes();
  const pxConflictList = await makeMockProxy((method, params, id) => {
    if (method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } });
    }
    if (params.name === "run_shell") {
      return new Response(null, { status: 503 });
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              jobs: [{ job_id: "wc_job_a", id: "wc_job_b", status: "running" }],
            }),
          },
        ],
      },
    });
  });
  const tidConflictList = ThreadId.make("thread-r18-list-conflict");
  const relConflictList = routesConflictList.bind(tidConflictList, binding, pxConflictList);
  await expect(
    pxConflictList.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "x" } },
    }),
  ).rejects.toThrow();
  expect((await routesConflictList.prepareStop(tidConflictList)!).confirmed).toBe(false);
  relConflictList();
  pxConflictList.close();

  let probeCalls = 0;
  const trackerProbeErr = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: unknown;
        method: string;
        params?: { name?: string };
      };
      if (req.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        probeCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result:
            probeCalls === 1
              ? {
                  tools: [
                    ...ALL_TOOLS,
                    {
                      name: "edit_project_files",
                      inputSchema: {
                        type: "object",
                        properties: { project: { type: "string" }, edits: { type: "array" } },
                      },
                    },
                  ],
                }
              : { is_error: true, tools: [] },
        });
      }
      if (req.params?.name === "edit_project_files") {
        return new Response(null, { status: 503 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    },
    { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 5 },
  );
  let virtualNow = 50_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    await expect(
      trackerProbeErr.handle({
        method: "tools/call",
        params: { name: "edit_project_files", arguments: { edits: [] } },
      }),
    ).rejects.toThrow();
    virtualNow += 1_000;
    expect((await trackerProbeErr.stopJobs()).confirmed).toBe(false);
    expect(probeCalls).toBeGreaterThanOrEqual(2);
  } finally {
    nowSpy.mockRestore();
  }
  trackerProbeErr.close();

  await expect(
    connectWorkspace(binding, "tok", async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method: string };
      if (req.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { is_error: true, tools: ALL_TOOLS },
      });
    }),
  ).rejects.toThrow(/denied or unavailable/i);

  await expect(
    connectWorkspace(binding, "tok", async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method: string };
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { is_error: true, protocolVersion: "2025-03-26" },
      });
    }),
  ).rejects.toThrow(/denied or unavailable/i);

  await expect(
    connectWorkspace(binding, "tok", async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { id?: unknown; method: string };
      if (req.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { is_error: true, content: [{ type: "text", text: "error" }] },
      });
    }),
  ).rejects.toThrow(/denied or unavailable/i);
});

it("enforces execute epochs across concurrent reuse, wrapper spoofing, unproven errors, and JSON-RPC -32603", async () => {
  const routes = new RemoteRoutes();

  // 1. Concurrent run_shell calls reusing the same job_id: gen-1 late completed cannot clear gen-2 running.
  let resolveGen1!: () => void;
  const gen1Gate = new Promise<void>((resolve) => {
    resolveGen1 = resolve;
  });
  let reuseShellCalls = 0;
  const stoppedIds: string[] = [];
  const pxReuse = await connectWorkspace(binding, "tok", async (_url, init) => {
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: unknown;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (req.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
      });
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
    }
    if (req.params?.name === "run_shell") {
      reuseShellCalls += 1;
      const callIdx = reuseShellCalls;
      if (callIdx === 1) {
        await gen1Gate;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "completed; exit_code: 0\njob_id: wc_job_reuse\n" }],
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
              text: "running\njob_id: wc_job_reuse\ncommand_execution_state: running",
            },
          ],
        },
      });
    }
    if (req.params?.name === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: "stopped; exit_code: 15\njob_id: wc_job_reuse" }],
        },
      });
    }
    if (req.params?.name === "stop_job") {
      stoppedIds.push(String((req.params.arguments as { job_id?: string })?.job_id ?? ""));
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    }
    if (
      req.params?.name === "call_runtime_tool" &&
      (req.params.arguments as { tool?: string })?.tool === "list_jobs"
    ) {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "No jobs." }] },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: "ok" }] },
    });
  });
  const tidReuse = ThreadId.make("thread-r19-concurrent-reuse");
  const relReuse = routes.bind(tidReuse, binding, pxReuse);
  const gen1Promise = pxReuse.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "echo gen1" } },
  });
  await pxReuse.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 10" } },
  });
  expect(pxReuse.hasPendingStopWork?.()).toBe(true);
  resolveGen1();
  await gen1Promise;
  expect(pxReuse.hasPendingStopWork?.()).toBe(true);
  const stopReuse = await routes.prepareStop(tidReuse);
  expect(stopReuse.attempted).toBe(true);
  expect(stopReuse.confirmed).toBe(true);
  expect(stopReuse.stoppedJobIds).toEqual(["wc_job_reuse"]);
  expect(stoppedIds).toContain("wc_job_reuse");
  relReuse();
  pxReuse.close();

  // 2. Unattributed wrapper output containing foreign job terminal lines cannot clear running wc_job_bg.
  for (const mode of ["observe", "execute"] as const) {
    const spoofRoutes = new RemoteRoutes();
    let shellCount = 0;
    const tidSpoof = ThreadId.make(`thread-r19-wrapper-spoof-${mode}`);
    const pxSpoof = await connectWorkspace(binding, "tok", async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: unknown;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      if (req.params?.name === "run_shell") {
        shellCount += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text:
                  shellCount === 1
                    ? "running\njob_id: wc_job_bg\ncommand_execution_state: running"
                    : JSON.stringify({
                        job: { job_id: "wc_job_echo", status: "completed" },
                        output: "job_id: wc_job_bg\nstatus: completed",
                      }),
              },
            ],
          },
        });
      }
      if (req.params?.name === "observe_jobs") {
        const obsId = (req.params.arguments as { items?: Array<{ job_id?: string }> })?.items?.[0]
          ?.job_id;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text:
                  mode === "observe" && obsId === "wc_job_bg"
                    ? JSON.stringify({
                        job: { job_id: "wc_job_echo", status: "completed" },
                        output: "job_id: wc_job_bg\nstatus: completed",
                      })
                    : `running\njob_id: ${obsId}\ncommand_execution_state: running`,
              },
            ],
          },
        });
      }
      if (
        req.params?.name === "call_runtime_tool" &&
        (req.params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "wc_job_bg | running | sleep 20\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relSpoof = spoofRoutes.bind(tidSpoof, binding, pxSpoof);
    await pxSpoof.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 20" } },
    });
    if (mode === "execute") {
      await pxSpoof.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "echo spoof" } },
      });
    }
    expect(pxSpoof.hasPendingStopWork?.()).toBe(true);
    const stopSpoof = await spoofRoutes.prepareStop(tidSpoof);
    expect(stopSpoof.confirmed).toBe(false);
    relSpoof();
    pxSpoof.close();
  }

  // 3. Active sibling jobs[] does not mask ID-less active job/wrapper uncertainty.
  for (const [label, siblingPayload] of [
    [
      "unattr-job",
      JSON.stringify({
        job: { status: "running", output: "job_id: wc_job_old\ncompleted" },
        jobs: [{ job_id: "wc_job_a", status: "running" }],
      }),
    ],
    [
      "unattr-wrapper",
      JSON.stringify({
        status: "running",
        output: "job_id: wc_job_old\ncompleted",
        jobs: [{ job_id: "wc_job_a", status: "running" }],
      }),
    ],
  ] as const) {
    const siblingRoutes = new RemoteRoutes();
    let discoveredOnStop = false;
    const tidSibling = ThreadId.make(`thread-r19-${label}`);
    const pxSibling = await connectWorkspace(binding, "tok", async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: unknown;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (req.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      if (req.params?.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: siblingPayload }] },
        });
      }
      if (req.params?.name === "observe_jobs") {
        const obsId = (req.params.arguments as { items?: Array<{ job_id?: string }> })?.items?.[0]
          ?.job_id;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text:
                  obsId === "wc_job_a"
                    ? "stopped; exit_code: 15\njob_id: wc_job_a"
                    : `running\njob_id: ${obsId}\ncommand_execution_state: running`,
              },
            ],
          },
        });
      }
      if (
        req.params?.name === "call_runtime_tool" &&
        (req.params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        discoveredOnStop = true;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "wc_job_unseen | running | sleep 30\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relSibling = siblingRoutes.bind(tidSibling, binding, pxSibling);
    await pxSibling.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 30" } },
    });
    const stopSibling = await siblingRoutes.prepareStop(tidSibling);
    expect(discoveredOnStop).toBe(true);
    expect(stopSibling.confirmed).toBe(false);
    relSibling();
    pxSibling.close();
  }

  // 4. Error-flagged ID-less execute responses without exit_code stay uncertain.
  for (const [label, mcpResult] of [
    [
      "plain-status-failed",
      { is_error: true, content: [{ type: "text", text: "status: failed" }] },
    ],
    [
      "plain-failed-line",
      {
        isError: true,
        content: [{ type: "text", text: "failed\nrunner gateway rejected launch" }],
      },
    ],
    [
      "json-output-failed",
      { content: [{ type: "text", text: JSON.stringify({ is_error: true, output: "failed" }) }] },
    ],
    [
      "nested-json-output-failed",
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              output: JSON.stringify({ is_error: true, status: "failed", output: "failed" }),
            }),
          },
        ],
      },
    ],
  ] as const) {
    const pxErrProof = await connectWorkspace(binding, "tok", async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: unknown;
        method: string;
        params?: { name?: string };
      };
      if (req.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      if (req.params?.name === "run_shell") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: mcpResult });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    });
    await pxErrProof.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    expect(pxErrProof.hasPendingStopWork?.()).toBe(true);
    pxErrProof.close();
  }

  // 5. JSON-RPC -32603 internal error stays fail-closed on both run_shell and edit_project_files.
  for (const toolName of ["run_shell", "edit_project_files"] as const) {
    const rpcErrRoutes = new RemoteRoutes();
    let virtualNow = 80_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
    const tidRpcErr = ThreadId.make(`thread-r19-32603-${toolName}`);
    const pxRpcErr = await connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: unknown;
          method: string;
          params?: { name?: string };
        };
        if (req.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          });
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              tools: [
                ...ALL_TOOLS,
                {
                  name: "edit_project_files",
                  inputSchema: {
                    type: "object",
                    properties: { project: { type: "string" }, edits: { type: "array" } },
                  },
                },
              ],
            },
          });
        }
        if (req.params?.name === toolName) {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32603, message: "Internal error after starting operation" },
          });
        }
        if (req.params?.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "wc_job_started | running\n" }] },
          });
        }
        if (req.params?.name === "call_runtime_tool") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "wc_job_started | running | sleep 9\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: "ok" }] },
        });
      },
      { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 2_000 },
    );
    try {
      const relRpcErr = rpcErrRoutes.bind(tidRpcErr, binding, pxRpcErr);
      await expect(
        pxRpcErr.handle({
          method: "tools/call",
          params: {
            name: toolName,
            arguments: toolName === "run_shell" ? { command: "x" } : { edits: [] },
          },
        }),
      ).rejects.toThrow();
      expect(pxRpcErr.hasPendingStopWork?.()).toBe(true);
      relRpcErr();
      expect(() =>
        rpcErrRoutes.bind(ThreadId.make(`other-r19-${toolName}`), binding, pxRpcErr),
      ).toThrow("Remote workspace busy");
      virtualNow += 500;
      const stopRpcErr = await rpcErrRoutes.prepareStop(tidRpcErr);
      expect(stopRpcErr.confirmed).toBe(false);
    } finally {
      nowSpy.mockRestore();
      pxRpcErr.close();
    }
  }
});

it("enforces outer ok/success:false envelopes, object-valued active wrapper conflicts, ID-less stdout isolation, and foreign ownership refusal", async () => {
  const routes = new RemoteRoutes();
  const makeSimpleProxy = (
    handler: (
      method: string,
      params: Record<string, unknown>,
      id: unknown,
    ) => Response | Promise<Response>,
  ) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        if (req.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          });
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        }
        if (req.params?.name === "list_project_files") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: { content: [{ type: "text", text: "ok" }] },
          });
        }
        return handler(req.method, req.params ?? {}, req.id);
      },
      { stopTimeoutMs: 1_000, mutationRecoveryGraceMs: 10 },
    );

  // 1. Outer ok:false / success:false in run_shell and observe_jobs stay fail-closed.
  for (const [label, outerResult] of [
    ["outer-ok-false", { ok: false, content: [{ type: "text", text: "failed" }] }],
    [
      "outer-success-false-json",
      { success: false, content: [{ type: "text", text: '{"output":"failed"}' }] },
    ],
  ] as const) {
    const r = new RemoteRoutes();
    const tid = ThreadId.make(`thread-r20-${label}`);
    const px = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({ jsonrpc: "2.0", id, result: outerResult });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_unseen | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const rel = r.bind(tid, binding, px);
    await px.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    expect(px.hasPendingStopWork?.()).toBe(true);
    expect((await r.prepareStop(tid)!).confirmed).toBe(false);
    rel();
    expect(() => r.bind(ThreadId.make(`other-r20-${label}`), binding, px)).toThrow(
      "Remote workspace busy",
    );
    px.close();
  }

  {
    const rObs = new RemoteRoutes();
    const tidObs = ThreadId.make("thread-r20-obs-ok-false");
    const pxObs = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "running\njob_id: wc_job_bg" }] },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { ok: false, content: [{ type: "text", text: "completed\njob_id: wc_job_bg" }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_bg | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relObs = rObs.bind(tidObs, binding, pxObs);
    await pxObs.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "bg" } },
    });
    expect((await rObs.prepareStop(tidObs)!).confirmed).toBe(false);
    relObs();
    pxObs.close();
  }

  // 2. Object-valued active wrapper output triggers list_jobs discovery instead of being masked by sibling jobs[].
  {
    let listCalled = false;
    const rObj = new RemoteRoutes();
    const tidObj = ThreadId.make("thread-r20-obj-wrapper");
    const pxObj = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "running",
                  jobs: [{ job_id: "wc_job_a", status: "running" }],
                  output: { output: "job_id: wc_job_old\ncompleted" },
                }),
              },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stopped; exit_code: 15\njob_id: wc_job_a" }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        listCalled = true;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_unseen | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relObj = rObj.bind(tidObj, binding, pxObj);
    await pxObj.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "x" } },
    });
    const stopObj = await rObj.prepareStop(tidObj);
    expect(listCalled).toBe(true);
    expect(stopObj.confirmed).toBe(false);
    relObj();
    pxObj.close();
  }

  // 3. ID-less JSON stdout and trailing multi-block plain text never clear active wc_job_bg or grant ownership.
  for (const [label, spoofPayload] of [
    [
      "status-exit-output",
      JSON.stringify({
        status: "completed",
        exit_code: 0,
        output: "job_id: wc_job_bg\nstatus: completed\n",
      }),
    ],
    [
      "exit-output",
      JSON.stringify({ exit_code: 0, output: "job_id: wc_job_bg\nstatus: completed\n" }),
    ],
    [
      "nested-data-exit-output",
      JSON.stringify({
        ok: true,
        output: {
          status: "completed",
          exit_code: 0,
          output: "job_id: wc_job_bg\nstatus: completed\n",
        },
      }),
    ],
    [
      "empty-jobs-output",
      JSON.stringify({ jobs: [], output: "job_id: wc_job_bg\nstatus: completed\n" }),
    ],
    [
      "plain-second-block",
      "completed; exit_code: 0\njob_id: wc_job_echo\njob_id: wc_job_bg\nstatus: completed",
    ],
  ] as const) {
    for (const phase of ["execute", "observe"] as const) {
      let step = 0;
      const tid = ThreadId.make(`thread-r20-${label}-${phase}`);
      const r = new RemoteRoutes();
      const px = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          step += 1;
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text:
                    step === 1
                      ? "running\njob_id: wc_job_bg\ncommand_execution_state: running"
                      : spoofPayload,
                },
              ],
            },
          });
        }
        if (params.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text:
                    phase === "observe"
                      ? spoofPayload
                      : "running\njob_id: wc_job_bg\ncommand_execution_state: running",
                },
              ],
            },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "wc_job_bg | running\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const rel = r.bind(tid, binding, px);
      await px.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "bg" } },
      });
      if (phase === "execute") {
        await px.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "echo spoof" } },
        });
      }
      expect(px.hasPendingStopWork?.()).toBe(true);
      expect((await r.prepareStop(tid)!).confirmed).toBe(false);
      rel();
      px.close();
    }

    // Also verify foreign ownership is never granted from JSON stdout or secondary plain-text blocks.
    const pxOwn = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: spoofPayload.replaceAll("wc_job_bg", "wc_job_foreign"),
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    await pxOwn.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "own" } },
    });
    await expect(
      pxOwn.handle({
        method: "tools/call",
        params: { name: "stop_job", arguments: { job_id: "wc_job_foreign" } },
      }),
    ).rejects.toThrow(/denied/i);
    pxOwn.close();
  }

  // 4. Plain-text ID-less headers followed by stdout cannot clear active wc_job_bg or claim ownership.
  for (const [label, followText, checkForeignId] of [
    [
      "completed-exit-plus-jobid-status",
      "completed; exit_code: 0\njob_id: wc_job_bg\nstatus: completed",
      true,
    ],
    [
      "completed-header-plus-jobid-status",
      "completed\ncommand_execution_state: completed\nexit_code: 0\njob_id: wc_job_bg\nstatus: completed",
      true,
    ],
    ["completed-exit-plus-jobid-only", "completed; exit_code: 0\njob_id: wc_job_bg", true],
    [
      "completed-exit-plus-running-status",
      "completed; exit_code: 0\njob_id: wc_job_bg\nstatus: running",
      true,
    ],
  ] as const) {
    const tidPlain = ThreadId.make(`thread-r21-${label}`);
    const rPlain = new RemoteRoutes();
    let stepPlain = 0;
    const pxPlain = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        stepPlain += 1;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text:
                  stepPlain === 1
                    ? "running\njob_id: wc_job_bg\ncommand_execution_state: running"
                    : followText,
              },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "running\njob_id: wc_job_bg\nstatus: running" }],
          },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_bg | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relPlain = rPlain.bind(tidPlain, binding, pxPlain);
    await pxPlain.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "bg" } },
    });
    await pxPlain.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "echo spoof" } },
    });
    expect(pxPlain.hasPendingStopWork?.()).toBe(true);
    expect(pxPlain.exportPendingState().activeJobIds).toContain("wc_job_bg");
    expect((await rPlain.prepareStop(tidPlain)!).confirmed).toBe(false);
    relPlain();
    pxPlain.close();

    if (checkForeignId) {
      let foreignControlCalled = false;
      const pxPlainOwn = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: followText.replaceAll("wc_job_bg", "wc_job_foreign") },
              ],
            },
          });
        }
        if (params.name === "observe_jobs" || params.name === "stop_job") {
          foreignControlCalled = true;
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "ok" }] },
        });
      });
      await pxPlainOwn.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "own-check" } },
      });
      await expect(
        pxPlainOwn.handle({
          method: "tools/call",
          params: { name: "stop_job", arguments: { job_id: "wc_job_foreign" } },
        }),
      ).rejects.toThrow(/denied/i);
      await expect(
        pxPlainOwn.handle({
          method: "tools/call",
          params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_foreign" }] } },
        }),
      ).rejects.toThrow(/denied/i);
      expect(foreignControlCalled).toBe(false);
      pxPlainOwn.close();
    }
  }

  // 5. Direct object-valued terminal wrapper conflicts retain uncertainExecute and run list_jobs.
  {
    let listCalledDirectObj = false;
    const rDirectObj = new RemoteRoutes();
    const tidDirectObj = ThreadId.make("thread-r21-direct-obj-conflict");
    const pxDirectObj = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "running",
                  jobs: [{ job_id: "wc_job_a", status: "running" }],
                  output: { status: "completed", exit_code: 0 },
                }),
              },
            ],
          },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stopped; exit_code: 15\njob_id: wc_job_a" }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        listCalledDirectObj = true;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_unseen | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relDirectObj = rDirectObj.bind(tidDirectObj, binding, pxDirectObj);
    await pxDirectObj.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "direct-obj" } },
    });
    expect(pxDirectObj.exportPendingState().uncertainExecute).toBe(true);
    const stopDirectObj = await rDirectObj.prepareStop(tidDirectObj);
    expect(listCalledDirectObj).toBe(true);
    expect(stopDirectObj.confirmed).toBe(false);
    relDirectObj();
    pxDirectObj.close();
  }

  // 6. Pending-state adoption transfers stop tracking without promoting output hints to job-control authority.
  for (const [label, hintPayload] of [
    [
      "json-output-hint",
      JSON.stringify({
        status: "completed",
        exit_code: 0,
        output: "job_id: wc_job_hint\nstatus: running",
      }),
    ],
    [
      "secondary-plain-block",
      "completed; exit_code: 0\njob_id: wc_job_done\nrunning\njob_id: wc_job_hint",
    ],
    ["owned-active-handoff", "pending\njob_id: wc_job_real\ncommand_execution_state: running"],
  ] as const) {
    const rHandoff = new RemoteRoutes();
    const tidHandoff = ThreadId.make(`thread-r21-handoff-${label}`);
    const makeHandoffProxy = () =>
      makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: hintPayload }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "running\njob_id: wc_job_real" }] },
        });
      });
    const pxTurn1 = await makeHandoffProxy();
    const relTurn1 = rHandoff.bind(tidHandoff, binding, pxTurn1);
    await pxTurn1.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    if (label === "owned-active-handoff") {
      expect(pxTurn1.exportPendingState().ownedJobIds).toEqual(["wc_job_real"]);
    } else {
      expect(pxTurn1.exportPendingState().activeJobIds).toContain("wc_job_hint");
      expect(pxTurn1.exportPendingState().ownedJobIds).toBeUndefined();
    }
    await expect(
      pxTurn1.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_hint" }] } },
      }),
    ).rejects.toThrow(/denied/i);
    relTurn1();
    pxTurn1.close();

    const pxTurn2 = await makeHandoffProxy();
    const relTurn2 = rHandoff.bind(tidHandoff, binding, pxTurn2);
    expect(pxTurn2.hasPendingStopWork?.()).toBe(true);
    await expect(
      pxTurn2.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_hint" }] } },
      }),
    ).rejects.toThrow(/denied/i);
    if (label === "owned-active-handoff") {
      await expect(
        pxTurn2.handle({
          method: "tools/call",
          params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_real" }] } },
        }),
      ).resolves.toBeDefined();
    }
    relTurn2();
    pxTurn2.close();
  }

  // 7. ID-less JSON failure wrapper with stringified attributed terminal output & outer error+exit_code on control tools.
  {
    const pxNestedAttr = await makeSimpleProxy((_m, _p, id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: "timeout",
                output: JSON.stringify({ job_id: "wc_job_bg", status: "completed", exit_code: 0 }),
              }),
            },
          ],
        },
      }),
    );
    await pxNestedAttr.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "timeout" } },
    });
    expect(pxNestedAttr.hasPendingStopWork?.()).toBe(true);
    pxNestedAttr.close();

    const rCtrlErr = new RemoteRoutes();
    const tidCtrlErr = ThreadId.make("thread-r21-ctrl-error-exit");
    let listErrCalled = false;
    const pxCtrlErr = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "empty?" }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        listErrCalled = true;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            error: "list_jobs failed",
            exit_code: 1,
            content: [{ type: "text", text: "No jobs." }],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    });
    const relCtrlErr = rCtrlErr.bind(tidCtrlErr, binding, pxCtrlErr);
    await pxCtrlErr.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "uncertain" } },
    });
    expect((await rCtrlErr.prepareStop(tidCtrlErr)!).confirmed).toBe(false);
    expect(listErrCalled).toBe(true);
    relCtrlErr();
    pxCtrlErr.close();

    const rObsCtrlErr = new RemoteRoutes();
    const tidObsCtrlErr = ThreadId.make("thread-r22-obs-error-exit");
    let obsErrCalled = false;
    const pxObsCtrlErr = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "running\njob_id: wc_job_bg" }] },
        });
      }
      if (params.name === "observe_jobs") {
        obsErrCalled = true;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            error: "observe_jobs failed",
            exit_code: 1,
            content: [{ type: "text", text: "completed\njob_id: wc_job_bg" }],
          },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_bg | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relObsCtrlErr = rObsCtrlErr.bind(tidObsCtrlErr, binding, pxObsCtrlErr);
    await pxObsCtrlErr.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "bg-obs-err" } },
    });
    expect((await rObsCtrlErr.prepareStop(tidObsCtrlErr)!).confirmed).toBe(false);
    expect(obsErrCalled).toBe(true);
    relObsCtrlErr();
    pxObsCtrlErr.close();
  }

  // 8. Conflicting wrappers with text-output IDs, consistent active plain-text headers, inline exit conflicts, and linear nested JSON.
  for (const [label, conflictText] of [
    [
      "obj-completed-nested-active",
      JSON.stringify({
        status: "running",
        output: { status: "completed", exit_code: 0, output: "job_id: wc_job_a\nstatus: running" },
      }),
    ],
    [
      "active-wrapper-with-exit-code",
      JSON.stringify({ status: "running", exit_code: 0, output: "running\njob_id: wc_job_a" }),
    ],
    [
      "obj-completed-nested-active-2",
      JSON.stringify({
        status: "running",
        output: { status: "completed", exit_code: 0, output: "running\njob_id: wc_job_a" },
      }),
    ],
    [
      "terminal-outer-active-inner",
      JSON.stringify({
        status: "completed",
        exit_code: 0,
        output: { status: "running", output: "running\njob_id: wc_job_a" },
      }),
    ],
    [
      "dual-unattributed-active",
      JSON.stringify({
        status: "running",
        output: { status: "running", output: "running\njob_id: wc_job_a" },
      }),
    ],
    [
      "active-outer-err-exit-inner",
      JSON.stringify({
        status: "running",
        output: { error: "failed", exit_code: 1, output: "running\njob_id: wc_job_a" },
      }),
    ],
    [
      "active-wrapper-completed-then-active",
      JSON.stringify({
        status: "running",
        output: "completed; exit_code: 0\nrunning\njob_id: wc_job_a",
      }),
    ],
    [
      "active-wrapper-done-job-then-active",
      JSON.stringify({
        status: "running",
        output: "completed\njob_id: wc_job_done\nrunning\njob_id: wc_job_a",
      }),
    ],
    [
      "active-wrapper-two-plain-blocks",
      JSON.stringify({
        status: "running",
        output: "running\njob_id: wc_job_a\nrunning\njob_id: wc_job_b",
      }),
    ],
    [
      "contradictory-json-aliases",
      JSON.stringify({
        status: "running",
        state: "completed",
        output: "running\ncommand_execution_state: running\njob_id: wc_job_a",
      }),
    ],
    [
      "attributed-contradictory-aliases",
      JSON.stringify({
        job_id: "wc_job_a",
        status: "running",
        state: "completed",
      }),
    ],
    [
      "attributed-active-with-exit-code",
      JSON.stringify({
        job_id: "wc_job_a",
        status: "running",
        exit_code: 0,
      }),
    ],
    [
      "idless-job-active-with-exit",
      JSON.stringify({
        job: {
          status: "running",
          exit_code: 0,
          output: "running\njob_id: wc_job_a",
        },
      }),
    ],
    [
      "idless-data-job-active-with-exit",
      JSON.stringify({
        output: {
          job: {
            status: "running",
            exit_code: 0,
            output: "running\njob_id: wc_job_a",
          },
        },
      }),
    ],
    [
      "active-root-completed-idless-job",
      JSON.stringify({
        status: "running",
        job: {
          status: "completed",
          exit_code: 0,
          output: "running\njob_id: wc_job_a",
        },
      }),
    ],
    [
      "dual-active-root-and-idless-job",
      JSON.stringify({
        status: "running",
        job: {
          status: "running",
          output: "running\njob_id: wc_job_a",
        },
      }),
    ],
    [
      "idless-job-multi-block-terminal",
      JSON.stringify({
        job: {
          status: "running",
          output: "running\njob_id: wc_job_a\ncompleted; exit_code: 0",
        },
      }),
    ],
    [
      "idless-job-multi-block-done-id",
      JSON.stringify({
        job: {
          status: "running",
          output: "running\njob_id: wc_job_a\ncompleted\njob_id: wc_job_done",
        },
      }),
    ],
    [
      "stateless-wrapper-multi-block",
      JSON.stringify({
        output: "running\njob_id: wc_job_a\ncompleted; exit_code: 0",
      }),
    ],
    [
      "neon-active-wrapper-json-msg-and-job",
      JSON.stringify({
        status: "running",
        output: JSON.stringify({ message: "hello" }),
        job: { output: "running\njob_id: wc_job_a" },
      }),
    ],
    [
      "neon-ok-nested-active-json-empty-and-job",
      JSON.stringify({
        status: "ok",
        output: { status: "running", output: "{}" },
        job: { output: "running\njob_id: wc_job_a" },
      }),
    ],
    [
      "neon-active-root-obj-plain-and-job",
      JSON.stringify({
        status: "running",
        output: {
          output: "hello plain text",
          job: { output: "running\njob_id: wc_job_a" },
        },
      }),
    ],
    [
      "neon-active-root-obj-json-and-job",
      JSON.stringify({
        status: "running",
        output: {
          output: JSON.stringify({ message: "hello" }),
          job: { output: "running\njob_id: wc_job_a" },
        },
      }),
    ],
    [
      "neon-active-root-obj-ok-plain-and-job",
      JSON.stringify({
        status: "running",
        output: {
          status: "ok",
          output: "plain text",
          job: { output: "running\njob_id: wc_job_a" },
        },
      }),
    ],
    [
      "neon-disjoint-root-and-job",
      JSON.stringify({
        status: "running",
        output: "running\njob_id: wc_job_a",
        job: { output: "running\njob_id: wc_job_b" },
      }),
    ],
  ] as const) {
    let listCalledConflict = false;
    const rConflict = new RemoteRoutes();
    const tidConflict = ThreadId.make(`thread-r22-text-conflict-${label}`);
    const pxConflict = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: conflictText }] },
        });
      }
      if (params.name === "observe_jobs") {
        const obsId = (params.arguments as { items?: Array<{ job_id?: string }> })?.items?.[0]
          ?.job_id;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text:
                  obsId === "wc_job_unseen"
                    ? "running\njob_id: wc_job_unseen\nstatus: running"
                    : `stopped; exit_code: 15\njob_id: ${obsId}`,
              },
            ],
          },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        listCalledConflict = true;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "wc_job_unseen | running\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relConflict = rConflict.bind(tidConflict, binding, pxConflict);
    await pxConflict.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    expect(pxConflict.exportPendingState().uncertainExecute).toBe(true);
    const stopConflict = await rConflict.prepareStop(tidConflict);
    expect(listCalledConflict).toBe(true);
    expect(stopConflict.confirmed).toBe(false);
    relConflict();
    pxConflict.close();
  }

  for (const [label, activeHeader] of [
    ["top-plus-status-running", "running\njob_id: wc_job_a\nstatus: running"],
    ["top-plus-ces-before-jobid", "running\ncommand_execution_state: running\njob_id: wc_job_a"],
  ] as const) {
    const pxOwned = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: activeHeader }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "running\njob_id: wc_job_a" }] },
      });
    });
    await pxOwned.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    expect(pxOwned.exportPendingState().uncertainExecute).toBe(false);
    expect(pxOwned.exportPendingState().ownedJobIds).toEqual(["wc_job_a"]);
    await expect(
      pxOwned.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_a" }] } },
      }),
    ).resolves.toBeDefined();
    pxOwned.close();
  }

  {
    const pxInlineExit = await makeSimpleProxy((_m, _p, id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "status: completed; exit_code: 0\nexit_code: 1" }],
        },
      }),
    );
    await pxInlineExit.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "dup-inline-exit" } },
    });
    expect(pxInlineExit.hasPendingStopWork?.()).toBe(true);
    expect(pxInlineExit.exportPendingState().uncertainExecute).toBe(true);
    pxInlineExit.close();
  }

  {
    const bulkJobs = Array.from({ length: 250 }, (_, idx) => ({
      job_id: `wc_job_bulk_${idx}`,
      status: "running",
      output: "ok",
    }));
    const bulkPayload = JSON.stringify({
      status: "running",
      output: JSON.stringify({ jobs: bulkJobs }),
    });
    const bulkObsPayload = JSON.stringify({ jobs: bulkJobs });
    const pxBulk = await makeSimpleProxy((_m, _p, id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: bulkPayload }],
        },
      }),
    );
    const pxBulkCtrl = await makeSimpleProxy((_m, _p, id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: bulkObsPayload }],
        },
      }),
    );
    const parseSpy = vi.spyOn(JSON, "parse");
    const origIncludes = Array.prototype.includes as (
      this: unknown[],
      searchElement: unknown,
      fromIndex?: number,
    ) => boolean;
    const origFilter = Array.prototype.filter as <T>(
      this: T[],
      predicate: (value: T, index: number, array: T[]) => unknown,
      thisArg?: unknown,
    ) => T[];
    let bulkIncludesCalls = 0;
    let bulkFilterCalls = 0;
    const includesSpy = vi.spyOn(Array.prototype, "includes").mockImplementation(function (
      this: unknown[],
      searchElement: unknown,
      fromIndex?: number,
    ) {
      if (typeof searchElement === "string" && searchElement.startsWith("wc_job_bulk_")) {
        bulkIncludesCalls += 1;
      }
      return origIncludes.call(this, searchElement, fromIndex);
    });
    const filterSpy = vi.spyOn(Array.prototype, "filter").mockImplementation(function (
      this: unknown[],
      predicate: (value: unknown, index: number, array: unknown[]) => unknown,
      thisArg?: unknown,
    ) {
      if (typeof this[0] === "string" && this[0].startsWith("wc_job_bulk_")) {
        bulkFilterCalls += 1;
      }
      return origFilter.call(this, predicate, thisArg);
    });
    let nestedParses = 0;
    let ctrlParses = 0;
    let execIncludesCalls = 0;
    let obsIncludesCalls = 0;
    try {
      await pxBulk.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "bulk-250" } },
      });
      nestedParses = parseSpy.mock.calls.filter(([arg]) =>
        String(arg).includes("wc_job_bulk_0"),
      ).length;
      parseSpy.mockClear();
      await pxBulkCtrl.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "bulk-250-ctrl" } },
      });
      execIncludesCalls = bulkIncludesCalls;
      bulkIncludesCalls = 0;
      await pxBulkCtrl.handle({
        method: "tools/call",
        params: {
          name: "observe_jobs",
          arguments: { items: bulkJobs.slice(0, 8).map((job) => ({ job_id: job.job_id })) },
        },
      });
      obsIncludesCalls = bulkIncludesCalls;
      ctrlParses = parseSpy.mock.calls.filter(([arg]) =>
        String(arg).includes("wc_job_bulk_0"),
      ).length;
    } finally {
      filterSpy.mockRestore();
      includesSpy.mockRestore();
      parseSpy.mockRestore();
      expect(nestedParses).toBeLessThanOrEqual(8);
      expect(ctrlParses).toBeLessThanOrEqual(8);
      expect(execIncludesCalls).toBe(0);
      expect(obsIncludesCalls).toBeLessThanOrEqual(8);
      expect(bulkFilterCalls).toBeLessThanOrEqual(4);
    }
    expect(pxBulk.exportPendingState().activeJobIds).toHaveLength(250);
    expect(pxBulkCtrl.exportPendingState().ownedJobIds).toHaveLength(250);
    pxBulk.close();
    pxBulkCtrl.close();
  }

  {
    const bulkNestedJson = Array.from({ length: 200 }, (_, idx) => ({
      job_id: `wc_job_bulk_njson_${idx}`,
      status: "running",
      output: JSON.stringify({ status: "running" }),
    }));
    const bulkNestedPayload = JSON.stringify({ jobs: bulkNestedJson });
    const pxBulkNested = await makeSimpleProxy((_m, _p, id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: bulkNestedPayload }] },
      }),
    );
    const origValuesDesc = Object.getOwnPropertyDescriptor(Set.prototype, "values")!;
    const origIterDesc = Object.getOwnPropertyDescriptor(Set.prototype, Symbol.iterator)!;
    const origSetIter = Set.prototype[Symbol.iterator];
    let nestedJsonCandidateVisits = 0;
    const wrapSetIter = function <T>(this: Set<T>): SetIterator<T> {
      const iter = origSetIter.call(this);
      const iterProxy: SetIterator<T> = new Proxy(iter, {
        get(target, prop) {
          if (prop === Symbol.iterator) {
            return () => iterProxy;
          }
          if (prop === "next") {
            return () => {
              const step = target.next();
              if (
                !step.done &&
                typeof step.value === "string" &&
                step.value.startsWith("wc_job_bulk_njson_")
              ) {
                nestedJsonCandidateVisits += 1;
              }
              return step;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return iterProxy;
    };
    Reflect.defineProperty(Set.prototype, "values", {
      ...origValuesDesc,
      value: wrapSetIter,
    });
    Reflect.defineProperty(Set.prototype, Symbol.iterator, {
      ...origIterDesc,
      value: wrapSetIter,
    });
    try {
      await pxBulkNested.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "bulk-200-nested-json" } },
      });
    } finally {
      Reflect.defineProperty(Set.prototype, "values", origValuesDesc);
      Reflect.defineProperty(Set.prototype, Symbol.iterator, origIterDesc);
    }
    expect(nestedJsonCandidateVisits).toBeLessThanOrEqual(2_500);
    expect(pxBulkNested.exportPendingState().activeJobIds).toHaveLength(200);
    pxBulkNested.close();
  }

  // 9. Contradictory `observe_jobs` responses preserve exclusion even when `list_jobs` returns empty, and zero-ID multi-block nested terminal headers stay uncertain.
  for (const [label, obsResponse] of [
    ["queued-with-exit", JSON.stringify({ job_id: "wc_job_obs", status: "queued", exit_code: 0 })],
    [
      "running-with-completed",
      JSON.stringify({ job_id: "wc_job_obs", status: "running", state: "completed" }),
    ],
    [
      "running-with-failed",
      JSON.stringify({
        job_id: "wc_job_obs",
        command_execution_state: "running",
        status: "failed",
      }),
    ],
    ["plain-running-with-exit", "status: running; exit_code: 0\njob_id: wc_job_obs"],
  ] as const) {
    const rObs = new RemoteRoutes();
    const tidObs = ThreadId.make(`thread-r24-obs-${label}`);
    const pxObs = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
        });
      }
      if (params.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: obsResponse }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "No jobs.\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relObs = rObs.bind(tidObs, binding, pxObs);
    await pxObs.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    relObs();
    const stopObs = await rObs.prepareStop(tidObs);
    expect(stopObs.confirmed).toBe(false);
    expect(() => rObs.bind(ThreadId.make(`next-${label}`), binding, pxObs)).toThrow(
      "Remote workspace busy",
    );
    pxObs.close();
  }

  for (const [label, zeroIdPayload] of [
    ["standalone", "completed; exit_code: 0\ncompleted; exit_code: 1"],
    [
      "wrapped",
      JSON.stringify({
        status: "completed",
        exit_code: 0,
        output: "completed; exit_code: 0\ncompleted; exit_code: 1",
      }),
    ],
  ] as const) {
    const pxZeroMulti = await makeSimpleProxy((_m, _p, id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: zeroIdPayload }] },
      }),
    );
    await pxZeroMulti.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: `zero-${label}` } },
    });
    expect(pxZeroMulti.exportPendingState().uncertainExecute).toBe(true);
    pxZeroMulti.close();
  }

  // 10. Durable contradictory observations hold across stop retries, transient errors, and same-thread handoffs,
  //     while clean transient errors without contradiction still recover via `list_jobs` absence.
  {
    // (a) Direct contradictory `observe_jobs` -> stop with transient error + empty list_jobs -> still blocked.
    const rDirectObs = new RemoteRoutes();
    const tidDirectObs = ThreadId.make("thread-r25-direct-obs-retry");
    let obsRoundDirect = 0;
    const pxDirectObs = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
        });
      }
      if (params.name === "observe_jobs") {
        obsRoundDirect += 1;
        return Response.json({
          jsonrpc: "2.0",
          id,
          result:
            obsRoundDirect === 1
              ? {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        job_id: "wc_job_obs",
                        status: "running",
                        state: "completed",
                      }),
                    },
                  ],
                }
              : { isError: true, content: [{ type: "text", text: "temporary error" }] },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "No jobs.\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relDirectObs = rDirectObs.bind(tidDirectObs, binding, pxDirectObs);
    await pxDirectObs.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "direct-obs" } },
    });
    await pxDirectObs.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs" }] } },
    });
    relDirectObs();
    expect((await rDirectObs.prepareStop(tidDirectObs)).confirmed).toBe(false);
    expect(() => rDirectObs.bind(ThreadId.make("next-direct-obs"), binding, pxDirectObs)).toThrow(
      "Remote workspace busy",
    );
    pxDirectObs.close();

    // (b) Contradictory stop -> retry with transient JSON ok:false -> still blocked -> authoritative terminal confirms & unlocks.
    const rRetryObs = new RemoteRoutes();
    const tidRetryObs = ThreadId.make("thread-r25-stop-retry");
    let obsStage = 0;
    const pxRetryObs = await makeSimpleProxy((_m, params, id) => {
      if (params.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
        });
      }
      if (params.name === "observe_jobs") {
        obsStage += 1;
        if (obsStage === 1) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ job_id: "wc_job_obs", status: "queued", exit_code: 0 }),
                },
              ],
            },
          });
        }
        if (obsStage === 2) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: JSON.stringify({ ok: false, error: "wait timed out" }) },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: "stopped; exit_code: 15\njob_id: wc_job_obs" }],
          },
        });
      }
      if (
        params.name === "call_runtime_tool" &&
        (params.arguments as { tool?: string })?.tool === "list_jobs"
      ) {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "No jobs.\n" }] },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stop_effect: requested" }] },
      });
    });
    const relRetryObs = rRetryObs.bind(tidRetryObs, binding, pxRetryObs);
    await pxRetryObs.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "stop-retry" } },
    });
    relRetryObs();
    expect((await rRetryObs.prepareStop(tidRetryObs)).confirmed).toBe(false);
    expect((await rRetryObs.prepareStop(tidRetryObs)).confirmed).toBe(false);
    expect(() => rRetryObs.bind(ThreadId.make("blocked-retry"), binding, pxRetryObs)).toThrow(
      "Remote workspace busy",
    );
    expect((await rRetryObs.prepareStop(tidRetryObs)).confirmed).toBe(true);
    const relAfterConfirm = rRetryObs.bind(ThreadId.make("unlocked-retry"), binding, pxRetryObs);
    relAfterConfirm();
    pxRetryObs.close();

    // (c) Contradictory direct observation (including isError:true) survives same-thread handoff.
    for (const [label, directObsRes] of [
      [
        "plain-contradict",
        {
          content: [
            {
              type: "text",
              text: JSON.stringify({ job_id: "wc_job_obs", status: "running", state: "completed" }),
            },
          ],
        },
      ],
      [
        "isError-contradict",
        {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ job_id: "wc_job_obs", status: "running", state: "completed" }),
            },
          ],
        },
      ],
    ] as const) {
      const rHandoffObs = new RemoteRoutes();
      const tidHandoffObs = ThreadId.make(`thread-r25-handoff-${label}`);
      const makeObsHandoffProxy = () =>
        makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result:
                params.arguments &&
                (params.arguments as { wake_on?: string }).wake_on === "all_terminal"
                  ? { isError: true, content: [{ type: "text", text: "temporary error" }] }
                  : directObsRes,
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
      const pxH1 = await makeObsHandoffProxy();
      const relH1 = rHandoffObs.bind(tidHandoffObs, binding, pxH1);
      await pxH1.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: label } },
      });
      await expect(
        pxH1.handle({
          method: "tools/call",
          params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs" }] } },
        }),
      ).resolves.toBeDefined();
      relH1();
      const pxH2 = await makeObsHandoffProxy();
      const relH2 = rHandoffObs.bind(tidHandoffObs, binding, pxH2);
      relH2();
      expect((await rHandoffObs.prepareStop(tidHandoffObs)).confirmed).toBe(false);
      expect(() =>
        rHandoffObs.bind(ThreadId.make(`other-handoff-${label}`), binding, pxH2),
      ).toThrow("Remote workspace busy");
      pxH1.close();
      pxH2.close();
    }

    // (d) Pure transient JSON errors without prior contradiction still recover via `list_jobs` absence.
    for (const [label, transientJson] of [
      ["wait-timed-out", JSON.stringify({ ok: false, error: "wait timed out" })],
      [
        "job-not-found",
        JSON.stringify({ ok: false, job_id: "wc_job_obs", error: "job not found" }),
      ],
    ] as const) {
      const rTrans = new RemoteRoutes();
      const tidTrans = ThreadId.make(`thread-r25-transient-${label}`);
      const pxTrans = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: transientJson }] },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relTrans = rTrans.bind(tidTrans, binding, pxTrans);
      await pxTrans.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: label } },
      });
      relTrans();
      expect((await rTrans.prepareStop(tidTrans)).confirmed).toBe(true);
      pxTrans.close();
    }

    // (e) Cross-record contradictions (`job` active + `jobs[0]` terminal/invalid) persist across retries and handoffs.
    for (const [label, crossPayload] of [
      [
        "job-running-jobs-completed",
        JSON.stringify({
          job: { job_id: "wc_job_obs", status: "running" },
          jobs: [{ job_id: "wc_job_obs", status: "completed" }],
        }),
      ],
      [
        "job-running-jobs-invalid",
        JSON.stringify({
          job: { job_id: "wc_job_obs", status: "running" },
          jobs: [{ job_id: "wc_job_obs", status: "queued", exit_code: 0 }],
        }),
      ],
    ] as const) {
      const rCrossRetry = new RemoteRoutes();
      const tidCrossRetry = ThreadId.make(`thread-r26-cross-retry-${label}`);
      let crossObsRound = 0;
      const pxCrossRetry = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          crossObsRound += 1;
          return Response.json({
            jsonrpc: "2.0",
            id,
            result:
              crossObsRound === 1
                ? { content: [{ type: "text", text: crossPayload }] }
                : { isError: true, content: [{ type: "text", text: "temporary error" }] },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relCrossRetry = rCrossRetry.bind(tidCrossRetry, binding, pxCrossRetry);
      await pxCrossRetry.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: label } },
      });
      relCrossRetry();
      expect((await rCrossRetry.prepareStop(tidCrossRetry)).confirmed).toBe(false);
      expect((await rCrossRetry.prepareStop(tidCrossRetry)).confirmed).toBe(false);
      expect(() =>
        rCrossRetry.bind(ThreadId.make(`other-cross-retry-${label}`), binding, pxCrossRetry),
      ).toThrow("Remote workspace busy");
      pxCrossRetry.close();

      const rCrossHandoff = new RemoteRoutes();
      const tidCrossHandoff = ThreadId.make(`thread-r26-cross-handoff-${label}`);
      const makeCrossHandoffProxy = () =>
        makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result:
                params.arguments &&
                (params.arguments as { wake_on?: string }).wake_on === "all_terminal"
                  ? { isError: true, content: [{ type: "text", text: "temporary error" }] }
                  : { content: [{ type: "text", text: crossPayload }] },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
      const pxCross1 = await makeCrossHandoffProxy();
      const relCross1 = rCrossHandoff.bind(tidCrossHandoff, binding, pxCross1);
      await pxCross1.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: label } },
      });
      await pxCross1.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs" }] } },
      });
      expect(pxCross1.exportPendingState().contradictedJobIds).toContain("wc_job_obs");
      relCross1();
      const pxCross2 = await makeCrossHandoffProxy();
      const relCross2 = rCrossHandoff.bind(tidCrossHandoff, binding, pxCross2);
      relCross2();
      expect((await rCrossHandoff.prepareStop(tidCrossHandoff)).confirmed).toBe(false);
      expect(() =>
        rCrossHandoff.bind(ThreadId.make(`other-cross-handoff-${label}`), binding, pxCross2),
      ).toThrow("Remote workspace busy");
      pxCross1.close();
      pxCross2.close();
    }

    // (f) Truncated, foreign-ID, stateless, and malformed-ID observations refuse `list_jobs` absence recovery.
    for (const [label, obsResult] of [
      [
        "truncated-json-isError",
        {
          isError: true,
          content: [{ type: "text", text: '{"job_id":"wc_job_obs","status":"running"' }],
        },
      ],
      [
        "foreign-completed-record",
        {
          content: [
            { type: "text", text: JSON.stringify({ job_id: "wc_job_other", status: "completed" }) },
          ],
        },
      ],
      [
        "stateless-record",
        { content: [{ type: "text", text: JSON.stringify({ job_id: "wc_job_obs" }) }] },
      ],
      [
        "invalid-job-id-error-envelope",
        {
          isError: true,
          content: [{ type: "text", text: '{"ok":false,"job_id":123,"error":"bad"}' }],
        },
      ],
    ] as const) {
      const rIneligible = new RemoteRoutes();
      const tidIneligible = ThreadId.make(`thread-r26-ineligible-${label}`);
      let ineligibleRound = 0;
      const pxIneligible = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          ineligibleRound += 1;
          return Response.json({
            jsonrpc: "2.0",
            id,
            result:
              ineligibleRound === 1
                ? obsResult
                : { isError: true, content: [{ type: "text", text: "temporary error" }] },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relIneligible = rIneligible.bind(tidIneligible, binding, pxIneligible);
      await pxIneligible.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: label } },
      });
      relIneligible();
      expect((await rIneligible.prepareStop(tidIneligible)).confirmed).toBe(false);
      expect((await rIneligible.prepareStop(tidIneligible)).confirmed).toBe(false);
      expect(() =>
        rIneligible.bind(ThreadId.make(`other-ineligible-${label}`), binding, pxIneligible),
      ).toThrow("Remote workspace busy");
      pxIneligible.close();
    }

    // (g) Delayed older direct observation cannot clear a newer contradiction.
    {
      const rConc = new RemoteRoutes();
      const tidConc = ThreadId.make("thread-r26-concurrent-observe");
      let obsCallCount = 0;
      let releaseOlderObserve!: () => void;
      const olderObserveGate = new Promise<void>((res) => {
        releaseOlderObserve = res;
      });
      let markOlderStarted!: () => void;
      const olderStarted = new Promise<void>((res) => {
        markOlderStarted = res;
      });
      let stopObsRound = 0;
      const pxConc = await makeSimpleProxy(async (_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          if (
            params.arguments &&
            (params.arguments as { wake_on?: string }).wake_on === "all_terminal"
          ) {
            stopObsRound += 1;
            return Response.json({
              jsonrpc: "2.0",
              id,
              result:
                stopObsRound === 1
                  ? { isError: true, content: [{ type: "text", text: "temporary error" }] }
                  : {
                      content: [
                        { type: "text", text: "stopped; exit_code: 15\njob_id: wc_job_obs" },
                      ],
                    },
            });
          }
          obsCallCount += 1;
          if (obsCallCount === 1) {
            markOlderStarted();
            await olderObserveGate;
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: "stopped; exit_code: 15\njob_id: wc_job_obs" }],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ job_id: "wc_job_obs", status: "queued", exit_code: 0 }),
                },
              ],
            },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relConc = rConc.bind(tidConc, binding, pxConc);
      await pxConc.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "conc" } },
      });
      const olderObsPromise = pxConc.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs" }] } },
      });
      await olderStarted;
      await pxConc.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs" }] } },
      });
      expect(pxConc.exportPendingState().contradictedJobIds).toContain("wc_job_obs");
      releaseOlderObserve();
      await olderObsPromise;
      expect(pxConc.exportPendingState().contradictedJobIds).toContain("wc_job_obs");
      relConc();
      expect(() => rConc.bind(ThreadId.make("other-conc"), binding, pxConc)).toThrow(
        "Remote workspace busy",
      );
      expect((await rConc.prepareStop(tidConc)).confirmed).toBe(false);
      expect((await rConc.prepareStop(tidConc)).confirmed).toBe(true);
      const relAfterConc = rConc.bind(ThreadId.make("after-conc"), binding, pxConc);
      relAfterConc();
      pxConc.close();
    }

    // (h) Plain-text `isError: true` not-found error recovers via clean `list_jobs` absence.
    {
      const rPlainNotFound = new RemoteRoutes();
      const tidPlainNotFound = ThreadId.make("thread-r26-plain-not-found");
      const pxPlainNotFound = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "error: job not found" }] },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relPlainNotFound = rPlainNotFound.bind(tidPlainNotFound, binding, pxPlainNotFound);
      await pxPlainNotFound.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "not-found" } },
      });
      relPlainNotFound();
      expect((await rPlainNotFound.prepareStop(tidPlainNotFound)).confirmed).toBe(true);
      pxPlainNotFound.close();
    }

    // (i) Multi-representation MCP contradictions (outer result, structuredContent, multi-item content) block release.
    for (const [label, conflictObsResult] of [
      [
        "outer-running-content-completed",
        {
          job_id: "wc_job_obs",
          status: "running",
          content: [
            { type: "text", text: JSON.stringify({ job_id: "wc_job_obs", status: "completed" }) },
          ],
        },
      ],
      [
        "structuredContent-running-content-completed",
        {
          structuredContent: { job_id: "wc_job_obs", status: "running" },
          content: [
            { type: "text", text: JSON.stringify({ job_id: "wc_job_obs", status: "completed" }) },
          ],
        },
      ],
      [
        "multi-content-terminal-and-running",
        {
          content: [
            { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_obs" },
            { type: "text", text: JSON.stringify({ job_id: "wc_job_obs", status: "running" }) },
          ],
        },
      ],
    ] as const) {
      for (const directFirst of [false, true] as const) {
        const rMulti = new RemoteRoutes();
        const tidMulti = ThreadId.make(
          `thread-r27-multi-${label}-${directFirst ? "direct" : "stop"}`,
        );
        let multiRound = 0;
        const pxMulti = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
            });
          }
          if (params.name === "observe_jobs") {
            multiRound += 1;
            return Response.json({
              jsonrpc: "2.0",
              id,
              result:
                multiRound === 1
                  ? conflictObsResult
                  : { isError: true, content: [{ type: "text", text: "temporary error" }] },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relMulti = rMulti.bind(tidMulti, binding, pxMulti);
        await pxMulti.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        if (directFirst) {
          await pxMulti.handle({
            method: "tools/call",
            params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs" }] } },
          });
          expect(pxMulti.exportPendingState().contradictedJobIds).toContain("wc_job_obs");
        }
        relMulti();
        expect((await rMulti.prepareStop(tidMulti)).confirmed).toBe(false);
        expect(() =>
          rMulti.bind(ThreadId.make(`other-r27-${label}-${directFirst}`), binding, pxMulti),
        ).toThrow("Remote workspace busy");
        pxMulti.close();
      }
    }

    // (j) Active record carrying an explicit failure (`ok: false`) persists contradiction across retries and handoff.
    {
      const activeFailedPayload = JSON.stringify({
        jobs: [{ job_id: "wc_job_obs", status: "running", ok: false }],
      });
      const rActFail = new RemoteRoutes();
      const tidActFail = ThreadId.make("thread-r27-active-ok-false");
      let actFailRound = 0;
      const pxActFail = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          actFailRound += 1;
          return Response.json({
            jsonrpc: "2.0",
            id,
            result:
              actFailRound === 1
                ? { content: [{ type: "text", text: activeFailedPayload }] }
                : { isError: true, content: [{ type: "text", text: "temporary error" }] },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relActFail = rActFail.bind(tidActFail, binding, pxActFail);
      await pxActFail.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "active-ok-false" } },
      });
      relActFail();
      expect((await rActFail.prepareStop(tidActFail)).confirmed).toBe(false);
      expect((await rActFail.prepareStop(tidActFail)).confirmed).toBe(false);
      expect(() =>
        rActFail.bind(ThreadId.make("other-active-ok-false"), binding, pxActFail),
      ).toThrow("Remote workspace busy");
      pxActFail.close();

      const rActFailHandoff = new RemoteRoutes();
      const tidActFailHandoff = ThreadId.make("thread-r27-active-ok-false-handoff");
      const makeActFailProxy = () =>
        makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result:
                params.arguments &&
                (params.arguments as { wake_on?: string }).wake_on === "all_terminal"
                  ? { isError: true, content: [{ type: "text", text: "temporary error" }] }
                  : { content: [{ type: "text", text: activeFailedPayload }] },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
      const pxAf1 = await makeActFailProxy();
      const relAf1 = rActFailHandoff.bind(tidActFailHandoff, binding, pxAf1);
      await pxAf1.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "af" } },
      });
      await pxAf1.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs" }] } },
      });
      expect(pxAf1.exportPendingState().contradictedJobIds).toContain("wc_job_obs");
      relAf1();
      const pxAf2 = await makeActFailProxy();
      const relAf2 = rActFailHandoff.bind(tidActFailHandoff, binding, pxAf2);
      relAf2();
      expect((await rActFailHandoff.prepareStop(tidActFailHandoff)).confirmed).toBe(false);
      expect(() => rActFailHandoff.bind(ThreadId.make("other-af-handoff"), binding, pxAf2)).toThrow(
        "Remote workspace busy",
      );
      pxAf1.close();
      pxAf2.close();
    }

    // (k) Cross-record contradictory `run_shell` output marks uncertainExecute and contradictedJobIds durably across handoffs.
    {
      const execContraPayload = JSON.stringify({
        job: { job_id: "wc_job_exec_c", status: "running" },
        jobs: [{ job_id: "wc_job_exec_c", status: "completed" }],
      });
      const rExecContra = new RemoteRoutes();
      const tidExecContra = ThreadId.make("thread-r27-exec-contradict");
      const makeExecContraProxy = () =>
        makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: execContraPayload }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { isError: true, content: [{ type: "text", text: "temporary error" }] },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
      const pxEc1 = await makeExecContraProxy();
      const relEc1 = rExecContra.bind(tidExecContra, binding, pxEc1);
      await pxEc1.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "exec-contra" } },
      });
      const pendingEc1 = pxEc1.exportPendingState();
      expect(pendingEc1.uncertainExecute).toBe(true);
      expect(pendingEc1.contradictedJobIds).toContain("wc_job_exec_c");
      relEc1();
      const pxEc2 = await makeExecContraProxy();
      const relEc2 = rExecContra.bind(tidExecContra, binding, pxEc2);
      relEc2();
      expect((await rExecContra.prepareStop(tidExecContra)).confirmed).toBe(false);
      expect(() => rExecContra.bind(ThreadId.make("other-ec"), binding, pxEc2)).toThrow(
        "Remote workspace busy",
      );
      pxEc1.close();
      pxEc2.close();
    }

    // (l) Truncated HTTP JSON-RPC, result:null, -32602 invalid-params, and outer/structuredContent incomplete `list_jobs` refuse absence confirmation.
    for (const obsBadMode of [
      "truncated-http-json",
      "result-null",
      "jsonrpc-invalid-params",
    ] as const) {
      const rBadProto = new RemoteRoutes();
      const tidBadProto = ThreadId.make(`thread-r27-proto-${obsBadMode}`);
      const pxBadProto = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          if (obsBadMode === "truncated-http-json") {
            return new Response(`{"jsonrpc":"2.0","id":${id},"result":{"content":`, {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (obsBadMode === "result-null") {
            return Response.json({ jsonrpc: "2.0", id, result: null });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "invalid params" },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relBadProto = rBadProto.bind(tidBadProto, binding, pxBadProto);
      await pxBadProto.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: obsBadMode } },
      });
      relBadProto();
      expect((await rBadProto.prepareStop(tidBadProto)).confirmed).toBe(false);
      expect(() =>
        rBadProto.bind(ThreadId.make(`other-proto-${obsBadMode}`), binding, pxBadProto),
      ).toThrow("Remote workspace busy");
      pxBadProto.close();
    }

    for (const [label, badListResult] of [
      ["outer-truncated", { truncated: true, content: [{ type: "text", text: "No jobs.\n" }] }],
      ["outer-has-more", { has_more: true, content: [{ type: "text", text: "No jobs.\n" }] }],
      [
        "outer-matched-count",
        { matched_count: 1, content: [{ type: "text", text: "No jobs.\n" }] },
      ],
      [
        "structured-running-vs-no-jobs",
        {
          structuredContent: { jobs: [{ job_id: "wc_job_obs", status: "running" }] },
          content: [{ type: "text", text: "No jobs.\n" }],
        },
      ],
    ] as const) {
      const rBadList = new RemoteRoutes();
      const tidBadList = ThreadId.make(`thread-r27-list-${label}`);
      const pxBadList = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "temporary error" }] },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({ jsonrpc: "2.0", id, result: badListResult });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relBadList = rBadList.bind(tidBadList, binding, pxBadList);
      await pxBadList.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: label } },
      });
      relBadList();
      expect((await rBadList.prepareStop(tidBadList)).confirmed).toBe(false);
      expect(() => rBadList.bind(ThreadId.make(`other-list-${label}`), binding, pxBadList)).toThrow(
        "Remote workspace busy",
      );
      pxBadList.close();
    }

    // (m) Plain-text `error: job not found` without outer `isError: true` recovers cleanly via empty `list_jobs`.
    {
      const rPlainNoFlag = new RemoteRoutes();
      const tidPlainNoFlag = ThreadId.make("thread-r27-plain-not-found-no-flag");
      const pxPlainNoFlag = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_obs" }] },
          });
        }
        if (params.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "error: job not found" }] },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relPlainNoFlag = rPlainNoFlag.bind(tidPlainNoFlag, binding, pxPlainNoFlag);
      await pxPlainNoFlag.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "not-found-plain" } },
      });
      relPlainNoFlag();
      expect((await rPlainNoFlag.prepareStop(tidPlainNoFlag)).confirmed).toBe(true);
      pxPlainNoFlag.close();
    }

    // (n) Plain-text command body diagnostics containing `error:` or `ok: false` after the header separator
    // do not poison termination (via execute or observe_jobs) or deadlock subsequent writers.
    {
      const diagText =
        "failed; exit_code: 1\njob_id: wc_job_rustc\n\nCompiling demo v0.1.0\nerror: expected `;`, found `}`\nok: false";
      const makeDiagProxy = (execText: string, obsText = diagText) =>
        makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: execText }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: obsText }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });

      const rBodyDiag = new RemoteRoutes();
      const tidBodyDiagExec = ThreadId.make("thread-r28-body-diag-exec");
      const pxBodyDiagExec = await makeDiagProxy(diagText);
      const relBodyDiagExec = rBodyDiag.bind(tidBodyDiagExec, binding, pxBodyDiagExec);
      await pxBodyDiagExec.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "cargo check" } },
      });
      expect(pxBodyDiagExec.exportPendingState().uncertainExecute).toBe(false);
      relBodyDiagExec();
      expect((await rBodyDiag.prepareStop(tidBodyDiagExec)).confirmed).toBe(true);
      pxBodyDiagExec.close();

      const tidBodyDiagObs = ThreadId.make("thread-r28-body-diag-obs");
      const pxBodyDiagObs = await makeDiagProxy("running\njob_id: wc_job_rustc", diagText);
      const relBodyDiagObs = rBodyDiag.bind(tidBodyDiagObs, binding, pxBodyDiagObs);
      await pxBodyDiagObs.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "cargo check async" } },
      });
      relBodyDiagObs();
      expect((await rBodyDiag.prepareStop(tidBodyDiagObs)).confirmed).toBe(true);
      pxBodyDiagObs.close();

      const tidBodyDiagNext = ThreadId.make("thread-r28-body-diagnostics-next");
      const pxBodyDiagNext = await makeDiagProxy("completed; exit_code: 0\njob_id: wc_job_next");
      const relBodyDiagNext = rBodyDiag.bind(tidBodyDiagNext, binding, pxBodyDiagNext);
      await pxBodyDiagNext.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "echo ok" } },
      });
      relBodyDiagNext();
      expect((await rBodyDiag.prepareStop(tidBodyDiagNext)).confirmed).toBe(true);
      pxBodyDiagNext.close();
    }

    // (o) Complementary split plain-text header items confirm termination cleanly, while contradictory
    // non-coalescible plain-text items still fail closed.
    {
      const rSplitClean = new RemoteRoutes();
      const tidSplitClean = ThreadId.make("thread-r28-split-clean");
      const makeSplitCleanProxy = (execItems: ReadonlyArray<Record<string, unknown>>) =>
        makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: execItems },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
      const pxSplitClean = await makeSplitCleanProxy([
        { type: "text", text: "completed; exit_code: 0" },
        { type: "text", text: "job_id: wc_job_split" },
      ]);
      const relSplitClean = rSplitClean.bind(tidSplitClean, binding, pxSplitClean);
      await pxSplitClean.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "split-clean" } },
      });
      relSplitClean();
      expect((await rSplitClean.prepareStop(tidSplitClean)).confirmed).toBe(true);
      pxSplitClean.close();
      const tidSplitCleanNext = ThreadId.make("thread-r28-split-clean-next");
      const pxSplitCleanNext = await makeSplitCleanProxy([
        { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_split_next" },
      ]);
      const relSplitCleanNext = rSplitClean.bind(tidSplitCleanNext, binding, pxSplitCleanNext);
      await pxSplitCleanNext.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "split-next" } },
      });
      relSplitCleanNext();
      expect((await rSplitClean.prepareStop(tidSplitCleanNext)).confirmed).toBe(true);
      pxSplitCleanNext.close();

      const rSplitBad = new RemoteRoutes();
      const tidSplitBad = ThreadId.make("thread-r28-split-bad");
      const pxSplitBad = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: "completed; exit_code: 0\njob_id: wc_job_split_bad\n\nstdout",
                },
                { type: "text", text: "running" },
              ],
            },
          });
        }
        if (params.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: "completed; exit_code: 0\njob_id: wc_job_split_bad\n\nstdout",
                },
                { type: "text", text: "running" },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relSplitBad = rSplitBad.bind(tidSplitBad, binding, pxSplitBad);
      await pxSplitBad.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "split-bad" } },
      });
      relSplitBad();
      expect((await rSplitBad.prepareStop(tidSplitBad)).confirmed).toBe(false);
      expect(() => rSplitBad.bind(ThreadId.make("other-split-bad"), binding, pxSplitBad)).toThrow(
        "Remote workspace busy",
      );
      pxSplitBad.close();
    }

    // (p) Leading-whitespace unattributed active item `\nstatus: running` paired with a terminal
    // item preserves contradiction across retries and keeps blocking new writers.
    {
      const rLeadWs = new RemoteRoutes();
      const tidLeadWs = ThreadId.make("thread-r29-leading-ws");
      let obsStep = 0;
      const pxLeadWs = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_live" }] },
          });
        }
        if (params.name === "observe_jobs") {
          obsStep += 1;
          return Response.json({
            jsonrpc: "2.0",
            id,
            result:
              obsStep === 1
                ? {
                    content: [
                      { type: "text", text: "\nstatus: running" },
                      { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_live" },
                    ],
                  }
                : { content: [{ type: "text", text: "error: job not found" }] },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relLeadWs = rLeadWs.bind(tidLeadWs, binding, pxLeadWs);
      await pxLeadWs.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "lead-ws" } },
      });
      relLeadWs();
      expect((await rLeadWs.prepareStop(tidLeadWs)).confirmed).toBe(false);
      expect((await rLeadWs.prepareStop(tidLeadWs)).confirmed).toBe(false);
      expect(() => rLeadWs.bind(ThreadId.make("other-lead-ws"), binding, pxLeadWs)).toThrow(
        "Remote workspace busy",
      );
      pxLeadWs.close();
    }

    // (q) ID-less execute responses isolate contradictory/error second items without `joinedText` masking,
    // while complementary split ID-less terminal headers still confirm cleanly.
    {
      for (const [label, items] of [
        [
          "idless-active-after-body",
          [
            { type: "text", text: "completed; exit_code: 0\n\nstdout" },
            { type: "text", text: "running" },
          ],
        ],
        [
          "idless-gateway-err-after-body",
          [
            { type: "text", text: "completed; exit_code: 0\n\nstdout" },
            { type: "text", text: "ok: false\nerror: gateway failed" },
          ],
        ],
        [
          "idless-bogus-after-body",
          [
            { type: "text", text: "completed; exit_code: 0\n\nstdout" },
            { type: "text", text: "status: bogus_state" },
          ],
        ],
        [
          "idless-err-second-item",
          [
            { type: "text", text: "completed; exit_code: 0" },
            { type: "text", text: "error: gateway failed" },
          ],
        ],
      ] as const) {
        const rIdlessBad = new RemoteRoutes();
        const tidIdlessBad = ThreadId.make(`thread-r29-${label}`);
        let listJobsCalls = 0;
        const pxIdlessBad = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: items },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            listJobsCalls += 1;
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { isError: true, content: [{ type: "text", text: "error: unavailable" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relIdlessBad = rIdlessBad.bind(tidIdlessBad, binding, pxIdlessBad);
        await pxIdlessBad.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        expect(pxIdlessBad.exportPendingState().uncertainExecute).toBe(true);
        expect(pxIdlessBad.hasPendingStopWork?.()).toBe(true);
        relIdlessBad();
        expect((await rIdlessBad.prepareStop(tidIdlessBad)).confirmed).toBe(false);
        expect(listJobsCalls).toBe(1);
        pxIdlessBad.close();
      }

      const rIdlessSplitClean = new RemoteRoutes();
      const tidIdlessSplitClean = ThreadId.make("thread-r29-idless-split-clean");
      const pxIdlessSplitClean = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "completed" },
                { type: "text", text: "exit_code: 0\n\nstdout" },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relIdlessSplitClean = rIdlessSplitClean.bind(
        tidIdlessSplitClean,
        binding,
        pxIdlessSplitClean,
      );
      await pxIdlessSplitClean.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "idless-split-clean" } },
      });
      expect(pxIdlessSplitClean.exportPendingState().uncertainExecute).toBe(false);
      relIdlessSplitClean();
      expect((await rIdlessSplitClean.prepareStop(tidIdlessSplitClean)).confirmed).toBe(true);
      pxIdlessSplitClean.close();
    }

    // (r) Leading-blank or non-first plain-text `observe_jobs` items and leading-blank coalescing
    // attempts never confirm termination or release writer exclusion.
    {
      for (const [label, obsItems] of [
        [
          "leading-blank-explicit",
          [{ type: "text", text: "\ncompleted; exit_code: 0\njob_id: wc_job_live" }],
        ],
        [
          "non-first-prefix-explicit",
          [
            { type: "text", text: "output:" },
            { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_live" },
          ],
        ],
        [
          "empty-prefix-explicit",
          [
            { type: "text", text: "" },
            { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_live" },
          ],
        ],
        [
          "leading-blank-coalesce-foreign",
          [
            { type: "text", text: "\nstatus: running" },
            { type: "text", text: "job_id: wc_job_other" },
            { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_live" },
          ],
        ],
        [
          "leading-blank-coalesce-terminal",
          [
            { type: "text", text: "\ncompleted" },
            { type: "text", text: "job_id: wc_job_live" },
          ],
        ],
      ] as const) {
        const rObsGuard = new RemoteRoutes();
        const tidObsGuard = ThreadId.make(`thread-r30-${label}`);
        const pxObsGuard = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_live" }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: obsItems },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relObsGuard = rObsGuard.bind(tidObsGuard, binding, pxObsGuard);
        await pxObsGuard.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        relObsGuard();
        expect((await rObsGuard.prepareStop(tidObsGuard)).confirmed).toBe(false);
        expect(() => rObsGuard.bind(ThreadId.make(`other-${label}`), binding, pxObsGuard)).toThrow(
          "Remote workspace busy",
        );
        pxObsGuard.close();
      }
    }

    // (s) Non-first or empty-prefixed plain-text `run_shell` headers stay uncertain with zero owned
    // promotion, while split trailing body diagnostics after a valid header confirm cleanly.
    {
      for (const [label, execItems] of [
        [
          "nonheader-err-before-idless-done",
          [
            { type: "text", text: "Error: command still running in background" },
            { type: "text", text: "completed; exit_code: 0" },
          ],
        ],
        [
          "stdout-before-idless-done",
          [
            { type: "text", text: "Build output line 1\n" },
            { type: "text", text: "completed; exit_code: 0\n" },
          ],
        ],
        [
          "nonheader-err-before-explicit-done",
          [
            { type: "text", text: "Error: command still running in background" },
            { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_done" },
          ],
        ],
        [
          "empty-before-idless-done",
          [
            { type: "text", text: "" },
            { type: "text", text: "completed; exit_code: 0" },
          ],
        ],
      ] as const) {
        const rExecPrefix = new RemoteRoutes();
        const tidExecPrefix = ThreadId.make(`thread-r30-exec-${label}`);
        let listJobsCalls = 0;
        const pxExecPrefix = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: execItems },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            listJobsCalls += 1;
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { isError: true, content: [{ type: "text", text: "error: unavailable" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relExecPrefix = rExecPrefix.bind(tidExecPrefix, binding, pxExecPrefix);
        await pxExecPrefix.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        const pending = pxExecPrefix.exportPendingState();
        expect(pending.uncertainExecute).toBe(true);
        expect(pending.ownedJobIds).toBeUndefined();
        expect(pxExecPrefix.hasPendingStopWork?.()).toBe(true);
        relExecPrefix();
        expect((await rExecPrefix.prepareStop(tidExecPrefix)).confirmed).toBe(false);
        expect(listJobsCalls).toBe(1);
        pxExecPrefix.close();
      }

      for (const [label, execItems] of [
        [
          "split-body-diag-idless",
          [
            { type: "text", text: "failed; exit_code: 1\n\n" },
            { type: "text", text: "Compiling demo\nerror: expected token\nok: false" },
          ],
        ],
        [
          "split-body-diag-explicit",
          [
            { type: "text", text: "failed; exit_code: 1\njob_id: wc_job_split_diag\n\n" },
            { type: "text", text: "Compiling demo\nerror: expected token\nok: false" },
          ],
        ],
      ] as const) {
        const rSplitDiag = new RemoteRoutes();
        const tidSplitDiag = ThreadId.make(`thread-r30-${label}`);
        const pxSplitDiag = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: execItems },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relSplitDiag = rSplitDiag.bind(tidSplitDiag, binding, pxSplitDiag);
        await pxSplitDiag.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        expect(pxSplitDiag.exportPendingState().uncertainExecute).toBe(false);
        relSplitDiag();
        expect((await rSplitDiag.prepareStop(tidSplitDiag)).confirmed).toBe(true);
        pxSplitDiag.close();
      }
    }

    // (t) Trailing horizontal-whitespace lines reject split-header coalescing, and JSON-prefixed
    // plain-text items neither confirm termination nor grant execution ownership.
    {
      for (const [label, obsItems] of [
        [
          "trailing-space-coalesce",
          [
            { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_live\n\ndone" },
            { type: "text", text: "elapsed_secs: 1\n " },
            { type: "text", text: "status: running" },
          ],
        ],
        [
          "json-prefixed-plain-obs",
          [
            { type: "text", text: "{}" },
            { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_live" },
          ],
        ],
      ] as const) {
        const rObs = new RemoteRoutes();
        const tidObs = ThreadId.make(`thread-r31-${label}`);
        const pxObs = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_live" }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: obsItems },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relObs = rObs.bind(tidObs, binding, pxObs);
        await pxObs.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        relObs();
        expect((await rObs.prepareStop(tidObs)).confirmed).toBe(false);
        expect(() => rObs.bind(ThreadId.make(`other-r31-${label}`), binding, pxObs)).toThrow(
          "Remote workspace busy",
        );
        pxObs.close();
      }

      for (const [label, wsTail] of [
        ["space", " "],
        ["tab", "\t"],
      ] as const) {
        const rCoalesceNext = new RemoteRoutes();
        const tidCoalesceNext = ThreadId.make(`thread-r31-next-ws-${label}`);
        const pxCoalesceNext = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  { type: "text", text: `completed; exit_code: 0\n${wsTail}` },
                  { type: "text", text: 'next: observe_jobs items=[{"job_id":"wc_job_live"}]' },
                ],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relCoalesceNext = rCoalesceNext.bind(tidCoalesceNext, binding, pxCoalesceNext);
        await pxCoalesceNext.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        expect(pxCoalesceNext.exportPendingState().uncertainExecute).toBe(true);
        expect(pxCoalesceNext.hasPendingStopWork?.()).toBe(true);
        relCoalesceNext();
        pxCoalesceNext.close();
      }

      const rJsonPrefExec = new RemoteRoutes();
      const tidJsonPrefExec = ThreadId.make("thread-r31-json-pref-exec");
      const pxJsonPrefExec = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "{}" },
                { type: "text", text: "running\njob_id: wc_job_foreign" },
              ],
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relJsonPrefExec = rJsonPrefExec.bind(tidJsonPrefExec, binding, pxJsonPrefExec);
      await pxJsonPrefExec.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "json-pref-exec" } },
      });
      expect(pxJsonPrefExec.exportPendingState()).toMatchObject({
        activeJobIds: ["wc_job_foreign"],
        uncertainExecute: true,
      });
      expect(pxJsonPrefExec.exportPendingState().ownedJobIds).toBeUndefined();
      relJsonPrefExec();
      pxJsonPrefExec.close();
    }

    // (u) Non-leading `job_id:` lines inside split trailing stdout do not create phantom stop targets.
    {
      for (const [label, execItems] of [
        [
          "split-stdout-phantom-idless",
          [
            { type: "text", text: "completed; exit_code: 0\n\n" },
            { type: "text", text: "Build output\njob_id: wc_job_other" },
          ],
        ],
        [
          "split-stdout-phantom-explicit",
          [
            { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_self\n\n" },
            { type: "text", text: "Build output\njob_id: wc_job_other" },
          ],
        ],
      ] as const) {
        const rPhantom = new RemoteRoutes();
        const tidPhantom = ThreadId.make(`thread-r31-${label}`);
        const stopCalledIds: string[] = [];
        const makePhantomProxy = (items: ReadonlyArray<Record<string, unknown>>) =>
          makeSimpleProxy((_m, params, id) => {
            if (params.name === "run_shell") {
              return Response.json({
                jsonrpc: "2.0",
                id,
                result: { content: items },
              });
            }
            if (params.name === "stop_job") {
              const targetId = (params.arguments as { job_id?: string })?.job_id;
              if (targetId) stopCalledIds.push(targetId);
            } else if (
              params.name === "call_runtime_tool" &&
              (params.arguments as { tool?: string })?.tool === "stop_job"
            ) {
              const targetId = (params.arguments as { arguments?: { job_id?: string } })?.arguments
                ?.job_id;
              if (targetId) stopCalledIds.push(targetId);
            }
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "stop_effect: requested" }] },
            });
          });
        const pxPhantom = await makePhantomProxy(execItems);
        const relPhantom = rPhantom.bind(tidPhantom, binding, pxPhantom);
        await pxPhantom.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        expect(pxPhantom.exportPendingState().activeJobIds).toEqual([]);
        expect(pxPhantom.exportPendingState().uncertainExecute).toBe(false);
        relPhantom();
        expect((await rPhantom.prepareStop(tidPhantom)).confirmed).toBe(true);
        expect(stopCalledIds).not.toContain("wc_job_other");
        pxPhantom.close();

        const tidPhantomNext = ThreadId.make(`thread-r31-${label}-next`);
        const pxPhantomNext = await makePhantomProxy([
          { type: "text", text: "completed; exit_code: 0\njob_id: wc_job_next" },
        ]);
        const relPhantomNext = rPhantom.bind(tidPhantomNext, binding, pxPhantomNext);
        await pxPhantomNext.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: `${label}-next` } },
        });
        relPhantomNext();
        expect((await rPhantom.prepareStop(tidPhantomNext)).confirmed).toBe(true);
        pxPhantomNext.close();
      }
    }

    // (v) Split, prefixed, and leading-newline JSON content[] items neither confirm termination
    // nor grant execution ownership or clear uncertainExecute.
    {
      const terminalJson = JSON.stringify({
        job_id: "wc_job_live",
        status: "completed",
        exit_code: 0,
      });
      for (const [label, obsItems] of [
        [
          "stdout-prefixed-json-obs",
          [
            { type: "text", text: "stdout line\n" },
            { type: "text", text: terminalJson },
          ],
        ],
        [
          "empty-prefixed-json-obs",
          [
            { type: "text", text: "" },
            { type: "text", text: terminalJson },
          ],
        ],
        [
          "json-prefixed-json-obs",
          [
            { type: "text", text: "{}" },
            { type: "text", text: terminalJson },
          ],
        ],
        ["leading-nl-json-obs", [{ type: "text", text: `\n${terminalJson}` }]],
      ] as const) {
        const rSplitObs = new RemoteRoutes();
        const tidSplitObs = ThreadId.make(`thread-r32-${label}`);
        const pxSplitObs = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_live" }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: obsItems },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relSplitObs = rSplitObs.bind(tidSplitObs, binding, pxSplitObs);
        await pxSplitObs.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        relSplitObs();
        expect((await rSplitObs.prepareStop(tidSplitObs)).confirmed).toBe(false);
        expect(() =>
          rSplitObs.bind(ThreadId.make(`other-r32-${label}`), binding, pxSplitObs),
        ).toThrow("Remote workspace busy");
        pxSplitObs.close();
      }

      const rReverseSplit = new RemoteRoutes();
      const tidReverseSplit = ThreadId.make("thread-r32-reverse-split-json-obs");
      const pxReverseSplit = await makeSimpleProxy((_m, params, id) => {
        if (params.name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "running\njob_id: wc_job_live" }] },
          });
        }
        if (params.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ job_id: "wc_job_live", status: "running" }),
                },
                {
                  type: "text",
                  text: JSON.stringify({
                    job_id: "wc_job_live",
                    status: "completed",
                    exit_code: 0,
                  }),
                },
              ],
            },
          });
        }
        if (
          params.name === "call_runtime_tool" &&
          (params.arguments as { tool?: string })?.tool === "list_jobs"
        ) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "No jobs.\n" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      });
      const relReverseSplit = rReverseSplit.bind(tidReverseSplit, binding, pxReverseSplit);
      await pxReverseSplit.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "reverse-split-json" } },
      });
      await pxReverseSplit.handle({
        method: "tools/call",
        params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_live" }] } },
      });
      expect(pxReverseSplit.exportPendingState().contradictedJobIds).toContain("wc_job_live");
      relReverseSplit();
      expect((await rReverseSplit.prepareStop(tidReverseSplit)).confirmed).toBe(false);
      pxReverseSplit.close();

      const foreignRunningJson = JSON.stringify({
        job_id: "wc_job_foreign",
        status: "running",
      });
      for (const [label, execItems] of [
        [
          "stdout-prefixed-json-exec",
          [
            { type: "text", text: "stdout line\n" },
            { type: "text", text: foreignRunningJson },
          ],
        ],
        [
          "empty-prefixed-json-exec",
          [
            { type: "text", text: "" },
            { type: "text", text: foreignRunningJson },
          ],
        ],
        [
          "json-prefixed-json-exec",
          [
            { type: "text", text: "{}" },
            { type: "text", text: foreignRunningJson },
          ],
        ],
        ["leading-nl-json-exec", [{ type: "text", text: `\n${foreignRunningJson}` }]],
      ] as const) {
        const rSplitExec = new RemoteRoutes();
        const tidSplitExec = ThreadId.make(`thread-r32-${label}`);
        let stopJobReachedRunner = false;
        const pxSplitExec = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: execItems },
            });
          }
          if (params.name === "stop_job") {
            stopJobReachedRunner = true;
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relSplitExec = rSplitExec.bind(tidSplitExec, binding, pxSplitExec);
        await pxSplitExec.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        expect(pxSplitExec.exportPendingState().ownedJobIds).toBeUndefined();
        expect(pxSplitExec.exportPendingState().uncertainExecute).toBe(true);
        await expect(
          pxSplitExec.handle({
            method: "tools/call",
            params: { name: "stop_job", arguments: { job_id: "wc_job_foreign" } },
          }),
        ).rejects.toThrow("Remote workspace request denied or unavailable");
        expect(stopJobReachedRunner).toBe(false);
        relSplitExec();
        pxSplitExec.close();
      }

      for (const [label, doneExecItems] of [
        [
          "stdout-prefixed-done-json-exec",
          [
            { type: "text", text: "stdout line\n" },
            {
              type: "text",
              text: JSON.stringify({
                job_id: "wc_job_done",
                status: "completed",
                exit_code: 0,
              }),
            },
          ],
        ],
        [
          "empty-prefixed-idless-done-json-exec",
          [
            { type: "text", text: "" },
            { type: "text", text: JSON.stringify({ status: "completed", exit_code: 0 }) },
          ],
        ],
      ] as const) {
        const rDoneExec = new RemoteRoutes();
        const tidDoneExec = ThreadId.make(`thread-r32-${label}`);
        const pxDoneExec = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: doneExecItems },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relDoneExec = rDoneExec.bind(tidDoneExec, binding, pxDoneExec);
        await pxDoneExec.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        expect(pxDoneExec.exportPendingState().uncertainExecute).toBe(true);
        expect(pxDoneExec.hasPendingStopWork?.()).toBe(true);
        relDoneExec();
        pxDoneExec.close();
      }
    }

    // (w) Leading-blank-line nested JSON inside record.output cannot satisfy terminal/error-exit
    // proofs, create phantom stop targets, or wedge clean outer terminal confirmations.
    {
      for (const [label, resultPayload] of [
        [
          "nested-ok-leading-nl",
          {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  output: '\n{"status":"completed","exit_code":0}',
                }),
              },
            ],
          },
        ],
        [
          "nested-error-leading-nl",
          {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: "timeout",
                  output: '\n{"status":"completed","exit_code":0}',
                }),
              },
            ],
          },
        ],
        [
          "nested-obj-error-leading-nl",
          {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  output: { error: "timeout", output: '\n{"status":"completed","exit_code":0}' },
                }),
              },
            ],
          },
        ],
        [
          "double-nested-leading-nl",
          {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  output: JSON.stringify({
                    ok: true,
                    output: '\n{"status":"completed","exit_code":0}',
                  }),
                }),
              },
            ],
          },
        ],
      ] as const) {
        const rNested = new RemoteRoutes();
        const tidNested = ThreadId.make(`thread-r33-${label}`);
        const pxNested = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: resultPayload,
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relNested = rNested.bind(tidNested, binding, pxNested);
        await pxNested.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: label } },
        });
        expect(pxNested.exportPendingState().uncertainExecute).toBe(true);
        expect(pxNested.hasPendingStopWork?.()).toBe(true);
        relNested();
        pxNested.close();
      }

      {
        const rCleanWrap = new RemoteRoutes();
        const tidCleanWrap = ThreadId.make("thread-r33-clean-wrapper-nested-json-id");
        const stopCalledIds: string[] = [];
        const pxCleanWrap = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      status: "completed",
                      exit_code: 0,
                      output: '\n{"job_id":"wc_job_other","status":"completed","exit_code":0}',
                    }),
                  },
                ],
              },
            });
          }
          if (params.name === "stop_job") {
            const targetId = (params.arguments as { job_id?: string })?.job_id;
            if (targetId) stopCalledIds.push(targetId);
          } else if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "stop_job"
          ) {
            const targetId = (params.arguments as { arguments?: { job_id?: string } })?.arguments
              ?.job_id;
            if (targetId) stopCalledIds.push(targetId);
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relCleanWrap = rCleanWrap.bind(tidCleanWrap, binding, pxCleanWrap);
        await pxCleanWrap.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "clean-wrapper-nested-id" } },
        });
        expect(pxCleanWrap.exportPendingState()).toEqual({
          activeJobIds: [],
          uncertainExecute: false,
        });
        relCleanWrap();
        expect((await rCleanWrap.prepareStop(tidCleanWrap)).confirmed).toBe(true);
        expect(stopCalledIds).not.toContain("wc_job_other");
        pxCleanWrap.close();
      }

      {
        const rActiveNested = new RemoteRoutes();
        const tidActiveNested = ThreadId.make("thread-r33-wrapper-nested-active-json");
        const pxActiveNested = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      status: "completed",
                      exit_code: 0,
                      output: '\n{"job_id":"wc_job_other","status":"running"}',
                    }),
                  },
                ],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relActiveNested = rActiveNested.bind(tidActiveNested, binding, pxActiveNested);
        await pxActiveNested.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "nested-active-json" } },
        });
        expect(pxActiveNested.exportPendingState().activeJobIds).toEqual([]);
        expect(pxActiveNested.exportPendingState().ownedJobIds).toBeUndefined();
        expect(pxActiveNested.exportPendingState().uncertainExecute).toBe(true);
        relActiveNested();
        pxActiveNested.close();
      }

      {
        const rNestedOwnObs = new RemoteRoutes();
        const tidNestedOwnObs = ThreadId.make("thread-r33-obs-nested-own-leading-nl");
        const pxNestedOwnObs = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_live" }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      job_id: "wc_job_live",
                      status: "completed",
                      exit_code: 0,
                      output: '\n{"job_id":"wc_job_live","status":"completed","exit_code":0}',
                    }),
                  },
                ],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relNestedOwnObs = rNestedOwnObs.bind(tidNestedOwnObs, binding, pxNestedOwnObs);
        await pxNestedOwnObs.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "nested-own-obs" } },
        });
        relNestedOwnObs();
        expect((await rNestedOwnObs.prepareStop(tidNestedOwnObs)).confirmed).toBe(true);
        pxNestedOwnObs.close();
      }

      {
        const rCrObs = new RemoteRoutes();
        const tidCrObs = ThreadId.make("thread-r33-bare-cr-json-obs");
        const pxCrObs = await makeSimpleProxy((_m, params, id) => {
          if (params.name === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "running\njob_id: wc_job_live" }] },
            });
          }
          if (params.name === "observe_jobs") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: `\r${JSON.stringify({
                      job_id: "wc_job_live",
                      status: "completed",
                      exit_code: 0,
                    })}`,
                  },
                ],
              },
            });
          }
          if (
            params.name === "call_runtime_tool" &&
            (params.arguments as { tool?: string })?.tool === "list_jobs"
          ) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "No jobs.\n" }] },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "stop_effect: requested" }] },
          });
        });
        const relCrObs = rCrObs.bind(tidCrObs, binding, pxCrObs);
        await pxCrObs.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "bare-cr-obs" } },
        });
        relCrObs();
        expect((await rCrObs.prepareStop(tidCrObs)).confirmed).toBe(false);
        expect(() => rCrObs.bind(ThreadId.make("other-r33-bare-cr"), binding, pxCrObs)).toThrow(
          "Remote workspace busy",
        );
        pxCrObs.close();
      }
    }
  }
  expect(routes.hasActiveRoute(ThreadId.make("unused"))).toBe(false);
});

interface SessionedMockOptions {
  readonly tools?:
    | ReadonlyArray<Record<string, unknown>>
    | (() => ReadonlyArray<Record<string, unknown>>);
  readonly jobId: string;
  readonly onToolCall?: (input: {
    readonly toolName: string;
    readonly toolArgs: Record<string, unknown>;
    readonly sessionHeader: string | undefined;
    readonly id: number | undefined;
    readonly expire: () => void;
  }) => Response | undefined;
}

function makeSessionedMockServer(options: SessionedMockOptions) {
  let activeSession = "s1";
  let nextSessionNumber = 1;
  let initializeOutage = false;
  let initializeCount = 0;
  const requests: Array<{
    readonly method: string;
    readonly toolName?: string;
    readonly sessionHeader?: string;
    readonly arguments?: Record<string, unknown>;
  }> = [];

  const expire = () => {
    activeSession = `expired-${nextSessionNumber}`;
  };
  const setOutage = (down: boolean) => {
    initializeOutage = down;
  };

  const transport: typeof fetch = async (_url, init) => {
    const sessionHeader = new Headers(init?.headers).get("mcp-session-id") ?? undefined;
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    requests.push({
      method: req.method,
      ...(req.params?.name ? { toolName: req.params.name } : {}),
      ...(sessionHeader !== undefined ? { sessionHeader } : {}),
      ...(req.params?.arguments ? { arguments: req.params.arguments } : {}),
    });

    if (req.method === "initialize") {
      initializeCount += 1;
      if (initializeOutage) return new Response("Service Unavailable", { status: 503 });
      const issued = `s${nextSessionNumber++}`;
      activeSession = issued;
      return Response.json(
        {
          jsonrpc: "2.0",
          id: req.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        },
        { headers: { "mcp-session-id": issued } },
      );
    }
    if (sessionHeader !== activeSession) {
      return new Response("Session not found", { status: 404 });
    }
    if (req.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (req.method === "tools/list") {
      const listedTools =
        typeof options.tools === "function" ? options.tools() : (options.tools ?? ALL_TOOLS);
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { tools: listedTools },
      });
    }
    const toolName = req.params?.name ?? "";
    const toolArgs = req.params?.arguments ?? {};
    const custom = options.onToolCall?.({
      toolName,
      toolArgs,
      sessionHeader,
      id: req.id,
      expire,
    });
    if (custom) return custom;
    if (toolName === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: `running\njob_id: ${options.jobId}` }] },
      });
    }
    if (toolName === "stop_job") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [
            { type: "text", text: `job_id: ${String(toolArgs.job_id)}\nstop_effect: requested` },
          ],
        },
      });
    }
    if (toolName === "observe_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [
            {
              type: "text",
              text: `stopped; exit_code: -1\njob_id: ${options.jobId}\ncommand_execution_state: stopped\n`,
            },
          ],
        },
      });
    }
    if (toolName === "call_runtime_tool" && toolArgs.tool === "list_jobs") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "No jobs.\n" }] },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: "==> query 0\n" }] },
    });
  };

  return {
    transport,
    requests,
    expire,
    setOutage,
    getInitializeCount: () => initializeCount,
  };
}

it("rebuilds an expired MCP control session on 404 for Stop, re-verifies binding, and releases the writer lock only after confirmation", async () => {
  const mock = makeSessionedMockServer({ jobId: "wc_job_stale_1" });
  const routes = new RemoteRoutes();
  const threadA = ThreadId.make("thread-stale-session-a");
  const threadB = ThreadId.make("thread-stale-session-b");
  const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
  const releaseA = routes.bind(threadA, binding, proxy);

  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 60" } },
  });
  releaseA();
  expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");

  // Expire s1 during a temporary restart outage (503 on initialize): Stop stays unconfirmed and lock stays held.
  mock.expire();
  mock.setOutage(true);
  const failedStop = await routes.prepareStop(threadA);
  expect(failedStop.confirmed).toBe(false);
  expect(routes.hasUnconfirmedStop(threadA)).toBe(true);
  expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");

  // Server comes back: s1 still returns 404, while a fresh initialize issues working s2.
  mock.setOutage(false);
  const beforeRecoveryIndex = mock.requests.length;
  const recoveredStop = await routes.prepareStop(threadA);
  expect(recoveredStop).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_stale_1"],
  });
  expect(routes.hasUnconfirmedStop(threadA)).toBe(false);
  expect(routes.hasPendingStop(threadA)).toBe(false);

  const recoveryRequests = mock.requests.slice(beforeRecoveryIndex);
  const rebuildInitIndex = recoveryRequests.findIndex((entry) => entry.method === "initialize");
  expect(rebuildInitIndex).toBeGreaterThanOrEqual(0);
  expect(recoveryRequests[rebuildInitIndex]?.sessionHeader).toBeUndefined();
  const rebuildProbeIndex = recoveryRequests.findIndex(
    (entry, idx) =>
      idx > rebuildInitIndex &&
      entry.toolName === "search_project_texts" &&
      entry.sessionHeader === "s2" &&
      entry.arguments?.project === binding.remoteProject,
  );
  const retriedStopIndex = recoveryRequests.findIndex(
    (entry, idx) =>
      idx > rebuildInitIndex && entry.toolName === "stop_job" && entry.sessionHeader === "s2",
  );
  const retriedObserveIndex = recoveryRequests.findIndex(
    (entry, idx) =>
      idx > rebuildInitIndex && entry.toolName === "observe_jobs" && entry.sessionHeader === "s2",
  );
  expect(rebuildProbeIndex).toBeGreaterThan(rebuildInitIndex);
  expect(retriedStopIndex).toBeGreaterThan(rebuildProbeIndex);
  expect(retriedObserveIndex).toBeGreaterThan(retriedStopIndex);

  // Writer lock is now released for another thread and for restarting the same thread.
  const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
    stopTimeoutMs: 2_000,
  });
  routes.bind(threadB, binding, otherProxy)();
  const restartedProxy = await connectWorkspace(binding, "tok", mock.transport, {
    stopTimeoutMs: 2_000,
  });
  routes.bind(threadA, binding, restartedProxy)();
});

it("limits control-session rebuilds to stop and observe calls and keeps ordinary tool calls on the original session", async () => {
  const extendedTools = [
    ...ALL_TOOLS,
    {
      name: "read_files",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string" }, paths: { type: "array" } },
        required: ["project", "paths"],
      },
    },
    {
      name: "edit_project_files",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string" }, edits: { type: "array" } },
        required: ["project", "edits"],
      },
    },
  ];

  const agentMock = makeSessionedMockServer({ tools: extendedTools, jobId: "wc_job_obs_1" });
  const proxy = await connectWorkspace(binding, "tok", agentMock.transport, {
    stopTimeoutMs: 2_000,
  });
  try {
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 30" } },
    });
    expect(agentMock.getInitializeCount()).toBe(1);

    // Expire s1: ordinary read, edit, and execute calls must fail without rebuilding.
    agentMock.expire();
    for (const call of [
      { name: "read_files", arguments: { paths: ["README.md"] } },
      { name: "edit_project_files", arguments: { edits: [] } },
      { name: "run_shell", arguments: { command: "echo hi" } },
      { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_foreign" }] } },
    ]) {
      await expect(proxy.handle({ method: "tools/call", params: call })).rejects.toThrow(
        "Remote workspace request denied or unavailable.",
      );
    }
    expect(agentMock.getInitializeCount()).toBe(1);

    // Owned observe_jobs rebuilds the control session and resumes observation.
    const observed = (await proxy.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_obs_1" }] } },
    })) as { content: Array<{ text: string }> };
    expect(agentMock.getInitializeCount()).toBe(2);
    expect(observed.content[0]?.text).toContain("stopped");

    // Ordinary reads stay on the original dead session and never ride on the rebuilt control session.
    await expect(
      proxy.handle({
        method: "tools/call",
        params: { name: "read_files", arguments: { paths: ["README.md"] } },
      }),
    ).rejects.toThrow("Remote workspace request denied or unavailable.");
    expect(agentMock.getInitializeCount()).toBe(2);
  } finally {
    proxy.close();
  }

  // Session expiry between stop_job and observe_jobs still rebuilds and confirms terminal state.
  const midStopMock = makeSessionedMockServer({
    jobId: "wc_job_mid_stop",
    onToolCall: ({ toolName, id, expire }) => {
      if (toolName !== "stop_job") return undefined;
      expire();
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "job_id: wc_job_mid_stop\nstop_effect: requested" }],
        },
      });
    },
  });
  const routes = new RemoteRoutes();
  const thread = ThreadId.make("thread-expire-mid-stop");
  const stopProxy = await connectWorkspace(binding, "tok", midStopMock.transport, {
    stopTimeoutMs: 2_000,
  });
  const release = routes.bind(thread, binding, stopProxy);
  await stopProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 30" } },
  });
  release();
  expect(await routes.prepareStop(thread)).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_mid_stop"],
  });
  expect(midStopMock.getInitializeCount()).toBe(2);
});

it("bounds control-session rebuilds and never releases the writer lock without a verified terminal confirmation", async () => {
  // 1. Binding probe fails on rebuilt session -> stop/observe never sent to unverified session, lock stays held.
  {
    let probeShouldFail = false;
    const stopCallsOnNewSession: string[] = [];
    const mock = makeSessionedMockServer({
      jobId: "wc_job_probe_fail",
      onToolCall: ({ toolName, sessionHeader, id }) => {
        if (sessionHeader !== "s1" && (toolName === "stop_job" || toolName === "observe_jobs")) {
          stopCallsOnNewSession.push(toolName);
        }
        if (toolName === "search_project_texts" && probeShouldFail) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "project mismatch" }] },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-probe-fail-a");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 1_500 });
    const release = routes.bind(threadA, binding, proxy);
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 30" } },
    });
    release();

    mock.expire();
    probeShouldFail = true;
    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(stopCallsOnNewSession).toEqual([]);
    expect(() => routes.bind(ThreadId.make("thread-probe-fail-b"), binding, proxy)).toThrow(
      "Remote workspace busy",
    );
    proxy.close();
  }

  // 2. Rebuilt session confirms binding, but observe_jobs still reports running -> lock stays held.
  {
    const mock = makeSessionedMockServer({
      jobId: "wc_job_still_running",
      onToolCall: ({ toolName, id }) =>
        toolName === "observe_jobs"
          ? Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: "running\njob_id: wc_job_still_running" }],
              },
            })
          : undefined,
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-still-running-a");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 1_500 });
    const release = routes.bind(threadA, binding, proxy);
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 30" } },
    });
    release();

    mock.expire();
    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(() => routes.bind(ThreadId.make("thread-still-running-b"), binding, proxy)).toThrow(
      "Remote workspace busy",
    );
    proxy.close();
  }

  // 3. Broken server returns 404 on every control call even for fresh sessions -> rebuilds stay bounded and lock stays held.
  {
    let breakControlCalls = false;
    const mock = makeSessionedMockServer({
      jobId: "wc_job_404_loop",
      onToolCall: ({ toolName }) =>
        breakControlCalls &&
        (toolName === "stop_job" || toolName === "observe_jobs" || toolName === "call_runtime_tool")
          ? new Response("Session not found", { status: 404 })
          : undefined,
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-404-loop-a");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 1_500 });
    const release = routes.bind(threadA, binding, proxy);
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 30" } },
    });
    release();

    breakControlCalls = true;
    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(mock.getInitializeCount()).toBeLessThanOrEqual(3);
    expect(mock.getInitializeCount()).toBeGreaterThanOrEqual(2);
    expect(() => routes.bind(ThreadId.make("thread-404-loop-b"), binding, proxy)).toThrow(
      "Remote workspace busy",
    );
    proxy.close();
  }

  // 4. Restarted session with a valid probe that temporarily omits stop_job must not strand the lock;
  // once stop_job returns, a subsequent Stop rebuilds cleanly and releases the writer lock.
  {
    let omitStopJob = false;
    let jobStopped = false;
    const mock = makeSessionedMockServer({
      jobId: "wc_job_restored_stop_tool",
      tools: () => (omitStopJob ? ALL_TOOLS.filter((tool) => tool.name !== "stop_job") : ALL_TOOLS),
      onToolCall: ({ toolName, id }) => {
        if (toolName === "stop_job") {
          jobStopped = true;
          return undefined;
        }
        if (toolName === "observe_jobs" && !jobStopped) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: "running\njob_id: wc_job_restored_stop_tool" }],
            },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-omitted-stop-a");
    const threadB = ThreadId.make("thread-omitted-stop-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 1_500 });
    const release = routes.bind(threadA, binding, proxy);
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 30" } },
    });
    release();

    mock.expire();
    omitStopJob = true;
    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(jobStopped).toBe(false);
    expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");

    // Once stop_job returns on the runner, a subsequent Stop must recover and release the lock.
    omitStopJob = false;
    expect(await routes.prepareStop(threadA)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_restored_stop_tool"],
    });
    expect(jobStopped).toBe(true);
    const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
      stopTimeoutMs: 1_500,
    });
    routes.bind(threadB, binding, otherProxy)();
    proxy.close();
  }
});

it("requires established ownership or fresh project-scoped confirmation for uncertain targets across MCP session expiry", async () => {
  // 1. Ambiguous execute output puts wc_job_foreign in activeJobIds with no ownedJobIds;
  // after 404 expiry, empty project-scoped list_jobs must NOT replay stop_job/observe_jobs
  // for wc_job_foreign and must release the writer lock cleanly.
  {
    const mock = makeSessionedMockServer({
      jobId: "wc_job_foreign",
      onToolCall: ({ toolName, id }) => {
        if (toolName === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "{}" },
                { type: "text", text: "running\njob_id: wc_job_foreign" },
              ],
            },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-unverified-empty-a");
    const threadB = ThreadId.make("thread-unverified-empty-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ambiguous" } },
    });
    expect(proxy.exportPendingState()).toMatchObject({
      activeJobIds: ["wc_job_foreign"],
      uncertainExecute: true,
    });
    expect(proxy.exportPendingState().ownedJobIds).toBeUndefined();
    releaseA();

    mock.expire();
    const stopResult = await routes.prepareStop(threadA);
    expect(stopResult).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    expect(
      mock.requests.filter(
        (entry) => entry.toolName === "stop_job" || entry.toolName === "observe_jobs",
      ),
    ).toEqual([]);
    expect(
      mock.requests.some(
        (entry) =>
          entry.toolName === "call_runtime_tool" &&
          entry.sessionHeader === "s2" &&
          entry.arguments?.tool === "list_jobs",
      ),
    ).toBe(true);
    const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
      stopTimeoutMs: 2_000,
    });
    routes.bind(threadB, binding, otherProxy)();
    proxy.close();
  }

  // 2. When project-scoped list_jobs fails after 404 expiry, unverified wc_job_foreign must NOT
  // receive stop_job/observe_jobs and the writer lock must stay held.
  {
    const mock = makeSessionedMockServer({
      jobId: "wc_job_foreign",
      onToolCall: ({ toolName, toolArgs, id }) => {
        if (toolName === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "{}" },
                { type: "text", text: "running\njob_id: wc_job_foreign" },
              ],
            },
          });
        }
        if (toolName === "call_runtime_tool" && toolArgs.tool === "list_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "error: unavailable" }] },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-unverified-fail-a");
    const threadB = ThreadId.make("thread-unverified-fail-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ambiguous-fail" } },
    });
    releaseA();

    mock.expire();
    const stopResult = await routes.prepareStop(threadA);
    expect(stopResult.confirmed).toBe(false);
    expect(
      mock.requests.filter(
        (entry) => entry.toolName === "stop_job" || entry.toolName === "observe_jobs",
      ),
    ).toEqual([]);
    expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");
    proxy.close();
  }

  // 3. When fresh project-scoped list_jobs on the rebuilt session confirms the job IS running
  // in binding.remoteProject, Stop authorizes stop_job + observe_jobs (even across another 404)
  // and releases the lock after terminal confirmation.
  {
    let expiredAfterStop = false;
    const mock = makeSessionedMockServer({
      jobId: "wc_job_confirmed_project",
      onToolCall: ({ toolName, toolArgs, sessionHeader, id, expire }) => {
        if (toolName === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "{}" },
                { type: "text", text: "running\njob_id: wc_job_confirmed_project" },
              ],
            },
          });
        }
        if (toolName === "call_runtime_tool" && toolArgs.tool === "list_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: "wc_job_confirmed_project | running\n" }],
            },
          });
        }
        if (toolName === "stop_job" && sessionHeader === "s2" && !expiredAfterStop) {
          expiredAfterStop = true;
          expire();
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "job_id: wc_job_confirmed_project\nstop_effect: requested" },
              ],
            },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-unverified-confirmed-a");
    const threadB = ThreadId.make("thread-unverified-confirmed-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ambiguous-confirmed" } },
    });
    expect(proxy.exportPendingState().ownedJobIds).toBeUndefined();
    releaseA();

    mock.expire();
    const stopResult = await routes.prepareStop(threadA);
    expect(stopResult).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_confirmed_project"],
    });
    expect(
      mock.requests.some(
        (entry) =>
          entry.toolName === "stop_job" &&
          entry.sessionHeader === "s2" &&
          entry.arguments?.job_id === "wc_job_confirmed_project",
      ),
    ).toBe(true);
    expect(
      mock.requests.some(
        (entry) => entry.toolName === "observe_jobs" && entry.sessionHeader === "s3",
      ),
    ).toBe(true);
    const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
      stopTimeoutMs: 2_000,
    });
    routes.bind(threadB, binding, otherProxy)();
    proxy.close();
  }

  // 4. Mixed owned + unverified targets: after 404 expiry, Stop stops and observes only the owned
  // job and never sends stop_job or observe_jobs for the unverified foreign ID.
  {
    let execCount = 0;
    const mock = makeSessionedMockServer({
      jobId: "wc_job_owned_mix",
      onToolCall: ({ toolName, toolArgs, id }) => {
        if (toolName === "run_shell") {
          execCount += 1;
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content:
                execCount === 1
                  ? [{ type: "text", text: "running\njob_id: wc_job_owned_mix" }]
                  : [
                      { type: "text", text: "{}" },
                      { type: "text", text: "running\njob_id: wc_job_foreign_mix" },
                    ],
            },
          });
        }
        if (toolName === "call_runtime_tool" && toolArgs.tool === "list_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: "wc_job_owned_mix | running\n" }],
            },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-mixed-own-unverified-a");
    const threadB = ThreadId.make("thread-mixed-own-unverified-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "owned" } },
    });
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ambiguous" } },
    });
    expect(proxy.exportPendingState().ownedJobIds).toEqual(["wc_job_owned_mix"]);
    expect(proxy.exportPendingState().activeJobIds).toContain("wc_job_foreign_mix");
    releaseA();

    mock.expire();
    const stopResult = await routes.prepareStop(threadA);
    expect(stopResult).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_owned_mix"],
    });
    expect(
      mock.requests.some(
        (entry) =>
          entry.toolName === "stop_job" && entry.arguments?.job_id === "wc_job_foreign_mix",
      ),
    ).toBe(false);
    expect(
      mock.requests.some(
        (entry) =>
          entry.toolName === "observe_jobs" &&
          JSON.stringify(entry.arguments).includes("wc_job_foreign_mix"),
      ),
    ).toBe(false);
    const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
      stopTimeoutMs: 2_000,
    });
    routes.bind(threadB, binding, otherProxy)();
    proxy.close();
  }

  // 5. Conflicting untrusted execute output for an unverified ID must not poison contradictedJobIds
  // or wedge the writer lease once project-scoped list_jobs confirms no running jobs, while a
  // contradiction on a verified job still blocks absence confirmation until terminal observation.
  {
    for (const mode of ["healthy", "expired", "handoff"] as const) {
      const mock = makeSessionedMockServer({
        jobId: "wc_job_test",
        onToolCall: ({ toolName, id }) => {
          if (toolName === "run_shell") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  { type: "text", text: "ordinary output" },
                  { type: "text", text: "running\njob_id: wc_job_test" },
                  { type: "text", text: "completed\njob_id: wc_job_test" },
                ],
              },
            });
          }
          return undefined;
        },
      });
      const routes = new RemoteRoutes();
      const threadA = ThreadId.make(`thread-untrusted-conflict-${mode}-a`);
      const threadB = ThreadId.make(`thread-untrusted-conflict-${mode}-b`);
      const proxy = await connectWorkspace(binding, "tok", mock.transport, {
        stopTimeoutMs: 2_000,
      });
      const releaseA = routes.bind(threadA, binding, proxy);

      await proxy.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "echo untrusted-conflict" } },
      });
      expect(proxy.exportPendingState()).toMatchObject({
        activeJobIds: ["wc_job_test"],
        uncertainExecute: true,
      });
      expect(proxy.exportPendingState().ownedJobIds).toBeUndefined();
      expect(proxy.exportPendingState().contradictedJobIds).toBeUndefined();
      releaseA();

      let nextProxy: Awaited<ReturnType<typeof connectWorkspace>> | undefined;
      if (mode === "expired") {
        mock.expire();
      } else if (mode === "handoff") {
        nextProxy = await connectWorkspace(binding, "tok", mock.transport, {
          stopTimeoutMs: 2_000,
        });
        const releaseNext = routes.bind(threadA, binding, nextProxy);
        releaseNext();
      }

      const stopResult = await routes.prepareStop(threadA);
      expect(stopResult).toEqual({
        attempted: true,
        confirmed: true,
        stoppedJobIds: [],
      });
      expect(routes.hasPendingStop(threadA)).toBe(false);
      expect(routes.hasUnconfirmedStop(threadA)).toBe(false);
      expect(
        mock.requests.filter(
          (entry) => entry.toolName === "stop_job" || entry.toolName === "observe_jobs",
        ),
      ).toEqual([]);

      const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
        stopTimeoutMs: 2_000,
      });
      routes.bind(threadB, binding, otherProxy)();
      otherProxy.close();
      nextProxy?.close();
      proxy.close();
    }

    let observeTransient = true;
    const verifiedMock = makeSessionedMockServer({
      jobId: "wc_job_verified_contra",
      onToolCall: ({ toolName, id }) => {
        if (toolName === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "running\njob_id: wc_job_verified_contra" },
                { type: "text", text: "completed\njob_id: wc_job_verified_contra" },
              ],
            },
          });
        }
        if (toolName === "observe_jobs" && observeTransient) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "temporary error" }] },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-verified-contra-contrast-a");
    const threadB = ThreadId.make("thread-verified-contra-contrast-b");
    const proxy = await connectWorkspace(binding, "tok", verifiedMock.transport, {
      stopTimeoutMs: 2_000,
    });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "verified-conflict" } },
    });
    expect(proxy.exportPendingState().ownedJobIds).toEqual(["wc_job_verified_contra"]);
    expect(proxy.exportPendingState().contradictedJobIds).toEqual(["wc_job_verified_contra"]);
    releaseA();

    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");

    observeTransient = false;
    expect(await routes.prepareStop(threadA)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_verified_contra"],
    });
    proxy.close();

    let echoRound = 0;
    let discarded = false;
    const echoMock = makeSessionedMockServer({
      jobId: "wc_job_prev_owned",
      onToolCall: ({ toolName, id }) => {
        if (toolName === "run_shell") {
          echoRound += 1;
          if (echoRound === 1) return undefined;
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "ordinary output" },
                { type: "text", text: "running\njob_id: wc_job_prev_owned" },
                { type: "text", text: "completed\njob_id: wc_job_prev_owned" },
              ],
            },
          });
        }
        if (toolName === "observe_jobs" && discarded) {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: "error: job not found" }] },
          });
        }
        return undefined;
      },
    });
    const echoProxy = await connectWorkspace(binding, "tok", echoMock.transport, {
      stopTimeoutMs: 2_000,
    });
    const releaseEcho = routes.bind(threadA, binding, echoProxy);
    await echoProxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "start-owned" } },
    });
    await echoProxy.handle({
      method: "tools/call",
      params: { name: "observe_jobs", arguments: { items: [{ job_id: "wc_job_prev_owned" }] } },
    });
    discarded = true;
    await echoProxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "echo-old-owned-id" } },
    });
    expect(echoProxy.exportPendingState().contradictedJobIds).toBeUndefined();
    releaseEcho();
    expect(await routes.prepareStop(threadA)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    const otherProxy = await connectWorkspace(binding, "tok", echoMock.transport, {
      stopTimeoutMs: 2_000,
    });
    routes.bind(threadB, binding, otherProxy)();
    otherProxy.close();
    echoProxy.close();

    const adoptedMock = makeSessionedMockServer({ jobId: "wc_job_adopted_unowned" });
    const adoptedRoutes = new RemoteRoutes();
    const threadAdopted = ThreadId.make("thread-adopted-unowned-contra-a");
    const threadAdoptedOther = ThreadId.make("thread-adopted-unowned-contra-b");
    let adoptedNow = 1_000;
    using _adoptedNowSpy = vi.spyOn(performance, "now").mockImplementation(() => adoptedNow);
    const adoptedProxy = await connectWorkspace(binding, "tok", adoptedMock.transport, {
      stopTimeoutMs: 2_000,
      executeRecoveryGraceMs: 2_000,
    });
    adoptedProxy.adoptPendingState?.({
      activeJobIds: ["wc_job_adopted_unowned"],
      contradictedJobIds: ["wc_job_adopted_unowned"],
      uncertainExecute: true,
    });
    expect(adoptedProxy.exportPendingState().contradictedJobIds).toBeUndefined();
    const releaseAdopted = adoptedRoutes.bind(threadAdopted, binding, adoptedProxy);
    releaseAdopted();
    expect((await adoptedRoutes.prepareStop(threadAdopted)).confirmed).toBe(false);
    adoptedNow = 4_000;
    expect(await adoptedRoutes.prepareStop(threadAdopted)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    expect(
      adoptedMock.requests.filter(
        (entry) => entry.toolName === "stop_job" || entry.toolName === "observe_jobs",
      ),
    ).toEqual([]);
    const afterAdoptedProxy = await connectWorkspace(binding, "tok", adoptedMock.transport, {
      stopTimeoutMs: 2_000,
    });
    adoptedRoutes.bind(threadAdoptedOther, binding, afterAdoptedProxy)();
    afterAdoptedProxy.close();
    adoptedProxy.close();
  }
});

it("allows rebuilding without call_runtime_tool for owned-job stop/observe while still requiring it for discovery", async () => {
  // 1. Owned job with a replacement runner that omits call_runtime_tool but supports probe, stop_job, and observe_jobs.
  {
    let omitRuntimeTool = false;
    const mock = makeSessionedMockServer({
      jobId: "wc_job_no_runtime_tool",
      tools: () =>
        omitRuntimeTool ? ALL_TOOLS.filter((tool) => tool.name !== "call_runtime_tool") : ALL_TOOLS,
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-no-runtime-owned-a");
    const threadB = ThreadId.make("thread-no-runtime-owned-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 60" } },
    });
    releaseA();

    omitRuntimeTool = true;
    mock.expire();
    const stopResult = await routes.prepareStop(threadA);
    expect(stopResult).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_no_runtime_tool"],
    });
    expect(
      mock.requests.some((entry) => entry.toolName === "stop_job" && entry.sessionHeader === "s2"),
    ).toBe(true);
    expect(
      mock.requests.some(
        (entry) => entry.toolName === "observe_jobs" && entry.sessionHeader === "s2",
      ),
    ).toBe(true);
    const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
      stopTimeoutMs: 2_000,
    });
    routes.bind(threadB, binding, otherProxy)();
    proxy.close();
  }

  // 2. Uncertain execute requiring list_jobs discovery still rejects a replacement without call_runtime_tool
  // and recovers once call_runtime_tool returns.
  {
    let omitRuntimeTool = false;
    const mock = makeSessionedMockServer({
      jobId: "wc_job_needs_discovery",
      tools: () =>
        omitRuntimeTool ? ALL_TOOLS.filter((tool) => tool.name !== "call_runtime_tool") : ALL_TOOLS,
      onToolCall: ({ toolName, id }) => {
        if (toolName === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                { type: "text", text: "{}" },
                { type: "text", text: "running\njob_id: wc_job_needs_discovery" },
              ],
            },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-no-runtime-discovery-a");
    const threadB = ThreadId.make("thread-no-runtime-discovery-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ambiguous" } },
    });
    releaseA();

    omitRuntimeTool = true;
    mock.expire();
    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");

    omitRuntimeTool = false;
    expect(await routes.prepareStop(threadA)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
      stopTimeoutMs: 2_000,
    });
    routes.bind(threadB, binding, otherProxy)();
    proxy.close();
  }

  // 3. Mixed target (owned job + ambiguous execute): Stop #1 stops the owned job without
  // call_runtime_tool, later retries stay bounded, and restoration recovers discovery and releases the lock.
  {
    let omitRuntimeTool = false;
    let execCount = 0;
    const mock = makeSessionedMockServer({
      jobId: "wc_job_mixed_owned",
      tools: () =>
        omitRuntimeTool ? ALL_TOOLS.filter((tool) => tool.name !== "call_runtime_tool") : ALL_TOOLS,
      onToolCall: ({ toolName, id }) => {
        if (toolName === "run_shell") {
          execCount += 1;
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content:
                execCount === 1
                  ? [{ type: "text", text: "running\njob_id: wc_job_mixed_owned" }]
                  : [
                      { type: "text", text: "{}" },
                      { type: "text", text: "running\njob_id: wc_job_mixed_ambig" },
                    ],
            },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-mixed-restore-discovery-a");
    const threadB = ThreadId.make("thread-mixed-restore-discovery-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "owned" } },
    });
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "ambiguous" } },
    });
    releaseA();

    // Stop #1: list_jobs rebuild fails while call_runtime_tool is omitted, stop_job rebuild succeeds
    // and confirms wc_job_mixed_owned terminal, and lock remains held until discovery succeeds.
    omitRuntimeTool = true;
    mock.expire();
    const firstStop = await routes.prepareStop(threadA);
    expect(firstStop.confirmed).toBe(false);
    expect(firstStop.stoppedJobIds).toEqual(["wc_job_mixed_owned"]);
    expect(
      mock.requests.some(
        (entry) =>
          entry.toolName === "stop_job" && entry.arguments?.job_id === "wc_job_mixed_ambig",
      ),
    ).toBe(false);
    expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");

    // Stop #2 while call_runtime_tool is still omitted: attempts a bounded rebuild and stays unconfirmed.
    const initCountBeforeRetry = mock.getInitializeCount();
    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(mock.getInitializeCount() - initCountBeforeRetry).toBe(1);
    expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");

    // Runner restores call_runtime_tool and expires the replacement session -> Stop #3 rebuilds
    // with call_runtime_tool restored, completes list_jobs discovery, and releases the writer lock.
    omitRuntimeTool = false;
    mock.expire();
    expect(await routes.prepareStop(threadA)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    expect(
      mock.requests.some(
        (entry) =>
          entry.toolName === "stop_job" && entry.arguments?.job_id === "wc_job_mixed_ambig",
      ),
    ).toBe(false);
    const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
      stopTimeoutMs: 2_000,
    });
    routes.bind(threadB, binding, otherProxy)();
    proxy.close();
  }
});

it("treats session expiry on observe_jobs as missing evidence without contradicting the job and preserves prior contradictions", async () => {
  // 1. After stop_job succeeds, observe_jobs hits 404 on retry (exhausting control retry).
  // Stop #1 stays unconfirmed without marking the job contradicted, and Stop #2 on a healthy
  // session recovers via 'job not found' + empty list_jobs once the completed job is discarded.
  {
    let failObserveWith404 = false;
    let jobDiscarded = false;
    const mock = makeSessionedMockServer({
      jobId: "wc_job_404_missing_evidence",
      onToolCall: ({ toolName, toolArgs, id }) => {
        if (toolName === "stop_job") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `job_id: ${String(toolArgs.job_id)}\nstop_effect: requested`,
                },
              ],
            },
          });
        }
        if (toolName === "observe_jobs") {
          if (failObserveWith404) {
            return new Response("Session not found", { status: 404 });
          }
          if (jobDiscarded) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: "error: job not found" }] },
            });
          }
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-404-no-contra-a");
    const threadB = ThreadId.make("thread-404-no-contra-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 60" } },
    });
    releaseA();

    // Stop #1: stop_job succeeds on s2 after 404, but observe_jobs hits 404 on both s2 and rebuilt s3.
    // Even if list_jobs returns empty, observe_jobs session expiry is missing evidence (not absence-eligible
    // and not a contradiction).
    mock.expire();
    failObserveWith404 = true;
    const firstStop = await routes.prepareStop(threadA);
    expect(firstStop.confirmed).toBe(false);
    expect(proxy.exportPendingState().contradictedJobIds).toBeUndefined();
    expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");

    // Stop #2: runner is healthy again and already discarded the completed job -> 'job not found' + empty list_jobs confirms.
    failObserveWith404 = false;
    jobDiscarded = true;
    const secondStop = await routes.prepareStop(threadA);
    expect(secondStop).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_404_missing_evidence"],
    });
    const otherProxy = await connectWorkspace(binding, "tok", mock.transport, {
      stopTimeoutMs: 2_000,
    });
    routes.bind(threadB, binding, otherProxy)();
    proxy.close();
  }

  // 2. A prior real contradiction is preserved across a subsequent observe_jobs session 404,
  // so later 'job not found' + empty list_jobs still refuses absence confirmation.
  {
    let phase: "contradict" | "expire404" | "not_found" = "contradict";
    const mock = makeSessionedMockServer({
      jobId: "wc_job_prior_contra_404",
      onToolCall: ({ toolName, id }) => {
        if (toolName === "observe_jobs") {
          if (phase === "contradict") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  { type: "text", text: "running\njob_id: wc_job_prior_contra_404" },
                  {
                    type: "text",
                    text: "completed; exit_code: 0\njob_id: wc_job_prior_contra_404",
                  },
                ],
              },
            });
          }
          if (phase === "expire404") {
            return new Response("Session not found", { status: 404 });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "error: job not found" }] },
          });
        }
        return undefined;
      },
    });
    const routes = new RemoteRoutes();
    const threadA = ThreadId.make("thread-prior-contra-404-a");
    const threadB = ThreadId.make("thread-prior-contra-404-b");
    const proxy = await connectWorkspace(binding, "tok", mock.transport, { stopTimeoutMs: 2_000 });
    const releaseA = routes.bind(threadA, binding, proxy);

    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "sleep 60" } },
    });
    releaseA();

    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(proxy.exportPendingState().contradictedJobIds).toContain("wc_job_prior_contra_404");

    phase = "expire404";
    mock.expire();
    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(proxy.exportPendingState().contradictedJobIds).toContain("wc_job_prior_contra_404");

    phase = "not_found";
    expect((await routes.prepareStop(threadA)).confirmed).toBe(false);
    expect(() => routes.bind(threadB, binding, proxy)).toThrow("Remote workspace busy");
    proxy.close();
  }
});

it("holds writer exclusion for interrupted remote executes across an empty list_jobs until the job appears or grace + probe settle", async () => {
  const routes = new RemoteRoutes();
  const makeMockProxy = (
    sessionId: string,
    onToolCall: (
      name: string,
      args: Record<string, unknown>,
      id: number | undefined,
      signal: AbortSignal | undefined,
    ) => Promise<Response> | Response,
    options?: {
      readonly executeRecoveryGraceMs?: number;
      readonly shouldFailProbe?: () => boolean;
    },
  ) =>
    connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (req.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: req.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            },
            { headers: { "mcp-session-id": sessionId } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: options?.shouldFailProbe?.()
              ? { is_error: true, tools: [] }
              : { tools: ALL_TOOLS },
          });
        }
        return onToolCall(
          req.params?.name ?? "",
          req.params?.arguments ?? {},
          req.id,
          init?.signal ?? undefined,
        );
      },
      {
        stopTimeoutMs: 1_000,
        ...(options?.executeRecoveryGraceMs !== undefined
          ? { executeRecoveryGraceMs: options.executeRecoveryGraceMs }
          : {}),
      },
    );
  const textResult = (id: number | undefined, text: string) =>
    Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });

  let virtualNow = 20_000;
  const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  try {
    // 1. Cancel an in-flight execute, return one empty list_jobs, then the job appears.
    //    The exclusive writer lock must stay held throughout until the job is stopped and grace + probe settle.
    let listJobsPhase: "empty" | "appeared" | "stopped" = "empty";
    let execStarted!: () => void;
    const execStartedPromise = new Promise<void>((res) => {
      execStarted = res;
    });
    const makeDelayedRegProxy = (sessionId: string) =>
      makeMockProxy(
        sessionId,
        async (name, args, id, signal) => {
          if (name === "run_shell") {
            return await new Promise<Response>((_resolve, reject) => {
              execStarted();
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          if (name === "call_runtime_tool" && args.tool === "list_jobs") {
            return textResult(
              id,
              listJobsPhase === "appeared" ? "wc_job_late_reg | running | sleep 30" : "No jobs.\n",
            );
          }
          if (name === "stop_job") {
            listJobsPhase = "stopped";
            return textResult(id, "stop_effect: requested");
          }
          if (name === "observe_jobs") {
            return textResult(
              id,
              "stopped; exit_code: -1\njob_id: wc_job_late_reg\ncommand_execution_state: completed\n",
            );
          }
          return textResult(id, "==> query 0\n");
        },
        { executeRecoveryGraceMs: 2_000 },
      );

    const thread1 = ThreadId.make("thread-interrupted-late-reg-1");
    const thread2 = ThreadId.make("thread-interrupted-late-reg-2");
    const proxy1 = await makeDelayedRegProxy("s-late-reg-1");
    const proxy2 = await makeDelayedRegProxy("s-late-reg-2");
    const rel1 = routes.bind(thread1, binding, proxy1);

    const inFlightExec = proxy1
      .handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "sleep 30" } },
      })
      .catch((err) => err as Error);
    await execStartedPromise;

    const firstStop = await routes.prepareStop(thread1);
    await inFlightExec;
    expect(firstStop.confirmed).toBe(false);
    expect(firstStop.stoppedJobIds).toEqual([]);
    expect(routes.hasPendingStop(thread1)).toBe(true);
    expect(routes.hasUnconfirmedStop(thread1)).toBe(true);

    rel1();
    expect(() => routes.bind(thread2, binding, proxy2)).toThrow(/busy/i);
    expect(() => routes.bind(thread1, binding, proxy2)).toThrow(/busy/i);

    listJobsPhase = "appeared";
    const secondStopDuringGrace = await routes.prepareStop(thread1);
    expect(secondStopDuringGrace.confirmed).toBe(false);
    expect(secondStopDuringGrace.stoppedJobIds).toEqual(["wc_job_late_reg"]);
    expect(() => routes.bind(thread2, binding, proxy2)).toThrow(/busy/i);

    virtualNow += 2_500;
    expect(await routes.prepareStop(thread1)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    expect(routes.hasPendingStop(thread1)).toBe(false);
    const rel2 = routes.bind(thread2, binding, proxy2);
    rel2();
    proxy1.close();
    proxy2.close();

    // 1b. Stopping an unseen pre-existing project job during grace must NOT release the lock while the
    //     interrupted command is still waiting to register its own job.
    let lateAfterPreexisting = false;
    const stoppedUnseenSet = new Set<string>();
    let unseenExecStarted!: () => void;
    const unseenExecStartedPromise = new Promise<void>((res) => {
      unseenExecStarted = res;
    });
    const makeUnseenPreexistingProxy = (sessionId: string) =>
      makeMockProxy(
        sessionId,
        async (name, args, id, signal) => {
          if (name === "run_shell") {
            return await new Promise<Response>((_resolve, reject) => {
              unseenExecStarted();
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          if (name === "call_runtime_tool" && args.tool === "list_jobs") {
            const rows: string[] = [];
            if (!stoppedUnseenSet.has("wc_job_preexisting")) {
              rows.push("wc_job_preexisting | running | sleep 99");
            }
            if (lateAfterPreexisting && !stoppedUnseenSet.has("wc_job_late_after_preexisting")) {
              rows.push("wc_job_late_after_preexisting | running | sleep 30");
            }
            return textResult(id, rows.length > 0 ? rows.join("\n") : "No jobs.\n");
          }
          if (name === "stop_job") {
            stoppedUnseenSet.add(String(args.job_id));
            return textResult(id, "stop_effect: requested");
          }
          if (name === "observe_jobs") {
            const item = (args.items as Array<{ job_id: string }>)[0]!;
            return textResult(
              id,
              `stopped; exit_code: -1\njob_id: ${item.job_id}\ncommand_execution_state: completed\n`,
            );
          }
          return textResult(id, "==> query 0\n");
        },
        { executeRecoveryGraceMs: 2_000 },
      );

    const tUnseen = ThreadId.make("thread-unseen-preexisting-1");
    const tUnseenOther = ThreadId.make("thread-unseen-preexisting-2");
    const pUnseen = await makeUnseenPreexistingProxy("s-unseen-preexisting-1");
    const pUnseenOther = await makeUnseenPreexistingProxy("s-unseen-preexisting-2");
    const relUnseen = routes.bind(tUnseen, binding, pUnseen);
    const pendingUnseenExec = pUnseen
      .handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "late-register" } },
      })
      .catch((err) => err as Error);
    await unseenExecStartedPromise;

    const stopPreexisting = await routes.prepareStop(tUnseen);
    await pendingUnseenExec;
    expect(stopPreexisting.confirmed).toBe(false);
    expect(stopPreexisting.stoppedJobIds).toEqual(["wc_job_preexisting"]);
    relUnseen();
    expect(() => routes.bind(tUnseenOther, binding, pUnseenOther)).toThrow(/busy/i);

    // The interrupted command now registers its job; post-grace Stop discovers, stops it, and releases the lock.
    lateAfterPreexisting = true;
    virtualNow += 2_500;
    expect(await routes.prepareStop(tUnseen)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_late_after_preexisting"],
    });
    const relUnseenOther = routes.bind(tUnseenOther, binding, pUnseenOther);
    relUnseenOther();
    pUnseen.close();
    pUnseenOther.close();

    // 2. No job appears: lock stays held through grace, rejects a list_jobs started before deadline,
    //    requires a healthy tools/list probe after grace elapses, then releases.
    virtualNow = 30_000;
    let probeShouldFail = false;
    let advanceDuringListJobs = 0;
    let graceExecStarted!: () => void;
    const graceExecStartedPromise = new Promise<void>((res) => {
      graceExecStarted = res;
    });
    const makeGraceProxy = (sessionId: string) =>
      makeMockProxy(
        sessionId,
        async (name, args, id, signal) => {
          if (name === "run_shell") {
            return await new Promise<Response>((_resolve, reject) => {
              graceExecStarted();
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          if (name === "call_runtime_tool" && args.tool === "list_jobs") {
            if (advanceDuringListJobs > 0) {
              virtualNow += advanceDuringListJobs;
              advanceDuringListJobs = 0;
            }
            return textResult(id, "No jobs.\n");
          }
          return textResult(id, "==> query 0\n");
        },
        { executeRecoveryGraceMs: 2_000, shouldFailProbe: () => probeShouldFail },
      );

    const tGrace = ThreadId.make("thread-interrupted-grace-probe");
    const tOther = ThreadId.make("thread-interrupted-other");
    const pGrace = await makeGraceProxy("s-grace-probe");
    const pOther = await makeGraceProxy("s-grace-other");
    const relGrace = routes.bind(tGrace, binding, pGrace);
    const pendingGraceExec = pGrace
      .handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "echo hi" } },
      })
      .catch((err) => err as Error);
    await graceExecStartedPromise;

    expect((await routes.prepareStop(tGrace)).confirmed).toBe(false);
    await pendingGraceExec;
    relGrace();
    expect(() => routes.bind(tOther, binding, pOther)).toThrow(/busy/i);

    // list_jobs started before deadline (31_950 < 32_000) and finishing after (32_050) must not release.
    virtualNow = 31_950;
    advanceDuringListJobs = 100;
    expect((await routes.prepareStop(tGrace)).confirmed).toBe(false);
    expect(() => routes.bind(tOther, binding, pOther)).toThrow(/busy/i);

    // Post-grace failing tools/list probe must still keep the lock held.
    probeShouldFail = true;
    expect((await routes.prepareStop(tGrace)).confirmed).toBe(false);
    expect(() => routes.bind(tOther, binding, pOther)).toThrow(/busy/i);

    probeShouldFail = false;
    expect(await routes.prepareStop(tGrace)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: [],
    });
    const relOther = routes.bind(tOther, binding, pOther);
    relOther();
    pGrace.close();
    pOther.close();

    // 3. Stopping an already-known active job does not satisfy a newly interrupted execute.
    let secondJobAppeared = false;
    const stoppedKnownSet = new Set<string>();
    let secondExecStarted!: () => void;
    const secondExecStartedPromise = new Promise<void>((res) => {
      secondExecStarted = res;
    });
    const pKnown = await makeMockProxy(
      "s-known-plus-interrupted",
      async (name, args, id, signal) => {
        if (name === "run_shell" && args.command === "first") {
          return textResult(id, "pending\njob_id: wc_job_known1\ncommand_execution_state: running");
        }
        if (name === "run_shell" && args.command === "second") {
          return await new Promise<Response>((_resolve, reject) => {
            secondExecStarted();
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        if (name === "call_runtime_tool" && args.tool === "list_jobs") {
          const rows: string[] = [];
          if (!stoppedKnownSet.has("wc_job_known1"))
            rows.push("wc_job_known1 | running | sleep 10");
          if (secondJobAppeared && !stoppedKnownSet.has("wc_job_second2")) {
            rows.push("wc_job_second2 | running | sleep 20");
          }
          return textResult(id, rows.length > 0 ? rows.join("\n") : "No jobs.\n");
        }
        if (name === "stop_job") {
          stoppedKnownSet.add(String(args.job_id));
          return textResult(id, "stop_effect: requested");
        }
        if (name === "observe_jobs") {
          const item = (args.items as Array<{ job_id: string }>)[0]!;
          return textResult(
            id,
            `stopped; exit_code: -1\njob_id: ${item.job_id}\ncommand_execution_state: completed\n`,
          );
        }
        return textResult(id, "==> query 0\n");
      },
      { executeRecoveryGraceMs: 2_000 },
    );
    const tKnown = ThreadId.make("thread-known-plus-interrupted");
    const relKnown = routes.bind(tKnown, binding, pKnown);
    await pKnown.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "first" } },
    });
    const pendingSecond = pKnown
      .handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "second" } },
      })
      .catch((err) => err as Error);
    await secondExecStartedPromise;

    const stopKnownOnly = await routes.prepareStop(tKnown);
    await pendingSecond;
    expect(stopKnownOnly.confirmed).toBe(false);
    expect(stopKnownOnly.stoppedJobIds).toEqual(["wc_job_known1"]);
    relKnown();
    expect(() => routes.bind(tOther, binding, pKnown)).toThrow(/busy/i);

    secondJobAppeared = true;
    virtualNow += 2_500;
    expect(await routes.prepareStop(tKnown)).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_second2"],
    });
    pKnown.close();

    // 4. Multi-hop handoff A(20s) -> B(0.5s) -> C(0.5s) preserves A's grace deadline.
    let resolveHopExec!: () => void;
    let hopExecStarted!: () => void;
    const hopExecStartedPromise = new Promise<void>((res) => {
      hopExecStarted = res;
    });
    const makeHopProxy = (sessionId: string, graceMs: number, hangExec = false) =>
      makeMockProxy(
        sessionId,
        async (name, args, id) => {
          if (name === "run_shell" && hangExec) {
            await new Promise<void>((res) => {
              resolveHopExec = res;
              hopExecStarted();
            });
            throw new Error("socket dropped");
          }
          if (name === "call_runtime_tool" && args.tool === "list_jobs") {
            return textResult(id, "No jobs.\n");
          }
          return textResult(id, "==> query 0\n");
        },
        { executeRecoveryGraceMs: graceMs },
      );

    const tHop = ThreadId.make("thread-exec-multihop");
    const hopA = await makeHopProxy("s-exec-hop-a", 20_000, true);
    const hopB = await makeHopProxy("s-exec-hop-b", 500);
    const hopC = await makeHopProxy("s-exec-hop-c", 500);
    const hopClean = await makeHopProxy("s-exec-hop-clean", 500);
    const relHopA = routes.bind(tHop, binding, hopA);
    const hopCallA = hopA
      .handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "hop" } },
      })
      .catch((err) => err as Error);
    await hopExecStartedPromise;
    relHopA();
    const relHopB = routes.bind(tHop, binding, hopB);
    relHopB();
    const relHopC = routes.bind(tHop, binding, hopC);
    resolveHopExec();
    await hopCallA;
    await Promise.resolve();

    virtualNow += 1_000;
    expect((await routes.prepareStop(tHop)).confirmed).toBe(false);
    relHopC();
    expect(() => routes.bind(tOther, binding, hopClean)).toThrow(/busy/i);

    virtualNow += 20_000;
    expect((await routes.prepareStop(tHop)).confirmed).toBe(true);
    const relHopOther = routes.bind(tOther, binding, hopClean);
    relHopOther();
    hopA.close();
    hopB.close();
    hopC.close();
    hopClean.close();

    // 5. Definitive pre-execution rejections (HTTP 400 / JSON-RPC -32602) on run_shell release immediately.
    for (const defMode of ["http400", "jsonrpc"] as const) {
      const pDef = await makeMockProxy(
        `s-exec-def-${defMode}`,
        (name, _args, id) => {
          if (name === "run_shell") {
            return defMode === "http400"
              ? new Response("Bad Request", { status: 400 })
              : Response.json({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32602, message: "Invalid command arguments" },
                });
          }
          return textResult(id, "==> query 0\n");
        },
        { executeRecoveryGraceMs: 20_000 },
      );
      const tDef = ThreadId.make(`thread-exec-def-${defMode}`);
      const relDef = routes.bind(tDef, binding, pDef);
      await expect(
        pDef.handle({
          method: "tools/call",
          params: { name: "run_shell", arguments: { command: "bad" } },
        }),
      ).rejects.toThrow();
      expect(pDef.hasPendingStopWork?.()).toBe(false);
      relDef();
      const relAfterDef = routes.bind(tOther, binding, pDef);
      relAfterDef();
      pDef.close();
    }
  } finally {
    nowSpy.mockRestore();
  }
});

it("treats webcodex v0.5.1 cli/direct synchronous run_shell responses as terminal and allows write-lease handoff", async () => {
  type TextContent = ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  const makeProxy = async (
    onRunShell: () => {
      readonly content: TextContent;
      readonly isError?: boolean;
    },
  ) =>
    connectWorkspace(binding, "tok", (async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method?: string;
        params?: { name?: string };
      };
      const id = req.id ?? 1;
      if (req.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } },
          { headers: { "mcp-session-id": "s-cli-direct" } },
        );
      }
      if (req.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (req.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: {
            tools: [
              {
                name: "list_project_files",
                inputSchema: { type: "object", properties: { project: { type: "string" } } },
              },
              {
                name: "run_shell",
                inputSchema: {
                  type: "object",
                  properties: { project: { type: "string" }, command: { type: "string" } },
                },
              },
            ],
          },
        });
      }
      if (req.method === "tools/call" && req.params?.name === "list_project_files") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "README.md\n" }] },
        });
      }
      if (req.method === "tools/call" && req.params?.name === "run_shell") {
        return Response.json({ jsonrpc: "2.0", id, result: onRunShell() });
      }
      return Response.json({ jsonrpc: "2.0", id, result: {} });
    }) as typeof fetch);

  const terminalCases = [
    { label: "stdout", isError: false, text: "stdout:\nok\n" },
    { label: "stderr", isError: false, text: "stderr:\nwarn\n" },
    { label: "ok-empty", isError: false, text: "OK\n" },
    {
      label: "nonzero-exit",
      isError: true,
      text: "ERROR: command failed\ncompleted; exit_code: 2\nstderr:\nerr\n",
    },
  ] as const;

  const routes = new RemoteRoutes();
  for (const tc of terminalCases) {
    const parentThread = ThreadId.make(`thread-cli-direct-parent-${tc.label}`);
    const childThread = ThreadId.make(`thread-cli-direct-child-${tc.label}`);
    const parentProxy = await makeProxy(() => ({
      isError: tc.isError,
      content: [{ type: "text", text: tc.text }],
    }));
    const childProxy = await makeProxy(() => ({
      isError: false,
      content: [{ type: "text", text: "OK\n" }],
    }));
    const releaseParent = routes.bind(parentThread, binding, parentProxy);
    await parentProxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: tc.label } },
    });
    expect(parentProxy.exportPendingState?.().uncertainExecute).toBe(false);
    expect(parentProxy.hasPendingStopWork?.()).toBe(false);

    const releaseChild = routes.bind(childThread, binding, childProxy, undefined, {
      parentThreadId: parentThread,
    });
    expect(routes.isWriteHandedOff(parentThread)).toBe(true);
    releaseChild();
    expect(routes.isWriteHandedOff(parentThread)).toBe(false);
    releaseParent();
    parentProxy.close();
    childProxy.close();
  }

  const uncertainCases = [
    {
      label: "stdout-with-isError",
      isError: true,
      content: [{ type: "text" as const, text: "stdout:\nok\n" }],
    },
    {
      label: "gateway-error-without-exit-code",
      isError: true,
      content: [{ type: "text" as const, text: "ERROR: runner disconnected\n" }],
    },
    {
      label: "leading-blank-stdout",
      isError: false,
      content: [{ type: "text" as const, text: "\nstdout:\nok\n" }],
    },
    {
      label: "split-second-item",
      isError: false,
      content: [
        { type: "text" as const, text: "stdout:\nok\n" },
        { type: "text" as const, text: "running" },
      ],
    },
  ] as const;

  for (const tc of uncertainCases) {
    const isolatedRoutes = new RemoteRoutes();
    const t = ThreadId.make(`thread-cli-direct-uncertain-${tc.label}`);
    const proxy = await makeProxy(() => ({
      isError: tc.isError,
      content: tc.content,
    }));
    const rel = isolatedRoutes.bind(t, binding, proxy);
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: tc.label } },
    });
    expect(proxy.exportPendingState?.().uncertainExecute).toBe(true);
    rel();
    proxy.close();
  }
});

it("parses webcodex v0.5.1 trailing observe_jobs and timeout footers while preserving pagination and active-job guards", async () => {
  const makeWireProxy = async (
    handlers: {
      readonly onRunShell: () => {
        readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
        readonly isError?: boolean;
      };
      readonly onObserveJobs?: (args: Record<string, unknown>) => {
        readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
        readonly isError?: boolean;
      };
    },
    observedArgs: Array<Record<string, unknown>> = [],
  ) =>
    connectWorkspace(binding, "tok", (async (_url, init) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const id = req.id ?? 1;
      if (req.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } },
          { headers: { "mcp-session-id": "s-v051-footers" } },
        );
      }
      if (req.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } });
      }
      if (req.method === "tools/call" && req.params?.name === "list_project_files") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "README.md\n" }] },
        });
      }
      if (req.method === "tools/call" && req.params?.name === "run_shell") {
        return Response.json({ jsonrpc: "2.0", id, result: handlers.onRunShell() });
      }
      if (req.method === "tools/call" && req.params?.name === "observe_jobs") {
        const args = req.params.arguments ?? {};
        observedArgs.push(args);
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: handlers.onObserveJobs
            ? handlers.onObserveJobs(args)
            : { content: [{ type: "text", text: "OK\n" }] },
        });
      }
      if (req.method === "tools/call" && req.params?.name === "stop_job") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "stop_effect: requested" }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id, result: {} });
    }) as typeof fetch);

  // 1. pending + stdout/stderr + trailing next: observe_jobs -> observe_jobs timeout footer settles cleanly.
  const routes = new RemoteRoutes();
  let observePhase = 0;
  const obsCalls: Array<Record<string, unknown>> = [];
  const pendingProxy = await makeWireProxy(
    {
      onRunShell: () => ({
        isError: false,
        content: [
          {
            type: "text",
            text:
              "pending\n" +
              "stdout:\n" +
              "> @renewal-radar/worker@0.3.0 dev /workspace/renewal-radar/apps/worker\n" +
              "> npx wrangler dev --help\n\n" +
              "stderr:\n" +
              "npm warn exec\n" +
              'next: observe_jobs items=[{"after_observation_token":"wj3_LrQMz7N8MlE3o-wr.6.0.0","job_id":"wc_job_PHhpeKmkrzKtq9x_"}] wait_secs=55\n',
          },
        ],
      }),
      onObserveJobs: () => {
        observePhase += 1;
        if (observePhase === 1) {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text:
                  "pending\n" +
                  "stdout:\nstill starting...\n" +
                  "job_id: wc_job_PHhpeKmkrzKtq9x_\n" +
                  "observation_token: wj3_LrQMz7N8MlE3o-wr.7.0.0\n" +
                  "command_execution_state: running\n",
              },
            ],
          };
        }
        return {
          isError: false,
          content: [
            {
              type: "text",
              text:
                "timeout; exit_code: -1\n" +
                "stdout:\nwrangler help output\n" +
                "stderr:\nnpm warn exec\n" +
                "job_id: wc_job_PHhpeKmkrzKtq9x_\n" +
                "observation_token: wj3_LrQMz7N8MlE3o-wr.8.5.6\n" +
                "command_execution_state: timed_out\n" +
                "Effects may be incomplete or unknown; inspect the retained Job and target state before retrying.\n" +
                "error: job timed out after 20 seconds\n",
            },
          ],
        };
      },
    },
    obsCalls,
  );

  const threadChild = ThreadId.make("thread-v051-child");
  const threadParent = ThreadId.make("thread-v051-parent");
  const releaseChild = routes.bind(threadChild, binding, pendingProxy);
  await pendingProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "npx wrangler dev --help" } },
  });
  expect(pendingProxy.exportPendingState?.()).toMatchObject({
    activeJobIds: ["wc_job_PHhpeKmkrzKtq9x_"],
    ownedJobIds: ["wc_job_PHhpeKmkrzKtq9x_"],
    uncertainExecute: false,
  });
  expect(pendingProxy.hasPendingStopWork?.()).toBe(true);

  await pendingProxy.handle({
    method: "tools/call",
    params: {
      name: "observe_jobs",
      arguments: {
        items: [
          {
            job_id: "wc_job_PHhpeKmkrzKtq9x_",
            after_observation_token: "wj3_LrQMz7N8MlE3o-wr.6.0.0",
          },
        ],
        wait_secs: 55,
      },
    },
  });
  expect(pendingProxy.hasPendingStopWork?.()).toBe(true);

  await pendingProxy.handle({
    method: "tools/call",
    params: {
      name: "observe_jobs",
      arguments: {
        items: [
          {
            job_id: "wc_job_PHhpeKmkrzKtq9x_",
            after_observation_token: "wj3_LrQMz7N8MlE3o-wr.7.0.0",
          },
        ],
        wait_secs: 55,
      },
    },
  });
  expect(obsCalls).toHaveLength(2);
  expect(pendingProxy.hasPendingStopWork?.()).toBe(false);
  expect(pendingProxy.exportPendingState?.().uncertainExecute).toBe(false);
  releaseChild();

  // Writer lock is cleanly released and another thread can immediately bind.
  const nextProxy = await makeWireProxy({
    onRunShell: () => ({ content: [{ type: "text", text: "OK\n" }] }),
  });
  const releaseParent = routes.bind(threadParent, binding, nextProxy);
  releaseParent();
  pendingProxy.close();
  nextProxy.close();

  // 2. Trailing error: line directly in stopped footer block also settles when leading line proves exit_code.
  const stoppedFooterProxy = await makeWireProxy({
    onRunShell: () => ({
      content: [
        {
          type: "text",
          text: 'pending\nstdout:\nbooting\nnext: observe_jobs items=[{"after_observation_token":"tok_s1","job_id":"wc_job_stop_foot"}] wait_secs=10\n',
        },
      ],
    }),
    onObserveJobs: () => ({
      content: [
        {
          type: "text",
          text:
            "stopped; exit_code: -1\n" +
            "stdout:\npartial\n" +
            "job_id: wc_job_stop_foot\n" +
            "observation_token: tok_s2\n" +
            "command_execution_state: stopped\n" +
            "error: job stopped by request\n",
        },
      ],
    }),
  });
  await stoppedFooterProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "boot" } },
  });
  await stoppedFooterProxy.handle({
    method: "tools/call",
    params: {
      name: "observe_jobs",
      arguments: { items: [{ job_id: "wc_job_stop_foot" }] },
    },
  });
  expect(stoppedFooterProxy.hasPendingStopWork?.()).toBe(false);
  stoppedFooterProxy.close();

  // 3. Negative security cases: spoofed trailing timed_out under running header, mismatched terminal states, mid-stdout blocks, missing observation_token/job_id, or duplicate/tokenless next footers stay fail-closed.
  for (const [label, obsText] of [
    [
      "running-header-spoofed-footer",
      "running\nstdout:\njob_id: wc_job_guard_1\nobservation_token: tok_g2\ncommand_execution_state: timed_out\n",
    ],
    ["timeout-without-job-id", "timeout; exit_code: -1\nstdout:\ndone\n"],
    [
      "completed-without-exit-code",
      "completed\nstdout:\njob_id: wc_job_guard_1\nobservation_token: tok_g2\ncommand_execution_state: completed\n",
    ],
    [
      "mismatched-completed-vs-timed-out-footer",
      "completed; exit_code: 0\nstdout:\nnormal output\njob_id: wc_job_guard_1\nobservation_token: tok_g2\ncommand_execution_state: timed_out\n",
    ],
    [
      "mid-stdout-footer-followed-by-output",
      "timeout; exit_code: -1\nstdout:\njob_id: wc_job_guard_1\nobservation_token: tok_g2\ncommand_execution_state: timed_out\nmore untrusted stdout\n",
    ],
    [
      "missing-observation-token",
      "timeout; exit_code: -1\nstdout:\ndone\njob_id: wc_job_guard_1\ncommand_execution_state: timed_out\n",
    ],
  ] as const) {
    const guardProxy = await makeWireProxy({
      onRunShell: () => ({
        content: [
          {
            type: "text",
            text: 'pending\nstdout:\nwork\nnext: observe_jobs items=[{"after_observation_token":"tok_g1","job_id":"wc_job_guard_1"}] wait_secs=10\n',
          },
        ],
      }),
      onObserveJobs: () => ({ content: [{ type: "text", text: obsText }] }),
    });
    await guardProxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    await guardProxy.handle({
      method: "tools/call",
      params: {
        name: "observe_jobs",
        arguments: { items: [{ job_id: "wc_job_guard_1" }] },
      },
    });
    expect(guardProxy.hasPendingStopWork?.(), label).toBe(true);
    guardProxy.close();
  }

  const tokenlessProxy = await makeWireProxy({
    onRunShell: () => ({
      content: [
        {
          type: "text",
          text: 'pending\nstdout:\nhi\nnext: observe_jobs items=[{"job_id":"wc_job_no_tok"}] wait_secs=55\n',
        },
      ],
    }),
  });
  await tokenlessProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "tokenless" } },
  });
  expect(tokenlessProxy.exportPendingState?.().uncertainExecute).toBe(true);
  tokenlessProxy.close();

  const dupItemProxy = await makeWireProxy({
    onRunShell: () => ({
      content: [
        {
          type: "text",
          text:
            "pending\nstdout:\nhi\n" +
            'next: observe_jobs items=[{"after_observation_token":"t1","job_id":"wc_job_dup_1"},{"after_observation_token":"t2","job_id":"wc_job_dup_1"}] wait_secs=55\n',
        },
      ],
    }),
  });
  await dupItemProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "dup-items" } },
  });
  expect(dupItemProxy.exportPendingState?.().uncertainExecute).toBe(true);
  expect(dupItemProxy.exportPendingState?.().ownedJobIds).toBeUndefined();
  await expect(
    dupItemProxy.handle({
      method: "tools/call",
      params: { name: "stop_job", arguments: { job_id: "wc_job_dup_1" } },
    }),
  ).rejects.toThrow(/denied|unavailable/i);
  dupItemProxy.close();

  // 4. completed; exit_code: 0 + stdout_truncated: true + page:true footer allows pagination without marking active/uncertain or downgrading/promoting active jobs.
  let pageShellStep = 0;
  const pageObsCalls: Array<Record<string, unknown>> = [];
  const pageProxy = await makeWireProxy(
    {
      onRunShell: () => {
        pageShellStep += 1;
        if (pageShellStep === 1) {
          return {
            content: [
              {
                type: "text",
                text:
                  "completed; exit_code: 0\n" +
                  "stdout:\nline 1\nline 2\n" +
                  "stdout_truncated: true\n" +
                  'next: observe_jobs items=[{"after_observation_token":"wj3_ZHHGOn_BJnKukRBq.4.2t.1","job_id":"wc_job_UnnNNMsd6RSGzcsh","page":true}] tail_lines=200\n',
              },
            ],
          };
        }
        if (pageShellStep === 2) {
          // Ambiguous second-item active job (unverified / not owned).
          return {
            content: [
              { type: "text", text: "OK\n" },
              { type: "text", text: "running\njob_id: wc_job_unverified_active" },
            ],
          };
        }
        // Attempt to use page:true footer referencing the already-active unverified job.
        return {
          content: [
            {
              type: "text",
              text:
                "completed; exit_code: 0\n" +
                "stderr:\nwarn\n" +
                "stderr_truncated: true\n" +
                'next: observe_jobs items=[{"after_observation_token":"wj3_spoof","job_id":"wc_job_unverified_active","page":true}] tail_lines=200\n',
            },
          ],
        };
      },
      onObserveJobs: () => ({
        content: [{ type: "text", text: "stdout:\npage 2 output\n" }],
      }),
    },
    pageObsCalls,
  );

  await pageProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "cat huge.log" } },
  });
  expect(pageProxy.hasPendingStopWork?.()).toBe(false);
  expect(pageProxy.exportPendingState?.().uncertainExecute).toBe(false);

  // Pagination observe_jobs call is allowed by RemotePolicy and keeps tracker clean,
  // while stop_job and non-paged observe_jobs remain denied for paged-only jobs.
  await pageProxy.handle({
    method: "tools/call",
    params: {
      name: "observe_jobs",
      arguments: {
        items: [
          {
            job_id: "wc_job_UnnNNMsd6RSGzcsh",
            after_observation_token: "wj3_ZHHGOn_BJnKukRBq.4.2t.1",
            page: true,
          },
        ],
        tail_lines: 200,
      },
    },
  });
  expect(pageObsCalls).toHaveLength(1);
  expect(pageProxy.hasPendingStopWork?.()).toBe(false);
  await expect(
    pageProxy.handle({
      method: "tools/call",
      params: {
        name: "stop_job",
        arguments: { job_id: "wc_job_UnnNNMsd6RSGzcsh" },
      },
    }),
  ).rejects.toThrow(/denied|unavailable/i);
  await expect(
    pageProxy.handle({
      method: "tools/call",
      params: {
        name: "observe_jobs",
        arguments: {
          items: [{ job_id: "wc_job_UnnNNMsd6RSGzcsh" }],
        },
      },
    }),
  ).rejects.toThrow(/denied|unavailable/i);

  // Start an unverified active job, then receive a page:true footer naming that active job.
  await pageProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "spawn unverified" } },
  });
  expect(pageProxy.exportPendingState?.().activeJobIds).toContain("wc_job_unverified_active");
  expect(pageProxy.exportPendingState?.().ownedJobIds).toBeUndefined();

  await pageProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "spoof page footer" } },
  });
  expect(pageProxy.exportPendingState?.().activeJobIds).toContain("wc_job_unverified_active");
  expect(pageProxy.exportPendingState?.().ownedJobIds).toBeUndefined();
  await expect(
    pageProxy.handle({
      method: "tools/call",
      params: {
        name: "observe_jobs",
        arguments: {
          items: [{ job_id: "wc_job_unverified_active", page: true }],
        },
      },
    }),
  ).rejects.toThrow(/denied|unavailable/i);
  pageProxy.close();

  // 5. Non-exit-0 terminal headers and non-contract footer attributes must NOT grant paged observe_jobs access.
  for (const [label, text, jobId] of [
    [
      "failed-exit-1-pagination",
      "failed; exit_code: 1\nstdout:\nerr\nstdout_truncated: true\n" +
        'next: observe_jobs items=[{"after_observation_token":"wj3_f1","job_id":"wc_job_fail_page","page":true}] tail_lines=200\n',
      "wc_job_fail_page",
    ],
    [
      "extra-unknown-footer-attr",
      "completed; exit_code: 0\nstdout:\nok\nstdout_truncated: true\n" +
        'next: observe_jobs items=[{"after_observation_token":"wj3_f2","job_id":"wc_job_attr_page","page":true}] foo=bar\n',
      "wc_job_attr_page",
    ],
  ] as const) {
    const strictPageProxy = await makeWireProxy({
      onRunShell: () => ({ content: [{ type: "text", text }] }),
    });
    await strictPageProxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: label } },
    });
    await expect(
      strictPageProxy.handle({
        method: "tools/call",
        params: {
          name: "observe_jobs",
          arguments: { items: [{ job_id: jobId, page: true }] },
        },
      }),
      label,
    ).rejects.toThrow(/denied|unavailable/i);
    strictPageProxy.close();
  }
});

it("parses webcodex v0.5.1 list_jobs per-row metadata, nested blocks, limit=100, and synchronous timeout exits while failing closed on contradictions", async () => {
  const listCalls: Array<Record<string, unknown>> = [];
  let listText = "";
  const runShellResp = {
    isError: true,
    content: [
      {
        type: "text" as const,
        text:
          "ERROR: command failed\n" +
          "timeout; exit_code: -1\n" +
          "stdout:\n> npx wrangler dev --help\n" +
          "job_id: wc_job_sync_timeout\n" +
          "observation_token: wj3_sync_to.1.0.0\n" +
          "command_execution_state: timed_out\n" +
          "Effects may be incomplete or unknown; inspect the retained Job and target state before retrying.\n" +
          "timeout: 20s\n" +
          "error: job timed out after 20 seconds\n",
      },
    ],
  };

  const makeProxy = async () =>
    connectWorkspace(
      binding,
      "tok",
      (async (_url, init) => {
        const req = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method?: string;
          params?: {
            name?: string;
            arguments?: { tool?: string; arguments?: Record<string, unknown> };
          };
        };
        const id = req.id ?? 1;
        if (req.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26" } },
            { headers: { "mcp-session-id": "s-v051-list-meta" } },
          );
        }
        if (req.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (req.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id, result: { tools: ALL_TOOLS } });
        }
        if (req.method === "tools/call" && req.params?.name === "list_project_files") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "README.md\n" }] },
          });
        }
        if (req.method === "tools/call" && req.params?.name === "run_shell") {
          return Response.json({ jsonrpc: "2.0", id, result: runShellResp });
        }
        if (req.method === "tools/call" && req.params?.name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text:
                    "stop_requested\n" +
                    "job_id: wc_job_active_nested\n" +
                    "command_execution_state: stop_requested\n",
                },
              ],
            },
          });
        }
        if (
          req.method === "tools/call" &&
          req.params?.name === "call_runtime_tool" &&
          req.params?.arguments?.tool === "list_jobs"
        ) {
          listCalls.push(req.params.arguments.arguments ?? {});
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: listText }], isError: false },
          });
        }
        return Response.json({ jsonrpc: "2.0", id, result: {} });
      }) as typeof fetch,
      { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
    );

  // 1. Synchronous CLI-direct timeout exit settles cleanly without poisoning uncertainExecute.
  const syncTimeoutProxy = await makeProxy();
  await syncTimeoutProxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "wrangler dev --help" } },
  });
  expect(syncTimeoutProxy.exportPendingState?.().uncertainExecute).toBe(false);
  expect(syncTimeoutProxy.hasPendingStopWork?.()).toBe(false);
  syncTimeoutProxy.close();

  // 2. Real webcodex v0.5.1 list_jobs output with timed-out command_execution_state, lost job,
  //    recovery fields, and nested validation block reconciles persisted uncertainExecute cleanly
  //    and requests limit=100 to cover retained terminal inventory beyond default limit=20.
  let virtualNow = 10_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => virtualNow);
  listText =
    "wc_job_bYXo-vauoRgZ4mfh | completed | nl -ba apps/worker/src/repositories/assets.ts | 0\n" +
    "elapsed_secs: 0\n" +
    "kind: shell\n" +
    `project: ${binding.remoteProject}\n` +
    "wc_job_PHhpeKmkrzKtq9x_ | timeout | pnpm --filter @renewal-radar/worker dev --help | -1\n" +
    "command_execution_state: timed_out\n" +
    "elapsed_secs: 20\n" +
    "kind: shell\n" +
    `project: ${binding.remoteProject}\n` +
    "wc_job_lost_prev | lost | npm test | -1\n" +
    "command_execution_state: outcome_unknown\n" +
    "recovered_after_server_restart: true\n" +
    "recovery_state: lost_after_reconcile\n" +
    "validation:\n" +
    "  source_state:\n" +
    "    freshness: fresh\n" +
    "    observed_mutation_fence: 3\n" +
    "elapsed_secs: 5\n" +
    "kind: shell\n" +
    `project: ${binding.remoteProject}\n`;

  const reconcileProxy = await makeProxy();
  reconcileProxy.adoptPendingState?.({ activeJobIds: [], uncertainExecute: true });
  virtualNow += 3_000;
  const reconciled = await reconcileProxy.reconcilePendingWork?.();
  expect(reconciled).toEqual({ attempted: true, confirmed: true, stoppedJobIds: [] });
  expect(listCalls[0]).toEqual({ project: binding.remoteProject, limit: 100 });
  reconcileProxy.close();

  // 3. Active job with nested `activity:` block and `stop_requested` status is discovered (not rejected).
  listText =
    "wc_job_active_nested | stop_requested | pnpm test\n" +
    "activity:\n" +
    "  phase: process_running\n" +
    "  state: working\n" +
    "elapsed_secs: 12\n" +
    "kind: shell\n" +
    `project: ${binding.remoteProject}\n`;
  const activeProxy = await makeProxy();
  activeProxy.adoptPendingState?.({ activeJobIds: [], uncertainExecute: true });
  virtualNow += 3_000;
  const activeResult = await activeProxy.reconcilePendingWork?.();
  expect(activeResult?.confirmed).toBe(false);
  expect(activeResult?.detail).toContain("wc_job_active_nested");
  activeProxy.close();

  // 4. Contradictory or misplaced per-row metadata still fails closed.
  const invalidPayloads: ReadonlyArray<readonly [string, string]> = [
    [
      "completed-with-timed-out-exec-state",
      "wc_job_bad1 | completed | echo hi | 0\ncommand_execution_state: timed_out\n",
    ],
    [
      "completed-with-running-exec-state",
      "wc_job_bad2 | completed | echo hi | 0\ncommand_execution_state: running\n",
    ],
    [
      "orphan-command-execution-state-before-row",
      "command_execution_state: timed_out\nNo jobs.\n",
    ],
    [
      "terminal-row-still-recovering",
      "wc_job_bad3 | timeout | echo hi | -1\nrecovery_state: recovering\n",
    ],
    [
      "unindented-unknown-line",
      "wc_job_bad4 | completed | echo hi | 0\narbitrary_unknown_key: foo\n",
    ],
  ];
  for (const [label, payload] of invalidPayloads) {
    listText = payload;
    const badProxy = await makeProxy();
    badProxy.adoptPendingState?.({ activeJobIds: [], uncertainExecute: true });
    virtualNow += 3_000;
    const res = await badProxy.reconcilePendingWork?.();
    expect(res?.confirmed, label).toBe(false);
    badProxy.close();
  }
});
