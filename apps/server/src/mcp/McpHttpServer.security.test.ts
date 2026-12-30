import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { HttpServerRequest } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import * as McpOAuth from "../auth/McpOAuth.ts";
import {
  buildInsufficientScopeChallenge,
  insufficientScopeResponse,
  validateMcpHttpTransportGuards,
} from "./McpHttpServer.ts";

const makeRequest = (
  url: string,
  headers: Record<string, string>,
  rawHeaders?: ReadonlyArray<string>,
  remoteAddress?: string,
) => {
  const req = HttpServerRequest.fromWeb(new Request(url, { method: "POST" }));
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return Object.create(req, {
    headers: { value: normalizedHeaders, enumerable: true },
    ...(rawHeaders !== undefined || remoteAddress !== undefined
      ? {
          source: {
            value: {
              ...(rawHeaders !== undefined ? { rawHeaders } : {}),
              ...(remoteAddress !== undefined ? { socket: { remoteAddress } } : {}),
            },
            enumerable: true,
          },
        }
      : {}),
  }) as HttpServerRequest.HttpServerRequest;
};

describe("PR2 P1-2 & P1-8 MCP HTTP transport guards and OAuth 2.1 insufficient_scope", () => {
  it("rejects Origin: null and non-loopback Origin with 403", () => {
    const nullOrigin = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      origin: "null",
    });
    expect(validateMcpHttpTransportGuards(nullOrigin)?.status).toBe(403);

    const foreignOrigin = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      origin: "https://attacker.example",
    });
    expect(validateMcpHttpTransportGuards(foreignOrigin)?.status).toBe(403);
  });

  it("blocks DNS-rebinding non-loopback Host headers on loopback transport even with spoofed X-Forwarded-* headers", () => {
    const okLoopback = makeRequest(
      "http://127.0.0.1:3773/mcp",
      { host: "localhost:3773", "content-type": "application/json; charset=utf-8" },
      undefined,
      "127.0.0.1",
    );
    expect(validateMcpHttpTransportGuards(okLoopback)).toBeUndefined();

    const okIpv6Loopback = makeRequest(
      "http://[::1]:3773/mcp",
      { host: "[::1]:3773", "content-type": "application/json" },
      undefined,
      "::1",
    );
    expect(validateMcpHttpTransportGuards(okIpv6Loopback)).toBeUndefined();

    const dnsRebinding = makeRequest(
      "http://127.0.0.1:3773/mcp",
      { host: "rebind.attacker.example:3773" },
      undefined,
      "127.0.0.1",
    );
    expect(validateMcpHttpTransportGuards(dnsRebinding)?.status).toBe(403);

    // Spoofing X-Forwarded-Proto/Host on a loopback socket must NOT bypass DNS-rebinding checks.
    const spoofedForwarded = makeRequest(
      "http://127.0.0.1:3773/mcp",
      {
        host: "rebind.attacker.example:3773",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "rebind.attacker.example",
      },
      undefined,
      "127.0.0.1",
    );
    expect(validateMcpHttpTransportGuards(spoofedForwarded)?.status).toBe(403);

    const malformedHost = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "user@localhost:3773",
    });
    expect(validateMcpHttpTransportGuards(malformedHost)?.status).toBe(403);

    // Explicit trusted reverse-proxy opt-in and exact server-configured allowedHosts are permitted.
    const trustedProxy = makeRequest(
      "http://127.0.0.1:3773/mcp",
      { host: "hub.example.test", "x-forwarded-proto": "https" },
      undefined,
      "127.0.0.1",
    );
    expect(
      validateMcpHttpTransportGuards(trustedProxy, { allowNonLoopbackHost: true }),
    ).toBeUndefined();
    expect(
      validateMcpHttpTransportGuards(trustedProxy, {
        allowedHosts: new Set(["hub.example.test"]),
      }),
    ).toBeUndefined();

    // Only exact server-configured / confirmed Tailscale MagicDNS hosts are permitted;
    // arbitrary `*.ts.net` hostnames remain blocked against DNS rebinding.
    const confirmedTailscaleHost = makeRequest(
      "http://127.0.0.1:3773/mcp",
      { host: "my-box.tailnet.ts.net" },
      undefined,
      "127.0.0.1",
    );
    const attackerTailscaleHost = makeRequest(
      "http://127.0.0.1:3773/mcp",
      { host: "evil-other.tailnet.ts.net" },
      undefined,
      "127.0.0.1",
    );
    expect(validateMcpHttpTransportGuards(confirmedTailscaleHost)?.status).toBe(403);
    expect(
      validateMcpHttpTransportGuards(confirmedTailscaleHost, {
        allowedHosts: new Set(["my-box.tailnet.ts.net"]),
      }),
    ).toBeUndefined();
    expect(
      validateMcpHttpTransportGuards(attackerTailscaleHost, {
        allowedHosts: new Set(["my-box.tailnet.ts.net"]),
      })?.status,
    ).toBe(403);
  });

  it("rejects duplicate Mcp-Session-Id, Mcp-Protocol-Version, and X-Zxcz-MCP-* headers", () => {
    const dupSessionRaw = makeRequest(
      "http://127.0.0.1:3773/mcp",
      { host: "127.0.0.1:3773", "mcp-session-id": "s1" },
      ["Host", "127.0.0.1:3773", "Mcp-Session-Id", "s1", "mcp-session-id", "s2"],
    );
    expect(validateMcpHttpTransportGuards(dupSessionRaw)?.status).toBe(400);

    const dupZxczComma = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      "x-zxcz-mcp-surface": "zxcz-v1, zxcz-v2",
    });
    expect(validateMcpHttpTransportGuards(dupZxczComma)?.status).toBe(400);

    const dupSessionComma = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      "mcp-session-id": "a,b",
    });
    expect(validateMcpHttpTransportGuards(dupSessionComma)?.status).toBe(400);

    const dupProtoComma = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      "mcp-protocol-version": "2025-03-26, 2025-06-18",
    });
    expect(validateMcpHttpTransportGuards(dupProtoComma)?.status).toBe(400);
  });

  it("requires the raw HTTP Host to agree with the effective request authority", () => {
    const url = "http://127.0.0.1:3773/mcp";
    const headers = { host: "127.0.0.1:3773" };
    expect(validateMcpHttpTransportGuards(makeRequest(url, headers, []))?.status).toBe(403);
    expect(
      validateMcpHttpTransportGuards(makeRequest(url, headers, ["Host", "localhost:3773"]))?.status,
    ).toBe(403);
    expect(
      validateMcpHttpTransportGuards(makeRequest(url, headers, ["Host", headers.host])),
    ).toBeUndefined();
  });

  it("rejects Upgrade, non-identity Content-Encoding, duplicate media types, and non-UTF-8 charset", () => {
    const upgradeReq = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      upgrade: "websocket",
    });
    expect(validateMcpHttpTransportGuards(upgradeReq)?.status).toBe(400);

    const gzipReq = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      "content-encoding": "gzip",
    });
    expect(validateMcpHttpTransportGuards(gzipReq)?.status).toBe(415);

    const identityReq = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      "content-encoding": "identity",
      "content-type": 'application/json; charset="UTF-8"',
    });
    expect(validateMcpHttpTransportGuards(identityReq)).toBeUndefined();

    const utf16Req = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      "content-type": "application/json; charset=utf-16",
    });
    expect(validateMcpHttpTransportGuards(utf16Req)?.status).toBe(415);

    const dupMediaTypeReq = makeRequest("http://127.0.0.1:3773/mcp", {
      host: "127.0.0.1:3773",
      "content-type": "application/json, text/plain",
    });
    expect(validateMcpHttpTransportGuards(dupMediaTypeReq)?.status).toBe(415);
  });

  it("builds OAuth 2.1 403 insufficient_scope WWW-Authenticate step-up challenges", () => {
    const req = makeRequest("http://127.0.0.1:3773/mcp", { host: "127.0.0.1:3773" });
    const challenge = buildInsufficientScopeChallenge({
      request: req,
      requiredScopes: [AuthOrchestrationOperateScope],
      description: "Write access required",
    });
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain(`scope="${AuthOrchestrationOperateScope}"`);
    expect(challenge).toContain(
      'resource_metadata="http://127.0.0.1:3773/.well-known/oauth-protected-resource/mcp"',
    );

    const directResp = insufficientScopeResponse({
      request: req,
      requiredScopes: [AuthOrchestrationOperateScope],
    });
    expect(directResp.status).toBe(403);
    expect(directResp.headers["www-authenticate"]).toContain('error="insufficient_scope"');

    const oauthResp = McpOAuth.insufficientScopeResponse({ request: req });
    expect(oauthResp.status).toBe(403);
    expect(oauthResp.headers["www-authenticate"]).toContain('error="insufficient_scope"');
    expect(oauthResp.headers["www-authenticate"]).toContain(
      `scope="${AuthOrchestrationOperateScope}"`,
    );
  });
});
