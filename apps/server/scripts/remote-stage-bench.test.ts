import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  compareBenchBaseline,
  DEFAULT_BENCH_THRESHOLDS,
  runRemoteStageBench,
  type RemoteStageBenchLatency,
} from "./remote-stage-bench.ts";
import { formatChaosSummaryTable, runRemoteStageChaos } from "./remote-stage-chaos.ts";

const ALL_MOCK_TOOLS = [
  "list_projects",
  "list_project_files",
  "read_files",
  "read_project_overview",
  "search_project_texts",
  "write_project_file",
  "edit_project_files",
  "apply_patch",
  "run_shell",
  "run_process",
  "observe_jobs",
  "stop_job",
  "list_jobs",
  "fence_execution_requests",
  "get_git_status",
  "read_workspace_changes",
  "read_git_log",
  "review_changes",
  "read_git_blob",
];

function makeMockZxczV1Transport(options?: { readonly initialActiveJobs?: ReadonlyArray<string> }) {
  let seq = 10;
  let jobCounter = 0;
  const activeJobs = new Set<string>(options?.initialActiveJobs ?? []);
  const headSha = "a".repeat(40);
  const parentSha = "b".repeat(40);

  const transport: typeof fetch = async (_url, init) => {
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== "Bearer stage-test-token") {
      return new Response("unauthorized", { status: 401 });
    }
    if (headers.get("origin") === "https://evil.example") {
      return new Response("forbidden origin", { status: 403 });
    }
    const req = JSON.parse(String(init?.body)) as {
      readonly id?: number;
      readonly method: string;
      readonly params?: { readonly name?: string; readonly arguments?: Record<string, unknown> };
    };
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
              experimental: {
                zxcz: {
                  surface: "zxcz-v1",
                  protocol_version: "1.1",
                  current_admission_seq: seq,
                  metadata_source: "runner",
                },
              },
            },
          },
        },
        { headers: { "mcp-session-id": "mock-stage-sess" } },
      );
    }
    if (req.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: ALL_MOCK_TOOLS.map((name) => ({
            name,
            inputSchema: { type: "object", properties: { project: { type: "string" } } },
          })),
        },
      });
    }
    const tool = req.params?.name ?? "";
    const args = req.params?.arguments ?? {};
    const ok = (output: Record<string, unknown>, text = "ok") =>
      Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: { success: true, output, error: null },
          content: [{ type: "text", text }],
          isError: false,
        },
      });
    const fail = (message: string) =>
      Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          structuredContent: { success: false, output: { error_kind: message }, error: message },
          content: [{ type: "text", text: message }],
          isError: true,
        },
      });

    if (args.project && args.project !== "agent:seattle-stage:smoke") {
      return fail("cross_project_denied");
    }
    if (tool === "list_jobs") {
      return ok({ jobs: [...activeJobs].map((job_id) => ({ job_id, lifecycle: "running" })) });
    }
    if (tool === "fence_execution_requests") {
      const items = Array.isArray(args.items) ? args.items : [];
      return ok({
        items: items.map((item) => ({
          client_request_id: (item as Record<string, unknown>).client_request_id,
          status: "fenced_not_admitted",
        })),
      });
    }
    if (tool === "run_shell") {
      seq += 1;
      const cmd = String(args.command ?? "");
      if (cmd.includes("sleep")) {
        const jobId = `wc_job_mock_${++jobCounter}`;
        activeJobs.add(jobId);
        return ok({
          promoted_to_job: true,
          job_id: jobId,
          lifecycle: "running",
          terminal: false,
          server_recovery_state: "none",
          current_admission_seq: seq,
        });
      }
      return ok({
        execution_state: "completed",
        lifecycle: "completed",
        terminal: true,
        exit_code: cmd.includes("exit 7") ? 7 : 0,
        server_recovery_state: "none",
        current_admission_seq: seq,
      });
    }
    if (tool === "stop_job") {
      const jobId = String(args.job_id ?? "");
      activeJobs.delete(jobId);
      return ok({ job_id: jobId, lifecycle: "stopped", terminal: true });
    }
    if (tool === "observe_jobs") {
      const items = Array.isArray(args.items) ? args.items : [];
      return ok({
        items: items.map((item, index) => {
          const jobId = String((item as Record<string, unknown>).job_id ?? "");
          const running = activeJobs.has(jobId);
          return {
            index,
            job_id: jobId,
            success: true,
            output: {
              job_id: jobId,
              lifecycle: running ? "running" : "stopped",
              terminal: !running,
              server_recovery_state: "none",
            },
          };
        }),
      });
    }
    if (tool === "read_files") {
      const items = Array.isArray(args.items) ? args.items : [];
      const firstPath = String((items[0] as Record<string, unknown> | undefined)?.path ?? "");
      if (firstPath.includes("..")) return fail("path_traversal");
      return ok({
        items: [
          { path: firstPath, success: true, output: { text: "hello-v1\n", read_revision: 1 } },
        ],
      });
    }
    if (tool === "read_git_blob") {
      if (String(args.path ?? "").includes("..")) return fail("path_traversal");
      return ok({ text: "readme\n", truncated: false });
    }
    if (tool === "read_workspace_changes") {
      return ok({
        summary: { branch: "main", head: { commit: headSha }, non_git_project: false },
        files: [],
      });
    }
    if (tool === "review_changes") {
      return ok({
        summary: { branch: "main", head: { commit: headSha }, non_git_project: false },
        diff: { files: [], has_more: false, truncated: false },
        files: [],
      });
    }
    if (tool === "read_git_log") {
      return ok({
        head_commit: headSha,
        commits: [
          {
            hash: headSha,
            parents: [parentSha],
            subject: "init",
            author_date: "2026-01-01T00:00:00Z",
            refs: ["HEAD -> main"],
          },
        ],
        truncated: false,
      });
    }
    if (tool === "write_project_file" || tool === "edit_project_files" || tool === "apply_patch") {
      return ok({ ok: true, read_revision: 2 });
    }
    return ok({ entries: [] });
  };

  return { transport, activeJobs };
}

describe("remote-stage-bench & remote-stage-chaos", () => {
  it("detects P95, bytes, and RPC regressions while respecting jitter floors and new/missing scenarios", () => {
    const mk = (p95Ms: number, avgBytes: number, rpcCount: number): RemoteStageBenchLatency => ({
      samples: 10,
      p50Ms: p95Ms,
      p95Ms,
      minMs: p95Ms,
      maxMs: p95Ms,
      avgBytes,
      totalBytes: avgBytes * 10,
      rpcCount,
    });
    const baseline = {
      fast_op: mk(5, 128, 1),
      slow_op: mk(100, 1000, 1),
      removed_op: mk(50, 800, 1),
    };
    const current = {
      // Below minBaselineMs (15ms) and minBaselineBytes (512B) floors -> no false positive.
      fast_op: mk(12, 300, 1),
      // Exceeds all three limits -> 3 regressions.
      slow_op: mk(140, 1400, 2),
      added_op: mk(40, 600, 1),
    };
    const result = compareBenchBaseline(current, baseline, DEFAULT_BENCH_THRESHOLDS);
    expect(result.newScenarios).toEqual(["added_op"]);
    expect(result.missingScenarios).toEqual(["removed_op"]);
    expect(result.regressions.map((r) => `${r.scenario}:${r.metric}`)).toEqual([
      "slow_op:p95Ms",
      "slow_op:avgBytes",
      "slow_op:rpcCount",
    ]);
  });

  it.effect(
    "enforces safety guards, runs bench primitives + baseline comparison, and passes all 4 chaos scenarios",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-bench-chaos-test-" });
          const tokenFile = path.join(dir, "stage.token");
          yield* fs.writeFileString(tokenFile, "stage-test-token\n");
          const mock = makeMockZxczV1Transport();

          // Protected port 18480 refused unconditionally in chaos even with allowNonStage.
          const chaosPortErr = yield* Effect.flip(
            runRemoteStageChaos({
              endpoint: "http://127.0.0.1:18480/mcp",
              project: "agent:seattle-stage:smoke",
              tokenFile,
              faultMode: "simulated",
              allowNonStage: true,
              transport: mock.transport,
            }),
          );
          expect(chaosPortErr.reason).toContain("18480");

          // Bench refuses protected port 18480 and non-stage project by default.
          const benchPortErr = yield* Effect.flip(
            runRemoteStageBench({
              endpoint: "http://127.0.0.1:18480/mcp",
              project: "agent:seattle-stage:smoke",
              tokenFile,
              mode: "bench",
              samples: 3,
              probeFile: "README.md",
              searchPattern: "hello",
              transport: mock.transport,
            }),
          );
          expect(benchPortErr.reason).toContain("18480");

          // Bench runs all primitives including apply_patch, run_shell(multiline), and git_adapter.
          const benchOut = path.join(dir, "bench-report.json");
          const report = yield* runRemoteStageBench({
            endpoint: "http://127.0.0.1:18481/mcp",
            project: "agent:seattle-stage:smoke",
            tokenFile,
            mode: "bench",
            samples: 3,
            probeFile: "README.md",
            searchPattern: "hello",
            outJson: benchOut,
            transport: mock.transport,
          });
          expect(report.failures).toEqual([]);
          expect(report.latency["apply_patch(probe)"]?.rpcCount).toBe(1);
          expect(report.latency["run_shell(multiline)"]?.rpcCount).toBe(1);
          expect(report.latency["git_adapter.status_refresh"]?.rpcCount).toBe(1);
          expect(report.latency["git_adapter.diff_refresh"]?.rpcCount).toBe(1);

          // Baseline requires samples >= 10, and detects simulated RPC regression cleanly.
          const baselineSmallErr = yield* Effect.flip(
            runRemoteStageBench({
              endpoint: "http://127.0.0.1:18481/mcp",
              project: "agent:seattle-stage:smoke",
              tokenFile,
              mode: "bench",
              samples: 3,
              probeFile: "README.md",
              searchPattern: "hello",
              baselinePath: benchOut,
              transport: mock.transport,
            }),
          );
          expect(baselineSmallErr.reason).toContain("samples >= 10");

          const regBaselinePath = path.join(dir, "reg-baseline.json");
          yield* fs.writeFileString(
            regBaselinePath,
            JSON.stringify({
              latency: {
                "git_adapter.status_refresh": {
                  samples: 10,
                  p50Ms: 1,
                  p95Ms: 1,
                  minMs: 1,
                  maxMs: 1,
                  avgBytes: 10,
                  rpcCount: 0,
                },
              },
            }),
          );
          const regErr = yield* Effect.flip(
            runRemoteStageBench({
              endpoint: "http://127.0.0.1:18481/mcp",
              project: "agent:seattle-stage:smoke",
              tokenFile,
              mode: "bench",
              samples: 10,
              probeFile: "README.md",
              searchPattern: "hello",
              baselinePath: regBaselinePath,
              transport: mock.transport,
            }),
          );
          expect(regErr.reason).toContain("regression");

          // Chaos preflight refuses to run when pre-existing active jobs exist.
          const busyMock = makeMockZxczV1Transport({ initialActiveJobs: ["wc_job_preexisting"] });
          const preflightErr = yield* Effect.flip(
            runRemoteStageChaos({
              endpoint: "http://127.0.0.1:18481/mcp",
              project: "agent:seattle-stage:smoke",
              tokenFile,
              faultMode: "simulated",
              transport: busyMock.transport,
            }),
          );
          expect(preflightErr.reason).toContain("active job");

          // All 4 chaos scenarios pass cleanly with zero orphan jobs and clean summary table.
          const chaosOut = path.join(dir, "chaos-report.json");
          const chaosReport = yield* runRemoteStageChaos({
            endpoint: "http://127.0.0.1:18481/mcp",
            project: "agent:seattle-stage:smoke",
            tokenFile,
            faultMode: "simulated",
            outJson: chaosOut,
            transport: mock.transport,
          });
          expect(chaosReport.passed).toBe(4);
          expect(chaosReport.failed).toBe(0);
          expect(mock.activeJobs.size).toBe(0);
          const table = formatChaosSummaryTable(chaosReport);
          expect(table).toContain("4/4 PASS");
          expect(table).toContain("chaos1.ws_disconnect_reconnect");
          expect(table).toContain("chaos4.runner_restart_while_hub_stays_up");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
