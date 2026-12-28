import { useState } from "react";

import { useDeadlinePassed } from "../../lib/clock";

export const WAN_READ_BACKOFF_BASE_MS = 3_000;
export const WAN_READ_BACKOFF_MAX_MS = 30_000;

export interface WanReadBackoffState {
  readonly consecutiveFailures: number;
  readonly delaySeconds: number;
  readonly retryAfterMs: number | null;
}

export const INITIAL_WAN_READ_BACKOFF_STATE: WanReadBackoffState = {
  consecutiveFailures: 0,
  delaySeconds: 0,
  retryAfterMs: null,
};

const TRANSIENT_WAN_ERROR_PATTERN =
  /\b(?:timeout|timed out|etimedout|econnreset|econnrefused|ehostunreach|enetunreach|enotfound|fetch failed|network|offline|disconnected|connection closed|socket hang up|runner unavailable|remote runner|upstream|bad gateway|service unavailable|gateway timeout|502|503|504)\b/i;

export function isTransientWanReadError(message: string | null | undefined): boolean {
  if (!message) return false;
  return TRANSIENT_WAN_ERROR_PATTERN.test(message);
}

export function computeWanBackoffDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  const exponent = Math.min(consecutiveFailures - 1, 6);
  return Math.min(WAN_READ_BACKOFF_MAX_MS, WAN_READ_BACKOFF_BASE_MS * 2 ** exponent);
}

export function recordWanReadFailure(
  previous: WanReadBackoffState,
  nowMs: number,
): WanReadBackoffState {
  const consecutiveFailures = previous.consecutiveFailures + 1;
  const delayMs = computeWanBackoffDelayMs(consecutiveFailures);
  return {
    consecutiveFailures,
    delaySeconds: Math.max(1, Math.ceil(delayMs / 1000)),
    retryAfterMs: nowMs + delayMs,
  };
}

export function remainingWanBackoffSeconds(state: WanReadBackoffState, nowMs: number): number {
  if (state.retryAfterMs === null) return 0;
  return Math.max(0, Math.ceil((state.retryAfterMs - nowMs) / 1000));
}

export function useWanReadBackoff(input: {
  readonly enabled: boolean;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly scopeKey: string;
}) {
  const isTransientError = input.enabled && isTransientWanReadError(input.error);
  const [tracked, setTracked] = useState<{
    readonly scopeKey: string;
    readonly lastError: string | null;
    readonly state: WanReadBackoffState;
  }>({
    scopeKey: input.scopeKey,
    lastError: null,
    state: INITIAL_WAN_READ_BACKOFF_STATE,
  });

  if (tracked.scopeKey !== input.scopeKey) {
    setTracked({
      scopeKey: input.scopeKey,
      lastError: null,
      state: INITIAL_WAN_READ_BACKOFF_STATE,
    });
  } else if (input.error === null && !input.isPending && tracked.state.consecutiveFailures > 0) {
    setTracked({
      scopeKey: input.scopeKey,
      lastError: null,
      state: INITIAL_WAN_READ_BACKOFF_STATE,
    });
  } else if (isTransientError && input.error !== tracked.lastError) {
    setTracked((current) => ({
      scopeKey: input.scopeKey,
      lastError: input.error,
      state: recordWanReadFailure(current.state, Date.now()),
    }));
  } else if (!isTransientError && tracked.lastError !== null) {
    setTracked((current) => ({
      ...current,
      lastError: null,
    }));
  }

  const deadlinePassed = useDeadlinePassed(tracked.state.retryAfterMs);
  const isBackoffActive =
    isTransientError && tracked.state.retryAfterMs !== null && !deadlinePassed;

  const clearBackoff = () => {
    setTracked({
      scopeKey: input.scopeKey,
      lastError: null,
      state: INITIAL_WAN_READ_BACKOFF_STATE,
    });
  };

  return {
    isTransientError,
    isBackoffActive,
    backoffDelaySeconds: isBackoffActive ? tracked.state.delaySeconds : 0,
    consecutiveFailures: tracked.state.consecutiveFailures,
    clearBackoff,
  };
}
