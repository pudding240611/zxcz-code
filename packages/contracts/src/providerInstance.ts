import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ForwardCompatibleOptional, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";

const PROVIDER_SLUG_MAX_CHARS = 64;
const PROVIDER_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENVIRONMENT_VARIABLE_NAME_MAX_CHARS = 128;
const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const slugSchema = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROVIDER_SLUG_MAX_CHARS),
  Schema.isPattern(PROVIDER_SLUG_PATTERN),
);

export const ProviderDriverKind = slugSchema.pipe(Schema.brand("ProviderDriverKind"));
export type ProviderDriverKind = typeof ProviderDriverKind.Type;

export const isProviderDriverKind = Schema.is(ProviderDriverKind);

export const ProviderInstanceId = slugSchema.pipe(Schema.brand("ProviderInstanceId"));
export type ProviderInstanceId = typeof ProviderInstanceId.Type;

export const ProviderUsageAccess = Schema.Literals(["allow", "deny"]);
export type ProviderUsageAccess = typeof ProviderUsageAccess.Type;

export const ProviderBillingKind = Schema.Literals(["subscription", "balance_relay"]);
export type ProviderBillingKind = typeof ProviderBillingKind.Type;

export const ProviderRoutingPriority = Schema.Int.check(
  Schema.isBetween({ minimum: -100, maximum: 100 }),
);
export type ProviderRoutingPriority = typeof ProviderRoutingPriority.Type;

export function providerSupportsUsageHistory(driver: ProviderDriverKind): boolean {
  return [
    "antigravity",
    "claudeAgent",
    "codex",
    "cursor",
    "grok",
    "muse",
    "opencode",
    "pi",
  ].includes(driver);
}

export const ProviderQuotaMode = Schema.Literals([
  "off",
  "local_estimate",
  "provider_reported",
  "linked_source",
]);
export type ProviderQuotaMode = typeof ProviderQuotaMode.Type;

export function providerQuotaModes(driver: ProviderDriverKind): readonly ProviderQuotaMode[] {
  switch (driver) {
    case "antigravity":
      return ["off", "local_estimate", "provider_reported"];
    case "codex":
    case "claudeAgent":
      return ["off", "provider_reported", "linked_source"];
    case "cursor":
    case "grok":
    case "muse":
    case "opencode":
      return ["off", "provider_reported"];
    default:
      return ["off"];
  }
}

export function resolveProviderQuotaMode(
  driver: ProviderDriverKind,
  mode: string | undefined,
  endpoint?: string,
): ProviderQuotaMode {
  const supported = providerQuotaModes(driver);
  if (mode !== undefined) return supported.find((candidate) => candidate === mode) ?? "off";
  if ((driver === "codex" || driver === "claudeAgent") && endpoint) return "linked_source";
  return driver !== "antigravity" && supported.includes("provider_reported")
    ? "provider_reported"
    : "off";
}

export function resolveProviderBillingKind(
  config: Pick<ProviderInstanceConfig, "billingKind" | "config"> | undefined,
  driver: ProviderDriverKind,
): ProviderBillingKind {
  if (config?.billingKind === "subscription" || config?.billingKind === "balance_relay") {
    return config.billingKind;
  }
  if (
    driver === "antigravity" &&
    config?.config !== null &&
    typeof config?.config === "object" &&
    !Array.isArray(config.config)
  ) {
    const authMethod = (config.config as { readonly authMethod?: unknown }).authMethod;
    if (authMethod === "gemini-api-key" || authMethod === "agent-platform") {
      return "balance_relay";
    }
  }
  return "subscription";
}

export const ProviderInstanceEnvironmentVariableName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ENVIRONMENT_VARIABLE_NAME_MAX_CHARS),
  Schema.isPattern(ENVIRONMENT_VARIABLE_NAME_PATTERN),
);
export type ProviderInstanceEnvironmentVariableName =
  typeof ProviderInstanceEnvironmentVariableName.Type;

const ProviderInstanceEnvironmentVariableValue = Schema.Struct({
  name: ProviderInstanceEnvironmentVariableName,
  value: Schema.Union([Schema.String, SecretReference]),
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});

// A reference is encoded beside an empty value so older servers and clients still decode it.
const StoredProviderInstanceEnvironmentVariable = Schema.Struct({
  name: ProviderInstanceEnvironmentVariableName,
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
  secret: Schema.optionalKey(SecretReference),
});

export const ProviderInstanceEnvironmentVariable = StoredProviderInstanceEnvironmentVariable.pipe(
  Schema.decodeTo(
    Schema.toType(ProviderInstanceEnvironmentVariableValue),
    SchemaTransformation.transform<
      typeof ProviderInstanceEnvironmentVariableValue.Type,
      typeof StoredProviderInstanceEnvironmentVariable.Type
    >({
      decode: ({ secret, ...variable }) =>
        secret === undefined ? variable : { ...variable, value: secret, sensitive: true },
      encode: ({ value, ...variable }) =>
        typeof value === "string"
          ? { ...variable, value }
          : { ...variable, value: "", secret: value },
    }),
  ),
);
export type ProviderInstanceEnvironmentVariable = typeof ProviderInstanceEnvironmentVariable.Type;

export const ProviderInstanceEnvironment = Schema.Array(ProviderInstanceEnvironmentVariable);
export type ProviderInstanceEnvironment = typeof ProviderInstanceEnvironment.Type;

/** What drivers receive: every secret reference has been read into a plain value. */
export type ResolvedProviderInstanceEnvironment = ReadonlyArray<
  Omit<ProviderInstanceEnvironmentVariable, "value"> & { readonly value: string }
>;

/** Drivers decode their own config; unknown-driver envelopes round-trip verbatim across versions. */
export const ProviderInstanceConfig = Schema.Struct({
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  environment: Schema.optionalKey(ProviderInstanceEnvironment),
  enabled: Schema.optionalKey(Schema.Boolean),
  usageAccess: ForwardCompatibleOptional(ProviderUsageAccess),
  billingKind: ForwardCompatibleOptional(ProviderBillingKind),
  autoRedeemResetCredits: Schema.optionalKey(Schema.Boolean),
  routingPriority: Schema.optionalKey(ProviderRoutingPriority),
  // Preserve unknown modes across versions and let the policy treat them as Off.
  quotaMode: Schema.optionalKey(TrimmedNonEmptyString),
  linkedUsageSourceId: Schema.optionalKey(UsageLimitSourceId),
  linkedUsageSourceEndpoint: Schema.optionalKey(TrimmedNonEmptyString),
  linkedUsageSourceAccount: Schema.optionalKey(
    Schema.Struct({
      email: Schema.optional(TrimmedNonEmptyString),
      workspaceId: Schema.optional(TrimmedNonEmptyString),
      profileId: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  linkedUsageSourceInvalidated: Schema.optionalKey(Schema.Literals(["missing", "changed"])),
  config: Schema.optionalKey(Schema.Unknown),
});
export type ProviderInstanceConfig = typeof ProviderInstanceConfig.Type;

export const ProviderInstanceMutation = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("create"),
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  }),
  Schema.Struct({
    operation: Schema.Literal("upsert"),
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  }),
  Schema.Struct({
    operation: Schema.Literal("remove"),
    instanceId: ProviderInstanceId,
  }),
  Schema.Struct({
    operation: Schema.Literal("usagePolicy"),
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    usageAccess: Schema.optionalKey(ProviderUsageAccess),
    billingKind: Schema.optionalKey(Schema.NullOr(ProviderBillingKind)),
    autoRedeemResetCredits: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    routingPriority: Schema.optionalKey(Schema.NullOr(ProviderRoutingPriority)),
    quotaMode: Schema.optionalKey(ProviderQuotaMode),
    linkedUsageSourceId: Schema.optionalKey(Schema.NullOr(UsageLimitSourceId)),
  }),
]);
export type ProviderInstanceMutation = typeof ProviderInstanceMutation.Type;

export const ProviderInstanceConfigMap = Schema.Record(ProviderInstanceId, ProviderInstanceConfig);
export type ProviderInstanceConfigMap = typeof ProviderInstanceConfigMap.Type;

/** Driver-kind ids keep stored selections routable without migration. */
export const defaultInstanceIdForDriver = (driver: ProviderDriverKind): ProviderInstanceId =>
  ProviderInstanceId.make(driver);
