import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getProviderStatusKey,
  getProviderSummary,
  getProviderVersionAdvisoryPresentation,
  isProviderAuthExpiredMessage,
  isProviderReauthRequired,
} from "./providerStatus";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "ChatGPT" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getProviderSummary", () => {
  it("does not hide a provider error behind a previous authenticated state", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        message: "The provider process failed to start.",
      }),
    ).toEqual({
      headline: "Unavailable",
      detail: "The provider process failed to start.",
    });
  });

  it("keeps authentication failures actionable when their provider status is error", () => {
    expect(
      getProviderSummary({
        ...provider,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Run codex login.",
      }),
    ).toEqual({
      headline: "Not authenticated",
      detail: "Run codex login.",
    });
  });
});

describe("Antigravity with unchecked sign-in", () => {
  const unchecked: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    status: "warning",
    auth: { status: "unknown" },
    message: "Antigravity is installed. Google account access is not checked yet.",
  };

  it("presents an unchecked Google sign-in neutrally without claiming authentication is required", () => {
    for (const auth of [unchecked.auth, { status: "unknown", type: "oauth-personal" }] as const) {
      const candidate = { ...unchecked, auth };
      expect.soft(getProviderSummary(candidate)).toEqual({
        headline: "Installed · Sign-in not checked",
        detail: unchecked.message,
      });
      expect(getProviderStatusKey(candidate)).toBe("neutral");
    }
  });

  // regression: #18623 neutral unchecked-sign-in display must not mask real warnings
  it("preserves actionable warnings, failures and disabled states outside unchecked Google sign-in", () => {
    const cases = [
      {
        name: "confirmed sign-out",
        change: { auth: { status: "unauthenticated" } },
        headline: "Not authenticated",
        status: "warning",
      },
      {
        name: "warning despite known authentication",
        change: { auth: { status: "authenticated" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "probe failure",
        change: { status: "error" },
        headline: "Unavailable",
        status: "error",
      },
      {
        name: "missing CLI",
        change: { installed: false },
        headline: "Not found",
        status: "warning",
      },
      {
        name: "API key authentication",
        change: { auth: { status: "unknown", type: "gemini-api-key" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "Agent Platform authentication",
        change: { auth: { status: "unknown", type: "agent-platform" } },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "another provider",
        change: { driver: provider.driver },
        headline: "Needs attention",
        status: "warning",
      },
      {
        name: "disabled provider",
        change: { enabled: false },
        headline: "Disabled",
        status: "disabled",
      },
    ] as const;
    for (const { name, change, headline, status } of cases) {
      const candidate = { ...unchecked, ...change };
      expect.soft(getProviderSummary(candidate).headline, name).toBe(headline);
      expect.soft(getProviderStatusKey(candidate), name).toBe(status);
    }
  });
});

it("does not suggest copying a command that installs an incompatible latest version", () => {
  const advisory = {
    status: "behind_latest" as const,
    currentVersion: "1.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "supported" as const,
    latestVersionStatus: "broken" as const,
    message: null,
    recommendedRange: null,
    recommendedVersion: null,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, { ...compatibility, status: "broken" }, false),
  ).toBeNull();
  expect(
    getProviderVersionAdvisoryPresentation(advisory, {
      ...compatibility,
      latestVersionStatus: "supported",
    }),
  ).not.toBeNull();
});

it("does not offer an update that cannot change a limited-support version", () => {
  // OpenCode 1.18.35 is the newest `opencode-ai`; the recommended 2.x ships as another package.
  const advisory = {
    status: "current" as const,
    currentVersion: "1.18.35",
    latestVersion: "1.18.35",
    updateCommand: "npm install -g opencode-ai@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "graceful" as const,
    latestVersionStatus: "graceful" as const,
    message: null,
    recommendedRange: ">=2.0.18",
    recommendedVersion: null,
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toEqual({
    title: "Limited support",
    detail: "Use >=2.0.18 for full support.",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
  });
  expect(
    getProviderVersionAdvisoryPresentation(
      { ...advisory, status: "behind_latest", currentVersion: "1.18.34" },
      compatibility,
    )?.updateCommand,
  ).toBe(advisory.updateCommand);
});

it("shows compatibility in the version popover even when the installed version is current", () => {
  const advisory = {
    status: "current" as const,
    currentVersion: "2.0.0",
    latestVersion: "2.0.0",
    updateCommand: "npm install -g fixture@latest",
    canUpdate: true,
    checkedAt: provider.checkedAt,
    message: null,
  };
  const compatibility = {
    status: "broken" as const,
    latestVersionStatus: "broken" as const,
    message: "This version drops turns. Use 1.9.0.",
    recommendedRange: null,
    recommendedVersion: "1.9.0",
  };
  expect(getProviderVersionAdvisoryPresentation(advisory, compatibility)).toEqual({
    title: "Known broken version",
    detail: compatibility.message,
    updateCommand: null,
    emphasis: "strong",
    targetVersion: "1.9.0",
  });
  expect(
    getProviderVersionAdvisoryPresentation(undefined, {
      ...compatibility,
      status: "graceful",
      recommendedVersion: null,
      recommendedRange: ">=2.1.0",
      message: null,
    }),
  ).toEqual({
    title: "Limited support",
    detail: "Use >=2.1.0 for full support.",
    updateCommand: null,
    emphasis: "normal",
    targetVersion: null,
  });
});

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
    expect(
      isProviderAuthExpiredMessage("HTTP 429 Too Many Requests: unauthorized rate burst"),
    ).toBe(false);
    expect(isProviderAuthExpiredMessage("Request timed out")).toBe(false);
  });

  it("surfaces Antigravity auth expiry and clears immediately once recovered", () => {
    const expiredAntigravity: ServerProvider = {
      ...provider,
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      status: "error",
      auth: { status: "unauthenticated", type: "oauth-personal", label: "Google account" },
      message:
        "Antigravity authentication expired or was revoked. Re-authenticate to refresh credentials.",
    };
    expect(isProviderReauthRequired(expiredAntigravity)).toBe(true);
    expect(getProviderStatusKey(expiredAntigravity)).toBe("error");
    expect(getProviderSummary(expiredAntigravity).headline).toBe(
      "Re-authentication required · Google account",
    );

    const recoveredAntigravity: ServerProvider = {
      ...expiredAntigravity,
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
      message: undefined,
    };
    expect(isProviderReauthRequired(recoveredAntigravity)).toBe(false);
    expect(getProviderStatusKey(recoveredAntigravity)).toBe("ready");
    expect(getProviderSummary(recoveredAntigravity).headline).toBe(
      "Authenticated · Google account",
    );
  });

  it("switches status to error and re-authentication required when server reports revoked auth", () => {
    const expired: ServerProvider = {
      ...provider,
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
    };

    expect(isProviderReauthRequired(expired)).toBe(true);
    expect(getProviderStatusKey(expired)).toBe("error");
    const summary = getProviderSummary(expired);
    expect(summary.headline).toBe("Re-authentication required · ChatGPT Plus");
    expect(summary.detail).toContain("authentication expired or was revoked");
  });

  it("keeps healthy authenticated providers ready even when usage probe returns 403/503", () => {
    const healthy: ServerProvider = {
      ...provider,
      auth: { status: "authenticated", label: "ChatGPT Plus", email: "user@example.com" },
      usageLimits: {
        checkedAt: "2026-12-28T00:00:00.000Z",
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "HTTP 403 Forbidden: unauthorized for usage",
        },
      },
    };
    expect(isProviderReauthRequired(healthy)).toBe(false);
    expect(getProviderStatusKey(healthy)).toBe("ready");
    expect(getProviderSummary(healthy).headline).toBe("Authenticated · ChatGPT Plus");
  });
});
