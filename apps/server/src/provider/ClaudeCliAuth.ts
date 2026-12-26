import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { stripCliAnsi } from "./CodexCliAuth.ts";

export const CLAUDE_CLI_CLAUDEAI_METHOD_ID = "claude-cli-claudeai";
export const CLAUDE_CLI_CONSOLE_METHOD_ID = "claude-cli-console";
export const CLAUDE_AUTH_CODE_FIELD = "code";

const MAX_AUTHORIZATION_URL_LENGTH = 16_384;
const MAX_DIAGNOSTIC_CHARS = 8_192;
const AUTH_TIMEOUT_MS = 300_000;
const LOGOUT_TIMEOUT_MS = 30_000;
const DEFAULT_FORCE_KILL_AFTER: Duration.Input = "1 second";

const ALLOWED_CLAUDE_AUTH_ORIGINS: ReadonlySet<string> = new Set([
  "https://claude.ai",
  "https://platform.claude.com",
  "https://console.anthropic.com",
]);

const CLAUDE_AUTH_URL_PATTERN =
  /https:\/\/(?:claude\.ai|platform\.claude\.com|console\.anthropic\.com)\/oauth\/authorize\?[^\s"'<>)\]]+/gu;

// Require non-empty `code#state` with no whitespace or control characters (prevents stdin injection).
const CLAUDE_CODE_STATE_PATTERN =
  /^[^\s#\u0000-\u001f\u007f]{4,2048}#[^\s#\u0000-\u001f\u007f]{4,2048}$/u;

export function parseClaudeAuthorizationUrl(text: string): string | undefined {
  const cleaned = stripCliAnsi(text);
  for (const match of cleaned.matchAll(CLAUDE_AUTH_URL_PATTERN)) {
    const candidate = match[0].replace(/[.,;]+$/u, "");
    if (candidate.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/u.test(candidate)) continue;
    const url = URL.parse(candidate);
    if (
      url === null ||
      !ALLOWED_CLAUDE_AUTH_ORIGINS.has(url.origin) ||
      url.pathname !== "/oauth/authorize" ||
      url.search.length <= 1 ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== ""
    ) {
      continue;
    }
    return url.toString();
  }
  return undefined;
}

export function validateClaudeAuthCode(raw: string): string | undefined {
  const trimmed = raw.trim();
  return CLAUDE_CODE_STATE_PATTERN.test(trimmed) ? trimmed : undefined;
}

// Preserve the caller's CLAUDE_CONFIG_DIR semantics (unset for default instance so macOS Keychain
// matches the Agent SDK and status probes).
function buildClaudeCliAuthEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...rest } = baseEnv;
  return {
    ...rest,
    BROWSER: "echo",
    NO_COLOR: "1",
  };
}

function classifyClaudeCliError(diagnostics: string, operation: "start" | "logout"): string {
  const lower = stripCliAnsi(diagnostics).toLowerCase();
  if (
    lower.includes("wasn't accepted") ||
    lower.includes("not accepted") ||
    lower.includes("invalid_grant") ||
    lower.includes("expired")
  ) {
    return "That authentication code was not accepted or has expired. Start sign-in again to get a new code.";
  }
  if (lower.includes("access_denied") || lower.includes("declined")) {
    return "Claude sign-in was declined. Start sign-in again when you are ready.";
  }
  if (lower.includes("unknown command") && lower.includes("auth")) {
    return "This Claude CLI version does not support `claude auth login`. Update Claude Code and try again.";
  }
  if (operation === "logout") {
    return "Claude CLI sign-out failed. Try again.";
  }
  return "Claude CLI sign-in failed. Start sign-in again.";
}

function isSpawnNotFoundError(cause: unknown): boolean {
  if (cause === null || typeof cause !== "object") return false;
  if ("reason" in cause && cause.reason !== null && typeof cause.reason === "object") {
    const reason = cause.reason as { _tag?: string; cause?: { code?: string } };
    if (reason._tag === "NotFound") return true;
    if (reason.cause?.code === "ENOENT") return true;
  }
  if ("code" in cause && (cause as { code?: string }).code === "ENOENT") return true;
  return false;
}

const CLAUDE_CLI_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: CLAUDE_CLI_CLAUDEAI_METHOD_ID,
    name: "Sign in with Claude (subscription)",
    description: "Official Claude CLI browser OAuth for Claude Pro, Max, and Team subscriptions.",
    type: "agent",
  },
  {
    id: CLAUDE_CLI_CONSOLE_METHOD_ID,
    name: "Sign in with Anthropic Console",
    description: "Official Claude CLI browser OAuth for Anthropic Console API billing.",
    type: "agent",
  },
];

export interface ClaudeCliAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly configDir: string;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly getDisabledReason?: Effect.Effect<string | undefined>;
  readonly onAuthChanged: Effect.Effect<void>;
  readonly forceKillAfter?: Duration.Input;
  readonly timeoutMs?: number;
  readonly logoutTimeoutMs?: number;
}

export const makeClaudeCliAuth = Effect.fn("makeClaudeCliAuth")(function* (
  options: ClaudeCliAuthOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const forceKillAfter = options.forceKillAfter ?? DEFAULT_FORCE_KILL_AFTER;
  const canonicalConfigDir = yield* fileSystem
    .realPath(options.configDir)
    .pipe(Effect.orElseSucceed(() => options.configDir));
  const setupError = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: `claude-cli:${canonicalConfigDir}`,
    },
    methods: Effect.succeed(CLAUDE_CLI_AUTH_METHODS),
    defaultMethodId: CLAUDE_CLI_CLAUDEAI_METHOD_ID,
    timeoutMs: options.timeoutMs ?? AUTH_TIMEOUT_MS,
    logoutTimeoutMs: options.logoutTimeoutMs ?? LOGOUT_TIMEOUT_MS,
    onInvalidated: options.onAuthChanged,
    acquireAttempt: Effect.fn("ClaudeCliAuth.acquireAttempt")(function* () {
      const disabledReason = options.getDisabledReason
        ? yield* options.getDisabledReason
        : undefined;
      if (disabledReason) {
        return yield* setupError("start", disabledReason);
      }
    }),
    authenticate: Effect.fn("ClaudeCliAuth.authenticate")(function* (methodId, context) {
      yield* fileSystem
        .makeDirectory(options.configDir, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.mapError((cause) =>
            setupError(
              "start",
              "Could not prepare the Claude config directory for sign-in.",
              cause,
            ),
          ),
        );
      const env = buildClaudeCliAuthEnv(options.processEnv);
      const args = [
        "auth",
        "login",
        methodId === CLAUDE_CLI_CONSOLE_METHOD_ID ? "--console" : "--claudeai",
      ];
      const spawnCommand = yield* resolveSpawnCommand(options.binaryPath, args, { env });

      let spawned = false;
      let refreshed = false;
      let childSucceeded = false;

      yield* Effect.addFinalizer(() =>
        spawned && !refreshed
          ? options.onAuthChanged.pipe(Effect.ignoreCause({ log: true }))
          : Effect.void,
      );

      const child = yield* spawner
        .spawn(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            ...(options.cwd ? { cwd: options.cwd } : {}),
            env,
            extendEnv: false,
            shell: spawnCommand.shell,
            forceKillAfter,
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            setupError(
              "start",
              isSpawnNotFoundError(cause)
                ? `Could not start Claude CLI (${options.binaryPath}). Check Binary path in Settings → Providers → Claude.`
                : "Could not start Claude CLI sign-in. Try again.",
              cause,
            ),
          ),
        );
      spawned = true;

      let diagnostics = "";
      let authorizationUrl: string | undefined;
      let codeSubmitted = false;
      let stdinClosed = false;
      const submittedCode = yield* Deferred.make<string>();

      yield* Stream.fromEffect(Deferred.await(submittedCode)).pipe(
        Stream.map((code) => `${code}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ensuring(
          Effect.sync(() => {
            stdinClosed = true;
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );

      const appendDiagnostic = (chunk: string) => {
        if (diagnostics.length >= MAX_DIAGNOSTIC_CHARS) return;
        diagnostics += chunk.slice(0, MAX_DIAGNOSTIC_CHARS - diagnostics.length);
      };

      const publishUrlIfFound = Effect.fnUntraced(function* (segment: string) {
        if (authorizationUrl !== undefined) return;
        const found = parseClaudeAuthorizationUrl(segment);
        if (!found) return;
        authorizationUrl = found;
        yield* context.setInteraction(
          {
            type: "credentials",
            id: context.flowId,
            fields: [
              {
                name: CLAUDE_AUTH_CODE_FIELD,
                label: "Authentication code (code#state)",
                secret: false,
              },
            ],
          },
          Effect.fn("ClaudeCliAuth.submitCode")(function* (response) {
            if (childSucceeded) return;
            if (response.type !== "credentials") {
              return yield* setupError(
                "respond",
                "Paste the code#state string shown on the Claude sign-in page.",
              );
            }
            if (codeSubmitted) {
              return yield* setupError(
                "respond",
                "The authentication code was already submitted. Wait for Claude to finish.",
              );
            }
            if (stdinClosed) {
              return yield* setupError(
                "respond",
                "Claude CLI is no longer accepting a sign-in code. Start sign-in again.",
              );
            }
            const raw = response.values[CLAUDE_AUTH_CODE_FIELD] ?? "";
            const validated = validateClaudeAuthCode(raw);
            if (validated === undefined) {
              return yield* setupError(
                "respond",
                "Invalid code format. Paste the full code#state string displayed on the Claude sign-in page.",
              );
            }
            codeSubmitted = true;
            yield* Deferred.succeed(submittedCode, validated);
            yield* context.verifying;
          }),
          undefined,
          {
            authorizationUrl: found,
            message:
              "Open the Claude sign-in link in your browser, then paste the code#state string shown after authorizing.",
          },
        );
      });

      // Per-stream chunk scanner already covered by the enclosing ClaudeCliAuth.authenticate span.
      const scanStream = Effect.fnUntraced(function* (
        stream: ChildProcessSpawner.ChildProcessHandle["stdout"],
      ) {
        let pending = "";
        yield* stream.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              appendDiagnostic(chunk);
              if (authorizationUrl !== undefined) return;
              pending += chunk;
              const lines = pending.split(/\r?\n/u);
              // Keep the trailing fragment buffered so URLs split across chunks are not truncated.
              pending = lines.pop() ?? "";
              for (const line of lines) {
                yield* publishUrlIfFound(line);
                if (authorizationUrl !== undefined) return;
              }
              // Only inspect an unterminated line if whitespace follows a URL token, proving it ended.
              const terminatedMatch =
                /(https:\/\/(?:claude\.ai|platform\.claude\.com|console\.anthropic\.com)\/oauth\/authorize\?[^\s"'<>)\]]+)\s/u.exec(
                  stripCliAnsi(pending),
                );
              if (terminatedMatch?.[1]) {
                yield* publishUrlIfFound(terminatedMatch[1]);
                return;
              }
              if (pending.length > MAX_AUTHORIZATION_URL_LENGTH) {
                pending = pending.slice(-MAX_AUTHORIZATION_URL_LENGTH);
              }
            }),
          ),
          Effect.ignore,
        );
        if (authorizationUrl === undefined && pending.length > 0) {
          yield* publishUrlIfFound(pending);
        }
      });

      const outputFiber = yield* Effect.all([scanStream(child.stdout), scanStream(child.stderr)], {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.forkScoped);

      const exitCode = yield* child.exitCode.pipe(
        Effect.mapError((cause) =>
          setupError("start", "Claude CLI sign-in ended unexpectedly. Start sign-in again.", cause),
        ),
      );
      stdinClosed = true;
      yield* Fiber.await(outputFiber);

      if (Number(exitCode) !== 0) {
        return yield* setupError("start", classifyClaudeCliError(diagnostics, "start"));
      }

      childSucceeded = true;
      yield* context.verifying;
      refreshed = true;
      yield* options.onAuthChanged.pipe(Effect.ignoreCause({ log: true }));
    }),
    logout: Effect.gen(function* () {
      const disabledReason = options.getDisabledReason
        ? yield* options.getDisabledReason
        : undefined;
      if (disabledReason) {
        return yield* setupError("logout", disabledReason);
      }
      const env = buildClaudeCliAuthEnv(options.processEnv);
      const spawnCommand = yield* resolveSpawnCommand(options.binaryPath, ["auth", "logout"], {
        env,
      });
      let diagnostics = "";
      const exitCode = yield* Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner
            .spawn(
              ChildProcess.make(spawnCommand.command, spawnCommand.args, {
                ...(options.cwd ? { cwd: options.cwd } : {}),
                env,
                extendEnv: false,
                shell: spawnCommand.shell,
                forceKillAfter,
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                setupError(
                  "logout",
                  isSpawnNotFoundError(cause)
                    ? `Could not start Claude CLI (${options.binaryPath}). Check Binary path in Settings → Providers → Claude.`
                    : "Could not start Claude CLI sign-out. Try again.",
                  cause,
                ),
              ),
            );
          const collect = (stream: ChildProcessSpawner.ChildProcessHandle["stdout"]) =>
            stream.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) =>
                Effect.sync(() => {
                  if (diagnostics.length < MAX_DIAGNOSTIC_CHARS) {
                    diagnostics += chunk.slice(0, MAX_DIAGNOSTIC_CHARS - diagnostics.length);
                  }
                }),
              ),
              Effect.ignore,
            );
          const reader = yield* Effect.all([collect(child.stdout), collect(child.stderr)], {
            concurrency: "unbounded",
            discard: true,
          }).pipe(Effect.forkScoped);
          const code = yield* child.exitCode.pipe(
            Effect.mapError((cause) =>
              setupError("logout", "Claude CLI sign-out failed. Try again.", cause),
            ),
          );
          yield* Fiber.await(reader);
          return Number(code);
        }),
      );
      yield* options.onAuthChanged.pipe(Effect.ignoreCause({ log: true }));
      if (exitCode !== 0) {
        return yield* setupError("logout", classifyClaudeCliError(diagnostics, "logout"));
      }
      return "Signed out of Claude.";
    }).pipe(Effect.withSpan("ClaudeCliAuth.logout")),
  });

  return { controller, configDir: options.configDir };
});
