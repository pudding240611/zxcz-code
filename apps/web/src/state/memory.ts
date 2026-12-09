import { AuthMemoryReadScope } from "@t3tools/contracts";
import { createMemoryEnvironmentAtoms } from "@t3tools/client-runtime/state/memory";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { useEnvironments } from "./environments";
import { useEnvironmentsWithScope } from "./session";

export const memoryEnvironment = createMemoryEnvironmentAtoms(
  connectionAtomRuntime,
  serverEnvironment.configValueAtom,
);

export function useMemorySettingsEnvironments() {
  const { environments } = useEnvironments();
  const authorized = useEnvironmentsWithScope(environments, AuthMemoryReadScope);
  return environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.crossProjectMemory === true &&
      authorized.has(environment.environmentId),
  );
}
