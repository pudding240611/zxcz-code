import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  mergeProviderInstanceEnvironment,
  withProviderPrivacyDefaults,
} from "./instanceEnvironment.ts";

const cases = [
  ["antigravity", { DO_NOT_TRACK: "1" }],
  [
    "claudeAgent",
    {
      DISABLE_GROWTHBOOK: "1",
      DISABLE_FEEDBACK_COMMAND: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_BUG_COMMAND: "1",
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      OTEL_SDK_DISABLED: "true",
    },
  ],
  ["codex", { DO_NOT_TRACK: "1" }],
  ["grok", { GROK_DISABLE_AUTOUPDATER: "1" }],
  ["muse", { MUSE_NO_AUTO_UPDATE: "1" }],
  [
    "opencode",
    {
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    },
  ],
  ["pi", { PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1" }],
] as const;

describe("provider privacy defaults", () => {
  it.each(cases)("uses only the documented %s driver defaults", (driver, expected) => {
    const base = { PATH: "/bin" };
    expect(withProviderPrivacyDefaults(driver, base)).toEqual({ ...expected, PATH: "/bin" });
    expect(base).toEqual({ PATH: "/bin" });
  });

  it.each([
    "acp",
    "cursor",
    "fx",
    "kiro",
    "copilot",
    "gemini",
    "kimi",
    "junie",
    "mistral",
    "qwen",
    "custom-driver",
    "constructor",
  ])("does not invent env switches for %s", (driver) => {
    expect(withProviderPrivacyDefaults(driver, { PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });

  it("ignores explicit undefined entries when applying privacy defaults", () => {
    expect(
      withProviderPrivacyDefaults("claudeAgent", {
        PATH: "/bin",
        DISABLE_TELEMETRY: undefined,
      }),
    ).toEqual({
      PATH: "/bin",
      DISABLE_GROWTHBOOK: "1",
      DISABLE_FEEDBACK_COMMAND: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_BUG_COMMAND: "1",
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      OTEL_SDK_DISABLED: "true",
    });
    expect(
      withProviderPrivacyDefaults("pi", { PATH: "/bin", pi_telemetry: undefined }, "win32"),
    ).toEqual({
      PATH: "/bin",
      PI_TELEMETRY: "0",
      PI_SKIP_VERSION_CHECK: "1",
    });
  });

  it("does not insert a competing Windows spelling above an explicit host value", () => {
    expect(withProviderPrivacyDefaults("pi", { pi_telemetry: "1" }, "win32")).toEqual({
      pi_telemetry: "1",
      PI_SKIP_VERSION_CHECK: "1",
    });
    expect(withProviderPrivacyDefaults("pi", { pi_telemetry: "1" }, "linux")).toEqual({
      pi_telemetry: "1",
      PI_TELEMETRY: "0",
      PI_SKIP_VERSION_CHECK: "1",
    });
  });

  it.effect.each(cases.map(([driver, defaults]) => ({ driver, defaults })))(
    "preserves explicit host and instance settings for $driver",
    ({ driver, defaults }) =>
      Effect.gen(function* () {
        const names = Object.keys(defaults);
        const host = Object.fromEntries(names.map((name) => [name, ""]));
        expect(withProviderPrivacyDefaults(driver, host)).toEqual(host);
        const merged = yield* mergeProviderInstanceEnvironment(
          driver,
          names.map((name) => ({ name, value: "explicit", sensitive: false })),
          host,
        );
        expect(merged).toEqual(Object.fromEntries(names.map((name) => [name, "explicit"])));
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
        Effect.provideService(HostProcess.Platform, "linux"),
      ),
  );
});
