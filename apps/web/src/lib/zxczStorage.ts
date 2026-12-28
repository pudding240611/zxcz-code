import type { StateStorage } from "./storage";

type ReadableStorage = Pick<Storage, "getItem">;
type WritableStorage = Pick<Storage, "setItem">;

export function matchesStorageKey(eventKey: string | null, key: string): boolean {
  return eventKey === key;
}

export function readMigratedStorageValue(storage: ReadableStorage, key: string): string | null {
  return storage.getItem(key);
}

export function writeMigratedStorageValue(
  storage: WritableStorage,
  key: string,
  value: string,
): void {
  storage.setItem(key, value);
}

export function removeMigratedStorageValue(
  storage: Pick<Storage, "removeItem">,
  key: string,
): void {
  storage.removeItem(key);
}

function safeLocalStorage(): Storage | undefined {
  try {
    if (typeof window !== "undefined") return window.localStorage;
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {}
  return undefined;
}

function resolveBaseStorage(storage: Partial<StateStorage> | null | undefined): StateStorage {
  if (
    storage !== null &&
    storage !== undefined &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  ) {
    return storage as StateStorage;
  }
  const store = new Map<string, string>();
  return {
    getItem: (name) => store.get(name) ?? null,
    setItem: (name, value) => {
      store.set(name, value);
    },
    removeItem: (name) => {
      store.delete(name);
    },
  };
}

export function createMigratedZustandStorage(storage?: Partial<StateStorage> | null): StateStorage {
  const base = resolveBaseStorage(storage === undefined ? safeLocalStorage() : storage);
  return {
    getItem: (name) => {
      const value = base.getItem(name);
      return typeof value === "string" ? value : null;
    },
    setItem: (name, value) => {
      base.setItem(name, value);
    },
    removeItem: (name) => {
      base.removeItem(name);
    },
  };
}
