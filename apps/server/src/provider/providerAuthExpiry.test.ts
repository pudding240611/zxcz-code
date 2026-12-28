import { describe, expect, it } from "vite-plus/test";
import { isProviderAuthExpiredError, isProviderAuthExpiredMessage } from "./providerAuthExpiry.ts";

describe("isProviderAuthExpiredMessage", () => {
  it("detects explicit revoked, expired, and 401 auth errors", () => {
    for (const message of [
      "Your refresh token was revoked. Please log in again.",
      "OAuth error: invalid_grant",
      "refresh_token_reused",
      "refresh_token_expired",
      "HTTP 401 Unauthorized",
      "authentication_error: OAuth token has expired",
      "Codex authentication expired or was revoked. Re-authenticate to refresh credentials.",
    ]) {
      expect(isProviderAuthExpiredMessage(message)).toBe(true);
    }
  });

  it("ignores 403, 5xx gateway, usage-permission, and transient network errors", () => {
    for (const message of [
      undefined,
      null,
      "",
      "   ",
      "Codex did not answer the usage request.",
      "HTTP 403 Forbidden: unauthorized for usage",
      "HTTP 503 Service Unavailable: please sign in again later",
      "502 Bad Gateway",
      "HTTP 429 Too Many Requests",
      "unauthorized for usage endpoint",
      "ECONNRESET",
    ]) {
      expect(isProviderAuthExpiredMessage(message)).toBe(false);
    }
  });
});

describe("isProviderAuthExpiredError", () => {
  it("extracts nested auth expiration signals and prioritizes explicit inner 403/429/5xx status codes", () => {
    expect(
      isProviderAuthExpiredError({
        code: -32603,
        message: "Internal error",
        cause: new Error("OAuth error: refresh token was revoked"),
      }),
    ).toBe(true);
    expect(isProviderAuthExpiredError({ status: 401, message: "Request failed" })).toBe(true);
    expect(isProviderAuthExpiredError({ status: 403, message: "unauthorized" })).toBe(false);
    expect(isProviderAuthExpiredError({ status: 503, message: "invalid_grant" })).toBe(false);
    expect(isProviderAuthExpiredError({ message: "Unauthorized", data: { status: 403 } })).toBe(
      false,
    );
    expect(isProviderAuthExpiredError({ message: "Unauthorized", response: { status: 503 } })).toBe(
      false,
    );
    expect(isProviderAuthExpiredError({ message: "Unauthorized", data: { status: 429 } })).toBe(
      false,
    );
  });
});
