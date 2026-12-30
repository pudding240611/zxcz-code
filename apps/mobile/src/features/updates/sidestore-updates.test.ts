import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-application", () => ({
  nativeBuildVersion: "9",
}));
vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      version: "2.4.3",
      ios: { bundleIdentifier: "de.zxcz.code" },
      extra: {
        iosPersonalTeamBuild: true,
        sidestore: {
          sourceUrl:
            "https://raw.githubusercontent.com/pudding240611/zxcz-code/sidestore/source.json",
        },
      },
    },
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Linking: {
    canOpenURL: vi.fn(),
    openURL: vi.fn(),
  },
}));

import {
  buildSideStoreDeepLink,
  checkSideStoreUpdate,
  isNewerSideStoreRelease,
  parseSideStoreUpdateResponse,
} from "./sidestore-updates";

const SOURCE_URL =
  "https://raw.githubusercontent.com/pudding240611/zxcz-code/sidestore/source.json";

describe("sidestore-updates", () => {
  it("compares semantic versions and numeric build numbers", () => {
    expect(
      isNewerSideStoreRelease(
        { version: "2.5.0", buildVersion: "1" },
        { version: "2.4.3", buildVersion: "9" },
      ),
    ).toBe(true);
    expect(
      isNewerSideStoreRelease(
        { version: "2.4.3", buildVersion: "10" },
        { version: "2.4.3", buildVersion: "9" },
      ),
    ).toBe(true);
    expect(
      isNewerSideStoreRelease(
        { version: "2.4.3", buildVersion: "9" },
        { version: "2.4.3", buildVersion: "9" },
      ),
    ).toBe(false);
    expect(
      isNewerSideStoreRelease(
        { version: "2.4.2", buildVersion: "99" },
        { version: "2.4.3", buildVersion: "9" },
      ),
    ).toBe(false);
  });

  it("picks the newest valid release for the matching bundle ID", () => {
    const result = parseSideStoreUpdateResponse(
      {
        version: 2,
        apps: [
          {
            bundleIdentifier: "de.zxcz.code",
            versions: [
              {
                version: "2.4.3",
                buildVersion: "9",
                localizedDescription: "Old release",
                downloadURL:
                  "https://github.com/pudding240611/zxcz-code/releases/download/old/app.ipa",
              },
              {
                version: "2.5.0",
                buildVersion: "12",
                localizedDescription: "Remote workspace & SideStore updates",
                downloadURL:
                  "https://github.com/pudding240611/zxcz-code/releases/download/new/app.ipa",
              },
            ],
          },
        ],
      },
      {
        bundleIdentifier: "de.zxcz.code",
        currentVersion: "2.4.3",
        currentBuildVersion: "9",
        sourceUrl: SOURCE_URL,
      },
    );

    expect(result).toEqual({
      status: "available",
      latestVersion: "2.5.0",
      latestBuildVersion: "12",
      releaseNotes: "Remote workspace & SideStore updates",
      downloadUrl: "https://github.com/pudding240611/zxcz-code/releases/download/new/app.ipa",
      sideStoreUrl: buildSideStoreDeepLink(SOURCE_URL),
    });
  });

  it("returns current when installed build matches or exceeds source", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          version: 2,
          apps: [
            {
              bundleIdentifier: "de.zxcz.code",
              versions: [
                {
                  version: "2.4.3",
                  buildVersion: "9",
                  localizedDescription: "Current build",
                  downloadURL:
                    "https://github.com/pudding240611/zxcz-code/releases/download/cur/app.ipa",
                },
              ],
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const result = await checkSideStoreUpdate({
      config: { bundleIdentifier: "de.zxcz.code", sourceUrl: SOURCE_URL },
      currentVersion: "2.4.3",
      currentBuildVersion: "9",
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      SOURCE_URL,
      expect.objectContaining({
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "User-Agent": "zxcz-client",
          "Accept-Language": "en-US",
        },
      }),
    );
    expect(result).toEqual({
      status: "current",
      latestVersion: "2.4.3",
      latestBuildVersion: "9",
    });
  });
});
