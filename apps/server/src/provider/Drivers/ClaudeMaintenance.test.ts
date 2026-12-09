import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  invalidateLatestProviderVersion,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Sink from "effect/Sink";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";

const snapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.1.314",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-31T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const fixture = Effect.fn("ClaudeMaintenance.test.fixture")(function* (
  install: "native" | "xdgNative" | "npm" | "wrapper" = "native",
  platform: NodeJS.Platform = "linux",
  programFiles?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const binaryPath =
    install === "npm"
      ? path.join(directory, "lib/node_modules/@anthropic-ai/claude-code/cli.js")
      : path.join(directory, ".local/bin", platform === "win32" ? "claude.exe" : "claude");
  // Unix native installs link the launcher to a versioned binary; Windows places a real .exe.
  const realBinaryPath =
    install === "native" && platform !== "win32"
      ? path.join(directory, ".local/share/claude/versions/2.1.314")
      : install === "xdgNative"
        ? path.join(directory, "xdg/data/claude/versions/2.1.314")
        : binaryPath;
  yield* fs.makeDirectory(path.dirname(realBinaryPath), { recursive: true });
  yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
  yield* fs.chmod(realBinaryPath, 0o755);
  if (realBinaryPath !== binaryPath) {
    yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
    yield* fs.symlink(realBinaryPath, binaryPath);
  }
  const configDirectory = path.join(directory, "config");
  yield* fs.makeDirectory(configDirectory);
  const settingsPath = path.join(configDirectory, "settings.json");
  const managed = new Map<string, string>();
  const managedDirectory =
    platform === "win32"
      ? `${programFiles ?? "C:/Program Files"}/ClaudeCode`
      : platform === "darwin"
        ? "/Library/Application Support/ClaudeCode"
        : "/etc/claude-code";
  const npmPath = path.join(directory, "bin/npm");
  if (install === "npm") {
    yield* fs.makeDirectory(path.dirname(npmPath), { recursive: true });
    yield* fs.writeFileString(npmPath, "#!/bin/sh\n");
    yield* fs.chmod(npmPath, 0o755);
  }
  const npmProbes: Array<ReadonlyArray<string>> = [];
  let installationReads = 0;
  const testFs = FileSystem.makeNoop({
    ...fs,
    realPath: (file) => {
      if (file === binaryPath) installationReads++;
      return fs.realPath(file);
    },
    readFileString: (file, ...args) =>
      file.replaceAll("\\", "/").startsWith(`${managedDirectory}/`)
        ? managed.has(file.replaceAll("\\", "/"))
          ? Effect.succeed(managed.get(file.replaceAll("\\", "/"))!)
          : fs.readFileString(path.join(directory, "missing"))
        : fs.readFileString(file, ...args),
    readDirectory: (file) =>
      file.replaceAll("\\", "/") === `${managedDirectory}/managed-settings.d`
        ? Effect.succeed(
            [...managed.keys()]
              .filter((key) => key.includes("/managed-settings.d/"))
              .map((key) => path.basename(key)),
          )
        : fs.readDirectory(file),
  });
  return {
    directory,
    fs,
    managed,
    managedDirectory,
    settingsPath,
    npmProbes,
    installationReads: () => installationReads,
    makeResolution: makeClaudeMaintenanceResolution({
      binaryPath,
      env: {
        PATH: install === "npm" ? path.dirname(npmPath) : "",
        CLAUDE_CONFIG_DIR: configDirectory,
        ...(programFiles ? { PROGRAMFILES: programFiles } : {}),
      },
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.command !== npmPath) {
            return Effect.die("version checks may only ask npm");
          }
          npmProbes.push(command.args.map(String));
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(
                Stream.make(JSON.stringify({ "@anthropic-ai/claude-code": { latest: "2.1.316" } })),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, testFs),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, {
        PATH: "",
        CLAUDE_CONFIG_DIR: configDirectory,
        ...(programFiles ? { PROGRAMFILES: programFiles } : {}),
      }),
    ),
  };
});

it.layer(NodeServices.layer)("ClaudeMaintenance", (it) => {
  it.effect.each([
    {
      name: "default native channel",
      settings: undefined,
      channel: "latest",
      body: "2.1.314\n",
      status: 200,
      expected: "2.1.314",
      advisory: "current",
      npm: false,
    },
    {
      name: "explicit latest channel",
      settings: '{"autoUpdatesChannel":"latest"}',
      channel: "latest",
      body: "2.1.314",
      status: 200,
      expected: "2.1.314",
      advisory: "current",
      npm: false,
    },
    {
      name: "stable channel",
      settings: '{"autoUpdatesChannel":"stable"}',
      channel: "stable",
      body: "2.1.308",
      status: 200,
      expected: "2.1.308",
      advisory: "current",
      npm: false,
    },
    {
      name: "new native release",
      settings: undefined,
      channel: "latest",
      body: "2.1.315",
      status: 200,
      expected: "2.1.315",
      advisory: "behind_latest",
      npm: false,
    },
    {
      name: "unavailable feed",
      settings: undefined,
      channel: "latest",
      body: "Unavailable",
      status: 503,
      expected: null,
      advisory: "unknown",
      npm: false,
    },
    {
      name: "malformed feed",
      settings: undefined,
      channel: "latest",
      body: "<html>error</html>",
      status: 200,
      expected: null,
      advisory: "unknown",
      npm: false,
    },
    {
      name: "empty feed",
      settings: undefined,
      channel: "latest",
      body: "  ",
      status: 200,
      expected: null,
      advisory: "unknown",
      npm: false,
    },
    {
      name: "npm install",
      settings: '{"autoUpdatesChannel":"stable"}',
      channel: "latest",
      body: "",
      status: 200,
      expected: "2.1.316",
      advisory: "behind_latest",
      npm: true,
    },
  ])("advertises the installable version for $name", (row) =>
    Effect.gen(function* () {
      const f = yield* fixture(row.npm ? "npm" : "native");
      if (row.settings) yield* f.fs.writeFileString(f.settingsPath, row.settings);
      const requests: string[] = [];
      const client = HttpClient.make((request) => {
        requests.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.includes("claude-code-releases/")
              ? new Response(row.body, { status: row.status })
              : Response.json({ version: "2.1.316" }),
          ),
        );
      });
      const resolve = yield* f.makeResolution.pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const maintenance = yield* resolve();
      const versions = yield* ProviderLatestVersions.make();
      const enrich = enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenance).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, versions),
      );
      expect((yield* enrich).versionAdvisory).toMatchObject({
        status: row.advisory,
        latestVersion: row.expected,
      });
      // npm installs ask `npm outdated`, which applies npm's release-age settings.
      const lookups = row.npm ? f.npmProbes : requests;
      expect(lookups).toHaveLength(1);
      if (row.npm) {
        expect(requests).toEqual([]);
        expect(f.npmProbes[0]?.[0]).toBe("outdated");
      } else {
        expect(requests[0]).toMatch(new RegExp(`claude-code-releases/${row.channel}$`));
      }
      yield* enrich;
      expect(lookups).toHaveLength(1);
    }),
  );

  it.effect.each([
    { name: "Linux", platform: "linux", programFiles: undefined },
    { name: "macOS", platform: "darwin", programFiles: undefined },
    { name: "Windows default path", platform: "win32", programFiles: undefined },
    { name: "Windows custom path", platform: "win32", programFiles: "D:/Programs" },
  ] as const)(
    "separates channel caches and honors $name managed overrides and feed invalidation",
    (row) =>
      Effect.gen(function* () {
        const f = yield* fixture("native", row.platform, row.programFiles);
        const requests: string[] = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(request.url.endsWith("/stable") ? "2.1.308" : "2.1.314"),
            ),
          );
        });
        const versions = yield* ProviderLatestVersions.make();
        const resolve = yield* f.makeResolution.pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        );
        const check = Effect.gen(function* () {
          const capabilities = yield* resolve();
          return yield* enrichProviderSnapshotWithVersionAdvisory(snapshot, capabilities);
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, versions),
        );
        expect((yield* check).versionAdvisory?.latestVersion).toBe("2.1.314");
        yield* f.fs.writeFileString(f.settingsPath, '{"autoUpdatesChannel":"stable"}');
        expect((yield* check).versionAdvisory?.latestVersion).toBe("2.1.308");
        f.managed.set(
          `${f.managedDirectory}/managed-settings.json`,
          '{"autoUpdatesChannel":"latest"}',
        );
        expect((yield* check).versionAdvisory?.latestVersion).toBe("2.1.314");
        f.managed.set(
          `${f.managedDirectory}/managed-settings.d/20-channel.json`,
          '{"autoUpdatesChannel":"stable"}',
        );
        f.managed.set(
          `${f.managedDirectory}/managed-settings.d/10-channel.json`,
          '{"autoUpdatesChannel":"latest"}',
        );
        expect((yield* check).versionAdvisory?.latestVersion).toBe("2.1.308");
        expect(requests).toHaveLength(2);
        const capabilities = yield* resolve();
        yield* invalidateLatestProviderVersion(capabilities).pipe(
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, versions),
        );
        yield* check;
        expect(requests).toHaveLength(3);
      }),
  );

  it.effect.each([
    { name: "a wrapper script", install: "wrapper", lockKey: undefined },
    {
      name: "a native install under XDG_DATA_HOME",
      install: "xdgNative",
      lockKey: "claudeAgent-native",
    },
  ] as const)("resolves the native launcher path for $name", (row) =>
    Effect.gen(function* () {
      const f = yield* fixture(row.install);
      const resolve = yield* f.makeResolution.pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("resolution must not look up a version")),
        ),
      );
      const capabilities = yield* resolve();
      expect(capabilities.update?.lockKey).toBe(row.lockKey);
      if (row.lockKey) {
        const path = yield* Path.Path;
        expect(capabilities.update?.env).toEqual({
          PATH: "",
          CLAUDE_CONFIG_DIR: path.dirname(f.settingsPath),
        });
      }
    }),
  );

  it.effect("automatic refresh rereads the native channel while preserving both caches", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const requests: string[] = [];
      const client = HttpClient.make((request) => {
        requests.push(request.url);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(request.url.endsWith("/stable") ? "2.1.308" : "2.1.315"),
          ),
        );
      });
      const resolveMaintenance = yield* f.makeResolution.pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const versions = yield* ProviderLatestVersions.make();
      const publications = yield* Queue.unbounded<ServerProvider>();
      yield* makeManagedServerProvider({
        resolveMaintenance,
        getSettings: Effect.succeed({ enabled: true }),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () => Effect.succeed(snapshot),
        checkProvider: Effect.succeed(snapshot),
        refreshInterval: "1 minute",
        enrichSnapshot: ({ snapshot, publishSnapshot }) =>
          resolveMaintenance().pipe(
            Effect.flatMap((maintenance) =>
              enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenance),
            ),
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, versions),
            Effect.flatMap((enriched) =>
              publishSnapshot(enriched).pipe(
                Effect.andThen(Queue.offer(publications, enriched)),
                Effect.asVoid,
              ),
            ),
          ),
      }).pipe(
        Effect.provide(
          Layer.mock(ProviderHost.ProviderHost)({
            awaitServerReady: Effect.void,
            paths: {
              cwd: f.directory,
              baseDir: f.directory,
              stateDir: f.directory,
              providerStatusCacheDir: f.directory,
              attachmentsDir: f.directory,
            },
            settings: {
              get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
              withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
              changes: Stream.empty,
              subscribe: Effect.succeed(Stream.empty),
            },
            shouldRunBackgroundWork: () => Effect.succeed(true),
            resolveAttachmentPath: () => null,
          }),
        ),
      );
      expect((yield* Queue.take(publications)).versionAdvisory).toMatchObject({
        latestVersion: "2.1.315",
        status: "behind_latest",
      });
      expect(requests).toHaveLength(1);

      for (const channel of ["stable", "stable", "latest"] as const) {
        yield* f.fs.writeFileString(
          f.settingsPath,
          JSON.stringify({ autoUpdatesChannel: channel }),
        );
        yield* TestClock.adjust("1 minute");
        expect((yield* Queue.take(publications)).versionAdvisory).toMatchObject({
          latestVersion: channel === "stable" ? "2.1.308" : "2.1.315",
          status: channel === "stable" ? "current" : "behind_latest",
        });
        expect(requests).toEqual([
          "https://downloads.claude.ai/claude-code-releases/latest",
          "https://downloads.claude.ai/claude-code-releases/stable",
        ]);
        expect(f.installationReads()).toBe(1);
      }
    }),
  );

  it.effect("bounds stalled feed bodies and skips disabled update checks", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      let requests = 0;
      const client = HttpClient.make((request) => {
        requests++;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(new ReadableStream())),
        );
      });
      const resolve = yield* f.makeResolution.pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const capabilities = yield* resolve();
      const enrich = (enabled: boolean) =>
        enrichProviderSnapshotWithVersionAdvisory(snapshot, capabilities, {
          enableProviderUpdateChecks: enabled,
        }).pipe(
          Effect.provide(ProviderLatestVersions.layer),
          Effect.provideService(HttpClient.HttpClient, client),
        );
      expect((yield* enrich(false)).versionAdvisory?.status).toBe("unknown");
      expect(requests).toBe(0);
      const pending = yield* enrich(true).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("4 seconds");
      expect((yield* Fiber.join(pending)).versionAdvisory?.status).toBe("unknown");
      expect(requests).toBe(1);
    }),
  );

  it.effect(
    "resolves the native update channel from the updater's effective CLAUDE_CONFIG_DIR and HOME fallback",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-channel-env-" });
        const binaryPath = path.join(root, ".local/bin/claude");
        const realBinaryPath = path.join(root, ".local/share/claude/versions/2.1.314");
        yield* fs.makeDirectory(path.dirname(realBinaryPath), { recursive: true });
        yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
        yield* fs.symlink(realBinaryPath, binaryPath);

        const serverConfigDir = path.join(root, "server-config");
        const instanceConfigDir = path.join(root, "instance-config");
        const instanceHome = path.join(root, "instance-home");
        yield* fs.makeDirectory(serverConfigDir, { recursive: true });
        yield* fs.makeDirectory(instanceConfigDir, { recursive: true });
        yield* fs.makeDirectory(path.join(instanceHome, ".claude"), { recursive: true });
        yield* fs.writeFileString(
          path.join(serverConfigDir, "settings.json"),
          JSON.stringify({ autoUpdatesChannel: "latest" }),
        );
        yield* fs.writeFileString(
          path.join(instanceConfigDir, "settings.json"),
          JSON.stringify({ autoUpdatesChannel: "stable" }),
        );
        yield* fs.writeFileString(
          path.join(instanceHome, ".claude/settings.json"),
          JSON.stringify({ autoUpdatesChannel: "stable" }),
        );

        const requests: Array<string> = [];
        const client = HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("2.1.308")));
        });

        // 1. Explicit instance CLAUDE_CONFIG_DIR override must beat server HostProcess.Environment.
        const resolveWithConfigDir = yield* makeClaudeMaintenanceResolution({
          binaryPath,
          env: { PATH: "", CLAUDE_CONFIG_DIR: instanceConfigDir },
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            PATH: "",
            CLAUDE_CONFIG_DIR: serverConfigDir,
          }),
        );
        const capWithConfigDir = yield* resolveWithConfigDir();
        expect(capWithConfigDir.latestVersionCacheKey).toMatch(/claude-code-releases\/stable$/);
        expect(capWithConfigDir.update?.env?.CLAUDE_CONFIG_DIR).toBe(instanceConfigDir);

        // 2. When effective env omits CLAUDE_CONFIG_DIR and sets HOME, resolve from HOME/.claude.
        const resolveWithHome = yield* makeClaudeMaintenanceResolution({
          binaryPath,
          env: { PATH: "", HOME: instanceHome },
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            PATH: "",
            CLAUDE_CONFIG_DIR: serverConfigDir,
          }),
        );
        const capWithHome = yield* resolveWithHome();
        expect(capWithHome.latestVersionCacheKey).toMatch(/claude-code-releases\/stable$/);
        expect(capWithHome.update?.env?.HOME).toBe(instanceHome);

        // 3. On Windows, resolve CLAUDE_CONFIG_DIR case-insensitively.
        const winBinaryPath = path.join(root, ".local/bin/claude.exe");
        yield* fs.writeFileString(winBinaryPath, "#!/bin/sh\n");
        yield* fs.chmod(winBinaryPath, 0o755);
        const resolveWinCaseInsensitive = yield* makeClaudeMaintenanceResolution({
          binaryPath: winBinaryPath,
          env: { PATH: "", claude_config_dir: instanceConfigDir },
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Environment, {
            PATH: "",
            CLAUDE_CONFIG_DIR: serverConfigDir,
          }),
        );
        const capWin = yield* resolveWinCaseInsensitive();
        expect(capWin.latestVersionCacheKey).toMatch(/claude-code-releases\/stable$/);

        // 4. Omitting options.env still strips Claude host session vars and ELECTRON_RUN_AS_NODE.
        const resolveNoEnv = yield* makeClaudeMaintenanceResolution({
          binaryPath,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            PATH: "/usr/bin",
            HOME: instanceHome,
            CLAUDECODE: "1",
            CLAUDE_CODE_MESSAGING_TOKEN: "host-msg-token",
            ELECTRON_RUN_AS_NODE: "1",
          }),
        );
        const capNoEnv = yield* resolveNoEnv();
        expect(capNoEnv.update?.env).toEqual({
          PATH: "/usr/bin",
          HOME: instanceHome,
        });
      }),
  );

  it.effect(
    "scrubs Claude host vars on npm view probes and keeps effective update env authoritative",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-npm-env-" });
        const wrapperPath = path.join(root, ".local/bin/claude");
        const npmBinDir = path.join(root, "npm-bin");
        const npmPath = path.join(npmBinDir, "npm");
        yield* fs.makeDirectory(path.dirname(wrapperPath), { recursive: true });
        yield* fs.writeFileString(wrapperPath, "#!/bin/sh\n");
        yield* fs.chmod(wrapperPath, 0o755);
        yield* fs.makeDirectory(npmBinDir, { recursive: true });
        yield* fs.writeFileString(npmPath, "#!/bin/sh\n");
        yield* fs.chmod(npmPath, 0o755);

        const seenProbeEnvs: Array<Record<string, unknown> | undefined> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            seenProbeEnvs.push(command.options.env);
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make('"2.1.320"')),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        // 1. Manual-only wrapper (update === null): npm view scrubs Claude host session vars and ELECTRON_RUN_AS_NODE.
        const resolveWrapper = yield* makeClaudeMaintenanceResolution({
          binaryPath: wrapperPath,
          env: { PATH: npmBinDir, HOME: root },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected http lookup")),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            PATH: npmBinDir,
            HOME: root,
            CLAUDECODE: "1",
            CLAUDE_CODE_MESSAGING_TOKEN: "host-msg-token",
            ELECTRON_RUN_AS_NODE: "1",
          }),
        );

        const wrapperCaps = yield* resolveWrapper();
        expect(wrapperCaps.lookupLatestVersion).toBeDefined();
        expect(yield* wrapperCaps.lookupLatestVersion!).toBe("2.1.320");
        expect(seenProbeEnvs).toHaveLength(1);
        expect(seenProbeEnvs[0]).toEqual({ PATH: npmBinDir, HOME: root });

        // 2. Updatable npm install: capabilities.update.env stays authoritative without merging host vars back in.
        const npmInstallPath = path.join(root, "lib/node_modules/@anthropic-ai/claude-code/cli.js");
        yield* fs.makeDirectory(path.dirname(npmInstallPath), { recursive: true });
        yield* fs.writeFileString(npmInstallPath, "#!/bin/sh\n");
        yield* fs.chmod(npmInstallPath, 0o755);

        const npmProbeEnvs: Array<Record<string, unknown> | undefined> = [];
        const npmSpawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            npmProbeEnvs.push(command.options.env);
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(
                Stream.make(JSON.stringify({ "@anthropic-ai/claude-code": { latest: "2.1.321" } })),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const resolveNpm = yield* makeClaudeMaintenanceResolution({
          binaryPath: npmInstallPath,
          env: { PATH: npmBinDir, HOME: root },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, npmSpawner),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected http lookup")),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            PATH: npmBinDir,
            HOME: root,
            CLAUDECODE: "1",
            CLAUDE_CODE_MESSAGING_TOKEN: "host-msg-token",
            ELECTRON_RUN_AS_NODE: "1",
            HOST_ONLY_LEAK: "must-not-reappear",
          }),
        );

        const npmCaps = yield* resolveNpm();
        expect(npmCaps.lookupLatestVersion).toBeDefined();
        expect(yield* npmCaps.lookupLatestVersion!).toBe("2.1.321");
        expect(npmProbeEnvs).toEqual([{ PATH: npmBinDir, HOME: root }]);

        // 3. Configured npm view with an explicit update.env does not merge host env back underneath.
        const viewProbeEnvs: Array<Record<string, unknown> | undefined> = [];
        const viewSpawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            viewProbeEnvs.push(command.options.env);
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make('"2.1.322"')),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const nativeNpmViewResolver = makePackageManagedProviderMaintenanceResolver({
          provider: ProviderDriverKind.make("claudeAgent"),
          npmPackageName: "@anthropic-ai/claude-code",
          nativeUpdate: { args: ["update"] },
        });
        const nativeViewCaps = yield* resolveProviderMaintenanceCapabilitiesEffect(
          nativeNpmViewResolver,
          {
            binaryPath: wrapperPath,
            env: { PATH: npmBinDir, HOME: root },
          },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, viewSpawner),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, {
            PATH: npmBinDir,
            HOME: root,
            CLAUDECODE: "1",
            CLAUDE_CODE_MESSAGING_TOKEN: "host-msg-token",
            ELECTRON_RUN_AS_NODE: "1",
            HOST_ONLY_LEAK: "must-not-reappear",
          }),
        );
        expect(nativeViewCaps.lookupLatestVersion).toBeDefined();
        expect(yield* nativeViewCaps.lookupLatestVersion!).toBe("2.1.322");
        expect(viewProbeEnvs).toEqual([{ PATH: npmBinDir, HOME: root }]);
      }),
  );
});
