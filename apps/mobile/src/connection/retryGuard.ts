export interface LiveSupervisorPhaseSnapshot {
  readonly phase: string;
  readonly lastFailure?: { readonly reason?: string } | null;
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
