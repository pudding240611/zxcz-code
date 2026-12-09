import type { RemoteWorkspaceConfigureInput } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";

export function projectRemoteWorkspaceLocation(
  projectKey: string,
  checkout: Pick<SidebarProjectGroupMember, "environmentId" | "physicalProjectKey">,
) {
  return {
    to: "/settings/projects",
    search: {
      project: projectKey,
      machine: checkout.environmentId,
      checkout: checkout.physicalProjectKey,
    },
    hash: "project-remote-workspace",
    hashScrollIntoView: false,
  } as const;
}

export function remoteWorkspaceConfigUpdate(
  savedEndpoint: string | null,
  endpointDraft: string,
  patDraft: string,
): RemoteWorkspaceConfigureInput | null {
  const endpoint = endpointDraft.trim();
  const pat = patDraft.trim();
  if (endpoint === "" || (endpoint === savedEndpoint && pat === "")) return null;
  return {
    action: "update",
    ...(endpoint === savedEndpoint ? {} : { endpoint }),
    ...(pat === "" ? {} : { expectedOrigin: savedEndpoint, pat: Redacted.make(pat) }),
  };
}
