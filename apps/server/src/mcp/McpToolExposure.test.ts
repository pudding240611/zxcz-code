import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { canonicalizeJsonSchema, compareStableKey } from "./advertisedJsonSchema.ts";
import * as McpToolExposure from "./McpToolExposure.ts";

describe("McpToolExposure deterministic ordering", () => {
  const sampleTools: ReadonlyArray<McpToolExposure.SearchableTool> = [
    {
      name: "worktree_status",
      description: "Inspect branch and worktree status.",
      inputSchema: canonicalizeJsonSchema({
        type: "object",
        properties: { z: { type: "string" }, a: { type: "string" } },
      }),
    },
    {
      name: "worktree_list",
      description: "List branch refs and worktree paths.",
      inputSchema: canonicalizeJsonSchema({
        type: "object",
        properties: { query: { type: "string" } },
      }),
    },
    {
      name: "worktree_handoff",
      description: "Move this thread into a worktree.",
      inputSchema: canonicalizeJsonSchema({
        type: "object",
        properties: { branch: { type: "string" } },
      }),
    },
  ];

  it.effect(
    "returns byte-identical search results when fed canonicalized tool sets from different registration orders",
    () =>
      Effect.gen(function* () {
        const canonicalize = (tools: ReadonlyArray<McpToolExposure.SearchableTool>) =>
          tools.toSorted((a, b) => compareStableKey(a.name, b.name));
        const exposureA = McpToolExposure.make(
          () => canonicalize(sampleTools),
          () => Effect.void,
        );
        const exposureB = McpToolExposure.make(
          () => canonicalize(sampleTools.toReversed()),
          () => Effect.void,
        );

        for (const mode of ["deferred", "deferred-proxy"] as const) {
          const resultA = yield* exposureA.search("session-alpha", "worktree", { mode });
          const resultB = yield* exposureB.search("session-beta", "worktree", { mode });
          expect(JSON.stringify(resultA)).toBe(JSON.stringify(resultB));
          expect(resultA.map((tool) => tool.name)).toEqual([
            "worktree_handoff",
            "worktree_list",
            "worktree_status",
          ]);
        }
      }),
  );
});
