import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts";
import {
  CLI_RELEASE_CHECKSUMS_FILE,
  CliReleaseIndex,
  cliArchiveFileNameCandidates,
  cliArchivePlatformKey,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  cliReleaseTagUrl,
  newestCliReleaseVersion,
  npmReleaseDatabaseMigration,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient } from "effect/http";

import * as ProcessRunner from "../processRunner.ts";

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/));
const Manifest = Schema.Struct({ version: Version, t3code: Schema.optionalKey(Schema.Unknown) });
// npm prints a bare version string when the release has no `t3code` field.
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Manifest, Schema.Tuple([Manifest]), Version])),
);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.String }) })),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(CliReleaseIndex);
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

function toRelease(spec: string, json: string) {
  const decoded = Option.getOrUndefined(decodeManifest(json));
  const manifest =
    typeof decoded === "string"
      ? { version: decoded }
      : decoded && ("version" in decoded ? decoded : decoded[0]);
  if (!manifest || (spec !== "latest" && spec !== "nightly" && manifest.version !== spec)) {
    return Effect.fail(
      new ServerNpmReleaseError({ reason: "npm returned invalid release metadata." }),
    );
  }
  const databaseMigration = npmReleaseDatabaseMigration(manifest);
  return Effect.succeed({
    version: manifest.version,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
  });
}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  const useNpmRegistry = (yield* HostProcess.Environment).ZXCZ_CODE_NPM_RELEASES === "1";
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const platformKey = cliArchivePlatformKey(platform, arch);
  // Intel macOS ships Electron desktop builds without a SEA CLI archive; track switching still
  // validates that the release published its mac-x64 update manifest.
  const isIntelMacDesktop = platform === "darwin" && arch === "x64";
  const hasHostAssets = (release: (typeof CliReleaseIndex.Type)[number], version: string) => {
    if (platformKey !== undefined) {
      const archives = cliArchiveFileNameCandidates(version, platformKey);
      return (
        Boolean(release.assets?.some(({ name }) => archives.includes(name))) &&
        Boolean(release.assets?.some(({ name }) => name === CLI_RELEASE_CHECKSUMS_FILE))
      );
    }
    if (isIntelMacDesktop) {
      // merge-release-update-manifests merges arm64 + x64 into `<channel>-mac.yml` and deletes
      // the `-mac-x64.yml` input before publishing the release assets.
      const channel = cliReleaseChannelOf(version);
      const manifest = `${channel === "stable" ? "latest" : channel}-mac.yml`;
      return Boolean(release.assets?.some(({ name }) => name === manifest));
    }
    return false;
  };
  const readGitHub = Effect.fn("NpmRelease.readGitHub")(function* (url: string) {
    const failure = new ServerNpmReleaseError({
      reason: "Could not read the zxcz Code GitHub releases.",
    });
    const response = yield* http.get(url, { headers: { Accept: "application/vnd.github+json" } });
    if (response.status === 404) return null;
    if (response.status !== 200) return yield* failure;
    return yield* response.json;
  });
  const lookupGitHub = Effect.fn("NpmRelease.lookupGitHub")(function* (spec: string) {
    if (platformKey === undefined && !isIntelMacDesktop) return null;
    if (spec !== "latest" && spec !== "nightly") {
      const json = yield* readGitHub(cliReleaseTagUrl(spec));
      if (json === null) return null;
      const [release] = yield* decodeReleaseIndex([json]);
      return release?.tag_name === `v${spec}` && !release.draft && hasHostAssets(release, spec)
        ? { version: spec }
        : null;
    }
    for (let page = 1; page <= 10; page++) {
      const json = yield* readGitHub(cliReleaseIndexPageUrl(page));
      if (json === null) return null;
      const releases = yield* decodeReleaseIndex(json);
      const eligible = isIntelMacDesktop
        ? releases.filter((release) => {
            const version = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(release.tag_name)?.[1];
            return version !== undefined && hasHostAssets(release, version);
          })
        : releases;
      const version = newestCliReleaseVersion(
        eligible,
        spec === "latest" ? "stable" : "nightly",
        platformKey,
      );
      if (version !== undefined) return { version };
      if (releases.length < 100) break;
    }
    return null;
  });
  const lookupPublic = Effect.fn("NpmRelease.lookupPublic")(function* (spec: string) {
    const unreachable = new ServerNpmReleaseError({
      reason: "npm is not installed and the public npm registry could not be reached.",
    });
    const json = yield* Effect.gen(function* () {
      const response = yield* http.get(`https://registry.npmjs.org/zxcz-code/${spec}`);
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return Option.some(yield* response.text);
    }).pipe(
      Effect.timeout(Duration.seconds(15)),
      Effect.mapError(() => unreachable),
    );
    return Option.isNone(json) ? null : yield* toRelease(spec, json.value);
  });
  // npm loads the whole package history per lookup, so a burst of specs must not spawn one each.
  const npmPermits = yield* Semaphore.make(2);
  const cache = yield* Cache.makeWith(
    Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      if (!useNpmRegistry) {
        return yield* lookupGitHub(spec).pipe(
          Effect.timeout(Duration.seconds(15)),
          Effect.mapError(
            () =>
              new ServerNpmReleaseError({
                reason: "Could not read the zxcz Code GitHub releases.",
              }),
          ),
        );
      }
      // Without npm there is no configured registry to honor, so use the public one.
      const npmPath = yield* resolveCommandPath("npm");
      if (npmPath === null) return yield* lookupPublic(spec);
      const output = yield* npmPermits
        .withPermits(1)(
          runner.run({
            command: npmPath,
            // Named fields keep the output small; the full package document grows with every release.
            args: ["view", "--global", "--json", `zxcz-code@${spec}`, "version", "t3code"],
            timeout: Duration.seconds(15),
            maxOutputBytes: 256 * 1024,
          }),
        )
        .pipe(
          Effect.tapError((error) =>
            Effect.logInfo("npm release lookup failed", { tag: error._tag }),
          ),
          Effect.mapError(
            () => new ServerNpmReleaseError({ reason: "npm could not complete the lookup." }),
          ),
        );
      if (output.timedOut || output.stdoutTruncated || output.stdoutInvalidUtf8) {
        return yield* new ServerNpmReleaseError({ reason: "npm returned an incomplete response." });
      }
      if (output.code !== 0) {
        const error = Option.getOrUndefined(decodeError(output.stdout));
        if (error?.error.code === "E404") return null;
        yield* Effect.logInfo("npm release lookup failed", {
          exitCode: output.code,
          npmErrorCode: error?.error.code,
        });
        return yield* new ServerNpmReleaseError({ reason: "npm could not read release metadata." });
      }
      return yield* toRelease(spec, output.stdout);
    }),
    {
      capacity: 32,
      // Retry a failed GitHub lookup only when another caller asks; successful null still caches.
      timeToLive: (exit) =>
        !useNpmRegistry && Exit.isFailure(exit) ? Duration.zero : Duration.minutes(1),
    },
  );
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(
  Layer.provide([ProcessRunner.layer, FetchHttpClient.layer]),
);
