import type {
  ProjectId,
  RemoteWorkspaceConfigureInput,
  RemoteWorkspaceStatus,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";

export function remoteWorkspaceBinding(status: RemoteWorkspaceStatus, projectId: ProjectId) {
  const target = Object.hasOwn(status.bindings, projectId) ? status.bindings[projectId] : undefined;
  if (target === undefined) return null;
  const trustedSubpaths = Object.hasOwn(status.trustedSubpaths ?? {}, projectId)
    ? status.trustedSubpaths?.[projectId]
    : undefined;
  return {
    target,
    active: status.configured,
    ...(trustedSubpaths?.length ? { trustedSubpaths } : {}),
  };
}

function normalizeJobTimeZone(timeZone: string | undefined): string {
  const candidate = timeZone?.trim();
  if (!candidate) return "UTC";
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: candidate }).resolvedOptions().timeZone
      ? candidate
      : "UTC";
  } catch {
    return "UTC";
  }
}

export function formatRemoteWorkspaceJobTimestamp(
  seconds: number | null,
  timeZone: string | undefined,
  locale = "en",
): string | null {
  if (seconds === null) return null;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: normalizeJobTimeZone(timeZone),
  }).format(date);
}

export function remoteWorkspaceUpdate(
  savedEndpoint: string | null,
  endpointDraft: string | undefined,
  patDraft: string,
): RemoteWorkspaceConfigureInput | null {
  const endpoint = endpointDraft?.trim();
  const pat = patDraft.trim();
  if (endpoint === "" || (savedEndpoint === null && endpoint === undefined)) return null;
  const endpointChanged = endpoint !== undefined && endpoint !== savedEndpoint;
  if (!endpointChanged && pat === "") return null;
  return {
    action: "update",
    ...(endpointChanged ? { endpoint } : {}),
    ...(pat === "" ? {} : { expectedOrigin: savedEndpoint, pat: Redacted.make(pat) }),
  };
}
