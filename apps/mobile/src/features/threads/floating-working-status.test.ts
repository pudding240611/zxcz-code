import { describe, expect, it, vi } from "vite-plus/test";

import {
  clearManualReconnectCooldown,
  connectionFloatingStatus,
  connectionRetryLabel,
  MANUAL_RECONNECT_COOLDOWN_MS,
  runGuardedManualRetry,
  shouldSkipManualRetry,
  tryClaimManualReconnect,
} from "./floating-working-status";

describe("floating-working-status", () => {
  it("keeps the floating pill hidden during brief reconnects without a delayed error", () => {
    const onReconnect = vi.fn();
    expect(
      connectionFloatingStatus({
        connectionError: null,
        connectionState: "reconnecting",
        environmentLabel: "VPS",
        onReconnect,
      }),
    ).toBeNull();
    expect(
      connectionFloatingStatus({
        connectionError: null,
        connectionState: "connecting",
        environmentLabel: "VPS",
        onReconnect,
      }),
    ).toBeNull();
    expect(
      connectionFloatingStatus({
        connectionError: null,
        connectionState: "connected",
        environmentLabel: "VPS",
        onReconnect,
      }),
    ).toBeNull();
  });

  it("surfaces a tappable reconnecting pill with a Retry now action during WAN backoff", () => {
    const onReconnect = vi.fn();
    const status = connectionFloatingStatus({
      connectionError: "Timed out connecting to VPS",
      connectionState: "reconnecting",
      environmentLabel: "VPS",
      onReconnect,
    });

    expect(status).toEqual({
      kind: "connection",
      reconnecting: true,
      label: "Reconnecting…",
      action: {
        label: "Retry now",
        accessibilityLabel: "Reconnect environment",
        disabled: false,
        onPress: onReconnect,
      },
      onPress: onReconnect,
    });

    if (status?.kind === "connection") {
      status.action?.onPress();
      status.onPress?.();
    }
    expect(onReconnect).toHaveBeenCalledTimes(2);
  });

  it("hides the reconnecting pill while awaiting device approval and disables retry during cooldown", () => {
    const onReconnect = vi.fn();
    expect(
      connectionFloatingStatus({
        connectionError: "Awaiting approval",
        connectionState: "reconnecting",
        connectionAwaitingApproval: true,
        environmentLabel: "VPS",
        onReconnect,
      }),
    ).toBeNull();

    const cooledDown = connectionFloatingStatus({
      connectionError: "Timed out",
      connectionState: "reconnecting",
      retryDisabled: true,
      environmentLabel: "VPS",
      onReconnect,
    });
    expect(cooledDown).toMatchObject({
      kind: "connection",
      reconnecting: true,
      action: { disabled: true },
    });
    expect(cooledDown?.kind === "connection" ? cooledDown.onPress : null).toBeUndefined();
  });

  it("formats hard disconnect states as tappable connection statuses", () => {
    const onReconnect = vi.fn();
    expect(
      connectionFloatingStatus({
        connectionError: null,
        connectionState: "offline",
        environmentLabel: "VPS",
        onReconnect,
      }),
    ).toMatchObject({ kind: "connection", label: "You are offline" });

    expect(
      connectionFloatingStatus({
        connectionError: "502 Bad Gateway",
        connectionState: "error",
        environmentLabel: "VPS",
        onReconnect,
      }),
    ).toMatchObject({
      kind: "connection",
      label: "Failed to connect to VPS: 502 Bad Gateway",
    });

    expect(
      connectionFloatingStatus({
        connectionError: null,
        connectionState: "available",
        environmentLabel: "VPS",
        onReconnect,
      }),
    ).toMatchObject({
      kind: "connection",
      label: "VPS is not connected",
    });
  });

  it("formats header retry labels for reconnecting and approval states", () => {
    expect(
      connectionRetryLabel({
        connectionError: null,
        connectionState: "reconnecting",
      }),
    ).toBe("Reconnecting…");
    expect(
      connectionRetryLabel({
        connectionError: "Timed out",
        connectionState: "reconnecting",
      }),
    ).toBe("Retrying connection…");
    expect(
      connectionRetryLabel({
        connectionError: null,
        connectionState: "reconnecting",
        connectionAwaitingApproval: true,
      }),
    ).toBe("Awaiting device approval");
  });

  it("synchronously deduplicates rapid manual reconnect taps within the cooldown window", () => {
    clearManualReconnectCooldown("env-1");
    expect(tryClaimManualReconnect("env-1", 10_000)).toBe(true);
    expect(tryClaimManualReconnect("env-1", 10_000)).toBe(false);
    expect(tryClaimManualReconnect("env-1", 10_000 + MANUAL_RECONNECT_COOLDOWN_MS - 1)).toBe(false);
    expect(tryClaimManualReconnect("env-1", 10_000 + MANUAL_RECONNECT_COOLDOWN_MS)).toBe(true);
    clearManualReconnectCooldown("env-1");
    expect(tryClaimManualReconnect("env-1", 10_000 + MANUAL_RECONNECT_COOLDOWN_MS)).toBe(true);
  });

  it("skips manual retry when live supervisor phase has already entered connecting or approval-pending", () => {
    clearManualReconnectCooldown("env-live");
    const retry = vi.fn();
    let reads = 0;
    const dispatchedWhileConnecting = runGuardedManualRetry({
      environmentId: "env-live",
      nowMs: 20_000,
      // Simulates phase transitioning from backoff to connecting between initial check and dispatch.
      readLiveSupervisorState: () =>
        ++reads === 1 ? { phase: "backoff" } : { phase: "connecting" },
      retry,
    });
    expect(dispatchedWhileConnecting).toBe(false);
    expect(retry).not.toHaveBeenCalled();

    expect(shouldSkipManualRetry({ phase: "connecting" })).toBe(true);
    expect(shouldSkipManualRetry({ phase: "connected" })).toBe(true);
    expect(shouldSkipManualRetry({ phase: "offline" })).toBe(true);
    expect(
      shouldSkipManualRetry({ phase: "backoff", lastFailure: { reason: "approval-pending" } }),
    ).toBe(true);
    expect(shouldSkipManualRetry({ phase: "backoff", lastFailure: { reason: "timeout" } })).toBe(
      false,
    );

    const dispatchedDuringBackoff = runGuardedManualRetry({
      environmentId: "env-live",
      nowMs: 20_000,
      readLiveSupervisorState: () => ({ phase: "backoff", lastFailure: { reason: "timeout" } }),
      retry,
    });
    expect(dispatchedDuringBackoff).toBe(true);
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
