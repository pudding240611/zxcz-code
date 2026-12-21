import type { ServerSelfUpdateOutcome } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readZxczEnv } from "@t3tools/shared/zxczEnv";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import {
  generatedWindowsShimTarget,
  launcherOwnsVersionsDir,
  pinnedRuntimePaths,
  readRecordedRuntimeLaunchers,
  pinnedRuntimeVersionsDir,
  readPosixLauncherTarget,
  resolvePinnedRuntimeEntryPath,
  writePosixLauncher,
} from "./pinnedRuntime.ts";
import {
  decodeServiceLauncherContext,
  decodeServiceLauncherParentMessage,
  SERVICE_LAUNCHER_CONTEXT_ENV,
  PROBATION_CAPABILITY,
  type ServiceLauncherChildMessage,
  type ServiceLauncherParentMessage,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";

export class ServiceLauncherClientError extends Schema.TaggedError<ServiceLauncherClientError>()(
  "ServiceLauncherClientError",
  {
    operation: Schema.Literals([
      "decode-context",
      "version-mismatch",
      "unmanaged",
      "send",
      "disconnect",
      "timeout",
      "readiness",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "decode-context":
        return "The service launcher supplied invalid startup context.";
      case "version-mismatch":
        return "The service launcher started a different t3 version.";
      case "unmanaged":
        return "This server is not managed by the launcher.";
      case "send":
        return "Could not send a request to the service launcher.";
      case "disconnect":
        return "The service launcher disconnected before acknowledging the request.";
      case "readiness":
        return "The server failed its startup usability probe.";
      case "timeout":
        return "The service launcher did not respond within 30 seconds.";
    }
  }
}

export class StartupHealthProbeError extends Schema.TaggedError<StartupHealthProbeError>()(
  "StartupHealthProbeError",
  {
    component: Schema.Literals([
      "services",
      "workflow",
      "database",
      "websocket",
      "environment",
      "static",
      "timeout",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Startup usability probe failed checking ${this.component}.`;
  }
}

export class ServiceLauncherRejectedError extends Schema.TaggedError<ServiceLauncherRejectedError>()(
  "ServiceLauncherRejectedError",
  {
    targetVersion: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

interface ServiceLauncherProcess {
  readonly connected: boolean;
  readonly send: (
    message: ServiceLauncherChildMessage,
    callback?: (error: Error | null) => void,
  ) => boolean;
  readonly on: (
    event: "message" | "disconnect",
    listener: (...args: ReadonlyArray<unknown>) => void,
  ) => void;
  readonly off: (
    event: "message" | "disconnect",
    listener: (...args: ReadonlyArray<unknown>) => void,
  ) => void;
}

export const ServiceLauncherHostProcess = Context.Reference<ServiceLauncherProcess>(
  "t3/cloud/serviceLauncherHostProcess",
  {
    defaultValue: () => ({
      get connected() {
        return process.connected && process.send !== undefined;
      },
      send: (message, callback) => {
        if (process.send === undefined) return false;
        return callback === undefined ? process.send(message) : process.send(message, callback);
      },
      on: (event, listener) => {
        process.on(event, listener);
      },
      off: (event, listener) => {
        process.off(event, listener);
      },
    }),
  },
);

export class ServiceLauncherClient extends Context.Service<
  ServiceLauncherClient,
  {
    readonly managed: boolean;
    /** The supervising launcher's protocol. A remote update never replaces the launcher,
        so it can be older than this runtime's own. */
    readonly protocol: SupportedLauncherProtocol | undefined;
    readonly supportsProbation?: boolean;
    readonly probationStatus?: Effect.Effect<
      { readonly updateId: string; readonly deadlineAt?: number } | undefined
    >;
    readonly requestUpdate: (input: {
      readonly targetVersion: string;
      readonly dbPath: string;
      readonly capability?: typeof PROBATION_CAPABILITY;
      readonly automatic?: true;
    }) => Effect.Effect<string, ServiceLauncherClientError | ServiceLauncherRejectedError>;
    /** Owned `t3` launchers move to the new runtime only when this start commits the trial. */
    readonly prepareTrial: (input: {
      readonly baseDir: string;
      readonly probe?: Effect.Effect<void, StartupHealthProbeError>;
    }) => Effect.Effect<ServerSelfUpdateOutcome | undefined, ServiceLauncherClientError>;
  }
>()("t3/cloud/serviceLauncherClient") {}

const resolveStartup = Effect.fn("cloud.service_launcher_client.resolve_startup")(
  function* (options?: { readonly currentVersion?: string }) {
    const host = yield* ServiceLauncherHostProcess;
    const environment = yield* HostProcess.Environment;
    const currentVersion = options?.currentVersion ?? packageJson.version;
    // IPC channels are not inherited; without one, launcher context belongs to an ancestor.
    const rawContext = host.connected ? environment[SERVICE_LAUNCHER_CONTEXT_ENV] : undefined;
    const context = rawContext === undefined ? undefined : decodeServiceLauncherContext(rawContext);

    if (rawContext !== undefined && context === undefined) {
      return yield* new ServiceLauncherClientError({ operation: "decode-context" });
    }
    if (context !== undefined && context.childVersion !== currentVersion) {
      return yield* new ServiceLauncherClientError({ operation: "version-mismatch" });
    }

    const managed = context !== undefined;

    return { host, context, managed };
  },
);

export const resolveServiceLauncherMode = Effect.fn("cloud.service_launcher_client.resolve_mode")(
  function* () {
    const { managed } = yield* resolveStartup();
    return { managed };
  },
);

export const repointLaunchers = Effect.fn("cloud.service_launcher_client.repoint_launchers")(
  function* (input: { readonly baseDir: string; readonly targetVersion: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
    const targetPaths = pinnedRuntimePaths(path, input.baseDir, input.targetVersion, platform);
    const targetEntry =
      (yield* resolvePinnedRuntimeEntryPath(fs, path, targetPaths.versionDir, platform).pipe(
        Effect.orElseSucceed(() => undefined),
      )) ?? targetPaths.entryPath;
    const target = { ...targetPaths, entryPath: targetEntry };
    const recorded = yield* readRecordedRuntimeLaunchers(input.baseDir);
    const installBinDir =
      readZxczEnv(environment, "INSTALL_BIN_DIR")?.trim() ||
      (environment["HOME"] ? path.join(environment["HOME"], ".local", "bin") : undefined);
    if (platform === "win32") {
      const directories = (environment["PATH"] ?? environment["Path"] ?? "").split(";");
      if (installBinDir !== undefined) directories.unshift(installBinDir);
      const candidates = new Set([
        ...recorded,
        ...directories
          .filter(path.isAbsolute)
          .flatMap((directory) => [
            path.join(directory, "zxcz.cmd"),
            path.join(directory, "t3.cmd"),
          ]),
      ]);
      for (const launcher of candidates) {
        const base = path.basename(launcher).toLowerCase();
        if (!path.isAbsolute(launcher) || (base !== "zxcz.cmd" && base !== "t3.cmd")) continue;
        const contents = yield* fs.readFileString(launcher).pipe(Effect.option);
        const current = Option.isSome(contents)
          ? generatedWindowsShimTarget(contents.value)
          : undefined;
        if (current === undefined || !launcherOwnsVersionsDir(path, versionsDir, current)) continue;
        yield* fs.writeFileString(launcher, `@echo off\r\n"${target.entryPath}" %*`).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not move the zxcz command to the updated version", {
              launcher,
              cause,
            }),
          ),
          Effect.ignore,
        );
      }
      return;
    }
    if (platform !== "linux" && platform !== "darwin") return;
    const candidates = new Set(
      recorded.filter((launcher) => {
        const base = path.basename(launcher);
        return path.isAbsolute(launcher) && (base === "zxcz" || base === "t3");
      }),
    );
    if (installBinDir !== undefined) {
      candidates.add(path.join(installBinDir, "zxcz"));
      candidates.add(path.join(installBinDir, "t3"));
    }
    const searchPath = environment["PATH"] ?? "";
    const cwd = yield* HostProcess.WorkingDirectory;
    for (const commandName of ["zxcz", "t3"] as const) {
      for (const directory of searchPath.split(":")) {
        // Like the shell, an empty entry of a nonempty PATH is the working directory.
        if (directory.length === 0 && searchPath.length === 0) continue;
        const candidate = path.join(directory || cwd, commandName);
        if (directory.length === 0) {
          // The shell passes over a working-directory entry it cannot run and keeps searching.
          const info = yield* fs.stat(candidate).pipe(Effect.option);
          if (
            Option.isNone(info) ||
            info.value.type !== "File" ||
            (info.value.mode & 0o111) === 0
          ) {
            continue;
          }
          candidates.add(candidate);
          break;
        }
        if (
          yield* fs.exists(candidate).pipe(
            Effect.catch((cause) =>
              Effect.logWarning(`Could not check the ${commandName} command on PATH`, {
                launchedAs: candidate,
                cause,
              }).pipe(Effect.as(false)),
            ),
          )
        ) {
          candidates.add(candidate);
          break;
        }
      }
    }
    for (const launchedAs of candidates) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const linkTarget = yield* fs.readLink(launchedAs).pipe(
            Effect.asSome,
            Effect.catchIf(
              (error) =>
                error.reason._tag === "NotFound" ||
                (error.reason.cause as NodeJS.ErrnoException | undefined)?.code === "EINVAL",
              () => Effect.succeedNone,
            ),
          );
          // A legacy symlink, or the script install.sh and `t3 update` write.
          const current = Option.isSome(linkTarget)
            ? path.resolve(path.dirname(launchedAs), linkTarget.value)
            : yield* readPosixLauncherTarget(launchedAs);
          if (current === undefined) return;
          const relative = path.relative(versionsDir, current);
          if (
            relative.length === 0 ||
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
          )
            return;
          yield* writePosixLauncher({
            launcher: launchedAs,
            executable: target.entryPath,
            exclusive: false,
          });
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not move the t3 command to the updated version", {
                launchedAs,
                cause,
              }),
        ),
      );
    }
  },
);

/** Completes on an IPC stop request or when the process supervising this server disappears. */
export const awaitServiceLauncherStop = Effect.fn("cloud.service_launcher_client.await_stop")(
  function* (options?: { readonly currentVersion?: string }) {
    const startup = yield* resolveStartup(options).pipe(Effect.option);
    if (Option.isNone(startup) || !startup.value.managed) return yield* Effect.never;
    const { host } = startup.value;
    return yield* Effect.callback<void>((resume) => {
      const onMessage = (...args: ReadonlyArray<unknown>) => {
        if (decodeServiceLauncherParentMessage(args[0])?.type === "stop") resume(Effect.void);
      };
      const onDisconnect = () => resume(Effect.void);
      host.on("message", onMessage);
      host.on("disconnect", onDisconnect);
      if (!host.connected) onDisconnect();
      return Effect.sync(() => {
        host.off("message", onMessage);
        host.off("disconnect", onDisconnect);
      });
    });
  },
);

export const make = Effect.fn("cloud.service_launcher_client.make")(function* (options?: {
  readonly currentVersion?: string;
}) {
  const { host, context, managed } = yield* resolveStartup(options);
  // prepareTrial runs later, outside whatever context built the client.
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The launcher that commits a remote update is the old one; its reload after commit
  // keeps oomd's watch only if the policy is mirrored before it.
  const keepOomdWatch =
    platform === "linux"
      ? spawner
          .exitCode(
            ChildProcess.make("/bin/sh", ["-c", RESTORE_OOMD_WATCH_SCRIPT], {
              env: environment,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(Effect.timeout("30 seconds"), Effect.ignore)
      : Effect.void;

  const exchange = (
    message: ServiceLauncherChildMessage,
    accept: (reply: ServiceLauncherParentMessage) => boolean,
  ) =>
    Effect.callback<ServiceLauncherParentMessage, ServiceLauncherClientError>((resume) => {
      if (!managed) {
        resume(Effect.fail(new ServiceLauncherClientError({ operation: "unmanaged" })));
        return;
      }

      let settled = false;
      const cleanup = () => {
        host.off("message", onMessage);
        host.off("disconnect", onDisconnect);
      };
      const settle = (
        effect: Effect.Effect<ServiceLauncherParentMessage, ServiceLauncherClientError>,
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        resume(effect);
      };
      const onMessage = (...args: ReadonlyArray<unknown>) => {
        const reply = decodeServiceLauncherParentMessage(args[0]);
        if (reply !== undefined && accept(reply)) settle(Effect.succeed(reply));
      };
      const onDisconnect = () =>
        settle(Effect.fail(new ServiceLauncherClientError({ operation: "disconnect" })));

      host.on("message", onMessage);
      host.on("disconnect", onDisconnect);
      try {
        host.send(message, (error) => {
          if (error !== null) {
            settle(
              Effect.fail(new ServiceLauncherClientError({ operation: "send", cause: error })),
            );
          }
        });
      } catch (cause) {
        settle(Effect.fail(new ServiceLauncherClientError({ operation: "send", cause })));
      }

      return Effect.sync(cleanup);
    }).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(new ServiceLauncherClientError({ operation: "timeout" })),
      }),
    );

  const requestUpdate: ServiceLauncherClient["Service"]["requestUpdate"] = Effect.fn(
    "ServiceLauncherClient.requestUpdate",
  )(function (input) {
    return exchange(
      { type: "request-update", ...input },
      (reply) => reply.type === "update-accepted" || reply.type === "update-rejected",
    ).pipe(
      Effect.flatMap((reply) =>
        reply.type === "update-accepted"
          ? Effect.succeed(reply.updateId)
          : reply.type === "update-rejected"
            ? Effect.fail(
                new ServiceLauncherRejectedError({
                  targetVersion: input.targetVersion,
                  reason: reply.reason,
                }),
              )
            : Effect.die("service launcher returned an impossible update response"),
      ),
    );
  });

  const pending = context?.update?.status === "pending" ? context.update : undefined;
  const outcome =
    context?.update === undefined || context.update.status === "pending"
      ? undefined
      : context.update;
  let deadlineAt = context?.deadlineAt;
  let stabilized = false;
  const generation = context?.generation;
  const probationStatus =
    pending === undefined || generation === undefined
      ? undefined
      : Effect.sync(() =>
          stabilized
            ? undefined
            : {
                updateId: pending.id,
                ...(deadlineAt === undefined ? {} : { deadlineAt }),
              },
        );

  const prepareProbation = Effect.fn("ServiceLauncherClient.prepareProbation")(function* (
    updateId: string,
    generation: number,
    probe: Effect.Effect<void, StartupHealthProbeError>,
  ) {
    const send = Effect.fn("ServiceLauncherClient.sendProbationMessage")(
      (message: ServiceLauncherChildMessage) =>
        Effect.callback<void, ServiceLauncherClientError>((resume) => {
          try {
            host.send(message, (error) =>
              resume(
                error === null
                  ? Effect.void
                  : Effect.fail(
                      new ServiceLauncherClientError({ operation: "send", cause: error }),
                    ),
              ),
            );
          } catch (cause) {
            resume(Effect.fail(new ServiceLauncherClientError({ operation: "send", cause })));
          }
        }),
    );

    const checkUsability = probe.pipe(
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.fail(new StartupHealthProbeError({ component: "timeout" })),
      }),
      Effect.tapError(({ component }) =>
        Effect.logWarning("Service update usability probe failed.", { component, generation }),
      ),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const messages = yield* Queue.sliding<ServiceLauncherParentMessage | "disconnect">(8);
    const onMessage = (...args: ReadonlyArray<unknown>) => {
      const message = decodeServiceLauncherParentMessage(args[0]);
      if (
        message === undefined ||
        !("generation" in message) ||
        message.updateId !== updateId ||
        message.generation !== generation
      )
        return;
      Queue.offerUnsafe(messages, message);
    };
    const onDisconnect = () => {
      Queue.offerUnsafe(messages, "disconnect");
    };
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        host.on("message", onMessage);
        host.on("disconnect", onDisconnect);
      }),
      () =>
        Effect.gen(function* () {
          if (!(yield* checkUsability)) {
            yield* send({ type: "readiness-failed", updateId, generation });
            return yield* new ServiceLauncherClientError({ operation: "readiness" });
          }
          yield* send({ type: "prepared", updateId, generation });
          while (true) {
            const message = yield* Queue.take(messages);
            if (message === "disconnect")
              return yield* new ServiceLauncherClientError({ operation: "disconnect" });
            if (message.type === "selected") deadlineAt = message.deadlineAt;
            if (message.type === "stabilized") {
              stabilized = true;
              return;
            }
            if (message.type === "health-probe") {
              const healthy = yield* checkUsability;
              yield* send({
                type: "health-result",
                updateId,
                generation,
                probeId: message.probeId,
                healthy,
              });
            }
          }
        }),
      () =>
        Effect.sync(() => {
          host.off("message", onMessage);
          host.off("disconnect", onDisconnect);
        }),
    );
  });

  const reconcileLaunchers = Effect.fn("ServiceLauncherClient.reconcileLaunchers")(function* (
    baseDir: string,
    targetVersion: string,
    updateId?: string,
  ) {
    yield* repointLaunchers({ baseDir, targetVersion }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Environment, environment),
      Effect.provideService(HostProcess.Platform, platform),
    );
    if (updateId !== undefined) {
      yield* Effect.sync(() => {
        if (!host.connected) return;
        try {
          host.send({ type: "launchers-reconciled", updateId }, () => undefined);
        } catch {}
      });
    }
  });

  const prepareTrial: ServiceLauncherClient["Service"]["prepareTrial"] = Effect.fn(
    "ServiceLauncherClient.prepareTrial",
  )(function* (input) {
    if (pending === undefined) {
      if (outcome?.status === "committed" && context?.reconcileLaunchers === true) {
        yield* reconcileLaunchers(input.baseDir, outcome.targetVersion, outcome.id);
      }
      return outcome;
    }
    yield* keepOomdWatch;
    if (generation !== undefined) {
      yield* prepareProbation(
        pending.id,
        generation,
        input.probe ?? Effect.die("Missing probation probe."),
      );
    } else {
      yield* exchange(
        { type: "prepared", updateId: pending.id },
        (reply) => reply.type === "committed" && reply.updateId === pending.id,
      );
    }
    yield* reconcileLaunchers(
      input.baseDir,
      pending.targetVersion,
      generation === undefined ? undefined : pending.id,
    );
    return {
      id: pending.id,
      fromVersion: pending.fromVersion,
      targetVersion: pending.targetVersion,
      status: "committed" as const,
    };
  });

  return ServiceLauncherClient.of({
    managed,
    protocol: context?.protocol,
    supportsProbation: context?.capability === PROBATION_CAPABILITY,
    ...(probationStatus === undefined ? {} : { probationStatus }),
    requestUpdate,
    prepareTrial,
  });
});

export const layer = Layer.effect(ServiceLauncherClient, make());
