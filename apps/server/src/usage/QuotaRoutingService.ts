import {
  isProviderAvailable,
  isProviderDriverDisallowedForProject,
  resolveProjectProviderInstanceEnabled,
  resolveProviderBillingKind,
  type IsoDateTime,
  type ModelOrchestrationTaskRole,
  type ModelSelection,
  type OrchestrationV2ProviderFailure,
  type ProjectId,
  type ProviderBillingKind,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type QuotaRoutingAccountSnapshot,
  type QuotaRoutingAccountState,
  type QuotaRoutingCooldownEntry,
  type QuotaRoutingCooldownScope,
  type QuotaRoutingFiveHourWindowSummary,
  type QuotaRoutingObservabilitySnapshot,
  type QuotaRoutingSkipReason,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderResetCreditOption,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type ServerSettings,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { normalizeModelSlug, readCustomModelEntries } from "@t3tools/shared/model";
import {
  antigravityUsageWindowMatchesModel,
  canonicalQuotaEndpoint,
  elapsedShare,
  hubHasUnreadRoutes,
  hubRoutes,
  instanceHubs,
} from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  makeQuotaAccountHealthStore,
  type QuotaAccountHealthRecord,
  type QuotaCircuitState,
  type QuotaHealthFailureKind,
} from "../persistence/QuotaAccountHealthStore.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const DEFAULT_MAX_AGE_MS = 15 * MINUTE_MS;
const EXPIRING_CREDIT_TIER1_MS = 48 * HOUR_MS;
const FAST_RESET_TIER2_MS = 24 * HOUR_MS;
const SESSION_NEAR_LIMIT_PERCENT = 90;
const SESSION_SOFT_THRESHOLD_PERCENT = 90;
const SESSION_PLENTIFUL_MAX_USED_PERCENT = 80;
const DEFAULT_MAX_CONCURRENT_TURNS_PER_NATIVE_ACCOUNT = 2;
/** Cap for work with no idle route left: one turn over the usual limit, instead of a wait for a reset. */
export const STRANDED_TURN_CONCURRENCY = DEFAULT_MAX_CONCURRENT_TURNS_PER_NATIVE_ACCOUNT + 1;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_FAILURE_WINDOW_MS = 2 * MINUTE_MS;
export const CIRCUIT_OPEN_DURATION_MS = 60_000;
const CIRCUIT_HALF_OPEN_PROBE_LEASE_MS = 20_000;
const PENDING_TURN_RESERVATION_TTL_MS = 20_000;
const CIRCUIT_HEALTH_SCOPE = "__circuit__";
const LAZY_REFRESH_COOLDOWN_MS = 30_000;
/** `agy usage` takes up to 5 s. A shorter wait picks an account from the stale reading. */
const LAZY_REFRESH_TIMEOUT_MS = 6_000;
const MAX_LAZY_REFRESH_CANDIDATES = 3;
const LONG_WINDOW_AHEAD_MARGIN_PERCENT = 15;
const TIER2_ACTIVE_URGENCY_THRESHOLD = 1.05;
const RECENT_ASSIGNMENT_WINDOW_MS = 5 * MINUTE_MS;
const RECENT_ASSIGNMENT_SCORE_PENALTY = 0.08;
const ACTIVE_TURN_SCORE_PENALTY = 0.15;
const SOFT_AVOID_SCORE_PENALTY = 0.04;
const RECENT_ASSIGNMENT_URGENCY_PENALTY = 0.25;
const ACTIVE_TURN_URGENCY_PENALTY = 0.35;
const SOFT_AVOID_URGENCY_PENALTY = 0.1;
const MAX_SCOPE_ASSIGNMENT_KEYS = 1024;
const COOLDOWN_BACKOFF_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS] as const;
const COOLDOWN_ESCALATION_RESET_MS = 30 * MINUTE_MS;
const REMOTE_SUPPORTED_DRIVERS = new Set(["codex", "claudeAgent", "antigravity"]);
const EFFORT_OPTION_IDS = ["effort", "reasoningEffort", "thought_level"] as const;
const MAX_ORCHESTRATION_FALLBACKS = 3;
const EFFORT_PREFERENCE: Readonly<Record<string, ReadonlyArray<string>>> = {
  ultrathink: ["ultrathink", "ultra", "max", "xhigh", "high", "medium", "low"],
  ultra: ["ultra", "ultrathink", "max", "xhigh", "high", "medium", "low"],
  max: ["max", "xhigh", "ultra", "ultrathink", "high", "medium", "low"],
  xhigh: ["xhigh", "max", "high", "medium", "low"],
  high: ["high", "xhigh", "medium", "low"],
  medium: ["medium", "high", "low"],
  low: ["low", "medium", "high"],
};

type QuotaRoutingTier = 1 | 2 | 3 | 4;

interface ProviderAccountIdentity {
  readonly key: string;
  readonly kind: "single" | "pool";
  readonly confidence?: "confirmed" | "unconfirmed" | undefined;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly fingerprint?: string | undefined;
}

interface CooldownEntry {
  readonly instanceId: ProviderInstanceId;
  readonly accountIdentity: ProviderAccountIdentity;
  readonly authProfileId?: string | undefined;
  readonly tokenFingerprint?: string | undefined;
  readonly failureKind?: QuotaHealthFailureKind | undefined;
  readonly resetAt?: string | null | undefined;
  readonly clearedWorkspaces?: ReadonlySet<string> | undefined;
  readonly clearedInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly scope: string;
  readonly failedModels?: ReadonlyArray<string> | undefined;
  readonly sourceId?: UsageLimitSourceId | undefined;
  readonly sourceEndpoint?: string | undefined;
  readonly failedAtMs: number;
  readonly cooldownUntilMs: number;
  readonly consecutiveFailures: number;
}

interface CircuitBreakerEntry {
  readonly circuitKey: string;
  readonly instanceId: ProviderInstanceId;
  readonly accountIdentity: ProviderAccountIdentity;
  readonly tokenFingerprint?: string | undefined;
  readonly state: QuotaCircuitState;
  readonly failureCount: number;
  readonly windowStartedAtMs: number;
  readonly openedAtMs?: number | undefined;
  readonly cooldownUntilMs: number;
  readonly halfOpenProbeLeaseUntilMs?: number | undefined;
  readonly halfOpenProbeRunId?: string | undefined;
  readonly updatedAtMs: number;
}

interface PendingTurnReservation {
  readonly reservationId: string;
  readonly instanceId: ProviderInstanceId;
  readonly accountKey: string;
  readonly runId?: string | undefined;
  readonly expiresAtMs: number;
}

export interface CircuitBreakerStatus {
  readonly state: QuotaCircuitState;
  readonly failureCount: number;
  readonly cooldownUntilMs: number;
  readonly halfOpenProbeInFlight: boolean;
}

type RoutingSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> &
  Partial<Pick<ServerSettings, "usageLimitSources">>;

interface RankedQuotaCandidate {
  readonly provider: ServerProvider;
  readonly modelSlug: string;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly billingKind: ProviderBillingKind;
  readonly accountIdentity: ProviderAccountIdentity;
  readonly tier: QuotaRoutingTier;
  readonly routingPriority: number;
  readonly pressure: 0 | 1 | 2 | 3;
  readonly creditExpiresAtMs: number;
  readonly urgency: number;
  readonly earliestResetsAtMs: number;
  readonly headroomPct: number;
  readonly score: number;
  readonly reason: string;
}

interface QuotaRouteSelection {
  readonly modelSelection: ModelSelection;
  readonly provider: ServerProvider;
  readonly tier: QuotaRoutingTier;
  readonly accountIdentity: ProviderAccountIdentity;
  readonly reason: string;
  readonly reservationId?: string | undefined;
}

interface QuotaCooldownStatus {
  readonly coolingDownUntil: IsoDateTime | null;
  readonly scopedCooldowns: ReadonlyArray<{
    readonly scope: string;
    readonly until: IsoDateTime;
  }>;
}

interface SelectForModelInput {
  readonly model: string;
  readonly sourceDriver?: ProviderDriverKind | undefined;
  readonly sourceOptions?: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly driverKind?: ProviderDriverKind | undefined;
  readonly preferredInstanceId?: ProviderInstanceId | undefined;
  readonly balanceAccounts?: boolean | undefined;
  readonly balanceScopeKey?: string | undefined;
  readonly softAvoidInstanceId?: ProviderInstanceId | undefined;
  readonly projectId: ProjectId | null;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly remoteWorkspace?: boolean | undefined;
  readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
  readonly allowBalanceRelay?: boolean | undefined;
  readonly excludeInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly excludeAccountKeys?: ReadonlySet<string> | undefined;
  readonly excludeSameAccountAsInstanceId?: ProviderInstanceId | undefined;
  readonly reserveProbe?: boolean | undefined;
  readonly reserveConcurrency?: boolean | undefined;
  readonly maxConcurrentTurnsPerAccount?: number | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
  readonly settings?: RoutingSettings | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly nowMs?: number | undefined;
}

interface SelectForChainInput {
  readonly chain: ReadonlyArray<ModelSelection>;
  readonly balanceAccounts?: boolean | undefined;
  readonly balanceScopeKey?: string | undefined;
  readonly softAvoidInstanceId?: ProviderInstanceId | undefined;
  readonly projectId: ProjectId | null;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly remoteWorkspace?: boolean | undefined;
  readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
  readonly allowBalanceRelay?: boolean | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
  readonly settings?: RoutingSettings | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly nowMs?: number | undefined;
  readonly validateCandidate?: (
    selection: ModelSelection,
    provider: ServerProvider,
    descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  ) => Effect.Effect<boolean>;
}

interface IsInstanceHealthyInput {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly projectId: ProjectId | null;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly remoteWorkspace?: boolean | undefined;
  readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
  readonly settings?: RoutingSettings | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly nowMs?: number | undefined;
}

interface RecordFailureInput {
  readonly instanceId: ProviderInstanceId;
  readonly model?: string | undefined;
  readonly scope?: string | undefined;
  readonly resetAt?: string | null | undefined;
  readonly failedAtMs?: number | undefined;
  readonly startedAtMs?: number | undefined;
  readonly accountWide?: boolean | undefined;
  readonly failureKind?: QuotaHealthFailureKind | undefined;
}

interface ClearCooldownInput {
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly sourceId?: UsageLimitSourceId | undefined;
  readonly accountKey?: string | undefined;
}

export function resolveOrchestrationModelChain(
  orchestration: Pick<
    ServerSettings["modelOrchestration"],
    "primaryOrchestrator" | "primaryOrchestratorFallbacks" | "roleBindings"
  >,
  role: ModelOrchestrationTaskRole | "primary",
): ReadonlyArray<ModelSelection> {
  const raw: Array<ModelSelection> = [];
  if (role === "primary") {
    if (orchestration.primaryOrchestrator !== null) {
      raw.push(
        orchestration.primaryOrchestrator,
        ...(orchestration.primaryOrchestratorFallbacks ?? []).slice(0, MAX_ORCHESTRATION_FALLBACKS),
      );
    }
  } else if (role === "review") {
    const review = Object.hasOwn(orchestration.roleBindings, "review")
      ? orchestration.roleBindings.review
      : undefined;
    if (review !== undefined) {
      raw.push(review.primary, ...(review.fallbacks ?? []).slice(0, MAX_ORCHESTRATION_FALLBACKS));
    } else {
      const general = Object.hasOwn(orchestration.roleBindings, "general")
        ? orchestration.roleBindings.general
        : undefined;
      if (general !== undefined) {
        // Strict review invariant: never inherit general.fallbacks or primary fallbacks.
        raw.push(general.primary);
      }
    }
  } else {
    const binding = Object.hasOwn(orchestration.roleBindings, role)
      ? orchestration.roleBindings[role]
      : undefined;
    if (binding !== undefined) {
      raw.push(binding.primary, ...(binding.fallbacks ?? []).slice(0, MAX_ORCHESTRATION_FALLBACKS));
    } else {
      const general = Object.hasOwn(orchestration.roleBindings, "general")
        ? orchestration.roleBindings.general
        : undefined;
      if (general !== undefined) {
        raw.push(
          general.primary,
          ...(general.fallbacks ?? []).slice(0, MAX_ORCHESTRATION_FALLBACKS),
        );
      }
    }
  }
  const seen = new Set<string>();
  const deduped: Array<ModelSelection> = [];
  for (const entry of raw) {
    const key = `${entry.instanceId}\0${entry.model}\0${JSON.stringify(entry.options ?? [])}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
}

/**
 * Configured models to use while every account for `model` is limited, in preference order.
 * Entries ranked above `model` count too, so work already on a fallback can move back up.
 */
export function resolveFallbackModelChain(
  orchestration: Pick<
    ServerSettings["modelOrchestration"],
    "enabled" | "primaryOrchestrator" | "primaryOrchestratorFallbacks" | "roleBindings"
  >,
  role: ModelOrchestrationTaskRole | "primary",
  model: string,
): ReadonlyArray<ModelSelection> {
  if (!orchestration.enabled) return [];
  const chain = resolveOrchestrationModelChain(orchestration, role);
  // A model outside the list was picked on purpose, for example to review with another family.
  if (!chain.some((entry) => entry.model === model)) return [];
  return chain.filter((entry) => entry.model !== model);
}

export function resolveDefaultLaunchModelChain(input: {
  readonly orchestration: Pick<
    ServerSettings["modelOrchestration"],
    "primaryOrchestrator" | "primaryOrchestratorFallbacks" | "roleBindings"
  >;
  readonly defaultSelection: ModelSelection;
  readonly taskRole?: ModelOrchestrationTaskRole | undefined;
}): {
  readonly chain: ReadonlyArray<ModelSelection>;
  readonly exhaustedFallbackSelection: ModelSelection;
} {
  if (input.taskRole === "review") {
    const reviewChain = resolveOrchestrationModelChain(input.orchestration, "review");
    const chain = reviewChain.length > 0 ? reviewChain : [input.defaultSelection];
    return {
      chain,
      exhaustedFallbackSelection: reviewChain[0] ?? input.defaultSelection,
    };
  }
  if (input.taskRole !== undefined) {
    const roleChain = resolveOrchestrationModelChain(input.orchestration, input.taskRole);
    if (roleChain.length > 0) {
      return {
        chain: roleChain,
        exhaustedFallbackSelection: roleChain[0]!,
      };
    }
  }
  const primaryChain = resolveOrchestrationModelChain(input.orchestration, "primary");
  return {
    chain: [
      input.defaultSelection,
      ...primaryChain.filter(
        (entry) =>
          entry.instanceId !== input.defaultSelection.instanceId ||
          entry.model !== input.defaultSelection.model,
      ),
    ],
    exhaustedFallbackSelection: input.defaultSelection,
  };
}

export { resolveProviderBillingKind };

export function isRelayBalanceExhaustedFailure(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "code" | "message">,
): boolean {
  if (failure.class === "usage_limit") return true;
  if (failure.code && /402|insufficient_quota|insufficient_balance|billing/i.test(failure.code)) {
    return true;
  }
  return /\b402\b|insufficient[_ ](?:balance|funds|quota|credit)/i.test(failure.message);
}

function canonicalModelId(driver: ProviderDriverKind, rawModel: string): string {
  const withoutContext = rawModel.trim().replace(/\[1m\]$/i, "");
  const withoutThinking =
    driver === "antigravity"
      ? withoutContext.replace(/-thinking-(?:low|medium|high|max)$/i, "")
      : withoutContext;
  return normalizeModelSlug(withoutThinking, driver) ?? withoutThinking;
}

function resolveProviderModelForCanonical(
  provider: ServerProvider,
  canonicalModel: string,
  customModels?: unknown,
):
  | {
      readonly slug: string;
      readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
    }
  | undefined {
  const target = canonicalModelId(provider.driver, canonicalModel);
  for (const model of provider.models) {
    if (canonicalModelId(provider.driver, model.slug) === target) {
      return {
        slug: model.slug,
        descriptors: model.capabilities?.optionDescriptors ?? [],
      };
    }
    if (model.aliases?.some((alias) => canonicalModelId(provider.driver, alias) === target)) {
      return {
        slug: model.slug,
        descriptors: model.capabilities?.optionDescriptors ?? [],
      };
    }
  }
  for (const entry of readCustomModelEntries(customModels)) {
    if (canonicalModelId(provider.driver, entry.slug) === target) {
      return {
        slug: entry.slug,
        descriptors: entry.capabilities?.optionDescriptors ?? [],
      };
    }
  }
  return undefined;
}

export function translateModelOptionsForTarget(input: {
  readonly sourceOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly targetDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}): ReadonlyArray<ProviderOptionSelection> | undefined {
  const { sourceOptions, targetDescriptors } = input;
  if (!sourceOptions || sourceOptions.length === 0) return undefined;
  const descriptorsById = new Map(targetDescriptors.map((d) => [d.id, d]));
  const result = new Map<string, ProviderOptionSelection>();
  let sourceEffort: string | undefined;

  for (const selection of sourceOptions) {
    const descriptor = descriptorsById.get(selection.id);
    if (
      typeof selection.value === "string" &&
      (EFFORT_OPTION_IDS as ReadonlyArray<string>).includes(selection.id)
    ) {
      sourceEffort = selection.value;
    }
    if (!descriptor) continue;
    if (descriptor.type === "boolean") {
      if (typeof selection.value === "boolean") {
        result.set(descriptor.id, { id: descriptor.id, value: selection.value });
      }
      continue;
    }
    if (
      typeof selection.value === "string" &&
      (descriptor.options.length === 0 ||
        descriptor.options.some((choice) => choice.id === selection.value))
    ) {
      result.set(descriptor.id, { id: descriptor.id, value: selection.value });
    }
  }

  if (sourceEffort !== undefined) {
    const targetEffortDescriptor = targetDescriptors.find(
      (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
        descriptor.type === "select" &&
        (EFFORT_OPTION_IDS as ReadonlyArray<string>).includes(descriptor.id),
    );
    if (targetEffortDescriptor && !result.has(targetEffortDescriptor.id)) {
      const preferences = EFFORT_PREFERENCE[sourceEffort.toLowerCase()] ?? [sourceEffort];
      const matched =
        targetEffortDescriptor.options.length === 0
          ? sourceEffort
          : preferences.find((candidate) =>
              targetEffortDescriptor.options.some((choice) => choice.id === candidate),
            );
      if (matched !== undefined) {
        result.set(targetEffortDescriptor.id, { id: targetEffortDescriptor.id, value: matched });
      }
    }
  }

  return result.size > 0 ? [...result.values()] : undefined;
}

function isProviderAuthReadyForAutoRouting(provider: ServerProvider): boolean {
  if (provider.auth.status === "unauthenticated") return false;
  if (provider.auth.status === "unknown" && provider.status !== "ready") return false;
  return true;
}

function areProviderAccountIdentitiesSame(
  a: ProviderAccountIdentity,
  b: ProviderAccountIdentity,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.key === b.key) return true;
  if (a.kind !== "single") return false;
  if (a.fingerprint && b.fingerprint && a.fingerprint === b.fingerprint) return true;
  if (a.email && b.email && a.email === b.email) {
    if (a.workspaceId && b.workspaceId && a.workspaceId !== b.workspaceId) return false;
    return true;
  }
  return false;
}

export function resolveProviderAccountIdentity(
  provider: ServerProvider,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
): ProviderAccountIdentity {
  if (provider.quotaMode === "linked_source" || instanceHubs(provider, sources).length > 0) {
    const endpoint = provider.auth.endpoint
      ? canonicalQuotaEndpoint(provider.auth.endpoint)
      : undefined;
    return {
      key: `cpa-pool:${provider.linkedUsageSourceId ?? endpoint ?? provider.instanceId}`,
      kind: "pool",
      confidence: "confirmed",
    };
  }
  const email = provider.auth.email?.trim().toLowerCase() || undefined;
  const workspaceId = provider.auth.workspaceId?.trim() || undefined;
  const fingerprint = provider.usageLimits?.credentialFingerprint?.trim() || undefined;
  if (email) {
    return {
      key: `${provider.driver}:email:${email}:${workspaceId ?? ""}`,
      kind: "single",
      confidence: "confirmed",
      email,
      ...(workspaceId ? { workspaceId } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
  }
  if (fingerprint) {
    return {
      key: `${provider.driver}:fp:${fingerprint}`,
      kind: "single",
      confidence: "confirmed",
      fingerprint,
    };
  }
  const profileId = provider.auth.profileId?.trim();
  if (profileId) {
    return {
      key: `${provider.driver}:profile:${profileId}`,
      kind: "single",
      // Antigravity profileId is session-scoped; without email or fingerprint it cannot confirm a distinct Google account.
      confidence: provider.driver === "antigravity" ? "unconfirmed" : "confirmed",
    };
  }
  const effectiveHome =
    provider.runtimePaths?.shadowHomePath?.trim() || provider.runtimePaths?.homePath?.trim();
  if (effectiveHome) {
    return {
      key: `${provider.driver}:home:${effectiveHome}`,
      kind: "single",
      confidence: provider.driver === "antigravity" ? "unconfirmed" : "confirmed",
    };
  }
  return {
    key: `instance:${provider.instanceId}`,
    kind: "single",
    confidence: provider.driver === "antigravity" ? "unconfirmed" : "confirmed",
  };
}

function modelCooldownScope(driver: ProviderDriverKind, canonicalModel: string): string {
  if (driver === "antigravity") {
    return /^gemini-/i.test(canonicalModel) ? "gemini" : "3p";
  }
  if (driver === "claudeAgent") {
    return /fable/i.test(canonicalModel) ? "fable" : "default";
  }
  return "default";
}

/**
 * Whether one usage limit on an account can stop both models. Claude's per-model limits sit on top
 * of shared ones and a failure does not say which was hit, so only agy's separate pools count.
 */
export function sharesQuotaBucket(driver: ProviderDriverKind, model: string, other: string) {
  return (
    driver !== "antigravity" ||
    modelCooldownScope(driver, canonicalModelId(driver, model)) ===
      modelCooldownScope(driver, canonicalModelId(driver, other))
  );
}

export function resetCreditOptionCoversWindow(
  option: ServerProviderResetCreditOption,
  window: Pick<ServerProviderUsageWindow, "id">,
): boolean {
  const ids = option.windowIds;
  if (!ids || ids.length === 0) return false;
  return ids.some(
    (id) =>
      id === "*" ||
      id === window.id ||
      (id === "seven_day_fable" &&
        window.id.startsWith("seven_day_") &&
        window.id.includes("fable")),
  );
}

function applicableWindows(
  limits: ServerProviderUsageLimits,
  driver: ProviderDriverKind,
  model: string,
): ReadonlyArray<ServerProviderUsageWindow> {
  const hasCodexPlan =
    driver === "codex" && limits.windows.some(({ id }) => id === "primary" || id === "secondary");
  const hasClaudePlan =
    driver === "claudeAgent" &&
    limits.windows.some(({ id }) => id === "five_hour" || id === "seven_day");
  return limits.windows.filter(
    (window) =>
      windowLimitsModel(window, model) &&
      (!hasCodexPlan || window.id !== "individual") &&
      (!hasClaudePlan || window.id !== "monthly_spend") &&
      (driver !== "antigravity" || antigravityUsageWindowMatchesModel(window.id, model)) &&
      (driver !== "opencode" || !window.id.startsWith("go_") || model.startsWith("opencode-go/")) &&
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? "")),
  );
}

function windowDurationHours(window: ServerProviderUsageWindow): number {
  const mins =
    window.windowDurationMins ??
    (window.kind === "session"
      ? 300
      : window.kind === "weekly"
        ? 10_080
        : window.kind === "monthly"
          ? 43_200
          : 0);
  return mins / 60;
}

function windowUrgencyValue(window: ServerProviderUsageWindow, nowMs: number): number {
  const resetMs = Date.parse(window.resetsAt ?? "");
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return 0;
  const hours = (resetMs - nowMs) / HOUR_MS;
  const durationHours = windowDurationHours(window);
  if (durationHours <= 0) return 0;
  const headroom = Math.min(100, Math.max(0, 100 - window.usedPercent));
  return Math.min(4, headroom / Math.max(hours, 0.25) / (100 / durationHours));
}

function hasExpiringTier1Credit(
  limits: ServerProviderUsageLimits,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  nearLimitWindows: ReadonlyArray<ServerProviderUsageWindow>,
  nowMs: number,
): number | null {
  const credits = limits.resetCredits;
  if (!credits) return null;
  const cutoffMs = nowMs + EXPIRING_CREDIT_TIER1_MS;
  if (credits.options !== undefined && credits.options.length > 0) {
    let earliest: number | null = null;
    for (const option of credits.options) {
      if (option.availableCount <= 0 || option.expiresAt === undefined) continue;
      const expiryMs = Date.parse(option.expiresAt);
      if (!Number.isFinite(expiryMs) || expiryMs <= nowMs || expiryMs > cutoffMs) continue;
      if (!nearLimitWindows.every((window) => resetCreditOptionCoversWindow(option, window))) {
        continue;
      }
      const coversActive = windows.some((window) => {
        if (!resetCreditOptionCoversWindow(option, window)) return false;
        const resetMs = Date.parse(window.resetsAt ?? "");
        return !Number.isFinite(resetMs) || resetMs > expiryMs;
      });
      if (coversActive) {
        earliest = earliest === null ? expiryMs : Math.min(earliest, expiryMs);
      }
    }
    return earliest;
  }
  if (credits.availableCount <= 0 || credits.nextExpiresAt === undefined) return null;
  const expiryMs = Date.parse(credits.nextExpiresAt);
  if (!Number.isFinite(expiryMs) || expiryMs <= nowMs || expiryMs > cutoffMs) return null;
  const relevant = windows.filter(
    (window) => window.kind === "session" || window.kind === "weekly" || window.kind === "other",
  );
  const coversActive = (relevant.length > 0 ? relevant : windows).some((window) => {
    const resetMs = Date.parse(window.resetsAt ?? "");
    return !Number.isFinite(resetMs) || resetMs > expiryMs;
  });
  return coversActive ? expiryMs : null;
}

interface ReadingAssessment {
  readonly status: "exhausted" | "near-limit" | "ahead" | "available" | "unknown";
  readonly tier1CreditExpiresAtMs: number | null;
  readonly tier2Eligible: boolean;
  readonly urgency: number;
  readonly earliestResetsAtMs: number;
  readonly headroomPct: number;
  readonly score: number;
  readonly reason: string;
}

function assessLimitsReading(
  limits: ServerProviderUsageLimits | undefined,
  driver: ProviderDriverKind,
  model: string,
  nowMs: number,
  maxAgeMs: number,
): ReadingAssessment {
  const unknown: ReadingAssessment = {
    status: "unknown",
    tier1CreditExpiresAtMs: null,
    tier2Eligible: false,
    urgency: 0,
    earliestResetsAtMs: Number.POSITIVE_INFINITY,
    headroomPct: 100,
    score: 0,
    reason: "Quota is unknown or stale.",
  };
  if (!limits || limits.unavailable !== undefined) return unknown;
  const checkedAtMs = Date.parse(limits.checkedAt);
  if (
    !Number.isFinite(checkedAtMs) ||
    checkedAtMs < nowMs - maxAgeMs ||
    checkedAtMs > nowMs + MINUTE_MS
  ) {
    return unknown;
  }
  const windows = applicableWindows(limits, driver, model);
  if (windows.length === 0) return unknown;

  let exhausted = false;
  let nearLimit = false;
  const nearLimitWindows: Array<ServerProviderUsageWindow> = [];
  let ahead = false;
  let headroomPct = 100;
  let earliestResetsAtMs = Number.POSITIVE_INFINITY;
  let maxUrgency = 0;
  let expiringUrgency = 0;
  let hasWeeklyOrMonthly = false;
  let weeklySurplusPct = 0;
  let hasLongSurplus = false;
  let hasActiveFastWindow = false;

  for (const window of windows) {
    const resetMs = Date.parse(window.resetsAt ?? "");
    const resetPassed = Number.isFinite(resetMs) && resetMs <= nowMs;
    const effectiveUsed = resetPassed ? 0 : window.usedPercent;
    const headroom = Math.min(100, Math.max(0, 100 - effectiveUsed));
    headroomPct = Math.min(headroomPct, headroom);
    if (!resetPassed && Number.isFinite(resetMs)) {
      earliestResetsAtMs = Math.min(earliestResetsAtMs, resetMs);
    }
    if (effectiveUsed >= 100 && !resetPassed) {
      exhausted = true;
    }
    if (window.kind === "session" && !resetPassed && effectiveUsed >= SESSION_NEAR_LIMIT_PERCENT) {
      nearLimit = true;
      nearLimitWindows.push(window);
    }
    const urgency = windowUrgencyValue(window, nowMs);
    maxUrgency = Math.max(maxUrgency, urgency);
    if (window.kind === "weekly" || window.kind === "monthly") {
      hasWeeklyOrMonthly = true;
      const elapsed = resetPassed ? null : elapsedShare(window, nowMs);
      if (elapsed !== null) {
        const surplus = elapsed * 100 - effectiveUsed;
        weeklySurplusPct = Math.max(weeklySurplusPct, surplus);
        if (surplus > 0) {
          hasLongSurplus = true;
          expiringUrgency = Math.max(expiringUrgency, urgency);
        }
        if (effectiveUsed > elapsed * 100 + LONG_WINDOW_AHEAD_MARGIN_PERCENT) {
          ahead = true;
        }
      }
    }
  }

  for (const window of windows) {
    if (window.kind === "weekly" || window.kind === "monthly") continue;
    const resetMs = Date.parse(window.resetsAt ?? "");
    if (!Number.isFinite(resetMs) || resetMs <= nowMs || resetMs > nowMs + FAST_RESET_TIER2_MS) {
      continue;
    }
    const urgency = windowUrgencyValue(window, nowMs);
    if (
      (window.usedPercent > 0 || !hasWeeklyOrMonthly) &&
      urgency > TIER2_ACTIVE_URGENCY_THRESHOLD
    ) {
      hasActiveFastWindow = true;
      expiringUrgency = Math.max(expiringUrgency, urgency);
    }
  }

  if (exhausted) {
    return {
      status: "exhausted",
      tier1CreditExpiresAtMs: null,
      tier2Eligible: false,
      urgency: 0,
      earliestResetsAtMs,
      headroomPct: 0,
      score: 0,
      reason: "Model usage window is exhausted.",
    };
  }

  const tier1CreditExpiresAtMs = hasExpiringTier1Credit(limits, windows, nearLimitWindows, nowMs);
  const tier2Eligible = !nearLimit && !ahead && (hasLongSurplus || hasActiveFastWindow);
  const status = nearLimit ? "near-limit" : ahead ? "ahead" : "available";
  const score =
    (0.55 * headroomPct) / 100 +
    (0.3 * maxUrgency) / 4 +
    (0.15 * Math.max(0, weeklySurplusPct)) / 100;
  const reason =
    tier1CreditExpiresAtMs !== null
      ? "Expiring reset credit available within 48h."
      : tier2Eligible
        ? "Expiring subscription surplus prioritized."
        : nearLimit
          ? "Subscription session window near limit."
          : ahead
            ? "Subscription usage ahead of pace."
            : "Subscription quota available.";
  return {
    status,
    tier1CreditExpiresAtMs,
    tier2Eligible,
    urgency: tier2Eligible ? expiringUrgency : maxUrgency,
    earliestResetsAtMs,
    headroomPct,
    score,
    reason,
  };
}

function assessHttpRelayQuota(
  provider: ServerProvider,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  settings: RoutingSettings,
  nowMs: number,
  maxAgeMs: number,
  maxCheckedAtMs = nowMs + MINUTE_MS,
): {
  readonly assessment: ReadingAssessment;
  readonly latestFreshNonExhaustedCheckedAtMs: number | null;
} | null {
  const matched: Array<{
    readonly source: UsageLimitSourceSnapshot;
    readonly account: NonNullable<UsageLimitSourceSnapshot["quotaAccounts"]>[number];
  }> = [];
  for (const source of sources) {
    if (source.kind !== "http" || !source.quotaAccounts) continue;
    for (const account of source.quotaAccounts) {
      if (account.providerInstanceId === provider.instanceId) {
        matched.push({ source, account });
      }
    }
  }
  if (matched.length === 0) return null;

  const unknown: ReadingAssessment = {
    status: "unknown",
    tier1CreditExpiresAtMs: null,
    tier2Eligible: false,
    urgency: 0,
    earliestResetsAtMs: Number.POSITIVE_INFINITY,
    headroomPct: 100,
    score: 0,
    reason: "Relay quota is unknown or stale.",
  };

  let bestAvailable: ReadingAssessment | null = null;
  let sawUnknown = false;
  let exhaustedAssessment: ReadingAssessment | null = null;
  let latestFreshNonExhaustedCheckedAtMs: number | null = null;

  for (const { source, account } of matched) {
    if (source.error !== undefined || source.paused === true || source.pending === true) {
      sawUnknown = true;
      continue;
    }
    const checkedAtMs = Date.parse(source.checkedAt);
    if (
      !Number.isFinite(checkedAtMs) ||
      checkedAtMs < nowMs - maxAgeMs ||
      checkedAtMs > maxCheckedAtMs
    ) {
      sawUnknown = true;
      continue;
    }
    const threshold = settings.usageLimitSources?.[source.id]?.lowBalanceThresholdUsd;
    const hasEvidence = account.remainingBalanceUsd !== undefined || account.windows.length > 0;
    const balanceExhausted =
      account.remainingBalanceUsd !== undefined &&
      (account.remainingBalanceUsd <= 0 ||
        (threshold !== undefined && account.remainingBalanceUsd <= threshold));
    let windowExhausted = false;
    let headroomPct = 100;
    let earliestResetsAtMs = Number.POSITIVE_INFINITY;
    for (const window of account.windows) {
      const resetMs = Date.parse(window.resetsAt ?? "");
      const resetPassed = Number.isFinite(resetMs) && resetMs <= nowMs;
      const effectiveUsed = resetPassed ? 0 : window.usedPercent;
      headroomPct = Math.min(headroomPct, Math.min(100, Math.max(0, 100 - effectiveUsed)));
      if (!resetPassed && Number.isFinite(resetMs)) {
        earliestResetsAtMs = Math.min(earliestResetsAtMs, resetMs);
      }
      if (effectiveUsed >= 100 && !resetPassed) {
        windowExhausted = true;
      }
    }
    if (balanceExhausted || windowExhausted) {
      exhaustedAssessment = {
        status: "exhausted",
        tier1CreditExpiresAtMs: null,
        tier2Eligible: false,
        urgency: 0,
        earliestResetsAtMs,
        headroomPct: 0,
        score: 0,
        reason: "Relay balance is exhausted or below threshold.",
      };
      continue;
    }
    if (hasEvidence) {
      latestFreshNonExhaustedCheckedAtMs =
        latestFreshNonExhaustedCheckedAtMs === null
          ? checkedAtMs
          : Math.max(latestFreshNonExhaustedCheckedAtMs, checkedAtMs);
    }
    const candidate: ReadingAssessment = {
      status: "available",
      tier1CreditExpiresAtMs: null,
      tier2Eligible: false,
      urgency: 0,
      earliestResetsAtMs,
      headroomPct,
      score: (0.55 * headroomPct) / 100,
      reason: "Relay balance available.",
    };
    if (bestAvailable === null || candidate.score > bestAvailable.score) {
      bestAvailable = candidate;
    }
  }

  return {
    assessment: bestAvailable ?? (sawUnknown ? unknown : (exhaustedAssessment ?? unknown)),
    latestFreshNonExhaustedCheckedAtMs,
  };
}

function assessProviderQuota(
  provider: ServerProvider,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  settings: RoutingSettings,
  model: string,
  nowMs: number,
  maxAgeMs: number,
): ReadingAssessment | "empty_pool" {
  // HTTP relay balance accounts attach to instances whose quotaMode is typically "off" or "local_estimate".
  const httpQuota = assessHttpRelayQuota(provider, sources, settings, nowMs, maxAgeMs);
  if (httpQuota !== null) {
    return httpQuota.assessment;
  }
  if (provider.quotaMode === "off" || provider.quotaMode === "local_estimate") {
    return assessLimitsReading(undefined, provider.driver, model, nowMs, maxAgeMs);
  }
  const hubs = instanceHubs(provider, sources);
  if (hubs.length > 0) {
    const routableAccounts = hubs.flatMap((hub) =>
      hub.accounts.filter(hubRoutes([hub], provider.driver, model)),
    );
    const completeHubs = hubs.every(
      (hub) => !hubHasUnreadRoutes(hub, model) && hub.error === undefined && !hub.pending,
    );
    if (routableAccounts.length === 0 && completeHubs) {
      return "empty_pool";
    }
    const assessments = routableAccounts.map((account) =>
      assessLimitsReading(account.usageLimits, account.driver, model, nowMs, maxAgeMs),
    );
    const usable = assessments.filter((item) => item.status !== "exhausted");
    if (usable.length === 0) {
      return completeHubs && assessments.length > 0
        ? assessments[0]!
        : assessLimitsReading(undefined, provider.driver, model, nowMs, maxAgeMs);
    }
    const tier1 = usable
      .filter((item) => item.tier1CreditExpiresAtMs !== null)
      .toSorted(
        (a, b) =>
          (a.tier1CreditExpiresAtMs ?? Infinity) - (b.tier1CreditExpiresAtMs ?? Infinity) ||
          b.urgency - a.urgency,
      )[0];
    if (tier1) return tier1;
    const tier2 = usable
      .filter((item) => item.tier2Eligible)
      .toSorted(
        (a, b) =>
          b.urgency - a.urgency ||
          a.earliestResetsAtMs - b.earliestResetsAtMs ||
          b.headroomPct - a.headroomPct,
      )[0];
    if (tier2) return tier2;
    const pressureOrder = { available: 0, unknown: 1, ahead: 2, "near-limit": 3 } as const;
    return usable.toSorted(
      (a, b) =>
        pressureOrder[a.status as keyof typeof pressureOrder] -
          pressureOrder[b.status as keyof typeof pressureOrder] || b.score - a.score,
    )[0]!;
  }
  if (provider.quotaMode === "linked_source") {
    return assessLimitsReading(undefined, provider.driver, model, nowMs, maxAgeMs);
  }
  return assessLimitsReading(provider.usageLimits, provider.driver, model, nowMs, maxAgeMs);
}

function resolveProviderTokenFingerprint(provider: ServerProvider | undefined): string | undefined {
  if (!provider) return undefined;
  return (
    provider.usageLimits?.credentialFingerprint?.trim() ||
    provider.auth.profileId?.trim() ||
    undefined
  );
}

/**
 * True when the provider's applicable 5h (`session`) window for `model` has reached the soft
 * threshold (default 90%) without being exhausted yet, so a warm switch at turn boundary is safe.
 */
export function isSessionAtSoftThreshold(
  provider: ServerProvider,
  model: string,
  nowMs: number,
  thresholdPercent = SESSION_SOFT_THRESHOLD_PERCENT,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
): boolean {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable !== undefined) return false;
  const checkedAtMs = Date.parse(limits.checkedAt);
  if (
    !Number.isFinite(checkedAtMs) ||
    checkedAtMs < nowMs - maxAgeMs ||
    checkedAtMs > nowMs + MINUTE_MS
  ) {
    return false;
  }
  const windows = applicableWindows(limits, provider.driver, model);
  return windows.some((window) => {
    if (window.kind !== "session") return false;
    const resetMs = Date.parse(window.resetsAt ?? "");
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return false;
    return window.usedPercent >= thresholdPercent && window.usedPercent < 100;
  });
}

/**
 * True when a candidate native account has plentiful 5h session headroom (< 80% used) for `model`.
 */
export function hasPlentifulSessionHeadroom(
  provider: ServerProvider,
  model: string,
  nowMs: number,
  maxUsedPercent = SESSION_PLENTIFUL_MAX_USED_PERCENT,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
): boolean {
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable !== undefined) return false;
  const checkedAtMs = Date.parse(limits.checkedAt);
  if (
    !Number.isFinite(checkedAtMs) ||
    checkedAtMs < nowMs - maxAgeMs ||
    checkedAtMs > nowMs + MINUTE_MS
  ) {
    return false;
  }
  const windows = applicableWindows(limits, provider.driver, model);
  if (windows.length === 0) return false;
  return windows.every((window) => {
    const resetMs = Date.parse(window.resetsAt ?? "");
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return true;
    if (window.kind === "session") return window.usedPercent < maxUsedPercent;
    return window.usedPercent < 100;
  });
}

function cooldownKey(entityKey: string, scope: string): string {
  return `${entityKey}\0${scope}`;
}

function splitCooldownKey(key: string): readonly [entityKey: string, scope: string] {
  const sep = key.lastIndexOf("\0");
  return sep === -1 ? [key, "*"] : [key.slice(0, sep), key.slice(sep + 1)];
}

function circuitKeyForIdentity(
  instanceId: ProviderInstanceId,
  identity: ProviderAccountIdentity,
): string {
  return identity.kind === "single" ? identity.key : `instance:${instanceId}`;
}

function isCircuitBlocking(circuit: CircuitBreakerEntry | undefined, nowMs: number): boolean {
  if (!circuit || circuit.state === "closed") return false;
  if (circuit.state === "open") {
    if (nowMs < circuit.cooldownUntilMs) return true;
    // Open cooldown elapsed: allow a single half-open probe unless one is already running or leased.
    if (circuit.halfOpenProbeRunId !== undefined) return true;
    return (
      circuit.halfOpenProbeLeaseUntilMs !== undefined && nowMs < circuit.halfOpenProbeLeaseUntilMs
    );
  }
  // half_open: keep strict mutual exclusion while a probe is running or its startup lease is live.
  if (circuit.halfOpenProbeRunId !== undefined) return true;
  return (
    circuit.halfOpenProbeLeaseUntilMs !== undefined && nowMs < circuit.halfOpenProbeLeaseUntilMs
  );
}

function applicableWindowsForScope(
  limits: ServerProviderUsageLimits,
  driver: ProviderDriverKind,
  scope: string,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (driver === "antigravity") {
    if (scope === "gemini") return applicableWindows(limits, driver, "gemini-4-neon");
    if (scope === "3p") return applicableWindows(limits, driver, "claude-opus-5-5");
    return limits.windows;
  }
  if (driver === "claudeAgent") {
    if (scope === "fable") return applicableWindows(limits, driver, "claude-fable");
    if (scope === "default") return applicableWindows(limits, driver, "claude-sonnet");
    const hasClaudePlan = limits.windows.some(({ id }) => id === "five_hour" || id === "seven_day");
    return limits.windows.filter((window) => !hasClaudePlan || window.id !== "monthly_spend");
  }
  if (driver === "codex") {
    const hasCodexPlan = limits.windows.some(({ id }) => id === "primary" || id === "secondary");
    return limits.windows.filter((window) => !hasCodexPlan || window.id !== "individual");
  }
  return limits.windows;
}

function applicableWindowsForCooldownEntry(
  limits: ServerProviderUsageLimits,
  driver: ProviderDriverKind,
  entry: Pick<CooldownEntry, "scope" | "failedModels">,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (entry.failedModels !== undefined && entry.failedModels.length > 0) {
    const byId = new Map<string, ServerProviderUsageWindow>();
    for (const failedModel of entry.failedModels) {
      for (const window of applicableWindows(limits, driver, failedModel)) {
        byId.set(window.id, window);
      }
    }
    return [...byId.values()];
  }
  return applicableWindowsForScope(limits, driver, entry.scope);
}

function cooldownClearedByFreshProbeForScope(
  entry: CooldownEntry,
  provider: ServerProvider,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  settings: RoutingSettings,
  nowMs: number,
  maxAgeMs: number,
  maxCheckedAtMs = nowMs + MINUTE_MS,
): boolean {
  if (entry.failureKind === "auth") return false;
  const httpQuota = assessHttpRelayQuota(
    provider,
    sources,
    settings,
    nowMs,
    maxAgeMs,
    maxCheckedAtMs,
  );
  if (httpQuota !== null) {
    return (
      httpQuota.latestFreshNonExhaustedCheckedAtMs !== null &&
      httpQuota.latestFreshNonExhaustedCheckedAtMs > entry.failedAtMs
    );
  }
  if (provider.quotaMode === "linked_source" || provider.quotaMode === "off") return false;
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable !== undefined) return false;
  const checkedAtMs = Date.parse(limits.checkedAt);
  if (
    !Number.isFinite(checkedAtMs) ||
    checkedAtMs <= entry.failedAtMs ||
    checkedAtMs < nowMs - maxAgeMs ||
    checkedAtMs > maxCheckedAtMs
  ) {
    return false;
  }
  const windows = applicableWindowsForCooldownEntry(limits, provider.driver, entry);
  if (windows.length === 0) return false;
  return windows.every((window) => {
    const resetMs = Date.parse(window.resetsAt ?? "");
    return (Number.isFinite(resetMs) && resetMs <= nowMs) || window.usedPercent < 100;
  });
}

function cooldownClearedByFreshProbe(
  entry: CooldownEntry,
  provider: ServerProvider,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  settings: RoutingSettings,
  model: string,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  if (entry.failureKind === "auth") return false;
  const httpQuota = assessHttpRelayQuota(provider, sources, settings, nowMs, maxAgeMs);
  if (httpQuota !== null) {
    return (
      httpQuota.latestFreshNonExhaustedCheckedAtMs !== null &&
      httpQuota.latestFreshNonExhaustedCheckedAtMs > entry.failedAtMs
    );
  }
  if (provider.quotaMode === "linked_source" || provider.quotaMode === "off") return false;
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable !== undefined) return false;
  const checkedAtMs = Date.parse(limits.checkedAt);
  if (
    !Number.isFinite(checkedAtMs) ||
    checkedAtMs <= entry.failedAtMs ||
    checkedAtMs < nowMs - maxAgeMs ||
    checkedAtMs > nowMs + MINUTE_MS
  ) {
    return false;
  }
  const windows = applicableWindows(limits, provider.driver, model);
  if (windows.length === 0) return false;
  return windows.every((window) => {
    const resetMs = Date.parse(window.resetsAt ?? "");
    return (Number.isFinite(resetMs) && resetMs <= nowMs) || window.usedPercent < 100;
  });
}

type ParsedSingleAccountIdentity =
  | {
      readonly kind: "email";
      readonly driver: string;
      readonly email: string;
      readonly workspaceId: string;
    }
  | { readonly kind: "fp"; readonly driver: string; readonly fingerprint: string }
  | { readonly kind: "profile"; readonly driver: string; readonly profileId: string }
  | { readonly kind: "fallback" };

function parseSingleAccountIdentityKey(key: string): ParsedSingleAccountIdentity {
  const firstColon = key.indexOf(":");
  if (firstColon <= 0) return { kind: "fallback" };
  const driver = key.slice(0, firstColon);
  if (driver === "instance" || driver === "cpa-pool") return { kind: "fallback" };
  const rest = key.slice(firstColon + 1);
  if (rest.startsWith("email:")) {
    const afterKind = rest.slice("email:".length);
    const workspaceSep = afterKind.indexOf(":");
    if (workspaceSep > 0) {
      return {
        kind: "email",
        driver,
        email: afterKind.slice(0, workspaceSep),
        workspaceId: afterKind.slice(workspaceSep + 1),
      };
    }
  }
  if (rest.startsWith("fp:")) {
    return {
      kind: "fp",
      driver,
      fingerprint: rest.slice("fp:".length),
    };
  }
  if (rest.startsWith("profile:")) {
    return {
      kind: "profile",
      driver,
      profileId: rest.slice("profile:".length),
    };
  }
  return { kind: "fallback" };
}

interface ObservedInstanceWorkspace {
  readonly driver: string;
  readonly email: string;
  readonly workspaceId: string;
}

interface WorkspaceEvidence {
  readonly byInstance: ReadonlyMap<ProviderInstanceId, ObservedInstanceWorkspace>;
  readonly distinctByDriverEmail: ReadonlyMap<string, ReadonlySet<string>>;
  readonly currentIdentitiesByInstance: ReadonlyMap<
    ProviderInstanceId,
    { readonly identity: ProviderAccountIdentity; readonly profileId: string | undefined }
  >;
}

function buildWorkspaceEvidence(
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  observed?: ReadonlyMap<ProviderInstanceId, ObservedInstanceWorkspace>,
): WorkspaceEvidence {
  const byInstance = new Map<ProviderInstanceId, ObservedInstanceWorkspace>(observed);
  const currentIdentitiesByInstance = new Map<
    ProviderInstanceId,
    { readonly identity: ProviderAccountIdentity; readonly profileId: string | undefined }
  >();
  for (const provider of providers) {
    const identity = resolveProviderAccountIdentity(provider, sources);
    const profileId = provider.auth.profileId?.trim() || undefined;
    currentIdentitiesByInstance.set(provider.instanceId, { identity, profileId });
    const parsed =
      identity.kind === "single" ? parseSingleAccountIdentityKey(identity.key) : undefined;
    if (parsed?.kind === "email") {
      if (parsed.workspaceId !== "") {
        byInstance.set(provider.instanceId, {
          driver: parsed.driver,
          email: parsed.email,
          workspaceId: parsed.workspaceId,
        });
      } else {
        const prev = byInstance.get(provider.instanceId);
        if (prev !== undefined && (prev.driver !== parsed.driver || prev.email !== parsed.email)) {
          byInstance.delete(provider.instanceId);
        }
      }
    } else {
      byInstance.delete(provider.instanceId);
    }
  }
  const distinctByDriverEmail = new Map<string, Set<string>>();
  for (const entry of byInstance.values()) {
    const key = `${entry.driver}:${entry.email}`;
    let set = distinctByDriverEmail.get(key);
    if (set === undefined) {
      set = new Set<string>();
      distinctByDriverEmail.set(key, set);
    }
    set.add(entry.workspaceId);
  }
  return { byInstance, distinctByDriverEmail, currentIdentitiesByInstance };
}

function resolveEntryEffectiveWorkspace(
  entry: CooldownEntry,
  evidence: WorkspaceEvidence,
): string | undefined {
  if (entry.accountIdentity.kind !== "single") return undefined;
  const parsed = parseSingleAccountIdentityKey(entry.accountIdentity.key);
  if (parsed.kind !== "email") return undefined;
  if (parsed.workspaceId !== "") return parsed.workspaceId;
  const owner = evidence.byInstance.get(entry.instanceId);
  if (
    owner !== undefined &&
    owner.driver === parsed.driver &&
    owner.email === parsed.email &&
    owner.workspaceId !== ""
  ) {
    return owner.workspaceId;
  }
  return "";
}

function doesUnenrichedEmailEntryApplyToWorkspace(
  entry: CooldownEntry,
  driver: string,
  email: string,
  targetWorkspaceId: string,
  targetInstanceId: ProviderInstanceId | undefined,
  evidence: WorkspaceEvidence,
): boolean {
  if (targetInstanceId !== undefined && targetInstanceId === entry.instanceId) {
    return true;
  }
  const ownerWs = resolveEntryEffectiveWorkspace(entry, evidence) ?? "";
  if (ownerWs !== "") {
    if (targetWorkspaceId === "") return false;
    return ownerWs === targetWorkspaceId;
  }
  const distinct = evidence.distinctByDriverEmail.get(`${driver}:${email}`);
  if (distinct !== undefined && distinct.size > 1) return false;
  if (targetWorkspaceId !== "" && entry.clearedWorkspaces?.has(targetWorkspaceId)) return false;
  if (targetInstanceId !== undefined && entry.clearedInstanceIds?.has(targetInstanceId)) {
    return false;
  }
  return true;
}

function mergeCooldownEntries(existing: CooldownEntry, incoming: CooldownEntry): CooldownEntry {
  const mergedModels = [
    ...new Set([...(existing.failedModels ?? []), ...(incoming.failedModels ?? [])]),
  ];
  return {
    ...existing,
    ...(mergedModels.length > 0 ? { failedModels: mergedModels } : {}),
    failedAtMs: Math.max(existing.failedAtMs, incoming.failedAtMs),
    cooldownUntilMs: Math.max(existing.cooldownUntilMs, incoming.cooldownUntilMs),
    consecutiveFailures: Math.max(existing.consecutiveFailures, incoming.consecutiveFailures),
  };
}

function promoteEnrichedCooldowns(
  current: ReadonlyMap<string, CooldownEntry>,
  evidence: WorkspaceEvidence,
): Map<string, CooldownEntry> | null {
  let next: Map<string, CooldownEntry> | null = null;
  for (const [key, entry] of current) {
    if (entry.accountIdentity.kind !== "single") continue;
    const parsed = parseSingleAccountIdentityKey(entry.accountIdentity.key);
    const isOwnInstanceKey = key === cooldownKey(`instance:${entry.instanceId}`, entry.scope);
    const isOwnAccountKey = key === cooldownKey(entry.accountIdentity.key, entry.scope);
    if (
      parsed.kind === "email" &&
      parsed.workspaceId === "" &&
      (isOwnInstanceKey || isOwnAccountKey)
    ) {
      const ownerWs = resolveEntryEffectiveWorkspace(entry, evidence) ?? "";
      if (ownerWs === "") continue;
      next ??= new Map(current);
      const promotedIdentity: ProviderAccountIdentity = {
        key: `${parsed.driver}:email:${parsed.email}:${ownerWs}`,
        kind: "single",
      };
      const promotedKey = cooldownKey(promotedIdentity.key, entry.scope);
      const { clearedWorkspaces: _cleared, clearedInstanceIds: _clearedIds, ...rest } = entry;
      const promotedEntry: CooldownEntry = { ...rest, accountIdentity: promotedIdentity };
      if (entry.clearedWorkspaces?.has(ownerWs)) {
        next.delete(key);
        continue;
      }
      if (isOwnAccountKey) {
        next.delete(key);
      } else {
        next.set(key, promotedEntry);
      }
      const existing = next.get(promotedKey);
      next.set(
        promotedKey,
        existing ? mergeCooldownEntries(existing, promotedEntry) : promotedEntry,
      );
    } else if (parsed.kind === "profile" && isOwnAccountKey) {
      const owner = evidence.currentIdentitiesByInstance.get(entry.instanceId);
      if (
        owner === undefined ||
        owner.identity.kind !== "single" ||
        owner.profileId !== parsed.profileId
      ) {
        continue;
      }
      const ownerParsed = parseSingleAccountIdentityKey(owner.identity.key);
      if (ownerParsed.kind !== "fp" || ownerParsed.driver !== parsed.driver) continue;
      next ??= new Map(current);
      next.delete(key);
      const promotedKey = cooldownKey(owner.identity.key, entry.scope);
      const promotedEntry: CooldownEntry = { ...entry, accountIdentity: owner.identity };
      const existing = next.get(promotedKey);
      next.set(
        promotedKey,
        existing ? mergeCooldownEntries(existing, promotedEntry) : promotedEntry,
      );
    }
  }
  return next;
}

function accountCooldownKeysForIdentity(identity: ProviderAccountIdentity): ReadonlyArray<string> {
  if (identity.kind !== "single") return [identity.key];
  const parsed = parseSingleAccountIdentityKey(identity.key);
  if (parsed.kind === "email" && parsed.workspaceId !== "") {
    return [identity.key, `${parsed.driver}:email:${parsed.email}:`];
  }
  return [identity.key];
}

function parseAntigravityProfileMintedAtMs(profileId: string | undefined): number | undefined {
  const trimmed = profileId?.trim();
  if (!trimmed) return undefined;
  const match = /^agy-(\d+)-/.exec(trimmed);
  if (!match) return undefined;
  const ms = Number(match[1]);
  return Number.isFinite(ms) ? ms : undefined;
}

function sameVerifiedAccount(
  previous: ProviderAccountIdentity,
  current: ProviderAccountIdentity,
): boolean {
  if (previous.kind !== "single" || current.kind !== "single") return false;
  if (previous.key === current.key) return true;
  const prev = parseSingleAccountIdentityKey(previous.key);
  const curr = parseSingleAccountIdentityKey(current.key);
  if (prev.kind === "email" && curr.kind === "email") {
    return (
      prev.driver === curr.driver &&
      prev.email === curr.email &&
      (prev.workspaceId === "" || curr.workspaceId === "" || prev.workspaceId === curr.workspaceId)
    );
  }
  if (prev.kind === "fp" && curr.kind === "fp") {
    return prev.driver === curr.driver && prev.fingerprint === curr.fingerprint;
  }
  return false;
}

function isConfirmedAccountSwitch(
  previous: ProviderAccountIdentity,
  current: ProviderAccountIdentity,
): boolean {
  if (previous.kind !== "single" || current.kind !== "single") return false;
  if (previous.key === current.key) return false;
  const prev = parseSingleAccountIdentityKey(previous.key);
  const curr = parseSingleAccountIdentityKey(current.key);
  if (prev.kind === "email" && curr.kind === "email") {
    if (prev.driver !== curr.driver || prev.email !== curr.email) return true;
    return (
      prev.workspaceId !== "" && curr.workspaceId !== "" && prev.workspaceId !== curr.workspaceId
    );
  }
  if (prev.kind === "fp" && curr.kind === "fp") {
    return prev.driver !== curr.driver || prev.fingerprint !== curr.fingerprint;
  }
  if (prev.kind === "profile" && curr.kind === "profile") {
    return prev.driver !== curr.driver || prev.profileId !== curr.profileId;
  }
  return false;
}

function isStaleInstanceCooldownForIdentity(
  key: string,
  instancePrefix: string,
  entry: CooldownEntry,
  identity: ProviderAccountIdentity,
  currentProfileId: string | undefined,
  currentTokenFingerprint?: string | undefined,
): boolean {
  if (
    entry.failureKind === "auth" &&
    entry.tokenFingerprint !== undefined &&
    currentTokenFingerprint !== undefined &&
    entry.tokenFingerprint !== currentTokenFingerprint
  ) {
    return true;
  }
  if (!key.startsWith(instancePrefix)) return false;
  if (isConfirmedAccountSwitch(entry.accountIdentity, identity)) return true;
  return (
    entry.authProfileId !== undefined &&
    currentProfileId !== undefined &&
    entry.authProfileId !== currentProfileId &&
    !sameVerifiedAccount(entry.accountIdentity, identity)
  );
}

function doesAccountCooldownEntryApplyToProvider(
  key: string,
  entry: CooldownEntry,
  provider: ServerProvider,
  identity: ProviderAccountIdentity,
  evidence: WorkspaceEvidence,
): boolean {
  if (identity.kind !== "single") {
    return key.startsWith(`${identity.key}\0`);
  }
  const parsed = parseSingleAccountIdentityKey(identity.key);
  if (key.startsWith(`${identity.key}\0`)) {
    if (parsed.kind === "email" && parsed.workspaceId === "") {
      return doesUnenrichedEmailEntryApplyToWorkspace(
        entry,
        parsed.driver,
        parsed.email,
        "",
        provider.instanceId,
        evidence,
      );
    }
    return true;
  }
  if (parsed.kind === "email") {
    const unenrichedAccountKey = `${parsed.driver}:email:${parsed.email}:`;
    const isUnenrichedSiblingInstanceEntry =
      key.startsWith("instance:") &&
      entry.instanceId !== provider.instanceId &&
      entry.accountIdentity.kind === "single" &&
      entry.accountIdentity.key === unenrichedAccountKey;
    const isUnenrichedAliasKey =
      parsed.workspaceId !== "" && key.startsWith(`${unenrichedAccountKey}\0`);
    if (isUnenrichedSiblingInstanceEntry || isUnenrichedAliasKey) {
      return doesUnenrichedEmailEntryApplyToWorkspace(
        entry,
        parsed.driver,
        parsed.email,
        parsed.workspaceId,
        provider.instanceId,
        evidence,
      );
    }
    if (parsed.workspaceId === "") {
      // An un-enriched sibling on the same (driver, email) still inherits an enriched workspace
      // cooldown when no second conflicting workspace exists for that email.
      const entryParsed =
        entry.accountIdentity.kind === "single"
          ? parseSingleAccountIdentityKey(entry.accountIdentity.key)
          : undefined;
      if (
        entryParsed?.kind === "email" &&
        entryParsed.driver === parsed.driver &&
        entryParsed.email === parsed.email &&
        entryParsed.workspaceId !== "" &&
        key.startsWith(`${entry.accountIdentity.key}\0`)
      ) {
        const distinct = evidence.distinctByDriverEmail.get(`${parsed.driver}:${parsed.email}`);
        return distinct === undefined || distinct.size <= 1;
      }
    }
  }
  return false;
}

function activeCooldownFor(
  cooldowns: ReadonlyMap<string, CooldownEntry>,
  provider: ServerProvider,
  identity: ProviderAccountIdentity,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  settings: RoutingSettings,
  model: string,
  nowMs: number,
  maxAgeMs: number,
  evidence: WorkspaceEvidence,
): CooldownEntry | undefined {
  const scope = modelCooldownScope(provider.driver, canonicalModelId(provider.driver, model));
  const instancePrefix = `instance:${provider.instanceId}\0`;
  const currentProfileId = provider.auth.profileId?.trim() || undefined;
  const currentTokenFingerprint = resolveProviderTokenFingerprint(provider);
  const parsedIdentity =
    identity.kind === "single" ? parseSingleAccountIdentityKey(identity.key) : undefined;
  const accountKeys = accountCooldownKeysForIdentity(identity);
  const lookupKeys = new Set<string>([
    cooldownKey(`instance:${provider.instanceId}`, "*"),
    cooldownKey(`instance:${provider.instanceId}`, scope),
    ...accountKeys.flatMap((accountKey) => [
      cooldownKey(accountKey, "*"),
      cooldownKey(accountKey, scope),
    ]),
  ]);
  if (parsedIdentity?.kind === "email") {
    const emailPrefix = `${parsedIdentity.driver}:email:${parsedIdentity.email}:`;
    for (const [key, entry] of cooldowns) {
      if (entry.scope !== "*" && entry.scope !== scope) continue;
      if (
        (parsedIdentity.workspaceId === "" && key.startsWith(emailPrefix)) ||
        (key.startsWith("instance:") &&
          entry.instanceId !== provider.instanceId &&
          entry.accountIdentity.kind === "single" &&
          entry.accountIdentity.key === emailPrefix)
      ) {
        lookupKeys.add(key);
      }
    }
  }
  let latest: CooldownEntry | undefined;
  for (const key of lookupKeys) {
    const entry = cooldowns.get(key);
    if (!entry || entry.cooldownUntilMs <= nowMs) continue;
    if (
      isStaleInstanceCooldownForIdentity(
        key,
        instancePrefix,
        entry,
        identity,
        currentProfileId,
        currentTokenFingerprint,
      )
    ) {
      continue;
    }
    if (
      !key.startsWith(instancePrefix) &&
      !doesAccountCooldownEntryApplyToProvider(key, entry, provider, identity, evidence)
    ) {
      continue;
    }
    if (cooldownClearedByFreshProbe(entry, provider, sources, settings, model, nowMs, maxAgeMs)) {
      continue;
    }
    if (latest === undefined || entry.cooldownUntilMs > latest.cooldownUntilMs) {
      latest = entry;
    }
  }
  return latest;
}

/** False when a cheap model would use quota that the account's stronger models may share. */
function sparesStrongerModels(provider: ServerProvider, modelSlug: string): boolean {
  const costTierOf = (model: ServerProvider["models"][number]) => model.capabilities?.costTier;
  const requested = provider.models.find((model) => model.slug === modelSlug);
  if (requested === undefined || costTierOf(requested) !== "low") return true;
  return provider.models.every((model) => (costTierOf(model) ?? "low") === "low");
}

export function rankQuotaCandidates(input: {
  readonly model: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly allProviders?: ReadonlyArray<ServerProvider> | undefined;
  readonly observedWorkspaces?:
    | ReadonlyMap<ProviderInstanceId, ObservedInstanceWorkspace>
    | undefined;
  readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly settings: RoutingSettings;
  readonly orchestrationCapableInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly cooldowns: ReadonlyMap<string, CooldownEntry>;
  readonly circuits?: ReadonlyMap<string, CircuitBreakerEntry> | undefined;
  readonly activeTurnCounts?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  readonly activeTurnCountsByAccount?: ReadonlyMap<string, number> | undefined;
  readonly maxConcurrentTurnsPerAccount?: number | undefined;
  readonly nowMs: number;
  readonly projectId: ProjectId | null;
  readonly sourceDriver?: ProviderDriverKind | undefined;
  readonly driverKind?: ProviderDriverKind | undefined;
  readonly preferredInstanceId?: ProviderInstanceId | undefined;
  readonly balanceAccounts?: boolean | undefined;
  readonly balanceScopeKey?: string | undefined;
  readonly softAvoidInstanceId?: ProviderInstanceId | undefined;
  readonly recentAssignmentCounts?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  readonly lastAssignedSeqByInstance?: ReadonlyMap<ProviderInstanceId, number> | undefined;
  readonly lastAssignedSeqByScopeInstance?: ReadonlyMap<string, number> | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly remoteWorkspace?: boolean | undefined;
  readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
  readonly allowBalanceRelay?: boolean | undefined;
  readonly excludeInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly excludeAccountKeys?: ReadonlySet<string> | undefined;
  readonly reserveProbe?: boolean | undefined;
  readonly reserveConcurrency?: boolean | undefined;
  readonly maxAgeMs?: number | undefined;
}): ReadonlyArray<RankedQuotaCandidate> {
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const allowBalanceRelay = input.allowBalanceRelay ?? true;
  const balanceAccounts = input.balanceAccounts ?? true;
  const evidence = buildWorkspaceEvidence(
    input.allProviders ?? input.providers,
    input.sources,
    input.observedWorkspaces,
  );
  const pressureOrder = { available: 0, unknown: 1, ahead: 2, "near-limit": 3 } as const;
  const ranked: Array<
    RankedQuotaCandidate & {
      readonly configIndex: number;
      readonly sameDriver: boolean;
      readonly isPreferred: boolean;
      readonly sparesStrongerModels: boolean;
      readonly effectiveScore: number;
      readonly effectiveUrgency: number;
      readonly scopeLastSeq: number;
      readonly globalLastSeq: number;
    }
  > = [];

  for (const [configIndex, provider] of input.providers.entries()) {
    if (input.driverKind !== undefined && provider.driver !== input.driverKind) continue;
    if (input.remoteWorkspace === true && !REMOTE_SUPPORTED_DRIVERS.has(provider.driver)) continue;
    if (input.excludeInstanceIds?.has(provider.instanceId)) continue;
    if (
      !provider.enabled ||
      !provider.installed ||
      !isProviderAvailable(provider) ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      !isProviderAuthReadyForAutoRouting(provider) ||
      !input.orchestrationCapableInstanceIds.has(provider.instanceId) ||
      !resolveProjectProviderInstanceEnabled(
        input.settings,
        input.projectId,
        provider.instanceId,
      ) ||
      isProviderDriverDisallowedForProject(
        input.settings,
        input.projectId,
        provider.driver,
        input.disallowedDrivers,
      )
    ) {
      continue;
    }
    if (
      input.runtimeMode !== undefined &&
      provider.supportedRuntimeModes !== undefined &&
      provider.supportedRuntimeModes.length > 0 &&
      !provider.supportedRuntimeModes.includes(input.runtimeMode)
    ) {
      continue;
    }
    const instanceConfig = Object.hasOwn(input.settings.providerInstances, provider.instanceId)
      ? input.settings.providerInstances[provider.instanceId]
      : undefined;
    const billingKind = resolveProviderBillingKind(instanceConfig, provider.driver);
    if (billingKind === "balance_relay" && !allowBalanceRelay) continue;
    const customModels =
      instanceConfig?.config !== null &&
      typeof instanceConfig?.config === "object" &&
      !Array.isArray(instanceConfig.config)
        ? (instanceConfig.config as { readonly customModels?: unknown }).customModels
        : undefined;
    const resolvedModel = resolveProviderModelForCanonical(provider, input.model, customModels);
    if (!resolvedModel) continue;

    const identity = resolveProviderAccountIdentity(provider, input.sources);
    if (identity.kind === "single" && input.excludeAccountKeys?.has(identity.key)) continue;
    const maxConcurrentTurns =
      input.maxConcurrentTurnsPerAccount ?? DEFAULT_MAX_CONCURRENT_TURNS_PER_NATIVE_ACCOUNT;
    const activeTurnCount = Math.max(
      input.activeTurnCounts?.get(provider.instanceId) ?? 0,
      identity.kind === "single" ? (input.activeTurnCountsByAccount?.get(identity.key) ?? 0) : 0,
    );
    if (
      identity.kind === "single" &&
      billingKind !== "balance_relay" &&
      maxConcurrentTurns > 0 &&
      activeTurnCount >= maxConcurrentTurns
    ) {
      continue;
    }
    const circuitEntry =
      input.circuits?.get(circuitKeyForIdentity(provider.instanceId, identity)) ??
      input.circuits?.get(`instance:${provider.instanceId}`);
    if (isCircuitBlocking(circuitEntry, input.nowMs)) {
      continue;
    }
    if (
      activeCooldownFor(
        input.cooldowns,
        provider,
        identity,
        input.sources,
        input.settings,
        resolvedModel.slug,
        input.nowMs,
        maxAgeMs,
        evidence,
      ) !== undefined
    ) {
      continue;
    }
    const assessment = assessProviderQuota(
      provider,
      input.sources,
      input.settings,
      resolvedModel.slug,
      input.nowMs,
      maxAgeMs,
    );
    if (assessment === "empty_pool" || assessment.status === "exhausted") continue;

    const tier: QuotaRoutingTier =
      billingKind === "balance_relay"
        ? 4
        : assessment.tier1CreditExpiresAtMs !== null
          ? 1
          : assessment.tier2Eligible
            ? 2
            : 3;
    const pressure = pressureOrder[assessment.status];
    const routingPriority = instanceConfig?.routingPriority ?? 0;
    const recentCount = balanceAccounts
      ? (input.recentAssignmentCounts?.get(provider.instanceId) ?? 0)
      : 0;
    const activeTurnsOnAccount =
      identity.kind === "single"
        ? (input.activeTurnCountsByAccount?.get(identity.key) ?? 0)
        : (input.activeTurnCounts?.get(provider.instanceId) ?? 0);
    const softAvoidPenalty =
      balanceAccounts &&
      input.softAvoidInstanceId !== undefined &&
      provider.instanceId === input.softAvoidInstanceId
        ? SOFT_AVOID_SCORE_PENALTY
        : 0;
    const effectiveScore =
      assessment.score -
      recentCount * RECENT_ASSIGNMENT_SCORE_PENALTY -
      activeTurnsOnAccount * ACTIVE_TURN_SCORE_PENALTY -
      softAvoidPenalty;
    const effectiveUrgency =
      assessment.urgency -
      recentCount * RECENT_ASSIGNMENT_URGENCY_PENALTY -
      activeTurnsOnAccount * ACTIVE_TURN_URGENCY_PENALTY -
      (softAvoidPenalty > 0 ? SOFT_AVOID_URGENCY_PENALTY : 0);
    const scopeLastSeq =
      balanceAccounts && input.balanceScopeKey !== undefined
        ? (input.lastAssignedSeqByScopeInstance?.get(
            `${input.balanceScopeKey}\0${provider.instanceId}`,
          ) ?? 0)
        : 0;
    const globalLastSeq = balanceAccounts
      ? (input.lastAssignedSeqByInstance?.get(provider.instanceId) ?? 0)
      : 0;
    ranked.push({
      provider,
      modelSlug: resolvedModel.slug,
      descriptors: resolvedModel.descriptors,
      billingKind,
      accountIdentity: identity,
      tier,
      routingPriority,
      pressure,
      creditExpiresAtMs: assessment.tier1CreditExpiresAtMs ?? Number.POSITIVE_INFINITY,
      urgency: assessment.urgency,
      earliestResetsAtMs: assessment.earliestResetsAtMs,
      headroomPct: assessment.headroomPct,
      score: assessment.score,
      reason:
        tier === 4
          ? "Balance-based relay fallback after own subscription accounts."
          : assessment.reason,
      configIndex,
      sameDriver: input.sourceDriver !== undefined && provider.driver === input.sourceDriver,
      isPreferred:
        input.preferredInstanceId !== undefined &&
        provider.instanceId === input.preferredInstanceId,
      sparesStrongerModels: sparesStrongerModels(provider, resolvedModel.slug),
      effectiveScore,
      effectiveUrgency,
      scopeLastSeq,
      globalLastSeq,
    });
  }

  return ranked
    .toSorted((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.routingPriority !== b.routingPriority) return b.routingPriority - a.routingPriority;
      if (!balanceAccounts && a.isPreferred !== b.isPreferred) {
        return Number(b.isPreferred) - Number(a.isPreferred);
      }
      if (a.tier === 1) {
        return (
          a.creditExpiresAtMs - b.creditExpiresAtMs ||
          a.pressure - b.pressure ||
          b.urgency - a.urgency ||
          b.effectiveScore - a.effectiveScore ||
          a.scopeLastSeq - b.scopeLastSeq ||
          a.globalLastSeq - b.globalLastSeq ||
          Number(b.sameDriver) - Number(a.sameDriver) ||
          Number(b.isPreferred) - Number(a.isPreferred) ||
          a.configIndex - b.configIndex
        );
      }
      if (a.tier === 2) {
        return (
          Number(b.sparesStrongerModels) - Number(a.sparesStrongerModels) ||
          b.effectiveUrgency - a.effectiveUrgency ||
          a.earliestResetsAtMs - b.earliestResetsAtMs ||
          b.effectiveScore - a.effectiveScore ||
          b.headroomPct - a.headroomPct ||
          a.scopeLastSeq - b.scopeLastSeq ||
          a.globalLastSeq - b.globalLastSeq ||
          Number(b.sameDriver) - Number(a.sameDriver) ||
          Number(b.isPreferred) - Number(a.isPreferred) ||
          a.configIndex - b.configIndex
        );
      }
      return (
        a.pressure - b.pressure ||
        Number(b.sparesStrongerModels) - Number(a.sparesStrongerModels) ||
        b.effectiveScore - a.effectiveScore ||
        a.scopeLastSeq - b.scopeLastSeq ||
        a.globalLastSeq - b.globalLastSeq ||
        Number(b.sameDriver) - Number(a.sameDriver) ||
        Number(b.isPreferred) - Number(a.isPreferred) ||
        a.configIndex - b.configIndex
      );
    })
    .map(
      ({
        configIndex: _i,
        sameDriver: _s,
        isPreferred: _p,
        sparesStrongerModels: _sm,
        effectiveScore: _e,
        effectiveUrgency: _eu,
        scopeLastSeq: _sl,
        globalLastSeq: _gl,
        ...candidate
      }) => candidate,
    );
}

function countEnabledSameModelAccounts(input: {
  readonly model: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly settings: RoutingSettings;
  readonly orchestrationCapableInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly projectId: ProjectId | null;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly remoteWorkspace?: boolean | undefined;
  readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
  readonly driverKind?: ProviderDriverKind | undefined;
  readonly allowBalanceRelay?: boolean | undefined;
}): number {
  const allowBalanceRelay = input.allowBalanceRelay ?? false;
  const distinctIdentities: Array<ProviderAccountIdentity> = [];
  for (const provider of input.providers) {
    if (input.driverKind !== undefined && provider.driver !== input.driverKind) continue;
    if (input.remoteWorkspace === true && !REMOTE_SUPPORTED_DRIVERS.has(provider.driver)) continue;
    if (
      !provider.enabled ||
      !provider.installed ||
      !isProviderAvailable(provider) ||
      provider.status === "error" ||
      provider.status === "disabled" ||
      !isProviderAuthReadyForAutoRouting(provider) ||
      !input.orchestrationCapableInstanceIds.has(provider.instanceId) ||
      !resolveProjectProviderInstanceEnabled(
        input.settings,
        input.projectId,
        provider.instanceId,
      ) ||
      isProviderDriverDisallowedForProject(
        input.settings,
        input.projectId,
        provider.driver,
        input.disallowedDrivers,
      )
    ) {
      continue;
    }
    if (
      input.runtimeMode !== undefined &&
      provider.supportedRuntimeModes !== undefined &&
      provider.supportedRuntimeModes.length > 0 &&
      !provider.supportedRuntimeModes.includes(input.runtimeMode)
    ) {
      continue;
    }
    const instanceConfig = Object.hasOwn(input.settings.providerInstances, provider.instanceId)
      ? input.settings.providerInstances[provider.instanceId]
      : undefined;
    const billingKind = resolveProviderBillingKind(instanceConfig, provider.driver);
    if (billingKind === "balance_relay" && !allowBalanceRelay) continue;
    const customModels =
      instanceConfig?.config !== null &&
      typeof instanceConfig?.config === "object" &&
      !Array.isArray(instanceConfig.config)
        ? (instanceConfig.config as { readonly customModels?: unknown }).customModels
        : undefined;
    if (!resolveProviderModelForCanonical(provider, input.model, customModels)) continue;
    const identity = resolveProviderAccountIdentity(provider, input.sources);
    if (identity.confidence === "unconfirmed") continue;
    if (
      identity.kind === "single"
        ? !distinctIdentities.some((existing) =>
            areProviderAccountIdentitiesSame(existing, identity),
          )
        : !distinctIdentities.some((existing) => existing.key === `instance:${provider.instanceId}`)
    ) {
      distinctIdentities.push(
        identity.kind === "single"
          ? identity
          : { key: `instance:${provider.instanceId}`, kind: "pool", confidence: "confirmed" },
      );
    }
  }
  return distinctIdentities.length;
}

const PROACTIVE_NEAR_LIMIT_USED_PERCENT = 90;
const PROACTIVE_NEAR_LIMIT_MIN_HEADROOM_GAIN_PERCENT = 20;

export type PreTurnSwitchReason = "proactive_near_limit_handoff" | "exhausted_pre_turn_switch";

export type PreTurnSwitchDecision =
  | { readonly kind: "stay" }
  | { readonly kind: "all_exhausted" }
  | {
      readonly kind: "switch";
      readonly reason: PreTurnSwitchReason;
      readonly selection: QuotaRouteSelection;
      readonly currentRemainingPercent: number;
      readonly targetRemainingPercent: number;
    };

/** `accountKeys` plus every key that is, or may be, the same account as `instanceId`. */
function withSameAccountKeys(
  ctx: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  },
  instanceId: ProviderInstanceId,
  accountKeys?: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  const provider = ctx.providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) return accountKeys;
  const identity = resolveProviderAccountIdentity(provider, ctx.sources);
  if (identity.kind !== "single") return accountKeys;
  const merged = new Set(accountKeys);
  merged.add(identity.key);
  for (const candidate of ctx.providers) {
    const candidateIdentity = resolveProviderAccountIdentity(candidate, ctx.sources);
    if (
      candidateIdentity.kind === "single" &&
      (areProviderAccountIdentitiesSame(identity, candidateIdentity) ||
        candidateIdentity.confidence === "unconfirmed")
    ) {
      merged.add(candidateIdentity.key);
    }
  }
  return merged;
}

export interface AssessPreTurnSwitchInput {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly sourceDriver?: ProviderDriverKind | undefined;
  readonly sourceOptions?: ModelSelection["options"] | undefined;
  readonly projectId: ProjectId | null;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly remoteWorkspace?: boolean | undefined;
  readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
  readonly allowBalanceRelay?: boolean | undefined;
  readonly excludeInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
  readonly settings?: RoutingSettings | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
}

interface NextRouteInput {
  /** The limited account for `model`, when its own reset is tracked elsewhere. */
  readonly excludeInstanceId?: ProviderInstanceId | undefined;
  readonly model: string;
  readonly fallbackModels: ReadonlyArray<string>;
  readonly projectId: ProjectId | null;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly remoteWorkspace?: boolean | undefined;
  readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
  readonly allowBalanceRelay: boolean;
}

export class QuotaRoutingService extends Context.Service<
  QuotaRoutingService,
  {
    readonly selectForModel: (
      input: SelectForModelInput,
    ) => Effect.Effect<Option.Option<QuotaRouteSelection>>;
    readonly selectForChain: (
      input: SelectForChainInput,
    ) => Effect.Effect<Option.Option<QuotaRouteSelection>>;
    readonly isInstanceHealthyForModel: (input: IsInstanceHealthyInput) => Effect.Effect<boolean>;
    readonly assessPreTurnSwitch: (
      input: AssessPreTurnSwitchInput,
    ) => Effect.Effect<PreTurnSwitchDecision>;
    /** When an account for `model`, or for one of `fallbackModels`, next has quota. */
    readonly nextRouteAtMs: (input: NextRouteInput) => Effect.Effect<number | null>;
    readonly hasSameModelMultiAccountPool: (input: {
      readonly model: string;
      readonly projectId: ProjectId | null;
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly remoteWorkspace?: boolean | undefined;
      readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
      readonly driverKind?: ProviderDriverKind | undefined;
      readonly allowBalanceRelay?: boolean | undefined;
      readonly providers?: ReadonlyArray<ServerProvider> | undefined;
      readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
      readonly settings?: RoutingSettings | undefined;
      readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
    }) => Effect.Effect<boolean>;
    readonly recordFailure: (input: RecordFailureInput) => Effect.Effect<void>;
    readonly recordTransientFailure: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly failedAtMs?: number | undefined;
      readonly startedAtMs?: number | undefined;
      readonly runId?: string | undefined;
    }) => Effect.Effect<CircuitBreakerStatus>;
    readonly recordSuccess: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly startedAtMs?: number | undefined;
      readonly runId?: string | undefined;
    }) => Effect.Effect<void>;
    readonly releaseHalfOpenProbe: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly runId?: string | undefined;
    }) => Effect.Effect<void>;
    readonly getCircuitState: (
      instanceId: ProviderInstanceId,
      nowMs?: number,
    ) => Effect.Effect<CircuitBreakerStatus>;
    readonly registerActiveTurn: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly runId: string;
      readonly reservationId?: string | undefined;
    }) => Effect.Effect<void>;
    readonly releaseActiveTurn: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly runId: string;
    }) => Effect.Effect<void>;
    readonly releasePendingTurnReservation: (reservationId: string) => Effect.Effect<void>;
    readonly getActiveTurnCount: (instanceId: ProviderInstanceId) => Effect.Effect<number>;
    readonly clearCooldown: (input: ClearCooldownInput) => Effect.Effect<void>;
    readonly getCooldownStatus: (
      instanceId: ProviderInstanceId,
      nowMs?: number,
    ) => Effect.Effect<QuotaCooldownStatus>;
    readonly getObservabilitySnapshot: (
      nowMs?: number,
    ) => Effect.Effect<QuotaRoutingObservabilitySnapshot>;
  }
>()("t3/usage/QuotaRoutingService") {}

const make = Effect.gen(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const adapterRegistry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const healthStore = Option.isSome(sqlOption)
    ? makeQuotaAccountHealthStore(sqlOption.value)
    : undefined;

  const initialCooldowns = new Map<string, CooldownEntry>();
  const initialCircuits = new Map<string, CircuitBreakerEntry>();
  if (healthStore !== undefined) {
    const bootNowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const persisted = yield* healthStore.loadAll(bootNowMs);
    for (const row of persisted) {
      if (row.scope === CIRCUIT_HEALTH_SCOPE || row.failureKind === "circuit") {
        const cKey = row.accountKind === "single" ? row.accountKey : row.entityKey;
        initialCircuits.set(cKey, {
          circuitKey: cKey,
          instanceId: row.instanceId,
          accountIdentity: { key: row.accountKey, kind: row.accountKind },
          ...(row.tokenFingerprint === undefined ? {} : { tokenFingerprint: row.tokenFingerprint }),
          state: row.circuitState,
          failureCount: row.circuitFailureCount,
          windowStartedAtMs: row.circuitWindowStartedAtMs ?? row.failedAtMs,
          ...(row.circuitOpenedAtMs === undefined ? {} : { openedAtMs: row.circuitOpenedAtMs }),
          cooldownUntilMs: row.cooldownUntilMs,
          ...(row.circuitHalfOpenUntilMs === undefined
            ? {}
            : { halfOpenProbeLeaseUntilMs: row.circuitHalfOpenUntilMs }),
          updatedAtMs: row.updatedAtMs,
        });
      } else {
        initialCooldowns.set(cooldownKey(row.entityKey, row.scope), {
          instanceId: row.instanceId,
          accountIdentity: { key: row.accountKey, kind: row.accountKind },
          ...(row.authProfileId === undefined ? {} : { authProfileId: row.authProfileId }),
          ...(row.tokenFingerprint === undefined ? {} : { tokenFingerprint: row.tokenFingerprint }),
          failureKind: row.failureKind,
          ...(row.resetAt === undefined ? {} : { resetAt: row.resetAt }),
          ...(row.clearedWorkspaces === undefined
            ? {}
            : { clearedWorkspaces: new Set(row.clearedWorkspaces) }),
          ...(row.clearedInstanceIds === undefined
            ? {}
            : { clearedInstanceIds: new Set(row.clearedInstanceIds) }),
          scope: row.scope,
          ...(row.failedModels === undefined ? {} : { failedModels: row.failedModels }),
          ...(row.sourceId === undefined ? {} : { sourceId: row.sourceId }),
          ...(row.sourceEndpoint === undefined ? {} : { sourceEndpoint: row.sourceEndpoint }),
          failedAtMs: row.failedAtMs,
          cooldownUntilMs: row.cooldownUntilMs,
          consecutiveFailures: row.consecutiveFailures,
        });
      }
    }
  }

  const cooldownsRef = yield* Ref.make<ReadonlyMap<string, CooldownEntry>>(initialCooldowns);
  const circuitsRef = yield* Ref.make<ReadonlyMap<string, CircuitBreakerEntry>>(initialCircuits);
  const activeTurnsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ReadonlySet<string>>>(
    new Map(),
  );
  const pendingReservationsRef = yield* Ref.make<ReadonlyArray<PendingTurnReservation>>([]);
  const runSessionBindingsRef = yield* Ref.make<
    ReadonlyMap<
      string,
      {
        readonly instanceId: ProviderInstanceId;
        readonly accountKey: string;
        readonly tokenFingerprint: string | undefined;
      }
    >
  >(new Map());
  const MAX_RUN_SESSION_BINDINGS = 512;
  const lastLazyRefreshAtRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, number>>(new Map());
  const persistLock = yield* Semaphore.make(1);

  const serializeHealthSnapshot = (
    cooldowns: ReadonlyMap<string, CooldownEntry>,
    circuits: ReadonlyMap<string, CircuitBreakerEntry>,
    nowMs: number,
  ): ReadonlyArray<QuotaAccountHealthRecord> => {
    const records: Array<QuotaAccountHealthRecord> = [];
    for (const [key, entry] of cooldowns) {
      const [entityKey, scope] = splitCooldownKey(key);
      records.push({
        entityKey,
        scope,
        instanceId: entry.instanceId,
        accountKey: entry.accountIdentity.key,
        accountKind: entry.accountIdentity.kind,
        ...(entry.authProfileId === undefined ? {} : { authProfileId: entry.authProfileId }),
        ...(entry.tokenFingerprint === undefined
          ? {}
          : { tokenFingerprint: entry.tokenFingerprint }),
        ...(entry.failedModels === undefined ? {} : { failedModels: entry.failedModels }),
        ...(entry.clearedWorkspaces === undefined
          ? {}
          : { clearedWorkspaces: [...entry.clearedWorkspaces] }),
        ...(entry.clearedInstanceIds === undefined
          ? {}
          : { clearedInstanceIds: [...entry.clearedInstanceIds] }),
        ...(entry.sourceId === undefined ? {} : { sourceId: entry.sourceId }),
        ...(entry.sourceEndpoint === undefined ? {} : { sourceEndpoint: entry.sourceEndpoint }),
        failedAtMs: entry.failedAtMs,
        cooldownUntilMs: entry.cooldownUntilMs,
        resetAt: entry.resetAt ?? null,
        consecutiveFailures: entry.consecutiveFailures,
        failureKind: entry.failureKind ?? "quota",
        circuitState: "closed",
        circuitFailureCount: 0,
        updatedAtMs: nowMs,
      });
    }
    for (const circuit of circuits.values()) {
      if (circuit.state === "closed" && circuit.failureCount === 0) continue;
      records.push({
        entityKey: circuit.circuitKey,
        scope: CIRCUIT_HEALTH_SCOPE,
        instanceId: circuit.instanceId,
        accountKey: circuit.accountIdentity.key,
        accountKind: circuit.accountIdentity.kind,
        ...(circuit.tokenFingerprint === undefined
          ? {}
          : { tokenFingerprint: circuit.tokenFingerprint }),
        failedAtMs: circuit.windowStartedAtMs,
        cooldownUntilMs: circuit.cooldownUntilMs,
        resetAt: null,
        consecutiveFailures: circuit.failureCount,
        failureKind: "circuit",
        circuitState: circuit.state,
        circuitFailureCount: circuit.failureCount,
        circuitWindowStartedAtMs: circuit.windowStartedAtMs,
        ...(circuit.openedAtMs === undefined ? {} : { circuitOpenedAtMs: circuit.openedAtMs }),
        ...(circuit.halfOpenProbeLeaseUntilMs === undefined
          ? {}
          : { circuitHalfOpenUntilMs: circuit.halfOpenProbeLeaseUntilMs }),
        updatedAtMs: circuit.updatedAtMs,
      });
    }
    return records;
  };

  const persistHealth = (nowMs: number) =>
    healthStore === undefined
      ? Effect.void
      : persistLock.withPermits(1)(
          Effect.gen(function* () {
            const cooldowns = yield* Ref.get(cooldownsRef);
            const circuits = yield* Ref.get(circuitsRef);
            yield* healthStore.replaceAll(serializeHealthSnapshot(cooldowns, circuits, nowMs));
          }),
        );

  const snapshotActiveTurnCounts = Effect.fnUntraced(function* (
    providers: ReadonlyArray<ServerProvider>,
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
    nowMs: number,
  ) {
    const activeMap = yield* Ref.get(activeTurnsRef);
    const pendingList = yield* Ref.modify(pendingReservationsRef, (current) => {
      const live = current.filter((reservation) => reservation.expiresAtMs > nowMs);
      return [live, live.length === current.length ? current : live] as const;
    });
    const countsByInstance = new Map<ProviderInstanceId, number>();
    const runsByAccount = new Map<string, Set<string>>();
    const identityByInstance = new Map<ProviderInstanceId, ProviderAccountIdentity>();
    for (const provider of providers) {
      identityByInstance.set(
        provider.instanceId,
        resolveProviderAccountIdentity(provider, sources),
      );
    }
    for (const [instanceId, runs] of activeMap) {
      if (runs.size === 0) continue;
      countsByInstance.set(instanceId, runs.size);
      const identity = identityByInstance.get(instanceId);
      if (identity?.kind === "single") {
        let accountRuns = runsByAccount.get(identity.key);
        if (accountRuns === undefined) {
          accountRuns = new Set<string>();
          runsByAccount.set(identity.key, accountRuns);
        }
        for (const runId of runs) accountRuns.add(runId);
      }
    }
    const countsByAccount = new Map<string, number>();
    for (const [accountKey, runs] of runsByAccount) {
      countsByAccount.set(accountKey, runs.size);
    }
    for (const reservation of pendingList) {
      countsByInstance.set(
        reservation.instanceId,
        (countsByInstance.get(reservation.instanceId) ?? 0) + 1,
      );
      const accountKey =
        reservation.accountKey ??
        (() => {
          const identity = identityByInstance.get(reservation.instanceId);
          return identity?.kind === "single" ? identity.key : undefined;
        })();
      if (accountKey !== undefined) {
        countsByAccount.set(accountKey, (countsByAccount.get(accountKey) ?? 0) + 1);
      }
    }
    return { activeTurnCounts: countsByInstance, activeTurnCountsByAccount: countsByAccount };
  });

  let reservationSeq = 0;
  const reservePendingTurn = (instanceId: ProviderInstanceId, accountKey: string, nowMs: number) =>
    Ref.modify(pendingReservationsRef, (current) => {
      const reservationId = `res:${++reservationSeq}:${nowMs}`;
      return [
        reservationId,
        [
          ...current.filter((reservation) => reservation.expiresAtMs > nowMs),
          {
            reservationId,
            instanceId,
            accountKey,
            expiresAtMs: nowMs + PENDING_TURN_RESERVATION_TTL_MS,
          },
        ],
      ] as const;
    });

  const releasePendingTurnReservation: QuotaRoutingService["Service"]["releasePendingTurnReservation"] =
    Effect.fn("QuotaRoutingService.releasePendingTurnReservation")(function* (reservationId) {
      yield* Ref.update(pendingReservationsRef, (current) =>
        current.filter((reservation) => reservation.reservationId !== reservationId),
      );
    });

  const claimHalfOpenProbeIfNeeded = (
    instanceId: ProviderInstanceId,
    identity: ProviderAccountIdentity,
    nowMs: number,
  ) =>
    Ref.modify(circuitsRef, (current) => {
      const primaryKey = circuitKeyForIdentity(instanceId, identity);
      const fallbackKey = `instance:${instanceId}`;
      const matchedKey = current.has(primaryKey)
        ? primaryKey
        : current.has(fallbackKey)
          ? fallbackKey
          : undefined;
      if (matchedKey === undefined) return [false, current] as const;
      const entry = current.get(matchedKey)!;
      if (entry.state === "closed") return [false, current] as const;
      if (isCircuitBlocking(entry, nowMs)) return [false, current] as const;
      const next = new Map(current);
      next.set(matchedKey, {
        ...entry,
        state: "half_open",
        halfOpenProbeLeaseUntilMs: nowMs + CIRCUIT_HALF_OPEN_PROBE_LEASE_MS,
        halfOpenProbeRunId: undefined,
        updatedAtMs: nowMs,
      });
      return [true, next] as const;
    });

  const lazyRefreshStaleCandidates = Effect.fn("QuotaRoutingService.lazyRefreshStaleCandidates")(
    function* (input: {
      readonly models: ReadonlyArray<string>;
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
      readonly settings: RoutingSettings;
      readonly orchestrationCapableInstanceIds: ReadonlySet<ProviderInstanceId>;
      readonly nowMs: number;
      readonly maxAgeMs: number;
      readonly projectId: ProjectId | null;
      readonly driverKind?: ProviderDriverKind | undefined;
      readonly remoteWorkspace?: boolean | undefined;
      readonly disallowedDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
      readonly excludeInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
    }) {
      const refreshUsageLimits = providerRegistry.refreshUsageLimits;
      if (typeof refreshUsageLimits !== "function") return false;
      const lastAttemptMap = yield* Ref.get(lastLazyRefreshAtRef);
      const cooldowns = yield* Ref.get(cooldownsRef);
      const circuits = yield* Ref.get(circuitsRef);
      const observedWorkspaces = yield* Ref.get(observedWorkspacesRef);
      const evidence = buildWorkspaceEvidence(input.providers, input.sources, observedWorkspaces);
      const staleCandidates: Array<ProviderInstanceId> = [];
      for (const provider of input.providers) {
        if (staleCandidates.length >= MAX_LAZY_REFRESH_CANDIDATES) break;
        if (
          provider.quotaMode === "off" ||
          provider.quotaMode === "local_estimate" ||
          provider.quotaMode === "linked_source"
        ) {
          continue;
        }
        if (input.driverKind !== undefined && provider.driver !== input.driverKind) continue;
        if (input.remoteWorkspace === true && !REMOTE_SUPPORTED_DRIVERS.has(provider.driver)) {
          continue;
        }
        if (input.excludeInstanceIds?.has(provider.instanceId)) continue;
        if (
          !provider.enabled ||
          !provider.installed ||
          !isProviderAvailable(provider) ||
          provider.status === "error" ||
          provider.status === "disabled" ||
          provider.auth.status === "unauthenticated" ||
          !input.orchestrationCapableInstanceIds.has(provider.instanceId) ||
          !resolveProjectProviderInstanceEnabled(
            input.settings,
            input.projectId,
            provider.instanceId,
          ) ||
          isProviderDriverDisallowedForProject(
            input.settings,
            input.projectId,
            provider.driver,
            input.disallowedDrivers,
          )
        ) {
          continue;
        }
        const instanceConfig = Object.hasOwn(input.settings.providerInstances, provider.instanceId)
          ? input.settings.providerInstances[provider.instanceId]
          : undefined;
        const customModels =
          instanceConfig?.config !== null &&
          typeof instanceConfig?.config === "object" &&
          !Array.isArray(instanceConfig.config)
            ? (instanceConfig.config as { readonly customModels?: unknown }).customModels
            : undefined;
        const matchingModels = input.models
          .map((model) => resolveProviderModelForCanonical(provider, model, customModels))
          .filter((resolved): resolved is NonNullable<typeof resolved> => resolved !== undefined);
        if (matchingModels.length === 0) continue;
        const identity = resolveProviderAccountIdentity(provider, input.sources);
        const circuitEntry =
          circuits.get(circuitKeyForIdentity(provider.instanceId, identity)) ??
          circuits.get(`instance:${provider.instanceId}`);
        if (isCircuitBlocking(circuitEntry, input.nowMs)) continue;
        const allModelsCoolingDown = matchingModels.every(
          (resolved) =>
            activeCooldownFor(
              cooldowns,
              provider,
              identity,
              input.sources,
              input.settings,
              resolved.slug,
              input.nowMs,
              input.maxAgeMs,
              evidence,
            ) !== undefined,
        );
        if (allModelsCoolingDown) continue;
        const limits = provider.usageLimits;
        const checkedAtMs = limits ? Date.parse(limits.checkedAt) : Number.NaN;
        const isStale =
          !limits || !Number.isFinite(checkedAtMs) || checkedAtMs < input.nowMs - input.maxAgeMs;
        if (!isStale) continue;
        const lastAttempt = lastAttemptMap.get(provider.instanceId);
        if (lastAttempt !== undefined && input.nowMs - lastAttempt < LAZY_REFRESH_COOLDOWN_MS) {
          continue;
        }
        staleCandidates.push(provider.instanceId);
      }
      if (staleCandidates.length === 0) return false;
      yield* Ref.update(lastLazyRefreshAtRef, (current) => {
        const next = new Map(current);
        for (const id of staleCandidates) next.set(id, input.nowMs);
        return next;
      });
      yield* Effect.forEach(
        staleCandidates,
        (instanceId) =>
          Effect.suspend(() => refreshUsageLimits(instanceId)).pipe(
            Effect.timeoutOption(LAZY_REFRESH_TIMEOUT_MS),
            Effect.catchDefect(() => Effect.void),
            Effect.ignore,
          ),
        { concurrency: MAX_LAZY_REFRESH_CANDIDATES, discard: true },
      );
      return true;
    },
  );
  const observedWorkspacesRef = yield* Ref.make<
    ReadonlyMap<ProviderInstanceId, ObservedInstanceWorkspace>
  >(new Map());
  interface ObservedInstanceSession {
    readonly identity: ProviderAccountIdentity;
    readonly profileId: string | undefined;
    readonly lastObservedAtMs: number;
    /** Provable lower bound on the last account switch (the last time the previous account was observed). */
    readonly previousAccountObservedAtMs: number | undefined;
  }
  const instanceSessionStateRef = yield* Ref.make<
    ReadonlyMap<ProviderInstanceId, ObservedInstanceSession>
  >(new Map());

  const observeProviders = Effect.fn("QuotaRoutingService.observeProviders")(function* (
    providers: ReadonlyArray<ServerProvider>,
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
    nowMs: number,
  ) {
    const freshProviders = yield* Ref.modify(instanceSessionStateRef, (current) => {
      let next: Map<ProviderInstanceId, ObservedInstanceSession> | null = null;
      const accepted: Array<ServerProvider> = [];
      for (const provider of providers) {
        const identity = resolveProviderAccountIdentity(provider, sources);
        const profileId = provider.auth.profileId?.trim() || undefined;
        const prev = current.get(provider.instanceId);
        if (prev === undefined) {
          accepted.push(provider);
          next ??= new Map(current);
          next.set(provider.instanceId, {
            identity,
            profileId,
            lastObservedAtMs: nowMs,
            previousAccountObservedAtMs: undefined,
          });
          continue;
        }
        if (nowMs < prev.lastObservedAtMs) {
          continue;
        }
        accepted.push(provider);
        const switched =
          isConfirmedAccountSwitch(prev.identity, identity) ||
          (prev.profileId !== undefined &&
            profileId !== undefined &&
            prev.profileId !== profileId &&
            !sameVerifiedAccount(prev.identity, identity));
        if (
          switched ||
          prev.identity.key !== identity.key ||
          prev.profileId !== profileId ||
          nowMs > prev.lastObservedAtMs
        ) {
          next ??= new Map(current);
          next.set(provider.instanceId, {
            identity,
            profileId,
            lastObservedAtMs: Math.max(prev.lastObservedAtMs, nowMs),
            previousAccountObservedAtMs: switched
              ? prev.lastObservedAtMs
              : prev.previousAccountObservedAtMs,
          });
        }
      }
      return [accepted, next ?? current] as const;
    });
    const evidence = yield* Ref.modify(observedWorkspacesRef, (current) => {
      const nextEvidence = buildWorkspaceEvidence(freshProviders, sources, current);
      return [nextEvidence, nextEvidence.byInstance] as const;
    });
    if (freshProviders.length > 0) {
      const fingerprintByInstance = new Map<ProviderInstanceId, string>();
      const identityByInstance = new Map<ProviderInstanceId, ProviderAccountIdentity>();
      for (const provider of freshProviders) {
        const fp = resolveProviderTokenFingerprint(provider);
        if (fp !== undefined) fingerprintByInstance.set(provider.instanceId, fp);
        identityByInstance.set(
          provider.instanceId,
          resolveProviderAccountIdentity(provider, sources),
        );
      }
      const clearedByFingerprint = yield* Ref.modify(cooldownsRef, (current) => {
        let next = promoteEnrichedCooldowns(current, evidence);
        let clearedAny = false;
        const source = next ?? current;
        for (const [key, entry] of source) {
          if (entry.failureKind !== "auth") continue;
          const currentFp = fingerprintByInstance.get(entry.instanceId);
          if (
            currentFp === undefined ||
            entry.tokenFingerprint === undefined ||
            currentFp === entry.tokenFingerprint
          ) {
            continue;
          }
          const isOwnInstanceKey = key.startsWith(`instance:${entry.instanceId}\0`);
          const currentIdentity = identityByInstance.get(entry.instanceId);
          const sameAccountReauth =
            currentIdentity !== undefined &&
            sameVerifiedAccount(entry.accountIdentity, currentIdentity);
          // Only clear instance-scoped auth keys or same-account re-auth keys; never wipe a sibling alias's shared auth lock.
          if (isOwnInstanceKey || sameAccountReauth) {
            next ??= new Map(source);
            next.delete(key);
            clearedAny = true;
          }
        }
        return [clearedAny, next ?? current] as const;
      });
      const clearedCircuitByFingerprint = yield* Ref.modify(circuitsRef, (current) => {
        let next: Map<string, CircuitBreakerEntry> | null = null;
        for (const [cKey, entry] of current) {
          const currentFp = fingerprintByInstance.get(entry.instanceId);
          if (
            currentFp === undefined ||
            entry.tokenFingerprint === undefined ||
            currentFp === entry.tokenFingerprint
          ) {
            continue;
          }
          const currentIdentity = identityByInstance.get(entry.instanceId);
          const isOwnInstanceKey = cKey === `instance:${entry.instanceId}`;
          const sameAccountReauth =
            currentIdentity !== undefined &&
            sameVerifiedAccount(entry.accountIdentity, currentIdentity);
          if (isOwnInstanceKey || sameAccountReauth) {
            next ??= new Map(current);
            next.delete(cKey);
          }
        }
        return [next !== null, next ?? current] as const;
      });
      if (clearedByFingerprint || clearedCircuitByFingerprint) {
        yield* persistHealth(nowMs);
      }
    }
    return evidence;
  });
  // Serialize ledger reads and assignment recording so parallel subagent fan-out spreads across accounts.
  const selectionLock = yield* Semaphore.make(1);
  interface AssignmentLedger {
    readonly seq: number;
    readonly recentByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<number>>;
    readonly lastSeqByInstance: ReadonlyMap<ProviderInstanceId, number>;
    readonly lastSeqByScopeInstance: ReadonlyMap<string, number>;
  }
  const assignmentLedgerRef = yield* Ref.make<AssignmentLedger>({
    seq: 0,
    recentByInstance: new Map(),
    lastSeqByInstance: new Map(),
    lastSeqByScopeInstance: new Map(),
  });

  const snapshotBalancingState = (ledger: AssignmentLedger, nowMs: number) => {
    const cutoff = nowMs - RECENT_ASSIGNMENT_WINDOW_MS;
    const recentAssignmentCounts = new Map<ProviderInstanceId, number>();
    for (const [instanceId, timestamps] of ledger.recentByInstance) {
      let active = 0;
      for (const ts of timestamps) {
        if (ts >= cutoff) active += 1;
      }
      if (active > 0) recentAssignmentCounts.set(instanceId, active);
    }
    return {
      recentAssignmentCounts,
      lastAssignedSeqByInstance: ledger.lastSeqByInstance,
      lastAssignedSeqByScopeInstance: ledger.lastSeqByScopeInstance,
    };
  };

  const recordAssignment = (
    instanceId: ProviderInstanceId,
    balanceScopeKey: string | undefined,
    nowMs: number,
  ) =>
    Ref.update(assignmentLedgerRef, (ledger) => {
      const seq = ledger.seq + 1;
      const cutoff = nowMs - RECENT_ASSIGNMENT_WINDOW_MS;
      const nextRecent = new Map(ledger.recentByInstance);
      const prevTimestamps = nextRecent.get(instanceId) ?? [];
      const pruned = prevTimestamps.filter((ts) => ts >= cutoff);
      pruned.push(nowMs);
      nextRecent.set(instanceId, pruned);

      const nextLastSeq = new Map(ledger.lastSeqByInstance);
      nextLastSeq.set(instanceId, seq);

      const nextScopeSeq = new Map(ledger.lastSeqByScopeInstance);
      if (balanceScopeKey !== undefined) {
        const key = `${balanceScopeKey}\0${instanceId}`;
        nextScopeSeq.delete(key);
        nextScopeSeq.set(key, seq);
        if (nextScopeSeq.size > MAX_SCOPE_ASSIGNMENT_KEYS) {
          const oldest = nextScopeSeq.keys().next().value;
          if (oldest !== undefined) nextScopeSeq.delete(oldest);
        }
      }
      return {
        seq,
        recentByInstance: nextRecent,
        lastSeqByInstance: nextLastSeq,
        lastSeqByScopeInstance: nextScopeSeq,
      };
    });

  const loadContext = Effect.fnUntraced(function* (input: {
    readonly providers?: ReadonlyArray<ServerProvider> | undefined;
    readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
    readonly settings?: RoutingSettings | undefined;
    readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
    readonly nowMs?: number | undefined;
  }) {
    const observedAtMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const providers = input.providers ?? (yield* providerRegistry.getProviders);
    const sources = input.sources ?? (yield* usageLimitSources.current);
    const settings = input.settings ?? (yield* serverSettings.getSettings.pipe(Effect.orDie));
    const orchestrationCapableInstanceIds =
      input.orchestrationCapableInstanceIds ?? new Set(yield* adapterRegistry.list());
    const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    return { providers, sources, settings, orchestrationCapableInstanceIds, nowMs, observedAtMs };
  });

  const selectForModel: QuotaRoutingService["Service"]["selectForModel"] = Effect.fn(
    "QuotaRoutingService.selectForModel",
  )(function* (input) {
    let ctx = yield* loadContext(input);
    if (input.providers === undefined) {
      const refreshed = yield* lazyRefreshStaleCandidates({
        models: [input.model],
        providers: ctx.providers,
        sources: ctx.sources,
        settings: ctx.settings,
        orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
        nowMs: ctx.nowMs,
        maxAgeMs: input.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
        projectId: input.projectId,
        driverKind: input.driverKind,
        remoteWorkspace: input.remoteWorkspace,
        disallowedDrivers: input.disallowedDrivers,
        excludeInstanceIds: input.excludeInstanceIds,
      });
      if (refreshed) {
        ctx = yield* loadContext(input);
      }
    }
    const evidence = yield* observeProviders(ctx.providers, ctx.sources, ctx.observedAtMs);
    const effectiveExcludeAccountKeys =
      input.excludeSameAccountAsInstanceId === undefined
        ? input.excludeAccountKeys
        : withSameAccountKeys(ctx, input.excludeSameAccountAsInstanceId, input.excludeAccountKeys);
    const result = yield* selectionLock.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
        const cooldowns = yield* Ref.get(cooldownsRef);
        const circuits = yield* Ref.get(circuitsRef);
        const activeTurns = yield* snapshotActiveTurnCounts(ctx.providers, ctx.sources, nowMs);
        const ledger = yield* Ref.get(assignmentLedgerRef);
        const balancing = snapshotBalancingState(ledger, nowMs);
        const ranked = rankQuotaCandidates({
          ...input,
          balanceAccounts: input.balanceAccounts ?? true,
          ...ctx,
          ...(effectiveExcludeAccountKeys === undefined
            ? {}
            : { excludeAccountKeys: effectiveExcludeAccountKeys }),
          allProviders: ctx.providers,
          observedWorkspaces: evidence.byInstance,
          nowMs,
          ...balancing,
          cooldowns,
          circuits,
          ...activeTurns,
        });
        const winner = ranked[0];
        if (!winner) {
          return {
            pick: Option.none<QuotaRouteSelection>(),
            candidateCount: 0,
            claimedProbe: false,
          };
        }
        const claimedProbe =
          input.reserveProbe === false
            ? false
            : yield* claimHalfOpenProbeIfNeeded(
                winner.provider.instanceId,
                winner.accountIdentity,
                nowMs,
              );
        let reservationId: string | undefined;
        if (
          input.reserveConcurrency !== false &&
          winner.accountIdentity.kind === "single" &&
          winner.billingKind !== "balance_relay"
        ) {
          reservationId = yield* reservePendingTurn(
            winner.provider.instanceId,
            winner.accountIdentity.key,
            nowMs,
          );
        }
        if (input.balanceAccounts !== false) {
          yield* recordAssignment(winner.provider.instanceId, input.balanceScopeKey, nowMs);
        }
        const translatedOptions = translateModelOptionsForTarget({
          sourceOptions: input.sourceOptions,
          targetDescriptors: winner.descriptors,
        });
        return {
          pick: Option.some<QuotaRouteSelection>({
            modelSelection: {
              instanceId: winner.provider.instanceId,
              model: winner.modelSlug,
              ...(translatedOptions === undefined ? {} : { options: translatedOptions }),
            },
            provider: winner.provider,
            tier: winner.tier,
            accountIdentity: winner.accountIdentity,
            reason: winner.reason,
            ...(reservationId === undefined ? {} : { reservationId }),
          }),
          candidateCount: ranked.length,
          claimedProbe,
        };
      }),
    );
    if (result.claimedProbe) {
      yield* persistHealth(ctx.nowMs);
    }
    if (Option.isNone(result.pick)) {
      yield* Effect.logDebug("Quota route unavailable").pipe(
        Effect.annotateLogs({
          operation: "selectForModel",
          candidateCount: 0,
        }),
      );
      return Option.none();
    }
    yield* Effect.logDebug("Quota route selected").pipe(
      Effect.annotateLogs({
        operation: "selectForModel",
        selectedInstanceId: result.pick.value.provider.instanceId,
        tier: result.pick.value.tier,
        candidateCount: result.candidateCount,
        balanced: input.balanceAccounts !== false,
      }),
    );
    return result.pick;
  });

  const selectForChain: QuotaRoutingService["Service"]["selectForChain"] = Effect.fn(
    "QuotaRoutingService.selectForChain",
  )(function* (input) {
    if (input.chain.length === 0) return Option.none();
    let ctx = yield* loadContext(input);
    if (input.providers === undefined) {
      const refreshed = yield* lazyRefreshStaleCandidates({
        models: input.chain.map((entry) => entry.model),
        providers: ctx.providers,
        sources: ctx.sources,
        settings: ctx.settings,
        orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
        nowMs: ctx.nowMs,
        maxAgeMs: input.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
        projectId: input.projectId,
        remoteWorkspace: input.remoteWorkspace,
        disallowedDrivers: input.disallowedDrivers,
      });
      if (refreshed) {
        ctx = yield* loadContext(input);
      }
    }
    const evidence = yield* observeProviders(ctx.providers, ctx.sources, ctx.observedAtMs);
    const maxAgeMs = input.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const allowBalanceRelay = input.allowBalanceRelay ?? true;
    const validate = input.validateCandidate;

    // Memoize candidate validation outside selectionLock so async validators cannot deadlock or hold the lock.
    const validationCache = new Map<string, boolean>();
    const candidateValidationKey = (selection: ModelSelection) =>
      `${selection.instanceId}\0${selection.model}\0${JSON.stringify(selection.options ?? [])}`;

    const resolveChainCandidates = (
      cooldowns: ReadonlyMap<string, CooldownEntry>,
      circuits: ReadonlyMap<string, CircuitBreakerEntry>,
      activeTurns: {
        readonly activeTurnCounts: ReadonlyMap<ProviderInstanceId, number>;
        readonly activeTurnCountsByAccount: ReadonlyMap<string, number>;
      },
      ledger: AssignmentLedger,
      nowMs: number,
      evidence: WorkspaceEvidence,
    ): ReadonlyArray<{
      readonly chainIndex: number;
      readonly candidateCount: number;
      readonly selection: QuotaRouteSelection;
      readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
    }> => {
      const balancing = snapshotBalancingState(ledger, nowMs);
      const ordered: Array<{
        readonly chainIndex: number;
        readonly candidateCount: number;
        readonly selection: QuotaRouteSelection;
        readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
      }> = [];

      for (const [chainIndex, entry] of input.chain.entries()) {
        const entryProvider = ctx.providers.find(
          (candidate) => candidate.instanceId === entry.instanceId,
        );
        const ranked = rankQuotaCandidates({
          model: entry.model,
          ...(entryProvider === undefined ? {} : { sourceDriver: entryProvider.driver }),
          preferredInstanceId: entry.instanceId,
          ...(input.balanceAccounts === undefined
            ? {}
            : { balanceAccounts: input.balanceAccounts }),
          ...(input.balanceScopeKey === undefined
            ? {}
            : { balanceScopeKey: input.balanceScopeKey }),
          ...(input.softAvoidInstanceId === undefined
            ? {}
            : { softAvoidInstanceId: input.softAvoidInstanceId }),
          projectId: input.projectId,
          ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
          ...(input.remoteWorkspace === undefined
            ? {}
            : { remoteWorkspace: input.remoteWorkspace }),
          ...(input.disallowedDrivers === undefined
            ? {}
            : { disallowedDrivers: input.disallowedDrivers }),
          allowBalanceRelay,
          maxAgeMs,
          ...ctx,
          allProviders: ctx.providers,
          observedWorkspaces: evidence.byInstance,
          nowMs,
          ...balancing,
          cooldowns,
          circuits,
          ...activeTurns,
        });

        const buildDirectEmptyCatalog = (): QuotaRouteSelection | null => {
          if (entryProvider === undefined || entryProvider.models.length > 0) return null;
          if (
            input.remoteWorkspace === true &&
            !REMOTE_SUPPORTED_DRIVERS.has(entryProvider.driver)
          ) {
            return null;
          }
          if (
            !entryProvider.enabled ||
            !entryProvider.installed ||
            !isProviderAvailable(entryProvider) ||
            entryProvider.status === "error" ||
            entryProvider.status === "disabled" ||
            entryProvider.auth.status === "unauthenticated" ||
            !ctx.orchestrationCapableInstanceIds.has(entryProvider.instanceId) ||
            !resolveProjectProviderInstanceEnabled(
              ctx.settings,
              input.projectId,
              entryProvider.instanceId,
            ) ||
            isProviderDriverDisallowedForProject(
              ctx.settings,
              input.projectId,
              entryProvider.driver,
              input.disallowedDrivers,
            )
          ) {
            return null;
          }
          if (
            input.runtimeMode !== undefined &&
            entryProvider.supportedRuntimeModes !== undefined &&
            entryProvider.supportedRuntimeModes.length > 0 &&
            !entryProvider.supportedRuntimeModes.includes(input.runtimeMode)
          ) {
            return null;
          }
          const instanceConfig = Object.hasOwn(
            ctx.settings.providerInstances,
            entryProvider.instanceId,
          )
            ? ctx.settings.providerInstances[entryProvider.instanceId]
            : undefined;
          const billingKind = resolveProviderBillingKind(instanceConfig, entryProvider.driver);
          if (billingKind === "balance_relay" && !allowBalanceRelay) return null;
          const identity = resolveProviderAccountIdentity(entryProvider, ctx.sources);
          if (
            activeCooldownFor(
              cooldowns,
              entryProvider,
              identity,
              ctx.sources,
              ctx.settings,
              entry.model,
              nowMs,
              maxAgeMs,
              evidence,
            ) !== undefined
          ) {
            return null;
          }
          const assessment = assessProviderQuota(
            entryProvider,
            ctx.sources,
            ctx.settings,
            entry.model,
            nowMs,
            maxAgeMs,
          );
          if (assessment === "empty_pool" || assessment.status === "exhausted") return null;
          return {
            modelSelection: entry,
            provider: entryProvider,
            tier:
              billingKind === "balance_relay"
                ? 4
                : assessment.tier1CreditExpiresAtMs !== null
                  ? 1
                  : assessment.tier2Eligible
                    ? 2
                    : 3,
            accountIdentity: identity,
            reason: "Configured instance has no advertised catalog yet.",
          };
        };

        const toSelection = (candidate: RankedQuotaCandidate) => {
          const isSameInstance = candidate.provider.instanceId === entry.instanceId;
          const options = isSameInstance
            ? entry.options
            : translateModelOptionsForTarget({
                sourceOptions: entry.options,
                targetDescriptors: candidate.descriptors,
              });
          return {
            chainIndex,
            candidateCount: ranked.length,
            descriptors: candidate.descriptors,
            selection: {
              modelSelection: {
                instanceId: candidate.provider.instanceId,
                model: candidate.modelSlug,
                ...(options === undefined ? {} : { options }),
              },
              provider: candidate.provider,
              tier: candidate.tier,
              accountIdentity: candidate.accountIdentity,
              reason: candidate.reason,
            } satisfies QuotaRouteSelection,
          };
        };

        const subRanked = ranked.filter((candidate) => candidate.tier < 4);
        const relayRanked = ranked.filter((candidate) => candidate.tier === 4);
        const directPick = buildDirectEmptyCatalog();

        for (const candidate of subRanked) {
          ordered.push(toSelection(candidate));
        }
        // Keep unprobed direct subscription ahead of Tier 4 balance relays.
        if (directPick !== null && directPick.tier < 4) {
          ordered.push({
            chainIndex,
            candidateCount: ranked.length,
            descriptors: [],
            selection: directPick,
          });
        }
        for (const candidate of relayRanked) {
          ordered.push(toSelection(candidate));
        }
        if (directPick !== null && directPick.tier === 4) {
          ordered.push({
            chainIndex,
            candidateCount: ranked.length,
            descriptors: [],
            selection: directPick,
          });
        }
      }
      return ordered;
    };

    const MAX_VALIDATION_CALLS = 64;
    const MAX_TOTAL_PASSES = MAX_VALIDATION_CALLS * 2 + 4;
    let validationsPerformed = 0;
    for (let pass = 0; pass < MAX_TOTAL_PASSES; pass += 1) {
      const outcome = yield* selectionLock.withPermits(1)(
        Effect.gen(function* () {
          const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
          const cooldowns = yield* Ref.get(cooldownsRef);
          const circuits = yield* Ref.get(circuitsRef);
          const activeTurns = yield* snapshotActiveTurnCounts(ctx.providers, ctx.sources, nowMs);
          const ledger = yield* Ref.get(assignmentLedgerRef);
          const candidates = resolveChainCandidates(
            cooldowns,
            circuits,
            activeTurns,
            ledger,
            nowMs,
            evidence,
          );
          for (const candidate of candidates) {
            const key = candidateValidationKey(candidate.selection.modelSelection);
            const cachedValid = validate ? validationCache.get(key) : true;
            if (cachedValid === false) continue;
            if (cachedValid === true) {
              const claimedProbe = yield* claimHalfOpenProbeIfNeeded(
                candidate.selection.provider.instanceId,
                candidate.selection.accountIdentity,
                nowMs,
              );
              if (
                candidate.selection.accountIdentity.kind === "single" &&
                candidate.selection.tier < 4
              ) {
                yield* reservePendingTurn(
                  candidate.selection.provider.instanceId,
                  candidate.selection.accountIdentity.key,
                  nowMs,
                );
              }
              if (input.balanceAccounts !== false) {
                yield* recordAssignment(
                  candidate.selection.provider.instanceId,
                  input.balanceScopeKey,
                  nowMs,
                );
              }
              return { _tag: "committed" as const, candidate, claimedProbe };
            }
            if (validationsPerformed >= MAX_VALIDATION_CALLS) {
              return { _tag: "exhausted" as const };
            }
            return { _tag: "needs_validation" as const, candidate, key };
          }
          return { _tag: "exhausted" as const };
        }),
      );

      if (outcome._tag === "committed") {
        if (outcome.claimedProbe) {
          yield* persistHealth(ctx.nowMs);
        }
        yield* Effect.logDebug("Quota route selected").pipe(
          Effect.annotateLogs({
            operation: "selectForChain",
            chainIndex: outcome.candidate.chainIndex,
            chainLength: input.chain.length,
            selectedInstanceId: outcome.candidate.selection.provider.instanceId,
            tier: outcome.candidate.selection.tier,
            candidateCount: outcome.candidate.candidateCount,
            balanced: input.balanceAccounts !== false,
          }),
        );
        return Option.some(outcome.candidate.selection);
      }
      if (outcome._tag === "exhausted") {
        break;
      }
      validationsPerformed += 1;
      const valid = yield* validate!(
        outcome.candidate.selection.modelSelection,
        outcome.candidate.selection.provider,
        outcome.candidate.descriptors,
      );
      validationCache.set(outcome.key, valid);
    }

    yield* Effect.logDebug("Quota chain exhausted").pipe(
      Effect.annotateLogs({
        operation: "selectForChain",
        chainLength: input.chain.length,
      }),
    );
    return Option.none();
  });

  const isInstanceHealthyForModel: QuotaRoutingService["Service"]["isInstanceHealthyForModel"] =
    Effect.fn("QuotaRoutingService.isInstanceHealthyForModel")(function* (input) {
      const ctx = yield* loadContext(input);
      const matchingProviders = ctx.providers.filter((p) => p.instanceId === input.instanceId);
      if (matchingProviders.length === 0) {
        return true;
      }
      const evidence = yield* observeProviders(ctx.providers, ctx.sources, ctx.observedAtMs);
      const cooldowns = yield* Ref.get(cooldownsRef);
      const circuits = yield* Ref.get(circuitsRef);
      if (matchingProviders.every((p) => p.auth.status === "unknown")) {
        const hasActiveCooldown = [...cooldowns.values()].some(
          (entry) => entry.cooldownUntilMs > ctx.nowMs && entry.instanceId === input.instanceId,
        );
        if (!hasActiveCooldown) {
          return true;
        }
      }
      const activeTurns = yield* snapshotActiveTurnCounts(ctx.providers, ctx.sources, ctx.nowMs);
      const candidates = rankQuotaCandidates({
        model: input.model,
        providers: matchingProviders,
        allProviders: ctx.providers,
        observedWorkspaces: evidence.byInstance,
        sources: ctx.sources,
        settings: ctx.settings,
        orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
        cooldowns,
        circuits,
        ...activeTurns,
        nowMs: ctx.nowMs,
        projectId: input.projectId,
        ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
        ...(input.remoteWorkspace === undefined ? {} : { remoteWorkspace: input.remoteWorkspace }),
        ...(input.disallowedDrivers === undefined
          ? {}
          : { disallowedDrivers: input.disallowedDrivers }),
        ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }),
        // Separate quota health from temporary concurrency saturation so healthy bound threads wait for capacity.
        maxConcurrentTurnsPerAccount: 0,
        allowBalanceRelay: true,
      });
      return candidates.length > 0;
    });

  const assessPreTurnSwitch: QuotaRoutingService["Service"]["assessPreTurnSwitch"] = Effect.fn(
    "QuotaRoutingService.assessPreTurnSwitch",
  )(function* (input) {
    const ctx = yield* loadContext(input);
    const matchingProviders = ctx.providers.filter((p) => p.instanceId === input.instanceId);
    if (matchingProviders.length === 0) {
      return { kind: "stay" as const };
    }
    const evidence = yield* observeProviders(ctx.providers, ctx.sources, ctx.observedAtMs);
    const cooldowns = yield* Ref.get(cooldownsRef);
    const circuits = yield* Ref.get(circuitsRef);
    if (matchingProviders.every((p) => p.auth.status === "unknown")) {
      const hasActiveCooldown = [...cooldowns.values()].some(
        (entry) => entry.cooldownUntilMs > ctx.nowMs && entry.instanceId === input.instanceId,
      );
      if (!hasActiveCooldown) {
        return { kind: "stay" as const };
      }
    }
    const activeTurns = yield* snapshotActiveTurnCounts(ctx.providers, ctx.sources, ctx.nowMs);
    const currentCandidates = rankQuotaCandidates({
      model: input.model,
      providers: matchingProviders,
      allProviders: ctx.providers,
      observedWorkspaces: evidence.byInstance,
      sources: ctx.sources,
      settings: ctx.settings,
      orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
      cooldowns,
      circuits,
      ...activeTurns,
      nowMs: ctx.nowMs,
      projectId: input.projectId,
      ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
      ...(input.remoteWorkspace === undefined ? {} : { remoteWorkspace: input.remoteWorkspace }),
      ...(input.disallowedDrivers === undefined
        ? {}
        : { disallowedDrivers: input.disallowedDrivers }),
      ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }),
      // Separate quota health from temporary concurrency saturation so healthy bound threads wait for capacity.
      maxConcurrentTurnsPerAccount: 0,
      allowBalanceRelay: true,
    });

    const baseExcludeIds = new Set<ProviderInstanceId>([
      input.instanceId,
      ...(input.excludeInstanceIds ?? []),
    ]);

    if (currentCandidates.length === 0) {
      const routed = yield* selectForModel({
        model: input.model,
        ...(input.sourceDriver === undefined ? {} : { sourceDriver: input.sourceDriver }),
        ...(input.sourceOptions === undefined ? {} : { sourceOptions: input.sourceOptions }),
        projectId: input.projectId,
        ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
        ...(input.remoteWorkspace === undefined ? {} : { remoteWorkspace: input.remoteWorkspace }),
        ...(input.disallowedDrivers === undefined
          ? {}
          : { disallowedDrivers: input.disallowedDrivers }),
        ...(input.allowBalanceRelay === undefined
          ? {}
          : { allowBalanceRelay: input.allowBalanceRelay }),
        ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }),
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
        excludeInstanceIds: baseExcludeIds,
        excludeSameAccountAsInstanceId: input.instanceId,
        providers: ctx.providers,
        sources: ctx.sources,
        settings: ctx.settings,
        orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
      });
      if (Option.isNone(routed) || routed.value.modelSelection.instanceId === input.instanceId) {
        return { kind: "all_exhausted" as const };
      }
      const targetCandidate = rankQuotaCandidates({
        model: input.model,
        providers: ctx.providers.filter(
          (p) => p.instanceId === routed.value.modelSelection.instanceId,
        ),
        allProviders: ctx.providers,
        observedWorkspaces: evidence.byInstance,
        sources: ctx.sources,
        settings: ctx.settings,
        orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
        cooldowns,
        circuits,
        ...activeTurns,
        nowMs: ctx.nowMs,
        projectId: input.projectId,
        allowBalanceRelay: true,
      })[0];
      return {
        kind: "switch" as const,
        reason: "exhausted_pre_turn_switch" as const,
        selection: routed.value,
        currentRemainingPercent: 0,
        targetRemainingPercent: targetCandidate?.headroomPct ?? 100,
      };
    }

    const currentRemainingPercent = currentCandidates[0]!.headroomPct;
    const currentUsedPercent = 100 - currentRemainingPercent;
    if (currentUsedPercent < PROACTIVE_NEAR_LIMIT_USED_PERCENT) {
      return { kind: "stay" as const };
    }

    const currentProvider = ctx.providers.find((p) => p.instanceId === input.instanceId);
    const excludeAccountKeys = new Set<string>();
    if (currentProvider !== undefined) {
      const identity = resolveProviderAccountIdentity(currentProvider, ctx.sources);
      if (identity.kind === "single") {
        excludeAccountKeys.add(identity.key);
      }
    }
    const poolCandidates = rankQuotaCandidates({
      model: input.model,
      providers: ctx.providers,
      allProviders: ctx.providers,
      observedWorkspaces: evidence.byInstance,
      sources: ctx.sources,
      settings: ctx.settings,
      orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
      cooldowns,
      circuits,
      ...activeTurns,
      nowMs: ctx.nowMs,
      projectId: input.projectId,
      ...(input.sourceDriver === undefined ? {} : { sourceDriver: input.sourceDriver }),
      ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
      ...(input.remoteWorkspace === undefined ? {} : { remoteWorkspace: input.remoteWorkspace }),
      ...(input.disallowedDrivers === undefined
        ? {}
        : { disallowedDrivers: input.disallowedDrivers }),
      ...(input.allowBalanceRelay === undefined
        ? {}
        : { allowBalanceRelay: input.allowBalanceRelay }),
      ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }),
      excludeInstanceIds: baseExcludeIds,
      ...(excludeAccountKeys.size === 0 ? {} : { excludeAccountKeys }),
    });

    const insufficientHeadroomIds = new Set<ProviderInstanceId>(baseExcludeIds);
    let hasSufficientCandidate = false;
    for (const candidate of poolCandidates) {
      if (
        candidate.headroomPct - currentRemainingPercent >=
        PROACTIVE_NEAR_LIMIT_MIN_HEADROOM_GAIN_PERCENT
      ) {
        hasSufficientCandidate = true;
      } else {
        insufficientHeadroomIds.add(candidate.provider.instanceId);
      }
    }
    if (!hasSufficientCandidate) {
      return { kind: "stay" as const };
    }

    const routed = yield* selectForModel({
      model: input.model,
      ...(input.sourceDriver === undefined ? {} : { sourceDriver: input.sourceDriver }),
      ...(input.sourceOptions === undefined ? {} : { sourceOptions: input.sourceOptions }),
      projectId: input.projectId,
      ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
      ...(input.remoteWorkspace === undefined ? {} : { remoteWorkspace: input.remoteWorkspace }),
      ...(input.disallowedDrivers === undefined
        ? {}
        : { disallowedDrivers: input.disallowedDrivers }),
      ...(input.allowBalanceRelay === undefined
        ? {}
        : { allowBalanceRelay: input.allowBalanceRelay }),
      ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }),
      ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
      excludeInstanceIds: insufficientHeadroomIds,
      excludeSameAccountAsInstanceId: input.instanceId,
      providers: ctx.providers,
      sources: ctx.sources,
      settings: ctx.settings,
      orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
    });
    if (Option.isNone(routed) || routed.value.modelSelection.instanceId === input.instanceId) {
      return { kind: "stay" as const };
    }
    const targetCandidate = poolCandidates.find(
      (c) => c.provider.instanceId === routed.value.modelSelection.instanceId,
    );
    return {
      kind: "switch" as const,
      reason: "proactive_near_limit_handoff" as const,
      selection: routed.value,
      currentRemainingPercent,
      targetRemainingPercent: targetCandidate?.headroomPct ?? 100,
    };
  });

  const nextRouteAtMs: QuotaRoutingService["Service"]["nextRouteAtMs"] = Effect.fn(
    "QuotaRoutingService.nextRouteAtMs",
  )(function* (input) {
    const ctx = yield* loadContext({});
    const evidence = yield* observeProviders(ctx.providers, ctx.sources, ctx.observedAtMs);
    const cooldowns = yield* Ref.get(cooldownsRef);
    const circuits = yield* Ref.get(circuitsRef);
    const activeTurns = yield* snapshotActiveTurnCounts(ctx.providers, ctx.sources, ctx.nowMs);
    const excluded =
      input.excludeInstanceId === undefined
        ? {}
        : {
            excludeInstanceIds: new Set([input.excludeInstanceId]),
            excludeAccountKeys: withSameAccountKeys(ctx, input.excludeInstanceId),
          };
    const changes = [
      ...ctx.providers.flatMap((provider) =>
        (provider.usageLimits?.windows ?? []).map(({ resetsAt }) => Date.parse(resetsAt ?? "")),
      ),
      ...[...cooldowns.values(), ...circuits.values()].map((entry) => entry.cooldownUntilMs),
    ].filter((atMs) => atMs > ctx.nowMs);
    // Availability only changes at these instants, so rank at each one in turn.
    for (const atMs of [ctx.nowMs, ...new Set(changes.toSorted((a, b) => a - b))]) {
      for (const model of [input.model, ...input.fallbackModels]) {
        const ranked = rankQuotaCandidates({
          ...ctx,
          model,
          allProviders: ctx.providers,
          observedWorkspaces: evidence.byInstance,
          cooldowns,
          circuits,
          nowMs: atMs,
          // A reading taken now still says when its own windows reset.
          maxAgeMs: Number.MAX_SAFE_INTEGER,
          // Turns running now say nothing about a later reset.
          ...(atMs === ctx.nowMs
            ? { ...activeTurns, maxConcurrentTurnsPerAccount: STRANDED_TURN_CONCURRENCY }
            : { maxConcurrentTurnsPerAccount: 0 }),
          projectId: input.projectId,
          runtimeMode: input.runtimeMode,
          remoteWorkspace: input.remoteWorkspace,
          disallowedDrivers: input.disallowedDrivers,
          allowBalanceRelay: input.allowBalanceRelay,
          ...(model === input.model ? excluded : {}),
        });
        if (ranked.length > 0) return atMs;
      }
    }
    return null;
  });

  const hasSameModelMultiAccountPool: QuotaRoutingService["Service"]["hasSameModelMultiAccountPool"] =
    Effect.fn("QuotaRoutingService.hasSameModelMultiAccountPool")(function* (input) {
      const ctx = yield* loadContext(input);
      return (
        countEnabledSameModelAccounts({
          model: input.model,
          providers: ctx.providers,
          sources: ctx.sources,
          settings: ctx.settings,
          orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
          projectId: input.projectId,
          ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
          ...(input.remoteWorkspace === undefined
            ? {}
            : { remoteWorkspace: input.remoteWorkspace }),
          ...(input.disallowedDrivers === undefined
            ? {}
            : { disallowedDrivers: input.disallowedDrivers }),
          ...(input.driverKind === undefined ? {} : { driverKind: input.driverKind }),
          ...(input.allowBalanceRelay === undefined
            ? {}
            : { allowBalanceRelay: input.allowBalanceRelay }),
        }) >= 2
      );
    });

  const recordFailure: QuotaRoutingService["Service"]["recordFailure"] = Effect.fn(
    "QuotaRoutingService.recordFailure",
  )(function* (input) {
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* usageLimitSources.current;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
    const identity = provider
      ? resolveProviderAccountIdentity(provider, sources)
      : { key: `instance:${input.instanceId}`, kind: "single" as const };
    const currentProfileId = provider?.auth.profileId?.trim() || undefined;
    const currentTokenFingerprint = resolveProviderTokenFingerprint(provider);
    const failureKind: QuotaHealthFailureKind = input.failureKind ?? "quota";
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const failedAtMs = input.failedAtMs ?? nowMs;
    const evidence = yield* observeProviders(providers, sources, failedAtMs);
    const effectiveRunStartMs = input.startedAtMs ?? failedAtMs;
    const mintedAtMs = parseAntigravityProfileMintedAtMs(currentProfileId);
    const previousAccountObservedAtMs = (yield* Ref.get(instanceSessionStateRef)).get(
      input.instanceId,
    )?.previousAccountObservedAtMs;
    // When mintedAtMs is present, it is the exact credential-activation boundary. Otherwise, only
    // reject runs provably started while the previous account was still observed active.
    const predatesCurrentSession =
      mintedAtMs !== undefined
        ? effectiveRunStartMs < mintedAtMs
        : previousAccountObservedAtMs !== undefined &&
          input.startedAtMs !== undefined &&
          input.startedAtMs <= previousAccountObservedAtMs;
    if (predatesCurrentSession) {
      yield* Effect.logInfo("Ignoring stale quota failure predating current account session").pipe(
        Effect.annotateLogs({
          instanceId: input.instanceId,
          failedAtMs,
          ...(input.startedAtMs === undefined ? {} : { startedAtMs: input.startedAtMs }),
          ...(mintedAtMs === undefined ? {} : { mintedAtMs }),
          ...(previousAccountObservedAtMs === undefined ? {} : { previousAccountObservedAtMs }),
        }),
      );
      return;
    }
    const canonicalFailedModel =
      input.model !== undefined
        ? provider
          ? canonicalModelId(provider.driver, input.model)
          : input.model.trim()
        : undefined;
    const scope =
      input.accountWide === true || input.model === undefined
        ? "*"
        : (input.scope ??
          (provider && canonicalFailedModel !== undefined
            ? modelCooldownScope(provider.driver, canonicalFailedModel)
            : "default"));
    const parsedResetMs = input.resetAt ? Date.parse(input.resetAt) : Number.NaN;
    const hasFutureReset = Number.isFinite(parsedResetMs) && parsedResetMs > failedAtMs;
    const sourceId = provider?.linkedUsageSourceId;
    const sourceEndpoint = provider?.auth.endpoint
      ? canonicalQuotaEndpoint(provider.auth.endpoint)
      : undefined;

    let loggedConsecutiveFailures = 1;
    let loggedCooldownMs = 0;
    let loggedResetFromRecovery = false;

    yield* Ref.update(cooldownsRef, (current) => {
      const next = promoteEnrichedCooldowns(current, evidence) ?? new Map(current);
      for (const [existingKey, existing] of next) {
        if (failedAtMs >= existing.cooldownUntilMs + COOLDOWN_ESCALATION_RESET_MS) {
          next.delete(existingKey);
        }
      }
      // Deduplicate when identity falls back to `instance:<id>`, and keep un-enriched email
      // cooldowns keyed per source instance so two un-enriched workspaces never overwrite each other.
      const instancePrefix = `instance:${input.instanceId}\0`;
      const parsedIdentity =
        identity.kind === "single" ? parseSingleAccountIdentityKey(identity.key) : undefined;
      const isUnenrichedEmail =
        parsedIdentity?.kind === "email" && parsedIdentity.workspaceId === "";
      const keys = isUnenrichedEmail
        ? [cooldownKey(`instance:${input.instanceId}`, scope)]
        : [
            ...new Set([
              cooldownKey(`instance:${input.instanceId}`, scope),
              cooldownKey(identity.key, scope),
            ]),
          ];
      for (const key of keys) {
        let rawPrevious = next.get(key);
        if (
          rawPrevious === undefined &&
          !key.startsWith(instancePrefix) &&
          provider !== undefined &&
          parsedIdentity?.kind === "email" &&
          parsedIdentity.workspaceId !== ""
        ) {
          for (const [candidateKey, candidateEntry] of next) {
            if (candidateEntry.scope !== scope) continue;
            if (
              doesAccountCooldownEntryApplyToProvider(
                candidateKey,
                candidateEntry,
                provider,
                identity,
                evidence,
              )
            ) {
              rawPrevious = candidateEntry;
              break;
            }
          }
        }
        const previous =
          rawPrevious !== undefined &&
          isStaleInstanceCooldownForIdentity(
            key,
            instancePrefix,
            rawPrevious,
            identity,
            currentProfileId,
          )
            ? undefined
            : rawPrevious;
        const recoveredBeforeFailure =
          previous !== undefined &&
          failedAtMs > previous.failedAtMs &&
          (failedAtMs >= previous.cooldownUntilMs + COOLDOWN_ESCALATION_RESET_MS ||
            (provider !== undefined &&
              cooldownClearedByFreshProbeForScope(
                previous,
                provider,
                sources,
                settings,
                failedAtMs,
                DEFAULT_MAX_AGE_MS,
                failedAtMs,
              )));
        const consecutiveFailures =
          previous === undefined || recoveredBeforeFailure ? 1 : previous.consecutiveFailures + 1;
        const backoffMs =
          COOLDOWN_BACKOFF_MS[Math.min(consecutiveFailures - 1, COOLDOWN_BACKOFF_MS.length - 1)]!;
        const cooldownUntilMs = hasFutureReset ? parsedResetMs : failedAtMs + backoffMs;
        const effectiveCooldownUntilMs =
          previous !== undefined && !recoveredBeforeFailure
            ? Math.max(previous.cooldownUntilMs, cooldownUntilMs)
            : cooldownUntilMs;
        const effectiveFailedAtMs =
          previous !== undefined && !recoveredBeforeFailure
            ? Math.max(previous.failedAtMs, failedAtMs)
            : failedAtMs;
        const prevModels =
          previous !== undefined && !recoveredBeforeFailure ? (previous.failedModels ?? []) : [];
        const mergedFailedModels =
          canonicalFailedModel !== undefined
            ? [...new Set([...prevModels, canonicalFailedModel])]
            : prevModels;
        loggedConsecutiveFailures = Math.max(loggedConsecutiveFailures, consecutiveFailures);
        loggedCooldownMs = Math.max(
          loggedCooldownMs,
          Math.max(0, effectiveCooldownUntilMs - effectiveFailedAtMs),
        );
        if (recoveredBeforeFailure) loggedResetFromRecovery = true;
        next.set(key, {
          instanceId: input.instanceId,
          accountIdentity: identity,
          ...(currentProfileId === undefined ? {} : { authProfileId: currentProfileId }),
          ...(currentTokenFingerprint === undefined
            ? {}
            : { tokenFingerprint: currentTokenFingerprint }),
          failureKind,
          ...(input.resetAt === undefined ? {} : { resetAt: input.resetAt }),
          scope,
          ...(mergedFailedModels.length > 0 ? { failedModels: mergedFailedModels } : {}),
          ...(sourceId === undefined ? {} : { sourceId }),
          ...(sourceEndpoint === undefined ? {} : { sourceEndpoint }),
          failedAtMs: effectiveFailedAtMs,
          cooldownUntilMs: effectiveCooldownUntilMs,
          consecutiveFailures,
        });
      }
      return next;
    });

    yield* persistHealth(failedAtMs);

    yield* Effect.logInfo("Quota cooldown recorded").pipe(
      Effect.annotateLogs({
        instanceId: input.instanceId,
        scopeKind: scope === "*" ? "account_wide" : "scoped",
        consecutiveFailures: loggedConsecutiveFailures,
        cooldownMs: loggedCooldownMs,
        resetFromRecovery: loggedResetFromRecovery,
      }),
    );
  });

  const clearCooldown: QuotaRoutingService["Service"]["clearCooldown"] = Effect.fn(
    "QuotaRoutingService.clearCooldown",
  )(function* (input) {
    const needsProviders = input.instanceId !== undefined || input.accountKey !== undefined;
    const sources =
      input.sourceId !== undefined || needsProviders ? yield* usageLimitSources.current : [];
    const targetEndpoint =
      input.sourceId !== undefined
        ? sources.find((source) => source.id === input.sourceId)?.endpoint
        : undefined;
    const providers = needsProviders ? yield* providerRegistry.getProviders : [];
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const evidence = needsProviders
      ? yield* observeProviders(providers, sources, nowMs)
      : buildWorkspaceEvidence([], sources);
    const provider =
      input.instanceId !== undefined
        ? providers.find((candidate) => candidate.instanceId === input.instanceId)
        : undefined;
    const resolvedIdentity =
      provider !== undefined ? resolveProviderAccountIdentity(provider, sources) : undefined;
    const currentProfileId = provider?.auth.profileId?.trim() || undefined;
    const instancePrefix =
      input.instanceId !== undefined ? `instance:${input.instanceId}\0` : undefined;
    const parsedResolvedIdentity =
      resolvedIdentity?.kind === "single"
        ? parseSingleAccountIdentityKey(resolvedIdentity.key)
        : undefined;
    const parsedAccountFilter =
      input.accountKey !== undefined && !input.accountKey.startsWith("cpa-pool:")
        ? parseSingleAccountIdentityKey(input.accountKey)
        : undefined;

    const removedCount = yield* Ref.modify(cooldownsRef, (current) => {
      if (current.size === 0) return [0, current] as const;
      const promoted = promoteEnrichedCooldowns(current, evidence);
      const next = promoted ?? new Map(current);
      let removed = 0;
      let mutated = promoted !== null;

      const handleWorkspaceAliasClear = (
        key: string,
        entry: CooldownEntry,
        driver: string,
        email: string,
        targetWorkspaceId: string,
        targetInstanceId: ProviderInstanceId | undefined,
      ): boolean => {
        const unenrichedAccountKey = `${driver}:email:${email}:`;
        const isUnenrichedSiblingInstance =
          key.startsWith("instance:") &&
          entry.accountIdentity.kind === "single" &&
          entry.accountIdentity.key === unenrichedAccountKey &&
          entry.instanceId !== targetInstanceId;
        const isUnenrichedSharedKey = key.startsWith(`${unenrichedAccountKey}\0`);
        if (!isUnenrichedSiblingInstance && !isUnenrichedSharedKey) return false;
        const ownerWs = resolveEntryEffectiveWorkspace(entry, evidence) ?? "";
        if (ownerWs !== "") {
          if (ownerWs === targetWorkspaceId && targetWorkspaceId !== "") {
            next.delete(key);
            removed += 1;
            mutated = true;
            return true;
          }
          return false;
        }
        if (targetInstanceId !== undefined && entry.instanceId === targetInstanceId) {
          next.delete(key);
          removed += 1;
          mutated = true;
          return true;
        }
        if (
          doesUnenrichedEmailEntryApplyToWorkspace(
            entry,
            driver,
            email,
            targetWorkspaceId,
            targetInstanceId,
            evidence,
          )
        ) {
          // Record scoped clear without deleting another instance's un-enriched entry globally.
          if (targetWorkspaceId !== "") {
            const clearedWorkspaces = new Set(entry.clearedWorkspaces);
            clearedWorkspaces.add(targetWorkspaceId);
            next.set(key, { ...entry, clearedWorkspaces });
          } else if (targetInstanceId !== undefined) {
            const clearedInstanceIds = new Set(entry.clearedInstanceIds);
            clearedInstanceIds.add(targetInstanceId);
            next.set(key, { ...entry, clearedInstanceIds });
          } else {
            return false;
          }
          removed += 1;
          mutated = true;
          return true;
        }
        return false;
      };

      for (const [key, entry] of next) {
        if (input.instanceId !== undefined) {
          const isSameInstanceOwnedKey =
            entry.instanceId === input.instanceId &&
            (key.startsWith(instancePrefix!) ||
              resolvedIdentity === undefined ||
              (!isConfirmedAccountSwitch(entry.accountIdentity, resolvedIdentity) &&
                !(
                  entry.authProfileId !== undefined &&
                  currentProfileId !== undefined &&
                  entry.authProfileId !== currentProfileId &&
                  !sameVerifiedAccount(entry.accountIdentity, resolvedIdentity)
                )));
          if (isSameInstanceOwnedKey) {
            next.delete(key);
            removed += 1;
            mutated = true;
            continue;
          }
          if (
            resolvedIdentity !== undefined &&
            key.startsWith(`${resolvedIdentity.key}\0`) &&
            !(parsedResolvedIdentity?.kind === "email" && parsedResolvedIdentity.workspaceId === "")
          ) {
            next.delete(key);
            removed += 1;
            mutated = true;
            continue;
          }
          if (
            parsedResolvedIdentity?.kind === "email" &&
            handleWorkspaceAliasClear(
              key,
              entry,
              parsedResolvedIdentity.driver,
              parsedResolvedIdentity.email,
              parsedResolvedIdentity.workspaceId,
              input.instanceId,
            )
          ) {
            continue;
          }
        }

        const matchesSource =
          input.sourceId !== undefined &&
          (entry.sourceId === input.sourceId ||
            entry.accountIdentity.key === `cpa-pool:${input.sourceId}` ||
            (targetEndpoint !== undefined &&
              (entry.sourceEndpoint === targetEndpoint ||
                entry.accountIdentity.key === `cpa-pool:${targetEndpoint}`)));
        if (matchesSource) {
          next.delete(key);
          removed += 1;
          mutated = true;
          continue;
        }

        if (input.accountKey !== undefined) {
          if (
            entry.accountIdentity.key === input.accountKey ||
            key.startsWith(`${input.accountKey}\0`)
          ) {
            next.delete(key);
            removed += 1;
            mutated = true;
            continue;
          }
          if (
            parsedAccountFilter?.kind === "email" &&
            parsedAccountFilter.workspaceId !== "" &&
            handleWorkspaceAliasClear(
              key,
              entry,
              parsedAccountFilter.driver,
              parsedAccountFilter.email,
              parsedAccountFilter.workspaceId,
              undefined,
            )
          ) {
            continue;
          }
        }
      }
      return [removed, mutated ? next : current] as const;
    });
    if (removedCount > 0) {
      yield* persistHealth(nowMs);
      yield* Effect.logInfo("Quota cooldown cleared").pipe(
        Effect.annotateLogs({
          clearedCount: removedCount,
          ...(input.instanceId === undefined ? {} : { instanceId: input.instanceId }),
          hasSourceFilter: input.sourceId !== undefined,
          hasAccountFilter: input.accountKey !== undefined,
        }),
      );
    }
  });

  const getCooldownStatus: QuotaRoutingService["Service"]["getCooldownStatus"] = Effect.fn(
    "QuotaRoutingService.getCooldownStatus",
  )(function* (instanceId, explicitNowMs) {
    const nowMs = explicitNowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* usageLimitSources.current;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const evidence = yield* observeProviders(providers, sources, nowMs);
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const identity = provider
      ? resolveProviderAccountIdentity(provider, sources)
      : { key: `instance:${instanceId}`, kind: "single" as const };
    const currentProfileId = provider?.auth.profileId?.trim() || undefined;
    const instancePrefix = `instance:${instanceId}\0`;
    const parsedIdentity =
      identity.kind === "single" ? parseSingleAccountIdentityKey(identity.key) : undefined;

    // Match the exact key rules activeCooldownFor consults, and prune probe-confirmed recoveries.
    const active = yield* Ref.modify(cooldownsRef, (current) => {
      const promoted = promoteEnrichedCooldowns(current, evidence);
      const source = promoted ?? current;
      const activeMap = new Map<string, number>();
      let next: Map<string, CooldownEntry> | null = promoted;
      for (const [key, entry] of source) {
        const isInstanceKey = key.startsWith(instancePrefix);
        if (
          !isInstanceKey &&
          !(provider !== undefined
            ? doesAccountCooldownEntryApplyToProvider(key, entry, provider, identity, evidence)
            : key.startsWith(`${identity.key}\0`))
        ) {
          continue;
        }
        if (entry.cooldownUntilMs <= nowMs) continue;
        const isAliasKey = !isInstanceKey && !key.startsWith(`${identity.key}\0`);
        if (
          isStaleInstanceCooldownForIdentity(key, instancePrefix, entry, identity, currentProfileId)
        ) {
          next ??= new Map(source);
          next.delete(key);
          continue;
        }
        if (
          provider !== undefined &&
          cooldownClearedByFreshProbeForScope(
            entry,
            provider,
            sources,
            settings,
            nowMs,
            DEFAULT_MAX_AGE_MS,
          )
        ) {
          if (!isAliasKey) {
            next ??= new Map(source);
            next.delete(key);
          } else if (parsedIdentity?.kind === "email") {
            next ??= new Map(source);
            if (parsedIdentity.workspaceId !== "") {
              const clearedWorkspaces = new Set(entry.clearedWorkspaces);
              clearedWorkspaces.add(parsedIdentity.workspaceId);
              next.set(key, { ...entry, clearedWorkspaces });
            } else {
              const clearedInstanceIds = new Set(entry.clearedInstanceIds);
              clearedInstanceIds.add(instanceId);
              next.set(key, { ...entry, clearedInstanceIds });
            }
          }
          continue;
        }
        activeMap.set(
          entry.scope,
          Math.max(activeMap.get(entry.scope) ?? 0, entry.cooldownUntilMs),
        );
      }
      return [activeMap, next ?? current] as const;
    });

    const wildcardUntil = active.get("*");
    return {
      coolingDownUntil:
        wildcardUntil !== undefined ? DateTime.formatIso(DateTime.makeUnsafe(wildcardUntil)) : null,
      scopedCooldowns: [...active.entries()]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([scope, until]) => ({
          scope,
          until: DateTime.formatIso(DateTime.makeUnsafe(until)),
        })),
    };
  });

  const DRIVER_DISPLAY_PREFIX: Readonly<Record<string, string>> = {
    codex: "Codex",
    claudeAgent: "Claude",
    antigravity: "Antigravity",
  };

  const mapCooldownScope = (
    scope: string,
  ): {
    readonly scopeKind: "account_wide" | "model_scoped";
    readonly scope: QuotaRoutingCooldownScope;
  } => {
    if (scope === "*") return { scopeKind: "account_wide", scope: "account" };
    if (scope === "default") return { scopeKind: "model_scoped", scope: "default" };
    if (scope === "gemini") return { scopeKind: "model_scoped", scope: "gemini" };
    if (scope === "3p") return { scopeKind: "model_scoped", scope: "third_party" };
    return { scopeKind: "model_scoped", scope: "model_scoped" };
  };

  const getObservabilitySnapshot: QuotaRoutingService["Service"]["getObservabilitySnapshot"] =
    Effect.fn("QuotaRoutingService.getObservabilitySnapshot")(function* (explicitNowMs) {
      const nowMs = explicitNowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      const providers = yield* providerRegistry.getProviders;
      const sources = yield* usageLimitSources.current;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
      const orchestrationCapableInstanceIds = new Set(yield* adapterRegistry.list());
      const cooldowns = yield* Ref.get(cooldownsRef);
      const ledger = yield* Ref.get(assignmentLedgerRef);
      const cutoff = nowMs - RECENT_ASSIGNMENT_WINDOW_MS;

      const routableProviders = providers
        .filter((provider) => REMOTE_SUPPORTED_DRIVERS.has(provider.driver) || provider.enabled)
        .toSorted((a, b) => {
          const prioA = settings.providerInstances[a.instanceId]?.routingPriority ?? 99;
          const prioB = settings.providerInstances[b.instanceId]?.routingPriority ?? 99;
          return (
            a.driver.localeCompare(b.driver) ||
            prioA - prioB ||
            a.instanceId.localeCompare(b.instanceId)
          );
        });

      const recentStats = new Map<
        ProviderInstanceId,
        { readonly count: number; readonly lastAssignedMs: number | null }
      >();
      let totalRecentAssignments = 0;
      for (const provider of routableProviders) {
        const timestamps = ledger.recentByInstance.get(provider.instanceId) ?? [];
        let count = 0;
        let lastAssignedMs: number | null = null;
        for (const ts of timestamps) {
          if (ts >= cutoff) {
            count += 1;
            if (lastAssignedMs === null || ts > lastAssignedMs) lastAssignedMs = ts;
          }
        }
        totalRecentAssignments += count;
        recentStats.set(provider.instanceId, { count, lastAssignedMs });
      }

      // Diagnostic reads stay strictly read-only so observing status never mutates shared cooldown state.
      const observedWorkspaces = yield* Ref.get(observedWorkspacesRef);
      const circuits = yield* Ref.get(circuitsRef);
      const activeTurnsMap = yield* Ref.get(activeTurnsRef);
      const pendingReservations = (yield* Ref.get(pendingReservationsRef)).filter(
        (reservation) => reservation.expiresAtMs > nowMs,
      );
      const evidence = buildWorkspaceEvidence(providers, sources, observedWorkspaces);
      const effectiveCooldowns = promoteEnrichedCooldowns(cooldowns, evidence) ?? cooldowns;

      const identityByInstance = new Map<ProviderInstanceId, ProviderAccountIdentity>();
      const runsByAccount = new Map<string, Set<string>>();
      const activeByInstance = new Map<ProviderInstanceId, number>();
      for (const provider of providers) {
        identityByInstance.set(
          provider.instanceId,
          resolveProviderAccountIdentity(provider, sources),
        );
      }
      for (const [instanceId, runs] of activeTurnsMap) {
        if (runs.size === 0) continue;
        activeByInstance.set(instanceId, runs.size);
        const identity = identityByInstance.get(instanceId);
        if (identity?.kind === "single") {
          let accountRuns = runsByAccount.get(identity.key);
          if (accountRuns === undefined) {
            accountRuns = new Set<string>();
            runsByAccount.set(identity.key, accountRuns);
          }
          for (const runId of runs) accountRuns.add(runId);
        }
      }
      const activeByAccount = new Map<string, number>();
      for (const [accountKey, runs] of runsByAccount) {
        activeByAccount.set(accountKey, runs.size);
      }
      for (const reservation of pendingReservations) {
        activeByInstance.set(
          reservation.instanceId,
          (activeByInstance.get(reservation.instanceId) ?? 0) + 1,
        );
        const accountKey =
          reservation.accountKey ??
          (() => {
            const identity = identityByInstance.get(reservation.instanceId);
            return identity?.kind === "single" ? identity.key : undefined;
          })();
        if (accountKey !== undefined) {
          activeByAccount.set(accountKey, (activeByAccount.get(accountKey) ?? 0) + 1);
        }
      }

      const reviewIsolatedInstances = new Set<ProviderInstanceId>();
      const reviewBinding = settings.modelOrchestration.roleBindings.review;
      if (
        settings.modelOrchestration.enabled &&
        settings.modelOrchestration.primaryOrchestrator !== null &&
        reviewBinding !== undefined
      ) {
        const primaryChain = resolveOrchestrationModelChain(settings.modelOrchestration, "primary");
        if (primaryChain.length > 0) {
          const nonReviewInstances = new Set<ProviderInstanceId>();
          const globalNonReviewModels = new Set<string>();
          for (const item of primaryChain) {
            nonReviewInstances.add(item.instanceId);
            globalNonReviewModels.add(item.model);
          }
          for (const [role, binding] of Object.entries(settings.modelOrchestration.roleBindings)) {
            if (role === "review" || binding === undefined) continue;
            nonReviewInstances.add(binding.primary.instanceId);
            globalNonReviewModels.add(binding.primary.model);
            for (const fallback of binding.fallbacks ?? []) {
              nonReviewInstances.add(fallback.instanceId);
              globalNonReviewModels.add(fallback.model);
            }
          }
          if (settings.defaultModelSelection !== null) {
            nonReviewInstances.add(settings.defaultModelSelection.instanceId);
            globalNonReviewModels.add(settings.defaultModelSelection.model);
          }
          const providerById = new Map(providers.map((p) => [p.instanceId, p]));
          const reviewChain = resolveOrchestrationModelChain(settings.modelOrchestration, "review");
          const reviewOnlyInstanceIds = new Set<ProviderInstanceId>();
          for (const item of reviewChain) {
            if (!nonReviewInstances.has(item.instanceId)) {
              reviewOnlyInstanceIds.add(item.instanceId);
            }
          }
          for (const instanceId of reviewOnlyInstanceIds) {
            const reviewProvider = providerById.get(instanceId);
            if (reviewProvider === undefined) continue;
            const reviewConfig = Object.hasOwn(settings.providerInstances, instanceId)
              ? settings.providerInstances[instanceId]
              : undefined;
            const customModels =
              reviewConfig?.config !== null &&
              typeof reviewConfig?.config === "object" &&
              !Array.isArray(reviewConfig.config)
                ? (reviewConfig.config as { readonly customModels?: unknown }).customModels
                : undefined;

            const candidateNonReviewModels = new Set(globalNonReviewModels);
            for (const [pid, override] of Object.entries(settings.projectSettingsOverrides)) {
              if (!resolveProjectProviderInstanceEnabled(settings, pid as ProjectId, instanceId)) {
                continue;
              }
              if (override.defaultModelSelection != null) {
                candidateNonReviewModels.add(override.defaultModelSelection.model);
              }
            }
            for (const peer of providers) {
              if (
                peer.instanceId === instanceId ||
                !peer.enabled ||
                peer.driver !== reviewProvider.driver ||
                reviewOnlyInstanceIds.has(peer.instanceId)
              ) {
                continue;
              }
              for (const model of peer.models) {
                candidateNonReviewModels.add(model.slug);
              }
            }

            // Only report review_isolated when neither global/project defaults nor other
            // non-review same-driver instances can fall back to this reviewer instance.
            const reachableByNonReviewModel = [...candidateNonReviewModels].some(
              (canonicalModel) =>
                resolveProviderModelForCanonical(reviewProvider, canonicalModel, customModels) !==
                undefined,
            );
            if (!reachableByNonReviewModel) {
              reviewIsolatedInstances.add(instanceId);
            }
          }
        }
      }

      const driverOrdinals = new Map<string, number>();
      const evaluated = routableProviders.map((provider) => {
        const ordinal = (driverOrdinals.get(provider.driver) ?? 0) + 1;
        driverOrdinals.set(provider.driver, ordinal);
        const prefix = DRIVER_DISPLAY_PREFIX[provider.driver] ?? "Provider";
        const slotId = `${provider.driver}#${ordinal}`;
        const accountLabel = `${prefix} #${ordinal}`;

        const instanceConfig = settings.providerInstances[provider.instanceId];
        const billingKind = resolveProviderBillingKind(instanceConfig, provider.driver);
        const routingPriority = instanceConfig?.routingPriority ?? null;
        const identity =
          identityByInstance.get(provider.instanceId) ??
          resolveProviderAccountIdentity(provider, sources);
        const currentProfileId = provider.auth.profileId?.trim() || undefined;
        const instancePrefix = `instance:${provider.instanceId}\0`;

        const scopeMap = new Map<
          QuotaRoutingCooldownScope,
          {
            scopeKind: "account_wide" | "model_scoped";
            untilMs: number;
            consecutiveFailures: number;
          }
        >();
        let hasBurstPauseCooldown = false;
        let hasQuotaResetCooldown = false;
        for (const [key, entry] of effectiveCooldowns) {
          const isInstanceKey = key.startsWith(instancePrefix);
          if (
            !isInstanceKey &&
            !doesAccountCooldownEntryApplyToProvider(key, entry, provider, identity, evidence)
          ) {
            continue;
          }
          if (entry.cooldownUntilMs <= nowMs) continue;
          if (
            isStaleInstanceCooldownForIdentity(
              key,
              instancePrefix,
              entry,
              identity,
              currentProfileId,
            ) ||
            (provider.enabled &&
              cooldownClearedByFreshProbeForScope(
                entry,
                provider,
                sources,
                settings,
                nowMs,
                DEFAULT_MAX_AGE_MS,
              ))
          ) {
            continue;
          }
          if (entry.failureKind !== "auth") {
            const resetMs = Date.parse(entry.resetAt ?? "");
            if (entry.scope === "*" && Number.isFinite(resetMs) && resetMs > entry.failedAtMs) {
              hasQuotaResetCooldown = true;
            } else {
              hasBurstPauseCooldown = true;
            }
          }
          const mapped = mapCooldownScope(entry.scope);
          const prev = scopeMap.get(mapped.scope);
          scopeMap.set(mapped.scope, {
            scopeKind: mapped.scopeKind,
            untilMs: Math.max(prev?.untilMs ?? 0, entry.cooldownUntilMs),
            consecutiveFailures: Math.max(
              prev?.consecutiveFailures ?? 0,
              entry.consecutiveFailures,
            ),
          });
        }

        const activeCooldowns: Array<QuotaRoutingCooldownEntry> = [...scopeMap.entries()]
          .toSorted(([a], [b]) => (a === "account" ? -1 : b === "account" ? 1 : a.localeCompare(b)))
          .map(([scope, info]) => ({
            scopeKind: info.scopeKind,
            scope,
            remainingMs: Math.max(0, Math.round(info.untilMs - nowMs)),
            until: DateTime.formatIso(DateTime.makeUnsafe(info.untilMs)),
            consecutiveFailures: Math.max(1, info.consecutiveFailures),
          }));
        const maxUntilMs = [...scopeMap.values()].reduce(
          (max, info) => Math.max(max, info.untilMs),
          0,
        );
        const coolingDownUntil =
          maxUntilMs > nowMs ? DateTime.formatIso(DateTime.makeUnsafe(maxUntilMs)) : null;
        const cooldownRemainingMs =
          maxUntilMs > nowMs ? Math.max(0, Math.round(maxUntilMs - nowMs)) : 0;

        const circuitKey = circuitKeyForIdentity(provider.instanceId, identity);
        const circuitEntry =
          circuits.get(circuitKey) ?? circuits.get(`instance:${provider.instanceId}`);
        const circuitBlocking =
          circuitEntry !== undefined &&
          ((circuitEntry.state === "open" && nowMs < circuitEntry.cooldownUntilMs) ||
            circuitEntry.halfOpenProbeRunId !== undefined ||
            (circuitEntry.halfOpenProbeLeaseUntilMs !== undefined &&
              nowMs < circuitEntry.halfOpenProbeLeaseUntilMs));

        const activeConcurrency =
          identity.kind === "single"
            ? Math.max(
                activeByAccount.get(identity.key) ?? 0,
                activeByInstance.get(provider.instanceId) ?? 0,
              )
            : (activeByInstance.get(provider.instanceId) ?? 0);
        const maxConcurrency =
          billingKind === "subscription" && identity.kind === "single"
            ? DEFAULT_MAX_CONCURRENT_TURNS_PER_NATIVE_ACCOUNT
            : undefined;
        const concurrencyCapped =
          maxConcurrency !== undefined && activeConcurrency >= maxConcurrency;

        const modelSlugs = provider.models.map((model) => model.slug);

        // Resolve 5h window summary using the live router's authoritative quota source precedence
        // and model-scoped routability (hubRoutes + applicableWindows), then take the best
        // remaining percentage across routable models so partial exhaustion stays consistent.
        const httpQuota = assessHttpRelayQuota(
          provider,
          sources,
          settings,
          nowMs,
          DEFAULT_MAX_AGE_MS,
        );
        let fiveHourWindow: QuotaRoutingFiveHourWindowSummary | null = null;
        if (
          httpQuota === null &&
          provider.quotaMode !== "off" &&
          provider.quotaMode !== "local_estimate"
        ) {
          const hubs = instanceHubs(provider, sources);
          const readingPairs: Array<{
            readonly limits: ServerProviderUsageLimits | undefined;
            readonly modelSlug: string;
            readonly driver: ProviderDriverKind;
          }> = [];
          if (hubs.length > 0) {
            for (const modelSlug of modelSlugs) {
              for (const hub of hubs) {
                for (const account of hub.accounts.filter(
                  hubRoutes([hub], provider.driver, modelSlug),
                )) {
                  readingPairs.push({
                    limits: account.usageLimits,
                    modelSlug,
                    driver: account.driver,
                  });
                }
              }
            }
          } else if (provider.quotaMode !== "linked_source") {
            for (const modelSlug of modelSlugs) {
              readingPairs.push({
                limits: provider.usageLimits,
                modelSlug,
                driver: provider.driver,
              });
            }
          }

          for (const { limits, modelSlug, driver } of readingPairs) {
            const limitsCheckedAtMs = Date.parse(limits?.checkedAt ?? "");
            const limitsFresh =
              limits !== undefined &&
              limits.unavailable === undefined &&
              Number.isFinite(limitsCheckedAtMs) &&
              limitsCheckedAtMs <= nowMs + MINUTE_MS &&
              nowMs - limitsCheckedAtMs <= DEFAULT_MAX_AGE_MS;
            if (!limitsFresh) continue;
            const matchingFiveHour = applicableWindows(limits, driver, modelSlug).filter(
              (window) =>
                !(window.id.startsWith("seven_day_") && window.id !== "seven_day") &&
                (window.id === "five_hour" ||
                  (window.windowDurationMins !== undefined &&
                    window.windowDurationMins >= 240 &&
                    window.windowDurationMins <= 360) ||
                  (window.kind === "session" &&
                    window.windowDurationMins === undefined &&
                    window.id === "primary" &&
                    driver === "codex")),
            );
            for (const candidate of matchingFiveHour) {
              const resetMs = Date.parse(candidate.resetsAt ?? "");
              const resetPassed = Number.isFinite(resetMs) && resetMs <= nowMs;
              const used = resetPassed ? 0 : candidate.usedPercent;
              const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - used)));
              const resetsAt =
                candidate.resetsAt !== undefined && Number.isFinite(resetMs)
                  ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
                  : null;
              if (fiveHourWindow === null || remainingPercent > fiveHourWindow.remainingPercent) {
                fiveHourWindow = { remainingPercent, resetsAt };
              }
            }
          }
        }

        // Reuse the live router's quota assessment (source precedence + quotaMode + model scoping):
        // mark account-wide quota_exhausted only when every advertised model is exhausted or an
        // account-wide (*) reset cooldown is active.
        const allModelsExhausted =
          modelSlugs.length > 0 &&
          modelSlugs.every((modelSlug) => {
            const assessed = assessProviderQuota(
              provider,
              sources,
              settings,
              modelSlug,
              nowMs,
              DEFAULT_MAX_AGE_MS,
            );
            return assessed === "empty_pool" || assessed.status === "exhausted";
          });
        const quotaExhausted = allModelsExhausted || hasQuotaResetCooldown;
        const softThresholdModels = quotaExhausted
          ? []
          : modelSlugs.filter((modelSlug) => isSessionAtSoftThreshold(provider, modelSlug, nowMs));

        const ready =
          provider.enabled &&
          provider.installed &&
          isProviderAvailable(provider) &&
          provider.status === "ready";
        const state: QuotaRoutingAccountState = !provider.enabled
          ? "disabled"
          : activeCooldowns.length > 0 || circuitBlocking
            ? "cooling_down"
            : !ready
              ? "unavailable"
              : "ready";
        const recent = recentStats.get(provider.instanceId) ?? { count: 0, lastAssignedMs: null };
        const recentAssignmentSharePct =
          totalRecentAssignments > 0
            ? Math.round((recent.count * 100) / totalRecentAssignments)
            : 0;

        return {
          provider,
          identity,
          modelSlugSet: new Set(modelSlugs),
          slotId,
          accountLabel,
          billingKind,
          routingPriority,
          state,
          coolingDownUntil,
          cooldownRemainingMs,
          activeCooldowns,
          recent,
          recentAssignmentSharePct,
          circuitBlocking,
          concurrencyCapped,
          quotaExhausted,
          softThresholdModels,
          hasBurstPauseCooldown,
          activeConcurrency,
          maxConcurrency,
          fiveHourWindow,
        };
      });

      const liveProjectIds: ReadonlyArray<ProjectId> = Option.isSome(sqlOption)
        ? yield* sqlOption.value<{ readonly project_id: string }>`
            SELECT project_id FROM projection_projects WHERE deleted_at IS NULL
          `.pipe(
            Effect.map((rows) => rows.map((row) => row.project_id as ProjectId)),
            Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectId>),
          )
        : [];
      const globallyReferencedInstances = new Set<ProviderInstanceId>();
      if (settings.defaultModelSelection !== null) {
        globallyReferencedInstances.add(settings.defaultModelSelection.instanceId);
      }
      if (settings.modelOrchestration.enabled) {
        if (settings.modelOrchestration.primaryOrchestrator !== null) {
          globallyReferencedInstances.add(
            settings.modelOrchestration.primaryOrchestrator.instanceId,
          );
        }
        for (const binding of Object.values(settings.modelOrchestration.roleBindings)) {
          if (binding === undefined) continue;
          globallyReferencedInstances.add(binding.primary.instanceId);
          for (const fallback of binding.fallbacks ?? []) {
            globallyReferencedInstances.add(fallback.instanceId);
          }
        }
      }
      const overrideProjectEntries = Object.entries(settings.projectSettingsOverrides);
      const accounts: Array<QuotaRoutingAccountSnapshot> = evaluated.map((item) => {
        // Match rankQuotaCandidates + QuotaFailoverWorker hard admission rules across all
        // eligible live projects (or override projects + global scope when no project table).
        const evalProjectIds: Array<ProjectId | null> = [];
        if (liveProjectIds.length > 0) {
          for (const pid of liveProjectIds) {
            if (resolveProjectProviderInstanceEnabled(settings, pid, item.provider.instanceId)) {
              evalProjectIds.push(pid);
            }
          }
        } else {
          for (const [rawPid] of overrideProjectEntries) {
            const pid = rawPid as ProjectId;
            if (resolveProjectProviderInstanceEnabled(settings, pid, item.provider.instanceId)) {
              evalProjectIds.push(pid);
            }
          }
          if (
            overrideProjectEntries.length === 0 ||
            globallyReferencedInstances.has(item.provider.instanceId)
          ) {
            evalProjectIds.push(null);
          }
        }

        const hasHandoffTarget =
          orchestrationCapableInstanceIds.has(item.provider.instanceId) &&
          item.softThresholdModels.length > 0 &&
          evalProjectIds.some(
            (pid) =>
              resolveProjectProviderInstanceEnabled(settings, pid, item.provider.instanceId) &&
              item.softThresholdModels.some((modelSlug) =>
                evaluated.some((other) => {
                  if (
                    other.provider.instanceId === item.provider.instanceId ||
                    other.provider.driver !== item.provider.driver ||
                    !other.provider.enabled ||
                    !other.provider.installed ||
                    !isProviderAvailable(other.provider) ||
                    other.provider.status === "error" ||
                    other.provider.status === "disabled" ||
                    other.provider.auth.status === "unauthenticated" ||
                    !orchestrationCapableInstanceIds.has(other.provider.instanceId) ||
                    !resolveProjectProviderInstanceEnabled(
                      settings,
                      pid,
                      other.provider.instanceId,
                    ) ||
                    other.billingKind === "balance_relay" ||
                    other.circuitBlocking ||
                    other.concurrencyCapped ||
                    other.activeCooldowns.length > 0 ||
                    (item.identity.kind === "single" &&
                      other.identity.kind === "single" &&
                      other.identity.key === item.identity.key) ||
                    !other.modelSlugSet.has(modelSlug)
                  ) {
                    return false;
                  }
                  const assessed = assessProviderQuota(
                    other.provider,
                    sources,
                    settings,
                    modelSlug,
                    nowMs,
                    DEFAULT_MAX_AGE_MS,
                  );
                  return (
                    assessed !== "empty_pool" &&
                    assessed.status !== "exhausted" &&
                    hasPlentifulSessionHeadroom(other.provider, modelSlug, nowMs)
                  );
                }),
              ),
          );
        const skipReasons: Array<QuotaRoutingSkipReason> = [];
        if (item.circuitBlocking) skipReasons.push("circuit_open");
        if (item.concurrencyCapped) skipReasons.push("concurrency_capped");
        if (item.quotaExhausted) {
          skipReasons.push("quota_exhausted");
        } else if (hasHandoffTarget) {
          skipReasons.push("soft_threshold_handoff");
        }
        if (item.hasBurstPauseCooldown && !item.quotaExhausted) {
          skipReasons.push("burst_pause");
        }
        if (reviewIsolatedInstances.has(item.provider.instanceId)) {
          skipReasons.push("review_isolated");
        }

        return {
          slotId: item.slotId,
          accountLabel: item.accountLabel,
          driverKind: item.provider.driver,
          billingKind: item.billingKind,
          routingPriority: item.routingPriority,
          state: item.state,
          coolingDownUntil: item.coolingDownUntil,
          cooldownRemainingMs: item.cooldownRemainingMs,
          activeCooldowns: item.activeCooldowns,
          recentAssignments: item.recent.count,
          recentAssignmentSharePct: item.recentAssignmentSharePct,
          lastRecentAssignmentAt:
            item.recent.lastAssignedMs !== null
              ? DateTime.formatIso(DateTime.makeUnsafe(item.recent.lastAssignedMs))
              : null,
          skipReasons,
          activeConcurrency: item.activeConcurrency,
          ...(item.maxConcurrency === undefined ? {} : { maxConcurrency: item.maxConcurrency }),
          fiveHourWindow: item.fiveHourWindow,
        };
      });

      return {
        capturedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        recentWindowMs: RECENT_ASSIGNMENT_WINDOW_MS,
        totalRecentAssignments,
        accounts,
      };
    });

  const resolveCircuitKeyForInstance = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
  ) {
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* usageLimitSources.current;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const identity = provider
      ? resolveProviderAccountIdentity(provider, sources)
      : { key: `instance:${instanceId}`, kind: "single" as const };
    return {
      provider,
      providers,
      sources,
      identity,
      circuitKey: circuitKeyForIdentity(instanceId, identity),
    };
  });

  const getCircuitState: QuotaRoutingService["Service"]["getCircuitState"] = Effect.fn(
    "QuotaRoutingService.getCircuitState",
  )(function* (instanceId, explicitNowMs) {
    const nowMs = explicitNowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const { circuitKey } = yield* resolveCircuitKeyForInstance(instanceId);
    const circuits = yield* Ref.get(circuitsRef);
    const entry = circuits.get(circuitKey) ?? circuits.get(`instance:${instanceId}`);
    if (!entry) {
      return {
        state: "closed",
        failureCount: 0,
        cooldownUntilMs: 0,
        halfOpenProbeInFlight: false,
      };
    }
    const effectiveState: QuotaCircuitState =
      entry.state === "open" && nowMs >= entry.cooldownUntilMs ? "half_open" : entry.state;
    return {
      state: effectiveState,
      failureCount: entry.failureCount,
      cooldownUntilMs: entry.cooldownUntilMs,
      halfOpenProbeInFlight:
        entry.halfOpenProbeRunId !== undefined ||
        (entry.halfOpenProbeLeaseUntilMs !== undefined && nowMs < entry.halfOpenProbeLeaseUntilMs),
    };
  });

  const recordTransientFailure: QuotaRoutingService["Service"]["recordTransientFailure"] =
    Effect.fn("QuotaRoutingService.recordTransientFailure")(function* (input) {
      const { provider, providers, sources, identity, circuitKey } =
        yield* resolveCircuitKeyForInstance(input.instanceId);
      const currentProfileId = provider?.auth.profileId?.trim() || undefined;
      const tokenFingerprint = resolveProviderTokenFingerprint(provider);
      const nowMs = input.failedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
      yield* observeProviders(providers, sources, nowMs);
      const effectiveRunStartMs = input.startedAtMs ?? nowMs;
      const boundSession =
        input.runId !== undefined
          ? (yield* Ref.get(runSessionBindingsRef)).get(input.runId)
          : undefined;
      const boundSessionMismatched =
        boundSession !== undefined &&
        boundSession.instanceId === input.instanceId &&
        (boundSession.accountKey !== identity.key ||
          (boundSession.tokenFingerprint !== undefined &&
            tokenFingerprint !== undefined &&
            boundSession.tokenFingerprint !== tokenFingerprint));
      const mintedAtMs = parseAntigravityProfileMintedAtMs(currentProfileId);
      const previousAccountObservedAtMs = (yield* Ref.get(instanceSessionStateRef)).get(
        input.instanceId,
      )?.previousAccountObservedAtMs;
      const predatesCurrentSession =
        boundSessionMismatched ||
        (mintedAtMs !== undefined
          ? effectiveRunStartMs < mintedAtMs
          : previousAccountObservedAtMs !== undefined &&
            input.startedAtMs !== undefined &&
            input.startedAtMs <= previousAccountObservedAtMs);
      if (predatesCurrentSession) {
        yield* Effect.logInfo(
          "Ignoring stale transient 5xx failure predating current account session",
        ).pipe(
          Effect.annotateLogs({
            instanceId: input.instanceId,
            failedAtMs: nowMs,
            boundSessionMismatched,
            ...(input.startedAtMs === undefined ? {} : { startedAtMs: input.startedAtMs }),
            ...(mintedAtMs === undefined ? {} : { mintedAtMs }),
            ...(previousAccountObservedAtMs === undefined ? {} : { previousAccountObservedAtMs }),
          }),
        );
        return yield* getCircuitState(input.instanceId, nowMs);
      }
      const fallbackKey = `instance:${input.instanceId}`;
      const [status, mutated] = yield* Ref.modify(circuitsRef, (current) => {
        const next = new Map(current);
        const prev = next.get(circuitKey) ?? next.get(fallbackKey);
        // Never let a late 5xx from a non-holder run clobber or pre-empt an active half-open probe.
        if (
          prev !== undefined &&
          prev.state === "half_open" &&
          prev.halfOpenProbeRunId !== undefined &&
          input.runId !== undefined &&
          input.runId !== prev.halfOpenProbeRunId
        ) {
          const unchangedStatus: CircuitBreakerStatus = {
            state: prev.state,
            failureCount: prev.failureCount,
            cooldownUntilMs: prev.cooldownUntilMs,
            halfOpenProbeInFlight: true,
          };
          return [[unchangedStatus, false as boolean] as const, current] as const;
        }
        if (circuitKey !== fallbackKey) {
          next.delete(fallbackKey);
        }
        let entry: CircuitBreakerEntry;
        if (
          prev &&
          (prev.state === "half_open" || (prev.state === "open" && nowMs >= prev.cooldownUntilMs))
        ) {
          // Half-open probe failed: re-open circuit immediately.
          entry = {
            circuitKey,
            instanceId: input.instanceId,
            accountIdentity: identity,
            ...(tokenFingerprint === undefined ? {} : { tokenFingerprint }),
            state: "open",
            failureCount: Math.max(CIRCUIT_FAILURE_THRESHOLD, prev.failureCount + 1),
            windowStartedAtMs: nowMs,
            openedAtMs: nowMs,
            cooldownUntilMs: nowMs + CIRCUIT_OPEN_DURATION_MS,
            updatedAtMs: nowMs,
          };
        } else {
          const withinWindow =
            prev !== undefined && nowMs - prev.windowStartedAtMs <= CIRCUIT_FAILURE_WINDOW_MS;
          const failureCount = withinWindow ? prev.failureCount + 1 : 1;
          const windowStartedAtMs = withinWindow ? prev.windowStartedAtMs : nowMs;
          const opened = failureCount >= CIRCUIT_FAILURE_THRESHOLD;
          entry = {
            circuitKey,
            instanceId: input.instanceId,
            accountIdentity: identity,
            ...(tokenFingerprint === undefined ? {} : { tokenFingerprint }),
            state: opened ? "open" : "closed",
            failureCount,
            windowStartedAtMs,
            ...(opened ? { openedAtMs: nowMs } : {}),
            cooldownUntilMs: opened ? nowMs + CIRCUIT_OPEN_DURATION_MS : 0,
            updatedAtMs: nowMs,
          };
        }
        next.set(circuitKey, entry);
        const updatedStatus: CircuitBreakerStatus = {
          state: entry.state,
          failureCount: entry.failureCount,
          cooldownUntilMs: entry.cooldownUntilMs,
          halfOpenProbeInFlight: false,
        };
        return [[updatedStatus, true as boolean] as const, next] as const;
      });
      if (mutated) {
        yield* persistHealth(nowMs);
      }
      return status;
    });

  const recordSuccess: QuotaRoutingService["Service"]["recordSuccess"] = Effect.fn(
    "QuotaRoutingService.recordSuccess",
  )(function* (input) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const { circuitKey } = yield* resolveCircuitKeyForInstance(input.instanceId);
    const fallbackKey = `instance:${input.instanceId}`;
    const changed = yield* Ref.modify(circuitsRef, (current) => {
      const matchedKeys: Array<string> = [];
      for (const [key, entry] of current) {
        const matchesKey =
          key === circuitKey ||
          key === fallbackKey ||
          (input.runId !== undefined && entry.halfOpenProbeRunId === input.runId);
        if (!matchesKey) continue;
        const isAuthorizedProbe =
          input.runId !== undefined && entry.halfOpenProbeRunId === input.runId;
        // Ignore completions from concurrent runs that started before the circuit tripped open.
        if (
          !isAuthorizedProbe &&
          input.startedAtMs !== undefined &&
          entry.openedAtMs !== undefined &&
          input.startedAtMs < entry.openedAtMs
        ) {
          continue;
        }
        matchedKeys.push(key);
      }
      if (matchedKeys.length === 0) return [false, current] as const;
      const next = new Map(current);
      for (const key of matchedKeys) next.delete(key);
      return [true, next] as const;
    });
    if (changed) {
      yield* persistHealth(nowMs);
    }
  });

  const releaseHalfOpenProbe: QuotaRoutingService["Service"]["releaseHalfOpenProbe"] = Effect.fn(
    "QuotaRoutingService.releaseHalfOpenProbe",
  )(function* (input) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const { circuitKey } = yield* resolveCircuitKeyForInstance(input.instanceId);
    const fallbackKey = `instance:${input.instanceId}`;
    const changed = yield* Ref.modify(circuitsRef, (current) => {
      let next: Map<string, CircuitBreakerEntry> | null = null;
      for (const [key, entry] of current) {
        const matchesKey =
          key === circuitKey ||
          key === fallbackKey ||
          (input.runId !== undefined && entry.halfOpenProbeRunId === input.runId);
        if (!matchesKey || entry.state !== "half_open") continue;
        if (
          input.runId !== undefined &&
          entry.halfOpenProbeRunId !== undefined &&
          entry.halfOpenProbeRunId !== input.runId
        ) {
          continue;
        }
        if (
          entry.halfOpenProbeRunId === undefined &&
          entry.halfOpenProbeLeaseUntilMs === undefined
        ) {
          continue;
        }
        next ??= new Map(current);
        next.set(key, {
          ...entry,
          halfOpenProbeRunId: undefined,
          halfOpenProbeLeaseUntilMs: undefined,
          updatedAtMs: nowMs,
        });
      }
      return [next !== null, next ?? current] as const;
    });
    if (changed) {
      yield* persistHealth(nowMs);
    }
  });

  const registerActiveTurn: QuotaRoutingService["Service"]["registerActiveTurn"] = Effect.fn(
    "QuotaRoutingService.registerActiveTurn",
  )(function* (input) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const { provider, identity, circuitKey } = yield* resolveCircuitKeyForInstance(
      input.instanceId,
    );
    const accountKey = identity.kind === "single" ? identity.key : undefined;
    const tokenFingerprint = resolveProviderTokenFingerprint(provider);
    const alreadyActive = yield* Ref.modify(activeTurnsRef, (current) => {
      const existing = current.get(input.instanceId);
      if (existing?.has(input.runId)) {
        return [true, current] as const;
      }
      const next = new Map(current);
      const set = new Set(existing);
      set.add(input.runId);
      next.set(input.instanceId, set);
      return [false, next] as const;
    });
    // Idempotent per runId: repeated running events must not consume another pending reservation.
    if (alreadyActive) return;

    // Bind runId to the account/fingerprint active at turn start so late 5xx after a relogin is ignored.
    yield* Ref.update(runSessionBindingsRef, (current) => {
      const next = new Map(current);
      next.delete(input.runId);
      next.set(input.runId, {
        instanceId: input.instanceId,
        accountKey: identity.key,
        tokenFingerprint,
      });
      if (next.size > MAX_RUN_SESSION_BINDINGS) {
        const oldestKey = next.keys().next().value;
        if (oldestKey !== undefined) next.delete(oldestKey);
      }
      return next;
    });

    // Consume the exact bound reservation if provided, otherwise fall back to one matching pending slot.
    yield* Ref.update(pendingReservationsRef, (current) => {
      let consumed = false;
      const next: Array<PendingTurnReservation> = [];
      const targetReservationId = input.reservationId;
      for (const reservation of current) {
        if (reservation.expiresAtMs <= nowMs) continue;
        if (
          !consumed &&
          (targetReservationId !== undefined
            ? reservation.reservationId === targetReservationId
            : reservation.runId === input.runId ||
              (reservation.runId === undefined &&
                (reservation.instanceId === input.instanceId ||
                  (accountKey !== undefined && reservation.accountKey === accountKey))))
        ) {
          consumed = true;
          continue;
        }
        next.push(reservation);
      }
      return next;
    });
    // Promote any active half-open startup lease to a run-bound probe lock until terminal settlement.
    const fallbackKey = `instance:${input.instanceId}`;
    yield* Ref.update(circuitsRef, (current) => {
      const matchedKey = current.has(circuitKey)
        ? circuitKey
        : current.has(fallbackKey)
          ? fallbackKey
          : undefined;
      if (matchedKey === undefined) return current;
      const entry = current.get(matchedKey)!;
      if (entry.state !== "half_open" || entry.halfOpenProbeRunId !== undefined) return current;
      const next = new Map(current);
      next.set(matchedKey, {
        ...entry,
        halfOpenProbeRunId: input.runId,
        halfOpenProbeLeaseUntilMs: undefined,
        updatedAtMs: nowMs,
      });
      return next;
    });
  });

  const releaseActiveTurn: QuotaRoutingService["Service"]["releaseActiveTurn"] = Effect.fn(
    "QuotaRoutingService.releaseActiveTurn",
  )(function* (input) {
    // Strictly release only this runId from activeTurns; never evict another request's anonymous pending slot.
    yield* Ref.update(activeTurnsRef, (current) => {
      const existing = current.get(input.instanceId);
      if (!existing || !existing.has(input.runId)) return current;
      const next = new Map(current);
      const updated = new Set(existing);
      updated.delete(input.runId);
      if (updated.size === 0) {
        next.delete(input.instanceId);
      } else {
        next.set(input.instanceId, updated);
      }
      return next;
    });
  });

  const getActiveTurnCount: QuotaRoutingService["Service"]["getActiveTurnCount"] = (instanceId) =>
    Ref.get(activeTurnsRef).pipe(Effect.map((current) => current.get(instanceId)?.size ?? 0));

  return QuotaRoutingService.of({
    selectForModel,
    selectForChain,
    isInstanceHealthyForModel,
    assessPreTurnSwitch,
    nextRouteAtMs,
    hasSameModelMultiAccountPool,
    recordFailure,
    recordTransientFailure,
    recordSuccess,
    releaseHalfOpenProbe,
    getCircuitState,
    registerActiveTurn,
    releaseActiveTurn,
    releasePendingTurnReservation,
    getActiveTurnCount,
    clearCooldown,
    getCooldownStatus,
    getObservabilitySnapshot,
  });
});

export const layer = Layer.effect(QuotaRoutingService, make);
