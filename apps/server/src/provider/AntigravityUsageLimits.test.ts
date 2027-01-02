// @effect-diagnostics nodeBuiltinImport:off -- fixtures emulate native child handles and their pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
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

const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=fixture&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";

function verificationStderr(url: string) {
  return `Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.

Alternatively, try signing in with another personal Google account.

Please verify your account in your browser to continue:
${url}
`;
}

function fakeChild(pid: number, onKill: () => void = () => {}) {
  const stdin = new NodeStream.PassThrough();
  const stdout = new NodeStream.PassThrough();
  const stderr = new NodeStream.PassThrough();
  const stdio: NodeChildProcess.ChildProcessWithoutNullStreams["stdio"] = [
    stdin,
    stdout,
    stderr,
    null,
    null,
  ];
  return Object.assign(new NodeChildProcess.ChildProcess(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdin,
    stdout,
    stderr,
    stdio,
    kill: () => {
      onKill();
      return true;
    },
  });
}

function finishChild(
  child: ReturnType<typeof fakeChild>,
  code: number,
  stdout: string,
  stderr = "",
) {
  child.emit("exit", code, null);
  child.stdout.end(stdout);
  child.stderr.end(stderr);
  child.emit("close", code, null);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const makeFixture = Effect.fn("AntigravityUsageLimitsTest.makeFixture")(function* (
  options: {
    readonly version?: string | null;
    readonly signedIn?: boolean;
    readonly missing?: boolean;
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
    readonly authStderr?: string;
    readonly authExitCode?: number;
    readonly blocked?: boolean;
    readonly pid?: number;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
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
  let launches = 0;
  let usageStderr = options.stderr;
  const allowed = yield* Ref.make(true);
  const killedGroups: Array<{ readonly pid: number; readonly signal: NodeJS.Signals }> = [];
  let killedHandles = 0;
  let finishUsage = () => {};
  let exitUsage = () => {};
  const executablePath = path.join(directory, "agy");
  let safeFakePid = 999_999;
  while (safeFakePid === process.pid || safeFakePid === process.ppid) safeFakePid -= 1;
  const mockPid = options.pid ?? safeFakePid;
  const spawnProcess: NonNullable<
    Parameters<typeof makeAntigravityUsageLimits>[0]["spawnProcess"]
  > = (command, args, spawnOptions) => {
    const cwd = String(spawnOptions.cwd);
    expect(command).toBe(executablePath);
    expect(spawnOptions).toMatchObject({
      shell: false,
      stdio: "pipe",
      detached: platform !== "win32",
    });
    expect(spawnOptions.env).toMatchObject({
      HOME: cwd,
      USERPROFILE: cwd,
      TMPDIR: path.join(cwd, "tmp"),
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      BROWSER: "false",
    });
    expect(spawnOptions.env?.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(spawnOptions.env?.Gemini_home).toBeUndefined();
    const copiedCredential = NodeFS.readFileSync(
      path.join(cwd, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      "utf8",
    );
    const child = fakeChild(mockPid, () => {
      killedHandles += 1;
      finishUsage();
    });
    if (args[0] === "--version") {
      queueMicrotask(() => finishChild(child, 0, "agy 1.5.22\n"));
    } else if (args[0] === "login") {
      queueMicrotask(() => {
        const code = options.authExitCode ?? (options.authStderr === undefined ? 0 : 1);
        finishChild(child, code, code === 0 ? "Logged in\n" : "", options.authStderr);
      });
    } else {
      expect(args).toEqual(["usage", "--json"]);
      launches += 1;
      finishUsage = () => {
        finishChild(
          child,
          options.exitCode ?? (usageStderr === undefined ? 0 : 1),
          options.stdout ?? USAGE_OUTPUT,
          usageStderr,
        );
        Deferred.doneUnsafe(stopped, Effect.void);
      };
      exitUsage = () => child.emit("exit", 0, null);
      queueMicrotask(() => {
        Queue.offerUnsafe(started, { cwd, copiedCredential });
        if (!options.blocked) finishUsage();
      });
    }
    return child;
  };
  return {
    started,
    stopped,
    pid: mockPid,
    launches: Effect.sync(() => launches),
    allowed,
    setUsageStderr: (stderr: string | undefined) =>
      Effect.sync(() => {
        usageStderr = stderr;
      }),
    finishUsage: Effect.sync(() => finishUsage()),
    exitUsage: Effect.sync(() => exitUsage()),
    tokenPath,
    killedGroups,
    killedHandles: Effect.sync(() => killedHandles),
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
      spawnProcess,
      killProcessGroup: (pid, signal) => {
        killedGroups.push({ pid, signal });
        finishUsage();
      },
      executable: options.missing
        ? Effect.fail(
            new AntigravityInstallationError({ operation: "resolve", detail: "private fixture" }),
          )
        : Effect.succeed({
            executablePath,
            version: options.version === undefined ? "1.5.22" : options.version,
          }),
    }),
  };
});

it.layer(NodeServices.layer)("Antigravity official usage limits", (it) => {
  it.effect(
    "publishes account verification over healthy cached windows and recovers on refresh",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const usage = yield* fixture.create;
        yield* usage.refresh(false);
        const healthy = (yield* usage.get)?.usageLimits;
        expect(healthy?.windows).toHaveLength(3);

        yield* fixture.setUsageStderr(verificationStderr(VERIFICATION_URL));
        yield* usage.refreshOnDemand({ force: true });
        const blocked = yield* usage.get;
        expect(blocked?.usageLimits?.windows).toEqual([]);
        expect(blocked?.usageLimits?.unavailable).toMatchObject({
          diagnosticCode: "antigravity_account_verification_required",
          actionUrl: VERIFICATION_URL,
        });
        expect(blocked?.usageLimits?.unavailable?.message).not.toContain(VERIFICATION_URL);
        expect(blocked?.quotaDiagnostics?.lastSuccessAt).toBe(healthy?.checkedAt);

        yield* fixture.setUsageStderr("HTTP 503 Service Unavailable");
        yield* usage.refreshOnDemand({ force: true });
        expect((yield* usage.get)?.usageLimits).toEqual(blocked?.usageLimits);

        yield* fixture.setUsageStderr(undefined);
        yield* TestClock.adjust("30 seconds");
        yield* usage.refresh(false);
        const recovered = (yield* usage.get)?.usageLimits;
        expect(recovered?.unavailable).toBeUndefined();
        expect(recovered?.windows).toEqual(healthy?.windows);
      }),
  );

  it.effect("accepts a successful auth precheck even with verification text on stderr", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        authExitCode: 0,
        authStderr: verificationStderr(VERIFICATION_URL),
      });
      const usage = yield* fixture.create;
      yield* usage.refresh(false);
      expect((yield* usage.get)?.usageLimits?.windows).toHaveLength(3);
    }),
  );

  it.effect("passes through verification from the auth precheck without running usage", () =>
    Effect.gen(function* () {
      const actionUrl = "https://myaccount.google.com/verify?state=fixture";
      const fixture = yield* makeFixture({ authStderr: verificationStderr(actionUrl) });
      const usage = yield* fixture.create;
      yield* usage.refresh(false);
      expect((yield* usage.get)?.usageLimits?.unavailable).toMatchObject({
        diagnosticCode: "antigravity_account_verification_required",
        actionUrl,
      });
      expect(yield* fixture.launches).toBe(0);
    }),
  );

  it.effect("keeps healthy windows when an eligibility check fails for another reason", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const usage = yield* fixture.create;
      yield* usage.refresh(false);
      const healthy = (yield* usage.get)?.usageLimits;

      yield* fixture.setUsageStderr("Error: Eligibility check failed: service unavailable");
      yield* usage.refreshOnDemand({ force: true });
      expect((yield* usage.get)?.usageLimits?.windows).toEqual(healthy?.windows);
    }),
  );

  it.effect("reports an expired credential ahead of a verification prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        authStderr: `oauth2: "invalid_grant"\n${verificationStderr(VERIFICATION_URL)}`,
      });
      const usage = yield* fixture.create;
      yield* usage.refresh(false);
      const unavailable = (yield* usage.get)?.usageLimits?.unavailable;
      expect(unavailable?.message).toContain("Re-authenticate");
      expect(unavailable?.actionUrl).toBeUndefined();
    }),
  );

  const browserPrompt = "Please verify your account in your browser to continue:";
  it.effect.each([
    { name: "only the browser prompt", stderr: `${browserPrompt}\n${VERIFICATION_URL}\n` },
    {
      name: "the link on stdout",
      stderr: "Verify your account to continue.\n",
      stdout: `${browserPrompt}\n${VERIFICATION_URL}\n`,
    },
    {
      name: "a colored link",
      stderr: `\u001b[33m${browserPrompt}\u001b[0m\n\u001b[4;36m${VERIFICATION_URL}\u001b[0m\n`,
    },
    {
      name: "a sentence right after the link",
      stderr: `${browserPrompt}\n${VERIFICATION_URL}\nThen run the command again.\n`,
    },
  ])("finds the verification link with $name", ({ stderr, stdout }) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        stderr,
        ...(stdout === undefined ? {} : { stdout }),
      });
      const usage = yield* fixture.create;
      yield* usage.refresh(false);
      expect((yield* usage.get)?.usageLimits?.unavailable).toMatchObject({
        diagnosticCode: "antigravity_account_verification_required",
        actionUrl: VERIFICATION_URL,
      });
    }),
  );

  it.effect.each([
    "javascript:alert(1)",
    "https://accounts.google.com/v3/signin/continue?plt=first\nhalf&continue=second",
    "http://accounts.google.com/verify",
    "https://accounts.google.com.evil.example/verify",
    "https://accounts.google.com:8443/verify",
    "https://someone:secret@accounts.google.com/verify",
    "https://accounts.google.com/verify this",
    "https://[",
    `https://accounts.google.com/verify?state=${"x".repeat(16_384)}`,
  ])("omits an unsafe verification link (case %#)", (url) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ stderr: verificationStderr(url) });
      const usage = yield* fixture.create;
      yield* usage.refresh(false);
      const unavailable = (yield* usage.get)?.usageLimits?.unavailable;
      expect(unavailable?.diagnosticCode).toBe("antigravity_account_verification_required");
      expect(unavailable?.actionUrl).toBeUndefined();
    }),
  );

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
      expect(yield* fixture.launches).toBe(1);
      yield* TestClock.adjust("5 minutes");
      yield* usage.refresh(false);
      expect(yield* fixture.launches).toBe(2);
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
        expect(yield* fixture.launches).toBe(launched ? 1 : 0);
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
      expect(yield* fixture.launches).toBe(1);

      yield* usage.clear;
      yield* Deferred.await(fixture.stopped);
      expect(yield* fs.exists(first.cwd)).toBe(false);
      expect(yield* usage.get).toBeUndefined();

      yield* fs.writeFileString(fixture.tokenPath, "fixture-account-two");
      const refresh = yield* usage.refresh(false).pipe(Effect.forkChild);
      const second = yield* Queue.take(fixture.started);
      expect(second.copiedCredential).toBe("fixture-account-two");
      expect(second.cwd).not.toBe(first.cwd);
      yield* fixture.finishUsage;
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
        const usage = yield* makeAntigravityUsageLimits({
          profileDirectory,
          usageDirectory,
          authMethod: "oauth-personal",
          environment: {},
          quotaAllowed: Effect.succeed(true),
          killProcessGroup: () => {},
          spawnProcess: (_command, args) => {
            const child = fakeChild(1);
            queueMicrotask(() => {
              if (args[0] === "login") {
                finishChild(child, 0, "Logged in\n");
              } else if (revoked) {
                finishChild(child, 1, "", "OAuth error: invalid_grant refresh token revoked");
              } else {
                finishChild(child, 0, USAGE_OUTPUT);
              }
            });
            return child;
          },
          executable: Effect.succeed({ executablePath, version: "1.5.22" }),
        });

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
        expect(yield* fixture.launches).toBe(1);
        expect((yield* usage.get)?.quotaDiagnostics?.nextAttemptAt).toBeUndefined();

        // Repeated periodic background health checks over 1 hour must not poll an idle account.
        for (const step of ["5 minutes", "10 minutes", "45 minutes"] as const) {
          yield* TestClock.adjust(step);
          yield* usage.refresh(true);
        }
        expect(yield* fixture.launches).toBe(1);

        // Passive/on-demand refresh works after the short anti-thrash cooldown (30s).
        yield* usage.refreshPassive;
        expect(yield* fixture.launches).toBe(2);

        // Within 30s, passive refresh is coalesced unless forced.
        yield* TestClock.adjust("10 seconds");
        yield* usage.refreshPassive;
        expect(yield* fixture.launches).toBe(2);
        yield* usage.refreshOnDemand({ force: true });
        expect(yield* fixture.launches).toBe(3);

        // A credential change (after clear on re-auth/switch) allows one fresh background probe.
        yield* Queue.takeAll(fixture.started);
        yield* usage.clear;
        yield* fs.writeFileString(fixture.tokenPath, "fixture-account-rotated");
        yield* TestClock.adjust("1 minute");
        yield* usage.refresh(true);
        const rotated = yield* Queue.take(fixture.started);
        expect(rotated.copiedCredential).toBe("fixture-account-rotated");
        expect(yield* fixture.launches).toBe(4);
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

  it.effect(
    "splits colliding Gemini and Claude/GPT bucket ids and unnamed groups into distinct quota pools",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          version: "1.6.0",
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
                        id: "5h",
                        window: "5h",
                        remaining_fraction: 0.8,
                        reset_time: "2026-12-08T06:54:52Z",
                      },
                    ],
                  },
                  {
                    name: "Claude and GPT models",
                    buckets: [
                      {
                        id: "5h",
                        window: "5h",
                        remaining_fraction: 0.25,
                        reset_time: "2026-12-08T08:00:00Z",
                      },
                    ],
                  },
                  {
                    buckets: [
                      {
                        id: "claude_weekly",
                        window: "weekly",
                        remaining_fraction: 0.6,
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
        const windows = (yield* usage.get)?.usageLimits?.windows ?? [];
        expect(windows).toEqual([
          {
            id: "claude-gpt:5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 75,
            resetsAt: "2026-12-08T08:00:00.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini:5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
            usedPercent: expect.closeTo(20, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 300,
          },
          {
            id: "claude_weekly",
            kind: "weekly",
            label: "Claude and GPT models · Weekly",
            usedPercent: 40,
            windowDurationMins: 10080,
          },
        ]);
      }),
  );

  it.effect.each([
    { label: "pid=1", pid: 1 },
    { label: "pid=0", pid: 0 },
    { label: "pid=-1", pid: -1 },
    { label: "pid=process.pid", pid: process.pid },
    { label: "pid=process.ppid", pid: process.ppid },
  ])(
    "never signals POSIX process group or child.kill for unsafe $label on cancellation",
    ({ pid }) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({ blocked: true, pid });
        const scope = yield* Scope.fork(yield* Effect.scope);
        const usage = yield* fixture.create.pipe(Scope.provide(scope));
        const refresh = yield* usage.refresh(false).pipe(Effect.forkChild);
        yield* Queue.take(fixture.started);
        yield* Scope.close(scope, Exit.void);
        yield* Fiber.join(refresh);
        expect(fixture.killedGroups).toEqual([]);
        expect(yield* fixture.killedHandles).toBe(0);
      }),
  );

  it.effect(
    "sends one termination signal to a live process group on POSIX or to the child on Windows",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const fixture = yield* makeFixture({ blocked: true });
        const scope = yield* Scope.fork(yield* Effect.scope);
        const usage = yield* fixture.create.pipe(Scope.provide(scope));
        const refresh = yield* usage.refresh(false).pipe(Effect.forkChild);
        yield* Queue.take(fixture.started);
        yield* Scope.close(scope, Exit.void);
        yield* Fiber.join(refresh);
        expect(yield* fixture.killedHandles).toBe(platform === "win32" ? 1 : 0);
        expect(fixture.killedGroups).toEqual(
          platform === "win32" ? [] : [{ pid: fixture.pid, signal: "SIGTERM" }],
        );
      }),
  );

  it.effect("never signals a recycled PGID when the leader exits before its pipes close", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ blocked: true });
      const scope = yield* Scope.fork(yield* Effect.scope);
      const usage = yield* fixture.create.pipe(Scope.provide(scope));
      const refresh = yield* usage.refresh(false).pipe(Effect.forkChild);
      yield* Queue.take(fixture.started);
      // Keep the stale numeric PID and pipes in the fake, as if a descendant still held the pipes.
      yield* fixture.exitUsage;
      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(refresh);
      expect(fixture.killedGroups).toEqual([]);
      expect(yield* fixture.killedHandles).toBe(0);
      yield* fixture.finishUsage;
    }),
  );
});

describe("Antigravity real subprocess hardening seams", () => {
  const createRealAgyFixture = Effect.fn("AntigravityUsageLimitsTest.createRealAgyFixture")(
    function* (options: {
      readonly reportedVersion: string;
      readonly initialMode?: string;
      readonly minimumCliVersion?: string;
      readonly probeTimeout?: "3 seconds" | "35 seconds";
      readonly versionProbeTimeout?: "3 seconds";
    }) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-real-subprocess-" });
      const profileDirectory = path.join(directory, "profile");
      const usageDirectory = path.join(directory, "usage");
      const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
      const logPath = path.join(directory, "invocations.jsonl");
      const modePath = path.join(directory, "mode.txt");
      const childPidPath = path.join(directory, "grandchild.pid");
      const executablePath = path.join(directory, "fake-agy.mjs");

      yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
      yield* fs.writeFileString(tokenPath, "real-subprocess-account");
      yield* fs.writeFileString(modePath, options.initialMode ?? "ok");

      const script = [
        `#!${process.execPath}`,
        `import * as childProcess from "node:child_process";`,
        `import * as fs from "node:fs";`,
        `const args = process.argv.slice(2);`,
        `const fd0 = fs.fstatSync(0);`,
        `const stdinBytes = fs.readFileSync(0).length;`,
        `const entry = {`,
        `  args,`,
        `  isPipeOrSocket: fd0.isFIFO() || fd0.isSocket(),`,
        `  isCharacterDevice: fd0.isCharacterDevice(),`,
        `  isTTY: Boolean(process.stdin.isTTY),`,
        `  stdinBytes,`,
        `  browser: process.env.BROWSER ?? null,`,
        `  cdeAuthAction: process.env.AGY_CLI_CDE_AUTH_ACTION ?? null,`,
        `};`,
        `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + "\\n");`,
        `if (!entry.isPipeOrSocket || entry.isCharacterDevice || entry.isTTY || entry.stdinBytes !== 0) {`,
        `  process.stderr.write("BAD_STDIN:" + JSON.stringify(entry) + "\\n");`,
        `  process.exit(99);`,
        `}`,
        `const mode = fs.readFileSync(${JSON.stringify(modePath)}, "utf8").trim();`,
        `if (args[0] === "--version") {`,
        `  if (mode === "version_fail") {`,
        `    process.stderr.write("temporary version failure\\n");`,
        `    process.exit(1);`,
        `  }`,
        `  if (mode === "version_timeout") { setInterval(() => {}, 1000); await new Promise(() => {}); }`,
        `  if (mode === "version_leading_zero") { fs.writeSync(1, "agy 01.6.0"); process.exit(0); }`,
        `  if (mode === "version_four_parts") { fs.writeSync(1, "agy 1.5.28.42"); process.exit(0); }`,
        `  if (mode === "version_stdout_truncated") { fs.writeSync(1, "agy 1.6.0" + " ".repeat(16 * 1024)); process.exit(0); }`,
        `  if (mode === "version_stderr_truncated") fs.writeSync(2, " ".repeat(16 * 1024 + 1));`,
        `  if (mode === "version_stdout_invalid") fs.writeSync(1, Buffer.from([0xff]));`,
        `  if (mode === "version_stderr_invalid") fs.writeSync(2, Buffer.from([0xff]));`,
        `  process.stdout.write(${JSON.stringify(`agy ${options.reportedVersion}\n`)});`,
        `  process.exit(0);`,
        `}`,
        `if (args[0] === "login") {`,
        `  if (mode === "sign_in_required") {`,
        `    process.stderr.write("Not logged in. Please sign in to continue.\\n");`,
        `    process.exit(1);`,
        `  }`,
        `  if (mode === "auth_503") {`,
        `    process.stderr.write("HTTP 503 Service Unavailable\\n");`,
        `    process.exit(1);`,
        `  }`,
        `  if (mode === "auth_empty_ok") {`,
        `    process.exit(0);`,
        `  }`,
        `  if (mode === "auth_json_ok") { fs.writeSync(1, '{"authenticated":true}'); process.exit(0); }`,
        `  if (mode === "auth_duplicate") { fs.writeSync(1, '{"authenticated":false,"authenticated":true}'); process.exit(0); }`,
        `  if (mode === "auth_null") { fs.writeSync(1, '{"authenticated":null}'); process.exit(0); }`,
        `  if (mode === "auth_string") { fs.writeSync(1, '{"authenticated":"true"}'); process.exit(0); }`,
        `  if (mode === "auth_ambiguous_text") { fs.writeSync(1, "Authenticated status unknown"); process.exit(0); }`,
        `  if (mode === "auth_stdout_truncated") { fs.writeSync(1, "Logged in" + " ".repeat(32 * 1024)); process.exit(0); }`,
        `  if (mode === "auth_stdout_invalid") { fs.writeSync(1, Buffer.concat([Buffer.from("Logged in"), Buffer.from([0xff])])); process.exit(0); }`,
        `  if (mode === "auth_refresh_chatter") {`,
        `    process.stderr.write("INFO: OAuth access token expired; refreshed automatically.\\n");`,
        `    process.stdout.write("Logged in as fixture@example.com\\n");`,
        `    process.exit(0);`,
        `  }`,
        `  process.stdout.write("Logged in as fixture@example.com\\n");`,
        `  process.exit(0);`,
        `}`,
        `if (args[0] === "usage") {`,
        `  if (mode === "usage_timeout") {`,
        `    const grandchild = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `    process.on("SIGTERM", () => {`,
        `      if (grandchild.exitCode !== null || grandchild.signalCode !== null) process.exit(0);`,
        `      grandchild.once("exit", () => process.exit(0));`,
        `    });`,
        `    let aliveBeforeTimeout = false;`,
        `    try {`,
        `      if (grandchild.pid) { process.kill(grandchild.pid, 0); aliveBeforeTimeout = true; }`,
        `    } catch {}`,
        `    fs.writeFileSync(${JSON.stringify(childPidPath)}, JSON.stringify({ pid: grandchild.pid ?? 0, aliveBeforeTimeout }));`,
        `    setInterval(() => {}, 1000);`,
        `    await new Promise(() => {});`,
        `  }`,
        `  if (mode === "usage_503") {`,
        `    process.stderr.write("HTTP 503 Service Unavailable\\n");`,
        `    process.exit(1);`,
        `  }`,
        `  if (mode === "usage_429") {`,
        `    process.stderr.write("HTTP 429 Too Many Requests\\n");`,
        `    process.exit(1);`,
        `  }`,
        `  if (mode === "usage_malformed") {`,
        `    process.stdout.write("{not-valid-json");`,
        `    process.exit(0);`,
        `  }`,
        `  if (mode === "usage_oob_fraction") {`,
        `    process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 2 }] }] } } }));`,
        `    process.exit(0);`,
        `  }`,
        `  if (mode === "usage_blank_oob_fraction" || mode === "usage_blank_nonfinite_fraction") {`,
        `    const fraction = mode === "usage_blank_oob_fraction" ? "2" : "1e999";`,
        `    const valid = JSON.parse(${JSON.stringify(USAGE_OUTPUT)});`,
        `    valid.command.data.groups[0].buckets.push({ id: " ", remaining_fraction: "REPLACE_FRACTION" });`,
        `    fs.writeSync(1, JSON.stringify(valid).replace('"REPLACE_FRACTION"', fraction));`,
        `    process.exit(0);`,
        `  }`,
        `  if (mode === "usage_pool_collision") {`,
        `    process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Claude and GPT models", buckets: [{ id: "5h", window: "5h", remaining_fraction: 0.2 }, { id: "gemini:5h", window: "5h", remaining_fraction: 0.4 }] }, { name: "Gemini Models", buckets: [{ id: "5h", window: "5h", remaining_fraction: 0.7 }] }] } } }));`,
        `    process.exit(0);`,
        `  }`,
        `  process.stdout.write(${JSON.stringify(USAGE_OUTPUT)});`,
        `  process.exit(0);`,
        `}`,
        `process.stderr.write("Unexpected args: " + args.join(" ") + "\\n");`,
        `process.exit(2);`,
      ].join("\n");

      yield* fs.writeFileString(executablePath, script);
      yield* fs.chmod(executablePath, 0o755);

      const readInvocations = Effect.gen(function* () {
        const exists = yield* fs.exists(logPath);
        if (!exists) return [];
        const raw = yield* fs.readFileString(logPath);
        return raw
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly args: ReadonlyArray<string>;
                readonly isPipeOrSocket: boolean;
                readonly isCharacterDevice: boolean;
                readonly isTTY: boolean;
                readonly stdinBytes: number;
                readonly browser: string | null;
                readonly cdeAuthAction: string | null;
              },
          );
      });

      const usage = yield* makeAntigravityUsageLimits({
        profileDirectory,
        usageDirectory,
        authMethod: "oauth-personal",
        environment: {},
        quotaAllowed: Effect.succeed(true),
        executable: Effect.succeed({ executablePath, version: null }),
        ...(options.minimumCliVersion === undefined
          ? {}
          : { minimumCliVersion: options.minimumCliVersion }),
        ...(options.probeTimeout === undefined ? {} : { probeTimeout: options.probeTimeout }),
        ...(options.versionProbeTimeout === undefined
          ? {}
          : { versionProbeTimeout: options.versionProbeTimeout }),
      });

      return {
        usage,
        childPidPath,
        readInvocations,
        setMode: (mode: string) => fs.writeFileString(modePath, mode),
      };
    },
  );

  it.live(
    "enforces closed-pipe stdin, BROWSER=false, and version-routed precheck for 1.5.24, 1.5.28-rc.1 (<1.5.28) vs 1.6.0 (>=1.5.28)",
    () =>
      Effect.gen(function* () {
        // Production default minimumCliVersion (1.5.22): 1.5.24 (< 1.5.28) routes via AGY_CLI_CDE_AUTH_ACTION=check.
        const legacy = yield* createRealAgyFixture({ reportedVersion: "1.5.24" });
        yield* legacy.usage.refresh(false);
        const legacyResult = yield* legacy.usage.get;
        expect(legacyResult?.usageLimits?.windows).toHaveLength(3);

        const legacyInvocations = yield* legacy.readInvocations;
        expect(legacyInvocations.map((entry) => entry.args)).toEqual([
          ["--version"],
          ["login"],
          ["usage", "--json"],
        ]);
        for (const entry of legacyInvocations) {
          expect(entry.isPipeOrSocket).toBe(true);
          expect(entry.isCharacterDevice).toBe(false);
          expect(entry.isTTY).toBe(false);
          expect(entry.stdinBytes).toBe(0);
          expect(entry.browser).toBe("false");
        }
        expect(legacyInvocations[1]?.cdeAuthAction).toBe("check");

        // Second refresh reuses cached version without re-spawning --version.
        yield* legacy.usage.refreshOnDemand({ force: true });
        const legacyAfterSecond = yield* legacy.readInvocations;
        expect(legacyAfterSecond.filter((entry) => entry.args[0] === "--version")).toHaveLength(1);

        // SemVer prerelease 1.5.28-rc.1 < 1.5.28 must also route via legacy precheck.
        const prerelease = yield* createRealAgyFixture({ reportedVersion: "1.5.28-rc.1" });
        yield* prerelease.usage.refresh(false);
        const preInvocations = yield* prerelease.readInvocations;
        expect(preInvocations.map((entry) => entry.args)).toEqual([
          ["--version"],
          ["login"],
          ["usage", "--json"],
        ]);
        expect(preInvocations[1]?.cdeAuthAction).toBe("check");

        // Modern CLI 1.6.0 (>= 1.5.28) must route precheck via `agy login --status`.
        const modern = yield* createRealAgyFixture({ reportedVersion: "1.6.0" });
        yield* modern.usage.refresh(false);
        const modernResult = yield* modern.usage.get;
        expect(modernResult?.usageLimits?.windows).toHaveLength(3);

        const modernInvocations = yield* modern.readInvocations;
        expect(modernInvocations.map((entry) => entry.args)).toEqual([
          ["--version"],
          ["login", "--status"],
          ["usage", "--json"],
        ]);
        for (const entry of modernInvocations) {
          expect(entry.isPipeOrSocket).toBe(true);
          expect(entry.isCharacterDevice).toBe(false);
          expect(entry.isTTY).toBe(false);
          expect(entry.stdinBytes).toBe(0);
          expect(entry.browser).toBe("false");
        }
        expect(modernInvocations[1]?.cdeAuthAction).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "preserves LKG snapshot and original checkedAt on transient timeout/503/429/malformed/oob failures and cleans up verified live grandchild",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const platform = yield* HostProcess.Platform;
        const fixture = yield* createRealAgyFixture({
          reportedVersion: "1.6.0",
          probeTimeout: "3 seconds",
        });
        yield* fixture.usage.refresh(false);
        const initial = yield* fixture.usage.get;
        expect(initial?.usageLimits?.unavailable).toBeUndefined();
        expect(initial?.usageLimits?.windows).toHaveLength(3);
        const lkgCheckedAt = initial?.usageLimits?.checkedAt;
        const lkgWindows = initial?.usageLimits?.windows;
        expect(lkgCheckedAt).toBeTruthy();

        for (const mode of [
          "usage_timeout",
          "usage_503",
          "usage_429",
          "usage_malformed",
          "usage_oob_fraction",
          "usage_blank_oob_fraction",
          "usage_blank_nonfinite_fraction",
          "auth_empty_ok",
          "auth_null",
          "auth_duplicate",
          "auth_string",
          "auth_ambiguous_text",
          "auth_stdout_truncated",
          "auth_stdout_invalid",
        ] as const) {
          const before = (yield* fixture.readInvocations).length;
          yield* fixture.setMode(mode);
          yield* fixture.usage.refreshOnDemand({ force: true });
          expect(
            (yield* fixture.readInvocations).slice(before).map(({ args }) => args),
            mode,
          ).toEqual(
            mode.startsWith("auth_")
              ? [["login", "--status"]]
              : [
                  ["login", "--status"],
                  ["usage", "--json"],
                ],
          );
          const afterFailure = yield* fixture.usage.get;
          expect(afterFailure?.usageLimits?.unavailable).toBeUndefined();
          expect(afterFailure?.usageLimits?.checkedAt).toBe(lkgCheckedAt);
          expect(afterFailure?.usageLimits?.windows).toEqual(lkgWindows);
        }

        // Explicitly assert the grandchild was spawned and alive before timeout, and reaped afterwards.
        if (platform !== "win32") {
          expect(yield* fs.exists(fixture.childPidPath)).toBe(true);
          const ready = JSON.parse(yield* fs.readFileString(fixture.childPidPath)) as {
            readonly pid: number;
            readonly aliveBeforeTimeout: boolean;
          };
          expect(ready.aliveBeforeTimeout).toBe(true);
          expect(ready.pid).toBeGreaterThan(1);
          expect(isPidAlive(ready.pid)).toBe(false);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails closed on --version error without caching null, accepts benign refresh chatter on exit-0 precheck, and isolates colliding pool keys",
    () =>
      Effect.gen(function* () {
        const versionFixture = yield* createRealAgyFixture({
          reportedVersion: "1.6.0",
          versionProbeTimeout: "3 seconds",
        });
        for (const mode of [
          "version_fail",
          "version_timeout",
          "version_stdout_truncated",
          "version_stderr_truncated",
          "version_stdout_invalid",
          "version_stderr_invalid",
          "version_four_parts",
          "version_leading_zero",
        ]) {
          const before = (yield* versionFixture.readInvocations).length;
          yield* versionFixture.setMode(mode);
          yield* versionFixture.usage.refreshOnDemand({ force: true });
          expect((yield* versionFixture.usage.get)?.usageLimits?.unavailable, mode).toMatchObject({
            reason: "probeFailed",
            diagnosticCode: "antigravity_usage_failed",
          });
          expect(
            (yield* versionFixture.readInvocations).slice(before).map(({ args }) => args),
            mode,
          ).toEqual([["--version"]]);
        }

        // Recovering --version succeeds on the next refresh (null was not cached).
        yield* versionFixture.setMode("auth_refresh_chatter");
        yield* versionFixture.usage.refreshOnDemand({ force: true });
        expect((yield* versionFixture.usage.get)?.usageLimits?.unavailable).toBeUndefined();
        expect((yield* versionFixture.usage.get)?.usageLimits?.windows).toHaveLength(3);

        yield* versionFixture.setMode("auth_json_ok");
        yield* versionFixture.usage.refreshOnDemand({ force: true });
        expect((yield* versionFixture.readInvocations).at(-1)?.args).toEqual(["usage", "--json"]);

        // 2. Real subprocess dual-pool collision including literal "gemini:5h" in Claude/GPT pool.
        yield* versionFixture.setMode("usage_pool_collision");
        yield* versionFixture.usage.refreshOnDemand({ force: true });
        const poolWindows = (yield* versionFixture.usage.get)?.usageLimits?.windows ?? [];
        expect(poolWindows).toEqual([
          {
            id: "claude-gpt:5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: expect.closeTo(80, 2),
            windowDurationMins: 300,
          },
          {
            id: "claude-gpt:gemini:5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: expect.closeTo(60, 2),
            windowDurationMins: 300,
          },
          {
            id: "gemini:5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
            usedPercent: expect.closeTo(30, 2),
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "returns unavailable without fabricating 0% windows when transient failure occurs with no LKG",
    () =>
      Effect.gen(function* () {
        const fixture = yield* createRealAgyFixture({
          reportedVersion: "1.6.0",
          initialMode: "usage_503",
        });
        yield* fixture.usage.refresh(false);
        const result = yield* fixture.usage.get;
        expect(result?.usageLimits?.windows).toEqual([]);
        expect(result?.usageLimits?.unavailable).toMatchObject({
          reason: "probeFailed",
          diagnosticCode: "antigravity_usage_failed",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "blocks usage invocation and surfaces SignIn when login --status reports unauthenticated (even after LKG)",
    () =>
      Effect.gen(function* () {
        const fixture = yield* createRealAgyFixture({
          reportedVersion: "1.6.0",
          initialMode: "ok",
        });
        yield* fixture.usage.refresh(false);
        expect((yield* fixture.usage.get)?.usageLimits?.windows).toHaveLength(3);

        yield* fixture.setMode("sign_in_required");
        yield* fixture.usage.refreshOnDemand({ force: true });
        const result = yield* fixture.usage.get;
        expect(result?.usageLimits?.windows).toEqual([]);
        expect(result?.usageLimits?.unavailable).toMatchObject({
          reason: "unsupported",
          diagnosticCode: "antigravity_sign_in_required",
        });
        const invocations = yield* fixture.readInvocations;
        // Usage was invoked once on initial ok refresh, and never invoked after sign_in_required.
        expect(invocations.filter((entry) => entry.args[0] === "usage")).toHaveLength(1);
        expect(invocations.at(-1)?.args).toEqual(["login", "--status"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
