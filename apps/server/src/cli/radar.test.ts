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

import { radarCommand } from "./radar.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);
const run = Command.runWith(radarCommand, { version: "0.0.0" });

it.layer(testLayer)("t3 radar", (it) => {
  it.effect("validates max-commits range and reports offline server cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "offline");
      for (const maxCommits of ["0", "101"]) {
        const error = yield* run([
          "scan",
          "--project",
          "example",
          "--base-dir",
          baseDir,
          `--max-commits=${maxCommits}`,
        ]).pipe(Effect.flip);
        assert.propertyVal(error, "_tag", "ThreadUsageError");
      }
      for (const args of [
        ["sources", "--project", "example", "--base-dir", baseDir],
        ["scan", "--project", "example", "--base-dir", baseDir, "--dry-run", "--max-commits", "10"],
      ]) {
        const error = yield* run(args).pipe(Effect.flip);
        assert.propertyVal(error, "_tag", "ThreadServerNotRunningError");
      }
    }),
  );
});
