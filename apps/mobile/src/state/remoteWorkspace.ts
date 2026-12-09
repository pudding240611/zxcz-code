import { useAtomValue } from "@effect/atom-react";
import {
  createRemoteWorkspaceEnvironmentAtoms,
  formatRemoteWorkspaceTarget,
} from "@t3tools/client-runtime/state/remote-workspace";
import { AuthOrchestrationReadScope, type ScopedProjectRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import { isAppForeground, subscribeAppState } from "../lib/appState";
import { remoteWorkspaceBinding } from "./remote-workspace.logic";
import { useEnvironmentScope } from "./session";

const foreground = Atom.make((get) => {
  get.addFinalizer(subscribeAppState(() => get.setSelf(isAppForeground())));
  return isAppForeground();
});

export const remoteWorkspaceEnvironment = createRemoteWorkspaceEnvironmentAtoms(
  connectionAtomRuntime,
  foreground,
);

const emptyStatus = Atom.make(AsyncResult.initial<never, never>());

export function useRemoteWorkspaceLabel(project: ScopedProjectRef | null) {
  const gt = useGT();
  const canRead = useEnvironmentScope(project?.environmentId ?? null, AuthOrchestrationReadScope);
  const status = useAtomValue(
    project !== null && canRead
      ? remoteWorkspaceEnvironment.status(project.environmentId)
      : emptyStatus,
    (result) => (result._tag === "Success" ? result.value : null),
  );
  if (status === null || project === null) return null;
  const binding = remoteWorkspaceBinding(status, project.projectId);
  if (binding === null) return null;
  const target = formatRemoteWorkspaceTarget(binding.target);
  if (target === null) return null;
  return binding.active
    ? gt("WebCodex · {target}", { target })
    : gt("WebCodex unavailable · {target}", { target });
}
