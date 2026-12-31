import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runSqliteState as runLegacySqliteState } from "./t3-sqlite-state.ts";
import { runSqliteState } from "./zxcz-sqlite-state.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const createFixtureDatabase = Effect.fn("createSqliteStateFixtureDatabase")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.sqlite");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE fixtures (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`;
    yield* sql`INSERT INTO fixtures (id, label) VALUES (1, 'existing')`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
});

it.layer(NodeServices.layer)("zxcz-sqlite-state", (it) => {
  it.effect("enables checkpoint_fullfsync on its direct connection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-sqlite-state-fsync-" });
      yield* createFixtureDatabase(baseDir);

      const result = yield* runSqliteState({
        operation: "query",
        baseDir,
        sql: "PRAGMA checkpoint_fullfsync",
      });

      assert.equal(result.operation, "query");
      if (result.operation === "query") {
        assert.deepStrictEqual(result.rows, [{ checkpoint_fullfsync: 1 }]);
      }
    }),
  );

  // Legacy compatibility: ensure callers still importing t3-sqlite-state.ts delegate cleanly.
  it.effect("keeps legacy t3-sqlite-state entrypoint delegating to zxcz-sqlite-state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-sqlite-state-compat-" });
      yield* createFixtureDatabase(baseDir);

      const result = yield* runLegacySqliteState({
        operation: "query",
        baseDir,
        sql: "SELECT id, label FROM fixtures",
      });

      assert.equal(result.operation, "query");
      if (result.operation === "query") {
        assert.deepStrictEqual(result.rows, [{ id: 1, label: "existing" }]);
      }
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "backs up isolated state before writes and refuses the shared home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-sqlite-state-exec-" });
        yield* createFixtureDatabase(baseDir);

        const mutation = yield* runSqliteState({
          operation: "exec",
          baseDir,
          sql: "INSERT INTO fixtures (id, label) VALUES (2, 'seeded')",
        });
        assert.equal(mutation.operation, "exec");
        if (mutation.operation === "exec" && (yield* HostProcess.Platform) !== "win32") {
          assert.equal((yield* fs.stat(mutation.backup)).mode & 0o777, 0o600);
        }

        const error = yield* runSqliteState(
          {
            operation: "exec",
            baseDir,
            sql: "DELETE FROM fixtures",
          },
          { sharedHome: baseDir },
        ).pipe(Effect.flip);
        assert.equal(error._tag, "SqliteStateSharedHomeMutationError");

        const aliasParent = yield* fs.makeTempDirectoryScoped({
          prefix: "zxcz-sqlite-state-alias-",
        });
        const aliasBaseDir = path.join(aliasParent, "shared-home-alias");
        yield* fs.symlink(baseDir, aliasBaseDir);
        const aliasError = yield* runSqliteState(
          {
            operation: "exec",
            baseDir: aliasBaseDir,
            sql: "DELETE FROM fixtures",
          },
          { sharedHome: baseDir },
        ).pipe(Effect.flip);
        assert.equal(aliasError._tag, "SqliteStateSharedHomeMutationError");
      }),
  );

  // Legacy compatibility: both ~/.zxcz and ~/.t3 live homes remain write-protected.
  it.effect("refuses mutating either ~/.zxcz or ~/.t3 by default", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-sqlite-state-planb-" });
      for (const dirName of [".zxcz", ".t3"]) {
        const sharedDir = path.join(home, dirName);
        yield* createFixtureDatabase(sharedDir);
        const error = yield* runSqliteState({
          operation: "exec",
          baseDir: sharedDir,
          sql: "DELETE FROM fixtures",
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home), Effect.flip);
        assert.equal(error._tag, "SqliteStateSharedHomeMutationError");
      }
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "refuses mutating either ~/.zxcz or ~/.t3 through nested userdata/DB symlinks or hardlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "zxcz-sqlite-state-nested-" });
        const home = path.join(root, "home");

        for (const dirName of [".zxcz", ".t3"]) {
          const sharedDir = path.join(home, dirName);
          yield* createFixtureDatabase(sharedDir);
          const liveUserdata = path.join(sharedDir, "userdata");
          const liveDb = path.join(liveUserdata, "statev2.sqlite");

          const userdataAliasBase = path.join(root, `userdata-alias-${dirName.slice(1)}`);
          yield* fs.makeDirectory(userdataAliasBase, { recursive: true });
          yield* fs.symlink(liveUserdata, path.join(userdataAliasBase, "userdata"));

          const dbSymlinkBase = path.join(root, `db-symlink-${dirName.slice(1)}`);
          yield* fs.makeDirectory(path.join(dbSymlinkBase, "userdata"), { recursive: true });
          yield* fs.symlink(liveDb, path.join(dbSymlinkBase, "userdata", "statev2.sqlite"));

          const dbHardlinkBase = path.join(root, `db-hardlink-${dirName.slice(1)}`);
          yield* fs.makeDirectory(path.join(dbHardlinkBase, "userdata"), { recursive: true });
          yield* fs.link(liveDb, path.join(dbHardlinkBase, "userdata", "statev2.sqlite"));

          for (const baseDir of [userdataAliasBase, dbSymlinkBase, dbHardlinkBase]) {
            const error = yield* runSqliteState({
              operation: "exec",
              baseDir,
              sql: "DELETE FROM fixtures",
            }).pipe(Effect.provideService(HostProcess.HomeDirectory, home), Effect.flip);
            assert.equal(error._tag, "SqliteStateSharedHomeMutationError", baseDir);
          }

          const check = yield* runSqliteState({
            operation: "query",
            baseDir: sharedDir,
            sql: "SELECT id, label FROM fixtures",
          }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
          assert.equal(check.operation, "query");
          if (check.operation === "query") {
            assert.deepStrictEqual(check.rows, [{ id: 1, label: "existing" }]);
          }
        }
      }),
  );
});
