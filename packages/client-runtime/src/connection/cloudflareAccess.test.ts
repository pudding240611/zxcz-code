import { describe, expect, it } from "@effect/vitest";

import {
  buildCloudflareAccessHeaders,
  buildCloudflareAccessHeadersForTarget,
  CF_ACCESS_CLIENT_ID_HEADER,
  CF_ACCESS_CLIENT_SECRET_HEADER,
  isCloudflareAccessBlockedResponse,
  isSameOriginUrl,
  maskCloudflareAccessClientId,
  normalizeCloudflareAccessInput,
  redactCloudflareAccessText,
  sameGatewayHeaders,
  sameOriginGatewayHeaders,
} from "./cloudflareAccess.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";

describe("cloudflareAccess", () => {
  it("normalizes empty, complete, and rejects partial credentials", () => {
    expect(normalizeCloudflareAccessInput(undefined)).toEqual({ ok: true, value: undefined });
    expect(
      normalizeCloudflareAccessInput({ cfAccessClientId: "  ", cfAccessClientSecret: "" }),
    ).toEqual({ ok: true, value: undefined });
    expect(
      normalizeCloudflareAccessInput({
        cfAccessClientId: "only-id.access",
        cfAccessClientSecret: "",
      }),
    ).toEqual({ ok: false, reason: "partial" });
    expect(
      normalizeCloudflareAccessInput({ cfAccessClientId: "", cfAccessClientSecret: "only-secret" }),
    ).toEqual({ ok: false, reason: "partial" });
    expect(
      normalizeCloudflareAccessInput({
        cfAccessClientId: "  abc123456789.access  ",
        cfAccessClientSecret: "  secret-xyz-999  ",
      }),
    ).toEqual({
      ok: true,
      value: {
        cfAccessClientId: "abc123456789.access",
        cfAccessClientSecret: "secret-xyz-999",
      },
    });
  });

  it("builds CF Access headers only when both ID and Secret are present", () => {
    expect(buildCloudflareAccessHeaders(undefined)).toBeUndefined();
    expect(buildCloudflareAccessHeaders({ cfAccessClientId: "only-id" })).toBeUndefined();
    expect(
      buildCloudflareAccessHeaders({
        cfAccessClientId: "id-123.access",
        cfAccessClientSecret: "secret-456",
      }),
    ).toEqual({
      [CF_ACCESS_CLIENT_ID_HEADER]: "id-123.access",
      [CF_ACCESS_CLIENT_SECRET_HEADER]: "secret-456",
    });

    // Stored credentials MUST carry a matching HTTPS cfAccessOrigin to emit target headers.
    expect(
      buildCloudflareAccessHeadersForTarget(
        {
          cfAccessClientId: "id-123.access",
          cfAccessClientSecret: "secret-456",
        },
        "https://code.zxcz.de/api/auth",
      ),
    ).toBeUndefined();
    expect(
      buildCloudflareAccessHeadersForTarget(
        {
          cfAccessClientId: "id-123.access",
          cfAccessClientSecret: "secret-456",
          cfAccessOrigin: "https://other.zxcz.de",
        },
        "https://code.zxcz.de/api/auth",
      ),
    ).toBeUndefined();
    expect(
      buildCloudflareAccessHeadersForTarget(
        {
          cfAccessClientId: "id-123.access",
          cfAccessClientSecret: "secret-456",
          cfAccessOrigin: "https://code.zxcz.de",
        },
        "https://code.zxcz.de/api/auth",
      ),
    ).toEqual({
      [CF_ACCESS_CLIENT_ID_HEADER]: "id-123.access",
      [CF_ACCESS_CLIENT_SECRET_HEADER]: "secret-456",
    });
  });

  it("scopes gateway headers strictly to the same origin (including ws/wss <-> http/https)", () => {
    const headers = {
      [CF_ACCESS_CLIENT_ID_HEADER]: "id-123.access",
      [CF_ACCESS_CLIENT_SECRET_HEADER]: "secret-456",
    };

    expect(isSameOriginUrl("https://code.zxcz.de/api/assets/1", "https://code.zxcz.de")).toBe(true);
    expect(isSameOriginUrl("wss://code.zxcz.de/ws?ticket=1", "https://code.zxcz.de")).toBe(true);
    expect(isSameOriginUrl("wss://code.zxcz.de:443/ws", "https://code.zxcz.de")).toBe(true);
    expect(isSameOriginUrl("ws://192.168.1.5:3773/ws", "http://192.168.1.5:3773")).toBe(true);

    // Must NEVER match different host, subdomain, scheme, or port.
    expect(isSameOriginUrl("https://github.com/org/repo/img.png", "https://code.zxcz.de")).toBe(
      false,
    );
    expect(isSameOriginUrl("https://other.zxcz.de/api", "https://code.zxcz.de")).toBe(false);
    expect(isSameOriginUrl("http://code.zxcz.de/api", "https://code.zxcz.de")).toBe(false);
    expect(isSameOriginUrl("https://code.zxcz.de:8443/api", "https://code.zxcz.de")).toBe(false);
    expect(isSameOriginUrl("file:///tmp/photo.png", "https://code.zxcz.de")).toBe(false);

    expect(
      sameOriginGatewayHeaders(
        "https://code.zxcz.de/api/assets/1",
        "https://code.zxcz.de",
        headers,
      ),
    ).toEqual(headers);
    expect(
      sameOriginGatewayHeaders("wss://code.zxcz.de/ws", "https://code.zxcz.de", headers),
    ).toEqual(headers);
    expect(
      sameOriginGatewayHeaders(
        "https://raw.githubusercontent.com/user/repo/main/shot.png",
        "https://code.zxcz.de",
        headers,
      ),
    ).toBeUndefined();
    expect(
      sameOriginGatewayHeaders("https://code.zxcz.de/api", "https://code.zxcz.de", {}),
    ).toBeUndefined();
  });

  it("compares gateway header maps accurately", () => {
    const a = { [CF_ACCESS_CLIENT_ID_HEADER]: "id1", [CF_ACCESS_CLIENT_SECRET_HEADER]: "s1" };
    const b = { [CF_ACCESS_CLIENT_ID_HEADER]: "id1", [CF_ACCESS_CLIENT_SECRET_HEADER]: "s1" };
    const c = { [CF_ACCESS_CLIENT_ID_HEADER]: "id1", [CF_ACCESS_CLIENT_SECRET_HEADER]: "s2" };
    expect(sameGatewayHeaders(undefined, undefined)).toBe(true);
    expect(sameGatewayHeaders(a, b)).toBe(true);
    expect(sameGatewayHeaders(a, c)).toBe(false);
    expect(sameGatewayHeaders(a, undefined)).toBe(false);
  });

  it("masks client IDs without exposing secrets and redacts headers in logs", () => {
    expect(maskCloudflareAccessClientId("1234567890abcdef.access")).toBe("1234...cess");
    expect(maskCloudflareAccessClientId("short")).toBe("••••");
    expect(maskCloudflareAccessClientId("")).toBe("");

    const raw =
      'Request failed with CF-Access-Client-Id: my-client-id.access and "CF-Access-Client-Secret": "super-secret-value"';
    const redacted = redactCloudflareAccessText(raw);
    expect(redacted).not.toContain("my-client-id.access");
    expect(redacted).not.toContain("super-secret-value");

    const error = new Error("HTTP failed: CF-Access-Client-Secret=top-secret-token");
    error.stack = "Error: CF-Access-Client-Id=id.access CF-Access-Client-Secret=top-secret-token";
    const attrs = safeErrorLogAttributes(error);
    expect(JSON.stringify(attrs)).not.toContain("top-secret-token");
    expect(JSON.stringify(attrs)).not.toContain("id.access");
  });

  it("detects Cloudflare Access login/redirect blocks without false positives", () => {
    expect(
      isCloudflareAccessBlockedResponse({
        status: 302,
        location: "https://zxcz.cloudflareaccess.com/cdn-cgi/access/login/code.zxcz.de",
      }),
    ).toBe(true);
    expect(
      isCloudflareAccessBlockedResponse({
        status: 200,
        url: "https://zxcz.cloudflareaccess.com/cdn-cgi/access/login/code.zxcz.de",
        contentType: "text/html; charset=utf-8",
        bodySnippet: "<!doctype html><html><title>Sign in ・ Cloudflare Access</title></html>",
      }),
    ).toBe(true);
    expect(
      isCloudflareAccessBlockedResponse({
        status: 403,
        contentType: "text/html",
        bodySnippet: "<html><body>Access denied by Cloudflare Access</body></html>",
      }),
    ).toBe(true);

    // Normal JSON API responses or non-CF HTML pages must not trigger false positives.
    expect(
      isCloudflareAccessBlockedResponse({
        status: 401,
        contentType: "application/json",
        bodySnippet: '{"_tag":"EnvironmentAuthInvalidError","reason":"invalid_credential"}',
      }),
    ).toBe(false);
    expect(
      isCloudflareAccessBlockedResponse({
        status: 404,
        contentType: "text/html",
        bodySnippet: "<html><body>404 Not Found - nginx</body></html>",
      }),
    ).toBe(false);
  });
});
