import { ThreadId, type EnvironmentId, type OptimizationProposalHandoff } from "@t3tools/contracts";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";

export function projectOptimizationProposalsLocation(
  projectKey: string,
  checkout: Pick<SidebarProjectGroupMember, "environmentId" | "physicalProjectKey">,
) {
  return {
    to: "/settings/projects",
    search: {
      project: projectKey,
      machine: checkout.environmentId,
      checkout: checkout.physicalProjectKey,
    },
    hash: "project-optimization-proposals",
    hashScrollIntoView: false,
  } as const;
}

export function proposalHandoffLocation(
  environmentId: EnvironmentId,
  handoff: Pick<OptimizationProposalHandoff, "status" | "targetReference" | "destination">,
) {
  const { targetReference, destination, status } = handoff;
  if (status !== "dispatched" || !targetReference) return null;
  return destination === "agent"
    ? ({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: ThreadId.make(targetReference) },
      } as const)
    : ({ to: "/workflows", search: { env: environmentId, run: targetReference } } as const);
}
