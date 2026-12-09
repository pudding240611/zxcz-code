import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
  type ExecutionEnvironmentCapabilities,
  type ExecutionEnvironmentPlatform,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  CLI_RELEASES_PAGE_URL,
  CliReleaseIndexHttpError,
  cliArchivePlatformForEnvironment,
  cliReleaseChannelOf,
  fetchCliReleaseVersion,
  newestCliReleaseVersion,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";
import { m } from "../../i18n/messages";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

export function supportsEnvironmentUpdate(
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

export function canUpdateEnvironmentProvider(provider: ServerProvider) {
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "running" &&
    provider.updateState?.status !== "queued"
  );
}

const isReleaseIndexHttpError = Schema.is(CliReleaseIndexHttpError);

async function findLatestStableRelease(signal: AbortSignal) {
  const response = await fetch(`${CLI_RELEASES_PAGE_URL}/latest`, { signal }).catch((error) => {
    if (signal.aborted) throw error;
    return undefined;
  });
  const tagPrefix = `${CLI_RELEASES_PAGE_URL}/tag/`;
  return response?.ok && response.url.startsWith(tagPrefix)
    ? newestCliReleaseVersion([{ tag_name: response.url.slice(tagPrefix.length) }], "stable")
    : undefined;
}

export async function findEnvironmentUpdate(
  currentVersion: string,
  signal: AbortSignal,
  platform?: ExecutionEnvironmentPlatform,
) {
  const channel = cliReleaseChannelOf(currentVersion);
  const platformKey =
    platform === undefined ? undefined : cliArchivePlatformForEnvironment(platform);
  if (platform !== undefined && platformKey === undefined) return null;
  let version: string | undefined;
  try {
    if (platformKey !== undefined) {
      version = await fetchCliReleaseVersion(channel, signal, fetch, platformKey);
    } else if (channel === "stable") {
      const latest = await findLatestStableRelease(signal);
      if (latest !== undefined) {
        const comparison = compareSemverVersions(latest, currentVersion);
        const fork = parseSemver(currentVersion)?.prerelease[0] === "fork";
        if (comparison > 0 || (comparison === 0 && !fork)) version = latest;
      }
    } else {
      const response = await fetch(`${CLI_RELEASES_PAGE_URL}.atom`, {
        signal,
        headers: { Accept: "application/atom+xml" },
      });
      if (!response.ok) throw new CliReleaseIndexHttpError({ status: response.status });
      const releases = Array.from(
        (await response.text()).matchAll(
          /<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g,
        ),
        ([, tag_name = ""]) => ({ tag_name }),
      );
      version = newestCliReleaseVersion(releases, channel);
    }
    // The feed only includes ten releases, so later nightlies can displace a published preview.
    if (platformKey === undefined) version ??= await fetchCliReleaseVersion(channel, signal, fetch);
  } catch (error) {
    if (!isReleaseIndexHttpError(error)) throw error;
    throw new Error(
      m(msg("Could not check releases ({status}). Try again.", { status: error.status })),
      { cause: error },
    );
  }

  if (version === undefined)
    throw new Error(m(msg("No {channel} release was found.", { channel })));
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}
