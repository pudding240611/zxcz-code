import { describe, expect, it } from "@effect/vitest";

import { hostBadgeForOrigin, localInlineImageUrl, toolActivityFaviconUrl } from "./favicon.ts";

describe("hostBadgeForOrigin", () => {
  it("derives a deterministic local letter and tone for public hostnames without ports or queries", () => {
    const first = hostBadgeForOrigin("https://github.com:8443/pingdotgg/t3code?private=query");
    const second = hostBadgeForOrigin("https://www.github.com/other");
    expect(first).not.toBeNull();
    expect(first).toEqual(second);
    expect(first?.letter).toBe("G");
    expect(first?.hostname).toBe("github.com");
    expect(first?.tone).toBeGreaterThanOrEqual(0);
    expect(first?.tone).toBeLessThan(8);
  });

  // regression: #5838 no badge or favicon request for missing, private, or non-http origins
  it.each([
    null,
    "invalid URL",
    "file:///tmp/private",
    "http://localhost:3000",
    "http://192.168.1.10:8080",
    "http://home.arpa",
  ])("rejects an invalid, private, or unsupported origin %s", (origin) => {
    expect(hostBadgeForOrigin(origin)).toBeNull();
  });
});

describe("localInlineImageUrl", () => {
  it("accepts only inline data:image/ URLs and rejects remote URLs", () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    expect(localInlineImageUrl(dataUrl)).toBe(dataUrl);
    expect(localInlineImageUrl("https://www.google.com/s2/favicons?domain=example.com")).toBeNull();
    expect(localInlineImageUrl("https://example.com/favicon.ico")).toBeNull();
    expect(localInlineImageUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(localInlineImageUrl("chrome-extension://example/_favicon/")).toBeNull();
  });
});

describe("toolActivityFaviconUrl", () => {
  it("never builds remote favicon URLs for websites", () => {
    expect(
      toolActivityFaviconUrl({ pageUrl: "https://example.com/docs/page?q=1" }, "light"),
    ).toBeNull();
    expect(toolActivityFaviconUrl({ pageUrl: "https://github.com/org/repo" }, "dark")).toBeNull();
    expect(toolActivityFaviconUrl({ pageUrl: "http://localhost:5173/app" }, "light")).toBeNull();
  });

  it("allows inline data:image/ favicons while rejecting remote and extension URLs", () => {
    const lightData = "data:image/png;base64,AAAA";
    const darkData = "data:image/png;base64,BBBB";
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: lightData, faviconUrlDark: darkData },
        "dark",
      ),
    ).toBe(darkData);
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: lightData },
        "dark",
      ),
    ).toBe(lightData);
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: "https://example.com/icon.png" },
        "light",
      ),
    ).toBeNull();
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: "chrome-extension://example/_favicon/" },
        "light",
      ),
    ).toBeNull();
  });
});
