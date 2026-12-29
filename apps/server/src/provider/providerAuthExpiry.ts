const NON_AUTH_HTTP_OR_GATEWAY_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http[\s]+)?(?:403|429|5\d\d)\b/i,
  /\bforbidden\b/i,
  /\bservice[\s]+unavailable\b/i,
  /\bbad[\s]+gateway\b/i,
  /\bgateway[\s]+timeout\b/i,
];

const HARD_REVOCATION_PATTERNS: ReadonlyArray<RegExp> = [
  /refresh[\s_-]*token[\s_-]*(?:was[\s_-]*)?(?:revoked|expired|invalidated|reused|invalid)/i,
  /\binvalid_grant\b/i,
  /\binvalid_refresh_token\b/i,
];

const AUTH_EXPIRED_PATTERNS: ReadonlyArray<RegExp> = [
  ...HARD_REVOCATION_PATTERNS,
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

interface ErrorTreeSignals {
  readonly statuses: Array<number>;
  readonly messages: Array<string>;
}

function collectErrorTreeSignals(
  error: unknown,
  depth: number,
  seen: Set<unknown>,
  signals: ErrorTreeSignals,
): void {
  if (depth > 4 || error === null || error === undefined) return;
  if (typeof error === "string") {
    signals.messages.push(error);
    return;
  }
  if (typeof error !== "object") return;
  if (seen.has(error)) return;
  seen.add(error);

  const record = error as Record<string, unknown>;
  for (const key of ["status", "statusCode", "httpStatus"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value)) {
      signals.statuses.push(value);
    }
  }
  for (const key of ["message", "detail", "reason", "error_description", "code", "error"]) {
    const value = record[key];
    if (typeof value === "string") {
      signals.messages.push(value);
    }
  }
  for (const key of ["cause", "data", "error", "response", "body"]) {
    if (key in record) {
      collectErrorTreeSignals(record[key], depth + 1, seen, signals);
    }
  }
}

export function isProviderAuthExpiredError(error: unknown): boolean {
  const signals: ErrorTreeSignals = { statuses: [], messages: [] };
  collectErrorTreeSignals(error, 0, new Set(), signals);

  const has401 = signals.statuses.includes(401);
  const hasNonAuthStatus = signals.statuses.some(
    (status) => status === 403 || status === 429 || (status >= 500 && status < 600),
  );
  const hasHardRevocation = signals.messages.some((message) =>
    HARD_REVOCATION_PATTERNS.some((pattern) => pattern.test(message)),
  );

  // Explicit 403/429/5xx anywhere in the error tree overrides outer "Unauthorized" text.
  if (hasNonAuthStatus) {
    return has401 && hasHardRevocation;
  }
  if (has401) return true;
  return signals.messages.some((message) => isProviderAuthExpiredMessage(message));
}
