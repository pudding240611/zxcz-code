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
  expect(config.scheme).toEqual([expect.stringMatching(/^zxcz-code(?:-dev|-preview)?$/), "t3code"]);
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
