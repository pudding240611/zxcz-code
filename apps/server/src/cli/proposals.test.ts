import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

import { proposalsCommand } from "./proposals.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);
const run = Command.runWith(proposalsCommand, { version: "0.0.0" });

it.layer(testLayer)("t3 proposals", (it) => {
  it.effect("accepts optional integer priorities from 0 to 3 on submit and triage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "offline");
      for (const args of [
        ["submit", "--title", "Cache builds", "--body", "Reuse the build artifacts."],
        ["triage", "proposal", "--revision", "1", "--disposition", "accepted"],
      ]) {
        for (const priority of ["-1", "4"]) {
          const error = yield* run([
            ...args,
            "--project",
            "example",
            "--base-dir",
            baseDir,
            `--priority=${priority}`,
          ]).pipe(Effect.flip);
          assert.propertyVal(error, "_tag", "ThreadUsageError");
        }
        for (const flag of [[], ["--priority", "0"], ["--priority", "3"]]) {
          const error = yield* run([
            ...args,
            "--project",
            "example",
            "--base-dir",
            baseDir,
            ...flag,
          ]).pipe(Effect.flip);
          assert.propertyVal(error, "_tag", "ThreadServerNotRunningError");
        }
      }
    }),
  );
});
