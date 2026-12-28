import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
  DpopConnectionCredential,
} from "@t3tools/client-runtime/connection";
import {
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

import { CONNECTION_CATALOG_KEY, make } from "./catalog-store";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";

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
});
