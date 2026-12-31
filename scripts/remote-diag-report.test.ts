import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  buildRemoteDiagReport,
  formatRemoteDiagDigestJson,
  formatRemoteDiagDigestMarkdown,
  formatRemoteDiagReportJson,
  formatRemoteDiagReportMarkdown,
  parseRunnerMetricsSnapshot,
  resolveDefaultDiagFilePath,
  validateReportOptions,
} from "./remote-diag-report.ts";

function jsonl(...items: ReadonlyArray<unknown>): string {
  return `${items.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n")}\n`;
}

describe("remote-diag-report", () => {
  effectIt.effect(
    "streams rotated JSONL files in chronological order, tolerates corrupt/oversized lines, and aggregates per runnerId and client_id",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-rdiag-report-" });
          const activePath = path.join(tempDir, "remote-diag.jsonl");
          const backup1Path = `${activePath}.1`;
          const backup2Path = `${activePath}.2`;

          yield* fs.writeFileString(
            backup2Path,
            jsonl(
              {
                ts: "2026-12-25T10:00:00.000Z",
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "seattle-stage",
                client_id: "runner-client-a",
                toolName: "read_files",
                durationMs: 120,
                mcpRttMs: 100,
                responseBytes: 1024,
                outcome: "ok",
              },
              "{broken-json",
              "x".repeat(70_000),
            ),
          );

          yield* fs.writeFileString(
            backup1Path,
            jsonl(
              {
                ts: "2026-12-25T10:01:00.000Z",
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "seattle-stage",
                toolName: "read_files",
                durationMs: 300,
                mcpRttMs: 250,
                responseBytes: 3072,
                outcome: "error",
                errorKind: "timeout",
              },
              {
                ts: "2026-12-25T10:01:30.000Z",
                event: "remote.write_lease",
                phase: "route_lock_reject",
                runnerId: "seattle-stage",
                durationMs: 0.4,
                leaseKind: "route_lock",
                leaseHolderKind: "delegated_child",
                outcome: "busy",
                errorKind: "workspace_busy",
              },
              {
                ts: "2026-12-25T10:01:35.000Z",
                event: "remote.write_lease",
                phase: "operation_slot_acquire",
                runnerId: "seattle-stage",
                durationMs: 22,
                leaseWaitMs: 22,
                leaseKind: "operation_slot",
                outcome: "ok",
              },
            ),
          );

          yield* fs.writeFileString(
            activePath,
            jsonl(
              {
                ts: "2026-12-25T10:02:00.000Z",
                event: "remote.git_adapter",
                phase: "git_rpc",
                runnerId: "seattle-stage",
                toolName: "review_changes",
                durationMs: 410,
                mcpRttMs: 390,
                responseBytes: 8192,
                fileCount: 7,
                outcome: "ok",
              },
              {
                ts: "2026-12-25T10:02:01.000Z",
                event: "remote.git_adapter",
                phase: "read_diff_preview",
                runnerId: "seattle-stage",
                durationMs: 420,
                rpcCount: 2,
                fileCount: 7,
                outcome: "ok",
              },
              {
                ts: "2026-12-25T10:02:10.000Z",
                event: "remote.job_bridge",
                phase: "fence_verdict",
                runnerId: "seattle-stage",
                toolName: "fence_execution_requests",
                durationMs: 0,
                fenceVerdict: "fenced_not_admitted",
                outcome: "ok",
              },
              {
                ts: "2026-12-25T10:02:11.000Z",
                event: "remote.job_bridge",
                phase: "stop_session",
                runnerId: "seattle-stage",
                durationMs: 650,
                pollCount: 3,
                outcome: "ok",
              },
              {
                ts: "2026-12-25T10:03:00.000Z",
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "other-runner",
                toolName: "run_shell",
                durationMs: 80,
                responseBytes: 512,
                stdoutBytes: 256,
                stderrBytes: 16,
                outcome: "ok",
              },
            ),
          );

          const report = yield* buildRemoteDiagReport({ filePath: activePath });
          expect(report.scannedFiles).toEqual([backup2Path, backup1Path, activePath]);
          expect(report.totalRecords).toBe(9);
          expect(report.parseErrors).toBe(2);
          expect(Object.keys(report.runners)).toEqual(["other-runner", "seattle-stage"]);

          const seattle = report.runners["seattle-stage"]!;
          expect(seattle.toolCalls.read_files?.count).toBe(2);
          expect(seattle.toolCalls.read_files?.errorCount).toBe(1);
          expect(seattle.toolCalls.read_files?.duration.p50Ms).toBe(120);
          expect(seattle.toolCalls.read_files?.duration.maxMs).toBe(300);
          expect(seattle.toolCalls.read_files?.avgResponseBytes).toBe(2048);

          expect(seattle.gitRpcs.review_changes?.count).toBe(1);
          expect(seattle.gitOperations.read_diff_preview?.avgRpcCount).toBe(2);
          expect(seattle.slowestGitCalls[0]?.durationMs).toBe(420);

          expect(seattle.writeLease.routeLock.busyCount).toBe(1);
          expect(seattle.writeLease.routeLock.byHolderKind.delegated_child).toBe(1);
          expect(seattle.writeLease.operationSlot.acquireCount).toBe(1);

          expect(seattle.jobBridge.stopSessionCount).toBe(1);
          expect(seattle.jobBridge.totalObservePolls).toBe(3);
          expect(seattle.jobBridge.fenceVerdicts.fenced_not_admitted).toBe(1);

          expect(seattle.byClientId["runner-client-a"]?.count).toBe(1);
          expect(seattle.byClientId["seattle-stage"]).toBeUndefined();

          const other = report.runners["other-runner"]!;
          expect(other.toolCalls.run_shell?.totalStdoutBytes).toBe(256);
          expect(other.toolCalls.run_shell?.totalStderrBytes).toBe(16);

          const markdown = formatRemoteDiagReportMarkdown(report);
          expect(markdown).toContain("## Runner: `seattle-stage`");
          expect(markdown).toContain("fenced_not_admitted=1");
          expect(markdown).toContain("By Client ID");
          expect(formatRemoteDiagReportJson(report)).toContain('"seattle-stage"');

          const filtered = yield* buildRemoteDiagReport({
            filePath: activePath,
            runnerFilter: "other-runner",
          });
          expect(Object.keys(filtered.runners)).toEqual(["other-runner"]);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  effectIt.effect(
    "resolves default log path across ZXCZ_HOME and ~/.zxcz without legacy fallbacks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-rdiag-home-" });
          const legacyT3Dir = path.join(tempHome, ".t3");
          yield* fs.makeDirectory(legacyT3Dir, { recursive: true });

          const fromDefaultDir = yield* resolveDefaultDiagFilePath().pipe(
            Effect.provideService(HostProcess.HomeDirectory, tempHome),
            Effect.provide(
              Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
            ),
          );
          expect(fromDefaultDir).toBe(
            path.join(tempHome, ".zxcz", "userdata", "logs", "remote-diag.jsonl"),
          );

          const ignoringLegacyEnv = yield* resolveDefaultDiagFilePath().pipe(
            Effect.provideService(HostProcess.HomeDirectory, tempHome),
            Effect.provide(
              Layer.succeed(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnv({ env: { T3CODE_HOME: "/custom/t3" } }),
              ),
            ),
          );
          expect(ignoringLegacyEnv).toBe(
            path.join(tempHome, ".zxcz", "userdata", "logs", "remote-diag.jsonl"),
          );

          const fromZxczEnv = yield* resolveDefaultDiagFilePath().pipe(
            Effect.provideService(HostProcess.HomeDirectory, tempHome),
            Effect.provide(
              Layer.succeed(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnv({
                  env: { ZXCZ_HOME: "/custom/zxcz", T3CODE_HOME: "/custom/t3" },
                }),
              ),
            ),
          );
          expect(fromZxczEnv).toBe(
            path.join("/custom/zxcz", "userdata", "logs", "remote-diag.jsonl"),
          );
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  effectIt.effect(
    "filters 7-day window deterministically, ranks top-3 optimization candidates, flags >32KB payload bloat, and parses bounded runner metrics safely",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-rdiag-digest-" });
          const activePath = path.join(tempDir, "remote-diag.jsonl");
          const metricsPath = path.join(tempDir, "runner.metrics");
          const nowMs = Date.parse("2026-12-25T12:00:00.000Z");

          yield* fs.writeFileString(
            activePath,
            jsonl(
              // 8 days old -> excluded from 7-day window
              {
                ts: "2026-12-17T11:59:59.000Z",
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "seattle-stage",
                toolName: "run_shell",
                durationMs: 9999,
                responseBytes: 120_000,
                outcome: "ok",
              },
              // Invalid timestamp -> excluded & counted in invalidTimestamps + parseErrors
              {
                ts: "not-a-timestamp",
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "seattle-stage",
                toolName: "read_files",
                durationMs: 100,
                outcome: "ok",
              },
              // Within 7-day window: oversized run_shell output (>32KB) + high cumulative wait
              {
                ts: "2026-12-24T12:00:00.000Z",
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "seattle-stage",
                client_id: "client-seattle",
                toolName: "run_shell",
                durationMs: 4200,
                responseBytes: 80_000,
                stdoutBytes: 76_000,
                stderrBytes: 2_000,
                outcome: "ok",
                // Arbitrary secret-like field must never be echoed into digest or JSON
                command: "cat /etc/shadow && echo SECRET_TOKEN_SHOULD_NOT_APPEAR",
              },
              {
                ts: "2026-12-24T12:05:00.000Z",
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "seattle-stage",
                client_id: "client-seattle",
                toolName: "search_project_texts",
                durationMs: 900,
                responseBytes: 48_000,
                outcome: "ok",
              },
              {
                ts: "2026-12-24T12:10:00.000Z",
                event: "remote.job_bridge",
                phase: "stop_session",
                runnerId: "seattle-stage",
                durationMs: 3100,
                outcome: "unconfirmed",
                errorKind: "unconfirmed_stop",
              },
              {
                ts: "2026-12-24T12:15:00.000Z",
                event: "remote.write_lease",
                phase: "route_lock_reject",
                runnerId: "seattle-stage",
                durationMs: 5,
                leaseKind: "route_lock",
                outcome: "busy",
                errorKind: "workspace_busy",
              },
              // Unsafe runner/client labels must be sanitized
              {
                ts: "2026-12-24T12:20:00.000Z",
                event: "remote.tool_call",
                phase: "agent_call",
                runnerId: "evil|runner`name",
                client_id: "bad/client secret",
                toolName: "secret_tool_xyz",
                durationMs: 50,
                responseBytes: 1024,
                outcome: "ok",
              },
            ),
          );

          yield* fs.writeFileString(
            metricsPath,
            [
              "# HELP zxcz_runner_jobs_total Total jobs",
              'zxcz_runner_jobs_total{client_id="client-seattle"} 42',
              'zxcz_runner_reconnects_total{client_id="client-seattle"} 3',
              // Disallowed metric prefix, NaN, and arbitrary labels must be ignored
              'process_secret_token{token="leak"} 1',
              'zxcz_runner_bad_value{client_id="client-seattle"} NaN',
            ].join("\n"),
          );

          const report = yield* buildRemoteDiagReport({
            filePath: activePath,
            sinceDays: 7,
            nowMs,
            payloadBloatThresholdBytes: 32_768,
            metricsFilePath: metricsPath,
          });

          expect(report.totalRecords).toBe(5);
          expect(report.skippedByTimeWindow).toBe(1);
          expect(report.invalidTimestamps).toBe(1);
          expect(report.parseErrors).toBe(1);

          const digest = report.frictionDigest;
          expect(digest.topOptimizationCandidates).toHaveLength(3);
          // Ranked deterministically by impactScoreMs: unconfirmed_stop (5000) > slow_tool run_shell (4200) > ...
          expect(digest.topOptimizationCandidates[0]?.category).toBe("unconfirmed_stop");
          expect(digest.topOptimizationCandidates[0]?.impactScoreMs).toBe(5000);
          expect(digest.topOptimizationCandidates[1]?.category).toBe("slow_tool");
          expect(digest.topOptimizationCandidates[1]?.target).toBe("run_shell");

          expect(digest.topPayloadOffenders[0]).toMatchObject({
            runnerId: "seattle-stage",
            toolName: "run_shell",
            oversizedCalls: 1,
            maxPayloadBytes: 80_000,
            totalStdoutBytes: 76_000,
            totalStderrBytes: 2_000,
            estimatedTokens: 20_000,
          });
          expect(digest.topPayloadOffenders[1]).toMatchObject({
            toolName: "search_project_texts",
            oversizedCalls: 1,
            maxPayloadBytes: 48_000,
          });

          expect(digest.runnerMetrics?.series).toEqual([
            { metric: "zxcz_runner_jobs_total", clientId: "client-seattle", value: 42 },
            { metric: "zxcz_runner_reconnects_total", clientId: "client-seattle", value: 3 },
          ]);

          // Redaction safety: secrets, raw commands, raw paths, and unsafe labels never leak into Markdown or JSON
          const md = formatRemoteDiagDigestMarkdown(report);
          const json = formatRemoteDiagDigestJson(report);
          const fullJson = formatRemoteDiagReportJson(report);
          expect(md).toContain("## Top 3 Optimization Candidates");
          expect(md).toContain("## Top 5 Tool Payload Bloat Offenders");
          expect(md).toContain("## Runner Metrics Snapshot");
          expect(md).not.toContain("SECRET_TOKEN_SHOULD_NOT_APPEAR");
          expect(md).not.toContain("evil|runner");
          expect(md).not.toContain("secret_tool_xyz");
          expect(md).not.toContain("process_secret_token");
          expect(json).not.toContain("SECRET_TOKEN_SHOULD_NOT_APPEAR");
          expect(json).not.toContain("evil|runner");
          expect(json).not.toContain("secret_tool_xyz");
          expect(fullJson).not.toContain(tempDir);
          expect(fullJson).toContain('"remote-diag.jsonl"');
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  effectIt.effect("validates CLI option bounds and handles empty/corrupt inputs cleanly", () =>
    Effect.gen(function* () {
      const badDaysZero = yield* validateReportOptions({ sinceDays: 0 }).pipe(Effect.result);
      expect(badDaysZero._tag).toBe("Failure");
      const badDaysLarge = yield* validateReportOptions({ sinceDays: 999 }).pipe(Effect.result);
      expect(badDaysLarge._tag).toBe("Failure");
      const badBloat = yield* validateReportOptions({ payloadBloatThresholdBytes: 10 }).pipe(
        Effect.result,
      );
      expect(badBloat._tag).toBe("Failure");
      const okOpts = yield* validateReportOptions({
        sinceDays: 7,
        payloadBloatThresholdBytes: 32_768,
      });
      expect(okOpts).toEqual({ sinceDays: 7, payloadBloatThresholdBytes: 32_768 });

      const metrics = parseRunnerMetricsSnapshot(
        "not-valid\nzxcz_runner_ok 1\nwebcodex_runner_legacy_ok 2\n",
      );
      expect(metrics.series).toEqual([
        { metric: "webcodex_runner_legacy_ok", clientId: null, value: 2 },
        { metric: "zxcz_runner_ok", clientId: null, value: 1 },
      ]);
      expect(metrics.skippedLines).toBe(1);
    }),
  );
});
