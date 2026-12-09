import { createMemoryEnvironmentAtoms } from "@t3tools/client-runtime/state/memory";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";

export const memoryEnvironment = createMemoryEnvironmentAtoms(
  connectionAtomRuntime,
  serverEnvironment.configValueAtom,
);
