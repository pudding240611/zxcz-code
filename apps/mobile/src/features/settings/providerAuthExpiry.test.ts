import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  countProvidersRequiringReauth,
  hasMobileProviderAccountRow,
  isProviderAuthExpiredMessage,
  isProviderAuthExpiryPendingRefresh,
  isProviderReauthRequired,
  providerAuthExpiryDetail,
} from "./providerAuthExpiry";

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.99.0",
    status: "ready",
    auth: { status: "authenticated", label: "ChatGPT Plus" },
    checkedAt: "2026-12-28T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("providerAuthExpiry", () => {
  it("flags revoked, expired, and 401 messages while ignoring 403, 429, 5xx, and quota errors", () => {
    expect(isProviderAuthExpiredMessage("refresh token was revoked")).toBe(true);
    expect(isProviderAuthExpiredMessage("invalid_grant: token expired")).toBe(true);
    expect(isProviderAuthExpiredMessage("HTTP 401 Unauthorized")).toBe(true);
    expect(
      isProviderAuthExpiredMessage(
        "Codex authentication expired or was revoked. Re-authenticate to refresh credentials.",
      ),
    ).toBe(true);
    expect(isProviderAuthExpiredMessage("authentication_error")).toBe(true);
    expect(isProviderAuthExpiredMessage("Unauthorized")).toBe(true);

    expect(isProviderAuthExpiredMessage("HTTP 403 Forbidden")).toBe(false);
    expect(isProviderAuthExpiredMessage("HTTP 429 Too Many Requests")).toBe(false);
    expect(isProviderAuthExpiredMessage("503 Service Unavailable")).toBe(false);
    expect(isProviderAuthExpiredMessage("502 Bad Gateway")).toBe(false);
    expect(isProviderAuthExpiredMessage("Usage endpoint unauthorized for current plan scope")).toBe(
      false,
    );
    expect(isProviderAuthExpiredMessage(null)).toBe(false);
    expect(isProviderAuthExpiredMessage("   ")).toBe(false);
  });

  it("detects re-authentication requirement from provider message or unauthenticated usage expiry", () => {
    const expiredPrimary = makeProvider({
      status: "error",
      auth: { status: "unauthenticated", label: "ChatGPT Plus" },
      message:
        "Codex authentication expired or was revoked. Re-authenticate to refresh credentials.",
    });
    expect(isProviderReauthRequired(expiredPrimary)).toBe(true);
    expect(providerAuthExpiryDetail(expiredPrimary)).toBe(
      "Codex authentication expired or was revoked. Re-authenticate to refresh credentials.",
    );

    const expiredUsageOnly = makeProvider({
      status: "error",
      auth: { status: "unauthenticated" },
      message: undefined,
      usageLimits: {
        checkedAt: "2026-12-28T00:00:00.000Z",
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "OAuth token expired (401)",
        },
      },
    });
    expect(isProviderReauthRequired(expiredUsageOnly)).toBe(true);
    expect(providerAuthExpiryDetail(expiredUsageOnly)).toBe("OAuth token expired (401)");

    // Authenticated provider whose usage endpoint alone reports 401 is not treated as expired.
    const authenticatedUsage401 = makeProvider({
      auth: { status: "authenticated" },
      message: undefined,
      usageLimits: {
        checkedAt: "2026-12-28T00:00:00.000Z",
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "HTTP 401 Unauthorized",
        },
      },
    });
    expect(isProviderReauthRequired(authenticatedUsage401)).toBe(false);
    expect(providerAuthExpiryDetail(authenticatedUsage401)).toBeNull();

    // Disabled or uninstalled providers never demand re-authentication.
    expect(isProviderReauthRequired({ ...expiredPrimary, enabled: false })).toBe(false);
    expect(isProviderReauthRequired({ ...expiredPrimary, installed: false })).toBe(false);
  });

  it("suppresses stale expired snapshots only for the just-completed auth flow until a newer check arrives", () => {
    expect(
      isProviderAuthExpiryPendingRefresh({
        authPhase: "succeeded",
        authStartedAtCheckedAt: "2026-12-28T00:00:00.000Z",
        providerCheckedAt: "2026-12-28T00:00:00.000Z",
      }),
    ).toBe(true);

    // A newer snapshot after re-auth must not be suppressed.
    expect(
      isProviderAuthExpiryPendingRefresh({
        authPhase: "succeeded",
        authStartedAtCheckedAt: "2026-12-28T00:00:00.000Z",
        providerCheckedAt: "2026-12-28T00:01:00.000Z",
      }),
    ).toBe(false);

    // A stale succeeded phase from a previous session without a started flow does not hide expiry.
    expect(
      isProviderAuthExpiryPendingRefresh({
        authPhase: "succeeded",
        authStartedAtCheckedAt: null,
        providerCheckedAt: "2026-12-28T00:00:00.000Z",
      }),
    ).toBe(false);
  });

  it("gates mobile account-row actions by managed policy and mobile account surface support", () => {
    const codex = makeProvider({ setup: { canAuthenticate: true, canInstall: false } });
    const claude = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      setup: { canAuthenticate: false, canInstall: false },
    });
    const nonInAppOther = makeProvider({
      instanceId: ProviderInstanceId.make("pi"),
      driver: ProviderDriverKind.make("pi"),
      setup: { canAuthenticate: false, canInstall: false },
    });

    expect(hasMobileProviderAccountRow(codex)).toBe(true);
    expect(hasMobileProviderAccountRow(claude)).toBe(true);
    expect(hasMobileProviderAccountRow(nonInAppOther)).toBe(false);
    expect(
      hasMobileProviderAccountRow(claude, {
        organization: "Acme",
        limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
        lockedSettings: [],
      }),
    ).toBe(false);
  });

  it("counts only managed-policy-allowed providers requiring re-authentication", () => {
    const expiredCodex = makeProvider({
      message: "Session expired. Sign in again.",
    });
    const expiredClaude = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      message: "HTTP 401 Unauthorized",
    });
    const healthy = makeProvider({
      instanceId: ProviderInstanceId.make("codex-work"),
      displayName: "Codex Work",
    });

    expect(countProvidersRequiringReauth([expiredCodex, expiredClaude, healthy])).toBe(2);
    expect(
      countProvidersRequiringReauth([expiredCodex, expiredClaude, healthy], {
        organization: "Acme",
        limits: {
          providers: {
            allowedDrivers: [ProviderDriverKind.make("codex")],
          },
        },
        lockedSettings: [],
      }),
    ).toBe(1);
  });
});
