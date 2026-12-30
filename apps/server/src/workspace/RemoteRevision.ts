import { isObject as isRecord } from "effect/Predicate";

const REVISION_FIELDS = new Set(["read_revision", "expected_read_revision"]);
const SAFE_REVISION_DIGITS = /^(?:0|[1-9]\d{0,15})$/;

const parseSafeReadRevision = (value: unknown): number | undefined => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!SAFE_REVISION_DIGITS.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
};

/**
 * Lightweight single-pass JSON ambiguity pre-scanner (inspired by toolhive json_ambiguity
 * and pipelock dupkey/walker): rejects objects with duplicate keys, case-folded key
 * collisions, or NUL bytes in keys before JSON.parse runs.
 */
export function assertUnambiguousJson(text: string): void {
  const stack: Array<
    { kind: "object"; expectKey: boolean; keys: Set<string> } | { kind: "array" }
  > = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text.charCodeAt(i);
    // Skip JSON whitespace (space, tab, LF, CR)
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i += 1;
      continue;
    }
    if (ch === 0x7b) {
      // '{'
      stack.push({ kind: "object", expectKey: true, keys: new Set() });
      i += 1;
      continue;
    }
    if (ch === 0x7d) {
      // '}'
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === 0x5b) {
      // '['
      stack.push({ kind: "array" });
      i += 1;
      continue;
    }
    if (ch === 0x5d) {
      // ']'
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === 0x2c) {
      // ','
      const top = stack.at(-1);
      if (top?.kind === "object") top.expectKey = true;
      i += 1;
      continue;
    }
    if (ch === 0x3a) {
      // ':'
      const top = stack.at(-1);
      if (top?.kind === "object") top.expectKey = false;
      i += 1;
      continue;
    }
    if (ch === 0x22) {
      // '"'
      const start = i;
      i += 1;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 0x5c) {
          // '\\'
          i += 2;
          continue;
        }
        if (c === 0x22) {
          i += 1;
          break;
        }
        i += 1;
      }
      const top = stack.at(-1);
      if (top?.kind === "object" && top.expectKey) {
        const rawToken = text.slice(start, i);
        const decoded = JSON.parse(rawToken) as string;
        if (decoded.includes("\u0000")) {
          throw new SyntaxError("Ambiguous JSON: object key contains NUL byte.");
        }
        const folded = decoded.toLowerCase();
        if (top.keys.has(folded)) {
          throw new SyntaxError(`Ambiguous JSON: duplicate or case-colliding key '${decoded}'.`);
        }
        top.keys.add(folded);
        top.expectKey = false;
      }
      continue;
    }
    i += 1;
  }
}

export const parseWorkspaceJson = (text: string): unknown => {
  assertUnambiguousJson(text);
  return JSON.parse(text, (key, value: unknown, context) =>
    REVISION_FIELDS.has(key) && typeof value === "number" && !Number.isSafeInteger(value)
      ? (context.source ?? value)
      : value,
  );
};

export const rewriteReadRevisionArgument = (value: unknown): number | undefined =>
  parseSafeReadRevision(value);

export const exposeReadRevisionStrings = (schema: Record<string, unknown>): void => {
  if (isRecord(schema.properties)) {
    for (const [key, field] of Object.entries(schema.properties)) {
      if (!REVISION_FIELDS.has(key) || !isRecord(field)) continue;
      schema.properties[key] = {
        anyOf: [{ type: "string", pattern: "^[0-9]+$" }, field],
        description: "Pass the revision string returned by the read tool unchanged.",
      };
    }
  }
  for (const child of Object.values(schema)) {
    if (isRecord(child)) exposeReadRevisionStrings(child);
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isRecord(item)) exposeReadRevisionStrings(item);
      }
    }
  }
};
