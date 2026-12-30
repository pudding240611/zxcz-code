import type { OrchestrationV2Subagent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const ACTIVE_SUBAGENT_STATUSES = new Set<OrchestrationV2Subagent["status"]>([
  "pending",
  "running",
  "waiting",
]);

/** Claude can reuse resumed agent ids. Active agents supersede outcomes; settled agents must start after notification. */
export function subagentResumedSince(
  agent: Pick<OrchestrationV2Subagent, "status" | "startedAt">,
  notifiedAt: string,
): boolean {
  if (ACTIVE_SUBAGENT_STATUSES.has(agent.status)) return true;
  if (agent.startedAt === null) return false;
  const notifiedAtMillis = Date.parse(notifiedAt);
  return (
    !Number.isNaN(notifiedAtMillis) && DateTime.toEpochMillis(agent.startedAt) > notifiedAtMillis
  );
}

export type HandoffReason =
  | "quota_proactive_handoff"
  | "quota_pre_turn_switch"
  | "quota_failover"
  | "proactive_near_limit_handoff"
  | "exhausted_pre_turn_switch"
  | "usage_limit_failover"
  | (string & {});

export type HandoffReasonKind =
  | "quota_proactive_handoff"
  | "quota_pre_turn_switch"
  | "quota_failover"
  | "default";

function classifyHandoffToken(value: string | null | undefined): HandoffReasonKind | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  if (
    normalized === "quota_proactive_handoff" ||
    normalized === "proactive_near_limit_handoff" ||
    normalized.includes("quota_proactive_handoff") ||
    normalized.includes("proactive_near_limit_handoff") ||
    (normalized.includes("proactive") &&
      normalized.includes("near") &&
      normalized.includes("limit")) ||
    normalized.includes("quota-aware")
  ) {
    return "quota_proactive_handoff";
  }
  if (
    normalized === "quota_pre_turn_switch" ||
    normalized === "exhausted_pre_turn_switch" ||
    normalized.includes("quota_pre_turn_switch") ||
    normalized.includes("exhausted_pre_turn_switch") ||
    normalized.includes("pre-turn switch") ||
    normalized.includes("pre_turn_switch") ||
    normalized.includes("proactive account switch")
  ) {
    return "quota_pre_turn_switch";
  }
  if (
    normalized === "quota_failover" ||
    normalized === "usage_limit_failover" ||
    normalized.includes("quota_failover") ||
    normalized.includes("usage_limit_failover") ||
    normalized.includes("usage limit failover") ||
    normalized.includes("quota failover")
  ) {
    return "quota_failover";
  }
  return null;
}

/** Classifies quota handoff reasons from either structured reason fields or legacy/server title text. */
export function resolveHandoffReasonKind(input: {
  readonly reason?: HandoffReason | null | undefined;
  readonly title?: string | null | undefined;
}): HandoffReasonKind {
  return classifyHandoffToken(input.reason) ?? classifyHandoffToken(input.title) ?? "default";
}
