import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  AuthEnvironmentMaintainScope,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLI_RELEASE_CHANNELS,
  cliArchivePlatformKey,
  cliReleaseChannelOf,
  readCliReleaseBaseUrl,
  type CliReleaseChannel,
  type CliArchivePlatformKey,
} from "@t3tools/shared/cliRelease";
import { readZxczEnv } from "@t3tools/shared/zxczEnv";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import { FetchHttpClient, HttpClient } from "effect/http";
import { RpcClient, RpcSerialization } from "effect/rpc";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ReleaseSelection from "../cloud/releaseSelection.ts";
import {
  ensurePinnedRuntimeInstalled,
  findPosixLauncher,
  generatedWindowsShimTarget,
  launcherOwnsVersionsDir,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  pinnedRuntimeVersionsDir,
  prunePinnedRuntimes,
  recordPinnedRuntimeLauncher,
  resolveLauncherPath,
  windowsShimTarget,
  writePosixLauncher,
} from "../cloud/pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
  PROBATION_CAPABILITY,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
} from "../cloud/serviceProtocol.ts";
import { runStagedServicePreflight } from "../cloud/servicePreflight.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  isProcessAlive,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { createUpdateProgress } from "./updateProgress.ts";
import * as CliService from "./service.ts";
import { clearServiceQuarantine, readServiceUpdateLedger } from "../serviceLauncher.ts";

export class CliUpdateError extends Schema.TaggedError<CliUpdateError>()("CliUpdateError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

const releaseSelectionError = (cause: { readonly reason: string }) =>
  new CliUpdateError({ reason: cause.reason, cause });

export const resolveNewestVersion = Effect.fn("CliUpdate.resolveNewestVersion")(
  (channel: CliReleaseChannel, platform?: CliArchivePlatformKey) =>
    ReleaseSelection.resolveNewestVersion(channel, platform).pipe(
      Effect.mapError(releaseSelectionError),
    ),
);

export const resolveMirrorVersion = Effect.fn("CliUpdate.resolveMirrorVersion")(
  (
    mirror: { readonly organization: string; readonly feedUrl: string },
    channel: CliReleaseChannel,
  ) =>
    ReleaseSelection.resolveMirrorVersion(mirror, channel).pipe(
      Effect.mapError(releaseSelectionError),
    ),
);

/**
 * Only a launcher that already points into this home's `runtime/versions` tree is touched; a
 * plain copy of the executable, or a launcher for some other install, is left alone. It is
 * recorded before it moves, so prune never meets a repointed launcher it does not know about.
 */
export const repointLauncher = Effect.fn("cli.update.repoint_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly baseDir: string;
  readonly targetEntryPath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return Option.none<string>();
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const ownsTarget = (candidate: string) => launcherOwnsVersionsDir(path, versionsDir, candidate);
  const remember = (launcher: string) =>
    recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher }).pipe(
      Effect.mapError(
        () => new CliUpdateError({ reason: `Could not record the zxcz launcher at ${launcher}.` }),
      ),
    );

  if (platform === "win32") {
    const shimPath = yield* findWindowsShim(input.launchedAs, versionsDir);
    if (shimPath === undefined) return Option.none<string>();
    const current = yield* fs.readFileString(shimPath).pipe(Effect.option);
    const quoted = Option.isSome(current) ? windowsShimTarget(current.value) : undefined;
    if (quoted === undefined || !ownsTarget(quoted)) return Option.none<string>();
    yield* remember(shimPath);
    yield* fs
      .writeFileString(shimPath, `@echo off\r\n"${input.targetEntryPath}" %*`)
      .pipe(
        Effect.mapError(
          () =>
            new CliUpdateError({ reason: `Could not rewrite the zxcz launcher at ${shimPath}.` }),
        ),
      );
    return Option.some(shimPath);
  }

  const launcher = yield* findPosixLauncher({ launchedAs: input.launchedAs, versionsDir });
  if (launcher === undefined) return Option.none<string>();
  yield* remember(launcher);
  yield* writePosixLauncher({
    launcher,
    executable: input.targetEntryPath,
    exclusive: false,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new CliUpdateError({
          reason: `Could not repoint the zxcz launcher at ${launcher}.`,
          cause,
        }),
    ),
  );
  return Option.some(launcher);
});

/** Windows executables see their own path, so locate the installer shim by matching its target. */
export const findWindowsShim = Effect.fn("cli.update.find_windows_shim")(function* (
  executablePath: string,
  versionsDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const installBinDir = readZxczEnv(environment, "INSTALL_BIN_DIR")?.trim();
  const candidates = [
    ...(installBinDir ? [installBinDir] : []),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(";"),
  ]
    .filter((entry) => entry.trim().length > 0)
    .flatMap((directory) =>
      (["zxcz.cmd", "t3.cmd"] as const).map((name) => ({
        shimPath: path.join(directory, name),
        parseTarget: windowsShimTarget,
      })),
    );
  if (versionsDir !== undefined) {
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const shimPath of recorded.split(/\r?\n/)) {
      const base = path.basename(shimPath).toLowerCase();
      if (path.isAbsolute(shimPath) && (base === "zxcz.cmd" || base === "t3.cmd")) {
        candidates.push({ shimPath, parseTarget: generatedWindowsShimTarget });
      }
    }
  }
  for (const { shimPath, parseTarget } of candidates) {
    const contents = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isNone(contents)) continue;
    const target = parseTarget(contents.value);
    if (
      target !== undefined &&
      path.resolve(target).toLowerCase() === path.resolve(executablePath).toLowerCase()
    ) {
      return shimPath;
    }
  }
  return undefined;
});

const updateFlags = {
  ...projectLocationFlags,
  channel: Flag.Literals("channel", CLI_RELEASE_CHANNELS).pipe(
    Flag.withDescription(
      "Release channel to follow. Defaults to the channel this zxcz CLI was published on.",
    ),
    Flag.optional,
  ),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow moving to an older version than the one running."),
    Flag.withDefault(false),
  ),
  clearQuarantine: Flag.String("clear-quarantine").pipe(
    Flag.withDescription("Clear one exact version from the service update quarantine."),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
};

const versionArgument = Argument.String("version").pipe(
  Argument.withDescription("Exact version to install, or quarantine to list blocked versions."),
  Argument.optional,
);

export const updateCommand = Command.make("update", {
  ...updateFlags,
  version: versionArgument,
}).pipe(
  Command.withDescription(
    "Download a newer zxcz CLI and switch this machine to it, including the background service when one is installed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const requestedVersion = Option.getOrUndefined(flags.version);
      const clearQuarantine = Option.getOrUndefined(flags.clearQuarantine);
      if (clearQuarantine !== undefined && requestedVersion !== undefined) {
        return yield* new CliUpdateError({
          reason: "--clear-quarantine takes the exact version without a positional argument.",
        });
      }
      if (clearQuarantine !== undefined || requestedVersion === "quarantine") {
        const config = yield* resolveCliAuthConfig(flags, logLevel, { prepareDirectories: false });
        return yield* manageUpdateQuarantine(config.baseDir, clearQuarantine).pipe(
          Effect.provide(ManagedPolicy.layer),
        );
      }
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      return yield* runUpdate({
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        channel: Option.getOrUndefined(flags.channel),
        requestedVersion,
        allowDowngrade: flags.allowDowngrade,
        assumeYes: flags.yes,
        requestGuardedHandoff: (origin, targetVersion) =>
          requestGuardedHandoff(origin, targetVersion).pipe(
            Effect.provide(EnvironmentAuth.layerRuntime),
            Effect.provideService(ServerConfig.ServerConfig, config),
            Effect.mapError((cause) =>
              cause._tag === "CliUpdateError"
                ? cause
                : new CliUpdateError({
                    reason: "Could not authorize the service update handoff.",
                    cause,
                  }),
            ),
          ),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            CliService.layer(config),
            ProcessRunner.layer,
            FetchHttpClient.layer,
            ManagedPolicy.layer,
          ),
        ),
      );
    }),
  ),
);

const requestGuardedHandoff = Effect.fn("CliUpdate.requestGuardedHandoff")(function* (
  origin: string,
  targetVersion: string,
) {
  return yield* Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* Effect.acquireRelease(
      auth.issueSession({
        scopes: [AuthEnvironmentMaintainScope],
        subject: "cli-update",
        ttl: Duration.minutes(2),
      }),
      ({ sessionId }) => auth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
    );
    const url = new URL("/ws", origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set(
      ORCHESTRATION_PROTOCOL_QUERY_PARAM,
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    const protocol = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(
        NodeSocket.layerWebSocket(url.href, {
          headers: { Authorization: `Bearer ${session.token}` },
        }),
      ),
    );
    const result = yield* RpcClient.make(WsRpcGroup).pipe(
      Effect.flatMap((client) => client[WS_METHODS.serverUpdateServer]({ targetVersion })),
      Effect.provide(protocol),
    );
    if (result.updateId === undefined) {
      return yield* new CliUpdateError({
        reason: "The launcher did not acknowledge a probation update ID.",
      });
    }
    return result.updateId;
  }).pipe(
    Effect.scoped,
    Effect.timeout("60 seconds"),
    Effect.mapError(
      (cause) =>
        new CliUpdateError({
          reason:
            cause._tag === "ServerSelfUpdateError"
              ? cause.reason
              : "Could not confirm the service update handoff. Inspect the service status before retrying.",
          cause,
        }),
    ),
  );
});

export const manageUpdateQuarantine = Effect.fn("CliUpdate.manageQuarantine")(function* (
  baseDir: string,
  version: string | undefined,
) {
  const path = yield* Path.Path;
  const statePath = path.join(baseDir, "runtime", SERVICE_STATE_FILE);
  if (version === undefined) {
    const state = yield* Effect.tryPromise({
      try: () => readServiceUpdateLedger(statePath),
      catch: (cause) =>
        new CliUpdateError({ reason: "Could not read the service update quarantine.", cause }),
    });
    const entries = Object.entries(state?.quarantine ?? {}).sort(([a], [b]) =>
      compareExactServiceVersions(a, b),
    );
    if (entries.length === 0) return yield* Console.log("No quarantined server versions.");
    for (const [target, entry] of entries) {
      yield* Console.log(
        `${target}  ${entry.reason}  ${DateTime.formatIso(DateTime.makeUnsafe(entry.lastFailedAt))}  ${entry.updateId}`,
      );
    }
    return;
  }
  if (!isExactServiceVersion(version)) {
    return yield* new CliUpdateError({ reason: `'${version}' is not an exact zxcz version.` });
  }
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const refusal = managedUpdateRefusal(policy.document, cliReleaseChannelOf(version));
  if (refusal !== undefined) return yield* new CliUpdateError({ reason: refusal });
  const removed = yield* Effect.tryPromise({
    try: () => clearServiceQuarantine(statePath, version),
    catch: (cause) =>
      new CliUpdateError({
        reason: "Could not clear quarantine. Resolve any pending server update and try again.",
        cause,
      }),
  });
  yield* Console.log(
    removed ? `Cleared quarantine for zxcz@${version}.` : `zxcz@${version} is not quarantined.`,
  );
});

const findForegroundServer = Effect.fn("cli.update.find_foreground_server")(function* (input: {
  readonly serverRuntimeStatePath: string;
  readonly serviceInstalled: boolean;
}) {
  const state = yield* readPersistedServerRuntimeState(input.serverRuntimeStatePath);
  if (Option.isNone(state) || state.value.serviceManaged || !isProcessAlive(state.value.pid)) {
    return undefined;
  }
  if (input.serviceInstalled && (yield* belongsToBootService(state.value.pid))) return undefined;
  return state.value;
});

const belongsToBootService = Effect.fn("cli.update.belongs_to_boot_service")(function* (
  pid: number,
) {
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (platform === "linux") {
    const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`).pipe(Effect.option);
    return Option.isSome(cgroup) && cgroup.value.includes(`/${BootService.BOOT_SERVICE_UNIT_FILE}`);
  }
  if (platform === "darwin") {
    const parent = yield* runner
      .run({
        command: "ps",
        args: ["-o", "ppid=", "-p", String(pid)],
        timeout: Duration.seconds(5),
      })
      .pipe(Effect.option);
    const ppid = Option.isSome(parent) && parent.value.code === 0 ? parent.value.stdout.trim() : "";
    if (!/^\d+$/.test(ppid)) return false;
    const command = yield* runner
      .run({ command: "ps", args: ["-o", "command=", "-p", ppid], timeout: Duration.seconds(5) })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );
    return /__service-launcher/.test(command);
  }
  return false;
});

export const runUpdate = Effect.fn("cli.update.run")(function* <R = never>(input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly channel: CliReleaseChannel | undefined;
  readonly requestedVersion: string | undefined;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
  readonly requestGuardedHandoff?: (
    origin: string,
    targetVersion: string,
  ) => Effect.Effect<string, CliUpdateError, R>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const httpClient = yield* HttpClient.HttpClient;
  const service = yield* BootService.BootService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const mirror = managedUpdateMirror(policy.document);

  const currentVersion = packageJson.version;
  const channel = input.channel ?? cliReleaseChannelOf(currentVersion);
  const refusal = managedUpdateRefusal(
    policy.document,
    input.requestedVersion === undefined ? channel : cliReleaseChannelOf(input.requestedVersion),
  );
  if (refusal !== undefined) {
    return yield* new CliUpdateError({ reason: refusal });
  }
  if (input.requestedVersion !== undefined && !isExactServiceVersion(input.requestedVersion)) {
    return yield* new CliUpdateError({
      reason: `'${input.requestedVersion}' is not an exact zxcz version.`,
    });
  }
  const progress = createUpdateProgress();
  progress.status("Checking for updates...");
  const targetVersion = yield* (
    input.requestedVersion !== undefined
      ? Effect.succeed(input.requestedVersion)
      : mirror === undefined
        ? resolveNewestVersion(channel, cliArchivePlatformKey(platform, arch))
        : resolveMirrorVersion(mirror, channel)
  ).pipe(Effect.ensuring(Effect.sync(progress.finish)));
  const targetChannel = cliReleaseChannelOf(targetVersion);
  const selection = yield* Effect.tryPromise({
    try: () => readServiceUpdateLedger(path.join(input.baseDir, "runtime", SERVICE_STATE_FILE)),
    catch: (cause) =>
      new CliUpdateError({ reason: "Could not read the service update ledger.", cause }),
  });
  if (selection?.update?.status === "pending") {
    return yield* new CliUpdateError({
      reason: "Resolve the pending server update before installing another version.",
    });
  }
  if (selection?.quarantine?.[targetVersion] !== undefined) {
    return yield* new CliUpdateError({
      reason: `zxcz@${targetVersion} is quarantined. Run zxcz update --clear-quarantine ${targetVersion} to retry it.`,
    });
  }

  const currentChannel = cliReleaseChannelOf(currentVersion);
  if (targetChannel === "preview" && currentChannel !== "preview") {
    yield* Console.log(
      [
        `zxcz@${targetVersion} is a preview build.`,
        "  Preview builds are cut by maintainers from unreleased branches to exercise the release",
        "  pipeline. They can be broken, receive no fixes, and are never offered as updates; you",
        `  will have to switch back to ${currentChannel} yourself with \`zxcz update --channel ${currentChannel} --allow-downgrade\`.`,
      ].join("\n"),
    );
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUpdateError({
        reason:
          "Refusing to install a preview build without confirmation. Run this from a terminal to confirm, or pass --channel preview from an interactive shell.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({ message: "Install the preview build anyway?", initial: false }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  const status = yield* service.status;
  // Service names are per user, so another home's unit belongs to a different install.
  const servesThisHome = status.installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const serviceInstalled = status.supported && status.installed && servesThisHome;
  const foreground = yield* findForegroundServer({
    serverRuntimeStatePath: input.serverRuntimeStatePath,
    serviceInstalled,
  });
  const serviceVersion = serviceInstalled ? status.installedVersion : undefined;
  const executableCurrent = targetVersion === currentVersion;
  const restartPending = status.problems?.includes("restart-pending") === true;
  const serviceCurrent =
    !serviceInstalled ||
    (serviceVersion === targetVersion &&
      (executableCurrent ? status.current : (status.problems ?? []).length === 0));
  const newestInstalled =
    serviceVersion !== undefined && compareExactServiceVersions(serviceVersion, currentVersion) > 0
      ? serviceVersion
      : currentVersion;

  if (executableCurrent && serviceCurrent) {
    yield* Console.log(
      serviceVersion !== undefined
        ? `zxcz and its background service are already on ${targetVersion} (${targetChannel}).`
        : `zxcz is already on ${targetVersion} (${targetChannel}).`,
    );
    return;
  }
  if (!input.allowDowngrade && compareExactServiceVersions(targetVersion, newestInstalled) < 0) {
    return yield* new CliUpdateError({
      reason: `zxcz@${targetVersion} is older than the installed ${newestInstalled}. Pass --allow-downgrade to install it anyway.`,
    });
  }

  const alreadyOnDisk = yield* fs
    .readFileString(pinnedRuntimePaths(path, input.baseDir, targetVersion, platform).sentinelPath)
    .pipe(
      Effect.map((sentinel) => sentinel.trim() === targetVersion),
      Effect.orElseSucceed(() => false),
    );

  progress.heading(
    executableCurrent && restartPending
      ? `The background service is still running the version before ${targetVersion} (${targetChannel}).`
      : executableCurrent
        ? `Updating the background service ${serviceVersion ?? "(unknown version)"} -> ${targetVersion} (${targetChannel}).`
        : alreadyOnDisk
          ? "Switching zxcz Code"
          : "Updating zxcz Code",
    executableCurrent
      ? ""
      : `${currentVersion} → ${targetVersion}${targetChannel === "stable" ? "" : ` (${targetChannel})`}`,
  );
  let restartService = false;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      "  A background service is installed for this zxcz Code home. Restarting it interrupts anything running in it: agent turns, terminals, remote clients.",
    );
    if (input.assumeYes) {
      restartService = true;
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      restartService = yield* Prompt.run(
        Prompt.Confirm({
          message: "Restart the background service once the download is verified?",
          initial: true,
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    } else {
      yield* Console.log(
        "  Not a terminal, so the service keeps running its current version. Rerun with --yes to restart it now, or run `zxcz service restart` later.",
      );
    }
  }

  let targetCapability: typeof PROBATION_CAPABILITY | undefined;
  const runtime = yield* ensurePinnedRuntimeInstalled({
    onProgress: progress.report,
    baseDir: input.baseDir,
    version: targetVersion,
    fs,
    path,
    runner,
    httpClient,
    platform,
    arch,
    releaseBaseUrl: mirror?.feedUrl ?? readCliReleaseBaseUrl(environment),
    requirePublishedRelease: mirror !== undefined,
    validate: Effect.fn("CliUpdate.preflightRuntime")(function* (runtime) {
      targetCapability = yield* runStagedServicePreflight({
        runner,
        runtime,
        targetVersion,
        databasePath: input.databasePath,
        // The target then runs under its own launcher, so only its database check matters. Older
        // builds may predate protocol 4; every stable release since 0.0.43 accepts 3.
        launcherProtocol:
          compareExactServiceVersions(targetVersion, currentVersion) < 0
            ? 3
            : SERVICE_LAUNCHER_PROTOCOL,
      }).pipe(
        Effect.catchTags({
          PinnedRuntimeInstallError: (error) =>
            Effect.fail(
              error.exitCode === undefined
                ? error
                : new PinnedRuntimePreflightBlockedError({
                    version: targetVersion,
                    reason: `zxcz@${targetVersion} could not confirm it supports this database (its check exited with code ${error.exitCode}), so zxcz did not switch to it.`,
                  }),
            ),
        }),
      );
    }),
  }).pipe(
    Effect.ensuring(Effect.sync(progress.finish)),
    Effect.catchTags({
      PinnedRuntimePreflightBlockedError: (error) =>
        Effect.fail(new CliUpdateError({ reason: error.reason })),
    }),
    Effect.catchIf(isUnpublishedRelease, () =>
      Effect.fail(
        new CliUpdateError({
          reason:
            mirror === undefined
              ? `No release archive was published for zxcz@${targetVersion}.`
              : `${mirror.organization}'s update mirror has no zxcz@${targetVersion} for this machine.`,
        }),
      ),
    ),
  );

  if (
    restartService &&
    targetCapability === PROBATION_CAPABILITY &&
    input.requestGuardedHandoff !== undefined
  ) {
    const running = yield* readLiveServerRuntimeState(input.serverRuntimeStatePath);
    if (
      Option.isSome(running) &&
      running.value.serviceUpdateProbation === true &&
      running.value.serverVersion !== undefined &&
      isExactServiceVersion(running.value.serverVersion) &&
      cliReleaseChannelOf(running.value.serverVersion) === targetChannel &&
      compareExactServiceVersions(targetVersion, running.value.serverVersion) > 0
    ) {
      const updateId = yield* input.requestGuardedHandoff(running.value.origin, targetVersion);
      yield* Console.log(
        `Accepted server update ${updateId} for zxcz@${targetVersion}. The launcher will activate it after probation.`,
      );
      return;
    }
  }

  // Use today's service manager for the target version. Inside the service it hands off to
  // the target CLI, so stopping this process cannot interrupt the switch.
  let servicePlan: BootService.BootServicePlan | undefined;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      restartService
        ? "Restarting the background service..."
        : "Updating the background service...",
    );
    servicePlan = yield* BootService.BootService.pipe(
      Effect.flatMap((target) =>
        target.install({
          allowDowngrade: input.allowDowngrade,
          start: restartService,
          ...(targetCapability === undefined ? {} : { stagedLauncherCapability: targetCapability }),
        }),
      ),
      Effect.provide(
        BootService.layer({
          baseDir: input.baseDir,
          logsDir: input.logsDir,
          databasePath: input.databasePath,
          cliVersion: targetVersion,
        }),
      ),
      Effect.mapError(
        (error) =>
          new CliUpdateError({
            reason: `zxcz@${targetVersion} is installed but the background service could not be ${restartService ? "updated" : "pointed at it"}: ${error.message}`,
          }),
      ),
    );
  }

  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const repointed = yield* repointLauncher({
    launchedAs,
    baseDir: input.baseDir,
    targetEntryPath: runtime.entryPath,
  });

  // A handed-off service install rewrites the unit later, while the old launcher may be stopped.
  if (servicePlan?.handedOff !== true) {
    // A stopped service's unit still names the launcher runtime it will start.
    const unit = yield* fs
      .readFile(status.unitPath)
      .pipe(Effect.map(decodeServiceUnit), Effect.option);
    yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [currentVersion, targetVersion],
      references: Option.toArray(Option.flatMapNullishOr(unit, BootService.bootServiceProgramOf)),
    });
  }

  progress.success(`Installed zxcz Code ${targetVersion}`);
  if (Option.isSome(repointed)) {
    yield* Console.log("  Run zxcz to get started.\n");
  } else {
    yield* Console.log(`  Run ${runtime.entryPath}\n`);
  }
  if (servicePlan?.handedOff === true) {
    yield* Console.log(
      `  Background service switching to ${targetVersion} outside this session, since this session runs inside it and disconnects when it restarts. Result: ${servicePlan.logPath}`,
    );
  } else if (servicePlan !== undefined && restartService) {
    yield* Console.log(`  Background service restarted on ${targetVersion}`);
  } else if (serviceInstalled && serviceCurrent) {
    yield* Console.log(`  Background service already on ${targetVersion}`);
  } else if (serviceInstalled) {
    // A pending restart means the service already points at serviceVersion but runs an older one.
    const running =
      serviceVersion === undefined
        ? "an unknown version"
        : restartPending
          ? `the version before ${serviceVersion}`
          : serviceVersion;
    yield* Console.log(
      `  Background service still running ${running}. Run \`zxcz service restart\` when you are ready to switch it to ${targetVersion}.`,
    );
  } else if (status.installed && !servesThisHome) {
    yield* Console.log(
      `  The background service serves ${status.installedBaseDir ?? "another zxcz Code home"} and was left unchanged.`,
    );
  }
  if (foreground !== undefined) {
    yield* Console.log(
      `  A server started by hand is still running at ${foreground.origin} (pid ${foreground.pid}). Stop it and start it again to pick up ${targetVersion}.`,
    );
  }
});
