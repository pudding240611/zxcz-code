import type {
  AntigravitySettings,
  ServerProvider,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Hex from "effect/encoding/Hex";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { antigravityManagedPath, antigravityProfileRoot } from "./acp/AntigravityProfilePaths.ts";
import { retireAntigravityRuntimeTempDirs } from "./acp/AntigravitySessionFiles.ts";
import type { AntigravityAuth } from "./AntigravityAuth.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";
import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_OAUTH_TOKEN_FILE,
  extractAntigravityStableAccountIdentifier,
} from "./antigravityOAuthToken.ts";
import { isProviderAuthExpiredMessage } from "./providerAuthExpiry.ts";

const MAX_VERSION_CACHE_ENTRIES = 32;
const VERSION_CACHE_TTL_MS = 5 * 60_000;
const MINIMUM_CLI_VERSION = "1.5.22";
const LOGIN_STATUS_MIN_VERSION = "1.5.28";
const VERSION_PROBE_TIMEOUT = "10 seconds";
const AUTH_CHECK_TIMEOUT = "15 seconds";
const USAGE_PROBE_TIMEOUT = "35 seconds";
const ON_DEMAND_COOLDOWN_MS = 30_000;
const OAUTH_TOKEN_FILE = ANTIGRAVITY_OAUTH_TOKEN_FILE;

const DIAGNOSTIC_MESSAGES = {
  antigravity_cli_missing: "Install the Antigravity CLI in provider settings to see limits.",
  antigravity_cli_unsupported: `Update Antigravity to ${MINIMUM_CLI_VERSION} or newer to see limits.`,
  antigravity_sign_in_required: "Sign in with Google to see Antigravity limits.",
  antigravity_oauth_required: "Antigravity limits require Google sign-in.",
  antigravity_usage_failed: "Could not read Antigravity limits. Refresh limits to try again.",
};

const AUTH_EXPIRED_MESSAGE =
  "Antigravity authentication expired or was revoked. Re-authenticate to refresh credentials.";

function unavailableLimits(
  checkedAt: string,
  diagnosticCode: keyof typeof DIAGNOSTIC_MESSAGES,
): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [],
    unavailable: {
      reason: diagnosticCode === "antigravity_usage_failed" ? "probeFailed" : "unsupported",
      diagnosticCode,
      message: DIAGNOSTIC_MESSAGES[diagnosticCode],
    },
  };
}

function authExpiredLimits(checkedAt: string): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [],
    unavailable: {
      reason: "probeFailed",
      message: AUTH_EXPIRED_MESSAGE,
    },
  };
}

const UsageOutput = Schema.Struct({
  status: Schema.Literal("SUCCESS"),
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(
            Schema.Array(
              Schema.Struct({
                id: Schema.String,
                name: Schema.optional(Schema.String),
                window: Schema.optional(Schema.String),
                remaining_fraction: Schema.optional(Schema.Number),
                reset_time: Schema.optional(Schema.String),
              }),
            ),
          ),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

const WINDOWS = new Map<
  string,
  {
    readonly kind: ServerProviderUsageWindow["kind"];
    readonly label: string;
    readonly mins: number;
  }
>([
  ["5h", { kind: "session", label: "5-hour", mins: 5 * 60 }],
  ["weekly", { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 }],
]);

async function computeAntigravityAccountFingerprint(rawToken: string): Promise<string | undefined> {
  const stableId = extractAntigravityStableAccountIdentifier(rawToken);
  if (stableId === undefined) return undefined;
  const bytes = new Uint8Array(
    await globalThis.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`antigravity-account\0${stableId}`),
    ),
  );
  return Hex.encode(bytes);
}

type AntigravityQuotaPool = "gemini" | "claude-gpt" | "other";

const GEMINI_POOL_PATTERN = /(?:^|[^a-z0-9])gemini(?:[^a-z0-9]|$)/i;
const CLAUDE_GPT_POOL_PATTERN =
  /(?:^|[^a-z0-9])(?:claude|gpt|3p|third[- _]?party|anthropic|openai)(?:[^a-z0-9]|$)/i;

function matchAntigravityQuotaPool(text: string): AntigravityQuotaPool | undefined {
  if (GEMINI_POOL_PATTERN.test(text)) return "gemini";
  if (CLAUDE_GPT_POOL_PATTERN.test(text)) return "claude-gpt";
  return undefined;
}

function resolveAntigravityQuotaPool(groupName: string, bucketId: string): AntigravityQuotaPool {
  return matchAntigravityQuotaPool(groupName) ?? matchAntigravityQuotaPool(bucketId) ?? "other";
}

function defaultGroupNameForPool(pool: AntigravityQuotaPool): string {
  switch (pool) {
    case "gemini":
      return "Gemini Models";
    case "claude-gpt":
      return "Claude and GPT models";
    case "other":
      return "Antigravity";
  }
}

function parseAntigravityVersion(output: string): string | null {
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

/**
 * Compares two SemVer strings with prerelease precedence: `1.5.28-rc.1 < 1.5.28`.
 */
function compareAntigravityVersions(left: string, right: string): number {
  const [leftCore = left, leftPre] = left.split("-", 2);
  const [rightCore = right, rightPre] = right.split("-", 2);
  const coreDiff = compareSemverVersions(leftCore, rightCore);
  if (coreDiff !== 0) return coreDiff;
  if (leftPre === undefined && rightPre === undefined) return 0;
  if (leftPre === undefined) return 1;
  if (rightPre === undefined) return -1;
  return leftPre.localeCompare(rightPre);
}

type AuthPrecheckOutcome = "authenticated" | "signInRequired" | "authExpired" | "transientError";

const SIGN_IN_REQUIRED_PATTERN =
  /(?:not logged in|not authenticated|please sign in|sign in required|logged out|no active (?:session|login|credentials)|unauthenticated)/i;
const SIGN_IN_REQUIRED_JSON_PATTERN = /"(?:loggedIn|logged_in|authenticated)"\s*:\s*false/i;
const AUTHENTICATED_SIGNAL_PATTERN =
  /(?:logged in|signed in|\bauthenticated\b|"(?:loggedIn|logged_in|authenticated)"\s*:\s*true|\bstatus\b\s*[:=]\s*["']?(?:ok|active|authenticated)["']?)/i;

function classifyAuthPrecheckResult(result: {
  readonly exitCode: number;
  readonly stdout: {
    readonly text: string;
    readonly truncated: boolean;
    readonly invalidUtf8: boolean;
  };
  readonly stderr: {
    readonly text: string;
    readonly truncated: boolean;
    readonly invalidUtf8: boolean;
  };
}): AuthPrecheckOutcome {
  if (
    result.stdout.truncated ||
    result.stdout.invalidUtf8 ||
    result.stderr.truncated ||
    result.stderr.invalidUtf8
  ) {
    return "transientError";
  }
  const stdoutText = result.stdout.text;
  const stderrText = result.stderr.text;
  if (result.exitCode === 0) {
    if (
      SIGN_IN_REQUIRED_PATTERN.test(stdoutText) ||
      SIGN_IN_REQUIRED_JSON_PATTERN.test(stdoutText)
    ) {
      return "signInRequired";
    }
    // Exit 0 with an explicit authenticated stdout signal is valid even if stderr logs benign token-refresh chatter.
    if (AUTHENTICATED_SIGNAL_PATTERN.test(stdoutText)) {
      return "authenticated";
    }
    return "transientError";
  }
  const combined = `${stdoutText}\n${stderrText}`;
  if (isProviderAuthExpiredMessage(combined)) {
    return "authExpired";
  }
  if (SIGN_IN_REQUIRED_PATTERN.test(combined) || SIGN_IN_REQUIRED_JSON_PATTERN.test(combined)) {
    return "signInRequired";
  }
  return "transientError";
}

function silentAgyEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  home: string,
  tempDirectory: string,
  caBundlePath: string | undefined,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  return {
    ...antigravityUsageEnvironment(baseEnv, home, tempDirectory, caBundlePath),
    BROWSER: "false",
    ...extraEnv,
  };
}

type PosixProcessGroupKiller = (pid: number, signal: NodeJS.Signals) => void;

const defaultPosixProcessGroupKiller: PosixProcessGroupKiller = (pid, signal) => {
  process.kill(-pid, signal);
};

function isSafeChildPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;
}

function terminatePosixProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
  killProcessGroup: PosixProcessGroupKiller = defaultPosixProcessGroupKiller,
): void {
  // Never signal pid <= 1 (kill(-1, ...) broadcasts to every user process), our own pid, or our parent.
  if (!isSafeChildPid(pid)) return;
  try {
    killProcessGroup(pid, signal);
  } catch {
    // Process group already exited or inaccessible; child.kill() handles single-process fallback.
  }
}

function usageOutputToLimits(
  decoded: typeof UsageOutput.Type,
  checkedAt: string,
  credentialFingerprint?: string,
): ServerProviderUsageLimits {
  const rawEntries: Array<{
    readonly rawId: string;
    readonly pool: AntigravityQuotaPool;
    readonly groupName: string;
    readonly bucket: NonNullable<(typeof decoded.command.data.groups)[number]["buckets"]>[number];
  }> = [];
  const rawIdPools = new Map<string, Set<AntigravityQuotaPool>>();

  for (const group of decoded.command.data.groups) {
    const rawGroupName = group.name?.trim().slice(0, 80) ?? "";
    for (const bucket of group.buckets ?? []) {
      const rawId = bucket.id.trim();
      const fraction = bucket.remaining_fraction;
      if (!rawId || fraction === undefined) continue;
      // Reject out-of-range or non-finite fractions as a transient probe failure so LKG is preserved.
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        return {
          ...unavailableLimits(checkedAt, "antigravity_usage_failed"),
          ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
        };
      }
      const pool = resolveAntigravityQuotaPool(rawGroupName, rawId);
      const groupName = rawGroupName || defaultGroupNameForPool(pool);
      rawEntries.push({ rawId, pool, groupName, bucket });
      let pools = rawIdPools.get(rawId);
      if (pools === undefined) {
        pools = new Set();
        rawIdPools.set(rawId, pools);
      }
      pools.add(pool);
    }
  }

  const windowsByPoolKey = new Map<string, ServerProviderUsageWindow>();
  const usedWindowIds = new Set<string>();
  for (const { rawId, pool, groupName, bucket } of rawEntries) {
    const fraction = bucket.remaining_fraction!;
    const window = WINDOWS.get(bucket.window ?? "");
    const reset = Option.getOrUndefined(DateTime.make(bucket.reset_time ?? ""));
    // The CLI reports the Unix epoch for a bucket whose window has never started.
    const resetsAt =
      reset !== undefined && DateTime.toEpochMillis(reset) > 0
        ? DateTime.formatIso(reset)
        : undefined;
    const bucketLabel = window?.label ?? (bucket.name?.trim().slice(0, 80) || "Quota");
    const poolKey = `${pool}\0${rawId}`;
    const hasCrossPoolCollision = (rawIdPools.get(rawId)?.size ?? 0) > 1;
    const candidateId = hasCrossPoolCollision ? `${pool}:${rawId}` : rawId;
    const id =
      !windowsByPoolKey.has(poolKey) && usedWindowIds.has(candidateId)
        ? `${pool}:${rawId}`
        : candidateId;
    usedWindowIds.add(id);
    windowsByPoolKey.set(poolKey, {
      id,
      kind: window?.kind ?? "other",
      label: `${groupName} · ${bucketLabel}`,
      usedPercent: clampPercent((1 - fraction) * 100),
      ...(window ? { windowDurationMins: window.mins } : {}),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  if (windowsByPoolKey.size > 0) {
    return {
      ...makeUsageLimits({ checkedAt, windows: windowsByPoolKey.values() }),
      ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
    };
  }
  return {
    ...unavailableLimits(checkedAt, "antigravity_usage_failed"),
    ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
  };
}

const removeAntigravityUsageCredentials = Effect.fn("AntigravityUsageLimits.removeCredentials")(
  function* (usageDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* Effect.promise(() => antigravityProfileRoot(path.dirname(usageDirectory)));
    if (root === undefined) return;
    const directory = yield* Effect.promise(() =>
      antigravityManagedPath(root, [path.basename(usageDirectory)], "directory"),
    );
    if (directory === undefined) return;
    const entries = yield* fs
      .readDirectoryEntries(usageDirectory)
      .pipe(Effect.orElseSucceed(() => []));
    for (const entry of entries) {
      if (entry.type !== "Directory" || !entry.name.startsWith("run-")) continue;
      yield* fs
        .remove(path.join(directory.path, entry.name, ".gemini"), {
          recursive: true,
          force: true,
        })
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not remove leftover Antigravity usage credentials."),
          ),
        );
    }
  },
);

export const sweepAntigravityUsageProfiles = Effect.fn("AntigravityUsageLimits.sweepProfiles")(
  function* (stateDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* Effect.promise(() => antigravityProfileRoot(stateDirectory));
    if (root === undefined) return;
    const staged = yield* Effect.promise(() =>
      antigravityManagedPath(root, ["antigravity-tmp"], "directory"),
    );
    if (staged === undefined) return;
    const entries = yield* fs
      .readDirectoryEntries(staged.path)
      .pipe(Effect.orElseSucceed(() => []));
    const directories = new Set<string>();
    for (const entry of entries) {
      if (entry.type !== "Directory") continue;
      const instanceDirectory = /^([a-f0-9]{12}-quota)(?:\.old-[a-z0-9]+)?$/iu.exec(
        entry.name,
      )?.[1];
      if (instanceDirectory === undefined) continue;
      const target = path.join(staged.path, entry.name);
      yield* removeAntigravityUsageCredentials(
        entry.name === instanceDirectory ? target : path.join(target, "runtime"),
      );
      directories.add(path.join(staged.path, instanceDirectory));
    }
    for (const directory of directories) {
      const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory);
      yield* Effect.forkScoped(removeRetired);
    }
  },
);

export type AntigravityUsageLimits = Pick<
  Effect.Success<ReturnType<typeof makeAntigravityUsageLimits>>,
  "get" | "changes" | "refresh" | "clear"
> & {
  readonly refreshPassive?: Effect.Effect<void>;
  readonly refreshOnDemand?: (options?: { readonly force?: boolean }) => Effect.Effect<void>;
};

export const makeAntigravityUsageLimits = Effect.fn("AntigravityUsageLimits.make")(
  function* (input: {
    readonly profileDirectory: string;
    readonly usageDirectory: string;
    readonly authMethod: AntigravitySettings["authMethod"];
    readonly environment: NodeJS.ProcessEnv;
    readonly quotaAllowed: Effect.Effect<boolean>;
    readonly executable: Effect.Effect<
      { readonly executablePath: string; readonly version: string | null },
      AntigravityInstallationError,
      Scope.Scope
    >;
    readonly withProcess?: AntigravityAuth["withProcess"];
    readonly minimumCliVersion?: string;
    readonly versionProbeTimeout?: Duration.Input;
    readonly authCheckTimeout?: Duration.Input;
    readonly probeTimeout?: Duration.Input;
    readonly killProcessGroup?: PosixProcessGroupKiller;
  }) {
    const minimumCliVersion = input.minimumCliVersion ?? MINIMUM_CLI_VERSION;
    const versionProbeTimeout = input.versionProbeTimeout ?? VERSION_PROBE_TIMEOUT;
    const authCheckTimeout = input.authCheckTimeout ?? AUTH_CHECK_TIMEOUT;
    const probeTimeout = input.probeTimeout ?? USAGE_PROBE_TIMEOUT;
    const killProcessGroup = input.killProcessGroup ?? defaultPosixProcessGroupKiller;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const lock = yield* Semaphore.make(1);
    const pending = yield* FiberHandle.make<void>();
    const watcher = yield* FiberHandle.make<void>();
    const snapshot = yield* SubscriptionRef.make<
      Pick<ServerProvider, "usageLimits" | "quotaDiagnostics"> | undefined
    >(undefined);
    const versionCache = new Map<
      string,
      { readonly version: string; readonly cachedAtMs: number }
    >();
    const resolveVersionCacheKey = Effect.fn("AntigravityUsageLimits.resolveVersionCacheKey")(
      function* (executablePath: string) {
        const canonical = yield* fs
          .realPath(executablePath)
          .pipe(Effect.orElseSucceed(() => executablePath));
        const mtimeMs = yield* fs.stat(canonical).pipe(
          Effect.map((info) =>
            Option.match(info.mtime, {
              onNone: () => "none",
              onSome: (date) => String(date.getTime()),
            }),
          ),
          Effect.orElseSucceed(() => "missing"),
        );
        return `${canonical}\0${mtimeMs}`;
      },
    );
    const cacheVersion = (key: string, version: string, nowMs: number) => {
      if (versionCache.has(key)) versionCache.delete(key);
      versionCache.set(key, { version, cachedAtMs: nowMs });
      while (versionCache.size > MAX_VERSION_CACHE_ENTRIES) {
        const oldest = versionCache.keys().next().value;
        if (oldest === undefined) break;
        versionCache.delete(oldest);
      }
    };
    let accountRevision = 0;
    let lastAttemptAt: number | undefined;
    let lastCredential: string | undefined;
    let lastBackgroundCredential: string | undefined;

    const runSilentAgyCommand = Effect.fn("AntigravityUsageLimits.runSilentAgyCommand")(
      function* (commandInput: {
        readonly executablePath: string;
        readonly args: ReadonlyArray<string>;
        readonly cwd: string;
        readonly tempDirectory: string;
        readonly caBundlePath: string | undefined;
        readonly extraEnv?: Readonly<Record<string, string>>;
        readonly maxStdoutBytes?: number;
        readonly maxStderrBytes?: number;
      }) {
        const child = yield* spawner.spawn(
          ChildProcess.make(commandInput.executablePath, [...commandInput.args], {
            cwd: commandInput.cwd,
            env: silentAgyEnvironment(
              input.environment,
              commandInput.cwd,
              commandInput.tempDirectory,
              commandInput.caBundlePath,
              commandInput.extraEnv,
            ),
            extendEnv: false,
            shell: false,
            // Closed-pipe stdin: never pass "ignore" (/dev/null), which Go's runtime treats as a char device.
            stdin: "pipe",
            detached: platform !== "win32",
            forceKillAfter: "1 second",
          }),
        );
        let exited = false;
        const childPid = Number(child.pid);
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (exited || !isSafeChildPid(childPid)) return;
            const running = yield* child.isRunning.pipe(Effect.orElseSucceed(() => false));
            if (!running) return;
            if (platform !== "win32") {
              terminatePosixProcessGroup(childPid, "SIGTERM", killProcessGroup);
            }
            // Single authoritative teardown path: child.kill waits and escalates to SIGKILL without
            // issuing a second raw PGID SIGKILL after the OS may have reaped and recycled the PGID.
            yield* child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore);
          }),
        );
        // Immediately close stdin write end so the child sees a closed pipe (EOF) on fd 0.
        yield* Stream.empty.pipe(Stream.run(child.stdin), Effect.ignore);
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: child.stdout,
              maxBytes: commandInput.maxStdoutBytes ?? 256 * 1024,
            }),
            collectUint8StreamText({
              stream: child.stderr,
              maxBytes: commandInput.maxStderrBytes ?? 16 * 1024,
            }),
            child.exitCode.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  exited = true;
                }),
              ),
            ),
          ],
          { concurrency: "unbounded" },
        );
        return { stdout, stderr, exitCode: Number(exitCode) };
      },
      Effect.scoped,
    );

    const remove = (target: string, recursive = false) =>
      fs.remove(target, { recursive, force: true }).pipe(
        Effect.retry({
          times: platform === "win32" ? 8 : 0,
          schedule: Schedule.spaced("250 millis"),
        }),
        Effect.catch(() =>
          Effect.logWarning("Could not remove the temporary Antigravity usage profile."),
        ),
      );
    const unavailable = (code: keyof typeof DIAGNOSTIC_MESSAGES) =>
      DateTime.now.pipe(Effect.map((now) => unavailableLimits(DateTime.formatIso(now), code)));
    const managedCredential = Effect.promise(async () => {
      const root = await antigravityProfileRoot(input.profileDirectory);
      return root === undefined
        ? undefined
        : antigravityManagedPath(root, ["antigravity-acp", OAUTH_TOKEN_FILE], "file");
    });
    const credentialIdentity = (
      credential: NonNullable<Effect.Success<typeof managedCredential>>,
    ) =>
      `${credential.info.dev}:${credential.info.ino}:${credential.info.mtimeMs}:${credential.info.size}`;

    const clear = Effect.fn("AntigravityUsageLimits.clear")(function* (
      expectedCredential?: string,
    ) {
      yield* lock.withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (expectedCredential !== undefined && lastCredential !== expectedCredential) return;
            accountRevision += 1;
            yield* SubscriptionRef.set(snapshot, undefined);
            yield* FiberHandle.clear(pending);
            lastAttemptAt = undefined;
            lastCredential = undefined;
            lastBackgroundCredential = undefined;
          }),
        ),
      );
    });
    const onCredentialChange = Effect.fn("AntigravityUsageLimits.onCredentialChange")(function* () {
      const before = lastCredential;
      if (before === undefined || !(yield* input.quotaAllowed)) return;
      const latest = yield* managedCredential;
      if (latest === undefined || credentialIdentity(latest) !== before) yield* clear(before);
    });

    const read = Effect.fn("AntigravityUsageLimits.read")(
      function* () {
        if (!(yield* input.quotaAllowed)) return undefined;
        if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
          return yield* unavailable("antigravity_oauth_required");
        }
        const executable = Option.getOrUndefined(yield* Effect.option(input.executable));
        if (executable === undefined) return yield* unavailable("antigravity_cli_missing");
        if (
          executable.version !== null &&
          compareAntigravityVersions(executable.version, minimumCliVersion) < 0
        ) {
          return yield* unavailable("antigravity_cli_unsupported");
        }
        const credential = yield* managedCredential;
        if (credential === undefined) return yield* unavailable("antigravity_sign_in_required");
        if (credential.info.size > 64 * 1024) return yield* unavailable("antigravity_usage_failed");
        const identity = credentialIdentity(credential);
        if (lastCredential !== undefined && lastCredential !== identity) {
          yield* SubscriptionRef.set(snapshot, undefined);
        }
        lastCredential = identity;
        yield* FiberHandle.run(
          watcher,
          fs.watch(path.dirname(credential.path)).pipe(
            Stream.filter((event) => path.basename(event.path) === OAUTH_TOKEN_FILE),
            Stream.runForEach(onCredentialChange),
            Effect.ignoreCause,
          ),
          { onlyIfMissing: true },
        );
        const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
        yield* fs.makeDirectory(input.usageDirectory, { recursive: true, mode: 0o700 });
        if (platform !== "win32") yield* fs.chmod(input.usageDirectory, 0o700);
        const home = yield* Effect.acquireRelease(
          fs.makeTempDirectory({ directory: input.usageDirectory, prefix: "run-" }),
          (directory) => remove(directory, true),
        );
        const tokenDirectory = path.join(home, ".gemini", "antigravity-cli");
        const tokenPath = path.join(tokenDirectory, OAUTH_TOKEN_FILE);
        const tempDirectory = path.join(home, "tmp");
        yield* fs.makeDirectory(tempDirectory, { mode: 0o700 });
        yield* fs.makeDirectory(tokenDirectory, { recursive: true, mode: 0o700 });
        if (!(yield* input.quotaAllowed)) return undefined;
        yield* Effect.addFinalizer(() => remove(path.join(home, ".gemini"), true));
        yield* Effect.uninterruptible(
          fs
            .copyFile(credential.path, tokenPath)
            .pipe(Effect.andThen(platform === "win32" ? Effect.void : fs.chmod(tokenPath, 0o600))),
        );
        if (!(yield* input.quotaAllowed)) return undefined;
        let resolvedVersion: string | null = executable.version;
        const versionCacheKey = yield* resolveVersionCacheKey(executable.executablePath);
        const nowMs = yield* Clock.currentTimeMillis;
        if (resolvedVersion !== null) {
          cacheVersion(versionCacheKey, resolvedVersion, nowMs);
        } else {
          const cached = versionCache.get(versionCacheKey);
          if (cached !== undefined && nowMs - cached.cachedAtMs < VERSION_CACHE_TTL_MS) {
            resolvedVersion = cached.version;
          } else {
            if (cached !== undefined) versionCache.delete(versionCacheKey);
            const versionProbe = yield* runSilentAgyCommand({
              executablePath: executable.executablePath,
              args: ["--version"],
              cwd: home,
              tempDirectory,
              caBundlePath,
              maxStdoutBytes: 16 * 1024,
            }).pipe(Effect.timeout(versionProbeTimeout), Effect.option);
            if (
              Option.isNone(versionProbe) ||
              versionProbe.value.exitCode !== 0 ||
              versionProbe.value.stdout.truncated ||
              versionProbe.value.stdout.invalidUtf8
            ) {
              // Fail closed on version probe failure: preserve LKG and never cache null.
              return yield* unavailable("antigravity_usage_failed");
            }
            const parsedVersion = parseAntigravityVersion(
              `${versionProbe.value.stdout.text}\n${versionProbe.value.stderr.text}`,
            );
            if (parsedVersion === null) {
              return yield* unavailable("antigravity_usage_failed");
            }
            resolvedVersion = parsedVersion;
            cacheVersion(versionCacheKey, resolvedVersion, nowMs);
          }
        }
        if (compareAntigravityVersions(resolvedVersion, minimumCliVersion) < 0) {
          return yield* unavailable("antigravity_cli_unsupported");
        }
        const useLoginStatusPrecheck =
          compareAntigravityVersions(resolvedVersion, LOGIN_STATUS_MIN_VERSION) >= 0;
        const authPrecheck = yield* runSilentAgyCommand({
          executablePath: executable.executablePath,
          args: useLoginStatusPrecheck ? ["login", "--status"] : ["login"],
          cwd: home,
          tempDirectory,
          caBundlePath,
          ...(useLoginStatusPrecheck ? {} : { extraEnv: { AGY_CLI_CDE_AUTH_ACTION: "check" } }),
          maxStdoutBytes: 32 * 1024,
        }).pipe(Effect.timeout(authCheckTimeout));
        const checkedAtAfterPrecheck = DateTime.formatIso(yield* DateTime.now);
        const precheckOutcome = classifyAuthPrecheckResult(authPrecheck);
        if (precheckOutcome === "authExpired") {
          return authExpiredLimits(checkedAtAfterPrecheck);
        }
        if (precheckOutcome === "signInRequired") {
          return yield* unavailable("antigravity_sign_in_required");
        }
        if (precheckOutcome === "transientError") {
          return yield* unavailable("antigravity_usage_failed");
        }
        if (!(yield* input.quotaAllowed)) return undefined;
        const { stdout, stderr, exitCode } = yield* runSilentAgyCommand({
          executablePath: executable.executablePath,
          args: ["usage", "--json"],
          cwd: home,
          tempDirectory,
          caBundlePath,
        });
        // Derive the fingerprint from the isolated token copy the child process actually used.
        const credentialFingerprint = yield* fs.readFileString(tokenPath).pipe(
          Effect.flatMap((raw) => Effect.promise(() => computeAntigravityAccountFingerprint(raw))),
          Effect.orElseSucceed(() => undefined),
        );
        const latest = yield* managedCredential;
        if (latest === undefined || credentialIdentity(latest) !== identity) {
          yield* SubscriptionRef.set(snapshot, undefined);
          return undefined;
        }
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        if (exitCode === 0 && !stdout.truncated && !stdout.invalidUtf8) {
          const decoded = decodeUsageOutput(stdout.text);
          if (Option.isSome(decoded)) {
            return usageOutputToLimits(decoded.value, checkedAt, credentialFingerprint);
          }
        }
        if (isProviderAuthExpiredMessage(stderr.text)) {
          return authExpiredLimits(checkedAt);
        }
        if (/please sign in|not authenticated/i.test(stderr.text)) {
          return yield* unavailable("antigravity_sign_in_required");
        }
        if (
          /unexpected argument ["']usage["']|unknown (?:command|subcommand)[^\n]*\busage\b/i.test(
            stderr.text,
          )
        ) {
          return yield* unavailable("antigravity_cli_unsupported");
        }
        return yield* unavailable("antigravity_usage_failed");
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.scoped,
      Effect.timeout(probeTimeout),
      Effect.catch(() => unavailable("antigravity_usage_failed")),
    );

    const readWithAuth = input.withProcess
      ? input.withProcess(Effect.void, read()).pipe(
          Effect.scoped,
          Effect.orElseSucceed(() => undefined),
        )
      : read();

    const refresh = Effect.fn("AntigravityUsageLimits.refresh")(function* (
      background: boolean,
      options?: { readonly force?: boolean },
    ) {
      const fiber = yield* lock.withPermit(
        Effect.gen(function* () {
          if (!(yield* input.quotaAllowed)) return undefined;
          const current = yield* FiberHandle.get(pending);
          if (Option.isSome(current)) return current.value;
          const now = yield* Clock.currentTimeMillis;
          if (background && options?.force !== true) {
            // Stop periodic background polling for idle accounts: probe at most once per credential generation.
            const credential = yield* managedCredential;
            const currentIdentity = credential === undefined ? "" : credentialIdentity(credential);
            if (
              lastAttemptAt !== undefined &&
              (lastBackgroundCredential === currentIdentity ||
                (lastCredential !== undefined && lastCredential === currentIdentity))
            ) {
              return undefined;
            }
            lastBackgroundCredential = currentIdentity;
          } else if (
            options?.force !== true &&
            lastAttemptAt !== undefined &&
            now - lastAttemptAt < ON_DEMAND_COOLDOWN_MS
          ) {
            return undefined;
          }
          const revision = accountRevision;
          return yield* FiberHandle.run(
            pending,
            Effect.gen(function* () {
              const probed = yield* readWithAuth;
              if (probed === undefined || !(yield* input.quotaAllowed)) return;
              lastAttemptAt = now;
              yield* SubscriptionRef.updateSome(snapshot, (previous) => {
                if (revision !== accountRevision) return Option.none();
                const failureStatus = probed.unavailable?.reason;
                const lastSuccessAt = failureStatus
                  ? previous?.quotaDiagnostics?.lastSuccessAt
                  : probed.checkedAt;
                const isAuthExpired =
                  probed.unavailable?.reason === "probeFailed" &&
                  isProviderAuthExpiredMessage(probed.unavailable.message);
                return Option.some({
                  // Do not let cached windows mask a revoked/expired credential failure.
                  usageLimits: isAuthExpired
                    ? probed
                    : resolveUsageLimitsAfterProbe({
                        published: previous?.usageLimits,
                        probed,
                      }),
                  quotaDiagnostics: {
                    ...(lastSuccessAt === undefined ? {} : { lastSuccessAt }),
                    ...(failureStatus === undefined ? {} : { failureStatus }),
                  },
                });
              });
            }),
            { startImmediately: false },
          );
        }),
      );
      if (!background && fiber !== undefined) yield* Fiber.await(fiber);
    });

    yield* Effect.addFinalizer(() => clear());

    return {
      get: input.quotaAllowed.pipe(
        Effect.flatMap((allowed) => (allowed ? SubscriptionRef.get(snapshot) : Effect.undefined)),
      ),
      changes: SubscriptionRef.changes(snapshot),
      refresh,
      refreshPassive: refresh(false),
      refreshOnDemand: (options?: { readonly force?: boolean }) => refresh(false, options),
      clear: clear(),
    };
  },
);
