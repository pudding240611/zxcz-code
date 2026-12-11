import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * Environment profile slug (e.g. `personal`, `work`, or a custom lowercase identifier).
 * Memory storage, search, and private recall stay scoped to the active profile.
 */
export const DEFAULT_ENVIRONMENT_PROFILE = "personal" as const;

export const EnvironmentProfileId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,31}$/u),
);
export type EnvironmentProfileId = typeof EnvironmentProfileId.Type;

export const DEFAULT_ENVIRONMENT_PROFILE_SETTINGS = {
  profile: DEFAULT_ENVIRONMENT_PROFILE,
} as const;

export const EnvironmentProfileSettings = Schema.Struct({
  profile: EnvironmentProfileId.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ENVIRONMENT_PROFILE)),
  ),
});
export type EnvironmentProfileSettings = typeof EnvironmentProfileSettings.Type;

export const EnvironmentProfileSettingsPatch = Schema.Struct({
  profile: Schema.optionalKey(EnvironmentProfileId),
});
export type EnvironmentProfileSettingsPatch = typeof EnvironmentProfileSettingsPatch.Type;
