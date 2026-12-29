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
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Clock from "effect/Clock";
import * as Result from "effect/Result";
import * as DateTime from "effect/DateTime";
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
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { antigravityManagedPath, antigravityProfileRoot } from "./acp/AntigravityProfilePaths.ts";
import { retireAntigravityRuntimeTempDirs } from "./acp/AntigravitySessionFiles.ts";
import type { AntigravityAuth } from "./AntigravityAuth.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";
import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import { isProviderAuthExpiredMessage } from "./providerAuthExpiry.ts";

const MINIMUM_CLI_VERSION = "1.5.22";
const ON_DEMAND_COOLDOWN_MS = 30_000;
const OAUTH_TOKEN_FILE = "antigravity-oauth-token";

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

function extractJwtAccountClaim(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  const decoded = Base64Url.decodeString(parts[1]);
  if (!Result.isSuccess(decoded)) return undefined;
  try {
    const payload: unknown = JSON.parse(decoded.success);
    if (typeof payload !== "object" || payload === null) return undefined;
    const record = payload as Record<string, unknown>;
    if (typeof record.sub === "string" && record.sub.trim().length > 0) {
      return `sub:${record.sub.trim()}`;
    }
    if (typeof record.email === "string" && record.email.trim().length > 0) {
      return `email:${record.email.trim().toLowerCase()}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function extractStableAccountIdentifier(rawToken: string): string | undefined {
  const trimmed = rawToken.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
      const record = parsed as Record<string, unknown>;
      for (const jwtKey of ["id_token", "idToken"]) {
        if (typeof record[jwtKey] === "string") {
          const claim = extractJwtAccountClaim(record[jwtKey]);
          if (claim !== undefined) return claim;
        }
      }
      if (typeof record.sub === "string" && record.sub.trim().length > 0) {
        return `sub:${record.sub.trim()}`;
      }
      if (typeof record.email === "string" && record.email.trim().length > 0) {
        return `email:${record.email.trim().toLowerCase()}`;
      }
      for (const idKey of ["account_id", "accountId", "user_id", "userId"]) {
        if (typeof record[idKey] === "string" && record[idKey].trim().length > 0) {
          return `acct:${record[idKey].trim()}`;
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return extractJwtAccountClaim(trimmed);
}

async function computeAntigravityAccountFingerprint(rawToken: string): Promise<string | undefined> {
  const stableId = extractStableAccountIdentifier(rawToken);
  if (stableId === undefined) return undefined;
  const bytes = new Uint8Array(
    await globalThis.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`antigravity-account\0${stableId}`),
    ),
  );
  return Hex.encode(bytes);
}

function usageOutputToLimits(
  decoded: typeof UsageOutput.Type,
  checkedAt: string,
  credentialFingerprint?: string,
): ServerProviderUsageLimits {
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const group of decoded.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const id = bucket.id.trim();
      const fraction = bucket.remaining_fraction;
      if (!id || fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS.get(bucket.window ?? "");
      const reset = Option.getOrUndefined(DateTime.make(bucket.reset_time ?? ""));
      // The CLI reports the Unix epoch for a bucket whose window has never started.
      const resetsAt =
        reset !== undefined && DateTime.toEpochMillis(reset) > 0
          ? DateTime.formatIso(reset)
          : undefined;
      const groupName = group.name?.trim().slice(0, 80) || "Antigravity";
      const bucketLabel = window?.label ?? (bucket.name?.trim().slice(0, 80) || "Quota");
      windows.set(id, {
        id,
        kind: window?.kind ?? "other",
        label: `${groupName} · ${bucketLabel}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(window ? { windowDurationMins: window.mins } : {}),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
  }
  if (windows.size > 0) {
    return {
      ...makeUsageLimits({ checkedAt, windows: windows.values() }),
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
  }) {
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
    let accountRevision = 0;
    let lastAttemptAt: number | undefined;
    let lastCredential: string | undefined;
    let lastBackgroundCredential: string | undefined;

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
          compareSemverVersions(executable.version, MINIMUM_CLI_VERSION) < 0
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
        const child = yield* spawner.spawn(
          ChildProcess.make(executable.executablePath, ["usage", "--json"], {
            cwd: home,
            env: antigravityUsageEnvironment(input.environment, home, tempDirectory, caBundlePath),
            extendEnv: false,
            shell: false,
            stdin: "ignore",
            forceKillAfter: "1 second",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
            collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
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
        if (Number(exitCode) === 0 && !stdout.truncated && !stdout.invalidUtf8) {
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
      Effect.timeout("35 seconds"),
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
