import { isObject as isRecord } from "effect/Predicate";

const MAX_U64 = 18_446_744_073_709_551_615n;
const REVISION_FIELDS = new Set(["read_revision", "expected_read_revision"]);
const REVISION_NUMBER = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

const exactInteger = (value: string): string | undefined => {
  const match = value.length <= 64 ? REVISION_NUMBER.exec(value) : null;
  if (match === null) return undefined;
  const [, whole = "", fractional = "", exponent = "0"] = match;
  const shift = Number(exponent) - fractional.length;
  if (!Number.isInteger(shift) || Math.abs(shift) > 64) return undefined;
  const digits = whole + fractional;
  const cut = digits.length + shift;
  if (cut < 0 || /[1-9]/.test(digits.slice(Math.max(0, cut)))) return undefined;
  const integer = (digits.slice(0, cut) + "0".repeat(Math.max(0, shift))).replace(/^0+(?=\d)/, "");
  if (integer.length > 20 || BigInt(integer) > MAX_U64) return undefined;
  return integer || "0";
};

export const parseWorkspaceJson = (text: string): unknown =>
  JSON.parse(text, (key, value: unknown, context) =>
    REVISION_FIELDS.has(key) && typeof value === "number"
      ? (exactInteger(context.source ?? "") ?? context.source)
      : value,
  );

export const rewriteReadRevisionArgument = (value: unknown) => {
  const raw =
    typeof value === "string"
      ? value.trim()
      : typeof value === "number" && Number.isSafeInteger(value)
        ? String(value)
        : "";
  const integer = exactInteger(raw);
  return integer === undefined ? undefined : JSON.rawJSON(integer);
};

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
