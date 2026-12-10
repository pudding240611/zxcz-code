import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  UsageLimitSourceId,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { checkTriggers, daily, every, Tick, webhook, WebhookRequest } from "./triggers.ts";
import { issues, pullRequests } from "./forgeApi.ts";
import { cancel, runs, signalAll, start, withdraw } from "./stepServices.ts";
import {
  type InRun,
  type WorkflowDefinition,
  engineWorkflow,
  invoke,
  skip,
  sleep,
  step,
  stop,
  subject,
  tags,
  text,
  title,
  wait,
  within,
  workflow,
} from "./workflow.ts";
import { type AgentResult, WorkflowAgentError, WorkflowAgents } from "./WorkflowAgents.ts";
import { isLocalWriterSettled, readCompletedTurn } from "./WorkflowAgentThreads.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import * as ServerSettings from "../serverSettings.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowQuotaWaitsMigration from "../persistence/Migrations/121_WorkflowQuotaWaits.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import {
  Issue,
  pullRequestReferenceOf,
  type SubjectInput,
  unavailable,
  WorkflowForge,
  WorkflowForgeError,
} from "./WorkflowForge.ts";
import * as WorkflowQuota from "./WorkflowQuota.ts";
import { quota } from "./quotaApi.ts";
import { QuotaSnapshot, selectQuotaCandidate } from "./workflowQuotaSelection.ts";
import { issueReference, noteReference } from "./runReferences.ts";
import { agent, ask } from "./workflowAgent.ts";
import * as Workflows from "./Workflows.ts";
import { loadDefinitions } from "./WorkflowRuntime.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import type { WorkflowRun, WorkflowRunStatus } from "./WorkflowStore.ts";

const once = { retry: { times: 0 } } as const;

/** Holds the `work` step of an `owned` run in `busy` mode until the test lets it go. */
interface Latch {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly cleaned: Deferred.Deferred<void>;
  /** Holds the `bad` step of a `sibling` run until the test lets it go. */
  readonly bad: Deferred.Deferred<void>;
}

/** A workflow whose `flaky` step fails until `failures` reaches zero, counting every execution. */
const definitions = (
  counts: Ref.Ref<Record<string, number>>,
  failures: Ref.Ref<number>,
  latch: Latch,
) => {
  const count = (name: string) =>
    Ref.updateAndGet(counts, (all) => ({ ...all, [name]: (all[name] ?? 0) + 1 })).pipe(
      Effect.map((all) => all[name]!),
    );
  return [
    workflow(
      "owned",
      {
        version: 1,
        payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold", "busy"]) }),
        // Counted by how the run ended, and failing for as long as `failures` says.
        onEnd: (payload, end) =>
          Effect.gen(function* () {
            // The engine's setting for reading integers must not reach a cleanup either.
            if (yield* SqlClient.SafeIntegers) return yield* Effect.fail("SafeIntegers leaked");
            if (payload.mode === "busy") {
              // Says whether the step it cleans up after had finished.
              const all = yield* Ref.get(counts);
              yield* count(`end:busy:${all["work"] === 1 ? "after" : "before"} work`);
              return yield* Deferred.succeed(latch.cleaned, undefined);
            }
            const left = yield* Ref.getAndUpdate(failures, (rest) => Math.max(0, rest - 1));
            if (left > 0) return yield* Effect.fail("the machine would not go");
            yield* count(`end:${payload.mode}:${end.outcome}:${end.reason ?? ""}`);
          }),
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.mode === "busy") {
            yield* step(
              "work",
              { returns: Schema.Number },
              Effect.andThen(
                Effect.andThen(
                  Deferred.succeed(latch.entered, undefined),
                  Deferred.await(latch.release),
                ),
                count("work"),
              ),
            );
          }
          yield* step("take", { returns: Schema.Number, ...once }, count("take"));
          if (payload.mode === "stop") return yield* stop("no need");
          if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
        }),
    ),
    workflow(
      "flaky",
      {
        version: 1,
        payload: Schema.Struct({ id: Schema.String, settle: Schema.optional(Schema.Boolean) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.settle === true) {
            const tried = yield* step.try(
              "settled",
              { returns: Schema.Number },
              Effect.flatMap(
                Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                (left) => (left > 0 ? Effect.fail("the dependency is down") : count("settled")),
              ),
            );
            return tried.outcome === "done" ? `settled ${tried.value}` : `gave up: ${tried.reason}`;
          }
          yield* step("before", { returns: Schema.Number, ...once }, count("before"));
          const attempt = yield* step(
            "flaky",
            { returns: Schema.Number, ...once },
            Effect.flatMap(
              Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
              (left) => (left > 0 ? Effect.fail("the dependency is down") : count("flaky")),
            ),
          );
          return `done on attempt ${attempt}`;
        }),
    ),
    /** Fails `bad` beside an open wait, as long as `failures` says. */
    workflow("sibling", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
      Effect.map(
        Effect.all(
          [
            step(
              "bad",
              { returns: Schema.Number, ...once },
              Effect.andThen(
                Effect.andThen(Deferred.await(latch.bad), count("bad tries")),
                Effect.flatMap(
                  Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                  (left) => (left > 0 ? Effect.fail("the dependency is down") : count("bad")),
                ),
              ),
            ),
            wait("sib", { returns: Schema.String }),
          ],
          { concurrency: 2 },
        ),
        ([bad, sib]) => `${bad} ${Option.getOrElse(sib, () => "none")}`,
      ),
    ),
    /** Fails `bad` beside an open question, as long as `failures` says. */
    workflow("doubting", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
      Effect.map(
        Effect.all(
          [
            step(
              "bad",
              { returns: Schema.Number, ...once },
              Effect.andThen(
                Deferred.await(latch.bad),
                Effect.flatMap(
                  Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                  (left) => (left > 0 ? Effect.fail("the dependency is down") : Effect.succeed(1)),
                ),
              ),
            ),
            ask("sure", { title: "Sure?", choices: ["Yes", "No"] }),
          ],
          { concurrency: 2 },
        ),
        ([bad, sure]) => `${bad} ${Option.isSome(sure) ? sure.value.choice : "none"}`,
      ),
    ),
    workflow(
      "review",
      {
        version: 1,
        payload: Schema.Struct({ change: Schema.String, timeout: Schema.optional(Schema.String) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          yield* title(`review of ${payload.change}`);
          yield* sleep("settle", "1 millis");
          const [a, b] = yield* Effect.all(
            [
              step("check/a", { returns: Schema.Number, ...once }, count("check/a")),
              step("check/b", { returns: Schema.Number, ...once }, count("check/b")),
            ],
            { concurrency: 2 },
          );
          const verdict = yield* wait("verdict", {
            returns: Schema.Struct({ merge: Schema.Boolean }),
            channel: payload.change,
            ...(payload.timeout === undefined ? {} : { timeout: "0 millis" }),
          });
          if (Option.isNone(verdict)) return yield* stop("nobody answered");
          yield* step("after", { returns: Schema.Number, ...once }, count("after"));
          return `${a + b} checks, merge: ${verdict.value.merge}`;
        }),
    ),
    /** Reads a number from text, which its JSON Schema cannot say: any string fits that. */
    workflow("reading", { version: 1, payload: Schema.Struct({}), returns: Schema.Number }, () =>
      Effect.map(
        wait("count", { returns: Schema.FiniteFromString }),
        Option.getOrElse(() => -1),
      ),
    ),
    workflow(
      "broken",
      {
        version: 1,
        payload: Schema.Struct({
          how: Schema.Literals(["dies", "unstorable", "undefined", "nested"]),
        }),
      },
      (payload): Effect.Effect<unknown, never, InRun> => {
        if (payload.how === "dies") {
          return step(
            "dies",
            { returns: Schema.Void, ...once },
            Effect.die(new Error("null dereference")),
          );
        }
        if (payload.how === "undefined") {
          // No `returns`: read as JSON reads it, without the undefined fields.
          return Effect.map(
            step.try("void", { returns: Schema.Void, ...once }, Effect.void),
            (r) => ({ r, id: undefined, list: [undefined] }),
          );
        }
        if (payload.how === "nested") {
          return step(
            "nested",
            { returns: Schema.Json, ...once },
            Effect.succeed({ deep: [{ id: undefined }] } as unknown as Schema.Json),
          );
        }
        return Effect.asVoid(
          step("unstorable", { returns: Schema.Int, ...once }, Effect.succeed(1.5)),
        );
      },
    ),
    workflow("twice", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.gen(function* () {
        yield* step("same", { returns: Schema.Void, ...once }, Effect.void);
        yield* step("same", { returns: Schema.Void, ...once }, Effect.void);
      }),
    ),
    workflow("reserved", { version: 1, payload: Schema.Struct({}) }, () =>
      step("onEnd", { returns: Schema.Void, ...once }, Effect.void),
    ),
    ...[1, 2].map((version) =>
      workflow("versioned", { version, payload: Schema.Struct({}), returns: Schema.Number }, () =>
        Effect.succeed(version),
      ),
    ),
  ];
};

const kid = workflow(
  "kid",
  {
    version: 1,
    payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
    returns: Schema.String,
  },
  (payload) =>
    Effect.gen(function* () {
      if (payload.mode === "stop") return yield* stop("nothing to do");
      if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
      return "grown";
    }),
);
const family = [
  kid,
  /** Runs a kid as part of itself and reports how the kid ended. */
  workflow(
    "parent",
    {
      version: 1,
      payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
      returns: Schema.String,
    },
    (payload) =>
      Effect.map(invoke("kid", kid, payload), (ended) =>
        ended.outcome === "completed" ? ended.value : `${ended.outcome}: ${ended.reason}`,
      ),
  ),
  /** Invokes under a name a step of its own already has, or by a name and not the definition. */
  workflow(
    "clash",
    { version: 1, payload: Schema.Struct({ byName: Schema.optional(Schema.Boolean) }) },
    (payload) =>
      payload.byName === true
        ? // Files are not type-checked, so this is what one that passes a name does.
          invoke("child", "kid" as unknown as typeof kid, { mode: "finish" })
        : Effect.andThen(
            step("kid", { returns: Schema.Void, ...once }, Effect.void),
            invoke("kid", kid, { mode: "finish" }),
          ),
  ),
  /** Starts two kids and does not wait for them. */
  workflow(
    "spawner",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Array(Schema.String) },
    () =>
      step(
        "spawn",
        { returns: Schema.Array(Schema.String), ...once },
        Effect.forEach(["one", "two"], (key) =>
          Effect.map(start(kid, { mode: "finish" }, { key: `spawned/${key}` }), (run) => run.runId),
        ),
      ),
  ),
  /** Two agents at once, the second with a minute to finish. */
  workflow("pair", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
    Effect.map(
      Effect.all(
        [
          agent("left", { brief: "Left.", project: "p1" }),
          agent("right", { brief: "Right.", project: "p1", timeout: "1 minute" }),
        ],
        { concurrency: 2 },
      ),
      ([left, right]) => `${left.value} ${right.value}`,
    ),
  ),
];

const fix = workflow(
  "fix",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      environment: Schema.optional(Schema.String),
      // Lands with a model of its own, which a continued thread cannot take.
      reshape: Schema.optional(Schema.Boolean),
      /** The address of the issue the fix is for. */
      issue: Schema.optional(Schema.String),
    }),
    returns: Schema.String,
  },
  (payload) =>
    Effect.gen(function* () {
      const written = yield* agent("write", {
        brief: "Write the fix.",
        project: payload.project,
        ...(payload.environment === undefined ? {} : { environment: payload.environment }),
        ...(payload.issue === undefined
          ? {}
          : { issue: { project: payload.project, url: payload.issue } }),
        returns: Schema.Struct({
          branch: Schema.String,
          commits: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
        }),
      });
      const answer = yield* ask("merge", {
        title: `Merge ${written.value.branch}?`,
        choices: ["Merge", "Leave"],
        data: { branch: written.value.branch },
      });
      if (Option.isNone(answer) || answer.value.choice !== "Merge") return yield* stop("left");
      const landed = yield* agent("land", {
        brief: "Land it.",
        thread: written.thread,
        ...(payload.reshape === true ? { model: { instanceId: "codex", model: "gpt" } } : {}),
      });
      return `${written.value.branch}: ${landed.value}`;
    }),
);

/** Waits at a gate with others, until whoever keeps it lets everyone through. */
const gate = workflow(
  "gate",
  { version: 1, payload: Schema.Struct({ gate: Schema.String }), returns: Schema.String },
  (payload) =>
    Effect.map(
      wait("through", { returns: Schema.String, channel: payload.gate }),
      Option.getOrElse(() => "never"),
    ),
);
const control = [
  gate,
  /** Looks at the runs at the gates, lets one gate's through, or sends one run away. */
  workflow(
    "keeper",
    {
      version: 1,
      payload: Schema.Struct({ act: Schema.Literals(["look", "open", "dismiss", "leave"]) }),
      returns: Schema.Json,
    },
    (payload, run) =>
      step(
        "act",
        { returns: Schema.Json, ...once },
        Effect.gen(function* () {
          const waiting = yield* runs({ workflow: gate, keyPrefix: "visit/" });
          if (payload.act === "open") return yield* signalAll({ channel: "north" }, "go on");
          if (payload.act === "leave") return yield* Effect.as(cancel(run.id, "done here"), null);
          if (payload.act === "dismiss") {
            const last = waiting.find((visit) => visit.key === "visit/3");
            return yield* Effect.as(cancel(last?.id ?? "", "the gate is closed"), null);
          }
          return waiting.map((visit) => `${visit.key} ${visit.status}`).toSorted();
        }),
      ),
  ),
  /** Gives the job to a second agent when the first one fails, and says how it went. */
  workflow(
    "fallback",
    {
      version: 1,
      payload: Schema.Struct({
        project: Schema.String,
        environment: Schema.optional(Schema.String),
        timeout: Schema.optional(Schema.Literal("1 minute")),
        /** Says which thread the first agent's failure came back with. */
        thread: Schema.optional(Schema.Boolean),
      }),
      returns: Schema.String,
    },
    (payload) =>
      Effect.gen(function* () {
        const output = Schema.Struct({ head: Schema.String });
        const first = yield* agent.try("first", {
          brief: "Fix it.",
          project: payload.project,
          ...(payload.environment === undefined ? {} : { environment: payload.environment }),
          returns: output,
          ...(payload.timeout === undefined ? {} : { timeout: payload.timeout }),
        });
        if (first.outcome === "done") return first.value.head;
        if (first.usageLimitResetAt !== undefined) {
          const answer = yield* ask("approve-handoff", {
            title: "Continue with the backup?",
            choices: ["continue", "stop"],
            data: { resetAt: first.usageLimitResetAt },
          });
          if (Option.isNone(answer) || answer.value.choice !== "continue") {
            return yield* stop("Handoff declined.");
          }
        }
        const second = yield* agent.try("second", {
          brief: "Fix it.",
          project: "p1",
          model: { instanceId: "backup", model: "backup-model" },
          returns: output,
        });
        if (second.outcome === "failed") return yield* stop(second.reason);
        const where = payload.thread === true ? ` in ${first.thread?.threadId ?? "no thread"}` : "";
        return `${second.value.head} after: ${first.reason}${where}`;
      }),
  ),
];

const lockFailures = { left: 0 };
const fanFailures = { left: 0 };
/** Starts the name of the step a run queues at for a place in a pool. */
const PLACE = "@pool:";
/** The runs that got into a pool, in the order they did. */
const entered: Array<string> = [];
const holdUntilDone = (id: string) =>
  Effect.andThen(
    step(
      "entered",
      { returns: Schema.Number, ...once },
      Effect.sync(() => entered.push(id)),
    ),
    Effect.asVoid(wait("done", { returns: Schema.Null })),
  );
/** Opened by the test to let a run's cleanup finish. */
const cleanupGate = { open: Effect.void as Effect.Effect<void> };
const pooled = [
  workflow("pooled", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("p", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Fails inside its lock while `lockFailures` lasts. */
  workflow("locked", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within(
      "q",
      { limit: 1 },
      Effect.andThen(
        step(
          "try",
          { returns: Schema.Number, ...once },
          Effect.suspend(() =>
            lockFailures.left-- > 0 ? Effect.fail("not yet") : Effect.succeed(1),
          ),
        ),
        holdUntilDone(payload.id),
      ),
    ),
  ),
  workflow(
    "solo",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 1 },
    (payload) => holdUntilDone(payload.id),
  ),
  workflow(
    "soloEnd",
    {
      version: 1,
      payload: Schema.Struct({ id: Schema.String }),
      concurrency: 1,
      onEnd: (payload) =>
        Effect.andThen(
          Effect.suspend(() => cleanupGate.open),
          Effect.sync(() => entered.push(`end:${payload.id}`)),
        ),
    },
    (payload) => holdUntilDone(payload.id),
  ),
  /** No pools, and step names that only look like a pool's. */
  workflow("poolNamed", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, () =>
    Effect.andThen(
      step("pool:prepare", { returns: Schema.Void, ...once }, Effect.void),
      Effect.asVoid(wait("pool:release", { returns: Schema.Null })),
    ),
  ),
  /** Two workflows that share a pool and ask for different limits. */
  workflow("narrow", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("m", { limit: 1 }, holdUntilDone(payload.id)),
  ),
  workflow("wide", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("m", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Holds two places in `q` side by side, and fails in one of them while `fanFailures` lasts. */
  workflow("fan", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    Effect.asVoid(
      Effect.forEach(
        ["x", "y"],
        (side) =>
          within(
            "q",
            { limit: 2 },
            Effect.gen(function* () {
              yield* step(
                `entered ${side}`,
                { returns: Schema.Number, ...once },
                Effect.sync(() => entered.push(`${payload.id}/${side}`)),
              );
              yield* wait(`go ${side}`, { returns: Schema.Null });
              yield* step(
                `try ${side}`,
                { returns: Schema.Number, ...once },
                Effect.suspend(() =>
                  fanFailures.left-- > 0 ? Effect.fail("not yet") : Effect.succeed(1),
                ),
              );
              yield* wait(`done ${side}`, { returns: Schema.Null });
            }),
          ),
        { concurrency: "unbounded" },
      ),
    ),
  ),
  /** Names of its own that look like the ones a pool's queue step had before. */
  workflow(
    "soloNamed",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 1 },
    (payload) =>
      within(
        "w",
        { limit: 1 },
        Effect.andThen(
          step("pool:soloNamed", { returns: Schema.Void, ...once }, Effect.void),
          Effect.andThen(
            step("pool:w", { returns: Schema.Void, ...once }, Effect.void),
            holdUntilDone(payload.id),
          ),
        ),
      ),
  ),
  /** A step named as only a pool's own queue step may be. */
  workflow("placeNamed", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, () =>
    step(`${PLACE}mine`, { returns: Schema.Void, ...once }, Effect.void),
  ),
  /** Asks for a place in a pool from inside that pool. */
  workflow("nested", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within("n", { limit: 2 }, within("n", { limit: 2 }, holdUntilDone(payload.id))),
  ),
  workflow(
    "soloNested",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 2 },
    (payload) => within("soloNested", { limit: 2 }, holdUntilDone(payload.id)),
  ),
  /** Fails inside its lock, carries on outside it, and holds there. */
  workflow("caught", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    Effect.andThen(
      Effect.ignore(within("c", { limit: 1 }, Effect.fail("unavailable"))),
      holdUntilDone(payload.id),
    ),
  ),
];

type Started = Parameters<WorkflowAgents["Service"]["start"]>[0];

/** Agents the test plays: it sees each turn start and decides how that turn ends. */
const fakeAgents = () => {
  const turns = new Map<
    string,
    { started: Deferred.Deferred<Started>; ended: Deferred.Deferred<AgentResult> }
  >();
  const interrupted: Array<{
    readonly threadId: string;
    readonly environment?: string | undefined;
    readonly turnId?: string | undefined;
  }> = [];
  const starts: string[] = [];
  let threads = 0;
  let refusals = 0;
  const webCodexBindings = new Map<string, string>();
  const bindingReads: string[] = [];
  const unreadable = new Set<string>();
  const unanswered = new Set<string>();
  const unstartable = new Set<string>();
  const turn = (key: string) => {
    const known = turns.get(key);
    if (known !== undefined) return known;
    const made = {
      started: Deferred.makeUnsafe<Started>(),
      ended: Deferred.makeUnsafe<AgentResult>(),
    };
    turns.set(key, made);
    return made;
  };
  return {
    service: WorkflowAgents.of({
      isSettled: ({ turnId }) => Deferred.isDone(turn(turnId).ended),
      isWebCodexBound: (project) =>
        Effect.gen(function* () {
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a step" });
          }
          bindingReads.push(project);
          return webCodexBindings.has(project);
        }),
      start: (input) =>
        Effect.gen(function* () {
          // The engine's own setting for reading integers must not reach what a step calls.
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a step" });
          }
          if (input.project === "nowhere" || unstartable.delete(input.key)) {
            return yield* new WorkflowAgentError({ reason: "No project is registered there." });
          }
          starts.push(input.key);
          yield* Deferred.succeed(turn(input.key).started, input);
          // As the threads do: the issue a thread is linked to is what its step touched.
          if (input.issue !== undefined && "url" in input.issue) {
            yield* noteReference({
              kind: "issue",
              key: input.issue.url,
              address: { url: input.issue.url },
              title: "",
            });
          }
          return {
            threadId: input.thread ?? `thread-${++threads}`,
            turnId: input.key,
            ...(input.environment === undefined ? {} : { environment: input.environment }),
          };
        }),
      result: (started) => {
        const once = (keys: Set<string>) =>
          [...keys].some((key) => started.turnId.endsWith(`/${key}`) && keys.delete(key));
        if (once(unreadable)) {
          return Effect.fail(new WorkflowAgentError({ reason: "the result could not be read" }));
        }
        return once(unanswered) ? Effect.never : Deferred.await(turn(started.turnId).ended);
      },
      // Counted per try, so a retry of the same stop uses up a refusal too.
      interrupt: (thread) =>
        Effect.gen(function* () {
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a stop" });
          }
          if (refusals-- > 0) return yield* new WorkflowAgentError({ reason: "the link is down" });
          interrupted.push(thread);
          const ended =
            thread.turnId !== undefined && turns.has(thread.turnId)
              ? yield* Deferred.isDone(turns.get(thread.turnId)!.ended)
              : false;
          return ended ? ("ended" as const) : ("stopped" as const);
        }),
    }),
    webCodexBindings,
    bindingReads,
    starts,
    interrupted,
    /** The next read of a turn with this key fails. */
    unreadableResult: (key: string) => {
      unreadable.add(key);
    },
    /** The next read of a turn with this key never answers, as one that is waited past. */
    unansweredResult: (key: string) => {
      unanswered.add(key);
    },
    /** The turn of `runId` with this key cannot be started. */
    unstartable: (runId: string, key: string) => {
      unstartable.add(`${runId}/${key}`);
    },
    /** Turns down the next `count` stops. */
    refuseStops: (count: number) => {
      refusals = count;
    },
    /** The turn of `runId` with this key, once it has been started. */
    started: (runId: string, key: string) => Deferred.await(turn(`${runId}/${key}`).started),
    end: (runId: string, key: string, result: Partial<AgentResult>) =>
      Deferred.succeed(turn(`${runId}/${key}`).ended, {
        ending: "completed" as const,
        detail: "",
        reply: "",
        ...result,
      }),
  };
};

/** While set, `nightly` turns down every tick, so its start fails. */
const ticks = { refused: false };
const triggered = [
  workflow(
    "nightly",
    {
      version: 1,
      payload: Tick.check(Schema.makeFilter(() => !ticks.refused || "not now")),
      returns: Schema.String,
      triggers: [every("1 hour")],
    },
    (tick) => Effect.succeed(tick.scheduledAt),
  ),
  workflow(
    "morning",
    { version: 1, payload: Tick, triggers: [daily("09:00", { weekdays: [1, 2, 3, 4, 5] })] },
    () => Effect.void,
  ),
  workflow(
    "inbound",
    {
      version: 1,
      payload: WebhookRequest,
      triggers: [
        webhook("push", {
          key: (request) =>
            request.headers["x-delivery"] ??
            (JSON.parse(request.body) as { readonly delivery?: string }).delivery,
        }),
      ],
    },
    (request) => (request.body === "ping" ? skip("only a ping") : Effect.succeed(request.body)),
  ),
];

const sorted = [
  /** Tags its run, then asks a question of the kind it was started with, or of none. */
  workflow(
    "sorter",
    {
      version: 1,
      payload: Schema.Struct({
        tags: Schema.Array(Schema.String),
        kind: Schema.optional(Schema.String),
      }),
      asks: { feature: "Feature wanted?", intended: "Bug or intended?" },
    },
    Effect.fn(function* (payload) {
      yield* tags(payload.tags);
      const question = { title: "Which way?", choices: ["Yes", "No"] } as const;
      yield* ask(
        "sort",
        payload.kind === undefined ? question : { ...question, kind: payload.kind },
      );
    }),
  ),
  /** Asks with choices that say what they do, one of them only with a reason, and a link. */
  workflow(
    "described",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Json },
    Effect.fn(function* () {
      const answer = yield* ask("wanted", {
        title: "Build this?",
        links: [{ label: "The request", url: "https://example.com/issues/1" }],
        choices: [
          "Later",
          { value: "Yes", description: "Work starts on it" },
          { value: "No", requireReason: true },
        ],
      });
      return Option.getOrNull(answer);
    }),
  ),
  /** Finds runs by their tag, or by the kind of question they have open. */
  workflow(
    "finder",
    {
      version: 1,
      payload: Schema.Struct({
        kind: Schema.optional(Schema.String),
        tag: Schema.optional(Schema.String),
      }),
      returns: Schema.Array(Schema.String),
    },
    (payload) =>
      step(
        "find",
        { returns: Schema.Array(Schema.String) },
        Effect.map(
          runs({
            workflow: "sorter",
            ...(payload.kind === undefined ? {} : { kind: payload.kind }),
            ...(payload.tag === undefined ? {} : { tag: payload.tag }),
          }),
          (found) => found.map((run) => `${run.key} ${run.tags.join("+")}`).toSorted(),
        ),
      ),
  ),
  /** Asks, and when the question is withdrawn asks again. */
  workflow(
    "wanting",
    { version: 1, payload: Schema.Struct({}), returns: Schema.String },
    Effect.fn(function* () {
      const wanted = yield* ask("wanted", { title: "Wanted?", choices: ["Yes", "No"] });
      if (Option.isSome(wanted)) return wanted.value.choice;
      const again = yield* ask("again", { title: "Still wanted?", choices: ["Yes", "No"] });
      return Option.match(again, { onNone: () => "never", onSome: (it) => `then ${it.choice}` });
    }),
  ),
  /** Withdraws another run's question from a step. */
  workflow(
    "withdrawer",
    {
      version: 1,
      payload: Schema.Struct({ run: Schema.String, name: Schema.String }),
      returns: Schema.String,
    },
    (payload) =>
      step(
        "withdraw",
        { returns: Schema.String, ...once },
        withdraw({ run: payload.run, name: payload.name, reason: "settled elsewhere" }),
      ),
  ),
];

/** Says what it is about, once or more, then waits; or starts one about a thread and finds it. */
const about = workflow(
  "about",
  {
    version: 1,
    payload: Schema.Struct({ subjects: Schema.Array(Schema.Json) }),
  },
  Effect.fn(function* (payload) {
    for (const value of payload.subjects) yield* subject(value as SubjectInput);
    yield* wait("go", { returns: Schema.String });
  }),
);
const aboutFinder = workflow(
  "aboutFinder",
  {
    version: 1,
    payload: Schema.Struct({ threadId: Schema.String, url: Schema.String }),
    returns: Schema.Array(Schema.String),
  },
  (payload) =>
    step(
      "find",
      { returns: Schema.Array(Schema.String) },
      Effect.gen(function* () {
        yield* start(
          about,
          { subjects: [] },
          { key: "started", subject: { threadId: payload.threadId } },
        );
        const found = [
          ...(yield* runs({ workflow: about, subject: { threadId: payload.threadId } })),
          // An issue's web address finds the run about that issue, as the CLI's does.
          ...(yield* runs({ workflow: about, subject: payload.url })),
        ];
        return found.map((run) => `${run.key} ${run.subject?.kind}`);
      }),
    ),
);

const PROJECT = "/home/me/app";
const triage = workflow(
  "triage",
  {
    version: 1,
    payload: Issue,
    returns: Schema.String,
    triggers: [issues.opened({ project: PROJECT, labels: ["bug"] })],
  },
  Effect.fn(function* (issue) {
    yield* step(
      "thank",
      { returns: Schema.Void },
      issues.comment(issue, `Looking at ${issue.title}.`),
    );
    return issue.displayKey;
  }),
);
const decodeIssue = Schema.decodeSync(Issue);
const land = workflow(
  "land",
  { version: 1, payload: Schema.Struct({ url: Schema.String }), returns: Schema.String },
  Effect.fn(function* (payload) {
    const standing = yield* pullRequests.wait(
      "checks",
      { project: PROJECT, url: payload.url },
      { until: "checks", timeout: "1 hour" },
    );
    return Option.match(standing, { onNone: () => "gave up", onSome: (at) => at.checks });
  }),
);
const issueAt = (key: string, createdAt: string) =>
  decodeIssue({
    projectId: "project-1",
    projectTitle: "app",
    tracker: "github",
    host: "github.com",
    scope: "me/app",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/me/app/issues/${key}`,
    author: null,
    state: { name: "open", category: "open" },
    createdAt,
    updatedAt: createdAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  });
/** A tracker that lists what the test put in it and remembers what was said. */
// The real trackers read the server's own tables, which do not decode under the engine's BigInts.
const asTheServerReads = <A>(answer: () => A) =>
  Effect.flatMap(SqlClient.SafeIntegers, (bigInts) =>
    bigInts
      ? Effect.fail(new WorkflowForgeError({ reason: "called with the engine's BigInts on" }))
      : Effect.sync(answer),
  );

const fakeForge = () => {
  const open: Array<Issue> = [];
  const asked: Array<Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]> = [];
  const comments: Array<string> = [];
  const pullRequest = {
    state: "open",
    mergeability: "mergeable",
    url: "https://github.com/me/app/pull/7",
    checks: [{ name: "test", status: "pending", description: null, url: null }],
  };
  return {
    open,
    asked,
    comments,
    pullRequest,
    service: WorkflowForge.of({
      ...unavailable,
      pullRequests: {
        ...unavailable.pullRequests,
        // Only what a wait looks at; the rest of a pull request is the host's business.
        read: () =>
          asTheServerReads(() => structuredClone(pullRequest)).pipe(
            Effect.tap((read) =>
              noteReference(
                pullRequestReferenceOf(
                  {
                    projectId: ProjectId.make("project-1"),
                    host: "github.com",
                    repository: "me/app",
                    number: 7,
                  },
                  { url: read.url, state: read.state },
                ),
              ),
            ),
            Effect.map((read) => read as never),
          ),
      },
      issues: {
        ...unavailable.issues,
        list: (query) =>
          asTheServerReads(() => {
            asked.push(query);
            return open;
          }),
        comment: (issue, body) =>
          asTheServerReads(
            () => void comments.push(`${"key" in issue ? issue.key : issue.url}: ${body}`),
          ).pipe(
            Effect.andThen("key" in issue ? noteReference(issueReference(issue)) : Effect.void),
          ),
      },
    }),
  };
};

/** Whether an answer's stamp is an instant between two the test saw, the ends included. */
const stampedBetween = (stamp: string, from: DateTime.Utc, to: DateTime.Utc) => {
  const at = Date.parse(stamp);
  return DateTime.toEpochMillis(from) <= at && at <= DateTime.toEpochMillis(to);
};

const harness = Effect.fnUntraced(function* (
  store?: typeof WorkflowStore.layer,
  quota = WorkflowQuota.unavailable,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflows-" });
  const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowQuotaWaitsMigration),
    ),
    database,
  );
  const counts = yield* Ref.make<Record<string, number>>({});
  const failures = yield* Ref.make(0);
  const latch: Latch = {
    entered: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
    cleaned: yield* Deferred.make<void>(),
    bad: yield* Deferred.make<void>(),
  };
  // One database file, so a second engine built from it is the server after a restart.
  const agents = fakeAgents();
  const forge = fakeForge();
  const all: ReadonlyArray<WorkflowDefinition> = [
    triage,
    land,
    ...definitions(counts, failures, latch),
    fix,
    ...triggered,
    ...family,
    ...control,
    ...sorted,
    ...pooled,
    about,
    aboutFinder,
  ];
  const engineOf = (registered: typeof all) =>
    WorkflowEngine.layer(registered, store).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agents.service)),
      Layer.provide(Layer.succeed(WorkflowForge, forge.service)),
      Layer.provide(Layer.succeed(WorkflowQuota.WorkflowQuota, quota)),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
    );
  // The engine polls its message store, backs off between retries and bounds its shutdown, all
  // on the clock, so time runs for as long as a server is up, shutdown included. A test closes
  // `clock` to hold time still until it has seen what it waits for.
  const clock = yield* Latch.make(true);
  /** With `registered`, a server whose files define only those. */
  const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>, registered = all) =>
    Effect.raceFirst(
      Effect.scoped(Effect.provide(use, engineOf(registered))),
      Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
    );
  return { counts, failures, latch, boot, agents, forge, clock, database };
});

/** The store the engine writes to, for a test to leave what a crash would have left. */
const exposedStore = () => {
  const made = Deferred.makeUnsafe<WorkflowStore.WorkflowStore["Service"]>();
  return {
    layer: Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.tap(WorkflowStore.make, (store) => Deferred.succeed(made, store)),
    ),
    store: Deferred.await(made),
  };
};

/** The review workflow sleeps first, which is waiting too; this is its wait for a verdict. */
const atVerdict = (run: WorkflowRun) => run.status === "waiting" && run.detail === "verdict";
const status =
  (...statuses: ReadonlyArray<WorkflowRunStatus>) =>
  (run: WorkflowRun) =>
    statuses.includes(run.status);

const decodeApproval = Schema.decodeUnknownSync(
  Schema.Struct({ data: Schema.Struct({ body: Schema.String }) }),
);
const decodeVerification = Schema.decodeUnknownSync(
  Schema.Struct({
    recipe: Schema.String,
    headCommit: Schema.NullOr(Schema.String),
    dirtyFingerprint: Schema.NullOr(Schema.String),
    attempt: Schema.Int,
    passed: Schema.Boolean,
    exitCode: Schema.NullOr(Schema.Int),
    summary: Schema.String,
    logPath: Schema.String,
  }),
);
const QuotaSnapshotJson = Schema.fromJsonString(QuotaSnapshot);
const encodeQuotaSnapshot = Schema.encodeEffect(QuotaSnapshotJson);
const decodeQuotaSnapshot = Schema.decodeEffect(QuotaSnapshotJson);

it.effect("ranks only the project's available provider models and accepts unknown quota", () => {
  const projectId = ProjectId.make("quota-project");
  const disabled = ProviderInstanceId.make("claudeAgent");
  const enabled = ProviderInstanceId.make("codex");
  const workspaceRoot = "/home/user/repo";
  const checkedAt = "2026-11-29T12:00:00.000Z";
  const model = {
    slug: "in-workspace",
    name: "Workspace model",
    isCustom: true,
    capabilities: null,
  };
  const provider = {
    instanceId: enabled,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [{ ...model, slug: "global-only" }],
    workspaceSnapshots: [
      { cwd: workspaceRoot, checkedAt, models: [model], slashCommands: [], skills: [] },
    ],
    slashCommands: [],
    skills: [],
  } satisfies ServerProvider;
  return Effect.gen(function* () {
    const quota = yield* WorkflowQuota.WorkflowQuota;
    const candidates = [
      { instanceId: disabled, model: model.slug },
      { instanceId: enabled, model: "global-only" },
      { instanceId: enabled, model: model.slug },
    ] as const;
    const eligible = yield* quota.eligible(workspaceRoot, candidates);
    const snapshot = yield* quota.read({
      instanceIds: eligible.map(({ instanceId }) => instanceId),
      refresh: false,
    });
    assert.deepStrictEqual(eligible, [candidates[2]]);
    assert.equal(snapshot[0]?.status, "unknown");
    const decision = selectQuotaCandidate(eligible, snapshot, 0);
    assert.deepStrictEqual(decision.outcome === "selected" && decision.candidate, candidates[2]);
  }).pipe(
    Effect.provide(
      WorkflowQuota.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([provider, { ...provider, instanceId: disabled }]),
            }),
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.succeed([]),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([enabled, disabled]),
            }),
            Layer.mock(ProjectService.ProjectService)({
              getByWorkspaceRoot: () =>
                Effect.succeedSome(
                  Project.make({
                    id: projectId,
                    title: "Quota project",
                    workspaceRoot,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: checkedAt,
                    updatedAt: checkedAt,
                    deletedAt: null,
                  }),
                ),
            }),
            ServerSettings.layerTest({
              projectSettingsOverrides: {
                [projectId]: { providerInstances: { [disabled]: { enabled: false } } },
              },
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("requires a single working hub and limits unread routes to the models they serve", () => {
  const checkedAt = "2026-11-29T12:00:00.000Z";
  const origin = "https://quota-gateway.example.test";
  const driver = ProviderDriverKind.make("codex");
  const candidate = { instanceId: "codex", model: "gpt-6.2-sol", when: "surplus" } as const;
  const provider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", endpoint: origin },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
  } satisfies ServerProvider;
  const hub = {
    id: UsageLimitSourceId.make("fixture-hub"),
    kind: "cliproxy",
    label: "Fixture",
    origin,
    endpoint: origin,
    checkedAt,
    accounts: [
      {
        id: "private-account.json",
        email: "subscriber@example.test",
        driver,
        models: [candidate.model],
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "secondary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 30,
              windowDurationMins: 10_080,
              resetsAt: "2026-12-02T12:00:00.000Z",
            },
          ],
        },
      },
    ],
  } satisfies UsageLimitSourceSnapshot;
  return Effect.gen(function* () {
    const alias = { ...hub, id: UsageLimitSourceId.make("fixture-alias") };
    const current = yield* Ref.make<readonly UsageLimitSourceSnapshot[]>([hub, alias]);
    yield* Effect.gen(function* () {
      const quota = yield* WorkflowQuota.WorkflowQuota;
      const read = quota.read({ refresh: false });
      const now = Date.parse(checkedAt);
      const select = (snapshot: QuotaSnapshot) => selectQuotaCandidate([candidate], snapshot, now);
      const [ambiguous] = yield* read;
      assert.equal(ambiguous?.status, "unknown");
      yield* Ref.set(current, [hub]);
      const [initial] = yield* read;
      assert.isDefined(initial?.pool);
      assert.isFalse(initial.pool.incomplete);
      assert.deepStrictEqual(
        initial.pool.readings.map(({ count }) => count),
        [1],
      );
      for (const [unreadModels, expected] of [
        [["devin/claude-opus"], "selected"],
        [[candidate.model], "unavailable"],
        [null, "unavailable"],
        [undefined, "unavailable"],
      ] as const) {
        yield* Ref.set(current, [
          {
            ...hub,
            unreadProviders: ["devin"],
            ...(unreadModels === undefined ? {} : { unreadModels }),
          },
        ]);
        const snapshot = yield* read;
        const encoded = yield* encodeQuotaSnapshot(snapshot);
        assert.notInclude(encoded, "private-account.json");
        assert.notInclude(encoded, "subscriber@example.test");
        assert.equal(select(yield* decodeQuotaSnapshot(encoded)).outcome, expected);
      }
      yield* Ref.set(current, [hub]);
      yield* read;
      for (const error of ["Hub unreachable", "Hub timed out"]) {
        yield* Ref.set(current, [{ ...hub, checkedAt: "2026-11-29T12:01:00.000Z", error }]);
        const failed = yield* read;
        const [snapshot] = failed;
        assert.isNull(snapshot?.checkedAt);
        assert.isUndefined(snapshot?.pool);
        assert.equal(select(failed).outcome, "unavailable");
      }
      yield* Ref.set(current, [hub]);
      assert.deepStrictEqual(yield* read, [initial]);
    }).pipe(
      Effect.provide(
        WorkflowQuota.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([provider]),
              }),
              Layer.mock(UsageLimitSources.UsageLimitSources)({
                current: Ref.get(current),
              }),
              Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              ServerSettings.layerTest({}),
            ),
          ),
        ),
      ),
    );
  });
});

it.effect(
  "keeps Antigravity estimates out of workflow quota and scopes official buckets by model",
  () => {
    const instanceId = ProviderInstanceId.make("antigravity");
    const checkedAt = "2026-11-29T12:00:00.000Z";
    const resetsAt = "2026-11-29T14:00:00.000Z";
    const now = Date.parse(checkedAt);
    const local = {
      instanceId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      quotaMode: "local_estimate",
      usageEstimate: {
        scope: "environment_local",
        state: "exhausted",
        usedPercent: 100,
        confidence: "low",
        localTokens: 3_000,
        localCalls: 9,
        calibrationCycles: 3,
        modelFamily: "gemini",
        reset: { kind: "estimated", estimatedResetAt: resetsAt },
        updatedAt: checkedAt,
      },
    } as const satisfies ServerProvider;
    return Effect.gen(function* () {
      const providers = yield* Ref.make<readonly ServerProvider[]>([local]);
      yield* Effect.gen(function* () {
        const quota = yield* WorkflowQuota.WorkflowQuota;
        const gemini = [{ instanceId, model: "gemini-pro" }];
        const claude = [{ instanceId, model: "claude-opus" }];
        const localSnapshot = yield* quota.read({ refresh: true });
        assert.deepStrictEqual(localSnapshot, [
          { instanceId, driver: local.driver, status: "unknown", checkedAt: null, windows: [] },
        ]);
        assert.equal(selectQuotaCandidate(gemini, localSnapshot, now).outcome, "selected");
        yield* Ref.set(providers, [
          {
            ...local,
            quotaMode: "provider_reported",
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "gemini-5h",
                  kind: "session",
                  label: "Gemini · 5-hour",
                  usedPercent: 100,
                  resetsAt,
                },
              ],
            },
          },
        ]);
        const official = yield* quota.read({ refresh: true });
        assert.equal(selectQuotaCandidate(gemini, official, now).outcome, "unavailable");
        assert.equal(selectQuotaCandidate(claude, official, now).outcome, "selected");
      }).pipe(
        Effect.provide(
          WorkflowQuota.layer.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: Ref.get(providers),
                  refreshUsageLimits: () => Effect.void,
                }),
                Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
                Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
                Layer.mock(ProjectService.ProjectService)({}),
                ServerSettings.layerTest({}),
              ),
            ),
          ),
        ),
      );
    });
  },
);

it.effect("cancels a v3 personal-development run and releases its lease after a cold upgrade", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return;
    const { boot, agents } = yield* harness();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-v3-lease-" }),
    );
    const example = path.resolve(
      import.meta.dirname,
      "../../examples/workflows/personal-development.ts",
    );
    const legacy = (yield* loadDefinitions(example)).filter(({ version }) => version === 3);
    const leaseKey = `personal-development/workspace/${project}`;
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const started = yield* workflows.start(
          "personal-development",
          {
            mode: "develop",
            project,
            requirement: "Update the project",
            lead: { instanceId: "lead", model: "model" },
            reviewers: [{ instanceId: "reviewer", model: "model" }],
            verification: "git-diff-check",
            requirePlanApproval: false,
          },
          { idempotencyKey: "v3-writer" },
        );
        yield* agents.started(started.runId, "review-1/0");
        yield* agents.end(started.runId, "review-1/0", { output: { summary: "Project reviewed" } });
        yield* agents.started(started.runId, "plan/0");
        yield* agents.end(started.runId, "plan/0", {
          output: { summary: "Plan", steps: "Edit file", acceptance: "Diff is clean" },
        });
        yield* agents.started(started.runId, "implement/0");
        yield* workflows.waitFor(started.runId, (run) => run.detail === "agent implement");
        assert.lengthOf(yield* workflows.stored(leaseKey), 1);
        return started.runId;
      }),
      legacy,
    );
    const upgraded = yield* loadDefinitions(example);
    assert.deepEqual(
      upgraded.map(({ version }) => version),
      [3, 4, 5],
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { run } = yield* workflows.get(runId);
        assert.equal(run.version, 3);
        assert.isFalse(run.retired);
        assert.lengthOf(yield* workflows.stored(leaseKey), 1);
        yield* agents.end(runId, "implement/0", { ending: "stopped" });
        yield* workflows.cancel(runId);
        const cancelled = yield* workflows.get(runId);
        assert.equal(cancelled.run.status, "cancelled");
        assert.equal(cancelled.steps.find(({ name }) => name === "onEnd")?.status, "completed");
        assert.deepEqual(yield* workflows.stored(leaseKey), []);
      }),
      upgraded,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("personal development refuses a WebCodex binding before using the local checkout", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "t3-personal-development-" });
    const project = yield* fs.realPath(fixture);
    const local = path.join(project, "local");
    const remote = path.join(project, "remote");
    agents.webCodexBindings.set(local, remote);
    for (const [cwd, content, exitCode] of [
      [local, "clean\n", 0],
      [remote, "trailing whitespace \n", 2],
    ] as const) {
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(cwd, "implementation.txt"), content);
      for (const [args, expected] of [
        [["init", "--quiet"], 0],
        [["add", "--intent-to-add", "implementation.txt"], 0],
        [["diff", "--check"], exitCode],
      ] as const) {
        assert.equal(
          Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }))),
          expected,
        );
      }
    }
    const definitions = yield* loadDefinitions(
      path.resolve(import.meta.dirname, "../../examples/workflows/personal-development.ts"),
    );
    const input = {
      project: local,
      requirement: "Fix the remote file",
      lead: { instanceId: "lead", model: "model" },
      reviewers: [{ instanceId: "reviewer", model: "model" }],
      verification: "git-diff-check",
      requirePlanApproval: false,
    };
    const pendingRuns = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "personal-development",
          { ...input, mode: "develop" },
          { idempotencyKey: "remote-development" },
        );
        const ended = yield* Effect.raceFirst(
          workflows.waitFor(runId, status("stopped", "paused", "completed")),
          agents.started(runId, "review-1/0").pipe(Effect.as(undefined)),
        );
        assert.equal(ended?.status, "stopped");
        assert.include(ended?.detail ?? "", "local verification cannot validate WebCodex changes");
        const { steps } = yield* workflows.get(runId);
        assert.deepStrictEqual(
          steps.filter(({ name }) => name !== "onEnd").map(({ name, result }) => [name, result]),
          [["check-workspace-binding", true]],
        );
        assert.deepStrictEqual(yield* workflows.stored("personal-development/workspace/"), []);

        const review = yield* workflows.start(
          "personal-development",
          { ...input, mode: "review", reviewMode: "auto" },
          { idempotencyKey: "remote-review" },
        );
        const reviewer = yield* agents.started(review.runId, "review-1/0");
        assert.equal(reviewer.launch?.runtimeMode, "auto");
        assert.equal(reviewer.launch?.interactionMode, "plan");
        assert.deepStrictEqual(reviewer.outputSchema?.required, ["summary"]);
        yield* agents.end(review.runId, "review-1/0", { output: { summary: "Whitespace issue" } });
        const planner = yield* agents.started(review.runId, "plan/0");
        assert.equal(planner.launch?.runtimeMode, "auto");
        assert.equal(planner.launch?.interactionMode, "plan");
        const plan = {
          summary: "Fix remote file",
          steps: "Edit file",
          acceptance: "Diff is clean",
        };
        yield* agents.end(review.runId, "plan/0", { output: plan });
        const reviewed = yield* workflows.waitFor(
          review.runId,
          status("completed", "paused", "stopped"),
        );
        assert.deepStrictEqual(
          [reviewed.status, reviewed.result],
          ["completed", { lead: input.lead, plan }],
        );
        const reviewSteps = (yield* workflows.get(review.runId)).steps;
        assert.deepStrictEqual(reviewSteps.map(({ name }) => name).sort(), [
          "onEnd",
          "plan",
          "review-1",
        ]);

        if ((yield* HostProcess.Platform) === "win32") return;
        agents.webCodexBindings.delete(local);
        const planDevelopment = Effect.fnUntraced(function* (requirePlanApproval: boolean) {
          const { runId } = yield* workflows.start(
            "personal-development",
            { ...input, mode: "develop", requirePlanApproval },
            { idempotencyKey: requirePlanApproval ? "before-claim" : "before-verification" },
          );
          yield* agents.started(runId, "review-1/0");
          yield* agents.end(runId, "review-1/0", { output: { summary: "Local checkout" } });
          yield* agents.started(runId, "plan/0");
          yield* agents.end(runId, "plan/0", { output: plan });
          return runId;
        });
        const awaitingApproval = yield* planDevelopment(true);
        yield* workflows.waitFor(awaitingApproval, (run) => run.detail === "approve-plan");
        const implementing = yield* planDevelopment(false);
        yield* agents.started(implementing, "implement/0");
        return { awaitingApproval, implementing };
      }),
      definitions,
    );
    if (pendingRuns === undefined) return;
    const { awaitingApproval, implementing } = pendingRuns;
    agents.webCodexBindings.set(local, remote);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.answer(awaitingApproval, "approve-plan", { choice: "proceed" });
        const ended = yield* Effect.raceFirst(
          workflows.waitFor(awaitingApproval, status("stopped", "paused", "completed")),
          agents.started(awaitingApproval, "implement/0").pipe(Effect.as(undefined)),
        );
        assert.equal(ended?.status, "stopped");
        assert.include(ended?.detail ?? "", "local verification cannot validate WebCodex changes");
        const { steps } = yield* workflows.get(awaitingApproval);
        assert.strictEqual(
          steps.find(({ name }) => name === "check-workspace-binding")?.result,
          false,
        );
        assert.strictEqual(steps.find(({ name }) => name === "claim-workspace")?.result, "remote");

        yield* agents.end(implementing, "implement/0", {
          output: { summary: "Implemented", verification: "Ready to verify" },
        });
        const afterImplementation = yield* Effect.raceFirst(
          workflows.waitFor(implementing, status("stopped", "paused", "completed")),
          agents.started(implementing, "audit-1/0").pipe(Effect.as(undefined)),
        );
        assert.equal(afterImplementation?.status, "stopped");
        assert.include(
          afterImplementation?.detail ?? "",
          "local verification cannot validate WebCodex changes",
        );
        const verification = (yield* workflows.get(implementing)).steps.find(
          ({ name }) => name === "verify-1",
        );
        assert.deepStrictEqual([verification?.status, verification?.result], ["completed", null]);
        assert.deepStrictEqual(yield* workflows.stored("personal-development/workspace/"), []);
        agents.webCodexBindings.delete(local);
        const cancelled = yield* workflows.start(
          "personal-development",
          { ...input, mode: "develop" },
          { idempotencyKey: "cancelled-writer" },
        );
        yield* agents.started(cancelled.runId, "review-1/0");
        yield* agents.end(cancelled.runId, "review-1/0", { output: { summary: "Local checkout" } });
        yield* agents.started(cancelled.runId, "plan/0");
        yield* agents.end(cancelled.runId, "plan/0", {
          output: { summary: "Plan", steps: "Edit file", acceptance: "Diff is clean" },
        });
        yield* agents.started(cancelled.runId, "implement/0");
        yield* workflows.waitFor(cancelled.runId, (run) => run.detail === "agent implement");
        yield* workflows.cancel(cancelled.runId);
        const cleanup = (yield* workflows.get(cancelled.runId)).steps.find(
          ({ name }) => name === "onEnd",
        );
        assert.equal(cleanup?.status, "failed");
        assert.include(cleanup?.detail ?? "", "may still be writing");
        assert.lengthOf(yield* workflows.stored("personal-development/workspace/"), 1);
        yield* agents.end(cancelled.runId, "implement/0", { ending: "stopped" });
        yield* TestClock.adjust("5 minutes");
        yield* workflows.sweep;
        assert.deepStrictEqual(yield* workflows.stored("personal-development/workspace/"), []);
      }),
      definitions,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("releases a deleted workspace writer once its runs and session detach settle", () =>
  Effect.gen(function* () {
    const turnId = RunId.make("writer");
    const deleted = {
      thread: { deletedAt: yield* DateTime.now },
      runs: [],
      attempts: [],
      providerTurns: [],
      providerSessions: [],
    };
    const noDetach = Effect.succeed(false);
    assert.isTrue(yield* isLocalWriterSettled(turnId, deleted, noDetach));
    assert.isTrue(yield* isLocalWriterSettled(turnId, null, noDetach));
    assert.isFalse(yield* isLocalWriterSettled(turnId, deleted, Effect.succeed(true)));
    assert.isFalse(yield* isLocalWriterSettled(turnId, null, Effect.succeed(true)));
    assert.isFalse(
      yield* isLocalWriterSettled(
        turnId,
        {
          ...deleted,
          runs: [{ id: turnId, status: "running" }],
        },
        noDetach,
      ),
    );
    assert.isFalse(
      yield* isLocalWriterSettled(
        turnId,
        {
          ...deleted,
          providerSessions: [{ status: "ready" }],
        },
        noDetach,
      ),
    );
    assert.isFalse(
      yield* isLocalWriterSettled(
        turnId,
        {
          ...deleted,
          thread: { deletedAt: null },
        },
        noDetach,
      ),
    );
  }),
);

it.effect("reads only run-scoped records when collecting a completed workflow agent reply", () =>
  Effect.gen(function* () {
    const seen: Array<{ fields: ReadonlyArray<string>; filter: unknown }> = [];
    for (const activeAttemptId of [null, "attempt-1"] as const) {
      const run = {
        id: RunId.make("run-completed"),
        status: "completed",
        activeAttemptId,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
        },
      } as Parameters<typeof readCompletedTurn>[2];
      const read = yield* readCompletedTurn(
        (_threadId, fields, filter) => {
          seen.push({ fields, filter });
          return Effect.succeed({ messages: [], turnItems: [], providerTurns: [] });
        },
        ThreadId.make("thread-reply"),
        run,
      );
      assert.equal(read.ending, "completed");
    }
    assert.deepStrictEqual(seen, [
      {
        fields: ["messages", "turnItems", "providerTurns"],
        filter: {
          messageRoles: ["assistant"],
          messageRunIds: ["run-completed"],
          turnItemRunId: "run-completed",
          turnItemTypes: ["assistant_message", "error", "system_notice", "run_interrupt_result"],
          providerTurnAttemptIds: [],
        },
      },
      {
        fields: ["messages", "turnItems", "providerTurns"],
        filter: {
          messageRoles: ["assistant"],
          messageRunIds: ["run-completed"],
          turnItemRunId: "run-completed",
          turnItemTypes: ["assistant_message", "error", "system_notice", "run_interrupt_result"],
          providerTurnAttemptIds: ["attempt-1"],
        },
      },
    ]);
  }),
);

it.effect("personal development hands off quota-limited work and rechecks after a revision", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-personal-development-" });
    const project = yield* fs.realPath(directory);
    const definitions = yield* loadDefinitions(
      path.resolve(import.meta.dirname, "../../examples/workflows/personal-development.ts"),
    );
    assert.deepStrictEqual(
      definitions.map(({ version }) => version),
      [3, 4, 5],
    );
    const changed = path.join(project, "implementation.txt");
    yield* fs.writeFileString(changed, "");
    for (const args of [
      ["init", "--quiet"],
      ["add", "--intent-to-add", "implementation.txt"],
    ]) {
      assert.equal(
        Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd: project }))),
        0,
      );
    }
    const model = (instanceId: string) => ({ instanceId, model: "model" });
    const plan = { summary: "Plan", steps: "Modify the file", acceptance: "File contains done" };
    const input = {
      project,
      mode: "develop",
      requirement: "Finish the implementation",
      lead: model("primary"),
      leadFallback: model("backup"),
      reviewers: [model("reviewer"), model("auditor")],
      implementer: model("primary"),
      implementerFallback: model("backup"),
      auditor: model("auditor"),
      verification: "git-diff-check",
    };
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const invalidRecipe = yield* Effect.flip(
          workflows.start(
            "personal-development",
            { ...input, verification: "unknown" },
            {
              idempotencyKey: "unknown-recipe",
            },
          ),
        );
        assert.equal(invalidRecipe._tag, "WorkflowInputError");
        for (const verification of ["workflow-tests", "server-typecheck"]) {
          const guarded = yield* workflows.start(
            "personal-development",
            { ...input, verification, implementationMode: "auto-accept-edits" },
            { idempotencyKey: verification },
          );
          const stopped = yield* workflows.waitFor(guarded.runId, status("stopped", "paused"));
          assert.equal(stopped.status, "stopped");
          assert.include(stopped.detail ?? "", "requires Full access");
        }
        const invalidLead = yield* workflows.start(
          "personal-development",
          { ...input, leadFallback: model("reviewer") },
          { idempotencyKey: "reviewer-lead-fallback" },
        );
        const rejected = yield* workflows.waitFor(invalidLead.runId, status("stopped", "paused"));
        assert.equal(rejected.status, "stopped");
        assert.include(rejected.detail ?? "", "distinct from the lead and all reviewers");
        const { runId } = yield* workflows.start("personal-development", input, {
          idempotencyKey: "development",
        });
        if ((yield* HostProcess.Platform) === "win32") {
          const unsupported = yield* workflows.waitFor(runId, status("stopped", "paused"));
          assert.equal(unsupported.status, "stopped");
          assert.include(unsupported.detail ?? "", "requires a server with POSIX process groups");
          return;
        }
        const questionBody = (name: string) =>
          Effect.map(workflows.questions, (questions) => {
            const question = questions.find((item) => item.runId === runId && item.name === name);
            return decodeApproval(question?.request).data.body;
          });
        const verificationOf = Effect.fnUntraced(function* (pass: number) {
          const { steps } = yield* workflows.get(runId);
          const verification = decodeVerification(
            steps.find((step) => step.name === `verify-${pass}`)?.result,
          );
          const logDirectory = path.dirname(verification.logPath);
          assert.match(path.relative(project, verification.logPath), /^\.\.[\\/]/);
          assert.match(path.basename(logDirectory), /^t3-personal-development-/);
          yield* Effect.addFinalizer(() =>
            fs.remove(logDirectory, { recursive: true }).pipe(Effect.ignore),
          );
          return verification;
        });
        yield* agents.started(runId, "review-1/0");
        yield* agents.started(runId, "review-2/0");
        yield* agents.end(runId, "review-2/0", { reply: '{"summary":"Test the final content"}' });
        yield* agents.end(runId, "review-1/0", { output: { summary: "Preserve existing work" } });
        assert.deepStrictEqual((yield* agents.started(runId, "plan/0")).model, model("primary"));
        yield* agents.end(runId, "plan/0", {
          ending: "failed",
          detail: "usage limit",
          usageLimitResetAt: null,
        });
        const fallback = yield* agents.started(runId, "plan-fallback/0");
        assert.deepStrictEqual(fallback.model, model("backup"));
        assert.equal(fallback.launch?.interactionMode, "plan");
        assert.isTrue(fallback.launch?.allowPlanFallback);
        assert.include(fallback.prompt, "Preserve existing work");
        assert.include(fallback.prompt, "Test the final content");
        yield* agents.end(runId, "plan-fallback/0", { output: plan });

        yield* workflows.waitFor(runId, (run) => run.detail === "approve-plan");
        const body = yield* questionBody("approve-plan");
        for (const section of [plan.summary, plan.steps, plan.acceptance])
          assert.include(body, section);
        yield* workflows.signal(
          { runId, wait: "approve-plan" },
          { choice: "proceed" },
          { id: "plan" },
        );
        yield* agents.started(runId, "implement/0");
        yield* fs.writeFileString(changed, "partial \n");
        yield* agents.end(runId, "implement/0", {
          ending: "failed",
          detail: "usage limit",
          usageLimitResetAt: "2030-01-01T00:00:00Z",
        });
        yield* workflows.waitFor(runId, (run) => run.detail === "approve-handoff");
        const handoffBody = yield* questionBody("approve-handoff");
        for (const detail of ["primary (model)", "backup (model)", "2030-01-01T00:00:00Z"]) {
          assert.include(handoffBody, detail);
        }

        const competing = yield* workflows.start(
          "personal-development",
          { ...input, reviewers: [model("auditor")], requirePlanApproval: false },
          { idempotencyKey: "same-workspace" },
        );
        yield* agents.started(competing.runId, "review-1/0");
        yield* agents.end(competing.runId, "review-1/0", { output: { summary: "Check the file" } });
        yield* agents.started(competing.runId, "plan/0");
        yield* agents.end(competing.runId, "plan/0", { output: plan });
        const blocked = yield* workflows.waitFor(competing.runId, status("stopped", "paused"));
        assert.equal(blocked.status, "stopped");
        assert.include(blocked.detail ?? "", "Another development run owns this workspace");

        yield* workflows.signal(
          { runId, wait: "approve-handoff" },
          { choice: "continue" },
          { id: "handoff" },
        );
        const writer = yield* agents.started(runId, "implement-fallback/0");
        assert.deepStrictEqual([writer.model, writer.project], [model("backup"), project]);
        assert.include(writer.prompt, "existing changes from the earlier attempt");
        yield* agents.end(runId, "implement-fallback/0", {
          output: { summary: "Continued", verification: "Test pending" },
        });

        const audit = yield* agents.started(runId, "audit-1/0");
        assert.deepStrictEqual(audit.model, model("auditor"));
        assert.equal(audit.launch?.interactionMode, "plan");
        assert.deepStrictEqual(audit.outputSchema?.required, ["verdict", "findings"]);
        assert.include(audit.prompt, '"passed":false');
        const failedCheck = yield* verificationOf(1);
        assert.include(audit.prompt, `"dirtyFingerprint":"${failedCheck.dirtyFingerprint}"`);
        assert.isFalse(failedCheck.passed);
        assert.isAbove(failedCheck.exitCode ?? 0, 0);
        assert.include(failedCheck.summary, "trailing whitespace");
        assert.include(yield* fs.readFileString(failedCheck.logPath), "trailing whitespace");
        yield* agents.end(runId, "audit-1/0", {
          output: { verdict: "approve", findings: "Looks sound" },
        });
        const revision = yield* agents.started(runId, "revise/0");
        const { steps } = yield* workflows.get(runId);
        const primaryThread = steps.find((step) => step.name === "implement")?.threadId;
        const backupThread = steps.find((step) => step.name === "implement-fallback")?.threadId;
        assert.isString(primaryThread);
        assert.isString(backupThread);
        assert.notEqual(backupThread, primaryThread);
        assert.equal(revision.thread, backupThread);
        yield* fs.writeFileString(changed, "done\n");
        yield* agents.end(runId, "revise/0", {
          output: { summary: "Fixed", verification: "Tests pass" },
        });
        const secondAudit = yield* agents.started(runId, "audit-2/0");
        assert.include(secondAudit.prompt, '"passed":true');
        const passedCheck = yield* verificationOf(2);
        assert.deepStrictEqual(passedCheck, {
          recipe: "git-diff-check",
          headCommit: null,
          dirtyFingerprint: passedCheck.dirtyFingerprint,
          attempt: 2,
          passed: true,
          exitCode: 0,
          summary: "Verification passed.",
          logPath: passedCheck.logPath,
        });
        assert.match(passedCheck.dirtyFingerprint ?? "", /^[a-f0-9]{64}$/);
        assert.notEqual(passedCheck.dirtyFingerprint, failedCheck.dirtyFingerprint);
        yield* agents.end(runId, "audit-2/0", {
          output: { verdict: "approve", findings: "Verified" },
        });
        const finished = yield* workflows.waitFor(runId, status("completed", "paused", "stopped"));
        assert.deepStrictEqual(
          [finished.status, finished.result],
          [
            "completed",
            {
              lead: model("backup"),
              plan,
              implementer: model("backup"),
              auditor: model("auditor"),
              implementation: { summary: "Fixed", verification: "Tests pass" },
              verification: passedCheck,
              audit: { verdict: "approve", findings: "Verified" },
            },
          ],
        );
      }).pipe(Effect.scoped),
      definitions,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "personal development checks each role when needed and replays its recorded selection",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-personal-development-quota-",
      });
      const project = yield* fs.realPath(directory);
      assert.equal(
        Number(
          yield* spawner.exitCode(ChildProcess.make("git", ["init", "--quiet"], { cwd: project })),
        ),
        0,
      );
      const definitions = yield* loadDefinitions(
        path.resolve(import.meta.dirname, "../../examples/workflows/personal-development.ts"),
      );
      const reads: string[][] = [];
      let spent = new Set(["first-lead", "second-build"]);
      const { boot, agents } = yield* harness(
        undefined,
        WorkflowQuota.WorkflowQuota.of({
          eligible: (_project, candidates) => Effect.succeed(candidates),
          read: (options) =>
            Effect.gen(function* () {
              const ids = [...(options?.instanceIds ?? [])];
              reads.push(ids);
              const checkedAt = DateTime.formatIso(yield* DateTime.now);
              return ids.map((instanceId) => ({
                instanceId,
                driver: ProviderDriverKind.make("codex"),
                status: "known" as const,
                checkedAt,
                windows: [
                  {
                    id: "primary",
                    kind: "session" as const,
                    usedPercent: spent.has(instanceId) ? 100 : 10,
                  },
                ],
              }));
            }),
        }),
      );
      const model = (instanceId: string) => ({ instanceId, model: "model" });
      const strong = {
        ...model("second-build"),
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "personal-development",
            {
              project,
              mode: "develop",
              requirement: "Choose when work starts",
              lead: [model("reviewer"), model("first-lead"), model("second-lead")],
              leadFallback: model("backup-lead"),
              reviewers: [model("reviewer")],
              implementer: [model("first-build"), { ...strong, when: "paced" }],
              implementerFallback: model("backup-build"),
              auditor: [strong, model("backup-build"), model("first-audit"), model("second-audit")],
              verification: "git-diff-check",
            },
            { idempotencyKey: "quota-selection" },
          );
          yield* agents.started(runId, "review-1/0");
          assert.deepStrictEqual(reads, []);
          yield* agents.end(runId, "review-1/0", { output: { summary: "Check the change" } });
          assert.deepStrictEqual(
            (yield* agents.started(runId, "plan/0")).model,
            model("second-lead"),
          );
          yield* agents.end(runId, "plan/0", {
            output: { summary: "Plan", steps: "Make the change", acceptance: "Check the result" },
          });
          yield* workflows.waitFor(runId, (run) => run.detail === "approve-plan");
          assert.deepStrictEqual(reads, [["first-lead", "second-lead"]]);
          return runId;
        }),
        definitions.filter(({ version }) => version === 4),
      );

      spent = new Set(["second-lead", "first-build"]);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          assert.deepStrictEqual(agents.bindingReads, [project]);
          yield* workflows.answer(runId, "approve-plan", { choice: "proceed" });
          assert.deepStrictEqual((yield* agents.started(runId, "implement/0")).model, strong);
          assert.deepStrictEqual(reads, [
            ["first-lead", "second-lead"],
            ["first-build", "second-build"],
          ]);
          spent.add("first-audit");
          yield* agents.end(runId, "implement/0", {
            output: { summary: "Implemented", verification: "Ready to verify" },
          });
          assert.deepStrictEqual(
            (yield* agents.started(runId, "audit-1/0")).model,
            model("second-audit"),
          );
          const { steps } = yield* workflows.get(runId);
          assert.deepStrictEqual(agents.bindingReads, [project, project, project, project]);
          const verification = decodeVerification(
            steps.find(({ name }) => name === "verify-1")?.result,
          );
          yield* Effect.addFinalizer(() =>
            fs.remove(path.dirname(verification.logPath), { recursive: true }).pipe(Effect.ignore),
          );
          yield* fs.writeFileString(path.join(project, "untracked.txt"), "Changed during audit\n");
          yield* agents.end(runId, "audit-1/0", {
            output: { verdict: "approve", findings: "Verified" },
          });
          const revision = yield* agents.started(runId, "revise/0");
          assert.include(
            revision.prompt,
            "Current workspace revision could not be matched after audit",
          );
          yield* workflows.cancel(runId, "Verified stale evidence is refused");
          assert.deepStrictEqual(reads, [
            ["first-lead", "second-lead"],
            ["first-build", "second-build"],
            ["first-audit", "second-audit"],
          ]);
          assert.deepStrictEqual(
            steps
              .filter(({ name }) => name.startsWith("select-"))
              .map(({ name, result }) => [name, result]),
            [
              [
                "select-lead",
                {
                  outcome: "selected",
                  candidate: model("second-lead"),
                  reason: "Quota is available. session 90% remaining (reset time unknown).",
                },
              ],
              [
                "select-implementer",
                {
                  outcome: "selected",
                  candidate: { ...strong, when: "paced" },
                  reason: "Quota is available. session 90% remaining (reset time unknown).",
                },
              ],
              [
                "select-auditor",
                {
                  outcome: "selected",
                  candidate: model("second-audit"),
                  reason: "Quota is available. session 90% remaining (reset time unknown).",
                },
              ],
            ],
          );
        }).pipe(Effect.scoped),
        definitions.filter(({ version }) => version === 4),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a failing step pauses its run, and resuming runs that step again and nothing before it",
  () =>
    Effect.gen(function* () {
      const { counts, failures, boot, database } = yield* harness();
      yield* Ref.set(failures, 2);
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          const again = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(again.runId, runId);

          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "the dependency is down");
          assert.equal(paused.pauses, 1);
          // It says when it tries again by itself, which is after it paused.
          assert.isTrue(paused.resumesAt !== null && paused.resumesAt > paused.updatedAt);

          yield* workflows.resume(runId);
          const pausedAgain = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
          assert.equal(pausedAgain.status, "paused");
          return runId;
        }),
      );

      // The server restarts while the run is paused. Nothing retries it until it is resumed.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          assert.equal((yield* workflows.get(runId)).run.status, "paused");
          yield* workflows.resume(runId);
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "done on attempt 1");
          assert.equal(done.pauses, 0);
          const { steps } = yield* workflows.get(runId);
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.status, step.attempts]),
            [
              ["before", "completed", 1],
              ["flaky", "completed", 3],
            ],
          );
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });

      // An hour after it ended its engine journal goes, and starting its key again is still that run.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const journal = Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql<{ readonly n: number | bigint }>`
              SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}
            `,
          ).pipe(
            Effect.map((rows) => Number(rows[0]?.n ?? 0)),
            Effect.provide(database),
          );
          assert.isAbove(yield* journal, 0);
          yield* TestClock.adjust("2 hours");
          yield* workflows.sweep;
          assert.equal(yield* journal, 0);
          const again = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(again.runId, runId);
          assert.equal((yield* workflows.get(runId)).run.status, "completed");
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });

      // `step.try` hands the failure to the workflow instead of pausing, and runs once by default.
      yield* Ref.set(failures, 1);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "flaky",
            { id: "b", settle: true },
            { idempotencyKey: "b" },
          );
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "gave up: the dependency is down");
          assert.equal(done.pauses, 0);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal to a paused run is kept for the resume and does not run the failed step", () =>
  Effect.gen(function* () {
    const { counts, failures, latch, boot } = yield* harness();
    yield* Ref.set(failures, 2);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("sibling", {}, { idempotencyKey: "sib" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "sib");
        yield* Deferred.succeed(latch.bad, undefined);
        yield* workflows.waitFor(runId, status("paused"));
        assert.equal(
          yield* workflows.signal({ runId, wait: "sib" }, "x", { id: "sib-x" }),
          "delivered",
        );
        yield* workflows.resume(runId);
        const again = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
        assert.equal(again.status, "paused");
        yield* workflows.resume(runId);
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", "1 x"]);
        const bad = (yield* workflows.get(runId)).steps.find((step) => step.name === "bad");
        assert.equal(bad?.attempts, 3);
      }),
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { "bad tries": 3, bad: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait survives a restart, checks what it is signalled with, and steps run once", () =>
  Effect.gen(function* () {
    const { counts, boot } = yield* harness();
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "review",
          { change: "c1" },
          { idempotencyKey: "c1" },
        );
        const waiting = yield* workflows.waitFor(runId, atVerdict);
        assert.equal(waiting.title, "review of c1");
        // The sleep before the wait is a step a person can see.
        const slept = (yield* workflows.get(runId)).steps.find((step) => step.name === "settle");
        assert.deepStrictEqual([slept?.kind, slept?.status], ["sleep", "completed"]);
        const wrong = yield* workflows
          .signal({ runId, wait: "verdict" }, { merge: "yes" }, { id: "s0" })
          .pipe(Effect.flip);
        assert.include(wrong.message, "merge");
        return runId;
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Addressed by key: the sender knows the change, not the run.
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c1" },
            { merge: true },
            { id: "s1" },
          ),
          "delivered",
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: true");
      }),
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { "check/a": 1, "check/b": 1, after: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal its wait cannot read leaves the wait open for one it can", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("reading", {}, { idempotencyKey: "t1" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.signal({ runId, wait: "count" }, "many", { id: "t-many" });
        // Delivered straight or kept until the wait opens again: either way it is read.
        yield* workflows.signal({ runId, wait: "count" }, "5", { id: "t-5" });
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", 5]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal sent before its wait opens is delivered when it does", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c2" },
            { merge: false },
            { id: "s2" },
          ),
          "buffered",
        );
        const { runId } = yield* workflows.start(
          "review",
          { change: "c2" },
          { idempotencyKey: "c2" },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: false");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["stays live", "expires", "is delivered concurrently"] as const)(
  "a signal buffered as its wait opens %s",
  (how) =>
    Effect.gen(function* () {
      const looked = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const claiming = yield* Deferred.make<void>();
      const claim = yield* Deferred.make<void>();
      // Holds the signal between finding no wait and buffering, while the wait opens and finds no mail.
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.gen(function* () {
          const real = yield* WorkflowStore.make;
          let first = true;
          return WorkflowStore.WorkflowStore.of({
            ...real,
            waitAt: (address) =>
              Effect.tap(real.waitAt(address), () => {
                if (!("channel" in address) || address.channel !== "c9" || !first)
                  return Effect.void;
                first = false;
                return Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opened));
              }),
            mailNext: (addresses, passed) =>
              Effect.tap(real.mailNext(addresses, passed), (mail) =>
                mail === undefined && !first ? Deferred.succeed(checked, undefined) : Effect.void,
              ),
            mailDeliver: (id, runId, name, woke) =>
              Effect.andThen(
                Effect.andThen(Deferred.succeed(claiming, undefined), Deferred.await(claim)),
                real.mailDeliver(id, runId, name, woke),
              ),
          });
        }),
      );
      const { boot, clock, database } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const address = { workflow: "review", channel: "c9" };
          const send = workflows.signal(address, { merge: true }, { id: "s9", ttl: "1 millis" });
          const sent = yield* Effect.forkChild(
            send.pipe(
              Effect.match({ onFailure: (error) => error._tag, onSuccess: (outcome) => outcome }),
            ),
          );
          yield* Deferred.await(looked);
          const { runId } = yield* workflows.start(
            "review",
            { change: "c9" },
            { idempotencyKey: "c9" },
          );
          // Released once the open wait has looked for mail and found none.
          yield* Deferred.await(checked);
          yield* clock.close;
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(opened, undefined);
          yield* Deferred.await(claiming);
          if (how === "expires") yield* TestClock.adjust("1 millis");
          if (how === "is delivered concurrently") assert.equal(yield* send, "delivered");
          yield* Deferred.succeed(claim, undefined);
          assert.equal(
            yield* Fiber.join(sent),
            how === "expires" ? "WorkflowInputError" : "delivered",
          );
          if (how === "expires") {
            const sql = yield* Effect.provide(SqlClient.SqlClient, database);
            assert.lengthOf(yield* sql`SELECT 1 FROM workflow_mail WHERE signal_id = 's9'`, 1);
            assert.lengthOf(yield* sql`SELECT 1 FROM workflow_signals WHERE signal_id = 's9'`, 0);
            assert.equal(
              yield* workflows.signal(address, { merge: false }, { id: "replacement" }),
              "delivered",
            );
          }
          yield* clock.open;
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, `2 checks, merge: ${how !== "expires"}`);
        }).pipe(Effect.ensuring(clock.open)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait another signal claimed first wakes with that signal's value", () =>
  Effect.gen(function* () {
    // A second signal claims the wait just before the early mail is handed to it.
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.gen(function* () {
        const real = yield* WorkflowStore.make;
        return WorkflowStore.WorkflowStore.of({
          ...real,
          mailDeliver: (signalId, runId, name, woke) =>
            Effect.andThen(
              real.waitSignalled(runId, name, { expired: false, value: { merge: true } }),
              real.mailDeliver(signalId, runId, name, woke),
            ),
        });
      }),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c8" },
            { merge: false },
            { id: "s8" },
          ),
          "buffered",
        );
        const { runId } = yield* workflows.start(
          "review",
          { change: "c8" },
          { idempotencyKey: "c8" },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: true");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait past its timeout wakes with nothing, and a workflow may stop on its own", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "review",
          { change: "c3", timeout: "now" },
          { idempotencyKey: "c3" },
        );
        yield* workflows.waitFor(runId, atVerdict);
        yield* workflows.sweep;
        const stopped = yield* workflows.waitFor(runId, status("stopped"));
        assert.equal(stopped.detail, "nobody answered");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancelled run ends, and two steps with one name pause their run", () =>
  Effect.gen(function* () {
    // Cut off each start once its row is written, before the engine has it.
    const cutOff = new Set(["v3", "v4"]);
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.tap(real.runStarted(run), () =>
              cutOff.delete(run.idempotencyKey) ? Effect.die("the server stopped") : Effect.void,
            ),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const waiting = yield* workflows.start(
          "review",
          { change: "c4" },
          { idempotencyKey: "c4" },
        );
        yield* workflows.waitFor(waiting.runId, atVerdict);
        yield* workflows.cancel(waiting.runId, "not needed");
        const cancelled = (yield* workflows.get(waiting.runId)).run;
        assert.equal(cancelled.status, "cancelled");
        assert.equal(cancelled.detail, "not needed");
        // A cancel with no reason gives none, rather than repeating that the run was cancelled.
        const unexplained = yield* workflows.start(
          "review",
          { change: "c5" },
          { idempotencyKey: "c5" },
        );
        yield* workflows.waitFor(unexplained.runId, atVerdict);
        yield* workflows.cancel(unexplained.runId);
        assert.equal((yield* workflows.get(unexplained.runId)).run.detail, null);
        // A signal for the wait it had is kept as mail, not delivered to a run that ended.
        assert.equal(
          yield* workflows.signal(
            { runId: waiting.runId, wait: "verdict" },
            { merge: true },
            { id: "s4" },
          ),
          "buffered",
        );
        // A file written for the old `title(name, text)` is refused, not titled with the name.
        assert.throws(
          () => (title as (...args: ReadonlyArray<string>) => unknown)("name", "Release v1"),
          /takes only the text/,
        );

        const twice = yield* workflows.start("twice", {}, { idempotencyKey: "t1" });
        const paused = yield* workflows.waitFor(twice.runId, status("paused"));
        assert.include(paused.detail ?? "", 'named "same"');
        // The cleanup step's name is taken by nothing else.
        const reserved = yield* workflows.start("reserved", {}, { idempotencyKey: "r1" });
        const refusedName = yield* workflows.waitFor(reserved.runId, status("paused"));
        assert.include(refusedName.detail ?? "", "cleanup step");

        const missing = yield* workflows
          .start("nothing", {}, { idempotencyKey: "n1" })
          .pipe(Effect.flip);
        assert.equal(missing._tag, "WorkflowNotRegisteredError");
        // A version asked for by name is that version or nothing, never the latest instead.
        const unknownVersion = yield* workflows
          .start("twice", {}, { idempotencyKey: "t2", version: 2 })
          .pipe(Effect.flip);
        assert.equal(unknownVersion.message, "Version 2 of workflow twice is not registered.");
        const older = yield* workflows.start("versioned", {}, { idempotencyKey: "v1", version: 1 });
        const latest = yield* workflows.start("versioned", {}, { idempotencyKey: "v2" });
        assert.equal((yield* workflows.waitFor(older.runId, status("completed"))).result, 1);
        assert.equal((yield* workflows.waitFor(latest.runId, status("completed"))).result, 2);
        // A key is one run of the workflow, whichever version starts it again.
        assert.deepStrictEqual(
          yield* workflows.start("versioned", {}, { idempotencyKey: "v1" }),
          older,
        );
        // A same- or cross-version retry delivers the recorded start, not the new input.
        for (const [idempotencyKey, retry] of [
          ["v3", {}],
          ["v4", { version: 1 }],
        ] as const) {
          const cut = yield* Effect.exit(
            workflows.start("versioned", {}, { idempotencyKey, version: 1 }),
          );
          assert.isTrue(Exit.isFailure(cut));
          const again = yield* workflows.start("versioned", null, { idempotencyKey, ...retry });
          assert.equal((yield* workflows.waitFor(again.runId, status("completed"))).result, 1);
        }
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("concurrent starts under one key use the recorded input and subject", () =>
  Effect.gen(function* () {
    const retryReady = yield* Deferred.make<void>();
    const recorded = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.gen(function* () {
              if (run.input === "retry") {
                yield* Deferred.succeed(retryReady, undefined);
                yield* Deferred.await(recorded);
              }
              const result = yield* real.runStarted(run);
              if (run.input === "original" && (yield* Deferred.succeed(recorded, undefined))) {
                yield* Deferred.await(release);
              }
              return result;
            }),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    const definition = workflow(
      "echo",
      { version: 1, payload: Schema.String, returns: Schema.String },
      Effect.succeed,
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const start = (input: string) =>
          workflows.start("echo", input, {
            idempotencyKey: "one",
            subject: { kind: "thread", key: input, address: { threadId: input }, title: input },
          });
        const retry = yield* Effect.forkChild(start("retry"));
        // Both callers see a free key; the first row is durable before the retry dispatches.
        yield* Deferred.await(retryReady);
        const first = yield* Effect.forkChild(start("original"));
        const { runId } = yield* Fiber.join(retry);
        const subject = (yield* workflows.get(runId)).run.subject?.key;
        yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.join(first)).runId, runId);
        const run = yield* workflows.waitFor(runId, status("completed"));
        assert.deepStrictEqual([run.result, subject], ["original", "original"]);
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a restart dispatches a recorded start once, under its original workflow version", () =>
  Effect.gen(function* () {
    const written = yield* Deferred.make<string>();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.gen(function* () {
              const inserted = yield* real.runStarted(run);
              if (yield* Deferred.succeed(written, run.runId)) return yield* Effect.die("cut off");
              return inserted;
            }),
        }),
      ),
    );
    const { boot, database } = yield* harness(store);
    const calls: Array<string> = [];
    const issue = issueAt("7", "1970-01-01T00:00:00.000Z");
    const initialSubject = issueReference(issue, issue);
    const version = (v: number) =>
      workflow(
        "restart-start",
        { version: v, payload: Schema.String, returns: Schema.String },
        (input) =>
          step(
            "perform",
            { returns: Schema.String },
            Effect.sync(() => {
              const result = `${v}:${input}`;
              calls.push(result);
              return result;
            }),
          ),
      );
    const v1 = version(1);
    const v2 = version(2);
    const receipts = (id: string) =>
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`SELECT 1 FROM cluster_messages WHERE entity_id = ${id} AND tag = 'run'`,
      ).pipe(Effect.provide(database));

    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const exit = yield* Effect.exit(
          workflows.start("restart-start", "saved", {
            idempotencyKey: "one",
            subject: initialSubject,
          }),
        );
        assert.isTrue(Exit.isFailure(exit));
        const id = yield* Deferred.await(written);
        assert.equal((yield* workflows.get(id)).run.status, "running");
        assert.lengthOf(yield* receipts(id), 0);
        return id;
      }),
      [v1],
    );

    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const { run } = yield* workflows.get(runId);
        assert.isTrue(run.retired);
        assert.equal(run.subject?.key, initialSubject.key);
        assert.lengthOf(yield* receipts(runId), 0);
      }),
      [v2],
    );

    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        assert.lengthOf(yield* receipts(runId), 1);
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "1:saved");
        // The subject in the run list still opens beside the run after its display write was lost.
        assert.deepStrictEqual((yield* workflows.get(runId)).references, [
          { ...initialSubject, url: issue.url, origin: "trigger", steps: [], state: null },
        ]);
        yield* workflows.sweep;
      }),
      [v1, v2],
    );
    assert.deepStrictEqual(calls, ["1:saved"]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a restart leaves an executing request with no reply to the cluster runner", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    const entered = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const definition = workflow("journaled", { version: 1, payload: Schema.Null }, () =>
      Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(finish)),
    );
    const id = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("journaled", null, { idempotencyKey: "existing" });
        yield* Deferred.await(entered);
        const pending = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql`SELECT 1 FROM cluster_messages WHERE entity_id = ${runId} AND tag = 'run' AND last_reply_id IS NULL`,
        ).pipe(Effect.provide(database));
        assert.lengthOf(pending, 1);
        return runId;
      }),
      [definition],
    );

    const spans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        yield* Deferred.succeed(finish, undefined);
        yield* workflows.waitFor(id, status("completed"));
      }),
      [definition],
    ).pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
    assert.include(spans, "Workflows.sweep");
    assert.notInclude(spans, "journaled@1.execute");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a restart cancels a recorded child of a cancelled run without dispatching it", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot, database } = yield* harness(exposed.layer);
    const definition = workflow(
      "orphan-start",
      { version: 1, payload: Schema.Null },
      () => Effect.void,
    );
    const engine = engineWorkflow(definition);
    const id = (idempotencyKey: string) => engine.executionId({ idempotencyKey, input: null });
    const parentId = yield* id("parent").pipe(Effect.provide(NodeCrypto.layer));
    const childId = yield* id("child").pipe(Effect.provide(NodeCrypto.layer));
    yield* boot(
      Effect.gen(function* () {
        const store = yield* exposed.store;
        const fields = {
          workflow: definition.name,
          version: definition.version,
          engineTag: engine._tag,
          input: null,
        };
        yield* store.runStarted({ ...fields, runId: parentId, idempotencyKey: "parent" });
        yield* store.runStarted({
          ...fields,
          runId: childId,
          idempotencyKey: "child",
          parent: { runId: parentId, wait: "child" },
        });
        // The old server ended the parent, then stopped before its cancel reached the child.
        yield* store.runEnded(parentId, "cancelled", null, null);
      }),
      [],
    );

    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        assert.equal((yield* workflows.get(childId)).run.status, "cancelled");
        const sent = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`SELECT 1 FROM cluster_messages WHERE entity_id = ${childId} AND tag = 'run'`,
        ).pipe(Effect.provide(database));
        assert.lengthOf(sent, 0);
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an agent returns checked data, a person answers, and a later step continues the thread",
  () =>
    Effect.gen(function* () {
      let kept: WorkflowStore.WorkflowStore["Service"] | undefined;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.tap(WorkflowStore.make, (real) => Effect.sync(() => void (kept = real))),
      );
      const { boot, agents } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1", issue: "https://github.com/me/app/issues/9" },
            { idempotencyKey: "f1" },
          );

          const write = yield* agents.started(runId, "write/0");
          assert.equal(write.project, "p1");
          assert.equal(write.thread, undefined);
          assert.deepStrictEqual(
            [write.outputSchema?.required, write.outputSchema?.additionalProperties],
            [["branch"], false],
          );
          // The number's own check reaches the agent, without the text JSON spells Infinity in.
          assert.deepStrictEqual(
            (write.outputSchema?.properties as Record<string, unknown> | undefined)?.commits,
            { anyOf: [{ type: "number", exclusiveMinimum: 0 }, { type: "null" }] },
          );
          // It ended its turn without a result: the same thread is asked for it, not for the work.
          yield* agents.end(runId, "write/0", { reply: "done" });
          const correction = yield* agents.started(runId, "write/0/correct/0");
          assert.equal(correction.thread, "thread-1");
          assert.include(correction.prompt, "without an accepted result");
          // What it then submitted does not fit, and it is told so, not that nothing came.
          yield* agents.end(runId, "write/0/correct/0", { output: { branch: 1 } });
          const misfit = yield* agents.started(runId, "write/0/correct/1");
          assert.include(misfit.prompt, "The result you submitted does not fit: Expected string");
          yield* agents.end(runId, "write/0/correct/1", {
            output: { branch: "fix/1" },
            reply: "Pushed fix/1.",
          });

          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          // A person reads what the agent said beside the data it returned.
          const detail = yield* workflows.get(runId);
          const written = detail.steps.find((step) => step.name === "write");
          assert.deepStrictEqual(
            [written?.result, written?.said],
            [{ branch: "fix/1" }, "Pushed fix/1."],
          );
          // Asked three times on its issue's thread, the step touched the issue once.
          assert.deepStrictEqual(
            detail.references.map(({ key, steps, origin }) => ({ key, steps, origin })),
            [{ key: "https://github.com/me/app/issues/9", steps: ["write"], origin: "step" }],
          );
          const [question] = yield* workflows.questions;
          // The agent whose work raised the question is one click from it.
          assert.deepStrictEqual(question?.thread, { threadId: "thread-1", environmentId: null });
          assert.deepStrictEqual(question?.request, {
            title: "Merge fix/1?",
            choices: ["Merge", "Leave"],
            data: { branch: "fix/1" },
          });
          const refused = yield* workflows
            .signal({ runId, wait: "merge" }, { choice: "Maybe" }, { id: "a0" })
            .pipe(Effect.flip);
          assert.include(refused.message, "merge waits for");
          // Clicked twice: one answer, and nothing kept to answer it again.
          const before = yield* DateTime.now;
          const laptop = { label: "Laptop", sessionId: "session-laptop" };
          yield* Effect.all(
            [
              workflows.answer(runId, "merge", { choice: "Merge" }, laptop),
              workflows.answer(runId, "merge", { choice: "Merge" }, laptop),
            ],
            { concurrency: "unbounded" },
          );
          const after = yield* DateTime.now;
          yield* workflows.answer(runId, "merge", { choice: "Leave" });
          assert.isUndefined(yield* kept!.mailNext([{ runId, wait: "merge" }]));

          const land = yield* agents.started(runId, "land/0");
          assert.equal(land.thread, "thread-1");
          assert.equal(land.outputSchema, undefined);
          yield* agents.end(runId, "land/0", { reply: "merged as abc123" });
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "fix/1: merged as abc123");
          assert.deepStrictEqual(yield* workflows.questions, []);
          // Each step keeps what it produced, for a person reading the run afterwards.
          const { steps } = yield* workflows.get(runId);
          const { answeredAt, ...answer } = mergeAnswer(steps);
          // The clock runs beside the test, so the stamp is some instant of the answer's call.
          assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.name === "merge" ? answer : step.result]),
            [
              ["write", { branch: "fix/1" }],
              [
                "merge",
                {
                  choice: "Merge",
                  answeredBy: "Laptop",
                  // Another Laptop is told from this one by its session, not its name.
                  answeredBySession: "session-laptop",
                },
              ],
              ["land", "merged as abc123"],
            ],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an agent whose turn dies is tried on a new thread, then its run pauses until resumed",
  () =>
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot, agents } = yield* harness(exposed.layer);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: "f2" },
          );
          yield* agents.started(runId, "write/0");
          // Its turn is stopped before the next one starts; a stop that fails pauses the run.
          agents.refuseStops(3);
          yield* agents.end(runId, "write/0", { ending: "failed", detail: "failed" });
          const refused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(refused.detail ?? "", "the link is down");
          // A stop that did not get through is tried again by itself.
          assert.isNotNull(refused.resumesAt);
          assert.equal(agents.interrupted.length, 0);
          yield* agents.started(runId, "write/1");
          assert.equal(agents.interrupted.length, 1);
          yield* agents.end(runId, "write/1", { ending: "failed", detail: "provider error" });

          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "provider error");
          // An agent that gave up starts its whole job again on resume: a person decides that.
          assert.isNull(paused.resumesAt);
          // A resume cut off before it reached the engine is put back by the sweep, still held.
          yield* (yield* exposed.store).runUnpaused(runId);
          const putBack = yield* workflows.waitFor(runId, status("paused"));
          assert.deepStrictEqual([putBack.status, putBack.resumesAt], ["paused", null]);
          yield* workflows.resume(runId);
          yield* agents.started(runId, "write/2");
          yield* agents.end(runId, "write/2", { output: { branch: "fix/2" } });
          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          yield* workflows.signal({ runId, wait: "merge" }, { choice: "Leave" }, { id: "a2" });
          const stopped = yield* workflows.waitFor(runId, status("stopped"));
          assert.equal(stopped.detail, "left");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a step that dies, or whose result cannot be stored, pauses its run like any failure",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const dies = yield* workflows.start("broken", { how: "dies" }, { idempotencyKey: "b1" });
          const died = yield* workflows.waitFor(dies.runId, status("paused"));
          assert.include(died.detail ?? "", "null dereference");
          const unstorable = yield* workflows.start(
            "broken",
            { how: "unstorable" },
            { idempotencyKey: "b2" },
          );
          const refused = yield* workflows.waitFor(unstorable.runId, status("paused"));
          assert.include(refused.detail ?? "", "unstorable");
          assert.equal((yield* workflows.get(unstorable.runId)).steps[0]?.status, "failed");
          // Never marked done on the way, so each try counts as one more pause.
          yield* workflows.waitFor(unstorable.runId, (run) => run.pauses >= 2);

          const loose = yield* workflows.start(
            "broken",
            { how: "undefined" },
            { idempotencyKey: "b3" },
          );
          const done = yield* workflows.waitFor(loose.runId, status("completed", "paused"));
          assert.deepStrictEqual(
            [done.status, done.result],
            ["completed", { r: { outcome: "done" }, list: [null] }],
          );
          const nested = yield* workflows.start(
            "broken",
            { how: "nested" },
            { idempotencyKey: "b4" },
          );
          const where = yield* workflows.waitFor(nested.runId, status("paused"));
          assert.include(where.detail ?? "", "the result.deep[0].id is undefined");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "signals: one per wait, a retried id is not a second one, and early mail a wait cannot read is kept",
  () =>
    Effect.gen(function* () {
      let kept: WorkflowStore.WorkflowStore["Service"] | undefined;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.tap(WorkflowStore.make, (real) => Effect.sync(() => void (kept = real))),
      );
      const { boot } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const key = { workflow: "review", channel: "k1" };
          // Two signals before any run waits: the first is not what the wait expects.
          yield* workflows.signal(key, { merge: "x" }, { id: "bad" });
          yield* workflows.signal(key, { merge: true }, { id: "good" });
          const first = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1a" },
          );
          const done = yield* workflows.waitFor(first.runId, status("completed"));
          assert.equal(done.result, "2 checks, merge: true");
          // Left for whichever wait on the channel reads it, another version's perhaps.
          assert.equal((yield* kept!.mailNext([key]))?.signalId, "bad");
          // The sender retries the signal that was already delivered from the mail.
          assert.equal(yield* workflows.signal(key, { merge: true }, { id: "good" }), "delivered");

          const second = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1b" },
          );
          const third = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1c" },
          );
          yield* workflows.waitFor(second.runId, atVerdict);
          yield* workflows.waitFor(third.runId, atVerdict);
          // Nothing was left over for them, and each new signal wakes one run.
          assert.equal(yield* workflows.signal(key, { merge: false }, { id: "s1" }), "delivered");
          assert.equal(yield* workflows.signal(key, { merge: true }, { id: "s2" }), "delivered");
          const results = [
            (yield* workflows.waitFor(second.runId, status("completed"))).result,
            (yield* workflows.waitFor(third.runId, status("completed"))).result,
          ];
          // Each new signal woke one of the two runs, whichever opened its wait first.
          assert.sameMembers(
            results.map((result) => String(result).split(", ")[1]),
            ["merge: false", "merge: true"],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("signals that race for the waits on one channel each wake one of them", () =>
  Effect.gen(function* () {
    // All three senders look before any claims, and the two that lose look again together.
    const barriers = [
      { at: 3, all: Deferred.makeUnsafe<void>() },
      { at: 5, all: Deferred.makeUnsafe<void>() },
    ];
    let looked = 0;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          waitAt: (address) =>
            Effect.tap(real.waitAt(address), () => {
              if (!("channel" in address) || address.channel !== "k3") return Effect.void;
              const at = ++looked;
              const barrier = barriers.find((candidate) => at <= candidate.at);
              if (barrier === undefined) return Effect.void;
              return at === barrier.at
                ? Deferred.succeed(barrier.all, undefined)
                : Deferred.await(barrier.all);
            }),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const runs = yield* Effect.forEach(["k3a", "k3b", "k3c"], (key) =>
          workflows.start("review", { change: "k3" }, { idempotencyKey: key }),
        );
        yield* Effect.forEach(runs, (run) => workflows.waitFor(run.runId, atVerdict));
        const sent = yield* Effect.forEach(
          ["r1", "r2", "r3"],
          (id) => workflows.signal({ workflow: "review", channel: "k3" }, { merge: true }, { id }),
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(sent, ["delivered", "delivered", "delivered"]);
        for (const run of runs) yield* workflows.waitFor(run.runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "onEnd runs once however the run ends, and a cancelled run's is tried until it works",
  () =>
    Effect.gen(function* () {
      const { boot, counts, failures, latch, clock } = yield* harness();
      const ended = (step: { readonly name: string }) => step.name === "onEnd";
      const heldId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const finished = yield* workflows.start(
            "owned",
            { mode: "finish" },
            { idempotencyKey: "f" },
          );
          const stopped = yield* workflows.start(
            "owned",
            { mode: "stop" },
            { idempotencyKey: "s" },
          );
          yield* workflows.waitFor(finished.runId, status("completed"));
          yield* workflows.waitFor(stopped.runId, status("stopped"));

          const held = yield* workflows.start("owned", { mode: "hold" }, { idempotencyKey: "h" });
          yield* workflows.waitFor(held.runId, status("waiting"));
          yield* Ref.set(failures, 1);
          // Time stands still from here, so no sweep tries again before the first try is read.
          yield* clock.close;
          yield* workflows.cancel(held.runId, "not needed");
          // The first try failed, which is on the run for a person to see.
          const firstTry = (yield* workflows.get(held.runId)).steps.find(ended);
          assert.deepStrictEqual(
            [firstTry?.status, firstTry?.detail],
            ["failed", "the machine would not go"],
          );
          // The next try rests a while however often the sweep looks, and needs its version.
          yield* workflows.sweep;
          const rested = (yield* workflows.get(held.runId)).steps.find(ended);
          assert.deepStrictEqual([rested?.status, rested?.attempts], ["failed", 1]);
          assert.deepInclude(yield* workflows.unfinished, { workflow: "owned", version: 1 });
          yield* clock.open;
          return held.runId;
        }),
      );
      // Days with the server down do not end the tries.
      yield* TestClock.adjust("2 days");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // The server's own sweep makes the next try.
          const { steps } = Option.getOrThrow(
            yield* workflows.watch.pipe(
              Stream.mapEffect(() => workflows.get(heldId)),
              Stream.filter((run) =>
                run.steps.some((step) => ended(step) && step.status === "completed"),
              ),
              Stream.runHead,
            ),
          );
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.status, step.attempts]),
            [
              ["take", "completed", 1],
              ["go", "failed", 1],
              ["onEnd", "completed", 2],
            ],
          );
          assert.notDeepInclude(yield* workflows.unfinished, { workflow: "owned", version: 1 });
          // Nothing is left to do, so another look changes nothing.
          yield* workflows.sweep;
          // A cleanup that works the first time is told why the run was cancelled, too.
          const second = yield* workflows.start(
            "owned",
            { mode: "hold" },
            { idempotencyKey: "h2" },
          );
          yield* workflows.waitFor(second.runId, status("waiting"));
          yield* workflows.cancel(second.runId, "changed my mind");
          const all = yield* Ref.get(counts);
          assert.deepStrictEqual(
            Object.entries(all).filter(([name]) => name.startsWith("end:")),
            [
              ["end:finish:completed:", 1],
              ["end:stop:stopped:no need", 1],
              ["end:hold:cancelled:not needed", 1],
              ["end:hold:cancelled:changed my mind", 1],
            ],
          );

          // Cancelled with a step still going: the cleanup waits for that step to finish.
          const busy = yield* workflows.start("owned", { mode: "busy" }, { idempotencyKey: "b" });
          yield* Deferred.await(latch.entered);
          // The cancel itself comes back after a while, the step still going.
          yield* workflows.cancel(busy.runId, "not needed");
          yield* Deferred.succeed(latch.release, undefined);
          yield* Deferred.await(latch.cleaned);
          assert.equal((yield* Ref.get(counts))["end:busy:after work"], 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an invoked run reports how it ended, and cancelling the parent cancels it", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The kid of a parent that waits on it, once the kid itself waits.
        const heldKid = Effect.gen(function* () {
          const kid = (yield* workflows.list({})).find(
            (run) =>
              run.workflow === "kid" && (run.status === "running" || run.status === "waiting"),
          );
          return yield* workflows.waitFor(kid!.runId, status("waiting"));
        });
        const finished = yield* workflows.start(
          "parent",
          { mode: "finish" },
          { idempotencyKey: "f" },
        );
        const stopped = yield* workflows.start("parent", { mode: "stop" }, { idempotencyKey: "s" });
        assert.equal(
          (yield* workflows.waitFor(finished.runId, status("completed"))).result,
          "grown",
        );
        assert.equal(
          (yield* workflows.waitFor(stopped.runId, status("completed"))).result,
          "stopped: nothing to do",
        );

        const held = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.detail === "kid");
        const child = yield* heldKid;
        yield* workflows.cancel(held.runId, "not needed");
        assert.equal((yield* workflows.get(child.runId)).run.status, "cancelled");
        assert.deepStrictEqual(
          (yield* workflows.get(held.runId)).children.map((run) => run.runId),
          [child.runId],
        );

        // A kid cancelled by itself is an outcome its parent hears, not a failure.
        const second = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h2" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "kid");
        const lone = yield* heldKid;
        yield* workflows.cancel(lone.runId, "changed my mind");
        assert.equal(
          (yield* workflows.waitFor(second.runId, status("completed"))).result,
          "cancelled: changed my mind",
        );

        const spawner = yield* workflows.start("spawner", {}, { idempotencyKey: "sp" });
        const spawned = (yield* workflows.waitFor(spawner.runId, status("completed")))
          .result as ReadonlyArray<string>;
        assert.equal(spawned.length, 2);
        for (const runId of spawned) {
          assert.equal((yield* workflows.waitFor(runId, status("completed"))).result, "grown");
        }
        // Unlike invoke, start launches independent runs.
        assert.deepStrictEqual((yield* workflows.get(spawner.runId)).children, []);

        // A name taken twice pauses the run before the kid it names is started.
        const clash = yield* workflows.start("clash", {}, { idempotencyKey: "c" });
        assert.include(
          (yield* workflows.waitFor(clash.runId, status("paused"))).detail ?? "",
          'named "kid"',
        );
        assert.deepStrictEqual(
          (yield* workflows.list()).filter((run) => run.parentRunId === clash.runId),
          [],
        );
        const byName = yield* workflows.start("clash", { byName: true }, { idempotencyKey: "n" });
        assert.include(
          (yield* workflows.waitFor(byName.runId, status("paused"))).detail ?? "",
          "invoke takes the workflow definition, not its name",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancel cut off midway still tells the run that invoked it", () =>
  Effect.gen(function* () {
    // The cancel is cut off where it stops the run's steps, as a client that went away would.
    const reached = yield* Deferred.make<void>();
    let first = true;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          stepsCancelled: (runId, except) => {
            if (!first) return real.stepsCancelled(runId, except);
            first = false;
            return Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
          },
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const parent = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h" });
        yield* workflows.waitFor(parent.runId, (run) => run.detail === "kid");
        const kid = (yield* workflows.list({})).find((run) => run.workflow === "kid");
        yield* workflows.waitFor(kid!.runId, status("waiting"));
        const cancelling = yield* Effect.forkChild(workflows.cancel(kid!.runId, "changed my mind"));
        yield* Deferred.await(reached);
        yield* Fiber.interrupt(cancelling);
        assert.equal(
          (yield* workflows.waitFor(parent.runId, status("completed"))).result,
          "cancelled: changed my mind",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("two agents run side by side, and one past its time limit is stopped", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start("pair", {}, { idempotencyKey: "p" });
        // Both have started before either has ended.
        yield* agents.started(run.runId, "left/0");
        yield* agents.started(run.runId, "right/0");
        yield* agents.end(run.runId, "left/0", { reply: "done" });
        // The right one never answers. Its minute passes, and a stop that cannot get through
        // pauses the run without giving the turn up, so the next try stops it.
        agents.refuseStops(3);
        const refused = yield* workflows.waitFor(run.runId, status("paused"));
        assert.include(refused.detail ?? "", "the link is down");
        assert.equal(agents.interrupted.length, 0);
        const paused = yield* workflows.waitFor(
          run.runId,
          (current) => current.status === "paused" && current.detail !== refused.detail,
        );
        assert.include(paused.detail ?? "", "it was not done after 1m");
        assert.equal(agents.interrupted.length, 1);
        const { steps } = yield* workflows.get(run.runId);
        assert.deepStrictEqual(steps.map((step) => [step.name, step.status]).toSorted(), [
          ["left", "completed"],
          ["right", "failed"],
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a continued thread keeps how it started", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start(
          "fix",
          { project: "p1", reshape: true },
          { idempotencyKey: "r1" },
        );
        yield* agents.started(run.runId, "write/0");
        yield* agents.end(run.runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(run.runId, (current) => current.detail === "merge");
        yield* workflows.signal(
          { runId: run.runId, wait: "merge" },
          { choice: "Merge" },
          { id: "m" },
        );
        const paused = yield* workflows.waitFor(run.runId, status("paused"));
        assert.include(paused.detail ?? "", "Drop `model`");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an agent step in a linked environment keeps its thread there", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start(
          "fix",
          { project: "/work/app", environment: "env-b" },
          { idempotencyKey: "e1" },
        );
        const write = yield* agents.started(run.runId, "write/0");
        assert.equal(write.environment, "env-b");
        yield* agents.end(run.runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(run.runId, status("waiting"));
        yield* workflows.signal(
          { runId: run.runId, wait: "merge" },
          { choice: "Merge" },
          { id: "m1" },
        );

        // The step that continues the thread names no environment: the thread carries it.
        const land = yield* agents.started(run.runId, "land/0");
        assert.equal(land.environment, "env-b");
        assert.equal(land.thread, "thread-1");
        yield* workflows.waitFor(run.runId, (current) => current.detail === "agent land");
        const { steps } = yield* workflows.get(run.runId);
        assert.deepStrictEqual(
          steps.filter((step) => step.kind === "agent").map((step) => step.environmentId),
          ["env-b", "env-b"],
        );
        yield* workflows.cancel(run.runId, "not needed");
        // Only the step's own turn: someone else's turn on that thread is left alone.
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: "thread-1", environment: "env-b", turnId: `${run.runId}/land/0` },
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancelling a run stops its agent, and a turn a person stopped is not tried again", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const cancelled = yield* workflows.start(
          "fix",
          { project: "p1" },
          { idempotencyKey: "x1" },
        );
        yield* agents.started(cancelled.runId, "write/0");
        yield* workflows.waitFor(cancelled.runId, (run) => run.detail === "agent write");
        const { steps } = yield* workflows.get(cancelled.runId);
        yield* workflows.cancel(cancelled.runId, "not needed");
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: steps[0]?.threadId ?? "no thread", turnId: `${cancelled.runId}/write/0` },
        ]);

        const stopped = yield* workflows.start("fix", { project: "p1" }, { idempotencyKey: "x2" });
        yield* agents.started(stopped.runId, "write/0");
        yield* agents.end(stopped.runId, "write/0", { ending: "stopped", detail: "interrupted" });
        const paused = yield* workflows.waitFor(stopped.runId, status("paused"));
        assert.include(paused.detail ?? "", "stopped");
        // Resuming is the person saying go on: the next round starts.
        yield* workflows.resume(stopped.runId);
        yield* agents.started(stopped.runId, "write/1");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher is sent the runs again when one changes", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        assert.deepStrictEqual([first.runs, first.questions], [[], []]);
        // What exists is listed before anything has run, with what starts it.
        assert.deepInclude(first.workflows, {
          name: "inbound",
          version: 1,
          triggers: ["webhook push"],
        });
        const { runId } = yield* workflows.start(
          "review",
          { change: "c9", timeout: "1 hour" },
          { idempotencyKey: "c9" },
        );
        const seen = yield* Workflows.wholeLists(workflows.watch).pipe(
          Stream.filter((snapshot) => snapshot.runs.some((run) => run.status === "waiting")),
          Stream.runHead,
        );
        assert.deepStrictEqual(
          Option.getOrThrow(seen).runs.map((run) => run.runId),
          [runId],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a schedule starts one run when it is due, and one for all the times a restart missed",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      const nightly = (workflows: Workflows.Workflows["Service"]) =>
        Effect.map(workflows.list(), (runs) => runs.filter((run) => run.workflow === "nightly"));
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // The first look only notes when it is next due.
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* nightly(workflows), []);
          // A start that fails is tried again, not passed over for the next time it is due.
          ticks.refused = true;
          yield* TestClock.adjust("61 minutes");
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* nightly(workflows), []);
          ticks.refused = false;
          yield* workflows.sweep;
          yield* workflows.sweep;
          const [run] = yield* nightly(workflows);
          assert.equal((yield* nightly(workflows)).length, 1);
          const done = yield* workflows.waitFor(run!.runId, status("completed"));
          assert.match(String(done.result), /^1970-01-01T01:/);
        }),
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          yield* workflows.sweep;
          assert.equal((yield* nightly(workflows)).length, 2);
        }),
      );
      // Taken out of the file and put back long after it was due: due one interval from then.
      const others = triggered.filter((definition) => definition.name !== "nightly");
      yield* boot(
        Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep),
        others,
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          yield* workflows.sweep;
          assert.equal((yield* nightly(workflows)).length, 2);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue opened after the workflow loaded starts one run, which can comment on it", () =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.andThen(
              Effect.sync(() => starts.push(run.idempotencyKey)),
              real.runStarted(run),
            ),
        }),
      ),
    );
    const { boot, forge } = yield* harness(store);
    const triaged = (workflows: Workflows.Workflows["Service"]) =>
      Effect.map(workflows.list(), (runs) => runs.filter((run) => run.workflow === "triage"));
    forge.open.push(issueAt("1", "1969-12-31T23:00:00.000Z"));
    // Before the mark too, written the way some hosts write a time.
    forge.open.push(issueAt("3", "1970-01-01T00:30:00+01:00"));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The first look only notes the time: what was there already starts nothing.
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        // One the workflow turns down comes first, and does not hold back the one after it.
        forge.open.push({ ...issueAt("bad", "1970-01-01T00:00:30.000Z"), title: 5 } as never);
        forge.open.push(issueAt("2", "1970-01-01T00:01:00.000Z"));
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const [run, ...others] = yield* triaged(workflows);
        assert.deepStrictEqual(others, []);
        const done = yield* workflows.waitFor(run!.runId, status("completed"));
        assert.equal(done.result, "#2");
        assert.deepStrictEqual(forge.comments, ["2: Looking at Issue 2."]);
        // The issue that started the run is the one its step commented on.
        assert.deepStrictEqual(
          (yield* workflows.get(run!.runId)).references.map(
            ({ kind, title, state, steps, origin }) => ({ kind, title, state, steps, origin }),
          ),
          [{ kind: "issue", title: "Issue 2", state: "open", steps: ["thank"], origin: "trigger" }],
        );
        // A later look still lists it, and leaves the run it has alone.
        const before = starts.length;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        assert.deepStrictEqual(starts.slice(before), []);
        assert.deepStrictEqual(forge.asked.at(-1), {
          project: PROJECT,
          state: "all",
          sort: "created",
          limit: 100,
          labels: ["bug"],
          query: undefined,
        });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait on a pull request ends when its checks have, and says how", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "land",
          { url: forge.pullRequest.url },
          { idempotencyKey: "pr-7" },
        );
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.sweep;
        assert.equal((yield* workflows.waitFor(runId, () => true)).status, "waiting");
        // Not a question for anyone: nothing waits on a person.
        assert.deepStrictEqual(yield* workflows.questions, []);
        forge.pullRequest.checks[0]!.status = "success";
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "passing");
        // Each look kept it on the wait's step, and the replay after the wake added nothing.
        assert.deepStrictEqual(
          (yield* workflows.get(runId)).references.map(({ kind, steps, state }) => ({
            kind,
            steps,
            state,
          })),
          [{ kind: "pullRequest", steps: ["checks"], state: "open" }],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("retiring one pull request watch forgets its grace without resetting a live watch", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const read = yield* Deferred.make<void>();
    const write = yield* Deferred.make<void>();
    const gated = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.WorkflowStore, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          waitSignalled: (...input) =>
            input[0] === "racing"
              ? Effect.andThen(
                  Deferred.succeed(read, undefined),
                  Effect.andThen(Deferred.await(write), real.waitSignalled(...input)),
                )
              : real.waitSignalled(...input),
        }),
      ),
    ).pipe(Layer.provide(exposed.layer));
    const { boot, clock, forge } = yield* harness(gated);
    forge.pullRequest.checks.length = 0;
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const open = (runId: string) =>
          Effect.gen(function* () {
            yield* store.runStarted({
              runId,
              workflow: "land",
              version: 1,
              engineTag: "land@1",
              idempotencyKey: runId,
              input: {},
            });
            yield* store.runPaused(runId, "held", true);
            yield* store.waitOpened({
              runId,
              name: "checks",
              workflow: "land",
              key: undefined,
              token: runId,
              requestJson: null,
              schemaJson: "{}",
              deadline: null,
              watchJson: WorkflowStore.jsonText({
                kind: "pullRequest",
                until: "checks",
                pullRequest: { project: PROJECT, url: forge.pullRequest.url },
              }),
            });
          });
        const retire = (id: string) =>
          Effect.gen(function* () {
            yield* store.runEnded(id, "skipped", "out of scope", null);
            yield* store.enginePruned(id);
            assert.equal(yield* store.pruneSkipped(0, 1), 1);
          });
        const openIds = Effect.map(store.watches, (rows) =>
          rows.map((row) => row.run_id).toSorted(),
        );

        yield* clock.close;
        yield* open("live");
        yield* open("reused");
        yield* open("racing");
        yield* workflows.sweep;

        // A skipped run loses its wait on completion, then its identity once retention prunes it.
        yield* retire("reused");
        yield* workflows.sweep;
        assert.deepStrictEqual(yield* openIds, ["live", "racing"]);

        yield* TestClock.adjust("2 minutes");
        yield* open("reused");
        const sweep = yield* Effect.forkChild(workflows.sweep);
        yield* Deferred.await(read);
        // Another worker replaces the run after our forge read, before our SQLite write.
        yield* retire("racing");
        yield* open("racing");
        yield* Deferred.succeed(write, undefined);
        yield* Fiber.join(sweep);
        // Only the continuously open wait earned the two-minute grace.
        assert.deepStrictEqual(yield* openIds, ["racing", "reused"]);
        // The racing replacement was never absent from a sweep snapshot, but is a new generation.
        yield* TestClock.adjust("1 minute");
        yield* workflows.sweep;
        assert.deepStrictEqual(yield* openIds, ["racing", "reused"]);
      }).pipe(Effect.ensuring(clock.open)),
      [],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step or sleep with an option it cannot read says which and what it takes", () =>
  Effect.gen(function* () {
    assert.throws(
      () =>
        step(
          "push",
          { returns: Schema.Void, retry: { times: 2, shedule: 1 } as never },
          Effect.void,
        ),
      'step("push")\'s retry does not take `shedule`',
    );
    const slept = yield* Effect.exit(sleep("z", "soon" as never) as unknown as Effect.Effect<void>);
    assert.include(
      String(Exit.isFailure(slept) ? Cause.squash(slept.cause) : ""),
      'sleep("z") cannot read "soon" as a duration. Write one such as "5 minutes".',
    );
  }),
);

it("hooks of different workflows never share an id", () => {
  assert.notEqual(Workflows.hookId("a.b", "c"), Workflows.hookId("a", "b.c"));
  assert.equal(Workflows.hookId("inbound", "push"), "wf-inbound.push");
});

it("every accepts bigint nanoseconds and names short ones in its error", () => {
  assert.deepStrictEqual(every(60_000_000_000n), every("1 minute"));
  assert.throws(() => every(1_000n), /^every\(1000n\) is shorter than the shortest, one minute\.$/);
});

it("a workflow refuses two daily schedules that fire at the same times", () => {
  const twice = /^workflow\("standup"\) lists the same schedule twice\. List it once\.$/;
  const refused = (...triggers: ReadonlyArray<ReturnType<typeof daily>>) =>
    assert.throws(() => checkTriggers("standup", triggers), twice);
  refused(daily("9:00"), daily("09:00"));
  refused(daily("09:00"), daily("09:00", { weekdays: [] }));
  refused(daily("09:00"), daily("09:00", { weekdays: [6, 5, 4, 3, 2, 1, 0] }));
  refused(daily("09:00", { weekdays: [3, 1, 1] }), daily("09:00", { weekdays: [1, 3] }));
  checkTriggers("standup", [daily("09:00", { weekdays: [1] }), daily("09:00")]);
});

it.effect("a daily schedule written another way after a restart keeps its next time and runs", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    const db = <A, E>(query: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
      Effect.flatMap(SqlClient.SqlClient, query).pipe(Effect.provide(database));
    const standup = (...written: Parameters<typeof daily>) =>
      [
        workflow(
          "standup",
          { version: 1, payload: Tick, triggers: [daily(...written)] },
          () => Effect.void,
        ),
      ] as never;
    const swept = Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep).pipe(
      Effect.andThen(
        db((sql) => sql<{ idempotency_key: string }>`SELECT idempotency_key FROM workflow_runs`),
      ),
      Effect.map((runs) => runs.map((run) => run.idempotency_key)),
    );
    const saved = db(
      (sql) => sql<{ trigger_id: string; next_at: string }>`SELECT * FROM workflow_triggers`,
    );
    // Saved by a server from before ids stopped following the spelling.
    assert.deepStrictEqual(yield* boot(swept, standup("09:00")), []);
    const [first] = yield* saved;
    yield* db((sql) => sql`UPDATE workflow_triggers SET trigger_id = 'standup/daily:9:00:all'`);
    // Down until a minute past the time, which is within what a daily schedule catches up on.
    yield* TestClock.setTime(Date.parse(first!.next_at) + 60_000);
    const key = `trigger:standup/daily:9:00:all:${first!.next_at}`;
    assert.deepStrictEqual(yield* boot(swept, standup("09:00")), [key]);
    const [moved, ...others] = yield* saved;
    assert.deepStrictEqual(others, []);
    assert.equal(moved!.trigger_id, "standup/daily:9:00:all");
    assert.isAbove(Date.parse(moved!.next_at), Date.parse(first!.next_at));
    // A crash between the start and moving on left the time it had started: not started again.
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${first!.next_at}`);
    assert.deepStrictEqual(yield* boot(swept, standup(" 9:00", { weekdays: [] })), [key]);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the sweep deletes skipped runs past the number the settings keep", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const [hook] = yield* workflows.hooks;
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (body: string, delivery: string) =>
          Effect.map(
            workflows.deliver({
              hookId: hookId!,
              token: token!,
              request: { method: "POST", headers: { "x-delivery": delivery }, query: "", body },
            }),
            Option.getOrThrow,
          );
        const ping = yield* deliver("ping", "d1");
        yield* workflows.waitFor(ping.runId, status("skipped"));
        const hello = yield* deliver("hello", "d2");
        yield* workflows.waitFor(hello.runId, status("completed"));
        assert.isNull((yield* store.run(ping.runId))?.input_json);

        // Deleted once its engine journal is, which waits an hour after the run ends.
        yield* workflows.sweep;
        assert.isDefined(yield* store.run(ping.runId));
        yield* TestClock.adjust("2 hours");
        yield* workflows.sweep;
        assert.isUndefined(yield* store.run(ping.runId));
        assert.isDefined(yield* store.run(hello.runId));
      }),
    ).pipe(
      Effect.provide(
        ServerSettings.ServerSettingsService.layerTest({ workflowSkippedRunsKept: 0 }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a request to a hook starts a run, its retry is the same run, and a bad token none", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const request = (body: string, delivery: string) => ({
      method: "POST",
      headers: { "x-delivery": delivery },
      query: "",
      body,
    });
    const token = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [hook] = yield* workflows.hooks;
        assert.equal(hook?.workflow, "inbound");
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (body: string, delivery: string, withToken = token!) =>
          workflows.deliver({
            hookId: hookId!,
            token: withToken,
            request: request(body, delivery),
          });

        assert.isTrue(Option.isNone(yield* deliver("hello", "d1", "not the token")));
        const first = Option.getOrThrow(yield* deliver("hello", "d1"));
        assert.deepStrictEqual(Option.getOrThrow(yield* deliver("hello", "d1")), first);
        const done = yield* workflows.waitFor(first.runId, status("completed"));
        assert.equal(done.result, "hello");

        const ping = Option.getOrThrow(yield* deliver("ping", "d2"));
        const skipped = yield* workflows.waitFor(ping.runId, status("skipped"));
        assert.equal(skipped.detail, "only a ping");

        const send = (headers: Record<string, string>, body: string) =>
          workflows.deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers, query: "", body },
          });
        // With no key from the workflow, the id the sender keeps on its retry makes it one run.
        const github = { "x-github-delivery": "g1" };
        const sent = Option.getOrThrow(yield* send(github, "{}"));
        assert.deepStrictEqual(Option.getOrThrow(yield* send(github, "{}")), sent);
        // A key the workflow cannot read off the request turns the request down.
        const unreadable = yield* send({}, "not json").pipe(Effect.flip);
        assert.equal(unreadable._tag, "WorkflowInputError");
        return token;
      }),
    );
    // The URL a sender was given still works after a restart.
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.isTrue((yield* workflows.hooks)[0]?.path.endsWith(`/${token}`));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a hook starts sixty runs a minute; a retry of one it started still answers", () =>
  Effect.gen(function* () {
    const { boot, clock } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [hook] = yield* workflows.hooks;
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (delivery: string) =>
          workflows.deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers: { "x-delivery": delivery }, query: "", body: "hi" },
          });
        // Time stands still, so every request falls in the same minute.
        yield* clock.close;
        const first = Option.getOrThrow(yield* deliver("d0"));
        for (let sent = 1; sent < 60; sent++) yield* deliver(`d${sent}`);
        const refused = yield* deliver("d60").pipe(Effect.flip);
        assert.equal(refused._tag, "WorkflowHookBusyError");
        assert.deepStrictEqual(Option.getOrThrow(yield* deliver("d0")), first);
        yield* TestClock.adjust("1 minute");
        assert.isTrue(Option.isSome(yield* deliver("d60")));
        yield* clock.open;
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step finds runs by their key, wakes everyone at a key, and cancels another run", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const visit = (key: string, at: string) =>
          workflows.start("gate", { gate: at }, { idempotencyKey: key });
        const keeper = Effect.fn(function* (act: "look" | "open" | "dismiss" | "leave") {
          const run = yield* workflows.start("keeper", { act }, { idempotencyKey: act });
          return yield* workflows.waitFor(run.runId, status("completed", "paused"));
        });
        const [one, two, three] = yield* Effect.all([
          visit("visit/1", "north"),
          visit("visit/2", "north"),
          visit("visit/3", "south"),
        ]);
        // Not at a gate, and not started as a visit: none of the keeper's business.
        yield* workflows.start("review", { change: "north" }, { idempotencyKey: "other" });
        for (const run of [one, two, three]) yield* workflows.waitFor(run.runId, status("waiting"));

        assert.deepStrictEqual((yield* keeper("look")).result, [
          "visit/1 waiting",
          "visit/2 waiting",
          "visit/3 waiting",
        ]);
        // Both at the north gate go through on one signal; the one at the south gate stays.
        assert.equal((yield* keeper("open")).result, 2);
        for (const run of [one, two]) {
          assert.equal((yield* workflows.waitFor(run.runId, status("completed"))).result, "go on");
        }
        assert.equal((yield* workflows.get(three.runId)).run.status, "waiting");

        yield* keeper("dismiss");
        const dismissed = (yield* workflows.get(three.runId)).run;
        assert.deepStrictEqual(
          [dismissed.status, dismissed.detail],
          ["cancelled", "the gate is closed"],
        );
        // A run ends itself with `stop`; cancelling itself would cut the cancel short.
        const left = yield* keeper("leave");
        assert.equal(left.status, "paused");
        assert.include(left.detail ?? "", "cannot cancel itself");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a withdrawn question ends unanswered, and its run goes on and can ask again", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("wanting", {}, { idempotencyKey: "w1" });
        yield* workflows.waitFor(runId, (run) => run.detail === "wanted");
        const withdrawer = Effect.fn(function* (key: string, name: string) {
          const run = yield* workflows.start(
            "withdrawer",
            { run: runId, name },
            { idempotencyKey: key },
          );
          const ended = yield* workflows.waitFor(run.runId, status("completed"));
          return [ended.result, run.runId] as const;
        });
        // A run withdraws it from a step; the step that asked records who and why.
        const [withdrawn, by] = yield* withdrawer("x1", "wanted");
        assert.equal(withdrawn, "withdrawn");
        yield* workflows.waitFor(runId, (run) => run.detail === "again");
        assert.deepStrictEqual(
          (yield* workflows.questions).map((question) => question.name),
          ["again"],
        );
        const asked = (yield* workflows.get(runId)).steps.find((step) => step.name === "wanted");
        assert.deepStrictEqual(
          [asked?.status, asked?.detail, asked?.result],
          [
            "completed",
            `withdrawn by run ${by}: settled elsewhere`,
            { withdrawn: { by: `run ${by}`, reason: "settled elsewhere" } },
          ],
        );
        // Already gone, so nothing to withdraw; a question that is still open is withdrawn once.
        assert.equal((yield* withdrawer("x2", "wanted"))[0], "not_open");
        assert.equal(yield* workflows.withdraw(runId, "again", { by: "t3 CLI" }), "withdrawn");
        assert.equal(yield* workflows.withdraw(runId, "again", { by: "t3 CLI" }), "not_open");
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "never");
        const again = (yield* workflows.get(runId)).steps.find((step) => step.name === "again");
        assert.equal(again?.detail, "withdrawn by t3 CLI");
        assert.deepStrictEqual(again?.result, { withdrawn: { by: "t3 CLI", reason: null } });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher sees a question leave when it is withdrawn while its run is paused", () =>
  Effect.gen(function* () {
    const { failures, latch, boot } = yield* harness();
    yield* Ref.set(failures, 1);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("doubting", {}, { idempotencyKey: "d1" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "sure");
        yield* Deferred.succeed(latch.bad, undefined);
        yield* workflows.waitFor(runId, status("paused"));
        // Subscribed once the run is paused: nothing else about it changes from here on.
        const listed = yield* Deferred.make<ReadonlyArray<string>>();
        const left = yield* Workflows.wholeLists(workflows.watch).pipe(
          Stream.map((list) => list.questions.map((question) => question.name)),
          Stream.tap((names) => Deferred.succeed(listed, names)),
          Stream.drop(1),
          Stream.filter((names) => names.length === 0),
          Stream.runHead,
          Effect.timeoutOption("30 seconds"),
          Effect.forkScoped,
        );
        assert.deepStrictEqual(yield* Deferred.await(listed), ["sure"]);
        assert.equal(yield* workflows.withdraw(runId, "sure", { by: "t3 CLI" }), "withdrawn");
        // The paused run is not woken, so the claim itself has to be what tells the watcher.
        assert.deepStrictEqual(Option.flatten(yield* Fiber.join(left)), Option.some([]));
        assert.equal((yield* workflows.get(runId)).run.status, "paused");
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a run that pauses while an answer is being delivered gets the answer on its resume",
  () =>
    Effect.gen(function* () {
      // Between the wake's look at the run and its delivery, `bad` fails and pauses the run.
      let armed: string | undefined;
      let failBad: Effect.Effect<void> = Effect.void;
      const paused = yield* Deferred.make<void>();
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            waitSignalled: (runId, ...rest) =>
              Effect.tap(real.waitSignalled(runId, ...rest), (taken) =>
                Effect.sync(() => void (taken ? (armed = runId) : undefined)),
              ),
            runPaused: (runId, ...rest) =>
              Effect.andThen(real.runPaused(runId, ...rest), Deferred.succeed(paused, undefined)),
            run: (runId) =>
              Effect.flatMap(real.run(runId), (row) => {
                if (armed !== runId) return Effect.succeed(row);
                armed = undefined;
                return Effect.as(Effect.andThen(failBad, Deferred.await(paused)), row);
              }),
          }),
        ),
      );
      const { failures, latch, boot } = yield* harness(store);
      failBad = Deferred.succeed(latch.bad, undefined).pipe(Effect.asVoid);
      yield* Ref.set(failures, 1);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("doubting", {}, { idempotencyKey: "d1" });
          yield* workflows.waitFor(
            runId,
            (run) => run.status === "waiting" && run.detail === "sure",
          );
          yield* workflows.answer(runId, "sure", { choice: "Yes" });
          assert.equal((yield* workflows.waitFor(runId, status("paused"))).pauses, 1);
          // The engine replays it for the wake, but its failed step waits for the resume.
          // The resume runs `bad` again and delivers the answer the claim kept.
          yield* workflows.resume(runId);
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.deepStrictEqual(done.result, "1 Yes");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step of a paused run waits for the resume, even when the engine replays it", () =>
  Effect.gen(function* () {
    // The row is paused while the engine still runs, as when a wake preempts a failing step.
    let real: WorkflowStore.WorkflowStore["Service"] | undefined;
    let workEnded = false;
    const next = yield* Deferred.make<"looked" | "took">();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (made) => {
        real = made;
        return WorkflowStore.WorkflowStore.of({
          ...made,
          stepEnded: (runId, name, ...rest) =>
            Effect.tap(made.stepEnded(runId, name, ...rest), () =>
              Effect.sync(() => void (name === "work" ? (workEnded = true) : undefined)),
            ),
          run: (runId) =>
            Effect.tap(made.run(runId), () =>
              workEnded ? Deferred.succeed(next, "looked") : Effect.void,
            ),
          stepStarted: (runId, name, ...rest) =>
            Effect.andThen(
              name === "take" ? Deferred.succeed(next, "took") : Effect.void,
              made.stepStarted(runId, name, ...rest),
            ),
        });
      }),
    );
    const { counts, latch, boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "owned",
          { mode: "busy" },
          { idempotencyKey: "p" },
        );
        yield* Deferred.await(latch.entered);
        yield* real!.runPaused(runId, "work: a sibling failed");
        yield* Deferred.succeed(latch.release, undefined);
        // The next step looks at the run before it starts, and finds it paused.
        assert.equal(yield* Deferred.await(next), "looked");
        yield* workflows.resume(runId);
        assert.equal((yield* workflows.waitFor(runId, status("completed"))).status, "completed");
        assert.equal((yield* Ref.get(counts)).take, 1);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("about keeps the waiting run when 500 newer skipped runs are about the same item", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const issue = {
          projectId: "p1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "412",
          title: "Crash on save",
          url: "https://github.com/acme/app/issues/412",
        };
        const target = yield* workflows.start(
          "about",
          { subjects: [issue] },
          { idempotencyKey: "t" },
        );
        yield* workflows.waitFor(target.runId, status("waiting"));
        // Skipped runs about the same issue, all newer than the waiting one.
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
            INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key,
              title, status, pauses, started_at, updated_at, ended_at, held, tags_json,
              subject_kind, subject_key, subject_url, subject_json)
            SELECT 'skip-' || i, workflow, version, engine_tag, 'skip-' || i, title, 'skipped',
              0, '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z',
              '2999-01-01T00:00:00.000Z', 0, tags_json,
              subject_kind, subject_key, subject_url, subject_json
            FROM n, workflow_runs WHERE run_id = ${target.runId}
          `,
        ).pipe(Effect.provide(database));
        const about = yield* workflows.about({ subject: issue.url });
        assert.include(
          about.runs.map((run) => run.runId),
          target.runId,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a list by tag keeps the runs that did something apart from skipped ones", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start("sorter", { tags: ["pr"] }, { idempotencyKey: "kept" });
        yield* workflows.waitFor(run.runId, status("waiting"));
        // A trigger that skips most of what it brings: 500 newer skipped runs with the same tag.
        yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
            INSERT INTO workflow_runs (run_id, workflow, version, engine_tag, idempotency_key,
              title, status, pauses, started_at, updated_at, ended_at, held, tags_json)
            SELECT 'skip-' || i, workflow, version, engine_tag, 'skip-' || i, title, 'skipped',
              0, '2999-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z',
              '2999-01-01T00:00:00.000Z', 0, tags_json
            FROM n, workflow_runs WHERE run_id = ${run.runId}
          `,
        ).pipe(Effect.provide(database));
        assert.include(
          (yield* workflows.list({ tag: "pr" })).map((listed) => listed.runId),
          run.runId,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("tags refuses a list with a gap in it", () => {
  // The same list `tags([, "pr"])` makes: a first entry that was never set.
  const gapped = new Array<string>(2);
  gapped[1] = "pr";
  assert.throws(() => tags(gapped), /tags takes one list of words/);
});

it.effect("questions carry their kind and runs their tags, and both can be filtered by", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const sort = (key: string, runTags: ReadonlyArray<string>, kind?: string) =>
          workflows.start(
            "sorter",
            { tags: runTags, ...(kind === undefined ? {} : { kind }) },
            { idempotencyKey: key },
          );
        const [feature, intended, plain] = yield* Effect.all([
          sort("a", ["pr", "backlog"], "feature"),
          sort("b", ["pr"], "intended"),
          sort("c", []),
        ]);
        for (const run of [feature, intended, plain]) {
          yield* workflows.waitFor(run.runId, status("waiting"));
        }
        const snapshot = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        // The page reads the labels and their order from what the workflow declares.
        assert.deepStrictEqual(
          snapshot.workflows.find((workflow) => workflow.name === "sorter")?.asks,
          [
            { kind: "feature", label: "Feature wanted?" },
            { kind: "intended", label: "Bug or intended?" },
          ],
        );
        assert.deepStrictEqual(
          snapshot.questions.map((question) => [question.runId, question.kind]),
          [
            [feature.runId, "feature"],
            [intended.runId, "intended"],
            [plain.runId, undefined],
          ],
        );
        assert.deepStrictEqual(
          [feature, intended, plain].map(
            (run) => snapshot.runs.find((listed) => listed.runId === run.runId)?.tags,
          ),
          [["pr", "backlog"], ["pr"], undefined],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "backlog" })).map((run) => run.runId),
          [feature.runId],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "pr", status: "completed" })).map((run) => run.runId),
          [],
        );
        const find = Effect.fn(function* (
          key: string,
          filter: { readonly kind?: string; readonly tag?: string },
        ) {
          const run = yield* workflows.start("finder", filter, { idempotencyKey: key });
          return (yield* workflows.waitFor(run.runId, status("completed", "paused"))).result;
        });
        assert.deepStrictEqual(yield* find("by-tag", { tag: "pr" }), ["a pr+backlog", "b pr"]);
        assert.deepStrictEqual(yield* find("by-kind", { kind: "intended" }), ["b pr"]);
        // Answered, the question is no longer open, so its run is no longer one of that kind.
        yield* workflows.answer(intended.runId, "sort", { choice: "Yes" });
        yield* workflows.waitFor(intended.runId, status("completed"));
        assert.deepStrictEqual(yield* find("by-kind-after", { kind: "intended" }), []);

        // A kind the workflow does not declare is asked all the same, and kept as it was written.
        const typo = yield* sort("d", [], "feture");
        yield* workflows.waitFor(typo.runId, status("waiting"));
        const after = Option.getOrThrow(
          yield* Stream.runHead(Workflows.wholeLists(workflows.watch)),
        );
        assert.equal(
          after.questions.find((question) => question.runId === typo.runId)?.kind,
          "feture",
        );
        assert.deepStrictEqual(yield* find("by-typo", { kind: "feture" }), ["d "]);
        yield* workflows.answer(typo.runId, "sort", { choice: "No" });
        assert.equal(
          (yield* workflows.waitFor(typo.runId, status("completed"))).status,
          "completed",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a question shows what its choices do and its links, wants a reason where asked, and keeps who answered",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("described", {}, { idempotencyKey: "d" });
          yield* workflows.waitFor(runId, status("waiting"));
          const [question] = yield* workflows.questions;
          assert.deepStrictEqual(question?.request, {
            title: "Build this?",
            choices: ["Later", "Yes", "No"],
            choiceDetails: [
              { value: "Yes", description: "Work starts on it" },
              { value: "No", requireReason: true },
            ],
            links: [{ label: "The request", url: "https://example.com/issues/1" }],
          });
          for (const reason of [undefined, "  "]) {
            const refused = yield* workflows
              .answer(runId, "wanted", {
                choice: "No",
                ...(reason === undefined ? {} : { reason }),
              })
              .pipe(Effect.flip);
            assert.include(refused.message, '"No" needs a reason');
          }
          // Who answered is the server's to say, not the sender's.
          const before = yield* DateTime.now;
          yield* workflows.signal(
            { runId, wait: "wanted" },
            {
              choice: "No",
              reason: "Out of scope",
              answeredBy: "someone else",
              answeredBySession: "someone-elses-session",
              answeredAt: "never",
            },
            { id: "d0", answeredBy: "t3 workflow signal" },
          );
          // Sampled before the wait for the run: the clock runs on while that waits.
          const after = yield* DateTime.now;
          const done = yield* workflows.waitFor(runId, status("completed"));
          const { answeredAt, ...answer } = done.result as { readonly answeredAt: string };
          assert.deepStrictEqual(answer, {
            choice: "No",
            reason: "Out of scope",
            answeredBy: "t3 workflow signal",
          });
          // The clock runs beside the test, so the stamp is some instant of the signal's call.
          assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** What the run's `merge` question was answered with. */
const mergeAnswer = (steps: ReadonlyArray<{ readonly name: string; readonly result: unknown }>) =>
  steps.find((step) => step.name === "merge")!.result as { readonly answeredAt: string };

/** What a sender has no say in, each claimed as another client's. */
const claimed = {
  answeredBy: "Laptop",
  answeredBySession: "session-laptop",
  answeredAt: "2020-01-01T00:00:00.000Z",
};

it.effect(
  "a signal kept for a question that has not opened answers as its sender when received, not as the session it claims",
  () =>
    Effect.gen(function* () {
      const { boot, agents } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const start = { project: "p1" };
          const named = yield* workflows.start("fix", start, { idempotencyKey: "named" });
          const nameless = yield* workflows.start("fix", start, { idempotencyKey: "nameless" });
          yield* agents.started(named.runId, "write/0");
          yield* agents.started(nameless.runId, "write/0");
          const before = yield* DateTime.now;
          assert.deepStrictEqual(
            [
              yield* workflows.signal(
                { runId: named.runId, wait: "merge" },
                { choice: "Merge", ...claimed },
                { id: "early-named", answeredBy: "t3 workflow signal" },
              ),
              // A sender the server has no name for stays nameless, whatever it calls itself.
              yield* workflows.signal(
                { runId: nameless.runId, wait: "merge" },
                { choice: "Merge", ...claimed },
                { id: "early-nameless" },
              ),
            ],
            ["buffered", "buffered"],
          );
          const after = yield* DateTime.now;
          // The questions open a good while after their answers were received.
          yield* TestClock.adjust("1 hour");
          const answers: Array<Record<string, unknown>> = [];
          for (const { runId } of [named, nameless]) {
            yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
            yield* agents.started(runId, "land/0");
            const { steps } = yield* workflows.get(runId);
            const { answeredAt, ...answer } = mergeAnswer(steps);
            assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
            answers.push(answer);
          }
          assert.deepStrictEqual(answers, [
            { choice: "Merge", answeredBy: "t3 workflow signal" },
            { choice: "Merge" },
          ]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a signal kept as its question opens answers as its sender, not as the session it claims",
  () =>
    Effect.gen(function* () {
      const looked = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      // Holds the signal between finding no question and keeping it, while the question opens.
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.gen(function* () {
          const real = yield* WorkflowStore.make;
          let first = true;
          return WorkflowStore.WorkflowStore.of({
            ...real,
            waitAt: (address) =>
              Effect.tap(real.waitAt(address), () => {
                if (!("wait" in address) || address.wait !== "merge" || !first) return Effect.void;
                first = false;
                return Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opened));
              }),
            mailNext: (addresses, passed) =>
              Effect.tap(real.mailNext(addresses, passed), (mail) =>
                mail === undefined && !first ? Deferred.succeed(checked, undefined) : Effect.void,
              ),
          });
        }),
      );
      const { boot, agents } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: "raced" },
          );
          yield* agents.started(runId, "write/0");
          const sent = yield* Effect.forkChild(
            workflows.signal(
              { runId, wait: "merge" },
              { choice: "Merge", ...claimed },
              { id: "raced", answeredBy: "t3 workflow signal" },
            ),
          );
          yield* Deferred.await(looked);
          yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
          // Released once the open question has looked for mail and found none.
          yield* Deferred.await(checked);
          yield* Deferred.succeed(opened, undefined);
          assert.equal(yield* Fiber.join(sent), "delivered");
          yield* agents.started(runId, "land/0");
          const { steps } = yield* workflows.get(runId);
          const { answeredAt, ...answer } = mergeAnswer(steps);
          assert.deepStrictEqual(answer, { choice: "Merge", answeredBy: "t3 workflow signal" });
          assert.notEqual(answeredAt, claimed.answeredAt);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// A retry meets its kept copy while the question is opening: before it looks for the question,
// when it finds it open, or after, when it finds it only once it has kept itself again.
it.effect.each(["finds the question open", "finds it after keeping itself"] as const)(
  "a kept signal's retry that %s answers as the first arrival, when that was received",
  (window) =>
    Effect.gen(function* () {
      const looked = yield* Deferred.make<void>();
      const opening = yield* Deferred.make<void>();
      const retried = yield* Deferred.make<void>();
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.gen(function* () {
          const real = yield* WorkflowStore.make;
          let looks = 0;
          return WorkflowStore.WorkflowStore.of({
            ...real,
            // The retry's first look, the first arrival's two being done, waits for the question.
            waitAt: (address) =>
              Effect.tap(real.waitAt(address), () =>
                "wait" in address &&
                address.wait === "merge" &&
                ++looks === 3 &&
                window === "finds it after keeping itself"
                  ? Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opening))
                  : Effect.void,
              ),
            // The open question does not take its mail until the retry is through.
            mailNext: (addresses, passed) =>
              addresses.some((address) => "wait" in address && address.wait === "merge")
                ? Effect.andThen(
                    Effect.andThen(Deferred.succeed(opening, undefined), Deferred.await(retried)),
                    real.mailNext(addresses, passed),
                  )
                : real.mailNext(addresses, passed),
          });
        }),
      );
      const { boot, agents } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: window },
          );
          yield* agents.started(runId, "write/0");
          const merge = { runId, wait: "merge" };
          const before = yield* DateTime.now;
          assert.equal(
            yield* workflows.signal(
              merge,
              { choice: "Merge" },
              { id: "again", answeredBy: "Phone", answeredBySession: "session-phone" },
            ),
            "buffered",
          );
          const after = yield* DateTime.now;
          yield* TestClock.adjust("1 hour");
          const retry = workflows.signal(
            merge,
            { choice: "Merge" },
            { id: "again", answeredBy: "Laptop", answeredBySession: "session-laptop" },
          );
          const sent = yield* Effect.forkChild(
            window === "finds the question open"
              ? Effect.andThen(Deferred.await(opening), retry)
              : retry,
          );
          if (window === "finds it after keeping itself") yield* Deferred.await(looked);
          yield* agents.end(runId, "write/0", { output: { branch: "fix/1" } });
          assert.equal(yield* Fiber.join(sent), "delivered");
          yield* Deferred.succeed(retried, undefined);
          yield* agents.started(runId, "land/0");
          const { steps } = yield* workflows.get(runId);
          const { answeredAt, ...answer } = mergeAnswer(steps);
          assert.deepStrictEqual(answer, {
            choice: "Merge",
            answeredBy: "Phone",
            answeredBySession: "session-phone",
          });
          assert.isTrue(stampedBetween(answeredAt, before, after), answeredAt);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run says what it is about, and is found by it", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const issue = {
          projectId: "p1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "412",
          title: "Crash on save",
          url: "https://github.com/acme/app/issues/412",
        };
        const [onIssue, moved, plain] = yield* Effect.all([
          workflows.start("about", { subjects: [issue] }, { idempotencyKey: "a" }),
          // A later subject replaces the earlier one.
          workflows.start(
            "about",
            { subjects: [issue, { threadId: "thread-1" }] },
            { idempotencyKey: "b" },
          ),
          workflows.start("about", { subjects: [] }, { idempotencyKey: "c" }),
        ]);
        for (const run of [onIssue, moved, plain]) {
          yield* workflows.waitFor(run.runId, status("waiting"));
        }
        const snapshot = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        const subjectOf = (runId: string) =>
          snapshot.runs.find((listed) => listed.runId === runId)?.subject;
        assert.deepStrictEqual(subjectOf(onIssue.runId), {
          kind: "issue",
          key: JSON.stringify(["github", "github.com", "acme/app", "412"]),
          address: {
            projectId: "p1",
            tracker: "github",
            host: "github.com",
            scope: "acme/app",
            key: "412",
          },
          title: "Crash on save",
          url: "https://github.com/acme/app/issues/412",
        });
        assert.deepStrictEqual(subjectOf(moved.runId)?.kind, "thread");
        assert.equal(subjectOf(plain.runId), undefined);
        // It is among what the run touched, so it opens beside the run as those do.
        assert.deepStrictEqual(
          (yield* workflows.get(onIssue.runId)).references.map((reference) => reference.kind),
          ["issue"],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ subject: issue.url })).map((run) => run.runId),
          [onIssue.runId],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ subject: "thread-1" })).map((run) => run.runId),
          [moved.runId],
        );

        const finder = yield* workflows.start(
          "aboutFinder",
          { threadId: "thread-1", url: issue.url },
          { idempotencyKey: "f" },
        );
        const found = yield* workflows.waitFor(finder.runId, status("completed", "paused"));
        assert.deepStrictEqual(found.result, ["started thread", "b thread", "a issue"]);
        assert.throws(() => subject("not an address"), /is not a web address/);
        assert.throws(() => subject({ project: "/x", url: "https://x" } as never), /subject takes/);
        // Nothing can open a bare project, so it is no subject.
        assert.throws(() => subject({ projectId: "p1" } as never), /subject takes/);
        // An item's own view knows its project and host, and could not match one kept without.
        const { projectId: _projectId, ...unowned } = issue;
        const { host: _host, ...unhosted } = issue;
        assert.throws(() => subject(unowned as never), /projectId, tracker, host, scope and key/);
        assert.throws(() => subject(unhosted as never), /projectId, tracker, host, scope and key/);
        assert.throws(
          () => subject({ projectId: "p1", repository: "acme/app", number: 7 } as never),
          /projectId, host, repository and number/,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an item finds its runs past the newest 500 runs of every subject", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot, clock } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const url = "https://github.com/acme/app/issues/412";
        const issue = {
          projectId: "p1",
          tracker: "github",
          host: "github.com",
          scope: "acme/app",
          key: "412",
          url,
        };
        // Time stands still, so every run starts in the same instant as the target: only the
        // order they were started in says which 500 are the newest.
        yield* clock.close;
        const target = yield* workflows.start(
          "about",
          { subjects: [issue] },
          { idempotencyKey: "target" },
        );
        yield* workflows.waitFor(target.runId, status("waiting"));
        for (let n = 0; n < 500; n++) {
          const runId = `other-${n}`;
          yield* store.runStarted({
            runId,
            workflow: "about",
            version: 1,
            engineTag: "about@1",
            idempotencyKey: runId,
            input: { subjects: [] },
          });
          yield* store.runEnded(runId, "completed", null, null);
        }
        yield* clock.open;
        const snapshot = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        assert.equal(snapshot.runs.length, 500);
        assert.isFalse(snapshot.runs.some((run) => run.runId === target.runId));
        const about = yield* workflows.about({ subject: url });
        assert.deepStrictEqual(
          about.runs.map((run) => run.runId),
          [target.runId],
        );
        assert.deepStrictEqual(about.questions, []);

        // Named without its address, the issue is found by what it is, as its own view knows it.
        const { url: _url, ...unaddressed } = { ...issue, key: "413" };
        const quiet = yield* workflows.start(
          "about",
          { subjects: [unaddressed] },
          { idempotencyKey: "unaddressed" },
        );
        yield* workflows.waitFor(quiet.runId, status("waiting"));
        const byItem = yield* workflows.about({
          subject: "https://github.com/acme/app/issues/413/",
          issue: {
            projectId: ProjectId.make("p1"),
            tracker: "github" as never,
            host: "github.com",
            scope: "acme/app",
            key: "413",
          },
        });
        assert.deepStrictEqual(
          byItem.runs.map((run) => run.runId),
          [quiet.runId],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["2030-01-01T00:00:00Z", null])(
  "a linked quota handoff with reset time %s survives engine restarts",
  (usageLimitResetAt) =>
    Effect.gen(function* () {
      const { boot, agents } = yield* harness();
      const handoff = "approve-handoff";
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fallback",
            { project: "p1", environment: "env-b" },
            { idempotencyKey: "linked-quota" },
          );
          assert.equal((yield* agents.started(runId, "first/0")).environment, "env-b");
          yield* agents.end(runId, "first/0", {
            ending: "failed",
            detail: "usage limit",
            usageLimitResetAt,
          });
          yield* workflows.waitFor(runId, (run) => run.detail === handoff);
          return runId;
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const questions = (yield* workflows.questions).filter(
            (question) => question.runId === runId,
          );
          assert.lengthOf(questions, 1);
          assert.equal(questions[0]?.name, handoff);
          assert.deepInclude(questions[0]?.request, { data: { resetAt: usageLimitResetAt } });
          assert.deepEqual(agents.starts, [`${runId}/first/0`]);
          yield* workflows.answer(runId, handoff, { choice: "continue" });
          const backup = yield* agents.started(runId, "second/0");
          assert.deepEqual(backup.model, { instanceId: "backup", model: "backup-model" });
          yield* workflows.waitFor(runId, (run) => run.detail === "agent second");
        }),
      );
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* agents.end(runId, "second/0", { output: { head: "abc" } });
          const done = yield* workflows.waitFor(runId, status("completed", "paused"));
          assert.deepEqual(
            [done.status, done.pauses, done.result],
            ["completed", 0, "abc after: the agent's turn was cut short: usage limit"],
          );
          assert.deepEqual(yield* workflows.questions, []);
        }),
      );
      assert.deepEqual(agents.starts, [`${runId}/first/0`, `${runId}/second/0`]);
      assert.deepEqual(agents.interrupted, []);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow can take an agent's failure as an answer and go on", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The first agent's turn dies, and so does the one more try it gets.
        const died = yield* workflows.start(
          "fallback",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "d" },
        );
        yield* agents.started(died.runId, "first/0");
        yield* agents.end(died.runId, "first/0", { ending: "failed", detail: "failed" });
        assert.equal((yield* agents.started(died.runId, "first/1")).environment, "env-b");
        yield* agents.end(died.runId, "first/1", { ending: "failed", detail: "failed" });
        yield* agents.started(died.runId, "second/0");
        yield* agents.end(died.runId, "second/0", { output: { head: "abc" } });
        const done = yield* workflows.waitFor(died.runId, status("completed", "paused"));
        assert.deepStrictEqual(
          [done.status, done.pauses, done.result],
          ["completed", 0, "abc after: the agent's turn was cut short: failed"],
        );
        const { steps } = yield* workflows.get(died.runId);
        assert.deepStrictEqual(
          steps.map((step) => [step.name, step.status]),
          [
            ["first", "failed"],
            ["second", "completed"],
          ],
        );

        // An agent that cannot be started at all is an answer too.
        const lost = yield* workflows.start(
          "fallback",
          { project: "nowhere" },
          { idempotencyKey: "n" },
        );
        yield* agents.started(lost.runId, "second/0");
        yield* agents.end(lost.runId, "second/0", { output: { head: "def" } });
        const found = yield* workflows.waitFor(lost.runId, status("completed", "paused"));
        assert.equal(
          found.result,
          "def after: the agent could not be started: No project is registered there.",
        );

        // A result that cannot be read leaves the turn maybe running: a stop that fails gives up
        // the step, and no second turn starts beside it.
        const stopsBefore = agents.interrupted.length;
        agents.refuseStops(3);
        agents.unreadableResult("first/0");
        const unread = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "u" },
        );
        yield* agents.started(unread.runId, "second/0");
        assert.equal(agents.interrupted.length, stopsBefore);
        yield* agents.end(unread.runId, "second/0", { output: { head: "jkl" } });
        const gaveUp = yield* workflows.waitFor(unread.runId, status("completed", "paused"));
        assert.include(gaveUp.result as string, "its turn could not be stopped");

        // One past its time whose turn cannot be stopped says so, for the workflow to weigh.
        agents.refuseStops(3);
        const stuck = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "s" },
        );
        yield* agents.started(stuck.runId, "second/0");
        yield* agents.end(stuck.runId, "second/0", { output: { head: "ghi" } });
        const weighed = yield* workflows.waitFor(stuck.runId, status("completed", "paused"));
        assert.include(weighed.result as string, "its turn could not be stopped");

        // A stop turned down once gets through on its retry, and the step says it was stopped.
        const before = agents.interrupted.length;
        agents.refuseStops(1);
        const late = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "l" },
        );
        yield* agents.started(late.runId, "second/0");
        assert.equal(agents.interrupted.length, before + 1);
        yield* agents.end(late.runId, "second/0", { output: { head: "mno" } });
        const retried = yield* workflows.waitFor(late.runId, status("completed", "paused"));
        assert.equal(retried.status, "completed");
        assert.notInclude(retried.result as string, "could not be stopped");

        // A result that arrived as its time ran out, before it was read, is still the answer.
        agents.unansweredResult("first/0");
        const lastMinute = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "m" },
        );
        yield* agents.started(lastMinute.runId, "first/0");
        yield* agents.end(lastMinute.runId, "first/0", { output: { head: "pqr" } });
        yield* agents.end(lastMinute.runId, "second/0", { output: { head: "not needed" } });
        const answered = yield* workflows.waitFor(lastMinute.runId, status("completed", "paused"));
        assert.equal(answered.result, "pqr");

        // One whose turn had ended without its result is not said to be stopped: the agent may
        // answer from a later turn nobody stopped.
        agents.unansweredResult("first/0");
        const owing = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "o" },
        );
        yield* agents.started(owing.runId, "first/0");
        yield* agents.end(owing.runId, "first/0", {});
        yield* agents.started(owing.runId, "second/0");
        yield* agents.end(owing.runId, "second/0", { output: { head: "stu" } });
        const owed = yield* workflows.waitFor(owing.runId, status("completed", "paused"));
        assert.include(owed.result as string, "may still be at work");

        // One that did the work and never gave its result is not given the job again: it may
        // have acted on it already.
        const silent = yield* workflows.start(
          "fallback",
          { project: "p1", thread: true },
          { idempotencyKey: "q" },
        );
        for (const key of ["first/0", "first/0/correct/0", "first/0/correct/1"]) {
          yield* agents.started(silent.runId, key);
          yield* agents.end(silent.runId, key, {});
        }
        yield* agents.end(silent.runId, "first/1", { output: { head: "twice" } });
        yield* agents.end(silent.runId, "second/0", { output: { head: "vwx" } });
        const once = yield* workflows.waitFor(silent.runId, status("completed", "paused"));
        assert.match(
          once.result as string,
          /^vwx after: the agent did not return a result: .* in thread-\d+$/,
        );

        // A correction that cannot be sent leaves the failure with the thread the work is in.
        const unasked = yield* workflows.start(
          "fallback",
          { project: "p1", thread: true },
          { idempotencyKey: "c" },
        );
        agents.unstartable(unasked.runId, "first/0/correct/0");
        yield* agents.started(unasked.runId, "first/0");
        yield* agents.end(unasked.runId, "first/0", {});
        yield* agents.end(unasked.runId, "second/0", { output: { head: "yz" } });
        const kept = yield* workflows.waitFor(unasked.runId, status("completed", "paused"));
        assert.match(kept.result as string, /could not be asked again: .* in thread-\d+$/);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("error text cuts at 2,000 units without leaving half an emoji", () => {
  assert.equal(text(`${"a".repeat(1_999)}\u{1F680}tail`), "a".repeat(1_999));
  assert.equal(
    text(new Error("outer", { cause: `${"a".repeat(1_992)}\u{1F680}tail` })),
    `outer: ${"a".repeat(1_992)}`,
  );
});

it.effect(
  "a pool lets in as many as it holds, in the order they came, through cancels and restarts",
  () =>
    Effect.gen(function* () {
      entered.length = 0;
      const { boot, database, clock } = yield* harness();
      const holding = (detail: string) => (run: WorkflowRun) =>
        run.status === "waiting" && run.detail === detail;
      const places = Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql<{ readonly state: string; readonly n: number | bigint }>`
        SELECT state, COUNT(*) AS n FROM workflow_pool_places GROUP BY state ORDER BY state
      `,
      ).pipe(
        Effect.map((rows) => rows.map((row) => `${row.state} ${Number(row.n)}`)),
        Effect.provide(database),
      );
      const ids = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const ids: Array<string> = [];
          for (let n = 0; n < 10; n++) {
            const { runId } = yield* workflows.start(
              "pooled",
              { id: `k${n}` },
              { idempotencyKey: `k${n}` },
            );
            yield* workflows.waitFor(runId, (run) => run.status === "waiting");
            ids.push(runId);
          }
          assert.deepStrictEqual(entered, ["k0", "k1"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 8"]);
          // A queued run is active and says where it is in line.
          const last = yield* workflows.get(ids[9]!);
          assert.deepStrictEqual([last.run.status, last.run.detail], ["waiting", "queue p"]);
          const queued = last.steps.find((one) => one.name === `${PLACE}p`);
          assert.deepStrictEqual(
            [queued?.kind, queued?.status, queued?.ahead],
            ["queue", "running", 7],
          );

          // Ending a holder lets in the next, and cancelling one does too, with no sweep.
          yield* clock.close;
          yield* workflows.signal({ runId: ids[0]!, wait: "done" }, null, { id: "done-0" });
          yield* workflows.waitFor(ids[0]!, status("completed"));
          yield* workflows.waitFor(ids[2]!, holding("done"));
          yield* workflows.cancel(ids[1]!, "not needed");
          yield* workflows.waitFor(ids[3]!, holding("done"));
          assert.deepStrictEqual(entered, ["k0", "k1", "k2", "k3"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 6"]);
          yield* clock.open;
          return ids;
        }),
      );

      // After a restart mid-hold the same two hold, and the next in line follows when one ends.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* places, ["held 2", "queued 6"]);
          assert.equal((yield* workflows.get(ids[4]!)).run.detail, "queue p");
          yield* workflows.signal({ runId: ids[2]!, wait: "done" }, null, { id: "done-2" });
          yield* workflows.waitFor(ids[4]!, holding("done"));
          assert.deepStrictEqual(entered, ["k0", "k1", "k2", "k3", "k4"]);
          assert.deepStrictEqual(yield* places, ["held 2", "queued 5"]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow with a concurrency runs that many at once and queues the rest", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("solo", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        const second = yield* workflows.start("solo", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(second.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue solo");
        assert.deepStrictEqual(entered, ["a"]);
        // Only the pool lets a queued run in; a signal to where it waits is refused.
        const refused = yield* Effect.flip(
          workflows.signal({ runId: second.runId, wait: `${PLACE}solo` }, null, { id: "jump" }),
        );
        assert.equal(refused._tag, "WorkflowInputError");
        assert.equal((yield* workflows.get(second.runId)).run.detail, "queue solo");
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow's concurrency place is held until its cleanup is done", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const gate = yield* Deferred.make<void>();
    cleanupGate.open = Deferred.await(gate);
    const { boot, database } = yield* harness();
    const states = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly state: string }>`
        SELECT state FROM workflow_pool_places ORDER BY seq
      `,
    ).pipe(
      Effect.map((rows) => rows.map((row) => row.state)),
      Effect.provide(database),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("soloEnd", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(first.runId, (run) => run.status === "running");
        const second = yield* workflows.start("soloEnd", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(second.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue soloEnd");
        assert.deepStrictEqual(yield* states, ["held", "queued"]);
        yield* Deferred.succeed(gate, undefined);
        yield* workflows.waitFor(first.runId, status("completed"));
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "end:a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow without pools can still name its steps and waits pool:…", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("poolNamed", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(runId, (run) => run.detail === "pool:release");
        const sent = yield* workflows.signal({ runId, wait: "pool:release" }, null, { id: "go" });
        assert.equal(sent, "delivered");
        yield* workflows.waitFor(runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pool is as big as the smallest limit asked for in it, so a lock stays one", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot, database } = yield* harness();
    const states = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly state: string }>`
        SELECT state FROM workflow_pool_places ORDER BY seq
      `,
    ).pipe(
      Effect.map((rows) => rows.map((row) => row.state)),
      Effect.provide(database),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const lock = yield* workflows.start("narrow", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(lock.runId, (run) => run.detail === "done");
        const other = yield* workflows.start("wide", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(other.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue m");
        // Shown as queued only once its place is settled, given or not.
        assert.deepStrictEqual(yield* states, ["held", "queued"]);
        yield* workflows.signal({ runId: lock.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(other.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a body that fails in a way its run catches gives its place back", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("caught", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        const second = yield* workflows.start("caught", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run that pauses gives its place back, and once resumed queues for it again", () =>
  Effect.gen(function* () {
    entered.length = 0;
    lockFailures.left = 1;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        const queued = yield* workflows.waitFor(first.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue q");
        assert.deepStrictEqual(entered, ["b"]);
        // Its timeline shows it queued again at the step that holds the place, first in line.
        const step = (yield* workflows.get(first.runId)).steps.find(
          (one) => one.name === `${PLACE}q`,
        );
        assert.deepStrictEqual([step?.status, step?.ahead], ["running", 0]);
        yield* workflows.signal({ runId: second.runId, wait: "done" }, null, { id: "done-b" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["b", "a"]);
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(first.runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a resumed run given its place back just as the server stopped is paused again", () =>
  Effect.gen(function* () {
    entered.length = 0;
    lockFailures.left = 1;
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        yield* workflows.waitFor(first.runId, (run) => run.detail === "queue q");
        // The place is written as given back, and the server stops before it resumes the run.
        const sql = yield* Effect.provide(SqlClient.SqlClient, database);
        yield* sql`UPDATE workflow_pool_places SET state = 'held' WHERE run_id = ${first.runId}`;
        yield* workflows.cancel(second.runId, "not needed");
        assert.equal((yield* workflows.get(first.runId)).run.detail, "queue q");

        // The next sweep finds it: paused as it was, its place free for whoever is next.
        yield* workflows.sweep;
        yield* workflows.waitFor(first.runId, status("paused"));
        assert.deepStrictEqual(
          yield* sql`SELECT state FROM workflow_pool_places WHERE run_id = ${first.runId}`,
          [{ state: "away" }],
        );
        const third = yield* workflows.start("locked", { id: "c" }, { idempotencyKey: "c" });
        yield* workflows.waitFor(third.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        yield* workflows.waitFor(first.runId, (run) => run.detail === "queue q");
        yield* workflows.signal({ runId: third.runId, wait: "done" }, null, { id: "done-c" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["b", "c", "a"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** In its pool and holding there, or paused; a run is also `waiting` for a moment as it queues. */
const settled = (run: WorkflowRun) => run.status === "paused" || run.detail === "done";

it.effect.each(["finds the queue just opened", "was kept as the queue opened"] as const)(
  "a signal that %s does not let the queued step in",
  (how) =>
    Effect.gen(function* () {
      entered.length = 0;
      const atQueue = yield* Deferred.make<void>();
      const open = yield* Deferred.make<void>();
      const atSignal = yield* Deferred.make<void>();
      const send = yield* Deferred.make<void>();
      let armed = false;
      const held = Effect.andThen(Deferred.succeed(atSignal, undefined), Deferred.await(send));
      // Stops the second run before its queue step is written, and the signal either past the
      // check that there is no queue there, or once it found no wait and was kept.
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            stepStarted: (runId, name, kind) =>
              Effect.andThen(
                kind === "queue" && armed
                  ? Effect.andThen(Deferred.succeed(atQueue, undefined), Deferred.await(open))
                  : Effect.void,
                real.stepStarted(runId, name, kind),
              ),
            signalSeen: (id) =>
              Effect.andThen(
                id === "jump" && how === "finds the queue just opened" ? held : Effect.void,
                real.signalSeen(id),
              ),
            mailPut: (mail) =>
              Effect.andThen(
                real.mailPut(mail),
                mail.signalId === "jump" && how === "was kept as the queue opened"
                  ? held
                  : Effect.void,
              ),
          }),
        ),
      );
      const { boot } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const first = yield* workflows.start("solo", { id: "a" }, { idempotencyKey: "a" });
          yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
          armed = true;
          const second = yield* workflows.start("solo", { id: "b" }, { idempotencyKey: "b" });
          yield* Deferred.await(atQueue);
          const sent = yield* Effect.forkChild(
            Effect.exit(
              workflows.signal({ runId: second.runId, wait: `${PLACE}solo` }, null, { id: "jump" }),
            ),
          );
          yield* Deferred.await(atSignal);
          yield* Deferred.succeed(open, undefined);
          yield* workflows.waitFor(second.runId, (run) => run.detail === "queue solo");
          yield* Deferred.succeed(send, undefined);
          const exit = yield* Fiber.join(sent);
          assert.isTrue(Exit.isFailure(exit));
          // Still queued behind the first, which a signal to anything else of it shows.
          yield* workflows.signal({ runId: first.runId, wait: "nothing" }, null, { id: "other" });
          assert.equal((yield* workflows.get(second.runId)).run.detail, "queue solo");
          assert.deepStrictEqual(entered, ["a"]);
          // And a signal kept for that name is not what lets it in later either.
          yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
          yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
          assert.deepStrictEqual(entered, ["a", "b"]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow's own step names never meet the name its pools queue at", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Under a concurrency and inside `within`, with steps named like both.
        const { runId } = yield* workflows.start("soloNamed", { id: "a" }, { idempotencyKey: "a" });
        const held = yield* workflows.waitFor(runId, settled);
        assert.deepStrictEqual([held.status, held.detail], ["waiting", "done"]);
        assert.deepStrictEqual(entered, ["a"]);
        // The names a pool does queue at are refused for a step, saying so.
        const own = yield* workflows.start("placeNamed", { id: "a" }, { idempotencyKey: "a" });
        const paused = yield* workflows.waitFor(own.runId, status("paused"));
        assert.equal(
          paused.detail,
          `Names starting with "${PLACE}" are kept for the steps that queue for a place in a pool. Name "${PLACE}mine" in workflow placeNamed something else.`,
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("asking for a place in a pool from inside that pool pauses the run, saying why", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const nested = yield* workflows.start("nested", { id: "a" }, { idempotencyKey: "a" });
        const paused = yield* workflows.waitFor(nested.runId, settled);
        assert.deepStrictEqual(
          [paused.status, paused.detail],
          [
            "paused",
            'within("n") in workflow nested is called inside within("n"). A run cannot wait for a place in a pool it already holds one in: it could wait for itself. Take the inner one out, or name it another pool.',
          ],
        );
        // A workflow's concurrency is a pool named after it, held for the whole body.
        const solo = yield* workflows.start("soloNested", { id: "b" }, { idempotencyKey: "b" });
        const second = yield* workflows.waitFor(solo.runId, settled);
        assert.deepStrictEqual(
          [second.status, second.detail],
          [
            "paused",
            'within("soloNested") in workflow soloNested is called inside its concurrency, which is the pool "soloNested". A run cannot wait for a place in a pool it already holds one in: it could wait for itself. Take the inner one out, or name it another pool.',
          ],
        );
        assert.deepStrictEqual(entered, []);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("two paused runs with different limits in one pool both go on once resumed", () =>
  Effect.gen(function* () {
    entered.length = 0;
    lockFailures.left = 1;
    fanFailures.left = 1;
    const { boot, database } = yield* harness();
    const places = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql<{ readonly state: string; readonly n: number | bigint }>`
        SELECT state, COUNT(*) AS n FROM workflow_pool_places GROUP BY state ORDER BY state
      `,
    ).pipe(
      Effect.map((rows) => rows.map((row) => `${row.state} ${Number(row.n)}`)),
      Effect.provide(database),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // One run holds two places at a limit of two, and pauses.
        const wide = yield* workflows.start("fan", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(
          wide.runId,
          (run) => run.status === "waiting" && entered.length === 2,
        );
        assert.deepStrictEqual(yield* places, ["held 2"]);
        yield* workflows.signal({ runId: wide.runId, wait: "go x" }, null, { id: "go-x" });
        yield* workflows.waitFor(wide.runId, status("paused"));
        // Another takes the emptied pool as a lock, and pauses too.
        const lock = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(lock.runId, status("paused"));
        assert.deepStrictEqual(yield* places, ["away 3"]);

        yield* workflows.resume(wide.runId);
        assert.deepStrictEqual(yield* places, ["away 1", "held 2"]);
        yield* workflows.waitFor(wide.runId, (run) => run.detail === "done x");
        yield* workflows.resume(lock.runId);
        const queued = yield* workflows.waitFor(lock.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue q");
        assert.deepStrictEqual(yield* places, ["held 2", "returning 1"]);
        for (const name of ["go y", "done x", "done y"]) {
          yield* workflows.signal({ runId: wide.runId, wait: name }, null, { id: name });
        }
        yield* workflows.waitFor(wide.runId, status("completed"));
        yield* workflows.waitFor(lock.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered.slice(2), ["b"]);
        assert.deepStrictEqual(yield* places, ["held 1"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("one run moving sends a watcher an update about that run, not the whole list", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Half the other runs wait at a gate, half wait on a question to a person.
        const park = (from: number, to: number) =>
          Effect.forEach(
            Array.from({ length: to - from }, (_, i) => from + i),
            (i) =>
              i % 2 === 0
                ? workflows.start("gate", { gate: "south" }, { idempotencyKey: `visit/${i}` })
                : workflows.start("sorter", { tags: [] }, { idempotencyKey: `asked/${i}` }),
            { discard: true },
          );
        // The size of the first update a watcher gets after `mover` ends, let through a gate or
        // by its question being answered.
        const updateWhen = Effect.fnUntraced(function* (mover: string, by: "signal" | "answer") {
          const { runId } =
            by === "signal"
              ? yield* workflows.start("gate", { gate: mover }, { idempotencyKey: mover })
              : yield* workflows.start("sorter", { tags: [] }, { idempotencyKey: mover });
          yield* workflows.waitFor(runId, status("waiting"));
          const subscribed = yield* Deferred.make<void>();
          const update = yield* workflows.watch.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.drop(1),
            Stream.map((sent) => JSON.stringify(sent)),
            Stream.filter((text) => text.includes(runId) && text.includes('"completed"')),
            Stream.map((text) => text.length),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Deferred.await(subscribed);
          yield* by === "signal"
            ? workflows.signal({ runId, wait: "through" }, "go on", { id: mover })
            : Effect.asVoid(workflows.answer(runId, "sort", { choice: "No" }));
          return Option.getOrThrow(yield* Fiber.join(update));
        });

        yield* park(0, 10);
        const fewOthers = [
          yield* updateWhen("north-1", "signal"),
          yield* updateWhen("asked-1", "answer"),
        ];
        yield* park(10, 300);
        const manyOthers = [
          yield* updateWhen("north-2", "signal"),
          yield* updateWhen("asked-2", "answer"),
        ];
        for (const [index, few] of fewOthers.entries()) {
          const many = manyOthers[index] ?? 0;
          assert.isBelow(many, few * 2, `${few} bytes beside 10 runs, ${many} beside 300`);
        }
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "quota parks survive restart and only the visible generation can be resumed or cancelled",
  () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0);
      const capacity = yield* Ref.make(false);
      const writers = yield* Ref.make(0);
      const { boot, clock } = yield* harness(
        undefined,
        WorkflowQuota.WorkflowQuota.of({
          eligible: (_project, candidates) => Effect.succeed(candidates),
          read: () =>
            Effect.gen(function* () {
              yield* Ref.update(reads, (n) => n + 1);
              const open = yield* Ref.get(capacity);
              const now = yield* DateTime.now;
              const checkedAt = DateTime.formatIso(now);
              const resetsAt = DateTime.formatIso(DateTime.add(now, { minutes: 20 }));
              const driver = ProviderDriverKind.make("codex");
              return [
                {
                  instanceId: "codex",
                  driver,
                  status: "known" as const,
                  checkedAt,
                  windows: [],
                  pool: {
                    incomplete: false,
                    readings: [10, open ? 10 : 100].map((usedPercent) => ({
                      count: 1,
                      driver,
                      checkedAt,
                      windows: [
                        { id: "primary", kind: "session" as const, usedPercent, resetsAt },
                        { id: "secondary", kind: "weekly" as const, usedPercent: 10, resetsAt },
                      ],
                    })),
                  },
                },
              ];
            }),
        }),
      );
      const definition = workflow("quota-wait", { version: 1, payload: Schema.Null }, () =>
        Effect.gen(function* () {
          for (let generation = 0; generation < 4; generation++) {
            const choice = yield* quota.choose(
              `select-build/${generation}`,
              [{ instanceId: "codex", model: "model" }],
              { strategy: "codex-pace", workload: "heavy" },
            );
            if (choice.outcome === "selected") {
              yield* step(
                "start-writer",
                { returns: Schema.Void },
                Ref.update(writers, (n) => n + 1),
              );
              return;
            }
            yield* quota.waitForAvailability("build", {
              generation,
              decision: choice,
            });
          }
        }),
      );
      const parked = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("quota-wait", null, {
            idempotencyKey: "parking",
          });
          const first = yield* workflows.waitFor(runId, (run) => run.waitReason?.attempt === 1);
          assert.equal(first.status, "waiting");
          assert.equal(first.resumesAt, first.waitReason?.resumeAt);
          return first;
        }),
        [definition],
      );

      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const runId = parked.runId;
          assert.deepEqual((yield* workflows.get(runId)).run.waitReason, parked.waitReason);
          const generation = parked.waitReason!.generation;
          const signal = yield* Effect.flip(
            workflows.signal({ runId, wait: generation }, null, { id: "wrong-route" }),
          );
          assert.equal(signal._tag, "WorkflowInputError");
          yield* workflows.resume(runId, generation);
          const second = yield* workflows.waitFor(runId, (run) => run.waitReason?.attempt === 2);
          yield* workflows.resume(runId, generation);
          assert.equal(
            (yield* workflows.get(runId)).run.waitReason?.generation,
            second.waitReason?.generation,
          );
          yield* clock.close;
          const now = yield* Clock.currentTimeMillis;
          yield* TestClock.adjust(Math.max(0, Date.parse(second.resumesAt!) - now));
          yield* clock.open;
          yield* workflows.sweep;
          const third = yield* workflows.waitFor(runId, (run) => run.waitReason?.attempt === 3);
          assert.equal(third.waitReason?.deadlineAt, parked.waitReason?.deadlineAt);
          assert.equal(yield* Ref.get(reads), 3);
          yield* workflows.resume(runId, third.waitReason!.generation);
          const final = yield* workflows.waitFor(runId, (run) => run.status === "paused");
          assert.isNull(final.resumesAt);
          assert.equal(yield* Ref.get(reads), 4);
          yield* workflows.cancel(runId);
          yield* workflows.resume(runId, third.waitReason!.generation);
          const cancelled = (yield* workflows.get(runId)).run;
          assert.equal(cancelled.status, "cancelled");
          assert.isUndefined(cancelled.waitReason);
          assert.equal(yield* Ref.get(writers), 0);

          const fresh = yield* workflows.start("quota-wait", null, { idempotencyKey: "recovered" });
          const waiting = yield* workflows.waitFor(
            fresh.runId,
            (run) => run.waitReason !== undefined,
          );
          yield* Ref.set(capacity, true);
          const nextGeneration = waiting.waitReason!.generation;
          yield* Effect.all(
            [
              workflows.resume(fresh.runId, nextGeneration),
              workflows.resume(fresh.runId, nextGeneration),
            ],
            { concurrency: "unbounded" },
          );
          yield* workflows.waitFor(fresh.runId, (run) => run.status === "completed");
          assert.equal(yield* Ref.get(reads), 6);
          assert.equal(yield* Ref.get(writers), 1);
        }).pipe(Effect.ensuring(clock.open)),
        [definition],
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a weekly quota park past its absolute deadline waits for the operator", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    const weeklyReset = "1970-01-08T00:00:00.000Z";
    const definition = workflow("weekly-limit", { version: 1, payload: Schema.Null }, () =>
      Effect.as(
        quota.waitForAvailability("weekly", { generation: 0, turnResetAt: weeklyReset }),
        "rechecked",
      ),
    );
    const parked = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("weekly-limit", null, { idempotencyKey: "limit" });
        const run = yield* workflows.waitFor(runId, (value) => value.waitReason !== undefined);
        assert.isAtLeast(Date.parse(run.resumesAt!), Date.parse(weeklyReset));
        assert.isAtMost(Date.parse(run.resumesAt!), Date.parse(weeklyReset) + 60_000);
        return run;
      }),
      [definition],
    );
    yield* TestClock.adjust("9 days");
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const paused = yield* workflows.waitFor(parked.runId, (value) => value.status === "paused");
        assert.isNull(paused.resumesAt);
        assert.isNull(paused.result);
        assert.isUndefined(paused.waitReason);
        yield* workflows.resume(parked.runId, parked.waitReason!.generation);
        assert.equal((yield* workflows.get(parked.runId)).run.status, "paused");
      }),
      [definition],
    );
    // Leave the receipt a crash between the operator's resume and engine delivery would leave.
    const recorded = yield* WorkflowStore.WorkflowStore.use((store) =>
      store.runUnpaused(parked.runId, undefined, true),
    ).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provide(database))), Effect.scoped);
    assert.isTrue(recorded);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const completed = yield* workflows.waitFor(parked.runId, status("completed"));
        assert.equal(completed.result, "rechecked");
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
