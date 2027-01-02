import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  ProviderBillingKind,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderRoutingPriority,
} from "./providerInstance.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { SignInUrl } from "./providerSetup.ts";

export const QuotaDiagnostics = Schema.Struct({
  lastSuccessAt: Schema.optionalKey(IsoDateTime),
  nextAttemptAt: Schema.optionalKey(IsoDateTime),
  failureStatus: Schema.optionalKey(Schema.Literals(["probeFailed", "unsupported"])),
});

const UsageLimitDiagnosticCode = Schema.Literals([
  "antigravity_cli_missing",
  "antigravity_cli_unsupported",
  "antigravity_sign_in_required",
  "antigravity_oauth_required",
  "antigravity_account_verification_required",
  "antigravity_usage_failed",
]);

/** Stable per-provider ids let sparse updates merge with full probes. */
export const ServerProviderUsageWindow = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  label: TrimmedNonEmptyString,
  /** When present, this limit applies only to these provider model IDs. */
  modelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  providerIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  usedPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  resetsAt: Schema.optional(IsoDateTime),
  windowDurationMins: Schema.optional(NonNegativeInt),
});
export type ServerProviderUsageWindow = typeof ServerProviderUsageWindow.Type;

/** One kind of banked reset, such as Claude's weekly reset or its Fable-only reset. */
export const ServerProviderResetCreditOption = Schema.Struct({
  creditId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  availableCount: NonNegativeInt,
  expiresAt: Schema.optional(IsoDateTime),
  /** Usage window ids cleared by this grant, or `"*"` for a full reset. */
  windowIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type ServerProviderResetCreditOption = typeof ServerProviderResetCreditOption.Type;

export const ServerProviderResetCredits = Schema.Struct({
  availableCount: NonNegativeInt,
  nextExpiresAt: Schema.optional(IsoDateTime),
  /** Pins hub redemption to the displayed credit, including retries from another client. */
  nextCreditId: Schema.optional(TrimmedNonEmptyString),
  /** Present when resets differ in what they refill; redeem one by its `creditId`. */
  options: Schema.optional(ForwardCompatibleArray(ServerProviderResetCreditOption)),
});
export type ServerProviderResetCredits = typeof ServerProviderResetCredits.Type;

/** Clear bars for unavailable accounts; retain last good bars after a failed probe. */
export const ServerProviderUsageLimits = Schema.Struct({
  checkedAt: IsoDateTime,
  windows: ForwardCompatibleArray(ServerProviderUsageWindow),
  /** A $0 monthly spend cap has no percentage, so it cannot be a window. */
  zeroSpendCap: Schema.optional(Schema.Boolean),
  credentialFingerprint: Schema.optional(TrimmedNonEmptyString),
  resetCredits: Schema.optional(ServerProviderResetCredits),
  externalUsage: Schema.optional(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      url: TrimmedNonEmptyString,
    }),
  ),
  unavailable: Schema.optional(
    Schema.Struct({
      reason: Schema.Literals(["unsupported", "probeFailed"]),
      message: Schema.optional(TrimmedNonEmptyString),
      diagnosticCode: ForwardCompatibleOptional(UsageLimitDiagnosticCode),
      actionUrl: ForwardCompatibleOptional(SignInUrl),
    }),
  ),
});
export type ServerProviderUsageLimits = typeof ServerProviderUsageLimits.Type;

const UsageEstimatePercent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

export const ServerProviderUsageEstimate = Schema.Struct({
  scope: Schema.Literal("environment_local"),
  state: Schema.Literals(["calibrating", "estimated", "exhausted"]),
  usedPercent: Schema.optionalKey(UsageEstimatePercent),
  minPercent: Schema.optionalKey(UsageEstimatePercent),
  maxPercent: Schema.optionalKey(UsageEstimatePercent),
  confidence: Schema.Literals(["low", "medium"]),
  localTokens: NonNegativeInt,
  localCalls: NonNegativeInt,
  calibrationCycles: NonNegativeInt,
  modelFamily: Schema.optionalKey(TrimmedNonEmptyString),
  reset: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("unknown") }),
    Schema.Struct({ kind: Schema.Literal("direct"), retryAfterAt: IsoDateTime }),
    Schema.Struct({ kind: Schema.Literal("estimated"), estimatedResetAt: IsoDateTime }),
  ]),
  updatedAt: IsoDateTime,
});
export type ServerProviderUsageEstimate = typeof ServerProviderUsageEstimate.Type;

/** Partial updates merge windows by id; omitted windows remain unchanged. */
export const ProviderUsageLimitsUpdate = Schema.Struct({
  windows: Schema.Array(ServerProviderUsageWindow),
});
export type ProviderUsageLimitsUpdate = typeof ProviderUsageLimitsUpdate.Type;

export const UsageLimitSourceAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  /** Upstream CPA quota issuer when distinct from `driver` (for example `devin`). */
  issuer: Schema.optionalKey(TrimmedNonEmptyString),
  email: Schema.optional(TrimmedNonEmptyString),
  plan: Schema.optional(TrimmedNonEmptyString),
  workspaceId: Schema.optional(TrimmedNonEmptyString),
  /** The models the hub routes to this account. */
  models: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  usageLimits: ServerProviderUsageLimits,
  lastKnownLimits: Schema.optionalKey(ServerProviderUsageLimits),
});
export type UsageLimitSourceAccount = typeof UsageLimitSourceAccount.Type;

const FiniteNumber = Schema.Number.check(Schema.isFinite());

export const HttpQuotaAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  remainingBalanceUsd: Schema.optional(FiniteNumber),
  totalBalanceUsd: Schema.optional(FiniteNumber),
  windows: Schema.Array(
    Schema.Struct({
      id: ServerProviderUsageWindow.fields.id,
      kind: ServerProviderUsageWindow.fields.kind,
      label: ServerProviderUsageWindow.fields.label,
      usedPercent: ServerProviderUsageWindow.fields.usedPercent,
      resetsAt: ServerProviderUsageWindow.fields.resetsAt,
    }),
  ),
});

export const HttpQuotaResponse = Schema.Struct({
  version: Schema.Literal(1),
  accounts: Schema.Array(HttpQuotaAccount),
});

export const UsageLimitSourceSnapshot = Schema.Struct({
  id: UsageLimitSourceId,
  kind: Schema.Literals(["cliproxy", "http"]),
  label: TrimmedNonEmptyString,
  /** Origin of the hub, which also serves the agents sent through it. */
  origin: Schema.optional(TrimmedNonEmptyString),
  /** Origin and base path of the hub, which tell apart hubs served from one origin. */
  endpoint: Schema.optional(TrimmedNonEmptyString),
  checkedAt: IsoDateTime,
  paused: Schema.optionalKey(Schema.Boolean),
  pending: Schema.optionalKey(Schema.Boolean),
  routeCoverageUnknown: Schema.optionalKey(Schema.Boolean),
  routableAccountCount: Schema.optionalKey(NonNegativeInt),
  disabledAccountCount: Schema.optionalKey(NonNegativeInt),
  diagnostics: Schema.optionalKey(QuotaDiagnostics),
  accounts: ForwardCompatibleArray(UsageLimitSourceAccount),
  staleAccounts: Schema.optionalKey(ForwardCompatibleArray(UsageLimitSourceAccount)),
  quotaAccounts: Schema.optional(ForwardCompatibleArray(HttpQuotaAccount)),
  /** Hub provider names of enabled accounts that zxcz Code cannot read. */
  unreadProviders: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Models advertised by those accounts, or null if any of their model lists could not be read. */
  unreadModels: Schema.optional(Schema.NullOr(Schema.Array(TrimmedNonEmptyString))),
  error: Schema.optional(TrimmedNonEmptyString),
});
export type UsageLimitSourceSnapshot = typeof UsageLimitSourceSnapshot.Type;

export const UsageLimitSourceSnapshots = ForwardCompatibleArray(UsageLimitSourceSnapshot);
export type UsageLimitSourceSnapshots = typeof UsageLimitSourceSnapshots.Type;

export const UsageLimitSourceConsumeResetCreditInput = Schema.Struct({
  sourceId: UsageLimitSourceId,
  accountId: TrimmedNonEmptyString,
  creditId: TrimmedNonEmptyString,
});
export type UsageLimitSourceConsumeResetCreditInput =
  typeof UsageLimitSourceConsumeResetCreditInput.Type;

export const ProviderConsumeResetCreditInput = Schema.Union([
  Schema.Struct({
    instanceId: ProviderInstanceId,
    creditId: Schema.optional(TrimmedNonEmptyString),
  }),
  UsageLimitSourceConsumeResetCreditInput,
]);
export type ProviderConsumeResetCreditInput = typeof ProviderConsumeResetCreditInput.Type;

export class UsageLimitSourceError extends Schema.TaggedError<UsageLimitSourceError>()(
  "UsageLimitSourceError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export const ProviderConsumeResetCreditOutcome = Schema.Literals([
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
]);
export type ProviderConsumeResetCreditOutcome = typeof ProviderConsumeResetCreditOutcome.Type;

export const ProviderConsumeResetCreditResult = Schema.Struct({
  outcome: ProviderConsumeResetCreditOutcome,
  warning: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderConsumeResetCreditResult = typeof ProviderConsumeResetCreditResult.Type;

export const UsageLimitsReport = Schema.Struct({
  createdAt: IsoDateTime,
  usageEstimate: ForwardCompatibleOptional(ServerProviderUsageEstimate),
  incomplete: Schema.optionalKey(Schema.Boolean),
  linkIssue: Schema.optionalKey(
    Schema.Literals(["missing", "paused", "unavailable", "ambiguous", "changed"]),
  ),
  accounts: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      driver: ProviderDriverKind,
      label: TrimmedNonEmptyString,
      plan: Schema.optional(TrimmedNonEmptyString),
      email: Schema.optional(TrimmedNonEmptyString),
      sourceLabel: Schema.optional(TrimmedNonEmptyString),
      instanceId: Schema.optional(ProviderInstanceId),
      resetCreditInput: Schema.optional(ProviderConsumeResetCreditInput),
      displayName: Schema.optional(Schema.String),
      accentColor: Schema.optional(Schema.String),
      limits: ServerProviderUsageLimits,
    }),
  ),
  notices: Schema.Array(Schema.String),
});
export type UsageLimitsReport = typeof UsageLimitsReport.Type;

export const QuotaRoutingAccountState = Schema.Literals([
  "ready",
  "cooling_down",
  "disabled",
  "unavailable",
]);
export type QuotaRoutingAccountState = typeof QuotaRoutingAccountState.Type;

export const QuotaRoutingCooldownScope = Schema.Literals([
  "account",
  "default",
  "gemini",
  "third_party",
  "model_scoped",
]);
export type QuotaRoutingCooldownScope = typeof QuotaRoutingCooldownScope.Type;

export const QuotaRoutingCooldownEntry = Schema.Struct({
  scopeKind: Schema.Literals(["account_wide", "model_scoped"]),
  scope: QuotaRoutingCooldownScope,
  remainingMs: NonNegativeInt,
  until: IsoDateTime,
  consecutiveFailures: PositiveInt,
});
export type QuotaRoutingCooldownEntry = typeof QuotaRoutingCooldownEntry.Type;

export const QuotaRoutingSkipReason = Schema.Literals([
  "burst_pause",
  "soft_threshold_handoff",
  "quota_exhausted",
  "concurrency_capped",
  "circuit_open",
  "review_isolated",
]);
export type QuotaRoutingSkipReason = typeof QuotaRoutingSkipReason.Type;

export const QuotaRoutingFiveHourWindowSummary = Schema.Struct({
  remainingPercent: NonNegativeInt,
  resetsAt: Schema.NullOr(IsoDateTime),
});
export type QuotaRoutingFiveHourWindowSummary = typeof QuotaRoutingFiveHourWindowSummary.Type;

export const QuotaRoutingAccountSnapshot = Schema.Struct({
  slotId: TrimmedNonEmptyString,
  accountLabel: TrimmedNonEmptyString,
  driverKind: ProviderDriverKind,
  billingKind: ProviderBillingKind,
  routingPriority: Schema.NullOr(ProviderRoutingPriority),
  state: QuotaRoutingAccountState,
  coolingDownUntil: Schema.NullOr(IsoDateTime),
  cooldownRemainingMs: NonNegativeInt,
  activeCooldowns: Schema.Array(QuotaRoutingCooldownEntry),
  recentAssignments: NonNegativeInt,
  recentAssignmentSharePct: NonNegativeInt,
  lastRecentAssignmentAt: Schema.NullOr(IsoDateTime),
  skipReasons: Schema.optional(Schema.Array(QuotaRoutingSkipReason)),
  activeConcurrency: Schema.optional(NonNegativeInt),
  maxConcurrency: Schema.optional(PositiveInt),
  fiveHourWindow: Schema.optional(Schema.NullOr(QuotaRoutingFiveHourWindowSummary)),
});
export type QuotaRoutingAccountSnapshot = typeof QuotaRoutingAccountSnapshot.Type;

export const QuotaRoutingObservabilitySnapshot = Schema.Struct({
  capturedAt: IsoDateTime,
  recentWindowMs: PositiveInt,
  totalRecentAssignments: NonNegativeInt,
  accounts: Schema.Array(QuotaRoutingAccountSnapshot),
});
export type QuotaRoutingObservabilitySnapshot = typeof QuotaRoutingObservabilitySnapshot.Type;
