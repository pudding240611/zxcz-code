import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpToolExposure from "./McpToolExposure.ts";

describe("McpToolExposure deterministic ordering", () => {
  const sampleTools: ReadonlyArray<McpToolExposure.SearchableTool> = [
    {
      name: "worktree_status",
      description: "Inspect branch and worktree status.",
      inputSchema: {
        type: "object",
        properties: { z: { type: "string" }, a: { type: "string" } },
      },
    },
    {
      name: "worktree_list",
      description: "List branch refs and worktree paths.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
      },
    },
    {
      name: "worktree_handoff",
      description: "Move this thread into a worktree.",
      inputSchema: {
        type: "object",
        properties: { branch: { type: "string" } },
      },
    },
  ];

  it.effect(
    "returns byte-identical search results for unsorted and reversed tool inputs when sortTiesByName is enabled",
    () =>
      Effect.gen(function* () {
        const exposureA = McpToolExposure.make(
          () => sampleTools,
          () => Effect.void,
          { sortTiesByName: true },
        );
        const exposureB = McpToolExposure.make(
          () => sampleTools.toReversed(),
          () => Effect.void,
          { sortTiesByName: true },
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
