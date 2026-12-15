import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import { OPENCODE_PROVIDER, OPENCODE_SDK_PROTOCOL } from "@t3tools/provider-opencode/testing";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import {
  OpenCodeReplayController,
  OpenCodeReplayMismatchError,
} from "../Adapters/OpenCodeAdapterV2.testkit.ts";
import { OrchestratorProjectionError, OrchestratorV2 } from "../Orchestrator.ts";
import {
  OrchestratorV2ScenarioStepError,
  runOrchestratorV2Scenario,
} from "./OrchestratorScenario.ts";

const isOpenCodeReplayMismatchError = Schema.is(OpenCodeReplayMismatchError);
const threadId = ThreadId.make("replay-thread");
const runId = RunId.make("replay-run");

it.effect.each([
  { type: "await_run_status", threadId, runId, status: "completed" },
  { type: "await_run_steerable", threadId, runId },
  { type: "respond_to_next_runtime_request", threadId, commandId: CommandId.make("reply") },
] as const)("returns the original mismatch from a waiting scenario ($type)", (step) =>
  Effect.gen(function* () {
    const gate = makeProviderReplayGate([]);
    const expected = { type: "session.children", input: { sessionID: "root" } };
    const actual = { type: "session.children", input: { sessionID: "other" } };
    const replay = new OpenCodeReplayController(
      {
        provider: OPENCODE_PROVIDER,
        protocol: OPENCODE_SDK_PROTOCOL,
        version: "1",
        scenario: "bad-frame",
        entries: [{ type: "expect_outbound", frame: expected }],
      },
      gate,
    );
    const mismatch = yield* Effect.tryPromise({
      try: () => replay.expectOutbound(actual),
      catch: (cause) => {
        if (isOpenCodeReplayMismatchError(cause)) return cause;
        throw cause;
      },
    }).pipe(Effect.flip);
    assert.instanceOf(mismatch, OpenCodeReplayMismatchError);
    assert.deepInclude(mismatch, { cursor: 0, expected, actual });
    gate.recordFailure(
      new OpenCodeReplayMismatchError({
        scenario: "cleanup",
        cursor: 1,
        expected: null,
        actual: null,
      }),
    );

    const orchestrator = Layer.mock(OrchestratorV2)({
      getThreadProjection: () =>
        Effect.fail(
          new OrchestratorProjectionError({
            threadId,
            cause: new Error("scenario read a projection after the recorded mismatch"),
          }),
        ),
      streamStoredEvents: Stream.empty,
    });
    const result = yield* runOrchestratorV2Scenario(
      { name: "bad-frame", commands: [], steps: [step] },
      { replayGate: gate },
    ).pipe(Effect.provide(orchestrator), Effect.result);

    assert.isTrue(Result.isFailure(result));
    if (Result.isFailure(result)) assert.strictEqual(result.failure, mismatch);
  }),
);

it.effect.each([
  { replayAfterSequence: 0, errorThreadId: threadId, expectsSessionFailure: true },
  { replayAfterSequence: 1, errorThreadId: threadId, expectsSessionFailure: false },
  {
    replayAfterSequence: 0,
    errorThreadId: ThreadId.make("other-thread"),
    expectsSessionFailure: false,
  },
])(
  "only reports current failures for the waiting thread ($replayAfterSequence, $errorThreadId)",
  ({ replayAfterSequence, errorThreadId, expectsSessionFailure }) =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const reached = Promise.withResolvers<boolean>();
      const gate = {
        ...makeProviderReplayGate(["held"]),
        waitForReached: () => {
          Deferred.doneUnsafe(waiting, Effect.void);
          return reached.promise;
        },
      };
      const now = DateTime.makeUnsafe(0);
      const providerInstanceId = ProviderInstanceId.make("codex");
      const lastError = "synthetic provider event stream failed";
      const failureEvent: OrchestrationV2StoredEvent = {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("provider-session-failed"),
          type: "provider-session.updated",
          threadId: errorThreadId,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: ProviderSessionId.make("replay-session"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId,
            status: "error",
            lastError,
            cwd: "/replay",
            model: null,
            capabilities: CodexProviderCapabilitiesV2,
            extensionStatuses: [],
            createdAt: now,
            updatedAt: now,
          },
        },
      };
      const result = yield* runOrchestratorV2Scenario(
        {
          name: "broken-session",
          commands: [],
          projectionThreadIds: [threadId],
          steps: [{ type: "release_replay_gate", label: "held" }],
        },
        { replayGate: gate, replayAfterSequence },
      ).pipe(
        Effect.provide(
          Layer.mock(OrchestratorV2)({
            streamStoredEvents: Stream.fromEffect(
              Deferred.await(waiting).pipe(Effect.as(failureEvent)),
            ).pipe(Stream.onEnd(Effect.sync(() => reached.resolve(false)))),
          }),
        ),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        if (expectsSessionFailure) assert.equal(result.failure.message, lastError);
        else assert.instanceOf(result.failure, OrchestratorV2ScenarioStepError);
      }
    }),
);
