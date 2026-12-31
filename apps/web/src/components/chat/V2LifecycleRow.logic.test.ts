import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveHandoffReasonKind, subagentResumedSince } from "./V2LifecycleRow.logic";

const failedAt = "2026-10-09T12:21:00.000Z";
const beforeFailure = DateTime.makeUnsafe("2026-10-09T12:05:00.000Z");
const afterFailure = DateTime.makeUnsafe("2026-10-09T12:48:00.000Z");

describe("subagentResumedSince", () => {
  it("is true while it runs even when the notification was delivered after the resume", () => {
    expect(
      subagentResumedSince(
        { status: "running", startedAt: afterFailure },
        "2026-10-09T12:50:00.000Z",
      ),
    ).toBe(true);
  });

  // regression: #18099 a resumed subagent's old failure notification row showed failed instead of resumed
  it("is true once a run started after the notification has settled", () => {
    expect(subagentResumedSince({ status: "completed", startedAt: afterFailure }, failedAt)).toBe(
      true,
    );
  });

  it("is false for the run the notification reported on", () => {
    expect(subagentResumedSince({ status: "failed", startedAt: beforeFailure }, failedAt)).toBe(
      false,
    );
  });
});

describe("resolveHandoffReasonKind", () => {
  it.each([
    ["quota_proactive_handoff", "quota_proactive_handoff"],
    ["proactive_near_limit_handoff", "quota_proactive_handoff"],
    ["quota_pre_turn_switch", "quota_pre_turn_switch"],
    ["exhausted_pre_turn_switch", "quota_pre_turn_switch"],
    ["quota_failover", "quota_failover"],
    ["usage_limit_failover", "quota_failover"],
  ] as const)("recognizes structured reason %s as %s", (reason, expected) => {
    expect(resolveHandoffReasonKind({ reason })).toBe(expected);
  });

  it.each([
    ["proactive_near_limit_handoff", "quota_proactive_handoff"],
    ["Proactive near-limit handoff to backup account", "quota_proactive_handoff"],
    ["exhausted_pre_turn_switch", "quota_pre_turn_switch"],
    ["Pre-turn switch after quota exhaustion", "quota_pre_turn_switch"],
    ["usage_limit_failover", "quota_failover"],
    ["Usage limit failover to secondary account", "quota_failover"],
  ] as const)("extracts quota handoff kind from handoff.title %j as %s", (title, expected) => {
    expect(resolveHandoffReasonKind({ title })).toBe(expected);
  });

  it("prefers structured reason over title and falls back to default for ordinary handoffs", () => {
    expect(
      resolveHandoffReasonKind({
        reason: "usage_limit_failover",
        title: "proactive_near_limit_handoff",
      }),
    ).toBe("quota_failover");
    expect(resolveHandoffReasonKind({ reason: null, title: null })).toBe("default");
    expect(resolveHandoffReasonKind({ title: "Manual context handoff" })).toBe("default");
  });
});
