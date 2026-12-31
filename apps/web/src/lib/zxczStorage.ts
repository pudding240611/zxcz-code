import type { StateStorage } from "./storage";

type ReadableStorage = Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem" | "removeItem">>;
type WritableStorage = Pick<Storage, "setItem">;

const LEGACY_T3_EXACT_KEYS: Readonly<Record<string, string>> = {
  "zxcz.pullRequests.listScopes": "t3.pullRequests.listScopes",
  "zxcz.pullRequests.savedViews": "t3.pullRequests.savedViews",
  "zxcz.pullRequests.preferences": "t3.pullRequests.preferences",
  "zxcz.pullRequests.recentDetails": "t3.pullRequests.recentDetails",
  "zxcz.issues.savedViews": "t3.issues.savedViews",
  "zxcz.issues.preferences": "t3.issues.preferences",
  "zxcz.backgroundActivity.clientId": "t3.backgroundActivity.clientId",
  "zxcz:guest-awaiting-rows": "t3:guest-awaiting-rows",
  "zxcz:chatgpt-sharing-welcome:v1": "t3:chatgpt-sharing-welcome:v1",
};

const LEGACY_T3_PREFIX_MIGRATIONS: ReadonlyArray<readonly [zxczPrefix: string, t3Prefix: string]> =
  [["zxcz.pullRequests.listScope:", "t3.pullRequests.listScope:"]];

function resolveLegacyT3StorageKey(key: string): string | undefined {
  const exact = LEGACY_T3_EXACT_KEYS[key];
  if (exact !== undefined) return exact;
  for (const [zxczPrefix, t3Prefix] of LEGACY_T3_PREFIX_MIGRATIONS) {
    if (key.startsWith(zxczPrefix)) {
      return `${t3Prefix}${key.slice(zxczPrefix.length)}`;
    }
  }
  return undefined;
}

export function matchesStorageKey(eventKey: string | null, key: string): boolean {
  if (eventKey === key) return true;
  const legacyKey = resolveLegacyT3StorageKey(key);
  return legacyKey !== undefined && eventKey === legacyKey;
}

export function readMigratedStorageValue(
  storage: ReadableStorage,
  key: string,
  explicitLegacyKey?: string,
): string | null {
  const current = storage.getItem(key);
  if (current !== null) return current;
  const legacyKey = explicitLegacyKey ?? resolveLegacyT3StorageKey(key);
  if (legacyKey === undefined || legacyKey === key) return null;
  const legacyValue = storage.getItem(legacyKey);
  if (legacyValue === null) return null;
  if (storage.setItem !== undefined) {
    try {
      storage.setItem(key, legacyValue);
      storage.removeItem?.(legacyKey);
    } catch {
      // Keep returning the legacy value even if storage is read-only or full.
    }
  }
  return legacyValue;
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
  explicitLegacyKey?: string,
): void {
  storage.removeItem(key);
  const legacyKey = explicitLegacyKey ?? resolveLegacyT3StorageKey(key);
  if (legacyKey !== undefined && legacyKey !== key) {
    storage.removeItem(legacyKey);
  }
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
