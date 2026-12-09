import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { formatRemoteWorkspaceTarget } from "@t3tools/client-runtime/state/remote-workspace";
import { AuthOrchestrationReadScope, type RemoteWorkspaceMode } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CloudIcon } from "lucide-react";

import { useClientSettings } from "../../hooks/useSettings";
import { buildPhysicalToLogicalProjectKeyMap } from "../../sidebarProjectGrouping";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { remoteWorkspaceEnvironment } from "../../state/remoteWorkspace";
import { useEnvironmentScope } from "../../state/session";
import { projectRemoteWorkspaceLocation } from "../settings/ProjectRemoteWorkspaceSettings.logic";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function RemoteWorkspaceIndicator({ project }: { project: EnvironmentProject }) {
  const canRead = useEnvironmentScope(project.environmentId, AuthOrchestrationReadScope);
  return canRead ? <ProjectWorkspaceTarget project={project} /> : null;
}

function ProjectWorkspaceTarget({ project }: { project: EnvironmentProject }) {
  const target = useAtomValue(
    remoteWorkspaceEnvironment.projectTarget(scopeProjectRef(project.environmentId, project.id)),
  );
  return target?.kind === "webcodex" ? (
    <RemoteWorkspaceLink project={project} target={target.target} mode={target.mode} />
  ) : null;
}

function RemoteWorkspaceLink({
  project,
  target,
  mode,
}: {
  project: EnvironmentProject;
  target: string;
  mode: RemoteWorkspaceMode;
}) {
  const gt = useGT();
  const projects = useProjects();
  const settings = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const physicalProjectKey = derivePhysicalProjectKey(project);
  const projectKey =
    buildPhysicalToLogicalProjectKeyMap({ projects, settings, primaryEnvironmentId }).get(
      physicalProjectKey,
    ) ?? deriveLogicalProjectKeyFromSettings(project, settings);
  const location = projectRemoteWorkspaceLocation(projectKey, {
    environmentId: project.environmentId,
    physicalProjectKey,
  });
  const tooltipLabel =
    mode === "full"
      ? gt("{target} · Full proxy (privacy redaction active)", { target })
      : gt("{target} · Restricted (8 tools)", { target });
  return (
    <SharedTooltipTrigger
      label={tooltipLabel}
      render={
        <Badge
          variant="outline"
          size="sm"
          render={
            <Link
              {...location}
              aria-label={gt("Open WebCodex settings for {target}", { target })}
            />
          }
        />
      }
    >
      <CloudIcon aria-hidden />
      <span className="flex min-w-0 items-center gap-1">
        WebCodex
        <span className="hidden max-w-32 truncate font-normal lg:inline">
          {formatRemoteWorkspaceTarget(target)}
        </span>
      </span>
    </SharedTooltipTrigger>
  );
}
