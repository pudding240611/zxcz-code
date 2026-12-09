export const CF_ACCESS_CLIENT_ID_HEADER = "CF-Access-Client-Id";
export const CF_ACCESS_CLIENT_SECRET_HEADER = "CF-Access-Client-Secret";

export interface CloudflareAccessServiceToken {
  readonly cfAccessClientId?: string;
  readonly cfAccessClientSecret?: string;
  readonly cfAccessOrigin?: string;
}

export interface NormalizedCloudflareAccessServiceToken {
  readonly cfAccessClientId: string;
  readonly cfAccessClientSecret: string;
}

export function httpsOriginOf(rawUrl: string): string | null {
  try {
    const coerced = rawUrl.replace(/^wss:/i, "https:");
    const parsed = new URL(coerced);
    if (parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export type NormalizedCloudflareAccessResult =
  | { readonly ok: true; readonly value: NormalizedCloudflareAccessServiceToken | undefined }
  | { readonly ok: false; readonly reason: "partial" };

export function normalizeCloudflareAccessInput(
  input?: CloudflareAccessServiceToken,
): NormalizedCloudflareAccessResult {
  const clientId = input?.cfAccessClientId?.trim() ?? "";
  const clientSecret = input?.cfAccessClientSecret?.trim() ?? "";
  if (clientId.length === 0 && clientSecret.length === 0) {
    return { ok: true, value: undefined };
  }
  if (clientId.length === 0 || clientSecret.length === 0) {
    return { ok: false, reason: "partial" };
  }
  return {
    ok: true,
    value: {
      cfAccessClientId: clientId,
      cfAccessClientSecret: clientSecret,
    },
  };
}

export function buildCloudflareAccessHeaders(
  input?: CloudflareAccessServiceToken,
): Readonly<Record<string, string>> | undefined {
  const normalized = normalizeCloudflareAccessInput(input);
  if (!normalized.ok || normalized.value === undefined) return undefined;
  return {
    [CF_ACCESS_CLIENT_ID_HEADER]: normalized.value.cfAccessClientId,
    [CF_ACCESS_CLIENT_SECRET_HEADER]: normalized.value.cfAccessClientSecret,
  };
}

/**
 * Returns Cloudflare Access headers only when the target URL uses HTTPS/WSS and matches the
 * credential's bound HTTPS origin (`cfAccessOrigin`). Stored credentials without an explicit
 * bound HTTPS origin never emit headers.
 */
export function buildCloudflareAccessHeadersForTarget(
  input: CloudflareAccessServiceToken | undefined,
  targetUrl: string,
): Readonly<Record<string, string>> | undefined {
  const targetOrigin = httpsOriginOf(targetUrl);
  if (targetOrigin === null) return undefined;
  if (input?.cfAccessOrigin === undefined) return undefined;
  const boundOrigin = httpsOriginOf(input.cfAccessOrigin);
  if (boundOrigin === null || boundOrigin !== targetOrigin) {
    return undefined;
  }
  return buildCloudflareAccessHeaders(input);
}

function normalizedHttpOrigin(rawUrl: string): string | null {
  try {
    const coerced = rawUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");
    const parsed = new URL(coerced);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isSameOriginUrl(targetUrl: string, allowedBaseUrl: string): boolean {
  const targetOrigin = normalizedHttpOrigin(targetUrl);
  const allowedOrigin = normalizedHttpOrigin(allowedBaseUrl);
  return targetOrigin !== null && allowedOrigin !== null && targetOrigin === allowedOrigin;
}

export function sameOriginGatewayHeaders(
  targetUrl: string,
  allowedBaseUrl: string,
  headers?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> | undefined {
  if (headers === undefined) return undefined;
  const entries = Object.entries(headers);
  if (entries.length === 0) return undefined;
  if (!isSameOriginUrl(targetUrl, allowedBaseUrl)) return undefined;
  return headers;
}

export function sameGatewayHeaders(
  left?: Readonly<Record<string, string>>,
  right?: Readonly<Record<string, string>>,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => left[key] === right[key]);
}

export function maskCloudflareAccessClientId(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

const CF_ACCESS_HEADER_LINE_PATTERN =
  /((?:CF-Access-Client-(?:Id|Secret)|cfAccessClient(?:Id|Secret))["']?\s*[:=]\s*["']?)([^\s"',}\]]+)/gi;

export function redactCloudflareAccessText(
  text: string,
  explicitSecrets?: ReadonlyArray<string>,
): string {
  let result = text.replace(CF_ACCESS_HEADER_LINE_PATTERN, "$1[redacted]");
  if (explicitSecrets !== undefined) {
    for (const secret of explicitSecrets) {
      const trimmed = secret.trim();
      if (trimmed.length >= 4) {
        result = result.replaceAll(trimmed, "[redacted]");
      }
    }
  }
  return result;
}

function isCloudflareAccessHostUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "cloudflareaccess.com" ||
      host.endsWith(".cloudflareaccess.com") ||
      parsed.pathname.toLowerCase().includes("/cdn-cgi/access/")
    );
  } catch {
    return /cloudflareaccess\.com|\/cdn-cgi\/access\//i.test(rawUrl);
  }
}

export function isCloudflareAccessBlockedResponse(input: {
  readonly status: number;
  readonly url?: string | null;
  readonly contentType?: string | null;
  readonly location?: string | null;
  readonly bodySnippet?: string | null;
}): boolean {
  if (isCloudflareAccessHostUrl(input.location) || isCloudflareAccessHostUrl(input.url)) {
    return true;
  }
  const contentType = input.contentType?.toLowerCase() ?? "";
  const body = input.bodySnippet ?? "";
  const isHtml =
    contentType.includes("text/html") || /^\s*<!doctype\s+html|^\s*<html\b/i.test(body);
  if (
    isHtml &&
    (input.status === 200 ||
      input.status === 401 ||
      input.status === 403 ||
      input.status === 302) &&
    /cloudflareaccess\.com|cloudflare\s+access|cdn-cgi\/access|cf_authorization|cf-access/i.test(
      body,
    )
  ) {
    return true;
  }
  if (
    (input.status === 401 || input.status === 403) &&
    /cloudflareaccess\.com|cloudflare\s+access|cf-access/i.test(body)
  ) {
    return true;
  }
  return false;
}
