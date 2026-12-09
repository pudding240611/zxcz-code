import { createOptimizationProposalEnvironmentAtoms } from "@t3tools/client-runtime/state/optimization-proposals";

import { connectionAtomRuntime } from "../connection/runtime";

export const optimizationProposals =
  createOptimizationProposalEnvironmentAtoms(connectionAtomRuntime);
