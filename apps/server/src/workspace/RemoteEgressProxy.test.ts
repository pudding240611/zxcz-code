// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "vite-plus/test";

import {
  createCredentialPlaceholder,
  extractAuthorizedMcpEndpoints,
  matchesAllowedHost,
  ResolvedAddressGuard,
  startRemoteEgressProxy,
  type DnsLookupFn,
} from "./RemoteEgressProxy.ts";

function fakeInterfaces(
  entries: ReadonlyArray<{ readonly address: string; readonly family: "IPv4" | "IPv6" }>,
): () => NodeJS.Dict<Array<NodeOS.NetworkInterfaceInfo>> {
  return () => ({
    eth0: entries.map((entry) => ({
      address: entry.address,
      netmask: entry.family === "IPv4" ? "255.255.255.0" : "ffff:ffff:ffff:ffff::",
      family: entry.family,
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: `${entry.address}/${entry.family === "IPv4" ? 24 : 64}`,
      ...(entry.family === "IPv6" ? { scopeid: 0 } : {}),
    })) as Array<NodeOS.NetworkInterfaceInfo>,
  });
}

function generateSelfSignedCert(commonName: string): {
  readonly key: Buffer;
  readonly cert: Buffer;
} {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zxcz-tls-test-"));
  try {
    const keyPath = NodePath.join(dir, "key.pem");
    const certPath = NodePath.join(dir, "cert.pem");
    const result = NodeChildProcess.spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-subj",
        `/CN=${commonName}`,
        "-addext",
        `subjectAltName=DNS:${commonName}`,
      ],
      { stdio: "ignore" },
    );
    if (result.status !== 0) {
      throw new Error(`openssl cert generation failed with status ${result.status}`);
    }
    return {
      key: NodeFS.readFileSync(keyPath),
      cert: NodeFS.readFileSync(certPath),
    };
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function httpProxyRequest(input: {
  readonly proxyPort: number;
  readonly targetUrl: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
}): Promise<{
  readonly statusCode: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: input.proxyPort,
        method: input.method ?? "GET",
        path: input.targetUrl,
        headers: input.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function sendConnectRequest(input: {
  readonly proxyPort: number;
  readonly authority: string;
  readonly headers?: Record<string, string>;
  readonly tunnelPayload?: string;
}): Promise<{
  readonly statusCode: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly tunnelResponse: string;
}> {
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request({
      host: "127.0.0.1",
      port: input.proxyPort,
      method: "CONNECT",
      path: input.authority,
      headers: input.headers,
    });
    req.on("connect", (res, socket) => {
      const statusCode = res.statusCode ?? 0;
      if (statusCode !== 200 || input.tunnelPayload === undefined) {
        socket.destroy();
        resolve({ statusCode, headers: res.headers, tunnelResponse: "" });
        return;
      }
      let tunnelResponse = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        tunnelResponse += chunk;
      });
      socket.on("end", () => {
        resolve({ statusCode, headers: res.headers, tunnelResponse });
      });
      socket.on("error", reject);
      socket.write(input.tunnelPayload);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("ResolvedAddressGuard", () => {
  it("unconditionally blocks cloud metadata IPs, hostnames, link-local, and unpacked IPv6 transition addresses even with allowPrivateNetworks", async () => {
    const guard = new ResolvedAddressGuard({
      allowPrivateNetworks: true,
      getNetworkInterfaces: fakeInterfaces([]),
      lookup: async () => [{ address: "198.51.100.10", family: 4 }],
    });

    const blockedTargets: ReadonlyArray<readonly [string, number, string]> = [
      ["169.254.169.254", 80, "cloud-metadata-ipv4"],
      ["169.254.170.2", 80, "cloud-metadata-ipv4"],
      ["192.0.0.192", 80, "oracle-cloud-metadata-ipv4"],
      ["fd00:c1::a9fe:a9fe", 80, "oracle-cloud-metadata-ipv6"],
      ["fd00:ec2::254", 80, "aws-cloud-metadata-ipv6"],
      ["fd20:ce::254", 80, "gcp-cloud-metadata-ipv6"],
      ["100.100.100.200", 80, "alibaba-cloud-metadata-ipv4"],
      ["metadata.google.internal", 80, "cloud-metadata-hostname"],
      ["sub.metadata.google.internal", 80, "cloud-metadata-hostname"],
      ["169.254.10.20", 80, "link-local-ipv4"],
      ["fe80::1", 80, "link-local-ipv6"],
      ["0.0.0.0", 80, "unspecified-ipv4"],
      ["::", 80, "unspecified-ipv6"],
      ["::ffff:169.254.169.254", 80, "ipv4-mapped-ipv6:cloud-metadata-ipv4"],
      ["::ffff:192.0.0.192", 80, "ipv4-mapped-ipv6:oracle-cloud-metadata-ipv4"],
      ["::ffff:c000:c0", 80, "ipv4-mapped-ipv6:oracle-cloud-metadata-ipv4"],
      ["64:ff9b::169.254.169.254", 80, "nat64:cloud-metadata-ipv4"],
      ["64:ff9b::192.0.0.192", 80, "nat64:oracle-cloud-metadata-ipv4"],
      ["64:ff9b::100.100.100.200", 80, "nat64:alibaba-cloud-metadata-ipv4"],
      ["64:ff9b::127.0.0.1", 80, "nat64:loopback-port-not-allowed"],
      ["64:ff9b:1::198.51.100.10", 80, "nat64-local-disallowed"],
      // 6to4 encoding 169.254.169.254 and 192.0.0.192
      ["2002:a9fe:a9fe::1", 80, "6to4:cloud-metadata-ipv4"],
      ["2002:c000:00c0::1", 80, "6to4:oracle-cloud-metadata-ipv4"],
      ["2002:7f00:0001::1", 80, "6to4:loopback-port-not-allowed"],
      // Teredo (RFC 4380) inverted client IPv4: ~0x56015601 = 169.254.169.254, ~0x3fffff3f = 192.0.0.192, ~0x80fffffe = 127.0.0.1
      ["2001:0000:4136:e378:8000:63bf:5601:5601", 80, "teredo-client:cloud-metadata-ipv4"],
      ["2001:0000:4136:e378:8000:63bf:3fff:ff3f", 80, "teredo-client:oracle-cloud-metadata-ipv4"],
      ["2001:0000:0000:0000:0000:ffff:80ff:fffe", 80, "teredo-client:loopback-port-not-allowed"],
      // Non-canonical numeric IPv4 obfuscation
      ["2852039166", 80, "non-canonical-numeric-ipv4"],
      ["0xa9fea9fe", 80, "non-canonical-numeric-ipv4"],
      ["0251.0376.0251.0376", 80, "non-canonical-numeric-ipv4"],
      ["127.1", 80, "non-canonical-numeric-ipv4"],
      ["fe80::1%eth0", 80, "ipv6-zone-id-disallowed"],
    ];

    for (const [host, port, expectedReason] of blockedTargets) {
      const decision = await guard.resolveAndValidate(host, port);
      expect(decision.allowed, `${host} should be blocked`).toBe(false);
      if (!decision.allowed) {
        expect(decision.reason, `${host} reason mismatch`).toBe(expectedReason);
      }
    }

    // NAT64 wrapping a public RFC 5737 IPv4 address is allowed.
    const nat64Public = await guard.resolveAndValidate("64:ff9b::198.51.100.20", 443);
    expect(nat64Public.allowed).toBe(true);
  });

  it("enforces session-scoped loopback ports, blocks DNS rebinding to loopback/metadata, and blocks host NIC addresses", async () => {
    const dnsRecords: Record<
      string,
      ReadonlyArray<{ readonly address: string; readonly family: 4 | 6 }>
    > = {
      "api.public.example": [{ address: "198.51.100.42", family: 4 }],
      "rebind-loopback.example": [{ address: "127.0.0.1", family: 4 }],
      "mixed-oracle.example": [
        { address: "198.51.100.42", family: 4 },
        { address: "192.0.0.192", family: 4 },
      ],
      "mixed-oracle-v6.example": [
        { address: "198.51.100.42", family: 4 },
        { address: "fd00:c1::a9fe:a9fe", family: 6 },
      ],
      "host-nic.example": [{ address: "203.0.113.55", family: 4 }],
      localhost: [{ address: "127.0.0.1", family: 4 }],
    };

    const guard = new ResolvedAddressGuard({
      allowedLoopbackPorts: [43123],
      getNetworkInterfaces: fakeInterfaces([
        { address: "203.0.113.55", family: "IPv4" },
        { address: "2001:db8::55", family: "IPv6" },
      ]),
      lookup: async (host) => dnsRecords[host] ?? [],
    });

    expect((await guard.resolveAndValidate("api.public.example", 443)).allowed).toBe(true);
    expect((await guard.resolveAndValidate("127.0.0.1", 43123)).allowed).toBe(true);
    expect((await guard.resolveAndValidate("localhost", 43123)).allowed).toBe(true);
    expect((await guard.resolveAndValidate("::1", 43123)).allowed).toBe(true);

    // Other loopback ports and non-canonical 127.x addresses stay blocked.
    expect((await guard.resolveAndValidate("127.0.0.1", 6379)).allowed).toBe(false);
    expect((await guard.resolveAndValidate("localhost", 6379)).allowed).toBe(false);
    expect((await guard.resolveAndValidate("::1", 6379)).allowed).toBe(false);
    expect((await guard.resolveAndValidate("127.0.0.53", 43123)).allowed).toBe(false);

    // External hostname resolving to loopback is blocked even on an allowed loopback port.
    expect((await guard.resolveAndValidate("rebind-loopback.example", 43123)).allowed).toBe(false);

    // Any blocked IP in a multi-record DNS answer rejects the entire request.
    expect((await guard.resolveAndValidate("mixed-oracle.example", 443)).allowed).toBe(false);
    expect((await guard.resolveAndValidate("mixed-oracle-v6.example", 443)).allowed).toBe(false);

    // Host NIC addresses (direct, DNS, IPv6, and IPv4-mapped/NAT64 unpacked) are blocked.
    expect((await guard.resolveAndValidate("203.0.113.55", 443)).allowed).toBe(false);
    expect((await guard.resolveAndValidate("host-nic.example", 443)).allowed).toBe(false);
    expect((await guard.resolveAndValidate("2001:db8::55", 443)).allowed).toBe(false);
    expect((await guard.resolveAndValidate("::ffff:203.0.113.55", 443)).allowed).toBe(false);
    expect((await guard.resolveAndValidate("64:ff9b::203.0.113.55", 443)).allowed).toBe(false);
  });

  it("matches allowed hosts strictly and extracts port-qualified IPv4/IPv6 MCP NO_PROXY entries", () => {
    expect(matchesAllowedHost("api.vendor.example", ["api.vendor.example"])).toBe(true);
    expect(matchesAllowedHost("API.VENDOR.EXAMPLE.", ["api.vendor.example"])).toBe(true);
    expect(matchesAllowedHost("api.vendor.example.evil.example", ["api.vendor.example"])).toBe(
      false,
    );
    expect(matchesAllowedHost("sub.vendor.example", ["*.vendor.example"])).toBe(true);
    expect(matchesAllowedHost("vendor.example", ["*.vendor.example"])).toBe(false);
    expect(matchesAllowedHost("evilvendor.example", ["*.vendor.example"])).toBe(false);
    expect(matchesAllowedHost("anything.example", ["*"])).toBe(false);

    const extractedV4 = extractAuthorizedMcpEndpoints(["http://127.0.0.1:43123/mcp"]);
    expect(extractedV4.loopbackPorts).toEqual([43123]);
    expect(extractedV4.loopbackTargets).toEqual([{ host: "127.0.0.1", family: 4, port: 43123 }]);
    expect(extractedV4.noProxyEntries).toEqual(["127.0.0.1:43123"]);

    const extractedV6 = extractAuthorizedMcpEndpoints(["http://[::1]:43124/mcp"]);
    expect(extractedV6.loopbackPorts).toEqual([43124]);
    expect(extractedV6.loopbackTargets).toEqual([{ host: "::1", family: 6, port: 43124 }]);
    expect(extractedV6.noProxyEntries).toEqual(["[::1]:43124"]);

    const extractedLocalhost = extractAuthorizedMcpEndpoints(["http://localhost:43125/mcp"]);
    expect(extractedLocalhost.loopbackTargets).toEqual([
      { host: "127.0.0.1", family: 4, port: 43125 },
      { host: "::1", family: 6, port: 43125 },
    ]);
    expect(extractedLocalhost.noProxyEntries).toEqual([
      "127.0.0.1:43125",
      "[::1]:43125",
      "localhost:43125",
    ]);
  });
});

describe("RemoteEgressProxy HTTP/HTTPS/CONNECT placeholder substitution, pinned cascade, and redirects", () => {
  it("tunnels HTTPS cascade over pinned-IP CONNECT with verified TLS, substitutes placeholders only on allowlisted HTTPS hosts, blocks plaintext/port/rebind/redirect bypasses, and scrubs reflected secrets", async () => {
    const tlsCreds = generateSelfSignedCert("api.allowed.example");
    const receivedRequests: Array<{
      readonly url: string;
      readonly headers: NodeHttp.IncomingHttpHeaders;
    }> = [];
    const upstreamHttpsServer = NodeHttps.createServer(
      { key: tlsCreds.key, cert: tlsCreds.cert },
      (req, res) => {
        receivedRequests.push({ url: req.url ?? "", headers: req.headers });
        if (req.url === "/redirect-evil") {
          res.writeHead(302, { location: "https://evil.example/steal" });
          res.end();
          return;
        }
        if (req.url === "/redirect-proto-relative") {
          res.writeHead(302, { location: "//evil.example/steal" });
          res.end();
          return;
        }
        if (req.url === "/redirect-metadata") {
          res.writeHead(302, { location: "http://192.0.0.192/opc/v2/instance/" });
          res.end();
          return;
        }
        if (req.url === "/redirect-downgrade") {
          res.writeHead(302, { location: "http://api.allowed.example/v2/plain" });
          res.end();
          return;
        }
        if (req.url === "/redirect-same-host") {
          res.writeHead(302, { location: "/v2/final" });
          res.end();
          return;
        }
        if (req.url === "/echo-secret") {
          res.writeHead(200, {
            "content-type": "text/plain",
            "x-reflected-auth": String(req.headers.authorization ?? ""),
          });
          res.end(`reflected:${String(req.headers.authorization ?? "")}`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            url: req.url,
            auth: req.headers.authorization,
            key: req.headers["x-api-key"],
          }),
        );
      },
    );
    await new Promise<void>((resolve) =>
      upstreamHttpsServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const upstreamTlsPort = (upstreamHttpsServer.address() as { port: number }).port;

    // Mock upstream CONNECT proxy: accepts ONLY pinned RFC 5737 IP 198.51.100.77:443 (which is unreachable directly).
    const receivedConnectAuthorities: Array<string> = [];
    const upstreamConnectSockets = new Set<NodeNet.Socket>();
    const upstreamConnectProxy = NodeHttp.createServer((_req, res) => {
      // Plain HTTP absolute-URI forwarding must never be called by RemoteEgressProxy.
      res.writeHead(405);
      res.end("plaintext-forward-forbidden");
    });
    upstreamConnectProxy.on("connect", (req, clientSocket, head) => {
      const netClient = clientSocket as NodeNet.Socket;
      upstreamConnectSockets.add(netClient);
      netClient.once("close", () => upstreamConnectSockets.delete(netClient));
      const authority = req.url ?? "";
      receivedConnectAuthorities.push(authority);
      if (authority !== "198.51.100.77:443") {
        netClient.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      const targetSocket = NodeNet.connect({ host: "127.0.0.1", port: upstreamTlsPort }, () => {
        netClient.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) targetSocket.write(head);
        targetSocket.pipe(netClient);
        netClient.pipe(targetSocket);
      });
      upstreamConnectSockets.add(targetSocket);
      targetSocket.once("close", () => {
        upstreamConnectSockets.delete(targetSocket);
        if (!netClient.destroyed) netClient.destroy();
      });
      netClient.once("close", () => {
        if (!targetSocket.destroyed) targetSocket.destroy();
      });
      targetSocket.on("error", () => netClient.destroy());
      netClient.on("error", () => targetSocket.destroy());
    });
    await new Promise<void>((resolve) =>
      upstreamConnectProxy.listen(0, "127.0.0.1", () => resolve()),
    );
    const upstreamProxyPort = (upstreamConnectProxy.address() as { port: number }).port;

    const bearerPlaceholder = createCredentialPlaceholder("vendor1");
    const headerPlaceholder = createCredentialPlaceholder("vendor2");
    const queryPlaceholder = createCredentialPlaceholder("vendor3");
    const plainHttpPlaceholder = createCredentialPlaceholder("plain");
    const racePlaceholder = createCredentialPlaceholder("race");
    const unknownPlaceholder = createCredentialPlaceholder("unknown");

    let onLookupHook: ((hostname: string) => void) | undefined;
    const lookup: DnsLookupFn = async (hostname) => {
      onLookupHook?.(hostname);
      if (hostname === "api.allowed.example" || hostname === "evil.example") {
        return [{ address: "198.51.100.77", family: 4 }];
      }
      return [];
    };

    const proxy = await startRemoteEgressProxy({
      lookup,
      getNetworkInterfaces: fakeInterfaces([]),
      upstreamHttpProxy: `http://127.0.0.1:${upstreamProxyPort}`,
      upstreamHttpsProxy: `http://127.0.0.1:${upstreamProxyPort}`,
      tlsCa: tlsCreds.cert,
      credentials: [
        {
          placeholder: bearerPlaceholder,
          realValue: "sk-real-vendor1-secret",
          allowedHosts: ["api.allowed.example"],
          placement: "authorization-bearer",
          upgradeToHttps: true,
        },
        {
          placeholder: headerPlaceholder,
          realValue: "sk-ant-real-secret",
          allowedHosts: ["*.allowed.example"],
          placement: { type: "header", name: "x-api-key" },
          upgradeToHttps: true,
        },
        {
          placeholder: queryPlaceholder,
          realValue: "AIza-real-secret",
          allowedHosts: ["api.allowed.example"],
          placement: { type: "query", name: "key" },
          upgradeToHttps: true,
        },
        {
          placeholder: plainHttpPlaceholder,
          realValue: "sk-never-over-plain-http",
          allowedHosts: ["api.allowed.example"],
          placement: "authorization-bearer",
        },
        {
          placeholder: racePlaceholder,
          realValue: "sk-old-generation-secret",
          allowedHosts: ["api.allowed.example"],
          placement: "authorization-bearer",
          upgradeToHttps: true,
        },
      ],
    });

    try {
      const proxyPort = proxy.port!;

      // 1. Authorized Bearer + header + query substitution upgraded to HTTPS over pinned-IP CONNECT tunnel:
      //    upstream receives real values, client response scrubs real values from body, and CONNECT used pinned IP.
      const okBearer = await httpProxyRequest({
        proxyPort,
        targetUrl: `http://api.allowed.example/v1/models?key=${queryPlaceholder}`,
        headers: {
          authorization: `Bearer ${bearerPlaceholder}`,
          "x-api-key": headerPlaceholder,
        },
      });
      expect(okBearer.statusCode).toBe(200);
      expect(receivedConnectAuthorities).toEqual(["198.51.100.77:443"]);
      expect(receivedConnectAuthorities.some((a) => a.includes("api.allowed.example"))).toBe(false);
      expect(receivedRequests[0]?.headers.authorization).toBe("Bearer sk-real-vendor1-secret");
      expect(receivedRequests[0]?.headers["x-api-key"]).toBe("sk-ant-real-secret");
      expect(receivedRequests[0]?.url).toBe("/v1/models?key=AIza-real-secret");
      expect(okBearer.body).not.toContain("sk-real-vendor1-secret");
      expect(okBearer.body).not.toContain("sk-ant-real-secret");
      expect(okBearer.body).not.toContain("AIza-real-secret");
      expect(okBearer.body).toContain(bearerPlaceholder);

      // 2. Reflected real credential in response headers AND body is scrubbed back to placeholder.
      const scrubbed = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://api.allowed.example/echo-secret",
        headers: { authorization: `Bearer ${bearerPlaceholder}` },
      });
      expect(scrubbed.statusCode).toBe(200);
      expect(scrubbed.headers["x-reflected-auth"]).toBe(`Bearer ${bearerPlaceholder}`);
      expect(String(scrubbed.headers["x-reflected-auth"])).not.toContain("sk-real-vendor1-secret");
      expect(scrubbed.body).not.toContain("sk-real-vendor1-secret");
      expect(scrubbed.body).toContain(bearerPlaceholder);

      const countBeforeDenied = receivedRequests.length;

      // 3. Plaintext HTTP with credential to non-loopback host (without upgradeToHttps) -> 403.
      const plainHttpDenied = await httpProxyRequest({
        proxyPort,
        targetUrl: "http://api.allowed.example/v1/models",
        headers: { authorization: `Bearer ${plainHttpPlaceholder}` },
      });
      expect(plainHttpDenied.statusCode).toBe(403);
      expect(plainHttpDenied.body).toContain("credential-placeholder-requires-https");

      // 4. Disallowed port (non-443 without explicit allowedPorts) with credential -> 403.
      const nonDefaultPortDenied = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://api.allowed.example:8443/v1/models",
        headers: { authorization: `Bearer ${bearerPlaceholder}` },
      });
      expect(nonDefaultPortDenied.statusCode).toBe(403);
      expect(nonDefaultPortDenied.body).toContain("credential-placeholder-port-not-allowed");

      // 5. Revoke + re-register race during async DNS lookup fails closed with 403 (never sends old secret).
      onLookupHook = () => {
        onLookupHook = undefined;
        proxy.revokeCredential(racePlaceholder);
        proxy.registerCredential(racePlaceholder, {
          realValue: "sk-new-generation-secret",
          allowedHosts: ["api.allowed.example"],
          placement: "authorization-bearer",
          upgradeToHttps: true,
        });
      };
      const raceDenied = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://api.allowed.example/v1/models",
        headers: { authorization: `Bearer ${racePlaceholder}` },
      });
      expect(raceDenied.statusCode).toBe(403);
      expect(raceDenied.body).toContain("revoked-credential-placeholder");

      // 6. Cross-host exfiltration attempt -> 403, upstream never contacted.
      const crossHost = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://evil.example/steal",
        headers: { authorization: `Bearer ${bearerPlaceholder}` },
      });
      expect(crossHost.statusCode).toBe(403);
      expect(crossHost.body).not.toContain("sk-real-vendor1-secret");

      // 7. Placement mismatch (wrong header / path) -> 403.
      const wrongHeader = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://api.allowed.example/v1/models",
        headers: { "x-exfil": headerPlaceholder },
      });
      expect(wrongHeader.statusCode).toBe(403);

      const inPath = await httpProxyRequest({
        proxyPort,
        targetUrl: `https://api.allowed.example/v1/${bearerPlaceholder}`,
      });
      expect(inPath.statusCode).toBe(403);

      // 8. Unknown placeholder -> 403.
      const unknownResp = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://api.allowed.example/v1/models",
        headers: { authorization: `Bearer ${unknownPlaceholder}` },
      });
      expect(unknownResp.statusCode).toBe(403);

      // 9. SSRF targets blocked BEFORE touching upstream proxy.
      for (const ssrfUrl of [
        "http://192.0.0.192/opc/v2/instance/",
        "http://169.254.169.254/latest/meta-data/",
        "http://[fd00:c1::a9fe:a9fe]/opc/v2/instance/",
        "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://127.0.0.1:6379/",
      ]) {
        const resp = await httpProxyRequest({ proxyPort, targetUrl: ssrfUrl });
        expect(resp.statusCode, `${ssrfUrl} should fail closed with 403`).toBe(403);
      }

      // None of the denied requests above ever reached the upstream server.
      expect(receivedRequests.length).toBe(countBeforeDenied);

      // 10. 3xx redirect to non-allowlisted host, protocol-relative evil host, metadata IP, or HTTP downgrade -> 403.
      for (const redirectPath of [
        "/redirect-evil",
        "/redirect-proto-relative",
        "/redirect-metadata",
        "/redirect-downgrade",
      ]) {
        const resp = await httpProxyRequest({
          proxyPort,
          targetUrl: `https://api.allowed.example${redirectPath}`,
          headers: { authorization: `Bearer ${bearerPlaceholder}` },
        });
        expect(resp.statusCode, `${redirectPath} should be blocked with 403`).toBe(403);
        expect(resp.body).not.toContain("sk-real-vendor1-secret");
      }

      // 11. 3xx redirect to same allowlisted HTTPS host passes through.
      const sameHostRedirect = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://api.allowed.example/redirect-same-host",
        headers: { authorization: `Bearer ${bearerPlaceholder}` },
      });
      expect(sameHostRedirect.statusCode).toBe(302);
      expect(sameHostRedirect.headers.location).toBe("/v2/final");

      // 12. Revoked placeholder fails closed with 403 even on previously allowed host.
      expect(proxy.revokeCredential(bearerPlaceholder)).toBe(true);
      const afterRevoke = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://api.allowed.example/v1/models",
        headers: { authorization: `Bearer ${bearerPlaceholder}` },
      });
      expect(afterRevoke.statusCode).toBe(403);
    } finally {
      await proxy.close();
      for (const socket of upstreamConnectSockets) {
        if (!socket.destroyed) socket.destroy();
      }
      upstreamConnectProxy.closeAllConnections();
      upstreamHttpsServer.closeAllConnections();
      await new Promise<void>((resolve) => upstreamConnectProxy.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamHttpsServer.close(() => resolve()));
    }
  });

  it("enforces SSRF guard on CONNECT tunnels, uses pinned IP for upstream CONNECT cascade, and bypasses upstream proxy for authorized session loopback MCP ports", async () => {
    const mcpServer = NodeNet.createServer((socket) => {
      socket.once("data", () => {
        socket.end("MCP_TUNNEL_OK");
      });
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", () => resolve()));
    const mcpPort = (mcpServer.address() as { port: number }).port;

    const forbiddenLoopbackServer = NodeNet.createServer((socket) => {
      socket.end("SHOULD_NOT_REACH");
    });
    await new Promise<void>((resolve) =>
      forbiddenLoopbackServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const forbiddenPort = (forbiddenLoopbackServer.address() as { port: number }).port;

    const upstreamConnectAuthorities: Array<string> = [];
    const upstreamProxy = NodeHttp.createServer();
    upstreamProxy.on("connect", (req, clientSocket) => {
      upstreamConnectAuthorities.push(req.url ?? "");
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    await new Promise<void>((resolve) => upstreamProxy.listen(0, "127.0.0.1", () => resolve()));
    const upstreamProxyPort = (upstreamProxy.address() as { port: number }).port;

    const placeholder = createCredentialPlaceholder("connect");
    const proxy = await startRemoteEgressProxy({
      allowedLoopbackPorts: [mcpPort],
      upstreamHttpsProxy: `http://127.0.0.1:${upstreamProxyPort}`,
      getNetworkInterfaces: fakeInterfaces([]),
      lookup: async (host) =>
        host === "api.allowed.example" ? [{ address: "198.51.100.88", family: 4 }] : [],
      credentials: [
        {
          placeholder,
          realValue: "secret-connect-val",
          allowedHosts: ["api.allowed.example"],
          placement: "authorization-bearer",
        },
      ],
    });

    try {
      const proxyPort = proxy.port!;

      // Authorized session loopback port works and bypasses upstreamHttpsProxy directly.
      const allowedConnect = await sendConnectRequest({
        proxyPort,
        authority: `127.0.0.1:${mcpPort}`,
        tunnelPayload: "PING",
      });
      expect(allowedConnect.statusCode).toBe(200);
      expect(allowedConnect.tunnelResponse).toBe("MCP_TUNNEL_OK");
      expect(upstreamConnectAuthorities).toEqual([]);

      // Cascaded CONNECT to a public hostname sends pinned IP:port (never hostname) and fails closed on upstream 502.
      const cascadedRejected = await sendConnectRequest({
        proxyPort,
        authority: "api.allowed.example:443",
      });
      expect(cascadedRejected.statusCode).toBe(502);
      expect(upstreamConnectAuthorities).toEqual(["198.51.100.88:443"]);

      // Unauthorized loopback port, cloud metadata, and placeholder in CONNECT headers are rejected with 403.
      for (const authority of [
        `127.0.0.1:${forbiddenPort}`,
        "192.0.0.192:80",
        "169.254.169.254:80",
        "[fd00:c1::a9fe:a9fe]:80",
        "[64:ff9b::169.254.169.254]:80",
      ]) {
        const denied = await sendConnectRequest({ proxyPort, authority });
        expect(denied.statusCode, `CONNECT ${authority} should be 403`).toBe(403);
      }

      const placeholderInConnect = await sendConnectRequest({
        proxyPort,
        authority: `127.0.0.1:${mcpPort}`,
        headers: { "proxy-authorization": `Bearer ${placeholder}` },
      });
      expect(placeholderInConnect.statusCode).toBe(403);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstreamProxy.close(() => resolve()));
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
      await new Promise<void>((resolve) => forbiddenLoopbackServer.close(() => resolve()));
    }
  });

  it("enforces address-family-exact loopback authorization (IPv6 ::1 does not allow IPv4 127.0.0.1 on the same port) and supports real IPv6 MCP forwarding", async () => {
    const ipv6McpServer = NodeHttp.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("IPV6_MCP_OK");
    });
    await new Promise<void>((resolve) => ipv6McpServer.listen(0, "::1", () => resolve()));
    const v6Port = (ipv6McpServer.address() as { port: number }).port;

    const proxy = await startRemoteEgressProxy({
      allowedLoopbackTargets: [{ host: "::1", family: 6, port: v6Port }],
      getNetworkInterfaces: fakeInterfaces([]),
    });

    try {
      const proxyPort = proxy.port!;
      const allowedV6 = await httpProxyRequest({
        proxyPort,
        targetUrl: `http://[::1]:${v6Port}/mcp`,
      });
      expect(allowedV6.statusCode).toBe(200);
      expect(allowedV6.body).toBe("IPV6_MCP_OK");

      // Same port on IPv4 127.0.0.1 must be rejected with 403 when only IPv6 ::1 was authorized.
      const deniedCrossFamilyV4 = await httpProxyRequest({
        proxyPort,
        targetUrl: `http://127.0.0.1:${v6Port}/mcp`,
      });
      expect(deniedCrossFamilyV4.statusCode).toBe(403);
      expect(deniedCrossFamilyV4.body).toContain("loopback-port-not-allowed");
    } finally {
      await proxy.close();
      ipv6McpServer.closeAllConnections();
      await new Promise<void>((resolve) => ipv6McpServer.close(() => resolve()));
    }
  });

  it("preserves gzip binary responses when no credentials are substituted and scrubs chunk-split multi-byte UTF-8 without corruption when credentials are substituted", async () => {
    const gzipPayload = NodeZlib.gzipSync(
      Buffer.from("binary-gzip-payload-你好世界-12345", "utf8"),
    );
    let receivedAcceptEncodingForCred: string | undefined;
    const localServer = NodeHttp.createServer((req, res) => {
      if (req.url === "/gzip") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-encoding": "gzip",
        });
        res.end(gzipPayload);
        return;
      }
      if (req.url === "/chunked-utf8") {
        receivedAcceptEncodingForCred = String(req.headers["accept-encoding"] ?? "");
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        const fullBuf = Buffer.from("前缀-你好世界-sk-real-utf8-secret-后缀-中文完好", "utf8");
        // Split deliberately inside a 3-byte Chinese UTF-8 character AND inside the reflected secret.
        const split1 = Buffer.from("前缀-你", "utf8").length - 1;
        const split2 = fullBuf.indexOf(Buffer.from("utf8-secret", "utf8")) + 4;
        res.write(fullBuf.subarray(0, split1));
        res.write(fullBuf.subarray(split1, split2));
        res.end(fullBuf.subarray(split2));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
    const localPort = (localServer.address() as { port: number }).port;

    const placeholder = createCredentialPlaceholder("utf8");
    const proxy = await startRemoteEgressProxy({
      allowedLoopbackTargets: [{ host: "127.0.0.1", family: 4, port: localPort }],
      getNetworkInterfaces: fakeInterfaces([]),
      credentials: [
        {
          placeholder,
          realValue: "sk-real-utf8-secret",
          allowedHosts: ["127.0.0.1"],
          placement: "authorization-bearer",
        },
      ],
    });

    try {
      const proxyPort = proxy.port!;
      // 1. Gzip binary passthrough with zero credential substitution is byte-for-byte intact.
      const gzipRaw = await new Promise<{ statusCode: number; body: Buffer }>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: proxyPort,
            method: "GET",
            path: `http://127.0.0.1:${localPort}/gzip`,
            headers: { "accept-encoding": "gzip" },
          },
          (res) => {
            const chunks: Array<Buffer> = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks) }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(gzipRaw.statusCode).toBe(200);
      expect(Buffer.compare(gzipRaw.body, gzipPayload)).toBe(0);
      expect(NodeZlib.gunzipSync(gzipRaw.body).toString("utf8")).toBe(
        "binary-gzip-payload-你好世界-12345",
      );

      // 2. Chunk-split multi-byte UTF-8 + reflected secret is scrubbed cleanly with zero UTF-8 corruption.
      const utf8Resp = await httpProxyRequest({
        proxyPort,
        targetUrl: `http://127.0.0.1:${localPort}/chunked-utf8`,
        headers: {
          authorization: `Bearer ${placeholder}`,
          "accept-encoding": "gzip, br",
        },
      });
      expect(utf8Resp.statusCode).toBe(200);
      expect(receivedAcceptEncodingForCred).toBe("identity");
      expect(utf8Resp.body).not.toContain("sk-real-utf8-secret");
      expect(utf8Resp.body).toBe(`前缀-你好世界-${placeholder}-后缀-中文完好`);
    } finally {
      await proxy.close();
      localServer.closeAllConnections();
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    }
  });

  it("cascades plaintext HTTP and IPv6 CONNECT using pinned IP authorities, re-checks credential revocation after CONNECT handshake, and cancels upstream on early client abort", async () => {
    const plainTarget = NodeHttp.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`PLAIN_OK:${req.headers.host}:${req.url}`);
    });
    await new Promise<void>((resolve) => plainTarget.listen(0, "127.0.0.1", () => resolve()));
    const plainTargetPort = (plainTarget.address() as { port: number }).port;

    const tlsCreds = generateSelfSignedCert("api.allowed.example");
    let httpsHitCount = 0;
    const httpsTarget = NodeHttps.createServer(
      { key: tlsCreds.key, cert: tlsCreds.cert },
      (_req, res) => {
        httpsHitCount += 1;
        res.writeHead(200);
        res.end("SHOULD_NOT_HIT_AFTER_REVOKE");
      },
    );
    await new Promise<void>((resolve) => httpsTarget.listen(0, "127.0.0.1", () => resolve()));
    const httpsTargetPort = (httpsTarget.address() as { port: number }).port;

    const connectAuthorities: Array<string> = [];
    const connectSockets = new Set<NodeNet.Socket>();
    let onConnectHook: ((authority: string, clientSocket: NodeNet.Socket) => boolean) | undefined;
    const upstreamProxy = NodeHttp.createServer();
    upstreamProxy.on("connect", (req, clientSocket, head) => {
      const netClient = clientSocket as NodeNet.Socket;
      connectSockets.add(netClient);
      netClient.once("close", () => connectSockets.delete(netClient));
      const authority = req.url ?? "";
      connectAuthorities.push(authority);
      if (onConnectHook?.(authority, netClient) === true) {
        return;
      }
      if (authority === "198.51.100.77:80") {
        const ts = NodeNet.connect({ host: "127.0.0.1", port: plainTargetPort }, () => {
          netClient.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) ts.write(head);
          ts.pipe(netClient);
          netClient.pipe(ts);
        });
        connectSockets.add(ts);
        ts.once("close", () => {
          connectSockets.delete(ts);
          if (!netClient.destroyed) netClient.destroy();
        });
        netClient.once("close", () => {
          if (!ts.destroyed) ts.destroy();
        });
        return;
      }
      if (authority === "198.51.100.77:443") {
        const ts = NodeNet.connect({ host: "127.0.0.1", port: httpsTargetPort }, () => {
          netClient.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) ts.write(head);
          ts.pipe(netClient);
          netClient.pipe(ts);
        });
        connectSockets.add(ts);
        ts.once("close", () => {
          connectSockets.delete(ts);
          if (!netClient.destroyed) netClient.destroy();
        });
        netClient.once("close", () => {
          if (!ts.destroyed) ts.destroy();
        });
        return;
      }
      netClient.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    await new Promise<void>((resolve) => upstreamProxy.listen(0, "127.0.0.1", () => resolve()));
    const upstreamProxyPort = (upstreamProxy.address() as { port: number }).port;

    const handshakeRevokePlaceholder = createCredentialPlaceholder("handshake");
    const proxy = await startRemoteEgressProxy({
      lookup: async (hostname) => {
        if (hostname === "plain.allowed.example" || hostname === "api.allowed.example") {
          return [{ address: "198.51.100.77", family: 4 }];
        }
        if (hostname === "ipv6.allowed.example") {
          return [{ address: "2001:db8::99", family: 6 }];
        }
        return [];
      },
      getNetworkInterfaces: fakeInterfaces([]),
      upstreamHttpProxy: `http://127.0.0.1:${upstreamProxyPort}`,
      upstreamHttpsProxy: `http://127.0.0.1:${upstreamProxyPort}`,
      tlsCa: tlsCreds.cert,
      credentials: [
        {
          placeholder: handshakeRevokePlaceholder,
          realValue: "sk-revoked-during-handshake",
          allowedHosts: ["api.allowed.example"],
          placement: "authorization-bearer",
          upgradeToHttps: true,
        },
      ],
    });

    try {
      const proxyPort = proxy.port!;

      // 1. Plaintext HTTP (no credentials) cascades over pinned-IP CONNECT 198.51.100.77:80 with original Host header.
      const plainResp = await httpProxyRequest({
        proxyPort,
        targetUrl: "http://plain.allowed.example/hello",
      });
      expect(plainResp.statusCode).toBe(200);
      expect(plainResp.body).toBe("PLAIN_OK:plain.allowed.example:/hello");
      expect(connectAuthorities[0]).toBe("198.51.100.77:80");

      // 2. IPv6 CONNECT cascade formats pinned authority as [2001:db8::99]:443.
      const ipv6ConnectResp = await sendConnectRequest({
        proxyPort,
        authority: "ipv6.allowed.example:443",
      });
      expect(ipv6ConnectResp.statusCode).toBe(502);
      expect(connectAuthorities[1]).toBe("[2001:db8::99]:443");

      // 3. Credential revoked during upstream CONNECT handshake fails closed with 403 before inner HTTP request is sent.
      onConnectHook = (authority) => {
        if (authority === "198.51.100.77:443") {
          proxy.revokeCredential(handshakeRevokePlaceholder);
        }
        return false;
      };
      const revokedDuringHandshake = await httpProxyRequest({
        proxyPort,
        targetUrl: "https://api.allowed.example/secret",
        headers: { authorization: `Bearer ${handshakeRevokePlaceholder}` },
      });
      expect(revokedDuringHandshake.statusCode).toBe(403);
      expect(revokedDuringHandshake.body).toContain("revoked-credential-placeholder");
      expect(httpsHitCount).toBe(0);

      // 4. Early client abort while upstream CONNECT is stalled immediately closes the upstream CONNECT socket.
      let upstreamClosedOnAbort = false;
      let notifyConnectReceived: (() => void) | undefined;
      const connectReceived = new Promise<void>((resolve) => {
        notifyConnectReceived = resolve;
      });
      const upstreamClosedPromise = new Promise<void>((resolve) => {
        onConnectHook = (_authority, netClient) => {
          const onUpstreamClosed = () => {
            upstreamClosedOnAbort = true;
            if (!netClient.destroyed) netClient.destroy();
            resolve();
          };
          netClient.once("end", onUpstreamClosed);
          netClient.once("close", onUpstreamClosed);
          netClient.resume();
          notifyConnectReceived?.();
          // Intentionally stall CONNECT response until client aborts.
          return true;
        };
      });
      const abortReq = NodeHttp.request({
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: "http://plain.allowed.example/stalled",
      });
      abortReq.on("error", () => {});
      abortReq.end();
      await connectReceived;
      abortReq.destroy();
      await upstreamClosedPromise;
      expect(upstreamClosedOnAbort).toBe(true);
    } finally {
      await proxy.close();
      for (const socket of connectSockets) {
        if (!socket.destroyed) socket.destroy();
      }
      upstreamProxy.closeAllConnections();
      plainTarget.closeAllConnections();
      httpsTarget.closeAllConnections();
      await new Promise<void>((resolve) => upstreamProxy.close(() => resolve()));
      await new Promise<void>((resolve) => plainTarget.close(() => resolve()));
      await new Promise<void>((resolve) => httpsTarget.close(() => resolve()));
    }
  });

  it("binds localhost exemptions to resolved loopback IPs, decompresses gzip reflected secrets, fails closed on unknown encoding, streams 1-byte credentials, and handles TLS-phase revocation/abort", async () => {
    // 1. localhost resolving to a public IP must NOT receive loopback exemptions for plaintext credentials or globalAllowedHosts.
    const spoofedLocalhostPlaceholder = createCredentialPlaceholder("spoof");
    const spoofedProxy = await startRemoteEgressProxy({
      allowedLoopbackTargets: [{ host: "127.0.0.1", family: 4, port: 43123 }],
      allowedHosts: ["api.allowed.example"],
      lookup: async (host) =>
        host === "localhost" ? [{ address: "198.51.100.77", family: 4 }] : [],
      getNetworkInterfaces: fakeInterfaces([]),
      credentials: [
        {
          placeholder: spoofedLocalhostPlaceholder,
          realValue: "sk-localhost-spoof-secret",
          allowedHosts: ["localhost"],
          placement: "authorization-bearer",
        },
      ],
    });
    try {
      const plainSpoof = await httpProxyRequest({
        proxyPort: spoofedProxy.port!,
        targetUrl: "http://localhost:43123/mcp",
        headers: { authorization: `Bearer ${spoofedLocalhostPlaceholder}` },
      });
      expect(plainSpoof.statusCode).toBe(403);
      expect(plainSpoof.body).toContain("credential-placeholder-requires-https");

      const hostListSpoof = await httpProxyRequest({
        proxyPort: spoofedProxy.port!,
        targetUrl: "http://localhost:43123/mcp",
      });
      expect(hostListSpoof.statusCode).toBe(403);
      expect(hostListSpoof.body).toContain("target-host-not-allowed");

      const connectSpoof = await sendConnectRequest({
        proxyPort: spoofedProxy.port!,
        authority: "localhost:43123",
      });
      expect(connectSpoof.statusCode).toBe(403);
    } finally {
      await spoofedProxy.close();
    }

    // 2. Upstream forcing gzip / unknown encoding on credential-bearing responses, plus 1-byte streaming credential.
    let finishStreamingResponse: (() => void) | undefined;
    const localServer = NodeHttp.createServer((req, res) => {
      if (req.url === "/forced-gzip") {
        const compressed = NodeZlib.gzipSync(
          Buffer.from(`reflected:${String(req.headers.authorization ?? "")}`, "utf8"),
        );
        res.writeHead(200, {
          "content-type": "text/plain",
          "content-encoding": "gzip",
        });
        res.end(compressed);
        return;
      }
      if (req.url === "/unknown-encoding") {
        res.writeHead(200, {
          "content-type": "text/plain",
          "content-encoding": "zstd",
        });
        res.end("opaque-compressed-bytes");
        return;
      }
      if (req.url === "/stream-1byte") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("chunk1:X:end1");
        finishStreamingResponse = () => {
          res.end(":chunk2:X");
        };
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
    const localPort = (localServer.address() as { port: number }).port;

    const gzipCredPlaceholder = createCredentialPlaceholder("gzipcred");
    const oneBytePlaceholder = createCredentialPlaceholder("onebyte");
    const encodingProxy = await startRemoteEgressProxy({
      allowedLoopbackTargets: [{ host: "127.0.0.1", family: 4, port: localPort }],
      getNetworkInterfaces: fakeInterfaces([]),
      credentials: [
        {
          placeholder: gzipCredPlaceholder,
          realValue: "sk-forced-gzip-secret",
          allowedHosts: ["127.0.0.1"],
          placement: "authorization-bearer",
        },
        {
          placeholder: oneBytePlaceholder,
          realValue: "X",
          allowedHosts: ["127.0.0.1"],
          placement: { type: "header", name: "x-short-key" },
        },
      ],
    });

    try {
      const gzipScrubbed = await httpProxyRequest({
        proxyPort: encodingProxy.port!,
        targetUrl: `http://127.0.0.1:${localPort}/forced-gzip`,
        headers: { authorization: `Bearer ${gzipCredPlaceholder}` },
      });
      expect(gzipScrubbed.statusCode).toBe(200);
      expect(gzipScrubbed.headers["content-encoding"]).toBeUndefined();
      expect(gzipScrubbed.body).not.toContain("sk-forced-gzip-secret");
      expect(gzipScrubbed.body).toBe(`reflected:Bearer ${gzipCredPlaceholder}`);

      const unknownEnc = await httpProxyRequest({
        proxyPort: encodingProxy.port!,
        targetUrl: `http://127.0.0.1:${localPort}/unknown-encoding`,
        headers: { authorization: `Bearer ${gzipCredPlaceholder}` },
      });
      expect(unknownEnc.statusCode).toBe(502);
      expect(unknownEnc.body).toContain("unsupported-response-content-encoding");

      // Single-byte credential streams first chunk immediately before upstream calls res.end().
      const streamedBody = await new Promise<string>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: encodingProxy.port!,
            method: "GET",
            path: `http://127.0.0.1:${localPort}/stream-1byte`,
            headers: { "x-short-key": oneBytePlaceholder },
          },
          (res) => {
            let received = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              received += chunk;
              if (received.includes("end1")) {
                finishStreamingResponse?.();
                finishStreamingResponse = undefined;
              }
            });
            res.on("end", () => resolve(received));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(streamedBody).toBe(`chunk1:${oneBytePlaceholder}:end1:chunk2:${oneBytePlaceholder}`);
    } finally {
      await encodingProxy.close();
      localServer.closeAllConnections();
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    }

    // 3. TLS handshake in-flight revocation (403) and client abort during stalled TLS handshake.
    const tlsCreds = generateSelfSignedCert("api.allowed.example");
    let httpsReqCount = 0;
    let onTlsClientHello: (() => void) | undefined;
    const tlsTarget = NodeHttps.createServer(
      {
        key: tlsCreds.key,
        cert: tlsCreds.cert,
        SNICallback: (_servername, callback) => {
          onTlsClientHello?.();
          callback(null);
        },
      },
      (_req, res) => {
        httpsReqCount += 1;
        res.writeHead(200);
        res.end("NEVER");
      },
    );
    await new Promise<void>((resolve) => tlsTarget.listen(0, "127.0.0.1", () => resolve()));
    const tlsPort = (tlsTarget.address() as { port: number }).port;

    let stallTlsSocket = false;
    let notifyStalledTlsConnected: (() => void) | undefined;
    let notifyStalledTlsEnded: (() => void) | undefined;
    const tlsConnectSockets = new Set<NodeNet.Socket>();
    const tlsUpstreamProxy = NodeHttp.createServer();
    tlsUpstreamProxy.on("connect", (_req, clientSocket, head) => {
      const netClient = clientSocket as NodeNet.Socket;
      tlsConnectSockets.add(netClient);
      netClient.once("close", () => tlsConnectSockets.delete(netClient));
      if (stallTlsSocket) {
        netClient.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const onEnded = () => {
          if (!netClient.destroyed) netClient.destroy();
          notifyStalledTlsEnded?.();
        };
        netClient.once("end", onEnded);
        netClient.once("close", onEnded);
        netClient.resume();
        notifyStalledTlsConnected?.();
        return;
      }
      const ts = NodeNet.connect({ host: "127.0.0.1", port: tlsPort }, () => {
        netClient.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) ts.write(head);
        ts.pipe(netClient);
        netClient.pipe(ts);
      });
      tlsConnectSockets.add(ts);
      ts.once("close", () => {
        tlsConnectSockets.delete(ts);
        if (!netClient.destroyed) netClient.destroy();
      });
      netClient.once("close", () => {
        if (!ts.destroyed) ts.destroy();
      });
    });
    await new Promise<void>((resolve) => tlsUpstreamProxy.listen(0, "127.0.0.1", () => resolve()));
    const tlsUpstreamProxyPort = (tlsUpstreamProxy.address() as { port: number }).port;

    const tlsRevokePlaceholder = createCredentialPlaceholder("tlsrev");
    const tlsProxy = await startRemoteEgressProxy({
      lookup: async () => [{ address: "198.51.100.77", family: 4 }],
      getNetworkInterfaces: fakeInterfaces([]),
      upstreamHttpsProxy: `http://127.0.0.1:${tlsUpstreamProxyPort}`,
      tlsCa: tlsCreds.cert,
      credentials: [
        {
          placeholder: tlsRevokePlaceholder,
          realValue: "sk-tls-phase-secret",
          allowedHosts: ["api.allowed.example"],
          placement: "authorization-bearer",
          upgradeToHttps: true,
        },
      ],
    });

    try {
      onTlsClientHello = () => {
        onTlsClientHello = undefined;
        tlsProxy.revokeCredential(tlsRevokePlaceholder);
      };
      const revokedAtTls = await httpProxyRequest({
        proxyPort: tlsProxy.port!,
        targetUrl: "https://api.allowed.example/secret",
        headers: { authorization: `Bearer ${tlsRevokePlaceholder}` },
      });
      expect(revokedAtTls.statusCode).toBe(403);
      expect(revokedAtTls.body).toContain("revoked-credential-placeholder");
      expect(httpsReqCount).toBe(0);

      // Client abort during stalled TLS handshake resolves cleanly and closes the upstream tunnel socket.
      stallTlsSocket = true;
      const tlsStallConnected = new Promise<void>((resolve) => {
        notifyStalledTlsConnected = resolve;
      });
      const tlsStallEnded = new Promise<void>((resolve) => {
        notifyStalledTlsEnded = resolve;
      });
      const abortTlsReq = NodeHttp.request({
        host: "127.0.0.1",
        port: tlsProxy.port!,
        method: "GET",
        path: "https://api.allowed.example/stalled-tls",
      });
      abortTlsReq.on("error", () => {});
      abortTlsReq.end();
      await tlsStallConnected;
      abortTlsReq.destroy();
      await tlsStallEnded;
    } finally {
      await tlsProxy.close();
      for (const socket of tlsConnectSockets) {
        if (!socket.destroyed) socket.destroy();
      }
      tlsUpstreamProxy.closeAllConnections();
      tlsTarget.closeAllConnections();
      await new Promise<void>((resolve) => tlsUpstreamProxy.close(() => resolve()));
      await new Promise<void>((resolve) => tlsTarget.close(() => resolve()));
    }
  });

  it("fails closed when requireUpstreamProxy is enabled without an upstream proxy", async () => {
    const proxy = await startRemoteEgressProxy({
      requireUpstreamProxy: true,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    try {
      const httpRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: proxy.port,
            method: "GET",
            path: "http://example.com/test",
            headers: { host: "example.com" },
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(httpRes.status).toBe(403);
      expect(httpRes.body).toContain("upstream-proxy-required");

      const connectStatus = await new Promise<number>((resolve, reject) => {
        const req = NodeHttp.request({
          host: "127.0.0.1",
          port: proxy.port,
          method: "CONNECT",
          path: "example.com:443",
        });
        req.on("connect", (res, socket) => {
          socket.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      expect(connectStatus).toBe(403);
    } finally {
      await proxy.close();
    }
  });

  it("supports strict Base64 Basic auth substitution and blocks revokedValues after rotation", async () => {
    const receivedAuth: Array<string | undefined> = [];
    const upstream = NodeHttp.createServer((req, res) => {
      receivedAuth.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as NodeNet.AddressInfo).port;
    const placeholder = createCredentialPlaceholder("basic");

    const proxy = await startRemoteEgressProxy({
      allowedLoopbackPorts: [upstreamPort],
      credentials: [
        {
          placeholder,
          realValue: "secret-v1-token",
          allowedHosts: ["127.0.0.1"],
          allowedPorts: [upstreamPort],
          placement: "authorization-basic",
        },
      ],
    });
    try {
      const sendReq = (authHeader: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = NodeHttp.request(
            {
              host: "127.0.0.1",
              port: proxy.port,
              method: "GET",
              path: `http://127.0.0.1:${upstreamPort}/check`,
              headers: {
                host: `127.0.0.1:${upstreamPort}`,
                authorization: authHeader,
              },
            },
            (res) => {
              let body = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                body += chunk;
              });
              res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
            },
          );
          req.on("error", reject);
          req.end();
        });

      const validBasic = `Basic ${Buffer.from(`user:${placeholder}`, "utf8").toString("base64")}`;
      const okRes = await sendReq(validBasic);
      expect(okRes.status).toBe(200);
      expect(receivedAuth[0]).toBe(
        `Basic ${Buffer.from("user:secret-v1-token", "utf8").toString("base64")}`,
      );

      proxy.registerCredential(placeholder, {
        realValue: "secret-v2-token",
        allowedHosts: ["127.0.0.1"],
        allowedPorts: [upstreamPort],
        placement: "authorization-basic",
      });

      const leakedRawRes = await sendReq("Bearer secret-v1-token");
      expect(leakedRawRes.status).toBe(403);
      expect(leakedRawRes.body).toContain("revoked-credential-value-leak");

      const leakedBasicRes = await sendReq(
        `Basic ${Buffer.from("user:secret-v1-token", "utf8").toString("base64")}`,
      );
      expect(leakedBasicRes.status).toBe(403);
      expect(leakedBasicRes.body).toContain("revoked-credential-value-leak");
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
