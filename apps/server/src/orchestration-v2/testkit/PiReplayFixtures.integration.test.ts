import { assert, describe, it } from "@effect/vitest";
import { PI_PROVIDER } from "@t3tools/provider-pi/server";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import { ChildProcess } from "effect/process";

import {
  PI_RPC_REPLAY_PROTOCOL,
  PiOrchestratorReplayHarness,
  PiReplayController,
} from "../Adapters/PiAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("Pi replay fixtures", () => {
  it.effect.each([true, false])("rebinds only RPC ids (exact UI reply: %s)", (exact) =>
    Effect.gen(function* () {
      const request = { type: "get_state", id: "t3-0" };
      const response = { type: "response", command: "get_state", id: "t3-0", success: true };
      const uiRequest = { type: "extension_ui_request", method: "confirm", id: request.id };
      const uiResponse = { type: "extension_ui_response", id: uiRequest.id, confirmed: true };
      const controller = new PiReplayController({
        provider: PI_PROVIDER,
        protocol: PI_RPC_REPLAY_PROTOCOL,
        version: "1",
        scenario: "RPC and UI ids overlap",
        entries: [
          { type: "expect_outbound", frame: { type: "process_start", args: [] } },
          { type: "expect_outbound", frame: request },
          { type: "emit_inbound", frame: response },
          { type: "emit_inbound", frame: uiRequest },
          { type: "expect_outbound", frame: uiResponse },
        ],
      });
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const process = controller.spawn(ChildProcess.make("pi", []), stdout);
      const replayId = "req-9";
      controller.receive(process, { ...request, id: replayId });
      const decoder = new TextDecoder();
      const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
      const read = Queue.take(stdout).pipe(Effect.flatMap((line) => decode(decoder.decode(line))));
      assert.deepEqual(yield* read, { ...response, id: replayId });
      assert.deepEqual(yield* read, uiRequest);
      controller.receive(process, exact ? uiResponse : { ...uiResponse, id: replayId });
      if (exact) controller.assertComplete();
      else assert.throws(() => controller.assertComplete(), /Pi replay frame mismatch/u);
    }),
  );

  itRunsReplayFixtures("pi", (input) =>
    runReplayFixture({ ...input, harness: PiOrchestratorReplayHarness }),
  );
});
