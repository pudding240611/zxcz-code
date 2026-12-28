import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  DpopConnectionCredential,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import {
  CONNECTION_CATALOG_KEY,
  LEGACY_CONNECTION_CATALOG_KEY,
  LEGACY_CONNECTIONS_KEY,
  make,
} from "./catalog-store";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

const encodeCatalogDocument = Schema.encodeEffect(Schema.fromJsonString(ConnectionCatalogDocument));

function makeStorage(initial: Readonly<Record<string, string>>) {
  const values = new Map(Object.entries(initial));
  const deleted: Array<string> = [];
  const storage = MobileSecureStorage.MobileSecureStorage.of({
    getItem: (key) => Effect.sync(() => values.get(key) ?? null),
    setItem: (key, value) =>
      Effect.sync(() => {
        values.set(key, value);
      }),
    removeItem: (key) =>
      Effect.sync(() => {
        deleted.push(key);
        values.delete(key);
      }),
  });
  return { deleted, storage, values };
}

describe("mobile connection catalog storage", () => {
  it.effect("recovers from a corrupt current catalog", () =>
    Effect.gen(function* () {
      const memory = makeStorage({
        [CONNECTION_CATALOG_KEY]: "{not-json",
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
      );

      expect((yield* catalog.read).targets).toEqual([]);
      expect(memory.deleted).toEqual([CONNECTION_CATALOG_KEY]);
    }),
  );

  it.effect(
    "persists Cloudflare Access credentials in secure storage and removes them on delete",
    () =>
      Effect.gen(function* () {
        const memory = makeStorage({});
        const catalog = yield* make().pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );
        const envId = EnvironmentId.make("env-cf-secure");
        const connectionId = `bearer:${envId}:https://code.zxcz.de`;
        const registration = new BearerConnectionRegistration({
          target: new BearerConnectionTarget({
            environmentId: envId,
            label: "VPS",
            connectionId,
          }),
          profile: new BearerConnectionProfile({
            connectionId,
            environmentId: envId,
            label: "VPS",
            httpBaseUrl: "https://code.zxcz.de/",
            wsBaseUrl: "wss://code.zxcz.de/",
          }),
          credential: new DpopConnectionCredential({
            accessToken: "dpop-access",
            expiresAtEpochMs: 9_999_999_999_999,
            cfAccessClientId: "12345678.access",
            cfAccessClientSecret: "secret-cf-token",
          }),
        });

        yield* catalog.update((document) =>
          registerConnectionInCatalog(document, registration, [registration.target]),
        );
        const stored = yield* catalog.read;
        expect(
          stored.credentials.find((item) => item.connectionId === connectionId)?.credential,
        ).toMatchObject({
          _tag: "DpopConnectionCredential",
          cfAccessClientId: "12345678.access",
          cfAccessClientSecret: "secret-cf-token",
        });

        // Updating to Bearer credential without CF Access and removing environment cleans secrets.
        yield* catalog.update((document) => removeConnectionFromCatalog(document, envId));
        const afterRemove = yield* catalog.read;
        expect(
          afterRemove.credentials.find((item) => item.connectionId === connectionId),
        ).toBeUndefined();
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).not.toContain("secret-cf-token");
        expect(new BearerConnectionCredential({ token: "t" }).cfAccessClientSecret).toBeUndefined();
      }),
  );

  it.effect(
    "migrates legacy t3code.connection-catalog.v1 into zxcz.connection-catalog.v1 and removes the legacy key",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-legacy");
        const connectionId = `bearer:${envId}:https://vps.example.test`;
        const registration = new BearerConnectionRegistration({
          target: new BearerConnectionTarget({
            environmentId: envId,
            label: "Legacy VPS",
            connectionId,
          }),
          profile: new BearerConnectionProfile({
            connectionId,
            environmentId: envId,
            label: "Legacy VPS",
            httpBaseUrl: "https://vps.example.test/",
            wsBaseUrl: "wss://vps.example.test/",
          }),
          credential: new BearerConnectionCredential({ token: "legacy-token" }),
        });
        const legacyDoc = yield* encodeCatalogDocument(
          registerConnectionInCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT, registration, [
            registration.target,
          ]),
        );
        const memory = makeStorage({
          [LEGACY_CONNECTION_CATALOG_KEY]: legacyDoc,
        });
        const catalog = yield* make().pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );

        const loaded = yield* catalog.read;
        expect(loaded.targets).toHaveLength(1);
        expect(loaded.targets[0]?.label).toBe("Legacy VPS");
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBeDefined();
        expect(memory.values.get(LEGACY_CONNECTION_CATALOG_KEY)).toBeUndefined();
        expect(memory.deleted).toEqual([LEGACY_CONNECTION_CATALOG_KEY]);
      }),
  );

  it.effect("keeps legacy connection catalog intact when writing the new key fails", () =>
    Effect.gen(function* () {
      const envId = EnvironmentId.make("env-legacy-fail");
      const connectionId = `bearer:${envId}:https://vps.example.test`;
      const registration = new BearerConnectionRegistration({
        target: new BearerConnectionTarget({
          environmentId: envId,
          label: "Legacy VPS",
          connectionId,
        }),
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId: envId,
          label: "Legacy VPS",
          httpBaseUrl: "https://vps.example.test/",
          wsBaseUrl: "wss://vps.example.test/",
        }),
        credential: new BearerConnectionCredential({ token: "legacy-token" }),
      });
      const legacyDoc = yield* encodeCatalogDocument(
        registerConnectionInCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT, registration, [
          registration.target,
        ]),
      );
      const values = new Map([[LEGACY_CONNECTION_CATALOG_KEY, legacyDoc]]);
      const deleted: Array<string> = [];
      const failingStorage = MobileSecureStorage.MobileSecureStorage.of({
        getItem: (key) => Effect.sync(() => values.get(key) ?? null),
        setItem: () =>
          Effect.fail(
            new MobileSecureStorage.MobileSecureStorageError({
              operation: "write",
              key: CONNECTION_CATALOG_KEY,
              cause: new Error("keychain locked"),
            }),
          ),
        removeItem: (key) =>
          Effect.sync(() => {
            deleted.push(key);
            values.delete(key);
          }),
      });
      const catalog = yield* make().pipe(
        Effect.provideService(MobileSecureStorage.MobileSecureStorage, failingStorage),
      );

      const result = yield* Effect.result(catalog.read);
      expect(result._tag).toBe("Failure");
      expect(values.get(LEGACY_CONNECTION_CATALOG_KEY)).toBe(legacyDoc);
      expect(deleted).toEqual([]);
    }),
  );

  it.effect(
    "migrates legacy v0 t3code.connections (bearer + relay) and preserves undecodable v1 key",
    () =>
      Effect.gen(function* () {
        const bearerEnv = EnvironmentId.make("env-v0-bearer");
        const relayEnv = EnvironmentId.make("env-v0-relay");
        const legacyV0 = JSON.stringify({
          connections: [
            {
              environmentId: bearerEnv,
              environmentLabel: "Direct VPS",
              pairingUrl: "https://vps.example.test/",
              displayUrl: "vps.example.test",
              httpBaseUrl: "https://vps.example.test/",
              wsBaseUrl: "wss://vps.example.test/",
              bearerToken: "v0-secret-token",
            },
            {
              environmentId: relayEnv,
              environmentLabel: "Relay Host",
              pairingUrl: "https://relay.example.test/",
              displayUrl: "relay.example.test",
              httpBaseUrl: "https://relay.example.test/",
              wsBaseUrl: "wss://relay.example.test/",
              bearerToken: null,
              relayManaged: true,
            },
          ],
        });
        const memory = makeStorage({
          [LEGACY_CONNECTION_CATALOG_KEY]: "{corrupt-v1",
          [LEGACY_CONNECTIONS_KEY]: legacyV0,
        });
        const catalog = yield* make().pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );

        const loaded = yield* catalog.read;
        expect(loaded.targets.map((target) => target.environmentId)).toEqual([bearerEnv, relayEnv]);
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBeDefined();
        expect(memory.values.get(LEGACY_CONNECTIONS_KEY)).toBeUndefined();
        // Undecodable legacy v1 key must be preserved rather than deleted.
        expect(memory.values.get(LEGACY_CONNECTION_CATALOG_KEY)).toBe("{corrupt-v1");
        expect(memory.deleted).toEqual([LEGACY_CONNECTIONS_KEY]);
      }),
  );

  it.effect(
    "preserves unrecognized JSON object in t3code.connections instead of deleting it as empty",
    () =>
      Effect.gen(function* () {
        const unknownPayload = JSON.stringify({ legacyFormatV0: [{ host: "hub.example.test" }] });
        const memory = makeStorage({
          [LEGACY_CONNECTIONS_KEY]: unknownPayload,
        });
        const catalog = yield* make().pipe(
          Effect.provideService(MobileSecureStorage.MobileSecureStorage, memory.storage),
        );

        const loaded = yield* catalog.read;
        expect(loaded.targets).toEqual([]);
        expect(memory.values.get(LEGACY_CONNECTIONS_KEY)).toBe(unknownPayload);
        expect(memory.values.get(CONNECTION_CATALOG_KEY)).toBeUndefined();
        expect(memory.deleted).toEqual([]);
      }),
  );
});
