import {
  canonicalizeTrustedSubpaths,
  WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type RemoteWorkspaceMode,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseProjectKey, projectKey } from "./entities.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  selectEnvironmentQueryData,
} from "./runtime.ts";

const LOCAL_PROJECT_TARGET = { kind: "local" as const };

export function parseRemoteWorkspaceTarget(target: string) {
  const [, runner, project] = /^agent:([\w.-]+):([\w.-]+)$/.exec(target) ?? [];
  return runner === undefined || project === undefined ? null : { runner, project };
}

export function formatRemoteWorkspaceTarget(target: string): string | null {
  const parsed = parseRemoteWorkspaceTarget(target);
  return parsed === null ? null : `${parsed.runner} / ${parsed.project}`;
}

export function parseTrustedSubpathsInput(value: string): string[] | null {
  const entries = value
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return canonicalizeTrustedSubpaths(entries);
}

export function formatTrustedSubpathsInput(subpaths: ReadonlyArray<string> | undefined): string {
  return (subpaths ?? []).join(", ");
}

const documentForeground = Atom.make((get) => {
  if (typeof document === "undefined") return true;
  const update = () => get.setSelf(!document.hidden);
  document.addEventListener("visibilitychange", update);
  get.addFinalizer(() => document.removeEventListener("visibilitychange", update));
  return !document.hidden;
});

export function createRemoteWorkspaceEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  foreground = documentForeground,
) {
  const scheduler = createAtomCommandScheduler();
  const statusQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:remote-workspace:status",
    tag: WS_METHODS.remoteWorkspaceGetStatus,
    refreshIntervalMs: 30_000,
    refreshWhile: foreground,
  });
  const status = (environmentId: EnvironmentId) => statusQuery({ environmentId, input: {} });
  const hubStatusQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:remote-workspace:hub-status",
    tag: WS_METHODS.remoteWorkspaceHubStatus,
    refreshIntervalMs: 10_000,
    refreshWhile: foreground,
  });
  const hubStatus = (environmentId: EnvironmentId) => hubStatusQuery({ environmentId, input: {} });
  const hubRunnersRevision = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
  const hubRunnersQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:remote-workspace:hub-runners",
    tag: WS_METHODS.remoteWorkspaceHubListRunnersAndProjects,
    refreshIntervalMs: 20_000,
    refreshWhile: foreground,
    refreshTrigger: ({ environmentId }) => hubRunnersRevision(environmentId),
  });
  const hubRunnersAndProjects = (environmentId: EnvironmentId) =>
    hubRunnersQuery({ environmentId, input: {} });
  const projectTargetAtom = Atom.family((key: string) => {
    const { environmentId, projectId } = parseProjectKey(key);
    let previousWebTarget: {
      readonly kind: "webcodex";
      readonly target: string;
      readonly mode: RemoteWorkspaceMode;
      readonly trustedSubpaths?: ReadonlyArray<string>;
    } | null = null;
    return Atom.make((get) => {
      const current = selectEnvironmentQueryData(get(status(environmentId)));
      if (current === null) {
        previousWebTarget = null;
        return null;
      }
      const target = Object.hasOwn(current.bindings, projectId)
        ? current.bindings[projectId]
        : undefined;
      const trustedSubpaths =
        current.trustedSubpaths && Object.hasOwn(current.trustedSubpaths, projectId)
          ? current.trustedSubpaths[projectId]
          : undefined;
      const mode: RemoteWorkspaceMode =
        current.modes && Object.hasOwn(current.modes, projectId)
          ? (current.modes[projectId] ?? "restricted")
          : "restricted";
      if (!current.configured || target === undefined) {
        previousWebTarget = null;
        return LOCAL_PROJECT_TARGET;
      }
      const nextTarget = {
        kind: "webcodex" as const,
        target,
        mode,
        ...(trustedSubpaths && trustedSubpaths.length > 0 ? { trustedSubpaths } : {}),
      };
      previousWebTarget = reuseUnchanged(previousWebTarget, nextTarget);
      return previousWebTarget;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:remote-workspace:target:${key}`));
  });
  const jobsRevision = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
  const jobs = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:remote-workspace:jobs",
    tag: WS_METHODS.remoteWorkspaceListProjectJobs,
    refreshTrigger: ({ environmentId }) => jobsRevision(environmentId),
  });
  const options = {
    scheduler,
    concurrency: {
      mode: "serial" as const,
      key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
    },
    onSettled: (
      { environmentId }: { readonly environmentId: EnvironmentId },
      registry: AtomRegistry.AtomRegistry,
    ) =>
      Effect.sync(() => {
        registry.refresh(status(environmentId));
        registry.refresh(hubStatus(environmentId));
        registry.update(jobsRevision(environmentId), (revision) => revision + 1);
        registry.update(hubRunnersRevision(environmentId), (revision) => revision + 1);
      }),
  };
  return {
    status,
    hubStatus,
    hubRunnersAndProjects,
    projectTarget: (project: ScopedProjectRef) => projectTargetAtom(projectKey(project)),
    projectJobs: (environmentId: EnvironmentId, projectId: ProjectId, expectedTarget: string) =>
      jobs({ environmentId, input: { projectId, expectedTarget } }),
    configure: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:configure",
      tag: WS_METHODS.remoteWorkspaceConfigure,
    }),
    setProjectBinding: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:set-project-binding",
      tag: WS_METHODS.remoteWorkspaceSetProjectBinding,
    }),
    hubConfigure: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:hub-configure",
      tag: WS_METHODS.remoteWorkspaceHubConfigure,
    }),
    hubStart: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:hub-start",
      tag: WS_METHODS.remoteWorkspaceHubStart,
    }),
    hubStop: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:hub-stop",
      tag: WS_METHODS.remoteWorkspaceHubStop,
    }),
    hubRestart: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:hub-restart",
      tag: WS_METHODS.remoteWorkspaceHubRestart,
    }),
    hubInstallOrUpgrade: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:hub-install-or-upgrade",
      tag: WS_METHODS.remoteWorkspaceHubInstallOrUpgrade,
    }),
    hubCreatePairingCode: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:hub-create-pairing-code",
      tag: WS_METHODS.remoteWorkspaceHubCreatePairingCode,
    }),
    hubRevokeRunner: createEnvironmentRpcCommand(runtime, {
      ...options,
      label: "environment-data:remote-workspace:hub-revoke-runner",
      tag: WS_METHODS.remoteWorkspaceHubRevokeRunner,
    }),
  };
}
