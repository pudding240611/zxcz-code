import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  openDatabaseAsync: vi.fn(),
  deleteDatabaseAsync: vi.fn(async () => {}),
  defaultDatabaseDirectory: undefined as string | undefined,
  legacyFileExists: false,
}));

vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: mocks.openDatabaseAsync,
  deleteDatabaseAsync: mocks.deleteDatabaseAsync,
  get defaultDatabaseDirectory() {
    return mocks.defaultDatabaseDirectory;
  },
}));

vi.mock("expo-file-system", () => ({
  File: class MockFile {
    get exists() {
      return mocks.legacyFileExists;
    }
  },
}));

import * as MobileDatabase from "./mobile-database";

describe("offline pull request cache", () => {
  const environmentId = "cached-environment" as import("@t3tools/contracts").EnvironmentId;
  const otherEnvironment = "other-environment" as import("@t3tools/contracts").EnvironmentId;

  async function createSqliteWrapper() {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA user_version = 1");
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
        await run(database);
      },
      closeAsync: async () => {
        sqlite.close();
      },
    };
    return { sqlite, database };
  }

  async function sqliteDatabase() {
    mocks.defaultDatabaseDirectory = undefined;
    mocks.legacyFileExists = false;
    mocks.deleteDatabaseAsync.mockClear();
    const { sqlite, database } = await createSqliteWrapper();
    mocks.openDatabaseAsync.mockResolvedValueOnce(database);
    return sqlite;
  }

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );

  it.effect(
    "migrates preferences from legacy t3code-client.db into zxcz-client.db and deletes legacy db",
    () =>
      Effect.gen(function* () {
        const nextDb = yield* Effect.promise(createSqliteWrapper);
        const legacyDb = yield* Effect.promise(createSqliteWrapper);
        legacyDb.sqlite.exec(`
          CREATE TABLE client_preferences (
            singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
        legacyDb.sqlite
          .prepare(
            "INSERT INTO client_preferences (singleton, payload, updated_at) VALUES (1, ?, ?)",
          )
          .run(JSON.stringify({ baseFontSize: 19 }), 42);

        mocks.defaultDatabaseDirectory = "/mock/sqlite";
        mocks.legacyFileExists = true;
        mocks.deleteDatabaseAsync.mockClear();
        mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
          name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
        );

        const database = yield* MobileDatabase.make;
        expect(yield* database.loadPreferencesJson).toEqual(
          Option.some({ payload: JSON.stringify({ baseFontSize: 19 }), updatedAt: 42 }),
        );
        expect(mocks.deleteDatabaseAsync).toHaveBeenCalledWith(MobileDatabase.LEGACY_DATABASE_NAME);
      }),
  );

  it.effect("does not delete legacy t3code-client.db if writing to zxcz-client.db fails", () =>
    Effect.gen(function* () {
      const nextDb = yield* Effect.promise(createSqliteWrapper);
      const legacyDb = yield* Effect.promise(createSqliteWrapper);
      legacyDb.sqlite.exec(`
        CREATE TABLE client_preferences (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      legacyDb.sqlite
        .prepare("INSERT INTO client_preferences (singleton, payload, updated_at) VALUES (1, ?, ?)")
        .run(JSON.stringify({ baseFontSize: 19 }), 42);

      let transactionCalls = 0;
      const originalTx = nextDb.database.withExclusiveTransactionAsync;
      nextDb.database.withExclusiveTransactionAsync = async (run) => {
        transactionCalls += 1;
        if (transactionCalls === 2) {
          throw new Error("disk full");
        }
        return originalTx(run);
      };

      mocks.defaultDatabaseDirectory = "/mock/sqlite";
      mocks.legacyFileExists = true;
      mocks.deleteDatabaseAsync.mockClear();
      mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
        name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
      );

      const database = yield* MobileDatabase.make;
      expect((yield* Effect.result(database.loadPreferencesJson))._tag).toBe("Failure");
      expect(mocks.deleteDatabaseAsync).not.toHaveBeenCalled();
    }),
  );
});
