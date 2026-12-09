import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind } from "@t3tools/contracts";
import { resolveQuotaPolicy } from "./quotaPolicy.ts";

describe("quota acquisition policy", () => {
  it.each([undefined, "off", "local_estimate", "linked_source"])(
    "forbids Antigravity network and subprocess acquisition in mode %s",
    (quotaMode) => {
      const instance = {
        driver: ProviderDriverKind.make("antigravity"),
        ...(quotaMode === undefined ? {} : { quotaMode }),
      };
      expect(resolveQuotaPolicy(instance, true, "https://gateway.test")).toMatchObject({
        readNative: false,
        readLinked: false,
      });
    },
  );
  it("allows Antigravity native agy usage acquisition only when enabled and explicitly provider_reported", () => {
    const instance = {
      driver: ProviderDriverKind.make("antigravity"),
      quotaMode: "provider_reported",
    };
    expect(resolveQuotaPolicy(instance, true, "https://gateway.test")).toEqual({
      mode: "provider_reported",
      readNative: true,
      readLinked: false,
    });
    expect(resolveQuotaPolicy(instance, false, "https://gateway.test")).toEqual({
      mode: "provider_reported",
      readNative: false,
      readLinked: false,
    });
  });
  it("preserves default native and linked Codex while disabling unknown modes", () => {
    const driver = ProviderDriverKind.make("codex");
    expect(resolveQuotaPolicy({ driver }, true)).toEqual({
      mode: "provider_reported",
      readNative: true,
      readLinked: false,
    });
    expect(resolveQuotaPolicy({ driver }, true, "https://hub.test")).toEqual({
      mode: "linked_source",
      readNative: false,
      readLinked: true,
    });
    expect(resolveQuotaPolicy({ driver, quotaMode: "future" }, true)).toEqual({
      mode: "off",
      readNative: false,
      readLinked: false,
    });
    expect(resolveQuotaPolicy({ driver }, false).readNative).toBe(false);
  });
});
