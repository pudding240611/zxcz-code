import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { withProviderPrivacyDefaults } from "@t3tools/provider-core/server/instanceEnvironment";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

describe("resolveOpenCodeServerPassword", () => {
  it("uses the settings password when local settings and environment differ", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        {
          external: false,
          serverPassword: "settings-password",
          environment: { OPENCODE_SERVER_PASSWORD: "environment-password" },
        },
        {},
      ),
    ).toBe("settings-password");
  });

  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

describe("child environment", () => {
  it.effect.each([
    { operation: "server", configured: false },
    { operation: "server", configured: true },
    { operation: "command", configured: false },
    { operation: "command", configured: true },
  ] as const)(
    "sanitizes $operation environment (configured: $configured)",
    ({ operation, configured }) =>
      Effect.gen(function* () {
        const host = {
          PATH: "/fixture/bin",
          HOME: "/fixture/home",
          T3CODE_TELEMETRY_KEY: "host-only",
          T3CODE_OTLP_HEADERS: "host-only",
          OTEL_EXPORTER_OTLP_HEADERS: "host-only",
          ANTHROPIC_API_KEY: "host-only",
          OTHER_SECRET: "host-only",
          OPENCODE_CONFIG_CONTENT: '{"theme":"fixture"}',
        };
        const explicit = {
          T3CODE_TELEMETRY_KEY: "instance-only",
          OTEL_EXPORTER_OTLP_HEADERS: "instance-only",
          ANTHROPIC_API_KEY: "instance-only",
        };
        let spawned = 0;
        const spawner = ChildProcessSpawner.make((command) => {
          expect(ChildProcess.isStandardCommand(command)).toBe(true);
          if (ChildProcess.isStandardCommand(command)) {
            expect(command.options.extendEnv).toBe(false);
            expect(command.options.env).toEqual(
              withProviderPrivacyDefaults(
                "opencode",
                {
                  ...(configured
                    ? explicit
                    : {
                        PATH: host.PATH,
                        HOME: host.HOME,
                        OPENCODE_CONFIG_CONTENT: host.OPENCODE_CONFIG_CONTENT,
                      }),
                  ...(operation === "server"
                    ? {
                        OPENCODE_SERVER_PASSWORD: "fixture-server-password",
                        OPENCODE_CONFIG_CONTENT: configured ? "{}" : host.OPENCODE_CONFIG_CONTENT,
                      }
                    : {}),
                },
                "linux",
              ),
            );
          }
          spawned += 1;
          return Effect.die("fixture stopped at process boundary");
        });
        const input = {
          binaryPath: "/fixture/opencode",
          ...(configured ? { environment: explicit } : {}),
        };
        yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
          Effect.flatMap((runtime) =>
            operation === "server"
              ? Effect.asVoid(
                  runtime.startOpenCodeServerProcess({
                    ...input,
                    directory: "/fixture/workspace",
                    port: 4096,
                    serverPassword: "fixture-server-password",
                  }),
                )
              : Effect.asVoid(runtime.runOpenCodeCommand({ ...input, args: ["--version"] })),
          ),
          Effect.exit,
          Effect.provide(OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest))),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Environment, host),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        expect(spawned).toBe(1);
      }).pipe(Effect.scoped),
  );
});

describe("startOpenCodeServerProcess", () => {
  it.effect("gives a server started without a configured password a generated one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-password-" });
      const binaryPath = path.join(tempDir, "opencode");
      const receivedPath = path.join(tempDir, "received");
      yield* fs.writeFileString(
        binaryPath,
        [
          "#!/bin/sh",
          `printf %s "$OPENCODE_SERVER_PASSWORD" > "${receivedPath}"`,
          'echo "opencode server listening on http://127.0.0.1:4096"',
          "",
        ].join("\n"),
      );
      yield* fs.chmod(binaryPath, 0o755);

      const server = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({
            binaryPath,
            directory: tempDir,
            port: 4096,
            environment: { PATH: process.env.PATH, OPENCODE_SERVER_PASSWORD: "" },
            verify: () => Effect.succeed("1.0.0"),
          }),
        ),
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(
              Layer.succeed(
                OpenCodeServerLedger.OpenCodeServerLedger,
                OpenCodeServerLedger.OpenCodeServerLedger.of({
                  track: () => Effect.succeed(Effect.void),
                }),
              ),
            ),
          ),
        ),
      );

      expect(server.serverPassword).toMatch(/^[\w-]{43}$/);
      expect(yield* fs.readFileString(receivedPath)).toBe(server.serverPassword);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
