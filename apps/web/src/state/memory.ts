import {
  AuthMemoryReadScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";
import { createMemoryEnvironmentAtoms } from "@t3tools/client-runtime/state/memory";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { useEnvironments } from "./environments";
import { useEnvironmentsWithScope } from "./session";

export const memoryEnvironment = createMemoryEnvironmentAtoms(
  connectionAtomRuntime,
  serverEnvironment.configValueAtom,
);

export function isEnvironmentMemoryPageAvailable(
  environment: {
    readonly environmentId: string;
    readonly connection: { readonly phase: string };
    readonly serverConfig: {
      readonly environment: {
        readonly capabilities: {
          readonly crossProjectMemory?: boolean | undefined;
          readonly environmentProfile?: boolean | undefined;
          readonly profileRoaming?: boolean | undefined;
        };
      };
    } | null;
  },
  scopes: {
    readonly canReadMemory: ReadonlySet<string>;
    readonly canReadOrchestration: ReadonlySet<string>;
    readonly canWriteSettings: ReadonlySet<string>;
  },
): boolean {
  if (environment.connection.phase !== "connected") return false;
  const capabilities = environment.serverConfig?.environment.capabilities;
  if (!capabilities) return false;
  const hasMemory =
    capabilities.crossProjectMemory === true && scopes.canReadMemory.has(environment.environmentId);
  const hasProfile =
    (capabilities.environmentProfile === true || capabilities.profileRoaming === true) &&
    (scopes.canReadOrchestration.has(environment.environmentId) ||
      scopes.canWriteSettings.has(environment.environmentId));
  return hasMemory || hasProfile;
}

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

/**
 * Connected environments reachable on `/settings/memory`, which hosts both Environment Profile
 * (personal AGENTS.md, skills, MCP templates) and cross-project memory.
 */
export function useEnvironmentMemoryPageEnvironments() {
  const { environments } = useEnvironments();
  const canReadMemory = useEnvironmentsWithScope(environments, AuthMemoryReadScope);
  const canReadOrchestration = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const canWriteSettings = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  return environments.filter((environment) =>
    isEnvironmentMemoryPageAvailable(environment, {
      canReadMemory,
      canReadOrchestration,
      canWriteSettings,
    }),
  );
}
