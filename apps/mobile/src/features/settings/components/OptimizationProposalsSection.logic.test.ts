import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { proposalHandoffTarget } from "./OptimizationProposalsSection.logic";

it("opens native handoffs using the environment where the proposal was accepted", () => {
  const environmentId = EnvironmentId.make("remote");
  expect(
    proposalHandoffTarget(environmentId, {
      destination: "agent",
      status: "dispatched",
      targetReference: "thread:1",
    }),
  ).toEqual({ kind: "thread", ref: { environmentId, threadId: "thread:1" } });
  expect(
    proposalHandoffTarget(environmentId, {
      destination: "workflow",
      status: "dispatched",
      targetReference: "run:1",
    }),
  ).toEqual({ kind: "workflow", params: { environmentId, runId: "run:1" } });
  expect(
    proposalHandoffTarget(environmentId, {
      destination: "agent",
      status: "pending",
      targetReference: null,
    }),
  ).toBeNull();
});
