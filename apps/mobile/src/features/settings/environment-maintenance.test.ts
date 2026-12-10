import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { canMaintainEnvironment, findEnvironmentUpdate } from "./environment-maintenance";

afterEach(() => vi.unstubAllGlobals());

describe("environment maintenance access", () => {
  it("requires a connected authenticated session with operate permission", () => {
    const session = {
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "session",
      },
      scopes: [AuthOrchestrationOperateScope],
    };
    expect(canMaintainEnvironment(session, true)).toBe(true);
    expect(canMaintainEnvironment(session, false)).toBe(false);
    expect(canMaintainEnvironment({ ...session, authenticated: false }, true)).toBe(false);
    expect(canMaintainEnvironment({ ...session, scopes: [] }, true)).toBe(false);
    const { scopes: _, ...legacy } = session;
    expect(canMaintainEnvironment(legacy, true)).toBe(false);
    expect(canMaintainEnvironment(null, true)).toBe(false);
  });

  it.each([
    { permissions: ["environment:maintain"], expected: true },
    { permissions: ["providers:manage"], expected: false },
    { permissions: [], expected: false },
  ] as const)(
    "honors exact permissions over legacy scopes: $permissions",
    ({ permissions, expected }) => {
      expect(
        canMaintainEnvironment(
          {
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: [],
              sessionMethods: [],
              sessionCookieName: "session",
              serverUpdateScope: "environment:maintain",
            },
            scopes: ["orchestration:operate"],
            permissions,
          },
          true,
        ),
      ).toBe(expected);
    },
  );
});

describe("environment release checks", () => {
  const signal = new AbortController().signal;
  const latestUrl = "https://github.com/pudding240611/zxcz-code/releases/latest";
  const latest = (tag: string) =>
    Object.defineProperty(new Response(null), "url", {
      value: `https://github.com/pudding240611/zxcz-code/releases/tag/${tag}`,
    });
  const feed = (...tags: ReadonlyArray<string>) =>
    new Response(
      `<feed><id>tag:github.com,2008:https://github.com/pudding240611/zxcz-code/releases</id>${tags
        .map((tag) => `<entry><id>tag:github.com,2008:Repository/1/${tag}</id></entry>`)
        .join("")}</feed>`,
    );

  it.each([true, false])(
    "finds a Stable fork update with GitHub prerelease=%s",
    async (prerelease) => {
      const fetchRelease = vi.fn(async (url: string) => {
        if (url === latestUrl) return new Response(null, { status: 404 });
        expect(url).toBe(
          "https://api.github.com/repos/pudding240611/zxcz-code/releases?per_page=100&page=1",
        );
        return Response.json([
          { tag_name: "v0.1.14-fork.1", prerelease, draft: true },
          { tag_name: "v0.1.13-fork.6", prerelease },
        ]);
      });
      vi.stubGlobal("fetch", fetchRelease);
      expect(await findEnvironmentUpdate("0.1.13-fork.5", signal)).toBe("0.1.13-fork.6");
      expect(await findEnvironmentUpdate("0.1.13-fork.gaa51d34f", signal)).toBeNull();
      fetchRelease
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(Response.json([{ tag_name: "v0.1.14-fork.1", prerelease }]));
      expect(await findEnvironmentUpdate("0.1.13-fork.gaa51d34f", signal)).toBe("0.1.14-fork.1");
    },
  );

  it("uses the matching Stable tag from the public latest URL without an API call", async () => {
    const fetchRelease = vi.fn(async () => latest("v1.2.4-fork.1"));
    vi.stubGlobal("fetch", fetchRelease);
    expect(await findEnvironmentUpdate("1.2.3-fork.5", signal)).toBe("1.2.4-fork.1");
    expect(fetchRelease).toHaveBeenCalledExactlyOnceWith(latestUrl, { signal });
  });

  it.each(["0.1.14", "0.1.15"])("finds clean Stable %s for a Linux fork host", async (version) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json([
          {
            tag_name: `v${version}`,
            assets: [{ name: "SHA256SUMS" }, { name: `t3-${version}-linux-x64.tar.gz` }],
          },
        ]),
      ),
    );
    expect(await findEnvironmentUpdate("0.1.14-fork.2", signal, { os: "linux", arch: "x64" })).toBe(
      version,
    );
  });

  it("skips a macOS-only Stable release for a Linux host", async () => {
    const fetchRelease = vi.fn(async () =>
      Response.json([
        {
          tag_name: "v0.1.14-fork.2",
          assets: [{ name: "SHA256SUMS" }, { name: "t3-0.1.14-fork.2-darwin-arm64.tar.gz" }],
        },
        {
          tag_name: "v0.1.14-fork.1",
          assets: [{ name: "SHA256SUMS" }, { name: "t3-0.1.14-fork.1-linux-x64.tar.gz" }],
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchRelease);
    expect(
      await findEnvironmentUpdate("0.1.14-fork.1", signal, { os: "linux", arch: "x64" }),
    ).toBeNull();
    expect(
      await findEnvironmentUpdate("0.1.14-fork.1", signal, { os: "darwin", arch: "arm64" }),
    ).toBe("0.1.14-fork.2");
    expect(fetchRelease).toHaveBeenCalledWith(
      expect.stringContaining("api.github.com"),
      expect.anything(),
    );
  });

  it("does not offer native archives for an unsupported platform", async () => {
    const fetchRelease = vi.fn();
    vi.stubGlobal("fetch", fetchRelease);
    expect(
      await findEnvironmentUpdate("0.1.14-fork.2", signal, { os: "darwin", arch: "x64" }),
    ).toBeNull();
    expect(fetchRelease).not.toHaveBeenCalled();
  });

  it.each(["desktop-only", "v1.2.5-nightly.20261126.1", "v1.2.2", "v1.2.3-fork.5"])(
    "falls back to the API when the latest tag is %s",
    async (tag) => {
      const fetchRelease = vi.fn(async (url: string) =>
        url === latestUrl
          ? latest(tag)
          : Response.json([{ tag_name: "v1.2.4-fork.1", prerelease: true }]),
      );
      vi.stubGlobal("fetch", fetchRelease);
      expect(await findEnvironmentUpdate("1.2.3-fork.5", signal)).toBe("1.2.4-fork.1");
      expect(fetchRelease).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps nightly and preview hosts on their channel without using the anonymous API quota", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "https://github.com/pudding240611/zxcz-code/releases.atom"
          ? feed(
              "desktop-preview",
              "v1.0.0-preview.20260924.3",
              "v1.0.0-nightly.20260924.2",
              "v1.0.0",
              "v1.0.0-nightly.20260923.1",
            )
          : new Response(null, { status: 403 }),
      ),
    );
    expect(await findEnvironmentUpdate("1.0.0-nightly.20260923.1", signal)).toBe(
      "1.0.0-nightly.20260924.2",
    );
    expect(await findEnvironmentUpdate("1.0.0-nightly.20260924.2", signal)).toBeNull();
    expect(await findEnvironmentUpdate("1.0.0-preview.20260923.1", signal)).toBe(
      "1.0.0-preview.20260924.3",
    );
    expect(await findEnvironmentUpdate("1.0.0-preview.20260925.1", signal)).toBeNull();
  });

  it("finds a published preview beyond the ten-entry feed and first API page", async () => {
    const nightlies = Array.from({ length: 10 }, (_, i) => `v1.0.0-nightly.20260930.${i}`);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "https://github.com/pudding240611/zxcz-code/releases.atom")
          return feed(...nightlies);
        if (
          url ===
          "https://api.github.com/repos/pudding240611/zxcz-code/releases?per_page=100&page=1"
        ) {
          return Response.json(Array.from({ length: 100 }, () => ({ tag_name: "v2.0.0" })));
        }
        if (
          url ===
          "https://api.github.com/repos/pudding240611/zxcz-code/releases?per_page=100&page=2"
        ) {
          return Response.json([
            { tag_name: "v1.0.0-preview.20260925.1", draft: true },
            { tag_name: "v1.0.0-preview.20260924.3" },
          ]);
        }
        throw new Error(`Unexpected release request: ${url}`);
      }),
    );
    expect(await findEnvironmentUpdate("1.0.0-preview.20260923.1", signal)).toBe(
      "1.0.0-preview.20260924.3",
    );
  });

  it("reports failed checks instead of claiming the server is current", async () => {
    for (const status of [403, 429]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
      await expect(findEnvironmentUpdate("1.0.0", signal)).rejects.toThrow(String(status));
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith(".atom") ? feed("v1.0.0") : Response.json([{ tag_name: "v1.0.0" }]),
      ),
    );
    await expect(findEnvironmentUpdate("1.0.0-nightly.20260923.1", signal)).rejects.toThrow(
      "No nightly release",
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "invalid" })));
    await expect(findEnvironmentUpdate("1.0.0", signal)).rejects.toThrow();
  });
});
