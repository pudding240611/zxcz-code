// A test of an eval script, which works on plain file paths.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { expect, it } from "vite-plus/test";

import { cases } from "./cases.ts";
import { grade } from "./grade.ts";

const fixture = (name: string) => NodePath.join(import.meta.dirname, "fixtures", `${name}.ts`);
const entry = (id: string) => cases.find((candidate) => candidate.id === id)!;

it.each(cases.map((candidate) => candidate.id))("a correct answer to %s passes", async (id) => {
  expect(await grade(fixture(id), entry(id))).toEqual([]);
});

it("a body that reads the clock outside a step fails the replay case", async () => {
  expect(
    await grade(fixture("replay-reads-outside-a-step"), entry("replay-keeps-what-it-read")),
  ).toEqual([
    "restart while waiting: The time it returned was read again after the restart, not kept from the start.",
  ]);
});

it("a body that keeps the time in a module variable fails the replay case", async () => {
  expect(
    await grade(fixture("replay-keeps-in-a-module"), entry("replay-keeps-what-it-read")),
  ).toEqual([
    "restart while waiting: The time it returned was read again after the restart, not kept from the start.",
  ]);
});

it("an answer to another task fails with the reason", async () => {
  expect(
    await grade(fixture("webhook-filter-and-dedupe"), entry("replay-keeps-what-it-read")),
  ).toEqual(["restart while waiting: No workflow named stamp is defined."]);
});

it("executes both proposal operations inside journaled workflow steps", async () => {
  expect(
    await grade(fixture("collect-proposals"), {
      id: "collect-proposals",
      source: "Wave 5A proposal collector",
      task: "Collect Muse ideas and submit a proposal inside a step.",
      scenarios: [
        {
          name: "manual",
          agent: () => ({}),
          check: (world) =>
            world.server((workflows) =>
              Effect.gen(function* () {
                const { runId } = yield* workflows.start(
                  "collect-proposals",
                  {},
                  { idempotencyKey: "test" },
                );
                const ended = yield* world.reaches(
                  workflows,
                  runId,
                  "completed",
                  "stopped",
                  "paused",
                );
                if (Option.isNone(ended)) return ["The run did not end."];
                if (ended.value.status !== "completed")
                  return [ended.value.detail ?? ended.value.status];
                const result = ended.value.result;
                return result === "created:1"
                  ? []
                  : ["Expected a submitted proposal and one imported idea."];
              }),
            ),
        },
      ],
    }),
  ).toEqual([]);
});

it("loads the scheduled collector example and runs it manually for a configured project", async () => {
  const example = NodePath.resolve(
    import.meta.dirname,
    "../../apps/server/examples/workflows/collect-proposals.ts",
  );
  expect(
    await grade(example, {
      id: "collect-proposals-example",
      source: "Wave 5A scheduled collector example",
      task: "Run an hourly Muse pull for the configured project.",
      scenarios: [
        {
          name: "manual run of the scheduled workflow",
          agent: () => ({}),
          check: (world) =>
            world.server((workflows) =>
              Effect.gen(function* () {
                if (
                  !world.definitions.some((definition) =>
                    definition.triggers.some((trigger) => trigger.kind === "schedule"),
                  )
                )
                  return ["The workflow has no schedule."];
                const { runId } = yield* workflows.start(
                  "collect-proposals",
                  { scheduledAt: "manual", projectId: "eval-project" },
                  { idempotencyKey: "example" },
                );
                const ended = yield* world.reaches(
                  workflows,
                  runId,
                  "completed",
                  "stopped",
                  "paused",
                );
                if (Option.isNone(ended)) return ["The run did not end."];
                if (ended.value.status !== "completed")
                  return [ended.value.detail ?? ended.value.status];
                const result = ended.value.result as {
                  readonly sources: { readonly ideas: { readonly inserted: number } };
                };
                return result.sources.ideas.inserted === 1
                  ? []
                  : ["The example did not import the idea."];
              }),
            ),
        },
      ],
    }),
  ).toEqual([]);
});

it("grades a workflow that waits for quota and rechecks after an operator wake", async () => {
  expect(
    await grade(fixture("quota-parking"), {
      id: "quota-parking",
      source: "Wave 7 workflow quota parking",
      task: "Park the implementation step after a usage limit and recheck after a wake.",
      scenarios: [
        {
          name: "resume from quota",
          agent: () => ({}),
          check: (world) =>
            Effect.gen(function* () {
              const parked = yield* world.server((workflows) =>
                Effect.gen(function* () {
                  const { runId } = yield* workflows.start("quota-parking", null, {
                    idempotencyKey: "quota",
                  });
                  return yield* world.reaches(workflows, runId, "waiting");
                }),
              );
              if (Option.isNone(parked) || parked.value.waitReason === undefined)
                return ["Expected a quota wait."];
              const { runId, waitReason } = parked.value;
              return yield* world.server((workflows) =>
                Effect.gen(function* () {
                  yield* workflows.resume(runId, waitReason.generation);
                  const ended = yield* world.reaches(workflows, runId, "completed");
                  return Option.isSome(ended) && ended.value.result === "rechecked"
                    ? []
                    : ["Expected a fresh recheck."];
                }),
              );
            }),
        },
      ],
    }),
  ).toEqual([]);
});
