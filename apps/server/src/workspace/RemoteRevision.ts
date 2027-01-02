import { isObject as isRecord } from "effect/Predicate";

import { assertUnambiguousJson } from "../strictJson.ts";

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

export { assertUnambiguousJson };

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
