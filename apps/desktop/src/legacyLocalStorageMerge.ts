interface MergeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

const ZXCZ_PREFIX = "zxcz:";
const LEGACY_T3CODE_PREFIX = "t3code:";
const PROMPT_STASH_KEYS = new Set(["zxcz:prompt-stash:v2", "t3code:prompt-stash:v2"]);
const COMPOSER_DRAFTS_KEYS = new Set(["zxcz:composer-drafts:v1", "t3code:composer-drafts:v1"]);
const NOT_IMPORTED_KEYS = new Set([
  // Identifies one running install to the server; two apps must not share it.
  "t3.backgroundActivity.clientId",
  "t3code:snap-shot-setup-resume:v1",
  "zxcz:snap-shot-setup-resume:v1",
]);
/** Matches MAX_STASH_ENTRIES in apps/web/src/promptStashStore.ts. */
const MAX_STASH_ENTRIES = 20;
const DRAFT_RECORD_FIELDS = [
  "draftsByThreadKey",
  "draftThreadsByThreadKey",
  "logicalProjectDraftThreadKeyByLogicalProjectKey",
] as const;

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseObject(raw: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mergePromptStash(current: JsonObject, legacy: JsonObject): JsonObject | null {
  const currentEntries = isObject(current.state) ? current.state.entries : null;
  const legacyEntries = isObject(legacy.state) ? legacy.state.entries : null;
  if (!Array.isArray(currentEntries) || !Array.isArray(legacyEntries)) return null;
  if (current.version !== legacy.version) return null;
  const ids = new Set(currentEntries.map((entry) => (isObject(entry) ? entry.id : undefined)));
  const added = legacyEntries.filter((entry) => isObject(entry) && !ids.has(entry.id));
  const state = isObject(current.state) ? current.state : {};
  return {
    ...current,
    state: { ...state, entries: [...currentEntries, ...added].slice(0, MAX_STASH_ENTRIES) },
  };
}

function mergeComposerDrafts(current: JsonObject, legacy: JsonObject): JsonObject | null {
  if (current.version !== legacy.version) return null;
  if (!isObject(current.state) || !isObject(legacy.state)) return null;
  const state: JsonObject = { ...current.state };
  for (const field of DRAFT_RECORD_FIELDS) {
    const currentRecord = state[field];
    const legacyRecord = legacy.state[field];
    if (!isObject(currentRecord) || !isObject(legacyRecord)) return null;
    state[field] = { ...legacyRecord, ...currentRecord };
  }
  return { ...current, state };
}

const isMergedKey = (key: string) => PROMPT_STASH_KEYS.has(key) || COMPOSER_DRAFTS_KEYS.has(key);

function mergeValue(key: string, current: string, legacy: string): string | null {
  const merge = PROMPT_STASH_KEYS.has(key)
    ? mergePromptStash
    : COMPOSER_DRAFTS_KEYS.has(key)
      ? mergeComposerDrafts
      : null;
  if (merge === null) return null;
  const currentObject = parseObject(current);
  const legacyObject = parseObject(legacy);
  if (currentObject === null || legacyObject === null) return null;
  const merged = merge(currentObject, legacyObject);
  return merged === null ? null : JSON.stringify(merged);
}

function migratedKeyFor(key: string): string | null {
  return key.startsWith(LEGACY_T3CODE_PREFIX)
    ? `${ZXCZ_PREFIX}${key.slice(LEGACY_T3CODE_PREFIX.length)}`
    : null;
}

function legacyKeyFor(key: string): string | null {
  return key.startsWith(ZXCZ_PREFIX)
    ? `${LEGACY_T3CODE_PREFIX}${key.slice(ZXCZ_PREFIX.length)}`
    : null;
}

function normalizeLegacyItems(legacyItems: Readonly<Record<string, string>>): Map<string, string> {
  const normalized = new Map<string, string>();
  const deferredLegacy: Array<[string, string]> = [];

  for (const [key, value] of Object.entries(legacyItems)) {
    if (NOT_IMPORTED_KEYS.has(key)) continue;
    if (key.startsWith(LEGACY_T3CODE_PREFIX)) {
      deferredLegacy.push([key, value]);
      continue;
    }
    normalized.set(key, value);
  }

  for (const [legacyKey, legacyValue] of deferredLegacy) {
    const migratedKey = migratedKeyFor(legacyKey)!;
    const migratedValue = normalized.get(migratedKey);
    if (migratedValue === undefined) {
      normalized.set(legacyKey, legacyValue);
      continue;
    }
    const merged = mergeValue(migratedKey, migratedValue, legacyValue);
    if (merged !== null) {
      normalized.set(migratedKey, merged);
    }
  }

  return normalized;
}

export function mergeLegacyLocalStorage(
  storage: MergeStorage,
  legacyItems: Readonly<Record<string, string>>,
): boolean {
  let complete = true;
  const normalized = normalizeLegacyItems(legacyItems);
  // Stash and drafts first, so a full quota costs layout state rather than prompts.
  const entries = [...normalized.entries()].sort(
    ([left], [right]) => Number(isMergedKey(right)) - Number(isMergedKey(left)),
  );
  for (const [key, importedValue] of entries) {
    const migratedKey = migratedKeyFor(key);
    const legacyKey = legacyKeyFor(key);

    let targetKey = key;
    let current: string | null;
    let next: string | null;
    let supersededLegacyKey: string | null = null;

    if (migratedKey !== null) {
      const migratedCurrent = storage.getItem(migratedKey);
      if (migratedCurrent !== null) {
        targetKey = migratedKey;
        current = migratedCurrent;
        next = mergeValue(targetKey, current, importedValue);
      } else {
        current = storage.getItem(key);
        next = current === null ? importedValue : mergeValue(targetKey, current, importedValue);
      }
    } else {
      current = storage.getItem(key);
      if (current === null && legacyKey !== null) {
        const staleLegacy = storage.getItem(legacyKey);
        if (staleLegacy !== null) {
          if (isMergedKey(targetKey)) {
            next = mergeValue(targetKey, importedValue, staleLegacy);
            supersededLegacyKey = next !== null ? legacyKey : null;
          } else {
            supersededLegacyKey = legacyKey;
            next = importedValue;
          }
        } else {
          next = importedValue;
        }
      } else {
        next = current === null ? importedValue : mergeValue(targetKey, current, importedValue);
      }
    }

    if (next === null || next === current) continue;
    try {
      storage.setItem(targetKey, next);
    } catch {
      complete = false;
      continue;
    }
    if (supersededLegacyKey !== null && typeof storage.removeItem === "function") {
      try {
        storage.removeItem(supersededLegacyKey);
      } catch {}
    }
  }
  return complete;
}
