import { describe, expect, it } from "vite-plus/test";

import { resolveFloatingTabsEnvFlag } from "./androidNavigationStyle";

describe("resolveFloatingTabsEnvFlag", () => {
  it("gives explicit EXPO_PUBLIC_ZXCZ_FLOATING_TABS precedence over legacy EXPO_PUBLIC_T3_FLOATING_TABS", () => {
    expect(
      resolveFloatingTabsEnvFlag({
        EXPO_PUBLIC_ZXCZ_FLOATING_TABS: "0",
        EXPO_PUBLIC_T3_FLOATING_TABS: "1",
      }),
    ).toBe(false);
    expect(
      resolveFloatingTabsEnvFlag({
        EXPO_PUBLIC_ZXCZ_FLOATING_TABS: "1",
        EXPO_PUBLIC_T3_FLOATING_TABS: "0",
      }),
    ).toBe(true);
  });

  it("falls back to legacy EXPO_PUBLIC_T3_FLOATING_TABS when the new variable is unset or blank", () => {
    expect(resolveFloatingTabsEnvFlag({ EXPO_PUBLIC_T3_FLOATING_TABS: "1" })).toBe(true);
    expect(
      resolveFloatingTabsEnvFlag({
        EXPO_PUBLIC_ZXCZ_FLOATING_TABS: "   ",
        EXPO_PUBLIC_T3_FLOATING_TABS: "1",
      }),
    ).toBe(true);
    expect(resolveFloatingTabsEnvFlag({})).toBe(false);
  });
});
