import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema, canonicalizeJsonSchema } from "./advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

it("keeps the minimum length of a nonempty array and the distinct prefix of a tuple", () => {
  const item = Schema.Struct({ value: Schema.String });
  const tool = Tool.make("arrays", {
    parameters: Schema.Struct({
      list: Schema.NonEmptyArray(item),
      tuple: Schema.TupleWithRest(Schema.Tuple([Schema.Int]), [item]),
    }),
  });

  expect(advertisedJsonSchema(tool).properties).toEqual({
    list: {
      type: "array",
      items: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      minItems: 1,
    },
    tuple: {
      type: "array",
      prefixItems: [{ type: "integer" }],
      items: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      minItems: 1,
    },
  });
});

it("preserves literal data through the advertised schema compaction step", () => {
  const literal = {
    anyOf: [{ type: "object" }, { type: "string", contentMediaType: "application/json" }],
    additionalProperties: true,
    maximum: Number.MAX_SAFE_INTEGER,
    required: ["z", "a", "z"],
  };
  const tool = Tool.dynamic("literal_data", {
    parameters: { type: "object", properties: { value: { const: literal } } },
  });

  expect(advertisedJsonSchema(tool).properties).toEqual({ value: { const: literal } });
});

it("merges disjoint string tags only when the multi-value branches share their constraints", () => {
  const first = Schema.Struct({ op: Schema.Literals(["a", "b"]), value: Schema.String });
  const tool = Tool.make("filters", {
    parameters: Schema.Struct({
      merged: Schema.Union([
        first,
        Schema.Struct({ op: Schema.Literal("c"), value: Schema.String }),
      ]),
      overlapping: Schema.Union([
        first,
        Schema.Struct({ op: Schema.Literals(["b", "c"]), value: Schema.String }),
      ]),
      correlated: Schema.Union([
        first,
        Schema.Struct({ op: Schema.Literal("c"), value: Schema.Number }),
      ]),
    }),
  });

  expect(advertisedJsonSchema(tool).properties).toMatchObject({
    merged: {
      type: "object",
      properties: { op: { type: "string", enum: ["a", "b", "c"] }, value: { type: "string" } },
      required: ["op", "value"],
    },
    overlapping: { anyOf: expect.any(Array) },
    correlated: { anyOf: expect.any(Array) },
  });
  expect(advertisedJsonSchema(OrchestratorToolkit.tools.schedule_task)).toMatchObject({
    properties: {
      schedule: {
        properties: {
          filters: {
            items: {
              anyOf: [
                {
                  properties: {
                    op: { enum: ["equals", "notEquals", "startsWith"] },
                    value: { type: "string" },
                  },
                  required: ["op", "path", "value"],
                },
                {
                  properties: { op: { enum: ["in"] }, value: { type: "array" } },
                  required: ["op", "path", "value"],
                },
                { properties: { op: { enum: ["exists"] } }, required: ["op", "path"] },
              ],
            },
          },
        },
      },
    },
  });
});

it("serializes advertised JSON schemas with deterministic canonical key order across builds", () => {
  const tool = Tool.make("canonical_check", {
    parameters: Schema.Struct({
      zebra: Schema.String,
      alpha: Schema.Struct({
        second: Schema.Int,
        first: Schema.String,
      }),
      middle: Schema.optional(Schema.Boolean),
    }),
  });

  const firstBuild = advertisedJsonSchema(tool);
  const secondBuild = advertisedJsonSchema(tool);
  expect(JSON.stringify(firstBuild)).toBe(JSON.stringify(secondBuild));
  expect(Object.keys(firstBuild)).toEqual(["properties", "required", "type"]);
  const properties = (firstBuild.properties ?? {}) as Record<
    string,
    { properties?: Record<string, unknown> }
  >;
  expect(Object.keys(properties)).toEqual(["alpha", "middle", "zebra"]);
  expect(Object.keys(properties.alpha?.properties ?? {})).toEqual(["first", "second"]);

  const objA = canonicalizeJsonSchema({
    z: 1,
    required: ["zeta", "alpha", "zeta"],
    enum: ["second", "first"],
    a: { d: true, b: [3, 1, 2] },
  });
  const objB = canonicalizeJsonSchema({
    a: { b: [3, 1, 2], d: true },
    enum: ["second", "first"],
    required: ["alpha", "zeta"],
    z: 1,
  });
  expect(JSON.stringify(objA)).toBe(JSON.stringify(objB));
  expect(JSON.stringify(objA)).toBe(
    '{"a":{"b":[3,1,2],"d":true},"enum":["second","first"],"required":["alpha","zeta"],"z":1}',
  );

  // Own "__proto__" property names must survive canonicalization without mutating prototypes.
  const withProto = JSON.parse(
    '{"type":"object","properties":{"__proto__":{"type":"string"},"alpha":{"type":"number"}}}',
  ) as Record<string, unknown>;
  const canonicalProto = canonicalizeJsonSchema(withProto);
  expect(JSON.stringify(canonicalProto)).toBe(
    '{"properties":{"__proto__":{"type":"string"},"alpha":{"type":"number"}},"type":"object"}',
  );
  expect(
    Object.prototype.hasOwnProperty.call(
      (canonicalProto as { properties: Record<string, unknown> }).properties,
      "__proto__",
    ),
  ).toBe(true);

  // Literal contexts (const, enum, default, examples) and schema-map keys must not mutate array order.
  const withLiterals = canonicalizeJsonSchema({
    type: "object",
    required: ["z", "a", "z"],
    properties: {
      required: {
        type: "object",
        const: { required: ["z", "a", "z"] },
        default: { required: ["b", "a"] },
      },
      choice: {
        enum: [{ required: ["z", "a"] }, { required: ["b", "a"] }],
      },
    },
  });
  expect(withLiterals.required).toEqual(["a", "z"]);
  expect(
    (
      withLiterals.properties as {
        required: { const: { required: string[] }; default: { required: string[] } };
      }
    ).required.const.required,
  ).toEqual(["z", "a", "z"]);
  expect(
    (withLiterals.properties as { required: { default: { required: string[] } } }).required.default
      .required,
  ).toEqual(["b", "a"]);
  expect(
    (withLiterals.properties as { choice: { enum: Array<{ required: string[] }> } }).choice.enum,
  ).toEqual([{ required: ["z", "a"] }, { required: ["b", "a"] }]);
});
