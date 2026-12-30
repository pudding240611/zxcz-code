import * as Application from "expo-application";
import Constants from "expo-constants";
import { Linking, Platform } from "react-native";

export interface SideStoreConfig {
  readonly bundleIdentifier: string;
  readonly sourceUrl: string;
}

export interface SideStoreReleaseEntry {
  readonly version: string;
  readonly buildVersion: string;
  readonly localizedDescription: string;
  readonly downloadURL: string;
}

export type SideStoreUpdateCheckResult =
  | {
      readonly status: "available";
      readonly latestVersion: string;
      readonly latestBuildVersion: string;
      readonly releaseNotes: string;
      readonly downloadUrl: string;
      readonly sideStoreUrl: string;
    }
  | {
      readonly status: "current";
      readonly latestVersion: string;
      readonly latestBuildVersion: string;
    };

const SIDESTORE_FETCH_TIMEOUT_MS = 10_000;

function trimNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseNumericParts(value: string): ReadonlyArray<number> {
  return value.split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });
}

function compareNumericParts(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function compareSideStoreRelease(
  a: Pick<SideStoreReleaseEntry, "version" | "buildVersion">,
  b: Pick<SideStoreReleaseEntry, "version" | "buildVersion">,
): number {
  const versionCmp = compareNumericParts(
    parseNumericParts(a.version),
    parseNumericParts(b.version),
  );
  if (versionCmp !== 0) return versionCmp;
  return compareNumericParts(parseNumericParts(a.buildVersion), parseNumericParts(b.buildVersion));
}

export function isNewerSideStoreRelease(
  candidate: Pick<SideStoreReleaseEntry, "version" | "buildVersion">,
  installed: { readonly version: string; readonly buildVersion: string | null },
): boolean {
  const versionCmp = compareNumericParts(
    parseNumericParts(candidate.version),
    parseNumericParts(installed.version),
  );
  if (versionCmp !== 0) return versionCmp > 0;
  if (!installed.buildVersion) return false;
  return (
    compareNumericParts(
      parseNumericParts(candidate.buildVersion),
      parseNumericParts(installed.buildVersion),
    ) > 0
  );
}

export function buildSideStoreDeepLink(sourceUrl: string): string {
  return `sidestore://source?url=${encodeURIComponent(sourceUrl)}`;
}

function parseReleaseEntry(value: unknown): SideStoreReleaseEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const version = trimNonEmpty(record.version);
  const buildVersion = trimNonEmpty(record.buildVersion);
  const downloadURL = trimNonEmpty(record.downloadURL);
  if (!version || !buildVersion || !downloadURL) return null;
  if (!/^https:\/\//i.test(downloadURL)) return null;
  return {
    version,
    buildVersion,
    localizedDescription: trimNonEmpty(record.localizedDescription) ?? "",
    downloadURL,
  };
}

export function parseSideStoreUpdateResponse(
  payload: unknown,
  options: {
    readonly bundleIdentifier: string;
    readonly currentVersion: string;
    readonly currentBuildVersion: string | null;
    readonly sourceUrl: string;
  },
): SideStoreUpdateCheckResult {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("SideStore source payload is invalid.");
  }
  const apps = (payload as Record<string, unknown>).apps;
  if (!Array.isArray(apps)) {
    throw new Error("SideStore source does not list any apps.");
  }
  const app = apps.find(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as Record<string, unknown>).bundleIdentifier === options.bundleIdentifier,
  );
  if (!app || !Array.isArray(app.versions)) {
    throw new Error("App entry was not found in the SideStore source.");
  }
  const releases = app.versions
    .map(parseReleaseEntry)
    .filter((entry): entry is SideStoreReleaseEntry => entry !== null)
    .sort((a, b) => compareSideStoreRelease(b, a));
  const latest = releases[0];
  if (!latest) {
    throw new Error("No valid iOS releases were found in the SideStore source.");
  }
  if (
    isNewerSideStoreRelease(latest, {
      version: options.currentVersion,
      buildVersion: options.currentBuildVersion,
    })
  ) {
    return {
      status: "available",
      latestVersion: latest.version,
      latestBuildVersion: latest.buildVersion,
      releaseNotes: latest.localizedDescription,
      downloadUrl: latest.downloadURL,
      sideStoreUrl: buildSideStoreDeepLink(options.sourceUrl),
    };
  }
  return {
    status: "current",
    latestVersion: latest.version,
    latestBuildVersion: latest.buildVersion,
  };
}

export function resolveSideStoreConfig(): SideStoreConfig | null {
  if (Platform.OS !== "ios") return null;
  const extra = Constants.expoConfig?.extra as
    | {
        readonly iosPersonalTeamBuild?: unknown;
        readonly sidestore?: { readonly sourceUrl?: unknown };
      }
    | undefined;
  if (extra?.iosPersonalTeamBuild !== true) return null;
  const sourceUrl = trimNonEmpty(extra.sidestore?.sourceUrl);
  const bundleIdentifier = trimNonEmpty(Constants.expoConfig?.ios?.bundleIdentifier);
  if (!sourceUrl || !bundleIdentifier || !/^https:\/\//i.test(sourceUrl)) return null;
  return { bundleIdentifier, sourceUrl };
}

export function isSideStoreUpdateCheckAvailable(): boolean {
  return resolveSideStoreConfig() !== null;
}

export async function checkSideStoreUpdate(options?: {
  readonly config?: SideStoreConfig;
  readonly currentVersion?: string;
  readonly currentBuildVersion?: string | null;
  readonly fetchImpl?: typeof fetch;
}): Promise<SideStoreUpdateCheckResult> {
  const config = options?.config ?? resolveSideStoreConfig();
  if (!config) {
    throw new Error("SideStore updates are not configured for this build.");
  }
  const fetchImpl = options?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SIDESTORE_FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(config.sourceUrl, {
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "User-Agent": "zxcz-client",
        "Accept-Language": "en-US",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload: unknown = await response.json();
    return parseSideStoreUpdateResponse(payload, {
      bundleIdentifier: config.bundleIdentifier,
      currentVersion: options?.currentVersion ?? Constants.expoConfig?.version ?? "0.0.0",
      currentBuildVersion: options?.currentBuildVersion ?? Application.nativeBuildVersion ?? null,
      sourceUrl: config.sourceUrl,
    });
  } finally {
    clearTimeout(timeout);
  }
}

export async function openSideStoreUpdate(
  update: Extract<SideStoreUpdateCheckResult, { readonly status: "available" }>,
): Promise<boolean> {
  try {
    const canOpenSideStore = await Linking.canOpenURL(update.sideStoreUrl);
    if (canOpenSideStore) {
      await Linking.openURL(update.sideStoreUrl);
      return true;
    }
  } catch {
    // Fall back to opening the HTTPS release asset when SideStore's URL scheme is unavailable.
  }
  try {
    await Linking.openURL(update.downloadUrl);
    return true;
  } catch {
    return false;
  }
}
