import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export const MANUAL_RECONNECT_COOLDOWN_MS = 3_000;

const lastManualReconnectAt = new Map<string, number>();

/** Synchronous same-frame dedupe for manual Retry now taps across thread UI surfaces. */
export function tryClaimManualReconnect(environmentId: string, nowMs = Date.now()): boolean {
  const previous = lastManualReconnectAt.get(environmentId) ?? 0;
  if (nowMs - previous < MANUAL_RECONNECT_COOLDOWN_MS) {
    return false;
  }
  lastManualReconnectAt.set(environmentId, nowMs);
  return true;
}

export function clearManualReconnectCooldown(environmentId: string): void {
  lastManualReconnectAt.delete(environmentId);
}

export interface LiveSupervisorPhaseSnapshot {
  readonly phase: string;
  readonly lastFailure?: { readonly reason?: string } | null;
}

/** Returns true only when manual Retry now can safely wake a non-connecting, non-approval-pending environment. */
export function canManualRetrySupervisorState(state: LiveSupervisorPhaseSnapshot): boolean {
  if (state.phase === "connecting" || state.phase === "connected" || state.phase === "offline") {
    return false;
  }
  return !(state.phase === "backoff" && state.lastFailure?.reason === "approval-pending");
}

/** Re-checks live supervisor state before a deep-link reconnect so an in-flight handshake or ready session is never interrupted. */
export function canTriggerProviderDeepLinkReconnect(
  state: LiveSupervisorPhaseSnapshot | null | undefined,
): boolean {
  if (state === null || state === undefined) return true;
  if (state.phase === "connecting" || state.phase === "connected") return false;
  if (state.lastFailure?.reason === "approval-pending") return false;
  if (state.lastFailure?.reason === "unsupported") return false;
  return true;
}

/** Skips manual RetryRequested whenever a live handshake, active session, offline state, or device approval is in flight. */
export function shouldSkipManualRetry(state: LiveSupervisorPhaseSnapshot | null): boolean {
  if (state === null) return false;
  return !canManualRetrySupervisorState(state);
}

export function runGuardedManualRetry(input: {
  readonly environmentId: string;
  readonly readLiveSupervisorState: () => LiveSupervisorPhaseSnapshot | null;
  readonly retry: () => void;
  readonly nowMs?: number;
}): boolean {
  if (shouldSkipManualRetry(input.readLiveSupervisorState())) {
    return false;
  }
  if (!tryClaimManualReconnect(input.environmentId, input.nowMs)) {
    return false;
  }
  if (shouldSkipManualRetry(input.readLiveSupervisorState())) {
    clearManualReconnectCooldown(input.environmentId);
    return false;
  }
  input.retry();
  return true;
}

export interface FloatingStatusAction {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}

export type FloatingWorkingStatus =
  | {
      readonly kind: "child-input";
      readonly label: string;
      readonly accessibilityLabel: string;
      readonly onPress: () => void;
    }
  | {
      readonly kind: "stop";
      readonly label: string;
      readonly unresponsive: boolean;
      readonly action: FloatingStatusAction | null;
    }
  | {
      readonly kind: "goal";
      readonly label: string;
      readonly accessibilityLabel: string;
      readonly actions: ReadonlyArray<FloatingStatusAction>;
    }
  | { readonly kind: "extension"; readonly label: string; readonly onPress: () => void }
  | { readonly kind: "preparing"; readonly label: string }
  | {
      readonly kind: "connection";
      readonly label: string;
      readonly reconnecting?: boolean;
      readonly action?: FloatingStatusAction | null;
      readonly onPress?: () => void;
    };

/** A connection still retrying on its own; short enough for the thread header subtitle. */
export function connectionRetryLabel(
  input: {
    readonly connectionError: string | null;
    readonly connectionState: EnvironmentConnectionPhase;
    readonly connectionAwaitingApproval?: boolean;
  },
  resolve: MessageResolver = m,
): string | null {
  if (input.connectionState === "reconnecting" && input.connectionAwaitingApproval) {
    return resolve(msg("Awaiting device approval"));
  }
  if (input.connectionState !== "connecting" && input.connectionState !== "reconnecting") {
    return null;
  }
  return input.connectionError === null
    ? resolve(msg("Reconnecting…"))
    : resolve(msg("Retrying connection…"));
}

export function connectionFloatingStatus(
  input: {
    readonly connectionError: string | null;
    readonly connectionState: EnvironmentConnectionPhase;
    readonly connectionAwaitingApproval?: boolean;
    readonly retryDisabled?: boolean;
    readonly environmentLabel: string | null;
    readonly onReconnect: () => void;
  },
  resolve: MessageResolver = m,
): FloatingWorkingStatus | null {
  const environmentLabel = input.environmentLabel ?? resolve(msg("Environment"));
  const unavailable = (label: string): FloatingWorkingStatus => ({
    kind: "connection",
    label,
    onPress: input.onReconnect,
  });

  switch (input.connectionState) {
    case "offline":
      return unavailable(resolve(msg("You are offline")));
    case "unsupported":
      return unavailable(resolve(msg("Client not supported")));
    case "error":
      return unavailable(
        input.connectionError
          ? resolve(
              msg("Failed to connect to {environmentLabel}: {connectionError}", {
                environmentLabel,
                connectionError: input.connectionError,
              }),
            )
          : resolve(msg("Failed to connect to {environmentLabel}", { environmentLabel })),
      );
    case "available":
      return unavailable(resolve(msg("{environmentLabel} is not connected", { environmentLabel })));
    case "reconnecting": {
      if (input.connectionAwaitingApproval === true || input.connectionError === null) {
        return null;
      }
      const retryDisabled = input.retryDisabled === true;
      return {
        kind: "connection",
        reconnecting: true,
        label: resolve(msg("Reconnecting…")),
        action: {
          label: resolve(msg("Retry now")),
          accessibilityLabel: resolve(msg("Reconnect environment")),
          disabled: retryDisabled,
          onPress: input.onReconnect,
        },
        ...(retryDisabled ? {} : { onPress: input.onReconnect }),
      };
    }
    case "connecting":
    case "connected":
      return null;
  }
}
