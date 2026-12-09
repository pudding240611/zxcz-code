import { createRemoteWorkspaceEnvironmentAtoms } from "@t3tools/client-runtime/state/remote-workspace";

import { connectionAtomRuntime } from "../connection/runtime";

export const remoteWorkspaceEnvironment =
  createRemoteWorkspaceEnvironmentAtoms(connectionAtomRuntime);
