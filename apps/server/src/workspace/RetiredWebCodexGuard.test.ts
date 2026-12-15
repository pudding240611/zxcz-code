import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { loadBindings, prepareRemote, normalizedBinding } from "./RemoteBinding.ts";
import { ServerConfig } from "../config.ts";
import {
  cleanupRetiredWebCodexArtifacts,
  isRetiredWebCodexProject,
} from "./RetiredWebCodexGuard.ts";

const makeTestLayer = (baseDir: string) =>
  ServerConfig.layerTest(baseDir, { prefix: "retired-webcodex-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );

it.effect("detects projects recorded in leftover remote-workspace.json", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "retired-webcodex-" });

    yield* Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "remote-workspace.json"),
        JSON.stringify({
          url: "https://hub.example.test",
          projects: {
            "project-bound": "wc-proj-1",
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
      assert.isTrue(isRetiredWebCodexProject(bindings, ProjectId.make("project-bound")));
      assert.isFalse(isRetiredWebCodexProject(bindings, ProjectId.make("project-native")));
      assert.isFalse(isRetiredWebCodexProject(bindings, ProjectId.make("project-remote")));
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
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "retired-webcodex-clean-" });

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
        yield* fs.writeFileString(bindingFile, JSON.stringify({ projects: { "proj-1": "wc-1" } }));
        yield* fs.writeFileString(patFile, "secret-pat");
        yield* fs.writeFileString(signingFile, "secret-signing");
        yield* fs.writeFileString(path.join(hubDir, "hub-config.json"), "{}");
        yield* fs.writeFileString(path.join(toolsDir, "current.json"), "{}");

        yield* cleanupRetiredWebCodexArtifacts();

        assert.isTrue(yield* fs.exists(bindingFile));
        assert.isFalse(yield* fs.exists(patFile));
        assert.isFalse(yield* fs.exists(signingFile));
        assert.isFalse(yield* fs.exists(hubDir));
        assert.isFalse(yield* fs.exists(toolsDir));
      }).pipe(Effect.provide(makeTestLayer(baseDir)));
    }).pipe(Effect.provide(NodeServices.layer)),
);
