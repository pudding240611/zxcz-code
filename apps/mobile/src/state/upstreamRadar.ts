import { createUpstreamRadarEnvironmentAtoms } from "@t3tools/client-runtime/state/upstream-radar";

import { connectionAtomRuntime } from "../connection/runtime";

export const upstreamRadar = createUpstreamRadarEnvironmentAtoms(connectionAtomRuntime);
