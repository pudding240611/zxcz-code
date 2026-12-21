import { describe, expect, it } from "vite-plus/test";

import {
  createMigratedZustandStorage,
  readMigratedStorageValue,
  removeMigratedStorageValue,
  writeMigratedStorageValue,
} from "./zxczStorage";

function createTestStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const ops: string[] = [];
  return {
    map,
    ops,
    getItem: (key: string) => (ops.push(`get:${key}`), map.get(key) ?? null),
    setItem: (key: string, value: string) => void (ops.push(`set:${key}`), map.set(key, value)),
    removeItem: (key: string) => void (ops.push(`remove:${key}`), map.delete(key)),
  };
}

describe("zxczStorage", () => {
  it("migrates old-only t3code:* value by writing zxcz:* before deleting the legacy key", () => {
    const storage = createTestStorage({ "t3code:theme": "dark" });
    expect(readMigratedStorageValue(storage, "zxcz:theme")).toBe("dark");
    expect(storage.map.get("zxcz:theme")).toBe("dark");
    expect(storage.map.has("t3code:theme")).toBe(false);
    expect(storage.ops).toEqual([
      "get:zxcz:theme",
      "get:t3code:theme",
      "set:zxcz:theme",
      "remove:t3code:theme",
    ]);
  });

  it("prefers zxcz:* untouched when both new and legacy keys exist", () => {
    const storage = createTestStorage({ "zxcz:theme": "light", "t3code:theme": "dark" });
    expect(readMigratedStorageValue(storage, "zxcz:theme")).toBe("light");
    expect(storage.map.get("t3code:theme")).toBe("dark");
    expect(storage.ops).toEqual(["get:zxcz:theme"]);
  });

  it("reads legacy keys in priority order and removes all legacy keys after write succeeds", () => {
    const storage = createTestStorage({
      "t3code:renderer-state:v8": '{"v":8}',
      "t3code:renderer-state:v7": '{"v":7}',
    });
    expect(
      readMigratedStorageValue(storage, "zxcz:ui-state:v1", [
        "t3code:ui-state:v1",
        "t3code:renderer-state:v8",
        "t3code:renderer-state:v7",
      ]),
    ).toBe('{"v":8}');
    expect(storage.map.get("zxcz:ui-state:v1")).toBe('{"v":8}');
    expect(storage.map.has("t3code:renderer-state:v8")).toBe(false);
    expect(storage.map.has("t3code:renderer-state:v7")).toBe(false);
  });

  it("keeps the legacy key intact when setItem throws during migration", () => {
    const storage = createTestStorage({ "t3code:theme": "dark" });
    storage.setItem = () => {
      storage.ops.push("set:fail");
      throw new DOMException("quota exceeded", "QuotaExceededError");
    };
    expect(readMigratedStorageValue(storage, "zxcz:theme")).toBe("dark");
    expect(storage.map.get("t3code:theme")).toBe("dark");
    expect(storage.map.has("zxcz:theme")).toBe(false);
    expect(storage.ops).toEqual(["get:zxcz:theme", "get:t3code:theme", "set:fail"]);
  });

  it("preserves legacy key when write fails and clears both keys on remove", () => {
    const storage = createTestStorage({ "t3code:theme": "dark" });
    const failing = {
      ...storage,
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => writeMigratedStorageValue(failing, "zxcz:theme", "light")).toThrow("quota");
    expect(storage.map.get("t3code:theme")).toBe("dark");

    writeMigratedStorageValue(storage, "zxcz:theme", "light");
    expect(storage.map.get("zxcz:theme")).toBe("light");
    expect(storage.map.has("t3code:theme")).toBe(false);

    storage.map.set("t3code:theme", "stale");
    removeMigratedStorageValue(storage, "zxcz:theme");
    expect(storage.map.size).toBe(0);
  });

  it("creates a Zustand adapter that migrates old-only keys and respects write failure", () => {
    const raw = createTestStorage({ "t3code:diff-panel-state:v1": '{"version":2}' });
    const zustandStorage = createMigratedZustandStorage({}, raw);
    expect(zustandStorage.getItem("zxcz:diff-panel-state:v1")).toBe('{"version":2}');
    expect(raw.map.get("zxcz:diff-panel-state:v1")).toBe('{"version":2}');
    expect(raw.map.has("t3code:diff-panel-state:v1")).toBe(false);

    const quotaRaw = createTestStorage({ "t3code:custom-legacy": '{"ok":true}' });
    quotaRaw.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const mapped = createMigratedZustandStorage(
      { "zxcz:custom": ["t3code:custom-legacy"] },
      quotaRaw,
    );
    expect(mapped.getItem("zxcz:custom")).toBe('{"ok":true}');
    expect(quotaRaw.map.get("t3code:custom-legacy")).toBe('{"ok":true}');
  });
});
