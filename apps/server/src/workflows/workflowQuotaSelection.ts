import {
  ProviderDriverKind,
  ServerProviderUsageWindow,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  antigravityUsageWindowMatchesModel,
  elapsedShare,
  hubModelIds,
  hubRoutes,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import type { AgentModel } from "./WorkflowAgents.ts";

const { id, kind, usedPercent, resetsAt, windowDurationMins, modelIds, providerIds } =
  ServerProviderUsageWindow.fields;
const Window = Schema.Struct({
  id,
  kind,
  usedPercent,
  resetsAt,
  windowDurationMins,
  modelIds,
  providerIds,
});
const ResetCredits = Schema.Struct({
  availableCount: Schema.Number,
  nextExpiresAt: Schema.optionalKey(Schema.String),
  scoped: Schema.optionalKey(Schema.Boolean),
});

const Reading = Schema.Struct({
  checkedAt: Schema.NullOr(Schema.String),
  windows: Schema.Array(Window),
  resetCredits: Schema.optionalKey(ResetCredits),
});

export const QuotaSnapshot = Schema.Array(
  Schema.Struct({
    instanceId: Schema.String,
    driver: ProviderDriverKind,
    status: Schema.Literals(["known", "unknown"]),
    ...Reading.fields,
    pool: Schema.optionalKey(
      Schema.Struct({
        incomplete: Schema.Boolean,
        domain: Schema.optionalKey(Schema.String),
        unreadModels: Schema.optionalKey(Schema.Array(Schema.String)),
        readings: Schema.Array(
          Schema.Struct({
            driver: ProviderDriverKind,
            models: Schema.optionalKey(Schema.Array(Schema.String)),
            count: Schema.Number,
            ...Reading.fields,
          }),
        ),
      }),
    ),
  }),
);

export type QuotaSnapshot = typeof QuotaSnapshot.Type;
export type QuotaReading = typeof Reading.Type;

export interface QuotaCandidate extends AgentModel {
  readonly when?: "any" | "paced" | "surplus" | undefined;
  readonly priority?: number | undefined;
}

export interface QuotaSelectionOptions {
  readonly strategy?: "codex-pace";
  readonly workload?: "heavy" | "light";
  readonly sessionThresholdPercent?: number;
  readonly aheadMarginPercent?: number;
  readonly maxAgeMs?: number;
}

type Thresholds = Required<
  Pick<QuotaSelectionOptions, "maxAgeMs" | "sessionThresholdPercent" | "aheadMarginPercent">
>;

export const QuotaUnavailableReason = Schema.Literals([
  "quota_exhausted",
  "budget_policy",
  "no_eligible",
  "mixed",
]);
type QuotaUnavailableReason = typeof QuotaUnavailableReason.Type;

export const QuotaDiagnostics = Schema.Struct({
  placement: Schema.Literals(["instance", "opaque_pool"]),
  domain: Schema.optionalKey(Schema.String),
  observation: Schema.Literals(["fresh", "incomplete", "depleted"]),
  ageMs: Schema.optionalKey(Schema.Number),
  headroomPct: Schema.optionalKey(Schema.Number),
  normalUrgency: Schema.optionalKey(Schema.Number),
  weeklySurplusPct: Schema.optionalKey(Schema.Number),
  score: Schema.optionalKey(Schema.Number),
  expiringCreditSoon: Schema.optionalKey(Schema.Boolean),
  creditExpiresAt: Schema.optionalKey(Schema.String),
  windows: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind,
        hoursUntilReset: Schema.NullOr(Schema.Number),
        burnRateRecommendationPctPerHour: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
});
type QuotaDiagnostics = typeof QuotaDiagnostics.Type;

type Pacing = {
  readonly diagnostics: Omit<QuotaDiagnostics, "placement" | "domain">;
  readonly heavy: boolean;
  readonly reset: number;
};

type Assessment = { readonly details?: string; readonly pacing?: Pacing } & (
  | {
      readonly status: "unknown" | "available" | "near-limit" | "ahead";
      readonly surplus: boolean;
    }
  | { readonly status: "exhausted"; readonly recovery: number }
);

const unknown = { status: "unknown", surplus: false } as const;
const unknownCheckedAt = "1970-01-01T00:00:00.000Z";

function assessReading(
  reading: QuotaReading,
  driver: ProviderDriverKind,
  model: string,
  now: number,
  { maxAgeMs, sessionThresholdPercent, aheadMarginPercent }: Thresholds,
  paceCodex: boolean,
): Assessment {
  const checkedAt = Date.parse(reading.checkedAt ?? "");
  if (!Number.isFinite(checkedAt) || checkedAt < now - maxAgeMs || checkedAt > now + 60_000) {
    return unknown;
  }

  const hasCodexPlan =
    driver === "codex" && reading.windows.some(({ id }) => id === "primary" || id === "secondary");
  const hasClaudePlan =
    driver === "claudeAgent" &&
    reading.windows.some(({ id }) => id === "five_hour" || id === "seven_day");
  const windows = reading.windows.filter(
    (window) =>
      windowLimitsModel(window, model) &&
      (!hasCodexPlan || window.id !== "individual") &&
      (!hasClaudePlan || window.id !== "monthly_spend") &&
      (driver !== "antigravity" || antigravityUsageWindowMatchesModel(window.id, model)) &&
      (driver !== "opencode" || !window.id.startsWith("go_") || model.startsWith("opencode-go/")) &&
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? "")),
  );
  if (windows.length === 0) return unknown;

  const credits = reading.resetCredits;
  const cards =
    credits && (credits.nextExpiresAt === undefined || Date.parse(credits.nextExpiresAt) > now)
      ? credits.availableCount
      : 0;
  const budgetCards = paceCodex || credits?.scoped ? 0 : cards;
  const details: string[] = [];
  let recovery: number | undefined;
  let nearLimit = false;
  let ahead = false;
  let longWindows = 0;
  let surplusWindows = 0;
  for (const window of windows) {
    const reset = Date.parse(window.resetsAt ?? "");
    const resetPassed = reset <= now;
    if (window.usedPercent >= 100 && !resetPassed) {
      recovery = Math.max(recovery ?? -Infinity, Number.isFinite(reset) ? reset : Infinity);
    }
    if (
      window.kind === "session" &&
      !resetPassed &&
      window.usedPercent >= sessionThresholdPercent
    ) {
      nearLimit = true;
    }
    const minutes = Math.ceil((reset - now) / 60_000);
    const time =
      minutes >= 1_440
        ? `${Math.round((minutes / 1_440) * 10) / 10}d`
        : minutes >= 60
          ? `${Math.round((minutes / 60) * 10) / 10}h`
          : `${minutes}m`;
    const remaining = Math.round(100 - window.usedPercent);
    const timing = resetPassed
      ? "reported reset passed"
      : Number.isFinite(reset)
        ? `resets in ${time}`
        : "reset time unknown";
    let detail = `${window.kind} ${remaining}% remaining (${timing})`;
    if (window.kind === "weekly" || window.kind === "monthly") {
      longWindows++;
      const duration =
        paceCodex && window.kind === "weekly"
          ? (window.windowDurationMins ?? 10_080)
          : window.windowDurationMins;
      const elapsed = resetPassed
        ? null
        : elapsedShare(
            {
              ...window,
              label: window.id,
              ...(duration === undefined ? {} : { windowDurationMins: duration }),
            },
            now,
          );
      if (elapsed !== null) {
        const pace = elapsed * 100;
        // A reset card can restore one allowance. Exhaustion still needs a manual reset.
        const budgetUsed = window.usedPercent / (1 + budgetCards);
        if (budgetUsed < pace) surplusWindows++;
        if (budgetUsed > pace + aheadMarginPercent) ahead = true;
        detail += `, ${Math.round(window.usedPercent)}% used at ${Math.round(pace)}% elapsed`;
        if (budgetCards > 0) detail += ` (${Math.round(budgetUsed)}% of budget with cards)`;
      }
    }
    if (details.length < 6) details.push(detail);
  }

  if (credits) details.push(`${cards} reset card${cards === 1 ? "" : "s"} available`);
  if (recovery !== undefined) {
    if (budgetCards > 0) details.push("A manual reset card redemption may help");
    return { status: "exhausted", recovery, details: details.join(". ") };
  }
  const pacing = paceCodex ? codexPacing(windows, now, checkedAt, credits) : undefined;
  if (pacing?.diagnostics.observation === "incomplete") {
    return { ...unknown, pacing, details: details.join(". ") };
  }
  const surplus = !nearLimit && longWindows > 0 && surplusWindows === longWindows;
  return {
    status: nearLimit ? "near-limit" : ahead ? "ahead" : "available",
    surplus,
    details: details.join(". "),
    ...(pacing === undefined ? {} : { pacing }),
  };
}

function codexPacing(
  windows: QuotaReading["windows"],
  now: number,
  checkedAt: number,
  credits: QuotaReading["resetCredits"],
): Pacing {
  const current = windows.map((window) => {
    const reset = Date.parse(window.resetsAt ?? "");
    const headroom = Math.min(100, Math.max(0, 100 - window.usedPercent));
    const passed = reset <= now;
    const hours = reset > now ? (reset - now) / 3_600_000 : null;
    const duration =
      (window.windowDurationMins ??
        (window.kind === "session" ? 300 : window.kind === "weekly" ? 10_080 : 0)) / 60;
    return { ...window, reset, passed, headroom, hours, duration };
  });
  const relevant = current.filter(({ kind }) => kind === "session" || kind === "weekly");
  const headroomPct = Math.min(...current.map(({ headroom }) => headroom));
  const normalUrgency = Math.min(
    4,
    Math.max(
      0,
      ...relevant.map(({ hours, duration, headroom }) =>
        hours !== null && duration > 0 ? headroom / Math.max(hours, 0.25) / (100 / duration) : 0,
      ),
    ),
  );
  const weekly = relevant.filter(({ kind }) => kind === "weekly");
  const short = relevant.filter(({ kind }) => kind === "session");
  const surplus =
    weekly.length > 0 && weekly.every(({ hours, duration }) => hours !== null && duration > 0)
      ? Math.min(
          ...weekly.map(
            ({ hours, duration, usedPercent }) =>
              100 * Math.min(1, Math.max(0, 1 - (hours ?? 0) / duration)) - usedPercent,
          ),
        )
      : 0;
  const expiry = Date.parse(credits?.nextExpiresAt ?? "");
  const expiringCreditSoon =
    (credits?.availableCount ?? 0) > 0 &&
    expiry > now &&
    expiry <= now + 5 * 3_600_000 &&
    headroomPct > 0 &&
    relevant.some(({ reset, passed }) => !passed && (!Number.isFinite(reset) || reset > expiry));
  const complete = current.every(({ passed }) => !passed);
  return {
    heavy:
      complete &&
      short.length > 0 &&
      weekly.length > 0 &&
      short.every(({ hours, headroom }) => hours !== null && headroom >= 20) &&
      weekly.every(({ hours, headroom }) => hours !== null && headroom >= 10),
    reset: Math.min(
      Infinity,
      ...relevant.flatMap(({ reset, hours }) => (hours === null ? [] : [reset])),
    ),
    diagnostics: {
      observation: complete ? "fresh" : "incomplete",
      ageMs: Math.max(0, now - checkedAt),
      headroomPct,
      normalUrgency,
      weeklySurplusPct: surplus,
      score:
        (0.55 * headroomPct) / 100 +
        (0.3 * normalUrgency) / 4 +
        (0.15 * Math.max(0, surplus)) / 100,
      expiringCreditSoon,
      ...(expiry > now && credits?.nextExpiresAt ? { creditExpiresAt: credits.nextExpiresAt } : {}),
      windows: relevant.slice(0, 6).map(({ kind, hours, headroom }) => ({
        kind,
        hoursUntilReset: hours,
        burnRateRecommendationPctPerHour: hours === null ? null : headroom / hours,
      })),
    },
  };
}

function assessPool(
  pool: NonNullable<QuotaSnapshot[number]["pool"]>,
  driver: ProviderDriverKind,
  model: string,
  assess: (reading: QuotaReading, driver: ProviderDriverKind) => Assessment,
  paceCodex: boolean,
  heavy: boolean,
  when: QuotaCandidate["when"],
): Assessment {
  // hubRoutes only uses the driver and advertised model list. The journal carries anonymous readings.
  const accounts = pool.readings.map((reading) => ({
    id: "reading",
    driver: reading.driver,
    models: reading.models,
    usageLimits: { checkedAt: reading.checkedAt ?? unknownCheckedAt, windows: [] },
    reading,
  }));
  const sources: ReadonlyArray<UsageLimitSourceSnapshot> = [
    {
      id: UsageLimitSourceId.make("workflow-quota"),
      kind: "cliproxy",
      label: "Workflow quota",
      checkedAt: unknownCheckedAt,
      accounts,
    },
  ];
  const routes = hubRoutes(sources, driver, model);
  const assessments = accounts.filter(routes).map(({ reading }) => assess(reading, reading.driver));
  const { full, base } = hubModelIds(model);
  if (pool.incomplete || pool.unreadModels?.some((id) => id === full || id === base)) {
    assessments.push(unknown);
  }

  if (paceCodex && heavy) {
    const readable = assessments.filter((seat) => seat.status !== "exhausted");
    if (readable.some(({ status, pacing }) => status === "unknown" || pacing === undefined)) {
      return unknown;
    }
    const depleted = assessments.filter((seat) => seat.status === "exhausted");
    const status = readable.some((seat) => seat.status === "near-limit")
      ? "near-limit"
      : readable.some((seat) => seat.status === "ahead")
        ? "ahead"
        : "available";
    const surplus = readable.every((seat) => seat.surplus);
    const heavyHeadroom = readable.every((seat) => seat.pacing?.heavy === true);
    const budgetAllows =
      (when !== "paced" || status === "available") && (when !== "surplus" || surplus);
    if (heavyHeadroom && budgetAllows && depleted.length > 0) {
      const blocker = depleted.reduce((latest, seat) =>
        seat.recovery > latest.recovery ? seat : latest,
      );
      return blocker;
    }
    const worst = readable.toSorted(
      (a, b) =>
        Number(a.pacing?.diagnostics.expiringCreditSoon === true) -
          Number(b.pacing?.diagnostics.expiringCreditSoon === true) ||
        (a.pacing?.diagnostics.score ?? 0) - (b.pacing?.diagnostics.score ?? 0),
    )[0];
    if (worst?.pacing) {
      return {
        ...worst,
        status,
        surplus,
        pacing: {
          ...worst.pacing,
          heavy: heavyHeadroom && depleted.length === 0,
        },
      };
    }
  }

  const statusOrder = ["available", "unknown", "ahead", "near-limit"] as const;
  const usable = assessments.filter((assessment) => assessment.status !== "exhausted");
  for (const status of statusOrder) {
    const best = usable.find((assessment) => assessment.status === status);
    if (best) return { ...best, surplus: usable.every((assessment) => assessment.surplus) };
  }
  return (
    assessments
      .filter((assessment) => assessment.status === "exhausted")
      .reduce<Assessment | undefined>(
        (best, current) =>
          best?.status === "exhausted" && best.recovery <= current.recovery ? best : current,
        undefined,
      ) ?? unknown
  );
}

const reasons = {
  available: "Quota is available.",
  surplus: "All applicable long windows have surplus budget.",
  unknown: "Quota is unknown or stale.",
  "near-limit": "Using fallback despite a short window nearing its limit.",
  ahead: "Using fallback despite usage running ahead of a long window.",
} as const;

type QuotaDecision<C> =
  | {
      readonly outcome: "selected";
      readonly candidate: C;
      readonly reason: string;
      readonly diagnostics?: QuotaDiagnostics;
    }
  | {
      readonly outcome: "unavailable";
      readonly reason: string;
      readonly earliestRecoveryAt: string | null;
      readonly code: QuotaUnavailableReason;
      readonly diagnostics?: QuotaDiagnostics;
    };

export function selectQuotaCandidate<C extends QuotaCandidate>(
  candidates: readonly C[],
  snapshot: QuotaSnapshot,
  now: number,
  {
    sessionThresholdPercent = 90,
    aheadMarginPercent = 15,
    maxAgeMs = 15 * 60_000,
    strategy,
    workload = "light",
  }: QuotaSelectionOptions = {},
): QuotaDecision<C> {
  const byId = new Map(snapshot.map((instance) => [instance.instanceId, instance]));
  let fallback: Extract<QuotaDecision<C>, { outcome: "selected" }> | undefined;
  let recovery = Infinity;
  let diagnostics: QuotaDiagnostics | undefined;
  const heavy = workload === "heavy";
  const ranked: Array<{
    readonly choice: Extract<QuotaDecision<C>, { outcome: "selected" }>;
    readonly pressure: number;
    readonly codex: boolean;
    readonly credit: boolean;
    readonly score: number;
    readonly reset: number;
    readonly index: number;
  }> = [];
  let missing = 0;
  let exhausted = 0;
  let incomplete = 0;
  const blockersDetails = new Set<string>();
  for (const [index, candidate] of candidates.entries()) {
    const instance = byId.get(candidate.instanceId);
    if (instance === undefined) {
      missing++;
      continue;
    }
    const paceCodex = strategy === "codex-pace" && instance.driver === "codex";
    const assess = (reading: QuotaReading, driver: ProviderDriverKind) =>
      assessReading(
        reading,
        driver,
        candidate.model,
        now,
        {
          sessionThresholdPercent,
          aheadMarginPercent,
          maxAgeMs,
        },
        paceCodex && driver === "codex",
      );
    const result: Assessment = instance.pool
      ? assessPool(
          instance.pool,
          instance.driver,
          candidate.model,
          assess,
          paceCodex,
          heavy,
          candidate.when,
        )
      : instance.status === "known"
        ? assess(instance, instance.driver)
        : unknown;
    const candidateDiagnostics: QuotaDiagnostics | undefined = paceCodex
      ? {
          placement: instance.pool ? "opaque_pool" : "instance",
          ...(instance.pool?.domain ? { domain: instance.pool.domain } : {}),
          ...(result.pacing?.diagnostics ?? {
            observation: result.status === "exhausted" ? "depleted" : "incomplete",
          }),
        }
      : undefined;
    diagnostics ??= candidateDiagnostics;
    if (result.status === "exhausted") {
      exhausted++;
      if (result.details) blockersDetails.add(result.details);
      recovery = Math.min(recovery, result.recovery);
      continue;
    }
    if (
      (paceCodex &&
        ((result.pacing?.diagnostics.headroomPct ?? 1) <= 0 ||
          (heavy && result.pacing?.heavy !== true))) ||
      (candidate.when === "surplus" && !result.surplus) ||
      (candidate.when === "paced" && result.status !== "available")
    ) {
      if (result.status === "unknown") incomplete++;
      if (result.details) blockersDetails.add(result.details);
      continue;
    }
    const reason =
      reasons[result.status === "available" && result.surplus ? "surplus" : result.status];
    const choice = {
      outcome: "selected",
      candidate,
      reason: result.details ? `${reason} ${result.details}.` : reason,
      ...(candidateDiagnostics === undefined ? {} : { diagnostics: candidateDiagnostics }),
    } as const;
    if (strategy === "codex-pace") {
      ranked.push({
        choice,
        codex: paceCodex,
        pressure:
          result.status === "near-limit" || result.status === "ahead"
            ? 2
            : paceCodex &&
                (result.status === "unknown" || result.pacing?.diagnostics.observation !== "fresh")
              ? 1
              : 0,
        credit: heavy && result.pacing?.diagnostics.expiringCreditSoon === true,
        score: result.pacing?.diagnostics.score ?? 0,
        reset: result.pacing?.reset ?? Infinity,
        index,
      });
      continue;
    }
    if (result.status !== "near-limit" && result.status !== "ahead") return choice;
    fallback ??= choice;
  }
  if (fallback !== undefined) return fallback;
  const order = (a: (typeof ranked)[number], b: (typeof ranked)[number]) =>
    (a.choice.candidate.priority ?? 0) - (b.choice.candidate.priority ?? 0) ||
    a.pressure - b.pressure ||
    a.index - b.index;
  const first = ranked.sort(order)[0];
  if (first) {
    if (!first.codex) return first.choice;
    const peers = ranked.filter(
      (entry) =>
        entry.codex &&
        (entry.choice.candidate.priority ?? 0) === (first.choice.candidate.priority ?? 0) &&
        entry.pressure === first.pressure,
    );
    return (
      peers.sort(
        (a, b) =>
          Number(b.credit) - Number(a.credit) ||
          b.score - a.score ||
          a.reset - b.reset ||
          a.index - b.index,
      )[0] ?? first
    ).choice;
  }
  const blockers = [
    ...(exhausted > 0 ? ["exhausted quota"] : []),
    ...(missing > 0 ? ["instances that are not enabled or configured"] : []),
    ...(candidates.length > exhausted + missing ? ["unmet budget conditions"] : []),
  ];
  const budget = candidates.length - exhausted - missing;
  const code =
    incomplete > 0 || (exhausted > 0 && (budget > 0 || missing > 0))
      ? "mixed"
      : exhausted > 0
        ? "quota_exhausted"
        : budget > 0
          ? "budget_policy"
          : "no_eligible";
  return {
    outcome: "unavailable",
    code,
    ...(diagnostics === undefined ? {} : { diagnostics }),
    reason:
      blockers.length === 0
        ? "No quota candidates were provided."
        : [
            `No candidate qualifies due to ${blockers.join(", ")}.`,
            ...[...blockersDetails].slice(0, 4),
          ].join(" "),
    earliestRecoveryAt: Number.isFinite(recovery)
      ? DateTime.formatIso(DateTime.makeUnsafe(recovery))
      : null,
  };
}
