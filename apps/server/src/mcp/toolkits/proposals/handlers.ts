import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as OptimizationProposals from "../../../proposals/OptimizationProposals.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, type Caller } from "../../threadAccess.ts";
import { ProposalsToolkit } from "./tools.ts";

const mapFailure = (error: OptimizationProposals.OptimizationProposalError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "source_not_enrolled" ? "capability_denied" : "invalid_request",
    message: error.message,
  });

const selectProject = Effect.fn("ProposalsToolkit.selectProject")(function* (
  { scope, caller }: Caller,
  requestedProject: ProjectId | undefined,
) {
  if (caller !== undefined) {
    if (requestedProject !== undefined && requestedProject !== caller.projectId) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Proposal tools can only access the calling thread's project.",
      });
    }
    return { projectId: caller.projectId, identity: `thread:${caller.id}` };
  }

  if (scope.client === undefined || scope.client.linked || scope.client.access === "read-only") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Proposal tools require an enrolled MCP client with write access.",
    });
  }
  if (requestedProject === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass the projectId enrolled for this MCP client.",
    });
  }
  const proposals = yield* OptimizationProposals.OptimizationProposals;
  yield* proposals
    .checkEnrollment(scope.client.sessionId, requestedProject)
    .pipe(Effect.mapError(mapFailure));
  return { projectId: requestedProject, identity: `client:${scope.client.sessionId}` };
});

export const layer = McpToolAccess.toLayer(ProposalsToolkit, {
  submit_optimization_proposal: McpToolAccess.writesForCaller(
    "submit optimization proposals",
    Effect.fn("ProposalsToolkit.submit")(function* (
      caller,
      { projectId: requestedProject, ...input },
    ) {
      const { projectId, identity } = yield* selectProject(caller, requestedProject);
      const proposals = yield* OptimizationProposals.OptimizationProposals;
      return yield* proposals
        .submit({ ...input, projectId }, { kind: "mcp", identity })
        .pipe(Effect.mapError(mapFailure));
    }),
  ),
  list_optimization_proposals: McpToolAccess.reads(
    Effect.fn("ProposalsToolkit.list")(function* ({ projectId: requestedProject, ...input }) {
      const { projectId } = yield* selectProject(yield* readCaller(), requestedProject);
      const proposals = yield* OptimizationProposals.OptimizationProposals;
      return yield* proposals
        .list({ ...input, projectId, limit: input.limit ?? 20 })
        .pipe(Effect.mapError(mapFailure));
    }),
  ),
});
