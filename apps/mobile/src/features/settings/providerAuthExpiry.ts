import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
  type ServerProvider,
} from "@t3tools/contracts";

const NON_AUTH_HTTP_OR_GATEWAY_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http[\s]+)?(?:403|429|5\d\d)\b/i,
  /\bforbidden\b/i,
  /\bservice[\s]+unavailable\b/i,
  /\bbad[\s]+gateway\b/i,
  /\bgateway[\s]+timeout\b/i,
];

const AUTH_EXPIRED_PATTERNS: ReadonlyArray<RegExp> = [
  /refresh[\s_-]*token[\s_-]*(?:was[\s_-]*)?(?:revoked|expired|invalidated|reused|invalid)/i,
  /\binvalid_grant\b/i,
  /\binvalid_refresh_token\b/i,
  /\b(?:oauth[\s_-]*|access[\s_-]*|id[\s_-]*)?token[\s_-]*(?:has[\s_-]*)?expired\b/i,
  /\bsession[\s_-]*(?:has[\s_-]*)?expired\b/i,
  /\bauthentication_error\b/i,
  /\b(?:http[\s]+)?401\b(?:\s+unauthorized)?/i,
  /\bauthentication[\s]+expired[\s]+or[\s]+was[\s]+revoked\b/i,
];

const USAGE_PERMISSION_CONTEXT = /\b(?:usage|quota|billing|plan|permission|scope)\b/i;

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

export function isProviderReauthRequired(provider: ServerProvider | null | undefined): boolean {
  if (!provider || !provider.enabled || !provider.installed) return false;
  if (isProviderAuthExpiredMessage(provider.message)) return true;
  return (
    provider.auth.status === "unauthenticated" &&
    isProviderAuthExpiredMessage(provider.usageLimits?.unavailable?.message)
  );
}

export function isProviderAuthExpiryPendingRefresh(input: {
  readonly authPhase: string | null | undefined;
  readonly authStartedAtCheckedAt: string | null;
  readonly providerCheckedAt: string;
}): boolean {
  return (
    input.authPhase === "succeeded" &&
    input.authStartedAtCheckedAt !== null &&
    input.providerCheckedAt === input.authStartedAtCheckedAt
  );
}

export function canAuthenticateProviderInMobileApp(
  provider: ServerProvider | null | undefined,
): boolean {
  if (!provider) return false;
  return Boolean(
    provider.setup?.canAuthenticate || (provider.driver === "acpRegistry" && provider.installed),
  );
}

export function hasMobileProviderAccountRow(
  provider: ServerProvider | null | undefined,
  managedPolicy?: ManagedPolicySummary | null,
): boolean {
  if (!provider || !isManagedDriverAllowed(managedPolicy ?? undefined, provider.driver)) {
    return false;
  }
  return canAuthenticateProviderInMobileApp(provider) || provider.driver === "claudeAgent";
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
