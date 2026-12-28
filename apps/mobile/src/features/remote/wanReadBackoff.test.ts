import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../lib/clock", () => ({
  useDeadlinePassed: () => false,
}));

import {
  computeWanBackoffDelayMs,
  INITIAL_WAN_READ_BACKOFF_STATE,
  isTransientWanReadError,
  recordWanReadFailure,
  remainingWanBackoffSeconds,
  WAN_READ_BACKOFF_BASE_MS,
  WAN_READ_BACKOFF_MAX_MS,
} from "./wanReadBackoff";

describe("wanReadBackoff", () => {
  it("identifies transient WAN and remote runner read errors", () => {
    expect(isTransientWanReadError("Request timed out after 15s")).toBe(true);
    expect(isTransientWanReadError("Remote runner unavailable (503)")).toBe(true);
    expect(isTransientWanReadError("ECONNRESET while reading git diff")).toBe(true);
    expect(isTransientWanReadError("Permission denied")).toBe(false);
    expect(isTransientWanReadError("File not found")).toBe(false);
    expect(isTransientWanReadError(null)).toBe(false);
  });

  it("applies exponential backoff capped at 30 seconds", () => {
    expect(computeWanBackoffDelayMs(0)).toBe(0);
    expect(computeWanBackoffDelayMs(1)).toBe(WAN_READ_BACKOFF_BASE_MS);
    expect(computeWanBackoffDelayMs(2)).toBe(6_000);
    expect(computeWanBackoffDelayMs(3)).toBe(12_000);
    expect(computeWanBackoffDelayMs(4)).toBe(24_000);
    expect(computeWanBackoffDelayMs(5)).toBe(WAN_READ_BACKOFF_MAX_MS);
    expect(computeWanBackoffDelayMs(8)).toBe(WAN_READ_BACKOFF_MAX_MS);
  });

  it("tracks consecutive failures and remaining seconds", () => {
    const first = recordWanReadFailure(INITIAL_WAN_READ_BACKOFF_STATE, 1_000);
    expect(first).toEqual({
      consecutiveFailures: 1,
      delaySeconds: 3,
      retryAfterMs: 4_000,
    });
    expect(remainingWanBackoffSeconds(first, 2_500)).toBe(2);
    expect(remainingWanBackoffSeconds(first, 4_500)).toBe(0);

    const second = recordWanReadFailure(first, 4_500);
    expect(second).toEqual({
      consecutiveFailures: 2,
      delaySeconds: 6,
      retryAfterMs: 10_500,
    });
  });
});
