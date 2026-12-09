import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId, type OptimizationProposalHandoff } from "@t3tools/contracts";

export function proposalHandoffTarget(
  environmentId: EnvironmentId,
  handoff: Pick<OptimizationProposalHandoff, "status" | "targetReference" | "destination">,
) {
  const { targetReference, destination, status } = handoff;
  if (status !== "dispatched" || !targetReference) return null;
  return destination === "agent"
    ? ({
        kind: "thread",
        ref: scopeThreadRef(environmentId, ThreadId.make(targetReference)),
      } as const)
    : ({ kind: "workflow", params: { environmentId, runId: targetReference } } as const);
}
