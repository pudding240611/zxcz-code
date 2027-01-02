import { ClaudeSettings, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";

import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  createClaudeAdapterV2,
  resolveClaudeModeAvailability,
  type ClaudeAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import { claudeUsageReader } from "./claudeUsage.ts";
import { makeClaudeScopedLimitNames, recordClaudeUsageResponse } from "../claudeUsageLimits.ts";
import * as ClaudeResetCredits from "../claudeResetCredits.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import { isProviderAuthExpiredError } from "../providerAuthExpiry.ts";
import {
  checkClaudeProviderStatus,
  makePendingClaudeProvider,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
  type ClaudeCapabilitiesProbe,
} from "../ClaudeProvider.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  resolveClaudeModelCatalog,
  scopeClaudeUpgradeMessageToChannel,
} from "../ClaudeModelCatalog.ts";
import {
  makeClaudeCodeModelRoutes,
  resolveClaudeModelSettingsKey,
} from "../ClaudeCodeModelRoutes.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
} from "./ClaudeHome.ts";
import { sharedClaudeLaunchGate } from "./ClaudeLaunchGate.ts";
import { cleanupClaudeSharedConfig, syncClaudeSharedConfig } from "./OwnedLink.ts";
import { customClaudeApiEndpointHost, resolveClaudeHomePath } from "./ClaudeSkills.ts";
import { makeClaudeCliAuth } from "../ClaudeCliAuth.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const syncedConfigDirByInstanceId = new Map<string, string>();
const activeConfigDirectories = new Map<string, number>();
const configDirectoryGate = Semaphore.makeUnsafe(1);

const pendingConfigCleanup = new Set<string>();

function retainConfigDirectory(directory: string) {
  activeConfigDirectories.set(directory, (activeConfigDirectories.get(directory) ?? 0) + 1);
}

const cleanupUnusedConfig = Effect.fn("ClaudeDriver.cleanupUnusedConfig")(function* (
  directory: string,
) {
  if (!activeConfigDirectories.has(directory) && pendingConfigCleanup.delete(directory)) {
    yield* cleanupClaudeSharedConfig(directory).pipe(Effect.ignoreCause({ log: true }));
  }
});

const releaseConfigDirectory = (directory: string) =>
  configDirectoryGate.withPermit(
    Effect.gen(function* () {
      const count = activeConfigDirectories.get(directory);
      if (count === 1) {
        activeConfigDirectories.delete(directory);
        yield* cleanupUnusedConfig(directory);
      } else if (count !== undefined) {
        activeConfigDirectories.set(directory, count - 1);
      }
    }),
  );

const DRIVER_KIND = ProviderDriverKind.make("claudeAgent");
const CAPABILITIES_PROBE_TTL = Duration.minutes(5);

const withoutUsage = (capabilities: ClaudeCapabilitiesProbe): ClaudeCapabilitiesProbe => {
  const result = { ...capabilities };
  delete result.usage;
  return result;
};

export type ClaudeDriverEnv =
  | ClaudeAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig;

export const ClaudeDriver: ProviderDriver<ClaudeSettings, ClaudeDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Claude",
    supportsMultipleInstances: true,
  },
  configSchema: ClaudeSettings,
  defaultConfig: (): ClaudeSettings => decodeClaudeSettings({}),
  usage: claudeUsageReader,
  create: Effect.fn("ClaudeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    quotaAllowed = Effect.succeed(true),
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    // The server cwd is $HOME in packaged desktop builds, and `claude`
    // wrappers that scope themselves to their cwd refuse to run there.
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const catalogService = yield* ModelCatalog.ModelCatalog;
    const modelCatalog = catalogService
      .current(DRIVER_KIND)
      .pipe(Effect.map(resolveClaudeModelCatalog));
    const hostEnvironment = yield* HostProcess.Environment;
    const processEnv = yield* mergeClaudeProcessEnvironment(config, environment, hostEnvironment);
    const fallbackContinuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, homeDirectory),
    } satisfies ClaudeSettings;
    const resolveMaintenance = yield* makeClaudeMaintenanceResolution({
      binaryPath: effectiveConfig.binaryPath,
      env: processEnv,
      npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const continuationGroupKey = yield* makeClaudeContinuationGroupKey(effectiveConfig, processEnv);
    const configDir = yield* resolveClaudeHomePath(effectiveConfig, processEnv);
    const accountConfigPath = yield* ClaudeResetCredits.claudeAccountConfigPath(
      effectiveConfig.homePath.trim() || processEnv.CLAUDE_CONFIG_DIR?.trim()
        ? configDir
        : undefined,
    );
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey,
    });
    const envDisabledAuthReason = processEnv.ANTHROPIC_API_KEY?.trim()
      ? "Using ANTHROPIC_API_KEY in this instance's environment. Remove it to use Claude CLI sign-in."
      : processEnv.ANTHROPIC_AUTH_TOKEN?.trim()
        ? "Using ANTHROPIC_AUTH_TOKEN in this instance's environment. Remove it to use Claude CLI sign-in."
        : processEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim()
          ? "Using CLAUDE_CODE_OAUTH_TOKEN in this instance's environment. Remove it to use Claude CLI sign-in."
          : customClaudeApiEndpointHost(processEnv.ANTHROPIC_BASE_URL) !== undefined
            ? "Using a custom ANTHROPIC_BASE_URL in this instance's environment. Remove it to use Claude CLI sign-in."
            : undefined;
    const isExternalCloudAuth = (type: string | undefined) =>
      type === "bedrock" || type === "vertex" || type === "foundry";
    const stampSnapshot = (draft: Parameters<typeof stampIdentity>[0]): ServerProvider => {
      const stamped = stampIdentity(draft);
      const canAuthenticate =
        envDisabledAuthReason === undefined &&
        stamped.auth.endpoint === undefined &&
        !isExternalCloudAuth(stamped.auth.type);
      return {
        ...stamped,
        setup: { canAuthenticate, canInstall: false },
        ...(stamped.auth.status === "authenticated" && canAuthenticate
          ? { auth: { ...stamped.auth, canLogout: true } }
          : {}),
      };
    };

    const scopedLimitNames = yield* makeClaudeScopedLimitNames;
    // The SDK's user source is the host's home, not a custom one; same rule as the adapter.
    const customHome =
      effectiveConfig.homePath.trim().length > 0 ||
      configDir !== (yield* resolveClaudeHomePath({ homePath: "" }, hostEnvironment));
    const defaultHostClaudeDir = path.join(homeDirectory, ".claude");
    const physicalConfigDir = yield* Effect.acquireRelease(
      configDirectoryGate.withPermit(
        Effect.gen(function* () {
          if (customHome) {
            yield* syncClaudeSharedConfig({
              sourceDir: defaultHostClaudeDir,
              targetDir: configDir,
            }).pipe(Effect.ignoreCause({ log: true }));
          }
          const physicalDir = yield* fileSystem
            .realPath(configDir)
            .pipe(Effect.orElseSucceed(() => configDir));
          const physicalDefaultDir = yield* fileSystem
            .realPath(defaultHostClaudeDir)
            .pipe(Effect.orElseSucceed(() => defaultHostClaudeDir));
          const previous = syncedConfigDirByInstanceId.get(instanceId);
          if (previous !== undefined && previous !== physicalDir) {
            pendingConfigCleanup.add(previous);
            yield* cleanupUnusedConfig(previous);
          }
          if (customHome && physicalDir !== physicalDefaultDir) {
            syncedConfigDirByInstanceId.set(instanceId, physicalDir);
            pendingConfigCleanup.delete(physicalDir);
          } else {
            syncedConfigDirByInstanceId.delete(instanceId);
          }
          retainConfigDirectory(physicalDir);
          return physicalDir;
        }),
      ),
      releaseConfigDirectory,
    );
    const launchGate = sharedClaudeLaunchGate;
    // Only a successful probe records routes, so a failed one never sends turns back to slugs
    // the backend rejects.
    const modelRoutes = yield* makeClaudeCodeModelRoutes(
      (cwd) =>
        resolveClaudeModelSettingsKey(
          customHome ? ["project", "local"] : ["user", "project", "local"],
          cwd,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      stateDir,
    );
    // Retain reports until the registry subscribes; end its listener on teardown.
    const workspaceRescans = yield* Queue.unbounded<string, Cause.Done>();
    yield* Effect.addFinalizer(() => Queue.end(workspaceRescans));
    const adapter = yield* createClaudeAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      },
      {
        launchGate,
        scopedLimitNames,
        onUsageLimits: (update) => snapshot.applyUsageLimits(update),
        onSessionInit: (cwd) => Queue.offer(workspaceRescans, cwd).pipe(Effect.asVoid),
        modelCatalog,
        routeModelCatalog: modelRoutes.route,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Claude orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeClaudeTextGeneration(
      effectiveConfig,
      processEnv,
      modelCatalog,
      modelRoutes.route,
    );

    // Per-instance capabilities cache: keyed on binary + resolved HOME so
    // account-specific probes never share auth metadata across instances.
    // A transient miss may reuse the last account once, but its usage windows keep their age.
    const lastGoodCapabilities = yield* Ref.make<ClaudeCapabilitiesProbe | undefined>(undefined);
    const readQuotaOrganization = Effect.gen(function* () {
      if (!(yield* quotaAllowed)) return undefined;
      return yield* ClaudeResetCredits.readClaudeOrganizationId(accountConfigPath);
    });
    const capabilitiesProbeCache = yield* Cache.makeWith(
      () =>
        probeClaudeCapabilities(
          effectiveConfig,
          processEnv,
          stateDir,
          true,
          quotaAllowed,
          launchGate,
        ).pipe(
          Effect.flatMap((capabilities) =>
            (capabilities.usage === undefined ? Effect.undefined : readQuotaOrganization).pipe(
              Effect.map((workspaceId) => ({
                _tag: "fresh" as const,
                capabilities:
                  workspaceId === undefined ? capabilities : { ...capabilities, workspaceId },
              })),
            ),
          ),
          Effect.tap(({ capabilities }) =>
            Ref.set(lastGoodCapabilities, capabilities).pipe(
              Effect.andThen(modelRoutes.record(capabilities.models ?? [])),
            ),
          ),
          Effect.ensuring(modelRoutes.settle),
          Effect.catch((error) =>
            Ref.getAndSet(lastGoodCapabilities, undefined).pipe(
              Effect.flatMap((capabilities) =>
                capabilities === undefined
                  ? Effect.fail(error)
                  : readQuotaOrganization.pipe(
                      Effect.flatMap((workspaceId) =>
                        workspaceId === capabilities.workspaceId
                          ? Effect.succeed({
                              _tag: "fallback" as const,
                              capabilities: withoutUsage(capabilities),
                            })
                          : Effect.fail(error),
                      ),
                    ),
              ),
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      {
        capacity: 1,
        timeToLive: (exit) =>
          // Only fresh usage earns the TTL; failures, fallbacks and usage-less probes retry.
          Exit.isSuccess(exit) &&
          exit.value._tag === "fresh" &&
          exit.value.capabilities.usage !== undefined
            ? CAPABILITIES_PROBE_TTL
            : Duration.zero,
      },
    );
    const capabilitiesCacheKey = yield* makeClaudeCapabilitiesCacheKey(
      effectiveConfig,
      stateDir,
      processEnv,
    );
    const resolveCapabilities = Cache.get(capabilitiesProbeCache, capabilitiesCacheKey).pipe(
      Effect.map((result) => result.capabilities),
    );

    const checkProvider = catalogService.refreshInBackground.pipe(
      Effect.andThen(
        modelCatalog.pipe(
          Effect.flatMap((catalog) =>
            checkClaudeProviderStatus(
              effectiveConfig,
              () => resolveCapabilities,
              processEnv,
              stateDir,
              catalog,
              scopedLimitNames,
              (version) =>
                Effect.gen(function* () {
                  if (!(yield* quotaAllowed)) return undefined;
                  return yield* ClaudeResetCredits.readClaudeResetCredits(configDir, version).pipe(
                    Effect.provideService(HttpClient.HttpClient, httpClient),
                    Effect.provideService(FileSystem.FileSystem, fileSystem),
                    Effect.provideService(Path.Path, path),
                  );
                }),
            ),
          ),
          Effect.tap((provider) =>
            provider.auth.status === "unauthenticated"
              ? Cache.invalidateAll(capabilitiesProbeCache)
              : Effect.void,
          ),
          Effect.map(stampSnapshot),
        ),
      ),
      // Disabled checks never reach the probe; failed version checks and interruption stop it early.
      Effect.ensuring(modelRoutes.settle),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    let readCurrentSnapshot: Effect.Effect<ServerProvider | undefined> = Effect.undefined;
    const checkUsageLimits = Effect.gen(function* () {
      if (!effectiveConfig.enabled || !(yield* quotaAllowed)) return undefined;
      const current = yield* readCurrentSnapshot;
      if (current?.auth.endpoint !== undefined) return undefined;
      const version = current?.version ?? undefined;
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const probed = yield* probeClaudeCapabilities(
        effectiveConfig,
        processEnv,
        stateDir,
        "usageOnly",
        quotaAllowed,
        launchGate,
      ).pipe(Effect.result);
      if (!(yield* quotaAllowed)) return undefined;
      if (probed._tag === "Failure") {
        const usageLimits = makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
        return isProviderAuthExpiredError(probed.failure)
          ? {
              usageLimits,
              authExpired: {
                message:
                  "Claude authentication expired or was revoked. Re-authenticate to refresh credentials.",
              },
            }
          : usageLimits;
      }
      const capabilities = probed.success;
      const usesSavedOAuth =
        Boolean(capabilities.subscriptionType) &&
        !capabilities.apiKeySource &&
        !processEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim();
      const workspaceId = usesSavedOAuth ? yield* readQuotaOrganization : undefined;
      const auth =
        capabilities.email || workspaceId
          ? {
              ...(capabilities.email ? { email: capabilities.email } : {}),
              ...(workspaceId ? { workspaceId } : {}),
            }
          : undefined;
      const switchedAccount =
        (capabilities.email !== undefined &&
          current?.auth.email !== undefined &&
          capabilities.email.toLowerCase() !== current.auth.email.toLowerCase()) ||
        (workspaceId !== undefined &&
          current?.auth.workspaceId !== undefined &&
          workspaceId !== current.auth.workspaceId);
      if (switchedAccount) {
        yield* Ref.set(lastGoodCapabilities, undefined);
        yield* Cache.invalidateAll(capabilitiesProbeCache);
      }
      if (!capabilities.usage) {
        return {
          usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
          ...(auth ? { auth } : {}),
          ...(capabilities.usageAuthExpired
            ? {
                authExpired: {
                  message:
                    "Claude authentication expired or was revoked. Re-authenticate to refresh credentials.",
                },
              }
            : {}),
        };
      }
      const usageLimits = yield* recordClaudeUsageResponse(scopedLimitNames, {
        response: capabilities.usage,
        checkedAt: capabilities.usageCheckedAt ?? checkedAt,
      });
      const resetCredits =
        usesSavedOAuth && !usageLimits.unavailable && version && (yield* quotaAllowed)
          ? yield* ClaudeResetCredits.readClaudeResetCredits(configDir, version)
          : undefined;
      return {
        usageLimits: resetCredits ? { ...usageLimits, resetCredits } : usageLimits,
        ...(auth ? { auth } : {}),
      };
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<ClaudeSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        modelCatalog.pipe(
          Effect.flatMap((catalog) => makePendingClaudeProvider(settings.provider, catalog)),
          Effect.map(stampSnapshot),
        ),
      checkProvider,
      checkUsageLimits,
      quotaAllowed,
      invalidateUsageCache: Cache.invalidateAll(capabilitiesProbeCache),
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.flatMap((enrichedSnapshot) =>
            modelCatalog.pipe(
              Effect.map((catalog) =>
                scopeClaudeUpgradeMessageToChannel(catalog, enrichedSnapshot),
              ),
            ),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Claude snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    readCurrentSnapshot = snapshot.getSnapshot;

    // Same rules as Codex: serialised on the config directory that holds the
    // login, one request id kept until Claude answers (a cooldown or rate
    // limit is an answer), then a re-probe.
    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = Effect.fn(
      "ClaudeDriver.consumeResetCredit",
    )(
      function* (creditId) {
        if (!(yield* quotaAllowed)) return "noCredit" as const;
        return yield* resetCreditCoordinator.redeem(
          configDir,
          (requestId) =>
            Effect.gen(function* () {
              if (!(yield* quotaAllowed)) return "noCredit" as const;
              const current = yield* snapshot.getSnapshot;
              const credits = current.usageLimits?.resetCredits;
              const grantId =
                creditId === undefined
                  ? credits?.nextCreditId
                  : credits?.options?.some((option) => option.creditId === creditId)
                    ? creditId
                    : undefined;
              if (!grantId || !current.version) return "noCredit" as const;
              return yield* ClaudeResetCredits.consumeClaudeResetCredit({
                configDir,
                accountConfigPath,
                version: current.version,
                grantId,
                requestId,
              });
            }),
          ClaudeResetCredits.isSettledClaudeResetCreditFailure,
        );
      },
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail:
              cause._tag === "ClaudeResetCreditError"
                ? cause.message
                : "Claude could not redeem the reset.",
            cause,
          }),
      ),
      Effect.tap((outcome) =>
        ResetCreditCoordinator.refreshAfterRedemption({
          outcome,
          getSnapshot: snapshot.getSnapshot,
          refresh: Cache.invalidateAll(capabilitiesProbeCache).pipe(
            Effect.andThen(snapshot.refresh),
          ),
        }).pipe(
          Effect.filterOrFail(
            (confirmed) => confirmed,
            () =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail:
                  "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
              }),
          ),
        ),
      ),
    );

    const cliAuthEnv = yield* makeClaudeEnvironment(effectiveConfig, processEnv);
    const refreshAfterAuthChange = Ref.set(lastGoodCapabilities, undefined).pipe(
      Effect.andThen(Cache.invalidateAll(capabilitiesProbeCache)),
      Effect.andThen(snapshot.refresh),
      Effect.ignoreCause({ log: true }),
    );
    const cliAuth = yield* makeClaudeCliAuth({
      instanceId,
      binaryPath: effectiveConfig.binaryPath,
      configDir,
      processEnv: cliAuthEnv,
      cwd: stateDir,
      getDisabledReason: envDisabledAuthReason
        ? Effect.succeed(envDisabledAuthReason)
        : snapshot.getSnapshot.pipe(
            Effect.map((current) =>
              current.auth.endpoint !== undefined
                ? "This Claude instance uses a custom API endpoint. Remove the custom endpoint to use Claude CLI sign-in."
                : isExternalCloudAuth(current.auth.type)
                  ? "This Claude instance uses an external cloud provider. Use its environment configuration instead of Claude CLI sign-in."
                  : undefined,
            ),
          ),
      onAuthChanged: refreshAfterAuthChange,
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity: {
        ...fallbackContinuationIdentity,
        continuationKey: continuationGroupKey,
      },
      displayName,
      accentColor,
      enabled,
      snapshot,
      auth: cliAuth.controller,
      invalidateCaches: Cache.invalidateAll(capabilitiesProbeCache),
      workspaceRescans: Stream.fromQueue(workspaceRescans),
      // Unreadable settings report no limit; the thread's own notice covers a refused mode.
      runtimeModeLimitsForCwd: (cwd: string) =>
        resolveClaudeModeAvailability({
          settings: effectiveConfig,
          homePath: configDir,
          customHome,
          cwd,
          fileSystem,
          path,
        }).pipe(
          Effect.map((availability) =>
            availability.autoDisabledBy === undefined
              ? []
              : [{ mode: "auto" as const, reason: availability.autoDisabledBy }],
          ),
          Effect.orElseSucceed(() => []),
          Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
        ),
      snapshotForCwd: (cwd: string) =>
        snapshot.getSnapshot.pipe(
          Effect.flatMap((machineSnapshot) =>
            probeClaudeWorkspaceSnapshot(
              effectiveConfig,
              machineSnapshot,
              cwd,
              processEnv,
              launchGate,
            ),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      orchestrationAdapter: {
        ...adapter,
        // A CLI session can outlive the registry entry that opened it during reconfiguration.
        openSession: (input) =>
          Effect.acquireRelease(
            configDirectoryGate.withPermit(
              Effect.sync(() => retainConfigDirectory(physicalConfigDir)),
            ),
            () => releaseConfigDirectory(physicalConfigDir),
          ).pipe(Effect.andThen(adapter.openSession(input))),
      },
      textGeneration,
      consumeResetCredit,
    } satisfies ProviderInstance;
  }),
};
