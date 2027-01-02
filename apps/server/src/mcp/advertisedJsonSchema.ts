import * as Equal from "effect/Equal";
import * as Predicate from "effect/Predicate";
import { Tool } from "effect/ai";

type Json = unknown;
type JsonObject = { [key: string]: Json };

export const compareStableKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const LITERAL_SCHEMA_KEYS = new Set(["const", "enum", "default", "examples"]);
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
]);

type CanonicalizeMode = "schema" | "schemaMap" | "literal";

const canonicalizeNode = (value: Json, mode: CanonicalizeMode): Json => {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeNode(item, mode === "literal" ? "literal" : "schema"));
  }
  if (!Predicate.isObject(value)) return value;
  const sorted: JsonObject = {};
  for (const key of Object.keys(value).toSorted(compareStableKey)) {
    const raw = (value as JsonObject)[key];
    let normalized: Json;
    if (mode === "literal") {
      normalized = canonicalizeNode(raw, "literal");
    } else if (mode === "schemaMap") {
      normalized = canonicalizeNode(raw, "schema");
    } else if (
      key === "required" &&
      Array.isArray(raw) &&
      raw.every((item): item is string => typeof item === "string")
    ) {
      normalized = Array.from(new Set(raw)).toSorted(compareStableKey);
    } else if (LITERAL_SCHEMA_KEYS.has(key)) {
      normalized = canonicalizeNode(raw, "literal");
    } else if (SCHEMA_MAP_KEYS.has(key)) {
      normalized = canonicalizeNode(raw, "schemaMap");
    } else {
      normalized = canonicalizeNode(raw, "schema");
    }
    // Use defineProperty so own property names like "__proto__" are preserved instead of mutating the prototype.
    Object.defineProperty(sorted, key, {
      value: normalized,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return sorted;
};

/** Recursively sorts plain JSON object keys in stable ASCII order without mutating literal/enum/tuple arrays. */
export const canonicalizeJsonSchema = <T>(value: T): T => canonicalizeNode(value, "schema") as T;

const isNullSchema = (value: Json) =>
  Predicate.isObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

// Gemini rejects function declarations whose enums hold anything but strings.
const isNonStringEnum = (key: string, value: Json) =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagsOf = (branch: JsonObject, key: string): ReadonlyArray<string> => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  return Predicate.isObject(property) &&
    property.type === "string" &&
    Array.isArray(property.enum) &&
    property.enum.every((value): value is string => typeof value === "string")
    ? property.enum
    : [];
};

const withoutTag = (
  { properties, ...rest }: JsonObject & { properties: JsonObject },
  tag: string,
) => {
  const { [tag]: _tag, ...otherProperties } = properties;
  return { ...rest, properties: otherProperties };
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0]!.properties)
    .toSorted(compareStableKey)
    .find((key) => {
      const tags = objects.map((object) => tagsOf(object, key));
      const values = tags.flat();
      return tags.every((group) => group.length > 0) && new Set(values).size === values.length;
    });
  if (tag === undefined) return undefined;
  const values = objects.flatMap((object) => tagsOf(object, tag));
  if (values.length > objects.length) {
    const first = objects[0]!;
    const common = withoutTag(first, tag);
    if (
      !Array.isArray(first.required) ||
      !first.required.includes(tag) ||
      !objects.every(
        (object) =>
          Equal.equals(object.properties[tag], { type: "string", enum: tagsOf(object, tag) }) &&
          Equal.equals(withoutTag(object, tag), common),
      )
    ) {
      return undefined;
    }
    return {
      ...first,
      properties: { ...first.properties, [tag]: { type: "string", enum: values } },
    };
  }
  const properties: JsonObject = {
    [tag]: { type: "string", enum: values },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = Predicate.isObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }
  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const compact = (schema: Json, optional: boolean): Json => {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, false));
  if (!Predicate.isObject(schema)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const redundantPrefix =
    schema.type === "array" &&
    Array.isArray(schema.prefixItems) &&
    schema.prefixItems.length === 1 &&
    Equal.equals(schema.prefixItems[0], schema.items);
  let result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "prefixItems" && redundantPrefix) continue;
    if (key === "additionalProperties" && value === true) continue;
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (isNonStringEnum(key, value)) continue;
    if (LITERAL_SCHEMA_KEYS.has(key)) {
      result[key] = value;
    } else if (key === "properties" && Predicate.isObject(value)) {
      result[key] = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [
          name,
          compact(property, !required.has(name)),
        ]),
      );
    } else {
      result[key] = compact(value, false);
    }
  }
  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !(optional && isNullSchema(branch)) && !isJsonStringSchema(branch));
    const { anyOf: _anyOf, ...rest } = result;
    const only = branches.length === 1 ? branches[0] : mergeTaggedObjects(branches);
    result = Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
  }
  return result;
};

/**
 * The input schema T3 advertises for a tool. Drops JSON noise that every thread pays for:
 * `additionalProperties: true`, safe-integer bounds, nested `anyOf`, JSON-string fallbacks, and
 * the `null` branch of optional properties. A tagged union of objects becomes one object.
 * Decoding still uses the full schema, so each tag's own required fields still apply.
 */
const peerParameters: Readonly<Record<string, ReadonlyArray<string>>> = {
  thread_launch: ["delegatedFrom", "workflowRun", "allowPlanFallback"],
  thread_send: ["workflowOwner"],
};

export const advertisedJsonSchema = (
  tool: Tool.Any,
  options?: { readonly linkedPeer: boolean },
) => {
  const schema = compact(Tool.getJsonSchema(tool), false) as ReturnType<typeof Tool.getJsonSchema>;
  const peerFields = Object.hasOwn(peerParameters, tool.name)
    ? peerParameters[tool.name]
    : undefined;
  const filtered =
    options?.linkedPeer === true || peerFields === undefined
      ? schema
      : {
          ...schema,
          properties: Object.fromEntries(
            Object.entries(schema.properties ?? {}).filter(([name]) => !peerFields.includes(name)),
          ),
        };
  return canonicalizeJsonSchema(filtered);
};
