// @effect-diagnostics nodeBuiltinImport:off -- Hub egress proxy binds Node HTTP/TCP/UDS sockets and inspects host network interfaces directly.
import * as NodeCrypto from "node:crypto";
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeTls from "node:tls";

const DEFAULT_CREDENTIAL_PLACEHOLDER_PREFIX = "ZXCZ_EGRESS_CRED_";

const DEFAULT_PLACEHOLDER_PATTERN = /\bZXCZ_EGRESS_CRED_[A-Za-z0-9_-]{4,128}\b/g;

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.com",
  "metadata.azure.internal",
  "metadata.oraclecloud.com",
  "metadata.oci.oraclecloud.com",
]);

const BLOCKED_METADATA_SUFFIXES = [
  ".metadata.google.internal",
  ".metadata.goog",
  ".metadata.azure.internal",
  ".metadata.oraclecloud.com",
  ".metadata.oci.oraclecloud.com",
] as const;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const DISALLOWED_CREDENTIAL_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
]);

type Ipv4Octets = readonly [number, number, number, number];
type Ipv6Hextets = readonly [number, number, number, number, number, number, number, number];

export type CredentialPlacement =
  | "header"
  | "query"
  | "authorization-bearer"
  | "any"
  | { readonly type: "header"; readonly name: string }
  | { readonly type: "query"; readonly name: string };

export interface CredentialBinding {
  readonly realValue: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly placement: CredentialPlacement;
  readonly upgradeToHttps?: boolean | undefined;
}

export interface CredentialRegistration extends CredentialBinding {
  readonly placeholder: string;
}

export interface DnsLookupResult {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<DnsLookupResult>>;

export type AddressGuardDecision =
  | {
      readonly allowed: true;
      readonly address: string;
      readonly family: 4 | 6;
      readonly loopback: boolean;
    }
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly address?: string | undefined;
    };

export type TargetGuardDecision =
  | {
      readonly allowed: true;
      readonly hostname: string;
      readonly port: number;
      readonly resolved: ReadonlyArray<DnsLookupResult>;
      readonly loopback: boolean;
    }
  | {
      readonly allowed: false;
      readonly hostname: string;
      readonly port: number;
      readonly reason: string;
      readonly blockedAddress?: string | undefined;
    };

export interface ResolvedAddressGuardOptions {
  readonly allowedLoopbackPorts?: Iterable<number> | undefined;
  readonly allowPrivateNetworks?: boolean | undefined;
  readonly lookup?: DnsLookupFn | undefined;
  readonly getNetworkInterfaces?:
    | (() => NodeJS.Dict<Array<NodeOS.NetworkInterfaceInfo>>)
    | undefined;
}

export interface RemoteEgressProxyOptions extends ResolvedAddressGuardOptions {
  readonly socketPath?: string | undefined;
  readonly listenHost?: "127.0.0.1" | "::1" | undefined;
  readonly listenPort?: number | undefined;
  readonly allowedHosts?: ReadonlyArray<string> | undefined;
  readonly credentials?: ReadonlyArray<CredentialRegistration> | undefined;
  readonly placeholderPattern?: RegExp | undefined;
  readonly upstreamHttpProxy?: string | undefined;
  readonly upstreamHttpsProxy?: string | undefined;
  readonly upstreamNoProxy?: string | undefined;
  readonly requestTimeoutMs?: number | undefined;
}

export interface RemoteEgressProxyHandle {
  readonly socketPath: string | undefined;
  readonly proxyUrl: string | undefined;
  readonly port: number | undefined;
  readonly guard: ResolvedAddressGuard;
  readonly registerCredential: (placeholder: string, binding: CredentialBinding) => void;
  readonly revokeCredential: (placeholder: string) => boolean;
  readonly close: () => Promise<void>;
  readonly closeSync: () => void;
}

export function createCredentialPlaceholder(label?: string): string {
  const sanitizedLabel = label ? `${label.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24)}_` : "";
  return `${DEFAULT_CREDENTIAL_PLACEHOLDER_PREFIX}${sanitizedLabel}${NodeCrypto.randomBytes(16).toString("hex")}`;
}

function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function parseStrictIpv4(raw: string): Ipv4Octets | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const octets: Array<number> = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isObfuscatedNumericIpv4(host: string): boolean {
  if (parseStrictIpv4(host) !== null) return false;
  if (/^(?:0x[\da-f]+|\d+)$/i.test(host)) return true;
  const parts = host.split(".");
  if (parts.length >= 2 && parts.length <= 4) {
    return parts.every((part) => /^(?:0x[\da-f]+|0[0-7]+|\d+)$/i.test(part));
  }
  return false;
}

function parseIpv6(raw: string): Ipv6Hextets | null {
  let value = raw.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  if (!value.includes(":") || value.includes("%")) return null;

  // Convert mixed IPv4 tail (e.g. ::ffff:169.254.169.254 or 64:ff9b::192.0.0.192) into two hextets.
  const lastColon = value.lastIndexOf(":");
  const tailToken = value.slice(lastColon + 1);
  if (tailToken.includes(".")) {
    const ipv4 = parseStrictIpv4(tailToken);
    if (ipv4 === null) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const allParts = [...left, ...right];
  if (allParts.some((part) => !/^[\da-f]{1,4}$/.test(part))) return null;
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return null;
  }
  const expanded = [
    ...left.map((part) => Number.parseInt(part, 16)),
    ...Array.from({ length: missing }, () => 0),
    ...right.map((part) => Number.parseInt(part, 16)),
  ];
  if (expanded.length !== 8) return null;
  return [
    expanded[0]!,
    expanded[1]!,
    expanded[2]!,
    expanded[3]!,
    expanded[4]!,
    expanded[5]!,
    expanded[6]!,
    expanded[7]!,
  ];
}

function canonicalIpv4(octets: Ipv4Octets): string {
  return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`;
}

function canonicalIpv6(hextets: Ipv6Hextets): string {
  return hextets.map((part) => part.toString(16).padStart(4, "0")).join(":");
}

function isLoopbackRequestHostname(normalizedHost: string): boolean {
  return (
    normalizedHost === "localhost" || normalizedHost === "127.0.0.1" || normalizedHost === "::1"
  );
}

function isOracleIpv6Metadata(h: Ipv6Hextets): boolean {
  return (
    h[0] === 0xfd00 &&
    h[1] === 0x00c1 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0xa9fe &&
    h[7] === 0xa9fe
  );
}

function isAwsIpv6Metadata(h: Ipv6Hextets): boolean {
  return (
    h[0] === 0xfd00 &&
    h[1] === 0x0ec2 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0 &&
    h[7] === 0x0254
  );
}

function isGcpIpv6Metadata(h: Ipv6Hextets): boolean {
  return (
    h[0] === 0xfd20 &&
    h[1] === 0x00ce &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0 &&
    h[7] === 0x0254
  );
}

function isCloudMetadataIpv4(octets: Ipv4Octets): string | undefined {
  const [a, b, c, d] = octets;
  if (a === 169 && b === 254 && (c === 169 || c === 170)) {
    return "cloud-metadata-ipv4";
  }
  if (a === 192 && b === 0 && c === 0 && d === 192) {
    return "oracle-cloud-metadata-ipv4";
  }
  if (a === 100 && b === 100 && c === 100 && d === 200) {
    return "alibaba-cloud-metadata-ipv4";
  }
  return undefined;
}

function collectHostInterfaceIps(
  getNetworkInterfaces: () => NodeJS.Dict<Array<NodeOS.NetworkInterfaceInfo>>,
): {
  readonly ipv4: ReadonlySet<string>;
  readonly ipv6: ReadonlySet<string>;
} {
  const ipv4 = new Set<string>();
  const ipv6 = new Set<string>();
  const interfaces = getNetworkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const raw = entry.address.split("%", 1)[0] ?? "";
      const parsedV4 = parseStrictIpv4(raw);
      if (parsedV4 !== null) {
        if (parsedV4[0] !== 127) {
          ipv4.add(canonicalIpv4(parsedV4));
        }
        continue;
      }
      const parsedV6 = parseIpv6(raw);
      if (parsedV6 !== null) {
        const isLoopback =
          parsedV6[0] === 0 &&
          parsedV6[1] === 0 &&
          parsedV6[2] === 0 &&
          parsedV6[3] === 0 &&
          parsedV6[4] === 0 &&
          parsedV6[5] === 0 &&
          parsedV6[6] === 0 &&
          parsedV6[7] === 1;
        if (!isLoopback) {
          ipv6.add(canonicalIpv6(parsedV6));
        }
      }
    }
  }
  return { ipv4, ipv6 };
}

function defaultDnsLookup(hostname: string): Promise<ReadonlyArray<DnsLookupResult>> {
  return NodeDns.promises.lookup(hostname, { all: true, verbatim: true }).then((entries) =>
    entries.map((entry) => ({
      address: entry.address,
      family: entry.family === 6 ? 6 : 4,
    })),
  );
}

export class ResolvedAddressGuard {
  private readonly allowedLoopbackPorts: ReadonlySet<number>;
  private readonly allowPrivateNetworks: boolean;
  private readonly lookup: DnsLookupFn;
  private readonly getNetworkInterfaces: () => NodeJS.Dict<Array<NodeOS.NetworkInterfaceInfo>>;

  constructor(options?: ResolvedAddressGuardOptions) {
    const validPorts = new Set<number>();
    for (const port of options?.allowedLoopbackPorts ?? []) {
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        validPorts.add(port);
      }
    }
    this.allowedLoopbackPorts = validPorts;
    this.allowPrivateNetworks = options?.allowPrivateNetworks === true;
    this.lookup = options?.lookup ?? defaultDnsLookup;
    this.getNetworkInterfaces = options?.getNetworkInterfaces ?? NodeOS.networkInterfaces;
  }

  isAllowedLoopbackPort(port: number): boolean {
    return this.allowedLoopbackPorts.has(port);
  }

  checkHostname(
    rawHostname: string,
  ):
    | { readonly allowed: true; readonly normalized: string }
    | { readonly allowed: false; readonly reason: string } {
    if (!rawHostname || rawHostname.includes("..") || /[\s@\\/\u0000-\u001f]/.test(rawHostname)) {
      return { allowed: false, reason: "invalid-hostname" };
    }
    if (rawHostname.includes("%")) {
      return { allowed: false, reason: "ipv6-zone-id-disallowed" };
    }
    const normalized = normalizeHost(rawHostname);
    if (!normalized) {
      return { allowed: false, reason: "invalid-hostname" };
    }
    if (
      BLOCKED_METADATA_HOSTS.has(normalized) ||
      BLOCKED_METADATA_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
    ) {
      return { allowed: false, reason: "cloud-metadata-hostname" };
    }
    if (!normalized.includes(":") && isObfuscatedNumericIpv4(normalized)) {
      return { allowed: false, reason: "non-canonical-numeric-ipv4" };
    }
    return { allowed: true, normalized };
  }

  private checkIpv4Octets(
    octets: Ipv4Octets,
    context: {
      readonly normalizedHost: string;
      readonly port: number;
      readonly allowLoopback: boolean;
      readonly hostIps: ReadonlySet<string>;
      readonly prefixReason?: string | undefined;
    },
  ):
    | { readonly allowed: true; readonly loopback: boolean }
    | { readonly allowed: false; readonly reason: string } {
    const tag = (reason: string) =>
      context.prefixReason ? `${context.prefixReason}:${reason}` : reason;

    const metadataReason = isCloudMetadataIpv4(octets);
    if (metadataReason !== undefined) {
      return { allowed: false, reason: tag(metadataReason) };
    }

    const [a, b, c] = octets;
    if (a === 0) {
      return { allowed: false, reason: tag("unspecified-ipv4") };
    }
    if (a === 169 && b === 254) {
      return { allowed: false, reason: tag("link-local-ipv4") };
    }
    if (a === 192 && b === 0 && c === 0) {
      return { allowed: false, reason: tag("ietf-protocol-assignment-ipv4") };
    }
    if (a >= 224) {
      return { allowed: false, reason: tag("multicast-or-reserved-ipv4") };
    }
    if (a === 127) {
      const isCanonicalLoopback = a === 127 && b === 0 && c === 0 && octets[3] === 1;
      if (
        isCanonicalLoopback &&
        context.allowLoopback &&
        isLoopbackRequestHostname(context.normalizedHost) &&
        this.allowedLoopbackPorts.has(context.port)
      ) {
        return { allowed: true, loopback: true };
      }
      return { allowed: false, reason: tag("loopback-port-not-allowed") };
    }

    const canonical = canonicalIpv4(octets);
    if (context.hostIps.has(canonical)) {
      return { allowed: false, reason: tag("host-interface-address") };
    }

    if (!this.allowPrivateNetworks) {
      const isPrivate =
        a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127);
      if (isPrivate) {
        return { allowed: false, reason: tag("private-network-ipv4") };
      }
    }

    return { allowed: true, loopback: false };
  }

  checkAddress(
    rawAddress: string,
    context: { readonly hostname: string; readonly port: number },
  ): AddressGuardDecision {
    const hostCheck = this.checkHostname(context.hostname);
    if (!hostCheck.allowed) {
      return { allowed: false, reason: hostCheck.reason, address: rawAddress };
    }
    const normalizedHost = hostCheck.normalized;
    const trimmed = rawAddress.trim().replace(/^\[|\]$/g, "");
    if (trimmed.includes("%")) {
      return { allowed: false, reason: "ipv6-zone-id-disallowed", address: rawAddress };
    }

    const hostIps = collectHostInterfaceIps(this.getNetworkInterfaces);
    const ipv4 = parseStrictIpv4(trimmed);
    if (ipv4 !== null) {
      const decision = this.checkIpv4Octets(ipv4, {
        normalizedHost,
        port: context.port,
        allowLoopback: true,
        hostIps: hostIps.ipv4,
      });
      if (!decision.allowed) {
        return { allowed: false, reason: decision.reason, address: canonicalIpv4(ipv4) };
      }
      return {
        allowed: true,
        address: canonicalIpv4(ipv4),
        family: 4,
        loopback: decision.loopback,
      };
    }

    const ipv6 = parseIpv6(trimmed);
    if (ipv6 === null) {
      return { allowed: false, reason: "unparseable-ip-address", address: rawAddress };
    }

    // Unspecified ::
    if (ipv6.every((h) => h === 0)) {
      return { allowed: false, reason: "unspecified-ipv6", address: trimmed };
    }
    // Loopback ::1
    if (ipv6.slice(0, 7).every((h) => h === 0) && ipv6[7] === 1) {
      if (
        isLoopbackRequestHostname(normalizedHost) &&
        this.allowedLoopbackPorts.has(context.port)
      ) {
        return { allowed: true, address: "::1", family: 6, loopback: true };
      }
      return { allowed: false, reason: "loopback-port-not-allowed", address: "::1" };
    }
    // Non-overridable IPv6 cloud metadata endpoints.
    if (isOracleIpv6Metadata(ipv6)) {
      return { allowed: false, reason: "oracle-cloud-metadata-ipv6", address: trimmed };
    }
    if (isAwsIpv6Metadata(ipv6)) {
      return { allowed: false, reason: "aws-cloud-metadata-ipv6", address: trimmed };
    }
    if (isGcpIpv6Metadata(ipv6)) {
      return { allowed: false, reason: "gcp-cloud-metadata-ipv6", address: trimmed };
    }
    // Link-local fe80::/10, site-local fec0::/10, multicast ff00::/8.
    if ((ipv6[0] & 0xffc0) === 0xfe80) {
      return { allowed: false, reason: "link-local-ipv6", address: trimmed };
    }
    if ((ipv6[0] & 0xffc0) === 0xfec0) {
      return { allowed: false, reason: "site-local-ipv6", address: trimmed };
    }
    if ((ipv6[0] & 0xff00) === 0xff00) {
      return { allowed: false, reason: "multicast-ipv6", address: trimmed };
    }
    if (hostIps.ipv6.has(canonicalIpv6(ipv6))) {
      return { allowed: false, reason: "host-interface-address", address: trimmed };
    }

    // IPv4-mapped ::ffff:0:0/96
    if (
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0xffff
    ) {
      const embedded: Ipv4Octets = [ipv6[6] >>> 8, ipv6[6] & 0xff, ipv6[7] >>> 8, ipv6[7] & 0xff];
      const decision = this.checkIpv4Octets(embedded, {
        normalizedHost,
        port: context.port,
        allowLoopback: true,
        hostIps: hostIps.ipv4,
        prefixReason: "ipv4-mapped-ipv6",
      });
      if (!decision.allowed) {
        return { allowed: false, reason: decision.reason, address: trimmed };
      }
      return { allowed: true, address: trimmed, family: 6, loopback: decision.loopback };
    }

    // IPv4-compatible ::/96 (deprecated)
    if (
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0
    ) {
      const embedded: Ipv4Octets = [ipv6[6] >>> 8, ipv6[6] & 0xff, ipv6[7] >>> 8, ipv6[7] & 0xff];
      const decision = this.checkIpv4Octets(embedded, {
        normalizedHost,
        port: context.port,
        allowLoopback: false,
        hostIps: hostIps.ipv4,
        prefixReason: "ipv4-compatible-ipv6",
      });
      if (!decision.allowed) {
        return { allowed: false, reason: decision.reason, address: trimmed };
      }
      return { allowed: false, reason: "deprecated-ipv4-compatible-ipv6", address: trimmed };
    }

    // IPv4-translated ::ffff:0:0:0/96
    if (
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0xffff &&
      ipv6[5] === 0
    ) {
      const embedded: Ipv4Octets = [ipv6[6] >>> 8, ipv6[6] & 0xff, ipv6[7] >>> 8, ipv6[7] & 0xff];
      const decision = this.checkIpv4Octets(embedded, {
        normalizedHost,
        port: context.port,
        allowLoopback: false,
        hostIps: hostIps.ipv4,
        prefixReason: "ipv4-translated-ipv6",
      });
      if (!decision.allowed) {
        return { allowed: false, reason: decision.reason, address: trimmed };
      }
      return { allowed: false, reason: "ipv4-translated-ipv6-disallowed", address: trimmed };
    }

    // NAT64 well-known 64:ff9b::/96 (RFC 6052)
    if (
      ipv6[0] === 0x0064 &&
      ipv6[1] === 0xff9b &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0
    ) {
      const embedded: Ipv4Octets = [ipv6[6] >>> 8, ipv6[6] & 0xff, ipv6[7] >>> 8, ipv6[7] & 0xff];
      const decision = this.checkIpv4Octets(embedded, {
        normalizedHost,
        port: context.port,
        allowLoopback: false,
        hostIps: hostIps.ipv4,
        prefixReason: "nat64",
      });
      if (!decision.allowed) {
        return { allowed: false, reason: decision.reason, address: trimmed };
      }
      return { allowed: true, address: trimmed, family: 6, loopback: false };
    }

    // NAT64 local-use 64:ff9b:1::/48 (RFC 8215)
    if (ipv6[0] === 0x0064 && ipv6[1] === 0xff9b && ipv6[2] === 0x0001) {
      const embedded: Ipv4Octets = [ipv6[6] >>> 8, ipv6[6] & 0xff, ipv6[7] >>> 8, ipv6[7] & 0xff];
      const decision = this.checkIpv4Octets(embedded, {
        normalizedHost,
        port: context.port,
        allowLoopback: false,
        hostIps: hostIps.ipv4,
        prefixReason: "nat64-local",
      });
      return {
        allowed: false,
        reason: decision.allowed ? "nat64-local-disallowed" : decision.reason,
        address: trimmed,
      };
    }

    // 6to4 2002::/16 (RFC 3056) embeds IPv4 in hextets 1..2.
    if (ipv6[0] === 0x2002) {
      const embedded: Ipv4Octets = [ipv6[1] >>> 8, ipv6[1] & 0xff, ipv6[2] >>> 8, ipv6[2] & 0xff];
      const decision = this.checkIpv4Octets(embedded, {
        normalizedHost,
        port: context.port,
        allowLoopback: false,
        hostIps: hostIps.ipv4,
        prefixReason: "6to4",
      });
      return {
        allowed: false,
        reason: decision.allowed ? "6to4-tunnel-disallowed" : decision.reason,
        address: trimmed,
      };
    }

    // Teredo 2001:0000::/32 (RFC 4380) embeds server IPv4 in hextets 2..3 and inverted client IPv4 in hextets 6..7.
    if (ipv6[0] === 0x2001 && ipv6[1] === 0x0000) {
      const clientIpv4: Ipv4Octets = [
        (ipv6[6] >>> 8) ^ 0xff,
        (ipv6[6] & 0xff) ^ 0xff,
        (ipv6[7] >>> 8) ^ 0xff,
        (ipv6[7] & 0xff) ^ 0xff,
      ];
      const clientDecision = this.checkIpv4Octets(clientIpv4, {
        normalizedHost,
        port: context.port,
        allowLoopback: false,
        hostIps: hostIps.ipv4,
        prefixReason: "teredo-client",
      });
      if (!clientDecision.allowed) {
        return { allowed: false, reason: clientDecision.reason, address: trimmed };
      }
      const serverIpv4: Ipv4Octets = [ipv6[2] >>> 8, ipv6[2] & 0xff, ipv6[3] >>> 8, ipv6[3] & 0xff];
      const serverDecision = this.checkIpv4Octets(serverIpv4, {
        normalizedHost,
        port: context.port,
        allowLoopback: false,
        hostIps: hostIps.ipv4,
        prefixReason: "teredo-server",
      });
      return {
        allowed: false,
        reason: serverDecision.allowed ? "teredo-tunnel-disallowed" : serverDecision.reason,
        address: trimmed,
      };
    }

    // Unique local fc00::/7 (metadata fd00:c1::a9fe:a9fe & fd00:ec2::254 already rejected above).
    if (!this.allowPrivateNetworks && (ipv6[0] & 0xfe00) === 0xfc00) {
      return { allowed: false, reason: "private-network-ipv6", address: trimmed };
    }

    return { allowed: true, address: trimmed, family: 6, loopback: false };
  }

  async resolveAndValidate(rawHostname: string, port: number): Promise<TargetGuardDecision> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { allowed: false, hostname: rawHostname, port, reason: "invalid-port" };
    }
    const hostCheck = this.checkHostname(rawHostname);
    if (!hostCheck.allowed) {
      return { allowed: false, hostname: rawHostname, port, reason: hostCheck.reason };
    }
    const normalized = hostCheck.normalized;

    // IP literals skip DNS and are evaluated directly.
    if (parseStrictIpv4(normalized) !== null || normalized.includes(":")) {
      const decision = this.checkAddress(normalized, { hostname: normalized, port });
      if (!decision.allowed) {
        return {
          allowed: false,
          hostname: normalized,
          port,
          reason: decision.reason,
          blockedAddress: decision.address,
        };
      }
      return {
        allowed: true,
        hostname: normalized,
        port,
        resolved: [{ address: decision.address, family: decision.family }],
        loopback: decision.loopback,
      };
    }

    let resolved: ReadonlyArray<DnsLookupResult>;
    try {
      resolved = await this.lookup(normalized);
    } catch {
      return { allowed: false, hostname: normalized, port, reason: "dns-lookup-failed" };
    }
    if (resolved.length === 0) {
      return { allowed: false, hostname: normalized, port, reason: "dns-empty-result" };
    }

    let allLoopback = true;
    const validated: Array<DnsLookupResult> = [];
    for (const entry of resolved) {
      const decision = this.checkAddress(entry.address, { hostname: normalized, port });
      if (!decision.allowed) {
        return {
          allowed: false,
          hostname: normalized,
          port,
          reason: decision.reason,
          blockedAddress: decision.address,
        };
      }
      if (!decision.loopback) allLoopback = false;
      validated.push({ address: decision.address, family: decision.family });
    }

    return {
      allowed: true,
      hostname: normalized,
      port,
      resolved: validated,
      loopback: allLoopback,
    };
  }
}

export function matchesAllowedHost(hostname: string, allowedHosts: ReadonlyArray<string>): boolean {
  const normalized = normalizeHost(hostname);
  if (!normalized) return false;
  for (const rawPattern of allowedHosts) {
    const pattern = normalizeHost(rawPattern);
    if (!pattern || pattern === "*") continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".example.com"
      if (suffix.length > 1 && normalized.endsWith(suffix) && normalized.length > suffix.length) {
        return true;
      }
      continue;
    }
    if (normalized === pattern) return true;
  }
  return false;
}

export function extractAuthorizedMcpEndpoints(endpoints: ReadonlyArray<string>): {
  readonly loopbackPorts: ReadonlyArray<number>;
  readonly noProxyEntries: ReadonlyArray<string>;
} {
  const loopbackPorts = new Set<number>();
  const noProxyEntries = new Set<string>();
  for (const raw of endpoints) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const normalizedHost = normalizeHost(parsed.hostname);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (isLoopbackRequestHostname(normalizedHost)) {
      loopbackPorts.add(port);
      noProxyEntries.add(`127.0.0.1:${port}`);
      noProxyEntries.add(`localhost:${port}`);
    }
  }
  return {
    loopbackPorts: Array.from(loopbackPorts),
    noProxyEntries: Array.from(noProxyEntries),
  };
}

function matchesNoProxy(hostname: string, port: number, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const normalized = normalizeHost(hostname);
  for (const rawEntry of noProxy.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    let hostPart = entry;
    let portPart: number | undefined;
    if (entry.startsWith("[")) {
      const closeIdx = entry.indexOf("]");
      if (closeIdx === -1) continue;
      hostPart = entry.slice(1, closeIdx);
      const rest = entry.slice(closeIdx + 1);
      if (rest.startsWith(":")) {
        const parsedPort = Number(rest.slice(1));
        if (!Number.isInteger(parsedPort)) continue;
        portPart = parsedPort;
      }
    } else {
      const colonIdx = entry.lastIndexOf(":");
      if (colonIdx > 0 && entry.indexOf(":") === colonIdx) {
        const parsedPort = Number(entry.slice(colonIdx + 1));
        if (Number.isInteger(parsedPort)) {
          hostPart = entry.slice(0, colonIdx);
          portPart = parsedPort;
        }
      }
    }
    if (portPart !== undefined && portPart !== port) continue;
    const normalizedEntry = normalizeHost(hostPart.replace(/^\*\./, "."));
    if (hostPart.startsWith(".") || hostPart.startsWith("*.")) {
      const suffix = normalizedEntry.startsWith(".") ? normalizedEntry : `.${normalizedEntry}`;
      if (normalized === suffix.slice(1) || normalized.endsWith(suffix)) return true;
    } else if (normalized === normalizedEntry) {
      return true;
    }
  }
  return false;
}

function parseUpstreamProxyUrl(raw: string | undefined): URL | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function buildProxyAuthorizationHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const decoded = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(decoded, "utf8").toString("base64")}`;
}

function parseConnectAuthority(
  rawTarget: string,
): { readonly host: string; readonly port: number } | undefined {
  const target = rawTarget.trim();
  if (!target) return undefined;
  if (target.startsWith("[")) {
    const closeIdx = target.indexOf("]");
    if (closeIdx === -1) return undefined;
    const host = target.slice(1, closeIdx);
    const rest = target.slice(closeIdx + 1);
    if (!rest.startsWith(":")) return undefined;
    const port = Number(rest.slice(1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { host, port };
  }
  const colonIdx = target.lastIndexOf(":");
  if (colonIdx <= 0) return undefined;
  const host = target.slice(0, colonIdx);
  const port = Number(target.slice(colonIdx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

function cloneGlobalRegex(regex: RegExp): RegExp {
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  return new RegExp(regex.source, flags);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function headerValueMatchesPlacement(
  headerName: string,
  headerValue: string,
  placeholder: string,
  placement: CredentialPlacement,
): boolean {
  const lower = headerName.toLowerCase();
  if (DISALLOWED_CREDENTIAL_HEADERS.has(lower)) return false;
  if (placement === "any" || placement === "header") return true;
  if (placement === "authorization-bearer") {
    if (lower !== "authorization") return false;
    return new RegExp(`^Bearer\\s+${escapeRegExp(placeholder)}$`, "i").test(headerValue.trim());
  }
  if (typeof placement === "object" && placement.type === "header") {
    return lower === placement.name.toLowerCase();
  }
  return false;
}

function queryParamMatchesPlacement(paramName: string, placement: CredentialPlacement): boolean {
  if (placement === "any" || placement === "query") return true;
  if (typeof placement === "object" && placement.type === "query") {
    return paramName === placement.name;
  }
  return false;
}

function createPinnedLookup(pinned: DnsLookupResult) {
  return (
    _hostname: string,
    options:
      | NodeDns.LookupOptions
      | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
    callback?: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<NodeDns.LookupAddress>,
      family?: number,
    ) => void,
  ): void => {
    if (typeof options === "function") {
      options(null, pinned.address, pinned.family);
      return;
    }
    if (!callback) return;
    if (options.all) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }
    callback(null, pinned.address, pinned.family);
  };
}

function writeJsonError(res: NodeHttp.ServerResponse, statusCode: number, reason: string): void {
  if (res.headersSent) return;
  const body = JSON.stringify({ error: reason });
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    connection: "close",
  });
  res.end(body);
}

function collectConnectionHopByHopHeaders(
  headers: NodeHttp.IncomingHttpHeaders,
): ReadonlySet<string> {
  const dynamic = new Set<string>(HOP_BY_HOP_HEADERS);
  const connectionHeader = headers.connection;
  if (connectionHeader === undefined) return dynamic;
  const rawValues = Array.isArray(connectionHeader) ? connectionHeader : [connectionHeader];
  for (const raw of rawValues) {
    for (const token of raw.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized) dynamic.add(normalized);
    }
  }
  return dynamic;
}

function scrubResponseHeaders(
  headers: NodeHttp.IncomingHttpHeaders,
  substitutions: ReadonlyArray<{ readonly placeholder: string; readonly realValue: string }>,
  dropContentLength = false,
): NodeHttp.OutgoingHttpHeaders {
  const hopByHop = collectConnectionHopByHopHeaders(headers);
  const out: NodeHttp.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (hopByHop.has(lower)) continue;
    if (dropContentLength && lower === "content-length") continue;
    if (substitutions.length === 0) {
      out[key] = value;
      continue;
    }
    const scrub = (text: string): string => {
      let result = text;
      for (const sub of substitutions) {
        if (sub.realValue.length > 0 && result.includes(sub.realValue)) {
          result = result.split(sub.realValue).join(sub.placeholder);
        }
      }
      return result;
    };
    out[key] = Array.isArray(value) ? value.map(scrub) : scrub(value);
  }
  return out;
}

function pipeScrubbedResponseBody(
  upstreamRes: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  substitutions: ReadonlyArray<{ readonly placeholder: string; readonly realValue: string }>,
): void {
  if (substitutions.length === 0) {
    upstreamRes.pipe(res);
    return;
  }
  const maxSecretLen = substitutions.reduce((max, sub) => Math.max(max, sub.realValue.length), 0);
  const overlapLen = Math.max(0, maxSecretLen - 1);
  let tail = "";
  const scrubText = (input: string): string => {
    let out = input;
    for (const sub of substitutions) {
      if (sub.realValue.length > 0 && out.includes(sub.realValue)) {
        out = out.split(sub.realValue).join(sub.placeholder);
      }
    }
    return out;
  };
  upstreamRes.on("data", (chunk: Buffer) => {
    const combined = tail + chunk.toString("utf8");
    const scrubbed = scrubText(combined);
    if (overlapLen > 0 && scrubbed.length > overlapLen) {
      const flushPart = scrubbed.slice(0, scrubbed.length - overlapLen);
      tail = scrubbed.slice(scrubbed.length - overlapLen);
      res.write(flushPart, "utf8");
    } else {
      tail = scrubbed;
    }
  });
  upstreamRes.on("end", () => {
    if (tail.length > 0) {
      res.write(scrubText(tail), "utf8");
      tail = "";
    }
    res.end();
  });
  upstreamRes.on("error", () => {
    if (!res.writableEnded) res.end();
  });
}

interface EgressProxyServerState {
  readonly server: NodeHttp.Server;
  readonly guard: ResolvedAddressGuard;
  readonly registerCredential: (placeholder: string, binding: CredentialBinding) => void;
  readonly revokeCredential: (placeholder: string) => boolean;
  readonly destroyOpenSockets: () => void;
}

function createEgressProxyServer(options?: RemoteEgressProxyOptions): EgressProxyServerState {
  const guard = new ResolvedAddressGuard(options);
  const activeCredentials = new Map<string, CredentialBinding>();
  const revokedCredentials = new Set<string>();
  const placeholderPattern = options?.placeholderPattern ?? DEFAULT_PLACEHOLDER_PATTERN;
  const globalAllowedHosts = options?.allowedHosts;
  const upstreamHttpProxy = parseUpstreamProxyUrl(options?.upstreamHttpProxy);
  const upstreamHttpsProxy =
    parseUpstreamProxyUrl(options?.upstreamHttpsProxy) ?? upstreamHttpProxy;
  const upstreamNoProxy = options?.upstreamNoProxy;
  const requestTimeoutMs = options?.requestTimeoutMs ?? 30_000;
  const openSockets = new Set<NodeNet.Socket>();

  const registerCredential = (placeholder: string, binding: CredentialBinding): void => {
    const trimmedPlaceholder = placeholder.trim();
    if (!trimmedPlaceholder) {
      throw new Error("Credential placeholder must be non-empty.");
    }
    if (!binding.realValue) {
      throw new Error("Credential realValue must be non-empty.");
    }
    const validHosts = binding.allowedHosts
      .map((host) => normalizeHost(host))
      .filter((host) => host.length > 0 && host !== "*");
    if (validHosts.length === 0) {
      throw new Error("Credential binding must specify at least one concrete allowedHost.");
    }
    revokedCredentials.delete(trimmedPlaceholder);
    activeCredentials.set(trimmedPlaceholder, {
      ...binding,
      allowedHosts: validHosts,
    });
  };

  const revokeCredential = (placeholder: string): boolean => {
    const trimmedPlaceholder = placeholder.trim();
    const existed = activeCredentials.delete(trimmedPlaceholder);
    if (trimmedPlaceholder) {
      revokedCredentials.add(trimmedPlaceholder);
    }
    return existed;
  };

  for (const cred of options?.credentials ?? []) {
    registerCredential(cred.placeholder, cred);
  }

  const findPlaceholdersInText = (text: string): ReadonlySet<string> => {
    const found = new Set<string>();
    const regex = cloneGlobalRegex(placeholderPattern);
    for (const match of text.matchAll(regex)) {
      if (match[0]) found.add(match[0]);
    }
    for (const key of activeCredentials.keys()) {
      if (text.includes(key)) found.add(key);
    }
    for (const key of revokedCredentials) {
      if (text.includes(key)) found.add(key);
    }
    return found;
  };

  const inspectAndSubstituteRequest = (input: {
    readonly targetUrl: URL;
    readonly targetHost: string;
    readonly headers: NodeHttp.IncomingHttpHeaders;
  }):
    | {
        readonly ok: true;
        readonly outboundUrl: URL;
        readonly outboundHeaders: NodeHttp.OutgoingHttpHeaders;
        readonly usedBindings: ReadonlyArray<{
          readonly placeholder: string;
          readonly binding: CredentialBinding;
        }>;
        readonly upgradeToHttps: boolean;
      }
    | { readonly ok: false; readonly reason: string } => {
    const usedBindings = new Map<string, CredentialBinding>();
    let upgradeToHttps = false;

    const validatePlaceholder = (
      token: string,
      checkPlacement: (binding: CredentialBinding) => boolean,
    ):
      | { readonly ok: true; readonly binding: CredentialBinding }
      | { readonly ok: false; readonly reason: string } => {
      if (revokedCredentials.has(token)) {
        return { ok: false, reason: "revoked-credential-placeholder" };
      }
      const binding = activeCredentials.get(token);
      if (binding === undefined) {
        return { ok: false, reason: "unknown-credential-placeholder" };
      }
      if (!checkPlacement(binding)) {
        return { ok: false, reason: "credential-placeholder-disallowed-placement" };
      }
      if (!matchesAllowedHost(input.targetHost, binding.allowedHosts)) {
        return { ok: false, reason: "credential-placeholder-host-not-allowed" };
      }
      usedBindings.set(token, binding);
      if (binding.upgradeToHttps === true) {
        upgradeToHttps = true;
      }
      return { ok: true, binding };
    };

    // Never allow placeholders in URL authority or path segments (only allowed in query when placement permits).
    const authorityText = [
      decodeURIComponentSafe(input.targetUrl.username),
      decodeURIComponentSafe(input.targetUrl.password),
      decodeURIComponentSafe(input.targetUrl.hostname),
    ].join(" ");
    const disallowedUrlTokens = new Set<string>([
      ...findPlaceholdersInText(authorityText),
      ...findPlaceholdersInText(decodeURIComponentSafe(input.targetUrl.pathname)),
    ]);
    if (disallowedUrlTokens.size > 0) {
      for (const token of disallowedUrlTokens) {
        if (revokedCredentials.has(token)) {
          return { ok: false, reason: "revoked-credential-placeholder" };
        }
        if (!activeCredentials.has(token)) {
          return { ok: false, reason: "unknown-credential-placeholder" };
        }
      }
      return { ok: false, reason: "credential-placeholder-disallowed-placement" };
    }

    // Inspect and substitute query parameters.
    const outboundUrl = new URL(input.targetUrl.toString());
    const rebuiltParams = new URLSearchParams();
    for (const [paramName, paramValue] of input.targetUrl.searchParams.entries()) {
      const nameTokens = findPlaceholdersInText(paramName);
      if (nameTokens.size > 0) {
        return { ok: false, reason: "credential-placeholder-disallowed-placement" };
      }
      let nextValue = paramValue;
      const valueTokens = findPlaceholdersInText(paramValue);
      for (const token of valueTokens) {
        const checked = validatePlaceholder(token, (binding) =>
          queryParamMatchesPlacement(paramName, binding.placement),
        );
        if (!checked.ok) return checked;
        nextValue = nextValue.split(token).join(checked.binding.realValue);
      }
      rebuiltParams.append(paramName, nextValue);
    }
    const serializedQuery = rebuiltParams.toString();
    outboundUrl.search = serializedQuery.length > 0 ? `?${serializedQuery}` : "";

    // Inspect and substitute request headers, stripping RFC 9110 static + Connection-listed hop-by-hop headers.
    const hopByHopHeaders = collectConnectionHopByHopHeaders(input.headers);
    const hadTransferEncoding = input.headers["transfer-encoding"] !== undefined;
    const outboundHeaders: NodeHttp.OutgoingHttpHeaders = {};
    for (const [rawKey, rawValue] of Object.entries(input.headers)) {
      if (rawValue === undefined) continue;
      if (findPlaceholdersInText(rawKey).size > 0) {
        return { ok: false, reason: "credential-placeholder-disallowed-placement" };
      }
      const lowerKey = rawKey.toLowerCase();
      const values = Array.isArray(rawValue) ? rawValue : [rawValue];
      const substitutedValues: Array<string> = [];
      for (const value of values) {
        let nextValue = value;
        const tokens = findPlaceholdersInText(value);
        for (const token of tokens) {
          const checked = validatePlaceholder(token, (binding) =>
            headerValueMatchesPlacement(lowerKey, value, token, binding.placement),
          );
          if (!checked.ok) return checked;
          nextValue = nextValue.split(token).join(checked.binding.realValue);
        }
        substitutedValues.push(nextValue);
      }
      if (hopByHopHeaders.has(lowerKey)) continue;
      outboundHeaders[rawKey] = Array.isArray(rawValue) ? substitutedValues : substitutedValues[0]!;
    }
    if (hadTransferEncoding && outboundHeaders["content-length"] === undefined) {
      outboundHeaders["transfer-encoding"] = "chunked";
    }

    if (upgradeToHttps && outboundUrl.protocol === "http:") {
      outboundUrl.protocol = "https:";
    }

    return {
      ok: true,
      outboundUrl,
      outboundHeaders,
      usedBindings: Array.from(usedBindings.entries()).map(([placeholder, binding]) => ({
        placeholder,
        binding,
      })),
      upgradeToHttps,
    };
  };

  const trackSocket = (socket: NodeNet.Socket): void => {
    openSockets.add(socket);
    socket.once("close", () => {
      openSockets.delete(socket);
    });
  };

  const server = NodeHttp.createServer((req, res) => {
    // Pause synchronously so request body chunks and 'end' are not lost while async DNS/SSRF validation runs.
    req.pause();
    const pipeRequestBody = (upstreamReq: NodeHttp.ClientRequest): void => {
      if (req.readableEnded) {
        upstreamReq.end();
      } else {
        req.pipe(upstreamReq);
        req.resume();
      }
    };
    const rejectRequest = (statusCode: number, reason: string): void => {
      req.resume();
      writeJsonError(res, statusCode, reason);
    };

    void (async () => {
      const rawUrl = req.url ?? "";
      let targetUrl: URL;
      try {
        targetUrl = new URL(rawUrl);
      } catch {
        const hostHeader = req.headers.host;
        if (!hostHeader || !rawUrl.startsWith("/")) {
          rejectRequest(400, "invalid-proxy-request-url");
          return;
        }
        try {
          targetUrl = new URL(`http://${hostHeader}${rawUrl}`);
        } catch {
          rejectRequest(400, "invalid-proxy-request-url");
          return;
        }
      }

      if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
        rejectRequest(400, "unsupported-proxy-scheme");
        return;
      }

      const targetHost = normalizeHost(targetUrl.hostname);

      // 1. Validate credential placeholders (fail-closed before any outbound network call).
      const credentialCheck = inspectAndSubstituteRequest({
        targetUrl,
        targetHost,
        headers: req.headers,
      });
      if (!credentialCheck.ok) {
        rejectRequest(403, credentialCheck.reason);
        return;
      }

      // Compute final scheme/host/port AFTER any upgradeToHttps so SSRF & loopback checks match the dialed target.
      const outboundUrl = credentialCheck.outboundUrl;
      const finalHost = normalizeHost(outboundUrl.hostname);
      const finalPort = outboundUrl.port
        ? Number(outboundUrl.port)
        : outboundUrl.protocol === "https:"
          ? 443
          : 80;

      // 2. Enforce global host allowlist if configured (session-authorized loopback ports remain reachable).
      const isAuthorizedLoopback =
        isLoopbackRequestHostname(finalHost) && guard.isAllowedLoopbackPort(finalPort);
      if (
        globalAllowedHosts !== undefined &&
        !isAuthorizedLoopback &&
        !matchesAllowedHost(finalHost, globalAllowedHosts)
      ) {
        rejectRequest(403, "target-host-not-allowed");
        return;
      }

      // 3. DNS recheck + non-overridable SSRF guard on the final dialed host & port.
      const guardDecision = await guard.resolveAndValidate(finalHost, finalPort);
      if (!guardDecision.allowed) {
        rejectRequest(403, `egress-blocked:${guardDecision.reason}`);
        return;
      }

      // 4. Re-verify credentials were not revoked while awaiting async DNS resolution.
      for (const { placeholder } of credentialCheck.usedBindings) {
        if (revokedCredentials.has(placeholder) || !activeCredentials.has(placeholder)) {
          rejectRequest(403, "revoked-credential-placeholder");
          return;
        }
      }

      const outboundHeaders: NodeHttp.OutgoingHttpHeaders = {
        ...credentialCheck.outboundHeaders,
        host: outboundUrl.host,
      };
      const substitutions = credentialCheck.usedBindings.map(({ placeholder, binding }) => ({
        placeholder,
        realValue: binding.realValue,
      }));

      const useUpstreamProxy =
        !guardDecision.loopback &&
        !matchesNoProxy(finalHost, finalPort, upstreamNoProxy) &&
        (outboundUrl.protocol === "https:" ? upstreamHttpsProxy : upstreamHttpProxy) !== undefined;
      const selectedUpstream =
        outboundUrl.protocol === "https:" ? upstreamHttpsProxy : upstreamHttpProxy;

      const handleUpstreamResponse = async (
        upstreamRes: NodeHttp.IncomingMessage,
      ): Promise<void> => {
        const statusCode = upstreamRes.statusCode ?? 502;
        const locationHeader = upstreamRes.headers.location;
        if (statusCode >= 300 && statusCode < 400 && typeof locationHeader === "string") {
          let redirectUrl: URL;
          try {
            redirectUrl = new URL(locationHeader, outboundUrl);
          } catch {
            upstreamRes.resume();
            writeJsonError(res, 403, "redirect-invalid-location");
            return;
          }
          if (redirectUrl.protocol !== "http:" && redirectUrl.protocol !== "https:") {
            upstreamRes.resume();
            writeJsonError(res, 403, "redirect-disallowed-scheme");
            return;
          }
          const redirectHost = normalizeHost(redirectUrl.hostname);
          const redirectPort = redirectUrl.port
            ? Number(redirectUrl.port)
            : redirectUrl.protocol === "https:"
              ? 443
              : 80;
          for (const { binding } of credentialCheck.usedBindings) {
            if (!matchesAllowedHost(redirectHost, binding.allowedHosts)) {
              upstreamRes.resume();
              writeJsonError(res, 403, "redirect-host-not-allowed-for-credential");
              return;
            }
          }
          const redirectLoopbackAllowed =
            isLoopbackRequestHostname(redirectHost) && guard.isAllowedLoopbackPort(redirectPort);
          if (
            globalAllowedHosts !== undefined &&
            !redirectLoopbackAllowed &&
            !matchesAllowedHost(redirectHost, globalAllowedHosts)
          ) {
            upstreamRes.resume();
            writeJsonError(res, 403, "redirect-host-not-allowed");
            return;
          }
          const redirectGuard = await guard.resolveAndValidate(redirectHost, redirectPort);
          if (!redirectGuard.allowed) {
            upstreamRes.resume();
            writeJsonError(res, 403, `redirect-blocked:${redirectGuard.reason}`);
            return;
          }
        }

        const safeHeaders = scrubResponseHeaders(
          upstreamRes.headers,
          substitutions,
          substitutions.length > 0,
        );
        res.writeHead(statusCode, safeHeaders);
        pipeScrubbedResponseBody(upstreamRes, res, substitutions);
      };

      if (useUpstreamProxy && selectedUpstream !== undefined) {
        const proxyAuth = buildProxyAuthorizationHeader(selectedUpstream);
        const upstreamPort = selectedUpstream.port
          ? Number(selectedUpstream.port)
          : selectedUpstream.protocol === "https:"
            ? 443
            : 80;
        if (outboundUrl.protocol === "http:") {
          if (proxyAuth) {
            outboundHeaders["proxy-authorization"] = proxyAuth;
          }
          const transport = selectedUpstream.protocol === "https:" ? NodeHttps : NodeHttp;
          const upstreamReq = transport.request(
            {
              agent: false,
              hostname: selectedUpstream.hostname,
              port: upstreamPort,
              method: req.method,
              path: outboundUrl.toString(),
              headers: outboundHeaders,
              timeout: requestTimeoutMs,
            },
            (upstreamRes) => {
              void handleUpstreamResponse(upstreamRes);
            },
          );
          upstreamReq.on("error", () => {
            writeJsonError(res, 502, "upstream-proxy-error");
          });
          upstreamReq.on("timeout", () => {
            upstreamReq.destroy(new Error("timeout"));
            writeJsonError(res, 504, "upstream-proxy-timeout");
          });
          pipeRequestBody(upstreamReq);
          return;
        }

        // Cascade HTTPS requests (including upgradeToHttps bindings) via upstream CONNECT + verified TLS handshake.
        const connectAuthority = finalHost.includes(":")
          ? `[${finalHost}]:${finalPort}`
          : `${finalHost}:${finalPort}`;
        const tunnelReq = (selectedUpstream.protocol === "https:" ? NodeHttps : NodeHttp).request({
          agent: false,
          hostname: selectedUpstream.hostname,
          port: upstreamPort,
          method: "CONNECT",
          path: connectAuthority,
          headers: {
            host: connectAuthority,
            ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
          },
          timeout: requestTimeoutMs,
        });
        tunnelReq.on("connect", (proxyRes, tunnelSocket) => {
          trackSocket(tunnelSocket);
          if (proxyRes.statusCode !== 200) {
            tunnelSocket.destroy();
            rejectRequest(502, "upstream-connect-rejected");
            return;
          }
          const tlsSocket = NodeTls.connect({
            socket: tunnelSocket,
            servername: finalHost,
            rejectUnauthorized: true,
          });
          trackSocket(tlsSocket);
          const upstreamReq = NodeHttps.request(
            {
              agent: false,
              hostname: finalHost,
              port: finalPort,
              method: req.method,
              path: `${outboundUrl.pathname}${outboundUrl.search}`,
              headers: outboundHeaders,
              servername: finalHost,
              createConnection: () => tlsSocket,
              timeout: requestTimeoutMs,
            },
            (upstreamRes) => {
              void handleUpstreamResponse(upstreamRes);
            },
          );
          upstreamReq.on("error", () => {
            writeJsonError(res, 502, "upstream-request-failed");
          });
          upstreamReq.on("timeout", () => {
            upstreamReq.destroy(new Error("timeout"));
            writeJsonError(res, 504, "upstream-request-timeout");
          });
          pipeRequestBody(upstreamReq);
        });
        tunnelReq.on("error", () => {
          rejectRequest(502, "upstream-proxy-error");
        });
        tunnelReq.on("timeout", () => {
          tunnelReq.destroy();
          rejectRequest(504, "upstream-proxy-timeout");
        });
        tunnelReq.end();
        return;
      }

      const pinned = guardDecision.resolved[0]!;
      const transport = outboundUrl.protocol === "https:" ? NodeHttps : NodeHttp;
      const upstreamReq = transport.request(
        {
          agent: false,
          hostname: finalHost,
          port: finalPort,
          method: req.method,
          path: `${outboundUrl.pathname}${outboundUrl.search}`,
          headers: outboundHeaders,
          lookup: createPinnedLookup(pinned),
          ...(outboundUrl.protocol === "https:" ? { servername: finalHost } : {}),
          timeout: requestTimeoutMs,
        },
        (upstreamRes) => {
          void handleUpstreamResponse(upstreamRes);
        },
      );
      upstreamReq.on("error", () => {
        writeJsonError(res, 502, "upstream-request-failed");
      });
      upstreamReq.on("timeout", () => {
        upstreamReq.destroy(new Error("timeout"));
        writeJsonError(res, 504, "upstream-request-timeout");
      });
      pipeRequestBody(upstreamReq);
    })().catch(() => {
      rejectRequest(500, "egress-proxy-internal-error");
    });
  });

  server.on("connection", trackSocket);

  server.on("connect", (req, clientSocket, head) => {
    const netClientSocket = clientSocket as NodeNet.Socket;
    trackSocket(netClientSocket);

    void (async () => {
      const rejectConnect = (status: number, reason: string): void => {
        if (!netClientSocket.destroyed) {
          netClientSocket.end(
            `HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Bad Gateway"}\r\n` +
              `X-Zxcz-Egress-Reason: ${reason}\r\n` +
              `Connection: close\r\n\r\n`,
          );
        }
      };

      const authority = parseConnectAuthority(req.url ?? "");
      if (authority === undefined) {
        rejectConnect(400, "invalid-connect-authority");
        return;
      }

      // Never allow credential placeholders to leak in CONNECT headers.
      for (const rawValue of Object.values(req.headers)) {
        if (rawValue === undefined) continue;
        const values = Array.isArray(rawValue) ? rawValue : [rawValue];
        for (const value of values) {
          if (findPlaceholdersInText(value).size > 0) {
            rejectConnect(403, "credential-placeholder-disallowed-in-connect");
            return;
          }
        }
      }

      const normalizedHost = normalizeHost(authority.host);
      const isAuthorizedLoopback =
        isLoopbackRequestHostname(normalizedHost) && guard.isAllowedLoopbackPort(authority.port);
      if (
        globalAllowedHosts !== undefined &&
        !isAuthorizedLoopback &&
        !matchesAllowedHost(normalizedHost, globalAllowedHosts)
      ) {
        rejectConnect(403, "target-host-not-allowed");
        return;
      }

      const guardDecision = await guard.resolveAndValidate(normalizedHost, authority.port);
      if (!guardDecision.allowed) {
        rejectConnect(403, `egress-blocked:${guardDecision.reason}`);
        return;
      }

      const useUpstreamProxy =
        !guardDecision.loopback &&
        !matchesNoProxy(normalizedHost, authority.port, upstreamNoProxy) &&
        upstreamHttpsProxy !== undefined;

      if (useUpstreamProxy && upstreamHttpsProxy !== undefined) {
        const proxyPort = upstreamHttpsProxy.port
          ? Number(upstreamHttpsProxy.port)
          : upstreamHttpsProxy.protocol === "https:"
            ? 443
            : 80;
        const proxyAuth = buildProxyAuthorizationHeader(upstreamHttpsProxy);
        const connectAuthority = normalizedHost.includes(":")
          ? `[${normalizedHost}]:${authority.port}`
          : `${normalizedHost}:${authority.port}`;
        const upstreamReq = (
          upstreamHttpsProxy.protocol === "https:" ? NodeHttps : NodeHttp
        ).request({
          hostname: upstreamHttpsProxy.hostname,
          port: proxyPort,
          method: "CONNECT",
          path: connectAuthority,
          headers: {
            host: connectAuthority,
            ...(proxyAuth ? { "proxy-authorization": proxyAuth } : {}),
          },
          timeout: requestTimeoutMs,
        });
        upstreamReq.on("connect", (proxyRes, upstreamSocket, upstreamHead) => {
          trackSocket(upstreamSocket);
          if (proxyRes.statusCode !== 200) {
            upstreamSocket.destroy();
            rejectConnect(502, "upstream-connect-rejected");
            return;
          }
          netClientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (upstreamHead.length > 0) netClientSocket.write(upstreamHead);
          if (head.length > 0) upstreamSocket.write(head);
          upstreamSocket.pipe(netClientSocket);
          netClientSocket.pipe(upstreamSocket);
          const teardown = () => {
            if (!upstreamSocket.destroyed) upstreamSocket.destroy();
            if (!netClientSocket.destroyed) netClientSocket.destroy();
          };
          upstreamSocket.on("error", teardown);
          netClientSocket.on("error", teardown);
        });
        upstreamReq.on("error", () => {
          rejectConnect(502, "upstream-proxy-error");
        });
        upstreamReq.on("timeout", () => {
          upstreamReq.destroy();
          rejectConnect(504, "upstream-proxy-timeout");
        });
        upstreamReq.end();
        return;
      }

      const pinned = guardDecision.resolved[0]!;
      if (netClientSocket.destroyed) return;
      const upstreamSocket = NodeNet.connect({
        host: pinned.address,
        port: authority.port,
        family: pinned.family,
      });
      trackSocket(upstreamSocket);
      upstreamSocket.setTimeout(requestTimeoutMs);
      const teardown = () => {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        if (!netClientSocket.destroyed) netClientSocket.destroy();
      };
      upstreamSocket.once("connect", () => {
        upstreamSocket.setTimeout(Math.max(requestTimeoutMs, 300_000));
        netClientSocket.setTimeout(Math.max(requestTimeoutMs, 300_000));
        netClientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(netClientSocket);
        netClientSocket.pipe(upstreamSocket);
      });
      upstreamSocket.on("error", () => {
        rejectConnect(502, "upstream-connect-failed");
        teardown();
      });
      upstreamSocket.on("timeout", () => {
        rejectConnect(504, "upstream-connect-timeout");
        teardown();
      });
      netClientSocket.on("timeout", teardown);
      netClientSocket.on("error", teardown);
      netClientSocket.once("close", teardown);
    })().catch(() => {
      if (!netClientSocket.destroyed) netClientSocket.destroy();
    });
  });

  return {
    server,
    guard,
    registerCredential,
    revokeCredential,
    destroyOpenSockets: () => {
      for (const socket of openSockets) {
        if (!socket.destroyed) socket.destroy();
      }
      openSockets.clear();
    },
  };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Synchronously binds a Hub-side RemoteEgressProxy to a Unix Domain Socket so synchronous sandbox
 * launch paths (e.g. Claude SDK fallback spawns) can bind and chmod the UDS without async yields.
 */
export function startRemoteEgressProxySync(
  options: RemoteEgressProxyOptions & { readonly socketPath: string },
): RemoteEgressProxyHandle {
  const { socketPath } = options;
  try {
    NodeFS.rmSync(socketPath, { force: true });
  } catch {
    // Ignore missing socket path.
  }
  const state = createEgressProxyServer(options);
  // Prevent unhandled async server error events from crashing the Hub process.
  state.server.on("error", () => {
    state.destroyOpenSockets();
  });
  state.server.listen(socketPath);
  try {
    NodeFS.chmodSync(socketPath, 0o600);
  } catch {
    // Best-effort permission hardening on UDS path.
  }

  let closed = false;
  const closeSync = (): void => {
    if (closed) return;
    closed = true;
    state.destroyOpenSockets();
    try {
      state.server.close();
    } catch {
      // Ignore already-closed server.
    }
    try {
      NodeFS.rmSync(socketPath, { force: true });
    } catch {
      // Best-effort cleanup of UDS file.
    }
  };

  const close = (): Promise<void> =>
    new Promise((resolve) => {
      if (closed) {
        resolve();
        return;
      }
      closed = true;
      state.destroyOpenSockets();
      state.server.close(() => {
        try {
          NodeFS.rmSync(socketPath, { force: true });
        } catch {
          // Best-effort cleanup of UDS file.
        }
        resolve();
      });
    });

  return {
    socketPath,
    proxyUrl: undefined,
    port: undefined,
    guard: state.guard,
    registerCredential: state.registerCredential,
    revokeCredential: state.revokeCredential,
    close,
    closeSync,
  };
}

/** Starts a Hub-side RemoteEgressProxy listening on either a Unix Domain Socket or loopback TCP. */
export async function startRemoteEgressProxy(
  options?: RemoteEgressProxyOptions,
): Promise<RemoteEgressProxyHandle> {
  if (options?.socketPath !== undefined) {
    const handle = startRemoteEgressProxySync({ ...options, socketPath: options.socketPath });
    return handle;
  }

  const state = createEgressProxyServer(options);
  const listenHost = options?.listenHost ?? "127.0.0.1";
  const listenPort = options?.listenPort ?? 0;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      state.server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      state.server.off("error", onError);
      resolve();
    };
    state.server.once("error", onError);
    state.server.once("listening", onListening);
    state.server.listen(listenPort, listenHost);
  });

  const addr = state.server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : undefined;
  const formattedHost = listenHost.includes(":") ? `[${listenHost}]` : listenHost;
  const proxyUrl = port !== undefined ? `http://${formattedHost}:${port}` : undefined;

  let closed = false;
  const closeSync = (): void => {
    if (closed) return;
    closed = true;
    state.destroyOpenSockets();
    try {
      state.server.close();
    } catch {
      // Ignore already-closed server.
    }
  };

  const close = (): Promise<void> =>
    new Promise((resolve) => {
      if (closed) {
        resolve();
        return;
      }
      closed = true;
      state.destroyOpenSockets();
      state.server.close(() => resolve());
    });

  return {
    socketPath: undefined,
    proxyUrl,
    port,
    guard: state.guard,
    registerCredential: state.registerCredential,
    revokeCredential: state.revokeCredential,
    close,
    closeSync,
  };
}
