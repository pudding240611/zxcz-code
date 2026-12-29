import { assert, describe, it } from "@effect/vitest";
import { RunAttemptId, RunId, ThreadId } from "@t3tools/contracts";

import {
  DEFAULT_RUN_WATCHDOG_THRESHOLDS,
  evaluateRunWatchdog,
  type LiveRunWatchdogSnapshot,
  type RunWatchdogThresholds,
} from "./RunWatchdogPolicy.ts";

const THREAD_ID = ThreadId.make("thread-watchdog-policy");
const RUN_ID = RunId.make("run-watchdog-policy");

const THRESHOLDS: RunWatchdogThresholds = {
  ...DEFAULT_RUN_WATCHDOG_THRESHOLDS,
  startupTimeoutMs: 60_000,
  idleTimeoutMs: 120_000,
  maxRuntimeMs: 600_000,
  softProbeGraceMs: 30_000,
  hardStopGraceMs: 15_000,
  remoteJobLeaseStepMs: 60_000,
  remoteJobMaxHoldMs: 120_000,
  maxConsecutiveStallEpisodes: 3,
  stallEpisodeWindowMs: 600_000,
};

function makeSnapshot(overrides: Partial<LiveRunWatchdogSnapshot> = {}): LiveRunWatchdogSnapshot {
  return {
    threadId: THREAD_ID,
    runId: RUN_ID,
    runStatus: "running",
    startedAtMs: 0,
    hasFirstProgressEvent: true,
    lastProgressAtMs: 10_000,
    awaitingHuman: false,
    remoteActiveJobState: "inactive",
    upstreamPoolHealth: "healthy",
    ...overrides,
  };
}

describe("RunWatchdogPolicy", () => {
  it("triggers startup_timeout when no first event arrives within startupTimeoutMs", () => {
    const base = makeSnapshot({ hasFirstProgressEvent: false, lastProgressAtMs: 0 });
    const healthy = evaluateRunWatchdog({
      snapshot: base,
      nowMs: 59_999,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(healthy.action, { type: "noop", reason: "healthy" });

    const stalled = evaluateRunWatchdog({
      snapshot: base,
      trackState: healthy.nextState,
      nowMs: 60_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(stalled.action, {
      type: "soft_probe",
      stallReason: "startup_timeout",
    });
    assert.strictEqual(stalled.nextState.stage, "soft_probed");
  });

  it("escalates idle_timeout through soft_probe -> hard_stop -> stalled_terminal and resets on progress", () => {
    const snap = makeSnapshot({ lastProgressAtMs: 10_000 });

    const probe = evaluateRunWatchdog({
      snapshot: snap,
      nowMs: 130_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(probe.action, { type: "soft_probe", stallReason: "idle_timeout" });

    // Progress after soft_probe resets stage back to monitoring.
    const recovered = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 140_000 }),
      trackState: probe.nextState,
      nowMs: 145_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(recovered.action, { type: "noop", reason: "healthy" });
    assert.strictEqual(recovered.nextState.stage, "monitoring");

    // Without progress, escalates to hard_stop and then stalled_terminal.
    const waiting = evaluateRunWatchdog({
      snapshot: snap,
      trackState: probe.nextState,
      nowMs: 159_999,
      recentStallEpisodesCount: 2,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(waiting.action, { type: "noop", reason: "soft_probe_waiting" });

    const hardStop = evaluateRunWatchdog({
      snapshot: snap,
      trackState: waiting.nextState,
      nowMs: 160_000,
      recentStallEpisodesCount: 2,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(hardStop.action, { type: "hard_stop", stallReason: "idle_timeout" });
    assert.strictEqual(hardStop.nextState.stage, "hard_stopping");

    const terminal = evaluateRunWatchdog({
      snapshot: snap,
      trackState: hardStop.nextState,
      nowMs: 175_000,
      recentStallEpisodesCount: 2,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(terminal.action, {
      type: "mark_stalled_terminal",
      stallReason: "idle_timeout",
      loopCircuitTripped: true,
    });
    assert.strictEqual(terminal.nextState.stage, "stalled_terminal");

    // Subsequent sweeps are idempotent no-ops.
    const repeat = evaluateRunWatchdog({
      snapshot: snap,
      trackState: terminal.nextState,
      nowMs: 200_000,
      recentStallEpisodesCount: 3,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(repeat.action, { type: "noop", reason: "already_terminal" });
  });

  it("pauses idle and max_runtime timers while awaiting_human and does not false-kill on resume", () => {
    const paused1 = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, awaitingHuman: true }),
      nowMs: 50_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(paused1.action, { type: "noop", reason: "awaiting_human_paused" });

    // Even far past maxRuntimeMs, awaiting_human keeps the run paused.
    const paused2 = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, awaitingHuman: true }),
      trackState: paused1.nextState,
      nowMs: 1_000_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(paused2.action, { type: "noop", reason: "awaiting_human_paused" });

    // Resuming at 1_000_000 resets the idle baseline and deducts 950_000ms paused time.
    const resumed = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, awaitingHuman: false }),
      trackState: paused2.nextState,
      nowMs: 1_000_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(resumed.action, { type: "noop", reason: "healthy" });
    assert.strictEqual(resumed.nextState.pausedDurationMs, 950_000);

    // Still healthy 119_999ms after resume.
    const stillHealthy = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, awaitingHuman: false }),
      trackState: resumed.nextState,
      nowMs: 1_119_999,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(stillHealthy.action, { type: "noop", reason: "healthy" });

    // Triggers idle_timeout at 120_000ms after resume.
    const timedOut = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, awaitingHuman: false }),
      trackState: stillHealthy.nextState,
      nowMs: 1_120_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(timedOut.action, { type: "soft_probe", stallReason: "idle_timeout" });
  });

  it("extends bounded heldUntil lease for silent remote jobs and unknown probes", () => {
    const snap = makeSnapshot({ lastProgressAtMs: 10_000, remoteActiveJobState: "active" });

    const lease1 = evaluateRunWatchdog({
      snapshot: snap,
      nowMs: 130_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(lease1.action, {
      type: "extend_remote_hold",
      heldUntilMs: 190_000,
      reason: "remote_active_job",
    });

    const held = evaluateRunWatchdog({
      snapshot: snap,
      trackState: lease1.nextState,
      nowMs: 160_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(held.action, { type: "noop", reason: "remote_job_held" });

    // Unknown probe also gets bounded extension instead of immediate false-kill.
    const lease2 = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, remoteActiveJobState: "unknown" }),
      trackState: held.nextState,
      nowMs: 190_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(lease2.action, {
      type: "extend_remote_hold",
      heldUntilMs: 250_000,
      reason: "remote_probe_unknown",
    });

    // Once bounded max hold is exhausted, escalates to soft_probe.
    const exhausted = evaluateRunWatchdog({
      snapshot: snap,
      trackState: lease2.nextState,
      nowMs: 250_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(exhausted.action, {
      type: "soft_probe",
      stallReason: "idle_timeout",
    });
  });

  it("fixes max_runtime_exceeded escalation deadline even if progress arrives during grace", () => {
    const probe = evaluateRunWatchdog({
      snapshot: makeSnapshot({
        lastProgressAtMs: 595_000,
        remoteActiveJobState: "active",
      }),
      nowMs: 600_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(probe.action, {
      type: "soft_probe",
      stallReason: "max_runtime_exceeded",
    });

    // Progress at 615_000 does not reset max_runtime_exceeded back to monitoring.
    const midGrace = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 615_000 }),
      trackState: probe.nextState,
      nowMs: 620_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(midGrace.action, { type: "noop", reason: "soft_probe_waiting" });
    assert.strictEqual(midGrace.nextState.stage, "soft_probed");

    // Escalates deterministically at 630_000.
    const hardStop = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 625_000 }),
      trackState: midGrace.nextState,
      nowMs: 630_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(hardStop.action, {
      type: "hard_stop",
      stallReason: "max_runtime_exceeded",
    });
  });

  it("pauses hard_stop escalation while upstream pool is WL4 degraded or unknown", () => {
    const probe = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, upstreamPoolHealth: "degraded_wl4" }),
      nowMs: 130_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(probe.action, { type: "soft_probe", stallReason: "idle_timeout" });

    const pausedWl4 = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, upstreamPoolHealth: "degraded_wl4" }),
      trackState: probe.nextState,
      nowMs: 200_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(pausedWl4.action, { type: "noop", reason: "upstream_wl4_degraded" });

    const pausedUnknown = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, upstreamPoolHealth: "unknown" }),
      trackState: pausedWl4.nextState,
      nowMs: 202_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(pausedUnknown.action, {
      type: "noop",
      reason: "upstream_wl4_degraded",
    });

    const resumed = evaluateRunWatchdog({
      snapshot: makeSnapshot({ lastProgressAtMs: 10_000, upstreamPoolHealth: "healthy" }),
      trackState: pausedUnknown.nextState,
      nowMs: 205_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(resumed.action, { type: "hard_stop", stallReason: "idle_timeout" });
  });

  it("resets hard_stopping state when a run switches to a new activeAttemptId", () => {
    const attempt1 = RunAttemptId.make("attempt-1");
    const attempt2 = RunAttemptId.make("attempt-2");
    const probe = evaluateRunWatchdog({
      snapshot: makeSnapshot({ activeAttemptId: attempt1, lastProgressAtMs: 10_000 }),
      nowMs: 130_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    const hardStop = evaluateRunWatchdog({
      snapshot: makeSnapshot({ activeAttemptId: attempt1, lastProgressAtMs: 10_000 }),
      trackState: probe.nextState,
      nowMs: 160_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.strictEqual(hardStop.nextState.stage, "hard_stopping");

    // Replacing attempt1 with attempt2 resets watchdog state rather than terminalizing attempt2.
    const replaced = evaluateRunWatchdog({
      snapshot: makeSnapshot({ activeAttemptId: attempt2, lastProgressAtMs: 165_000 }),
      trackState: hardStop.nextState,
      nowMs: 175_000,
      recentStallEpisodesCount: 0,
      thresholds: THRESHOLDS,
    });
    assert.deepStrictEqual(replaced.action, { type: "noop", reason: "healthy" });
    assert.strictEqual(replaced.nextState.stage, "monitoring");
    assert.strictEqual(replaced.nextState.trackedAttemptId, attempt2);
  });
});
