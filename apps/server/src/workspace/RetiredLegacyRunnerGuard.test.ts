import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";
import { loadBindings, normalizedBinding, prepareRemote } from "./RemoteBinding.ts";
import {
  cleanupRetiredLegacyRunnerArtifacts,
  isRetiredLegacyRunnerProject,
} from "./RetiredLegacyRunnerGuard.ts";

const makeTestLayer = (baseDir: string) =>
  ServerConfig.layerTest(baseDir, { prefix: "retired-legacy-runner-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );

it.effect("detects projects recorded in leftover remote-workspace.json", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "retired-legacy-runner-" });

    yield* Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "remote-workspace.json"),
        JSON.stringify({
          url: "https://hub.example.test",
          projects: {
            "project-bound": "legacy-proj-1",
            "project-remote": {
              workspaceKind: "remote",
              backend: "mcp",
              mcpEndpoint: "http://127.0.0.1:18480/mcp",
              remoteProject: "agent:seattle:repo",
              runnerId: "seattle",
              access: "read-only",
            },
          },
        }),
      );

      const bindings = yield* loadBindings();
      assert.isTrue(isRetiredLegacyRunnerProject(bindings, ProjectId.make("project-bound")));
      assert.isFalse(isRetiredLegacyRunnerProject(bindings, ProjectId.make("project-native")));
      assert.isFalse(isRetiredLegacyRunnerProject(bindings, ProjectId.make("project-remote")));
      const binding = normalizedBinding(bindings["project-remote"]);
      assert.isDefined(binding);
      const placeholder = path.join(baseDir, ".zxcz-remote", "project-remote");
      yield* fs.makeDirectory(placeholder, { recursive: true });
      const attempt = prepareRemote(binding!, placeholder);
      const writable = yield* Effect.flip(attempt);
      assert.equal(writable._tag, "RemoteWorkspaceUnavailable");
      yield* fs.writeFileString(path.join(placeholder, ".env"), "example");
      yield* fs.chmod(placeholder, 0o555);
      const occupied = yield* Effect.flip(attempt).pipe(
        Effect.ensuring(fs.chmod(placeholder, 0o755).pipe(Effect.orDie)),
      );
      assert.equal(occupied._tag, "RemoteWorkspaceUnavailable");
    }).pipe(Effect.provide(makeTestLayer(baseDir)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "cleans retired credentials and runtime directories while keeping binding guard file",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "retired-legacy-runner-clean-",
      });

      yield* Effect.gen(function* () {
        const { stateDir, secretsDir, baseDir: configBaseDir } = yield* ServerConfig;
        const bindingFile = path.join(stateDir, "remote-workspace.json");
        const patFile = path.join(secretsDir, "remote-workspace-pat.bin");
        const signingFile = path.join(secretsDir, "remote-workspace-signing.bin");
        const hubDir = path.join(stateDir, "webcodex");
        const toolsDir = path.join(configBaseDir, "tools", "webcodex");

        yield* fs.makeDirectory(secretsDir, { recursive: true });
        yield* fs.makeDirectory(hubDir, { recursive: true });
        yield* fs.makeDirectory(toolsDir, { recursive: true });
        yield* fs.writeFileString(
          bindingFile,
          JSON.stringify({ projects: { "proj-1": "legacy-1" } }),
        );
        yield* fs.writeFileString(patFile, "secret-pat");
        yield* fs.writeFileString(signingFile, "secret-signing");
        yield* fs.writeFileString(path.join(hubDir, "hub-config.json"), "{}");
        yield* fs.writeFileString(path.join(toolsDir, "current.json"), "{}");

        yield* cleanupRetiredLegacyRunnerArtifacts();

        assert.isTrue(yield* fs.exists(bindingFile));
        assert.isFalse(yield* fs.exists(patFile));
        assert.isFalse(yield* fs.exists(signingFile));
        assert.isFalse(yield* fs.exists(hubDir));
        assert.isFalse(yield* fs.exists(toolsDir));
      }).pipe(Effect.provide(makeTestLayer(baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects symlinked, over-permissive, oversized, and header-injecting token files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "remote-token-validation-" });
    const remoteBinding = {
      workspaceKind: "remote" as const,
      backend: "mcp" as const,
      mcpEndpoint: "http://127.0.0.1:18480/mcp" as const,
      remoteProject: "agent:seattle:repo",
      runnerId: "seattle",
      access: "read-only" as const,
    };

    yield* Effect.gen(function* () {
      const { secretsDir } = yield* ServerConfig;
      yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
      const placeholder = path.join(baseDir, ".zxcz-remote", "project-remote");
      yield* fs.makeDirectory(placeholder, { recursive: true });
      yield* fs.chmod(placeholder, 0o555);
      const tokenPath = path.join(secretsDir, "workspace-project-remote.token");

      try {
        // 1. World-readable token file rejected.
        yield* fs.writeFileString(tokenPath, "valid-token-value");
        yield* fs.chmod(tokenPath, 0o644);
        const permissive = yield* Effect.flip(
          prepareRemote(remoteBinding, placeholder, ProjectId.make("project-remote")),
        );
        assert.equal(permissive._tag, "RemoteWorkspaceUnavailable");

        // 2. Symlink token file rejected even if target is 0600.
        const outsideTarget = path.join(baseDir, "outside.token");
        yield* fs.writeFileString(outsideTarget, "valid-token-value");
        yield* fs.chmod(outsideTarget, 0o600);
        yield* fs.remove(tokenPath);
        yield* fs.symlink(outsideTarget, tokenPath);
        const symlinked = yield* Effect.flip(
          prepareRemote(remoteBinding, placeholder, ProjectId.make("project-remote")),
        );
        assert.equal(symlinked._tag, "RemoteWorkspaceUnavailable");
        yield* fs.remove(tokenPath);

        // 3. Oversized token file rejected before parsing.
        yield* fs.writeFileString(tokenPath, "a".repeat(5000));
        yield* fs.chmod(tokenPath, 0o600);
        const oversized = yield* Effect.flip(
          prepareRemote(remoteBinding, placeholder, ProjectId.make("project-remote")),
        );
        assert.equal(oversized._tag, "RemoteWorkspaceUnavailable");

        // 4. Token with embedded newline / whitespace rejected (prevents header injection).
        yield* fs.writeFileString(tokenPath, "tok\r\nX-Injected: 1");
        yield* fs.chmod(tokenPath, 0o600);
        const injected = yield* Effect.flip(
          prepareRemote(remoteBinding, placeholder, ProjectId.make("project-remote")),
        );
        assert.equal(injected._tag, "RemoteWorkspaceUnavailable");
      } finally {
        yield* fs.chmod(placeholder, 0o755).pipe(Effect.ignore);
      }
    }).pipe(Effect.provide(makeTestLayer(baseDir)));
  }).pipe(Effect.provide(NodeServices.layer)),
);
