import { describe, expect, it } from "vite-plus/test";

import {
  createMigratedZustandStorage,
  matchesStorageKey,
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
  it("reads only the zxcz:* key and ignores legacy t3code:* keys", () => {
    const storage = createTestStorage({ "t3code:theme": "dark" });
    expect(readMigratedStorageValue(storage, "zxcz:theme")).toBeNull();
    expect(storage.map.get("t3code:theme")).toBe("dark");
    expect(storage.ops).toEqual(["get:zxcz:theme"]);
  });

  it("reads, writes, removes, and matches only the requested key", () => {
    const storage = createTestStorage({ "zxcz:theme": "light", "t3code:theme": "dark" });
    expect(matchesStorageKey("zxcz:theme", "zxcz:theme")).toBe(true);
    expect(matchesStorageKey("t3code:theme", "zxcz:theme")).toBe(false);
    expect(readMigratedStorageValue(storage, "zxcz:theme")).toBe("light");

    writeMigratedStorageValue(storage, "zxcz:theme", "dark");
    expect(storage.map.get("zxcz:theme")).toBe("dark");

    removeMigratedStorageValue(storage, "zxcz:theme");
    expect(storage.map.has("zxcz:theme")).toBe(false);
    expect(storage.map.get("t3code:theme")).toBe("dark");
  });

  it("creates a Zustand adapter that reads and writes zxcz:* keys directly", () => {
    const raw = createTestStorage({ "t3code:diff-panel-state:v1": '{"version":2}' });
    const zustandStorage = createMigratedZustandStorage(raw);
    expect(zustandStorage.getItem("zxcz:diff-panel-state:v1")).toBeNull();
    zustandStorage.setItem("zxcz:diff-panel-state:v1", '{"version":3}');
    expect(zustandStorage.getItem("zxcz:diff-panel-state:v1")).toBe('{"version":3}');
    zustandStorage.removeItem("zxcz:diff-panel-state:v1");
    expect(zustandStorage.getItem("zxcz:diff-panel-state:v1")).toBeNull();
  });
});
