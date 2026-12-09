import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { memoryCommand } from "./memory.ts";

const run = Command.runWith(memoryCommand, { version: "0.0.0" });
const id = "61146c30-3140-4309-8d27-ce54ae460a3f";
const save = ["save", "--kind", "lesson", "--title", "Build notes"];
const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);

it.layer(testLayer)("t3 memory", (it) => {
  it.effect("requires explicit scope and a revision on edit, and validates policy scope", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "state");
      for (const [args, detail] of [
        [save, "Choose one of --global or --project <id>."],
        [
          [...save, "--global", "--project", "example"],
          "Choose one of --global or --project <id>.",
        ],
        [[...save, "--global", "--supersedes", id], "Use --supersedes and --if-revision together."],
        [
          [
            "policy",
            "set",
            "--if-revision",
            "0",
            "--project",
            "example",
            "--agents-enabled",
            "true",
          ],
          "Set policy fields for the selected scope.",
        ],
        [["update", id, "--if-revision", "1"], "Specify a field to update."],
      ] as const) {
        const error = yield* run([...args, "--base-dir", baseDir]).pipe(Effect.flip);
        assert.propertyVal(error, "detail", detail);
      }
      const missingRevision = yield* run([
        "update",
        id,
        "--title",
        "Edited",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.propertyVal(missingRevision, "_tag", "ShowHelp");
      assert.include(JSON.stringify(missingRevision), "if-revision");
      assert.isFalse(yield* fs.exists(baseDir));
    }),
  );

  it.effect("reads UTF-8 from a file or stdin and leaves an offline state directory alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stdio = yield* Stdio.Stdio;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "state");
      const file = path.join(root, "note");
      const content = "逐步运行\n检查状态";
      yield* fs.writeFileString(file, content);
      for (const args of [["--file", file], ["--file", "-"], []]) {
        const error = yield* run([
          ...save,
          "--global",
          ...args,
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provideService(Stdio.Stdio, {
            ...stdio,
            stdin: Stream.make(new TextEncoder().encode(content)),
          }),
          Effect.flip,
        );
        assert.propertyVal(error, "_tag", "ThreadServerNotRunningError");
      }
      const read = (file: string) =>
        run([...save, "--global", "--file", file, "--base-dir", baseDir]).pipe(Effect.flip);
      yield* fs.writeFileString(file, "a".repeat(21_601));
      assert.propertyVal(
        yield* read(file),
        "detail",
        "Memory content exceeds the input size limit.",
      );
      yield* fs.writeFile(file, Uint8Array.of(0xff));
      assert.propertyVal(yield* read(file), "detail", "Memory content must be valid UTF-8.");
      assert.isFalse(yield* fs.exists(baseDir));
    }),
  );

  it.effect("checks the running server capability before opening auth storage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      const requests: string[] = [];
      const fetch: typeof globalThis.fetch = async (input) => {
        requests.push(String(input));
        return Response.json({
          environmentId: "old-memory-cli-test",
          label: "Older server",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: true },
        });
      };
      const error = yield* run(["list", "--base-dir", baseDir]).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.flip,
      );
      assert.propertyVal(
        error,
        "detail",
        "The running server does not support cross-project memory.",
      );
      assert.deepEqual(requests, ["http://127.0.0.1:3773/.well-known/t3/environment"]);
      assert.deepEqual(yield* fs.readDirectory(path.join(baseDir, "userdata")), [
        "server-runtime.json",
      ]);
    }),
  );
});
