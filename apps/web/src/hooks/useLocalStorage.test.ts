import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

function createStorage(overrides: Partial<Storage> = {}): Storage {
  const store = new Map<string, string>();
  return {
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
    ...overrides,
  };
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

describe("local storage errors", () => {
  it("retries when access to browser storage becomes available", async () => {
    const storage = createStorage();
    storage.setItem("read-key", JSON.stringify("saved value"));
    let blocked = true;
    vi.stubGlobal("window", {
      get localStorage() {
        if (blocked) throw new Error("storage unavailable");
        return storage;
      },
    });
    const { getLocalStorageItem, LocalStorageOperationError } = await import("./useLocalStorage");

    expect(() => getLocalStorageItem("read-key", Schema.String)).toThrow(
      LocalStorageOperationError,
    );
    blocked = false;
    expect(getLocalStorageItem("read-key", Schema.String)).toBe("saved value");
  });

  it("migrates old-only t3code:* values in place and preserves them on quota failure", async () => {
    const storage = createStorage();
    storage.setItem("t3code:sample-setting", JSON.stringify("migrated"));
    vi.stubGlobal("window", { localStorage: storage });
    const { getLocalStorageItem, removeLocalStorageItem } = await import("./useLocalStorage");

    expect(getLocalStorageItem("zxcz:sample-setting", Schema.String)).toBe("migrated");
    expect(storage.getItem("zxcz:sample-setting")).toBe(JSON.stringify("migrated"));
    expect(storage.getItem("t3code:sample-setting")).toBeNull();

    storage.setItem("t3code:sample-setting", JSON.stringify("stale"));
    removeLocalStorageItem("zxcz:sample-setting");
    expect(storage.getItem("t3code:sample-setting")).toBeNull();

    const underlying = createStorage();
    underlying.setItem("t3code:quota-key", JSON.stringify("kept"));
    vi.stubGlobal("window", {
      localStorage: {
        ...underlying,
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      },
    });
    expect(getLocalStorageItem("zxcz:quota-key", Schema.String)).toBe("kept");
    expect(underlying.getItem("t3code:quota-key")).toBe(JSON.stringify("kept"));
  });
});
