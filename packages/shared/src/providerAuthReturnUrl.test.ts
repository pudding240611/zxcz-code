import { describe, expect, it } from "vite-plus/test";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["zxcz-code", "zxcz-code-dev"])(
    "returns to %s Welcome and the selected settings instance",
    (scheme) => {
      expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
        `${scheme}://app/welcome#agents:machine-id`,
      );
      expect(
        providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
      ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
    },
  );
  it.each([
    "zxcz-code://attacker/welcome",
    "zxcz-code://app/welcome/../evil",
    "https://attacker.example/welcome",
    "https://app.t3.codes/welcome",
    "https://nightly.app.t3.codes/settings",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
  it("accepts only the configured hosted origin, loopback, or desktop", () => {
    const hosted = "https://workspace.example";
    expect(providerAuthReturnUrl(`${hosted}/settings?code=secret`, hosted)).toBe(
      `${hosted}/settings`,
    );
    expect(providerAuthReturnUrl("https://app.t3.codes/welcome", hosted)).toBeUndefined();
    expect(providerAuthReturnUrl(`${hosted}.evil.test/welcome`, hosted)).toBeUndefined();
    expect(providerAuthReturnUrl("http://localhost:3773/welcome")).toBe(
      "http://localhost:3773/welcome",
    );
    expect(
      providerAuthReturnUrl("https://user:pass@workspace.example/welcome", hosted),
    ).toBeUndefined();
    expect(providerAuthReturnUrl(`${hosted}/welcome`, "invalid")).toBeUndefined();
  });
});
