import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildHostedPairingUrl,
  configuredHostedAppUrl,
  isHostedStaticApp,
  hasHostedPairingRequest,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("keeps web share links on the self-hosted origin without treating it as a static build", () => {
    vi.stubGlobal("window", { location: new URL("https://workspace.example/threads") });
    expect(configuredHostedAppUrl()).toBe("https://workspace.example");
    expect(isHostedStaticApp()).toBe(false);
  });

  it("uses direct pairing in a desktop shell with no hosted override", () => {
    vi.stubGlobal("window", { location: new URL("zxcz-code://app") });
    expect(configuredHostedAppUrl()).toBeUndefined();
    expect(buildHostedPairingUrl({ host: "https://dev.example", token: "pair" })).toBe(
      "https://dev.example/pair#token=pair",
    );
  });

  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });

  it("prefers hash tokens so generated hosted links do not put credentials in search params", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    const url = new URL(
      buildHostedPairingUrl({
        host: "https://backend.example.com:3773",
        token: "pairing-token",
        label: "Workstation",
      }),
    );

    expect(url.origin).toBe("https://preview.t3.codes");
    expect(url.pathname).toBe("/pair");
    expect(url.searchParams.get("host")).toBe("https://backend.example.com:3773");
    expect(url.searchParams.get("label")).toBe("Workstation");
    expect(url.searchParams.has("token")).toBe(false);
    expect(url.hash).toBe("#token=pairing-token");
  });
});
