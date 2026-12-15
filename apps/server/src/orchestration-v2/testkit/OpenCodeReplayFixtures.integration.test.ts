import { describe, it } from "@effect/vitest";
import type { ProviderReplayEntry } from "@t3tools/contracts";
import { OPENCODE_PROVIDER, OPENCODE_SDK_PROTOCOL } from "@t3tools/provider-opencode/testing";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { expect } from "vite-plus/test";

import {
  OpenCodeOrchestratorReplayHarness,
  OpenCodeReplayController,
  OpenCodeReplayMismatchError,
} from "../Adapters/OpenCodeAdapterV2.testkit.ts";
import {
  OPENCODE2_HTTP_PROTOCOL,
  OpenCode2OrchestratorReplayHarness,
} from "../Adapters/OpenCode2AdapterV2.testkit.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  readReplayFixtureTranscript,
  runReplayFixture,
  type ReplayFixtureCase,
} from "./ProviderReplayFixtures.ts";

// OpenCode fixtures are recorded against either the v1 or the v2 HTTP protocol.
function runOpenCodeReplayFixture(input: ReplayFixtureCase) {
  return readReplayFixtureTranscript(input.driver.transcriptFile).pipe(
    Effect.flatMap((transcript) =>
      transcript.protocol === OPENCODE2_HTTP_PROTOCOL
        ? runReplayFixture({ ...input, harness: OpenCode2OrchestratorReplayHarness })
        : runReplayFixture({ ...input, harness: OpenCodeOrchestratorReplayHarness }),
    ),
  );
}

describe("OpenCode replay fixtures", () => {
  itRunsReplayFixtures("opencode", runOpenCodeReplayFixture);

  it.effect("reports the transport mismatch through provider-scope cleanup", () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("opencode_background_wake");
      const driver = fixture?.providers[0];
      expect(fixture).toBeDefined();
      expect(driver).toBeDefined();
      if (fixture === undefined || driver === undefined) return;
      const result = yield* runOpenCodeReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.map((entry, index) =>
            index === 0 && entry.type === "expect_outbound"
              ? { ...entry, frame: { type: "synthetic-mismatch" } }
              : entry,
          ),
        }),
      }).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(OpenCodeReplayMismatchError);
        expect(result.failure).toMatchObject({
          cursor: 0,
          expected: { type: "synthetic-mismatch" },
        });
      }
    }),
  );

  it("keeps the first mismatched request when session cleanup follows", async () => {
    const expected = { type: "session.children", input: { sessionID: "root" } };
    const replay = new OpenCodeReplayController({
      provider: OPENCODE_PROVIDER,
      protocol: OPENCODE_SDK_PROTOCOL,
      version: "1",
      scenario: "preflight",
      entries: [{ type: "expect_outbound", frame: expected }],
    });
    const actual = { type: "session.children", input: { sessionID: "other" } };
    const mismatch = { _tag: "OpenCodeReplayMismatchError", cursor: 0, expected, actual };
    await expect(replay.expectOutbound(actual)).rejects.toMatchObject(mismatch);
    await expect(
      replay.expectOutbound({ type: "session.abort", input: expected.input }),
    ).rejects.toMatchObject(mismatch);
  });

  it.effect.each(
    (
      [
        ["opencode2_subagent", "session.execution.started.2"],
        ["opencode2_background", "session.execution.started.3"],
      ] as const
    ).flatMap(([fixtureName, label]) => {
      const fixture = findReplayFixture(fixtureName);
      const provider = fixture?.providers[0];
      return fixture === undefined || provider === undefined
        ? []
        : [[fixtureName, label, fixture, provider] as const];
    }),
  )(
    "runs %s when %s is an execution start this build cannot decode",
    ([fixtureName, label, fixture, provider]) =>
      runOpenCodeReplayFixture({
        fixtureName,
        buildInput: fixture.buildInput,
        driver: provider,
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.map((entry) =>
            entry.type === "emit_inbound" && entry.label === label
              ? undecodableEvent(entry)
              : entry,
          ),
        }),
      }),
  );
});

function undecodableEvent(entry: ProviderReplayEntry): ProviderReplayEntry {
  if (entry.type !== "emit_inbound") return entry;
  const frame = entry.frame as { readonly event: Record<string, unknown> };
  return { ...entry, frame: { ...frame, event: { ...frame.event, durable: "not-an-envelope" } } };
}
