import type { ThreadId } from "@t3tools/contracts";

export const DEFAULT_DELEGATION_STRIKE_LIMIT = 3;
export const DEFAULT_DELEGATION_STRIKE_WINDOW_MS = 30 * 60_000;

type DelegationWaitCycleResult =
  | { readonly detected: false }
  | {
      readonly detected: true;
      readonly code: "deadlock_detected";
      readonly cycle: ReadonlyArray<ThreadId>;
    };

interface DelegationOutcomeEntry {
  readonly status: string;
  readonly updatedAtMs: number;
}

type DelegationStrikeBreakerResult =
  | { readonly tripped: false; readonly consecutiveFailures: number }
  | {
      readonly tripped: true;
      readonly code: "delegation_circuit_open";
      readonly consecutiveFailures: number;
    };

const TERMINAL_FAILURE_STATUSES = new Set(["failed", "error"]);

/**
 * Detects whether adding a wait edge (watcherThreadId -> targetThreadId) creates a cycle
 * (self-loop, 2-node A <-> B deadlock, or multi-hop A -> B -> ... -> A cycle).
 */
export function detectDelegationWaitCycle(input: {
  readonly watcherThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly waitEdges: ReadonlyMap<ThreadId, ReadonlySet<ThreadId>>;
}): DelegationWaitCycleResult {
  const { watcherThreadId, targetThreadId, waitEdges } = input;
  if (watcherThreadId === targetThreadId) {
    return {
      detected: true,
      code: "deadlock_detected",
      cycle: [watcherThreadId, targetThreadId],
    };
  }

  const visited = new Set<ThreadId>();
  const parentByNode = new Map<ThreadId, ThreadId>();
  const queue: Array<ThreadId> = [targetThreadId];
  visited.add(targetThreadId);

  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = waitEdges.get(current);
    if (neighbors === undefined) continue;
    for (const next of neighbors) {
      if (next === watcherThreadId) {
        const path: Array<ThreadId> = [watcherThreadId];
        let cursor: ThreadId | undefined = current;
        const rev: Array<ThreadId> = [];
        while (cursor !== undefined) {
          rev.push(cursor);
          cursor = parentByNode.get(cursor);
        }
        rev.reverse();
        return {
          detected: true,
          code: "deadlock_detected",
          cycle: [...path, ...rev, watcherThreadId],
        };
      }
      if (!visited.has(next)) {
        visited.add(next);
        parentByNode.set(next, current);
        queue.push(next);
      }
    }
  }

  return { detected: false };
}

/**
 * 3-strike consecutive delegation failure circuit breaker.
 * Expects outcomes in any order; sorts newest-first and counts consecutive terminal failures
 * within the sliding window until a completed/active delegation resets the streak.
 */
export function evaluateDelegationStrikeBreaker(input: {
  readonly outcomes: ReadonlyArray<DelegationOutcomeEntry>;
  readonly nowMs: number;
  readonly maxConsecutiveFailures?: number | undefined;
  readonly windowMs?: number | undefined;
}): DelegationStrikeBreakerResult {
  const limit = input.maxConsecutiveFailures ?? DEFAULT_DELEGATION_STRIKE_LIMIT;
  const windowMs = input.windowMs ?? DEFAULT_DELEGATION_STRIKE_WINDOW_MS;
  const cutoffMs = input.nowMs - windowMs;

  const recent = input.outcomes
    .filter((entry) => entry.updatedAtMs >= cutoffMs)
    .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs);

  let consecutiveFailures = 0;
  for (const entry of recent) {
    if (TERMINAL_FAILURE_STATUSES.has(entry.status)) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= limit) {
        return {
          tripped: true,
          code: "delegation_circuit_open",
          consecutiveFailures,
        };
      }
    } else if (entry.status === "completed") {
      break;
    }
  }

  return { tripped: false, consecutiveFailures };
}
