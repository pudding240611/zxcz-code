import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  projectOptimizationProposalsLocation,
  proposalHandoffLocation,
} from "./ProjectOptimizationProposalsSettings.logic";

const environmentId = EnvironmentId.make("remote");

it("opens the proposals section for the exact checkout from the command palette", () => {
  expect(
    projectOptimizationProposalsLocation("group", {
      environmentId,
      physicalProjectKey: "remote:/work/project",
    }),
  ).toEqual({
    to: "/settings/projects",
    search: { project: "group", machine: environmentId, checkout: "remote:/work/project" },
    hash: "project-optimization-proposals",
    hashScrollIntoView: false,
  });
});

it("routes completed handoffs to their environment and leaves failed runs unlinked", () => {
  expect(
    proposalHandoffLocation(environmentId, {
      destination: "agent",
      status: "dispatched",
      targetReference: "thread:1",
    }),
  ).toEqual({
    to: "/$environmentId/$threadId",
    params: { environmentId, threadId: "thread:1" },
  });
  expect(
    proposalHandoffLocation(environmentId, {
      destination: "workflow",
      status: "dispatched",
      targetReference: "run:1",
    }),
  ).toEqual({ to: "/workflows", search: { env: environmentId, run: "run:1" } });
  expect(
    proposalHandoffLocation(environmentId, {
      destination: "workflow",
      status: "failed",
      targetReference: null,
    }),
  ).toBeNull();
});
