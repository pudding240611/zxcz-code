// @effect-diagnostics-next-line nodeBuiltinImport:off -- POSIX quota probes own the native child lifecycle.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Defer signaling until native exit callbacks have run.
import * as NodeTimers from "node:timers";
import * as NodeUtil from "node:util";

import * as NodeStream from "@effect/platform-node/NodeStream";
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
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { assertUnambiguousJson } from "../strictJson.ts";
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
const ACCOUNT_VERIFICATION_REQUIRED = "antigravity_account_verification_required";
const ACCOUNT_VERIFICATION_PATTERN = /verify your account(?: in your browser)? to continue/i;
// The second group catches an unbroken next line: a hard-wrapped link whose first part must not be published.
const ACCOUNT_VERIFICATION_LINK_PATTERN =
  /verify your account(?: in your browser)? to continue:\s*([^\r\n]+)(?:\r?\n(\S+)[ \t]*(?:\r?\n|$))?/i;
const ACCOUNT_VERIFICATION_ORIGINS = new Set([
  "https://accounts.google.com",
  "https://myaccount.google.com",
]);

const DIAGNOSTIC_MESSAGES = {
  antigravity_cli_missing: "Install the Antigravity CLI in provider settings to see limits.",
  antigravity_cli_unsupported: `Update Antigravity to ${MINIMUM_CLI_VERSION} or newer to see limits.`,
  antigravity_sign_in_required: "Sign in with Google to see Antigravity limits.",
  antigravity_oauth_required: "Antigravity limits require Google sign-in.",
  antigravity_usage_failed: "Could not read Antigravity limits. Refresh limits to try again.",
  [ACCOUNT_VERIFICATION_REQUIRED]:
    "Google requires account verification for Antigravity. Verify your account in your browser, then refresh limits.",
};

const AUTH_EXPIRED_MESSAGE =
  "Antigravity authentication expired or was revoked. Re-authenticate to refresh credentials.";

function unavailableLimits(
  checkedAt: string,
  diagnosticCode: keyof typeof DIAGNOSTIC_MESSAGES,
  actionUrl?: string,
): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [],
    unavailable: {
      reason:
        diagnosticCode === "antigravity_usage_failed" ||
        diagnosticCode === ACCOUNT_VERIFICATION_REQUIRED
          ? "probeFailed"
          : "unsupported",
      diagnosticCode,
      message: DIAGNOSTIC_MESSAGES[diagnosticCode],
      ...(actionUrl ? { actionUrl } : {}),
    },
  };
}

interface ProbeOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly invalidUtf8: boolean;
}

function accountVerificationLink(output: ProbeOutput): string | undefined {
  if (output.truncated || output.invalidUtf8) return undefined;
  const match = ACCOUNT_VERIFICATION_LINK_PATTERN.exec(output.text);
  const candidate = match?.[1]?.trim();
  if (
    !candidate ||
    match?.[2] !== undefined ||
    candidate.length > 16_384 ||
    !/^https:\/\//i.test(candidate) ||
    /[\s\\]/u.test(candidate)
  ) {
    return undefined;
  }
  const url = URL.parse(candidate);
  return url && ACCOUNT_VERIFICATION_ORIGINS.has(url.origin) && !url.username && !url.password
    ? candidate
    : undefined;
}

function accountVerificationLimits(
  checkedAt: string,
  ...rawOutputs: ReadonlyArray<ProbeOutput>
): ServerProviderUsageLimits | undefined {
  const outputs = rawOutputs.map((output) => ({
    ...output,
    text: NodeUtil.stripVTControlCharacters(output.text),
  }));
  if (!outputs.some(({ text }) => ACCOUNT_VERIFICATION_PATTERN.test(text))) return undefined;
  return unavailableLimits(
    checkedAt,
    ACCOUNT_VERIFICATION_REQUIRED,
    outputs.map(accountVerificationLink).find((link) => link !== undefined),
  );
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
  const match =
    /(?:^|[^\w.+-])v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w.+-])/.exec(
      output,
    );
  return match?.[1] ?? null;
}

type AuthPrecheckOutcome = "authenticated" | "signInRequired" | "authExpired" | "transientError";

const SIGN_IN_REQUIRED_PATTERN =
  /(?:not logged in|not authenticated|please sign in|sign in required|logged out|no active (?:session|login|credentials)|unauthenticated)/i;
const SIGN_IN_REQUIRED_JSON_PATTERN = /"(?:loggedIn|logged_in|authenticated)"\s*:\s*false/i;
const AUTHENTICATED_TEXT_PATTERN = /^(?:logged in|signed in|authenticated)(?: as [^\r\n]+)?[.!]?$/i;
const decodeAuthStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      authenticated: Schema.optional(Schema.Boolean),
      loggedIn: Schema.optional(Schema.Boolean),
      logged_in: Schema.optional(Schema.Boolean),
    }),
  ),
);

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
    const text = stdoutText.trim();
    if (text.startsWith("{")) {
      try {
        assertUnambiguousJson(text);
      } catch {
        return "transientError";
      }
      const status = Option.getOrUndefined(decodeAuthStatus(text));
      if (
        status?.authenticated === false ||
        status?.loggedIn === false ||
        status?.logged_in === false
      ) {
        return "signInRequired";
      }
      return status?.authenticated === true ? "authenticated" : "transientError";
    }
    if (SIGN_IN_REQUIRED_PATTERN.test(text)) return "signInRequired";
    // Benign token refresh logs on stderr do not override a positive stdout status.
    return AUTHENTICATED_TEXT_PATTERN.test(text) ? "authenticated" : "transientError";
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
  // A negated PID of 1 broadcasts the signal beyond the child process group.
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;
}

class SilentAgyProcessError extends Schema.TaggedError<SilentAgyProcessError>()(
  "SilentAgyProcessError",
  { cause: Schema.Defect() },
) {}

const silentAgyProcessError = (cause: unknown) => new SilentAgyProcessError({ cause });

function signalProcessGroup(killProcessGroup: PosixProcessGroupKiller, pid: number): boolean {
  try {
    killProcessGroup(pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

type SpawnSilentProcess = (
  executablePath: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnOptionsWithoutStdio,
) => NodeChildProcess.ChildProcessWithoutNullStreams;

function usageOutputToLimits(
  decoded: typeof UsageOutput.Type,
  checkedAt: string,
  credentialFingerprint?: string,
): ServerProviderUsageLimits {
  const rawEntries: Array<{
    readonly rawId: string;
    readonly pool: AntigravityQuotaPool;
    readonly groupName: string;
    readonly fraction: number;
    readonly bucket: NonNullable<(typeof decoded.command.data.groups)[number]["buckets"]>[number];
  }> = [];
  const rawIdPools = new Map<string, Set<AntigravityQuotaPool>>();

  for (const group of decoded.command.data.groups) {
    const rawGroupName = group.name?.trim().slice(0, 80) ?? "";
    for (const bucket of group.buckets ?? []) {
      const rawId = bucket.id.trim();
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined) continue;
      // Reject out-of-range or non-finite fractions as a transient probe failure so LKG is preserved.
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        return {
          ...unavailableLimits(checkedAt, "antigravity_usage_failed"),
          ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
        };
      }
      if (!rawId) continue;
      const pool = resolveAntigravityQuotaPool(rawGroupName, rawId);
      const groupName = rawGroupName || defaultGroupNameForPool(pool);
      rawEntries.push({ rawId, pool, groupName, fraction, bucket });
      let pools = rawIdPools.get(rawId);
      if (pools === undefined) {
        pools = new Set();
        rawIdPools.set(rawId, pools);
      }
      pools.add(pool);
    }
  }

  // Reserve cross-pool IDs before assigning any literal vendor IDs.
  const scopedWindowIds = new Set<string>();
  for (const [rawId, pools] of rawIdPools) {
    if (pools.size > 1) {
      for (const pool of pools) scopedWindowIds.add(`${pool}:${rawId}`);
    }
  }
  const windowsByPoolKey = new Map<string, ServerProviderUsageWindow>();
  const usedWindowIds = new Set<string>();
  for (const { rawId, pool, groupName, fraction, bucket } of rawEntries) {
    const window = WINDOWS.get(bucket.window ?? "");
    const reset = Option.getOrUndefined(DateTime.make(bucket.reset_time ?? ""));
    // The CLI reports the Unix epoch for a bucket whose window has never started.
    const resetsAt =
      reset !== undefined && DateTime.toEpochMillis(reset) > 0
        ? DateTime.formatIso(reset)
        : undefined;
    const bucketLabel = window?.label ?? (bucket.name?.trim().slice(0, 80) || "Quota");
    const poolKey = `${pool}\0${rawId}`;
    let id = windowsByPoolKey.get(poolKey)?.id;
    if (id === undefined) {
      if ((rawIdPools.get(rawId)?.size ?? 0) > 1) {
        id = `${pool}:${rawId}`;
      } else {
        id = rawId;
        if (scopedWindowIds.has(id)) {
          do {
            id = `${pool}:${id}`;
          } while (scopedWindowIds.has(id) || rawIdPools.has(id) || usedWindowIds.has(id));
        }
      }
    }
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
    readonly spawnProcess?: SpawnSilentProcess;
  }) {
    const minimumCliVersion = input.minimumCliVersion ?? MINIMUM_CLI_VERSION;
    const versionProbeTimeout = input.versionProbeTimeout ?? VERSION_PROBE_TIMEOUT;
    const authCheckTimeout = input.authCheckTimeout ?? AUTH_CHECK_TIMEOUT;
    const probeTimeout = input.probeTimeout ?? USAGE_PROBE_TIMEOUT;
    const killProcessGroup = input.killProcessGroup ?? defaultPosixProcessGroupKiller;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawnProcess = input.spawnProcess ?? NodeChildProcess.spawn;
    const platform = yield* HostProcess.Platform;
    // Keep the platform spawner's Windows launch serialization and tree cleanup.
    const windowsSpawner =
      platform === "win32" && input.spawnProcess === undefined
        ? yield* ChildProcessSpawner.ChildProcessSpawner
        : undefined;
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

    const startOwnedProcess = Effect.fn("AntigravityUsageLimits.startOwnedProcess")(function* (
      executablePath: string,
      args: ReadonlyArray<string>,
      cwd: string,
      env: NodeJS.ProcessEnv,
    ) {
      const exited = yield* Deferred.make<number, SilentAgyProcessError>();
      const detached = platform !== "win32";
      const { child } = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const child = spawnProcess(executablePath, args, {
              cwd,
              env,
              shell: false,
              // Close the write end for EOF on a pipe. Go treats /dev/null as a character device.
              stdio: "pipe",
              detached,
            });
            let livePid = child.pid;
            const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
              // Invalidate the PGID on exit, since inherited output pipes can outlive the leader.
              livePid = undefined;
              Deferred.doneUnsafe(
                exited,
                code === null ? Effect.fail(silentAgyProcessError(signal)) : Effect.succeed(code),
              );
            };
            child.once("exit", onExit);
            child.once("close", onExit);
            child.on("error", (error) => {
              if (child.pid === undefined)
                Deferred.doneUnsafe(exited, Effect.fail(silentAgyProcessError(error)));
            });
            child.stdin.on("error", () => {});
            child.stdin.end();
            return {
              child,
              getLivePid: () => {
                if (
                  livePid === undefined ||
                  !isSafeChildPid(livePid) ||
                  child.exitCode !== null ||
                  child.signalCode !== null
                ) {
                  return undefined;
                }
                return livePid;
              },
            };
          },
          catch: silentAgyProcessError,
        }),
        ({ child, getLivePid }) =>
          Effect.gen(function* () {
            if (getLivePid() === undefined) return;
            // libuv can reap several children before delivering their JS exit callbacks.
            // Leave the current callback batch before checking the PGID and sending a signal.
            yield* Effect.promise(
              () => new Promise<void>((resolve) => NodeTimers.setImmediate(resolve)),
            );
            const signaled = yield* Effect.sync(() => {
              const pid = getLivePid();
              if (pid === undefined) return false;
              if (
                (!detached || !signalProcessGroup(killProcessGroup, pid)) &&
                getLivePid() !== undefined
              ) {
                child.kill("SIGTERM");
              }
              return true;
            });
            if (!signaled) return;
            const waitForExit = Deferred.await(exited).pipe(Effect.ignore);
            yield* waitForExit.pipe(Effect.timeoutOption("1 second"));
            if (getLivePid() !== undefined) {
              // Escalate only the leader after the one group signal.
              child.kill("SIGKILL");
              yield* waitForExit.pipe(Effect.timeoutOption("1 second"));
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                child.stdout.destroy();
                child.stderr.destroy();
              }),
            ),
          ),
      );
      return {
        stdout: NodeStream.fromReadable<Uint8Array, SilentAgyProcessError>({
          onError: silentAgyProcessError,
          evaluate: () => child.stdout,
        }),
        stderr: NodeStream.fromReadable<Uint8Array, SilentAgyProcessError>({
          onError: silentAgyProcessError,
          evaluate: () => child.stderr,
        }),
        exitCode: Deferred.await(exited),
      };
    });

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
        const { executablePath, args, cwd } = commandInput;
        const env = silentAgyEnvironment(
          input.environment,
          cwd,
          commandInput.tempDirectory,
          commandInput.caBundlePath,
          commandInput.extraEnv,
        );
        const child =
          windowsSpawner === undefined
            ? yield* startOwnedProcess(executablePath, args, cwd, env)
            : yield* windowsSpawner.spawn(
                ChildProcess.make(executablePath, [...args], {
                  cwd,
                  env,
                  extendEnv: false,
                  shell: false,
                  stdin: "pipe",
                  detached: false,
                  forceKillAfter: "1 second",
                }),
              );
        if ("stdin" in child) yield* Stream.empty.pipe(Stream.run(child.stdin), Effect.ignore);
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText<PlatformError.PlatformError | SilentAgyProcessError>({
              stream: child.stdout,
              maxBytes: commandInput.maxStdoutBytes ?? 256 * 1024,
            }),
            collectUint8StreamText<PlatformError.PlatformError | SilentAgyProcessError>({
              stream: child.stderr,
              maxBytes: commandInput.maxStderrBytes ?? 16 * 1024,
            }),
            child.exitCode,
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
          compareSemverVersions(executable.version, minimumCliVersion) < 0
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
              versionProbe.value.stdout.invalidUtf8 ||
              versionProbe.value.stderr.truncated ||
              versionProbe.value.stderr.invalidUtf8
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
        if (compareSemverVersions(resolvedVersion, minimumCliVersion) < 0) {
          return yield* unavailable("antigravity_cli_unsupported");
        }
        const useLoginStatusPrecheck =
          compareSemverVersions(resolvedVersion, LOGIN_STATUS_MIN_VERSION) >= 0;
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
        const verification =
          precheckOutcome === "authenticated" || precheckOutcome === "authExpired"
            ? undefined
            : accountVerificationLimits(
                checkedAtAfterPrecheck,
                authPrecheck.stderr,
                authPrecheck.stdout,
              );
        if (verification) {
          const latest = yield* managedCredential;
          if (latest === undefined || credentialIdentity(latest) !== identity) {
            yield* SubscriptionRef.set(snapshot, undefined);
            return undefined;
          }
          return verification;
        }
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
        const usageVerification = accountVerificationLimits(checkedAt, stderr, stdout);
        if (usageVerification) return usageVerification;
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
                const published = previous?.usageLimits;
                const verificationRequired =
                  probed.unavailable?.diagnosticCode === ACCOUNT_VERIFICATION_REQUIRED;
                const keepVerification =
                  probed.unavailable?.diagnosticCode === "antigravity_usage_failed" &&
                  published?.unavailable?.diagnosticCode === ACCOUNT_VERIFICATION_REQUIRED;
                const usageLimits =
                  isAuthExpired || verificationRequired
                    ? probed
                    : keepVerification
                      ? published
                      : resolveUsageLimitsAfterProbe({ published, probed });
                return Option.some({
                  usageLimits,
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
