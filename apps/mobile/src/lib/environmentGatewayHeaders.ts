import {
  isSameOriginUrl,
  sameGatewayHeaders,
  sameOriginGatewayHeaders,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";

export interface EnvironmentGatewayHeaderEntry {
  readonly httpBaseUrl: string;
  readonly gatewayHeaders: Readonly<Record<string, string>>;
}

const activeGatewayHeaders = new Map<EnvironmentId, EnvironmentGatewayHeaderEntry>();
const listeners = new Set<() => void>();
let gatewayHeadersVersion = 0;

function notifyGatewayHeaderListeners(): void {
  gatewayHeadersVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeEnvironmentGatewayHeaders(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getEnvironmentGatewayHeadersVersion(): number {
  return gatewayHeadersVersion;
}

export function setEnvironmentGatewayHeaders(
  environmentId: EnvironmentId,
  entry: EnvironmentGatewayHeaderEntry | null,
): void {
  const existing = activeGatewayHeaders.get(environmentId);
  if (entry === null || Object.keys(entry.gatewayHeaders).length === 0) {
    if (existing === undefined) return;
    activeGatewayHeaders.delete(environmentId);
    notifyGatewayHeaderListeners();
    return;
  }
  if (
    existing !== undefined &&
    existing.httpBaseUrl === entry.httpBaseUrl &&
    sameGatewayHeaders(existing.gatewayHeaders, entry.gatewayHeaders)
  ) {
    return;
  }
  activeGatewayHeaders.set(environmentId, entry);
  notifyGatewayHeaderListeners();
}

export function clearAllEnvironmentGatewayHeaders(): void {
  if (activeGatewayHeaders.size === 0) return;
  activeGatewayHeaders.clear();
  notifyGatewayHeaderListeners();
}

/**
 * Returns gateway headers ONLY when an explicit trusted `environmentId` is provided and `url`
 * matches that environment's currently connected origin. Never scans other environments.
 */
export function sameOriginHeadersForEnvironmentUrl(
  environmentId: EnvironmentId | null | undefined,
  url: string,
): Readonly<Record<string, string>> | undefined {
  if (environmentId == null) return undefined;
  const entry = activeGatewayHeaders.get(environmentId);
  if (entry === undefined) return undefined;
  return sameOriginGatewayHeaders(url, entry.httpBaseUrl, entry.gatewayHeaders);
}

export function isSameOriginAsEnvironmentUrl(targetUrl: string, baseUrl: string): boolean {
  return isSameOriginUrl(targetUrl, baseUrl);
}

export function mergeSameOriginHeaders(
  url: string,
  baseHeaders?: Readonly<Record<string, string>>,
  environmentId?: EnvironmentId | null,
): {
  readonly headers: Record<string, string> | undefined;
  readonly hasGatewayHeaders: boolean;
} {
  const gateway = sameOriginHeadersForEnvironmentUrl(environmentId, url);
  if (gateway === undefined && baseHeaders === undefined) {
    return { headers: undefined, hasGatewayHeaders: false };
  }
  return {
    headers: {
      ...gateway,
      ...baseHeaders,
    },
    hasGatewayHeaders: gateway !== undefined,
  };
}
