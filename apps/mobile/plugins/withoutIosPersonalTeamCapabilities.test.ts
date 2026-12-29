import type { ExportedConfig } from "expo/config-plugins";
import { describe, expect, it } from "vite-plus/test";

import withoutIosPersonalTeamCapabilities from "./withoutIosPersonalTeamCapabilities.cjs";

describe("withoutIosPersonalTeamCapabilities", () => {
  it("strips paid-only iOS entitlements while preserving single-App-ID keychain access", async () => {
    const config: ExportedConfig = withoutIosPersonalTeamCapabilities({
      name: "zxcz Code",
      slug: "zxcz-code",
    });
    const entitlementsMod = config.mods?.ios?.entitlements;
    expect(entitlementsMod).toBeTypeOf("function");

    const result = await entitlementsMod!({
      name: "zxcz Code",
      slug: "zxcz-code",
      modRequest: {
        projectRoot: "/tmp/zxcz",
        platformProjectRoot: "/tmp/zxcz/ios",
        modName: "entitlements",
        platform: "ios",
        introspect: false,
      },
      modResults: {
        "keychain-access-groups": ["$(AppIdentifierPrefix)de.zxcz.code"],
        "aps-environment": "production",
        "com.apple.developer.applesignin": ["Default"],
        "com.apple.security.application-groups": ["group.de.zxcz.code"],
      },
      modRawConfig: { name: "zxcz Code", slug: "zxcz-code" },
    });

    expect(result.modResults).toEqual({
      "keychain-access-groups": ["$(AppIdentifierPrefix)de.zxcz.code"],
    });
  });
});
