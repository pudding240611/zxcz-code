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
  it("flags revoked/expired/401 messages and ignores 403/5xx/transient errors", () => {
    expect(isProviderAuthExpiredMessage("refresh token was revoked")).toBe(true);
    expect(isProviderAuthExpiredMessage("OAuth error: invalid_grant")).toBe(true);
    expect(isProviderAuthExpiredMessage("HTTP 401 Unauthorized")).toBe(true);
    expect(isProviderAuthExpiredMessage("token expired")).toBe(true);
    expect(isProviderAuthExpiredMessage("HTTP 403 Forbidden: unauthorized for usage")).toBe(false);
    expect(
      isProviderAuthExpiredMessage("HTTP 503 Service Unavailable: please sign in again later"),
    ).toBe(false);
    expect(isProviderAuthExpiredMessage("HTTP 429 Too Many Requests")).toBe(false);
    expect(isProviderAuthExpiredMessage("Request timed out")).toBe(false);
  });

  it("switches status to error and re-authentication required when server reports revoked auth", () => {
    const provider = makeProvider({
      status: "error",
      auth: { status: "unauthenticated", label: "ChatGPT Plus", email: "user@example.com" },
      message:
        "Codex authentication expired or was revoked. Re-authenticate to refresh credentials.",
      usageLimits: {
        checkedAt: "2026-12-28T00:00:00.000Z",
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "Codex could not read usage (JSON-RPC -32603).",
        },
      },
    });

    expect(isProviderReauthRequired(provider)).toBe(true);
    expect(getProviderStatusKey(provider)).toBe("error");
    const summary = getProviderSummary(provider);
    expect(summary.headline).toBe("Re-authentication required · ChatGPT Plus");
    expect(summary.detail).toContain("authentication expired or was revoked");
  });

  it("keeps healthy authenticated providers ready even when usage probe returns 403/503", () => {
    const provider = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-28T00:00:00.000Z",
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "HTTP 403 Forbidden: unauthorized for usage",
        },
      },
    });
    expect(isProviderReauthRequired(provider)).toBe(false);
    expect(getProviderStatusKey(provider)).toBe("ready");
    expect(getProviderSummary(provider).headline).toBe("Authenticated · ChatGPT Plus");
  });
});
