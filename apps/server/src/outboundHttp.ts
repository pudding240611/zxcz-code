// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect Crypto has no X.509 parser.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);
export const loadUndici = () => requireUndici("undici") as typeof Undici;

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

/**
 * A dispatcher on HTTP/1.1 that uses the proxy settings of --use-env-proxy / NODE_USE_ENV_PROXY
 * when fetch does. `connect` reaches only connections made from here, never a proxy's side.
 */
export function makeHttp1Dispatcher(
  undici: typeof Undici,
  options: Pick<Undici.EnvHttpProxyAgent.Options, "connect" | "proxyTls" | "requestTls"> = {},
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  proxy: Undici.EnvHttpProxyAgent.Options | undefined = undici.getGlobalDispatcher().constructor
    .name === "EnvHttpProxyAgent"
    ? {}
    : undefined,
): Undici.Dispatcher {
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
  if (builtinFetchUsesHttp2(process.versions.undici)) installHttp1FetchDispatcher();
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

/** Plaintext http:// IP literals (e.g., managed Hub bound to a VPS IP) must never send PATs via HTTP_PROXY. */
export function isPlaintextHttpIpOrigin(origin: string): boolean {
  const parsed = URL.parse(origin);
  if (parsed === null || parsed.protocol !== "http:") return false;
  const rawHost = parsed.hostname.toLowerCase();
  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  return NodeNet.isIP(unbracketed) !== 0;
}

/** Attaches a proxy-free HTTP/1.1 dispatcher for loopback, internal IP, or plaintext http:// IP origins. */
export function directRequestInitForOrigin(origin: string, init: RequestInit = {}): RequestInit {
  if (!isDirectInternalOrigin(origin) && !isPlaintextHttpIpOrigin(origin)) return init;
  const dispatcher = getDirectHttp1Dispatcher();
  if (dispatcher === undefined) return init;
  return Object.assign({}, init, { dispatcher }) as RequestInit;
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
