import {
  isProviderAvailable,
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

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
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
const LONG_WINDOW_AHEAD_MARGIN_PERCENT = 15;
const TIER2_ACTIVE_URGENCY_THRESHOLD = 1.05;
const RECENT_ASSIGNMENT_WINDOW_MS = 5 * MINUTE_MS;
const RECENT_ASSIGNMENT_SCORE_PENALTY = 0.08;
const SOFT_AVOID_SCORE_PENALTY = 0.04;
const RECENT_ASSIGNMENT_URGENCY_PENALTY = 0.25;
const SOFT_AVOID_URGENCY_PENALTY = 0.1;
const MAX_SCOPE_ASSIGNMENT_KEYS = 1024;
const COOLDOWN_BACKOFF_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS] as const;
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
}

interface CooldownEntry {
  readonly instanceId: ProviderInstanceId;
  readonly accountIdentity: ProviderAccountIdentity;
  readonly scope: string;
  readonly sourceId?: UsageLimitSourceId | undefined;
  readonly sourceEndpoint?: string | undefined;
  readonly failedAtMs: number;
  readonly cooldownUntilMs: number;
  readonly consecutiveFailures: number;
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
  readonly allowBalanceRelay?: boolean | undefined;
  readonly excludeInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly excludeAccountKeys?: ReadonlySet<string> | undefined;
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
  readonly accountWide?: boolean | undefined;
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
    };
  }
  const email = provider.auth.email?.trim().toLowerCase();
  if (email) {
    return {
      key: `${provider.driver}:email:${email}:${provider.auth.workspaceId ?? ""}`,
      kind: "single",
    };
  }
  const fingerprint = provider.usageLimits?.credentialFingerprint?.trim();
  if (fingerprint) {
    return {
      key: `${provider.driver}:fp:${fingerprint}`,
      kind: "single",
    };
  }
  if (provider.runtimePaths) {
    return {
      key: `${provider.driver}:home:${provider.runtimePaths.shadowHomePath ?? provider.runtimePaths.homePath}`,
      kind: "single",
    };
  }
  return {
    key: `instance:${provider.instanceId}`,
    kind: "single",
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
): {
  readonly assessment: ReadingAssessment;
  readonly latestCheckedAtMs: number | null;
  readonly hasFreshNonExhausted: boolean;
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
  let latestCheckedAtMs: number | null = null;
  let hasFreshNonExhausted = false;

  for (const { source, account } of matched) {
    if (source.error !== undefined || source.paused === true || source.pending === true) {
      sawUnknown = true;
      continue;
    }
    const checkedAtMs = Date.parse(source.checkedAt);
    if (
      !Number.isFinite(checkedAtMs) ||
      checkedAtMs < nowMs - maxAgeMs ||
      checkedAtMs > nowMs + MINUTE_MS
    ) {
      sawUnknown = true;
      continue;
    }
    latestCheckedAtMs =
      latestCheckedAtMs === null ? checkedAtMs : Math.max(latestCheckedAtMs, checkedAtMs);
    const threshold = settings.usageLimitSources?.[source.id]?.lowBalanceThresholdUsd;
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
    hasFreshNonExhausted = true;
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
    latestCheckedAtMs,
    hasFreshNonExhausted,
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

function cooldownKey(entityKey: string, scope: string): string {
  return `${entityKey}\0${scope}`;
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
  const httpQuota = assessHttpRelayQuota(provider, sources, settings, nowMs, maxAgeMs);
  if (httpQuota !== null) {
    return (
      httpQuota.latestCheckedAtMs !== null &&
      httpQuota.latestCheckedAtMs > entry.failedAtMs &&
      httpQuota.hasFreshNonExhausted
    );
  }
  if (provider.quotaMode === "linked_source" || provider.quotaMode === "off") return false;
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable !== undefined) return false;
  const checkedAtMs = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checkedAtMs) || checkedAtMs <= entry.failedAtMs) return false;
  if (checkedAtMs < nowMs - maxAgeMs) return false;
  const windows = applicableWindows(limits, provider.driver, model);
  if (windows.length === 0) return false;
  return windows.every((window) => {
    const resetMs = Date.parse(window.resetsAt ?? "");
    return (Number.isFinite(resetMs) && resetMs <= nowMs) || window.usedPercent < 100;
  });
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
): CooldownEntry | undefined {
  const scope = modelCooldownScope(provider.driver, canonicalModelId(provider.driver, model));
  const lookupKeys = [
    cooldownKey(`instance:${provider.instanceId}`, "*"),
    cooldownKey(`instance:${provider.instanceId}`, scope),
    cooldownKey(identity.key, "*"),
    cooldownKey(identity.key, scope),
  ];
  let latest: CooldownEntry | undefined;
  for (const key of lookupKeys) {
    const entry = cooldowns.get(key);
    if (!entry || entry.cooldownUntilMs <= nowMs) continue;
    if (cooldownClearedByFreshProbe(entry, provider, sources, settings, model, nowMs, maxAgeMs)) {
      continue;
    }
    if (latest === undefined || entry.cooldownUntilMs > latest.cooldownUntilMs) {
      latest = entry;
    }
  }
  return latest;
}

export function rankQuotaCandidates(input: {
  readonly model: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly settings: RoutingSettings;
  readonly orchestrationCapableInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly cooldowns: ReadonlyMap<string, CooldownEntry>;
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
  readonly allowBalanceRelay?: boolean | undefined;
  readonly excludeInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly excludeAccountKeys?: ReadonlySet<string> | undefined;
  readonly maxAgeMs?: number | undefined;
}): ReadonlyArray<RankedQuotaCandidate> {
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const allowBalanceRelay = input.allowBalanceRelay ?? true;
  const balanceAccounts = input.balanceAccounts ?? true;
  const pressureOrder = { available: 0, unknown: 1, ahead: 2, "near-limit": 3 } as const;
  const ranked: Array<
    RankedQuotaCandidate & {
      readonly configIndex: number;
      readonly sameDriver: boolean;
      readonly isPreferred: boolean;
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
      provider.auth.status === "unauthenticated" ||
      !input.orchestrationCapableInstanceIds.has(provider.instanceId) ||
      !resolveProjectProviderInstanceEnabled(input.settings, input.projectId, provider.instanceId)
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
    const softAvoidPenalty =
      balanceAccounts &&
      input.softAvoidInstanceId !== undefined &&
      provider.instanceId === input.softAvoidInstanceId
        ? SOFT_AVOID_SCORE_PENALTY
        : 0;
    const effectiveScore =
      assessment.score - recentCount * RECENT_ASSIGNMENT_SCORE_PENALTY - softAvoidPenalty;
    const effectiveUrgency =
      assessment.urgency -
      recentCount * RECENT_ASSIGNMENT_URGENCY_PENALTY -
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
        effectiveScore: _e,
        effectiveUrgency: _eu,
        scopeLastSeq: _sl,
        globalLastSeq: _gl,
        ...candidate
      }) => candidate,
    );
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
    readonly recordFailure: (input: RecordFailureInput) => Effect.Effect<void>;
    readonly clearCooldown: (input: ClearCooldownInput) => Effect.Effect<void>;
    readonly getCooldownStatus: (
      instanceId: ProviderInstanceId,
      nowMs?: number,
    ) => Effect.Effect<QuotaCooldownStatus>;
  }
>()("t3/usage/QuotaRoutingService") {}

const make = Effect.gen(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const adapterRegistry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const cooldownsRef = yield* Ref.make<ReadonlyMap<string, CooldownEntry>>(new Map());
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
    const providers = input.providers ?? (yield* providerRegistry.getProviders);
    const sources = input.sources ?? (yield* usageLimitSources.current);
    const settings = input.settings ?? (yield* serverSettings.getSettings.pipe(Effect.orDie));
    const orchestrationCapableInstanceIds =
      input.orchestrationCapableInstanceIds ?? new Set(yield* adapterRegistry.list());
    const nowMs = input.nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    return { providers, sources, settings, orchestrationCapableInstanceIds, nowMs };
  });

  const selectForModel: QuotaRoutingService["Service"]["selectForModel"] = Effect.fn(
    "QuotaRoutingService.selectForModel",
  )(function* (input) {
    const ctx = yield* loadContext(input);
    const cooldowns = yield* Ref.get(cooldownsRef);
    const ledger = yield* Ref.get(assignmentLedgerRef);
    const balancing = snapshotBalancingState(ledger, ctx.nowMs);
    const winner = rankQuotaCandidates({
      ...input,
      ...ctx,
      ...balancing,
      cooldowns,
    })[0];
    if (!winner) return Option.none();
    if (input.balanceAccounts !== false) {
      yield* recordAssignment(winner.provider.instanceId, input.balanceScopeKey, ctx.nowMs);
    }
    const translatedOptions = translateModelOptionsForTarget({
      sourceOptions: input.sourceOptions,
      targetDescriptors: winner.descriptors,
    });
    return Option.some({
      modelSelection: {
        instanceId: winner.provider.instanceId,
        model: winner.modelSlug,
        ...(translatedOptions === undefined ? {} : { options: translatedOptions }),
      },
      provider: winner.provider,
      tier: winner.tier,
      accountIdentity: winner.accountIdentity,
      reason: winner.reason,
    });
  });

  const selectForChain: QuotaRoutingService["Service"]["selectForChain"] = Effect.fn(
    "QuotaRoutingService.selectForChain",
  )(function* (input) {
    if (input.chain.length === 0) return Option.none();
    const ctx = yield* loadContext(input);
    const cooldowns = yield* Ref.get(cooldownsRef);
    const ledger = yield* Ref.get(assignmentLedgerRef);
    const balancing = snapshotBalancingState(ledger, ctx.nowMs);
    const maxAgeMs = input.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const allowBalanceRelay = input.allowBalanceRelay ?? true;
    const validate = input.validateCandidate;

    for (const entry of input.chain) {
      const entryProvider = ctx.providers.find(
        (candidate) => candidate.instanceId === entry.instanceId,
      );
      const ranked = rankQuotaCandidates({
        model: entry.model,
        ...(entryProvider === undefined ? {} : { sourceDriver: entryProvider.driver }),
        preferredInstanceId: entry.instanceId,
        ...(input.balanceAccounts === undefined ? {} : { balanceAccounts: input.balanceAccounts }),
        ...(input.balanceScopeKey === undefined ? {} : { balanceScopeKey: input.balanceScopeKey }),
        ...(input.softAvoidInstanceId === undefined
          ? {}
          : { softAvoidInstanceId: input.softAvoidInstanceId }),
        projectId: input.projectId,
        ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
        ...(input.remoteWorkspace === undefined ? {} : { remoteWorkspace: input.remoteWorkspace }),
        allowBalanceRelay,
        maxAgeMs,
        ...ctx,
        ...balancing,
        cooldowns,
      });

      const tryDirectEmptyCatalog = Effect.fnUntraced(function* () {
        if (entryProvider === undefined || entryProvider.models.length > 0) {
          return Option.none<QuotaRouteSelection>();
        }
        if (input.remoteWorkspace === true && !REMOTE_SUPPORTED_DRIVERS.has(entryProvider.driver)) {
          return Option.none<QuotaRouteSelection>();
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
          )
        ) {
          return Option.none<QuotaRouteSelection>();
        }
        if (
          input.runtimeMode !== undefined &&
          entryProvider.supportedRuntimeModes !== undefined &&
          entryProvider.supportedRuntimeModes.length > 0 &&
          !entryProvider.supportedRuntimeModes.includes(input.runtimeMode)
        ) {
          return Option.none<QuotaRouteSelection>();
        }
        const instanceConfig = Object.hasOwn(
          ctx.settings.providerInstances,
          entryProvider.instanceId,
        )
          ? ctx.settings.providerInstances[entryProvider.instanceId]
          : undefined;
        const billingKind = resolveProviderBillingKind(instanceConfig, entryProvider.driver);
        if (billingKind === "balance_relay" && !allowBalanceRelay) {
          return Option.none<QuotaRouteSelection>();
        }
        const identity = resolveProviderAccountIdentity(entryProvider, ctx.sources);
        if (
          activeCooldownFor(
            cooldowns,
            entryProvider,
            identity,
            ctx.sources,
            ctx.settings,
            entry.model,
            ctx.nowMs,
            maxAgeMs,
          ) !== undefined
        ) {
          return Option.none<QuotaRouteSelection>();
        }
        const assessment = assessProviderQuota(
          entryProvider,
          ctx.sources,
          ctx.settings,
          entry.model,
          ctx.nowMs,
          maxAgeMs,
        );
        if (assessment === "empty_pool" || assessment.status === "exhausted") {
          return Option.none<QuotaRouteSelection>();
        }
        const valid = validate ? yield* validate(entry, entryProvider, []) : true;
        if (!valid) return Option.none<QuotaRouteSelection>();
        return Option.some<QuotaRouteSelection>({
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
        });
      });

      const subRanked = ranked.filter((candidate) => candidate.tier < 4);
      const relayRanked = ranked.filter((candidate) => candidate.tier === 4);

      const tryCandidates = Effect.fnUntraced(function* (
        list: ReadonlyArray<RankedQuotaCandidate>,
      ) {
        for (const candidate of list) {
          const isSameInstance = candidate.provider.instanceId === entry.instanceId;
          const options = isSameInstance
            ? entry.options
            : translateModelOptionsForTarget({
                sourceOptions: entry.options,
                targetDescriptors: candidate.descriptors,
              });
          const modelSelection: ModelSelection = {
            instanceId: candidate.provider.instanceId,
            model: candidate.modelSlug,
            ...(options === undefined ? {} : { options }),
          };
          const valid = validate
            ? yield* validate(modelSelection, candidate.provider, candidate.descriptors)
            : true;
          if (!valid) continue;
          return Option.some<QuotaRouteSelection>({
            modelSelection,
            provider: candidate.provider,
            tier: candidate.tier,
            accountIdentity: candidate.accountIdentity,
            reason: candidate.reason,
          });
        }
        return Option.none<QuotaRouteSelection>();
      });

      const subPick = yield* tryCandidates(subRanked);
      if (Option.isSome(subPick)) {
        if (input.balanceAccounts !== false) {
          yield* recordAssignment(
            subPick.value.provider.instanceId,
            input.balanceScopeKey,
            ctx.nowMs,
          );
        }
        return subPick;
      }

      // Keep unprobed direct subscription ahead of Tier 4 balance relays.
      const directPick = yield* tryDirectEmptyCatalog();
      if (Option.isSome(directPick) && directPick.value.tier < 4) {
        if (input.balanceAccounts !== false) {
          yield* recordAssignment(
            directPick.value.provider.instanceId,
            input.balanceScopeKey,
            ctx.nowMs,
          );
        }
        return directPick;
      }

      const relayPick = yield* tryCandidates(relayRanked);
      if (Option.isSome(relayPick)) {
        if (input.balanceAccounts !== false) {
          yield* recordAssignment(
            relayPick.value.provider.instanceId,
            input.balanceScopeKey,
            ctx.nowMs,
          );
        }
        return relayPick;
      }
      if (Option.isSome(directPick)) {
        if (input.balanceAccounts !== false) {
          yield* recordAssignment(
            directPick.value.provider.instanceId,
            input.balanceScopeKey,
            ctx.nowMs,
          );
        }
        return directPick;
      }
    }
    return Option.none();
  });

  const isInstanceHealthyForModel: QuotaRoutingService["Service"]["isInstanceHealthyForModel"] =
    Effect.fn("QuotaRoutingService.isInstanceHealthyForModel")(function* (input) {
      const ctx = yield* loadContext(input);
      const cooldowns = yield* Ref.get(cooldownsRef);
      const candidates = rankQuotaCandidates({
        model: input.model,
        providers: ctx.providers.filter((p) => p.instanceId === input.instanceId),
        sources: ctx.sources,
        settings: ctx.settings,
        orchestrationCapableInstanceIds: ctx.orchestrationCapableInstanceIds,
        cooldowns,
        nowMs: ctx.nowMs,
        projectId: input.projectId,
        ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
        ...(input.remoteWorkspace === undefined ? {} : { remoteWorkspace: input.remoteWorkspace }),
        ...(input.maxAgeMs === undefined ? {} : { maxAgeMs: input.maxAgeMs }),
        allowBalanceRelay: true,
      });
      return candidates.length > 0;
    });

  const recordFailure: QuotaRoutingService["Service"]["recordFailure"] = Effect.fn(
    "QuotaRoutingService.recordFailure",
  )(function* (input) {
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* usageLimitSources.current;
    const provider = providers.find((candidate) => candidate.instanceId === input.instanceId);
    const identity = provider
      ? resolveProviderAccountIdentity(provider, sources)
      : { key: `instance:${input.instanceId}`, kind: "single" as const };
    const failedAtMs = input.failedAtMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const scope =
      input.accountWide === true || input.model === undefined
        ? "*"
        : (input.scope ??
          (provider
            ? modelCooldownScope(provider.driver, canonicalModelId(provider.driver, input.model))
            : "default"));
    const parsedResetMs = input.resetAt ? Date.parse(input.resetAt) : Number.NaN;
    const hasFutureReset = Number.isFinite(parsedResetMs) && parsedResetMs > failedAtMs;
    const sourceId = provider?.linkedUsageSourceId;
    const sourceEndpoint = provider?.auth.endpoint
      ? canonicalQuotaEndpoint(provider.auth.endpoint)
      : undefined;

    yield* Ref.update(cooldownsRef, (current) => {
      const next = new Map(current);
      const keys = [
        cooldownKey(`instance:${input.instanceId}`, scope),
        cooldownKey(identity.key, scope),
      ];
      for (const key of keys) {
        const previous = next.get(key);
        const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
        const backoffMs =
          COOLDOWN_BACKOFF_MS[Math.min(consecutiveFailures - 1, COOLDOWN_BACKOFF_MS.length - 1)]!;
        const cooldownUntilMs = hasFutureReset ? parsedResetMs : failedAtMs + backoffMs;
        next.set(key, {
          instanceId: input.instanceId,
          accountIdentity: identity,
          scope,
          ...(sourceId === undefined ? {} : { sourceId }),
          ...(sourceEndpoint === undefined ? {} : { sourceEndpoint }),
          failedAtMs,
          cooldownUntilMs: Math.max(previous?.cooldownUntilMs ?? 0, cooldownUntilMs),
          consecutiveFailures,
        });
      }
      return next;
    });
  });

  const clearCooldown: QuotaRoutingService["Service"]["clearCooldown"] = Effect.fn(
    "QuotaRoutingService.clearCooldown",
  )(function* (input) {
    const sources = input.sourceId !== undefined ? yield* usageLimitSources.current : [];
    const targetEndpoint =
      input.sourceId !== undefined
        ? sources.find((source) => source.id === input.sourceId)?.endpoint
        : undefined;
    yield* Ref.update(cooldownsRef, (current) => {
      if (current.size === 0) return current;
      const next = new Map(current);
      for (const [key, entry] of next) {
        const matchesInstance =
          input.instanceId !== undefined && entry.instanceId === input.instanceId;
        const matchesSource =
          input.sourceId !== undefined &&
          (entry.sourceId === input.sourceId ||
            entry.accountIdentity.key === `cpa-pool:${input.sourceId}` ||
            (targetEndpoint !== undefined &&
              (entry.sourceEndpoint === targetEndpoint ||
                entry.accountIdentity.key === `cpa-pool:${targetEndpoint}`)));
        const matchesAccount =
          input.accountKey !== undefined && entry.accountIdentity.key === input.accountKey;
        if (matchesInstance || matchesSource || matchesAccount) {
          next.delete(key);
        }
      }
      return next;
    });
  });

  const getCooldownStatus: QuotaRoutingService["Service"]["getCooldownStatus"] = Effect.fn(
    "QuotaRoutingService.getCooldownStatus",
  )(function* (instanceId, explicitNowMs) {
    const nowMs = explicitNowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* usageLimitSources.current;
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    const identity = provider
      ? resolveProviderAccountIdentity(provider, sources)
      : { key: `instance:${instanceId}`, kind: "single" as const };
    const cooldowns = yield* Ref.get(cooldownsRef);
    const active = new Map<string, number>();
    for (const entry of cooldowns.values()) {
      if (entry.cooldownUntilMs <= nowMs) continue;
      if (entry.instanceId !== instanceId && entry.accountIdentity.key !== identity.key) continue;
      active.set(entry.scope, Math.max(active.get(entry.scope) ?? 0, entry.cooldownUntilMs));
    }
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

  return QuotaRoutingService.of({
    selectForModel,
    selectForChain,
    isInstanceHealthyForModel,
    recordFailure,
    clearCooldown,
    getCooldownStatus,
  });
});

export const layer = Layer.effect(QuotaRoutingService, make);
