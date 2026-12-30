import {
  readProjectProfileOverride,
  resolveProjectDisallowedProviders,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceDriver,
  type EnvironmentProfileId,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as RemoteBinding from "../workspace/RemoteBinding.ts";

export type ProjectAccessDecision = "deny" | "ask" | "allow";

export type ProjectAccessDenyReason =
  | "provider_driver_disallowed"
  | "provider_instance_disabled"
  | "profile_mismatch"
  | "policy_unavailable";

export interface ProjectAccessVerdict {
  readonly decision: ProjectAccessDecision;
  readonly reason?: ProjectAccessDenyReason;
  readonly message?: string;
  readonly projectId?: ProjectId;
  readonly driverKind?: ProviderDriverKind;
  readonly providerInstanceId?: ProviderInstanceId;
}

export class ProjectAccessDeniedError extends Schema.TaggedError<ProjectAccessDeniedError>()(
  "ProjectAccessDeniedError",
  {
    projectId: Schema.optional(Schema.String),
    providerInstanceId: Schema.optional(Schema.String),
    driverKind: Schema.optional(Schema.String),
    reason: Schema.Literals([
      "provider_driver_disallowed",
      "provider_instance_disabled",
      "profile_mismatch",
      "policy_unavailable",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const isProjectAccessDeniedError = Schema.is(ProjectAccessDeniedError);

const DECISION_PRECEDENCE: Readonly<Record<ProjectAccessDecision, number>> = {
  deny: 2,
  ask: 1,
  allow: 0,
};

/**
 * Combines verdicts using a strict `deny > ask > allow` lattice.
 */
export function combineProjectAccessVerdicts(
  verdicts: ReadonlyArray<ProjectAccessVerdict>,
): ProjectAccessVerdict {
  let winner: ProjectAccessVerdict = { decision: "allow" };
  for (const verdict of verdicts) {
    if (DECISION_PRECEDENCE[verdict.decision] > DECISION_PRECEDENCE[winner.decision]) {
      winner = verdict;
      if (winner.decision === "deny") return winner;
    }
  }
  return winner;
}

export interface ProjectProviderAccessInput {
  readonly settings: ServerSettings | undefined;
  readonly bindings?: Readonly<Record<string, unknown>> | undefined;
  readonly projectId: ProjectId | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly driverKind?: ProviderDriverKind | undefined;
  readonly callerProfileId?: EnvironmentProfileId | undefined;
  /**
   * When true, skips per-instance enablement toggles but STILL enforces driver-level
   * hard bans (`disallowedProviders`) and profile boundaries.
   */
  readonly skipInstanceEnablementCheck?: boolean | undefined;
}

export function resolveEffectiveDriver(
  settings: ServerSettings | undefined,
  providerInstanceId?: ProviderInstanceId,
  driverKind?: ProviderDriverKind,
): ProviderDriverKind | undefined {
  if (driverKind !== undefined) return driverKind;
  if (providerInstanceId === undefined) return undefined;
  return resolveProviderInstanceDriver(settings, providerInstanceId);
}

export function isProviderDriverHardDisallowed(input: {
  readonly settings: ServerSettings | undefined;
  readonly bindings?: Readonly<Record<string, unknown>> | undefined;
  readonly projectId: ProjectId | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly driverKind?: ProviderDriverKind | undefined;
}): boolean {
  if (input.projectId == null) return false;
  const driver = resolveEffectiveDriver(input.settings, input.providerInstanceId, input.driverKind);
  if (driver === undefined) return false;
  const bindingDisallowed =
    input.bindings === undefined
      ? undefined
      : RemoteBinding.extractBindingDisallowedProviders(input.bindings, input.projectId);
  const disallowed = resolveProjectDisallowedProviders(
    input.settings,
    input.projectId,
    bindingDisallowed,
  );
  return disallowed.has(driver);
}

export function collectDisallowedProjectIdsForDriver(
  settings: ServerSettings | undefined,
  bindings: Readonly<Record<string, unknown>> | undefined,
  driver: ProviderDriverKind | undefined,
): ReadonlySet<ProjectId> {
  const disallowed = new Set<ProjectId>();
  if (driver === undefined) return disallowed;
  if (settings?.projectSettingsOverrides !== undefined) {
    for (const [projectId, override] of Object.entries(settings.projectSettingsOverrides)) {
      if (override?.disallowedProviders?.includes(driver)) {
        disallowed.add(projectId as ProjectId);
      }
    }
  }
  if (bindings !== undefined) {
    for (const projectId of Object.keys(bindings)) {
      const pid = projectId as ProjectId;
      if (RemoteBinding.extractBindingDisallowedProviders(bindings, pid).includes(driver)) {
        disallowed.add(pid);
      }
    }
  }
  return disallowed;
}

/**
 * Single authoritative fail-closed evaluator for project-level provider & profile access.
 * Enforces driver-level `disallowedProviders` (across settings + remote bindings),
 * optional profile isolation, and instance enablement.
 */
export function evaluateProjectProviderAccess(
  input: ProjectProviderAccessInput,
): ProjectAccessVerdict {
  const { projectId, providerInstanceId, settings, bindings } = input;
  if (projectId == null) {
    return { decision: "allow" };
  }
  const driver = resolveEffectiveDriver(settings, providerInstanceId, input.driverKind);
  const verdicts: Array<ProjectAccessVerdict> = [];

  if (
    isProviderDriverHardDisallowed({
      settings,
      bindings,
      projectId,
      providerInstanceId,
      driverKind: driver,
    })
  ) {
    verdicts.push({
      decision: "deny",
      reason: "provider_driver_disallowed",
      message: `Provider driver '${driver}' is disallowed for project '${projectId}'.`,
      projectId,
      ...(driver === undefined ? {} : { driverKind: driver }),
      ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
    });
  }

  if (input.callerProfileId !== undefined && settings !== undefined) {
    const targetProfile = readProjectProfileOverride(
      settings.projectSettingsOverrides?.[projectId],
    ).profileId;
    if (targetProfile !== undefined && targetProfile !== input.callerProfileId) {
      verdicts.push({
        decision: "deny",
        reason: "profile_mismatch",
        message: `Project '${projectId}' belongs to a different environment profile.`,
        projectId,
        ...(driver === undefined ? {} : { driverKind: driver }),
        ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
      });
    }
  }

  if (
    input.skipInstanceEnablementCheck !== true &&
    providerInstanceId !== undefined &&
    settings !== undefined &&
    !resolveProjectProviderInstanceEnabled(settings, projectId, providerInstanceId)
  ) {
    verdicts.push({
      decision: "deny",
      reason: "provider_instance_disabled",
      message: `Provider instance '${providerInstanceId}' is disabled for project '${projectId}'.`,
      projectId,
      ...(driver === undefined ? {} : { driverKind: driver }),
      providerInstanceId,
    });
  }

  return combineProjectAccessVerdicts(verdicts);
}

export interface OptionalProjectAccessServices {
  readonly settings: Option.Option<ServerSettingsService.ServerSettingsService["Service"]>;
  readonly serverConfig: Option.Option<ServerConfig.ServerConfig["Service"]>;
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly path: Option.Option<Path.Path>;
}

export const captureOptionalProjectAccessServices = Effect.fn(
  "ProjectAccessPolicy.captureOptionalServices",
)(function* () {
  return {
    settings: yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService),
    serverConfig: yield* Effect.serviceOption(ServerConfig.ServerConfig),
    fileSystem: yield* Effect.serviceOption(FileSystem.FileSystem),
    path: yield* Effect.serviceOption(Path.Path),
  } satisfies OptionalProjectAccessServices;
});

export const loadProjectAccessState = Effect.fn("ProjectAccessPolicy.loadState")(function* (
  captured?: OptionalProjectAccessServices,
) {
  const settingsOpt =
    captured !== undefined && Option.isSome(captured.settings)
      ? captured.settings
      : yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
  const serverConfigOpt =
    captured !== undefined && Option.isSome(captured.serverConfig)
      ? captured.serverConfig
      : yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fsOpt =
    captured !== undefined && Option.isSome(captured.fileSystem)
      ? captured.fileSystem
      : yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt =
    captured !== undefined && Option.isSome(captured.path)
      ? captured.path
      : yield* Effect.serviceOption(Path.Path);

  let currentSettings: ServerSettings | undefined;
  if (
    Option.isSome(settingsOpt) &&
    Object.hasOwn(settingsOpt.value, "getSettings") &&
    settingsOpt.value.getSettings !== undefined
  ) {
    const loaded = yield* settingsOpt.value.getSettings.pipe(Effect.result);
    if (loaded._tag === "Failure") {
      return yield* new ProjectAccessDeniedError({
        reason: "policy_unavailable",
        detail: "Unable to load server settings to verify project provider policy.",
      });
    }
    currentSettings = loaded.success;
  }

  let bindings: Readonly<Record<string, unknown>> | undefined;
  if (Option.isSome(serverConfigOpt) && Option.isSome(fsOpt) && Option.isSome(pathOpt)) {
    const loadedBindings = yield* RemoteBinding.loadBindings().pipe(
      Effect.provideService(ServerConfig.ServerConfig, serverConfigOpt.value),
      Effect.provideService(FileSystem.FileSystem, fsOpt.value),
      Effect.provideService(Path.Path, pathOpt.value),
      Effect.result,
    );
    if (loadedBindings._tag === "Failure") {
      return yield* new ProjectAccessDeniedError({
        reason: "policy_unavailable",
        detail: "Unable to load workspace bindings to verify project provider policy.",
      });
    }
    bindings = loadedBindings.success;
  }

  return { settings: currentSettings, bindings } as const;
});

export const assertProjectProviderAccess = Effect.fn("ProjectAccessPolicy.assert")(function* (
  input: {
    readonly projectId: ProjectId | null | undefined;
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly driverKind?: ProviderDriverKind | undefined;
    readonly callerProfileId?: EnvironmentProfileId | undefined;
    readonly skipInstanceEnablementCheck?: boolean | undefined;
  },
  captured?: OptionalProjectAccessServices,
) {
  if (input.projectId == null) return;
  const { settings, bindings } = yield* loadProjectAccessState(captured);
  const verdict = evaluateProjectProviderAccess({
    ...input,
    settings,
    bindings,
  });
  if (verdict.decision === "deny") {
    return yield* new ProjectAccessDeniedError({
      reason: verdict.reason ?? "provider_driver_disallowed",
      detail: verdict.message ?? "Access to this project is denied for the selected provider.",
      ...(verdict.projectId === undefined ? {} : { projectId: verdict.projectId }),
      ...(verdict.providerInstanceId === undefined
        ? {}
        : { providerInstanceId: verdict.providerInstanceId }),
      ...(verdict.driverKind === undefined ? {} : { driverKind: verdict.driverKind }),
    });
  }
});
