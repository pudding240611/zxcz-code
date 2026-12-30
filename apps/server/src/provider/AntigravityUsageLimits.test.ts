import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { AntigravityInstallationError } from "./AntigravityInstallation.ts";
import {
  makeAntigravityUsageLimits,
  sweepAntigravityUsageProfiles,
} from "./AntigravityUsageLimits.ts";

const USAGE_OUTPUT = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.4328,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

const output = (text: string) => Stream.succeed(new TextEncoder().encode(text));

const makeFixture = Effect.fn("AntigravityUsageLimitsTest.makeFixture")(function* (
  options: {
    readonly version?: string | null;
    readonly signedIn?: boolean;
    readonly missing?: boolean;
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
    readonly blocked?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-fixture-" });
  const profileDirectory = path.join(directory, "profile");
  const usageDirectory = path.join(directory, "usage");
  const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
  if (options.signedIn !== false) {
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(tokenPath, "fixture-account-one");
  }
  const started = yield* Queue.unbounded<{
    readonly cwd: string;
    readonly copiedCredential: string;
  }>();
  const stopped = yield* Deferred.make<void>();
  const launches = yield* Ref.make(0);
  const waitForExit = yield* Deferred.make<void>();
  const allowed = yield* Ref.make(true);
  const executablePath = path.join(directory, "agy");
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand" || command.options.cwd === undefined) {
        return yield* Effect.die("Expected a scoped agy fixture process.");
      }
      const cwd = command.options.cwd;
      yield* Ref.update(launches, (count) => count + 1);
      expect(command.command).toBe(executablePath);
      expect(command.args).toEqual(["usage", "--json"]);
      expect(command.options).toMatchObject({ extendEnv: false, shell: false });
      expect(command.options.env).toMatchObject({
        HOME: cwd,
        USERPROFILE: cwd,
        TMPDIR: path.join(cwd, "tmp"),
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      });
      expect(command.options.env?.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
      expect(command.options.env?.Gemini_home).toBeUndefined();
      const copiedCredential = yield* fs.readFileString(
        path.join(cwd, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined).pipe(Effect.asVoid));
      yield* Queue.offer(started, { cwd, copiedCredential });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: (options.blocked ? Deferred.await(waitForExit) : Effect.void).pipe(
          Effect.as(
            ChildProcessSpawner.ExitCode(
              options.exitCode ?? (options.stderr === undefined ? 0 : 1),
            ),
          ),
        ),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: output(options.stdout ?? USAGE_OUTPUT),
        stderr: options.stderr === undefined ? Stream.empty : output(options.stderr),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  return {
    started,
    stopped,
    launches,
    allowed,
    waitForExit,
    tokenPath,
    create: makeAntigravityUsageLimits({
      profileDirectory,
      usageDirectory,
      authMethod: "oauth-personal",
      environment: {
        HOME: path.join(directory, "global"),
        Gemini_home: path.join(directory, "other-profile"),
        GOOGLE_APPLICATION_CREDENTIALS: "unrelated-fixture",
      },
      quotaAllowed: Ref.get(allowed),
      executable: options.missing
        ? Effect.fail(
            new AntigravityInstallationError({ operation: "resolve", detail: "private fixture" }),
          )
        : Effect.succeed({
            executablePath,
            version: options.version === undefined ? "1.5.22" : options.version,
          }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  };
});

it.layer(NodeServices.layer)("Antigravity official usage limits", (it) => {
  it.effect("uses a private home and publishes official vendor buckets with check time", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* makeFixture();
      const usage = yield* fixture.create;
      yield* usage.refresh(false);
      const result = yield* usage.get;
      expect(result?.quotaDiagnostics?.lastSuccessAt).toBe(result?.usageLimits?.checkedAt);
      expect(result?.usageLimits?.windows).toEqual([
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude and GPT models · 5-hour",
          usedPercent: 0,
          windowDurationMins: 300,
        },
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini Models · 5-hour",
          usedPercent: 100,
          resetsAt: "2026-12-02T20:37:12.000Z",
          windowDurationMins: 300,
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini Models · Weekly",
          usedPercent: expect.closeTo(56.72, 2),
          resetsAt: "2026-12-08T06:54:52.000Z",
          windowDurationMins: 10080,
        },
      ]);
      const { cwd, copiedCredential } = yield* Queue.take(fixture.started);
      expect(copiedCredential).toBe("fixture-account-one");
      expect(yield* fs.exists(cwd)).toBe(false);

      yield* usage.refresh(true);
      expect(yield* Ref.get(fixture.launches)).toBe(1);
      yield* TestClock.adjust("5 minutes");
      yield* usage.refresh(false);
      expect(yield* Ref.get(fixture.launches)).toBe(2);
    }),
  );

  it.effect.each([
    { fixture: { version: "1.5.21" }, reason: "unsupported", message: /1\.5\.22/, launched: false },
    {
      fixture: { version: null, stderr: 'Unexpected argument "usage". private fixture' },
      reason: "unsupported",
      message: /1\.5\.22/,
      launched: true,
    },
    { fixture: { signedIn: false }, reason: "unsupported", message: /Sign in/, launched: false },
    {
      fixture: { missing: true },
      reason: "unsupported",
      message: /Install the Antigravity CLI/,
      launched: false,
    },
    {
      fixture: { stderr: "Please sign in to view usage. private fixture" },
      reason: "unsupported",
      message: /Sign in/,
      launched: true,
    },
    {
      fixture: { stderr: "OAuth error: invalid_grant refresh token revoked private fixture" },
      reason: "probeFailed",
      message: /authentication expired or was revoked/,
      launched: true,
    },
    {
      fixture: { stderr: "HTTP 401 Unauthorized private fixture" },
      reason: "probeFailed",
      message: /authentication expired or was revoked/,
      launched: true,
    },
    {
      fixture: { stderr: "HTTP 429 Too Many Requests: unauthorized burst private fixture" },
      reason: "probeFailed",
      message: /Could not read/,
      launched: true,
    },
    {
      fixture: { stdout: "malformed private fixture" },
      reason: "probeFailed",
      message: /Could not read/,
      launched: true,
    },
    {
      fixture: { stdout: `${USAGE_OUTPUT}${" ".repeat(256 * 1024)}` },
      reason: "probeFailed",
      message: /Could not read/,
      launched: true,
    },
  ])(
    "publishes the content-free diagnostic $message",
    ({ fixture: options, reason, message, launched }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeFixture(options);
        const usage = yield* fixture.create;
        yield* usage.refresh(false);
        const result = yield* usage.get;
        expect(result?.usageLimits?.unavailable).toMatchObject({
          reason,
          message: expect.stringMatching(message),
        });
        expect(result?.usageLimits?.unavailable?.message).not.toContain("private fixture");
        expect(yield* Ref.get(fixture.launches)).toBe(launched ? 1 : 0);
        if (launched) {
          const { cwd } = yield* Queue.take(fixture.started);
          expect(yield* fs.exists(cwd)).toBe(false);
        }
      }),
  );

  it.effect("cancels and coalesces quota reads across account and instance-scope changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* makeFixture({ blocked: true });
      const scope = yield* Scope.fork(yield* Effect.scope);
      const usage = yield* fixture.create.pipe(Scope.provide(scope));
      yield* usage.refresh(true);
      const first = yield* Queue.take(fixture.started);
      yield* usage.refresh(true);
      expect(yield* Ref.get(fixture.launches)).toBe(1);

      yield* usage.clear;
      yield* Deferred.await(fixture.stopped);
      expect(yield* fs.exists(first.cwd)).toBe(false);
      expect(yield* usage.get).toBeUndefined();

      yield* fs.writeFileString(fixture.tokenPath, "fixture-account-two");
      const refresh = yield* usage.refresh(false).pipe(Effect.forkChild);
      const second = yield* Queue.take(fixture.started);
      expect(second.copiedCredential).toBe("fixture-account-two");
      expect(second.cwd).not.toBe(first.cwd);
      yield* Deferred.succeed(fixture.waitForExit, undefined);
      yield* Fiber.join(refresh);
      expect((yield* usage.get)?.usageLimits?.windows).toHaveLength(3);

      yield* Ref.set(fixture.allowed, false);
      yield* Scope.close(scope, Exit.void);
      expect(yield* fs.exists(second.cwd)).toBe(false);
      expect(yield* usage.get).toBeUndefined();
    }),
  );

  it.effect("disposes a running CLI when its provider scope closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* makeFixture({ blocked: true });
      const scope = yield* Scope.fork(yield* Effect.scope);
      const usage = yield* fixture.create.pipe(Scope.provide(scope));
      const refresh = yield* usage.refresh(false).pipe(Effect.forkChild);
      const { cwd } = yield* Queue.take(fixture.started);
      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(refresh);
      expect(yield* Deferred.isDone(fixture.stopped)).toBe(true);
      expect(yield* fs.exists(cwd)).toBe(false);
      expect(yield* usage.get).toBeUndefined();
    }),
  );

  it.effect("cancels a quota read when the managed sign-in file is replaced externally", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* makeFixture({ blocked: true });
      const watchEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const usage = yield* fixture.create.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: () => Stream.fromQueue(watchEvents),
        }),
      );
      const refresh = yield* usage.refresh(false).pipe(Effect.forkChild);
      const { cwd } = yield* Queue.take(fixture.started);
      yield* fs.writeFileString(fixture.tokenPath, "a different fixture account");
      yield* Queue.offer(watchEvents, { _tag: "Update", path: fixture.tokenPath });
      yield* Fiber.join(refresh);
      expect(yield* Deferred.isDone(fixture.stopped)).toBe(true);
      expect(yield* fs.exists(cwd)).toBe(false);
      expect(yield* usage.get).toBeUndefined();
    }),
  );

  it.effect("sweeps crashed reader homes for instances that are absent at startup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const staging = path.join(directory, "antigravity-tmp");
      const quota = path.join(staging, "0123456789ab-quota");
      const oldQuota = path.join(staging, "0123456789ab-quota.old-abc123", "runtime");
      const unrelated = path.join(staging, "0123456789ab");
      const writeCredential = Effect.fn("AntigravityUsageLimitsTest.writeCredential")(function* (
        root: string,
      ) {
        const file = path.join(
          root,
          "run-leftover",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "fixture-token");
        return file;
      });
      const liveToken = yield* writeCredential(quota);
      const oldToken = yield* writeCredential(oldQuota);
      const unrelatedToken = yield* writeCredential(unrelated);
      yield* sweepAntigravityUsageProfiles(directory);
      expect(yield* fs.exists(liveToken)).toBe(false);
      expect(yield* fs.exists(oldToken)).toBe(false);
      expect(yield* fs.exists(unrelatedToken)).toBe(true);
    }),
  );

  it.effect("maps unknown future window kinds to other with bucket name fallback", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "gemini-bonus",
                      name: "Monthly Bonus",
                      window: "monthly",
                      remaining_fraction: 0.25,
                    },
                  ],
                },
              ],
            },
          },
        }),
      });
      const usage = yield* fixture.create;
      yield* usage.refresh(false);
      const result = yield* usage.get;
      expect(result?.usageLimits?.windows).toEqual([
        {
          id: "gemini-bonus",
          kind: "other",
          label: "Gemini Models · Monthly Bonus",
          usedPercent: 75,
        },
      ]);
    }),
  );

  it.effect(
    "replaces cached healthy usage windows immediately when a later probe reports revoked credentials",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-usage-expire-fixture-",
        });
        const profileDirectory = path.join(directory, "profile");
        const usageDirectory = path.join(directory, "usage");
        const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
        yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        yield* fs.writeFileString(tokenPath, "fixture-account-one");
        const executablePath = path.join(directory, "agy");
        let revoked = false;
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(revoked ? 1 : 0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: output(revoked ? "" : USAGE_OUTPUT),
              stderr: revoked
                ? output("OAuth error: invalid_grant refresh token revoked")
                : Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          ),
        );
        const usage = yield* makeAntigravityUsageLimits({
          profileDirectory,
          usageDirectory,
          authMethod: "oauth-personal",
          environment: {},
          quotaAllowed: Effect.succeed(true),
          executable: Effect.succeed({ executablePath, version: "1.5.22" }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        yield* usage.refresh(false);
        expect((yield* usage.get)?.usageLimits?.windows).toHaveLength(3);

        revoked = true;
        yield* TestClock.adjust("5 minutes");
        yield* usage.refresh(false);
        const expired = yield* usage.get;
        expect(expired?.usageLimits?.windows).toEqual([]);
        expect(expired?.usageLimits?.unavailable).toMatchObject({
          reason: "probeFailed",
          message: expect.stringContaining("authentication expired or was revoked"),
        });
        expect(expired?.usageLimits?.unavailable?.diagnosticCode).toBeUndefined();
      }),
  );

  it.effect(
    "accepts exit-0 SUCCESS usage JSON even when stderr logs benign token-expired refresh chatter",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          exitCode: 0,
          stdout: USAGE_OUTPUT,
          stderr: "INFO: OAuth access token expired; refreshed automatically.",
        });
        const usage = yield* fixture.create;
        yield* usage.refresh(false);
        const result = yield* usage.get;
        expect(result?.usageLimits?.unavailable).toBeUndefined();
        expect(result?.usageLimits?.windows).toHaveLength(3);
      }),
  );

  it.effect(
    "treats exit-0 SUCCESS JSON with empty groups as unavailable without scanning stderr for auth expiry",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          exitCode: 0,
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: { name: "usage", data: { groups: [] } },
          }),
          stderr: "INFO: OAuth access token expired; refreshed automatically.",
        });
        const usage = yield* fixture.create;
        yield* usage.refresh(false);
        const result = yield* usage.get;
        expect(result?.usageLimits?.windows).toEqual([]);
        expect(result?.usageLimits?.unavailable).toMatchObject({
          reason: "probeFailed",
          diagnosticCode: "antigravity_usage_failed",
        });
      }),
  );

  it.effect(
    "derives a stable shared credentialFingerprint from id_token sub across separate logins of the same account",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const makeJwt = (payload: Record<string, unknown>) =>
          `${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(
            JSON.stringify(payload),
          ).toString("base64url")}.sig`;

        const fixtureA = yield* makeFixture();
        yield* fs.writeFileString(
          fixtureA.tokenPath,
          JSON.stringify({
            access_token: "access-token-instance-a",
            refresh_token: "refresh-token-instance-a",
            id_token: makeJwt({ sub: "google-sub-shared-1", email: "alice@example.com" }),
          }),
        );
        const usageA = yield* fixtureA.create;
        yield* usageA.refresh(false);
        const fpA = (yield* usageA.get)?.usageLimits?.credentialFingerprint;

        const fixtureB = yield* makeFixture();
        yield* fs.writeFileString(
          fixtureB.tokenPath,
          JSON.stringify({
            access_token: "access-token-instance-b",
            refresh_token: "refresh-token-instance-b",
            id_token: makeJwt({ sub: "google-sub-shared-1", email: "alice@example.com" }),
          }),
        );
        const usageB = yield* fixtureB.create;
        yield* usageB.refresh(false);
        const fpB = (yield* usageB.get)?.usageLimits?.credentialFingerprint;

        const fixtureOther = yield* makeFixture();
        yield* fs.writeFileString(
          fixtureOther.tokenPath,
          JSON.stringify({
            access_token: "access-token-other",
            id_token: makeJwt({ sub: "google-sub-other-2", email: "bob@example.com" }),
          }),
        );
        const usageOther = yield* fixtureOther.create;
        yield* usageOther.refresh(false);
        const fpOther = (yield* usageOther.get)?.usageLimits?.credentialFingerprint;

        expect(fpA).toBeTruthy();
        expect(fpA).toBe(fpB);
        expect(fpOther).toBeTruthy();
        expect(fpOther).not.toBe(fpA);
      }),
  );

  it.effect(
    "stops 5-minute periodic background polling for idle accounts while supporting passive and on-demand refresh",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeFixture();
        const usage = yield* fixture.create;

        // Initial explicit refresh populates snapshot.
        yield* usage.refresh(false);
        expect(yield* Ref.get(fixture.launches)).toBe(1);
        expect((yield* usage.get)?.quotaDiagnostics?.nextAttemptAt).toBeUndefined();

        // Repeated periodic background health checks over 1 hour must not poll an idle account.
        for (const step of ["5 minutes", "10 minutes", "45 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* usage.refresh(true);
        }
        expect(yield* Ref.get(fixture.launches)).toBe(1);

        // Passive/on-demand refresh works after the short anti-thrash cooldown (30s).
        yield* usage.refreshPassive;
        expect(yield* Ref.get(fixture.launches)).toBe(2);

        // Within 30s, passive refresh is coalesced unless forced.
        yield* TestClock.adjust("10 seconds");
        yield* usage.refreshPassive;
        expect(yield* Ref.get(fixture.launches)).toBe(2);
        yield* usage.refreshOnDemand({ force: true });
        expect(yield* Ref.get(fixture.launches)).toBe(3);

        // A credential change (after clear on re-auth/switch) allows one fresh background probe.
        yield* Queue.takeAll(fixture.started);
        yield* usage.clear;
        yield* fs.writeFileString(fixture.tokenPath, "fixture-account-rotated");
        yield* TestClock.adjust("1 minute");
        yield* usage.refresh(true);
        const rotated = yield* Queue.take(fixture.started);
        expect(rotated.copiedCredential).toBe("fixture-account-rotated");
        expect(yield* Ref.get(fixture.launches)).toBe(4);
      }),
  );

  it.effect(
    "derives a stable shared credentialFingerprint from id_token_email in native agy CLI tokens",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        const fixtureA = yield* makeFixture();
        yield* fs.writeFileString(
          fixtureA.tokenPath,
          JSON.stringify({
            token: {
              access_token: "access-token-a",
              refresh_token: "refresh-token-a",
              token_type: "Bearer",
              expires_in: 3599,
            },
            auth_method: "consumer",
            id_token_email: "Alice@Example.com",
          }),
        );
        const usageA = yield* fixtureA.create;
        yield* usageA.refresh(false);
        const fpA = (yield* usageA.get)?.usageLimits?.credentialFingerprint;

        const fixtureB = yield* makeFixture();
        yield* fs.writeFileString(
          fixtureB.tokenPath,
          JSON.stringify({
            token: {
              access_token: "access-token-b",
              refresh_token: "refresh-token-b",
              token_type: "Bearer",
              expires_in: 3599,
            },
            auth_method: "consumer",
            id_token_email: "alice@example.com",
          }),
        );
        const usageB = yield* fixtureB.create;
        yield* usageB.refresh(false);
        const fpB = (yield* usageB.get)?.usageLimits?.credentialFingerprint;

        const fixtureOther = yield* makeFixture();
        yield* fs.writeFileString(
          fixtureOther.tokenPath,
          JSON.stringify({
            token: { access_token: "access-token-c" },
            auth_method: "consumer",
            id_token_email: "bob@example.com",
          }),
        );
        const usageOther = yield* fixtureOther.create;
        yield* usageOther.refresh(false);
        const fpOther = (yield* usageOther.get)?.usageLimits?.credentialFingerprint;

        expect(fpA).toBeTruthy();
        expect(fpA).toBe(fpB);
        expect(fpOther).toBeTruthy();
        expect(fpOther).not.toBe(fpA);
      }),
  );
});
