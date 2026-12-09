import {
  OptimizationProposalListInput,
  OptimizationProposalListResult,
  OptimizationProposalSubmitInput,
  OptimizationProposalSubmitResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as OptimizationProposals from "../../../proposals/OptimizationProposals.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    OptimizationProposals.OptimizationProposals,
    ThreadManagement.ThreadManagementService,
  ],
};

export const ProposalsToolkit = Toolkit.make(
  Tool.make("submit_optimization_proposal", {
    ...shared,
    description:
      "Record an optimization proposal for operator review. Supply projectId when calling from outside a zxcz Code thread.",
    parameters: OptimizationProposalSubmitInput.mapFields(({ priority: _priority, ...fields }) => ({
      ...fields,
      projectId: Schema.optionalKey(fields.projectId),
    })),
    success: OptimizationProposalSubmitResult,
  }).annotate(McpSchema.EnabledWhen, McpToolExposure.proposalsVisible),
  Tool.make("list_optimization_proposals", {
    ...shared,
    description:
      "List proposal summaries for the calling thread's project, or the enrolled projectId for an outside client.",
    parameters: OptimizationProposalListInput.mapFields((fields) => ({
      ...fields,
      projectId: Schema.optionalKey(fields.projectId),
    })),
    success: OptimizationProposalListResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpToolExposure.proposalsVisible),
);
