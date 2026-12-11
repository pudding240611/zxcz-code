import {
  DEFAULT_ENVIRONMENT_PROFILE,
  EnvironmentId,
  EnvironmentProfileId,
  PEER_LINK_PROFILE_BUNDLE_ROUTE,
  PeerLinkProfileBundlePushBody,
  PeerLinkProfileBundlePushResponse,
  ProfileRoamingBundle,
  type ProfileRoamingClearInput,
  ProfileRoamingError,
  type ProfileRoamingPushInput,
  type ProfileRoamingPushRefusalReason,
  type ProfileRoamingPushResult,
  type ProfileRoamingSaveInput,
  type ProfileRoamingState,
  type RoamingMcpTemplate,
  type RoamingSkill,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerConfig from "../config.ts";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "../filePermissions.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";

const LINK_EXPIRY_HEADER = "x-t3-link-expires-at";
const FRONTMATTER_PREFIX = /^---\r?\n/;
const STAGED_SKILLS_DIR_PREFIX = "skills-v";

const StoredRoamingManifest = Schema.Struct({
  bundle: ProfileRoamingBundle,
  activeSkillsDir: Schema.optionalKey(Schema.String),
  sourceRevisions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
});
type StoredRoamingManifest = typeof StoredRoamingManifest.Type;

const decodeStoredManifestJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(StoredRoamingManifest)),
);
const encodeStoredManifestJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(StoredRoamingManifest)),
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

export class ProfileRoamingStalePushError extends Schema.TaggedError<ProfileRoamingStalePushError>()(
  "ProfileRoamingStalePushError",
  {
    sourceEnvironmentId: EnvironmentId,
    incomingRevision: Schema.Int,
    latestAppliedRevision: Schema.Int,
  },
) {
  override get message(): string {
    return `Ignoring stale roaming revision ${this.incomingRevision}; revision ${this.latestAppliedRevision} or newer has already been applied from this source.`;
  }
}

export interface ProfileRoamingApplyInput {
  readonly profile: EnvironmentProfileId;
  readonly revision: number;
  readonly source: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  };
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

const emptyStoredManifest = (profile: EnvironmentProfileId): StoredRoamingManifest => ({
  bundle: {
    profile,
    revision: 0,
    updatedAt: null,
    source: null,
    skills: [],
    mcpTemplates: [],
  },
  sourceRevisions: {},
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
    case "stale_revision":
      return "stale_revision";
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
  readonly clear: (
    input: ProfileRoamingClearInput,
  ) => Effect.Effect<ProfileRoamingState, ProfileRoamingError>;
  readonly applyReceivedBundle: (
    input: ProfileRoamingApplyInput,
  ) => Effect.Effect<
    ProfileRoamingApplyResult,
    ProfileRoamingProfileMismatchError | ProfileRoamingStalePushError | ProfileRoamingError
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
    const random = yield* SecureRandom.SecureRandom;
    const lock = Semaphore.makeUnsafe(1);

    // Only the verified peer origin may receive the bearer token and roaming bundle.
    const peerHttpClient = HttpClient.transform(http, (response) =>
      Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
    );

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
      };
    };

    const readManifestForProfile = Effect.fn("ProfileRoamingService.readManifestForProfile")(
      function* (profile: EnvironmentProfileId) {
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
        if (Option.isNone(raw)) return emptyStoredManifest(profile);
        const decoded = yield* decodeStoredManifestJson(raw.value).pipe(
          Effect.mapError(
            (cause) =>
              new ProfileRoamingError({
                message: `Could not parse roaming bundle for profile '${profile}': ${String(cause)}`,
              }),
          ),
        );
        if (decoded.bundle.profile !== profile) {
          return yield* new ProfileRoamingError({
            message: `Roaming bundle at '${bundlePath}' belongs to profile '${decoded.bundle.profile}', expected '${profile}'.`,
          });
        }
        return decoded;
      },
    );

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

    // Stage the complete skill snapshot into a versioned directory, atomically commit
    // bundle.json pointing at it, and only then prune superseded revision directories.
    const persistManifest = Effect.fn("ProfileRoamingService.persistManifest")(function* (
      bundle: ProfileRoamingBundle,
      sourceRevisions: Readonly<Record<string, number>>,
    ) {
      const { roamingDir, bundlePath } = pathsForProfile(bundle.profile);
      const token = (yield* random.uuidV4()).slice(0, 8);
      const skillsDirName = `${STAGED_SKILLS_DIR_PREFIX}${bundle.revision}-${token}`;
      const stagedSkillsDir = path.join(roamingDir, skillsDirName);

      const cleanupStaged = fs
        .remove(stagedSkillsDir, { recursive: true, force: true })
        .pipe(Effect.ignore);

      yield* Effect.gen(function* () {
        yield* fs.makeDirectory(stagedSkillsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
        for (const skill of bundle.skills) {
          const skillDir = path.join(stagedSkillsDir, skill.slug);
          const skillFile = path.join(skillDir, "SKILL.md");
          yield* writeAtomicFile(skillDir, skillFile, renderMaterializedSkill(skill));
        }

        const encoded = yield* encodeStoredManifestJson({
          bundle,
          activeSkillsDir: skillsDirName,
          sourceRevisions,
        });
        yield* writeAtomicFile(roamingDir, bundlePath, `${encoded}\n`);
      }).pipe(
        Effect.onError(() => cleanupStaged),
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not persist roaming bundle for profile '${bundle.profile}': ${String(cause)}`,
            }),
        ),
      );

      const entries = yield* fs
        .readDirectory(roamingDir)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      for (const entry of entries) {
        if (entry === skillsDirName) continue;
        if (!entry.startsWith(STAGED_SKILLS_DIR_PREFIX) && entry !== "skills") continue;
        yield* fs
          .remove(path.join(roamingDir, entry), { recursive: true, force: true })
          .pipe(Effect.ignore);
      }

      return { bundle } satisfies ProfileRoamingState;
    });

    const get = Effect.fn("ProfileRoamingService.get")(function* () {
      const profile = yield* activeProfile;
      const stored = yield* readManifestForProfile(profile);
      return { bundle: stored.bundle } satisfies ProfileRoamingState;
    });

    const save = Effect.fn("ProfileRoamingService.save")(function* (
      input: ProfileRoamingSaveInput,
    ) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const currentProfile = yield* activeProfile;
          if (currentProfile !== input.profile) {
            return yield* new ProfileRoamingError({
              message: `Active profile changed to '${currentProfile}'; reload before saving changes for '${input.profile}'.`,
            });
          }
          const stored = yield* readManifestForProfile(currentProfile);
          if (stored.bundle.revision !== input.expectedRevision) {
            return yield* new ProfileRoamingError({
              message: `Profile '${currentProfile}' changed to revision ${stored.bundle.revision}; reload before saving.`,
            });
          }
          const now = yield* DateTime.now;
          const next: ProfileRoamingBundle = {
            profile: currentProfile,
            revision: stored.bundle.revision + 1,
            updatedAt: now,
            source: null,
            skills: input.skills,
            mcpTemplates: input.mcpTemplates,
          };
          return yield* persistManifest(next, stored.sourceRevisions ?? {});
        }),
      );
    });

    const clear = Effect.fn("ProfileRoamingService.clear")(function* (
      input: ProfileRoamingClearInput,
    ) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const currentProfile = yield* activeProfile;
          if (currentProfile !== input.profile) {
            return yield* new ProfileRoamingError({
              message: `Active profile changed to '${currentProfile}'; reload before clearing '${input.profile}'.`,
            });
          }
          const stored = yield* readManifestForProfile(currentProfile);
          if (stored.bundle.revision !== input.expectedRevision) {
            return yield* new ProfileRoamingError({
              message: `Profile '${currentProfile}' changed to revision ${stored.bundle.revision}; reload before clearing.`,
            });
          }
          const now = yield* DateTime.now;
          const next: ProfileRoamingBundle = {
            profile: currentProfile,
            revision: stored.bundle.revision + 1,
            updatedAt: now,
            source: null,
            skills: [],
            mcpTemplates: [],
          };
          return yield* persistManifest(next, stored.sourceRevisions ?? {});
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
          const stored = yield* readManifestForProfile(currentProfile);
          const sourceRevisions = stored.sourceRevisions ?? {};
          const prevSourceRevision = sourceRevisions[input.source.environmentId];
          if (prevSourceRevision !== undefined) {
            const isIdempotentRetry =
              input.revision === prevSourceRevision &&
              stored.bundle.source?.environmentId === input.source.environmentId &&
              stored.bundle.source.revision === input.revision;
            if (isIdempotentRetry) {
              const appliedAt = stored.bundle.updatedAt ?? (yield* DateTime.now);
              return {
                profile: currentProfile,
                revision: stored.bundle.revision,
                appliedAt,
                skillCount: stored.bundle.skills.length,
                mcpTemplateCount: stored.bundle.mcpTemplates.length,
              } satisfies ProfileRoamingApplyResult;
            }
            if (input.revision <= prevSourceRevision) {
              return yield* new ProfileRoamingStalePushError({
                sourceEnvironmentId: input.source.environmentId,
                incomingRevision: input.revision,
                latestAppliedRevision: prevSourceRevision,
              });
            }
          }

          const now = yield* DateTime.now;
          const nextRevision = stored.bundle.revision + 1;
          const next: ProfileRoamingBundle = {
            profile: currentProfile,
            revision: nextRevision,
            updatedAt: now,
            source: {
              environmentId: input.source.environmentId,
              label: input.source.label,
              revision: input.revision,
            },
            skills: input.skills,
            mcpTemplates: input.mcpTemplates,
          };
          yield* persistManifest(next, {
            ...sourceRevisions,
            [input.source.environmentId]: input.revision,
          });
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

      if (bundle.profile !== input.profile) {
        return refusal(
          "profile_mismatch",
          `Active profile changed to '${bundle.profile}'; reload before pushing '${input.profile}'.`,
        );
      }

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

      const responseResult = yield* peerHttpClient
        .execute(
          HttpClientRequest.post(`${resolved.url}${PEER_LINK_PROFILE_BUNDLE_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${resolved.token}`,
              "content-type": "application/json",
            }),
            HttpClientRequest.bodyText(bodyJson, "application/json"),
          ),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.text.pipe(
              Effect.orElseSucceed(() => ""),
              Effect.map((text) => ({ response, text })),
            ),
          ),
          Effect.timeout(PeerLinks.probeTimeout(resolved.url)),
          Effect.result,
        );

      if (responseResult._tag === "Failure") {
        const message = `Could not reach ${resolved.link.label} to push profile '${bundle.profile}'.`;
        yield* peerLinks.recordOutcome(input.environmentId, { error: message });
        return refusal("unreachable", message);
      }

      const { response, text: responseText } = responseResult.success;
      const expiry = parseExpiryHeader(response.headers[LINK_EXPIRY_HEADER]);
      if (Option.isSome(expiry)) {
        yield* peerLinks.recordExpiry(input.environmentId, expiry.value);
      }

      if (response.status >= 300 && response.status < 400) {
        return refusal(
          "rejected",
          `${resolved.link.label} attempted a redirect on the profile roaming endpoint.`,
        );
      }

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
