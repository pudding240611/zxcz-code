// @effect-diagnostics nodeBuiltinImport:off -- Tests real filesystem paths inside an isolated temp home.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { assertIsolatedTestDbPath } from "./assertIsolatedTestDbPath.ts";

describe("assertIsolatedTestDbPath", () => {
  it("blocks both ~/.zxcz/userdata and ~/.t3/userdata by default while allowing isolated paths", async () => {
    const homeDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zxcz-db-guard-"));
    try {
      const zxczUserdata = NodePath.join(homeDir, ".zxcz", "userdata");
      const legacyUserdata = NodePath.join(homeDir, ".t3", "userdata");
      const isolatedDir = NodePath.join(homeDir, "isolated");
      await NodeFSP.mkdir(zxczUserdata, { recursive: true });
      await NodeFSP.mkdir(legacyUserdata, { recursive: true });
      await NodeFSP.mkdir(isolatedDir, { recursive: true });

      const zxczAlias = NodePath.join(isolatedDir, "zxcz-alias");
      const legacyAlias = NodePath.join(isolatedDir, "legacy-alias");
      await NodeFSP.symlink(zxczUserdata, zxczAlias, "dir");
      await NodeFSP.symlink(legacyUserdata, legacyAlias, "dir");

      await expect(
        assertIsolatedTestDbPath(NodePath.join(isolatedDir, "statev2.sqlite"), {
          homeDir,
          fixtureRoot: isolatedDir,
        }),
      ).resolves.toBeUndefined();

      const zxczDb = NodePath.join(zxczUserdata, "statev2.sqlite");
      const legacyDb = NodePath.join(legacyUserdata, "statev2.sqlite");
      await NodeFSP.writeFile(zxczDb, "");
      await NodeFSP.writeFile(legacyDb, "");
      const zxczHardlink = NodePath.join(isolatedDir, "zxcz-hardlink.sqlite");
      const legacyHardlink = NodePath.join(isolatedDir, "legacy-hardlink.sqlite");
      await NodeFSP.link(zxczDb, zxczHardlink);
      await NodeFSP.link(legacyDb, legacyHardlink);

      for (const forbidden of [
        zxczDb,
        legacyDb,
        NodePath.join(zxczAlias, "statev2.sqlite"),
        NodePath.join(legacyAlias, "statev2.sqlite"),
        zxczHardlink,
        legacyHardlink,
      ]) {
        await expect(assertIsolatedTestDbPath(forbidden, { homeDir })).rejects.toThrow(
          "inside live",
        );
      }
    } finally {
      await NodeFSP.rm(homeDir, { recursive: true, force: true });
    }
  });
});
