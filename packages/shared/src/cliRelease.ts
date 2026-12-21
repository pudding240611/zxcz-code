import type { ExecutionEnvironmentPlatform } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { compareSemverVersions } from "./semver.ts";
import { type EnvRecord, optionalZxczConfig, readZxczEnv } from "./zxczEnv.ts";

const CLI_RELEASE_REPOSITORY = "pudding240611/zxcz-code";
export const CLI_INSTALL_SCRIPT_BASE_URL = `https://raw.githubusercontent.com/${CLI_RELEASE_REPOSITORY}/HEAD/scripts`;
export const CLI_RELEASES_PAGE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases`;
export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
const GITHUB_REPOSITORY_SEGMENT = /^[A-Za-z0-9._-]+$/u;

export const readCliReleaseBaseUrl = (env: EnvRecord): string | undefined =>
  readZxczEnv(env, "RELEASE_BASE_URL")?.trim() || undefined;

export const cliReleaseBaseUrlConfig = optionalZxczConfig("RELEASE_BASE_URL", Config.String).pipe(
  Config.map(Option.map((value) => value.trim())),
);

export function desktopReleasePageUrl(repository: string | undefined): string {
  const segments = repository?.trim().split("/");
  const valid =
    segments?.length === 2 &&
    segments.every((part) => part !== "." && part !== ".." && GITHUB_REPOSITORY_SEGMENT.test(part));
  return `https://github.com/${valid ? segments.join("/") : CLI_RELEASE_REPOSITORY}/releases`;
}

// Keep archive keys aligned with the Linux matrix, Windows ARM64 build, and cli_archive rows in release.yml,
// and with the SSH runner's host check in packages/ssh/src/tunnel.ts.
// Node single-executables do not support darwin-x64 and segfault at startup.
const CLI_ARCHIVE_PLATFORM_KEYS = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliArchivePlatformKey(
  platform: NodeJS.Platform,
  arch: string,
): CliArchivePlatformKey | undefined {
  const key = `${platform}-${arch}`;
  return CLI_ARCHIVE_PLATFORM_KEYS.find((candidate) => candidate === key);
}

export function cliArchivePlatformForEnvironment({ os, arch }: ExecutionEnvironmentPlatform) {
  return os === "unknown"
    ? undefined
    : cliArchivePlatformKey(os === "windows" ? "win32" : os, arch);
}

/** Use System32 bsdtar on Windows; Git-for-Windows GNU tar cannot open zip archives. */
export function cliArchiveTarCommand(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
  return `${systemRoot}\\System32\\tar.exe`;
}

export function cliExecutableName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "zxcz.exe" : "zxcz";
}

export function legacyCliExecutableName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "t3.exe" : "t3";
}

export function cliArchiveFileNameCandidates(
  version: string,
  platformKey: CliArchivePlatformKey,
): readonly [string, string] {
  const ext = platformKey.startsWith("win32") ? "zip" : "tar.gz";
  return [`zxcz-${version}-${platformKey}.${ext}`, `t3-${version}-${platformKey}.${ext}`];
}

const CLI_RELEASE_DEFAULT_BASE_URL = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;

export function cliReleaseDownloadBaseUrl(
  version: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return `${(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL).replace(/\/+$/, "")}/v${version}`;
}

/** `segments` added to `baseUrl`'s path, keeping its query, such as a signed mirror URL's token. */
export function releaseAssetUrl(baseUrl: string, ...segments: ReadonlyArray<string>): string {
  const url = new URL(baseUrl);
  url.pathname = [url.pathname.replace(/\/+$/, ""), ...segments.map(encodeURIComponent)].join("/");
  return url.toString();
}

/** A file of release `version`, from `baseUrl` laid out as GitHub's release downloads. */
export function cliReleaseAssetUrl(
  version: string,
  fileName: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return releaseAssetUrl(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL, `v${version}`, fileName);
}

export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  }
  return checksums;
}

export type CliReleaseChannel = "stable" | "nightly" | "preview";
export const CLI_RELEASE_CHANNELS: ReadonlyArray<CliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/** Whether updating between these versions crosses Stable and Nightly. Preview builds cross nothing.
 * Hosts refuse a crossing outside a track switch, which checks the database first. */
export function crossesReleaseTrack(fromVersion: string, toVersion: string): boolean {
  const from = cliReleaseChannelOf(fromVersion);
  const to = cliReleaseChannelOf(toVersion);
  return from !== to && from !== "preview" && to !== "preview";
}

/** The desktop update track a build belongs to. Preview builds have no feed and read as Stable. */
export function desktopUpdateChannelOf(version: string): "latest" | "nightly" {
  return cliReleaseChannelOf(version) === "nightly" ? "nightly" : "latest";
}

/**
 * The update feed file a desktop app on this platform reads, which an update mirror publishes at
 * its root beside the release's CLI archives.
 */
export function updateFeedFileName(
  channel: "latest" | "nightly",
  platform: NodeJS.Platform,
  arch: string,
): string {
  if (platform === "darwin") return `${channel}-mac.yml`;
  if (platform === "linux")
    return arch === "arm64" ? `${channel}-linux-arm64.yml` : `${channel}-linux.yml`;
  return `${channel}.yml`;
}

/** Whether a track switch may install `found` after its database check cleared `checked`: any build
 * on the switch's track at least as new, since later releases only add migrations. */
export function acceptsTrackSwitchRelease(
  found: string,
  channel: "latest" | "nightly",
  checked: string,
): boolean {
  return (
    cliReleaseChannelOf(found) === (channel === "nightly" ? "nightly" : "stable") &&
    compareSemverVersions(found, checked) >= 0
  );
}

export function cliReleaseTagUrl(version: string): string {
  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases/tags/v${encodeURIComponent(version)}`;
}

/** Page until the channel matches; nightlies can push preview/stable releases past the first page. */
export function cliReleaseIndexPageUrl(page: number): string {
  return `https://api.github.com/repos/${CLI_RELEASE_REPOSITORY}/releases?per_page=100&page=${page}`;
}

export const CliReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optionalKey(Schema.Boolean),
    assets: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
  }),
);

/** Draft assets are not downloadable. */
export function newestCliReleaseVersion(
  releases: typeof CliReleaseIndex.Type,
  channel: CliReleaseChannel,
  platformKey?: CliArchivePlatformKey,
): string | undefined {
  let newest: string | undefined;
  for (const release of releases) {
    if (release.draft) continue;
    const version = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
    if (version === undefined) continue;
    if (platformKey !== undefined) {
      const archives = cliArchiveFileNameCandidates(version, platformKey);
      if (
        !release.assets?.some(({ name }) => archives.includes(name)) ||
        !release.assets.some(({ name }) => name === CLI_RELEASE_CHECKSUMS_FILE)
      ) {
        continue;
      }
    }
    if (
      cliReleaseChannelOf(version) === channel &&
      (newest === undefined || compareSemverVersions(version, newest) > 0)
    ) {
      newest = version;
    }
  }
  return newest;
}

const decodeCliReleaseIndex = Schema.decodeUnknownSync(CliReleaseIndex);

export class CliReleaseIndexHttpError extends Schema.TaggedError<CliReleaseIndexHttpError>()(
  "CliReleaseIndexHttpError",
  { status: Schema.Number },
) {}

export async function fetchCliReleaseVersion(
  channel: CliReleaseChannel,
  signal: AbortSignal,
  request: typeof fetch,
  platformKey?: CliArchivePlatformKey,
) {
  for (let page = 1; page <= 10; page++) {
    const response = await request(cliReleaseIndexPageUrl(page), {
      signal,
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new CliReleaseIndexHttpError({ status: response.status });
    const releases = decodeCliReleaseIndex(await response.json());
    const version = newestCliReleaseVersion(releases, channel, platformKey);
    if (version !== undefined) return version;
    if (releases.length < 100) break;
  }
  return undefined;
}

const NpmReleaseMigrationManifest = Schema.Struct({
  t3code: Schema.Struct({ databaseMigration: Schema.Int }),
});
const decodeNpmReleaseMigrationManifest = Schema.decodeUnknownOption(NpmReleaseMigrationManifest);

/** Highest database migration a release's server knows, from its npm `t3` manifest. */
export function npmReleaseDatabaseMigration(manifest: unknown): number | undefined {
  return Option.getOrUndefined(decodeNpmReleaseMigrationManifest(manifest))?.t3code
    .databaseMigration;
}
