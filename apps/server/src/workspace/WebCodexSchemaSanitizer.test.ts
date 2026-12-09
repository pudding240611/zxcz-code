import { describe, expect, it } from "vite-plus/test";
import {
  makeProjectOptionalInInputSchema,
  sanitizeMcpToolInputSchema,
  upstreamSchemaAcceptsEnvObject,
} from "./WebCodexSchemaSanitizer.ts";

describe("WebCodex schema sanitization", () => {
  it("resolves object unions in array items and preserves Draft-7 tuple constraints conservatively", () => {
    const raw = {
      $schema: "http://json-schema.org/draft-07/schema#",
      definitions: {
        change: {
          oneOf: [
            {
              type: "object",
              required: ["kind", "path"],
              properties: { kind: { const: "add" }, path: { type: "string" } },
            },
            {
              type: "object",
              required: ["kind", "path"],
              properties: { kind: { const: "delete" }, path: { type: "string" } },
            },
          ],
        },
      },
      type: "object",
      required: ["project_id", "changes"],
      properties: {
        project_id: { type: "string", minLength: 4, pattern: "^agent:" },
        changes: { type: "array", items: { $ref: "#/definitions/change" } },
        open: { type: "array", items: [{ type: "string" }] },
        closed: { type: "array", items: [{ type: "string" }], additionalItems: false },
        empty: { type: "array", items: false },
      },
    };
    const schema = makeProjectOptionalInInputSchema(sanitizeMcpToolInputSchema(raw));
    expect(schema).toMatchObject({
      required: ["changes"],
      properties: {
        project_id: { type: "string" },
        changes: {
          type: "array",
          items: {
            type: "object",
            required: ["kind", "path"],
            properties: { kind: { enum: ["add", "delete"] }, path: { type: "string" } },
          },
        },
        open: { type: "array", items: {} },
        closed: { type: "array", items: { type: "string" } },
        empty: { type: "array", items: {}, maxItems: 0 },
      },
    });
    expect(schema).not.toHaveProperty("definitions");
    expect(schema).not.toHaveProperty("properties.project_id.pattern");
    expect(raw.required).toEqual(["project_id", "changes"]);
  });

  it("identifies real environment objects through nullable unions and local references", () => {
    const schema = {
      $defs: {
        "string/env": { type: ["null", "object"], additionalProperties: { type: "string" } },
        cycle: { $ref: "#/$defs/cycle" },
      },
    };
    expect(
      upstreamSchemaAcceptsEnvObject(
        { oneOf: [{ type: "null" }, { $ref: "#/$defs/string~1env" }] },
        schema,
      ),
    ).toBe(true);
    expect(
      upstreamSchemaAcceptsEnvObject({ type: ["null"], $ref: "#/$defs/string~1env" }, schema),
    ).toBe(false);
    expect(
      upstreamSchemaAcceptsEnvObject({ type: "object", additionalProperties: false }, schema),
    ).toBe(false);
    expect(upstreamSchemaAcceptsEnvObject({ $ref: "#/$defs/cycle" }, schema)).toBe(false);
  });
});
