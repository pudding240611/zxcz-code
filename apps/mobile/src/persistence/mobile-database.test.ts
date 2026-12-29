import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  openDatabaseAsync: vi.fn(),
  deleteDatabaseAsync: vi.fn(async () => {}),
  defaultDatabaseDirectory: undefined as string | undefined,
  legacyFileExists: false,
  directoryListEntries: undefined as ReadonlyArray<{ readonly name: string }> | undefined,
  directoryListThrows: false,
  lastFileDirectory: undefined as string | undefined,
}));

vi.mock("expo-sqlite", () => ({
  openDatabaseAsync: mocks.openDatabaseAsync,
  deleteDatabaseAsync: mocks.deleteDatabaseAsync,
  get defaultDatabaseDirectory() {
    return mocks.defaultDatabaseDirectory;
  },
}));

vi.mock("expo-file-system", () => ({
  Directory: class MockDirectory {
    constructor(directory: string) {
      mocks.lastFileDirectory = directory;
    }
    list() {
      if (mocks.directoryListThrows) {
        throw new Error("EACCES: permission denied");
      }
      if (mocks.directoryListEntries !== undefined) {
        return mocks.directoryListEntries;
      }
      return mocks.legacyFileExists ? [{ name: "t3code-client.db" }] : [];
    }
  },
  File: class MockFile {
    constructor(directory: string) {
      mocks.lastFileDirectory = directory;
    }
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
    mocks.directoryListEntries = undefined;
    mocks.directoryListThrows = false;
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
    "migrates both client_preferences and client_cache from legacy t3code-client.db with Android POSIX path normalization",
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
          CREATE TABLE client_cache (
            environment_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            cache_key TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (environment_id, kind, cache_key)
          ) WITHOUT ROWID;
        `);
        legacyDb.sqlite
          .prepare(
            "INSERT INTO client_preferences (singleton, payload, updated_at) VALUES (1, ?, ?)",
          )
          .run(JSON.stringify({ baseFontSize: 19 }), 42);
        legacyDb.sqlite
          .prepare(
            "INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(environmentId, "shell", "k1", 1, '{"ok":true}', 100);

        mocks.defaultDatabaseDirectory = "/data/user/0/de.zxcz.code/files/SQLite";
        mocks.legacyFileExists = true;
        mocks.lastFileDirectory = undefined;
        mocks.deleteDatabaseAsync.mockClear();
        mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
          name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
        );

        const database = yield* MobileDatabase.make;
        expect(mocks.lastFileDirectory).toBe("file:///data/user/0/de.zxcz.code/files/SQLite");
        expect(yield* database.loadPreferencesJson).toEqual(
          Option.some({ payload: JSON.stringify({ baseFontSize: 19 }), updatedAt: 42 }),
        );
        expect(yield* database.loadCache(environmentId, "shell", "k1")).toEqual(
          Option.some('{"ok":true}'),
        );
        expect(mocks.deleteDatabaseAsync).toHaveBeenCalledWith(MobileDatabase.LEGACY_DATABASE_NAME);
      }),
  );

  it.effect("does not delete legacy t3code-client.db if closing the legacy handle fails", () =>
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
      legacyDb.database.closeAsync = async () => {
        throw new Error("busy");
      };

      mocks.defaultDatabaseDirectory = "/mock/sqlite";
      mocks.legacyFileExists = true;
      mocks.deleteDatabaseAsync.mockClear();
      mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
        name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
      );

      yield* MobileDatabase.make;
      expect(mocks.deleteDatabaseAsync).not.toHaveBeenCalled();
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

  it.effect(
    "never overwrites existing zxcz-client.db rows even when legacy rows have a higher timestamp",
    () =>
      Effect.gen(function* () {
        const nextDb = yield* Effect.promise(createSqliteWrapper);
        nextDb.sqlite.exec(`
          CREATE TABLE client_preferences (
            singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE client_cache (
            environment_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            cache_key TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (environment_id, kind, cache_key)
          ) WITHOUT ROWID;
        `);
        nextDb.sqlite
          .prepare(
            "INSERT INTO client_preferences (singleton, payload, updated_at) VALUES (1, ?, ?)",
          )
          .run(JSON.stringify({ baseFontSize: 22 }), 10);
        nextDb.sqlite
          .prepare(
            "INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(environmentId, "shell", "k1", 1, '{"fresh":true}', 10);

        const legacyDb = yield* Effect.promise(createSqliteWrapper);
        legacyDb.sqlite.exec(`
          CREATE TABLE client_preferences (
            singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE client_cache (
            environment_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            cache_key TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (environment_id, kind, cache_key)
          ) WITHOUT ROWID;
        `);
        legacyDb.sqlite
          .prepare(
            "INSERT INTO client_preferences (singleton, payload, updated_at) VALUES (1, ?, ?)",
          )
          .run(JSON.stringify({ baseFontSize: 14 }), 9999);
        legacyDb.sqlite
          .prepare(
            "INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(environmentId, "shell", "k1", 1, '{"stale":true}', 9999);

        mocks.defaultDatabaseDirectory = "/mock/sqlite";
        mocks.legacyFileExists = true;
        mocks.directoryListThrows = false;
        mocks.deleteDatabaseAsync.mockClear();
        mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
          name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
        );

        const database = yield* MobileDatabase.make;
        expect(yield* database.loadPreferencesJson).toEqual(
          Option.some({ payload: JSON.stringify({ baseFontSize: 22 }), updatedAt: 10 }),
        );
        expect(yield* database.loadCache(environmentId, "shell", "k1")).toEqual(
          Option.some('{"fresh":true}'),
        );
      }),
  );

  it.effect(
    "keeps legacy database untouched when directory probing fails with permission error",
    () =>
      Effect.gen(function* () {
        const nextDb = yield* Effect.promise(createSqliteWrapper);
        mocks.defaultDatabaseDirectory = "/mock/sqlite";
        mocks.legacyFileExists = true;
        mocks.directoryListThrows = true;
        mocks.deleteDatabaseAsync.mockClear();
        mocks.openDatabaseAsync.mockResolvedValueOnce(nextDb.database);

        yield* MobileDatabase.make;
        expect(mocks.deleteDatabaseAsync).not.toHaveBeenCalled();
        mocks.directoryListThrows = false;
      }),
  );

  it.effect(
    "backfills legacy preference fields without overwriting new preferences after a failed first launch",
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
          .run(JSON.stringify({ baseFontSize: 18, themeMode: "light" }), 50);

        mocks.defaultDatabaseDirectory = "/mock/sqlite";
        mocks.legacyFileExists = true;
        mocks.directoryListThrows = false;
        mocks.deleteDatabaseAsync.mockClear();

        // Step 1: First launch cannot read legacy DB; legacy DB must remain intact.
        mocks.openDatabaseAsync.mockImplementation(async (name: string) => {
          if (name === MobileDatabase.LEGACY_DATABASE_NAME) {
            throw new Error("temporary I/O error");
          }
          return nextDb.database;
        });
        const firstLaunchDb = yield* MobileDatabase.make;
        expect(mocks.deleteDatabaseAsync).not.toHaveBeenCalled();

        // Step 2: User modifies a single preference in the new DB during this session.
        yield* firstLaunchDb.savePreferencesJson(JSON.stringify({ themeMode: "dark" }), 10);

        // Step 3: Next launch recovers legacy DB readability; fields merge with new DB winning.
        mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
          name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
        );
        const secondLaunchDb = yield* MobileDatabase.make;
        const merged = yield* secondLaunchDb.loadPreferencesJson;
        expect(Option.isSome(merged)).toBe(true);
        if (Option.isSome(merged)) {
          expect(JSON.parse(merged.value.payload)).toEqual({
            baseFontSize: 18,
            themeMode: "dark",
          });
        }
        expect(mocks.deleteDatabaseAsync).toHaveBeenCalledWith(MobileDatabase.LEGACY_DATABASE_NAME);
      }),
  );

  it.effect("preserves legacy database when preference JSON cannot be merged cleanly", () =>
    Effect.gen(function* () {
      const nextDb = yield* Effect.promise(createSqliteWrapper);
      nextDb.sqlite.exec(`
          CREATE TABLE client_preferences (
            singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
      nextDb.sqlite
        .prepare("INSERT INTO client_preferences (singleton, payload, updated_at) VALUES (1, ?, ?)")
        .run(JSON.stringify({ themeMode: "dark" }), 10);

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
        .run("{corrupt-json", 50);

      mocks.defaultDatabaseDirectory = "/mock/sqlite";
      mocks.legacyFileExists = true;
      mocks.directoryListThrows = false;
      mocks.deleteDatabaseAsync.mockClear();
      mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
        name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
      );

      const database = yield* MobileDatabase.make;
      expect(yield* database.loadPreferencesJson).toEqual(
        Option.some({ payload: JSON.stringify({ themeMode: "dark" }), updatedAt: 10 }),
      );
      expect(mocks.deleteDatabaseAsync).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "skips writing corrupt legacy preferences and preserves legacy DB when zxcz-client.db has no preferences row yet",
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
          .run("{corrupt-json", 50);

        mocks.defaultDatabaseDirectory = "/mock/sqlite";
        mocks.legacyFileExists = true;
        mocks.directoryListEntries = undefined;
        mocks.directoryListThrows = false;
        mocks.deleteDatabaseAsync.mockClear();
        mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
          name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
        );

        const database = yield* MobileDatabase.make;
        expect(yield* database.loadPreferencesJson).toEqual(Option.none());
        expect(mocks.deleteDatabaseAsync).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "does not resurrect cleared client_cache rows on restart when legacy DB is preserved due to corrupt preferences",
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
          CREATE TABLE client_cache (
            environment_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            cache_key TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (environment_id, kind, cache_key)
          ) WITHOUT ROWID;
        `);
        legacyDb.sqlite
          .prepare(
            "INSERT INTO client_preferences (singleton, payload, updated_at) VALUES (1, ?, ?)",
          )
          .run("{corrupt-json", 50);
        legacyDb.sqlite
          .prepare(
            "INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(environmentId, "shell", "k1", 1, '{"stale":true}', 100);
        // Keep the in-memory legacy handle readable across simulated restarts.
        legacyDb.database.closeAsync = async () => {};

        mocks.defaultDatabaseDirectory = "/mock/sqlite";
        mocks.legacyFileExists = true;
        mocks.directoryListEntries = undefined;
        mocks.directoryListThrows = false;
        mocks.deleteDatabaseAsync.mockClear();
        mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
          name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
        );

        // First launch: migrates client_cache once, preserves legacy DB because preferences JSON is corrupt.
        const firstLaunchDb = yield* MobileDatabase.make;
        expect(yield* firstLaunchDb.loadCache(environmentId, "shell", "k1")).toEqual(
          Option.some('{"stale":true}'),
        );
        expect(mocks.deleteDatabaseAsync).not.toHaveBeenCalled();

        // User clears caches in the new DB.
        yield* firstLaunchDb.clearAllCaches;
        expect(yield* firstLaunchDb.loadCache(environmentId, "shell", "k1")).toEqual(Option.none());

        // Second launch: legacy DB is still present, but cleared cache must not resurrect.
        const secondLaunchDb = yield* MobileDatabase.make;
        expect(yield* secondLaunchDb.loadCache(environmentId, "shell", "k1")).toEqual(
          Option.none(),
        );
        expect(mocks.deleteDatabaseAsync).not.toHaveBeenCalled();
      }),
  );

  it.effect("falls back to File.exists when Directory.list returns empty array on Android", () =>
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
        .run(JSON.stringify({ baseFontSize: 20 }), 77);

      mocks.defaultDatabaseDirectory = "/data/user/0/de.zxcz.code/files/SQLite";
      mocks.directoryListEntries = [];
      mocks.legacyFileExists = true;
      mocks.directoryListThrows = false;
      mocks.deleteDatabaseAsync.mockClear();
      mocks.openDatabaseAsync.mockImplementation(async (name: string) =>
        name === MobileDatabase.LEGACY_DATABASE_NAME ? legacyDb.database : nextDb.database,
      );

      const database = yield* MobileDatabase.make;
      expect(yield* database.loadPreferencesJson).toEqual(
        Option.some({ payload: JSON.stringify({ baseFontSize: 20 }), updatedAt: 77 }),
      );
      expect(mocks.deleteDatabaseAsync).toHaveBeenCalledWith(MobileDatabase.LEGACY_DATABASE_NAME);
      mocks.directoryListEntries = undefined;
    }),
  );
});
