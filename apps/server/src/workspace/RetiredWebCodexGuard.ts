// @effect-diagnostics nodeBuiltinImport:off - Linux /proc inspection and safe unlink use node:fs/promises.
import * as NodeFSP from "node:fs/promises";

import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { remoteWorkspaceBindingFile } from "../auth/serverInternalPaths.ts";
import { ServerConfig } from "../config.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const HubPidRecord = Schema.Struct({
  pid: Schema.Int,
  cwd: Schema.String,
  exe: Schema.String,
  startedAt: Schema.String,
  procStartTime: Schema.optional(Schema.String),
});
const decodeHubPidRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(HubPidRecord));

const LegacyBindingFile = Schema.Struct({
  projects: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeLegacyBindingFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LegacyBindingFile),
);

export const RETIRED_WEBCODEX_PROJECT_ERROR =
  "This project was bound to deprecated WebCodex remote workspace and cannot run against its placeholder checkout. Remove this project or create a native project on the host where the repository lives.";

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

async function readLinuxProcStartTime(pid: number): Promise<string | undefined> {
  try {
    const stat = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return undefined;
    const fields = stat
      .slice(closeParen + 1)
      .trim()
      .split(/\s+/);
    // Field 22 in /proc/<pid>/stat (index 19 after comm) is process starttime in clock ticks.
    return fields[19];
  } catch {
    return undefined;
  }
}

async function verifyRecordedHubProcess(
  record: typeof HubPidRecord.Type,
  hubRootDir: string,
  versionsDir: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (record.pid <= 1 || record.pid === process.pid || !isProcessAlive(record.pid)) {
    return false;
  }
  if (record.cwd !== hubRootDir || platform !== "linux") {
    return false;
  }
  try {
    const [
      procCwd,
      procExe,
      procCmdline,
      procStartTime,
      expectedCwd,
      expectedVersionsDir,
      expectedExe,
    ] = await Promise.all([
      NodeFSP.readlink(`/proc/${record.pid}/cwd`),
      NodeFSP.readlink(`/proc/${record.pid}/exe`),
      NodeFSP.readFile(`/proc/${record.pid}/cmdline`, "utf8").catch(() => ""),
      readLinuxProcStartTime(record.pid),
      NodeFSP.realpath(hubRootDir).catch(() => hubRootDir),
      NodeFSP.realpath(versionsDir).catch(() => versionsDir),
      NodeFSP.realpath(record.exe).catch(() => record.exe),
    ]);
    if (procCwd !== expectedCwd) return false;
    if (record.procStartTime !== undefined && procStartTime !== record.procStartTime) {
      return false;
    }
    const cleanExe = procExe.replace(/ \(deleted\)$/, "");
    const exeMatches = cleanExe === expectedExe || cleanExe.startsWith(`${expectedVersionsDir}/`);
    const cmdArgs = procCmdline.split("\0").filter((entry) => entry.length > 0);
    const scriptArg = cmdArgs[1];
    const scriptMatches =
      scriptArg !== undefined &&
      (scriptArg === record.exe ||
        scriptArg === expectedExe ||
        scriptArg.startsWith(`${versionsDir}/`) ||
        scriptArg.startsWith(`${expectedVersionsDir}/`));
    return exeMatches || scriptMatches;
  } catch {
    return false;
  }
}

/**
 * Stops any verified leftover managed WebCodex Hub process and deletes retired
 * credentials/runtime directories. Leaves `remote-workspace.json` intact so
 * formerly bound projects cannot silently execute against placeholder checkouts.
 */
export const cleanupRetiredWebCodexArtifacts = Effect.fn(
  "RetiredWebCodexGuard.cleanupRetiredWebCodexArtifacts",
)(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir, stateDir, secretsDir } = yield* ServerConfig;
  const platform = yield* HostProcess.Platform;

  const hubRootDir = path.join(stateDir, "webcodex");
  const toolsDir = path.join(baseDir, "tools", "webcodex");
  const versionsDir = path.join(toolsDir, "versions");
  const pidFilePath = path.join(hubRootDir, "hub.pid");

  const pidRaw = yield* fs.readFileString(pidFilePath).pipe(Effect.option);
  if (Option.isSome(pidRaw)) {
    const decoded = yield* decodeHubPidRecord(pidRaw.value).pipe(Effect.option);
    if (Option.isSome(decoded)) {
      const verified = yield* Effect.promise(() =>
        verifyRecordedHubProcess(decoded.value, hubRootDir, versionsDir, platform),
      );
      if (verified) {
        yield* Effect.logInfo("Stopping retired WebCodex Hub process").pipe(
          Effect.annotateLogs({ pid: decoded.value.pid }),
        );
        yield* Effect.sync(() => {
          try {
            process.kill(decoded.value.pid, "SIGTERM");
          } catch {
            // Process already exited.
          }
        });
      }
    }
  }

  const pathsToRemove = [
    path.join(secretsDir, "remote-workspace-pat.bin"),
    path.join(secretsDir, "remote-workspace-signing.bin"),
    hubRootDir,
    toolsDir,
  ];
  for (const target of pathsToRemove) {
    yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore);
  }
});

/**
 * Returns true when `stateDir/remote-workspace.json` still records a retired
 * WebCodex binding for `projectId`, preventing silent fallback to a placeholder directory.
 */
export const isRetiredWebCodexProject = Effect.fn("RetiredWebCodexGuard.isRetiredWebCodexProject")(
  function* (projectId: ProjectId) {
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    const path = yield* Effect.serviceOption(Path.Path);
    const config = yield* Effect.serviceOption(ServerConfig);
    if (Option.isNone(fs) || Option.isNone(path) || Option.isNone(config)) return false;
    const bindingFile = path.value.join(config.value.stateDir, remoteWorkspaceBindingFile);

    const raw = yield* fs.value.readFileString(bindingFile).pipe(Effect.option);
    if (Option.isNone(raw)) return false;

    const decoded = yield* decodeLegacyBindingFile(raw.value).pipe(Effect.option);
    if (Option.isNone(decoded)) return false;

    return Object.hasOwn(decoded.value.projects, projectId);
  },
);
