import {
  resolveProviderBillingKind,
  UsageLimitSourceError,
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditOutcome,
  type ProviderConsumeResetCreditResult,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type ServerSettings,
  type UsageLimitSourceAccount,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as QuotaRoutingService from "./QuotaRoutingService.ts";
import { resolveLinkedQuotaSourceId } from "./quotaPolicy.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";
import { routineSpan } from "@t3tools/shared/observability";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const EXHAUSTED_UTILIZATION_PERCENT = 100;
const FAILURE_UTILIZATION_PERCENT = 98;
const HIGH_UTILIZATION_MIN_RESET_REMAINING_MS = 6 * HOUR_MS;
const PRE_EXPIRY_WINDOW_MS = 3 * HOUR_MS;
const NOTHING_TO_RESET_BACKOFF_MS = 30 * MINUTE_MS;
const NOTHING_TO_RESET_FLOOR_MS = 5 * MINUTE_MS;
const NOTHING_TO_RESET_USAGE_DELTA = 10;
const ALREADY_REDEEMED_BACKOFF_MS = 15 * MINUTE_MS;
const ERROR_BACKOFF_MS = [2 * MINUTE_MS, 10 * MINUTE_MS, 30 * MINUTE_MS] as const;
const MAX_AUDIT_ENTRIES = 100;

type AutoResetCreditTrigger = "manual" | "high_utilization" | "pre_expiry";

export class ResetCreditConsumeError extends Schema.TaggedError<ResetCreditConsumeError>()(
  "ResetCreditConsumeError",
  {
    instanceId: Schema.String,
    reason: Schema.Literals(["not_found", "disabled", "unsupported", "failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not_found":
        return "Provider instance not found.";
      case "disabled":
        return "This provider is disabled.";
      case "unsupported":
        return "This provider does not bank reset credits.";
      case "failed":
        return "Failed to redeem the reset credit.";
    }
  }
}

export const consumeResetCreditWithDeps = Effect.fn(
  "AutoResetCreditService.consumeResetCreditWithDeps",
)(function* (
  deps: {
    readonly usageLimitSources: UsageLimitSources.UsageLimitSources["Service"];
    readonly providerInstances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  },
  input: ProviderConsumeResetCreditInput,
): Effect.fn.Return<
  ProviderConsumeResetCreditResult,
  ResetCreditConsumeError | UsageLimitSourceError
> {
  if ("sourceId" in input) {
    return yield* deps.usageLimitSources.consumeResetCredit(input);
  }
  const instance = yield* deps.providerInstances.getInstance(input.instanceId);
  if (instance === undefined) {
    return yield* new ResetCreditConsumeError({
      instanceId: input.instanceId,
      reason: "not_found",
    });
  }
  if (!instance.enabled) {
    return yield* new ResetCreditConsumeError({
      instanceId: input.instanceId,
      reason: "disabled",
    });
  }
  if (instance.consumeResetCredit === undefined) {
    return yield* new ResetCreditConsumeError({
      instanceId: input.instanceId,
      reason: "unsupported",
    });
  }
  // Drivers already serialize on ResetCreditCoordinator internally; do not wrap them in it here.
  const outcome = yield* instance.consumeResetCredit(input.creditId).pipe(
    Effect.mapError(
      (cause) =>
        new ResetCreditConsumeError({
          instanceId: input.instanceId,
          reason: "failed",
          cause,
        }),
    ),
  );
  return { outcome };
});

interface AutoResetCreditAuditEntry {
  readonly timestamp: string;
  readonly accountKey: string;
  readonly targetKind: "instance" | "source";
  readonly targetId: string;
  readonly trigger: AutoResetCreditTrigger;
  readonly outcome: ProviderConsumeResetCreditOutcome | "failed";
  readonly backoffUntil: string | null;
}

export interface AutoResetCreditBackoffEntry {
  readonly kind: "nothingToReset" | "exhaustedOrMissing" | "error";
  readonly recordedAtMs: number;
  readonly backoffUntilMs: number;
  readonly floorUntilMs: number;
  readonly observedMaxUsedPercent: number;
  readonly creditSignature: string;
  readonly consecutiveFailures: number;
}

interface AutoResetCreditCandidate {
  readonly targetKind: "instance" | "source";
  readonly targetId: string;
  readonly driver: ProviderDriverKind;
  readonly dedupeKey: string;
  readonly auditAccountKey: string;
  readonly limits: ServerProviderUsageLimits;
  readonly consumeInput: ProviderConsumeResetCreditInput;
  readonly sourceId?: UsageLimitSourceId | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
}

export interface AutoResetEvaluationMatch {
  readonly trigger: "high_utilization" | "pre_expiry";
  readonly creditId?: string | undefined;
  readonly creditKey: string;
  readonly creditSignature: string;
  readonly maxUsedPercent: number;
}

interface TryRedeemForFailureResult {
  readonly redeemed: boolean;
  readonly outcome?: ProviderConsumeResetCreditOutcome | undefined;
  readonly quotaCleared: boolean;
}

function hashAccountPart(value: string): string {
  return (Hash.string(value) >>> 0).toString(16).padStart(8, "0");
}

function candidateIdentity(input: {
  readonly driver: ProviderDriverKind;
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly credentialFingerprint?: string | undefined;
  readonly homePath?: string | undefined;
  readonly fallbackId: string;
}): { readonly dedupeKey: string; readonly auditAccountKey: string } {
  const email = input.email?.trim().toLowerCase();
  if (email) {
    const raw = `${input.driver}:email:${email}:${input.workspaceId ?? ""}`;
    return { dedupeKey: raw, auditAccountKey: `${input.driver}:acct:${hashAccountPart(raw)}` };
  }
  const fp = input.credentialFingerprint?.trim();
  if (fp) {
    const raw = `${input.driver}:fp:${fp}`;
    return { dedupeKey: raw, auditAccountKey: `${input.driver}:fp:${hashAccountPart(raw)}` };
  }
  if (input.homePath) {
    const raw = `${input.driver}:home:${input.homePath}`;
    return { dedupeKey: raw, auditAccountKey: `${input.driver}:home:${hashAccountPart(raw)}` };
  }
  return { dedupeKey: input.fallbackId, auditAccountKey: input.fallbackId };
}

function eligibleWindows(
  limits: ServerProviderUsageLimits,
  driver: ProviderDriverKind,
): ReadonlyArray<ServerProviderUsageWindow> {
  const hasCodexPlan =
    driver === "codex" && limits.windows.some(({ id }) => id === "primary" || id === "secondary");
  const hasClaudePlan =
    driver === "claudeAgent" &&
    limits.windows.some(({ id }) => id === "five_hour" || id === "seven_day");
  return limits.windows.filter(
    (window) =>
      (!hasCodexPlan || window.id !== "individual") &&
      (!hasClaudePlan || window.id !== "monthly_spend"),
  );
}

function isWindowTriggerAEligible(
  window: ServerProviderUsageWindow,
  nowMs: number,
  minUsedPercent: number,
): boolean {
  if (window.usedPercent < minUsedPercent || window.resetsAt === undefined) return false;
  const resetMs = Date.parse(window.resetsAt);
  return Number.isFinite(resetMs) && resetMs >= nowMs + HIGH_UTILIZATION_MIN_RESET_REMAINING_MS;
}

function isWindowTriggerBEligible(
  window: ServerProviderUsageWindow,
  expiresAtMs: number,
  nowMs: number,
): boolean {
  if (
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= nowMs ||
    expiresAtMs > nowMs + PRE_EXPIRY_WINDOW_MS
  ) {
    return false;
  }
  if (window.usedPercent <= 0 || window.resetsAt === undefined) return false;
  const resetMs = Date.parse(window.resetsAt);
  return Number.isFinite(resetMs) && resetMs > expiresAtMs;
}

export function evaluateAutoResetCandidate(input: {
  readonly limits: ServerProviderUsageLimits | undefined;
  readonly driver: ProviderDriverKind;
  readonly nowMs: number;
  readonly minCheckedAtMs?: number | undefined;
  readonly allowPreExpiry?: boolean | undefined;
  readonly minUsedPercent?: number | undefined;
}): AutoResetEvaluationMatch | null {
  const { limits, driver, nowMs } = input;
  if (!limits || limits.unavailable !== undefined) return null;
  const checkedAtMs = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checkedAtMs)) return null;
  if (input.minCheckedAtMs !== undefined && checkedAtMs < input.minCheckedAtMs) return null;
  const credits = limits.resetCredits;
  if (!credits) return null;

  const baseWindows = eligibleWindows(limits, driver);
  if (baseWindows.length === 0) return null;
  const allowPreExpiry = input.allowPreExpiry ?? true;
  const minUsedPercent = input.minUsedPercent ?? EXHAUSTED_UTILIZATION_PERCENT;
  const creditSignature = `${credits.nextCreditId ?? ""}:${credits.availableCount}`;

  if (credits.options !== undefined && credits.options.length > 0) {
    let preExpiryMatch: AutoResetEvaluationMatch | null = null;
    for (const option of credits.options) {
      if (option.availableCount <= 0) continue;
      if (option.windowIds === undefined || option.windowIds.length === 0) continue;
      const expiryMs = option.expiresAt === undefined ? Number.NaN : Date.parse(option.expiresAt);
      if (option.expiresAt !== undefined && (!Number.isFinite(expiryMs) || expiryMs <= nowMs)) {
        continue;
      }
      const covered = baseWindows.filter((window) =>
        QuotaRoutingService.resetCreditOptionCoversWindow(option, window),
      );
      if (covered.length === 0) continue;
      const maxUsed = Math.max(...covered.map((w) => w.usedPercent));
      if (covered.some((window) => isWindowTriggerAEligible(window, nowMs, minUsedPercent))) {
        return {
          trigger: "high_utilization",
          creditId: option.creditId,
          creditKey: option.creditId,
          creditSignature: `${option.creditId}:${option.availableCount}`,
          maxUsedPercent: maxUsed,
        };
      }
      if (
        allowPreExpiry &&
        preExpiryMatch === null &&
        covered.some((window) => isWindowTriggerBEligible(window, expiryMs, nowMs))
      ) {
        preExpiryMatch = {
          trigger: "pre_expiry",
          creditId: option.creditId,
          creditKey: option.creditId,
          creditSignature: `${option.creditId}:${option.availableCount}`,
          maxUsedPercent: maxUsed,
        };
      }
    }
    return preExpiryMatch;
  }

  if (credits.availableCount <= 0) return null;
  const expiryMs =
    credits.nextExpiresAt === undefined ? Number.NaN : Date.parse(credits.nextExpiresAt);
  if (credits.nextExpiresAt !== undefined && (!Number.isFinite(expiryMs) || expiryMs <= nowMs)) {
    return null;
  }
  const maxUsed = Math.max(...baseWindows.map((w) => w.usedPercent));
  const creditId = credits.nextCreditId;
  const creditKey = creditId ?? "default";
  if (baseWindows.some((window) => isWindowTriggerAEligible(window, nowMs, minUsedPercent))) {
    return {
      trigger: "high_utilization",
      ...(creditId === undefined ? {} : { creditId }),
      creditKey,
      creditSignature,
      maxUsedPercent: maxUsed,
    };
  }
  if (
    allowPreExpiry &&
    baseWindows.some((window) => isWindowTriggerBEligible(window, expiryMs, nowMs))
  ) {
    return {
      trigger: "pre_expiry",
      ...(creditId === undefined ? {} : { creditId }),
      creditKey,
      creditSignature,
      maxUsedPercent: maxUsed,
    };
  }
  return null;
}

export function isAutoResetBackoffActive(
  entry: AutoResetCreditBackoffEntry | undefined,
  match: AutoResetEvaluationMatch,
  checkedAtMs: number,
  nowMs: number,
): boolean {
  if (!entry) return false;
  if (nowMs >= entry.backoffUntilMs) return false;
  if (entry.kind === "nothingToReset") {
    if (nowMs < entry.floorUntilMs) return true;
    return (
      match.maxUsedPercent < 100 &&
      match.maxUsedPercent < entry.observedMaxUsedPercent + NOTHING_TO_RESET_USAGE_DELTA
    );
  }
  if (entry.kind === "exhaustedOrMissing") {
    return !(checkedAtMs > entry.recordedAtMs && match.creditSignature !== entry.creditSignature);
  }
  return true;
}

function nextCreditWakeMs(
  candidates: ReadonlyArray<AutoResetCreditCandidate>,
  backoffs: ReadonlyMap<string, AutoResetCreditBackoffEntry>,
  nowMs: number,
): number | null {
  let earliest = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const credits = candidate.limits.resetCredits;
    if (!credits) continue;
    const expiries =
      credits.options && credits.options.length > 0
        ? credits.options
            .filter(
              (option) =>
                option.availableCount > 0 &&
                option.windowIds !== undefined &&
                option.windowIds.length > 0 &&
                option.expiresAt !== undefined,
            )
            .map((option) => Date.parse(option.expiresAt!))
        : credits.availableCount > 0 && credits.nextExpiresAt !== undefined
          ? [Date.parse(credits.nextExpiresAt)]
          : [];
    for (const expiryMs of expiries) {
      if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) continue;
      const wakeAt = expiryMs - PRE_EXPIRY_WINDOW_MS;
      if (wakeAt > nowMs) earliest = Math.min(earliest, wakeAt);
    }
  }
  for (const entry of backoffs.values()) {
    if (entry.backoffUntilMs > nowMs) {
      earliest = Math.min(earliest, entry.backoffUntilMs);
    }
  }
  return Number.isFinite(earliest) ? earliest : null;
}

function collectAutoResetCandidates(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly settings: Pick<ServerSettings, "providerInstances" | "usageLimitSources">;
}): ReadonlyArray<AutoResetCreditCandidate> {
  const byDedupeKey = new Map<string, AutoResetCreditCandidate>();
  const register = (candidate: AutoResetCreditCandidate) => {
    const existing = byDedupeKey.get(candidate.dedupeKey);
    if (!existing) {
      byDedupeKey.set(candidate.dedupeKey, candidate);
      return;
    }
    // Prefer CPA hub redemption over native when both represent the same Codex account so the hub cooldown clears too.
    if (existing.targetKind === "instance" && candidate.targetKind === "source") {
      byDedupeKey.set(candidate.dedupeKey, candidate);
    }
  };

  for (const source of input.sources) {
    if (
      source.kind !== "cliproxy" ||
      source.paused ||
      source.pending ||
      source.error !== undefined
    ) {
      continue;
    }
    const sourceConfig = Object.hasOwn(input.settings.usageLimitSources, source.id)
      ? input.settings.usageLimitSources[source.id]
      : undefined;
    if (sourceConfig?.enabled !== true || sourceConfig.autoRedeemResetCredits !== true) continue;
    for (const account of source.accounts as ReadonlyArray<UsageLimitSourceAccount>) {
      if (account.driver !== "codex") continue;
      const fallbackCreditId =
        account.usageLimits.resetCredits?.nextCreditId ??
        account.usageLimits.resetCredits?.options?.find((option) => option.availableCount > 0)
          ?.creditId;
      if (!fallbackCreditId) continue;
      const identity = candidateIdentity({
        driver: account.driver,
        email: account.email,
        workspaceId: account.workspaceId,
        credentialFingerprint: account.usageLimits.credentialFingerprint,
        fallbackId: `source:${source.id}:${account.id}`,
      });
      register({
        targetKind: "source",
        targetId: `${source.id}:${account.id}`,
        driver: account.driver,
        dedupeKey: identity.dedupeKey,
        auditAccountKey: identity.auditAccountKey,
        limits: account.usageLimits,
        sourceId: source.id,
        consumeInput: {
          sourceId: source.id,
          accountId: account.id,
          creditId: fallbackCreditId,
        },
      });
    }
  }

  for (const provider of input.providers) {
    if (!provider.enabled || !provider.installed || provider.auth.status === "unauthenticated") {
      continue;
    }
    if (provider.quotaMode === "off" || provider.quotaMode === "local_estimate") continue;
    if (provider.driver !== "codex" && provider.driver !== "claudeAgent") continue;
    const config = Object.hasOwn(input.settings.providerInstances, provider.instanceId)
      ? input.settings.providerInstances[provider.instanceId]
      : undefined;
    if (config?.autoRedeemResetCredits !== true) continue;
    if (resolveProviderBillingKind(config, provider.driver) === "balance_relay") continue;
    if (provider.quotaMode === "linked_source") continue;
    if (!provider.usageLimits?.resetCredits) continue;
    const identity = candidateIdentity({
      driver: provider.driver,
      email: provider.auth.email,
      workspaceId: provider.auth.workspaceId,
      credentialFingerprint: provider.usageLimits.credentialFingerprint,
      homePath: provider.runtimePaths?.shadowHomePath ?? provider.runtimePaths?.homePath,
      fallbackId: `instance:${provider.instanceId}`,
    });
    register({
      targetKind: "instance",
      targetId: provider.instanceId,
      driver: provider.driver,
      dedupeKey: identity.dedupeKey,
      auditAccountKey: identity.auditAccountKey,
      limits: provider.usageLimits,
      instanceId: provider.instanceId,
      consumeInput: { instanceId: provider.instanceId },
    });
  }

  return [...byDedupeKey.values()];
}

export class AutoResetCreditService extends Context.Service<
  AutoResetCreditService,
  {
    readonly consumeResetCredit: (
      input: ProviderConsumeResetCreditInput,
      options?: { readonly trigger?: AutoResetCreditTrigger | undefined },
    ) => Effect.Effect<
      ProviderConsumeResetCreditResult,
      ResetCreditConsumeError | UsageLimitSourceError
    >;
    readonly evaluateAll: () => Effect.Effect<number>;
    readonly tryRedeemForFailure: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly failedAtMs: number;
    }) => Effect.Effect<TryRedeemForFailureResult>;
    readonly recentAuditEntries: Effect.Effect<ReadonlyArray<AutoResetCreditAuditEntry>>;
    readonly nextWakeAtMs: (nowMs: number) => Effect.Effect<number | null>;
  }
>()("t3/usage/AutoResetCreditService") {}

const make = Effect.gen(function* () {
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const quotaRouting = yield* QuotaRoutingService.QuotaRoutingService;

  const backoffsRef = yield* Ref.make<ReadonlyMap<string, AutoResetCreditBackoffEntry>>(new Map());
  const auditRef = yield* Ref.make<ReadonlyArray<AutoResetCreditAuditEntry>>([]);
  const locksRef = yield* Ref.make<ReadonlyMap<string, Semaphore.Semaphore>>(new Map());

  const lockFor = Effect.fnUntraced(function* (dedupeKey: string) {
    const existing = (yield* Ref.get(locksRef)).get(dedupeKey);
    if (existing) return existing;
    const candidate = yield* Semaphore.make(1);
    return yield* Ref.modify(locksRef, (locks) => {
      const current = locks.get(dedupeKey);
      if (current) return [current, locks] as const;
      const next = new Map(locks);
      next.set(dedupeKey, candidate);
      return [candidate, next] as const;
    });
  });

  const appendAudit = Effect.fnUntraced(function* (entry: AutoResetCreditAuditEntry) {
    yield* Ref.update(auditRef, (entries) => {
      const next = [...entries, entry];
      return next.length > MAX_AUDIT_ENTRIES ? next.slice(next.length - MAX_AUDIT_ENTRIES) : next;
    });
    yield* Effect.logInfo("auto-reset-credit.audit", {
      accountKey: entry.accountKey,
      targetKind: entry.targetKind,
      targetId: entry.targetId,
      trigger: entry.trigger,
      outcome: entry.outcome,
      backoffUntil: entry.backoffUntil,
    });
  });

  const consumeResetCredit: AutoResetCreditService["Service"]["consumeResetCredit"] = Effect.fn(
    "AutoResetCreditService.consumeResetCredit",
  )(function* (input, options) {
    const trigger = options?.trigger ?? "manual";
    const result = yield* consumeResetCreditWithDeps(
      { usageLimitSources, providerInstances },
      input,
    );
    if ("sourceId" in input) {
      if (result.outcome === "reset" && result.warning === undefined) {
        yield* quotaRouting.clearCooldown({ sourceId: input.sourceId });
      }
      if (trigger === "manual") {
        yield* appendAudit({
          timestamp: DateTime.formatIso(yield* DateTime.now),
          accountKey: `source:${input.sourceId}`,
          targetKind: "source",
          targetId: `${input.sourceId}:${input.accountId}`,
          trigger,
          outcome: result.outcome,
          backoffUntil: null,
        });
      }
      return result;
    }

    if (result.outcome === "reset") {
      yield* quotaRouting.clearCooldown({ instanceId: input.instanceId });
    }
    if (trigger === "manual") {
      yield* appendAudit({
        timestamp: DateTime.formatIso(yield* DateTime.now),
        accountKey: `instance:${input.instanceId}`,
        targetKind: "instance",
        targetId: input.instanceId,
        trigger,
        outcome: result.outcome,
        backoffUntil: null,
      });
    }
    return result;
  });

  const redeemCandidate = Effect.fn("AutoResetCreditService.redeemCandidate")(function* (
    candidate: AutoResetCreditCandidate,
    match: AutoResetEvaluationMatch,
    nowMs: number,
  ): Effect.fn.Return<TryRedeemForFailureResult> {
    const lock = yield* lockFor(candidate.dedupeKey);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const liveSettings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const stillOptedIn =
          candidate.targetKind === "source"
            ? candidate.sourceId !== undefined &&
              Object.hasOwn(liveSettings.usageLimitSources, candidate.sourceId) &&
              liveSettings.usageLimitSources[candidate.sourceId]?.enabled === true &&
              liveSettings.usageLimitSources[candidate.sourceId]?.autoRedeemResetCredits === true
            : candidate.instanceId !== undefined &&
              Object.hasOwn(liveSettings.providerInstances, candidate.instanceId) &&
              liveSettings.providerInstances[candidate.instanceId]?.autoRedeemResetCredits ===
                true &&
              resolveProviderBillingKind(
                liveSettings.providerInstances[candidate.instanceId],
                candidate.driver,
              ) !== "balance_relay";
        if (!stillOptedIn) {
          return { redeemed: false, quotaCleared: false };
        }
        const backoffKey = `${candidate.dedupeKey}\0${match.creditKey}`;
        const checkedAtMs = Date.parse(candidate.limits.checkedAt);
        const existingBackoff = (yield* Ref.get(backoffsRef)).get(backoffKey);
        if (isAutoResetBackoffActive(existingBackoff, match, checkedAtMs, nowMs)) {
          return { redeemed: false, quotaCleared: false };
        }
        const consumeInput: ProviderConsumeResetCreditInput =
          candidate.targetKind === "source" && "sourceId" in candidate.consumeInput
            ? {
                ...candidate.consumeInput,
                ...(match.creditId === undefined ? {} : { creditId: match.creditId }),
              }
            : {
                instanceId: candidate.instanceId!,
                ...(match.creditId === undefined ? {} : { creditId: match.creditId }),
              };
        const result = yield* consumeResetCredit(consumeInput, { trigger: match.trigger }).pipe(
          Effect.result,
        );
        const timestamp = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
        if (result._tag === "Success") {
          const { outcome, warning } = result.success;
          if (outcome === "reset") {
            yield* Ref.update(backoffsRef, (current) => {
              const next = new Map(current);
              next.delete(backoffKey);
              return next;
            });
            yield* appendAudit({
              timestamp,
              accountKey: candidate.auditAccountKey,
              targetKind: candidate.targetKind,
              targetId: candidate.targetId,
              trigger: match.trigger,
              outcome,
              backoffUntil: null,
            });
            return {
              redeemed: true,
              outcome,
              quotaCleared: warning === undefined,
            };
          }
          const backoffUntilMs =
            outcome === "nothingToReset"
              ? nowMs + NOTHING_TO_RESET_BACKOFF_MS
              : nowMs + ALREADY_REDEEMED_BACKOFF_MS;
          yield* Ref.update(backoffsRef, (current) => {
            const next = new Map(current);
            next.set(backoffKey, {
              kind: outcome === "nothingToReset" ? "nothingToReset" : "exhaustedOrMissing",
              recordedAtMs: nowMs,
              backoffUntilMs,
              floorUntilMs:
                outcome === "nothingToReset" ? nowMs + NOTHING_TO_RESET_FLOOR_MS : backoffUntilMs,
              observedMaxUsedPercent: match.maxUsedPercent,
              creditSignature: match.creditSignature,
              consecutiveFailures: 0,
            });
            return next;
          });
          yield* appendAudit({
            timestamp,
            accountKey: candidate.auditAccountKey,
            targetKind: candidate.targetKind,
            targetId: candidate.targetId,
            trigger: match.trigger,
            outcome,
            backoffUntil: DateTime.formatIso(DateTime.makeUnsafe(backoffUntilMs)),
          });
          return { redeemed: false, outcome, quotaCleared: false };
        }

        const consecutiveFailures = (existingBackoff?.consecutiveFailures ?? 0) + 1;
        const backoffMs =
          ERROR_BACKOFF_MS[Math.min(consecutiveFailures - 1, ERROR_BACKOFF_MS.length - 1)]!;
        const backoffUntilMs = nowMs + backoffMs;
        yield* Ref.update(backoffsRef, (current) => {
          const next = new Map(current);
          next.set(backoffKey, {
            kind: "error",
            recordedAtMs: nowMs,
            backoffUntilMs,
            floorUntilMs: backoffUntilMs,
            observedMaxUsedPercent: match.maxUsedPercent,
            creditSignature: match.creditSignature,
            consecutiveFailures,
          });
          return next;
        });
        yield* appendAudit({
          timestamp,
          accountKey: candidate.auditAccountKey,
          targetKind: candidate.targetKind,
          targetId: candidate.targetId,
          trigger: match.trigger,
          outcome: "failed",
          backoffUntil: DateTime.formatIso(DateTime.makeUnsafe(backoffUntilMs)),
        });
        return { redeemed: false, quotaCleared: false };
      }),
    );
  });

  const evaluateAll: AutoResetCreditService["Service"]["evaluateAll"] = Effect.fn(
    "AutoResetCreditService.evaluateAll",
  )(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* usageLimitSources.current;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const candidates = collectAutoResetCandidates({ providers, sources, settings });
    let redeemedCount = 0;
    for (const candidate of candidates) {
      const match = evaluateAutoResetCandidate({
        limits: candidate.limits,
        driver: candidate.driver,
        nowMs,
      });
      if (!match) continue;
      const result = yield* redeemCandidate(candidate, match, nowMs);
      if (result.redeemed) redeemedCount += 1;
    }
    yield* Effect.annotateCurrentSpan({
      candidateCount: candidates.length,
      redeemedCount,
    });
    return redeemedCount;
  });

  const tryRedeemForFailure: AutoResetCreditService["Service"]["tryRedeemForFailure"] = Effect.fn(
    "AutoResetCreditService.tryRedeemForFailure",
  )(function* (input) {
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const beforeProviders = yield* providerRegistry.getProviders;
    const failedProvider = beforeProviders.find((p) => p.instanceId === input.instanceId);
    if (!failedProvider) return { redeemed: false, quotaCleared: false };
    const linkedSourceId =
      failedProvider.linkedUsageSourceId ??
      (failedProvider.auth.endpoint !== undefined
        ? resolveLinkedQuotaSourceId(
            settings,
            failedProvider.driver,
            failedProvider.auth.endpoint,
            input.instanceId,
            failedProvider.auth,
          )
        : undefined);
    const instanceConfig = Object.hasOwn(settings.providerInstances, input.instanceId)
      ? settings.providerInstances[input.instanceId]
      : undefined;
    if (resolveProviderBillingKind(instanceConfig, failedProvider.driver) === "balance_relay") {
      return { redeemed: false, quotaCleared: false };
    }
    const instanceOptedIn = instanceConfig?.autoRedeemResetCredits === true;
    const sourceOptedIn =
      linkedSourceId !== undefined &&
      Object.hasOwn(settings.usageLimitSources, linkedSourceId) &&
      settings.usageLimitSources[linkedSourceId]?.autoRedeemResetCredits === true;
    if (!instanceOptedIn && !sourceOptedIn) {
      return { redeemed: false, quotaCleared: false };
    }

    // Refresh first so transient RPM 429s at low window usage cannot trigger a reset card.
    if (linkedSourceId !== undefined) {
      yield* usageLimitSources
        .refreshSource(linkedSourceId)
        .pipe(Effect.timeout("8 seconds"), Effect.ignore);
    } else {
      yield* providerRegistry
        .refreshUsageLimits(input.instanceId)
        .pipe(Effect.timeout("8 seconds"), Effect.ignore);
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const latestSettings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* usageLimitSources.current;
    const candidates = collectAutoResetCandidates({
      providers,
      sources,
      settings: latestSettings,
    }).filter(
      (candidate) =>
        candidate.instanceId === input.instanceId ||
        (linkedSourceId !== undefined && candidate.sourceId === linkedSourceId),
    );
    for (const candidate of candidates) {
      const match = evaluateAutoResetCandidate({
        limits: candidate.limits,
        driver: candidate.driver,
        nowMs,
        minCheckedAtMs: input.failedAtMs,
        minUsedPercent: FAILURE_UTILIZATION_PERCENT,
      });
      if (!match) continue;
      const result = yield* redeemCandidate(candidate, match, nowMs);
      if (result.redeemed || result.outcome !== undefined) return result;
    }
    return { redeemed: false, quotaCleared: false };
  });

  const recentAuditEntries: AutoResetCreditService["Service"]["recentAuditEntries"] =
    Ref.get(auditRef);

  const nextWakeAtMs: AutoResetCreditService["Service"]["nextWakeAtMs"] = Effect.fn(
    "AutoResetCreditService.nextWakeAtMs",
  )(function* (nowMs) {
    const providers = yield* providerRegistry.getProviders;
    const sources = yield* usageLimitSources.current;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
    const backoffs = yield* Ref.get(backoffsRef);
    const candidates = collectAutoResetCandidates({ providers, sources, settings });
    return nextCreditWakeMs(candidates, backoffs, nowMs);
  });

  return AutoResetCreditService.of({
    consumeResetCredit,
    evaluateAll,
    tryRedeemForFailure,
    recentAuditEntries,
    nextWakeAtMs,
  });
});

export const layer = Layer.effect(AutoResetCreditService, make);

export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const autoResetCreditsOption = yield* Effect.serviceOption(AutoResetCreditService);
    if (Option.isNone(autoResetCreditsOption)) return;
    const autoResetCredits = autoResetCreditsOption.value;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
    const serverSettings = yield* ServerSettingsService.ServerSettingsService;
    const scheduler = yield* Scheduler.Scheduler;
    const due = DueHint.make();
    yield* forkParked(Stream.runForEach(providerRegistry.streamChanges, () => due.invalidate));
    yield* forkParked(Stream.runForEach(usageLimitSources.streamChanges, () => due.invalidate));
    yield* forkParked(Stream.runForEach(serverSettings.streamChanges, () => due.invalidate));

    const sweep = Effect.fn("AutoResetCreditService.sweep", { attributes: routineSpan })(
      function* () {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (yield* due.isIdle(nowMs)) return;
        const readVersion = yield* due.version;
        const redeemedCount = yield* autoResetCredits.evaluateAll();
        if (redeemedCount > 0) return;
        const wakeAt = yield* autoResetCredits.nextWakeAtMs(nowMs);
        yield* due.record(readVersion, wakeAt ?? Number.POSITIVE_INFINITY, nowMs);
      },
    );

    yield* scheduler.register("auto-reset-credits", sweep());
  }),
);
