import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { EnvironmentProfileId } from "./environmentProfile.ts";

/** Peer-link HTTP route receiving an explicit Hub-pushed roaming bundle for the active profile. */
export const PEER_LINK_PROFILE_BUNDLE_ROUTE = "/api/links/profile/bundle" as const;

const MAX_ROAMING_SKILLS = 32;
const MAX_ROAMING_SKILL_CONTENT_BYTES = 64 * 1024;
const MAX_ROAMING_MCP_TEMPLATES = 16;
const MAX_ROAMING_REQUIRED_ENV_VARS = 8;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SECRET_QUERY_KEY_PATTERN =
  /(?:token|secret|key|auth|password|passwd|pwd|sig|signature|credential|bearer|cookie|session)/iu;

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

export const isValidNonSecretMcpUrl = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || trimmed !== raw) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const allowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()));
  if (!allowedProtocol) return false;
  if (parsed.username.length > 0 || parsed.password.length > 0) return false;
  if (parsed.hash.length > 0) return false;
  for (const [key] of parsed.searchParams) {
    if (SECRET_QUERY_KEY_PATTERN.test(key)) return false;
  }
  return true;
};

const hasUniqueStrings = (values: ReadonlyArray<string>): boolean =>
  new Set(values).size === values.length;

const hasUniqueSlugs = (items: ReadonlyArray<{ readonly slug: string }>): boolean =>
  new Set(items.map((item) => item.slug)).size === items.length;

export const RoamingEntrySlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/u),
);
export type RoamingEntrySlug = typeof RoamingEntrySlug.Type;

export const RoamingEnvVarName = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/u));
export type RoamingEnvVarName = typeof RoamingEnvVarName.Type;

export const RoamingNonSecretMcpUrl = Schema.String.check(
  Schema.makeFilter(isValidNonSecretMcpUrl, {
    title: "Non-secret HTTPS or loopback MCP URL",
    description:
      "Must be an https:// (or loopback http://) URL without embedded credentials, fragments, or secret-named query parameters.",
  }),
);
export type RoamingNonSecretMcpUrl = typeof RoamingNonSecretMcpUrl.Type;

export const RoamingSkillContent = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      value.trim().length > 0 &&
      !value.includes("\0") &&
      utf8ByteLength(value) <= MAX_ROAMING_SKILL_CONTENT_BYTES,
    {
      title: "Approved skill Markdown content",
      description: `Non-empty UTF-8 Markdown up to ${MAX_ROAMING_SKILL_CONTENT_BYTES} bytes with no NUL bytes.`,
    },
  ),
);

export const RoamingSkill = Schema.Struct({
  slug: RoamingEntrySlug,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: TrimmedString.check(Schema.isMaxLength(240)),
  content: RoamingSkillContent,
});
export type RoamingSkill = typeof RoamingSkill.Type;

export const RoamingMcpTemplate = Schema.Struct({
  slug: RoamingEntrySlug,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  description: TrimmedString.check(Schema.isMaxLength(240)),
  transport: Schema.Literal("http"),
  url: RoamingNonSecretMcpUrl,
  requiredEnvVars: Schema.Array(RoamingEnvVarName).check(
    Schema.isMaxLength(MAX_ROAMING_REQUIRED_ENV_VARS),
    Schema.makeFilter(hasUniqueStrings, {
      title: "Unique environment variable names",
    }),
  ),
});
export type RoamingMcpTemplate = typeof RoamingMcpTemplate.Type;

export const RoamingSkillList = Schema.Array(RoamingSkill).check(
  Schema.isMaxLength(MAX_ROAMING_SKILLS),
  Schema.makeFilter(hasUniqueSlugs, { title: "Unique skill slugs" }),
);

export const RoamingMcpTemplateList = Schema.Array(RoamingMcpTemplate).check(
  Schema.isMaxLength(MAX_ROAMING_MCP_TEMPLATES),
  Schema.makeFilter(hasUniqueSlugs, { title: "Unique MCP template slugs" }),
);

export const ProfileRoamingSource = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
});
export type ProfileRoamingSource = typeof ProfileRoamingSource.Type;

export const ProfileRoamingBundle = Schema.Struct({
  profile: EnvironmentProfileId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: Schema.NullOr(Schema.DateTimeUtc),
  source: Schema.NullOr(ProfileRoamingSource),
  skills: RoamingSkillList,
  mcpTemplates: RoamingMcpTemplateList,
});
export type ProfileRoamingBundle = typeof ProfileRoamingBundle.Type;

export const ProfileRoamingState = Schema.Struct({
  bundle: ProfileRoamingBundle,
  skillsDirectory: TrimmedNonEmptyString,
});
export type ProfileRoamingState = typeof ProfileRoamingState.Type;

export const ProfileRoamingSaveInput = Schema.Struct({
  skills: RoamingSkillList,
  mcpTemplates: RoamingMcpTemplateList,
});
export type ProfileRoamingSaveInput = typeof ProfileRoamingSaveInput.Type;

export const ProfileRoamingPushInput = Schema.Struct({
  environmentId: EnvironmentId,
});
export type ProfileRoamingPushInput = typeof ProfileRoamingPushInput.Type;

export const ProfileRoamingPushRefusalReason = Schema.Literals([
  "disabled",
  "unknown_link",
  "insufficient_access",
  "incompatible",
  "profile_mismatch",
  "mode_limit_exceeded",
  "unreachable",
  "rejected",
]);
export type ProfileRoamingPushRefusalReason = typeof ProfileRoamingPushRefusalReason.Type;

export const ProfileRoamingPushResult = Schema.Struct({
  ok: Schema.Boolean,
  profile: EnvironmentProfileId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  skillCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  mcpTemplateCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.NullOr(ProfileRoamingPushRefusalReason),
  message: Schema.NullOr(Schema.String),
});
export type ProfileRoamingPushResult = typeof ProfileRoamingPushResult.Type;

export const PeerLinkProfileBundlePushBody = Schema.Struct({
  profile: EnvironmentProfileId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sourceEnvironmentId: EnvironmentId,
  skills: RoamingSkillList,
  mcpTemplates: RoamingMcpTemplateList,
});
export type PeerLinkProfileBundlePushBody = typeof PeerLinkProfileBundlePushBody.Type;

export const PeerLinkProfileBundlePushResponse = Schema.Struct({
  profile: EnvironmentProfileId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  appliedAt: Schema.DateTimeUtc,
  skillCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  mcpTemplateCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type PeerLinkProfileBundlePushResponse = typeof PeerLinkProfileBundlePushResponse.Type;

export class ProfileRoamingError extends Schema.TaggedError<ProfileRoamingError>()(
  "ProfileRoamingError",
  {
    message: Schema.String,
  },
) {}
