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
  formatRemoteDiagReportJson,
  formatRemoteDiagReportMarkdown,
  resolveDefaultDiagFilePath,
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
    "resolves default log path across ZXCZ_HOME, legacy T3CODE_HOME, and ~/.t3 fallback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-rdiag-home-" });
          const legacyT3Dir = path.join(tempHome, ".t3");
          yield* fs.makeDirectory(legacyT3Dir, { recursive: true });

          const fromLegacyDir = yield* resolveDefaultDiagFilePath().pipe(
            Effect.provideService(HostProcess.HomeDirectory, tempHome),
            Effect.provide(
              Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
            ),
          );
          expect(fromLegacyDir).toBe(
            path.join(legacyT3Dir, "userdata", "logs", "remote-diag.jsonl"),
          );

          const fromLegacyEnv = yield* resolveDefaultDiagFilePath().pipe(
            Effect.provideService(HostProcess.HomeDirectory, tempHome),
            Effect.provide(
              Layer.succeed(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnv({ env: { T3CODE_HOME: "/custom/t3" } }),
              ),
            ),
          );
          expect(fromLegacyEnv).toBe(
            path.join("/custom/t3", "userdata", "logs", "remote-diag.jsonl"),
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
});
