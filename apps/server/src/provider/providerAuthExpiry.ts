const NON_AUTH_HTTP_OR_GATEWAY_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http[\s]+)?(?:403|5\d\d)\b/i,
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

function inspectAuthExpiredError(error: unknown, depth: number, seen: Set<unknown>): boolean {
  if (depth > 4 || error === null || error === undefined) return false;
  if (typeof error === "string") return isProviderAuthExpiredMessage(error);
  if (typeof error !== "object") return false;
  if (seen.has(error)) return false;
  seen.add(error);

  const record = error as Record<string, unknown>;
  const status =
    typeof record.status === "number"
      ? record.status
      : typeof record.statusCode === "number"
        ? record.statusCode
        : undefined;
  if (status === 401) return true;
  if (status === 403 || (status !== undefined && status >= 500 && status < 600)) return false;

  for (const key of ["message", "detail", "reason", "error_description", "code", "error"]) {
    const value = record[key];
    if (typeof value === "string" && isProviderAuthExpiredMessage(value)) {
      return true;
    }
  }
  for (const key of ["cause", "data", "error", "response", "body"]) {
    if (key in record && inspectAuthExpiredError(record[key], depth + 1, seen)) {
      return true;
    }
  }
  return false;
}

export function isProviderAuthExpiredError(error: unknown): boolean {
  return inspectAuthExpiredError(error, 0, new Set());
}
