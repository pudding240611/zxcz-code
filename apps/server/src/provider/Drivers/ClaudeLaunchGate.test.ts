import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import { makeClaudeLaunchGate, type ClaudeLaunchGateClock } from "./ClaudeLaunchGate.ts";

const testClockAdapter: ClaudeLaunchGateClock = {
  nowMillis: Clock.currentTimeMillis,
  sleep: (ms) => Effect.sleep(Duration.millis(ms)),
};

describe("ClaudeLaunchGate", () => {
  it.effect("staggers 3 concurrent launches by at least graceMs using an injected fake clock", () =>
    Effect.gen(function* () {
      const graceMs = 250;
      const gate = yield* makeClaudeLaunchGate({ graceMs, clock: testClockAdapter });
      const timestamps: Array<number> = [];

      const launch = gate.withGate(
        Effect.gen(function* () {
          timestamps.push(yield* Clock.currentTimeMillis);
        }),
      );

      const f1 = yield* Effect.forkChild(launch);
      const f2 = yield* Effect.forkChild(launch);
      const f3 = yield* Effect.forkChild(launch);

      yield* TestClock.adjust("0 millis");
      yield* TestClock.adjust("250 millis");
      yield* TestClock.adjust("250 millis");

      yield* Fiber.join(f1);
      yield* Fiber.join(f2);
      yield* Fiber.join(f3);

      expect(timestamps).toHaveLength(3);
      expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(graceMs);
      expect(timestamps[2]! - timestamps[1]!).toBeGreaterThanOrEqual(graceMs);
    }),
  );

  it.effect("releases the gate cleanly when a waiting fiber is interrupted", () =>
    Effect.gen(function* () {
      const graceMs = 300;
      const gate = yield* makeClaudeLaunchGate({ graceMs, clock: testClockAdapter });
      const timestamps: Array<number> = [];

      const launch = gate.withGate(
        Effect.gen(function* () {
          timestamps.push(yield* Clock.currentTimeMillis);
        }),
      );

      yield* launch;
      expect(timestamps).toEqual([0]);

      const interruptedFiber = yield* Effect.forkChild(launch);
      yield* TestClock.adjust("100 millis");
      yield* Fiber.interrupt(interruptedFiber);

      const thirdFiber = yield* Effect.forkChild(launch);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(thirdFiber);

      expect(timestamps).toHaveLength(2);
      expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(graceMs);
    }),
  );

  it.effect(
    "does not deadlock under TestClock when using the default wall-clock implementation",
    () =>
      Effect.gen(function* () {
        const gate = yield* makeClaudeLaunchGate({ graceMs: 5 });
        let count = 0;
        yield* gate.withGate(
          Effect.sync(() => {
            count += 1;
          }),
        );
        yield* gate.withGate(
          Effect.sync(() => {
            count += 1;
          }),
        );
        expect(count).toBe(2);
      }),
  );
});
