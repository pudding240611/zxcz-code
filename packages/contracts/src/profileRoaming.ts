import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas.ts";
import { EnvironmentProfileId } from "./environmentProfile.ts";

/** Peer-link HTTP route receiving an explicit Hub-pushed roaming bundle for the active profile. */
export const PEER_LINK_PROFILE_BUNDLE_ROUTE = "/api/links/profile/bundle" as const;

const MAX_ROAMING_SKILLS = 32;
const MAX_ROAMING_SKILL_CONTENT_BYTES = 64 * 1024;
const MAX_ROAMING_MCP_TEMPLATES = 16;
const MAX_ROAMING_REQUIRED_ENV_VARS = 8;

/** Shared UTF-8 JSON budget enforced on both local save and Hub-to-peer HTTP push. */
export const MAX_ROAMING_BUNDLE_JSON_BYTES = 2 * 1024 * 1024;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const OBVIOUS_SECRET_PATH_PATTERN =
  /(?:^|\/)(?:sk-[a-z0-9_-]{8,}|gh[po]_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|xox[bp]-[a-z0-9-]{10,}|AIza[a-z0-9_-]{12,})(?:\/|$)/iu;

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

const DOT_SEGMENT_PATTERN = /(?:^|\/)\.\.?(?:\/|$)/u;
const UNAMBIGUOUS_HTTP_URL_PATTERN = /^https?:\/\/([^/?#\\]+)(\/[^?#\\]*)?$/iu;
const CONTROL_OR_BACKSLASH_PATTERN = /[\u0000-\u001f\u007f\\]/u;

const decodePathnamePasses = (pathname: string): ReadonlyArray<string> | null => {
  const seen = [pathname];
  let current = pathname;
  for (let pass = 0; pass < 3; pass += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (decoded === current) return seen;
    seen.push(decoded);
    current = decoded;
  }
  // Reject paths that still have further percent-encoded layers after 3 passes.
  try {
    if (decodeURIComponent(current) !== current) return null;
  } catch {
    return null;
  }
  return seen;
};

export const isValidNonSecretMcpUrl = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || trimmed !== raw) return false;
  if (CONTROL_OR_BACKSLASH_PATTERN.test(trimmed)) return false;
  if (trimmed.includes("?") || trimmed.includes("#")) return false;
  const match = UNAMBIGUOUS_HTTP_URL_PATTERN.exec(trimmed);
  if (match === null) return false;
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
  if (parsed.search.length > 0 || parsed.hash.length > 0) return false;
  const rawPath = match[2] ?? "/";
  // Reject any URL whose path WHATWG parsing rewrote (e.g. collapsed dot segments).
  if (parsed.pathname !== rawPath) return false;
  const decodedPaths = decodePathnamePasses(rawPath);
  if (decodedPaths === null) return false;
  if (
    decodedPaths.some(
      (candidate) =>
        CONTROL_OR_BACKSLASH_PATTERN.test(candidate) ||
        DOT_SEGMENT_PATTERN.test(candidate) ||
        OBVIOUS_SECRET_PATH_PATTERN.test(candidate),
    )
  ) {
    return false;
  }
  return true;
};

const hasUniqueStrings = (values: ReadonlyArray<string>): boolean =>
  new Set(values).size === values.length;

const hasUniqueSlugs = (items: ReadonlyArray<{ readonly slug: string }>): boolean =>
  new Set(items.map((item) => item.slug)).size === items.length;

const fitsEncodedBundleBudget = (bundle: {
  readonly skills: ReadonlyArray<unknown>;
  readonly mcpTemplates: ReadonlyArray<unknown>;
}): boolean =>
  utf8ByteLength(
    JSON.stringify({
      skills: bundle.skills,
      mcpTemplates: bundle.mcpTemplates,
    }),
  ) <= MAX_ROAMING_BUNDLE_JSON_BYTES;

export const RoamingEntrySlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/u),
);
export type RoamingEntrySlug = typeof RoamingEntrySlug.Type;

export const RoamingEnvVarName = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/u));
export type RoamingEnvVarName = typeof RoamingEnvVarName.Type;

export const RoamingNonSecretMcpUrl = Schema.String.check(
  Schema.makeFilter(isValidNonSecretMcpUrl, {
    title: "HTTPS or loopback MCP endpoint URL",
    description:
      "Must be an https:// (or loopback http://) endpoint URL without credentials, query strings, or fragments.",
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
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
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
});
export type ProfileRoamingState = typeof ProfileRoamingState.Type;

export const ProfileRoamingGetInput = Schema.Struct({
  /** Client-only cache key so switching active profiles on any device triggers a fresh query. */
  profile: Schema.optionalKey(EnvironmentProfileId),
});
export type ProfileRoamingGetInput = typeof ProfileRoamingGetInput.Type;

export const ProfileRoamingSaveInput = Schema.Struct({
  profile: EnvironmentProfileId,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  skills: RoamingSkillList,
  mcpTemplates: RoamingMcpTemplateList,
}).check(
  Schema.makeFilter(fitsEncodedBundleBudget, {
    title: "Profile roaming bundle size limit",
    description: `Encoded bundle must not exceed ${MAX_ROAMING_BUNDLE_JSON_BYTES} bytes.`,
  }),
);
export type ProfileRoamingSaveInput = typeof ProfileRoamingSaveInput.Type;

export const ProfileRoamingClearInput = Schema.Struct({
  profile: EnvironmentProfileId,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type ProfileRoamingClearInput = typeof ProfileRoamingClearInput.Type;

export const ProfileRoamingPushInput = Schema.Struct({
  profile: EnvironmentProfileId,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  environmentId: EnvironmentId,
  expectedTargetRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  forceOverwrite: Schema.optionalKey(Schema.Boolean),
});
export type ProfileRoamingPushInput = typeof ProfileRoamingPushInput.Type;

export const ProfileRoamingPushRefusalReason = Schema.Literals([
  "disabled",
  "unknown_link",
  "insufficient_access",
  "incompatible",
  "profile_mismatch",
  "stale_revision",
  "target_has_local_edits",
  "mode_limit_exceeded",
  "unreachable",
  "rejected",
]);
export type ProfileRoamingPushRefusalReason = typeof ProfileRoamingPushRefusalReason.Type;

export const ProfileRoamingPushResult = Schema.Struct({
  ok: Schema.Boolean,
  profile: EnvironmentProfileId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  targetRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  skillCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  mcpTemplateCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reason: Schema.NullOr(ProfileRoamingPushRefusalReason),
  message: Schema.NullOr(Schema.String),
});
export type ProfileRoamingPushResult = typeof ProfileRoamingPushResult.Type;

export const PeerLinkProfileBundleStatusResponse = Schema.Struct({
  profile: EnvironmentProfileId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sourceEnvironmentId: Schema.NullOr(EnvironmentId),
});
export type PeerLinkProfileBundleStatusResponse = typeof PeerLinkProfileBundleStatusResponse.Type;

export const PeerLinkProfileBundlePushBody = Schema.Struct({
  profile: EnvironmentProfileId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  expectedTargetRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  allowOverwrite: Schema.optionalKey(Schema.Boolean),
  sourceEnvironmentId: EnvironmentId,
  skills: RoamingSkillList,
  mcpTemplates: RoamingMcpTemplateList,
}).check(
  Schema.makeFilter(fitsEncodedBundleBudget, {
    title: "Profile roaming push payload size limit",
    description: `Encoded bundle must not exceed ${MAX_ROAMING_BUNDLE_JSON_BYTES} bytes.`,
  }),
);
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
