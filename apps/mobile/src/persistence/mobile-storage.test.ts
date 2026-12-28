import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vite-plus/test";

const { values, getItemAsync, setItemAsync, deleteItemAsync, uuidv4 } = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    values,
    getItemAsync: vi.fn(async (key: string) => {
      const value = values.get(key) ?? null;
      await Promise.resolve();
      return value;
    }),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
    deleteItemAsync: vi.fn(async (key: string) => {
      values.delete(key);
    }),
    uuidv4: vi.fn(),
  };
});

vi.mock("expo-secure-store", () => ({ getItemAsync, setItemAsync, deleteItemAsync }));
vi.mock("expo-crypto", () => ({ randomUUID: uuidv4 }));

import "../lib/uuid";

import * as MobileSecureStorage from "./mobile-secure-storage";
import * as MobileStorage from "./mobile-storage";

const deviceIdKey = "zxcz.agent-awareness.device-id";
const makeStorage = MobileStorage.make().pipe(Effect.provide(MobileSecureStorage.layer));

beforeEach(() => {
  values.clear();
  getItemAsync.mockClear();
  setItemAsync.mockClear();
  deleteItemAsync.mockClear();
  uuidv4.mockReset();
  let generated = 0;
  uuidv4.mockImplementation(() => `generated-device-${++generated}`);
});

describe("mobile device identity", () => {
  it.effect("concurrent first-use callers share one persisted device identity", () =>
    Effect.gen(function* () {
      const storage = yield* makeStorage;
      const deviceIds = yield* Effect.all(
        [storage.loadOrCreateAgentAwarenessDeviceId, storage.loadOrCreateAgentAwarenessDeviceId],
        { concurrency: "unbounded" },
      );

      expect(deviceIds).toEqual(["generated-device-1", "generated-device-1"]);
      expect(yield* storage.loadAgentAwarenessDeviceId).toBe(deviceIds[0]);
      expect(values.get(deviceIdKey)).toBe(deviceIds[0]);
      expect(uuidv4).toHaveBeenCalledTimes(1);
      expect(setItemAsync).toHaveBeenCalledTimes(1);
    }),
  );

  // regression: #18837 serialize initial device identity creation
  it.effect("reuses an existing device identity without generating or writing", () =>
    Effect.gen(function* () {
      values.set(deviceIdKey, "existing-device");
      const storage = yield* makeStorage;

      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("existing-device");
      expect(uuidv4).not.toHaveBeenCalled();
      expect(setItemAsync).not.toHaveBeenCalled();
    }),
  );

  it.effect("retries a failed first write without retaining an unpersisted identity", () =>
    Effect.gen(function* () {
      setItemAsync.mockRejectedValueOnce(new Error("Secure storage unavailable"));
      const storage = yield* makeStorage;
      const first = yield* Effect.result(storage.loadOrCreateAgentAwarenessDeviceId);

      expect(first).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "MobileSecureStorageError", operation: "write", key: deviceIdKey },
      });
      expect(yield* storage.loadAgentAwarenessDeviceId).toBeNull();
      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("generated-device-2");
      expect(yield* storage.loadAgentAwarenessDeviceId).toBe("generated-device-2");
      expect(uuidv4).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("migrates legacy t3code device id, registration, and recent shortcuts in place", () =>
    Effect.gen(function* () {
      values.set("t3code.agent-awareness.device-id", "legacy-device-id");
      values.set(
        "t3code.agent-awareness.registration",
        JSON.stringify({ identity: "id-1", signature: "sig-1" }),
      );
      values.set(
        "t3code.recent-thread-shortcuts",
        JSON.stringify({
          threads: [{ environmentId: "env-1", threadId: "t-1", title: "Thread 1" }],
        }),
      );
      const storage = yield* makeStorage;

      expect(yield* storage.loadOrCreateAgentAwarenessDeviceId).toBe("legacy-device-id");
      expect(values.get("zxcz.agent-awareness.device-id")).toBe("legacy-device-id");
      expect(values.has("t3code.agent-awareness.device-id")).toBe(false);

      expect(yield* storage.loadAgentAwarenessRegistrationRecord).toEqual({
        identity: "id-1",
        signature: "sig-1",
      });
      expect(values.get("zxcz.agent-awareness.registration")).toBe(
        JSON.stringify({ identity: "id-1", signature: "sig-1" }),
      );
      expect(values.has("t3code.agent-awareness.registration")).toBe(false);

      expect(yield* storage.loadRecentThreadShortcuts).toEqual([
        { environmentId: "env-1", threadId: "t-1", title: "Thread 1" },
      ]);
      expect(values.has("zxcz.recent-thread-shortcuts")).toBe(true);
      expect(values.has("t3code.recent-thread-shortcuts")).toBe(false);
    }),
  );

  it.effect("preserves legacy key when writing the migrated zxcz key fails", () =>
    Effect.gen(function* () {
      values.set("t3code.agent-awareness.device-id", "legacy-device-id");
      setItemAsync.mockRejectedValueOnce(new Error("Keychain locked"));
      const storage = yield* makeStorage;

      const result = yield* Effect.result(storage.loadAgentAwarenessDeviceId);
      expect(result._tag).toBe("Failure");
      expect(values.get("t3code.agent-awareness.device-id")).toBe("legacy-device-id");
      expect(deleteItemAsync).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "serializes concurrent loadOrCreate and load so legacy device id is never overwritten",
    () =>
      Effect.gen(function* () {
        values.set("t3code.agent-awareness.device-id", "legacy-device-id");
        const storage = yield* makeStorage;

        const [createdOrLoaded, readOnly] = yield* Effect.all(
          [storage.loadOrCreateAgentAwarenessDeviceId, storage.loadAgentAwarenessDeviceId],
          { concurrency: "unbounded" },
        );

        expect(createdOrLoaded).toBe("legacy-device-id");
        expect(readOnly).toBe("legacy-device-id");
        expect(values.get("zxcz.agent-awareness.device-id")).toBe("legacy-device-id");
        expect(values.has("t3code.agent-awareness.device-id")).toBe(false);
        expect(uuidv4).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "does not resurrect a cleared registration from legacy storage even if legacy deletion fails",
    () =>
      Effect.gen(function* () {
        values.set(
          "t3code.agent-awareness.registration",
          JSON.stringify({ identity: "old-id", signature: "old-sig" }),
        );
        deleteItemAsync.mockRejectedValueOnce(new Error("delete failed"));
        const storage = yield* makeStorage;

        yield* storage.clearAgentAwarenessRegistrationRecord;
        expect(yield* storage.loadAgentAwarenessRegistrationRecord).toBeNull();
      }),
  );

  it.effect(
    "returns parsed legacy recent-thread-shortcuts and keeps legacy key when writing new key fails",
    () =>
      Effect.gen(function* () {
        const legacyPayload = JSON.stringify({
          threads: [{ environmentId: "env-1", threadId: "t-1", title: "Saved Thread" }],
        });
        values.set("t3code.recent-thread-shortcuts", legacyPayload);
        setItemAsync.mockRejectedValueOnce(new Error("Keychain locked"));
        const storage = yield* makeStorage;

        expect(yield* storage.loadRecentThreadShortcuts).toEqual([
          { environmentId: "env-1", threadId: "t-1", title: "Saved Thread" },
        ]);
        expect(values.get("t3code.recent-thread-shortcuts")).toBe(legacyPayload);
        expect(deleteItemAsync).not.toHaveBeenCalled();
      }),
  );
});
