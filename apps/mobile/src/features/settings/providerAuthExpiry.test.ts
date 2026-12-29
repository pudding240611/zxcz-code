import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  BearerConnectionTarget,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentation } from "../../state/environments";
import {
  canAuthenticateProviderInMobileApp,
  canTriggerProviderDeepLinkReconnect,
  countProvidersRequiringReauth,
  hasDeclaredMobileProviderAccountRow,
  hasMobileProviderAccountRow,
  hasMobileProviderRecoveryAction,
  isProviderAuthExpiredMessage,
  isProviderAuthExpiryPendingRefresh,
  isProviderAuthHealthy,
  isProviderReauthRequired,
  providerAuthEvidenceSignature,
  providerAuthExpiryDetail,
  requiresProviderSignInConfirmation,
  resolveClaudeReauthGuidanceKind,
  resolveComposerAuthExpiryRecoveryKind,
  resolveProviderDeepLinkTargetStatus,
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

    expect(isProviderReauthRequired({ ...expiredPrimary, enabled: false })).toBe(false);
    expect(isProviderReauthRequired({ ...expiredPrimary, installed: false })).toBe(false);
  });

  it("scopes post-reauth refresh suppression to the started flowId, evidence signature, and timeout", () => {
    const expired = makeProvider({
      status: "error",
      auth: { status: "unauthenticated" },
      message: "OAuth token expired",
    });
    const evidenceAtStart = providerAuthEvidenceSignature(expired);
    const startedFlow = { flowId: "flow-2", evidenceSignature: evidenceAtStart };

    expect(
      isProviderAuthExpiryPendingRefresh({
        authPhase: "succeeded",
        authFlowId: "flow-2",
        startedFlow,
        timedOutFlowId: null,
        currentEvidenceSignature: evidenceAtStart,
      }),
    ).toBe(true);

    // A stale succeeded phase from an older flowId must not mask expiry.
    expect(
      isProviderAuthExpiryPendingRefresh({
        authPhase: "succeeded",
        authFlowId: "flow-1",
        startedFlow,
        timedOutFlowId: null,
        currentEvidenceSignature: evidenceAtStart,
      }),
    ).toBe(false);

    // If start() failed (startedFlow === null), an older succeeded state must not mask expiry.
    expect(
      isProviderAuthExpiryPendingRefresh({
        authPhase: "succeeded",
        authFlowId: "flow-1",
        startedFlow: null,
        timedOutFlowId: null,
        currentEvidenceSignature: evidenceAtStart,
      }),
    ).toBe(false);

    // A new usage auth error arriving with unchanged checkedAt must bust suppression immediately.
    const mutatedUsage = {
      ...expired,
      usageLimits: {
        checkedAt: "2026-12-28T00:00:05.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" as const, message: "HTTP 401 Unauthorized" },
      },
    };
    expect(
      isProviderAuthExpiryPendingRefresh({
        authPhase: "succeeded",
        authFlowId: "flow-2",
        startedFlow,
        timedOutFlowId: null,
        currentEvidenceSignature: providerAuthEvidenceSignature(mutatedUsage),
      }),
    ).toBe(false);

    // Once the bounded refresh timeout fires, suppression lifts.
    expect(
      isProviderAuthExpiryPendingRefresh({
        authPhase: "succeeded",
        authFlowId: "flow-2",
        startedFlow,
        timedOutFlowId: "flow-2",
        currentEvidenceSignature: evidenceAtStart,
      }),
    ).toBe(false);
  });

  it("requires confirmation for Codex and Claude whenever signed in, expired, or carrying an account email", () => {
    const codexWithEmail = makeProvider({
      auth: { status: "unauthenticated", email: "user@example.com" },
    });
    const claudeInApp = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "unauthenticated" },
    });
    const antigravity = makeProvider({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "authenticated", email: "user@example.com" },
    });

    expect(
      requiresProviderSignInConfirmation(codexWithEmail, {
        signedIn: false,
        reauthRequired: false,
      }),
    ).toBe(true);
    expect(
      requiresProviderSignInConfirmation(claudeInApp, {
        signedIn: false,
        reauthRequired: true,
      }),
    ).toBe(true);
    expect(
      requiresProviderSignInConfirmation(claudeInApp, {
        signedIn: false,
        reauthRequired: false,
      }),
    ).toBe(false);
    expect(
      requiresProviderSignInConfirmation(antigravity, {
        signedIn: true,
        reauthRequired: true,
      }),
    ).toBe(false);
  });

  it("separates account-row presence from in-app authentication and recovery CTA eligibility", () => {
    const codex = makeProvider({ setup: { canAuthenticate: true, canInstall: false } });
    const acpNoAuthNoDocs = makeProvider({
      instanceId: ProviderInstanceId.make("acp-custom"),
      driver: ProviderDriverKind.make("acpRegistry"),
      setup: { canAuthenticate: false, canInstall: false },
    });
    const acpNoAuthWithDocs = makeProvider({
      instanceId: ProviderInstanceId.make("acp-docs"),
      driver: ProviderDriverKind.make("acpRegistry"),
      setup: {
        canAuthenticate: false,
        canInstall: false,
        documentationUrl: "https://example.com/auth",
      },
    });
    const claude = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      setup: { canAuthenticate: false, canInstall: false },
    });

    expect(canAuthenticateProviderInMobileApp(codex)).toBe(true);
    expect(canAuthenticateProviderInMobileApp(acpNoAuthNoDocs)).toBe(false);
    expect(hasMobileProviderAccountRow(acpNoAuthNoDocs)).toBe(true);
    expect(hasMobileProviderRecoveryAction(acpNoAuthNoDocs)).toBe(false);
    expect(hasMobileProviderRecoveryAction(acpNoAuthWithDocs)).toBe(true);
    expect(hasMobileProviderRecoveryAction(claude)).toBe(true);
    // Disabled and uninstalled Codex rows stay visible in Settings -> Providers while disabling in-app auth.
    const disabledCodex = { ...codex, enabled: false };
    const uninstalledCodex = { ...codex, installed: false };
    expect(hasDeclaredMobileProviderAccountRow(disabledCodex)).toBe(true);
    expect(hasDeclaredMobileProviderAccountRow(uninstalledCodex)).toBe(true);
    expect(canAuthenticateProviderInMobileApp(disabledCodex)).toBe(false);
    expect(canAuthenticateProviderInMobileApp(uninstalledCodex)).toBe(false);
    expect(
      resolveComposerAuthExpiryRecoveryKind({
        composerError: "OAuth token expired (401)",
        provider: codex,
        canManageProviders: true,
      }),
    ).toBe("reauthenticate");
    expect(
      resolveComposerAuthExpiryRecoveryKind({
        composerError: "OAuth token expired (401)",
        provider: claude,
        canManageProviders: true,
      }),
    ).toBe("open_settings");
    expect(
      resolveComposerAuthExpiryRecoveryKind({
        composerError: "HTTP 429 Too Many Requests",
        provider: codex,
        canManageProviders: true,
      }),
    ).toBeNull();
    expect(
      resolveComposerAuthExpiryRecoveryKind({
        composerError: "OAuth token expired (401)",
        provider: codex,
        canManageProviders: false,
      }),
    ).toBeNull();
    expect(
      hasMobileProviderRecoveryAction(claude, {
        organization: "Acme",
        limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
        lockedSettings: [],
      }),
    ).toBe(false);
  });

  it("distinguishes Claude external env/cloud credentials from config-dir CLI sign-in", () => {
    const claudeEnvToken = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      setup: { canAuthenticate: false, canInstall: false },
    });
    const claudeEnvConfig = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      setup: undefined,
    });
    const claudeBedrock = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      setup: undefined,
      auth: { status: "unauthenticated", type: "bedrock" },
    });
    const claudeConfigDir = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      setup: undefined,
      auth: { status: "unauthenticated" },
    });

    expect(resolveClaudeReauthGuidanceKind(claudeEnvToken)).toBe("external_credentials");
    expect(
      resolveClaudeReauthGuidanceKind(claudeEnvConfig, {
        driver: ProviderDriverKind.make("claudeAgent"),
        environment: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: "token", sensitive: true }],
      }),
    ).toBe("external_credentials");
    expect(resolveClaudeReauthGuidanceKind(claudeBedrock)).toBe("external_credentials");
    expect(resolveClaudeReauthGuidanceKind(claudeConfigDir)).toBe("cli_config_dir");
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

  it("identifies explicit authenticated recovery without treating unknown, errors, or unauthenticated snapshots as healthy", () => {
    expect(isProviderAuthHealthy(makeProvider())).toBe(true);
    expect(
      isProviderAuthHealthy(
        makeProvider({
          status: "ready",
          auth: { status: "unknown" },
        }),
      ),
    ).toBe(false);
    expect(
      isProviderAuthHealthy(
        makeProvider({
          status: "error",
          auth: { status: "authenticated" },
        }),
      ),
    ).toBe(false);
    expect(
      isProviderAuthHealthy(
        makeProvider({
          status: "ready",
          auth: { status: "unauthenticated" },
        }),
      ),
    ).toBe(false);
    expect(
      isProviderAuthHealthy(
        makeProvider({
          status: "ready",
          auth: { status: "authenticated" },
          message: "HTTP 401 Unauthorized",
        }),
      ),
    ).toBe(false);
    // Explicit token expiry/revocation in usage probe must NOT count as healthy recovery.
    expect(
      isProviderAuthHealthy(
        makeProvider({
          status: "ready",
          auth: { status: "authenticated" },
          usageLimits: {
            checkedAt: "2026-12-28T00:05:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed", message: "OAuth token expired (401)" },
          },
        }),
      ),
    ).toBe(false);
    expect(
      isProviderAuthHealthy(
        makeProvider({
          status: "ready",
          auth: { status: "authenticated" },
          usageLimits: {
            checkedAt: "2026-12-28T00:05:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed", message: "Refresh token was revoked." },
          },
        }),
      ),
    ).toBe(false);
    // Non-auth quota scope errors still allow genuine authenticated recovery.
    expect(
      isProviderAuthHealthy(
        makeProvider({
          status: "ready",
          auth: { status: "authenticated" },
          usageLimits: {
            checkedAt: "2026-12-28T00:05:00.000Z",
            windows: [],
            unavailable: {
              reason: "probeFailed",
              message: "Usage endpoint unauthorized for current plan scope",
            },
          },
        }),
      ),
    ).toBe(true);
  });

  it("classifies unready deep-link target environments accurately and restricts reconnect actions", () => {
    const makeEnv = (
      connection: EnvironmentConnectionPresentation,
      overrides: { readonly enabled?: boolean } = {},
    ): EnvironmentPresentation => ({
      environmentId: EnvironmentId.make("env-target"),
      label: "Mac Studio",
      displayUrl: "http://192.0.2.10:3773",
      relayManaged: false,
      entry: {
        target: new BearerConnectionTarget({
          connectionId: "conn-target",
          environmentId: EnvironmentId.make("env-target"),
          label: "Mac Studio",
        }),
        profile: Option.none(),
        enabled: overrides.enabled ?? true,
      },
      connection,
      serverConfig: null,
      refusedRouteIds: [],
    });

    expect(resolveProviderDeepLinkTargetStatus(null)).toMatchObject({
      title: "This environment is no longer saved on this device.",
      detail: null,
      loading: false,
      canReconnect: false,
    });

    // Connected, waiting on server config snapshot.
    expect(
      resolveProviderDeepLinkTargetStatus(
        makeEnv({ phase: "connected", error: null, traceId: null }),
      ),
    ).toMatchObject({
      title: "Loading provider settings…",
      detail: "Connected to Mac Studio. Waiting for provider configuration.",
      loading: true,
      canReconnect: false,
    });

    // Awaiting host approval.
    expect(
      resolveProviderDeepLinkTargetStatus(
        makeEnv({
          phase: "reconnecting",
          error: "Approve code 482910 on Mac Studio",
          traceId: null,
          awaitingApproval: true,
        }),
      ),
    ).toMatchObject({
      title: "Waiting for approval",
      detail: "Approve code 482910 on Mac Studio",
      loading: false,
      canReconnect: false,
    });

    // Incompatible / unsupported server version.
    expect(
      resolveProviderDeepLinkTargetStatus(
        makeEnv({
          phase: "unsupported",
          error: "Update zxcz Code on this device to connect.",
          traceId: null,
        }),
      ),
    ).toMatchObject({
      title: "Client not supported",
      detail: "Update zxcz Code on this device to connect.",
      loading: false,
      canReconnect: false,
    });

    // Actively connecting or an in-flight retry handshake (presentation "reconnecting", supervisor "connecting").
    expect(
      resolveProviderDeepLinkTargetStatus(
        makeEnv({ phase: "connecting", error: null, traceId: null }),
        undefined,
        { phase: "connecting" },
      ),
    ).toMatchObject({
      title: "Connecting...",
      detail: "Connecting to Mac Studio…",
      loading: true,
      canReconnect: false,
    });
    expect(
      resolveProviderDeepLinkTargetStatus(
        makeEnv({ phase: "reconnecting", error: "Temporary timeout", traceId: null }),
        undefined,
        { phase: "connecting" },
      ),
    ).toMatchObject({
      title: "Failed to connect. Reconnecting...",
      detail: "Failed to connect. Reconnecting... Reason: Temporary timeout",
      loading: true,
      canReconnect: false,
    });

    // Backoff waiting, offline, and connection error remain reconnectable.
    expect(
      resolveProviderDeepLinkTargetStatus(
        makeEnv({ phase: "reconnecting", error: "Temporary timeout", traceId: null }),
        undefined,
        { phase: "backoff" },
      ),
    ).toMatchObject({
      title: "Failed to connect. Reconnecting...",
      detail: "Failed to connect. Reconnecting... Reason: Temporary timeout",
      loading: false,
      canReconnect: true,
    });
    expect(
      resolveProviderDeepLinkTargetStatus(
        makeEnv({ phase: "offline", error: null, traceId: null }),
        undefined,
        { phase: "offline" },
      ),
    ).toMatchObject({
      title: "Offline",
      detail: "Reconnect Mac Studio to re-authenticate its providers.",
      loading: false,
      canReconnect: true,
    });
    expect(
      resolveProviderDeepLinkTargetStatus(
        makeEnv({ phase: "error", error: "Host unreachable", traceId: null }),
        undefined,
        { phase: "blocked" },
      ),
    ).toMatchObject({
      title: "Connection failed",
      detail: "Connection failed. Reason: Host unreachable",
      loading: false,
      canReconnect: true,
    });

    // Click-time live supervisor state guard blocks interrupting active handshakes or connected sessions.
    expect(canTriggerProviderDeepLinkReconnect({ phase: "connecting" })).toBe(false);
    expect(canTriggerProviderDeepLinkReconnect({ phase: "connected" })).toBe(false);
    expect(
      canTriggerProviderDeepLinkReconnect({
        phase: "backoff",
        lastFailure: { reason: "approval-pending" },
      }),
    ).toBe(false);
    expect(
      canTriggerProviderDeepLinkReconnect({
        phase: "blocked",
        lastFailure: { reason: "unsupported" },
      }),
    ).toBe(false);
    expect(canTriggerProviderDeepLinkReconnect({ phase: "backoff" })).toBe(true);
    expect(canTriggerProviderDeepLinkReconnect({ phase: "offline" })).toBe(true);
    expect(canTriggerProviderDeepLinkReconnect({ phase: "blocked" })).toBe(true);
  });
});
