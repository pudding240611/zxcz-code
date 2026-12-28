import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
} from "@t3tools/client-runtime/platform";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import { msg } from "gt-react-native";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { m } from "../i18n/messages";
import * as MobileSecureStorage from "../persistence/mobile-secure-storage";
import { migrateLegacyConnectionCatalog } from "./migration";

export const CONNECTION_CATALOG_KEY = "zxcz.connection-catalog.v1";
export const LEGACY_CONNECTION_CATALOG_KEY = "t3code.connection-catalog.v1";
export const LEGACY_CONNECTIONS_KEY = "t3code.connections";

const CATALOG_ERROR_MESSAGES = {
  decode: msg("Could not decode the local connection catalog: {cause}"),
  encode: msg("Could not encode the local connection catalog: {cause}"),
  load: msg("Could not load the local connection catalog: {cause}"),
  save: msg("Could not save the local connection catalog: {cause}"),
  delete: msg("Could not delete the local connection catalog: {cause}"),
};

function catalogError(operation: keyof typeof CATALOG_ERROR_MESSAGES, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: m(CATALOG_ERROR_MESSAGES[operation], { cause: String(cause) }),
  });
}

const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);

const decodeCatalog = Effect.fn("mobile.connectionStorage.decodeCatalog")(function* (raw: string) {
  return yield* decodeConnectionCatalogDocument(raw).pipe(
    Effect.mapError((cause) => catalogError("decode", cause)),
  );
});

const encodeCatalog = Effect.fn("mobile.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

interface CatalogStore {
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

export const make = Effect.fn("mobile.connectionStorage.makeCatalogStore")(function* () {
  const storage = yield* MobileSecureStorage.MobileSecureStorage;
  const getItem = (key: string) =>
    storage.getItem(key).pipe(Effect.mapError((cause) => catalogError("load", cause)));
  const setItem = (key: string, value: string) =>
    storage.setItem(key, value).pipe(Effect.mapError((cause) => catalogError("save", cause)));
  const deleteItem = (key: string) =>
    storage.removeItem(key).pipe(Effect.mapError((cause) => catalogError("delete", cause)));
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  const lock = yield* Semaphore.make(1);

  const loadLegacyV0Connections = Effect.fn("mobile.connectionStorage.loadLegacyV0Connections")(
    function* () {
      const legacyRaw = yield* getItem(LEGACY_CONNECTIONS_KEY);
      if (legacyRaw === null || legacyRaw.trim() === "") {
        return EMPTY_CONNECTION_CATALOG_DOCUMENT;
      }
      const migrated = yield* migrateLegacyConnectionCatalog(legacyRaw).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.logWarning(
            "Preserving undecodable legacy mobile connections key without deleting it",
            error,
          ).pipe(Effect.as(Option.none<ConnectionCatalogDocumentType>())),
        ),
      );
      if (Option.isNone(migrated)) {
        return EMPTY_CONNECTION_CATALOG_DOCUMENT;
      }
      const encoded = yield* encodeCatalog(migrated.value);
      yield* setItem(CONNECTION_CATALOG_KEY, encoded);
      yield* deleteItem(LEGACY_CONNECTIONS_KEY).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove migrated legacy mobile connections", error),
        ),
      );
      return migrated.value;
    },
  );

  const loadLegacyCatalog = Effect.fn("mobile.connectionStorage.loadLegacyCatalog")(function* () {
    const legacyRaw = yield* getItem(LEGACY_CONNECTION_CATALOG_KEY);
    if (legacyRaw !== null && legacyRaw.trim() !== "") {
      const decoded = yield* decodeCatalog(legacyRaw).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.logWarning(
            "Preserving undecodable legacy mobile connection catalog key without deleting it",
            error,
          ).pipe(Effect.as(Option.none<ConnectionCatalogDocumentType>())),
        ),
      );
      if (Option.isSome(decoded)) {
        const encoded = yield* encodeCatalog(decoded.value);
        yield* setItem(CONNECTION_CATALOG_KEY, encoded);
        yield* deleteItem(LEGACY_CONNECTION_CATALOG_KEY).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not remove migrated legacy mobile connection catalog", error),
          ),
        );
        return decoded.value;
      }
    }
    return yield* loadLegacyV0Connections();
  });

  const loadUnlocked = Effect.fn("mobile.connectionStorage.loadCatalog")(function* () {
    const cached = yield* Ref.get(state);
    if (Option.isSome(cached)) {
      return cached.value;
    }
    const raw = yield* getItem(CONNECTION_CATALOG_KEY);
    let catalog: ConnectionCatalogDocumentType;
    if (raw !== null && raw.trim() !== "") {
      catalog = yield* decodeCatalog(raw).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Discarding corrupt mobile connection catalog", error).pipe(
            Effect.andThen(deleteItem(CONNECTION_CATALOG_KEY)),
            Effect.andThen(loadLegacyCatalog()),
          ),
        ),
      );
    } else {
      catalog = yield* loadLegacyCatalog();
    }
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });

  const read = lock.withPermits(1)(loadUnlocked());
  const update: CatalogStore["update"] = Effect.fn("mobile.connectionStorage.updateCatalog")(
    function* (transform) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const next = transform(yield* loadUnlocked());
          const encoded = yield* encodeCatalog(next);
          yield* setItem(CONNECTION_CATALOG_KEY, encoded);
          yield* Ref.set(state, Option.some(next));
        }),
      );
    },
  );

  return { read, update } satisfies CatalogStore;
});
