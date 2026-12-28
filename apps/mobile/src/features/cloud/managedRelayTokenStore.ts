import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SecureStore from "expo-secure-store";

const MANAGED_RELAY_TOKEN_CACHE_KEY = "zxcz.cloud.relay-access-tokens";
const LEGACY_MANAGED_RELAY_TOKEN_CACHE_KEY = "t3code.cloud.relay-access-tokens";
const MANAGED_RELAY_TOKEN_CACHE_VERSION = 1;

const ManagedRelayAccessTokenCacheEntrySchema = Schema.Struct({
  accountId: Schema.String,
  clientId: Schema.Literals(["t3-mobile", "t3-web"]),
  relayUrl: Schema.String,
  thumbprint: Schema.String,
  scopes: Schema.Array(
    Schema.Literals(["environment:connect", "environment:status", "mobile:registration"]),
  ),
  accessToken: Schema.String,
  expiresAtMillis: Schema.Number,
});

const ManagedRelayAccessTokenCacheSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(MANAGED_RELAY_TOKEN_CACHE_VERSION),
    entries: Schema.Array(ManagedRelayAccessTokenCacheEntrySchema),
  }),
);

const decodeManagedRelayAccessTokenCache = Schema.decodeUnknownEffect(
  ManagedRelayAccessTokenCacheSchema,
);
const encodeManagedRelayAccessTokenCache = Schema.encodeEffect(ManagedRelayAccessTokenCacheSchema);

export class ManagedRelayTokenStoreError extends Schema.TaggedError<ManagedRelayTokenStoreError>()(
  "ManagedRelayTokenStoreError",
  {
    operation: Schema.Literals(["read", "decode", "encode", "write", "clear"]),
    storageKey: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Managed relay token store operation "${this.operation}" failed for key "${this.storageKey}".`;
  }
}

function logStoreFailure(error: ManagedRelayTokenStoreError) {
  return Effect.logWarning("Managed relay token store operation failed.", {
    errorTag: error._tag,
    operation: error.operation,
    storageKey: error.storageKey,
    cause: error,
  });
}

const readRawKey = (storageKey: string) =>
  Effect.tryPromise({
    try: () => SecureStore.getItemAsync(storageKey),
    catch: (cause) =>
      new ManagedRelayTokenStoreError({
        operation: "read",
        storageKey,
        cause,
      }),
  });

const deleteRawKey = (storageKey: string) =>
  Effect.tryPromise({
    try: () => SecureStore.deleteItemAsync(storageKey),
    catch: (cause) =>
      new ManagedRelayTokenStoreError({
        operation: "clear",
        storageKey,
        cause,
      }),
  });

const loadManagedRelayAccessTokens = Effect.gen(function* () {
  const current = yield* readRawKey(MANAGED_RELAY_TOKEN_CACHE_KEY);
  if (current !== null) {
    const cache = yield* decodeManagedRelayAccessTokenCache(current).pipe(
      Effect.mapError(
        (cause) =>
          new ManagedRelayTokenStoreError({
            operation: "decode",
            storageKey: MANAGED_RELAY_TOKEN_CACHE_KEY,
            cause,
          }),
      ),
    );
    return cache.entries;
  }

  const legacy = yield* readRawKey(LEGACY_MANAGED_RELAY_TOKEN_CACHE_KEY);
  if (legacy === null) {
    return [] as ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry>;
  }
  const cache = yield* decodeManagedRelayAccessTokenCache(legacy).pipe(
    Effect.mapError(
      (cause) =>
        new ManagedRelayTokenStoreError({
          operation: "decode",
          storageKey: LEGACY_MANAGED_RELAY_TOKEN_CACHE_KEY,
          cause,
        }),
    ),
  );
  yield* Effect.tryPromise({
    try: () => SecureStore.setItemAsync(MANAGED_RELAY_TOKEN_CACHE_KEY, legacy),
    catch: (cause) =>
      new ManagedRelayTokenStoreError({
        operation: "write",
        storageKey: MANAGED_RELAY_TOKEN_CACHE_KEY,
        cause,
      }),
  });
  yield* deleteRawKey(LEGACY_MANAGED_RELAY_TOKEN_CACHE_KEY).pipe(
    Effect.tapError(logStoreFailure),
    Effect.ignore,
  );
  return cache.entries;
});

const saveManagedRelayAccessTokens = (
  entries: ReadonlyArray<ManagedRelay.ManagedRelayAccessTokenCacheEntry>,
) =>
  encodeManagedRelayAccessTokenCache({
    version: MANAGED_RELAY_TOKEN_CACHE_VERSION,
    entries,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ManagedRelayTokenStoreError({
          operation: "encode",
          storageKey: MANAGED_RELAY_TOKEN_CACHE_KEY,
          cause,
        }),
    ),
    Effect.flatMap((encoded) =>
      Effect.tryPromise({
        try: () => SecureStore.setItemAsync(MANAGED_RELAY_TOKEN_CACHE_KEY, encoded),
        catch: (cause) =>
          new ManagedRelayTokenStoreError({
            operation: "write",
            storageKey: MANAGED_RELAY_TOKEN_CACHE_KEY,
            cause,
          }),
      }),
    ),
    Effect.tap(() =>
      deleteRawKey(LEGACY_MANAGED_RELAY_TOKEN_CACHE_KEY).pipe(
        Effect.tapError(logStoreFailure),
        Effect.ignore,
      ),
    ),
  );

const clearManagedRelayAccessTokens = deleteRawKey(MANAGED_RELAY_TOKEN_CACHE_KEY).pipe(
  Effect.andThen(
    deleteRawKey(LEGACY_MANAGED_RELAY_TOKEN_CACHE_KEY).pipe(
      Effect.tapError(logStoreFailure),
      Effect.ignore,
    ),
  ),
);

export const managedRelayAccessTokenStore: ManagedRelay.ManagedRelayAccessTokenStore = {
  load: loadManagedRelayAccessTokens.pipe(
    Effect.tapError(logStoreFailure),
    Effect.orElseSucceed(() => []),
    Effect.withSpan("mobile.managedRelayTokenStore.load"),
  ),
  save: Effect.fn("mobile.managedRelayTokenStore.save")((entries) =>
    saveManagedRelayAccessTokens(entries).pipe(Effect.tapError(logStoreFailure), Effect.ignore),
  ),
  clear: clearManagedRelayAccessTokens.pipe(
    Effect.tapError(logStoreFailure),
    Effect.ignore,
    Effect.withSpan("mobile.managedRelayTokenStore.clear"),
  ),
};
