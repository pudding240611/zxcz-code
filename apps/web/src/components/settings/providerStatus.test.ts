import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";

import {
  getProviderStatusKey,
  getProviderSummary,
  isProviderAuthExpiredMessage,
  isProviderReauthRequired,
} from "./providerStatus";

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    provider: "codex",
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "0.100.0",
    status: "ready",
    auth: { status: "authenticated", label: "ChatGPT Plus", email: "user@example.com" },
    checkedAt: "2026-12-28T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: { canAuthenticate: true, canInstall: false },
    ...overrides,
  } as ServerProvider;
}

describe("providerStatus auth expiration detection", () => {
  it("flags revoked/expired/401 messages and ignores transient errors", () => {
    expect(isProviderAuthExpiredMessage("refresh token was revoked")).toBe(true);
    expect(isProviderAuthExpiredMessage("OAuth error: invalid_grant")).toBe(true);
    expect(isProviderAuthExpiredMessage("HTTP 401 Unauthorized")).toBe(true);
    expect(isProviderAuthExpiredMessage("token expired")).toBe(true);
    expect(isProviderAuthExpiredMessage("HTTP 429 Too Many Requests")).toBe(false);
    expect(isProviderAuthExpiredMessage("Request timed out")).toBe(false);
  });

  it("switches status to error and re-authentication required when usageLimits reports revoked token", () => {
    const provider = makeProvider({
      status: "ready",
      auth: { status: "authenticated", label: "ChatGPT Plus", email: "user@example.com" },
      usageLimits: {
        checkedAt: "2026-12-28T00:00:00.000Z",
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "Your refresh token was revoked. Please log in again.",
        },
      },
    });

    expect(isProviderReauthRequired(provider)).toBe(true);
    expect(getProviderStatusKey(provider)).toBe("error");
    const summary = getProviderSummary(provider);
    expect(summary.headline).toBe("Re-authentication required · ChatGPT Plus");
    expect(summary.detail).toContain("refresh token was revoked");
  });

  it("keeps healthy authenticated providers ready", () => {
    const provider = makeProvider();
    expect(isProviderReauthRequired(provider)).toBe(false);
    expect(getProviderStatusKey(provider)).toBe("ready");
    expect(getProviderSummary(provider).headline).toBe("Authenticated · ChatGPT Plus");
  });
});
