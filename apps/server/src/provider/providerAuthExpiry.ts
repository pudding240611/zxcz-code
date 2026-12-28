const AUTH_EXPIRED_PATTERNS: ReadonlyArray<RegExp> = [
  /refresh[\s_-]*token[\s_-]*(?:was[\s_-]*)?(?:revoked|expired|invalidated|reused|invalid)/i,
  /\binvalid_grant\b/i,
  /\binvalid_refresh_token\b/i,
  /\b(?:oauth[\s_-]*)?token[\s_-]*(?:has[\s_-]*)?expired\b/i,
  /\bsession[\s_-]*(?:has[\s_-]*)?expired\b/i,
  /\bauthentication[\s_-]*error\b/i,
  /\bre-?authenticate\b/i,
  /\b(?:please[\s]+)?(?:log|sign)[\s]+in[\s]+again\b/i,
  /\b(?:http[\s]+)?401\b|\bunauthorized\b/i,
];

export function isProviderAuthExpiredMessage(message: string | null | undefined): boolean {
  if (!message) return false;
  const trimmed = message.trim();
  if (trimmed.length === 0) return false;
  return AUTH_EXPIRED_PATTERNS.some((pattern) => pattern.test(trimmed));
}
