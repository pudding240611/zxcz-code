import {
  DEFAULT_ENVIRONMENT_PROFILE,
  EnvironmentId,
  EnvironmentProfileId,
  PEER_LINK_PROFILE_BUNDLE_ROUTE,
  PeerLinkProfileBundlePushBody,
  PeerLinkProfileBundlePushResponse,
  PeerLinkProfileBundleStatusResponse,
  ProfileRoamingBundle,
  type ProfileRoamingClearInput,
  ProfileRoamingError,
  type ProfileRoamingPushInput,
  type ProfileRoamingPushRefusalReason,
  type ProfileRoamingPushResult,
  type ProfileRoamingSaveInput,
  ProfileRoamingSource,
  type ProfileRoamingState,
  type ProjectId,
  RoamingEntrySlug,
  type RoamingMcpTemplate,
  type RoamingSkill,
  MAX_ROAMING_BUNDLE_JSON_BYTES,
  fitsEncodedBundleBudget,
  isReservedProfileMcpSlug,
  normalizeRepositoryIdentity,
  parsePersonalInstructions,
  readProjectProfileOverride,
} from "@t3tools/contracts";
import type { ProviderAdapterV2ProfileConfig } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "../filePermissions.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import { materializeRemoteProfileSkills } from "../workspace/RemoteProfileSkills.ts";
import {
  assertRoamingBundleHygiene,
  inspectMcpTemplateHygiene,
  inspectPersonalInstructionsHygiene,
  inspectRoamingBundleHygiene,
  inspectSkillHygiene,
  renderVerifiedMaterializedSkill,
  verifyNoSymlinkEscape,
  type RoamingHygieneReport,
} from "./RoamingHygiene.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";

const LINK_EXPIRY_HEADER = "x-t3-link-expires-at";
const STAGED_SKILLS_DIR_PREFIX = "skills-v";
const MAX_PEER_RESPONSE_BYTES = 64 * 1024;

const StoredRoamingManifest = Schema.Struct({
  bundle: ProfileRoamingBundle,
  activeSkillsDir: Schema.optionalKey(Schema.String),
  sourceRevisions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
});
type StoredRoamingManifest = typeof StoredRoamingManifest.Type;

// Lenient on-disk decoder so legacy bundles containing newly disallowed MCP URLs or
// hygiene violations remain readable for inspection, quarantine, repair save, and clear.
const LenientStoredRoamingSkill = Schema.Struct({
  slug: RoamingEntrySlug,
  title: Schema.String,
  description: Schema.String,
  content: Schema.String,
  repositoryIdentity: Schema.optionalKey(Schema.String),
});

const LenientStoredRoamingMcpTemplate = Schema.Struct({
  slug: RoamingEntrySlug,
  name: Schema.String,
  description: Schema.String,
  transport: Schema.Literal("http"),
  url: Schema.String,
  requiredEnvVars: Schema.Array(Schema.String),
  repositoryIdentity: Schema.optionalKey(Schema.String),
});

const LenientStoredRoamingBundle = Schema.Struct({
  profile: EnvironmentProfileId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: Schema.NullOr(Schema.DateTimeUtc),
  source: Schema.NullOr(ProfileRoamingSource),
  personalInstructions: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  skills: Schema.Array(LenientStoredRoamingSkill),
  mcpTemplates: Schema.Array(LenientStoredRoamingMcpTemplate),
});

const StoredRoamingManifestOnDisk = Schema.Struct({
  bundle: LenientStoredRoamingBundle,
  activeSkillsDir: Schema.optionalKey(Schema.String),
  sourceRevisions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
});

const decodeStoredManifestJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(StoredRoamingManifestOnDisk)),
);
const encodeStoredManifestJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(StoredRoamingManifest)),
);
const encodePushBody = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundlePushBody)),
);
const decodeStatusResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundleStatusResponse)),
);
const decodePushResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(PeerLinkProfileBundlePushResponse)),
);
const decodeRefusalJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
      targetRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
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
    return `Ignoring stale roaming push (incoming revision ${this.incomingRevision}, current revision ${this.latestAppliedRevision}).`;
  }
}

export class ProfileRoamingLocalChangesError extends Schema.TaggedError<ProfileRoamingLocalChangesError>()(
  "ProfileRoamingLocalChangesError",
  {
    activeProfile: EnvironmentProfileId,
    targetRevision: Schema.Int,
  },
) {
  override get message(): string {
    return `Target profile '${this.activeProfile}' has local edits at revision ${this.targetRevision}; confirm overwrite before replacing.`;
  }
}

export class ProfileRoamingCommitRefusedError extends Schema.TaggedError<ProfileRoamingCommitRefusedError>()(
  "ProfileRoamingCommitRefusedError",
  {
    status: Schema.Int,
    code: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface ProfileRoamingApplyInput {
  readonly profile: EnvironmentProfileId;
  readonly revision: number;
  readonly expectedTargetRevision: number;
  readonly allowOverwrite?: boolean;
  readonly beforeCommit?: Effect.Effect<void, ProfileRoamingCommitRefusedError>;
  readonly source: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  };
  readonly personalInstructions?: string;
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

const normalizeScopedEntry = <T extends { readonly repositoryIdentity?: string }>(entry: T): T => {
  if (entry.repositoryIdentity === undefined) return entry;
  const normalized = normalizeRepositoryIdentity(entry.repositoryIdentity);
  return normalized === undefined ? entry : { ...entry, repositoryIdentity: normalized };
};

const matchesRepositoryScope = (
  entryRepositoryIdentity: string | undefined,
  targetRepositoryIdentity: string | undefined,
): boolean => {
  if (entryRepositoryIdentity === undefined) return true;
  if (targetRepositoryIdentity === undefined) return false;
  return normalizeRepositoryIdentity(entryRepositoryIdentity) === targetRepositoryIdentity;
};

const emptyStoredManifest = (profile: EnvironmentProfileId): StoredRoamingManifest => ({
  bundle: {
    profile,
    revision: 0,
    updatedAt: null,
    source: null,
    personalInstructions: "",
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
    case "target_has_local_edits":
      return "target_has_local_edits";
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

const readBoundedResponseText = (
  response: HttpClientResponse.HttpClientResponse,
  maxBytes: number,
): Effect.Effect<string, "too_large" | "read_failed"> => {
  const declaredLength = response.headers["content-length"];
  if (declaredLength !== undefined) {
    const parsedLength = Number.parseInt(declaredLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return Effect.fail("too_large");
    }
  }
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  return response.stream.pipe(
    Stream.mapError(() => "read_failed" as const),
    Stream.runForEach((chunk) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        return Effect.fail("too_large" as const);
      }
      chunks.push(chunk);
      return Effect.void;
    }),
    Effect.map(() => {
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(merged);
    }),
    Effect.catchDefect(() => Effect.fail("read_failed" as const)),
  );
};

export interface ProfileRoamingScopeOptions {
  readonly profile?: EnvironmentProfileId | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly repositoryIdentity?: string | null | undefined;
}

export interface ProfileRoamingMutationOptions {
  readonly allowInactiveProfile?: boolean | undefined;
}

export interface ProfileRoamingServiceShape {
  readonly get: (
    options?: ProfileRoamingScopeOptions,
  ) => Effect.Effect<ProfileRoamingState, ProfileRoamingError>;
  readonly inspectHygiene: (
    options?: ProfileRoamingScopeOptions,
  ) => Effect.Effect<RoamingHygieneReport, ProfileRoamingError>;
  readonly getActiveProjection: (
    hostEnv?: Readonly<Record<string, string | undefined>>,
    options?: ProfileRoamingScopeOptions,
  ) => Effect.Effect<ProviderAdapterV2ProfileConfig | undefined, ProfileRoamingError>;
  readonly subscribeChanges: Stream.Stream<number>;
  readonly save: (
    input: ProfileRoamingSaveInput,
    options?: ProfileRoamingMutationOptions,
  ) => Effect.Effect<ProfileRoamingState, ProfileRoamingError>;
  readonly clear: (
    input: ProfileRoamingClearInput,
    options?: ProfileRoamingMutationOptions,
  ) => Effect.Effect<ProfileRoamingState, ProfileRoamingError>;
  readonly applyReceivedBundle: (
    input: ProfileRoamingApplyInput,
  ) => Effect.Effect<
    ProfileRoamingApplyResult,
    | ProfileRoamingProfileMismatchError
    | ProfileRoamingStalePushError
    | ProfileRoamingLocalChangesError
    | ProfileRoamingCommitRefusedError
    | ProfileRoamingError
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
    const changeSeq = yield* Ref.make(0);
    const changePubSub = yield* PubSub.unbounded<number>();

    // Only the verified peer origin may receive the bearer token and roaming bundle, and each
    // request binds to its own Scope so header-only refusals abort the transport immediately.
    const peerHttpClient = HttpClient.withScope(
      HttpClient.transform(http, (response) =>
        Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
      ),
    );

    const notifyChange = Ref.updateAndGet(changeSeq, (seq) => seq + 1).pipe(
      Effect.flatMap((seq) => PubSub.publish(changePubSub, seq)),
      Effect.asVoid,
    );

    const subscribeChanges = Stream.fromPubSub(changePubSub);

    const activeProfile = settings.getSettings.pipe(
      Effect.map((current) => current.environmentProfile?.profile ?? DEFAULT_ENVIRONMENT_PROFILE),
      Effect.mapError(
        (cause) =>
          new ProfileRoamingError({
            message: `Could not read active environment profile: ${String(cause)}`,
          }),
      ),
    );

    const resolveScope = Effect.fn("ProfileRoamingService.resolveScope")(function* (
      options?: ProfileRoamingScopeOptions,
    ) {
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new ProfileRoamingError({
              message: `Could not read environment profile settings: ${String(cause)}`,
            }),
        ),
      );
      const projectOverride =
        options?.projectId === undefined
          ? undefined
          : readProjectProfileOverride(current.projectSettingsOverrides?.[options.projectId]);
      const profile =
        options?.profile ??
        projectOverride?.profileId ??
        current.environmentProfile?.profile ??
        DEFAULT_ENVIRONMENT_PROFILE;
      const rawRepo =
        options?.repositoryIdentity !== undefined
          ? options.repositoryIdentity
          : projectOverride?.repositoryIdentity;
      const repositoryIdentity = normalizeRepositoryIdentity(rawRepo);
      return { profile, repositoryIdentity };
    });

    const pathsForProfile = (profile: EnvironmentProfileId) => {
      const roamingDir = path.join(config.stateDir, "profiles", profile, "roaming");
      return {
        roamingDir,
        bundlePath: path.join(roamingDir, "bundle.json"),
      };
    };

    const ensureNoParentSymlinkFromStateDir = (targetPath: string) =>
      verifyNoSymlinkEscape(config.stateDir, targetPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

    const readManifestForProfile = Effect.fn("ProfileRoamingService.readManifestForProfile")(
      function* (profile: EnvironmentProfileId) {
        const { bundlePath } = pathsForProfile(profile);
        const stateExists = yield* fs
          .exists(config.stateDir)
          .pipe(Effect.orElseSucceed(() => false));
        if (stateExists) {
          yield* ensureNoParentSymlinkFromStateDir(bundlePath).pipe(
            Effect.mapError((cause) => new ProfileRoamingError({ message: cause.message })),
          );
        }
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

    // Stage the complete skill snapshot into a versioned directory, then re-verify active
    // profile, atomically rename bundle.json, notify subscribers, and prune old directories
    // inside one uninterruptible commit step.
    const persistManifest = Effect.fn("ProfileRoamingService.persistManifest")(function* (
      bundle: ProfileRoamingBundle,
      sourceRevisions: Readonly<Record<string, number>>,
      options?: {
        readonly beforeCommit?: Effect.Effect<void, ProfileRoamingCommitRefusedError>;
        readonly requireLinkedEnvironments?: boolean;
        readonly allowInactiveProfile?: boolean;
      },
    ) {
      yield* assertRoamingBundleHygiene(bundle).pipe(
        Effect.mapError((cause) => new ProfileRoamingError({ message: cause.message })),
      );
      const { roamingDir, bundlePath } = pathsForProfile(bundle.profile);
      const token = (yield* random.uuidV4()).slice(0, 8);
      const skillsDirName = `${STAGED_SKILLS_DIR_PREFIX}${bundle.revision}-${token}`;
      const stagedSkillsDir = path.join(roamingDir, skillsDirName);
      let committed = false;

      const cleanupStaged = fs
        .remove(stagedSkillsDir, { recursive: true, force: true })
        .pipe(Effect.ignore);

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fs.makeDirectory(config.stateDir, { recursive: true, mode: PRIVATE_DIR_MODE });
          yield* ensureNoParentSymlinkFromStateDir(stagedSkillsDir);
          yield* fs.makeDirectory(roamingDir, { recursive: true, mode: PRIVATE_DIR_MODE });
          yield* ensureNoParentSymlinkFromStateDir(stagedSkillsDir);
          yield* fs.makeDirectory(stagedSkillsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
          for (const skill of bundle.skills) {
            const renderedSkill = yield* renderVerifiedMaterializedSkill(skill);
            const skillDir = path.join(stagedSkillsDir, skill.slug);
            const skillFile = path.join(skillDir, "SKILL.md");
            yield* verifyNoSymlinkEscape(stagedSkillsDir, skillFile).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            );
            yield* writeAtomicFile(skillDir, skillFile, renderedSkill);
          }

          const encoded = yield* encodeStoredManifestJson({
            bundle,
            activeSkillsDir: skillsDirName,
            sourceRevisions,
          });
          const tempManifest = yield* fs.makeTempFileScoped({
            directory: roamingDir,
            prefix: ".roaming-",
          });
          yield* fs.writeFileString(tempManifest, `${encoded}\n`, { mode: PRIVATE_FILE_MODE });
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              // Run async peer authentication first, then hold the settings write lock across
              // both settings checks and the atomic manifest rename so no concurrent profile
              // switch or linked-environments toggle can race with publication.
              if (options?.beforeCommit !== undefined) {
                yield* options.beforeCommit;
              }
              yield* settings.withSettingsSnapshot((latestSettings) =>
                Effect.gen(function* () {
                  if (
                    options?.requireLinkedEnvironments === true &&
                    !latestSettings.linkedEnvironmentsEnabled
                  ) {
                    return yield* new ProfileRoamingCommitRefusedError({
                      status: 403,
                      code: "linked_environments_off",
                      detail: "Linked environments is off on the target machine.",
                    });
                  }
                  if (options?.allowInactiveProfile !== true) {
                    const latestProfile =
                      latestSettings.environmentProfile?.profile ?? DEFAULT_ENVIRONMENT_PROFILE;
                    if (latestProfile !== bundle.profile) {
                      return yield* new ProfileRoamingProfileMismatchError({
                        activeProfile: latestProfile,
                        requestedProfile: bundle.profile,
                      });
                    }
                  }
                  yield* fs.rename(tempManifest, bundlePath);
                  committed = true;
                }),
              );
              yield* notifyChange;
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
            }),
          );
        }),
      ).pipe(
        Effect.onExit(() => (committed ? Effect.void : cleanupStaged)),
        Effect.mapError((cause) =>
          cause._tag === "ProfileRoamingProfileMismatchError" ||
          cause._tag === "ProfileRoamingCommitRefusedError"
            ? cause
            : cause._tag === "RoamingHygieneError"
              ? new ProfileRoamingError({ message: cause.message })
              : new ProfileRoamingError({
                  message: `Could not persist roaming bundle for profile '${bundle.profile}': ${String(cause)}`,
                }),
        ),
      );

      return { bundle } satisfies ProfileRoamingState;
    });

    const get = Effect.fn("ProfileRoamingService.get")(function* (
      options?: ProfileRoamingScopeOptions,
    ) {
      const { profile, repositoryIdentity } = yield* resolveScope(options);
      const stored = yield* readManifestForProfile(profile);
      const filterByRepo =
        options?.repositoryIdentity !== undefined || options?.projectId !== undefined;
      const scopedSkills = filterByRepo
        ? stored.bundle.skills.filter((skill) =>
            matchesRepositoryScope(skill.repositoryIdentity, repositoryIdentity),
          )
        : stored.bundle.skills;
      const scopedTemplates = filterByRepo
        ? stored.bundle.mcpTemplates.filter((template) =>
            matchesRepositoryScope(template.repositoryIdentity, repositoryIdentity),
          )
        : stored.bundle.mcpTemplates;

      // Quarantine legacy on-disk entries that fail offline hygiene/URL checks so strict
      // ProfileRoamingState RPC encoding never bricks Settings loading or repair/clear flows.
      const quarantinedSkillSlugs: Array<string> = [];
      const cleanSkills = scopedSkills.filter((skill) => {
        const ok = inspectSkillHygiene(skill).ok;
        if (!ok) quarantinedSkillSlugs.push(skill.slug);
        return ok;
      });
      const quarantinedMcpSlugs: Array<string> = [];
      const cleanTemplates = scopedTemplates.filter((template) => {
        const ok = inspectMcpTemplateHygiene(template).ok;
        if (!ok) quarantinedMcpSlugs.push(template.slug);
        return ok;
      });
      const personalInstructionsOk = inspectPersonalInstructionsHygiene(
        stored.bundle.personalInstructions,
      ).ok;
      if (
        quarantinedSkillSlugs.length > 0 ||
        quarantinedMcpSlugs.length > 0 ||
        !personalInstructionsOk
      ) {
        yield* Effect.logWarning("ProfileRoamingService.quarantinedLegacyEntries", {
          profile,
          quarantinedSkillSlugs,
          quarantinedMcpSlugs,
          quarantinedPersonalInstructions: !personalInstructionsOk,
        });
      }

      return {
        bundle: {
          ...stored.bundle,
          personalInstructions: personalInstructionsOk ? stored.bundle.personalInstructions : "",
          skills: cleanSkills,
          mcpTemplates: cleanTemplates,
        },
      } satisfies ProfileRoamingState;
    });

    const inspectHygiene = Effect.fn("ProfileRoamingService.inspectHygiene")(function* (
      options?: ProfileRoamingScopeOptions,
    ) {
      const { profile, repositoryIdentity } = yield* resolveScope(options);
      const stored = yield* readManifestForProfile(profile);
      const filterByRepo =
        options?.repositoryIdentity !== undefined || options?.projectId !== undefined;
      const bundle = filterByRepo
        ? {
            ...stored.bundle,
            skills: stored.bundle.skills.filter((skill) =>
              matchesRepositoryScope(skill.repositoryIdentity, repositoryIdentity),
            ),
            mcpTemplates: stored.bundle.mcpTemplates.filter((template) =>
              matchesRepositoryScope(template.repositoryIdentity, repositoryIdentity),
            ),
          }
        : stored.bundle;
      return inspectRoamingBundleHygiene(bundle);
    });

    const getActiveProjection = Effect.fn("ProfileRoamingService.getActiveProjection")(function* (
      hostEnv?: Readonly<Record<string, string | undefined>>,
      options?: ProfileRoamingScopeOptions,
    ) {
      const { profile, repositoryIdentity } = yield* resolveScope(options);
      const stored = yield* readManifestForProfile(profile);
      const { bundle } = stored;
      const now = yield* DateTime.now;
      const parsedInstructions = parsePersonalInstructions(
        bundle.personalInstructions,
        DateTime.toEpochMillis(now),
      );
      const safePersonalInstructions =
        parsedInstructions.activeText.length > 0 &&
        inspectPersonalInstructionsHygiene(parsedInstructions.activeText).ok
          ? parsedInstructions.activeText
          : "";

      const scopedSkills = bundle.skills.filter(
        (skill) =>
          matchesRepositoryScope(skill.repositoryIdentity, repositoryIdentity) &&
          inspectSkillHygiene(skill).ok,
      );

      let skillsDir: string | undefined;
      let skills: Array<ProviderAdapterV2ProfileConfig["skills"][number]> = [];
      if (scopedSkills.length > 0 && stored.activeSkillsDir !== undefined) {
        const dirName = stored.activeSkillsDir;
        if (path.basename(dirName) === dirName && dirName.startsWith(STAGED_SKILLS_DIR_PREFIX)) {
          const { roamingDir } = pathsForProfile(profile);
          const candidateDir = path.join(roamingDir, dirName);
          const verifiedDir = yield* ensureNoParentSymlinkFromStateDir(candidateDir).pipe(
            Effect.option,
          );
          const stat = Option.isSome(verifiedDir)
            ? yield* fs.lstat(candidateDir).pipe(
                Effect.asSome,
                Effect.orElseSucceed(() => Option.none()),
              )
            : Option.none();
          if (Option.isSome(stat) && stat.value.type === "Directory") {
            const verifiedSkills: Array<ProviderAdapterV2ProfileConfig["skills"][number]> = [];
            const verifiedRoamingSkills: Array<RoamingSkill> = [];
            for (const skill of scopedSkills) {
              const skillPath = path.join(candidateDir, skill.slug, "SKILL.md");
              const safePath = yield* verifyNoSymlinkEscape(candidateDir, skillPath).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.option,
              );
              if (Option.isNone(safePath)) continue;
              const fileStat = yield* fs.lstat(skillPath).pipe(
                Effect.asSome,
                Effect.orElseSucceed(() => Option.none()),
              );
              if (Option.isNone(fileStat) || fileStat.value.type !== "File") continue;
              const diskContent = yield* fs.readFileString(skillPath).pipe(Effect.option);
              if (
                Option.isNone(diskContent) ||
                !inspectSkillHygiene({ ...skill, content: diskContent.value }).ok
              ) {
                continue;
              }
              verifiedSkills.push({
                slug: skill.slug,
                title: skill.title,
                description: skill.description,
                skillPath,
              });
              verifiedRoamingSkills.push(skill);
            }
            if (verifiedSkills.length > 0) {
              // Always project through content-addressed immutable read-only snapshots so a
              // subsequent save()/clear() pruning `skills-vN-*` never deletes directories mounted
              // by live local or remote provider sessions.
              const snapshot = yield* materializeRemoteProfileSkills({
                stateDir: config.stateDir,
                profileId: profile,
                ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
                skills: verifiedRoamingSkills,
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.provideService(Path.Path, path),
                Effect.option,
              );
              if (Option.isSome(snapshot) && snapshot.value !== undefined) {
                skillsDir = snapshot.value.skillsDir;
                skills = [...snapshot.value.skills];
              }
            }
          }
        }
      }

      const envLookup = hostEnv ?? process.env;
      const mcpServers = bundle.mcpTemplates
        .filter(
          (template) =>
            matchesRepositoryScope(template.repositoryIdentity, repositoryIdentity) &&
            !isReservedProfileMcpSlug(template.slug) &&
            inspectMcpTemplateHygiene(template).ok &&
            template.requiredEnvVars.every((varName) => {
              const value = envLookup[varName];
              return typeof value === "string" && value.trim().length > 0;
            }),
        )
        .map((template) => ({
          slug: template.slug,
          name: template.name,
          url: template.url,
        }));

      if (safePersonalInstructions.length === 0 && skills.length === 0 && mcpServers.length === 0) {
        return undefined;
      }

      return {
        profile,
        revision: bundle.revision,
        ...(safePersonalInstructions.length > 0
          ? { personalInstructions: safePersonalInstructions }
          : {}),
        ...(skillsDir === undefined ? {} : { skillsDir }),
        skills,
        mcpServers,
      } satisfies ProviderAdapterV2ProfileConfig;
    });

    const save = Effect.fn("ProfileRoamingService.save")(function* (
      input: ProfileRoamingSaveInput,
      options?: ProfileRoamingMutationOptions,
    ) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const allowInactiveProfile = options?.allowInactiveProfile === true;
          const targetProfile = allowInactiveProfile ? input.profile : yield* activeProfile;
          if (!allowInactiveProfile && targetProfile !== input.profile) {
            return yield* new ProfileRoamingError({
              message: `Active profile changed to '${targetProfile}'; reload before saving changes for '${input.profile}'.`,
            });
          }
          const stored = yield* readManifestForProfile(targetProfile);
          if (stored.bundle.revision !== input.expectedRevision) {
            return yield* new ProfileRoamingError({
              message: `Profile '${targetProfile}' changed to revision ${stored.bundle.revision}; reload before saving.`,
            });
          }
          const personalInstructions =
            input.personalInstructions ?? stored.bundle.personalInstructions;
          yield* assertRoamingBundleHygiene({
            personalInstructions,
            skills: input.skills,
            mcpTemplates: input.mcpTemplates,
          }).pipe(Effect.mapError((cause) => new ProfileRoamingError({ message: cause.message })));
          const normalizedSkills = input.skills.map(normalizeScopedEntry);
          const normalizedTemplates = input.mcpTemplates.map(normalizeScopedEntry);
          if (
            !fitsEncodedBundleBudget({
              personalInstructions,
              skills: normalizedSkills,
              mcpTemplates: normalizedTemplates,
            })
          ) {
            return yield* new ProfileRoamingError({
              message: `Encoded bundle must not exceed ${MAX_ROAMING_BUNDLE_JSON_BYTES} bytes.`,
            });
          }
          const now = yield* DateTime.now;
          const next: ProfileRoamingBundle = {
            profile: targetProfile,
            revision: stored.bundle.revision + 1,
            updatedAt: now,
            source: null,
            personalInstructions,
            skills: normalizedSkills,
            mcpTemplates: normalizedTemplates,
          };
          return yield* persistManifest(next, stored.sourceRevisions ?? {}, {
            allowInactiveProfile,
          }).pipe(
            Effect.mapError((cause) =>
              cause._tag === "ProfileRoamingError"
                ? cause
                : new ProfileRoamingError({ message: cause.message }),
            ),
          );
        }),
      );
    });

    const clear = Effect.fn("ProfileRoamingService.clear")(function* (
      input: ProfileRoamingClearInput,
      options?: ProfileRoamingMutationOptions,
    ) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const allowInactiveProfile = options?.allowInactiveProfile === true;
          const targetProfile = allowInactiveProfile ? input.profile : yield* activeProfile;
          if (!allowInactiveProfile && targetProfile !== input.profile) {
            return yield* new ProfileRoamingError({
              message: `Active profile changed to '${targetProfile}'; reload before clearing '${input.profile}'.`,
            });
          }
          const stored = yield* readManifestForProfile(targetProfile);
          if (stored.bundle.revision !== input.expectedRevision) {
            return yield* new ProfileRoamingError({
              message: `Profile '${targetProfile}' changed to revision ${stored.bundle.revision}; reload before clearing.`,
            });
          }
          const now = yield* DateTime.now;
          const next: ProfileRoamingBundle = {
            profile: targetProfile,
            revision: stored.bundle.revision + 1,
            updatedAt: now,
            source: null,
            personalInstructions: "",
            skills: [],
            mcpTemplates: [],
          };
          return yield* persistManifest(next, stored.sourceRevisions ?? {}, {
            allowInactiveProfile,
          }).pipe(
            Effect.mapError((cause) =>
              cause._tag === "ProfileRoamingError"
                ? cause
                : new ProfileRoamingError({ message: cause.message }),
            ),
          );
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

          const isIdempotentRetry =
            prevSourceRevision !== undefined &&
            input.revision === prevSourceRevision &&
            stored.bundle.source?.environmentId === input.source.environmentId &&
            stored.bundle.source.revision === input.revision &&
            (stored.bundle.revision === input.expectedTargetRevision ||
              stored.bundle.revision === input.expectedTargetRevision + 1);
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

          if (stored.bundle.revision !== input.expectedTargetRevision) {
            return yield* new ProfileRoamingStalePushError({
              sourceEnvironmentId: input.source.environmentId,
              incomingRevision: input.revision,
              latestAppliedRevision: stored.bundle.revision,
            });
          }

          const hasUnsyncedLocalChanges =
            stored.bundle.revision > 0 &&
            stored.bundle.source?.environmentId !== input.source.environmentId;
          if (hasUnsyncedLocalChanges && input.allowOverwrite !== true) {
            return yield* new ProfileRoamingLocalChangesError({
              activeProfile: currentProfile,
              targetRevision: stored.bundle.revision,
            });
          }

          // Allow explicitly confirmed overwrite to reapply the last Hub revision after a
          // receiver-side edit, while still rejecting strictly older Hub revisions.
          if (
            prevSourceRevision !== undefined &&
            (input.allowOverwrite === true
              ? input.revision < prevSourceRevision
              : input.revision <= prevSourceRevision)
          ) {
            return yield* new ProfileRoamingStalePushError({
              sourceEnvironmentId: input.source.environmentId,
              incomingRevision: input.revision,
              latestAppliedRevision: prevSourceRevision,
            });
          }

          const personalInstructions = input.personalInstructions ?? "";
          yield* assertRoamingBundleHygiene({
            personalInstructions,
            skills: input.skills,
            mcpTemplates: input.mcpTemplates,
          }).pipe(Effect.mapError((cause) => new ProfileRoamingError({ message: cause.message })));
          const normalizedSkills = input.skills.map(normalizeScopedEntry);
          const normalizedTemplates = input.mcpTemplates.map(normalizeScopedEntry);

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
            personalInstructions,
            skills: normalizedSkills,
            mcpTemplates: normalizedTemplates,
          };
          yield* persistManifest(
            next,
            {
              ...sourceRevisions,
              [input.source.environmentId]: input.revision,
            },
            {
              ...(input.beforeCommit === undefined ? {} : { beforeCommit: input.beforeCommit }),
              requireLinkedEnvironments: true,
            },
          );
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

    type PeerHttpOutcome =
      | { readonly kind: "ok"; readonly status: number; readonly text: string }
      | { readonly kind: "redirect"; readonly status: number }
      | { readonly kind: "too_large" }
      | { readonly kind: "unreachable" };

    // Scope each outbound request via HttpClient.withScope so header-only refusals (redirects,
    // oversized Content-Length) immediately abort the transport and close the response body.
    const executePeerRequest = (
      environmentId: EnvironmentId,
      peerUrl: string,
      request: HttpClientRequest.HttpClientRequest,
    ): Effect.Effect<PeerHttpOutcome> =>
      Effect.scoped(
        peerHttpClient.execute(request).pipe(
          Effect.flatMap((response) =>
            Effect.gen(function* () {
              const expiry = parseExpiryHeader(response.headers[LINK_EXPIRY_HEADER]);
              if (Option.isSome(expiry)) {
                yield* peerLinks.recordExpiry(environmentId, expiry.value);
              }
              if (response.status >= 300 && response.status < 400) {
                return { kind: "redirect", status: response.status } satisfies PeerHttpOutcome;
              }
              const body = yield* readBoundedResponseText(response, MAX_PEER_RESPONSE_BYTES).pipe(
                Effect.result,
              );
              if (body._tag === "Failure") {
                return body.failure === "too_large"
                  ? ({ kind: "too_large" } satisfies PeerHttpOutcome)
                  : ({
                      kind: "ok",
                      status: response.status,
                      text: "",
                    } satisfies PeerHttpOutcome);
              }
              return {
                kind: "ok",
                status: response.status,
                text: body.success,
              } satisfies PeerHttpOutcome;
            }),
          ),
        ),
      ).pipe(
        Effect.timeout(PeerLinks.probeTimeout(peerUrl)),
        Effect.orElseSucceed((): PeerHttpOutcome => ({ kind: "unreachable" })),
      );

    const push = Effect.fn("ProfileRoamingService.push")(function* (
      input: ProfileRoamingPushInput,
    ) {
      const state = yield* get();
      const { bundle } = state;
      const refusal = (
        reason: ProfileRoamingPushRefusalReason,
        message: string,
        targetRevision?: number,
      ): ProfileRoamingPushResult => ({
        ok: false,
        profile: bundle.profile,
        revision: bundle.revision,
        ...(targetRevision === undefined ? {} : { targetRevision }),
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

      if (bundle.revision !== input.expectedRevision) {
        return refusal(
          "stale_revision",
          `Profile '${bundle.profile}' changed to revision ${bundle.revision}; reload before pushing.`,
        );
      }

      const hygieneCheck = yield* assertRoamingBundleHygiene(bundle).pipe(Effect.result);
      if (hygieneCheck._tag === "Failure") {
        return refusal("rejected", hygieneCheck.failure.message);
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
      const hubEnvironmentId = EnvironmentId.make(descriptor.environmentId);

      // Probe target's active profile, revision, and origin before uploading the bundle so
      // receiver-side local edits require explicit confirmation bound to that exact revision.
      const statusOutcome = yield* executePeerRequest(
        input.environmentId,
        resolved.url,
        HttpClientRequest.get(`${resolved.url}${PEER_LINK_PROFILE_BUNDLE_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${resolved.token}`,
          }),
        ),
      );
      if (statusOutcome.kind === "unreachable") {
        const message = `Could not reach ${resolved.link.label} to check profile '${bundle.profile}'.`;
        yield* peerLinks.recordOutcome(input.environmentId, { error: message });
        return refusal("unreachable", message);
      }
      if (statusOutcome.kind === "redirect") {
        return refusal(
          "rejected",
          `${resolved.link.label} attempted a redirect on the profile roaming endpoint.`,
        );
      }
      if (statusOutcome.kind === "too_large") {
        return refusal(
          "rejected",
          `${resolved.link.label} returned an oversized profile roaming response.`,
        );
      }
      if (statusOutcome.status !== 200) {
        const parsed = decodeRefusalJson(statusOutcome.text);
        const errorCode = Option.isSome(parsed) ? parsed.value.error : undefined;
        const peerMessage = Option.isSome(parsed) ? parsed.value.message : undefined;
        return refusal(
          mapRemoteRefusalReason(statusOutcome.status, errorCode),
          peerMessage ?? `${resolved.link.label} refused the profile roaming status check.`,
        );
      }
      const remoteStatus = yield* decodeStatusResponse(statusOutcome.text).pipe(Effect.result);
      if (remoteStatus._tag === "Failure") {
        return refusal(
          "incompatible",
          `${resolved.link.label} returned an unrecognized roaming status response.`,
        );
      }
      if (remoteStatus.success.profile !== bundle.profile) {
        return refusal(
          "profile_mismatch",
          `Target environment is on profile '${remoteStatus.success.profile}', not '${bundle.profile}'.`,
        );
      }

      if (
        input.expectedTargetRevision !== undefined &&
        remoteStatus.success.revision !== input.expectedTargetRevision
      ) {
        return refusal(
          "stale_revision",
          `${resolved.link.label} changed to revision ${remoteStatus.success.revision}; review before pushing.`,
          remoteStatus.success.revision,
        );
      }

      const targetHasUnsyncedEdits =
        remoteStatus.success.revision > 0 &&
        remoteStatus.success.sourceEnvironmentId !== hubEnvironmentId;
      if (targetHasUnsyncedEdits) {
        if (input.forceOverwrite !== true || input.expectedTargetRevision === undefined) {
          return refusal(
            "target_has_local_edits",
            `${resolved.link.label} has local edits at revision ${remoteStatus.success.revision}; confirm overwrite to replace them.`,
            remoteStatus.success.revision,
          );
        }
      }

      const expectedTargetRevision = input.expectedTargetRevision ?? remoteStatus.success.revision;
      const bodyJson = yield* encodePushBody({
        profile: bundle.profile,
        revision: bundle.revision,
        expectedTargetRevision,
        ...(input.forceOverwrite === true ? { allowOverwrite: true } : {}),
        sourceEnvironmentId: hubEnvironmentId,
        personalInstructions: bundle.personalInstructions,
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

      const pushOutcome = yield* executePeerRequest(
        input.environmentId,
        resolved.url,
        HttpClientRequest.post(`${resolved.url}${PEER_LINK_PROFILE_BUNDLE_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${resolved.token}`,
            "content-type": "application/json",
          }),
          HttpClientRequest.bodyText(bodyJson, "application/json"),
        ),
      );

      if (pushOutcome.kind === "unreachable") {
        const message = `Could not reach ${resolved.link.label} to push profile '${bundle.profile}'.`;
        yield* peerLinks.recordOutcome(input.environmentId, { error: message });
        return refusal("unreachable", message);
      }
      if (pushOutcome.kind === "redirect") {
        return refusal(
          "rejected",
          `${resolved.link.label} attempted a redirect on the profile roaming endpoint.`,
        );
      }
      if (pushOutcome.kind === "too_large") {
        return refusal(
          "rejected",
          `${resolved.link.label} returned an oversized profile roaming response.`,
        );
      }

      if (pushOutcome.status !== 200) {
        const parsed = decodeRefusalJson(pushOutcome.text);
        const errorCode = Option.isSome(parsed) ? parsed.value.error : undefined;
        const peerMessage = Option.isSome(parsed) ? parsed.value.message : undefined;
        const peerTargetRevision = Option.isSome(parsed) ? parsed.value.targetRevision : undefined;
        const reason = mapRemoteRefusalReason(pushOutcome.status, errorCode);
        return refusal(
          reason,
          peerMessage ?? `${resolved.link.label} refused the profile roaming bundle.`,
          peerTargetRevision,
        );
      }

      const decoded = yield* decodePushResponse(pushOutcome.text).pipe(Effect.result);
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
      inspectHygiene,
      getActiveProjection,
      subscribeChanges,
      save,
      clear,
      applyReceivedBundle,
      push,
    });
  }),
);
