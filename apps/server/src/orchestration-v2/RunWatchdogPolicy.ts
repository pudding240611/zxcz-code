import type { RunAttemptId, RunId, ThreadId } from "@t3tools/contracts";

export type StallReason = "startup_timeout" | "idle_timeout" | "max_runtime_exceeded";

export type RemoteJobProbeState = "active" | "inactive" | "unknown";

export type UpstreamPoolHealth = "healthy" | "degraded_wl4" | "unknown";

type WatchdogStage = "monitoring" | "soft_probed" | "hard_stopping" | "stalled_terminal";

export interface RunWatchdogThresholds {
  readonly startupTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly maxRuntimeMs: number;
  readonly softProbeGraceMs: number;
  readonly hardStopGraceMs: number;
  readonly remoteJobLeaseStepMs: number;
  readonly remoteJobMaxHoldMs: number;
  readonly maxConsecutiveStallEpisodes: number;
  readonly stallEpisodeWindowMs: number;
}

export const DEFAULT_RUN_WATCHDOG_THRESHOLDS: RunWatchdogThresholds = {
  startupTimeoutMs: 90_000,
  idleTimeoutMs: 10 * 60_000,
  maxRuntimeMs: 60 * 60_000,
  softProbeGraceMs: 60_000,
  hardStopGraceMs: 30_000,
  remoteJobLeaseStepMs: 3 * 60_000,
  remoteJobMaxHoldMs: 30 * 60_000,
  maxConsecutiveStallEpisodes: 3,
  stallEpisodeWindowMs: 30 * 60_000,
};

export interface LiveRunWatchdogSnapshot {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly activeAttemptId?: RunAttemptId | null | undefined;
  readonly runStatus: "preparing" | "starting" | "running";
  readonly startedAtMs: number;
  readonly attemptStartedAtMs?: number | null | undefined;
  readonly hasFirstProgressEvent: boolean;
  readonly lastProgressAtMs: number;
  readonly awaitingHuman: boolean;
  readonly remoteActiveJobState: RemoteJobProbeState;
  readonly upstreamPoolHealth: UpstreamPoolHealth;
}

export interface RunWatchdogTrackState {
  readonly runId: RunId;
  readonly trackedAttemptId: RunAttemptId | null;
  readonly trackedAttemptObservedAtMs: number;
  readonly stage: WatchdogStage;
  readonly pausedDurationMs: number;
  readonly awaitingHumanSinceMs: number | null;
  readonly lastResumedFromHumanAtMs: number | null;
  readonly remoteHeldUntilMs: number | null;
  readonly remoteHoldStartedAtMs: number | null;
  readonly softProbedAtMs: number | null;
  readonly softProbedProgressAtMs: number | null;
  readonly hardStopStartedAtMs: number | null;
  readonly stallReason: StallReason | null;
}

type WatchdogAction =
  | {
      readonly type: "noop";
      readonly reason:
        | "healthy"
        | "awaiting_human_paused"
        | "remote_job_held"
        | "soft_probe_waiting"
        | "hard_stop_waiting"
        | "upstream_wl4_degraded"
        | "already_terminal";
    }
  | {
      readonly type: "extend_remote_hold";
      readonly heldUntilMs: number;
      readonly reason: "remote_active_job" | "remote_probe_unknown";
    }
  | {
      readonly type: "soft_probe";
      readonly stallReason: StallReason;
    }
  | {
      readonly type: "hard_stop";
      readonly stallReason: StallReason;
    }
  | {
      readonly type: "mark_stalled_terminal";
      readonly stallReason: StallReason;
      readonly loopCircuitTripped: boolean;
    };

export interface RunWatchdogDecision {
  readonly nextState: RunWatchdogTrackState;
  readonly action: WatchdogAction;
}

function initialRunWatchdogTrackState(
  runId: RunId,
  trackedAttemptId: RunAttemptId | null,
  observedAtMs: number,
): RunWatchdogTrackState {
  return {
    runId,
    trackedAttemptId,
    trackedAttemptObservedAtMs: observedAtMs,
    stage: "monitoring",
    pausedDurationMs: 0,
    awaitingHumanSinceMs: null,
    lastResumedFromHumanAtMs: null,
    remoteHeldUntilMs: null,
    remoteHoldStartedAtMs: null,
    softProbedAtMs: null,
    softProbedProgressAtMs: null,
    hardStopStartedAtMs: null,
    stallReason: null,
  };
}

function detectStallReason(input: {
  readonly snapshot: LiveRunWatchdogSnapshot;
  readonly trackedAttemptObservedAtMs: number;
  readonly pausedDurationMs: number;
  readonly lastResumedFromHumanAtMs: number | null;
  readonly nowMs: number;
  readonly thresholds: RunWatchdogThresholds;
}): StallReason | null {
  const {
    snapshot,
    trackedAttemptObservedAtMs,
    pausedDurationMs,
    lastResumedFromHumanAtMs,
    nowMs,
    thresholds,
  } = input;
  const attemptStartedAtMs =
    snapshot.attemptStartedAtMs === undefined
      ? snapshot.startedAtMs
      : (snapshot.attemptStartedAtMs ?? trackedAttemptObservedAtMs);
  const totalActiveRuntimeMs = Math.max(0, nowMs - snapshot.startedAtMs - pausedDurationMs);
  if (totalActiveRuntimeMs >= thresholds.maxRuntimeMs) {
    return "max_runtime_exceeded";
  }
  if (!snapshot.hasFirstProgressEvent) {
    const startupElapsedMs = Math.max(0, nowMs - attemptStartedAtMs - pausedDurationMs);
    if (startupElapsedMs >= thresholds.startupTimeoutMs) {
      return "startup_timeout";
    }
    return null;
  }
  const idleBaselineMs = Math.max(
    attemptStartedAtMs,
    snapshot.lastProgressAtMs,
    lastResumedFromHumanAtMs ?? 0,
  );
  const idleElapsedMs = Math.max(0, nowMs - idleBaselineMs);
  if (idleElapsedMs >= thresholds.idleTimeoutMs) {
    return "idle_timeout";
  }
  return null;
}

function tryExtendRemoteHold(input: {
  readonly snapshot: LiveRunWatchdogSnapshot;
  readonly state: RunWatchdogTrackState;
  readonly nowMs: number;
  readonly thresholds: RunWatchdogThresholds;
}): RunWatchdogDecision | null {
  const { snapshot, state, nowMs, thresholds } = input;
  if (snapshot.remoteActiveJobState === "inactive") return null;

  const runtimeCeilingMs = snapshot.startedAtMs + state.pausedDurationMs + thresholds.maxRuntimeMs;
  if (nowMs >= runtimeCeilingMs) return null;

  if (state.remoteHeldUntilMs !== null && nowMs < state.remoteHeldUntilMs) {
    return {
      nextState: {
        ...state,
        stage: "monitoring",
        softProbedAtMs: null,
        softProbedProgressAtMs: null,
        stallReason: null,
      },
      action: { type: "noop", reason: "remote_job_held" },
    };
  }

  const holdStartMs = state.remoteHoldStartedAtMs ?? nowMs;
  const maxHoldUntilMs = Math.min(holdStartMs + thresholds.remoteJobMaxHoldMs, runtimeCeilingMs);
  if (nowMs >= maxHoldUntilMs) return null;

  const nextHeldUntilMs = Math.min(nowMs + thresholds.remoteJobLeaseStepMs, maxHoldUntilMs);
  if (nextHeldUntilMs <= nowMs) return null;

  return {
    nextState: {
      ...state,
      stage: "monitoring",
      softProbedAtMs: null,
      softProbedProgressAtMs: null,
      stallReason: null,
      remoteHoldStartedAtMs: holdStartMs,
      remoteHeldUntilMs: nextHeldUntilMs,
    },
    action: {
      type: "extend_remote_hold",
      heldUntilMs: nextHeldUntilMs,
      reason:
        snapshot.remoteActiveJobState === "unknown" ? "remote_probe_unknown" : "remote_active_job",
    },
  };
}

export function evaluateRunWatchdog(input: {
  readonly snapshot: LiveRunWatchdogSnapshot;
  readonly trackState?: RunWatchdogTrackState | undefined;
  readonly nowMs: number;
  readonly recentStallEpisodesCount: number;
  readonly thresholds?: RunWatchdogThresholds | undefined;
}): RunWatchdogDecision {
  const thresholds = input.thresholds ?? DEFAULT_RUN_WATCHDOG_THRESHOLDS;
  const { snapshot, nowMs, recentStallEpisodesCount } = input;
  const currentAttemptId = snapshot.activeAttemptId ?? null;
  let state =
    input.trackState !== undefined && input.trackState.trackedAttemptId === currentAttemptId
      ? input.trackState
      : initialRunWatchdogTrackState(snapshot.runId, currentAttemptId, nowMs);

  if (state.stage === "stalled_terminal") {
    return { nextState: state, action: { type: "noop", reason: "already_terminal" } };
  }

  // Redline 1: awaiting human approval or input pauses all stages, including hard_stopping grace.
  if (snapshot.awaitingHuman) {
    const awaitingHumanSinceMs = state.awaitingHumanSinceMs ?? nowMs;
    return {
      nextState: {
        ...state,
        stage: "monitoring",
        awaitingHumanSinceMs,
        softProbedAtMs: null,
        softProbedProgressAtMs: null,
        hardStopStartedAtMs: null,
        stallReason: null,
      },
      action: { type: "noop", reason: "awaiting_human_paused" },
    };
  }

  if (state.stage === "hard_stopping") {
    const hardStopStartedAtMs = state.hardStopStartedAtMs ?? nowMs;
    if (nowMs - hardStopStartedAtMs < thresholds.hardStopGraceMs) {
      return { nextState: state, action: { type: "noop", reason: "hard_stop_waiting" } };
    }
    const stallReason = state.stallReason ?? "idle_timeout";
    const loopCircuitTripped =
      recentStallEpisodesCount + 1 >= thresholds.maxConsecutiveStallEpisodes;
    return {
      nextState: {
        ...state,
        stage: "stalled_terminal",
        stallReason,
      },
      action: {
        type: "mark_stalled_terminal",
        stallReason,
        loopCircuitTripped,
      },
    };
  }

  if (state.awaitingHumanSinceMs !== null) {
    const pausedDeltaMs = Math.max(0, nowMs - state.awaitingHumanSinceMs);
    state = {
      ...state,
      pausedDurationMs: state.pausedDurationMs + pausedDeltaMs,
      awaitingHumanSinceMs: null,
      lastResumedFromHumanAtMs: nowMs,
    };
  }

  // Progress after a soft probe resets monitoring except when max_runtime_exceeded already fired.
  if (
    state.stage === "soft_probed" &&
    state.stallReason !== "max_runtime_exceeded" &&
    snapshot.lastProgressAtMs > (state.softProbedProgressAtMs ?? 0)
  ) {
    state = {
      ...state,
      stage: "monitoring",
      softProbedAtMs: null,
      softProbedProgressAtMs: null,
      stallReason: null,
    };
  }

  if (state.stage === "soft_probed") {
    const stallReason = state.stallReason ?? "idle_timeout";
    if (stallReason !== "max_runtime_exceeded") {
      const holdDecision = tryExtendRemoteHold({ snapshot, state, nowMs, thresholds });
      if (holdDecision !== null) return holdDecision;
    }

    const softProbedAtMs = state.softProbedAtMs ?? nowMs;
    if (nowMs - softProbedAtMs < thresholds.softProbeGraceMs) {
      return { nextState: state, action: { type: "noop", reason: "soft_probe_waiting" } };
    }

    if (snapshot.upstreamPoolHealth !== "healthy") {
      return { nextState: state, action: { type: "noop", reason: "upstream_wl4_degraded" } };
    }

    return {
      nextState: {
        ...state,
        stage: "hard_stopping",
        hardStopStartedAtMs: nowMs,
        stallReason,
      },
      action: {
        type: "hard_stop",
        stallReason,
      },
    };
  }

  const stallReason = detectStallReason({
    snapshot,
    trackedAttemptObservedAtMs: state.trackedAttemptObservedAtMs,
    pausedDurationMs: state.pausedDurationMs,
    lastResumedFromHumanAtMs: state.lastResumedFromHumanAtMs,
    nowMs,
    thresholds,
  });

  if (stallReason === null) {
    return { nextState: state, action: { type: "noop", reason: "healthy" } };
  }

  // Redline 2: silent remote builds/tests (or unknown probe failures) get bounded lease extensions.
  if (stallReason !== "max_runtime_exceeded") {
    const holdDecision = tryExtendRemoteHold({ snapshot, state, nowMs, thresholds });
    if (holdDecision !== null) return holdDecision;
  }

  return {
    nextState: {
      ...state,
      stage: "soft_probed",
      softProbedAtMs: nowMs,
      softProbedProgressAtMs: snapshot.lastProgressAtMs,
      stallReason,
    },
    action: {
      type: "soft_probe",
      stallReason,
    },
  };
}
