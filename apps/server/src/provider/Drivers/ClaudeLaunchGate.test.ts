import { it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import { makeClaudeLaunchGate } from "./ClaudeLaunchGate.ts";

describe("ClaudeLaunchGate", () => {
  it.effect("staggers 3 concurrent launches by at least graceMs using TestClock", () =>
    Effect.gen(function* () {
      const graceMs = 250;
      const gate = yield* makeClaudeLaunchGate({ graceMs });
      const timestamps: Array<number> = [];

      const launch = gate.withGate(
        Effect.gen(function* () {
          timestamps.push(yield* Clock.currentTimeMillis);
        }),
      );

      const f1 = yield* Effect.forkChild(launch);
      const f2 = yield* Effect.forkChild(launch);
      const f3 = yield* Effect.forkChild(launch);

      // Advance TestClock in steps so each staggered launch completes with zero real sleep.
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
      const gate = yield* makeClaudeLaunchGate({ graceMs });
      const timestamps: Array<number> = [];

      const launch = gate.withGate(
        Effect.gen(function* () {
          timestamps.push(yield* Clock.currentTimeMillis);
        }),
      );

      // First launch succeeds immediately at t=0.
      yield* launch;
      expect(timestamps).toEqual([0]);

      // Second launch starts waiting for the 300ms stagger window, then gets interrupted at t=100ms.
      const interruptedFiber = yield* Effect.forkChild(launch);
      yield* TestClock.adjust("100 millis");
      yield* Fiber.interrupt(interruptedFiber);

      // Third launch must NOT deadlock and must still respect >= 300ms since t=0.
      const thirdFiber = yield* Effect.forkChild(launch);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(thirdFiber);

      expect(timestamps).toHaveLength(2);
      expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(graceMs);
    }),
  );
});
