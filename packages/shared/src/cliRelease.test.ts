import { describe, expect, it, vi } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  cliArchivePlatformForEnvironment,
  cliArchiveTarCommand,
  cliReleaseBaseUrlConfig,
  cliReleaseChannelOf,
  fetchCliReleaseVersion,
  newestCliReleaseVersion,
  parseChecksums,
  readCliReleaseBaseUrl,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "nas-dev-10" },
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.4-fork.5" },
      { tag_name: "v1.2.4-fork.10" },
      { tag_name: "v1.2.4-fork.11", draft: true },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(cliReleaseChannelOf("1.2.4-fork.10")).toBe("stable");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.4-fork.10");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });

  it("maps the remote environment to the CLI archive platform", () => {
    expect(cliArchivePlatformForEnvironment({ os: "linux", arch: "x64" })).toBe("linux-x64");
    expect(cliArchivePlatformForEnvironment({ os: "windows", arch: "arm64" })).toBe("win32-arm64");
    expect(cliArchivePlatformForEnvironment({ os: "darwin", arch: "x64" })).toBeUndefined();
  });

  it("requires both platform assets for a platform-specific lookup", async () => {
    const assets = (...names: string[]) => names.map((name) => ({ name }));
    const releases = [
      { tag_name: "v1.2.7", assets: [] },
      { tag_name: "v1.2.6", assets: assets("SHA256SUMS", "t3-1.2.6-linux-x64.tar.gz") },
      { tag_name: "v1.2.5", assets: assets("t3-1.2.5-win32-arm64.zip") },
      { tag_name: "v1.2.4", assets: assets("SHA256SUMS", "t3-1.2.4-win32-arm64.zip") },
      { tag_name: "v1.2.3" },
    ];
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.7");
    expect(newestCliReleaseVersion(releases, "stable", "linux-x64")).toBe("1.2.6");
    expect(newestCliReleaseVersion(releases, "stable", "win32-arm64")).toBe("1.2.4");
    expect(newestCliReleaseVersion(releases, "stable", "darwin-arm64")).toBeUndefined();
    const fetchIndex = vi.fn(async () => Response.json(releases));
    expect(
      await fetchCliReleaseVersion(
        "stable",
        new AbortController().signal,
        fetchIndex,
        "win32-arm64",
      ),
    ).toBe("1.2.4");
  });

  it("discovers zxcz release archives ahead of legacy t3 archives", () => {
    const assets = (...names: string[]) => names.map((name) => ({ name }));
    const releases = [
      {
        tag_name: "v0.1.14-fork.34",
        assets: assets("SHA256SUMS", "zxcz-0.1.14-fork.34-linux-arm64.tar.gz"),
      },
      {
        tag_name: "v0.1.14-fork.33",
        assets: assets("SHA256SUMS", "t3-0.1.14-fork.33-linux-arm64.tar.gz"),
      },
    ];
    expect(newestCliReleaseVersion(releases, "stable", "linux-arm64")).toBe("0.1.14-fork.34");
  });

  it.effect(
    "reads ZXCZ_RELEASE_BASE_URL ahead of T3CODE_RELEASE_BASE_URL and falls back when blank",
    () =>
      Effect.gen(function* () {
        const parseConfig = (env: Readonly<Record<string, string>>) =>
          cliReleaseBaseUrlConfig.pipe(
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          );

        expect(readCliReleaseBaseUrl({})).toBeUndefined();
        expect(yield* parseConfig({})).toEqual(Option.none());

        expect(
          readCliReleaseBaseUrl({ T3CODE_RELEASE_BASE_URL: " https://legacy.example/releases " }),
        ).toBe("https://legacy.example/releases");
        expect(
          yield* parseConfig({ T3CODE_RELEASE_BASE_URL: " https://legacy.example/releases " }),
        ).toEqual(Option.some("https://legacy.example/releases"));

        expect(
          readCliReleaseBaseUrl({
            ZXCZ_RELEASE_BASE_URL: "https://zxcz.example/releases",
            T3CODE_RELEASE_BASE_URL: "https://legacy.example/releases",
          }),
        ).toBe("https://zxcz.example/releases");
        expect(
          yield* parseConfig({
            ZXCZ_RELEASE_BASE_URL: "https://zxcz.example/releases",
            T3CODE_RELEASE_BASE_URL: "https://legacy.example/releases",
          }),
        ).toEqual(Option.some("https://zxcz.example/releases"));

        expect(
          readCliReleaseBaseUrl({
            ZXCZ_RELEASE_BASE_URL: "   ",
            T3CODE_RELEASE_BASE_URL: "https://legacy.example/releases",
          }),
        ).toBe("https://legacy.example/releases");
        expect(
          yield* parseConfig({
            ZXCZ_RELEASE_BASE_URL: "   ",
            T3CODE_RELEASE_BASE_URL: "https://legacy.example/releases",
          }),
        ).toEqual(Option.some("https://legacy.example/releases"));
      }),
  );
});
