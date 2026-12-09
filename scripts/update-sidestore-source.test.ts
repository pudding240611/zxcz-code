import { describe, expect, it } from "vite-plus/test";
import { upsertSideStoreSource } from "./update-sidestore-source.ts";

describe("upsertSideStoreSource", () => {
  it("creates a valid SideStore v2 source for zxcz Code and sorts/deduplicates versions", () => {
    const first = upsertSideStoreSource(null, {
      repo: "pudding240611/zxcz-code",
      version: "2.4.0",
      buildVersion: "1",
      date: "2026-12-04T12:00:00.123Z",
      localizedDescription: "Initial SideStore test build",
      downloadURL:
        "https://github.com/pudding240611/zxcz-code/releases/download/ios-v2.4.0-b1/zxcz-code-2.4.0-b1-ios-sidestore.ipa",
      size: 42_000_000,
      sha256: "abc123",
    });

    expect(first.version).toBe(2);
    expect(first.name).toBe("zxcz Code");
    expect(first.identifier).toBe("de.zxcz.code.sidestore");
    expect(first.website).toBe("https://zxcz.de/");
    expect(first.iconURL).toBe(
      "https://raw.githubusercontent.com/pudding240611/zxcz-code/sidestore/icon.png",
    );
    expect(first.sourceURL).toBe(
      "https://raw.githubusercontent.com/pudding240611/zxcz-code/sidestore/source.json",
    );
    expect(first.apps).toHaveLength(1);
    expect(first.apps[0]?.bundleIdentifier).toBe("de.zxcz.code");
    expect(first.apps[0]?.appPermissions.entitlements).toEqual(["keychain-access-groups"]);
    expect(first.apps[0]?.appPermissions.privacy.NSFaceIDUsageDescription).toBeTruthy();
    expect(first.apps[0]?.versions).toEqual([
      {
        version: "2.4.0",
        buildVersion: "1",
        date: "2026-12-04T12:00:00Z",
        localizedDescription: "Initial SideStore test build",
        downloadURL:
          "https://github.com/pudding240611/zxcz-code/releases/download/ios-v2.4.0-b1/zxcz-code-2.4.0-b1-ios-sidestore.ipa",
        size: 42_000_000,
        sha256: "abc123",
        minOSVersion: "26.0",
      },
    ]);

    const second = upsertSideStoreSource(first, {
      repo: "pudding240611/zxcz-code",
      version: "2.4.0",
      buildVersion: "10",
      date: "2026-12-05T12:00:00.000Z",
      localizedDescription: "Tenth build",
      downloadURL:
        "https://github.com/pudding240611/zxcz-code/releases/download/ios-v2.4.0-b10/zxcz-code-2.4.0-b10-ios-sidestore.ipa",
      size: 43_000_000,
      sha256: "def456",
    });
    expect(second.apps[0]?.versions.map((v) => `${v.version}+${v.buildVersion}`)).toEqual([
      "2.4.0+10",
      "2.4.0+1",
    ]);

    // Backfilling an older version/build stays sorted below newer releases.
    const backfilled = upsertSideStoreSource(second, {
      repo: "pudding240611/zxcz-code",
      version: "2.4.0",
      buildVersion: "2",
      date: "2026-12-06T12:00:00Z",
      localizedDescription: "Backfilled build 2",
      downloadURL:
        "https://github.com/pudding240611/zxcz-code/releases/download/ios-v2.4.0-b2/zxcz-code-2.4.0-b2-ios-sidestore.ipa",
      size: 42_500_000,
      sha256: "mid222",
      appPermissions: {
        entitlements: ["keychain-access-groups"],
        privacy: {
          NSMicrophoneUsageDescription: "Custom mic prompt",
        },
      },
    });
    expect(backfilled.apps[0]?.versions.map((v) => `${v.version}+${v.buildVersion}`)).toEqual([
      "2.4.0+10",
      "2.4.0+2",
      "2.4.0+1",
    ]);
    expect(backfilled.apps[0]?.appPermissions.privacy).toEqual({
      NSMicrophoneUsageDescription: "Custom mic prompt",
    });

    // Re-publishing build 10 updates it in place rather than duplicating.
    const replaced = upsertSideStoreSource(backfilled, {
      repo: "pudding240611/zxcz-code",
      version: "2.4.0",
      buildVersion: "10",
      date: "2026-12-05T13:00:00.999Z",
      localizedDescription: "Tenth build (rebuilt)",
      downloadURL:
        "https://github.com/pudding240611/zxcz-code/releases/download/ios-v2.4.0-b10/zxcz-code-2.4.0-b10-ios-sidestore.ipa",
      size: 43_500_000,
      sha256: "fff999",
    });
    expect(replaced.apps[0]?.versions.map((v) => `${v.version}+${v.buildVersion}`)).toEqual([
      "2.4.0+10",
      "2.4.0+2",
      "2.4.0+1",
    ]);
    expect(replaced.apps[0]?.versions[0]?.sha256).toBe("fff999");
    expect(replaced.apps[0]?.versions[0]?.date).toBe("2026-12-05T13:00:00Z");
  });
});
