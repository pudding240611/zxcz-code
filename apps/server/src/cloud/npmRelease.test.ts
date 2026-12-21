import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as NpmRelease from "./npmRelease.ts";

const version = "0.1.5-nightly.20261030.1";
const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const noPublicRegistry = HttpClient.make(() =>
  Effect.die("a configured npm lookup must not fall back to public npm"),
);
// A fake npm on PATH decides whether npm counts as installed.
const makeService = Effect.fnUntraced(function* (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  publicRegistry: HttpClient.HttpClient = noPublicRegistry,
  npmInstalled = true,
  useNpmRegistry = true,
  host: { readonly platform?: NodeJS.Platform; readonly arch?: NodeJS.Architecture } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const npmBin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-npm-release-" });
  for (const name of ["npm", "npm.cmd"]) {
    yield* fs.writeFileString(path.join(npmBin, name), "", { mode: 0o755 });
  }
  return yield* NpmRelease.make().pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, { run }),
    Effect.provideService(HttpClient.HttpClient, publicRegistry),
    Effect.provideService(HostProcess.Platform, host.platform ?? "linux"),
    Effect.provideService(HostProcess.Architecture, host.arch ?? "arm64"),
    Effect.provideService(HostProcess.Environment, {
      PATH: npmInstalled ? npmBin : "",
      ...(useNpmRegistry ? { ZXCZ_CODE_NPM_RELEASES: "1" } : {}),
      PATHEXT: ".CMD",
    }),
  );
}, Effect.provide(NodeServices.layer));

it.effect.each([
  {
    spec: version,
    stdout: JSON.stringify({ version, t3code: { databaseMigration: 42 } }),
    migration: 42,
  },
  {
    spec: "nightly",
    stdout: JSON.stringify([{ version, t3code: { databaseMigration: 42 } }]),
    migration: 42,
  },
  { spec: "latest", stdout: JSON.stringify(version), migration: undefined },
])("reads $spec through npm and retains migration compatibility metadata", (fixture) =>
  Effect.gen(function* () {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    const service = yield* makeService((input) => {
      calls.push(input);
      return Effect.succeed(output(fixture.stdout));
    });
    const expected = {
      version,
      ...(fixture.migration === undefined ? {} : { databaseMigration: fixture.migration }),
    };
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: expect.stringMatching(/[/\\]npm(?:\.cmd)?$/i),
      args: ["view", "--global", "--json", `zxcz-code@${fixture.spec}`, "version", "t3code"],
      maxOutputBytes: 256 * 1024,
    });
    yield* TestClock.adjust("1 minute");
    expect(yield* service.get({ spec: fixture.spec })).toEqual(expected);
    expect(calls).toHaveLength(2);
  }),
);

it.effect("treats a registry 404 as unpublished without trying another registry", () =>
  Effect.gen(function* () {
    const service = yield* makeService(() =>
      Effect.succeed(output('{"error":{"code":"E404"}}', 1)),
    );
    expect(yield* service.get({ spec: version })).toBeNull();
  }),
);

const spawnFailure = () =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: "npm",
      argumentCount: 6,
      cause: new Error("EACCES"),
    }),
  );

it.effect.each([
  output("not json"),
  output('{"error":{"code":"E401","detail":"sensitive"}}', 1),
  output('{"version":"9.9.9"}'),
  output("[]"),
  output("", 9009),
  { ...output(JSON.stringify({ version })), stdoutTruncated: true },
  { ...output(JSON.stringify({ version })), timedOut: true },
  "spawn failure",
] as const)("reports an unavailable lookup rather than an unpublished release: %j", (result) =>
  Effect.gen(function* () {
    const service = yield* makeService(() =>
      result === "spawn failure" ? spawnFailure() : Effect.succeed(result),
    );
    const found = yield* service.get({ spec: version }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    if (Result.isFailure(found)) {
      expect(found.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(found.failure.message).not.toContain("sensitive");
    }
  }),
);

it.effect("falls back to public npm only when npm is not installed", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const service = yield* makeService(
      () => Effect.die("npm is not installed"),
      HttpClient.make((request) => {
        urls.push(request.url);
        const response = request.url.endsWith("/nightly")
          ? new Response(JSON.stringify({ version, t3code: { databaseMigration: 42 } }))
          : request.url.endsWith("/latest")
            ? new Response(new ReadableStream())
            : new Response("{}", { status: 404 });
        return Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
      false,
    );
    expect(yield* service.get({ spec: "nightly" })).toEqual({ version, databaseMigration: 42 });
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
    const stalled = yield* service.get({ spec: "latest" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(Result.isFailure(yield* Fiber.join(stalled))).toBe(true);
    expect(urls).toEqual([
      "https://registry.npmjs.org/zxcz-code/nightly",
      "https://registry.npmjs.org/zxcz-code/9.9.9",
      "https://registry.npmjs.org/zxcz-code/latest",
    ]);
  }),
);

it.effect("runs at most two npm lookups at once", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<void>();
    const release = yield* Deferred.make<void>();
    let running = 0;
    let peak = 0;
    const service = yield* makeService(() =>
      Effect.gen(function* () {
        peak = Math.max(peak, ++running);
        yield* Queue.offer(started, undefined);
        yield* Deferred.await(release);
        running--;
        return output('{"error":{"code":"E404"}}', 1);
      }),
    );
    const lookups = yield* Effect.forEach(
      ["1.0.0", "1.0.1", "1.0.2"],
      (spec) => service.get({ spec }),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    yield* Queue.take(started);
    yield* Queue.take(started);
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(lookups)).toEqual([null, null, null]);
    expect(peak).toBe(2);
  }),
);

it.effect.each(["--registry=https://example.com", "../other", "other-package@latest", "*", ""])(
  "rejects invalid release specs before spawning npm: %s",
  (spec) =>
    Effect.gen(function* () {
      const service = yield* makeService(() => Effect.die("invalid specs must not spawn npm"));
      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
    }),
);

const releaseAssets = (relVersion: string, platformKey = "linux-arm64") => [
  { name: `t3-${relVersion}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}` },
  { name: "SHA256SUMS" },
];

it.effect("reads the fork's releases by default without invoking any npm registry", () =>
  Effect.gen(function* () {
    const urls: string[] = [];
    const releases = [
      { tag_name: "v1.0.2", assets: releaseAssets("1.0.2") },
      { tag_name: "v2.0.0", draft: true, assets: releaseAssets("2.0.0") },
      { tag_name: `v${version}`, assets: releaseAssets(version) },
    ];
    const service = yield* makeService(
      () => Effect.die("unexpected npm lookup"),
      HttpClient.make((request) => {
        urls.push(request.url);
        const response = request.url.includes("/releases?")
          ? Response.json(releases)
          : request.url.endsWith("/v1.0.2")
            ? Response.json(releases[0])
            : new Response(null, { status: 404 });
        return Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
      true,
      false,
    );
    expect(yield* service.get({ spec: "latest" })).toEqual({ version: "1.0.2" });
    expect(yield* service.get({ spec: "nightly" })).toEqual({ version });
    expect(yield* service.get({ spec: "1.0.2" })).toEqual({ version: "1.0.2" });
    expect(yield* service.get({ spec: "3.0.0" })).toBeNull();
    expect(
      urls.every((url) =>
        url.startsWith("https://api.github.com/repos/pudding240611/zxcz-code/releases"),
      ),
    ).toBe(true);
  }),
);

it.effect(
  "retries a failed GitHub lookup on the next check without evicting unpublished results",
  () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      let releaseAvailable = false;
      const service = yield* makeService(
        () => Effect.die("GitHub release checks must not spawn npm"),
        HttpClient.make((request) => {
          urls.push(request.url);
          const response = request.url.endsWith("/tags/v3.0.0")
            ? new Response(null, { status: 404 })
            : releaseAvailable
              ? Response.json([{ tag_name: "v1.0.2", assets: releaseAssets("1.0.2") }])
              : new Response(null, { status: 503 });
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        }),
        true,
        false,
      );

      const failure = yield* service.get({ spec: "latest" }).pipe(Effect.result);
      expect(Result.isFailure(failure)).toBe(true);
      expect(urls).toHaveLength(1);
      releaseAvailable = true;

      expect(yield* service.get({ spec: "latest" })).toEqual({ version: "1.0.2" });
      expect(yield* service.get({ spec: "latest" })).toEqual({ version: "1.0.2" });
      expect(yield* service.get({ spec: "3.0.0" })).toBeNull();
      expect(yield* service.get({ spec: "3.0.0" })).toBeNull();
      expect(urls).toEqual([
        "https://api.github.com/repos/pudding240611/zxcz-code/releases?per_page=100&page=1",
        "https://api.github.com/repos/pudding240611/zxcz-code/releases?per_page=100&page=1",
        "https://api.github.com/repos/pudding240611/zxcz-code/releases/tags/v3.0.0",
      ]);
    }),
);

it.effect("requires the host archive and SHA256SUMS for GitHub track and exact-tag lookups", () =>
  Effect.gen(function* () {
    const releasesByTag = new Map([
      [
        "v1.0.5",
        {
          tag_name: "v1.0.5",
          assets: releaseAssets("1.0.5", "linux-x64"),
        },
      ],
      [
        "v1.0.4",
        {
          tag_name: "v1.0.4",
          assets: [{ name: "t3-1.0.4-linux-arm64.tar.gz" }],
        },
      ],
      [
        "v1.0.3",
        {
          tag_name: "v1.0.3",
          assets: releaseAssets("1.0.3", "linux-arm64"),
        },
      ],
      [
        "v1.0.5-nightly.20261208.2",
        {
          tag_name: "v1.0.5-nightly.20261208.2",
          assets: releaseAssets("1.0.5-nightly.20261208.2", "darwin-arm64"),
        },
      ],
      [
        "v1.0.5-nightly.20261208.1",
        {
          tag_name: "v1.0.5-nightly.20261208.1",
          assets: releaseAssets("1.0.5-nightly.20261208.1", "linux-arm64"),
        },
      ],
    ]);
    const service = yield* makeService(
      () => Effect.die("unexpected npm lookup"),
      HttpClient.make((request) => {
        if (request.url.includes("/releases?")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json([...releasesByTag.values()])),
          );
        }
        const tag = request.url.split("/tags/")[1];
        const found = tag ? releasesByTag.get(decodeURIComponent(tag)) : undefined;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            found ? Response.json(found) : new Response(null, { status: 404 }),
          ),
        );
      }),
      true,
      false,
      { platform: "linux", arch: "arm64" },
    );

    expect(yield* service.get({ spec: "latest" })).toEqual({ version: "1.0.3" });
    expect(yield* service.get({ spec: "nightly" })).toEqual({
      version: "1.0.5-nightly.20261208.1",
    });
    expect(yield* service.get({ spec: "1.0.5" })).toBeNull();
    expect(yield* service.get({ spec: "1.0.4" })).toBeNull();
    expect(yield* service.get({ spec: "1.0.3" })).toEqual({ version: "1.0.3" });

    // Intel macOS ships Electron desktop builds (no CLI archive) and validates merged `<channel>-mac.yml` manifests.
    const intelMacReleases = [
      { tag_name: "v1.0.6", assets: [{ name: "latest-mac-x64.yml" }] },
      { tag_name: "v1.0.5", assets: [{ name: "latest-mac.yml" }] },
      { tag_name: "v1.0.5-nightly.20261208.3", assets: [{ name: "nightly-mac.yml" }] },
    ];
    const intelMacService = yield* makeService(
      () => Effect.die("unexpected npm lookup"),
      HttpClient.make((request) => {
        if (request.url.includes("/releases?")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json(intelMacReleases)),
          );
        }
        const tag = request.url.split("/tags/")[1];
        const found = intelMacReleases.find((r) => r.tag_name === decodeURIComponent(tag ?? ""));
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            found ? Response.json(found) : new Response(null, { status: 404 }),
          ),
        );
      }),
      true,
      false,
      { platform: "darwin", arch: "x64" },
    );
    expect(yield* intelMacService.get({ spec: "latest" })).toEqual({ version: "1.0.5" });
    expect(yield* intelMacService.get({ spec: "nightly" })).toEqual({
      version: "1.0.5-nightly.20261208.3",
    });
    expect(yield* intelMacService.get({ spec: "1.0.6" })).toBeNull();
    expect(yield* intelMacService.get({ spec: "1.0.5" })).toEqual({ version: "1.0.5" });

    // Hosts with neither a published CLI archive nor an Intel macOS desktop feed fail closed.
    const unsupportedHostService = yield* makeService(
      () => Effect.die("unexpected npm lookup"),
      HttpClient.make(() => Effect.die("unsupported host must not query GitHub releases")),
      true,
      false,
      { platform: "freebsd", arch: "x64" },
    );
    expect(yield* unsupportedHostService.get({ spec: "latest" })).toBeNull();
    expect(yield* unsupportedHostService.get({ spec: "nightly" })).toBeNull();
    expect(yield* unsupportedHostService.get({ spec: "1.0.3" })).toBeNull();
  }),
);
