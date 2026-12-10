// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Standalone release CLI script for updating SideStore source.json.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface SideStoreVersionEntry {
  readonly version: string;
  readonly buildVersion: string;
  readonly date: string;
  readonly localizedDescription: string;
  readonly downloadURL: string;
  readonly size: number;
  readonly sha256?: string;
  readonly minOSVersion: string;
}

export interface SideStoreAppPermissions {
  readonly entitlements: ReadonlyArray<string>;
  readonly privacy: Readonly<Record<string, string>>;
}

export interface SideStoreAppEntry {
  readonly name: string;
  readonly bundleIdentifier: string;
  readonly developerName: string;
  readonly subtitle: string;
  readonly localizedDescription: string;
  readonly iconURL: string;
  readonly tintColor: string;
  readonly category: string;
  readonly versions: ReadonlyArray<SideStoreVersionEntry>;
  readonly appPermissions: SideStoreAppPermissions;
}

export interface SideStoreSourceDocument {
  readonly version: 2;
  readonly name: string;
  readonly identifier: string;
  readonly subtitle: string;
  readonly description: string;
  readonly iconURL: string;
  readonly website: string;
  readonly sourceURL: string;
  readonly tintColor: string;
  readonly featuredApps: ReadonlyArray<string>;
  readonly apps: ReadonlyArray<SideStoreAppEntry>;
  readonly news: ReadonlyArray<unknown>;
}

export interface UpsertSideStoreReleaseInput {
  readonly repo: string;
  readonly branch?: string;
  readonly iconURL?: string;
  readonly appName?: string;
  readonly bundleIdentifier?: string;
  readonly developerName?: string;
  readonly website?: string;
  readonly version: string;
  readonly buildVersion: string;
  readonly date: string;
  readonly localizedDescription: string;
  readonly downloadURL: string;
  readonly size: number;
  readonly sha256?: string;
  readonly minOSVersion?: string;
  readonly maxVersions?: number;
  readonly appPermissions?: {
    readonly entitlements?: ReadonlyArray<string>;
    readonly privacy?: Readonly<Record<string, string>>;
  };
}

const DEFAULT_APP_NAME = "zxcz Code";
const DEFAULT_BUNDLE_ID = "de.zxcz.code";
const DEFAULT_DEVELOPER_NAME = "zxcz";
const DEFAULT_WEBSITE = "https://zxcz.de/";
const DEFAULT_BRANCH = "sidestore";
const DEFAULT_MIN_OS_VERSION = "26.0";
const DEFAULT_MAX_VERSIONS = 20;

const DEFAULT_ENTITLEMENTS: ReadonlyArray<string> = ["keychain-access-groups"];

const DEFAULT_PRIVACY: Readonly<Record<string, string>> = {
  NSMicrophoneUsageDescription: "Allow zxcz Code to use your microphone for voice input.",
  NSCameraUsageDescription:
    "Allow zxcz Code to access your camera so you can scan pairing QR codes.",
  NSFaceIDUsageDescription: "Allow zxcz Code to access your Face ID biometric data.",
  NSLocalNetworkUsageDescription:
    "Allow zxcz Code to connect to zxcz Code servers on your local network or tailnet.",
  NSPhotoLibraryAddUsageDescription: "Allow zxcz Code to save images to your photo library.",
};

function normalizeSideStoreDate(raw: string): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid SideStore release date: ${raw}`);
  }
  return parsed.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parseNumericParts(value: string): ReadonlyArray<number> {
  return value.split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });
}

function compareNumericPartsDesc(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function compareSideStoreVersionsDesc(a: SideStoreVersionEntry, b: SideStoreVersionEntry): number {
  const versionCmp = compareNumericPartsDesc(
    parseNumericParts(a.version),
    parseNumericParts(b.version),
  );
  if (versionCmp !== 0) return versionCmp;

  const buildCmp = compareNumericPartsDesc(
    parseNumericParts(a.buildVersion),
    parseNumericParts(b.buildVersion),
  );
  if (buildCmp !== 0) return buildCmp;

  return b.date.localeCompare(a.date);
}

export function upsertSideStoreSource(
  existing: SideStoreSourceDocument | null,
  input: UpsertSideStoreReleaseInput,
): SideStoreSourceDocument {
  const branch = input.branch ?? DEFAULT_BRANCH;
  const appName = input.appName ?? DEFAULT_APP_NAME;
  const bundleIdentifier = input.bundleIdentifier ?? DEFAULT_BUNDLE_ID;
  const developerName = input.developerName ?? DEFAULT_DEVELOPER_NAME;
  const website = input.website ?? DEFAULT_WEBSITE;
  const minOSVersion = input.minOSVersion ?? DEFAULT_MIN_OS_VERSION;
  const maxVersions = input.maxVersions ?? DEFAULT_MAX_VERSIONS;
  const iconURL =
    input.iconURL ?? `https://raw.githubusercontent.com/${input.repo}/${branch}/icon.png`;
  const sourceURL = `https://raw.githubusercontent.com/${input.repo}/${branch}/source.json`;

  const nextVersion: SideStoreVersionEntry = {
    version: input.version,
    buildVersion: input.buildVersion,
    date: normalizeSideStoreDate(input.date),
    localizedDescription: input.localizedDescription,
    downloadURL: input.downloadURL,
    size: input.size,
    ...(input.sha256 ? { sha256: input.sha256 } : {}),
    minOSVersion,
  };

  const existingApps = existing?.apps ?? [];
  const existingApp = existingApps.find((entry) => entry.bundleIdentifier === bundleIdentifier);
  const previousVersions = (existingApp?.versions ?? []).filter(
    (entry) =>
      !(entry.version === nextVersion.version && entry.buildVersion === nextVersion.buildVersion),
  );
  const versions = [nextVersion, ...previousVersions]
    .toSorted(compareSideStoreVersionsDesc)
    .slice(0, maxVersions);

  const entitlements = input.appPermissions?.entitlements ?? DEFAULT_ENTITLEMENTS;
  const privacy = input.appPermissions?.privacy ?? DEFAULT_PRIVACY;

  const nextApp: SideStoreAppEntry = {
    name: appName,
    bundleIdentifier,
    developerName,
    subtitle: "Self-hosted coding agent workspace",
    localizedDescription:
      "Connect to your self-hosted zxcz Code servers, manage coding agents across isolated environments, and use custom OpenAI-compatible voice dictation on iOS.",
    iconURL,
    tintColor: "#09090B",
    category: "developer",
    versions,
    appPermissions: {
      entitlements: [...entitlements],
      privacy: { ...privacy },
    },
  };

  const otherApps = existingApps.filter((entry) => entry.bundleIdentifier !== bundleIdentifier);
  return {
    version: 2,
    name: appName,
    identifier: `${bundleIdentifier}.sidestore`,
    subtitle: "Self-hosted coding agent workspace",
    description:
      "Unsigned zxcz Code iOS builds for SideStore sideloading (free Apple ID compatible, single App ID).",
    iconURL,
    website,
    sourceURL,
    tintColor: "#09090B",
    featuredApps: [bundleIdentifier],
    apps: [nextApp, ...otherApps],
    news: existing?.news ?? [],
  };
}

function parseArgs(argv: ReadonlyArray<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token?.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value !== undefined && !value.startsWith("--")) {
      out[key] = value;
      i += 1;
    }
  }
  return out;
}

function requireArg(args: Record<string, string>, name: string): string {
  const value = args[name]?.trim();
  if (!value) {
    throw new Error(`Missing required argument --${name}`);
  }
  return value;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const sourceFile = requireArg(args, "source-file");
  const repo = requireArg(args, "repo");
  const version = requireArg(args, "version");
  const buildVersion = requireArg(args, "build-version");
  const downloadURL = requireArg(args, "download-url");
  const size = Number(requireArg(args, "size"));
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(`Invalid --size value: ${args.size ?? ""}`);
  }

  let existing: SideStoreSourceDocument | null = null;
  if (NodeFS.existsSync(sourceFile)) {
    const raw = NodeFS.readFileSync(sourceFile, "utf8");
    existing = JSON.parse(raw) as SideStoreSourceDocument;
  }

  let appPermissions: UpsertSideStoreReleaseInput["appPermissions"];
  if (args["permissions-file"]) {
    const rawPermissions = NodeFS.readFileSync(args["permissions-file"], "utf8");
    const parsedPermissions = JSON.parse(rawPermissions) as {
      entitlements?: ReadonlyArray<string>;
      privacy?: Readonly<Record<string, string>>;
    };
    appPermissions = {
      ...(Array.isArray(parsedPermissions.entitlements)
        ? { entitlements: parsedPermissions.entitlements }
        : {}),
      ...(parsedPermissions.privacy && typeof parsedPermissions.privacy === "object"
        ? { privacy: parsedPermissions.privacy }
        : {}),
    };
  }

  const next = upsertSideStoreSource(existing, {
    repo,
    ...(args.branch ? { branch: args.branch } : {}),
    ...(args["icon-url"] ? { iconURL: args["icon-url"] } : {}),
    ...(args["app-name"] ? { appName: args["app-name"] } : {}),
    ...(args["bundle-id"] ? { bundleIdentifier: args["bundle-id"] } : {}),
    ...(args.website ? { website: args.website } : {}),
    version,
    buildVersion,
    date: args.date ?? new Date().toISOString(),
    localizedDescription:
      args.notes?.trim() || `zxcz Code ${version} (build ${buildVersion}) for SideStore.`,
    downloadURL,
    size,
    ...(args.sha256 ? { sha256: args.sha256 } : {}),
    ...(args["min-os-version"] ? { minOSVersion: args["min-os-version"] } : {}),
    ...(appPermissions ? { appPermissions } : {}),
  });

  NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(sourceFile)), { recursive: true });
  NodeFS.writeFileSync(sourceFile, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  process.stdout.write(
    `Updated SideStore source at ${sourceFile} (${version} build ${buildVersion})\n`,
  );
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main();
}
