import { describe, expect, it } from "vite-plus/test";
import { antigravityCapacityPrior, paceQuotaEffort } from "./quotaEffortPacingMath.ts";

const codex = {
  driver: "codex",
  role: "general",
  supportedEfforts: ["low", "medium", "high", "xhigh"],
  session: { usedPercent: 25, hoursUntilReset: 0.25 },
  turnRatePerHour: 6,
  observations: [],
} satisfies Parameters<typeof paceQuotaEffort>[0];

describe("paceQuotaEffort", () => {
  it("spends expiring 5h headroom with weekly surplus and limits effort when running ahead", () => {
    expect(paceQuotaEffort({ ...codex, weekly: { usedPercent: 40, hoursUntilReset: 24 } })).toBe(
      "xhigh",
    );
    expect(paceQuotaEffort({ ...codex, weekly: { usedPercent: 40, hoursUntilReset: 140 } })).toBe(
      "low",
    );
    expect(
      paceQuotaEffort({
        ...codex,
        session: { usedPercent: 15, hoursUntilReset: 1 },
        weekly: { usedPercent: 5, hoursUntilReset: 162 },
      }),
    ).toBe("high");
  });

  it("paces down as projected turns increase and preserves the role floor", () => {
    const tight = { ...codex, session: { usedPercent: 75, hoursUntilReset: 4 } };
    expect(paceQuotaEffort(tight)).toBe("low");
    expect(paceQuotaEffort({ ...tight, role: "implementation" })).toBe("medium");
    expect(paceQuotaEffort({ ...tight, role: "review" })).toBe("high");
    expect(
      paceQuotaEffort({ ...tight, role: "review", supportedEfforts: ["low", "medium"] }),
    ).toBeUndefined();
  });

  it("learns expensive effort levels from recent burn and still picks the highest affordable level", () => {
    const tight = { ...codex, session: { usedPercent: 85, hoursUntilReset: 0.25 } };
    expect(paceQuotaEffort(tight)).toBe("xhigh");
    expect(
      paceQuotaEffort({
        ...tight,
        observations: Array.from({ length: 3 }, (_, observedAt) => ({
          effort: "xhigh",
          outcome: "success",
          sessionQuotaDeltaPct: 15,
          weeklyQuotaDeltaPct: null,
          observedAt,
        })),
      }),
    ).toBe("high");
  });

  it("raises the floor after at least three samples and more than 25% failures or retries", () => {
    const tight = {
      ...codex,
      role: "test",
      session: { usedPercent: 90, hoursUntilReset: 4 },
    } as const;
    const observations = (["success", "success", "retry", "success"] as const).map(
      (outcome, observedAt) => ({
        effort: "medium" as const,
        outcome,
        observedAt,
        sessionQuotaDeltaPct: null,
        weeklyQuotaDeltaPct: null,
      }),
    );
    expect(paceQuotaEffort({ ...tight, observations: observations.slice(1, 3) })).toBe("medium");
    expect(paceQuotaEffort({ ...tight, observations: observations.slice(0, 3) })).toBe("high");
    expect(paceQuotaEffort({ ...tight, observations })).toBe("medium");
  });

  it("gives Ultra more headroom per turn and uses Antigravity's max effort spelling", () => {
    const input = {
      ...codex,
      driver: "antigravity",
      supportedEfforts: ["low", "medium", "high", "max"],
      session: { usedPercent: 92, hoursUntilReset: 0.25 },
    } as const;
    expect(
      paceQuotaEffort({ ...input, capacityMultiplier: antigravityCapacityPrior("Google AI Pro") }),
    ).toBe("high");
    expect(
      paceQuotaEffort({
        ...input,
        capacityMultiplier: antigravityCapacityPrior("Google AI Ultra"),
      }),
    ).toBe("max");
  });

  it("returns undefined at zero headroom and isolates role floor escalation per task role", () => {
    expect(
      paceQuotaEffort({
        ...codex,
        role: "review",
        session: { usedPercent: 100, hoursUntilReset: 2 },
      }),
    ).toBeUndefined();
    expect(
      paceQuotaEffort({
        ...codex,
        role: "review",
        session: { usedPercent: 20, hoursUntilReset: 2 },
        weekly: { usedPercent: 100, hoursUntilReset: 24 },
      }),
    ).toBeUndefined();
    expect(
      paceQuotaEffort({
        ...codex,
        role: "implementation",
        session: { usedPercent: 90, hoursUntilReset: 4 },
        observations: Array.from({ length: 3 }, (_, observedAt) => ({
          effort: "medium",
          outcome: "failed",
          role: "design",
          sessionQuotaDeltaPct: null,
          weeklyQuotaDeltaPct: null,
          observedAt,
        })),
      }),
    ).toBe("medium");
  });
});
