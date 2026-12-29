import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { pipe } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as MobileSecureStorage from "./mobile-secure-storage";

const AGENT_AWARENESS_DEVICE_ID_KEY = "zxcz.agent-awareness.device-id";
const LEGACY_AGENT_AWARENESS_DEVICE_ID_KEY = "t3code.agent-awareness.device-id";
const AGENT_AWARENESS_REGISTRATION_KEY = "zxcz.agent-awareness.registration";
const LEGACY_AGENT_AWARENESS_REGISTRATION_KEY = "t3code.agent-awareness.registration";
const RECENT_THREAD_SHORTCUTS_KEY = "zxcz.recent-thread-shortcuts";
const LEGACY_RECENT_THREAD_SHORTCUTS_KEY = "t3code.recent-thread-shortcuts";
const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export class MobileStorageDecodeError extends Schema.TaggedError<MobileStorageDecodeError>()(
  "MobileStorageDecodeError",
  {
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode mobile storage value for key ${this.key}.`;
  }
}

export class MobileStorageEncodeError extends Schema.TaggedError<MobileStorageEncodeError>()(
  "MobileStorageEncodeError",
  {
    key: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to encode mobile storage value for key ${this.key}.`;
  }
}

export class MobileDeviceIdGenerationError extends Schema.TaggedError<MobileDeviceIdGenerationError>()(
  "MobileDeviceIdGenerationError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to generate the mobile agent-awareness device id.";
  }
}

export interface AgentAwarenessRegistrationRecord {
  readonly identity: string;
  readonly signature: string;
  readonly pushToStartToken?: string;
}

export interface RecentThreadShortcut {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}

export class MobileStorage extends Context.Service<
  MobileStorage,
  {
    readonly loadOrCreateAgentAwarenessDeviceId: Effect.Effect<
      string,
      MobileSecureStorage.MobileSecureStorageError | MobileDeviceIdGenerationError
    >;
    readonly loadAgentAwarenessDeviceId: Effect.Effect<
      string | null,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly loadAgentAwarenessRegistrationRecord: Effect.Effect<
      AgentAwarenessRegistrationRecord | null,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly saveAgentAwarenessRegistrationRecord: (
      record: AgentAwarenessRegistrationRecord,
    ) => Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError | MobileStorageEncodeError
    >;
    readonly clearAgentAwarenessRegistrationRecord: Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly loadRecentThreadShortcuts: Effect.Effect<
      ReadonlyArray<RecentThreadShortcut>,
      MobileSecureStorage.MobileSecureStorageError
    >;
    readonly saveRecentThreadShortcuts: (
      threads: ReadonlyArray<RecentThreadShortcut>,
    ) => Effect.Effect<
      void,
      MobileSecureStorage.MobileSecureStorageError | MobileStorageEncodeError
    >;
  }
>()("@t3tools/mobile/persistence/mobile-storage/MobileStorage") {}

export const make = Effect.fn("MobileStorage.make")(function* () {
  const secureStorage = yield* MobileSecureStorage.MobileSecureStorage;
  const deviceIdLock = yield* Semaphore.make(1);
  const registrationLock = yield* Semaphore.make(1);
  const shortcutsLock = yield* Semaphore.make(1);

  const removeLegacyBestEffort = (legacyKey: string) =>
    secureStorage
      .removeItem(legacyKey)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove migrated legacy mobile storage key.").pipe(
            Effect.annotateLogs({ legacyKey, error }),
          ),
        ),
      );

  const parseJson = <A>(key: string, raw: string): A | null => {
    if (!raw.trim()) return null;
    try {
      return JSON.parse(raw) as A;
    } catch (cause) {
      console.warn(
        "[mobile-storage] ignored invalid JSON",
        new MobileStorageDecodeError({ key, cause }),
      );
      return null;
    }
  };

  // A non-null empty string in the new key acts as an explicit tombstone (e.g. cleared registration)
  // and must never resurrect a stale legacy value.
  const readWithLegacyMigration = Effect.fn("MobileStorage.readWithLegacyMigration")(function* (
    key: string,
    legacyKey: string,
    options?: { readonly returnLegacyOnWriteFailure?: boolean },
  ) {
    const existing = yield* secureStorage.getItem(key);
    if (existing !== null) return existing.trim() ? existing : null;
    const legacy = yield* secureStorage.getItem(legacyKey);
    if (!legacy?.trim()) return null;
    if (options?.returnLegacyOnWriteFailure) {
      const writeResult = yield* Effect.result(secureStorage.setItem(key, legacy));
      if (writeResult._tag === "Failure") {
        yield* Effect.logWarning(
          "Could not persist migrated legacy mobile storage key; keeping legacy value.",
        ).pipe(Effect.annotateLogs({ key, legacyKey, error: writeResult.failure }));
        return legacy;
      }
    } else {
      yield* secureStorage.setItem(key, legacy);
    }
    yield* removeLegacyBestEffort(legacyKey);
    return legacy;
  });

  const readJson = Effect.fn("MobileStorage.readJson")(function* <A>(
    key: string,
    legacyKey?: string,
    options?: { readonly returnLegacyOnWriteFailure?: boolean },
  ) {
    const raw =
      (legacyKey
        ? yield* readWithLegacyMigration(key, legacyKey, options)
        : yield* secureStorage.getItem(key)) ?? "";
    return parseJson<A>(key, raw);
  });

  const writeJson = Effect.fn("MobileStorage.writeJson")(function* (
    key: string,
    value: unknown,
    legacyKey?: string,
  ) {
    const encoded = yield* encodeJson(value).pipe(
      Effect.mapError((cause) => new MobileStorageEncodeError({ key, cause })),
    );
    yield* secureStorage.setItem(key, encoded);
    if (legacyKey) {
      yield* removeLegacyBestEffort(legacyKey);
    }
  });

  const loadOrCreateAgentAwarenessDeviceId = Effect.gen(function* () {
    const existing = yield* readWithLegacyMigration(
      AGENT_AWARENESS_DEVICE_ID_KEY,
      LEGACY_AGENT_AWARENESS_DEVICE_ID_KEY,
    );
    if (existing) return existing;
    const created = yield* Effect.tryPromise({
      try: () => import("../lib/uuid").then(({ uuidv4 }) => uuidv4()),
      catch: (cause) => new MobileDeviceIdGenerationError({ cause }),
    });
    yield* secureStorage.setItem(AGENT_AWARENESS_DEVICE_ID_KEY, created);
    return created;
  }).pipe(
    deviceIdLock.withPermits(1),
    Effect.withSpan("MobileStorage.loadOrCreateAgentAwarenessDeviceId"),
  );

  const loadAgentAwarenessDeviceId = readWithLegacyMigration(
    AGENT_AWARENESS_DEVICE_ID_KEY,
    LEGACY_AGENT_AWARENESS_DEVICE_ID_KEY,
  ).pipe(deviceIdLock.withPermits(1), Effect.withSpan("MobileStorage.loadAgentAwarenessDeviceId"));

  const loadAgentAwarenessRegistrationRecord = readJson<AgentAwarenessRegistrationRecord>(
    AGENT_AWARENESS_REGISTRATION_KEY,
    LEGACY_AGENT_AWARENESS_REGISTRATION_KEY,
  ).pipe(
    Effect.map((parsed) => {
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.identity !== "string" ||
        typeof parsed.signature !== "string"
      ) {
        return null;
      }
      return {
        identity: parsed.identity,
        signature: parsed.signature,
        ...(typeof parsed.pushToStartToken === "string" && parsed.pushToStartToken
          ? { pushToStartToken: parsed.pushToStartToken }
          : {}),
      };
    }),
    registrationLock.withPermits(1),
    Effect.withSpan("MobileStorage.loadAgentAwarenessRegistrationRecord"),
  );

  const loadRecentThreadShortcuts = readJson<{
    readonly threads?: ReadonlyArray<RecentThreadShortcut>;
  }>(RECENT_THREAD_SHORTCUTS_KEY, LEGACY_RECENT_THREAD_SHORTCUTS_KEY, {
    returnLegacyOnWriteFailure: true,
  }).pipe(
    Effect.map((parsed) =>
      pipe(
        parsed?.threads ?? [],
        Arr.filter(
          (thread) =>
            typeof thread?.environmentId === "string" &&
            thread.environmentId.length > 0 &&
            typeof thread.threadId === "string" &&
            thread.threadId.length > 0 &&
            typeof thread.title === "string",
        ),
      ),
    ),
    shortcutsLock.withPermits(1),
    Effect.withSpan("MobileStorage.loadRecentThreadShortcuts"),
  );

  return MobileStorage.of({
    loadOrCreateAgentAwarenessDeviceId,
    loadAgentAwarenessDeviceId,
    loadAgentAwarenessRegistrationRecord,
    saveAgentAwarenessRegistrationRecord: Effect.fn(
      "MobileStorage.saveAgentAwarenessRegistrationRecord",
    )((record) =>
      writeJson(
        AGENT_AWARENESS_REGISTRATION_KEY,
        record,
        LEGACY_AGENT_AWARENESS_REGISTRATION_KEY,
      ).pipe(registrationLock.withPermits(1)),
    ),
    clearAgentAwarenessRegistrationRecord: secureStorage
      .setItem(AGENT_AWARENESS_REGISTRATION_KEY, "")
      .pipe(
        Effect.andThen(removeLegacyBestEffort(LEGACY_AGENT_AWARENESS_REGISTRATION_KEY)),
        registrationLock.withPermits(1),
        Effect.withSpan("MobileStorage.clearAgentAwarenessRegistrationRecord"),
      ),
    loadRecentThreadShortcuts,
    saveRecentThreadShortcuts: Effect.fn("MobileStorage.saveRecentThreadShortcuts")((threads) =>
      writeJson(RECENT_THREAD_SHORTCUTS_KEY, { threads }, LEGACY_RECENT_THREAD_SHORTCUTS_KEY).pipe(
        shortcutsLock.withPermits(1),
      ),
    ),
  });
});

export const layer = Layer.effect(MobileStorage, make());
