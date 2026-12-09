import type { ModelOrchestrationTaskRole } from "@t3tools/contracts";

export const HOUR_MS = 3_600_000;
export const SESSION_HOURS = 5;
const WEEKLY_HOURS = 7 * 24;
const EWMA_ALPHA = 0.25;

const EFFORTS = {
  codex: ["low", "medium", "high", "xhigh"],
  antigravity: ["low", "medium", "high", "max"],
} as const;

export type PacingDriver = keyof typeof EFFORTS;
export type PacingEffort = (typeof EFFORTS)[PacingDriver][number];
export type PacingOutcome = "success" | "failed" | "retry";
export const isPacingDriver = (driver: string): driver is PacingDriver =>
  driver === "codex" || driver === "antigravity";

export function isPacingEffort(driver: PacingDriver, effort: unknown): effort is PacingEffort {
  return EFFORTS[driver].some((value) => value === effort);
}

const floors = {
  design: "high",
  review: "high",
  implementation: "medium",
  test: "medium",
  research: "low",
  general: "low",
} as const satisfies Record<ModelOrchestrationTaskRole, PacingEffort>;

const PRIOR_SESSION_BURN = [0.8, 1.6, 3, 5.2] as const;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export interface PacingWindow {
  readonly usedPercent: number;
  readonly hoursUntilReset: number;
  readonly durationHours?: number;
}

export interface PacingObservation {
  readonly effort: PacingEffort;
  readonly outcome: PacingOutcome;
  readonly role?: ModelOrchestrationTaskRole | undefined;
  readonly sessionQuotaDeltaPct: number | null;
  readonly weeklyQuotaDeltaPct: number | null;
  readonly observedAt: number;
}

export function antigravityCapacityPrior(plan: string | undefined): number {
  // Ultra grants additional capacity, but Google does not publish a fixed multiplier.
  return /\bultra\b/i.test(plan ?? "") ? 1.5 : 1;
}

export function paceQuotaEffort(input: {
  readonly driver: PacingDriver;
  readonly role: ModelOrchestrationTaskRole;
  readonly supportedEfforts: ReadonlyArray<string>;
  readonly session: PacingWindow;
  readonly weekly?: PacingWindow | undefined;
  readonly turnRatePerHour: number;
  readonly observations: ReadonlyArray<PacingObservation>;
  readonly capacityMultiplier?: number | undefined;
}): PacingEffort | undefined {
  const efforts: ReadonlyArray<PacingEffort> = EFFORTS[input.driver];
  const levels = efforts.filter((effort) => input.supportedEfforts.includes(effort));
  if (levels.length === 0) return undefined;

  const recent = input.observations.toSorted((a, b) => b.observedAt - a.observedAt);
  const chronological = recent.toReversed();
  const floor = floors[input.role];
  const floorAttempts = recent
    .filter(({ effort, role }) => effort === floor && (role === undefined || role === input.role))
    .slice(0, 10);
  const failures = floorAttempts.filter(({ outcome }) => outcome !== "success").length;
  const raised = floorAttempts.length >= 3 && failures / floorAttempts.length > 0.25;
  const floorIndex = efforts.indexOf(floor) + Number(raised);
  const candidates = levels.filter((effort) => efforts.indexOf(effort) >= floorIndex);
  const minimum = candidates[0];

  const headroom5hPct = clamp(100 - input.session.usedPercent, 0, 100);
  const sessionDuration = input.session.durationHours ?? SESSION_HOURS;
  const hoursUntilReset5h = clamp(input.session.hoursUntilReset, 0, sessionDuration);
  const expectedTurns = Math.max(2, clamp(input.turnRatePerHour, 3, 40) * hoursUntilReset5h);
  const weekly = input.weekly;
  const weeklyDuration = weekly?.durationHours ?? WEEKLY_HOURS;
  const weeklyHeadroomPct = weekly ? clamp(100 - weekly.usedPercent, 0, 100) : 100;
  const weeklySurplusPct = weekly
    ? 100 * clamp(1 - weekly.hoursUntilReset / weeklyDuration, 0, 1) - weekly.usedPercent
    : 0;
  const sustainableWeeklyPct = weekly
    ? weeklyHeadroomPct * (hoursUntilReset5h / Math.max(hoursUntilReset5h, weekly.hoursUntilReset))
    : 100;
  const paceFactor = weeklySurplusPct < 0 ? clamp(1 + weeklySurplusPct / 25, 0.25, 1) : 1;
  const weeklyBudget = weekly
    ? Math.min(weeklyHeadroomPct, sustainableWeeklyPct * paceFactor + Math.max(0, weeklySurplusPct))
    : 100;

  for (const effort of candidates.toReversed()) {
    const rank = efforts.indexOf(effort);
    let sessionBurn = PRIOR_SESSION_BURN[rank]! / (input.capacityMultiplier ?? 1);
    let weeklyBurn: number | undefined;
    for (const observation of chronological) {
      if (observation.effort !== effort) continue;
      const { sessionQuotaDeltaPct, weeklyQuotaDeltaPct } = observation;
      if (sessionQuotaDeltaPct !== null && sessionQuotaDeltaPct > 0) {
        sessionBurn += EWMA_ALPHA * (sessionQuotaDeltaPct - sessionBurn);
      }
      if (weeklyQuotaDeltaPct !== null && weeklyQuotaDeltaPct > 0) {
        weeklyBurn ??= sessionBurn * (sessionDuration / weeklyDuration);
        weeklyBurn += EWMA_ALPHA * (weeklyQuotaDeltaPct - weeklyBurn);
      }
    }
    const weeklySessionBudget = weekly
      ? (weeklyBudget * sessionBurn) /
        (weeklyBurn ?? (sessionBurn * sessionDuration) / weeklyDuration)
      : Infinity;
    const allowableSessionBudgetPct = Math.min(headroom5hPct, weeklySessionBudget);
    if (expectedTurns * sessionBurn <= allowableSessionBudgetPct) return effort;
  }
  if (headroom5hPct <= 0 || weeklyHeadroomPct <= 0) return undefined;
  return minimum;
}
