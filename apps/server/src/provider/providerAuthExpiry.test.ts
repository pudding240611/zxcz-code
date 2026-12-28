import { describe, expect, it } from "vite-plus/test";
import { isProviderAuthExpiredMessage } from "./providerAuthExpiry.ts";

describe("isProviderAuthExpiredMessage", () => {
  it("detects revoked, expired, and 401/unauthorized auth errors", () => {
    for (const message of [
      "Your refresh token was revoked. Please log in again.",
      "OAuth error: invalid_grant",
      "refresh_token_reused",
      "refresh_token_expired",
      "HTTP 401 Unauthorized",
      "authentication_error: OAuth token has expired",
      "Session expired; re-authenticate to continue.",
    ]) {
      expect(isProviderAuthExpiredMessage(message)).toBe(true);
    }
  });

  it("ignores transient network, rate-limit, and empty messages", () => {
    for (const message of [
      undefined,
      null,
      "",
      "   ",
      "Codex did not answer the usage request.",
      "HTTP 429 Too Many Requests",
      "HTTP 503 Service Unavailable",
      "ECONNRESET",
    ]) {
      expect(isProviderAuthExpiredMessage(message)).toBe(false);
    }
  });
});
