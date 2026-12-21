import type { StateStorage } from "./storage";

const ZXCZ_STORAGE_PREFIX = "zxcz:";
const LEGACY_T3CODE_STORAGE_PREFIX = "t3code:";

type ReadableStorage = Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem" | "removeItem">>;
type WritableStorage = Pick<Storage, "setItem"> & Partial<Pick<Storage, "removeItem">>;

export function defaultLegacyStorageKeys(newKey: string): ReadonlyArray<string> {
  return newKey.startsWith(ZXCZ_STORAGE_PREFIX)
    ? [`${LEGACY_T3CODE_STORAGE_PREFIX}${newKey.slice(ZXCZ_STORAGE_PREFIX.length)}`]
    : [];
}

export function matchesStorageKey(
  eventKey: string | null,
  newKey: string,
  legacyKeys: ReadonlyArray<string> = defaultLegacyStorageKeys(newKey),
): boolean {
  return eventKey === newKey || (eventKey !== null && legacyKeys.includes(eventKey));
}

function removeLegacyKeys(
  storage: Partial<Pick<Storage, "removeItem">>,
  newKey: string,
  legacyKeys: ReadonlyArray<string>,
): void {
  if (typeof storage.removeItem !== "function") return;
  for (const legacyKey of legacyKeys) {
    if (legacyKey === newKey) continue;
    try {
      storage.removeItem(legacyKey);
    } catch {}
  }
}

export function readMigratedStorageValue(
  storage: ReadableStorage,
  newKey: string,
  legacyKeys: ReadonlyArray<string> = defaultLegacyStorageKeys(newKey),
): string | null {
  const current = storage.getItem(newKey);
  if (current !== null) return current;
  for (const legacyKey of legacyKeys) {
    if (legacyKey === newKey) continue;
    const legacyValue = storage.getItem(legacyKey);
    if (legacyValue === null) continue;
    if (typeof storage.setItem !== "function") return legacyValue;
    try {
      storage.setItem(newKey, legacyValue);
    } catch {
      return legacyValue;
    }
    removeLegacyKeys(storage, newKey, legacyKeys);
    return legacyValue;
  }
  return null;
}

export function writeMigratedStorageValue(
  storage: WritableStorage,
  newKey: string,
  value: string,
  legacyKeys: ReadonlyArray<string> = defaultLegacyStorageKeys(newKey),
): void {
  storage.setItem(newKey, value);
  removeLegacyKeys(storage, newKey, legacyKeys);
}

export function removeMigratedStorageValue(
  storage: Pick<Storage, "removeItem">,
  newKey: string,
  legacyKeys: ReadonlyArray<string> = defaultLegacyStorageKeys(newKey),
): void {
  storage.removeItem(newKey);
  removeLegacyKeys(storage, newKey, legacyKeys);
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

export function createMigratedZustandStorage(
  legacyKeyMap: Readonly<Record<string, ReadonlyArray<string>>> = {},
  storage?: Partial<StateStorage> | null,
): StateStorage {
  const base = resolveBaseStorage(storage === undefined ? safeLocalStorage() : storage);
  const keysFor = (name: string): ReadonlyArray<string> =>
    Object.hasOwn(legacyKeyMap, name) ? legacyKeyMap[name]! : defaultLegacyStorageKeys(name);
  const sync: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (key) => {
      const value = base.getItem(key);
      return typeof value === "string" ? value : null;
    },
    setItem: (key, value) => void base.setItem(key, value),
    removeItem: (key) => void base.removeItem(key),
  };
  return {
    getItem: (name) => readMigratedStorageValue(sync, name, keysFor(name)),
    setItem: (name, value) => writeMigratedStorageValue(sync, name, value, keysFor(name)),
    removeItem: (name) => removeMigratedStorageValue(sync, name, keysFor(name)),
  };
}
