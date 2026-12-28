import {
  type ModelSelection,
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
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { it as effectIt } from "@effect/vitest";
import { expect, it, vi } from "vite-plus/test";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderTurnControlService from "../orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { prepareRemoteStopEffect, RemoteRoutes, type RemoteBinding } from "./RemoteBinding.ts";
import { connectWorkspace } from "./RemotePolicy.ts";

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
    name: "list_project_files",
    inputSchema: { type: "object", properties: { project: { type: "string" } } },
  },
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
    name: "run_process",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string" }, program: { type: "string" } },
    },
  },
  {
    name: "stop_job",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        job_id: { type: "string" },
        confirm: { type: "boolean" },
      },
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
    name: "list_jobs",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" },
        status: { type: "string" },
        limit: { type: "integer" },
      },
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
    },
  },
];

const initResult = (seq = 10) => ({
  protocolVersion: "2025-03-26",
  capabilities: {
    tools: {},
    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: seq } },
  },
});

const scResult = (
  output: Record<string, unknown>,
  success = true,
  error: string | null = null,
  text = "ok",
) => ({
  structuredContent: { success, output, error },
  content: [{ type: "text", text }],
  isError: !success,
});

const obsResult = (
  items: ReadonlyArray<{
    readonly job_id: string;
    readonly lifecycle: "queued" | "running" | "completed" | "stopped" | "timed_out";
    readonly recovery?: "none" | "recovering";
    readonly success?: boolean;
  }>,
) =>
  scResult({
    items: items.map((entry, index) => {
      const recovery = entry.recovery ?? "none";
      const terminal =
        recovery === "none" &&
        (entry.lifecycle === "completed" ||
          entry.lifecycle === "stopped" ||
          entry.lifecycle === "timed_out");
      return entry.success === false
        ? { index, job_id: entry.job_id, success: false, output: null, error: "not found" }
        : {
            index,
            job_id: entry.job_id,
            success: true,
            output: {
              job_id: entry.job_id,
              lifecycle: entry.lifecycle,
              terminal,
              server_recovery_state: recovery,
            },
          };
    }),
  });

const stopResultPayload = (
  job_id: string,
  statusAfter: "stop_requested" | "stopped" | "recovering",
) =>
  scResult({
    job_id,
    project: binding.remoteProject,
    status_before: "running",
    status_after: statusAfter,
    terminal: statusAfter === "stopped",
    server_recovery_state: statusAfter === "recovering" ? "recovering" : "none",
    stop_effect: "requested",
  });

const listJobsResult = (
  jobs: ReadonlyArray<{
    readonly job_id: string;
    readonly lifecycle?: string;
    readonly recovery?: "none" | "recovering";
    readonly project?: string;
  }>,
  truncated = false,
) =>
  scResult({
    jobs: jobs.map((job) => ({
      job_id: job.job_id,
      project: job.project ?? binding.remoteProject,
      lifecycle: job.lifecycle ?? "running",
      terminal: false,
      server_recovery_state: job.recovery ?? "none",
    })),
    count: jobs.length,
    matched_count: truncated ? jobs.length + 1 : jobs.length,
    truncated,
  });

const fenceResult = (
  items: ReadonlyArray<{
    readonly client_request_id: string;
    readonly status:
      | "fenced_not_admitted"
      | "completed_sync"
      | "rejected_pre_dispatch"
      | "fenced_cancelled"
      | "job_assigned"
      | "admitted_uncertain"
      | "evicted_unknown";
    readonly job_id?: string;
  }>,
  seq = 12,
  minRetained = 0,
) =>
  scResult({
    project: binding.remoteProject,
    current_admission_seq: seq,
    min_retained_seq: minRetained,
    items,
  });

const parseReq = (init?: RequestInit) =>
  JSON.parse(String(init?.body ?? "{}")) as {
    id?: number;
    method: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  };

it("stops tracked active jobs via stop_job(confirm: true) + observe_jobs and holds writer lock until confirmed", async () => {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const observeBarrier = Promise.withResolvers<void>();

  const proxy = await connectWorkspace(binding, "tok", async (_url, init) => {
    const req = parseReq(init);
    if (req.method === "initialize") {
      return Response.json(
        { jsonrpc: "2.0", id: req.id, result: initResult() },
        { headers: { "mcp-session-id": "s1" } },
      );
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
    }
    const name = req.params?.name ?? "";
    const args = req.params?.arguments ?? {};
    calls.push({ name, arguments: args });
    if (name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: scResult({
          promoted_to_job: true,
          job_id: "wc_job_run1",
          lifecycle: "running",
          terminal: false,
          server_recovery_state: "none",
          current_admission_seq: 11,
        }),
      });
    }
    if (name === "stop_job") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: stopResultPayload(String(args.job_id), "stop_requested"),
      });
    }
    if (name === "observe_jobs") {
      await observeBarrier.promise;
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: obsResult([{ job_id: "wc_job_run1", lifecycle: "stopped" }]),
      });
    }
    return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
  });

  const routes = new RemoteRoutes();
  const threadA = ThreadId.make("thread-a");
  const threadB = ThreadId.make("thread-b");
  const release = routes.bind(threadA, binding, proxy);

  const runOut = (await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 20" } },
  })) as Record<string, unknown>;
  expect(Object.hasOwn(runOut, "structuredContent")).toBe(false);

  const stopPromise = routes.prepareStop(threadA);
  await Promise.resolve();
  release();
  expect(() => routes.bind(threadB, binding, proxy)).toThrow(/busy/i);

  observeBarrier.resolve();
  const stopResult = await stopPromise;
  expect(stopResult).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_run1"],
  });
  expect(
    calls.some(
      (c) =>
        c.name === "stop_job" &&
        c.arguments.job_id === "wc_job_run1" &&
        c.arguments.confirm === true,
    ),
  ).toBe(true);
  expect(calls.some((c) => c.name === "observe_jobs")).toBe(true);

  const releaseB = routes.bind(threadB, binding, proxy);
  releaseB();
});

it.each([
  "fenced_not_admitted",
  "completed_sync",
  "rejected_pre_dispatch",
  "fenced_cancelled",
] as const)(
  "immediately releases writer lock when interrupted run_shell is fenced as %s",
  async (fenceStatus) => {
    const seenFenceItems: Array<{ client_request_id: string; sent_after_seq: number }> = [];
    let listCalls = 0;
    const proxy = await connectWorkspace(binding, "tok", async (_url, init) => {
      const req = parseReq(init);
      if (req.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id: req.id, result: initResult(20) },
          { headers: { "mcp-session-id": `s-fence-${fenceStatus}` } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      const name = req.params?.name ?? "";
      const args = req.params?.arguments ?? {};
      if (name === "run_shell") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      if (name === "fence_execution_requests") {
        const items = args.items as Array<{ client_request_id: string; sent_after_seq: number }>;
        seenFenceItems.push(...items);
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: fenceResult(
            items.map((item) => ({
              client_request_id: item.client_request_id,
              status: fenceStatus,
            })),
            21,
          ),
        });
      }
      if (name === "list_jobs") {
        listCalls += 1;
        return Response.json({ jsonrpc: "2.0", id: req.id, result: listJobsResult([]) });
      }
      return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
    });

    const routes = new RemoteRoutes();
    const threadId = ThreadId.make(`thread-fence-${fenceStatus}`);
    const release = routes.bind(threadId, binding, proxy);
    const pending = proxy
      .handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "sleep 30" } },
      })
      .catch((err) => err as Error);
    await Promise.resolve();
    await Promise.resolve();

    const stopResult = await routes.prepareStop(threadId);
    release();
    await pending;

    expect(stopResult).toEqual({ attempted: true, confirmed: true, stoppedJobIds: [] });
    expect(seenFenceItems).toHaveLength(1);
    expect(seenFenceItems[0]!.sent_after_seq).toBe(20);
    expect(seenFenceItems[0]!.client_request_id).toMatch(/^zxcz_exec_/);
    expect(listCalls).toBe(0);
    expect(proxy.hasPendingStopWork()).toBe(false);
  },
);

it("adopts job_assigned from fence_execution_requests, stops it, and fails closed on admitted_uncertain/evicted_unknown", async () => {
  for (const mode of ["job_assigned", "admitted_uncertain", "evicted_unknown"] as const) {
    let jobStopped = false;
    const proxy = await connectWorkspace(
      binding,
      "tok",
      async (_url, init) => {
        const req = parseReq(init);
        if (req.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: req.id, result: initResult(30) },
            { headers: { "mcp-session-id": `s-${mode}` } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        }
        const name = req.params?.name ?? "";
        const args = req.params?.arguments ?? {};
        if (name === "run_process") {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        }
        if (name === "fence_execution_requests") {
          const items = args.items as Array<{ client_request_id: string }>;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: fenceResult(
              items.map((item) => ({
                client_request_id: item.client_request_id,
                status: mode,
                ...(mode === "job_assigned" ? { job_id: "wc_job_midflight" } : {}),
              })),
            ),
          });
        }
        if (name === "stop_job") {
          jobStopped = true;
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: stopResultPayload(String(args.job_id), "stopped"),
          });
        }
        if (name === "observe_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: obsResult([
              { job_id: "wc_job_midflight", lifecycle: jobStopped ? "stopped" : "running" },
            ]),
          });
        }
        if (name === "list_jobs") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: listJobsResult([]),
          });
        }
        return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
      },
      { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
    );

    const routes = new RemoteRoutes();
    const threadId = ThreadId.make(`thread-${mode}`);
    const release = routes.bind(threadId, binding, proxy);
    const pending = proxy
      .handle({
        method: "tools/call",
        params: { name: "run_process", arguments: { program: "sleep" } },
      })
      .catch((err) => err as Error);
    await Promise.resolve();
    await Promise.resolve();

    const stopResult = await routes.prepareStop(threadId);
    release();
    await pending;

    if (mode === "job_assigned") {
      expect(stopResult).toEqual({
        attempted: true,
        confirmed: true,
        stoppedJobIds: ["wc_job_midflight"],
      });
    } else {
      expect(stopResult.confirmed).toBe(false);
      expect(proxy.hasPendingStopWork()).toBe(true);
    }
  }
});

it("falls back to list_jobs(status: active) when fence_execution_requests transiently fails and fails closed on truncation", async () => {
  const listArgs: Array<Record<string, unknown>> = [];
  let truncated = true;
  let now = 10_000;
  using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = parseReq(init);
      if (req.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id: req.id, result: initResult(1) },
          { headers: { "mcp-session-id": "s-fallback" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      const name = req.params?.name ?? "";
      const args = req.params?.arguments ?? {};
      if (name === "run_shell") return new Response("Unavailable", { status: 503 });
      if (name === "fence_execution_requests") return new Response("Unavailable", { status: 503 });
      if (name === "list_jobs") {
        listArgs.push(args);
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: listJobsResult([], truncated),
        });
      }
      return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
    },
    { stopTimeoutMs: 1_000, executeRecoveryGraceMs: 2_000 },
  );

  await expect(
    proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "echo uncertain" } },
    }),
  ).rejects.toThrow();
  now += 2_500;
  const first = await proxy.stopJobs();
  expect(first.confirmed).toBe(false);
  expect(listArgs[0]).toEqual({ project: binding.remoteProject, status: "active", limit: 100 });
  truncated = false;
  const second = await proxy.stopJobs();
  expect(second.confirmed).toBe(false);
  proxy.close();
});

it("fails closed on server_recovery_state: recovering and runner_unavailable_recovering", async () => {
  let recovering = true;
  let stoppedByStopJob = false;
  let stopJobCalls = 0;
  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = parseReq(init);
      if (req.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id: req.id, result: initResult(1) },
          { headers: { "mcp-session-id": "s-recover" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      const name = req.params?.name ?? "";
      if (name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: scResult({
            promoted_to_job: true,
            job_id: "wc_job_rec1",
            lifecycle: "running",
            terminal: false,
            server_recovery_state: "recovering",
            current_admission_seq: 2,
          }),
        });
      }
      if (name === "stop_job") {
        stopJobCalls += 1;
        if (recovering) {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: scResult(
              { error_kind: "runner_unavailable_recovering", status_after: "recovering" },
              false,
              "runner recovering",
            ),
          });
        }
        stoppedByStopJob = true;
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: stopResultPayload("wc_job_rec1", "stopped"),
        });
      }
      if (name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: obsResult([
            {
              job_id: "wc_job_rec1",
              lifecycle: stoppedByStopJob ? "stopped" : "running",
              recovery: recovering ? "recovering" : "none",
            },
          ]),
        });
      }
      return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
    },
    { stopTimeoutMs: 1_000 },
  );

  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "long" } },
  });
  expect((await proxy.stopJobs()).confirmed).toBe(false);
  expect(stopJobCalls).toBe(1);
  // Once runner recovery completes while the job is still running, the next stopJobs() retries stop_job.
  recovering = false;
  expect((await proxy.stopJobs()).confirmed).toBe(true);
  expect(stopJobCalls).toBe(2);
  expect(stoppedByStopJob).toBe(true);
  proxy.close();
});

it("treats read-only bindings and unbound native threads as immediate 0-RPC no-op stops", async () => {
  let toolCalls = 0;
  const roProxy = await connectWorkspace(
    { ...binding, access: "read-only" },
    "tok",
    async (_url, init) => {
      const req = parseReq(init);
      if (req.method === "initialize") {
        return Response.json(
          { jsonrpc: "2.0", id: req.id, result: initResult() },
          { headers: { "mcp-session-id": "s-ro" } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      toolCalls += 1;
      return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
    },
  );
  const routes = new RemoteRoutes();
  expect(await routes.prepareStop(ThreadId.make("native"))).toEqual({
    attempted: false,
    confirmed: true,
    stoppedJobIds: [],
  });
  const roThread = ThreadId.make("ro");
  const rel = routes.bind(roThread, { ...binding, access: "read-only" }, roProxy);
  const before = toolCalls;
  expect(await routes.prepareStop(roThread)).toEqual({
    attempted: false,
    confirmed: true,
    stoppedJobIds: [],
  });
  expect(toolCalls).toBe(before);
  rel();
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
            const req = parseReq(init);
            if (req.method === "initialize") {
              return Response.json(
                { jsonrpc: "2.0", id: req.id, result: initResult() },
                { headers: { "mcp-session-id": "s3" } },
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
                result: scResult({
                  promoted_to_job: true,
                  job_id: "wc_job_stubborn",
                  lifecycle: "running",
                  terminal: false,
                  server_recovery_state: "none",
                  current_admission_seq: 11,
                }),
              });
            }
            if (name === "stop_job") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: stopResultPayload("wc_job_stubborn", "stop_requested"),
              });
            }
            if (name === "observe_jobs") {
              return Response.json({
                jsonrpc: "2.0",
                id: req.id,
                result: obsResult([
                  { job_id: "wc_job_stubborn", lifecycle: jobStopped ? "stopped" : "running" },
                ]),
              });
            }
            return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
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
          model: "gpt-6.2-sol",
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
                      model: "gpt-6.2-sol",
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
      expect(routes.hasUnconfirmedStop(threadId)).toBe(true);
      const statusEvent = writtenEvents.find(
        (event) => event.type === "thread.remote-stop-updated",
      );
      expect(statusEvent?.type).toBe("thread.remote-stop-updated");
      if (statusEvent?.type === "thread.remote-stop-updated") {
        expect(statusEvent.payload?.state).toBe("remote_state_unknown");
        expect(statusEvent.payload?.needsAttention).toBe(true);
      }

      jobStopped = true;
      const retry = yield* Effect.promise(() => routes.prepareStop(threadId));
      expect(retry.confirmed).toBe(true);
      expect(routes.hasUnconfirmedStop(threadId)).toBe(false);
    }),
);

effectIt.effect("prepareRemoteStopEffect cleans carried-over jobs on idle thread stop", () =>
  Effect.gen(function* () {
    const proxy = yield* Effect.promise(() =>
      connectWorkspace(binding, "tok", async (_url, init) => {
        const req = parseReq(init);
        if (req.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: req.id, result: initResult() },
            { headers: { "mcp-session-id": "s-idle" } },
          );
        }
        if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
        }
        const name = req.params?.name ?? "";
        if (name === "run_shell") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: scResult({
              promoted_to_job: true,
              job_id: "wc_job_idle1",
              lifecycle: "running",
              terminal: false,
              server_recovery_state: "none",
              current_admission_seq: 11,
            }),
          });
        }
        if (name === "stop_job") {
          return Response.json({
            jsonrpc: "2.0",
            id: req.id,
            result: stopResultPayload("wc_job_idle1", "stopped"),
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: obsResult([{ job_id: "wc_job_idle1", lifecycle: "stopped" }]),
        });
      }),
    );
    const routes = new RemoteRoutes();
    const threadId = ThreadId.make("thread-idle");
    const release = routes.bind(threadId, binding, proxy);
    yield* Effect.promise(() =>
      proxy.handle({
        method: "tools/call",
        params: { name: "run_shell", arguments: { command: "sleep 30" } },
      }),
    );
    release();
    expect(routes.hasPendingStop(threadId)).toBe(true);
    const res = yield* prepareRemoteStopEffect(routes, threadId);
    expect(res).toEqual({
      attempted: true,
      confirmed: true,
      stoppedJobIds: ["wc_job_idle1"],
    });
    expect(routes.hasPendingStop(threadId)).toBe(false);
  }),
);

it("rebuilds expired MCP control sessions on 404 with bounded budget and zxcz-v1 re-verification", async () => {
  let sessionSeq = 0;
  let activeSession = "";
  let failNextStopWith404 = true;
  let rebuildCalls = 0;
  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = parseReq(init);
      const sentSession = new Headers(init?.headers).get("mcp-session-id");
      if (req.method === "initialize") {
        activeSession = `sess-${++sessionSeq}`;
        if (sessionSeq > 1) rebuildCalls += 1;
        return Response.json(
          { jsonrpc: "2.0", id: req.id, result: initResult(10 + sessionSeq) },
          { headers: { "mcp-session-id": activeSession } },
        );
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      if (req.params?.name === "run_shell") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: scResult({
            promoted_to_job: true,
            job_id: "wc_job_rebuilt",
            lifecycle: "running",
            terminal: false,
            server_recovery_state: "none",
            current_admission_seq: 12,
          }),
        });
      }
      if (req.params?.name === "stop_job") {
        if (failNextStopWith404 && sentSession === "sess-1") {
          failNextStopWith404 = false;
          return new Response("expired", { status: 404 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: stopResultPayload("wc_job_rebuilt", "stopped"),
        });
      }
      if (req.params?.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: obsResult([{ job_id: "wc_job_rebuilt", lifecycle: "stopped" }]),
        });
      }
      return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
    },
    { stopTimeoutMs: 2_000 },
  );

  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 10" } },
  });
  const res = await proxy.stopJobs();
  expect(res).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_rebuilt"],
  });
  expect(rebuildCalls).toBe(1);
  proxy.close();
});

it("resets to dual headers on 404 session rebuild after a zxcz-only session expires against a legacy runner", async () => {
  let sessionSeq = 0;
  let failNextStopWith404 = true;
  const seenRebuildHeaders: Array<{
    readonly method: string;
    readonly session: string | null;
    readonly zxczSurface: string | null;
    readonly legacySurface: string | null;
    readonly zxczProject: string | null;
    readonly legacyProject: string | null;
  }> = [];

  const proxy = await connectWorkspace(
    binding,
    "tok",
    async (_url, init) => {
      const req = parseReq(init);
      const headers = new Headers(init?.headers);
      const sentSession = headers.get("mcp-session-id");
      if (req.method === "initialize") {
        const nextSeq = ++sessionSeq;
        if (nextSeq > 1) {
          // Simulated rollback/legacy v0.6.3 runner: ONLY accepts X-WebCodex-MCP-* headers.
          if (
            headers.get("x-webcodex-mcp-surface") !== "zxcz-v1" ||
            headers.get("x-webcodex-mcp-profile") !== "direct"
          ) {
            return new Response("legacy surface required", { status: 400 });
          }
          seenRebuildHeaders.push({
            method: req.method,
            session: sentSession,
            zxczSurface: headers.get("x-zxcz-mcp-surface"),
            legacySurface: headers.get("x-webcodex-mcp-surface"),
            zxczProject: headers.get("x-zxcz-mcp-project"),
            legacyProject: headers.get("x-webcodex-mcp-project"),
          });
        }
        const capabilities =
          nextSeq === 1
            ? {
                ...initResult(11).capabilities,
                experimental: {
                  zxcz: {
                    surface: "zxcz-v1",
                    current_admission_seq: 11,
                    mcp_header_protocol: "zxcz-only",
                  },
                },
              }
            : initResult(12).capabilities;
        return Response.json(
          { jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26", capabilities } },
          { headers: { "mcp-session-id": `sess-${nextSeq}` } },
        );
      }
      if (sessionSeq > 1 && sentSession === "sess-2") {
        if (
          headers.get("x-webcodex-mcp-surface") !== "zxcz-v1" ||
          headers.get("x-webcodex-mcp-profile") !== "direct"
        ) {
          return new Response("legacy surface required", { status: 400 });
        }
        seenRebuildHeaders.push({
          method: req.params?.name ?? req.method,
          session: sentSession,
          zxczSurface: headers.get("x-zxcz-mcp-surface"),
          legacySurface: headers.get("x-webcodex-mcp-surface"),
          zxczProject: headers.get("x-zxcz-mcp-project"),
          legacyProject: headers.get("x-webcodex-mcp-project"),
        });
      }
      if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (req.method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
      }
      if (req.params?.name === "run_shell") {
        // Session 1 negotiated zxcz-only, so pre-404 calls omit legacy headers.
        expect(headers.get("x-zxcz-mcp-surface")).toBe("zxcz-v1");
        expect(headers.get("x-webcodex-mcp-surface")).toBeNull();
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: scResult({
            promoted_to_job: true,
            job_id: "wc_job_hdr_rebuild",
            lifecycle: "running",
            terminal: false,
            server_recovery_state: "none",
            current_admission_seq: 12,
          }),
        });
      }
      if (req.params?.name === "stop_job") {
        if (failNextStopWith404 && sentSession === "sess-1") {
          failNextStopWith404 = false;
          return new Response("expired", { status: 404 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: stopResultPayload("wc_job_hdr_rebuild", "stopped"),
        });
      }
      if (req.params?.name === "observe_jobs") {
        return Response.json({
          jsonrpc: "2.0",
          id: req.id,
          result: obsResult([{ job_id: "wc_job_hdr_rebuild", lifecycle: "stopped" }]),
        });
      }
      return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
    },
    { stopTimeoutMs: 2_000 },
  );

  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "sleep 10" } },
  });
  const res = await proxy.stopJobs();
  expect(res).toEqual({
    attempted: true,
    confirmed: true,
    stoppedJobIds: ["wc_job_hdr_rebuild"],
  });
  expect(seenRebuildHeaders[0]).toEqual({
    method: "initialize",
    session: null,
    zxczSurface: "zxcz-v1",
    legacySurface: "zxcz-v1",
    zxczProject: binding.remoteProject,
    legacyProject: binding.remoteProject,
  });
  expect(
    seenRebuildHeaders.some(
      (entry) =>
        entry.method === "stop_job" &&
        entry.session === "sess-2" &&
        entry.zxczSurface === "zxcz-v1" &&
        entry.legacySurface === "zxcz-v1",
    ),
  ).toBe(true);
  proxy.close();
});

it("treats synchronous terminal run_shell/run_process responses as clean and allows immediate Write-Lease Handoff", async () => {
  const proxy = await connectWorkspace(binding, "tok", async (_url, init) => {
    const req = parseReq(init);
    if (req.method === "initialize") {
      return Response.json(
        { jsonrpc: "2.0", id: req.id, result: initResult() },
        { headers: { "mcp-session-id": "s-sync" } },
      );
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
    }
    if (req.params?.name === "run_shell" || req.params?.name === "run_process") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: scResult({
          execution_state: "completed",
          lifecycle: "completed",
          terminal: true,
          server_recovery_state: "none",
          exit_code: 0,
          current_admission_seq: 12,
        }),
      });
    }
    return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
  });

  const routes = new RemoteRoutes();
  const project = ProjectId.make("repo");
  const parent = ThreadId.make("parent-sync");
  const child = ThreadId.make("child-sync");
  const releaseParent = routes.bind(parent, binding, proxy, RunId.make("run-p"), {
    projectId: project,
    cwd: "/sandbox/.zxcz-remote/repo",
  });
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "echo hi" } },
  });
  await proxy.handle({
    method: "tools/call",
    params: { name: "run_process", arguments: { program: "uname" } },
  });
  expect(proxy.hasPendingStopWork()).toBe(false);
  releaseParent();
  const releaseChild = routes.bind(child, binding, proxy, RunId.make("run-c"), {
    projectId: project,
    cwd: "/sandbox/.zxcz-remote/repo",
  });
  releaseChild();
});

it("fails closed on malformed structuredContent and ignores spoofed stdout job IDs", async () => {
  const proxy = await connectWorkspace(binding, "tok", async (_url, init) => {
    const req = parseReq(init);
    if (req.method === "initialize") {
      return Response.json(
        { jsonrpc: "2.0", id: req.id, result: initResult() },
        { headers: { "mcp-session-id": "s-malformed" } },
      );
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
    }
    if (req.params?.name === "run_shell") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: "completed\njob_id: wc_job_spoof\n" }],
        },
      });
    }
    if (req.params?.name === "fence_execution_requests") {
      const items = (
        (req.params.arguments?.items as Array<{ client_request_id: string }>) ?? []
      ).map((item) => ({
        client_request_id: item.client_request_id,
        status: "admitted_uncertain",
      }));
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: fenceResult(items as never),
      });
    }
    return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
  });

  await proxy.handle({
    method: "tools/call",
    params: { name: "run_shell", arguments: { command: "echo spoof" } },
  });
  expect(proxy.hasPendingStopWork()).toBe(true);
  await expect(
    proxy.handle({
      method: "tools/call",
      params: { name: "stop_job", arguments: { job_id: "wc_job_spoof" } },
    }),
  ).rejects.toThrow();
  expect((await proxy.stopJobs()).confirmed).toBe(false);
  proxy.close();
});

it("treats fenced_cancelled below min_retained_seq as evicted_unknown, scans active jobs, and stops them without releasing early", async () => {
  let fenceCall = 0;
  let listCalls = 0;
  const stoppedIds: string[] = [];
  const proxy = await connectWorkspace(binding, "tok", async (_url, init) => {
    const req = parseReq(init);
    if (req.method === "initialize") {
      return Response.json(
        { jsonrpc: "2.0", id: req.id, result: initResult(10) },
        { headers: { "mcp-session-id": "s-evicted-race" } },
      );
    }
    if (req.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (req.method === "tools/list") {
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools: ALL_TOOLS } });
    }
    const name = req.params?.name ?? "";
    const args = req.params?.arguments ?? {};
    if (name === "fence_execution_requests") {
      fenceCall += 1;
      const items = (args.items as Array<{ client_request_id: string }>).map((item) => ({
        client_request_id: item.client_request_id,
        status: fenceCall === 1 ? "evicted_unknown" : "fenced_cancelled",
      }));
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: fenceResult(items as never, 12, 10),
      });
    }
    if (name === "list_jobs") {
      listCalls += 1;
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: listJobsResult([
          {
            job_id: "wc_job_evicted_active",
            lifecycle: "running",
            recovery: "none",
          },
        ]),
      });
    }
    if (name === "stop_job") {
      const id = String(args.job_id);
      stoppedIds.push(id);
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: stopResultPayload(id, "stopped"),
      });
    }
    return Response.json({ jsonrpc: "2.0", id: req.id, result: scResult({ files: [] }) });
  });

  proxy.adoptPendingState({
    activeJobIds: [],
    uncertainExecute: true,
    pendingExecutions: [{ clientRequestId: "zxcz_exec_evicted_race", sentAfterSeq: 5 }],
  });
  const rec = await proxy.reconcilePendingWork();
  expect(rec.confirmed).toBe(false);

  const stopRes = await proxy.stopJobs();
  expect(stopRes.confirmed).toBe(false);
  expect(listCalls).toBeGreaterThanOrEqual(2);
  expect(stoppedIds).toContain("wc_job_evicted_active");
  expect(proxy.hasPendingStopWork()).toBe(true);
  proxy.close();
});
