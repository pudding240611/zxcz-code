// @effect-diagnostics nodeBuiltinImport:off - the test runs a real TLS h2 server to see which protocol fetch negotiates.
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  directRequestInitForOrigin,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  isBlockedTransitionalOrHostIp,
  isDirectInternalOrigin,
  makeHttp1Dispatcher,
  trustSystemCertificates,
} from "./outboundHttp.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126; ALPN h2 requires TLS.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const server = NodeHttp2.createSecureServer(
  { allowHTTP1: true, key: TEST_KEY, cert: TEST_CERT },
  (request, response) => response.end(request.httpVersion),
);
let origin = "";
const defaultCaCertificates = NodeTls.getCACertificates("default");
const defaultDispatcher = Undici.getGlobalDispatcher();
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  Undici.setGlobalDispatcher(defaultDispatcher);
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(defaultAttemptTimeout);
});

afterAll(async () => {
  NodeTls.setDefaultCACertificates(defaultCaCertificates);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const versionViaGlobalDispatcher = async () => (await Undici.request(origin)).body.text();

const versionViaBuiltinFetch = () =>
  HttpClient.get(origin).pipe(
    Effect.flatMap((response) => response.text),
    Effect.provide(FetchHttpClient.layer),
  );

describe("installHttp1FetchDispatcher", () => {
  it("makes the global dispatcher negotiate HTTP/1.1 and keeps the env proxy agent", async () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    expect(await versionViaGlobalDispatcher()).toBe("2.0");

    installHttp1FetchDispatcher();
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
    installHttp1FetchDispatcher();
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  // Only bundled undici 8 (Node 26+) offers fetch h2 and can prove dispatcher replacement.
  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "moves the built-in fetch off HTTP/2",
    () =>
      Effect.gen(function* () {
        expect(yield* versionViaBuiltinFetch()).toBe("2.0");
        installHttp1FetchDispatcher();
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
      }),
  );
});

describe("trustSystemCertificates", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("preserves OpenSSL trust when only extra certificates are enumerable", () => {
    trustSystemCertificates({
      getCACertificates: (type) =>
        type === "system" ? [TEST_CERT] : [NodeTls.rootCertificates[0]!],
      setDefaultCACertificates: () => expect.unreachable("OpenSSL roots cannot be replaced"),
    });
  });

  it("skips an expired system CA", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2127, 0, 1) });
    try {
      trustSystemCertificates({
        getCACertificates: (type) => {
          if (type === "system") return [TEST_CERT];
          return type === "default" ? [NodeTls.rootCertificates[0]!] : [];
        },
        setDefaultCACertificates: () => expect.unreachable("The only new CA has expired"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect.each([
    { path: "Node TLS", fallback: false },
    { path: "the HTTP/1.1 proxy dispatcher", fallback: true },
  ])("trusts a system-only CA via $path", ({ fallback }) =>
    Effect.gen(function* () {
      const previous = NodeTls.getCACertificates("default");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeTls.setDefaultCACertificates(previous)),
      );
      NodeTls.setDefaultCACertificates(defaultCaCertificates);
      vi.stubEnv("no_proxy", "127.0.0.1");
      Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
      expect(yield* Effect.flip(versionViaBuiltinFetch())).toMatchObject({
        reason: {
          _tag: "TransportError",
          cause: { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } },
        },
      });
      trustSystemCertificates({
        getCACertificates: (type) =>
          type === "system" ? [TEST_CERT] : NodeTls.getCACertificates(type),
        setDefaultCACertificates: fallback ? undefined : NodeTls.setDefaultCACertificates,
      });
      const version = yield* versionViaBuiltinFetch();
      expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
      if (fallback) expect(version).toBe("1.1");
    }).pipe(Effect.scoped),
  );
});

const runNode = Effect.fnUntraced(function* (args: Array<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(process.execPath, args));
  return yield* Effect.all(
    {
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      exitCode: child.exitCode.pipe(Effect.map(Number)),
    },
    { concurrency: "unbounded" },
  );
}, Effect.scoped);

describe("ignoreMacosTypeOfServiceEinval", () => {
  const errnoError = (code: string) =>
    Object.assign(new Error(`setTypeOfService ${code}`), { code, syscall: "setTypeOfService" });

  it("swallows only an Error with code EINVAL on macOS", () => {
    let error: unknown = errnoError("EINVAL");
    const prototype = {
      setTypeOfService(this: NodeNet.Socket, _typeOfService: number): NodeNet.Socket {
        throw error;
      },
    };
    ignoreMacosTypeOfServiceEinval("darwin", prototype);

    const socket = new NodeNet.Socket();
    expect(prototype.setTypeOfService.call(socket, 0)).toBe(socket);

    error = errnoError("EPERM");
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow(error);

    error = { code: "EINVAL" };
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow();
  });

  // Bundled undici 7 calls this API from a socket callback. Keep the real fetch
  // in a child so an escaped EINVAL exits that process instead of breaking Vitest.
  it.effect.runIf(
    typeof (NodeNet.Socket.prototype as { setTypeOfService?: unknown }).setTypeOfService ===
      "function" && process.versions.undici?.startsWith("7.") === true,
  )("keeps built-in fetch working when setTypeOfService throws EINVAL", () =>
    Effect.gen(function* () {
      const child = yield* runNode([
        "--input-type=module",
        "--eval",
        `
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { ignoreMacosTypeOfServiceEinval } from ${JSON.stringify(new URL("./outboundHttp.ts", import.meta.url).href)};

NodeTls.setDefaultCACertificates([${JSON.stringify(TEST_CERT)}]);
let calls = 0;
NodeNet.Socket.prototype.setTypeOfService = () => {
  calls++;
  throw Object.assign(new Error("setTypeOfService EINVAL"), { code: "EINVAL" });
};
ignoreMacosTypeOfServiceEinval("darwin");
console.log(await (await fetch(${JSON.stringify(origin)})).text());
if (calls === 0) throw new Error("fetch did not call setTypeOfService");
`,
      ]);
      expect(child.exitCode, child.stderr).toBe(0);
      expect(child.stdout.trim()).toBe("1.1");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("directRequestInitForOrigin", () => {
  it("classifies loopback and internal IP origins as direct when no proxy is active", () => {
    const expectsDispatcher = builtinFetchUsesHttp2(process.versions.undici);
    for (const internal of [
      "http://127.0.0.1:18420",
      "http://localhost:18420",
      "http://[::1]:18420",
      "http://10.0.0.5:18420",
      "http://172.16.0.10:18420",
      "http://192.168.1.20:18420",
      "http://100.64.1.2:18420",
      "http://169.254.1.2:18420",
      "http://[fd00::1]:18420",
      "http://[fe80::1]:18420",
    ]) {
      expect(isDirectInternalOrigin(internal), internal).toBe(true);
      const init = directRequestInitForOrigin(
        internal,
        { redirect: "error" },
        {},
      ) as RequestInit & {
        dispatcher?: unknown;
      };
      expect(init.redirect).toBe("error");
      if (expectsDispatcher) {
        expect(init.dispatcher).toBeDefined();
      }
    }
    for (const plaintextIp of ["http://203.0.113.10:18420", "http://[2001:db8::1]:18420"]) {
      expect(isDirectInternalOrigin(plaintextIp), plaintextIp).toBe(false);
      const init = directRequestInitForOrigin(
        plaintextIp,
        { redirect: "error" },
        {},
      ) as RequestInit & {
        dispatcher?: unknown;
      };
      expect(init.redirect).toBe("error");
      if (expectsDispatcher) {
        expect(init.dispatcher).toBeDefined();
      }
    }
    for (const external of [
      "https://api.github.com",
      "https://hub.example.ts.net",
      "https://8.8.8.8:8443",
      "https://[2001:4860:4860::8888]:8443",
    ]) {
      expect(isDirectInternalOrigin(external), external).toBe(false);
      const init = directRequestInitForOrigin(
        external,
        { redirect: "error" },
        {},
      ) as RequestInit & {
        dispatcher?: unknown;
      };
      expect(init.redirect).toBe("error");
      expect(init.dispatcher).toBeUndefined();
    }
  });

  it("does not exempt public plaintext http:// IP origins when a proxy is active", () => {
    const proxyEnv = {
      HTTP_PROXY: "http://127.0.0.1:8080",
      NO_PROXY: "internal.example,10.20.30.40:8080",
    };
    const publicPlaintext = directRequestInitForOrigin(
      "http://203.0.113.10:18420",
      { redirect: "error" },
      proxyEnv,
    ) as RequestInit & { dispatcher?: unknown };
    expect(publicPlaintext.dispatcher).toBeUndefined();

    const expectsDispatcher = builtinFetchUsesHttp2(process.versions.undici);
    for (const allowed of [
      "http://127.0.0.1:18420",
      "http://localhost:18420",
      "http://[::1]:18420",
      "http://internal.example:8080",
      "http://10.20.30.40:8080",
    ]) {
      const init = directRequestInitForOrigin(allowed, {}, proxyEnv) as RequestInit & {
        dispatcher?: unknown;
      };
      if (expectsDispatcher) {
        expect(init.dispatcher, allowed).toBeDefined();
      }
    }
  });

  it.effect("bypasses an active EnvHttpProxyAgent when targeting a loopback origin", () =>
    Effect.gen(function* () {
      Undici.setGlobalDispatcher(
        new Undici.EnvHttpProxyAgent({
          httpProxy: "http://127.0.0.1:1",
          httpsProxy: "http://127.0.0.1:1",
          noProxy: "",
        }),
      );
      const version = yield* HttpClient.get(origin).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provideService(
          FetchHttpClient.RequestInit,
          directRequestInitForOrigin(origin, { redirect: "error" }),
        ),
        Effect.provide(FetchHttpClient.layer),
      );
      expect(version).toBe("1.1");
    }),
  );
});

describe("ZXCZ_EGRESS_REQUIRE_PROXY fail-closed and transitional IP guards", () => {
  it("throws fail-closed when ZXCZ_EGRESS_REQUIRE_PROXY=1 without a valid proxy URL", () => {
    expect(() =>
      makeHttp1Dispatcher(Undici, {}, undefined, { ZXCZ_EGRESS_REQUIRE_PROXY: "1" }),
    ).toThrow(/ZXCZ_EGRESS_REQUIRE_PROXY/);
    expect(() =>
      makeHttp1Dispatcher(
        Undici,
        {},
        {},
        { ZXCZ_EGRESS_REQUIRE_PROXY: "true", HTTP_PROXY: "ftp://bad" },
      ),
    ).toThrow(/ZXCZ_EGRESS_REQUIRE_PROXY/);

    const dispatcher = makeHttp1Dispatcher(Undici, {}, undefined, {
      ZXCZ_EGRESS_REQUIRE_PROXY: "1",
      HTTP_PROXY: "http://127.0.0.1:8080",
    });
    expect(dispatcher).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  it("blocks OCI IPv6 IMDS, NAT64, 6to4, Teredo, and non-loopback host interface IPs", () => {
    const mockInterfaces = () => ({
      lo: [
        {
          address: "127.0.0.1",
          netmask: "255.0.0.0",
          family: "IPv4" as const,
          mac: "00:00:00:00:00:00",
          internal: true,
          cidr: "127.0.0.1/8",
        },
      ],
      eth0: [
        {
          address: "198.51.100.42",
          netmask: "255.255.255.0",
          family: "IPv4" as const,
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "198.51.100.42/24",
        },
        {
          address: "2001:db8:1::42",
          netmask: "ffff:ffff:ffff::",
          family: "IPv6" as const,
          mac: "aa:bb:cc:dd:ee:ff",
          internal: false,
          cidr: "2001:db8:1::42/48",
          scopeid: 0,
        },
      ],
    });
    for (const blocked of [
      "fd00:c1::a9fe:a9fe",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::10.0.0.1",
      "2002:a9fe:a9fe::1",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
      "198.51.100.42",
      "2001:db8:1::42",
      "::ffff:198.51.100.42",
    ]) {
      expect(
        isBlockedTransitionalOrHostIp(blocked, { getNetworkInterfaces: mockInterfaces }),
        blocked,
      ).toBe(true);
    }
    expect(
      isBlockedTransitionalOrHostIp("127.0.0.1", { getNetworkInterfaces: mockInterfaces }),
    ).toBe(false);
    expect(isBlockedTransitionalOrHostIp("8.8.8.8", { getNetworkInterfaces: mockInterfaces })).toBe(
      false,
    );
  });
});
