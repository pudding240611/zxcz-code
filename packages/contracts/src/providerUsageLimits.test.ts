import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  QuotaRoutingObservabilitySnapshot,
  ServerProviderUsageLimits,
} from "./providerUsageLimits.ts";

it("decodes usage verification links and drops only an unsafe link", () => {
  const decode = Schema.decodeUnknownSync(ServerProviderUsageLimits);
  const snapshot = {
    checkedAt: "2026-06-15T12:00:00.000Z",
    windows: [],
    unavailable: {
      reason: "probeFailed",
      diagnosticCode: "antigravity_account_verification_required",
    },
  };
  const actionUrl = "https://accounts.google.com/verify?state=fixture";
  expect(decode(snapshot)).toEqual(snapshot);
  expect(decode({ ...snapshot, unavailable: { ...snapshot.unavailable, actionUrl } })).toEqual({
    ...snapshot,
    unavailable: { ...snapshot.unavailable, actionUrl },
  });
  expect(
    decode({
      ...snapshot,
      unavailable: { ...snapshot.unavailable, actionUrl: "javascript:alert(1)" },
    }),
  ).toEqual(snapshot);
});

describe("QuotaRoutingObservabilitySnapshot", () => {
  const decode = Schema.decodeUnknownSync(QuotaRoutingObservabilitySnapshot);

  it("stays backwards compatible with legacy snapshots and decodes extended read-only fields", () => {
    const legacyAccount = {
      slotId: "codex#1",
      accountLabel: "Codex #1",
      driverKind: "codex",
      billingKind: "subscription",
      routingPriority: 1,
      state: "ready",
      coolingDownUntil: null,
      cooldownRemainingMs: 0,
      activeCooldowns: [],
      recentAssignments: 3,
      recentAssignmentSharePct: 100,
      lastRecentAssignmentAt: "2026-06-15T12:00:00.000Z",
    };
    const legacy = decode({
      capturedAt: "2026-06-15T12:00:00.000Z",
      recentWindowMs: 300_000,
      totalRecentAssignments: 3,
      accounts: [legacyAccount],
    });
    expect(legacy.accounts[0]?.skipReasons).toBeUndefined();

    const extended = decode({
      capturedAt: "2026-06-15T12:00:00.000Z",
      recentWindowMs: 300_000,
      totalRecentAssignments: 3,
      accounts: [
        {
          ...legacyAccount,
          skipReasons: ["soft_threshold_handoff", "concurrency_capped"],
          activeConcurrency: 2,
          maxConcurrency: 2,
          fiveHourWindow: {
            remainingPercent: 8,
            resetsAt: "2026-06-15T16:00:00.000Z",
          },
        },
      ],
    });
    expect(extended.accounts[0]?.skipReasons).toEqual([
      "soft_threshold_handoff",
      "concurrency_capped",
    ]);
    expect(extended.accounts[0]?.activeConcurrency).toBe(2);
    expect(extended.accounts[0]?.fiveHourWindow?.remainingPercent).toBe(8);
  });
});
