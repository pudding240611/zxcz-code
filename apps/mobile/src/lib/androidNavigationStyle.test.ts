import { describe, expect, it } from "vite-plus/test";

import { resolveFloatingTabsEnvFlag } from "./androidNavigationStyle";

describe("resolveFloatingTabsEnvFlag", () => {
  it("gives explicit EXPO_PUBLIC_ZXCZ_FLOATING_TABS precedence over legacy EXPO_PUBLIC_T3_FLOATING_TABS", () => {
    expect(resolveFloatingTabsEnvFlag("0", "1")).toBe(false);
    expect(resolveFloatingTabsEnvFlag("1", "0")).toBe(true);
  });

  it("falls back to legacy EXPO_PUBLIC_T3_FLOATING_TABS when the new value is unset or blank", () => {
    expect(resolveFloatingTabsEnvFlag(undefined, "1")).toBe(true);
    expect(resolveFloatingTabsEnvFlag("   ", "1")).toBe(true);
    expect(resolveFloatingTabsEnvFlag(undefined, undefined)).toBe(false);
  });
});
