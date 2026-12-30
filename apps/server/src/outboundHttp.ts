// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect Crypto has no X.509 parser.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeTls from "node:tls";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);
export const loadUndici = () => requireUndici("undici") as typeof Undici;

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

export function isEgressProxyRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ZXCZ_EGRESS_REQUIRE_PROXY?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function parseHttpProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = URL.parse(trimmed);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return undefined;
  }
  return trimmed;
}

export function resolveConfiguredEnvProxies(env: NodeJS.ProcessEnv = process.env): {
  readonly httpProxy: string | undefined;
  readonly httpsProxy: string | undefined;
  readonly noProxy: string | undefined;
} {
  return {
    httpProxy: parseHttpProxyUrl(env.HTTP_PROXY ?? env.http_proxy),
    httpsProxy: parseHttpProxyUrl(env.HTTPS_PROXY ?? env.https_proxy),
    noProxy: env.NO_PROXY ?? env.no_proxy,
  };
}

export function hasConfiguredEnvProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  const { httpProxy, httpsProxy } = resolveConfiguredEnvProxies(env);
  return httpProxy !== undefined || httpsProxy !== undefined;
}

/**
 * A dispatcher on HTTP/1.1 that uses the proxy settings of --use-env-proxy / NODE_USE_ENV_PROXY
 * when fetch does. `connect` reaches only connections made from here, never a proxy's side.
 * When ZXCZ_EGRESS_REQUIRE_PROXY=1|true, fails closed if no valid HTTP(S)_PROXY is configured.
 */
export function makeHttp1Dispatcher(
  undici: typeof Undici,
  options: Pick<Undici.EnvHttpProxyAgent.Options, "connect" | "proxyTls" | "requestTls"> = {},
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  proxy: Undici.EnvHttpProxyAgent.Options | undefined = undici.getGlobalDispatcher().constructor
    .name === "EnvHttpProxyAgent"
    ? {}
    : undefined,
  env: NodeJS.ProcessEnv = process.env,
): Undici.Dispatcher {
  if (isEgressProxyRequired(env)) {
    const envProxies = resolveConfiguredEnvProxies(env);
    const effectiveHttpProxy = parseHttpProxyUrl(proxy?.httpProxy) ?? envProxies.httpProxy;
    const effectiveHttpsProxy = parseHttpProxyUrl(proxy?.httpsProxy) ?? envProxies.httpsProxy;
    if (effectiveHttpProxy === undefined && effectiveHttpsProxy === undefined) {
      throw new Error(
        "ZXCZ_EGRESS_REQUIRE_PROXY is enabled, but neither HTTP_PROXY nor HTTPS_PROXY is configured with a valid http(s) URL.",
      );
    }
    const effectiveNoProxy = proxy?.noProxy ?? envProxies.noProxy;
    return new undici.EnvHttpProxyAgent({
      ...proxy,
      ...(effectiveHttpProxy !== undefined ? { httpProxy: effectiveHttpProxy } : {}),
      ...(effectiveHttpsProxy !== undefined ? { httpsProxy: effectiveHttpsProxy } : {}),
      ...(effectiveNoProxy !== undefined ? { noProxy: effectiveNoProxy } : {}),
      ...options,
      allowH2: false,
      // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
      clientFactory: (origin) =>
        new undici.Pool(origin, { allowH2: false, connect: options.proxyTls ?? {} }),
    });
  }
  return proxy === undefined
    ? new undici.Agent({ ...options, allowH2: false })
    : new undici.EnvHttpProxyAgent({
        ...proxy,
        ...options,
        allowH2: false,
        // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
        clientFactory: (origin) =>
          new undici.Pool(origin, { allowH2: false, connect: options.proxyTls ?? {} }),
      });
}

/** Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY. */
export function installHttp1FetchDispatcher(): void {
  const undici = loadUndici();
  undici.setGlobalDispatcher(makeHttp1Dispatcher(undici));
}

/** Avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936). */
export function keepOutboundFetchOnHttp1(): void {
  if (builtinFetchUsesHttp2(process.versions.undici) || isEgressProxyRequired(process.env)) {
    installHttp1FetchDispatcher();
  }
}

const isPrivateOrLoopbackIpv4 = (host: string): boolean => {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (octets.some((octet) => Number.isNaN(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
};

const isPrivateOrLoopbackIpv6 = (host: string): boolean => {
  const lower = host.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("::ffff:")) {
    const mapped = lower.slice("::ffff:".length);
    if (isPrivateOrLoopbackIpv4(mapped)) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      return isPrivateOrLoopbackIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
  }
  const firstHextet = lower.split(":")[0] ?? "";
  if (/^[0-9a-f]{1,4}$/.test(firstHextet)) {
    const value = Number.parseInt(firstHextet, 16);
    if ((value & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((value & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  }
  return false;
};

/** Loopback and private/internal IP origins must bypass HTTP_PROXY so credentials stay local. */
export function isDirectInternalOrigin(origin: string): boolean {
  const parsed = URL.parse(origin);
  if (parsed === null) return false;
  const rawHost = parsed.hostname.toLowerCase();
  if (rawHost === "localhost" || rawHost === "localhost.") return true;
  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const ipType = NodeNet.isIP(unbracketed);
  if (ipType === 4) return isPrivateOrLoopbackIpv4(unbracketed);
  if (ipType === 6) return isPrivateOrLoopbackIpv6(unbracketed);
  return false;
}

let cachedDirectHttp1Dispatcher: Undici.Dispatcher | undefined;
let cachedLegacyDirectHttp1Dispatcher:
  | { readonly ctor: unknown; readonly dispatcher: unknown }
  | undefined;

const GLOBAL_UNDICI_DISPATCHER_SYMBOL = Symbol.for("undici.globalDispatcher.1");

function getNodeBuiltinNoProxyAgent(): unknown {
  const globalDispatcher = (globalThis as Record<symbol, unknown>)[GLOBAL_UNDICI_DISPATCHER_SYMBOL];
  if (typeof globalDispatcher !== "object" || globalDispatcher === null) return undefined;
  const noProxySymbol = Object.getOwnPropertySymbols(globalDispatcher).find(
    (sym) => sym.description === "no proxy agent",
  );
  if (noProxySymbol !== undefined) {
    const agent = (globalDispatcher as Record<symbol, unknown>)[noProxySymbol];
    if (typeof agent === "object" && agent !== null) return agent;
  }
  // npm undici 8's setGlobalDispatcher() stores a Dispatcher1Wrapper on globalDispatcher.1
  // so Node 22/24's bundled undici 6/7 fetch can dispatch to a v8 Agent.
  if (
    globalDispatcher.constructor?.name === "Dispatcher1Wrapper" &&
    typeof globalDispatcher.constructor === "function"
  ) {
    const WrapperCtor = globalDispatcher.constructor as new (
      dispatcher: Undici.Dispatcher,
    ) => unknown;
    if (cachedLegacyDirectHttp1Dispatcher?.ctor !== WrapperCtor) {
      if (cachedDirectHttp1Dispatcher === undefined) {
        const undici = requireUndici("undici") as typeof Undici;
        cachedDirectHttp1Dispatcher = new undici.Agent({ allowH2: false });
      }
      cachedLegacyDirectHttp1Dispatcher = {
        ctor: WrapperCtor,
        dispatcher: new WrapperCtor(cachedDirectHttp1Dispatcher),
      };
    }
    return cachedLegacyDirectHttp1Dispatcher.dispatcher;
  }
  return undefined;
}

function getDirectHttp1Dispatcher(): unknown {
  if (builtinFetchUsesHttp2(process.versions.undici)) {
    if (cachedDirectHttp1Dispatcher === undefined) {
      const undici = requireUndici("undici") as typeof Undici;
      cachedDirectHttp1Dispatcher = new undici.Agent({ allowH2: false });
    }
    return cachedDirectHttp1Dispatcher;
  }
  // Node 22/24 bundle undici 6/7; passing npm undici 8's Agent fails with UND_ERR_INVALID_ARG.
  // Reuse Node's own no-proxy Agent when EnvHttpProxyAgent is active; otherwise fetch is already direct.
  return getNodeBuiltinNoProxyAgent();
}

type Ipv6Hextets = readonly [number, number, number, number, number, number, number, number];

function parseIpv6Hextets(raw: string): Ipv6Hextets | null {
  let value = raw.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zoneIdx = value.indexOf("%");
  if (zoneIdx !== -1) value = value.slice(0, zoneIdx);
  if (!value.includes(":")) return null;
  const lastColon = value.lastIndexOf(":");
  const tail = value.slice(lastColon + 1);
  if (tail.includes(".")) {
    const parts = tail.split(".");
    if (parts.length !== 4) return null;
    const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
    if (octets.some((octet) => Number.isNaN(octet) || octet < 0 || octet > 255)) return null;
    const [a, b, c, d] = octets as [number, number, number, number];
    value = `${value.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const all = [...left, ...right];
  if (all.some((part) => !/^[\da-f]{1,4}$/.test(part))) return null;
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const expanded = [
    ...left.map((part) => Number.parseInt(part, 16)),
    ...Array.from({ length: missing }, () => 0),
    ...right.map((part) => Number.parseInt(part, 16)),
  ];
  return expanded.length === 8 ? (expanded as unknown as Ipv6Hextets) : null;
}

function canonicalIpv6(h: Ipv6Hextets): string {
  return h.map((part) => part.toString(16).padStart(4, "0")).join(":");
}

function collectNonLoopbackHostIps(
  getNetworkInterfaces: () => NodeJS.Dict<Array<NodeOS.NetworkInterfaceInfo>>,
): { readonly ipv4: ReadonlySet<string>; readonly ipv6: ReadonlySet<string> } {
  const ipv4 = new Set<string>();
  const ipv6 = new Set<string>();
  for (const entries of Object.values(getNetworkInterfaces())) {
    for (const entry of entries ?? []) {
      const addr = (entry.address.split("%", 1)[0] ?? "").toLowerCase();
      const family = NodeNet.isIP(addr);
      if (family === 4) {
        if (!addr.startsWith("127.")) ipv4.add(addr);
      } else if (family === 6) {
        const parsed = parseIpv6Hextets(addr);
        if (parsed !== null) {
          const isLoopback = parsed.slice(0, 7).every((h) => h === 0) && parsed[7] === 1;
          if (!isLoopback) ipv6.add(canonicalIpv6(parsed));
        }
      }
    }
  }
  return { ipv4, ipv6 };
}

/**
 * Blocks IPv6 cloud metadata (OCI fd00:c1::a9fe:a9fe, AWS, GCP), transitional/tunnel IPv6
 * ranges (NAT64 64:ff9b::/96 & 64:ff9b:1::/48, 6to4 2002::/16, Teredo 2001::/32), and
 * non-loopback host interface IPs to prevent DNS rebinding and egress bypasses.
 */
export function isBlockedTransitionalOrHostIp(
  rawAddress: string,
  options?: {
    readonly getNetworkInterfaces?:
      | (() => NodeJS.Dict<Array<NodeOS.NetworkInterfaceInfo>>)
      | undefined;
  },
): boolean {
  const trimmed = rawAddress.trim().replace(/^\[|\]$/g, "");
  const zoneIdx = trimmed.indexOf("%");
  const addr = (zoneIdx === -1 ? trimmed : trimmed.slice(0, zoneIdx)).toLowerCase();
  const hostIps = collectNonLoopbackHostIps(
    options?.getNetworkInterfaces ?? NodeOS.networkInterfaces,
  );
  const ipType = NodeNet.isIP(addr);
  if (ipType === 4) {
    return hostIps.ipv4.has(addr);
  }
  if (ipType !== 6) return false;
  const h = parseIpv6Hextets(addr);
  if (h === null) return false;
  // OCI IPv6 IMDS (fd00:c1::a9fe:a9fe), AWS (fd00:ec2::254), GCP (fd20:ce::254)
  if (
    (h[0] === 0xfd00 &&
      h[1] === 0x00c1 &&
      h[2] === 0 &&
      h[3] === 0 &&
      h[4] === 0 &&
      h[5] === 0 &&
      h[6] === 0xa9fe &&
      h[7] === 0xa9fe) ||
    (h[0] === 0xfd00 &&
      h[1] === 0x0ec2 &&
      h[2] === 0 &&
      h[3] === 0 &&
      h[4] === 0 &&
      h[5] === 0 &&
      h[6] === 0 &&
      h[7] === 0x0254) ||
    (h[0] === 0xfd20 &&
      h[1] === 0x00ce &&
      h[2] === 0 &&
      h[3] === 0 &&
      h[4] === 0 &&
      h[5] === 0 &&
      h[6] === 0 &&
      h[7] === 0x0254)
  ) {
    return true;
  }
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true;
    if (h[2] === 0x0001) return true;
  }
  // 6to4 (2002::/16)
  if (h[0] === 0x2002) return true;
  // Teredo (2001:0000::/32)
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  // Host non-loopback IPv6 interface addresses
  if (hostIps.ipv6.has(canonicalIpv6(h))) return true;
  // IPv4-mapped IPv6 embedding a host non-loopback IPv4 interface address
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    const mappedV4 = `${h[6] >>> 8}.${h[6] & 0xff}.${h[7] >>> 8}.${h[7] & 0xff}`;
    if (hostIps.ipv4.has(mappedV4)) return true;
  }
  return false;
}

function isLoopbackOrigin(origin: string): boolean {
  const parsed = URL.parse(origin);
  if (parsed === null) return false;
  const rawHost = parsed.hostname.toLowerCase();
  if (rawHost === "localhost" || rawHost === "localhost.") return true;
  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (unbracketed === "::1") return true;
  if (NodeNet.isIP(unbracketed) === 4) {
    return unbracketed.startsWith("127.");
  }
  return false;
}

function matchesNoProxyOrigin(origin: string, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const parsed = URL.parse(origin);
  if (parsed === null) return false;
  const rawHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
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
    const normalizedEntry = hostPart.replace(/^\*\./, ".").replace(/\.+$/, "");
    if (hostPart.startsWith(".") || hostPart.startsWith("*.")) {
      const suffix = normalizedEntry.startsWith(".") ? normalizedEntry : `.${normalizedEntry}`;
      if (rawHost === suffix.slice(1) || rawHost.endsWith(suffix)) return true;
    } else if (rawHost === normalizedEntry) {
      return true;
    }
  }
  return false;
}

function isGlobalEnvProxyDispatcherActive(): boolean {
  const globalDispatcher = (globalThis as Record<symbol, unknown>)[GLOBAL_UNDICI_DISPATCHER_SYMBOL];
  return (
    typeof globalDispatcher === "object" &&
    globalDispatcher !== null &&
    globalDispatcher.constructor?.name === "EnvHttpProxyAgent"
  );
}

/** Plaintext http:// IP literals (e.g., managed Hub bound to a VPS IP) when no proxy is active. */
export function isPlaintextHttpIpOrigin(origin: string): boolean {
  const parsed = URL.parse(origin);
  if (parsed === null || parsed.protocol !== "http:") return false;
  const rawHost = parsed.hostname.toLowerCase();
  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  return NodeNet.isIP(unbracketed) !== 0;
}

/**
 * Attaches a proxy-free HTTP/1.1 dispatcher for loopback / NO_PROXY origins.
 * When a proxy is active, public plaintext http:// IP origins are no longer exempted.
 */
export function directRequestInitForOrigin(
  origin: string,
  init: RequestInit = {},
  env: NodeJS.ProcessEnv = process.env,
): RequestInit {
  const proxyActive =
    isEgressProxyRequired(env) || hasConfiguredEnvProxy(env) || isGlobalEnvProxyDispatcherActive();
  const shouldBypassProxy = proxyActive
    ? isLoopbackOrigin(origin) || matchesNoProxyOrigin(origin, env.NO_PROXY ?? env.no_proxy)
    : isDirectInternalOrigin(origin) || isPlaintextHttpIpOrigin(origin);
  if (!shouldBypassProxy) return init;
  const dispatcher = getDirectHttp1Dispatcher();
  if (dispatcher === undefined) return init;
  return Object.assign({}, init, { dispatcher }) as RequestInit;
}

/**
 * Builds a fetch implementation backed by undici's controlled HTTP/1.1 dispatcher.
 * Respects HTTP_PROXY / HTTPS_PROXY / NO_PROXY, enforces ZXCZ_EGRESS_REQUIRE_PROXY fail-closed,
 * and applies the provided DNS lookup guard on direct connections.
 */
export function makeControlledFetch(options: {
  readonly lookup?: NodeNet.LookupFunction | undefined;
  readonly redirect?: "error" | "follow" | "manual" | undefined;
  readonly keepAlive?: boolean | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): typeof globalThis.fetch {
  let cachedKey: string | undefined;
  let cachedDispatcher: Undici.Dispatcher | undefined;

  const getDispatcher = (): Undici.Dispatcher => {
    const env = options.env ?? process.env;
    const key = [
      env.ZXCZ_EGRESS_REQUIRE_PROXY ?? "",
      env.HTTP_PROXY ?? env.http_proxy ?? "",
      env.HTTPS_PROXY ?? env.https_proxy ?? "",
      env.NO_PROXY ?? env.no_proxy ?? "",
    ].join("\0");
    if (cachedDispatcher !== undefined && cachedKey === key) {
      return cachedDispatcher;
    }
    const undici = loadUndici();
    const envProxies = resolveConfiguredEnvProxies(env);
    const proxyOptions: Undici.EnvHttpProxyAgent.Options | undefined =
      envProxies.httpProxy !== undefined || envProxies.httpsProxy !== undefined
        ? {
            ...(envProxies.httpProxy !== undefined ? { httpProxy: envProxies.httpProxy } : {}),
            ...(envProxies.httpsProxy !== undefined ? { httpsProxy: envProxies.httpsProxy } : {}),
            ...(envProxies.noProxy !== undefined ? { noProxy: envProxies.noProxy } : {}),
          }
        : undefined;
    const dispatcher = makeHttp1Dispatcher(
      undici,
      options.lookup !== undefined ? { connect: { lookup: options.lookup } } : {},
      proxyOptions,
      env,
    );
    cachedKey = key;
    cachedDispatcher = dispatcher;
    return dispatcher;
  };

  return (input, init) => {
    const undici = loadUndici();
    const dispatcher = getDispatcher();
    const headers =
      options.keepAlive === false
        ? (() => {
            const next = new Headers(init?.headers);
            next.set("connection", "close");
            return next;
          })()
        : init?.headers;
    return undici.fetch(input as Undici.RequestInfo, {
      ...(init as Undici.RequestInit | undefined),
      ...(headers !== undefined ? { headers: headers as Undici.HeadersInit } : {}),
      ...(options.redirect !== undefined && init?.redirect === undefined
        ? { redirect: options.redirect }
        : {}),
      dispatcher,
    }) as unknown as Promise<Response>;
  };
}

// @types/node does not declare setTypeOfService yet.
type TypeOfServiceSocket = {
  setTypeOfService?: (this: NodeNet.Socket, typeOfService: number) => NodeNet.Socket;
};

// Bundled undici calls this from a socket callback without catching. On macOS,
// EINVAL after a peer reset must not exit the server over an optional QoS hint.
export function ignoreMacosTypeOfServiceEinval(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform = process.platform,
  socketPrototype: TypeOfServiceSocket = NodeNet.Socket.prototype as TypeOfServiceSocket,
): void {
  if (platform !== "darwin") return;
  const setTypeOfService = socketPrototype.setTypeOfService;
  if (typeof setTypeOfService !== "function") return;
  socketPrototype.setTypeOfService = function (...args) {
    try {
      return setTypeOfService.apply(this, args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EINVAL") return this;
      throw error;
    }
  };
}

type CaStore = {
  getCACertificates: typeof NodeTls.getCACertificates;
  setDefaultCACertificates?: typeof NodeTls.setDefaultCACertificates | undefined;
};

/** Add the OS roots that a corporate proxy or private server may rely on. */
export function trustSystemCertificates(tls: CaStore = NodeTls): void {
  const current = tls.getCACertificates("default");
  // With --use-openssl-ca only NODE_EXTRA_CA_CERTS is enumerable. Replacing it drops OpenSSL roots.
  if (current.length <= tls.getCACertificates("extra").length) return;
  const known = new Set(current);
  // @effect-diagnostics-next-line globalDate:off -- TLS is configured before the CLI runtime starts.
  const now = Date.now();
  // An expired issuer in the trust store can shadow a valid chain sent by the server.
  const added = tls
    .getCACertificates("system")
    .filter(
      (cert) =>
        !known.has(cert) && new NodeCrypto.X509Certificate(cert).validToDate.getTime() > now,
    );
  if (added.length === 0) return;
  const ca = [...current, ...added];
  if (tls.setDefaultCACertificates) {
    tls.setDefaultCACertificates(ca);
    return;
  }
  // Node 22.16-22.18 and 23 need fetch to carry the CAs on direct, proxy and tunneled connections.
  const undici = loadUndici();
  undici.setGlobalDispatcher(
    makeHttp1Dispatcher(undici, { connect: { ca }, proxyTls: { ca }, requestTls: { ca } }),
  );
}

/**
 * Node's 250 ms Happy Eyeballs attempt timeout abandons a working-but-slow IPv4
 * connect when IPv6 is advertised but unroutable, which broke the ACP registry
 * fetch. A larger `--network-family-autoselection-attempt-timeout` still wins.
 */
export function extendConnectionAttemptTimeout(): void {
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(NodeNet.getDefaultAutoSelectFamilyAttemptTimeout(), 1_000),
  );
}
