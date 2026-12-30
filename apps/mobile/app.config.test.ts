import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { AndroidConfig, IOSConfig, type ExportedConfig, withPlugins } from "expo/config-plugins";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ ...process.env }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "de.zxcz.code"],
  ["development", "de.zxcz.code.dev"],
  ["preview", "de.zxcz.code.preview"],
  ["production", "de.zxcz.code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  expect(config.scheme).toMatch(/^zxcz-code(?:-dev|-preview)?$/);
  expect(config.plugins).toContainEqual([
    "./plugins/withLegacyUrlSchemes.cjs",
    { schemes: ["t3code"] },
  ]);
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.android?.intentFilters).toBeUndefined();
  expect(config.updates?.enabled).toBe(false);
  expect(config.updates?.url).toBeUndefined();
});

it("keeps u.expo.dev OTA checks disabled by default even when an EAS project id is configured", async () => {
  const projectId = "ca714bcc-57fb-46dc-97d6-742e8f129265";
  vi.stubEnv("ZXCZ_CODE_EAS_PROJECT_ID", projectId);
  const config = await loadConfig("production");
  expect(config.updates?.enabled).toBe(false);
  expect(config.updates?.checkAutomatically).toBe("NEVER");
  expect(config.updates?.url).toBeUndefined();
  expect(config.extra?.eas.projectId).toBe(projectId);
});

it("enables fork over-the-air updates only when explicitly opted in", async () => {
  const projectId = "ca714bcc-57fb-46dc-97d6-742e8f129265";
  vi.stubEnv("ZXCZ_CODE_EAS_PROJECT_ID", projectId);
  vi.stubEnv("ZXCZ_MOBILE_UPDATES_ENABLED", "1");
  const config = await loadConfig("production");
  expect(config.updates?.enabled).toBe(true);
  expect(config.updates?.checkAutomatically).toBe("ON_LOAD");
  expect(config.updates?.url).toBe(`https://u.expo.dev/${projectId}`);
  expect(config.extra?.eas.projectId).toBe(projectId);
});

it.each(["de.zxcz.code", "com.example.zxcz.personal"])(
  "configures single-App-ID SideStore metadata for iOS Personal Team bundle ID %s",
  async (bundleId) => {
    vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", undefined);
    vi.stubEnv("ZXCZ_IOS_PERSONAL_TEAM", "1");
    vi.stubEnv("ZXCZ_IOS_PERSONAL_TEAM_BUNDLE_ID", bundleId);
    vi.stubEnv("ZXCZ_MOBILE_UPDATES_ENABLED", "0");
    const config = await loadConfig("production");
    expect(config.ios?.bundleIdentifier).toBe(bundleId);
    expect(config.ios?.entitlements).toEqual({
      "keychain-access-groups": [`$(AppIdentifierPrefix)${bundleId}`],
    });
    expect(config.ios?.infoPlist?.NSFaceIDUsageDescription).toBe(
      "Allow zxcz Code to access your Face ID biometric data.",
    );
    expect(config.extra?.iosPersonalTeamBuild).toBe(true);
    expect(config.extra?.sidestore?.sourceUrl).toBe(
      "https://raw.githubusercontent.com/pudding240611/zxcz-code/sidestore/source.json",
    );
    expect(config.updates?.enabled).toBe(false);
    expect(
      config.plugins?.some((plugin) =>
        Array.isArray(plugin) ? plugin[0] === "@clerk/expo" : plugin === "@clerk/expo",
      ),
    ).toBe(false);
    expect(
      config.plugins?.some((plugin) =>
        Array.isArray(plugin) ? plugin[0] === "expo-widgets" : plugin === "expo-widgets",
      ),
    ).toBe(false);
    const sharingPlugin = config.plugins?.find(
      (plugin): plugin is [string, { ios?: { enabled?: boolean } }] =>
        Array.isArray(plugin) && plugin[0] === "expo-sharing",
    );
    expect(sharingPlugin?.[1]?.ios?.enabled).toBe(false);
    expect(config.plugins).toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
    expect(config.plugins).toContain("./plugins/withAndroidClerkPackagingCompat.cjs");
  },
);

it.each([undefined, "", "   "])(
  "omits @clerk/expo and adds Android packaging compat when EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY=%j",
  async (value) => {
    vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", value);
    const config = await loadConfig("production");
    expect(
      config.plugins?.some((plugin) =>
        Array.isArray(plugin) ? plugin[0] === "@clerk/expo" : plugin === "@clerk/expo",
      ),
    ).toBe(false);
    expect(config.plugins).toContain("./plugins/withAndroidClerkPackagingCompat.cjs");
  },
);

it("includes @clerk/expo and omits the compat plugin when EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY is set", async () => {
  vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_test_example");
  const config = await loadConfig("production");
  expect(
    config.plugins?.some((plugin) =>
      Array.isArray(plugin) ? plugin[0] === "@clerk/expo" : plugin === "@clerk/expo",
    ),
  ).toBe(true);
  expect(config.plugins).not.toContain("./plugins/withAndroidClerkPackagingCompat.cjs");
});

it("hardens iOS ATS to local networking, disables Expo telemetry, and declares zero-tracking privacy manifests", async () => {
  const config = await loadConfig("production");
  expect(process.env.EXPO_NO_TELEMETRY).toBe("1");
  expect(config.ios?.infoPlist?.NSAppTransportSecurity).toEqual({
    NSAllowsLocalNetworking: true,
  });
  expect(config.ios?.privacyManifests).toEqual({
    NSPrivacyTracking: false,
    NSPrivacyTrackingDomains: [],
    NSPrivacyCollectedDataTypes: [],
    NSPrivacyAccessedAPITypes: [
      {
        NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
        NSPrivacyAccessedAPITypeReasons: ["CA92.1"],
      },
      {
        NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp",
        NSPrivacyAccessedAPITypeReasons: ["C617.1"],
      },
      {
        NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategorySystemBootTime",
        NSPrivacyAccessedAPITypeReasons: ["35F9.1"],
      },
      {
        NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryDiskSpace",
        NSPrivacyAccessedAPITypeReasons: ["E174.1"],
      },
    ],
  });
});

it("keeps expo-sharing on a single primary string scheme while registering the legacy t3code alias on the host app", async () => {
  const config = await loadConfig("production");
  expect(typeof config.scheme).toBe("string");
  expect(config.scheme).toBe("zxcz-code");

  const legacyPluginEntry = config.plugins?.find(
    (entry): entry is [string, { readonly schemes?: ReadonlyArray<string> }] =>
      Array.isArray(entry) && entry[0] === "./plugins/withLegacyUrlSchemes.cjs",
  );
  expect(legacyPluginEntry).toEqual([
    "./plugins/withLegacyUrlSchemes.cjs",
    { schemes: ["t3code"] },
  ]);

  // Evaluate both expo-sharing and withLegacyUrlSchemes through Expo's real plugin pipeline.
  const sharingEntry = config.plugins?.find(
    (entry): entry is [string, Record<string, unknown>] =>
      Array.isArray(entry) && entry[0] === "expo-sharing",
  );
  expect(sharingEntry).toBeDefined();

  const evaluated: ExportedConfig = withPlugins(
    {
      ...structuredClone(config),
      _internal: { projectRoot: import.meta.dirname },
    } as ExportedConfig,
    [sharingEntry!, legacyPluginEntry!],
  );

  // Host app registers both primary variant.scheme and legacy "t3code" on iOS and Android.
  const baseInfoPlist = IOSConfig.Scheme.setScheme(config, {});
  const iosPlistResult = await evaluated.mods!.ios!.infoPlist!({
    ...evaluated,
    modRequest: {
      projectRoot: "/tmp/zxcz",
      platformProjectRoot: "/tmp/zxcz/ios",
      modName: "infoPlist",
      platform: "ios",
      introspect: false,
    },
    modResults: baseInfoPlist,
    modRawConfig: config,
  });
  const iosSchemes = IOSConfig.Scheme.getSchemesFromPlist(iosPlistResult.modResults);
  expect(iosSchemes).toContain("zxcz-code");
  expect(iosSchemes).toContain("t3code");

  const baseManifest = {
    manifest: {
      $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
      queries: [],
      application: [
        {
          $: { "android:name": ".MainApplication" },
          activity: [
            {
              $: { "android:name": ".MainActivity", "android:launchMode": "singleTask" },
              "intent-filter": [
                {
                  action: [{ $: { "android:name": "android.intent.action.VIEW" } }],
                  category: [
                    { $: { "android:name": "android.intent.category.DEFAULT" } },
                    { $: { "android:name": "android.intent.category.BROWSABLE" } },
                  ],
                  data: [],
                },
              ],
            },
          ],
        },
      ],
    },
  };
  const seededManifest = AndroidConfig.Scheme.setScheme(config, baseManifest);
  const androidManifestResult = await evaluated.mods!.android!.manifest!({
    ...evaluated,
    modRequest: {
      projectRoot: "/tmp/zxcz",
      platformProjectRoot: "/tmp/zxcz/android",
      modName: "manifest",
      platform: "android",
      introspect: false,
    },
    modResults: seededManifest,
    modRawConfig: config,
  });
  const androidSchemes = AndroidConfig.Scheme.getSchemesFromManifest(
    androidManifestResult.modResults,
  );
  expect(androidSchemes).toContain("zxcz-code");
  expect(androidSchemes).toContain("t3code");

  // expo-sharing must receive a single string scheme for both Android strings.xml and iOS extension Info.plist.
  const stringsResult = await evaluated.mods!.android!.strings!({
    ...evaluated,
    modRequest: {
      projectRoot: "/tmp/zxcz",
      platformProjectRoot: "/tmp/zxcz/android",
      modName: "strings",
      platform: "android",
      introspect: false,
    },
    modResults: { resources: { string: [] } },
    modRawConfig: config,
  });
  const shareSchemeEntry = stringsResult.modResults.resources.string?.find(
    (item) => item.$.name === "share_into_scheme",
  );
  expect(shareSchemeEntry?._).toBe("zxcz-code");

  const tempIosRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zxcz-sharing-ios-"));
  try {
    await evaluated.mods!.ios!.dangerous!({
      ...evaluated,
      modRequest: {
        projectRoot: tempIosRoot,
        platformProjectRoot: tempIosRoot,
        modName: "dangerous",
        platform: "ios",
        introspect: false,
      },
      modResults: undefined,
      modRawConfig: config,
    });
    const shareInfoPlistPath = NodePath.join(tempIosRoot, "expo-sharing-extension", "Info.plist");
    const shareInfoPlistXml = NodeFS.readFileSync(shareInfoPlistPath, "utf8");
    expect(shareInfoPlistXml).toMatch(
      /<key>MainTargetUrlScheme<\/key>\s*<string>zxcz-code<\/string>/,
    );
    expect(shareInfoPlistXml).not.toMatch(/<key>MainTargetUrlScheme<\/key>\s*<array>/);
  } finally {
    NodeFS.rmSync(tempIosRoot, { recursive: true, force: true });
  }
});
