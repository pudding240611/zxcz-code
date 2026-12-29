import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { EnvironmentPresentation } from "../../state/environments";
import { environmentStatusText } from "../connection/environmentStatusText";
import type { LiveSupervisorPhaseSnapshot } from "../threads/floating-working-status";

const NON_AUTH_HTTP_OR_GATEWAY_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http[\s]+)?(?:403|429|5\d\d)\b/i,
  /\bforbidden\b/i,
  /\bservice[\s]+unavailable\b/i,
  /\bbad[\s]+gateway\b/i,
  /\bgateway[\s]+timeout\b/i,
];

const EXPLICIT_TOKEN_EXPIRY_PATTERNS: ReadonlyArray<RegExp> = [
  /refresh[\s_-]*token[\s_-]*(?:was[\s_-]*)?(?:revoked|expired|invalidated|reused|invalid)/i,
  /\binvalid_grant\b/i,
  /\binvalid_refresh_token\b/i,
  /\b(?:oauth[\s_-]*|access[\s_-]*|id[\s_-]*)?token[\s_-]*(?:has[\s_-]*)?expired\b/i,
  /\bsession[\s_-]*(?:has[\s_-]*)?expired\b/i,
  /\bauthentication_error\b/i,
  /\bauthentication[\s]+expired[\s]+or[\s]+was[\s]+revoked\b/i,
];

const AUTH_EXPIRED_PATTERNS: ReadonlyArray<RegExp> = [
  ...EXPLICIT_TOKEN_EXPIRY_PATTERNS,
  /\b(?:http[\s]+)?401\b(?:\s+unauthorized)?/i,
];

const USAGE_PERMISSION_CONTEXT = /\b(?:usage|quota|billing|plan|permission|scope)\b/i;

const CLAUDE_EXTERNAL_AUTH_TYPES = new Set([
  "apiKey",
  "customEndpoint",
  "bedrock",
  "vertex",
  "foundry",
]);

const CLAUDE_EXTERNAL_ENV_NAMES = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
]);

let providerFocusNonceCounter = 0;

export function nextProviderFocusNonce(): number {
  providerFocusNonceCounter += 1;
  return providerFocusNonceCounter;
}

export function isProviderAuthExpiredMessage(message: string | null | undefined): boolean {
  if (!message) return false;
  const trimmed = message.trim();
  if (trimmed.length === 0) return false;
  if (NON_AUTH_HTTP_OR_GATEWAY_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return false;
  }
  if (AUTH_EXPIRED_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return true;
  }
  return /\bunauthorized\b/i.test(trimmed) && !USAGE_PERMISSION_CONTEXT.test(trimmed);
}

export function hasExplicitTokenExpiryMessage(message: string | null | undefined): boolean {
  if (!message) return false;
  const trimmed = message.trim();
  if (trimmed.length === 0) return false;
  if (NON_AUTH_HTTP_OR_GATEWAY_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return false;
  }
  return EXPLICIT_TOKEN_EXPIRY_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isProviderReauthRequired(provider: ServerProvider | null | undefined): boolean {
  if (!provider || !provider.enabled || !provider.installed) return false;
  if (isProviderAuthExpiredMessage(provider.message)) return true;
  return (
    provider.auth.status === "unauthenticated" &&
    isProviderAuthExpiredMessage(provider.usageLimits?.unavailable?.message)
  );
}

/** Whether a provider snapshot proves explicit authenticated readiness without token-expiry diagnostics. */
export function isProviderAuthHealthy(provider: ServerProvider | null | undefined): boolean {
  if (!provider || !provider.enabled || !provider.installed) return false;
  if (provider.status !== "ready" || provider.auth.status !== "authenticated") return false;
  if (isProviderReauthRequired(provider)) return false;
  if (hasExplicitTokenExpiryMessage(provider.usageLimits?.unavailable?.message)) return false;
  return true;
}

/** Re-checks live supervisor state right before manual reconnect so an in-flight handshake or active session is never interrupted. */
export function canTriggerProviderDeepLinkReconnect(
  state: LiveSupervisorPhaseSnapshot | null | undefined,
): boolean {
  if (state === null || state === undefined) return true;
  if (state.phase === "connecting" || state.phase === "connected") return false;
  if (state.lastFailure?.reason === "approval-pending") return false;
  if (state.lastFailure?.reason === "unsupported") return false;
  return true;
}

export interface ProviderDeepLinkTargetStatus {
  readonly title: string;
  readonly detail: string | null;
  readonly loading: boolean;
  readonly canReconnect: boolean;
}

export function resolveProviderDeepLinkTargetStatus(
  environment: EnvironmentPresentation | null,
  resolve: MessageResolver = m,
  supervisorState?: LiveSupervisorPhaseSnapshot | null,
): ProviderDeepLinkTargetStatus {
  if (environment === null) {
    return {
      title: resolve(msg("This environment is no longer saved on this device.")),
      detail: null,
      loading: false,
      canReconnect: false,
    };
  }
  const { connection, entry, label } = environment;
  if (connection.phase === "connected" || supervisorState?.phase === "connected") {
    return {
      title: resolve(msg("Loading provider settings…")),
      detail: resolve(
        msg("Connected to {environment}. Waiting for provider configuration.", {
          environment: label,
        }),
      ),
      loading: true,
      canReconnect: false,
    };
  }
  if (
    connection.phase === "unsupported" ||
    connection.awaitingApproval ||
    supervisorState?.lastFailure?.reason === "unsupported" ||
    supervisorState?.lastFailure?.reason === "approval-pending"
  ) {
    const title = connectionStatusTitle(connection, resolve);
    const statusText = environmentStatusText(connection, resolve);
    return {
      title,
      detail: statusText !== title ? statusText : null,
      loading: false,
      canReconnect: false,
    };
  }
  if (!entry.enabled) {
    return {
      title: resolve(msg("Off", { $context: "environment is switched off" })),
      detail: resolve(
        msg("Reconnect {environment} to re-authenticate its providers.", {
          environment: label,
        }),
      ),
      loading: false,
      canReconnect: true,
    };
  }
  if (connection.phase === "connecting" || supervisorState?.phase === "connecting") {
    const title =
      connection.phase === "connecting"
        ? environmentStatusText(connection, resolve)
        : connectionStatusTitle(connection, resolve);
    const statusText = environmentStatusText(connection, resolve);
    return {
      title,
      detail:
        connection.phase !== "connecting" && statusText !== title
          ? statusText
          : resolve(msg("Connecting to {environment}…", { environment: label })),
      loading: true,
      canReconnect: false,
    };
  }
  const title = connectionStatusTitle(connection, resolve);
  const statusText = environmentStatusText(connection, resolve);
  return {
    title,
    detail:
      statusText !== title
        ? statusText
        : resolve(
            msg("Reconnect {environment} to re-authenticate its providers.", {
              environment: label,
            }),
          ),
    loading: false,
    canReconnect: true,
  };
}

export function providerAuthEvidenceSignature(provider: ServerProvider): string {
  return [
    provider.checkedAt,
    provider.status,
    provider.auth.status,
    provider.message ?? "",
    provider.usageLimits?.checkedAt ?? "",
    provider.usageLimits?.unavailable?.message ?? "",
  ].join("\u0000");
}

export interface StartedReauthFlow {
  readonly flowId: string;
  readonly evidenceSignature: string;
}

export function isProviderAuthExpiryPendingRefresh(input: {
  readonly authPhase: string | null | undefined;
  readonly authFlowId: string | null | undefined;
  readonly startedFlow: StartedReauthFlow | null;
  readonly timedOutFlowId: string | null;
  readonly currentEvidenceSignature: string;
}): boolean {
  if (input.authPhase !== "succeeded" || input.startedFlow === null) return false;
  if (!input.authFlowId || input.authFlowId !== input.startedFlow.flowId) return false;
  if (input.timedOutFlowId === input.startedFlow.flowId) return false;
  return input.currentEvidenceSignature === input.startedFlow.evidenceSignature;
}

export function requiresProviderSignInConfirmation(
  provider: ServerProvider,
  input: { readonly signedIn: boolean; readonly reauthRequired: boolean },
): boolean {
  if (provider.driver !== "codex" && provider.driver !== "claudeAgent") return false;
  return input.signedIn || input.reauthRequired || Boolean(provider.auth.email?.trim());
}

/** Whether a provider declares an account row in Settings -> Providers (including disabled or uninstalled rows). */
export function hasDeclaredMobileProviderAccountRow(
  provider: ServerProvider | null | undefined,
): boolean {
  if (!provider) return false;
  return (
    provider.setup?.canAuthenticate === true ||
    (provider.driver === "acpRegistry" && provider.installed)
  );
}

/** Whether mobile can start an interactive in-app authentication flow for this provider right now. */
export function canAuthenticateProviderInMobileApp(
  provider: ServerProvider | null | undefined,
): boolean {
  if (!provider || !provider.enabled || !provider.installed) return false;
  if (provider.setup?.canAuthenticate === true) return true;
  return provider.driver === "acpRegistry" && provider.setup?.canAuthenticate !== false;
}

/** Whether the provider renders a row inside Settings -> Providers on mobile. */
export function hasMobileProviderAccountRow(
  provider: ServerProvider | null | undefined,
  managedPolicy?: ManagedPolicySummary | null,
): boolean {
  if (!provider || !isManagedDriverAllowed(managedPolicy ?? undefined, provider.driver)) {
    return false;
  }
  return hasDeclaredMobileProviderAccountRow(provider) || provider.driver === "claudeAgent";
}

/** Whether deep-linking to Settings -> Providers gives the user an actionable recovery path. */
export function hasMobileProviderRecoveryAction(
  provider: ServerProvider | null | undefined,
  managedPolicy?: ManagedPolicySummary | null,
): boolean {
  if (!provider || !hasMobileProviderAccountRow(provider, managedPolicy)) return false;
  if (canAuthenticateProviderInMobileApp(provider)) return true;
  if (provider.driver === "claudeAgent") return true;
  return Boolean(provider.setup?.documentationUrl);
}

export function resolveComposerAuthExpiryRecoveryKind(input: {
  readonly composerError: string | null;
  readonly provider: ServerProvider | null | undefined;
  readonly managedPolicy?: ManagedPolicySummary | null;
  readonly canManageProviders: boolean;
}): "reauthenticate" | "open_settings" | null {
  if (!input.canManageProviders || !input.provider || !input.composerError) return null;
  if (!isProviderAuthExpiredMessage(input.composerError)) return null;
  if (!hasMobileProviderRecoveryAction(input.provider, input.managedPolicy)) return null;
  return canAuthenticateProviderInMobileApp(input.provider) ? "reauthenticate" : "open_settings";
}

export function resolveClaudeReauthGuidanceKind(
  provider: ServerProvider,
  instance?: ProviderInstanceConfig | null,
): "external_credentials" | "cli_config_dir" {
  if (
    provider.setup?.canAuthenticate === false ||
    Boolean(provider.auth.endpoint) ||
    (provider.auth.type !== undefined && CLAUDE_EXTERNAL_AUTH_TYPES.has(provider.auth.type)) ||
    instance?.environment?.some(
      (entry) =>
        CLAUDE_EXTERNAL_ENV_NAMES.has(entry.name) &&
        (typeof entry.value !== "string" || entry.value.trim().length > 0),
    )
  ) {
    return "external_credentials";
  }
  return "cli_config_dir";
}

export function providerAuthExpiryDetail(
  provider: ServerProvider | null | undefined,
): string | null {
  if (!isProviderReauthRequired(provider) || !provider) return null;
  if (isProviderAuthExpiredMessage(provider.message)) {
    return provider.message?.trim() || null;
  }
  if (
    provider.auth.status === "unauthenticated" &&
    isProviderAuthExpiredMessage(provider.usageLimits?.unavailable?.message)
  ) {
    return provider.usageLimits?.unavailable?.message?.trim() || null;
  }
  return null;
}

export function providerAuthFailureSignature(provider: ServerProvider): string {
  return [provider.auth.status, providerAuthExpiryDetail(provider) ?? ""].join("\u0000");
}

export function countProvidersRequiringReauth(
  providers: ReadonlyArray<ServerProvider>,
  managedPolicy?: ManagedPolicySummary | null,
): number {
  let count = 0;
  for (const provider of providers) {
    if (!isManagedDriverAllowed(managedPolicy ?? undefined, provider.driver)) continue;
    if (isProviderReauthRequired(provider)) count += 1;
  }
  return count;
}
