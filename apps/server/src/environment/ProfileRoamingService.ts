import {
  DEFAULT_ENVIRONMENT_PROFILE,
  EnvironmentId,
  EnvironmentProfileId,
  PEER_LINK_PROFILE_BUNDLE_ROUTE,
  PeerLinkProfileBundlePushBody,
  PeerLinkProfileBundlePushResponse,
  ProfileRoamingBundle,
  ProfileRoamingError,
  type ProfileRoamingPushInput,
  type ProfileRoamingPushRefusalReason,
  type ProfileRoamingPushResult,
  type ProfileRoamingSaveInput,
  type ProfileRoamingSource,
  type ProfileRoamingState,
  type RoamingMcpTemplate,
  type RoamingSkill,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerConfig from "../config.ts";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "../filePermissions.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";

const LINK_EXPIRY_HEADER = "x-t3-link-expires-at";
const FRONTMATTER_PREFIX = /^---\r?\n/;

const decodeBundleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(ProfileRoamingBundle)),
);
const encodeBundleJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(ProfileRoamingBundle)),
);
const encodePushBody = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundlePushBody)),
);
const decodePushResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundlePushResponse)),
);
const decodeRefusalJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
    }),
  ),
);

export class ProfileRoamingProfileMismatchError extends Schema.TaggedError<ProfileRoamingProfileMismatchError>()(
  "ProfileRoamingProfileMismatchError",
  {
    activeProfile: EnvironmentProfileId,
    requestedProfile: EnvironmentProfileId,
  },
) {
  override get message(): string {
    return `Target environment is on profile '${this.activeProfile}', not '${this.requestedProfile}'.`;
  }
}

export interface ProfileRoamingApplyInput {
  readonly profile: EnvironmentProfileId;
  readonly revision: number;
  readonly source: ProfileRoamingSource;
  readonly skills: ReadonlyArray<RoamingSkill>;
  readonly mcpTemplates: ReadonlyArray<RoamingMcpTemplate>;
}

export interface ProfileRoamingApplyResult {
  readonly profile: EnvironmentProfileId;
  readonly revision: number;
  readonly appliedAt: DateTime.Utc;
  readonly skillCount: number;
  readonly mcpTemplateCount: number;
}

const renderMaterializedSkill = (skill: RoamingSkill): string => {
  if (FRONTMATTER_PREFIX.test(skill.content)) {
    return skill.content.endsWith("\n") ? skill.content : `${skill.content}\n`;
  }
  const description = skill.description.length > 0 ? skill.description : skill.title;
  const header = [
    "---",
    `name: ${JSON.stringify(skill.slug)}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
  ].join("\n");
  const body = skill.content.endsWith("\n") ? skill.content : `${skill.content}\n`;
  return `${header}${body}`;
};

const emptyBundle = (profile: EnvironmentProfileId): ProfileRoamingBundle => ({
  profile,
  revision: 0,
  updatedAt: null,
  source: null,
  skills: [],
  mcpTemplates: [],
});

const parseExpiryHeader = (value: string | undefined): Option.Option<DateTime.Utc> => {
  if (value === undefined) return Option.none();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Option.none() : Option.some(DateTime.makeUnsafe(parsed));
};

const mapRemoteRefusalReason = (
  status: number,
  errorCode: string | undefined,
): ProfileRoamingPushRefusalReason => {
  switch (errorCode) {
    case "profile_mismatch":
      return "profile_mismatch";
    case "insufficient_access":
      return "insufficient_access";
    case "mode_limit_exceeded":
      return "mode_limit_exceeded";
    case "linked_environments_off":
      return "disabled";
    default:
      if (status === 404) return "incompatible";
      if (status === 409) return "profile_mismatch";
      return "rejected";
  }
};

export interface ProfileRoamingServiceShape {
  readonly get: () => Effect.Effect<ProfileRoamingState, ProfileRoamingError>;
  readonly save: (
    input: ProfileRoamingSaveInput,
  ) => Effect.Effect<ProfileRoamingState, ProfileRoamingError>;
  readonly clear: () => Effect.Effect<ProfileRoamingState, ProfileRoamingError>;
  readonly applyReceivedBundle: (
    input: ProfileRoamingApplyInput,
  ) => Effect.Effect<
    ProfileRoamingApplyResult,
    ProfileRoamingProfileMismatchError | ProfileRoamingError
  >;
  readonly push: (
    input: ProfileRoamingPushInput,
  ) => Effect.Effect<ProfileRoamingPushResult, ProfileRoamingError>;
}

export class ProfileRoamingService extends Context.Service<
  ProfileRoamingService,
  ProfileRoamingServiceShape
>()("t3/environment/ProfileRoamingService") {}

export const layer = Layer.effect(
  ProfileRoamingService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettings.ServerSettingsService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const peerLinks = yield* PeerLinks.PeerLinks;
    const http = yield* HttpClient.HttpClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lock = Semaphore.makeUnsafe(1);

    const activeProfile = settings.getSettings.pipe(
      Effect.map((current) => current.environmentProfile?.profile ?? DEFAULT_ENVIRONMENT_PROFILE),
      Effect.mapError(
        (cause) =>
          new ProfileRoamingError({
            message: `Could not read active environment profile: ${String(cause)}`,
          }),
      ),
    );

    const pathsForProfile = (profile: EnvironmentProfileId) => {
      const roamingDir = path.join(config.stateDir, "profiles", profile, "roaming");
      return {
        roamingDir,
        bundlePath: path.join(roamingDir, "bundle.json"),
        skillsDir: path.join(roamingDir, "skills"),
      };
    };

    const readBundleForProfile = Effect.fn("ProfileRoamingService.readBundleForProfile")(function* (
      profile: EnvironmentProfileId,
    ) {
      const { bundlePath } = pathsForProfile(profile);
      const raw = yield* fs.readFileString(bundlePath).pipe(
        Effect.asSome,
        Effect.catchIf(
          (cause) => cause._tag === "PlatformError" && cause.reason._tag === "NotFound",
          () => Effect.succeed(Option.none<string>()),
        ),
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not read roaming bundle for profile '${profile}': ${String(cause)}`,
            }),
        ),
      );
      if (Option.isNone(raw)) return emptyBundle(profile);
      const decoded = yield* decodeBundleJson(raw.value).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not parse roaming bundle for profile '${profile}': ${String(cause)}`,
            }),
        ),
      );
      if (decoded.profile !== profile) {
        return yield* new ProfileRoamingError({
          message: `Roaming bundle at '${bundlePath}' belongs to profile '${decoded.profile}', expected '${profile}'.`,
        });
      }
      return decoded;
    });

    const writeAtomicFile = (directory: string, targetPath: string, content: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(directory, { recursive: true, mode: PRIVATE_DIR_MODE });
          const tempPath = yield* fs.makeTempFileScoped({
            directory,
            prefix: ".roaming-",
          });
          yield* fs.writeFileString(tempPath, content, { mode: PRIVATE_FILE_MODE });
          yield* fs.rename(tempPath, targetPath);
        }),
      );

    const persistBundle = Effect.fn("ProfileRoamingService.persistBundle")(function* (
      bundle: ProfileRoamingBundle,
    ) {
      const { roamingDir, bundlePath, skillsDir } = pathsForProfile(bundle.profile);
      yield* fs.makeDirectory(skillsDir, { recursive: true, mode: PRIVATE_DIR_MODE }).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not create roaming skills directory: ${String(cause)}`,
            }),
        ),
      );

      const desiredSlugs = new Set<string>(bundle.skills.map((skill) => skill.slug));
      for (const skill of bundle.skills) {
        const skillDir = path.join(skillsDir, skill.slug);
        const skillFile = path.join(skillDir, "SKILL.md");
        yield* writeAtomicFile(skillDir, skillFile, renderMaterializedSkill(skill)).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRoamingError({
                message: `Could not write roaming skill '${skill.slug}': ${String(cause)}`,
              }),
          ),
        );
      }

      const existingEntries = yield* fs
        .readDirectory(skillsDir)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      for (const entry of existingEntries) {
        if (desiredSlugs.has(entry)) continue;
        yield* fs.remove(path.join(skillsDir, entry), { recursive: true, force: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRoamingError({
                message: `Could not clean up removed roaming skill '${entry}': ${String(cause)}`,
              }),
          ),
        );
      }

      const encoded = yield* encodeBundleJson(bundle).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not encode roaming bundle: ${String(cause)}`,
            }),
        ),
      );
      yield* writeAtomicFile(roamingDir, bundlePath, `${encoded}\n`).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not write roaming bundle manifest: ${String(cause)}`,
            }),
        ),
      );

      return { bundle, skillsDirectory: skillsDir } satisfies ProfileRoamingState;
    });

    const get = Effect.fn("ProfileRoamingService.get")(function* () {
      const profile = yield* activeProfile;
      const bundle = yield* readBundleForProfile(profile);
      return {
        bundle,
        skillsDirectory: pathsForProfile(profile).skillsDir,
      } satisfies ProfileRoamingState;
    });

    const save = Effect.fn("ProfileRoamingService.save")(function* (
      input: ProfileRoamingSaveInput,
    ) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const profile = yield* activeProfile;
          const current = yield* readBundleForProfile(profile);
          const now = yield* DateTime.now;
          const next: ProfileRoamingBundle = {
            profile,
            revision: current.revision + 1,
            updatedAt: now,
            source: null,
            skills: input.skills,
            mcpTemplates: input.mcpTemplates,
          };
          return yield* persistBundle(next);
        }),
      );
    });

    const clear = Effect.fn("ProfileRoamingService.clear")(function* () {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const profile = yield* activeProfile;
          const current = yield* readBundleForProfile(profile);
          const now = yield* DateTime.now;
          const next: ProfileRoamingBundle = {
            profile,
            revision: current.revision + 1,
            updatedAt: now,
            source: null,
            skills: [],
            mcpTemplates: [],
          };
          return yield* persistBundle(next);
        }),
      );
    });

    const applyReceivedBundle = Effect.fn("ProfileRoamingService.applyReceivedBundle")(function* (
      input: ProfileRoamingApplyInput,
    ) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const currentProfile = yield* activeProfile;
          if (currentProfile !== input.profile) {
            return yield* new ProfileRoamingProfileMismatchError({
              activeProfile: currentProfile,
              requestedProfile: input.profile,
            });
          }
          const current = yield* readBundleForProfile(currentProfile);
          const now = yield* DateTime.now;
          const nextRevision = Math.max(current.revision + 1, input.revision);
          const next: ProfileRoamingBundle = {
            profile: currentProfile,
            revision: nextRevision,
            updatedAt: now,
            source: input.source,
            skills: input.skills,
            mcpTemplates: input.mcpTemplates,
          };
          yield* persistBundle(next);
          return {
            profile: currentProfile,
            revision: nextRevision,
            appliedAt: now,
            skillCount: input.skills.length,
            mcpTemplateCount: input.mcpTemplates.length,
          } satisfies ProfileRoamingApplyResult;
        }),
      );
    });

    const push = Effect.fn("ProfileRoamingService.push")(function* (
      input: ProfileRoamingPushInput,
    ) {
      const state = yield* get();
      const { bundle } = state;
      const refusal = (
        reason: ProfileRoamingPushRefusalReason,
        message: string,
      ): ProfileRoamingPushResult => ({
        ok: false,
        profile: bundle.profile,
        revision: bundle.revision,
        skillCount: bundle.skills.length,
        mcpTemplateCount: bundle.mcpTemplates.length,
        reason,
        message,
      });

      if (!(yield* peerLinks.enabled)) {
        return refusal("disabled", PeerLinks.LINKED_ENVIRONMENTS_OFF);
      }

      const resolvedResult = yield* peerLinks.resolve(input.environmentId).pipe(Effect.result);
      if (resolvedResult._tag === "Failure") {
        const failure = resolvedResult.failure;
        if (failure.reason === "unknown_link") {
          return refusal("unknown_link", failure.message);
        }
        if (failure.reason === "disabled") {
          return refusal("disabled", failure.message);
        }
        return refusal("unreachable", failure.message);
      }

      const resolved = resolvedResult.success;
      if (resolved.capabilities.profileRoaming !== true) {
        return refusal(
          "incompatible",
          `${resolved.link.label} needs an update before it can receive profile roaming bundles.`,
        );
      }
      if (resolved.link.access !== "full-access") {
        return refusal(
          "insufficient_access",
          `Pushing a roaming bundle requires a full-access link to ${resolved.link.label}.`,
        );
      }

      const descriptor = yield* environment.getDescriptor.pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not read local environment identity: ${String(cause)}`,
            }),
        ),
      );
      const bodyJson = yield* encodePushBody({
        profile: bundle.profile,
        revision: bundle.revision,
        sourceEnvironmentId: EnvironmentId.make(descriptor.environmentId),
        skills: bundle.skills,
        mcpTemplates: bundle.mcpTemplates,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not encode profile roaming push body: ${String(cause)}`,
            }),
        ),
      );

      const responseResult = yield* http
        .execute(
          HttpClientRequest.post(`${resolved.url}${PEER_LINK_PROFILE_BUNDLE_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${resolved.token}`,
              "content-type": "application/json",
            }),
            HttpClientRequest.bodyText(bodyJson, "application/json"),
          ),
        )
        .pipe(Effect.timeout(PeerLinks.probeTimeout(resolved.url)), Effect.result);

      if (responseResult._tag === "Failure") {
        const message = `Could not reach ${resolved.link.label} to push profile '${bundle.profile}'.`;
        yield* peerLinks.recordOutcome(input.environmentId, { error: message });
        return refusal("unreachable", message);
      }

      const response = responseResult.success;
      const expiry = parseExpiryHeader(response.headers[LINK_EXPIRY_HEADER]);
      if (Option.isSome(expiry)) {
        yield* peerLinks.recordExpiry(input.environmentId, expiry.value);
      }
      const responseText = yield* response.text.pipe(Effect.orElseSucceed(() => ""));

      if (response.status !== 200) {
        const parsed = decodeRefusalJson(responseText);
        const errorCode = Option.isSome(parsed) ? parsed.value.error : undefined;
        const peerMessage = Option.isSome(parsed) ? parsed.value.message : undefined;
        const reason = mapRemoteRefusalReason(response.status, errorCode);
        return refusal(
          reason,
          peerMessage ?? `${resolved.link.label} refused the profile roaming bundle.`,
        );
      }

      const decoded = yield* decodePushResponse(responseText).pipe(Effect.result);
      if (decoded._tag === "Failure") {
        return refusal(
          "incompatible",
          `${resolved.link.label} returned an unrecognized roaming response.`,
        );
      }

      yield* peerLinks.recordOutcome(input.environmentId, { error: null });
      return {
        ok: true,
        profile: decoded.success.profile,
        revision: decoded.success.revision,
        skillCount: decoded.success.skillCount,
        mcpTemplateCount: decoded.success.mcpTemplateCount,
        reason: null,
        message: null,
      } satisfies ProfileRoamingPushResult;
    });

    return ProfileRoamingService.of({
      get,
      save,
      clear,
      applyReceivedBundle,
      push,
    });
  }),
);
