// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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

    const extractedV4 = extractAuthorizedMcpEndpoints([
      "http://127.0.0.1:43123/mcp",
      "http://localhost:43123/mcp",
    ]);
    expect(extractedV4.loopbackPorts).toEqual([43123]);
    expect(extractedV4.loopbackTargets).toEqual([{ host: "127.0.0.1", family: 4, port: 43123 }]);
    expect(extractedV4.noProxyEntries).toEqual(["127.0.0.1:43123", "localhost:43123"]);

    const extractedV6 = extractAuthorizedMcpEndpoints(["http://[::1]:43124/mcp"]);
    expect(extractedV6.loopbackPorts).toEqual([43124]);
    expect(extractedV6.loopbackTargets).toEqual([{ host: "::1", family: 6, port: 43124 }]);
    expect(extractedV6.noProxyEntries).toEqual(["[::1]:43124", "localhost:43124"]);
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
});
