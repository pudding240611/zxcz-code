// @effect-diagnostics nodeBuiltinImport:off -- Tests verify raw filesystem permissions, symlinks, and log rotation.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, it as effectIt } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerConfig } from "../config.ts";
import { RemoteRoutes, type RemoteBinding } from "./RemoteBinding.ts";
import {
  createFileRemoteDiagSink,
  DISABLED_REMOTE_DIAG_SINK,
  REMOTE_DIAG_FILE_NAME,
  RemoteDiagnostics,
  sanitizeRemoteDiagRecord,
  type RemoteDiagEventInput,
  type RemoteDiagRecord,
  type RemoteDiagSink,
} from "./RemoteDiagnostics.ts";
import { readRemoteLocalStatusIfRemote } from "./RemoteGitAdapter.ts";
import { connectWorkspace } from "./RemotePolicy.ts";

const binding: RemoteBinding = {
  workspaceKind: "remote",
  backend: "mcp",
  mcpEndpoint: "http://127.0.0.1:18481/mcp",
  remoteProject: "agent:seattle-stage:smoke",
  runnerId: "seattle-stage",
  access: "write",
};

function makeMemoryDiagSink(): {
  readonly sink: RemoteDiagSink;
  readonly records: RemoteDiagRecord[];
} {
  const records: RemoteDiagRecord[] = [];
  return {
    records,
    sink: {
      enabled: true,
      emit(input: RemoteDiagEventInput) {
        const sanitized = sanitizeRemoteDiagRecord(input);
        if (sanitized) records.push(sanitized);
      },
      flush: () => Promise.resolve(),
      close: () => {},
    },
  };
}

function jsonRpcResponse(
  id: number | undefined,
  result: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      ...(id !== undefined ? { id } : {}),
      result,
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
    },
  );
}

describe("RemoteDiagnostics", () => {
  it("enforces strict metadata-only schema and drops raw secrets, paths, and unknown fields", () => {
    const raw = {
      event: "remote.tool_call",
      phase: "agent_call",
      runnerId: "100.64.1.22",
      clientId: "node.internal.ts.net",
      projectId: "../secret/repo",
      toolName: "run_shell; rm -rf /",
      durationMs: 12.345,
      mcpRttMs: 8.91,
      responseBytes: 256,
      outcome: "error",
      errorKind: "Authorization: Bearer secret-token /home/alice/private" as never,
      extraCommand: "cat ~/.ssh/id_rsa",
      stdout: "SECRET_VALUE",
    } as unknown as RemoteDiagEventInput;

    const sanitized = sanitizeRemoteDiagRecord(raw);
    expect(sanitized).toBeDefined();
    expect(sanitized!.runnerId).toBe("unknown");
    expect(sanitized!.client_id).toBeUndefined();
    expect(sanitized!.projectId).toBeUndefined();
    expect(sanitized!.toolName).toBe("unknown_tool");
    expect(sanitized!.errorKind).toBe("remote_error");
    expect(sanitized!.durationMs).toBe(12.3);
    expect(sanitized!.mcpRttMs).toBe(8.9);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain("100.64.1.22");
    expect(serialized).not.toContain("ts.net");
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("id_rsa");
    expect(serialized).not.toContain("SECRET_VALUE");
    expect(serialized).not.toContain("extraCommand");
  });

  it("caps file rotation at maxBackups + active file, tightens mode to 0600, and refuses symlinks", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-rdiag-"));
    try {
      const logsDir = NodePath.join(tempDir, "logs");
      const filePath = NodePath.join(logsDir, REMOTE_DIAG_FILE_NAME);
      await NodeFSP.mkdir(logsDir, { recursive: true });
      await NodeFSP.writeFile(filePath, "", { mode: 0o644 });
      await NodeFSP.chmod(filePath, 0o644);
      // Pre-existing excess backups beyond maxBackups must be pruned.
      await NodeFSP.writeFile(`${filePath}.2`, "stale-2\n", "utf8");
      await NodeFSP.writeFile(`${filePath}.3`, "stale-3\n", "utf8");

      const sink = createFileRemoteDiagSink({
        filePath,
        maxFileBytes: 1024,
        maxBackups: 1,
      });

      for (let i = 0; i < 30; i += 1) {
        sink.emit({
          event: "remote.tool_call",
          phase: "agent_call",
          runnerId: "seattle-stage",
          projectId: "proj-1",
          toolName: "read_files",
          durationMs: 10 + i,
          responseBytes: 100 + i,
          outcome: "ok",
        });
      }
      await sink.flush();
      sink.close();

      const entries = (await NodeFSP.readdir(logsDir)).sort();
      expect(entries).toEqual(["remote-diag.jsonl", "remote-diag.jsonl.1"]);
      const activeStat = await NodeFSP.stat(filePath);
      expect(activeStat.mode & 0o077).toBe(0);
      expect(activeStat.size).toBeLessThanOrEqual(1024 + 512);

      // Symlink target must be refused without following it.
      const secretFile = NodePath.join(tempDir, "outside.txt");
      await NodeFSP.writeFile(secretFile, "untouched\n", "utf8");
      const symDir = NodePath.join(tempDir, "sym-logs");
      await NodeFSP.mkdir(symDir, { recursive: true });
      const symTarget = NodePath.join(symDir, REMOTE_DIAG_FILE_NAME);
      await NodeFSP.symlink(secretFile, symTarget);

      const symSink = createFileRemoteDiagSink({ filePath: symTarget });
      symSink.emit({
        event: "remote.tool_call",
        phase: "agent_call",
        runnerId: "seattle-stage",
        toolName: "read_files",
        durationMs: 5,
        outcome: "ok",
      });
      await symSink.flush();
      symSink.close();
      expect(await NodeFSP.readFile(secretFile, "utf8")).toBe("untouched\n");
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  });

  effectIt.effect(
    "stays completely off with zero file I/O by default and supports both ZXCZ_REMOTE_DIAG and legacy T3CODE_REMOTE_DIAG",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-rdiag-layer-")),
        );
        try {
          const baseOff = NodePath.join(tempDir, "off");
          const offConfig = ServerConfig.layerTest(tempDir, baseOff);
          const offSink = yield* Effect.scoped(
            Effect.gen(function* () {
              const sink = yield* RemoteDiagnostics;
              sink.emit({
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "seattle-stage",
                toolName: "read_files",
                durationMs: 1,
                outcome: "ok",
              });
              return sink;
            }).pipe(
              Effect.provide(
                RemoteDiagnostics.layer.pipe(
                  Layer.provide(offConfig),
                  Layer.provideMerge(
                    Layer.succeed(
                      ConfigProvider.ConfigProvider,
                      ConfigProvider.fromEnv({ env: {} }),
                    ),
                  ),
                  Layer.provideMerge(NodeServices.layer),
                ),
              ),
            ),
          );
          expect(offSink).toBe(DISABLED_REMOTE_DIAG_SINK);
          expect(
            NodeFS.existsSync(NodePath.join(baseOff, "userdata", "logs", REMOTE_DIAG_FILE_NAME)),
          ).toBe(false);

          for (const [label, envKey] of [
            ["zxcz", "ZXCZ_REMOTE_DIAG"],
            ["legacy", "T3CODE_REMOTE_DIAG"],
          ] as const) {
            const baseOn = NodePath.join(tempDir, label);
            const onConfig = ServerConfig.layerTest(tempDir, baseOn);
            yield* Effect.scoped(
              Effect.gen(function* () {
                const sink = yield* RemoteDiagnostics;
                expect(sink.enabled).toBe(true);
                sink.emit({
                  event: "remote.tool_call",
                  phase: "agent_call",
                  runnerId: "seattle-stage",
                  toolName: "read_files",
                  durationMs: 4.2,
                  responseBytes: 64,
                  outcome: "ok",
                });
              }).pipe(
                Effect.provide(
                  RemoteDiagnostics.layer.pipe(
                    Layer.provide(onConfig),
                    Layer.provideMerge(
                      Layer.succeed(
                        ConfigProvider.ConfigProvider,
                        ConfigProvider.fromEnv({ env: { [envKey]: "1" } }),
                      ),
                    ),
                    Layer.provideMerge(NodeServices.layer),
                  ),
                ),
              ),
            );
            const written = yield* Effect.promise(() =>
              NodeFSP.readFile(
                NodePath.join(baseOn, "userdata", "logs", REMOTE_DIAG_FILE_NAME),
                "utf8",
              ),
            );
            const parsed = JSON.parse(written.trim()) as RemoteDiagRecord;
            expect(parsed.event).toBe("remote.tool_call");
            expect(parsed.runnerId).toBe("seattle-stage");
            expect(parsed.toolName).toBe("read_files");
          }
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
        }
      }),
  );

  it("captures route_lock acquire, busy rejection, handoff acquire/return, tool_call bytes, and job_bridge verdicts", async () => {
    const { sink, records } = makeMemoryDiagSink();
    let reqCount = 0;
    const transport: typeof fetch = async (_url, init) => {
      reqCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.method === "initialize") {
        return jsonRpcResponse(
          body.id,
          {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
              experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 1 } },
            },
          },
          { "mcp-session-id": "sess-1" },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return jsonRpcResponse(body.id, {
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
            {
              name: "stop_job",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, job_id: { type: "string" } },
              },
            },
            {
              name: "observe_jobs",
              inputSchema: { type: "object", properties: { items: { type: "array" } } },
            },
            {
              name: "list_jobs",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "fence_execution_requests",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, items: { type: "array" } },
              },
            },
          ],
        });
      }
      if (body.method === "tools/call") {
        const name = body.params?.name;
        if (name === "list_project_files") {
          return jsonRpcResponse(body.id, {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { success: true, output: { entries: [] }, error: null },
          });
        }
        if (name === "run_shell") {
          return jsonRpcResponse(body.id, {
            content: [{ type: "text", text: "running" }],
            structuredContent: {
              success: true,
              output: {
                job_id: "wc_job_active_1",
                lifecycle: "running",
                terminal: false,
                server_recovery_state: "none",
                stdout: "hello stdout",
                stderr: "err!",
              },
              error: null,
            },
          });
        }
        if (name === "stop_job") {
          return jsonRpcResponse(body.id, {
            content: [{ type: "text", text: "stopping" }],
            structuredContent: {
              success: true,
              output: {
                job_id: "wc_job_active_1",
                status_after: "stop_requested",
                terminal: false,
                server_recovery_state: "none",
              },
              error: null,
            },
          });
        }
        if (name === "observe_jobs") {
          return jsonRpcResponse(body.id, {
            content: [{ type: "text", text: "stopped" }],
            structuredContent: {
              success: true,
              output: {
                items: [
                  {
                    job_id: "wc_job_active_1",
                    success: true,
                    output: {
                      lifecycle: "stopped",
                      terminal: true,
                      server_recovery_state: "none",
                    },
                  },
                ],
              },
              error: null,
            },
          });
        }
      }
      throw new Error(`Unexpected request #${reqCount}: ${body.method}`);
    };

    const proxy = await connectWorkspace(binding, "tok", transport, {
      projectId: "proj-diag",
      diag: sink,
    });
    const routes = new RemoteRoutes({ diag: sink });
    const parentThread = ThreadId.make("thread-parent");
    const childThread = ThreadId.make("thread-child");
    const otherThread = ThreadId.make("thread-other");

    const releaseParent = routes.bind(parentThread, binding, proxy, undefined, {
      projectId: ProjectId.make("proj-diag"),
    });
    // Another top-level thread gets busy rejection with holder kind.
    expect(() =>
      routes.bind(otherThread, binding, proxy, undefined, {
        projectId: ProjectId.make("proj-diag"),
      }),
    ).toThrow("Remote workspace busy");

    // Child borrows writer lock via handoff and returns it cleanly.
    const childProxy = await connectWorkspace(binding, "tok", transport, {
      projectId: "proj-diag",
      diag: sink,
    });
    const releaseChild = routes.bind(childThread, binding, childProxy, undefined, {
      projectId: ProjectId.make("proj-diag"),
      parentThreadId: parentThread,
    });
    releaseChild();

    // Agent calls run_shell -> emits operation_slot_acquire + remote.tool_call with stdoutBytes/stderrBytes.
    await proxy.handle({
      method: "tools/call",
      params: { name: "run_shell", arguments: { command: "echo hi" } },
    });

    // Stop triggers stop_job + observe_jobs + stop_session with pollCount=1.
    const stopRes = await proxy.stopJobs!();
    expect(stopRes.confirmed).toBe(true);
    releaseParent();

    const routeLockAcquires = records.filter(
      (r) => r.event === "remote.write_lease" && r.leaseKind === "route_lock",
    );
    expect(routeLockAcquires.some((r) => r.phase === "route_lock_acquire")).toBe(true);
    expect(
      routeLockAcquires.some(
        (r) =>
          r.phase === "route_lock_reject" &&
          r.outcome === "busy" &&
          r.errorKind === "workspace_busy" &&
          r.leaseHolderKind === "top_level",
      ),
    ).toBe(true);
    expect(routeLockAcquires.some((r) => r.phase === "route_lock_handoff_acquire")).toBe(true);
    expect(routeLockAcquires.some((r) => r.phase === "route_lock_handoff_return")).toBe(true);

    const slotEvent = records.find(
      (r) =>
        r.event === "remote.write_lease" &&
        r.leaseKind === "operation_slot" &&
        r.phase === "operation_slot_acquire",
    );
    expect(slotEvent?.toolName).toBe("run_shell");

    const shellToolCall = records.find(
      (r) => r.event === "remote.tool_call" && r.toolName === "run_shell",
    );
    expect(shellToolCall).toBeDefined();
    expect(shellToolCall!.stdoutBytes).toBe(Buffer.byteLength("hello stdout", "utf8"));
    expect(shellToolCall!.stderrBytes).toBe(Buffer.byteLength("err!", "utf8"));
    expect(shellToolCall!.requestBytes).toBeGreaterThan(0);
    expect(shellToolCall!.responseBytes).toBeGreaterThan(0);
    expect(shellToolCall!.redactionMs).toBeGreaterThanOrEqual(0);

    const stopSession = records.find(
      (r) => r.event === "remote.job_bridge" && r.phase === "stop_session",
    );
    expect(stopSession?.outcome).toBe("ok");
    expect(stopSession?.pollCount).toBe(1);
    expect(records.some((r) => r.event === "remote.job_bridge" && r.phase === "stop_job")).toBe(
      true,
    );
    expect(records.some((r) => r.event === "remote.job_bridge" && r.phase === "observe_jobs")).toBe(
      true,
    );
  });

  it("emits fence_verdict diagnostics for fenced_not_admitted, admitted_uncertain, and evicted_unknown without leaking request ids", async () => {
    const { sink, records } = makeMemoryDiagSink();
    const transport: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.method === "initialize") {
        return jsonRpcResponse(
          body.id,
          {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: {},
              experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 10 } },
            },
          },
          { "mcp-session-id": "sess-fence" },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return jsonRpcResponse(body.id, {
          tools: [
            {
              name: "list_project_files",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "list_jobs",
              inputSchema: { type: "object", properties: { project: { type: "string" } } },
            },
            {
              name: "fence_execution_requests",
              inputSchema: {
                type: "object",
                properties: { project: { type: "string" }, items: { type: "array" } },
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
              inputSchema: { type: "object", properties: { items: { type: "array" } } },
            },
          ],
        });
      }
      if (body.method === "tools/call") {
        const name = body.params?.name;
        if (name === "list_project_files") {
          return jsonRpcResponse(body.id, {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { success: true, output: { entries: [] }, error: null },
          });
        }
        if (name === "fence_execution_requests") {
          const items =
            (body.params?.arguments?.items as Array<{ client_request_id: string }>) ?? [];
          const statuses = ["fenced_not_admitted", "admitted_uncertain", "evicted_unknown"];
          return jsonRpcResponse(body.id, {
            content: [{ type: "text", text: "fenced" }],
            structuredContent: {
              success: true,
              output: {
                current_admission_seq: 12,
                min_retained_seq: 10,
                items: items.map((item, idx) => ({
                  client_request_id: item.client_request_id,
                  status: statuses[idx] ?? "fenced_not_admitted",
                })),
              },
              error: null,
            },
          });
        }
        if (name === "list_jobs") {
          return jsonRpcResponse(body.id, {
            content: [{ type: "text", text: "jobs" }],
            structuredContent: {
              success: true,
              output: { jobs: [], truncated: false },
              error: null,
            },
          });
        }
      }
      throw new Error(`Unexpected request: ${body.method}`);
    };

    const proxy = await connectWorkspace(binding, "tok", transport, {
      projectId: "proj-fence",
      diag: sink,
    });
    proxy.adoptPendingState!({
      activeJobIds: [],
      uncertainExecute: true,
      pendingExecutions: [
        { clientRequestId: "zxcz_exec_secret_1", sentAfterSeq: 10 },
        { clientRequestId: "zxcz_exec_secret_2", sentAfterSeq: 10 },
        { clientRequestId: "zxcz_exec_secret_3", sentAfterSeq: 10 },
      ],
    });
    const stopRes = await proxy.stopJobs!();
    expect(stopRes.confirmed).toBe(false);

    const verdicts = records
      .filter((r) => r.event === "remote.job_bridge" && r.phase === "fence_verdict")
      .map((r) => r.fenceVerdict);
    expect(verdicts).toEqual(["fenced_not_admitted", "admitted_uncertain", "evicted_unknown"]);
    expect(JSON.stringify(records)).not.toContain("zxcz_exec_secret_");
  });

  effectIt.effect(
    "emits distinct git_rpc and read_local_status events with rpcCount and fileCount in RemoteGitAdapter",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-rdiag-git-")),
        );
        try {
          const baseDir = NodePath.join(tempDir, "home");
          const configLayer = ServerConfig.layerTest(tempDir, baseDir);
          const stateDir = NodePath.join(baseDir, "userdata");
          const secretsDir = NodePath.join(stateDir, "secrets");
          const projectId = "proj-git-diag";
          const placeholder = NodePath.join(tempDir, ".zxcz-remote", projectId);

          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(secretsDir, { recursive: true, mode: 0o700 });
            await NodeFSP.mkdir(placeholder, { recursive: true });
            await NodeFSP.chmod(placeholder, 0o555);
            await NodeFSP.writeFile(
              NodePath.join(stateDir, remoteWorkspaceBindingFile),
              JSON.stringify({ projects: { [projectId]: binding } }),
              "utf8",
            );
            await NodeFSP.writeFile(
              NodePath.join(secretsDir, `workspace-${projectId}.token`),
              "valid-stage-token\n",
              { mode: 0o600 },
            );
          });

          const { sink, records } = makeMemoryDiagSink();
          const transport: typeof fetch = async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              id?: number;
              method: string;
              params?: { name?: string };
            };
            if (body.method === "initialize") {
              return jsonRpcResponse(
                body.id,
                {
                  protocolVersion: "2025-03-26",
                  capabilities: {
                    tools: {},
                    experimental: { zxcz: { surface: "zxcz-v1", current_admission_seq: 0 } },
                  },
                },
                { "mcp-session-id": "git-sess-1" },
              );
            }
            if (body.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            if (body.method === "tools/list") {
              return jsonRpcResponse(body.id, {
                tools: [{ name: "read_workspace_changes", inputSchema: { type: "object" } }],
              });
            }
            return jsonRpcResponse(body.id, {
              content: [{ type: "text", text: "ok" }],
              structuredContent: {
                success: true,
                output: {
                  branch: "main",
                  clean: false,
                  files_truncated: false,
                  files: [
                    { path: "src/a.ts", additions: 3, deletions: 1 },
                    { path: "src/b.ts", additions: 2, deletions: 0 },
                  ],
                },
                error: null,
              },
            });
          };

          const status = yield* readRemoteLocalStatusIfRemote(placeholder, {
            transport,
            diag: sink,
            enableSessionPool: true,
          }).pipe(Effect.provide(configLayer.pipe(Layer.provideMerge(NodeServices.layer))));

          expect(status?.isRepo).toBe(true);
          expect(status?.workingTree.files).toHaveLength(2);

          const rpcEvents = records.filter(
            (r) => r.event === "remote.git_adapter" && r.phase === "git_rpc",
          );
          const opEvents = records.filter(
            (r) => r.event === "remote.git_adapter" && r.phase === "read_local_status",
          );
          expect(rpcEvents).toHaveLength(1);
          expect(rpcEvents[0]!.toolName).toBe("read_workspace_changes");
          expect(rpcEvents[0]!.fileCount).toBe(2);
          expect(rpcEvents[0]!.responseBytes).toBeGreaterThan(0);

          expect(opEvents).toHaveLength(1);
          expect(opEvents[0]!.toolName).toBeUndefined();
          expect(opEvents[0]!.rpcCount).toBe(1);
          expect(opEvents[0]!.fileCount).toBe(2);
        } finally {
          yield* Effect.promise(async () => {
            await NodeFSP.chmod(
              NodePath.join(tempDir, ".zxcz-remote", "proj-git-diag"),
              0o755,
            ).catch(() => undefined);
            await NodeFSP.rm(tempDir, { recursive: true, force: true });
          });
        }
      }),
  );
});
