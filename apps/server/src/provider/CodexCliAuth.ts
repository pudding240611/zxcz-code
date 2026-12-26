// @effect-diagnostics nodeBuiltinImport:off - node:http sends the one-shot loopback callback with no proxy, auto-redirect, or response logging; node:net checks loopback port availability.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { oauthCallbackUrl, pastedUrl } from "@t3tools/shared/oauthCallback";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { codexAuthLaunchArgs } from "./codexLaunchArgs.ts";
import { materializeCodexShadowHome, type CodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

export const CODEX_CLI_BROWSER_METHOD_ID = "codex-cli-browser";
export const CODEX_CLI_DEVICE_AUTH_METHOD_ID = "codex-cli-device-auth";

const CODEX_CLI_CALLBACK_PORTS: ReadonlySet<number> = new Set([1455, 1457]);
const MAX_AUTHORIZATION_URL_LENGTH = 16_384;
const MAX_DIAGNOSTIC_CHARS = 8_192;
const AUTH_TIMEOUT_MS = 300_000;
const LOGOUT_TIMEOUT_MS = 30_000;
const CALLBACK_FORWARD_TIMEOUT_MS = 10_000;
const DEFAULT_FORCE_KILL_AFTER: Duration.Input = "1 second";
const PRIMARY_CODEX_LOGIN_PORT = 1455;

const checkLoopbackPortAvailable = (port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const server = NodeNet.createServer();
    server.unref();
    server.once("error", () => {
      server.close();
      resume(Effect.succeed(false));
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => resume(Effect.succeed(true)));
    });
    return Effect.sync(() => {
      server.close();
    });
  });

const ANSI_ESCAPE_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/gu;
const URL_TOKEN_PATTERN = /https:\/\/auth\.openai\.com\/[^\s"'<>)\]]+/gu;
const DEVICE_CODE_PATTERN = /^[A-Z0-9]{3,8}-[A-Z0-9]{3,8}$/u;

export function stripCliAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "");
}

export interface CodexPendingAuthorization {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly port: number;
  readonly state: string;
}

export interface CodexDeviceCodeInfo {
  readonly url: string;
  readonly userCode: string;
}

export interface CodexCliPortLock {
  readonly acquire: Effect.Effect<boolean>;
  readonly release: Effect.Effect<void>;
}

export function makeCodexCliPortLock(): CodexCliPortLock {
  let held = false;
  return {
    acquire: Effect.sync(() => {
      if (held) return false;
      held = true;
      return true;
    }),
    release: Effect.sync(() => {
      held = false;
    }),
  };
}

const defaultCodexCliPortLock = makeCodexCliPortLock();

export function parseCodexAuthorizationUrl(
  text: string,
  allowedPorts: ReadonlySet<number> = CODEX_CLI_CALLBACK_PORTS,
): CodexPendingAuthorization | undefined {
  const cleaned = stripCliAnsi(text);
  for (const match of cleaned.matchAll(URL_TOKEN_PATTERN)) {
    const candidate = match[0].replace(/[.,;]+$/u, "");
    if (candidate.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/u.test(candidate)) continue;
    const url = URL.parse(candidate);
    if (
      url === null ||
      url.origin !== "https://auth.openai.com" ||
      url.pathname !== "/oauth/authorize" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== ""
    ) {
      continue;
    }
    const responseTypes = url.searchParams.getAll("response_type");
    const states = url.searchParams.getAll("state");
    const redirectUris = url.searchParams.getAll("redirect_uri");
    const state = states[0];
    const redirectUri = redirectUris[0];
    if (
      responseTypes.length !== 1 ||
      responseTypes[0] !== "code" ||
      states.length !== 1 ||
      !state ||
      state.length > 512 ||
      /\s/u.test(state) ||
      redirectUris.length !== 1 ||
      !redirectUri
    ) {
      continue;
    }
    const redirect = URL.parse(redirectUri);
    const port = redirect ? Number(redirect.port) : NaN;
    if (
      redirect === null ||
      redirect.protocol !== "http:" ||
      (redirect.hostname !== "127.0.0.1" && redirect.hostname !== "localhost") ||
      redirect.pathname !== "/auth/callback" ||
      redirect.username !== "" ||
      redirect.password !== "" ||
      redirect.hash !== "" ||
      redirect.search !== "" ||
      !Number.isInteger(port) ||
      !allowedPorts.has(port)
    ) {
      continue;
    }
    return {
      authorizationUrl: url.toString(),
      redirectUri,
      port,
      state,
    };
  }
  return undefined;
}

export function parseCodexDeviceUrl(text: string): string | undefined {
  const cleaned = stripCliAnsi(text);
  for (const match of cleaned.matchAll(URL_TOKEN_PATTERN)) {
    const candidate = match[0].replace(/[.,;]+$/u, "");
    if (candidate.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/u.test(candidate)) continue;
    const url = URL.parse(candidate);
    if (
      url === null ||
      url.origin !== "https://auth.openai.com" ||
      !url.pathname.startsWith("/codex/device") ||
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

export function parseCodexDeviceUserCode(line: string): string | undefined {
  const trimmed = stripCliAnsi(line).trim();
  return DEVICE_CODE_PATTERN.test(trimmed) ? trimmed : undefined;
}

export const validateCodexCallbackUrl = Effect.fn("CodexCliAuth.validateCodexCallbackUrl")(
  function* (
    instanceId: ProviderInstanceId,
    pending: CodexPendingAuthorization,
    callbackUrl: string,
    allowedPorts: ReadonlySet<number> = CODEX_CLI_CALLBACK_PORTS,
  ) {
    const invalid = (detail: string) =>
      new ProviderSetupError({ instanceId, operation: "complete", detail });
    if (callbackUrl.length > MAX_AUTHORIZATION_URL_LENGTH) {
      return yield* invalid("The sign-in callback URL is too long.");
    }
    const parsed = yield* Effect.try({
      try: () => pastedUrl(callbackUrl, "http:"),
      catch: () =>
        invalid(
          `Paste the full http://localhost:${pending.port}/auth/callback?... URL from your browser.`,
        ),
    });
    const port = Number(parsed.port);
    if (
      parsed.protocol !== "http:" ||
      (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") ||
      !Number.isInteger(port) ||
      port !== pending.port ||
      !allowedPorts.has(port) ||
      parsed.pathname !== "/auth/callback"
    ) {
      return yield* invalid(
        `This redirect URL does not match the active Codex sign-in on localhost:${pending.port}.`,
      );
    }
    const expectedOriginRedirect = `http://${parsed.hostname}:${pending.port}/auth/callback`;
    return yield* Effect.try({
      try: () => oauthCallbackUrl(callbackUrl, expectedOriginRedirect, pending.state),
      catch: () =>
        invalid("This redirect URL does not belong to the active Codex sign-in. Start again."),
    });
  },
);

interface LoopbackResponse {
  readonly status: number;
  readonly location: string | undefined;
}

const sendLoopbackGet = (
  instanceId: ProviderInstanceId,
  port: number,
  requestPath: string,
): Effect.Effect<LoopbackResponse, ProviderSetupError> =>
  Effect.callback<LoopbackResponse, ProviderSetupError>((resume) => {
    const failed = () =>
      new ProviderSetupError({
        instanceId,
        operation: "complete",
        detail: "Could not deliver the sign-in callback to Codex CLI. Start sign-in again.",
      });
    let response: NodeHttp.IncomingMessage | undefined;
    const request = NodeHttp.request(
      {
        protocol: "http:",
        hostname: "127.0.0.1",
        port,
        path: requestPath,
        method: "GET",
        agent: false,
      },
      (incoming) => {
        response = incoming;
        const locationHeader = incoming.headers.location;
        const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
        incoming.once("error", () => resume(Effect.fail(failed())));
        incoming.once("end", () => {
          resume(
            Effect.succeed({
              status: incoming.statusCode ?? 0,
              location,
            }),
          );
        });
        incoming.resume();
      },
    );
    request.once("error", () => resume(Effect.fail(failed())));
    request.end();
    return Effect.sync(() => {
      request.destroy();
      response?.destroy();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: CALLBACK_FORWARD_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new ProviderSetupError({
            instanceId,
            operation: "complete",
            detail: "Delivering the sign-in callback to Codex CLI timed out. Start sign-in again.",
          }),
        ),
    }),
  );

/**
 * Codex 0.180+ responds to `/auth/callback` with a loopback 302 to `/success?...` (carrying an
 * id_token in query) and only exits after `/success` is fetched. Follow that single validated
 * loopback redirect strictly in memory without logging or exposing `Location`.
 */
export const forwardCodexCallback = Effect.fn("CodexCliAuth.forwardCodexCallback")(function* (
  instanceId: ProviderInstanceId,
  callback: URL,
  port: number,
) {
  const first = yield* sendLoopbackGet(instanceId, port, `${callback.pathname}${callback.search}`);
  if (first.status >= 200 && first.status < 300) {
    return;
  }
  if (
    first.status >= 300 &&
    first.status < 400 &&
    first.location !== undefined &&
    first.location.length <= MAX_AUTHORIZATION_URL_LENGTH
  ) {
    const base = `http://127.0.0.1:${port}`;
    const target = URL.parse(first.location, base);
    if (
      target !== null &&
      target.protocol === "http:" &&
      (target.hostname === "127.0.0.1" || target.hostname === "localhost") &&
      Number(target.port) === port &&
      target.pathname === "/success" &&
      target.username === "" &&
      target.password === ""
    ) {
      const second = yield* sendLoopbackGet(instanceId, port, `${target.pathname}${target.search}`);
      if (second.status >= 200 && second.status < 300) {
        return;
      }
    }
  }
  return yield* new ProviderSetupError({
    instanceId,
    operation: "complete",
    detail: "Codex CLI did not accept the sign-in callback. Start sign-in again.",
  });
});

function buildCodexCliAuthEnv(baseEnv: NodeJS.ProcessEnv, authHomePath: string): NodeJS.ProcessEnv {
  const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...rest } = baseEnv;
  return {
    ...rest,
    CODEX_HOME: authHomePath,
    BROWSER: "echo",
    NO_COLOR: "1",
  };
}

function classifyCodexCliError(
  diagnostics: string,
  methodId: string,
  operation: "start" | "logout",
): string {
  const lower = stripCliAnsi(diagnostics).toLowerCase();
  if (lower.includes("address already in use") || lower.includes("eaddrinuse")) {
    return "Port 1455 is already in use by another Codex sign-in on this machine. Finish or close it, or use device code sign-in.";
  }
  if (
    methodId === CODEX_CLI_DEVICE_AUTH_METHOD_ID &&
    lower.includes("device") &&
    (lower.includes("disabled") ||
      lower.includes("not enabled") ||
      lower.includes("forbidden") ||
      lower.includes("403"))
  ) {
    return "Device code sign-in is disabled for this workspace. Use Codex CLI browser sign-in instead.";
  }
  if (lower.includes("access_denied") || lower.includes("declined")) {
    return "Codex sign-in was declined. Start sign-in again when you are ready.";
  }
  if (operation === "logout") {
    return "Codex CLI sign-out failed. Try again.";
  }
  return "Codex CLI sign-in failed. Start sign-in again.";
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

const CODEX_CLI_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: CODEX_CLI_BROWSER_METHOD_ID,
    name: "Sign in with Codex CLI (browser)",
    description:
      "Official Codex CLI browser PKCE sign-in. Works on ChatGPT Team and Enterprise workspaces.",
    type: "agent",
  },
  {
    id: CODEX_CLI_DEVICE_AUTH_METHOD_ID,
    name: "Sign in with device code",
    description:
      "Official Codex CLI device-code sign-in (requires device code auth enabled on your workspace).",
    type: "agent",
  },
];

export interface CodexCliAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly homeLayout: CodexHomeLayout;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly launchArgs?: string;
  readonly cwd?: string;
  readonly getDisabledReason?: Effect.Effect<string | undefined>;
  readonly onAuthChanged: Effect.Effect<void>;
  readonly portLock?: CodexCliPortLock;
  readonly checkPortAvailable?: (port: number) => Effect.Effect<boolean>;
  readonly allowedCallbackPorts?: ReadonlySet<number>;
  readonly forwardCallback?: (
    instanceId: ProviderInstanceId,
    callback: URL,
    port: number,
  ) => Effect.Effect<void, ProviderSetupError>;
  readonly forceKillAfter?: Duration.Input;
  readonly timeoutMs?: number;
  readonly logoutTimeoutMs?: number;
}

export const makeCodexCliAuth = Effect.fn("makeCodexCliAuth")(function* (
  options: CodexCliAuthOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const authHomePath = options.homeLayout.effectiveHomePath ?? options.homeLayout.sharedHomePath;
  const canonicalHomePath = yield* fileSystem
    .realPath(authHomePath)
    .pipe(Effect.orElseSucceed(() => authHomePath));
  const portLock = options.portLock ?? defaultCodexCliPortLock;
  const checkPort = options.checkPortAvailable ?? checkLoopbackPortAvailable;
  const allowedPorts = options.allowedCallbackPorts ?? CODEX_CLI_CALLBACK_PORTS;
  const forward = options.forwardCallback ?? forwardCodexCallback;
  const forceKillAfter = options.forceKillAfter ?? DEFAULT_FORCE_KILL_AFTER;
  const sharedAuthArgs = codexAuthLaunchArgs(options.launchArgs);
  const setupError = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const ensureAuthHome = Effect.gen(function* () {
    if (options.homeLayout.mode === "authOverlay") {
      yield* materializeCodexShadowHome(options.homeLayout).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
        Effect.mapError((cause) => setupError("start", cause.message, cause)),
      );
    }
    yield* fileSystem
      .makeDirectory(authHomePath, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError((cause) =>
          setupError("start", "Could not prepare the Codex home directory for sign-in.", cause),
        ),
      );
  });

  const tightenAuthFilePermissions =
    platform === "win32"
      ? Effect.void
      : fileSystem.chmod(pathService.join(authHomePath, "auth.json"), 0o600).pipe(Effect.ignore);

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: `codex-cli:${canonicalHomePath}`,
    },
    methods: Effect.succeed(CODEX_CLI_AUTH_METHODS),
    defaultMethodId: CODEX_CLI_BROWSER_METHOD_ID,
    timeoutMs: options.timeoutMs ?? AUTH_TIMEOUT_MS,
    logoutTimeoutMs: options.logoutTimeoutMs ?? LOGOUT_TIMEOUT_MS,
    onInvalidated: options.onAuthChanged,
    acquireAttempt: Effect.fn("CodexCliAuth.acquireAttempt")(function* (methodId) {
      const disabledReason = options.getDisabledReason
        ? yield* options.getDisabledReason
        : undefined;
      if (disabledReason) {
        return yield* setupError("start", disabledReason);
      }
      if (methodId !== CODEX_CLI_BROWSER_METHOD_ID) return;
      const acquired = yield* Effect.acquireRelease(portLock.acquire, (ok) =>
        ok ? portLock.release : Effect.void,
      );
      if (!acquired) {
        return yield* setupError(
          "start",
          "Another Codex CLI browser sign-in is already in progress on port 1455. Finish or cancel it first.",
        );
      }
      if (!(yield* checkPort(PRIMARY_CODEX_LOGIN_PORT))) {
        return yield* setupError(
          "start",
          "Port 1455 is already in use by another Codex sign-in on this machine. Finish or close it, or use device code sign-in.",
        );
      }
    }),
    authenticate: Effect.fn("CodexCliAuth.authenticate")(function* (methodId, context) {
      yield* ensureAuthHome;
      const env = buildCodexCliAuthEnv(options.processEnv, authHomePath);
      const args = [
        "login",
        ...sharedAuthArgs,
        ...(methodId === CODEX_CLI_DEVICE_AUTH_METHOD_ID ? ["--device-auth"] : []),
      ];
      const spawnCommand = yield* resolveSpawnCommand(options.binaryPath, args, { env });

      let spawned = false;
      let refreshed = false;
      let childSucceeded = false;

      // Registered before spawn so LIFO teardown reaps the child first, then refreshes auth state.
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
                ? `Could not start Codex CLI (${options.binaryPath}). Check Binary path in Settings → Providers → Codex.`
                : "Could not start Codex CLI sign-in. Try again.",
              cause,
            ),
          ),
        );
      spawned = true;

      let diagnostics = "";
      let pendingBrowser: CodexPendingAuthorization | undefined;
      let callbackSent = false;
      let deviceUrl: string | undefined;
      let deviceCode: string | undefined;
      let devicePublished = false;
      const interactionReady = yield* Deferred.make<void>();

      const appendDiagnostic = (line: string) => {
        if (diagnostics.length >= MAX_DIAGNOSTIC_CHARS) return;
        diagnostics += `${line}\n`;
        if (diagnostics.length > MAX_DIAGNOSTIC_CHARS) {
          diagnostics = diagnostics.slice(0, MAX_DIAGNOSTIC_CHARS);
        }
      };

      const processLine = Effect.fnUntraced(function* (rawLine: string) {
        appendDiagnostic(rawLine);
        if (methodId === CODEX_CLI_BROWSER_METHOD_ID) {
          if (pendingBrowser) return;
          const parsed = parseCodexAuthorizationUrl(rawLine, allowedPorts);
          if (!parsed) return;
          pendingBrowser = parsed;
          yield* context.setInteraction(
            {
              type: "browser",
              id: context.flowId,
              url: parsed.authorizationUrl,
              requiresConsent: false,
              acceptsCallback: true,
            },
            undefined,
            Effect.fn("CodexCliAuth.completeCallback")(function* (callbackUrl) {
              if (childSucceeded) return;
              if (callbackSent) {
                return yield* setupError(
                  "complete",
                  "The sign-in callback was already sent. Wait for Codex to finish.",
                );
              }
              const validated = yield* validateCodexCallbackUrl(
                options.instanceId,
                parsed,
                callbackUrl,
                allowedPorts,
              );
              callbackSent = true;
              const forwarded = yield* forward(options.instanceId, validated, parsed.port).pipe(
                Effect.result,
              );
              if (forwarded._tag === "Failure") {
                if (childSucceeded) return;
                callbackSent = false;
                return yield* forwarded.failure;
              }
              yield* context.verifying;
            }),
            {
              message: `Open the sign-in page in your browser. If you are remote, paste the http://localhost:${parsed.port}/auth/callback?... URL below.`,
            },
          );
          yield* Deferred.succeed(interactionReady, undefined);
          return;
        }

        if (devicePublished) return;
        if (!deviceUrl) {
          deviceUrl = parseCodexDeviceUrl(rawLine);
        }
        if (!deviceCode) {
          deviceCode = parseCodexDeviceUserCode(rawLine);
        }
        if (deviceUrl && deviceCode) {
          devicePublished = true;
          yield* context.setInteraction(
            {
              type: "deviceCode",
              id: context.flowId,
              url: deviceUrl,
              userCode: deviceCode,
            },
            undefined,
            undefined,
            {
              message: "Open the sign-in page and enter the one-time code.",
            },
          );
          yield* Deferred.succeed(interactionReady, undefined);
        }
      });

      const readOutput = (stream: ChildProcessSpawner.ChildProcessHandle["stdout"]) =>
        stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach(processLine),
          Effect.ignore,
        );

      const outputFiber = yield* Effect.all([readOutput(child.stdout), readOutput(child.stderr)], {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.forkScoped);

      const exitCode = yield* child.exitCode.pipe(
        Effect.mapError((cause) =>
          setupError("start", "Codex CLI sign-in ended unexpectedly. Start sign-in again.", cause),
        ),
      );
      yield* Fiber.await(outputFiber);

      if (Number(exitCode) !== 0) {
        return yield* setupError("start", classifyCodexCliError(diagnostics, methodId, "start"));
      }

      childSucceeded = true;
      yield* context.verifying;
      yield* tightenAuthFilePermissions;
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
      const env = buildCodexCliAuthEnv(options.processEnv, authHomePath);
      const spawnCommand = yield* resolveSpawnCommand(
        options.binaryPath,
        ["logout", ...sharedAuthArgs],
        { env },
      );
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
                    ? `Could not start Codex CLI (${options.binaryPath}). Check Binary path in Settings → Providers → Codex.`
                    : "Could not start Codex CLI sign-out. Try again.",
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
              setupError("logout", "Codex CLI sign-out failed. Try again.", cause),
            ),
          );
          yield* Fiber.await(reader);
          return Number(code);
        }),
      );
      yield* options.onAuthChanged.pipe(Effect.ignoreCause({ log: true }));
      if (exitCode !== 0) {
        return yield* setupError(
          "logout",
          classifyCodexCliError(diagnostics, CODEX_CLI_BROWSER_METHOD_ID, "logout"),
        );
      }
      return "Signed out of Codex.";
    }).pipe(Effect.withSpan("CodexCliAuth.logout")),
  });

  return { controller, authHomePath };
});
